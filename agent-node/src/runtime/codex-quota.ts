// #5937 / #6162 — Codex 5-hour & weekly account quota collector, parser,
// rollout JSONL fallback reader, sparse-update merger, and background cache.
//
// Protocol evidence (verified via `codex app-server generate-ts` / `generate-json-schema`
// and binary serde tables on `codex-cli 0.133.0`, `0.162.1`, and `0.177.4`):
//   1. App-server RPC `account/rateLimits/read`:
//      - 0.133.0: params = undefined; response = { rateLimits, rateLimitsByLimitId }.
//      - 0.162.1 / 0.177.4: params optional (omitting params works across ALL versions);
//        response adds ordinaryUsageAllowed, rateLimitResetCredits, accountId (dropped!),
//        rateLimitUpsell (dropped!).
//      - RateLimitSnapshot (camelCase): limitId, limitName, primary, secondary, credits,
//        planType, rateLimitReachedType (+ 0.162.1 normalModelSlug, individualLimit,
//        spendControlReached).
//      - RateLimitWindow (camelCase): { usedPercent: int32, windowDurationMins: int64|null,
//        resetsAt: int64|null (Unix epoch seconds) }.
//      - CreditsSnapshot (camelCase): { hasCredits: bool, unlimited: bool, balance: string|null }.
//   2. App-server notification `account/rateLimits/updated`:
//      - Payload: { rateLimits: RateLimitSnapshot }.
//      - 0.162.1+ spec explicitly notes this is a sparse rolling update: nullable account
//        metadata (planType, credits, limitName, etc.) may be null and MUST NOT clear
//        previously observed metadata from `account/rateLimits/read`.
//   3. Rollout JSONL fallback (`<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`):
//      - Envelope: {"timestamp": "...", "type": "event_msg", "payload": {"type": "token_count",
//        "info": ..., "rate_limits": { ... }}}.
//      - Uses snake_case (`codex_protocol::protocol::RateLimitSnapshot`): used_percent (f64),
//        window_minutes (i64|null), resets_at (i64|null Unix seconds), has_credits, unlimited,
//        balance, limit_id, limit_name, plan_type, rate_limit_reached_type.
//
// Security & correctness invariants:
//   1. Strict schema validation: ANY malformed window field (NaN, Infinity, <0, >100,
//      non-integer/<=0 window_minutes, invalid/<=0/out-of-range resets_at, wrong type)
//      discards the ENTIRE window — NEVER fabricates `0` to mimic real quota.
//   2. 401 / unauthenticated / API-key mode / unsupported method / timeout silently
//      degrades to `null` without logging errors or blocking user turns.
//   3. Read-only, zero disk persistence, zero secret/token/PII leakage: explicitly drops
//      `accountId`, `user_id`, `chatgpt_user_id`, `rateLimitUpsell`, and any unknown keys;
//      rejects symlinks and reads bounded tail chunks (<= 256 KiB) for rollout files.
//   4. Never infers recovery (`0%` used) from past `resets_at` timestamps (aligned with
//      Codex 0.162.1 spec: "clients must not infer recovery from percentages or reset times").

import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";

export type CodexQuotaSource =
  | "app_server_read"
  | "app_server_updated"
  | "rollout_token_count";

export interface CodexQuotaWindow {
  /** Consumed percentage in [0, 100], preserving up to 1 decimal place (integer when integer). */
  used_pct: number;
  /** Remaining percentage in [0, 100] (`100 - used_pct`), aligned with `agy_quota`. */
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
  /** Backend ordinary-usage permission (`codex-cli 0.162.1+`), null if unavailable/0.133.0. */
  ordinary_usage_allowed: boolean | null;
  rate_limit_reached_type: string | null;
  /** AGY-aligned top-level summary projections for unified quota cards & `/api/nodes`. */
  five_hour_remaining_pct: number | null;
  five_hour_used_pct: number | null;
  five_hour_reset_at: string | null;
  weekly_remaining_pct: number | null;
  weekly_used_pct: number | null;
  weekly_reset_at: string | null;
}

/** Minimal JSON-RPC requester contract matching `CodexAppServerClient.request`. */
export interface CodexRateLimitsRequester {
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
}

export interface ParseCodexRateLimitsOptions {
  /** Override observation clock (epoch ms). */
  nowMs?: number;
  /** Prefer a specific `limit_id` from `rateLimitsByLimitId` (e.g. `"codex"`). */
  preferredLimitId?: string;
  /** Optional active model slug to match `normalModelSlug` in `rateLimitsByLimitId`. */
  currentModel?: string;
}

export interface ProbeCodexQuotaOptions extends ParseCodexRateLimitsOptions {
  /** Hard RPC timeout in ms (clamped to [200, 5_000]). */
  timeoutMs?: number;
  /** Explicit signal that the node is in API-key / custom-provider / unauthenticated mode. */
  skipAuthUnavailable?: boolean;
}

export interface ReadCodexRolloutQuotaOptions {
  /** Node-isolated `CODEX_HOME` directory (scans `<codexHome>/sessions/YYYY/MM/DD`). */
  codexHome?: string;
  /** Direct path to a specific rollout JSONL file (overrides `codexHome` scan). */
  rolloutPath?: string;
  /** Optional thread id filter (`rollout-*-<threadId>*.jsonl`). */
  threadId?: string;
  /** Current clock (epoch ms) for `maxAgeMs` staleness check and fallback `observed_at`. */
  nowMs?: number;
  /** Maximum acceptable age (ms) of the rollout `token_count` observation; default 24h. */
  maxAgeMs?: number;
}

export interface CodexQuotaMonitorOptions {
  /** Returns an active JSON-RPC requester when app-server is connected, or null/undefined. */
  getRequester?: () => CodexRateLimitsRequester | null | undefined;
  /** Node-isolated `CODEX_HOME` for rollout fallback when app-server read is unavailable. */
  codexHome?: string;
  /** Optional getter for the active thread id to target its rollout file first. */
  getThreadId?: () => string | undefined;
  /** Optional getter for active model slug (for `rateLimitsByLimitId` matching). */
  getModel?: () => string | undefined;
  /** Returns true when node uses API key / custom provider / unauthenticated mode (skip silently). */
  isQuotaUnsupported?: () => boolean;
  /** Hard timeout per RPC probe (default 5s, max 5s). */
  timeoutMs?: number;
  /** Background refresh interval (default 5m, min 10s). */
  intervalMs?: number;
  /** Debounce interval for `refreshAfterTurn()` (default 30s). */
  turnDebounceMs?: number;
  /** Retention window for recent valid cache across transient errors (default 30m). */
  staleCacheMaxAgeMs?: number;
  /** Max rollout age for fallback reads (default 24h). */
  rolloutMaxAgeMs?: number;
  /** Invoked when the semantic quota snapshot changes. */
  onUpdated?: (snapshot: CodexQuotaSnapshot | null) => void;
  now?: () => number;
}

export interface CodexQuotaMonitor {
  /** Synchronous read of cached quota snapshot (or null). Never blocks heartbeats. */
  current(): CodexQuotaSnapshot | null;
  /** Merge a live `account/rateLimits/updated` notification payload into cache. */
  applyNotification(rawParams: unknown): CodexQuotaSnapshot | null;
  /** Single-flight async refresh (app-server read -> rollout fallback). Never throws. */
  refresh(opts?: { notifyOnChange?: boolean; ignoreStaleCache?: boolean }): Promise<CodexQuotaSnapshot | null>;
  /** Post-turn debounced async refresh. */
  refreshAfterTurn(): Promise<CodexQuotaSnapshot | null>;
  /** Immediately clear cached quota (e.g. logout, account switch, switch to API key). */
  clear(opts?: { notifyOnChange?: boolean }): void;
  /** Start background polling timer (`unref()`). */
  start(): void;
  /** Stop background polling timer. */
  stop(): void;
}

export const CODEX_QUOTA_RPC_METHOD = "account/rateLimits/read" as const;
export const CODEX_QUOTA_UPDATED_METHOD = "account/rateLimits/updated" as const;
export const CODEX_QUOTA_DEFAULT_TIMEOUT_MS = 5_000;
export const CODEX_QUOTA_MAX_TIMEOUT_MS = 5_000;
export const CODEX_QUOTA_REFRESH_INTERVAL_MS = 5 * 60_000;
export const CODEX_QUOTA_TURN_DEBOUNCE_MS = 30_000;
export const CODEX_QUOTA_STALE_CACHE_MAX_AGE_MS = 30 * 60_000;
export const CODEX_QUOTA_ROLLOUT_MAX_AGE_MS = 24 * 60 * 60_000;
export const CODEX_QUOTA_MAX_ROLLOUT_TAIL_BYTES = 256 * 1024;

// Valid Unix epoch seconds range: 2000-01-01T00:00:00Z .. 2100-01-01T00:00:00Z.
const MIN_RESET_EPOCH_SEC = 946_684_800;
const MAX_RESET_EPOCH_SEC = 4_102_444_800;
const MAX_WINDOW_MINUTES = 525_600; // 1 year
const FIVE_HOUR_MIN_MINS = 240;
const FIVE_HOUR_MAX_MINS = 360;
const WEEKLY_MIN_MINS = 9_600;
const WEEKLY_MAX_MINS = 10_560;
const MAX_LABEL_LEN = 80;
const MAX_BALANCE_LEN = 32;
const MAX_ISO_LEN = 64;
const MAX_SCAN_YEAR_DIRS = 4;
const MAX_SCAN_MONTH_DIRS = 12;
const MAX_SCAN_DAY_DIRS = 14;
const MAX_SCAN_ROLLOUT_FILES = 16;

const HAS_ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const PLAN_TYPE_RE = /^[a-z0-9_]{1,48}$/;
const REACHED_TYPE_RE = /^[a-z0-9_]{1,64}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const LIKELY_SECRET_RE =
  /(?:^eyJ[A-Za-z0-9_-]*\.|^sk-[A-Za-z0-9_-]{8,}|^rt_|^sess-|^oa_|^oat_|^ya29\.|^gh[pousr]_|^github_pat_|^Bearer\b|^Basic\b|:\/\/|(?:access_token|refresh_token|id_token|api_key|secret|password)=)/i;
const VALID_SOURCES = new Set<CodexQuotaSource>([
  "app_server_read",
  "app_server_updated",
  "rollout_token_count",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function roundTenth(n: number): number {
  return Math.round(n * 10) / 10;
}

function cleanSafeLabel(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  if (HAS_ASCII_CONTROL_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  if (LIKELY_SECRET_RE.test(trimmed)) return null;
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
  if (!Number.isFinite(ms) || ms < MIN_RESET_EPOCH_SEC * 1000 || ms > MAX_RESET_EPOCH_SEC * 1000) {
    return null;
  }
  return new Date(ms).toISOString();
}

/**
 * Parse `resetsAt` / `resets_at` from Codex wire formats:
 *   - `null` / `undefined` -> `{ ok: true, value: null }`
 *   - integer Unix epoch seconds in [2000..2100] -> `{ ok: true, value: ISO string }`
 *   - strict ISO-8601 UTC/offset string in [2000..2100] -> `{ ok: true, value: ISO string }`
 *   - ANYTHING ELSE (0, negative, NaN, Infinity, float, ms-scale > 2100, non-ISO string,
 *     boolean, object) -> `{ ok: false }` (caller MUST discard the entire window!).
 */
function parseResetTimestamp(raw: unknown): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) return { ok: false };
    if (raw < MIN_RESET_EPOCH_SEC || raw > MAX_RESET_EPOCH_SEC) return { ok: false };
    return { ok: true, value: new Date(raw * 1000).toISOString() };
  }
  if (typeof raw === "string") {
    const iso = cleanIsoTimestamp(raw);
    return iso ? { ok: true, value: iso } : { ok: false };
  }
  return { ok: false };
}

/**
 * Strictly parse a single Codex `RateLimitWindow` (supports both app-server v2 camelCase
 * `{ usedPercent, windowDurationMins, resetsAt }` and rollout snake_case
 * `{ used_percent, window_minutes, resets_at }`).
 *
 * Whole-window discard rule: if ANY present field is malformed, returns `null` rather than
 * substituting `0` or clamping out-of-range garbage.
 */
export function parseCodexRateLimitWindow(raw: unknown): CodexQuotaWindow | null {
  if (!isPlainObject(raw)) return null;

  const hasCamelUsed = Object.prototype.hasOwnProperty.call(raw, "usedPercent");
  const hasSnakeUsed = Object.prototype.hasOwnProperty.call(raw, "used_percent");
  const rawUsed = hasCamelUsed ? raw.usedPercent : hasSnakeUsed ? raw.used_percent : undefined;
  if (typeof rawUsed !== "number" || !Number.isFinite(rawUsed) || rawUsed < 0 || rawUsed > 100) {
    return null;
  }

  const hasCamelMins = Object.prototype.hasOwnProperty.call(raw, "windowDurationMins");
  const hasSnakeMins = Object.prototype.hasOwnProperty.call(raw, "window_minutes");
  const rawMins = hasCamelMins ? raw.windowDurationMins : hasSnakeMins ? raw.window_minutes : undefined;
  let windowMinutes: number | null = null;
  if (rawMins !== null && rawMins !== undefined) {
    if (
      typeof rawMins !== "number"
      || !Number.isFinite(rawMins)
      || !Number.isInteger(rawMins)
      || rawMins <= 0
      || rawMins > MAX_WINDOW_MINUTES
    ) {
      return null;
    }
    windowMinutes = rawMins;
  }

  const hasCamelReset = Object.prototype.hasOwnProperty.call(raw, "resetsAt");
  const hasSnakeReset = Object.prototype.hasOwnProperty.call(raw, "resets_at");
  const rawReset = hasCamelReset ? raw.resetsAt : hasSnakeReset ? raw.resets_at : undefined;
  const reset = parseResetTimestamp(rawReset);
  if (!reset.ok) return null;

  const usedPct = roundTenth(rawUsed);
  const remainingPct = Math.max(0, Math.min(100, roundTenth(100 - usedPct)));

  return {
    used_pct: usedPct,
    remaining_pct: remainingPct,
    window_minutes: windowMinutes,
    resets_at: reset.value,
  };
}

/**
 * Strictly parse `CreditsSnapshot` (supports both v2 `{ hasCredits, unlimited, balance }`
 * and rollout `{ has_credits, unlimited, balance }`). Returns `null` if absent or malformed.
 */
export function parseCodexCreditsSnapshot(raw: unknown): CodexQuotaCredits | null {
  if (!isPlainObject(raw)) return null;

  const hasCamel = Object.prototype.hasOwnProperty.call(raw, "hasCredits");
  const hasSnake = Object.prototype.hasOwnProperty.call(raw, "has_credits");
  const rawHasCredits = hasCamel ? raw.hasCredits : hasSnake ? raw.has_credits : undefined;
  if (typeof rawHasCredits !== "boolean") return null;
  if (typeof raw.unlimited !== "boolean") return null;

  let balance: string | null = null;
  if (raw.balance !== null && raw.balance !== undefined) {
    if (typeof raw.balance !== "string") return null;
    const cleaned = cleanSafeLabel(raw.balance, MAX_BALANCE_LEN);
    if (!cleaned) return null;
    balance = cleaned;
  }

  return {
    has_credits: rawHasCredits,
    unlimited: raw.unlimited,
    balance,
  };
}

/** True when a valid window's `resets_at` timestamp is already in the past relative to `nowMs`. */
export function isCodexQuotaWindowExpired(
  win: CodexQuotaWindow | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!win?.resets_at) return false;
  const resetMs = Date.parse(win.resets_at);
  return Number.isFinite(resetMs) && resetMs <= nowMs;
}

function isFiveHourWindow(win: CodexQuotaWindow | null): boolean {
  return !!win && win.window_minutes !== null
    && win.window_minutes >= FIVE_HOUR_MIN_MINS
    && win.window_minutes <= FIVE_HOUR_MAX_MINS;
}

function isWeeklyWindow(win: CodexQuotaWindow | null): boolean {
  return !!win && win.window_minutes !== null
    && win.window_minutes >= WEEKLY_MIN_MINS
    && win.window_minutes <= WEEKLY_MAX_MINS;
}

/**
 * Derive AGY-aligned `five_hour_*` and `weekly_*` top-level summary fields from
 * validated `primary` and `secondary` windows.
 *
 * Uses explicit `window_minutes` first (300m -> 5h, 10080m -> weekly), and only falls back
 * to positional semantics (`primary` -> 5h, `secondary` -> weekly) when `window_minutes`
 * is `null`. Never invents values for missing or discarded windows.
 */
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
 * Parse a single `RateLimitSnapshot` object (either app-server v2 camelCase or rollout
 * snake_case) into a canonical `CodexQuotaSnapshot`, or `null` if no usable quota data
 * (`primary`, `secondary`, or `credits`) survives strict validation.
 */
export function parseCodexRateLimitSnapshot(
  raw: unknown,
  opts: {
    source: CodexQuotaSource;
    observedAtIso: string;
    ordinaryUsageAllowed?: boolean | null;
  },
): CodexQuotaSnapshot | null {
  if (!isPlainObject(raw)) return null;

  const primary = parseCodexRateLimitWindow(raw.primary);
  const secondary = parseCodexRateLimitWindow(raw.secondary);
  const credits = parseCodexCreditsSnapshot(raw.credits);

  // If neither window nor credits is valid, return null (never emit empty/fake zero quota).
  if (!primary && !secondary && !credits) return null;

  const limitId = cleanSafeLabel(raw.limitId ?? raw.limit_id, MAX_LABEL_LEN);
  const limitName = cleanSafeLabel(raw.limitName ?? raw.limit_name, MAX_LABEL_LEN);
  const planType = cleanPlanType(raw.planType ?? raw.plan_type);
  const reachedType = cleanReachedType(raw.rateLimitReachedType ?? raw.rate_limit_reached_type);
  const ordinaryUsageAllowed = typeof opts.ordinaryUsageAllowed === "boolean"
    ? opts.ordinaryUsageAllowed
    : null;

  return {
    status: "ok",
    observed_at: opts.observedAtIso,
    source: opts.source,
    limit_id: limitId,
    limit_name: limitName,
    plan_type: planType,
    primary,
    secondary,
    credits,
    ordinary_usage_allowed: ordinaryUsageAllowed,
    rate_limit_reached_type: reachedType,
    ...projectWindowSummaries(primary, secondary),
  };
}

function selectRateLimitBucketFromMap(
  mapRaw: unknown,
  opts: ParseCodexRateLimitsOptions,
): unknown | null {
  if (!isPlainObject(mapRaw)) return null;
  const entries = Object.entries(mapRaw).filter(([, v]) => isPlainObject(v));
  if (!entries.length) return null;

  const preferred = opts.preferredLimitId?.trim().toLowerCase();
  if (preferred) {
    const exact = entries.find(([k, v]) =>
      k.toLowerCase() === preferred
      || (isPlainObject(v) && typeof v.limitId === "string" && v.limitId.toLowerCase() === preferred),
    );
    if (exact) return exact[1];
  }

  const model = opts.currentModel?.trim().toLowerCase();
  if (model) {
    const byModel = entries.find(([, v]) =>
      isPlainObject(v)
      && typeof v.normalModelSlug === "string"
      && v.normalModelSlug.trim().toLowerCase() === model,
    );
    if (byModel) return byModel[1];
  }

  const codexDefault = entries.find(([k]) => k.toLowerCase() === "codex");
  if (codexDefault) return codexDefault[1];

  return entries[0]![1];
}

/**
 * Pure parser for `account/rateLimits/read` JSON-RPC response (`0.133.0`, `0.162.1`, `0.177.4`).
 * Explicitly drops `accountId`, `rateLimitUpsell`, and all non-whitelisted fields.
 */
export function parseAccountRateLimitsReadResponse(
  raw: unknown,
  opts: ParseCodexRateLimitsOptions = {},
): CodexQuotaSnapshot | null {
  if (!isPlainObject(raw)) return null;

  const observedAtIso = new Date(opts.nowMs ?? Date.now()).toISOString();
  const ordinaryUsageAllowed = typeof raw.ordinaryUsageAllowed === "boolean"
    ? raw.ordinaryUsageAllowed
    : null;

  const mapRaw = raw.rateLimitsByLimitId ?? raw.rate_limits_by_limit_id;
  const primaryRaw = raw.rateLimits ?? raw.rate_limits;

  // When a caller explicitly requests a bucket or active model slug, try `rateLimitsByLimitId` first.
  const candidates: unknown[] = [];
  if (opts.preferredLimitId || opts.currentModel) {
    const matched = selectRateLimitBucketFromMap(mapRaw, opts);
    if (matched) candidates.push(matched);
  }
  if (primaryRaw !== undefined) candidates.push(primaryRaw);
  const fallbackFromMap = selectRateLimitBucketFromMap(mapRaw, {});
  if (fallbackFromMap && !candidates.includes(fallbackFromMap)) {
    candidates.push(fallbackFromMap);
  }

  for (const candidate of candidates) {
    const parsed = parseCodexRateLimitSnapshot(candidate, {
      source: "app_server_read",
      observedAtIso,
      ordinaryUsageAllowed,
    });
    if (parsed) return parsed;
  }

  return null;
}

/**
 * Pure parser for `account/rateLimits/updated` server notification (`0.133.0`, `0.162.1`, `0.177.4`).
 * Supports `{ rateLimits: RateLimitSnapshot }` and `{ rate_limits: RateLimitSnapshot }`.
 */
export function parseAccountRateLimitsUpdatedNotification(
  raw: unknown,
  opts: { nowMs?: number } = {},
): CodexQuotaSnapshot | null {
  if (!isPlainObject(raw)) return null;
  const inner = raw.rateLimits ?? raw.rate_limits;
  if (!isPlainObject(inner)) return null;
  return parseCodexRateLimitSnapshot(inner, {
    source: "app_server_updated",
    observedAtIso: new Date(opts.nowMs ?? Date.now()).toISOString(),
  });
}

/**
 * Merge a new quota observation onto a previous cached snapshot.
 *
 * Implements the `codex-cli 0.162.1+` `AccountRateLimitsUpdatedNotification` contract:
 *   - Sparse rolling `app_server_updated` updates preserve previously observed nullable
 *     account metadata (`plan_type`, `credits`, `limit_id`, `limit_name`,
 *     `ordinary_usage_allowed`, `rate_limit_reached_type`) and missing window slots when
 *     they belong to the same bucket.
 *   - Full `app_server_read` snapshots replace previous state authoritatively.
 */
export function mergeCodexQuotaSnapshot(
  previous: CodexQuotaSnapshot | null,
  incoming: CodexQuotaSnapshot | null,
): CodexQuotaSnapshot | null {
  if (!incoming) return previous;
  if (!previous || incoming.source === "app_server_read") {
    return incoming;
  }
  if (incoming.source === "rollout_token_count") {
    const prevMs = Date.parse(previous.observed_at);
    const incMs = Date.parse(incoming.observed_at);
    if (Number.isFinite(prevMs) && Number.isFinite(incMs) && incMs < prevMs) {
      return previous;
    }
    return incoming;
  }
  if (incoming.source !== "app_server_updated") {
    return incoming;
  }

  // Different metered bucket id -> do not mix metadata/windows across buckets.
  if (
    previous.limit_id
    && incoming.limit_id
    && previous.limit_id.toLowerCase() !== incoming.limit_id.toLowerCase()
  ) {
    return incoming;
  }

  const primary = incoming.primary ?? previous.primary;
  const secondary = incoming.secondary ?? previous.secondary;
  const credits = incoming.credits ?? previous.credits;
  if (!primary && !secondary && !credits) return null;

  return {
    status: "ok",
    observed_at: incoming.observed_at,
    source: incoming.source,
    limit_id: incoming.limit_id ?? previous.limit_id,
    limit_name: incoming.limit_name ?? previous.limit_name,
    plan_type: incoming.plan_type ?? previous.plan_type,
    primary,
    secondary,
    credits,
    ordinary_usage_allowed: incoming.ordinary_usage_allowed ?? previous.ordinary_usage_allowed,
    rate_limit_reached_type: incoming.rate_limit_reached_type ?? previous.rate_limit_reached_type,
    ...projectWindowSummaries(primary, secondary),
  };
}

/**
 * Pure parser for rollout JSONL text (`token_count` events with `rate_limits`).
 * Scans from the end (most recent event first), skips lines where `rate_limits` is null
 * or completely malformed, and uses the event's valid ISO `timestamp` as `observed_at`.
 */
export function parseCodexRolloutRateLimitsText(
  jsonlText: string,
  opts: { nowMs?: number; maxAgeMs?: number } = {},
): CodexQuotaSnapshot | null {
  if (typeof jsonlText !== "string" || !jsonlText) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? CODEX_QUOTA_ROLLOUT_MAX_AGE_MS;

  const lines = jsonlText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.includes('"token_count"')) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(rec)) continue;

    // Official rollout shape: {"timestamp": "...", "type": "event_msg", "payload": {"type": "token_count", "rate_limits": {...}}}
    // Also accept unwrapped {"type": "token_count", "rate_limits": {...}} for direct event streams.
    const payload = isPlainObject(rec.payload) ? rec.payload : rec;
    if (payload.type !== "token_count") continue;

    const rawLimits = payload.rate_limits ?? payload.rateLimits;
    if (!isPlainObject(rawLimits)) continue;

    const eventTs = cleanIsoTimestamp(rec.timestamp) ?? cleanIsoTimestamp(payload.timestamp);
    if (eventTs && Number.isFinite(maxAgeMs) && maxAgeMs >= 0) {
      const eventMs = Date.parse(eventTs);
      if (nowMs - eventMs > maxAgeMs) {
        // Older than freshness window: earlier lines are even older, stop cleanly.
        return null;
      }
    }

    const observedAtIso = eventTs ?? new Date(nowMs).toISOString();
    const parsed = parseCodexRateLimitSnapshot(rawLimits, {
      source: "rollout_token_count",
      observedAtIso,
    });
    if (parsed) return parsed;
  }

  return null;
}

function readRegularFileTailUtf8(filePath: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) return null;
    const readLen = Math.min(st.size, maxBytes);
    const offset = st.size - readLen;
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(readLen);
    let filled = 0;
    while (filled < readLen) {
      const n = readSync(fd, buf, filled, readLen - filled, offset + filled);
      if (n <= 0) break;
      filled += n;
    }
    return buf.subarray(0, filled).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function listRegularSubdirsDesc(dir: string, limit: number): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const sorted = names.sort((a, b) => b.localeCompare(a));
  const out: string[] = [];
  for (const name of sorted) {
    if (out.length >= limit) break;
    const full = join(dir, name);
    try {
      const st = lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink()) out.push(full);
    } catch { /* ignore */ }
  }
  return out;
}

/**
 * Find candidate regular `rollout-*.jsonl` files under `<sessionsRoot>/YYYY/MM/DD` ordered
 * newest-first (lexicographically descending by date dir and rollout filename).
 * Rejects symlinks and path-traversal `threadId` inputs.
 */
export function findRecentCodexRolloutFiles(
  sessionsRoot: string,
  opts: { threadId?: string; limit?: number } = {},
): string[] {
  if (!sessionsRoot || !sessionsRoot.trim()) return [];
  const limit = Math.max(1, Math.min(MAX_SCAN_ROLLOUT_FILES, opts.limit ?? 6));
  const threadId = opts.threadId?.trim();
  if (threadId && /[\\/\0]/.test(threadId)) return [];

  try {
    const rootSt = lstatSync(sessionsRoot);
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return [];
  } catch {
    return [];
  }

  const hits: string[] = [];
  for (const yearDir of listRegularSubdirsDesc(sessionsRoot, MAX_SCAN_YEAR_DIRS)) {
    for (const monthDir of listRegularSubdirsDesc(yearDir, MAX_SCAN_MONTH_DIRS)) {
      for (const dayDir of listRegularSubdirsDesc(monthDir, MAX_SCAN_DAY_DIRS)) {
        let entries: string[];
        try {
          entries = readdirSync(dayDir).sort((a, b) => b.localeCompare(a));
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.startsWith("rollout-") || !entry.endsWith(".jsonl")) continue;
          if (threadId && !entry.includes(`-${threadId}`)) continue;
          const full = join(dayDir, entry);
          try {
            const st = lstatSync(full);
            if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) continue;
            hits.push(full);
            if (hits.length >= limit) return hits;
          } catch { /* ignore */ }
        }
      }
    }
  }
  return hits;
}

/**
 * Read-only rollout JSONL fallback for Codex quota when app-server `account/rateLimits/read`
 * is unavailable (e.g. `codex-sdk` / `codex-tui` or before an active app-server RPC).
 * Never writes, never follows symlinks, never logs, and degrades silently to `null`.
 */
export function readCodexQuotaFromRollout(
  opts: ReadCodexRolloutQuotaOptions = {},
): CodexQuotaSnapshot | null {
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? CODEX_QUOTA_ROLLOUT_MAX_AGE_MS;

  const paths: string[] = [];
  if (opts.rolloutPath && opts.rolloutPath.trim()) {
    paths.push(opts.rolloutPath.trim());
  } else if (opts.codexHome && opts.codexHome.trim()) {
    const sessionsRoot = join(opts.codexHome.trim(), "sessions");
    if (opts.threadId) {
      paths.push(...findRecentCodexRolloutFiles(sessionsRoot, { threadId: opts.threadId, limit: 4 }));
    }
    if (!paths.length) {
      paths.push(...findRecentCodexRolloutFiles(sessionsRoot, { limit: 6 }));
    }
  }

  for (const filePath of paths) {
    const tail = readRegularFileTailUtf8(filePath, CODEX_QUOTA_MAX_ROLLOUT_TAIL_BYTES);
    if (!tail) continue;
    const parsed = parseCodexRolloutRateLimitsText(tail, { nowMs, maxAgeMs });
    if (parsed) return parsed;
  }

  return null;
}

/**
 * Single async probe via `codex app-server` `account/rateLimits/read`.
 * Always sends `params: undefined` for cross-version compatibility (`0.133.0` + `0.162.1` + `0.177.4`).
 * Silently returns `null` on 401, unauthenticated, API-key mode, `-32601`, timeout, or invalid payload.
 */
export async function probeCodexQuotaViaAppServer(
  requester: CodexRateLimitsRequester | null | undefined,
  opts: ProbeCodexQuotaOptions = {},
): Promise<CodexQuotaSnapshot | null> {
  if (!requester || opts.skipAuthUnavailable) return null;
  const timeoutMs = Math.max(
    200,
    Math.min(CODEX_QUOTA_MAX_TIMEOUT_MS, Math.trunc(opts.timeoutMs ?? CODEX_QUOTA_DEFAULT_TIMEOUT_MS)),
  );
  let raw: unknown;
  try {
    raw = await requester.request(CODEX_QUOTA_RPC_METHOD, undefined, timeoutMs);
  } catch {
    // 401 / unauthenticated / API-key mode / method-not-found / timeout / closed socket:
    // silently degrade to null without error logs or blocking turns.
    return null;
  }
  return parseAccountRateLimitsReadResponse(raw, {
    nowMs: opts.nowMs,
    preferredLimitId: opts.preferredLimitId,
    currentModel: opts.currentModel,
  });
}

function sanitizeNormalizedWindow(raw: unknown): CodexQuotaWindow | null {
  if (!isPlainObject(raw)) return null;
  const used = raw.used_pct;
  const remaining = raw.remaining_pct;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return null;
  if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) return null;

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

  const cleanUsed = roundTenth(used);
  const cleanRemaining = Math.max(0, Math.min(100, roundTenth(100 - cleanUsed)));
  return {
    used_pct: cleanUsed,
    remaining_pct: cleanRemaining,
    window_minutes: windowMinutes,
    resets_at: resetsAt,
  };
}

/**
 * Strict whitelist sanitizer for canonical `CodexQuotaSnapshot` payloads (mirrors the
 * Hub-side PR 2 sanitizer contract). Strips any untrusted keys/tokens and recomputes
 * summary fields from validated windows; returns `null` if structurally invalid.
 */
export function sanitizeCodexQuotaSnapshot(raw: unknown): CodexQuotaSnapshot | null {
  if (!isPlainObject(raw)) return null;
  if (raw.status !== "ok") return null;

  const observedAt = cleanIsoTimestamp(raw.observed_at);
  if (!observedAt) return null;

  if (typeof raw.source !== "string" || !VALID_SOURCES.has(raw.source as CodexQuotaSource)) {
    return null;
  }
  const source = raw.source as CodexQuotaSource;

  const primary = raw.primary === null || raw.primary === undefined
    ? null
    : sanitizeNormalizedWindow(raw.primary);
  const secondary = raw.secondary === null || raw.secondary === undefined
    ? null
    : sanitizeNormalizedWindow(raw.secondary);
  const credits = raw.credits === null || raw.credits === undefined
    ? null
    : parseCodexCreditsSnapshot(raw.credits);

  if (!primary && !secondary && !credits) return null;

  const limitId = cleanSafeLabel(raw.limit_id, MAX_LABEL_LEN);
  const limitName = cleanSafeLabel(raw.limit_name, MAX_LABEL_LEN);
  const planType = cleanPlanType(raw.plan_type);
  const reachedType = cleanReachedType(raw.rate_limit_reached_type);
  const ordinaryUsageAllowed = typeof raw.ordinary_usage_allowed === "boolean"
    ? raw.ordinary_usage_allowed
    : null;

  return {
    status: "ok",
    observed_at: observedAt,
    source,
    limit_id: limitId,
    limit_name: limitName,
    plan_type: planType,
    primary,
    secondary,
    credits,
    ordinary_usage_allowed: ordinaryUsageAllowed,
    rate_limit_reached_type: reachedType,
    ...projectWindowSummaries(primary, secondary),
  };
}

function cloneWindow(w: CodexQuotaWindow | null): CodexQuotaWindow | null {
  return w ? { ...w } : null;
}

function cloneSnapshot(s: CodexQuotaSnapshot | null): CodexQuotaSnapshot | null {
  if (!s) return null;
  return {
    ...s,
    primary: cloneWindow(s.primary),
    secondary: cloneWindow(s.secondary),
    credits: s.credits ? { ...s.credits } : null,
  };
}

function quotaSemanticSignature(s: CodexQuotaSnapshot | null): string {
  if (!s) return "";
  return JSON.stringify({
    limit_id: s.limit_id,
    limit_name: s.limit_name,
    plan_type: s.plan_type,
    primary: s.primary,
    secondary: s.secondary,
    credits: s.credits,
    ordinary_usage_allowed: s.ordinary_usage_allowed,
    rate_limit_reached_type: s.rate_limit_reached_type,
  });
}

/**
 * Non-blocking single-flight background monitor for Codex account quota.
 * Combines live `account/rateLimits/updated` notifications, `account/rateLimits/read`
 * probes, and read-only rollout JSONL fallback; ready for thin PR 2 wiring into `cli.ts`.
 */
export function createCodexQuotaMonitor(opts: CodexQuotaMonitorOptions = {}): CodexQuotaMonitor {
  const now = opts.now ?? Date.now;
  const intervalMs = Math.max(10_000, opts.intervalMs ?? CODEX_QUOTA_REFRESH_INTERVAL_MS);
  const turnDebounceMs = Math.max(0, opts.turnDebounceMs ?? CODEX_QUOTA_TURN_DEBOUNCE_MS);
  const staleCacheMaxAgeMs = Math.max(0, opts.staleCacheMaxAgeMs ?? CODEX_QUOTA_STALE_CACHE_MAX_AGE_MS);
  const rolloutMaxAgeMs = opts.rolloutMaxAgeMs ?? CODEX_QUOTA_ROLLOUT_MAX_AGE_MS;

  let cached: CodexQuotaSnapshot | null = null;
  let lastOkAt = 0;
  let lastRefreshCompletedAt = 0;
  let lastReportedSig = "";
  let inflight: Promise<CodexQuotaSnapshot | null> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const notifyIfChanged = (snap: CodexQuotaSnapshot | null) => {
    const nextSig = quotaSemanticSignature(snap);
    if (nextSig === lastReportedSig) return;
    lastReportedSig = nextSig;
    try {
      opts.onUpdated?.(cloneSnapshot(snap));
    } catch {
      // Callback errors must never disrupt quota monitoring or turns.
    }
  };

  const refresh = (
    refreshOpts?: { notifyOnChange?: boolean; ignoreStaleCache?: boolean },
  ): Promise<CodexQuotaSnapshot | null> => {
    if (inflight) return inflight;
    const job = (async () => {
      const probeAt = now();
      if (opts.isQuotaUnsupported?.()) {
        cached = null;
        lastOkAt = 0;
        lastRefreshCompletedAt = now();
        if (refreshOpts?.notifyOnChange) notifyIfChanged(null);
        return null;
      }

      let fresh: CodexQuotaSnapshot | null = null;
      const requester = opts.getRequester?.();
      if (requester) {
        fresh = await probeCodexQuotaViaAppServer(requester, {
          timeoutMs: opts.timeoutMs,
          currentModel: opts.getModel?.(),
          nowMs: probeAt,
        });
      }
      if (!fresh && opts.codexHome) {
        fresh = readCodexQuotaFromRollout({
          codexHome: opts.codexHome,
          threadId: opts.getThreadId?.(),
          nowMs: probeAt,
          maxAgeMs: rolloutMaxAgeMs,
        });
      }

      lastRefreshCompletedAt = now();
      if (fresh) {
        cached = mergeCodexQuotaSnapshot(cached, fresh);
        lastOkAt = lastRefreshCompletedAt;
      } else {
        const keepStale =
          !refreshOpts?.ignoreStaleCache
          && cached !== null
          && lastOkAt > 0
          && lastRefreshCompletedAt - lastOkAt <= staleCacheMaxAgeMs;
        if (!keepStale) {
          cached = null;
          lastOkAt = 0;
        }
      }

      if (refreshOpts?.notifyOnChange) {
        notifyIfChanged(cached);
      }
      return cloneSnapshot(cached);
    })();

    inflight = job;
    void job.finally(() => {
      if (inflight === job) inflight = null;
    });
    return job;
  };

  return {
    current(): CodexQuotaSnapshot | null {
      return cloneSnapshot(cached);
    },

    applyNotification(rawParams: unknown): CodexQuotaSnapshot | null {
      if (opts.isQuotaUnsupported?.()) return null;
      const incoming = parseAccountRateLimitsUpdatedNotification(rawParams, { nowMs: now() });
      if (!incoming) return cloneSnapshot(cached);
      cached = mergeCodexQuotaSnapshot(cached, incoming);
      lastOkAt = now();
      notifyIfChanged(cached);
      return cloneSnapshot(cached);
    },

    refresh,

    async refreshAfterTurn(): Promise<CodexQuotaSnapshot | null> {
      if (inflight) return inflight;
      const elapsed = now() - lastRefreshCompletedAt;
      if (lastRefreshCompletedAt > 0 && elapsed < turnDebounceMs) {
        return cloneSnapshot(cached);
      }
      return refresh({ notifyOnChange: true });
    },

    clear(clearOpts?: { notifyOnChange?: boolean }): void {
      cached = null;
      lastOkAt = 0;
      if (clearOpts?.notifyOnChange) {
        notifyIfChanged(null);
      } else {
        lastReportedSig = "";
      }
    },

    start(): void {
      if (timer) return;
      void refresh({ notifyOnChange: true });
      timer = setInterval(() => {
        void refresh({ notifyOnChange: true });
      }, intervalMs);
      (timer as any).unref?.();
    },

    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
