// #6198 PR 1a — Tests for Codex official account <-> Hub global Provider (DeepSeek / MiniMax)
// alias compatibility (`codex-app-server-sdk`), `selectedModel` / `lastOfficialModel` / `restoreModel`,
// `auth.json` byte-level preservation, graceful embedded `codex app-server` no-kill hot reload
// (idle `reloaded`, busy `pending_idle` -> turn-end flush, external `restart_required`),
// source-isolated `codex_models`, and `cli.ts` wiring invariants.

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyCodexHubProvider,
  buildCodexModelSourceSnapshot,
  CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
  isCodexRuntime,
  normalizeCodexRuntime,
  readCodexHubProviderState,
  readCodexModelSource,
  removeCodexHubProvider,
  type CodexHubProviderSummary,
} from "./codex-hub-provider";
import {
  createCodexProviderReloader,
  resolveCodexCatalogForSource,
} from "./codex-provider-reload";
import { handleOpenCodeV2ProviderDoorbell } from "./opencode-v2-provider-dispatch";
import type { CodexCatalogSnapshot } from "./codex-catalog";

function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function makeDoorbellFetch(
  requestId: string,
  targetNodeId: string,
  targetAlias: string,
  payload: Record<string, unknown>,
  acks: Array<{ ok: boolean; data?: any; error?: any }>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith(`/api/node/opencode-v2-provider-requests/${requestId}`) && (!init?.method || init.method === "GET")) {
      return new Response(
        JSON.stringify({
          ok: true,
          request_id: requestId,
          target_node_id: targetNodeId,
          target_alias: targetAlias,
          network_id: "net_test",
          payload,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith(`/api/node/opencode-v2-provider-requests/${requestId}/ack`) && init?.method === "POST") {
      acks.push(JSON.parse(String(init.body || "{}")));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: false, error: "unexpected_url" }), { status: 404 });
  }) as typeof fetch;
}

describe("#6198 codex-hub-provider: codex-app-server-sdk alias, selectedModel, lastOfficialModel & auth.json preservation", () => {
  test("recognizes codex-app-server-sdk alias alongside codex-app-server", () => {
    expect(normalizeCodexRuntime("codex-app-server-sdk")).toBe("codex-app-server");
    expect(normalizeCodexRuntime("CODEX-APP-SERVER-SDK")).toBe("codex-app-server");
    expect(isCodexRuntime("codex-app-server-sdk")).toBe(true);
  });

  test("official (gpt-5.4) -> DeepSeek (chat, selectedModel) -> MiniMax (chat, selectedModel) -> official restores lastOfficialModel and keeps auth.json byte-identical", () => {
    const nodeDir = mkdtempSync(join(tmpdir(), "anet-6198-loop-"));
    const fakeGlobalCodex = mkdtempSync(join(tmpdir(), "anet-6198-global-"));
    const deepseekKey = "sk-deepseek-test-secret-000111222";
    const minimaxKey = "sk-minimax-test-secret-333444555";
    const liveEnv: NodeJS.ProcessEnv = {};

    try {
      const codexHome = join(nodeDir, "codex-home");
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      const authJsonPath = join(codexHome, "auth.json");
      const originalAuthBytes = JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: "tok-official-keep", refresh_token: "rt-official-keep" },
      });
      writePrivate(authJsonPath, originalAuthBytes);
      writePrivate(
        join(nodeDir, "config.json"),
        `${JSON.stringify({ runtime: "codex-app-server-sdk", model: "gpt-5.4", codexHome }, null, 2)}\n`,
      );
      writePrivate(
        join(codexHome, "config.toml"),
        'model = "gpt-5.4"\n\n[mcp_servers.commhub]\nurl = "https://hub.example/mcp"\n',
      );

      // 0. Initial official account source
      const src0 = readCodexModelSource(nodeDir, { runtimeEnv: liveEnv });
      expect(src0).toEqual({
        kind: "official_account",
        provider_id: null,
        provider_label: null,
        protocol: null,
        model: "gpt-5.4",
        revision: null,
        generation: null,
        pending: false,
        updated_at: null,
      });

      // Invalid selectedModel rejected before touching disk
      expect(() =>
        applyCodexHubProvider(
          nodeDir,
          {
            id: "deepseek",
            label: "DeepSeek",
            protocol: "openai-chat-completions",
            baseUrl: "https://api.deepseek.com/v1",
            models: ["deepseek-chat", "deepseek-reasoner"],
          },
          {
            selectedModel: "not-in-list",
            apiKey: deepseekKey,
            userGlobalCodexDir: fakeGlobalCodex,
          },
        ),
      ).toThrow(/must be listed in hub provider models/);

      // 1. Official -> DeepSeek (openai-chat-completions -> wire_api="chat", selectedModel="deepseek-reasoner")
      const r1 = applyCodexHubProvider(
        nodeDir,
        {
          id: "deepseek",
          label: "DeepSeek",
          protocol: "openai-chat-completions",
          baseUrl: "https://api.deepseek.com/v1",
          models: ["deepseek-chat", "deepseek-reasoner"],
          revision: 3,
        },
        {
          selectedModel: "deepseek-reasoner",
          apiKey: deepseekKey,
          liveEnv,
          runtimeEnv: liveEnv,
          userGlobalCodexDir: fakeGlobalCodex,
        },
      );
      expect(r1.provider.defaultModel).toBe("deepseek-reasoner");
      expect(r1.provider.wireApi).toBe("chat");
      expect(r1.provider.lastOfficialModel).toBe("gpt-5.4");
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(deepseekKey);
      const toml1 = readFileSync(join(codexHome, "config.toml"), "utf8");
      expect(toml1).toContain('model = "deepseek-reasoner"');
      expect(toml1).toContain('wire_api = "chat"');
      expect(toml1).toContain("[model_providers.hub_deepseek]");
      expect(toml1).toContain("[mcp_servers.commhub]");
      expect(toml1).not.toContain(deepseekKey);
      expect(readCodexModelSource(nodeDir, { runtimeEnv: liveEnv })).toMatchObject({
        kind: "hub_provider",
        provider_id: "deepseek",
        provider_label: "DeepSeek",
        protocol: "openai-chat-completions",
        model: "deepseek-reasoner",
        revision: 3,
      });

      // 2. DeepSeek -> MiniMax (openai-chat-completions -> wire_api="chat", selectedModel="MiniMax-M2")
      //    MUST preserve original `lastOfficialModel = "gpt-5.4"` across Hub->Hub switch!
      const r2 = applyCodexHubProvider(
        nodeDir,
        {
          id: "minimax",
          label: "MiniMax",
          protocol: "openai-chat-completions",
          baseUrl: "https://api.minimax.chat/v1",
          models: ["MiniMax-M1", "MiniMax-M2"],
          revision: 5,
        },
        {
          selectedModel: "MiniMax-M2",
          apiKey: minimaxKey,
          liveEnv,
          runtimeEnv: liveEnv,
          userGlobalCodexDir: fakeGlobalCodex,
        },
      );
      expect(r2.provider.defaultModel).toBe("MiniMax-M2");
      expect(r2.provider.lastOfficialModel).toBe("gpt-5.4");
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(minimaxKey);
      const toml2 = readFileSync(join(codexHome, "config.toml"), "utf8");
      expect(toml2).not.toContain("[model_providers.hub_deepseek]");
      expect(toml2).toContain("[model_providers.hub_minimax]");
      expect(toml2).toContain('model = "MiniMax-M2"');
      expect(toml2).toContain('wire_api = "chat"');
      expect(toml2).not.toContain(minimaxKey);

      // 3. MiniMax -> Official account: auto-restores `lastOfficialModel = "gpt-5.4"` & auth.json is byte-identical!
      const r3 = removeCodexHubProvider(nodeDir, {
        expectedProviderId: "minimax",
        removeOrphanedSecretEnv: true,
        liveEnv,
        userGlobalCodexDir: fakeGlobalCodex,
      });
      expect(r3.restoredDefaultOpenAiLogin).toBe(true);
      expect(r3.restoredModel).toBe("gpt-5.4");
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBeUndefined();
      expect(readCodexHubProviderState(nodeDir)).toBeNull();
      expect(readFileSync(authJsonPath, "utf8")).toBe(originalAuthBytes);
      const toml3 = readFileSync(join(codexHome, "config.toml"), "utf8");
      expect(toml3).toContain('model = "gpt-5.4"');
      expect(toml3).not.toContain("model_provider =");
      expect(toml3).not.toContain("[model_providers.hub_minimax]");
      expect(toml3).toContain("[mcp_servers.commhub]");
      expect(readCodexModelSource(nodeDir)).toMatchObject({
        kind: "official_account",
        provider_id: null,
        model: "gpt-5.4",
      });

      // 4. Switch to openai-responses, then remove with explicit `restoreModel` override
      applyCodexHubProvider(
        nodeDir,
        {
          id: "corp-resp",
          label: "Corp Responses",
          protocol: "openai-responses",
          baseUrl: "https://gateway.corp.example/v1",
          models: ["gpt-5.4-corp"],
        },
        {
          apiKey: deepseekKey,
          liveEnv,
          runtimeEnv: liveEnv,
          userGlobalCodexDir: fakeGlobalCodex,
        },
      );
      expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toContain('wire_api = "responses"');
      const r4 = removeCodexHubProvider(nodeDir, {
        restoreModel: "gpt-5.3-codex",
        removeOrphanedSecretEnv: true,
        liveEnv,
        userGlobalCodexDir: fakeGlobalCodex,
      });
      expect(r4.restoredModel).toBe("gpt-5.3-codex");
      expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toContain('model = "gpt-5.3-codex"');
      expect(readFileSync(authJsonPath, "utf8")).toBe(originalAuthBytes);
    } finally {
      rmSync(nodeDir, { recursive: true, force: true });
      rmSync(fakeGlobalCodex, { recursive: true, force: true });
    }
  });
});

describe("#6198 codex-provider-reload: idle reload, busy pending_idle flush, catalog isolation & doorbell E2E", () => {
  test("source-isolated catalog exposes ONLY hub provider models (no official OpenAI leakage) and restores official catalog on return", () => {
    const officialCatalog: CodexCatalogSnapshot = {
      models: ["gpt-5.4", "gpt-5.3-codex"],
      efforts: ["gpt-5.4=low,medium,high"],
    };
    const deepseekProvider: CodexHubProviderSummary = {
      id: "deepseek",
      label: "DeepSeek",
      protocol: "openai-chat-completions",
      wireApi: "chat",
      codexProviderId: "hub_deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      models: ["deepseek-chat", "deepseek-reasoner"],
      defaultModel: "deepseek-reasoner",
      secretKeyRef: "HUB_CODEX_DEEPSEEK_API_KEY",
      envKey: CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
      credentialPresent: true,
      credentialSource: "secrets_env",
    };

    const hubCat = resolveCodexCatalogForSource({ hubProvider: deepseekProvider, officialCatalog });
    expect(hubCat).toEqual({
      models: ["deepseek-chat", "deepseek-reasoner"],
      efforts: [],
    });
    expect(hubCat?.models).not.toContain("gpt-5.4");

    const officialCat = resolveCodexCatalogForSource({ hubProvider: null, officialCatalog });
    expect(officialCat).toEqual(officialCatalog);
  });

  test("doorbell idle reload -> busy pending_idle -> turn-end flush -> external restart_required (zero node kill, zero secret leak)", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-6198-doorbell-"));
    const codexHome = join(workDir, "codex-home");
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    const authOriginal = JSON.stringify({ tokens: { access_token: "official-tok" } });
    writePrivate(join(codexHome, "auth.json"), authOriginal);
    writePrivate(
      join(workDir, "config.json"),
      `${JSON.stringify({ runtime: "codex-app-server-sdk", model: "gpt-5.4", codexHome }, null, 2)}\n`,
    );

    const dsKey = "sk-deepseek-doorbell-secret-999888";
    const mmKey = "sk-minimax-doorbell-secret-777666";
    const liveEnv: NodeJS.ProcessEnv = {};

    let busy = false;
    let controllable = true;
    let closeCount = 0;
    let reopenCount = 0;
    let clearCatalogCount = 0;
    let controlledExitTriggered = false;
    let clock = 1_700_000_000_000;
    let currentHub: CodexHubProviderSummary | null = null;
    let currentModel: string | null = "gpt-5.4";
    const pushedSources: Array<ReturnType<typeof buildCodexModelSourceSnapshot>> = [];

    const reloader = createCodexProviderReloader({
      canHotReload: () => controllable,
      isBusy: () => busy,
      getHubProvider: () => currentHub,
      getEffectiveModel: () => currentModel,
      clearCatalogCache: () => { clearCatalogCount += 1; },
      closeEmbeddedAppServer: async () => { closeCount += 1; },
      reopenEmbeddedAppServer: async () => { reopenCount += 1; },
      pushStatus: async () => { pushedSources.push(reloader.activeSource()); },
      now: () => (clock += 1000),
    });

    const runDoorbell = async (requestId: string, payload: Record<string, unknown>) => {
      const acks: Array<{ ok: boolean; data?: any; error?: any }> = [];
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: requestId },
        {
          hubUrl: "https://hub.example",
          authToken: "ntok_node_token_secret",
          selfNodeId: "n_codex_bull",
          selfAlias: "codex-bull",
          selfRuntime: "codex-app-server-sdk",
          isHostSupervisor: false,
          nodeWorkDir: workDir,
          cwd: workDir,
          liveEnv,
          log: () => {},
          warn: () => {},
          fetchImpl: makeDoorbellFetch(requestId, "n_codex_bull", "codex-bull", payload, acks),
          onCodexHubProviderReload: async (nextState, meta) => {
            currentHub = nextState;
            const cfg = JSON.parse(readFileSync(join(workDir, "config.json"), "utf8"));
            currentModel = typeof cfg.model === "string" ? cfg.model : null;
            return await reloader.handleMutation({
              reason: `codex hub provider ${meta.op}`,
              restoredDefaultOpenAiLogin: meta.restoredDefaultOpenAiLogin,
            });
          },
          onCodexHubProviderChanged: () => {
            controlledExitTriggered = true;
          },
        },
      );
      expect(acks).toHaveLength(1);
      return acks[0]!;
    };

    try {
      // 1. IDLE: switch Official -> DeepSeek with selectedModel="deepseek-reasoner"
      const ack1 = await runDoorbell("req_ds_idle", {
        op: "apply_hub_provider",
        hubProviderId: "deepseek",
        selectedModel: "deepseek-reasoner",
        hubProvider: {
          id: "deepseek",
          label: "DeepSeek",
          protocol: "openai-chat-completions",
          baseUrl: "https://api.deepseek.com/v1",
          models: ["deepseek-chat", "deepseek-reasoner"],
          revision: 1,
        },
        apiKey: dsKey,
      });
      expect(ack1.ok).toBe(true);
      expect(ack1.data.reloadState).toBe("reloaded");
      expect(ack1.data.generation).toBe(1);
      expect(ack1.data.runtimeApply).toEqual({
        strategy: "in_process_reload",
        requiresRestart: false,
        reason: "codex_app_server_reloaded",
      });
      expect(ack1.data.activeSource).toMatchObject({
        kind: "hub_provider",
        provider_id: "deepseek",
        provider_label: "DeepSeek",
        protocol: "openai-chat-completions",
        model: "deepseek-reasoner",
        generation: 1,
        pending: false,
      });
      expect(JSON.stringify(ack1)).not.toContain(dsKey);
      expect(closeCount).toBe(1);
      expect(reopenCount).toBe(1);
      expect(clearCatalogCount).toBe(1);
      expect(controlledExitTriggered).toBe(false);

      // 2. BUSY: switch DeepSeek -> MiniMax mid-turn -> queued `pending_idle`, generation unchanged until idle
      busy = true;
      const ack2 = await runDoorbell("req_mm_busy", {
        op: "apply_hub_provider",
        hubProviderId: "minimax",
        selectedModel: "MiniMax-M2",
        hubProvider: {
          id: "minimax",
          label: "MiniMax",
          protocol: "openai-chat-completions",
          baseUrl: "https://api.minimax.chat/v1",
          models: ["MiniMax-M1", "MiniMax-M2"],
          revision: 2,
        },
        apiKey: mmKey,
      });
      expect(ack2.ok).toBe(true);
      expect(ack2.data.reloadState).toBe("pending_idle");
      expect(ack2.data.generation).toBe(1);
      expect(ack2.data.activeSource).toMatchObject({
        kind: "hub_provider",
        provider_id: "minimax",
        model: "MiniMax-M2",
        generation: 1,
        pending: true,
      });
      expect(reloader.hasPending()).toBe(true);
      expect(closeCount).toBe(1);
      expect(JSON.stringify(ack2)).not.toContain(mmKey);

      // Turn finishes -> flushPendingOnIdle runs ONE coalesced reload, bumps generation -> 2, clears pending
      busy = false;
      const flushed = await reloader.flushPendingOnIdle();
      expect(flushed).toBe(true);
      expect(closeCount).toBe(2);
      expect(reopenCount).toBe(2);
      expect(reloader.generation()).toBe(2);
      expect(reloader.pending()).toBe(false);
      expect(reloader.activeSource()).toMatchObject({
        kind: "hub_provider",
        provider_id: "minimax",
        model: "MiniMax-M2",
        generation: 2,
        pending: false,
      });

      // 3. IDLE: switch MiniMax -> Official account -> restores gpt-5.4, generation -> 3, auth.json untouched
      const ack3 = await runDoorbell("req_back_official", {
        op: "delete_custom_provider",
        providerID: "minimax",
      });
      expect(ack3.ok).toBe(true);
      expect(ack3.data.reloadState).toBe("reloaded");
      expect(ack3.data.generation).toBe(3);
      expect(ack3.data.restoredDefaultOpenAiLogin).toBe(true);
      expect(ack3.data.restoredModel).toBe("gpt-5.4");
      expect(ack3.data.activeSource).toMatchObject({
        kind: "official_account",
        provider_id: null,
        model: "gpt-5.4",
        generation: 3,
        pending: false,
      });
      expect(readFileSync(join(codexHome, "auth.json"), "utf8")).toBe(authOriginal);
      expect(controlledExitTriggered).toBe(false);

      // 4. External uncontrollable `--codex-url` -> honestly reports `restart_required`
      controllable = false;
      const ack4 = await runDoorbell("req_ext_url", {
        op: "apply_hub_provider",
        hubProviderId: "deepseek",
        hubProvider: {
          id: "deepseek",
          label: "DeepSeek",
          protocol: "openai-chat-completions",
          baseUrl: "https://api.deepseek.com/v1",
          models: ["deepseek-chat"],
        },
        apiKey: dsKey,
      });
      expect(ack4.ok).toBe(true);
      expect(ack4.data.reloadState).toBe("restart_required");
      expect(ack4.data.generation).toBe(3);
      expect(controlledExitTriggered).toBe(true);
      expect(pushedSources.length).toBeGreaterThanOrEqual(4);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("failed embedded respawn does NOT falsely increment generation and degrades honestly to restart_required", async () => {
    const reloader = createCodexProviderReloader({
      canHotReload: () => true,
      isBusy: () => false,
      getHubProvider: () => null,
      getEffectiveModel: () => "gpt-5.4",
      closeEmbeddedAppServer: async () => {},
      reopenEmbeddedAppServer: async () => {
        throw new Error("codex app-server failed to start");
      },
      pushStatus: async () => {},
    });
    const out = await reloader.handleMutation({ reason: "test-fail" });
    expect(out.reloadState).toBe("restart_required");
    expect(out.generation).toBe(0);
    expect(reloader.generation()).toBe(0);
    expect(reloader.pending()).toBe(false);
  });

  test("cli.ts #6198 wiring invariants: controllable switch capability, codex_model_source, isolated catalog, and idle flush", () => {
    const cli = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    expect(cli).toContain("function isCodexEmbeddedControllableAppServer(): boolean");
    expect(cli).toContain("out.codex_provider_switch_capable = true;");
    expect(cli).toContain("out.codex_model_source = currentCodexModelSource();");
    expect(cli).toContain("resolveCodexCatalogForSource({");
    expect(cli).toContain("codexProviderReloader = createCodexProviderReloader({");
    expect(cli).toContain("onCodexHubProviderReload: async (nextState, meta) => {");
    expect(cli).toContain("if (codexProviderReloader?.hasPending()) {");
    expect(cli).toContain("await codexProviderReloader.flushPendingOnIdle().catch(() => false);");
    // Zero TDZ: codexProviderReloader declared before codexCatalogSnapshotFields
    expect(cli.indexOf("let codexProviderReloader:")).toBeLessThan(cli.indexOf("function codexCatalogSnapshotFields()"));
  });
});
