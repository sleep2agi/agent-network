// #6178 — Regression tests for legacy nodes whose local config.json omits `network_id`.
// Verifies unified `resolvedNetworkId` precedence (config -> ANET_NETWORK_ID -> global config -> Hub),
// Hub runtime adoption + immediate Vault sync & status refresh, `external_secret_server` refusal boundary,
// unchanged behavior when `config.network_id` already exists, and zero secret plaintext in logs/ACKs.

import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSecretKeys } from "../node-secret-keys.js";
import { readIndependentNodeEnv, readScopedNodeEnv, setMemoryVaultGrantsRecords } from "../shared/scoped-secret-env.js";
import { createHotSecretController } from "./hot-secrets.js";
import { operateNodeSecrets, reconcileNodeSecrets } from "./node-secrets.js";
import {
  createResolvedNetworkIdState,
  extractAuthMeNetworkId,
  extractHubNetworkId,
  normalizeNetworkId,
  persistMissingConfigNetworkId,
  resolveNodeSecretsGate,
} from "./resolved-network-id.js";
import { sealSecretForNode } from "./secret-envelope.js";
import { operateVaultGrants, reconcileVaultGrants } from "./vault-grants.js";

const AGENT_NODE_ENTRY = join(import.meta.dir, "..", "cli.ts");

const tempDirs: string[] = [];
const spawnedProcs: ChildProcess[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  const running = spawnedProcs.splice(0);
  for (const p of running) {
    try { p.kill("SIGTERM"); } catch {}
  }
  if (running.length > 0) {
    await new Promise((r) => setTimeout(r, 150));
    for (const p of running) {
      try { p.kill("SIGKILL"); } catch {}
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    setMemoryVaultGrantsRecords(dir, {});
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("#6178 resolved-network-id pure contract", () => {
  test("strict precedence: config.network_id > ANET_NETWORK_ID > globalConfig.network_id > Hub", () => {
    const fromConfig = createResolvedNetworkIdState({
      configNetworkId: "net_cfg",
      envNetworkId: "net_env",
      globalConfigNetworkId: "net_global",
    });
    expect(fromConfig.current()).toBe("net_cfg");
    expect(fromConfig.source()).toBe("config");
    expect(fromConfig.isConfigPinned()).toBe(true);
    expect(fromConfig.adoptFromHub("net_hub", "register")).toEqual({
      adopted: false,
      networkId: "net_cfg",
      source: "config",
    });

    const fromEnv = createResolvedNetworkIdState({
      configNetworkId: "",
      envNetworkId: "net_env",
      globalConfigNetworkId: "net_global",
    });
    expect(fromEnv.current()).toBe("net_env");
    expect(fromEnv.source()).toBe("env");
    expect(fromEnv.isConfigPinned()).toBe(false);
    expect(fromEnv.adoptFromHub("net_hub", "register").adopted).toBe(false);

    const fromGlobal = createResolvedNetworkIdState({
      configNetworkId: undefined,
      envNetworkId: "   ",
      globalConfigNetworkId: "net_global",
    });
    expect(fromGlobal.current()).toBe("net_global");
    expect(fromGlobal.source()).toBe("global_config");
    expect(fromGlobal.adoptFromHub("net_hub", "register").adopted).toBe(false);

    const adoptedEvents: Array<{ networkId: string; from: string }> = [];
    const fromHub = createResolvedNetworkIdState({
      configNetworkId: undefined,
      envNetworkId: undefined,
      globalConfigNetworkId: undefined,
      onHubAdopted: (info) => adoptedEvents.push(info),
    });
    expect(fromHub.current()).toBe("");
    expect(fromHub.source()).toBe("none");
    expect(fromHub.adoptFromHub("net_hub_1", "register")).toEqual({
      adopted: true,
      networkId: "net_hub_1",
      source: "hub",
    });
    expect(adoptedEvents).toEqual([{ networkId: "net_hub_1", from: "register" }]);
    // One-shot adoption: second Hub value cannot mutate an already-adopted network_id
    expect(fromHub.adoptFromHub("net_hub_2", "org_whoami")).toEqual({
      adopted: false,
      networkId: "net_hub_1",
      source: "hub",
    });
    expect(adoptedEvents).toHaveLength(1);
  });

  test("extractors validate inputs and never guess from multi-network user token lists", () => {
    expect(normalizeNetworkId(" net_ok ")).toBe("net_ok");
    expect(normalizeNetworkId("net bad")).toBe("");
    expect(normalizeNetworkId("net\0bad")).toBe("");
    expect(normalizeNetworkId("a".repeat(201))).toBe("");

    expect(extractAuthMeNetworkId({
      ok: true,
      current_network: "net_cur",
      credential: { kind: "node", network_id: "net_cred" },
    })).toBe("net_cred");
    expect(extractAuthMeNetworkId({
      ok: true,
      current_network: "net_cur",
      credential: { kind: "user" },
    })).toBe("net_cur");
    expect(extractAuthMeNetworkId({
      ok: true,
      current_network: null,
      credential: { kind: "user" },
      networks: [{ network_id: "net_a" }, { network_id: "net_b" }],
    })).toBe("");
    expect(extractAuthMeNetworkId({ ok: false, current_network: "net_x" })).toBe("");

    expect(extractHubNetworkId({ ok: true, network_id: "net_reg" })).toBe("net_reg");
    expect(extractHubNetworkId({ ok: true, team: { network_id: "net_team" } })).toBe("net_team");
    expect(extractHubNetworkId({ ok: false, network_id: "net_err" })).toBe("");
  });

  test("resolveNodeSecretsGate enables legacy nodes and preserves external_secret_server refusal", () => {
    expect(resolveNodeSecretsGate({
      nodeSecretsDir: "/home/user/.anet/nodes/legacy",
      configNodeId: "n_legacy",
      resolvedNetworkId: "net_resolved",
      externalSecretServer: false,
    })).toEqual({
      eligible: true,
      nodeSecretsCapable: true,
      secretGrantsCapable: true,
      externalSecretServer: false,
    });

    // External secret server MUST strictly refuse secret_grants_capable even when resolvedNetworkId is present
    expect(resolveNodeSecretsGate({
      nodeSecretsDir: "/home/user/.anet/nodes/ext",
      configNodeId: "n_ext",
      resolvedNetworkId: "net_resolved",
      externalSecretServer: true,
    })).toEqual({
      eligible: true,
      nodeSecretsCapable: true,
      secretGrantsCapable: false,
      externalSecretServer: true,
    });

    // Missing resolvedNetworkId or configNodeId or nodeSecretsDir -> not eligible
    expect(resolveNodeSecretsGate({
      nodeSecretsDir: "/home/user/.anet/nodes/legacy",
      configNodeId: "n_legacy",
      resolvedNetworkId: "",
      externalSecretServer: false,
    }).eligible).toBe(false);
    expect(resolveNodeSecretsGate({
      nodeSecretsDir: "/home/user/.anet/nodes/legacy",
      configNodeId: "",
      resolvedNetworkId: "net_resolved",
      externalSecretServer: false,
    }).eligible).toBe(false);
  });

  test("persistMissingConfigNetworkId backfills only missing network_id and rejects conflicts", () => {
    const dir = makeTempDir("anet-backfill-");
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ node_id: "n_1", alias: "legacy", model: "gpt-5.4" }), { mode: 0o600 });
    chmodSync(cfgPath, 0o600);

    expect(persistMissingConfigNetworkId(cfgPath, "n_1", "net_backfilled")).toBe(true);
    const updated = JSON.parse(readFileSync(cfgPath, "utf8"));
    expect(updated).toEqual({ node_id: "n_1", alias: "legacy", model: "gpt-5.4", network_id: "net_backfilled" });
    if (process.platform !== "win32") {
      expect(statSync(cfgPath).mode & 0o077).toBe(0);
    }

    // Matching network_id is a strict no-op
    expect(persistMissingConfigNetworkId(cfgPath, "n_1", "net_backfilled")).toBe(false);
    // Conflicting network_id or node_id throws fail-closed
    expect(() => persistMissingConfigNetworkId(cfgPath, "n_1", "net_other")).toThrow("invalid_node_identity");
    expect(() => persistMissingConfigNetworkId(cfgPath, "n_wrong", "net_backfilled")).toThrow("invalid_node_identity");
  });
});

describe("#6178 vault-grants & node-secrets compatibility for legacy config.json", () => {
  test("legacy node without config.network_id syncs disk_0600 & memory_only grants with zero plaintext leak", async () => {
    const dir = makeTempDir("anet-legacy-vg-");
    const cfgPath = join(dir, "config.json");
    const nodeId = "n_legacy_vg";
    const netId = "net_legacy_vg";
    writeFileSync(cfgPath, JSON.stringify({ node_id: nodeId, alias: "legacy-node" }), { mode: 0o600 });
    chmodSync(cfgPath, 0o600);

    // 1) memory_only grant succeeds WITHOUT touching config.json or writing vault-grants.json
    const memVal = `mem_secret_${randomBytes(8).toString("hex")}`;
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    const ctrl = createHotSecretController({
      nodeDir: dir,
      env,
      shadowedKeys: new Set(),
      initialManagedKeys: [],
      hotCapable: true,
      isBusy: () => false,
    });
    const acks: any[] = [];
    await reconcileVaultGrants({
      nodeDir: dir,
      nodeId,
      networkId: netId,
      warn: () => {},
      onSecretChanged: (info) => ctrl.applyAfterPersist(info),
      callCommHub: async (name, args) => {
        if (name === "pull_daemon_provider_snapshots") {
          const pubkey = (args.local_grants as any)?.pubkey;
          return {
            ok: true,
            sealed: true,
            upserts: [{
              grant_id: "sgr_mem_legacy",
              vault_key: "LEGACY_MEM_TOKEN",
              env_name: "LEGACY_MEM_TOKEN",
              version: 1,
              delivery_mode: "memory_only",
              sealed: sealSecretForNode(memVal, pubkey, `${netId}|${nodeId}|sgr_mem_legacy|1`),
            }],
            deletes: [],
          };
        }
        if (name === "ack_daemon_provider_snapshot") acks.push(args.snapshot);
        return { ok: true };
      },
    });
    expect(env.LEGACY_MEM_TOKEN).toBe(memVal);
    expect(existsSync(join(dir, "vault-grants.json"))).toBe(false);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).network_id).toBeUndefined();
    expect(JSON.stringify(acks)).not.toContain(memVal);
    expect(acks[0].applied[0]).toMatchObject({ grant_id: "sgr_mem_legacy", activation: "hot_applied" });

    // 2) disk_0600 grant safely backfills missing config.network_id so readScopedNodeEnv & collectSecretKeys work
    const diskVal = `disk_secret_${randomBytes(8).toString("hex")}`;
    await reconcileVaultGrants({
      nodeDir: dir,
      nodeId,
      networkId: netId,
      warn: () => {},
      onSecretChanged: (info) => ctrl.applyAfterPersist(info),
      callCommHub: async (name, args) => {
        if (name === "pull_daemon_provider_snapshots") {
          const pubkey = (args.local_grants as any)?.pubkey;
          return {
            ok: true,
            sealed: true,
            upserts: [{
              grant_id: "sgr_disk_legacy",
              vault_key: "LEGACY_DISK_TOKEN",
              env_name: "LEGACY_DISK_TOKEN",
              version: 1,
              delivery_mode: "disk_0600",
              sealed: sealSecretForNode(diskVal, pubkey, `${netId}|${nodeId}|sgr_disk_legacy|1`),
            }],
            deletes: [],
          };
        }
        if (name === "ack_daemon_provider_snapshot") acks.push(args.snapshot);
        return { ok: true };
      },
    });
    expect(env.LEGACY_DISK_TOKEN).toBe(diskVal);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).network_id).toBe(netId);
    expect(readScopedNodeEnv(dir)).toMatchObject({
      LEGACY_MEM_TOKEN: memVal,
      LEGACY_DISK_TOKEN: diskVal,
    });
    expect(collectSecretKeys(dir)).toContain("LEGACY_DISK_TOKEN");
    expect(JSON.stringify(acks)).not.toContain(diskVal);
  });

  test("legacy node without config.network_id handles node_secrets list/put while pinned config rejects mismatch", async () => {
    const dir = makeTempDir("anet-legacy-ns-");
    const cfgPath = join(dir, "config.json");
    const nodeId = "n_legacy_ns";
    const netId = "net_legacy_ns";
    writeFileSync(cfgPath, JSON.stringify({ node_id: nodeId, alias: "legacy-ns" }), { mode: 0o600 });
    chmodSync(cfgPath, 0o600);

    const listReq = {
      request_id: `nsk_${randomUUID()}`,
      network_id: netId,
      daemon_node_id: null,
      node_id: nodeId,
      action: "list",
      expires_at: Date.now() + 60_000,
    };
    const putVal = `ns_secret_${randomBytes(8).toString("hex")}`;
    const putReq = {
      request_id: `nsk_${randomUUID()}`,
      network_id: netId,
      daemon_node_id: null,
      node_id: nodeId,
      action: "put",
      key: "LEGACY_NODE_KEY",
      value: putVal,
      revision: 0,
      expires_at: Date.now() + 60_000,
    };

    const acked: any[] = [];
    let pullRound = 0;
    await reconcileNodeSecrets({
      nodeDir: dir,
      nodeId,
      networkId: netId,
      warn: () => {},
      callCommHub: async (name, args) => {
        if (name === "pull_daemon_provider_snapshots") {
          pullRound += 1;
          return { ok: true, requests: pullRound === 1 ? [listReq, putReq] : [] };
        }
        if (name === "ack_daemon_provider_snapshot") acked.push(args);
        return { ok: true };
      },
    });
    expect(acked).toHaveLength(2);
    expect(acked[0].snapshot).toMatchObject({ network_id: netId, node_id: nodeId, revision: 0, keys: [] });
    expect(acked[1].snapshot).toMatchObject({
      network_id: netId,
      node_id: nodeId,
      revision: 1,
      keys: [{ key: "LEGACY_NODE_KEY", source: "node" }],
    });
    expect(JSON.stringify(acked)).not.toContain(putVal);
    expect(readIndependentNodeEnv(dir)).toEqual({ LEGACY_NODE_KEY: putVal });

    // Once config.json has network_id, mismatched networkId is strictly rejected in both modules
    expect(() => operateVaultGrants(dir, {
      upserts: [{ grant_id: "g_bad", vault_key: "K", env_name: "K", version: 1, value: "v" }],
    }, { networkId: "net_wrong" })).toThrow("invalid_node_identity");
    expect(() => operateNodeSecrets(dir, {
      ...listReq,
      network_id: "net_wrong",
    }, { networkId: "net_wrong" })).toThrow("invalid_secret_request");
  });
});

describe("#6178 real agent-node startup & runtime adoption", () => {
  interface MockHubOptions {
    authMe?: () => unknown;
    registerResponse?: (callIndex: number, args: Record<string, unknown>) => Record<string, unknown>;
    whoamiResponse?: () => Record<string, unknown>;
    vaultSecretValue?: string;
    expectedNetId: string;
    nodeId: string;
  }

  function startMockHub(opts: MockHubOptions) {
    const snapshots: Array<{ callIndex: number; network_id?: unknown; snapshot: Record<string, any> }> = [];
    const registerCalls: Array<{ network_id?: unknown }> = [];
    const vaultPulls: Array<{ local_grants: unknown }> = [];
    const vaultAcks: any[] = [];
    let reportCount = 0;

    const BunGlobal: any = (globalThis as any).Bun;
    const hub = BunGlobal.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req: Request) {
        const url = new URL(req.url);
        if (url.pathname === "/api/auth/me") {
          return Response.json(opts.authMe ? opts.authMe() : { ok: false });
        }
        if (url.pathname === "/mcp" && req.method === "POST") {
          const body: any = await req.json();
          if (body?.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mock-hub", version: "1" } },
            });
          }
          if (body?.method === "tools/call") {
            const name = body.params?.name;
            const args = body.params?.arguments ?? {};
            if (name === "report_status") {
              reportCount += 1;
              if (args.config_snapshot) {
                snapshots.push({ callIndex: reportCount, network_id: args.network_id, snapshot: args.config_snapshot });
              } else {
                registerCalls.push({ network_id: args.network_id });
              }
              const extra = opts.registerResponse ? opts.registerResponse(reportCount, args) : {};
              return Response.json({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: JSON.stringify({ ok: true, alias: args.alias, ...extra }) }] },
              });
            }
            if (name === "org_whoami") {
              const res = opts.whoamiResponse ? opts.whoamiResponse() : { ok: true, source: "none" };
              return Response.json({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: JSON.stringify(res) }] },
              });
            }
            if (name === "pull_daemon_provider_snapshots" && args.local_grants !== undefined) {
              vaultPulls.push({ local_grants: args.local_grants });
              const lg = args.local_grants;
              const localState: any[] = Array.isArray(lg) ? lg : (lg.state ?? []);
              const pubkey: string | undefined = !Array.isArray(lg) ? lg.pubkey : undefined;
              const alreadyHas = localState.some((x) => x.env_name === "LEGACY_VAULT_SECRET");
              const upserts = !alreadyHas && pubkey && opts.vaultSecretValue
                ? [{
                    grant_id: "sgr_e2e_6178",
                    vault_key: "LEGACY_VAULT_SECRET",
                    env_name: "LEGACY_VAULT_SECRET",
                    version: 1,
                    delivery_mode: "memory_only",
                    sealed: sealSecretForNode(
                      opts.vaultSecretValue,
                      pubkey,
                      `${opts.expectedNetId}|${opts.nodeId}|sgr_e2e_6178|1`,
                    ),
                  }]
                : [];
              return Response.json({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: JSON.stringify({ ok: true, sealed: true, upserts, deletes: [] }) }] },
              });
            }
            if (name === "ack_daemon_provider_snapshot" && args.request_id === "sgr_ack") {
              vaultAcks.push(args.snapshot);
            }
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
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
    return { hub, snapshots, registerCalls, vaultPulls, vaultAcks };
  }

  async function waitUntil(cond: () => boolean, timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (cond()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return cond();
  }

  function spawnLegacyNode(opts: {
    homeDir: string;
    nodeDir: string;
    config: Record<string, unknown>;
    extraEnv?: Record<string, string>;
  }) {
    const cfgPath = join(opts.nodeDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify(opts.config), { mode: 0o600 });
    chmodSync(cfgPath, 0o600);
    const workDir = join(opts.homeDir, "work");
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: opts.homeDir,
      ...(opts.extraEnv ?? {}),
    };
    const child = spawn(
      process.execPath,
      [AGENT_NODE_ENTRY, "--config", cfgPath, "--alias", String(opts.config.alias), "--runtime", String(opts.config.runtime ?? "claude")],
      { cwd: workDir, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    spawnedProcs.push(child);
    let logs = "";
    child.stdout?.on("data", (d) => { logs += String(d); });
    child.stderr?.on("data", (d) => { logs += String(d); });
    return { child, cfgPath, getLogs: () => logs };
  }

  test("resolves via ANET_NETWORK_ID, global ~/.anet/config.json, and Hub register response; triggers Vault sync", async () => {
    const scenarios = [
      { name: "ANET_NETWORK_ID", netId: "net_env_6178", mode: "env" as const },
      { name: "global ~/.anet/config.json", netId: "net_global_6178", mode: "global" as const },
      { name: "Hub register response", netId: "net_register_6178", mode: "register" as const },
    ];

    for (const sc of scenarios) {
      const root = makeTempDir(`anet-6178-${sc.mode}-`);
      const nodeDir = join(root, ".anet", "nodes", `legacy-${sc.mode}`);
      mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
      if (sc.mode === "global") {
        const globalCfg = join(root, ".anet", "config.json");
        writeFileSync(globalCfg, JSON.stringify({ network_id: sc.netId }), { mode: 0o600 });
        chmodSync(globalCfg, 0o600);
      }

      const secretVal = `vault_e2e_${sc.mode}_${randomBytes(6).toString("hex")}`;
      const nodeId = `node_6178_${sc.mode}`;
      const mock = startMockHub({
        expectedNetId: sc.netId,
        nodeId,
        vaultSecretValue: secretVal,
        registerResponse: (_idx, args) => (!args.config_snapshot && sc.mode === "register" ? { network_id: sc.netId } : {}),
      });

      try {
        const { getLogs } = spawnLegacyNode({
          homeDir: root,
          nodeDir,
          config: {
            node_id: nodeId,
            alias: `legacy-${sc.mode}`,
            runtime: "claude",
            hub: `http://127.0.0.1:${mock.hub.port}`,
            token: `ntok_legacy_${sc.mode}`,
          },
          extraEnv: sc.mode === "env" ? { ANET_NETWORK_ID: sc.netId } : {},
        });

        const ok = await waitUntil(
          () => mock.snapshots.some((s) => s.snapshot.secret_grants_capable === true) && mock.vaultAcks.length > 0,
          12_000,
        );
        if (!ok) {
          throw new Error(`[${sc.name}] timed out; snapshots=${JSON.stringify(mock.snapshots)} acks=${JSON.stringify(mock.vaultAcks)} logs:\n${getLogs()}`);
        }

        const capSnap = mock.snapshots.find((s) => s.snapshot.secret_grants_capable === true)!;
        expect(capSnap.network_id).toBe(sc.netId);
        expect(capSnap.snapshot.node_secrets_capable).toBe(true);
        expect(capSnap.snapshot.secret_grants_capable).toBe(true);
        expect(capSnap.snapshot.secrets_hot_capable).toBe(true);
        expect(mock.vaultPulls.length).toBeGreaterThan(0);
        expect(mock.vaultAcks[0].applied).toEqual([
          {
            grant_id: "sgr_e2e_6178",
            env_name: "LEGACY_VAULT_SECRET",
            version: 1,
            delivery_mode: "memory_only",
            activation: "hot_applied",
          },
        ]);
        // Never leak secret or token plaintext in logs or ACKs
        expect(getLogs()).not.toContain(secretVal);
        expect(getLogs()).not.toContain(`ntok_legacy_${sc.mode}`);
        expect(JSON.stringify(mock.vaultAcks)).not.toContain(secretVal);
      } finally {
        mock.hub.stop(true);
      }
    }
  }, 30_000);

  test("runtime Hub network_id adoption after initial report_status refreshes capabilities and starts Vault sync", async () => {
    const root = makeTempDir("anet-6178-late-");
    const nodeDir = join(root, ".anet", "nodes", "legacy-late");
    mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
    const nodeId = "node_6178_late";
    const netId = "net_late_6178";
    const secretVal = `vault_late_${randomBytes(6).toString("hex")}`;

    const mock = startMockHub({
      expectedNetId: netId,
      nodeId,
      vaultSecretValue: secretVal,
      // Initial register (#1) omits network_id; initial report_status (#2) returns authoritative network_id
      registerResponse: (callIndex) => (callIndex === 2 ? { network_id: netId } : {}),
    });

    try {
      const { getLogs } = spawnLegacyNode({
        homeDir: root,
        nodeDir,
        config: {
          node_id: nodeId,
          alias: "legacy-late",
          runtime: "claude",
          hub: `http://127.0.0.1:${mock.hub.port}`,
          token: "ntok_legacy_late",
        },
      });

      const ok = await waitUntil(
        () => mock.snapshots.some((s) => s.snapshot.secret_grants_capable === true) && mock.vaultAcks.length > 0,
        12_000,
      );
      if (!ok) {
        throw new Error(`late adoption timed out; snapshots=${JSON.stringify(mock.snapshots)} logs:\n${getLogs()}`);
      }
      // First config_snapshot lacked network_id, then adopted snapshot turned on both flags!
      expect(mock.snapshots[0].snapshot.node_secrets_capable).toBeUndefined();
      expect(mock.snapshots[0].snapshot.secret_grants_capable).toBeUndefined();
      const refreshed = mock.snapshots.find((s) => s.snapshot.secret_grants_capable === true)!;
      expect(refreshed.network_id).toBe(netId);
      expect(refreshed.snapshot.node_secrets_capable).toBe(true);
      expect(refreshed.snapshot.secret_grants_capable).toBe(true);
      expect(mock.vaultAcks[0].applied[0]).toMatchObject({
        grant_id: "sgr_e2e_6178",
        env_name: "LEGACY_VAULT_SECRET",
        activation: "hot_applied",
      });
      expect(getLogs()).not.toContain(secretVal);
    } finally {
      mock.hub.stop(true);
    }
  }, 20_000);

  test("external_secret_server still strictly refuses secret_grants_capable; config.network_id remains 100% unchanged", async () => {
    // Part A: external_secret_server refuses secret_grants_capable even with resolved network_id
    {
      const root = makeTempDir("anet-6178-ext-");
      const nodeDir = join(root, ".anet", "nodes", "legacy-ext");
      mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
      const nodeId = "node_6178_ext";
      const netId = "net_ext_6178";
      const mock = startMockHub({
        expectedNetId: netId,
        nodeId,
        vaultSecretValue: "never_pulled",
      });
      try {
        const { getLogs } = spawnLegacyNode({
          homeDir: root,
          nodeDir,
          config: {
            node_id: nodeId,
            alias: "legacy-ext",
            runtime: "opencode-cli",
            opencodeSharedServerUrl: "http://127.0.0.1:4096",
            hub: `http://127.0.0.1:${mock.hub.port}`,
            token: "ntok_legacy_ext",
          },
          extraEnv: { ANET_NETWORK_ID: netId },
        });
        const ok = await waitUntil(() => mock.snapshots.length > 0, 10_000);
        if (!ok) throw new Error(`ext node did not report snapshot; logs:\n${getLogs()}`);
        const snap = mock.snapshots[0].snapshot;
        expect(snap.node_secrets_capable).toBe(true);
        expect(snap.external_secret_server).toBe(true);
        expect(snap.secret_grants_capable).toBeUndefined();
        expect(snap.secrets_hot_capable).toBeUndefined();
        expect(mock.vaultPulls).toHaveLength(0);
      } finally {
        mock.hub.stop(true);
      }
    }

    // Part B: config.json already has network_id -> ignores env/global/Hub overrides, preserves exact config.json
    {
      const root = makeTempDir("anet-6178-pinned-");
      const nodeDir = join(root, ".anet", "nodes", "pinned-node");
      mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
      const globalCfg = join(root, ".anet", "config.json");
      writeFileSync(globalCfg, JSON.stringify({ network_id: "net_global_ignored" }), { mode: 0o600 });
      chmodSync(globalCfg, 0o600);

      const nodeId = "node_6178_pinned";
      const pinnedNet = "net_pinned_6178";
      const secretVal = `vault_pinned_${randomBytes(6).toString("hex")}`;
      const mock = startMockHub({
        expectedNetId: pinnedNet,
        nodeId,
        vaultSecretValue: secretVal,
        authMe: () => ({ ok: true, user: { username: "u", role: "user" }, current_network: "net_hub_ignored" }),
        registerResponse: () => ({ network_id: "net_reg_ignored" }),
      });
      try {
        const originalConfig = {
          node_id: nodeId,
          network_id: pinnedNet,
          alias: "pinned-node",
          runtime: "claude",
          hub: `http://127.0.0.1:${mock.hub.port}`,
          token: "ntok_pinned",
        };
        const { cfgPath, getLogs } = spawnLegacyNode({
          homeDir: root,
          nodeDir,
          config: originalConfig,
          extraEnv: { ANET_NETWORK_ID: "net_env_ignored" },
        });
        const ok = await waitUntil(
          () => mock.snapshots.some((s) => s.snapshot.secret_grants_capable === true) && mock.vaultAcks.length > 0,
          12_000,
        );
        if (!ok) throw new Error(`pinned node timed out; logs:\n${getLogs()}`);
        expect(mock.snapshots[0].network_id).toBe(pinnedNet);
        expect(mock.snapshots[0].snapshot.node_secrets_capable).toBe(true);
        expect(mock.snapshots[0].snapshot.secret_grants_capable).toBe(true);
        expect(JSON.parse(readFileSync(cfgPath, "utf8"))).toEqual(originalConfig);
      } finally {
        mock.hub.stop(true);
      }
    }
  }, 30_000);

  test("static guard: cli.ts keeps only a single fileConfig.network_id read inside createResolvedNetworkIdState", () => {
    const cliSource = readFileSync(AGENT_NODE_ENTRY, "utf8");
    const matches = cliSource.match(/\bfileConfig\.network_id\b/g) ?? [];
    expect(matches).toHaveLength(1);
  });
});
