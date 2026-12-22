// #6634 (parent #6632) — Pure TS 16kHz mono PCM16 WAV wind-noise high-pass filter,
// speech-band (300-3400Hz) SNR & voiced-duration gate, and primary-speaker utterance
// RMS energy selector. Zero external or DB deps; processes 5s 16kHz WAV in < 3ms.

export class SpeechError extends Error {
  constructor(code: string, readonly status = 400) { super(code); }
}

export type DenoiseLevel = "off" | "standard" | "aggressive";

export interface AsrSpeechOptions {
  denoise_level?: DenoiseLevel;
  primary_speaker_only?: boolean;
  min_speech_snr_db?: number;
  client_speaker_verified?: boolean;
  client_speaker_score?: number;
}

export interface AsrSpeechMeta {
  snr_db: number;
  voiced_ratio: number;
  primary_speaker_kept: boolean;
}

export interface PreprocessAsrResult {
  wav: Buffer;
  snrDb: number;
  voicedMs: number;
  voicedRatio: number;
  effectiveMinSnrDb: number;
  denoiseLevel: DenoiseLevel;
}

const SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 320; // 20ms @ 16kHz
const WAV_HEADER_BYTES = 44;
const MIN_VOICED_MS = 140;
const MIN_SPEECH_RMS = 0.008; // ~-42 dBFS
const MIN_SPEECH_BAND_RATIO = 0.25;
const MAX_SPEECH_ZCR = 0.38;
const PRIMARY_SPEAKER_RMS_RATIO = 0.32; // ~-10 dB relative to loudest utterance

const ALLOWED_OPTION_KEYS = new Set([
  "denoise_level",
  "primary_speaker_only",
  "min_speech_snr_db",
  "client_speaker_verified",
  "client_speaker_score",
]);

const LOW_SNR_HALLUCINATION_RE = /^(?:谢谢观看|感谢观看|请不吝点赞|订阅频道|字幕由.*提供|中文字幕|thank\s+you\s+for\s+watching|subtitles?\s+by\b)[\s。！!,.]*$/i;

export function parseAsrSpeechOptions(raw: unknown): AsrSpeechOptions | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SpeechError("invalid_options", 400);
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_OPTION_KEYS.has(key)) throw new SpeechError("invalid_options", 400);
  }
  const out: AsrSpeechOptions = {};
  if (rec.denoise_level !== undefined) {
    if (rec.denoise_level !== "off" && rec.denoise_level !== "standard" && rec.denoise_level !== "aggressive") {
      throw new SpeechError("invalid_options", 400);
    }
    out.denoise_level = rec.denoise_level;
  }
  if (rec.primary_speaker_only !== undefined) {
    if (typeof rec.primary_speaker_only !== "boolean") throw new SpeechError("invalid_options", 400);
    out.primary_speaker_only = rec.primary_speaker_only;
  }
  if (rec.min_speech_snr_db !== undefined) {
    if (typeof rec.min_speech_snr_db !== "number" || !Number.isFinite(rec.min_speech_snr_db) ||
        rec.min_speech_snr_db < 0 || rec.min_speech_snr_db > 30) {
      throw new SpeechError("invalid_options", 400);
    }
    out.min_speech_snr_db = rec.min_speech_snr_db;
  }
  if (rec.client_speaker_verified !== undefined) {
    if (typeof rec.client_speaker_verified !== "boolean") throw new SpeechError("invalid_options", 400);
    out.client_speaker_verified = rec.client_speaker_verified;
  }
  if (rec.client_speaker_score !== undefined) {
    if (typeof rec.client_speaker_score !== "number" || !Number.isFinite(rec.client_speaker_score) ||
        rec.client_speaker_score < 0 || rec.client_speaker_score > 1) {
      throw new SpeechError("invalid_options", 400);
    }
    out.client_speaker_score = rec.client_speaker_score;
  }
  return out;
}

function hpAlpha(cutoffHz: number): number {
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / SAMPLE_RATE;
  return rc / (rc + dt);
}

function lpAlpha(cutoffHz: number): number {
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / SAMPLE_RATE;
  return dt / (rc + dt);
}

function percentile(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function allocatePcm16Wav(totalSamples: number): { buf: Buffer; pcm: Int16Array } {
  const dataBytes = totalSamples * 2;
  const buf = Buffer.allocUnsafe(WAV_HEADER_BYTES + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  // Ensure Int16Array alignment even if Buffer pool offset happens to be odd.
  if (((buf.byteOffset + WAV_HEADER_BYTES) & 1) === 0) {
    return { buf, pcm: new Int16Array(buf.buffer, buf.byteOffset + WAV_HEADER_BYTES, totalSamples) };
  }
  const alignedBuf = Buffer.from(buf);
  return { buf: alignedBuf, pcm: new Int16Array(alignedBuf.buffer, alignedBuf.byteOffset + WAV_HEADER_BYTES, totalSamples) };
}

function pcm16View(wav: Buffer, totalSamples: number): Int16Array {
  if (((wav.byteOffset + WAV_HEADER_BYTES) & 1) === 0) {
    return new Int16Array(wav.buffer, wav.byteOffset + WAV_HEADER_BYTES, totalSamples);
  }
  const copy = Buffer.from(wav.subarray(WAV_HEADER_BYTES, WAV_HEADER_BYTES + totalSamples * 2));
  return new Int16Array(copy.buffer, copy.byteOffset, totalSamples);
}

export function preprocessAsrWav(wav: Buffer, options: AsrSpeechOptions): PreprocessAsrResult {
  if (options.primary_speaker_only === true && options.client_speaker_verified === false) {
    throw new SpeechError("speaker_filtered", 422);
  }

  const denoiseLevel: DenoiseLevel = options.denoise_level ?? "standard";
  const defaultMinSnr = denoiseLevel === "aggressive" ? 8 : 5;
  const effectiveMinSnrDb = options.min_speech_snr_db ?? defaultMinSnr;

  const totalSamples = (wav.length - WAV_HEADER_BYTES) >> 1;
  const numFrames = Math.floor(totalSamples / FRAME_SAMPLES);
  if (totalSamples <= 0 || numFrames <= 0) {
    if (denoiseLevel !== "off") throw new SpeechError("no_speech", 422);
    return { wav, snrDb: 0, voicedMs: 0, voicedRatio: 0, effectiveMinSnrDb, denoiseLevel };
  }

  // Output high-pass filter (120Hz standard / 150Hz aggressive) removes wind rumble & DC offset.
  const outHpA = hpAlpha(denoiseLevel === "aggressive" ? 150 : 120);
  // Analysis bandpass (cascaded 280Hz HPF + 3400Hz LPF) isolates human speech energy from wind & hiss.
  const bandHpA = hpAlpha(280);
  const bandLpA = lpAlpha(3400);

  const doFilter = denoiseLevel !== "off";
  const hpOut = doFilter ? new Float32Array(totalSamples) : new Float32Array(0);
  const speechRmsArr = new Float64Array(numFrames);
  const hpRmsArr = new Float64Array(numFrames);
  const zcrArr = new Float64Array(numFrames);

  let prevX = 0;
  let hpY = 0;
  let b1PrevX = 0, b1Y = 0;
  let b2PrevX = 0, b2Y = 0;
  let lpY = 0;

  const src = pcm16View(wav, totalSamples);
  const invScale = 1 / 32768;
  const invFrame = 1 / FRAME_SAMPLES;

  for (let f = 0; f < numFrames; f++) {
    const base = f * FRAME_SAMPLES;
    const end = base + FRAME_SAMPLES;
    let sumHpSq = 0;
    let sumBandSq = 0;
    let zc = 0;
    let prevNeg = false;

    if (doFilter) {
      for (let idx = base; idx < end; idx++) {
        const x = src[idx] * invScale;
        hpY = outHpA * (hpY + x - prevX);
        prevX = x;
        hpOut[idx] = hpY;
        sumHpSq += hpY * hpY;

        b1Y = bandHpA * (b1Y + x - b1PrevX);
        b1PrevX = x;
        b2Y = bandHpA * (b2Y + b1Y - b2PrevX);
        b2PrevX = b1Y;
        lpY += bandLpA * (b2Y - lpY);
        sumBandSq += lpY * lpY;

        const neg = lpY < 0;
        if (idx > base && neg !== prevNeg) zc++;
        prevNeg = neg;
      }
    } else {
      for (let idx = base; idx < end; idx++) {
        const x = src[idx] * invScale;
        hpY = outHpA * (hpY + x - prevX);
        prevX = x;
        sumHpSq += hpY * hpY;

        b1Y = bandHpA * (b1Y + x - b1PrevX);
        b1PrevX = x;
        b2Y = bandHpA * (b2Y + b1Y - b2PrevX);
        b2PrevX = b1Y;
        lpY += bandLpA * (b2Y - lpY);
        sumBandSq += lpY * lpY;

        const neg = lpY < 0;
        if (idx > base && neg !== prevNeg) zc++;
        prevNeg = neg;
      }
    }

    hpRmsArr[f] = Math.sqrt(sumHpSq * invFrame);
    speechRmsArr[f] = Math.sqrt(sumBandSq * invFrame);
    zcrArr[f] = zc * invFrame;
  }

  // Filter remaining tail samples if WAV length is not a multiple of 20ms.
  if (doFilter) {
    for (let idx = numFrames * FRAME_SAMPLES; idx < totalSamples; idx++) {
      const x = src[idx] * invScale;
      hpY = outHpA * (hpY + x - prevX);
      prevX = x;
      hpOut[idx] = hpY;
    }
  }

  const sortedSpeech = Float64Array.from(speechRmsArr).sort();
  const noiseFloor = Math.max(percentile(sortedSpeech, 0.15), 1e-4);
  const speechPeak = percentile(sortedSpeech, 0.85);
  const rawSnrDb = speechPeak <= 1e-4 ? 0 : Math.max(0, Math.min(60, 20 * Math.log10(speechPeak / noiseFloor)));
  const snrDb = Math.round(rawSnrDb * 10) / 10;

  const voicedFactor = denoiseLevel === "aggressive" ? 2.2 : 1.7;
  const frameThreshold = Math.max(MIN_SPEECH_RMS, noiseFloor * voicedFactor);
  const voicedMask = new Uint8Array(numFrames);
  let voicedFrames = 0;

  for (let f = 0; f < numFrames; f++) {
    const sRms = speechRmsArr[f];
    const bandRatio = sRms / (hpRmsArr[f] + 1e-6);
    if (sRms >= frameThreshold && bandRatio >= MIN_SPEECH_BAND_RATIO && zcrArr[f] <= MAX_SPEECH_ZCR) {
      voicedMask[f] = 1;
      voicedFrames++;
    }
  }

  const voicedMs = voicedFrames * 20;
  const voicedRatio = Math.round((voicedFrames / numFrames) * 1000) / 1000;

  if (doFilter && (voicedMs < MIN_VOICED_MS || snrDb < effectiveMinSnrDb)) {
    throw new SpeechError("no_speech", 422);
  }

  if (!doFilter) {
    return { wav, snrDb, voicedMs, voicedRatio, effectiveMinSnrDb, denoiseLevel };
  }

  // Adaptive soft noise-gate with 1-frame (20ms) pre/post hangover & 2ms gain smoothing.
  const floorGain = denoiseLevel === "aggressive" ? 0.12 : 0.25;
  const { buf: outWav, pcm: outPcm } = allocatePcm16Wav(totalSamples);
  let curGain = floorGain;
  const gainStep = (1 - floorGain) / 32; // 2ms smooth ramp at 16kHz

  for (let f = 0; f < numFrames; f++) {
    const keep = voicedMask[f] === 1 ||
      (f > 0 && voicedMask[f - 1] === 1) ||
      (f + 1 < numFrames && voicedMask[f + 1] === 1);
    const targetGain = keep ? 1.0 : floorGain;
    const base = f * FRAME_SAMPLES;
    const end = base + FRAME_SAMPLES;
    if (curGain === targetGain) {
      const scale = curGain * 32767;
      for (let idx = base; idx < end; idx++) {
        const v = (hpOut[idx] * scale) | 0;
        outPcm[idx] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
      }
    } else {
      for (let idx = base; idx < end; idx++) {
        if (curGain < targetGain) curGain = curGain + gainStep > targetGain ? targetGain : curGain + gainStep;
        else if (curGain > targetGain) curGain = curGain - gainStep < targetGain ? targetGain : curGain - gainStep;
        const v = (hpOut[idx] * curGain * 32767) | 0;
        outPcm[idx] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
      }
    }
  }
  const tailScale = curGain * 32767;
  for (let idx = numFrames * FRAME_SAMPLES; idx < totalSamples; idx++) {
    const v = (hpOut[idx] * tailScale) | 0;
    outPcm[idx] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }

  return {
    wav: outWav,
    snrDb,
    voicedMs,
    voicedRatio,
    effectiveMinSnrDb,
    denoiseLevel,
  };
}

function windowRms(wav: Buffer, startMs: number, endMs: number): number {
  const totalSamples = (wav.length - WAV_HEADER_BYTES) >> 1;
  if (totalSamples <= 0) return 0;
  const s = Math.max(0, Math.min(totalSamples, Math.floor((startMs * SAMPLE_RATE) / 1000)));
  const e = Math.max(s, Math.min(totalSamples, Math.ceil((endMs * SAMPLE_RATE) / 1000)));
  const count = e - s;
  if (count <= 0) return 0;

  const aligned = ((wav.byteOffset + WAV_HEADER_BYTES) & 1) === 0;
  const srcView = aligned ? new Int16Array(wav.buffer, wav.byteOffset + WAV_HEADER_BYTES, totalSamples) : null;
  let sumSq = 0;
  for (let i = s; i < e; i++) {
    const v = (srcView ? srcView[i] : wav.readInt16LE(WAV_HEADER_BYTES + i * 2)) / 32768;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / count);
}

function joinUtteranceTexts(parts: string[]): string {
  let out = "";
  for (const raw of parts) {
    const seg = raw.trim();
    if (!seg) continue;
    if (out && /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(seg)) out += " ";
    out += seg;
  }
  return out.trim();
}

export function filterPrimarySpeakerUtterances(
  wav: Buffer,
  utterances: unknown,
  fallbackText: string,
): { text: string; keptCount: number; filteredCount: number } {
  const cleanFallback = fallbackText.trim();
  if (!Array.isArray(utterances) || utterances.length === 0) {
    return { text: cleanFallback, keptCount: cleanFallback ? 1 : 0, filteredCount: 0 };
  }

  const valid: Array<{ text: string; rms: number }> = [];
  for (const u of utterances) {
    if (!u || typeof u !== "object" || Array.isArray(u)) continue;
    const rec = u as Record<string, unknown>;
    if (typeof rec.text !== "string" || !rec.text.trim()) continue;
    if (typeof rec.start_time !== "number" || typeof rec.end_time !== "number" ||
        !Number.isFinite(rec.start_time) || !Number.isFinite(rec.end_time) ||
        rec.start_time < 0 || rec.end_time <= rec.start_time) {
      // Missing timestamps on any segment: safely fall back to full text rather than corrupting order.
      return { text: cleanFallback, keptCount: cleanFallback ? 1 : 0, filteredCount: 0 };
    }
    valid.push({ text: rec.text.trim(), rms: windowRms(wav, rec.start_time, rec.end_time) });
  }

  if (valid.length === 0) {
    return { text: cleanFallback, keptCount: cleanFallback ? 1 : 0, filteredCount: 0 };
  }

  const maxRms = Math.max(...valid.map(v => v.rms));
  if (maxRms <= 0) {
    return { text: joinUtteranceTexts(valid.map(v => v.text)), keptCount: valid.length, filteredCount: 0 };
  }

  const threshold = maxRms * PRIMARY_SPEAKER_RMS_RATIO;
  const kept = valid.filter(v => v.rms >= threshold);
  const filteredCount = valid.length - kept.length;
  const text = joinUtteranceTexts(kept.map(v => v.text));
  if (!text) throw new SpeechError("no_speech", 422);
  return { text, keptCount: kept.length, filteredCount };
}

export function isMarginalNoiseHallucination(text: string, snrDb: number, effectiveMinSnrDb: number): boolean {
  return snrDb < effectiveMinSnrDb + 2 && LOW_SNR_HALLUCINATION_RE.test(text.trim());
}
