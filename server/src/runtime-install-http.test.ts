// #6197 PR 2 — Unit + HTTP integration + strict RBAC + capability passthrough + doorbell E2E + PG tests
// for Hub host-supervisor runtime one-click install control plane (`/api/nodes/:daemonNodeId/runtime-install`).
//
// Run (SQLite): cd server && COMMHUB_DB=/tmp/runtime-install.db bun test src/runtime-install-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/runtime-install-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { db } from "./db.js";
import { formatNeedsYouUtcTimestamp } from "./needs-you.js";
import {
  sanitizeInstallableRuntimes,
  sanitizeRuntimeInstallCapability,
  sanitizeRuntimeInstallErrorMessage,
  sanitizeRuntimeInstallProgressResult,
  sanitizeRuntimeInstallSnapshotInPlace,
  sanitizeRuntimeReadinessRefreshResult,
  validateRuntimeInstallAckForStorage,
} from "./runtime-install.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let netA = "";
let netB = "";
let ownerAId = "";
let ownerAToken = "";
let adminAId = "";
let adminAToken = "";
let memberAId = "";
let memberAToken = "";
let viewerAId = "";
let viewerAToken = "";
let ownerBToken = "";

const DAEMON_CAPABLE_ALIAS = `ri6197-cap-${stamp}`;
const DAEMON_CAPABLE_ID = `n_ri6197_cap_${stamp}`;
let daemonCapableToken = "";

const DAEMON_LEGACY_ALIAS = `ri6197-old-${stamp}`;
const DAEMON_LEGACY_ID = `n_ri6197_old_${stamp}`;
let daemonLegacyToken = "";

const DAEMON_DISABLED_ALIAS = `ri6197-dis-${stamp}`;
const DAEMON_DISABLED_ID = `n_ri6197_dis_${stamp}`;
let daemonDisabledToken = "";

const DAEMON_OFFLINE_ALIAS = `ri6197-off-${stamp}`;
const DAEMON_OFFLINE_ID = `n_ri6197_off_${stamp}`;

const AGENT_PLAIN_ALIAS = `ri6197-agent-${stamp}`;
const AGENT_PLAIN_ID = `n_ri6197_agent_${stamp}`;

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const line = raw.split("\n").filter((x) => x.startsWith("data:")).at(-1);
  const rpc = line ? JSON.parse(line.slice(5)) : JSON.parse(raw);
  const text = String(rpc.result?.content?.[0]?.text ?? "");
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { rawText: text };
  }
  return { status: res.status, rpc, body };
}

async function restFetch(token: string | null, path: string, init: RequestInit = {}) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  const text = await res.text();
  return { status: res.status, cacheControl: res.headers.get("cache-control"), text, body: text ? JSON.parse(text) : null };
}

function seedNode(opts: {
  nodeId: string;
  alias: string;
  networkId: string;
  ownerUserId: string;
  runtime?: string;
  snapshot?: Record<string, unknown> | null;
  seenAgoMs?: number;
  lifecycleState?: string;
}) {
  const ts = formatNeedsYouUtcTimestamp(Date.now() - (opts.seenAgoMs ?? 15_000));
  db.run(
    `INSERT INTO nodes (
       node_id, node_name, alias, runtime, network_id, owner_user_id,
       lifecycle_state, config_snapshot, created_at, updated_at
     ) VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`,
    [
      opts.nodeId,
      opts.alias,
      opts.runtime ?? "host-supervisor",
      opts.networkId,
      opts.ownerUserId,
      opts.lifecycleState ?? "active",
      opts.snapshot ? JSON.stringify(opts.snapshot) : null,
      ts,
    ],
  );
  db.run(
    `INSERT INTO sessions (
       resume_id, alias, agent, status, node_id, network_id, updated_at, last_seen_at
     ) VALUES (?1, ?2, ?3, 'idle', ?4, ?5, ?6, ?6)`,
    [`res_${opts.nodeId}`, opts.alias, opts.runtime ?? "host-supervisor", opts.nodeId, opts.networkId, ts],
  );
}

function countDoorbells(nodeId: string): number {
  return db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM node_rules_requests WHERE node_id = ?1",
    nodeId,
  )?.n ?? 0;
}

beforeAll(async () => {
  // Bootstrap super-admin first so ownerA / adminA / memberA / viewerA / ownerB are ordinary accounts.
  const boot = register(`ri6197_boot_${stamp}`, "Ri6197-Boot-0!", undefined, "boot");
  expect(boot.ok).toBe(true);

  const regA = register(`ri6197_owner_a_${stamp}`, "Ri6197-Owner-A1!", undefined, "ownerA");
  expect(regA.ok).toBe(true);
  netA = regA.network_id!;
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;

  const regAdmin = register(`ri6197_admin_a_${stamp}`, "Ri6197-Admin-A1!", undefined, "adminA");
  expect(regAdmin.ok).toBe(true);
  adminAId = regAdmin.user!.user_id;
  adminAToken = regAdmin.token!;
  expect(addNetworkMember(netA, adminAId, "admin", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regMember = register(`ri6197_member_a_${stamp}`, "Ri6197-Member-A1!", undefined, "memberA");
  expect(regMember.ok).toBe(true);
  memberAId = regMember.user!.user_id;
  memberAToken = regMember.token!;
  expect(addNetworkMember(netA, memberAId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regViewer = register(`ri6197_viewer_a_${stamp}`, "Ri6197-Viewer-A1!", undefined, "viewerA");
  expect(regViewer.ok).toBe(true);
  viewerAId = regViewer.user!.user_id;
  viewerAToken = regViewer.token!;
  expect(addNetworkMember(netA, viewerAId, "viewer", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regB = register(`ri6197_owner_b_${stamp}`, "Ri6197-Owner-B1!", undefined, "ownerB");
  expect(regB.ok).toBe(true);
  netB = regB.network_id!;
  ownerBToken = regB.token!;

  const tCap = createNetworkTokenForNode(ownerAId, netA, DAEMON_CAPABLE_ALIAS, DAEMON_CAPABLE_ID);
  expect(tCap.ok).toBe(true);
  daemonCapableToken = tCap.token!;

  const tOld = createNetworkTokenForNode(ownerAId, netA, DAEMON_LEGACY_ALIAS, DAEMON_LEGACY_ID);
  expect(tOld.ok).toBe(true);
  daemonLegacyToken = tOld.token!;

  const tDis = createNetworkTokenForNode(ownerAId, netA, DAEMON_DISABLED_ALIAS, DAEMON_DISABLED_ID);
  expect(tDis.ok).toBe(true);
  daemonDisabledToken = tDis.token!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(() => {
  db.run("DELETE FROM node_rules_requests WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM sessions WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM nodes WHERE network_id IN (?1, ?2)", [netA, netB]);
});

afterAll(() => {
  try { server?.stop(true); } catch {}
});

describe("#6197 runtime-install sanitizer & validator unit tests", () => {
  test("capability sanitizer preserves allowlisted fields, strips unknown/malformed entries, and omits absent legacy keys", () => {
    expect(sanitizeRuntimeInstallCapability(null)).toEqual({});
    expect(sanitizeRuntimeInstallCapability({ role: "host_supervisor", daemon_capabilities: { can_create_nodes: true } })).toEqual({});

    expect(sanitizeRuntimeInstallCapability({
      role: "host_supervisor",
      daemon_capabilities: {
        runtime_install_capable: true,
        installable_runtimes: ["codex", "codex", "claude", "../evil", 123],
      },
    })).toEqual({
      runtime_install_capable: true,
      installable_runtimes: ["codex"],
    });

    expect(sanitizeInstallableRuntimes("codex")).toBeUndefined();
    expect(sanitizeInstallableRuntimes(["grok"])).toEqual([]);

    const snap: Record<string, unknown> = {
      role: "host_supervisor",
      daemon_capabilities: {
        can_create_nodes: true,
        runtime_install_capable: "yes",
        installable_runtimes: ["codex", "rm -rf /"],
      },
    };
    sanitizeRuntimeInstallSnapshotInPlace(snap);
    expect(snap.daemon_capabilities).toEqual({
      can_create_nodes: true,
      installable_runtimes: ["codex"],
    });
  });

  test("error message sanitizer scrubs tokens, proxy credentials, stack traces, and home paths", () => {
    const fakeBearer = ["Bearer ", "eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiJ0ZXN0In0", ".sig123456"].join("");
    const fakeSk = ["sk-", "dummyTokenValue987654"].join("");
    const fakeNpm = ["npm_", "dummyTokenValue987654"].join("");
    const raw = `npm install failed: ${fakeBearer} ${fakeSk} ${fakeNpm} via http://alice:supersecret@proxy.internal:8080\n    at ChildProcess.onExit (/tmp/installer.js:42:9)\n    at processTicks (node:internal/process/task_queues:95:5)`;
    const clean = sanitizeRuntimeInstallErrorMessage(raw)!;
    expect(clean).toContain("npm install failed");
    expect(clean).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(clean).not.toContain("dummyTokenValue987654");
    expect(clean).not.toContain("alice:supersecret");
    expect(clean).not.toContain("ChildProcess.onExit");
    expect(clean).not.toContain("\n");
    expect(clean).toContain("[REDACTED]");
  });

  test("progress & refresh validators strictly whitelist fields and reject non-codex or invalid states", () => {
    const ok = sanitizeRuntimeInstallProgressResult(
      JSON.stringify({
        request_id: "ri_abc",
        runtime: "codex",
        state: "succeeded",
        stage: "ready",
        version: "0.177.4",
        error_code: null,
        error_message: null,
        stdout: "RAW_STDOUT_MUST_DROP",
        env: { OPENAI_API_KEY: "secret" },
      }),
      "ri_fallback",
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.payload).toEqual({
        request_id: "ri_abc",
        runtime: "codex",
        state: "succeeded",
        stage: "ready",
        version: "0.177.4",
        error_code: null,
        error_message: null,
      });
      expect("stdout" in ok.payload).toBe(false);
      expect("env" in ok.payload).toBe(false);
    }

    expect(sanitizeRuntimeInstallProgressResult(JSON.stringify({ runtime: "claude", state: "installing" }), "ri_1").ok).toBe(false);
    expect(sanitizeRuntimeInstallProgressResult(JSON.stringify({ runtime: "codex", state: "weird" }), "ri_1").ok).toBe(false);
    expect(sanitizeRuntimeInstallProgressResult("not-json", "ri_1").ok).toBe(false);

    const refreshEmpty = sanitizeRuntimeReadinessRefreshResult("");
    expect(refreshEmpty).toEqual({ ok: true, payload: { refreshed: true } });

    const refreshWithReadiness = sanitizeRuntimeReadinessRefreshResult(JSON.stringify({
      refreshed: true,
      checked_at: "2026-12-13T23:30:00.000Z",
      runtime_readiness: {
        "codex-app-server": { ok: true, state: "ready", reason: "ok", version: "0.177.4", cli: "found" },
      },
      raw_secret: "drop_me",
    }));
    expect(refreshWithReadiness.ok).toBe(true);
    if (refreshWithReadiness.ok) {
      expect(refreshWithReadiness.payload.runtime_readiness?.["codex-app-server"]?.state).toBe("ready");
      expect("raw_secret" in refreshWithReadiness.payload).toBe(false);
    }

    const failedAck = validateRuntimeInstallAckForStorage(
      "runtime_install_start",
      "failed",
      undefined,
      `Error: auth failed Bearer ${"abc1234567890"}\n    at run (/tmp/x.js:1:1)`,
      "ri_fail_1",
    );
    expect(failedAck.status).toBe("failed");
    expect(failedAck.error).not.toContain("abc1234567890");
    expect(failedAck.error).not.toContain("at run");
  });
});

describe("#6197 capability passthrough via report_status -> /api/host-supervisors & /api/nodes", () => {
  test("report_status preserves runtime_install_capable + installable_runtimes across all read paths and never rejects bad shapes", async () => {
    seedNode({ nodeId: DAEMON_CAPABLE_ID, alias: DAEMON_CAPABLE_ALIAS, networkId: netA, ownerUserId: ownerAId, snapshot: { role: "host_supervisor" } });
    seedNode({ nodeId: DAEMON_LEGACY_ID, alias: DAEMON_LEGACY_ALIAS, networkId: netA, ownerUserId: ownerAId, snapshot: { role: "host_supervisor" } });
    seedNode({ nodeId: DAEMON_DISABLED_ID, alias: DAEMON_DISABLED_ALIAS, networkId: netA, ownerUserId: ownerAId, snapshot: { role: "host_supervisor" } });

    // 1. Capable daemon reports via MCP report_status
    const repCap = await mcpCall(daemonCapableToken, "report_status", {
      resume_id: `res_${DAEMON_CAPABLE_ID}`,
      alias: DAEMON_CAPABLE_ALIAS,
      node_id: DAEMON_CAPABLE_ID,
      network_id: netA,
      status: "idle",
      agent: "host-supervisor",
      config_snapshot: {
        role: "host_supervisor",
        flags: {},
        config_update_capable: false,
        daemon_capabilities: {
          can_create_nodes: true,
          runtimes_supported: ["claude-code-cli", "codex-app-server"],
          runtime_install_capable: true,
          installable_runtimes: ["codex", "unsupported_runtime"],
          runtime_readiness: {
            "codex-app-server": {
              ok: false,
              state: "missing_cli",
              reason: "codex cli missing",
              cli: "missing",
              auth: "absent",
              network: "skipped",
            },
          },
        },
      },
    });
    expect(repCap.body?.ok).toBe(true);

    // 2. Legacy daemon reports without runtime_install_* fields (plus malformed check on disabled daemon)
    const repOld = await mcpCall(daemonLegacyToken, "report_status", {
      resume_id: `res_${DAEMON_LEGACY_ID}`,
      alias: DAEMON_LEGACY_ALIAS,
      node_id: DAEMON_LEGACY_ID,
      network_id: netA,
      status: "idle",
      agent: "host-supervisor",
      config_snapshot: {
        role: "host_supervisor",
        flags: {},
        config_update_capable: false,
        daemon_capabilities: { can_create_nodes: true },
      },
    });
    expect(repOld.body?.ok).toBe(true);

    // Malformed runtime_install_* must NOT fail report_status heartbeat
    const repMalformed = await mcpCall(daemonDisabledToken, "report_status", {
      resume_id: `res_${DAEMON_DISABLED_ID}`,
      alias: DAEMON_DISABLED_ALIAS,
      node_id: DAEMON_DISABLED_ID,
      network_id: netA,
      status: "idle",
      agent: "host-supervisor",
      config_snapshot: {
        role: "host_supervisor",
        flags: {},
        config_update_capable: false,
        daemon_capabilities: {
          can_create_nodes: true,
          runtime_install_capable: "not_a_bool",
          installable_runtimes: { bad: true },
        },
      },
    });
    expect(repMalformed.body?.ok).toBe(true);

    // Ordinary agent node
    seedNode({
      nodeId: AGENT_PLAIN_ID,
      alias: AGENT_PLAIN_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      runtime: "codex-app-server",
      snapshot: { role: "agent", daemon_capabilities: { runtime_install_capable: true, installable_runtimes: ["codex"] } },
    });

    // GET /api/host-supervisors
    const supRes = await restFetch(ownerAToken, `/api/host-supervisors?network_id=${netA}`);
    expect(supRes.status).toBe(200);
    const supCap = supRes.body.daemons.find((d: any) => d.daemon_node_id === DAEMON_CAPABLE_ID);
    const supOld = supRes.body.daemons.find((d: any) => d.daemon_node_id === DAEMON_LEGACY_ID);
    const supBad = supRes.body.daemons.find((d: any) => d.daemon_node_id === DAEMON_DISABLED_ID);
    expect(supCap.runtime_install_capable).toBe(true);
    expect(supCap.installable_runtimes).toEqual(["codex"]);
    expect(supCap.runtime_readiness?.["codex-app-server"]?.state).toBe("missing_cli");
    expect("runtime_install_capable" in supOld).toBe(false);
    expect("installable_runtimes" in supOld).toBe(false);
    expect("runtime_install_capable" in supBad).toBe(false);
    expect("installable_runtimes" in supBad).toBe(false);

    // GET /api/nodes (full & light=1)
    for (const q of [`/api/nodes?network_id=${netA}`, `/api/nodes?network_id=${netA}&light=1`]) {
      const nodesRes = await restFetch(ownerAToken, q);
      expect(nodesRes.status).toBe(200);
      const nCap = nodesRes.body.nodes.find((n: any) => n.node_id === DAEMON_CAPABLE_ID);
      const nOld = nodesRes.body.nodes.find((n: any) => n.node_id === DAEMON_LEGACY_ID);
      const nAgent = nodesRes.body.nodes.find((n: any) => n.node_id === AGENT_PLAIN_ID);
      expect(nCap.runtime_install_capable).toBe(true);
      expect(nCap.installable_runtimes).toEqual(["codex"]);
      expect("runtime_install_capable" in nOld).toBe(false);
      expect("installable_runtimes" in nOld).toBe(false);
      expect("runtime_install_capable" in nAgent).toBe(false);
    }

    // MCP list_host_supervisors
    const mcpSup = await mcpCall(ownerAToken, "list_host_supervisors", { network_id: netA });
    expect(mcpSup.body?.ok).toBe(true);
    const mCap = mcpSup.body.daemons.find((d: any) => d.daemon_node_id === DAEMON_CAPABLE_ID);
    const mOld = mcpSup.body.daemons.find((d: any) => d.daemon_node_id === DAEMON_LEGACY_ID);
    expect(mCap.runtime_install_capable).toBe(true);
    expect(mCap.installable_runtimes).toEqual(["codex"]);
    expect("runtime_install_capable" in mOld).toBe(false);
  });
});

describe("#6197 HTTP control plane RBAC, fail-fast gates, doorbell E2E & desensitization", () => {
  function seedStandardFleet() {
    seedNode({
      nodeId: DAEMON_CAPABLE_ID,
      alias: DAEMON_CAPABLE_ALIAS,
      networkId: netA,
      // Intentionally set owner_user_id = memberAId to prove even node-owning plain member is STILL 403!
      ownerUserId: memberAId,
      snapshot: {
        role: "host_supervisor",
        daemon_capabilities: {
          can_create_nodes: true,
          runtime_install_capable: true,
          installable_runtimes: ["codex"],
        },
      },
    });
    seedNode({
      nodeId: DAEMON_LEGACY_ID,
      alias: DAEMON_LEGACY_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      snapshot: {
        role: "host_supervisor",
        daemon_capabilities: { can_create_nodes: true },
      },
    });
    seedNode({
      nodeId: DAEMON_DISABLED_ID,
      alias: DAEMON_DISABLED_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      snapshot: {
        role: "host_supervisor",
        daemon_capabilities: { can_create_nodes: true, runtime_install_capable: false, installable_runtimes: [] },
      },
    });
    seedNode({
      nodeId: DAEMON_OFFLINE_ID,
      alias: DAEMON_OFFLINE_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      seenAgoMs: 10 * 60_000,
      snapshot: {
        role: "host_supervisor",
        daemon_capabilities: { can_create_nodes: true, runtime_install_capable: true, installable_runtimes: ["codex"] },
      },
    });
    seedNode({
      nodeId: AGENT_PLAIN_ID,
      alias: AGENT_PLAIN_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      runtime: "codex-app-server",
      snapshot: {
        role: "agent",
        daemon_capabilities: { runtime_install_capable: true, installable_runtimes: ["codex"] },
      },
    });
  }

  test("strict RBAC blocks unauthenticated, query token, node token, plain member (even node owner), viewer, and cross-network callers", async () => {
    seedStandardFleet();
    const startBody = JSON.stringify({ action: "start", runtime: "codex" });

    // Unauthenticated & query-token rejected 401
    expect((await restFetch(null, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install`, { method: "POST", body: startBody })).status).toBe(401);
    expect((await restFetch(null, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install?token=${ownerAToken}`, { method: "POST", body: startBody })).status).toBe(401);

    // Node token rejected 403
    const asNode = await restFetch(daemonCapableToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install`, { method: "POST", body: startBody });
    expect(asNode.status).toBe(403);
    expect(asNode.body.error).toBe("user_token_required");

    // Plain member (even though owner_user_id === memberAId!) rejected 403
    const asMember = await restFetch(memberAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install?network_id=${netA}`, { method: "POST", body: startBody });
    expect(asMember.status).toBe(403);
    expect(asMember.body.error).toBe("permission_denied");

    // Viewer rejected 403
    const asViewer = await restFetch(viewerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install?network_id=${netA}`, { method: "POST", body: startBody });
    expect(asViewer.status).toBe(403);
    expect(asViewer.body.error).toBe("permission_denied");

    // Cross-network owner B rejected 403
    const crossNet = await restFetch(ownerBToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install`, { method: "POST", body: startBody });
    expect(crossNet.status).toBe(403);
    expect(crossNet.body.error).toBe("cross_network_node");

    // Mismatched network_id query param rejected 403 (global scope guard or route cross_network_node)
    const wrongNetParam = await restFetch(ownerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install?network_id=${netB}`, { method: "POST", body: startBody });
    expect(wrongNetParam.status).toBe(403);
    expect(wrongNetParam.body.ok).toBe(false);

    // Also test a user who belongs to BOTH netA and netB passing mismatched ?network_id=netB -> route-level cross_network_node
    const dualUser = register(`ri6197_dual_${stamp}`, "Ri6197-Dual-A1!", undefined, "dualUser");
    expect(dualUser.ok).toBe(true);
    expect(addNetworkMember(netA, dualUser.user!.user_id, "admin", ownerAId, { agentAccess: "all" }).ok).toBe(true);
    const dualMismatch = await restFetch(dualUser.token!, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install?network_id=${dualUser.network_id}`, { method: "POST", body: startBody });
    expect(dualMismatch.status).toBe(403);
    expect(dualMismatch.body.error).toBe("cross_network_node");

    // Same strict RBAC applies to GET /:requestId
    expect((await restFetch(daemonCapableToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install/ri_fake`)).status).toBe(403);
    expect((await restFetch(memberAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install/ri_fake?network_id=${netA}`)).status).toBe(403);
    expect((await restFetch(viewerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install/ri_fake?network_id=${netA}`)).status).toBe(403);
    expect((await restFetch(ownerBToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install/ri_fake`)).status).toBe(403);

    expect(countDoorbells(DAEMON_CAPABLE_ID)).toBe(0);
  });

  test("fail-fast validation blocks non-codex runtimes, legacy daemons, non-supervisors, and offline daemons with zero blind doorbells", async () => {
    seedStandardFleet();

    // Missing node -> 404
    const missing = await restFetch(ownerAToken, `/api/nodes/n_does_not_exist/runtime-install`, {
      method: "POST",
      body: JSON.stringify({ action: "start", runtime: "codex" }),
    });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("node_not_found");

    // Non-host_supervisor -> 400
    const nonSup = await restFetch(ownerAToken, `/api/nodes/${AGENT_PLAIN_ID}/runtime-install`, {
      method: "POST",
      body: JSON.stringify({ action: "start", runtime: "codex" }),
    });
    expect(nonSup.status).toBe(400);
    expect(nonSup.body.error).toBe("target_not_host_supervisor");

    // Offline daemon -> 409
    const offRes = await restFetch(ownerAToken, `/api/nodes/${DAEMON_OFFLINE_ID}/runtime-install`, {
      method: "POST",
      body: JSON.stringify({ action: "start", runtime: "codex" }),
    });
    expect(offRes.status).toBe(409);
    expect(offRes.body.error).toBe("daemon_offline");
    expect(countDoorbells(DAEMON_OFFLINE_ID)).toBe(0);

    // Non-allowlisted runtimes -> 400 runtime_not_installable
    for (const badRuntime of ["claude", "grok", "opencode", "codex; id", "", null, undefined]) {
      const r = await restFetch(ownerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install`, {
        method: "POST",
        body: JSON.stringify({ action: "start", ...(badRuntime !== undefined ? { runtime: badRuntime } : {}) }),
      });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("runtime_not_installable");
    }
    expect(countDoorbells(DAEMON_CAPABLE_ID)).toBe(0);

    // Legacy daemon (omits runtime_install_capable) -> 409 daemon_runtime_install_unsupported on BOTH start and recheck (0 doorbells!)
    const legacyStart = await restFetch(ownerAToken, `/api/nodes/${DAEMON_LEGACY_ID}/runtime-install`, {
      method: "POST",
      body: JSON.stringify({ action: "start", runtime: "codex" }),
    });
    expect(legacyStart.status).toBe(409);
    expect(legacyStart.body.error).toBe("daemon_runtime_install_unsupported");

    const legacyRecheck = await restFetch(ownerAToken, `/api/nodes/${DAEMON_LEGACY_ID}/runtime-install`, {
      method: "POST",
      body: JSON.stringify({ action: "recheck" }),
    });
    expect(legacyRecheck.status).toBe(409);
    expect(legacyRecheck.body.error).toBe("daemon_runtime_install_unsupported");
    expect(countDoorbells(DAEMON_LEGACY_ID)).toBe(0);

    // #6197 daemon with runtime_install_capable: false -> start blocked 409, recheck allowed!
    const disStart = await restFetch(ownerAToken, `/api/nodes/${DAEMON_DISABLED_ID}/runtime-install`, {
      method: "POST",
      body: JSON.stringify({ action: "start", runtime: "codex" }),
    });
    expect(disStart.status).toBe(409);
    expect(disStart.body.error).toBe("daemon_runtime_install_unsupported");
    expect(countDoorbells(DAEMON_DISABLED_ID)).toBe(0);

    // Invalid action -> 400
    const badAction = await restFetch(ownerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install`, {
      method: "POST",
      body: JSON.stringify({ action: "uninstall", runtime: "codex" }),
    });
    expect(badAction.status).toBe(400);
    expect(badAction.body.error).toBe("invalid_action");

    // Invalid / unknown requestId on GET -> 400 / 404
    const badId = await restFetch(ownerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install/bad$id`);
    expect(badId.status).toBe(400);
    expect(badId.body.error).toBe("invalid_request_id");

    const unknownId = await restFetch(ownerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install/ri_nonexistent`);
    expect(unknownId.status).toBe(404);
    expect(unknownId.body.error).toBe("request_not_found");
  });

  test("end-to-end start -> read (verifying -> succeeded) -> recheck over node_rules_requests doorbell with owner & admin", async () => {
    seedStandardFleet();

    // 1. Network admin initiates start with wait_ms=0 to inspect pending + dedup 409
    const start0 = await restFetch(adminAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install?network_id=${netA}&wait_ms=0`, {
      method: "POST",
      body: JSON.stringify({ action: "start", runtime: "codex" }),
    });
    expect(start0.status).toBe(200);
    expect(start0.cacheControl).toBe("no-store");
    expect(start0.body.ok).toBe(true);
    expect(start0.body.pending).toBe(true);
    expect(start0.body.runtime).toBe("codex");
    const installReqId: string = start0.body.request_id;
    expect(installReqId.startsWith("ri_")).toBe(true);

    // Duplicate concurrent start rejected with 409
    const dupStart = await restFetch(ownerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install?wait_ms=0`, {
      method: "POST",
      body: JSON.stringify({ action: "start", runtime: "codex" }),
    });
    expect(dupStart.status).toBe(409);
    expect(dupStart.body.error).toBe("runtime_install_request_in_progress");

    // Daemon pulls runtime_install_start doorbell and receives { runtime: "codex" }
    const pulledStart = await mcpCall(daemonCapableToken, "get_rules_file_request", { alias: DAEMON_CAPABLE_ALIAS });
    expect(pulledStart.body.ok).toBe(true);
    expect(pulledStart.body.request.request_id).toBe(installReqId);
    expect(pulledStart.body.request.op).toBe("runtime_install_start");
    expect(JSON.parse(pulledStart.body.request.content)).toEqual({ runtime: "codex" });

    // Daemon immediately acks start with installing state (extra field must be stripped)
    const ackStart = await mcpCall(daemonCapableToken, "ack_rules_file_request", {
      request_id: installReqId,
      status: "done",
      content: JSON.stringify({
        request_id: installReqId,
        runtime: "codex",
        state: "installing",
        stage: "downloading",
        leaked_env: "SECRET_SHOULD_NOT_STORE",
      }),
    });
    expect(ackStart.body.ok).toBe(true);
    expect(ackStart.body.status).toBe("done");

    // Verify request-side content cleared and leaked_env stripped from stored result_content
    const storedStart = db.get<{ content: string | null; result_content: string | null }>(
      "SELECT content, result_content FROM node_rules_requests WHERE request_id = ?1",
      installReqId,
    );
    expect(storedStart?.content).toBeNull();
    expect(storedStart?.result_content).not.toContain("SECRET_SHOULD_NOT_STORE");

    // Ownership isolation: polling same requestId under a different daemon returns 404
    const wrongDaemon = await restFetch(ownerAToken, `/api/nodes/${DAEMON_LEGACY_ID}/runtime-install/${installReqId}`);
    expect(wrongDaemon.status).toBe(404);
    expect(wrongDaemon.body.error).toBe("request_not_found");

    // Generic /api/rules-file-results/:id still enforces creator-token isolation (owner cannot steal admin's raw row)
    const genericSteal = await restFetch(ownerAToken, `/api/rules-file-results/${installReqId}?network_id=${netA}`);
    expect(genericSteal.status).toBe(404);

    // 2. Owner polls GET /:requestId with long-poll -> Hub dispatches runtime_install_read({ request_id })
    const readPoll1 = restFetch(ownerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install/${installReqId}?wait_ms=5000`);
    await new Promise((r) => setTimeout(r, 40));

    const pulledRead1 = await mcpCall(daemonCapableToken, "get_rules_file_request", { alias: DAEMON_CAPABLE_ALIAS });
    expect(pulledRead1.body.ok).toBe(true);
    expect(pulledRead1.body.request.op).toBe("runtime_install_read");
    expect(JSON.parse(pulledRead1.body.request.content)).toEqual({ request_id: installReqId });

    await mcpCall(daemonCapableToken, "ack_rules_file_request", {
      request_id: pulledRead1.body.request.request_id,
      status: "done",
      content: JSON.stringify({
        request_id: installReqId,
        runtime: "codex",
        state: "verifying",
        stage: "checking_version",
      }),
    });

    const resRead1 = await readPoll1;
    expect(resRead1.status).toBe(200);
    expect(resRead1.cacheControl).toBe("no-store");
    expect(resRead1.body).toMatchObject({
      ok: true,
      request_id: installReqId,
      runtime: "codex",
      state: "verifying",
      stage: "checking_version",
      version: null,
      error_code: null,
      error_message: null,
    });

    // 3. Second poll returns terminal succeeded + version
    const readPoll2 = restFetch(adminAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install/${installReqId}?wait_ms=5000`);
    await new Promise((r) => setTimeout(r, 40));

    const pulledRead2 = await mcpCall(daemonCapableToken, "get_rules_file_request", { alias: DAEMON_CAPABLE_ALIAS });
    expect(pulledRead2.body.request.op).toBe("runtime_install_read");
    await mcpCall(daemonCapableToken, "ack_rules_file_request", {
      request_id: pulledRead2.body.request.request_id,
      status: "done",
      content: JSON.stringify({
        request_id: installReqId,
        runtime: "codex",
        state: "succeeded",
        stage: "ready",
        version: "0.177.4",
      }),
    });

    const resRead2 = await readPoll2;
    expect(resRead2.status).toBe(200);
    expect(resRead2.body).toMatchObject({
      ok: true,
      request_id: installReqId,
      runtime: "codex",
      state: "succeeded",
      stage: "ready",
      version: "0.177.4",
      error_code: null,
      error_message: null,
    });

    // 4. Recheck action dispatches runtime_readiness_refresh({}) on both capable and install-disabled #6197 daemons
    const recheckPromise = restFetch(ownerAToken, `/api/nodes/${DAEMON_DISABLED_ID}/runtime-install?wait_ms=5000`, {
      method: "POST",
      body: JSON.stringify({ action: "recheck" }),
    });
    await new Promise((r) => setTimeout(r, 40));

    const pulledRecheck = await mcpCall(daemonDisabledToken, "get_rules_file_request", { alias: DAEMON_DISABLED_ALIAS });
    expect(pulledRecheck.body.ok).toBe(true);
    expect(pulledRecheck.body.request.op).toBe("runtime_readiness_refresh");
    expect(pulledRecheck.body.request.content).toBe("{}");

    await mcpCall(daemonDisabledToken, "ack_rules_file_request", {
      request_id: pulledRecheck.body.request.request_id,
      status: "done",
      content: JSON.stringify({
        refreshed: true,
        checked_at: "2026-12-13T23:45:00.000Z",
        runtime_readiness: {
          "codex-app-server": {
            ok: true,
            state: "ready",
            reason: "codex 0.177.4 ready",
            version: "0.177.4",
            cli: "found",
          },
        },
        unwanted_debug: "DROP_ME",
      }),
    });

    const recheckRes = await recheckPromise;
    expect(recheckRes.status).toBe(200);
    expect(recheckRes.body.ok).toBe(true);
    expect(recheckRes.body.action).toBe("recheck");
    expect(recheckRes.body.refreshed).toBe(true);
    expect(recheckRes.body.runtime_readiness["codex-app-server"].version).toBe("0.177.4");
    expect("unwanted_debug" in recheckRes.body).toBe(false);
  });

  test("failed install progress redacts raw tokens, credentials, and stack traces before storage and client response", async () => {
    seedStandardFleet();

    const startP = restFetch(ownerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install?wait_ms=5000`, {
      method: "POST",
      body: JSON.stringify({ action: "start", runtime: "codex" }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const pullS = await mcpCall(daemonCapableToken, "get_rules_file_request", { alias: DAEMON_CAPABLE_ALIAS });
    const reqId: string = pullS.body.request.request_id;
    await mcpCall(daemonCapableToken, "ack_rules_file_request", {
      request_id: reqId,
      status: "done",
      content: JSON.stringify({ request_id: reqId, runtime: "codex", state: "installing", stage: "npm_install" }),
    });
    const startRes = await startP;
    expect(startRes.status).toBe(200);
    expect(startRes.body).toMatchObject({ ok: true, request_id: reqId, runtime: "codex", state: "installing", stage: "npm_install" });

    const pollP = restFetch(ownerAToken, `/api/nodes/${DAEMON_CAPABLE_ID}/runtime-install/${reqId}?wait_ms=5000`);
    await new Promise((r) => setTimeout(r, 40));
    const pullR = await mcpCall(daemonCapableToken, "get_rules_file_request", { alias: DAEMON_CAPABLE_ALIAS });
    const readId: string = pullR.body.request.request_id;
    const rawLeakTok = ["npm_", "fakeSecretLeak987654321"].join("");
    await mcpCall(daemonCapableToken, "ack_rules_file_request", {
      request_id: readId,
      status: "done",
      content: JSON.stringify({
        request_id: reqId,
        runtime: "codex",
        state: "failed",
        stage: "npm_install",
        error_code: "network_error",
        error_message: `registry 401 token=${rawLeakTok} https://u:pw@registry.example.invalid/pkg\n    at Socket.onError (/opt/secret/stack.js:10:5)`,
        stack: "RAW_STACK_NEVER_RETURN",
      }),
    });

    const pollRes = await pollP;
    expect(pollRes.status).toBe(200);
    expect(pollRes.body.ok).toBe(true);
    expect(pollRes.body.state).toBe("failed");
    expect(pollRes.body.error_code).toBe("network_error");
    expect(pollRes.body.error_message).toContain("[REDACTED]");
    expect(pollRes.body.error_message).not.toContain("fakeSecretLeak987654321");
    expect(pollRes.body.error_message).not.toContain("u:pw");
    expect(pollRes.body.error_message).not.toContain("Socket.onError");
    expect(pollRes.text).not.toContain("RAW_STACK_NEVER_RETURN");

    const stored = db.get<{ result_content: string | null }>(
      "SELECT result_content FROM node_rules_requests WHERE request_id = ?1",
      readId,
    );
    expect(stored?.result_content).not.toContain("fakeSecretLeak987654321");
    expect(stored?.result_content).not.toContain("u:pw");
    expect(stored?.result_content).not.toContain("Socket.onError");
  });

  test("runtime-install SQL queries translate cleanly to PostgreSQL", () => {
    const queries = [
      `SELECT node_id, alias, network_id, department_id, lifecycle_state, config_snapshot FROM nodes WHERE node_id = ?1`,
      `SELECT last_seen_at FROM sessions WHERE network_id = ?1 AND (node_id = ?2 OR (node_id IS NULL AND alias = ?3)) ORDER BY updated_at DESC LIMIT 1`,
      `SELECT request_id, created_at, pulled_at FROM node_rules_requests WHERE node_id = ?1 AND network_id = ?2 AND op = 'runtime_install_start' AND status IN ('pending', 'in_progress') ORDER BY created_at DESC LIMIT 1`,
      `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, file_name, status, created_at, created_by_token) VALUES (?1, ?2, ?3, 'runtime_install_start', ?4, ?5, 'pending', ?6, ?7)`,
      `SELECT request_id, node_id, network_id, op, status, file_name, result_content, error, created_at, pulled_at FROM node_rules_requests WHERE node_id = ?1 AND network_id = ?2 AND op = 'runtime_install_start' AND file_name = ?3 ORDER BY created_at DESC LIMIT 1`,
    ];
    for (const q of queries) {
      const pg = sqliteToPostgres(q);
      expect(pg).not.toContain("?1");
      expect(pg).toContain("$1");
    }
  });
});
