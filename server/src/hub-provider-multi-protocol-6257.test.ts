// #6257 — Hub Global Provider single-key multi-protocol endpoints (OpenAI + Anthropic)
// and runtime-aware protocol/baseUrl resolution across Codex, Claude Code, and OpenCode V2.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-hub-prov6257-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");
process.env.ANET_HUB_SECRET_VAULT_KEY ||= "223344556677889900aabbccddeeff11223344556677889900aabbccddeeff11";

const SECRET_DS_1 = "sk-deepseek-6257-KEY-ONE-DO-NOT-LEAK-a1b2c3";
const SECRET_DS_2 = "sk-deepseek-6257-KEY-ROTATED-DO-NOT-LEAK-z9y8";
const SECRET_MM = "sk-minimax-6257-KEY-DO-NOT-LEAK-m1n2m3";

let server: ReturnType<typeof Bun.serve>;
let base = "";
let netId = "";
let ownerUserId = "";
let ownerToken = "";

let claudeNodeId = "";
let claudeAlias = "";
let claudeToken = "";

let codexNodeId = "";
let codexAlias = "";
let codexToken = "";

let opencodeNodeId = "";
let opencodeAlias = "";
let opencodeToken = "";

let daemonId = "";
let daemonAlias = "";

async function httpJson(
  method: string,
  path: string,
  token: string | null,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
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
  return { status: r.status, body: parsed, text };
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  const { register, createNetworkTokenForNode } = await import("./auth.js");
  const stamp = Date.now();

  const owner = register(`p6257_owner_${stamp}`, "P6257Owner-Strong-1!");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  netId = owner.network_id!;
  ownerUserId = db.get<{ user_id: string }>(
    "SELECT user_id FROM users WHERE username = ?1",
    `p6257_owner_${stamp}`,
  )!.user_id;

  const seedNode = (prefix: string, runtime: string) => {
    const id = `n_p6257_${prefix}_${stamp}`;
    const alias = `p6257-${prefix}-${stamp}`;
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
       VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?6)`,
      [id, alias, netId, runtime, ownerUserId, stamp],
    );
    const tok = createNetworkTokenForNode(ownerUserId, netId, alias, id).token!;
    return { id, alias, tok };
  };

  ({ id: claudeNodeId, alias: claudeAlias, tok: claudeToken } = seedNode("claude", "claude-agent-sdk"));
  ({ id: codexNodeId, alias: codexAlias, tok: codexToken } = seedNode("codex", "codex-app-server"));
  ({ id: opencodeNodeId, alias: opencodeAlias, tok: opencodeToken } = seedNode("ocv2", "opencode-cli"));

  daemonId = `n_p6257_daemon_${stamp}`;
  daemonAlias = `p6257-daemon-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, config_snapshot, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?6)`,
    [daemonId, daemonAlias, netId, JSON.stringify({ role: "host_supervisor" }), ownerUserId, stamp],
  );
  createNetworkTokenForNode(ownerUserId, netId, daemonAlias, daemonId);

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

describe("#6257 Hub Global Provider single-key multi-protocol endpoints", () => {
  test("1. unit: resolveHubProviderEndpointForRuntime matches each runtime and verifies official dual-protocol allowlist hosts", async () => {
    const {
      resolveHubProviderEndpointForRuntime,
      resolveHubProviderProtocolForRuntime,
      listHubProviderSupportedProtocols,
    } = await import("./hub-provider-config.js");
    const { validateHubProviderProbeBaseUrl } = await import("./probe-validate.js");

    expect(resolveHubProviderProtocolForRuntime).toBe(resolveHubProviderEndpointForRuntime);

    // All 5 major dual-protocol vendor hosts must pass probe allowlist validation.
    for (const url of [
      "https://api.deepseek.com/v1",
      "https://api.deepseek.com/anthropic",
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "https://dashscope.aliyuncs.com/apps/anthropic",
      "https://api.moonshot.cn/v1",
      "https://api.moonshot.cn/anthropic",
      "https://api.minimaxi.com/v1",
      "https://api.minimaxi.com/anthropic",
      "https://open.bigmodel.cn/api/paas/v4",
      "https://open.bigmodel.cn/api/anthropic",
    ]) {
      expect(() => validateHubProviderProbeBaseUrl(url)).not.toThrow();
    }

    const deepseek = {
      protocol: "openai-chat-completions" as const,
      baseUrl: "https://api.deepseek.com/v1",
      endpoints: {
        "openai-chat-completions": "https://api.deepseek.com/v1",
        "anthropic-messages": "https://api.deepseek.com/anthropic",
      },
    };
    expect(listHubProviderSupportedProtocols(deepseek)).toEqual([
      "openai-chat-completions",
      "anthropic-messages",
    ]);
    expect(resolveHubProviderEndpointForRuntime(deepseek, "claude-agent-sdk")).toEqual({
      protocol: "anthropic-messages",
      baseUrl: "https://api.deepseek.com/anthropic",
    });
    expect(resolveHubProviderEndpointForRuntime(deepseek, "codex")).toEqual({
      protocol: "openai-chat-completions",
      baseUrl: "https://api.deepseek.com/v1",
    });
    expect(resolveHubProviderEndpointForRuntime(deepseek, "codex-app-server")).toEqual({
      protocol: "openai-chat-completions",
      baseUrl: "https://api.deepseek.com/v1",
    });
    expect(resolveHubProviderEndpointForRuntime(deepseek, "codex-sdk")).toEqual({
      protocol: "openai-chat-completions",
      baseUrl: "https://api.deepseek.com/v1",
    });
    expect(resolveHubProviderEndpointForRuntime(deepseek, "opencode-v2")).toEqual({
      protocol: "openai-chat-completions",
      baseUrl: "https://api.deepseek.com/v1",
    });
    expect(resolveHubProviderEndpointForRuntime(deepseek, "codex-tui")).toBeNull();

    // MiniMax primary Anthropic + secondary OpenAI
    const minimax = {
      protocol: "anthropic-messages" as const,
      baseUrl: "https://api.minimaxi.com/anthropic",
      endpoints: {
        "anthropic-messages": "https://api.minimaxi.com/anthropic",
        "openai-chat-completions": "https://api.minimaxi.com/v1",
      },
    };
    expect(resolveHubProviderEndpointForRuntime(minimax, "claude-agent-sdk")).toEqual({
      protocol: "anthropic-messages",
      baseUrl: "https://api.minimaxi.com/anthropic",
    });
    expect(resolveHubProviderEndpointForRuntime(minimax, "codex-app-server")).toEqual({
      protocol: "openai-chat-completions",
      baseUrl: "https://api.minimaxi.com/v1",
    });
    expect(resolveHubProviderEndpointForRuntime(minimax, "opencode-v2")).toEqual({
      protocol: "anthropic-messages",
      baseUrl: "https://api.minimaxi.com/anthropic",
    });

    // Legacy single-protocol OpenAI-only provider still blocks claude-agent-sdk
    const openaiOnly = {
      protocol: "openai-chat-completions" as const,
      baseUrl: "https://api.deepseek.com/v1",
    };
    expect(resolveHubProviderEndpointForRuntime(openaiOnly, "claude-agent-sdk")).toBeNull();
    expect(resolveHubProviderEndpointForRuntime(openaiOnly, "codex-app-server")).toEqual({
      protocol: "openai-chat-completions",
      baseUrl: "https://api.deepseek.com/v1",
    });
  });

  test("2. E2E: single DeepSeek key dispatches resolved (protocol, baseUrl) simultaneously to claude-agent-sdk, codex-app-server, and opencode-v2 + batch sync", async () => {
    const { db } = await import("./db.js");
    const { pushEvent } = await import("./push.js");

    // Save DeepSeek with ONE key and secondary anthropic-messages endpoint
    const saved = await httpJson("PUT", `/api/providers?network_id=${netId}`, ownerToken, {
      revision: 0,
      provider: {
        id: "deepseek-dual",
        label: "DeepSeek",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://api.deepseek.com/v1",
        endpoints: {
          "anthropic-messages": "https://api.deepseek.com/anthropic",
        },
        models: ["deepseek-chat", "deepseek-reasoner"],
        key: SECRET_DS_1,
      },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.ok).toBe(true);
    expect(saved.body.provider.endpoints).toEqual({
      "openai-chat-completions": "https://api.deepseek.com/v1",
      "anthropic-messages": "https://api.deepseek.com/anthropic",
    });
    expect(saved.text).not.toContain(SECRET_DS_1);

    // Verify GET /api/providers projects normalized endpoints and Vault stores only ONE key
    const listed = await httpJson("GET", `/api/providers?network_id=${netId}`, ownerToken);
    expect(listed.status).toBe(200);
    const dsRow = listed.body.providers.find((p: any) => p.id === "deepseek-dual");
    expect(dsRow.endpoints).toEqual({
      "openai-chat-completions": "https://api.deepseek.com/v1",
      "anthropic-messages": "https://api.deepseek.com/anthropic",
    });
    expect(listed.text).not.toContain(SECRET_DS_1);

    const vaultRows = db.all<{ key: string }>(
      "SELECT key FROM network_secrets WHERE network_id = ?1",
      netId,
    );
    expect(vaultRows).toHaveLength(1);

    const { createOpenCodeV2ProviderRequest } = await import("./opencode-v2-provider-relay.js");

    const caller = {
      authCtx: { userId: ownerUserId, networkId: null, tokenId: null },
      rawCredential: ownerToken,
      requestedNetworkId: netId,
    };

    const makeAckData = (envWritten: string) => ({
      hubProviderId: "deepseek-dual",
      provider: {
        id: "deepseek-dual",
        name: "DeepSeek",
        headerKeys: [],
        envNames: [envWritten],
        credentialPresent: true,
        models: [
          { modelID: "deepseek-chat", name: "deepseek-chat" },
          { modelID: "deepseek-reasoner", name: "deepseek-reasoner" },
        ],
      },
      created: true,
      envWritten,
      apply: {
        strategy: "controlled_restart",
        requiresRestart: true,
        reason: "opencode_inline_config_and_env_loaded_at_start",
        refreshAction: "refresh_catalog_after_restart",
      },
    });

    const targets = [
      {
        nodeId: claudeNodeId,
        nodeToken: claudeToken,
        runtime: "claude-agent-sdk",
        envWritten: "HUB_CLAUDE_DEEPSEEK_KEY",
        expectedProtocol: "anthropic-messages",
        expectedBaseUrl: "https://api.deepseek.com/anthropic",
      },
      {
        nodeId: codexNodeId,
        nodeToken: codexToken,
        runtime: "codex-app-server",
        envWritten: "HUB_CODEX_DEEPSEEK_KEY",
        expectedProtocol: "openai-chat-completions",
        expectedBaseUrl: "https://api.deepseek.com/v1",
      },
      {
        nodeId: opencodeNodeId,
        nodeToken: opencodeToken,
        runtime: "opencode-v2",
        envWritten: "HUB_OPENCODE_DEEPSEEK_KEY",
        expectedProtocol: "openai-chat-completions",
        expectedBaseUrl: "https://api.deepseek.com/v1",
      },
    ] as const;

    for (const t of targets) {
      const dispatched = createOpenCodeV2ProviderRequest(
        caller,
        t.nodeId,
        { op: "apply_hub_provider", hubProviderId: "deepseek-dual" },
        { hasOnlineSubscriber: () => true, pushDoorbell: pushEvent },
      );
      expect(dispatched.ok).toBe(true);
      if (!dispatched.ok) continue;

      const pulled = await httpJson(
        "GET",
        `/api/node/opencode-v2-provider-requests/${dispatched.requestId}`,
        t.nodeToken,
      );
      expect(pulled.status).toBe(200);
      expect(pulled.body.payload.op).toBe("apply_hub_provider");
      expect(pulled.body.payload.hubProvider.protocol).toBe(t.expectedProtocol);
      expect(pulled.body.payload.hubProvider.baseUrl).toBe(t.expectedBaseUrl);
      expect(pulled.body.payload.apiKey).toBe(SECRET_DS_1);

      const acked = await httpJson(
        "POST",
        `/api/node/opencode-v2-provider-requests/${dispatched.requestId}/ack`,
        t.nodeToken,
        { ok: true, data: makeAckData(t.envWritten) },
      );
      expect(acked.status).toBe(200);
    }

    // Bindings ledger reflects all 3 runtimes in_sync
    const bindings = await httpJson("GET", `/api/providers/deepseek-dual/bindings?network_id=${netId}`, ownerToken);
    expect(bindings.status).toBe(200);
    expect(bindings.body.summary).toEqual({
      total: 3,
      in_sync: 3,
      outdated: 0,
      disabled_upstream: 0,
    });

    // Rotate the single Vault key (rev 1 -> 2) and run batch sync across all 3 runtimes
    const rotated = await httpJson("PUT", `/api/providers?network_id=${netId}`, ownerToken, {
      revision: 1,
      provider: {
        id: "deepseek-dual",
        label: "DeepSeek",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://api.deepseek.com/v1",
        endpoints: {
          "openai-chat-completions": "https://api.deepseek.com/v1",
          "anthropic-messages": "https://api.deepseek.com/anthropic",
        },
        models: ["deepseek-chat", "deepseek-reasoner"],
        key: SECRET_DS_2,
      },
    });
    expect(rotated.status).toBe(200);

    const { syncHubProvider } = await import("./hub-provider-config.js");
    const synced = await syncHubProvider(
      { userId: ownerUserId, isNode: false, networkId: netId, rawCredential: ownerToken },
      "deepseek-dual",
      { waitMs: 0 },
      { hasOnlineSubscriber: () => true, pushDoorbell: pushEvent },
    );
    expect(synced.ok).toBe(true);
    const reqByTarget = new Map<string, string>();
    if ("results" in synced) {
      expect(synced.summary).toEqual({ requested: 3, succeeded: 0, queued: 3, failed: 0 });
      for (const r of synced.results) {
        expect(r.ok).toBe(true);
        expect(r.status).toBe("pending");
        expect(r.requestId).toBeTruthy();
        reqByTarget.set(r.targetId, r.requestId!);
      }
    }

    // Verify each node receives the rotated key with its runtime-resolved endpoint
    for (const t of targets) {
      const reqId = reqByTarget.get(t.nodeId)!;
      const pulled = await httpJson(
        "GET",
        `/api/node/opencode-v2-provider-requests/${reqId}`,
        t.nodeToken,
      );
      expect(pulled.status).toBe(200);
      expect(pulled.body.payload.hubProvider.protocol).toBe(t.expectedProtocol);
      expect(pulled.body.payload.hubProvider.baseUrl).toBe(t.expectedBaseUrl);
      expect(pulled.body.payload.apiKey).toBe(SECRET_DS_2);

      const acked = await httpJson(
        "POST",
        `/api/node/opencode-v2-provider-requests/${reqId}/ack`,
        t.nodeToken,
        { ok: true, data: makeAckData(t.envWritten) },
      );
      expect(acked.status).toBe(200);
    }
  });

  test("3. backward compat: pure OpenAI provider without endpoints keeps exact 12 keys and still rejects claude-agent-sdk", async () => {
    const saved = await httpJson("PUT", `/api/providers?network_id=${netId}`, ownerToken, {
      revision: 0,
      provider: {
        id: "openai-only",
        label: "OpenAI Only",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://api.deepseek.com/v1",
        models: ["deepseek-chat"],
        key: SECRET_DS_1,
      },
    });
    expect(saved.status).toBe(200);
    expect(Object.keys(saved.body.provider).sort()).toEqual([
      "baseUrl", "compatible_runtimes", "credential_present", "enabled", "id", "label",
      "models", "protocol", "revision", "source", "updated_at", "verification",
    ]);

    const { createOpenCodeV2ProviderRequest } = await import("./opencode-v2-provider-relay.js");
    const blocked = createOpenCodeV2ProviderRequest(
      {
        authCtx: { userId: ownerUserId, networkId: null, tokenId: null },
        rawCredential: ownerToken,
        requestedNetworkId: netId,
      },
      claudeNodeId,
      { op: "apply_hub_provider", hubProviderId: "openai-only" },
      { hasOnlineSubscriber: () => true },
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.httpStatus).toBe(409);
      expect(blocked.body.error).toBe("runtime_protocol_not_supported");
    }
  });

  test("4. POST /api/providers/:id/test supports optional protocol (body & query) and returns supported_protocols", async () => {
    const { setHubProviderProbeTransportForTest } = await import("./hub-provider-config.js");

    const seen: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    setHubProviderProbeTransportForTest({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: async (args) => {
        seen.push({ url: args.url.toString(), method: args.method, headers: args.headers });
        return {
          status: 200,
          bodyText: JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }),
        };
      },
    });

    // Default test -> probes primary openai-chat-completions
    const defTest = await httpJson("POST", `/api/providers/deepseek-dual/test?network_id=${netId}`, ownerToken);
    expect(defTest.status).toBe(200);
    expect(defTest.body.ok).toBe(true);
    expect(defTest.body.supported_protocols).toEqual(["openai-chat-completions", "anthropic-messages"]);
    expect(defTest.body.probe).toMatchObject({
      reachable: true,
      protocol: "openai-chat-completions",
      endpoint: "/models",
      http_status: 200,
      reason: "ok",
    });
    expect(seen[0]?.url).toBe("https://api.deepseek.com/v1/models");
    expect(seen[0]?.headers.Authorization).toBe(`Bearer ${SECRET_DS_2}`);
    expect(defTest.text).not.toContain(SECRET_DS_2);

    // Explicit protocol via JSON body -> probes secondary anthropic-messages endpoint with x-api-key
    const anthroTest = await httpJson("POST", `/api/providers/deepseek-dual/test?network_id=${netId}`, ownerToken, {
      protocol: "anthropic-messages",
    });
    expect(anthroTest.status).toBe(200);
    expect(anthroTest.body.ok).toBe(true);
    expect(anthroTest.body.supported_protocols).toEqual(["openai-chat-completions", "anthropic-messages"]);
    expect(anthroTest.body.probe).toMatchObject({
      reachable: true,
      protocol: "anthropic-messages",
      endpoint: "/v1/models",
      http_status: 200,
      reason: "ok",
    });
    expect(seen[1]?.url).toBe("https://api.deepseek.com/anthropic/v1/models");
    expect(seen[1]?.headers["x-api-key"]).toBe(SECRET_DS_2);
    expect(seen[1]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(anthroTest.text).not.toContain(SECRET_DS_2);

    // Explicit protocol via query param -> works identically
    const queryTest = await httpJson(
      "POST",
      `/api/providers/deepseek-dual/test?network_id=${netId}&protocol=anthropic-messages`,
      ownerToken,
    );
    expect(queryTest.status).toBe(200);
    expect(queryTest.body.probe.protocol).toBe("anthropic-messages");

    // Unconfigured protocol -> 409 runtime_protocol_not_supported
    const unconfigured = await httpJson("POST", `/api/providers/deepseek-dual/test?network_id=${netId}`, ownerToken, {
      protocol: "openai-responses",
    });
    expect(unconfigured.status).toBe(409);
    expect(unconfigured.body.error).toBe("runtime_protocol_not_supported");

    // Invalid protocol name -> 400 invalid_hub_provider
    const badProto = await httpJson("POST", `/api/providers/deepseek-dual/test?network_id=${netId}`, ownerToken, {
      protocol: "not-a-protocol",
    });
    expect(badProto.status).toBe(400);
    expect(badProto.body.error).toBe("invalid_hub_provider");
  });

  test("5. strict validation, SSRF rejection, cross-origin key guard, and daemon bindHubProvider secondary openai-responses", async () => {
    // Reject invalid keys, conflicting primary URL, non-HTTPS, non-443 port, userinfo/query, private/loopback/metadata/IP literals
    const badEndpointsList: Array<Record<string, unknown>> = [
      { "unknown-proto": "https://api.deepseek.com/anthropic" },
      { "openai-chat-completions": "https://api.minimaxi.com/v1" },
      { "anthropic-messages": "http://api.deepseek.com/anthropic" },
      { "anthropic-messages": "https://api.deepseek.com:8443/anthropic" },
      { "anthropic-messages": "https://user:pass@api.deepseek.com/anthropic" },
      { "anthropic-messages": "https://api.deepseek.com/anthropic?k=1" },
      { "anthropic-messages": "https://127.0.0.1/anthropic" },
      { "anthropic-messages": "https://169.254.169.254/latest/meta-data" },
      { "anthropic-messages": "https://10.0.0.1/anthropic" },
      { "anthropic-messages": "https://metadata.google.internal/anthropic" },
      { "anthropic-messages": "https://93.184.216.34/anthropic" },
      { "anthropic-messages": "" },
    ];
    for (const badEndpoints of badEndpointsList) {
      const res = await httpJson("PUT", `/api/providers?network_id=${netId}`, ownerToken, {
        revision: 0,
        provider: {
          id: "bad-ep-test",
          label: "Bad Endpoints",
          enabled: true,
          protocol: "openai-chat-completions",
          baseUrl: "https://api.deepseek.com/v1",
          endpoints: badEndpoints,
          models: ["deepseek-chat"],
          key: SECRET_DS_1,
        },
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_hub_provider");
    }

    // Same-origin upgrade on openai-only (https://api.deepseek.com/v1 -> add https://api.deepseek.com/anthropic)
    // succeeds WITHOUT re-entering key, while cross-origin secondary endpoint WITHOUT key is rejected!
    const crossOriginNoKey = await httpJson("PUT", `/api/providers?network_id=${netId}`, ownerToken, {
      revision: 1,
      provider: {
        id: "openai-only",
        label: "OpenAI Only",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://api.deepseek.com/v1",
        endpoints: { "anthropic-messages": "https://api.minimaxi.com/anthropic" },
        models: ["deepseek-chat"],
      },
    });
    expect(crossOriginNoKey.status).toBe(400);
    expect(crossOriginNoKey.body.error).toBe("provider_key_required");

    const sameOriginNoKey = await httpJson("PUT", `/api/providers?network_id=${netId}`, ownerToken, {
      revision: 1,
      provider: {
        id: "openai-only",
        label: "OpenAI Only",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://api.deepseek.com/v1",
        endpoints: { "anthropic-messages": "https://api.deepseek.com/anthropic" },
        models: ["deepseek-chat"],
      },
    });
    expect(sameOriginNoKey.status).toBe(200);
    expect(sameOriginNoKey.body.provider.verification).toBe("not_checked");
    expect(sameOriginNoKey.body.provider.endpoints).toEqual({
      "openai-chat-completions": "https://api.deepseek.com/v1",
      "anthropic-messages": "https://api.deepseek.com/anthropic",
    });

    // Non-allowlisted custom HTTPS secondary endpoint saves OK, but probe fails closed with host_not_allowlisted
    const customDual = await httpJson("PUT", `/api/providers?network_id=${netId}`, ownerToken, {
      revision: 0,
      provider: {
        id: "custom-dual",
        label: "Custom Dual",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://api.deepseek.com/v1",
        endpoints: { "anthropic-messages": "https://llm-gateway.corp.example/anthropic" },
        models: ["deepseek-chat"],
        key: SECRET_DS_1,
      },
    });
    expect(customDual.status).toBe(200);
    const { setHubProviderProbeTransportForTest } = await import("./hub-provider-config.js");
    let calls = 0;
    setHubProviderProbeTransportForTest({
      lookup: async () => { calls++; return [{ address: "93.184.216.34", family: 4 }]; },
      request: async () => { calls++; return { status: 200, bodyText: "{}" }; },
    });
    const customProbe = await httpJson("POST", `/api/providers/custom-dual/test?network_id=${netId}`, ownerToken, {
      protocol: "anthropic-messages",
    });
    expect(customProbe.status).toBe(200);
    expect(customProbe.body.ok).toBe(false);
    expect(customProbe.body.probe.reason).toBe("host_not_allowlisted");
    expect(calls).toBe(0);

    // Multi-protocol provider with primary anthropic-messages + secondary openai-responses
    // lights up compatible_runtimes: ["codex-tui"] and succeeds in bindHubProvider!
    const dualResp = await httpJson("PUT", `/api/providers?network_id=${netId}`, ownerToken, {
      revision: 0,
      provider: {
        id: "minimax-responses",
        label: "MiniMax Dual",
        enabled: true,
        protocol: "anthropic-messages",
        baseUrl: "https://api.minimaxi.com/anthropic",
        endpoints: { "openai-responses": "https://api.minimaxi.com/v1" },
        models: ["MiniMax-M2.5"],
        key: SECRET_MM,
      },
    });
    expect(dualResp.status).toBe(200);
    expect(dualResp.body.provider.compatible_runtimes).toEqual(["codex-tui"]);

    const { bindHubProvider } = await import("./hub-provider-config.js");
    const bound = bindHubProvider(
      { userId: ownerUserId, isNode: false, networkId: netId },
      { id: "minimax-responses", revision: 1, daemon_node_id: daemonId, daemon_revision: 0, confirm: true },
    );
    expect(bound.ok).toBe(true);
  });

  test("6. PostgreSQL DDL/SQL translation compatibility for hub_provider_configs & hub_provider_bindings", async () => {
    const { sqliteToPostgres } = await import("./db-adapter.js");
    const queries = [
      `SELECT revision, config_json, secret_key_ref, updated_at,
              verification, verified_at, verification_message, verification_latency_ms
         FROM hub_provider_configs
        WHERE network_id = ?1 AND provider_id = ?2`,
      `INSERT INTO hub_provider_configs (
         network_id, provider_id, revision, config_json, secret_key_ref, updated_at,
         verification, verified_at, verification_message, verification_latency_ms
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
       ON CONFLICT(network_id, provider_id) DO UPDATE SET
         revision = excluded.revision,
         config_json = excluded.config_json`,
    ];
    for (const q of queries) {
      const pg = sqliteToPostgres(q);
      expect(pg).toContain("$1");
      expect(pg).not.toContain("?1");
    }
  });
});
