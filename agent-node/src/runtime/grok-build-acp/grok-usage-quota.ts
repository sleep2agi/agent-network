// #6174 — Grok ACP per-turn token usage, active context occupancy, and honest
// balance/quota parsing.
//
// Real-wire protocol evidence (`docs/tests/p-grok-build-capability/t6-acp/`):
//   - `session/prompt` response `result._meta`:
//       { totalTokens, inputTokens, outputTokens, cachedReadTokens, reasoningTokens, modelId }
//   - `session/update` notifications `params._meta`:
//       { totalTokens }
//   - `session/new` / `session/load` / `_x.ai/models/update` model metadata:
//       availableModels[i]._meta.totalContextTokens (e.g. 512000)
//   - Balance exhaustion error (`acp-runner/client.ts` & `balance-hint.test.ts`):
//       JSON-RPC -32603 with `http_status: 402` or `402 Payment Required` /
//       `Grok Build usage balance exhausted`
//
// Accounting & honesty invariants:
//   - Pure numeric counters + ISO UTC timestamp + safe enum codes only; ZERO prompts,
//     URLs, credentials, or account PII.
//   - Missing context_tokens / context_limit / remaining_pct / balance_usd ALWAYS stay `null`
//     (NEVER fabricate `0` or `0%` when upstream does not provide a metric).
//   - Uncached `inputTokens = max(0, rawInputTokens - cachedReadTokens)` so prompt cache
//     reads never inflate Hub audit `total_tokens` (aligned with #3952 / #6046 / #6162).
//   - Malformed values (NaN, Infinity, negative, >100% pct, bad timestamps) are strictly
//     dropped rather than coerced to 0.

export interface GrokContextUsageSnapshot {
  observed_at: string;
  context_tokens: number | null;
  context_limit: number | null;
  session_input: number | null;
  session_output: number | null;
  session_cache_read: number | null;
  cost_usd: number | null;
}

export interface GrokTurnTokenDelta {
  modelId: string | null;
  /** Uncached input tokens for Hub audit (`max(0, rawInput - cacheRead)`). */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export interface GrokTurnUsageResult {
  turnDelta: GrokTurnTokenDelta | null;
  contextSnapshot: GrokContextUsageSnapshot | null;
}

export type GrokQuotaSource =
  | "acp_error_402"
  | "acp_billing"
  | "acp_notification"
  | "cli_usage"
  | "turn_ok";

export type GrokBillingCycle = "weekly" | "monthly";

export interface GrokQuotaSnapshot {
  status: "ok" | "exhausted" | "unknown";
  observed_at: string;
  source: GrokQuotaSource;
  /** Billing window granularity reported by `_x.ai/billing` (`WEEKLY` / `MONTHLY`), or null when unknown. */
  billing_cycle?: GrokBillingCycle | null;
  balance_exhausted: boolean;
  /** Remaining percentage in [0, 100], or null when upstream does not report it. */
  remaining_pct: number | null;
  /** Consumed percentage in [0, 100], or null when upstream does not report it. */
  used_pct: number | null;
  /** Canonical ISO-8601 UTC reset timestamp, or null when unavailable. */
  resets_at: string | null;
  /** Remaining USD balance if explicitly reported by upstream, else null. */
  remaining_usd: number | null;
  /** USD spend/credit limit if explicitly reported by upstream, else null. */
  limit_usd: number | null;
  /** Safe enum diagnostic code (never raw prose, URLs, or secrets). */
  detail_code: "http_402_balance_exhausted" | null;
}

const MAX_CONTEXT_LIMIT = 100_000_000;
const MAX_USD = 1_000_000_000;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const BALANCE_EXHAUSTED_RE = /402\s*Payment\s*Required|usage balance exhausted|账号额度耗尽/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonNegInt(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  const rounded = Math.round(raw);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function posInt(raw: unknown, max = MAX_CONTEXT_LIMIT): number | null {
  const n = nonNegInt(raw);
  return n !== null && n > 0 && n <= max ? n : null;
}

function pct(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 100) return null;
  return Math.round(raw * 10) / 10;
}

function nonNegUsd(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_USD) return null;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

function nonNegFinite(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return raw;
}

function posFinite(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  return raw;
}

function normalizeBillingCycle(raw: unknown): GrokBillingCycle | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "weekly" || norm === "usage_period_type_weekly") return "weekly";
  if (norm === "monthly" || norm === "usage_period_type_monthly") return "monthly";
  return null;
}

function canonicalIso(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Support Unix epoch seconds (< 1e12) or milliseconds (>= 1e12) within sane bounds.
    const ms = raw >= 1e12 ? raw : raw * 1000;
    if (ms < Date.UTC(2020, 0, 1) || ms > Date.UTC(2100, 0, 1)) return null;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) return null;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms) || ms < Date.UTC(2020, 0, 1) || ms > Date.UTC(2100, 0, 1)) return null;
    return new Date(ms).toISOString();
  }
  return null;
}

function sanitizeModelId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed && MODEL_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * Extract per-turn token deltas and active context occupancy from a Grok ACP
 * `session/prompt` response (`result._meta`) and optional streaming fallback
 * (`params._meta.totalTokens`) + model `totalContextTokens`.
 */
export function extractGrokPromptUsage(
  promptResponse: unknown,
  opts?: {
    fallbackTotalTokens?: number | null;
    contextLimit?: number | null;
    modelId?: string | null;
    observedAt?: string;
  },
): GrokTurnUsageResult {
  const root = asRecord(promptResponse);
  const meta = asRecord(root?._meta) ?? asRecord(asRecord(root?.result)?._meta);

  const rawTotal = nonNegInt(meta?.totalTokens ?? meta?.total_tokens);
  const rawInput = nonNegInt(meta?.inputTokens ?? meta?.input_tokens);
  const rawOutput = nonNegInt(meta?.outputTokens ?? meta?.output_tokens);
  const rawCacheRead = nonNegInt(meta?.cachedReadTokens ?? meta?.cached_read_tokens ?? meta?.cacheReadTokens);
  const rawReasoning = nonNegInt(meta?.reasoningTokens ?? meta?.reasoning_tokens);
  const fallbackTotal = nonNegInt(opts?.fallbackTotalTokens);

  const modelId = sanitizeModelId(meta?.modelId ?? meta?.model_id) ?? sanitizeModelId(opts?.modelId);
  const contextLimit = posInt(
    meta?.totalContextTokens ?? meta?.total_context_tokens ?? meta?.contextLimit ?? opts?.contextLimit,
  );

  // Active context occupancy includes cached input tokens (matching Grok's `_meta.totalTokens`
  // and Codex/OpenCode context meter semantics).
  const contextTokens = rawTotal
    ?? (rawInput !== null && rawOutput !== null ? rawInput + rawOutput : rawInput)
    ?? fallbackTotal;

  const uncachedInput = rawInput !== null
    ? Math.max(0, rawInput - (rawCacheRead ?? 0))
    : null;

  const hasDeltaCounters =
    (uncachedInput !== null && uncachedInput > 0)
    || (rawOutput !== null && rawOutput > 0)
    || (rawCacheRead !== null && rawCacheRead > 0);

  const turnDelta: GrokTurnTokenDelta | null = hasDeltaCounters
    ? {
        modelId,
        inputTokens: uncachedInput ?? 0,
        outputTokens: rawOutput ?? 0,
        cacheReadTokens: rawCacheRead ?? 0,
        reasoningTokens: rawReasoning,
        totalTokens: rawTotal,
      }
    : null;

  const hasContextMetric =
    contextTokens !== null
    || contextLimit !== null
    || uncachedInput !== null
    || rawOutput !== null
    || rawCacheRead !== null;

  const contextSnapshot: GrokContextUsageSnapshot | null = hasContextMetric
    ? {
        observed_at: opts?.observedAt ?? new Date().toISOString(),
        context_tokens: contextTokens,
        context_limit: contextLimit,
        session_input: uncachedInput,
        session_output: rawOutput,
        session_cache_read: rawCacheRead,
        cost_usd: nonNegUsd(meta?.costUsd ?? meta?.cost_usd),
      }
    : null;

  return { turnDelta, contextSnapshot };
}

/**
 * Accumulates session-level input/output/cache totals across Grok ACP turns in
 * the same session (resetting automatically when `sessionId` changes).
 */
export function createGrokSessionUsageAccumulator() {
  let activeSessionId: string | null = null;
  let sessionInput = 0;
  let sessionOutput = 0;
  let sessionCacheRead = 0;
  let hasAccumulated = false;

  return {
    reset(): void {
      activeSessionId = null;
      sessionInput = 0;
      sessionOutput = 0;
      sessionCacheRead = 0;
      hasAccumulated = false;
    },
    recordTurn(
      sessionId: string | null | undefined,
      usage: GrokTurnUsageResult | null | undefined,
    ): GrokContextUsageSnapshot | null {
      const normalizedSession = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
      if (normalizedSession && activeSessionId && normalizedSession !== activeSessionId) {
        sessionInput = 0;
        sessionOutput = 0;
        sessionCacheRead = 0;
        hasAccumulated = false;
      }
      if (normalizedSession) activeSessionId = normalizedSession;

      if (!usage) return null;
      if (usage.turnDelta) {
        sessionInput += usage.turnDelta.inputTokens;
        sessionOutput += usage.turnDelta.outputTokens;
        sessionCacheRead += usage.turnDelta.cacheReadTokens;
        hasAccumulated = true;
      }
      if (!usage.contextSnapshot) return null;
      return {
        ...usage.contextSnapshot,
        session_input: hasAccumulated ? sessionInput : usage.contextSnapshot.session_input,
        session_output: hasAccumulated ? sessionOutput : usage.contextSnapshot.session_output,
        session_cache_read: hasAccumulated ? sessionCacheRead : usage.contextSnapshot.session_cache_read,
      };
    },
  };
}

/** Detect Grok's verified HTTP 402 usage-balance-exhausted signal from any error shape. */
export function isGrokBalanceExhaustedError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "string") return BALANCE_EXHAUSTED_RE.test(error);
  if (error instanceof Error) {
    if (BALANCE_EXHAUSTED_RE.test(error.message)) return true;
    const data = (error as Error & { data?: unknown }).data;
    return isGrokBalanceExhaustedError(data);
  }
  const obj = asRecord(error);
  if (!obj) return false;
  if (obj.http_status === 402 || obj.status_code === 402 || obj.httpStatus === 402 || obj.status === 402) {
    return true;
  }
  if (typeof obj.message === "string" && BALANCE_EXHAUSTED_RE.test(obj.message)) return true;
  if (obj.data !== undefined && isGrokBalanceExhaustedError(obj.data)) return true;
  if (obj.error !== undefined && isGrokBalanceExhaustedError(obj.error)) return true;
  return false;
}

/**
 * Convert a verified 402 balance-exhausted error into an honest `GrokQuotaSnapshot`.
 * Keeps unobserved percentage/USD fields strictly `null` (never fakes `0`).
 */
export function classifyGrokBalanceError(error: unknown, nowIso?: string): GrokQuotaSnapshot | null {
  if (!isGrokBalanceExhaustedError(error)) return null;
  return {
    status: "exhausted",
    observed_at: nowIso ?? new Date().toISOString(),
    source: "acp_error_402",
    billing_cycle: null,
    balance_exhausted: true,
    remaining_pct: null,
    used_pct: null,
    resets_at: null,
    remaining_usd: null,
    limit_usd: null,
    detail_code: "http_402_balance_exhausted",
  };
}

/** Honest recovery signal when a subsequent turn succeeds (clears stale 402 state without faking numbers). */
export function buildGrokTurnOkQuotaSignal(nowIso?: string): GrokQuotaSnapshot {
  return {
    status: "ok",
    observed_at: nowIso ?? new Date().toISOString(),
    source: "turn_ok",
    billing_cycle: null,
    balance_exhausted: false,
    remaining_pct: null,
    used_pct: null,
    resets_at: null,
    remaining_usd: null,
    limit_usd: null,
    detail_code: null,
  };
}

/**
 * Strict defensive parser for structured Grok quota/balance payloads (verified against
 * Grok ACP `_x.ai/billing` -> `/billing?format=credits`, plus generic quota/usage shapes).
 *
 * Supported `_x.ai/billing` fields (real live `result.config` envelope, top-level, or nested `currentPeriod`):
 *   - `config.currentPeriod.type` (`"USAGE_PERIOD_TYPE_WEEKLY"` | `"USAGE_PERIOD_TYPE_MONTHLY"`)
 *     or `billingCycle` (`"WEEKLY"` | `"MONTHLY"`) -> `billing_cycle: "weekly" | "monthly"`
 *   - `creditUsagePercent`: consumed percentage [0, 100] -> `used_pct` & `remaining_pct = 100 - used_pct`
 *   - `billingPeriodEnd` ?? `currentPeriod.end`: ISO-8601 / Unix sec / Unix ms -> `resets_at`
 *   - `includedUsed` / `totalUsed` + `monthlyLimit` (> 0): unit-independent ratio fallback when
 *     `creditUsagePercent` is absent (never mislabels unit-less credit/cent or `prepaidBalance.val` as USD)
 *
 * Security & honesty invariants:
 *   - Strips all unknown/PII/credential/URL/history/tier fields.
 *   - Drops malformed numeric values (NaN, Infinity, negative, >100%).
 *   - Returns `null` when no valid quota/balance field is present (never fabricates 0%).
 */
export function parseGrokQuotaPayload(
  raw: unknown,
  source: "acp_billing" | "acp_notification" | "cli_usage",
  nowIso?: string,
): GrokQuotaSnapshot | null {
  const root = asRecord(raw);
  if (!root) return null;
  const unwrapped = asRecord(root.result) ?? root;
  const obj = asRecord(unwrapped.config)
    ?? asRecord(unwrapped.billing)
    ?? asRecord(unwrapped.usageLimit)
    ?? asRecord(unwrapped.usage_limit)
    ?? asRecord(unwrapped.planUsage)
    ?? asRecord(unwrapped.plan_usage)
    ?? asRecord(unwrapped.quota)
    ?? asRecord(unwrapped.balance)
    ?? asRecord(unwrapped.usage)
    ?? unwrapped;
  const period = asRecord(obj.currentPeriod)
    ?? asRecord(obj.current_period)
    ?? asRecord(unwrapped.currentPeriod)
    ?? asRecord(unwrapped.current_period);

  const pick = (...keys: string[]): unknown => {
    for (const scope of [period, obj, unwrapped]) {
      if (!scope) continue;
      for (const k of keys) {
        if (scope[k] !== undefined && scope[k] !== null) return scope[k];
      }
    }
    return undefined;
  };

  const billingCycle = normalizeBillingCycle(pick("billingCycle", "billing_cycle"))
    ?? normalizeBillingCycle(period?.type ?? period?.periodType ?? period?.period_type);

  const rawRemainingPct = pct(pick("remaining_pct", "remainingPct", "remaining_percent", "remainingPercent"));
  const explicitUsedPct = pct(
    pick(
      "creditUsagePercent",
      "credit_usage_percent",
      "used_pct",
      "usedPct",
      "used_percent",
      "usedPercent",
      "percent_used",
      "percentUsed",
    ),
  );

  // Unit-independent ratio fallback when creditUsagePercent is absent but includedUsed + cycle limit exist.
  let derivedUsedPct: number | null = null;
  if (rawRemainingPct === null && explicitUsedPct === null) {
    const usedUnits = nonNegFinite(pick("includedUsed", "included_used", "totalUsed", "total_used"));
    const limitUnits = posFinite(
      pick("monthlyLimit", "monthly_limit", "weeklyLimit", "weekly_limit", "includedLimit", "included_limit"),
    );
    if (usedUnits !== null && limitUnits !== null) {
      const clamped = Math.min(100, Math.max(0, (usedUnits / limitUnits) * 100));
      derivedUsedPct = Math.round(clamped * 10) / 10;
    }
  }

  const rawUsedPct = explicitUsedPct ?? derivedUsedPct;
  const remainingPct = rawRemainingPct ?? (rawUsedPct !== null ? Math.round((100 - rawUsedPct) * 10) / 10 : null);
  const usedPct = rawUsedPct ?? (rawRemainingPct !== null ? Math.round((100 - rawRemainingPct) * 10) / 10 : null);

  // Only populate *_usd from explicitly USD-denominated fields (never mislabel credit/cent/prepaidBalance.val as USD).
  const remainingUsd = nonNegUsd(pick("remaining_usd", "remainingUsd", "balance_usd", "balanceUsd"));
  const limitUsd = nonNegUsd(pick("limit_usd", "limitUsd", "quota_usd", "quotaUsd"));
  const resetsAt = canonicalIso(
    pick("billingPeriodEnd", "billing_period_end", "resets_at", "resetsAt", "reset_at", "resetAt"),
  ) ?? canonicalIso(period?.end ?? period?.endAt ?? period?.end_at);

  const rawExhausted = pick("balance_exhausted", "balanceExhausted", "exhausted");
  const explicitExhausted = typeof rawExhausted === "boolean" ? rawExhausted : null;

  const hasAnyMetric =
    remainingPct !== null
    || usedPct !== null
    || remainingUsd !== null
    || limitUsd !== null
    || resetsAt !== null
    || explicitExhausted !== null;

  if (!hasAnyMetric) return null;

  const exhausted = explicitExhausted === true
    || (remainingPct !== null && remainingPct <= 0)
    || (remainingUsd !== null && limitUsd !== null && limitUsd > 0 && remainingUsd <= 0);

  return {
    status: exhausted ? "exhausted" : "ok",
    observed_at: nowIso ?? new Date().toISOString(),
    source,
    billing_cycle: billingCycle,
    balance_exhausted: exhausted,
    remaining_pct: remainingPct,
    used_pct: usedPct,
    resets_at: resetsAt,
    remaining_usd: remainingUsd,
    limit_usd: limitUsd,
    detail_code: null,
  };
}

/**
 * Best-effort probe of Grok ACP's verified `_x.ai/billing` RPC (confirmed live on
 * `grok 1.0.24` and `1.0.112`). Unauthenticated (`-32000`), unsupported (`-32601`),
 * timed-out, or unrecognized responses degrade cleanly to `null` (never fakes `0`).
 */
export async function probeGrokAcpBilling(
  client: { request<R = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<R> },
  timeoutMs = 5_000,
): Promise<GrokQuotaSnapshot | null> {
  try {
    const res = await client.request("_x.ai/billing", {}, timeoutMs);
    return parseGrokQuotaPayload(res, "acp_billing");
  } catch {
    return null;
  }
}
