// #6757 (parent #6721 / GH #4469 PR1): Per-turn token attribution ledger with
// idempotent dedup, anti-double-counting invariants, and three-state cost accounting.
//
// Invariants (locked by unit + HTTP + PG translation tests):
//   1. Idempotent dedup: PK (network_id, node_id, turn_key) with ON CONFLICT DO NOTHING.
//      Retrying a turn_key neither duplicates the turn row nor double-increments `node_token_usage`.
//   2. Zero double-counting:
//      - `uncached_input_tokens` and `cache_read_tokens` are disjoint (`total_input_tokens = uncached + cache`).
//      - `output_tokens` is total billable output INCLUDING `reasoning_tokens` (`0 <= reasoning <= output`).
//        `reasoning_tokens` is never added on top of `output_tokens` in totals or pricing.
//   3. Three-state cost accounting (unknown price is NEVER coerced to 0):
//      - `actual_cost_usd`: upstream reported bill (`reported_cost_usd`), else null.
//      - `estimated_cost_usd`: API list estimate when `billing_mode === "api"` and priced, else null.
//      - `api_equivalent_usd`: API list equivalent when `billing_mode === "subscription"` and priced, else null.
//      - `pricing_status`: `"known" | "partial" | "unknown"`. Unknown models yield null + `"unknown"`.

import { db } from "./db.js";
import { getTurnPriceRule, rateAt, type TurnPriceRule } from "./turn-price-rules.js";
import { appendNodeScopeFilter, currentHourUtc, reportTokenUsage, type TokenUsageReadOpts } from "./node-token-usage.js";

export const TURN_TOKEN_USAGE_DDL = `
  CREATE TABLE IF NOT EXISTS node_turn_token_usage (
    network_id TEXT NOT NULL, node_id TEXT NOT NULL, turn_key TEXT NOT NULL,
    task_id TEXT, session_key TEXT, hour TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT 'unknown', billing_mode TEXT NOT NULL DEFAULT 'unknown',
    uncached_input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    reported_cost_usd REAL, estimated_cost_usd REAL, api_equivalent_usd REAL,
    pricing_status TEXT NOT NULL DEFAULT 'unknown',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (network_id, node_id, turn_key)
  );
  CREATE INDEX IF NOT EXISTS idx_turn_usage_task ON node_turn_token_usage(network_id, task_id);
  CREATE INDEX IF NOT EXISTS idx_turn_usage_hour ON node_turn_token_usage(network_id, hour, node_id);
  CREATE INDEX IF NOT EXISTS idx_turn_usage_session ON node_turn_token_usage(network_id, node_id, session_key);
`;
db.exec(TURN_TOKEN_USAGE_DDL);
// Keep old ledger rows unknown. A separate currency column avoids changing the
// meaning of any existing USD sum and needs no exchange-rate assumptions.
try {
  db.exec("ALTER TABLE node_turn_token_usage ADD COLUMN list_cost_cny REAL");
} catch (err) {
  if (!/duplicate column name|already exists/i.test(String(err)) && (err as { code?: string }).code !== "42701") throw err;
}

interface CnyAmounts { estimated_cost_cny?: number; api_equivalent_cny?: number }
function cnyAmounts(estimate: number | string | null, equivalent: number | string | null): CnyAmounts {
  return {
    ...(estimate == null ? {} : { estimated_cost_cny: roundAmount(Number(estimate)) }),
    ...(equivalent == null ? {} : { api_equivalent_cny: roundAmount(Number(equivalent)) }),
  };
}
function turnCny(mode: string, value: number | string | null): CnyAmounts {
  return cnyAmounts(mode === "api" ? value : null, mode === "subscription" ? value : null);
}

export type BillingMode = "api" | "subscription" | "unknown";
export type PricingStatus = "known" | "partial" | "unknown";
export interface ModelListPricing { inputPer1M: number; cacheReadPer1M: number; outputPer1M: number }

/** Official API list prices (USD per 1M tokens). Unlisted models return null ("unknown"), never 0. */
export const MODEL_LIST_PRICING_USD_PER_1M: Readonly<Record<string, ModelListPricing>> = {
  "gpt-5": { inputPer1M: 1.25, cacheReadPer1M: 0.125, outputPer1M: 10.0 },
  "gpt-5-mini": { inputPer1M: 0.25, cacheReadPer1M: 0.025, outputPer1M: 2.0 },
  "gpt-5-nano": { inputPer1M: 0.05, cacheReadPer1M: 0.005, outputPer1M: 0.4 },
  "gpt-5.2-codex": { inputPer1M: 1.75, cacheReadPer1M: 0.175, outputPer1M: 14.0 },
  "gpt-5.3-codex": { inputPer1M: 1.75, cacheReadPer1M: 0.175, outputPer1M: 14.0 },
  "gpt-5.4": { inputPer1M: 2.5, cacheReadPer1M: 0.25, outputPer1M: 15.0 },
  "gpt-4.1": { inputPer1M: 2.0, cacheReadPer1M: 0.5, outputPer1M: 8.0 },
  "gpt-4.1-mini": { inputPer1M: 0.4, cacheReadPer1M: 0.1, outputPer1M: 1.6 },
  "gpt-4o": { inputPer1M: 2.5, cacheReadPer1M: 1.25, outputPer1M: 10.0 },
  "gpt-4o-mini": { inputPer1M: 0.15, cacheReadPer1M: 0.075, outputPer1M: 0.6 },
  "o3": { inputPer1M: 2.0, cacheReadPer1M: 0.5, outputPer1M: 8.0 },
  "o4-mini": { inputPer1M: 1.1, cacheReadPer1M: 0.275, outputPer1M: 4.4 },
  "claude-opus-4-6": { inputPer1M: 15.0, cacheReadPer1M: 1.5, outputPer1M: 75.0 },
  "claude-opus-4-5": { inputPer1M: 15.0, cacheReadPer1M: 1.5, outputPer1M: 75.0 },
  "claude-opus-4": { inputPer1M: 15.0, cacheReadPer1M: 1.5, outputPer1M: 75.0 },
  "claude-sonnet-4-6": { inputPer1M: 3.0, cacheReadPer1M: 0.3, outputPer1M: 15.0 },
  "claude-sonnet-4-5": { inputPer1M: 3.0, cacheReadPer1M: 0.3, outputPer1M: 15.0 },
  "claude-sonnet-4": { inputPer1M: 3.0, cacheReadPer1M: 0.3, outputPer1M: 15.0 },
  "claude-3-7-sonnet": { inputPer1M: 3.0, cacheReadPer1M: 0.3, outputPer1M: 15.0 },
  "claude-3-5-sonnet": { inputPer1M: 3.0, cacheReadPer1M: 0.3, outputPer1M: 15.0 },
  "claude-haiku-4-5": { inputPer1M: 0.8, cacheReadPer1M: 0.08, outputPer1M: 4.0 },
  "claude-3-5-haiku": { inputPer1M: 0.8, cacheReadPer1M: 0.08, outputPer1M: 4.0 },
  "gemini-2.5-pro": { inputPer1M: 1.25, cacheReadPer1M: 0.125, outputPer1M: 10.0 },
  "gemini-2.5-flash": { inputPer1M: 0.3, cacheReadPer1M: 0.03, outputPer1M: 2.5 },
  "gemini-3-pro": { inputPer1M: 2.0, cacheReadPer1M: 0.2, outputPer1M: 12.0 },
  "gemini-3-flash": { inputPer1M: 0.5, cacheReadPer1M: 0.05, outputPer1M: 3.0 },
  "deepseek-chat": { inputPer1M: 0.27, cacheReadPer1M: 0.07, outputPer1M: 1.1 },
  "deepseek-v3": { inputPer1M: 0.27, cacheReadPer1M: 0.07, outputPer1M: 1.1 },
  "deepseek-reasoner": { inputPer1M: 0.55, cacheReadPer1M: 0.14, outputPer1M: 2.19 },
  "deepseek-r1": { inputPer1M: 0.55, cacheReadPer1M: 0.14, outputPer1M: 2.19 },
  "qwen-max": { inputPer1M: 1.6, cacheReadPer1M: 0.32, outputPer1M: 6.4 },
  "qwen-plus": { inputPer1M: 0.4, cacheReadPer1M: 0.08, outputPer1M: 1.2 },
  "qwen-turbo": { inputPer1M: 0.05, cacheReadPer1M: 0.01, outputPer1M: 0.2 },
  "qwen3-coder-plus": { inputPer1M: 1.0, cacheReadPer1M: 0.2, outputPer1M: 5.0 },
  "grok-4": { inputPer1M: 3.0, cacheReadPer1M: 0.75, outputPer1M: 15.0 },
  "grok-3": { inputPer1M: 3.0, cacheReadPer1M: 0.75, outputPer1M: 15.0 },
  "grok-code-fast-1": { inputPer1M: 0.2, cacheReadPer1M: 0.02, outputPer1M: 1.5 },
};

const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const PROVIDER_PREFIX_RE = /^[a-z0-9._-]+\//;
const SNAPSHOT_SUFFIX_RE = /-(?:latest|\d{8}|\d{4}-\d{2}-\d{2}|preview(?:[.-][a-z0-9]+)*)$/;
const BILLING_MODES = new Set<BillingMode>(["api", "subscription", "unknown"]);
const roundAmount = (v: number): number => Number(v.toFixed(6));
const addNullable = (a: number | null, b: number | null): number | null => (b === null ? a : (a ?? 0) + b);

export function lookupModelPricing(model: string | null | undefined): ModelListPricing | null {
  if (typeof model !== "string") return null;
  const cleaned = model.trim().toLowerCase().replace(PROVIDER_PREFIX_RE, "");
  if (!cleaned || cleaned === "unknown") return null;
  if (MODEL_LIST_PRICING_USD_PER_1M[cleaned]) return MODEL_LIST_PRICING_USD_PER_1M[cleaned];
  const stripped = cleaned.replace(SNAPSHOT_SUFFIX_RE, "");
  return stripped !== cleaned ? (MODEL_LIST_PRICING_USD_PER_1M[stripped] ?? null) : null;
}

export function computeListCostUsd(
  uncachedInputTokens: number, cacheReadTokens: number, outputTokens: number, pricing: ModelListPricing,
): number {
  return roundAmount((uncachedInputTokens * pricing.inputPer1M + cacheReadTokens * pricing.cacheReadPer1M + outputTokens * pricing.outputPer1M) / 1_000_000);
}

export interface TurnPricingBreakdown {
  actualCostUsd: number | null;
  estimatedCostUsd: number | null;
  apiEquivalentUsd: number | null;
  pricingStatus: "known" | "unknown";
  listCostCny?: number;
}

export function evaluateTurnPricing(args: {
  model: string; billingMode: BillingMode; uncachedInputTokens: number;
  cacheReadTokens: number; outputTokens: number; reportedCostUsd: number | null;
  custom?: { rule: TurnPriceRule; hour: string } | null;
}): TurnPricingBreakdown {
  const actualCostUsd = args.reportedCostUsd === null ? null : roundAmount(args.reportedCostUsd);
  const rates = args.custom && rateAt(args.custom.rule, args.custom.hour);
  const pricing = rates
    ? { inputPer1M: rates.input, cacheReadPer1M: rates.cache, outputPer1M: rates.output }
    : lookupModelPricing(args.model);
  const listCost = pricing ? computeListCostUsd(args.uncachedInputTokens, args.cacheReadTokens, args.outputTokens, pricing) : null;
  if (args.custom?.rule.currency === "CNY" && listCost !== null && args.billingMode !== "unknown") {
    return { actualCostUsd, estimatedCostUsd: null, apiEquivalentUsd: null, listCostCny: listCost, pricingStatus: "known" };
  }
  const estimatedCostUsd = args.billingMode === "api" && listCost !== null ? listCost : null;
  const apiEquivalentUsd = args.billingMode === "subscription" && listCost !== null ? listCost : null;
  return {
    actualCostUsd, estimatedCostUsd, apiEquivalentUsd,
    pricingStatus: actualCostUsd !== null || estimatedCostUsd !== null || apiEquivalentUsd !== null ? "known" : "unknown",
  };
}

export interface TurnTokenUsageInput {
  networkId: string; nodeId: string; turnKey: string;
  taskId?: string | null; sessionKey?: string | null; hour?: string | null;
  model?: string | null; billingMode?: string | null;
  uncachedInputTokens?: number | null; inputTokens?: number | null;
  cacheReadTokens?: number | null; outputTokens?: number | null; reasoningTokens?: number | null;
  reportedCostUsd?: number | null; costUsd?: number | null;
}

export type ReportTurnTokenUsageResult =
  | {
      ok: true; deduplicated: boolean; network_id: string; node_id: string; turn_key: string;
      task_id: string | null; session_key: string | null; hour: string; model: string;
      estimated_cost_cny?: number; api_equivalent_cny?: number;
      billing_mode: BillingMode; pricing_status: "known" | "unknown";
      actual_cost_usd: number | null; estimated_cost_usd: number | null; api_equivalent_usd: number | null;
    }
  | { ok: false; error: string };

function parseNonNegInt(v: unknown, field: string): { ok: true; value: number } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, value: 0 };
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || !Number.isInteger(v) || !Number.isSafeInteger(v)) {
    return { ok: false, error: `invalid_${field}` };
  }
  return { ok: true, value: v };
}

function parseOptionalUsd(v: unknown, field: string): { ok: true; value: number | null } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return { ok: false, error: `invalid_${field}` };
  return { ok: true, value: roundAmount(v) };
}

function parseOptionalId(v: unknown, field: string): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v === undefined || v === null || v === "") return { ok: true, value: null };
  if (typeof v !== "string") return { ok: false, error: `invalid_${field}` };
  const s = v.trim();
  if (!s) return { ok: true, value: null };
  return s.length <= 200 ? { ok: true, value: s } : { ok: false, error: `invalid_${field}` };
}

export function reportTurnTokenUsage(input: TurnTokenUsageInput): ReportTurnTokenUsageResult {
  const turnKey = typeof input.turnKey === "string" ? input.turnKey.trim() : "";
  if (!turnKey || turnKey.length > 200) return { ok: false, error: "invalid_turn_key" };
  const taskId = parseOptionalId(input.taskId, "task_id");
  if (!taskId.ok) return taskId;
  const sessionKey = parseOptionalId(input.sessionKey, "session_key");
  if (!sessionKey.ok) return sessionKey;
  const hour = typeof input.hour === "string" && input.hour.trim() ? input.hour.trim() : currentHourUtc();
  if (!HOUR_RE.test(hour) || !Number.isFinite(Date.parse(hour + ":00:00Z"))
      || new Date(hour + ":00:00Z").toISOString().slice(0, 13) !== hour) return { ok: false, error: "invalid_hour" };
  const rawModel = typeof input.model === "string" ? input.model.trim() : "";
  if (rawModel.length > 100) return { ok: false, error: "invalid_model" };
  const model = rawModel || "unknown";
  const rawMode = input.billingMode == null || input.billingMode === "" ? "unknown" : String(input.billingMode).trim().toLowerCase();
  if (!BILLING_MODES.has(rawMode as BillingMode)) return { ok: false, error: "invalid_billing_mode" };


  const hasUncached = input.uncachedInputTokens != null;
  const uncached = parseNonNegInt(hasUncached ? input.uncachedInputTokens : input.inputTokens, "uncached_input_tokens");
  if (!uncached.ok) return uncached;
  if (hasUncached && input.inputTokens != null) {
    const alias = parseNonNegInt(input.inputTokens, "input_tokens");
    if (!alias.ok) return alias;
    if (alias.value !== uncached.value) return { ok: false, error: "ambiguous_input_tokens" };
  }
  const cacheRead = parseNonNegInt(input.cacheReadTokens, "cache_read_tokens");
  if (!cacheRead.ok) return cacheRead;
  const output = parseNonNegInt(input.outputTokens, "output_tokens");
  if (!output.ok) return output;
  const reasoning = parseNonNegInt(input.reasoningTokens, "reasoning_tokens");
  if (!reasoning.ok) return reasoning;
  if (reasoning.value > output.value) return { ok: false, error: "reasoning_tokens_exceeds_output_tokens" };

  const hasReportedCost = input.reportedCostUsd != null;
  const reportedCost = parseOptionalUsd(hasReportedCost ? input.reportedCostUsd : input.costUsd, "reported_cost_usd");
  if (!reportedCost.ok) return reportedCost;
  if (hasReportedCost && input.costUsd != null) {
    const aliasCost = parseOptionalUsd(input.costUsd, "cost_usd");
    if (!aliasCost.ok) return aliasCost;
    if (aliasCost.value !== reportedCost.value) return { ok: false, error: "ambiguous_cost_usd" };
  }
  if (uncached.value === 0 && cacheRead.value === 0 && output.value === 0 && reportedCost.value === null) {
    return { ok: false, error: "empty_token_usage" };
  }

  const outcome = db.transaction(() => {
    const { rule } = getTurnPriceRule(input.networkId, input.nodeId, model);
    const billingMode = rule && rule.billing_mode !== "auto" ? rule.billing_mode : rawMode as BillingMode;
    const pricing = evaluateTurnPricing({
      model, billingMode, uncachedInputTokens: uncached.value, custom: rule && { rule, hour },
      cacheReadTokens: cacheRead.value, outputTokens: output.value, reportedCostUsd: reportedCost.value,
    });
    const res = db.run(
      `INSERT INTO node_turn_token_usage (
         network_id, node_id, turn_key, task_id, session_key, hour, model, billing_mode,
         uncached_input_tokens, cache_read_tokens, output_tokens, reasoning_tokens,
         reported_cost_usd, estimated_cost_usd, api_equivalent_usd, pricing_status, list_cost_cny, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, datetime('now'))
       ON CONFLICT(network_id, node_id, turn_key) DO NOTHING`,
      [
        input.networkId, input.nodeId, turnKey, taskId.value, sessionKey.value, hour, model, billingMode,
        uncached.value, cacheRead.value, output.value, reasoning.value,
        pricing.actualCostUsd, pricing.estimatedCostUsd, pricing.apiEquivalentUsd, pricing.pricingStatus, pricing.listCostCny ?? null,
      ],
    );
    if (res.changes > 0) {
      reportTokenUsage({
        networkId: input.networkId, nodeId: input.nodeId, hour, model,
        inputTokens: uncached.value, outputTokens: output.value,
        cacheReadTokens: cacheRead.value, turns: 1, costUsd: pricing.actualCostUsd,
      });
      return { deduplicated: false as const, stored: null, pricing, billingMode };
    }
    const existing = db.get<{
      task_id: string | null; session_key: string | null; hour: string; model: string; billing_mode: string;
      reported_cost_usd: number | string | null; estimated_cost_usd: number | string | null;
      api_equivalent_usd: number | string | null; list_cost_cny: number | string | null; pricing_status: string;
    }>(
      `SELECT task_id, session_key, hour, model, billing_mode,
              reported_cost_usd, estimated_cost_usd, api_equivalent_usd, list_cost_cny, pricing_status
         FROM node_turn_token_usage WHERE network_id = ?1 AND node_id = ?2 AND turn_key = ?3`,
      input.networkId, input.nodeId, turnKey,
    );
    return { deduplicated: true as const, stored: existing, pricing, billingMode };
  });

  const { billingMode, pricing } = outcome;
  if (outcome.deduplicated && outcome.stored) {
    const s = outcome.stored;
    return {
      ok: true, deduplicated: true, network_id: input.networkId, node_id: input.nodeId, turn_key: turnKey,
      task_id: s.task_id ?? null, session_key: s.session_key ?? null, hour: s.hour, model: s.model,
      billing_mode: BILLING_MODES.has(s.billing_mode as BillingMode) ? (s.billing_mode as BillingMode) : "unknown",
      pricing_status: s.pricing_status === "known" ? "known" : "unknown",
      ...turnCny(s.billing_mode, s.list_cost_cny),
      actual_cost_usd: s.reported_cost_usd == null ? null : roundAmount(Number(s.reported_cost_usd)),
      estimated_cost_usd: s.estimated_cost_usd == null ? null : roundAmount(Number(s.estimated_cost_usd)),
      api_equivalent_usd: s.api_equivalent_usd == null ? null : roundAmount(Number(s.api_equivalent_usd)),
    };
  }
  return {
    ok: true, deduplicated: false, network_id: input.networkId, node_id: input.nodeId, turn_key: turnKey,
    task_id: taskId.value, session_key: sessionKey.value, hour, model, billing_mode: billingMode,
    ...turnCny(billingMode, pricing.listCostCny ?? null),
    pricing_status: pricing.pricingStatus, actual_cost_usd: pricing.actualCostUsd,
    estimated_cost_usd: pricing.estimatedCostUsd, api_equivalent_usd: pricing.apiEquivalentUsd,
  };
}

interface StoredTurnRow {
  node_id: string; task_id: string | null; session_key: string | null; model: string; billing_mode: string;
  uncached_input_tokens: number | string; cache_read_tokens: number | string;
  output_tokens: number | string; reasoning_tokens: number | string;
  reported_cost_usd: number | string | null; estimated_cost_usd: number | string | null;
  api_equivalent_usd: number | string | null; list_cost_cny: number | string | null; pricing_status: string;
}

export interface TurnTokenUsageModelBucket extends CnyAmounts {
  model: string; billing_mode: BillingMode; turn_count: number;
  uncached_input_tokens: number; cache_read_tokens: number; total_input_tokens: number;
  output_tokens: number; reasoning_tokens: number; total_tokens: number; total_tokens_with_cache: number;
  actual_cost_usd: number | null; estimated_cost_usd: number | null; api_equivalent_usd: number | null;
  pricing_status: PricingStatus;
}

export interface TurnTokenUsageSummary extends CnyAmounts {
  has_turn_usage: boolean; turn_count: number;
  uncached_input_tokens: number; cache_read_tokens: number; total_input_tokens: number;
  output_tokens: number; reasoning_tokens: number; reasoning_included_in_output: true;
  total_tokens: number; total_tokens_with_cache: number; cache_hit_ratio: number | null;
  actual_cost_usd: number | null; estimated_cost_usd: number | null; api_equivalent_usd: number | null;
  pricing_status: PricingStatus; priced_turn_count: number; unpriced_turn_count: number;
  billing_modes: BillingMode[]; by_model: TurnTokenUsageModelBucket[];
}

const resolvePricingStatus = (priced: number, unpriced: number): PricingStatus =>
  priced === 0 ? "unknown" : unpriced === 0 ? "known" : "partial";

function summarizeTurnRows(
  rows: readonly StoredTurnRow[],
  hiddenNodeIds?: ReadonlySet<string> | null,
): { summary: TurnTokenUsageSummary; taskIds: Set<string>; nodeIds: Set<string> } {
  const taskIds = new Set<string>();
  const nodeIds = new Set<string>();
  if (rows.length === 0) {
    return {
      taskIds, nodeIds,
      summary: {
        has_turn_usage: false, turn_count: 0,
        uncached_input_tokens: 0, cache_read_tokens: 0, total_input_tokens: 0,
        output_tokens: 0, reasoning_tokens: 0, reasoning_included_in_output: true,
        total_tokens: 0, total_tokens_with_cache: 0, cache_hit_ratio: null,
        actual_cost_usd: null, estimated_cost_usd: null, api_equivalent_usd: null,
        pricing_status: "unknown", priced_turn_count: 0, unpriced_turn_count: 0,
        billing_modes: [], by_model: [],
      },
    };
  }

  let uncached = 0, cacheRead = 0, output = 0, reasoning = 0, pricedTurns = 0, unpricedTurns = 0;
  let actualSum: number | null = null, estimatedSum: number | null = null, equivalentSum: number | null = null;
  let estCny: number | null = null, eqCny: number | null = null;
  const billingModes = new Set<BillingMode>();
  const buckets = new Map<string, {
    model: string; billingMode: BillingMode; turns: number;
    uncached: number; cacheRead: number; output: number; reasoning: number;
    actual: number | null; estimated: number | null; equivalent: number | null;
    estCny: number | null; eqCny: number | null; priced: number; unpriced: number;
  }>();

  for (const r of rows) {
    nodeIds.add(r.node_id);
    if (r.task_id) taskIds.add(r.task_id);
    const u = Number(r.uncached_input_tokens ?? 0), c = Number(r.cache_read_tokens ?? 0);
    const o = Number(r.output_tokens ?? 0), reas = Number(r.reasoning_tokens ?? 0);
    const mode: BillingMode = BILLING_MODES.has(r.billing_mode as BillingMode) ? (r.billing_mode as BillingMode) : "unknown";
    const actual = r.reported_cost_usd == null ? null : Number(r.reported_cost_usd);
    const est = r.estimated_cost_usd == null ? null : Number(r.estimated_cost_usd);
    const eq = r.api_equivalent_usd == null ? null : Number(r.api_equivalent_usd);
    const cny = turnCny(mode, r.list_cost_cny);
    const cnyEstimate = actual === null ? cny.estimated_cost_cny ?? null : null;
    const cnyEquivalent = cny.api_equivalent_cny ?? null;
    estCny = addNullable(estCny, cnyEstimate);
    eqCny = addNullable(eqCny, cnyEquivalent);
    const isPriced = r.pricing_status === "known" && (actual !== null || est !== null || eq !== null || r.list_cost_cny != null);

    uncached += u; cacheRead += c; output += o; reasoning += reas;
    actualSum = addNullable(actualSum, actual);
    estimatedSum = addNullable(estimatedSum, est);
    equivalentSum = addNullable(equivalentSum, eq);
    if (isPriced) pricedTurns += 1; else unpricedTurns += 1;
    billingModes.add(mode);

    const effModel = hiddenNodeIds?.has(r.node_id) ? "hidden" : r.model;
    const key = `${effModel}\0${mode}`;
    let b = buckets.get(key);
    if (!b) {
      b = { model: effModel, billingMode: mode, turns: 0, uncached: 0, cacheRead: 0, output: 0, reasoning: 0, actual: null, estimated: null, equivalent: null, estCny: null, eqCny: null, priced: 0, unpriced: 0 };
      buckets.set(key, b);
    }
    b.turns += 1; b.uncached += u; b.cacheRead += c; b.output += o; b.reasoning += reas;
    b.actual = addNullable(b.actual, actual);
    b.estimated = addNullable(b.estimated, est);
    b.equivalent = addNullable(b.equivalent, eq);
    b.estCny = addNullable(b.estCny, cnyEstimate);
    b.eqCny = addNullable(b.eqCny, cnyEquivalent);
    if (isPriced) b.priced += 1; else b.unpriced += 1;
  }

  const totalInput = uncached + cacheRead;
  const byModel: TurnTokenUsageModelBucket[] = [...buckets.values()].map((b) => {
    const bTotalIn = b.uncached + b.cacheRead;
    return {
      model: b.model, billing_mode: b.billingMode, turn_count: b.turns,
      uncached_input_tokens: b.uncached, cache_read_tokens: b.cacheRead, total_input_tokens: bTotalIn,
      output_tokens: b.output, reasoning_tokens: b.reasoning,
      total_tokens: b.uncached + b.output, total_tokens_with_cache: bTotalIn + b.output,
      actual_cost_usd: b.actual === null ? null : roundAmount(b.actual),
      estimated_cost_usd: b.estimated === null ? null : roundAmount(b.estimated),
      api_equivalent_usd: b.equivalent === null ? null : roundAmount(b.equivalent),
      ...cnyAmounts(b.estCny, b.eqCny),
      pricing_status: resolvePricingStatus(b.priced, b.unpriced),
    };
  }).sort((a, b) => (b.total_tokens - a.total_tokens) || a.model.localeCompare(b.model));

  return {
    taskIds, nodeIds,
    summary: {
      has_turn_usage: true, turn_count: rows.length,
      uncached_input_tokens: uncached, cache_read_tokens: cacheRead, total_input_tokens: totalInput,
      output_tokens: output, reasoning_tokens: reasoning, reasoning_included_in_output: true,
      total_tokens: uncached + output, total_tokens_with_cache: totalInput + output,
      cache_hit_ratio: totalInput > 0 ? Number((cacheRead / totalInput).toFixed(4)) : null,
      actual_cost_usd: actualSum === null ? null : roundAmount(actualSum),
      estimated_cost_usd: estimatedSum === null ? null : roundAmount(estimatedSum),
      api_equivalent_usd: equivalentSum === null ? null : roundAmount(equivalentSum),
      ...cnyAmounts(estCny, eqCny),
      pricing_status: resolvePricingStatus(pricedTurns, unpricedTurns),
      priced_turn_count: pricedTurns, unpriced_turn_count: unpricedTurns,
      billing_modes: [...billingModes].sort(), by_model: byModel,
    },
  };
}

const TURN_SELECT = `SELECT node_id, task_id, session_key, model, billing_mode,
  uncached_input_tokens, cache_read_tokens, output_tokens, reasoning_tokens,
  reported_cost_usd, estimated_cost_usd, api_equivalent_usd, list_cost_cny, pricing_status
  FROM node_turn_token_usage`;

export function readTaskTurnTokenUsage(
  networkId: string, taskId: string, opts?: { hiddenNodeIds?: ReadonlySet<string> | null },
): { summary: TurnTokenUsageSummary; nodeIds: Set<string>; singleSession: string | null } {
  const rows = db.all<StoredTurnRow>(
    `${TURN_SELECT} WHERE network_id = ?1 AND task_id = ?2 ORDER BY created_at ASC, turn_key ASC`,
    networkId, taskId,
  );
  const { summary, nodeIds } = summarizeTurnRows(rows, opts?.hiddenNodeIds);
  // Internal association only. A task which changed runtime, node or session
  // cannot identify the session of its reply. Missing keys must not be guessed.
  const key = rows[0]?.session_key;
  const singleSession = key && nodeIds.size === 1 && rows.every(r => r.session_key === key) ? key : null;
  return { summary, nodeIds, singleSession };
}

export function readSessionTurnTokenUsage(
  networkId: string, nodeId: string, sessionKey: string, opts?: { hiddenNodeIds?: ReadonlySet<string> | null },
): { summary: TurnTokenUsageSummary; taskCount: number } {
  const rows = db.all<StoredTurnRow>(
    `${TURN_SELECT} WHERE network_id = ?1 AND node_id = ?2 AND session_key = ?3 ORDER BY created_at ASC, turn_key ASC`,
    networkId, nodeId, sessionKey,
  );
  const { summary, taskIds } = summarizeTurnRows(rows, opts?.hiddenNodeIds);
  return { summary, taskCount: taskIds.size };
}

/** Per-turn coverage only. A historical hourly aggregate cannot tell a missing
 * bill from an explicitly reported zero. Keep that legacy field unchanged. */
export interface TurnCostTotals extends CnyAmounts {
  turn_count: number;
  unpriced_turn_count: number;
  actual_cost_usd: number | null;
  /** Only API turns without a reported bill, so a turn never contributes twice. */
  estimated_only_usd: number | null;
  /** A subscription comparison is not a payment, even when a bill is also present. */
  api_equivalent_usd: number | null;
}

export function readNetworkTurnCosts(networkId: string, sinceHours: number, opts?: TokenUsageReadOpts) {
  const totals: TurnCostTotals = {
    turn_count: 0, unpriced_turn_count: 0,
    actual_cost_usd: null, estimated_only_usd: null, api_equivalent_usd: null,
  };
  const nodes: (TurnCostTotals & { node_id: string })[] = [];
  const hours = Math.max(1, Math.min(24 * 90, Math.floor(sinceHours)));
  const now = opts?.nowMs ?? Date.now();
  const params: string[] = [networkId, currentHourUtc(now - hours * 3_600_000), currentHourUtc(now)];
  const scope = appendNodeScopeFilter(params, "node_id", opts?.nodeId, opts?.allowedNodeIds);
  if (scope.empty) return { totals, nodes };

  // Aggregate once within the caller's visibility scope. No session, model,
  // task ID or user content is returned by this query.
  const rows = db.all<{
    node_id: string; turn_count: number | string; unpriced_turn_count: number | string;
    actual_cost_usd: number | string | null; estimated_only_usd: number | string | null;
    api_equivalent_usd: number | string | null;
    estimated_cost_cny: number | string | null; api_equivalent_cny: number | string | null;
  }>(
    `SELECT node_id, COUNT(*) AS turn_count,
            COUNT(*) - COUNT(COALESCE(reported_cost_usd, estimated_cost_usd, api_equivalent_usd, list_cost_cny)) AS unpriced_turn_count,
            SUM(reported_cost_usd) AS actual_cost_usd,
            SUM(CASE WHEN reported_cost_usd IS NULL THEN estimated_cost_usd END) AS estimated_only_usd,
            SUM(CASE WHEN reported_cost_usd IS NULL AND billing_mode = 'api' THEN list_cost_cny END) AS estimated_cost_cny,
            SUM(CASE WHEN billing_mode = 'subscription' THEN list_cost_cny END) AS api_equivalent_cny,
            SUM(api_equivalent_usd) AS api_equivalent_usd
       FROM node_turn_token_usage
      WHERE network_id = ?1 AND hour BETWEEN ?2 AND ?3${scope.clause}
      GROUP BY node_id ORDER BY node_id`,
    ...params,
  );
  const usd = (v: number | string | null) => v == null ? null : roundAmount(Number(v));
  for (const row of rows) {
    const node = {
      node_id: row.node_id, turn_count: Number(row.turn_count), unpriced_turn_count: Number(row.unpriced_turn_count),
      actual_cost_usd: usd(row.actual_cost_usd), estimated_only_usd: usd(row.estimated_only_usd),
      api_equivalent_usd: usd(row.api_equivalent_usd),
      ...cnyAmounts(row.estimated_cost_cny, row.api_equivalent_cny),
    };
    nodes.push(node);
    for (const key of ["estimated_cost_cny", "api_equivalent_cny"] as const) {
      if (node[key] != null) totals[key] = roundAmount((totals[key] ?? 0) + node[key]);
    }
    totals.turn_count += node.turn_count;
    totals.unpriced_turn_count += node.unpriced_turn_count;
    for (const key of ["actual_cost_usd", "estimated_only_usd", "api_equivalent_usd"] as const) {
      totals[key] = usd(addNullable(totals[key], node[key]));
    }
  }
  return { totals, nodes };
}

/** Opt-in UTC calendar month. Unknown prices are missing observations. A
 * subscription fee belongs to an account, which may span multiple nodes,
 * so clients choose the account scope and enter the fee locally. */
export function readSubscriptionMonth(networkId: string, opts?: TokenUsageReadOpts) {
  const through = currentHourUtc(opts?.nowMs ?? Date.now());
  const month = through.slice(0, 7);
  const params = [networkId, month + "-01T00", through];
  const scope = appendNodeScopeFilter(params, "node_id", opts?.nodeId, opts?.allowedNodeIds);
  const rows = scope.empty ? [] : db.all<{
    node_id: string; turn_count: number | string; unpriced_turn_count: number | string;
    api_equivalent_usd: number | string | null;
    api_equivalent_cny: number | string | null; cny_turn_count: number | string;
  }>(
    `SELECT node_id, COUNT(*) AS turn_count,
            COUNT(*) - COUNT(COALESCE(api_equivalent_usd, list_cost_cny)) AS unpriced_turn_count,
            COUNT(list_cost_cny) AS cny_turn_count, SUM(list_cost_cny) AS api_equivalent_cny,
            SUM(api_equivalent_usd) AS api_equivalent_usd
       FROM node_turn_token_usage
      WHERE network_id = ?1 AND hour BETWEEN ?2 AND ?3
        AND billing_mode = 'subscription'${scope.clause}
      GROUP BY node_id ORDER BY node_id`,
    ...params,
  );
  return {
    month, through,
    nodes: rows.map(row => ({
      node_id: row.node_id, turn_count: Number(row.turn_count),
      unpriced_turn_count: Number(row.unpriced_turn_count),
      ...(row.api_equivalent_cny == null ? {} : {
        api_equivalent_cny: roundAmount(Number(row.api_equivalent_cny)), cny_turn_count: Number(row.cny_turn_count),
      }),
      api_equivalent_usd: row.api_equivalent_usd == null ? null : roundAmount(Number(row.api_equivalent_usd)),
    })),
  };
}
