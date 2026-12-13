// #6174 — Strict Hub-side double-layer sanitizer for Grok quota/balance snapshots
// reported via `report_status.config_snapshot.grok_quota` and projected on
// `/api/nodes`, `/api/status`, `/api/nodes/:id/config`, `get_all_status`, and `get_session_status`.
//
// Security & honesty invariants (mirroring `codex-quota-sanitize.ts` and
// `agent-node/src/runtime/grok-build-acp/grok-usage-quota.ts`):
//   1. Strict allowlist of fields only — strips unknown keys, raw prose, URLs,
//      emails, JWTs, API keys, and credentials on BOTH ingest and read.
//   2. Missing/unobserved percentages or USD amounts ALWAYS stay `null` — NEVER fabricate `0`.
//   3. Malformed, inconsistent, or empty `"unknown"` payloads return `null`.
//   4. When `grok_login_state === "needs_login"`, `grok_quota` is suppressed to `null`.

export type GrokQuotaSource =
  | "acp_error_402"
  | "acp_billing"
  | "acp_notification"
  | "cli_usage"
  | "turn_ok";

export type GrokQuotaStatus = "ok" | "exhausted" | "unknown";
export type GrokQuotaDetailCode = "http_402_balance_exhausted";
export type GrokBillingCycle = "weekly" | "monthly";

export interface GrokQuotaSnapshot {
  status: GrokQuotaStatus;
  observed_at: string;
  source: GrokQuotaSource;
  billing_cycle: GrokBillingCycle | null;
  balance_exhausted: boolean;
  remaining_pct: number | null;
  used_pct: number | null;
  resets_at: string | null;
  remaining_usd: number | null;
  limit_usd: number | null;
  detail_code: GrokQuotaDetailCode | null;
}

const VALID_SOURCES = new Set<GrokQuotaSource>([
  "acp_error_402",
  "acp_billing",
  "acp_notification",
  "cli_usage",
  "turn_ok",
]);
const VALID_STATUSES = new Set<GrokQuotaStatus>(["ok", "exhausted", "unknown"]);
const VALID_DETAIL_CODES = new Set<GrokQuotaDetailCode>(["http_402_balance_exhausted"]);

const MIN_TS_MS = Date.UTC(2020, 0, 1);
const MAX_TS_MS = Date.UTC(2100, 0, 1);
const MAX_USD = 1_000_000_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function cleanIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < MIN_TS_MS || ms > MAX_TS_MS) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function cleanPct(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 100) return null;
  return Math.round(raw * 10) / 10;
}

function cleanNonNegUsd(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_USD) return null;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

function cleanBillingCycle(raw: unknown): GrokBillingCycle | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "weekly" || norm === "monthly") return norm;
  return null;
}

/**
 * Strictly validate and whitelist-project an untrusted `grok_quota` payload.
 * Returns a freshly constructed `GrokQuotaSnapshot` with ONLY whitelisted keys,
 * or `null` if missing, malformed, inconsistent, or empty.
 */
export function sanitizeGrokQuota(raw: unknown): GrokQuotaSnapshot | null {
  if (!isPlainObject(raw)) return null;

  if (typeof raw.status !== "string" || !VALID_STATUSES.has(raw.status as GrokQuotaStatus)) {
    return null;
  }
  const status = raw.status as GrokQuotaStatus;

  const observedAt = cleanIsoTimestamp(raw.observed_at);
  if (!observedAt) return null;

  if (typeof raw.source !== "string" || !VALID_SOURCES.has(raw.source as GrokQuotaSource)) {
    return null;
  }
  const source = raw.source as GrokQuotaSource;

  if (typeof raw.balance_exhausted !== "boolean") return null;
  const balanceExhausted = raw.balance_exhausted;

  // Enforce status <-> balance_exhausted honesty invariant.
  if (status === "exhausted" && !balanceExhausted) return null;
  if (status === "ok" && balanceExhausted) return null;

  const billingCycle = cleanBillingCycle(raw.billing_cycle);

  const remainingPct = raw.remaining_pct === undefined || raw.remaining_pct === null
    ? null
    : cleanPct(raw.remaining_pct);
  const usedPct = raw.used_pct === undefined || raw.used_pct === null
    ? null
    : cleanPct(raw.used_pct);
  const resetsAt = raw.resets_at === undefined || raw.resets_at === null
    ? null
    : cleanIsoTimestamp(raw.resets_at);
  const remainingUsd = raw.remaining_usd === undefined || raw.remaining_usd === null
    ? null
    : cleanNonNegUsd(raw.remaining_usd);
  const limitUsd = raw.limit_usd === undefined || raw.limit_usd === null
    ? null
    : cleanNonNegUsd(raw.limit_usd);
  const detailCode: GrokQuotaDetailCode | null =
    typeof raw.detail_code === "string" && VALID_DETAIL_CODES.has(raw.detail_code as GrokQuotaDetailCode)
      ? (raw.detail_code as GrokQuotaDetailCode)
      : null;

  const hasAnyMetric =
    remainingPct !== null
    || usedPct !== null
    || resetsAt !== null
    || remainingUsd !== null
    || limitUsd !== null
    || detailCode !== null;

  // Never emit a vacuous `"unknown"` placeholder with no metrics and no exhaustion signal.
  if (status === "unknown" && !balanceExhausted && !hasAnyMetric) return null;

  return {
    status,
    observed_at: observedAt,
    source,
    billing_cycle: billingCycle,
    balance_exhausted: balanceExhausted,
    remaining_pct: remainingPct,
    used_pct: usedPct,
    resets_at: resetsAt,
    remaining_usd: remainingUsd,
    limit_usd: limitUsd,
    detail_code: detailCode,
  };
}

/**
 * Defense-in-depth read projection from a parsed `nodes.config_snapshot` object.
 * Automatically suppresses `grok_quota` to `null` when `grok_login_state === "needs_login"`.
 */
export function sanitizeGrokQuotaForSnapshot(snapshot: unknown): GrokQuotaSnapshot | null {
  if (!isPlainObject(snapshot)) return null;
  if (snapshot.grok_login_state === "needs_login") return null;
  return sanitizeGrokQuota(snapshot.grok_quota);
}

/**
 * Ingest-time sanitizer called by `trustedConfigSnapshotForNode()` AFTER
 * `sanitizeGrokLoginSnapshotInPlace(copy)`.
 */
export function sanitizeGrokQuotaSnapshotInPlace(copy: Record<string, unknown>): void {
  if (!("grok_quota" in copy)) return;
  if (copy.grok_login_state === "needs_login") {
    delete copy.grok_quota;
    return;
  }
  const clean = sanitizeGrokQuota(copy.grok_quota);
  if (clean) copy.grok_quota = clean;
  else delete copy.grok_quota;
}
