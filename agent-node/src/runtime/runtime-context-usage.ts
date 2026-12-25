// Pure helpers for runtime-agnostic context window & session usage snapshots
// across Codex (codex-stdio, codex-app-server, codex-sdk) and Claude Agent SDK.
//
// Accounting invariants (aligned with #3952 / #6046 / #6047):
//   - Pure numeric counts + ISO timestamp only (zero prompts, text, paths, or secrets).
//   - Missing context_tokens or context_limit stay `null` (never fake 0%).
//   - `input_tokens` reported to Hub audit ledger excludes `cache_read_tokens` so
//     cache reads (often 90%+ of prompt tokens) never inflate `total_tokens`.
//   - `context_tokens` reflects full active context occupancy (including cached input),
//     matching OpenCode V2 and Codex rollout `last_token_usage.total_tokens`.

import type { OpenCodeUsageHeartbeatSnapshot } from "./opencode-copresence/usage";
import type { CodexRolloutTokenBreakdown, CodexRolloutTokenUsage } from "./codex-thread-size-check";

export type ContextUsageHeartbeatSnapshot = OpenCodeUsageHeartbeatSnapshot;

export interface CodexTokenUsagePayload {
  threadId: string | null;
  turnId: string | null;
  last: CodexRolloutTokenBreakdown | null;
  total: CodexRolloutTokenBreakdown | null;
  modelContextWindow: number | null;
}

export interface TokenUsageDelta {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reasoningTokens?: number;
}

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

function posInt(raw: unknown): number | null {
  const n = nonNegInt(raw);
  return n !== null && n > 0 ? n : null;
}

function nonNegUsd(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1e9) return null;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

function parseCodexBreakdown(raw: unknown): CodexRolloutTokenBreakdown | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const totalTokens = nonNegInt(obj.totalTokens ?? obj.total_tokens);
  const inputTokens = nonNegInt(obj.inputTokens ?? obj.input_tokens);
  const cachedInputTokens = nonNegInt(obj.cachedInputTokens ?? obj.cached_input_tokens);
  const outputTokens = nonNegInt(obj.outputTokens ?? obj.output_tokens);
  const reasoningOutputTokens = nonNegInt(obj.reasoningOutputTokens ?? obj.reasoning_output_tokens);
  if (
    totalTokens === null
    && inputTokens === null
    && cachedInputTokens === null
    && outputTokens === null
    && reasoningOutputTokens === null
  ) {
    return null;
  }
  return { totalTokens, inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens };
}

/**
 * Parse a Codex `thread/tokenUsage/updated` notification's `params`.
 * Accepts both official camelCase (`tokenUsage.{total,last,modelContextWindow}`)
 * and snake_case fallback payloads.
 */
export function parseCodexTokenUsageNotification(params: unknown): CodexTokenUsagePayload | null {
  const p = asRecord(params);
  if (!p) return null;
  const tu = asRecord(p.tokenUsage ?? p.token_usage ?? p.info);
  if (!tu) return null;
  const last = parseCodexBreakdown(tu.last ?? tu.last_token_usage);
  const total = parseCodexBreakdown(tu.total ?? tu.total_token_usage);
  const modelContextWindow = posInt(tu.modelContextWindow ?? tu.model_context_window);
  if (!last && !total && modelContextWindow === null) return null;
  const threadId = typeof p.threadId === "string" && p.threadId.trim()
    ? p.threadId.trim()
    : typeof p.thread_id === "string" && p.thread_id.trim()
      ? p.thread_id.trim()
      : null;
  const turnId = typeof p.turnId === "string" && p.turnId.trim()
    ? p.turnId.trim()
    : typeof p.turn_id === "string" && p.turn_id.trim()
      ? p.turn_id.trim()
      : null;
  return { threadId, turnId, last, total, modelContextWindow };
}

function codexUncachedInput(b: CodexRolloutTokenBreakdown | null): number | null {
  if (!b || b.inputTokens === null) return null;
  const cached = b.cachedInputTokens ?? 0;
  return Math.max(0, b.inputTokens - cached);
}

function codexContextTokens(b: CodexRolloutTokenBreakdown | null): number | null {
  if (!b) return null;
  if (b.totalTokens !== null) return b.totalTokens;
  if (b.inputTokens !== null && b.outputTokens !== null) return b.inputTokens + b.outputTokens;
  if (b.inputTokens !== null) return b.inputTokens;
  return null;
}

/**
 * Build a Hub-compatible `ContextUsageHeartbeatSnapshot` from Codex notification
 * or rollout `token_count` usage. Returns null if no numeric metric is available.
 */
export function buildCodexContextUsageSnapshot(
  usage: Pick<CodexTokenUsagePayload | CodexRolloutTokenUsage, "last" | "total" | "modelContextWindow"> | null | undefined,
  nowIso?: string,
): ContextUsageHeartbeatSnapshot | null {
  if (!usage) return null;
  const context_tokens = codexContextTokens(usage.last);
  const context_limit = posInt(usage.modelContextWindow);
  const session_input = codexUncachedInput(usage.total);
  const session_output = usage.total?.outputTokens ?? null;
  const session_cache_read = usage.total?.cachedInputTokens ?? null;
  if (
    context_tokens === null
    && context_limit === null
    && session_input === null
    && session_output === null
    && session_cache_read === null
  ) {
    return null;
  }
  return {
    observed_at: nowIso ?? new Date().toISOString(),
    context_tokens,
    context_limit,
    session_input,
    session_output,
    session_cache_read,
    cost_usd: null,
  };
}

interface CodexUsageBaseline {
  threadId: string;
  input: number;
  output: number;
  cacheRead: number;
  reasoning: number;
}

function breakdownToCounters(b: CodexRolloutTokenBreakdown | null): { input: number; output: number; cacheRead: number; reasoning: number } | null {
  if (!b) return null;
  const input = codexUncachedInput(b);
  const output = b.outputTokens;
  const cacheRead = b.cachedInputTokens;
  const reasoning = b.reasoningOutputTokens;
  if (input === null && output === null && cacheRead === null && reasoning === null) return null;
  const out = output ?? 0;
  return {
    input: input ?? 0,
    output: out,
    cacheRead: cacheRead ?? 0,
    reasoning: Math.min(out, reasoning ?? 0),
  };
}

function buildCodexDelta(input: number, output: number, cacheRead: number, reasoning: number): TokenUsageDelta {
  const clampedReasoning = Math.min(output, Math.max(0, reasoning));
  return clampedReasoning > 0
    ? { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, reasoningTokens: clampedReasoning }
    : { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead };
}

type SdkUsage = { input_tokens: number; output_tokens: number; cached_input_tokens?: number };

/**
 * Some codex exec versions return thread totals on turn.completed, others return
 * the current turn. Only subtract a baseline when the ending rollout corroborates
 * the SDK counters. Read the same thread before and after, never a sibling slot.
 */
export function codexSdkTurnUsage(
  raw: SdkUsage | null,
  threadId: string | null,
  resumed: boolean,
  before: CodexRolloutTokenBreakdown | null | undefined,
  after: Pick<CodexRolloutTokenUsage, "total" | "last"> | null,
): (SdkUsage & { reasoning_tokens?: number }) | null {
  if (!raw || !threadId || !after?.total) return raw;
  const total = after.total;
  const matchesTotal = total.inputTokens === raw.input_tokens && total.outputTokens === raw.output_tokens
    && (raw.cached_input_tokens == null || total.cachedInputTokens === raw.cached_input_tokens);
  const tracker = createCodexUsageDeltaTracker();
  if (resumed) tracker.seed(threadId, before);
  const delta = tracker.consume(threadId, after, { resumed });
  if (!delta) return matchesTotal ? null : raw;
  const input = delta.inputTokens + delta.cacheReadTokens;
  if (!matchesTotal && (input !== raw.input_tokens || delta.outputTokens !== raw.output_tokens
    || (raw.cached_input_tokens != null && delta.cacheReadTokens !== raw.cached_input_tokens))) return raw;
  return {
    input_tokens: input, cached_input_tokens: delta.cacheReadTokens,
    output_tokens: delta.outputTokens, reasoning_tokens: delta.reasoningTokens,
  };
}

/**
 * Tracks cumulative Codex thread counters so `report_token_usage` receives exact
 * per-turn deltas without ever double-counting historical totals across restarts.
 */
export function createCodexUsageDeltaTracker() {
  let baseline: CodexUsageBaseline | null = null;

  return {
    /** Seed baseline from an existing rollout file BEFORE running any new turn on `threadId`. */
    seed(threadId: string | null | undefined, total: CodexRolloutTokenBreakdown | null | undefined): void {
      if (!threadId) return;
      const counters = breakdownToCounters(total ?? null);
      if (!counters) return;
      baseline = { threadId, ...counters };
    },

    /** Clear baseline (e.g. session reset). */
    reset(): void {
      baseline = null;
    },

    /**
     * Compute the per-turn delta to report to Hub and advance the baseline.
     * - Same thread with non-decreasing `total` → exact delta (`cur - prev`), covering multi-step tool turns.
     * - Fresh thread (not resumed) without prior baseline → full `total` (the entire first turn).
     * - Resumed thread without prior baseline, or counter reset → align baseline to `total` and fall back to `last`
     *   (so historical session totals are never dumped into the current hour bucket).
     */
    consume(
      threadId: string | null | undefined,
      usage: Pick<CodexTokenUsagePayload | CodexRolloutTokenUsage, "last" | "total"> | null | undefined,
      opts?: { resumed?: boolean },
    ): TokenUsageDelta | null {
      if (!usage) return null;
      const curTotal = breakdownToCounters(usage.total);
      const curLast = breakdownToCounters(usage.last);
      const key = threadId || "";

      if (curTotal) {
        if (baseline && baseline.threadId === key) {
          const dIn = curTotal.input - baseline.input;
          const dOut = curTotal.output - baseline.output;
          const dCache = curTotal.cacheRead - baseline.cacheRead;
          const dReas = curTotal.reasoning - baseline.reasoning;
          baseline = { threadId: key, ...curTotal };
          if (dIn >= 0 && dOut >= 0 && dCache >= 0 && dReas >= 0) {
            if (dIn === 0 && dOut === 0 && dCache === 0) return null;
            return buildCodexDelta(dIn, dOut, dCache, dReas);
          }
          // Counter decreased (session reset/rewound): fall back to last API call if positive
          if (curLast && (curLast.input > 0 || curLast.output > 0 || curLast.cacheRead > 0)) {
            return buildCodexDelta(curLast.input, curLast.output, curLast.cacheRead, curLast.reasoning);
          }
          return null;
        }

        // First observation for this thread in this process
        baseline = { threadId: key, ...curTotal };
        if (opts?.resumed) {
          // Resumed without rollout seed: never dump historical cumulative total into this hour
          if (curLast && (curLast.input > 0 || curLast.output > 0 || curLast.cacheRead > 0)) {
            return buildCodexDelta(curLast.input, curLast.output, curLast.cacheRead, curLast.reasoning);
          }
          return null;
        }
        if (curTotal.input === 0 && curTotal.output === 0 && curTotal.cacheRead === 0) return null;
        return buildCodexDelta(curTotal.input, curTotal.output, curTotal.cacheRead, curTotal.reasoning);
      }

      if (curLast && (curLast.input > 0 || curLast.output > 0 || curLast.cacheRead > 0)) {
        return buildCodexDelta(curLast.input, curLast.output, curLast.cacheRead, curLast.reasoning);
      }
      return null;
    },
  };
}

/**
 * Extract active context occupancy from a top-level Claude Agent SDK `assistant` message.
 * Subagent messages (`parent_tool_use_id != null`) are ignored because they run in separate
 * context windows and would corrupt the main session's context meter.
 */
export function extractClaudeAssistantContextTokens(
  assistantMessage: unknown,
): { contextTokens: number; model?: string } | null {
  const m = asRecord(assistantMessage);
  if (!m || m.type !== "assistant") return null;
  if (m.parent_tool_use_id != null) return null;
  const inner = asRecord(m.message);
  if (!inner) return null;
  const u = asRecord(inner.usage);
  if (!u) return null;
  const input = nonNegInt(u.input_tokens);
  const cacheCreate = nonNegInt(u.cache_creation_input_tokens);
  const cacheRead = nonNegInt(u.cache_read_input_tokens);
  const output = nonNegInt(u.output_tokens);
  if (input === null && cacheCreate === null && cacheRead === null && output === null) return null;
  const contextTokens = (input ?? 0) + (cacheCreate ?? 0) + (cacheRead ?? 0) + (output ?? 0);
  if (contextTokens <= 0) return null;
  const model = typeof inner.model === "string" && inner.model.trim() ? inner.model.trim() : undefined;
  return { contextTokens, ...(model ? { model } : {}) };
}

interface ParsedClaudeModelUsage {
  key: string;
  canonicalModel?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  contextWindow: number | null;
  costUSD: number | null;
}

function parseClaudeModelUsageEntries(raw: unknown): ParsedClaudeModelUsage[] {
  const rec = asRecord(raw);
  if (!rec) return [];
  const entries: ParsedClaudeModelUsage[] = [];
  for (const [key, val] of Object.entries(rec)) {
    const u = asRecord(val);
    if (!u) continue;
    const inputTokens = nonNegInt(u.inputTokens) ?? 0;
    const outputTokens = nonNegInt(u.outputTokens) ?? 0;
    const cacheReadInputTokens = nonNegInt(u.cacheReadInputTokens) ?? 0;
    const cacheCreationInputTokens = nonNegInt(u.cacheCreationInputTokens) ?? 0;
    const contextWindow = posInt(u.contextWindow);
    const costUSD = nonNegUsd(u.costUSD);
    const canonicalModel = typeof u.canonicalModel === "string" && u.canonicalModel.trim()
      ? u.canonicalModel.trim()
      : undefined;
    entries.push({
      key,
      canonicalModel,
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      cacheCreationInputTokens,
      contextWindow,
      costUSD,
    });
  }
  return entries;
}

function pickClaudeContextWindow(
  entries: ParsedClaudeModelUsage[],
  preferredModels: Array<string | null | undefined>,
): number | null {
  const withWindow = entries.filter((e) => e.contextWindow !== null);
  if (withWindow.length === 0) return null;
  for (const rawPref of preferredModels) {
    const pref = typeof rawPref === "string" ? rawPref.trim().toLowerCase() : "";
    if (!pref) continue;
    const exact = withWindow.find(
      (e) => e.key.toLowerCase() === pref || e.canonicalModel?.toLowerCase() === pref,
    );
    if (exact?.contextWindow) return exact.contextWindow;
  }
  // Fall back to the entry that processed the most tokens (the main loop model).
  withWindow.sort((a, b) => {
    const scoreA = a.inputTokens + a.cacheReadInputTokens + a.cacheCreationInputTokens + a.outputTokens;
    const scoreB = b.inputTokens + b.cacheReadInputTokens + b.cacheCreationInputTokens + b.outputTokens;
    return scoreB - scoreA;
  });
  return withWindow[0]!.contextWindow;
}

/**
 * Build a Hub-compatible `ContextUsageHeartbeatSnapshot` from a Claude Agent SDK
 * `result` message plus the last top-level `assistant` message's context token count.
 */
export function buildClaudeContextUsageSnapshot(opts: {
  resultMessage: unknown;
  lastAssistantContextTokens?: number | null;
  lastAssistantModel?: string | null;
  configuredModel?: string | null;
  nowIso?: string;
}): ContextUsageHeartbeatSnapshot | null {
  const m = asRecord(opts.resultMessage);
  if (!m) return null;
  const u = asRecord(m.usage);
  const modelEntries = parseClaudeModelUsageEntries(m.modelUsage);

  // Active context tokens: prefer last top-level assistant API call usage.
  // Fall back to result.usage ONLY when num_turns === 1 (single API call; multi-turn
  // result.usage is summed across tool steps and would overstate context occupancy).
  let context_tokens = posInt(opts.lastAssistantContextTokens);
  if (context_tokens === null && u && m.num_turns === 1) {
    const total = (nonNegInt(u.input_tokens) ?? 0)
      + (nonNegInt(u.cache_creation_input_tokens) ?? 0)
      + (nonNegInt(u.cache_read_input_tokens) ?? 0)
      + (nonNegInt(u.output_tokens) ?? 0);
    if (total > 0) context_tokens = total;
  }

  const context_limit = pickClaudeContextWindow(modelEntries, [opts.lastAssistantModel, opts.configuredModel]);

  let session_input: number | null = null;
  let session_output: number | null = null;
  let session_cache_read: number | null = null;
  if (modelEntries.length > 0) {
    session_input = modelEntries.reduce((acc, e) => acc + e.inputTokens, 0);
    session_output = modelEntries.reduce((acc, e) => acc + e.outputTokens, 0);
    session_cache_read = modelEntries.reduce((acc, e) => acc + e.cacheReadInputTokens, 0);
  } else if (u) {
    session_input = nonNegInt(u.input_tokens);
    session_output = nonNegInt(u.output_tokens);
    session_cache_read = nonNegInt(u.cache_read_input_tokens);
  }

  const cost_usd = nonNegUsd(m.total_cost_usd);

  if (
    context_tokens === null
    && context_limit === null
    && session_input === null
    && session_output === null
    && session_cache_read === null
    && cost_usd === null
  ) {
    return null;
  }

  return {
    observed_at: opts.nowIso ?? new Date().toISOString(),
    context_tokens,
    context_limit,
    session_input,
    session_output,
    session_cache_read,
    cost_usd,
  };
}
