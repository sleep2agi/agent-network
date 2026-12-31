// #6174 — Grok ACP / CLI dynamic model catalog & context-window parser and cache.
//
// Real-wire protocol sources (verified in `docs/tests/p-grok-build-capability/t6-acp/`
// and `docs/tests/release-v2.5.0-preview.79.md`):
//   1. ACP `initialize` response: `result._meta.modelState.{currentModelId, availableModels}`
//   2. ACP `session/new` & `session/load` response: `result.models.{currentModelId, availableModels}`
//      plus optional standard ACP `result.configOptions`
//   3. ACP `_x.ai/models/update` notification: `{ currentModelId, availableModels }`
//      where each model item carries `{ modelId, name?, description?, _meta?: { totalContextTokens } }`
//   4. CLI `grok models` output (JSON or tabular/line text)
//
// Security & honesty invariants:
//   - Strict allowlist for model slugs and config option IDs/values (never leaks prose, URLs, or secrets).
//   - Never invents fallback/hardcoded model lists when unavailable.
//   - Probe failures never throw or block heartbeats.

import { spawnSync } from "node:child_process";

export const GROK_CATALOG_MAX_MODELS = 200;
const GROK_MAX_CONFIG_OPTIONS = 16;
const GROK_MAX_CONFIG_VALUES = 24;
const GROK_MAX_CONTEXT_TOKENS = 100_000_000;

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const EFFORT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const CONFIG_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const HEADER_LINE_RE = /^(available|models|model|id|name|usage|fetching|loading|error|warning|note|default|current|total|─+|═+|-+)$/i;
const NEEDS_LOGIN_RE = /(you are not authenticated|please (log ?in|sign ?in)|run:? ?grok (acp )?--?login|grok login|no supported non-interactive auth method|not (logged|signed) in|unauthori[sz]ed|missing.*api[_ ]?key|authentication required|invalid.*token)/i;

export type GrokLoginState = "logged_in" | "needs_login" | "unknown";

export interface GrokAcpConfigOption {
  id: string;
  category: string | null;
  currentValue: string | null;
  values: string[];
}

export interface GrokCatalogSnapshot {
  models: string[];
  currentModelId: string | null;
  contextLimits: Record<string, number>;
  /**
   * #6174 (verified live on grok 1.0.24 & 1.0.112 `initialize._meta.modelState` and
   * `_x.ai/models/list`): per-model supported reasoning effort tiers, e.g.
   * `{ "grok-4.6": ["xhigh", "high", "medium", "low"], "grok-4.5": ["high", "medium", "low"] }`.
   */
  modelEfforts: Record<string, string[]>;
  /** Compact `slug=effort1,effort2,...` list matching Hub `codex_model_efforts` projection format. */
  efforts: string[];
  /** Per-model default reasoning effort advertised by `_meta.reasoningEffort` / `default: true`. */
  defaultEfforts: Record<string, string>;
  configOptions: GrokAcpConfigOption[];
  /** Observed `result._meta.agentVersion` (e.g. `"1.0.112"`), when present. */
  agentVersion: string | null;
  /** Observed `result.agentCapabilities.promptCapabilities.image` (`true` on 1.0.112, `false` on 1.0.24). */
  supportsImagePrompt: boolean | null;
}

export interface GrokCatalogProbeResult {
  models: string[] | null;
  loginState: GrokLoginState;
  contextLimits: Record<string, number>;
  modelEfforts: Record<string, string[]>;
  efforts: string[];
  defaultEfforts: Record<string, string>;
  configOptions: GrokAcpConfigOption[];
}

export interface GrokCatalogProbeDeps {
  binary?: string;
  run?: (bin: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
  /** Optional non-blocking async runner (used by `cli.ts` so `grok models` never stalls heartbeats/SSE). */
  runAsync?: (bin: string, args: string[]) => Promise<{ status: number | null; stdout: string; stderr: string }>;
  timeoutMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sanitizeModelId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !MODEL_ID_RE.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

function sanitizeConfigSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !CONFIG_SLUG_RE.test(trimmed)) return null;
  return trimmed;
}

function sanitizeContextTokens(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (!Number.isSafeInteger(raw) || raw <= 0 || raw > GROK_MAX_CONTEXT_TOKENS) return null;
  return raw;
}

/** Only advertise limits belonging to the models actually sent to the Hub. */
export function grokCatalogContexts(models: string[], limits: unknown): Record<string, number> {
  const source = asRecord(limits);
  const out: Record<string, number> = {};
  if (!source) return out;
  for (const model of models.slice(0, GROK_CATALOG_MAX_MODELS)) {
    const id = sanitizeModelId(model);
    if (!id || !Object.prototype.hasOwnProperty.call(source, id)) continue;
    const value = sanitizeContextTokens(source[id]);
    if (value !== null) out[id] = value;
  }
  return out;
}

function parseConfigOptions(raw: unknown): GrokAcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: GrokAcpConfigOption[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (out.length >= GROK_MAX_CONFIG_OPTIONS) break;
    const obj = asRecord(item);
    if (!obj) continue;
    const id = sanitizeConfigSlug(obj.id ?? obj.optionId ?? obj.name);
    if (!id || seenIds.has(id)) continue;
    const category = sanitizeConfigSlug(obj.category);
    const currentValue = sanitizeConfigSlug(obj.currentValue ?? obj.current_value ?? obj.value);
    const rawOptions = Array.isArray(obj.options)
      ? obj.options
      : Array.isArray(obj.values)
        ? obj.values
        : [];
    const values: string[] = [];
    const seenValues = new Set<string>();
    for (const opt of rawOptions) {
      if (values.length >= GROK_MAX_CONFIG_VALUES) break;
      const candidate = typeof opt === "string"
        ? sanitizeConfigSlug(opt)
        : sanitizeConfigSlug(asRecord(opt)?.value ?? asRecord(opt)?.id);
      if (!candidate || seenValues.has(candidate)) continue;
      seenValues.add(candidate);
      values.push(candidate);
    }
    if (values.length === 0 && !currentValue) continue;
    seenIds.add(id);
    out.push({ id, category, currentValue, values });
  }
  return out;
}

function sanitizeEffortId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return normalized && EFFORT_ID_RE.test(normalized) ? normalized : null;
}

function extractModelEfforts(entry: Record<string, unknown>, entryMeta: Record<string, unknown> | null): {
  efforts: string[];
  defaultEffort: string | null;
} {
  const rawList = entryMeta?.reasoningEfforts
    ?? entryMeta?.reasoning_efforts
    ?? entry.reasoningEfforts
    ?? entry.reasoning_efforts
    ?? entryMeta?.supportedReasoningEfforts
    ?? entry.supportedReasoningEfforts;
  const efforts: string[] = [];
  const seen = new Set<string>();
  let defaultFromItem: string | null = null;
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      if (efforts.length >= 16) break;
      if (typeof item === "string") {
        const slug = sanitizeEffortId(item);
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        efforts.push(slug);
      } else {
        const rec = asRecord(item);
        if (!rec) continue;
        const slug = sanitizeEffortId(rec.value ?? rec.id ?? rec.effort ?? rec.reasoningEffort);
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        efforts.push(slug);
        if (rec.default === true && !defaultFromItem) defaultFromItem = slug;
      }
    }
  }
  const explicitDefault = sanitizeEffortId(
    entryMeta?.reasoningEffort ?? entryMeta?.reasoning_effort ?? entry.reasoningEffort ?? entry.reasoning_effort,
  );
  return {
    efforts,
    defaultEffort: explicitDefault ?? defaultFromItem,
  };
}

function buildCompactEfforts(models: readonly string[], modelEfforts: Record<string, string[]>): string[] {
  const out: string[] = [];
  for (const slug of models) {
    const levels = modelEfforts[slug];
    if (!levels || levels.length === 0) continue;
    const compact = `${slug}=${levels.join(",")}`;
    if (compact.length <= 400) out.push(compact);
  }
  return out;
}

function sanitizeAgentVersion(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^[0-9A-Za-z._+-]{1,48}$/.test(trimmed) ? trimmed : null;
}

function extractModelContainer(raw: unknown): {
  currentRaw: unknown;
  listRaw: unknown;
  configOptionsRaw: unknown;
  agentVersion: string | null;
  supportsImagePrompt: boolean | null;
} | null {
  const root = asRecord(raw);
  if (!root) return null;
  // `_x.ai/models/list` returns `{ result: { currentModelId, availableModels } }` inside JSON-RPC `result`.
  let obj = root;
  for (let depth = 0; depth < 2; depth += 1) {
    const nestedResult = asRecord(obj.result);
    if (!nestedResult) break;
    obj = nestedResult;
  }

  const meta = asRecord(obj._meta);
  const modelState = asRecord(meta?.modelState ?? obj.modelState);
  const modelsObj = asRecord(obj.models);
  const agentCaps = asRecord(obj.agentCapabilities);
  const promptCaps = asRecord(agentCaps?.promptCapabilities);

  const agentVersion = sanitizeAgentVersion(meta?.agentVersion ?? obj.agentVersion);
  const supportsImagePrompt = typeof promptCaps?.image === "boolean" ? promptCaps.image : null;
  const configOptionsRaw = obj.configOptions ?? obj.config_options ?? meta?.configOptions;

  if (modelsObj && Array.isArray(modelsObj.availableModels)) {
    return {
      currentRaw: modelsObj.currentModelId ?? modelsObj.current_model_id,
      listRaw: modelsObj.availableModels,
      configOptionsRaw,
      agentVersion,
      supportsImagePrompt,
    };
  }
  if (modelState && Array.isArray(modelState.availableModels)) {
    return {
      currentRaw: modelState.currentModelId ?? modelState.current_model_id,
      listRaw: modelState.availableModels,
      configOptionsRaw,
      agentVersion,
      supportsImagePrompt,
    };
  }
  if (Array.isArray(obj.availableModels)) {
    return {
      currentRaw: obj.currentModelId ?? obj.current_model_id,
      listRaw: obj.availableModels,
      configOptionsRaw,
      agentVersion,
      supportsImagePrompt,
    };
  }
  if (Array.isArray(obj.models)) {
    return {
      currentRaw: obj.currentModelId ?? obj.current_model_id ?? obj.defaultModel,
      listRaw: obj.models,
      configOptionsRaw,
      agentVersion,
      supportsImagePrompt,
    };
  }
  if (Array.isArray(obj.data)) {
    return {
      currentRaw: obj.currentModelId ?? obj.current_model_id,
      listRaw: obj.data,
      configOptionsRaw,
      agentVersion,
      supportsImagePrompt,
    };
  }
  if (configOptionsRaw && Array.isArray(configOptionsRaw)) {
    return {
      currentRaw: modelsObj?.currentModelId ?? modelState?.currentModelId ?? obj.currentModelId,
      listRaw: [],
      configOptionsRaw,
      agentVersion,
      supportsImagePrompt,
    };
  }
  return null;
}

/**
 * Parse Grok ACP model catalog, per-model reasoning efforts & context window metadata
 * from `initialize`, `session/new`, `session/load`, `_x.ai/models/list`, or `_x.ai/models/update`.
 */
export function parseGrokAcpCatalog(raw: unknown): GrokCatalogSnapshot | null {
  const container = extractModelContainer(raw);
  if (!container) return null;

  const list = Array.isArray(container.listRaw) ? container.listRaw : [];
  const models: string[] = [];
  const seen = new Set<string>();
  const contextLimits: Record<string, number> = {};
  const modelEfforts: Record<string, string[]> = {};
  const defaultEfforts: Record<string, string> = {};

  for (const item of list) {
    if (models.length >= GROK_CATALOG_MAX_MODELS) break;
    if (typeof item === "string") {
      const slug = sanitizeModelId(item);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      models.push(slug);
      continue;
    }
    const entry = asRecord(item);
    if (!entry) continue;
    if (entry.hidden === true || entry.visibility === "hide") continue;
    const slug = sanitizeModelId(entry.modelId ?? entry.model_id ?? entry.slug ?? entry.id ?? entry.model);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    models.push(slug);

    const entryMeta = asRecord(entry._meta);
    const ctxLimit = sanitizeContextTokens(
      entryMeta?.totalContextTokens
        ?? entryMeta?.total_context_tokens
        ?? entryMeta?.contextWindow
        ?? entryMeta?.context_window
        ?? entry.totalContextTokens
        ?? entry.total_context_tokens
        ?? entry.contextWindow
        ?? entry.context_window
        ?? entry.contextLimit
        ?? entry.context_limit,
    );
    if (ctxLimit !== null) {
      contextLimits[slug] = ctxLimit;
    }

    const { efforts: itemEfforts, defaultEffort } = extractModelEfforts(entry, entryMeta);
    if (itemEfforts.length > 0) {
      modelEfforts[slug] = itemEfforts;
    }
    if (defaultEffort) {
      defaultEfforts[slug] = defaultEffort;
    }
  }

  const currentModelId = sanitizeModelId(container.currentRaw);
  const configOptions = parseConfigOptions(container.configOptionsRaw);
  if (models.length === 0 && !currentModelId && configOptions.length === 0) {
    return null;
  }
  return {
    models,
    currentModelId,
    contextLimits,
    modelEfforts,
    efforts: buildCompactEfforts(models, modelEfforts),
    defaultEfforts,
    configOptions,
    agentVersion: container.agentVersion,
    supportsImagePrompt: container.supportsImagePrompt,
  };
}

/** Merge two `GrokCatalogSnapshot` objects, keeping deterministic order and newer metadata. */
export function mergeGrokCatalogSnapshots(
  base: GrokCatalogSnapshot | null | undefined,
  incoming: GrokCatalogSnapshot | null | undefined,
): GrokCatalogSnapshot | null {
  if (!base && !incoming) return null;
  if (!base) return incoming ?? null;
  if (!incoming) return base;

  const seen = new Set<string>();
  const models: string[] = [];
  for (const list of [incoming.models, base.models]) {
    for (const id of list) {
      if (models.length >= GROK_CATALOG_MAX_MODELS) break;
      if (seen.has(id)) continue;
      seen.add(id);
      models.push(id);
    }
  }
  const contextLimits: Record<string, number> = {
    ...base.contextLimits,
    ...incoming.contextLimits,
  };
  const modelEfforts: Record<string, string[]> = {
    ...base.modelEfforts,
    ...incoming.modelEfforts,
  };
  const defaultEfforts: Record<string, string> = {
    ...base.defaultEfforts,
    ...incoming.defaultEfforts,
  };
  const optionMap = new Map<string, GrokAcpConfigOption>();
  for (const opt of base.configOptions) optionMap.set(opt.id, opt);
  for (const opt of incoming.configOptions) optionMap.set(opt.id, opt);

  return {
    models,
    currentModelId: incoming.currentModelId ?? base.currentModelId,
    contextLimits,
    modelEfforts,
    efforts: buildCompactEfforts(models, modelEfforts),
    defaultEfforts,
    configOptions: [...optionMap.values()].slice(0, GROK_MAX_CONFIG_OPTIONS),
    agentVersion: incoming.agentVersion ?? base.agentVersion,
    supportsImagePrompt: incoming.supportsImagePrompt ?? base.supportsImagePrompt,
  };
}

/**
 * Parse `grok models` CLI stdout into a `GrokCatalogSnapshot`.
 * Accepts JSON (`{ models | data | availableModels }` / array) OR tabular/line text
 * (`<slug>\t<label>`, `<slug>  <desc>`, `* <slug>`, or single-column `<slug>`).
 */
export function parseGrokModelsCliOutput(stdout: string): GrokCatalogSnapshot | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parseGrokAcpCatalog({ models: parsed });
      }
      return parseGrokAcpCatalog(parsed);
    } catch {
      // Fall through to line-by-line parser if stdout had non-JSON prefix/text.
    }
  }

  const models: string[] = [];
  const seen = new Set<string>();
  let currentModelId: string | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (models.length >= GROK_CATALOG_MAX_MODELS) break;
    let line = rawLine.trim();
    if (!line || HEADER_LINE_RE.test(line)) continue;
    const isMarkedCurrent = /^\*\s+/.test(line) || /\(current\)|\(default\)|\[default\]/i.test(line);
    line = line.replace(/^[-*•✓✔]\s+/, "").trim();
    if (!line) continue;

    let candidate = line;
    const tabIdx = line.indexOf("\t");
    if (tabIdx > 0) {
      candidate = line.slice(0, tabIdx).trim();
    } else if (/\s{2,}/.test(line)) {
      candidate = line.split(/\s{2,}/)[0]!.trim();
    } else if (/\s+\(/.test(line) || /\s+\[/.test(line)) {
      candidate = line.split(/\s+/)[0]!.trim();
    } else if (/\s/.test(line)) {
      // Single-space prose sentence (e.g. "No models available for this account") is not a model slug.
      continue;
    }

    const slug = sanitizeModelId(candidate);
    if (!slug || HEADER_LINE_RE.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    models.push(slug);
    if (isMarkedCurrent && !currentModelId) currentModelId = slug;
  }

  return models.length > 0
    ? {
        models,
        currentModelId,
        contextLimits: {},
        modelEfforts: {},
        efforts: [],
        defaultEfforts: {},
        configOptions: [],
        agentVersion: null,
        supportsImagePrompt: null,
      }
    : null;
}

const EMPTY_PROBE_RESULT = (loginState: GrokLoginState): GrokCatalogProbeResult => ({
  models: null,
  loginState,
  contextLimits: {},
  modelEfforts: {},
  efforts: [],
  defaultEfforts: {},
  configOptions: [],
});

/**
 * Classify `grok models` exit code + stdout/stderr into model catalog and login state.
 *
 * Verified live on `grok 1.0.24` and `grok 1.0.112`: when unauthenticated, `grok models`
 * still exits with status `0` and prints `"You are not authenticated."` followed by a
 * generic fallback list. Check `NEEDS_LOGIN_RE` BEFORE trusting exit status 0 so
 * unauthenticated nodes are reported honestly as `needs_login`.
 */
export function classifyGrokModelsOutput(out: {
  status: number | null;
  stdout: string;
  stderr: string;
}): GrokCatalogProbeResult {
  const combined = `${out.stdout}\n${out.stderr}`;
  const expired = /(?:jwt|token|session|credentials?|login|authentication|auth)[_ -]+(?:has[_ -]+)?(?:expired|revoked)|expired[_ -]+(?:access[_ -]+|refresh[_ -]+)?(?:token|session|credentials?)|(?:HTTP|status)[: ]+401\b/i;
  if (NEEDS_LOGIN_RE.test(combined) || expired.test(combined)) {
    return EMPTY_PROBE_RESULT("needs_login");
  }
  if (out.status === 0) {
    const parsed = parseGrokModelsCliOutput(out.stdout);
    return {
      models: parsed && parsed.models.length > 0 ? parsed.models : null,
      loginState: "logged_in",
      contextLimits: parsed?.contextLimits ?? {},
      modelEfforts: parsed?.modelEfforts ?? {},
      efforts: parsed?.efforts ?? [],
      defaultEfforts: parsed?.defaultEfforts ?? {},
      configOptions: parsed?.configOptions ?? [],
    };
  }
  return EMPTY_PROBE_RESULT("unknown");
}

/** Execute one `grok models` probe. Never throws. */
export function probeGrokModels(deps: GrokCatalogProbeDeps = {}): GrokCatalogProbeResult {
  const binary = deps.binary ?? "grok";
  const run = deps.run ?? ((bin, args) => {
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: deps.timeoutMs ?? 15_000 });
    return { status: r.status, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
  });
  try {
    return classifyGrokModelsOutput(run(binary, ["models"]));
  } catch {
    return EMPTY_PROBE_RESULT("unknown");
  }
}

/**
 * Best-effort live ACP `_x.ai/models/list` probe (verified on `grok 1.0.24` and `1.0.112`).
 * Gracefully returns `null` on older builds (`-32601 Method not found`) or errors.
 */
export async function probeGrokAcpModels(
  client: { request<R = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<R> },
  timeoutMs = 5_000,
): Promise<GrokCatalogSnapshot | null> {
  try {
    const res = await client.request("_x.ai/models/list", {}, timeoutMs);
    return parseGrokAcpCatalog(res);
  } catch {
    return null;
  }
}

export interface GrokCatalogCache {
  /** Synchronous read of latest snapshot; never blocks heartbeats. */
  current(): GrokCatalogProbeResult;
  /** Single-flight background refresh via `grok models`. */
  refresh(now?: number): Promise<GrokCatalogProbeResult>;
  /** Force immediate refresh ignoring TTL (waits for any in-flight probe first). */
  forceRefresh(now?: number): Promise<GrokCatalogProbeResult>;
  /** Merge live ACP `initialize` / `session/new` / `_x.ai/models/list|update` metadata without spawning CLI. */
  mergeLiveCatalog(live: GrokCatalogSnapshot | null | undefined): GrokCatalogProbeResult;
}

export function createGrokCatalogCache(
  deps: GrokCatalogProbeDeps = {},
  ttlMs = 10 * 60_000,
): GrokCatalogCache {
  let cliProbe: GrokCatalogProbeResult = EMPTY_PROBE_RESULT("unknown");
  let liveSnapshot: GrokCatalogSnapshot | null = null;
  let lastAt = 0;
  let inflight: Promise<GrokCatalogProbeResult> | null = null;

  // Before the first CLI probe ACP can supply the initial catalog. After logout
  // only a successful probe can re-enable it (late ACP frames may be stale).
  let acceptLive = true;
  let generation = 0;

  const combine = (): GrokCatalogProbeResult => {
    const cliAsSnap: GrokCatalogSnapshot | null = cliProbe.models && cliProbe.models.length > 0
      ? {
          models: cliProbe.models,
          currentModelId: null,
          contextLimits: cliProbe.contextLimits,
          modelEfforts: cliProbe.modelEfforts,
          efforts: cliProbe.efforts,
          defaultEfforts: cliProbe.defaultEfforts,
          configOptions: cliProbe.configOptions,
          agentVersion: null,
          supportsImagePrompt: null,
        }
      : null;
    const merged = mergeGrokCatalogSnapshots(cliAsSnap, liveSnapshot);
    return {
      models: merged && merged.models.length > 0 ? merged.models : null,
      loginState: cliProbe.loginState !== "unknown"
        ? cliProbe.loginState
        : (liveSnapshot && liveSnapshot.models.length > 0 ? "logged_in" : "unknown"),
      contextLimits: merged?.contextLimits ?? {},
      modelEfforts: merged?.modelEfforts ?? {},
      efforts: merged?.efforts ?? [],
      defaultEfforts: merged?.defaultEfforts ?? {},
      configOptions: merged?.configOptions ?? [],
    };
  };

  const runProbe = (now: number, previous?: Promise<GrokCatalogProbeResult> | null): Promise<GrokCatalogProbeResult> => {
    const epoch = generation;
    const job = (async () => {
      try {
        if (previous) await previous;
        if (epoch !== generation) return combine();
        const result = deps.runAsync
          ? classifyGrokModelsOutput(await deps.runAsync(deps.binary ?? "grok", ["models"]))
          : probeGrokModels(deps);
        if (epoch !== generation) return combine();
        cliProbe = result;
      } catch {
        if (epoch !== generation) return combine();
        cliProbe = EMPTY_PROBE_RESULT("unknown");
      }
      acceptLive = cliProbe.loginState === "logged_in";
      if (!acceptLive) liveSnapshot = null;
      lastAt = now;
      return combine();
    })();
    inflight = job;
    void job.finally(() => {
      if (inflight === job) inflight = null;
    });
    return job;
  };

  return {
    current() {
      return combine();
    },
    async refresh(now = Date.now()) {
      if (inflight) return inflight;
      if (lastAt && now - lastAt <= ttlMs) return combine();
      return runProbe(now);
    },
    async forceRefresh(now = Date.now()) {
      // Login/account switch: invalidate synchronously, including a pending old probe.
      generation++;
      liveSnapshot = null;
      cliProbe = EMPTY_PROBE_RESULT("unknown");
      acceptLive = false;
      return runProbe(now, inflight);
    },
    mergeLiveCatalog(live) {
      if (live && acceptLive) {
        liveSnapshot = mergeGrokCatalogSnapshots(liveSnapshot, live);
      }
      return combine();
    },
  };
}
