// ANet Hub 密钥授权与分发 Phase 2 — 持久化声明式授权（secret_grants）、离线自动对账同步、全网轮换、秒级吊销与无明文审计。
//
// 硬安全不变量：
//   1. 管理写面（create/revoke/list/audit）严格要求 owner/admin 人类令牌（!isNode）；
//   2. 节点同步面（sync/ack）严格绑定调用方节点令牌对应的 (networkId, nodeId)，节点绝不能拉取或确认别的节点的密钥；
//   3. 任何管理 API、列表、审计日志、ACK 回执严禁出现明文值；明文仅在 syncSecretGrantsForNode 返回给目标节点的 upserts diff 中单向出现一次；
//   4. 传输门禁（secretTransportVerdict）在解密下发前拦截不安全明文传输策略；
//   5. 渐进双轨兼容：不干扰老节点 node-secrets.json / scoped-secrets.json，未设主密钥时管理建授权不崩、仅拉取明文时优雅返回 vault_master_key_missing。
import { randomUUID } from "node:crypto";
import { db, secretGrantsSchemaHealth } from "./db.js";
import { getUserNetworkRole } from "./auth.js";
import { buildControllableMap } from "./node-lifecycle-controllable.js";
import { validScopedSecretKey } from "./shared/scoped-secret-contract.js";
import { observeSecretWrite, transportOf } from "./env-transport-gate.js";
import { secretTransportVerdict } from "./env-transport-policy.js";
import { SECRET_ACTIVATION_STATES, type SecretActivation } from "./scoped-secrets.js";
import { isValidEnvelopePublicKey, sealSecretForNode, type SealedSecretEnvelope } from "./secret-envelope.js";
import {
  descriptionMatchesSecretValue,
  isValidSecretDeliveryMode,
  looksLikeSecretPlaintext,
  normalizeSecretDescription,
  normalizeSecretGroupName,
  VaultError,
  vaultDelete,
  vaultGet,
  vaultGetMeta,
  vaultListKeys,
  vaultSetDeliveryMode,
  vaultSetDescription,
  vaultSetGroupName,
  type SecretDeliveryMode,
} from "./vault.js";

export type GrantTargetType = "node" | "daemon";
export type GrantStatus = "active" | "revoked" | "expired" | "superseded";
export type SecretGrantUsageScope = "runtime_env" | "broker_deploy_vercel";
export type BrokerUsageScope = "broker_deploy_vercel";
export const SECRET_GRANT_USAGE_SCOPES = ["runtime_env", "broker_deploy_vercel"] as const;
export const BROKER_USAGE_SCOPES = ["broker_deploy_vercel"] as const;
export const BROKER_ALLOWED_KEYS_BY_SCOPE: Record<BrokerUsageScope, readonly string[]> = {
  broker_deploy_vercel: ["VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"],
};
export const BROKER_REQUIRED_KEYS_BY_SCOPE: Record<BrokerUsageScope, readonly string[]> = {
  broker_deploy_vercel: ["VERCEL_TOKEN"],
};

export function isValidSecretGrantUsageScope(v: unknown): v is SecretGrantUsageScope {
  return v === "runtime_env" || v === "broker_deploy_vercel";
}

export function isBrokerUsageScope(v: unknown): v is BrokerUsageScope {
  return v === "broker_deploy_vercel";
}

export function normalizeUsageScope(v: unknown): SecretGrantUsageScope {
  return v === "broker_deploy_vercel" ? "broker_deploy_vercel" : "runtime_env";
}

export type GrantSyncState =
  | "synced"
  | "pending_verification"
  | "broker_ready"
  | "broker_degraded"
  | "pending_restart"
  | "pending_sync"
  | "pending_revoke"
  | "revoked_shadowed"
  | "revoked_pending_idle"
  | "revoked_pending_restart"
  | "revoked_cleaned"
  | "expired"
  | "shadowed"
  | "unsupported"
  | "failed";

type Human = { userId?: string | null; isNode: boolean; networkId: string | null };
type NodeCaller = { ok: false; error: string } | { ok: true; networkId: string; nodeId: string; alias: string };

const MAX_GRANTS_PER_BATCH = 100;
const MAX_LOCAL_STATE_ITEMS = 256;
export const MAX_BATCH_VAULT_KEYS = 50;
export const MAX_BATCH_TARGETS = 100;
export const MAX_BATCH_CELLS = 200;
export const DEFAULT_BATCH_DEADLINE_MS = 20_000;
const BATCH_YIELD_EVERY_CELLS = 10;
const BATCH_YIELD_EVERY_MS = 20;

export type SecretGrantPolicyDecision =
  | { allow: true }
  | { allow: false; error: string; message?: string };

export type SecretGrantPolicyCheck = (ctx: {
  networkId: string;
  actorUserId: string;
  actorRole: string;
  vaultKey: string;
  targetType: GrantTargetType;
  targetId: string;
}) => SecretGrantPolicyDecision;

/**
 * Single-entry policy hook reserved for .317 owner_only enforcement.
 * Defaults to allow-all until admin confirms the .317 policy rules.
 * Shared by BOTH single `createSecretGrants` and batch `createSecretGrantsBatch` via `applySingleSecretGrantCell`.
 */
export const DEFAULT_SECRET_GRANT_POLICY_CHECK: SecretGrantPolicyCheck = () => ({ allow: true });

let activeSecretGrantPolicyCheck: SecretGrantPolicyCheck = DEFAULT_SECRET_GRANT_POLICY_CHECK;

/** Test-only helper to swap the single-entry .317 policy hook for both single and batch grant paths. */
export function setSecretGrantPolicyCheckForTest(fn: SecretGrantPolicyCheck | null): void {
  activeSecretGrantPolicyCheck = fn ?? DEFAULT_SECRET_GRANT_POLICY_CHECK;
}

const activeBatchNetworks = new Set<string>();

export function isSecretGrantUniqueConstraintError(err: unknown): boolean {
  const code = String((err as any)?.code ?? (err as any)?.errno ?? "");
  const msg = String((err as any)?.message ?? err ?? "");
  if (code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE") return true;
  return /UNIQUE constraint failed|duplicate key value violates unique constraint/i.test(msg);
}

const denied = (error: string, extra?: Record<string, unknown>) => ({ ok: false as const, error, ...(extra ?? {}) });

function authorizeHuman(h: Human) {
  if (h.isNode || !h.userId) return denied("user_token_required");
  if (!h.networkId) return denied("network_id_required");
  const role = getUserNetworkRole(h.userId, h.networkId);
  if (!role || !["owner", "admin"].includes(role)) return denied("secret_admin_required");
  return null;
}

function authorizeOwner(h: Human) {
  if (h.isNode || !h.userId) return denied("user_token_required");
  if (!h.networkId) return denied("network_id_required");
  const role = getUserNetworkRole(h.userId, h.networkId);
  if (role !== "owner") return denied("secret_owner_only");
  return null;
}

function isValidActivation(v: unknown): v is SecretActivation {
  return typeof v === "string" && (SECRET_ACTIVATION_STATES as readonly string[]).includes(v);
}

export function recordSecretAudit(entry: {
  networkId: string;
  actorId?: string | null;
  actorKind: "human" | "node" | "system";
  action: string;
  vaultKey: string;
  targetType?: string | null;
  targetId?: string | null;
  targetEnvName?: string | null;
  version?: number | null;
  detail?: string | null;
}, opts: { strict?: boolean } = {}): void {
  const write = () => {
    db.run(
      `INSERT INTO secret_audit_logs
        (audit_id, network_id, actor_id, actor_kind, action, vault_key, target_type, target_id, target_env_name, version, detail, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
      [
        `saud_${randomUUID()}`,
        entry.networkId,
        entry.actorId ?? null,
        entry.actorKind,
        entry.action,
        entry.vaultKey,
        entry.targetType ?? null,
        entry.targetId ?? null,
        entry.targetEnvName ?? null,
        entry.version ?? null,
        entry.detail ? entry.detail.slice(0, 300) : null,
        Date.now(),
      ],
    );
  };
  if (opts.strict) {
    write();
    return;
  }
  try {
    write();
  } catch { /* non-strict audit write must never crash read/sync path */ }
}

export interface ExpiredGrantNotice {
  networkId: string;
  alias: string;
  grantId: string;
  vaultKey: string;
}

/**
 * Expire any active grants whose TTL has elapsed (for one network or all networks).
 * Returns expired count and target aliases to proactively push `secret_grants_sync` SSE.
 */
export function sweepExpiredSecretGrants(networkId?: string, now = Date.now()): { expiredCount: number; notices: ExpiredGrantNotice[] } {
  const rows = networkId
    ? db.all<{ grant_id: string; network_id: string; vault_key: string; target_type: string; target_id: string; target_env_name: string; usage_scope: string | null }>(
        `SELECT grant_id, network_id, vault_key, target_type, target_id, target_env_name, usage_scope
           FROM secret_grants
          WHERE network_id = ?1 AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?2`,
        networkId, now,
      )
    : db.all<{ grant_id: string; network_id: string; vault_key: string; target_type: string; target_id: string; target_env_name: string; usage_scope: string | null }>(
        `SELECT grant_id, network_id, vault_key, target_type, target_id, target_env_name, usage_scope
           FROM secret_grants
          WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?1`,
        now,
      );
  if (rows.length === 0) return { expiredCount: 0, notices: [] };
  if (networkId) {
    db.run(
      `UPDATE secret_grants
          SET status = 'expired',
              synced_version = CASE WHEN COALESCE(usage_scope, 'runtime_env') != 'runtime_env' THEN 0 ELSE synced_version END,
              dispatched_version = CASE WHEN COALESCE(usage_scope, 'runtime_env') != 'runtime_env' THEN 0 ELSE dispatched_version END,
              updated_at = ?2
        WHERE network_id = ?1 AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?2`,
      [networkId, now],
    );
  } else {
    db.run(
      `UPDATE secret_grants
          SET status = 'expired',
              synced_version = CASE WHEN COALESCE(usage_scope, 'runtime_env') != 'runtime_env' THEN 0 ELSE synced_version END,
              dispatched_version = CASE WHEN COALESCE(usage_scope, 'runtime_env') != 'runtime_env' THEN 0 ELSE dispatched_version END,
              updated_at = ?1
        WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?1`,
      [now],
    );
  }
  for (const r of rows) {
    if (isBrokerUsageScope(r.usage_scope)) {
      db.run(
        `UPDATE secret_grant_node_states
            SET synced_version = 0, dispatched_version = 0, updated_at = ?2
          WHERE grant_id = ?1`,
        [r.grant_id, now],
      );
    }
  }
  const notices: ExpiredGrantNotice[] = [];
  const seenNotice = new Set<string>();
  const addNotice = (net: string, alias: string, grantId: string, vaultKey: string) => {
    const k = `${net}\0${alias}\0${grantId}`;
    if (seenNotice.has(k)) return;
    seenNotice.add(k);
    notices.push({ networkId: net, alias, grantId, vaultKey });
  };
  for (const r of rows) {
    recordSecretAudit({
      networkId: r.network_id,
      actorId: null,
      actorKind: "system",
      action: "grant_expire",
      vaultKey: r.vault_key,
      targetType: r.target_type,
      targetId: r.target_id,
      targetEnvName: r.target_env_name,
      detail: `grant=${r.grant_id}`,
    });
    if (r.target_type === "node") {
      const n = db.get<{ alias: string }>("SELECT alias FROM nodes WHERE network_id = ?1 AND node_id = ?2", r.network_id, r.target_id);
      if (n?.alias) addNotice(r.network_id, n.alias, r.grant_id, r.vault_key);
    } else if (r.target_type === "daemon") {
      for (const alias of resolveDaemonNotifyAliasesForCleanup(r.network_id, r.target_id, r.grant_id)) {
        addNotice(r.network_id, alias, r.grant_id, r.vault_key);
      }
    }
  }
  return { expiredCount: rows.length, notices };
}

/** Backwards-compatible wrapper returning expired count for a single network. */
export function expireElapsedSecretGrants(networkId: string, now = Date.now()): number {
  return sweepExpiredSecretGrants(networkId, now).expiredCount;
}

export type VaultGrantUnsupportedReason =
  | "external_secret_server_unsupported"
  | "secret_grants_not_capable";

/**
 * Explicit-marker check for external/shared long-lived servers (shared OpenCode,
 * borrowed V1, external Codex app-server). Returns `false` for missing snapshots,
 * snapshots omitting `secret_grants_capable`, or corrupt JSON — so sync/ack/display
 * never misclassify an online agent-node as unsupported and wipe its live keys
 * (Repro EA / EB / EC).
 */
export function isExplicitExternalSecretServer(
  snap: Record<string, any> | null | undefined,
): boolean {
  const s = snap && typeof snap === "object" ? snap : {};
  const flags = (s.flags && typeof s.flags === "object") ? s.flags as Record<string, any> : {};
  return Boolean(
    s.external_secret_server === true
    || flags.opencodeSharedServerUrl
    || flags.opencodeBorrowedV1
    || flags.codexAppServerUrl
    || s.opencodeSharedServerUrl
    || s.codexAppServerUrl,
  );
}

/**
 * Strict capability gate used ONLY for grant creation (`createSecretGrants`) and
 * capability projection (`/api/nodes`, `/api/status`):
 *   1. Explicit external/shared long-lived servers are rejected even if an older/spoofed snapshot sets `secret_grants_capable`.
 *   2. Any regular node that has not advertised `secret_grants_capable === true` is rejected (automatically blocking
 *      `claude-code`, `tmwork-opencode-plugin`, `dsh`, and older pre-Phase-2 agent-nodes without a hardcoded denylist).
 */
export function vaultGrantUnsupportedReason(
  snap: Record<string, any> | null | undefined,
): VaultGrantUnsupportedReason | null {
  if (isExplicitExternalSecretServer(snap)) {
    return "external_secret_server_unsupported";
  }
  const s = snap && typeof snap === "object" ? snap : {};
  if (s.secret_grants_capable !== true) {
    return "secret_grants_not_capable";
  }
  return null;
}

export interface SecretBrokerCapability {
  capable: boolean;
  scopes: BrokerUsageScope[];
  keys: string[] | null;
  unsupported_reason: string | null;
}

const BROKER_REASON_RE = /^[a-z0-9_.-]{1,80}$/;

/**
 * Extract and strictly sanitize a node's shared-server deploy broker capability
 * from `config_snapshot` (supports compact nested `secret_broker` wire object
 * used in `report_status`, as well as flat `secret_broker_*` fields).
 */
export function extractSecretBrokerCapability(
  snap: Record<string, any> | null | undefined,
): SecretBrokerCapability {
  const s = snap && typeof snap === "object" && !Array.isArray(snap) ? snap : {};
  const nested = s.secret_broker && typeof s.secret_broker === "object" && !Array.isArray(s.secret_broker)
    ? s.secret_broker as Record<string, any>
    : null;

  const rawCapable = nested !== null ? nested.capable : s.secret_broker_capable;
  const rawScopes = nested !== null ? nested.scopes : s.secret_broker_scopes;
  const rawKeys = nested !== null ? nested.keys : s.secret_broker_keys;
  const rawReason = nested !== null ? nested.unsupported_reason : s.secret_broker_unsupported_reason;

  const scopes: BrokerUsageScope[] = Array.isArray(rawScopes)
    ? [...new Set(rawScopes.filter((sc): sc is BrokerUsageScope => isBrokerUsageScope(sc)))].sort()
    : [];

  const allowedUnion = new Set<string>();
  for (const sc of scopes) {
    for (const k of BROKER_ALLOWED_KEYS_BY_SCOPE[sc]) allowedUnion.add(k);
  }

  let keys: string[] | null = null;
  if (Array.isArray(rawKeys)) {
    keys = [...new Set(
      rawKeys.filter((k): k is string => typeof k === "string" && validScopedSecretKey(k) && (scopes.length === 0 || allowedUnion.has(k))),
    )].sort().slice(0, 32);
  }

  const capable = rawCapable === true && scopes.length > 0 && (keys === null || keys.length > 0);
  const cleanReason = !capable && typeof rawReason === "string" && BROKER_REASON_RE.test(rawReason.trim())
    ? rawReason.trim()
    : null;

  return {
    capable,
    scopes: capable ? scopes : [],
    keys: capable ? keys : null,
    unsupported_reason: cleanReason,
  };
}

/**
 * In-place sanitizer called during `report_status` snapshot ingestion.
 * Normalizes into compact `copy.secret_broker` and drops malformed shapes
 * without ever rejecting a node heartbeat.
 */
export function sanitizeSecretBrokerSnapshotInPlace(copy: Record<string, any>): void {
  const cap = extractSecretBrokerCapability(copy);
  delete copy.secret_broker;
  delete copy.secret_broker_capable;
  delete copy.secret_broker_scopes;
  delete copy.secret_broker_keys;
  delete copy.secret_broker_unsupported_reason;
  if (cap.capable) {
    copy.secret_broker = {
      capable: true,
      scopes: cap.scopes,
      ...(cap.keys !== null ? { keys: cap.keys } : {}),
    };
  } else if (cap.unsupported_reason) {
    copy.secret_broker = {
      capable: false,
      unsupported_reason: cap.unsupported_reason,
    };
  }
}

/**
 * Extract the explicit deliverable secret key allowlist from a node's config_snapshot.
 * Returns `null` when unrestricted (most runtimes), or a `Set<string>` (possibly empty,
 * e.g. OpenCode V1) when the node restricts which env var names can reach its runtime.
 */
export function deliverableSecretKeysOf(
  snap: Record<string, any> | null | undefined,
): Set<string> | null {
  const s = snap && typeof snap === "object" ? snap : null;
  if (!s || !Array.isArray(s.secret_grants_deliverable_keys)) return null;
  const out = new Set<string>();
  for (const k of s.secret_grants_deliverable_keys) {
    if (typeof k === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)) {
      out.add(k);
    }
  }
  return out;
}

function resolveDaemonChildren(
  networkId: string,
  daemonId: string,
  opts: { includeUnsupported?: boolean } = {},
): Array<{ node_id: string; alias: string; grants_capable: boolean }> {
  const ownership = buildControllableMap(
    db.all<{ request_id: string; daemon_node_id: string }>("SELECT request_id, daemon_node_id FROM node_create_requests WHERE network_id = ?1", networkId),
    db.all<{ node_id: string; daemon_node_id: string }>("SELECT node_id, daemon_node_id FROM node_daemon_bindings WHERE network_id = ?1 AND status = 'active'", networkId),
  );
  const childIds: string[] = [];
  for (const [nodeId, ownerDaemonId] of ownership) {
    if (ownerDaemonId === daemonId) childIds.push(nodeId);
  }
  if (childIds.length === 0) return [];

  const out: Array<{ node_id: string; alias: string; grants_capable: boolean }> = [];
  const CHUNK_SIZE = 200;
  for (let i = 0; i < childIds.length; i += CHUNK_SIZE) {
    const chunk = childIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map((_, idx) => `?${idx + 2}`).join(",");
    const rows = db.all<{ node_id: string; alias: string | null; config_snapshot: string | null }>(
      `SELECT node_id, alias, config_snapshot FROM nodes WHERE network_id = ?1 AND node_id IN (${placeholders})`,
      networkId,
      ...chunk,
    );
    for (const n of rows) {
      if (typeof n.alias !== "string") continue;
      let snap: any = null;
      try { snap = JSON.parse(n.config_snapshot ?? "{}"); } catch {}
      const grantsCapable = vaultGrantUnsupportedReason(snap) === null;
      if (!opts.includeUnsupported && !grantsCapable) continue;
      out.push({ node_id: n.node_id, alias: n.alias, grants_capable: grantsCapable });
    }
  }
  return out;
}

/**
 * Repro BB: Revocation / deletion / expiry notifications for a daemon grant MUST reach BOTH:
 *   - all current daemon children (including ones that later became unsupported/external), AND
 *   - any node that holds a `secret_grant_node_states` row for this grant (even if unbound or reconfigured).
 */
function resolveDaemonNotifyAliasesForCleanup(networkId: string, daemonId: string, grantId?: string): string[] {
  const aliases = new Set<string>();
  const childNodeIds = new Set<string>();
  for (const ch of resolveDaemonChildren(networkId, daemonId, { includeUnsupported: true })) {
    childNodeIds.add(ch.node_id);
    if (ch.alias) aliases.add(ch.alias);
  }
  const stateNodes = grantId
    ? db.all<{ node_id: string }>(
        "SELECT DISTINCT node_id FROM secret_grant_node_states WHERE network_id = ?1 AND grant_id = ?2",
        networkId, grantId,
      )
    : db.all<{ node_id: string }>(
        `SELECT DISTINCT st.node_id
           FROM secret_grant_node_states st
           JOIN secret_grants sg ON sg.grant_id = st.grant_id
          WHERE st.network_id = ?1 AND sg.target_type = 'daemon' AND sg.target_id = ?2`,
        networkId, daemonId,
      );
  for (const st of stateNodes) {
    if (childNodeIds.has(st.node_id)) continue;
    const n = db.get<{ alias: string | null }>(
      "SELECT alias FROM nodes WHERE network_id = ?1 AND node_id = ?2",
      networkId, st.node_id,
    );
    if (n?.alias) aliases.add(n.alias);
  }
  return [...aliases];
}

function resolveNodeParentDaemon(networkId: string, nodeId: string): string | null {
  const expectedReqId = nodeId.startsWith("node_") && nodeId.length > 5 ? `cr_${nodeId.slice(5)}` : null;
  const createRows = expectedReqId
    ? db.all<{ request_id: string; daemon_node_id: string }>(
        "SELECT request_id, daemon_node_id FROM node_create_requests WHERE network_id = ?1 AND request_id = ?2",
        networkId, expectedReqId,
      )
    : [];
  const bindingRows = db.all<{ node_id: string; daemon_node_id: string }>(
    "SELECT node_id, daemon_node_id FROM node_daemon_bindings WHERE network_id = ?1 AND node_id = ?2 AND status = 'active'",
    networkId, nodeId,
  );
  const ownership = buildControllableMap(createRows, bindingRows);
  return ownership.get(nodeId) ?? null;
}

export interface SecretGrantNodeStateProjection {
  node_id: string;
  alias: string | null;
  synced_version: number;
  sync_state: GrantSyncState;
  last_activation: string | null;
  last_error: string | null;
  last_synced_at: number | null;
}

export interface SecretGrantProjection {
  grant_id: string;
  network_id: string;
  vault_key: string;
  target_type: GrantTargetType;
  target_id: string;
  target_alias: string | null;
  target_env_name: string;
  delivery_mode: SecretDeliveryMode;
  usage_scope: SecretGrantUsageScope;
  status: GrantStatus;
  vault_version: number;
  vault_fingerprint: string | null;
  synced_version: number;
  sync_state: GrantSyncState;
  last_activation: string | null;
  last_error: string | null;
  node_grants_capable: boolean;
  granted_by: string;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  last_synced_at: number | null;
  child_states?: SecretGrantNodeStateProjection[];
}

function computeSyncState(row: {
  status: GrantStatus;
  usage_scope?: SecretGrantUsageScope;
  vault_version: number;
  synced_version: number;
  dispatched_version?: number;
  effective_delivery_mode?: SecretDeliveryMode;
  synced_delivery_mode?: string | null;
  last_activation: string | null;
  last_error: string | null;
  target_unsupported?: boolean;
}): GrantSyncState {
  const usageScope = normalizeUsageScope(row.usage_scope);
  if (isBrokerUsageScope(usageScope)) {
    if (row.status === "expired") return "expired";
    if (row.status === "revoked" || row.status === "superseded") return "revoked_cleaned";
    // Honest state machine for shared-server broker grants:
    //   - Never report `synced` (secrets are never pushed into shared server env/disk).
    //   - Degrade immediately to `unsupported` if node lost broker capability, or `broker_degraded` on error/degraded ack.
    //   - Require explicit verified readiness ACK at the current `vault_version` before entering `broker_ready`.
    if (row.target_unsupported) return "unsupported";
    if (row.last_error || row.last_activation === "broker_degraded") return "broker_degraded";
    if (
      row.last_activation === "broker_ready"
      && row.synced_version >= row.vault_version
      && row.vault_version > 0
    ) {
      return "broker_ready";
    }
    return "pending_verification";
  }

  if (row.last_error) return "failed";
  if (row.status === "expired" || row.status === "revoked" || row.status === "superseded") {
    if (row.synced_version > 0 || (row.dispatched_version ?? 0) > 0) return "pending_revoke";
    if (row.last_activation === "shadowed") return "revoked_shadowed";
    if (row.last_activation === "hot_pending_idle") return "revoked_pending_idle";
    if (row.last_activation === "next_start") return "revoked_pending_restart";
    return row.status === "expired" ? "expired" : "revoked_cleaned";
  }
  // Repro BA: Never falsely report `synced` (or `pending_sync`) on an active grant once its target
  // node has become unsupported (e.g. switched to external server or lost `secret_grants_capable`).
  if (row.target_unsupported) return "unsupported";
  if (row.synced_version >= row.vault_version && row.vault_version > 0) {
    if (row.synced_delivery_mode && row.effective_delivery_mode && row.synced_delivery_mode !== row.effective_delivery_mode) {
      return "pending_sync";
    }
    if (row.last_activation === "shadowed") return "shadowed";
    if (row.last_activation === "next_start") return "pending_restart";
    return "synced";
  }
  return "pending_sync";
}

function isGrantStillActionable(syncState: GrantSyncState): boolean {
  return (
    syncState === "pending_revoke"
    || syncState === "revoked_shadowed"
    || syncState === "revoked_pending_idle"
    || syncState === "revoked_pending_restart"
    || syncState === "failed"
    || syncState === "broker_degraded"
  );
}

const REVOKE_SEVERITY: Record<GrantSyncState, number> = {
  failed: 7,
  pending_revoke: 6,
  revoked_shadowed: 5,
  revoked_pending_idle: 4,
  revoked_pending_restart: 3,
  broker_degraded: 3,
  unsupported: 2,
  shadowed: 2,
  pending_verification: 1,
  pending_sync: 1,
  pending_restart: 1,
  broker_ready: 1,
  synced: 1,
  expired: 0,
  revoked_cleaned: 0,
};

const ACTIVE_SEVERITY: Record<GrantSyncState, number> = {
  failed: 5,
  broker_degraded: 5,
  unsupported: 4,
  pending_verification: 3,
  pending_sync: 3,
  shadowed: 2,
  pending_restart: 2,
  broker_ready: 1,
  synced: 1,
  pending_revoke: 0,
  revoked_shadowed: 0,
  revoked_pending_idle: 0,
  revoked_pending_restart: 0,
  revoked_cleaned: 0,
  expired: 0,
};

function projectGrants(networkId: string, rows: any[]): SecretGrantProjection[] {
  const secretRows = db.all<{ key: string; version: number | null; fingerprint: string | null; delivery_mode: string | null }>(
    "SELECT key, version, fingerprint, delivery_mode FROM network_secrets WHERE network_id = ?1", networkId,
  );
  const metaByKey = new Map(secretRows.map(r => [r.key, {
    version: Number(r.version ?? 1),
    fingerprint: r.fingerprint ?? null,
    delivery_mode: (r.delivery_mode === "memory_only" ? "memory_only" : "disk_0600") as SecretDeliveryMode,
  }]));
  const nodeRows = db.all<{ node_id: string; alias: string; config_snapshot: string | null }>(
    "SELECT node_id, alias, config_snapshot FROM nodes WHERE network_id = ?1", networkId,
  );
  const nodeById = new Map(nodeRows.map(n => {
    let snap: any = null;
    try { snap = JSON.parse(n.config_snapshot ?? "{}"); } catch {}
    return [n.node_id, {
      alias: n.alias,
      capable: vaultGrantUnsupportedReason(snap) === null,
      externalServer: isExplicitExternalSecretServer(snap),
      deliverableKeys: deliverableSecretKeysOf(snap),
      brokerCap: extractSecretBrokerCapability(snap),
    }];
  }));

  const stateRows = db.all<{
    grant_id: string;
    node_id: string;
    synced_version: number;
    dispatched_version: number;
    synced_delivery_mode: string | null;
    last_activation: string | null;
    last_error: string | null;
    last_synced_at: number | null;
  }>(
    "SELECT grant_id, node_id, synced_version, dispatched_version, synced_delivery_mode, last_activation, last_error, last_synced_at FROM secret_grant_node_states WHERE network_id = ?1",
    networkId,
  );
  const statesByGrant = new Map<string, Map<string, typeof stateRows[number]>>();
  for (const st of stateRows) {
    let m = statesByGrant.get(st.grant_id);
    if (!m) { m = new Map(); statesByGrant.set(st.grant_id, m); }
    m.set(st.node_id, st);
  }

  const projectOne = (r: any): SecretGrantProjection => {
    const meta = metaByKey.get(r.vault_key);
    const vaultVersion = meta?.version ?? 0;
    const nodeInfo = nodeById.get(r.target_id);
    const status = r.status as GrantStatus;
    const usageScope = normalizeUsageScope(r.usage_scope);
    const effectiveMode: SecretDeliveryMode = (
      isBrokerUsageScope(usageScope)
      || r.delivery_mode === "memory_only"
      || meta?.delivery_mode === "memory_only"
    )
      ? "memory_only"
      : "disk_0600";

    const grantStates = statesByGrant.get(r.grant_id);

    if (r.target_type === "daemon") {
      const currentChildren = resolveDaemonChildren(networkId, r.target_id);
      const childIds = new Set<string>(
        currentChildren
          .filter(c => {
            const dKeys = nodeById.get(c.node_id)?.deliverableKeys ?? null;
            return dKeys === null || dKeys.has(r.target_env_name);
          })
          .map(c => c.node_id),
      );
      if (grantStates) {
        for (const nid of grantStates.keys()) childIds.add(nid);
      }

      const childProjections: SecretGrantNodeStateProjection[] = [];
      for (const cid of childIds) {
        const st = grantStates?.get(cid);
        const cVer = st ? Number(st.synced_version ?? 0) : 0;
        const cDisp = st ? Number(st.dispatched_version ?? 0) : 0;
        const cMode = st?.synced_delivery_mode ?? null;
        const cAct = st?.last_activation ?? null;
        const cErr = st?.last_error ?? null;
        const cSyncAt = st?.last_synced_at !== null && st?.last_synced_at !== undefined ? Number(st.last_synced_at) : null;
        // For revoked/expired/superseded daemon grants, children that never had a state row were never synced or dispatched.
        if (status !== "active" && !st) continue;
        const cInfo = nodeById.get(cid);
        const cNotDeliverable = Boolean(cInfo?.deliverableKeys !== null && cInfo?.deliverableKeys !== undefined && !cInfo.deliverableKeys.has(r.target_env_name));
        childProjections.push({
          node_id: cid,
          alias: cInfo?.alias ?? null,
          synced_version: cVer,
          sync_state: computeSyncState({
            status,
            vault_version: vaultVersion,
            synced_version: cVer,
            dispatched_version: cDisp,
            effective_delivery_mode: effectiveMode,
            synced_delivery_mode: cMode,
            last_activation: cAct,
            last_error: cErr,
            target_unsupported: cInfo?.externalServer === true || cNotDeliverable,
          }),
          last_activation: cAct,
          last_error: cErr,
          last_synced_at: cSyncAt,
        });
      }

      let aggSyncState: GrantSyncState;
      let aggSyncedVersion: number;
      let aggActivation: string | null = r.last_activation ?? null;
      let aggError: string | null = r.last_error ?? null;
      let aggLastSyncedAt: number | null = r.last_synced_at !== null && r.last_synced_at !== undefined ? Number(r.last_synced_at) : null;

      if (childProjections.length === 0) {
        aggSyncedVersion = Number(r.synced_version ?? 0);
        aggSyncState = computeSyncState({
          status,
          vault_version: vaultVersion,
          synced_version: aggSyncedVersion,
          dispatched_version: Number(r.dispatched_version ?? 0),
          effective_delivery_mode: effectiveMode,
          synced_delivery_mode: r.synced_delivery_mode ?? null,
          last_activation: aggActivation,
          last_error: aggError,
        });
      } else if (status === "active") {
        aggSyncedVersion = Math.min(...childProjections.map(c => c.synced_version));
        const worst = childProjections.reduce((a, b) => ACTIVE_SEVERITY[b.sync_state] > ACTIVE_SEVERITY[a.sync_state] ? b : a);
        aggSyncState = worst.sync_state;
        aggActivation = worst.last_activation;
        aggError = worst.last_error;
        const syncTimes = childProjections.map(c => c.last_synced_at).filter((t): t is number => t !== null);
        aggLastSyncedAt = syncTimes.length > 0 ? Math.max(...syncTimes) : aggLastSyncedAt;
      } else {
        aggSyncedVersion = Math.max(...childProjections.map(c => c.synced_version));
        const worst = childProjections.reduce((a, b) => REVOKE_SEVERITY[b.sync_state] > REVOKE_SEVERITY[a.sync_state] ? b : a);
        aggSyncState = worst.sync_state;
        aggActivation = worst.last_activation;
        aggError = worst.last_error;
        const syncTimes = childProjections.map(c => c.last_synced_at).filter((t): t is number => t !== null);
        aggLastSyncedAt = syncTimes.length > 0 ? Math.max(...syncTimes) : aggLastSyncedAt;
      }

      return {
        grant_id: r.grant_id,
        network_id: r.network_id,
        vault_key: r.vault_key,
        target_type: "daemon" as const,
        target_id: r.target_id,
        target_alias: nodeInfo?.alias ?? null,
        target_env_name: r.target_env_name,
        delivery_mode: effectiveMode,
        usage_scope: usageScope,
        status,
        vault_version: vaultVersion,
        vault_fingerprint: meta?.fingerprint ?? null,
        synced_version: aggSyncedVersion,
        sync_state: aggSyncState,
        last_activation: aggActivation,
        last_error: aggError,
        node_grants_capable: nodeInfo?.capable ?? false,
        granted_by: r.granted_by,
        expires_at: r.expires_at !== null && r.expires_at !== undefined ? Number(r.expires_at) : null,
        created_at: Number(r.created_at),
        updated_at: Number(r.updated_at),
        last_synced_at: aggLastSyncedAt,
        child_states: childProjections,
      };
    }

    const st = grantStates?.get(r.target_id);
    const syncedVersion = st ? Number(st.synced_version ?? 0) : Number(r.synced_version ?? 0);
    const dispatchedVersion = st ? Number(st.dispatched_version ?? 0) : Number(r.dispatched_version ?? 0);
    const syncedDeliveryMode = st ? (st.synced_delivery_mode ?? null) : (r.synced_delivery_mode ?? null);
    const lastActivation = st ? (st.last_activation ?? null) : (r.last_activation ?? null);
    const lastError = st ? (st.last_error ?? null) : (r.last_error ?? null);
    const lastSyncedAt = st
      ? (st.last_synced_at !== null && st.last_synced_at !== undefined ? Number(st.last_synced_at) : null)
      : (r.last_synced_at !== null && r.last_synced_at !== undefined ? Number(r.last_synced_at) : null);

    const nodeBrokerUnsupported = isBrokerUsageScope(usageScope) && (
      !nodeInfo?.brokerCap?.capable
      || !nodeInfo.brokerCap.scopes.includes(usageScope)
      || !BROKER_ALLOWED_KEYS_BY_SCOPE[usageScope].includes(r.target_env_name)
      || (nodeInfo.brokerCap.keys !== null && !nodeInfo.brokerCap.keys.includes(r.target_env_name))
    );
    const nodeRuntimeUnsupported = !isBrokerUsageScope(usageScope) && (
      nodeInfo?.externalServer === true
      || (nodeInfo?.deliverableKeys !== null && nodeInfo?.deliverableKeys !== undefined && !nodeInfo.deliverableKeys.has(r.target_env_name))
    );

    return {
      grant_id: r.grant_id,
      network_id: r.network_id,
      vault_key: r.vault_key,
      target_type: r.target_type as GrantTargetType,
      target_id: r.target_id,
      target_alias: nodeInfo?.alias ?? null,
      target_env_name: r.target_env_name,
      delivery_mode: effectiveMode,
      usage_scope: usageScope,
      status,
      vault_version: vaultVersion,
      vault_fingerprint: meta?.fingerprint ?? null,
      synced_version: syncedVersion,
      sync_state: computeSyncState({
        status,
        usage_scope: usageScope,
        vault_version: vaultVersion,
        synced_version: syncedVersion,
        dispatched_version: dispatchedVersion,
        effective_delivery_mode: effectiveMode,
        synced_delivery_mode: syncedDeliveryMode,
        last_activation: lastActivation,
        last_error: lastError,
        target_unsupported: r.target_type === "node" && (isBrokerUsageScope(usageScope) ? nodeBrokerUnsupported : nodeRuntimeUnsupported),
      }),
      last_activation: lastActivation,
      last_error: lastError,
      node_grants_capable: isBrokerUsageScope(usageScope)
        ? Boolean(nodeInfo?.brokerCap?.capable && nodeInfo.brokerCap.scopes.includes(usageScope))
        : (nodeInfo?.capable ?? false),
      granted_by: r.granted_by,
      expires_at: r.expires_at !== null && r.expires_at !== undefined ? Number(r.expires_at) : null,
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
      last_synced_at: lastSyncedAt,
    };
  };

  const projected = rows.map(projectOne);

  // Repro H invariant: if an earlier superseded/revoked grant on the SAME (target_type, target_id, target_env_name)
  // still holds uncleaned state on a node, NEVER claim a newer revoked/expired grant for that same slot is `revoked_cleaned`.
  const inactiveProjections = projected.filter(g => g.status !== "active");
  if (inactiveProjections.length > 0) {
    const slotWorst = new Map<string, GrantSyncState>();
    const considerSlot = (g: SecretGrantProjection) => {
      if (g.status === "active" || !isGrantStillActionable(g.sync_state)) return;
      const slot = `${g.target_type}:${g.target_id}:${g.target_env_name}`;
      const cur = slotWorst.get(slot);
      if (!cur || REVOKE_SEVERITY[g.sync_state] > REVOKE_SEVERITY[cur]) {
        slotWorst.set(slot, g.sync_state);
      }
    };
    const seenIds = new Set(projected.map(p => p.grant_id));
    for (const g of projected) considerSlot(g);
    const supersededPeers = db.all<any>(
      "SELECT * FROM secret_grants WHERE network_id = ?1 AND status = 'superseded'",
      networkId,
    );
    for (const peer of supersededPeers) {
      if (seenIds.has(peer.grant_id)) continue;
      considerSlot(projectOne(peer));
    }
    for (const g of inactiveProjections) {
      const slot = `${g.target_type}:${g.target_id}:${g.target_env_name}`;
      const worst = slotWorst.get(slot);
      if (worst && REVOKE_SEVERITY[worst] > REVOKE_SEVERITY[g.sync_state]) {
        g.sync_state = worst;
      }
    }
  }

  return projected;
}

export function listSecretGrants(
  h: Human,
  filters: { vault_key?: string; target_id?: string; include_inactive?: boolean; usage_scope?: string } = {},
) {
  const refusal = authorizeHuman(h);
  if (refusal) return refusal;
  const networkId = h.networkId!;
  expireElapsedSecretGrants(networkId);
  const clauses = ["network_id = ?1"];
  const params: any[] = [networkId];
  if (filters.vault_key) {
    params.push(filters.vault_key);
    clauses.push(`vault_key = ?${params.length}`);
  }
  if (filters.target_id) {
    params.push(filters.target_id);
    clauses.push(`target_id = ?${params.length}`);
  }
  if (filters.usage_scope !== undefined && filters.usage_scope !== "") {
    if (!isValidSecretGrantUsageScope(filters.usage_scope)) return denied("invalid_usage_scope");
    params.push(filters.usage_scope);
    clauses.push(`COALESCE(usage_scope, 'runtime_env') = ?${params.length}`);
  }
  const rows = db.all<any>(
    `SELECT * FROM secret_grants WHERE ${clauses.join(" AND ")}
      ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC, grant_id ASC`,
    ...params,
  );
  const projected = projectGrants(networkId, rows);
  const grants = filters.include_inactive
    ? projected
    : projected.filter(g => g.status === "active" || isGrantStillActionable(g.sync_state));
  return { ok: true as const, network_id: networkId, grants };
}

type ValidatedGrantTarget = {
  target_type: GrantTargetType;
  target_id: string;
  nodeRow: { node_id: string; alias: string; runtime: string | null; config_snapshot: string | null };
  snap: any;
};

function validateGrantTargetInNetwork(
  networkId: string,
  targetType: GrantTargetType,
  targetId: string,
  targetEnvName: string,
  usageScope: SecretGrantUsageScope = "runtime_env",
): { ok: true; target: ValidatedGrantTarget } | { ok: false; refusal: ReturnType<typeof denied> } {
  const nodeRow = db.get<{ node_id: string; alias: string; runtime: string | null; config_snapshot: string | null }>(
    "SELECT node_id, alias, runtime, config_snapshot FROM nodes WHERE network_id = ?1 AND node_id = ?2",
    networkId, targetId,
  );
  if (!nodeRow) return { ok: false, refusal: denied("target_node_not_found", { target_id: targetId }) };

  let snap: any = {};
  try { snap = JSON.parse(nodeRow.config_snapshot ?? "{}"); } catch {}
  if (isBrokerUsageScope(usageScope)) {
    if (targetType !== "node") {
      return {
        ok: false,
        refusal: denied("broker_scope_node_only", {
          target_id: targetId,
          usage_scope: usageScope,
          message: "部署命令密钥授权仅支持按单个节点授权，不支持宿主机批量继承",
        }),
      };
    }
    if (!BROKER_ALLOWED_KEYS_BY_SCOPE[usageScope].includes(targetEnvName)) {
      return {
        ok: false,
        refusal: denied("broker_key_not_allowed", {
          target_id: targetId,
          alias: nodeRow.alias,
          target_env_name: targetEnvName,
          usage_scope: usageScope,
          allowed_keys: [...BROKER_ALLOWED_KEYS_BY_SCOPE[usageScope]],
          message: "该密钥不在部署命令（Vercel Deploy）允许的密钥白名单内",
        }),
      };
    }
    const brokerCap = extractSecretBrokerCapability(snap);
    if (!brokerCap.capable || !brokerCap.scopes.includes(usageScope)) {
      return {
        ok: false,
        refusal: denied("grant_target_unsupported", {
          target_id: targetId,
          alias: nodeRow.alias,
          usage_scope: usageScope,
          reason: brokerCap.unsupported_reason || (isExplicitExternalSecretServer(snap) ? "external_secret_server_unsupported" : "secret_broker_not_capable"),
        }),
      };
    }
    if (brokerCap.keys !== null && !brokerCap.keys.includes(targetEnvName)) {
      return {
        ok: false,
        refusal: denied("grant_key_not_deliverable", {
          target_id: targetId,
          alias: nodeRow.alias,
          target_env_name: targetEnvName,
          usage_scope: usageScope,
          deliverable_secret_keys: brokerCap.keys,
          message: "该节点部署代理未声明支持此密钥",
        }),
      };
    }
    return { ok: true, target: { target_type: targetType, target_id: targetId, nodeRow, snap } };
  }

  if (targetType === "daemon" && snap.role !== "host_supervisor") {
    return { ok: false, refusal: denied("target_not_a_daemon", { target_id: targetId }) };
  }
  if (targetType === "node") {
    const unsupportedReason = vaultGrantUnsupportedReason(snap);
    if (unsupportedReason) {
      return {
        ok: false,
        refusal: denied("grant_target_unsupported", {
          target_id: targetId,
          alias: nodeRow.alias,
          reason: unsupportedReason,
        }),
      };
    }
    const deliverableKeys = deliverableSecretKeysOf(snap);
    if (deliverableKeys !== null && !deliverableKeys.has(targetEnvName)) {
      return {
        ok: false,
        refusal: denied("grant_key_not_deliverable", {
          target_id: targetId,
          alias: nodeRow.alias,
          target_env_name: targetEnvName,
          deliverable_secret_keys: [...deliverableKeys].sort(),
          message: "这个节点只能用模型服务商的密钥",
        }),
      };
    }
  }
  return { ok: true, target: { target_type: targetType, target_id: targetId, nodeRow, snap } };
}

function collectNewGrantSideEffects(
  networkId: string,
  target: ValidatedGrantTarget,
  notifyAliases: Set<string>,
  opts: { deferDaemonChildren?: boolean; usageScope?: SecretGrantUsageScope } = {},
): { isLegacy: boolean; deferredDaemonId?: string } {
  const { target_type, target_id: targetId, nodeRow, snap } = target;
  const usageScope = normalizeUsageScope(opts.usageScope);
  if (target_type === "node") {
    if (isBrokerUsageScope(usageScope)) {
      const brokerCap = extractSecretBrokerCapability(snap);
      if (brokerCap.capable && brokerCap.scopes.includes(usageScope)) {
        if (nodeRow.alias) notifyAliases.add(nodeRow.alias);
        return { isLegacy: false };
      }
      return { isLegacy: true };
    }
    if (snap.secret_grants_capable === true) {
      if (nodeRow.alias) notifyAliases.add(nodeRow.alias);
      return { isLegacy: false };
    }
    return { isLegacy: true };
  }
  if (opts.deferDaemonChildren) {
    return { isLegacy: snap.secret_grants_capable !== true, deferredDaemonId: targetId };
  }
  const children = resolveDaemonChildren(networkId, targetId);
  for (const ch of children) {
    if (ch.grants_capable && ch.alias) notifyAliases.add(ch.alias);
  }
  return { isLegacy: snap.secret_grants_capable !== true };
}

class SecretGrantTxAbortError extends Error {
  constructor(public readonly refusal: ReturnType<typeof denied>) {
    super("secret_grant_tx_abort");
  }
}

export interface SingleSecretGrantOptions {
  policyCheck?: SecretGrantPolicyCheck;
  onBeforeInsertForTest?: (cell: { vaultKey: string; targetType: GrantTargetType; targetId: string; attempt: number }) => void;
  onUniqueConflictRetryForTest?: (ctx: { vaultKey: string; attempt: number }) => void;
}

/**
 * Shared single-cell secret grant write used by both legacy `createSecretGrants` (`mode: "overwrite"`)
 * and batch `createSecretGrantsBatch` (`mode: "batch_preserve"`).
 * Enforces the single-entry `.317` `policyCheck` at entry for BOTH modes.
 */
function applySingleSecretGrantCell(params: {
  networkId: string;
  actorUserId: string;
  actorRole: string;
  vaultKey: string;
  vaultVersion: number;
  targetEnvName: string;
  target: ValidatedGrantTarget;
  requestedDeliveryMode: SecretDeliveryMode | null;
  usageScope?: SecretGrantUsageScope;
  expiresAt: number | null;
  now: number;
  mode: "overwrite" | "batch_preserve";
  policyCheck?: SecretGrantPolicyCheck;
  strictAudit?: boolean;
  deferDaemonChildren?: boolean;
  onBeforeInsert?: () => void;
}):
  | {
      ok: true;
      grantId: string;
      created: boolean;
      unchanged?: boolean;
      inherited?: boolean;
      notifyAliases: string[];
      deferredDaemonId?: string;
      legacyTarget?: { target_type: GrantTargetType; target_id: string; alias: string };
    }
  | {
      ok: false;
      error: string;
      message?: string;
      conflict_vault_key?: string;
      conflict_source?: GrantTargetType;
      notifyAliases: string[];
    } {
  const {
    networkId,
    actorUserId,
    actorRole,
    vaultKey,
    vaultVersion,
    targetEnvName,
    target,
    requestedDeliveryMode,
    usageScope: rawUsageScope,
    expiresAt,
    now,
    mode,
    policyCheck,
    strictAudit = false,
    deferDaemonChildren = false,
    onBeforeInsert,
  } = params;
  const usageScope = normalizeUsageScope(rawUsageScope);
  const isBroker = isBrokerUsageScope(usageScope);
  const effectiveDeliveryMode: SecretDeliveryMode | null = isBroker ? "memory_only" : requestedDeliveryMode;
  const { target_type, target_id: targetId, nodeRow } = target;
  const notifyAliases = new Set<string>();

  // Single-entry .317 policy gate: runs at the very top of applySingleSecretGrantCell for BOTH single and batch modes.
  const policyDecision = (policyCheck ?? activeSecretGrantPolicyCheck)({
    networkId,
    actorUserId,
    actorRole,
    vaultKey,
    targetType: target_type,
    targetId,
  });
  if (!policyDecision.allow) {
    return {
      ok: false,
      error: policyDecision.error,
      ...(policyDecision.message ? { message: policyDecision.message } : {}),
      notifyAliases: [],
    };
  }

  let activeExisting = db.get<{ grant_id: string; vault_key: string; delivery_mode: string | null; usage_scope: string | null; expires_at: number | null }>(
    `SELECT grant_id, vault_key, delivery_mode, usage_scope, expires_at FROM secret_grants
      WHERE network_id = ?1 AND target_type = ?2 AND target_id = ?3 AND target_env_name = ?4 AND status = 'active'`,
    networkId, target_type, targetId, targetEnvName,
  );

  if (mode === "batch_preserve") {
    // Expire elapsed direct active grant inside this cell transaction (without dropping cleanup notice).
    if (activeExisting && activeExisting.expires_at !== null && activeExisting.expires_at !== undefined && Number(activeExisting.expires_at) <= now) {
      const expRes = db.run(
        `UPDATE secret_grants SET status = 'expired', updated_at = ?2
          WHERE network_id = ?1 AND grant_id = ?3 AND status = 'active'`,
        [networkId, now, activeExisting.grant_id],
      );
      if ((expRes?.changes ?? 0) > 0) {
        recordSecretAudit({
          networkId,
          actorId: null,
          actorKind: "system",
          action: "grant_expire",
          vaultKey: activeExisting.vault_key,
          targetType: target_type,
          targetId,
          targetEnvName,
          detail: `grant=${activeExisting.grant_id}`,
        }, { strict: strictAudit });
        if (target_type === "node") {
          if (nodeRow.alias) notifyAliases.add(nodeRow.alias);
        } else {
          for (const alias of resolveDaemonNotifyAliasesForCleanup(networkId, targetId, activeExisting.grant_id)) {
            notifyAliases.add(alias);
          }
        }
      }
      activeExisting = null;
    }

    if (activeExisting) {
      if (activeExisting.vault_key === vaultKey && normalizeUsageScope(activeExisting.usage_scope) === usageScope) {
        return {
          ok: true,
          grantId: activeExisting.grant_id,
          created: false,
          unchanged: true,
          notifyAliases: [...notifyAliases],
        };
      }
      return {
        ok: false,
        error: "target_env_conflict",
        conflict_vault_key: activeExisting.vault_key,
        conflict_source: target_type,
        notifyAliases: [...notifyAliases],
      };
    }

    // Node vs Daemon inheritance check using the exact same resolveNodeParentDaemon helper as syncSecretGrantsForNode.
    // Broker-scoped grants are strictly per-node and never inherit from daemon grants.
    if (target_type === "node" && !isBroker) {
      const parentDaemonId = resolveNodeParentDaemon(networkId, targetId);
      if (parentDaemonId) {
        let daemonActive = db.get<{ grant_id: string; vault_key: string; expires_at: number | null }>(
          `SELECT grant_id, vault_key, expires_at FROM secret_grants
            WHERE network_id = ?1 AND target_type = 'daemon' AND target_id = ?2 AND target_env_name = ?3 AND status = 'active'`,
          networkId, parentDaemonId, targetEnvName,
        );
        if (daemonActive && daemonActive.expires_at !== null && daemonActive.expires_at !== undefined && Number(daemonActive.expires_at) <= now) {
          const expDaemon = db.run(
            `UPDATE secret_grants SET status = 'expired', updated_at = ?2
              WHERE network_id = ?1 AND grant_id = ?3 AND status = 'active'`,
            [networkId, now, daemonActive.grant_id],
          );
          if ((expDaemon?.changes ?? 0) > 0) {
            recordSecretAudit({
              networkId,
              actorId: null,
              actorKind: "system",
              action: "grant_expire",
              vaultKey: daemonActive.vault_key,
              targetType: "daemon",
              targetId: parentDaemonId,
              targetEnvName,
              detail: `grant=${daemonActive.grant_id}`,
            }, { strict: strictAudit });
            for (const alias of resolveDaemonNotifyAliasesForCleanup(networkId, parentDaemonId, daemonActive.grant_id)) {
              notifyAliases.add(alias);
            }
          }
          daemonActive = null;
        }
        if (daemonActive) {
          if (daemonActive.vault_key === vaultKey) {
            return {
              ok: true,
              grantId: daemonActive.grant_id,
              created: false,
              unchanged: true,
              inherited: true,
              notifyAliases: [...notifyAliases],
            };
          }
          return {
            ok: false,
            error: "target_env_conflict",
            conflict_vault_key: daemonActive.vault_key,
            conflict_source: "daemon",
            notifyAliases: [...notifyAliases],
          };
        }
      }
    }

    // Batch insert path: supersede only inactive prior rows (never overwrite active rows; rely on active unique index).
    const grantId = `sgr_${randomUUID()}`;
    db.run(
      `UPDATE secret_grants
          SET status = 'superseded', updated_at = ?5
        WHERE network_id = ?1 AND target_type = ?2 AND target_id = ?3 AND target_env_name = ?4
          AND status IN ('revoked', 'expired')`,
      [networkId, target_type, targetId, targetEnvName, now],
    );
    if (onBeforeInsert) onBeforeInsert();
    db.run(
      `INSERT INTO secret_grants
        (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode, usage_scope, status, synced_version, last_activation, granted_by, expires_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'active', 0, ?9, ?10, ?11, ?12, ?12)`,
      [grantId, networkId, vaultKey, target_type, targetId, targetEnvName, effectiveDeliveryMode, usageScope, isBroker ? "broker_unverified" : null, actorUserId, expiresAt, now],
    );
    const batchAuditParts = [
      ...(isBroker ? [`scope=${usageScope}`] : []),
      ...(expiresAt ? [`ttl_until=${new Date(expiresAt).toISOString()}`] : []),
    ];
    recordSecretAudit({
      networkId,
      actorId: actorUserId,
      actorKind: "human",
      action: "grant_create",
      vaultKey,
      targetType: target_type,
      targetId,
      targetEnvName,
      version: vaultVersion,
      detail: batchAuditParts.length > 0 ? batchAuditParts.join(";") : null,
    }, { strict: strictAudit });

    const side = collectNewGrantSideEffects(networkId, target, notifyAliases, { deferDaemonChildren, usageScope });
    return {
      ok: true,
      grantId,
      created: true,
      notifyAliases: [...notifyAliases],
      ...(side.deferredDaemonId ? { deferredDaemonId: side.deferredDaemonId } : {}),
      ...(side.isLegacy ? { legacyTarget: { target_type, target_id: targetId, alias: nodeRow.alias } } : {}),
    };
  }

  // Legacy single-grant overwrite path (createSecretGrants — preserves exact existing semantics).
  // P1-1 + Repro H/I invariant:
  //   - Updating an already-active grant for the SAME vault_key & usage_scope reuses grant_id and
  //     preserves runtime_env synced_version; broker_deploy_vercel resets to `pending_verification`
  //     until the node re-verifies readiness.
  //   - Reactivating after revoke/expire OR changing vault_key/usage_scope marks prior rows `superseded`
  //     and mints a fresh grant_id.
  const sameActiveGrant = activeExisting
    && activeExisting.vault_key === vaultKey
    && normalizeUsageScope(activeExisting.usage_scope) === usageScope;
  const grantId = sameActiveGrant ? activeExisting!.grant_id : `sgr_${randomUUID()}`;

  if (sameActiveGrant) {
    if (isBroker) {
      db.run(
        `UPDATE secret_grants
            SET delivery_mode = 'memory_only', usage_scope = ?1, status = 'active',
                synced_version = 0, last_activation = 'broker_unverified', last_error = NULL,
                granted_by = ?2, expires_at = ?3, updated_at = ?4
          WHERE grant_id = ?5`,
        [usageScope, actorUserId, expiresAt, now, grantId],
      );
      db.run(
        `UPDATE secret_grant_node_states
            SET synced_version = 0, last_activation = 'broker_unverified', last_error = NULL, updated_at = ?1
          WHERE grant_id = ?2 AND node_id = ?3`,
        [now, grantId, targetId],
      );
    } else {
      db.run(
        `UPDATE secret_grants
            SET delivery_mode = ?1, status = 'active', last_error = NULL,
                granted_by = ?2, expires_at = ?3, updated_at = ?4
          WHERE grant_id = ?5`,
        [effectiveDeliveryMode, actorUserId, expiresAt, now, grantId],
      );
    }
  } else {
    db.run(
      `UPDATE secret_grant_node_states
          SET synced_version = 0, dispatched_version = 0, updated_at = ?5
        WHERE network_id = ?1 AND grant_id IN (
          SELECT grant_id FROM secret_grants
           WHERE network_id = ?1 AND target_type = ?2 AND target_id = ?3 AND target_env_name = ?4
             AND status IN ('active', 'revoked', 'expired')
             AND COALESCE(usage_scope, 'runtime_env') != 'runtime_env'
        )`,
      [networkId, target_type, targetId, targetEnvName, now],
    );
    db.run(
      `UPDATE secret_grants
          SET status = 'superseded',
              synced_version = CASE WHEN COALESCE(usage_scope, 'runtime_env') != 'runtime_env' THEN 0 ELSE synced_version END,
              dispatched_version = CASE WHEN COALESCE(usage_scope, 'runtime_env') != 'runtime_env' THEN 0 ELSE dispatched_version END,
              updated_at = ?5
        WHERE network_id = ?1 AND target_type = ?2 AND target_id = ?3 AND target_env_name = ?4
          AND status IN ('active', 'revoked', 'expired')`,
      [networkId, target_type, targetId, targetEnvName, now],
    );
    if (onBeforeInsert) onBeforeInsert();
    db.run(
      `INSERT INTO secret_grants
        (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode, usage_scope, status, synced_version, last_activation, granted_by, expires_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'active', 0, ?9, ?10, ?11, ?12, ?12)`,
      [grantId, networkId, vaultKey, target_type, targetId, targetEnvName, effectiveDeliveryMode, usageScope, isBroker ? "broker_unverified" : null, actorUserId, expiresAt, now],
    );
  }
  const singleAuditParts = [
    ...(isBroker ? [`scope=${usageScope}`] : []),
    ...(expiresAt ? [`ttl_until=${new Date(expiresAt).toISOString()}`] : []),
  ];
  recordSecretAudit({
    networkId,
    actorId: actorUserId,
    actorKind: "human",
    action: "grant_create",
    vaultKey,
    targetType: target_type,
    targetId,
    targetEnvName,
    version: vaultVersion,
    detail: singleAuditParts.length > 0 ? singleAuditParts.join(";") : null,
  }, { strict: strictAudit });

  const side = collectNewGrantSideEffects(networkId, target, notifyAliases, { usageScope });
  return {
    ok: true,
    grantId,
    created: !sameActiveGrant,
    notifyAliases: [...notifyAliases],
    ...(side.isLegacy ? { legacyTarget: { target_type, target_id: targetId, alias: nodeRow.alias } } : {}),
  };
}

/**
 * Single-key secret grant creation (#5930 — POST /api/secrets/grants):
 *   - Wraps `UPDATE ... superseded` + `INSERT INTO secret_grants` + strict `recordSecretAudit`
 *     across all targets in a single atomic `db.transaction` (any audit/write/policy failure
 *     rolls back every row so zero partial/unaudited grants persist);
 *   - Retries once in a fresh transaction on concurrent active unique-index conflict
 *     (SQLite `SQLITE_CONSTRAINT_UNIQUE` / PostgreSQL `23505`);
 *   - Preserves 100% of legacy single-grant overwrite semantics, return shape, and error codes.
 */
export function createSecretGrants(
  h: Human,
  input: {
    vault_key: string;
    target_env_name?: string;
    targets: Array<{ target_type: GrantTargetType; target_id: string }>;
    ttl_seconds?: number | null;
    delivery_mode?: SecretDeliveryMode | null;
    usage_scope?: SecretGrantUsageScope | null;
  },
  opts: SingleSecretGrantOptions = {},
) {
  const refusal = authorizeHuman(h);
  if (refusal) return refusal;
  const networkId = h.networkId!;
  if (!secretGrantsSchemaHealth.ok) {
    return denied("secret_grants_schema_degraded", { message: "密钥授权索引异常，暂不能授权" });
  }
  const actorRole = getUserNetworkRole(h.userId!, networkId) ?? "";
  const effectivePolicy = opts.policyCheck ?? activeSecretGrantPolicyCheck;
  const vaultKey = typeof input?.vault_key === "string" ? input.vault_key.trim() : "";
  const targetEnvName = typeof input?.target_env_name === "string" && input.target_env_name.trim()
    ? input.target_env_name.trim()
    : vaultKey;
  if (!validScopedSecretKey(vaultKey) || !validScopedSecretKey(targetEnvName)) {
    return denied("invalid_secret_input");
  }
  if (input.usage_scope !== undefined && input.usage_scope !== null && !isValidSecretGrantUsageScope(input.usage_scope)) {
    return denied("invalid_usage_scope");
  }
  const usageScope: SecretGrantUsageScope = input.usage_scope ?? "runtime_env";
  if (input.delivery_mode !== undefined && input.delivery_mode !== null && !isValidSecretDeliveryMode(input.delivery_mode)) {
    return denied("invalid_delivery_mode");
  }
  if (isBrokerUsageScope(usageScope) && input.delivery_mode === "disk_0600") {
    return denied("broker_scope_requires_memory_only", {
      usage_scope: usageScope,
      message: "共享服务部署命令密钥仅支持纯内存态（memory_only），禁止落盘",
    });
  }
  const requestedDeliveryMode: SecretDeliveryMode | null = isBrokerUsageScope(usageScope)
    ? "memory_only"
    : (input.delivery_mode ?? null);
  if (!Array.isArray(input?.targets) || input.targets.length === 0 || input.targets.length > MAX_GRANTS_PER_BATCH) {
    return denied("invalid_grant_targets");
  }
  const meta = vaultGetMeta(networkId, vaultKey);
  if (!meta) return denied("vault_key_missing");

  let expiresAt: number | null = null;
  if (input.ttl_seconds !== undefined && input.ttl_seconds !== null) {
    if (typeof input.ttl_seconds !== "number" || !Number.isFinite(input.ttl_seconds) || input.ttl_seconds < 60 || input.ttl_seconds > 365 * 86400) {
      return denied("invalid_grant_ttl");
    }
    expiresAt = Date.now() + Math.trunc(input.ttl_seconds) * 1000;
  }

  // Pre-validate every target shape & run the shared .317 policy gate before entering the write tx
  // so malformed or unauthorized requests fail fast with zero DB writes.
  const normalizedTargets: Array<{ target_type: GrantTargetType; target_id: string }> = [];
  for (const t of input.targets) {
    if (!t || (t.target_type !== "node" && t.target_type !== "daemon") || typeof t.target_id !== "string" || !t.target_id.trim()) {
      return denied("invalid_grant_targets");
    }
    const targetId = t.target_id.trim();
    const v = validateGrantTargetInNetwork(networkId, t.target_type, targetId, targetEnvName, usageScope);
    if (!v.ok) return v.refusal;
    const policyDecision = effectivePolicy({
      networkId,
      actorUserId: h.userId!,
      actorRole,
      vaultKey,
      targetType: t.target_type,
      targetId,
    });
    if (!policyDecision.allow) {
      return denied(policyDecision.error, {
        target_id: targetId,
        ...(policyDecision.message ? { message: policyDecision.message } : {}),
      });
    }
    normalizedTargets.push({ target_type: t.target_type, target_id: targetId });
  }

  // Execute all supersede + insert + strict audit writes atomically inside a single transaction.
  // Re-verify caller role, secret existence, and target validity inside the tx; retry once on
  // concurrent active unique-index race (SQLite SQLITE_CONSTRAINT_UNIQUE / PostgreSQL 23505).
  let txResult: {
    createdIds: string[];
    notifyAliases: string[];
    legacyTargets: Array<{ target_type: GrantTargetType; target_id: string; alias: string }>;
  } | null = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      txResult = db.transaction(() => {
        const txRole = getUserNetworkRole(h.userId!, networkId);
        if (txRole !== "owner" && txRole !== "admin") {
          throw new SecretGrantTxAbortError(denied("secret_admin_required"));
        }
        const txMeta = vaultGetMeta(networkId, vaultKey);
        if (!txMeta) {
          throw new SecretGrantTxAbortError(denied("vault_key_missing"));
        }
        const txNow = Date.now();
        const txCreatedIds: string[] = [];
        const txNotifyAliases = new Set<string>();
        const txLegacyTargets: Array<{ target_type: GrantTargetType; target_id: string; alias: string }> = [];

        for (const t of normalizedTargets) {
          const validated = validateGrantTargetInNetwork(networkId, t.target_type, t.target_id, targetEnvName, usageScope);
          if (!validated.ok) {
            throw new SecretGrantTxAbortError(validated.refusal);
          }
          const cell = applySingleSecretGrantCell({
            networkId,
            actorUserId: h.userId!,
            actorRole: txRole,
            vaultKey,
            vaultVersion: txMeta.version,
            targetEnvName,
            target: validated.target,
            requestedDeliveryMode,
            usageScope,
            expiresAt,
            now: txNow,
            mode: "overwrite",
            policyCheck: effectivePolicy,
            strictAudit: true,
            onBeforeInsert: opts.onBeforeInsertForTest
              ? () => opts.onBeforeInsertForTest!({ vaultKey, targetType: t.target_type, targetId: t.target_id, attempt })
              : undefined,
          });
          if (!cell.ok) {
            throw new SecretGrantTxAbortError(denied(cell.error, {
              target_id: t.target_id,
              ...(cell.message ? { message: cell.message } : {}),
            }));
          }
          txCreatedIds.push(cell.grantId);
          for (const alias of cell.notifyAliases) txNotifyAliases.add(alias);
          if (cell.legacyTarget) txLegacyTargets.push(cell.legacyTarget);
        }
        return {
          createdIds: [...new Set(txCreatedIds)],
          notifyAliases: [...txNotifyAliases],
          legacyTargets: txLegacyTargets,
        };
      });
      break;
    } catch (err) {
      if (err instanceof SecretGrantTxAbortError) {
        return err.refusal;
      }
      if (attempt === 1 && isSecretGrantUniqueConstraintError(err)) {
        if (opts.onUniqueConflictRetryForTest) {
          opts.onUniqueConflictRetryForTest({ vaultKey, attempt });
        }
        continue;
      }
      return denied("grant_write_failed");
    }
  }

  if (!txResult || txResult.createdIds.length === 0) {
    return denied("grant_write_failed");
  }

  const placeholders = txResult.createdIds.map((_, i) => `?${i + 2}`).join(",");
  const rows = db.all<any>(
    `SELECT * FROM secret_grants WHERE network_id = ?1 AND grant_id IN (${placeholders})`,
    networkId, ...txResult.createdIds,
  );
  return {
    ok: true as const,
    network_id: networkId,
    grants: projectGrants(networkId, rows),
    notify_aliases: txResult.notifyAliases,
    legacy_targets: txResult.legacyTargets,
  };
}

export interface BatchSecretGrantCellResult {
  vault_key: string;
  target_type: GrantTargetType;
  target_id: string;
  ok: boolean;
  created?: boolean;
  unchanged?: boolean;
  inherited?: boolean;
  legacy?: boolean;
  grant_id?: string;
  error?: string;
  message?: string;
  conflict_vault_key?: string;
  conflict_source?: GrantTargetType;
  reason?: string;
}

export interface BatchSecretGrantOptions {
  policyCheck?: SecretGrantPolicyCheck;
  deadlineMs?: number;
  onFlushNotify?: (aliases: string[]) => void;
  onBeforeCellForTest?: (cell: { vaultKey: string; targetType: GrantTargetType; targetId: string }) => void;
  onBeforeInsertForTest?: (cell: { vaultKey: string; targetType: GrantTargetType; targetId: string; attempt: number }) => void;
  onUniqueConflictRetryForTest?: (cell: { vaultKey: string; targetType: GrantTargetType; targetId: string }) => void;
}

/**
 * Batch secret grants (#5924 PR B — POST /api/secrets/grants/batch):
 *   - Reuses existing `secretGrantsSchemaHealth` (503 if active unique index degraded);
 *   - Enforces limits (1..50 keys, 1..100 targets, product <= 200) and per-network concurrency lock (409);
 *   - Sweeps expired grants via `sweepExpiredSecretGrants` (never drops notices) + re-checks expiry inside each cell tx;
 *   - Executes each cell in a short transaction, re-checking caller role, secret existence, target capability,
 *     daemon inheritance (`resolveNodeParentDaemon`), and `.317` single-entry policy hook;
 *   - Preserves existing same-key grants untouched (never alters TTL/delivery_mode, never audits, never triggers legacy push);
 *   - Retries once on SQLite unique constraint / PostgreSQL 23505 race;
 *   - Yields via `setTimeout(0)` every 10 cells or 20ms so HTTP I/O (e.g. `/health`) is never starved, honors 20s deadline (`not_attempted`), and flushes SSE once per alias in `finally`.
 */
export async function createSecretGrantsBatch(
  h: Human,
  input: {
    vault_keys: string[];
    targets: Array<{ target_type: GrantTargetType; target_id: string }>;
    ttl_seconds?: number | null;
    delivery_mode?: SecretDeliveryMode | null;
    usage_scope?: SecretGrantUsageScope | null;
    target_env_name?: unknown;
  },
  opts: BatchSecretGrantOptions = {},
) {
  const refusal = authorizeHuman(h);
  if (refusal) return refusal;
  const networkId = h.networkId!;

  if (!secretGrantsSchemaHealth.ok) {
    return denied("secret_grants_schema_degraded", { message: "密钥授权索引异常，暂不能批量授权" });
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return denied("invalid_batch_request");
  }
  if (input.target_env_name !== undefined && input.target_env_name !== null) {
    return denied("batch_alias_not_supported", { message: "批量授权不支持自定义环境变量别名" });
  }
  if (!Array.isArray(input.vault_keys) || input.vault_keys.length === 0) {
    return denied("invalid_secret_input");
  }
  if (!Array.isArray(input.targets) || input.targets.length === 0) {
    return denied("invalid_grant_targets");
  }
  if (
    input.vault_keys.length > MAX_BATCH_VAULT_KEYS
    || input.targets.length > MAX_BATCH_TARGETS
    || input.vault_keys.length * input.targets.length > MAX_BATCH_CELLS
  ) {
    return denied("batch_limit_exceeded", {
      message: `单次批量授权最多 ${MAX_BATCH_VAULT_KEYS} 个密钥、${MAX_BATCH_TARGETS} 个目标，总数不超过 ${MAX_BATCH_CELLS} 项`,
    });
  }
  if (input.usage_scope !== undefined && input.usage_scope !== null && !isValidSecretGrantUsageScope(input.usage_scope)) {
    return denied("invalid_usage_scope");
  }
  const usageScope: SecretGrantUsageScope = input.usage_scope ?? "runtime_env";
  if (input.delivery_mode !== undefined && input.delivery_mode !== null && !isValidSecretDeliveryMode(input.delivery_mode)) {
    return denied("invalid_delivery_mode");
  }
  if (isBrokerUsageScope(usageScope) && input.delivery_mode === "disk_0600") {
    return denied("broker_scope_requires_memory_only", {
      usage_scope: usageScope,
      message: "共享服务部署命令密钥仅支持纯内存态（memory_only），禁止落盘",
    });
  }
  const requestedDeliveryMode: SecretDeliveryMode | null = isBrokerUsageScope(usageScope)
    ? "memory_only"
    : (input.delivery_mode ?? null);

  let expiresAt: number | null = null;
  if (input.ttl_seconds !== undefined && input.ttl_seconds !== null) {
    if (typeof input.ttl_seconds !== "number" || !Number.isFinite(input.ttl_seconds) || input.ttl_seconds < 60 || input.ttl_seconds > 365 * 86400) {
      return denied("invalid_grant_ttl");
    }
    expiresAt = Date.now() + Math.trunc(input.ttl_seconds) * 1000;
  }

  const dedupedKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const rawKey of input.vault_keys) {
    const k = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!validScopedSecretKey(k)) return denied("invalid_secret_input");
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      dedupedKeys.push(k);
    }
  }

  const dedupedTargets: Array<{ target_type: GrantTargetType; target_id: string }> = [];
  const seenTargets = new Set<string>();
  for (const t of input.targets) {
    if (!t || (t.target_type !== "node" && t.target_type !== "daemon") || typeof t.target_id !== "string" || !t.target_id.trim()) {
      return denied("invalid_grant_targets");
    }
    const targetId = t.target_id.trim();
    const sig = `${t.target_type}:${targetId}`;
    if (!seenTargets.has(sig)) {
      seenTargets.add(sig);
      dedupedTargets.push({ target_type: t.target_type, target_id: targetId });
    }
  }

  if (activeBatchNetworks.has(networkId)) {
    return denied("batch_in_progress", { message: "当前网络正在执行批量授权，请稍后再试" });
  }
  activeBatchNetworks.add(networkId);

  const policyCheck = opts.policyCheck ?? activeSecretGrantPolicyCheck;
  const deadlineMs = opts.deadlineMs ?? DEFAULT_BATCH_DEADLINE_MS;
  const startedAt = Date.now();
  let lastYieldAt = startedAt;
  let sinceYield = 0;

  const notifyAliases = new Set<string>();
  const notifyDaemonIds = new Set<string>();
  const results: BatchSecretGrantCellResult[] = [];
  const summary = { total: 0, created: 0, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0 };

  const resolveDeferredDaemonNotifications = () => {
    if (notifyDaemonIds.size === 0) return;
    const pending = [...notifyDaemonIds];
    notifyDaemonIds.clear();
    for (const daemonId of pending) {
      for (const ch of resolveDaemonChildren(networkId, daemonId)) {
        if (ch.grants_capable && ch.alias) notifyAliases.add(ch.alias);
      }
    }
  };

  const allCells: Array<{ vaultKey: string; targetType: GrantTargetType; targetId: string }> = [];
  for (const vaultKey of dedupedKeys) {
    for (const target of dedupedTargets) {
      allCells.push({ vaultKey, targetType: target.target_type, targetId: target.target_id });
    }
  }
  summary.total = allCells.length;

  const markRemainingNotAttempted = () => {
    for (let j = results.length; j < allCells.length; j++) {
      const rem = allCells[j];
      results.push({
        vault_key: rem.vaultKey,
        target_type: rem.targetType,
        target_id: rem.targetId,
        ok: false,
        error: "not_attempted",
      });
      summary.not_attempted++;
    }
  };

  try {
    // Sweep elapsed active grants before starting cell loop and keep every cleanup SSE notice.
    const swept = sweepExpiredSecretGrants(networkId);
    for (const n of swept.notices) {
      if (n.alias) notifyAliases.add(n.alias);
    }

    for (let idx = 0; idx < allCells.length; idx++) {
      const cell = allCells[idx];
      if (Date.now() - startedAt >= deadlineMs) {
        markRemainingNotAttempted();
        break;
      }

      if (opts.onBeforeCellForTest) {
        opts.onBeforeCellForTest(cell);
      }

      let cellResult: BatchSecretGrantCellResult | null = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const txOut = db.transaction(() => {
            const cellNow = Date.now();
            if (h.isNode || !h.userId) {
              return { ok: false as const, error: "user_token_required" };
            }
            const role = getUserNetworkRole(h.userId, networkId);
            if (role !== "owner" && role !== "admin") {
              return { ok: false as const, error: "secret_admin_required" };
            }
            const meta = vaultGetMeta(networkId, cell.vaultKey);
            if (!meta) {
              return { ok: false as const, error: "vault_key_missing" };
            }
            const validated = validateGrantTargetInNetwork(networkId, cell.targetType, cell.targetId, cell.vaultKey, usageScope);
            if (!validated.ok) {
              return validated.refusal;
            }
            return applySingleSecretGrantCell({
              networkId,
              actorUserId: h.userId,
              actorRole: role,
              vaultKey: cell.vaultKey,
              vaultVersion: meta.version,
              targetEnvName: cell.vaultKey,
              target: validated.target,
              requestedDeliveryMode,
              usageScope,
              expiresAt,
              now: cellNow,
              mode: "batch_preserve",
              policyCheck,
              strictAudit: true,
              deferDaemonChildren: true,
              onBeforeInsert: opts.onBeforeInsertForTest
                ? () => opts.onBeforeInsertForTest!({ ...cell, attempt })
                : undefined,
            });
          });

          if ("notifyAliases" in txOut && Array.isArray(txOut.notifyAliases)) {
            for (const alias of txOut.notifyAliases) notifyAliases.add(alias);
          }
          if ("deferredDaemonId" in txOut && typeof txOut.deferredDaemonId === "string") {
            notifyDaemonIds.add(txOut.deferredDaemonId);
          }

          if (txOut.ok) {
            if (txOut.created) {
              cellResult = {
                vault_key: cell.vaultKey,
                target_type: cell.targetType,
                target_id: cell.targetId,
                ok: true,
                created: true,
                grant_id: txOut.grantId,
                ...(txOut.legacyTarget ? { legacy: true } : {}),
              };
              summary.created++;
            } else {
              cellResult = {
                vault_key: cell.vaultKey,
                target_type: cell.targetType,
                target_id: cell.targetId,
                ok: true,
                unchanged: true,
                ...(txOut.inherited ? { inherited: true } : {}),
                grant_id: txOut.grantId,
              };
              summary.unchanged++;
            }
          } else {
            const errCode = String((txOut as any).error ?? "grant_write_failed");
            if (errCode === "target_env_conflict") {
              cellResult = {
                vault_key: cell.vaultKey,
                target_type: cell.targetType,
                target_id: cell.targetId,
                ok: false,
                error: "target_env_conflict",
                conflict_vault_key: (txOut as any).conflict_vault_key,
                conflict_source: (txOut as any).conflict_source,
              };
              summary.conflicts++;
            } else {
              cellResult = {
                vault_key: cell.vaultKey,
                target_type: cell.targetType,
                target_id: cell.targetId,
                ok: false,
                error: errCode,
                ...((txOut as any).message ? { message: (txOut as any).message } : {}),
                ...((txOut as any).reason ? { reason: (txOut as any).reason } : {}),
              };
              summary.failed++;
            }
          }
          break;
        } catch (err) {
          if (attempt === 1 && isSecretGrantUniqueConstraintError(err)) {
            // Concurrent writer won the active unique index (SQLite unique / PG 23505): retry once in a fresh tx.
            if (opts.onUniqueConflictRetryForTest) {
              opts.onUniqueConflictRetryForTest(cell);
            }
            continue;
          }
          cellResult = {
            vault_key: cell.vaultKey,
            target_type: cell.targetType,
            target_id: cell.targetId,
            ok: false,
            error: "grant_write_failed",
          };
          summary.failed++;
          break;
        }
      }

      if (cellResult) results.push(cellResult);

      sinceYield++;
      if (sinceYield >= BATCH_YIELD_EVERY_CELLS || Date.now() - lastYieldAt >= BATCH_YIELD_EVERY_MS) {
        await new Promise<void>(r => setTimeout(r, 0));
        sinceYield = 0;
        lastYieldAt = Date.now();
      }
    }

    resolveDeferredDaemonNotifications();
    return {
      ok: true as const,
      network_id: networkId,
      summary,
      results,
      notify_aliases: [...notifyAliases],
    };
  } catch {
    markRemainingNotAttempted();
    try { resolveDeferredDaemonNotifications(); } catch {}
    return {
      ok: false as const,
      error: "secret_batch_failed",
      network_id: networkId,
      summary,
      results,
      notify_aliases: [...notifyAliases],
    };
  } finally {
    activeBatchNetworks.delete(networkId);
    try { resolveDeferredDaemonNotifications(); } catch {}
    if (opts.onFlushNotify && notifyAliases.size > 0) {
      try { opts.onFlushNotify([...notifyAliases]); } catch {}
    }
  }
}

export function revokeSecretGrant(h: Human, grantId: string) {
  const refusal = authorizeHuman(h);
  if (refusal) return refusal;
  const networkId = h.networkId!;
  const row = db.get<any>(
    "SELECT * FROM secret_grants WHERE network_id = ?1 AND grant_id = ?2",
    networkId, grantId,
  );
  if (!row) return denied("grant_not_found");
  const now = Date.now();
  const isBroker = isBrokerUsageScope(row.usage_scope);
  if (isBroker) {
    db.run(
      "UPDATE secret_grants SET status = 'revoked', synced_version = 0, dispatched_version = 0, updated_at = ?2 WHERE grant_id = ?1",
      [grantId, now],
    );
    db.run(
      "UPDATE secret_grant_node_states SET synced_version = 0, dispatched_version = 0, updated_at = ?2 WHERE grant_id = ?1",
      [grantId, now],
    );
  } else {
    db.run(
      "UPDATE secret_grants SET status = 'revoked', updated_at = ?2 WHERE grant_id = ?1",
      [grantId, now],
    );
  }
  recordSecretAudit({
    networkId,
    actorId: h.userId,
    actorKind: "human",
    action: "grant_revoke",
    vaultKey: row.vault_key,
    targetType: row.target_type,
    targetId: row.target_id,
    targetEnvName: row.target_env_name,
    detail: `grant=${grantId}`,
  });

  const notifyAliases = new Set<string>();
  if (row.target_type === "node") {
    const n = db.get<{ alias: string }>("SELECT alias FROM nodes WHERE network_id = ?1 AND node_id = ?2", networkId, row.target_id);
    if (n?.alias) notifyAliases.add(n.alias);
  } else if (row.target_type === "daemon") {
    for (const alias of resolveDaemonNotifyAliasesForCleanup(networkId, row.target_id, grantId)) {
      notifyAliases.add(alias);
    }
  }

  const updated = db.get<any>("SELECT * FROM secret_grants WHERE grant_id = ?1", grantId);
  return {
    ok: true as const,
    grant: projectGrants(networkId, [updated])[0],
    notify_aliases: [...notifyAliases],
  };
}

/**
 * Safely delete a network vault secret:
 *   1. Strictly requires human OWNER token (aligned with upsert_network_secret);
 *   2. Inside a single atomic DB transaction:
 *      - Refuses (409) if any shared Provider (`providers` or `hub_provider_configs`) still references this key;
 *      - Revokes all active `secret_grants` for this key;
 *      - Deletes the ciphertext row while preserving its monotonic version tombstone (`network_secret_tombstones`);
 *      - Writes a strict (non-swallowed) value-free audit log (`vault_delete`) — audit failure rolls back the delete;
 *   3. Returns affected target aliases for immediate SSE cleanup push.
 */
export function deleteNetworkSecretWithGrants(h: Human, vaultKey: string) {
  const refusal = authorizeOwner(h);
  if (refusal) return refusal;
  const networkId = h.networkId!;
  if (!validScopedSecretKey(vaultKey)) return denied("invalid_secret_key");

  return db.transaction(() => {
    const meta = vaultGetMeta(networkId, vaultKey);
    if (!meta) return denied("vault_key_missing");

    const refs = db.all<{ provider_id: string; name: string }>(
      "SELECT provider_id, name FROM providers WHERE network_id = ?1 AND secret_key_ref = ?2 ORDER BY name",
      networkId, vaultKey,
    );
    const cfgRefs = db.all<{ provider_id: string }>(
      "SELECT provider_id FROM hub_provider_configs WHERE network_id = ?1 AND secret_key_ref = ?2 ORDER BY provider_id",
      networkId, vaultKey,
    );
    const seen = new Set(refs.map(r => r.provider_id));
    const combined = [
      ...refs.map(r => ({ provider_id: r.provider_id, name: r.name })),
      ...cfgRefs.filter(r => !seen.has(r.provider_id)).map(r => ({ provider_id: r.provider_id, name: r.provider_id })),
    ];
    if (combined.length > 0) {
      return {
        ok: false as const,
        error: "vault_key_in_use_by_provider" as const,
        providers: combined,
      };
    }

    const notifyAliases = collectActiveGrantAliasesForVaultKey(networkId, vaultKey, { forCleanup: true });
    const now = Date.now();
    const activeCountRow = db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM secret_grants WHERE network_id = ?1 AND vault_key = ?2 AND status = 'active'",
      networkId, vaultKey,
    );
    const revokedGrants = Number(activeCountRow?.n ?? 0);

    if (revokedGrants > 0) {
      db.run(
        `UPDATE secret_grants
            SET status = 'revoked',
                synced_version = CASE WHEN COALESCE(usage_scope, 'runtime_env') != 'runtime_env' THEN 0 ELSE synced_version END,
                dispatched_version = CASE WHEN COALESCE(usage_scope, 'runtime_env') != 'runtime_env' THEN 0 ELSE dispatched_version END,
                updated_at = ?3
          WHERE network_id = ?1 AND vault_key = ?2 AND status = 'active'`,
        [networkId, vaultKey, now],
      );
      db.run(
        `UPDATE secret_grant_node_states
            SET synced_version = 0, dispatched_version = 0, updated_at = ?3
          WHERE network_id = ?1 AND grant_id IN (
            SELECT grant_id FROM secret_grants
             WHERE network_id = ?1 AND vault_key = ?2 AND COALESCE(usage_scope, 'runtime_env') != 'runtime_env'
          )`,
        [networkId, vaultKey, now],
      );
    }
    const deleted = vaultDelete(networkId, vaultKey);
    if (!deleted) return denied("vault_key_missing");

    recordSecretAudit({
      networkId,
      actorId: h.userId,
      actorKind: "human",
      action: "vault_delete",
      vaultKey,
      version: meta.version,
      detail: revokedGrants > 0 ? `revoked_grants=${revokedGrants}` : null,
    }, { strict: true });

    return {
      ok: true as const,
      network_id: networkId,
      key: vaultKey,
      revoked_grants: revokedGrants,
      notify_aliases: notifyAliases,
    };
  });
}

/** Collect all online/known target aliases that currently hold an active grant for `vaultKey` (for rotation/cleanup fan-out). */
export function collectActiveGrantAliasesForVaultKey(
  networkId: string,
  vaultKey: string,
  opts: { forCleanup?: boolean } = {},
): string[] {
  expireElapsedSecretGrants(networkId);
  const rows = db.all<{ grant_id: string; target_type: string; target_id: string }>(
    "SELECT grant_id, target_type, target_id FROM secret_grants WHERE network_id = ?1 AND vault_key = ?2 AND status = 'active'",
    networkId, vaultKey,
  );
  const aliases = new Set<string>();
  for (const r of rows) {
    if (r.target_type === "node") {
      const n = db.get<{ alias: string }>("SELECT alias FROM nodes WHERE network_id = ?1 AND node_id = ?2", networkId, r.target_id);
      if (n?.alias) aliases.add(n.alias);
    } else if (r.target_type === "daemon") {
      if (opts.forCleanup) {
        for (const alias of resolveDaemonNotifyAliasesForCleanup(networkId, r.target_id, r.grant_id)) {
          aliases.add(alias);
        }
      } else {
        for (const ch of resolveDaemonChildren(networkId, r.target_id)) {
          if (ch.alias) aliases.add(ch.alias);
        }
      }
    }
  }
  return [...aliases];
}

/** Per-key grant counts for enriching GET /api/secrets (strictly names & counts, zero values). */
export function grantCountsByVaultKey(networkId: string): Map<string, { active: number; synced: number }> {
  expireElapsedSecretGrants(networkId);
  const rows = db.all<any>(
    "SELECT * FROM secret_grants WHERE network_id = ?1 AND status = 'active'",
    networkId,
  );
  const projected = projectGrants(networkId, rows);
  const out = new Map<string, { active: number; synced: number }>();
  for (const g of projected) {
    const cur = out.get(g.vault_key) ?? { active: 0, synced: 0 };
    cur.active += 1;
    if (g.sync_state === "synced") cur.synced += 1;
    out.set(g.vault_key, cur);
  }
  return out;
}

export function listSecretAuditLogs(h: Human, filters: { vault_key?: string; limit?: number } = {}) {
  const refusal = authorizeHuman(h);
  if (refusal) return refusal;
  const networkId = h.networkId!;
  const limit = Math.min(Math.max(Math.trunc(filters.limit ?? 50), 1), 200);
  const rows = filters.vault_key
    ? db.all<any>(
      `SELECT audit_id, network_id, actor_id, actor_kind, action, vault_key, target_type, target_id, target_env_name, version, detail, created_at
         FROM secret_audit_logs WHERE network_id = ?1 AND vault_key = ?2 ORDER BY created_at DESC LIMIT ?3`,
      networkId, filters.vault_key, limit,
    )
    : db.all<any>(
      `SELECT audit_id, network_id, actor_id, actor_kind, action, vault_key, target_type, target_id, target_env_name, version, detail, created_at
         FROM secret_audit_logs WHERE network_id = ?1 ORDER BY created_at DESC LIMIT ?2`,
      networkId, limit,
    );
  return { ok: true as const, network_id: networkId, logs: rows };
}

export function updateSecretDeliveryMode(h: Human, vaultKey: string, deliveryMode: unknown) {
  const refusal = authorizeHuman(h);
  if (refusal) return refusal;
  const networkId = h.networkId!;
  if (!validScopedSecretKey(vaultKey)) return denied("invalid_secret_input");
  if (!isValidSecretDeliveryMode(deliveryMode)) return denied("invalid_delivery_mode");
  const existing = vaultGetMeta(networkId, vaultKey);
  if (!existing) return denied("vault_key_missing");
  // Q1: Downgrading a secret from high-sensitivity memory_only back to disk_0600 is OWNER-ONLY.
  if (existing.delivery_mode === "memory_only" && deliveryMode === "disk_0600") {
    const ownerRefusal = authorizeOwner(h);
    if (ownerRefusal) return ownerRefusal;
  }
  const updated = vaultSetDeliveryMode(networkId, vaultKey, deliveryMode);
  if (!updated) return denied("vault_key_missing");
  recordSecretAudit({
    networkId,
    actorId: h.userId,
    actorKind: "human",
    action: "secret_policy_update",
    vaultKey,
    version: updated.version,
    detail: `delivery_mode=${deliveryMode}`,
  });
  const notifyAliases = collectActiveGrantAliasesForVaultKey(networkId, vaultKey, { forCleanup: true });
  return {
    ok: true as const,
    network_id: networkId,
    key: vaultKey,
    version: updated.version,
    delivery_mode: updated.delivery_mode,
    notify_aliases: notifyAliases,
  };
}

/**
 * Update human-readable metadata (description) on a network vault key:
 *   1. Strictly owner-only (aligned with upsert_network_secret & deleteNetworkSecretWithGrants);
 *   2. Guarded against accidental secret-value pasting: heuristic check + whitespace-normalized comparison
 *      against ALL vault secrets in this network (Repro CB/CD); fails closed if decryption fails (Repro CE);
 *   3. Does NOT bump secret version, updated_at, or push node re-sync (uses description_updated_at, Repro CF);
 *   4. Writes strict value-free audit log atomically inside a transaction.
 */
export function updateSecretMeta(
  h: Human,
  vaultKey: string,
  input: { description?: unknown },
) {
  const refusal = authorizeOwner(h);
  if (refusal) return refusal;
  const networkId = h.networkId!;
  if (!validScopedSecretKey(vaultKey)) return denied("invalid_secret_key");
  const parsed = normalizeSecretDescription(input?.description);
  if (!parsed.ok) return denied(parsed.error);
  const desc = parsed.value;
  if (desc && looksLikeSecretPlaintext(desc)) {
    return denied("description_looks_like_secret");
  }

  return db.transaction(() => {
    const existing = vaultGetMeta(networkId, vaultKey);
    if (!existing) return denied("vault_key_missing");
    if (desc) {
      // P1-⑤ Repro CB/CD/CE: Compare normalized description against EVERY secret in this network,
      // and fail closed if the vault cannot be decrypted (never silently bypass leak detection).
      const allKeys = vaultListKeys(networkId);
      for (const k of allKeys) {
        let secretVal: string | null;
        try {
          secretVal = vaultGet(networkId, k);
        } catch (e) {
          return denied(e instanceof VaultError ? e.code : "secret_leak_check_unavailable");
        }
        if (secretVal && descriptionMatchesSecretValue(desc, secretVal)) {
          return denied("description_contains_secret");
        }
      }
    }
    const updated = vaultSetDescription(networkId, vaultKey, desc);
    if (!updated) return denied("vault_key_missing");
    recordSecretAudit({
      networkId,
      actorId: h.userId,
      actorKind: "human",
      action: "secret_meta_update",
      vaultKey,
      version: existing.version,
      detail: desc ? `desc_len=${desc.length}` : "desc_cleared",
    }, { strict: true });
    return {
      ok: true as const,
      network_id: networkId,
      key: updated.key,
      description: updated.description,
      description_updated_at: updated.description_updated_at,
      updated_at: updated.updated_at,
    };
  });
}

/**
 * Update group_name on a network vault key (#5924 PR A):
 *   1. Strictly owner-only (independent from PATCH /meta so rolling back never touches description);
 *   2. Rejects (never strips) control/zero-width/bidi characters; NFC + trim, <= 40 Unicode code points;
 *   3. Guarded against accidental secret pasting: heuristic + cross-key comparison against ALL vault secrets
 *      in this network; fails closed if vault decryption fails (clearing to null stays allowed);
 *   4. Does NOT bump version, updated_at, description, or description_updated_at;
 *   5. Writes strict value-free audit log (`group_len=N` / `group_cleared`) atomically inside a transaction.
 */
export function updateSecretGroup(
  h: Human,
  vaultKey: string,
  input: { group_name: unknown },
) {
  const refusal = authorizeOwner(h);
  if (refusal) return refusal;
  const networkId = h.networkId!;
  if (!validScopedSecretKey(vaultKey)) return denied("invalid_secret_key");
  const parsed = normalizeSecretGroupName(input?.group_name);
  if (!parsed.ok) return denied(parsed.error, { message: parsed.message });
  const groupName = parsed.value;
  if (groupName && looksLikeSecretPlaintext(groupName)) {
    return denied("group_name_looks_like_secret");
  }

  return db.transaction(() => {
    const existing = vaultGetMeta(networkId, vaultKey);
    if (!existing) return denied("vault_key_missing");
    if (groupName) {
      const allKeys = vaultListKeys(networkId);
      for (const k of allKeys) {
        let secretVal: string | null;
        try {
          secretVal = vaultGet(networkId, k);
        } catch (e) {
          return denied(e instanceof VaultError ? e.code : "secret_leak_check_unavailable");
        }
        if (secretVal && descriptionMatchesSecretValue(groupName, secretVal)) {
          return denied("group_name_contains_secret");
        }
      }
    }
    const updated = vaultSetGroupName(networkId, vaultKey, groupName);
    if (!updated) return denied("vault_key_missing");
    recordSecretAudit({
      networkId,
      actorId: h.userId,
      actorKind: "human",
      action: "secret_meta_update",
      vaultKey,
      version: existing.version,
      detail: groupName ? `group_len=${[...groupName].length}` : "group_cleared",
    }, { strict: true });
    return {
      ok: true as const,
      network_id: networkId,
      key: updated.key,
      group_name: updated.group_name,
      updated_at: updated.updated_at,
    };
  });
}

function nodeSecretTopology(networkId: string, nodeId: string): {
  canAutoConvergeOnBoot: boolean;
  isExternalServer: boolean;
  deliverableKeys: Set<string> | null;
} {
  const row = db.get<{ config_snapshot: string | null }>(
    "SELECT config_snapshot FROM nodes WHERE network_id = ?1 AND node_id = ?2",
    networkId, nodeId,
  );
  if (!row) return { canAutoConvergeOnBoot: false, isExternalServer: false, deliverableKeys: null };
  let snap: Record<string, any> | null = null;
  if (row.config_snapshot) {
    try { snap = JSON.parse(row.config_snapshot) as Record<string, any>; } catch { snap = null; }
  }
  const isExternalServer = isExplicitExternalSecretServer(snap);
  const deliverableKeys = deliverableSecretKeysOf(snap);
  if (!snap || snap.launcher_secrets_delegated !== true) {
    return { canAutoConvergeOnBoot: false, isExternalServer, deliverableKeys };
  }
  return {
    canAutoConvergeOnBoot: !isExternalServer,
    isExternalServer,
    deliverableKeys,
  };
}

export interface LocalGrantSummary {
  grant_id: string;
  env_name: string;
  version: number;
  delivery_mode?: SecretDeliveryMode;
}

/**
 * Node-facing reconciliation pull (token-bound to caller's own nodeId).
 * Computes minimal diff between desired active grants (direct node + inherited daemon)
 * and the node's reported `local_state`. Decrypts ONLY keys that need upsert.
 * When `opts.grantPubkey` (X25519 SPKI base64) is supplied, each upsert is sealed
 * end-to-end with X25519 + HKDF-SHA256 + AES-256-GCM (omitting plaintext `value`).
 */
export function syncSecretGrantsForNode(
  caller: NodeCaller,
  localState: LocalGrantSummary[] = [],
  opts: { grantPubkey?: string; bootId?: string; hasLiveOrphanChild?: boolean } = {},
) {
  if (!caller.ok) return denied(caller.error);
  if (!Array.isArray(localState) || localState.length > MAX_LOCAL_STATE_ITEMS) {
    return denied("invalid_local_state");
  }
  const useEnvelope = opts.grantPubkey !== undefined;
  if (useEnvelope && !isValidEnvelopePublicKey(opts.grantPubkey)) {
    return denied("invalid_envelope_public_key");
  }
  const bootId = typeof opts.bootId === "string" && opts.bootId.trim() ? opts.bootId.trim().slice(0, 128) : null;
  const { networkId, nodeId } = caller;
  expireElapsedSecretGrants(networkId);

  const localByEnv = new Map<string, LocalGrantSummary>();
  const localGrantIds = new Set<string>();
  for (const item of localState) {
    if (!item || typeof item.env_name !== "string" || !validScopedSecretKey(item.env_name)) continue;
    const gid = typeof item.grant_id === "string" ? item.grant_id : "";
    if (gid) localGrantIds.add(gid);
    localByEnv.set(item.env_name, {
      grant_id: gid,
      env_name: item.env_name,
      version: Number.isSafeInteger(item.version) && item.version >= 0 ? item.version : 0,
      ...(isValidSecretDeliveryMode(item.delivery_mode) ? { delivery_mode: item.delivery_mode } : {}),
    });
  }

  // Resolve effective active grants for this node:
  // Direct node grants take precedence over inherited daemon grants for the same env_name.
  // #5867 + Repro EA/EB/EC: Only explicit external-server markers suppress upserts and emit
  // deletes during sync. A node invoking sync with its own node token is already a live agent-node:
  // missing/corrupt snapshots or a snapshot omitting `secret_grants_capable` MUST NOT wipe its keys
  // or block initial daemon-grant delivery before its first heartbeat.
  const topo = nodeSecretTopology(networkId, nodeId);
  const parentDaemonId = resolveNodeParentDaemon(networkId, nodeId);
  const effectiveByEnv = new Map<string, { grant_id: string; vault_key: string; target_env_name: string; target_type: GrantTargetType; delivery_mode?: string | null }>();

  if (!topo.isExternalServer) {
    if (parentDaemonId) {
      const daemonGrants = db.all<any>(
        `SELECT grant_id, vault_key, target_env_name, target_type, delivery_mode FROM secret_grants
          WHERE network_id = ?1 AND target_type = 'daemon' AND target_id = ?2 AND status = 'active'
            AND COALESCE(usage_scope, 'runtime_env') = 'runtime_env'`,
        networkId, parentDaemonId,
      );
      for (const g of daemonGrants) {
        effectiveByEnv.set(g.target_env_name, g);
      }
    }
    const nodeGrants = db.all<any>(
      `SELECT grant_id, vault_key, target_env_name, target_type, delivery_mode FROM secret_grants
        WHERE network_id = ?1 AND target_type = 'node' AND target_id = ?2 AND status = 'active'
          AND COALESCE(usage_scope, 'runtime_env') = 'runtime_env'`,
      networkId, nodeId,
    );
    for (const g of nodeGrants) {
      effectiveByEnv.set(g.target_env_name, g);
    }
  }

  // P1-2 (Repro K) + Repro X/Y/AA/AB fail-closed guards + P2-Q:
  // When a node reconnects with a NEW process boot_id and its local state no longer holds
  // a revoked/expired/superseded grant, converge pending restart/idle/lost-ACK states to `revoked_cleaned`
  // ONLY IF:
  //   1. The node explicitly reported `launcher_secrets_delegated === true` (fail-closed: old CLI,
  //      pre-2026-11-10 CLI, bare spawn, and missing config_snapshot all stay un-converged), AND
  //   2. The node is NOT backed by an external longer-lived server (shared OpenCode / external codex app-server), AND
  //   3. The grant was NOT last observed as `shadowed` by an outer shell/systemd environment, AND
  //   4. The node has NOT reported a surviving prior-boot orphan resident child (`hasLiveOrphanChild`).
  if (bootId && topo.canAutoConvergeOnBoot && !opts.hasLiveOrphanChild) {
    const nowBoot = Date.now();
    const pendingRestartStates = db.all<{
      grant_id: string;
      vault_key: string;
      target_type: string;
      target_env_name: string;
      status: string;
      synced_version: number;
      dispatched_version: number;
      synced_delivery_mode: string | null;
      last_activation: string | null;
      boot_id: string | null;
    }>(
      `SELECT st.grant_id, g.vault_key, g.target_type, g.target_env_name, g.status,
              st.synced_version, st.dispatched_version, st.synced_delivery_mode, st.last_activation, st.boot_id
         FROM secret_grant_node_states st
         JOIN secret_grants g ON g.grant_id = st.grant_id
        WHERE st.network_id = ?1 AND st.node_id = ?2
          AND g.status IN ('revoked', 'expired', 'superseded')`,
      networkId, nodeId,
    );
    for (const st of pendingRestartStates) {
      if (st.boot_id === bootId) continue;
      if (st.last_activation === "shadowed") continue;
      if (localGrantIds.has(st.grant_id)) continue;
      const localEnv = localByEnv.get(st.target_env_name);
      const localHeldByOtherActiveGrant = Boolean(
        localEnv?.grant_id
        && localEnv.grant_id !== st.grant_id
        && effectiveByEnv.get(st.target_env_name)?.grant_id === localEnv.grant_id,
      );
      if (localEnv && !localHeldByOtherActiveGrant && st.status !== "superseded") continue;

      const isPendingRestartOrIdle = Number(st.synced_version) === 0
        && Number(st.dispatched_version) === 0
        && (st.last_activation === "next_start" || st.last_activation === "hot_pending_idle");
      const isPendingRevokeRestarted = Number(st.synced_version) > 0 || Number(st.dispatched_version) > 0;

      if (!isPendingRestartOrIdle && !isPendingRevokeRestarted) continue;

      db.run(
        `UPDATE secret_grant_node_states
            SET synced_version = 0, dispatched_version = 0, last_activation = 'hot_applied', last_error = NULL,
                boot_id = ?1, last_synced_at = ?2, updated_at = ?2
          WHERE grant_id = ?3 AND node_id = ?4`,
        [bootId, nowBoot, st.grant_id, nodeId],
      );
      if (st.target_type === "node") {
        db.run(
          `UPDATE secret_grants
              SET synced_version = 0, dispatched_version = 0, last_activation = 'hot_applied', last_error = NULL,
                  boot_id = ?1, last_synced_at = ?2, updated_at = ?2
            WHERE grant_id = ?3`,
          [bootId, nowBoot, st.grant_id],
        );
      } else {
        const remaining = db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM secret_grant_node_states WHERE grant_id = ?1 AND (synced_version > 0 OR dispatched_version > 0)",
          st.grant_id,
        );
        if (Number(remaining?.n ?? 0) === 0) {
          db.run(
            "UPDATE secret_grants SET synced_version = 0, dispatched_version = 0, last_error = NULL, last_synced_at = ?1, updated_at = ?1 WHERE grant_id = ?2",
            [nowBoot, st.grant_id],
          );
        }
      }
      recordSecretAudit({
        networkId,
        actorId: nodeId,
        actorKind: "node",
        action: "grant_revoke_ack",
        vaultKey: st.vault_key,
        targetType: "node",
        targetId: nodeId,
        targetEnvName: st.target_env_name,
        version: 0,
        detail: isPendingRevokeRestarted
          ? (st.synced_delivery_mode === "memory_only" ? "activation=memory_only_restart_confirmed" : "activation=lost_ack_restart_confirmed")
          : "activation=restart_confirmed",
      });
    }

    // P1 ②: Active grants that were previously acked with `activation: 'next_start'` (`pending_restart`)
    // converge to `synced` (`hot_applied`) once the node restarts under a new `boot_id` and confirms
    // the exact active grant_id + version is still present locally.
    const activePendingRestartStates = db.all<{
      grant_id: string;
      vault_key: string;
      target_type: string;
      target_env_name: string;
      synced_version: number;
      last_activation: string | null;
      boot_id: string | null;
    }>(
      `SELECT st.grant_id, g.vault_key, g.target_type, g.target_env_name,
              st.synced_version, st.last_activation, st.boot_id
         FROM secret_grant_node_states st
         JOIN secret_grants g ON g.grant_id = st.grant_id
        WHERE st.network_id = ?1 AND st.node_id = ?2
          AND g.status = 'active' AND st.last_activation = 'next_start'`,
      networkId, nodeId,
    );
    for (const st of activePendingRestartStates) {
      if (st.boot_id === bootId) continue;
      if (Number(st.synced_version) <= 0) continue;
      if (!effectiveByEnv.has(st.target_env_name)) continue;
      if (topo.deliverableKeys !== null && !topo.deliverableKeys.has(st.target_env_name)) continue;
      const localEnv = localByEnv.get(st.target_env_name);
      if (!localEnv || localEnv.grant_id !== st.grant_id || localEnv.version < Number(st.synced_version)) continue;

      db.run(
        `UPDATE secret_grant_node_states
            SET last_activation = 'hot_applied', boot_id = ?1, last_synced_at = ?2, updated_at = ?2
          WHERE grant_id = ?3 AND node_id = ?4`,
        [bootId, nowBoot, st.grant_id, nodeId],
      );
      if (st.target_type === "node") {
        db.run(
          `UPDATE secret_grants
              SET last_activation = 'hot_applied', boot_id = ?1, last_synced_at = ?2, updated_at = ?2
            WHERE grant_id = ?3 AND status = 'active'`,
          [bootId, nowBoot, st.grant_id],
        );
      }
      recordSecretAudit({
        networkId,
        actorId: nodeId,
        actorKind: "node",
        action: "grant_sync_ack",
        vaultKey: st.vault_key,
        targetType: "node",
        targetId: nodeId,
        targetEnvName: st.target_env_name,
        version: localEnv.version,
        detail: "activation=restart_confirmed",
      });
    }
  }

  const deletes: Array<{ grant_id: string; env_name: string }> = [];
  for (const [envName, local] of localByEnv) {
    if (!effectiveByEnv.has(envName)) {
      deletes.push({ grant_id: local.grant_id, env_name: envName });
    }
  }

  const neededUpserts: Array<{ grant_id: string; vault_key: string; env_name: string; version: number; fingerprint: string | null; delivery_mode: SecretDeliveryMode }> = [];
  const effectiveWithVaultEnvNames = new Set<string>();
  for (const [envName, grant] of effectiveByEnv) {
    const meta = vaultGetMeta(networkId, grant.vault_key);
    if (!meta) {
      const local = localByEnv.get(envName);
      if (local) deletes.push({ grant_id: local.grant_id || grant.grant_id, env_name: envName });
      continue;
    }
    effectiveWithVaultEnvNames.add(envName);
    // P1 ④ (Repro KB): `deliverableKeys` only prevents Hub from delivering new/updated
    // secrets to an OpenCode node that cannot pass them to its runtime. It MUST NEVER
    // emit `deletes` for an active grant already held by the node (a transient empty
    // `deliverableKeys` report cannot wipe an active in-use secret).
    if (topo.deliverableKeys !== null && !topo.deliverableKeys.has(envName)) {
      continue;
    }
    const effectiveMode: SecretDeliveryMode = (grant.delivery_mode === "memory_only" || meta.delivery_mode === "memory_only")
      ? "memory_only"
      : "disk_0600";
    const local = localByEnv.get(envName);
    const modeChanged = local?.delivery_mode !== undefined && local.delivery_mode !== effectiveMode;
    if (!local || local.grant_id !== grant.grant_id || local.version < meta.version || modeChanged) {
      neededUpserts.push({
        grant_id: grant.grant_id,
        vault_key: grant.vault_key,
        env_name: envName,
        version: meta.version,
        fingerprint: meta.fingerprint,
        delivery_mode: effectiveMode,
      });
    }
  }

  const upserts: Array<{
    grant_id: string;
    vault_key: string;
    env_name: string;
    version: number;
    fingerprint: string | null;
    delivery_mode: SecretDeliveryMode;
    value?: string;
    sealed?: SealedSecretEnvelope;
  }> = [];
  if (neededUpserts.length > 0) {
    const transport = transportOf(networkId, nodeId);
    const verdict = secretTransportVerdict(transport);
    if (verdict) {
      recordSecretAudit({
        networkId,
        actorId: nodeId,
        actorKind: "node",
        action: "grant_sync_denied",
        vaultKey: neededUpserts.map(u => u.vault_key).join(",").slice(0, 120),
        targetType: "node",
        targetId: nodeId,
        detail: verdict,
      });
      return denied(verdict);
    }
    for (const item of neededUpserts) {
      try {
        const value = vaultGet(networkId, item.vault_key);
        if (typeof value !== "string" || !value) continue;
        if (useEnvelope && opts.grantPubkey) {
          const ctx = `${networkId}|${nodeId}|${item.grant_id}|${item.version}`;
          const sealed = sealSecretForNode(value, opts.grantPubkey, ctx);
          upserts.push({ ...item, sealed });
        } else {
          upserts.push({ ...item, value });
        }
      } catch (e) {
        if (e instanceof VaultError) return denied(e.code);
        throw e;
      }
    }
    if (upserts.length > 0) {
      observeSecretWrite(networkId, nodeId, useEnvelope ? "secret_grants_sync_sealed_from_vault" : "secret_grants_sync_from_vault");
    }
  }

  // P1-S: Record dispatched_version BEFORE returning secret values to the node so that even if the
  // node's apply ACK is lost and the grant is revoked while offline, Hub still knows the secret left
  // the vault and reports `pending_revoke` rather than falsely reporting `revoked_cleaned`.
  if (upserts.length > 0) {
    const nowDispatch = Date.now();
    for (const u of upserts) {
      db.run(
        `INSERT INTO secret_grant_node_states
          (grant_id, node_id, network_id, synced_version, dispatched_version, synced_delivery_mode, last_activation, last_error, boot_id, last_synced_at, updated_at)
         VALUES (?1, ?2, ?3, 0, ?4, ?5, NULL, NULL, ?6, NULL, ?7)
         ON CONFLICT(grant_id, node_id) DO UPDATE SET
           dispatched_version = CASE WHEN secret_grant_node_states.dispatched_version < ?4 THEN ?4 ELSE secret_grant_node_states.dispatched_version END,
           boot_id = COALESCE(?6, secret_grant_node_states.boot_id),
           updated_at = ?7`,
        [u.grant_id, nodeId, networkId, u.version, u.delivery_mode, bootId, nowDispatch],
      );
      db.run(
        `UPDATE secret_grants
            SET dispatched_version = CASE WHEN dispatched_version < ?1 THEN ?1 ELSE dispatched_version END,
                updated_at = ?2
          WHERE grant_id = ?3`,
        [u.version, nowDispatch, u.grant_id],
      );
    }
  }

  for (const u of upserts) {
    recordSecretAudit({
      networkId,
      actorId: nodeId,
      actorKind: "node",
      action: "grant_sync_pull",
      vaultKey: u.vault_key,
      targetType: "node",
      targetId: nodeId,
      targetEnvName: u.env_name,
      version: u.version,
      detail: `${u.delivery_mode}${u.sealed ? "+x25519" : ""}`,
    });
  }
  for (const d of deletes) {
    recordSecretAudit({
      networkId,
      actorId: nodeId,
      actorKind: "node",
      action: "grant_sync_delete_dispatch",
      vaultKey: d.env_name,
      targetType: "node",
      targetId: nodeId,
      targetEnvName: d.env_name,
      detail: d.grant_id ? `grant=${d.grant_id}` : null,
    });
  }

  // Build the complete list of env names previously granted/delivered to this node that are no
  // longer effective:
  //   1. Revoked/expired grants targeting this node or its current parent daemon.
  //   2. Any grant ever delivered to this node (`secret_grant_node_states`), so unadopt from a
  //      daemon (even while the daemon grant remains `active`, or if revoked after unadopt),
  //      daemon reassignment, or superseded grants remain covered across subsequent restarts.
  //   3. Any env name emitted in `deletes` during this sync (e.g. external server or missing vault key).
  // Do not truncate at 64: dropping tail names on authoritative node replace would break OpenCode
  // restart degradation. Only guard extreme payloads and signal `revoked_env_names_truncated`.
  const MAX_HUB_REVOKED_ENV_NAMES = 4096;
  const revokedRows = parentDaemonId
    ? db.all<{ target_env_name: string }>(
        `SELECT DISTINCT target_env_name FROM secret_grants
          WHERE network_id = ?1
            AND status IN ('revoked', 'expired')
            AND ((target_type = 'node' AND target_id = ?2) OR (target_type = 'daemon' AND target_id = ?3))`,
        networkId, nodeId, parentDaemonId,
      )
    : db.all<{ target_env_name: string }>(
        `SELECT DISTINCT target_env_name FROM secret_grants
          WHERE network_id = ?1
            AND status IN ('revoked', 'expired')
            AND target_type = 'node' AND target_id = ?2`,
        networkId, nodeId,
      );
  const deliveredHistoryRows = db.all<{ target_env_name: string }>(
    `SELECT DISTINCT g.target_env_name
       FROM secret_grant_node_states st
       JOIN secret_grants g ON g.grant_id = st.grant_id
      WHERE st.network_id = ?1 AND st.node_id = ?2`,
    networkId, nodeId,
  );
  const deletedEnvNames = new Set(deletes.map((d) => d.env_name));
  const allRevokedEnvNames = [...new Set([
    ...revokedRows.map((r) => r.target_env_name),
    ...deliveredHistoryRows.map((r) => r.target_env_name),
    ...deletedEnvNames,
  ].filter((name) => typeof name === "string" && name.length > 0 && (!effectiveWithVaultEnvNames.has(name) || deletedEnvNames.has(name))))].sort();
  const revokedEnvNamesTruncated = allRevokedEnvNames.length > MAX_HUB_REVOKED_ENV_NAMES;
  const revokedEnvNames = revokedEnvNamesTruncated
    ? allRevokedEnvNames.slice(0, MAX_HUB_REVOKED_ENV_NAMES)
    : allRevokedEnvNames;

  return {
    ok: true as const,
    network_id: networkId,
    node_id: nodeId,
    sealed: useEnvelope,
    upserts,
    deletes,
    // Always return an array (including `[]`) so modern nodes can authoritatively
    // reconcile and clear stale local `revoked-vault-keys.json` cache after re-grant,
    // while `undefined` preserves legacy-Hub fallback behavior.
    revoked_env_names: revokedEnvNames,
    ...(revokedEnvNamesTruncated ? { revoked_env_names_truncated: true } : {}),
  };
}

export function ackSecretGrantsForNode(
  caller: NodeCaller,
  report: {
    boot_id?: string;
    applied?: Array<{ grant_id: string; env_name: string; version: number; activation?: string; delivery_mode?: string }>;
    deleted?: Array<{ grant_id: string; env_name: string; activation?: string }>;
    failed?: Array<{ grant_id: string; env_name: string; error: string }>;
  },
) {
  if (!caller.ok) return denied(caller.error);
  const { networkId, nodeId } = caller;
  const parentDaemonId = resolveNodeParentDaemon(networkId, nodeId);
  const bootId = typeof report?.boot_id === "string" && report.boot_id.trim() ? report.boot_id.trim().slice(0, 128) : null;
  const now = Date.now();

  const ownsGrant = (grantId: string) => {
    const g = db.get<any>("SELECT * FROM secret_grants WHERE network_id = ?1 AND grant_id = ?2", networkId, grantId);
    if (!g) return null;
    if (g.target_type === "node" && g.target_id === nodeId) return g;
    if (g.target_type === "daemon" && parentDaemonId && g.target_id === parentDaemonId) return g;
    return null;
  };

  const callerTopo = nodeSecretTopology(networkId, nodeId);
  let ackedCount = 0;
  for (const item of report.applied ?? []) {
    if (!item?.grant_id || !Number.isSafeInteger(item.version) || item.version < 1) continue;
    const g = ownsGrant(item.grant_id);
    const notDeliverable = callerTopo.deliverableKeys !== null && g && !callerTopo.deliverableKeys.has(g.target_env_name);
    if (!g || g.status !== "active" || isBrokerUsageScope(g.usage_scope) || callerTopo.isExternalServer || notDeliverable) continue;
    const activation: SecretActivation = isValidActivation(item.activation) ? item.activation : "next_start";
    const meta = vaultGetMeta(networkId, g.vault_key);
    const effectiveMode: SecretDeliveryMode = isValidSecretDeliveryMode(item.delivery_mode)
      ? item.delivery_mode
      : (g.delivery_mode === "memory_only" || meta?.delivery_mode === "memory_only" ? "memory_only" : "disk_0600");
    db.run(
      `INSERT INTO secret_grant_node_states
        (grant_id, node_id, network_id, synced_version, dispatched_version, synced_delivery_mode, last_activation, last_error, boot_id, last_synced_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, NULL, ?7, ?8, ?8)
       ON CONFLICT(grant_id, node_id) DO UPDATE SET
         synced_version = CASE WHEN secret_grant_node_states.synced_version < ?4 THEN ?4 ELSE secret_grant_node_states.synced_version END,
         dispatched_version = CASE WHEN secret_grant_node_states.dispatched_version < ?4 THEN ?4 ELSE secret_grant_node_states.dispatched_version END,
         synced_delivery_mode = ?5,
         last_activation = ?6,
         last_error = NULL,
         boot_id = COALESCE(?7, secret_grant_node_states.boot_id),
         last_synced_at = ?8,
         updated_at = ?8`,
      [g.grant_id, nodeId, networkId, item.version, effectiveMode, activation, bootId, now],
    );
    if (g.target_type === "node") {
      db.run(
        `UPDATE secret_grants
            SET synced_version = CASE WHEN synced_version < ?1 THEN ?1 ELSE synced_version END,
                dispatched_version = CASE WHEN dispatched_version < ?1 THEN ?1 ELSE dispatched_version END,
                synced_delivery_mode = ?2, last_activation = ?3, last_error = NULL,
                boot_id = COALESCE(?4, boot_id), last_synced_at = ?5, updated_at = ?5
          WHERE grant_id = ?6 AND status = 'active'`,
        [item.version, effectiveMode, activation, bootId, now, g.grant_id],
      );
    } else {
      db.run(
        `UPDATE secret_grants
            SET synced_version = CASE WHEN synced_version < ?1 THEN ?1 ELSE synced_version END,
                dispatched_version = CASE WHEN dispatched_version < ?1 THEN ?1 ELSE dispatched_version END,
                synced_delivery_mode = ?2, last_synced_at = ?3, updated_at = ?3
          WHERE grant_id = ?4 AND status = 'active'`,
        [item.version, effectiveMode, now, g.grant_id],
      );
    }
    // P2-U: Overwriting target_env_name with a new active grant cleans ANY prior inactive
    // (superseded, revoked, or expired) grant on this node for the same env_name that is
    // still uncleaned, including node <-> daemon grant crossovers.
    // Never overwrite an already-cleaned (`synced_version = 0`, `dispatched_version = 0`,
    // `last_activation = 'hot_applied'` or NULL) historical grant with `next_start`, or
    // re-granting a previously cleaned key on an OpenCode node would resurrect it into
    // `revoked_pending_restart`.
    const priorInactiveRows = db.all<{ grant_id: string; target_type: string }>(
      `SELECT st.grant_id, sg.target_type
         FROM secret_grant_node_states st
         JOIN secret_grants sg ON sg.grant_id = st.grant_id
        WHERE st.network_id = ?1 AND st.node_id = ?2
          AND sg.target_env_name = ?3 AND sg.status IN ('revoked', 'expired', 'superseded') AND sg.grant_id != ?4
          AND (st.synced_version > 0 OR st.dispatched_version > 0 OR (st.last_activation IS NOT NULL AND st.last_activation != 'hot_applied'))`,
      networkId, nodeId, g.target_env_name, g.grant_id,
    );
    for (const old of priorInactiveRows) {
      db.run(
        `UPDATE secret_grant_node_states
            SET synced_version = 0, dispatched_version = 0, last_activation = ?1, last_error = NULL,
                boot_id = COALESCE(?2, boot_id), last_synced_at = ?3, updated_at = ?3
          WHERE grant_id = ?4 AND node_id = ?5`,
        [activation, bootId, now, old.grant_id, nodeId],
      );
      if (old.target_type === "node") {
        db.run(
          "UPDATE secret_grants SET synced_version = 0, dispatched_version = 0, last_activation = ?1, last_error = NULL, boot_id = COALESCE(?2, boot_id), last_synced_at = ?3, updated_at = ?3 WHERE grant_id = ?4",
          [activation, bootId, now, old.grant_id],
        );
      } else {
        const rem = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM secret_grant_node_states WHERE grant_id = ?1 AND (synced_version > 0 OR dispatched_version > 0)", old.grant_id);
        if (Number(rem?.n ?? 0) === 0) {
          db.run("UPDATE secret_grants SET synced_version = 0, dispatched_version = 0, last_error = NULL, last_synced_at = ?1, updated_at = ?1 WHERE grant_id = ?2", [now, old.grant_id]);
        }
      }
    }
    recordSecretAudit({
      networkId,
      actorId: nodeId,
      actorKind: "node",
      action: "grant_sync_ack",
      vaultKey: g.vault_key,
      targetType: "node",
      targetId: nodeId,
      targetEnvName: g.target_env_name,
      version: item.version,
      detail: `activation=${activation}`,
    });
    ackedCount += 1;
  }

  for (const item of report.deleted ?? []) {
    if (!item?.grant_id) continue;
    const g = ownsGrant(item.grant_id);
    if (!g) continue;
    // Handle delete ACK for inactive grants AND for active grants whose node explicitly switched
    // to an external secret server (Repro BA: Hub itself sent `deletes` during sync).
    // Never accept delete ACK for an active grant solely due to `deliverableKeys` mismatch (Repro KB).
    const isInactive = g.status === "revoked" || g.status === "expired" || g.status === "superseded";
    const isUnsupportedActive = g.status === "active" && callerTopo.isExternalServer;
    if (isInactive || isUnsupportedActive) {
      // P1-2: Never falsely claim `revoked_cleaned` when the secret may still live in process.env!
      // Only `hot_applied` (or a confirmed restart under a new boot_id) proves process env cleanup;
      // missing activation (older .241 node) defaults conservatively to `next_start` (revoked_pending_restart).
      const activation: SecretActivation = isValidActivation(item.activation) ? item.activation : "next_start";
      db.run(
        `INSERT INTO secret_grant_node_states
          (grant_id, node_id, network_id, synced_version, dispatched_version, last_activation, last_error, boot_id, last_synced_at, updated_at)
         VALUES (?1, ?2, ?3, 0, 0, ?4, NULL, ?5, ?6, ?6)
         ON CONFLICT(grant_id, node_id) DO UPDATE SET
           synced_version = 0,
           dispatched_version = 0,
           last_activation = ?4,
           last_error = NULL,
           boot_id = COALESCE(?5, secret_grant_node_states.boot_id),
           last_synced_at = ?6,
           updated_at = ?6`,
        [g.grant_id, nodeId, networkId, activation, bootId, now],
      );
      if (g.target_type === "node") {
        db.run(
          "UPDATE secret_grants SET synced_version = 0, dispatched_version = 0, last_activation = ?1, last_error = NULL, boot_id = COALESCE(?2, boot_id), last_synced_at = ?3, updated_at = ?3 WHERE grant_id = ?4",
          [activation, bootId, now, g.grant_id],
        );
      } else {
        // P1-3: Only clear parent daemon grant synced_version/dispatched_version once EVERY child node state has cleared!
        const remaining = db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM secret_grant_node_states WHERE grant_id = ?1 AND (synced_version > 0 OR dispatched_version > 0)",
          g.grant_id,
        );
        if (Number(remaining?.n ?? 0) === 0) {
          db.run(
            "UPDATE secret_grants SET synced_version = 0, dispatched_version = 0, last_error = NULL, last_synced_at = ?1, updated_at = ?1 WHERE grant_id = ?2",
            [now, g.grant_id],
          );
        } else {
          db.run(
            "UPDATE secret_grants SET last_synced_at = ?1, updated_at = ?1 WHERE grant_id = ?2",
            [now, g.grant_id],
          );
        }
      }
      recordSecretAudit({
        networkId,
        actorId: nodeId,
        actorKind: "node",
        action: "grant_revoke_ack",
        vaultKey: g.vault_key,
        targetType: "node",
        targetId: nodeId,
        targetEnvName: g.target_env_name,
        version: 0,
        detail: isUnsupportedActive
          ? `activation=${activation};reason=external_secret_server_unsupported`
          : `activation=${activation}`,
      });
      ackedCount += 1;
    }
  }

  for (const item of report.failed ?? []) {
    if (!item?.grant_id) continue;
    const g = ownsGrant(item.grant_id);
    if (!g) continue;
    const errText = typeof item.error === "string" && item.error.trim() ? item.error.trim().slice(0, 160) : "sync_failed";
    db.run(
      `INSERT INTO secret_grant_node_states
        (grant_id, node_id, network_id, synced_version, last_activation, last_error, last_synced_at, updated_at)
       VALUES (?1, ?2, ?3, 0, NULL, ?4, NULL, ?5)
       ON CONFLICT(grant_id, node_id) DO UPDATE SET
         last_error = ?4,
         updated_at = ?5`,
      [g.grant_id, nodeId, networkId, errText, now],
    );
    db.run(
      "UPDATE secret_grants SET last_error = ?1, updated_at = ?2 WHERE grant_id = ?3",
      [errText, now, g.grant_id],
    );
    recordSecretAudit({
      networkId,
      actorId: nodeId,
      actorKind: "node",
      action: "grant_sync_failed",
      vaultKey: g.vault_key,
      targetType: "node",
      targetId: nodeId,
      targetEnvName: g.target_env_name,
      detail: errText,
    });
    ackedCount += 1;
  }

  return { ok: true as const, acked: ackedCount };
}

export interface LeasedBrokerSecretItem {
  grant_id: string;
  vault_key: string;
  env_name: string;
  version: number;
  fingerprint: string | null;
  delivery_mode: "memory_only";
  expires_at: number | null;
  sealed: SealedSecretEnvelope;
}

/**
 * Real-time node-bound X25519 lease for narrow-purpose shared-server broker grants (#6188 PR 2).
 *
 * Security invariants:
 *   1. Strictly authenticated to caller's own `(networkId, nodeId)` via node token; any mismatched
 *      `requested_node_id` is immediately rejected and audited (`cross_node_lease_denied`).
 *   2. Requires valid X25519 SPKI public key (`grant_pubkey`) — zero plaintext fallback ever.
 *   3. Always runs `sweepExpiredSecretGrants` BEFORE inspecting active grants so elapsed TTLs
 *      fail closed on the spot.
 *   4. Re-verifies caller node's own `secret_broker_capable` snapshot + transport verdict.
 *   5. Pulls live latest version from Vault so rotations take effect on the very next lease.
 *   6. Writes strictly value-free audit logs (`broker_deploy_lease` / `broker_lease_denied`).
 */
export function leaseBrokerSecretsForNode(
  caller: NodeCaller,
  input: {
    usage_scope: unknown;
    grant_pubkey: unknown;
    boot_id?: unknown;
    requested_node_id?: unknown;
  },
) {
  if (!caller.ok) return denied(caller.error);
  const { networkId, nodeId } = caller;

  if (
    input?.requested_node_id !== undefined
    && input?.requested_node_id !== null
    && String(input.requested_node_id).trim() !== nodeId
  ) {
    recordSecretAudit({
      networkId,
      actorId: nodeId,
      actorKind: "node",
      action: "broker_lease_denied",
      vaultKey: "VERCEL_TOKEN",
      targetType: "node",
      targetId: nodeId,
      detail: "reason=cross_node_lease_denied",
    });
    return denied("cross_node_lease_denied");
  }

  if (!isBrokerUsageScope(input?.usage_scope)) {
    return denied("invalid_usage_scope");
  }
  const usageScope: BrokerUsageScope = input.usage_scope;

  if (typeof input?.grant_pubkey !== "string" || !isValidEnvelopePublicKey(input.grant_pubkey)) {
    return denied("envelope_public_key_required");
  }
  const grantPubkey = input.grant_pubkey;
  const bootId = typeof input?.boot_id === "string" && input.boot_id.trim()
    ? input.boot_id.trim().slice(0, 128)
    : null;

  const now = Date.now();
  const swept = sweepExpiredSecretGrants(networkId, now);

  const nodeRow = db.get<{ config_snapshot: string | null }>(
    "SELECT config_snapshot FROM nodes WHERE network_id = ?1 AND node_id = ?2",
    networkId, nodeId,
  );
  if (!nodeRow) return denied("target_node_not_found");
  let snap: Record<string, any> | null = null;
  try { snap = JSON.parse(nodeRow.config_snapshot ?? "{}"); } catch { snap = null; }
  const brokerCap = extractSecretBrokerCapability(snap);
  if (!brokerCap.capable || !brokerCap.scopes.includes(usageScope)) {
    const reason = brokerCap.unsupported_reason || "secret_broker_not_capable";
    recordSecretAudit({
      networkId,
      actorId: nodeId,
      actorKind: "node",
      action: "broker_lease_denied",
      vaultKey: BROKER_REQUIRED_KEYS_BY_SCOPE[usageScope][0] ?? "VERCEL_TOKEN",
      targetType: "node",
      targetId: nodeId,
      detail: `scope=${usageScope};reason=${reason}`,
    });
    return denied("broker_capability_unavailable", { reason, expired_notices: swept.notices });
  }

  const transport = transportOf(networkId, nodeId);
  const verdict = secretTransportVerdict(transport);
  if (verdict) {
    recordSecretAudit({
      networkId,
      actorId: nodeId,
      actorKind: "node",
      action: "broker_lease_denied",
      vaultKey: BROKER_REQUIRED_KEYS_BY_SCOPE[usageScope][0] ?? "VERCEL_TOKEN",
      targetType: "node",
      targetId: nodeId,
      detail: `scope=${usageScope};reason=${verdict}`,
    });
    return denied(verdict, { expired_notices: swept.notices });
  }

  const allowedKeys = new Set(BROKER_ALLOWED_KEYS_BY_SCOPE[usageScope]);
  const activeRows = db.all<{
    grant_id: string;
    vault_key: string;
    target_env_name: string;
    expires_at: number | null;
  }>(
    `SELECT grant_id, vault_key, target_env_name, expires_at
       FROM secret_grants
      WHERE network_id = ?1
        AND target_type = 'node'
        AND target_id = ?2
        AND COALESCE(usage_scope, 'runtime_env') = ?3
        AND status = 'active'
        AND (expires_at IS NULL OR expires_at > ?4)
      ORDER BY target_env_name ASC`,
    networkId, nodeId, usageScope, now,
  );

  const eligibleRows = activeRows.filter((row) =>
    allowedKeys.has(row.target_env_name)
    && (brokerCap.keys === null || brokerCap.keys.includes(row.target_env_name)),
  );
  const byEnv = new Map(eligibleRows.map((r) => [r.target_env_name, r]));
  const missingRequired = BROKER_REQUIRED_KEYS_BY_SCOPE[usageScope].filter((reqKey) => {
    const row = byEnv.get(reqKey);
    return !row || !vaultGetMeta(networkId, row.vault_key);
  });

  if (eligibleRows.length === 0 || missingRequired.length > 0) {
    const priorInactive = db.get<{ status: string }>(
      `SELECT status FROM secret_grants
        WHERE network_id = ?1 AND target_type = 'node' AND target_id = ?2
          AND COALESCE(usage_scope, 'runtime_env') = ?3
          AND status IN ('revoked', 'expired')
        ORDER BY updated_at DESC LIMIT 1`,
      networkId, nodeId, usageScope,
    );
    const errCode = priorInactive ? "grant_revoked_or_expired" : "no_active_broker_grant";
    recordSecretAudit({
      networkId,
      actorId: nodeId,
      actorKind: "node",
      action: "broker_lease_denied",
      vaultKey: missingRequired[0] ?? (BROKER_REQUIRED_KEYS_BY_SCOPE[usageScope][0] ?? "VERCEL_TOKEN"),
      targetType: "node",
      targetId: nodeId,
      detail: `scope=${usageScope};reason=${errCode}`,
    });
    return denied(errCode, {
      usage_scope: usageScope,
      ...(missingRequired.length > 0 ? { missing_keys: missingRequired } : {}),
      expired_notices: swept.notices,
    });
  }

  const leased: LeasedBrokerSecretItem[] = [];
  for (const row of eligibleRows) {
    const meta = vaultGetMeta(networkId, row.vault_key);
    if (!meta) continue;
    let value: string | null;
    try {
      value = vaultGet(networkId, row.vault_key);
    } catch (e) {
      if (e instanceof VaultError) return denied(e.code, { expired_notices: swept.notices });
      throw e;
    }
    if (typeof value !== "string" || !value) continue;
    const ctx = `${networkId}|${nodeId}|${row.grant_id}|${meta.version}|${usageScope}`;
    const sealed = sealSecretForNode(value, grantPubkey, ctx);
    leased.push({
      grant_id: row.grant_id,
      vault_key: row.vault_key,
      env_name: row.target_env_name,
      version: meta.version,
      fingerprint: meta.fingerprint,
      delivery_mode: "memory_only",
      expires_at: row.expires_at !== null && row.expires_at !== undefined ? Number(row.expires_at) : null,
      sealed,
    });
  }

  const leasedEnvSet = new Set(leased.map((l) => l.env_name));
  if (BROKER_REQUIRED_KEYS_BY_SCOPE[usageScope].some((k) => !leasedEnvSet.has(k))) {
    return denied("no_active_broker_grant", { usage_scope: usageScope, expired_notices: swept.notices });
  }

  observeSecretWrite(networkId, nodeId, "secret_broker_lease_sealed_from_vault");
  for (const item of leased) {
    db.run(
      `INSERT INTO secret_grant_node_states
        (grant_id, node_id, network_id, synced_version, dispatched_version, synced_delivery_mode, last_activation, last_error, boot_id, last_synced_at, updated_at)
       VALUES (?1, ?2, ?3, 0, ?4, 'memory_only', 'broker_unverified', NULL, ?5, NULL, ?6)
       ON CONFLICT(grant_id, node_id) DO UPDATE SET
         dispatched_version = CASE WHEN secret_grant_node_states.dispatched_version < ?4 THEN ?4 ELSE secret_grant_node_states.dispatched_version END,
         synced_delivery_mode = 'memory_only',
         boot_id = COALESCE(?5, secret_grant_node_states.boot_id),
         updated_at = ?6`,
      [item.grant_id, nodeId, networkId, item.version, bootId, now],
    );
    db.run(
      `UPDATE secret_grants
          SET dispatched_version = CASE WHEN dispatched_version < ?1 THEN ?1 ELSE dispatched_version END,
              updated_at = ?2
        WHERE grant_id = ?3 AND status = 'active'`,
      [item.version, now, item.grant_id],
    );
    recordSecretAudit({
      networkId,
      actorId: nodeId,
      actorKind: "node",
      action: "broker_deploy_lease",
      vaultKey: item.vault_key,
      targetType: "node",
      targetId: nodeId,
      targetEnvName: item.env_name,
      version: item.version,
      detail: `scope=${usageScope};delivery=memory_only+x25519`,
    });
  }

  return {
    ok: true as const,
    network_id: networkId,
    node_id: nodeId,
    usage_scope: usageScope,
    sealed: true as const,
    leased_at: now,
    secrets: leased,
    expired_notices: swept.notices,
  };
}

/**
 * Node-bound readiness verification ACK for broker-scoped grants (#6188 PR 2).
 * Transitions `pending_verification` -> `broker_ready` ONLY when the calling node
 * is still `secret_broker_capable` and verifies the exact current `vault_version`,
 * or marks `broker_degraded` with a sanitized reason when self-check fails.
 */
export function verifyAckBrokerGrantsForNode(
  caller: NodeCaller,
  input: {
    usage_scope: unknown;
    status: unknown;
    reason?: unknown;
    boot_id?: unknown;
    grants?: Array<{ grant_id: string; version?: number }>;
  },
) {
  if (!caller.ok) return denied(caller.error);
  const { networkId, nodeId } = caller;
  if (!isBrokerUsageScope(input?.usage_scope)) return denied("invalid_usage_scope");
  const usageScope: BrokerUsageScope = input.usage_scope;
  if (input?.status !== "ready" && input?.status !== "degraded") {
    return denied("invalid_broker_verify_status");
  }
  const verifyStatus: "ready" | "degraded" = input.status;
  const bootId = typeof input?.boot_id === "string" && input.boot_id.trim()
    ? input.boot_id.trim().slice(0, 128)
    : null;
  const now = Date.now();
  const swept = sweepExpiredSecretGrants(networkId, now);

  const nodeRow = db.get<{ config_snapshot: string | null }>(
    "SELECT config_snapshot FROM nodes WHERE network_id = ?1 AND node_id = ?2",
    networkId, nodeId,
  );
  if (!nodeRow) return denied("target_node_not_found");
  let snap: Record<string, any> | null = null;
  try { snap = JSON.parse(nodeRow.config_snapshot ?? "{}"); } catch { snap = null; }
  const brokerCap = extractSecretBrokerCapability(snap);

  if (verifyStatus === "ready" && (!brokerCap.capable || !brokerCap.scopes.includes(usageScope))) {
    return denied("broker_capability_unavailable", {
      reason: brokerCap.unsupported_reason || "secret_broker_not_capable",
      expired_notices: swept.notices,
    });
  }

  const activeRows = db.all<{
    grant_id: string;
    vault_key: string;
    target_env_name: string;
    expires_at: number | null;
  }>(
    `SELECT grant_id, vault_key, target_env_name, expires_at
       FROM secret_grants
      WHERE network_id = ?1 AND target_type = 'node' AND target_id = ?2
        AND COALESCE(usage_scope, 'runtime_env') = ?3 AND status = 'active'
        AND (expires_at IS NULL OR expires_at > ?4)`,
    networkId, nodeId, usageScope, now,
  );
  const activeById = new Map(activeRows.map((r) => [r.grant_id, r]));
  const requestedList = Array.isArray(input.grants) ? input.grants : null;
  const targets: Array<{ row: { grant_id: string; vault_key: string; target_env_name: string; expires_at: number | null }; reportedVersion?: number }> = [];

  if (requestedList !== null) {
    for (const item of requestedList.slice(0, 64)) {
      if (!item || typeof item.grant_id !== "string") continue;
      const owned = activeById.get(item.grant_id);
      if (!owned) continue;
      targets.push({
        row: owned,
        reportedVersion: Number.isSafeInteger(item.version) ? Number(item.version) : undefined,
      });
    }
  } else {
    for (const owned of activeRows) targets.push({ row: owned });
  }

  const rawReason = typeof input.reason === "string" ? input.reason.trim() : "";
  const safeDegradedReason = /^[A-Za-z0-9_.:-]{1,120}$/.test(rawReason) ? rawReason : "broker_degraded";

  const updated: Array<{ grant_id: string; env_name: string; sync_state: GrantSyncState; version: number }> = [];
  for (const { row, reportedVersion } of targets) {
    const meta = vaultGetMeta(networkId, row.vault_key);
    if (!meta) continue;
    if (verifyStatus === "ready") {
      // Exact version match + node key capability required before claiming broker_ready.
      if (reportedVersion !== undefined && reportedVersion !== meta.version) continue;
      if (!BROKER_ALLOWED_KEYS_BY_SCOPE[usageScope].includes(row.target_env_name)) continue;
      if (brokerCap.keys !== null && !brokerCap.keys.includes(row.target_env_name)) continue;
      const verifiedVersion = meta.version;
      db.run(
        `INSERT INTO secret_grant_node_states
          (grant_id, node_id, network_id, synced_version, dispatched_version, synced_delivery_mode, last_activation, last_error, boot_id, last_synced_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?4, 'memory_only', 'broker_ready', NULL, ?5, ?6, ?6)
         ON CONFLICT(grant_id, node_id) DO UPDATE SET
           synced_version = ?4,
           dispatched_version = CASE WHEN secret_grant_node_states.dispatched_version < ?4 THEN ?4 ELSE secret_grant_node_states.dispatched_version END,
           synced_delivery_mode = 'memory_only',
           last_activation = 'broker_ready',
           last_error = NULL,
           boot_id = COALESCE(?5, secret_grant_node_states.boot_id),
           last_synced_at = ?6,
           updated_at = ?6`,
        [row.grant_id, nodeId, networkId, verifiedVersion, bootId, now],
      );
      db.run(
        `UPDATE secret_grants
            SET synced_version = ?1,
                dispatched_version = CASE WHEN dispatched_version < ?1 THEN ?1 ELSE dispatched_version END,
                synced_delivery_mode = 'memory_only',
                last_activation = 'broker_ready',
                last_error = NULL,
                boot_id = COALESCE(?2, boot_id),
                last_synced_at = ?3,
                updated_at = ?3
          WHERE grant_id = ?4 AND status = 'active'`,
        [verifiedVersion, bootId, now, row.grant_id],
      );
      recordSecretAudit({
        networkId,
        actorId: nodeId,
        actorKind: "node",
        action: "broker_verify_ack",
        vaultKey: row.vault_key,
        targetType: "node",
        targetId: nodeId,
        targetEnvName: row.target_env_name,
        version: verifiedVersion,
        detail: `scope=${usageScope};status=broker_ready`,
      });
      updated.push({ grant_id: row.grant_id, env_name: row.target_env_name, sync_state: "broker_ready", version: verifiedVersion });
    } else {
      db.run(
        `INSERT INTO secret_grant_node_states
          (grant_id, node_id, network_id, synced_version, dispatched_version, synced_delivery_mode, last_activation, last_error, boot_id, last_synced_at, updated_at)
         VALUES (?1, ?2, ?3, 0, 0, 'memory_only', 'broker_degraded', ?4, ?5, NULL, ?6)
         ON CONFLICT(grant_id, node_id) DO UPDATE SET
           last_activation = 'broker_degraded',
           last_error = ?4,
           boot_id = COALESCE(?5, secret_grant_node_states.boot_id),
           updated_at = ?6`,
        [row.grant_id, nodeId, networkId, safeDegradedReason, bootId, now],
      );
      db.run(
        `UPDATE secret_grants
            SET last_activation = 'broker_degraded',
                last_error = ?1,
                boot_id = COALESCE(?2, boot_id),
                updated_at = ?3
          WHERE grant_id = ?4 AND status = 'active'`,
        [safeDegradedReason, bootId, now, row.grant_id],
      );
      recordSecretAudit({
        networkId,
        actorId: nodeId,
        actorKind: "node",
        action: "broker_verify_ack",
        vaultKey: row.vault_key,
        targetType: "node",
        targetId: nodeId,
        targetEnvName: row.target_env_name,
        version: meta.version,
        detail: `scope=${usageScope};status=broker_degraded;reason=${safeDegradedReason}`,
      });
      updated.push({ grant_id: row.grant_id, env_name: row.target_env_name, sync_state: "broker_degraded", version: meta.version });
    }
  }

  return {
    ok: true as const,
    network_id: networkId,
    node_id: nodeId,
    usage_scope: usageScope,
    updated,
    expired_notices: swept.notices,
  };
}
