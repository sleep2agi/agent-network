// #6935 (parent #6926 / #6925, Track 1 PR3) — Standalone *.h.anet.sh outbound WSS
// reverse-tunnel relay server (zero caching/logging of bodies, Auth headers, or SSE content).
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  TUNNEL_HEARTBEAT_INTERVAL_MS, TUNNEL_HEARTBEAT_TIMEOUT_MS, TUNNEL_SSE_WINDOW_BYTES,
  TunnelFrameType, decodeJsonPayload, decodeTunnelFrame, encodeJsonFrame,
  isBlockedTunnelPath, parseTunnelHello, type TunnelHelloMetadata,
} from "../../server/src/tunnel-protocol.js";
import { TUNNEL_BASE_DOMAIN, buildTunnelPublicUrl, generateEphemeralSlug, validateTunnelSlug } from "../../server/src/tunnel-slug.js";
import { TunnelStreamMux } from "./stream-mux.js";

const CTL_RE = /[\x00-\x1f\x7f]/;
const HOP_BY_HOP_REQ = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers",
  "transfer-encoding", "upgrade", "content-length", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "x-anet-tunnel",
]);
export type RelayLogger = (event: string, meta?: Record<string, string | number | boolean>) => void;
export interface RelayTokenClaims { tunnel_id: string; slug?: string; exp?: number; }
export interface RelayServerOptions {
  port?: number; hostname?: string; baseDomain?: string; signingSecret?: string;
  verifyToken?: (token: string, hello: TunnelHelloMetadata) => boolean | Promise<boolean>;
  heartbeatIntervalMs?: number; heartbeatTimeoutMs?: number; handshakeTimeoutMs?: number;
  sseWindowBytes?: number; headerTimeoutMs?: number; maxRequestBodyBytes?: number; logger?: RelayLogger;
}
export interface RelayServerHandle {
  server: ReturnType<typeof Bun.serve>; port: number; url: string;
  stats: () => { active_tunnels: number; active_streams: number }; stop: () => void;
}
type WsData =
  | { kind: "tunnel"; upgradeToken: string | null; session: TunnelStreamMux | null; handshaking: boolean; closed: boolean; pending: Uint8Array[]; timer: ReturnType<typeof setTimeout> | null }
  | { kind: "client_ws"; slug: string; path: string; headers: Record<string, string>; protocols?: string[]; session: TunnelStreamMux | null; streamId: number | null };

export function signTunnelToken(claims: RelayTokenClaims, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

export function verifySignedTunnelToken(token: string, secret: string, hello: TunnelHelloMetadata, nowMs = Date.now()): boolean {
  if (!secret || typeof token !== "string") return false;
  const dot = token.indexOf("."); if (dot <= 0 || dot !== token.lastIndexOf(".")) return false;
  const payload = token.slice(0, dot), sigBuf = Buffer.from(token.slice(dot + 1), "utf8");
  const expBuf = Buffer.from(createHmac("sha256", secret).update(payload).digest("base64url"), "utf8");
  if (sigBuf.byteLength !== expBuf.byteLength || !timingSafeEqual(sigBuf, expBuf)) return false;
  let claims: RelayTokenClaims;
  try { claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as RelayTokenClaims; } catch { return false; }
  if (!claims || claims.tunnel_id !== hello.tunnel_id) return false;
  if (claims.exp !== undefined) { const ms = claims.exp < 1e12 ? claims.exp * 1000 : claims.exp; if (!Number.isFinite(ms) || nowMs > ms) return false; }
  return claims.slug === undefined || claims.slug === hello.requested_slug;
}

export function extractRawPathAndQuery(rawUrl: string): string {
  const scheme = rawUrl.indexOf("://"), start = scheme >= 0 ? rawUrl.indexOf("/", scheme + 3) : rawUrl.indexOf("/");
  return start >= 0 ? rawUrl.slice(start) : "/";
}

function validateForwardPath(rawPath: string): { ok: true } | { ok: false; status: number; error: string } {
  if (!rawPath.startsWith("/") || rawPath.startsWith("//") || rawPath.includes("\\") || CTL_RE.test(rawPath) || rawPath.length > 8192) return { ok: false, status: 400, error: "invalid_path" };
  let cur = rawPath.split("?")[0] ?? rawPath;
  try { cur = decodeURIComponent(cur); } catch { return { ok: false, status: 400, error: "invalid_path" }; }
  if (cur.includes("\\") || CTL_RE.test(cur) || cur.split("/").some((s) => s === "..")) return { ok: false, status: 400, error: "path_traversal_blocked" };
  if (isBlockedTunnelPath(rawPath)) return { ok: false, status: 403, error: "local_control_route_blocked" };
  for (let i = 0; i < 2; i++) {
    let next: string; try { next = decodeURIComponent(cur); } catch { return { ok: false, status: 403, error: "local_control_route_blocked" }; }
    if (next === cur) break;
    if (next.includes("\\") || CTL_RE.test(next) || next.split("/").some((s) => s === "..")) return { ok: false, status: 400, error: "path_traversal_blocked" };
    if (isBlockedTunnelPath(next)) return { ok: false, status: 403, error: "local_control_route_blocked" };
    cur = next;
  }
  return { ok: true };
}

function sanitizeInboundHeaders(headers: Headers, publicHost: string, isWs: boolean): Record<string, string> {
  const out: Record<string, string> = {}, conn = new Set<string>((headers.get("connection") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  headers.forEach((v, k) => { const key = k.toLowerCase(); if (!HOP_BY_HOP_REQ.has(key) && !conn.has(key) && !(isWs && key.startsWith("sec-websocket-")) && !CTL_RE.test(v)) out[key] = v; });
  out["x-forwarded-host"] = publicHost; out["x-forwarded-proto"] = "https"; out["x-anet-tunnel"] = "1";
  return out;
}

const jsonRes = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const toBytes = (m: string | Buffer | ArrayBuffer | Uint8Array) => typeof m === "string" ? new TextEncoder().encode(m) : m instanceof Uint8Array ? m : new Uint8Array(m);

export function startRelayServer(opts: RelayServerOptions = {}): RelayServerHandle {
  const baseDomain = (opts.baseDomain ?? process.env.RELAY_BASE_DOMAIN ?? TUNNEL_BASE_DOMAIN).toLowerCase();
  const signingSecret = opts.signingSecret ?? process.env.RELAY_SIGNING_SECRET ?? "";
  const hbInterval = opts.heartbeatIntervalMs ?? TUNNEL_HEARTBEAT_INTERVAL_MS, hbTimeout = opts.heartbeatTimeoutMs ?? TUNNEL_HEARTBEAT_TIMEOUT_MS;
  const hsTimeout = opts.handshakeTimeoutMs ?? 5_000, sseWindowBytes = opts.sseWindowBytes ?? TUNNEL_SSE_WINDOW_BYTES, maxBodyBytes = opts.maxRequestBodyBytes ?? 12 * 1024 * 1024;
  const log: RelayLogger = opts.logger ?? (() => {});
  const bySlug = new Map<string, TunnelStreamMux>(), byId = new Map<string, TunnelStreamMux>(), maxEpoch = new Map<string, number>();
  const detach = (s: TunnelStreamMux) => { if (bySlug.get(s.slug) === s) bySlug.delete(s.slug); if (byId.get(s.tunnelId) === s) byId.delete(s.tunnelId); };
  const stats = () => { let active_streams = 0; for (const s of bySlug.values()) active_streams += s.activeStreamCount; return { active_tunnels: bySlug.size, active_streams }; };
  const rejectHello = (ws: { send(d: Uint8Array): unknown; close(c?: number, r?: string): void }, error: string) => { ws.send(encodeJsonFrame(0, TunnelFrameType.HELLO_ACK, { ok: false, error })); ws.close(1008, error); };

  const hbTimer = setInterval(() => {
    const now = Date.now();
    for (const s of Array.from(bySlug.values())) {
      if (now - s.lastPongAt >= hbTimeout) { detach(s); s.destroy("heartbeat_timeout", true); log("tunnel_heartbeat_timeout", { slug: s.slug, conn_epoch: s.connEpoch }); }
      else if (now - s.lastPingSentAt >= hbInterval) s.sendPing();
    }
  }, Math.max(10, Math.min(hbInterval, Math.floor(hbTimeout / 4), 1000)));
  hbTimer.unref?.();

  const server = Bun.serve<WsData>({
    port: opts.port ?? Number(process.env.RELAY_PORT ?? 8787), hostname: opts.hostname ?? process.env.RELAY_HOST ?? "0.0.0.0",
    async fetch(req, srv) {
      const rawPath = extractRawPathAndQuery(req.url), pathOnly = rawPath.split("?")[0] ?? "/";
      if (pathOnly === "/_relay/health" && req.method === "GET") return jsonRes(200, { ok: true, ...stats() });
      if (pathOnly === "/_tunnel/connect") {
        if (/(?:^|&)(?:token|access_token|auth)=/i.test(rawPath.includes("?") ? rawPath.slice(rawPath.indexOf("?") + 1) : "")) return jsonRes(400, { ok: false, error: "query_token_forbidden" });
        const auth = req.headers.get("authorization") ?? "", upgradeToken = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : null;
        return srv.upgrade(req, { data: { kind: "tunnel", upgradeToken, session: null, handshaking: false, closed: false, pending: [], timer: null } }) ? undefined : jsonRes(426, { ok: false, error: "upgrade_required" });
      }
      const hostHeader = req.headers.get("host"), host = (hostHeader ?? "").trim().toLowerCase().replace(/:\d+$/, "");
      const rawSlug = host.endsWith(`.${baseDomain}`) ? host.slice(0, -(baseDomain.length + 1)) : "";
      const slugCheck = rawSlug && !rawSlug.includes(".") ? validateTunnelSlug(rawSlug, "any") : { ok: false as const, error: "invalid_slug" as const };
      if (!slugCheck.ok) return jsonRes(404, { ok: false, error: "invalid_tunnel_host" });
      const pathCheck = validateForwardPath(rawPath);
      if (!pathCheck.ok) { log("request_blocked", { slug: slugCheck.slug, status: pathCheck.status, error: pathCheck.error }); return jsonRes(pathCheck.status, { ok: false, error: pathCheck.error }); }
      const session = bySlug.get(slugCheck.slug);
      if (!session || session.isClosed) return jsonRes(503, { ok: false, error: "tunnel_offline" });
      const publicHost = (hostHeader ?? `${slugCheck.slug}.${baseDomain}`).trim().toLowerCase();
      if ((req.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        return srv.upgrade(req, { data: { kind: "client_ws", slug: slugCheck.slug, path: rawPath, headers: sanitizeInboundHeaders(req.headers, publicHost, true), ...(protocols.length ? { protocols } : {}), session: null, streamId: null } }) ? undefined : jsonRes(426, { ok: false, error: "upgrade_required" });
      }
      try {
        const res = await session.openHttpStream({ method: req.method, path: rawPath, headers: sanitizeInboundHeaders(req.headers, publicHost, false), body: req.method === "GET" || req.method === "HEAD" ? null : req.body, maxBodyBytes });
        return new Response(res.body, { status: res.status, headers: res.headers });
      } catch (err) {
        const code = err instanceof Error ? err.message : "tunnel_disconnected";
        return jsonRes(code === "payload_too_large" ? 413 : code === "tunnel_timeout" ? 504 : 502, { ok: false, error: code === "payload_too_large" || code === "tunnel_timeout" ? code : "tunnel_disconnected" });
      }
    },
    websocket: {
      open(ws) {
        const d = ws.data;
        if (d.kind === "tunnel") { d.timer = setTimeout(() => { if (!d.session) { try { ws.close(1008, "handshake_timeout"); } catch {} } }, hsTimeout); d.timer.unref?.(); return; }
        const s = bySlug.get(d.slug), id = s && !s.isClosed ? s.openWsStream(ws, { path: d.path, headers: d.headers, ...(d.protocols ? { protocols: d.protocols } : {}) }) : null;
        if (id === null || !s) { ws.close(1011, "tunnel_offline"); return; }
        d.session = s; d.streamId = id;
      },
      async message(ws, msg) {
        const d = ws.data;
        if (d.kind === "client_ws") { if (d.session && d.streamId !== null) d.session.sendClientWsData(d.streamId, typeof msg === "string" ? msg : toBytes(msg)); return; }
        const bytes = toBytes(msg);
        if (d.session) { d.session.handleIncomingChunk(bytes); return; }
        if (d.handshaking) { if (d.pending.length < 32) d.pending.push(bytes); return; }
        d.handshaking = true; if (d.timer) { clearTimeout(d.timer); d.timer = null; }
        const decoded = decodeTunnelFrame(bytes);
        if (!decoded.ok || decoded.frame.type !== TunnelFrameType.HELLO) { rejectHello(ws, "expected_hello"); return; }
        const raw = decodeJsonPayload<Record<string, unknown>>(decoded.frame.payload), parsed = parseTunnelHello(raw);
        if (!parsed.ok) { rejectHello(ws, parsed.error); return; }
        const hello = parsed.data;
        // #4668 review #95295: always enforce validateTunnelSlug on requested_slug at relay ingress
        let slug: string | null = null;
        if (hello.requested_slug !== undefined) { const chk = validateTunnelSlug(hello.requested_slug, "any"); if (!chk.ok) { rejectHello(ws, chk.error); return; } slug = chk.slug; }
        else { for (let i = 0; i < 16; i++) { const c = generateEphemeralSlug(); if (!bySlug.has(c)) { slug = c; break; } } if (!slug) { rejectHello(ws, "slug_allocation_failed"); return; } }
        const token = d.upgradeToken ?? (typeof raw?.token === "string" ? raw.token : "");
        if (!(opts.verifyToken ? await opts.verifyToken(token, hello) : verifySignedTunnelToken(token, signingSecret, hello)) || d.closed) { if (!d.closed) rejectHello(ws, "unauthorized"); return; }
        if (hello.conn_epoch <= (maxEpoch.get(hello.tunnel_id) ?? 0)) { rejectHello(ws, "stale_conn_epoch"); return; }
        const slugOwner = bySlug.get(slug);
        if (slugOwner && slugOwner.tunnelId !== hello.tunnel_id) { rejectHello(ws, "slug_in_use"); return; }
        const prev = byId.get(hello.tunnel_id);
        const session = new TunnelStreamMux({
          tunnelId: hello.tunnel_id, slug, connEpoch: hello.conn_epoch, ws, sseWindowBytes, headerTimeoutMs: opts.headerTimeoutMs,
          onGoaway: () => detach(session), onProtocolError: (error) => { detach(session); log("tunnel_protocol_error", { slug, error }); },
        });
        if (!maxEpoch.has(hello.tunnel_id) && maxEpoch.size >= 50_000) { const oldest = maxEpoch.keys().next().value; if (oldest !== undefined) maxEpoch.delete(oldest); }
        maxEpoch.set(hello.tunnel_id, hello.conn_epoch);
        if (prev && prev.slug !== slug && bySlug.get(prev.slug) === prev) bySlug.delete(prev.slug);
        bySlug.set(slug, session); byId.set(hello.tunnel_id, session); d.session = session;
        if (prev) prev.destroy("superseded", true);
        ws.send(encodeJsonFrame(0, TunnelFrameType.HELLO_ACK, { ok: true, slug, public_url: buildTunnelPublicUrl(slug, baseDomain), conn_epoch: hello.conn_epoch }));
        log("tunnel_connected", { slug, conn_epoch: hello.conn_epoch, superseded: Boolean(prev) });
        if (decoded.bytesConsumed < bytes.byteLength) session.handleIncomingChunk(bytes.subarray(decoded.bytesConsumed));
        for (const extra of d.pending.splice(0)) session.handleIncomingChunk(extra);
      },
      close(ws, code, reason) {
        const d = ws.data;
        if (d.kind === "client_ws") { if (d.session && d.streamId !== null) d.session.closeClientWs(d.streamId, code || 1000, reason); return; }
        d.closed = true; if (d.timer) { clearTimeout(d.timer); d.timer = null; }
        if (d.session) { detach(d.session); d.session.destroy("socket_closed", false); log("tunnel_disconnected", { slug: d.session.slug, conn_epoch: d.session.connEpoch }); }
      },
    },
  });
  const stop = () => { clearInterval(hbTimer); for (const s of Array.from(bySlug.values())) { detach(s); s.destroy("relay_shutdown", true); } server.stop(true); };
  return { server, port: server.port ?? 0, url: `http://127.0.0.1:${server.port ?? 0}`, stats, stop };
}
if (import.meta.main) { const h = startRelayServer(); console.log(`[anet-relay] listening on ${h.url}`); }
