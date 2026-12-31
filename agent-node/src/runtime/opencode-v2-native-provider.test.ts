import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mapHubProviderToOpenCodeV2Custom,
  openCodeV2DotEnvPath,
  upsertCustomProvider,
} from "./opencode-v2-custom-provider";
import {
  formatSkippedProviderTurnError,
  unavailableModelsForSkippedProviders,
  wireOpenCodeV2NativeProviders,
} from "./opencode-v2-native-provider";

const SECRET = "sk-test-provider-value";

function writeConfig(dir: string, body: unknown): void {
  const configDir = join(dir, ".config", "opencode");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const path = join(configDir, "opencode.json");
  writeFileSync(path, JSON.stringify(body), { mode: 0o600 });
  chmodSync(path, 0o600);
}

describe("OpenCode V2 native provider passthrough", () => {
  test("merges providers into the inline config and copies only the named env", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-ok`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    try {
      const legacy = {
        package: "@opencode/ai/providers/openai-compatible/responses",
        settings: { baseURL: "https://gateway.example/v1" },
        env: ["DEEPSEEK_API_KEY"],
        models: { sample: { name: "Sample" } },
      };
      writeConfig(dir, {
        providers: {
          legacy,
          deepseek: {
            name: "DeepSeek",
            env: ["DEEPSEEK_API_KEY"],
            models: { "deepseek-v4-flash": { name: "deepseek-v4-flash" } },
          },
        },
      });
      const child: NodeJS.ProcessEnv = {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { "*": "allow" }, model: "deepseek/deepseek-v4-flash" }),
      };
      wireOpenCodeV2NativeProviders(child, {
        workDir: dir,
        parentEnv: {
          DEEPSEEK_API_KEY: SECRET,
          ANET_NODE_MARKER: "not-forwarded",
          OTHER_API_KEY: "also-not-forwarded",
        },
        configEnvKeys: ["DEEPSEEK_API_KEY"],
      });
      expect(child.DEEPSEEK_API_KEY).toBe(SECRET);
      expect(child.ANET_NODE_MARKER).toBeUndefined();
      expect(child.OTHER_API_KEY).toBeUndefined();
      const inline = JSON.parse(child.OPENCODE_CONFIG_CONTENT!);
      expect(inline.providers.legacy).toEqual({ ...legacy, package: "@opencode/ai/providers/openai/responses" });
      const saved = JSON.parse(readFileSync(join(dir, ".config", "opencode", "opencode.json"), "utf8"));
      expect(saved.providers.legacy).toEqual(legacy);
      expect(inline.providers.deepseek.env).toEqual(["DEEPSEEK_API_KEY"]);
      expect(inline.model).toBe("deepseek/deepseek-v4-flash");
      expect(child.OPENCODE_CONFIG_CONTENT).not.toContain(SECRET);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a planted env name outside config.json fails closed without printing a value", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-plant`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    try {
      writeConfig(dir, { providers: { custom: { env: ["ANET_SECRET"] } } });
      const child: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
      expect(() => wireOpenCodeV2NativeProviders(child, {
        workDir: dir,
        parentEnv: { ANET_SECRET: SECRET },
        configEnvKeys: ["ANET_SECRET"],
      })).toThrow(/reserved/);
      expect(child.ANET_SECRET).toBeUndefined();

      writeConfig(dir, { providers: { custom: { env: ["GATEWAY_API_KEY"] } } });
      try {
        wireOpenCodeV2NativeProviders(child, {
          workDir: dir,
          parentEnv: { GATEWAY_API_KEY: SECRET },
          configEnvKeys: [],
        });
        throw new Error("expected refusal");
      } catch (error) {
        expect((error as Error).message).toContain("not a config.json env key");
        expect((error as Error).message).not.toContain(SECRET);
      }
      expect(child.GATEWAY_API_KEY).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a non-native package is refused", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-pkg`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    try {
      writeConfig(dir, {
        providers: { custom: { package: "file:///tmp/provider.js", env: ["GATEWAY_API_KEY"] } },
      });
      expect(() => wireOpenCodeV2NativeProviders({ OPENCODE_CONFIG_CONTENT: "{}" }, {
        workDir: dir,
        parentEnv: { GATEWAY_API_KEY: SECRET },
        configEnvKeys: ["GATEWAY_API_KEY"],
      })).toThrow(/pinned native package/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no providers key does not copy parent credentials", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-none`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    try {
      writeConfig(dir, { provider: { anthropic: { options: {} } } });
      const child: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
      wireOpenCodeV2NativeProviders(child, {
        workDir: dir,
        parentEnv: { DEEPSEEK_API_KEY: SECRET },
        configEnvKeys: ["DEEPSEEK_API_KEY"],
      });
      expect(child.DEEPSEEK_API_KEY).toBeUndefined();
      expect(JSON.parse(child.OPENCODE_CONFIG_CONTENT!).providers).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("first start fails closed on missing key; restart degrade skips only missing provider and keeps healthy providers", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-degrade`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    try {
      writeConfig(dir, {
        providers: {
          primary: {
            name: "Primary",
            env: ["PRIMARY_API_KEY", "PRIMARY_PARTIAL_KEY"],
            models: { "primary-model": { name: "primary-model" } },
          },
          backup: {
            name: "Backup",
            env: ["BACKUP_API_KEY"],
            models: { "backup-model": { name: "backup-model" } },
          },
        },
      });
      const firstStartChild: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
      expect(() => wireOpenCodeV2NativeProviders(firstStartChild, {
        workDir: dir,
        parentEnv: { PRIMARY_PARTIAL_KEY: "partial-only", BACKUP_API_KEY: SECRET },
        configEnvKeys: ["PRIMARY_API_KEY", "PRIMARY_PARTIAL_KEY", "BACKUP_API_KEY"],
      })).toThrow(/references PRIMARY_API_KEY, but that variable is not set/);
      expect(firstStartChild.BACKUP_API_KEY).toBeUndefined();

      const restartChild: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
      const res = wireOpenCodeV2NativeProviders(restartChild, {
        workDir: dir,
        parentEnv: { PRIMARY_PARTIAL_KEY: "partial-only", BACKUP_API_KEY: SECRET },
        configEnvKeys: ["PRIMARY_API_KEY", "PRIMARY_PARTIAL_KEY", "BACKUP_API_KEY"],
        allowMissingCredentials: true,
      });
      expect(res.wiredProviders).toEqual(["backup"]);
      expect(res.skippedProviders).toEqual([
        { providerId: "primary", missingEnvKeys: ["PRIMARY_API_KEY"], modelIds: ["primary-model"] },
      ]);
      // Healthy provider wired; broken provider omitted completely (no partial credentials leaked!)
      expect(restartChild.BACKUP_API_KEY).toBe(SECRET);
      expect(restartChild.PRIMARY_API_KEY).toBeUndefined();
      expect(restartChild.PRIMARY_PARTIAL_KEY).toBeUndefined();
      const inline = JSON.parse(restartChild.OPENCODE_CONFIG_CONTENT!);
      expect(Object.keys(inline.providers)).toEqual(["backup"]);
      expect(unavailableModelsForSkippedProviders(res.skippedProviders, "primary/primary-model")).toEqual([
        "primary/primary-model",
      ]);

      const errPrimary = formatSkippedProviderTurnError("primary/primary-model", res.skippedProviders);
      expect(errPrimary).not.toBeNull();
      expect(errPrimary!.userReplyText).toContain("primary/primary-model");
      expect(errPrimary!.userReplyText).toContain("缺少所需密钥");
      expect(errPrimary!.userReplyText).not.toContain("PRIMARY_API_KEY");
      expect(errPrimary!.userReplyText).not.toContain(SECRET);
      expect(formatSkippedProviderTurnError("backup/backup-model", res.skippedProviders)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("security checks still fail closed even when allowMissingCredentials is true", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-degrade-sec`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    try {
      writeConfig(dir, { providers: { custom: { env: ["UNDECLARED_KEY"] } } });
      expect(() => wireOpenCodeV2NativeProviders({ OPENCODE_CONFIG_CONTENT: "{}" }, {
        workDir: dir,
        parentEnv: {},
        configEnvKeys: [],
        allowMissingCredentials: true,
      })).toThrow(/not a config\.json env key/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("allowedMissingCredentialKeys skips only explicitly revoked keys on cold start and still fails closed on never-granted keys", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-allowset`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    try {
      writeConfig(dir, {
        providers: {
          revoked: { env: ["REVOKED_KEY"], models: { "rev-m": { name: "Rev" } } },
          healthy: { env: ["HEALTHY_KEY"], models: { "ok-m": { name: "Ok" } } },
        },
      });
      const childEnv: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
      const res = wireOpenCodeV2NativeProviders(childEnv, {
        workDir: dir,
        parentEnv: { HEALTHY_KEY: SECRET },
        configEnvKeys: ["REVOKED_KEY", "HEALTHY_KEY"],
        allowMissingCredentials: false,
        allowedMissingCredentialKeys: new Set(["REVOKED_KEY"]),
      });
      expect(res.wiredProviders).toEqual(["healthy"]);
      expect(res.skippedProviders.map((s) => s.providerId)).toEqual(["revoked"]);
      expect(childEnv.HEALTHY_KEY).toBe(SECRET);
      expect(childEnv.REVOKED_KEY).toBeUndefined();

      // Unlisted missing key still fails closed on cold start.
      expect(() => wireOpenCodeV2NativeProviders({ OPENCODE_CONFIG_CONTENT: "{}" }, {
        workDir: dir,
        parentEnv: {},
        configEnvKeys: ["REVOKED_KEY", "HEALTHY_KEY"],
        allowMissingCredentials: false,
        allowedMissingCredentialKeys: new Set(["REVOKED_KEY"]),
      })).toThrow(/HEALTHY_KEY.*not set/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#7040 wires custom/Hub provider credentials from 0600 workDir/.env without configEnvKeys and excludes them from attach", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-dotenv-ok`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    const apiKey = "sk-deepseek41flash-dotenv-secret-9911";
    const unrelatedSecret = "sk-unrelated-dotenv-secret-8822";
    try {
      const dotEnvPath = openCodeV2DotEnvPath(dir);
      writeFileSync(dotEnvPath, `# unrelated valid entry\nUNREFERENCED_KEY=${unrelatedSecret}\n`, { mode: 0o600 });
      chmodSync(dotEnvPath, 0o600);

      const mapped = mapHubProviderToOpenCodeV2Custom({
        id: "deepseek41flash",
        label: "DeepSeek 4.1 Flash",
        enabled: true,
        protocol: "openai-chat-completions",
        baseUrl: "https://gateway.example/v1",
        models: ["deepseek-v4-flash"],
      });
      upsertCustomProvider(dir, { ...mapped.input, apiKey });

      const child: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { "*": "allow" } }) };
      const res = wireOpenCodeV2NativeProviders(child, {
        workDir: dir,
        parentEnv: { HOST_ONLY_VAR: "never-forwarded" },
        configEnvKeys: [],
      });

      expect(res.wiredProviders).toEqual(["deepseek41flash"]);
      expect(res.skippedProviders).toEqual([]);
      expect(res.declaredCredentialEnvNames).toEqual(["CUSTOM_DEEPSEEK41FLASH_API_KEY"]);
      expect(child.CUSTOM_DEEPSEEK41FLASH_API_KEY).toBe(apiKey);
      expect(child.UNREFERENCED_KEY).toBeUndefined();
      expect(child.HOST_ONLY_VAR).toBeUndefined();
      expect(child.OPENCODE_CONFIG_CONTENT).not.toContain(apiKey);
      const inline = JSON.parse(child.OPENCODE_CONFIG_CONTENT!);
      expect(inline.providers.deepseek41flash.env).toEqual(["CUSTOM_DEEPSEEK41FLASH_API_KEY"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#7040 prefers rotated non-empty workDir/.env value over configEnvKeys parentEnv and falls back when .env entry is empty", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-dotenv-precedence`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    const oldVal = "sk-old-config-env-val";
    const rotatedVal = "sk-rotated-dotenv-val";
    const fallbackVal = "sk-fallback-config-env-val";
    try {
      writeConfig(dir, {
        providers: {
          gw: {
            package: "@opencode/ai/providers/openai-compatible",
            env: ["ROTATED_API_KEY", "EMPTY_IN_DOTENV_KEY"],
          },
        },
      });
      const dotEnvPath = openCodeV2DotEnvPath(dir);
      writeFileSync(dotEnvPath, `ROTATED_API_KEY=${rotatedVal}\nEMPTY_IN_DOTENV_KEY=\n`, { mode: 0o600 });
      chmodSync(dotEnvPath, 0o600);

      const child: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
      const res = wireOpenCodeV2NativeProviders(child, {
        workDir: dir,
        parentEnv: {
          ROTATED_API_KEY: oldVal,
          EMPTY_IN_DOTENV_KEY: fallbackVal,
        },
        configEnvKeys: ["ROTATED_API_KEY", "EMPTY_IN_DOTENV_KEY"],
      });
      expect(res.wiredProviders).toEqual(["gw"]);
      expect(res.declaredCredentialEnvNames).toEqual(["EMPTY_IN_DOTENV_KEY", "ROTATED_API_KEY"]);
      expect(child.ROTATED_API_KEY).toBe(rotatedVal);
      expect(child.EMPTY_IN_DOTENV_KEY).toBe(fallbackVal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#7040 fails closed on symlinked .env, loose mode (0644), reserved/invalid .env keys, and undeclared parentEnv smuggling", () => {
    const dir = join(tmpdir(), `oc-v2-provider-${process.pid}-dotenv-sec`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });
    const secret = "sk-never-leak-on-dotenv-refusal-777";
    const dotEnvPath = openCodeV2DotEnvPath(dir);
    try {
      writeConfig(dir, {
        providers: {
          custom: {
            package: "@opencode/ai/providers/openai-compatible",
            env: ["CUSTOM_SAFE_API_KEY"],
          },
        },
      });

      // 1. Symlinked .env refused
      const decoy = join(dir, "decoy.env");
      writeFileSync(decoy, `CUSTOM_SAFE_API_KEY=${secret}\n`, { mode: 0o600 });
      chmodSync(decoy, 0o600);
      symlinkSync(decoy, dotEnvPath);
      const childSymlink: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
      expect(() => wireOpenCodeV2NativeProviders(childSymlink, {
        workDir: dir,
        parentEnv: {},
        configEnvKeys: [],
      })).toThrow(/regular private file/);
      expect(childSymlink.CUSTOM_SAFE_API_KEY).toBeUndefined();
      rmSync(dotEnvPath);

      // 2. Loose mode 0644 .env refused (POSIX)
      if (process.platform !== "win32") {
        writeFileSync(dotEnvPath, `CUSTOM_SAFE_API_KEY=${secret}\n`, { mode: 0o644 });
        chmodSync(dotEnvPath, 0o644);
        const childMode: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
        expect(() => wireOpenCodeV2NativeProviders(childMode, {
          workDir: dir,
          parentEnv: {},
          configEnvKeys: [],
        })).toThrow(/mode 0600/);
        expect(childMode.CUSTOM_SAFE_API_KEY).toBeUndefined();
        rmSync(dotEnvPath);
      }

      // 3. Reserved / dangerous / malformed keys inside .env refused fail-closed without echoing values
      const badLines = [
        `PATH=/tmp/evil-${secret}`,
        `NODE_OPTIONS=--require /tmp/${secret}.js`,
        `LD_PRELOAD=/tmp/${secret}.so`,
        `ANET_SECRET=${secret}`,
        `COMMHUB_TOKEN=${secret}`,
        `OPENCODE_CONFIG_CONTENT=${secret}`,
        `bad-key-name=${secret}`,
        `MALFORMED_LINE_WITHOUT_EQUALS_${secret}`,
      ];
      for (const badLine of badLines) {
        writeFileSync(dotEnvPath, `CUSTOM_SAFE_API_KEY=${secret}\n${badLine}\n`, { mode: 0o600 });
        chmodSync(dotEnvPath, 0o600);
        const childBad: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
        let caught: Error | null = null;
        try {
          wireOpenCodeV2NativeProviders(childBad, {
            workDir: dir,
            parentEnv: {},
            configEnvKeys: [],
          });
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).not.toBeNull();
        expect(caught!.message).not.toContain(secret);
        expect(childBad.CUSTOM_SAFE_API_KEY).toBeUndefined();
      }

      // 4. Host parentEnv variable absent from both configEnvKeys and .env is still refused even when .env exists
      writeFileSync(dotEnvPath, `OTHER_CUSTOM_KEY=sk-other\n`, { mode: 0o600 });
      chmodSync(dotEnvPath, 0o600);
      const childSmuggle: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: "{}" };
      let smuggleErr: Error | null = null;
      try {
        wireOpenCodeV2NativeProviders(childSmuggle, {
          workDir: dir,
          parentEnv: { CUSTOM_SAFE_API_KEY: secret },
          configEnvKeys: [],
        });
      } catch (err) {
        smuggleErr = err as Error;
      }
      expect(smuggleErr).not.toBeNull();
      expect(smuggleErr!.message).toContain("not a config.json env key");
      expect(smuggleErr!.message).not.toContain(secret);
      expect(childSmuggle.CUSTOM_SAFE_API_KEY).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
