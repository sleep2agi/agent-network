// #6681 — Doubao SAUC V3 streaming ASR WebSocket fallback client.
//
// When a Doubao API Key only has 2.0 streaming ASR enabled (volc.seedasr.sauc.*)
// and Flash HTTP ASR (volc.bigasr.auc_turbo) returns HTTP 403 / 45000030 / 45000010,
// Hub transparently falls back to Doubao SAUC V3 over WSS with full SSRF + DNS
// pinning checks and an in-memory SHA-256-keyed LRU resource cache (64 entries, 10m TTL).

import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
// Bun bundles a full `ws` implementation natively (with custom `headers`, `lookup`,
// `servername`, `rejectUnauthorized`, `minVersion`, and `unexpected-response`).
import WebSocket from "ws";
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

function defaultSaucTransport(input: DoubaoSaucDialInput): DoubaoSaucWebSocketLike {
  const ws = new WebSocket(input.url.href, {
    headers: input.headers,
    lookup: input.lookup,
    servername: input.servername ?? input.url.hostname,
    rejectUnauthorized: input.rejectUnauthorized ?? true,
    minVersion: input.minVersion ?? "TLSv1.2",
  } as any);
  return ws as unknown as DoubaoSaucWebSocketLike;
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
