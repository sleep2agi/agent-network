// #6935 (parent #6926 / #6925, Track 1 PR3) — Loopback integration tests for standalone relay/
import { afterEach, describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import {
  TUNNEL_MAX_FRAME_PAYLOAD_BYTES,
  TUNNEL_SSE_WINDOW_BYTES,
  TunnelFrameType,
  createTunnelFrameDecoder,
  decodeJsonPayload,
  decodeWindowUpdatePayload,
  encodeJsonFrame,
  encodeTunnelFrame,
  type TunnelFrame,
} from "../../server/src/tunnel-protocol.js";
import {
  RELAY_DEFRAMER_BUFFER_BYTES,
  TunnelStreamMux,
  WS_DATA_OPCODE_BINARY,
  WS_DATA_OPCODE_TEXT,
} from "./stream-mux.js";
import {
  signTunnelToken,
  startRelayServer,
  type RelayServerHandle,
} from "./relay-server.js";

const SECRET = "test-relay-hmac-signing-secret-0123456789";
const ENC = new TextEncoder();
const DEC = new TextDecoder();

interface PeerConn {
  ws: WebSocket;
  frames: TunnelFrame[];
  ack: Record<string, unknown>;
  waitFrame: (pred: (f: TunnelFrame) => boolean, timeoutMs?: number) => Promise<TunnelFrame>;
  sendFrame: (bytes: Uint8Array) => void;
  close: () => void;
}

const handles: RelayServerHandle[] = [];
const sockets: WebSocket[] = [];

afterEach(() => {
  for (const ws of sockets.splice(0)) { try { ws.close(); } catch {} }
  for (const h of handles.splice(0)) { try { h.stop(); } catch {} }
});

async function connectTunnelPeer(
  port: number,
  opts: { tunnelId: string; epoch: number; slug?: string; token?: string; autoPong?: boolean; useHeaderAuth?: boolean },
): Promise<PeerConn> {
  const token = opts.token ?? signTunnelToken({ tunnel_id: opts.tunnelId, ...(opts.slug ? { slug: opts.slug } : {}) }, SECRET);
  const wsOpts = opts.useHeaderAuth !== false ? { headers: { Authorization: `Bearer ${token}` } } : undefined;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/_tunnel/connect`, wsOpts as unknown as string[]);
  ws.binaryType = "arraybuffer";
  sockets.push(ws);

  const decoder = createTunnelFrameDecoder(TUNNEL_MAX_FRAME_PAYLOAD_BYTES, RELAY_DEFRAMER_BUFFER_BYTES);
  const frames: TunnelFrame[] = [];
  const waiters: Array<{ pred: (f: TunnelFrame) => boolean; resolve: (f: TunnelFrame) => void }> = [];

  ws.addEventListener("message", (ev) => {
    const raw = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : ENC.encode(String(ev.data));
    const res = decoder.push(raw);
    if (!res.ok) return;
    for (const f of res.frames) {
      if (opts.autoPong !== false && f.type === TunnelFrameType.PING) {
        ws.send(encodeTunnelFrame({ streamId: 0, type: TunnelFrameType.PONG, payload: new Uint8Array(0) }).slice());
      }
      frames.push(f);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.pred(f)) { const w = waiters.splice(i, 1)[0]!; w.resolve(f); }
      }
    }
  });

  const waitFrame = (pred: (f: TunnelFrame) => boolean, timeoutMs = 3000): Promise<TunnelFrame> => {
    const existing = frames.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("waitFrame timeout")), timeoutMs);
      waiters.push({ pred, resolve: (f) => { clearTimeout(t); resolve(f); } });
    });
  };

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("ws connect failed")), { once: true });
  });

  const helloBody: Record<string, unknown> = { v: 1, tunnel_id: opts.tunnelId, conn_epoch: opts.epoch };
  if (opts.slug !== undefined) helloBody.requested_slug = opts.slug;
  if (opts.useHeaderAuth === false) helloBody.token = token;
  ws.send(encodeJsonFrame(0, TunnelFrameType.HELLO, helloBody).slice());

  const ackFrame = await waitFrame((f) => f.type === TunnelFrameType.HELLO_ACK);
  const ack = decodeJsonPayload<Record<string, unknown>>(ackFrame.payload) ?? {};
  return { ws, frames, ack, waitFrame, sendFrame: (b) => ws.send(b.slice()), close: () => ws.close() };
}

function rawHttpGet(port: number, host: string, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let buf = "";
    sock.on("connect", () => sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
    sock.on("data", (d) => { buf += d.toString("utf8"); });
    sock.on("error", reject);
    sock.on("end", () => {
      const sep = buf.indexOf("\r\n\r\n");
      const head = sep >= 0 ? buf.slice(0, sep) : buf;
      const body = sep >= 0 ? buf.slice(sep + 4) : "";
      const status = Number(head.split(" ")[1] ?? 0);
      resolve({ status, body });
    });
  });
}

describe("relay/ standalone *.h.anet.sh reverse-tunnel core", () => {
  test("health endpoint, offline 503, query-token rejection, invalid/reserved requested_slug rejection", async () => {
    const relay = startRelayServer({ port: 0, hostname: "127.0.0.1", signingSecret: SECRET });
    handles.push(relay);

    // Health endpoint
    const health = await fetch(`${relay.url}/_relay/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(await health.json()).toEqual({ ok: true, active_tunnels: 0, active_streams: 0 });

    // Offline valid subdomain -> 503 tunnel_offline
    const offline = await fetch(`${relay.url}/api/status`, { headers: { Host: "k7m2p9q4.h.anet.sh" } });
    expect(offline.status).toBe(503);
    expect(await offline.json()).toEqual({ ok: false, error: "tunnel_offline" });

    // Reserved or nested subdomain -> 404 invalid_tunnel_host
    const badHost = await fetch(`${relay.url}/api/status`, { headers: { Host: "admin.h.anet.sh" } });
    expect(badHost.status).toBe(404);
    const nestedHost = await fetch(`${relay.url}/api/status`, { headers: { Host: "a.b.h.anet.sh" } });
    expect(nestedHost.status).toBe(404);

    // Query token forbidden on /_tunnel/connect
    const qTok = await fetch(`${relay.url}/_tunnel/connect?token=should-fail`);
    expect(qTok.status).toBe(400);
    expect(await qTok.json()).toEqual({ ok: false, error: "query_token_forbidden" });

    // #4668 review #95295: reject reserved & invalid requested_slug via validateTunnelSlug
    for (const [badSlug, expectedErr] of [
      ["admin", "reserved_slug"],
      ["cloud", "reserved_slug"],
      ["../evil", "invalid_slug"],
      ["ab--cd", "invalid_slug"],
      ["UPPER123", "invalid_slug"],
    ] as const) {
      const p = await connectTunnelPeer(relay.port, { tunnelId: `tun_bad_${badSlug.replace(/[^a-z0-9]/gi, "")}1234`, epoch: 1, slug: badSlug });
      expect(p.ack).toEqual({ ok: false, error: expectedErr });
    }

    // Invalid signed token rejected
    const badAuth = await connectTunnelPeer(relay.port, { tunnelId: "tun_unauth_12345", epoch: 1, slug: "k7m2p9q4", token: "bad.sig" });
    expect(badAuth.ack).toEqual({ ok: false, error: "unauthorized" });

    // Ephemeral slug allocation when requested_slug omitted
    const eph = await connectTunnelPeer(relay.port, { tunnelId: "tun_ephemeral_1", epoch: 1, useHeaderAuth: false });
    expect(eph.ack.ok).toBe(true);
    expect(typeof eph.ack.slug).toBe("string");
    expect(String(eph.ack.slug)).toHaveLength(8);
    expect(eph.ack.public_url).toBe(`https://${eph.ack.slug}.h.anet.sh`);
  });

  test("HTTP/MCP forwarding, hop-by-hop & content-length stripping, zero double URL decoding, and hard-reject /api/local/tunnel/*", async () => {
    const relay = startRelayServer({ port: 0, hostname: "127.0.0.1", signingSecret: SECRET });
    handles.push(relay);
    const peer = await connectTunnelPeer(relay.port, { tunnelId: "tun_http_0001", epoch: 1, slug: "k7m2p9q4" });
    expect(peer.ack.ok).toBe(true);

    // Hard-block /api/local/tunnel/* (including encoded & double-encoded variants) at relay ingress (403)
    const openCountBefore = peer.frames.filter((f) => f.type === TunnelFrameType.OPEN_REQ).length;
    for (const blocked of [
      "/api/local/tunnel/status",
      "/API/LOCAL/TUNNEL/enable",
      "/api/%6cocal/tunnel/pair-code",
      "/%2561pi/local/tunnel/status",
      "/./api/local/tunnel/status",
    ]) {
      const r = await rawHttpGet(relay.port, "k7m2p9q4.h.anet.sh", blocked);
      expect(r.status).toBe(403);
      expect(JSON.parse(r.body)).toEqual({ ok: false, error: "local_control_route_blocked" });
    }
    for (const travPath of ["/api/..%2fsecret", "/api/%252e%252e/secret"]) {
      const traversal = await rawHttpGet(relay.port, "k7m2p9q4.h.anet.sh", travPath);
      expect(traversal.status).toBe(400);
      expect(JSON.parse(traversal.body)).toEqual({ ok: false, error: "path_traversal_blocked" });
    }
    expect(peer.frames.filter((f) => f.type === TunnelFrameType.OPEN_REQ).length).toBe(openCountBefore);

    // MCP POST + raw percent-encoded path without double decoding + header stripping
    const encodedPath = "/mcp/items/a%252Fb?q=1%25202&raw=%2Fkeep";
    const reqPromise = fetch(`${relay.url}${encodedPath}`, {
      method: "POST",
      headers: {
        Host: "k7m2p9q4.h.anet.sh",
        "Content-Type": "application/json",
        "MCP-Session-Id": "sess-42",
        Connection: "keep-alive, X-Custom-Hop",
        "X-Custom-Hop": "must-strip",
        "X-Forwarded-For": "1.2.3.4",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    const openReq = await peer.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ);
    const openMeta = decodeJsonPayload<{ method: string; path: string; headers: Record<string, string> }>(openReq.payload)!;
    expect(openMeta.method).toBe("POST");
    // Exact raw path preserved — NO double URL decoding
    expect(openMeta.path).toBe(encodedPath);
    expect(openMeta.headers["mcp-session-id"]).toBe("sess-42");
    expect(openMeta.headers["content-length"]).toBeUndefined();
    expect(openMeta.headers["connection"]).toBeUndefined();
    expect(openMeta.headers["x-custom-hop"]).toBeUndefined();
    expect(openMeta.headers["x-forwarded-for"]).toBeUndefined();
    expect(openMeta.headers["x-anet-tunnel"]).toBe("1");
    expect(openMeta.headers["x-forwarded-proto"]).toBe("https");
    expect(openMeta.headers["x-forwarded-host"]).toBe("k7m2p9q4.h.anet.sh");

    const reqBodyFrame = await peer.waitFrame((f) => f.streamId === openReq.streamId && f.type === TunnelFrameType.REQ_BODY);
    await peer.waitFrame((f) => f.streamId === openReq.streamId && f.type === TunnelFrameType.REQ_END);
    expect(JSON.parse(DEC.decode(reqBodyFrame.payload))).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/list" });

    // Upstream sends bogus content-length + hop-by-hop headers -> relay must strip them
    const resPayload = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
    peer.sendFrame(encodeJsonFrame(openReq.streamId, TunnelFrameType.RES_HEAD, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-length": "999999",
        connection: "keep-alive, x-drop-res",
        "x-drop-res": "gone",
        "x-upstream-ok": "yes",
      },
    }));
    peer.sendFrame(encodeTunnelFrame({ streamId: openReq.streamId, type: TunnelFrameType.RES_BODY, payload: ENC.encode(resPayload) }));
    peer.sendFrame(encodeTunnelFrame({ streamId: openReq.streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }));

    const res = await reqPromise;
    expect(res.status).toBe(200);
    expect(res.headers.get("x-upstream-ok")).toBe("yes");
    expect(res.headers.get("x-drop-res")).toBeNull();
    expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  });

  test("SSE zero-buffer streaming (X-Accel-Buffering: no) and 256 KiB WINDOW_UPDATE backpressure", async () => {
    expect(TUNNEL_SSE_WINDOW_BYTES).toBe(256 * 1024);
    const windowBytes = 8192;
    const relay = startRelayServer({ port: 0, hostname: "127.0.0.1", signingSecret: SECRET, sseWindowBytes: windowBytes });
    handles.push(relay);
    const peer = await connectTunnelPeer(relay.port, { tunnelId: "tun_sse_0001", epoch: 1, slug: "sse12345" });
    expect(peer.ack.ok).toBe(true);

    // 1. Live loopback SSE zero-buffer streaming: chunk 1 & chunk 2 arrive immediately BEFORE RES_END
    const resPromise = fetch(`${relay.url}/events/stream`, { headers: { Host: "sse12345.h.anet.sh", Accept: "text/event-stream" } });
    const open = await peer.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ);
    peer.sendFrame(encodeJsonFrame(open.streamId, TunnelFrameType.RES_HEAD, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    }));
    peer.sendFrame(encodeTunnelFrame({ streamId: open.streamId, type: TunnelFrameType.RES_BODY, payload: ENC.encode("data: first\n\n") }));

    const res = await resPromise;
    expect(res.status).toBe(200);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(DEC.decode(first.value)).toBe("data: first\n\n");

    // Second SSE chunk pushed later arrives immediately before RES_END
    peer.sendFrame(encodeTunnelFrame({ streamId: open.streamId, type: TunnelFrameType.RES_BODY, payload: ENC.encode("data: second\n\n") }));
    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(DEC.decode(second.value)).toBe("data: second\n\n");

    // Large stream over loopback triggers WINDOW_UPDATE credit replenishment
    const bulk = new Uint8Array(windowBytes).fill(0x61);
    peer.sendFrame(encodeTunnelFrame({ streamId: open.streamId, type: TunnelFrameType.RES_BODY, payload: bulk }));
    let drained = 0;
    while (drained < windowBytes) {
      const r = await reader.read();
      expect(r.done).toBe(false);
      drained += r.value!.byteLength;
    }
    const winFrame = await peer.waitFrame((f) => f.streamId === open.streamId && f.type === TunnelFrameType.WINDOW_UPDATE);
    expect(decodeWindowUpdatePayload(winFrame.payload)!).toBeGreaterThan(0);

    peer.sendFrame(encodeTunnelFrame({ streamId: open.streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }));
    expect((await reader.read()).done).toBe(true);

    // 2. Deterministic byte-exact backpressure test on TunnelStreamMux:
    //    ZERO WINDOW_UPDATE while consumer is paused; exact WINDOW_UPDATE upon drain.
    const sentFrames: TunnelFrame[] = [];
    const sentDec = createTunnelFrameDecoder();
    const mux = new TunnelStreamMux({
      tunnelId: "tun_bp_0001", slug: "bp123456", connEpoch: 1, sseWindowBytes: 4096,
      ws: {
        send: (d) => {
          const r = sentDec.push(d instanceof Uint8Array ? d : ENC.encode(d));
          if (r.ok) sentFrames.push(...r.frames);
        },
        close: () => {},
      },
    });
    const headP = mux.openHttpStream({ method: "GET", path: "/events", headers: {}, body: null, maxBodyBytes: 1024 });
    const reqF = sentFrames.find((f) => f.type === TunnelFrameType.OPEN_REQ)!;
    mux.handleIncomingChunk(encodeJsonFrame(reqF.streamId, TunnelFrameType.RES_HEAD, { status: 200, headers: { "content-type": "text/event-stream" } }));
    const muxRes = await headP;
    expect(muxRes.headers.get("x-accel-buffering")).toBe("no");

    // Fill the entire 4096-byte credit window without reading -> strictly ZERO WINDOW_UPDATE sent
    mux.handleIncomingChunk(encodeTunnelFrame({ streamId: reqF.streamId, type: TunnelFrameType.RES_BODY, payload: new Uint8Array(2048).fill(1) }));
    mux.handleIncomingChunk(encodeTunnelFrame({ streamId: reqF.streamId, type: TunnelFrameType.RES_BODY, payload: new Uint8Array(2048).fill(2) }));
    expect(sentFrames.filter((f) => f.type === TunnelFrameType.WINDOW_UPDATE)).toHaveLength(0);

    // Now consumer drains -> WINDOW_UPDATE immediately replenishes the drained bytes
    const r2 = muxRes.body.getReader();
    const c1 = await r2.read();
    expect(c1.value?.byteLength).toBe(2048);
    const c2 = await r2.read();
    expect(c2.value?.byteLength).toBe(2048);
    const grantedTotal = sentFrames
      .filter((f) => f.type === TunnelFrameType.WINDOW_UPDATE)
      .reduce((acc, f) => acc + (decodeWindowUpdatePayload(f.payload) ?? 0), 0);
    expect(grantedTotal).toBe(4096);
    mux.destroy("test_done", false);
  });

  test("WebSocket bidirectional WS_OPEN / WS_DATA (text & binary) / WS_CLOSE forwarding", async () => {
    const relay = startRelayServer({ port: 0, hostname: "127.0.0.1", signingSecret: SECRET });
    handles.push(relay);
    const peer = await connectTunnelPeer(relay.port, { tunnelId: "tun_ws_0001", epoch: 1, slug: "ws123456" });
    expect(peer.ack.ok).toBe(true);

    const clientWs = new WebSocket(`ws://127.0.0.1:${relay.port}/ws/live?ch=1`, {
      headers: { Host: "ws123456.h.anet.sh" },
    } as unknown as string[]);
    clientWs.binaryType = "arraybuffer";
    sockets.push(clientWs);

    const received: Array<string | Uint8Array> = [];
    const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
      clientWs.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
    });
    clientWs.addEventListener("message", (ev) => {
      received.push(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer));
    });

    const wsOpen = await peer.waitFrame((f) => f.type === TunnelFrameType.WS_OPEN);
    const openData = decodeJsonPayload<{ path: string }>(wsOpen.payload)!;
    expect(openData.path).toBe("/ws/live?ch=1");
    peer.sendFrame(encodeJsonFrame(wsOpen.streamId, TunnelFrameType.WS_OPEN_ACK, { ok: true }));

    await new Promise<void>((r) => (clientWs.readyState === WebSocket.OPEN ? r() : clientWs.addEventListener("open", () => r(), { once: true })));
    clientWs.send("hello-from-phone");
    clientWs.send(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));

    const textIn = await peer.waitFrame((f) => f.streamId === wsOpen.streamId && f.type === TunnelFrameType.WS_DATA && f.payload[0] === WS_DATA_OPCODE_TEXT);
    expect(DEC.decode(textIn.payload.subarray(1))).toBe("hello-from-phone");

    const binIn = await peer.waitFrame((f) => f.streamId === wsOpen.streamId && f.type === TunnelFrameType.WS_DATA && f.payload[0] === WS_DATA_OPCODE_BINARY);
    expect(Array.from(binIn.payload.subarray(1))).toEqual([0xde, 0xad, 0xbe, 0xef]);

    // Echo back text + binary, then WS_CLOSE
    const textOut = new Uint8Array(1 + 5); textOut[0] = WS_DATA_OPCODE_TEXT; textOut.set(ENC.encode("world"), 1);
    const binOut = new Uint8Array([WS_DATA_OPCODE_BINARY, 1, 2, 3]);
    peer.sendFrame(encodeTunnelFrame({ streamId: wsOpen.streamId, type: TunnelFrameType.WS_DATA, payload: textOut }));
    peer.sendFrame(encodeTunnelFrame({ streamId: wsOpen.streamId, type: TunnelFrameType.WS_DATA, payload: binOut }));
    peer.sendFrame(encodeJsonFrame(wsOpen.streamId, TunnelFrameType.WS_CLOSE, { code: 1000, reason: "done" }));

    const closed = await closedPromise;
    expect(closed.code).toBe(1000);
    expect(received[0]).toBe("world");
    expect(Array.from(received[1] as Uint8Array)).toEqual([1, 2, 3]);
  });

  test("deframer handles two coalesced full 1 MiB frames without buffer_overflow (#95295)", () => {
    const errors: string[] = [];
    const mux = new TunnelStreamMux({
      tunnelId: "tun_deframer_1", slug: "df123456", connEpoch: 1,
      ws: { send: () => {}, close: () => {} },
      onProtocolError: (e) => errors.push(e),
    });
    const f1 = encodeTunnelFrame({ streamId: 1, type: TunnelFrameType.RES_BODY, payload: new Uint8Array(TUNNEL_MAX_FRAME_PAYLOAD_BYTES) });
    const f2 = encodeTunnelFrame({ streamId: 2, type: TunnelFrameType.RES_BODY, payload: new Uint8Array(TUNNEL_MAX_FRAME_PAYLOAD_BYTES) });
    const coalesced = new Uint8Array(f1.byteLength + f2.byteLength);
    coalesced.set(f1, 0);
    coalesced.set(f2, f1.byteLength);
    expect(coalesced.byteLength).toBe(2 * (TUNNEL_MAX_FRAME_PAYLOAD_BYTES + 9));
    mux.handleIncomingChunk(coalesced);
    expect(errors).toEqual([]);
    expect(mux.isClosed).toBe(false);
  });

  test("heartbeat timeout breaks dead tunnel (502 tunnel_disconnected in-flight -> 503 tunnel_offline)", async () => {
    const relay = startRelayServer({
      port: 0, hostname: "127.0.0.1", signingSecret: SECRET,
      heartbeatIntervalMs: 35, heartbeatTimeoutMs: 110,
    });
    handles.push(relay);

    // autoPong: false -> peer ignores PINGs and dies
    const peer = await connectTunnelPeer(relay.port, { tunnelId: "tun_hb_0001", epoch: 1, slug: "hb123456", autoPong: false });
    expect(peer.ack.ok).toBe(true);

    const inflight = fetch(`${relay.url}/api/slow`, { headers: { Host: "hb123456.h.anet.sh" } });
    await peer.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ);
    await peer.waitFrame((f) => f.type === TunnelFrameType.PING);

    const res = await inflight;
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: "tunnel_disconnected" });

    const after = await fetch(`${relay.url}/api/slow`, { headers: { Host: "hb123456.h.anet.sh" } });
    expect(after.status).toBe(503);
    expect(await after.json()).toEqual({ ok: false, error: "tunnel_offline" });
    expect(relay.stats()).toEqual({ active_tunnels: 0, active_streams: 0 });
  });

  test("monotonic conn_epoch atomic takeover kills old in-flight streams (zero zombies) and rejects stale epochs", async () => {
    const relay = startRelayServer({ port: 0, hostname: "127.0.0.1", signingSecret: SECRET });
    handles.push(relay);

    const peer1 = await connectTunnelPeer(relay.port, { tunnelId: "tun_epoch_01", epoch: 1, slug: "ep123456" });
    expect(peer1.ack.ok).toBe(true);

    // Stale epoch <= 1 rejected without disrupting active epoch=1
    const stale = await connectTunnelPeer(relay.port, { tunnelId: "tun_epoch_01", epoch: 1, slug: "ep123456" });
    expect(stale.ack).toEqual({ ok: false, error: "stale_conn_epoch" });

    // Start in-flight request on epoch=1 (held open)
    const oldReq = fetch(`${relay.url}/api/inflight`, { headers: { Host: "ep123456.h.anet.sh" } });
    await peer1.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ);
    expect(relay.stats()).toEqual({ active_tunnels: 1, active_streams: 1 });

    // Reconnect with epoch=2 -> atomically supersedes epoch=1
    const peer2 = await connectTunnelPeer(relay.port, { tunnelId: "tun_epoch_01", epoch: 2, slug: "ep123456" });
    expect(peer2.ack).toEqual({ ok: true, slug: "ep123456", slug_kind: "ephemeral", tier: "free", public_url: "https://ep123456.h.anet.sh", conn_epoch: 2 });

    // Old in-flight request immediately fails with 502 tunnel_disconnected; old peer receives GOAWAY
    const oldRes = await oldReq;
    expect(oldRes.status).toBe(502);
    expect(await oldRes.json()).toEqual({ ok: false, error: "tunnel_disconnected" });
    await peer1.waitFrame((f) => f.type === TunnelFrameType.GOAWAY);

    // Allow old socket close event to settle and confirm zero zombies + epoch=2 serves traffic cleanly
    await Bun.sleep(30);
    expect(relay.stats()).toEqual({ active_tunnels: 1, active_streams: 0 });

    const newReq = fetch(`${relay.url}/api/ping`, { headers: { Host: "ep123456.h.anet.sh" } });
    const open2 = await peer2.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ);
    peer2.sendFrame(encodeJsonFrame(open2.streamId, TunnelFrameType.RES_HEAD, { status: 200, headers: { "content-type": "application/json" } }));
    peer2.sendFrame(encodeTunnelFrame({ streamId: open2.streamId, type: TunnelFrameType.RES_BODY, payload: ENC.encode('{"epoch":2}') }));
    peer2.sendFrame(encodeTunnelFrame({ streamId: open2.streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }));
    const newRes = await newReq;
    expect(newRes.status).toBe(200);
    expect(await newRes.json()).toEqual({ epoch: 2 });
    expect(relay.stats()).toEqual({ active_tunnels: 1, active_streams: 0 });
  });

  test("zero plaintext logging redline: never logs request/response bodies, Auth headers, query strings, or SSE payloads", async () => {
    const capturedLogs: Array<{ event: string; meta?: Record<string, string | number | boolean> }> = [];
    const capturedConsole: string[] = [];
    const origLog = console.log, origWarn = console.warn, origErr = console.error, origInfo = console.info;
    const capture = (...args: unknown[]) => { capturedConsole.push(args.map(String).join(" ")); };
    console.log = capture; console.warn = capture; console.error = capture; console.info = capture;

    try {
      const relay = startRelayServer({
        port: 0, hostname: "127.0.0.1", signingSecret: SECRET,
        logger: (event, meta) => capturedLogs.push({ event, meta }),
      });
      handles.push(relay);
      const peer = await connectTunnelPeer(relay.port, { tunnelId: "tun_priv_0001", epoch: 1, slug: "pr123456" });
      expect(peer.ack.ok).toBe(true);

      const sentinels = [
        "utok_SUPER_SECRET_AUTH_999",
        "TOP_SECRET_REQ_BODY_888",
        "TOP_SECRET_RES_BODY_777",
        "TOP_SECRET_SSE_LINE_666",
        "TOP_SECRET_QUERY_555",
      ];

      // 1. Secret HTTP POST + JSON response
      const p1 = fetch(`${relay.url}/api/messages?q=${sentinels[4]}`, {
        method: "POST",
        headers: { Host: "pr123456.h.anet.sh", Authorization: `Bearer ${sentinels[0]}`, "Content-Type": "application/json" },
        body: JSON.stringify({ secret: sentinels[1] }),
      });
      const o1 = await peer.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ);
      peer.sendFrame(encodeJsonFrame(o1.streamId, TunnelFrameType.RES_HEAD, { status: 200, headers: { "content-type": "application/json" } }));
      peer.sendFrame(encodeTunnelFrame({ streamId: o1.streamId, type: TunnelFrameType.RES_BODY, payload: ENC.encode(JSON.stringify({ out: sentinels[2] })) }));
      peer.sendFrame(encodeTunnelFrame({ streamId: o1.streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }));
      expect((await p1).status).toBe(200);

      // 2. Secret SSE stream
      const p2 = fetch(`${relay.url}/events?q=${sentinels[4]}`, {
        headers: { Host: "pr123456.h.anet.sh", Authorization: `Bearer ${sentinels[0]}` },
      });
      const o2 = await peer.waitFrame((f) => f.type === TunnelFrameType.OPEN_REQ && f.streamId !== o1.streamId);
      peer.sendFrame(encodeJsonFrame(o2.streamId, TunnelFrameType.RES_HEAD, { status: 200, headers: { "content-type": "text/event-stream" } }));
      peer.sendFrame(encodeTunnelFrame({ streamId: o2.streamId, type: TunnelFrameType.RES_BODY, payload: ENC.encode(`data: ${sentinels[3]}\n\n`) }));
      peer.sendFrame(encodeTunnelFrame({ streamId: o2.streamId, type: TunnelFrameType.RES_END, payload: new Uint8Array(0) }));
      expect(await (await p2).text()).toContain(sentinels[3]);

      // 3. Blocked request with secret query/header
      await fetch(`${relay.url}/api/local/tunnel/status?q=${sentinels[4]}`, {
        headers: { Host: "pr123456.h.anet.sh", Authorization: `Bearer ${sentinels[0]}` },
      });

      const allLogText = JSON.stringify(capturedLogs) + "\n" + capturedConsole.join("\n");
      for (const secret of sentinels) {
        expect(allLogText).not.toContain(secret);
      }
      expect(capturedLogs.some((e) => e.event === "tunnel_connected")).toBe(true);
      expect(capturedLogs.some((e) => e.event === "request_blocked")).toBe(true);
    } finally {
      console.log = origLog; console.warn = origWarn; console.error = origErr; console.info = origInfo;
    }
  });
});
