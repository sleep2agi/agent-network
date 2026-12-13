// #6198 PR 1b — Hub server contract tests for Codex official-account <-> global Hub Provider
// hot-switch: `codex-app-server-sdk` alias normalization, `codex_provider_switch_capable` &
// `codex_model_source` heartbeat sanitization/projection (full + light=1 + config + status),
// atomic `apply_hub_provider` model selection, `delete_custom_provider` model restore +
// `hub_provider_bindings` cleanup, ack whitelist projection, and PostgreSQL SQL compatibility.
//
// Run (SQLite): cd server && COMMHUB_DB=/tmp/codex-switch.db bun test src/codex-provider-switch-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/codex-provider-switch-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import "./require-explicit-test-db.js";
import { createNetworkTokenForNode, register } from "./auth.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { db } from "./db.js";
import { putHubProvider, readHubProviders, type Human } from "./hub-provider-config.js";
import {
  isHubProviderProtocolSupportedForNodeRuntime,
  normalizeNodeHubProviderRuntime,
  resolveNodeHubProviderRuntime,
} from "./hub-provider-ledger.js";
import { formatNeedsYouUtcTimestamp } from "./needs-you.js";
import {
  clearOpenCodeV2ProviderWaitersForTest,
  projectOpenCodeV2ProviderAckResult,
} from "./opencode-v2-provider-relay.js";
import { _resetVaultKeyForTest } from "./vault.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let prevVaultKey: string | undefined;
let vaultKeyOverridden = false;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let netA = "";
let ownerAId = "";
let ownerAToken = "";

const NODE_SDK_ALIAS = `cx6198-sdk-${stamp}`;
const NODE_SDK_ID = `n_cx6198_sdk_${stamp}`;
let nodeSdkToken = "";

const NODE_LEGACY_ALIAS = `cx6198-leg-${stamp}`;
const NODE_LEGACY_ID = `n_cx6198_leg_${stamp}`;
let nodeLegacyToken = "";

const HUB_COMPAT_APPLY = {
  strategy: "controlled_restart",
  requiresRestart: true,
  reason: "opencode_inline_config_and_env_loaded_at_start",
  refreshAction: "refresh_catalog_after_restart",
} as const;

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const line = raw.split("\n").filter((x) => x.startsWith("data:")).at(-1);
  const rpc = line ? JSON.parse(line.slice(5)) : JSON.parse(raw);
  const text = String(rpc.result?.content?.[0]?.text ?? "");
  return { status: res.status, rpc, body: text ? JSON.parse(text) : null };
}

async function api(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { rawText: text };
  }
  return { status: res.status, text, body: parsed };
}

function seedNode(opts: {
  nodeId: string;
  alias: string;
  runtime: string;
  snapshot?: Record<string, unknown> | null;
}) {
  const ts = formatNeedsYouUtcTimestamp(Date.now() - 10_000);
  db.run(
    `INSERT INTO nodes (
       node_id, node_name, alias, runtime, network_id, owner_user_id,
       lifecycle_state, config_snapshot, created_at, updated_at
     ) VALUES (?1, ?2, ?2, ?3, ?4, ?5, 'active', ?6, ?7, ?7)`,
    [
      opts.nodeId,
      opts.alias,
      opts.runtime,
      netA,
      ownerAId,
      opts.snapshot ? JSON.stringify(opts.snapshot) : null,
      ts,
    ],
  );
  db.run(
    `INSERT INTO sessions (
       resume_id, alias, agent, status, node_id, network_id, updated_at, last_seen_at
     ) VALUES (?1, ?2, ?3, 'idle', ?4, ?5, ?6, ?6)`,
    [`res_${opts.nodeId}`, opts.alias, opts.runtime, opts.nodeId, netA, ts],
  );
}

function humanCtx(): Human {
  return {
    userId: ownerAId,
    networkId: netA,
    isNode: false,
    canWrite: () => true,
  };
}

beforeAll(async () => {
  prevVaultKey = process.env.ANET_HUB_SECRET_VAULT_KEY;
  if (!prevVaultKey || !/^[0-9a-fA-F]{64}$/.test(prevVaultKey)) {
    process.env.ANET_HUB_SECRET_VAULT_KEY = randomBytes(32).toString("hex");
    _resetVaultKeyForTest();
    vaultKeyOverridden = true;
  }

  const boot = register(`cx6198_boot_${stamp}`, "Cx6198-Boot-0!", undefined, "boot");
  expect(boot.ok).toBe(true);

  const regA = register(`cx6198_owner_${stamp}`, "Cx6198-Owner-A1!", undefined, "ownerA");
  expect(regA.ok).toBe(true);
  netA = regA.network_id!;
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;

  const tokSdk = createNetworkTokenForNode(ownerAId, netA, NODE_SDK_ALIAS, NODE_SDK_ID);
  expect(tokSdk.ok).toBe(true);
  nodeSdkToken = tokSdk.token!;

  const tokLeg = createNetworkTokenForNode(ownerAId, netA, NODE_LEGACY_ALIAS, NODE_LEGACY_ID);
  expect(tokLeg.ok).toBe(true);
  nodeLegacyToken = tokLeg.token!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(() => {
  clearOpenCodeV2ProviderWaitersForTest();
  for (const tbl of [
    "opencode_v2_provider_requests",
    "hub_provider_bindings",
    "hub_provider_configs",
    "network_secrets",
    "sessions",
    "nodes",
  ]) {
    db.run(`DELETE FROM ${tbl} WHERE network_id = ?1`, [netA]);
  }
});

afterAll(() => {
  clearOpenCodeV2ProviderWaitersForTest();
  try { server?.stop(true); } catch {}
  if (vaultKeyOverridden) {
    if (prevVaultKey === undefined) delete process.env.ANET_HUB_SECRET_VAULT_KEY;
    else process.env.ANET_HUB_SECRET_VAULT_KEY = prevVaultKey;
    _resetVaultKeyForTest();
  }
});

describe("#6198 PR 1b unit contracts — alias normalization & ack whitelist", () => {
  test("codex-app-server-sdk normalizes to codex-app-server and allows openai-responses + openai-chat-completions while rejecting anthropic-messages", () => {
    expect(normalizeNodeHubProviderRuntime("codex-app-server-sdk")).toBe("codex-app-server");
    expect(normalizeNodeHubProviderRuntime("  CODEX-APP-SERVER-SDK  ")).toBe("codex-app-server");
    expect(resolveNodeHubProviderRuntime("codex-app-server-sdk")).toBe("codex-app-server");
    expect(resolveNodeHubProviderRuntime(null, JSON.stringify({ runtime: "codex-app-server-sdk" }))).toBe("codex-app-server");

    const rt = resolveNodeHubProviderRuntime("codex-app-server-sdk");
    expect(isHubProviderProtocolSupportedForNodeRuntime(rt, "openai-responses")).toBe(true);
    expect(isHubProviderProtocolSupportedForNodeRuntime(rt, "openai-chat-completions")).toBe(true);
    expect(isHubProviderProtocolSupportedForNodeRuntime(rt, "anthropic-messages")).toBe(false);
  });

  test("projectOpenCodeV2ProviderAckResult whitelists reloadState, generation, activeSource, restoredDefaultOpenAiLogin and preserves legacy acks", () => {
    const baseProvider = {
      id: "deepseek",
      name: "DeepSeek",
      headerKeys: [],
      envNames: ["HUB_CODEX_DEEPSEEK_API_KEY"],
      credentialPresent: true,
      models: [{ modelID: "deepseek-chat", name: "deepseek-chat" }],
    };

    // 1. Legacy node ack without new optional fields -> exact legacy shape
    const legacyApply = projectOpenCodeV2ProviderAckResult("apply_hub_provider", {
      hubProviderId: "deepseek",
      provider: baseProvider,
      created: true,
      envWritten: "HUB_CODEX_DEEPSEEK_API_KEY",
      apply: HUB_COMPAT_APPLY,
    });
    expect(legacyApply).toEqual({
      hubProviderId: "deepseek",
      provider: baseProvider,
      created: true,
      envWritten: "HUB_CODEX_DEEPSEEK_API_KEY",
      apply: HUB_COMPAT_APPLY,
    });

    // 2. New node ack on apply_hub_provider with hot reload metadata + dirty fields stripped
    const fakeSecret = ["sk-", "neverLeakAckSecret12345"].join("");
    const hotApply = projectOpenCodeV2ProviderAckResult("apply_hub_provider", {
      hubProviderId: "deepseek",
      provider: baseProvider,
      created: false,
      apply: HUB_COMPAT_APPLY,
      reloadState: "reloaded",
      generation: 4,
      activeSource: {
        kind: "hub_provider",
        provider_id: "deepseek",
        provider_label: "DeepSeek",
        protocol: "openai-chat-completions",
        model: "deepseek-chat",
        revision: 2,
        generation: 4,
        pending: false,
        updated_at: 1797205000000,
        apiKey: fakeSecret,
      },
      restoredDefaultOpenAiLogin: false,
      leakedSecret: fakeSecret,
    });
    expect(hotApply).toMatchObject({
      hubProviderId: "deepseek",
      reloadState: "reloaded",
      generation: 4,
      restoredDefaultOpenAiLogin: false,
      activeSource: {
        kind: "hub_provider",
        provider_id: "deepseek",
        provider_label: "DeepSeek",
        protocol: "openai-chat-completions",
        model: "deepseek-chat",
        revision: 2,
        generation: 4,
        pending: false,
        updated_at: 1797205000000,
      },
    });
    expect(JSON.stringify(hotApply)).not.toContain(fakeSecret);

    // 3. delete_custom_provider ack whitelists restoredDefaultOpenAiLogin, pending_idle, official_account source; drops invalid values
    const cleanDel = projectOpenCodeV2ProviderAckResult("delete_custom_provider", {
      providerID: "deepseek",
      deleted: true,
      removedEnvNames: ["HUB_CODEX_DEEPSEEK_API_KEY"],
      apply: HUB_COMPAT_APPLY,
      reloadState: "pending_idle",
      generation: 5,
      restoredDefaultOpenAiLogin: true,
      activeSource: {
        kind: "official_account",
        model: "gpt-5.4",
        generation: 5,
        pending: true,
        updated_at: 1797205001000,
      },
    });
    expect(cleanDel).toMatchObject({
      providerID: "deepseek",
      deleted: true,
      reloadState: "pending_idle",
      generation: 5,
      restoredDefaultOpenAiLogin: true,
      activeSource: {
        kind: "official_account",
        model: "gpt-5.4",
        generation: 5,
        pending: true,
        updated_at: 1797205001000,
      },
    });

    const dirtyDel = projectOpenCodeV2ProviderAckResult("delete_custom_provider", {
      providerID: "deepseek",
      deleted: true,
      removedEnvNames: [],
      apply: HUB_COMPAT_APPLY,
      reloadState: "invalid_state",
      generation: -3,
      restoredDefaultOpenAiLogin: "yes",
      activeSource: { kind: "hub_provider", provider_id: fakeSecret },
    });
    expect(dirtyDel).toEqual({
      providerID: "deepseek",
      deleted: true,
      removedEnvNames: [],
      apply: HUB_COMPAT_APPLY,
    });
  });
});

describe("#6198 PR 1b HTTP end-to-end — codex-app-server-sdk switch, atomic model, binding cleanup & projections", () => {
  test("codex-app-server-sdk supports DeepSeek/MiniMax (openai-chat-completions) & openai-responses, rejects anthropic-messages, preserves /api/providers 12-key compat, supports atomic model & delete cleanup", async () => {
    seedNode({ nodeId: NODE_SDK_ID, alias: NODE_SDK_ALIAS, runtime: "codex-app-server-sdk" });
    seedNode({ nodeId: NODE_LEGACY_ID, alias: NODE_LEGACY_ALIAS, runtime: "codex-app-server" });

    const h = humanCtx();
    const dsKey = ["sk-", "ds-dummy-key-6198-001"].join("");
    const respKey = ["sk-", "resp-dummy-key-6198-002"].join("");
    const anthroKey = ["sk-", "anthro-dummy-key-6198-003"].join("");

    expect(putHubProvider(h, 0, {
      id: "deepseek",
      label: "DeepSeek",
      enabled: true,
      protocol: "openai-chat-completions",
      baseUrl: "https://api.deepseek.example.invalid/v1",
      models: ["deepseek-chat", "deepseek-reasoner"],
      key: dsKey,
    }).ok).toBe(true);

    expect(putHubProvider(h, 0, {
      id: "openai-corp",
      label: "OpenAI Corp",
      enabled: true,
      protocol: "openai-responses",
      baseUrl: "https://openai-corp.example.invalid/v1",
      models: ["gpt-5.4", "gpt-5.3-codex"],
      key: respKey,
    }).ok).toBe(true);

    expect(putHubProvider(h, 0, {
      id: "claude-corp",
      label: "Claude Corp",
      enabled: true,
      protocol: "anthropic-messages",
      baseUrl: "https://anthropic.example.invalid/v1",
      models: ["claude-sonnet-4-5"],
      key: anthroKey,
    }).ok).toBe(true);

    // Hard red-line: readHubProviders keeps exact 12 keys and legacy compatible_runtimes untouched!
    const listed = readHubProviders(h);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      for (const p of listed.providers) {
        expect(Object.keys(p).sort()).toEqual([
          "baseUrl", "compatible_runtimes", "credential_present", "enabled", "id", "label",
          "models", "protocol", "revision", "source", "updated_at", "verification",
        ]);
      }
      const byId = new Map(listed.providers.map((p) => [p.id, p]));
      expect(byId.get("openai-corp")?.compatible_runtimes).toEqual(["codex-tui"]);
      expect(byId.get("deepseek")?.compatible_runtimes).toEqual([]);
      expect(byId.get("claude-corp")?.compatible_runtimes).toEqual([]);
    }

    // 1. anthropic-messages on codex-app-server-sdk -> 409 runtime_protocol_not_supported
    const badProto = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "apply_hub_provider", hubProviderId: "claude-corp" },
    );
    expect(badProto.status).toBe(409);
    expect(badProto.body.error).toBe("runtime_protocol_not_supported");

    // 2. apply_hub_provider model validation: unknown model not in cfg.models -> 400 invalid_params
    const wrongModel = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "apply_hub_provider", hubProviderId: "deepseek", model: "gpt-5.4" },
    );
    expect(wrongModel.status).toBe(400);
    expect(wrongModel.body.error).toBe("invalid_params");

    const illegalModel = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "apply_hub_provider", hubProviderId: "deepseek", model: "../etc/passwd" },
    );
    expect(illegalModel.status).toBe(400);
    expect(illegalModel.body.error).toBe("invalid_params");

    // 3. openai-responses works on codex-app-server-sdk too
    const applyResp = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "apply_hub_provider", hubProviderId: "openai-corp", model: "gpt-5.4" },
    );
    expect(applyResp.status).toBe(200);
    const pullResp = await api(nodeSdkToken, "GET", `/api/node/opencode-v2-provider-requests/${applyResp.body.request_id}`);
    expect(pullResp.status).toBe(200);
    expect(pullResp.body.payload.selectedModel).toBe("gpt-5.4");
    expect(pullResp.body.payload.hubProvider.protocol).toBe("openai-responses");

    // 4. Atomic switch on codex-app-server-sdk to DeepSeek (openai-chat-completions) with model="deepseek-reasoner"
    const applyDs = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "apply_hub_provider", hubProviderId: "deepseek", model: "deepseek-reasoner" },
    );
    expect(applyDs.status).toBe(200);
    const dsReqId: string = applyDs.body.request_id;

    // Also apply deepseek to NODE_LEGACY_ID so we prove delete_custom_provider only cleans the target node's binding!
    const applyDsLegacy = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(NODE_LEGACY_ID)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "apply_hub_provider", hubProviderId: "deepseek" },
    );
    expect(applyDsLegacy.status).toBe(200);
    const legReqId: string = applyDsLegacy.body.request_id;

    // Pull encrypted payload on NODE_SDK_ID -> carries selectedModel + protocol + decrypted key
    const pulledDs = await api(nodeSdkToken, "GET", `/api/node/opencode-v2-provider-requests/${dsReqId}`);
    expect(pulledDs.status).toBe(200);
    expect(pulledDs.body.payload.hubProviderId).toBe("deepseek");
    expect(pulledDs.body.payload.selectedModel).toBe("deepseek-reasoner");
    expect(pulledDs.body.payload.hubProvider.protocol).toBe("openai-chat-completions");
    expect(pulledDs.body.payload.apiKey).toBe(dsKey);

    // Ack NODE_SDK_ID with reloadState + generation + activeSource
    const ackDs = await api(nodeSdkToken, "POST", `/api/node/opencode-v2-provider-requests/${dsReqId}/ack`, {
      ok: true,
      data: {
        hubProviderId: "deepseek",
        provider: {
          id: "deepseek",
          name: "DeepSeek",
          headerKeys: [],
          envNames: ["HUB_CODEX_DEEPSEEK_API_KEY"],
          credentialPresent: true,
          models: [
            { modelID: "deepseek-chat", name: "deepseek-chat" },
            { modelID: "deepseek-reasoner", name: "deepseek-reasoner" },
          ],
        },
        created: true,
        envWritten: "HUB_CODEX_DEEPSEEK_API_KEY",
        apply: HUB_COMPAT_APPLY,
        reloadState: "reloaded",
        generation: 2,
        activeSource: {
          kind: "hub_provider",
          provider_id: "deepseek",
          provider_label: "DeepSeek",
          protocol: "openai-chat-completions",
          model: "deepseek-reasoner",
          revision: 1,
          generation: 2,
          pending: false,
          updated_at: 1797205100000,
        },
      },
    });
    expect(ackDs.status).toBe(200);

    // Ack NODE_LEGACY_ID (legacy format without new optional fields)
    await api(nodeLegacyToken, "GET", `/api/node/opencode-v2-provider-requests/${legReqId}`);
    await api(nodeLegacyToken, "POST", `/api/node/opencode-v2-provider-requests/${legReqId}/ack`, {
      ok: true,
      data: {
        hubProviderId: "deepseek",
        provider: {
          id: "deepseek",
          name: "DeepSeek",
          headerKeys: [],
          envNames: ["HUB_CODEX_DEEPSEEK_API_KEY"],
          credentialPresent: true,
          models: [{ modelID: "deepseek-chat", name: "deepseek-chat" }],
        },
        created: true,
        apply: HUB_COMPAT_APPLY,
      },
    });

    // Client reads apply result -> receives whitelisted reloadState / generation / activeSource (zero secret)
    const readDs = await api(
      ownerAToken,
      "GET",
      `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/opencode-v2/provider/${dsReqId}?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
    );
    expect(readDs.status).toBe(200);
    expect(readDs.body.status).toBe("succeeded");
    expect(readDs.body.result.reloadState).toBe("reloaded");
    expect(readDs.body.result.generation).toBe(2);
    expect(readDs.body.result.activeSource).toMatchObject({
      kind: "hub_provider",
      provider_id: "deepseek",
      model: "deepseek-reasoner",
      generation: 2,
    });
    expect(readDs.text).not.toContain(dsKey);

    // GET /api/providers/deepseek/bindings shows BOTH nodes with normalized runtime="codex-app-server"
    const bindingsBefore = await api(ownerAToken, "GET", `/api/providers/deepseek/bindings?network_id=${encodeURIComponent(netA)}`);
    expect(bindingsBefore.status).toBe(200);
    const sdkBinding = bindingsBefore.body.bindings.find((b: any) => b.target_id === NODE_SDK_ID);
    expect(sdkBinding).toMatchObject({
      target_id: NODE_SDK_ID,
      target_kind: "node",
      runtime: "codex-app-server",
      status: "succeeded",
      drift: "in_sync",
    });

    // POST /api/providers/deepseek/sync works for codex-app-server-sdk target!
    const syncRes = await api(ownerAToken, "POST", `/api/providers/deepseek/sync?network_id=${encodeURIComponent(netA)}`, {
      targetIds: [NODE_SDK_ID],
      force: true,
      waitMs: 0,
    });
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.results[0]).toMatchObject({
      ok: true,
      targetId: NODE_SDK_ID,
      runtime: "codex-app-server",
    });

    // 5. delete_custom_provider invalid model -> 400 invalid_params
    const badDelModel = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "delete_custom_provider", providerID: "deepseek", model: "bad model with spaces" },
    );
    expect(badDelModel.status).toBe(400);
    expect(badDelModel.body.error).toBe("invalid_params");

    // 6. delete_custom_provider with optional model="gpt-5.4" switches back to official account & cleans binding on ack
    const delDs = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "delete_custom_provider", providerID: "deepseek", model: "gpt-5.4" },
    );
    expect(delDs.status).toBe(200);
    const delReqId: string = delDs.body.request_id;

    const pulledDel = await api(nodeSdkToken, "GET", `/api/node/opencode-v2-provider-requests/${delReqId}`);
    expect(pulledDel.status).toBe(200);
    expect(pulledDel.body.payload).toEqual({
      op: "delete_custom_provider",
      providerID: "deepseek",
      model: "gpt-5.4",
    });

    const ackDel = await api(nodeSdkToken, "POST", `/api/node/opencode-v2-provider-requests/${delReqId}/ack`, {
      ok: true,
      data: {
        providerID: "deepseek",
        deleted: true,
        removedEnvNames: ["HUB_CODEX_DEEPSEEK_API_KEY"],
        apply: HUB_COMPAT_APPLY,
        reloadState: "reloaded",
        generation: 3,
        restoredDefaultOpenAiLogin: true,
        activeSource: {
          kind: "official_account",
          model: "gpt-5.4",
          generation: 3,
          pending: false,
          updated_at: 1797205200000,
        },
      },
    });
    expect(ackDel.status).toBe(200);

    const readDel = await api(
      ownerAToken,
      "GET",
      `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/opencode-v2/provider/${delReqId}?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
    );
    expect(readDel.status).toBe(200);
    expect(readDel.body.result).toMatchObject({
      providerID: "deepseek",
      deleted: true,
      reloadState: "reloaded",
      generation: 3,
      restoredDefaultOpenAiLogin: true,
      activeSource: {
        kind: "official_account",
        model: "gpt-5.4",
        generation: 3,
        pending: false,
      },
    });

    // Verify stale binding for NODE_SDK_ID was removed, while NODE_LEGACY_ID binding remains intact!
    const bindingsAfter = await api(ownerAToken, "GET", `/api/providers/deepseek/bindings?network_id=${encodeURIComponent(netA)}`);
    expect(bindingsAfter.status).toBe(200);
    expect(bindingsAfter.body.bindings.some((b: any) => b.target_id === NODE_SDK_ID)).toBe(false);
    expect(bindingsAfter.body.bindings.some((b: any) => b.target_id === NODE_LEGACY_ID)).toBe(true);
  });

  test("report_status sanitizes & projects codex_provider_switch_capable and codex_model_source across /api/nodes (full & light=1), /api/nodes/:id/config, and /api/status without ever rejecting malformed heartbeats", async () => {
    seedNode({ nodeId: NODE_SDK_ID, alias: NODE_SDK_ALIAS, runtime: "codex-app-server-sdk" });
    seedNode({ nodeId: NODE_LEGACY_ID, alias: NODE_LEGACY_ALIAS, runtime: "codex-app-server" });

    const leakedTok = ["sk-", "shouldNeverPersist987654"].join("");

    // 1. Capable node reports valid codex_provider_switch_capable + codex_model_source (with extra secret field stripped)
    const repCap = await mcpCall(nodeSdkToken, "report_status", {
      resume_id: `res_${NODE_SDK_ID}`,
      alias: NODE_SDK_ALIAS,
      node_id: NODE_SDK_ID,
      network_id: netA,
      status: "idle",
      agent: "codex-app-server-sdk",
      config_snapshot: {
        flags: {},
        config_update_capable: true,
        codex_models: ["deepseek-chat", "deepseek-reasoner"],
        codex_hot_config_capable: true,
        codex_provider_switch_capable: true,
        codex_model_source: {
          kind: "hub_provider",
          provider_id: "deepseek",
          provider_label: "DeepSeek Global",
          protocol: "openai-chat-completions",
          model: "deepseek-chat",
          revision: 2,
          generation: 6,
          pending: false,
          updated_at: 1797205300000,
          apiKey: leakedTok,
        },
      },
    });
    expect(repCap.body?.ok).toBe(true);

    // 2. Legacy/dirty node sends malformed switch fields -> heartbeat MUST succeed and strip bad fields
    const repDirty = await mcpCall(nodeLegacyToken, "report_status", {
      resume_id: `res_${NODE_LEGACY_ID}`,
      alias: NODE_LEGACY_ALIAS,
      node_id: NODE_LEGACY_ID,
      network_id: netA,
      status: "idle",
      agent: "codex-app-server",
      config_snapshot: {
        flags: {},
        config_update_capable: false,
        codex_provider_switch_capable: "yes",
        codex_model_source: {
          kind: "hub_provider",
          provider_id: leakedTok,
          provider_label: `Bearer ${leakedTok}`,
        },
      },
    });
    expect(repDirty.body?.ok).toBe(true);

    // DB snapshot must never store leakedTok
    const rawSnap = db.get<{ config_snapshot: string }>("SELECT config_snapshot FROM nodes WHERE node_id = ?1", NODE_SDK_ID);
    expect(rawSnap?.config_snapshot).not.toContain(leakedTok);

    // GET /api/nodes (full AND light=1)
    for (const q of [`/api/nodes?network_id=${encodeURIComponent(netA)}`, `/api/nodes?network_id=${encodeURIComponent(netA)}&light=1`]) {
      const nodesRes = await api(ownerAToken, "GET", q);
      expect(nodesRes.status).toBe(200);
      expect(nodesRes.text).not.toContain(leakedTok);
      const nSdk = nodesRes.body.nodes.find((n: any) => n.node_id === NODE_SDK_ID);
      const nLeg = nodesRes.body.nodes.find((n: any) => n.node_id === NODE_LEGACY_ID);
      expect(nSdk.codex_provider_switch_capable).toBe(true);
      expect(nSdk.codex_model_source).toEqual({
        kind: "hub_provider",
        provider_id: "deepseek",
        provider_label: "DeepSeek Global",
        protocol: "openai-chat-completions",
        model: "deepseek-chat",
        revision: 2,
        generation: 6,
        pending: false,
        updated_at: 1797205300000,
      });
      expect(nLeg.codex_provider_switch_capable).toBeNull();
      expect(nLeg.codex_model_source).toBeNull();
    }

    // GET /api/nodes/:id/config
    const cfgSdk = await api(ownerAToken, "GET", `/api/nodes/${encodeURIComponent(NODE_SDK_ID)}/config?network_id=${encodeURIComponent(netA)}`);
    expect(cfgSdk.status).toBe(200);
    expect(cfgSdk.body.codex_provider_switch_capable).toBe(true);
    expect(cfgSdk.body.codex_model_source.provider_id).toBe("deepseek");
    expect(cfgSdk.body.codex_model_source.generation).toBe(6);

    const cfgLeg = await api(ownerAToken, "GET", `/api/nodes/${encodeURIComponent(NODE_LEGACY_ID)}/config?network_id=${encodeURIComponent(netA)}`);
    expect(cfgLeg.status).toBe(200);
    expect("codex_provider_switch_capable" in cfgLeg.body).toBe(false);
    expect("codex_model_source" in cfgLeg.body).toBe(false);

    // GET /api/status
    const statusRes = await api(ownerAToken, "GET", `/api/status?network_id=${encodeURIComponent(netA)}`);
    expect(statusRes.status).toBe(200);
    const sSdk = statusRes.body.sessions.find((s: any) => s.node_id === NODE_SDK_ID);
    const sLeg = statusRes.body.sessions.find((s: any) => s.node_id === NODE_LEGACY_ID);
    expect(sSdk.codex_provider_switch_capable).toBe(true);
    expect(sSdk.codex_model_source.provider_id).toBe("deepseek");
    expect("codex_provider_switch_capable" in sLeg).toBe(false);
    expect("codex_model_source" in sLeg).toBe(false);
  });

  test("new hub_provider_bindings cleanup SQL translates cleanly to PostgreSQL", () => {
    const sql = `DELETE FROM hub_provider_bindings
       WHERE network_id = ?1
         AND target_kind = 'node'
         AND target_node_id = ?2
         AND (provider_id = ?3 OR daemon_provider_id = ?3)`;
    const pg = sqliteToPostgres(sql);
    expect(pg).not.toContain("?1");
    expect(pg).toContain("$1");
    expect(pg).toContain("$3");
  });
});
