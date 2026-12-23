// Only the Hub resolves credentials, addresses and model names. Clients send
// the recorded WAV or the text they explicitly chose to read aloud.
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent, request } from "node:https";
import { createPinnedProbeLookup } from "./hub-provider-config.js";
import { assertSecureTlsEnv, isForbiddenIp, rejectIfSecretLeaked, validateHubProviderProbeBaseUrl } from "./probe-validate.js";
import type { DistributedVoiceCredentials } from "./voice-asr.js";
import {
  DOUBAO_SAUC_RESOURCE_CANDIDATES, DOUBAO_SAUC_V3, getCachedDoubaoSaucResourceId, runDoubaoSaucAsr,
  _getDoubaoSaucCacheSizeForTest, _resetDoubaoSaucCacheForTest, _setDoubaoSaucTransportForTest,
  type DoubaoSaucResult, type DoubaoSaucRunner, type DoubaoSaucTransport,
} from "./voice-doubao-sauc.js";
import {
  filterPrimarySpeakerUtterances, isMarginalNoiseHallucination, parseAsrSpeechOptions, preprocessAsrWav, SpeechError,
  type AsrSpeechMeta, type AsrSpeechOptions, type PreprocessAsrResult,
} from "./voice-denoise.js";
export {
  DOUBAO_SAUC_RESOURCE_CANDIDATES, DOUBAO_SAUC_V3, SpeechError, runDoubaoSaucAsr,
  _getDoubaoSaucCacheSizeForTest, _resetDoubaoSaucCacheForTest, _setDoubaoSaucTransportForTest,
};
export type { AsrSpeechMeta, AsrSpeechOptions, DoubaoSaucResult, DoubaoSaucRunner, DoubaoSaucTransport };

export const DOUBAO_FLASH = "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash";
export const DOUBAO_TTS_V3 = "https://openspeech.bytedance.com/api/v3/tts/unidirectional";
export const DOUBAO_TTS_RESOURCE_V2 = "seed-tts-2.0";
export const DOUBAO_TTS_RESOURCE_V1 = "volc.service_type.10029";
export const DEFAULT_DOUBAO_TTS_VOICE = "zh_female_vv_uranus_bigtts";
export const FALLBACK_DOUBAO_TTS_V1_VOICE = "zh_female_cancan_mars_bigtts";
const MAX_TTS_BYTES = 6 * 1024 * 1024;
const MAX_TTS_BASE64_LEN = 8_388_608;
const DOUBAO_RESOURCE_FALLBACK_CODES = new Set(["45000000", "45000010", "45000030", "55000000"]);
export type SpeechSource = { base: string; key: string; doubao?: DistributedVoiceCredentials };
export type SpeechPost = (url: URL, headers: Record<string, string>, body: Buffer, signal: AbortSignal, limit: number) =>
  Promise<{ status: number; apiStatus?: string; type: string; data: Buffer }>;

export async function readSpeechInput(req: Request, limit: number) {
  if (!req.body || !/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? "")) throw new SpeechError("invalid_input");
  if (Number(req.headers.get("content-length")) > limit) throw new SpeechError("too_large", 413);
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if ((size += value.byteLength) > limit) {
      void reader.cancel().catch(() => {});
      throw new SpeechError("too_large", 413);
    }
    chunks.push(Buffer.from(value));
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch { /* no body or parser message in logs */ }
  throw new SpeechError("invalid_input");
}

// #6651 (parent #6649 PR2) — Bounded TLS Keep-Alive agent pool keyed by
// (origin, pinnedAddress, family) with full SSRF validation + single transparent
// retry when a pooled idle socket resets before any response headers arrive.
const MAX_UPSTREAM_KEEPALIVE_AGENTS = 16;
const upstreamKeepAliveAgents = new Map<string, Agent>();
const RETRYABLE_SOCKET_ERROR_CODES = new Set(["ECONNRESET", "EPIPE", "ERR_SOCKET_CLOSED"]);

export function getVoiceUpstreamKeepAliveAgent(origin: string, pinnedAddress: string, family: 4 | 6): Agent {
  const key = `${origin}|${pinnedAddress}|${family}`;
  const existing = upstreamKeepAliveAgents.get(key);
  if (existing) {
    upstreamKeepAliveAgents.delete(key);
    upstreamKeepAliveAgents.set(key, existing);
    return existing;
  }
  if (upstreamKeepAliveAgents.size >= MAX_UPSTREAM_KEEPALIVE_AGENTS) {
    const oldestKey = upstreamKeepAliveAgents.keys().next().value;
    if (oldestKey !== undefined) {
      const evicted = upstreamKeepAliveAgents.get(oldestKey);
      upstreamKeepAliveAgents.delete(oldestKey);
      try { evicted?.destroy(); } catch {}
    }
  }
  const agent = new Agent({
    keepAlive: true,
    maxSockets: 8,
    maxFreeSockets: 4,
    keepAliveMsecs: 15_000,
  });
  upstreamKeepAliveAgents.set(key, agent);
  return agent;
}

export function _resetVoiceUpstreamAgentsForTest(): void {
  for (const agent of upstreamKeepAliveAgents.values()) {
    try { agent.destroy(); } catch {}
  }
  upstreamKeepAliveAgents.clear();
}

export function isRetryableStaleSocketError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown };
  if (typeof rec.code === "string" && RETRYABLE_SOCKET_ERROR_CODES.has(rec.code)) return true;
  if (typeof rec.message === "string" && /socket hang up|ECONNRESET|EPIPE|aborted/i.test(rec.message)) return true;
  return false;
}

export type SpeechHttpsRequestFn = typeof request;

export async function postHttpsWithKeepAliveRetry(
  url: URL,
  pinned: { address: string; family: 4 | 6 },
  headers: Record<string, string>,
  body: Buffer,
  signal: AbortSignal,
  limit: number,
  requestFn: SpeechHttpsRequestFn = request,
): Promise<{ status: number; apiStatus?: string; type: string; data: Buffer }> {
  const pinnedLookup = createPinnedProbeLookup(url.hostname, pinned);
  const runOnce = (agent: Agent | false) =>
    new Promise<{ status: number; apiStatus?: string; type: string; data: Buffer }>((resolve, reject) => {
      let receivedResponse = false;
      const upstream = requestFn(url, {
        method: "POST", agent, signal, servername: url.hostname, rejectUnauthorized: true, minVersion: "TLSv1.2",
        lookup: pinnedLookup,
        headers: { ...headers, "Content-Length": String(body.length) },
      }, res => {
        receivedResponse = true;
        const status = res.statusCode ?? 0;
        const apiStatus = String(res.headers["x-api-status-code"] ?? "");
        const type = res.headers["content-type"] ?? "";
        if (status !== 200) {
          resolve({ status, apiStatus, type, data: Buffer.alloc(0) });
          res.destroy();
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("data", (part: Buffer) => {
          if ((size += part.length) > limit) {
            reject(new SpeechError("invalid_response", 502));
            res.destroy();
          } else chunks.push(part);
        });
        res.on("error", reject);
        res.on("aborted", () => reject(new SpeechError("unavailable", 502)));
        res.on("end", () => resolve({ status, apiStatus, type, data: Buffer.concat(chunks) }));
      });
      upstream.on("error", err => {
        try { upstream.destroy(); } catch {}
        reject({ __staleRetryWrap: true, beforeResponse: !receivedResponse, err });
      });
      upstream.end(body);
    });

  const pooledAgent = getVoiceUpstreamKeepAliveAgent(url.origin, pinned.address, pinned.family);
  try {
    return await runOnce(pooledAgent);
  } catch (wrapped: any) {
    const isWrapped = Boolean(wrapped && typeof wrapped === "object" && wrapped.__staleRetryWrap === true);
    const err = isWrapped ? wrapped.err : wrapped;
    const beforeResponse = isWrapped ? wrapped.beforeResponse === true : false;
    if (!signal.aborted && beforeResponse && isRetryableStaleSocketError(err)) {
      try {
        return await runOnce(false);
      } catch (retryWrapped: any) {
        throw (retryWrapped && typeof retryWrapped === "object" && retryWrapped.__staleRetryWrap === true)
          ? retryWrapped.err
          : retryWrapped;
      }
    }
    throw err;
  }
}

// Validate all DNS addresses before sending any credentials; reuse verified
// (origin, pinnedIp, family) TLS Keep-Alive pool with single stale-socket retry.
const send: SpeechPost = async (url, headers, body, signal, limit) => {
  assertSecureTlsEnv();
  if (url.href !== DOUBAO_FLASH && url.href !== DOUBAO_TTS_V3) validateHubProviderProbeBaseUrl(url.href);
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(x => isForbiddenIp(x.address))) throw new SpeechError("provider_unavailable", 503);
  const addr = addresses.find(x => x.family === 4) ?? addresses[0];
  if (addr.family !== 4 && addr.family !== 6) throw new SpeechError("provider_unavailable", 503);
  signal.throwIfAborted();
  return postHttpsWithKeepAliveRetry(url, { address: addr.address, family: addr.family as 4 | 6 }, headers, body, signal, limit);
};

export const GROK_BASE = "https://api.grok.com/v1";
export const isGrokVoice = (model: string) => model === "grok-voice-3.0" || model === "grok-voice-latest";

// https://docs.grok.com/developers/model-capabilities/audio/ephemeral-tokens
// The long-lived key goes only to the fixed origin registered by the admin.
// Never interpret an upstream error body as a token or relay its text.
export async function mintGrokVoice(source: SpeechSource, signal: AbortSignal, post: SpeechPost = send) {
  if (source.base !== GROK_BASE || !source.key || source.doubao) throw new SpeechError("invalid_model");
  const res = await post(new URL(GROK_BASE + "/realtime/client_secrets"),
    { Authorization: "Bearer " + source.key, "Content-Type": "application/json" },
    Buffer.from(JSON.stringify({ expires_after: { seconds: 60 } })), signal, 16 * 1024);
  if (res.status !== 200 || !/^application\/json(?:;|$)/i.test(res.type)) throw new SpeechError("provider_unavailable", 502);
  const { value, expires_at } = JSON.parse(res.data.toString());
  const now = Math.floor(Date.now() / 1000);
  if (typeof value !== "string" || !/^[a-zA-Z0-9_.~-]{16,8192}$/.test(value) || value.includes(source.key) ||
      !Number.isSafeInteger(expires_at) || expires_at <= now || expires_at > now + 90) {
    throw new SpeechError("invalid_response", 502);
  }
  return { client_secret: value, expires_at };
}

function wavBytes(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 2_700_000) throw new SpeechError("bad_audio");
  const b = Buffer.from(raw, "base64");
  if (b.length <= 44 || b.length > 44 + 61 * 32000 || b.length % 2 || b.toString("base64") !== raw ||
      b.toString("utf8", 0, 4) !== "RIFF" || b.readUInt32LE(4) !== b.length - 8 ||
      b.toString("utf8", 8, 16) !== "WAVEfmt " || b.readUInt32LE(16) !== 16 ||
      b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== 16000 ||
      b.readUInt32LE(28) !== 32000 || b.readUInt16LE(32) !== 2 || b.readUInt16LE(34) !== 16 ||
      b.toString("utf8", 36, 40) !== "data" || b.readUInt32LE(40) !== b.length - 44) throw new SpeechError("bad_audio");
  return b;
}

export function resolveDoubaoTtsResourceIds(model: string, speaker: string): string[] {
  if (model === DOUBAO_TTS_RESOURCE_V2) return [DOUBAO_TTS_RESOURCE_V2];
  if (model === "seed-tts-1.0" || model === DOUBAO_TTS_RESOURCE_V1) return [DOUBAO_TTS_RESOURCE_V1];
  if (/(?:_mars_bigtts|_moon_bigtts)$/i.test(speaker)) return [DOUBAO_TTS_RESOURCE_V1, DOUBAO_TTS_RESOURCE_V2];
  return [DOUBAO_TTS_RESOURCE_V2, DOUBAO_TTS_RESOURCE_V1];
}

function validateMp3Response(b: Buffer, key: string, limit: number): { audio: string; mime: "audio/mpeg" } {
  const validHeader = b.length >= 4 && (
    b.subarray(0, 3).toString("ascii") === "ID3" ||
    (b[0] === 0xff && (b[1] & 0xf0) === 0xf0)
  );
  if (!validHeader || b.length > limit || b.includes(key)) {
    throw new SpeechError("invalid_response", 502);
  }
  const audio = b.toString("base64");
  if (audio.length > MAX_TTS_BASE64_LEN || audio.includes(key)) {
    throw new SpeechError("invalid_response", 502);
  }
  return { audio, mime: "audio/mpeg" };
}

function mapDoubaoTtsError(errorCode: string): SpeechError {
  if (/^(?:429|45000292)/.test(errorCode)) return new SpeechError("rate_limited", 429);
  if (/^401/.test(errorCode) || errorCode === "45000010") return new SpeechError("provider_auth", 502);
  if (/^403/.test(errorCode) || errorCode === "45000030") return new SpeechError("provider_not_enabled", 502);
  return new SpeechError("provider_failed", 502);
}

function parseDoubaoTtsJsonLines(data: Buffer, limit: number): { audio?: Buffer; errorCode?: string } {
  const text = data.toString("utf8");
  const lines = text.split(/\r?\n/);
  const chunks: Buffer[] = [];
  let total = 0;
  let sawFrame = false;
  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/^data:\s*/i, "");
    if (!line || line === "[DONE]") continue;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      throw new SpeechError("invalid_response", 502);
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
      throw new SpeechError("invalid_response", 502);
    }
    sawFrame = true;
    const rec = frame as Record<string, unknown>;
    const code = rec.code;
    if (code !== undefined && code !== 0 && code !== "0" && code !== 20000000 && code !== "20000000") {
      return { errorCode: String(code) };
    }
    if (typeof rec.data === "string" && rec.data.length > 0) {
      if (rec.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rec.data)) {
        throw new SpeechError("invalid_response", 502);
      }
      const part = Buffer.from(rec.data, "base64");
      total += part.length;
      if (total > limit) throw new SpeechError("invalid_response", 502);
      chunks.push(part);
    }
  }
  if (!sawFrame || !chunks.length) throw new SpeechError("invalid_response", 502);
  return { audio: Buffer.concat(chunks) };
}

async function runDoubaoTts(
  doubao: DistributedVoiceCredentials,
  key: string,
  config: { model: string; voice: string },
  text: string,
  signal: AbortSignal,
  post: SpeechPost,
) {
  const baseSpeaker = config.voice.trim() || DEFAULT_DOUBAO_TTS_VOICE;
  const resourceIds = resolveDoubaoTtsResourceIds(config.model, baseSpeaker);
  const url = new URL(DOUBAO_TTS_V3);
  for (let i = 0; i < resourceIds.length; i += 1) {
    const resourceId = resourceIds[i];
    const hasFallback = i + 1 < resourceIds.length;
    const speaker = resourceId === DOUBAO_TTS_RESOURCE_V1 && /_uranus_bigtts$/i.test(baseSpeaker)
      ? FALLBACK_DOUBAO_TTS_V1_VOICE
      : baseSpeaker;
    const body = Buffer.from(JSON.stringify({
      user: { uid: "agent-network-app" },
      req_params: {
        text,
        speaker,
        audio_params: { format: "mp3", sample_rate: 24000 },
      },
    }));
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Api-Resource-Id": resourceId,
      "X-Api-Request-Id": randomUUID(),
    };
    if (doubao.auth_mode === "app-token") {
      headers["X-Api-App-Id"] = doubao.app_id;
      headers["X-Api-App-Key"] = doubao.app_id;
      headers["X-Api-Access-Key"] = key;
    } else {
      headers["X-Api-Key"] = key;
    }
    const res = await post(url, headers, body, signal, MAX_TTS_BYTES);
    if (res.data.includes(key)) throw new SpeechError("invalid_response", 502);
    if (res.status === 429) throw new SpeechError("rate_limited", 429);
    if (res.status !== 200) {
      const canRetry = hasFallback && (
        (res.status === 403 && (!res.apiStatus || DOUBAO_RESOURCE_FALLBACK_CODES.has(res.apiStatus))) ||
        DOUBAO_RESOURCE_FALLBACK_CODES.has(res.apiStatus ?? "")
      );
      if (canRetry) continue;
      if (res.status === 401 || res.apiStatus === "45000010") throw new SpeechError("provider_auth", 502);
      if (res.status === 403 || res.apiStatus === "45000030") throw new SpeechError("provider_not_enabled", 502);
      throw new SpeechError("provider_failed", 502);
    }
    if (res.data.length > MAX_TTS_BYTES) throw new SpeechError("invalid_response", 502);
    if (res.apiStatus && res.apiStatus !== "20000000" && res.apiStatus !== "0") {
      if (hasFallback && DOUBAO_RESOURCE_FALLBACK_CODES.has(res.apiStatus)) continue;
      throw mapDoubaoTtsError(res.apiStatus);
    }
    if (/^audio\/(?:mpeg|mp3)\b/i.test(res.type)) {
      return validateMp3Response(res.data, key, MAX_TTS_BYTES);
    }
    const parsed = parseDoubaoTtsJsonLines(res.data, MAX_TTS_BYTES);
    if (parsed.errorCode !== undefined) {
      if (hasFallback && DOUBAO_RESOURCE_FALLBACK_CODES.has(parsed.errorCode)) continue;
      throw mapDoubaoTtsError(parsed.errorCode);
    }
    return validateMp3Response(parsed.audio!, key, MAX_TTS_BYTES);
  }
  throw new SpeechError("provider_failed", 502);
}

const DOUBAO_ASR_SAUC_FALLBACK_CODES = new Set(["45000030", "45000010"]);

function shouldFallbackDoubaoFlashToSauc(res: { status: number; apiStatus?: string }): boolean {
  return res.status === 403 || DOUBAO_ASR_SAUC_FALLBACK_CODES.has(res.apiStatus ?? "");
}

export async function runSpeech(source: SpeechSource, config: { model: string; voice: string }, channel: "asr" | "tts",
    payload: Record<string, unknown>, signal: AbortSignal, post: SpeechPost = send,
    saucRunner: DoubaoSaucRunner = runDoubaoSaucAsr) {
  const { doubao, key, base } = source;
  const { model, voice } = config;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let body: Buffer = Buffer.alloc(0);
  const tts = channel === "tts";
  let asrOptions: AsrSpeechOptions | undefined;
  let processedAsr: PreprocessAsrResult | undefined;
  let wavForUpstream: Buffer | undefined;
  let rawText: unknown;
  let utterances: unknown;

  if (tts) {
    if (typeof payload.text !== "string" || !payload.text.trim() || payload.text.length > 1200) throw new SpeechError("invalid_text");
    if (doubao) {
      return runDoubaoTts(doubao, key, config, payload.text.trim(), signal, post);
    }
    body = Buffer.from(JSON.stringify({ model, voice, input: payload.text.trim(), response_format: "mp3" }));
  } else {
    asrOptions = parseAsrSpeechOptions(payload.options);
    let wav: Buffer = wavBytes(payload.audio);
    if (asrOptions) {
      processedAsr = preprocessAsrWav(wav, asrOptions);
      wav = processedAsr.wav;
    }
    wavForUpstream = wav;
    if (doubao) {
      const enableEnhanced = Boolean(asrOptions && (asrOptions.denoise_level !== "off" || asrOptions.primary_speaker_only));
      if (getCachedDoubaoSaucResourceId(doubao, key)) {
        const saucRes = await saucRunner({ doubao, key, wav: wavForUpstream, enableEnhanced, signal });
        rawText = saucRes.text;
        utterances = saucRes.utterances;
      } else {
        Object.assign(headers, {
          "X-Api-Resource-Id": "volc.bigasr.auc_turbo", "X-Api-Sequence": "-1", "X-Api-Request-Id": randomUUID(),
        });
        if (doubao.auth_mode === "app-token") {
          headers["X-Api-App-Key"] = doubao.app_id;
          headers["X-Api-Access-Key"] = key;
        } else headers["X-Api-Key"] = key;
        const audioData = processedAsr && processedAsr.denoiseLevel !== "off" ? wav.toString("base64") : payload.audio;
        body = Buffer.from(JSON.stringify({
          user: { uid: "agent-network-app" }, audio: { data: audioData, format: "wav" },
          request: {
            model_name: "bigmodel", enable_itn: true, enable_punc: true,
            ...(enableEnhanced ? { enable_ddc: true, vad_segment: true, show_utterances: true } : {}),
          },
        }));
        const limit = 128 * 1024;
        const res = await post(new URL(DOUBAO_FLASH), headers, body, signal, limit);
        if (res.status === 429) throw new SpeechError("rate_limited", 429);
        if (res.status === 401) throw new SpeechError("provider_auth", 502);
        if (shouldFallbackDoubaoFlashToSauc(res)) {
          const saucRes = await saucRunner({ doubao, key, wav: wavForUpstream, enableEnhanced, signal });
          rawText = saucRes.text;
          utterances = saucRes.utterances;
        } else {
          if (res.apiStatus === "20000003" || res.apiStatus === "45000002") throw new SpeechError("no_speech", 422);
          if (res.status !== 200 || res.data.length > limit || res.apiStatus !== "20000000") {
            throw new SpeechError("provider_failed", 502);
          }
          const answer = JSON.parse(res.data.toString("utf8"));
          rawText = answer?.result?.text;
          utterances = answer?.result?.utterances;
        }
      }
    } else {
      const form = new FormData();
      form.append("model", model);
      form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "voice.wav");
      const encoded = new Response(form);
      headers["Content-Type"] = encoded.headers.get("Content-Type")!;
      body = Buffer.from(await encoded.arrayBuffer());
    }
  }

  if (!doubao) {
    const url = new URL(base + (tts ? "/audio/speech" : "/audio/transcriptions"));
    headers.Authorization = "Bearer " + key;
    const limit = tts ? MAX_TTS_BYTES : 128 * 1024;
    const res = await post(url, headers, body, signal, limit);
    if (res.status === 429) throw new SpeechError("rate_limited", 429);
    if (res.status === 401 || res.status === 403) throw new SpeechError("provider_auth", 502);
    if (res.status !== 200 || res.data.length > limit) throw new SpeechError("provider_failed", 502);
    if (tts) {
      if (!/^audio\/(?:mpeg|mp3)\b/i.test(res.type)) throw new SpeechError("invalid_response", 502);
      return validateMp3Response(res.data, key, limit);
    }
    const answer = JSON.parse(res.data.toString("utf8"));
    rawText = answer?.text;
  }

  let text: unknown = rawText;
  if (doubao && asrOptions?.primary_speaker_only && wavForUpstream && Array.isArray(utterances)) {
    const fallback = typeof rawText === "string" ? rawText : "";
    text = filterPrimarySpeakerUtterances(wavForUpstream, utterances, fallback).text;
  }
  if (typeof text !== "string" || text.length > 16000) throw new SpeechError("invalid_response", 502);
  const trimmed = text.trim();
  if (!trimmed) throw new SpeechError("no_speech", 422);
  if (processedAsr && processedAsr.denoiseLevel !== "off" &&
      isMarginalNoiseHallucination(trimmed, processedAsr.snrDb, processedAsr.effectiveMinSnrDb)) {
    throw new SpeechError("no_speech", 422);
  }
  if (trimmed.includes(key)) throw new SpeechError("invalid_response", 502);
  rejectIfSecretLeaked(trimmed, [key]);
  if (asrOptions && processedAsr) {
    const speech_meta: AsrSpeechMeta = {
      snr_db: processedAsr.snrDb,
      voiced_ratio: processedAsr.voicedRatio,
      primary_speaker_kept: Boolean(asrOptions.primary_speaker_only),
    };
    return { text: trimmed, speech_meta };
  }
  return { text: trimmed };
}
