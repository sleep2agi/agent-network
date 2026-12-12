// #6140 — Digital Employee Feishu-style Profile Card (`GET /api/nodes/:node_id/profile-card`)
// & Node Performance Storage (`PUT /api/nodes/:node_id/performance`).
//
// Design invariants:
//   - Strict multi-tenant + #563 restricted-member ACL isolation via `addAgentNetworkScope`.
//   - Phase-1 response strictly omits runtime execution fields (hostname/server/model/runtime/workdir).
//   - Governance resolution priority:
//       1. `config_snapshot.managed_profile` (`profile_source: "snapshot"`)
//       2. Hub in-memory 5-minute TTL cache (`profile_source: "rules_cache"`)
//       3. Online + `rules_file_capable` live read via `node_rules_requests` doorbell
//          with bounded short wait (`profile_source: "rules_live"`), immediately expiring
//          timed-out `rf_pc_` rows so they never block manual `read/write_node_rules_file`.
//       4. Graceful degradation: HTTP 200 `{ has_managed_profile: false, governance: null, profile_source: "none" }`.
//   - `supervisor_node_id` is ALWAYS computed per-request within the same network AND caller's
//     ACL visibility (never cached across callers, never self-linked).
//   - `PUT /api/nodes/:node_id/performance`: strictly human owner/admin (with #3665 department
//     narrowing) OR same-network non-readonly node holding an explicit `node_grants` `rules·edit`
//     grant covering the target node.
//   - Pure SQL-92 + standard `ON CONFLICT(network_id, node_id) DO UPDATE SET` (SQLite + PostgreSQL,
//     zero `datetime('now')` / `julianday` / `json_extract` dialect warnings).

import { isHumanToken } from "./human-token.js";
import { resolveNodeCaller } from "./create-node.js";
import { db, logAudit } from "./db.js";
import { parseHubTimestamp } from "./hub-timestamp.js";
import {
  parseManagedProfile,
  parseStoredPerformance,
  sanitizeManagedProfileSnapshot,
  validateNodePerformance,
  type ManagedProfileGovernance,
  type NodePerformance,
} from "./managed-profile.js";
import {
  addAgentNetworkScope,
  addHumanNetworkScope,
  type RestNetworkScope,
} from "./network-scope.js";
import { grantLevelForTarget } from "./node-grants.js";
import { noteTerminalResultRead } from "./node-request-retention.js";
import { RULES_REQUEST_STALE_MS } from "./rules-file-result.js";
import { expireRulesFileRequest } from "./rules-file-timeout.js";
import { waitForRulesFileResult } from "./rules-file-waiter.js";
import { pushEvent } from "./push.js";
import { canUserManageNode, userManageScope } from "./user-grants.js";

// ── Schema (SQLite + PostgreSQL compatible, zero dialect functions) ──

db.exec(`
  CREATE TABLE IF NOT EXISTS node_performance (
    network_id       TEXT NOT NULL,
    node_id          TEXT NOT NULL,
    period           TEXT NOT NULL,
    performance_json TEXT NOT NULL,
    updated_by       TEXT,
    updated_at       TEXT NOT NULL,
    PRIMARY KEY (network_id, node_id)
  );
  CREATE INDEX IF NOT EXISTS idx_node_performance_net ON node_performance(network_id);
`);

// ── Constants ──

export const PROFILE_CACHE_TTL_MS = 5 * 60 * 1000;
export const PROFILE_NEGATIVE_CACHE_TTL_MS = 60 * 1000;
export const PROFILE_CACHE_MAX_ENTRIES = 2000;
export const PROFILE_EMP_INDEX_MAX_PER_NET = 5000;
export const PROFILE_CARD_LIVE_WAIT_DEFAULT_MS = 3000;
export const PROFILE_CARD_LIVE_WAIT_MAX_MS = 5000;
export const PERFORMANCE_MAX_BODY_BYTES = 32 * 1024;
export const NODE_ONLINE_THRESHOLD_MS = 5 * 60 * 1000;
const PROFILE_CARD_REQ_PREFIX = "rf_pc_";
const DEPARTMENT_MAX_WALK = 12;

export type ProfileSource = "snapshot" | "rules_cache" | "rules_live" | "none";

export interface ProfileCardGovernancePayload extends ManagedProfileGovernance {
  supervisor_node_id: string | null;
}

export interface ProfileCardAuthCtx {
  userId: string;
  networkId: string | null;
  username: string;
  tokenName: string | null;
  tokenId: string | null;
  isNodeChild: boolean;
}

export interface ProfileCardHttpOutcome {
  httpStatus: number;
  body: Record<string, unknown>;
}

// ── Bounded in-memory rules cache + employee_id index ──

interface RulesCacheEntry {
  governance: ManagedProfileGovernance | null;
  cachedAt: number;
  expiresAt: number;
}

const rulesProfileCache = new Map<string, RulesCacheEntry>();
const empIdIndex = new Map<string, Map<string, string>>();

function cacheKey(networkId: string, nodeId: string): string {
  return `${networkId}\0${nodeId}`;
}

export function indexManagedProfileEmployee(
  networkId: string,
  nodeId: string,
  employeeId: string | null | undefined,
): void {
  if (!networkId || !nodeId || !employeeId) return;
  let netMap = empIdIndex.get(networkId);
  if (!netMap) {
    netMap = new Map<string, string>();
    empIdIndex.set(networkId, netMap);
  }
  // Remove stale employee_id entries pointing to the same nodeId when a node changes empId.
  for (const [eid, nid] of netMap) {
    if (nid === nodeId && eid !== employeeId) {
      netMap.delete(eid);
    }
  }
  if (netMap.has(employeeId)) netMap.delete(employeeId);
  netMap.set(employeeId, nodeId);
  while (netMap.size > PROFILE_EMP_INDEX_MAX_PER_NET) {
    const oldest = netMap.keys().next().value;
    if (oldest === undefined) break;
    netMap.delete(oldest);
  }
}

function unindexNodeEmployee(networkId: string, nodeId: string): void {
  const netMap = empIdIndex.get(networkId);
  if (!netMap) return;
  for (const [eid, nid] of netMap) {
    if (nid === nodeId) netMap.delete(eid);
  }
  if (netMap.size === 0) empIdIndex.delete(networkId);
}

function setRulesCacheEntry(
  networkId: string,
  nodeId: string,
  governance: ManagedProfileGovernance | null,
  now = Date.now(),
): void {
  const key = cacheKey(networkId, nodeId);
  if (rulesProfileCache.has(key)) rulesProfileCache.delete(key);
  const ttl = governance ? PROFILE_CACHE_TTL_MS : PROFILE_NEGATIVE_CACHE_TTL_MS;
  rulesProfileCache.set(key, {
    governance,
    cachedAt: now,
    expiresAt: now + ttl,
  });
  while (rulesProfileCache.size > PROFILE_CACHE_MAX_ENTRIES) {
    const oldest = rulesProfileCache.keys().next().value;
    if (oldest === undefined) break;
    rulesProfileCache.delete(oldest);
  }
  if (governance?.employee_id) {
    indexManagedProfileEmployee(networkId, nodeId, governance.employee_id);
  }
}

function getRulesCacheEntry(
  networkId: string,
  nodeId: string,
  now = Date.now(),
): RulesCacheEntry | null {
  const key = cacheKey(networkId, nodeId);
  const entry = rulesProfileCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    rulesProfileCache.delete(key);
    return null;
  }
  return entry;
}

/**
 * Parse markdown from a completed `read_node_rules_file` ack and populate the
 * bounded 5-minute Hub profile cache (plus `empIdIndex`).
 */
export function cacheManagedProfileFromRules(
  networkId: string,
  nodeId: string,
  markdown: string | null | undefined,
  now = Date.now(),
): ManagedProfileGovernance | null {
  if (!networkId || !nodeId || nodeId.startsWith("session:")) return null;
  const parsed = typeof markdown === "string" ? parseManagedProfile(markdown) : null;
  setRulesCacheEntry(networkId, nodeId, parsed, now);
  return parsed;
}

/** Invalidate cached governance for a node (called after `write_node_rules_file` ack). */
export function invalidateManagedProfileCache(networkId: string, nodeId: string): void {
  if (!networkId || !nodeId) return;
  rulesProfileCache.delete(cacheKey(networkId, nodeId));
  unindexNodeEmployee(networkId, nodeId);
}

/** Test-only helper to clear in-memory profile caches between isolated test cases. */
export function clearManagedProfileCacheForTest(): void {
  rulesProfileCache.clear();
  empIdIndex.clear();
}

export function clampProfileCardWaitMs(
  raw: string | null,
  fallbackMs: number = PROFILE_CARD_LIVE_WAIT_DEFAULT_MS,
): number {
  if (raw === null || raw.trim() === "") return fallbackMs;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallbackMs;
  return Math.min(PROFILE_CARD_LIVE_WAIT_MAX_MS, Math.max(0, Math.floor(n)));
}

// ── Department path & supervisor lookup helpers ──

/**
 * Build recursive `-`-joined department path anchored at `networks.network_name`,
 * e.g. `TMAI-知识库团队（样板间）-产品设计组`. Returns `null` if node has no department.
 */
export function resolveDepartmentPath(
  networkId: string,
  departmentId: string | null | undefined,
): string | null {
  if (!networkId || !departmentId) return null;

  const chain: string[] = [];
  const visited = new Set<string>();
  let current: string | null = departmentId;

  for (let depth = 0; depth < DEPARTMENT_MAX_WALK && current; depth++) {
    if (visited.has(current)) break;
    visited.add(current);
    const row = db.get<{ name: string | null; parent_id: string | null }>(
      "SELECT name, parent_id FROM network_departments WHERE network_id = ?1 AND department_id = ?2",
      networkId,
      current,
    );
    if (!row) break;
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (name) chain.push(name);
    current = row.parent_id ? String(row.parent_id) : null;
  }

  if (chain.length === 0) return null;
  chain.reverse();

  const netRow = db.get<{ network_name: string | null }>(
    "SELECT network_name FROM networks WHERE network_id = ?1",
    networkId,
  );
  const netName = typeof netRow?.network_name === "string" ? netRow.network_name.trim() : "";
  // Omit the Hub's internal default network placeholder ("default") and avoid
  // duplicating when the root department already carries the network name.
  if (!netName || netName.toLowerCase() === "default" || chain[0] === netName) {
    return chain.join("-");
  }
  return `${netName}-${chain.join("-")}`;
}

function isNodeVisibleInNetwork(
  networkId: string,
  nodeId: string,
  scope: RestNetworkScope,
): boolean {
  const params: unknown[] = [networkId, nodeId];
  let sql = `SELECT node_id FROM nodes
              WHERE network_id = ?1 AND node_id = ?2
                AND (lifecycle_state IS NULL OR lifecycle_state != 'deleted')`;
  sql = addAgentNetworkScope(sql, params, scope, { alias: "alias", nodeId: "node_id" });
  sql += " LIMIT 1";
  return !!db.get<{ node_id: string }>(sql, ...params);
}

/**
 * Resolve `supervisor_node_id` strictly within the same network AND caller's
 * ACL visibility scope:
 *   1. Match by `supervisor_emp_id` via `empIdIndex` (verified live & visible).
 *   2. Cold-start fallback: scan visible nodes' `config_snapshot.managed_profile.employee_id`.
 *   3. Fallback by `supervisor_alias` against visible `nodes.alias` / `nodes.node_name`.
 * Never returns `targetNodeId` itself; returns `null` if absent or hidden by ACL.
 */
export function resolveSupervisorNodeId(
  networkId: string,
  targetNodeId: string,
  supervisorEmpId: string | null,
  supervisorAlias: string | null,
  scope: RestNetworkScope,
): string | null {
  if (!networkId) return null;

  if (supervisorEmpId) {
    const indexed = empIdIndex.get(networkId)?.get(supervisorEmpId);
    if (indexed && indexed !== targetNodeId && isNodeVisibleInNetwork(networkId, indexed, scope)) {
      return indexed;
    }

    // Cold-start scan over visible nodes with config_snapshot in the same network.
    const snapParams: unknown[] = [networkId, targetNodeId];
    let snapSql = `SELECT node_id, config_snapshot FROM nodes
                    WHERE network_id = ?1 AND node_id != ?2
                      AND (lifecycle_state IS NULL OR lifecycle_state != 'deleted')
                      AND config_snapshot IS NOT NULL`;
    snapSql = addAgentNetworkScope(snapSql, snapParams, scope, { alias: "alias", nodeId: "node_id" });
    const candidates = db.all<{ node_id: string; config_snapshot: string | null }>(snapSql, ...snapParams);
    for (const row of candidates) {
      if (!row.config_snapshot) continue;
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = typeof row.config_snapshot === "string"
          ? JSON.parse(row.config_snapshot)
          : (row.config_snapshot as Record<string, unknown>);
      } catch {
        continue;
      }
      const mp = sanitizeManagedProfileSnapshot(parsed?.managed_profile);
      if (!mp?.employee_id) continue;
      indexManagedProfileEmployee(networkId, row.node_id, mp.employee_id);
      if (mp.employee_id === supervisorEmpId) {
        return row.node_id;
      }
    }
  }

  if (supervisorAlias) {
    const aliasParams: unknown[] = [networkId, targetNodeId, supervisorAlias, supervisorAlias];
    let aliasSql = `SELECT node_id FROM nodes
                     WHERE network_id = ?1 AND node_id != ?2
                       AND (lifecycle_state IS NULL OR lifecycle_state != 'deleted')
                       AND (alias = ?3 OR node_name = ?4)`;
    aliasSql = addAgentNetworkScope(aliasSql, aliasParams, scope, { alias: "alias", nodeId: "node_id" });
    aliasSql += " ORDER BY updated_at DESC LIMIT 1";
    const row = db.get<{ node_id: string }>(aliasSql, ...aliasParams);
    if (row?.node_id) return row.node_id;
  }

  return null;
}

// ── Node & session queries ──

interface ProfileNodeRow {
  node_id: string;
  node_name: string | null;
  alias: string | null;
  network_id: string | null;
  avatar_url: string | null;
  department_id: string | null;
  config_snapshot: string | null;
  lifecycle_state: string | null;
  owner_user_id: string | null;
}

function findScopedNodeForCard(ref: string, scope: RestNetworkScope): ProfileNodeRow | null {
  const byIdParams: unknown[] = [ref];
  let byIdSql = `SELECT node_id, node_name, alias, network_id, avatar_url, department_id,
                        config_snapshot, lifecycle_state, owner_user_id
                   FROM nodes
                  WHERE node_id = ?1
                    AND (lifecycle_state IS NULL OR lifecycle_state != 'deleted')`;
  byIdSql = addAgentNetworkScope(byIdSql, byIdParams, scope, { alias: "alias", nodeId: "node_id" });
  byIdSql += " ORDER BY updated_at DESC LIMIT 1";
  const byId = db.get<ProfileNodeRow>(byIdSql, ...byIdParams);
  if (byId) return byId;

  const byAliasParams: unknown[] = [ref];
  let byAliasSql = `SELECT node_id, node_name, alias, network_id, avatar_url, department_id,
                           config_snapshot, lifecycle_state, owner_user_id
                      FROM nodes
                     WHERE alias = ?1
                       AND (lifecycle_state IS NULL OR lifecycle_state != 'deleted')`;
  byAliasSql = addAgentNetworkScope(byAliasSql, byAliasParams, scope, { alias: "alias", nodeId: "node_id" });
  byAliasSql += " ORDER BY updated_at DESC LIMIT 1";
  return db.get<ProfileNodeRow>(byAliasSql, ...byAliasParams) ?? null;
}

function extractSnapshotGovernance(rawSnapshot: string | null): ManagedProfileGovernance | null {
  if (!rawSnapshot) return null;
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = typeof rawSnapshot === "string"
      ? JSON.parse(rawSnapshot)
      : (rawSnapshot as Record<string, unknown>);
  } catch {
    return null;
  }
  return sanitizeManagedProfileSnapshot(parsed?.managed_profile);
}

interface SessionStatusSnapshot {
  status: string;
  isOnline: boolean;
  rawRulesAvailable: boolean;
}

function loadSessionStatus(
  networkId: string,
  nodeId: string,
  alias: string | null,
  now = Date.now(),
): SessionStatusSnapshot {
  const session = db.get<{
    status: string | null;
    last_seen_at: string | null;
    rules_file_capable: number | null;
  }>(
    `SELECT status, last_seen_at, rules_file_capable
       FROM sessions
      WHERE network_id = ?1 AND (node_id = ?2 OR alias = ?3)
      ORDER BY updated_at DESC LIMIT 1`,
    networkId,
    nodeId,
    alias ?? nodeId,
  );
  if (!session) {
    return { status: "offline", isOnline: false, rawRulesAvailable: false };
  }
  const rawRulesAvailable = session.rules_file_capable === 1;
  const rawStatus = typeof session.status === "string" && session.status.trim()
    ? session.status.trim()
    : "offline";
  if (rawStatus.toLowerCase() === "offline") {
    return { status: "offline", isOnline: false, rawRulesAvailable };
  }
  const lastSeenMs = parseHubTimestamp(session.last_seen_at);
  if (lastSeenMs !== null && now - lastSeenMs > NODE_ONLINE_THRESHOLD_MS) {
    return { status: "offline", isOnline: false, rawRulesAvailable };
  }
  return { status: rawStatus, isOnline: true, rawRulesAvailable };
}

function loadStoredNodePerformance(networkId: string, nodeId: string): NodePerformance | null {
  const row = db.get<{ performance_json: string | null }>(
    "SELECT performance_json FROM node_performance WHERE network_id = ?1 AND node_id = ?2",
    networkId,
    nodeId,
  );
  return parseStoredPerformance(row?.performance_json);
}

// ── Live rules_file doorbell fetch with bounded short wait ──

async function fetchLiveManagedProfile(
  networkId: string,
  nodeId: string,
  alias: string | null,
  waitMs: number,
  signal?: AbortSignal | null,
  now = Date.now(),
): Promise<{ source: ProfileSource; governance: ManagedProfileGovernance | null }> {
  if (waitMs <= 0) {
    return { source: "none", governance: null };
  }

  // Check for an already in-flight `op='read'` request on this node.
  const inFlight = db.get<{ request_id: string; created_at: number; pulled_at: number | null }>(
    `SELECT request_id, created_at, pulled_at FROM node_rules_requests
      WHERE node_id = ?1 AND network_id = ?2 AND op = 'read' AND status IN ('pending', 'in_progress')
      ORDER BY created_at DESC LIMIT 1`,
    nodeId,
    networkId,
  );

  let requestId: string;
  let ownRequest = false;
  let piggybackExternal = false;

  if (inFlight) {
    const age = now - (inFlight.pulled_at ?? inFlight.created_at);
    if (age <= RULES_REQUEST_STALE_MS) {
      requestId = inFlight.request_id;
      piggybackExternal = !requestId.startsWith(PROFILE_CARD_REQ_PREFIX);
    } else if (inFlight.request_id.startsWith(PROFILE_CARD_REQ_PREFIX)) {
      expireRulesFileRequest(
        inFlight.request_id,
        now,
        `superseded after ${RULES_REQUEST_STALE_MS}ms without ack`,
      );
      requestId = `${PROFILE_CARD_REQ_PREFIX}${crypto.randomUUID()}`;
      ownRequest = true;
    } else {
      // Stale external read request — don't mutate another caller's row, just degrade cleanly.
      return { source: "none", governance: null };
    }
  } else {
    requestId = `${PROFILE_CARD_REQ_PREFIX}${crypto.randomUUID()}`;
    ownRequest = true;
  }

  if (ownRequest) {
    db.run(
      `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, status, created_at, created_by_token)
       VALUES (?1, ?2, ?3, 'read', NULL, 'pending', ?4, 'profile_card_read')`,
      [requestId, nodeId, networkId, now],
    );
    if (alias) {
      pushEvent(alias, { type: "rules_file", request_id: requestId }, networkId);
    }
  }

  await waitForRulesFileResult(requestId, waitMs, signal);

  const doneRow = db.get<{
    status: string;
    file_exists: number | null;
    result_content: string | null;
  }>(
    "SELECT status, file_exists, result_content FROM node_rules_requests WHERE request_id = ?1",
    requestId,
  );

  if (!doneRow) {
    return { source: "none", governance: null };
  }

  if (doneRow.status === "done") {
    // Only stamp terminal read retention on our own `rf_pc_` rows; never interfere with external readers.
    if (!piggybackExternal) {
      noteTerminalResultRead(requestId, Date.now());
    }
    if (doneRow.file_exists === 0 || typeof doneRow.result_content !== "string") {
      setRulesCacheEntry(networkId, nodeId, null, Date.now());
      return { source: "none", governance: null };
    }
    const parsed = parseManagedProfile(doneRow.result_content);
    setRulesCacheEntry(networkId, nodeId, parsed, Date.now());
    if (parsed) {
      return { source: "rules_live", governance: parsed };
    }
    return { source: "none", governance: null };
  }

  if (doneRow.status === "pending" || doneRow.status === "in_progress") {
    if (ownRequest) {
      // Expire immediately so timed-out card fetches never block manual read/write_node_rules_file.
      expireRulesFileRequest(requestId, Date.now(), "profile_card_live_timeout");
    }
    return { source: "none", governance: null };
  }

  if (!piggybackExternal) {
    noteTerminalResultRead(requestId, Date.now());
  }
  return { source: "none", governance: null };
}

// ── Public REST handlers ──

export interface GetProfileCardInput {
  ref: string;
  scope: RestNetworkScope;
  refresh?: boolean;
  waitMs?: number;
  signal?: AbortSignal | null;
  now?: number;
}

/** `GET /api/nodes/:node_id/profile-card` */
export async function getNodeProfileCard(input: GetProfileCardInput): Promise<ProfileCardHttpOutcome> {
  if (input.scope.denied) {
    return { httpStatus: 403, body: { ok: false, error: input.scope.denied } };
  }

  const now = input.now ?? Date.now();
  const node = findScopedNodeForCard(input.ref, input.scope);
  if (!node) {
    return { httpStatus: 404, body: { ok: false, error: "node_not_found" } };
  }

  const networkId = node.network_id || "default";
  const sessionInfo = loadSessionStatus(networkId, node.node_id, node.alias, now);
  const departmentPath = resolveDepartmentPath(networkId, node.department_id);

  // Governance 3-tier resolution: snapshot -> rules_cache -> rules_live -> none
  let profileSource: ProfileSource = "none";
  let rawGovernance: ManagedProfileGovernance | null = null;

  const snapGov = extractSnapshotGovernance(node.config_snapshot);
  if (snapGov) {
    profileSource = "snapshot";
    rawGovernance = snapGov;
    indexManagedProfileEmployee(networkId, node.node_id, snapGov.employee_id);
  } else {
    const cached = input.refresh ? null : getRulesCacheEntry(networkId, node.node_id, now);
    if (cached) {
      if (cached.governance) {
        profileSource = "rules_cache";
        rawGovernance = cached.governance;
      } else {
        profileSource = "none";
        rawGovernance = null;
      }
    } else if (sessionInfo.isOnline && sessionInfo.rawRulesAvailable) {
      const waitMs = input.waitMs ?? PROFILE_CARD_LIVE_WAIT_DEFAULT_MS;
      const live = await fetchLiveManagedProfile(
        networkId,
        node.node_id,
        node.alias,
        waitMs,
        input.signal,
        now,
      );
      profileSource = live.source;
      rawGovernance = live.governance;
    }
  }

  let governance: ProfileCardGovernancePayload | null = null;
  if (rawGovernance) {
    const supervisorNodeId = resolveSupervisorNodeId(
      networkId,
      node.node_id,
      rawGovernance.supervisor_emp_id,
      rawGovernance.supervisor_alias,
      input.scope,
    );
    governance = {
      ...rawGovernance,
      supervisor_node_id: supervisorNodeId,
    };
  }

  const performance = loadStoredNodePerformance(networkId, node.node_id);

  return {
    httpStatus: 200,
    body: {
      ok: true,
      node_id: node.node_id,
      alias: node.alias ?? node.node_name ?? node.node_id,
      status: sessionInfo.status,
      avatar_url: node.avatar_url ?? null,
      department_id: node.department_id ?? null,
      department_path: departmentPath,
      has_managed_profile: governance !== null,
      profile_source: profileSource,
      governance,
      performance,
      raw_rules_available: sessionInfo.rawRulesAvailable,
    },
  };
}

// ── PUT /api/nodes/:node_id/performance ──

export interface PutPerformanceInput {
  ref: string;
  auth: ProfileCardAuthCtx | null;
  rawCredential: string;
  isAdmin: boolean;
  requestedNetworkId: string | null;
  scope: RestNetworkScope;
  networkRole: (networkId: string) => string | null;
  rawBody: unknown;
  clientIp?: string | null;
  nowIso?: string;
}

interface TargetPerformanceNodeRow {
  node_id: string;
  alias: string | null;
  network_id: string | null;
  department_id: string | null;
  lifecycle_state: string | null;
}

type ResolveWriteTargetResult =
  | { ok: true; node: TargetPerformanceNodeRow; networkId: string }
  | { ok: false; httpStatus: 400 | 403 | 404; body: Record<string, unknown> };

function resolveTargetNodeForPerformanceWrite(
  ref: string,
  auth: ProfileCardAuthCtx | null,
  isAdmin: boolean,
  requestedNetworkId: string | null,
  scope: RestNetworkScope,
  networkRole: (networkId: string) => string | null,
): ResolveWriteTargetResult {
  const reqNet = requestedNetworkId && requestedNetworkId.trim() ? requestedNetworkId.trim() : null;

  // Node token: strictly pinned to its bound network.
  if (auth?.networkId) {
    if (reqNet && reqNet !== auth.networkId) {
      return {
        ok: false,
        httpStatus: 403,
        body: { ok: false, error: "cross_network_forbidden", message: "node token cannot target another network" },
      };
    }
    const inNet = db.get<TargetPerformanceNodeRow>(
      `SELECT node_id, alias, network_id, department_id, lifecycle_state
         FROM nodes
        WHERE network_id = ?1 AND (node_id = ?2 OR alias = ?3)
          AND (lifecycle_state IS NULL OR lifecycle_state != 'deleted')
        ORDER BY CASE WHEN node_id = ?4 THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`,
      auth.networkId,
      ref,
      ref,
      ref,
    );
    if (inNet) {
      return { ok: true, node: inNet, networkId: auth.networkId };
    }
    const elsewhere = db.get<{ node_id: string }>(
      `SELECT node_id FROM nodes
        WHERE node_id = ?1 AND (lifecycle_state IS NULL OR lifecycle_state != 'deleted')
        LIMIT 1`,
      ref,
    );
    if (elsewhere) {
      return {
        ok: false,
        httpStatus: 403,
        body: { ok: false, error: "cross_network_forbidden", message: "node belongs to another network" },
      };
    }
    return { ok: false, httpStatus: 404, body: { ok: false, error: "node_not_found" } };
  }

  // Human / admin caller
  if (scope.denied) {
    return { ok: false, httpStatus: 403, body: { ok: false, error: "cross_network_forbidden", message: scope.denied } };
  }

  // Try exact node_id first (node_id is globally unique).
  const byId = db.get<TargetPerformanceNodeRow>(
    `SELECT node_id, alias, network_id, department_id, lifecycle_state
       FROM nodes
      WHERE node_id = ?1 AND (lifecycle_state IS NULL OR lifecycle_state != 'deleted')
      LIMIT 1`,
    ref,
  );
  if (byId) {
    const netId = byId.network_id || "default";
    if (reqNet && reqNet !== netId) {
      return {
        ok: false,
        httpStatus: 403,
        body: { ok: false, error: "cross_network_forbidden", message: "node belongs to another network" },
      };
    }
    if (!isAdmin && !networkRole(netId)) {
      return {
        ok: false,
        httpStatus: 403,
        body: { ok: false, error: "cross_network_forbidden", message: "access denied to node network" },
      };
    }
    return { ok: true, node: byId, networkId: netId };
  }

  // Fallback by alias within caller's network scope (human networks, not agent-restricted).
  const aliasParams: unknown[] = [ref];
  let aliasSql = `SELECT node_id, alias, network_id, department_id, lifecycle_state
                    FROM nodes
                   WHERE alias = ?1 AND (lifecycle_state IS NULL OR lifecycle_state != 'deleted')`;
  aliasSql = addHumanNetworkScope(aliasSql, aliasParams, scope, "network_id");
  aliasSql += " ORDER BY updated_at DESC LIMIT 3";
  const matches = db.all<TargetPerformanceNodeRow>(aliasSql, ...aliasParams);
  if (matches.length === 1) {
    const node = matches[0]!;
    return { ok: true, node, networkId: node.network_id || "default" };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      httpStatus: 400,
      body: { ok: false, error: "ambiguous_node_alias", message: "node alias matches multiple networks; pass network_id" },
    };
  }
  return { ok: false, httpStatus: 404, body: { ok: false, error: "node_not_found" } };
}

/** `PUT /api/nodes/:node_id/performance` */
export function putNodePerformance(input: PutPerformanceInput): ProfileCardHttpOutcome {
  if (!input.auth && !input.isAdmin) {
    return { httpStatus: 401, body: { ok: false, error: "auth_required" } };
  }

  const bodyNetId = (
    input.rawBody
    && typeof input.rawBody === "object"
    && !Array.isArray(input.rawBody)
    && typeof (input.rawBody as Record<string, unknown>).network_id === "string"
  )
    ? String((input.rawBody as Record<string, unknown>).network_id).trim() || null
    : null;
  const effectiveRequestedNet = input.requestedNetworkId?.trim() || bodyNetId || null;

  const targetRes = resolveTargetNodeForPerformanceWrite(
    input.ref,
    input.auth,
    input.isAdmin,
    effectiveRequestedNet,
    input.scope,
    input.networkRole,
  );
  if (!targetRes.ok) {
    return { httpStatus: targetRes.httpStatus, body: targetRes.body };
  }

  const { node: target, networkId } = targetRes;
  if (bodyNetId && bodyNetId !== networkId) {
    return {
      httpStatus: 403,
      body: { ok: false, error: "cross_network_forbidden", message: "body network_id does not match target node network" },
    };
  }

  // Strict write authorization:
  //   - Hub admin (including legacy admin token) OR human network owner/admin (with #3665 dept narrowing)
  //   - OR same-network non-readonly node holding explicit `node_grants` `rules·edit` grant covering target.
  const isNodeToken = !!(input.auth?.networkId || input.rawCredential.startsWith("ntok_"));
  let updatedBy = "hub_admin";
  let auditActorUserId: string | null = input.auth?.userId ?? null;
  let auditActorName: string | null = input.auth?.username ?? null;
  let viaNodeGrant = false;

  if (isNodeToken) {
    if (!input.auth?.networkId || input.auth.networkId !== networkId) {
      return {
        httpStatus: 403,
        body: { ok: false, error: "cross_network_forbidden", message: "node token cannot write across networks" },
      };
    }
    const caller = resolveNodeCaller(input.auth.tokenId);
    if (!caller.ok || caller.kind !== "node" || caller.networkId !== networkId) {
      return {
        httpStatus: 403,
        body: {
          ok: false,
          error: "performance_write_not_granted",
          message: "only explicitly authorized auditor nodes (rules·edit) can write node performance",
        },
      };
    }
    const callerNodeRow = db.get<{ permission_mode: string | null; owner_user_id: string | null }>(
      "SELECT permission_mode, owner_user_id FROM nodes WHERE network_id = ?1 AND node_id = ?2",
      networkId,
      caller.nodeId,
    );
    const callerMode = callerNodeRow?.permission_mode ?? null;
    if (callerMode === "readonly") {
      return {
        httpStatus: 403,
        body: {
          ok: false,
          error: "performance_write_not_granted",
          message: "readonly node cannot write node performance",
        },
      };
    }
    const level = grantLevelForTarget(networkId, caller.nodeId, "rules", target.node_id, callerMode);
    if (level !== "edit") {
      return {
        httpStatus: 403,
        body: {
          ok: false,
          error: "performance_write_not_granted",
          message: "node requires explicit rules·edit grant covering the target node to write performance",
        },
      };
    }
    updatedBy = `node:${caller.alias || caller.nodeId}`;
    auditActorUserId = callerNodeRow?.owner_user_id ?? input.auth.userId ?? null;
    auditActorName = caller.alias || caller.nodeId;
    viaNodeGrant = true;
  } else if (input.isAdmin) {
    updatedBy = input.auth?.username || input.auth?.userId || "hub_admin";
  } else {
    if (!input.auth?.userId || !isHumanToken(input.auth.tokenId)) {
      return {
        httpStatus: 403,
        body: { ok: false, error: "permission_denied", message: "human owner/admin or authorized auditor node required" },
      };
    }
    const role = input.networkRole(networkId);
    if (role !== "owner" && role !== "admin") {
      return {
        httpStatus: 403,
        body: { ok: false, error: "permission_denied", message: "only network owner or admin can write node performance" },
      };
    }
    if (role === "admin") {
      const manageScope = userManageScope(networkId, input.auth.userId);
      if (manageScope.kind === "departments" && manageScope.deptIds.size > 0 && !canUserManageNode(manageScope, target.department_id ?? null)) {
        return {
          httpStatus: 403,
          body: { ok: false, error: "out_of_scope", message: "this node is outside the departments you manage" },
        };
      }
    }
    updatedBy = input.auth.username || input.auth.userId;
  }

  // Validate payload strictly
  const validated = validateNodePerformance(input.rawBody, input.nowIso ?? new Date().toISOString());
  if (!validated.ok) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        error: validated.error,
        ...(validated.field ? { field: validated.field } : {}),
        message: validated.message,
      },
    };
  }

  const perf = validated.performance;
  db.run(
    `INSERT INTO node_performance (network_id, node_id, period, performance_json, updated_by, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(network_id, node_id) DO UPDATE SET
       period = excluded.period,
       performance_json = excluded.performance_json,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    [
      networkId,
      target.node_id,
      perf.period,
      JSON.stringify(perf),
      updatedBy,
      perf.updated_at,
    ],
  );

  try {
    logAudit(
      auditActorUserId,
      auditActorName,
      "node_performance_updated",
      "node",
      target.node_id,
      JSON.stringify({
        period: perf.period,
        score: perf.score,
        tier: perf.tier,
        via_node_grant: viaNodeGrant,
      }),
      input.clientIp ?? undefined,
      networkId,
    );
  } catch {}

  return {
    httpStatus: 200,
    body: {
      ok: true,
      node_id: target.node_id,
      performance: perf,
    },
  };
}
