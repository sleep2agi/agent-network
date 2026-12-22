import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-voice-asr-http-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");
process.env.ANET_HUB_SECRET_VAULT_KEY = "cd".repeat(32);

let hubServer: ReturnType<typeof Bun.serve>;
let base = "";

let globalAdminToken = "";
let globalAdminNetworkId = "";
let ownerToken = "";
let ownerNetworkId = "";
let memberToken = "";
let viewerToken = "";
let outsiderToken = "";
let outsiderNetworkId = "";
let nodeToken = "";

beforeAll(async () => {
  const { db } = await import("./db.js");
  const { addNetworkMember, createNetworkTokenForNode, register } = await import("./auth.js");
  const suffix = Date.now();

  const first = register(`voice_boot_${suffix}`, "VoiceBoot-Strong-1!", undefined, "boot");
  expect(first.ok).toBe(true);
  globalAdminToken = first.token!;
  globalAdminNetworkId = first.network_id!;

  const owner = register(`voice_owner_${suffix}`, "VoiceOwner-Strong-1!", undefined, "owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  ownerNetworkId = owner.network_id!;

  const member = register(`voice_member_${suffix}`, "VoiceMember-Strong-1!", undefined, "member");
  expect(member.ok).toBe(true);
  memberToken = member.token!;
  const memberUserId = db.get<{ user_id: string }>(
    "SELECT user_id FROM users WHERE username = ?1",
    `voice_member_${suffix}`,
  )!.user_id;
  addNetworkMember(ownerNetworkId, memberUserId, "member");

  const viewer = register(`voice_viewer_${suffix}`, "VoiceViewer-Strong-1!", undefined, "viewer");
  expect(viewer.ok).toBe(true);
  viewerToken = viewer.token!;
  const viewerUserId = db.get<{ user_id: string }>(
    "SELECT user_id FROM users WHERE username = ?1",
    `voice_viewer_${suffix}`,
  )!.user_id;
  addNetworkMember(ownerNetworkId, viewerUserId, "viewer");

  const outsider = register(`voice_outsider_${suffix}`, "VoiceOutsider-Strong-1!", undefined, "outsider");
  expect(outsider.ok).toBe(true);
  outsiderToken = outsider.token!;
  outsiderNetworkId = outsider.network_id!;

  const ownerUserId = db.get<{ user_id: string }>(
    "SELECT user_id FROM users WHERE username = ?1",
    `voice_owner_${suffix}`,
  )!.user_id;
  const minted = createNetworkTokenForNode(ownerUserId, ownerNetworkId, "voice-test-node");
  expect(minted.ok).toBe(true);
  nodeToken = minted.token!;

  const mod = await import("./server.js");
  hubServer = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hubServer.port}`;
}, 30_000);

afterAll(() => {
  try { hubServer?.stop(true); } catch {}
  try { rmSync(PRIVATE_DB_DIR, { recursive: true, force: true }); } catch {}
});

describe("Hub /api/voice/* key distribution HTTP endpoints (#5653)", () => {
  test("rejects unauthenticated callers (401) and node tokens (403)", async () => {
    const r401 = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`);
    expect(r401.status).toBe(401);

    const rCreds401 = await fetch(`${base}/api/voice/credentials?network_id=${ownerNetworkId}`);
    expect(rCreds401.status).toBe(401);

    const rNodeGet = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${nodeToken}` },
    });
    expect(rNodeGet.status).toBe(403);

    const rNodeCreds = await fetch(`${base}/api/voice/credentials?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${nodeToken}` },
    });
    expect(rNodeCreds.status).toBe(403);
  });

  test("owner saves key once, member receives key via /api/voice/credentials, outsider is isolated", async () => {
    const apiKey = "volc-http-secret-key-8899";

    const initial = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({
      ok: true,
      network_id: ownerNetworkId,
      enabled: false,
      configured: false,
      mode: "hub-key",
      can_manage: true,
      vault_ready: true,
    });

    // Member cannot write
    const memberPut = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${memberToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, api_key: apiKey }),
    });
    expect(memberPut.status).toBe(403);

    // Owner writes encrypted config
    const ownerPut = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        api_key: apiKey,
        stream_resource_id: "volc.bigasr.sauc.duration",
      }),
    });
    expect(ownerPut.status).toBe(200);
    const putBody = await ownerPut.json() as any;
    expect(putBody).toMatchObject({
      ok: true,
      network_id: ownerNetworkId,
      enabled: true,
      configured: true,
      mode: "hub-key",
      provider: "doubao",
      auth_mode: "api-key",
      key_hint: "…8899",
      stream_resource_id: "volc.bigasr.sauc.duration",
      can_manage: true,
    });
    expect(JSON.stringify(putBody)).not.toContain(apiKey);

    // Isolated from /api/secrets catalog
    const secretsRes = await fetch(`${base}/api/secrets?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(secretsRes.status).toBe(200);
    expect((await secretsRes.json() as any).keys).toEqual([]);

    // Plain member reads non-secret config (no plaintext in /api/voice/config)
    const memberGet = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memberGet.status).toBe(200);
    const memberGetBody = await memberGet.json() as any;
    expect(memberGetBody).toMatchObject({
      ok: true,
      network_id: ownerNetworkId,
      enabled: true,
      configured: true,
      mode: "hub-key",
      can_manage: false,
      key_hint: "…8899",
    });
    expect(JSON.stringify(memberGetBody)).not.toContain(apiKey);

    // Plain member fetches credentials via /api/voice/credentials (no-store)
    const memberCreds = await fetch(`${base}/api/voice/credentials?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memberCreds.status).toBe(200);
    expect(memberCreds.headers.get("cache-control")).toBe("no-store");
    expect(await memberCreds.json()).toMatchObject({
      ok: true,
      network_id: ownerNetworkId,
      enabled: true,
      configured: true,
      mode: "hub-key",
      provider: "doubao",
      credentials: {
        auth_mode: "api-key",
        app_id: "",
        access_token: apiKey,
        endpoint: "",
        stream_endpoint: "",
        stream_resource_id: "volc.bigasr.sauc.duration",
      },
    });

    // Issuance is audited with actor + network and NEVER records the secret key
    const { db } = await import("./db.js");
    const issueAudits = db.all<any>(
      "SELECT user_id, username, action, target_id, detail, network_id FROM audit_log WHERE action = 'voice_credentials.issue' AND network_id = ?1",
      ownerNetworkId,
    );
    expect(issueAudits.length).toBeGreaterThanOrEqual(1);
    expect(issueAudits[0].username).toContain("voice_member_");
    expect(JSON.stringify(issueAudits)).not.toContain(apiKey);

    // Read-only viewer gets can_use=false on /api/voice/config and 403 on /api/voice/credentials
    const viewerCfg = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerCfg.status).toBe(200);
    expect(await viewerCfg.json()).toMatchObject({ ok: true, can_use: false, can_manage: false });

    const viewerCreds = await fetch(`${base}/api/voice/credentials?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerCreds.status).toBe(403);
    expect(await viewerCreds.json()).toMatchObject({ ok: false, error: "voice_viewer_forbidden" });

    // Network deletion guard recognizes network_voice_configs as network content
    const { countNetworkContents } = await import("./auth.js");
    expect(countNetworkContents(ownerNetworkId).network_voice_configs).toBe(1);

    // Outsider cannot read config or fetch credentials of owner's network
    const outGet = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    expect(outGet.status).toBe(403);
    const outCreds = await fetch(`${base}/api/voice/credentials?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    expect(outCreds.status).toBe(403);

    // Outsider's own network stays unconfigured
    const outOwn = await fetch(`${base}/api/voice/credentials?network_id=${outsiderNetworkId}`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    expect(outOwn.status).toBe(409);
  });

  test("toggle disabled revokes issuance, app-token mode & delete work, single-network global admin resolves", async () => {
    // Owner toggles disabled without re-sending key
    const disableRes = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(await disableRes.json()).toMatchObject({ ok: true, enabled: false, configured: true });

    const disabledCreds = await fetch(`${base}/api/voice/credentials?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(disabledCreds.status).toBe(409);

    // Owner switches to legacy app-token mode
    const appTokPut = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        auth_mode: "app-token",
        app_id: "app-5653",
        access_token: "access-token-5653",
        endpoint: "https://asr.example/flash",
        stream_endpoint: "wss://asr.example/sauc",
      }),
    });
    expect(appTokPut.status).toBe(200);
    expect(await appTokPut.json()).toMatchObject({
      ok: true,
      auth_mode: "app-token",
      app_id: "app-5653",
      key_hint: "…5653",
      endpoint: "https://asr.example/flash",
      stream_endpoint: "wss://asr.example/sauc",
    });

    const appTokCreds = await fetch(`${base}/api/voice/credentials?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(appTokCreds.status).toBe(200);
    expect(await appTokCreds.json()).toMatchObject({
      ok: true,
      credentials: {
        auth_mode: "app-token",
        app_id: "app-5653",
        access_token: "access-token-5653",
        endpoint: "https://asr.example/flash",
        stream_endpoint: "wss://asr.example/sauc",
      },
    });

    // Member cannot DELETE; owner can DELETE
    const memberDel = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(memberDel.status).toBe(403);

    const ownerDel = await fetch(`${base}/api/voice/config?network_id=${ownerNetworkId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(ownerDel.status).toBe(200);
    expect(await ownerDel.json()).toMatchObject({ ok: true, enabled: false, configured: false, key_hint: "" });

    const afterDelCreds = await fetch(`${base}/api/voice/credentials?network_id=${ownerNetworkId}`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(afterDelCreds.status).toBe(409);

    // Single-network global Hub admin resolves without ?network_id
    const adminNoParam = await fetch(`${base}/api/voice/config`, {
      headers: { Authorization: `Bearer ${globalAdminToken}` },
    });
    expect(adminNoParam.status).toBe(200);
    expect(await adminNoParam.json()).toMatchObject({
      ok: true,
      network_id: globalAdminNetworkId,
      can_manage: true,
    });
  });
});

describe("Hub voice models and per-person access (#6379)", () => {
  async function call(token: string, method = "GET", body?: object, resource = "models") {
    const r = await fetch(base + "/api/voice/" + resource + "?network_id=" + ownerNetworkId, {
      method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, cache: r.headers.get("cache-control"), data: await r.json() as any };
  }

  function wav() {
    const b = Buffer.alloc(364);
    b.write("RIFF"); b.writeUInt32LE(356, 4); b.write("WAVEfmt ", 8);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
    b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32);
    b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(320, 40);
    return b.toString("base64");
  }

  const send = (body: object) => new Request("https://hub.example/api/voice/models", {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  });

  test("selected members can dictate without a reusable key, with atomic setup, pause and revision checks", async () => {
    const { handleVoiceModels } = await import("./voice-models.js");
    const { db } = await import("./db.js");
    for (const token of [memberToken, viewerToken, nodeToken, outsiderToken]) {
      expect((await call(token)).status).toBe(403);
      expect((await call(token, "PUT", {})).status).toBe(403);
    }
    const { data, cache } = await call(ownerToken);
    expect(cache).toBe("no-store");
    expect(data.members).toHaveLength(1);
    const userId = data.members[0].user_id;
    const caller = { networkId: ownerNetworkId, userId };
    const key = "fixture-only-doubao-6379";
    const grant = { channel: "asr", action: "enable", source: "doubao", model: "bigmodel", revision: null,
      api_key: key, audience: "selected", user_ids: [userId] };
    expect((await call(ownerToken, "PUT", { ...grant, user_ids: ["unrelated"] })).status).toBe(400);
    expect((await call(ownerToken, "PUT", { ...grant, model: "unknown" })).status).toBe(409);
    expect((await call(memberToken, "GET", undefined, "credentials")).status).toBe(409);
    const saved = await call(ownerToken, "PUT", grant);
    expect(saved.status).toBe(200);
    expect(JSON.stringify(saved)).not.toContain(key);
    const revision = saved.data.asr.revision;
    expect((await call(ownerToken, "PUT", grant)).status).toBe(409);
    const status = (await call(memberToken, "GET", undefined, "config")).data;
    expect(status).toMatchObject({ can_use: false, speech: { asr: { available: true, model: "bigmodel", revision }, tts: null } });
    expect(JSON.stringify(status)).not.toContain(userId);
    expect((await call(viewerToken, "GET", undefined, "config")).data.speech.asr).toEqual({ available: false });
    expect((await call(memberToken, "GET", undefined, "credentials")).status).toBe(403);
    const input = { channel: "asr", revision, audio: wav() };
    for (const token of [viewerToken, outsiderToken, nodeToken]) expect((await call(token, "POST", input)).status).toBe(403);
    expect((await call(memberToken, "POST", { ...input, audio: "not-a-wav" })).status).toBe(400);
    expect((await call(memberToken, "POST", { ...input, url: "https://invalid.example" })).status).toBe(400);
    expect((await call(memberToken, "POST", { ...input, revision: "stale" })).status).toBe(409);
    const rsp = await handleVoiceModels(send(input), caller, async (url, headers, body) => {
      expect(url.hostname).toBe("openspeech.bytedance.com");
      expect(headers["X-Api-Key"] === key).toBe(true);
      expect(JSON.parse(body.toString()).audio.data).toBe(input.audio);
      return { status: 200, apiStatus: "20000000", type: "application/json", data: Buffer.from('{"result":{"text":"测试语音草稿"}}') };
    });
    expect(await rsp.json()).toMatchObject({ ok: true, text: "测试语音草稿", revision });
    const late = await handleVoiceModels(send(input), caller, async () => {
      const pause = await call(ownerToken, "PUT", { channel: "asr", revision, action: "pause" });
      expect(pause.status).toBe(200);
      return { status: 200, apiStatus: "20000000", type: "application/json", data: Buffer.from('{"result":{"text":"late"}}') };
    });
    expect(late.status).toBe(403);
    expect((await call(memberToken, "POST", input)).status).toBe(403);
    expect((await call(memberToken, "GET", undefined, "credentials")).status).toBe(403);
    const paused = (await call(ownerToken)).data;
    const rotation = { ...grant, revision: paused.asr.revision, api_key: "fixture-new-doubao-key" };
    expect((await call(ownerToken, "PUT", { ...rotation, replace_doubao_revision: "stale" })).status).toBe(409);
    const rotated = await call(ownerToken, "PUT", { ...rotation, replace_doubao_revision: paused.doubao_revision });
    expect(rotated.status).toBe(200);
    expect((await call(memberToken, "GET", undefined, "credentials")).status).toBe(403);
    const silent = await handleVoiceModels(send({ ...input, revision: rotated.data.asr.revision }), caller, async (_url, headers) => {
      expect(headers["X-Api-Key"] === rotation.api_key).toBe(true);
      return { status: 400, apiStatus: "45000002", type: "application/json", data: Buffer.alloc(0) };
    });
    expect(silent.status).toBe(422);
    expect(await silent.json()).toMatchObject({ error: "no_speech" });
    const stored = JSON.stringify(db.all("SELECT * FROM network_voice_models WHERE network_id=?1", ownerNetworkId));
    for (const text of [key, rotation.api_key, input.audio, "测试语音草稿"]) expect(stored).not.toContain(text);
  });


  test("Grok Voice issues a short no-store grant only for the selected human and the current Provider revision", async () => {
    const { handleVoiceModels } = await import("./voice-models.js");
    const { putHubProvider } = await import("./hub-provider-config.js");
    const { db } = await import("./db.js");
    const { mintGrokVoice } = await import("./voice-upstream.js");
    const owner = db.get<{ user_id: string }>("SELECT user_id FROM network_members WHERE network_id=?1 AND role='owner'", ownerNetworkId)!;
    const actor = { networkId: ownerNetworkId, userId: owner.user_id, isNode: false };
    const key = "fixture-only-voice-permanent";
    const provider = { id: "voice-x", label: "Grok", enabled: true, protocol: "openai-responses",
      baseUrl: "https://api.grok.com/v1", models: ["grok-voice-3.0", "grok-text"], key };
    expect(putHubProvider(actor, 0, provider).ok).toBe(true);
    expect(putHubProvider(actor, 0, { ...provider, id: "other-x", baseUrl: "https://api.openai.com/v1" }).ok).toBe(true);
    const { data: panel } = await call(ownerToken);
    expect(panel.grok_voice_v1).toBe(true);
    expect(panel.grok).toBeNull();
    expect(panel.grok_sources).toHaveLength(1);
    const src = panel.grok_sources[0];
    expect(src.models).toEqual(["grok-voice-3.0"]);
    expect(panel.sources.some((s: any) => s.id === src.id)).toBe(false);
    const caller = { networkId: ownerNetworkId, userId: panel.members[0].user_id };
    const grant = { action: "enable", channel: "grok", revision: null, source: src.id, source_revision: src.revision,
      audience: "selected", user_ids: [caller.userId], model: src.models[0] };
    const other = panel.sources.find((s: any) => s.id === "provider:other-x");
    expect((await call(ownerToken, "PUT", { ...grant, source: other.id, source_revision: other.revision })).status).toBe(409);
    expect((await call(ownerToken, "PUT", { ...grant, model: "grok-text" })).status).toBe(400);
    expect((await call(memberToken, "PUT", grant)).status).toBe(403);
    const enabled = (await call(ownerToken, "PUT", grant)).data;
    expect(JSON.stringify(enabled)).not.toContain(key);
    const input = { channel: "grok", revision: enabled.grok.revision };
    const speech = (await call(memberToken, "GET", undefined, "config")).data.speech;
    expect(speech.grok).toMatchObject({ available: true, revision: input.revision, model: grant.model, host: "api.grok.com" });
    expect(JSON.stringify(speech)).not.toContain(key);
    for (const token of [viewerToken, outsiderToken, nodeToken]) {
      expect((await call(token, "POST", input)).status).toBe(403);
    }
    expect((await call(memberToken, "POST", { ...input, url: "https://other.invalid" })).status).toBe(400);
    expect((await call(memberToken, "POST", { ...input, revision: "old" })).status).toBe(409);
    const payload = { value: "fixture-ephemeral-0123456789", expires_at: Math.floor(Date.now() / 1000) + 60 };
    const response = (data = payload, status = 200) => ({ status, type: "application/json", data: Buffer.from(JSON.stringify(data)) });
    const issued = await handleVoiceModels(send(input), caller, async (url, headers, body) => {
      expect(url.href).toBe("https://api.grok.com/v1/realtime/client_secrets");
      expect(headers.Authorization).toBe("Bearer " + key);
      expect(JSON.parse(body.toString())).toEqual({ expires_after: { seconds: 60 } });
      expect((await handleVoiceModels(send(input), caller, async () => response())).status).toBe(429);
      return response();
    });
    expect(issued.headers.get("cache-control")).toBe("no-store");
    expect(await issued.json()).toEqual({ ok: true, network_id: ownerNetworkId, ...input,
      client_secret: payload.value, expires_at: payload.expires_at });
    const rejected = await handleVoiceModels(send(input), caller, async () => response({ ...payload, value: key }));
    expect(rejected.status).toBe(502);
    expect(await rejected.text()).not.toContain(key);
    for (const res of [response({ ...payload, expires_at: 0 }), response({ ...payload, expires_at: payload.expires_at + 600 }),
      response({ ...payload, value: "bad protocol input" }), response(payload, 403)]) {
      await expect(mintGrokVoice({ base: provider.baseUrl, key }, new AbortController().signal, async () => res)).rejects.toThrow();
    }
    const late = await handleVoiceModels(send(input), caller, async () => {
      const paused = await call(ownerToken, "PUT", { ...input, action: "pause" });
      expect(paused.data.grok.enabled).toBe(false);
      return response();
    });
    expect(late.status).toBe(403);
    expect(await late.text()).not.toContain(payload.value);
    expect((await call(memberToken, "GET", undefined, "config")).data.speech.grok).toEqual({ available: false });
    const paused = (await call(ownerToken)).data.grok;
    const resumed = (await call(ownerToken, "PUT", { ...grant, revision: paused.revision })).data.grok;
    const updated = { ...input, revision: resumed.revision };
    expect((await call(memberToken, "POST", updated)).status).toBe(429);
    const rotated = await handleVoiceModels(send(updated), actor, async () => {
      expect(putHubProvider(actor, 1, { ...provider, key: "fixture-rotated" }).ok).toBe(true);
      return response();
    });
    expect(rotated.status).toBe(409);
    expect(await rotated.text()).not.toContain(payload.value);
    const stored = JSON.stringify(db.all("SELECT * FROM network_grok_voice WHERE network_id=?1", ownerNetworkId));
    for (const secret of [key, payload.value]) expect(stored).not.toContain(secret);
  });

  test("compatible Provider speech endpoints use the configured model, restrict voice, reject stale credentials", async () => {
    const { handleVoiceModels } = await import("./voice-models.js");
    const { putHubProvider } = await import("./hub-provider-config.js");
    const { db } = await import("./db.js");
    const owner = db.get<{ user_id: string }>("SELECT user_id FROM network_members WHERE network_id=?1 AND role='owner'", ownerNetworkId)!;
    const actor = { networkId: ownerNetworkId, userId: owner.user_id, isNode: false };
    const key = "fixture-only-voice-provider-key";
    const provider = { id: "speech", label: "Speech", enabled: true, protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1", models: ["transcribe", "synthesize"], key };
    expect(putHubProvider(actor, 0, provider).ok).toBe(true);
    expect(putHubProvider(actor, 0, { ...provider, id: "private", baseUrl: "https://custom.invalid/v1" }).ok).toBe(true);
    const state = (await call(ownerToken)).data;
    const caller = { networkId: ownerNetworkId, userId: state.members[0].user_id };
    const source = state.sources.find((s: any) => s.id === "provider:speech");
    expect(source).toBeDefined();
    expect(state.sources.some((s: any) => s.id === "provider:private")).toBe(false);
    const grant = { action: "enable", source: source.id, source_revision: source.revision, audience: "members", user_ids: [] };
    const grantASR = { ...grant, channel: "asr", model: "transcribe", revision: state.asr?.revision ?? null };
    const enabled = (await call(ownerToken, "PUT", grantASR)).data;
    const asr = { channel: "asr", revision: enabled.asr.revision, audio: wav() };
    const transcript = await handleVoiceModels(send(asr), caller, async (url, headers, body) => {
      expect(url.href).toBe("https://api.openai.com/v1/audio/transcriptions");
      expect(headers.Authorization === "Bearer " + key).toBe(true);
      expect(headers["Content-Type"]).toContain("multipart/form-data");
      expect(body.includes("voice.wav")).toBe(true);
      expect(body.includes("transcribe")).toBe(true);
      return { status: 200, type: "application/json", data: Buffer.from('{"text":"hello"}') };
    });
    expect(await transcript.json()).toMatchObject({ text: "hello" });
    const grantTTS = { ...grant, channel: "tts", model: "synthesize", voice: "alloy", revision: null };
    expect((await call(ownerToken, "PUT", { ...grantTTS, voice: " " })).status).toBe(400);
    expect((await call(ownerToken, "PUT", { ...grantTTS, model: "missing" })).status).toBe(409);
    const adminOnly = (await call(ownerToken, "PUT", { ...grantTTS, audience: "admins" })).data;
    expect((await call(memberToken, "GET", undefined, "config")).data.speech.tts).toEqual({ available: false });
    const memberGrant = (await call(ownerToken, "PUT", { ...grantTTS, revision: adminOnly.tts.revision })).data;
    const tts = { channel: "tts", revision: memberGrant.tts.revision, text: "请朗读这个句子" };
    expect((await call(memberToken, "POST", { ...tts, text: "a".repeat(1201) })).status).toBe(400);
    const mp3 = Buffer.from("ID3fixture");
    const spoken = await handleVoiceModels(send(tts), caller, async (url, headers, body) => {
      expect(url.href).toBe("https://api.openai.com/v1/audio/speech");
      expect(JSON.parse(body.toString())).toEqual({ input: tts.text, model: grantTTS.model, voice: grantTTS.voice, response_format: "mp3" });
      return { status: 200, type: "audio/mpeg", data: mp3 };
    });
    expect(await spoken.json()).toMatchObject({ audio: mp3.toString("base64"), mime: "audio/mpeg" });
    const bad = await handleVoiceModels(send(tts), caller, async () => ({ status: 200, type: "audio/mpeg", data: Buffer.from("ID3" + key) }));
    expect(bad.status).toBe(502);
    expect(await bad.text()).not.toContain(key);
    expect(putHubProvider(actor, 1, { ...provider, key: "fixture-rotated" }).ok).toBe(true);
    expect((await call(memberToken, "POST", tts)).status).toBe(409);
    expect((await call(memberToken, "GET", undefined, "config")).data.speech.tts).toEqual({ available: false });
  });

  test("ASR denoise, wind suppression, speaker filtering options & backwards compatibility (#6634)", async () => {
    const { handleVoiceModels } = await import("./voice-models.js");
    const { db } = await import("./db.js");
    const owner = db.get<{ user_id: string }>("SELECT user_id FROM network_members WHERE network_id=?1 AND role='owner'", ownerNetworkId)!;
    const caller = { networkId: ownerNetworkId, userId: owner.user_id };

    const synthWavB64 = (durationSec: number, fn: (t: number) => number) => {
      const sr = 16000;
      const n = Math.floor(durationSec * sr);
      const b = Buffer.alloc(44 + n * 2);
      b.write("RIFF", 0, "ascii"); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8, "ascii");
      b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
      b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32);
      b.writeUInt16LE(16, 34); b.write("data", 36, "ascii"); b.writeUInt32LE(n * 2, 40);
      for (let i = 0; i < n; i++) {
        const v = Math.max(-1, Math.min(1, fn(i / sr)));
        b.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
      }
      return b.toString("base64");
    };

    // Switch ASR binding back to Doubao so we verify Doubao enable_ddc / show_utterances & utterance RMS filtering
    const panelState = (await call(ownerToken)).data;
    const enableDoubao = await call(ownerToken, "PUT", {
      channel: "asr",
      action: "enable",
      source: "doubao",
      source_revision: panelState.doubao_revision,
      model: "bigmodel",
      revision: panelState.asr?.revision ?? null,
      audience: "members",
      user_ids: [],
    });
    expect(enableDoubao.status).toBe(200);
    const asrRev = enableDoubao.data.asr.revision;

    const windOnlyB64 = synthWavB64(1.2, t => 0.4 * Math.sin(2 * Math.PI * 60 * t));
    const speechPlusWindB64 = synthWavB64(1.2, t => {
      const wind = 0.35 * Math.sin(2 * Math.PI * 60 * t);
      const env = t >= 0.25 && t <= 0.85 ? Math.sin(Math.PI * ((t - 0.25) / 0.6)) : 0;
      const speech = 0.3 * env * (0.65 * Math.sin(2 * Math.PI * 440 * t) + 0.35 * Math.sin(2 * Math.PI * 880 * t));
      return wind + speech;
    });
    const dualSpeakerB64 = synthWavB64(2.6, t => {
      let amp = 0;
      if (t >= 0.2 && t <= 1.1) amp = 0.45 * Math.sin(Math.PI * ((t - 0.2) / 0.9));
      else if (t >= 1.5 && t <= 2.4) amp = 0.06 * Math.sin(Math.PI * ((t - 1.5) / 0.9));
      return amp * (0.65 * Math.sin(2 * Math.PI * 420 * t) + 0.35 * Math.sin(2 * Math.PI * 840 * t));
    });

    // 1. Invalid options rejected with 400 invalid_options; options on TTS rejected with 400 invalid_input
    const badOpt = await handleVoiceModels(
      send({ channel: "asr", revision: asrRev, audio: speechPlusWindB64, options: { min_speech_snr_db: 99 } }),
      caller,
    );
    expect(badOpt.status).toBe(400);
    expect(await badOpt.json()).toEqual({ ok: false, error: "invalid_options" });

    const ttsWithOpt = await handleVoiceModels(
      send({ channel: "tts", revision: "any", text: "hi", options: { denoise_level: "standard" } }),
      caller,
    );
    expect(ttsWithOpt.status).toBe(400);
    expect(await ttsWithOpt.json()).toEqual({ ok: false, error: "invalid_input" });

    // 2. client_speaker_verified=false with primary_speaker_only=true -> 422 speaker_filtered (upstream NOT called)
    let upstreamCalls = 0;
    const filteredSpeaker = await handleVoiceModels(
      send({
        channel: "asr",
        revision: asrRev,
        audio: speechPlusWindB64,
        options: { primary_speaker_only: true, client_speaker_verified: false, client_speaker_score: 0.21 },
      }),
      caller,
      async () => { upstreamCalls++; throw new Error("upstream must not be called"); },
    );
    expect(filteredSpeaker.status).toBe(422);
    expect(await filteredSpeaker.json()).toEqual({ ok: false, error: "speaker_filtered" });
    expect(upstreamCalls).toBe(0);

    // 3. Pure 60Hz wind noise -> 422 no_speech (upstream NOT called)
    const blockedWind = await handleVoiceModels(
      send({ channel: "asr", revision: asrRev, audio: windOnlyB64, options: { denoise_level: "standard" } }),
      caller,
      async () => { upstreamCalls++; throw new Error("upstream must not be called"); },
    );
    expect(blockedWind.status).toBe(422);
    expect(await blockedWind.json()).toEqual({ ok: false, error: "no_speech" });
    expect(upstreamCalls).toBe(0);

    // 4. Speech + 60Hz wind -> high-pass filtered WAV sent to Doubao with enable_ddc & show_utterances + speech_meta returned
    const windPass = await handleVoiceModels(
      send({
        channel: "asr",
        revision: asrRev,
        audio: speechPlusWindB64,
        options: { denoise_level: "standard", primary_speaker_only: true, client_speaker_verified: true, client_speaker_score: 0.91 },
      }),
      caller,
      async (_url, _headers, body) => {
        upstreamCalls++;
        const reqJson = JSON.parse(body.toString("utf8"));
        expect(reqJson.audio.data).not.toBe(speechPlusWindB64); // filtered WAV differs from raw windy input
        expect(Buffer.from(reqJson.audio.data, "base64").toString("ascii", 0, 4)).toBe("RIFF");
        expect(reqJson.request).toMatchObject({
          model_name: "bigmodel",
          enable_itn: true,
          enable_punc: true,
          enable_ddc: true,
          vad_segment: true,
          show_utterances: true,
        });
        return {
          status: 200,
          apiStatus: "20000000",
          type: "application/json",
          data: Buffer.from(JSON.stringify({ result: { text: "户外风噪里的本人指令" } })),
        };
      },
    );
    expect(windPass.status).toBe(200);
    const windPassBody = await windPass.json() as any;
    expect(windPassBody).toMatchObject({
      ok: true,
      text: "户外风噪里的本人指令",
      speech_meta: { primary_speaker_kept: true },
    });
    expect(windPassBody.speech_meta.snr_db).toBeGreaterThanOrEqual(5);
    expect(windPassBody.speech_meta.voiced_ratio).toBeGreaterThan(0.1);
    expect(upstreamCalls).toBe(1);

    // 5. Dual near-field + far-field audio with primary_speaker_only=true keeps only primary speaker utterance
    const dualRes = await handleVoiceModels(
      send({
        channel: "asr",
        revision: asrRev,
        audio: dualSpeakerB64,
        options: { denoise_level: "standard", primary_speaker_only: true },
      }),
      caller,
      async () => ({
        status: 200,
        apiStatus: "20000000",
        type: "application/json",
        data: Buffer.from(JSON.stringify({
          result: {
            text: "确认执行发布。旁边有人闲聊。",
            utterances: [
              { text: "确认执行发布。", start_time: 200, end_time: 1100 },
              { text: "旁边有人闲聊。", start_time: 1500, end_time: 2400 },
            ],
          },
        })),
      }),
    );
    expect(dualRes.status).toBe(200);
    expect(await dualRes.json()).toMatchObject({
      ok: true,
      text: "确认执行发布。",
      speech_meta: { primary_speaker_kept: true },
    });

    // 6. Omitting options preserves 100% legacy behavior (exact raw WAV, no enable_ddc/show_utterances, no speech_meta)
    const legacyRes = await handleVoiceModels(
      send({ channel: "asr", revision: asrRev, audio: wav() }),
      caller,
      async (_url, _headers, body) => {
        const reqJson = JSON.parse(body.toString("utf8"));
        expect(reqJson.audio.data).toBe(wav());
        expect(reqJson.request).toEqual({ model_name: "bigmodel", enable_itn: true, enable_punc: true });
        return {
          status: 200,
          apiStatus: "20000000",
          type: "application/json",
          data: Buffer.from(JSON.stringify({ result: { text: "兼容旧客户端" } })),
        };
      },
    );
    expect(legacyRes.status).toBe(200);
    const legacyBody = await legacyRes.json() as any;
    expect(legacyBody.text).toBe("兼容旧客户端");
    expect(legacyBody.speech_meta).toBeUndefined();
  });
});
