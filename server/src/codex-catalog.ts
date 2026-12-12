/**
 * Codex model catalog & hot-config capability sanitizer/projector for Hub.
 * Strictly allows safe model slugs and `slug=effort1,effort2,...` entries only.
 */

const MAX_MODELS = 200;
const MODEL_ID_RE = /^[A-Za-z0-9._:/@+-]{1,200}$/;
const EFFORT_LIST_RE = /^[a-z][a-z0-9_-]{0,31}(,[a-z][a-z0-9_-]{0,31}){0,15}$/;

export function sanitizeCodexModelsList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= MAX_MODELS) break;
    if (typeof item !== "string") continue;
    const slug = item.trim();
    if (!MODEL_ID_RE.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out.length > 0 ? out : null;
}

export function sanitizeCodexModelEfforts(raw: unknown): string[] | null {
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
    if (!MODEL_ID_RE.test(slug) || !EFFORT_LIST_RE.test(list) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(`${slug}=${list}`);
  }
  return out.length > 0 ? out : null;
}

/** Ingest-time sanitizer called by `trustedConfigSnapshotForNode()` on `report_status`. */
export function sanitizeCodexCatalogSnapshotInPlace(copy: Record<string, unknown>): void {
  if ("codex_models" in copy) {
    const clean = sanitizeCodexModelsList(copy.codex_models);
    if (clean) copy.codex_models = clean;
    else delete copy.codex_models;
  }
  if ("codex_model_efforts" in copy) {
    const clean = sanitizeCodexModelEfforts(copy.codex_model_efforts);
    if (clean) copy.codex_model_efforts = clean;
    else delete copy.codex_model_efforts;
  }
  if ("codex_hot_config_capable" in copy) {
    if (copy.codex_hot_config_capable !== true) delete copy.codex_hot_config_capable;
  }
}

/** Read-time projection for `GET /api/nodes` and `GET /api/nodes/:id/config`. */
export function projectCodexCatalog(
  parsedSnapshot: unknown,
  opts?: { light?: boolean },
): {
  codex_models: string[] | null | undefined;
  codex_model_efforts: string[] | null | undefined;
  codex_hot_config_capable: true | null;
} {
  const obj = parsedSnapshot && typeof parsedSnapshot === "object"
    ? (parsedSnapshot as Record<string, unknown>)
    : null;
  const light = opts?.light === true;
  return {
    codex_models: light ? undefined : sanitizeCodexModelsList(obj?.codex_models),
    codex_model_efforts: light ? undefined : sanitizeCodexModelEfforts(obj?.codex_model_efforts),
    codex_hot_config_capable: obj?.codex_hot_config_capable === true ? true : null,
  };
}
