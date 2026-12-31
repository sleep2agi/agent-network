// #7046 — Hub `PUT /api/nodes/:id/owner` + `/health` capability `node_owner_assign`.
// Verifies:
//   - `/health` advertises `node_owner_assign`;
//   - Network owner / admin can assign a node's `owner_user_id` to an in-network
//     member (including restricted `agent_access='granted'` `member`), or clear to `null`;
//   - `GET /api/nodes` immediately reflects updated `owner_user_id` (and node tokens still omit it);
//   - `audit_log` records `node_owner_changed` with `{ from, to }`;
//   - End-to-end linkage with #7043: newly assigned member immediately gains independent
//     node secret management (`node_secret_list`/`put`) and loses it immediately on clear/transfer;
//   - Negative boundaries: unauth (401), node token (403 user_token_required),
//     plain member / current node owner self-transfer (403 permission_denied),
//     department-narrowed admin out-of-scope (403 out_of_scope),
//     cross-network user (404 user_not_found), readonly/viewer member (400 owner_cannot_be_readonly),
//     invalid payload (400 invalid_owner_user_id), deleted/unknown node (404 node_not_found).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-node-owner-assign-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
process.env.ANET_HUB_SECRET_VAULT_KEY = "75".repeat(32);

const PW = "NodeOwnerAssign-Pass1!";
let hub: ReturnType<typeof Bun.serve>;
let base = "";
let net = "";
let otherNet = "";

let ownerToken = "", ownerId = "";
let adminToken = "", adminId = "";
let narrowedAdminToken = "", narrowedAdminId = "";
let memberAToken = "", memberAId = "";
let memberBToken = "", memberBId = "";
let viewerToken = "", viewerId = "";
let readonlyFixtureId = "";
let outsiderId = "";
let nodeToken = "";

const NODE_ENG = "n_7046_eng";
const NODE_OPS = "n_7046_ops";
const NODE_NO_DEPT = "n_7046_nodept";
const NODE_DELETED = "n_7046_deleted";
const ALL_NODES = [NODE_ENG, NODE_OPS, NODE_NO_DEPT];

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function putOwner(token: string | null, nodeId: string, body: unknown, query = `?network_id=${net}`) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}/api/nodes/${encodeURIComponent(nodeId)}/owner${query}`, {
    method: "PUT",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function getNodes(token: string, query = `?network_id=${net}`) {
  const res = await fetch(`${base}/api/nodes${query}`, { headers: auth(token) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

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

async function drainPending() {
  const { pullNodeSecrets, ackNodeSecrets } = await import("./scoped-secrets.js");
  for (const nid of ALL_NODES) {
    const d = { ok: true as const, networkId: net, daemonNodeId: nid, daemonAlias: nid };
    const pulled = pullNodeSecrets(d) as any;
    if (pulled?.ok && Array.isArray(pulled.requests)) {
      for (const req of pulled.requests) ackNodeSecrets(d, req.request_id, null, true);
    }
  }
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  await import("./department-heads.js");
  const { register, addNetworkMember, createNetworkTokenForNode } = await import("./auth.js");
  const { setUserGrant } = await import("./user-grants.js");

  const stamp = Date.now();
  const mk = (tag: string) => {
    const r = register(`u7046_${tag}_${stamp}`, PW);
    expect(r.ok).toBe(true);
    return { token: r.token!, id: r.user!.user_id, net: r.network_id! };
  };

  const owner = mk("owner");
  ownerToken = owner.token; ownerId = owner.id; net = owner.net;

  const admin = mk("admin");
  adminToken = admin.token; adminId = admin.id;
  expect(addNetworkMember(net, adminId, "admin", ownerId).ok).toBe(true);

  const narrowedAdmin = mk("nadmin");
  narrowedAdminToken = narrowedAdmin.token; narrowedAdminId = narrowedAdmin.id;
  expect(addNetworkMember(net, narrowedAdminId, "admin", ownerId).ok).toBe(true);

  const memberA = mk("memberA");
  memberAToken = memberA.token; memberAId = memberA.id;
  expect(addNetworkMember(net, memberAId, "member", ownerId).ok).toBe(true);

  const memberB = mk("memberB");
  memberBToken = memberB.token; memberBId = memberB.id;
  expect(addNetworkMember(net, memberBId, "member", ownerId).ok).toBe(true);

  const viewer = mk("viewer");
  viewerToken = viewer.token; viewerId = viewer.id;
  expect(addNetworkMember(net, viewerId, "viewer", ownerId).ok).toBe(true);

  const readonlyFixture = mk("readonly");
  readonlyFixtureId = readonlyFixture.id;
  db.run(
    "INSERT INTO network_members (user_id, network_id, role, joined_at) VALUES (?1, ?2, 'readonly', datetime('now'))",
    [readonlyFixtureId, net],
  );

  const outsider = mk("outsider");
  outsiderId = outsider.id; otherNet = outsider.net;

  // Departments: d-eng -> d-eng-sub, plus separate d-ops.
  db.run("INSERT INTO network_departments (network_id, department_id, name, parent_id, sort) VALUES (?1,'d-eng','Engineering',NULL,0)", [net]);
  db.run("INSERT INTO network_departments (network_id, department_id, name, parent_id, sort) VALUES (?1,'d-eng-sub','Backend','d-eng',1)", [net]);
  db.run("INSERT INTO network_departments (network_id, department_id, name, parent_id, sort) VALUES (?1,'d-ops','Operations',NULL,2)", [net]);

  setUserGrant({ networkId: net, userId: narrowedAdminId, capability: "manage_nodes", scopeKind: "department", scopeId: "d-eng", level: "edit", grantedBy: ownerId });

  const seedNode = (id: string, ownerUid: string | null, deptId: string | null, state = "active") => {
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, department_id, lifecycle_state, config_snapshot)
       VALUES (?1, ?1, ?1, ?2, ?3, ?4, ?5, ?6)`,
      [id, net, ownerUid, deptId, state, JSON.stringify({ node_secrets_capable: true })],
    );
  };
  seedNode(NODE_ENG, ownerId, "d-eng-sub", "active");
  seedNode(NODE_OPS, ownerId, "d-ops", "active");
  seedNode(NODE_NO_DEPT, ownerId, null, "active");
  seedNode(NODE_DELETED, ownerId, "d-eng", "deleted");

  const nt = createNetworkTokenForNode(ownerId, net, NODE_NO_DEPT, NODE_NO_DEPT);
  expect(nt.ok).toBe(true);
  nodeToken = nt.token!;

  const mod = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
}, 60_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

beforeEach(async () => {
  await drainPending();
  const { db } = await import("./db.js");
  db.run("UPDATE nodes SET owner_user_id = ?1 WHERE node_id IN (?2, ?3, ?4)", [ownerId, NODE_ENG, NODE_OPS, NODE_NO_DEPT]);
});

describe("#7046 /health capability & PUT /api/nodes/:id/owner", () => {
  test("GET /health advertises node_owner_assign capability", async () => {
    const anon = (await (await fetch(`${base}/health`)).json()) as any;
    expect(anon.capabilities).toContain("node_owner_assign");

    const authed = (await (await fetch(`${base}/health`, { headers: auth(ownerToken) })).json()) as any;
    expect(authed.capabilities).toContain("node_owner_assign");
  });

  test("owner/admin assigns node to restricted member, GET /api/nodes reflects immediately, audit_log records change, and #7043 node secret access activates & revokes live", async () => {
    const { db } = await import("./db.js");

    // Before assignment: restricted memberA cannot manage NODE_ENG secrets
    const deniedBefore = await mcpTool(memberAToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_ENG,
      network_id: net,
    });
    expect(deniedBefore.ok).toBe(false);
    expect(deniedBefore.error).toBe("secret_admin_required");

    // Owner assigns NODE_ENG -> memberA
    const assigned = await putOwner(ownerToken, NODE_ENG, { owner_user_id: memberAId });
    expect(assigned.status).toBe(200);
    expect(assigned.body).toEqual({
      ok: true,
      node_id: NODE_ENG,
      network_id: net,
      owner_user_id: memberAId,
      previous_owner_user_id: ownerId,
    });

    // GET /api/nodes (full & light=1) immediately returns new owner_user_id
    for (const q of [`?network_id=${net}`, `?network_id=${net}&light=1`]) {
      const list = await getNodes(ownerToken, q);
      expect(list.status).toBe(200);
      const row = (list.body.nodes as any[]).find((n) => n.node_id === NODE_ENG);
      expect(row?.owner_user_id).toBe(memberAId);
    }

    // audit_log recorded node_owner_changed
    const audit = db.get<{ action: string; target_id: string; detail: string; user_id: string; network_id: string }>(
      "SELECT action, target_id, detail, user_id, network_id FROM audit_log WHERE action = 'node_owner_changed' AND target_id = ?1 ORDER BY id DESC LIMIT 1",
      NODE_ENG,
    );
    expect(audit).not.toBeNull();
    expect(audit!.user_id).toBe(ownerId);
    expect(audit!.network_id).toBe(net);
    expect(JSON.parse(audit!.detail)).toEqual({ from: ownerId, to: memberAId });

    // #7043 live linkage: memberA can immediately list & put independent node secrets
    const listOk = await mcpTool(memberAToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_ENG,
      network_id: net,
    });
    expect(listOk.ok).toBe(true);
    expect(String(listOk.request_id)).toStartWith("nsk_");
    await drainPending();

    const putOk = await mcpTool(memberAToken, "daemon_provider_snapshot", {
      action: "node_secret_put",
      id: NODE_ENG,
      revision: 0,
      provider: { key: "GITHUB_TOKEN", value: "ghp_assigned_owner_7046" },
      network_id: net,
    });
    expect(putOk.ok).toBe(true);
    await drainPending();

    // Even as the new owner, memberA CANNOT self-transfer ownership to memberB
    const selfTransfer = await putOwner(memberAToken, NODE_ENG, { owner_user_id: memberBId });
    expect(selfTransfer.status).toBe(403);
    expect(selfTransfer.body.error).toBe("permission_denied");

    // Admin transfers NODE_ENG -> memberB: memberA loses access immediately, memberB gains it immediately
    const transferred = await putOwner(adminToken, NODE_ENG, { owner_user_id: memberBId });
    expect(transferred.status).toBe(200);
    expect(transferred.body).toEqual({
      ok: true,
      node_id: NODE_ENG,
      network_id: net,
      owner_user_id: memberBId,
      previous_owner_user_id: memberAId,
    });

    const revokedA = await mcpTool(memberAToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_ENG,
      network_id: net,
    });
    expect(revokedA.ok).toBe(false);
    expect(revokedA.error).toBe("secret_admin_required");

    const grantedB = await mcpTool(memberBToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_ENG,
      network_id: net,
    });
    expect(grantedB.ok).toBe(true);
    await drainPending();

    // Owner clears owner_user_id to null -> GET /api/nodes shows null & memberB immediately loses secret access
    const cleared = await putOwner(ownerToken, NODE_ENG, { owner_user_id: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({
      ok: true,
      node_id: NODE_ENG,
      network_id: net,
      owner_user_id: null,
      previous_owner_user_id: memberBId,
    });
    const afterClear = await getNodes(ownerToken);
    expect((afterClear.body.nodes as any[]).find((n) => n.node_id === NODE_ENG)?.owner_user_id).toBeNull();

    const revokedB = await mcpTool(memberBToken, "daemon_provider_snapshot", {
      action: "node_secret_list",
      id: NODE_ENG,
      network_id: net,
    });
    expect(revokedB.ok).toBe(false);
    expect(revokedB.error).toBe("secret_admin_required");
  });

  test("negative boundaries: unauth, node token, plain member, narrowed admin out_of_scope, cross-network user, readonly/viewer, invalid body, deleted node", async () => {
    // 1. Unauthenticated -> 401
    expect((await putOwner(null, NODE_ENG, { owner_user_id: memberAId })).status).toBe(401);

    // 2. Node token -> 403 user_token_required
    const nodeRes = await putOwner(nodeToken, NODE_NO_DEPT, { owner_user_id: memberAId });
    expect(nodeRes.status).toBe(403);
    expect(nodeRes.body.error).toBe("user_token_required");

    // 3. Plain member & viewer -> 403 permission_denied
    for (const tok of [memberAToken, viewerToken]) {
      const r = await putOwner(tok, NODE_ENG, { owner_user_id: memberBId });
      expect(r.status).toBe(403);
      expect(r.body.error).toBe("permission_denied");
    }

    // 4. Department-narrowed admin (d-eng) succeeds on d-eng-sub, refused 403 out_of_scope on d-ops & no-dept
    const inScope = await putOwner(narrowedAdminToken, NODE_ENG, { owner_user_id: memberAId });
    expect(inScope.status).toBe(200);
    expect(inScope.body.owner_user_id).toBe(memberAId);

    for (const outNode of [NODE_OPS, NODE_NO_DEPT]) {
      const outRes = await putOwner(narrowedAdminToken, outNode, { owner_user_id: memberAId });
      expect(outRes.status).toBe(403);
      expect(outRes.body.error).toBe("out_of_scope");
    }

    // 5. Cross-network user -> 404 user_not_found
    const crossUser = await putOwner(ownerToken, NODE_ENG, { owner_user_id: outsiderId });
    expect(crossUser.status).toBe(404);
    expect(crossUser.body.error).toBe("user_not_found");

    // 6. Read-only member (both real 'viewer' role and literal 'readonly' role) -> 400 owner_cannot_be_readonly
    for (const roId of [viewerId, readonlyFixtureId]) {
      const roRes = await putOwner(ownerToken, NODE_ENG, { owner_user_id: roId });
      expect(roRes.status).toBe(400);
      expect(roRes.body.error).toBe("owner_cannot_be_readonly");
    }

    // 7. Invalid body shapes -> 400 invalid_owner_user_id / invalid_json
    for (const badBody of [{}, { owner_user_id: "" }, { owner_user_id: "   " }, { owner_user_id: 123 }, { owner_user_id: [] }]) {
      const badRes = await putOwner(ownerToken, NODE_ENG, badBody);
      expect(badRes.status).toBe(400);
      expect(badRes.body.error).toBe("invalid_owner_user_id");
    }
    const badJson = await putOwner(ownerToken, NODE_ENG, "{not-json");
    expect(badJson.status).toBe(400);
    expect(badJson.body.error).toBe("invalid_json");

    // 8. Deleted node, unknown node, and mismatched network_id -> 404 node_not_found
    expect((await putOwner(ownerToken, NODE_DELETED, { owner_user_id: memberAId })).status).toBe(404);
    expect((await putOwner(ownerToken, "n_does_not_exist", { owner_user_id: memberAId })).status).toBe(404);
    expect((await putOwner(ownerToken, NODE_ENG, { owner_user_id: memberAId }, `?network_id=${otherNet}`)).status).toBe(404);
  });
});
