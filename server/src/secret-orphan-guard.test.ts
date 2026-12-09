// Server-side fail-closed guard for P1 ③ / ④b:
// Even when a delegated node reconnects with a brand-new `boot_id` and empty local_state,
// if `hasLiveOrphanChild: true` is reported, Hub MUST NOT falsely converge
// `revoked_pending_restart` or `pending_revoke` to `revoked_cleaned`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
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

  test("real Hub + real agent-node OpenCode V2: memory_only + disk_0600 0-hit across 4 moments (with positive control) AND live legacy attach TUI blocks revoked_cleaned until exited", async () => {
    if (process.platform !== "linux") return;
    const nodeId = uid("v2_attach_e2e");
    const memSecret = `sk_e2e_mem_${randomBytes(10).toString("hex")}`;
    const diskSecret = `sk_e2e_disk_${randomBytes(10).toString("hex")}`;
    const bakSecret = `sk_e2e_bak_${randomBytes(10).toString("hex")}`;

    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
      [nodeId, net, nodeId, owner, JSON.stringify({ secret_grants_capable: true, launcher_secrets_delegated: true })],
    );
    vaultUpsert(net, "P3_ATT_MEM", memSecret, undefined, { deliveryMode: "memory_only" });
    vaultUpsert(net, "P3_ATT_DISK", diskSecret);
    vaultUpsert(net, "P3_ATT_BAK", bakSecret);

    const h = { userId: owner, isNode: false, networkId: net };
    const nc = { ok: true as const, networkId: net, nodeId, alias: nodeId };
    const gMem = createSecretGrants(h, { vault_key: "P3_ATT_MEM", delivery_mode: "memory_only", targets: [{ target_type: "node", target_id: nodeId }] }) as any;
    const gDisk = createSecretGrants(h, { vault_key: "P3_ATT_DISK", targets: [{ target_type: "node", target_id: nodeId }] }) as any;
    const gBak = createSecretGrants(h, { vault_key: "P3_ATT_BAK", targets: [{ target_type: "node", target_id: nodeId }] }) as any;
    expect(gMem.ok && gDisk.ok && gBak.ok).toBe(true);
    const memGrantId = gMem.grants[0].grant_id as string;
    const diskGrantId = gDisk.grants[0].grant_id as string;

    const userRoot = `/run/user/${process.getuid!()}`;
    mkdirSync(userRoot, { recursive: true, mode: 0o700 });
    const root = mkdtempSync(join(userRoot, "oc-attach-4m-e2e-"));
    chmodSync(root, 0o700);
    const nodeDir = join(root, "node");
    const projectDir = join(root, "project");
    const customTmp = join(root, "tmp");
    const pkgRoot = join(root, "node_modules", "@opencode", "cli");
    mkdirSync(join(nodeDir, ".config", "opencode"), { recursive: true, mode: 0o700 });
    mkdirSync(projectDir, { recursive: true, mode: 0o700 });
    mkdirSync(customTmp, { recursive: true, mode: 0o700 });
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

    writeFileSync(join(nodeDir, ".config", "opencode", "opencode.json"), JSON.stringify({
      providers: {
        mem: { name: "Mem", package: "@opencode/ai/providers/openai-compatible", env: ["P3_ATT_MEM"], models: { "m-mem": { name: "m-mem" } } },
        disk: { name: "Disk", package: "@opencode/ai/providers/openai-compatible", env: ["P3_ATT_DISK"], models: { "m-disk": { name: "m-disk" } } },
        bak: { name: "Bak", package: "@opencode/ai/providers/openai-compatible", env: ["P3_ATT_BAK"], models: { "m-bak": { name: "m-bak" } } },
      },
    }), { mode: 0o600 });

    const syncCalls: Array<{ hasLiveOrphanChild: boolean; bootId?: string }> = [];
    const hub = (globalThis as any).Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req: Request) {
        const url = new URL(req.url);
        if (url.pathname === "/mcp" && req.method === "POST") {
          const rpc = await req.json() as any;
          if (rpc?.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "real-hub-bridge", version: "1" } },
            });
          }
          if (rpc?.method === "tools/call") {
            const tool = rpc?.params?.name;
            const args = rpc?.params?.arguments ?? {};
            if (tool === "pull_daemon_provider_snapshots" && args.local_grants) {
              const lg = args.local_grants;
              const localState = Array.isArray(lg) ? lg : (lg.state ?? []);
              const hasLiveOrphanChild = !Array.isArray(lg) && lg.has_live_orphan_child === true;
              const bootId = !Array.isArray(lg) && typeof lg.boot_id === "string" ? lg.boot_id : undefined;
              syncCalls.push({ hasLiveOrphanChild, bootId });
              const res = syncSecretGrantsForNode(nc, localState, {
                grantPubkey: !Array.isArray(lg) ? lg.pubkey : undefined,
                bootId,
                hasLiveOrphanChild,
              });
              return Response.json({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: JSON.stringify(res) }] },
              });
            }
            if (tool === "ack_daemon_provider_snapshot" && args.request_id === "sgr_ack") {
              const ackRes = ackSecretGrantsForNode(nc, args.snapshot ?? {});
              return Response.json({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: JSON.stringify(ackRes) }] },
              });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
            });
          }
          return Response.json({ jsonrpc: "2.0", id: rpc?.id ?? 1, result: {} });
        }
        if (url.pathname === "/events") {
          return new Response("event: ping\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ ok: true });
      },
    });

    const configPath = join(nodeDir, "config.json");
    writeFileSync(configPath, JSON.stringify({
      id: nodeId,
      alias: nodeId,
      node_id: nodeId,
      network_id: net,
      hub: `http://127.0.0.1:${hub.port}`,
      token: `ntok_attach_e2e_${randomBytes(6).toString("hex")}`,
      runtime: "opencode-cli",
      opencodeMode: "copresence",
      opencodeGeneration: "v2",
      model: "bak/m-bak",
      flags: { opencodeUnsafeTools: true },
      env: { P3_ATT_MEM: {}, P3_ATT_DISK: {}, P3_ATT_BAK: {} },
    }), { mode: 0o600 });

    const scanDir = (dir: string, targets: Array<{ value: string; allowVaultGrants?: boolean }>): string[] => {
      const hits: string[] = [];
      const walk = (d: string) => {
        if (!existsSync(d)) return;
        for (const ent of readdirSync(d, { withFileTypes: true })) {
          const full = join(d, ent.name);
          let st;
          try { st = lstatSync(full); } catch { continue; }
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) { walk(full); continue; }
          if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
          let text = "";
          try { text = readFileSync(full, "utf8"); } catch { continue; }
          const isVaultFile = ent.name === "vault-grants.json";
          for (const t of targets) {
            if (isVaultFile && t.allowVaultGrants) continue;
            if (text.includes(t.value)) hits.push(full);
          }
        }
      };
      walk(dir);
      return hits;
    };

    // Positive control: confirm scanner catches planted canary
    const canary = `canary_e2e_${randomBytes(10).toString("hex")}`;
    const canaryFile = join(nodeDir, ".canary.tmp");
    writeFileSync(canaryFile, `X=${canary}\n`, { mode: 0o600 });
    expect(scanDir(nodeDir, [{ value: canary }]).length).toBeGreaterThanOrEqual(1);
    unlinkSync(canaryFile);

    const activeProcs: ChildProcess[] = [];
    const healthFile = join(nodeDir, "opencode-launch-health.json");
    const attachScript = join(nodeDir, "opencode-attach.sh");
    const attachRec = join(nodeDir, "opencode-attach.json");

    const readTicks = (pid: number): string | undefined => {
      try {
        const s = readFileSync(`/proc/${pid}/stat`, "utf8");
        const f = s.slice(s.lastIndexOf(")") + 2).trim().split(/\s+/);
        return f[0] !== "Z" && /^\d+$/.test(f[19] ?? "") ? f[19] : undefined;
      } catch { return undefined; }
    };

    const readServeEnv = (pid: number): Record<string, string> => {
      const env: Record<string, string> = {};
      for (const entry of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
        const idx = entry.indexOf("=");
        if (idx > 0) env[entry.slice(0, idx)] = entry.slice(idx + 1);
      }
      return env;
    };

    const startBoot = async () => {
      let logs = "";
      const proc = spawn(process.execPath, [agentNodeEntry, "--config", configPath, "--no-sse"], {
        cwd: projectDir,
        env: {
          PATH: `${join(pkgRoot, "bin")}:${process.env.PATH ?? ""}`,
          HOME: root,
          TMPDIR: customTmp,
          ANET_OPENCODE_SAFE_BASE: root,
          ANET_OPENCODE_MODE: "copresence",
          ANET_OPENCODE_BIN: fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_LAUNCHER_SECRETS_DELEGATED: "1",
          ANET_PRESTART_VAULT_SYNC_TIMEOUT_MS: "5000",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeProcs.push(proc);
      proc.stdout?.on("data", (d) => { logs += String(d); });
      proc.stderr?.on("data", (d) => { logs += String(d); });
      const deadline = Date.now() + 18_000;
      let servePid = 0;
      while (Date.now() < deadline && proc.exitCode === null) {
        if (existsSync(healthFile) && existsSync(attachScript)) {
          try {
            const parsed = JSON.parse(readFileSync(healthFile, "utf8"));
            if (parsed?.bridge?.pid === proc.pid && Number.isSafeInteger(parsed?.serve?.pid)) {
              servePid = parsed.serve.pid;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!servePid) throw new Error(`boot failed to publish health+attach: exit=${proc.exitCode}\n${logs}`);
      return { proc, servePid, getLogs: () => logs };
    };

    const stopBoot = async (proc: ChildProcess, signal: NodeJS.Signals = "SIGTERM") => {
      if (proc.exitCode === null) {
        try { proc.kill(signal); } catch {}
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} resolve(); }, 5_000);
          proc.once("exit", () => { clearTimeout(t); resolve(); });
        });
      }
    };

    const legacyTui = spawn("sleep", ["60"], { stdio: "ignore" });
    activeProcs.push(legacyTui);
    await new Promise((r) => setTimeout(r, 60));
    const legacyTuiTicks = readTicks(legacyTui.pid!)!;
    expect(legacyTuiTicks).toBeDefined();

    try {
      // Moment 1: RUNNING — serve has memory_only + disk_0600, attach script has ZERO secrets & cleanEnv:true!
      const b1 = await startBoot();
      const sEnv1 = readServeEnv(b1.servePid);
      expect(sEnv1.P3_ATT_MEM).toBe(memSecret);
      expect(sEnv1.P3_ATT_DISK).toBe(diskSecret);
      const attText1 = readFileSync(attachScript, "utf8");
      expect(attText1).toContain('"cleanEnv":true');
      expect(attText1).toContain("/usr/bin/env -i");
      expect(attText1).toContain("export ANET_OPENCODE_ATTACH_CLEAN='1'");
      expect(attText1).not.toContain("export OPENCODE_CONFIG_CONTENT=");
      expect(scanDir(root, [
        { value: memSecret, allowVaultGrants: false },
        { value: diskSecret, allowVaultGrants: true },
        { value: bakSecret, allowVaultGrants: true },
      ])).toEqual([]);

      // Moment 2: NORMAL STOP — 0 hits outside active disk_0600 in vault-grants.json
      await stopBoot(b1.proc, "SIGTERM");
      expect(existsSync(attachScript)).toBe(false);
      expect(scanDir(root, [
        { value: memSecret, allowVaultGrants: false },
        { value: diskSecret, allowVaultGrants: true },
        { value: bakSecret, allowVaultGrants: true },
      ])).toEqual([]);

      // Moment 3: SIGKILL with simulated pre-upgrade legacy attach TUI (no cleanEnv) + stale tmp file
      const b2 = await startBoot();
      // Simulate pre-upgrade legacy attach record pointing at live `legacyTui` AND a stale tmp file containing memSecret
      writeFileSync(attachRec, JSON.stringify({
        pid: legacyTui.pid,
        startTicks: legacyTuiTicks,
        pane: "%5",
        gen: "ses_pre_upgrade",
      }), { mode: 0o600 });
      const staleTmp = join(nodeDir, "opencode-attach.sh.tmp-999999-deadbeef01234567");
      writeFileSync(staleTmp, `#!/usr/bin/env bash\nset -eu\nexport P3_ATT_MEM='${memSecret}'\n`, { mode: 0o700 });

      // Revoke BOTH memory_only and disk_0600 grants
      expect((revokeSecretGrant(h, memGrantId) as any).ok).toBe(true);
      expect((revokeSecretGrant(h, diskGrantId) as any).ok).toBe(true);
      await stopBoot(b2.proc, "SIGKILL");
      // Moment 3 check: b2's own whitelisted opencode-attach.sh still has ZERO secrets (only our planted staleTmp has memSecret)
      expect(readFileSync(attachScript, "utf8")).not.toContain(memSecret);
      expect(readFileSync(attachScript, "utf8")).not.toContain(diskSecret);

      // Moment 4: REPLACEMENT BOOT — cleans staleTmp + reaps orphan serve BEFORE preStartSync,
      // does NOT kill live legacyTui, and blocks revoked_cleaned while legacyTui is alive!
      const callsBeforeB3 = syncCalls.length;
      const b3 = await startBoot();
      expect(existsSync(staleTmp)).toBe(false);
      // 0 hits across ALL files (including memory_only & revoked disk_0600)!
      expect(scanDir(root, [
        { value: memSecret, allowVaultGrants: false },
        { value: diskSecret, allowVaultGrants: false },
        { value: bakSecret, allowVaultGrants: true },
      ])).toEqual([]);
      // Legacy TUI was NEVER killed!
      expect(readTicks(legacyTui.pid!)).toBe(legacyTuiTicks);
      // Sync reported hasLiveOrphanChild=true -> Hub MUST NOT prematurely mark revoked_cleaned!
      expect(syncCalls.slice(callsBeforeB3).some((c) => c.hasLiveOrphanChild === true)).toBe(true);
      const grantsWhileTuiAlive = ((listSecretGrants(h, { include_inactive: true }) as any).grants as any[])
        .filter((g) => g.grant_id === memGrantId || g.grant_id === diskGrantId);
      for (const g of grantsWhileTuiAlive) {
        expect(g.sync_state).not.toBe("revoked_cleaned");
      }
      // Stop b3 abruptly (or simulate another window) and confirm legacyTui is STILL alive until user closes it!
      await stopBoot(b3.proc, "SIGKILL");
      expect(readTicks(legacyTui.pid!)).toBe(legacyTuiTicks);

      // Once legacy TUI exits, next boot reports hasLiveOrphanChild=false -> Hub converges revoked_cleaned!
      if (legacyTui.exitCode === null && legacyTui.signalCode === null) {
        const tuiExited = new Promise<void>((r) => legacyTui.once("exit", () => r()));
        legacyTui.kill("SIGKILL");
        await tuiExited;
      }
      const b4 = await startBoot();
      const grantsAfterTuiExit = ((listSecretGrants(h, { include_inactive: true }) as any).grants as any[])
        .filter((g) => g.grant_id === memGrantId || g.grant_id === diskGrantId);
      for (const g of grantsAfterTuiExit) {
        expect(g.sync_state).toBe("revoked_cleaned");
      }
      await stopBoot(b4.proc, "SIGTERM");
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

  // Test 6 (Item 1 & Item 2 real agent-node E2E):
  // Real Hub + real agent-node (OpenCode V2) where provider.env declares allowlist-colliding
  // names (`LC_SECRET`, `HTTP_PROXY`, `COLORTERM`). Proves:
  //   - `opencode serve` receives the real secrets (provider works),
  //   - `opencode-attach.sh` NEVER writes any of those secret values (all three omitted when
  //     absent from startup outer env, and never leaking secret values),
  //   - executing `opencode-attach.sh` from a DIRTY shell holding `PRIMARY_KEY` & colliding
  //     `COLORTERM` scrubs them via `exec /usr/bin/env -i`, preserves PID, keeps password
  //     out of `/proc/<pid>/cmdline`, and exports `ANET_OPENCODE_ATTACH_CLEAN=1`.
  (process.platform === "linux" ? test : test.skip)("real agent-node V2 with provider.env = LC_SECRET / HTTP_PROXY / COLORTERM never leaks secrets to opencode-attach.sh or dirty-shell TUI", async () => {
    const nodeId = uid("v2_collide");
    const h = { userId: owner, isNode: false, networkId: net };
    const nc = { ok: true as const, networkId: net, nodeId, alias: nodeId };

    const lcSecretVal = `sk_lc_secret_${randomBytes(12).toString("hex")}`;
    const httpProxySecretVal = `http://key:${randomBytes(12).toString("hex")}@secret.proxy.local:8443`;
    const colortermSecretVal = `sk_colorterm_${randomBytes(12).toString("hex")}`;
    const dirtyOuterPrimary = `sk_dirty_primary_${randomBytes(12).toString("hex")}`;

    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
      [nodeId, net, nodeId, owner, JSON.stringify({ secret_grants_capable: true, launcher_secrets_delegated: true })],
    );
    vaultUpsert(net, "LC_SECRET", lcSecretVal, undefined, { deliveryMode: "memory_only" });
    vaultUpsert(net, "HTTP_PROXY", httpProxySecretVal, undefined, { deliveryMode: "memory_only" });
    vaultUpsert(net, "COLORTERM", colortermSecretVal);
    expect((createSecretGrants(h, { vault_key: "LC_SECRET", delivery_mode: "memory_only", targets: [{ target_type: "node", target_id: nodeId }] }) as any).ok).toBe(true);
    expect((createSecretGrants(h, { vault_key: "HTTP_PROXY", delivery_mode: "memory_only", targets: [{ target_type: "node", target_id: nodeId }] }) as any).ok).toBe(true);
    expect((createSecretGrants(h, { vault_key: "COLORTERM", targets: [{ target_type: "node", target_id: nodeId }] }) as any).ok).toBe(true);

    const userRoot = `/run/user/${process.getuid!()}`;
    mkdirSync(userRoot, { recursive: true, mode: 0o700 });
    const root = mkdtempSync(join(userRoot, "collide-v2-e2e-"));
    chmodSync(root, 0o700);
    const nodeDir = join(root, "node");
    const projectDir = join(root, "project");
    const customTmp = join(root, "tmp");
    const pkgRoot = join(root, "node_modules", "@opencode", "cli");
    mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
    mkdirSync(projectDir, { recursive: true, mode: 0o700 });
    mkdirSync(customTmp, { recursive: true, mode: 0o700 });
    mkdirSync(join(nodeDir, ".config", "opencode"), { recursive: true, mode: 0o700 });
    mkdirSync(join(pkgRoot, "bin"), { recursive: true, mode: 0o700 });

    const repoRoot = join(import.meta.dir, "..", "..");
    const fakeV2Src = join(repoRoot, "agent-node", "src", "runtime", "opencode-copresence", "fixtures", "fake-opencode-v2.ts");
    const agentNodeEntry = join(repoRoot, "agent-node", "src", "cli.ts");
    const fakeBin = join(pkgRoot, "bin", "opencode.exe");
    const attachReadyFile = join(root, "tui-ready.txt");
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
      name: "@opencode/cli",
      version: "2.0.22",
      bin: { opencode: "./bin/opencode.exe", opencode2: "./bin/opencode.exe" },
    }), { mode: 0o600 });
    // Wrap real fake-opencode-v2.ts so `--server` (attach) writes ready file and stays alive for /proc inspection.
    const fakeV2Code = readFileSync(fakeV2Src, "utf8");
    const wrappedFakeV2 = fakeV2Code.replace(
      'const args = process.argv.slice(2);',
      `const args = process.argv.slice(2);
if (args.includes("--server")) {
  const _fs = require("node:fs");
  const _tmp = ${JSON.stringify(attachReadyFile)} + ".tmp." + process.pid;
  _fs.writeFileSync(_tmp, String(process.pid), { mode: 0o600 });
  _fs.renameSync(_tmp, ${JSON.stringify(attachReadyFile)});
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}`,
    );
    writeFileSync(fakeBin, wrappedFakeV2, { mode: 0o700 });
    chmodSync(fakeBin, 0o700);

    writeFileSync(join(nodeDir, ".config", "opencode", "opencode.json"), JSON.stringify({
      providers: {
        collide: {
          package: "@opencode/ai/providers/openai-compatible",
          env: ["LC_SECRET", "HTTP_PROXY", "COLORTERM"],
          settings: { baseURL: "http://127.0.0.1:19999/v1" },
          models: { m1: {} },
        },
      },
    }), { mode: 0o600 });

    const hub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/mcp" && req.method === "POST") {
          const rpc = await req.json() as any;
          if (rpc?.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "collide-hub", version: "1" } },
            });
          }
          if (rpc?.method === "tools/call") {
            const tool = rpc?.params?.name;
            const args = rpc?.params?.arguments ?? {};
            if (tool === "pull_daemon_provider_snapshots" && args.local_grants) {
              const lg = args.local_grants;
              const localState = Array.isArray(lg) ? lg : (lg.state ?? []);
              const res = syncSecretGrantsForNode(nc, localState, {
                grantPubkey: !Array.isArray(lg) ? lg.pubkey : undefined,
                bootId: !Array.isArray(lg) ? lg.boot_id : undefined,
                hasLiveOrphanChild: !Array.isArray(lg) && lg.has_live_orphan_child === true,
              });
              return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(res) }] } });
            }
            if (tool === "ack_daemon_provider_snapshot" && args.request_id === "sgr_ack") {
              const ackRes = ackSecretGrantsForNode(nc, args.snapshot ?? {});
              return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(ackRes) }] } });
            }
            return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } });
          }
          return Response.json({ jsonrpc: "2.0", id: rpc?.id ?? 1, result: {} });
        }
        if (url.pathname === "/events") {
          return new Response("event: ping\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ ok: true });
      },
    });

    const configPath = join(nodeDir, "config.json");
    writeFileSync(configPath, JSON.stringify({
      id: nodeId,
      alias: nodeId,
      node_id: nodeId,
      network_id: net,
      hub: `http://127.0.0.1:${hub.port}`,
      token: `ntok_collide_${randomBytes(6).toString("hex")}`,
      runtime: "opencode-cli",
      opencodeMode: "copresence",
      opencodeGeneration: "v2",
      model: "collide/m1",
      flags: { opencodeUnsafeTools: true },
      env: { LC_SECRET: {}, HTTP_PROXY: {}, COLORTERM: {} },
    }), { mode: 0o600 });

    const healthFile = join(nodeDir, "opencode-launch-health.json");
    const attachScript = join(nodeDir, "opencode-attach.sh");
    const attachRec = join(nodeDir, "opencode-attach.json");
    const activeProcs: ChildProcess[] = [];

    try {
      let logs = "";
      const nodeProc = spawn(process.execPath, [agentNodeEntry, "--config", configPath, "--no-sse"], {
        cwd: projectDir,
        env: {
          PATH: `${join(pkgRoot, "bin")}:${process.env.PATH ?? ""}`,
          HOME: root,
          TMPDIR: customTmp,
          TERM: "xterm-256color",
          NO_PROXY: "127.0.0.1,localhost",
          ANET_OPENCODE_SAFE_BASE: root,
          ANET_OPENCODE_MODE: "copresence",
          ANET_OPENCODE_BIN: fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_LAUNCHER_SECRETS_DELEGATED: "1",
          ANET_PRESTART_VAULT_SYNC_TIMEOUT_MS: "5000",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeProcs.push(nodeProc);
      nodeProc.stdout?.on("data", (d) => { logs += String(d); });
      nodeProc.stderr?.on("data", (d) => { logs += String(d); });

      let servePid = 0;
      const deadline = Date.now() + 18_000;
      while (Date.now() < deadline && nodeProc.exitCode === null) {
        if (existsSync(healthFile) && existsSync(attachScript)) {
          try {
            const parsed = JSON.parse(readFileSync(healthFile, "utf8"));
            if (parsed?.bridge?.pid === nodeProc.pid && Number.isSafeInteger(parsed?.serve?.pid)) {
              servePid = parsed.serve.pid;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!servePid) throw new Error(`collide boot failed: exit=${nodeProc.exitCode}\n${logs}`);

      // Verify `serve` DOES have all 3 provider credentials so the provider works
      const serveEnvRaw = readFileSync(`/proc/${servePid}/environ`, "utf8");
      expect(serveEnvRaw).toContain(`LC_SECRET=${lcSecretVal}`);
      expect(serveEnvRaw).toContain(`HTTP_PROXY=${httpProxySecretVal}`);
      expect(serveEnvRaw).toContain(`COLORTERM=${colortermSecretVal}`);

      // Verify `opencode-attach.sh` on disk has ZERO of the 3 secret values (COLORTERM had no outer value -> omitted)
      const scriptText = readFileSync(attachScript, "utf8");
      expect(scriptText).not.toContain(lcSecretVal);
      expect(scriptText).not.toContain(httpProxySecretVal);
      expect(scriptText).not.toContain(colortermSecretVal);
      expect(scriptText).not.toContain("LC_SECRET");
      expect(scriptText).not.toContain("HTTP_PROXY");
      expect(scriptText).not.toContain("COLORTERM");

      // Execute `opencode-attach.sh` from a DIRTY shell holding PRIMARY_KEY + secret COLORTERM/LC_SECRET/HTTP_PROXY
      const tuiProc = spawn("bash", [attachScript], {
        stdio: "ignore",
        env: {
          PATH: `${join(pkgRoot, "bin")}:${process.env.PATH ?? ""}`,
          TERM: "tmux-256color",
          TMUX_PANE: "%77",
          PRIMARY_KEY: dirtyOuterPrimary,
          LC_SECRET: lcSecretVal,
          HTTP_PROXY: httpProxySecretVal,
          COLORTERM: colortermSecretVal,
        },
      });
      activeProcs.push(tuiProc);
      let attachReadyPid = 0;
      let rec: any = null;
      const tuiDeadline = Date.now() + 8_000;
      while (Date.now() < tuiDeadline) {
        if (existsSync(attachReadyFile) && existsSync(attachRec)) {
          try {
            const p = Number(readFileSync(attachReadyFile, "utf8").trim());
            const r = JSON.parse(readFileSync(attachRec, "utf8"));
            if (Number.isSafeInteger(p) && p > 0 && Number.isSafeInteger(r?.pid) && r.pid > 0) {
              attachReadyPid = p;
              rec = r;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(attachReadyFile)).toBe(true);
      expect(attachReadyPid).toBe(tuiProc.pid!);
      expect(rec?.pid).toBe(tuiProc.pid!);
      expect(rec?.cleanEnv).toBe(true);
      expect(rec?.pane).toBe("%77");

      const tuiEnvRaw = readFileSync(`/proc/${tuiProc.pid!}/environ`, "utf8");
      expect(tuiEnvRaw).not.toContain(dirtyOuterPrimary);
      expect(tuiEnvRaw).not.toContain(lcSecretVal);
      expect(tuiEnvRaw).not.toContain(httpProxySecretVal);
      expect(tuiEnvRaw).not.toContain(colortermSecretVal);
      expect(tuiEnvRaw).not.toContain("COLORTERM=");
      expect(tuiEnvRaw).toContain("ANET_OPENCODE_ATTACH_CLEAN=1");
      expect(tuiEnvRaw).toContain("TERM=tmux-256color");

      const tuiCmdline = readFileSync(`/proc/${tuiProc.pid!}/cmdline`, "utf8");
      const pwMatch = /export OPENCODE_SERVER_PASSWORD='([^']+)'/.exec(scriptText);
      expect(pwMatch?.[1]).toBeTruthy();
      expect(tuiCmdline).not.toContain(pwMatch![1]);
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

  // Test 7 (Item 3 real Hub + real agent-node E2E):
  // Two concurrent legacy attach TUIs are open simultaneously (opencode-attach.json only records
  // the 2nd one). After revoking the secret & SIGKILLing Boot 1:
  //   - Boot 2 detects BOTH via `/proc` scan & blocks Hub convergence (`revoked_pending_restart`),
  //   - Closing ONLY TUI 2 (the one recorded in `opencode-attach.json`) MUST NOT let Hub converge
  //     to `revoked_cleaned` while TUI 1 is still alive,
  //   - Once TUI 1 also exits, Hub converges to `revoked_cleaned`.
  (process.platform === "linux" ? test : test.skip)("real Hub + agent-node E2E (Item 3): two concurrent legacy attach TUIs keep Hub revoked_pending_restart after closing the 2nd until the 1st also exits", async () => {
    const nodeId = uid("v2_two_tui");
    const h = { userId: owner, isNode: false, networkId: net };
    const nc = { ok: true as const, networkId: net, nodeId, alias: nodeId };

    const memSecret = `mem_two_tui_${randomBytes(12).toString("hex")}`;
    const diskSecret = `disk_two_tui_${randomBytes(12).toString("hex")}`;
    const bakSecret = `bak_two_tui_${randomBytes(12).toString("hex")}`;
    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
      [nodeId, net, nodeId, owner, JSON.stringify({ secret_grants_capable: true, launcher_secrets_delegated: true })],
    );
    vaultUpsert(net, "TWO_TUI_MEM", memSecret, undefined, { deliveryMode: "memory_only" });
    vaultUpsert(net, "TWO_TUI_DISK", diskSecret);
    vaultUpsert(net, "TWO_TUI_BAK", bakSecret);
    const gMem = createSecretGrants(h, { vault_key: "TWO_TUI_MEM", delivery_mode: "memory_only", targets: [{ target_type: "node", target_id: nodeId }] }) as any;
    const gDisk = createSecretGrants(h, { vault_key: "TWO_TUI_DISK", targets: [{ target_type: "node", target_id: nodeId }] }) as any;
    const gBak = createSecretGrants(h, { vault_key: "TWO_TUI_BAK", targets: [{ target_type: "node", target_id: nodeId }] }) as any;
    expect(gMem.ok && gDisk.ok && gBak.ok).toBe(true);
    const memGrantId = gMem.grants[0].grant_id as string;
    const diskGrantId = gDisk.grants[0].grant_id as string;

    const userRoot = `/run/user/${process.getuid!()}`;
    mkdirSync(userRoot, { recursive: true, mode: 0o700 });
    const root = mkdtempSync(join(userRoot, "two-tui-e2e-"));
    chmodSync(root, 0o700);
    const nodeDir = join(root, "node");
    const projectDir = join(root, "project");
    const customTmp = join(root, "tmp");
    const pkgRoot = join(root, "node_modules", "@opencode", "cli");
    mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
    mkdirSync(projectDir, { recursive: true, mode: 0o700 });
    mkdirSync(customTmp, { recursive: true, mode: 0o700 });
    mkdirSync(join(nodeDir, ".config", "opencode"), { recursive: true, mode: 0o700 });
    mkdirSync(join(pkgRoot, "bin"), { recursive: true, mode: 0o700 });

    const repoRoot = join(import.meta.dir, "..", "..");
    const fakeV2Src = join(repoRoot, "agent-node", "src", "runtime", "opencode-copresence", "fixtures", "fake-opencode-v2.ts");
    const agentNodeEntry = join(repoRoot, "agent-node", "src", "cli.ts");
    const fakeBin = join(pkgRoot, "bin", "opencode.exe");
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
      name: "@opencode/cli",
      version: "2.0.22",
      bin: { opencode: "./bin/opencode.exe", opencode2: "./bin/opencode.exe" },
    }), { mode: 0o600 });
    copyFileSync(fakeV2Src, fakeBin);
    chmodSync(fakeBin, 0o700);

    writeFileSync(join(nodeDir, ".config", "opencode", "opencode.json"), JSON.stringify({
      providers: {
        mem: {
          package: "@opencode/ai/providers/openai-compatible",
          env: ["TWO_TUI_MEM"],
          settings: { baseURL: "http://127.0.0.1:19999/v1" },
          models: { "m-mem": {} },
        },
        bak: {
          package: "@opencode/ai/providers/openai-compatible",
          env: ["TWO_TUI_BAK"],
          settings: { baseURL: "http://127.0.0.1:19999/v1" },
          models: { "m-bak": {} },
        },
      },
    }), { mode: 0o600 });

    const hub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/mcp" && req.method === "POST") {
          const rpc = await req.json() as any;
          if (rpc?.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "twotui-hub", version: "1" } },
            });
          }
          if (rpc?.method === "tools/call") {
            const tool = rpc?.params?.name;
            const args = rpc?.params?.arguments ?? {};
            if (tool === "pull_daemon_provider_snapshots" && args.local_grants) {
              const lg = args.local_grants;
              const localState = Array.isArray(lg) ? lg : (lg.state ?? []);
              const res = syncSecretGrantsForNode(nc, localState, {
                grantPubkey: !Array.isArray(lg) ? lg.pubkey : undefined,
                bootId: !Array.isArray(lg) ? lg.boot_id : undefined,
                hasLiveOrphanChild: !Array.isArray(lg) && lg.has_live_orphan_child === true,
              });
              return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(res) }] } });
            }
            if (tool === "ack_daemon_provider_snapshot" && args.request_id === "sgr_ack") {
              const ackRes = ackSecretGrantsForNode(nc, args.snapshot ?? {});
              return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(ackRes) }] } });
            }
            return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } });
          }
          return Response.json({ jsonrpc: "2.0", id: rpc?.id ?? 1, result: {} });
        }
        if (url.pathname === "/events") {
          return new Response("event: ping\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ ok: true });
      },
    });

    const configPath = join(nodeDir, "config.json");
    writeFileSync(configPath, JSON.stringify({
      id: nodeId,
      alias: nodeId,
      node_id: nodeId,
      network_id: net,
      hub: `http://127.0.0.1:${hub.port}`,
      token: `ntok_twotui_${randomBytes(6).toString("hex")}`,
      runtime: "opencode-cli",
      opencodeMode: "copresence",
      opencodeGeneration: "v2",
      model: "bak/m-bak",
      flags: { opencodeUnsafeTools: true },
      env: { TWO_TUI_MEM: {}, TWO_TUI_DISK: {}, TWO_TUI_BAK: {} },
    }), { mode: 0o600 });

    const healthFile = join(nodeDir, "opencode-launch-health.json");
    const attachScript = join(nodeDir, "opencode-attach.sh");
    const attachRec = join(nodeDir, "opencode-attach.json");
    const activeProcs: ChildProcess[] = [];

    const readTicks = (pid: number): string | undefined => {
      try {
        const s = readFileSync(`/proc/${pid}/stat`, "utf8");
        const f = s.slice(s.lastIndexOf(")") + 2).trim().split(/\s+/);
        return f[0] !== "Z" && /^\d+$/.test(f[19] ?? "") ? f[19] : undefined;
      } catch { return undefined; }
    };
    const grantState = (grantId: string) =>
      ((listSecretGrants(h, { include_inactive: true }) as any).grants as any[])
        .find((g) => g.grant_id === grantId)?.sync_state;

    const startBoot = async () => {
      let logs = "";
      const proc = spawn(process.execPath, [agentNodeEntry, "--config", configPath, "--no-sse"], {
        cwd: projectDir,
        env: {
          PATH: `${join(pkgRoot, "bin")}:${process.env.PATH ?? ""}`,
          HOME: root,
          TMPDIR: customTmp,
          ANET_OPENCODE_SAFE_BASE: root,
          ANET_OPENCODE_MODE: "copresence",
          ANET_OPENCODE_BIN: fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_LAUNCHER_SECRETS_DELEGATED: "1",
          ANET_PRESTART_VAULT_SYNC_TIMEOUT_MS: "5000",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeProcs.push(proc);
      proc.stdout?.on("data", (d) => { logs += String(d); });
      nodeLogRef.last = () => logs;
      proc.stderr?.on("data", (d) => { logs += String(d); });
      const deadline = Date.now() + 18_000;
      let servePid = 0;
      while (Date.now() < deadline && proc.exitCode === null) {
        if (existsSync(healthFile) && existsSync(attachScript)) {
          try {
            const parsed = JSON.parse(readFileSync(healthFile, "utf8"));
            if (parsed?.bridge?.pid === proc.pid && Number.isSafeInteger(parsed?.serve?.pid)) {
              servePid = parsed.serve.pid;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!servePid) throw new Error(`two-tui boot failed: exit=${proc.exitCode}\n${logs}`);
      return proc;
    };
    const nodeLogRef = { last: () => "" };
    const killWait = async (proc: ChildProcess, sig: NodeJS.Signals = "SIGKILL") => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const done = new Promise<void>((r) => proc.once("exit", () => r()));
      try { proc.kill(sig); } catch {}
      await done;
    };

    // Spawn 2 concurrent legacy attach TUIs carrying ANET_OPENCODE_ATTACH_GEN + nodeDir config path (NO ANET_OPENCODE_ATTACH_CLEAN)
    const legacyTui1 = spawn("sleep", ["60"], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ANET_OPENCODE_ATTACH_GEN: "ses_old_win1",
        OPENCODE_CONFIG_DIR: join(nodeDir, ".config", "opencode"),
        TWO_TUI_MEM: memSecret,
      },
    });
    const legacyTui2 = spawn("sleep", ["60"], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ANET_OPENCODE_ATTACH_GEN: "ses_old_win2",
        OPENCODE_CONFIG_DIR: join(nodeDir, ".config", "opencode"),
        TWO_TUI_MEM: memSecret,
      },
    });
    activeProcs.push(legacyTui1, legacyTui2);
    await new Promise((r) => setTimeout(r, 80));
    const ticks2 = readTicks(legacyTui2.pid!)!;
    expect(ticks2).toBeDefined();

    try {
      // Boot 1: grant active, opencode-attach.json overwritten by legacyTui2 (legacyTui1 not in json!)
      const b1 = await startBoot();
      writeFileSync(attachRec, JSON.stringify({
        pid: legacyTui2.pid,
        startTicks: ticks2,
        pane: "%2",
        gen: "ses_old_win2",
      }), { mode: 0o600 });

      // Revoke BOTH memory_only and disk_0600 secrets on Hub + SIGKILL Boot 1
      expect((revokeSecretGrant(h, memGrantId) as any).ok).toBe(true);
      expect((revokeSecretGrant(h, diskGrantId) as any).ok).toBe(true);
      await killWait(b1, "SIGKILL");

      // Close ONLY legacyTui2 (the one recorded in opencode-attach.json!) while legacyTui1 stays alive!
      await killWait(legacyTui2, "SIGKILL");

      // Boot 2: opencode-attach.json points to DEAD legacyTui2, so ONLY `/proc` scan sees live legacyTui1!
      // Hub MUST NOT converge either grant to `revoked_cleaned` (disk_0600 -> revoked_pending_restart; memory_only -> pending_revoke)!
      const b2 = await startBoot();
      expect(grantState(memGrantId)).not.toBe("revoked_cleaned");
      expect(grantState(diskGrantId)).toBe("revoked_pending_restart");
      await killWait(b2, "SIGKILL");

      // Now close legacyTui1 too -> Boot 3 converges BOTH grants cleanly to `revoked_cleaned`!
      await killWait(legacyTui1, "SIGKILL");
      const b3 = await startBoot();
      expect(grantState(memGrantId)).toBe("revoked_cleaned");
      expect(grantState(diskGrantId)).toBe("revoked_cleaned");
      await killWait(b3, "SIGTERM");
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

  (process.platform === "linux" ? test : test.skip)("Case (c) real Hub + real agent-node V2: vault grants ONLY (memory_only COLORTERM + disk_0600 TZ, no provider/config/node-secrets) yield 0 hits in opencode-attach.sh and attach /proc environ with positive controls", async () => {
    const reg = register(uid("vo_owner"), "VaultOnlyP@ss1!", undefined, "VaultOnly Owner");
    expect(reg.ok).toBe(true);
    const voNet = reg.network_id!;
    const voOwner = reg.user!.user_id;
    const nodeId = uid("v2_vault_only");
    const h = { userId: voOwner, isNode: false, networkId: voNet };
    const nc = { ok: true as const, networkId: voNet, nodeId, alias: nodeId };

    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4, ?5)",
      [nodeId, voNet, nodeId, voOwner, JSON.stringify({ secret_grants_capable: true, launcher_secrets_delegated: true })],
    );

    const memSecret = `sk_vault_mem_only_${randomBytes(8).toString("hex")}`;
    const diskSecret = `sk_vault_disk_only_${randomBytes(8).toString("hex")}`;
    vaultUpsert(voNet, "COLORTERM", memSecret, undefined, { deliveryMode: "memory_only" });
    vaultUpsert(voNet, "TZ", diskSecret);
    const gMem = createSecretGrants(h, {
      vault_key: "COLORTERM",
      delivery_mode: "memory_only",
      targets: [{ target_type: "node", target_id: nodeId }],
    }) as any;
    const gDisk = createSecretGrants(h, {
      vault_key: "TZ",
      targets: [{ target_type: "node", target_id: nodeId }],
    }) as any;
    expect(gMem.ok).toBe(true);
    expect(gDisk.ok).toBe(true);

    const userRoot = `/run/user/${process.getuid!()}`;
    mkdirSync(userRoot, { recursive: true, mode: 0o700 });
    const root = mkdtempSync(join(userRoot, "vault-only-v2-e2e-"));
    chmodSync(root, 0o700);
    const nodeDir = join(root, "node");
    const projectDir = join(root, "project");
    const customTmp = join(root, "tmp");
    const pkgRoot = join(root, "node_modules", "@opencode", "cli");
    mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
    mkdirSync(projectDir, { recursive: true, mode: 0o700 });
    mkdirSync(customTmp, { recursive: true, mode: 0o700 });
    mkdirSync(join(pkgRoot, "bin"), { recursive: true, mode: 0o700 });

    const repoRoot = join(import.meta.dir, "..", "..");
    const fakeV2Src = join(repoRoot, "agent-node", "src", "runtime", "opencode-copresence", "fixtures", "fake-opencode-v2.ts");
    const agentNodeEntry = join(repoRoot, "agent-node", "src", "cli.ts");
    const fakeBin = join(pkgRoot, "bin", "opencode.exe");
    const attachReadyFile = join(root, "tui-ready.txt");
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({
      name: "@opencode/cli",
      version: "2.0.22",
      bin: { opencode: "./bin/opencode.exe", opencode2: "./bin/opencode.exe" },
    }), { mode: 0o600 });
    const fakeV2Code = readFileSync(fakeV2Src, "utf8").replace(
      "const args = process.argv.slice(2);",
      `const args = process.argv.slice(2);
if (args.includes("--server")) {
  const _fs = require("node:fs");
  const _tmp = ${JSON.stringify(attachReadyFile)} + ".tmp." + process.pid;
  _fs.writeFileSync(_tmp, String(process.pid), { mode: 0o600 });
  _fs.renameSync(_tmp, ${JSON.stringify(attachReadyFile)});
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}`,
    );
    writeFileSync(fakeBin, fakeV2Code, { mode: 0o700 });
    chmodSync(fakeBin, 0o700);

    const hub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/mcp" && req.method === "POST") {
          const rpc = await req.json() as any;
          if (rpc?.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "vault-only-hub", version: "1" } },
            });
          }
          if (rpc?.method === "tools/call") {
            const tool = rpc?.params?.name;
            const args = rpc?.params?.arguments ?? {};
            if (tool === "pull_daemon_provider_snapshots" && args.local_grants) {
              const lg = args.local_grants;
              const localState = Array.isArray(lg) ? lg : (lg.state ?? []);
              const res = syncSecretGrantsForNode(nc, localState, {
                grantPubkey: !Array.isArray(lg) ? lg.pubkey : undefined,
                bootId: !Array.isArray(lg) ? lg.boot_id : undefined,
                hasLiveOrphanChild: !Array.isArray(lg) && lg.has_live_orphan_child === true,
              });
              return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(res) }] } });
            }
            if (tool === "ack_daemon_provider_snapshot" && args.request_id === "sgr_ack") {
              const ackRes = ackSecretGrantsForNode(nc, args.snapshot ?? {});
              return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(ackRes) }] } });
            }
            return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] } });
          }
          return Response.json({ jsonrpc: "2.0", id: rpc?.id ?? 1, result: {} });
        }
        if (url.pathname === "/events") {
          return new Response("event: ping\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ ok: true });
      },
    });

    // No provider.env, no node-secrets.json, no secrets.env, empty config.env!
    const configPath = join(nodeDir, "config.json");
    writeFileSync(configPath, JSON.stringify({
      id: nodeId,
      alias: nodeId,
      node_id: nodeId,
      network_id: voNet,
      hub: `http://127.0.0.1:${hub.port}`,
      token: `ntok_vo_${randomBytes(6).toString("hex")}`,
      runtime: "opencode-cli",
      opencodeMode: "copresence",
      opencodeGeneration: "v2",
      model: "openai/gpt-4o",
      flags: { opencodeUnsafeTools: true },
      env: {},
    }), { mode: 0o600 });

    const healthFile = join(nodeDir, "opencode-launch-health.json");
    const attachScript = join(nodeDir, "opencode-attach.sh");
    const attachRec = join(nodeDir, "opencode-attach.json");
    const activeProcs: ChildProcess[] = [];

    try {
      let logs = "";
      const nodeProc = spawn(process.execPath, [agentNodeEntry, "--config", configPath, "--no-sse"], {
        cwd: projectDir,
        env: {
          PATH: `${join(pkgRoot, "bin")}:${process.env.PATH ?? ""}`,
          HOME: root,
          TMPDIR: customTmp,
          TERM: "xterm-256color",
          NO_COLOR: "1",
          LANG: "C.UTF-8",
          NO_PROXY: "127.0.0.1,localhost",
          ANET_OPENCODE_SAFE_BASE: root,
          ANET_OPENCODE_MODE: "copresence",
          ANET_OPENCODE_BIN: fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_PRESTART_VAULT_SYNC_TIMEOUT_MS: "5000",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeProcs.push(nodeProc);
      nodeProc.stdout?.on("data", (d) => { logs += String(d); });
      nodeProc.stderr?.on("data", (d) => { logs += String(d); });

      let servePid = 0;
      const deadline = Date.now() + 18_000;
      while (Date.now() < deadline && nodeProc.exitCode === null) {
        if (existsSync(healthFile) && existsSync(attachScript)) {
          try {
            const parsed = JSON.parse(readFileSync(healthFile, "utf8"));
            if (parsed?.bridge?.pid === nodeProc.pid && Number.isSafeInteger(parsed?.serve?.pid)) {
              servePid = parsed.serve.pid;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!servePid) throw new Error(`vault-only boot failed: exit=${nodeProc.exitCode}\n${logs}`);

      // Verify delivery modes on disk AND that BOTH vault grants genuinely arrived in `serve` env
      const vaultFileText = readFileSync(join(nodeDir, "vault-grants.json"), "utf8");
      expect(vaultFileText).toContain(diskSecret);
      expect(vaultFileText).not.toContain(memSecret);

      const serveEnvRaw = readFileSync(`/proc/${servePid}/environ`, "utf8");
      expect(serveEnvRaw).toContain(`COLORTERM=${memSecret}`);
      expect(serveEnvRaw).toContain(`TZ=${diskSecret}`);

      // Verify opencode-attach.sh has 0 hits for BOTH memory_only and disk_0600 secrets,
      // while non-colliding allowlisted positive controls (NO_COLOR=1, LANG=C.UTF-8) ARE exported
      const scriptText = readFileSync(attachScript, "utf8");
      expect(scriptText).not.toContain(memSecret);
      expect(scriptText).not.toContain(diskSecret);
      expect(scriptText).toContain("export NO_COLOR='1'");
      expect(scriptText).toContain("export LANG='C.UTF-8'");

      // Execute opencode-attach.sh with a clean minimal caller env and inspect running attach /proc environ
      const tuiProc = spawn("bash", [attachScript], {
        stdio: "ignore",
        env: {
          PATH: "/usr/bin:/bin",
          TERM: "xterm-256color",
        },
      });
      activeProcs.push(tuiProc);
      let attachReadyPid = 0;
      const tuiDeadline = Date.now() + 8_000;
      while (Date.now() < tuiDeadline) {
        if (existsSync(attachReadyFile) && existsSync(attachRec)) {
          try {
            const p = Number(readFileSync(attachReadyFile, "utf8").trim());
            const r = JSON.parse(readFileSync(attachRec, "utf8"));
            if (Number.isSafeInteger(p) && p > 0 && Number.isSafeInteger(r?.pid) && r.pid > 0) {
              attachReadyPid = p;
              break;
            }
          } catch {}
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(attachReadyFile)).toBe(true);
      expect(attachReadyPid).toBe(tuiProc.pid!);

      const tuiEnvRaw = readFileSync(`/proc/${tuiProc.pid!}/environ`, "utf8");
      expect(tuiEnvRaw).not.toContain(memSecret);
      expect(tuiEnvRaw).not.toContain(diskSecret);
      expect(tuiEnvRaw).toContain("NO_COLOR=1");
      expect(tuiEnvRaw).toContain("LANG=C.UTF-8");
      expect(tuiEnvRaw).toContain("ANET_OPENCODE_ATTACH_CLEAN=1");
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
});
