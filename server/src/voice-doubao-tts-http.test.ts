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

    // Auto routing under model="bigmodel":
    expect(resolveDoubaoTtsResourceIds("bigmodel", "zh_female_vv_uranus_bigtts")).toEqual([DOUBAO_TTS_RESOURCE_V2]);
    expect(resolveDoubaoTtsResourceIds("bigmodel", "zh_male_m191_uranus_bigtts")).toEqual([DOUBAO_TTS_RESOURCE_V2]);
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
});
