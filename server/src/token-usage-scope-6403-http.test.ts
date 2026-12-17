// #6403 — HTTP permission regression tests for `GET /api/token-usage` strict scope filtering:
// Verifies global Hub admin, network owner, unrestricted network admin, department-scoped admin,
// restricted member (single-node grant / department+subdepartment grant / zero grants / forbidden
// explicit node_id), full query fields (nodes/totals/windows/hourly_24h/daily_30d/by_model/
// by_department/coverage/scope) with zero leakage, and node-token 403.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-token-usage-6403-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");

let db: typeof import("./db.js").db;
let server: ReturnType<typeof Bun.serve>;
let base = "";
let netId = "";

let hubAdminToken = "";
let ownerToken = "";
let netAdminToken = "";
let deptScopedAdminToken = "";
let singleGrantMemberToken = "";
let deptGrantMemberToken = "";
let zeroGrantMemberToken = "";
let nodeToken = "";

const TOKEN_USAGE = "/api/token-usage";

async function get(path: string, token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${base}${path}`, { headers });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch {}
  return { status: r.status, body };
}

beforeAll(async () => {
  ({ db } = await import("./db.js"));
  await import("./node-token-usage.js");
  await import("./departments.js");
  await import("./user-grants.js");
  const { register, createNetworkTokenForNode } = await import("./auth.js");
  const { setUserGrant } = await import("./user-grants.js");
  const stamp = Date.now();

  // 1. Register users (explicitly set roles/memberships so tests are independent of prior DB state).
  const adminReg = register(`tu6403_hubadmin_${stamp}`, "Tu6403-HubAdmin-1!");
  const ownerReg = register(`tu6403_owner_${stamp}`, "Tu6403-Owner-1!");
  const netAdminReg = register(`tu6403_netadmin_${stamp}`, "Tu6403-NetAdmin-1!");
  const deptAdminReg = register(`tu6403_deptadmin_${stamp}`, "Tu6403-DeptAdmin-1!");
  const singleMemberReg = register(`tu6403_single_${stamp}`, "Tu6403-Single-1!");
  const deptMemberReg = register(`tu6403_deptmem_${stamp}`, "Tu6403-DeptMem-1!");
  const zeroMemberReg = register(`tu6403_zero_${stamp}`, "Tu6403-Zero-1!");
  for (const r of [adminReg, ownerReg, netAdminReg, deptAdminReg, singleMemberReg, deptMemberReg, zeroMemberReg]) {
    expect(r.ok).toBe(true);
  }

  hubAdminToken = adminReg.token!;
  ownerToken = ownerReg.token!;
  netAdminToken = netAdminReg.token!;
  deptScopedAdminToken = deptAdminReg.token!;
  singleGrantMemberToken = singleMemberReg.token!;
  deptGrantMemberToken = deptMemberReg.token!;
  zeroGrantMemberToken = zeroMemberReg.token!;
  netId = ownerReg.network_id!;

  const userIdOf = (u: string) =>
    db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", u)!.user_id;

  const hubAdminId = userIdOf(`tu6403_hubadmin_${stamp}`);
  const ownerId = userIdOf(`tu6403_owner_${stamp}`);
  const netAdminId = userIdOf(`tu6403_netadmin_${stamp}`);
  const deptAdminId = userIdOf(`tu6403_deptadmin_${stamp}`);
  const singleMemberId = userIdOf(`tu6403_single_${stamp}`);
  const deptMemberId = userIdOf(`tu6403_deptmem_${stamp}`);
  const zeroMemberId = userIdOf(`tu6403_zero_${stamp}`);

  // Ensure hubAdmin is global admin; all others are normal non-admin users.
  db.run("UPDATE users SET role = 'admin' WHERE user_id = ?1", [hubAdminId]);
  for (const uid of [ownerId, netAdminId, deptAdminId, singleMemberId, deptMemberId, zeroMemberId]) {
    db.run("UPDATE users SET role = 'user' WHERE user_id = ?1", [uid]);
  }

  // Add members into owner's network (`netId`):
  db.run(
    "INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'admin', 'all')",
    [netId, netAdminId],
  );
  db.run(
    "INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'admin', 'all')",
    [netId, deptAdminId],
  );
  for (const uid of [singleMemberId, deptMemberId, zeroMemberId]) {
    db.run(
      "INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'member', 'granted')",
      [netId, uid],
    );
  }

  // Create department tree: dept_eng -> dept_sub, plus sibling dept_sales.
  db.run(
    `INSERT INTO network_departments (network_id, department_id, name, parent_id, sort)
     VALUES (?1, 'dept_eng', '研发部', NULL, 0),
            (?1, 'dept_sub', '基础架构组', 'dept_eng', 1),
            (?1, 'dept_sales', '销售部', NULL, 2)`,
    [netId],
  );

  // Create 4 nodes in `netId`: eng, sub, sales, unassigned.
  const nodesSpec = [
    ["n_eng_1", "eng-1", "dept_eng", "2.5.1"],
    ["n_sub_1", "sub-1", "dept_sub", "2.5.0-preview.179"],
    ["n_sales_1", "sales-1", "dept_sales", "2.5.1"],
    ["n_unassigned", "unassigned-1", null, "2.5.0"],
  ] as const;
  for (const [nid, alias, dept, ver] of nodesSpec) {
    db.run(
      "INSERT INTO nodes (node_id, node_name, alias, network_id, department_id, owner_user_id) VALUES (?1, ?2, ?2, ?3, ?4, ?5)",
      [nid, alias, netId, dept, ownerId],
    );
    db.run(
      "INSERT INTO sessions (resume_id, alias, node_id, network_id, status, version) VALUES (?1, ?2, ?3, ?4, 'idle', ?5)",
      [`res_${nid}_${stamp}`, alias, nid, netId, ver],
    );
  }

  // Grants:
  // 1) deptAdmin: manage_nodes narrowed to dept_eng (inherits dept_sub)
  setUserGrant({
    networkId: netId,
    userId: deptAdminId,
    capability: "manage_nodes",
    scopeKind: "department",
    scopeId: "dept_eng",
    level: "read",
    grantedBy: ownerId,
  });
  // 2) singleMember: direct node grant for n_eng_1 only
  db.run(
    "INSERT INTO network_member_agent_grants (network_id, user_id, node_id, can_message) VALUES (?1, ?2, 'n_eng_1', 1)",
    [netId, singleMemberId],
  );
  // 3) deptMember: department grant for dept_eng (inherits dept_sub -> n_eng_1 + n_sub_1)
  db.run(
    "INSERT INTO network_member_department_grants (network_id, user_id, department_id, can_message) VALUES (?1, ?2, 'dept_eng', 1)",
    [netId, deptMemberId],
  );
  // 4) zeroMember: zero grants

  // Node token (must still get 403 user_token_required)
  const nt = createNetworkTokenForNode(ownerId, netId, "eng-1", "n_eng_1");
  expect(nt.ok).toBe(true);
  nodeToken = nt.token!;

  // Seed token usage across all 4 nodes (current hour + 48h ago for h24 vs d7 verification):
  const now = Date.now();
  const hNow = new Date(now).toISOString().slice(0, 13);
  const h48 = new Date(now - 48 * 3_600_000).toISOString().slice(0, 13);
  const usageRows = [
    ["n_eng_1", hNow, "model-eng", 1000, 200, 5000, 0.10],
    ["n_eng_1", h48, "model-eng", 3000, 500, 1000, 0.30],
    ["n_sub_1", hNow, "model-sub", 400, 100, 2000, 0.05],
    ["n_sales_1", hNow, "model-sales", 8000, 2000, 90000, 0.80],
    ["n_sales_1", h48, "model-sales", 2000, 500, 10000, 0.20],
    ["n_unassigned", hNow, "model-unassigned", 500, 50, 100, 0.02],
  ] as const;
  for (const [nid, hour, model, inp, out, cache, cost] of usageRows) {
    db.run(
      `INSERT INTO node_token_usage (network_id, node_id, hour, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      [netId, nid, hour, model, inp, out, cache, cost],
    );
  }

  const mod: any = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

afterAll(() => {
  try {
    if (db && netId) {
      db.run("DELETE FROM node_token_usage WHERE network_id = ?1", [netId]);
      db.run("DELETE FROM sessions WHERE network_id = ?1", [netId]);
      db.run("DELETE FROM nodes WHERE network_id = ?1", [netId]);
      db.run("DELETE FROM network_departments WHERE network_id = ?1", [netId]);
    }
  } catch {}
  try { server?.stop(true); } catch {}
  try { rmSync(PRIVATE_DB_DIR, { recursive: true, force: true }); } catch {}
});

const fullQuery = () =>
  `${TOKEN_USAGE}?network_id=${encodeURIComponent(netId)}&since_hours=24&include_windows=1&include_series=1&include_breakdown=1`;

describe("#6403 GET /api/token-usage strict scope filtering", () => {
  test("1) global Hub admin, network owner, and unrestricted network admin see full network (level='network')", async () => {
    for (const tok of [hubAdminToken, ownerToken, netAdminToken]) {
      const r = await get(fullQuery(), tok);
      expect(r.status).toBe(200);
      expect(r.body.scope).toEqual({ level: "network", visible_node_count: 4 });
      expect(r.body.nodes.map((n: any) => n.node_id).sort()).toEqual(["n_eng_1", "n_sales_1", "n_sub_1", "n_unassigned"]);
      // 24h total = (1200 + 500 + 10000 + 550) = 12250
      expect(r.body.totals.total_tokens).toBe(12250);
      // 7d total = 12250 + 3500 + 2500 = 18250
      expect(r.body.windows.d7.totals.total_tokens).toBe(18250);
      expect(r.body.coverage).toEqual({
        reporting_nodes: 4,
        capable_nodes: 3,
        sessions_with_version: 4,
        sessions_without_known_version: 0,
      });
      expect(r.body.by_model.map((m: any) => m.model).sort()).toEqual([
        "model-eng", "model-sales", "model-sub", "model-unassigned",
      ]);
      expect(r.body.by_department.map((d: any) => d.department_id)).toEqual([
        "dept_sales", "dept_eng", null, "dept_sub",
      ]);
    }
  });

  test("2) department-scoped admin sees ONLY managed dept + sub-dept across every field and gets 403 on out-of-scope node_id", async () => {
    const r = await get(fullQuery(), deptScopedAdminToken);
    expect(r.status).toBe(200);
    expect(r.body.scope).toEqual({ level: "scoped", visible_node_count: 2 });
    expect(r.body.nodes.map((n: any) => n.node_id).sort()).toEqual(["n_eng_1", "n_sub_1"]);
    // 24h: eng (1200) + sub (500) = 1700; sales (10000) & unassigned (550) excluded
    expect(r.body.totals.total_tokens).toBe(1700);
    expect(r.body.windows.h24.totals.total_tokens).toBe(1700);
    expect(r.body.windows.d7.totals.total_tokens).toBe(5200); // 1700 + 3500
    expect(r.body.hourly_24h.reduce((s: number, b: any) => s + b.total_tokens, 0)).toBe(1700);
    expect(r.body.daily_30d.reduce((s: number, b: any) => s + b.total_tokens, 0)).toBe(5200);
    expect(r.body.daily_30d[29].active_nodes).toBe(2);
    expect(r.body.by_model.map((m: any) => m.model).sort()).toEqual(["model-eng", "model-sub"]);
    expect(r.body.by_department.map((d: any) => d.department_id).sort()).toEqual(["dept_eng", "dept_sub"]);
    // Coverage denominator counts ONLY n_eng_1 (2.5.1 capable) + n_sub_1 (preview.179 incapable)
    expect(r.body.coverage).toEqual({
      reporting_nodes: 2,
      capable_nodes: 1,
      sessions_with_version: 2,
      sessions_without_known_version: 0,
    });

    // Authorized child-dept node_id succeeds
    const okSub = await get(`${fullQuery()}&node_id=n_sub_1`, deptScopedAdminToken);
    expect(okSub.status).toBe(200);
    expect(okSub.body.nodes.map((n: any) => n.node_id)).toEqual(["n_sub_1"]);
    expect(okSub.body.totals.total_tokens).toBe(500);

    // Out-of-scope nodes (sales + unassigned) rejected with 403 and zero usage fields
    for (const forbiddenNode of ["n_sales_1", "n_unassigned", "n_nonexistent"]) {
      const denied = await get(`${fullQuery()}&node_id=${forbiddenNode}`, deptScopedAdminToken);
      expect(denied.status).toBe(403);
      expect(denied.body.ok).toBe(false);
      expect(denied.body.error).toBe("forbidden");
      expect(denied.body.nodes).toBeUndefined();
      expect(denied.body.totals).toBeUndefined();
    }
  });

  test("3) restricted member with single-node grant sees ONLY that node across all fields and gets 403 on other nodes", async () => {
    const r = await get(fullQuery(), singleGrantMemberToken);
    expect(r.status).toBe(200);
    expect(r.body.scope).toEqual({ level: "scoped", visible_node_count: 1 });
    expect(r.body.nodes.map((n: any) => n.node_id)).toEqual(["n_eng_1"]);
    expect(r.body.totals.total_tokens).toBe(1200);
    expect(r.body.windows.h24.totals.total_tokens).toBe(1200);
    expect(r.body.windows.d7.totals.total_tokens).toBe(4700);
    expect(r.body.hourly_24h.reduce((s: number, b: any) => s + b.total_tokens, 0)).toBe(1200);
    expect(r.body.daily_30d.reduce((s: number, b: any) => s + b.total_tokens, 0)).toBe(4700);
    expect(r.body.daily_30d[29].active_nodes).toBe(1);
    expect(r.body.by_model.map((m: any) => m.model)).toEqual(["model-eng"]);
    expect(r.body.by_department.map((d: any) => d.department_id)).toEqual(["dept_eng"]);
    expect(r.body.coverage).toEqual({
      reporting_nodes: 1,
      capable_nodes: 1,
      sessions_with_version: 1,
      sessions_without_known_version: 0,
    });

    const okSelf = await get(`${fullQuery()}&node_id=n_eng_1`, singleGrantMemberToken);
    expect(okSelf.status).toBe(200);
    expect(okSelf.body.totals.total_tokens).toBe(1200);

    for (const unauth of ["n_sub_1", "n_sales_1", "n_unassigned"]) {
      const denied = await get(`${fullQuery()}&node_id=${unauth}`, singleGrantMemberToken);
      expect(denied.status).toBe(403);
      expect(denied.body.error).toBe("forbidden");
      expect(denied.body.nodes).toBeUndefined();
    }
  });

  test("4) restricted member with department grant inherits sub-department nodes and never sees sibling/unassigned", async () => {
    const r = await get(fullQuery(), deptGrantMemberToken);
    expect(r.status).toBe(200);
    expect(r.body.scope).toEqual({ level: "scoped", visible_node_count: 2 });
    expect(r.body.nodes.map((n: any) => n.node_id).sort()).toEqual(["n_eng_1", "n_sub_1"]);
    expect(r.body.totals.total_tokens).toBe(1700);
    expect(r.body.windows.d7.totals.total_tokens).toBe(5200);
    expect(r.body.by_model.map((m: any) => m.model).sort()).toEqual(["model-eng", "model-sub"]);
    expect(r.body.by_department.map((d: any) => d.department_id).sort()).toEqual(["dept_eng", "dept_sub"]);
    expect(r.body.coverage).toEqual({
      reporting_nodes: 2,
      capable_nodes: 1,
      sessions_with_version: 2,
      sessions_without_known_version: 0,
    });

    const deniedSales = await get(`${fullQuery()}&node_id=n_sales_1`, deptGrantMemberToken);
    expect(deniedSales.status).toBe(403);
    expect(deniedSales.body.error).toBe("forbidden");
  });

  test("5) restricted member with 0 grants safely returns all-zero response (no SQL IN () error) and 403 on explicit node_id", async () => {
    const r = await get(fullQuery(), zeroGrantMemberToken);
    expect(r.status).toBe(200);
    expect(r.body.scope).toEqual({ level: "scoped", visible_node_count: 0 });
    expect(r.body.nodes).toEqual([]);
    expect(r.body.totals).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
      cost_usd: 0,
    });
    expect(r.body.windows.h24.nodes).toEqual([]);
    expect(r.body.windows.h24.totals.total_tokens).toBe(0);
    expect(r.body.windows.d7.nodes).toEqual([]);
    expect(r.body.windows.d7.totals.total_tokens).toBe(0);
    expect(r.body.hourly_24h).toHaveLength(24);
    expect(r.body.hourly_24h.every((b: any) => b.total_tokens === 0 && b.cost_usd === 0)).toBe(true);
    expect(r.body.daily_30d).toHaveLength(30);
    expect(r.body.daily_30d.every((b: any) => b.total_tokens === 0 && b.active_nodes === 0)).toBe(true);
    expect(r.body.by_model).toEqual([]);
    expect(r.body.by_department).toEqual([]);
    expect(r.body.coverage).toEqual({
      reporting_nodes: 0,
      capable_nodes: 0,
      sessions_with_version: 0,
      sessions_without_known_version: 0,
    });

    const denied = await get(`${fullQuery()}&node_id=n_eng_1`, zeroGrantMemberToken);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe("forbidden");
  });

  test("6) node token continues to be rejected with 403 user_token_required", async () => {
    const r = await get(fullQuery(), nodeToken);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("user_token_required");
  });
});
