// #6046 (parent #5338) — Strict whitelist sanitizer for lightweight OpenCode V2
// session usage & context snapshots reported via `report_status.config_snapshot.opencode_usage`
// and projected on Hub REST (`/api/nodes`, `/api/status`) and MCP (`get_all_status`, `get_session_status`).
//
// Zero DB DDL migration: stored inside `nodes.config_snapshot` JSON and strictly
// sanitized both on ingest and on read projection. Pure counts only — no prose,
// prompts, file paths, or credentials can ever pass through.

export interface OpencodeUsageSnapshot {
  observed_at: string;
  context_tokens: number | null;
  context_limit: number | null;
  session_input: number | null;
  session_output: number | null;
  session_cache_read: number | null;
  cost_usd: number | null;
}

const MAX_ISO_LEN = 64;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function cleanIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ISO_LEN || !ISO_DATETIME_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function cleanNonNegativeInt(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  const rounded = Math.round(raw);
  if (!Number.isSafeInteger(rounded) || rounded < 0) return null;
  return rounded;
}

function cleanPositiveInt(raw: unknown): number | null {
  const n = cleanNonNegativeInt(raw);
  return n !== null && n > 0 ? n : null;
}

function cleanCostUsd(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  if (raw > 1e9) return null;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

export type ContextUsageSnapshot = OpencodeUsageSnapshot;

/**
 * Strictly validate and whitelist-project an untrusted `context_usage` / `opencode_usage` payload.
 * Returns a freshly constructed `ContextUsageSnapshot` containing ONLY the 7
 * whitelisted fields, or `null` if `observed_at` is missing/invalid or if none
 * of the numeric metric fields carry a valid value.
 */
export function sanitizeOpencodeUsage(raw: unknown): OpencodeUsageSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const observed_at = cleanIsoTimestamp(obj.observed_at);
  if (!observed_at) return null;

  const context_tokens = cleanNonNegativeInt(obj.context_tokens);
  const context_limit = cleanPositiveInt(obj.context_limit);
  const session_input = cleanNonNegativeInt(obj.session_input);
  const session_output = cleanNonNegativeInt(obj.session_output);
  const session_cache_read = cleanNonNegativeInt(obj.session_cache_read);
  const cost_usd = cleanCostUsd(obj.cost_usd);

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
    observed_at,
    context_tokens,
    context_limit,
    session_input,
    session_output,
    session_cache_read,
    cost_usd,
  };
}

/** Runtime-agnostic alias of `sanitizeOpencodeUsage` (same 7-field pure-numeric contract). */
export const sanitizeContextUsage = sanitizeOpencodeUsage;

/**
 * Extract the sanitized context/session usage snapshot from a node `config_snapshot`.
 * Prefers runtime-agnostic `context_usage` and falls back to legacy `opencode_usage`.
 */
export function extractSanitizedContextUsage(
  snapshot: { context_usage?: unknown; opencode_usage?: unknown } | null | undefined,
): ContextUsageSnapshot | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  return sanitizeContextUsage(snapshot.context_usage) ?? sanitizeOpencodeUsage(snapshot.opencode_usage);
}
