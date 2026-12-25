import { describe, expect, test } from "bun:test";
import {
  buildClaudeContextUsageSnapshot,
  buildCodexContextUsageSnapshot,
  createCodexUsageDeltaTracker,
  codexSdkTurnUsage,
  extractClaudeAssistantContextTokens,
  parseCodexTokenUsageNotification,
} from "./runtime-context-usage";

describe("Codex token usage parsing & context snapshot", () => {
  test("parses official camelCase thread/tokenUsage/updated notification and builds snapshot", () => {
    const parsed = parseCodexTokenUsageNotification({
      threadId: "th-1",
      turnId: "tu-1",
      tokenUsage: {
        total: {
          totalTokens: 12_130_644,
          inputTokens: 12_096_868,
          cachedInputTokens: 11_164_544,
          cacheWriteInputTokens: 0,
          outputTokens: 33_776,
          reasoningOutputTokens: 2_011,
        },
        last: {
          totalTokens: 174_254,
          inputTokens: 173_973,
          cachedInputTokens: 172_672,
          cacheWriteInputTokens: 0,
          outputTokens: 281,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: 258_400,
      },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.threadId).toBe("th-1");
    expect(parsed!.turnId).toBe("tu-1");
    expect(parsed!.modelContextWindow).toBe(258_400);
    expect(parsed!.last?.totalTokens).toBe(174_254);

    const snap = buildCodexContextUsageSnapshot(parsed, "2026-12-12T10:00:00.000Z");
    expect(snap).toEqual({
      observed_at: "2026-12-12T10:00:00.000Z",
      context_tokens: 174_254,
      context_limit: 258_400,
      session_input: 932_324, // 12_096_868 - 11_164_544 (uncached input)
      session_output: 33_776,
      session_cache_read: 11_164_544,
      cost_usd: null,
    });
  });

  test("parses snake_case fallback notification and preserves honest nulls when window is missing", () => {
    const parsed = parseCodexTokenUsageNotification({
      thread_id: "th-2",
      turn_id: "tu-2",
      info: {
        last_token_usage: { input_tokens: 4_000, cached_input_tokens: 3_000, output_tokens: 500 },
        model_context_window: null,
      },
    });
    const snap = buildCodexContextUsageSnapshot(parsed, "2026-12-12T10:00:00.000Z");
    expect(snap).toEqual({
      observed_at: "2026-12-12T10:00:00.000Z",
      context_tokens: 4_500,
      context_limit: null,
      session_input: null,
      session_output: null,
      session_cache_read: null,
      cost_usd: null,
    });
  });

  test("returns null for empty or invalid payloads (never fakes 0%)", () => {
    expect(parseCodexTokenUsageNotification(null)).toBeNull();
    expect(parseCodexTokenUsageNotification({ threadId: "th-1", tokenUsage: {} })).toBeNull();
    expect(buildCodexContextUsageSnapshot(null)).toBeNull();
  });
});

describe("Codex cumulative-to-delta tracker", () => {
  test("reports exact multi-step deltas across turns on a fresh thread", () => {
    const tracker = createCodexUsageDeltaTracker();

    // Turn 1 (fresh thread): 2 API calls summed in total
    const d1 = tracker.consume("th-fresh", {
      total: { totalTokens: 5_400, inputTokens: 5_000, cachedInputTokens: 2_000, outputTokens: 400, reasoningOutputTokens: 0 },
      last: { totalTokens: 3_200, inputTokens: 3_000, cachedInputTokens: 2_000, outputTokens: 200, reasoningOutputTokens: 0 },
    }, { resumed: false });
    expect(d1).toEqual({ inputTokens: 3_000, outputTokens: 400, cacheReadTokens: 2_000 });

    // Turn 2: cumulative total increases by uncached 1_500, cached 4_000, output 350
    const d2 = tracker.consume("th-fresh", {
      total: { totalTokens: 11_250, inputTokens: 10_500, cachedInputTokens: 6_000, outputTokens: 750, reasoningOutputTokens: 0 },
      last: { totalTokens: 6_250, inputTokens: 6_000, cachedInputTokens: 4_000, outputTokens: 250, reasoningOutputTokens: 0 },
    }, { resumed: false });
    expect(d2).toEqual({ inputTokens: 1_500, outputTokens: 350, cacheReadTokens: 4_000 });

    // #6824 SDK resume fixture: thread counters 206/40/60, including the
    // previous turn's 101/20/30. Both cumulative and per-turn CLIs report 105.
    const prev = { totalTokens: 131, inputTokens: 101, cachedInputTokens: 20, outputTokens: 30, reasoningOutputTokens: 10 };
    const after = { total: { totalTokens: 266, inputTokens: 206, cachedInputTokens: 40, outputTokens: 60, reasoningOutputTokens: 20 },
      last: { ...prev, inputTokens: 105, totalTokens: 135 } };
    const current = { input_tokens: 105, output_tokens: 30, cached_input_tokens: 20 };
    const cumulative = { input_tokens: 206, output_tokens: 60, cached_input_tokens: 40 };
    for (const sample of [current, cumulative]) {
      expect(codexSdkTurnUsage(sample, "main", true, prev, after)).toEqual({ ...current, reasoning_tokens: 10 });
    }
    expect(codexSdkTurnUsage(cumulative, "main", true, null, after)).toEqual({ ...current, reasoning_tokens: 10 });
    expect(codexSdkTurnUsage(cumulative, "worker", false, null, after)).toEqual({ ...cumulative, reasoning_tokens: 20 });
    expect(codexSdkTurnUsage(current, "main", true, prev, null)).toEqual(current);
    expect(codexSdkTurnUsage(null, "main", true, prev, after)).toBeNull();
    const differentCache = { ...current, cached_input_tokens: 3 };
    expect(codexSdkTurnUsage(differentCache, "main", true, prev, after)).toEqual(differentCache);
    expect(codexSdkTurnUsage(cumulative, "main", true, after.total, after)).toBeNull();

    // Duplicate notification with unchanged totals produces null (no double-reporting)
    const dup = tracker.consume("th-fresh", {
      total: { totalTokens: 11_250, inputTokens: 10_500, cachedInputTokens: 6_000, outputTokens: 750, reasoningOutputTokens: 0 },
      last: { totalTokens: 6_250, inputTokens: 6_000, cachedInputTokens: 4_000, outputTokens: 250, reasoningOutputTokens: 0 },
    });
    expect(dup).toBeNull();
  });

  test("seeded rollout baseline prevents double-counting history after restart", () => {
    const tracker = createCodexUsageDeltaTracker();
    tracker.seed("th-resumed", {
      totalTokens: 10_050_000,
      inputTokens: 10_000_000,
      cachedInputTokens: 9_000_000,
      outputTokens: 50_000,
      reasoningOutputTokens: 0,
    });

    const d = tracker.consume("th-resumed", {
      total: {
        totalTokens: 10_150_500,
        inputTokens: 10_100_000,
        cachedInputTokens: 9_095_000,
        outputTokens: 50_500,
        reasoningOutputTokens: 0,
      },
      last: {
        totalTokens: 100_500,
        inputTokens: 100_000,
        cachedInputTokens: 95_000,
        outputTokens: 500,
        reasoningOutputTokens: 0,
      },
    }, { resumed: true });
    expect(d).toEqual({ inputTokens: 5_000, outputTokens: 500, cacheReadTokens: 95_000 });
  });

  test("resumed thread without seed falls back to `last` and never dumps cumulative history", () => {
    const tracker = createCodexUsageDeltaTracker();
    const d = tracker.consume("th-unseeded", {
      total: { totalTokens: 12_130_644, inputTokens: 12_096_868, cachedInputTokens: 11_164_544, outputTokens: 33_776, reasoningOutputTokens: 0 },
      last: { totalTokens: 174_254, inputTokens: 173_973, cachedInputTokens: 172_672, outputTokens: 281, reasoningOutputTokens: 0 },
    }, { resumed: true });
    expect(d).toEqual({ inputTokens: 1_301, outputTokens: 281, cacheReadTokens: 172_672 });
  });
});

describe("Claude Agent SDK context usage extraction", () => {
  test("extracts top-level assistant context tokens and ignores subagent messages", () => {
    const subagent = extractClaudeAssistantContextTokens({
      type: "assistant",
      parent_tool_use_id: "toolu_sub_1",
      message: {
        model: "claude-haiku-4-5",
        usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 2_000, output_tokens: 100 },
      },
    });
    expect(subagent).toBeNull();

    const main = extractClaudeAssistantContextTokens({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 1_200, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 48_000, output_tokens: 800 },
      },
    });
    expect(main).toEqual({ contextTokens: 54_000, model: "claude-sonnet-4-6" });
  });

  test("builds Claude context snapshot using last assistant occupancy + modelUsage contextWindow", () => {
    const snap = buildClaudeContextUsageSnapshot({
      resultMessage: {
        type: "result",
        subtype: "success",
        num_turns: 3,
        total_cost_usd: 0.1842,
        usage: { input_tokens: 4_000, output_tokens: 2_000, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 8_000 },
        modelUsage: {
          "claude-sonnet-4-6": {
            inputTokens: 4_000,
            outputTokens: 2_000,
            cacheReadInputTokens: 120_000,
            cacheCreationInputTokens: 8_000,
            webSearchRequests: 0,
            costUSD: 0.18,
            contextWindow: 200_000,
            maxOutputTokens: 64_000,
          },
          "claude-haiku-4-5": {
            inputTokens: 300,
            outputTokens: 100,
            cacheReadInputTokens: 1_000,
            cacheCreationInputTokens: 0,
            webSearchRequests: 0,
            costUSD: 0.0042,
            contextWindow: 200_000,
            maxOutputTokens: 8_192,
          },
        },
      },
      lastAssistantContextTokens: 54_000,
      lastAssistantModel: "claude-sonnet-4-6",
      configuredModel: "claude-sonnet-4-6",
      nowIso: "2026-12-12T10:00:00.000Z",
    });

    expect(snap).toEqual({
      observed_at: "2026-12-12T10:00:00.000Z",
      context_tokens: 54_000,
      context_limit: 200_000,
      session_input: 4_300,
      session_output: 2_100,
      session_cache_read: 121_000,
      cost_usd: 0.1842,
    });
  });

  test("does not overstate context_tokens from multi-turn summed result.usage when assistant usage was absent", () => {
    const multiTurn = buildClaudeContextUsageSnapshot({
      resultMessage: {
        type: "result",
        num_turns: 4,
        total_cost_usd: 0.25,
        usage: { input_tokens: 10_000, output_tokens: 3_000, cache_read_input_tokens: 300_000 },
        modelUsage: {
          "claude-sonnet-4-6": {
            inputTokens: 10_000,
            outputTokens: 3_000,
            cacheReadInputTokens: 300_000,
            cacheCreationInputTokens: 0,
            contextWindow: 200_000,
            costUSD: 0.25,
          },
        },
      },
      lastAssistantContextTokens: null,
      nowIso: "2026-12-12T10:00:00.000Z",
    });
    expect(multiTurn?.context_tokens).toBeNull();
    expect(multiTurn?.context_limit).toBe(200_000);

    const singleTurn = buildClaudeContextUsageSnapshot({
      resultMessage: {
        type: "result",
        num_turns: 1,
        total_cost_usd: 0.02,
        usage: { input_tokens: 1_000, output_tokens: 200, cache_read_input_tokens: 15_000, cache_creation_input_tokens: 500 },
        modelUsage: {
          "claude-sonnet-4-6": {
            inputTokens: 1_000,
            outputTokens: 200,
            cacheReadInputTokens: 15_000,
            cacheCreationInputTokens: 500,
            contextWindow: 200_000,
            costUSD: 0.02,
          },
        },
      },
      lastAssistantContextTokens: null,
      nowIso: "2026-12-12T10:00:00.000Z",
    });
    expect(singleTurn?.context_tokens).toBe(16_700);
    expect(singleTurn?.context_limit).toBe(200_000);
  });
});
