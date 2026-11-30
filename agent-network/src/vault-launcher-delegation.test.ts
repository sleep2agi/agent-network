import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readScopedNodeEnv } from "./shared/scoped-secret-env";
import { operateVaultGrants } from "../../agent-node/src/runtime/vault-grants";
import { computeBootShadowedKeys, createHotSecretController } from "../../agent-node/src/runtime/hot-secrets";

const cliSrc = readFileSync(join(import.meta.dir, "../bin/cli.ts"), "utf8");
const fnStart = cliSrc.indexOf("function resolveProfileEnv(");
const fnSrc = cliSrc.slice(fnStart, cliSrc.indexOf("\n}\n", fnStart) + 2);
const resolveProfileEnv = new Function(new Bun.Transpiler({ loader: "ts" }).transformSync(fnSrc) + ";return resolveProfileEnv")();

function makeNodeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "anet-launcher-deleg-"));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ node_id: "node_test", network_id: "net_test" }), { mode: 0o600 });
  return dir;
}

describe("Repro X/Y: anet launcher delegates scoped/vault secrets to agent-node and rebuilds env on exit-75", () => {
  test("resolveProfileEnv default mode does not bake vault-grants into launcher childEnv; revoke & rotate hot-apply cleanly", async () => {
    const dir = makeNodeDir();
    operateVaultGrants(dir, {
      upserts: [{ grant_id: "g1", vault_key: "K", env_name: "ZZ_LAUNCH_SECRET", version: 1, value: "OLD_SECRET" }],
    });

    const childEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      ...resolveProfileEnv({}, "/tmp", {}, readScopedNodeEnv(dir)),
    };
    expect(childEnv.ZZ_LAUNCH_SECRET).toBeUndefined();

    // Also skips same-name {_envRef: "ZZ_LAUNCH_SECRET"} when resolved solely from scopedEnv
    const withSameNameRef = resolveProfileEnv(
      { ZZ_LAUNCH_SECRET: { _envRef: "ZZ_LAUNCH_SECRET" }, ALIAS_SECRET: { _envRef: "ZZ_LAUNCH_SECRET" } },
      "/tmp",
      {},
      readScopedNodeEnv(dir),
    );
    expect(withSameNameRef.ZZ_LAUNCH_SECRET).toBeUndefined();
    expect(withSameNameRef.ALIAS_SECRET).toBe("OLD_SECRET");

    // Direct claude-code-cli path (no agent-node) explicitly opts into includeScopedInEnv: true
    const directCliEnv = resolveProfileEnv({}, "/tmp", {}, readScopedNodeEnv(dir), { includeScopedInEnv: true });
    expect(directCliEnv.ZZ_LAUNCH_SECRET).toBe("OLD_SECRET");

    // Hot rotate succeeds (hot_applied, not shadowed)
    const runtimeEnv: Record<string, string | undefined> = { ...childEnv };
    const shadowed = computeBootShadowedKeys({ initialEnvKeys: Object.keys(runtimeEnv), configEnv: null });
    const ctrl = createHotSecretController({
      nodeDir: dir,
      env: runtimeEnv,
      shadowedKeys: shadowed,
      initialManagedKeys: [],
      hotCapable: true,
      isBusy: () => false,
    });
    operateVaultGrants(dir, {
      upserts: [{ grant_id: "g1", vault_key: "K", env_name: "ZZ_LAUNCH_SECRET", version: 2, value: "NEW_SECRET" }],
    });
    const rotAct = await ctrl.applyAfterPersist({ action: "put", key: "ZZ_LAUNCH_SECRET" });
    expect(rotAct).toBe("hot_applied");
    expect(runtimeEnv.ZZ_LAUNCH_SECRET).toBe("NEW_SECRET");

    // Hot revoke succeeds (hot_applied, not shadowed) and respawn does not resurrect old secret
    operateVaultGrants(dir, { deletes: [{ grant_id: "g1", env_name: "ZZ_LAUNCH_SECRET" }] });
    const delAct = await ctrl.applyAfterPersist({ action: "delete", key: "ZZ_LAUNCH_SECRET" });
    expect(delAct).toBe("hot_applied");
    expect(runtimeEnv.ZZ_LAUNCH_SECRET).toBeUndefined();

    const respawn = spawnSync("bun", ["-e", "process.stdout.write(process.env.ZZ_LAUNCH_SECRET ?? 'gone')"], {
      env: childEnv as Record<string, string>,
      encoding: "utf8",
    }).stdout;
    expect(respawn).toBe("gone");
  });

  test("readScopedNodeEnv supports excludeVaultGrants for external codex app-server", () => {
    const dir = makeNodeDir();
    operateVaultGrants(dir, {
      upserts: [{ grant_id: "g2", vault_key: "K2", env_name: "ZZ_VAULT_ONLY", version: 1, value: "VAULT_VAL" }],
    });
    expect(readScopedNodeEnv(dir).ZZ_VAULT_ONLY).toBe("VAULT_VAL");
    expect(readScopedNodeEnv(dir, { excludeVaultGrants: true }).ZZ_VAULT_ONLY).toBeUndefined();
  });

  test("launcher sets ANET_SCOPED_SECRETS_DELEGATED=1 and rebuilds env on every exit-75 respawn", () => {
    expect(cliSrc).toContain('built.ANET_SCOPED_SECRETS_DELEGATED = "1"');
    expect(cliSrc).toContain("const rebuildAgentChildEnv =");
    expect(cliSrc).toContain("const runChildEnv = spawnAttempt === 0 ? childEnv : rebuildAgentChildEnv();");
    expect(cliSrc).toContain("loadRawNodeDotenv");
    expect(cliSrc).toContain("excludeVaultGrants: true");
  });
});
