// #6352 (parent #6351 PR 1) — Hub subscription account registry & unified quota overview.
//
// Aggregates subscription accounts across nodes per network for three providers:
//   - openai      (Codex / OpenAI: codex_login_state, codex_account, codex_quota)
//   - grok        (Grok / xAI:     grok_login_state,  grok_account,  grok_quota)
//   - antigravity (AGY / Google:   agy_login_state,   agy_quota.account, agy_quota)
//
// Security & privacy red lines:
//   1. Store and return ONLY masked account labels (`van***hu@gmail.com`) and non-secret
//      keys (`acct:<masked>` or legacy fallback `node:<node_id>`). Never persist or leak
//      plaintext emails, OAuth tokens, refresh tokens, cookies, or API keys.
//   2. Double-layer sanitization on BOTH ingest (heartbeat/backfill) and read (REST API).
//   3. All SQL statements are portable across SQLite and PostgreSQL (db-adapter.ts).
//   4. Zero new MCP tools (REST-only read/delete + automatic heartbeat aggregation).

import { db, uuidv4 } from "./db.js";
import { maskAgyAccount, sanitizeAgyQuota, type AgyQuotaGroup, type AgyQuotaSnapshot } from "./agy-quota-sanitize.js";
import { maskCodexAccount, sanitizeCodexLoginProjection, type CodexLoginState } from "./codex-login.js";
import {
  sanitizeCodexQuotaForSnapshot,
  type CodexQuotaCredits,
  type CodexQuotaSnapshot,
} from "./codex-quota-sanitize.js";
import { maskGrokAccount, sanitizeGrokLoginProjection, type GrokLoginState } from "./grok-login.js";
import { sanitizeGrokQuotaForSnapshot, type GrokQuotaSnapshot } from "./grok-quota-sanitize.js";

export const SUBSCRIPTION_PROVIDERS = ["openai", "grok", "antigravity"] as const;
export type SubscriptionProvider = (typeof SUBSCRIPTION_PROVIDERS)[number];

export type SubscriptionAccountStatus = "ok" | "exhausted" | "error" | "unknown";
export type SubscriptionLoginState = "logged_in" | "expired" | "needs_login" | "unknown";

/** Remaining percentage at or below this threshold counts toward `summary.low_quota_count`. */
export const LOW_QUOTA_THRESHOLD_PCT = 20;

/** Matches `agentHealthChip()` staleness cutoff in server.ts (5 minutes). */
export const SUBSCRIPTION_NODE_ONLINE_WINDOW_MS = 5 * 60 * 1000;

export interface SubscriptionQuotaWindow {
  remaining_pct: number | null;
  used_pct: number | null;
  reset_at: string | null;
}

export interface NormalizedSubscriptionQuota {
  observed_at: string | null;
  five_hour: SubscriptionQuotaWindow | null;
  weekly: SubscriptionQuotaWindow | null;
  monthly: SubscriptionQuotaWindow | null;
  // OpenAI / Codex optional details
  credits?: CodexQuotaCredits | null;
  ordinary_usage_allowed?: boolean | null;
  rate_limit_reached_type?: string | null;
  // Grok optional details
  billing_cycle?: "weekly" | "monthly" | null;
  balance_exhausted?: boolean;
  remaining_pct?: number | null;
  used_pct?: number | null;
  reset_at?: string | null;
  remaining_usd?: number | null;
  limit_usd?: number | null;
  detail_code?: string | null;
  // Antigravity optional details
  groups?: AgyQuotaGroup[];
  active_group?: string | null;
  // Shared optional source identifier
  source?: string | null;
}

export interface SubscriptionAccountNodeItem {
  node_id: string;
  alias: string;
  status: string;
  online: boolean;
  login_state: SubscriptionLoginState;
  last_seen_at: string | null;
}

export interface HubSubscriptionAccountItem {
  id: string;
  network_id: string;
  provider: SubscriptionProvider;
  account_key: string;
  account_label: string | null;
  is_anonymous_fallback: boolean;
  plan_type: string | null;
  status: SubscriptionAccountStatus;
  low_quota: boolean;
  quota: NormalizedSubscriptionQuota;
  first_seen_at: string;
  last_observed_at: string;
  updated_at: string;
  online_node_count: number;
  total_node_count: number;
  nodes: SubscriptionAccountNodeItem[];
}

export interface HubSubscriptionAccountsSummary {
  total_accounts: number;
  by_provider: Record<SubscriptionProvider, number>;
  low_quota_count: number;
}

export interface HubSubscriptionAccountsResponse {
  ok: true;
  network_id: string;
  summary: HubSubscriptionAccountsSummary;
  accounts: HubSubscriptionAccountItem[];
}

export interface ExtractedSubscriptionReport {
  provider: SubscriptionProvider;
  /** True when the node explicitly reported needs_login; updates existing node link only. */
  needsLoginOnly: boolean;
  accountLabel: string | null;
  planType: string | null;
  loginState: SubscriptionLoginState;
  status: SubscriptionAccountStatus;
  hasQuota: boolean;
  quota: NormalizedSubscriptionQuota;
  observedAt: string;
}

type AccountDbRow = {
  id: string;
  network_id: string;
  provider: string;
  account_key: string;
  account_label: string;
  plan_type: string | null;
  quota_json: string;
  status: string;
  first_seen_at: string;
  last_observed_at: string;
  updated_at: string;
};

type AccountNodeDbRow = {
  account_id: string;
  node_id: string;
  network_id: string;
  node_alias: string;
  login_state: string;
  last_observed_at: string;
  updated_at: string;
};

const VALID_PROVIDER_SET = new Set<string>(SUBSCRIPTION_PROVIDERS);
const VALID_STATUS_SET = new Set<string>(["ok", "exhausted", "error", "unknown"]);
const VALID_LOGIN_STATE_SET = new Set<string>(["logged_in", "expired", "needs_login", "unknown"]);

const PLAN_TYPE_RE = /^[a-z0-9_]{1,48}$/;
const FALLBACK_KEY_PREFIX = "node:";
const ACCOUNT_KEY_PREFIX = "acct:";

/** Tracks which networks have already hydrated legacy `nodes.config_snapshot` rows in this process. */
const backfilledNetworks = new Set<string>();

export function parseSubscriptionProvider(raw: string | null | undefined): SubscriptionProvider | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  return VALID_PROVIDER_SET.has(norm) ? (norm as SubscriptionProvider) : null;
}

export function maskSubscriptionAccountLabel(
  provider: SubscriptionProvider,
  raw: unknown,
): string | null {
  if (provider === "openai") return maskCodexAccount(raw);
  if (provider === "grok") return maskGrokAccount(raw);
  return maskAgyAccount(raw);
}

function roundTenth(n: number): number {
  return Math.round(n * 10) / 10;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function parseHubTimestampMs(raw: string | null | undefined): number {
  if (typeof raw !== "string" || !raw.trim()) return 0;
  const trimmed = raw.trim();
  const normalized = trimmed.includes("T") ? trimmed : `${trimmed.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function toCanonicalIso(raw: string | null | undefined, fallbackIso: string): string {
  const ms = parseHubTimestampMs(raw);
  return ms > 0 ? new Date(ms).toISOString() : fallbackIso;
}

function minIso(a: string, b: string): string {
  const ams = parseHubTimestampMs(a);
  const bms = parseHubTimestampMs(b);
  if (ams > 0 && bms > 0) return ams <= bms ? new Date(ams).toISOString() : new Date(bms).toISOString();
  return a <= b ? a : b;
}

function maxIso(a: string, b: string): string {
  const ams = parseHubTimestampMs(a);
  const bms = parseHubTimestampMs(b);
  if (ams > 0 && bms > 0) return ams >= bms ? new Date(ams).toISOString() : new Date(bms).toISOString();
  return a >= b ? a : b;
}

function emptyQuota(): NormalizedSubscriptionQuota {
  return {
    observed_at: null,
    five_hour: null,
    weekly: null,
    monthly: null,
  };
}

function cleanPlanType(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  return norm && PLAN_TYPE_RE.test(norm) ? norm : null;
}

function cleanNodeAlias(raw: unknown, nodeId: string): string {
  if (typeof raw !== "string") return nodeId;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
  return cleaned || nodeId;
}

function normalizeStatus(raw: unknown): SubscriptionAccountStatus {
  return typeof raw === "string" && VALID_STATUS_SET.has(raw) ? (raw as SubscriptionAccountStatus) : "unknown";
}

function normalizeLoginState(raw: unknown): SubscriptionLoginState {
  return typeof raw === "string" && VALID_LOGIN_STATE_SET.has(raw)
    ? (raw as SubscriptionLoginState)
    : "unknown";
}

function makeAccountKey(maskedLabel: string): string {
  return `${ACCOUNT_KEY_PREFIX}${maskedLabel.toLowerCase()}`;
}

function makeFallbackKey(nodeId: string): string {
  return `${FALLBACK_KEY_PREFIX}${nodeId}`;
}

function normalizeCodexQuota(quota: CodexQuotaSnapshot): NormalizedSubscriptionQuota {
  const fiveHour: SubscriptionQuotaWindow | null =
    quota.five_hour_remaining_pct !== null
    || quota.five_hour_used_pct !== null
    || quota.five_hour_reset_at !== null
      ? {
          remaining_pct: quota.five_hour_remaining_pct,
          used_pct: quota.five_hour_used_pct,
          reset_at: quota.five_hour_reset_at,
        }
      : null;
  const weekly: SubscriptionQuotaWindow | null =
    quota.weekly_remaining_pct !== null
    || quota.weekly_used_pct !== null
    || quota.weekly_reset_at !== null
      ? {
          remaining_pct: quota.weekly_remaining_pct,
          used_pct: quota.weekly_used_pct,
          reset_at: quota.weekly_reset_at,
        }
      : null;

  return {
    observed_at: quota.observed_at,
    five_hour: fiveHour,
    weekly,
    monthly: null,
    credits: quota.credits,
    ordinary_usage_allowed: quota.ordinary_usage_allowed,
    rate_limit_reached_type: quota.rate_limit_reached_type,
    source: quota.source,
  };
}

function normalizeGrokQuota(quota: GrokQuotaSnapshot): NormalizedSubscriptionQuota {
  const hasWindowData =
    quota.remaining_pct !== null || quota.used_pct !== null || quota.resets_at !== null;
  const cycleWindow: SubscriptionQuotaWindow | null = hasWindowData
    ? {
        remaining_pct: quota.remaining_pct,
        used_pct: quota.used_pct,
        reset_at: quota.resets_at,
      }
    : null;

  return {
    observed_at: quota.observed_at,
    five_hour: null,
    weekly: quota.billing_cycle === "weekly" ? cycleWindow : null,
    monthly: quota.billing_cycle === "monthly" ? cycleWindow : null,
    billing_cycle: quota.billing_cycle,
    balance_exhausted: quota.balance_exhausted,
    remaining_pct: quota.remaining_pct,
    used_pct: quota.used_pct,
    reset_at: quota.resets_at,
    remaining_usd: quota.remaining_usd,
    limit_usd: quota.limit_usd,
    detail_code: quota.detail_code,
    source: quota.source,
  };
}

function normalizeAgyQuota(quota: AgyQuotaSnapshot): NormalizedSubscriptionQuota {
  const fiveHour: SubscriptionQuotaWindow | null =
    quota.five_hour_remaining_pct !== null || quota.five_hour_reset_at !== null
      ? {
          remaining_pct: quota.five_hour_remaining_pct,
          used_pct:
            quota.five_hour_remaining_pct !== null
              ? Math.max(0, Math.min(100, roundTenth(100 - quota.five_hour_remaining_pct)))
              : null,
          reset_at: quota.five_hour_reset_at,
        }
      : null;
  const weekly: SubscriptionQuotaWindow | null =
    quota.weekly_remaining_pct !== null || quota.weekly_reset_at !== null
      ? {
          remaining_pct: quota.weekly_remaining_pct,
          used_pct:
            quota.weekly_remaining_pct !== null
              ? Math.max(0, Math.min(100, roundTenth(100 - quota.weekly_remaining_pct)))
              : null,
          reset_at: quota.weekly_reset_at,
        }
      : null;

  return {
    observed_at: quota.observed_at,
    five_hour: fiveHour,
    weekly,
    monthly: null,
    groups: quota.groups,
    active_group: quota.active_group,
  };
}

function deriveOpenAiStatus(
  loginState: CodexLoginState | null | undefined,
  quota: CodexQuotaSnapshot | null,
): SubscriptionAccountStatus {
  if (loginState === "expired") return "error";
  if (quota) {
    if (
      quota.ordinary_usage_allowed === false
      || (quota.five_hour_remaining_pct !== null && quota.five_hour_remaining_pct <= 0)
      || (quota.weekly_remaining_pct !== null && quota.weekly_remaining_pct <= 0)
    ) {
      return "exhausted";
    }
    return "ok";
  }
  return "unknown";
}

function deriveGrokStatus(
  loginState: GrokLoginState | null | undefined,
  quota: GrokQuotaSnapshot | null,
): SubscriptionAccountStatus {
  if (quota) {
    if (
      quota.status === "exhausted"
      || quota.balance_exhausted
      || (quota.remaining_pct !== null && quota.remaining_pct <= 0)
    ) {
      return "exhausted";
    }
    if (quota.status === "ok") return "ok";
  }
  if (loginState === "expired") return "error";
  return "unknown";
}

function deriveAgyStatus(quota: AgyQuotaSnapshot | null): SubscriptionAccountStatus {
  if (!quota) return "unknown";
  if (quota.status === "unavailable") return "error";
  if (quota.status === "ok") {
    if (
      (quota.five_hour_remaining_pct !== null && quota.five_hour_remaining_pct <= 0)
      || (quota.weekly_remaining_pct !== null && quota.weekly_remaining_pct <= 0)
    ) {
      return "exhausted";
    }
    return "ok";
  }
  return "unknown";
}

/**
 * Pure extractor: turns a raw/parsed `nodes.config_snapshot` object into 0–3
 * double-sanitized subscription account reports (OpenAI / Grok / Antigravity).
 */
export function extractSubscriptionReportsFromSnapshot(
  snapshot: unknown,
  observedFallbackIso?: string,
): ExtractedSubscriptionReport[] {
  if (!isPlainObject(snapshot)) return [];
  const fallbackIso = toCanonicalIso(observedFallbackIso, new Date().toISOString());
  const out: ExtractedSubscriptionReport[] = [];

  // 1. OpenAI (Codex)
  const codexProj = sanitizeCodexLoginProjection(snapshot);
  const codexQuota = sanitizeCodexQuotaForSnapshot(snapshot);
  const codexState = codexProj.codex_login_state;
  const codexLabel = maskCodexAccount(codexProj.codex_account);
  if (codexState === "needs_login") {
    out.push({
      provider: "openai",
      needsLoginOnly: true,
      accountLabel: null,
      planType: null,
      loginState: "needs_login",
      status: "unknown",
      hasQuota: false,
      quota: emptyQuota(),
      observedAt: fallbackIso,
    });
  } else if (codexState === "logged_in" || codexState === "expired" || codexQuota !== null || codexLabel !== null) {
    const loginState: SubscriptionLoginState = codexState ?? "logged_in";
    const hasQuota = codexQuota !== null;
    out.push({
      provider: "openai",
      needsLoginOnly: false,
      accountLabel: codexLabel,
      planType: cleanPlanType(codexQuota?.plan_type),
      loginState,
      status: deriveOpenAiStatus(codexState, codexQuota),
      hasQuota,
      quota: codexQuota ? normalizeCodexQuota(codexQuota) : emptyQuota(),
      observedAt: codexQuota?.observed_at ?? fallbackIso,
    });
  }

  // 2. Grok
  const grokProj = sanitizeGrokLoginProjection(snapshot);
  const grokQuota = sanitizeGrokQuotaForSnapshot(snapshot);
  const grokState = grokProj.grok_login_state;
  const grokLabel = maskGrokAccount(grokProj.grok_account);
  if (grokState === "needs_login") {
    out.push({
      provider: "grok",
      needsLoginOnly: true,
      accountLabel: null,
      planType: null,
      loginState: "needs_login",
      status: "unknown",
      hasQuota: false,
      quota: emptyQuota(),
      observedAt: fallbackIso,
    });
  } else if (grokState === "logged_in" || grokState === "expired" || grokQuota !== null || grokLabel !== null) {
    const loginState: SubscriptionLoginState = grokState ?? "logged_in";
    const hasQuota = grokQuota !== null;
    out.push({
      provider: "grok",
      needsLoginOnly: false,
      accountLabel: grokLabel,
      planType: cleanPlanType(grokQuota?.billing_cycle),
      loginState,
      status: deriveGrokStatus(grokState, grokQuota),
      hasQuota,
      quota: grokQuota ? normalizeGrokQuota(grokQuota) : emptyQuota(),
      observedAt: grokQuota?.observed_at ?? fallbackIso,
    });
  }

  // 3. Antigravity (AGY)
  const rawAgyState = snapshot.agy_login_state;
  const agyState: SubscriptionLoginState | undefined =
    rawAgyState === "logged_in" || rawAgyState === "needs_login" || rawAgyState === "unknown"
      ? rawAgyState
      : undefined;
  const agyQuota = sanitizeAgyQuota(snapshot.agy_quota);
  const agyLabel = maskAgyAccount(agyQuota?.account ?? snapshot.agy_account);
  if (agyState === "needs_login" || agyQuota?.status === "needs_login") {
    out.push({
      provider: "antigravity",
      needsLoginOnly: true,
      accountLabel: null,
      planType: null,
      loginState: "needs_login",
      status: "unknown",
      hasQuota: false,
      quota: emptyQuota(),
      observedAt: agyQuota?.observed_at ?? fallbackIso,
    });
  } else if (
    agyState === "logged_in"
    || agyQuota?.status === "ok"
    || (agyQuota?.status === "unavailable" && agyLabel !== null)
  ) {
    const loginState: SubscriptionLoginState = agyState === "unknown" && agyQuota?.status === "ok"
      ? "logged_in"
      : (agyState ?? (agyQuota?.status === "ok" ? "logged_in" : "unknown"));
    const hasQuota = agyQuota !== null && (agyQuota.status === "ok" || agyQuota.status === "unavailable");
    out.push({
      provider: "antigravity",
      needsLoginOnly: false,
      accountLabel: agyLabel,
      planType: null,
      loginState,
      status: deriveAgyStatus(agyQuota),
      hasQuota,
      quota: agyQuota ? normalizeAgyQuota(agyQuota) : emptyQuota(),
      observedAt: agyQuota?.observed_at ?? fallbackIso,
    });
  }

  return out;
}

function sanitizeStoredWindow(raw: unknown): SubscriptionQuotaWindow | null {
  if (!isPlainObject(raw)) return null;
  const rem =
    typeof raw.remaining_pct === "number" && Number.isFinite(raw.remaining_pct) && raw.remaining_pct >= 0 && raw.remaining_pct <= 100
      ? roundTenth(raw.remaining_pct)
      : null;
  const used =
    typeof raw.used_pct === "number" && Number.isFinite(raw.used_pct) && raw.used_pct >= 0 && raw.used_pct <= 100
      ? roundTenth(raw.used_pct)
      : null;
  const resetAt = typeof raw.reset_at === "string" && parseHubTimestampMs(raw.reset_at) > 0
    ? new Date(parseHubTimestampMs(raw.reset_at)).toISOString()
    : null;
  if (rem === null && used === null && resetAt === null) return null;
  return { remaining_pct: rem, used_pct: used, reset_at: resetAt };
}

/**
 * Defense-in-depth read parser for `hub_subscription_accounts.quota_json`.
 * Strictly projects whitelisted structured fields and drops any unknown/corrupted keys.
 */
export function parseStoredSubscriptionQuota(rawJson: string | null | undefined): NormalizedSubscriptionQuota {
  if (!rawJson) return emptyQuota();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return emptyQuota();
  }
  if (!isPlainObject(parsed)) return emptyQuota();

  const observedAt =
    typeof parsed.observed_at === "string" && parseHubTimestampMs(parsed.observed_at) > 0
      ? new Date(parseHubTimestampMs(parsed.observed_at)).toISOString()
      : null;

  const out: NormalizedSubscriptionQuota = {
    observed_at: observedAt,
    five_hour: sanitizeStoredWindow(parsed.five_hour),
    weekly: sanitizeStoredWindow(parsed.weekly),
    monthly: sanitizeStoredWindow(parsed.monthly),
  };

  if (parsed.credits === null) {
    out.credits = null;
  } else if (
    isPlainObject(parsed.credits)
    && typeof parsed.credits.has_credits === "boolean"
    && typeof parsed.credits.unlimited === "boolean"
  ) {
    const rawBal = typeof parsed.credits.balance === "string" ? parsed.credits.balance.trim() : "";
    const bal =
      rawBal.length > 0
      && rawBal.length <= 32
      && !/[\u0000-\u001f\u007f]/.test(rawBal)
      && !/\S+@\S+\.\S+/.test(rawBal)
        ? rawBal
        : null;
    out.credits = {
      has_credits: parsed.credits.has_credits,
      unlimited: parsed.credits.unlimited,
      balance: bal,
    };
  }
  if (typeof parsed.ordinary_usage_allowed === "boolean" || parsed.ordinary_usage_allowed === null) {
    out.ordinary_usage_allowed = parsed.ordinary_usage_allowed;
  }
  if (typeof parsed.rate_limit_reached_type === "string" && /^[a-z0-9_]{1,64}$/.test(parsed.rate_limit_reached_type)) {
    out.rate_limit_reached_type = parsed.rate_limit_reached_type;
  } else if (parsed.rate_limit_reached_type === null) {
    out.rate_limit_reached_type = null;
  }
  if (parsed.billing_cycle === "weekly" || parsed.billing_cycle === "monthly" || parsed.billing_cycle === null) {
    out.billing_cycle = parsed.billing_cycle;
  }
  if (typeof parsed.balance_exhausted === "boolean") {
    out.balance_exhausted = parsed.balance_exhausted;
  }
  if (typeof parsed.remaining_pct === "number" && Number.isFinite(parsed.remaining_pct) && parsed.remaining_pct >= 0 && parsed.remaining_pct <= 100) {
    out.remaining_pct = roundTenth(parsed.remaining_pct);
  } else if (parsed.remaining_pct === null) {
    out.remaining_pct = null;
  }
  if (typeof parsed.used_pct === "number" && Number.isFinite(parsed.used_pct) && parsed.used_pct >= 0 && parsed.used_pct <= 100) {
    out.used_pct = roundTenth(parsed.used_pct);
  } else if (parsed.used_pct === null) {
    out.used_pct = null;
  }
  if (typeof parsed.reset_at === "string" && parseHubTimestampMs(parsed.reset_at) > 0) {
    out.reset_at = new Date(parseHubTimestampMs(parsed.reset_at)).toISOString();
  } else if (parsed.reset_at === null) {
    out.reset_at = null;
  }
  if (typeof parsed.remaining_usd === "number" && Number.isFinite(parsed.remaining_usd) && parsed.remaining_usd >= 0) {
    out.remaining_usd = parsed.remaining_usd;
  } else if (parsed.remaining_usd === null) {
    out.remaining_usd = null;
  }
  if (typeof parsed.limit_usd === "number" && Number.isFinite(parsed.limit_usd) && parsed.limit_usd >= 0) {
    out.limit_usd = parsed.limit_usd;
  } else if (parsed.limit_usd === null) {
    out.limit_usd = null;
  }
  if (parsed.detail_code === "http_402_balance_exhausted" || parsed.detail_code === null) {
    out.detail_code = parsed.detail_code;
  }
  if (Array.isArray(parsed.groups)) {
    const cleanAgy = sanitizeAgyQuota({
      status: "ok",
      observed_at: observedAt ?? "2026-01-01T00:00:00.000Z",
      groups: parsed.groups,
      active_group: typeof parsed.active_group === "string" ? parsed.active_group : null,
    });
    if (cleanAgy) {
      out.groups = cleanAgy.groups;
      out.active_group = cleanAgy.active_group;
    } else {
      out.groups = [];
      out.active_group = null;
    }
  }
  if (typeof parsed.source === "string" && /^[a-z0-9_]{1,48}$/.test(parsed.source)) {
    out.source = parsed.source;
  }

  return out;
}

export function isLowQuotaSubscription(
  status: SubscriptionAccountStatus,
  quota: NormalizedSubscriptionQuota,
): boolean {
  if (status === "exhausted") return true;
  if (quota.balance_exhausted === true) return true;
  if (quota.ordinary_usage_allowed === false) return true;
  const pcts = [
    quota.five_hour?.remaining_pct,
    quota.weekly?.remaining_pct,
    quota.monthly?.remaining_pct,
    quota.remaining_pct,
  ];
  return pcts.some((p) => typeof p === "number" && Number.isFinite(p) && p <= LOW_QUOTA_THRESHOLD_PCT);
}

function shouldAcceptIncomingQuota(
  existingQuota: NormalizedSubscriptionQuota,
  existingStatus: SubscriptionAccountStatus,
  existingLastObservedAt: string,
  incomingHasQuota: boolean,
  incomingObservedAt: string,
): boolean {
  if (!incomingHasQuota) return false;
  if (!existingQuota.observed_at) return true;
  const watermark = existingStatus === "error"
    ? maxIso(existingQuota.observed_at, existingLastObservedAt)
    : existingQuota.observed_at;
  return parseHubTimestampMs(incomingObservedAt) >= parseHubTimestampMs(watermark);
}

function findExistingAccountByKey(
  networkId: string,
  provider: SubscriptionProvider,
  accountKey: string,
): AccountDbRow | null {
  return db.get<AccountDbRow>(
    `SELECT id, network_id, provider, account_key, account_label, plan_type, quota_json, status,
            first_seen_at, last_observed_at, updated_at
       FROM hub_subscription_accounts
      WHERE network_id = ?1 AND provider = ?2 AND account_key = ?3`,
    networkId,
    provider,
    accountKey,
  ) ?? null;
}

function isSubscriptionAccountDeleted(
  networkId: string,
  provider: SubscriptionProvider,
  accountKey: string,
): boolean {
  const row = db.get<{ deleted_at: string }>(
    `SELECT deleted_at FROM hub_subscription_account_deletions
      WHERE network_id = ?1 AND provider = ?2 AND account_key = ?3`,
    networkId,
    provider,
    accountKey,
  );
  return !!row;
}

function findNodeLinkedAccountsForProvider(
  networkId: string,
  provider: SubscriptionProvider,
  nodeId: string,
): AccountDbRow[] {
  return db.all<AccountDbRow>(
    `SELECT a.id, a.network_id, a.provider, a.account_key, a.account_label, a.plan_type,
            a.quota_json, a.status, a.first_seen_at, a.last_observed_at, a.updated_at
       FROM hub_subscription_accounts a
       JOIN hub_subscription_account_nodes n ON n.account_id = a.id
      WHERE a.network_id = ?1 AND a.provider = ?2 AND n.node_id = ?3
      ORDER BY a.last_observed_at DESC, a.id ASC`,
    networkId,
    provider,
    nodeId,
  );
}

function upsertAccountNodeLink(params: {
  accountId: string;
  nodeId: string;
  networkId: string;
  nodeAlias: string;
  loginState: SubscriptionLoginState;
  observedAt: string;
  nowIso: string;
}): void {
  const existing = db.get<{ last_observed_at: string }>(
    `SELECT last_observed_at FROM hub_subscription_account_nodes WHERE account_id = ?1 AND node_id = ?2`,
    params.accountId,
    params.nodeId,
  );
  const nextObserved = existing ? maxIso(existing.last_observed_at, params.observedAt) : params.observedAt;
  db.run(
    `INSERT INTO hub_subscription_account_nodes (
       account_id, node_id, network_id, node_alias, login_state, last_observed_at, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(account_id, node_id) DO UPDATE SET
       network_id = ?3,
       node_alias = ?4,
       login_state = ?5,
       last_observed_at = ?6,
       updated_at = ?7`,
    [
      params.accountId,
      params.nodeId,
      params.networkId,
      params.nodeAlias,
      params.loginState,
      nextObserved,
      params.nowIso,
    ],
  );
}

function applySingleSubscriptionReport(params: {
  networkId: string;
  nodeId: string;
  nodeAlias: string;
  report: ExtractedSubscriptionReport;
  nowIso: string;
}): boolean {
  const { networkId, nodeId, nodeAlias, report, nowIso } = params;
  const linked = findNodeLinkedAccountsForProvider(networkId, report.provider, nodeId);

  // Explicit needs_login: never register a new account; only mark existing link(s) as needs_login.
  if (report.needsLoginOnly) {
    for (const row of linked) {
      db.run(
        `UPDATE hub_subscription_account_nodes
            SET node_alias = ?1, login_state = 'needs_login', updated_at = ?2
          WHERE account_id = ?3 AND node_id = ?4`,
        [nodeAlias, nowIso, row.id, nodeId],
      );
    }
    return linked.length > 0;
  }

  const fallbackKey = makeFallbackKey(nodeId);
  const fallbackRow = findExistingAccountByKey(networkId, report.provider, fallbackKey);

  // Determine target account row:
  //   1. If masked label is present -> target key is `acct:<lower>`.
  //      - Respect persistent deletion tombstones first: never resurrect a deleted account
  //        (including when a legacy `node:<nodeId>` fallback later reveals a deleted account).
  //      - If a `node:<nodeId>` fallback row exists:
  //          * if `acct:<lower>` doesn't exist yet -> upgrade fallback row IN-PLACE (keeps id + first_seen_at).
  //          * if `acct:<lower>` already exists -> merge fallback row into real row & delete empty fallback row.
  //   2. If masked label is absent (legacy/partial heartbeat):
  //      - If this node is ALREADY bound to a real `acct:...` row for this provider -> keep updating that row
  //        so a transient omitted account field never creates a duplicate fallback row.
  //      - Otherwise use fallback key `node:<nodeId>` (skipping if `node:<nodeId>` was deleted).
  let targetRow: AccountDbRow | null = null;
  let targetKey = "";
  let targetLabel = "";

  if (report.accountLabel) {
    targetKey = makeAccountKey(report.accountLabel);
    targetLabel = report.accountLabel;

    if (isSubscriptionAccountDeleted(networkId, report.provider, targetKey)) {
      if (fallbackRow) {
        db.run(`DELETE FROM hub_subscription_account_nodes WHERE account_id = ?1`, [fallbackRow.id]);
        db.run(`DELETE FROM hub_subscription_accounts WHERE id = ?1`, [fallbackRow.id]);
      }
      for (const oldRow of linked) {
        if (!fallbackRow || oldRow.id !== fallbackRow.id) {
          db.run(
            `DELETE FROM hub_subscription_account_nodes WHERE account_id = ?1 AND node_id = ?2`,
            [oldRow.id, nodeId],
          );
        }
      }
      return false;
    }

    const realRow = findExistingAccountByKey(networkId, report.provider, targetKey);

    if (fallbackRow && !realRow) {
      // Smooth in-place upgrade from legacy `node:<nodeId>` to `acct:<masked>`.
      db.run(
        `UPDATE hub_subscription_accounts
            SET account_key = ?1, account_label = ?2, updated_at = ?3
          WHERE id = ?4`,
        [targetKey, targetLabel, nowIso, fallbackRow.id],
      );
      targetRow = {
        ...fallbackRow,
        account_key: targetKey,
        account_label: targetLabel,
        updated_at: nowIso,
      };
    } else if (fallbackRow && realRow && fallbackRow.id !== realRow.id) {
      // Merge legacy fallback row into already-existing shared real account row.
      const mergedFirstSeen = minIso(realRow.first_seen_at, fallbackRow.first_seen_at);
      const realQuota = parseStoredSubscriptionQuota(realRow.quota_json);
      const fbQuota = parseStoredSubscriptionQuota(fallbackRow.quota_json);
      let mergedQuotaJson = realRow.quota_json;
      let mergedStatus = normalizeStatus(realRow.status);
      let mergedPlan = realRow.plan_type ?? fallbackRow.plan_type;
      let mergedLastObserved = realRow.last_observed_at;

      if (
        fbQuota.observed_at
        && shouldAcceptIncomingQuota(
          realQuota,
          normalizeStatus(realRow.status),
          realRow.last_observed_at,
          true,
          fbQuota.observed_at,
        )
      ) {
        mergedQuotaJson = fallbackRow.quota_json;
        mergedStatus = normalizeStatus(fallbackRow.status);
        mergedPlan = fallbackRow.plan_type ?? realRow.plan_type;
        mergedLastObserved = maxIso(realRow.last_observed_at, fallbackRow.last_observed_at);
      }

      db.run(
        `UPDATE hub_subscription_accounts
            SET first_seen_at = ?1, plan_type = ?2, quota_json = ?3, status = ?4,
                last_observed_at = ?5, updated_at = ?6
          WHERE id = ?7`,
        [mergedFirstSeen, mergedPlan, mergedQuotaJson, mergedStatus, mergedLastObserved, nowIso, realRow.id],
      );
      // Re-home any node links from fallbackRow onto realRow and remove the obsolete fallback row.
      const fbLinks = db.all<AccountNodeDbRow>(
        `SELECT account_id, node_id, network_id, node_alias, login_state, last_observed_at, updated_at
           FROM hub_subscription_account_nodes WHERE account_id = ?1`,
        fallbackRow.id,
      );
      for (const fl of fbLinks) {
        upsertAccountNodeLink({
          accountId: realRow.id,
          nodeId: fl.node_id,
          networkId: fl.network_id,
          nodeAlias: fl.node_alias,
          loginState: normalizeLoginState(fl.login_state),
          observedAt: fl.last_observed_at,
          nowIso,
        });
      }
      db.run(`DELETE FROM hub_subscription_account_nodes WHERE account_id = ?1`, [fallbackRow.id]);
      db.run(`DELETE FROM hub_subscription_accounts WHERE id = ?1`, [fallbackRow.id]);

      targetRow = {
        ...realRow,
        first_seen_at: mergedFirstSeen,
        plan_type: mergedPlan,
        quota_json: mergedQuotaJson,
        status: mergedStatus,
        last_observed_at: mergedLastObserved,
        updated_at: nowIso,
      };
    } else {
      targetRow = realRow;
    }
  } else {
    const existingRealLink = linked.find((row) => row.account_key.startsWith(ACCOUNT_KEY_PREFIX));
    if (existingRealLink) {
      if (isSubscriptionAccountDeleted(networkId, report.provider, existingRealLink.account_key)) {
        return false;
      }
      targetRow = existingRealLink;
      targetKey = existingRealLink.account_key;
      targetLabel = existingRealLink.account_label;
    } else {
      if (isSubscriptionAccountDeleted(networkId, report.provider, fallbackKey)) {
        return false;
      }
      targetRow = fallbackRow;
      targetKey = fallbackKey;
      targetLabel = "";
    }
  }

  let accountId: string;
  if (!targetRow) {
    accountId = `sub_${uuidv4().replace(/-/g, "")}`;
    const quotaJson = JSON.stringify(report.quota);
    db.run(
      `INSERT INTO hub_subscription_accounts (
         id, network_id, provider, account_key, account_label, plan_type,
         quota_json, status, first_seen_at, last_observed_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      [
        accountId,
        networkId,
        report.provider,
        targetKey,
        targetLabel,
        report.planType,
        quotaJson,
        report.status,
        report.observedAt,
        report.observedAt,
        nowIso,
      ],
    );
  } else {
    accountId = targetRow.id;
    const existingQuota = parseStoredSubscriptionQuota(targetRow.quota_json);
    const acceptQuota = shouldAcceptIncomingQuota(
      existingQuota,
      normalizeStatus(targetRow.status),
      targetRow.last_observed_at,
      report.hasQuota,
      report.observedAt,
    );

    let nextQuotaJson = targetRow.quota_json;
    let nextStatus = normalizeStatus(targetRow.status);
    let nextPlan = targetRow.plan_type;
    let nextLastObserved = targetRow.last_observed_at;
    const nextFirstSeen = minIso(targetRow.first_seen_at, report.observedAt);
    const nextLabel = targetLabel || targetRow.account_label;

    if (acceptQuota) {
      // Preserve last known quota metrics (with their original honest quota.observed_at)
      // when an AGY probe temporarily returns `unavailable` (`status === "error"`).
      const preservePriorQuotaOnError =
        report.provider === "antigravity"
        && report.status === "error"
        && existingQuota.observed_at !== null;
      if (!preservePriorQuotaOnError) {
        nextQuotaJson = JSON.stringify(report.quota);
      }
      nextStatus = report.status;
      nextPlan = report.planType ?? targetRow.plan_type;
      nextLastObserved = maxIso(targetRow.last_observed_at, report.observedAt);
    } else {
      if (!nextPlan && report.planType) nextPlan = report.planType;
      // If no quota exists yet, allow login state transitions (e.g. expired -> error)
      // and advance last_observed_at monotonically.
      if (!existingQuota.observed_at) {
        if (report.status !== "unknown") nextStatus = report.status;
        nextLastObserved = maxIso(targetRow.last_observed_at, report.observedAt);
      }
    }

    db.run(
      `UPDATE hub_subscription_accounts
          SET account_label = ?1,
              plan_type = ?2,
              quota_json = ?3,
              status = ?4,
              first_seen_at = ?5,
              last_observed_at = ?6,
              updated_at = ?7
        WHERE id = ?8`,
      [
        nextLabel,
        nextPlan,
        nextQuotaJson,
        nextStatus,
        nextFirstSeen,
        nextLastObserved,
        nowIso,
        accountId,
      ],
    );
  }

  // If this node previously pointed to a DIFFERENT account for the same (network_id, provider),
  // detach the old node link while preserving the historical account record in hub_subscription_accounts.
  for (const oldRow of linked) {
    if (oldRow.id !== accountId) {
      db.run(
        `DELETE FROM hub_subscription_account_nodes WHERE account_id = ?1 AND node_id = ?2`,
        [oldRow.id, nodeId],
      );
    }
  }

  upsertAccountNodeLink({
    accountId,
    nodeId,
    networkId,
    nodeAlias,
    loginState: report.loginState,
    observedAt: report.observedAt,
    nowIso,
  });
  return true;
}

function recordNodeSubscriptionSnapshotsInTx(input: {
  networkId: string | null | undefined;
  nodeId: string;
  alias?: string | null;
  snapshot: unknown;
  observedFallbackIso?: string;
}): number {
  const networkId = typeof input.networkId === "string" && input.networkId.trim()
    ? input.networkId.trim()
    : null;
  if (!networkId || !input.nodeId) return 0;

  const reports = extractSubscriptionReportsFromSnapshot(input.snapshot, input.observedFallbackIso);
  if (reports.length === 0) return 0;

  const nodeAlias = cleanNodeAlias(input.alias, input.nodeId);
  const nowIso = new Date().toISOString();

  let recorded = 0;
  for (const report of reports) {
    if (applySingleSubscriptionReport({
      networkId,
      nodeId: input.nodeId,
      nodeAlias,
      report,
      nowIso,
    })) {
      recorded += 1;
    }
  }

  return recorded;
}

/**
 * Idempotently records/aggregates any logged-in OpenAI / Grok / Antigravity subscription
 * accounts present in a node's `config_snapshot`. Safe to call inside `upsertNodeIdentity`
 * (report_status heartbeat path) or during snapshot backfill.
 */
export function recordNodeSubscriptionSnapshots(input: {
  networkId: string | null | undefined;
  nodeId: string;
  alias?: string | null;
  snapshot: unknown;
  observedFallbackIso?: string;
}): number {
  return db.transaction(() => recordNodeSubscriptionSnapshotsInTx(input));
}

/**
 * Idempotently backfills `hub_subscription_accounts` from existing `nodes.config_snapshot`
 * rows so pre-existing nodes immediately appear on Hub upgrade without waiting for new heartbeats.
 */
export function backfillSubscriptionAccountsFromNodes(networkId?: string): number {
  const rows = networkId
    ? db.all<{
        node_id: string;
        alias: string | null;
        node_name: string | null;
        network_id: string | null;
        config_snapshot: string | null;
        updated_at: string | null;
      }>(
        `SELECT node_id, alias, node_name, network_id, config_snapshot, updated_at
           FROM nodes
          WHERE network_id = ?1 AND config_snapshot IS NOT NULL`,
        networkId,
      )
    : db.all<{
        node_id: string;
        alias: string | null;
        node_name: string | null;
        network_id: string | null;
        config_snapshot: string | null;
        updated_at: string | null;
      }>(
        `SELECT node_id, alias, node_name, network_id, config_snapshot, updated_at
           FROM nodes
          WHERE network_id IS NOT NULL AND config_snapshot IS NOT NULL`,
      );

  let recorded = 0;
  db.transaction(() => {
    for (const row of rows) {
      if (!row.network_id || !row.config_snapshot) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.config_snapshot);
      } catch {
        continue;
      }
      recorded += recordNodeSubscriptionSnapshotsInTx({
        networkId: row.network_id,
        nodeId: row.node_id,
        alias: row.alias || row.node_name || row.node_id,
        snapshot: parsed,
        observedFallbackIso: row.updated_at ?? undefined,
      });
    }
  });

  if (networkId) backfilledNetworks.add(networkId);
  return recorded;
}

export function resetSubscriptionBackfillStateForTests(): void {
  backfilledNetworks.clear();
}

export function getSubscriptionAccountMeta(
  accountId: string,
): { id: string; network_id: string; provider: string; account_key: string } | null {
  return db.get<{ id: string; network_id: string; provider: string; account_key: string }>(
    `SELECT id, network_id, provider, account_key FROM hub_subscription_accounts WHERE id = ?1`,
    accountId,
  ) ?? null;
}

/**
 * Lists unified subscription accounts for a network (optionally filtered by provider),
 * enriched with live node online/offline status from `sessions` + `nodes`.
 */
export function listHubSubscriptionAccounts(opts: {
  networkId: string;
  provider?: SubscriptionProvider | null;
  nowMs?: number;
}): HubSubscriptionAccountsResponse {
  const { networkId, provider } = opts;
  const nowMs = opts.nowMs ?? Date.now();

  if (!backfilledNetworks.has(networkId)) {
    try {
      backfillSubscriptionAccountsFromNodes(networkId);
    } catch {
      backfilledNetworks.add(networkId);
    }
  }

  const accountRows = provider
    ? db.all<AccountDbRow>(
        `SELECT id, network_id, provider, account_key, account_label, plan_type, quota_json, status,
                first_seen_at, last_observed_at, updated_at
           FROM hub_subscription_accounts
          WHERE network_id = ?1 AND provider = ?2
          ORDER BY last_observed_at DESC, provider ASC, account_key ASC, id ASC`,
        networkId,
        provider,
      )
    : db.all<AccountDbRow>(
        `SELECT id, network_id, provider, account_key, account_label, plan_type, quota_json, status,
                first_seen_at, last_observed_at, updated_at
           FROM hub_subscription_accounts
          WHERE network_id = ?1
          ORDER BY last_observed_at DESC, provider ASC, account_key ASC, id ASC`,
        networkId,
      );

  const accountIds = accountRows.map((r) => r.id);
  const linksByAccount = new Map<string, AccountNodeDbRow[]>();
  const linkedNodeIds = new Set<string>();

  for (let i = 0; i < accountIds.length; i += 500) {
    const chunk = accountIds.slice(i, i + 500);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(", ");
    const links = db.all<AccountNodeDbRow>(
      `SELECT account_id, node_id, network_id, node_alias, login_state, last_observed_at, updated_at
         FROM hub_subscription_account_nodes
        WHERE account_id IN (${placeholders})`,
      ...chunk,
    );
    for (const link of links) {
      const list = linksByAccount.get(link.account_id) ?? [];
      list.push(link);
      linksByAccount.set(link.account_id, list);
      linkedNodeIds.add(link.node_id);
    }
  }

  const nodeIds = [...linkedNodeIds];
  const nodeMetaById = new Map<string, { alias: string | null; lifecycle_state: string | null }>();
  const latestSessionByNode = new Map<string, { alias: string | null; status: string | null; last_seen_at: string | null }>();

  for (let i = 0; i < nodeIds.length; i += 500) {
    const chunk = nodeIds.slice(i, i + 500);
    const nodePlaceholders = chunk.map((_, idx) => `?${idx + 2}`).join(", ");

    const nodeRows = db.all<{ node_id: string; alias: string | null; lifecycle_state: string | null }>(
      `SELECT node_id, alias, lifecycle_state
         FROM nodes
        WHERE network_id = ?1 AND node_id IN (${nodePlaceholders})`,
      networkId,
      ...chunk,
    );
    for (const nr of nodeRows) {
      nodeMetaById.set(nr.node_id, { alias: nr.alias, lifecycle_state: nr.lifecycle_state });
    }

    const sessionRows = db.all<{
      node_id: string | null;
      alias: string | null;
      status: string | null;
      last_seen_at: string | null;
      updated_at: string | null;
    }>(
      `SELECT node_id, alias, status, last_seen_at, updated_at
         FROM sessions
        WHERE network_id = ?1 AND node_id IN (${nodePlaceholders})
        ORDER BY last_seen_at DESC, updated_at DESC`,
      networkId,
      ...chunk,
    );
    for (const sr of sessionRows) {
      if (!sr.node_id) continue;
      if (!latestSessionByNode.has(sr.node_id)) {
        latestSessionByNode.set(sr.node_id, {
          alias: sr.alias,
          status: sr.status,
          last_seen_at: sr.last_seen_at ?? sr.updated_at,
        });
      }
    }
  }

  const summary: HubSubscriptionAccountsSummary = {
    total_accounts: 0,
    by_provider: {
      openai: 0,
      grok: 0,
      antigravity: 0,
    },
    low_quota_count: 0,
  };

  const accounts: HubSubscriptionAccountItem[] = [];

  for (const row of accountRows) {
    const prov = parseSubscriptionProvider(row.provider);
    if (!prov) continue;

    // Defense-in-depth re-masking on read so plaintext emails/tokens can NEVER exit the API.
    const maskedLabel = row.account_label ? maskSubscriptionAccountLabel(prov, row.account_label) : null;
    const isFallback = row.account_key.startsWith(FALLBACK_KEY_PREFIX);
    const safeAccountKey = isFallback
      ? row.account_key
      : (maskedLabel ? makeAccountKey(maskedLabel) : `${ACCOUNT_KEY_PREFIX}redacted`);

    const quota = parseStoredSubscriptionQuota(row.quota_json);
    const status = normalizeStatus(row.status);
    const lowQuota = isLowQuotaSubscription(status, quota);

    const rawLinks = linksByAccount.get(row.id) ?? [];
    const nodes: SubscriptionAccountNodeItem[] = rawLinks.map((link) => {
      const nodeMeta = nodeMetaById.get(link.node_id);
      const session = latestSessionByNode.get(link.node_id);
      const alias = cleanNodeAlias(session?.alias || nodeMeta?.alias || link.node_alias, link.node_id);
      const rawSessionStatus = String(session?.status || "").trim().toLowerCase();
      const lifecycle = String(nodeMeta?.lifecycle_state || "").trim().toLowerCase();
      const lastSeenRaw = session?.last_seen_at ?? link.last_observed_at ?? null;
      const lastSeenMs = parseHubTimestampMs(session?.last_seen_at);
      const sessionFresh = lastSeenMs > 0 && nowMs - lastSeenMs <= SUBSCRIPTION_NODE_ONLINE_WINDOW_MS;
      const online =
        !!session
        && rawSessionStatus !== ""
        && rawSessionStatus !== "offline"
        && lifecycle !== "stopped"
        && lifecycle !== "deleted"
        && sessionFresh;

      const effectiveStatus = online ? (session!.status || "idle") : "offline";
      const lastSeenIso = lastSeenRaw && parseHubTimestampMs(lastSeenRaw) > 0
        ? new Date(parseHubTimestampMs(lastSeenRaw)).toISOString()
        : null;

      return {
        node_id: link.node_id,
        alias,
        status: effectiveStatus,
        online,
        login_state: normalizeLoginState(link.login_state),
        last_seen_at: lastSeenIso,
      };
    });

    nodes.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const aliasCmp = a.alias.localeCompare(b.alias);
      return aliasCmp !== 0 ? aliasCmp : a.node_id.localeCompare(b.node_id);
    });

    const onlineCount = nodes.filter((n) => n.online).length;

    accounts.push({
      id: row.id,
      network_id: row.network_id,
      provider: prov,
      account_key: safeAccountKey,
      account_label: maskedLabel,
      is_anonymous_fallback: isFallback,
      plan_type: cleanPlanType(row.plan_type),
      status,
      low_quota: lowQuota,
      quota,
      first_seen_at: row.first_seen_at,
      last_observed_at: row.last_observed_at,
      updated_at: row.updated_at,
      online_node_count: onlineCount,
      total_node_count: nodes.length,
      nodes,
    });

    summary.total_accounts += 1;
    summary.by_provider[prov] += 1;
    if (lowQuota) summary.low_quota_count += 1;
  }

  return {
    ok: true,
    network_id: networkId,
    summary,
    accounts,
  };
}

/**
 * Deletes a subscription account and its node bindings within the target network,
 * and persists a tombstone in `hub_subscription_account_deletions` so neither
 * subsequent `report_status` heartbeats nor post-restart snapshot backfills resurrect it.
 */
export function deleteHubSubscriptionAccount(opts: {
  networkId: string;
  accountId: string;
}): { ok: true; deleted: true; id: string; network_id: string } | { ok: false; error: "subscription_account_not_found" } {
  const existing = db.get<{ id: string; provider: string; account_key: string }>(
    `SELECT id, provider, account_key FROM hub_subscription_accounts WHERE id = ?1 AND network_id = ?2`,
    opts.accountId,
    opts.networkId,
  );
  if (!existing) {
    return { ok: false, error: "subscription_account_not_found" };
  }
  const nowIso = new Date().toISOString();
  db.transaction(() => {
    db.run(
      `INSERT INTO hub_subscription_account_deletions (network_id, provider, account_key, deleted_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(network_id, provider, account_key) DO UPDATE SET deleted_at = ?4`,
      [opts.networkId, existing.provider, existing.account_key, nowIso],
    );
    db.run(`DELETE FROM hub_subscription_account_nodes WHERE account_id = ?1`, [opts.accountId]);
    db.run(`DELETE FROM hub_subscription_accounts WHERE id = ?1 AND network_id = ?2`, [opts.accountId, opts.networkId]);
  });
  return { ok: true, deleted: true, id: opts.accountId, network_id: opts.networkId };
}
