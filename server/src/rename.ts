// ── #84: node rename — Server surface (RFC-010 §4) ──
//
// The server side of the rename 2PC. PHASE 1 (prepare) reserves the new alias
// in the isolated rename_txn table without touching the sessions registry, so
// it is fully rollback-safe (abort just marks the row aborted). PHASE 2
// (commit) atomically switches sessions.alias + nodes.alias old→new and is the
// non-rollbackable point — past commit, recovery is forward-fix only.
//
// Step 1 spec resolution (通信龙-confirmed, #84): the rename_txn row IS the
// audit log (RFC §4 risk #5 alias_rename_log = `WHERE status='committed'`),
// and rename touches api_tokens only cosmetically — the token binds
// user_id+network_id, never the alias, so there is no per-alias binding to
// migrate. This corrects RFC-010 §4 P3's draft "copy utok/ntok binding" line.

import { randomUUID } from "crypto";
import { db } from "./db";
import { getUserNetworkRole, getNetworkMembers } from "./auth";
import { canSeeAgent, isAgentRestricted } from "./agent-access";
import { pushEvent } from "./push";
import { eventBus } from "./event_bus";
import { aliasControlCharacter, describeAliasControlCharacter } from "./node-alias-control";
import { activeNodeTokenIds } from "./node-token-identity.js";
import { parseDbTimestampMs } from "./db-timestamp.js";

export interface RenameResult {
  ok: boolean;
  txn_id?: string;
  error?: string;
  code?: string;
  suggested?: string;
  reason?: string;
  char?: string;
  message?: string;
}

export interface CanonicalAlias {
  alias: string;
  renamed: boolean;
  renamed_from?: string;
  chain: string[];
}

function hasWriteAccess(userId: string, networkId: string): boolean {
  const role = getUserNetworkRole(userId, networkId);
  // 改名是对 Agent 的写操作;受限成员(只看授权 Agent 的成员)不能改。
  return !!role && role !== "viewer" && !isAgentRestricted(userId, networkId);
}

// Resolve committed alias renames (old -> new), following short chains such
// as A -> B -> C. This is intentionally server-side canonicalization: stale
// clients may keep reporting/sending to an old alias after commit, and the hub
// must not let that recreate orphan session rows (#146/#172).
export function resolveCanonicalAlias(networkId: string | null | undefined, alias: string): CanonicalAlias {
  if (!networkId || !alias) return { alias, renamed: false, chain: [alias] };

  const chain = [alias];
  let current = alias;
  const seen = new Set([alias]);
  for (let i = 0; i < 8; i++) {
    const row = db.get<{ new_alias: string }>(
      "SELECT new_alias FROM rename_txn WHERE network_id = ?1 AND old_alias = ?2 AND status = 'committed' ORDER BY committed_at DESC LIMIT 1",
      networkId, current
    );
    if (!row?.new_alias || seen.has(row.new_alias)) break;
    current = row.new_alias;
    chain.push(current);
    seen.add(current);
  }

  return {
    alias: current,
    renamed: current !== alias,
    renamed_from: current !== alias ? alias : undefined,
    chain,
  };
}

function parseRenameTimestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== "string" || !value.trim()) return Number.NaN;
  return parseDbTimestampMs(value);
}

/**
 * Return committed historical aliases in `networkId` that mapped into
 * `currentAlias` for the same `nodeId` (supporting rename chains A → B → C).
 * Strictly fail-closed on missing identity, uncommitted/aborted txns,
 * cross-network rows, and mismatched `node_id`.
 */
export function resolveCommittedHistoricalAliasesForNode(
  networkId: string | null | undefined,
  currentAlias: string,
  nodeId: string | null | undefined,
): string[] {
  if (!networkId || !currentAlias || !nodeId) return [];
  const nodeRow = db.get<{ alias: string | null; created_at: unknown }>(
    "SELECT alias, created_at FROM nodes WHERE node_id = ?1 AND network_id = ?2",
    nodeId,
    networkId,
  );
  if (!nodeRow || nodeRow.alias !== currentAlias) return [];

  const createdMs = parseRenameTimestampMs(nodeRow.created_at);
  const visited = new Set<string>([currentAlias]);
  const historical: string[] = [];
  let frontier: string[] = [currentAlias];

  for (let depth = 0; depth < 8 && frontier.length > 0; depth++) {
    const nextFrontier: string[] = [];
    for (const target of frontier) {
      const rows = db.all<{ old_alias: string; node_id: string | null; committed_at: unknown }>(
        `SELECT old_alias, node_id, committed_at
         FROM rename_txn
         WHERE network_id = ?1 AND new_alias = ?2 AND status = 'committed'
         ORDER BY committed_at DESC`,
        networkId,
        target,
      );
      for (const row of rows) {
        if (!row.old_alias || visited.has(row.old_alias)) continue;
        if (row.node_id !== null) {
          if (row.node_id !== nodeId) continue;
        } else {
          const committedMs = parseRenameTimestampMs(row.committed_at);
          if (!Number.isFinite(committedMs)) continue;
          if (Number.isFinite(createdMs) && createdMs > committedMs) continue;
          if (resolveCanonicalAlias(networkId, row.old_alias).alias !== currentAlias) continue;
        }
        visited.add(row.old_alias);
        historical.push(row.old_alias);
        nextFrontier.push(row.old_alias);
      }
    }
    frontier = nextFrontier;
  }

  return historical;
}

/**
 * Verify that `candidateOldAlias` is a committed historical alias of
 * `(networkId, currentAlias, nodeId)` and is not currently owned by any other
 * node in `networkId`. Used to allow in-flight replies during an online rename
 * transition without weakening cross-node or cross-network spoofing guards.
 */
export function isCommittedHistoricalAliasForNode(
  networkId: string | null | undefined,
  currentAlias: string,
  nodeId: string | null | undefined,
  candidateOldAlias: string | null | undefined,
): boolean {
  const candidate = candidateOldAlias?.trim();
  if (!networkId || !currentAlias || !nodeId || !candidate || candidate === currentAlias) return false;
  const historical = resolveCommittedHistoricalAliasesForNode(networkId, currentAlias, nodeId);
  if (!historical.includes(candidate)) return false;
  if (resolveCanonicalAlias(networkId, candidate).alias !== currentAlias) return false;
  const foreignNode = db.get<{ node_id: string | null }>(
    "SELECT node_id FROM nodes WHERE network_id = ?1 AND alias = ?2 AND (node_id IS NULL OR node_id != ?3) LIMIT 1",
    networkId,
    candidate,
    nodeId,
  );
  if (foreignNode) return false;
  const foreignSession = db.get<{ node_id: string | null }>(
    "SELECT node_id FROM sessions WHERE network_id = ?1 AND alias = ?2 AND (node_id IS NULL OR node_id != ?3) LIMIT 1",
    networkId,
    candidate,
    nodeId,
  );
  if (foreignSession) return false;
  return true;
}

export function canonicalAliasExists(networkId: string, alias: string, excludingResumeId?: string | null): boolean {
  const params: any[] = [networkId, alias];
  let sql = "SELECT 1 FROM sessions WHERE network_id = ?1 AND alias = ?2";
  if (excludingResumeId) {
    sql += " AND resume_id != ?3";
    params.push(excludingResumeId);
  }
  return !!db.get<any>(sql, ...params);
}

export function cleanupRenamedAliasSession(networkId: string | null | undefined, oldAlias: string, newAlias: string): void {
  if (!networkId || oldAlias === newAlias) return;
  const existsNew = db.get<any>(
    "SELECT 1 FROM sessions WHERE network_id = ?1 AND alias = ?2",
    networkId, newAlias
  );
  if (!existsNew) return;
  db.run("DELETE FROM sessions WHERE network_id = ?1 AND alias = ?2", [networkId, oldAlias]);
}

export function cleanupCommittedRenameSessions(networkIds: string[] | null = null): void {
  const params: any[] = [];
  let sql = "SELECT network_id, old_alias, new_alias FROM rename_txn WHERE status = 'committed'";
  if (networkIds) {
    if (networkIds.length === 0) return;
    const placeholders = networkIds.map((_, i) => `?${i + 1}`).join(", ");
    sql += ` AND network_id IN (${placeholders})`;
    params.push(...networkIds);
  }
  for (const row of db.all<{ network_id: string; old_alias: string; new_alias: string }>(sql, ...params)) {
    cleanupRenamedAliasSession(row.network_id, row.old_alias, row.new_alias);
  }
}

// PHASE 1 P3 — create a prepared rename_txn row reserving new_alias.
// CAS guard (RFC §4 risk #3 TOCTOU): new_alias must be free both in the
// sessions/nodes registries AND among in-flight prepared rename_txn rows.
export function prepareRename(
  userId: string, networkId: string, oldAlias: string, newAlias: string,
): RenameResult {
  if (!hasWriteAccess(userId, networkId)) return { ok: false, error: "no write access to this network" };
  if (!oldAlias || !newAlias) return { ok: false, error: "old and new alias required" };
  const control = aliasControlCharacter(newAlias);
  if (control !== null) {
    return {
      ok: false,
      code: "node_alias_invalid",
      error: "node_alias_invalid",
      reason: "control_character",
      char: control,
      message: `alias cannot contain control character ${describeAliasControlCharacter(control)}`,
    };
  }
  if (oldAlias === newAlias) return { ok: false, error: "old and new alias are identical" };
  if (db.all("SELECT node_id FROM nodes WHERE network_id=?1 AND alias=?2", networkId, oldAlias).length > 1) {
    return { ok: false, error: "node_alias_ambiguous" };
  }

  // old-alias must exist as a session in this network
  const oldSession = db.get<any>(
    "SELECT 1 FROM sessions WHERE network_id = ?1 AND alias = ?2", networkId, oldAlias);
  if (!oldSession) {
    return {
      ok: false,
      code: "node_local_only",
      error: `node "${oldAlias}" has no server session in this network`,
      suggested: "rename locally",
    };
  }

  // A node can reserve its alias before it has ever reported a session.
  const newInSessions = db.get<any>(
    "SELECT 1 FROM sessions WHERE network_id = ?1 AND alias = ?2 UNION ALL SELECT 1 FROM nodes WHERE network_id = ?1 AND alias = ?2", networkId, newAlias);
  if (newInSessions) return { ok: false, error: `alias "${newAlias}" already in use` };
  const newPrepared = db.get<any>(
    "SELECT txn_id FROM rename_txn WHERE network_id = ?1 AND new_alias = ?2 AND status = 'prepared'",
    networkId, newAlias);
  if (newPrepared) return { ok: false, error: `alias "${newAlias}" already reserved by an in-flight rename` };

  const txnId = `rtxn_${randomUUID().replace(/-/g, "")}`;
  db.run(
    "INSERT INTO rename_txn (txn_id, network_id, old_alias, new_alias, status) VALUES (?1, ?2, ?3, ?4, 'prepared')",
    [txnId, networkId, oldAlias, newAlias]);
  return { ok: true, txn_id: txnId };
}

// PHASE 2 C1 — atomically switch sessions.alias + nodes.alias old→new, mark
// the txn committed. Cosmetic: api_tokens.name label node:<old>→node:<new>
// (idempotent, NOT rollback-critical — the token binds user_id+network_id).
// inbox/tasks/completions keep the old alias (RFC §4 risk #5 — history is
// immutable; queries join rename_txn to show "old → now new").
export function commitRename(userId: string, txnId: string): RenameResult {
  const txn = db.get<any>("SELECT * FROM rename_txn WHERE txn_id = ?1", txnId);
  if (!txn) return { ok: false, error: "rename transaction not found" };
  if (txn.status === "committed") return { ok: true, txn_id: txnId }; // idempotent
  if (txn.status === "aborted") return { ok: false, error: "rename transaction was aborted" };
  if (!hasWriteAccess(userId, txn.network_id)) return { ok: false, error: "no write access to this network" };
  const nodes = db.all<{ node_id: string }>("SELECT node_id FROM nodes WHERE network_id=?1 AND alias=?2", txn.network_id, txn.old_alias);
  if (nodes.length > 1) return { ok: false, error: "node_alias_ambiguous" };
  // Resolve labels before changing the node alias, so legacy unbound ownership remains verifiable.
  const tokenIds = nodes[0] ? activeNodeTokenIds(nodes[0].node_id, txn.network_id) : [];

  // Defense-in-depth: new-alias still free in both registries (prepare already CAS'd,
  // but a parallel direct registration could have raced in).
  const conflict = db.get<any>(
    "SELECT 1 FROM sessions WHERE network_id = ?1 AND alias = ?2 UNION ALL SELECT 1 FROM nodes WHERE network_id = ?1 AND alias = ?2", txn.network_id, txn.new_alias);
  if (conflict) return { ok: false, error: `alias "${txn.new_alias}" was taken since prepare` };

  const renamedNode = db.transaction(() => {
    db.run(
      "UPDATE sessions SET alias = ?1, updated_at = datetime('now') WHERE network_id = ?2 AND alias = ?3",
      [txn.new_alias, txn.network_id, txn.old_alias]);
    cleanupRenamedAliasSession(txn.network_id, txn.old_alias, txn.new_alias);
    db.run(
      "UPDATE nodes SET alias = ?1, updated_at = datetime('now') WHERE network_id = ?2 AND alias = ?3",
      [txn.new_alias, txn.network_id, txn.old_alias]);
    for (const tokenId of tokenIds) db.run(
      "UPDATE api_tokens SET name = ?1 WHERE token_id = ?2 AND network_id = ?3",
      [`node:${txn.new_alias}`, tokenId, txn.network_id]);
    const node = db.get<{ node_id: string | null }>(
      "SELECT node_id FROM sessions WHERE network_id = ?1 AND alias = ?2",
      [txn.network_id, txn.new_alias]
    );
    const resolvedNodeId = nodes[0]?.node_id ?? node?.node_id ?? null;
    db.run(
      "UPDATE rename_txn SET status = 'committed', committed_at = datetime('now'), node_id = COALESCE(node_id, ?2) WHERE txn_id = ?1",
      [txnId, resolvedNodeId]);
    eventBus.emit("rename-committed", {
      networkId: txn.network_id,
      old_alias: txn.old_alias,
      new_alias: txn.new_alias,
      node_id: resolvedNodeId,
    });
    return { node_id: resolvedNodeId };
  });

  // RFC-010 §4.2.1 C4 — broadcast node.renamed SSE. (#84 实施补漏: the Server
  // surface originally missed C4; N站马's dashboard slice needs this event.)
  // Envelope per RFC §3.4: alias = NEW (the post-event truth); data carries
  // old/new + surfaces + history_policy. `type` is also set for consumers that
  // switch on .type (the existing SSE convention). Pushed to both the old- and
  // new-alias streams since the SSE layer is per-session-name (no network-wide
  // broadcast primitive) — whoever watched either name gets the rename.
  const renamedEvent: Record<string, unknown> = {
    type: "node.renamed",
    event: "node.renamed",
    txn_id: txnId,
    alias: txn.new_alias,
    network_id: txn.network_id,
    node_id: renamedNode?.node_id ?? null,
    data: {
      old_alias: txn.old_alias,
      new_alias: txn.new_alias,
      node_id: renamedNode?.node_id ?? null,
      surfaces_updated: ["config", "tmux", "commhub", "dashboard", "batch_prefix", "session_resume"],
      history_policy: "preserve",
    },
  };
  pushEvent(txn.old_alias, renamedEvent, txn.network_id);
  pushEvent(txn.new_alias, renamedEvent, txn.network_id);

  // Also push to every network member's user channel. The dashboard subscribes
  // to /events/<username> (a user channel), NOT the per-node-alias streams — so
  // without this it would never receive node.renamed (#84 SSE channel fix:
  // N站马 confirmed the dashboard listens on the user channel). All members get
  // it, not just the owner, since any member's dashboard should reflect the rename.
  // 多用户 Agent 权限:受限成员只收到他被授权的那个 Agent 的改名(否则等于把 alias 广播给他)。
  for (const member of getNetworkMembers(txn.network_id)) {
    if (!member.username) continue;
    if (!canSeeAgent(member.user_id, txn.network_id, { alias: txn.new_alias, nodeId: renamedNode?.node_id ?? null })) continue;
    pushEvent(member.username, renamedEvent, txn.network_id);
  }

  return { ok: true, txn_id: txnId };
}

// PHASE 1 rollback — mark a prepared rename_txn aborted, freeing new_alias.
// Idempotent; refuses to abort an already-committed txn.
export function abortRename(userId: string, txnId: string): RenameResult {
  const txn = db.get<any>("SELECT * FROM rename_txn WHERE txn_id = ?1", txnId);
  if (!txn) return { ok: false, error: "rename transaction not found" };
  if (txn.status === "committed") return { ok: false, error: "rename already committed, cannot abort" };
  if (txn.status === "aborted") return { ok: true, txn_id: txnId }; // idempotent
  if (!hasWriteAccess(userId, txn.network_id)) return { ok: false, error: "no write access to this network" };
  db.run(
    "UPDATE rename_txn SET status = 'aborted', aborted_at = datetime('now') WHERE txn_id = ?1",
    [txnId]);
  return { ok: true, txn_id: txnId };
}
