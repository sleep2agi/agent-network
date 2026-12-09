// #6047 (parent #5338, PR3) — OpenCode V2 (`@opencode/cli@2.0.22`) token, cost,
// and active context window parsing + heartbeat snapshot projection.
//
// Verified against live `@opencode/cli@2.0.22` `/openapi.json` and binary:
//   - GET /api/session/:id -> { data: Session.Info }
//       data.tokens: { input, output, reasoning, cache: { read, write } } (session cumulative)
//       data.cost:   number (Money.USD, session cumulative)
//       data.model:  { providerID, id, variant? }
//   - GET /api/session/:id/message?order=desc&limit=20 -> { data: Session.Message.Info[] }
//       Newest post-compaction `type === "assistant"` message with `tokens`:
//       context_tokens = input + output + reasoning + cache.read + cache.write
//       (matches OpenCode V2's own `Ws()` / `EC()` / `Np()` active-context calculation;
//        stops at `type === "compaction" && status === "completed"`).
//   - GET /api/model -> { location, data: Model.Info[] }
//       Model entry matching `providerID` + `id` (or `modelID`): `limit.context` (integer > 0).

export interface OpenCodeV2ModelRef {
  providerID: string;
  id: string;
}

export interface OpenCodeV2UsageSnapshot {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
  /** Session cumulative USD cost (`Session.Info.cost`), or `null` when unavailable. */
  costUsd?: number | null;
  /** Active context window token count from the latest post-compaction assistant turn, or `null`. */
  contextTokens?: number | null;
  /** Active model context window limit (`Model.Info.limit.context`), or `null`. */
  contextLimit?: number | null;
  /** ISO-8601 observation timestamp. */
  observedAt?: string;
}

/**
 * Lightweight heartbeat projection attached to `report_status.config_snapshot.opencode_usage`.
 * Strictly pure numeric counters + ISO timestamp; never carries message text or credentials.
 */
export interface OpenCodeUsageHeartbeatSnapshot {
  observed_at: string;
  context_tokens: number | null;
  context_limit: number | null;
  session_input: number | null;
  session_output: number | null;
  session_cache_read: number | null;
  cost_usd: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function posInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function nonNegUsd(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 1e6) / 1e6;
}

export function extractModelRef(raw: unknown): OpenCodeV2ModelRef | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const providerID = typeof rec.providerID === "string" ? rec.providerID.trim() : "";
  const id = typeof rec.id === "string"
    ? rec.id.trim()
    : typeof rec.modelID === "string"
      ? rec.modelID.trim()
      : "";
  if (!providerID || !id) return undefined;
  return { providerID, id };
}

/**
 * Extract active context tokens from `GET /api/session/:id/message?order=desc&limit=20`
 * (newest-first). Mirrors OpenCode V2's `Ws()` / `EC()`: stops at the first completed
 * compaction boundary and sums `input + output + reasoning + cache.read + cache.write`
 * of the newest post-compaction assistant message with `tokens`.
 */
export function extractContextTokensFromDescMessages(messagesBody: unknown): {
  contextTokens: number | null;
  modelRef?: OpenCodeV2ModelRef;
} {
  const rec = asRecord(messagesBody);
  const rows = Array.isArray(messagesBody)
    ? messagesBody
    : Array.isArray(rec?.data)
      ? rec.data
      : [];
  for (const item of rows) {
    const msg = asRecord(item);
    if (!msg) continue;
    if (msg.type === "compaction" && msg.status === "completed") break;
    if (msg.type !== "assistant") continue;
    const tokens = asRecord(msg.tokens);
    if (!tokens) continue;
    const cache = asRecord(tokens.cache);
    const input = nonNegInt(tokens.input);
    const output = nonNegInt(tokens.output);
    const reasoning = nonNegInt(tokens.reasoning);
    const cacheRead = nonNegInt(cache?.read);
    const cacheWrite = nonNegInt(cache?.write);
    if (
      input === null
      && output === null
      && reasoning === null
      && cacheRead === null
      && cacheWrite === null
    ) {
      continue;
    }
    const total = (input ?? 0) + (output ?? 0) + (reasoning ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    if (total <= 0) continue;
    return {
      contextTokens: total,
      modelRef: extractModelRef(msg.model),
    };
  }
  return { contextTokens: null };
}

/** Look up `Model.Info.limit.context` from `GET /api/model` for the exact `(providerID, id)` ref. */
export function lookupModelContextLimit(
  catalogBody: unknown,
  modelRef: OpenCodeV2ModelRef | undefined,
): number | null {
  if (!modelRef) return null;
  const rec = asRecord(catalogBody);
  const rows = Array.isArray(catalogBody)
    ? catalogBody
    : Array.isArray(rec?.data)
      ? rec.data
      : [];
  for (const item of rows) {
    const row = asRecord(item);
    if (!row || row.providerID !== modelRef.providerID) continue;
    if (row.id !== modelRef.id && row.modelID !== modelRef.id) continue;
    const limit = asRecord(row.limit);
    const context = posInt(limit?.context);
    if (context !== null) return context;
  }
  return null;
}

export function buildOpenCodeV2UsageSnapshot(opts: {
  sessionBody: unknown;
  messagesDescBody?: unknown;
  modelCatalogBody?: unknown;
  nowIso?: string;
}): OpenCodeV2UsageSnapshot | undefined {
  const raw = asRecord(opts.sessionBody);
  const data = asRecord(raw?.data) ?? raw;
  if (!data) return undefined;

  const tokensRec = asRecord(data.tokens);
  const cacheRec = asRecord(tokensRec?.cache);
  const input = nonNegInt(tokensRec?.input);
  const output = nonNegInt(tokensRec?.output);
  const reasoning = nonNegInt(tokensRec?.reasoning);
  const cacheRead = nonNegInt(cacheRec?.read);
  const cacheWrite = nonNegInt(cacheRec?.write);
  const costUsd = nonNegUsd(data.cost);

  const { contextTokens, modelRef: msgModelRef } = extractContextTokensFromDescMessages(opts.messagesDescBody);
  const activeModelRef = msgModelRef ?? extractModelRef(data.model);
  const contextLimit = lookupModelContextLimit(opts.modelCatalogBody, activeModelRef);

  const hasAnyToken = input !== null || output !== null || reasoning !== null || cacheRead !== null || cacheWrite !== null;
  if (!hasAnyToken && costUsd === null && contextTokens === null && contextLimit === null) {
    return undefined;
  }

  const cache = cacheRead !== null || cacheWrite !== null
    ? {
        ...(cacheRead !== null ? { read: cacheRead } : {}),
        ...(cacheWrite !== null ? { write: cacheWrite } : {}),
      }
    : undefined;

  return {
    ...(input !== null ? { input } : {}),
    ...(output !== null ? { output } : {}),
    ...(reasoning !== null ? { reasoning } : {}),
    ...(cache ? { cache } : {}),
    costUsd,
    contextTokens,
    contextLimit,
    observedAt: opts.nowIso ?? new Date().toISOString(),
  };
}

export function toOpenCodeUsageHeartbeatSnapshot(
  snapshot: OpenCodeV2UsageSnapshot | undefined,
  nowIso?: string,
): OpenCodeUsageHeartbeatSnapshot | null {
  if (!snapshot) return null;
  const context_tokens = nonNegInt(snapshot.contextTokens);
  const context_limit = posInt(snapshot.contextLimit);
  const session_input = nonNegInt(snapshot.input);
  const session_output = nonNegInt(snapshot.output);
  const session_cache_read = nonNegInt(snapshot.cache?.read);
  const cost_usd = nonNegUsd(snapshot.costUsd);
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
    observed_at: snapshot.observedAt ?? nowIso ?? new Date().toISOString(),
    context_tokens,
    context_limit,
    session_input,
    session_output,
    session_cache_read,
    cost_usd,
  };
}

export function opencodeUsageCountersChanged(
  prev: OpenCodeUsageHeartbeatSnapshot | null,
  next: OpenCodeUsageHeartbeatSnapshot | null,
): boolean {
  if (!prev && !next) return false;
  if (!prev || !next) return true;
  return prev.context_tokens !== next.context_tokens
    || prev.context_limit !== next.context_limit
    || prev.session_input !== next.session_input
    || prev.session_output !== next.session_output
    || prev.session_cache_read !== next.session_cache_read
    || prev.cost_usd !== next.cost_usd;
}
