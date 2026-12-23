// #6556 (parent #6554 PR2) — Hub /api/voice/models Doubao V3 BigModel TTS integration
// (100% compatible with already-released 0.2.760 iPhone & Mac clients).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-voice-doubao-tts-6556-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}
process.env.ANET_HUB_SECRET_VAULT_KEY = "ef".repeat(32);

// Exact validation regex from already-released 0.2.760 client (src/hub-speech-api.ts:69).
const CLIENT_02760_MP3_RE = /^(?:SUQz|\/\/)[a-zA-Z0-9+/]+=*$/;
const CLIENT_02760_MAX_B64 = 8_388_608;

let hubServer: ReturnType<typeof Bun.serve>;
let base = "";
let ownerToken = "";
let ownerNetworkId = "";
let memberToken = "";
let memberUserId = "";
let viewerToken = "";

// Valid 24kHz MPEG-2 Layer III sync header (0xFF 0xF3 -> base64 starts with "//")
const SAMPLE_MPEG2_FRAME = Buffer.concat([
  Buffer.from([0xff, 0xf3, 0x44, 0xc4]),
  Buffer.from("doubao-v3-mp3-frame-part-1"),
]);
const SAMPLE_MPEG2_TAIL = Buffer.from("doubao-v3-mp3-frame-part-2-payload");
const SAMPLE_ID3_MP3 = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00doubao-id3-mp3-body");

function ndjsonLines(frames: unknown[]): Buffer {
  return Buffer.from(frames.map((f) => JSON.stringify(f)).join("\n") + "\n", "utf8");
}

async function api(token: string, method: string, resource: string, body?: object) {
  const res = await fetch(`${base}/api/voice/${resource}?network_id=${ownerNetworkId}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, cache: res.headers.get("cache-control"), data: await res.json() as any };
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  const { addNetworkMember, register } = await import("./auth.js");
  const suffix = `${process.pid}_${Date.now()}`;

  expect(register(`vtts_boot_${suffix}`, "VoiceTtsBoot-1!", undefined, "boot").ok).toBe(true);

  const owner = register(`vtts_owner_${suffix}`, "VoiceTtsOwner-1!", undefined, "owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  ownerNetworkId = owner.network_id!;

  const member = register(`vtts_member_${suffix}`, "VoiceTtsMember-1!", undefined, "member");
  expect(member.ok).toBe(true);
  memberToken = member.token!;
  memberUserId = db.get<{ user_id: string }>(
    "SELECT user_id FROM users WHERE username = ?1",
    `vtts_member_${suffix}`,
  )!.user_id;
  addNetworkMember(ownerNetworkId, memberUserId, "member");

  const viewer = register(`vtts_viewer_${suffix}`, "VoiceTtsViewer-1!", undefined, "viewer");
  expect(viewer.ok).toBe(true);
  viewerToken = viewer.token!;
  const viewerUserId = db.get<{ user_id: string }>(
    "SELECT user_id FROM users WHERE username = ?1",
    `vtts_viewer_${suffix}`,
  )!.user_id;
  addNetworkMember(ownerNetworkId, viewerUserId, "viewer");

  const mod = await import("./server.js");
  hubServer = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hubServer.port}`;
}, 30_000);

afterAll(() => {
  try { hubServer?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6556 Doubao V3 BigModel TTS upstream protocol & 0.2.760 client compatibility", () => {
  test("1. resolveDoubaoTtsResourceIds routes explicit models and speaker suffixes accurately", async () => {
    const {
      DOUBAO_TTS_RESOURCE_V1,
      DOUBAO_TTS_RESOURCE_V2,
      resolveDoubaoTtsResourceIds,
    } = await import("./voice-upstream.js");

    expect(resolveDoubaoTtsResourceIds("seed-tts-2.0", "zh_female_vv_uranus_bigtts")).toEqual([DOUBAO_TTS_RESOURCE_V2]);
    expect(resolveDoubaoTtsResourceIds("seed-tts-1.0", "zh_female_cancan_mars_bigtts")).toEqual([DOUBAO_TTS_RESOURCE_V1]);
    expect(resolveDoubaoTtsResourceIds("volc.service_type.10029", "any_speaker")).toEqual([DOUBAO_TTS_RESOURCE_V1]);

    // Auto routing under model="bigmodel": #6651 aligns _uranus_bigtts with client fallback [V2, V1]
    expect(resolveDoubaoTtsResourceIds("bigmodel", "zh_female_vv_uranus_bigtts")).toEqual([
      DOUBAO_TTS_RESOURCE_V2,
      DOUBAO_TTS_RESOURCE_V1,
    ]);
    expect(resolveDoubaoTtsResourceIds("bigmodel", "zh_male_m191_uranus_bigtts")).toEqual([
      DOUBAO_TTS_RESOURCE_V2,
      DOUBAO_TTS_RESOURCE_V1,
    ]);
    expect(resolveDoubaoTtsResourceIds("bigmodel", "zh_female_cancan_mars_bigtts")).toEqual([
      DOUBAO_TTS_RESOURCE_V1,
      DOUBAO_TTS_RESOURCE_V2,
    ]);
    expect(resolveDoubaoTtsResourceIds("bigmodel", "zh_female_shuangkuaisisi_moon_bigtts")).toEqual([
      DOUBAO_TTS_RESOURCE_V1,
      DOUBAO_TTS_RESOURCE_V2,
    ]);
    expect(resolveDoubaoTtsResourceIds("bigmodel", "custom_speaker_01")).toEqual([
      DOUBAO_TTS_RESOURCE_V2,
      DOUBAO_TTS_RESOURCE_V1,
    ]);
  });

  test("2. Streaming NDJSON chunks concatenate into valid MP3 passing 0.2.760 regex (api-key & app-token)", async () => {
    const { DOUBAO_FLASH, DOUBAO_TTS_V3, runSpeech } = await import("./voice-upstream.js");
    const apiKey = "fixture-doubao-v3-apikey-6556";
    const appToken = "fixture-doubao-v3-apptoken-6556";

    // (a) api-key mode + uranus speaker (seed-tts-2.0) + multi-chunk NDJSON MPEG-2 24kHz stream
    const apiKeyResult = await runSpeech(
      {
        base: DOUBAO_FLASH,
        key: apiKey,
        doubao: {
          provider: "doubao",
          auth_mode: "api-key",
          app_id: "",
          access_token: apiKey,
          endpoint: "",
          stream_endpoint: "",
          stream_resource_id: "",
        },
      },
      { model: "bigmodel", voice: "zh_female_vv_uranus_bigtts" },
      "tts",
      { text: "  你好，今天状态很不错。  " },
      AbortSignal.timeout(5_000),
      async (url, headers, body) => {
        expect(url.href).toBe(DOUBAO_TTS_V3);
        expect(headers["X-Api-Key"]).toBe(apiKey);
        expect(headers["X-Api-App-Key"]).toBeUndefined();
        expect(headers["X-Api-Access-Key"]).toBeUndefined();
        expect(headers["X-Api-Resource-Id"]).toBe("seed-tts-2.0");
        expect(headers["X-Api-Request-Id"]).toMatch(/^[0-9a-f-]{36}$/i);
        expect(JSON.parse(body.toString("utf8"))).toEqual({
          user: { uid: "agent-network-app" },
          req_params: {
            text: "你好，今天状态很不错。",
            speaker: "zh_female_vv_uranus_bigtts",
            audio_params: { format: "mp3", sample_rate: 24000 },
          },
        });
        return {
          status: 200,
          apiStatus: "20000000",
          type: "application/json",
          data: ndjsonLines([
            { code: 0, message: "", data: SAMPLE_MPEG2_FRAME.toString("base64") },
            { code: 0, message: "", data: null, sentence: { text: "你好" } },
            { code: 0, message: "", data: SAMPLE_MPEG2_TAIL.toString("base64") },
            { code: 20000000, message: "OK", data: null },
          ]),
        };
      },
    );

    const expectedConcat = Buffer.concat([SAMPLE_MPEG2_FRAME, SAMPLE_MPEG2_TAIL]).toString("base64");
    expect(apiKeyResult).toEqual({ audio: expectedConcat, mime: "audio/mpeg" });
    if (!("audio" in apiKeyResult)) throw new Error("expected audio result");
    expect(apiKeyResult.audio.length).toBeLessThanOrEqual(CLIENT_02760_MAX_B64);
    expect(CLIENT_02760_MP3_RE.test(apiKeyResult.audio)).toBe(true);

    // (b) app-token mode + mars speaker (volc.service_type.10029) + ID3 MP3 binary fallback
    const appTokResult = await runSpeech(
      {
        base: DOUBAO_FLASH,
        key: appToken,
        doubao: {
          provider: "doubao",
          auth_mode: "app-token",
          app_id: "app-6556",
          access_token: appToken,
          endpoint: "",
          stream_endpoint: "",
          stream_resource_id: "",
        },
      },
      { model: "bigmodel", voice: "zh_female_cancan_mars_bigtts" },
      "tts",
      { text: "豆包超拟人测试" },
      AbortSignal.timeout(5_000),
      async (url, headers) => {
        expect(url.href).toBe(DOUBAO_TTS_V3);
        expect(headers["X-Api-App-Id"]).toBe("app-6556");
        expect(headers["X-Api-App-Key"]).toBe("app-6556");
        expect(headers["X-Api-Access-Key"]).toBe(appToken);
        expect(headers["X-Api-Key"]).toBeUndefined();
        expect(headers["X-Api-Resource-Id"]).toBe("volc.service_type.10029");
        return {
          status: 200,
          type: "audio/mpeg",
          data: SAMPLE_ID3_MP3,
        };
      },
    );

    expect(appTokResult).toEqual({ audio: SAMPLE_ID3_MP3.toString("base64"), mime: "audio/mpeg" });
    if (!("audio" in appTokResult)) throw new Error("expected audio result");
    expect(CLIENT_02760_MP3_RE.test(appTokResult.audio)).toBe(true);
  });

  test("3. model=bigmodel falls back from seed-tts-2.0 to volc.service_type.10029 on resource mismatch", async () => {
    const { DOUBAO_FLASH, runSpeech } = await import("./voice-upstream.js");
    const key = "fixture-doubao-fallback-key";
    const seenResources: string[] = [];

    const res = await runSpeech(
      {
        base: DOUBAO_FLASH,
        key,
        doubao: {
          provider: "doubao",
          auth_mode: "api-key",
          app_id: "",
          access_token: key,
          endpoint: "",
          stream_endpoint: "",
          stream_resource_id: "",
        },
      },
      { model: "bigmodel", voice: "custom_speaker_v1" },
      "tts",
      { text: "自动回退测试" },
      AbortSignal.timeout(5_000),
      async (_url, headers) => {
        seenResources.push(headers["X-Api-Resource-Id"]);
        if (headers["X-Api-Resource-Id"] === "seed-tts-2.0") {
          return {
            status: 200,
            type: "application/json",
            data: ndjsonLines([{ code: 55000000, message: "resource not granted" }]),
          };
        }
        return {
          status: 200,
          type: "application/json",
          data: ndjsonLines([
            { code: 0, data: SAMPLE_ID3_MP3.toString("base64") },
            { code: 20000000, data: null },
          ]),
        };
      },
    );

    expect(seenResources).toEqual(["seed-tts-2.0", "volc.service_type.10029"]);
    if (!("audio" in res)) throw new Error("expected audio result");
    expect(CLIENT_02760_MP3_RE.test(res.audio)).toBe(true);
  });

  test("4. Error mapping, invalid MP3 headers, oversized payload, and secret leakage fail closed", async () => {
    const { DOUBAO_FLASH, SpeechError, runSpeech } = await import("./voice-upstream.js");
    const key = "fixture-doubao-secret-998877";
    const source = {
      base: DOUBAO_FLASH,
      key,
      doubao: {
        provider: "doubao" as const,
        auth_mode: "api-key" as const,
        app_id: "",
        access_token: key,
        endpoint: "",
        stream_endpoint: "",
        stream_resource_id: "",
      },
    };
    const cfg = { model: "seed-tts-2.0", voice: "zh_female_vv_uranus_bigtts" };

    // Rate limited (HTTP 429 & JSON code 45000292)
    await expect(runSpeech(source, cfg, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async () => ({
      status: 429, type: "application/json", data: Buffer.alloc(0),
    }))).rejects.toMatchObject({ message: "rate_limited", status: 429 });

    await expect(runSpeech(source, cfg, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async () => ({
      status: 200, type: "application/json", data: ndjsonLines([{ code: 45000292, message: "qps limit" }]),
    }))).rejects.toMatchObject({ message: "rate_limited", status: 429 });

    // Auth failure (401 / 45000010)
    await expect(runSpeech(source, cfg, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async () => ({
      status: 401, type: "application/json", data: Buffer.alloc(0),
    }))).rejects.toMatchObject({ message: "provider_auth", status: 502 });

    await expect(runSpeech(source, cfg, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async () => ({
      status: 200, type: "application/json", data: ndjsonLines([{ code: 45000010, message: "invalid auth" }]),
    }))).rejects.toMatchObject({ message: "provider_auth", status: 502 });

    // #6689: Resource not granted / service not enabled (403 or 45000030) -> provider_not_enabled after exhausting candidates
    const cfgFallback = { model: "bigmodel", voice: "zh_female_vv_uranus_bigtts" };
    const triedOn403: string[] = [];
    await expect(runSpeech(source, cfgFallback, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async (_u, headers) => {
      triedOn403.push(headers["X-Api-Resource-Id"]);
      return { status: 403, apiStatus: "45000030", type: "application/json", data: Buffer.from("requested resource not granted") };
    })).rejects.toMatchObject({ message: "provider_not_enabled", status: 502 });
    expect(triedOn403).toEqual(["seed-tts-2.0", "volc.service_type.10029"]);

    await expect(runSpeech(source, cfg, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async () => ({
      status: 403, type: "application/json", data: Buffer.alloc(0),
    }))).rejects.toMatchObject({ message: "provider_not_enabled", status: 502 });

    const triedOnNdjson45000030: string[] = [];
    await expect(runSpeech(source, cfgFallback, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async (_u, headers) => {
      triedOnNdjson45000030.push(headers["X-Api-Resource-Id"]);
      return {
        status: 200,
        type: "application/json",
        data: ndjsonLines([{ code: 45000030, message: "requested resource not granted" }]),
      };
    })).rejects.toMatchObject({ message: "provider_not_enabled", status: 502 });
    expect(triedOnNdjson45000030).toEqual(["seed-tts-2.0", "volc.service_type.10029"]);

    await expect(runSpeech(source, cfg, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async () => ({
      status: 200, apiStatus: "45000030", type: "application/json", data: Buffer.alloc(0),
    }))).rejects.toMatchObject({ message: "provider_not_enabled", status: 502 });

    // Secret echoed in upstream payload is rejected without leaking key
    try {
      await runSpeech(source, cfg, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async () => ({
        status: 200,
        type: "application/json",
        data: ndjsonLines([{ code: 0, message: `leaked ${key}`, data: SAMPLE_ID3_MP3.toString("base64") }]),
      }));
      throw new Error("should have thrown");
    } catch (err: any) {
      expect(err).toBeInstanceOf(SpeechError);
      expect(err.message).toBe("invalid_response");
      expect(err.message).not.toContain(key);
    }

    // MPEG-2.5 sync (0xFF 0xE3 -> base64 "/+") is rejected because 0.2.760 client requires SUQz or //
    const mpeg25 = Buffer.from([0xff, 0xe3, 0x44, 0xc4, 0x00, 0x01]);
    await expect(runSpeech(source, cfg, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async () => ({
      status: 200,
      type: "application/json",
      data: ndjsonLines([{ code: 0, data: mpeg25.toString("base64") }, { code: 20000000 }]),
    }))).rejects.toMatchObject({ message: "invalid_response", status: 502 });

    // Empty audio stream -> invalid_response
    await expect(runSpeech(source, cfg, "tts", { text: "hi" }, AbortSignal.timeout(5_000), async () => ({
      status: 200,
      type: "application/json",
      data: ndjsonLines([{ code: 20000000, message: "OK", data: null }]),
    }))).rejects.toMatchObject({ message: "invalid_response", status: 502 });
  });

  test("5. Full HTTP flow: PUT/GET/POST /api/voice/models & /api/voice/config with Doubao TTS", async () => {
    const { handleVoiceModels } = await import("./voice-models.js");
    const { db } = await import("./db.js");
    const key = "fixture-doubao-http-key-6556";

    // Enable Doubao TTS atomically with api_key and default recommended speaker (omitted voice).
    const enableTts = await api(ownerToken, "PUT", "models", {
      channel: "tts",
      action: "enable",
      source: "doubao",
      model: "seed-tts-2.0",
      revision: null,
      api_key: key,
      audience: "selected",
      user_ids: [memberUserId],
    });
    expect(enableTts.status).toBe(200);
    expect(JSON.stringify(enableTts.data)).not.toContain(key);
    expect(enableTts.data.tts).toMatchObject({
      source: "doubao",
      model: "seed-tts-2.0",
      voice: "zh_female_vv_uranus_bigtts",
      ready: true,
      enabled: true,
    });

    // Doubao source exposes models with "bigmodel" first for backward compatibility.
    const doubaoSource = enableTts.data.sources.find((s: any) => s.id === "doubao");
    expect(doubaoSource).toBeDefined();
    expect(doubaoSource.models).toEqual(["bigmodel", "seed-tts-2.0", "seed-tts-1.0"]);
    expect(doubaoSource.host).toBe("openspeech.bytedance.com");

    // TTS-only models are rejected on ASR channel.
    const badAsr = await api(ownerToken, "PUT", "models", {
      channel: "asr",
      action: "enable",
      source: "doubao",
      source_revision: doubaoSource.revision,
      model: "seed-tts-2.0",
      revision: null,
      audience: "members",
      user_ids: [],
    });
    expect(badAsr.status).toBe(400);

    // Invalid voice strings are rejected on TTS channel.
    for (const badVoice of [" ", "bad/voice", "sk-secret-like", "a".repeat(81)]) {
      const bad = await api(ownerToken, "PUT", "models", {
        channel: "tts",
        action: "enable",
        source: "doubao",
        source_revision: doubaoSource.revision,
        model: "seed-tts-2.0",
        voice: badVoice,
        revision: enableTts.data.tts.revision,
        audience: "members",
        user_ids: [],
      });
      expect(bad.status).toBe(400);
    }

    // Member sees speech.tts.available === true on /api/voice/config (exact 0.2.760 client contract); viewer sees false.
    const memberCfg = await api(memberToken, "GET", "config");
    expect(memberCfg.status).toBe(200);
    expect(memberCfg.data.speech.tts).toEqual({
      available: true,
      revision: enableTts.data.tts.revision,
      model: "seed-tts-2.0",
      label: "Doubao",
      host: "openspeech.bytedance.com",
    });
    const viewerCfg = await api(viewerToken, "GET", "config");
    expect(viewerCfg.data.speech.tts).toEqual({ available: false });

    // Member invokes POST /api/voice/models (channel=tts) -> receives 0.2.760-compatible audio/mpeg base64.
    const ttsReq = new Request("https://hub.example/api/voice/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "tts",
        revision: enableTts.data.tts.revision,
        text: "你好，我是豆包超拟人语音。",
      }),
    });
    const spoken = await handleVoiceModels(
      ttsReq,
      { networkId: ownerNetworkId, userId: memberUserId },
      async (url, headers, body) => {
        expect(url.href).toBe("https://openspeech.bytedance.com/api/v3/tts/unidirectional");
        expect(headers["X-Api-Key"]).toBe(key);
        expect(headers["X-Api-Resource-Id"]).toBe("seed-tts-2.0");
        expect(JSON.parse(body.toString("utf8")).req_params.speaker).toBe("zh_female_vv_uranus_bigtts");
        return {
          status: 200,
          type: "application/json",
          data: ndjsonLines([
            { code: 0, data: SAMPLE_MPEG2_FRAME.toString("base64") },
            { code: 20000000, data: null },
          ]),
        };
      },
    );
    expect(spoken.status).toBe(200);
    const spokenJson = await spoken.json() as any;
    expect(spokenJson).toMatchObject({
      ok: true,
      channel: "tts",
      revision: enableTts.data.tts.revision,
      network_id: ownerNetworkId,
      mime: "audio/mpeg",
    });
    expect(CLIENT_02760_MP3_RE.test(spokenJson.audio)).toBe(true);
    expect(spokenJson.audio.length).toBeLessThanOrEqual(CLIENT_02760_MAX_B64);

    // #6689: Upstream 403 / 45000030 returns HTTP 502 { ok: false, error: "provider_not_enabled" } with zero secret/body leakage.
    const notEnabledReq = new Request("https://hub.example/api/voice/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel: "tts", revision: enableTts.data.tts.revision, text: "试听未开通" }),
    });
    const notEnabledRes = await handleVoiceModels(
      notEnabledReq,
      { networkId: ownerNetworkId, userId: memberUserId },
      async () => ({
        status: 403,
        apiStatus: "45000030",
        type: "application/json",
        data: Buffer.from(JSON.stringify({ code: 45000030, message: "requested resource not granted" })),
      }),
    );
    expect(notEnabledRes.status).toBe(502);
    const notEnabledText = await notEnabledRes.text();
    expect(JSON.parse(notEnabledText)).toEqual({ ok: false, error: "provider_not_enabled" });
    expect(notEnabledText).not.toContain(key);
    expect(notEnabledText).not.toContain("requested resource not granted");

    // Switch network to legacy app-token mode via /api/voice/config and bind Doubao 1.0 mars speaker.
    const appTok = "fixture-doubao-app-token-6556";
    const cfgPut = await api(ownerToken, "PUT", "config", {
      enabled: true,
      auth_mode: "app-token",
      app_id: "900123",
      access_token: appTok,
    });
    expect(cfgPut.status).toBe(200);
    const refreshedPanel = await api(ownerToken, "GET", "models");
    const refreshedDoubao = refreshedPanel.data.sources.find((s: any) => s.id === "doubao");
    const updateTts = await api(ownerToken, "PUT", "models", {
      channel: "tts",
      action: "enable",
      source: "doubao",
      source_revision: refreshedDoubao.revision,
      model: "bigmodel",
      voice: "zh_female_cancan_mars_bigtts",
      revision: enableTts.data.tts.revision,
      audience: "members",
      user_ids: [],
    });
    expect(updateTts.status).toBe(200);
    const appTokReq = new Request("https://hub.example/api/voice/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "tts",
        revision: updateTts.data.tts.revision,
        text: "旧版控制台双鉴权朗读",
      }),
    });
    const spokenAppTok = await handleVoiceModels(
      appTokReq,
      { networkId: ownerNetworkId, userId: memberUserId },
      async (_url, headers) => {
        expect(headers["X-Api-App-Id"]).toBe("900123");
        expect(headers["X-Api-App-Key"]).toBe("900123");
        expect(headers["X-Api-Access-Key"]).toBe(appTok);
        expect(headers["X-Api-Resource-Id"]).toBe("volc.service_type.10029");
        return {
          status: 200,
          type: "application/json",
          data: ndjsonLines([
            { code: 0, data: SAMPLE_ID3_MP3.toString("base64") },
            { code: 20000000, data: null },
          ]),
        };
      },
    );
    expect(spokenAppTok.status).toBe(200);
    const spokenAppTokJson = await spokenAppTok.json() as any;
    expect(spokenAppTokJson.mime).toBe("audio/mpeg");
    expect(CLIENT_02760_MP3_RE.test(spokenAppTokJson.audio)).toBe(true);

    // Zero plaintext credentials stored in DB or audit logs.
    const storedModels = JSON.stringify(db.all("SELECT * FROM network_voice_models WHERE network_id=?1", ownerNetworkId));
    const storedAudit = JSON.stringify(db.all("SELECT * FROM audit_log WHERE network_id=?1", ownerNetworkId));
    for (const secret of [key, appTok]) {
      expect(storedModels).not.toContain(secret);
      expect(storedAudit).not.toContain(secret);
    }
  });

  test("6. #6651 Doubao V3 _uranus_bigtts auto-falls back from V2 (45000030) to V1 with zh_female_cancan_mars_bigtts", async () => {
    const {
      DOUBAO_FLASH,
      DOUBAO_TTS_RESOURCE_V1,
      DOUBAO_TTS_RESOURCE_V2,
      FALLBACK_DOUBAO_TTS_V1_VOICE,
      runSpeech,
    } = await import("./voice-upstream.js");
    const key = "fixture-doubao-v2-to-v1-key-6651";
    const attempts: Array<{ resourceId: string; speaker: string }> = [];

    // (a) HTTP 403 + x-api-status-code: 45000030 on seed-tts-2.0 -> falls back to V1 + mars speaker
    const resHttp = await runSpeech(
      {
        base: DOUBAO_FLASH,
        key,
        doubao: {
          provider: "doubao",
          auth_mode: "api-key",
          app_id: "",
          access_token: key,
          endpoint: "",
          stream_endpoint: "",
          stream_resource_id: "",
        },
      },
      { model: "bigmodel", voice: "zh_female_vv_uranus_bigtts" },
      "tts",
      { text: "仅开通 V1 资源时自动降级朗读" },
      AbortSignal.timeout(5_000),
      async (_url, headers, body) => {
        const parsed = JSON.parse(body.toString("utf8"));
        attempts.push({ resourceId: headers["X-Api-Resource-Id"], speaker: parsed.req_params.speaker });
        if (headers["X-Api-Resource-Id"] === DOUBAO_TTS_RESOURCE_V2) {
          return { status: 403, apiStatus: "45000030", type: "application/json", data: Buffer.alloc(0) };
        }
        return {
          status: 200,
          apiStatus: "20000000",
          type: "application/json",
          data: ndjsonLines([
            { code: 0, data: SAMPLE_ID3_MP3.toString("base64") },
            { code: 20000000, data: null },
          ]),
        };
      },
    );

    expect(attempts).toEqual([
      { resourceId: DOUBAO_TTS_RESOURCE_V2, speaker: "zh_female_vv_uranus_bigtts" },
      { resourceId: DOUBAO_TTS_RESOURCE_V1, speaker: FALLBACK_DOUBAO_TTS_V1_VOICE },
    ]);
    if (!("audio" in resHttp)) throw new Error("expected audio result");
    expect(CLIENT_02760_MP3_RE.test(resHttp.audio)).toBe(true);

    // (b) NDJSON body code 45000030 on seed-tts-2.0 -> also falls back to V1 + mars speaker
    const ndjsonAttempts: Array<{ resourceId: string; speaker: string }> = [];
    const resNdjson = await runSpeech(
      {
        base: DOUBAO_FLASH,
        key,
        doubao: {
          provider: "doubao",
          auth_mode: "api-key",
          app_id: "",
          access_token: key,
          endpoint: "",
          stream_endpoint: "",
          stream_resource_id: "",
        },
      },
      { model: "bigmodel", voice: "zh_male_m191_uranus_bigtts" },
      "tts",
      { text: "JSON 行内 45000030 自动回退" },
      AbortSignal.timeout(5_000),
      async (_url, headers, body) => {
        const parsed = JSON.parse(body.toString("utf8"));
        ndjsonAttempts.push({ resourceId: headers["X-Api-Resource-Id"], speaker: parsed.req_params.speaker });
        if (headers["X-Api-Resource-Id"] === DOUBAO_TTS_RESOURCE_V2) {
          return {
            status: 200,
            type: "application/json",
            data: ndjsonLines([{ code: 45000030, message: "resource not granted" }]),
          };
        }
        return {
          status: 200,
          type: "audio/mpeg",
          data: SAMPLE_MPEG2_FRAME,
        };
      },
    );

    expect(ndjsonAttempts).toEqual([
      { resourceId: DOUBAO_TTS_RESOURCE_V2, speaker: "zh_male_m191_uranus_bigtts" },
      { resourceId: DOUBAO_TTS_RESOURCE_V1, speaker: FALLBACK_DOUBAO_TTS_V1_VOICE },
    ]);
    if (!("audio" in resNdjson)) throw new Error("expected audio result");
    expect(CLIENT_02760_MP3_RE.test(resNdjson.audio)).toBe(true);
  });

  test("7. #6651 Per-channel concurrency (4 TTS + 2 ASR), 60+ continuous sentences, and cross-minute rollover while active > 0", async () => {
    const {
      _resetVoiceModelQuotasForTest,
      handleVoiceModels,
      VOICE_CHANNEL_LIMITS,
      VOICE_MAX_GLOBAL_INFLIGHT,
    } = await import("./voice-models.js");

    expect(VOICE_CHANNEL_LIMITS).toEqual({
      grok: { maxActive: 1, maxPerMin: 3 },
      asr: { maxActive: 2, maxPerMin: 45 },
      tts: { maxActive: 4, maxPerMin: 90 },
    });
    expect(VOICE_MAX_GLOBAL_INFLIGHT).toBe(32);

    // Ensure both ASR and TTS bindings are enabled on ownerNetworkId
    const currentPanel = await api(ownerToken, "GET", "models");
    const doubaoSrc = currentPanel.data.sources.find((s: any) => s.id === "doubao");
    const ttsRevision = currentPanel.data.tts.revision;
    const enableAsr = await api(ownerToken, "PUT", "models", {
      channel: "asr",
      action: "enable",
      source: "doubao",
      source_revision: doubaoSrc.revision,
      model: "bigmodel",
      revision: currentPanel.data.asr?.revision ?? null,
      audience: "members",
      user_ids: [],
    });
    expect(enableAsr.status).toBe(200);
    const asrRevision = enableAsr.data.asr.revision;

    // Minimal valid 16kHz 16-bit mono PCM WAV (44-byte header + 320 bytes = 10ms)
    const pcmLen = 320;
    const wav = Buffer.alloc(44 + pcmLen);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(36 + pcmLen, 4);
    wav.write("WAVEfmt ", 8, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24);
    wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(pcmLen, 40);
    const wavB64 = wav.toString("base64");

    let fakeNow = 1_700_000_000_000;
    _resetVoiceModelQuotasForTest(() => fakeNow);
    const caller = { networkId: ownerNetworkId, userId: memberUserId };

    const makeTtsReq = (text: string) =>
      new Request("https://hub.example/api/voice/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "tts", revision: ttsRevision, text }),
      });
    const makeAsrReq = () =>
      new Request("https://hub.example/api/voice/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "asr", revision: asrRevision, audio: wavB64 }),
      });

    // (a) 4 concurrent TTS + 2 concurrent ASR for the SAME user ALL succeed simultaneously;
    //     5th concurrent TTS and 3rd concurrent ASR get 429.
    const ttsGates: Array<() => void> = [];
    const asrGates: Array<() => void> = [];
    const startHeldTts = (idx: number) =>
      handleVoiceModels(makeTtsReq(`并发第${idx}句`), caller, async () => {
        await new Promise<void>(r => { ttsGates.push(r); });
        return { status: 200, type: "audio/mpeg", data: SAMPLE_ID3_MP3 };
      });
    const startHeldAsr = () =>
      handleVoiceModels(makeAsrReq(), caller, async () => {
        await new Promise<void>(r => { asrGates.push(r); });
        return {
          status: 200,
          apiStatus: "20000000",
          type: "application/json",
          data: Buffer.from(JSON.stringify({ result: { text: "继续说" } })),
        };
      });

    const inflightTts = [1, 2, 3, 4].map(startHeldTts);
    const inflightAsr = [1, 2].map(startHeldAsr);
    while (ttsGates.length < 4 || asrGates.length < 2) {
      await new Promise(r => setTimeout(r, 5));
    }

    const fifthTts = await handleVoiceModels(makeTtsReq("第5并发应限流"), caller, async () => ({
      status: 200, type: "audio/mpeg", data: SAMPLE_ID3_MP3,
    }));
    expect(fifthTts.status).toBe(429);

    const thirdAsr = await handleVoiceModels(makeAsrReq(), caller, async () => ({
      status: 200, apiStatus: "20000000", type: "application/json",
      data: Buffer.from(JSON.stringify({ result: { text: "超并发" } })),
    }));
    expect(thirdAsr.status).toBe(429);

    for (const g of ttsGates) g();
    for (const g of asrGates) g();
    for (const r of await Promise.all([...inflightTts, ...inflightAsr])) {
      expect(r.status).toBe(200);
    }

    // (b) 60 continuous streaming sentences within 1 minute produce ZERO 429s (previous 20/min cliff is gone).
    for (let i = 0; i < 60; i++) {
      const r = await handleVoiceModels(makeTtsReq(`连续播报第${i}句`), caller, async () => ({
        status: 200, type: "audio/mpeg", data: SAMPLE_ID3_MP3,
      }));
      expect(r.status).toBe(200);
    }

    // Fill up to 89 total in minute 1 (4 + 60 = 64 done so far -> run 25 more = 89).
    for (let i = 0; i < 25; i++) {
      const r = await handleVoiceModels(makeTtsReq(`填充配额${i}`), caller, async () => ({
        status: 200, type: "audio/mpeg", data: SAMPLE_ID3_MP3,
      }));
      expect(r.status).toBe(200);
    }

    // (c) Cross-minute rollover while activeCount > 0:
    //     Hold the 90th request in-flight, confirm 91st inside minute 1 gets 429,
    //     then advance clock by 60_001ms while 90th is STILL in-flight -> next request MUST reset window & succeed!
    let releaseBoundaryReq!: () => void;
    let boundaryEntered = false;
    const req90Promise = handleVoiceModels(makeTtsReq("跨分钟边界在途第90句"), caller, async () => {
      boundaryEntered = true;
      await new Promise<void>(r => { releaseBoundaryReq = r; });
      return { status: 200, type: "audio/mpeg", data: SAMPLE_ID3_MP3 };
    });
    while (!boundaryEntered) await new Promise(r => setTimeout(r, 5));

    // Still inside minute 1 (count === 90) -> 429
    const blocked91 = await handleVoiceModels(makeTtsReq("第91句仍在旧窗口"), caller, async () => ({
      status: 200, type: "audio/mpeg", data: SAMPLE_ID3_MP3,
    }));
    expect(blocked91.status).toBe(429);

    // Advance past 60s boundary WHILE req90 is STILL active (activeCount === 1)
    fakeNow += 60_001;
    const afterRollover = await handleVoiceModels(makeTtsReq("跨分钟窗口立即恢复"), caller, async () => ({
      status: 200, type: "audio/mpeg", data: SAMPLE_ID3_MP3,
    }));
    expect(afterRollover.status).toBe(200);

    releaseBoundaryReq();
    expect((await req90Promise).status).toBe(200);

    _resetVoiceModelQuotasForTest();
  });

  test("8. #6651 Bounded TLS Keep-Alive agent pool (by origin+pinnedIp) & single stale-socket retry on ECONNRESET", async () => {
    const { EventEmitter } = await import("node:events");
    const {
      _resetVoiceUpstreamAgentsForTest,
      getVoiceUpstreamKeepAliveAgent,
      isRetryableStaleSocketError,
      postHttpsWithKeepAliveRetry,
    } = await import("./voice-upstream.js");

    _resetVoiceUpstreamAgentsForTest();

    // (a) Agent reuse per (origin, pinnedIp, family), isolation across IPs, and bounded 16-entry LRU eviction
    const a1 = getVoiceUpstreamKeepAliveAgent("https://openspeech.bytedance.com", "203.0.113.10", 4);
    const a2 = getVoiceUpstreamKeepAliveAgent("https://openspeech.bytedance.com", "203.0.113.10", 4);
    const diffIp = getVoiceUpstreamKeepAliveAgent("https://openspeech.bytedance.com", "203.0.113.11", 4);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(diffIp);
    expect((a1 as any).keepAlive).toBe(true);
    expect(a1.maxSockets).toBe(8);
    expect(a1.maxFreeSockets).toBe(4);

    for (let i = 0; i < 16; i++) {
      getVoiceUpstreamKeepAliveAgent(`https://voice-${i}.example.com`, `198.51.100.${i + 1}`, 4);
    }
    const a3 = getVoiceUpstreamKeepAliveAgent("https://openspeech.bytedance.com", "203.0.113.10", 4);
    expect(a3).not.toBe(a1);

    // (b) Error classification
    expect(isRetryableStaleSocketError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toBe(true);
    expect(isRetryableStaleSocketError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).toBe(true);
    expect(isRetryableStaleSocketError(new Error("socket hang up"))).toBe(true);
    expect(isRetryableStaleSocketError(Object.assign(new Error("cert invalid"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }))).toBe(false);

    // (c) Stale pooled socket ECONNRESET before response headers transparently retries ONCE with fresh connection (agent: false)
    const seenAgents: Array<unknown> = [];
    const mockReqFn = ((_url: any, opts: any, cb: any) => {
      seenAgents.push(opts.agent);
      expect(opts.rejectUnauthorized).toBe(true);
      expect(opts.minVersion).toBe("TLSv1.2");
      expect(typeof opts.lookup).toBe("function");
      const reqEmitter: any = new EventEmitter();
      reqEmitter.destroy = () => {};
      reqEmitter.end = () => {
        if (seenAgents.length === 1) {
          queueMicrotask(() => {
            reqEmitter.emit("error", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
          });
        } else {
          queueMicrotask(() => {
            const resEmitter: any = new EventEmitter();
            resEmitter.statusCode = 200;
            resEmitter.headers = { "content-type": "audio/mpeg", "x-api-status-code": "20000000" };
            resEmitter.destroy = () => {};
            cb(resEmitter);
            resEmitter.emit("data", SAMPLE_ID3_MP3);
            resEmitter.emit("end");
          });
        }
      };
      return reqEmitter;
    }) as any;

    const retryOk = await postHttpsWithKeepAliveRetry(
      new URL("https://openspeech.bytedance.com/api/v3/tts/unidirectional"),
      { address: "203.0.113.10", family: 4 },
      { "Content-Type": "application/json" },
      Buffer.from("{}"),
      AbortSignal.timeout(5_000),
      6 * 1024 * 1024,
      mockReqFn,
    );
    expect(seenAgents.length).toBe(2);
    expect(seenAgents[0]).not.toBe(false);
    expect(seenAgents[1]).toBe(false);
    expect(retryOk.status).toBe(200);
    expect(retryOk.data.equals(SAMPLE_ID3_MP3)).toBe(true);

    // (d) No retry if error occurs AFTER response headers arrived (mid-body reset)
    let afterHeaderCalls = 0;
    const midBodyFailReqFn = ((_url: any, _opts: any, cb: any) => {
      afterHeaderCalls++;
      const reqEmitter: any = new EventEmitter();
      reqEmitter.destroy = () => {};
      reqEmitter.end = () => {
        queueMicrotask(() => {
          const resEmitter: any = new EventEmitter();
          resEmitter.statusCode = 200;
          resEmitter.headers = { "content-type": "audio/mpeg" };
          resEmitter.destroy = () => {};
          cb(resEmitter);
          resEmitter.emit("error", Object.assign(new Error("mid-stream ECONNRESET"), { code: "ECONNRESET" }));
        });
      };
      return reqEmitter;
    }) as any;

    await expect(
      postHttpsWithKeepAliveRetry(
        new URL("https://openspeech.bytedance.com/api/v3/tts/unidirectional"),
        { address: "203.0.113.10", family: 4 },
        { "Content-Type": "application/json" },
        Buffer.from("{}"),
        AbortSignal.timeout(5_000),
        6 * 1024 * 1024,
        midBodyFailReqFn,
      ),
    ).rejects.toThrow("mid-stream ECONNRESET");
    expect(afterHeaderCalls).toBe(1);

    _resetVoiceUpstreamAgentsForTest();
  });
});
