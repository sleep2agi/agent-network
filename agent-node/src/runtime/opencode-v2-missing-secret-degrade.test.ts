// Real-process verification for P1 ①:
// Deleting an OpenCode V2 native provider key must still fail closed on first cold start,
// while on restart (`allowMissingProviderCredentials: true`) it skips only the missing provider,
// keeps other healthy providers wired into the real `opencode serve` subprocess, reports
// unavailable models, and returns a plain-language error when the active model's provider was skipped.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPENCODE_V2_BACKEND } from "./opencode-backend";
import {
  formatSkippedProviderTurnError,
  unavailableModelsForSkippedProviders,
  type SkippedOpenCodeV2Provider,
} from "./opencode-v2-native-provider";
import { openOpenCodeCopresenceRuntime, type OpenCodeCopresenceSession } from "./opencode-copresence/runtime";
import { LAUNCH_HEALTH_FILE } from "./opencode-copresence/launcher-health";
import { operateVaultGrants, readRevokedVaultKeyNames } from "./vault-grants";

const FAKE_V2 = join(import.meta.dir, "opencode-copresence", "fixtures", "fake-opencode-v2.ts");

function makeSafeRoot(prefix: string): string {
  const base = process.platform === "linux" && typeof process.getuid === "function"
    ? `/run/user/${process.getuid()}`
    : tmpdir();
  try { mkdirSync(base, { recursive: true, mode: 0o700 }); } catch {}
  const root = mkdtempSync(join(base, prefix));
  chmodSync(root, 0o700);
  return root;
}

function readProcEnvironMap(pid: number): Record<string, string> | null {
  if (process.platform !== "linux") return null;
  try {
    const raw = readFileSync(`/proc/${pid}/environ`);
    const out: Record<string, string> = {};
    for (const part of raw.toString("utf8").split("\0")) {
      const idx = part.indexOf("=");
      if (idx > 0) out[part.slice(0, idx)] = part.slice(idx + 1);
    }
    return out;
  } catch {
    return null;
  }
}

describe("OpenCode V2 real-process missing-secret restart degrade (P1 ①)", () => {
  const roots: string[] = [];
  const sessions: OpenCodeCopresenceSession[] = [];
  const savedEnv: Array<[string, string | undefined]> = [];

  function setTempEnv(k: string, v: string | undefined) {
    savedEnv.push([k, process.env[k]]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  afterEach(async () => {
    for (const s of sessions.splice(0)) {
      await s.close().catch(() => {});
    }
    for (const [k, v] of savedEnv.splice(0).reverse()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const r of roots.splice(0)) {
      rmSync(r, { recursive: true, force: true });
    }
  });

  test("first start fails closed; restart keeps healthy provider live in real serve subprocess and skips missing provider", async () => {
    const root = makeSafeRoot("oc-v2-p1-1-");
    roots.push(root);
    const workDir = join(root, "node");
    const projectDir = join(root, "project");
    const pkgRoot = join(root, "node_modules", "@opencode", "cli");
    mkdirSync(join(workDir, ".config", "opencode"), { recursive: true, mode: 0o700 });
    mkdirSync(projectDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(pkgRoot, "bin"), { recursive: true, mode: 0o700 });
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
      name: "@opencode/cli",
      version: "2.0.22",
      bin: { opencode: "./bin/opencode.exe", opencode2: "./bin/opencode.exe" },
    }), { mode: 0o600 });
    const fakeBin = join(pkgRoot, "bin", "opencode.exe");
    copyFileSync(FAKE_V2, fakeBin);
    chmodSync(fakeBin, 0o700);

    const opencodeJsonPath = join(workDir, ".config", "opencode", "opencode.json");
    writeFileSync(opencodeJsonPath, JSON.stringify({
      providers: {
        primary: {
          name: "Primary",
          package: "@opencode/ai/providers/openai-compatible",
          env: ["P1_PRIMARY_SECRET"],
          models: { "primary-model": { name: "primary-model" } },
        },
        backup: {
          name: "Backup",
          package: "@opencode/ai/providers/openai-compatible",
          env: ["P1_BACKUP_SECRET"],
          models: { "backup-model": { name: "backup-model" } },
        },
      },
    }), { mode: 0o600 });
    chmodSync(opencodeJsonPath, 0o600);

    const backupSecret = "sk-backup-live-value-9981";
    setTempEnv("P1_PRIMARY_SECRET", undefined);
    setTempEnv("P1_BACKUP_SECRET", backupSecret);

    // 1. Cold first start (allowMissingProviderCredentials=false): MUST fail closed
    await expect(openOpenCodeCopresenceRuntime({
      backend: OPENCODE_V2_BACKEND,
      cwd: projectDir,
      workDir,
      model: "primary/primary-model",
      unsafeTools: true,
      binary: fakeBin,
      expectedVersion: "2.0.22",
      providerEnvKeys: ["P1_PRIMARY_SECRET", "P1_BACKUP_SECRET"],
      allowMissingProviderCredentials: false,
      tmuxRunner: () => { throw new Error("tmux unused"); },
    })).rejects.toThrow(/P1_PRIMARY_SECRET/);

    // 2. Record P1_PRIMARY_SECRET as revoked via vault-grants (upsert -> delete)
    writeFileSync(join(workDir, "config.json"), JSON.stringify({ node_id: "node_p1_1", network_id: "net_p1_1" }), { mode: 0o600 });
    operateVaultGrants(workDir, {
      upserts: [{ grant_id: "g_pri", vault_key: "P1_PRIMARY_SECRET", env_name: "P1_PRIMARY_SECRET", version: 1, value: "sk-old-revoked" }],
    });
    operateVaultGrants(workDir, {
      deletes: [{ grant_id: "g_pri", env_name: "P1_PRIMARY_SECRET" }],
    });
    const revokedKeys = new Set(readRevokedVaultKeyNames(workDir));
    expect([...revokedKeys]).toEqual(["P1_PRIMARY_SECRET"]);

    // 2b. Never-revoked typo key MUST NOT be silently skipped even when revoked allowlist is active!
    await expect(openOpenCodeCopresenceRuntime({
      backend: OPENCODE_V2_BACKEND,
      cwd: projectDir,
      workDir,
      model: "primary/primary-model",
      unsafeTools: true,
      binary: fakeBin,
      expectedVersion: "2.0.22",
      providerEnvKeys: ["P1_PRIMARY_SECRET", "P1_BACKUP_SECRET"],
      allowMissingProviderCredentials: false,
      allowedMissingProviderCredentialKeys: new Set(["UNRELATED_REVOKED_KEY"]),
      tmuxRunner: () => { throw new Error("tmux unused"); },
    })).rejects.toThrow(/P1_PRIMARY_SECRET/);

    // 2c. Restart degrade with revoked allowlist: stays online, skips only `primary` (revoked)
    let skipped: SkippedOpenCodeV2Provider[] = [];
    const session = await openOpenCodeCopresenceRuntime({
      backend: OPENCODE_V2_BACKEND,
      cwd: projectDir,
      workDir,
      model: "primary/primary-model",
      unsafeTools: true,
      binary: fakeBin,
      expectedVersion: "2.0.22",
      providerEnvKeys: ["P1_PRIMARY_SECRET", "P1_BACKUP_SECRET"],
      allowMissingProviderCredentials: false,
      allowedMissingProviderCredentialKeys: revokedKeys,
      onSkippedNativeProviders: (list) => { skipped = [...list]; },
      tmuxRunner: () => { throw new Error("tmux unused"); },
    });
    sessions.push(session);

    expect(session.isRunning).toBe(true);
    expect(skipped).toEqual([
      { providerId: "primary", missingEnvKeys: ["P1_PRIMARY_SECRET"], modelIds: ["primary-model"] },
    ]);
    expect(unavailableModelsForSkippedProviders(skipped, "primary/primary-model")).toEqual(["primary/primary-model"]);

    // Verify real child serve process environment on Linux
    if (process.platform === "linux") {
      const health = JSON.parse(readFileSync(join(workDir, LAUNCH_HEALTH_FILE), "utf8"));
      const servePid = Number(health?.serve?.pid);
      expect(servePid).toBeGreaterThan(1);
      const childEnv = readProcEnvironMap(servePid);
      expect(childEnv).not.toBeNull();
      expect(childEnv!.P1_BACKUP_SECRET).toBe(backupSecret);
      expect(childEnv!.P1_PRIMARY_SECRET).toBeUndefined();
      const inline = JSON.parse(childEnv!.OPENCODE_CONFIG_CONTENT ?? "{}");
      expect(Object.keys(inline.providers ?? {})).toEqual(["backup"]);
    }

    // Active model belongs to skipped provider -> clear plain-language error without secret/key leak
    const errForPrimary = formatSkippedProviderTurnError("primary/primary-model", skipped);
    expect(errForPrimary).not.toBeNull();
    expect(errForPrimary!.userReplyText).toContain("primary/primary-model");
    expect(errForPrimary!.userReplyText).not.toContain("P1_PRIMARY_SECRET");
    expect(errForPrimary!.userReplyText).not.toContain(backupSecret);

    // Switching to healthy backup provider succeeds and runs a real turn on the live serve process
    await session.setSelectedModel!("backup/backup-model");
    expect(formatSkippedProviderTurnError("backup/backup-model", skipped)).toBeNull();
    const outcome = await session.submit("Reply with exactly BACKUP_LIVE_OK", 10_000);
    expect(outcome.replyText).toBe("BACKUP_LIVE_OK");
  }, 20_000);
});
