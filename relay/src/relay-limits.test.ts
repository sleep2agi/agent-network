// #6944 (parent #6926 / #6925, Track 1 PR4) — Unit & integration tests for relay-registry,
// relay-limits, and all #95358 hardening items (concurrency, WS ACK/queue/subprotocol, CORS, cancel).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TunnelFrameType,
  createTunnelFrameDecoder,
  decodeJsonPayload,
  encodeJsonFrame,
  encodeTunnelFrame,
  type TunnelFrame,
} from "../../server/src/tunnel-protocol.js";
import {
  EPHEMERAL_INACTIVE_TTL_MS,
  PRO_COOLING_PERIOD_MS,
  createJsonFileRegistryStore,
  createMemoryRegistryStore,
  createRelayRegistry,
} from "./relay-registry.js";
import {
  FREE_RELAY_LIMITS,
  PRO_RELAY_LIMITS,
  createBandwidthBudget,
  createRelayRateLimiter,
  createTrustedProxyMatcher,
  getRelayTierLimits,
  resolveRelayClientIp,
  safeRelayErrorCorsHeaders,
} from "./relay-limits.js";
import { TunnelStreamMux, sanitizeResponseHeaders } from "./stream-mux.js";
import { signTunnelToken, startRelayServer, type RelayServerHandle } from "./relay-server.js";

const SECRET = "test-relay-pr4-secret-0123456789abcdef";
const handles: RelayServerHandle[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (handles.length > 0) handles.pop()!.stop();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function connectPeer(
  relayUrl: string,
  opts: { tunnelId: string; epoch: number; slug?: string; tier?: "free" | "pro"; rotateSlug?: boolean; releaseSlug?: boolean },
) {
  const token = signTunnelToken({ tunnel_id: opts.tunnelId, ...(opts.slug ? { slug: opts.slug } : {}), ...(opts.tier ? { tier: opts.tier } : {}) }, SECRET);
  const wsUrl = relayUrl.replace(/^http/, "ws") + "/_tunnel/connect";
  const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } } as any);
  const decoder = createTunnelFrameDecoder();
  const frames: TunnelFrame[] = [];
  const waiters: Array<() => void> = [];
  const openReady = new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res());
    ws.addEventListener("error", () => rej(new Error("ws error")));
  });
  ws.addEventListener("message", (ev) => {
    const raw = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(ev.data as Uint8Array);
    const r = decoder.push(raw);
    if (!r.ok) return;
    frames.push(...r.frames);
    for (const w of waiters.splice(0)) w();
  });
  await openReady;
  ws.send(encodeJsonFrame(0, TunnelFrameType.HELLO, {
    v: 1, tunnel_id: opts.tunnelId, conn_epoch: opts.epoch,
    ...(opts.slug ? { requested_slug: opts.slug } : {}),
    ...(opts.rotateSlug ? { rotate_slug: true } : {}),
    ...(opts.releaseSlug ? { release_slug: true } : {}),
  }).slice());
  const waitFrame = async (pred: (f: TunnelFrame) => boolean, timeoutMs = 2000): Promise<TunnelFrame> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = frames.findIndex(pred);
      if (idx >= 0) return frames.splice(idx, 1)[0]!;
      await new Promise<void>((r) => { const t = setTimeout(r, 20); waiters.push(() => { clearTimeout(t); r(); }); });
    }
    throw new Error("timeout waiting for frame");
  };
  const ackFrame = await waitFrame((f) => f.type === TunnelFrameType.HELLO_ACK);
  return { ws, ack: decodeJsonPayload<Record<string, unknown>>(ackFrame.payload)!, waitFrame, close: () => ws.close() };
}

describe("relay-registry slug lifecycle & 30d cooling period", () => {
  test("defaults enforceProForFixedSlug=true, enforces 7d ephemeral & 30d Pro cooling, blocks Free reclaim of fixed slug, and persists atomically", () => {
    const backing = createMemoryRegistryStore();
    // Default options MUST enforce Pro for fixed slugs (fail-closed)
    const reg = createRelayRegistry({ store: backing });
    const t0 = 1_700_000_000_000;

    // Free ephemeral auto-allocation + reuse
    const a1 = reg.allocate({ tunnelId: "tun_free_01", tier: "free", now: t0 });
    expect(a1.ok).toBe(true);
    if (!a1.ok) return;
    expect(a1.kind).toBe("ephemeral");
    expect(reg.allocate({ tunnelId: "tun_free_01", tier: "free", now: t0 + 1000 })).toEqual(a1);

    // Free cannot claim fixed custom slug by default
    expect(reg.allocate({ tunnelId: "tun_free_01", tier: "free", requestedSlug: "my-studio", now: t0 })).toEqual({
      ok: false, error: "fixed_slug_requires_pro",
    });

    // Active ephemeral is not swept at 7d, inactive ephemeral IS reclaimed at 7d
    expect(reg.sweep(t0 + EPHEMERAL_INACTIVE_TTL_MS + 2000, (s) => s === a1.slug)).toBe(0);
    expect(reg.sweep(t0 + EPHEMERAL_INACTIVE_TTL_MS + 2000, () => false)).toBe(1);
    expect(reg.getRecord(a1.slug)).toBeUndefined();

    // Pro fixed slug validation + reserved word block
    expect(reg.allocate({ tunnelId: "tun_pro_01", tier: "pro", requestedSlug: "admin", now: t0 })).toEqual({ ok: false, error: "reserved_slug" });
    expect(reg.allocate({ tunnelId: "tun_pro_01", tier: "pro", requestedSlug: "abc", now: t0 })).toEqual({ ok: false, error: "invalid_slug" });
    const p1 = reg.allocate({ tunnelId: "tun_pro_01", tier: "pro", requestedSlug: "alice-home", now: t0 });
    expect(p1).toEqual({ ok: true, slug: "alice-home", kind: "fixed", tier: "pro" });

    // Other tunnel blocked while active
    expect(reg.allocate({ tunnelId: "tun_pro_02", tier: "pro", requestedSlug: "alice-home", now: t0 + 100 })).toEqual({
      ok: false, error: "slug_in_use",
    });

    // Downgrade/release enters 30-day cooling period
    const rel = reg.downgradeOrRelease("tun_pro_01", t0 + 1000);
    expect(rel.releasedSlug).toBe("alice-home");
    expect(rel.coolingUntil).toBeTruthy();

    // Squatter blocked during 30-day cooling period
    const squat = reg.allocate({ tunnelId: "tun_pro_02", tier: "pro", requestedSlug: "alice-home", now: t0 + 5_000_000 });
    expect(squat.ok).toBe(false);
    if (!squat.ok) expect(squat.error).toBe("slug_in_cooling_period");

    // Original owner on Free tier CANNOT reclaim fixed slug during cooling (stays fixed & cooling, not downgraded to 7d ephemeral)
    expect(reg.allocate({ tunnelId: "tun_pro_01", tier: "free", requestedSlug: "alice-home", now: t0 + 5_500_000 })).toEqual({
      ok: false, error: "fixed_slug_requires_pro",
    });
    expect(reg.getRecord("alice-home")?.kind).toBe("fixed");
    expect(reg.getRecord("alice-home")?.coolingUntil).toBe(t0 + 1000 + PRO_COOLING_PERIOD_MS);

    // Original owner on Pro tier CAN reclaim during cooling period and keeps kind=fixed
    const reclaim = reg.allocate({ tunnelId: "tun_pro_01", tier: "pro", requestedSlug: "alice-home", now: t0 + 6_000_000 });
    expect(reclaim).toEqual({ ok: true, slug: "alice-home", kind: "fixed", tier: "pro" });

    // rotateSlug puts old fixed slug into cooling and issues fresh ephemeral slug
    const rot = reg.rotateSlug("tun_pro_01", "free", t0 + 7_000_000);
    expect(rot.ok).toBe(true);
    if (rot.ok) {
      expect(rot.slug).not.toBe("alice-home");
      expect(rot.kind).toBe("ephemeral");
    }
    expect(reg.getRecord("alice-home")?.coolingUntil).toBe(t0 + 7_000_000 + PRO_COOLING_PERIOD_MS);

    // After 30d cooling expires, another Pro tunnel may claim it
    const afterCooling = reg.allocate({ tunnelId: "tun_pro_02", tier: "pro", requestedSlug: "alice-home", now: t0 + 7_000_000 + PRO_COOLING_PERIOD_MS });
    expect(afterCooling).toEqual({ ok: true, slug: "alice-home", kind: "fixed", tier: "pro" });

    // JSON file store persists ownership & 30d cooling across reload
    const dir = mkdtempSync(join(tmpdir(), "relay-reg-"));
    tempDirs.push(dir);
    const regFile = join(dir, "registry.json");
    const regDisk1 = createRelayRegistry({ store: createJsonFileRegistryStore(regFile) });
    expect(regDisk1.allocate({ tunnelId: "tun_disk_1", tier: "pro", requestedSlug: "studio-one", now: t0 })).toEqual({
      ok: true, slug: "studio-one", kind: "fixed", tier: "pro",
    });
    expect(regDisk1.downgradeOrRelease("tun_disk_1", t0 + 500).releasedSlug).toBe("studio-one");
    const regDisk2 = createRelayRegistry({ store: createJsonFileRegistryStore(regFile) });
    expect(regDisk2.getRecord("studio-one")?.coolingUntil).toBe(t0 + 500 + PRO_COOLING_PERIOD_MS);
    expect(regDisk2.allocate({ tunnelId: "tun_disk_2", tier: "pro", requestedSlug: "studio-one", now: t0 + 1000 }).ok).toBe(false);
  });
});

describe("relay-limits profiles, IP rate limiter, bandwidth hook, and safe error CORS", () => {
  test("verifies Free/Pro defaults, 429 rate limiter, bandwidth budget, and safe CORS allowlist", () => {
    expect(FREE_RELAY_LIMITS.maxConcurrentStreams).toBe(20);
    expect(FREE_RELAY_LIMITS.maxRequestsPerMinPerIp).toBe(100);
    expect(FREE_RELAY_LIMITS.maxRequestBodyBytes).toBe(12 * 1024 * 1024);
    expect(PRO_RELAY_LIMITS.maxConcurrentStreams).toBe(100);
    expect(getRelayTierLimits("pro").maxBandwidthBytesPerSec).toBe(Math.floor((20 * 1024 * 1024) / 8));

    const rl = createRelayRateLimiter({ windowMs: 1000, maxEntries: 2 });
    expect(rl.check("s1", "1.1.1.1", 2, 100)).toEqual({ ok: true, remaining: 1 });
    expect(rl.check("s1", "1.1.1.1", 2, 200)).toEqual({ ok: true, remaining: 0 });
    expect(rl.check("s1", "1.1.1.1", 2, 300)).toEqual({ ok: false, status: 429, error: "rate_limited", retry_after_ms: 800 });
    expect(rl.check("s1", "1.1.1.1", 2, 1100)).toEqual({ ok: true, remaining: 1 });

    const bw = createBandwidthBudget(1000);
    expect(bw.consume(1000, 1000)).toEqual({ ok: true });
    expect(bw.consume(500, 1000).ok).toBe(false);
    expect(bw.consume(500, 1500)).toEqual({ ok: true });

    const goodReq = new Request("https://k7m2p9q4.h.anet.sh/api/status", { headers: { Origin: "https://k7m2p9q4.h.anet.sh" } });
    expect(safeRelayErrorCorsHeaders(goodReq, "h.anet.sh", "k7m2p9q4")["access-control-allow-origin"]).toBe("https://k7m2p9q4.h.anet.sh");
    const shortReq = new Request("https://k7m2p9q4.h.anet.sh/api/status", { headers: { Origin: "https://anet.sh" } });
    expect(safeRelayErrorCorsHeaders(shortReq, "h.anet.sh", "k7m2p9q4")["access-control-allow-origin"]).toBe("https://anet.sh");
    const wrongSlugReq = new Request("https://k7m2p9q4.h.anet.sh/api/status", { headers: { Origin: "https://other999.h.anet.sh" } });
    expect(safeRelayErrorCorsHeaders(wrongSlugReq, "h.anet.sh", "k7m2p9q4")).toEqual({});
    const altPortReq = new Request("https://k7m2p9q4.h.anet.sh/api/status", { headers: { Origin: "https://anet.sh:8443" } });
    expect(safeRelayErrorCorsHeaders(altPortReq, "h.anet.sh", "k7m2p9q4")).toEqual({});
    const evilReq = new Request("https://k7m2p9q4.h.anet.sh/api/status", { headers: { Origin: "https://evil.example" } });
    expect(safeRelayErrorCorsHeaders(evilReq, "h.anet.sh", "k7m2p9q4")).toEqual({});

    // Trusted proxy IP/CIDR matching & right-to-left X-Forwarded-For stripping
    const noneTrusted = createTrustedProxyMatcher("");
    const spoofReq = new Request("https://k7m2p9q4.h.anet.sh/api/status", {
      headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8", "x-real-ip": "9.9.9.9" },
    });
    expect(resolveRelayClientIp(spoofReq, "::ffff:203.0.113.7", noneTrusted)).toBe("203.0.113.7");

    const proxyTrusted = createTrustedProxyMatcher("127.0.0.1, ::1, 10.0.0.0/8, 172.16.0.0/12");
    expect(resolveRelayClientIp(spoofReq, "203.0.113.7", proxyTrusted)).toBe("203.0.113.7");
    const viaCaddy = new Request("https://k7m2p9q4.h.anet.sh/api/status", {
      headers: { "x-forwarded-for": "1.1.1.1, 203.0.113.8, 10.0.0.9" },
    });
    expect(resolveRelayClientIp(viaCaddy, "172.18.0.5", proxyTrusted)).toBe("203.0.113.8");
    const viaRealIp = new Request("https://k7m2p9q4.h.anet.sh/api/status", {
      headers: { "x-real-ip": "203.0.113.11" },
    });
    expect(resolveRelayClientIp(viaRealIp, "127.0.0.1", proxyTrusted)).toBe("203.0.113.11");
  });
});

describe("relay-server & stream-mux #95358 hardening integration", () => {
  test("enforces concurrency 503, IP rate 429, global tunnel cap, trailer/proxy-connection strip, error CORS, and zero-plaintext logs", async () => {
    const logs: Array<{ event: string; meta?: Record<string, unknown> }> = [];
    const relay = startRelayServer({
      port: 0, hostname: "127.0.0.1", signingSecret: SECRET, maxTotalTunnels: 2,
      tierLimitsOverride: { free: { maxConcurrentStreams: 1, maxRequestsPerMinPerIp: 3 } },
      logger: (event, meta) => logs.push({ event, meta }),
    });
    handles.push(relay);

    // Offline 503 carries safe CORS for trusted Origin, empty for untrusted Origin
    const offOk = await fetch(`${relay.url}/api/status`, { headers: { Host: "k7m2p9q4.h.anet.sh", Origin: "https://k7m2p9q4.h.anet.sh" } });
    expect(offOk.status).toBe(503);
    expect(offOk.headers.get("access-control-allow-origin")).toBe("https://k7m2p9q4.h.anet.sh");
    const offEvil = await fetch(`${relay.url}/api/status`, { headers: { Host: "k7m2p9q4.h.anet.sh", Origin: "https://evil.example" } });
    expect(offEvil.status).toBe(503);
    expect(offEvil.headers.get("access-control-allow-origin") || "").toBe("");

    // Connect Free peer (maxConcurrentStreams=1) and Pro peer (maxConcurrentStreams=100)
    const freePeer = await connectPeer(relay.url, { tunnelId: "tun_free_cap", epoch: 1, slug: "free0001", tier: "free" });
    expect(freePeer.ack).toMatchObject({ ok: true, slug: "free0001", tier: "free", slug_kind: "ephemeral" });
    const proPeer = await connectPeer(relay.url, { tunnelId: "tun_pro_cap", epoch: 1, slug: "pro-fixed-01", tier: "pro" });
    expect(proPeer.ack).toMatchObject({ ok: true, slug: "pro-fixed-01", tier: "pro", slug_kind: "fixed" });

    // 3rd distinct tunnel exceeds maxTotalTunnels=2 -> rejected with tunnel_capacity_exceeded
    const thirdPeer = await connectPeer(relay.url, { tunnelId: "tun_third_cap", epoch: 1, slug: "free0003", tier: "free" });
    expect(thirdPeer.ack).toEqual({ ok: false, error: "tunnel_capacity_exceeded" });

    // Start 1st in-flight HTTP request on freePeer (uses slot 1/1); verify trailer/proxy-connection stripped
    const secretBody = "SUPER_SECRET_BODY_DO_NOT_LOG";
    const secretAuth = "Bearer utok_SUPER_SECRET_TOKEN_9999";
    const inFlight1 = fetch(`${relay.url}/api/echo`, {
      method: "POST",
      headers: {
        Host: "free0001.h.anet.sh",
        Origin: "https://free0001.h.anet.sh",
        Authorization: secretAuth,
        Trailer: "X-Checksum",
        "Proxy-Connection": "keep-alive",
      },
      body: secretBody,
    });
    const openFrame = await freePeer.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ);
    const openMeta = decodeJsonPayload<{ headers: Record<string, string> }>(openFrame.payload)!;
    expect(openMeta.headers["trailer"]).toBeUndefined();
    expect(openMeta.headers["proxy-connection"]).toBeUndefined();

    // 2nd concurrent request hits maxConcurrentStreams=1 -> 503 tunnel_capacity_exceeded with safe CORS
    const capRes = await fetch(`${relay.url}/api/echo`, {
      headers: { Host: "free0001.h.anet.sh", Origin: "https://free0001.h.anet.sh" },
    });
    expect(capRes.status).toBe(503);
    expect(capRes.headers.get("access-control-allow-origin")).toBe("https://free0001.h.anet.sh");
    expect(await capRes.json()).toEqual({ ok: false, error: "tunnel_capacity_exceeded" });

    // Finish 1st request with trailer & proxy-connection in response headers -> stripped
    freePeer.ws.send(encodeJsonFrame(openFrame.streamId, TunnelFrameType.RES_HEAD, {
      status: 200, headers: { "content-type": "text/plain", trailer: "X-Foo", "proxy-connection": "keep-alive" },
    }).slice());
    freePeer.ws.send(encodeTunnelFrame({ streamId: openFrame.streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }).slice());
    const res1 = await inFlight1;
    expect(res1.status).toBe(200);
    expect(res1.headers.get("trailer") || "").toBe("");
    expect(res1.headers.get("proxy-connection") || "").toBe("");
    expect(sanitizeResponseHeaders({ trailer: "Expires", "proxy-connection": "keep-alive", "x-ok": "1" }).get("trailer")).toBeNull();

    // 3rd request allowed, 4th from same IP hits 429 rate_limited (limit=3) with retry_after_ms + CORS
    const thirdReq = fetch(`${relay.url}/api/ping`, { headers: { Host: "free0001.h.anet.sh" } });
    const f3 = await freePeer.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ);
    freePeer.ws.send(encodeJsonFrame(f3.streamId, TunnelFrameType.RES_HEAD, { status: 200, headers: {} }).slice());
    freePeer.ws.send(encodeTunnelFrame({ streamId: f3.streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }).slice());
    expect((await thirdReq).status).toBe(200);

    const limited = await fetch(`${relay.url}/api/ping`, {
      headers: { Host: "free0001.h.anet.sh", Origin: "https://free0001.h.anet.sh" },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("access-control-allow-origin")).toBe("https://free0001.h.anet.sh");
    const limitedBody = await limited.json() as any;
    expect(limitedBody.error).toBe("rate_limited");
    expect(limitedBody.retry_after_ms).toBeGreaterThan(0);

    // Zero-plaintext log guarantee
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(secretBody);
    expect(serializedLogs).not.toContain(secretAuth);

    freePeer.close();
    proPeer.close();
    thirdPeer.close();
  });

  test("WS hardening: Sec-WebSocket-Protocol passthrough, WS_OPEN_ACK timeout, pre-ACK queue overflow close, and pumpReqBody reader.cancel()", async () => {
    const relay = startRelayServer({
      port: 0, hostname: "127.0.0.1", signingSecret: SECRET,
      wsAckTimeoutMs: 120, maxWsPreAckQueue: 2,
    });
    handles.push(relay);
    const peer = await connectPeer(relay.url, { tunnelId: "tun_ws_hard", epoch: 1, slug: "wshard01" });
    expect(peer.ack.ok).toBe(true);

    // 1. Sec-WebSocket-Protocol passthrough + WS_OPEN_ACK timeout (no ACK sent -> closed 1011 ws_open_timeout)
    const wsUrl = relay.url.replace(/^http/, "ws") + "/ws/term";
    const c1 = new WebSocket(wsUrl, { protocols: ["anet.v1", "json"], headers: { Host: "wshard01.h.anet.sh" } } as any);
    const c1Closed = new Promise<{ code: number; reason: string }>((res) => c1.addEventListener("close", (e) => res({ code: e.code, reason: e.reason })));
    const wsOpen1 = await peer.waitFrame((f) => f.type === TunnelFrameType.WS_OPEN);
    expect(decodeJsonPayload<{ protocols?: string[] }>(wsOpen1.payload)?.protocols).toEqual(["anet.v1", "json"]);
    const wsClose1 = await peer.waitFrame((f) => f.type === TunnelFrameType.WS_CLOSE && f.streamId === wsOpen1.streamId);
    expect(decodeJsonPayload<{ reason?: string }>(wsClose1.payload)?.reason).toBe("ws_open_timeout");
    const c1CloseEv = await c1Closed;
    expect(c1CloseEv.code).toBe(1011);

    // 2. Pre-ACK queue overflow (>2 messages before WS_OPEN_ACK -> explicitly closes 1008 ws_queue_overflow)
    const c2 = new WebSocket(wsUrl, { headers: { Host: "wshard01.h.anet.sh" } } as any);
    const c2Closed = new Promise<{ code: number; reason: string }>((res) => c2.addEventListener("close", (e) => res({ code: e.code, reason: e.reason })));
    await new Promise<void>((res) => c2.addEventListener("open", () => res()));
    await peer.waitFrame((f) => f.type === TunnelFrameType.WS_OPEN);
    c2.send("msg-1");
    c2.send("msg-2");
    c2.send("msg-3-overflow");
    const c2Ev = await c2Closed;
    expect(c2Ev.code).toBe(1008);
    expect(c2Ev.reason).toBe("ws_queue_overflow");

    // 3. pumpReqBody cancels body reader cleanly on payload_too_large
    let cancelled = false;
    const sent: Uint8Array[] = [];
    const mux = new TunnelStreamMux({ tunnelId: "tun_cancel", slug: "cancel01", connEpoch: 1, ws: { send: (d) => sent.push(d as Uint8Array), close: () => {} } });
    const hugeBody = new ReadableStream<Uint8Array>({
      pull(ctrl) { ctrl.enqueue(new Uint8Array(64)); },
      cancel() { cancelled = true; },
    });
    const p = mux.openHttpStream({ method: "POST", path: "/upload", headers: {}, body: hugeBody, maxBodyBytes: 32 });
    await expect(p).rejects.toThrow("payload_too_large");
    await Bun.sleep(10);
    expect(cancelled).toBe(true);
    mux.destroy("done", false);
    peer.close();
  });

  test("default startRelayServer rejects Free fixed slug, blocks X-Forwarded-For rate-limit spoofing, wires runtime lifecycle & persists across restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-srv-persist-"));
    tempDirs.push(dir);
    const registryPath = join(dir, "slug-registry.json");

    const relay1 = startRelayServer({
      port: 0, hostname: "127.0.0.1", signingSecret: SECRET, registryPath, sweepIntervalMs: 60,
      tierLimitsOverride: { free: { maxRequestsPerMinPerIp: 2 } },
    });
    handles.push(relay1);

    // 1. Default strict gate: Free peer requesting non-ephemeral fixed slug "my-studio" is REJECTED
    const freeFixed = await connectPeer(relay1.url, { tunnelId: "tun_free_fix", epoch: 1, slug: "my-studio", tier: "free" });
    expect(freeFixed.ack).toEqual({ ok: false, error: "fixed_slug_requires_pro" });
    freeFixed.close();

    // 2. X-Forwarded-For spoofing cannot bypass rate limit on default server (peer IP 127.0.0.1 is not trusted proxy by default)
    const freePeer = await connectPeer(relay1.url, { tunnelId: "tun_xff_free", epoch: 1, slug: "free2222", tier: "free" });
    expect(freePeer.ack.ok).toBe(true);
    for (let i = 1; i <= 2; i++) {
      const reqP = fetch(`${relay1.url}/api/ok`, {
        headers: { Host: "free2222.h.anet.sh", "X-Forwarded-For": `198.51.100.${i}`, "X-Real-IP": `198.51.100.${i + 50}` },
      });
      const f = await freePeer.waitFrame((fr) => fr.type === TunnelFrameType.OPEN_REQ);
      freePeer.ws.send(encodeJsonFrame(f.streamId, TunnelFrameType.RES_HEAD, { status: 200, headers: {} }).slice());
      freePeer.ws.send(encodeTunnelFrame({ streamId: f.streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }).slice());
      expect((await reqP).status).toBe(200);
    }
    const spoofed3rd = await fetch(`${relay1.url}/api/ok`, {
      headers: { Host: "free2222.h.anet.sh", "X-Forwarded-For": "198.51.100.99", "X-Real-IP": "198.51.100.200" },
    });
    expect(spoofed3rd.status).toBe(429);
    expect((await spoofed3rd.json() as any).error).toBe("rate_limited");
    freePeer.close();

    // 3. Pro claims "my-studio", then runtime release_slug puts it in 30d cooling and persists atomically to disk
    const pro1 = await connectPeer(relay1.url, { tunnelId: "tun_pro_life", epoch: 1, slug: "my-studio", tier: "pro" });
    expect(pro1.ack).toMatchObject({ ok: true, slug: "my-studio", slug_kind: "fixed", tier: "pro" });
    const relPeer = await connectPeer(relay1.url, { tunnelId: "tun_pro_life", epoch: 2, slug: "my-studio", tier: "pro", releaseSlug: true });
    expect(relPeer.ack.ok).toBe(true);
    expect(relPeer.ack.released_slug).toBe("my-studio");
    expect(typeof relPeer.ack.cooling_until).toBe("string");
    pro1.close();
    relPeer.close();

    // Stop relay1 and restart relay2 on the same registryPath -> cooling & ownership survive restart
    relay1.stop();
    handles.pop();

    const relay2 = startRelayServer({
      port: 0, hostname: "127.0.0.1", signingSecret: SECRET, registryPath,
      trustedProxyIps: ["127.0.0.1"],
      tierLimitsOverride: { free: { maxRequestsPerMinPerIp: 1 } },
    });
    handles.push(relay2);

    // Another Pro tunnel cannot squat "my-studio" during persisted 30d cooling
    const squatter = await connectPeer(relay2.url, { tunnelId: "tun_pro_squat", epoch: 1, slug: "my-studio", tier: "pro" });
    expect(squatter.ack.ok).toBe(false);
    expect(squatter.ack.error).toBe("slug_in_cooling_period");
    expect(typeof squatter.ack.cooling_until).toBe("string");
    squatter.close();

    // Original owner downgraded to Free cannot reclaim "my-studio" into ephemeral
    const freeReclaim = await connectPeer(relay2.url, { tunnelId: "tun_pro_life", epoch: 1, slug: "my-studio", tier: "free" });
    expect(freeReclaim.ack).toEqual({ ok: false, error: "fixed_slug_requires_pro" });
    freeReclaim.close();

    // Original owner on Pro reclaims "my-studio" -> keeps slug_kind="fixed"
    const proReclaim = await connectPeer(relay2.url, { tunnelId: "tun_pro_life", epoch: 2, slug: "my-studio", tier: "pro" });
    expect(proReclaim.ack).toMatchObject({ ok: true, slug: "my-studio", slug_kind: "fixed", tier: "pro" });

    // Pro -> Free downgrade on reconnect without requestedSlug automatically cools "my-studio" and issues a new ephemeral slug
    const downgraded = await connectPeer(relay2.url, { tunnelId: "tun_pro_life", epoch: 3, tier: "free" });
    expect(downgraded.ack.ok).toBe(true);
    expect(downgraded.ack.slug).not.toBe("my-studio");
    expect(downgraded.ack.slug_kind).toBe("ephemeral");
    expect(relay2.registry.getRecord("my-studio")?.coolingUntil).toBeGreaterThan(Date.now());

    // Runtime rotate_slug: true rotates to another fresh 8-char ephemeral slug
    const rotated = await connectPeer(relay2.url, { tunnelId: "tun_pro_life", epoch: 4, tier: "free", rotateSlug: true });
    expect(rotated.ack.ok).toBe(true);
    expect(rotated.ack.slug).not.toBe(downgraded.ack.slug);
    expect(rotated.ack.slug_kind).toBe("ephemeral");

    // Behind trusted proxy (127.0.0.1), spoofing first XFF hop still keys on rightmost untrusted hop (203.0.113.55)
    const rotSlug = String(rotated.ack.slug);
    const proxied1 = fetch(`${relay2.url}/api/a`, {
      headers: { Host: `${rotSlug}.h.anet.sh`, "X-Forwarded-For": "1.1.1.1, 203.0.113.55" },
    });
    const pf1 = await rotated.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ);
    rotated.ws.send(encodeJsonFrame(pf1.streamId, TunnelFrameType.RES_HEAD, { status: 200, headers: {} }).slice());
    rotated.ws.send(encodeTunnelFrame({ streamId: pf1.streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }).slice());
    expect((await proxied1).status).toBe(200);

    const proxied2 = await fetch(`${relay2.url}/api/a`, {
      headers: { Host: `${rotSlug}.h.anet.sh`, "X-Forwarded-For": "2.2.2.2, 203.0.113.55" },
    });
    expect(proxied2.status).toBe(429);

    proReclaim.close();
    downgraded.close();
    rotated.close();

    // Explicit dev exemption RELAY_ENFORCE_PRO_FIXED_SLUG=0 allows Free fixed slug
    const prevEnv = process.env.RELAY_ENFORCE_PRO_FIXED_SLUG;
    process.env.RELAY_ENFORCE_PRO_FIXED_SLUG = "0";
    try {
      const relayDev = startRelayServer({ port: 0, hostname: "127.0.0.1", signingSecret: SECRET });
      handles.push(relayDev);
      const devFree = await connectPeer(relayDev.url, { tunnelId: "tun_dev_free", epoch: 1, slug: "dev-studio", tier: "free" });
      expect(devFree.ack).toMatchObject({ ok: true, slug: "dev-studio", tier: "free" });
      devFree.close();
    } finally {
      if (prevEnv === undefined) delete process.env.RELAY_ENFORCE_PRO_FIXED_SLUG;
      else process.env.RELAY_ENFORCE_PRO_FIXED_SLUG = prevEnv;
    }

    // Periodic sweep timer cleans expired records automatically
    const shortReg = createRelayRegistry({ ephemeralTtlMs: 10 });
    const allocShort = shortReg.allocate({ tunnelId: "tun_sweep_1", tier: "free", now: Date.now() - 100 });
    expect(allocShort.ok).toBe(true);
    const relaySweep = startRelayServer({ port: 0, hostname: "127.0.0.1", signingSecret: SECRET, registry: shortReg, sweepIntervalMs: 50 });
    handles.push(relaySweep);
    await Bun.sleep(110);
    if (allocShort.ok) expect(shortReg.getRecord(allocShort.slug)).toBeUndefined();
  });
});
