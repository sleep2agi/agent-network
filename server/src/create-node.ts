// RFC-026 v4 hub-side runtime — pendingEnvBlobs Map (F1 mint-stream-
// evict) + sweeper (C4 orphan ntok revoke) + content-match finalize
// helper (called from report_status when a child first registers).
//
// The actual MCP tools (create_node / get_create_request /
// ack_create_request) are registered in tools.ts and call into this
// module. Keeping the heavy state + sweeper here makes the tool layer
// thin + this module independently testable.

import { db, uuidv4 } from "./db.js";
import type { NormalizedGitWorktreeSpec } from "./git-worktree-validate.js";

// ── §4.4 F1 — pendingEnvBlobs Map ─────────────────────────────────
// In-memory ONLY. Never touches disk / never enters the SQL store.
// Daemon `get_create_request(request_id)` consumes + evicts. Untaken
// blobs are GC'd at TTL expiry.

export interface PendingEnvBlob {
  request_id: string;
  daemon_node_id: string;          // hub uses this for C2 cross-daemon check
  env_blob: Record<string, string>; // KEY → secret value (plaintext, never logged)
  child_token: string;              // freshly minted ntok_ for the child
  child_token_id: string;           // tokens.token_id for sweeper revoke
  git_worktree?: NormalizedGitWorktreeSpec; // #6139 — validated opt-in worktree spec (zero DB migration)
  expires_at: number;               // ms epoch
}

const TTL_MS = 60_000;                      // 60s per RFC-026 v4 §4.4
const REMOVE_WORKTREE_TTL_MS = 15 * 60_000; // 15m in-memory fast path; audit_log is durable fallback
const SWEEPER_INTERVAL_MS = 30_000;         // 30s per RFC-026 v4 §4.4.8
const REAPER_TTL_MS = 60_000;               // 60s timeout for pending/delivered rows

const pendingEnvBlobs = new Map<string, PendingEnvBlob>();
const pendingDeleteRemoveWorktree = new Map<string, number>();
let gcTimer: ReturnType<typeof setInterval> | null = null;
let sweeperTimer: ReturnType<typeof setInterval> | null = null;

export function putPendingEnvBlob(b: Omit<PendingEnvBlob, "expires_at">): void {
  pendingEnvBlobs.set(b.request_id, { ...b, expires_at: Date.now() + TTL_MS });
}

/** Get the pending env_blob for daemon. Returns null if not found OR
 *  if caller's daemon_node_id doesn't match (C2 cross-daemon guard).
 *  Atomically deletes the entry from the Map (one-shot consume). */
export function takePendingEnvBlob(
  request_id: string,
  callerDaemonNodeId: string,
): PendingEnvBlob | null {
  const b = pendingEnvBlobs.get(request_id);
  if (!b) return null;
  if (b.daemon_node_id !== callerDaemonNodeId) return null;
  if (Date.now() > b.expires_at) {
    pendingEnvBlobs.delete(request_id);
    return null;
  }
  pendingEnvBlobs.delete(request_id);  // §4.4 evict immediately
  return b;
}

/** Test/diagnostic helper — does NOT consume. */
export function peekPendingEnvBlob(request_id: string): PendingEnvBlob | null {
  return pendingEnvBlobs.get(request_id) || null;
}

export function evictExpired(now = Date.now()): number {
  let evicted = 0;
  for (const [k, v] of pendingEnvBlobs) {
    if (now > v.expires_at) {
      pendingEnvBlobs.delete(k);
      evicted++;
    }
  }
  for (const [k, exp] of pendingDeleteRemoveWorktree) {
    if (now > exp) pendingDeleteRemoveWorktree.delete(k);
  }
  return evicted;
}

/** #6139 — Zero-migration opt-in flag for `delete_node(remove_worktree: true)`.
 *  Fast-cached in memory with atomic `audit_log` (`delete_node_dispatched`) as
 *  durable fallback across Hub restarts. Strictly fail-closed (`false` by default). */
export function rememberDeleteRemoveWorktree(requestId: string, now = Date.now()): void {
  pendingDeleteRemoveWorktree.set(requestId, now + REMOVE_WORKTREE_TTL_MS);
}

export function forgetDeleteRemoveWorktree(requestId: string): void {
  pendingDeleteRemoveWorktree.delete(requestId);
}

export function readDeleteRemoveWorktree(requestId: string, networkId: string, now = Date.now()): boolean {
  const exp = pendingDeleteRemoveWorktree.get(requestId);
  if (exp !== undefined) {
    if (now <= exp) return true;
    pendingDeleteRemoveWorktree.delete(requestId);
  }
  try {
    const row = db.get<{ detail: string | null }>(
      `SELECT detail FROM audit_log
        WHERE action = 'delete_node_dispatched' AND target_id = ?1 AND network_id = ?2
        ORDER BY id DESC LIMIT 1`,
      requestId,
      networkId,
    );
    if (!row?.detail) return false;
    const parsed = JSON.parse(row.detail);
    return parsed?.remove_worktree === true;
  } catch {
    return false;
  }
}

export function startPendingEnvGcTimer(): void {
  if (gcTimer) return;
  gcTimer = setInterval(() => {
    const n = evictExpired();
    if (n > 0) console.log(`[create-node] GC: evicted ${n} expired env_blob(s)`);
  }, 5_000);
  (gcTimer as any).unref?.();
}

// ── §4.4.8 C4 — orphan ntok revoke sweeper ────────────────────────
// Scans `node_create_requests` for non-terminal rows older than
// REAPER_TTL_MS. Atomically marks request as failed/expired AND
// revokes the matching api_tokens.row (via request_id link) so the
// orphan child-ntok cannot be used by anyone who scraped it.

export function runOrphanSweepOnce(now = Date.now()): { swept: number; revoked: number } {
  const cutoffAge = REAPER_TTL_MS;
  const cutoffMs = now - cutoffAge;
  // Two cohorts (per RFC §4.4.8 case table):
  //  F-1 status='pending'   age > TTL → hub crashed before daemon get
  //  F-2 status='delivered' age > TTL → daemon got blob but never ack'd
  const stale = db.all<{ request_id: string; status: string; child_token_id: string | null }>(
    `SELECT request_id, status, child_token_id
       FROM node_create_requests
      WHERE status IN ('pending', 'delivered')
        AND created_at < ?1`,
    cutoffMs,
  );
  if (stale.length === 0) return { swept: 0, revoked: 0 };

  let swept = 0; let revoked = 0;
  // SQLite Bun driver doesn't expose BEGIN/COMMIT cleanly across the
  // wrapper here; fold per-row into a transaction.
  try {
    db.exec("BEGIN");
    for (const row of stale) {
      // Revoke the child-ntok first (sweeper is server-side ground
      // truth per §4.4.8). If child_token_id null somehow, skip
      // revoke (request never made it that far) but still mark
      // failed.
      if (row.child_token_id) {
        // db.run returns the SQLite adapter's RunResult (changes counter
        // if driver-supported). Only count a revoke when the UPDATE
        // actually touched a row — under the bun:sqlite adapter the
        // changes prop is reliable; on adapters returning undefined we
        // fall back to a post-UPDATE SELECT to confirm revoked_at IS
        // NOT NULL (DB is ground truth). Avoids over-counting when
        // child_token_id is stale or already revoked. (通信龙 nit 2)
        const r = db.run(
          `UPDATE api_tokens SET revoked_at = datetime('now') WHERE token_id = ?1 AND revoked_at IS NULL`,
          [row.child_token_id],
        );
        const changes = (r as any)?.changes;
        if (typeof changes === "number") {
          if (changes > 0) revoked++;
        } else {
          // Adapter didn't report; verify via SELECT
          const after = db.get<{ revoked_at: string | null }>(
            `SELECT revoked_at FROM api_tokens WHERE token_id = ?1`, row.child_token_id,
          );
          if (after?.revoked_at) revoked++;
        }
      }
      const newStatus = row.status === "pending" ? "failed" : "expired";
      const err = row.status === "pending" ? "sweeper_revoked_before_delivery" : "sweeper_revoked_after_delivery_no_ack";
      db.run(
        `UPDATE node_create_requests SET status = ?1, error = ?2, acked_at = ?3 WHERE request_id = ?4 AND status IN ('pending', 'delivered')`,
        [newStatus, err, now, row.request_id],
      );
      // Also drop any lingering env_blob (defense; should already be
      // gone for delivered, but pending could leak if GC hasn't run).
      pendingEnvBlobs.delete(row.request_id);
      swept++;
    }
    db.exec("COMMIT");
  } catch (e: any) {
    try { db.exec("ROLLBACK"); } catch { /* swallow */ }
    console.warn(`[create-node] sweeper transaction failed: ${e?.message || e}`);
    return { swept: 0, revoked: 0 };
  }
  if (swept > 0) {
    console.log(`[commhub] ✓ create-node sweeper: swept ${swept} stale request(s), revoked ${revoked} child-ntok(s)`);
    auditCreateNode({
      action: "create_node_sweeper_revoked",
      detail: { swept, revoked, sweeper_run_at_ms: now },
    });
  }
  return { swept, revoked };
}

export function startSweeperTimer(): void {
  if (sweeperTimer) return;
  // Boot-time sweep: catch any rows left over from a prior process
  // crash (case F-1: hub crashed after mint, before daemon get).
  try { runOrphanSweepOnce(); } catch (e: any) {
    console.warn(`[create-node] boot sweeper failed: ${e?.message || e}`);
  }
  sweeperTimer = setInterval(() => {
    try { runOrphanSweepOnce(); }
    catch (e: any) { console.warn(`[create-node] periodic sweeper failed: ${e?.message || e}`); }
  }, SWEEPER_INTERVAL_MS);
  (sweeperTimer as any).unref?.();
}

export function stopBackgroundTimersForTest(): void {
  if (gcTimer) { clearInterval(gcTimer); gcTimer = null; }
  if (sweeperTimer) { clearInterval(sweeperTimer); sweeperTimer = null; }
  pendingEnvBlobs.clear();
  pendingDeleteRemoveWorktree.clear();
}

// ── content-match finalize on child first register ────────────────
// Called from tools.ts report_status handler when a node registers (or
// re-registers). If there's a pending node_create_requests row whose
// `child_name` matches the incoming alias AND the daemon_node_id is
// in caller's network, mark it succeeded and stamp the real
// child_node_id. Mirrors RFC-024 finalizePendingMatchingUpdates.

/**
 * 2026-11-14 —— create_node 时创建人选的部门,节点首次注册时落到 nodes.department_id。
 * 只填空:节点已经有部门(别人先放好了)就不覆盖;部门在这期间被删了就跳过。Best effort。
 */
export function applyRequestedDepartment(requestId: string, childNodeId: string, networkId: string): void {
  try {
    const dept = db.get<{ department_id: string | null }>("SELECT department_id FROM node_create_requests WHERE request_id = ?1", requestId)?.department_id;
    if (!dept) return;
    if (!db.get("SELECT 1 AS x FROM network_departments WHERE network_id = ?1 AND department_id = ?2", networkId, dept)) return;
    db.run(`UPDATE nodes SET department_id = ?2, updated_at = datetime('now')
      WHERE node_id = ?1 AND network_id = ?3 AND (department_id IS NULL OR department_id = '')`,
      [childNodeId, dept, networkId]);
  } catch (e: any) {
    console.warn(`[commhub] requested department apply failed: ${e?.message || e}`);
  }
}

/** A clone (fork to a new folder) lands in its source's department, unless
 * someone already placed it. Same rule as the source fork (#3485). Best effort. */
export function inheritCloneDepartment(requestId: string, childNodeId: string, networkId: string): void {
  try {
    const raw = db.get<{ clone_json: string | null }>("SELECT clone_json FROM node_create_requests WHERE request_id = ?1", requestId)?.clone_json;
    if (!raw) return;
    const meta = JSON.parse(raw) as { source_node_id?: unknown; inherit_department?: unknown };
    // #4826：创建时已判定「操作者无权继承源部门」时，这里**不许**再把源部门塞回去（否则等于静默改归属）。
    if (meta.inherit_department === false) return;
    const sourceId = meta.source_node_id;
    if (typeof sourceId !== "string" || !sourceId) return;
    db.run(`UPDATE nodes SET department_id = (SELECT s.department_id FROM nodes s WHERE s.node_id = ?2 AND s.network_id = ?3)
      WHERE node_id = ?1 AND network_id = ?3 AND (department_id IS NULL OR department_id = '')`,
      [childNodeId, sourceId, networkId]);
  } catch (e: any) {
    console.warn(`[commhub] clone department inherit failed: ${e?.message || e}`);
  }
}

/** #5975: 节点代理创建的子节点首次注册时落血缘（created_by_node_id / alias / grant_by）、保持 owner_user_id=NULL 及权限模式上限。 */
export function applyDelegatedCreatorLineage(requestId: string, childNodeId: string, networkId: string): void {
  try {
    const row = db.get<{
      created_by_node_id: string | null;
      created_by_node_alias: string | null;
      created_by_grant_by: string | null;
      child_permission_mode: string | null;
    }>(
      `SELECT created_by_node_id, created_by_node_alias, created_by_grant_by, child_permission_mode
         FROM node_create_requests WHERE request_id = ?1`,
      requestId,
    );
    if (!row?.created_by_node_id) return;
    db.run(
      `UPDATE nodes
          SET owner_user_id = NULL,
              created_by_node_id = ?2,
              created_by_node_alias = ?3,
              created_by_grant_by = ?4,
              permission_mode = CASE
                WHEN ?5 = 'restricted' THEN 'restricted'
                ELSE COALESCE(permission_mode, 'normal')
              END,
              updated_at = datetime('now')
        WHERE node_id = ?1 AND network_id = ?6`,
      [childNodeId, row.created_by_node_id, row.created_by_node_alias, row.created_by_grant_by, row.child_permission_mode, networkId],
    );
  } catch (e: any) {
    console.warn(`[commhub] delegated creator lineage apply failed: ${e?.message || e}`);
  }
}

export function finalizeCreateOnFirstRegister(
  incoming: { node_id: string; alias: string; network_id: string | null },
): { finalized: number; matchedIds: string[] } {
  if (!incoming.node_id || !incoming.alias) return { finalized: 0, matchedIds: [] };
  const net = incoming.network_id ?? "default";
  const pending = db.all<{ request_id: string; daemon_node_id: string }>(
    `SELECT request_id, daemon_node_id FROM node_create_requests
      WHERE child_name = ?1 AND network_id = ?2 AND status IN ('delivered', 'pending')
      ORDER BY created_at ASC`,
    incoming.alias, net,
  );
  if (pending.length === 0) return { finalized: 0, matchedIds: [] };

  const matchedIds: string[] = [];
  for (const row of pending) {
    const r = db.run(
      `UPDATE node_create_requests
          SET status = 'succeeded', child_node_id = ?1, acked_at = ?2
        WHERE request_id = ?3 AND status IN ('delivered', 'pending')`,
      [incoming.node_id, Date.now(), row.request_id],
    );
    matchedIds.push(row.request_id);
    applyRequestedDepartment(row.request_id, incoming.node_id, net);
    inheritCloneDepartment(row.request_id, incoming.node_id, net);
    applyDelegatedCreatorLineage(row.request_id, incoming.node_id, net);
    console.log(`[commhub] ✓ create-node finalize: request=${row.request_id} child=${incoming.alias} (${incoming.node_id}) daemon=${row.daemon_node_id}`);
    auditCreateNode({
      action: "create_node_succeeded",
      network_id: net,
      target_id: row.request_id,
      detail: { child_node_id: incoming.node_id, child_alias: incoming.alias, daemon_node_id: row.daemon_node_id },
    });
  }
  return { finalized: matchedIds.length, matchedIds };
}

export function newRequestId(): string {
  return `cr_${uuidv4()}`;
}

// §4.1.4 C2 — resolve the caller daemon's node row by **token-bound
// identity** (PR #299 BLOCKER #1). Module-level so unit tests can
// import + call directly (per 通信龙 nit 1 — don't inline-mirror SQL
// in tests; that's exactly the helper-drift anti-pattern the tools.ts
// comment warns against).
export type DaemonResolveResult =
  | { ok: true; daemonNodeId: string; daemonAlias: string; networkId: string }
  | { ok: false; error: string };

export type NodeCallerResolution =
  | { ok: true; kind: "node"; nodeId: string; alias: string; networkId: string }
  | { ok: true; kind: "unregistered"; alias: string; networkId: string }
  | { ok: false; reason: "not_a_node_token" | "bound_node_missing" | "ambiguous" | "not_owner" };

export type NodeCallerRow = { node_id: string; alias: string; network_id: string; owner_user_id: string | null };
export type NodeCallerToken = { name: string; network_id: string | null; user_id: string | null; bound_node_id: string | null; node_identity_epoch: number };

// nodes has no unique (network, alias). An unbound token that hits several
// rows is not rejected outright: the row owned by the token's issuer wins;
// if that is still not unique, the node_id on the latest session for the
// alias wins. Still not unique, then refuse.
function disambiguateUnboundAlias(
  rows: NodeCallerRow[],
  userId: string | null,
  recentNodeId: string | null,
): NodeCallerRow | undefined {
  const owned = userId ? rows.filter((row) => row.owner_user_id === userId) : [];
  if (owned.length === 1) return owned[0]; // board679-unbound-dup
  const pool = owned.length > 1 ? owned : rows;
  const hit = recentNodeId ? pool.filter((row) => row.node_id === recentNodeId) : [];
  return hit.length === 1 ? hit[0] : undefined;
}

// One lookup for every caller-identity entry. The token name is a hint.
// bound_node_id is the row: if that row is gone, refuse — do not look up by name.
// An unbound token with no row in its network stays the token name. First
// registration (report_status) still depends on that; sending and subscribing
// do not get a second exception.
export function resolveNodeCaller(tokenId: string | null | undefined): NodeCallerResolution {
  if (!tokenId) return { ok: false, reason: "not_a_node_token" };
  const tokRow = db.get<NodeCallerToken>(
    `SELECT name, network_id, user_id, bound_node_id, node_identity_epoch FROM api_tokens WHERE token_id = ?1 AND revoked_at IS NULL`,
    tokenId,
  );
  if (!tokRow || !tokRow.name || !tokRow.name.startsWith("node:") || !tokRow.network_id) {
    return { ok: false, reason: "not_a_node_token" };
  }
  const tokenAlias = tokRow.name.slice(5);
  type DaemonRow = { node_id: string; alias: string; network_id: string; owner_user_id: string | null };
  const rows = tokRow.bound_node_id
    ? db.all<DaemonRow>(`SELECT node_id, alias, network_id, owner_user_id FROM nodes WHERE node_id = ?1 AND network_id = ?2`, tokRow.bound_node_id, tokRow.network_id)
    : db.all<DaemonRow>(`SELECT node_id, alias, network_id, owner_user_id FROM nodes WHERE alias = ?1 AND network_id = ?2`, tokenAlias, tokRow.network_id);
  const recent = !tokRow.bound_node_id && rows.length > 1
    ? db.get<{ node_id: string | null }>(
      `SELECT node_id FROM sessions WHERE alias = ?1 AND network_id = ?2 AND node_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1`,
      tokenAlias, tokRow.network_id,
    ) : null;
  return resolveNodeCallerFromRows(tokRow, rows, recent?.node_id ?? null);
}

/** Shared identity contract for individual callers and scoped, batched list reads. */
export function resolveNodeCallerFromRows(
  tokRow: NodeCallerToken, rows: NodeCallerRow[], recentNodeId: string | null,
): NodeCallerResolution {
  if (!tokRow.name?.startsWith("node:") || !tokRow.network_id) {
    return { ok: false, reason: "not_a_node_token" };
  }
  const tokenAlias = tokRow.name.slice(5);
  const nodeRow = rows.length === 1
    ? rows[0]
    : (!tokRow.bound_node_id && rows.length > 1
      ? disambiguateUnboundAlias(rows, tokRow.user_id, recentNodeId)
      : undefined);
  // board679-bound-row-missing: a bound token with no row is refused. Do not look up by name.
  if (tokRow.bound_node_id && !nodeRow) return { ok: false, reason: "bound_node_missing" };
  if (!nodeRow && rows.length === 0) {
    return { ok: true, kind: "unregistered", alias: tokenAlias, networkId: tokRow.network_id };
  }
  if (!nodeRow) return { ok: false, reason: "ambiguous" };
  // Legacy unbound tokens keep their owner's authority. A token name is only a hint.
  const ownsNode = !!tokRow.user_id && tokRow.user_id === nodeRow.owner_user_id;
  const boundToNode = tokRow.bound_node_id === nodeRow.node_id;
  const legacyOwnerless = nodeRow.owner_user_id === null && tokRow.node_identity_epoch === 0;
  if (!ownsNode && !boundToNode && !legacyOwnerless) return { ok: false, reason: "not_owner" };
  return { ok: true, kind: "node", nodeId: nodeRow.node_id, alias: nodeRow.alias, networkId: nodeRow.network_id };
}

export function resolveCallerDaemonTokenBound(opts: {
  callerTokenIsNetwork: boolean;
  callerTokenId: string | null | undefined;
  enforceNetworkId: string | null | undefined;
}): DaemonResolveResult {
  if (!opts.callerTokenIsNetwork || !opts.callerTokenId || !opts.enforceNetworkId) {
    return { ok: false, error: "caller_not_a_daemon" };
  }
  const resolved = resolveNodeCaller(opts.callerTokenId);
  // No row yet is not a daemon. First registration stays on report_status.
  if (!resolved.ok || resolved.kind !== "node" || resolved.networkId !== opts.enforceNetworkId) {
    return { ok: false, error: "caller_not_a_daemon" };
  }
  return {
    ok: true,
    daemonNodeId: resolved.nodeId,
    daemonAlias: resolved.alias,
    networkId: resolved.networkId,
  };
}

// RFC-026 §4.5 — append a row to audit_log for every create_node
// lifecycle event. Best-effort: never throw out (calling tool should
// continue even if audit insert fails for any reason).
/** RFC-027 §4.5 D8 — tx-aware variant. Identical SQL to auditCreateNode
 *  but RE-THROWS on failure so a BEGIN..COMMIT around lifecycle UPDATE +
 *  audit INSERT can ROLLBACK if the audit row would have been lost.
 *  Required for the "no audit-but state changed" window that §4.5 / D8
 *  explicitly closes (PR1 SF-2 review catch — auditCreateNode's
 *  swallow-and-warn defeats atomicity).
 *
 *  Callers in a non-transaction context should keep using auditCreateNode
 *  (best-effort, never throws). */
export function auditCreateNodeStrict(input: {
  action: Parameters<typeof auditCreateNode>[0]["action"];
  user_id?: string | null;
  username?: string | null;
  network_id?: string | null;
  target_id?: string | null;
  detail: Record<string, unknown>;
}): void {
  db.run(
    `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, network_id)
     VALUES (?1, ?2, ?3, 'node_create_request', ?4, ?5, ?6)`,
    [
      input.user_id || null,
      input.username || null,
      input.action,
      input.target_id || null,
      JSON.stringify(input.detail),
      input.network_id || null,
    ],
  );
}

export function auditCreateNode(input: {
  action:
    | "create_node_dispatched"
    | "create_node_dispatch_attempted"
    | "create_node_rejected"
    | "create_node_succeeded"
    | "create_node_sweeper_revoked"
    | "daemon_capability_lied"                  // RFC-026 §9.3 D2 — daemon declared runtime support, child died before serving
    // RFC-027 §4.5 — stop/delete lifecycle audit action enum extension.
    // Re-using auditCreateNode is fine: the action column carries the
    // discriminator; target_type stays 'node_create_request' which is a
    // misnomer for stop/delete rows but updating the schema would force a
    // wider migration (see P1.1 issue).
    | "stop_node_dispatched"
    | "stop_node_completed"
    | "start_node_dispatched"
    | "start_node_completed"
    | "delete_node_dispatched"
    | "delete_node_completed"
    | "forced_stop_with_in_flight"
    | "backup_purged";
  user_id?: string | null;
  username?: string | null;
  network_id?: string | null;
  target_id?: string | null;   // request_id
  detail: Record<string, unknown>;
}): void {
  try {
    db.run(
      `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, network_id)
       VALUES (?1, ?2, ?3, 'node_create_request', ?4, ?5, ?6)`,
      [
        input.user_id || null,
        input.username || null,
        input.action,
        input.target_id || null,
        JSON.stringify(input.detail),
        input.network_id || null,
      ],
    );
  } catch (e: any) {
    console.warn(`[commhub] audit_log insert (create_node) failed: ${e?.message || e}`);
  }
}
