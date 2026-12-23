// #6098 (parent #6097) — Hub Global Provider engineering tests:
// 1. Slash-namespaced `models[]` validation (positive + negative matrix)
// 2. `POST /api/providers/:id/test` real connectivity probe (3 protocols,
//    /models + fallback, persistence, auto-reset on edit, SSRF/TLS, zero leak)
// 3. Unified cross-runtime `hub_provider_bindings` + `GET /api/providers/:id/bindings`
//    drift detection (`in_sync` / `outdated` / `disabled_upstream`)
// 4. `POST /api/providers/:id/sync` controlled concurrent batch sync & key rotation
// 5. Strict auth & cross-network boundaries (utok_, bound atok_, viewer, stranger, ntok_)
// 6. Dual SQLite + PostgreSQL DDL migration compatibility & idempotency

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-hub-prov6098-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");
process.env.ANET_HUB_SECRET_VAULT_KEY ||= "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";

const SECRET_INITIAL = "sk-test-6098-INITIAL-DO-NOT-LEAK-a1b2c3d4";
const SECRET_ROTATED = "sk-test-6098-ROTATED-DO-NOT-LEAK-z9y8x7w6";
const SECRET_ANTHROPIC = "sk-ant-6098-ANTHROPIC-DO-NOT-LEAK-98765432";

let server: ReturnType<typeof Bun.serve>;
let base = "";
let netA = "";
let netB = "";
let ownerUserId = "";
let viewerUserId = "";
let ownerToken = "";
let viewerToken = "";
let strangerToken = "";
let boundAtokA = "";
let nodeTokenA = "";
let ocNodeId1 = "";
let ocNodeAlias1 = "";
let ocNodeToken1 = "";
let ocNodeId2 = "";
let ocNodeAlias2 = "";
let ocNodeToken2 = "";
let daemonId = "";
let daemonTokenId = "";
let daemonAlias = "";

async function httpJson(
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: r.status, body: parsed, text, headers: r.headers };
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  const { register, createNetworkTokenForNode, createToken } = await import("./auth.js");
  const stamp = Date.now();

  const owner = register(`p6098_owner_${stamp}`, "P6098Owner-Strong-1!");
  const viewer = register(`p6098_viewer_${stamp}`, "P6098Viewer-Strong-1!");
  const stranger = register(`p6098_stranger_${stamp}`, "P6098Stranger-Strong-1!");
  expect(owner.ok && viewer.ok && stranger.ok).toBe(true);

  ownerToken = owner.token!;
  viewerToken = viewer.token!;
  strangerToken = stranger.token!;
  netA = owner.network_id!;
  netB = stranger.network_id!;

  ownerUserId = db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", `p6098_owner_${stamp}`)!.user_id;
  viewerUserId = db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", `p6098_viewer_${stamp}`)!.user_id;
  db.run("INSERT INTO network_members (user_id, network_id, role) VALUES (?1, ?2, 'viewer')", [viewerUserId, netA]);

  // Network-bound human `atok_` pinned to netA (user also admin of netB to prove strict pinning).
  db.run("INSERT INTO network_members (user_id, network_id, role) VALUES (?1, ?2, 'admin')", [ownerUserId, netB]);
  const atokRes = createToken(ownerUserId, "p6098-human-atok", netA);
  expect(atokRes.token).toBeTruthy();
  boundAtokA = atokRes.token!;

  // Regular node token (must be rejected on human provider endpoints).
  const ntRes = createNetworkTokenForNode(ownerUserId, netA, `p6098-plain-${stamp}`, `n_p6098_plain_${stamp}`);
  expect(ntRes.ok).toBe(true);
  nodeTokenA = ntRes.token!;

  // Two OpenCode V2 nodes in netA.
  ocNodeId1 = `n_p6098_oc1_${stamp}`;
  ocNodeAlias1 = `p6098-oc1-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, 'opencode-cli', ?4, ?5, ?5)`,
    [ocNodeId1, ocNodeAlias1, netA, ownerUserId, stamp],
  );
  ocNodeToken1 = createNetworkTokenForNode(ownerUserId, netA, ocNodeAlias1, ocNodeId1).token!;

  ocNodeId2 = `n_p6098_oc2_${stamp}`;
  ocNodeAlias2 = `p6098-oc2-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, 'opencode-cli', ?4, ?5, ?5)`,
    [ocNodeId2, ocNodeAlias2, netA, ownerUserId, stamp],
  );
  ocNodeToken2 = createNetworkTokenForNode(ownerUserId, netA, ocNodeAlias2, ocNodeId2).token!;

  // One host_supervisor daemon in netA for Codex bindings.
  daemonId = `n_p6098_daemon_${stamp}`;
  daemonAlias = `p6098-daemon-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, config_snapshot, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?6)`,
    [daemonId, daemonAlias, netA, JSON.stringify({ role: "host_supervisor" }), ownerUserId, stamp],
  );
  daemonTokenId = createNetworkTokenForNode(ownerUserId, netA, daemonAlias, daemonId).token_id!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  const { setHubProviderProbeTransportForTest } = await import("./hub-provider-config.js");
  setHubProviderProbeTransportForTest(null);
});

afterAll(async () => {
  const { clearOpenCodeV2ProviderWaitersForTest } = await import("./opencode-v2-provider-relay.js");
  clearOpenCodeV2ProviderWaitersForTest();
  try { server?.stop(true); } catch {}
  try { rmSync(PRIVATE_DB_DIR, { recursive: true, force: true }); } catch {}
});

describe("#6098 Hub Global Provider engineering foundation", () => {
  test("1. models[] allows valid slash namespaces (org/model) and strictly rejects malformed forms", async () => {
    const { isValidHubProviderModelId } = await import("./hub-provider-config.js");

    const validModels = [
      "anthropic/claude-sonnet-4-5",
      "deepseek/deepseek-chat",
      "qwen/qwen3-coder",
      "meta-llama/llama-3.3-70b-instruct:free",
      "01-ai/yi-lightning",
      "accounts/fireworks/models/deepseek-v3",
      "gpt-5.4",
    ];
    for (const m of validModels) {
      expect(isValidHubProviderModelId(m)).toBe(true);
    }

    const invalidModels: unknown[] = [
      "",
      "/anthropic/claude-sonnet-4-5",
      "anthropic/claude-sonnet-4-5/",
      "anthropic//claude-sonnet-4-5",
      "anthropic/../claude",
      "a..b",
      "anthropic/.hidden",
      "anthropic/-dash",
      "anthropic/claude sonnet",
      "anthropic/claude\nmodel",
      "anthropic/\x00model",
      "a/b/c/d/e",
      `org/${"x".repeat(126)}`,
      123,
    ];
    for (const bad of invalidModels) {
      expect(isValidHubProviderModelId(bad)).toBe(false);
    }

    // End-to-end HTTP PUT /api/providers with slash models succeeds and keeps 12-key legacy projection.
    const putOk = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 0,
      provider: {
        id: "openrouter-main",
        label: "OpenRouter",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://openrouter.ai/api/v1",
        models: ["anthropic/claude-sonnet-4-5", "deepseek/deepseek-chat", "qwen/qwen3-coder"],
        key: SECRET_INITIAL,
      },
    });
    expect(putOk.status).toBe(200);
    expect(putOk.body.ok).toBe(true);
    expect(putOk.body.provider.models).toEqual([
      "anthropic/claude-sonnet-4-5",
      "deepseek/deepseek-chat",
      "qwen/qwen3-coder",
    ]);
    expect(putOk.body.provider.verification).toBe("not_checked");
    expect(putOk.body.provider.compatible_runtimes).toEqual([]);
    // Exact 12-key legacy shape when not_checked (optional verification fields omitted until tested).
    expect(Object.keys(putOk.body.provider).sort()).toEqual([
      "baseUrl", "compatible_runtimes", "credential_present", "enabled", "id", "label",
      "models", "protocol", "revision", "source", "updated_at", "verification",
    ]);
    expect(putOk.text).not.toContain(SECRET_INITIAL);

    // Invalid slash models rejected over HTTP with 400 invalid_hub_provider.
    for (const badModel of ["/leading/slash", "trailing/slash/", "double//slash", "org/../escape", "has space/m"]) {
      const badRes = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
        revision: 0,
        provider: {
          id: "bad-slash",
          label: "Bad",
          enabled: true,
          protocol: "openai-chat-completions",
          baseUrl: "https://openrouter.ai/api/v1",
          models: [badModel],
          key: SECRET_INITIAL,
        },
      });
      expect(badRes.status).toBe(400);
      expect(badRes.body.error).toBe("invalid_hub_provider");
    }
  });

  test("2. POST /api/providers/:id/test probes all 3 protocols with pinned IP, falls back cleanly, persists state, redacts secrets, and resets on edit", async () => {
    const { setHubProviderProbeTransportForTest } = await import("./hub-provider-config.js");
    const { db } = await import("./db.js");

    const seenCalls: Array<{
      url: string;
      method: string;
      auth?: string;
      xApiKey?: string;
      anthropicVersion?: string;
      pinnedIp: string;
      servername: string;
      rejectUnauthorized: boolean;
      minVersion: string;
    }> = [];
    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async (args) => {
        const url = args.url.toString();
        seenCalls.push({
          url,
          method: args.method,
          auth: args.headers.Authorization,
          xApiKey: args.headers["x-api-key"],
          anthropicVersion: args.headers["anthropic-version"],
          pinnedIp: args.pinnedAddress.address,
          servername: args.servername,
          rejectUnauthorized: args.rejectUnauthorized,
          minVersion: args.minVersion,
        });
        if (url === "https://openrouter.ai/api/v1/models") {
          return {
            status: 200,
            bodyText: JSON.stringify({ data: [{ id: "anthropic/claude-sonnet-4-5" }, { id: "qwen/qwen3-coder" }] }),
          };
        }
        return { status: 404, bodyText: "not found" };
      },
    });

    // 2a. OpenAI Chat Completions GET /models -> verified
    const tested = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
    expect(tested.status).toBe(200);
    expect(tested.body.ok).toBe(true);
    expect(tested.body.verification).toBe("verified");
    expect(tested.body.probe).toMatchObject({ reachable: true, endpoint: "/models", http_status: 200, reason: "ok" });
    expect(typeof tested.body.verified_at).toBe("number");
    expect(typeof tested.body.verification_latency_ms).toBe("number");
    expect(tested.body.verification_message).toContain("2 models");
    expect(tested.text).not.toContain(SECRET_INITIAL);
    expect(seenCalls[0]).toEqual({
      url: "https://openrouter.ai/api/v1/models",
      method: "GET",
      auth: `Bearer ${SECRET_INITIAL}`,
      xApiKey: undefined,
      anthropicVersion: undefined,
      pinnedIp: "93.184.216.34",
      servername: "openrouter.ai",
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    });

    // GET /api/providers now reflects persisted verification metadata.
    const listed = await httpJson("GET", `/api/providers?network_id=${netA}`, ownerToken);
    expect(listed.status).toBe(200);
    const orRow = listed.body.providers.find((p: any) => p.id === "openrouter-main");
    expect(orRow.verification).toBe("verified");
    expect(orRow.verified_at).toBe(tested.body.verified_at);
    expect(orRow.verification_message).toBe(tested.body.verification_message);
    expect(orRow.verification_latency_ms).toBe(tested.body.verification_latency_ms);
    expect(listed.text).not.toContain(SECRET_INITIAL);

    // 2b. Editing ONLY label preserves verification === "verified".
    const editLabel = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 1,
      provider: {
        id: "openrouter-main",
        label: "OpenRouter Production",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://openrouter.ai/api/v1",
        models: ["anthropic/claude-sonnet-4-5", "deepseek/deepseek-chat", "qwen/qwen3-coder"],
      },
    });
    expect(editLabel.status).toBe(200);
    expect(editLabel.body.provider.verification).toBe("verified");
    expect(editLabel.body.provider.verified_at).toBe(tested.body.verified_at);

    // 2c. Editing models resets verification -> "not_checked" and clears persisted fields.
    const editModels = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 2,
      provider: {
        id: "openrouter-main",
        label: "OpenRouter Production",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://openrouter.ai/api/v1",
        models: ["anthropic/claude-sonnet-4-5", "qwen/qwen3-coder"],
      },
    });
    expect(editModels.status).toBe(200);
    expect(editModels.body.provider.verification).toBe("not_checked");
    expect(editModels.body.provider.verified_at).toBeUndefined();
    expect(editModels.body.provider.verification_message).toBeUndefined();
    expect(editModels.body.provider.verification_latency_ms).toBeUndefined();

    // 2d. Anthropic protocol: /v1/models -> 404, fallback POST /v1/messages -> 200 (ok_fallback).
    const putAnthro = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 0,
      provider: {
        id: "anthro-compat",
        label: "Anthropic Compat",
        enabled: true,
        protocol: "anthropic-messages",
        baseUrl: "https://api.minimaxi.com/anthropic",
        models: ["MiniMax-M2.5"],
        key: SECRET_ANTHROPIC,
      },
    });
    expect(putAnthro.status).toBe(200);

    seenCalls.length = 0;
    let anthroLookupCalls = 0;
    setHubProviderProbeTransportForTest({
      lookup: async () => {
        anthroLookupCalls++;
        // Simulate live DNS rebinding on any second lookup: must never happen!
        if (anthroLookupCalls > 1) return [{ address: "169.254.169.254", family: 4 }];
        return [{ address: "93.184.216.34", family: 4 }];
      },
      request: async (args) => {
        const url = args.url.toString();
        seenCalls.push({
          url,
          method: args.method,
          auth: args.headers.Authorization,
          xApiKey: args.headers["x-api-key"],
          anthropicVersion: args.headers["anthropic-version"],
          pinnedIp: args.pinnedAddress.address,
          servername: args.servername,
          rejectUnauthorized: args.rejectUnauthorized,
          minVersion: args.minVersion,
        });
        if (url === "https://api.minimaxi.com/anthropic/v1/models") {
          return { status: 404, bodyText: "not implemented" };
        }
        if (url === "https://api.minimaxi.com/anthropic/v1/messages" && args.method === "POST") {
          return { status: 200, bodyText: JSON.stringify({ id: "msg_1", content: [{ type: "text", text: "ok" }] }) };
        }
        return { status: 500, bodyText: "unexpected" };
      },
    });

    const anthroTest = await httpJson("POST", `/api/providers/anthro-compat/test?network_id=${netA}`, ownerToken);
    expect(anthroTest.status).toBe(200);
    expect(anthroTest.body.ok).toBe(true);
    expect(anthroTest.body.verification).toBe("verified");
    expect(anthroTest.body.probe).toMatchObject({ reachable: true, endpoint: "/v1/messages", http_status: 200, reason: "ok_fallback" });
    expect(anthroLookupCalls).toBe(1);
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0].url).toBe("https://api.minimaxi.com/anthropic/v1/models");
    expect(seenCalls[0].xApiKey).toBe(SECRET_ANTHROPIC);
    expect(seenCalls[0].anthropicVersion).toBe("2023-06-01");
    expect(seenCalls[0].pinnedIp).toBe("93.184.216.34");
    expect(seenCalls[1].url).toBe("https://api.minimaxi.com/anthropic/v1/messages");
    expect(seenCalls[1].method).toBe("POST");
    expect(seenCalls[1].pinnedIp).toBe("93.184.216.34");
    expect(anthroTest.text).not.toContain(SECRET_ANTHROPIC);

    // 2e. OpenAI Responses protocol: /models -> 404, fallback POST /responses -> 400 distinguishes payload error; 401 -> auth_fail; secret never leaks.
    const putResp = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 0,
      provider: {
        id: "codex-resp",
        label: "Codex Responses",
        enabled: true,
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-5.4"],
        key: SECRET_INITIAL,
      },
    });
    expect(putResp.status).toBe(200);
    expect(putResp.body.provider.compatible_runtimes).toEqual(["codex-tui"]);

    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async (args) => {
        if (args.url.pathname.endsWith("/models")) return { status: 404, bodyText: "no models" };
        return { status: 400, bodyText: `bad model with key ${SECRET_INITIAL}` };
      },
    });
    const respBadModel = await httpJson("POST", `/api/providers/codex-resp/test?network_id=${netA}`, ownerToken);
    expect(respBadModel.status).toBe(200);
    expect(respBadModel.body.ok).toBe(false);
    expect(respBadModel.body.verification).toBe("failed");
    expect(respBadModel.body.probe).toMatchObject({ reachable: false, endpoint: "/responses", http_status: 400, reason: "endpoint_rejected_payload" });
    expect(respBadModel.text).not.toContain(SECRET_INITIAL);

    // Auth failure (401)
    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () => ({ status: 401, bodyText: `invalid key ${SECRET_INITIAL}` }),
    });
    const resp401 = await httpJson("POST", `/api/providers/codex-resp/test?network_id=${netA}`, ownerToken);
    expect(resp401.status).toBe(200);
    expect(resp401.body.ok).toBe(false);
    expect(resp401.body.verification).toBe("failed");
    expect(resp401.body.probe).toMatchObject({ reachable: false, http_status: 401, reason: "auth_fail" });
    expect(resp401.text).not.toContain(SECRET_INITIAL);
    const dbMsg = db.get<{ verification: string; verification_message: string }>(
      "SELECT verification, verification_message FROM hub_provider_configs WHERE network_id = ?1 AND provider_id = 'codex-resp'",
      netA,
    )!;
    expect(dbMsg.verification).toBe("failed");
    expect(dbMsg.verification_message).not.toContain(SECRET_INITIAL);
  });

  test("3. POST /api/providers/:id/test enforces vendor allowlist, DNS pinning (anti-rebinding), SSRF, TLS env guard, and ignores ANET_HUB_PROVIDER_TEST_ALLOW_PRIVATE", async () => {
    const {
      createPinnedProbeLookup,
      sendPinnedHttpsRequest,
      setHubProviderProbeTransportForTest,
    } = await import("./hub-provider-config.js");
    const { validateHubProviderProbeBaseUrl } = await import("./probe-validate.js");
    const { EventEmitter } = await import("node:events");

    // 3a. All 14 curated preset/official hosts are accepted; lookalikes & non-allowlisted hosts are rejected.
    const officialHosts = [
      "api.openai.com",
      "api.anthropic.com",
      "api.deepseek.com",
      "openrouter.ai",
      "dashscope.aliyuncs.com",
      "dashscope-intl.aliyuncs.com",
      "api.moonshot.cn",
      "api.minimaxi.com",
      "api.minimax.chat",
      "api.minimax.io",
      "open.bigmodel.cn",
      "api.z.ai",
      "api.x.ai",
      "generativelanguage.googleapis.com",
    ];
    for (const h of officialHosts) {
      expect(() => validateHubProviderProbeBaseUrl(`https://${h}/v1`)).not.toThrow();
    }
    for (const bad of [
      "https://evil.example.com/v1",
      "https://attacker.api.openai.com/v1",
      "https://api.openai.com.evil.com/v1",
      "https://api-openai.com/v1",
      "https://93.184.216.34/v1",
    ]) {
      expect(() => validateHubProviderProbeBaseUrl(bad)).toThrow(/probe_host_not_allowlisted/);
    }
    expect(() => validateHubProviderProbeBaseUrl("https://api.openai.com:8443/v1")).toThrow(/probe_base_url_invalid/);

    // 3b. Arbitrary public non-allowlisted host (https://evil.example.com/v1) -> host_not_allowlisted, 0 DNS calls, 0 outbound requests, Vault key NEVER sent!
    const putEvil = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 0,
      provider: {
        id: "custom-unlisted",
        label: "Custom Public Host",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://evil.example.com/v1",
        models: ["custom-m1"],
        key: SECRET_INITIAL,
      },
    });
    expect(putEvil.status).toBe(200);

    let lookupCalls = 0;
    let requestCalls = 0;
    setHubProviderProbeTransportForTest({
      lookup: async () => { lookupCalls++; return [{ address: "93.184.216.34", family: 4 }]; },
      request: async () => { requestCalls++; return { status: 200, bodyText: "{}" }; },
    });
    const resUnlisted = await httpJson("POST", `/api/providers/custom-unlisted/test?network_id=${netA}`, ownerToken);
    expect(resUnlisted.status).toBe(200);
    expect(resUnlisted.body.ok).toBe(false);
    expect(resUnlisted.body.verification).toBe("not_checked");
    expect(resUnlisted.body.probe).toMatchObject({ reachable: false, http_status: null, reason: "host_not_allowlisted" });
    expect(resUnlisted.body.verification_message).toContain("allowlist");
    expect(resUnlisted.text).not.toContain(SECRET_INITIAL);
    expect(lookupCalls).toBe(0);
    expect(requestCalls).toBe(0);

    // 3c. Non-HTTPS (http://) -> ssrf_blocked, 0 requests.
    const putHttp = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 0,
      provider: {
        id: "ssrf-http",
        label: "Insecure HTTP",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "http://api.openai.com/v1",
        models: ["gpt-5.4"],
        key: SECRET_INITIAL,
      },
    });
    expect(putHttp.status).toBe(200);

    const resHttp = await httpJson("POST", `/api/providers/ssrf-http/test?network_id=${netA}`, ownerToken);
    expect(resHttp.status).toBe(200);
    expect(resHttp.body.ok).toBe(false);
    expect(resHttp.body.probe.reason).toBe("ssrf_blocked");
    expect(lookupCalls).toBe(0);
    expect(requestCalls).toBe(0);

    // 3d. Allowlisted host resolving to private/metadata/IPv4-mapped loopback IPs (and dual-record mix) -> ssrf_blocked, 0 connections.
    for (const badAddrs of [
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "10.0.0.1", family: 4 }],
      [{ address: "::ffff:127.0.0.1", family: 6 }],
      [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }],
    ]) {
      setHubProviderProbeTransportForTest({
        lookup: async () => badAddrs,
        request: async () => { requestCalls++; return { status: 200, bodyText: "{}" }; },
      });
      const resPriv = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
      expect(resPriv.status).toBe(200);
      expect(resPriv.body.ok).toBe(false);
      expect(resPriv.body.probe.reason).toBe("ssrf_blocked");
      expect(requestCalls).toBe(0);
    }

    // 3e. Setting legacy ANET_HUB_PROVIDER_TEST_ALLOW_PRIVATE=1 CANNOT bypass private/HTTP/loopback blocking!
    const prevAllowPriv = process.env.ANET_HUB_PROVIDER_TEST_ALLOW_PRIVATE;
    process.env.ANET_HUB_PROVIDER_TEST_ALLOW_PRIVATE = "1";
    try {
      setHubProviderProbeTransportForTest({
        lookup: async () => [{ address: "10.0.0.1", family: 4 }],
        request: async () => { requestCalls++; return { status: 200, bodyText: "{}" }; },
      });
      const resBypassDns = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
      expect(resBypassDns.status).toBe(200);
      expect(resBypassDns.body.ok).toBe(false);
      expect(resBypassDns.body.probe.reason).toBe("ssrf_blocked");
      expect(requestCalls).toBe(0);

      const resBypassHttp = await httpJson("POST", `/api/providers/ssrf-http/test?network_id=${netA}`, ownerToken);
      expect(resBypassHttp.status).toBe(200);
      expect(resBypassHttp.body.ok).toBe(false);
      expect(resBypassHttp.body.probe.reason).toBe("ssrf_blocked");
      expect(requestCalls).toBe(0);
    } finally {
      if (prevAllowPriv === undefined) delete process.env.ANET_HUB_PROVIDER_TEST_ALLOW_PRIVATE;
      else process.env.ANET_HUB_PROVIDER_TEST_ALLOW_PRIVATE = prevAllowPriv;
    }

    // 3f. Pinned lookup callback binds strictly to the validated IP (anti DNS rebinding) and sendPinnedHttpsRequest wires node:https securely.
    let observedLookupCallback: any = null;
    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async (args) => {
        observedLookupCallback = args.lookup;
        return { status: 200, bodyText: JSON.stringify({ data: [] }) };
      },
    });
    const resPinned = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
    expect(resPinned.status).toBe(200);
    expect(resPinned.body.ok).toBe(true);
    expect(typeof observedLookupCallback).toBe("function");

    const singleResolved = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      observedLookupCallback("openrouter.ai", (err: Error | null, address: string, family: number) => {
        if (err) reject(err);
        else resolve({ address, family });
      });
    });
    expect(singleResolved).toEqual({ address: "93.184.216.34", family: 4 });

    const allResolved = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
      observedLookupCallback("openrouter.ai", { all: true }, (err: Error | null, list: Array<{ address: string; family: number }>) => {
        if (err) reject(err);
        else resolve(list);
      });
    });
    expect(allResolved).toEqual([{ address: "93.184.216.34", family: 4 }]);

    const mismatchErr = await new Promise<any>((resolve) => {
      observedLookupCallback("evil.example.com", (err: Error | null) => resolve(err));
    });
    expect(mismatchErr?.code).toBe("ENOTFOUND");

    // Verify sendPinnedHttpsRequest passes pinned lookup, SNI servername, Host header, rejectUnauthorized:true, agent:false.
    let capturedHttpsOpts: any = null;
    const pinnedLookup = createPinnedProbeLookup("api.openai.com", { address: "104.18.7.192", family: 4 });
    const mockHttpsRequest = ((opts: any, cb: (res: any) => void) => {
      capturedHttpsOpts = opts;
      const req = new EventEmitter() as any;
      req.write = () => {};
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter() as any;
        res.statusCode = 200;
        res.destroy = () => {};
        cb(res);
        queueMicrotask(() => {
          res.emit("data", Buffer.from(JSON.stringify({ data: [{ id: "gpt-5.4" }] })));
          res.emit("end");
        });
      };
      return req;
    }) as any;

    const wiredResp = await sendPinnedHttpsRequest({
      url: new URL("https://api.openai.com/v1/models"),
      method: "GET",
      headers: { Authorization: "Bearer test-token", Accept: "application/json" },
      timeoutMs: 2000,
      pinnedAddress: { address: "104.18.7.192", family: 4 },
      lookup: pinnedLookup,
      servername: "api.openai.com",
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    }, mockHttpsRequest);
    expect(wiredResp.status).toBe(200);
    expect(capturedHttpsOpts.protocol).toBe("https:");
    expect(capturedHttpsOpts.hostname).toBe("api.openai.com");
    expect(capturedHttpsOpts.port).toBe(443);
    expect(capturedHttpsOpts.lookup).toBe(pinnedLookup);
    expect(capturedHttpsOpts.family).toBe(4);
    expect(capturedHttpsOpts.servername).toBe("api.openai.com");
    expect(capturedHttpsOpts.rejectUnauthorized).toBe(true);
    expect(capturedHttpsOpts.minVersion).toBe("TLSv1.2");
    expect(capturedHttpsOpts.agent).toBe(false);
    expect(capturedHttpsOpts.headers.Host).toBe("api.openai.com");

    // 3g. 302 redirect -> blocked (never followed).
    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () => ({ status: 302, bodyText: "" }),
    });
    const resRedirect = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
    expect(resRedirect.status).toBe(200);
    expect(resRedirect.body.ok).toBe(false);
    expect(resRedirect.body.probe.reason).toBe("redirect_forbidden");

    // 3h. NODE_TLS_REJECT_UNAUTHORIZED=0 -> refused BEFORE lookup/request.
    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      setHubProviderProbeTransportForTest({
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        request: async () => { requestCalls++; return { status: 200, bodyText: "{}" }; },
      });
      const resTls = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
      expect(resTls.status).toBe(200);
      expect(resTls.body.ok).toBe(false);
      expect(resTls.body.probe.reason).toBe("tls_error");
      expect(requestCalls).toBe(0);
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  test("4. unified hub_provider_bindings ledger tracks OpenCode V2 + Codex daemon, computes drift, and POST /sync rotates keys concurrently", async () => {
    const { bindHubProvider } = await import("./hub-provider-config.js");
    const { ackProviderSnapshot } = await import("./daemon-provider-snapshots.js");
    const { db } = await import("./db.js");

    // Use codex-resp (openai-responses, rev 1) so BOTH OpenCode V2 nodes AND Codex daemon can bind it!
    // 4a. Dispatch to OpenCode V2 node 1 (will succeed) and node 2 (will fail).
    const apply1 = await httpJson(
      "POST",
      `/api/nodes/${ocNodeId1}/opencode-v2/provider?wait_ms=0&network_id=${netA}`,
      ownerToken,
      { op: "apply_hub_provider", hubProviderId: "codex-resp" },
    );
    expect(apply1.status).toBe(200);
    const req1 = apply1.body.request_id as string;

    const apply2 = await httpJson(
      "POST",
      `/api/nodes/${ocNodeId2}/opencode-v2/provider?wait_ms=0&network_id=${netA}`,
      ownerToken,
      { op: "apply_hub_provider", hubProviderId: "codex-resp" },
    );
    expect(apply2.status).toBe(200);
    const req2 = apply2.body.request_id as string;

    // Bind Codex daemon at rev 1.
    const dBind = bindHubProvider(
      { userId: ownerUserId, isNode: false, networkId: netA },
      { id: "codex-resp", revision: 1, daemon_node_id: daemonId, daemon_revision: 0, confirm: true },
    );
    expect(dBind.ok).toBe(true);
    const daemonReqId = (dBind as any).request_id as string;
    const daemonProvId = (dBind as any).provider_reference.daemon_provider_id as string;

    // Before acks: all 3 targets show pending & drift='outdated'.
    const bBefore = await httpJson("GET", `/api/providers/codex-resp/bindings?network_id=${netA}`, ownerToken);
    expect(bBefore.status).toBe(200);
    expect(bBefore.body.provider_revision).toBe(1);
    expect(bBefore.body.summary).toEqual({ total: 3, in_sync: 0, outdated: 3, disabled_upstream: 0 });

    // Node 1 pulls & acks succeeded; Node 2 pulls & acks failed; Daemon acks succeeded.
    const pull1 = await httpJson("GET", `/api/node/opencode-v2-provider-requests/${req1}`, ocNodeToken1);
    expect(pull1.status).toBe(200);
    expect(pull1.body.payload.apiKey).toBe(SECRET_INITIAL);
    const ack1 = await httpJson("POST", `/api/node/opencode-v2-provider-requests/${req1}/ack`, ocNodeToken1, {
      ok: true,
      data: {
        hubProviderId: "codex-resp",
        created: true,
        provider: {
          id: "hub_codex_resp",
          name: "Codex Responses",
          package: "@opencode/ai/providers/openai",
          settings: { baseURL: "https://api.openai.com/v1" },
          headerKeys: [],
          envNames: [],
          models: [{ modelID: "gpt-5.4" }],
        },
        apply: {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "opencode_inline_config_and_env_loaded_at_start",
          refreshAction: "refresh_catalog_after_restart",
        },
      },
    });
    expect(ack1.status).toBe(200);

    const pull2 = await httpJson("GET", `/api/node/opencode-v2-provider-requests/${req2}`, ocNodeToken2);
    expect(pull2.status).toBe(200);
    const ack2 = await httpJson("POST", `/api/node/opencode-v2-provider-requests/${req2}/ack`, ocNodeToken2, {
      ok: false,
      error: { code: "unavailable", message: "opencode_server_down" },
    });
    expect(ack2.status).toBe(200);

    const dAck = ackProviderSnapshot(
      { ok: true, networkId: netA, daemonNodeId: daemonId, daemonAlias },
      daemonReqId,
      {
        network_id: netA,
        daemon_node_id: daemonId,
        revision: 1,
        source: "daemon",
        providers: [{
          id: daemonProvId,
          label: "Hub · Codex Responses",
          enabled: true,
          runtimes: [{
            runtime: "codex-tui",
            auth: [{
              id: "hub_key",
              kind: "api_key",
              models: ["gpt-5.4"],
              baseUrl: "https://api.openai.com/v1",
              credential_present: true,
              verification: "not_checked",
              application: "not_applied",
            }],
          }],
        }],
      },
      false,
      1,
    );
    expect(dAck.ok).toBe(true);

    // Check unified bindings: node1 & daemon are in_sync, node2 is outdated with last_error.
    const bAfterAck = await httpJson("GET", `/api/providers/codex-resp/bindings?network_id=${netA}`, ownerToken);
    expect(bAfterAck.status).toBe(200);
    expect(bAfterAck.body.summary).toEqual({ total: 3, in_sync: 2, outdated: 1, disabled_upstream: 0 });
    const rowN1 = bAfterAck.body.bindings.find((b: any) => b.target_id === ocNodeId1);
    const rowN2 = bAfterAck.body.bindings.find((b: any) => b.target_id === ocNodeId2);
    const rowD = bAfterAck.body.bindings.find((b: any) => b.target_id === daemonId);
    expect(rowN1).toMatchObject({ target_kind: "node", runtime: "opencode-v2", applied_revision: 1, status: "succeeded", drift: "in_sync", last_error: null });
    expect(rowN2).toMatchObject({ target_kind: "node", runtime: "opencode-v2", applied_revision: null, status: "failed", drift: "outdated", last_error: "opencode_server_down" });
    expect(rowD).toMatchObject({ target_kind: "daemon", runtime: "codex-tui", applied_revision: 1, status: "succeeded", drift: "in_sync", last_error: null });

    // 4b. Rotate key via PUT /api/providers (revision 1 -> 2): all 3 targets become outdated!
    const rotated = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 1,
      provider: {
        id: "codex-resp",
        label: "Codex Responses",
        enabled: true,
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-5.4"],
        key: SECRET_ROTATED,
      },
    });
    expect(rotated.status).toBe(200);
    expect(rotated.body.provider.revision).toBe(2);

    const bDrifted = await httpJson("GET", `/api/providers/codex-resp/bindings?network_id=${netA}`, ownerToken);
    expect(bDrifted.body.summary).toEqual({ total: 3, in_sync: 0, outdated: 3, disabled_upstream: 0 });

    // 4c. Disable provider (revision 2 -> 3): drift becomes disabled_upstream & POST /sync refuses with 409.
    const disabled = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 2,
      provider: {
        id: "codex-resp",
        label: "Codex Responses",
        enabled: false,
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-5.4"],
      },
    });
    expect(disabled.status).toBe(200);
    const bDisabled = await httpJson("GET", `/api/providers/codex-resp/bindings?network_id=${netA}`, ownerToken);
    expect(bDisabled.body.summary).toEqual({ total: 3, in_sync: 0, outdated: 0, disabled_upstream: 3 });

    const syncDisabled = await httpJson("POST", `/api/providers/codex-resp/sync?network_id=${netA}`, ownerToken, {});
    expect(syncDisabled.status).toBe(409);
    expect(syncDisabled.body.error).toBe("hub_provider_disabled");

    // 4d. Re-enable provider (revision 3 -> 4), then run POST /api/providers/codex-resp/sync for [ocNodeId1, daemonId, "unbound-node"].
    const reenabled = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 3,
      provider: {
        id: "codex-resp",
        label: "Codex Responses",
        enabled: true,
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-5.4"],
      },
    });
    expect(reenabled.status).toBe(200);
    expect(reenabled.body.provider.revision).toBe(4);

    // Kick off sync with waitMs=5000 while node 1 concurrently pulls & acks the newly created relay request!
    const syncPromise = httpJson("POST", `/api/providers/codex-resp/sync?network_id=${netA}`, ownerToken, {
      targetIds: [ocNodeId1, daemonId, "unbound-node"],
      waitMs: 5000,
    });

    // Wait briefly until the pending opencode_v2_provider_requests row for ocNodeId1 appears.
    let syncReqId: string | null = null;
    for (let i = 0; i < 60; i++) {
      const pending = db.get<{ request_id: string }>(
        `SELECT request_id FROM opencode_v2_provider_requests
          WHERE network_id = ?1 AND target_node_id = ?2 AND status = 'pending' AND op = 'apply_hub_provider'
          ORDER BY created_at DESC LIMIT 1`,
        netA,
        ocNodeId1,
      );
      if (pending) {
        syncReqId = pending.request_id;
        break;
      }
      await Bun.sleep(15);
    }
    expect(syncReqId).not.toBeNull();

    // Node 1 pulls decrypted payload -> MUST contain the ROTATED secret!
    const pullSync = await httpJson("GET", `/api/node/opencode-v2-provider-requests/${syncReqId}`, ocNodeToken1);
    expect(pullSync.status).toBe(200);
    expect(pullSync.body.payload.apiKey).toBe(SECRET_ROTATED);

    const ackSync = await httpJson("POST", `/api/node/opencode-v2-provider-requests/${syncReqId}/ack`, ocNodeToken1, {
      ok: true,
      data: {
        hubProviderId: "codex-resp",
        created: false,
        provider: {
          id: "hub_codex_resp",
          name: "Codex Responses",
          package: "@opencode/ai/providers/openai",
          settings: { baseURL: "https://api.openai.com/v1" },
          headerKeys: [],
          envNames: [],
          models: [{ modelID: "gpt-5.4" }],
        },
        apply: {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "opencode_inline_config_and_env_loaded_at_start",
          refreshAction: "refresh_catalog_after_restart",
        },
      },
    });
    expect(ackSync.status).toBe(200);

    const syncRes = await syncPromise;
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.provider_revision).toBe(4);
    expect(syncRes.body.summary).toEqual({ requested: 3, succeeded: 1, queued: 1, failed: 1 });
    expect(syncRes.text).not.toContain(SECRET_ROTATED);
    expect(syncRes.text).not.toContain(SECRET_INITIAL);

    const recNode1 = syncRes.body.results.find((r: any) => r.targetId === ocNodeId1);
    const recDaemon = syncRes.body.results.find((r: any) => r.targetId === daemonId);
    const recMissing = syncRes.body.results.find((r: any) => r.targetId === "unbound-node");
    expect(recNode1).toMatchObject({ ok: true, targetKind: "node", runtime: "opencode-v2", status: "succeeded", appliedRevision: 4 });
    expect(recDaemon).toMatchObject({ ok: true, targetKind: "daemon", runtime: "codex-tui", status: "pending" });
    expect(recMissing).toMatchObject({ ok: false, targetKind: "unknown", error: "binding_not_found" });

    // Confirm bindings now report node 1 as in_sync at rev 4!
    const bFinal = await httpJson("GET", `/api/providers/codex-resp/bindings?network_id=${netA}`, ownerToken);
    const finalN1 = bFinal.body.bindings.find((b: any) => b.target_id === ocNodeId1);
    expect(finalN1).toMatchObject({ applied_revision: 4, status: "succeeded", drift: "in_sync" });
  });

  test("5. auth & cross-network isolation: unauthenticated, ntok_, viewer, stranger, and network-bound atok_", async () => {
    const { setHubProviderProbeTransportForTest } = await import("./hub-provider-config.js");
    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () => ({ status: 200, bodyText: JSON.stringify({ data: [] }) }),
    });

    // Unauthenticated -> 401
    expect((await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, null)).status).toBe(401);
    expect((await httpJson("GET", `/api/providers/openrouter-main/bindings?network_id=${netA}`, null)).status).toBe(401);
    expect((await httpJson("POST", `/api/providers/openrouter-main/sync?network_id=${netA}`, null, {})).status).toBe(401);

    // Node token (`ntok_`) in same network -> 403 user_token_required
    for (const [m, p, b] of [
      ["POST", `/api/providers/openrouter-main/test?network_id=${netA}`, undefined],
      ["GET", `/api/providers/openrouter-main/bindings?network_id=${netA}`, undefined],
      ["POST", `/api/providers/openrouter-main/sync?network_id=${netA}`, {}],
    ] as const) {
      const r = await httpJson(m, p, nodeTokenA, b);
      expect(r.status).toBe(403);
      expect(r.body.error).toBe("user_token_required");
    }

    // Viewer in netA: can READ bindings (200), refused on test & sync (403 provider_access_denied)
    expect((await httpJson("GET", `/api/providers/openrouter-main/bindings?network_id=${netA}`, viewerToken)).status).toBe(200);
    const vTest = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, viewerToken);
    expect(vTest.status).toBe(403);
    expect(vTest.body.error).toBe("provider_access_denied");
    const vSync = await httpJson("POST", `/api/providers/openrouter-main/sync?network_id=${netA}`, viewerToken, {});
    expect(vSync.status).toBe(403);
    expect(vSync.body.error).toBe("provider_access_denied");

    // Stranger (owner of netB) asking about netA -> 403
    expect((await httpJson("GET", `/api/providers/openrouter-main/bindings?network_id=${netA}`, strangerToken)).status).toBe(403);
    expect((await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, strangerToken)).status).toBe(403);
    expect((await httpJson("POST", `/api/providers/openrouter-main/sync?network_id=${netA}`, strangerToken, {})).status).toBe(403);

    // Network-bound human `atok_` pinned to netA: works on netA (even without ?network_id=), refused on netB (403 access_denied)!
    const atokBind = await httpJson("GET", `/api/providers/openrouter-main/bindings`, boundAtokA);
    expect(atokBind.status).toBe(200);
    const atokTest = await httpJson("POST", `/api/providers/openrouter-main/test`, boundAtokA);
    expect(atokTest.status).toBe(200);
    expect(atokTest.body.ok).toBe(true);
    const atokCross = await httpJson("GET", `/api/providers/openrouter-main/bindings?network_id=${netB}`, boundAtokA);
    expect(atokCross.status).toBe(403);
    expect(atokCross.body.error).toBe("access_denied");

    // Non-existent provider -> 404 hub_provider_not_found
    const nf = await httpJson("POST", `/api/providers/does-not-exist/test?network_id=${netA}`, ownerToken);
    expect(nf.status).toBe(404);
    expect(nf.body.error).toBe("hub_provider_not_found");
  });

  test("6. SQLite + PostgreSQL dual-database schema migration is idempotent and translates cleanly", async () => {
    const { HUB_PROVIDER_MIGRATION_DDLS, migrateHubProviderSchema } = await import("./db.js");
    const { sqliteToPostgres } = await import("./db-adapter.js");

    // Legacy SQLite DB with exact pre-#6098 schema and existing Codex rows.
    const legacy = new Database(":memory:");
    try {
      legacy.exec(`
        CREATE TABLE hub_provider_configs (
          network_id TEXT NOT NULL, provider_id TEXT NOT NULL, revision INTEGER NOT NULL,
          config_json TEXT NOT NULL, secret_key_ref TEXT NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY(network_id, provider_id)
        );
        CREATE TABLE hub_provider_bindings (
          request_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, provider_id TEXT NOT NULL,
          provider_revision INTEGER NOT NULL, daemon_node_id TEXT NOT NULL,
          daemon_provider_id TEXT NOT NULL, created_at INTEGER NOT NULL
        );
      `);
      legacy.run(
        `INSERT INTO hub_provider_configs VALUES ('net_leg', 'p1', 2, '{"id":"p1","enabled":true}', 'REF1', 1700000000000)`,
      );
      legacy.run(
        `INSERT INTO hub_provider_bindings VALUES ('dps_leg_1', 'net_leg', 'p1', 2, 'd_1', 'hub_p1', 1700000000000)`,
      );

      // First migration + second migration (idempotent, duplicate column errors ignored).
      expect(migrateHubProviderSchema(legacy)).toEqual({ ok: true, errors: [] });
      expect(migrateHubProviderSchema(legacy)).toEqual({ ok: true, errors: [] });

      const cfgRow = legacy.query<any, []>(
        "SELECT verification, verified_at, verification_message, verification_latency_ms FROM hub_provider_configs WHERE provider_id = 'p1'",
      ).get();
      expect(cfgRow).toEqual({
        verification: "not_checked",
        verified_at: null,
        verification_message: null,
        verification_latency_ms: null,
      });

      const bindRow = legacy.query<any, []>(
        "SELECT target_kind, target_node_id, runtime, status, applied_revision, applied_at, last_error FROM hub_provider_bindings WHERE request_id = 'dps_leg_1'",
      ).get();
      expect(bindRow).toEqual({
        target_kind: "daemon",
        target_node_id: null,
        runtime: "codex-tui",
        status: "pending",
        applied_revision: null,
        applied_at: null,
        last_error: null,
      });
    } finally {
      legacy.close();
    }

    // Verify PostgreSQL DDL translation + 42701 duplicate-column handling.
    expect(HUB_PROVIDER_MIGRATION_DDLS.length).toBe(11);
    for (const [col, ddl] of HUB_PROVIDER_MIGRATION_DDLS) {
      const pgSql = sqliteToPostgres(ddl);
      expect(pgSql).toStartWith("ALTER TABLE ");
      expect(pgSql).not.toContain("AUTOINCREMENT");
      if (ddl.includes("INTEGER")) {
        expect(pgSql).toContain("BIGINT");
      }
      // Verify 42701 duplicate-column error from PostgreSQL is tolerated cleanly.
      const fakePg = {
        exec: () => {
          const err: any = new Error(`column "${col}" already exists`);
          err.code = "42701";
          throw err;
        },
      };
      expect(migrateHubProviderSchema(fakePg).errors.filter((e) => e.startsWith(`${col}:`))).toEqual([]);
    }
  });

  test("7. #6106 claude-agent-sdk bindings record real runtime, heal legacy rows, sync anthropic-messages via #4152 ACK contract, and isolate protocol mismatch in batch /sync", async () => {
    const { db } = await import("./db.js");
    const { createNetworkTokenForNode } = await import("./auth.js");
    const stamp = Date.now();

    // Register a claude-agent-sdk node and a deleted-alias binding test fixture.
    const claudeNodeId = `n_p6106_claude_${stamp}`;
    const claudeAlias = `p6106-claude-${stamp}`;
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
       VALUES (?1, ?2, ?2, ?3, 'claude-agent-sdk', ?4, ?5, ?5)`,
      [claudeNodeId, claudeAlias, netA, ownerUserId, stamp],
    );
    const claudeNodeToken = createNetworkTokenForNode(ownerUserId, netA, claudeAlias, claudeNodeId).token!;

    // 7a. Direct apply_hub_provider with incompatible protocol (openai-responses) on claude-agent-sdk -> 409 runtime_protocol_not_supported, 0 binding rows written.
    const badApply = await httpJson(
      "POST",
      `/api/nodes/${claudeNodeId}/opencode-v2/provider?wait_ms=0&network_id=${netA}`,
      ownerToken,
      { op: "apply_hub_provider", hubProviderId: "codex-resp" },
    );
    expect(badApply.status).toBe(409);
    expect(badApply.body.error).toBe("runtime_protocol_not_supported");
    const bogusRows = db.all<any>(
      "SELECT * FROM hub_provider_bindings WHERE network_id = ?1 AND provider_id = 'codex-resp' AND target_node_id = ?2",
      netA,
      claudeNodeId,
    );
    expect(bogusRows).toHaveLength(0);

    // 7b. Apply anthropic-messages provider (`anthro-compat`, rev 1) to claude-agent-sdk node AND OpenCode V2 node.
    const claudeApply = await httpJson(
      "POST",
      `/api/nodes/${claudeNodeId}/opencode-v2/provider?wait_ms=0&network_id=${netA}`,
      ownerToken,
      { op: "apply_hub_provider", hubProviderId: "anthro-compat" },
    );
    expect(claudeApply.status).toBe(200);
    const claudeReq1 = claudeApply.body.request_id as string;

    // DB ledger row MUST record runtime='claude-agent-sdk' (never hardcoded 'opencode-v2').
    const rawBindRow = db.get<{ runtime: string; target_kind: string }>(
      "SELECT runtime, target_kind FROM hub_provider_bindings WHERE request_id = ?1",
      claudeReq1,
    )!;
    expect(rawBindRow).toEqual({ runtime: "claude-agent-sdk", target_kind: "node" });

    // Pull & ack using exact #4152 agent-node claude-agent-sdk ACK payload (no `package`, plus runtime/claudeProvider/runtimeApply).
    const pullClaude1 = await httpJson("GET", `/api/node/opencode-v2-provider-requests/${claudeReq1}`, claudeNodeToken);
    expect(pullClaude1.status).toBe(200);
    expect(pullClaude1.body.payload.apiKey).toBe(SECRET_ANTHROPIC);
    const ackClaude1 = await httpJson("POST", `/api/node/opencode-v2-provider-requests/${claudeReq1}/ack`, claudeNodeToken, {
      ok: true,
      data: {
        hubProviderId: "anthro-compat",
        created: true,
        envWritten: "HUB_CLAUDE_ANTHRO_COMPAT_API_KEY",
        provider: {
          id: "anthro-compat",
          name: "Anthropic Compat",
          settings: { baseURL: "https://api.minimaxi.com/anthropic" },
          headerKeys: [],
          envNames: ["HUB_CLAUDE_ANTHRO_COMPAT_API_KEY"],
          credentialPresent: true,
          models: [{ modelID: "MiniMax-M2.5", name: "MiniMax-M2.5" }],
        },
        apply: {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "opencode_inline_config_and_env_loaded_at_start",
          refreshAction: "refresh_catalog_after_restart",
        },
        runtime: "claude-agent-sdk",
        runtimeApply: {
          strategy: "hot_env_and_next_turn",
          requiresRestart: false,
          reason: "claude_agent_sdk_env_hot_applied",
        },
        hotApplied: true,
      },
    });
    expect(ackClaude1.status).toBe(200);

    // Also simulate a legacy pre-#6106 row where a second `claude` node was written with stale runtime='opencode-v2'.
    const legacyClaudeId = `n_p6106_claude_leg_${stamp}`;
    const legacyClaudeAlias = `p6106-claude-leg-${stamp}`;
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
       VALUES (?1, ?2, ?2, ?3, 'claude', ?4, ?5, ?5)`,
      [legacyClaudeId, legacyClaudeAlias, netA, ownerUserId, stamp],
    );
    db.run(
      `INSERT INTO hub_provider_bindings (
         request_id, network_id, provider_id, provider_revision, daemon_node_id, daemon_provider_id,
         created_at, target_kind, target_node_id, runtime, status, applied_revision, applied_at, last_error
       ) VALUES (?1, ?2, 'anthro-compat', 1, ?3, 'anthro-compat', ?4, 'node', ?3, 'opencode-v2', 'succeeded', 1, ?4, NULL)`,
      [`ocp_leg_claude_${stamp}`, netA, legacyClaudeId, stamp - 1000],
    );

    // Also bind an OpenCode V2 node to `anthro-compat` so cross-runtime matrix shows BOTH runtimes accurately.
    const ocAnthro = await httpJson(
      "POST",
      `/api/nodes/${ocNodeId1}/opencode-v2/provider?wait_ms=0&network_id=${netA}`,
      ownerToken,
      { op: "apply_hub_provider", hubProviderId: "anthro-compat" },
    );
    expect(ocAnthro.status).toBe(200);
    const ocAnthroReq = ocAnthro.body.request_id as string;
    await httpJson("GET", `/api/node/opencode-v2-provider-requests/${ocAnthroReq}`, ocNodeToken1);
    await httpJson("POST", `/api/node/opencode-v2-provider-requests/${ocAnthroReq}/ack`, ocNodeToken1, {
      ok: true,
      data: {
        hubProviderId: "anthro-compat",
        created: true,
        provider: {
          id: "anthro-compat",
          name: "Anthropic Compat",
          package: "@opencode/ai/providers/anthropic",
          settings: { baseURL: "https://api.minimaxi.com/anthropic" },
          headerKeys: [],
          envNames: [],
          models: [{ modelID: "MiniMax-M2.5" }],
        },
        apply: {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "opencode_inline_config_and_env_loaded_at_start",
          refreshAction: "refresh_catalog_after_restart",
        },
      },
    });

    const bAnthro = await httpJson("GET", `/api/providers/anthro-compat/bindings?network_id=${netA}`, ownerToken);
    expect(bAnthro.status).toBe(200);
    expect(bAnthro.body.summary).toEqual({ total: 3, in_sync: 3, outdated: 0, disabled_upstream: 0 });
    expect(bAnthro.body.bindings.find((b: any) => b.target_id === claudeNodeId)).toMatchObject({
      target_kind: "node",
      runtime: "claude-agent-sdk",
      alias: claudeAlias,
      applied_revision: 1,
      status: "succeeded",
      drift: "in_sync",
    });
    expect(bAnthro.body.bindings.find((b: any) => b.target_id === legacyClaudeId)).toMatchObject({
      target_kind: "node",
      runtime: "claude-agent-sdk",
      alias: legacyClaudeAlias,
      applied_revision: 1,
      drift: "in_sync",
    });
    expect(bAnthro.body.bindings.find((b: any) => b.target_id === ocNodeId1)).toMatchObject({
      target_kind: "node",
      runtime: "opencode-v2",
      alias: ocNodeAlias1,
      applied_revision: 1,
      drift: "in_sync",
    });

    // 7c. Rotate `anthro-compat` (rev 1 -> 2) and run POST /api/providers/anthro-compat/sync targeting claudeNodeId!
    const rotatedAnthroKey = "sk-ant-6106-ROTATED-DO-NOT-LEAK-11223344";
    const rotRes = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 1,
      provider: {
        id: "anthro-compat",
        label: "Anthropic Compat",
        enabled: true,
        protocol: "anthropic-messages",
        baseUrl: "https://api.minimaxi.com/anthropic",
        models: ["minimax/MiniMax-M2.5"],
        key: rotatedAnthroKey,
      },
    });
    expect(rotRes.status).toBe(200);
    expect(rotRes.body.provider.revision).toBe(2);

    const syncClaudePromise = httpJson("POST", `/api/providers/anthro-compat/sync?network_id=${netA}`, ownerToken, {
      targetIds: [claudeNodeId],
      waitMs: 5000,
    });

    let claudeSyncReqId: string | null = null;
    for (let i = 0; i < 60; i++) {
      const pending = db.get<{ request_id: string }>(
        `SELECT request_id FROM opencode_v2_provider_requests
          WHERE network_id = ?1 AND target_node_id = ?2 AND status = 'pending' AND op = 'apply_hub_provider'
          ORDER BY created_at DESC LIMIT 1`,
        netA,
        claudeNodeId,
      );
      if (pending) {
        claudeSyncReqId = pending.request_id;
        break;
      }
      await Bun.sleep(15);
    }
    expect(claudeSyncReqId).not.toBeNull();

    // Verify binding row recorded during /sync has runtime='claude-agent-sdk'.
    const syncBindRow = db.get<{ runtime: string; provider_revision: number }>(
      "SELECT runtime, provider_revision FROM hub_provider_bindings WHERE request_id = ?1",
      claudeSyncReqId!,
    )!;
    expect(syncBindRow).toEqual({ runtime: "claude-agent-sdk", provider_revision: 2 });

    const pullSyncClaude = await httpJson("GET", `/api/node/opencode-v2-provider-requests/${claudeSyncReqId}`, claudeNodeToken);
    expect(pullSyncClaude.status).toBe(200);
    expect(pullSyncClaude.body.payload.apiKey).toBe(rotatedAnthroKey);
    const ackSyncClaude = await httpJson("POST", `/api/node/opencode-v2-provider-requests/${claudeSyncReqId}/ack`, claudeNodeToken, {
      ok: true,
      data: {
        hubProviderId: "anthro-compat",
        created: false,
        envWritten: "HUB_CLAUDE_ANTHRO_COMPAT_API_KEY",
        provider: {
          id: "anthro-compat",
          name: "Anthropic Compat",
          settings: { baseURL: "https://api.minimaxi.com/anthropic" },
          headerKeys: [],
          envNames: ["HUB_CLAUDE_ANTHRO_COMPAT_API_KEY"],
          credentialPresent: true,
          models: [{ modelID: "minimax/MiniMax-M2.5", name: "minimax/MiniMax-M2.5" }],
        },
        apply: {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "opencode_inline_config_and_env_loaded_at_start",
          refreshAction: "refresh_catalog_after_restart",
        },
        runtime: "claude-agent-sdk",
        rotated: true,
        hotApplied: true,
      },
    });
    expect(ackSyncClaude.status).toBe(200);

    const syncClaudeRes = await syncClaudePromise;
    expect(syncClaudeRes.status).toBe(200);
    expect(syncClaudeRes.body.ok).toBe(true);
    expect(syncClaudeRes.body.summary).toEqual({ requested: 1, succeeded: 1, queued: 0, failed: 0 });
    expect(syncClaudeRes.body.results[0]).toMatchObject({
      ok: true,
      targetId: claudeNodeId,
      targetKind: "node",
      runtime: "claude-agent-sdk",
      status: "succeeded",
      appliedRevision: 2,
    });
    expect(syncClaudeRes.text).not.toContain(rotatedAnthroKey);

    const bAfterClaudeSync = await httpJson("GET", `/api/providers/anthro-compat/bindings?network_id=${netA}`, ownerToken);
    expect(bAfterClaudeSync.body.bindings.find((b: any) => b.target_id === claudeNodeId)).toMatchObject({
      runtime: "claude-agent-sdk",
      applied_revision: 2,
      drift: "in_sync",
    });

    // 7d. Protocol change to openai-responses -> batch /sync rejects claudeNodeId with runtime_protocol_not_supported WITHOUT interrupting ocNodeId1!
    const switchProto = await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
      revision: 2,
      provider: {
        id: "anthro-compat",
        label: "Anthropic Compat",
        enabled: true,
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-5.4"],
        key: rotatedAnthroKey,
      },
    });
    expect(switchProto.status).toBe(200);
    expect(switchProto.body.provider.revision).toBe(3);

    const mixedSyncPromise = httpJson("POST", `/api/providers/anthro-compat/sync?network_id=${netA}`, ownerToken, {
      targetIds: [claudeNodeId, ocNodeId1],
      waitMs: 5000,
    });

    let ocSyncReqId: string | null = null;
    for (let i = 0; i < 60; i++) {
      const pending = db.get<{ request_id: string }>(
        `SELECT request_id FROM opencode_v2_provider_requests
          WHERE network_id = ?1 AND target_node_id = ?2 AND status = 'pending' AND op = 'apply_hub_provider'
          ORDER BY created_at DESC LIMIT 1`,
        netA,
        ocNodeId1,
      );
      if (pending) {
        ocSyncReqId = pending.request_id;
        break;
      }
      await Bun.sleep(15);
    }
    expect(ocSyncReqId).not.toBeNull();
    await httpJson("GET", `/api/node/opencode-v2-provider-requests/${ocSyncReqId}`, ocNodeToken1);
    await httpJson("POST", `/api/node/opencode-v2-provider-requests/${ocSyncReqId}/ack`, ocNodeToken1, {
      ok: true,
      data: {
        hubProviderId: "anthro-compat",
        created: false,
        provider: {
          id: "anthro-compat",
          name: "Anthropic Compat",
          package: "@opencode/ai/providers/openai",
          settings: { baseURL: "https://api.openai.com/v1" },
          headerKeys: [],
          envNames: [],
          models: [{ modelID: "gpt-5.4" }],
        },
        apply: {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "opencode_inline_config_and_env_loaded_at_start",
          refreshAction: "refresh_catalog_after_restart",
        },
      },
    });

    const mixedRes = await mixedSyncPromise;
    expect(mixedRes.status).toBe(200);
    expect(mixedRes.body.ok).toBe(false);
    expect(mixedRes.body.summary).toEqual({ requested: 2, succeeded: 1, queued: 0, failed: 1 });
    expect(mixedRes.body.results.find((r: any) => r.targetId === claudeNodeId)).toMatchObject({
      ok: false,
      targetKind: "node",
      runtime: "claude-agent-sdk",
      error: "runtime_protocol_not_supported",
    });
    expect(mixedRes.body.results.find((r: any) => r.targetId === ocNodeId1)).toMatchObject({
      ok: true,
      targetKind: "node",
      runtime: "opencode-v2",
      status: "succeeded",
      appliedRevision: 3,
    });
  });

  test("8. #6106 POST /api/providers/:id/test returns validated, deduped, <=200 discovered_models[] without extra outbound requests or DB bloat", async () => {
    const { setHubProviderProbeTransportForTest } = await import("./hub-provider-config.js");

    // 8a. 250 upstream models + duplicates + invalid slash/traversal + secret-shaped + leaked API key -> deduped, cleaned, capped at 200, 1 single request!
    const hugeModels = [
      { id: "anthropic/claude-sonnet-4-5" },
      { id: "anthropic/claude-sonnet-4-5" }, // duplicate
      { id: "/bad/leading-slash" },
      { id: "org/../escape" },
      { id: "sk-secret-shaped-id" },
      { id: SECRET_INITIAL }, // upstream echoing API key must be stripped
      ...Array.from({ length: 245 }, (_, i) => ({ id: `vendor/model-${i}` })),
    ];
    let probeCalls = 0;
    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () => {
        probeCalls++;
        return {
          status: 200,
          bodyText: JSON.stringify({ data: hugeModels }),
        };
      },
    });

    const res200 = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
    expect(res200.status).toBe(200);
    expect(res200.body.ok).toBe(true);
    expect(probeCalls).toBe(1);
    expect(Array.isArray(res200.body.discovered_models)).toBe(true);
    expect(res200.body.discovered_models.length).toBe(200);
    expect(res200.body.discovered_models[0]).toBe("anthropic/claude-sonnet-4-5");
    expect(res200.body.discovered_models[1]).toBe("vendor/model-0");
    expect(res200.body.discovered_models).not.toContain("/bad/leading-slash");
    expect(res200.body.discovered_models).not.toContain("org/../escape");
    expect(res200.body.discovered_models).not.toContain("sk-secret-shaped-id");
    expect(res200.text).not.toContain(SECRET_INITIAL);

    // GET /api/providers MUST NOT persist discovered_models into provider rows and MUST keep compatible_runtimes unchanged.
    const listed = await httpJson("GET", `/api/providers?network_id=${netA}`, ownerToken);
    const orRow = listed.body.providers.find((p: any) => p.id === "openrouter-main");
    expect(orRow.discovered_models).toBeUndefined();
    expect(orRow.compatible_runtimes).toEqual([]);

    // 8b. `{ models: [...] }` shape (both string entries and `{ name }`/`{ id }` objects) is also extracted cleanly.
    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () => ({
        status: 200,
        bodyText: JSON.stringify({
          models: [
            { name: "models/gemini-2.5-pro" },
            { id: "deepseek/deepseek-r1" },
            "qwen/qwen3-coder",
            { id: "deepseek/deepseek-r1" }, // dup
          ],
        }),
      }),
    });
    const resModelsKey = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
    expect(resModelsKey.status).toBe(200);
    expect(resModelsKey.body.ok).toBe(true);
    expect(resModelsKey.body.discovered_models).toEqual([
      "models/gemini-2.5-pro",
      "deepseek/deepseek-r1",
      "qwen/qwen3-coder",
    ]);

    // 8c. Non-JSON 200 body OR fallback POST endpoint -> safely omits discovered_models.
    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async () => ({ status: 200, bodyText: "<html>not json</html>" }),
    });
    const resNonJson = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
    expect(resNonJson.status).toBe(200);
    expect(resNonJson.body.ok).toBe(true);
    expect(resNonJson.body.discovered_models).toBeUndefined();

    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async (args) => {
        if (args.url.pathname.endsWith("/models")) return { status: 404, bodyText: "not found" };
        return { status: 200, bodyText: JSON.stringify({ choices: [{ message: { content: "ok" } }] }) };
      },
    });
    const resFallback = await httpJson("POST", `/api/providers/openrouter-main/test?network_id=${netA}`, ownerToken);
    expect(resFallback.status).toBe(200);
    expect(resFallback.body.ok).toBe(true);
    expect(resFallback.body.probe.reason).toBe("ok_fallback");
    expect(resFallback.body.discovered_models).toBeUndefined();
  });

  test("9. #6162 codex-app-server & codex-sdk bindings record real runtime, heal legacy rows, gate anthropic-messages, track drift, and sync openai-responses/chat-completions", async () => {
    const { db } = await import("./db.js");
    const { createNetworkTokenForNode } = await import("./auth.js");
    const stamp = Date.now();

    const codexAppId = `n_p6162_codex_app_${stamp}`;
    const codexAppAlias = `p6162-codex-app-${stamp}`;
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
       VALUES (?1, ?2, ?2, ?3, 'codex-app-server', ?4, ?5, ?5)`,
      [codexAppId, codexAppAlias, netA, ownerUserId, stamp],
    );
    const codexAppToken = createNetworkTokenForNode(ownerUserId, netA, codexAppAlias, codexAppId).token!;

    const codexSdkId = `n_p6162_codex_sdk_${stamp}`;
    const codexSdkAlias = `p6162-codex-sdk-${stamp}`;
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
       VALUES (?1, ?2, ?2, ?3, 'codex-sdk', ?4, ?5, ?5)`,
      [codexSdkId, codexSdkAlias, netA, ownerUserId, stamp],
    );
    const codexSdkToken = createNetworkTokenForNode(ownerUserId, netA, codexSdkAlias, codexSdkId).token!;

    const claudeRefId = `n_p6162_claude_${stamp}`;
    const claudeRefAlias = `p6162-claude-${stamp}`;
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
       VALUES (?1, ?2, ?2, ?3, 'claude-agent-sdk', ?4, ?5, ?5)`,
      [claudeRefId, claudeRefAlias, netA, ownerUserId, stamp],
    );
    const claudeRefToken = createNetworkTokenForNode(ownerUserId, netA, claudeRefAlias, claudeRefId).token!;

    const SECRET_CODEX_V1 = "sk-codex-6162-v1-DO-NOT-LEAK-123456";
    const SECRET_CODEX_V2 = "sk-codex-6162-v2-ROTATED-987654";
    const SECRET_CODEX_CHAT = "sk-codex-6162-chat-DO-NOT-LEAK-554433";
    const SECRET_ANTHRO_ONLY = "sk-ant-6162-only-DO-NOT-LEAK-776655";

    // Create three Hub providers: anthropic-messages (incompatible with Codex), openai-responses, and openai-chat-completions.
    expect(
      (await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
        revision: 0,
        provider: {
          id: "codex-bad-anthro",
          label: "Anthropic Only",
          enabled: true,
          protocol: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
          models: ["claude-sonnet-4-5"],
          key: SECRET_ANTHRO_ONLY,
        },
      })).status,
    ).toBe(200);

    expect(
      (await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
        revision: 0,
        provider: {
          id: "codex-responses-gw",
          label: "Codex Responses GW",
          enabled: true,
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          models: ["gpt-5.4", "openai/gpt-5.4-mini"],
          key: SECRET_CODEX_V1,
        },
      })).status,
    ).toBe(200);

    expect(
      (await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
        revision: 0,
        provider: {
          id: "codex-chat-gw",
          label: "Codex Chat Compat GW",
          enabled: true,
          protocol: "openai-chat-completions",
          baseUrl: "https://openrouter.ai/api/v1",
          models: ["deepseek/deepseek-v3.2"],
          key: SECRET_CODEX_CHAT,
        },
      })).status,
    ).toBe(200);

    // 9a. Direct apply_hub_provider with anthropic-messages on codex-app-server & codex-sdk -> 409 runtime_protocol_not_supported, 0 bindings written.
    for (const badTargetId of [codexAppId, codexSdkId]) {
      const badApply = await httpJson(
        "POST",
        `/api/nodes/${badTargetId}/opencode-v2/provider?wait_ms=0&network_id=${netA}`,
        ownerToken,
        { op: "apply_hub_provider", hubProviderId: "codex-bad-anthro" },
      );
      expect(badApply.status).toBe(409);
      expect(badApply.body.error).toBe("runtime_protocol_not_supported");
      expect(
        db.get<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM hub_provider_bindings WHERE network_id = ?1 AND target_node_id = ?2 AND provider_id = 'codex-bad-anthro'",
          netA,
          badTargetId,
        )?.cnt,
      ).toBe(0);
    }

    // 9b. Apply openai-responses to codex-app-server & openai-chat-completions to codex-sdk.
    const applyApp = await httpJson(
      "POST",
      `/api/nodes/${codexAppId}/opencode-v2/provider?wait_ms=0&network_id=${netA}`,
      ownerToken,
      { op: "apply_hub_provider", hubProviderId: "codex-responses-gw" },
    );
    expect(applyApp.status).toBe(200);
    const appReq1 = applyApp.body.request_id as string;
    expect(
      db.get<{ runtime: string; target_kind: string }>(
        "SELECT runtime, target_kind FROM hub_provider_bindings WHERE request_id = ?1",
        appReq1,
      ),
    ).toEqual({ runtime: "codex-app-server", target_kind: "node" });

    const pullApp1 = await httpJson("GET", `/api/node/opencode-v2-provider-requests/${appReq1}`, codexAppToken);
    expect(pullApp1.status).toBe(200);
    expect(pullApp1.body.payload.apiKey).toBe(SECRET_CODEX_V1);
    expect(
      (await httpJson("POST", `/api/node/opencode-v2-provider-requests/${appReq1}/ack`, codexAppToken, {
        ok: true,
        data: {
          hubProviderId: "codex-responses-gw",
          created: true,
          envWritten: "HUB_CODEX_CODEX_RESPONSES_GW_API_KEY",
          provider: {
            id: "codex-responses-gw",
            name: "Codex Responses GW",
            settings: { baseURL: "https://api.openai.com/v1" },
            headerKeys: [],
            envNames: ["HUB_CODEX_CODEX_RESPONSES_GW_API_KEY"],
            credentialPresent: true,
            models: [{ modelID: "gpt-5.4", name: "gpt-5.4" }],
          },
          apply: {
            strategy: "controlled_restart",
            requiresRestart: true,
            reason: "opencode_inline_config_and_env_loaded_at_start",
            refreshAction: "refresh_catalog_after_restart",
          },
        },
      })).status,
    ).toBe(200);

    // Also bind codex-sdk to openai-chat-completions provider AND simulate a legacy `codex` alias row with stale runtime='opencode-v2'.
    const applySdkChat = await httpJson(
      "POST",
      `/api/nodes/${codexSdkId}/opencode-v2/provider?wait_ms=0&network_id=${netA}`,
      ownerToken,
      { op: "apply_hub_provider", hubProviderId: "codex-chat-gw" },
    );
    expect(applySdkChat.status).toBe(200);
    const sdkChatReq = applySdkChat.body.request_id as string;
    expect(
      db.get<{ runtime: string; target_kind: string }>(
        "SELECT runtime, target_kind FROM hub_provider_bindings WHERE request_id = ?1",
        sdkChatReq,
      ),
    ).toEqual({ runtime: "codex-sdk", target_kind: "node" });
    const pullSdkChat = await httpJson("GET", `/api/node/opencode-v2-provider-requests/${sdkChatReq}`, codexSdkToken);
    expect(pullSdkChat.status).toBe(200);
    expect(pullSdkChat.body.payload.apiKey).toBe(SECRET_CODEX_CHAT);
    expect(
      (await httpJson("POST", `/api/node/opencode-v2-provider-requests/${sdkChatReq}/ack`, codexSdkToken, {
        ok: true,
        data: {
          hubProviderId: "codex-chat-gw",
          created: true,
          envWritten: "HUB_CODEX_CODEX_CHAT_GW_API_KEY",
          provider: {
            id: "codex-chat-gw",
            name: "Codex Chat Compat GW",
            settings: { baseURL: "https://openrouter.ai/api/v1" },
            headerKeys: [],
            envNames: ["HUB_CODEX_CODEX_CHAT_GW_API_KEY"],
            credentialPresent: true,
            models: [{ modelID: "deepseek/deepseek-v3.2", name: "deepseek/deepseek-v3.2" }],
          },
          apply: {
            strategy: "controlled_restart",
            requiresRestart: true,
            reason: "opencode_inline_config_and_env_loaded_at_start",
            refreshAction: "refresh_catalog_after_restart",
          },
        },
      })).status,
    ).toBe(200);

    // Legacy `codex` node with stale runtime='opencode-v2' row -> healed to 'codex-app-server' on GET /bindings!
    const legacyCodexId = `n_p6162_codex_leg_${stamp}`;
    const legacyCodexAlias = `p6162-codex-leg-${stamp}`;
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
       VALUES (?1, ?2, ?2, ?3, 'codex', ?4, ?5, ?5)`,
      [legacyCodexId, legacyCodexAlias, netA, ownerUserId, stamp],
    );
    db.run(
      `INSERT INTO hub_provider_bindings (
         request_id, network_id, provider_id, provider_revision, daemon_node_id, daemon_provider_id,
         created_at, target_kind, target_node_id, runtime, status, applied_revision, applied_at, last_error
       ) VALUES (?1, ?2, 'codex-responses-gw', 1, ?3, 'codex-responses-gw', ?4, 'node', ?3, 'opencode-v2', 'succeeded', 1, ?4, NULL)`,
      [`ocp_leg_codex_${stamp}`, netA, legacyCodexId, stamp - 1000],
    );

    // Also attach codex-sdk and claude-agent-sdk to codex-responses-gw (claude via legacy binding to test mixed protocol isolation later).
    const applySdkResp = await httpJson(
      "POST",
      `/api/nodes/${codexSdkId}/opencode-v2/provider?wait_ms=0&network_id=${netA}`,
      ownerToken,
      { op: "apply_hub_provider", hubProviderId: "codex-responses-gw" },
    );
    expect(applySdkResp.status).toBe(200);
    const sdkRespReq1 = applySdkResp.body.request_id as string;
    await httpJson("GET", `/api/node/opencode-v2-provider-requests/${sdkRespReq1}`, codexSdkToken);
    await httpJson("POST", `/api/node/opencode-v2-provider-requests/${sdkRespReq1}/ack`, codexSdkToken, {
      ok: true,
      data: {
        hubProviderId: "codex-responses-gw",
        created: true,
        provider: {
          id: "codex-responses-gw",
          name: "Codex Responses GW",
          settings: { baseURL: "https://api.openai.com/v1" },
          headerKeys: [],
          envNames: ["HUB_CODEX_CODEX_RESPONSES_GW_API_KEY"],
          credentialPresent: true,
          models: [{ modelID: "gpt-5.4", name: "gpt-5.4" }],
        },
        apply: {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "opencode_inline_config_and_env_loaded_at_start",
          refreshAction: "refresh_catalog_after_restart",
        },
      },
    });

    const bResp1 = await httpJson("GET", `/api/providers/codex-responses-gw/bindings?network_id=${netA}`, ownerToken);
    expect(bResp1.status).toBe(200);
    expect(bResp1.body.summary).toEqual({ total: 3, in_sync: 3, outdated: 0, disabled_upstream: 0 });
    expect(bResp1.body.bindings.find((b: any) => b.target_id === codexAppId)).toMatchObject({
      target_kind: "node",
      runtime: "codex-app-server",
      alias: codexAppAlias,
      applied_revision: 1,
      drift: "in_sync",
    });
    expect(bResp1.body.bindings.find((b: any) => b.target_id === codexSdkId)).toMatchObject({
      target_kind: "node",
      runtime: "codex-sdk",
      alias: codexSdkAlias,
      applied_revision: 1,
      drift: "in_sync",
    });
    expect(bResp1.body.bindings.find((b: any) => b.target_id === legacyCodexId)).toMatchObject({
      target_kind: "node",
      runtime: "codex-app-server",
      alias: legacyCodexAlias,
      applied_revision: 1,
      drift: "in_sync",
    });

    // 9c. Rotate codex-responses-gw (rev 1 -> 2) -> drift becomes outdated; batch /sync converges both codex-app-server and codex-sdk!
    expect(
      (await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
        revision: 1,
        provider: {
          id: "codex-responses-gw",
          label: "Codex Responses GW",
          enabled: true,
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          models: ["gpt-5.4", "openai/gpt-5.4-mini"],
          key: SECRET_CODEX_V2,
        },
      })).status,
    ).toBe(200);

    const bOutdated = await httpJson("GET", `/api/providers/codex-responses-gw/bindings?network_id=${netA}`, ownerToken);
    expect(bOutdated.body.summary).toEqual({ total: 3, in_sync: 0, outdated: 3, disabled_upstream: 0 });

    const syncCodexPromise = httpJson("POST", `/api/providers/codex-responses-gw/sync?network_id=${netA}`, ownerToken, {
      targetIds: [codexAppId, codexSdkId],
      waitMs: 5000,
    });

    const waitPendingForNode = async (targetNodeId: string): Promise<string> => {
      for (let i = 0; i < 80; i++) {
        const pending = db.get<{ request_id: string }>(
          `SELECT request_id FROM opencode_v2_provider_requests
            WHERE network_id = ?1 AND target_node_id = ?2 AND status = 'pending' AND op = 'apply_hub_provider'
            ORDER BY created_at DESC LIMIT 1`,
          netA,
          targetNodeId,
        );
        if (pending) return pending.request_id;
        await Bun.sleep(15);
      }
      throw new Error(`timeout waiting for pending provider request for ${targetNodeId}`);
    };

    const [syncAppReq, syncSdkReq] = await Promise.all([
      waitPendingForNode(codexAppId),
      waitPendingForNode(codexSdkId),
    ]);

    for (const [reqId, tok, expectedRuntime] of [
      [syncAppReq, codexAppToken, "codex-app-server"],
      [syncSdkReq, codexSdkToken, "codex-sdk"],
    ] as const) {
      expect(
        db.get<{ runtime: string; provider_revision: number }>(
          "SELECT runtime, provider_revision FROM hub_provider_bindings WHERE request_id = ?1",
          reqId,
        ),
      ).toEqual({ runtime: expectedRuntime, provider_revision: 2 });
      const pull = await httpJson("GET", `/api/node/opencode-v2-provider-requests/${reqId}`, tok);
      expect(pull.status).toBe(200);
      expect(pull.body.payload.apiKey).toBe(SECRET_CODEX_V2);
      const ack = await httpJson("POST", `/api/node/opencode-v2-provider-requests/${reqId}/ack`, tok, {
        ok: true,
        data: {
          hubProviderId: "codex-responses-gw",
          created: false,
          provider: {
            id: "codex-responses-gw",
            name: "Codex Responses GW",
            settings: { baseURL: "https://api.openai.com/v1" },
            headerKeys: [],
            envNames: ["HUB_CODEX_CODEX_RESPONSES_GW_API_KEY"],
            credentialPresent: true,
            models: [{ modelID: "gpt-5.4", name: "gpt-5.4" }],
          },
          apply: {
            strategy: "controlled_restart",
            requiresRestart: true,
            reason: "opencode_inline_config_and_env_loaded_at_start",
            refreshAction: "refresh_catalog_after_restart",
          },
        },
      });
      expect(ack.status).toBe(200);
    }

    const syncCodexRes = await syncCodexPromise;
    expect(syncCodexRes.status).toBe(200);
    expect(syncCodexRes.body.ok).toBe(true);
    expect(syncCodexRes.body.summary).toEqual({ requested: 2, succeeded: 2, queued: 0, failed: 0 });
    expect(syncCodexRes.body.results.find((r: any) => r.targetId === codexAppId)).toMatchObject({
      ok: true,
      targetKind: "node",
      runtime: "codex-app-server",
      status: "succeeded",
      appliedRevision: 2,
    });
    expect(syncCodexRes.body.results.find((r: any) => r.targetId === codexSdkId)).toMatchObject({
      ok: true,
      targetKind: "node",
      runtime: "codex-sdk",
      status: "succeeded",
      appliedRevision: 2,
    });
    expect(syncCodexRes.text).not.toContain(SECRET_CODEX_V2);

    // 9d. Protocol changes to anthropic-messages (rev 2 -> 3) -> mixed batch /sync rejects Codex targets with runtime_protocol_not_supported WITHOUT blocking claude-agent-sdk!
    db.run(
      `INSERT INTO hub_provider_bindings (
         request_id, network_id, provider_id, provider_revision, daemon_node_id, daemon_provider_id,
         created_at, target_kind, target_node_id, runtime, status, applied_revision, applied_at, last_error
       ) VALUES (?1, ?2, 'codex-responses-gw', 2, ?3, 'codex-responses-gw', ?4, 'node', ?3, 'claude-agent-sdk', 'succeeded', 2, ?4, NULL)`,
      [`ocp_claude_seed_${stamp}`, netA, claudeRefId, stamp],
    );
    expect(
      (await httpJson("PUT", `/api/providers?network_id=${netA}`, ownerToken, {
        revision: 2,
        provider: {
          id: "codex-responses-gw",
          label: "Codex Responses GW",
          enabled: true,
          protocol: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
          models: ["claude-sonnet-4-5"],
          key: SECRET_ANTHRO_ONLY,
        },
      })).status,
    ).toBe(200);

    const mixedCodexClaudePromise = httpJson("POST", `/api/providers/codex-responses-gw/sync?network_id=${netA}`, ownerToken, {
      targetIds: [codexAppId, codexSdkId, claudeRefId],
      waitMs: 5000,
    });
    const claudeSyncReq = await waitPendingForNode(claudeRefId);
    await httpJson("GET", `/api/node/opencode-v2-provider-requests/${claudeSyncReq}`, claudeRefToken);
    await httpJson("POST", `/api/node/opencode-v2-provider-requests/${claudeSyncReq}/ack`, claudeRefToken, {
      ok: true,
      data: {
        hubProviderId: "codex-responses-gw",
        created: false,
        provider: {
          id: "codex-responses-gw",
          name: "Codex Responses GW",
          settings: { baseURL: "https://api.anthropic.com" },
          headerKeys: [],
          envNames: ["HUB_CLAUDE_CODEX_RESPONSES_GW_API_KEY"],
          credentialPresent: true,
          models: [{ modelID: "claude-sonnet-4-5", name: "claude-sonnet-4-5" }],
        },
        apply: {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "opencode_inline_config_and_env_loaded_at_start",
          refreshAction: "refresh_catalog_after_restart",
        },
      },
    });

    const mixedCodexClaudeRes = await mixedCodexClaudePromise;
    expect(mixedCodexClaudeRes.status).toBe(200);
    expect(mixedCodexClaudeRes.body.ok).toBe(false);
    expect(mixedCodexClaudeRes.body.summary).toEqual({ requested: 3, succeeded: 1, queued: 0, failed: 2 });
    expect(mixedCodexClaudeRes.body.results.find((r: any) => r.targetId === codexAppId)).toMatchObject({
      ok: false,
      targetKind: "node",
      runtime: "codex-app-server",
      error: "runtime_protocol_not_supported",
    });
    expect(mixedCodexClaudeRes.body.results.find((r: any) => r.targetId === codexSdkId)).toMatchObject({
      ok: false,
      targetKind: "node",
      runtime: "codex-sdk",
      error: "runtime_protocol_not_supported",
    });
    expect(mixedCodexClaudeRes.body.results.find((r: any) => r.targetId === claudeRefId)).toMatchObject({
      ok: true,
      targetKind: "node",
      runtime: "claude-agent-sdk",
      status: "succeeded",
      appliedRevision: 3,
    });
  });
});

test("guided setup uses the selected revision, provider model and pinned transport for owners only", async () => {
  const { readHubProviders, setHubProviderProbeTransportForTest } = await import("./hub-provider-config.js");
  const api = (id: string) => "/api/providers/" + id + "/guided-setup?network_id=" + netA;
  const request = { kind: "plan", language: "zh", goal: "Plan a newsletter", revision: 1, model: "test-model" };
  const actor = { userId: ownerUserId, isNode: false, networkId: netA };
  const calls: string[] = [];
  const result = JSON.stringify({ title: "News", steps: ["Research", "Write", "Review"] });
  let fail: "none" | "secret" | "redirect" | "dns" = "none";
  setHubProviderProbeTransportForTest({
    lookup: async () => [{ address: fail === "dns" ? "192.168.1.21" : "93.184.216.34", family: 4 }],
    request: async args => {
      calls.push(args.url.href);
      expect(args.method).toBe("POST");
      expect(args.servername).toBe(args.url.hostname);
      expect(args.pinnedAddress.address).toBe("93.184.216.34");
      expect(args.rejectUnauthorized).toBe(true);
      const body = JSON.parse(args.body!);
      expect(body.model).toBe("test-model");
      expect(body.tools).toBeUndefined();
      expect(body.stream).toBe(false);
      expect(args.body!.includes(SECRET_INITIAL) || args.body!.includes(ownerToken)).toBe(false);
      if (fail === "redirect") return { status: 302, bodyText: SECRET_INITIAL };
      const text = fail === "secret" ? SECRET_INITIAL : result;
      if (args.url.pathname.endsWith("/messages")) {
        expect(args.headers["x-api-key"] === SECRET_INITIAL).toBe(true);
        return { status: 200, bodyText: JSON.stringify({ content: [{ type: "thinking", text: "hidden" }, { type: "text", text }] }) };
      }
      expect(args.headers.Authorization === "Bearer " + SECRET_INITIAL).toBe(true);
      if (args.url.pathname.endsWith("/responses")) {
        expect(body.store).toBe(false);
        return { status: 200, bodyText: JSON.stringify({ output: [{ content: [{ type: "output_text", text }] }] }) };
      }
      return { status: 200, bodyText: JSON.stringify({ choices: [{ message: { content: text } }] }) };
    },
  });
  for (const [id, protocol, baseUrl, suffix] of [
    ["gd-mini", "anthropic-messages", "https://api.minimax.cn/anthropic", "/v1/messages"],
    ["gd-open", "openai-responses", "https://api.openai.com/v1", "/responses"],
    ["gd-deep", "openai-chat-completions", "https://api.deepseek.com/v1", "/chat/completions"],
    ["gd-unknown", "openai-chat-completions", "https://example.test/v1", ""],
  ]) {
    const saved = await httpJson("PUT", "/api/providers?network_id=" + netA, ownerToken, {
      revision: 0, provider: { id, protocol, baseUrl, enabled: true, label: id, models: [request.model], key: SECRET_INITIAL },
    });
    expect(saved.status).toBe(200);
    const res = await httpJson("POST", api(id), ownerToken, request);
    if (!suffix) { expect(res.status).toBe(409); continue; }
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.body).toEqual({ ok: true, network_id: netA, provider_id: id, revision: 1, model: request.model, text: result });
    expect(calls.at(-1)).toBe(baseUrl + suffix);
  }
  expect(calls).toHaveLength(3);
  expect(readHubProviders(actor)).not.toHaveProperty("guided_setup_provider_ids");
  const listed = readHubProviders(actor, false, true);
  expect(listed.ok && listed.guided_setup_provider_ids?.includes("gd-mini")).toBe(true);
  expect(listed.ok && listed.guided_setup_provider_ids?.includes("gd-unknown")).toBe(false);
  expect(readHubProviders({ ...actor, userId: viewerUserId }, false, true)).not.toHaveProperty("guided_setup_provider_ids");
  for (const token of [null, viewerToken, strangerToken, nodeTokenA]) {
    expect((await httpJson("POST", api("gd-mini"), token, request)).status).toBeGreaterThanOrEqual(400);
  }
  expect((await httpJson("POST", api("gd-open").replace(netA, netB), boundAtokA, request)).status).toBe(403);
  for (const extra of [{ model: "unlisted" }, { revision: 2 }, { baseUrl: "https://example.test" }, { key: "ignored" },
    { goal: "sk-not-a-real-key-abcd" }, { kind: "draft", steps: [], previous: [] }]) {
    expect((await httpJson("POST", api("gd-deep"), ownerToken, { ...request, ...extra })).status).toBeGreaterThanOrEqual(400);
  }
  fail = "dns";
  expect((await httpJson("POST", api("gd-open"), ownerToken, request)).status).toBe(502);
  expect(calls).toHaveLength(3);
  for (const failure of ["secret", "redirect"] as const) {
    fail = failure;
    const failed = await httpJson("POST", api("gd-deep"), ownerToken, request);
    expect(failed.status).toBe(502);
    expect(failed.text.includes(SECRET_INITIAL)).toBe(false);
  }
  fail = "none";
  const draft = await httpJson("POST", api("gd-open"), ownerToken, {
    ...request, kind: "draft", steps: ["Research", "Write", "Review"], previous: ["My outline"],
  });
  expect(draft.status).toBe(200);
  expect(calls).toHaveLength(6);
});

test("#6363 Hub and daemon results are independent, one-shot and bound to the provider revision", async () => {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { registerTools } = await import("./tools.js");
  const { claimReachability, completeReachability, checkDaemonRoute } = await import("./provider-reachability.js");
  const { createSSEStream } = await import("./push.js");
  const { setHubProviderProbeTransportForTest } = await import("./hub-provider-config.js");
  const protocol = "openai-chat-completions";
  const url = "/api/providers/reach-6363/daemon-test?network_id=" + netA;
  const payload = { revision: 1, daemon_node_id: daemonId, protocol };
  const post = (body: object = payload, token = ownerToken) => httpJson("POST", url, token, body);
  const provider = {
    id: "reach-6363", label: "Reach", protocol, enabled: true, models: ["qwen-plus"],
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", key: SECRET_INITIAL,
  };
  const save = (revision: number) => httpJson("PUT", "/api/providers?network_id=" + netA, ownerToken, {
    revision, provider: { ...provider, label: "Reach " + revision },
  });
  expect((await save(0)).status).toBe(200);
  setHubProviderProbeTransportForTest({
    lookup: async () => { throw new Error("Hub DNS unavailable"); },
  });
  const hub = await httpJson("POST", "/api/providers/reach-6363/test?network_id=" + netA, ownerToken, {});
  expect(hub.body.probe.reachable).toBe(false);
  expect((await post(payload, viewerToken)).status).toBe(403);
  expect((await post(payload, nodeTokenA)).status).toBe(403);
  expect((await post({ ...payload, url: "https://example.org" })).status).toBe(400);
  expect((await post({ ...payload, daemon_node_id: ocNodeId1 })).status).toBe(404);
  expect((await post({ ...payload, revision: 2 })).status).toBe(409);
  expect((await post()).body.error).toBe("daemon_offline");

  const session = new McpServer({ name: "reach-test", version: "1" });
  registerTools(session, undefined, netA, ownerUserId, daemonAlias, true, daemonTokenId);
  const client = new Client({ name: "reach-daemon", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await session.connect(st);
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args });
    expect(r.isError === true).toBe(false);
    return JSON.parse(r.content[0].text);
  };
  const report = (cap?: string) => call("report_status", {
    resume_id: "s-" + daemonId, alias: daemonAlias, status: "idle", node_id: daemonId,
    config_snapshot: { role: "host_supervisor", daemon_capabilities: { provider_reachability: cap } },
  });
  const reader = createSSEStream(daemonAlias, netA, {
    node: { nodeId: daemonId, instanceId: null, remote: null, userAgent: null },
  }).body!.getReader();
  const nextId = async () => {
    let frame = "";
    for (let i = 0; i < 8; i++) {
      const chunk = await reader.read();
      if (chunk.done) break;
      frame = new TextDecoder().decode(chunk.value);
      if (frame.includes("probe_provider")) break;
    }
    expect(frame).toContain("probe_provider");
    expect(frame).not.toContain("dashscope");
    expect(frame).not.toContain(SECRET_INITIAL);
    return frame.match(/reach_[a-f0-9-]+/)![0];
  };
  try {
    await reader.read(); // stream connected
    await report();
    expect((await post()).body.error).toBe("daemon_probe_unsupported");
    await report("provider_reachability_v1");
    const hosts = await httpJson("GET", "/api/host-supervisors?network_id=" + netA, ownerToken);
    expect(hosts.body.daemons.find((d: any) => d.daemon_node_id === daemonId)?.provider_reachability)
      .toBe("provider_reachability_v1");
    const cancelled = new AbortController();
    const target = { networkId: netA, daemonNodeId: daemonId };
    const abandon = checkDaemonRoute(target, "https://dashscope.aliyuncs.com", cancelled.signal);
    const abandonedId = await nextId();
    cancelled.abort();
    expect(await abandon).toEqual({ ok: false, error: "daemon_probe_cancelled" });
    expect(claimReachability(abandonedId, target).ok).toBe(false);
    const pending = post();
    const id = await nextId();
    expect((await post()).body.error).toBe("daemon_probe_busy");
    expect(claimReachability(id, { networkId: netB, daemonNodeId: daemonId }).ok).toBe(false);
    expect(claimReachability(id, { networkId: netA, daemonNodeId: ocNodeId1 }).ok).toBe(false);
    const args = { probe_id: id };
    const claimed = await call("get_probe_request", args);
    expect(claimed).toEqual({ ok: true, kind: "provider_reachability_v1", probe_id: id, origin: "https://dashscope.aliyuncs.com" });
    expect((await call("get_probe_request", args)).ok).toBe(false);
    const ack = { ...args, status: "auth_fail" as const, raw_status_code: 403, latency_ms: 31 };
    expect(completeReachability(ack, { networkId: netB, daemonNodeId: daemonId }).ok).toBe(false);
    expect(completeReachability({ ...args, status: "ok", latency_ms: 0 }, { networkId: netA, daemonNodeId: daemonId }).ok).toBe(false);
    expect((await call("ack_probe_request", ack)).ok).toBe(true);
    expect((await call("ack_probe_request", ack)).ok).toBe(false);
    const result = await pending;
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.body).toEqual({
      ...payload, ok: true, network_id: netA, provider_id: "reach-6363", source: "daemon", status: "http",
      http_status: 403, latency_ms: 31,
    });
    const list = await httpJson("GET", "/api/providers?network_id=" + netA, ownerToken);
    expect(list.body.providers.find((p: any) => p.id === "reach-6363").verification).toBe(hub.body.verification);
    const changed = post();
    const again = { probe_id: await nextId() };
    expect((await call("get_probe_request", again)).ok).toBe(true);
    expect((await save(1)).status).toBe(200);
    await call("ack_probe_request", { ...again, status: "timeout", latency_ms: 8000 });
    expect((await changed).body.error).toBe("hub_provider_revision_conflict");
  } finally {
    await reader.cancel();
    await client.close();
    await session.close();
  }
});
