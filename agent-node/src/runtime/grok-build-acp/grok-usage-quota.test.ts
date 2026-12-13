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
});
