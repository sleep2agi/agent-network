// #6355 (parent #6289) — Hub trusted read-only proxy for `/api/studio/mes/:source`.
//
// Lets authenticated Hub human members (desktop app / web clients connected directly
// to Hub) read live MES snapshots, screen directory, current clock, sandboxed HTML
// screens (`page-at` / `page`), and live event streams (`events` in either continuous
// SSE mode or bounded finite JSON mode) WITHOUT ever forwarding Hub tokens or cookies
// to the external `MES_LEGION_URL`.
//
// Security & operational invariants:
//   1. Strictly gated by `MES_LEGION_URL` (http/https only; unset/invalid -> 404)
//      and `MES_LEGION_NETWORK_ID` (unset or mismatched network -> 403).
//   2. Whitelisted read-only GET sources only: snapshot, pages, now, page-at, page, events.
//      All replay routes (`replay-plan`), `mode=replay`, and non-GET methods are rejected.
//   3. Zero credential forwarding: upstream fetch uses a fresh minimal header set
//      (`Accept`, `User-Agent`), `credentials: "omit"`, `cache: "no-store"`, `redirect: "error"`.
//   4. All responses carry `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
//      HTML responses (`page-at`, `page`) enforce strict `.html` screen filename validation,
//      pass through validated `X-Page-Commit` / `X-Page-Ts`, and attach a sandbox CSP.
//   5. `events` supports both unbuffered continuous SSE (aborting upstream immediately on
//      client disconnect) and finite JSON snapshots (never hanging `fetch().json()`).

export const STUDIO_MES_ALLOWED_SOURCES = [
  "snapshot",
  "pages",
  "now",
  "page-at",
  "page",
  "events",
] as const;

export type StudioMesSource = (typeof STUDIO_MES_ALLOWED_SOURCES)[number];

const ALLOWED_SOURCE_SET = new Set<string>(STUDIO_MES_ALLOWED_SOURCES);

// Strict `.html` screen filename: starts with alphanumeric, allows `[A-Za-z0-9._-]`,
// no `/`, `\`, `..`, `%`, whitespace, or control chars.
const VALID_SCREEN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,122}\.html$/i;
const VALID_COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const VALID_HEADER_COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const VALID_TS_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})?$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export const STUDIO_MES_HTML_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

const BASE_SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

const DEFAULT_JSON_TIMEOUT_MS = 8_000;
const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 8_000;
const DEFAULT_JSON_SSE_MAX_WAIT_MS = 800;
const DEFAULT_JSON_SSE_IDLE_MS = 120;
const DEFAULT_EVENTS_LIMIT = 100;
const MAX_EVENTS_LIMIT = 500;
const MAX_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap

export interface StudioMesProxyOptions {
  /** Override `process.env.MES_LEGION_URL` (primarily for unit tests). */
  mesLegionUrl?: string | null;
  /** Override `process.env.MES_LEGION_NETWORK_ID` (primarily for unit tests). */
  mesLegionNetworkId?: string | null;
  /** Upstream request timeout for JSON/HTML fetches (default 8000ms). */
  fetchTimeoutMs?: number;
  /** Initial header timeout for continuous SSE stream (default 8000ms). */
  sseConnectTimeoutMs?: number;
  /** Hard ceiling when peeking finite events from an SSE upstream in JSON mode (default 800ms). */
  jsonSseMaxWaitMs?: number;
  /** Idle settle window after the first SSE frame in JSON mode (default 120ms). */
  jsonSseIdleMs?: number;
}

export function parseStudioMesSource(raw: string | null | undefined): StudioMesSource | null {
  if (typeof raw !== "string") return null;
  return ALLOWED_SOURCE_SET.has(raw) ? (raw as StudioMesSource) : null;
}

/**
 * Validates `MES_LEGION_URL`: only `http:` and `https:` origins are accepted.
 * Missing, empty, or non-http(s) values return `null` (route responds 404).
 */
export function parseMesLegionUrl(raw: string | null | undefined): URL | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Strict `.html` screen filename check rejecting path traversal (`..`, `/`, `\`),
 * percent-encoding, control characters, and non-HTML extensions.
 */
export function isValidMesScreenName(raw: string | null | undefined): raw is string {
  if (typeof raw !== "string") return false;
  if (!raw || raw.length > 128) return false;
  if (raw.includes("..") || raw.includes("/") || raw.includes("\\") || raw.includes("%")) return false;
  if (CONTROL_CHAR_RE.test(raw)) return false;
  return VALID_SCREEN_NAME_RE.test(raw);
}

function jsonError(status: number, error: string, extra?: Record<string, unknown>): Response {
  return Response.json(
    { ok: false, error, ...(extra ?? {}) },
    { status, headers: BASE_SECURITY_HEADERS },
  );
}

function hasDisallowedMode(params: URLSearchParams): boolean {
  const modes = params.getAll("mode");
  if (modes.length === 0) return false;
  if (modes.length > 1) return true;
  return modes[0]!.trim().toLowerCase() !== "live";
}

function parseEventsLimit(params: URLSearchParams): { ok: true; limit: number } | { ok: false } {
  const rawList = params.getAll("limit");
  if (rawList.length === 0) return { ok: true, limit: DEFAULT_EVENTS_LIMIT };
  if (rawList.length > 1) return { ok: false };
  const raw = rawList[0]!.trim();
  if (!/^\d{1,4}$/.test(raw)) return { ok: false };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_EVENTS_LIMIT) return { ok: false };
  return { ok: true, limit: n };
}

function cleanHeaderValue(raw: string | null, pattern?: RegExp, maxLen = 64): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (pattern && !pattern.test(trimmed)) return null;
  return trimmed;
}

function upstreamHeaders(accept: string): Record<string, string> {
  // Explicitly construct a fresh header map: NEVER forward caller Authorization/Cookie headers.
  return {
    Accept: accept,
    "User-Agent": "commhub-studio-mes-proxy",
  };
}

function buildCombinedSignal(reqSignal: AbortSignal, timeoutMs: number): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (reqSignal.aborted) {
    controller.abort();
  } else {
    reqSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const cleanup = () => {
    clearTimeout(timer);
    reqSignal.removeEventListener("abort", onAbort);
  };
  return { controller, cleanup };
}

/**
 * Parses a single SSE event block (lines separated by `\n`, already split on `\n\n`).
 */
function parseSseEventBlock(block: string): unknown[] {
  let eventName: string | null = null;
  let eventId: string | null = null;
  const dataLines: string[] = [];

  for (const rawLine of block.split("\n")) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    const colonIdx = rawLine.indexOf(":");
    const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : rawLine.slice(colonIdx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
    else if (field === "event") eventName = value.trim() || null;
    else if (field === "id") eventId = value.trim() || null;
  }

  if (dataLines.length === 0) return [];
  const joined = dataLines.join("\n").trim();
  if (!joined) return [];

  try {
    const parsed = JSON.parse(joined);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      return [
        {
          ...(eventId && obj.id === undefined ? { id: eventId } : {}),
          ...(eventName && obj.type === undefined && obj.event_type === undefined ? { type: eventName } : {}),
          ...obj,
        },
      ];
    }
    return [{ ...(eventId ? { id: eventId } : {}), type: eventName ?? "message", value: parsed }];
  } catch {
    return [{ ...(eventId ? { id: eventId } : {}), type: eventName ?? "message", message: joined }];
  }
}

async function fetchFiniteEventsFromSnapshot(
  baseUrl: URL,
  reqSignal: AbortSignal,
  timeoutMs: number,
  limit: number,
): Promise<{ ok: true; events: unknown[] } | { ok: false }> {
  const { controller, cleanup } = buildCombinedSignal(reqSignal, timeoutMs);
  try {
    const res = await fetch(new URL("/api/screen/snapshot", baseUrl), {
      method: "GET",
      headers: upstreamHeaders("application/json"),
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (!res.ok) return { ok: false };
    const data = await res.json();
    if (!data || typeof data !== "object" || !Array.isArray((data as Record<string, unknown>).events)) {
      return { ok: false };
    }
    const list = (data as { events: unknown[] }).events;
    return { ok: true, events: list.slice(-limit) };
  } catch {
    return { ok: false };
  } finally {
    cleanup();
  }
}

async function fetchFiniteEventsFromSseBurst(
  baseUrl: URL,
  reqSignal: AbortSignal,
  limit: number,
  maxWaitMs: number,
  idleAfterFirstMs: number,
): Promise<{ ok: true; events: unknown[] } | { ok: false; upstreamStatus?: number }> {
  const upstreamAbort = new AbortController();
  const onReqAbort = () => upstreamAbort.abort();
  if (reqSignal.aborted) {
    upstreamAbort.abort();
    return { ok: false };
  }
  reqSignal.addEventListener("abort", onReqAbort, { once: true });

  const hardTimer = setTimeout(() => upstreamAbort.abort(), maxWaitMs);
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => upstreamAbort.abort(), idleAfterFirstMs);
  };

  try {
    const res = await fetch(new URL("/api/screen/events?mode=live", baseUrl), {
      method: "GET",
      headers: upstreamHeaders("text/event-stream, application/json"),
      signal: upstreamAbort.signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (!res.ok) {
      return { ok: false, upstreamStatus: res.status };
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("application/json")) {
      const payload = await res.json();
      const list = Array.isArray(payload)
        ? payload
        : (payload && typeof payload === "object" && Array.isArray((payload as { events?: unknown }).events))
          ? (payload as { events: unknown[] }).events
          : [];
      return { ok: true, events: list.slice(-limit) };
    }

    if (!contentType.startsWith("text/event-stream") || !res.body) {
      return { ok: false, upstreamStatus: 502 };
    }

    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events: unknown[] = [];

    while (events.length < limit) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch {
        break;
      }
      if (chunk.done) break;
      if (chunk.value && chunk.value.byteLength > 0) {
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
        let sepIdx = buffer.indexOf("\n\n");
        while (sepIdx !== -1) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          const parsed = parseSseEventBlock(block);
          if (parsed.length > 0) {
            events.push(...parsed);
            if (events.length >= limit) break;
            armIdleTimer();
          }
          sepIdx = buffer.indexOf("\n\n");
        }
      }
    }

    // Flush any remaining complete data lines if upstream closed without trailing \n\n.
    if (events.length < limit && buffer.trim()) {
      events.push(...parseSseEventBlock(buffer));
    }

    return { ok: true, events: events.slice(-limit) };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(hardTimer);
    if (idleTimer) clearTimeout(idleTimer);
    reqSignal.removeEventListener("abort", onReqAbort);
    upstreamAbort.abort();
    if (reader) {
      try { await reader.cancel(); } catch {}
    }
  }
}

async function handleLiveSseStream(
  baseUrl: URL,
  reqSignal: AbortSignal,
  connectTimeoutMs: number,
): Promise<Response> {
  const upstreamAbort = new AbortController();
  const onReqAbort = () => upstreamAbort.abort();
  if (reqSignal.aborted) {
    upstreamAbort.abort();
    return new Response(null, { status: 499, headers: BASE_SECURITY_HEADERS });
  }
  reqSignal.addEventListener("abort", onReqAbort, { once: true });

  const connectTimer = setTimeout(() => upstreamAbort.abort(), connectTimeoutMs);
  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(new URL("/api/screen/events?mode=live", baseUrl), {
      method: "GET",
      headers: upstreamHeaders("text/event-stream"),
      signal: upstreamAbort.signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    clearTimeout(connectTimer);
    reqSignal.removeEventListener("abort", onReqAbort);
    return jsonError(502, "mes_upstream_unreachable");
  }
  clearTimeout(connectTimer);

  if (!upstreamRes.ok) {
    reqSignal.removeEventListener("abort", onReqAbort);
    try { await upstreamRes.body?.cancel(); } catch {}
    return jsonError(502, "mes_upstream_error", { upstream_status: upstreamRes.status });
  }

  const contentType = (upstreamRes.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith("text/event-stream") || !upstreamRes.body) {
    reqSignal.removeEventListener("abort", onReqAbort);
    try { await upstreamRes.body?.cancel(); } catch {}
    return jsonError(502, "mes_invalid_event_stream");
  }

  const reader = upstreamRes.body.getReader();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    reqSignal.removeEventListener("abort", onReqAbort);
    upstreamAbort.abort();
    reader.cancel().catch(() => {});
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          cleanup();
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) {
          controller.enqueue(value);
        }
      } catch {
        cleanup();
        try { controller.close(); } catch {}
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    },
  });
}

async function handleJsonPassThrough(
  baseUrl: URL,
  upstreamPath: string,
  reqSignal: AbortSignal,
  timeoutMs: number,
): Promise<Response> {
  const { controller, cleanup } = buildCombinedSignal(reqSignal, timeoutMs);
  try {
    const res = await fetch(new URL(upstreamPath, baseUrl), {
      method: "GET",
      headers: upstreamHeaders("application/json"),
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (!res.ok) {
      return jsonError(502, "mes_upstream_error", { upstream_status: res.status });
    }
    const payload = await res.json();
    return Response.json(payload, { status: 200, headers: BASE_SECURITY_HEADERS });
  } catch {
    return jsonError(502, "mes_upstream_unreachable");
  } finally {
    cleanup();
  }
}

async function handleHtmlPassThrough(
  baseUrl: URL,
  source: "page" | "page-at",
  params: URLSearchParams,
  reqSignal: AbortSignal,
  timeoutMs: number,
): Promise<Response> {
  const screens = params.getAll("screen");
  const screen = screens.length === 1 ? screens[0] : null;
  if (!isValidMesScreenName(screen)) {
    return jsonError(400, "invalid_screen", {
      message: "screen must be a safe .html filename without path separators or traversal",
    });
  }

  const upstreamQuery = new URLSearchParams({ screen });
  if (source === "page") {
    const commits = params.getAll("commit");
    const commit = commits.length === 1 ? commits[0]!.trim() : "";
    if (!commit || !VALID_COMMIT_RE.test(commit)) {
      return jsonError(400, "invalid_commit", { message: "commit must be a 7-40 hex git revision" });
    }
    upstreamQuery.set("commit", commit);
  } else {
    const tsValues = params.getAll("ts");
    if (tsValues.length > 1) {
      return jsonError(400, "invalid_ts");
    }
    if (tsValues.length === 1) {
      const ts = tsValues[0]!.trim();
      if (!ts || !VALID_TS_RE.test(ts)) {
        return jsonError(400, "invalid_ts");
      }
      upstreamQuery.set("ts", ts);
    }
  }

  const { controller, cleanup } = buildCombinedSignal(reqSignal, timeoutMs);
  try {
    const res = await fetch(new URL(`/api/screen/${source}?${upstreamQuery.toString()}`, baseUrl), {
      method: "GET",
      headers: upstreamHeaders("text/html, application/xhtml+xml"),
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    if (res.status === 404) {
      return jsonError(404, "mes_page_not_found");
    }
    if (!res.ok) {
      return jsonError(502, "mes_upstream_error", { upstream_status: res.status });
    }

    const htmlBuf = await res.arrayBuffer();
    if (htmlBuf.byteLength > MAX_HTML_BYTES) {
      return jsonError(502, "mes_page_too_large");
    }

    const headers: Record<string, string> = {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": STUDIO_MES_HTML_CSP,
      "Access-Control-Expose-Headers": "X-Page-Commit, X-Page-Ts",
    };

    const pageCommit = cleanHeaderValue(res.headers.get("x-page-commit"), VALID_HEADER_COMMIT_RE, 64);
    const pageTs = cleanHeaderValue(res.headers.get("x-page-ts"), undefined, 64);
    if (pageCommit) headers["X-Page-Commit"] = pageCommit;
    if (pageTs) headers["X-Page-Ts"] = pageTs;

    return new Response(htmlBuf, { status: 200, headers });
  } catch {
    return jsonError(502, "mes_upstream_unreachable");
  } finally {
    cleanup();
  }
}

/**
 * Core handler invoked by `server.ts` AFTER human-user authentication, non-node token
 * enforcement, and network membership validation have already passed.
 */
export async function handleStudioMesProxyRequest(input: {
  req: Request;
  url: URL;
  rawSource: string;
  networkId: string | null;
  options?: StudioMesProxyOptions;
}): Promise<Response> {
  const { req, url, rawSource, networkId, options } = input;

  // 1. Environment gate #1: MES_LEGION_URL must be configured as http/https (unset -> 404).
  const rawBaseUrl = options?.mesLegionUrl !== undefined ? options.mesLegionUrl : process.env.MES_LEGION_URL;
  const baseUrl = parseMesLegionUrl(rawBaseUrl);
  if (!baseUrl) {
    return jsonError(404, "mes_proxy_unconfigured");
  }

  // 2. Strict 6-source whitelist (reject replay-plan, pace/*, unknown paths).
  const source = parseStudioMesSource(rawSource);
  if (!source) {
    return jsonError(404, "mes_source_not_found");
  }

  // 3. Environment gate #2: MES_LEGION_NETWORK_ID must be configured and match caller network (-> 403).
  const rawAllowedNet = options?.mesLegionNetworkId !== undefined
    ? options.mesLegionNetworkId
    : process.env.MES_LEGION_NETWORK_ID;
  const allowedNetworkId = typeof rawAllowedNet === "string" ? rawAllowedNet.trim() : "";
  if (!allowedNetworkId || !networkId || networkId !== allowedNetworkId) {
    return jsonError(403, "mes_network_forbidden", {
      message: "network is not authorized for MES studio proxy",
    });
  }

  // 4. Reject replay mode across all sources.
  if (hasDisallowedMode(url.searchParams)) {
    return jsonError(400, "invalid_mode", {
      message: "only live mode is supported; replay mode is disabled",
    });
  }

  const fetchTimeoutMs = options?.fetchTimeoutMs ?? DEFAULT_JSON_TIMEOUT_MS;
  const sseConnectTimeoutMs = options?.sseConnectTimeoutMs ?? DEFAULT_SSE_CONNECT_TIMEOUT_MS;
  const jsonSseMaxWaitMs = options?.jsonSseMaxWaitMs ?? DEFAULT_JSON_SSE_MAX_WAIT_MS;
  const jsonSseIdleMs = options?.jsonSseIdleMs ?? DEFAULT_JSON_SSE_IDLE_MS;

  if (source === "snapshot" || source === "pages" || source === "now") {
    return handleJsonPassThrough(baseUrl, `/api/screen/${source}`, req.signal, fetchTimeoutMs);
  }

  if (source === "page" || source === "page-at") {
    return handleHtmlPassThrough(baseUrl, source, url.searchParams, req.signal, fetchTimeoutMs);
  }

  // source === "events"
  const rawFormats = url.searchParams.getAll("format");
  if (rawFormats.length > 1) {
    return jsonError(400, "invalid_format");
  }
  const format = rawFormats.length === 1 ? rawFormats[0]!.trim().toLowerCase() : null;
  if (format !== null && format !== "json" && format !== "sse") {
    return jsonError(400, "invalid_format", { message: "format must be json or sse" });
  }

  const accept = (req.headers.get("accept") || "").toLowerCase();
  const wantsSse = format !== "json" && (format === "sse" || accept.includes("text/event-stream"));

  if (wantsSse) {
    return handleLiveSseStream(baseUrl, req.signal, sseConnectTimeoutMs);
  }

  const parsedLimit = parseEventsLimit(url.searchParams);
  if (!parsedLimit.ok) {
    return jsonError(400, "invalid_limit", {
      message: `limit must be an integer between 1 and ${MAX_EVENTS_LIMIT}`,
    });
  }
  const limit = parsedLimit.limit;

  // Finite JSON mode:
  //   1. Prefer fast bounded `/api/screen/snapshot` when it already carries non-empty `events`.
  //   2. Otherwise peek a short finite burst from `/api/screen/events?mode=live` and abort cleanly,
  //      preventing ordinary `fetch().json()` clients from hanging on an open SSE stream.
  const snapAttempt = await fetchFiniteEventsFromSnapshot(baseUrl, req.signal, fetchTimeoutMs, limit);
  if (snapAttempt.ok && snapAttempt.events.length > 0) {
    return Response.json(
      { ok: true, mode: "live", source: "snapshot", events: snapAttempt.events },
      { status: 200, headers: BASE_SECURITY_HEADERS },
    );
  }

  const burstAttempt = await fetchFiniteEventsFromSseBurst(
    baseUrl,
    req.signal,
    limit,
    jsonSseMaxWaitMs,
    jsonSseIdleMs,
  );
  if (burstAttempt.ok) {
    return Response.json(
      { ok: true, mode: "live", source: "events", events: burstAttempt.events },
      { status: 200, headers: BASE_SECURITY_HEADERS },
    );
  }

  if (snapAttempt.ok) {
    return Response.json(
      { ok: true, mode: "live", source: "snapshot", events: [] },
      { status: 200, headers: BASE_SECURITY_HEADERS },
    );
  }

  return jsonError(
    502,
    burstAttempt.upstreamStatus ? "mes_upstream_error" : "mes_upstream_unreachable",
    burstAttempt.upstreamStatus ? { upstream_status: burstAttempt.upstreamStatus } : undefined,
  );
}
