// #6766 (parent #6721 / GH #4469 PR2) — Unit tests for per-turn net-delta token extraction,
// billing_mode classification, deterministic turn_key idempotency, anti-double-counting,
// zero hourly double-count on new Hub, and seamless old-Hub fallback.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createSessionUsageDeltaTracker,
  createTurnKeyAllocator,
  createTurnTokenUsageReporter,
  normalizeTurnTokenUsage,
  resolveNodeBillingMode,
  type LegacyHourlyUsagePayload,
} from "./turn-token-usage";
import { createCodexUsageDeltaTracker } from "./runtime-context-usage";

describe("#6766 normalizeTurnTokenUsage (anti-double-count contract)", () => {
  test("deducts cache_read_tokens when inputIncludesCacheRead=true (Codex) and preserves disjoint input when false (Claude)", () => {
    const codex = normalizeTurnTokenUsage({
      turnKey: "task:t1:t1",
      taskId: "t1",
      sessionKey: "thr_1",
      model: "gpt-5.3-codex",
      billingMode: "subscription",
      inputTokens: 100_000,
      inputIncludesCacheRead: true,
      cacheReadTokens: 85_000,
      outputTokens: 2_500,
      reasoningTokens: 800,
    });
    expect(codex).toEqual({
      turn_key: "task:t1:t1",
      task_id: "t1",
      session_key: "thr_1",
      model: "gpt-5.3-codex",
      billing_mode: "subscription",
      uncached_input_tokens: 15_000,
      cache_read_tokens: 85_000,
      output_tokens: 2_500, // reasoning 800 is already inside output_tokens, NEVER added again
      reasoning_tokens: 800,
    });

    const claude = normalizeTurnTokenUsage({
      turnKey: "task:t2:t1",
      taskId: "t2",
      sessionKey: "sess_c1",
      model: "claude-sonnet-4-5",
      billingMode: "api",
      inputTokens: 12_000,
      inputIncludesCacheRead: false,
      cacheReadTokens: 88_000,
      outputTokens: 1_800,
      reportedCostUsd: 0.0894,
    });
    expect(claude).toEqual({
      turn_key: "task:t2:t1",
      task_id: "t2",
      session_key: "sess_c1",
      model: "claude-sonnet-4-5",
      billing_mode: "api",
      uncached_input_tokens: 12_000,
      cache_read_tokens: 88_000,
      output_tokens: 1_800,
      reasoning_tokens: 0,
      reported_cost_usd: 0.0894,
    });
  });

  test("folds disjoint reasoning into billable output_tokens when reasoningSeparateFromOutput=true (OpenCode V2)", () => {
    const oc = normalizeTurnTokenUsage({
      turnKey: "task:t3:t1",
      taskId: "t3",
      sessionKey: "oc_sess_1",
      model: "deepseek/deepseek-reasoner",
      billingMode: "api",
      inputTokens: 4_000,
      cacheReadTokens: 16_000,
      outputTokens: 700,
      reasoningTokens: 300,
      reasoningSeparateFromOutput: true,
      reportedCostUsd: 0.0055,
    });
    expect(oc).toEqual({
      turn_key: "task:t3:t1",
      task_id: "t3",
      session_key: "oc_sess_1",
      model: "deepseek/deepseek-reasoner",
      billing_mode: "api",
      uncached_input_tokens: 4_000,
      cache_read_tokens: 16_000,
      output_tokens: 1_000, // 700 visible + 300 reasoning = 1000 billable output (>= reasoning_tokens)
      reasoning_tokens: 300,
      reported_cost_usd: 0.0055,
    });
  });

  test("drops empty all-zero turn usage and omits missing reported_cost_usd instead of faking 0", () => {
    expect(normalizeTurnTokenUsage({ turnKey: "empty", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })).toBeNull();
    const noCost = normalizeTurnTokenUsage({ turnKey: "k1", inputTokens: 100, outputTokens: 50 });
    expect(noCost).not.toBeNull();
    expect("reported_cost_usd" in noCost!).toBe(false);
    expect(noCost!.billing_mode).toBe("unknown");
  });
});

describe("#6766 cumulative session watermark -> net delta & session switch isolation", () => {
  test("createSessionUsageDeltaTracker aligns initial resumed session, emits net deltas, resets on session switch and rewind", () => {
    const tracker = createSessionUsageDeltaTracker();

    // First sample on resumed session (alignOnFirst=true): align only, do NOT dump history
    expect(tracker.consume({
      sessionKey: "sess_A",
      inputTokens: 50_000,
      outputTokens: 8_000,
      reasoningTokens: 2_000,
      cacheReadTokens: 400_000,
      costUsd: 0.5,
    }, { alignOnFirst: true })).toBeNull();

    // Turn 1 on sess_A: exact net delta
    const d1 = tracker.consume({
      sessionKey: "sess_A",
      inputTokens: 54_000,
      outputTokens: 9_200,
      reasoningTokens: 2_400,
      cacheReadTokens: 450_000,
      costUsd: 0.56,
    }, { alignOnFirst: true });
    expect(d1).toEqual({
      inputTokens: 4_000,
      outputTokens: 1_200,
      reasoningTokens: 400,
      cacheReadTokens: 50_000,
      costUsd: 0.06,
      watermarkSignature: "54000:9200:2400:450000",
    });

    // Identical repeated poll sample => no duplicate delta
    expect(tracker.consume({
      sessionKey: "sess_A",
      inputTokens: 54_000,
      outputTokens: 9_200,
      reasoningTokens: 2_400,
      cacheReadTokens: 450_000,
      costUsd: 0.56,
    }, { alignOnFirst: true })).toBeNull();

    // Counter rewind on same session => safely realign, never negative
    expect(tracker.consume({
      sessionKey: "sess_A",
      inputTokens: 1_000,
      outputTokens: 200,
      reasoningTokens: 50,
      cacheReadTokens: 5_000,
      costUsd: 0.01,
    }, { alignOnFirst: true })).toBeNull();

    // Subsequent turn after rewind emits net delta from the new baseline
    const afterRewind = tracker.consume({
      sessionKey: "sess_A",
      inputTokens: 2_500,
      outputTokens: 600,
      reasoningTokens: 150,
      cacheReadTokens: 12_000,
      costUsd: 0.03,
    }, { alignOnFirst: true });
    expect(afterRewind?.inputTokens).toBe(1_500);
    expect(afterRewind?.outputTokens).toBe(400);
    expect(afterRewind?.reasoningTokens).toBe(100);
    expect(afterRewind?.cacheReadTokens).toBe(7_000);
    expect(afterRewind?.costUsd).toBe(0.02);

    // Switch sessionKey => clean reset for sess_B (emits first turn of new session without mixing sess_A)
    const dB = tracker.consume({
      sessionKey: "sess_B",
      inputTokens: 3_000,
      outputTokens: 500,
      reasoningTokens: 0,
      cacheReadTokens: 1_000,
      costUsd: 0.02,
    }, { alignOnFirst: true });
    expect(dB).toEqual({
      inputTokens: 3_000,
      outputTokens: 500,
      reasoningTokens: 0,
      cacheReadTokens: 1_000,
      costUsd: 0.02,
      watermarkSignature: "3000:500:0:1000",
    });
  });

  test("Codex cumulative tracker propagates per-turn reasoningTokens net delta without exceeding outputTokens", () => {
    const tracker = createCodexUsageDeltaTracker();
    const d1 = tracker.consume("thr_r1", {
      total: { totalTokens: 12_000, inputTokens: 10_000, cachedInputTokens: 7_000, outputTokens: 2_000, reasoningOutputTokens: 600 },
      last: null,
    });
    expect(d1).toEqual({ inputTokens: 3_000, outputTokens: 2_000, cacheReadTokens: 7_000, reasoningTokens: 600 });

    const d2 = tracker.consume("thr_r1", {
      total: { totalTokens: 20_000, inputTokens: 17_000, cachedInputTokens: 12_000, outputTokens: 3_000, reasoningOutputTokens: 900 },
      last: null,
    });
    expect(d2).toEqual({ inputTokens: 2_000, outputTokens: 1_000, cacheReadTokens: 5_000, reasoningTokens: 300 });
  });
});

describe("#6766 billing_mode & deterministic turn_key allocation", () => {
  test("resolveNodeBillingMode distinguishes Hub Provider/API keys vs subscription logins vs unknown", () => {
    expect(resolveNodeBillingMode({ runtime: "codex-app-server", hasHubProvider: true, codexLoginState: "logged_in" })).toBe("api");
    expect(resolveNodeBillingMode({ runtime: "claude", env: { ANTHROPIC_API_KEY: "present" } })).toBe("api");
    expect(resolveNodeBillingMode({ runtime: "claude", env: { ANTHROPIC_BASE_URL: "https://relay.example.com" } })).toBe("api");
    expect(resolveNodeBillingMode({ runtime: "claude", env: {} })).toBe("subscription");
    expect(resolveNodeBillingMode({ runtime: "codex-app-server", env: {}, codexLoginState: "logged_in" })).toBe("subscription");
    expect(resolveNodeBillingMode({ runtime: "codex-app-server", env: {}, codexLoginState: "needs_login" })).toBe("unknown");
    expect(resolveNodeBillingMode({ runtime: "antigravity", agyLoginState: "logged_in" })).toBe("subscription");
    expect(resolveNodeBillingMode({ runtime: "antigravity", agyLoginState: "unknown" })).toBe("unknown");
    expect(resolveNodeBillingMode({ runtime: "grok", env: { XAI_API_KEY: "present" }, grokExecutionMode: "acp" })).toBe("api");
    expect(resolveNodeBillingMode({ runtime: "grok", env: {}, grokExecutionMode: "acp" })).toBe("subscription");
    expect(resolveNodeBillingMode({ runtime: "opencode", env: { DEEPSEEK_API_KEY: "present" } })).toBe("api");
    expect(resolveNodeBillingMode({ runtime: "opencode", env: {} })).toBe("unknown");
  });

  test("createTurnKeyAllocator distinguishes multiple sub-turns of the same task_id and keeps runtime turn keys deterministic", () => {
    const alloc = createTurnKeyAllocator();
    expect(alloc.allocate({ taskId: "task_1", runtimeTurnId: "turn_abc" })).toBe("task_1:turn_abc");
    expect(alloc.allocate({ taskId: "task_1", runtimeTurnId: "turn_abc" })).toBe("task_1:turn_abc");
    expect(alloc.allocate({ taskId: "task_2" })).toBe("task:task_2:t1");
    expect(alloc.allocate({ taskId: "task_2" })).toBe("task:task_2:t2");
    expect(alloc.allocate({ sessionKey: "oc_1", watermarkSignature: "100:20:5:300" })).toBe("sess:oc_1:100:20:5:300");
  });
});

describe("#6766 createTurnTokenUsageReporter (retry idempotency, zero hourly double-count, old-Hub fallback)", () => {
  test("new Hub 200 mode='turn' succeeds without calling legacy hourly fallback (zero hourly double-count)", async () => {
    const legacyCalls: LegacyHourlyUsagePayload[] = [];
    const postedBodies: any[] = [];
    const reporter = createTurnTokenUsageReporter({
      hubUrl: "http://127.0.0.1:9200",
      getAuthToken: () => "ntok_test",
      fallbackLegacyHourly: (p) => { legacyCalls.push(p); },
      retryDelaysMs: [0],
      fetchImpl: (async (_url: any, init: any) => {
        postedBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ok: true, mode: "turn", deduplicated: false }), { status: 200 });
      }) as any,
    });

    const res = await reporter.report({
      turnKey: "task:t_new:t1",
      taskId: "t_new",
      sessionKey: "sess_1",
      model: "claude-sonnet-4-5",
      billingMode: "api",
      inputTokens: 1_200,
      cacheReadTokens: 8_000,
      outputTokens: 450,
      reasoningTokens: 100,
      reportedCostUsd: 0.015,
    });
    expect(res).toEqual({ ok: true, transport: "turn", deduplicated: false, turnKey: "task:t_new:t1" });
    expect(postedBodies.length).toBe(1);
    expect(postedBodies[0].turn_key).toBe("task:t_new:t1");
    expect(postedBodies[0].billing_mode).toBe("api");
    expect(legacyCalls.length).toBe(0);
  });

  test("network/5xx retry reuses the exact same turn_key and honors deduplicated=true without hourly double-count", async () => {
    const legacyCalls: LegacyHourlyUsagePayload[] = [];
    const seenKeys: string[] = [];
    let attempt = 0;
    const reporter = createTurnTokenUsageReporter({
      hubUrl: "http://127.0.0.1:9200",
      getAuthToken: () => "ntok_test",
      fallbackLegacyHourly: (p) => { legacyCalls.push(p); },
      retryDelaysMs: [0, 0],
      fetchImpl: (async (_url: any, init: any) => {
        attempt += 1;
        seenKeys.push(JSON.parse(String(init.body)).turn_key);
        if (attempt === 1) throw new Error("socket hang up");
        if (attempt === 2) return new Response(JSON.stringify({ ok: false, error: "busy" }), { status: 503 });
        return new Response(JSON.stringify({ ok: true, mode: "turn", deduplicated: true }), { status: 200 });
      }) as any,
    });

    const res = await reporter.report({
      turnKey: "task:t_retry:t1",
      taskId: "t_retry",
      sessionKey: "sess_r",
      model: "gpt-5.3-codex",
      billingMode: "subscription",
      inputTokens: 5_000,
      cacheReadTokens: 20_000,
      outputTokens: 800,
      reasoningTokens: 200,
    });
    expect(res).toEqual({ ok: true, transport: "turn", deduplicated: true, turnKey: "task:t_retry:t1" });
    expect(seenKeys).toEqual(["task:t_retry:t1", "task:t_retry:t1", "task:t_retry:t1"]);
    expect(legacyCalls.length).toBe(0);
  });

  test("old Hub (404/400/non-turn 200) falls back smoothly to legacy hourly reporting and re-probes after TTL", async () => {
    const legacyCalls: LegacyHourlyUsagePayload[] = [];
    let fetchCalls = 0;
    let fakeNow = 1_000_000;
    let hubUpgraded = false;

    const reporter = createTurnTokenUsageReporter({
      hubUrl: "http://127.0.0.1:9200",
      getAuthToken: () => "ntok_test",
      fallbackLegacyHourly: (p) => { legacyCalls.push(p); },
      retryDelaysMs: [0],
      now: () => fakeNow,
      fetchImpl: (async () => {
        fetchCalls += 1;
        if (!hubUpgraded) {
          return new Response(JSON.stringify({ ok: false, error: "not_found" }), { status: 404 });
        }
        return new Response(JSON.stringify({ ok: true, mode: "turn", deduplicated: false }), { status: 200 });
      }) as any,
    });

    // Turn 1 against old Hub 0.9.17 => 404 -> fallback to legacy hourly
    const r1 = await reporter.report({
      turnKey: "task:t_old:t1",
      taskId: "t_old",
      model: "claude-sonnet-4-5",
      billingMode: "api",
      inputTokens: 1_000,
      cacheReadTokens: 5_000,
      outputTokens: 300,
      reportedCostUsd: 0.01,
    });
    expect(r1).toEqual({ ok: true, transport: "legacy_hourly", turnKey: "task:t_old:t1" });
    expect(fetchCalls).toBe(1);
    expect(legacyCalls).toEqual([{
      model: "claude-sonnet-4-5",
      inputTokens: 1_000,
      outputTokens: 300,
      cacheReadTokens: 5_000,
      turns: 1,
      costUsd: 0.01,
    }]);

    // Turn 2 within TTL => directly uses legacy fallback without spamming 404
    const r2 = await reporter.report({
      turnKey: "task:t_old:t2",
      taskId: "t_old",
      model: "claude-sonnet-4-5",
      billingMode: "api",
      inputTokens: 500,
      outputTokens: 100,
    });
    expect(r2.transport).toBe("legacy_hourly");
    expect(fetchCalls).toBe(1);
    expect(legacyCalls.length).toBe(2);

    // Hub upgrades and TTL elapses => automatically switches back to turn mode!
    hubUpgraded = true;
    fakeNow += 11 * 60_000;
    const r3 = await reporter.report({
      turnKey: "task:t_upgraded:t1",
      taskId: "t_upgraded",
      model: "claude-sonnet-4-5",
      billingMode: "api",
      inputTokens: 800,
      outputTokens: 200,
    });
    expect(r3).toEqual({ ok: true, transport: "turn", deduplicated: false, turnKey: "task:t_upgraded:t1" });
    expect(fetchCalls).toBe(2);
    expect(legacyCalls.length).toBe(2); // did NOT call legacy fallback on upgraded Hub
  });

  test("old Hub 400 or legacy 200 without mode='turn' falls back safely, while 200 mode='hourly' never double-reports", async () => {
    const legacyCalls: LegacyHourlyUsagePayload[] = [];
    const responses = [
      new Response(JSON.stringify({ ok: false, error: "invalid_token_usage" }), { status: 400 }),
      new Response(JSON.stringify({ ok: true, hour: "2026-12-24T12", model: "m1" }), { status: 200 }),
      new Response(JSON.stringify({ ok: true, mode: "hourly", hour: "2026-12-24T12", model: "m1" }), { status: 200 }),
    ];
    let idx = 0;
    const reporter = createTurnTokenUsageReporter({
      hubUrl: "http://127.0.0.1:9200",
      getAuthToken: () => "ntok_test",
      fallbackLegacyHourly: (p) => { legacyCalls.push(p); },
      retryDelaysMs: [0],
      fetchImpl: (async () => responses[idx++]) as any,
    });

    expect((await reporter.report({ turnKey: "k1", inputTokens: 10, outputTokens: 5 })).transport).toBe("legacy_hourly");
    expect((await reporter.report({ turnKey: "k2", inputTokens: 20, outputTokens: 5 })).transport).toBe("legacy_hourly");
    expect(legacyCalls.length).toBe(2);

    // Server already wrote hourly directly (`mode: "hourly"`) => do NOT call fallbackLegacyHourly again!
    expect((await reporter.report({ turnKey: "k3", inputTokens: 30, outputTokens: 5 })).transport).toBe("legacy_hourly");
    expect(legacyCalls.length).toBe(2);
  });

  test("cli.ts routes all token reporting through turnTokenUsageReporter with single legacy fallback site", () => {
    const cliSrc = readFileSync(resolve(import.meta.dir, "../cli.ts"), "utf-8");
    const legacyCallMatches = cliSrc.match(/callCommHub\("report_token_usage"/g) ?? [];
    expect(legacyCallMatches.length).toBe(1);
    expect(cliSrc).toContain("turnTokenUsageReporter.report(");
    expect(cliSrc).toContain("opencodeSessionUsageTracker.consume(");
    expect(cliSrc).toContain("resolveNodeBillingMode(");
  });
});
