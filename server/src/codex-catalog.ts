/**
 * Codex model catalog, hot-config capability & active model-source sanitizer/projector for Hub.
 * Strictly allows safe model slugs, `slug=effort1,effort2,...` entries, and redacted
 * `codex_model_source` snapshots (zero credentials, zero credential-bearing URLs).
 */

const MAX_MODELS = 200;
const MODEL_ID_RE = /^[A-Za-z0-9._:/@+-]{1,200}$/;
const EFFORT_LIST_RE = /^[a-z][a-z0-9_-]{0,31}(,[a-z][a-z0-9_-]{0,31}){0,15}$/;
const SAFE_PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_SOURCE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SECRET_SHAPED_PREFIX_RE = /^(?:sk-|npm_|ntok_|utok_|atok_|ctok_|dtok_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA|AIza|ya29\.|glpat-|eyJ)/i;
const SECRET_IN_TEXT_RE = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{4,}|Basic\s+[A-Za-z0-9+/=]{4,}|(?:sk-|npm_|ntok_|utok_|atok_|ctok_|dtok_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA[0-9A-Z]{8,}|AIza[0-9A-Za-z_-]{10,}|ya29\.|glpat-|eyJ[A-Za-z0-9_-]{8,}\.)[A-Za-z0-9._~+/=-]*|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|token)\s*[:=]\s*[^\s,;'"`]+)/i;
const URL_WITH_CREDS_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s/@"']+@/i;
const MAX_SAFE_INT = 1_000_000_000;
const MAX_EPOCH_MS = 9_999_999_999_999;

export type CodexModelSourceKind = "official_account" | "hub_provider";
export type CodexModelSourceProtocol = "openai-responses" | "openai-chat-completions";

export interface CodexModelSourceSnapshot {
  kind: CodexModelSourceKind;
  provider_id?: string | null;
  provider_label?: string | null;
  protocol?: CodexModelSourceProtocol | null;
  model?: string | null;
  revision?: number | null;
  generation?: number | null;
  pending?: boolean;
  updated_at?: number | null;
}

function sanitizeSafeSourceModel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.trim();
  if (!SAFE_SOURCE_MODEL_ID_RE.test(slug)) return null;
  if (slug.endsWith("/") || slug.includes("//") || slug.includes("..")) return null;
  if (SECRET_SHAPED_PREFIX_RE.test(slug)) return null;
  const segments = slug.split("/");
  if (segments.length > 4) return null;
  if (!segments.every((seg) => seg.length > 0 && /^[A-Za-z0-9]/.test(seg))) return null;
  return slug;
}

function sanitizeProviderLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (SECRET_SHAPED_PREFIX_RE.test(cleaned) || SECRET_IN_TEXT_RE.test(cleaned) || URL_WITH_CREDS_RE.test(cleaned)) {
    return null;
  }
  const chars = Array.from(cleaned);
  return chars.length <= 100 ? cleaned : chars.slice(0, 100).join("");
}

function sanitizeNonNegSafeInt(raw: unknown, max = MAX_SAFE_INT): number | null {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0 || raw > max) return null;
  return raw;
}

/**
 * Defense-in-depth sanitizer for `codex_model_source` (reported on heartbeat and
 * optionally returned as `activeSource` on provider relay acks).
 * Whitelists only safe metadata fields; never persists secrets or credential URLs.
 */
export function sanitizeCodexModelSource(raw: unknown): CodexModelSourceSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  if (kind !== "official_account" && kind !== "hub_provider") return null;

  const model = sanitizeSafeSourceModel(obj.model);
  const generation = sanitizeNonNegSafeInt(obj.generation);
  const pending = typeof obj.pending === "boolean" ? obj.pending : undefined;
  const updatedAt = sanitizeNonNegSafeInt(obj.updated_at, MAX_EPOCH_MS);

  if (kind === "official_account") {
    return {
      kind: "official_account",
      ...(model !== null ? { model } : {}),
      ...(generation !== null ? { generation } : {}),
      ...(pending !== undefined ? { pending } : {}),
      ...(updatedAt !== null ? { updated_at: updatedAt } : {}),
    };
  }

  // kind === "hub_provider": require a valid non-secret provider_id.
  if (
    typeof obj.provider_id !== "string"
    || !SAFE_PROVIDER_ID_RE.test(obj.provider_id.trim())
    || SECRET_SHAPED_PREFIX_RE.test(obj.provider_id.trim())
  ) {
    return null;
  }
  const providerId = obj.provider_id.trim();
  const providerLabel = sanitizeProviderLabel(obj.provider_label);
  const protocol: CodexModelSourceProtocol | null =
    obj.protocol === "openai-responses" || obj.protocol === "openai-chat-completions"
      ? obj.protocol
      : null;
  const revision = sanitizeNonNegSafeInt(obj.revision);

  return {
    kind: "hub_provider",
    provider_id: providerId,
    ...(providerLabel !== null ? { provider_label: providerLabel } : {}),
    ...(protocol !== null ? { protocol } : {}),
    ...(model !== null ? { model } : {}),
    ...(revision !== null ? { revision } : {}),
    ...(generation !== null ? { generation } : {}),
    ...(pending !== undefined ? { pending } : {}),
    ...(updatedAt !== null ? { updated_at: updatedAt } : {}),
  };
}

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
  if ("codex_provider_switch_capable" in copy) {
    if (copy.codex_provider_switch_capable !== true) delete copy.codex_provider_switch_capable;
  }
  if ("codex_model_source" in copy) {
    const clean = sanitizeCodexModelSource(copy.codex_model_source);
    if (clean) copy.codex_model_source = clean;
    else delete copy.codex_model_source;
  }
}

/** Read-time projection for `GET /api/nodes` (full & `light=1`) and `GET /api/nodes/:id/config`. */
export function projectCodexCatalog(
  parsedSnapshot: unknown,
  opts?: { light?: boolean },
): {
  codex_models: string[] | null | undefined;
  codex_model_efforts: string[] | null | undefined;
  codex_hot_config_capable: true | null;
  codex_provider_switch_capable: true | null;
  codex_model_source: CodexModelSourceSnapshot | null;
} {
  const obj = parsedSnapshot && typeof parsedSnapshot === "object"
    ? (parsedSnapshot as Record<string, unknown>)
    : null;
  const light = opts?.light === true;
  return {
    codex_models: light ? undefined : sanitizeCodexModelsList(obj?.codex_models),
    codex_model_efforts: light ? undefined : sanitizeCodexModelEfforts(obj?.codex_model_efforts),
    codex_hot_config_capable: obj?.codex_hot_config_capable === true ? true : null,
    codex_provider_switch_capable: obj?.codex_provider_switch_capable === true ? true : null,
    codex_model_source: sanitizeCodexModelSource(obj?.codex_model_source),
  };
}
