/**
 * #6174 — Grok ACP model catalog, per-model reasoning efforts, optional per-model
 * context window limits (`totalContextTokens`), and hot-config capability sanitizer/projector.
 * Mirrors `codex-catalog.ts` 1:1 with strict allowlist sanitization on both ingest and read.
 */

const MAX_MODELS = 200;
const MAX_CONTEXT_TOKENS = 100_000_000;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const EFFORT_LIST_RE = /^[a-z][a-z0-9_-]{0,31}(,[a-z][a-z0-9_-]{0,31}){0,15}$/;

function isSafeModelSlug(slug: string): boolean {
  return MODEL_ID_RE.test(slug) && !/^https?:\/\//i.test(slug);
}

export function sanitizeGrokModelsList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= MAX_MODELS) break;
    if (typeof item !== "string") continue;
    const slug = item.trim();
    if (!isSafeModelSlug(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out.length > 0 ? out : null;
}

export function sanitizeGrokModelEfforts(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= MAX_MODELS) break;
    if (typeof item !== "string" || item.length > 400) continue;
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    const slug = item.slice(0, eq).trim();
    const list = item.slice(eq + 1).trim();
    if (!isSafeModelSlug(slug) || !EFFORT_LIST_RE.test(list) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(`${slug}=${list}`);
  }
  return out.length > 0 ? out : null;
}

export function sanitizeGrokModelContexts(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_MODELS) break;
    const slug = rawKey.trim();
    if (!isSafeModelSlug(slug)) continue;
    if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) continue;
    const rounded = Math.round(rawVal);
    if (!Number.isSafeInteger(rounded) || rounded <= 0 || rounded > MAX_CONTEXT_TOKENS) continue;
    out[slug] = rounded;
    count += 1;
  }
  return count > 0 ? out : null;
}

/** Ingest-time sanitizer called by `trustedConfigSnapshotForNode()` on `report_status`. */
export function sanitizeGrokCatalogSnapshotInPlace(copy: Record<string, unknown>): void {
  if ("grok_models" in copy) {
    const clean = sanitizeGrokModelsList(copy.grok_models);
    if (clean) copy.grok_models = clean;
    else delete copy.grok_models;
  }
  if ("grok_model_efforts" in copy) {
    const clean = sanitizeGrokModelEfforts(copy.grok_model_efforts);
    if (clean) copy.grok_model_efforts = clean;
    else delete copy.grok_model_efforts;
  }
  if ("grok_model_contexts" in copy) {
    const clean = sanitizeGrokModelContexts(copy.grok_model_contexts);
    if (clean) copy.grok_model_contexts = clean;
    else delete copy.grok_model_contexts;
  }
  if ("grok_hot_config_capable" in copy) {
    if (copy.grok_hot_config_capable !== true) delete copy.grok_hot_config_capable;
  }
  if ("grok_hot_model_capable" in copy) {
    if (copy.grok_hot_model_capable !== true) delete copy.grok_hot_model_capable;
  }
}

/** Read-time projection for `GET /api/nodes` and `GET /api/nodes/:id/config`. */
export function projectGrokCatalog(
  parsedSnapshot: unknown,
  opts?: { light?: boolean },
): {
  grok_models: string[] | null | undefined;
  grok_model_efforts: string[] | null | undefined;
  grok_model_contexts?: Record<string, number> | undefined;
  grok_hot_config_capable: true | null;
  grok_hot_model_capable: true | null;
} {
  const obj = parsedSnapshot && typeof parsedSnapshot === "object"
    ? (parsedSnapshot as Record<string, unknown>)
    : null;
  const light = opts?.light === true;
  const contexts = light ? undefined : sanitizeGrokModelContexts(obj?.grok_model_contexts);
  return {
    grok_models: light ? undefined : sanitizeGrokModelsList(obj?.grok_models),
    grok_model_efforts: light ? undefined : sanitizeGrokModelEfforts(obj?.grok_model_efforts),
    ...(contexts ? { grok_model_contexts: contexts } : {}),
    grok_hot_config_capable: obj?.grok_hot_config_capable === true ? true : null,
    grok_hot_model_capable: obj?.grok_hot_model_capable === true ? true : null,
  };
}
