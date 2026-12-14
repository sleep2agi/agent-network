// #6162 (PR B) — Comprehensive unit tests for Codex (`codex-app-server` / `codex-sdk`)
// global Hub Provider mapping, isolated `CODEX_HOME/config.toml` 0600 atomic write,
// Vault `secretKeyRef` wiring, key rotation, transactional rollback, clean switch-back
// to default OpenAI login, and zero `~/.codex` pollution / zero secret leakage.

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveNodeCodexHome } from "../codex-home-enforce";
import { loadNodeSecrets } from "../node-secrets";
import { setMemoryVaultGrantsRecords } from "../shared/scoped-secret-env";
import {
  applyCodexHubProvider,
  CODEX_APP_SERVER_RUNTIME,
  CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
  CODEX_SDK_RUNTIME,
  CodexHubProviderError,
  codexHubProviderTableKey,
  codexNodeConfigPath,
  codexNodeConfigTomlPath,
  codexNodeHomeDir,
  codexNodeSecretsPath,
  codexWireApiForProtocol,
  defaultCodexHubProviderEnvName,
  isCodexRuntime,
  isSupportedCodexHubProviderProtocol,
  isValidCodexModelId,
  mapHubProviderToCodex,
  mergeCodexHubProviderToml,
  normalizeCodexRuntime,
  readCodexHubProviderState,
  readCodexNodeRuntime,
  removeCodexHubProvider,
  removeCodexHubProviderToml,
  toCodexHubProviderCustomSummary,
  writeStrictCodexPrivateFileAtomic,
} from "./codex-hub-provider";
import { collectDerivedEnvRefTargets } from "./hot-secrets";

function makeTempDir(tag: string): string {
  const dir = join(
    tmpdir(),
    `codex-hub-prov-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}-${tag}`,
  );
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function seedPrivateFile(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

describe("#6162 codex global Hub Provider adapter (isolated CODEX_HOME, 0600 writes, Vault ref, rollback & OpenAI restore)", () => {
  test("applies openai-responses and openai-chat-completions into isolated codex-home/config.toml without touching ~/.codex, wires loadNodeSecrets/hot-secrets, rotates keys, switches providers, and restores default OpenAI login cleanly", () => {
    const dir = makeTempDir("apply-direct");
    const fakeGlobalCodex = makeTempDir("fake-global-dot-codex");
    const globalTomlPath = join(fakeGlobalCodex, "config.toml");
    const globalOriginal = 'model = "gpt-5.4"\n# user global codex config\n';
    seedPrivateFile(globalTomlPath, globalOriginal);

    const logs: string[] = [];
    const secretV1 = "sk-codex-gw-secret-v1-99887766";
    const secretV2 = "sk-codex-gw-secret-v2-55443322";
    const secretChat = "sk-openrouter-chat-v1-11223344";
    const unrelatedSecret = "sk-unrelated-feishu-keepme-887766";
    const fakeAuthJson = JSON.stringify({ tokens: { access_token: "chatgpt-oauth-keep-me" } });

    try {
      seedPrivateFile(
        codexNodeConfigPath(dir),
        `${JSON.stringify(
          {
            alias: "codex-worker",
            node_id: "n_codex_1",
            network_id: "net_test_1",
            runtime: "codex-app-server",
            model: "gpt-5.4",
            channels: ["commhub"],
            flags: { approvalPolicy: "never", modelReasoningEffort: "high" },
            env: {
              HTTP_PROXY: "http://127.0.0.1:7890",
              FEISHU_APP_SECRET: { _envRef: "FEISHU_APP_SECRET" },
            },
          },
          null,
          2,
        )}\n`,
      );
      seedPrivateFile(
        codexNodeSecretsPath(dir),
        `# operator comment\nFEISHU_APP_SECRET="${unrelatedSecret}"\n`,
      );

      // Pre-existing isolated codex-home with auth.json + unrelated tables + forced_login_method
      const isolatedHome = codexNodeHomeDir(dir);
      mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
      seedPrivateFile(join(isolatedHome, "auth.json"), fakeAuthJson);
      seedPrivateFile(
        codexNodeConfigTomlPath(dir),
        [
          "# node codex comment",
          'model = "gpt-5.4"',
          'forced_login_method = "chatgpt"',
          "",
          "[mcp_servers.commhub]",
          'url = "http://127.0.0.1:9300/mcp"',
          "",
          '[projects."/work/repo"]',
          'trust_level = "trusted"',
          "",
        ].join("\n"),
      );

      const liveEnv: NodeJS.ProcessEnv = {
        HTTP_PROXY: "http://127.0.0.1:7890",
      };

      // 1. Apply openai-responses Hub Provider with direct apiKey
      const first = applyCodexHubProvider(
        dir,
        {
          id: "CorpOpenAI",
          label: "Corp OpenAI Gateway",
          enabled: true,
          protocol: "openai-responses",
          baseUrl: "https://gateway.corp.example/v1",
          models: ["gpt-5.4", "openai/gpt-5.4-mini"],
          revision: 1,
        },
        {
          defaultModel: "openai/gpt-5.4-mini",
          apiKey: secretV1,
          liveEnv,
          userGlobalCodexDir: fakeGlobalCodex,
          log: (line) => logs.push(line),
          nowIso: "2026-12-13T05:20:00.000Z",
        },
      );

      expect(first.created).toBe(true);
      expect(first.rotated).toBe(false);
      expect(first.codexHome).toBe(resolve(isolatedHome));
      expect(first.envWritten).toBe("HUB_CODEX_CORPOPENAI_API_KEY");
      expect(first.apply).toEqual({
        strategy: "controlled_restart",
        requiresRestart: true,
        reason: "codex_config_toml_loaded_at_start",
      });
      expect(first.provider).toEqual({
        id: "CorpOpenAI",
        label: "Corp OpenAI Gateway",
        protocol: "openai-responses",
        wireApi: "responses",
        codexProviderId: "hub_corpopenai",
        baseUrl: "https://gateway.corp.example/v1",
        models: ["gpt-5.4", "openai/gpt-5.4-mini"],
        defaultModel: "openai/gpt-5.4-mini",
        secretKeyRef: "HUB_CODEX_CORPOPENAI_API_KEY",
        envKey: CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
        revision: 1,
        appliedAt: "2026-12-13T05:20:00.000Z",
        previousModel: "gpt-5.4",
        lastOfficialModel: "gpt-5.4",
        previousForcedLoginMethod: "chatgpt",
        credentialPresent: true,
        credentialSource: "secrets_env",
      });

      // Global ~/.codex/config.toml MUST remain byte-identical!
      expect(readFileSync(globalTomlPath, "utf8")).toBe(globalOriginal);

      // Isolated codex-home/config.toml has exact Codex [model_providers.hub_corpopenai] + ZERO plaintext key
      const tomlRaw1 = readFileSync(codexNodeConfigTomlPath(dir), "utf8");
      expect(tomlRaw1).not.toContain(secretV1);
      expect(tomlRaw1).toContain('model = "openai/gpt-5.4-mini"');
      expect(tomlRaw1).toContain('model_provider = "hub_corpopenai"');
      expect(tomlRaw1).not.toContain("forced_login_method");
      expect(tomlRaw1).toContain("[model_providers.hub_corpopenai]");
      expect(tomlRaw1).toContain('name = "Corp OpenAI Gateway"');
      expect(tomlRaw1).toContain('base_url = "https://gateway.corp.example/v1"');
      expect(tomlRaw1).toContain(`env_key = "${CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY}"`);
      expect(tomlRaw1).toContain('wire_api = "responses"');
      // Unrelated tables & comments preserved verbatim
      expect(tomlRaw1).toContain("# node codex comment");
      expect(tomlRaw1).toContain("[mcp_servers.commhub]");
      expect(tomlRaw1).toContain('url = "http://127.0.0.1:9300/mcp"');
      expect(tomlRaw1).toContain('[projects."/work/repo"]');
      expect(tomlRaw1).toContain('trust_level = "trusted"');

      // auth.json untouched
      expect(readFileSync(join(isolatedHome, "auth.json"), "utf8")).toBe(fakeAuthJson);

      // Disk config.json preserves unrelated fields, pins isolated codexHome, and NEVER contains plaintext key
      const diskConfigRaw = readFileSync(codexNodeConfigPath(dir), "utf8");
      expect(diskConfigRaw).not.toContain(secretV1);
      const diskConfig = JSON.parse(diskConfigRaw);
      expect(diskConfig.codexHome).toBe(resolve(isolatedHome));
      expect(diskConfig.codexModelProvider).toBe("hub_corpopenai");
      expect(diskConfig.model).toBe("openai/gpt-5.4-mini");
      expect(diskConfig.flags).toEqual({ approvalPolicy: "never", modelReasoningEffort: "high" });
      expect(diskConfig.env).toEqual({
        HTTP_PROXY: "http://127.0.0.1:7890",
        FEISHU_APP_SECRET: { _envRef: "FEISHU_APP_SECRET" },
        [CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]: { _envRef: "HUB_CODEX_CORPOPENAI_API_KEY" },
      });

      // Verify codex-home-enforce resolves our isolated CODEX_HOME cleanly
      expect(resolveNodeCodexHome({ nodeDir: dir, config: diskConfig })).toEqual({
        codexHome: resolve(isolatedHome),
        source: "config.codexHome",
      });

      // Verify loadNodeSecrets + hot-secrets derived _envRef wiring
      const bootEnv: NodeJS.ProcessEnv = {};
      loadNodeSecrets(dir, bootEnv, { explicitConfigKeys: Object.keys(diskConfig.env) });
      expect(bootEnv.HUB_CODEX_CORPOPENAI_API_KEY).toBe(secretV1);
      expect(collectDerivedEnvRefTargets(diskConfig.env, "HUB_CODEX_CORPOPENAI_API_KEY")).toEqual([
        CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
      ]);

      // Verify liveEnv updated cleanly
      expect(liveEnv.CODEX_HOME).toBe(resolve(isolatedHome));
      expect(liveEnv.HUB_CODEX_CORPOPENAI_API_KEY).toBe(secretV1);
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(secretV1);

      // Permissions 0600 on all 3 private files, 0700 on codex-home, zero .tmp- leftovers
      if (process.platform !== "win32") {
        expect(statSync(codexNodeConfigPath(dir)).mode & 0o777).toBe(0o600);
        expect(statSync(codexNodeSecretsPath(dir)).mode & 0o777).toBe(0o600);
        expect(statSync(codexNodeConfigTomlPath(dir)).mode & 0o777).toBe(0o600);
        expect(statSync(isolatedHome).mode & 0o777).toBe(0o700);
      }
      expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
      expect(readdirSync(isolatedHome).filter((f) => f.includes(".tmp-"))).toEqual([]);

      // 2. Rotate key on same provider
      const rotated = applyCodexHubProvider(
        dir,
        {
          id: "CorpOpenAI",
          label: "Corp OpenAI Gateway",
          enabled: true,
          protocol: "openai-responses",
          baseUrl: "https://gateway.corp.example/v1",
          models: ["gpt-5.4", "openai/gpt-5.4-mini"],
          revision: 2,
        },
        {
          defaultModel: "gpt-5.4",
          apiKey: secretV2,
          liveEnv,
          userGlobalCodexDir: fakeGlobalCodex,
          log: (line) => logs.push(line),
          nowIso: "2026-12-13T05:25:00.000Z",
        },
      );
      expect(rotated.created).toBe(false);
      expect(rotated.rotated).toBe(true);
      expect(rotated.changedFields).toEqual(["model", "credential"]);
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(secretV2);

      // 3. Switch to an openai-chat-completions provider -> wire_api="chat" & old hub_corpopenai table pruned!
      const switched = applyCodexHubProvider(
        dir,
        {
          id: "OpenRouterChat",
          label: "OpenRouter Chat Compat",
          enabled: true,
          protocol: "openai-chat-completions",
          baseUrl: "https://openrouter.ai/api/v1",
          models: ["deepseek/deepseek-v3.2"],
          revision: 1,
        },
        {
          apiKey: secretChat,
          liveEnv,
          userGlobalCodexDir: fakeGlobalCodex,
          log: (line) => logs.push(line),
          nowIso: "2026-12-13T05:30:00.000Z",
        },
      );
      expect(switched.provider.wireApi).toBe("chat");
      expect(switched.provider.codexProviderId).toBe("hub_openrouterchat");
      // Original pre-Hub previousModel & previousForcedLoginMethod preserved across provider switches!
      expect(switched.provider.previousModel).toBe("gpt-5.4");
      expect(switched.provider.previousForcedLoginMethod).toBe("chatgpt");

      const tomlAfterSwitch = readFileSync(codexNodeConfigTomlPath(dir), "utf8");
      expect(tomlAfterSwitch).not.toContain("[model_providers.hub_corpopenai]");
      expect(tomlAfterSwitch).toContain("[model_providers.hub_openrouterchat]");
      expect(tomlAfterSwitch).toContain('wire_api = "chat"');
      expect(tomlAfterSwitch).toContain('model_provider = "hub_openrouterchat"');
      expect(tomlAfterSwitch).toContain("[mcp_servers.commhub]");
      expect(tomlAfterSwitch).toContain('[projects."/work/repo"]');

      // Readback & Hub relay projection match and never leak secrets
      const readback = readCodexHubProviderState(dir);
      expect(readback).toEqual(switched.provider);
      const customSummary = toCodexHubProviderCustomSummary(readback!);
      expect(customSummary).toEqual({
        id: "OpenRouterChat",
        name: "OpenRouter Chat Compat",
        settings: { baseURL: "https://openrouter.ai/api/v1" },
        headerKeys: [],
        envNames: ["HUB_CODEX_OPENROUTERCHAT_API_KEY"],
        credentialPresent: true,
        models: [{ modelID: "deepseek/deepseek-v3.2", name: "deepseek/deepseek-v3.2" }],
      });

      // 4. Remove Hub Provider -> cleanly restores default OpenAI login state & preserves auth.json + unrelated tables!
      const removed = removeCodexHubProvider(dir, {
        expectedProviderId: "OpenRouterChat",
        removeOrphanedSecretEnv: true,
        liveEnv,
        userGlobalCodexDir: fakeGlobalCodex,
        log: (line) => logs.push(line),
      });
      expect(removed).toEqual({
        id: "OpenRouterChat",
        codexProviderId: "hub_openrouterchat",
        removed: true,
        removedEnvNames: ["HUB_CODEX_OPENROUTERCHAT_API_KEY"],
        restoredDefaultOpenAiLogin: true,
        restoredModel: "gpt-5.4",
      });
      expect(readCodexHubProviderState(dir)).toBeNull();

      const restoredConfig = JSON.parse(readFileSync(codexNodeConfigPath(dir), "utf8"));
      expect(restoredConfig.hubProvider).toBeUndefined();
      expect(restoredConfig.codexModelProvider).toBeUndefined();
      expect(restoredConfig.model).toBe("gpt-5.4");
      expect(restoredConfig.env).toEqual({
        HTTP_PROXY: "http://127.0.0.1:7890",
        FEISHU_APP_SECRET: { _envRef: "FEISHU_APP_SECRET" },
      });

      const restoredToml = readFileSync(codexNodeConfigTomlPath(dir), "utf8");
      expect(restoredToml).not.toContain("model_provider =");
      expect(restoredToml).not.toContain("[model_providers.hub_openrouterchat]");
      expect(restoredToml).toContain('model = "gpt-5.4"');
      expect(restoredToml).toContain('forced_login_method = "chatgpt"');
      expect(restoredToml).toContain("[mcp_servers.commhub]");
      expect(restoredToml).toContain('[projects."/work/repo"]');
      expect(readFileSync(join(isolatedHome, "auth.json"), "utf8")).toBe(fakeAuthJson);

      const secretsAfter = readFileSync(codexNodeSecretsPath(dir), "utf8");
      expect(secretsAfter).not.toContain("HUB_CODEX_OPENROUTERCHAT_API_KEY");
      expect(secretsAfter).toContain(`FEISHU_APP_SECRET="${unrelatedSecret}"`);
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBeUndefined();
      expect(liveEnv.HUB_CODEX_OPENROUTERCHAT_API_KEY).toBeUndefined();
      expect(liveEnv.HTTP_PROXY).toBe("http://127.0.0.1:7890");

      // Zero secret leakage across all return payloads and logs
      const allOutput = JSON.stringify([first, rotated, switched, readback, customSummary, removed, logs]);
      expect(allOutput).not.toContain(secretV1);
      expect(allOutput).not.toContain(secretV2);
      expect(allOutput).not.toContain(secretChat);
      expect(allOutput).not.toContain(unrelatedSecret);
      expect(readFileSync(globalTomlPath, "utf8")).toBe(globalOriginal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(fakeGlobalCodex, { recursive: true, force: true });
    }
  });

  test("Vault secretKeyRef mode (vault-grants.json and memory_only) writes zero secrets.env bytes and fails closed when missing", () => {
    const dir = makeTempDir("vault-ref");
    const vaultSecret = "sk-vault-codex-disk-44332211";
    const memVaultSecret = "sk-vault-codex-memonly-77665544";
    const logs: string[] = [];

    try {
      seedPrivateFile(
        codexNodeConfigPath(dir),
        `${JSON.stringify({
          alias: "codex-vault-node",
          node_id: "n_codex_vault",
          network_id: "net_vault_1",
          runtime: "codex-sdk",
        })}\n`,
      );

      // 1. Missing Vault secret -> fail closed BEFORE touching config.json or codex-home
      const beforeRaw = readFileSync(codexNodeConfigPath(dir), "utf8");
      let caughtMissing: unknown;
      try {
        applyCodexHubProvider(dir, {
          id: "CorpVaultCodex",
          label: "Corp Vault Codex",
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          models: ["gpt-5.4"],
          secretKeyRef: "CORP_OPENAI_VAULT_KEY",
        });
      } catch (e) {
        caughtMissing = e;
      }
      expect(caughtMissing).toBeInstanceOf(CodexHubProviderError);
      expect((caughtMissing as CodexHubProviderError).code).toBe("vault_secret_missing");
      expect(readFileSync(codexNodeConfigPath(dir), "utf8")).toBe(beforeRaw);
      expect(existsSync(codexNodeSecretsPath(dir))).toBe(false);
      expect(existsSync(codexNodeConfigTomlPath(dir))).toBe(false);

      // 2. Seed disk 0600 vault-grants.json -> applies cleanly with ZERO secrets.env file
      seedPrivateFile(
        join(dir, "vault-grants.json"),
        JSON.stringify({
          schema: 1,
          node_id: "n_codex_vault",
          network_id: "net_vault_1",
          grants: {
            CORP_OPENAI_VAULT_KEY: {
              grant_id: "g_c1",
              vault_key: "CORP_OPENAI_VAULT_KEY",
              version: 1,
              value: vaultSecret,
            },
          },
        }),
      );

      const liveEnv: NodeJS.ProcessEnv = {};
      const applied = applyCodexHubProvider(
        dir,
        {
          id: "CorpVaultCodex",
          label: "Corp Vault Codex",
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          models: ["gpt-5.4"],
          secretKeyRef: "CORP_OPENAI_VAULT_KEY",
          revision: 2,
        },
        { liveEnv, log: (l) => logs.push(l) },
      );

      expect(applied.envWritten).toBeUndefined();
      expect(existsSync(codexNodeSecretsPath(dir))).toBe(false);
      expect(applied.provider.credentialPresent).toBe(true);
      expect(applied.provider.credentialSource).toBe("vault_grant");
      expect(applied.provider.secretKeyRef).toBe("CORP_OPENAI_VAULT_KEY");
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(vaultSecret);
      expect(readFileSync(codexNodeConfigTomlPath(dir), "utf8")).not.toContain(vaultSecret);
      expect(readFileSync(codexNodeConfigPath(dir), "utf8")).not.toContain(vaultSecret);

      // 3. Memory-only Vault grant works with zero disk secret persistence
      setMemoryVaultGrantsRecords(dir, {
        OPENAI_MEM_KEY: {
          grant_id: "g_c2",
          vault_key: "OPENAI_MEM_KEY",
          version: 3,
          delivery_mode: "memory_only",
          value: memVaultSecret,
        },
      });
      const memApplied = applyCodexHubProvider(
        dir,
        {
          id: "MemOnlyCodex",
          label: "MemOnly Codex",
          protocol: "openai-chat-completions",
          baseUrl: "https://api.deepseek.com/v1",
          models: ["deepseek-chat"],
          secretKeyRef: "OPENAI_MEM_KEY",
          revision: 3,
        },
        { liveEnv, log: (l) => logs.push(l) },
      );
      expect(memApplied.provider.credentialSource).toBe("vault_grant");
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(memVaultSecret);
      expect(existsSync(codexNodeSecretsPath(dir))).toBe(false);
      expect(JSON.stringify([applied, memApplied, logs])).not.toContain(vaultSecret);
      expect(JSON.stringify([applied, memApplied, logs])).not.toContain(memVaultSecret);
    } finally {
      setMemoryVaultGrantsRecords(dir, {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces strict CODEX_HOME isolation (rejects ~/.codex, external codexHome, symlinks, non-0600 files, and top-level profile override)", () => {
    const dir = makeTempDir("isolation");
    const fakeGlobalCodex = makeTempDir("global-codex-guard");
    const otherNodeDir = makeTempDir("other-node");

    try {
      // 1. config.codexHome pointing to user global ~/.codex -> unsafe_codex_home
      seedPrivateFile(
        codexNodeConfigPath(dir),
        JSON.stringify({ runtime: "codex-app-server", codexHome: fakeGlobalCodex }),
      );
      expect(() =>
        applyCodexHubProvider(
          dir,
          {
            id: "SafeCheck",
            label: "Safe Check",
            protocol: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            models: ["gpt-5.4"],
          },
          { apiKey: "sk-test-safe-1234", userGlobalCodexDir: fakeGlobalCodex },
        ),
      ).toThrow(/isolated codex-home/);

      // 2. config.env.CODEX_HOME pointing to neighbor node -> unsafe_codex_home
      seedPrivateFile(
        codexNodeConfigPath(dir),
        JSON.stringify({ runtime: "codex-app-server", env: { CODEX_HOME: join(otherNodeDir, "codex-home") } }),
      );
      let errNeighbor: unknown;
      try {
        applyCodexHubProvider(
          dir,
          {
            id: "SafeCheck",
            label: "Safe Check",
            protocol: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            models: ["gpt-5.4"],
          },
          { apiKey: "sk-test-safe-1234", userGlobalCodexDir: fakeGlobalCodex },
        );
      } catch (e) {
        errNeighbor = e;
      }
      expect(errNeighbor).toBeInstanceOf(CodexHubProviderError);
      expect((errNeighbor as CodexHubProviderError).code).toBe("unsafe_codex_home");

      // 3. nodeDir itself inside ~/.codex -> unsafe_codex_home
      const insideGlobal = join(fakeGlobalCodex, "nested-node");
      mkdirSync(insideGlobal, { recursive: true, mode: 0o700 });
      let errGlobal: unknown;
      try {
        applyCodexHubProvider(
          insideGlobal,
          {
            id: "SafeCheck",
            label: "Safe Check",
            protocol: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            models: ["gpt-5.4"],
          },
          { apiKey: "sk-test-safe-1234", userGlobalCodexDir: fakeGlobalCodex },
        );
      } catch (e) {
        errGlobal = e;
      }
      expect(errGlobal).toBeInstanceOf(CodexHubProviderError);
      expect((errGlobal as CodexHubProviderError).code).toBe("unsafe_codex_home");

      // 4. <nodeDir>/codex-home is a symlink to ~/.codex -> unsafe_codex_home
      seedPrivateFile(codexNodeConfigPath(dir), JSON.stringify({ runtime: "codex-app-server" }));
      symlinkSync(fakeGlobalCodex, codexNodeHomeDir(dir));
      let errSymlinkHome: unknown;
      try {
        applyCodexHubProvider(
          dir,
          {
            id: "SafeCheck",
            label: "Safe Check",
            protocol: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            models: ["gpt-5.4"],
          },
          { apiKey: "sk-test-safe-1234", userGlobalCodexDir: fakeGlobalCodex },
        );
      } catch (e) {
        errSymlinkHome = e;
      }
      expect(errSymlinkHome).toBeInstanceOf(CodexHubProviderError);
      expect((errSymlinkHome as CodexHubProviderError).code).toBe("unsafe_codex_home");
      rmSync(codexNodeHomeDir(dir), { force: true });

      // 5. Non-0600 codex-home/config.toml -> unsafe_file (POSIX)
      mkdirSync(codexNodeHomeDir(dir), { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        writeFileSync(codexNodeConfigTomlPath(dir), 'model = "gpt-5.4"\n', { mode: 0o644 });
        chmodSync(codexNodeConfigTomlPath(dir), 0o644);
        let errMode: unknown;
        try {
          applyCodexHubProvider(
            dir,
            {
              id: "SafeCheck",
              label: "Safe Check",
              protocol: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
              models: ["gpt-5.4"],
            },
            { apiKey: "sk-test-safe-1234", userGlobalCodexDir: fakeGlobalCodex },
          );
        } catch (e) {
          errMode = e;
        }
        expect(errMode).toBeInstanceOf(CodexHubProviderError);
        expect((errMode as CodexHubProviderError).code).toBe("unsafe_file");
        chmodSync(codexNodeConfigTomlPath(dir), 0o600);
      }

      // 6. Top-level profile override in config.toml -> invalid_config_toml
      seedPrivateFile(codexNodeConfigTomlPath(dir), 'profile = "work"\nmodel = "gpt-5.4"\n');
      let errProfile: unknown;
      try {
        applyCodexHubProvider(
          dir,
          {
            id: "SafeCheck",
            label: "Safe Check",
            protocol: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            models: ["gpt-5.4"],
          },
          { apiKey: "sk-test-safe-1234", userGlobalCodexDir: fakeGlobalCodex },
        );
      } catch (e) {
        errProfile = e;
      }
      expect(errProfile).toBeInstanceOf(CodexHubProviderError);
      expect((errProfile as CodexHubProviderError).code).toBe("invalid_config_toml");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(fakeGlobalCodex, { recursive: true, force: true });
      rmSync(otherNodeDir, { recursive: true, force: true });
    }
  });

  test("rejects unsupported protocols, disabled providers, reserved env names, invalid URLs/models, and strips conflicting TOML auth keys", () => {
    expect(isSupportedCodexHubProviderProtocol("openai-responses")).toBe(true);
    expect(isSupportedCodexHubProviderProtocol("openai-chat-completions")).toBe(true);
    expect(isSupportedCodexHubProviderProtocol("anthropic-messages")).toBe(false);
    expect(codexWireApiForProtocol("openai-responses")).toBe("responses");
    expect(codexWireApiForProtocol("openai-chat-completions")).toBe("chat");

    expect(normalizeCodexRuntime("codex-app-server")).toBe(CODEX_APP_SERVER_RUNTIME);
    expect(normalizeCodexRuntime("codex")).toBe(CODEX_APP_SERVER_RUNTIME);
    expect(normalizeCodexRuntime("codex-cli")).toBe(CODEX_APP_SERVER_RUNTIME);
    expect(normalizeCodexRuntime("codex-sdk")).toBe(CODEX_SDK_RUNTIME);
    expect(normalizeCodexRuntime("claude-agent-sdk")).toBeNull();
    expect(isCodexRuntime("codex-app-server")).toBe(true);
    expect(isCodexRuntime("codex-sdk")).toBe(true);
    expect(isCodexRuntime("opencode-cli")).toBe(false);
    expect(codexHubProviderTableKey("Corp-OpenAI")).toBe("hub_corp-openai");
    expect(defaultCodexHubProviderEnvName("corp-openai")).toBe("HUB_CODEX_CORP_OPENAI_API_KEY");

    for (const badProto of ["anthropic-messages", "gemini-native", ""]) {
      let err: unknown;
      try {
        mapHubProviderToCodex({
          id: "AnthropicGw",
          label: "Anthropic",
          protocol: badProto,
          baseUrl: "https://api.anthropic.com",
          models: ["claude-sonnet-4-5"],
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(CodexHubProviderError);
      expect((err as CodexHubProviderError).code).toBe("unsupported_protocol_for_runtime");
    }

    let disabledErr: unknown;
    try {
      mapHubProviderToCodex({
        id: "DisabledOpenAI",
        label: "Disabled",
        enabled: false,
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-5.4"],
      });
    } catch (e) {
      disabledErr = e;
    }
    expect((disabledErr as CodexHubProviderError).code).toBe("hub_provider_disabled");

    for (const badEnv of ["PATH", "ANET_TOKEN", "COMMHUB_SECRET", "OPENCODE_KEY", "bad-lower"]) {
      let err: unknown;
      try {
        mapHubProviderToCodex({
          id: "EnvCheck",
          label: "Env Check",
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          models: ["gpt-5.4"],
          secretKeyRef: badEnv,
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(CodexHubProviderError);
    }

    for (const badUrl of [
      "http://api.openai.com/v1",
      "https://user:pass@api.openai.com/v1",
      "https://api.openai.com/v1?key=abc",
      "ftp://api.openai.com/v1",
    ]) {
      let err: unknown;
      try {
        mapHubProviderToCodex({
          id: "UrlCheck",
          label: "Url Check",
          protocol: "openai-responses",
          baseUrl: badUrl,
          models: ["gpt-5.4"],
        });
      } catch (e) {
        err = e;
      }
      expect((err as CodexHubProviderError).code).toBe("invalid_base_url");
    }

    // Loopback HTTP is allowed for local gateways (e.g. Ollama/vLLM/local relay)
    const localMapped = mapHubProviderToCodex({
      id: "LocalVllm",
      label: "Local vLLM",
      protocol: "openai-chat-completions",
      baseUrl: "http://127.0.0.1:8000/v1",
      models: ["qwen/qwen3-coder"],
    });
    expect(localMapped.wireApi).toBe("chat");
    expect(localMapped.baseUrl).toBe("http://127.0.0.1:8000/v1");

    expect(isValidCodexModelId("gpt-5.4")).toBe(true);
    expect(isValidCodexModelId("openai/gpt-5.4-mini")).toBe(true);
    expect(isValidCodexModelId("/leading")).toBe(false);
    expect(isValidCodexModelId("a/../b")).toBe(false);
    expect(isValidCodexModelId("sk-secret-model")).toBe(false);

    // TOML merger strips conflicting auth overrides inside the managed table
    const merged = mergeCodexHubProviderToml(
      [
        "[model_providers.hub_test]",
        'base_url = "https://old.example/v1"',
        "requires_openai_auth = true",
        'experimental_bearer_token = "leak"',
        'custom_keep = "ok"',
        "",
      ].join("\n"),
      {
        codexProviderId: "hub_test",
        label: "Test",
        model: "gpt-5.4",
        baseUrl: "https://new.example/v1",
        envKey: CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
        wireApi: "responses",
      },
    );
    expect(merged.content).not.toContain("requires_openai_auth");
    expect(merged.content).not.toContain("experimental_bearer_token");
    expect(merged.content).toContain('custom_keep = "ok"');
    expect(merged.content).toContain('base_url = "https://new.example/v1"');

    // removeCodexHubProviderToml leaves unrelated manual model_provider untouched
    const keptManual = removeCodexHubProviderToml(
      'model = "my-local"\nmodel_provider = "manual_vllm"\n\n[model_providers.manual_vllm]\nbase_url = "http://127.0.0.1:8000/v1"\n',
      { codexProviderId: "hub_test", hubDefaultModel: "gpt-5.4" },
    );
    expect(keptManual).toContain('model_provider = "manual_vllm"');
    expect(keptManual).toContain("[model_providers.manual_vllm]");

    // [[array_of_tables]] immediately following a Hub provider section must terminate it cleanly
    const withArrayTable = [
      'model = "gpt-5.4"',
      'model_provider = "hub_old"',
      "",
      "[model_providers.hub_old]",
      'name = "Old"',
      'base_url = "https://old.example/v1"',
      "",
      "[[custom_entries]]",
      'name = "keep-this-entry"',
      "",
    ].join("\n");
    const switchedArray = mergeCodexHubProviderToml(withArrayTable, {
      codexProviderId: "hub_new",
      previousCodexProviderId: "hub_old",
      label: "New",
      model: "gpt-5.4",
      baseUrl: "https://new.example/v1",
      envKey: CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
      wireApi: "responses",
    });
    expect(switchedArray.content).not.toContain("[model_providers.hub_old]");
    expect(switchedArray.content).toContain("[[custom_entries]]");
    expect(switchedArray.content).toContain('name = "keep-this-entry"');
    const removedArray = removeCodexHubProviderToml(switchedArray.content, {
      codexProviderId: "hub_new",
      hubDefaultModel: "gpt-5.4",
    });
    expect(removedArray).not.toContain("[model_providers.hub_new]");
    expect(removedArray).toContain("[[custom_entries]]");
    expect(removedArray).toContain('name = "keep-this-entry"');

    // Unbalanced table brackets fail closed with invalid_config_toml
    expect(() =>
      mergeCodexHubProviderToml("[model_providers.hub_test]]\n", {
        codexProviderId: "hub_test",
        label: "Test",
        model: "gpt-5.4",
        baseUrl: "https://new.example/v1",
        envKey: CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
        wireApi: "responses",
      }),
    ).toThrow(/malformed table header/);
  });

  test("rolls back secrets.env and codex-home/config.toml atomically when config.json write fails, leaving liveEnv untouched and zero secrets in error", () => {
    const dir = makeTempDir("rollback");
    const secret = "sk-codex-rollback-DO-NOT-LEAK-778899";
    const priorConfig = `${JSON.stringify({ alias: "codex-rb", runtime: "codex-app-server", model: "gpt-5.4" }, null, 2)}\n`;
    const priorSecrets = 'KEEP_ME="stay-intact"\n';
    const priorToml = 'model = "gpt-5.4"\n[mcp_servers.commhub]\nurl = "http://127.0.0.1:9300/mcp"\n';

    try {
      seedPrivateFile(codexNodeConfigPath(dir), priorConfig);
      seedPrivateFile(codexNodeSecretsPath(dir), priorSecrets);
      mkdirSync(codexNodeHomeDir(dir), { recursive: true, mode: 0o700 });
      seedPrivateFile(codexNodeConfigTomlPath(dir), priorToml);

      expect(readCodexNodeRuntime(dir)).toBe("codex-app-server");

      const liveEnv: NodeJS.ProcessEnv = {};
      let caught: unknown;
      try {
        applyCodexHubProvider(
          dir,
          {
            id: "RollbackGw",
            label: "Rollback Gateway",
            protocol: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            models: ["gpt-5.4-mini"],
          },
          {
            apiKey: secret,
            liveEnv,
            writeFileAtomic: (nodeDir, filePath, content, label) => {
              if (label === "config.json") {
                throw new Error(`simulated disk full while writing ${secret}`);
              }
              writeStrictCodexPrivateFileAtomic(nodeDir, filePath, content, label);
            },
          },
        );
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(CodexHubProviderError);
      expect((caught as CodexHubProviderError).code).toBe("write_failed");
      expect((caught as CodexHubProviderError).message).not.toContain(secret);
      expect(readFileSync(codexNodeConfigPath(dir), "utf8")).toBe(priorConfig);
      expect(readFileSync(codexNodeSecretsPath(dir), "utf8")).toBe(priorSecrets);
      expect(readFileSync(codexNodeConfigTomlPath(dir), "utf8")).toBe(priorToml);
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBeUndefined();
      expect(liveEnv.CODEX_HOME).toBeUndefined();

      // Now apply cleanly, then simulate failure during removeCodexHubProvider on secrets.env -> rolls back config.json & config.toml!
      applyCodexHubProvider(
        dir,
        {
          id: "RollbackGw",
          label: "Rollback Gateway",
          protocol: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          models: ["gpt-5.4-mini"],
        },
        { apiKey: secret, liveEnv },
      );
      const appliedConfig = readFileSync(codexNodeConfigPath(dir), "utf8");
      const appliedToml = readFileSync(codexNodeConfigTomlPath(dir), "utf8");

      let caughtRemove: unknown;
      try {
        removeCodexHubProvider(dir, {
          removeOrphanedSecretEnv: true,
          liveEnv,
          writeFileAtomic: (nodeDir, filePath, content, label) => {
            if (label === "secrets.env") {
              throw new Error(`simulated EIO with ${secret}`);
            }
            writeStrictCodexPrivateFileAtomic(nodeDir, filePath, content, label);
          },
        });
      } catch (e) {
        caughtRemove = e;
      }
      expect(caughtRemove).toBeInstanceOf(CodexHubProviderError);
      expect((caughtRemove as CodexHubProviderError).code).toBe("write_failed");
      expect((caughtRemove as CodexHubProviderError).message).not.toContain(secret);
      expect(readFileSync(codexNodeConfigPath(dir), "utf8")).toBe(appliedConfig);
      expect(readFileSync(codexNodeConfigTomlPath(dir), "utf8")).toBe(appliedToml);
      expect(liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]).toBe(secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
