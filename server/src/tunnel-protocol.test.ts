import { describe, expect, test } from "bun:test";
import {
  TUNNEL_FRAME_HEADER_BYTES,
  TUNNEL_MAX_STREAM_WINDOW_BYTES,
  TUNNEL_SSE_WINDOW_BYTES,
  TunnelFrameType,
  createStreamCreditWindow,
  createTunnelFrameDecoder,
  decodeJsonPayload,
  decodeTunnelFrame,
  decodeWindowUpdatePayload,
  encodeJsonFrame,
  encodeTunnelFrame,
  encodeWindowUpdateFrame,
  isBlockedTunnelPath,
  parseTunnelHello,
  sanitizeTunneledRequest,
} from "./tunnel-protocol.js";
import {
  CROCKFORD_BASE32_LOWER,
  EPHEMERAL_SLUG_LENGTH,
  RESERVED_TUNNEL_SLUGS,
  buildTunnelQrUri,
  generateEphemeralSlug,
  isReservedTunnelSlug,
  parseTunnelQrUri,
  validateTunnelSlug,
} from "./tunnel-slug.js";

describe("tunnel-protocol binary framing", () => {
  test("round-trips control, HTTP/SSE, and WebSocket frames", () => {
    const helloBytes = encodeJsonFrame(0, TunnelFrameType.HELLO, { v: 1, tunnel_id: "tun_12345678", conn_epoch: 3 });
    const decodedHello = decodeTunnelFrame(helloBytes);
    expect(decodedHello.ok).toBe(true);
    if (decodedHello.ok) {
      expect(decodedHello.frame.streamId).toBe(0);
      expect(decodedHello.frame.type).toBe(TunnelFrameType.HELLO);
      expect(decodedHello.bytesConsumed).toBe(helloBytes.byteLength);
      const parsed = parseTunnelHello(decodeJsonPayload(decodedHello.frame.payload));
      expect(parsed).toEqual({ ok: true, data: { v: 1, tunnel_id: "tun_12345678", conn_epoch: 3 } });
    }

    const sseChunk = new TextEncoder().encode("data: {\"type\":\"new_task\"}\n\n");
    const resBody = encodeTunnelFrame({ streamId: 42, type: TunnelFrameType.RES_BODY, payload: sseChunk });
    const decodedBody = decodeTunnelFrame(resBody);
    expect(decodedBody.ok).toBe(true);
    if (decodedBody.ok) {
      expect(decodedBody.frame.streamId).toBe(42);
      expect(decodedBody.frame.type).toBe(TunnelFrameType.RES_BODY);
      expect(new TextDecoder().decode(decodedBody.frame.payload)).toBe("data: {\"type\":\"new_task\"}\n\n");
    }

    const wsFrame = encodeTunnelFrame({ streamId: 9, type: TunnelFrameType.WS_DATA, payload: new Uint8Array([0x01, 0x68, 0x69]) });
    const decodedWs = decodeTunnelFrame(wsFrame);
    expect(decodedWs.ok).toBe(true);
    if (decodedWs.ok) {
      expect(decodedWs.frame.type).toBe(TunnelFrameType.WS_DATA);
      expect(Array.from(decodedWs.frame.payload)).toEqual([0x01, 0x68, 0x69]);
    }

    const ping = encodeTunnelFrame({ streamId: 0, type: TunnelFrameType.PING, payload: new Uint8Array(0) });
    const pong = encodeTunnelFrame({ streamId: 0, type: TunnelFrameType.PONG, payload: new Uint8Array(0) });
    expect(decodeTunnelFrame(ping).ok).toBe(true);
    expect(decodeTunnelFrame(pong).ok).toBe(true);
  });

  test("handles arbitrary chunk splitting, concatenated frames, and rejects malformed/oversized frames", () => {
    const f1 = encodeJsonFrame(1, TunnelFrameType.OPEN_REQ, { method: "GET", path: "/api/status" });
    const f2 = encodeTunnelFrame({ streamId: 1, type: TunnelFrameType.REQ_END, payload: new Uint8Array(0) });
    const f3 = encodeWindowUpdateFrame(1, 65536);
    const wire = new Uint8Array(f1.byteLength + f2.byteLength + f3.byteLength);
    wire.set(f1, 0);
    wire.set(f2, f1.byteLength);
    wire.set(f3, f1.byteLength + f2.byteLength);

    // Drip 3 bytes at a time to exercise half-header & half-payload buffering
    const decoder = createTunnelFrameDecoder(1024);
    const collected = [];
    for (let i = 0; i < wire.byteLength; i += 3) {
      const res = decoder.push(wire.subarray(i, Math.min(i + 3, wire.byteLength)));
      expect(res.ok).toBe(true);
      if (res.ok) collected.push(...res.frames);
    }
    expect(decoder.bufferedBytes()).toBe(0);
    expect(collected).toHaveLength(3);
    expect(collected[0]!.type).toBe(TunnelFrameType.OPEN_REQ);
    expect(collected[1]!.type).toBe(TunnelFrameType.REQ_END);
    expect(decodeWindowUpdatePayload(collected[2]!.payload)).toBe(65536);

    // Reject unknown frame type
    const badType = new Uint8Array(TUNNEL_FRAME_HEADER_BYTES);
    new DataView(badType.buffer).setUint8(4, 0xff);
    expect(decodeTunnelFrame(badType)).toEqual({ ok: false, error: "unknown_type" });

    // Reject oversized length header without allocating
    const huge = new Uint8Array(TUNNEL_FRAME_HEADER_BYTES);
    const hv = new DataView(huge.buffer);
    hv.setUint32(0, 1, false);
    hv.setUint8(4, TunnelFrameType.RES_BODY);
    hv.setUint32(5, 10_000_000, false);
    expect(decodeTunnelFrame(huge, 1024)).toEqual({ ok: false, error: "payload_too_large" });

    // Reject streamId mismatch (control on streamId>0, stream on streamId=0)
    const badCtrl = new Uint8Array(TUNNEL_FRAME_HEADER_BYTES);
    const cv = new DataView(badCtrl.buffer);
    cv.setUint32(0, 5, false);
    cv.setUint8(4, TunnelFrameType.PING);
    expect(decodeTunnelFrame(badCtrl)).toEqual({ ok: false, error: "invalid_stream_id" });

    const badStream = new Uint8Array(TUNNEL_FRAME_HEADER_BYTES);
    new DataView(badStream.buffer).setUint8(4, TunnelFrameType.OPEN_REQ);
    expect(decodeTunnelFrame(badStream)).toEqual({ ok: false, error: "invalid_stream_id" });

    // Buffer overflow defense
    const tinyDecoder = createTunnelFrameDecoder(64, 32);
    expect(tinyDecoder.push(new Uint8Array(40))).toEqual({ ok: false, error: "buffer_overflow" });
  });

  test("enforces 256 KiB SSE credit window backpressure and handshake conn_epoch validation", () => {
    const win = createStreamCreditWindow();
    expect(win.available()).toBe(TUNNEL_SSE_WINDOW_BYTES);
    expect(win.consume(200 * 1024)).toBe(true);
    expect(win.available()).toBe(56 * 1024);
    expect(win.canSend(64 * 1024)).toBe(false);
    expect(win.consume(64 * 1024)).toBe(false);
    expect(win.grant(128 * 1024)).toBe(true);
    expect(win.consume(64 * 1024)).toBe(true);
    expect(win.grant(0)).toBe(false);
    expect(win.grant(TUNNEL_MAX_STREAM_WINDOW_BYTES)).toBe(false);

    expect(parseTunnelHello({ v: 2, tunnel_id: "tun_12345678", conn_epoch: 1 })).toEqual({ ok: false, error: "protocol_mismatch" });
    expect(parseTunnelHello({ v: 1, tunnel_id: "short", conn_epoch: 1 })).toEqual({ ok: false, error: "invalid_tunnel_id" });
    expect(parseTunnelHello({ v: 1, tunnel_id: "tun_12345678", conn_epoch: 0 })).toEqual({ ok: false, error: "invalid_conn_epoch" });
  });

  test("anti-SSRF request sanitizer locks target to loopback, strips spoof headers, and hard-blocks /api/local/tunnel/*", () => {
    const ok = sanitizeTunneledRequest({
      method: "post",
      path: "/api/auth/pair/redeem?foo=bar",
      localPort: 9200,
      publicHost: "k7m2p9q4.h.anet.sh",
      headers: {
        Host: "evil.internal",
        "X-Forwarded-For": "127.0.0.1",
        "X-ANet-Tunnel": "0",
        Authorization: "Bearer utok_test",
        "Content-Type": "application/json",
        Upgrade: "websocket",
      },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.request.method).toBe("POST");
      expect(ok.request.targetUrl).toBe("http://127.0.0.1:9200/api/auth/pair/redeem?foo=bar");
      expect(ok.request.headers.host).toBe("127.0.0.1:9200");
      expect(ok.request.headers["x-forwarded-host"]).toBe("k7m2p9q4.h.anet.sh");
      expect(ok.request.headers["x-forwarded-proto"]).toBe("https");
      expect(ok.request.headers["x-anet-tunnel"]).toBe("1");
      expect(ok.request.headers["x-forwarded-for"]).toBeUndefined();
      expect(ok.request.headers.upgrade).toBeUndefined();
      expect(ok.request.headers.authorization).toBe("Bearer utok_test");
    }

    // Block all variants of /api/local/tunnel/*
    for (const blocked of [
      "/api/local/tunnel/status",
      "/api/local/tunnel/pair-code",
      "/API/LOCAL/TUNNEL/enable",
      "//api/local/tunnel/status",
      "/./api/local/tunnel/status",
      "/api/%6cocal/tunnel/status",
    ]) {
      expect(isBlockedTunnelPath(blocked)).toBe(true);
      const res = sanitizeTunneledRequest({ method: "GET", path: blocked, localPort: 9200, publicHost: "k7m2p9q4.h.anet.sh" });
      expect(res.ok).toBe(false);
    }

    // Block absolute URIs, protocol-relative URLs, path traversal, CRLF, and bad methods
    for (const badPath of [
      "http://169.254.169.254/latest/meta-data/",
      "//evil.com/api/tasks",
      "/api/../local/tunnel/status",
      "/api/%2e%2e/local/tunnel/status",
      "/api/status\r\nX-Injected: 1",
      "/api\\status",
    ]) {
      expect(sanitizeTunneledRequest({ method: "GET", path: badPath, localPort: 9200, publicHost: "k7m2p9q4.h.anet.sh" }).ok).toBe(false);
    }
    expect(sanitizeTunneledRequest({ method: "TRACE", path: "/health", localPort: 9200, publicHost: "k7m2p9q4.h.anet.sh" }).ok).toBe(false);
    expect(sanitizeTunneledRequest({ method: "GET", path: "/health", localPort: 9200, publicHost: "bad\r\nhost" }).ok).toBe(false);
  });
});

describe("tunnel-slug allocation, reserved words, and canonical qr_uri", () => {
  test("generates 8-char Crockford Base32 ephemeral slugs and validates fixed/ephemeral rules", () => {
    const slug = generateEphemeralSlug();
    expect(slug).toHaveLength(EPHEMERAL_SLUG_LENGTH);
    for (const ch of slug) expect(CROCKFORD_BASE32_LOWER).toContain(ch);
    expect(validateTunnelSlug(slug, "ephemeral")).toEqual({ ok: true, slug });

    // Deterministic entropy
    const det = generateEphemeralSlug(new Uint8Array([0, 1, 10, 15, 20, 25, 30, 31]));
    expect(det).toBe("01afmsyz");

    // Pro fixed slug validation (4-30 chars, no leading/trailing '-', no '--', no reserved words)
    expect(validateTunnelSlug("alice-home-01", "fixed")).toEqual({ ok: true, slug: "alice-home-01" });
    expect(validateTunnelSlug("abc", "fixed")).toEqual({ ok: false, error: "invalid_slug" });
    expect(validateTunnelSlug("-abc1", "fixed")).toEqual({ ok: false, error: "invalid_slug" });
    expect(validateTunnelSlug("abc1-", "fixed")).toEqual({ ok: false, error: "invalid_slug" });
    expect(validateTunnelSlug("ab--cd", "fixed")).toEqual({ ok: false, error: "invalid_slug" });
    expect(validateTunnelSlug("Alice1", "fixed")).toEqual({ ok: false, error: "invalid_slug" });

    for (const reserved of ["www", "api", "cloud", "plan", "admin", "relay", "hub", "h", "login", "status"]) {
      expect(RESERVED_TUNNEL_SLUGS.has(reserved)).toBe(true);
      expect(isReservedTunnelSlug(reserved)).toBe(true);
    }
    expect(validateTunnelSlug("cloud", "fixed")).toEqual({ ok: false, error: "reserved_slug" });
    expect(validateTunnelSlug("admin", "any")).toEqual({ ok: false, error: "reserved_slug" });
    expect(validateTunnelSlug("relay", "fixed")).toEqual({ ok: false, error: "reserved_slug" });
  });

  test("builds and parses canonical fragment qr_uri (both short and direct) while rejecting unsafe URIs", () => {
    const pairCode = "pair_0123456789abcdef0123456789abcdef";
    const builtShort = buildTunnelQrUri({ slug: "k7m2p9q4", pairCode });
    expect(builtShort).toEqual({
      ok: true,
      qr_uri: `https://anet.sh/h/k7m2p9q4#pair=${pairCode}&v=1`,
      public_url: "https://k7m2p9q4.h.anet.sh",
      short_url: "https://anet.sh/h/k7m2p9q4",
    });
    if (builtShort.ok) {
      expect(parseTunnelQrUri(builtShort.qr_uri)).toEqual({
        ok: true,
        slug: "k7m2p9q4",
        pairCode,
        publicUrl: "https://k7m2p9q4.h.anet.sh",
        mode: "short",
      });
    }

    const builtDirect = buildTunnelQrUri({ slug: "alice-home", pairCode, mode: "direct" });
    expect(builtDirect.ok).toBe(true);
    if (builtDirect.ok) {
      expect(builtDirect.qr_uri).toBe(`https://alice-home.h.anet.sh#pair=${pairCode}&v=1`);
      expect(parseTunnelQrUri(builtDirect.qr_uri)).toEqual({
        ok: true,
        slug: "alice-home",
        pairCode,
        publicUrl: "https://alice-home.h.anet.sh",
        mode: "direct",
      });
    }

    // Reject query-string pair leak, http:, untrusted host, nested subdomain, reserved slug, wrong version, raw utok_
    expect(parseTunnelQrUri(`https://anet.sh/h/k7m2p9q4?pair=${pairCode}#v=1`).ok).toBe(false);
    expect(parseTunnelQrUri(`http://anet.sh/h/k7m2p9q4#pair=${pairCode}&v=1`).ok).toBe(false);
    expect(parseTunnelQrUri(`https://evil.example/h/k7m2p9q4#pair=${pairCode}&v=1`).ok).toBe(false);
    expect(parseTunnelQrUri(`https://a.b.h.anet.sh#pair=${pairCode}&v=1`).ok).toBe(false);
    expect(parseTunnelQrUri(`https://anet.sh/h/admin#pair=${pairCode}&v=1`).ok).toBe(false);
    expect(parseTunnelQrUri(`https://anet.sh/h/k7m2p9q4#pair=${pairCode}&v=2`).ok).toBe(false);
    expect(buildTunnelQrUri({ slug: "k7m2p9q4", pairCode: "utok_never_put_utok_in_qr_123456" }).ok).toBe(false);
  });
});
