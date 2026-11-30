// Real-process verification for P1 ③:
// 1. Offline-revoked key on disk `vault-grants.json` is deleted BEFORE `opencode serve` spawns,
//    so the very first online serve NEVER inherits the revoked secret and Hub gets `hot_applied` immediately.
// 2. Offline-granted `memory_only` X25519-sealed secret is pulled BEFORE `opencode serve` spawns,
//    reaches `/proc/<servePid>/environ` on first boot, and NEVER writes `vault-grants.json` to disk.
// 3. Slow/hanging Hub times out cleanly within `ANET_PRESTART_VAULT_SYNC_TIMEOUT_MS`, boots from
//    existing disk grants, and reports `vault_sync_boot_state: "timeout_fallback"`.
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHotSecretController } from "./hot-secrets";
import { LAUNCH_HEALTH_FILE } from "./opencode-copresence/launcher-health";
import { sealSecretForNode } from "./secret-envelope";
import {
  operateVaultGrants,
  preStartSyncVaultGrants,
  readRevokedVaultKeyNames,
  reconcileVaultGrants,
  REVOKED_VAULT_KEYS_FILE,
} from "./vault-grants";

const FAKE_V2 = join(import.meta.dir, "opencode-copresence", "fixtures", "fake-opencode-v2.ts");
const AGENT_NODE_ENTRY = join(import.meta.dir, "..", "cli.ts");

function readProcEnvironMap(pid: number): Record<string, string> | null {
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

function setupNodeFixture(prefix: string, nodeId: string, providers: Record<string, unknown>, configEnv: Record<string, unknown>) {
  const userRoot = `/run/user/${process.getuid!()}`;
  mkdirSync(userRoot, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(userRoot, prefix));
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
  const fakeBin = join(pkgRoot, "bin", "opencode.exe");
  copyFileSync(FAKE_V2, fakeBin);
  chmodSync(fakeBin, 0o700);

  const ocPath = join(nodeDir, ".config", "opencode", "opencode.json");
  writeFileSync(ocPath, JSON.stringify({ providers }), { mode: 0o600 });
  chmodSync(ocPath, 0o600);

  return { root, nodeDir, projectDir, fakeBin, configPath: join(nodeDir, "config.json"), nodeId };
}

describe("pre-start vault-grants sync before resident serve (P1 ③)", () => {
  const dirs: string[] = [];
  const procs: ChildProcess[] = [];

  afterEach(async () => {
    const runningProcs = procs.splice(0);
    for (const p of runningProcs) {
      try { p.kill("SIGTERM"); } catch {}
    }
    await new Promise((r) => setTimeout(r, 250));
    for (const p of runningProcs) {
      try { p.kill("SIGKILL"); } catch {}
    }
    for (const d of dirs.splice(0)) {
      try {
        const healthPath = join(d, "node", LAUNCH_HEALTH_FILE);
        if (existsSync(healthPath)) {
          const h = JSON.parse(readFileSync(healthPath, "utf8"));
          const servePid = Number(h?.serve?.pid);
          if (Number.isSafeInteger(servePid) && servePid > 1) {
            try { process.kill(-servePid, "SIGKILL"); } catch {}
            try { process.kill(servePid, "SIGKILL"); } catch {}
          }
        }
      } catch {}
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("offline-revoked key is wiped before serve spawns AND offline memory_only key enters serve without disk write", async () => {
    if (process.platform !== "linux" || typeof process.getuid !== "function") return;
    const nodeId = "node_p3_prestart_1";
    const netId = "net_p3_prestart_1";
    const f = setupNodeFixture(
      "oc-p3-sync-",
      nodeId,
      {
        stub: {
          name: "Stub",
          package: "@opencode/ai/providers/openai-compatible",
          env: ["P3_MEM_KEY"],
          models: { "stub-model": { name: "stub-model" } },
        },
      },
      { P3_MEM_KEY: { _envRef: "P3_MEM_KEY" } },
    );
    dirs.push(f.root);

    // Seed stale revoked key on disk `vault-grants.json` (simulates offline revoke while node was down)
    const staleSecret = `stale_revoked_${randomBytes(8).toString("hex")}`;
    const memSecret = `mem_only_live_${randomBytes(8).toString("hex")}`;
    writeFileSync(join(f.nodeDir, "vault-grants.json"), JSON.stringify({
      schema: 1,
      node_id: nodeId,
      network_id: netId,
      updated_at: Date.now() - 60_000,
      grants: {
        COLORTERM: { grant_id: "sgr_stale_1", vault_key: "COLORTERM", version: 1, delivery_mode: "disk_0600", value: staleSecret },
      },
    }), { mode: 0o600 });

    const acks: any[] = [];
    const snapshots: any[] = [];
    let pullCount = 0;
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
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake-hub", version: "1" } },
            });
          }
          if (body?.method === "tools/call") {
            const name = body.params?.name;
            const args = body.params?.arguments ?? {};
            if (name === "report_status" && args.config_snapshot) {
              snapshots.push(args.config_snapshot);
            }
            if (name === "pull_daemon_provider_snapshots" && args.local_grants) {
              pullCount += 1;
              const lg = args.local_grants;
              const localState: any[] = Array.isArray(lg) ? lg : (lg.state ?? []);
              const pubkey: string | undefined = !Array.isArray(lg) ? lg.pubkey : undefined;
              const hasStale = localState.some((x) => x.env_name === "COLORTERM");
              const hasMem = localState.some((x) => x.env_name === "P3_MEM_KEY");
              const upserts = !hasMem && pubkey ? [{
                grant_id: "sgr_mem_1",
                vault_key: "P3_MEM_KEY",
                env_name: "P3_MEM_KEY",
                version: 1,
                delivery_mode: "memory_only",
                sealed: sealSecretForNode(memSecret, pubkey, `${netId}|${nodeId}|sgr_mem_1|1`),
              }] : [];
              const deletes = hasStale ? [{ grant_id: "sgr_stale_1", env_name: "COLORTERM" }] : [];
              return Response.json({
                jsonrpc: "2.0", id: body.id,
                result: { content: [{ type: "text", text: JSON.stringify({ ok: true, sealed: true, upserts, deletes }) }] },
              });
            }
            if (name === "ack_daemon_provider_snapshot" && args.request_id === "sgr_ack") {
              acks.push(args.snapshot);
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

    try {
      writeFileSync(f.configPath, JSON.stringify({
        node_id: nodeId,
        network_id: netId,
        alias: "p3-sync-node",
        runtime: "opencode-cli",
        model: "stub/stub-model",
        opencodeGeneration: "v2",
        hub: `http://127.0.0.1:${hub.port}`,
        token: "ntok_p3_sync",
        flags: { opencodeUnsafeTools: true },
        env: { P3_MEM_KEY: {} },
      }), { mode: 0o600 });

      const child = spawn(process.execPath, [AGENT_NODE_ENTRY, "--config", f.configPath, "--alias", "p3-sync-node", "--runtime", "opencode-cli"], {
        cwd: f.projectDir,
        env: {
          PATH: process.env.PATH,
          HOME: f.root,
          ANET_OPENCODE_BIN: f.fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_OPENCODE_MODE: "copresence",
          ANET_SCOPED_SECRETS_DELEGATED: nodeId,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      procs.push(child);
      let logs = "";
      child.stdout?.on("data", (d) => { logs += String(d); });
      child.stderr?.on("data", (d) => { logs += String(d); });

      const healthFile = join(f.nodeDir, LAUNCH_HEALTH_FILE);
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !existsSync(healthFile) && child.exitCode === null) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!existsSync(healthFile)) {
        throw new Error(`opencode serve did not start (exit=${child.exitCode}); logs:\n${logs}`);
      }

      const health = JSON.parse(readFileSync(healthFile, "utf8"));
      const servePid = Number(health?.serve?.pid);
      expect(servePid).toBeGreaterThan(1);
      const serveEnv = readProcEnvironMap(servePid)!;
      // 1) Offline-revoked key NEVER reached the very first serve process, and disk file is gone!
      expect(serveEnv.COLORTERM).toBeUndefined();
      expect(existsSync(join(f.nodeDir, "vault-grants.json"))).toBe(false);
      // 2) Offline memory_only key reached the very first serve process without touching disk!
      expect(serveEnv.P3_MEM_KEY).toBe(memSecret);
      expect(pullCount).toBeGreaterThan(0);
      // 3) Pre-start ACK reported `hot_applied` for both delete and memory_only upsert immediately!
      expect(acks.length).toBeGreaterThan(0);
      expect(acks[0].deleted).toEqual([{ grant_id: "sgr_stale_1", env_name: "COLORTERM", activation: "hot_applied" }]);
      expect(acks[0].applied).toEqual([{ grant_id: "sgr_mem_1", env_name: "P3_MEM_KEY", version: 1, delivery_mode: "memory_only", activation: "hot_applied" }]);
      expect(snapshots.some((s) => s.vault_sync_boot_state === "synced")).toBe(true);
    } finally {
      hub.stop(true);
    }
  }, 25_000);

  test("hanging Hub times out bounded pre-start sync, boots with disk grants, and reports timeout_fallback", async () => {
    if (process.platform !== "linux" || typeof process.getuid !== "function") return;
    const nodeId = "node_p3_timeout_1";
    const netId = "net_p3_timeout_1";
    const f = setupNodeFixture(
      "oc-p3-to-",
      nodeId,
      {
        stub: {
          name: "Stub",
          package: "@opencode/ai/providers/openai-compatible",
          env: ["P3_DISK_KEY"],
          models: { "stub-model": { name: "stub-model" } },
        },
      },
      { P3_DISK_KEY: { _envRef: "P3_DISK_KEY" } },
    );
    dirs.push(f.root);

    const diskSecret = `disk_fallback_${randomBytes(8).toString("hex")}`;
    writeFileSync(join(f.nodeDir, "vault-grants.json"), JSON.stringify({
      schema: 1,
      node_id: nodeId,
      network_id: netId,
      updated_at: Date.now(),
      grants: {
        P3_DISK_KEY: { grant_id: "sgr_disk_1", vault_key: "P3_DISK_KEY", version: 1, delivery_mode: "disk_0600", value: diskSecret },
      },
    }), { mode: 0o600 });

    const snapshots: any[] = [];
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
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake-hub", version: "1" } },
            });
          }
          if (body?.method === "tools/call") {
            const name = body.params?.name;
            const args = body.params?.arguments ?? {};
            if (name === "report_status" && args.config_snapshot) {
              snapshots.push(args.config_snapshot);
            }
            if (name === "pull_daemon_provider_snapshots" && args.local_grants) {
              // Deliberately hang longer than ANET_PRESTART_VAULT_SYNC_TIMEOUT_MS
              await new Promise((r) => setTimeout(r, 3_000));
              return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "slow" }) }] } });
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

    try {
      writeFileSync(f.configPath, JSON.stringify({
        node_id: nodeId,
        network_id: netId,
        alias: "p3-to-node",
        runtime: "opencode-cli",
        model: "stub/stub-model",
        opencodeGeneration: "v2",
        hub: `http://127.0.0.1:${hub.port}`,
        token: "ntok_p3_to",
        flags: { opencodeUnsafeTools: true },
        env: { P3_DISK_KEY: { _envRef: "P3_DISK_KEY" } },
      }), { mode: 0o600 });

      const child = spawn(process.execPath, [AGENT_NODE_ENTRY, "--config", f.configPath, "--alias", "p3-to-node", "--runtime", "opencode-cli"], {
        cwd: f.projectDir,
        env: {
          PATH: process.env.PATH,
          HOME: f.root,
          ANET_OPENCODE_BIN: f.fakeBin,
          ANET_OPENCODE_VERSION: "2.0.22",
          ANET_OPENCODE_MODE: "copresence",
          ANET_SCOPED_SECRETS_DELEGATED: nodeId,
          ANET_PRESTART_VAULT_SYNC_TIMEOUT_MS: "350",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      procs.push(child);

      const healthFile = join(f.nodeDir, LAUNCH_HEALTH_FILE);
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !existsSync(healthFile) && child.exitCode === null) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(existsSync(healthFile)).toBe(true);
      const health = JSON.parse(readFileSync(healthFile, "utf8"));
      const serveEnv = readProcEnvironMap(Number(health.serve.pid))!;
      // Booted from existing disk grant without hanging!
      expect(serveEnv.P3_DISK_KEY).toBe(diskSecret);
      expect(snapshots.some((s) => s.vault_sync_boot_state === "timeout_fallback")).toBe(true);
    } finally {
      hub.stop(true);
    }
  }, 25_000);

  test("Repro JA/JB/JC: timed-out pre-start sync aborts late response and NEVER lets subsequent SSE reconcile inherit applyBeforeRuntimeStart", async () => {
    const mkd = () => {
      const d = mkdtempSync(join(tmpdir(), "p3-jajb-"));
      chmodSync(d, 0o700);
      writeFileSync(join(d, "config.json"), JSON.stringify({ node_id: "node_jajb", network_id: "net_jajb" }), { mode: 0o600 });
      dirs.push(d);
      return d;
    };

    const makeSlowHub = (delayMs: number) => {
      const acks: any[] = [];
      return {
        acks,
        hub: async (name: string, args: any) => {
          if (name === "pull_daemon_provider_snapshots") {
            await new Promise((r) => setTimeout(r, delayMs));
            const has = (args.local_grants?.state?.length ?? 0) > 0;
            return { ok: true, upserts: [], deletes: has ? [{ grant_id: "g1", env_name: "ZZ_K" }] : [] };
          }
          if (name === "ack_daemon_provider_snapshot") {
            acks.push(args.snapshot);
          }
          return { ok: true };
        },
      };
    };

    // JA: Hub answers after timeout -> pre-start run is aborted; late response drops silently (NO hot_applied!).
    {
      const d = mkd();
      operateVaultGrants(d, { upserts: [{ grant_id: "g1", vault_key: "K", env_name: "ZZ_K", version: 1, value: "OLD" }] });
      const env: NodeJS.ProcessEnv = { ZZ_K: "OLD", PATH: process.env.PATH };
      const ctrl = createHotSecretController({
        nodeDir: d,
        env,
        shadowedKeys: new Set(),
        initialManagedKeys: ["ZZ_K"],
        hotCapable: false,
        isBusy: () => false,
      });
      const h = makeSlowHub(550);
      const outcome = await preStartSyncVaultGrants({
        callCommHub: h.hub,
        nodeDir: d,
        nodeId: "node_ja",
        networkId: "net_jajb",
        warn: () => {},
        timeoutMs: 200,
        onSecretChanged: (info) => ctrl.applyBeforeRuntimeStart(info),
      });
      expect(outcome).toBe("timeout");
      await new Promise((r) => setTimeout(r, 700));
      const activations = h.acks.flatMap((x) => x.deleted ?? []).map((x: any) => x.activation);
      expect(activations).not.toContain("hot_applied");
      expect(env.ZZ_K).toBe("OLD");
    }

    // JB: First live SSE reconcileVaultGrants right after timeout MUST use applyAfterPersist (`next_start`), NEVER stale pre-start deps!
    {
      const d = mkd();
      operateVaultGrants(d, { upserts: [{ grant_id: "g1", vault_key: "K", env_name: "ZZ_K", version: 1, value: "OLD" }] });
      const env: NodeJS.ProcessEnv = { ZZ_K: "OLD", PATH: process.env.PATH };
      const ctrl = createHotSecretController({
        nodeDir: d,
        env,
        shadowedKeys: new Set(),
        initialManagedKeys: ["ZZ_K"],
        hotCapable: false,
        isBusy: () => false,
      });
      const h = makeSlowHub(450);
      const base = { callCommHub: h.hub, nodeDir: d, nodeId: "node_jb", networkId: "net_jajb", warn: () => {} };
      const outcome = await preStartSyncVaultGrants({
        ...base,
        timeoutMs: 200,
        onSecretChanged: (info) => ctrl.applyBeforeRuntimeStart(info),
      });
      expect(outcome).toBe("timeout");
      await reconcileVaultGrants({
        ...base,
        onSecretChanged: (info) => ctrl.applyAfterPersist(info),
      });
      const activations = h.acks.flatMap((x) => x.deleted ?? []).map((x: any) => x.activation);
      expect(activations).toEqual(["next_start"]);
    }

    // JC: Fast Hub completes inside timeout -> returns "synced" and removes env.ZZ_K before runtime start.
    {
      const d = mkd();
      operateVaultGrants(d, { upserts: [{ grant_id: "g1", vault_key: "K", env_name: "ZZ_K", version: 1, value: "OLD" }] });
      const env: NodeJS.ProcessEnv = { ZZ_K: "OLD" };
      const ctrl = createHotSecretController({
        nodeDir: d,
        env,
        shadowedKeys: new Set(),
        initialManagedKeys: ["ZZ_K"],
        hotCapable: false,
        isBusy: () => false,
      });
      const h = makeSlowHub(10);
      const outcome = await preStartSyncVaultGrants({
        callCommHub: h.hub,
        nodeDir: d,
        nodeId: "node_jc",
        networkId: "net_jajb",
        warn: () => {},
        timeoutMs: 2_000,
        onSecretChanged: (info) => ctrl.applyBeforeRuntimeStart(info),
      });
      expect(outcome).toBe("synced");
      expect(env.ZZ_K).toBeUndefined();
      const activations = h.acks.flatMap((x) => x.deleted ?? []).map((x: any) => x.activation);
      expect(activations).toEqual(["hot_applied"]);
    }
  }, 15_000);

  test("Item 3: timeout AFTER operateVaultGrants persists does NOT abort; routes callbacks via applyAfterPersist and completes ACK", async () => {
    const mkd = (nodeId: string) => {
      const d = mkdtempSync(join(tmpdir(), "p1-post-persist-"));
      dirs.push(d);
      writeFileSync(join(d, "config.json"), JSON.stringify({ node_id: nodeId, network_id: "net_pp" }), { mode: 0o600 });
      return d;
    };

    // Case A (hot-capable runtime, e.g. claude/codex):
    // Hub answers fast -> operateVaultGrants persists grant v1 -> slow callback pushes past timeoutMs.
    // Startup unblocks with "timeout", remaining/straddling callback runs via applyAfterPersist
    // updating live env immediately, AND Hub receives the ACK (grant does NOT stick in pending_sync!).
    {
      const nodeId = "node_pp_hot";
      const d = mkd(nodeId);
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
      const ctrl = createHotSecretController({
        nodeDir: d,
        env,
        shadowedKeys: new Set(),
        initialManagedKeys: [],
        hotCapable: true,
        isBusy: () => false,
      });
      const acks: any[] = [];
      const postTimeoutKeys: string[] = [];
      const hub = async (name: string, args: Record<string, unknown>) => {
        if (name === "pull_daemon_provider_snapshots") {
          return {
            ok: true,
            sealed: false,
            upserts: [
              { grant_id: "g_pp_1", vault_key: "K1", env_name: "ZZ_PP_K1", version: 1, value: "NEW_VAL_1" },
              { grant_id: "g_pp_2", vault_key: "K2", env_name: "ZZ_PP_K2", version: 1, value: "NEW_VAL_2" },
            ],
            deletes: [],
            revoked_env_names: [],
          };
        }
        if (name === "ack_daemon_provider_snapshot") {
          acks.push(args.snapshot);
        }
        return { ok: true };
      };

      const outcome = await preStartSyncVaultGrants({
        callCommHub: hub,
        nodeDir: d,
        nodeId,
        networkId: "net_pp",
        warn: () => {},
        timeoutMs: 200,
        onSecretChanged: async (info) => {
          // Simulate slow first pre-start callback straddling past 200ms timeout AFTER persist.
          await new Promise((r) => setTimeout(r, 320));
          return ctrl.applyBeforeRuntimeStart(info);
        },
        onSecretChangedAfterTimeout: async (info) => {
          if (info.key) postTimeoutKeys.push(info.key);
          return ctrl.applyAfterPersist(info);
        },
      });
      expect(outcome).toBe("timeout");
      // Disk was already persisted before timeout.
      expect(existsSync(join(d, "vault-grants.json"))).toBe(true);

      // Wait for background post-persist callbacks + ACK to settle.
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && acks.length === 0) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(acks.length).toBe(1);
      // Both keys ran through live applyAfterPersist and updated live env immediately!
      expect(postTimeoutKeys).toEqual(["ZZ_PP_K1", "ZZ_PP_K2"]);
      expect(env.ZZ_PP_K1).toBe("NEW_VAL_1");
      expect(env.ZZ_PP_K2).toBe("NEW_VAL_2");
      expect(acks[0].applied).toEqual([
        { grant_id: "g_pp_1", env_name: "ZZ_PP_K1", version: 1, delivery_mode: "disk_0600", activation: "hot_applied" },
        { grant_id: "g_pp_2", env_name: "ZZ_PP_K2", version: 1, delivery_mode: "disk_0600", activation: "hot_applied" },
      ]);
    }

    // Case B (non-hot-capable resident runtime, e.g. opencode serve already booting after timeout):
    // Straddling callback + subsequent callback MUST NOT falsely report pre-start `hot_applied`;
    // both route through applyAfterPersist (`next_start`) AND Hub receives the ACK!
    {
      const nodeId = "node_pp_cold";
      const d = mkd(nodeId);
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
      const ctrl = createHotSecretController({
        nodeDir: d,
        env,
        shadowedKeys: new Set(),
        initialManagedKeys: [],
        hotCapable: false,
        isBusy: () => false,
      });
      const acks: any[] = [];
      const hub = async (name: string, args: Record<string, unknown>) => {
        if (name === "pull_daemon_provider_snapshots") {
          return {
            ok: true,
            sealed: false,
            upserts: [
              { grant_id: "g_cold_1", vault_key: "C1", env_name: "ZZ_COLD_1", version: 1, value: "COLD_VAL_1" },
            ],
            deletes: [],
            revoked_env_names: [],
          };
        }
        if (name === "ack_daemon_provider_snapshot") {
          acks.push(args.snapshot);
        }
        return { ok: true };
      };
      const outcome = await preStartSyncVaultGrants({
        callCommHub: hub,
        nodeDir: d,
        nodeId,
        networkId: "net_pp",
        warn: () => {},
        timeoutMs: 200,
        onSecretChanged: async (info) => {
          await new Promise((r) => setTimeout(r, 320));
          return ctrl.applyBeforeRuntimeStart(info);
        },
        onSecretChangedAfterTimeout: async (info) => ctrl.applyAfterPersist(info),
      });
      expect(outcome).toBe("timeout");
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && acks.length === 0) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(acks.length).toBe(1);
      expect(acks[0].applied).toEqual([
        { grant_id: "g_cold_1", env_name: "ZZ_COLD_1", version: 1, delivery_mode: "disk_0600", activation: "next_start" },
      ]);
    }

    // Subcase C: Multi-grant batch without onSecretChangedAfterTimeout — once timeout fires
    // mid-batch during KEY_1, KEY_2 MUST NOT invoke pre-start onSecretChanged and BOTH fail closed to `next_start`.
    {
      const nodeId = "node_pp_multi_failclosed";
      const d = mkdtempSync(join(tmpdir(), "p1-pp-multi-"));
      dirs.push(d);
      writeFileSync(join(d, "config.json"), JSON.stringify({ node_id: nodeId, network_id: "net_pp" }), { mode: 0o600 });
      const acks: any[] = [];
      const prestartInvoked: string[] = [];
      const hub = async (name: string, args: Record<string, unknown>) => {
        if (name === "pull_daemon_provider_snapshots") {
          return {
            ok: true,
            sealed: false,
            upserts: [
              { grant_id: "g_m1", vault_key: "M1", env_name: "ZZ_M1", version: 1, value: "MV1" },
              { grant_id: "g_m2", vault_key: "M2", env_name: "ZZ_M2", version: 1, value: "MV2" },
            ],
            deletes: [],
            revoked_env_names: [],
          };
        }
        if (name === "ack_daemon_provider_snapshot") {
          acks.push(args.snapshot);
        }
        return { ok: true };
      };
      const outcome = await preStartSyncVaultGrants({
        callCommHub: hub,
        nodeDir: d,
        nodeId,
        networkId: "net_pp",
        warn: () => {},
        timeoutMs: 200,
        onSecretChanged: async (info) => {
          prestartInvoked.push(info.key ?? "");
          await new Promise((r) => setTimeout(r, 320));
          return "hot_applied";
        },
      });
      expect(outcome).toBe("timeout");
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && acks.length === 0) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(acks.length).toBe(1);
      // KEY_2 never called the pre-start callback after timeout!
      expect(prestartInvoked).toEqual(["ZZ_M1"]);
      expect(acks[0].applied).toEqual([
        { grant_id: "g_m1", env_name: "ZZ_M1", version: 1, delivery_mode: "disk_0600", activation: "next_start" },
        { grant_id: "g_m2", env_name: "ZZ_M2", version: 1, delivery_mode: "disk_0600", activation: "next_start" },
      ]);
    }
  }, 15_000);

  test("revoked_env_names vs revoked-vault-keys.json precedence: Hub authoritative online, local cache offline, re-grant clears both, typo stays excluded", async () => {
    const nodeId = "node_rev_prec";
    const d = mkdtempSync(join(tmpdir(), "p1-rev-prec-"));
    dirs.push(d);
    writeFileSync(join(d, "config.json"), JSON.stringify({ node_id: nodeId, network_id: "net_rev" }), { mode: 0o600 });

    const observedInMemory = new Set<string>();
    const replaceObserved = (names: string[]) => {
      observedInMemory.clear();
      for (const k of names) observedInMemory.add(k);
    };

    // 1. Offline revocation of memory_only grant (upserts=[], deletes=[], Hub returns revoked_env_names=["ZZ_REV_KEY"]):
    //    Hub is authoritative -> persists revoked-vault-keys.json AND updates in-memory set!
    const out1 = await preStartSyncVaultGrants({
      callCommHub: async () => ({
        ok: true,
        sealed: false,
        upserts: [],
        deletes: [],
        revoked_env_names: ["ZZ_REV_KEY"],
      }),
      nodeDir: d,
      nodeId,
      networkId: "net_rev",
      warn: () => {},
      onRevokedEnvNames: replaceObserved,
    });
    expect(out1).toBe("synced");
    expect(readRevokedVaultKeyNames(d)).toEqual(["ZZ_REV_KEY"]);
    expect([...observedInMemory]).toEqual(["ZZ_REV_KEY"]);
    expect(observedInMemory.has("ZZ_TYPO_NEVER_GRANTED")).toBe(false);

    // 2. Subsequent offline boot (Hub unreachable) -> local revoked-vault-keys.json fallback is preserved!
    const out2 = await preStartSyncVaultGrants({
      callCommHub: async () => {
        throw new Error("ECONNREFUSED");
      },
      nodeDir: d,
      nodeId,
      networkId: "net_rev",
      warn: () => {},
      onRevokedEnvNames: replaceObserved,
    });
    expect(out2).toBe("unreachable");
    expect(readRevokedVaultKeyNames(d)).toEqual(["ZZ_REV_KEY"]);
    expect([...observedInMemory]).toEqual(["ZZ_REV_KEY"]);

    // 3. Legacy Hub without revoked_env_names field (undefined) -> preserves local revoked-vault-keys.json!
    await reconcileVaultGrants({
      callCommHub: async () => ({ ok: true, sealed: false, upserts: [], deletes: [] }),
      nodeDir: d,
      nodeId,
      networkId: "net_rev",
      warn: () => {},
      onRevokedEnvNames: replaceObserved,
    });
    expect(readRevokedVaultKeyNames(d)).toEqual(["ZZ_REV_KEY"]);

    // 4. Online re-grant: Hub returns revoked_env_names=[] (even with zero or non-zero diff) ->
    //    Hub clears BOTH revoked-vault-keys.json (file removed) AND in-memory set!
    const out4 = await preStartSyncVaultGrants({
      callCommHub: async (name) => {
        if (name === "pull_daemon_provider_snapshots") {
          return {
            ok: true,
            sealed: false,
            upserts: [{ grant_id: "g_regrant", vault_key: "ZZ_REV_KEY", env_name: "ZZ_REV_KEY", version: 2, value: "REGRANTED" }],
            deletes: [],
            revoked_env_names: [],
          };
        }
        return { ok: true };
      },
      nodeDir: d,
      nodeId,
      networkId: "net_rev",
      warn: () => {},
      onRevokedEnvNames: replaceObserved,
    });
    expect(out4).toBe("synced");
    expect(readRevokedVaultKeyNames(d)).toEqual([]);
    expect(existsSync(join(d, REVOKED_VAULT_KEYS_FILE))).toBe(false);
    expect([...observedInMemory]).toEqual([]);

    // 5. Node Layer 2 defense-in-depth: even if an older/incomplete Hub returns `revoked_env_names: []`
    //    in the SAME response as `deletes: [{ env_name: "ZZ_REV_KEY" }]`, the deleted key MUST stay
    //    in both `revoked-vault-keys.json` and `onRevokedEnvNames`.
    const out5 = await preStartSyncVaultGrants({
      callCommHub: async (name) => {
        if (name === "pull_daemon_provider_snapshots") {
          return {
            ok: true,
            sealed: false,
            upserts: [],
            deletes: [{ grant_id: "g_regrant", env_name: "ZZ_REV_KEY" }],
            revoked_env_names: [],
          };
        }
        return { ok: true };
      },
      nodeDir: d,
      nodeId,
      networkId: "net_rev",
      warn: () => {},
      onRevokedEnvNames: replaceObserved,
    });
    expect(out5).toBe("synced");
    expect(readRevokedVaultKeyNames(d)).toEqual(["ZZ_REV_KEY"]);
    expect([...observedInMemory]).toEqual(["ZZ_REV_KEY"]);

    // 6. >64 revoked keys (70 keys) MUST NOT be truncated at 64, and `revoked_env_names_truncated: true`
    //    MUST merge with existing disk cache instead of dropping tail names.
    const bulk70 = Array.from({ length: 70 }, (_, i) => `ZZ_BULK_${String(i).padStart(2, "0")}`);
    const out6 = await preStartSyncVaultGrants({
      callCommHub: async () => ({
        ok: true,
        sealed: false,
        upserts: [],
        deletes: [],
        revoked_env_names: bulk70,
      }),
      nodeDir: d,
      nodeId,
      networkId: "net_rev",
      warn: () => {},
      onRevokedEnvNames: replaceObserved,
    });
    expect(out6).toBe("synced");
    expect(readRevokedVaultKeyNames(d).length).toBe(70);
    expect(readRevokedVaultKeyNames(d)).toContain("ZZ_BULK_69");
    expect(observedInMemory.has("ZZ_BULK_69")).toBe(true);

    // Truncated Hub snapshot only carries first 2 keys -> MUST merge and keep ZZ_BULK_69!
    await reconcileVaultGrants({
      callCommHub: async () => ({
        ok: true,
        sealed: false,
        upserts: [],
        deletes: [],
        revoked_env_names: ["ZZ_BULK_00", "ZZ_EXTRA_TRUNC"],
        revoked_env_names_truncated: true,
      }),
      nodeDir: d,
      nodeId,
      networkId: "net_rev",
      warn: () => {},
      onRevokedEnvNames: replaceObserved,
    });
    const afterTrunc = readRevokedVaultKeyNames(d);
    expect(afterTrunc.length).toBe(71);
    expect(afterTrunc).toContain("ZZ_BULK_69");
    expect(afterTrunc).toContain("ZZ_EXTRA_TRUNC");
  });

  test("post-persist timeout + SSE coalesced again pass still schedules retry when pass 2 callback throws", async () => {
    const nodeId = "node_pp_again_retry";
    const d = mkdtempSync(join(tmpdir(), "p1-pp-again-"));
    dirs.push(d);
    writeFileSync(join(d, "config.json"), JSON.stringify({ node_id: nodeId, network_id: "net_pp" }), { mode: 0o600 });

    const acks: any[] = [];
    let pullCalls = 0;
    let sseCbCalls = 0;
    const hub = async (name: string, args: Record<string, unknown>) => {
      if (name === "pull_daemon_provider_snapshots") {
        pullCalls += 1;
        if (pullCalls === 1) {
          return {
            ok: true,
            sealed: false,
            upserts: [{ grant_id: "g_p1", vault_key: "K1", env_name: "ZZ_P1", version: 1, value: "V1" }],
            deletes: [],
            revoked_env_names: [],
          };
        }
        if (pullCalls === 2) {
          return {
            ok: true,
            sealed: false,
            upserts: [{ grant_id: "g_p2", vault_key: "K2", env_name: "ZZ_P2", version: 1, value: "V2" }],
            deletes: [],
            revoked_env_names: [],
          };
        }
        return { ok: true, sealed: false, upserts: [], deletes: [], revoked_env_names: [] };
      }
      if (name === "ack_daemon_provider_snapshot") {
        acks.push(args.snapshot);
      }
      return { ok: true };
    };

    let releasePrestartCb!: () => void;
    const prestartCbGate = new Promise<void>((r) => { releasePrestartCb = r; });

    const outcome = await preStartSyncVaultGrants({
      callCommHub: hub,
      nodeDir: d,
      nodeId,
      networkId: "net_pp",
      warn: () => {},
      timeoutMs: 200,
      retryDelaysMs: [40, 80],
      onSecretChanged: async () => {
        await prestartCbGate;
        return "hot_applied";
      },
      onSecretChangedAfterTimeout: async () => "hot_applied",
    });
    expect(outcome).toBe("timeout");

    // While pass 1 is still finishing in background after post-persist timeout, live SSE joins -> `again = true`!
    const ssePromise = reconcileVaultGrants({
      callCommHub: hub,
      nodeDir: d,
      nodeId,
      networkId: "net_pp",
      warn: () => {},
      retryDelaysMs: [40, 80],
      onSecretChanged: async (info) => {
        if (info.key === "ZZ_P2") {
          sseCbCalls += 1;
          if (sseCbCalls === 1) throw new Error("transient_pass2_failure");
        }
        return "hot_applied";
      },
    });
    releasePrestartCb();
    await ssePromise;

    // Pass 2 failed on ZZ_P2; because state.disableRetry was cleared, a retry pass MUST run and ACK ZZ_P2!
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && !acks.some((a) => Array.isArray(a.applied) && a.applied.some((x: any) => x.grant_id === "g_p2" && x.activation === "hot_applied"))) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(sseCbCalls).toBe(2);
    expect(acks.some((a) => Array.isArray(a.applied) && a.applied.some((x: any) => x.grant_id === "g_p2" && x.activation === "hot_applied"))).toBe(true);
  }, 15_000);
});
