// #6936 (parent #6926 / #6925, Track 1 PR2) — Built-in local Hub reverse-tunnel client,
// state machine, sleep/wake reconnect, loopback forwarding, and dual-stack tunnel_state store.
import { createHmac, randomBytes } from "node:crypto";
import type { DbAdapter } from "./db-adapter.js";
import { createTunnelPairStore, type TunnelPairStore } from "./tunnel-pair.js";
import {
  TUNNEL_FRAME_HEADER_BYTES, TUNNEL_HEARTBEAT_INTERVAL_MS, TUNNEL_HEARTBEAT_TIMEOUT_MS,
  TUNNEL_MAX_FRAME_PAYLOAD_BYTES, TUNNEL_PROTOCOL_VERSION, TunnelFrameType,
  createStreamCreditWindow, createTunnelFrameDecoder, decodeJsonPayload,
  decodeWindowUpdatePayload, encodeJsonFrame, encodeTunnelFrame, sanitizeTunneledRequest, type TunnelFrame,
} from "./tunnel-protocol.js";
import {
  TUNNEL_BASE_DOMAIN, TUNNEL_SHORT_ORIGIN, buildTunnelPublicUrl,
  buildTunnelShortUrl, generateEphemeralSlug, validateTunnelSlug,
} from "./tunnel-slug.js";

export type TunnelClientState = "off" | "connecting" | "online" | "reconnecting" | "sleeping" | "error";
export interface TunnelStatusSnapshot {
  ok: true; supported: true; enabled: boolean; state: TunnelClientState;
  public_url: string | null; short_url: string | null; slug: string | null; slug_kind: "ephemeral" | "fixed" | null;
  latency_ms: number | null; active_streams: number; connected_since: string | null; reconnect_attempts: number;
  error_code: string | null; error_message: string | null; tier: "free" | "pro" | "team"; expires_at: string | null;
}

export const TUNNEL_STATE_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS tunnel_state (
  singleton_id TEXT PRIMARY KEY, tunnel_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
  slug TEXT NOT NULL, slug_kind TEXT NOT NULL DEFAULT 'ephemeral',
  conn_epoch INTEGER NOT NULL DEFAULT 0, relay_url TEXT, updated_at TEXT NOT NULL
);`;
export const TUNNEL_STATE_SQL = {
  select: "SELECT tunnel_id, enabled, slug, slug_kind, conn_epoch, relay_url, updated_at FROM tunnel_state WHERE singleton_id = 'default' LIMIT 1",
  upsert: `INSERT INTO tunnel_state (singleton_id, tunnel_id, enabled, slug, slug_kind, conn_epoch, relay_url, updated_at)
    VALUES ('default', ?1, ?2, ?3, ?4, ?5, ?6, ?7)
    ON CONFLICT(singleton_id) DO UPDATE SET
      tunnel_id = excluded.tunnel_id, enabled = excluded.enabled, slug = excluded.slug,
      slug_kind = excluded.slug_kind, conn_epoch = excluded.conn_epoch, relay_url = excluded.relay_url, updated_at = excluded.updated_at`,
} as const;

const DEFAULT_RELAY_URL = "wss://relay.anet.sh/_tunnel/connect";
const SLEEP_JUMP_THRESHOLD_MS = 25_000;
const DEFRAMER_BUFFER_BYTES = TUNNEL_MAX_FRAME_PAYLOAD_BYTES * 2 + TUNNEL_FRAME_HEADER_BYTES * 2 + 64;
const TOKEN_TTL_SECONDS = 300;
const QUERY_TOKEN_RE = /[?&](?:token|access_token|auth)=/i;

export const isLoopbackAddress = (addr: string | null | undefined) => addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
export const isLoopbackTunnelControlRequest = (req: Request, remoteAddr: string | null | undefined) =>
  isLoopbackAddress(remoteAddr) && !req.headers.has("x-anet-tunnel") && !req.headers.has("x-forwarded-for")
  && !req.headers.has("x-forwarded-host") && !req.headers.has("x-forwarded-proto")
  && !req.headers.has("x-real-ip") && !req.headers.has("forwarded");
export const computeTunnelBackoffMs = (attempt: number, baseMs = 500, maxMs = 15_000) => Math.min(maxMs, Math.round(baseMs * Math.pow(2, Math.max(0, attempt))));

export function signLocalTunnelToken(claims: { tunnel_id: string; slug?: string; exp?: number }, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

export interface TunnelClientOptions {
  db: DbAdapter; getLocalPort: () => number; baseDomain?: string; shortOrigin?: string; pairStore?: TunnelPairStore;
  signingSecret?: string; relayToken?: string;
  heartbeatIntervalMs?: number; heartbeatTimeoutMs?: number; backoffBaseMs?: number; now?: () => number;
  webSocketFactory?: (url: string, headers?: Record<string, string>) => WebSocket;
}

export function createTunnelClientManager(opts: TunnelClientOptions) {
  opts.db.exec(TUNNEL_STATE_SCHEMA_DDL);
  const pairStore = opts.pairStore ?? createTunnelPairStore();
  const baseDomain = opts.baseDomain ?? TUNNEL_BASE_DOMAIN, shortOrigin = opts.shortOrigin ?? TUNNEL_SHORT_ORIGIN;
  const hbIntervalMs = opts.heartbeatIntervalMs ?? TUNNEL_HEARTBEAT_INTERVAL_MS, hbTimeoutMs = opts.heartbeatTimeoutMs ?? TUNNEL_HEARTBEAT_TIMEOUT_MS;
  const backoffBaseMs = opts.backoffBaseMs ?? 500, nowFn = opts.now ?? Date.now;
  const wsFactory = opts.webSocketFactory ?? ((u: string, headers?: Record<string, string>) =>
    headers ? new WebSocket(u, { headers } as unknown as string[]) : new WebSocket(u));
  const saved = opts.db.get<{ tunnel_id: string; slug: string; slug_kind: string; conn_epoch: number; relay_url: string | null }>(TUNNEL_STATE_SQL.select);
  let tunnelId = saved?.tunnel_id ?? `tun_${randomBytes(12).toString("hex")}`, enabled = false, slug = saved?.slug ?? generateEphemeralSlug();
  let slugKind: "ephemeral" | "fixed" = saved?.slug_kind === "fixed" ? "fixed" : "ephemeral", connEpoch = Number(saved?.conn_epoch ?? 0);
  let relayUrl = saved?.relay_url || process.env.COMMHUB_TUNNEL_RELAY_URL || DEFAULT_RELAY_URL, state: TunnelClientState = "off", tier: "free" | "pro" | "team" = "free";
  let runtimeRelayToken: string | null = opts.relayToken?.trim() || null;
  let ackPublicUrl: string | null = null;
  let latencyMs: number | null = null, connectedSince: string | null = null, reconnectAttempts = 0;
  let errorCode: string | null = null, errorMessage: string | null = null, expiresAt: string | null = null;
  let ws: WebSocket | null = null, hbTimer: ReturnType<typeof setInterval> | null = null, reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let lastTickAt = nowFn(), lastPongAt = nowFn(), lastPingSentAt = 0;

  const resolveAuthToken = (): string | null => {
    const explicit = runtimeRelayToken || process.env.COMMHUB_TUNNEL_TOKEN?.trim() || "";
    if (explicit) return explicit;
    const secret = opts.signingSecret?.trim() || process.env.COMMHUB_TUNNEL_SECRET?.trim() || "";
    if (secret) return signLocalTunnelToken({ tunnel_id: tunnelId, exp: Math.floor(nowFn() / 1000) + TOKEN_TTL_SECONDS }, secret);
    return null;
  };

  type StreamEntry = { abort: AbortController; bodyChunks: Uint8Array[]; reqReady?: () => void; credit: ReturnType<typeof createStreamCreditWindow>; onCredit?: () => void };
  const activeStreams = new Map<number, StreamEntry>();

  const persist = () => opts.db.run(TUNNEL_STATE_SQL.upsert, [tunnelId, enabled ? 1 : 0, slug, slugKind, connEpoch, relayUrl, new Date(nowFn()).toISOString()]);
  const clearTimers = () => { if (hbTimer) { clearInterval(hbTimer); hbTimer = null; } if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; } };
  const abortAllStreams = () => { for (const s of activeStreams.values()) { s.abort.abort(); s.onCredit?.(); } activeStreams.clear(); };
  const sendFrame = (frame: Uint8Array) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(frame.slice()); };

  function scheduleReconnect(reason?: string): void {
    if (!enabled) return;
    clearTimers();
    if (reason) errorCode = reason;
    state = state === "sleeping" ? "sleeping" : "reconnecting";
    const delay = computeTunnelBackoffMs(reconnectAttempts++, backoffBaseMs);
    reconnectTimer = setTimeout(() => { if (enabled) { state = "reconnecting"; connectSocket(); } }, delay);
    (reconnectTimer as any)?.unref?.();
  }

  async function forwardHttpStream(streamId: number, meta: { method: string; path: string; headers?: Record<string, string> }): Promise<void> {
    const sanitized = sanitizeTunneledRequest({ method: meta.method, path: meta.path, headers: meta.headers, localPort: opts.getLocalPort(), publicHost: `${slug}.${baseDomain}` });
    if (!sanitized.ok) {
      sendFrame(encodeJsonFrame(streamId, TunnelFrameType.RES_HEAD, { status: 403, headers: { "content-type": "application/json" } }));
      sendFrame(encodeTunnelFrame({ streamId, type: TunnelFrameType.RES_BODY, payload: new TextEncoder().encode(JSON.stringify({ ok: false, error: sanitized.error })) }));
      sendFrame(encodeTunnelFrame({ streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }));
      activeStreams.delete(streamId);
      return;
    }
    const stream = activeStreams.get(streamId);
    if (!stream) return;
    try {
      const body = !["GET", "HEAD"].includes(sanitized.request.method) && stream.bodyChunks.length > 0 ? Buffer.concat(stream.bodyChunks) : undefined;
      const res = await fetch(sanitized.request.targetUrl, { method: sanitized.request.method, headers: sanitized.request.headers, body, redirect: "manual", signal: stream.abort.signal });
      const resHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => { if (k.toLowerCase() !== "transfer-encoding") resHeaders[k] = v; });
      sendFrame(encodeJsonFrame(streamId, TunnelFrameType.RES_HEAD, { status: res.status, headers: resHeaders, sse: (resHeaders["content-type"] ?? "").includes("text/event-stream") }));
      if (res.body) {
        const reader = res.body.getReader();
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          for (let off = 0; chunk.value && off < chunk.value.byteLength; off += 65536) {
            const slice = chunk.value.subarray(off, Math.min(chunk.value.byteLength, off + 65536));
            while (!stream.credit.consume(slice.byteLength)) {
              if (stream.abort.signal.aborted) return;
              await new Promise<void>((r) => { stream.onCredit = r; });
            }
            sendFrame(encodeTunnelFrame({ streamId, type: TunnelFrameType.RES_BODY, payload: slice }));
          }
        }
      }
      sendFrame(encodeTunnelFrame({ streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }));
    } catch { sendFrame(encodeJsonFrame(streamId, TunnelFrameType.RESET, { code: "upstream_error" })); }
    finally { activeStreams.delete(streamId); }
  }

  function handleFrame(frame: TunnelFrame): void {
    if (frame.type === TunnelFrameType.HELLO_ACK) {
      const ack = decodeJsonPayload<Record<string, unknown>>(frame.payload);
      if (!ack || ack.ok !== true) {
        const relayErr = typeof ack?.error === "string" && ack.error ? ack.error : typeof ack?.error_code === "string" && ack.error_code ? ack.error_code : "auth_failed";
        errorCode = relayErr;
        errorMessage = typeof ack?.error_message === "string" && ack.error_message ? ack.error_message : relayErr;
        state = "error"; ws?.close(); return;
      }
      if (typeof ack.slug === "string" && validateTunnelSlug(ack.slug, "any").ok) slug = ack.slug;
      ackPublicUrl = typeof ack.public_url === "string" && ack.public_url.startsWith("https://") ? ack.public_url : null;
      if (typeof ack.conn_epoch === "number" && Number.isSafeInteger(ack.conn_epoch) && ack.conn_epoch > connEpoch) connEpoch = ack.conn_epoch;
      if (ack.slug_kind === "fixed" || ack.slug_kind === "ephemeral") slugKind = ack.slug_kind;
      tier = ack.tier === "pro" || ack.tier === "team" ? ack.tier : "free";
      expiresAt = typeof ack.expires_at === "string" ? ack.expires_at : null;
      state = "online"; connectedSince = new Date(nowFn()).toISOString(); reconnectAttempts = 0; errorCode = null; errorMessage = null; lastPongAt = nowFn(); persist();
    } else if (frame.type === TunnelFrameType.PING) sendFrame(encodeTunnelFrame({ streamId: 0, type: TunnelFrameType.PONG, payload: frame.payload }));
    else if (frame.type === TunnelFrameType.PONG) { lastPongAt = nowFn(); if (lastPingSentAt > 0) latencyMs = Math.max(0, lastPongAt - lastPingSentAt); }
    else if (frame.type === TunnelFrameType.OPEN_REQ) {
      const meta = decodeJsonPayload<{ method: string; path: string; headers?: Record<string, string> }>(frame.payload);
      if (!meta) return;
      const entry: StreamEntry = { abort: new AbortController(), bodyChunks: [], credit: createStreamCreditWindow() };
      entry.reqReady = () => { void forwardHttpStream(frame.streamId, meta); };
      activeStreams.set(frame.streamId, entry);
    } else if (frame.type === TunnelFrameType.REQ_BODY) activeStreams.get(frame.streamId)?.bodyChunks.push(frame.payload);
    else if (frame.type === TunnelFrameType.REQ_END) activeStreams.get(frame.streamId)?.reqReady?.();
    else if (frame.type === TunnelFrameType.WINDOW_UPDATE) {
      const inc = decodeWindowUpdatePayload(frame.payload), s = activeStreams.get(frame.streamId);
      if (inc && s && s.credit.grant(inc)) { const cb = s.onCredit; s.onCredit = undefined; cb?.(); }
    } else if (frame.type === TunnelFrameType.RESET) {
      const s = activeStreams.get(frame.streamId);
      if (s) { s.abort.abort(); s.onCredit?.(); activeStreams.delete(frame.streamId); }
    } else if (frame.type === TunnelFrameType.GOAWAY) ws?.close();
  }

  function handleSleepWakeCheck(currentNow = nowFn()): boolean {
    const gap = currentNow - lastTickAt; lastTickAt = currentNow;
    if (!enabled) return false;
    if (gap > SLEEP_JUMP_THRESHOLD_MS) {
      state = "sleeping"; abortAllStreams(); const old = ws; ws = null;
      try { old?.close(); } catch { /* ignore */ }
      scheduleReconnect(); return true;
    }
    if (ws && ws.readyState === WebSocket.OPEN && currentNow - lastPongAt > hbTimeoutMs) {
      errorCode = "relay_unreachable"; try { ws.close(); } catch { /* ignore */ } return true;
    }
    return false;
  }

  function connectSocket(): void {
    clearTimers();
    if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
    const authToken = resolveAuthToken();
    if (!authToken) {
      errorCode = "missing_relay_credentials";
      errorMessage = "Configure COMMHUB_TUNNEL_SECRET, COMMHUB_TUNNEL_TOKEN, or relay_token";
      state = "error";
      return;
    }
    connEpoch += 1; persist();
    const decoder = createTunnelFrameDecoder(TUNNEL_MAX_FRAME_PAYLOAD_BYTES, DEFRAMER_BUFFER_BYTES);
    let sock: WebSocket;
    try { sock = wsFactory(relayUrl, { Authorization: `Bearer ${authToken}` }); }
    catch (e: any) { errorCode = "relay_unreachable"; errorMessage = e?.message ?? "connect failed"; scheduleReconnect("relay_unreachable"); return; }
    ws = sock; sock.binaryType = "arraybuffer";
    sock.addEventListener("open", () => {
      if (ws !== sock) return;
      lastTickAt = nowFn(); lastPongAt = lastTickAt;
      sendFrame(encodeJsonFrame(0, TunnelFrameType.HELLO, { v: TUNNEL_PROTOCOL_VERSION, tunnel_id: tunnelId, conn_epoch: connEpoch, requested_slug: slug, token: authToken }));
      hbTimer = setInterval(() => {
        if (handleSleepWakeCheck()) return;
        lastPingSentAt = nowFn();
        sendFrame(encodeTunnelFrame({ streamId: 0, type: TunnelFrameType.PING, payload: new Uint8Array(0) }));
      }, hbIntervalMs);
      (hbTimer as any)?.unref?.();
    });
    sock.addEventListener("message", (ev) => {
      if (ws !== sock) return;
      const raw = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : typeof ev.data === "string" ? new TextEncoder().encode(ev.data) : new Uint8Array(ev.data as Uint8Array);
      const res = decoder.push(raw);
      if (!res.ok) { errorCode = "protocol_mismatch"; sock.close(); return; }
      for (const frame of res.frames) handleFrame(frame);
    });
    sock.addEventListener("close", () => { if (ws !== sock) return; ws = null; abortAllStreams(); clearTimers(); if (enabled && state !== "error") scheduleReconnect("relay_unreachable"); });
    sock.addEventListener("error", () => { if (ws === sock) errorCode = "relay_unreachable"; });
  }

  const getStatus = (): TunnelStatusSnapshot => {
    const activeSlug = enabled ? slug : null;
    const publicUrl = activeSlug ? (ackPublicUrl ?? buildTunnelPublicUrl(activeSlug, baseDomain)) : null;
    return {
      ok: true, supported: true, enabled, state, public_url: publicUrl,
      short_url: activeSlug ? buildTunnelShortUrl(activeSlug, shortOrigin) : null, slug: activeSlug, slug_kind: activeSlug ? slugKind : null,
      latency_ms: state === "online" ? latencyMs : null, active_streams: activeStreams.size, connected_since: state === "online" ? connectedSince : null,
      reconnect_attempts: reconnectAttempts, error_code: errorCode, error_message: errorMessage, tier, expires_at: expiresAt,
    };
  };

  function enable(input?: { relay_url?: string; requested_slug?: string; relay_token?: string }) {
    if (input?.requested_slug) {
      const checked = validateTunnelSlug(input.requested_slug, "fixed");
      if (!checked.ok) return { ok: false as const, error: checked.error };
      slug = checked.slug; slugKind = "fixed";
    }
    if (typeof input?.relay_url === "string" && input.relay_url.trim()) {
      const candidate = input.relay_url.trim();
      if (QUERY_TOKEN_RE.test(candidate)) return { ok: false as const, error: "query_token_forbidden" as const };
      if (!/^wss?:\/\/.{1,300}$/.test(candidate)) return { ok: false as const, error: "invalid_relay_url" as const };
      relayUrl = candidate;
    } else if (process.env.COMMHUB_TUNNEL_RELAY_URL) relayUrl = process.env.COMMHUB_TUNNEL_RELAY_URL;
    if (typeof input?.relay_token === "string") runtimeRelayToken = input.relay_token.trim() || null;
    if (!resolveAuthToken()) {
      enabled = false; state = "error"; errorCode = "missing_relay_credentials";
      errorMessage = "Configure COMMHUB_TUNNEL_SECRET, COMMHUB_TUNNEL_TOKEN, or relay_token";
      return { ok: false as const, error: "missing_relay_credentials" as const };
    }
    ackPublicUrl = null; enabled = true; state = "connecting"; errorCode = null; errorMessage = null; reconnectAttempts = 0;
    connectSocket(); return { ok: true as const, status: getStatus() };
  }
  function disable(): TunnelStatusSnapshot {
    enabled = false; state = "off"; ackPublicUrl = null; errorCode = null; errorMessage = null; connectedSince = null; latencyMs = null; reconnectAttempts = 0;
    clearTimers(); pairStore.revokeAll();
    if (ws) { try { sendFrame(encodeJsonFrame(0, TunnelFrameType.GOAWAY, { reason: "disabled" })); ws.close(); } catch { /* ignore */ } ws = null; }
    abortAllStreams(); persist(); return getStatus();
  }
  function rotateSlug(): TunnelStatusSnapshot {
    pairStore.revokeAll(); slug = generateEphemeralSlug(); slugKind = "ephemeral"; ackPublicUrl = null; persist();
    if (enabled) { state = "connecting"; connectSocket(); }
    return getStatus();
  }
  return {
    pairStore, getStatus, enable, disable, rotateSlug, handleSleepWakeCheck,
    getActiveOrigin: () => (enabled && slug ? buildTunnelPublicUrl(slug, baseDomain).toLowerCase() : null),
    getConnEpoch: () => connEpoch, shutdown: () => { disable(); },
  };
}
export type TunnelClientManager = ReturnType<typeof createTunnelClientManager>;
