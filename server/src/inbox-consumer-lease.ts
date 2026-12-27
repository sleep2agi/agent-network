// #440. Only the Hub's verified authentication context belongs in this API.
// A gateway reservation, display alias or token string is never a principal.
import { randomUUID } from "node:crypto";
import type { DbAdapter } from "./db-adapter.js";

export const inboxLeaseSchema = `
  CREATE TABLE IF NOT EXISTS inbox_delivery_leases (
    network_id TEXT NOT NULL, task_id TEXT NOT NULL, message_id TEXT NOT NULL,
    node_id TEXT NOT NULL, claimed_by TEXT NOT NULL, last_actor TEXT NOT NULL,
    lease_id TEXT NOT NULL UNIQUE, epoch INTEGER NOT NULL CHECK(epoch > 0),
    claimed_at BIGINT NOT NULL, expires_at BIGINT NOT NULL,
    phase TEXT NOT NULL CHECK(phase IN ('claimed','acked','replied','dead_letter')),
    PRIMARY KEY (network_id, task_id)
  );
  CREATE INDEX IF NOT EXISTS idx_inbox_delivery_task ON inbox(task_id) WHERE type = 'task';
`;

type Auth = { tokenId: string; networkId: string };
type Address = { message_id: string; task_id: string };
export type InboxReceipt = Address & { lease_id: string; epoch: number };
type Delivery = Address & { node_id: string; network_id: string; content: string; meta_json: string | null };
type Action = "acked" | "replied" | "dead_letter";
type Claim = Delivery & InboxReceipt & { claimed_at: number; expires_at: number };
const ttlMs = 60_000;
const rejected = Symbol("inbox_delivery_rejected");

export function createInboxLeaseStore(db: DbAdapter) {
  const supported = () => db.atomicTransactions === true && db.transactionalFeaturesRefusal === null;
  const now = db.dialect === "postgres"
    ? "CAST(FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000) AS BIGINT)"
    : "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
  // A PostgreSQL row lock serializes against a concurrent cancel / reassign.
  // SQLite takes its writer lock on the first DML statement, before the SELECT.
  const lock = db.dialect === "postgres" ? " FOR UPDATE OF t, i" : "";
  // Retry and reassignment commit the new transport to task_queue_receipts.
  // Without that pointer, only a single unambiguous task delivery is eligible.
  // Historical rows may have an implicit task id equal to the inbox id.
  const source = `
    FROM inbox i
    JOIN tasks t ON t.task_id = COALESCE(i.task_id, i.id)
      AND t.network_id = i.network_id AND t.to_node_id = i.node_id
    JOIN nodes n ON n.node_id = i.node_id AND n.network_id = i.network_id
    JOIN api_tokens a ON a.bound_node_id = n.node_id AND a.network_id = n.network_id
    JOIN network_members member ON member.network_id = a.network_id AND member.user_id = a.user_id
    LEFT JOIN task_queue_receipts q ON q.task_id = t.task_id
    WHERE n.lifecycle_state = 'active' AND a.token_id = ?1 AND a.scope = 'network' AND substr(a.name,1,5) = 'node:'
      AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > datetime('now'))
      AND i.network_id = ?2 AND i.id = ?3 AND t.task_id = ?4 AND i.type = 'task'
      AND t.status IN ('created','delivered','acked','running')
      AND (t.expires_at IS NULL OR t.expires_at > datetime('now'))
      AND ((q.inbox_id = i.id AND q.awaiting_idle_redeliver = 0 AND q.phase_no IN (-1, 0, 1, 2, 4))
        OR (q.task_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM inbox other WHERE other.type = 'task' AND other.id <> i.id
            AND (other.task_id = t.task_id OR (other.task_id IS NULL AND other.id = t.task_id))
        )))`;
  const args = (auth: Auth, addr: Address) => [auth.tokenId, auth.networkId, addr.message_id, addr.task_id];
  // A recorded start grant (4) permits the holder to renew/settle, never
  // another claim. A not-started (3) or withdrawn (5) attempt is retired.
  const claimable = `${source} AND i.acked = 0 AND t.status IN ('created','delivered')
    AND (q.task_id IS NULL OR q.phase_no BETWEEN -1 AND 2)`;
  const fields = "i.id AS message_id, t.task_id, i.node_id, i.network_id, i.content, i.meta_json";
  const valid = (auth: Auth, addr: Address) =>
    supported() && args(auth, addr).every(v => typeof v === "string" && v.length > 0 && v.length <= 200);

  const validReceipt = (auth: Auth, receipt: InboxReceipt) =>
    valid(auth, receipt) && typeof receipt.lease_id === "string" && receipt.lease_id.length > 0
      && Number.isSafeInteger(receipt.epoch) && receipt.epoch > 0;
  const current = `network_id = ?2 AND message_id = ?3 AND task_id = ?4
    AND lease_id = ?5 AND epoch = ?6 AND claimed_at <= ${now} AND expires_at > ${now}
    AND EXISTS (SELECT 1 ${source}
      AND i.node_id = inbox_delivery_leases.node_id
      AND ((inbox_delivery_leases.phase = 'claimed' AND i.acked = 0)
        OR (inbox_delivery_leases.phase = 'acked' AND i.acked = 1))${lock})`;

  return {
    /** Claim exactly one current, unacknowledged transport. A fresh transport
     * supersedes the previous epoch immediately, even on the same node. */
    claim(auth: Auth, addr: Address): Claim | null {
      if (!valid(auth, addr)) return null;
      const values = args(auth, addr);
      return db.transaction(() => {
        const lease = db.get<Pick<Claim, "lease_id" | "epoch" | "claimed_at" | "expires_at">>(`
          INSERT INTO inbox_delivery_leases
            (network_id, task_id, message_id, node_id, claimed_by, last_actor, lease_id, epoch, claimed_at, expires_at, phase)
          SELECT i.network_id, t.task_id, i.id, i.node_id, a.token_id, a.token_id, ?5, 1, ${now}, ${now} + ${ttlMs}, 'claimed'
          ${claimable}${lock}
          ON CONFLICT (network_id, task_id) DO UPDATE SET
            message_id = excluded.message_id, node_id = excluded.node_id, claimed_by = excluded.claimed_by,
            last_actor = excluded.last_actor, lease_id = excluded.lease_id,
            epoch = inbox_delivery_leases.epoch + 1, claimed_at = excluded.claimed_at,
            expires_at = excluded.expires_at, phase = 'claimed'
          WHERE inbox_delivery_leases.message_id <> excluded.message_id
             OR (inbox_delivery_leases.phase = 'claimed' AND inbox_delivery_leases.expires_at <= ${now})
          RETURNING lease_id, epoch, claimed_at, expires_at`, ...values, randomUUID());
        if (!lease) return null;
        const row = db.get<Delivery>(`SELECT ${fields} ${claimable}`, ...values);
        if (!row) throw new Error("inbox_claim_changed");
        return { ...row, lease_id: lease.lease_id, epoch: Number(lease.epoch),
          claimed_at: Number(lease.claimed_at), expires_at: Number(lease.expires_at) };
      });
    },

    /** Extend an active claim by one window from database time. Never
     * reactivate an expired delivery or overwrite a replacement epoch. */
    renew(auth: Auth, receipt: InboxReceipt): number | null {
      if (!validReceipt(auth, receipt)) return null;
      const row = db.get<{ expires_at: number }>(
        `UPDATE inbox_delivery_leases SET expires_at = ${now} + ${ttlMs}, last_actor = ?1
          WHERE ${current} RETURNING expires_at`,
        ...args(auth, receipt), receipt.lease_id, receipt.epoch);
      return row ? Number(row.expires_at) : null;
    },

    /** Rotate credentials only within the same stable node and network.
     * Store the authenticated id for audit. The handler must perform its
     * synchronous task/event writes here and publish notifications after
     * commit. A false return or exception rolls the whole transition back. */
    apply(auth: Auth, receipt: InboxReceipt, action: Action, persist: (delivery: Delivery) => boolean): boolean {
      if (!validReceipt(auth, receipt) || !["acked", "replied", "dead_letter"].includes(action)) return false;
      const values = args(auth, receipt);
      try {
        return db.transaction(() => {
          const accepted = db.run(`
            UPDATE inbox_delivery_leases SET phase = ?7, last_actor = ?1
             WHERE ${current} AND (phase <> 'acked' OR ?7 <> 'acked')`,
            [...values, receipt.lease_id, receipt.epoch, action]);
          if (accepted.changes !== 1) return false;
          const row = db.get<Delivery>(`SELECT ${fields} ${source}
            AND EXISTS (SELECT 1 FROM inbox_delivery_leases l WHERE l.network_id=?2 AND l.task_id=?4
              AND l.lease_id=?5 AND l.expires_at > ${now})`, ...values, receipt.lease_id);
          if (!row) throw rejected;
          db.run("UPDATE inbox SET acked = 1 WHERE id = ?1 AND network_id = ?2 AND node_id = ?3 AND acked = 0",
            [row.message_id, row.network_id, row.node_id]);
          if (persist(row) !== true) throw rejected;
          return true;
        });
      } catch (error) {
        if (error === rejected) return false;
        throw error;
      }
    },
  };
}
