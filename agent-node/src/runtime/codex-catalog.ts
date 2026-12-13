import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CodexCatalogSnapshot {
  models: string[];
  efforts: string[];
}

export const CODEX_CATALOG_MAX_MODELS = 200;
const MODEL_ID_RE = /^[A-Za-z0-9._:/@+-]{1,200}$/;
const EFFORT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function resolveCodexModelsCachePath(codexHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = codexHome && codexHome.trim()
    ? codexHome.trim()
    : (env.CODEX_HOME && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : join(homedir(), ".codex"));
  return join(home, "models_cache.json");
}

function extractEfforts(entry: Record<string, unknown>): string[] {
  const rawLevels = entry.supported_reasoning_levels
    ?? entry.supportedReasoningEfforts
    ?? entry.supported_reasoning_efforts
    ?? entry.reasoning_levels
    ?? entry.reasoningEfforts;
  if (!Array.isArray(rawLevels)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawLevels) {
    const rawEffort = typeof item === "string"
      ? item
      : (item && typeof item === "object"
        ? ((item as Record<string, unknown>).effort ?? (item as Record<string, unknown>).reasoningEffort)
        : undefined);
    if (typeof rawEffort !== "string") continue;
    const normalized = rawEffort.trim().toLowerCase();
    if (!EFFORT_ID_RE.test(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Parse Codex model metadata from either `models_cache.json` (`{ models: [...] }`)
 * or `codex app-server`'s `model/list` RPC response (`{ data: [...] }` / `{ models: [...] }`).
 * Only emits safe model slugs and reasoning-effort names; never emits prose, URLs, or credentials.
 */
export function parseCodexModelsCatalog(raw: unknown): CodexCatalogSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.models)
    ? obj.models
    : (Array.isArray(obj.data) ? obj.data : null);
  if (!list) return null;

  const seenModels = new Set<string>();
  const models: string[] = [];
  const efforts: string[] = [];

  for (const item of list) {
    if (models.length >= CODEX_CATALOG_MAX_MODELS) break;
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (entry.visibility === "hide" || entry.hidden === true) continue;
    const rawSlug = entry.slug ?? entry.id ?? entry.model;
    if (typeof rawSlug !== "string") continue;
    const slug = rawSlug.trim();
    if (!MODEL_ID_RE.test(slug) || seenModels.has(slug)) continue;
    seenModels.add(slug);
    models.push(slug);
    const levels = extractEfforts(entry);
    if (levels.length > 0) {
      const compact = `${slug}=${levels.join(",")}`;
      if (compact.length <= 400) efforts.push(compact);
    }
  }

  return models.length > 0 ? { models, efforts } : null;
}

/** Read and parse `<codexHome>/models_cache.json`. Missing or malformed files return `null`. */
export function readCodexModelsCatalog(
  codexHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): CodexCatalogSnapshot | null {
  try {
    const path = resolveCodexModelsCachePath(codexHome, env);
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parseCodexModelsCatalog(parsed);
  } catch {
    return null;
  }
}
