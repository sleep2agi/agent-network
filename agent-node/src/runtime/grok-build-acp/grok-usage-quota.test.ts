import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildGrokTurnOkQuotaSignal,
  classifyGrokBalanceError,
  createGrokSessionUsageAccumulator,
  extractGrokPromptUsage,
  isGrokBalanceExhaustedError,
  parseGrokQuotaPayload,
  probeGrokAcpBilling,
} from "./grok-usage-quota";

function fixtureJson(...parts: string[]): unknown {
  const candidates = [
    join(process.cwd(), "../agent-network/docs/tests/p-grok-build-capability", ...parts),
    join(process.cwd(), "agent-network/docs/tests/p-grok-build-capability", ...parts),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`missing fixture: ${parts.join("/")}`);
  return JSON.parse(readFileSync(found, "utf8"));
}

describe("grok-usage-quota: prompt token & context extraction", () => {
  test("extracts exact uncached input, cache read, output, and 512k context occupancy from real t6-acp fixture", () => {
    const promptResp = fixtureJson("t6-acp", "prompt-response.json");
    const usage = extractGrokPromptUsage(promptResp, {
      contextLimit: 512000,
      observedAt: "2026-12-13T11:00:00.000Z",
    });

    // Fixture values: totalTokens=16583, inputTokens=16377, outputTokens=206, cachedReadTokens=11840, reasoningTokens=196
    // Uncached input = 16377 - 11840 = 4537
    expect(usage.turnDelta).toEqual({
      modelId: "grok-build",
      inputTokens: 4537,
      outputTokens: 206,
      cacheReadTokens: 11840,
      reasoningTokens: 196,
      totalTokens: 16583,
    });
    expect(usage.contextSnapshot).toEqual({
      observed_at: "2026-12-13T11:00:00.000Z",
      context_tokens: 16583,
      context_limit: 512000,
      session_input: 4537,
      session_output: 206,
      session_cache_read: 11840,
      cost_usd: null,
    });
  });

  test("falls back to streaming totalTokens and keeps missing limits honestly null (never fakes 0)", () => {
    const usage = extractGrokPromptUsage({ stopReason: "end_turn" }, {
      fallbackTotalTokens: 12345,
      observedAt: "2026-12-13T11:00:00.000Z",
    });
    expect(usage.turnDelta).toBeNull();
    expect(usage.contextSnapshot).toEqual({
      observed_at: "2026-12-13T11:00:00.000Z",
      context_tokens: 12345,
      context_limit: null,
      session_input: null,
      session_output: null,
      session_cache_read: null,
      cost_usd: null,
    });

    const empty = extractGrokPromptUsage({ stopReason: "end_turn" });
    expect(empty).toEqual({ turnDelta: null, contextSnapshot: null });
  });

  test("accumulates session totals across turns and resets when sessionId changes", () => {
    const acc = createGrokSessionUsageAccumulator();
    const t1 = acc.recordTurn("ses-1", extractGrokPromptUsage({
      _meta: { totalTokens: 1000, inputTokens: 800, outputTokens: 200, cachedReadTokens: 300 },
    }, { contextLimit: 512000, observedAt: "2026-12-13T11:00:00.000Z" }));
    expect(t1?.session_input).toBe(500);
    expect(t1?.session_output).toBe(200);
    expect(t1?.session_cache_read).toBe(300);

    const t2 = acc.recordTurn("ses-1", extractGrokPromptUsage({
      _meta: { totalTokens: 2500, inputTokens: 2000, outputTokens: 500, cachedReadTokens: 1000 },
    }, { contextLimit: 512000, observedAt: "2026-12-13T11:01:00.000Z" }));
    expect(t2?.context_tokens).toBe(2500);
    expect(t2?.session_input).toBe(1500);
    expect(t2?.session_output).toBe(700);
    expect(t2?.session_cache_read).toBe(1300);

    const t3 = acc.recordTurn("ses-2", extractGrokPromptUsage({
      _meta: { totalTokens: 400, inputTokens: 300, outputTokens: 100, cachedReadTokens: 0 },
    }, { contextLimit: 512000, observedAt: "2026-12-13T11:02:00.000Z" }));
    expect(t3?.session_input).toBe(300);
    expect(t3?.session_output).toBe(100);
    expect(t3?.session_cache_read).toBe(0);
  });
});

describe("grok-usage-quota: honest balance & quota parsing", () => {
  test("classifies verified 402 errors as exhausted with unobserved numeric fields strictly null", () => {
    const err = Object.assign(new Error("grok ACP error -32603: Internal error"), {
      code: -32603,
      data: { message: "API error (status 402 Payment Required): Grok Build usage balance exhausted", http_status: 402 },
    });
    expect(isGrokBalanceExhaustedError(err)).toBe(true);
    expect(classifyGrokBalanceError(err, "2026-12-13T11:00:00.000Z")).toEqual({
      status: "exhausted",
      observed_at: "2026-12-13T11:00:00.000Z",
      source: "acp_error_402",
      billing_cycle: null,
      balance_exhausted: true,
      remaining_pct: null,
      used_pct: null,
      resets_at: null,
      remaining_usd: null,
      limit_usd: null,
      detail_code: "http_402_balance_exhausted",
    });

    expect(classifyGrokBalanceError(new Error("reqwest timeout"))).toBeNull();
    expect(buildGrokTurnOkQuotaSignal("2026-12-13T11:01:00.000Z")).toEqual({
      status: "ok",
      observed_at: "2026-12-13T11:01:00.000Z",
      source: "turn_ok",
      billing_cycle: null,
      balance_exhausted: false,
      remaining_pct: null,
      used_pct: null,
      resets_at: null,
      remaining_usd: null,
      limit_usd: null,
      detail_code: null,
    });
  });

  test("parses valid structured quota payloads while dropping malformed fields and stripping PII/secrets", () => {
    const valid = parseGrokQuotaPayload({
      quota: {
        used_pct: 37.5,
        balance_usd: 12.45,
        limit_usd: 20,
        resets_at: 1800000000,
        account_id: "acct_secret_pii",
        access_token: "xai_secret_token",
      },
    }, "cli_usage", "2026-12-13T11:00:00.000Z");
    expect(valid).toEqual({
      status: "ok",
      observed_at: "2026-12-13T11:00:00.000Z",
      source: "cli_usage",
      billing_cycle: null,
      balance_exhausted: false,
      remaining_pct: 62.5,
      used_pct: 37.5,
      resets_at: new Date(1800000000 * 1000).toISOString(),
      remaining_usd: 12.45,
      limit_usd: 20,
      detail_code: null,
    });
    expect(JSON.stringify(valid)).not.toContain("acct_secret_pii");
    expect(JSON.stringify(valid)).not.toContain("xai_secret_token");

    // Malformed payloads are strictly discarded, never coerced to 0
    expect(parseGrokQuotaPayload({ remaining_pct: -5, balance_usd: Number.NaN, resets_at: "bad" }, "acp_notification")).toBeNull();
    expect(parseGrokQuotaPayload({ used_pct: 140, limit_usd: Number.POSITIVE_INFINITY }, "cli_usage")).toBeNull();
    expect(parseGrokQuotaPayload({}, "cli_usage")).toBeNull();
  });

  test("probeGrokAcpBilling queries _x.ai/billing and degrades cleanly on -32000/-32601", async () => {
    const ok = await probeGrokAcpBilling({
      async request<R>(method: string): Promise<R> {
        expect(method).toBe("_x.ai/billing");
        return { usage_limit: { used_percent: 25, reset_at: "2026-12-14T00:00:00Z" } } as R;
      },
    });
    expect(ok?.source).toBe("acp_billing");
    expect(ok?.used_pct).toBe(25);
    expect(ok?.remaining_pct).toBe(75);
    expect(ok?.resets_at).toBe("2026-12-14T00:00:00.000Z");

    const unauth = await probeGrokAcpBilling({
      async request(): Promise<never> {
        throw Object.assign(new Error("Authentication required to fetch billing data"), { code: -32000 });
      },
    });
    expect(unauth).toBeNull();
  });

  test("#6182 parses real _x.ai/billing WEEKLY/MONTHLY payloads (top-level & currentPeriod), ratio fallback, and strips history/PII", () => {
    // 1. Real top-level WEEKLY payload with creditUsagePercent + billingPeriodEnd + history/PII
    const weekly = parseGrokQuotaPayload({
      billingCycle: "WEEKLY",
      creditUsagePercent: 34.5,
      billingPeriodStart: "2026-12-07T00:00:00Z",
      billingPeriodEnd: "2026-12-14T00:00:00Z",
      isUnifiedBillingUser: true,
      on_demand_enabled: false,
      currentPeriod: {
        includedUsed: 345,
        totalUsed: 345,
        monthlyLimit: 1000,
        onDemandCap: 0,
        onDemandUsed: 0,
        prepaidBalance: 500,
      },
      history: [{ id: "inv_secret_1", url: "https://billing.x.ai/invoice/1" }],
      email: "user@x.ai",
    }, "acp_billing", "2026-12-13T15:00:00.000Z");

    expect(weekly).toEqual({
      status: "ok",
      observed_at: "2026-12-13T15:00:00.000Z",
      source: "acp_billing",
      billing_cycle: "weekly",
      balance_exhausted: false,
      remaining_pct: 65.5,
      used_pct: 34.5,
      resets_at: "2026-12-14T00:00:00.000Z",
      // Unit-less credits/cents in currentPeriod are NOT mislabeled as USD
      remaining_usd: null,
      limit_usd: null,
      detail_code: null,
    });
    expect(JSON.stringify(weekly)).not.toContain("inv_secret_1");
    expect(JSON.stringify(weekly)).not.toContain("user@x.ai");

    // 2. Nested currentPeriod MONTHLY payload with Unix ms billingPeriodEnd and ratio fallback (no creditUsagePercent)
    const endMs = Date.UTC(2026, 11, 31, 0, 0, 0);
    const monthly = parseGrokQuotaPayload({
      isUnifiedBillingUser: true,
      currentPeriod: {
        billingCycle: "monthly",
        billingPeriodEnd: endMs,
        includedUsed: 250,
        monthlyLimit: 1000,
      },
    }, "acp_billing", "2026-12-13T15:00:00.000Z");

    expect(monthly).toEqual({
      status: "ok",
      observed_at: "2026-12-13T15:00:00.000Z",
      source: "acp_billing",
      billing_cycle: "monthly",
      balance_exhausted: false,
      remaining_pct: 75,
      used_pct: 25,
      resets_at: "2026-12-31T00:00:00.000Z",
      remaining_usd: null,
      limit_usd: null,
      detail_code: null,
    });

    // 3. Exhausted via 100% creditUsagePercent or includedUsed >= monthlyLimit
    const exhausted = parseGrokQuotaPayload({
      billingCycle: "WEEKLY",
      currentPeriod: { includedUsed: 1200, monthlyLimit: 1000 },
      billingPeriodEnd: "2026-12-14T00:00:00Z",
    }, "acp_billing", "2026-12-13T15:00:00.000Z");
    expect(exhausted?.status).toBe("exhausted");
    expect(exhausted?.balance_exhausted).toBe(true);
    expect(exhausted?.used_pct).toBe(100);
    expect(exhausted?.remaining_pct).toBe(0);
    expect(exhausted?.billing_cycle).toBe("weekly");

    // 4. Invalid billingCycle is dropped to null; billingCycle alone without any metric returns null (never fakes 0%)
    expect(parseGrokQuotaPayload({ billingCycle: "WEEKLY", currentPeriod: { monthlyLimit: 0 } }, "acp_billing")).toBeNull();
    const unknownCycle = parseGrokQuotaPayload({ billingCycle: "QUARTERLY", creditUsagePercent: 10 }, "acp_billing", "2026-12-13T15:00:00.000Z");
    expect(unknownCycle?.billing_cycle).toBeNull();
    expect(unknownCycle?.remaining_pct).toBe(90);
  });

  test("#6182 parses live grok 1.0.24 _x.ai/billing result.config envelope with USAGE_PERIOD_TYPE_WEEKLY/MONTHLY and currentPeriod.end fallback", () => {
    // Real live wire capture from grok 1.0.24 (SuperGrok Heavy)
    const livePayload = {
      config: {
        creditUsagePercent: 26,
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-12-11T16:51:53.865+00:00",
          end: "2026-12-18T16:51:53.865+00:00",
        },
        prepaidBalance: { val: 0 },
        isUnifiedBillingUser: true,
        billingPeriodStart: "2026-12-11T16:51:53.865+00:00",
        billingPeriodEnd: "2026-12-18T16:51:53.865+00:00",
      },
      subscription_tier: "SuperGrok Heavy",
    };

    const parsed = parseGrokQuotaPayload(livePayload, "acp_billing", "2026-12-13T15:30:00.000Z");
    expect(parsed).toEqual({
      status: "ok",
      observed_at: "2026-12-13T15:30:00.000Z",
      source: "acp_billing",
      billing_cycle: "weekly",
      balance_exhausted: false,
      remaining_pct: 74,
      used_pct: 26,
      resets_at: "2026-12-18T16:51:53.865Z",
      // prepaidBalance.val has unknown units -> MUST stay null (never mislabeled USD)
      remaining_usd: null,
      limit_usd: null,
      detail_code: null,
    });
    expect(JSON.stringify(parsed)).not.toContain("SuperGrok");
    expect(JSON.stringify(parsed)).not.toContain("prepaidBalance");

    // Also works when wrapped in JSON-RPC { result: { config: ... } } with MONTHLY + currentPeriod.end fallback (no billingPeriodEnd)
    const monthlyFallback = parseGrokQuotaPayload({
      result: {
        config: {
          creditUsagePercent: 42.5,
          currentPeriod: {
            type: "usage_period_type_monthly",
            start: "2026-12-01T00:00:00+00:00",
            end: "2027-01-01T00:00:00+00:00",
          },
          prepaidBalance: { val: 1234 },
        },
      },
    }, "acp_billing", "2026-12-13T15:30:00.000Z");
    expect(monthlyFallback).toEqual({
      status: "ok",
      observed_at: "2026-12-13T15:30:00.000Z",
      source: "acp_billing",
      billing_cycle: "monthly",
      balance_exhausted: false,
      remaining_pct: 57.5,
      used_pct: 42.5,
      resets_at: "2027-01-01T00:00:00.000Z",
      remaining_usd: null,
      limit_usd: null,
      detail_code: null,
    });

    // When both config.billingPeriodEnd and currentPeriod.end exist, config.billingPeriodEnd wins
    const endPriority = parseGrokQuotaPayload({
      config: {
        creditUsagePercent: 10,
        billingPeriodEnd: "2026-12-19T00:00:00+00:00",
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          end: "2026-12-18T00:00:00+00:00",
        },
      },
    }, "acp_billing", "2026-12-13T15:30:00.000Z");
    expect(endPriority?.resets_at).toBe("2026-12-19T00:00:00.000Z");
    expect(endPriority?.billing_cycle).toBe("weekly");
  });
});
