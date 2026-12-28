// #6932 (parent #6927 / #6925, Track 2 PR2) — Dual-stack (SQLite + PostgreSQL) multi-tenant
// usage ledger, tiered quota guards, and per-network freeze primitives for cloud.anet.sh.
// Leaf module: zero imports from server.ts / plan-*.ts; default OFF for self-hosted OSS Hubs.
import type { DbAdapter } from "./db-adapter.js";

export const TENANT_QUOTA_TABLE_NAMES = ["tenant_usage_daily", "tenant_controls", "tenant_storage_reservations"] as const;
export type TenantTier = "free" | "pro" | "team";
export type TenantQuotaKind = "networks" | "nodes" | "tasks_daily" | "storage_bytes" | "sse_connections";

export interface TenantQuotaLimits { tier: TenantTier; networks_limit: number; nodes_limit: number; tasks_daily_limit: number; storage_limit_bytes: number; sse_limit: number; }
export interface TenantControlState { network_id: string; frozen: boolean; freeze_reason: string | null; tier_override: TenantTier | null; updated_by: string | null; updated_at: string | null; }
export interface NetworkCloudQuotaSummary {
  tier: TenantTier; frozen: boolean; freeze_reason: string | null;
  nodes_used: number; nodes_limit: number; storage_used_bytes: number; storage_limit_bytes: number;
  tasks_today: number; tasks_daily_limit: number; networks_limit: number; sse_limit: number;
}
export type TenantQuotaCheckResult =
  | { ok: true; tier: TenantTier; limit: number; used: number; enforced: boolean }
  | { ok: false; error: "network_frozen"; reason: string }
  | { ok: false; error: "quota_exceeded"; quota_kind: TenantQuotaKind; limit: number; used: number; tier: TenantTier; upgrade_hint: "anet_plan_pro" };

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const VALID_TIERS = new Set<string>(["free", "pro", "team"]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g;
const TIER_RANK: Record<TenantTier, number> = { free: 0, pro: 1, team: 2 };

const DEFAULT_TIER_LIMITS: Record<TenantTier, Omit<TenantQuotaLimits, "tier">> = {
  free: { networks_limit: 1, nodes_limit: 3, tasks_daily_limit: 500, storage_limit_bytes: 200 * MIB, sse_limit: 10 },
  pro: { networks_limit: 3, nodes_limit: 15, tasks_daily_limit: 5_000, storage_limit_bytes: 5 * GIB, sse_limit: 50 },
  team: { networks_limit: 10, nodes_limit: 50, tasks_daily_limit: 25_000, storage_limit_bytes: 25 * GIB, sse_limit: 200 },
};

export const TENANT_QUOTA_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS tenant_usage_daily (
  network_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  tasks_count INTEGER NOT NULL DEFAULT 0,
  bytes_uploaded INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (network_id, day_utc)
);
CREATE INDEX IF NOT EXISTS idx_tenant_usage_daily_net ON tenant_usage_daily(network_id);

CREATE TABLE IF NOT EXISTS tenant_controls (
  network_id TEXT PRIMARY KEY,
  frozen INTEGER NOT NULL DEFAULT 0,
  freeze_reason TEXT,
  tier_override TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant_storage_reservations (
  file_id TEXT PRIMARY KEY,
  network_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  reserved_bytes INTEGER NOT NULL,
  settled_bytes INTEGER,
  status TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tenant_storage_resv_net_status ON tenant_storage_reservations(network_id, status, expires_at);
`;

export const TENANT_QUOTA_SQL = {
  selectControl:
    "SELECT network_id, frozen, freeze_reason, tier_override, updated_by, updated_at FROM tenant_controls WHERE network_id = ?1 LIMIT 1",
  upsertControl: `INSERT INTO tenant_controls (network_id, frozen, freeze_reason, tier_override, updated_by, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(network_id) DO UPDATE SET
      frozen = excluded.frozen,
      freeze_reason = excluded.freeze_reason,
      tier_override = excluded.tier_override,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at`,
  selectPlanAccountTier:
    "SELECT tier_id, status FROM plan_accounts WHERE network_id = ?1 LIMIT 1",
  selectOwnerPlanTiers:
    "SELECT tier_id, status FROM plan_accounts WHERE owner_user_id = ?1",
  selectOwnerControlOverrides: `SELECT tc.tier_override FROM tenant_controls tc
    JOIN networks n ON n.network_id = tc.network_id
    WHERE n.owner_id = ?1 AND tc.tier_override IS NOT NULL`,
  countOwnedNetworks:
    "SELECT COUNT(*) AS cnt FROM networks WHERE owner_id = ?1",
  countActiveNodes:
    "SELECT COUNT(*) AS cnt FROM nodes WHERE network_id = ?1 AND COALESCE(lifecycle_state, 'active') != 'deleted'",
  selectDailyUsage:
    "SELECT tasks_count, bytes_uploaded FROM tenant_usage_daily WHERE network_id = ?1 AND day_utc = ?2 LIMIT 1",
  sumStorageBytes:
    "SELECT COALESCE(SUM(bytes_uploaded), 0) AS total_bytes FROM tenant_usage_daily WHERE network_id = ?1",
  upsertDailyTasks: `INSERT INTO tenant_usage_daily (network_id, day_utc, tasks_count, bytes_uploaded, updated_at)
    VALUES (?1, ?2, ?3, 0, ?4)
    ON CONFLICT(network_id, day_utc) DO UPDATE SET
      tasks_count = tenant_usage_daily.tasks_count + excluded.tasks_count,
      updated_at = excluded.updated_at`,
  upsertDailyBytes: `INSERT INTO tenant_usage_daily (network_id, day_utc, tasks_count, bytes_uploaded, updated_at)
    VALUES (?1, ?2, 0, ?3, ?4)
    ON CONFLICT(network_id, day_utc) DO UPDATE SET
      bytes_uploaded = tenant_usage_daily.bytes_uploaded + excluded.bytes_uploaded,
      updated_at = excluded.updated_at`,
  refundDailyBytes: `UPDATE tenant_usage_daily
    SET bytes_uploaded = CASE WHEN bytes_uploaded >= ?3 THEN bytes_uploaded - ?3 ELSE 0 END,
        updated_at = ?4
    WHERE network_id = ?1 AND day_utc = ?2`,
  selectStorageReservation:
    "SELECT file_id, network_id, day_utc, reserved_bytes, settled_bytes, status, expires_at FROM tenant_storage_reservations WHERE file_id = ?1 LIMIT 1",
  insertStorageReservation: `INSERT INTO tenant_storage_reservations
    (file_id, network_id, day_utc, reserved_bytes, settled_bytes, status, expires_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  transitionStorageReservation: `UPDATE tenant_storage_reservations
    SET status = ?2, settled_bytes = ?3, updated_at = ?4
    WHERE file_id = ?1 AND status = ?5`,
  selectExpiredReservationsForNet:
    "SELECT file_id, network_id, day_utc, reserved_bytes FROM tenant_storage_reservations WHERE network_id = ?1 AND status = 'reserved' AND expires_at <= ?2",
  selectAllExpiredReservations:
    "SELECT file_id, network_id, day_utc, reserved_bytes FROM tenant_storage_reservations WHERE status = 'reserved' AND expires_at <= ?1",
} as const;

export function ensureTenantQuotaSchema(adapter: DbAdapter): void {
  adapter.exec(TENANT_QUOTA_SCHEMA_DDL);
}

export function isTenantQuotasEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COMMHUB_CLOUD_MODE === "1" || env.COMMHUB_TENANT_QUOTAS_ENABLED === "1";
}

export function utcDayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function envPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function safeNonNegInt(value: unknown, fallback: number, min = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

export function normalizeTenantTier(raw: unknown): TenantTier | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return VALID_TIERS.has(v) ? (v as TenantTier) : null;
}

export function getTierQuotaLimits(tier: TenantTier, env: NodeJS.ProcessEnv = process.env): TenantQuotaLimits {
  const base = DEFAULT_TIER_LIMITS[tier];
  const prefix = `COMMHUB_QUOTA_${tier.toUpperCase()}`;
  return {
    tier,
    networks_limit: envPositiveInt(env, `${prefix}_NETWORKS`, base.networks_limit),
    nodes_limit: envPositiveInt(env, `${prefix}_NODES`, base.nodes_limit),
    tasks_daily_limit: envPositiveInt(env, `${prefix}_TASKS_DAILY`, base.tasks_daily_limit),
    storage_limit_bytes: envPositiveInt(env, `${prefix}_STORAGE_BYTES`, base.storage_limit_bytes),
    sse_limit: envPositiveInt(env, `${prefix}_SSE`, base.sse_limit),
  };
}

export function getTenantControl(adapter: DbAdapter, networkId: string): TenantControlState {
  const row = adapter.get<{ network_id: string; frozen: number | boolean; freeze_reason: string | null; tier_override: string | null; updated_by: string | null; updated_at: string | null }>(TENANT_QUOTA_SQL.selectControl, networkId);
  if (!row) return { network_id: networkId, frozen: false, freeze_reason: null, tier_override: null, updated_by: null, updated_at: null };
  return {
    network_id: row.network_id,
    frozen: row.frozen === 1 || row.frozen === true,
    freeze_reason: row.freeze_reason ?? null,
    tier_override: normalizeTenantTier(row.tier_override),
    updated_by: row.updated_by ?? null,
    updated_at: row.updated_at ?? null,
  };
}

export function setTenantControl(
  adapter: DbAdapter,
  input: { networkId: string; frozen?: boolean; freezeReason?: string | null; tierOverride?: TenantTier | null; updatedBy: string; nowIso?: string },
): TenantControlState {
  const existing = getTenantControl(adapter, input.networkId);
  const frozen = input.frozen !== undefined ? input.frozen : existing.frozen;
  let freezeReason = input.freezeReason !== undefined ? input.freezeReason : existing.freeze_reason;
  if (typeof freezeReason === "string") freezeReason = freezeReason.replace(CONTROL_CHAR_RE, " ").trim().slice(0, 500) || null;
  if (!frozen && input.freezeReason === undefined) freezeReason = null;
  const tierOverride = input.tierOverride !== undefined
    ? (input.tierOverride === null ? null : normalizeTenantTier(input.tierOverride))
    : existing.tier_override;
  adapter.run(TENANT_QUOTA_SQL.upsertControl, [
    input.networkId, frozen ? 1 : 0, freezeReason, tierOverride, input.updatedBy, input.nowIso ?? new Date().toISOString(),
  ]);
  return getTenantControl(adapter, input.networkId);
}

function mapPlanTierId(tierId: unknown, status: unknown): TenantTier {
  if (status !== "active") return "free";
  const norm = normalizeTenantTier(tierId);
  return norm ?? "free";
}

export function resolveNetworkTier(adapter: DbAdapter, networkId: string): TenantTier {
  const ctrl = getTenantControl(adapter, networkId);
  if (ctrl.tier_override) return ctrl.tier_override;
  try {
    const row = adapter.get<{ tier_id: string; status: string }>(TENANT_QUOTA_SQL.selectPlanAccountTier, networkId);
    if (row) return mapPlanTierId(row.tier_id, row.status);
  } catch {
    // Graceful fallback when plan_accounts table is absent in minimal/legacy schemas.
  }
  return "free";
}

export function resolveUserHighestTier(adapter: DbAdapter, userId: string): TenantTier {
  let best: TenantTier = "free";
  const pick = (t: TenantTier) => { if (TIER_RANK[t] > TIER_RANK[best]) best = t; };
  try {
    for (const row of adapter.all<{ tier_override: string | null }>(TENANT_QUOTA_SQL.selectOwnerControlOverrides, userId)) {
      const ov = normalizeTenantTier(row.tier_override);
      if (ov) pick(ov);
    }
  } catch { /* ignore missing networks table in minimal unit schemas */ }
  try {
    for (const row of adapter.all<{ tier_id: string; status: string }>(TENANT_QUOTA_SQL.selectOwnerPlanTiers, userId)) {
      pick(mapPlanTierId(row.tier_id, row.status));
    }
  } catch { /* graceful fallback when plan_accounts table absent */ }
  return best;
}

function exceeded(quota_kind: TenantQuotaKind, limit: number, used: number, tier: TenantTier): TenantQuotaCheckResult {
  return { ok: false, error: "quota_exceeded", quota_kind, limit, used, tier, upgrade_hint: "anet_plan_pro" };
}

export function publicQuotaErrorBody(
  res: Extract<TenantQuotaCheckResult, { ok: false }>,
): Record<string, unknown> {
  if (res.error === "network_frozen") return { ok: false, error: "network_frozen" };
  return {
    ok: false,
    error: "quota_exceeded",
    quota: res.quota_kind,
    quota_kind: res.quota_kind,
    limit: res.limit,
    used: res.used,
    tier: res.tier,
    upgrade_hint: res.upgrade_hint,
  };
}

export function quotaHttpStatus(res: Extract<TenantQuotaCheckResult, { ok: false }>): 403 | 429 {
  return res.error === "quota_exceeded" && res.quota_kind === "sse_connections" ? 429 : 403;
}

export function checkNetworkNotFrozen(
  adapter: DbAdapter,
  networkId: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true } | { ok: false; error: "network_frozen"; reason: string } {
  if (!isTenantQuotasEnabled(env)) return { ok: true };
  const ctrl = getTenantControl(adapter, networkId);
  if (!ctrl.frozen) return { ok: true };
  return { ok: false, error: "network_frozen", reason: ctrl.freeze_reason ?? "network suspended by administrator" };
}

export function checkNetworkCreationQuota(
  adapter: DbAdapter,
  input: { userId: string; env?: NodeJS.ProcessEnv },
): TenantQuotaCheckResult {
  const env = input.env ?? process.env;
  if (!isTenantQuotasEnabled(env)) {
    return { ok: true, tier: "free", limit: getTierQuotaLimits("free", env).networks_limit, used: 0, enforced: false };
  }
  const tier = resolveUserHighestTier(adapter, input.userId);
  const limits = getTierQuotaLimits(tier, env);
  const used = Number(adapter.get<{ cnt: number }>(TENANT_QUOTA_SQL.countOwnedNetworks, input.userId)?.cnt ?? 0);
  if (used + 1 > limits.networks_limit) return exceeded("networks", limits.networks_limit, used, tier);
  return { ok: true, tier, limit: limits.networks_limit, used, enforced: true };
}

export function checkNodeQuota(
  adapter: DbAdapter,
  input: { networkId: string; env?: NodeJS.ProcessEnv },
): TenantQuotaCheckResult {
  const env = input.env ?? process.env;
  if (!isTenantQuotasEnabled(env)) {
    return { ok: true, tier: "free", limit: getTierQuotaLimits("free", env).nodes_limit, used: 0, enforced: false };
  }
  const freeze = checkNetworkNotFrozen(adapter, input.networkId, env);
  if (!freeze.ok) return freeze;
  const tier = resolveNetworkTier(adapter, input.networkId);
  const limits = getTierQuotaLimits(tier, env);
  const used = Number(adapter.get<{ cnt: number }>(TENANT_QUOTA_SQL.countActiveNodes, input.networkId)?.cnt ?? 0);
  if (used + 1 > limits.nodes_limit) return exceeded("nodes", limits.nodes_limit, used, tier);
  return { ok: true, tier, limit: limits.nodes_limit, used, enforced: true };
}

export function checkSseConnectionQuota(
  adapter: DbAdapter,
  input: { networkId: string; activeConnections: number; env?: NodeJS.ProcessEnv },
): TenantQuotaCheckResult {
  const env = input.env ?? process.env;
  const used = safeNonNegInt(input.activeConnections, 0, 0);
  if (!isTenantQuotasEnabled(env)) {
    return { ok: true, tier: "free", limit: getTierQuotaLimits("free", env).sse_limit, used, enforced: false };
  }
  const freeze = checkNetworkNotFrozen(adapter, input.networkId, env);
  if (!freeze.ok) return freeze;
  const tier = resolveNetworkTier(adapter, input.networkId);
  const limits = getTierQuotaLimits(tier, env);
  if (used + 1 > limits.sse_limit) return exceeded("sse_connections", limits.sse_limit, used, tier);
  return { ok: true, tier, limit: limits.sse_limit, used, enforced: true };
}

export function consumeDailyTaskQuotaInTx(
  adapter: DbAdapter,
  input: { networkId: string; increment?: number; now?: Date; env?: NodeJS.ProcessEnv },
): TenantQuotaCheckResult {
  const env = input.env ?? process.env;
  const inc = safeNonNegInt(input.increment, 1, 1);
  if (!isTenantQuotasEnabled(env)) {
    return { ok: true, tier: "free", limit: getTierQuotaLimits("free", env).tasks_daily_limit, used: 0, enforced: false };
  }
  const now = input.now ?? new Date();
  const day = utcDayKey(now);
  const nowIso = now.toISOString();
  const freeze = checkNetworkNotFrozen(adapter, input.networkId, env);
  if (!freeze.ok) return freeze;
  const tier = resolveNetworkTier(adapter, input.networkId);
  const limits = getTierQuotaLimits(tier, env);
  const row = adapter.get<{ tasks_count: number }>(TENANT_QUOTA_SQL.selectDailyUsage, input.networkId, day);
  const used = Number(row?.tasks_count ?? 0);
  if (used + inc > limits.tasks_daily_limit) return exceeded("tasks_daily", limits.tasks_daily_limit, used, tier);
  adapter.run(TENANT_QUOTA_SQL.upsertDailyTasks, [input.networkId, day, inc, nowIso]);
  return { ok: true as const, tier, limit: limits.tasks_daily_limit, used: used + inc, enforced: true };
}

export function checkAndConsumeDailyTaskQuota(
  adapter: DbAdapter,
  input: { networkId: string; increment?: number; now?: Date; env?: NodeJS.ProcessEnv },
): TenantQuotaCheckResult {
  const env = input.env ?? process.env;
  if (!isTenantQuotasEnabled(env)) {
    return { ok: true, tier: "free", limit: getTierQuotaLimits("free", env).tasks_daily_limit, used: 0, enforced: false };
  }
  return adapter.transaction(() => consumeDailyTaskQuotaInTx(adapter, input));
}

function releaseExpiredReservationsInTx(adapter: DbAdapter, networkId: string | null, nowIso: string): number {
  const rows = networkId
    ? adapter.all<{ file_id: string; network_id: string; day_utc: string; reserved_bytes: number }>(TENANT_QUOTA_SQL.selectExpiredReservationsForNet, networkId, nowIso)
    : adapter.all<{ file_id: string; network_id: string; day_utc: string; reserved_bytes: number }>(TENANT_QUOTA_SQL.selectAllExpiredReservations, nowIso);
  let released = 0;
  for (const r of rows) {
    const upd = adapter.run(TENANT_QUOTA_SQL.transitionStorageReservation, [r.file_id, "expired", null, nowIso, "reserved"]);
    if (upd.changes > 0) {
      const b = safeNonNegInt(Number(r.reserved_bytes), 0, 0);
      if (b > 0) adapter.run(TENANT_QUOTA_SQL.refundDailyBytes, [r.network_id, r.day_utc, b, nowIso]);
      released += 1;
    }
  }
  return released;
}

export function releaseExpiredStorageReservations(
  adapter: DbAdapter,
  opts: { networkId?: string; now?: Date } = {},
): number {
  const nowIso = (opts.now ?? new Date()).toISOString();
  return adapter.transaction(() => releaseExpiredReservationsInTx(adapter, opts.networkId ?? null, nowIso));
}

export function refundStorageQuota(
  adapter: DbAdapter,
  input: { networkId: string; bytes: number; dayUtc?: string; now?: Date },
): void {
  const bytes = safeNonNegInt(input.bytes, 0, 0);
  if (bytes <= 0) return;
  const now = input.now ?? new Date();
  const day = input.dayUtc || utcDayKey(now);
  adapter.run(TENANT_QUOTA_SQL.refundDailyBytes, [input.networkId, day, bytes, now.toISOString()]);
}

export function checkStorageQuotaPreview(
  adapter: DbAdapter,
  input: { networkId: string; bytes: number; now?: Date; env?: NodeJS.ProcessEnv },
): TenantQuotaCheckResult {
  const env = input.env ?? process.env;
  const bytes = safeNonNegInt(input.bytes, 0, 0);
  if (!isTenantQuotasEnabled(env)) {
    return { ok: true, tier: "free", limit: getTierQuotaLimits("free", env).storage_limit_bytes, used: 0, enforced: false };
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  return adapter.transaction(() => {
    releaseExpiredReservationsInTx(adapter, input.networkId, nowIso);
    const freeze = checkNetworkNotFrozen(adapter, input.networkId, env);
    if (!freeze.ok) return freeze;
    const tier = resolveNetworkTier(adapter, input.networkId);
    const limits = getTierQuotaLimits(tier, env);
    const row = adapter.get<{ total_bytes: number }>(TENANT_QUOTA_SQL.sumStorageBytes, input.networkId);
    const used = Number(row?.total_bytes ?? 0);
    if (used + bytes > limits.storage_limit_bytes) return exceeded("storage_bytes", limits.storage_limit_bytes, used, tier);
    return { ok: true as const, tier, limit: limits.storage_limit_bytes, used, enforced: true };
  });
}

export function checkAndConsumeStorageQuota(
  adapter: DbAdapter,
  input: { networkId: string; bytes: number; now?: Date; env?: NodeJS.ProcessEnv },
): TenantQuotaCheckResult {
  const env = input.env ?? process.env;
  const bytes = safeNonNegInt(input.bytes, 0, 0);
  if (!isTenantQuotasEnabled(env)) {
    return { ok: true, tier: "free", limit: getTierQuotaLimits("free", env).storage_limit_bytes, used: 0, enforced: false };
  }
  const now = input.now ?? new Date();
  const day = utcDayKey(now);
  const nowIso = now.toISOString();
  return adapter.transaction(() => {
    releaseExpiredReservationsInTx(adapter, input.networkId, nowIso);
    const freeze = checkNetworkNotFrozen(adapter, input.networkId, env);
    if (!freeze.ok) return freeze;
    const tier = resolveNetworkTier(adapter, input.networkId);
    const limits = getTierQuotaLimits(tier, env);
    const row = adapter.get<{ total_bytes: number }>(TENANT_QUOTA_SQL.sumStorageBytes, input.networkId);
    const used = Number(row?.total_bytes ?? 0);
    if (used + bytes > limits.storage_limit_bytes) return exceeded("storage_bytes", limits.storage_limit_bytes, used, tier);
    if (bytes > 0) adapter.run(TENANT_QUOTA_SQL.upsertDailyBytes, [input.networkId, day, bytes, nowIso]);
    return { ok: true as const, tier, limit: limits.storage_limit_bytes, used: used + bytes, enforced: true };
  });
}

export function reserveStorageQuota(
  adapter: DbAdapter,
  input: { fileId: string; networkId: string; bytes: number; ttlMs?: number; now?: Date; env?: NodeJS.ProcessEnv },
): TenantQuotaCheckResult {
  const env = input.env ?? process.env;
  const bytes = safeNonNegInt(input.bytes, 0, 0);
  if (!isTenantQuotasEnabled(env)) {
    return { ok: true, tier: "free", limit: getTierQuotaLimits("free", env).storage_limit_bytes, used: 0, enforced: false };
  }
  const now = input.now ?? new Date();
  const day = utcDayKey(now);
  const nowIso = now.toISOString();
  const ttlMs = safeNonNegInt(input.ttlMs, 15 * 60_000, 1_000);
  const expiresIso = new Date(now.getTime() + ttlMs).toISOString();
  return adapter.transaction(() => {
    releaseExpiredReservationsInTx(adapter, input.networkId, nowIso);
    const freeze = checkNetworkNotFrozen(adapter, input.networkId, env);
    if (!freeze.ok) return freeze;
    const tier = resolveNetworkTier(adapter, input.networkId);
    const limits = getTierQuotaLimits(tier, env);
    const existing = adapter.get<{ reserved_bytes: number; status: string }>(TENANT_QUOTA_SQL.selectStorageReservation, input.fileId);
    const used = Number(adapter.get<{ total_bytes: number }>(TENANT_QUOTA_SQL.sumStorageBytes, input.networkId)?.total_bytes ?? 0);
    if (existing) return { ok: true as const, tier, limit: limits.storage_limit_bytes, used, enforced: true };
    if (used + bytes > limits.storage_limit_bytes) return exceeded("storage_bytes", limits.storage_limit_bytes, used, tier);
    if (bytes > 0) adapter.run(TENANT_QUOTA_SQL.upsertDailyBytes, [input.networkId, day, bytes, nowIso]);
    adapter.run(TENANT_QUOTA_SQL.insertStorageReservation, [input.fileId, input.networkId, day, bytes, null, "reserved", expiresIso, nowIso]);
    return { ok: true as const, tier, limit: limits.storage_limit_bytes, used: used + bytes, enforced: true };
  });
}

export function releaseStorageReservation(
  adapter: DbAdapter,
  input: { fileId: string; status?: "cancelled" | "expired"; now?: Date },
): boolean {
  const nowIso = (input.now ?? new Date()).toISOString();
  const nextStatus = input.status ?? "cancelled";
  return adapter.transaction(() => {
    const row = adapter.get<{ network_id: string; day_utc: string; reserved_bytes: number; status: string }>(
      TENANT_QUOTA_SQL.selectStorageReservation, input.fileId,
    );
    if (!row || row.status !== "reserved") return false;
    const upd = adapter.run(TENANT_QUOTA_SQL.transitionStorageReservation, [input.fileId, nextStatus, null, nowIso, "reserved"]);
    if (upd.changes <= 0) return false;
    const b = safeNonNegInt(Number(row.reserved_bytes), 0, 0);
    if (b > 0) adapter.run(TENANT_QUOTA_SQL.refundDailyBytes, [row.network_id, row.day_utc, b, nowIso]);
    return true;
  });
}

export function settleStorageReservation(
  adapter: DbAdapter,
  input: { fileId: string; networkId: string; actualBytes: number; now?: Date; env?: NodeJS.ProcessEnv },
): TenantQuotaCheckResult & { idempotent?: boolean } {
  const env = input.env ?? process.env;
  const actualBytes = safeNonNegInt(input.actualBytes, 0, 0);
  if (!isTenantQuotasEnabled(env)) {
    return { ok: true, tier: "free", limit: getTierQuotaLimits("free", env).storage_limit_bytes, used: 0, enforced: false };
  }
  const now = input.now ?? new Date();
  const day = utcDayKey(now);
  const nowIso = now.toISOString();
  return adapter.transaction(() => {
    const row = adapter.get<{ network_id: string; day_utc: string; reserved_bytes: number; status: string }>(
      TENANT_QUOTA_SQL.selectStorageReservation, input.fileId,
    );
    const tier = resolveNetworkTier(adapter, input.networkId);
    const limits = getTierQuotaLimits(tier, env);
    if (row?.status === "settled") {
      const used = Number(adapter.get<{ total_bytes: number }>(TENANT_QUOTA_SQL.sumStorageBytes, input.networkId)?.total_bytes ?? 0);
      return { ok: true as const, tier, limit: limits.storage_limit_bytes, used, enforced: true, idempotent: true };
    }
    const freeze = checkNetworkNotFrozen(adapter, input.networkId, env);
    if (!freeze.ok) return freeze;
    const used = Number(adapter.get<{ total_bytes: number }>(TENANT_QUOTA_SQL.sumStorageBytes, input.networkId)?.total_bytes ?? 0);
    if (row?.status === "reserved") {
      const reserved = safeNonNegInt(Number(row.reserved_bytes), 0, 0);
      const delta = actualBytes - reserved;
      if (delta > 0 && used + delta > limits.storage_limit_bytes) {
        return exceeded("storage_bytes", limits.storage_limit_bytes, used, tier);
      }
      const upd = adapter.run(TENANT_QUOTA_SQL.transitionStorageReservation, [input.fileId, "settled", actualBytes, nowIso, "reserved"]);
      if (upd.changes <= 0) return { ok: true as const, tier, limit: limits.storage_limit_bytes, used, enforced: true, idempotent: true };
      if (delta > 0) adapter.run(TENANT_QUOTA_SQL.upsertDailyBytes, [input.networkId, row.day_utc, delta, nowIso]);
      else if (delta < 0) adapter.run(TENANT_QUOTA_SQL.refundDailyBytes, [input.networkId, row.day_utc, -delta, nowIso]);
      return { ok: true as const, tier, limit: limits.storage_limit_bytes, used: Math.max(0, used + delta), enforced: true };
    }
    // No active reservation (legacy pending or previously expired/cancelled): charge full actualBytes & mark settled idempotently.
    if (used + actualBytes > limits.storage_limit_bytes) return exceeded("storage_bytes", limits.storage_limit_bytes, used, tier);
    if (row) {
      const upd = adapter.run(TENANT_QUOTA_SQL.transitionStorageReservation, [input.fileId, "settled", actualBytes, nowIso, row.status]);
      if (upd.changes <= 0) return { ok: true as const, tier, limit: limits.storage_limit_bytes, used, enforced: true, idempotent: true };
    } else {
      adapter.run(TENANT_QUOTA_SQL.insertStorageReservation, [input.fileId, input.networkId, day, actualBytes, actualBytes, "settled", nowIso, nowIso]);
    }
    if (actualBytes > 0) adapter.run(TENANT_QUOTA_SQL.upsertDailyBytes, [input.networkId, day, actualBytes, nowIso]);
    return { ok: true as const, tier, limit: limits.storage_limit_bytes, used: used + actualBytes, enforced: true };
  });
}

export function getNetworkCloudQuotaSummary(
  adapter: DbAdapter,
  networkId: string,
  opts?: { now?: Date; env?: NodeJS.ProcessEnv },
): NetworkCloudQuotaSummary {
  const env = opts?.env ?? process.env;
  const day = utcDayKey(opts?.now ?? new Date());
  const ctrl = getTenantControl(adapter, networkId);
  const tier = resolveNetworkTier(adapter, networkId);
  const limits = getTierQuotaLimits(tier, env);
  let nodesUsed = 0;
  try {
    nodesUsed = Number(adapter.get<{ cnt: number }>(TENANT_QUOTA_SQL.countActiveNodes, networkId)?.cnt ?? 0);
  } catch { /* minimal schema without nodes table */ }
  const daily = adapter.get<{ tasks_count: number }>(TENANT_QUOTA_SQL.selectDailyUsage, networkId, day);
  const storage = adapter.get<{ total_bytes: number }>(TENANT_QUOTA_SQL.sumStorageBytes, networkId);
  return {
    tier,
    frozen: ctrl.frozen,
    freeze_reason: ctrl.freeze_reason,
    nodes_used: nodesUsed,
    nodes_limit: limits.nodes_limit,
    storage_used_bytes: Number(storage?.total_bytes ?? 0),
    storage_limit_bytes: limits.storage_limit_bytes,
    tasks_today: Number(daily?.tasks_count ?? 0),
    tasks_daily_limit: limits.tasks_daily_limit,
    networks_limit: limits.networks_limit,
    sse_limit: limits.sse_limit,
  };
}
