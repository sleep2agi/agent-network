// #6099 (#6097 W1-C) — Comprehensive unit tests for `claude-agent-sdk` global Hub Provider
// mapping, private 0600 atomic write, Vault secretKeyRef wiring, hot-update / key rotation,
// transactional rollback, `/` namespaced models, and zero-secret leakage.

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
import { join } from "node:path";
import { loadNodeSecrets } from "../node-secrets";
import { setMemoryVaultGrantsRecords } from "../shared/scoped-secret-env";
import {
  applyClaudeHubProvider,
  CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL,
  ClaudeHubProviderError,
  claudeNodeConfigPath,
  claudeNodeSecretsPath,
  defaultClaudeHubProviderEnvName,
  isSupportedClaudeHubProviderProtocol,
  isValidNamespacedModelId,
  mapHubProviderToClaudeAgentSdk,
  readClaudeHubProviderState,
  removeClaudeHubProvider,
  writeStrictPrivateFileAtomic,
} from "./claude-hub-provider";
import { collectDerivedEnvRefTargets } from "./hot-secrets";

function makeTempNodeDir(tag: string): string {
  const dir = join(tmpdir(), `claude-hub-prov-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}-${tag}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function seedNodeConfig(dir: string, doc: Record<string, unknown>): void {
  const path = claudeNodeConfigPath(dir);
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

describe("#6099 claude-agent-sdk global Hub Provider mapping, 0600 writes, Vault ref & hot-update", () => {
  test("maps anthropic-messages providers (official + DeepSeek/MiniMax/GLM/Kimi + slash models) and wires loadNodeSecrets + hot-secrets without plaintext in config.json", () => {
    const dir = makeTempNodeDir("apply-direct");
    const logs: string[] = [];
    const secretV1 = "sk-ant-deepseek-secret-v1-99887766";
    const secretV2 = "sk-ant-deepseek-secret-v2-55443322";
    const unrelatedSecret = "sk-unrelated-feishu-keepme-112233";

    try {
      seedNodeConfig(dir, {
        alias: "claude-worker",
        node_id: "n_claude_1",
        network_id: "net_test_1",
        runtime: "claude-agent-sdk",
        model: "claude-sonnet-4-5",
        channels: ["commhub"],
        flags: { timeout: 300_000 },
        env: {
          HTTP_PROXY: "http://127.0.0.1:7890",
          FEISHU_APP_SECRET: { _envRef: "FEISHU_APP_SECRET" },
          // Legacy plaintext token should be replaced with _envRef cleanly:
          ANTHROPIC_AUTH_TOKEN: "sk-legacy-plain-should-be-replaced",
        },
      });
      const secretsPath = claudeNodeSecretsPath(dir);
      writeFileSync(secretsPath, `# operator comment\nFEISHU_APP_SECRET="${unrelatedSecret}"\n`, { mode: 0o600 });
      if (process.platform !== "win32") chmodSync(secretsPath, 0o600);

      const liveEnv: NodeJS.ProcessEnv = {
        HTTP_PROXY: "http://127.0.0.1:7890",
      };

      // 1. Initial apply with slash-namespaced models + direct apiKey -> secrets.env (0600) + _envRef in config.json
      const first = applyClaudeHubProvider(
        dir,
        {
          id: "CorpDeepSeek",
          label: "Corp DeepSeek Anthropic",
          enabled: true,
          protocol: "anthropic-messages",
          baseUrl: "https://api.deepseek.com/anthropic",
          models: [
            "deepseek/deepseek-chat",
            "anthropic/claude-sonnet-4-5",
            "qwen/qwen3-coder",
          ],
          revision: 1,
        },
        {
          apiKey: secretV1,
          liveEnv,
          log: (line) => logs.push(line),
          nowIso: "2026-12-11T00:10:00.000Z",
        },
      );

      expect(first.created).toBe(true);
      expect(first.rotated).toBe(false);
      expect(first.hotApplied).toBe(true);
      expect(first.envWritten).toBe("HUB_CLAUDE_CORPDEEPSEEK_API_KEY");
      expect(first.apply).toEqual({
        strategy: "hot_env_and_next_turn",
        requiresRestart: false,
        reason: "claude_agent_sdk_env_hot_applied",
      });
      expect(first.provider).toEqual({
        id: "CorpDeepSeek",
        label: "Corp DeepSeek Anthropic",
        protocol: CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL,
        baseUrl: "https://api.deepseek.com/anthropic",
        models: [
          "deepseek/deepseek-chat",
          "anthropic/claude-sonnet-4-5",
          "qwen/qwen3-coder",
        ],
        defaultModel: "deepseek/deepseek-chat",
        secretKeyRef: "HUB_CLAUDE_CORPDEEPSEEK_API_KEY",
        revision: 1,
        appliedAt: "2026-12-11T00:10:00.000Z",
        credentialPresent: true,
        credentialSource: "secrets_env",
      });

      // Live env hot-updated immediately
      expect(liveEnv.ANTHROPIC_BASE_URL).toBe("https://api.deepseek.com/anthropic");
      expect(liveEnv.HUB_CLAUDE_CORPDEEPSEEK_API_KEY).toBe(secretV1);
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(secretV1);

      // Disk config.json preserves unrelated fields and NEVER contains plaintext secret
      const diskConfigRaw = readFileSync(claudeNodeConfigPath(dir), "utf8");
      expect(diskConfigRaw).not.toContain(secretV1);
      expect(diskConfigRaw).not.toContain("sk-legacy-plain-should-be-replaced");
      const diskConfig = JSON.parse(diskConfigRaw);
      expect(diskConfig.alias).toBe("claude-worker");
      expect(diskConfig.flags).toEqual({ timeout: 300_000 });
      expect(diskConfig.model).toBe("deepseek/deepseek-chat");
      expect(diskConfig.env).toEqual({
        HTTP_PROXY: "http://127.0.0.1:7890",
        FEISHU_APP_SECRET: { _envRef: "FEISHU_APP_SECRET" },
        ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
        ANTHROPIC_AUTH_TOKEN: { _envRef: "HUB_CLAUDE_CORPDEEPSEEK_API_KEY" },
      });

      // Disk permissions 0600 and no temp files leaked
      if (process.platform !== "win32") {
        expect(statSync(claudeNodeConfigPath(dir)).mode & 0o777).toBe(0o600);
        expect(statSync(secretsPath).mode & 0o777).toBe(0o600);
      }
      expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);

      // Unrelated secrets.env comment & entries preserved
      const secretsRaw = readFileSync(secretsPath, "utf8");
      expect(secretsRaw).toContain("# operator comment");
      expect(secretsRaw).toContain(`FEISHU_APP_SECRET="${unrelatedSecret}"`);

      // Verify agent-node startup path (`loadNodeSecrets` + `_envRef` resolution) resolves ANTHROPIC_AUTH_TOKEN cleanly
      const bootEnv: NodeJS.ProcessEnv = {};
      loadNodeSecrets(dir, bootEnv, { explicitConfigKeys: Object.keys(diskConfig.env) });
      expect(bootEnv.HUB_CLAUDE_CORPDEEPSEEK_API_KEY).toBe(secretV1);
      expect(bootEnv[diskConfig.env.ANTHROPIC_AUTH_TOKEN._envRef]).toBe(secretV1);
      // Verify hot-secrets.ts derived _envRef propagation targets ANTHROPIC_AUTH_TOKEN
      expect(collectDerivedEnvRefTargets(diskConfig.env, "HUB_CLAUDE_CORPDEEPSEEK_API_KEY")).toEqual([
        "ANTHROPIC_AUTH_TOKEN",
      ]);

      // 2. Hot-update: switch defaultModel & rotate API key
      const rotated = applyClaudeHubProvider(
        dir,
        {
          id: "CorpDeepSeek",
          label: "Corp DeepSeek Anthropic",
          enabled: true,
          protocol: "anthropic-messages",
          baseUrl: "https://api.deepseek.com/anthropic",
          models: [
            "deepseek/deepseek-chat",
            "anthropic/claude-sonnet-4-5",
            "qwen/qwen3-coder",
          ],
          revision: 2,
        },
        {
          defaultModel: "anthropic/claude-sonnet-4-5",
          apiKey: secretV2,
          liveEnv,
          log: (line) => logs.push(line),
          nowIso: "2026-12-11T00:15:00.000Z",
        },
      );

      expect(rotated.created).toBe(false);
      expect(rotated.rotated).toBe(true);
      expect(rotated.changedFields).toEqual(["model", "credential"]);
      expect(rotated.provider.defaultModel).toBe("anthropic/claude-sonnet-4-5");
      expect(rotated.provider.revision).toBe(2);
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(secretV2);
      expect(liveEnv.HUB_CLAUDE_CORPDEEPSEEK_API_KEY).toBe(secretV2);

      // Readback summary matches & contains zero secrets
      const readback = readClaudeHubProviderState(dir);
      expect(readback).toEqual(rotated.provider);

      // 3. Remove Hub Provider cleanly & prune orphaned HUB_CLAUDE_* env key
      const removed = removeClaudeHubProvider(dir, {
        removeOrphanedSecretEnv: true,
        liveEnv,
        log: (line) => logs.push(line),
      });
      expect(removed).toEqual({
        id: "CorpDeepSeek",
        removed: true,
        removedEnvNames: ["HUB_CLAUDE_CORPDEEPSEEK_API_KEY"],
        hotApplied: true,
      });
      expect(readClaudeHubProviderState(dir)).toBeNull();
      expect(readFileSync(secretsPath, "utf8")).not.toContain("HUB_CLAUDE_CORPDEEPSEEK_API_KEY");
      expect(readFileSync(secretsPath, "utf8")).toContain("FEISHU_APP_SECRET=");
      expect(liveEnv.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(liveEnv.HTTP_PROXY).toBe("http://127.0.0.1:7890");

      // Zero secret leakage across all return payloads and logs
      const allOutput = JSON.stringify([first, rotated, readback, removed, logs]);
      expect(allOutput).not.toContain(secretV1);
      expect(allOutput).not.toContain(secretV2);
      expect(allOutput).not.toContain(unrelatedSecret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Vault secretKeyRef mode uses vault-grants.json / memory_only with zero secrets.env disk write and fails closed when missing", () => {
    const dir = makeTempNodeDir("vault-ref");
    const vaultSecret = "sk-vault-kimi-secret-44332211";
    const memVaultSecret = "sk-vault-glm-memonly-77665544";
    const logs: string[] = [];

    try {
      seedNodeConfig(dir, {
        alias: "claude-vault-node",
        node_id: "n_vault_1",
        network_id: "net_vault_1",
        runtime: "claude-agent-sdk",
      });

      // 1. Missing Vault secret -> fail closed with vault_secret_missing BEFORE modifying config.json
      const beforeRaw = readFileSync(claudeNodeConfigPath(dir), "utf8");
      let caughtMissing: unknown;
      try {
        applyClaudeHubProvider(dir, {
          id: "KimiRelay",
          label: "Kimi Anthropic Relay",
          protocol: "anthropic-messages",
          baseUrl: "https://api.moonshot.cn/anthropic",
          models: ["moonshot/kimi-k2"],
          secretKeyRef: "KIMI_VAULT_KEY",
        });
      } catch (e) {
        caughtMissing = e;
      }
      expect(caughtMissing).toBeInstanceOf(ClaudeHubProviderError);
      expect((caughtMissing as ClaudeHubProviderError).code).toBe("vault_secret_missing");
      expect(readFileSync(claudeNodeConfigPath(dir), "utf8")).toBe(beforeRaw);
      expect(existsSync(claudeNodeSecretsPath(dir))).toBe(false);

      // 2. Seed disk 0600 vault-grants.json -> succeeds with zero secrets.env write!
      const grantsPath = join(dir, "vault-grants.json");
      writeFileSync(
        grantsPath,
        JSON.stringify({
          schema: 1,
          node_id: "n_vault_1",
          network_id: "net_vault_1",
          grants: {
            KIMI_VAULT_KEY: {
              grant_id: "g_1",
              vault_key: "KIMI_VAULT_KEY",
              version: 1,
              value: vaultSecret,
            },
          },
        }),
        { mode: 0o600 },
      );
      if (process.platform !== "win32") chmodSync(grantsPath, 0o600);

      const liveEnv: NodeJS.ProcessEnv = {};
      const applied = applyClaudeHubProvider(
        dir,
        {
          id: "KimiRelay",
          label: "Kimi Anthropic Relay",
          protocol: "anthropic-messages",
          baseUrl: "https://api.moonshot.cn/anthropic",
          models: ["moonshot/kimi-k2"],
          secretKeyRef: "KIMI_VAULT_KEY",
          revision: 3,
        },
        { liveEnv, log: (l) => logs.push(l) },
      );

      expect(applied.created).toBe(true);
      expect(applied.envWritten).toBeUndefined();
      expect(existsSync(claudeNodeSecretsPath(dir))).toBe(false);
      expect(applied.provider.credentialPresent).toBe(true);
      expect(applied.provider.credentialSource).toBe("vault_grant");
      expect(applied.provider.secretKeyRef).toBe("KIMI_VAULT_KEY");
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(vaultSecret);
      expect(readFileSync(claudeNodeConfigPath(dir), "utf8")).not.toContain(vaultSecret);

      // 3. Memory-only Vault grant works with ZERO disk secret persistence
      setMemoryVaultGrantsRecords(dir, {
        GLM_MEM_KEY: {
          grant_id: "g_2",
          vault_key: "GLM_MEM_KEY",
          version: 2,
          delivery_mode: "memory_only",
          value: memVaultSecret,
        },
      });
      const memApplied = applyClaudeHubProvider(
        dir,
        {
          id: "GlmRelay",
          label: "GLM Anthropic",
          protocol: "anthropic-messages",
          baseUrl: "https://open.bigmodel.cn/api/anthropic",
          models: ["zhipu/glm-4.6"],
          secretKeyRef: "GLM_MEM_KEY",
          revision: 4,
        },
        { liveEnv, log: (l) => logs.push(l) },
      );
      expect(memApplied.provider.credentialPresent).toBe(true);
      expect(memApplied.provider.credentialSource).toBe("vault_grant");
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(memVaultSecret);
      expect(existsSync(claudeNodeSecretsPath(dir))).toBe(false);
      expect(JSON.stringify([applied, memApplied, logs])).not.toContain(vaultSecret);
      expect(JSON.stringify([applied, memApplied, logs])).not.toContain(memVaultSecret);
    } finally {
      setMemoryVaultGrantsRecords(dir, {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects unsupported protocols, disabled providers, invalid URLs, reserved env names, and malformed slash models", () => {
    expect(isSupportedClaudeHubProviderProtocol("anthropic-messages")).toBe(true);
    expect(isSupportedClaudeHubProviderProtocol("openai-responses")).toBe(false);
    expect(isSupportedClaudeHubProviderProtocol("openai-chat-completions")).toBe(false);

    // Unsupported protocols -> explicit structured unsupported_protocol_for_runtime
    for (const proto of ["openai-responses", "openai-chat-completions", "gemini-native", ""]) {
      let err: unknown;
      try {
        mapHubProviderToClaudeAgentSdk({
          id: "OpenAiGw",
          label: "OpenAI Gateway",
          protocol: proto,
          baseUrl: "https://api.openai.com/v1",
          models: ["gpt-5.4"],
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ClaudeHubProviderError);
      expect((err as ClaudeHubProviderError).code).toBe("unsupported_protocol_for_runtime");
    }

    // Disabled provider -> hub_provider_disabled
    let disabledErr: unknown;
    try {
      mapHubProviderToClaudeAgentSdk({
        id: "DisabledAnthropic",
        label: "Disabled",
        enabled: false,
        protocol: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        models: ["claude-sonnet-4-5"],
      });
    } catch (e) {
      disabledErr = e;
    }
    expect(disabledErr).toBeInstanceOf(ClaudeHubProviderError);
    expect((disabledErr as ClaudeHubProviderError).code).toBe("hub_provider_disabled");

    // Valid & invalid slash-namespaced models
    for (const okModel of [
      "claude-sonnet-4-5",
      "anthropic/claude-sonnet-4-5",
      "deepseek/deepseek-chat",
      "qwen/qwen3-coder",
      "openrouter/anthropic/claude-3.7-sonnet:thinking",
    ]) {
      expect(isValidNamespacedModelId(okModel)).toBe(true);
    }
    for (const badModel of [
      "",
      "/anthropic/claude-sonnet-4-5",
      "anthropic/claude-sonnet-4-5/",
      "anthropic//claude-sonnet-4-5",
      "anthropic/../etc/passwd",
      "../claude",
      "anthropic/./claude",
      "anthropic/claude..v2",
      "anthropic/claude\nchat",
      "anthropic/claude\u0000",
      "anthropic/claude chat",
      "sk-secret1234567890",
    ]) {
      expect(isValidNamespacedModelId(badModel)).toBe(false);
      let err: unknown;
      try {
        mapHubProviderToClaudeAgentSdk({
          id: "BadModelProv",
          label: "Bad Model",
          protocol: "anthropic-messages",
          baseUrl: "https://api.example.com/anthropic",
          models: [badModel],
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ClaudeHubProviderError);
      expect((err as ClaudeHubProviderError).code).toBe("invalid_model_id");
    }

    // Invalid base URLs
    for (const badUrl of [
      "http://remote.example.com/anthropic",
      "https://user:pass@api.example.com/anthropic",
      "https://api.example.com/anthropic?api_key=sk-1234",
      "https://api.example.com/anthropic#frag",
      "file:///etc/passwd",
      "not-a-url",
    ]) {
      let err: unknown;
      try {
        mapHubProviderToClaudeAgentSdk({
          id: "BadUrlProv",
          label: "Bad URL",
          protocol: "anthropic-messages",
          baseUrl: badUrl,
          models: ["anthropic/claude-sonnet-4-5"],
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ClaudeHubProviderError);
      expect((err as ClaudeHubProviderError).code).toBe("invalid_base_url");
    }

    // Loopback http:// is allowed for local Anthropic-compatible proxies
    const localMapped = mapHubProviderToClaudeAgentSdk({
      id: "LocalProxy",
      label: "Local Proxy",
      protocol: "anthropic-messages",
      baseUrl: "http://127.0.0.1:8080/anthropic",
      models: ["anthropic/claude-sonnet-4-5"],
    });
    expect(localMapped.baseUrl).toBe("http://127.0.0.1:8080/anthropic");
    expect(localMapped.secretEnvKey).toBe(defaultClaudeHubProviderEnvName("LocalProxy"));

    // Reserved env names rejected
    for (const badEnv of ["PATH", "HOME", "LD_PRELOAD", "NODE_OPTIONS", "ANET_SECRET", "COMMHUB_TOKEN", "OPENCODE_KEY"]) {
      let err: unknown;
      try {
        mapHubProviderToClaudeAgentSdk({
          id: "ReservedEnv",
          label: "Reserved Env",
          protocol: "anthropic-messages",
          baseUrl: "https://api.example.com/anthropic",
          models: ["claude-sonnet-4-5"],
          secretKeyRef: badEnv,
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ClaudeHubProviderError);
      expect((err as ClaudeHubProviderError).code).toBe("reserved_env_name");
    }

    // Direct apiKey with secretKeyRef="ANTHROPIC_AUTH_TOKEN" remaps to distinct HUB_CLAUDE_* key
    // so loadNodeSecrets never skips it due to explicitConfigKeys shadowing.
    const remapped = mapHubProviderToClaudeAgentSdk(
      {
        id: "MiniMax",
        label: "MiniMax Anthropic",
        protocol: "anthropic-messages",
        baseUrl: "https://api.minimax.chat/anthropic",
        models: ["minimax/MiniMax-M1"],
        secretKeyRef: "ANTHROPIC_AUTH_TOKEN",
      },
      { hasDirectApiKey: true },
    );
    expect(remapped.secretEnvKey).toBe("HUB_CLAUDE_MINIMAX_API_KEY");
    expect(remapped.configPatch.env.ANTHROPIC_AUTH_TOKEN).toEqual({ _envRef: "HUB_CLAUDE_MINIMAX_API_KEY" });
  });

  test("rolls back secrets.env atomically when config.json write fails, leaves prior config & liveEnv intact, and redacts secret from error", () => {
    const dir = makeTempNodeDir("rollback");
    const oldSecret = "sk-ant-old-working-secret-111111";
    const newSecret = "sk-ant-new-failing-secret-999999";

    try {
      const initialConfig = {
        alias: "claude-rollback",
        runtime: "claude-agent-sdk",
        model: "claude-sonnet-4-5",
        env: {
          ANTHROPIC_BASE_URL: "https://old.example.com/anthropic",
          ANTHROPIC_AUTH_TOKEN: { _envRef: "HUB_CLAUDE_OLD_API_KEY" },
        },
        hubProvider: {
          id: "Old",
          label: "Old Working Provider",
          protocol: "anthropic-messages",
          baseUrl: "https://old.example.com/anthropic",
          models: ["claude-sonnet-4-5"],
          defaultModel: "claude-sonnet-4-5",
          secretKeyRef: "HUB_CLAUDE_OLD_API_KEY",
          revision: 1,
        },
      };
      seedNodeConfig(dir, initialConfig);
      const secretsPath = claudeNodeSecretsPath(dir);
      const initialSecretsRaw = `HUB_CLAUDE_OLD_API_KEY="${oldSecret}"\n`;
      writeFileSync(secretsPath, initialSecretsRaw, { mode: 0o600 });
      if (process.platform !== "win32") chmodSync(secretsPath, 0o600);

      const initialConfigRaw = readFileSync(claudeNodeConfigPath(dir), "utf8");
      const liveEnv: NodeJS.ProcessEnv = {
        ANTHROPIC_BASE_URL: "https://old.example.com/anthropic",
        HUB_CLAUDE_OLD_API_KEY: oldSecret,
        ANTHROPIC_AUTH_TOKEN: oldSecret,
      };

      let caught: unknown;
      try {
        applyClaudeHubProvider(
          dir,
          {
            id: "NewBroken",
            label: "New Broken Provider",
            protocol: "anthropic-messages",
            baseUrl: "https://new.example.com/anthropic",
            models: ["anthropic/claude-opus-4-6"],
            revision: 2,
          },
          {
            apiKey: newSecret,
            liveEnv,
            writeFileAtomic: (d, filePath, content, label) => {
              if (label === "config.json") {
                throw new Error(`ENOSPC writing config.json while handling ${newSecret}`);
              }
              writeStrictPrivateFileAtomic(d, filePath, content, label);
            },
          },
        );
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(ClaudeHubProviderError);
      const err = caught as ClaudeHubProviderError;
      expect(err.code).toBe("write_failed");
      // Secret MUST be redacted even if underlying write error echoed it
      expect(err.message).not.toContain(newSecret);
      expect(err.message).not.toContain(oldSecret);

      // Both config.json AND secrets.env MUST remain byte-identical to pre-failure state!
      expect(readFileSync(claudeNodeConfigPath(dir), "utf8")).toBe(initialConfigRaw);
      expect(readFileSync(secretsPath, "utf8")).toBe(initialSecretsRaw);
      // liveEnv MUST remain completely untouched!
      expect(liveEnv.ANTHROPIC_BASE_URL).toBe("https://old.example.com/anthropic");
      expect(liveEnv.ANTHROPIC_AUTH_TOKEN).toBe(oldSecret);
      expect(liveEnv.HUB_CLAUDE_NEWBROKEN_API_KEY).toBeUndefined();

      // Also test rollback when removing Hub provider fails on secrets.env write -> restores config.json!
      let removeErr: unknown;
      try {
        removeClaudeHubProvider(dir, {
          removeOrphanedSecretEnv: true,
          liveEnv,
          writeFileAtomic: (d, filePath, content, label) => {
            if (label === "secrets.env") {
              throw new Error(`EIO writing secrets.env with ${oldSecret}`);
            }
            writeStrictPrivateFileAtomic(d, filePath, content, label);
          },
        });
      } catch (e) {
        removeErr = e;
      }
      expect(removeErr).toBeInstanceOf(ClaudeHubProviderError);
      expect((removeErr as ClaudeHubProviderError).code).toBe("write_failed");
      expect((removeErr as ClaudeHubProviderError).message).not.toContain(oldSecret);
      expect(readFileSync(claudeNodeConfigPath(dir), "utf8")).toBe(initialConfigRaw);
      expect(readFileSync(secretsPath, "utf8")).toBe(initialSecretsRaw);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails closed on symlinked config.json / secrets.env and non-0600 file permissions", () => {
    const dir = makeTempNodeDir("unsafe-files");
    const decoy = join(tmpdir(), `claude-decoy-${process.pid}-${Date.now()}.json`);
    writeFileSync(decoy, "{}", { mode: 0o600 });
    try {
      // 1. Symlinked config.json -> unsafe_file
      symlinkSync(decoy, claudeNodeConfigPath(dir));
      let symErr: unknown;
      try {
        applyClaudeHubProvider(
          dir,
          {
            id: "SymTest",
            label: "Sym Test",
            protocol: "anthropic-messages",
            baseUrl: "https://api.anthropic.com",
            models: ["anthropic/claude-sonnet-4-5"],
          },
          { apiKey: "sk-ant-sym-secret-123456" },
        );
      } catch (e) {
        symErr = e;
      }
      expect(symErr).toBeInstanceOf(ClaudeHubProviderError);
      expect((symErr as ClaudeHubProviderError).code).toBe("unsafe_file");
      expect(existsSync(claudeNodeSecretsPath(dir))).toBe(false);

      // 2. Non-0600 config.json (0644) -> unsafe_file
      if (process.platform !== "win32") {
        rmSync(claudeNodeConfigPath(dir), { force: true });
        writeFileSync(claudeNodeConfigPath(dir), "{}\n", { mode: 0o644 });
        chmodSync(claudeNodeConfigPath(dir), 0o644);
        let modeErr: unknown;
        try {
          applyClaudeHubProvider(
            dir,
            {
              id: "ModeTest",
              label: "Mode Test",
              protocol: "anthropic-messages",
              baseUrl: "https://api.anthropic.com",
              models: ["anthropic/claude-sonnet-4-5"],
            },
            { apiKey: "sk-ant-mode-secret-123456" },
          );
        } catch (e) {
          modeErr = e;
        }
        expect(modeErr).toBeInstanceOf(ClaudeHubProviderError);
        expect((modeErr as ClaudeHubProviderError).code).toBe("unsafe_file");
        expect(existsSync(claudeNodeSecretsPath(dir))).toBe(false);
      }
    } finally {
      rmSync(decoy, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
