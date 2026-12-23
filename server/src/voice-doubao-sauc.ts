// #6681 — Doubao SAUC V3 streaming ASR WebSocket fallback client.
//
// When a Doubao API Key only has 2.0 streaming ASR enabled (volc.seedasr.sauc.*)
// and Flash HTTP ASR (volc.bigasr.auc_turbo) returns HTTP 403 / 45000030 / 45000010,
// Hub transparently falls back to Doubao SAUC V3 over WSS with full SSRF + DNS
// pinning checks and an in-memory SHA-256-keyed LRU resource cache (64 entries, 10m TTL).

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { EventEmitter } from "node:events";
import { connect as netConnect, type LookupFunction, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { gunzipSync, gzipSync } from "node:zlib";
import { createPinnedProbeLookup } from "./hub-provider-config.js";
import {
  assertSecureTlsEnv,
  isForbiddenIp,
  validateHubProviderProbeBaseUrl,
} from "./probe-validate.js";
import type { DistributedVoiceCredentials } from "./voice-asr.js";
import { SpeechError } from "./voice-denoise.js";

export const DOUBAO_SAUC_V3 = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";
export const DOUBAO_SAUC_RESOURCE_CANDIDATES = [
  "volc.seedasr.sauc.duration",
  "volc.seedasr.sauc.concurrent",
  "volc.bigasr.sauc.duration",
] as const;

export const DOUBAO_SAUC_CACHE_TTL_MS = 10 * 60 * 1000;
export const DOUBAO_SAUC_CACHE_MAX_ENTRIES = 64;

const WAV_HEADER_BYTES = 44;
const PCM_CHUNK_BYTES = 6400; // 200ms @ 16kHz 16-bit mono
const MAX_SAUC_FRAME_BYTES = 256 * 1024;
const MAX_SAUC_JSON_BYTES = 512 * 1024;
const MAX_WS_BUFFER_BYTES = 1024 * 1024;
const MAX_WS_HANDSHAKE_BYTES = 16 * 1024;
const WS_ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SAUC_RESOURCE_DENIED_CODES = new Set(["45000030", "45000010"]);
const SAUC_NO_SPEECH_CODES = new Set(["20000003", "45000002"]);
const DOUBAO_ALLOWED_HOST = "openspeech.bytedance.com";

export interface DoubaoSaucResult {
  text: string;
  utterances?: unknown[];
}

export interface DoubaoSaucDialInput {
  url: URL;
  headers: Record<string, string>;
  pinned?: { address: string; family: 4 | 6 };
  lookup?: LookupFunction;
  servername?: string;
  rejectUnauthorized?: boolean;
  minVersion?: "TLSv1.2";
}

export interface DoubaoSaucWebSocketLike {
  readonly readyState: number;
  send(data: Buffer): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: string, listener: (...args: any[]) => void): this;
  removeAllListeners(event?: string): this;
}

export type DoubaoSaucTransport = (input: DoubaoSaucDialInput) => DoubaoSaucWebSocketLike;

export type DoubaoSaucDnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface DoubaoSaucRunArgs {
  doubao: DistributedVoiceCredentials;
  key: string;
  wav: Buffer;
  enableEnhanced: boolean;
  signal: AbortSignal;
  transport?: DoubaoSaucTransport;
  dnsLookupFn?: DoubaoSaucDnsLookup;
}

export type DoubaoSaucRunner = (args: DoubaoSaucRunArgs) => Promise<DoubaoSaucResult>;

type CacheEntry = {
  resourceId: string;
  expiresAt: number;
};

const saucResourceCache = new Map<string, CacheEntry>();
let cacheNow: () => number = () => Date.now();
let testTransportOverride: DoubaoSaucTransport | null = null;
let testDnsLookupOverride: DoubaoSaucDnsLookup | null = null;

export function _resetDoubaoSaucCacheForTest(customNow?: () => number): void {
  saucResourceCache.clear();
  cacheNow = customNow ?? (() => Date.now());
}

export function _getDoubaoSaucCacheSizeForTest(): number {
  return saucResourceCache.size;
}

export function _setDoubaoSaucTransportForTest(
  transport: DoubaoSaucTransport | null,
  dnsLookupFn?: DoubaoSaucDnsLookup | null,
): void {
  testTransportOverride = transport;
  testDnsLookupOverride = dnsLookupFn === undefined ? null : dnsLookupFn;
}

/**
 * Validate the Doubao SAUC WebSocket endpoint fail-closed before any DNS lookup
 * or credential transmission: requires `wss:`, default port 443, no userinfo /
 * query / hash, and either `openspeech.bytedance.com` or an allowlisted Hub host.
 */
export function validateDoubaoSaucEndpoint(rawUrl?: string): URL {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return new URL(DOUBAO_SAUC_V3);
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new SpeechError("provider_unavailable", 503);
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new SpeechError("provider_unavailable", 503);
  }
  if (u.protocol !== "wss:") {
    throw new SpeechError("provider_unavailable", 503);
  }
  if (u.port && u.port !== "443") {
    throw new SpeechError("provider_unavailable", 503);
  }
  const host = u.hostname.toLowerCase();
  if (host !== DOUBAO_ALLOWED_HOST) {
    try {
      validateHubProviderProbeBaseUrl(`https://${u.host}${u.pathname}`);
    } catch {
      throw new SpeechError("provider_unavailable", 503);
    }
  }
  return u;
}

function buildCacheKey(doubao: DistributedVoiceCredentials, key: string, endpointHref: string): string {
  const configuredRes = (doubao.stream_resource_id || "").trim();
  const appId = doubao.auth_mode === "app-token" ? (doubao.app_id || "") : "";
  return createHash("sha256")
    .update(`${doubao.auth_mode}\0${appId}\0${key}\0${endpointHref}\0${configuredRes}`)
    .digest("hex");
}

function resolveCacheEndpointKey(doubao: DistributedVoiceCredentials): string {
  const trimmed = typeof doubao.stream_endpoint === "string" ? doubao.stream_endpoint.trim() : "";
  if (!trimmed) return DOUBAO_SAUC_V3;
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

export function getCachedDoubaoSaucResourceId(
  doubao: DistributedVoiceCredentials,
  key: string,
): string | undefined {
  const cacheKey = buildCacheKey(doubao, key, resolveCacheEndpointKey(doubao));
  const entry = saucResourceCache.get(cacheKey);
  if (!entry) return undefined;
  if (entry.expiresAt <= cacheNow()) {
    saucResourceCache.delete(cacheKey);
    return undefined;
  }
  // Touch LRU order
  saucResourceCache.delete(cacheKey);
  saucResourceCache.set(cacheKey, entry);
  return entry.resourceId;
}

export function setCachedDoubaoSaucResourceId(
  doubao: DistributedVoiceCredentials,
  key: string,
  resourceId: string,
): void {
  const now = cacheNow();
  const cacheKey = buildCacheKey(doubao, key, resolveCacheEndpointKey(doubao));
  saucResourceCache.delete(cacheKey);
  if (saucResourceCache.size >= DOUBAO_SAUC_CACHE_MAX_ENTRIES) {
    for (const [k, v] of saucResourceCache) {
      if (v.expiresAt <= now) saucResourceCache.delete(k);
    }
    while (saucResourceCache.size >= DOUBAO_SAUC_CACHE_MAX_ENTRIES) {
      const oldestKey = saucResourceCache.keys().next().value;
      if (oldestKey === undefined) break;
      saucResourceCache.delete(oldestKey);
    }
  }
  saucResourceCache.set(cacheKey, {
    resourceId,
    expiresAt: now + DOUBAO_SAUC_CACHE_TTL_MS,
  });
}

export function evictCachedDoubaoSaucResourceId(
  doubao: DistributedVoiceCredentials,
  key: string,
): void {
  const cacheKey = buildCacheKey(doubao, key, resolveCacheEndpointKey(doubao));
  saucResourceCache.delete(cacheKey);
}

export function resolveDoubaoSaucResourceIds(
  configuredResourceId?: string,
  cachedResourceId?: string,
): string[] {
  const out: string[] = [];
  const pushUnique = (value?: string) => {
    const v = typeof value === "string" ? value.trim() : "";
    if (v && !out.includes(v)) out.push(v);
  };
  pushUnique(cachedResourceId);
  pushUnique(configuredResourceId);
  for (const id of DOUBAO_SAUC_RESOURCE_CANDIDATES) pushUnique(id);
  return out;
}

export function encodeSaucParamFrame(enableEnhanced: boolean): Buffer {
  const body = JSON.stringify({
    user: { uid: "agent-network-app" },
    audio: { format: "pcm", rate: 16000, bits: 16, channel: 1 },
    request: {
      model_name: "bigmodel",
      enable_itn: true,
      enable_punc: true,
      ...(enableEnhanced ? { enable_ddc: true, vad_segment: true, show_utterances: true } : {}),
    },
  });
  const gzPayload = gzipSync(Buffer.from(body, "utf8"));
  const header = Buffer.allocUnsafe(12);
  header[0] = 0x11;
  header[1] = 0x11;
  header[2] = 0x11;
  header[3] = 0x00;
  header.writeInt32BE(1, 4);
  header.writeUInt32BE(gzPayload.length, 8);
  return Buffer.concat([header, gzPayload]);
}

export function encodeSaucAudioFrame(pcmChunk: Buffer, seq: number, isLast: boolean): Buffer {
  const gzChunk = gzipSync(pcmChunk);
  const header = Buffer.allocUnsafe(12);
  header[0] = 0x11;
  header[1] = isLast ? 0x23 : 0x21;
  header[2] = 0x01;
  header[3] = 0x00;
  header.writeInt32BE(isLast ? -Math.abs(seq) : Math.abs(seq), 4);
  header.writeUInt32BE(gzChunk.length, 8);
  return Buffer.concat([header, gzChunk]);
}

class SaucResourceDeniedError extends Error {
  constructor(readonly code = "45000030") {
    super("sauc_resource_denied");
  }
}

export interface ParsedSaucServerFrame {
  isFinal: boolean;
  text?: string;
  utterances?: unknown[];
}

function mapSaucCodeError(code: string): Error {
  if (SAUC_RESOURCE_DENIED_CODES.has(code)) return new SaucResourceDeniedError(code);
  if (code === "401") return new SpeechError("provider_auth", 502);
  if (code === "429" || code === "45000292") return new SpeechError("rate_limited", 429);
  if (SAUC_NO_SPEECH_CODES.has(code)) return new SpeechError("no_speech", 422);
  return new SpeechError("provider_failed", 502);
}

export function parseSaucServerFrame(frame: Buffer, secretKey: string): ParsedSaucServerFrame {
  if (frame.length < 4) throw new SpeechError("invalid_response", 502);
  const headerBytes = (frame[0] & 0x0f) * 4;
  if (headerBytes < 4 || headerBytes > frame.length) {
    throw new SpeechError("invalid_response", 502);
  }
  const mtype = (frame[1] >> 4) & 0x0f;
  const flags = frame[1] & 0x0f;
  const comp = frame[2] & 0x0f;

  if (mtype === 0x0f) {
    const errCode = frame.length >= headerBytes + 4
      ? String(frame.readUInt32BE(headerBytes))
      : "";
    throw mapSaucCodeError(errCode);
  }
  if (mtype !== 0x09) {
    throw new SpeechError("invalid_response", 502);
  }

  let off = headerBytes;
  let serverSeq: number | undefined;
  if ((flags & 0x01) !== 0) {
    if (frame.length < off + 4) throw new SpeechError("invalid_response", 502);
    serverSeq = frame.readInt32BE(off);
    off += 4;
  }
  if (frame.length < off + 4) throw new SpeechError("invalid_response", 502);
  const payloadLen = frame.readUInt32BE(off);
  off += 4;
  if (payloadLen > MAX_SAUC_FRAME_BYTES || off + payloadLen > frame.length) {
    throw new SpeechError("invalid_response", 502);
  }

  const rawPayload = frame.subarray(off, off + payloadLen);
  let payloadBuf: Buffer;
  if (payloadLen === 0) {
    payloadBuf = Buffer.alloc(0);
  } else if (comp === 1) {
    try {
      payloadBuf = gunzipSync(rawPayload, { maxOutputLength: MAX_SAUC_JSON_BYTES });
    } catch {
      throw new SpeechError("invalid_response", 502);
    }
  } else if (comp === 0) {
    if (rawPayload.length > MAX_SAUC_JSON_BYTES) {
      throw new SpeechError("invalid_response", 502);
    }
    payloadBuf = rawPayload;
  } else {
    throw new SpeechError("invalid_response", 502);
  }

  if (secretKey && payloadBuf.includes(secretKey)) {
    throw new SpeechError("invalid_response", 502);
  }

  const isFinal = (flags & 0x02) !== 0 || (serverSeq !== undefined && serverSeq < 0);
  if (payloadBuf.length === 0) {
    return { isFinal };
  }

  let parsed: Record<string, unknown>;
  try {
    const v = JSON.parse(payloadBuf.toString("utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      throw new Error("not_object");
    }
    parsed = v as Record<string, unknown>;
  } catch {
    throw new SpeechError("invalid_response", 502);
  }

  const code = parsed.code;
  if (code !== undefined && code !== 0 && code !== "0" && code !== 20000000 && code !== "20000000") {
    throw mapSaucCodeError(String(code));
  }

  const result = parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)
    ? (parsed.result as Record<string, unknown>)
    : undefined;
  return {
    isFinal,
    text: typeof result?.text === "string" ? result.text : undefined,
    utterances: Array.isArray(result?.utterances) ? result.utterances : undefined,
  };
}

function toBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map(part => (Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array))));
  }
  throw new SpeechError("invalid_response", 502);
}

function encodeMaskedWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen = 4;
  else if (len > 65535) headerLen = 10;

  const out = Buffer.allocUnsafe(headerLen + 4 + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 65535) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }

  const mask = randomBytes(4);
  mask.copy(out, headerLen);
  const bodyOffset = headerLen + 4;
  for (let i = 0; i < len; i += 1) {
    out[bodyOffset + i] = payload[i] ^ mask[i & 3];
  }
  return out;
}

function assertSafeHeaderField(value: string): string {
  if (/[\r\n\x00]/.test(value)) {
    throw new SpeechError("invalid_input", 400);
  }
  return value;
}

/**
 * Self-contained RFC 6455 WebSocket client built directly on node:tls / node:net
 * sockets so DNS pinning (direct pinned IP connect + TLS SNI `servername`),
 * TLS 1.2+ hardening, and non-101 handshake responses (403/401/429 +
 * `X-Api-Status-Code`) work identically across every Bun (1.2 / 1.3.14 / 1.4+)
 * and Node.js version without `ws` or `node:_http_client` upgrade quirks.
 */
export function createPinnedWebSocket(input: DoubaoSaucDialInput): DoubaoSaucWebSocketLike {
  const emitter = new EventEmitter();
  let readyState = 0; // 0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED
  let upgraded = false;
  let recvBuf: Buffer = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  let closedEmitted = false;
  let terminated = false;

  const isSecure = input.url.protocol === "wss:";
  const port = Number(input.url.port || (isSecure ? 443 : 80));
  const connectHost = input.pinned ? input.pinned.address : input.url.hostname;
  const servername = input.servername ?? input.url.hostname;
  const hostHeader = input.url.port ? `${input.url.hostname}:${input.url.port}` : input.url.hostname;
  const requestPath = `${input.url.pathname || "/"}${input.url.search || ""}`;
  if (/[\r\n\s\x00]/.test(requestPath)) {
    throw new SpeechError("provider_unavailable", 503);
  }

  const wsKey = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1").update(wsKey + WS_ACCEPT_GUID).digest("base64");

  const headerLines: string[] = [
    `GET ${requestPath} HTTP/1.1`,
    `Host: ${assertSafeHeaderField(hostHeader)}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${wsKey}`,
    "Sec-WebSocket-Version: 13",
  ];
  for (const [k, v] of Object.entries(input.headers)) {
    const lower = k.toLowerCase();
    if (lower === "host" || lower === "upgrade" || lower === "connection" ||
        lower === "sec-websocket-key" || lower === "sec-websocket-version") {
      continue;
    }
    headerLines.push(`${assertSafeHeaderField(k)}: ${assertSafeHeaderField(v)}`);
  }
  const handshakeBytes = Buffer.from(`${headerLines.join("\r\n")}\r\n\r\n`, "utf8");

  const socket: Socket = isSecure
    ? tlsConnect({
        host: connectHost,
        port,
        ...(input.pinned ? { family: input.pinned.family } : { lookup: input.lookup }),
        servername,
        rejectUnauthorized: input.rejectUnauthorized ?? true,
        minVersion: input.minVersion ?? "TLSv1.2",
      })
    : netConnect({
        host: connectHost,
        port,
        ...(input.pinned ? { family: input.pinned.family } : { lookup: input.lookup }),
      });

  const emitCloseOnce = () => {
    readyState = 3;
    if (!closedEmitted) {
      closedEmitted = true;
      emitter.emit("close");
    }
  };

  const failSocket = (err: Error) => {
    readyState = 3;
    try { socket.destroy(); } catch {}
    emitter.emit("error", err);
  };

  const processFrames = () => {
    while (recvBuf.length >= 2 && !terminated) {
      const b0 = recvBuf[0];
      const b1 = recvBuf[1];
      if ((b0 & 0x70) !== 0) {
        failSocket(new Error("ws_rsv_unsupported"));
        return;
      }
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let off = 2;

      if (payloadLen === 126) {
        if (recvBuf.length < 4) return;
        payloadLen = recvBuf.readUInt16BE(2);
        off = 4;
      } else if (payloadLen === 127) {
        if (recvBuf.length < 10) return;
        const bigLen = recvBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_SAUC_FRAME_BYTES)) {
          failSocket(new Error("ws_frame_too_large"));
          return;
        }
        payloadLen = Number(bigLen);
        off = 10;
      }
      if (payloadLen > MAX_SAUC_FRAME_BYTES) {
        failSocket(new Error("ws_frame_too_large"));
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (recvBuf.length < off + maskLen + payloadLen) return;

      let payload: Buffer;
      if (masked) {
        const mask = recvBuf.subarray(off, off + 4);
        const body = recvBuf.subarray(off + 4, off + 4 + payloadLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) payload[i] = body[i] ^ mask[i & 3];
      } else {
        payload = Buffer.from(recvBuf.subarray(off, off + payloadLen));
      }
      recvBuf = recvBuf.subarray(off + maskLen + payloadLen);

      if (opcode === 0x08) {
        if (readyState === 1 && !socket.destroyed) {
          readyState = 2;
          try {
            socket.write(encodeMaskedWsFrame(0x08, Buffer.alloc(0)));
            socket.end();
          } catch {}
        }
        emitCloseOnce();
        return;
      }
      if (opcode === 0x09) {
        if (readyState === 1 && !socket.destroyed && payload.length <= 125) {
          try { socket.write(encodeMaskedWsFrame(0x0a, payload)); } catch {}
        }
        continue;
      }
      if (opcode === 0x0a) continue;

      if (opcode === 0x00 || opcode === 0x01 || opcode === 0x02) {
        if (opcode !== 0x00) {
          fragments = [];
          fragmentBytes = 0;
        }
        fragmentBytes += payload.length;
        if (fragmentBytes > MAX_SAUC_FRAME_BYTES) {
          failSocket(new Error("ws_message_too_large"));
          return;
        }
        fragments.push(payload);
        if (fin) {
          const msg = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
          fragments = [];
          fragmentBytes = 0;
          emitter.emit("message", msg);
        }
      }
    }
  };

  const handleHandshakeBuffer = () => {
    const endIdx = recvBuf.indexOf("\r\n\r\n");
    if (endIdx < 0) {
      if (recvBuf.length > MAX_WS_HANDSHAKE_BYTES) {
        failSocket(new Error("ws_handshake_too_large"));
      }
      return;
    }
    const headerText = recvBuf.subarray(0, endIdx).toString("latin1");
    const trailing = recvBuf.subarray(endIdx + 4);
    const lines = headerText.split("\r\n");
    const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/i.exec(lines[0] ?? "");
    if (!statusMatch) {
      failSocket(new Error("ws_invalid_http_status"));
      return;
    }
    const statusCode = Number(statusMatch[1]);
    const respHeaders: Record<string, string> = {};
    for (let i = 1; i < lines.length; i += 1) {
      const colon = lines[i].indexOf(":");
      if (colon > 0) {
        const name = lines[i].slice(0, colon).trim().toLowerCase();
        const val = lines[i].slice(colon + 1).trim();
        respHeaders[name] = val;
      }
    }

    if (statusCode !== 101) {
      terminated = true;
      readyState = 3;
      try { socket.destroy(); } catch {}
      emitter.emit("unexpected-response", null, { statusCode, headers: respHeaders });
      return;
    }

    const accept = (respHeaders["sec-websocket-accept"] ?? "").trim();
    const upgradeHdr = (respHeaders["upgrade"] ?? "").toLowerCase();
    if (accept !== expectedAccept || upgradeHdr !== "websocket") {
      failSocket(new Error("ws_invalid_accept"));
      return;
    }

    upgraded = true;
    readyState = 1;
    recvBuf = trailing.length > 0 ? Buffer.from(trailing) : Buffer.alloc(0);
    emitter.emit("open");
    if (recvBuf.length > 0 && !terminated) {
      processFrames();
    }
  };

  socket.on(isSecure ? "secureConnect" : "connect", () => {
    if (terminated) {
      try { socket.destroy(); } catch {}
      return;
    }
    try {
      socket.write(handshakeBytes);
    } catch (err) {
      failSocket(err instanceof Error ? err : new Error("ws_handshake_write_failed"));
    }
  });

  socket.on("data", (chunk: Buffer) => {
    if (terminated) return;
    if (recvBuf.length + chunk.length > MAX_WS_BUFFER_BYTES) {
      failSocket(new Error("ws_buffer_overflow"));
      return;
    }
    recvBuf = recvBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([recvBuf, chunk]);
    if (!upgraded) {
      handleHandshakeBuffer();
    } else {
      processFrames();
    }
  });

  socket.on("error", (err) => {
    if (!terminated) failSocket(err);
  });

  socket.on("close", () => {
    if (!terminated) emitCloseOnce();
  });

  const client: DoubaoSaucWebSocketLike = {
    get readyState() {
      return readyState;
    },
    send(data: Buffer) {
      if (terminated || readyState !== 1 || socket.destroyed) {
        throw new Error("ws_not_open");
      }
      socket.write(encodeMaskedWsFrame(0x02, data));
    },
    close(code = 1000) {
      if (terminated || readyState >= 2) return;
      readyState = 2;
      if (upgraded && !socket.destroyed) {
        const body = Buffer.allocUnsafe(2);
        body.writeUInt16BE(code, 0);
        try {
          socket.write(encodeMaskedWsFrame(0x08, body));
          socket.end();
        } catch {}
      } else {
        try { socket.destroy(); } catch {}
      }
    },
    terminate() {
      terminated = true;
      readyState = 3;
      try { socket.destroy(); } catch {}
    },
    on(event: string, listener: (...args: any[]) => void) {
      emitter.on(event, listener);
      return client;
    },
    removeAllListeners(event?: string) {
      emitter.removeAllListeners(event);
      return client;
    },
  };

  return client;
}

function defaultSaucTransport(input: DoubaoSaucDialInput): DoubaoSaucWebSocketLike {
  return createPinnedWebSocket(input);
}

function runSingleSaucResource(
  dialInput: DoubaoSaucDialInput,
  transport: DoubaoSaucTransport,
  wav: Buffer,
  secretKey: string,
  enableEnhanced: boolean,
  signal: AbortSignal,
  onHandshakeVerified: () => void,
): Promise<DoubaoSaucResult> {
  return new Promise<DoubaoSaucResult>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new SpeechError("unavailable", 502));
      return;
    }

    let settled = false;
    let audioSent = false;
    let handshakeVerified = false;
    let latestText = "";
    let latestUtterances: unknown[] | undefined;
    let ws: DoubaoSaucWebSocketLike;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      try {
        ws?.removeAllListeners();
        ws?.on("error", () => {});
      } catch {}
    };

    const finishResolve = (res: DoubaoSaucResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { ws.close(1000, "done"); } catch {}
      resolve(res);
    };

    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { ws?.terminate(); } catch {}
      reject(err);
    };

    const onAbort = () => {
      finishReject(signal.reason ?? new SpeechError("unavailable", 502));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      ws = transport(dialInput);
    } catch (err) {
      finishReject(err instanceof SpeechError ? err : new SpeechError("provider_unavailable", 502));
      return;
    }

    const sendAllAudioChunks = () => {
      const pcm = wav.subarray(WAV_HEADER_BYTES);
      const totalChunks = Math.max(1, Math.ceil(pcm.length / PCM_CHUNK_BYTES));
      let seq = 2;
      for (let i = 0; i < totalChunks; i += 1) {
        if (settled || signal.aborted) return;
        const start = i * PCM_CHUNK_BYTES;
        const end = Math.min(pcm.length, start + PCM_CHUNK_BYTES);
        const chunk = pcm.subarray(start, end);
        const isLast = i === totalChunks - 1;
        ws.send(encodeSaucAudioFrame(chunk, seq, isLast));
        seq += 1;
      }
    };

    ws.on("unexpected-response", (_req: unknown, res: { statusCode?: number; headers?: Record<string, unknown>; resume?: () => void; destroy?: () => void }) => {
      const status = res?.statusCode ?? 0;
      const apiStatus = String(res?.headers?.["x-api-status-code"] ?? "");
      try { res?.resume?.(); } catch {}
      try { res?.destroy?.(); } catch {}
      if (status === 401) {
        finishReject(new SpeechError("provider_auth", 502));
        return;
      }
      if (status === 429) {
        finishReject(new SpeechError("rate_limited", 429));
        return;
      }
      if (status === 403 || SAUC_RESOURCE_DENIED_CODES.has(apiStatus)) {
        finishReject(new SaucResourceDeniedError(apiStatus || "403"));
        return;
      }
      finishReject(new SpeechError("provider_failed", 502));
    });

    ws.on("open", () => {
      if (settled || signal.aborted) return;
      try {
        ws.send(encodeSaucParamFrame(enableEnhanced));
      } catch {
        finishReject(new SpeechError("provider_failed", 502));
      }
    });

    ws.on("message", (rawData: unknown) => {
      if (settled || signal.aborted) return;
      let parsed: ParsedSaucServerFrame;
      try {
        parsed = parseSaucServerFrame(toBuffer(rawData), secretKey);
      } catch (err) {
        finishReject(err);
        return;
      }

      if (!handshakeVerified) {
        handshakeVerified = true;
        onHandshakeVerified();
      }
      if (parsed.text !== undefined) latestText = parsed.text;
      if (parsed.utterances !== undefined) latestUtterances = parsed.utterances;

      if (parsed.isFinal) {
        finishResolve({ text: latestText, utterances: latestUtterances });
        return;
      }

      if (!audioSent) {
        audioSent = true;
        try {
          sendAllAudioChunks();
        } catch {
          finishReject(new SpeechError("provider_failed", 502));
        }
      }
    });

    ws.on("error", () => {
      finishReject(new SpeechError("provider_unavailable", 502));
    });

    ws.on("close", () => {
      if (!settled) {
        finishReject(new SpeechError("provider_failed", 502));
      }
    });
  });
}

export async function runDoubaoSaucAsr(args: DoubaoSaucRunArgs): Promise<DoubaoSaucResult> {
  const { doubao, key, wav, enableEnhanced, signal } = args;
  assertSecureTlsEnv();
  const endpoint = validateDoubaoSaucEndpoint(doubao.stream_endpoint);
  signal.throwIfAborted();

  const customTransport = args.transport ?? testTransportOverride;
  const lookupImpl = args.dnsLookupFn ?? testDnsLookupOverride ?? (dnsLookup as DoubaoSaucDnsLookup);
  const usingDefaultTransport = !customTransport;

  let pinned: { address: string; family: 4 | 6 } | undefined;
  let pinnedLookup: LookupFunction | undefined;
  if (usingDefaultTransport || args.dnsLookupFn || testDnsLookupOverride) {
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await lookupImpl(endpoint.hostname, { all: true });
    } catch {
      throw new SpeechError("provider_unavailable", 503);
    }
    if (!addresses.length || addresses.some(x => isForbiddenIp(x.address))) {
      throw new SpeechError("provider_unavailable", 503);
    }
    const addr = addresses.find(x => x.family === 4) ?? addresses[0];
    if (addr.family !== 4 && addr.family !== 6) {
      throw new SpeechError("provider_unavailable", 503);
    }
    pinned = { address: addr.address, family: addr.family as 4 | 6 };
    pinnedLookup = createPinnedProbeLookup(endpoint.hostname, pinned);
    signal.throwIfAborted();
  }

  const cachedId = getCachedDoubaoSaucResourceId(doubao, key);
  const candidates = resolveDoubaoSaucResourceIds(doubao.stream_resource_id, cachedId);
  const transport = customTransport ?? defaultSaucTransport;

  for (let i = 0; i < candidates.length; i += 1) {
    signal.throwIfAborted();
    const resourceId = candidates[i];
    const headers: Record<string, string> = {
      "X-Api-Resource-Id": resourceId,
      "X-Api-Connect-Id": randomUUID(),
    };
    if (doubao.auth_mode === "app-token") {
      headers["X-Api-App-Key"] = doubao.app_id;
      headers["X-Api-Access-Key"] = key;
    } else {
      headers["X-Api-Key"] = key;
    }

    try {
      const result = await runSingleSaucResource(
        {
          url: endpoint,
          headers,
          pinned,
          lookup: pinnedLookup,
          servername: endpoint.hostname,
          rejectUnauthorized: true,
          minVersion: "TLSv1.2",
        },
        transport,
        wav,
        key,
        enableEnhanced,
        signal,
        () => {
          setCachedDoubaoSaucResourceId(doubao, key, resourceId);
        },
      );
      return result;
    } catch (err) {
      if (err instanceof SaucResourceDeniedError) {
        if (cachedId && resourceId === cachedId) {
          evictCachedDoubaoSaucResourceId(doubao, key);
        }
        continue;
      }
      if (err instanceof SpeechError && err.message === "provider_auth" && cachedId && resourceId === cachedId) {
        evictCachedDoubaoSaucResourceId(doubao, key);
      }
      throw err;
    }
  }

  evictCachedDoubaoSaucResourceId(doubao, key);
  throw new SpeechError("provider_auth", 502);
}
