// #6940 (parent #6927 / #6925, Track 2 PR4) — Dual-stack (SQLite + PostgreSQL) read-only,
// zero-PII multi-tenant operational metrics aggregator and anomaly rate-signal primitives.
// Leaf module: zero imports from server.ts / auth.ts / plan-*.ts; never exposes usernames,
// owner IDs, raw network IDs, freeze reasons, message bodies, tokens, or credentials.
import { createHash } from "node:crypto";
import type { DbAdapter } from "./db-adapter.js";
import {
  getTierQuotaLimits,
  normalizeTenantTier,
  utcDayKey,
  type TenantQuotaKind,
  type TenantTier,
} from "./tenant-quotas.js";

export type TenantAlertLevel = "none" | "elevated" | "critical";
export type TenantAnomalySignal = "tasks_quota_pressure" | "storage_quota_pressure" | "write_rate_spike";

export interface TenantTopMetric {
  anon_network_id: string;
  tier: TenantTier;
  frozen: boolean;
  tasks_today: number;
  tasks_daily_limit: number;
  tasks_utilization: number;
  storage_bytes: number;
  storage_limit_bytes: number;
  storage_utilization: number;
  writes_per_min: number;
  rate_alert: TenantAlertLevel;
}

export interface TenantAnomalyAlert {
  anon_network_id: string;
  tier: TenantTier;
  level: Exclude<TenantAlertLevel, "none">;
  signal: TenantAnomalySignal;
  observed: number;
  threshold: number;
}

export interface TenantMetricsSnapshot {
  day_utc: string;
  generated_at: string;
  total_networks: number;
  active_networks_today: number;
  tasks_today_total: number;
  storage_bytes_total: number;
  frozen_networks: number;
  tier_distribution: Record<TenantTier, number>;
  quota_hits_in_window: Record<TenantQuotaKind, number>;
  top_networks: TenantTopMetric[];
  anomaly_alerts: TenantAnomalyAlert[];
}

export interface TenantRateMonitorOptions {
  windowMs?: number;
  maxTrackedNetworks?: number;
}

export interface TenantRateMonitor {
  recordWrite(networkId: string, count?: number, nowMs?: number): number;
  recordQuotaHit(kind: TenantQuotaKind): void;
  getWriteRate(networkId: string, nowMs?: number): number;
  getAllActiveRates(nowMs?: number): Map<string, number>;
  getQuotaHits(): Record<TenantQuotaKind, number>;
  reset(): void;
}

export interface CollectTenantMetricsOptions {
  now?: Date;
  topN?: number;
  env?: NodeJS.ProcessEnv;
  anonSalt?: string;
  rateMonitor?: TenantRateMonitor;
  elevatedUtilization?: number;
  criticalUtilization?: number;
  elevatedWritesPerMin?: number;
  criticalWritesPerMin?: number;
}

// Standard SQLite/PG dual-stack queries (zero julianday / json_extract / datetime / rowid).
export const TENANT_METRICS_SQL = {
  countNetworks: "SELECT COUNT(*) AS cnt FROM networks",
  selectNetworkIds: "SELECT network_id FROM networks",
  todayTotals: `SELECT
      COUNT(CASE WHEN tasks_count > 0 OR bytes_uploaded > 0 THEN 1 END) AS active_networks,
      COALESCE(SUM(tasks_count), 0) AS tasks_total
    FROM tenant_usage_daily
    WHERE day_utc = ?1`,
  totalStorageBytes: "SELECT COALESCE(SUM(bytes_uploaded), 0) AS total_bytes FROM tenant_usage_daily",
  countFrozen: "SELECT COUNT(*) AS cnt FROM tenant_controls WHERE frozen = 1",
  selectControls: "SELECT network_id, frozen, tier_override FROM tenant_controls",
  selectActivePlanTiers: "SELECT network_id, tier_id FROM plan_accounts WHERE status = 'active'",
  selectTodayPerNetwork: `SELECT network_id, tasks_count
    FROM tenant_usage_daily
    WHERE day_utc = ?1 AND tasks_count > 0
    ORDER BY tasks_count DESC
    LIMIT ?2`,
  selectStoragePerNetwork: `SELECT network_id, COALESCE(SUM(bytes_uploaded), 0) AS total_bytes
    FROM tenant_usage_daily
    GROUP BY network_id
    ORDER BY total_bytes DESC
    LIMIT ?1`,
} as const;

const DEFAULT_ANON_SALT = "anet-cloud-metrics-v1";
const QUOTA_KINDS: readonly TenantQuotaKind[] = ["networks", "nodes", "tasks_daily", "storage_bytes", "sse_connections"];

export function anonymizeNetworkId(networkId: string, salt = DEFAULT_ANON_SALT): string {
  const digest = createHash("sha256").update(`${salt}:${networkId}`).digest("hex").slice(0, 12);
  return `anon_${digest}`;
}

function emptyQuotaHits(): Record<TenantQuotaKind, number> {
  return { networks: 0, nodes: 0, tasks_daily: 0, storage_bytes: 0, sse_connections: 0 };
}

function roundRatio(used: number, limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.round((Math.max(0, used) / limit) * 10_000) / 10_000;
}

export function createTenantRateMonitor(opts: TenantRateMonitorOptions = {}): TenantRateMonitor {
  const windowMs = Math.max(1_000, Math.floor(opts.windowMs ?? 60_000));
  const maxTracked = Math.max(100, Math.floor(opts.maxTrackedNetworks ?? 50_000));
  const buckets = new Map<string, { windowStart: number; count: number }>();
  const quotaHits = emptyQuotaHits();

  const prune = (nowMs: number) => {
    for (const [k, v] of buckets) {
      if (nowMs - v.windowStart >= windowMs) buckets.delete(k);
    }
  };

  return {
    recordWrite(networkId: string, count = 1, nowMs = Date.now()): number {
      const inc = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
      const prev = buckets.get(networkId);
      if (prev && nowMs - prev.windowStart < windowMs) {
        prev.count += inc;
        return prev.count;
      }
      if (!prev && buckets.size >= maxTracked) {
        prune(nowMs);
        if (buckets.size >= maxTracked) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
      }
      buckets.set(networkId, { windowStart: nowMs, count: inc });
      return inc;
    },
    recordQuotaHit(kind: TenantQuotaKind): void {
      if (QUOTA_KINDS.includes(kind)) quotaHits[kind] += 1;
    },
    getWriteRate(networkId: string, nowMs = Date.now()): number {
      const b = buckets.get(networkId);
      if (!b || nowMs - b.windowStart >= windowMs) return 0;
      return b.count;
    },
    getAllActiveRates(nowMs = Date.now()): Map<string, number> {
      const out = new Map<string, number>();
      for (const [k, v] of buckets) {
        if (nowMs - v.windowStart < windowMs && v.count > 0) out.set(k, v.count);
      }
      return out;
    },
    getQuotaHits(): Record<TenantQuotaKind, number> {
      return { ...quotaHits };
    },
    reset(): void {
      buckets.clear();
      for (const k of QUOTA_KINDS) quotaHits[k] = 0;
    },
  };
}

function safeAll<T>(adapter: DbAdapter, sql: string, ...params: unknown[]): T[] {
  try { return adapter.all<T>(sql, ...params); } catch { return []; }
}

function safeGet<T>(adapter: DbAdapter, sql: string, ...params: unknown[]): T | null {
  try { return adapter.get<T>(sql, ...params); } catch { return null; }
}

export function collectTenantMetrics(adapter: DbAdapter, opts: CollectTenantMetricsOptions = {}): TenantMetricsSnapshot {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const day = utcDayKey(now);
  const env = opts.env ?? process.env;
  const salt = opts.anonSalt ?? env.TENANT_METRICS_ANON_SALT ?? DEFAULT_ANON_SALT;
  const topN = Math.max(1, Math.min(50, Math.floor(opts.topN ?? 10)));
  const elevRatio = opts.elevatedUtilization ?? 0.7;
  const critRatio = opts.criticalUtilization ?? 0.9;
  const elevRpm = opts.elevatedWritesPerMin ?? 45;
  const critRpm = opts.criticalWritesPerMin ?? 90;

  const todayRow = safeGet<{ active_networks: number; tasks_total: number }>(adapter, TENANT_METRICS_SQL.todayTotals, day);
  const storageRow = safeGet<{ total_bytes: number }>(adapter, TENANT_METRICS_SQL.totalStorageBytes);
  const frozenRow = safeGet<{ cnt: number }>(adapter, TENANT_METRICS_SQL.countFrozen);

  const controls = new Map<string, { frozen: boolean; tierOverride: TenantTier | null }>();
  for (const r of safeAll<{ network_id: string; frozen: number | boolean; tier_override: string | null }>(adapter, TENANT_METRICS_SQL.selectControls)) {
    controls.set(r.network_id, { frozen: r.frozen === 1 || r.frozen === true, tierOverride: normalizeTenantTier(r.tier_override) });
  }
  const planTiers = new Map<string, TenantTier>();
  for (const r of safeAll<{ network_id: string; tier_id: string }>(adapter, TENANT_METRICS_SQL.selectActivePlanTiers)) {
    const t = normalizeTenantTier(r.tier_id);
    if (t) planTiers.set(r.network_id, t);
  }
  const tierOf = (netId: string): TenantTier => controls.get(netId)?.tierOverride ?? planTiers.get(netId) ?? "free";

  const knownNetworkIds = new Set<string>(safeAll<{ network_id: string }>(adapter, TENANT_METRICS_SQL.selectNetworkIds).map((r) => r.network_id));
  const totalNetworks = knownNetworkIds.size > 0
    ? Number(safeGet<{ cnt: number }>(adapter, TENANT_METRICS_SQL.countNetworks)?.cnt ?? knownNetworkIds.size)
    : new Set<string>([...controls.keys(), ...planTiers.keys()]).size;

  const tierDist: Record<TenantTier, number> = { free: 0, pro: 0, team: 0 };
  const tierUniverse = knownNetworkIds.size > 0 ? knownNetworkIds : new Set<string>([...controls.keys(), ...planTiers.keys()]);
  for (const netId of tierUniverse) tierDist[tierOf(netId)] += 1;

  const scanLimit = Math.max(topN * 4, 40);
  const tasksByNet = new Map<string, number>();
  for (const r of safeAll<{ network_id: string; tasks_count: number }>(adapter, TENANT_METRICS_SQL.selectTodayPerNetwork, day, scanLimit)) {
    tasksByNet.set(r.network_id, Number(r.tasks_count ?? 0));
  }
  const bytesByNet = new Map<string, number>();
  for (const r of safeAll<{ network_id: string; total_bytes: number }>(adapter, TENANT_METRICS_SQL.selectStoragePerNetwork, scanLimit)) {
    bytesByNet.set(r.network_id, Number(r.total_bytes ?? 0));
  }
  const activeRates = opts.rateMonitor?.getAllActiveRates(nowMs) ?? new Map<string, number>();

  const candidates = new Set<string>([...tasksByNet.keys(), ...bytesByNet.keys(), ...activeRates.keys()]);
  const limitsByTier = {
    free: getTierQuotaLimits("free", env),
    pro: getTierQuotaLimits("pro", env),
    team: getTierQuotaLimits("team", env),
  };

  const alerts: TenantAnomalyAlert[] = [];
  const ranked: TenantTopMetric[] = [];
  for (const netId of candidates) {
    const tier = tierOf(netId);
    const lim = limitsByTier[tier];
    const tasksToday = tasksByNet.get(netId) ?? 0;
    const storageBytes = bytesByNet.get(netId) ?? 0;
    const rpm = activeRates.get(netId) ?? 0;
    const tUtil = roundRatio(tasksToday, lim.tasks_daily_limit);
    const sUtil = roundRatio(storageBytes, lim.storage_limit_bytes);
    const anonId = anonymizeNetworkId(netId, salt);

    let level: TenantAlertLevel = "none";
    const pushAlert = (lvl: Exclude<TenantAlertLevel, "none">, signal: TenantAnomalySignal, observed: number, threshold: number) => {
      if (lvl === "critical" || level === "none") level = lvl;
      alerts.push({ anon_network_id: anonId, tier, level: lvl, signal, observed, threshold });
    };
    if (tUtil >= critRatio) pushAlert("critical", "tasks_quota_pressure", tasksToday, lim.tasks_daily_limit);
    else if (tUtil >= elevRatio) pushAlert("elevated", "tasks_quota_pressure", tasksToday, lim.tasks_daily_limit);
    if (sUtil >= critRatio) pushAlert("critical", "storage_quota_pressure", storageBytes, lim.storage_limit_bytes);
    else if (sUtil >= elevRatio) pushAlert("elevated", "storage_quota_pressure", storageBytes, lim.storage_limit_bytes);
    if (rpm >= critRpm) pushAlert("critical", "write_rate_spike", rpm, critRpm);
    else if (rpm >= elevRpm) pushAlert("elevated", "write_rate_spike", rpm, elevRpm);

    ranked.push({
      anon_network_id: anonId, tier, frozen: controls.get(netId)?.frozen ?? false,
      tasks_today: tasksToday, tasks_daily_limit: lim.tasks_daily_limit, tasks_utilization: tUtil,
      storage_bytes: storageBytes, storage_limit_bytes: lim.storage_limit_bytes, storage_utilization: sUtil,
      writes_per_min: rpm, rate_alert: level,
    });
  }

  ranked.sort((a, b) => (b.writes_per_min - a.writes_per_min) || (b.tasks_today - a.tasks_today) || (b.storage_bytes - a.storage_bytes));
  alerts.sort((a, b) => (a.level === b.level ? b.observed - a.observed : a.level === "critical" ? -1 : 1));

  return {
    day_utc: day,
    generated_at: now.toISOString(),
    total_networks: totalNetworks,
    active_networks_today: Number(todayRow?.active_networks ?? 0),
    tasks_today_total: Number(todayRow?.tasks_total ?? 0),
    storage_bytes_total: Number(storageRow?.total_bytes ?? 0),
    frozen_networks: Number(frozenRow?.cnt ?? 0),
    tier_distribution: tierDist,
    quota_hits_in_window: opts.rateMonitor?.getQuotaHits() ?? emptyQuotaHits(),
    top_networks: ranked.slice(0, topN),
    anomaly_alerts: alerts.slice(0, topN * 2),
  };
}
