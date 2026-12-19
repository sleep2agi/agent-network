// #6000 — Registration resilience primitives for agent-node:
//
//   1. `isTransientRegisterError(err)` — separates transient transport / proxy /
//      network / 5xx / 429 failures from permanent auth (401/403), contract
//      (-32602 required fields), app-level rejections, and JS programming bugs.
//
//   2. `registerWithStartupRetry(opts)` — retries initial startup `register()`
//      with capped exponential backoff + jitter on transient errors so a brief
//      network/proxy blip at boot does not crash the node with exit code 1,
//      while still fast-failing on permanent auth/contract errors and aborting
//      immediately on SIGINT/SIGTERM/SIGHUP.
//
//   3. `createReconnectRegisterController(opts)` — single-instance deduplicated
//      compensation retry loop when SSE `connected` re-register fails transiently,
//      cancelling cleanly on SSE disconnect, a newer SSE reconnect, any
//      successful `register()`, permanent failure, or process shutdown.
//
//   4. `formatSafeErrorSummary(err)` — concise single-line redacted error
//      summary (including nested socket/undici `cause.code`) that never leaks
//      tokens, Authorization headers, or proxy credentials.

import { CommHubError } from "./reply-reliability";
import { redactCredentialText } from "./credential-redaction";

export const STARTUP_REGISTER_BASE_DELAY_MS = 1_000;
export const STARTUP_REGISTER_MAX_DELAY_MS = 30_000;
export const RECONNECT_REGISTER_BASE_DELAY_MS = 2_000;
export const RECONNECT_REGISTER_MAX_DELAY_MS = 30_000;
export const REGISTER_BACKOFF_JITTER_RATIO = 0.25;

const TRANSIENT_ERROR_CODES = new Set([
  // POSIX / Node socket & DNS transient errors
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "EPIPE",
  "ESHUTDOWN",
  "ESOCKETTIMEDOUT",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "ERR_HTTP2_GOAWAY_SESSION",
  "ERR_HTTP2_STREAM_CANCEL",
  // Undici / Node fetch transient errors
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_ABORTED",
  "UND_ERR_DESTROYED",
  "UND_ERR_REQ_RETRY",
]);

const PERMANENT_JSONRPC_CODES = new Set([-32700, -32600, -32601, -32602]);

const TRANSIENT_FETCH_TYPEERROR_RE =
  /\b(?:fetch failed|failed to fetch|networkerror|network error|load failed|proxy|socket|connect(?:ion)?|timed?\s*out|econn|etimedout|enotfound|eai_again|und_err_)\b/i;

const TRANSIENT_MESSAGE_RE =
  /\b(?:fetch failed|failed to fetch|socket hang up|other side closed|network\s+(?:error|timeout|unreachable|down)|proxy\s+(?:error|timeout|connect|tunnel)|econnreset|econnrefused|econnaborted|etimedout|enotfound|eai_again|ehostunreach|enetunreach|epipe|und_err_[a-z_]+|timed?\s*out|aborted due to timeout|bad gateway|service unavailable|gateway timeout|too many requests|temporarily unavailable|sqlite_busy|database is locked|overloaded)\b/i;

const EXTRA_SCRUB_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Catch short or long CommHub node/user/agent/session tokens (e.g. ntok_secret)
  [/\b(?:ntok|utok|atok|stok)_[A-Za-z0-9_-]{3,}\b/g, "[REDACTED]"],
  // Authorization / Proxy-Authorization headers
  [/(\b(?:proxy-)?authorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;'"}\]]+/gi, "$1[REDACTED]"],
  // Bare Bearer / Basic credentials
  [/(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{4,}/gi, "$1[REDACTED]"],
  // Embedded URL userinfo (http/https/socks/proxy/db URLs)
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^@\s/]+@/gi, "$1[REDACTED]@"],
  // Query-string credentials
  [/([?&](?:token|access_token|api_key|apikey|key|secret|password|auth)=)[^&\s]+/gi, "$1[REDACTED]"],
  // Strip absolute Unix and Windows filesystem paths (aligned with formatRulesFilePollError)
  [/(^|[\s(:='"\[])(\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*)/g, "$1[REDACTED_PATH]"],
  [/\b[A-Za-z]:[\\/](?:[^\s\\/:*?"<>|]+[\\/])*[^\s\\/:*?"<>|]*/g, "[REDACTED_PATH]"],
];

function collectErrorChain(err: unknown, maxDepth = 6): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<unknown>();
  const stack: Array<{ node: unknown; depth: number }> = [{ node: err, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.shift()!;
    if (node == null || depth > maxDepth) continue;
    if (typeof node === "object") {
      if (seen.has(node)) continue;
      seen.add(node);
    }
    out.push(node);
    if (typeof node === "object") {
      const rec = node as Record<string, unknown>;
      if (rec.cause !== undefined) {
        stack.push({ node: rec.cause, depth: depth + 1 });
      }
      if (Array.isArray(rec.errors)) {
        for (const inner of rec.errors.slice(0, 6)) {
          stack.push({ node: inner, depth: depth + 1 });
        }
      }
    }
  }
  return out;
}

function numericCodeFrom(node: Record<string, unknown>): number | undefined {
  for (const field of ["code", "status", "statusCode"] as const) {
    const val = node[field];
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "string" && /^-?\d+$/.test(val.trim())) return Number(val.trim());
  }
  return undefined;
}

function stringCodeFrom(node: Record<string, unknown>): string | undefined {
  const val = node.code;
  if (typeof val === "string" && val.trim().length > 0) return val.trim().toUpperCase();
  return undefined;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Returns `true` for permanent HTTP 4xx statuses (all 4xx except 408 Request
 * Timeout and 429 Too Many Requests) so callers such as `callCommHub` can
 * fail fast without burning retry sleeps.
 */
export function isPermanentHttpStatus(status: number): boolean {
  return status >= 400 && status <= 499 && status !== 408 && status !== 429;
}

function isTransientJsonRpcCode(code: number): boolean {
  return code === -32603 || (code <= -32000 && code >= -32099);
}

function extractHttpStatusFromMessage(message: string): number | undefined {
  const m = /\bHTTP\s+(\d{3})\b/i.exec(message);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function extractJsonRpcCodeFromMessage(message: string): number | undefined {
  const m = /\b(?:JSON-RPC error|MCP error)\s*:?\s*(-32\d{3})\b/i.exec(message);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Scrub sensitive credentials and produce a concise single-line summary
 * suitable for logs, surfacing nested socket/undici cause codes when present.
 */
export function formatSafeErrorSummary(
  err: unknown,
  options: { redact?: (text: string) => string; maxLen?: number } = {},
): string {
  const maxLen = Math.max(32, options.maxLen ?? 200);
  const chain = collectErrorChain(err);

  let headline = "";
  if (err instanceof Error) {
    const name = err.name && err.name !== "Error" ? err.name : "Error";
    headline = err.message ? `${name}: ${err.message}` : name;
  } else if (typeof err === "string") {
    headline = err;
  } else if (err && typeof err === "object" && typeof (err as any).message === "string") {
    headline = String((err as any).message);
  } else {
    headline = String(err);
  }

  const extraCodes: string[] = [];
  for (let i = 0; i < chain.length; i++) {
    const node = chain[i];
    if (!node || typeof node !== "object") continue;
    const rec = node as Record<string, unknown>;
    const sc = stringCodeFrom(rec);
    if (sc && !headline.toUpperCase().includes(sc) && !extraCodes.includes(sc)) {
      extraCodes.push(sc);
    }
    const nc = numericCodeFrom(rec);
    if (nc !== undefined && !headline.includes(String(nc)) && !extraCodes.includes(String(nc))) {
      extraCodes.push(String(nc));
    }
    if (i > 0 && extraCodes.length === 0 && node instanceof Error && node.message) {
      const causeMsg = node.message.trim();
      if (causeMsg && !headline.includes(causeMsg)) {
        extraCodes.push(causeMsg);
      }
    }
  }

  let text = extraCodes.length > 0 ? `${headline} (${extraCodes.slice(0, 2).join(", ")})` : headline;
  text = redactCredentialText(text).text;
  if (options.redact) {
    try {
      text = options.redact(text);
    } catch {
      // Defensive: a faulty caller redactor must never break error logging.
    }
  }
  for (const [pattern, replacement] of EXTRA_SCRUB_PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!text) return "unknown error";
  if (text.length > maxLen) return `${text.slice(0, maxLen - 1)}…`;
  return text;
}

/**
 * Returns `true` only for transient transport / proxy / DNS / timeout / 5xx /
 * 429 / 408 / transient server JSON-RPC failures that warrant backoff retry.
 *
 * Permanent auth errors (HTTP 401/403), permanent client/contract errors
 * (other 4xx, JSON-RPC -32600/-32601/-32602, CommHubError.appLevel === true),
 * and local JS programming bugs (ReferenceError, SyntaxError, non-fetch
 * TypeError) always return `false` so they fail fast.
 */
export function isTransientRegisterError(err: unknown): boolean {
  if (err == null) return false;

  // 1. Explicit permanent rejections and JS programming errors fail fast.
  if (err instanceof CommHubError && err.appLevel) return false;
  if (
    err instanceof ReferenceError
    || err instanceof SyntaxError
    || err instanceof RangeError
    || err instanceof EvalError
    || err instanceof URIError
  ) {
    return false;
  }

  const chain = collectErrorChain(err);

  // Check top-level error codes / HTTP statuses / JSON-RPC protocol codes first
  // so permanent 401/403/-32602 never get misclassified as transient.
  if (typeof err === "object") {
    const top = err as Record<string, unknown>;
    const topNum = numericCodeFrom(top);
    if (topNum !== undefined) {
      if (isPermanentHttpStatus(topNum) || PERMANENT_JSONRPC_CODES.has(topNum)) return false;
      if (isTransientHttpStatus(topNum) || isTransientJsonRpcCode(topNum)) return true;
    }
    if (typeof top.message === "string") {
      const msgHttp = extractHttpStatusFromMessage(top.message);
      if (msgHttp !== undefined) {
        if (isPermanentHttpStatus(msgHttp)) return false;
        if (isTransientHttpStatus(msgHttp)) return true;
      }
      const msgRpc = extractJsonRpcCodeFromMessage(top.message);
      if (msgRpc !== undefined) {
        if (PERMANENT_JSONRPC_CODES.has(msgRpc)) return false;
        if (isTransientJsonRpcCode(msgRpc)) return true;
      }
    }
  }

  // 2. Walk the error + cause / AggregateError chain for transient signals.
  let foundTransientCause = false;
  for (let i = 0; i < chain.length; i++) {
    const node = chain[i];
    if (!node || typeof node !== "object") continue;
    const rec = node as Record<string, unknown>;

    if (node instanceof CommHubError && node.appLevel) return false;

    const name = typeof rec.name === "string" ? rec.name : "";
    if (name === "AbortError" || name === "TimeoutError") {
      foundTransientCause = true;
      break;
    }

    const strCode = stringCodeFrom(rec);
    if (strCode && TRANSIENT_ERROR_CODES.has(strCode)) {
      foundTransientCause = true;
      break;
    }

    const numCode = numericCodeFrom(rec);
    if (numCode !== undefined) {
      if (isPermanentHttpStatus(numCode) || PERMANENT_JSONRPC_CODES.has(numCode)) return false;
      if (isTransientHttpStatus(numCode) || isTransientJsonRpcCode(numCode)) {
        foundTransientCause = true;
        break;
      }
    }

    const msg = typeof rec.message === "string" ? rec.message : "";
    if (i === 0 && node instanceof TypeError) {
      if (TRANSIENT_FETCH_TYPEERROR_RE.test(msg)) {
        foundTransientCause = true;
        break;
      }
      // Continue walking `.cause` for Node/undici TypeError wrappers; an
      // ordinary JS TypeError with no transient cause returns false below.
      continue;
    }

    if (msg && TRANSIENT_MESSAGE_RE.test(msg)) {
      foundTransientCause = true;
      break;
    }
  }

  return foundTransientCause;
}

export function computeBackoffDelayMs(
  attempt: number,
  options: {
    baseDelayMs: number;
    maxDelayMs: number;
    jitterRatio?: number;
    random?: () => number;
  },
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const base = Math.max(1, options.baseDelayMs);
  const max = Math.max(base, options.maxDelayMs);
  const raw = Math.min(max, base * Math.pow(2, safeAttempt - 1));
  const jitterRatio = Math.min(0.5, Math.max(0, options.jitterRatio ?? REGISTER_BACKOFF_JITTER_RATIO));
  if (jitterRatio === 0) return Math.round(raw);
  const rand = options.random ?? Math.random;
  const clampedRand = Math.min(1, Math.max(0, rand()));
  const factor = 1 + (clampedRand * 2 - 1) * jitterRatio;
  return Math.max(1, Math.min(max, Math.round(raw * factor)));
}

export function interruptibleSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface StartupRegisterRetryOptions<T> {
  register: (signal?: AbortSignal) => Promise<T>;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  signal?: AbortSignal;
  isShuttingDown?: () => boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  redact?: (text: string) => string;
}

export type StartupRegisterOutcome<T> =
  | { ok: true; result: T; attempts: number }
  | { ok: false; aborted: true; attempts: number };

/**
 * Execute initial startup `register()` with capped exponential backoff on
 * transient network / proxy / 5xx / 429 failures. Permanent auth/contract
 * errors are rethrown immediately; aborting `signal` exits cleanly without
 * throwing.
 */
export async function registerWithStartupRetry<T>(
  options: StartupRegisterRetryOptions<T>,
): Promise<StartupRegisterOutcome<T>> {
  const baseDelayMs = options.baseDelayMs ?? STARTUP_REGISTER_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? STARTUP_REGISTER_MAX_DELAY_MS;
  const jitterRatio = options.jitterRatio ?? REGISTER_BACKOFF_JITTER_RATIO;
  const sleepFn = options.sleep ?? interruptibleSleep;
  const random = options.random ?? Math.random;
  const log = options.log ?? (() => {});
  const warn = options.warn ?? (() => {});

  const shouldAbort = () => Boolean(options.signal?.aborted || options.isShuttingDown?.());

  let attempts = 0;
  while (true) {
    if (shouldAbort()) {
      return { ok: false, aborted: true, attempts };
    }
    attempts += 1;
    try {
      const result = await options.register(options.signal);
      if (attempts > 1) {
        log(`[register] startup registration recovered on attempt ${attempts}`);
      }
      return { ok: true, result, attempts };
    } catch (err) {
      if (shouldAbort()) {
        return { ok: false, aborted: true, attempts };
      }
      if (!isTransientRegisterError(err)) {
        throw err;
      }
      const delayMs = computeBackoffDelayMs(attempts, {
        baseDelayMs,
        maxDelayMs,
        jitterRatio,
        random,
      });
      const summary = formatSafeErrorSummary(err, { redact: options.redact });
      warn(
        `[register] startup attempt ${attempts} failed (${summary}); retrying in ${(delayMs / 1000).toFixed(1)}s...`,
      );
      await sleepFn(delayMs, options.signal);
      if (shouldAbort()) {
        return { ok: false, aborted: true, attempts };
      }
    }
  }
}

export interface ReconnectRegisterControllerOptions {
  register: () => Promise<unknown>;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  random?: () => number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  redact?: (text: string) => string;
}

export interface ReconnectRegisterController {
  /** Start (or restart from attempt 1 if waiting in backoff) re-register compensation. */
  trigger(): void;
  /** Cancel any pending retry timer and mark the current registration state healthy. */
  noteRegisterSucceeded(): void;
  /** Cancel any pending retry timer (e.g. SSE disconnected or process shutting down). */
  cancel(): void;
  /** Whether a retry is currently in flight or scheduled. */
  isActive(): boolean;
  /** Number of failed attempts in the current compensation cycle. */
  consecutiveFailures(): number;
}

/**
 * Single-instance deduplicated compensation retry controller for post-SSE-reconnect
 * `register()`. Prevents a transient failure on SSE `connected` from leaving the
 * process alive-but-offline until the next 3-minute heartbeat.
 */
export function createReconnectRegisterController(
  options: ReconnectRegisterControllerOptions,
): ReconnectRegisterController {
  const baseDelayMs = options.baseDelayMs ?? RECONNECT_REGISTER_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? RECONNECT_REGISTER_MAX_DELAY_MS;
  const jitterRatio = options.jitterRatio ?? REGISTER_BACKOFF_JITTER_RATIO;
  const setTimeoutFn = options.setTimeout ?? setTimeout;
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout;
  const random = options.random ?? Math.random;
  const log = options.log ?? (() => {});
  const warn = options.warn ?? (() => {});

  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let failures = 0;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  const cancel = () => {
    generation += 1;
    clearTimer();
    inFlight = false;
    failures = 0;
  };

  const noteRegisterSucceeded = () => {
    const recoveredAfter = failures;
    generation += 1;
    clearTimer();
    inFlight = false;
    failures = 0;
    if (recoveredAfter > 0) {
      log(`[register] SSE reconnect re-register succeeded after ${recoveredAfter} failed attempt(s)`);
    }
  };

  const runAttempt = (gen: number) => {
    if (gen !== generation) return;
    inFlight = true;
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(options.register());
    } catch (syncErr) {
      pending = Promise.reject(syncErr);
    }
    void pending.then(
      () => {
        if (gen !== generation) return;
        const recoveredAfter = failures;
        clearTimer();
        inFlight = false;
        failures = 0;
        if (recoveredAfter > 0) {
          log(`[register] SSE reconnect re-register succeeded after ${recoveredAfter} failed attempt(s)`);
        }
      },
      (err: unknown) => {
        if (gen !== generation) return;
        inFlight = false;
        const summary = formatSafeErrorSummary(err, { redact: options.redact });
        if (!isTransientRegisterError(err)) {
          failures = 0;
          warn(`re-register failed (permanent): ${summary}`);
          return;
        }
        failures += 1;
        const delayMs = computeBackoffDelayMs(failures, {
          baseDelayMs,
          maxDelayMs,
          jitterRatio,
          random,
        });
        warn(
          `re-register failed (attempt ${failures}, retrying in ${(delayMs / 1000).toFixed(1)}s): ${summary}`,
        );
        timer = setTimeoutFn(() => {
          timer = null;
          runAttempt(gen);
        }, delayMs);
        (timer as any)?.unref?.();
      },
    );
  };

  const trigger = () => {
    // Deduplicate while a re-register call is already on the wire.
    if (inFlight) return;
    // If an older backoff timer was pending, replace it with an immediate
    // fresh attempt (e.g. a newer SSE reconnect just succeeded).
    generation += 1;
    clearTimer();
    failures = 0;
    runAttempt(generation);
  };

  return {
    trigger,
    noteRegisterSucceeded,
    cancel,
    isActive: () => inFlight || timer !== null,
    consecutiveFailures: () => failures,
  };
}

// #3849 — observe actual Hub report_status calls. A failed session-control
// bridge negotiation is independent and must never make the node exit.
export function createHeartbeatMonitor(options: {
  log: (message: string) => void;
  warn: (message: string) => void;
  stopped: () => boolean;
  requestRecovery: () => boolean;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let lastSuccess: number | undefined;
  let successes = 0;
  let misses = 0;
  let warnedAt = 0;
  let recovering = false;
  let active = false;

  function acknowledged() {
    lastSuccess = now();
    successes++;
    if (misses) options.log(`[heartbeat] Hub 已确认节点状态，此前连续 ${misses} 次心跳失败`);
    misses = 0;
    recovering = false;
  }

  async function run(report: () => Promise<unknown>) {
    if (active || options.stopped()) return;
    active = true;
    const before = successes;
    try {
      await report();
      // Successful status writes call acknowledged() at the write site,
      // including updates outside the periodic tick. A proxy returning HTML
      // or a missing tool payload is not evidence that the Hub saw this node.
      if (successes === before) throw new Error("missing report_status acknowledgement");
    } catch (error) {
      if (options.stopped() || successes !== before) return;
      misses++;
      const transient = isTransientRegisterError(error);
      const code = error instanceof CommHubError ? error.code : undefined;
      const auth = code === 401 || code === 403;
      // Wait out a single missed tick. Do not spin an additional retry loop
      // or replace a live task with the idle payload used by register().
      if (misses >= 2 && transient && !recovering) recovering = options.requestRecovery();
      const t = now();
      if (misses <= 2 || t - warnedAt >= 30 * 60_000) {
        warnedAt = t;
        const last = lastSuccess === undefined ? "本次启动尚无成功回执" : new Date(lastSuccess).toISOString();
        const advice = auth ? `HTTP ${code}，请检查节点凭据和网络权限`
          : recovering ? "已请求重新注册" : transient ? "请检查到 Hub 的连接，心跳将继续重试"
          : "请检查 Hub 版本、节点配置和权限";
        // No raw exception, URL, payload or task text in this event.
        options.warn(`[heartbeat] Hub 连续 ${misses} 次未确认节点状态，最近成功记录 ${last}。${advice}`);
      }
    } finally {
      active = false;
    }
  }
  return { run, acknowledged };
}
