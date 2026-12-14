import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
