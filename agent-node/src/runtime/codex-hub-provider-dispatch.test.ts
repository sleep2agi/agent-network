import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNodeCodexHome } from "../codex-home-enforce";
import {
  projectOpenCodeV2CustomProviderApplyHint,
  projectOpenCodeV2CustomProviderSummary,
} from "../shared/opencode-v2-provider-contract";
import {
  CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
  readCodexHubProviderState,
  type CodexHubProviderSummary,
} from "./codex-hub-provider";
import { computeBootShadowedKeys, createHotSecretController } from "./hot-secrets";
import { operateNodeSecrets } from "./node-secrets";
import { handleOpenCodeV2ProviderDoorbell } from "./opencode-v2-provider-dispatch";

describe("handleOpenCodeV2ProviderDoorbell — Codex Hub Provider (#6162 PR B2)", () => {
  test("codex-app-server self-node apply (direct apiKey), ACK-before-callback ordering, list, rotate, and remove restore OpenAI login", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-codex-dispatch-self-"));
    chmodSync(workDir, 0o700);
    const codexHomeDir = join(workDir, "codex-home");
    mkdirSync(codexHomeDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(codexHomeDir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }), { mode: 0o600 });
    writeFileSync(
      join(workDir, "config.json"),
      JSON.stringify(
        {
          alias: "codex-self",
          node_id: "node_codex_self",
          runtime: "codex-app-server",
          model: "gpt-5.4",
          env: { KEEP_ME: "still-here" },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const keyV1 = "sk-codex-test-v1-aabbccddeeff1122";
    const keyV2 = "sk-codex-test-v2-9988776655443322";
    const liveEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const acks: any[] = [];
    const events: string[] = [];
    const logs: string[] = [];
    const warns: string[] = [];
    const changedCallbacks: Array<{
      state: CodexHubProviderSummary | null;
      op: string;
      requestId: string;
      runtime: string;
      requiresRestart: boolean;
      codexHome?: string;
    }> = [];

    const makeFetch = (reqId: string, payload: any) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}`) && (!init?.method || init.method === "GET")) {
          return Response.json({
            ok: true,
            request_id: reqId,
            network_id: "net_1",
            target_node_id: "node_codex_self",
            target_alias: "codex-self",
            op: payload.op,
            payload,
          });
        }
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}/ack`) && init?.method === "POST") {
          events.push(`ack:${reqId}`);
          acks.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true, request_id: reqId, status: "succeeded" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

    const baseDeps = {
      hubUrl: "http://127.0.0.1:9999",
      authToken: "ntok_codex_self",
      selfNodeId: "node_codex_self",
      selfAlias: "codex-self",
      selfRuntime: "codex-app-server",
      isHostSupervisor: false,
      nodeWorkDir: workDir,
      cwd: workDir,
      liveEnv,
      log: (m: string) => logs.push(m),
      warn: (m: string) => warns.push(m),
      onCodexHubProviderChanged: (
        st: CodexHubProviderSummary | null,
        meta: {
          op: "apply_hub_provider" | "delete_custom_provider";
          requestId: string;
          runtime: string;
          apply: { requiresRestart: boolean };
          codexHome?: string;
        },
      ) => {
        events.push(`changed:${meta.requestId}`);
        changedCallbacks.push({
          state: st,
          op: meta.op,
          requestId: meta.requestId,
          runtime: meta.runtime,
          requiresRestart: meta.apply.requiresRestart,
          codexHome: meta.codexHome,
        });
      },
    };

    try {
      // 1. Initial apply_hub_provider (openai-responses)
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_apply_1" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_codex_apply_1", {
            op: "apply_hub_provider",
            hubProviderId: "corp-openai",
            hubProvider: {
              id: "corp-openai",
              label: "Corp OpenAI",
              protocol: "openai-responses",
              baseUrl: "https://gateway.corp.example/v1",
              models: ["gpt-5.4", "gpt-5.4-mini"],
              revision: 1,
            },
            apiKey: keyV1,
          }),
        },
      );

      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(true);
      expect(acks[0].data.hubProviderId).toBe("corp-openai");
      expect(acks[0].data.created).toBe(true);
      expect(acks[0].data.runtime).toBe("codex-app-server");
      expect(acks[0].data.runtimeApply).toEqual({
        strategy: "controlled_restart",
        requiresRestart: true,
        reason: "codex_config_toml_loaded_at_start",
      });
      // Must pass Hub's strict whitelist projection cleanly
      expect(projectOpenCodeV2CustomProviderSummary(acks[0].data.provider)).not.toBeNull();
      expect(projectOpenCodeV2CustomProviderApplyHint(acks[0].data.apply)).not.toBeNull();
      expect(JSON.stringify(acks[0])).not.toContain(keyV1);
      // ACK MUST complete before onCodexHubProviderChanged runs (controlled exit(75) safety)
      expect(events).toEqual(["ack:ocp_codex_apply_1", "changed:ocp_codex_apply_1"]);
      expect(changedCallbacks).toHaveLength(1);
      expect(changedCallbacks[0]).toMatchObject({
        op: "apply_hub_provider",
        requestId: "ocp_codex_apply_1",
        runtime: "codex-app-server",
        requiresRestart: true,
        codexHome: codexHomeDir,
      });
      expect(changedCallbacks[0].state?.id).toBe("corp-openai");

      // Verify 0600 disk writes, isolated CODEX_HOME, and zero plaintext in config.json / config.toml
      const cfgRaw = readFileSync(join(workDir, "config.json"), "utf8");
      const tomlRaw = readFileSync(join(codexHomeDir, "config.toml"), "utf8");
      expect(cfgRaw).not.toContain(keyV1);
      expect(tomlRaw).not.toContain(keyV1);
      expect(statSync(join(workDir, "config.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(workDir, "secrets.env")).mode & 0o777).toBe(0o600);
      expect(statSync(join(codexHomeDir, "config.toml")).mode & 0o777).toBe(0o600);

      const cfg = JSON.parse(cfgRaw);
      expect(cfg.model).toBe("gpt-5.4");
      expect(cfg.codexHome).toBe(codexHomeDir);
      expect(cfg.codexModelProvider).toBe("hub_corp-openai");
      expect(cfg.env.KEEP_ME).toBe("still-here");
      expect(cfg.env[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toEqual({
        _envRef: "HUB_CODEX_CORP_OPENAI_API_KEY",
      });
      expect(resolveNodeCodexHome({ nodeDir: workDir, config: cfg })).toEqual({
        codexHome: codexHomeDir,
        source: "config.codexHome",
      });
      expect(liveEnv.CODEX_HOME).toBe(codexHomeDir);
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(keyV1);

      // 2. list_custom_providers -> readCodexHubProviderState (redacted)
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_list_1" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_codex_list_1", { op: "list_custom_providers" }),
        },
      );
      expect(acks).toHaveLength(2);
      expect(acks[1].ok).toBe(true);
      expect(acks[1].data.runtime).toBe("codex-app-server");
      expect(acks[1].data.providers).toHaveLength(1);
      expect(acks[1].data.providers[0].id).toBe("corp-openai");
      expect(acks[1].data.providers[0].credentialPresent).toBe(true);
      expect(projectOpenCodeV2CustomProviderSummary(acks[1].data.providers[0])).not.toBeNull();
      expect(JSON.stringify(acks[1])).not.toContain(keyV1);

      // 3. Key rotation + protocol switch to openai-chat-completions
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_rotate_1" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_codex_rotate_1", {
            op: "apply_hub_provider",
            hubProviderId: "corp-openai",
            hubProvider: {
              id: "corp-openai",
              label: "Corp OpenAI Chat",
              protocol: "openai-chat-completions",
              baseUrl: "https://gateway.corp.example/v1",
              models: ["gpt-5.4-mini", "gpt-5.4"],
              revision: 2,
            },
            apiKey: keyV2,
          }),
        },
      );
      expect(acks).toHaveLength(3);
      expect(acks[2].ok).toBe(true);
      expect(acks[2].data.created).toBe(false);
      expect(acks[2].data.rotated).toBe(true);
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(keyV2);
      expect(readFileSync(join(codexHomeDir, "config.toml"), "utf8")).toContain('wire_api = "chat"');
      expect(JSON.stringify(acks[2])).not.toContain(keyV1);
      expect(JSON.stringify(acks[2])).not.toContain(keyV2);

      // 4. delete_custom_provider mismatch -> not_found (preserves state)
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_del_miss" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_codex_del_miss", {
            op: "delete_custom_provider",
            providerID: "other-provider",
          }),
        },
      );
      expect(acks).toHaveLength(4);
      expect(acks[3]).toMatchObject({ ok: false, error: { code: "not_found" } });
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(keyV2);

      // 5. delete_custom_provider match -> restores default OpenAI login & preserves auth.json
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_del_ok" },
        {
          ...baseDeps,
          fetchImpl: makeFetch("ocp_codex_del_ok", {
            op: "delete_custom_provider",
            providerID: "corp-openai",
          }),
        },
      );
      expect(acks).toHaveLength(5);
      expect(acks[4].ok).toBe(true);
      expect(acks[4].data.deleted).toBe(true);
      expect(acks[4].data.restoredDefaultOpenAiLogin).toBe(true);
      expect(acks[4].data.removedEnvNames).toEqual(["HUB_CODEX_CORP_OPENAI_API_KEY"]);
      expect(projectOpenCodeV2CustomProviderApplyHint(acks[4].data.apply)).not.toBeNull();
      expect(acks[4].data.runtimeApply).toEqual({
        strategy: "controlled_restart",
        requiresRestart: true,
        reason: "codex_config_toml_loaded_at_start",
      });
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBeUndefined();
      expect(readCodexHubProviderState(workDir, { runtimeEnv: liveEnv })).toBeNull();
      expect(existsSync(join(codexHomeDir, "auth.json"))).toBe(true);
      expect(events.slice(-2)).toEqual(["ack:ocp_codex_del_ok", "changed:ocp_codex_del_ok"]);
      expect(changedCallbacks[changedCallbacks.length - 1]).toMatchObject({
        state: null,
        op: "delete_custom_provider",
        requestId: "ocp_codex_del_ok",
        requiresRestart: true,
      });
      expect(logs.join("\n")).not.toContain(keyV1);
      expect(logs.join("\n")).not.toContain(keyV2);
      expect(warns.join("\n")).not.toContain(keyV1);
      expect(warns.join("\n")).not.toContain(keyV2);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("codex-sdk self-node Vault secretKeyRef apply + hotSecretsController rotation & revocation (zero secrets.env plaintext)", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-codex-vault-"));
    chmodSync(workDir, 0o700);
    const nodeId = "node_codex_sdk_vault";
    const networkId = "net_vault_codex";
    writeFileSync(
      join(workDir, "config.json"),
      JSON.stringify({
        alias: "codex-sdk-vault",
        node_id: nodeId,
        network_id: networkId,
        runtime: "codex-sdk",
      }),
      { mode: 0o600 },
    );

    const vaultV1 = "sk-codex-vault-v1-1122334455";
    const vaultV2 = "sk-codex-vault-v2-6677889900";
    operateNodeSecrets(workDir, {
      request_id: `nsk_${randomUUID()}`,
      network_id: networkId,
      daemon_node_id: null,
      node_id: nodeId,
      action: "put",
      key: "CORP_OPENAI_KEY",
      value: vaultV1,
      revision: 0,
    });

    const liveEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const bootOuter = new Set(Object.keys(liveEnv));
    const bootShadowed = computeBootShadowedKeys({ initialEnvKeys: bootOuter, configEnv: null });
    const hotCtrl = createHotSecretController({
      nodeDir: workDir,
      env: liveEnv,
      shadowedKeys: bootShadowed,
      outerEnvKeys: bootOuter,
      configEnv: null,
      initialManagedKeys: ["CORP_OPENAI_KEY"],
      hotCapable: true,
      isBusy: () => false,
    });

    const acks: any[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_codex_vault_1") && (!init?.method || init.method === "GET")) {
        return Response.json({
          ok: true,
          request_id: "ocp_codex_vault_1",
          network_id: networkId,
          target_node_id: nodeId,
          target_alias: "codex-sdk-vault",
          op: "apply_hub_provider",
          payload: {
            op: "apply_hub_provider",
            hubProviderId: "openai-vault",
            hubProvider: {
              id: "openai-vault",
              label: "OpenAI Vault",
              protocol: "openai-responses",
              baseUrl: "https://api.corp.example/v1",
              models: ["gpt-5.4"],
              secretKeyRef: "CORP_OPENAI_KEY",
              revision: 4,
            },
            apiKey: "",
          },
        });
      }
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_codex_vault_1/ack") && init?.method === "POST") {
        acks.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, request_id: "ocp_codex_vault_1", status: "succeeded" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_vault_1" },
        {
          hubUrl: "http://127.0.0.1:9999",
          authToken: "ntok_codex_vault",
          selfNodeId: nodeId,
          selfAlias: "codex-sdk-vault",
          selfRuntime: "codex-sdk",
          isHostSupervisor: false,
          nodeWorkDir: workDir,
          cwd: workDir,
          liveEnv,
          log: () => {},
          warn: () => {},
          fetchImpl: mockFetch,
          onCodexHubProviderChanged: () => {
            const reloaded = JSON.parse(readFileSync(join(workDir, "config.json"), "utf8"));
            hotCtrl.refreshConfigEnv(reloaded.env ?? null);
          },
        },
      );

      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(true);
      expect(acks[0].data.runtime).toBe("codex-sdk");
      expect(existsSync(join(workDir, "secrets.env"))).toBe(false);
      expect(liveEnv.CODEX_HOME).toBe(join(workDir, "codex-home"));
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(vaultV1);
      expect(readCodexHubProviderState(workDir, { runtimeEnv: liveEnv })).toMatchObject({
        id: "openai-vault",
        secretKeyRef: "CORP_OPENAI_KEY",
        credentialPresent: true,
        credentialSource: "vault_grant",
      });

      // Vault rotates CORP_OPENAI_KEY -> hotSecretsController updates HUB_CODEX_PROVIDER_API_KEY
      operateNodeSecrets(workDir, {
        request_id: `nsk_${randomUUID()}`,
        network_id: networkId,
        daemon_node_id: null,
        node_id: nodeId,
        action: "put",
        key: "CORP_OPENAI_KEY",
        value: vaultV2,
        revision: 1,
      });
      expect(await hotCtrl.applyAfterPersist({ action: "put", key: "CORP_OPENAI_KEY" })).toBe("hot_applied");
      expect(liveEnv.CORP_OPENAI_KEY).toBe(vaultV2);
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(vaultV2);

      // Vault revokes CORP_OPENAI_KEY -> HUB_CODEX_PROVIDER_API_KEY removed & state reports missing
      operateNodeSecrets(workDir, {
        request_id: `nsk_${randomUUID()}`,
        network_id: networkId,
        daemon_node_id: null,
        node_id: nodeId,
        action: "delete",
        key: "CORP_OPENAI_KEY",
        revision: 2,
      });
      expect(await hotCtrl.applyAfterPersist({ action: "delete", key: "CORP_OPENAI_KEY" })).toBe("hot_applied");
      expect(liveEnv.CORP_OPENAI_KEY).toBeUndefined();
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBeUndefined();
      expect(readCodexHubProviderState(workDir, { runtimeEnv: liveEnv })).toMatchObject({
        id: "openai-vault",
        credentialPresent: false,
        credentialSource: "missing",
      });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("doorbell rollback preserves secrets.env, config.toml, config.json, and liveEnv on write failure without leaking secrets", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-codex-rollback-"));
    chmodSync(workDir, 0o700);
    const codexHomeDir = join(workDir, "codex-home");
    mkdirSync(codexHomeDir, { recursive: true, mode: 0o700 });
    const prevKey = "sk-codex-old-stable-123456";
    const nextKey = "sk-codex-new-failing-987654";
    const initialConfig = JSON.stringify(
      {
        alias: "codex-rb",
        node_id: "node_codex_rb",
        runtime: "codex-app-server",
        model: "gpt-5.4",
      },
      null,
      2,
    );
    const initialSecrets = `HUB_CODEX_CORP_API_KEY=${prevKey}\n`;
    const initialToml = 'model = "gpt-5.4"\n';
    writeFileSync(join(workDir, "config.json"), initialConfig, { mode: 0o600 });
    writeFileSync(join(workDir, "secrets.env"), initialSecrets, { mode: 0o600 });
    writeFileSync(join(codexHomeDir, "config.toml"), initialToml, { mode: 0o600 });

    const liveEnv: NodeJS.ProcessEnv = { [CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]: prevKey };
    const acks: any[] = [];
    let changedCalls = 0;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_codex_rb_1") && (!init?.method || init.method === "GET")) {
        return Response.json({
          ok: true,
          request_id: "ocp_codex_rb_1",
          network_id: "net_1",
          target_node_id: "node_codex_rb",
          target_alias: "codex-rb",
          op: "apply_hub_provider",
          payload: {
            op: "apply_hub_provider",
            hubProviderId: "corp",
            hubProvider: {
              id: "corp",
              label: "Corp",
              protocol: "openai-responses",
              baseUrl: "https://gateway.corp.example/v1",
              models: ["gpt-5.4"],
            },
            apiKey: nextKey,
          },
        });
      }
      if (url.endsWith("/api/node/opencode-v2-provider-requests/ocp_codex_rb_1/ack") && init?.method === "POST") {
        acks.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, request_id: "ocp_codex_rb_1", status: "failed" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_rb_1" },
        {
          hubUrl: "http://127.0.0.1:9999",
          authToken: "ntok_rb",
          selfNodeId: "node_codex_rb",
          selfAlias: "codex-rb",
          selfRuntime: "codex-app-server",
          isHostSupervisor: false,
          nodeWorkDir: workDir,
          cwd: workDir,
          liveEnv,
          log: () => {},
          warn: () => {},
          fetchImpl: mockFetch,
          onCodexHubProviderChanged: () => {
            changedCalls++;
          },
          writeFileAtomic: (_dir, filePath, content, label) => {
            if (label === "config.json") {
              throw new Error(`disk full while committing ${nextKey}`);
            }
            writeFileSync(filePath, content, { mode: 0o600 });
          },
        },
      );

      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({ ok: false, error: { code: "unavailable" } });
      expect(JSON.stringify(acks[0])).not.toContain(nextKey);
      expect(JSON.stringify(acks[0])).not.toContain(prevKey);
      expect(readFileSync(join(workDir, "secrets.env"), "utf8")).toBe(initialSecrets);
      expect(readFileSync(join(codexHomeDir, "config.toml"), "utf8")).toBe(initialToml);
      expect(readFileSync(join(workDir, "config.json"), "utf8")).toBe(initialConfig);
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(prevKey);
      expect(changedCalls).toBe(0);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("host_supervisor daemon applies Hub Provider to managed codex-tui child without mutating daemon env and rejects unsupported protocol/op", async () => {
    const daemonRoot = mkdtempSync(join(tmpdir(), "anet-codex-daemon-"));
    const childAlias = "codex-child";
    const childNodeId = "node_codex_child_1";
    const childNodeDir = join(daemonRoot, ".anet", "nodes", childAlias);
    mkdirSync(childNodeDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(childNodeDir, "config.json"),
      JSON.stringify({ node_id: childNodeId, runtime: "codex-tui" }),
      { mode: 0o600 },
    );

    const daemonEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const acks: any[] = [];
    const childSecret = "sk-codex-child-daemon-secret-778899";
    let daemonChangedCalls = 0;

    const makeFetch = (reqId: string, payload: any) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}`) && (!init?.method || init.method === "GET")) {
          return Response.json({
            ok: true,
            request_id: reqId,
            network_id: "net_1",
            target_node_id: childNodeId,
            target_alias: childAlias,
            op: payload.op,
            payload,
          });
        }
        if (url.endsWith(`/api/node/opencode-v2-provider-requests/${reqId}/ack`) && init?.method === "POST") {
          acks.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true, request_id: reqId, status: "succeeded" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

    const daemonDeps = {
      hubUrl: "http://127.0.0.1:9999",
      authToken: "ntok_daemon",
      selfNodeId: "node_daemon",
      selfAlias: "daemon-1",
      isHostSupervisor: true,
      nodeWorkDir: daemonRoot,
      cwd: daemonRoot,
      liveEnv: daemonEnv,
      log: () => {},
      warn: () => {},
      onCodexHubProviderChanged: () => {
        daemonChangedCalls++;
      },
    };

    try {
      // 1. Valid openai-responses apply via daemon -> writes child 0600 files, does NOT mutate daemonEnv
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_d_1" },
        {
          ...daemonDeps,
          fetchImpl: makeFetch("ocp_codex_d_1", {
            op: "apply_hub_provider",
            hubProviderId: "corp-gw",
            hubProvider: {
              id: "corp-gw",
              label: "Corp Gateway",
              protocol: "openai-responses",
              baseUrl: "https://gw.corp.example/v1",
              models: ["gpt-5.4"],
            },
            apiKey: childSecret,
          }),
        },
      );
      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(true);
      expect(acks[0].data.runtime).toBe("codex-app-server");
      expect(daemonEnv.CODEX_HOME).toBeUndefined();
      expect(daemonEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBeUndefined();
      expect(daemonChangedCalls).toBe(0);
      expect(readCodexHubProviderState(childNodeDir)).toMatchObject({
        id: "corp-gw",
        defaultModel: "gpt-5.4",
        credentialPresent: true,
        credentialSource: "secrets_env",
      });

      // 2. Unsupported protocol (anthropic-messages) -> rejected cleanly with invalid_params & zero secret leak
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_d_bad_proto" },
        {
          ...daemonDeps,
          fetchImpl: makeFetch("ocp_codex_d_bad_proto", {
            op: "apply_hub_provider",
            hubProviderId: "anthropic-only",
            hubProvider: {
              id: "anthropic-only",
              label: "Anthropic Only",
              protocol: "anthropic-messages",
              baseUrl: "https://api.anthropic.com",
              models: ["claude-sonnet-4-5"],
            },
            apiKey: childSecret,
          }),
        },
      );
      expect(acks).toHaveLength(2);
      expect(acks[1]).toMatchObject({ ok: false, error: { code: "invalid_params" } });
      expect(JSON.stringify(acks[1])).not.toContain(childSecret);

      // 3. Unsupported op (upsert_custom_provider) -> rejected with invalid_params
      await handleOpenCodeV2ProviderDoorbell(
        { request_id: "ocp_codex_d_bad_op" },
        {
          ...daemonDeps,
          fetchImpl: makeFetch("ocp_codex_d_bad_op", {
            op: "upsert_custom_provider",
            id: "raw-custom",
            name: "Raw Custom",
            apiKey: childSecret,
          }),
        },
      );
      expect(acks).toHaveLength(3);
      expect(acks[2]).toMatchObject({ ok: false, error: { code: "invalid_params" } });
      expect(JSON.stringify(acks[2])).not.toContain(childSecret);
    } finally {
      rmSync(daemonRoot, { recursive: true, force: true });
    }
  });
});

describe("cli.ts Codex Hub Provider thin wiring (#6162 PR B2)", () => {
  const cliSrc = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");

  test("imports readCodexHubProviderState and projects codex_hub_provider into report_status config_snapshot", () => {
    expect(cliSrc).toContain('from "./runtime/codex-hub-provider"');
    expect(cliSrc).toContain("function refreshCodexHubProviderState(");
    expect(cliSrc).toContain("codex_hub_provider: codexHubProviderState");
    expect(cliSrc).toContain('refreshCodexHubProviderState("startup")');
    expect(cliSrc).toContain('refreshCodexHubProviderState("hot-secrets")');
    expect(cliSrc).toContain('refreshCodexHubProviderState("prestart-vault-sync")');
  });

  test("wires onCodexHubProviderChanged with status flush before controlled exit(75) restart and maps codex runtime to codex-sdk", () => {
    expect(cliSrc).toContain('selfRuntime: RUNTIME === "codex" ? "codex-sdk" : RUNTIME');
    expect(cliSrc).toContain("onCodexHubProviderChanged: async (nextState, meta) => {");
    const hookStart = cliSrc.indexOf("onCodexHubProviderChanged: async (nextState, meta) => {");
    const hookBody = cliSrc.slice(hookStart, hookStart + 2400);
    const reportIdx = hookBody.indexOf("await reportStatus(");
    const restartIdx = hookBody.indexOf("scheduleCodexHubProviderControlledRestart(");
    expect(reportIdx).toBeGreaterThan(-1);
    expect(restartIdx).toBeGreaterThan(reportIdx);

    const restartFnStart = cliSrc.indexOf("function scheduleCodexHubProviderControlledRestart(");
    const restartFnBody = cliSrc.slice(restartFnStart, restartFnStart + 1800);
    expect(restartFnBody).toContain("await drainInFlightThink()");
    expect(restartFnBody).toContain("closeCodexAppServerOnExit(");
    expect(restartFnBody).toContain('reason: "codex_hub_provider_changed"');
    expect(restartFnBody).toContain("process.exit(RESTART_SENTINEL)");
  });
});
