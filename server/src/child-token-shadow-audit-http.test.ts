// #5976 Phase 1 (Log-Only) — Shadow audit & migration inventory HTTP/MCP tests.
// Covers:
//   1. Legacy role='child' (created by owner/admin) without explicit node_grants calling
//      admin-level MCP (create_node / delete_node / departments:create) & REST -> still succeeds
//      (zero behavior change!) and increments hit_count in GET /api/networks/:id/child-token-audit.
//   2. Once explicit node_grants (node_lifecycle / node_delete) are added to the child node,
//      repeated calls succeed and DO NOT increment shadow hit_count (zero false positives) while
//      has_suggested_grant_now flips to true.
//   3. Ordinary member-level operations (report_status / get_inbox / send_task / departments:list)
//      by the legacy child node are NEVER recorded in shadow audit.
//   4. role='node_child' (from #5975) remains strictly capped at member and rejected (regression guard).
//   5. GET /api/networks/:id/child-token-audit auth boundary: 401 unauth, 403 ntok_, 403 member, 403 cross-network.
//   6. SQLite -> PostgreSQL dialect translation check on DDL + UPSERT + SELECT queries (zero rowid, zero leaked ?).

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";

const workDir = mkdtempSync(join(tmpdir(), "child-token-shadow-audit-"));
process.env.COMMHUB_DB = join(workDir, "hub.db");

let db: typeof import("./db.js").db;
let bootServer: typeof import("./server.js").bootServer;
let register: typeof import("./auth.js").register;
let createNetwork: typeof import("./auth.js").createNetwork;
let createInvite: typeof import("./auth.js").createInvite;
let joinByInvite: typeof import("./auth.js").joinByInvite;
let createNetworkTokenForNode: typeof import("./auth.js").createNetworkTokenForNode;
let replaceNodeGrants: typeof import("./node-grants.js").replaceNodeGrants;
let sqliteToPostgres: typeof import("./db-adapter.js").sqliteToPostgres;
let CHILD_TOKEN_SHADOW_DDL: string;
let CHILD_TOKEN_SHADOW_UPSERT_SQL: string;
let CHILD_TOKEN_SHADOW_LIST_SQL: string;

let server: ReturnType<typeof import("./server.js").bootServer>;
let baseUrl: string;

let ownerToken: string;
let ownerId: string;
let memberToken: string;
let outsiderToken: string;
let netId: string;
let otherNetId: string;

let daemonNodeId: string;
let daemonToken: string;

let legacyChildNodeId: string;
let legacyChildAlias: string;
let legacyChildTokenId: string;
let legacyChildToken: string;

let nodeChildNodeId: string;
let nodeChildAlias: string;
let nodeChildToken: string;

let targetLegacyNodeId: string;
let targetLegacyAlias: string;

function hashTok(t: string): string {
  return createHash("sha256").update(t).digest("hex");
}

async function restReq(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => null) as any;
  return { status: res.status, body: json };
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "shadow-audit-test", version: "1.0" } },
    }),
  });
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  let payload: any = null;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const rpc = JSON.parse(line.slice(5).trim());
      const text = rpc?.result?.content?.[0]?.text;
      if (typeof text === "string") {
        payload = JSON.parse(text);
        break;
      }
    } catch { /* ignore */ }
  }
  return { status: res.status, raw, payload };
}

beforeAll(async () => {
  ({ db } = await import("./db.js"));
  ({ register, createNetwork, createInvite, joinByInvite, createNetworkTokenForNode } = await import("./auth.js"));
  ({ replaceNodeGrants } = await import("./node-grants.js"));
  ({ sqliteToPostgres } = await import("./db-adapter.js"));
  ({ CHILD_TOKEN_SHADOW_DDL, CHILD_TOKEN_SHADOW_UPSERT_SQL, CHILD_TOKEN_SHADOW_LIST_SQL } = await import("./child-token-shadow-audit.js"));
  ({ bootServer } = await import("./server.js"));

  server = bootServer({ hostname: "127.0.0.1", port: 0 });
  baseUrl = `http://127.0.0.1:${server.port}`;

  // Bootstrap first user so subsequent test users are non-Hub-admin
  register("shadow_bootstrap", "ShadowTest-Pass-1!");
  const owner = register("shadow_owner", "ShadowTest-Pass-1!");
  const member = register("shadow_member", "ShadowTest-Pass-1!");
  const outsider = register("shadow_outsider", "ShadowTest-Pass-1!");
  ownerId = owner.user!.user_id;
  ownerToken = owner.token!;
  memberToken = member.token!;
  outsiderToken = outsider.token!;
  netId = owner.network_id!;
  otherNetId = outsider.network_id!;

  const inv = createInvite(ownerId, netId, "member", 5);
  joinByInvite(member.user!.user_id, inv.invite_code!);

  // Register a reachable host_supervisor daemon for create_node / delete_node dispatch
  daemonNodeId = "n_shadow_daemon";
  const dTok = createNetworkTokenForNode(ownerId, netId, "shadow-daemon", daemonNodeId);
  daemonToken = dTok.token!;
  await mcpCall(daemonToken, "report_status", {
    resume_id: "r_shadow_daemon",
    alias: "shadow-daemon",
    status: "idle",
    node_id: daemonNodeId,
    node_name: "shadow-daemon",
    config_snapshot: {
      role: "host_supervisor",
      daemon_capabilities: { can_create_nodes: true, runtimes_supported: ["claude-agent-sdk"] },
    },
  });

  // 1) Legacy human-created child token (role='child', delegated_from_node_id=NULL, user_id=ownerId)
  legacyChildNodeId = "n_legacy_child_1";
  legacyChildAlias = "legacy-child-1";
  legacyChildTokenId = "tok_legacy_child_1";
  legacyChildToken = `ntok_${randomBytes(16).toString("hex")}`;
  db.run(
    `INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, lifecycle_state, permission_mode, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?3, ?4, 'active', 'normal', datetime('now'), datetime('now'))`,
    [legacyChildNodeId, netId, legacyChildAlias, ownerId],
  );
  db.run(
    `INSERT INTO api_tokens (token_id, token_hash, user_id, network_id, name, scope, role, bound_node_id, node_identity_epoch, delegated_from_node_id)
     VALUES (?1, ?2, ?3, ?4, ?5, 'network', 'child', ?6, 2, NULL)`,
    [legacyChildTokenId, hashTok(legacyChildToken), ownerId, netId, `node:${legacyChildAlias}`, legacyChildNodeId],
  );

  // 2) Delegated node_child token (#5975: role='node_child', delegated_from_node_id set, user_id=ownerId)
  nodeChildNodeId = "n_delegated_child_1";
  nodeChildAlias = "delegated-child-1";
  nodeChildToken = `ntok_${randomBytes(16).toString("hex")}`;
  db.run(
    `INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, created_by_node_id, lifecycle_state, permission_mode, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?3, NULL, ?4, 'active', 'normal', datetime('now'), datetime('now'))`,
    [nodeChildNodeId, netId, nodeChildAlias, legacyChildNodeId],
  );
  db.run(
    `INSERT INTO api_tokens (token_id, token_hash, user_id, network_id, name, scope, role, bound_node_id, node_identity_epoch, delegated_from_node_id)
     VALUES (?1, ?2, ?3, ?4, ?5, 'network', 'node_child', ?6, 2, ?7)`,
    ["tok_delegated_child_1", hashTok(nodeChildToken), ownerId, netId, `node:${nodeChildAlias}`, nodeChildNodeId, legacyChildNodeId],
  );

  // Target legacy node for delete_node shadow check
  targetLegacyNodeId = "node_shadow_target";
  targetLegacyAlias = "legacy-target";
  db.run(
    `INSERT INTO nodes (node_id, network_id, node_name, alias, owner_user_id, lifecycle_state, permission_mode, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?3, ?4, 'active', 'normal', datetime('now'), datetime('now'))`,
    [targetLegacyNodeId, netId, targetLegacyAlias, ownerId],
  );
  const nowMs = Date.now();
  db.run(
    `INSERT INTO api_tokens (token_id, token_hash, user_id, network_id, name, scope, role, bound_node_id, request_id, node_identity_epoch)
     VALUES ('tok_shadow_target', ?1, ?2, ?3, ?4, 'network', 'child', ?5, 'cr_shadow_target', 2)`,
    [hashTok(`ntok_${randomBytes(16).toString("hex")}`), ownerId, netId, `node:${targetLegacyAlias}`, targetLegacyNodeId],
  );
  db.run(
    `INSERT INTO node_create_requests
       (request_id, daemon_node_id, child_name, network_id, runtime, flags_json, env_keys, status, child_token_id, child_node_id, created_at, created_by_token)
     VALUES ('cr_shadow_target', ?1, ?2, ?3, 'claude-agent-sdk', '{}', '[]', 'succeeded', 'tok_shadow_target', ?4, ?5, 'tok_owner')`,
    [daemonNodeId, targetLegacyAlias, netId, targetLegacyNodeId, nowMs],
  );
});

beforeEach(() => {
  db.run("DELETE FROM child_token_inherited_usage");
  replaceNodeGrants(netId, legacyChildNodeId, [], ownerId);
});

afterAll(() => {
  server?.stop(true);
  db?.close();
  rmSync(workDir, { recursive: true, force: true });
});

describe("#5976 Phase 1: legacy role='child' shadow audit & migration inventory", () => {
  test("legacy role='child' without node_grants still succeeds on admin MCP & REST calls and increments shadow audit", async () => {
    // 1) MCP create_node via legacy_admin_node (still succeeds, zero behavior change!)
    const c1 = await mcpCall(legacyChildToken, "create_node", {
      daemon_node_id: daemonNodeId,
      network_id: netId,
      node_spec: { name: "shadow-created-a", runtime: "claude-agent-sdk" },
    });
    expect(c1.payload?.ok).toBe(true);

    const c2 = await mcpCall(legacyChildToken, "create_node", {
      daemon_node_id: daemonNodeId,
      network_id: netId,
      node_spec: { name: "shadow-created-b", runtime: "claude-agent-sdk" },
    });
    expect(c2.payload?.ok).toBe(true);

    // 2) MCP departments:create (admin-only, no node_grants equivalent)
    const d1 = await mcpCall(legacyChildToken, "departments", {
      action: "create",
      name: `Shadow Dept ${Date.now()}`,
      network_id: netId,
    });
    expect(d1.payload?.ok).toBe(true);

    // 3) MCP delete_node on a legacy node (still succeeds via legacy_node, recorded as node_delete!)
    const del1 = await mcpCall(legacyChildToken, "delete_node", {
      node_id: targetLegacyNodeId,
      confirm_alias: targetLegacyAlias,
      network_id: netId,
    });
    expect(del1.payload?.ok).toBe(true);

    // 4) REST privileged view (GET /api/host-supervisors) via legacy child ntok_
    const v1 = await restReq("GET", `/api/host-supervisors?network_id=${netId}`, legacyChildToken);
    expect(v1.status).toBe(200);
    expect(v1.body?.ok).toBe(true);

    // Query read-only migration inventory as network owner (human utok_)
    const audit = await restReq("GET", `/api/networks/${netId}/child-token-audit`, ownerToken);
    expect(audit.status).toBe(200);
    expect(audit.body.ok).toBe(true);
    expect(audit.body.unique_nodes).toBe(1);
    expect(audit.body.total_hits).toBe(5);

    const items: any[] = audit.body.items;
    const createRow = items.find((x) => x.surface === "mcp" && x.action === "create_node");
    expect(createRow).toBeDefined();
    expect(createRow.node_id).toBe(legacyChildNodeId);
    expect(createRow.node_alias).toBe(legacyChildAlias);
    expect(createRow.inherited_role).toBe("owner");
    expect(createRow.suggested_capability).toBe("node_lifecycle");
    expect(createRow.hit_count).toBe(2);
    expect(createRow.has_suggested_grant_now).toBe(false);

    const delRow = items.find((x) => x.surface === "mcp" && x.action === "delete_node");
    expect(delRow).toBeDefined();
    expect(delRow.suggested_capability).toBe("node_delete");
    expect(delRow.hit_count).toBe(1);

    const deptRow = items.find((x) => x.surface === "mcp" && x.action === "departments:create");
    expect(deptRow).toBeDefined();
    expect(deptRow.suggested_capability).toBe("no_grant_equivalent");
    expect(deptRow.hit_count).toBe(1);

    const restRow = items.find((x) => x.surface === "rest" && x.action === "GET /api/host-supervisors");
    expect(restRow).toBeDefined();
    expect(restRow.suggested_capability).toBe("node_lifecycle");
    expect(restRow.hit_count).toBe(1);
  });

  test("once explicit node_grants are granted, repeated calls succeed and DO NOT increment shadow hit_count", async () => {
    // Seed 1 shadow hit before granting
    const before = await mcpCall(legacyChildToken, "create_node", {
      daemon_node_id: daemonNodeId,
      network_id: netId,
      node_spec: { name: "shadow-pre-grant", runtime: "claude-agent-sdk" },
    });
    expect(before.payload?.ok).toBe(true);

    // Explicitly grant node_lifecycle on whole network
    replaceNodeGrants(
      netId,
      legacyChildNodeId,
      [{ capability: "node_lifecycle", scope_kind: "network", scope_id: "", level: "edit" }],
      ownerId,
    );

    // Repeat create_node -> succeeds via delegated_node, MUST NOT increment shadow audit!
    const after = await mcpCall(legacyChildToken, "create_node", {
      daemon_node_id: daemonNodeId,
      network_id: netId,
      node_spec: { name: "shadow-post-grant", runtime: "claude-agent-sdk" },
    });
    expect(after.payload?.ok).toBe(true);

    const audit = await restReq("GET", `/api/networks/${netId}/child-token-audit`, ownerToken);
    expect(audit.status).toBe(200);
    const createRow = audit.body.items.find((x: any) => x.action === "create_node");
    expect(createRow).toBeDefined();
    expect(createRow.hit_count).toBe(1);
    expect(createRow.has_suggested_grant_now).toBe(true);
  });

  test("ordinary member-level operations (report_status / get_inbox / send_task / departments:list) are NOT recorded", async () => {
    const r1 = await mcpCall(legacyChildToken, "report_status", {
      resume_id: "r_legacy_child_1",
      alias: legacyChildAlias,
      status: "idle",
      node_id: legacyChildNodeId,
    });
    expect(r1.payload?.ok).toBe(true);

    const r2 = await mcpCall(legacyChildToken, "get_inbox", { alias: legacyChildAlias });
    expect(r2.payload?.ok).toBe(true);

    const r3 = await mcpCall(legacyChildToken, "send_task", {
      alias: "shadow-daemon",
      task: "normal member message",
      from_session: legacyChildAlias,
      network_id: netId,
    });
    expect(r3.payload?.ok).toBe(true);

    const r4 = await mcpCall(legacyChildToken, "departments", {
      action: "list",
      network_id: netId,
    });
    expect(r4.payload?.ok).toBe(true);

    const audit = await restReq("GET", `/api/networks/${netId}/child-token-audit`, ownerToken);
    expect(audit.status).toBe(200);
    expect(audit.body.total_hits).toBe(0);
    expect(audit.body.items).toEqual([]);
  });

  test("regression #5975: role='node_child' remains strictly capped at member and rejected without shadow entries", async () => {
    const c = await mcpCall(nodeChildToken, "create_node", {
      daemon_node_id: daemonNodeId,
      network_id: netId,
      node_spec: { name: "should-be-blocked", runtime: "claude-agent-sdk" },
    });
    expect(c.payload?.ok).toBe(false);
    expect(c.payload?.error).toBe("node_lifecycle_not_granted");

    const d = await mcpCall(nodeChildToken, "departments", {
      action: "create",
      name: "Blocked Dept",
      network_id: netId,
    });
    expect(d.payload?.ok).toBe(false);

    const audit = await restReq("GET", `/api/networks/${netId}/child-token-audit`, ownerToken);
    expect(audit.status).toBe(200);
    expect(audit.body.total_hits).toBe(0);
    expect(audit.body.items).toEqual([]);
  });

  test("GET /api/networks/:id/child-token-audit rejects unauth (401), ntok_ (403), member (403), and cross-network (403)", async () => {
    const noAuth = await restReq("GET", `/api/networks/${netId}/child-token-audit`);
    expect(noAuth.status).toBe(401);

    const nodeTok = await restReq("GET", `/api/networks/${netId}/child-token-audit`, legacyChildToken);
    expect(nodeTok.status).toBe(403);
    expect(nodeTok.body.error).toBe("user_token_required");

    const mem = await restReq("GET", `/api/networks/${netId}/child-token-audit`, memberToken);
    expect(mem.status).toBe(403);
    expect(mem.body.error).toBe("permission_denied");

    const cross = await restReq("GET", `/api/networks/${netId}/child-token-audit`, outsiderToken);
    expect(cross.status).toBe(403);
    expect(cross.body.error).toBe("permission_denied");

    // Verify owner of other network gets 200 empty report for their own network
    const ownOther = await restReq("GET", `/api/networks/${otherNetId}/child-token-audit`, outsiderToken);
    expect(ownOther.status).toBe(200);
    expect(ownOther.body.items).toEqual([]);
  });

  test("PG dialect compatibility: DDL, UPSERT, and SELECT translate cleanly without rowid or leaked placeholders", () => {
    for (const sql of [CHILD_TOKEN_SHADOW_DDL, CHILD_TOKEN_SHADOW_UPSERT_SQL, CHILD_TOKEN_SHADOW_LIST_SQL]) {
      expect(sql.toLowerCase()).not.toContain("rowid");
      const pg = sqliteToPostgres(sql);
      expect(pg).not.toMatch(/\?\d+/);
    }
    const pgUpsert = sqliteToPostgres(CHILD_TOKEN_SHADOW_UPSERT_SQL);
    expect(pgUpsert).toContain("$1");
    expect(pgUpsert).toContain("$7");
    expect(pgUpsert).toContain("ON CONFLICT");
  });
});
