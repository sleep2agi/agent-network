// Only the Hub resolves credentials, addresses and model names. Clients send
// the recorded WAV or the text they explicitly chose to read aloud.
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { createPinnedProbeLookup } from "./hub-provider-config.js";
import { assertSecureTlsEnv, isForbiddenIp, rejectIfSecretLeaked, validateHubProviderProbeBaseUrl } from "./probe-validate.js";
import type { DistributedVoiceCredentials } from "./voice-asr.js";

export const DOUBAO_FLASH = "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash";
export class SpeechError extends Error {
  constructor(code: string, readonly status = 400) { super(code); }
}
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

// Use a single request with no redirect or connection reuse, as in the
// Provider probe. Validate all addresses before sending any credentials.
const send: SpeechPost = async (url, headers, body, signal, limit) => {
  assertSecureTlsEnv();
  if (url.href !== DOUBAO_FLASH) validateHubProviderProbeBaseUrl(url.href);
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(x => isForbiddenIp(x.address))) throw new SpeechError("provider_unavailable", 503);
  const addr = addresses.find(x => x.family === 4) ?? addresses[0];
  if (addr.family !== 4 && addr.family !== 6) throw new SpeechError("provider_unavailable", 503);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const upstream = request(url, {
      method: "POST", agent: false, signal, servername: url.hostname, rejectUnauthorized: true, minVersion: "TLSv1.2",
      lookup: createPinnedProbeLookup(url.hostname, { address: addr.address, family: addr.family as 4 | 6 }),
      headers: { ...headers, "Content-Length": String(body.length) },
    }, res => {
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
    upstream.on("error", reject);
    upstream.end(body);
  });
};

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

export async function runSpeech(source: SpeechSource, config: { model: string; voice: string }, channel: "asr" | "tts",
    payload: Record<string, unknown>, signal: AbortSignal, post: SpeechPost = send) {
  const { doubao, key, base } = source;
  const { model, voice } = config;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let body: Buffer;
  const tts = channel === "tts";
  const url = new URL(doubao ? DOUBAO_FLASH : base + (tts ? "/audio/speech" : "/audio/transcriptions"));
  if (!doubao) headers.Authorization = "Bearer " + key;
  if (tts) {
    if (doubao || typeof payload.text !== "string" || !payload.text.trim() || payload.text.length > 1200) throw new SpeechError("invalid_text");
    body = Buffer.from(JSON.stringify({ model, voice, input: payload.text.trim(), response_format: "mp3" }));
  } else {
    const wav = wavBytes(payload.audio);
    if (doubao) {
      Object.assign(headers, {
        "X-Api-Resource-Id": "volc.bigasr.auc_turbo", "X-Api-Sequence": "-1", "X-Api-Request-Id": randomUUID(),
      });
      if (doubao.auth_mode === "app-token") {
        headers["X-Api-App-Key"] = doubao.app_id;
        headers["X-Api-Access-Key"] = key;
      } else headers["X-Api-Key"] = key;
      body = Buffer.from(JSON.stringify({
        user: { uid: "agent-network-app" }, audio: { data: payload.audio, format: "wav" },
        request: { model_name: "bigmodel", enable_itn: true, enable_punc: true },
      }));
    } else {
      const form = new FormData();
      form.append("model", model);
      form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "voice.wav");
      const encoded = new Response(form);
      headers["Content-Type"] = encoded.headers.get("Content-Type")!;
      body = Buffer.from(await encoded.arrayBuffer());
    }
  }
  const limit = tts ? 6 * 1024 * 1024 : 128 * 1024;
  const res = await post(url, headers, body, signal, limit);
  if (res.status === 429) throw new SpeechError("rate_limited", 429);
  if (res.status === 401 || res.status === 403) throw new SpeechError("provider_auth", 502);
  if (doubao && (res.apiStatus === "20000003" || res.apiStatus === "45000002")) throw new SpeechError("no_speech", 422);
  if (res.status !== 200 || res.data.length > limit) throw new SpeechError("provider_failed", 502);
  if (tts) {
    const b = res.data;
    if (!/^audio\/(?:mpeg|mp3)\b/i.test(res.type) || b.length < 4 ||
        (b.subarray(0, 3).toString() !== "ID3" && !(b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) || b.includes(key))
      throw new SpeechError("invalid_response", 502);
    return { audio: b.toString("base64"), mime: "audio/mpeg" };
  }
  if (doubao && res.apiStatus !== "20000000") throw new SpeechError("provider_failed", 502);
  const answer = JSON.parse(res.data.toString("utf8"));
  const text = doubao ? answer?.result?.text : answer?.text;
  if (typeof text !== "string" || text.length > 16000) throw new SpeechError("invalid_response", 502);
  if (!text.trim()) throw new SpeechError("no_speech", 422);
  if (text.includes(key)) throw new SpeechError("invalid_response", 502);
  rejectIfSecretLeaked(text, [key]);
  return { text: text.trim() };
}
