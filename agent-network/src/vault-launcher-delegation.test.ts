import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readScopedNodeEnv } from "./shared/scoped-secret-env";
import { operateVaultGrants } from "../../agent-node/src/runtime/vault-grants";
import { computeBootShadowedKeys, createHotSecretController } from "../../agent-node/src/runtime/hot-secrets";

const cliPath = join(import.meta.dir, "../bin/cli.ts");
const cliSrc = readFileSync(cliPath, "utf8");
const fnStart = cliSrc.indexOf("function resolveProfileEnv(");
const fnSrc = cliSrc.slice(fnStart, cliSrc.indexOf("\n}\n", fnStart) + 2);
const resolveProfileEnv = new Function(new Bun.Transpiler({ loader: "ts" }).transformSync(fnSrc) + ";return resolveProfileEnv")();

function makeNodeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "anet-launcher-deleg-"));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ node_id: "node_test", network_id: "net_test" }), { mode: 0o600 });
  return dir;
}

describe("Repro X/Y + Round 4 ①②: anet launcher delegates scoped/vault secrets to agent-node and survives exit-75 respawn", () => {
  test("resolveProfileEnv delegates both same-name and cross-name scoped _envRef to agent-node; hot revoke/rotate clears both", async () => {
    const dir = makeNodeDir();
    try {
      const cfgEnv = {
        ZZ_LAUNCH_SECRET: { _envRef: "ZZ_LAUNCH_SECRET" },
        ALIAS_SECRET: { _envRef: "ZZ_LAUNCH_SECRET" },
      };
      writeFileSync(join(dir, "config.json"), JSON.stringify({ node_id: "node_test", network_id: "net_test", env: cfgEnv }), { mode: 0o600 });
      operateVaultGrants(dir, {
        upserts: [{ grant_id: "g1", vault_key: "K", env_name: "ZZ_LAUNCH_SECRET", version: 1, value: "OLD_SECRET" }],
      });

      // Default agent-node mode: neither primary nor derived cross-name alias is baked into launcher childEnv
      const childEnv: Record<string, string | undefined> = {
        PATH: process.env.PATH,
        ...resolveProfileEnv(cfgEnv, "/tmp", {}, readScopedNodeEnv(dir)),
      };
      expect(childEnv.ZZ_LAUNCH_SECRET).toBeUndefined();
      expect(childEnv.ALIAS_SECRET).toBeUndefined();

      // Direct claude-code-cli path (no agent-node) explicitly opts into includeScopedInEnv: true
      const directCliEnv = resolveProfileEnv(cfgEnv, "/tmp", {}, readScopedNodeEnv(dir), { includeScopedInEnv: true });
      expect(directCliEnv.ZZ_LAUNCH_SECRET).toBe("OLD_SECRET");
      expect(directCliEnv.ALIAS_SECRET).toBe("OLD_SECRET");

      // Simulate agent-node boot: captures bootShadowedSecretKeys BEFORE loading scopedEnv + config.env
      const shadowed = computeBootShadowedKeys({ initialEnvKeys: Object.keys(childEnv), configEnv: cfgEnv });
      const runtimeEnv: Record<string, string | undefined> = {
        ...childEnv,
        ZZ_LAUNCH_SECRET: "OLD_SECRET",
        ALIAS_SECRET: "OLD_SECRET",
      };
      const ctrl = createHotSecretController({
        nodeDir: dir,
        env: runtimeEnv,
        shadowedKeys: shadowed,
        initialManagedKeys: ["ZZ_LAUNCH_SECRET"],
        hotCapable: true,
        isBusy: () => false,
      });

      // Hot rotate updates BOTH primary and derived cross-name alias
      operateVaultGrants(dir, {
        upserts: [{ grant_id: "g1", vault_key: "K", env_name: "ZZ_LAUNCH_SECRET", version: 2, value: "NEW_SECRET" }],
      });
      const rotAct = await ctrl.applyAfterPersist({ action: "put", key: "ZZ_LAUNCH_SECRET" });
      expect(rotAct).toBe("hot_applied");
      expect(runtimeEnv.ZZ_LAUNCH_SECRET).toBe("NEW_SECRET");
      expect(runtimeEnv.ALIAS_SECRET).toBe("NEW_SECRET");

      // Hot revoke deletes BOTH primary and derived cross-name alias
      operateVaultGrants(dir, { deletes: [{ grant_id: "g1", env_name: "ZZ_LAUNCH_SECRET" }] });
      const delAct = await ctrl.applyAfterPersist({ action: "delete", key: "ZZ_LAUNCH_SECRET" });
      expect(delAct).toBe("hot_applied");
      expect(runtimeEnv.ZZ_LAUNCH_SECRET).toBeUndefined();
      expect(runtimeEnv.ALIAS_SECRET).toBeUndefined();

      // Respawn allowMissingEnvRefs does not exit 1 and reports missing ref key name
      const missing: string[] = [];
      const respawnEnv = resolveProfileEnv(cfgEnv, "/tmp", {}, readScopedNodeEnv(dir), {
        allowMissingEnvRefs: true,
        missingRefsOut: missing,
      });
      expect(respawnEnv.ZZ_LAUNCH_SECRET).toBeUndefined();
      expect(respawnEnv.ALIAS_SECRET).toBeUndefined();
      expect(missing).toEqual(["ZZ_LAUNCH_SECRET"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readScopedNodeEnv supports excludeVaultGrants for external codex app-server", () => {
    const dir = makeNodeDir();
    try {
      operateVaultGrants(dir, {
        upserts: [{ grant_id: "g2", vault_key: "K2", env_name: "ZZ_VAULT_ONLY", version: 1, value: "VAULT_VAL" }],
      });
      expect(readScopedNodeEnv(dir).ZZ_VAULT_ONLY).toBe("VAULT_VAL");
      expect(readScopedNodeEnv(dir, { excludeVaultGrants: true }).ZZ_VAULT_ONLY).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("real launcher (`anet node start`) survives exit-75 respawn after secret deletion across empty, same-name _envRef, cross-name _envRef, and broken store permissions", () => {
    const runRealLauncherScenario = (opts: {
      configEnv?: Record<string, unknown>;
      seedVaultGrant: boolean;
      onFirstRun: "delete_grant" | "break_store_perms" | "none";
    }) => {
      const tmpRoot = mkdtempSync(join(tmpdir(), "anet-real-launcher-"));
      try {
        const homeDir = join(tmpRoot, "home");
        const binDir = join(tmpRoot, "bin");
        const nodeId = "testnode";
        const nodeDir = join(homeDir, ".anet", "nodes", nodeId);
        mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
        chmodSync(join(homeDir, ".anet"), 0o700);
        chmodSync(join(homeDir, ".anet", "nodes"), 0o700);
        chmodSync(nodeDir, 0o700);
        mkdirSync(binDir, { recursive: true });

        writeFileSync(join(homeDir, ".anet", "config.json"), JSON.stringify({ hub: "http://127.0.0.1:1" }), { mode: 0o600 });
        writeFileSync(
          join(nodeDir, "config.json"),
          JSON.stringify({
            id: nodeId,
            node_id: "node_real_e2e",
            network_id: "net_real_e2e",
            alias: "real-launcher-test",
            runtime: "claude-agent-sdk",
            hub: "http://127.0.0.1:1",
            token: "ntok_dummy_test",
            ...(opts.configEnv ? { env: opts.configEnv } : {}),
          }),
          { mode: 0o600 },
        );

        if (opts.seedVaultGrant) {
          operateVaultGrants(nodeDir, {
            upserts: [{ grant_id: "g_e2e", vault_key: "K", env_name: "ZZ_K", version: 1, value: "DUMMY_TEST_VAL" }],
          });
        }

        const logFile = join(tmpRoot, "runs.jsonl");
        const fakeAgentNode = join(binDir, "agent-node");
        writeFileSync(
          fakeAgentNode,
          `#!/usr/bin/env bun
import { appendFileSync, chmodSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
if (process.argv.includes("--version") || process.argv.includes("--help")) {
  console.log("9.9.9");
  process.exit(0);
}
const logFile = ${JSON.stringify(logFile)};
const nodeDir = ${JSON.stringify(nodeDir)};
const mode = ${JSON.stringify(opts.onFirstRun)};
const prevLines = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).length : 0;
const run = prevLines + 1;
appendFileSync(logFile, JSON.stringify({
  run,
  hasK: Object.prototype.hasOwnProperty.call(process.env, "ZZ_K"),
  hasFoo: Object.prototype.hasOwnProperty.call(process.env, "ZZ_FOO"),
  delegated: process.env.ANET_SCOPED_SECRETS_DELEGATED ?? null,
  respawnGen: process.env.ANET_RESPAWN_GENERATION ?? null,
  missingSecrets: process.env.ANET_RESPAWN_MISSING_SECRETS ?? null,
  scopedErr: process.env.ANET_RESPAWN_SCOPED_ERROR ?? null,
}) + "\\n");
if (run === 1) {
  const vg = join(nodeDir, "vault-grants.json");
  if (mode === "delete_grant" && existsSync(vg)) unlinkSync(vg);
  if (mode === "break_store_perms" && existsSync(vg)) chmodSync(vg, 0o644);
  process.exit(75);
}
process.exit(0);
`,
          { mode: 0o755 },
        );

        const res = spawnSync(process.execPath, [cliPath, "node", "start", nodeId], {
          cwd: homeDir,
          env: {
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            HOME: homeDir,
          },
          encoding: "utf8",
          timeout: 15_000,
        });

        const runs = existsSync(logFile)
          ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
          : [];
        return { status: res.status, stdout: res.stdout, stderr: res.stderr, runs };
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    };

    // 1) Empty config.env
    const rEmpty = runRealLauncherScenario({ seedVaultGrant: true, onFirstRun: "delete_grant" });
    expect(rEmpty.status).toBe(0);
    expect(rEmpty.runs.length).toBe(2);
    expect(rEmpty.runs[0]).toMatchObject({ run: 1, hasK: false, hasFoo: false, delegated: "1", respawnGen: null });
    expect(rEmpty.runs[1]).toMatchObject({ run: 2, hasK: false, hasFoo: false, delegated: "1", respawnGen: "1", missingSecrets: null });

    // 2) Same-name _envRef: { ZZ_K: { _envRef: "ZZ_K" } } -> survives exit-75 after secret deletion!
    const rSame = runRealLauncherScenario({
      configEnv: { ZZ_K: { _envRef: "ZZ_K" } },
      seedVaultGrant: true,
      onFirstRun: "delete_grant",
    });
    expect(rSame.status).toBe(0);
    expect(rSame.runs.length).toBe(2);
    expect(rSame.runs[0]).toMatchObject({ run: 1, hasK: false, delegated: "1" });
    expect(rSame.runs[1]).toMatchObject({ run: 2, hasK: false, delegated: "1", respawnGen: "1", missingSecrets: "ZZ_K" });
    expect(rSame.stderr).not.toContain("DUMMY_TEST_VAL");

    // 3) Cross-name _envRef: { ZZ_FOO: { _envRef: "ZZ_K" } } -> neither ZZ_K nor ZZ_FOO baked in, survives exit-75!
    const rCross = runRealLauncherScenario({
      configEnv: { ZZ_FOO: { _envRef: "ZZ_K" } },
      seedVaultGrant: true,
      onFirstRun: "delete_grant",
    });
    expect(rCross.status).toBe(0);
    expect(rCross.runs.length).toBe(2);
    expect(rCross.runs[0]).toMatchObject({ run: 1, hasK: false, hasFoo: false, delegated: "1" });
    expect(rCross.runs[1]).toMatchObject({ run: 2, hasK: false, hasFoo: false, delegated: "1", respawnGen: "1", missingSecrets: "ZZ_K" });
    expect(rCross.stderr).not.toContain("DUMMY_TEST_VAL");

    // 4) readScopedNodeEnv throws on exit-75 respawn (e.g. bad 0644 permissions) -> still spawns run 2!
    const rBroken = runRealLauncherScenario({
      configEnv: { ZZ_K: { _envRef: "ZZ_K" } },
      seedVaultGrant: true,
      onFirstRun: "break_store_perms",
    });
    expect(rBroken.status).toBe(0);
    expect(rBroken.runs.length).toBe(2);
    expect(rBroken.runs[1].hasK).toBe(false);
    expect(rBroken.runs[1].respawnGen).toBe("1");
    expect(Boolean(rBroken.runs[1].scopedErr)).toBe(true);
    expect(rBroken.runs[1].missingSecrets).toBe("ZZ_K");

    // 5) Negative control: initial manual `anet node start` with missing _envRef STILL fails loud (exit 1 FATAL)
    const rManualMissing = runRealLauncherScenario({
      configEnv: { ZZ_K: { _envRef: "ZZ_K" } },
      seedVaultGrant: false,
      onFirstRun: "none",
    });
    expect(rManualMissing.status).toBe(1);
    expect(rManualMissing.runs.length).toBe(0);
    expect(rManualMissing.stderr).toContain("FATAL");
  }, 30_000);

  test("launcher sets ANET_SCOPED_SECRETS_DELEGATED=1 and rebuilds env on every exit-75 respawn", () => {
    expect(cliSrc).toContain('built.ANET_SCOPED_SECRETS_DELEGATED = "1"');
    expect(cliSrc).toContain("const rebuildAgentChildEnv =");
    expect(cliSrc).toContain("const runChildEnv = spawnAttempt === 0 ? childEnv : rebuildAgentChildEnv();");
    expect(cliSrc).toContain("loadRawNodeDotenv");
    expect(cliSrc).toContain("excludeVaultGrants: true");
  });
});
