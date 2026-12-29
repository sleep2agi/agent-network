// #6766 (parent #6721 / GH #4469 PR2): Per-turn net-delta token extraction,
// billing-mode classification, deterministic turn_key idempotent HTTP reporting
// (`POST /api/token-usage`), and seamless old-Hub fallback (zero hourly double-count).

export type BillingMode = "api" | "subscription" | "unknown";

export interface TurnTokenUsagePayload {
  turn_key: string;
  task_id?: string | null;
  session_key?: string | null;
  hour?: string;
  model: string;
  billing_mode: BillingMode;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  reported_cost_usd?: number | null;
}

export interface LegacyHourlyUsagePayload {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  turns: number;
  costUsd?: number | null;
}

export interface NormalizeTurnTokenUsageInput {
  turnKey: string;
  taskId?: string | null;
  sessionKey?: string | null;
  hour?: string | null;
  model?: string | null;
  billingMode?: BillingMode | null;
  inputTokens?: number | null;
  /** True when `inputTokens` already includes `cacheReadTokens` (e.g., OpenAI/Codex total input). */
  inputIncludesCacheRead?: boolean;
  cacheReadTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  /** True when `reasoningTokens` is disjoint from `outputTokens` (e.g., OpenCode V2). */
  reasoningSeparateFromOutput?: boolean;
  reportedCostUsd?: number | null;
}

const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const MAX_ID_LEN = 200;
const MAX_MODEL_LEN = 100;
const LEGACY_FALLBACK_TTL_MS = 10 * 60_000;
const DEFAULT_RETRY_DELAYS_MS = [300, 1000] as const;

function nonNegInt(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  const rounded = Math.round(raw);
  return Number.isSafeInteger(rounded) ? rounded : 0;
}

function optionalNonNegUsd(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1e9) return null;
  return Number(raw.toFixed(6));
}

function cleanId(raw: string | null | undefined, max = MAX_ID_LEN): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  return s ? s.slice(0, max) : null;
}

/**
 * Normalize one turn's usage to PR1 (`hub#4543`) strict contract:
 * - `uncached_input_tokens` excludes `cache_read_tokens` (deducted when `inputIncludesCacheRead`).
 * - `output_tokens` INCLUDES `reasoning_tokens` (`0 <= reasoning_tokens <= output_tokens`).
 * - Returns `null` if all counts are zero and `reported_cost_usd` is null.
 */
export function normalizeTurnTokenUsage(input: NormalizeTurnTokenUsageInput): TurnTokenUsagePayload | null {
  const turnKey = cleanId(input.turnKey);
  if (!turnKey) return null;

  const rawInput = nonNegInt(input.inputTokens);
  const cacheRead = nonNegInt(input.cacheReadTokens);
  const uncachedInput = input.inputIncludesCacheRead ? Math.max(0, rawInput - cacheRead) : rawInput;

  const rawOutput = nonNegInt(input.outputTokens);
  const rawReasoning = nonNegInt(input.reasoningTokens);
  const outputTokens = input.reasoningSeparateFromOutput
    ? rawOutput + rawReasoning
    : Math.max(rawOutput, rawReasoning);
  const reasoningTokens = Math.min(outputTokens, rawReasoning);

  const reportedCostUsd = optionalNonNegUsd(input.reportedCostUsd);
  if (uncachedInput === 0 && cacheRead === 0 && outputTokens === 0 && reportedCostUsd === null) {
    return null;
  }

  const taskId = cleanId(input.taskId);
  const sessionKey = cleanId(input.sessionKey);
  const model = cleanId(input.model, MAX_MODEL_LEN) || "unknown";
  const billingMode: BillingMode =
    input.billingMode === "api" || input.billingMode === "subscription" ? input.billingMode : "unknown";
  const hour = typeof input.hour === "string" && HOUR_RE.test(input.hour.trim()) ? input.hour.trim() : undefined;

  return {
    turn_key: turnKey,
    ...(taskId ? { task_id: taskId } : {}),
    ...(sessionKey ? { session_key: sessionKey } : {}),
    ...(hour ? { hour } : {}),
    model,
    billing_mode: billingMode,
    uncached_input_tokens: uncachedInput,
    cache_read_tokens: cacheRead,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
    ...(reportedCostUsd !== null ? { reported_cost_usd: reportedCostUsd } : {}),
  };
}

export interface BillingModeContext {
  runtime: string;
  hasHubProvider?: boolean;
  env?: Record<string, string | undefined>;
  codexLoginState?: string | null;
  agyLoginState?: string | null;
  grokExecutionMode?: string | null;
}

const hasEnv = (env: Record<string, string | undefined>, ...keys: string[]): boolean =>
  keys.some((k) => typeof env[k] === "string" && env[k]!.trim().length > 0);

/** Classify billing_mode ("api" | "subscription" | "unknown") from runtime & auth signals. */
export function resolveNodeBillingMode(ctx: BillingModeContext): BillingMode {
  if (ctx.hasHubProvider) return "api";
  const env = ctx.env ?? {};
  switch (ctx.runtime) {
    case "claude":
      return hasEnv(env, "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL")
        ? "api"
        : "subscription";
    case "codex":
    case "codex-app-server":
      if (hasEnv(env, "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE")) return "api";
      return ctx.codexLoginState === "logged_in" ? "subscription" : "unknown";
    case "antigravity":
      return ctx.agyLoginState === "logged_in" ? "subscription" : "unknown";
    case "grok":
      if (hasEnv(env, "XAI_API_KEY", "GROK_API_KEY")) return "api";
      if (ctx.grokExecutionMode === "cli" || ctx.grokExecutionMode === "acp") return "subscription";
      return "unknown";
    case "opencode":
    case "pi":
      return hasEnv(
        env,
        "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "DASHSCOPE_API_KEY",
        "OPENROUTER_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY", "MOONSHOT_API_KEY", "ZHIPU_API_KEY",
      ) ? "api" : "unknown";
    default:
      return "unknown";
  }
}

export interface CumulativeSessionSample {
  sessionKey: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens: number;
  costUsd?: number | null;
}

export interface SessionDeltaResult {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  costUsd: number | null;
  watermarkSignature: string;
}

/**
 * Converts cumulative session counters (e.g. OpenCode V2 session totals) into
 * non-negative per-turn net deltas, resetting safely on session_key change or rewind.
 */
export function createSessionUsageDeltaTracker() {
  let prev: {
    sessionKey: string; input: number; output: number; reasoning: number; cacheRead: number; costUsd: number | null;
  } | null = null;

  return {
    reset(): void { prev = null; },
    consume(sample: CumulativeSessionSample, opts?: { alignOnFirst?: boolean }): SessionDeltaResult | null {
      const sessionKey = sample.sessionKey.trim();
      if (!sessionKey) return null;
      const cur = {
        sessionKey,
        input: nonNegInt(sample.inputTokens),
        output: nonNegInt(sample.outputTokens),
        reasoning: nonNegInt(sample.reasoningTokens),
        cacheRead: nonNegInt(sample.cacheReadTokens),
        costUsd: optionalNonNegUsd(sample.costUsd),
      };
      const sig = `${cur.input}:${cur.output}:${cur.reasoning}:${cur.cacheRead}`;

      if (!prev || prev.sessionKey !== sessionKey) {
        const isInitial = prev === null;
        prev = cur;
        if (isInitial && opts?.alignOnFirst) return null;
        if (cur.input === 0 && cur.output === 0 && cur.reasoning === 0 && cur.cacheRead === 0 && !(cur.costUsd !== null && cur.costUsd > 0)) {
          return null;
        }
        return {
          inputTokens: cur.input, outputTokens: cur.output, reasoningTokens: cur.reasoning,
          cacheReadTokens: cur.cacheRead, costUsd: cur.costUsd, watermarkSignature: sig,
        };
      }

      const dIn = cur.input - prev.input;
      const dOut = cur.output - prev.output;
      const dReas = cur.reasoning - prev.reasoning;
      const dCache = cur.cacheRead - prev.cacheRead;
      const dCost = cur.costUsd !== null && prev.costUsd !== null
        ? Number((cur.costUsd - prev.costUsd).toFixed(6))
        : null;
      prev = cur;

      // Watermark decreased (session cleared/compacted/restarted) => align safely, never emit negative or re-report history.
      if (dIn < 0 || dOut < 0 || dReas < 0 || dCache < 0 || (dCost !== null && dCost < 0)) return null;
      if (dIn === 0 && dOut === 0 && dReas === 0 && dCache === 0 && !(dCost !== null && dCost > 0)) return null;
      return {
        inputTokens: dIn, outputTokens: dOut, reasoningTokens: dReas,
        cacheReadTokens: dCache, costUsd: dCost !== null && dCost > 0 ? dCost : null, watermarkSignature: sig,
      };
    },
  };
}

/** Allocates deterministic, bounded `turn_key` values per task / runtime turn / session watermark. */
export function createTurnKeyAllocator() {
  const taskSeq = new Map<string, number>();
  let fallbackSeq = 0;

  return {
    allocate(args: { taskId?: string | null; runtimeTurnId?: string | null; sessionKey?: string | null; watermarkSignature?: string | null }): string {
      const taskId = cleanId(args.taskId, 120);
      const runtimeTurnId = cleanId(args.runtimeTurnId, 70);
      const sessionKey = cleanId(args.sessionKey, 80);

      if (runtimeTurnId) {
        return (taskId ? `${taskId}:${runtimeTurnId}` : `turn:${sessionKey || "s"}:${runtimeTurnId}`).slice(0, MAX_ID_LEN);
      }
      if (taskId) {
        const next = (taskSeq.get(taskId) ?? 0) + 1;
        taskSeq.set(taskId, next);
        if (taskSeq.size > 500) {
          const oldest = taskSeq.keys().next().value;
          if (oldest !== undefined) taskSeq.delete(oldest);
        }
        return `task:${taskId}:t${next}`.slice(0, MAX_ID_LEN);
      }
      if (args.watermarkSignature) {
        return `sess:${sessionKey || "s"}:${args.watermarkSignature}`.slice(0, MAX_ID_LEN);
      }
      fallbackSeq += 1;
      return `turn:${sessionKey || "s"}:${Date.now()}:${fallbackSeq}`.slice(0, MAX_ID_LEN);
    },
  };
}

export interface TurnTokenUsageReporterDeps {
  hubUrl: string;
  getAuthToken: () => string | null | undefined;
  fallbackLegacyHourly: (payload: LegacyHourlyUsagePayload) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
  now?: () => number;
  debug?: (msg: string) => void;
}

export interface TurnTokenUsageReportResult {
  ok: boolean;
  transport: "turn" | "legacy_hourly" | "skipped";
  deduplicated?: boolean;
  turnKey?: string;
  error?: string;
}

export function createTurnTokenUsageReporter(deps: TurnTokenUsageReporterDeps) {
  const fetchFn = deps.fetchImpl ?? fetch;
  const retryDelays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const nowFn = deps.now ?? Date.now;
  const endpoint = `${deps.hubUrl.replace(/\/+$/, "")}/api/token-usage`;
  let legacyFallbackUntil = 0;

  const sleep = (ms: number) => (ms <= 0 ? Promise.resolve() : new Promise<void>((r) => setTimeout(r, ms)));

  async function runLegacyFallback(
    payload: TurnTokenUsagePayload,
    turns: number,
    overrideFallback?: (payload: LegacyHourlyUsagePayload) => Promise<void> | void,
  ): Promise<TurnTokenUsageReportResult> {
    try {
      await (overrideFallback ?? deps.fallbackLegacyHourly)({
        model: payload.model,
        inputTokens: payload.uncached_input_tokens,
        outputTokens: payload.output_tokens,
        cacheReadTokens: payload.cache_read_tokens,
        turns,
        costUsd: payload.reported_cost_usd ?? null,
      });
      return { ok: true, transport: "legacy_hourly", turnKey: payload.turn_key };
    } catch (e: any) {
      deps.debug?.(`[token-usage] legacy fallback failed: ${e?.message || e}`);
      return { ok: false, transport: "legacy_hourly", turnKey: payload.turn_key, error: String(e?.message || e) };
    }
  }

  return {
    async report(
      input: NormalizeTurnTokenUsageInput & { turns?: number },
      overrideFallback?: (payload: LegacyHourlyUsagePayload) => Promise<void> | void,
    ): Promise<TurnTokenUsageReportResult> {
      const payload = normalizeTurnTokenUsage(input);
      if (!payload) return { ok: false, transport: "skipped", error: "empty_token_usage" };
      const legacyTurns = Math.max(1, nonNegInt(input.turns ?? 1));
      const token = deps.getAuthToken()?.trim();

      if (!token || nowFn() < legacyFallbackUntil) {
        return runLegacyFallback(payload, legacyTurns, overrideFallback);
      }

      const bodyStr = JSON.stringify(payload);
      let lastError = "request_failed";

      for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        if (attempt > 0) await sleep(retryDelays[attempt - 1]);
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        try {
          const res = await fetchFn(endpoint, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: bodyStr,
            signal: ctl.signal,
          });
          clearTimeout(timer);

          let json: any = null;
          try { json = await res.json(); } catch {}

          // New Hub confirmed turn persistence (PR1 already incremented node_token_usage in the same DB tx).
          if (res.status === 200 && json?.ok === true && json?.mode === "turn") {
            return {
              ok: true,
              transport: "turn",
              deduplicated: Boolean(json.deduplicated),
              turnKey: payload.turn_key,
            };
          }
          // Server already persisted hourly mode directly — do NOT duplicate via legacy MCP fallback.
          if (res.status === 200 && json?.ok === true && json?.mode === "hourly") {
            return { ok: true, transport: "legacy_hourly", turnKey: payload.turn_key };
          }
          // Old Hub (e.g. 0.9.17 returning 404/405/501 or 400 on unknown turn fields or non-turn 200): smooth fallback.
          if (res.status === 404 || res.status === 405 || res.status === 501 || res.status === 400 || res.status === 200) {
            if (res.status === 404 || res.status === 405 || res.status === 501) {
              legacyFallbackUntil = nowFn() + LEGACY_FALLBACK_TTL_MS;
            }
            deps.debug?.(`[token-usage] POST /api/token-usage returned ${res.status} (${json?.error ?? "legacy"}); falling back to hourly`);
            return runLegacyFallback(payload, legacyTurns, overrideFallback);
          }
          // Auth/permission refusal (401/403) — do not retry.
          if (res.status === 401 || res.status === 403) {
            return { ok: false, transport: "turn", turnKey: payload.turn_key, error: json?.error || `http_${res.status}` };
          }
          // 5xx => retry with the exact same deterministic turn_key.
          lastError = json?.error || `http_${res.status}`;
        } catch (e: any) {
          clearTimeout(timer);
          lastError = String(e?.message || e);
        }
      }

      deps.debug?.(`[token-usage] POST /api/token-usage exhausted retries (${lastError}) for ${payload.turn_key}`);
      return { ok: false, transport: "turn", turnKey: payload.turn_key, error: lastError };
    },
  };
}
