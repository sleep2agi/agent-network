// #7043 — Hub supports node owners (`nodes.owner_user_id`) and department/network
// `user_grants` (`manage_nodes:edit`) members managing independent per-node
// environment secrets (`node_secret_*`, own `nsk_*` `secret_read`, and
// `GET /api/nodes/:id/secrets` pending list), while strictly preserving:
//   - `from_vault: true` = network owner/admin only;
//   - Daemon lane (`secret_list`/`secret_put`/`secret_delete`) & `dsk_*` = network owner/admin only;
//   - Other `daemon_provider_snapshot` actions stay `agent_access_restricted` for restricted members;
//   - Strict cross-node / other-caller `nsk_*` / `manage_nodes:read` / `can_message=1` / former-member / node-token refusals.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-node-owner-secrets-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
process.env.ANET_HUB_SECRET_VAULT_KEY = "74".repeat(32);

const PW = "NodeOwnerSec-Passw0rd1!";
let hub: ReturnType<typeof Bun.serve>;
let base = "";
let net = "";

let ownerToken = "", ownerId = "";
let adminToken = "", adminId = "";
let narrowedAdminToken = "", narrowedAdminId = "";
let aliceToken = "", aliceId = ""; // member (agent_access=granted), owner_user_id of NODE_ALICE (d-eng-sub)
let bobToken = "", bobId = ""; // member (agent_access=granted), owner_user_id of NODE_BOB (d-ops)
let deptEditorToken = "", deptEditorId = ""; // member (agent_access=granted), manage_nodes:edit on d-eng (subtree includes d-eng-sub)
let netEditorToken = "", netEditorId = ""; // member (agent_access=granted), manage_nodes:edit on network
let deptReaderToken = "", deptReaderId = ""; // member (agent_access=granted), manage_nodes:read on d-eng
let chatOnlyToken = "", chatOnlyId = ""; // member (agent_access=granted), can_message=1 on NODE_ALICE
let removedOwnerToken = "", removedOwnerId = ""; // former member still listed as owner_user_id of NODE_ORPHAN
let unrestrictedOwnerToken = "", unrestrictedOwnerId = ""; // member (agent_access=all), owner_user_id of NODE_UNRESTRICTED
let nodeToken = "";

const NODE_ALICE = "n_7043_alice";
const NODE_BOB = "n_7043_bob";
const NODE_NO_DEPT = "n_7043_nodept";
const NODE_ORPHAN = "n_7043_orphan";
const NODE_UNRESTRICTED = "n_7043_unrestricted";
const DAEMON_NODE = "n_7043_daemon";
const ALL_NODES = [NODE_ALICE, NODE_BOB, NODE_NO_DEPT, NODE_ORPHAN, NODE_UNRESTRICTED];

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function mcpTool(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      ...auth(token),
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const dataLines = raw.split("\n").filter((l) => l.startsWith("data:"));
  const payload = dataLines.length ? JSON.parse(dataLines.at(-1)!.slice(5).trim()) : JSON.parse(raw);
  const text = payload.result.content[0].text;
  if (!text.startsWith("{")) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}

async function restGet(token: string, path: string) {
  const res = await fetch(`${base}${path}`, { headers: auth(token) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function restPost(token: string, path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { ...auth(token), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function drainAllPending() {
  const { pullNodeSecrets, ackNodeSecrets, pullScopedSecrets, ackScopedSecrets } = await import("./scoped-secrets.js");
  for (const nid of ALL_NODES) {
    const d = { ok: true as const, networkId: net, daemonNodeId: nid, daemonAlias: nid };
    const pulled = pullNodeSecrets(d) as any;
    if (pulled?.ok && Array.isArray(pulled.requests)) {
      for (const req of pulled.requests) ackNodeSecrets(d, req.request_id, null, true);
    }
  }
  const daemon = { ok: true as const, networkId: net, daemonNodeId: DAEMON_NODE, daemonAlias: DAEMON_NODE };
  const dPulled = pullScopedSecrets(daemon) as any;
  if (dPulled?.ok && Array.isArray(dPulled.requests)) {
    for (const req of dPulled.requests) ackScopedSecrets(daemon, req.request_id, null, true);
  }
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  await import("./department-heads.js");
  const { register, addNetworkMember, createNetworkTokenForNode } = await import("./auth.js");
  const { setUserGrant } = await import("./user-grants.js");
  const { replaceAgentGrants } = await import("./agent-access.js");
  const { vaultUpsert, _resetVaultKeyForTest } = await import("./vault.js");
  _resetVaultKeyForTest();

  const stamp = Date.now();
  const mkUser = (tag: string) => {
    const r = register(`s7043_${tag}_${stamp}`, PW);
    expect(r.ok).toBe(true);
    return { token: r.token!, id: r.user!.user_id, net: r.network_id! };
  };

  const owner = mkUser("owner");
  ownerToken = owner.token; ownerId = owner.id; net = owner.net;

  const admin = mkUser("admin");
  adminToken = admin.token; adminId = admin.id;
  expect(addNetworkMember(net, adminId, "admin", ownerId).ok).toBe(true);

  const narrowedAdmin = mkUser("nadmin");
  narrowedAdminToken = narrowedAdmin.token; narrowedAdminId = narrowedAdmin.id;
  expect(addNetworkMember(net, narrowedAdminId, "admin", ownerId).ok).toBe(true);

  const alice = mkUser("alice");
  aliceToken = alice.token; aliceId = alice.id;
  expect(addNetworkMember(net, aliceId, "member", ownerId).ok).toBe(true);

  const bob = mkUser("bob");
  bobToken = bob.token; bobId = bob.id;
  expect(addNetworkMember(net, bobId, "member", ownerId).ok).toBe(true);

  const deptEditor = mkUser("deptedit");
  deptEditorToken = deptEditor.token; deptEditorId = deptEditor.id;
  expect(addNetworkMember(net, deptEditorId, "member", ownerId).ok).toBe(true);

  const netEditor = mkUser("netedit");
  netEditorToken = netEditor.token; netEditorId = netEditor.id;
  expect(addNetworkMember(net, netEditorId, "member", ownerId).ok).toBe(true);

  const deptReader = mkUser("deptread");
  deptReaderToken = deptReader.token; deptReaderId = deptReader.id;
  expect(addNetworkMember(net, deptReaderId, "member", ownerId).ok).toBe(true);

  const chatOnly = mkUser("chatonly");
  chatOnlyToken = chatOnly.token; chatOnlyId = chatOnly.id;
  expect(addNetworkMember(net, chatOnlyId, "member", ownerId).ok).toBe(true);

  const removedOwner = mkUser("removed");
  removedOwnerToken = removedOwner.token; removedOwnerId = removedOwner.id;
  expect(addNetworkMember(net, removedOwnerId, "member", ownerId).ok).toBe(true);
  // Revoke membership after creation while leaving stale nodes.owner_user_id behind.
  db.run("DELETE FROM network_members WHERE network_id = ?1 AND user_id = ?2", [net, removedOwnerId]);

  const unresOwner = mkUser("unres");
  unrestrictedOwnerToken = unresOwner.token; unrestrictedOwnerId = unresOwner.id;
  expect(addNetworkMember(net, unrestrictedOwnerId, "member", ownerId).ok).toBe(true);
  db.run("UPDATE network_members SET agent_access = 'all' WHERE network_id = ?1 AND user_id = ?2", [net, unrestrictedOwnerId]);

  // Verify default member tokens really have agent_access='granted' (restricted member mode).
  for (const uid of [aliceId, bobId, deptEditorId, netEditorId, deptReaderId, chatOnlyId]) {
    const row = db.get<{ agent_access: string }>(
      "SELECT agent_access FROM network_members WHERE network_id = ?1 AND user_id = ?2",
      net, uid,
    );
    expect(row?.agent_access).toBe("granted");
  }

  // Departments: d-eng -> d-eng-sub (child), plus separate d-ops.
  db.run("INSERT INTO network_departments (network_id, department_id, name, parent_id, sort) VALUES (?1,'d-eng','Engineering',NULL,0)", [net]);
  db.run("INSERT INTO network_departments (network_id, department_id, name, parent_id, sort) VALUES (?1,'d-eng-sub','Backend', 'd-eng',1)", [net]);
  db.run("INSERT INTO network_departments (network_id, department_id, name, parent_id, sort) VALUES (?1,'d-ops','Operations',NULL,2)", [net]);

  // Grants
  setUserGrant({ networkId: net, userId: narrowedAdminId, capability: "manage_nodes", scopeKind: "department", scopeId: "d-eng", level: "edit", grantedBy: ownerId });
  setUserGrant({ networkId: net, userId: deptEditorId, capability: "manage_nodes", scopeKind: "department", scopeId: "d-eng", level: "edit", grantedBy: ownerId });
  setUserGrant({ networkId: net, userId: netEditorId, capability: "manage_nodes", scopeKind: "network", scopeId: "", level: "edit", grantedBy: ownerId });
  setUserGrant({ networkId: net, userId: deptReaderId, capability: "manage_nodes", scopeKind: "department", scopeId: "d-eng", level: "read", grantedBy: ownerId });

  const seedNode = (nodeId: string, ownerUserId: string | null, deptId: string | null, snap: Record<string, unknown>) => {
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, department_id, lifecycle_state, config_snapshot)
       VALUES (?1, ?1, ?1, ?2, ?3, ?4, 'active', ?5)`,
      [nodeId, net, ownerUserId, deptId, JSON.stringify(snap)],
    );
  };
  seedNode(NODE_ALICE, aliceId, "d-eng-sub", { node_secrets_capable: true });
  seedNode(NODE_BOB, bobId, "d-ops", { node_secrets_capable: true });
  seedNode(NODE_NO_DEPT, ownerId, null, { node_secrets_capable: true });
  seedNode(NODE_ORPHAN, removedOwnerId, "d-eng", { node_secrets_capable: true });
  seedNode(NODE_UNRESTRICTED, unrestrictedOwnerId, "d-eng-sub", { node_secrets_capable: true });
  seedNode(DAEMON_NODE, ownerId, "d-eng", { role: "host_supervisor", scoped_secrets_capable: true });

  expect(replaceAgentGrants({
    networkId: net,
    userId: chatOnlyId,
    grants: [{ node_id: NODE_ALICE, can_message: true }],
    actorUserId: ownerId,
  }).ok).toBe(true);

  const nt = createNetworkTokenForNode(ownerId, net, NODE_NO_DEPT, NODE_NO_DEPT);
  expect(nt.ok).toBe(true);
  nodeToken = nt.token!;
  vaultUpsert(net, "VAULT_PAT", "ghp_vault_secret_never_leak_7043");

  const mod = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
}, 60_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

beforeEach(async () => {
  await drainAllPending();
  const { _resetForTest } = await import("./secret-request-ui.js");
  _resetForTest();
});

describe("#7043 positive: node owner & manage_nodes:edit manage independent node secrets over MCP and REST", () => {
  test("restricted node owner (agent_access=granted) can list/put/reload/delete and poll own nsk_* over /mcp", async () => {
    const { pullNodeSecrets, ackNodeSecrets } = await import("./scoped-secrets.js");
    const nodeDaemon = { ok: true as const, networkId: net, daemonNodeId: NODE_ALICE, daemonAlias: NODE_ALICE };

    // 1. node_secret_list + secret_read
    const listed = await mcpTool(aliceToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_ALICE,
      network_id: net,
    });
    expect(listed.ok).toBe(true);
    expect(String(listed.request_id)).toStartWith("nsk_");
    expect(ackNodeSecrets(nodeDaemon, listed.request_id, {
      network_id: net, daemon_node_id: null, node_id: NODE_ALICE, revision: 0, activation: "hot_applied", keys: [],
    }).ok).toBe(true);
    const readList = await mcpTool(aliceToken, "daemon_provider_snapshot", {
      action: "secret_read",
      id: listed.request_id,
      network_id: net,
    });
    expect(readList.ok).toBe(true);
    expect(readList.status).toBe("succeeded");
    expect(readList.snapshot.revision).toBe(0);

    // 2. node_secret_put (GITHUB_TOKEN)
    const secretVal = "ghp_alice_own_node_secret_7043";
    const put = await mcpTool(aliceToken, "daemon_provider_snapshot", {
      action: "node_secret_put",
      id: NODE_ALICE,
      revision: 0,
      provider: { key: "GITHUB_TOKEN", value: secretVal },
      network_id: net,
    });
    expect(put.ok).toBe(true);
    const pulledPut = (pullNodeSecrets(nodeDaemon) as any).requests.find((r: any) => r.request_id === put.request_id);
    expect(pulledPut?.key).toBe("GITHUB_TOKEN");
    expect(pulledPut?.value).toBe(secretVal);
    expect(ackNodeSecrets(nodeDaemon, put.request_id, {
      network_id: net, daemon_node_id: null, node_id: NODE_ALICE, revision: 1, activation: "hot_applied",
      keys: [{ key: "GITHUB_TOKEN", source: "node" }],
    }).ok).toBe(true);
    const readPut = await mcpTool(aliceToken, "daemon_provider_snapshot", {
      action: "secret_read",
      id: put.request_id,
      network_id: net,
    });
    expect(readPut.ok).toBe(true);
    expect(readPut.status).toBe("succeeded");
    expect(readPut.snapshot.keys).toEqual([{ key: "GITHUB_TOKEN", source: "node" }]);
    expect(JSON.stringify(readPut)).not.toContain(secretVal);

    // 3. node_secret_reload
    const reload = await mcpTool(aliceToken, "daemon_provider_snapshot", {
      action: "node_secret_reload",
      id: NODE_ALICE,
      provider: { key: "GITHUB_TOKEN" },
      network_id: net,
    });
    expect(reload.ok).toBe(true);
    expect(ackNodeSecrets(nodeDaemon, reload.request_id, {
      network_id: net, daemon_node_id: null, node_id: NODE_ALICE, revision: 1, activation: "hot_applied",
      keys: [{ key: "GITHUB_TOKEN", source: "node" }],
    }).ok).toBe(true);

    // 4. node_secret_delete
    const del = await mcpTool(aliceToken, "daemon_provider_snapshot", {
      action: "node_secret_delete",
      id: NODE_ALICE,
      revision: 1,
      provider: { key: "GITHUB_TOKEN" },
      network_id: net,
    });
    expect(del.ok).toBe(true);
    expect(ackNodeSecrets(nodeDaemon, del.request_id, {
      network_id: net, daemon_node_id: null, node_id: NODE_ALICE, revision: 2, activation: "hot_applied", keys: [],
    }).ok).toBe(true);
    const readDel = await mcpTool(aliceToken, "daemon_provider_snapshot", {
      action: "secret_read",
      id: del.request_id,
      network_id: net,
    });
    expect(readDel.ok).toBe(true);
    expect(readDel.status).toBe("succeeded");
    expect(readDel.snapshot.keys).toEqual([]);
  });

  test("department manage_nodes:edit member (agent_access=granted) manages child-dept node secrets and network manage_nodes:edit covers no-dept node", async () => {
    const { ackNodeSecrets } = await import("./scoped-secrets.js");
    const aliceDaemon = { ok: true as const, networkId: net, daemonNodeId: NODE_ALICE, daemonAlias: NODE_ALICE };

    // deptEditor has manage_nodes:edit on d-eng; NODE_ALICE is in child dept d-eng-sub.
    const put = await mcpTool(deptEditorToken, "daemon_provider_snapshot", {
      action: "node_secret_put",
      id: NODE_ALICE,
      revision: 0,
      provider: { key: "DEPT_KEY", value: "dept-edit-secret" },
      network_id: net,
    });
    expect(put.ok).toBe(true);
    expect(ackNodeSecrets(aliceDaemon, put.request_id, {
      network_id: net, daemon_node_id: null, node_id: NODE_ALICE, revision: 1, activation: "hot_applied",
      keys: [{ key: "DEPT_KEY", source: "node" }],
    }).ok).toBe(true);
    const poll = await mcpTool(deptEditorToken, "daemon_provider_snapshot", {
      action: "secret_read",
      id: put.request_id,
      network_id: net,
    });
    expect(poll.ok).toBe(true);
    expect(poll.status).toBe("succeeded");

    const del = await mcpTool(deptEditorToken, "daemon_provider_snapshot", {
      action: "node_secret_delete",
      id: NODE_ALICE,
      revision: 1,
      provider: { key: "DEPT_KEY" },
      network_id: net,
    });
    expect(del.ok).toBe(true);
    expect(ackNodeSecrets(aliceDaemon, del.request_id, {
      network_id: net, daemon_node_id: null, node_id: NODE_ALICE, revision: 2, activation: "hot_applied", keys: [],
    }).ok).toBe(true);

    // netEditor has manage_nodes:edit on network -> covers NODE_NO_DEPT (department_id = null).
    const noDeptList = await mcpTool(netEditorToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_NO_DEPT,
      network_id: net,
    });
    expect(noDeptList.ok).toBe(true);
  });

  test("REST /api/nodes/:id/secrets (POST + GET poll + GET pending) matches exact node owner & dept manage_nodes:edit scope", async () => {
    const { requestSecretUi } = await import("./secret-request-ui.js");
    requestSecretUi({ nodeId: NODE_ALICE, key: "GITHUB_TOKEN", label: "GitHub Token", byNodeId: NODE_ALICE });

    // Owner, node owner (alice), and deptEditor all see pending requests & can enqueue/poll
    for (const tok of [ownerToken, aliceToken, deptEditorToken, narrowedAdminToken]) {
      const pending = await restGet(tok, `/api/nodes/${NODE_ALICE}/secrets?network_id=${net}`);
      expect(pending.status).toBe(200);
      expect(pending.body.ok).toBe(true);
      expect(pending.body.pending?.map((p: any) => p.key)).toEqual(["GITHUB_TOKEN"]);
    }

    const created = await restPost(aliceToken, `/api/nodes/${NODE_ALICE}/secrets?network_id=${net}`, { action: "list" });
    expect(created.status).toBe(200);
    expect(created.body.ok).toBe(true);
    expect(created.body.pending?.map((p: any) => p.key)).toEqual(["GITHUB_TOKEN"]);
    const polled = await restGet(aliceToken, `/api/nodes/${NODE_ALICE}/secrets/${created.body.request_id}?network_id=${net}`);
    expect(polled.status).toBe(200);
    expect(polled.body.status).toBe("pending");
  });

  test("network owner, unrestricted admin, and in-scope narrowed admin keep full capabilities (including from_vault)", async () => {
    const { ackNodeSecrets } = await import("./scoped-secrets.js");
    const aliceDaemon = { ok: true as const, networkId: net, daemonNodeId: NODE_ALICE, daemonAlias: NODE_ALICE };

    for (const tok of [ownerToken, adminToken, narrowedAdminToken]) {
      const r = await mcpTool(tok, "daemon_provider_snapshot", {
        action: "node_secret_put",
        id: NODE_ALICE,
        revision: 0,
        provider: { key: "VAULT_PAT", from_vault: true },
        network_id: net,
      });
      expect(r.ok).toBe(true);
      ackNodeSecrets(aliceDaemon, r.request_id, null, true);
    }

    // Narrowed admin (d-eng only) is refused on out-of-scope nodes (d-ops / no-dept)
    for (const outNode of [NODE_BOB, NODE_NO_DEPT]) {
      const r = await mcpTool(narrowedAdminToken, "daemon_provider_snapshot", {
        action: "node_secret_list",
        id: outNode,
        network_id: net,
      });
      expect(r.ok).toBe(false);
      expect(r.error).toBe("secret_admin_required");
    }
  });
});

describe("#7043 negative security boundaries (fail-closed, zero privilege escalation)", () => {
  test("from_vault: true is strictly refused (secret_admin_required) for node owner and manage_nodes:edit members (MCP & REST)", async () => {
    for (const [tok, nodeId] of [
      [aliceToken, NODE_ALICE],
      [deptEditorToken, NODE_ALICE],
      [netEditorToken, NODE_NO_DEPT],
      [unrestrictedOwnerToken, NODE_UNRESTRICTED],
    ] as const) {
      const mcpRes = await mcpTool(tok, "daemon_provider_snapshot", {
        action: "node_secret_put",
        id: nodeId,
        revision: 0,
        provider: { key: "VAULT_PAT", from_vault: true },
        network_id: net,
      });
      expect(mcpRes.ok).toBe(false);
      expect(mcpRes.error).toBe("secret_admin_required");

      const restRes = await restPost(tok, `/api/nodes/${nodeId}/secrets?network_id=${net}`, {
        action: "put",
        key: "VAULT_PAT",
        revision: 0,
        from_vault: true,
      });
      expect(restRes.status).toBe(403);
      expect(restRes.body.error).toBe("secret_admin_required");
    }
  });

  test("Daemon lane (secret_list/put/delete), dsk_* secret_read, and non-node-secret actions stay blocked", async () => {
    const { requestScopedSecrets } = await import("./scoped-secrets.js");
    const dsk = requestScopedSecrets(
      { userId: ownerId, isNode: false, networkId: net },
      DAEMON_NODE,
      null,
      "list",
    ) as any;
    expect(dsk.ok).toBe(true);
    expect(String(dsk.request_id)).toStartWith("dsk_");

    // 1. Restricted members (agent_access=granted): MCP strategy layer keeps agent_access_restricted
    for (const tok of [aliceToken, deptEditorToken, netEditorToken]) {
      for (const args of [
        { action: "secret_list", id: DAEMON_NODE, network_id: net },
        { action: "secret_put", id: DAEMON_NODE, revision: 0, provider: { key: "K", value: "v" }, network_id: net },
        { action: "secret_delete", id: DAEMON_NODE, revision: 0, provider: { key: "K" }, network_id: net },
        { action: "secret_read", id: dsk.request_id, network_id: net },
        { action: "refresh", id: DAEMON_NODE, network_id: net },
        { action: "hub_read", id: DAEMON_NODE, network_id: net },
      ]) {
        const res = await mcpTool(tok, "daemon_provider_snapshot", args);
        expect(res.ok).toBe(false);
        expect(res.error).toBe("agent_access_restricted");
      }
    }

    // 2. Even an unrestricted member (agent_access=all) who owns a node is refused secret_admin_required on Daemon lane & dsk_*
    for (const args of [
      { action: "secret_list", id: DAEMON_NODE, network_id: net },
      { action: "secret_put", id: DAEMON_NODE, revision: 0, provider: { key: "K", value: "v" }, network_id: net },
      { action: "secret_delete", id: DAEMON_NODE, revision: 0, provider: { key: "K" }, network_id: net },
      { action: "secret_read", id: dsk.request_id, network_id: net },
    ]) {
      const res = await mcpTool(unrestrictedOwnerToken, "daemon_provider_snapshot", args);
      expect(res.ok).toBe(false);
      expect(res.error).toBe("secret_admin_required");
    }
  });

  test("cross-node access and reading another user's nsk_* request are refused with secret_admin_required", async () => {
    // Alice (owner of NODE_ALICE) cannot touch NODE_BOB
    for (const args of [
      { action: "node_secret_list", id: NODE_BOB, network_id: net },
      { action: "node_secret_put", id: NODE_BOB, revision: 0, provider: { key: "X", value: "y" }, network_id: net },
      { action: "node_secret_delete", id: NODE_BOB, revision: 0, provider: { key: "X" }, network_id: net },
      { action: "node_secret_reload", id: NODE_BOB, network_id: net },
    ]) {
      const res = await mcpTool(aliceToken, "daemon_provider_snapshot", args);
      expect(res.ok).toBe(false);
      expect(res.error).toBe("secret_admin_required");
    }
    expect((await restGet(aliceToken, `/api/nodes/${NODE_BOB}/secrets?network_id=${net}`)).status).toBe(403);

    // deptEditor (d-eng) cannot touch NODE_BOB (d-ops) or NODE_NO_DEPT (null dept)
    for (const outNode of [NODE_BOB, NODE_NO_DEPT]) {
      const res = await mcpTool(deptEditorToken, "daemon_provider_snapshot", {
        action: "node_secret_list",
        id: outNode,
        network_id: net,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toBe("secret_admin_required");
      expect((await restGet(deptEditorToken, `/api/nodes/${outNode}/secrets?network_id=${net}`)).status).toBe(403);
    }

    // Bob creates an nsk_* on NODE_BOB -> Alice cannot read it via MCP or REST
    const bobReq = await mcpTool(bobToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_BOB,
      network_id: net,
    });
    expect(bobReq.ok).toBe(true);
    const crossRead = await mcpTool(aliceToken, "daemon_provider_snapshot", {
      action: "secret_read",
      id: bobReq.request_id,
      network_id: net,
    });
    expect(crossRead.ok).toBe(false);
    expect(crossRead.error).toBe("secret_admin_required");
    const crossRest = await restGet(aliceToken, `/api/nodes/${NODE_BOB}/secrets/${bobReq.request_id}?network_id=${net}`);
    expect(crossRest.status).toBe(403);
    expect(crossRest.body.error).toBe("secret_admin_required");

    // Owner creates an nsk_* on NODE_ALICE -> Alice cannot read Owner's request either
    const ownerReq = await mcpTool(ownerToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_ALICE,
      network_id: net,
    });
    expect(ownerReq.ok).toBe(true);
    const readOwnerReq = await mcpTool(aliceToken, "daemon_provider_snapshot", {
      action: "secret_read",
      id: ownerReq.request_id,
      network_id: net,
    });
    expect(readOwnerReq.ok).toBe(false);
    expect(readOwnerReq.error).toBe("secret_admin_required");
  });

  test("manage_nodes:read, can_message=1 chat-only member, and removed former owner are all refused secret_admin_required", async () => {
    const { requestSecretUi } = await import("./secret-request-ui.js");
    requestSecretUi({ nodeId: NODE_ALICE, key: "PENDING_KEY", byNodeId: NODE_ALICE });

    for (const [tok, targetNode, restErr] of [
      [deptReaderToken, NODE_ALICE, "secret_admin_required"],
      [chatOnlyToken, NODE_ALICE, "secret_admin_required"],
      [removedOwnerToken, NODE_ORPHAN, "access denied to requested network"],
    ] as const) {
      for (const args of [
        { action: "node_secret_list", id: targetNode, network_id: net },
        { action: "node_secret_put", id: targetNode, revision: 0, provider: { key: "K", value: "v" }, network_id: net },
        { action: "node_secret_delete", id: targetNode, revision: 0, provider: { key: "K" }, network_id: net },
        { action: "node_secret_reload", id: targetNode, network_id: net },
      ]) {
        const res = await mcpTool(tok, "daemon_provider_snapshot", args);
        expect(res.ok).toBe(false);
        expect(res.error).toBe("secret_admin_required");
      }
      const pending = await restGet(tok, `/api/nodes/${targetNode}/secrets?network_id=${net}`);
      expect(pending.status).toBe(403);
      expect(pending.body.error).toBe(restErr);
    }
  });

  test("node token (ntok_) is refused with user_token_required on MCP, REST, and direct lane calls", async () => {
    const { requestNodeSecrets, getScopedSecrets } = await import("./scoped-secrets.js");
    const nodeHuman = { userId: null, isNode: true, networkId: net };
    expect((requestNodeSecrets(nodeHuman, NODE_ALICE, "list") as any).error).toBe("user_token_required");
    expect((requestNodeSecrets(nodeHuman, NODE_ALICE, "put", "K", "v", 0) as any).error).toBe("user_token_required");
    expect((getScopedSecrets(nodeHuman, "nsk_fake") as any).error).toBe("user_token_required");

    // REST endpoints reject node token with 403 user_token_required
    const restPostRes = await restPost(nodeToken, `/api/nodes/${NODE_ALICE}/secrets?network_id=${net}`, { action: "list" });
    expect(restPostRes.status).toBe(403);
    expect(restPostRes.body.error).toBe("user_token_required");

    const restGetRes = await restGet(nodeToken, `/api/nodes/${NODE_ALICE}/secrets?network_id=${net}`);
    expect(restGetRes.status).toBe(403);
    expect(restGetRes.body.error).toBe("user_token_required");

    const restPollRes = await restGet(nodeToken, `/api/nodes/${NODE_ALICE}/secrets/nsk_fake?network_id=${net}`);
    expect(restPollRes.status).toBe(403);
    expect(restPollRes.body.error).toBe("user_token_required");

    // MCP with node token refuses daemon_provider_snapshot node_secret_* (human_only / user_token_required)
    const mcpRes = await mcpTool(nodeToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_ALICE,
      network_id: net,
    });
    expect(mcpRes.ok).toBe(false);
    expect(["user_token_required", "node_permission_denied"]).toContain(mcpRes.error);
  });
});
