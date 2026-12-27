import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { renameOverExistingSync } from "../shared/windows-rename-retry";

/**
 * `ack_inbox` tolerance.
 *
 * The Hub rejects an ack with `app-level rejection: message not found or
 * already acknowledged` once the row is no longer pending. That is the state
 * we were trying to reach, not a failure: another consumer got there first —
 * typically the model itself calling the Hub's `ack_inbox` MCP tool inside
 * its turn, or a second drain pass that lost the response of a successful
 * ack.
 *
 * Treating it as a transport error is expensive: `drainInboxBatch()` throws
 * on the first error, the lane retries the whole batch forever, and every
 * later message shares that retry loop. On 2026-11-23 a node stayed silent
 * for eight hours after one such rejection.
 */
export function isBenignAckRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /already acknowledged/i.test(message) || /message not found/i.test(message);
}

// A failed ACK can leave an already delivered row on the next inbox page.
// This process owns only its own receipt. In particular an outgoing reply
// must never acknowledge the result row in the recipient's inbox.
export function deliveryAckKey(
  network: string, receiver: string,
  row: { id: string; type?: string; from_session?: string; in_reply_to?: string },
  taskId: string,
): string {
  return JSON.stringify([network, receiver, row.type || "task", row.id, taskId, row.from_session, row.in_reply_to]);
}

export interface DeliveryAckTrackerOptions {
  /**
   * Optional private (0600) JSON file storing pending `deliveryAckKey` tuples
   * across process restarts or in-flight `ack_inbox` crashes. Contains only
   * opaque key strings (no task bodies, reply text, or credentials).
   */
  persistPath?: string;
  /** Maximum pending keys retained in FIFO order (default 256). */
  maxEntries?: number;
}

const DEFAULT_MAX_ENTRIES = 256;

function normalizeMaxEntries(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_MAX_ENTRIES;
  const floored = Math.floor(raw);
  return floored > 0 ? floored : DEFAULT_MAX_ENTRIES;
}

function loadPersistedKeys(filePath: string, maxEntries: number): string[] {
  try {
    if (!existsSync(filePath)) return [];
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== "string" || !item || seen.has(item)) continue;
      seen.add(item);
      keys.push(item);
    }
    return keys.length > maxEntries ? keys.slice(keys.length - maxEntries) : keys;
  } catch {
    return [];
  }
}

function writeAtomicPrivateJson(filePath: string, entries: string[]): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o600);
    if (process.platform !== "win32") {
      try { fchmodSync(fd, 0o600); } catch {}
    }
    writeFileSync(fd, JSON.stringify(entries), "utf8");
    try { fsyncSync(fd); } catch {}
    closeSync(fd);
    fd = undefined;
    renameOverExistingSync(tmp, filePath);
    if (process.platform !== "win32") {
      try { chmodSync(filePath, 0o600); } catch {}
    }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {}
  }
}

/** Per-row negotiation. Never substitute the logical task id for the transport id. */
export function replyAckInboxId(row: { type?: string; id?: string; reply_ack_capable?: unknown }, failed: boolean) {
  return !failed && row.type === "task" && row.reply_ack_capable === true
    && typeof row.id === "string" && row.id.length > 0 && row.id.length <= 200 ? row.id : undefined;
}

export function replyConfirmedAck(id: string | undefined, payload: unknown): boolean {
  if (!id || !payload || typeof payload !== "object") return false;
  const reply = payload as Record<string, unknown>;
  return reply.ok === true && reply.acked_inbox_id === id && !reply.held_for_idle_redeliver && !reply.late;
}

export function createDeliveryAckTracker(opts?: DeliveryAckTrackerOptions) {
  const persistPath = typeof opts?.persistPath === "string" && opts.persistPath.trim()
    ? opts.persistPath
    : undefined;
  const maxEntries = normalizeMaxEntries(opts?.maxEntries);
  const pending = new Set<string>(persistPath ? loadPersistedKeys(persistPath, maxEntries) : []);

  const persist = (): void => {
    if (!persistPath) return;
    try {
      writeAtomicPrivateJson(persistPath, [...pending]);
    } catch {
      // Never block ACK delivery or crash the node on disk I/O failure;
      // in-memory tracking remains active for this process lifetime.
    }
  };

  return {
    needsAck(key: string): boolean { return pending.has(key); },
    async acknowledge(deliveredKey: string | undefined, send: () => Promise<void>): Promise<void> {
      if (deliveredKey) {
        const hadKey = pending.has(deliveredKey);
        if (!hadKey) {
          pending.add(deliveredKey);
          while (pending.size > maxEntries) {
            pending.delete(pending.values().next().value!);
          }
        }
        // Persist BEFORE invoking send() so an in-flight crash / SIGKILL
        // during `ack_inbox` still leaves a durable receipt for restart.
        if (!hadKey || (persistPath && !existsSync(persistPath))) {
          persist();
        }
      }
      await send();
      if (deliveredKey && pending.delete(deliveredKey)) {
        persist();
      }
    },
  };
}
