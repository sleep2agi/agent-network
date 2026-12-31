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
import {
  defaultCustomProviderEnvName,
  deleteCustomProvider,
  listCustomProviders,
  mapHubProviderToOpenCodeV2Custom,
  openCodeV2ConfigPath,
  openCodeV2DotEnvPath,
  OpenCodeV2CustomProviderError,
  upsertCustomProvider,
} from "./opencode-v2-custom-provider";
import { wireOpenCodeV2NativeProviders } from "./opencode-v2-native-provider";

function makeTempWorkDir(tag: string): string {
  const dir = join(tmpdir(), `oc-v2-custom-prov-${process.pid}-${Date.now()}-${tag}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

describe("#6075 OpenCode V2 custom Provider CRUD, 0600 atomicity & redaction", () => {
  test("creates, lists, updates, and deletes custom providers while preserving non-providers keys, unrelated .env entries, and 0600 permissions", () => {
    const dir = makeTempWorkDir("crud");
    try {
      // Seed existing opencode.json with non-providers fields and unrelated .env line
      const configPath = openCodeV2ConfigPath(dir);
      mkdirSync(join(dir, ".config", "opencode"), { recursive: true, mode: 0o700 });
      writeFileSync(
        configPath,
        JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          model: "openai/gpt-5.4",
          permission: { "*": "allow" },
          mcp: { commhub: { type: "remote", url: "http://127.0.0.1:9200/mcp" } },
          provider: { legacy: { options: {} } },
        }),
        { mode: 0o600 },
      );
      chmodSync(configPath, 0o600);

      const dotEnvPath = openCodeV2DotEnvPath(dir);
      writeFileSync(dotEnvPath, "# existing comment\nEXISTING_USER_VAR=keep-me\n", { mode: 0o600 });
      chmodSync(dotEnvPath, 0o600);

      expect(listCustomProviders(dir)).toEqual([]);

      const apiKey = "sk-custom-gateway-secret-999999";
      const bearerHeader = "Bearer sk-header-secret-888888";
      const xApiKeyHeader = "sk-xapikey-secret-777777";

      const created = upsertCustomProvider(dir, {
        id: "my-gateway",
        name: "My Gateway",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: "https://gateway.example.com/v1",
          timeout: 30_000,
          headerTimeout: 5_000,
          chunkTimeout: 15_000,
          transport: "sse",
        },
        headers: {
          Authorization: bearerHeader,
          "x-api-key": xApiKeyHeader,
          "x-org": "acme-corp",
        },
        models: [
          {
            modelID: "deepseek-r1",
            name: "DeepSeek R1",
            capabilities: {
              temperature: true,
              reasoning: true,
              toolcall: true,
              input: { text: true, image: true },
              output: { text: true },
            },
            variants: {
              low: { reasoningEffort: "low" },
              high: { reasoningEffort: "high" },
            },
            limit: { context: 128_000, output: 16_384 },
            cost: { input: 0.55, output: 2.19, cacheRead: 0.14 },
          },
          {
            modelID: "legacy-model",
            disabled: true,
          },
        ],
        apiKey,
      });

      expect(created.created).toBe(true);
      expect(created.envWritten).toBe("CUSTOM_MY_GATEWAY_API_KEY");
      expect(created.apply).toEqual({
        strategy: "controlled_restart",
        requiresRestart: true,
        reason: "opencode_inline_config_and_env_loaded_at_start",
        refreshAction: "refresh_catalog_after_restart",
      });
      expect(created.provider).toEqual({
        id: "my-gateway",
        name: "My Gateway",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: "https://gateway.example.com/v1",
          timeout: 30_000,
          headerTimeout: 5_000,
          chunkTimeout: 15_000,
          transport: "sse",
        },
        headerKeys: ["Authorization", "x-api-key", "x-org"],
        envNames: ["CUSTOM_MY_GATEWAY_API_KEY"],
        credentialPresent: true,
        models: [
          {
            modelID: "deepseek-r1",
            name: "DeepSeek R1",
            capabilities: {
              temperature: true,
              reasoning: true,
              toolcall: true,
              input: { text: true, image: true },
              output: { text: true },
            },
            variants: ["high", "low"],
            limit: { context: 128_000, output: 16_384 },
            cost: { input: 0.55, output: 2.19, cacheRead: 0.14 },
          },
          {
            modelID: "legacy-model",
            name: "legacy-model",
            disabled: true,
          },
        ],
      });

      // Verify zero secret leakage in both upsert response and listCustomProviders readback
      const listed = listCustomProviders(dir);
      expect(listed).toEqual([created.provider]);
      for (const serialized of [JSON.stringify(created), JSON.stringify(listed)]) {
        expect(serialized).not.toContain(apiKey);
        expect(serialized).not.toContain(bearerHeader);
        expect(serialized).not.toContain(xApiKeyHeader);
        expect(serialized).not.toContain("acme-corp");
        expect(serialized).not.toContain("keep-me");
      }

      // Verify 0600 permissions, no temp files left behind, and preserved non-providers keys
      if (process.platform !== "win32") {
        expect(statSync(configPath).mode & 0o777).toBe(0o600);
        expect(statSync(dotEnvPath).mode & 0o777).toBe(0o600);
      }
      expect(readdirSync(join(dir, ".config", "opencode")).filter((f) => f.includes(".tmp-"))).toEqual([]);
      expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);

      const diskDoc = JSON.parse(readFileSync(configPath, "utf8"));
      expect(diskDoc.model).toBe("openai/gpt-5.4");
      expect(diskDoc.permission).toEqual({ "*": "allow" });
      expect(diskDoc.mcp.commhub.url).toBe("http://127.0.0.1:9200/mcp");
      expect(diskDoc.provider.legacy).toEqual({ options: {} });
      expect(readFileSync(configPath, "utf8")).not.toContain(apiKey);

      const dotEnvText = readFileSync(dotEnvPath, "utf8");
      expect(dotEnvText).toContain("# existing comment");
      expect(dotEnvText).toContain("EXISTING_USER_VAR=keep-me");
      expect(dotEnvText).toContain(`CUSTOM_MY_GATEWAY_API_KEY=${apiKey}`);

      // Update existing provider without resending apiKey -> preserves existing env reference & credentialPresent=true
      const updated = upsertCustomProvider(dir, {
        id: "my-gateway",
        name: "My Gateway Renamed",
        package: "@opencode/ai/providers/openai-compatible/responses",
        settings: { baseURL: "http://127.0.0.1:11434/v1", timeout: false },
        models: { "local-qwen": { name: "Local Qwen" } },
      });
      expect(updated.created).toBe(false);
      expect(updated.envWritten).toBeUndefined();
      expect(updated.provider.name).toBe("My Gateway Renamed");
      expect(updated.provider.envNames).toEqual(["CUSTOM_MY_GATEWAY_API_KEY"]);
      expect(updated.provider.credentialPresent).toBe(true);
      expect(updated.provider.settings).toEqual({ baseURL: "http://127.0.0.1:11434/v1", timeout: false });

      // Add a second provider sharing a user-managed env var
      upsertCustomProvider(dir, {
        id: "second-gw",
        name: "Second GW",
        package: "@opencode/ai/providers/anthropic",
        settings: { baseURL: "https://anthropic-proxy.example.com" },
        env: ["EXISTING_USER_VAR"],
        models: { "claude-sonnet-4-6": { name: "Claude Sonnet 4.6" } },
      });
      expect(listCustomProviders(dir).map((p) => p.id)).toEqual(["my-gateway", "second-gw"]);

      // Delete first provider with removeOrphanedEnv -> prunes CUSTOM_MY_GATEWAY_API_KEY, keeps EXISTING_USER_VAR & second-gw
      const del1 = deleteCustomProvider(dir, "my-gateway", { removeOrphanedEnv: true });
      expect(del1.deleted).toBe(true);
      expect(del1.removedEnvNames).toEqual(["CUSTOM_MY_GATEWAY_API_KEY"]);
      expect(readFileSync(dotEnvPath, "utf8")).not.toContain("CUSTOM_MY_GATEWAY_API_KEY");
      expect(readFileSync(dotEnvPath, "utf8")).toContain("EXISTING_USER_VAR=keep-me");
      expect(listCustomProviders(dir).map((p) => p.id)).toEqual(["second-gw"]);

      // Delete second provider -> removes `providers` key cleanly while keeping non-providers keys & non-CUSTOM env var
      const del2 = deleteCustomProvider(dir, "second-gw", { removeOrphanedEnv: true });
      expect(del2.removedEnvNames).toEqual([]);
      expect(readFileSync(dotEnvPath, "utf8")).toContain("EXISTING_USER_VAR=keep-me");
      const finalDoc = JSON.parse(readFileSync(configPath, "utf8"));
      expect(finalDoc.providers).toBeUndefined();
      expect(finalDoc.model).toBe("openai/gpt-5.4");
      expect(listCustomProviders(dir)).toEqual([]);

      // Deleting non-existent provider fails cleanly with not_found
      expect(() => deleteCustomProvider(dir, "missing")).toThrow(OpenCodeV2CustomProviderError);
      try {
        deleteCustomProvider(dir, "missing");
      } catch (err) {
        expect((err as OpenCodeV2CustomProviderError).code).toBe("not_found");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails closed on symlinked config/.env, loose file mode (0644), reserved env vars, bad baseURL, unpinned package and secret-bearing variants", () => {
    const dir = makeTempWorkDir("security");
    try {
      // 1. Symlinked opencode.json refused without touching target
      const decoy = join(dir, "decoy.json");
      writeFileSync(decoy, JSON.stringify({ untouched: true }), { mode: 0o600 });
      mkdirSync(join(dir, ".config", "opencode"), { recursive: true, mode: 0o700 });
      symlinkSync(decoy, openCodeV2ConfigPath(dir));
      expect(() => listCustomProviders(dir)).toThrow(/regular private file/);
      expect(() =>
        upsertCustomProvider(dir, {
          id: "test-gw",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "https://api.example.com/v1" },
          models: { m1: {} },
        }),
      ).toThrow(/regular private file/);
      expect(JSON.parse(readFileSync(decoy, "utf8"))).toEqual({ untouched: true });
      rmSync(openCodeV2ConfigPath(dir));

      // 2. Non-0600 opencode.json refused (POSIX)
      if (process.platform !== "win32") {
        writeFileSync(openCodeV2ConfigPath(dir), "{}", { mode: 0o644 });
        chmodSync(openCodeV2ConfigPath(dir), 0o644);
        expect(() => listCustomProviders(dir)).toThrow(/mode 0600/);
        expect(() =>
          upsertCustomProvider(dir, {
            id: "test-gw",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "https://api.example.com/v1" },
            models: { m1: {} },
          }),
        ).toThrow(/mode 0600/);
        rmSync(openCodeV2ConfigPath(dir));

        // Non-0600 .env refused
        writeFileSync(openCodeV2DotEnvPath(dir), "FOO=bar\n", { mode: 0o644 });
        chmodSync(openCodeV2DotEnvPath(dir), 0o644);
        expect(() =>
          upsertCustomProvider(dir, {
            id: "test-gw",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "https://api.example.com/v1" },
            apiKey: "sk-never-write-to-loose-dotenv-1234",
            models: { m1: {} },
          }),
        ).toThrow(/mode 0600/);
        rmSync(openCodeV2DotEnvPath(dir));
      }

      // 3. Symlinked .env refused
      const envDecoy = join(dir, "env-decoy");
      writeFileSync(envDecoy, "SAFE=1\n", { mode: 0o600 });
      symlinkSync(envDecoy, openCodeV2DotEnvPath(dir));
      expect(() =>
        upsertCustomProvider(dir, {
          id: "test-gw",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "https://api.example.com/v1" },
          apiKey: "sk-never-overwrite-symlink-1234",
          models: { m1: {} },
        }),
      ).toThrow(/regular private file/);
      expect(readFileSync(envDecoy, "utf8")).toBe("SAFE=1\n");
      rmSync(openCodeV2DotEnvPath(dir));

      // 4. Reserved env keys and blocked prefixes refused
      for (const badEnv of ["PATH", "HOME", "NODE_OPTIONS", "ANET_SECRET", "COMMHUB_TOKEN", "OPENCODE_CONFIG_CONTENT"]) {
        expect(() =>
          upsertCustomProvider(dir, {
            id: "test-gw",
            env: [badEnv],
            models: { m1: {} },
          }),
        ).toThrow(/reserved/);
      }

      // 5. Invalid baseURLs refused without echoing apiKey in error
      const secretKey = "sk-do-not-echo-in-error-99999";
      for (const badUrl of [
        "http://api.example.com/v1",
        "https://user:pass@api.example.com/v1",
        "https://api.example.com/v1?api_key=abc",
        "ftp://api.example.com/v1",
        "https://api.example.com/v1\nX-Inject: 1",
      ]) {
        let caught: OpenCodeV2CustomProviderError | null = null;
        try {
          upsertCustomProvider(dir, {
            id: "test-gw",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: badUrl },
            apiKey: secretKey,
            models: { m1: {} },
          });
        } catch (err) {
          caught = err as OpenCodeV2CustomProviderError;
        }
        expect(caught).toBeInstanceOf(OpenCodeV2CustomProviderError);
        expect(caught?.code).toBe("invalid_base_url");
        expect(caught?.message).not.toContain(secretKey);
      }

      // 6. Unpinned package refused
      for (const badPkg of ["file:///tmp/evil.js", "@evil/provider", "../local-provider"]) {
        expect(() =>
          upsertCustomProvider(dir, {
            id: "test-gw",
            package: badPkg,
            models: { m1: {} },
          }),
        ).toThrow(/pinned OpenCode V2 native package/);
      }

      // 7. Disallowed secret-bearing variant keys refused
      expect(() =>
        upsertCustomProvider(dir, {
          id: "test-gw",
          package: "@opencode/ai/providers/openai-compatible",
          models: {
            m1: { variants: { high: { apiKey: "sk-leak" } } },
          },
        }),
      ).toThrow(/disallowed variant key/);

      // Ensure failed writes never created opencode.json
      expect(existsSync(openCodeV2ConfigPath(dir))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#6075 mapHubProviderToOpenCodeV2Custom lossless mapping & runtime wiring round-trip", () => {
  test("maps all 3 Hub provider protocols losslessly and passes wireOpenCodeV2NativeProviders", () => {
    const dir = makeTempWorkDir("hub-map");
    try {
      const cases = [
        {
          hub: {
            id: "Corp-Responses",
            label: "Corp Responses",
            enabled: true,
            protocol: "openai-responses" as const,
            baseUrl: "https://responses.corp.example/v1",
            models: ["gpt-5.4", "gpt-5.4-mini"],
            secretKeyRef: "CORP_RESPONSES_KEY",
          },
          expectedId: "corp-responses",
          expectedPkg: "@opencode/ai/providers/openai/responses",
          expectedEnv: "CORP_RESPONSES_KEY",
          secret: "sk-hub-responses-secret-111",
        },
        {
          hub: {
            id: "corp-chat",
            label: "Corp Chat Completions",
            enabled: true,
            protocol: "openai-chat-completions" as const,
            baseUrl: "https://chat.corp.example/v1",
            models: ["deepseek-chat", "qwen-max"],
          },
          expectedId: "corp-chat",
          expectedPkg: "@opencode/ai/providers/openai-compatible",
          expectedEnv: defaultCustomProviderEnvName("corp-chat"),
          secret: "sk-hub-chat-secret-222",
        },
        {
          hub: {
            id: "corp-claude",
            label: "Corp Anthropic Proxy",
            enabled: true,
            protocol: "anthropic-messages" as const,
            baseUrl: "https://claude.corp.example/v1",
            models: ["claude-sonnet-4-6", "claude-opus-4-6"],
            secretKeyRef: "CORP_CLAUDE_KEY",
          },
          expectedId: "corp-claude",
          expectedPkg: "@opencode/ai/providers/anthropic",
          expectedEnv: "CORP_CLAUDE_KEY",
          secret: "sk-hub-claude-secret-333",
        },
      ];

      const parentEnv: NodeJS.ProcessEnv = {};
      const configEnvKeys: string[] = [];

      for (const c of cases) {
        const gateway = "https://gateway.example/anthropic";
        for (const baseUrl of [gateway, gateway + "/", gateway + "///", gateway + "/v1/"]) {
          const expected = c.hub.protocol === "anthropic-messages" ? gateway + "/v1" : baseUrl;
          const mapped = mapHubProviderToOpenCodeV2Custom({ ...c.hub, baseUrl });
          expect(mapped.input.settings?.baseURL).toBe(expected);
          expect(mapped.provider.settings?.baseURL).toBe(expected);
        }
        const mapped = mapHubProviderToOpenCodeV2Custom(c.hub);
        expect(mapped.id).toBe(c.expectedId);
        expect(mapped.envName).toBe(c.expectedEnv);
        expect(mapped.provider).toEqual({
          name: c.hub.label,
          package: c.expectedPkg,
          settings: { baseURL: c.hub.baseUrl },
          models: Object.fromEntries(c.hub.models.map((m) => [m, { name: m }])),
          env: [c.expectedEnv],
        });

        const res = upsertCustomProvider(dir, { ...mapped.input, apiKey: c.secret });
        expect(res.provider.credentialPresent).toBe(true);
        expect(JSON.stringify(res)).not.toContain(c.secret);
        parentEnv[c.expectedEnv] = c.secret;
        configEnvKeys.push(c.expectedEnv);
      }

      // End-to-end compatibility check against `wireOpenCodeV2NativeProviders`!
      // Both with configEnvKeys/parentEnv AND real-world zero-configEnvKeys mode
      // where credentials live solely in `0600` `<workDir>/.env` (#7040).
      const childEnvFromDotEnv: NodeJS.ProcessEnv = {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { "*": "allow" } }),
      };
      const wiredFromDotEnv = wireOpenCodeV2NativeProviders(childEnvFromDotEnv, {
        workDir: dir,
        parentEnv: {},
        configEnvKeys: [],
      });
      expect(wiredFromDotEnv.wiredProviders.sort()).toEqual(["corp-chat", "corp-claude", "corp-responses"]);
      expect(wiredFromDotEnv.skippedProviders).toEqual([]);
      expect(wiredFromDotEnv.declaredCredentialEnvNames).toEqual([
        "CORP_CLAUDE_KEY",
        "CORP_RESPONSES_KEY",
        "CUSTOM_CORP_CHAT_API_KEY",
      ]);
      expect(childEnvFromDotEnv.CORP_RESPONSES_KEY).toBe("sk-hub-responses-secret-111");
      expect(childEnvFromDotEnv.CUSTOM_CORP_CHAT_API_KEY).toBe("sk-hub-chat-secret-222");
      expect(childEnvFromDotEnv.CORP_CLAUDE_KEY).toBe("sk-hub-claude-secret-333");
      expect(childEnvFromDotEnv.OPENCODE_CONFIG_CONTENT).not.toContain("sk-hub-");

      const childEnv: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { "*": "allow" } }) };
      const wired = wireOpenCodeV2NativeProviders(childEnv, {
        workDir: dir,
        parentEnv,
        configEnvKeys,
      });
      expect(wired.wiredProviders.sort()).toEqual(["corp-chat", "corp-claude", "corp-responses"]);
      expect(wired.skippedProviders).toEqual([]);
      expect(childEnv.CORP_RESPONSES_KEY).toBe("sk-hub-responses-secret-111");
      expect(childEnv.CUSTOM_CORP_CHAT_API_KEY).toBe("sk-hub-chat-secret-222");
      expect(childEnv.CORP_CLAUDE_KEY).toBe("sk-hub-claude-secret-333");
      expect(childEnv.OPENCODE_CONFIG_CONTENT).not.toContain("sk-hub-");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#6099 supports slash-namespaced models in custom & Hub provider mapping while rejecting malformed paths and control chars", () => {
    const dir = makeTempWorkDir("slash-models");
    const secret = "sk-openrouter-slash-secret-887766";
    try {
      const validSlashModels = [
        "anthropic/claude-sonnet-4-5",
        "deepseek/deepseek-chat",
        "qwen/qwen3-coder",
        "openrouter/anthropic/claude-3.7-sonnet:thinking",
      ];

      // 1. mapHubProviderToOpenCodeV2Custom + upsertCustomProvider + wireOpenCodeV2NativeProviders
      const mapped = mapHubProviderToOpenCodeV2Custom({
        id: "openrouter-gw",
        label: "OpenRouter Gateway",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://openrouter.ai/api/v1",
        models: validSlashModels,
        secretKeyRef: "OPENROUTER_API_KEY",
      });
      expect(Object.keys(mapped.provider.models ?? {})).toEqual(validSlashModels);

      const saved = upsertCustomProvider(dir, { ...mapped.input, apiKey: secret });
      expect(saved.provider.models.map((m) => m.modelID)).toEqual(validSlashModels);
      expect(listCustomProviders(dir)[0]?.models.map((m) => m.modelID)).toEqual(validSlashModels);
      expect(JSON.stringify(saved)).not.toContain(secret);

      const childEnv: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: JSON.stringify({}) };
      const wired = wireOpenCodeV2NativeProviders(childEnv, {
        workDir: dir,
        parentEnv: { OPENROUTER_API_KEY: secret },
        configEnvKeys: ["OPENROUTER_API_KEY"],
      });
      expect(wired.wiredProviders).toEqual(["openrouter-gw"]);
      expect(wired.skippedProviders).toEqual([]);

      // 2. Reject leading/trailing '/', consecutive '//', '..', '.' segment, control chars, and secret shapes
      const badModels = [
        "/anthropic/claude-sonnet-4-5",
        "anthropic/claude-sonnet-4-5/",
        "anthropic//claude-sonnet-4-5",
        "anthropic/../etc",
        "../claude",
        "anthropic/./claude",
        "anthropic/claude..v2",
        "anthropic/claude\nchat",
        "anthropic/claude\u0000",
        "sk-secret-model-123456",
      ];
      for (const badModel of badModels) {
        expect(() =>
          mapHubProviderToOpenCodeV2Custom({
            id: "bad-slash",
            label: "Bad Slash",
            protocol: "openai-chat-completions",
            baseUrl: "https://openrouter.ai/api/v1",
            models: [badModel],
          }),
        ).toThrow(OpenCodeV2CustomProviderError);

        let upsertErr: unknown;
        try {
          upsertCustomProvider(dir, {
            id: "bad-slash",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "https://openrouter.ai/api/v1" },
            models: [{ modelID: badModel, name: "Bad" }],
          });
        } catch (e) {
          upsertErr = e;
        }
        expect(upsertErr).toBeInstanceOf(OpenCodeV2CustomProviderError);
        expect((upsertErr as OpenCodeV2CustomProviderError).code).toBe("invalid_models");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#15 MiniMax effort encoding", () => {
  const targets = ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash"];
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  const body = (effort: string) => ({ thinking: { type: "adaptive" }, output_config: { effort } });
  const variants = efforts.map(id => ({ id, body: body(id) }));
  const hub = {
    id: "mm-gateway", label: "MiniMax", protocol: "anthropic-messages" as const,
    baseUrl: "https://gateway.example/anthropic", models: [...targets, "MiniMax-M3", "DeepSeek-Flash"],
  };

  test("Hub mapping, private config, safe readback and inline config agree", () => {
    const dir = makeTempWorkDir("mm");
    try {
      const mapped = mapHubProviderToOpenCodeV2Custom(hub);
      const saved = upsertCustomProvider(dir, mapped.input);
      const disk = JSON.parse(readFileSync(openCodeV2ConfigPath(dir), "utf8")).providers[hub.id];
      expect(disk).toEqual(mapped.provider);
      expect(listCustomProviders(dir)).toEqual([saved.provider]);
      const child: NodeJS.ProcessEnv = {};
      wireOpenCodeV2NativeProviders(child, { workDir: dir, parentEnv: { [mapped.envName]: "fixture" }, configEnvKeys: [mapped.envName] });
      expect(JSON.parse(child.OPENCODE_CONFIG_CONTENT!).providers[hub.id]).toEqual(disk);
      for (const model of targets) {
        expect(disk.models[model]).toEqual({ name: model, body: body("max"), variants });
        expect(saved.provider.models.find(m => m.modelID === model)?.variants).toEqual([...efforts].sort());
      }
      for (const model of ["MiniMax-M3", "DeepSeek-Flash"]) expect(disk.models[model]).toEqual({ name: model });
      const other = mapHubProviderToOpenCodeV2Custom({ ...hub, protocol: "openai-chat-completions" });
      expect(other.provider.models?.[targets[0]]).toEqual({ name: targets[0] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("native catalog with no Hub providers gets only model overrides; unrelated models stay untouched", () => {
    const dir = makeTempWorkDir("catalog");
    try {
      const opts = { workDir: dir, configEnvKeys: [], parentEnv: {} };
      const child = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "minimax/MiniMax-M4" }) };
      expect(wireOpenCodeV2NativeProviders(child, opts).wiredProviders).toEqual([]);
      expect(JSON.parse(child.OPENCODE_CONFIG_CONTENT).providers).toEqual({
        minimax: { models: Object.fromEntries(targets.map(id => [id, { body: body("max"), variants }])) },
      });
      expect(existsSync(openCodeV2ConfigPath(dir))).toBe(false);
      const existing = {
        name: "Keep", settings: { baseURL: hub.baseUrl }, models: {
          "MiniMax-M4": { limit: { context: 10000 }, variants: [], body: { output_config: { format: "text" } } },
          "MiniMax-M3": { variants: [{ id: "thinking" }] },
          "MiniMax-M3.1-Flash": { disabled: true },
        },
      };
      child.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: "minimax/MiniMax-M4", providers: { minimax: existing } });
      wireOpenCodeV2NativeProviders(child, opts);
      const result = JSON.parse(child.OPENCODE_CONFIG_CONTENT).providers.minimax;
      expect(result.settings).toEqual(existing.settings);
      expect(result.models["MiniMax-M3"]).toEqual(existing.models["MiniMax-M3"]);
      expect(result.models["MiniMax-M3.1-Flash"]).toEqual({ disabled: true });
      expect(result.models["MiniMax-M4"].limit.context).toBe(10000);
      expect(result.models["MiniMax-M4"].body.output_config).toEqual({ format: "text", effort: "max" });
      expect(result.models["MiniMax-M4"].variants).toEqual(variants);
      for (const model of ["minimax/MiniMax-M3", "other/MiniMax-M4"]) {
        child.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model });
        wireOpenCodeV2NativeProviders(child, opts);
        expect(JSON.parse(child.OPENCODE_CONFIG_CONTENT)).toEqual({ model });
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("missing credentials never resurrect a skipped MiniMax provider", () => {
    const dir = makeTempWorkDir("revoked");
    try {
      const mapped = mapHubProviderToOpenCodeV2Custom({ ...hub, id: "minimax" });
      upsertCustomProvider(dir, mapped.input);
      const child = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "minimax/MiniMax-M4" }) };
      const result = wireOpenCodeV2NativeProviders(child, {
        workDir: dir, parentEnv: {}, configEnvKeys: [mapped.envName], allowMissingCredentials: true,
      });
      expect(result.skippedProviders[0].providerId).toBe("minimax");
      expect(JSON.parse(child.OPENCODE_CONFIG_CONTENT).providers).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("legacy Hub maps encode as V2 arrays and never accept arbitrary request bodies", () => {
    const dir = makeTempWorkDir("legacy-map");
    try {
      const input = { id: "other", models: { simple: { variants: { high: { reasoningEffort: "high" } } } } };
      upsertCustomProvider(dir, input);
      const file = openCodeV2ConfigPath(dir);
      const disk = JSON.parse(readFileSync(file, "utf8"));
      expect(disk.providers.other.models.simple.variants).toEqual([{ id: "high", settings: { reasoningEffort: "high" } }]);
      disk.providers.other.models = input.models;
      writeFileSync(file, JSON.stringify(disk));
      expect(listCustomProviders(dir)[0].models[0].variants).toEqual(["high"]);
      expect(() => upsertCustomProvider(dir, { id: "other", models: {
        simple: { variants: { high: { body: "unsafe" } } },
      } })).toThrow(/disallowed variant key/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// Use the pinned native CLI and an isolated loopback Anthropic endpoint.
// Never forward the runner's provider credentials or contact a live model.
test.skipIf(!process.env.ANET_OPENCODE_V2_BIN)("#15 native V2 catalog, session readback and Anthropic wire effort", async () => {
  const { openVettedOpenCodeV2Copresence } = await import("./opencode-copresence/v2-session");
  const { OPENCODE_V2_BACKEND } = await import("./opencode-backend");
  const { opencodeModelEffectiveSnapshot } = await import("../opencode-model-effective");
  const dir = makeTempWorkDir("wire");
  const calls: Array<{ model: string; thinking?: string; effort?: string }> = [];
  const mock = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/messages") return new Response(null, { status: 404 });
      const body = await req.json() as any;
      calls.push({ model: body.model, thinking: body.thinking?.type, effort: body.output_config?.effort });
      // End the request deterministically without a streaming model or retries.
      return Response.json({ type: "error", error: { type: "invalid_request_error", message: "wire probe complete" } }, { status: 400 });
    },
  });
  let session: Awaited<ReturnType<typeof openVettedOpenCodeV2Copresence>> | undefined;
  try {
    const models = ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash"];
    const mapped = mapHubProviderToOpenCodeV2Custom({
      id: "mm-probe", label: "Probe", protocol: "anthropic-messages",
      baseUrl: `http://127.0.0.1:${mock.port}`, models,
    });
    upsertCustomProvider(dir, { ...mapped.input, apiKey: crypto.randomUUID() });
    const env: NodeJS.ProcessEnv = { HOME: dir, PATH: process.env.PATH };
    wireOpenCodeV2NativeProviders(env, { workDir: dir, parentEnv: {}, configEnvKeys: [] });
    const noTmux = () => { throw Error("no tmux in wire test"); };
    session = await openVettedOpenCodeV2Copresence({
      binary: process.env.ANET_OPENCODE_V2_BIN!, backend: OPENCODE_V2_BACKEND, cwd: dir, workDir: dir,
      model: mapped.id + "/" + models[0], env, tmuxRunner: noTmux, tmuxRespawn: noTmux,
    });
    const deadline = Date.now() + 15000;
    while (!await session.variantConfigReadback!() && Date.now() < deadline) await Bun.sleep(200);
    expect(session.variantConfigCapable).toBe(true);
    for (const [index, variant] of [null, "low", "medium", "high", "xhigh", "max"].entries()) {
      const id = models[index % models.length];
      if (variant) await session.setSelectedModelAndVariant!(mapped.id + "/" + id, variant);
      const variantReadback = await session.variantConfigReadback!();
      expect(variantReadback).toMatchObject({ providerID: mapped.id, id, variant: variant ?? "default" });
      expect(opencodeModelEffectiveSnapshot({
        variantReadback, variantRunning: session.isRunning, sessionModel: undefined, sessionRunning: true,
      })).toEqual({ model_effective: mapped.id + "/" + id, modelVariant: variant });
      calls.length = 0;
      await expect(session.submit("wire probe", 12000)).rejects.toThrow("wire probe complete");
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call).toEqual({ model: id, thinking: "adaptive", effort: variant ?? "max" });
    }
  } finally {
    await session?.close();
    mock.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);
