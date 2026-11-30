// Server-side fail-closed guard for P1 ③ / ④b:
// Even when a delegated node reconnects with a brand-new `boot_id` and empty local_state,
// if `hasLiveOrphanChild: true` is reported, Hub MUST NOT falsely converge
// `revoked_pending_restart` or `pending_revoke` to `revoked_cleaned`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { register } from "./auth.js";
import { db } from "./db.js";
import { unadopt } from "./node-daemon-bindings.js";
import {
  ackSecretGrantsForNode,
  createSecretGrants,
  listSecretGrants,
  revokeSecretGrant,
  syncSecretGrantsForNode,
} from "./secret-grants.js";
import { _resetVaultKeyForTest, vaultUpsert } from "./vault.js";

const uid = (p: string) => `${p}_${process.pid}_${randomUUID().slice(0, 8)}`;

let net = "";
let owner = "";
let prevVaultKey: string | undefined;

beforeAll(() => {
  prevVaultKey = process.env.ANET_HUB_SECRET_VAULT_KEY;
  process.env.ANET_HUB_SECRET_VAULT_KEY = "88".repeat(32);
  _resetVaultKeyForTest();

  const reg = register(uid("orph_owner"), "OrphPassw0rd!9", undefined, "Orph Owner");
  expect(reg.ok).toBe(true);
  net = reg.network_id!;
  owner = reg.user!.user_id;
});

afterAll(() => {
  if (prevVaultKey === undefined) delete process.env.ANET_HUB_SECRET_VAULT_KEY;
  else process.env.ANET_HUB_SECRET_VAULT_KEY = prevVaultKey;
});

describe("P1 ③ / ④b Hub orphan-child fail-closed guard", () => {
  test("boot_id change with hasLiveOrphanChild=true keeps revoked_pending_restart; once orphan dies it converges to revoked_cleaned", () => {
    const nodeId = uid("node_orph");
    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4)",
      [nodeId, net, nodeId, JSON.stringify({ secret_grants_capable: true, launcher_secrets_delegated: true })],
    );
    vaultUpsert(net, "ORPHAN_TEST_KEY", "sk-orphan-guard-val-1");

    const h = { userId: owner, isNode: false, networkId: net };
    const nc = { ok: true as const, networkId: net, nodeId, alias: nodeId };

    const created = createSecretGrants(h, {
      vault_key: "ORPHAN_TEST_KEY",
      targets: [{ target_type: "node", target_id: nodeId }],
    }) as any;
    expect(created.ok).toBe(true);
    const gid = created.grants[0].grant_id;

    syncSecretGrantsForNode(nc, [], { bootId: "boot_sigkill_1" });
    ackSecretGrantsForNode(nc, {
      boot_id: "boot_sigkill_1",
      applied: [{ grant_id: gid, env_name: "ORPHAN_TEST_KEY", version: 1, activation: "next_start" }],
    });
    revokeSecretGrant(h, gid);
    ackSecretGrantsForNode(nc, {
      boot_id: "boot_sigkill_1",
      deleted: [{ grant_id: gid, env_name: "ORPHAN_TEST_KEY", activation: "next_start" }],
    });
    expect((listSecretGrants(h, { target_id: nodeId, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_restart");

    // New boot_id reconnects, BUT reports surviving orphan child -> MUST stay revoked_pending_restart!
    syncSecretGrantsForNode(nc, [], { bootId: "boot_sigkill_2", hasLiveOrphanChild: true });
    expect((listSecretGrants(h, { target_id: nodeId, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_restart");

    // Once the orphan is actually terminated (hasLiveOrphanChild=false) -> converges to revoked_cleaned!
    const syncAfterReap = syncSecretGrantsForNode(nc, [], { bootId: "boot_sigkill_2", hasLiveOrphanChild: false }) as any;
    expect((listSecretGrants(h, { target_id: nodeId, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_cleaned");
    expect(syncAfterReap.revoked_env_names).toEqual(["ORPHAN_TEST_KEY"]);

    // Re-granting the same env_name MUST clear it from `revoked_env_names` and return an explicit `[]`
    // so modern nodes can authoritatively clear local `revoked-vault-keys.json`.
    const regranted = createSecretGrants(h, {
      vault_key: "ORPHAN_TEST_KEY",
      targets: [{ target_type: "node", target_id: nodeId }],
    }) as any;
    expect(regranted.ok).toBe(true);
    const syncAfterRegrant = syncSecretGrantsForNode(nc, [], { bootId: "boot_sigkill_3", hasLiveOrphanChild: false }) as any;
    expect(syncAfterRegrant.ok).toBe(true);
    expect(syncAfterRegrant.revoked_env_names).toEqual([]);
  });

  test("revoked_env_names covers daemon unadopt (active or later-revoked daemon grant), >64 keys without truncation, re-grant clear, and excludes never-granted typo", () => {
    const daemonId = uid("daemon_unadopt");
    const childId = uid("child_unadopt");
    const now = Date.now();
    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
      [daemonId, net, daemonId, owner, JSON.stringify({ role: "host_supervisor" })],
    );
    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
      [childId, net, childId, owner, JSON.stringify({ secret_grants_capable: true, launcher_secrets_delegated: true })],
    );
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', ?6, ?6)`,
      [uid("adopt"), net, childId, daemonId, owner, now],
    );

    vaultUpsert(net, "P3_MEM_KEY", "sk-unadopt-val-1");
    const h = { userId: owner, isNode: false, networkId: net };
    const nc = { ok: true as const, networkId: net, nodeId: childId, alias: childId };

    // 1. Grant key to daemon -> adopted child pulls 1 upsert and ACKs it.
    const granted = createSecretGrants(h, {
      vault_key: "P3_MEM_KEY",
      targets: [{ target_type: "daemon", target_id: daemonId }],
    }) as any;
    expect(granted.ok).toBe(true);
    const daemonGid = granted.grants[0].grant_id;

    const beforeUnadopt = syncSecretGrantsForNode(nc, [], { bootId: "boot_u_0" }) as any;
    expect(beforeUnadopt.ok).toBe(true);
    expect(beforeUnadopt.upserts.map((u: any) => u.env_name)).toEqual(["P3_MEM_KEY"]);
    expect(beforeUnadopt.revoked_env_names).toEqual([]);
    ackSecretGrantsForNode(nc, {
      boot_id: "boot_u_0",
      applied: [{ grant_id: daemonGid, env_name: "P3_MEM_KEY", version: 1, activation: "hot_applied" }],
    });

    // 2. Unadopt child via real `unadopt()` while daemon grant stays `active`!
    const unadopted = unadopt({ userId: owner, networkId: net, isNode: false, canWrite: () => true }, childId) as any;
    expect(unadopted.ok).toBe(true);
    expect(unadopted.status).toBe("revoked");

    // Boot 1 after unadopt: Hub emits delete AND MUST include `P3_MEM_KEY` in `revoked_env_names`.
    const boot1 = syncSecretGrantsForNode(
      nc,
      [{ grant_id: daemonGid, env_name: "P3_MEM_KEY", version: 1 }],
      { bootId: "boot_u_1" },
    ) as any;
    expect(boot1.ok).toBe(true);
    expect(boot1.deletes.map((d: any) => d.env_name)).toEqual(["P3_MEM_KEY"]);
    expect(boot1.revoked_env_names).toEqual(["P3_MEM_KEY"]);
    ackSecretGrantsForNode(nc, {
      boot_id: "boot_u_1",
      deleted: [{ grant_id: daemonGid, env_name: "P3_MEM_KEY", activation: "hot_applied" }],
    });

    // Boot 2 after unadopt (zero diff, local_state=[]): Hub MUST STILL include `P3_MEM_KEY`!
    const boot2 = syncSecretGrantsForNode(nc, [], { bootId: "boot_u_2" }) as any;
    expect(boot2.ok).toBe(true);
    expect(boot2.deletes).toEqual([]);
    expect(boot2.revoked_env_names).toEqual(["P3_MEM_KEY"]);

    // 3. Revoke daemon grant AFTER unadopt -> Hub MUST STILL include `P3_MEM_KEY`!
    revokeSecretGrant(h, daemonGid);
    const boot3 = syncSecretGrantsForNode(nc, [], { bootId: "boot_u_3" }) as any;
    expect(boot3.ok).toBe(true);
    expect(boot3.revoked_env_names).toEqual(["P3_MEM_KEY"]);

    // 4. >64 revoked keys (70 bulk keys + P3_MEM_KEY = 71) MUST NOT be truncated at 64,
    //    and a never-granted typo key MUST NOT appear in `revoked_env_names`.
    for (let i = 0; i < 70; i++) {
      const k = `ZZ_BULK_REV_${String(i).padStart(2, "0")}`;
      vaultUpsert(net, k, `val-${i}`);
      const cr = createSecretGrants(h, { vault_key: k, targets: [{ target_type: "node", target_id: childId }] }) as any;
      expect(cr.ok).toBe(true);
      revokeSecretGrant(h, cr.grants[0].grant_id);
    }
    const bulkSync = syncSecretGrantsForNode(nc, [], { bootId: "boot_u_4" }) as any;
    expect(bulkSync.ok).toBe(true);
    expect(bulkSync.revoked_env_names.length).toBe(71);
    expect(bulkSync.revoked_env_names).toContain("P3_MEM_KEY");
    expect(bulkSync.revoked_env_names).toContain("ZZ_BULK_REV_69");
    expect(bulkSync.revoked_env_names).not.toContain("ZZ_NEVER_GRANTED_TYPO");

    // 5. Direct re-grant of `P3_MEM_KEY` removes it from `revoked_env_names`.
    const directRegrant = createSecretGrants(h, {
      vault_key: "P3_MEM_KEY",
      targets: [{ target_type: "node", target_id: childId }],
    }) as any;
    expect(directRegrant.ok).toBe(true);
    const afterRegrant = syncSecretGrantsForNode(nc, [], { bootId: "boot_u_5" }) as any;
    expect(afterRegrant.ok).toBe(true);
    expect(afterRegrant.upserts.map((u: any) => u.env_name)).toEqual(["P3_MEM_KEY"]);
    expect(afterRegrant.revoked_env_names).not.toContain("P3_MEM_KEY");
  });

  test("real Hub syncSecretGrantsForNode + unadopt + real agent-node OpenCode V2 survives TWO consecutive restarts and still fails closed on never-granted typo", async () => {
    if (process.platform !== "linux" || typeof process.getuid !== "function") return;
    const daemonId = uid("daemon_e2e");
    const childId = uid("child_e2e");
    const now = Date.now();
    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
      [daemonId, net, daemonId, owner, JSON.stringify({ role: "host_supervisor" })],
    );
    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
      [childId, net, childId, owner, JSON.stringify({ secret_grants_capable: true, launcher_secrets_delegated: true })],
    );
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', ?6, ?6)`,
      [uid("adopt_e2e"), net, childId, daemonId, owner, now],
    );

    const daemonSecret = `e2e_unadopt_mem_${randomBytes(6).toString("hex")}`;
    const backupSecret = `e2e_backup_live_${randomBytes(6).toString("hex")}`;
    vaultUpsert(net, "P3_UNADOPT_KEY", daemonSecret);
    vaultUpsert(net, "P3_BACKUP_KEY", backupSecret);

    const h = { userId: owner, isNode: false, networkId: net };
    const nc = { ok: true as const, networkId: net, nodeId: childId, alias: childId };
    expect((createSecretGrants(h, { vault_key: "P3_UNADOPT_KEY", targets: [{ target_type: "daemon", target_id: daemonId }] }) as any).ok).toBe(true);
    expect((createSecretGrants(h, { vault_key: "P3_BACKUP_KEY", targets: [{ target_type: "node", target_id: childId }] }) as any).ok).toBe(true);

    const userRoot = `/run/user/${process.getuid!()}`;
    mkdirSync(userRoot, { recursive: true, mode: 0o700 });
    const root = mkdtempSync(join(userRoot, "oc-unadopt-e2e-"));
    chmodSync(root, 0o700);
    const nodeDir = join(root, "node");
    const projectDir = join(root, "project");
    const pkgRoot = join(root, "node_modules", "@opencode", "cli");
    mkdirSync(join(nodeDir, ".config", "opencode"), { recursive: true, mode: 0o700 });
    mkdirSync(projectDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(pkgRoot, "bin"), { recursive: true, mode: 0o700 });
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
      name: "@opencode/cli",
      version: "2.0.22",
      bin: { opencode: "./bin/opencode.exe", opencode2: "./bin/opencode.exe" },
    }), { mode: 0o600 });

    const repoRoot = join(import.meta.dir, "..", "..");
    const fakeV2Src = join(repoRoot, "agent-node", "src", "runtime", "opencode-copresence", "fixtures", "fake-opencode-v2.ts");
    const agentNodeEntry = join(repoRoot, "agent-node", "src", "cli.ts");
    const fakeBin = join(pkgRoot, "bin", "opencode.exe");
    copyFileSync(fakeV2Src, fakeBin);
    chmodSync(fakeBin, 0o700);

    const ocPath = join(nodeDir, ".config", "opencode", "opencode.json");
    const writeOcProviders = (providers: Record<string, unknown>) => {
      writeFileSync(ocPath, JSON.stringify({ providers }), { mode: 0o600 });
      chmodSync(ocPath, 0o600);
    };
    writeOcProviders({
      stub: {
        name: "Stub",
        package: "@opencode/ai/providers/openai-compatible",
        env: ["P3_UNADOPT_KEY"],
        models: { "stub-model": { name: "stub-model" } },
      },
      backup: {
        name: "Backup",
        package: "@opencode/ai/providers/openai-compatible",
        env: ["P3_BACKUP_KEY"],
        models: { "backup-model": { name: "backup-model" } },
      },
    });

    const syncResponses: any[] = [];
    const BunGlobal: any = (globalThis as any).Bun;
    const hub = BunGlobal.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req: Request) {
        const url = new URL(req.url);
        if (url.pathname === "/mcp" && req.method === "POST") {
          const body: any = await req.json();
          if (body?.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0", id: body.id,
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "real-hub-bridge", version: "1" } },
            });
          }
          if (body?.method === "tools/call") {
            const name = body.params?.name;
            const args = body.params?.arguments ?? {};
            if (name === "pull_daemon_provider_snapshots" && args.local_grants) {
              const lg = args.local_grants;
              const localState = Array.isArray(lg) ? lg : (lg.state ?? []);
              const res = syncSecretGrantsForNode(nc, localState, {
                grantPubkey: !Array.isArray(lg) ? lg.pubkey : undefined,
                bootId: !Array.isArray(lg) ? lg.boot_id : undefined,
                hasLiveOrphanChild: !Array.isArray(lg) ? lg.has_live_orphan_child === true : false,
              });
              syncResponses.push(res);
              return Response.json({
                jsonrpc: "2.0", id: body.id,
                result: { content: [{ type: "text", text: JSON.stringify(res) }] },
              });
            }
            if (name === "ack_daemon_provider_snapshot" && args.request_id === "sgr_ack") {
              const ackRes = ackSecretGrantsForNode(nc, args.snapshot ?? {});
              return Response.json({
                jsonrpc: "2.0", id: body.id,
                result: { content: [{ type: "text", text: JSON.stringify(ackRes) }] },
              });
            }
            return Response.json({
              jsonrpc: "2.0", id: body.id,
              result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
            });
          }
          return Response.json({ jsonrpc: "2.0", id: body?.id ?? 1, result: {} });
        }
        if (url.pathname === "/events") {
          return new Response("event: ping\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ ok: true });
      },
    });

    const configPath = join(nodeDir, "config.json");
    writeFileSync(configPath, JSON.stringify({
      node_id: childId,
      network_id: net,
      alias: childId,
      runtime: "opencode-cli",
      model: "backup/backup-model",
      opencodeGeneration: "v2",
      hub: `http://127.0.0.1:${hub.port}`,
      token: "tok_unadopt_e2e",
      flags: { opencodeUnsafeTools: true },
      env: { P3_UNADOPT_KEY: {}, P3_BACKUP_KEY: {} },
    }), { mode: 0o600 });

    const healthFile = join(nodeDir, "opencode-launch-health.json");
    const activeProcs: ChildProcess[] = [];

    const readProcEnv = (pid: number): Record<string, string> => {
      const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
      const out: Record<string, string> = {};
      for (const part of raw.split("\0")) {
        const idx = part.indexOf("=");
        if (idx > 0) out[part.slice(0, idx)] = part.slice(idx + 1);
      }
      return out;
    };

    const stopBoot = async (proc: ChildProcess) => {
      try { proc.kill("SIGTERM"); } catch {}
      const end = Date.now() + 3_000;
      while (Date.now() < end && proc.exitCode === null) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (proc.exitCode === null) {
        try { proc.kill("SIGKILL"); } catch {}
      }
      if (existsSync(healthFile)) {
        try {
          const parsed = JSON.parse(readFileSync(healthFile, "utf8"));
          const spid = Number(parsed?.serve?.pid);
          if (Number.isSafeInteger(spid) && spid > 1) {
            try { process.kill(-spid, "SIGKILL"); } catch {}
            try { process.kill(spid, "SIGKILL"); } catch {}
          }
        } catch {}
        rmSync(healthFile, { force: true });
      }
    };

    const startBoot = async (expectSuccess: boolean) => {
      rmSync(healthFile, { force: true });
      const proc = spawn(process.execPath, [agentNodeEntry, "--config", configPath, "--alias", childId, "--runtime", "opencode-cli"], {
        cwd: projectDir,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          ANET_OPENCODE_BIN: fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_OPENCODE_MODE: "copresence",
          ANET_SCOPED_SECRETS_DELEGATED: childId,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeProcs.push(proc);
      let logs = "";
      proc.stdout?.on("data", (d) => { logs += String(d); });
      proc.stderr?.on("data", (d) => { logs += String(d); });

      const deadline = Date.now() + 15_000;
      if (expectSuccess) {
        while (Date.now() < deadline && !existsSync(healthFile) && proc.exitCode === null) {
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!existsSync(healthFile)) {
          throw new Error(`expected agent-node + serve to start, got exit=${proc.exitCode}; logs:\n${logs}`);
        }
        const parsed = JSON.parse(readFileSync(healthFile, "utf8"));
        const servePid = Number(parsed?.serve?.pid);
        expect(servePid).toBeGreaterThan(1);
        const serveEnv = readProcEnv(servePid);
        return { proc, servePid, serveEnv, logs };
      } else {
        while (Date.now() < deadline && proc.exitCode === null) {
          await new Promise((r) => setTimeout(r, 80));
        }
        return { proc, exitCode: proc.exitCode, logs };
      }
    };

    try {
      // Boot 0 (adopted): BOTH daemon key and direct backup key enter serve.
      const b0 = await startBoot(true);
      expect(b0.serveEnv!.P3_UNADOPT_KEY).toBe(daemonSecret);
      expect(b0.serveEnv!.P3_BACKUP_KEY).toBe(backupSecret);
      await stopBoot(b0.proc);

      // Unadopt child from daemon (daemon grant remains `active`).
      expect((unadopt({ userId: owner, networkId: net, isNode: false, canWrite: () => true }, childId) as any).ok).toBe(true);

      // Boot 1 (1st restart after unadopt): Hub emits delete + revoked_env_names=["P3_UNADOPT_KEY"].
      // Node wipes P3_UNADOPT_KEY before serve spawns and degrades cleanly!
      const b1 = await startBoot(true);
      expect(b1.serveEnv!.P3_UNADOPT_KEY).toBeUndefined();
      expect(b1.serveEnv!.P3_BACKUP_KEY).toBe(backupSecret);
      const revFile = join(nodeDir, "revoked-vault-keys.json");
      expect(existsSync(revFile)).toBe(true);
      expect(JSON.parse(readFileSync(revFile, "utf8")).keys).toContain("P3_UNADOPT_KEY");
      await stopBoot(b1.proc);

      // Boot 2 (2nd consecutive restart after unadopt — zero diff on Hub):
      // Hub STILL returns revoked_env_names=["P3_UNADOPT_KEY"] (never wipes local cache),
      // so the 2nd restart ALSO comes up cleanly (no exit=1)!
      const beforeBoot2Len = syncResponses.length;
      const b2 = await startBoot(true);
      expect(b2.serveEnv!.P3_UNADOPT_KEY).toBeUndefined();
      expect(b2.serveEnv!.P3_BACKUP_KEY).toBe(backupSecret);
      const boot2Res = syncResponses.slice(beforeBoot2Len).find((r) => r?.ok === true);
      expect(boot2Res).toBeDefined();
      expect(boot2Res.deletes).toEqual([]);
      expect(boot2Res.revoked_env_names).toEqual(["P3_UNADOPT_KEY"]);
      await stopBoot(b2.proc);

      // Control: adding a never-granted typo key to opencode.json MUST still fail-closed (exit=1)!
      writeOcProviders({
        stub: {
          name: "Stub",
          package: "@opencode/ai/providers/openai-compatible",
          env: ["P3_UNADOPT_KEY"],
          models: { "stub-model": { name: "stub-model" } },
        },
        backup: {
          name: "Backup",
          package: "@opencode/ai/providers/openai-compatible",
          env: ["P3_BACKUP_KEY"],
          models: { "backup-model": { name: "backup-model" } },
        },
        typo: {
          name: "Typo",
          package: "@opencode/ai/providers/openai-compatible",
          env: ["ZZ_NEVER_GRANTED_TYPO"],
          models: { "typo-model": { name: "typo-model" } },
        },
      });
      const bTypo = await startBoot(false);
      expect(bTypo.exitCode).toBe(1);
      expect(bTypo.logs).toContain("ZZ_NEVER_GRANTED_TYPO");
    } finally {
      for (const p of activeProcs) {
        try { p.kill("SIGKILL"); } catch {}
      }
      if (existsSync(healthFile)) {
        try {
          const parsed = JSON.parse(readFileSync(healthFile, "utf8"));
          const spid = Number(parsed?.serve?.pid);
          if (Number.isSafeInteger(spid) && spid > 1) {
            try { process.kill(-spid, "SIGKILL"); } catch {}
            try { process.kill(spid, "SIGKILL"); } catch {}
          }
        } catch {}
      }
      hub.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  test("revoked_env_names retains env name across 2nd zero-diff sync when grant is active but vault key is missing", () => {
    const childId = uid("missing_vault_node");
    const h = { userId: owner, isNode: false, networkId: net };
    const nc = { ok: true as const, networkId: net, nodeId: childId, alias: childId };
    const key = "ORPHAN_ACTIVE_NO_VAULT_KEY";

    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
      [childId, net, childId, owner, JSON.stringify({ secret_grants_capable: true, launcher_secrets_delegated: true })],
    );

    vaultUpsert(net, key, `val_${randomBytes(8).toString("hex")}`);
    const gr = createSecretGrants(h, {
      vault_key: key,
      target_env_name: key,
      targets: [{ target_type: "node", target_id: childId }],
    });
    expect(gr.ok).toBe(true);
    const grantId = (gr as any).grants[0].grant_id as string;

    // Boot 0: node receives and ACKs the active grant
    const s0 = syncSecretGrantsForNode(nc, [], { bootId: "boot_mv_0" });
    expect(s0.ok).toBe(true);
    expect((s0 as any).upserts.map((u: any) => u.env_name)).toContain(key);
    ackSecretGrantsForNode(nc, {
      boot_id: "boot_mv_0",
      applied: [{ grant_id: grantId, env_name: key, version: 1, activation: "hot_applied", delivery_mode: "disk_0600" }],
    });

    // Simulate out-of-band DB deletion of vault entry while secret_grants row stays status='active'
    db.run("DELETE FROM network_secrets WHERE network_id = ?1 AND key = ?2", [net, key]);

    // Boot 1 (node still reports local key): Hub emits deletes=[key] AND revoked_env_names=[key]
    const s1 = syncSecretGrantsForNode(nc, [{ grant_id: grantId, env_name: key, version: 1, delivery_mode: "disk_0600" }], { bootId: "boot_mv_1" });
    expect(s1.ok).toBe(true);
    expect((s1 as any).deletes.map((d: any) => d.env_name)).toEqual([key]);
    expect((s1 as any).revoked_env_names).toEqual([key]);

    // Boot 2 (zero diff — node local is now empty): Hub MUST STILL include key in revoked_env_names
    // because the active grant has no backing vault entry!
    const s2 = syncSecretGrantsForNode(nc, [], { bootId: "boot_mv_2" });
    expect(s2.ok).toBe(true);
    expect((s2 as any).deletes).toEqual([]);
    expect((s2 as any).upserts).toEqual([]);
    expect((s2 as any).revoked_env_names).toEqual([key]);

    // Restoring the vault key makes the active grant backed again -> clears key from revoked_env_names
    vaultUpsert(net, key, `restored_${randomBytes(8).toString("hex")}`);
    const s3 = syncSecretGrantsForNode(nc, [], { bootId: "boot_mv_3" });
    expect(s3.ok).toBe(true);
    expect((s3 as any).upserts.map((u: any) => u.env_name)).toContain(key);
    expect((s3 as any).revoked_env_names).not.toContain(key);
  });
});
