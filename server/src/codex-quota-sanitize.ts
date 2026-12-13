// #5937 / #6162 — Strict whitelist sanitizer for Codex 5-hour & weekly quota snapshots
// reported via `report_status.config_snapshot.codex_quota` and projected on
// Hub REST (`/api/nodes`, `/api/status`, `/api/nodes/:id/config`) and
// MCP (`get_all_status`, `get_session_status`).
//
// Zero DB DDL migration: stored inside `nodes.config_snapshot` JSON and strictly
// sanitized both on ingest (`trustedConfigSnapshotForNode`) and on read projection so
// malformed, oversized, secret-like, or untrusted fields (`accountId`, `rateLimitUpsell`,
// tokens, emails, etc.) are silently dropped or rejected to `null`.
//
// Whole-window discard rule: if ANY present field inside `primary` or `secondary` is
// malformed, that entire window is discarded to `null` (never fabricates `0%`).
// Summary projections (`five_hour_*`, `weekly_*`) and `remaining_pct` are ALWAYS
// authoritatively derived from validated windows.

export type CodexQuotaSource =
  | "app_server_read"
  | "app_server_updated"
  | "rollout_token_count";

export interface CodexQuotaWindow {
  /** Consumed percentage in [0, 100], preserving up to 1 decimal place. */
  used_pct: number;
  /** Remaining percentage in [0, 100] (`100 - used_pct`), authoritatively recomputed. */
  remaining_pct: number;
  /** Positive rolling window length in minutes (e.g. 300 = 5h, 10080 = 7d), or null. */
  window_minutes: number | null;
  /** Canonical ISO-8601 UTC reset timestamp, or null when absent. */
  resets_at: string | null;
}

export interface CodexQuotaCredits {
  has_credits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface CodexQuotaSnapshot {
  status: "ok";
  /** Canonical ISO-8601 UTC observation timestamp. */
  observed_at: string;
  source: CodexQuotaSource;
  limit_id: string | null;
  limit_name: string | null;
  plan_type: string | null;
  /** Primary rolling window (typically 5h / 300 min), null if absent or malformed. */
  primary: CodexQuotaWindow | null;
  /** Secondary rolling window (typically 7d / 10080 min), null if absent or malformed. */
  secondary: CodexQuotaWindow | null;
  credits: CodexQuotaCredits | null;
  ordinary_usage_allowed: boolean | null;
  rate_limit_reached_type: string | null;
  /** AGY-aligned top-level summary projections, authoritatively derived from windows. */
  five_hour_remaining_pct: number | null;
  five_hour_used_pct: number | null;
  five_hour_reset_at: string | null;
  weekly_remaining_pct: number | null;
  weekly_used_pct: number | null;
  weekly_reset_at: string | null;
}

// Valid UTC timestamp range: 2000-01-01T00:00:00Z .. 2100-01-01T00:00:00Z.
const MIN_ISO_EPOCH_MS = 946_684_800_000;
const MAX_ISO_EPOCH_MS = 4_102_444_800_000;
const MAX_WINDOW_MINUTES = 525_600; // 1 year
const FIVE_HOUR_MIN_MINS = 240;
const FIVE_HOUR_MAX_MINS = 360;
const WEEKLY_MIN_MINS = 9_600;
const WEEKLY_MAX_MINS = 10_560;
const MAX_LABEL_LEN = 80;
const MAX_BALANCE_LEN = 32;
const MAX_ISO_LEN = 64;

const VALID_SOURCES = new Set<CodexQuotaSource>([
  "app_server_read",
  "app_server_updated",
  "rollout_token_count",
]);

const HAS_ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const PLAN_TYPE_RE = /^[a-z0-9_]{1,48}$/;
const REACHED_TYPE_RE = /^[a-z0-9_]{1,64}$/;
// Strict ISO-8601 date-time with explicit UTC/offset suffix (rejects loose Date.parse strings).
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const LIKELY_SECRET_RE =
  /(?:^eyJ[A-Za-z0-9_-]*\.|^sk-[A-Za-z0-9_-]{8,}|^rt_|^sess-|^oa_|^oat_|^org-|^proj_|^ya29\.|^1\/\/|^gh[pousr]_|^github_pat_|^AIza[0-9A-Za-z_-]|^xox[baprs]-|^AKIA[0-9A-Z]{16}|^npm_|^Bearer\b|^Basic\b|:\/\/|(?:access_token|refresh_token|id_token|api_key|secret|password)=)/i;
const EMAIL_LIKE_RE = /\S+@\S+\.\S+/;
const LONG_OPAQUE_TOKEN_RE = /^[A-Za-z0-9+/=_-]{32,}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function roundTenth(n: number): number {
  return Math.round(n * 10) / 10;
}

function cleanSafeLabel(raw: unknown, maxLen: number, rejectLongOpaque = false): string | null {
  if (typeof raw !== "string") return null;
  if (HAS_ASCII_CONTROL_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  if (LIKELY_SECRET_RE.test(trimmed) || EMAIL_LIKE_RE.test(trimmed)) return null;
  if (rejectLongOpaque && LONG_OPAQUE_TOKEN_RE.test(trimmed)) return null;
  return trimmed;
}

function cleanPlanType(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (!norm || !PLAN_TYPE_RE.test(norm)) return null;
  return norm;
}

function cleanReachedType(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (!norm || !REACHED_TYPE_RE.test(norm)) return null;
  return norm;
}

function cleanIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ISO_LEN || !ISO_DATETIME_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < MIN_ISO_EPOCH_MS || ms > MAX_ISO_EPOCH_MS) {
    return null;
  }
  return new Date(ms).toISOString();
}

function sanitizeWindow(raw: unknown): CodexQuotaWindow | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) return null;

  if (typeof raw.used_pct !== "number" || !Number.isFinite(raw.used_pct) || raw.used_pct < 0 || raw.used_pct > 100) {
    return null;
  }

  // If `remaining_pct` is present with a non-number / out-of-range garbage value, discard the
  // entire window. Otherwise always recompute authoritatively from `used_pct` below.
  if (raw.remaining_pct !== undefined) {
    if (
      typeof raw.remaining_pct !== "number"
      || !Number.isFinite(raw.remaining_pct)
      || raw.remaining_pct < 0
      || raw.remaining_pct > 100
    ) {
      return null;
    }
  }

  let windowMinutes: number | null = null;
  if (raw.window_minutes !== null && raw.window_minutes !== undefined) {
    if (
      typeof raw.window_minutes !== "number"
      || !Number.isFinite(raw.window_minutes)
      || !Number.isInteger(raw.window_minutes)
      || raw.window_minutes <= 0
      || raw.window_minutes > MAX_WINDOW_MINUTES
    ) {
      return null;
    }
    windowMinutes = raw.window_minutes;
  }

  let resetsAt: string | null = null;
  if (raw.resets_at !== null && raw.resets_at !== undefined) {
    const iso = cleanIsoTimestamp(raw.resets_at);
    if (!iso) return null;
    resetsAt = iso;
  }

  const usedPct = roundTenth(raw.used_pct);
  const remainingPct = Math.max(0, Math.min(100, roundTenth(100 - usedPct)));

  return {
    used_pct: usedPct,
    remaining_pct: remainingPct,
    window_minutes: windowMinutes,
    resets_at: resetsAt,
  };
}

function sanitizeCredits(raw: unknown): CodexQuotaCredits | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) return null;
  if (typeof raw.has_credits !== "boolean") return null;
  if (typeof raw.unlimited !== "boolean") return null;

  let balance: string | null = null;
  if (raw.balance !== null && raw.balance !== undefined) {
    if (typeof raw.balance !== "string") return null;
    const cleaned = cleanSafeLabel(raw.balance, MAX_BALANCE_LEN, true);
    if (!cleaned) return null;
    balance = cleaned;
  }

  return {
    has_credits: raw.has_credits,
    unlimited: raw.unlimited,
    balance,
  };
}

function isFiveHourWindow(win: CodexQuotaWindow | null): boolean {
  return !!win
    && win.window_minutes !== null
    && win.window_minutes >= FIVE_HOUR_MIN_MINS
    && win.window_minutes <= FIVE_HOUR_MAX_MINS;
}

function isWeeklyWindow(win: CodexQuotaWindow | null): boolean {
  return !!win
    && win.window_minutes !== null
    && win.window_minutes >= WEEKLY_MIN_MINS
    && win.window_minutes <= WEEKLY_MAX_MINS;
}

function projectWindowSummaries(
  primary: CodexQuotaWindow | null,
  secondary: CodexQuotaWindow | null,
): Pick<
  CodexQuotaSnapshot,
  | "five_hour_remaining_pct"
  | "five_hour_used_pct"
  | "five_hour_reset_at"
  | "weekly_remaining_pct"
  | "weekly_used_pct"
  | "weekly_reset_at"
> {
  let fiveHour: CodexQuotaWindow | null = null;
  let weekly: CodexQuotaWindow | null = null;

  for (const w of [primary, secondary]) {
    if (!w) continue;
    if (!fiveHour && isFiveHourWindow(w)) fiveHour = w;
    else if (!weekly && isWeeklyWindow(w)) weekly = w;
  }

  if (!fiveHour && primary && primary.window_minutes === null) fiveHour = primary;
  if (!weekly && secondary && secondary.window_minutes === null) weekly = secondary;

  return {
    five_hour_remaining_pct: fiveHour ? fiveHour.remaining_pct : null,
    five_hour_used_pct: fiveHour ? fiveHour.used_pct : null,
    five_hour_reset_at: fiveHour ? fiveHour.resets_at : null,
    weekly_remaining_pct: weekly ? weekly.remaining_pct : null,
    weekly_used_pct: weekly ? weekly.used_pct : null,
    weekly_reset_at: weekly ? weekly.resets_at : null,
  };
}

/**
 * Strictly validate and whitelist-project an untrusted `codex_quota` payload.
 * Returns a freshly constructed `CodexQuotaSnapshot` containing ONLY whitelisted
 * keys, or `null` if the payload is missing, malformed, or has no usable quota data.
 */
export function sanitizeCodexQuota(raw: unknown): CodexQuotaSnapshot | null {
  if (!isPlainObject(raw)) return null;
  if (raw.status !== "ok") return null;

  const observedAt = cleanIsoTimestamp(raw.observed_at);
  if (!observedAt) return null;

  if (typeof raw.source !== "string" || !VALID_SOURCES.has(raw.source as CodexQuotaSource)) {
    return null;
  }
  const source = raw.source as CodexQuotaSource;

  const primary = sanitizeWindow(raw.primary);
  const secondary = sanitizeWindow(raw.secondary);
  const credits = sanitizeCredits(raw.credits);

  // Never emit empty or fabricated zero quota if no valid window or credits survived.
  if (!primary && !secondary && !credits) return null;

  return {
    status: "ok",
    observed_at: observedAt,
    source,
    limit_id: cleanSafeLabel(raw.limit_id, MAX_LABEL_LEN),
    limit_name: cleanSafeLabel(raw.limit_name, MAX_LABEL_LEN),
    plan_type: cleanPlanType(raw.plan_type),
    primary,
    secondary,
    credits,
    ordinary_usage_allowed: typeof raw.ordinary_usage_allowed === "boolean" ? raw.ordinary_usage_allowed : null,
    rate_limit_reached_type: cleanReachedType(raw.rate_limit_reached_type),
    ...projectWindowSummaries(primary, secondary),
  };
}

/**
 * Defense-in-depth read projection from a parsed `nodes.config_snapshot` object.
 * Automatically suppresses `codex_quota` to `null` when `codex_login_state === "needs_login"`.
 */
export function sanitizeCodexQuotaForSnapshot(snapshot: unknown): CodexQuotaSnapshot | null {
  if (!isPlainObject(snapshot)) return null;
  if (snapshot.codex_login_state === "needs_login") return null;
  return sanitizeCodexQuota(snapshot.codex_quota);
}

/**
 * Ingest-time sanitizer called by `trustedConfigSnapshotForNode()` AFTER
 * `sanitizeCodexLoginSnapshotInPlace(copy)`.
 */
export function sanitizeCodexQuotaSnapshotInPlace(copy: Record<string, unknown>): void {
  if (!("codex_quota" in copy)) return;
  if (copy.codex_login_state === "needs_login") {
    delete copy.codex_quota;
    return;
  }
  const clean = sanitizeCodexQuota(copy.codex_quota);
  if (clean) copy.codex_quota = clean;
  else delete copy.codex_quota;
}
