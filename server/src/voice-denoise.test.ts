// #6634 (parent #6632) — Unit tests for 16kHz PCM16 wind-noise high-pass filter,
// speech-band SNR gate, primary-speaker utterance RMS selector, and <5ms 5s latency budget.
import { describe, expect, test } from "bun:test";
import {
  filterPrimarySpeakerUtterances,
  isMarginalNoiseHallucination,
  parseAsrSpeechOptions,
  preprocessAsrWav,
  SpeechError,
} from "./voice-denoise.js";

const SR = 16000;

function makeWav(samples: Float32Array): Buffer {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

function bandEnergyAtFreq(wav: Buffer, freqHz: number, startSec: number, endSec: number): number {
  // Single-bin DFT magnitude (Goertzel-style) for accurate frequency energy check.
  const s = Math.floor(startSec * SR);
  const e = Math.min((wav.length - 44) >> 1, Math.floor(endSec * SR));
  let re = 0, im = 0;
  const w = (2 * Math.PI * freqHz) / SR;
  for (let i = s; i < e; i++) {
    const x = wav.readInt16LE(44 + i * 2) / 32768;
    re += x * Math.cos(w * i);
    im -= x * Math.sin(w * i);
  }
  const n = Math.max(1, e - s);
  return Math.sqrt(re * re + im * im) / n;
}

function synthSpeechWithWind(durationSec: number, windAmp = 0.35, speechAmp = 0.28): Buffer {
  const n = Math.floor(durationSec * SR);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    // Steady 60Hz outdoor wind rumble throughout clip
    const wind = windAmp * Math.sin(2 * Math.PI * 60 * t);
    // Natural speech bursts: silence padding + syllabic 440Hz/880Hz/1320Hz harmonic envelope
    let env = 0;
    const cycle = t % 1.0;
    if (cycle >= 0.25 && cycle <= 0.85) {
      env = Math.sin(Math.PI * ((cycle - 0.25) / 0.6));
    }
    const voice = speechAmp * env * (
      0.6 * Math.sin(2 * Math.PI * 440 * t) +
      0.28 * Math.sin(2 * Math.PI * 880 * t) +
      0.12 * Math.sin(2 * Math.PI * 1320 * t)
    );
    samples[i] = wind + voice;
  }
  return makeWav(samples);
}

function synthDualSpeakerWav(): Buffer {
  // 2.6s clip:
  // 0.00-0.20s silence
  // 0.20-1.10s near-field primary speaker (strong amplitude 0.45)
  // 1.10-1.50s silence
  // 1.50-2.40s far-field bystander (weak amplitude 0.06, ~-17 dB relative to primary)
  // 2.40-2.60s silence
  const n = Math.floor(2.6 * SR);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let amp = 0;
    if (t >= 0.2 && t <= 1.1) amp = 0.45 * Math.sin(Math.PI * ((t - 0.2) / 0.9));
    else if (t >= 1.5 && t <= 2.4) amp = 0.06 * Math.sin(Math.PI * ((t - 1.5) / 0.9));
    samples[i] = amp * (0.65 * Math.sin(2 * Math.PI * 420 * t) + 0.35 * Math.sin(2 * Math.PI * 840 * t));
  }
  return makeWav(samples);
}

function expectSpeechError(fn: () => unknown, code: string, status: number) {
  let caught: unknown;
  try { fn(); } catch (e) { caught = e; }
  expect(caught).toBeInstanceOf(SpeechError);
  expect((caught as SpeechError).message).toBe(code);
  expect((caught as SpeechError).status).toBe(status);
}

describe("#6634 voice-denoise pure DSP & speaker filtering", () => {
  test("parseAsrSpeechOptions validates schema and rejects malformed inputs with 400 invalid_options", () => {
    expect(parseAsrSpeechOptions(undefined)).toBeUndefined();
    expect(parseAsrSpeechOptions({
      denoise_level: "aggressive",
      primary_speaker_only: true,
      min_speech_snr_db: 12,
      client_speaker_verified: true,
      client_speaker_score: 0.88,
    })).toEqual({
      denoise_level: "aggressive",
      primary_speaker_only: true,
      min_speech_snr_db: 12,
      client_speaker_verified: true,
      client_speaker_score: 0.88,
    });

    for (const bad of [
      null,
      [],
      "standard",
      { denoise_level: "ultra" },
      { primary_speaker_only: "yes" },
      { min_speech_snr_db: -1 },
      { min_speech_snr_db: 31 },
      { min_speech_snr_db: Number.NaN },
      { client_speaker_verified: 0 },
      { client_speaker_score: -0.1 },
      { client_speaker_score: 1.05 },
      { unknown_flag: true },
    ]) {
      expectSpeechError(() => parseAsrSpeechOptions(bad), "invalid_options", 400);
    }
  });

  test("pure 60Hz wind noise (steady & gusty) and steady white noise are blocked as 422 no_speech", () => {
    // Steady 60Hz wind noise (1.2s)
    const steadyWind = new Float32Array(Math.floor(1.2 * SR));
    for (let i = 0; i < steadyWind.length; i++) steadyWind[i] = 0.4 * Math.sin(2 * Math.PI * 60 * (i / SR));
    expectSpeechError(
      () => preprocessAsrWav(makeWav(steadyWind), { denoise_level: "standard" }),
      "no_speech",
      422,
    );

    // Gusty 60Hz wind bursts (1.2s)
    const gustyWind = new Float32Array(Math.floor(1.2 * SR));
    for (let i = 0; i < gustyWind.length; i++) {
      const t = i / SR;
      const env = t >= 0.3 && t <= 0.9 ? 0.55 : 0.02;
      gustyWind[i] = env * Math.sin(2 * Math.PI * 60 * t);
    }
    expectSpeechError(
      () => preprocessAsrWav(makeWav(gustyWind), { denoise_level: "standard" }),
      "no_speech",
      422,
    );

    // Steady deterministic broadband white noise (1.2s)
    const white = new Float32Array(Math.floor(1.2 * SR));
    let seed = 1337;
    for (let i = 0; i < white.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      white[i] = ((seed / 0xffffffff) * 2 - 1) * 0.15;
    }
    expectSpeechError(
      () => preprocessAsrWav(makeWav(white), { denoise_level: "standard" }),
      "no_speech",
      422,
    );
  });

  test("440Hz harmonic speech + 60Hz wind passes high-pass filter, cuts wind energy & preserves speech", () => {
    const raw = synthSpeechWithWind(1.2, 0.35, 0.3);
    const windBefore = bandEnergyAtFreq(raw, 60, 0.3, 0.8);
    const voiceBefore = bandEnergyAtFreq(raw, 440, 0.3, 0.8);

    const res = preprocessAsrWav(raw, { denoise_level: "standard" });
    expect(res.wav.length).toBe(raw.length);
    expect(res.wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(res.wav.readUInt32LE(24)).toBe(SR);
    expect(res.voicedMs).toBeGreaterThanOrEqual(140);
    expect(res.snrDb).toBeGreaterThanOrEqual(5);
    expect(res.voicedRatio).toBeGreaterThan(0.1);

    const windAfter = bandEnergyAtFreq(res.wav, 60, 0.3, 0.8);
    const voiceAfter = bandEnergyAtFreq(res.wav, 440, 0.3, 0.8);
    expect(windAfter).toBeLessThan(windBefore * 0.55);
    expect(voiceAfter).toBeGreaterThan(voiceBefore * 0.85);
  });

  test("primary_speaker_only + client_speaker_verified=false fails fast with 422 speaker_filtered", () => {
    const speech = synthSpeechWithWind(1.0, 0.0, 0.3);
    expectSpeechError(
      () => preprocessAsrWav(speech, { primary_speaker_only: true, client_speaker_verified: false }),
      "speaker_filtered",
      422,
    );
  });

  test("filterPrimarySpeakerUtterances drops weak far-field bystander segment & safely falls back without timestamps", () => {
    const wav = synthDualSpeakerWav();
    const filtered = filterPrimarySpeakerUtterances(
      wav,
      [
        { text: "帮我检查部署状态。", start_time: 200, end_time: 1100 },
        { text: "旁边同事在聊天。", start_time: 1500, end_time: 2400 },
      ],
      "帮我检查部署状态。旁边同事在聊天。",
    );
    expect(filtered.text).toBe("帮我检查部署状态。");
    expect(filtered.keptCount).toBe(1);
    expect(filtered.filteredCount).toBe(1);

    // Fallback when upstream omits timestamps
    const fallback = filterPrimarySpeakerUtterances(
      wav,
      [{ text: "缺少时间戳段落" }],
      "原始整段兜底文本",
    );
    expect(fallback.text).toBe("原始整段兜底文本");
    expect(fallback.filteredCount).toBe(0);

    // Marginal noise hallucination guard only triggers at low SNR, never normal speech
    expect(isMarginalNoiseHallucination("谢谢观看", 5.5, 5)).toBe(true);
    expect(isMarginalNoiseHallucination("谢谢观看", 18.0, 5)).toBe(false);
    expect(isMarginalNoiseHallucination("可以", 5.2, 5)).toBe(false);
  });

  test("5-second 16kHz PCM16 WAV denoise & SNR preprocessing completes in < 5ms", () => {
    const wav5s = synthSpeechWithWind(5.0, 0.3, 0.25);
    // Warm up JIT before measuring steady-state latency (median of 5 runs avoids single-run GC jitter on CI).
    for (let w = 0; w < 3; w++) preprocessAsrWav(wav5s, { denoise_level: "standard" });
    const samples: number[] = [];
    let outLen = 0;
    for (let k = 0; k < 5; k++) {
      const t0 = performance.now();
      outLen = preprocessAsrWav(wav5s, { denoise_level: "aggressive" }).wav.length;
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)];
    expect(outLen).toBe(wav5s.length);
    expect(medianMs).toBeLessThan(5);
  });
});
