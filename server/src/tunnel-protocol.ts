// #6928 (parent #6926 / #6925, Track 1 PR1) — Pure binary multiplexed reverse-tunnel protocol
// framing, SSE backpressure credit window, handshake validation, and anti-SSRF request sanitizer.

export const TUNNEL_PROTOCOL_VERSION = 1;
export const TUNNEL_FRAME_HEADER_BYTES = 9; // [u32BE streamId][u8 type][u32BE len]
export const TUNNEL_MAX_FRAME_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB single-frame cap
export const TUNNEL_SSE_WINDOW_BYTES = 256 * 1024; // 256 KiB per-stream SSE credit window
export const TUNNEL_MAX_STREAM_WINDOW_BYTES = 2 * 1024 * 1024;
export const TUNNEL_HEARTBEAT_INTERVAL_MS = 15_000;
export const TUNNEL_HEARTBEAT_TIMEOUT_MS = 40_000;

export const TunnelFrameType = {
  HELLO: 0x01, HELLO_ACK: 0x02, PING: 0x03, PONG: 0x04, GOAWAY: 0x05,
  OPEN_REQ: 0x10, REQ_BODY: 0x11, REQ_END: 0x12, RES_HEAD: 0x13, RES_BODY: 0x14, RES_END: 0x15, WINDOW_UPDATE: 0x16, RESET: 0x17,
  WS_OPEN: 0x20, WS_OPEN_ACK: 0x21, WS_DATA: 0x22, WS_CLOSE: 0x23,
} as const;
export type TunnelFrameTypeCode = (typeof TunnelFrameType)[keyof typeof TunnelFrameType];

const VALID_FRAME_TYPES = new Set<number>(Object.values(TunnelFrameType));
const CONTROL_FRAME_TYPES = new Set<number>([TunnelFrameType.HELLO, TunnelFrameType.HELLO_ACK, TunnelFrameType.PING, TunnelFrameType.PONG, TunnelFrameType.GOAWAY]);

export interface TunnelFrame { streamId: number; type: TunnelFrameTypeCode; payload: Uint8Array; }
export type TunnelDecodeError = "incomplete" | "unknown_type" | "payload_too_large" | "invalid_stream_id";
export type TunnelDecodeResult = { ok: true; frame: TunnelFrame; bytesConsumed: number } | { ok: false; error: TunnelDecodeError };

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder("utf-8", { fatal: true });

function validateStreamIdForType(streamId: number, type: number): boolean {
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > 0xffffffff) return false;
  return CONTROL_FRAME_TYPES.has(type) ? streamId === 0 : streamId > 0;
}

export function encodeTunnelFrame(frame: TunnelFrame, maxPayloadBytes = TUNNEL_MAX_FRAME_PAYLOAD_BYTES): Uint8Array {
  if (!VALID_FRAME_TYPES.has(frame.type)) throw new RangeError(`unknown tunnel frame type: ${frame.type}`);
  if (!validateStreamIdForType(frame.streamId, frame.type)) {
    throw new RangeError(`invalid streamId ${frame.streamId} for frame type 0x${frame.type.toString(16)}`);
  }
  const len = frame.payload.byteLength;
  if (len > maxPayloadBytes) throw new RangeError(`tunnel frame payload ${len} exceeds max ${maxPayloadBytes}`);
  const out = new Uint8Array(TUNNEL_FRAME_HEADER_BYTES + len);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, frame.streamId, false);
  view.setUint8(4, frame.type);
  view.setUint32(5, len, false);
  if (len > 0) out.set(frame.payload, TUNNEL_FRAME_HEADER_BYTES);
  return out;
}

export function decodeTunnelFrame(buf: Uint8Array, maxPayloadBytes = TUNNEL_MAX_FRAME_PAYLOAD_BYTES): TunnelDecodeResult {
  if (buf.byteLength < TUNNEL_FRAME_HEADER_BYTES) return { ok: false, error: "incomplete" };
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const streamId = view.getUint32(0, false);
  const type = view.getUint8(4);
  const len = view.getUint32(5, false);
  if (!VALID_FRAME_TYPES.has(type)) return { ok: false, error: "unknown_type" };
  if (!validateStreamIdForType(streamId, type)) return { ok: false, error: "invalid_stream_id" };
  if (len > maxPayloadBytes) return { ok: false, error: "payload_too_large" };
  const total = TUNNEL_FRAME_HEADER_BYTES + len;
  if (buf.byteLength < total) return { ok: false, error: "incomplete" };
  return {
    ok: true,
    frame: { streamId, type: type as TunnelFrameTypeCode, payload: buf.slice(TUNNEL_FRAME_HEADER_BYTES, total) },
    bytesConsumed: total,
  };
}

export function createTunnelFrameDecoder(
  maxPayloadBytes = TUNNEL_MAX_FRAME_PAYLOAD_BYTES,
  maxBufferBytes = maxPayloadBytes * 2 + TUNNEL_FRAME_HEADER_BYTES,
) {
  let pending: Uint8Array = new Uint8Array(0);
  return {
    push(chunk: Uint8Array): { ok: true; frames: TunnelFrame[] } | { ok: false; error: Exclude<TunnelDecodeError, "incomplete"> | "buffer_overflow" } {
      if (pending.byteLength + chunk.byteLength > maxBufferBytes) {
        pending = new Uint8Array(0);
        return { ok: false, error: "buffer_overflow" };
      }
      const combined = pending.byteLength === 0
        ? chunk
        : (() => {
            const next = new Uint8Array(pending.byteLength + chunk.byteLength);
            next.set(pending, 0);
            next.set(chunk, pending.byteLength);
            return next;
          })();
      const frames: TunnelFrame[] = [];
      let offset = 0;
      while (offset < combined.byteLength) {
        const res = decodeTunnelFrame(combined.subarray(offset), maxPayloadBytes);
        if (!res.ok) {
          if (res.error === "incomplete") break;
          pending = new Uint8Array(0);
          return { ok: false, error: res.error };
        }
        frames.push(res.frame);
        offset += res.bytesConsumed;
      }
      pending = offset < combined.byteLength ? combined.slice(offset) : new Uint8Array(0);
      return { ok: true, frames };
    },
    bufferedBytes: () => pending.byteLength,
    reset: () => { pending = new Uint8Array(0); },
  };
}

export function encodeWindowUpdateFrame(streamId: number, incrementBytes: number): Uint8Array {
  if (!Number.isInteger(incrementBytes) || incrementBytes <= 0 || incrementBytes > TUNNEL_MAX_STREAM_WINDOW_BYTES) {
    throw new RangeError(`invalid WINDOW_UPDATE increment: ${incrementBytes}`);
  }
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, incrementBytes, false);
  return encodeTunnelFrame({ streamId, type: TunnelFrameType.WINDOW_UPDATE, payload });
}

export function decodeWindowUpdatePayload(payload: Uint8Array): number | null {
  if (payload.byteLength !== 4) return null;
  const inc = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, false);
  return inc > 0 && inc <= TUNNEL_MAX_STREAM_WINDOW_BYTES ? inc : null;
}

export function encodeJsonFrame(streamId: number, type: TunnelFrameTypeCode, value: unknown): Uint8Array {
  return encodeTunnelFrame({ streamId, type, payload: UTF8_ENC.encode(JSON.stringify(value)) });
}

export function decodeJsonPayload<T = Record<string, unknown>>(payload: Uint8Array): T | null {
  try { return JSON.parse(UTF8_DEC.decode(payload)) as T; }
  catch { return null; }
}

export function createStreamCreditWindow(
  initialBytes = TUNNEL_SSE_WINDOW_BYTES,
  maxBytes = TUNNEL_MAX_STREAM_WINDOW_BYTES,
) {
  let credit = Math.max(0, Math.min(initialBytes, maxBytes));
  return {
    available: () => credit,
    canSend: (bytes: number) => Number.isInteger(bytes) && bytes >= 0 && bytes <= credit,
    consume(bytes: number): boolean {
      if (!Number.isInteger(bytes) || bytes < 0 || bytes > credit) return false;
      credit -= bytes;
      return true;
    },
    grant(incrementBytes: number): boolean {
      if (!Number.isInteger(incrementBytes) || incrementBytes <= 0 || credit + incrementBytes > maxBytes) return false;
      credit += incrementBytes;
      return true;
    },
  };
}

export interface TunnelHelloMetadata { v: 1; tunnel_id: string; conn_epoch: number; requested_slug?: string; }
const TUNNEL_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function parseTunnelHello(raw: unknown): { ok: true; data: TunnelHelloMetadata } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "invalid_hello" };
  const obj = raw as Record<string, unknown>;
  if (obj.v !== TUNNEL_PROTOCOL_VERSION) return { ok: false, error: "protocol_mismatch" };
  if (typeof obj.tunnel_id !== "string" || !TUNNEL_ID_RE.test(obj.tunnel_id)) return { ok: false, error: "invalid_tunnel_id" };
  if (typeof obj.conn_epoch !== "number" || !Number.isSafeInteger(obj.conn_epoch) || obj.conn_epoch < 1) return { ok: false, error: "invalid_conn_epoch" };
  const reqSlug = obj.requested_slug === undefined || obj.requested_slug === null ? undefined : typeof obj.requested_slug === "string" ? obj.requested_slug : null;
  if (reqSlug === null) return { ok: false, error: "invalid_requested_slug" };
  return { ok: true, data: { v: 1, tunnel_id: obj.tunnel_id, conn_epoch: obj.conn_epoch, ...(reqSlug ? { requested_slug: reqSlug } : {}) } };
}

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const HEADER_NAME_RE = /^[a-z0-9-]+$/;
const CTL_RE = /[\x00-\x1f\x7f]/;
const STRIPPED_REQUEST_HEADERS = new Set([
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailers", "transfer-encoding", "x-forwarded-for", "x-forwarded-host",
  "x-forwarded-proto", "x-real-ip", "x-anet-tunnel",
]);
const MAX_TUNNELED_HEADERS = 64;
const MAX_HEADER_VALUE_LEN = 8192;

const PUBLIC_HOST_RE = /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/i;

export function isBlockedTunnelPath(rawPath: string): boolean {
  const pathOnly = rawPath.split("?")[0]?.split("#")[0] ?? "";
  let decoded = pathOnly;
  try { decoded = decodeURIComponent(pathOnly); } catch { return true; }
  const segments = decoded.split("/").filter((s) => s.length > 0 && s !== ".").map((s) => s.toLowerCase());
  return segments[0] === "api" && segments[1] === "local" && segments[2] === "tunnel";
}

export interface SanitizedTunneledRequest {
  method: string;
  targetUrl: string;
  path: string;
  headers: Record<string, string>;
}

export function sanitizeTunneledRequest(input: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  localPort: number;
  publicHost: string;
  allowUpgrade?: boolean;
}): { ok: true; request: SanitizedTunneledRequest } | { ok: false; error: string } {
  const method = typeof input.method === "string" ? input.method.toUpperCase() : "";
  if (!ALLOWED_METHODS.has(method)) return { ok: false, error: "method_not_allowed" };
  if (!Number.isInteger(input.localPort) || input.localPort < 1 || input.localPort > 65535) {
    return { ok: false, error: "invalid_local_port" };
  }
  if (typeof input.publicHost !== "string" || !PUBLIC_HOST_RE.test(input.publicHost)) {
    return { ok: false, error: "invalid_public_host" };
  }
  const path = typeof input.path === "string" ? input.path : "";
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || CTL_RE.test(path) || path.length > 8192) {
    return { ok: false, error: "invalid_path" };
  }
  const pathOnly = path.split("?")[0] ?? path;
  let decodedPath: string;
  try { decodedPath = decodeURIComponent(pathOnly); } catch { return { ok: false, error: "invalid_path" }; }
  if (decodedPath.includes("\\") || CTL_RE.test(decodedPath) || decodedPath.split("/").some((seg) => seg === "..")) {
    return { ok: false, error: "path_traversal_blocked" };
  }
  if (isBlockedTunnelPath(path)) return { ok: false, error: "local_control_route_blocked" };

  const headers: Record<string, string> = {};
  const entries = Object.entries(input.headers ?? {});
  if (entries.length > MAX_TUNNELED_HEADERS) return { ok: false, error: "too_many_headers" };
  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.toLowerCase();
    if (!HEADER_NAME_RE.test(key) || typeof rawVal !== "string" || CTL_RE.test(rawVal) || rawVal.length > MAX_HEADER_VALUE_LEN) {
      return { ok: false, error: "invalid_header" };
    }
    if (STRIPPED_REQUEST_HEADERS.has(key)) continue;
    if (key === "upgrade" && !input.allowUpgrade) continue;
    headers[key] = rawVal;
  }
  headers["host"] = `127.0.0.1:${input.localPort}`;
  headers["x-forwarded-proto"] = "https";
  headers["x-forwarded-host"] = input.publicHost;
  headers["x-anet-tunnel"] = "1";
  return { ok: true, request: { method, path, targetUrl: `http://127.0.0.1:${input.localPort}${path}`, headers } };
}
