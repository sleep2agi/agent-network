// #6762（父卡 #6761）组织与部门「近期大目标」端到端回归测试：
//   - 全网根组织（root）与多级子部门读写、列表摘要不返回长 doc、部分更新保留未传字段、双空删行
//   - 上级继承链 ancestors 顺序（root → 顶层父部门 → 直接父部门，不含自身）
//   - 权限矩阵：owner/admin/Hub admin、RFC-040 部门负责人（仅管辖子树）、普通成员/viewer/跨网/ntok_ 403
//   - Unicode 长度边界（goal ≤ 200 码点、doc ≤ 20,000 码点）、Cache-Control: no-store
//   - 删除部门联动清理 network_org_goals 行
//   - Agent org_whoami 自动透出 org_goals 目标链且不改动 MCP tools/list
//   - PostgreSQL SQL 翻译兼容校验

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-org-goals-6762-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
process.env.HOST = "127.0.0.1";

const PW = "OrgGoals6762!x";
const stamp = Date.now();

let db: any;
let hub: any;
let BASE = "";
let NET = "";
let NET_NAME = "";
let FOREIGN_NET = "";

let ownerTok = "";
let adminTok = "";
let headTok = "";
let memberTok = "";
let memberId = "";
let viewerHeadTok = "";
let foreignTok = "";
let nodeTok = "";
let unassignedNodeTok = "";
let foreignNodeTok = "";

let ownerId = "";
let headId = "";
let viewerHeadId = "";
let nodeId = "";
let unassignedNodeId = "";

let deptEng = "";
let deptBackend = "";
let deptApi = "";
let deptSales = "";
let deptViewerLed = "";

async function httpJson(token: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    body: await res.json().catch(() => null) as any,
  };
}

async function mcpRpc(token: string, method: string, params: Record<string, unknown>) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const dataLine = raw.split("\n").filter((l) => l.startsWith("data:")).at(-1);
  const parsed = JSON.parse(dataLine ? dataLine.slice(5).trim() : raw);
  expect(parsed.error).toBeUndefined();
  return parsed.result;
}

async function callWhoami(token: string) {
  const result = await mcpRpc(token, "tools/call", { name: "org_whoami", arguments: {} });
  return JSON.parse(result.content[0].text);
}

beforeAll(async () => {
  ({ db } = await import("./db.js"));
  const { addNetworkMember, createNetworkTokenForNode, register } = await import("./auth.js");
  const { createDepartment, setAgentDepartment } = await import("./departments.js");
  const { bootServer } = await import("./server.js");

  const owner = register(`og6762_owner_${stamp}`, PW);
  expect(owner.ok).toBe(true);
  ownerTok = owner.token!;
  ownerId = owner.user!.user_id;
  NET = owner.network_id!;
  NET_NAME = db.get("SELECT network_name FROM networks WHERE network_id = ?1", NET).network_name;

  const mkMember = (suffix: string, role: "admin" | "member" | "viewer") => {
    const r = register(`og6762_${suffix}_${stamp}`, PW);
    expect(r.ok).toBe(true);
    expect(addNetworkMember(NET, r.user!.user_id, role, ownerId, { agentAccess: "all" }).ok).toBe(true);
    return { token: r.token!, id: r.user!.user_id };
  };

  adminTok = mkMember("admin", "admin").token;
  const head = mkMember("head", "member");
  headTok = head.token;
  headId = head.id;
  ({ token: memberTok, id: memberId } = mkMember("member", "member"));
  const viewerHead = mkMember("vhead", "viewer");
  viewerHeadTok = viewerHead.token;
  viewerHeadId = viewerHead.id;

  const foreign = register(`og6762_foreign_${stamp}`, PW);
  expect(foreign.ok).toBe(true);
  foreignTok = foreign.token!;
  FOREIGN_NET = foreign.network_id!;

  // Multi-level department hierarchy:
  //   root -> eng (head=headId) -> backend -> api
  //   root -> sales
  //   root -> viewerLed (leader=viewerHeadId; viewer gets no write power per RFC-040)
  const d1 = createDepartment(NET, ownerId, { name: "研发中心", leader_user_id: headId });
  expect(d1.ok).toBe(true);
  deptEng = (d1 as any).department.id;

  const d2 = createDepartment(NET, ownerId, { name: "后端组", parent_id: deptEng });
  expect(d2.ok).toBe(true);
  deptBackend = (d2 as any).department.id;

  const d3 = createDepartment(NET, ownerId, { name: "API小组", parent_id: deptBackend });
  expect(d3.ok).toBe(true);
  deptApi = (d3 as any).department.id;

  const d4 = createDepartment(NET, ownerId, { name: "商务部" });
  expect(d4.ok).toBe(true);
  deptSales = (d4 as any).department.id;

  const d5 = createDepartment(NET, ownerId, { name: "只读观察部", leader_user_id: viewerHeadId });
  expect(d5.ok).toBe(true);
  deptViewerLed = (d5 as any).department.id;

  nodeId = `node_og6762_api_${stamp}`;
  unassignedNodeId = `node_og6762_free_${stamp}`;
  const foreignNodeId = `node_og6762_foreign_${stamp}`;
  nodeTok = createNetworkTokenForNode(ownerId, NET, `og-api-${stamp}`, nodeId).token!;
  unassignedNodeTok = createNetworkTokenForNode(ownerId, NET, `og-free-${stamp}`, unassignedNodeId).token!;
  foreignNodeTok = createNetworkTokenForNode(foreign.user!.user_id, FOREIGN_NET, `og-for-${stamp}`, foreignNodeId).token!;

  expect(setAgentDepartment(NET, nodeId, deptApi).ok).toBe(true);

  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6762 REST /api/networks/:id/org-goals CRUD, inheritance & auth", () => {
  test("initial empty GET returns every existing department with accurate viewer_can.edit & Cache-Control: no-store", async () => {
    const ownerList = await httpJson(ownerTok, "GET", `/api/networks/${NET}/org-goals`);
    expect(ownerList.status).toBe(200);
    expect(ownerList.cacheControl).toBe("no-store");
    expect(ownerList.body.ok).toBe(true);
    expect(ownerList.body.network_id).toBe(NET);
    expect(ownerList.body.root).toEqual({
      scope_id: "root",
      goal: null,
      has_doc: false,
      updated_at: null,
      viewer_can: { edit: true },
    });
    for (const id of [deptEng, deptBackend, deptApi, deptSales, deptViewerLed]) {
      expect(ownerList.body.departments[id]).toEqual({
        scope_id: id,
        goal: null,
        has_doc: false,
        updated_at: null,
        viewer_can: { edit: true },
      });
      expect(Object.prototype.hasOwnProperty.call(ownerList.body.departments[id], "doc")).toBe(false);
    }

    // Department head sees edit=true ONLY on eng + its descendants (backend, api), NOT root or sales
    const headList = await httpJson(headTok, "GET", `/api/networks/${NET}/org-goals`);
    expect(headList.status).toBe(200);
    expect(headList.cacheControl).toBe("no-store");
    expect(headList.body.root.viewer_can.edit).toBe(false);
    expect(headList.body.departments[deptEng].viewer_can.edit).toBe(true);
    expect(headList.body.departments[deptBackend].viewer_can.edit).toBe(true);
    expect(headList.body.departments[deptApi].viewer_can.edit).toBe(true);
    expect(headList.body.departments[deptSales].viewer_can.edit).toBe(false);
    expect(headList.body.departments[deptViewerLed].viewer_can.edit).toBe(false);

    // Regular member, viewer-leader, and same-network ntok_ can read but viewer_can.edit is always false
    for (const tok of [memberTok, viewerHeadTok, nodeTok]) {
      const r = await httpJson(tok, "GET", `/api/networks/${NET}/org-goals`);
      expect(r.status).toBe(200);
      expect(r.cacheControl).toBe("no-store");
      expect(r.body.root.viewer_can.edit).toBe(false);
      for (const id of [deptEng, deptBackend, deptApi, deptSales, deptViewerLed]) {
        expect(r.body.departments[id].viewer_can.edit).toBe(false);
      }
    }
  });

  test("unassigned node org_whoami returns empty org_goals default before any goals are written", async () => {
    const w = await callWhoami(unassignedNodeTok);
    expect(w.ok).toBe(true);
    expect(w.org_goals).toEqual({
      root_goal: null,
      department_goal: null,
      ancestors: [],
    });
  });

  test("multi-level write/read, partial field preservation, ancestors chain order, and no doc in list", async () => {
    // Owner writes root goal + doc
    const putRoot = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/root`, {
      goal: "  Q4 全网交付组织目标闭环  ",
      doc: "# 组织纲领\n\n- 完成三端目标对齐",
    });
    expect(putRoot.status).toBe(200);
    expect(putRoot.cacheControl).toBe("no-store");
    expect(putRoot.body.ok).toBe(true);
    expect(putRoot.body.scope_id).toBe("root");
    expect(putRoot.body.goal).toBe("Q4 全网交付组织目标闭环");
    expect(putRoot.body.doc).toBe("# 组织纲领\n\n- 完成三端目标对齐");
    expect(putRoot.body.has_doc).toBe(true);
    expect(typeof putRoot.body.updated_at).toBe("string");
    expect(putRoot.body.ancestors).toEqual([]);
    expect(putRoot.body.viewer_can).toEqual({ edit: true });

    // Partial update on root (only goal) preserves doc
    const patchRoot = await httpJson(adminTok, "PUT", `/api/networks/${NET}/org-goals/root`, {
      goal: "Q4 全网交付组织目标闭环 v2",
    });
    expect(patchRoot.status).toBe(200);
    expect(patchRoot.body.goal).toBe("Q4 全网交付组织目标闭环 v2");
    expect(patchRoot.body.doc).toBe("# 组织纲领\n\n- 完成三端目标对齐");
    expect(patchRoot.body.has_doc).toBe(true);

    // Department head writes eng goal + doc and api goal (leaves backend without goal to test gap handling)
    const putEng = await httpJson(headTok, "PUT", `/api/networks/${NET}/org-goals/${deptEng}`, {
      goal: "核心链路稳定性 99.95%",
      doc: "## 研发中心重点\n- Hub 双库一致",
    });
    expect(putEng.status).toBe(200);
    expect(putEng.body.ancestors).toEqual([
      { scope_id: "root", name: NET_NAME, goal: "Q4 全网交付组织目标闭环 v2", has_doc: true },
    ]);

    const putApi = await httpJson(headTok, "PUT", `/api/networks/${NET}/org-goals/${deptApi}`, {
      goal: "REST 契约 100% 对齐客户端与 Dashboard",
    });
    expect(putApi.status).toBe(200);
    expect(putApi.body.has_doc).toBe(false);
    expect(putApi.body.doc).toBeNull();
    // Ancestors order: root -> eng -> backend (excludes api itself)
    expect(putApi.body.ancestors).toEqual([
      { scope_id: "root", name: NET_NAME, goal: "Q4 全网交付组织目标闭环 v2", has_doc: true },
      { scope_id: deptEng, name: "研发中心", goal: "核心链路稳定性 99.95%", has_doc: true },
      { scope_id: deptBackend, name: "后端组", goal: null, has_doc: false },
    ]);

    // GET detail as node token succeeds with full doc + ancestors and viewer_can.edit=false
    const nodeDetail = await httpJson(nodeTok, "GET", `/api/networks/${NET}/org-goals/${deptApi}`);
    expect(nodeDetail.status).toBe(200);
    expect(nodeDetail.cacheControl).toBe("no-store");
    expect(nodeDetail.body.goal).toBe("REST 契约 100% 对齐客户端与 Dashboard");
    expect(nodeDetail.body.ancestors).toEqual(putApi.body.ancestors);
    expect(nodeDetail.body.viewer_can).toEqual({ edit: false });

    // List summary returns goal + has_doc, never long doc text
    const list = await httpJson(memberTok, "GET", `/api/networks/${NET}/org-goals`);
    expect(list.status).toBe(200);
    expect(list.body.root.goal).toBe("Q4 全网交付组织目标闭环 v2");
    expect(list.body.root.has_doc).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(list.body.root, "doc")).toBe(false);
    expect(list.body.departments[deptEng].has_doc).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(list.body.departments[deptEng], "doc")).toBe(false);
    expect(list.body.departments[deptApi].goal).toBe("REST 契约 100% 对齐客户端与 Dashboard");
    expect(list.body.departments[deptApi].has_doc).toBe(false);

    // Clearing both goal and doc deletes DB row and returns updated_at: null
    const putSales = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${deptSales}`, {
      goal: "临时目标",
      doc: "临时说明",
    });
    expect(putSales.status).toBe(200);
    const clearSales = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${deptSales}`, {
      goal: "   ",
      doc: "",
    });
    expect(clearSales.status).toBe(200);
    expect(clearSales.body.goal).toBeNull();
    expect(clearSales.body.doc).toBeNull();
    expect(clearSales.body.has_doc).toBe(false);
    expect(clearSales.body.updated_at).toBeNull();
    expect(db.get("SELECT 1 AS x FROM network_org_goals WHERE network_id = ?1 AND scope_id = ?2", NET, deptSales)).toBeFalsy();
  });

  test("strict auth boundaries: head cannot edit root/sibling; member/viewer/cross-net/ntok_ rejected; unknown/__root__ 404", async () => {
    // No auth -> 401
    const noAuth = await httpJson(null, "GET", `/api/networks/${NET}/org-goals`);
    expect(noAuth.status).toBe(401);
    expect(noAuth.cacheControl).toBe("no-store");

    // Cross-network user & node -> 403
    for (const tok of [foreignTok, foreignNodeTok]) {
      expect((await httpJson(tok, "GET", `/api/networks/${NET}/org-goals`)).status).toBe(403);
      expect((await httpJson(tok, "GET", `/api/networks/${NET}/org-goals/root`)).status).toBe(403);
      expect((await httpJson(tok, "PUT", `/api/networks/${NET}/org-goals/root`, { goal: "hijack" })).status).toBe(403);
    }

    // Same-network ntok_ cannot PUT root or department -> 403 user_token_required
    for (const scope of ["root", deptApi]) {
      const r = await httpJson(nodeTok, "PUT", `/api/networks/${NET}/org-goals/${scope}`, { goal: "from node" });
      expect(r.status).toBe(403);
      expect(r.cacheControl).toBe("no-store");
      expect(r.body).toEqual({ ok: false, error: "user_token_required" });
    }

    // Department head cannot edit root -> 403 owner/admin required
    const headRoot = await httpJson(headTok, "PUT", `/api/networks/${NET}/org-goals/root`, { goal: "nope" });
    expect(headRoot.status).toBe(403);
    expect(headRoot.body).toEqual({ ok: false, error: "owner/admin required" });

    // Department head cannot edit sibling department -> 403 department_scope_denied
    const headSibling = await httpJson(headTok, "PUT", `/api/networks/${NET}/org-goals/${deptSales}`, { goal: "nope" });
    expect(headSibling.status).toBe(403);
    expect(headSibling.body).toEqual({ ok: false, error: "department_scope_denied" });

    // Regular member & viewer-leader cannot edit root or departments
    for (const tok of [memberTok, viewerHeadTok]) {
      const rRoot = await httpJson(tok, "PUT", `/api/networks/${NET}/org-goals/root`, { goal: "nope" });
      expect(rRoot.status).toBe(403);
      expect(rRoot.body).toEqual({ ok: false, error: "owner/admin required" });

      const rDept = await httpJson(tok, "PUT", `/api/networks/${NET}/org-goals/${deptViewerLed}`, { goal: "nope" });
      expect(rDept.status).toBe(403);
      expect(rDept.body).toEqual({ ok: false, error: "department_scope_denied" });
    }

    // Unknown department and internal '__root__' storage key -> 404 department_not_found
    for (const badScope of ["dept_does_not_exist", "__root__"]) {
      const g = await httpJson(ownerTok, "GET", `/api/networks/${NET}/org-goals/${badScope}`);
      expect(g.status).toBe(404);
      expect(g.cacheControl).toBe("no-store");
      expect(g.body).toEqual({ ok: false, error: "department_not_found" });

      const p = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${badScope}`, { goal: "x" });
      expect(p.status).toBe(404);
      expect(p.body).toEqual({ ok: false, error: "department_not_found" });
    }

    // Unsupported methods -> 405
    expect((await httpJson(ownerTok, "POST", `/api/networks/${NET}/org-goals`, {})).status).toBe(405);
    expect((await httpJson(ownerTok, "DELETE", `/api/networks/${NET}/org-goals/root`)).status).toBe(405);
  });

  test("Unicode length validation boundaries: goal 200 ok / 201 rejected; doc 20000 ok / 20001 rejected", async () => {
    const goal200 = "🎯".repeat(200);
    const goal201 = "🎯".repeat(201);
    const doc20000 = "中".repeat(20_000);
    const doc20001 = "中".repeat(20_001);

    const badGoal = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${deptSales}`, { goal: goal201 });
    expect(badGoal.status).toBe(400);
    expect(badGoal.body).toEqual({ ok: false, error: "goal_too_long" });

    const badDoc = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${deptSales}`, { doc: doc20001 });
    expect(badDoc.status).toBe(400);
    expect(badDoc.body).toEqual({ ok: false, error: "doc_too_long" });

    const exactOk = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${deptSales}`, {
      goal: goal200,
      doc: doc20000,
    });
    expect(exactOk.status).toBe(200);
    expect([...exactOk.body.goal].length).toBe(200);
    expect([...exactOk.body.doc].length).toBe(20_000);
  });

  test("deleting a department cleans up its network_org_goals row", async () => {
    const { createDepartment, deleteDepartment } = await import("./departments.js");
    const created = createDepartment(NET, ownerId, { name: "临时清理部" });
    expect(created.ok).toBe(true);
    const tempId = (created as any).department.id;

    const putRes = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${tempId}`, {
      goal: "待清理目标",
      doc: "待清理文档",
    });
    expect(putRes.status).toBe(200);
    expect(db.get("SELECT 1 AS x FROM network_org_goals WHERE network_id = ?1 AND scope_id = ?2", NET, tempId)).toBeTruthy();

    const path = `/api/networks/${NET}/org-goals/${tempId}`;
    const history = `${path}/history`;
    for (const body of [{ goal: " 第二版 " }, { doc: "正文🎯" }, { doc: "正文🌱" },
      { goal: "第二版", doc: "正文🌱" }, { goal: null, doc: null }, { doc: "" }]) {
      expect((await httpJson(ownerTok, "PUT", path, body)).status).toBe(200);
    }
    for (const tok of [memberTok, viewerHeadTok, nodeTok]) {
      const page = await httpJson(tok, "GET", history);
      expect(page.status).toBe(200);
      expect(page.cacheControl).toBe("no-store");
      expect(page.body).toMatchObject({ network_id: NET, scope_id: tempId, limit: 20, offset: 0, next_offset: null });
      const rows = page.body.history;
      expect(rows.map((r: any) => [r.action, r.before_goal, r.after_goal, r.before_doc_len, r.after_doc_len])).toEqual([
        ["clear", "第二版", null, 3, 0], ["update", "第二版", "第二版", 3, 3],
        ["update", "第二版", "第二版", 5, 3], ["update", "待清理目标", "第二版", 5, 5],
        ["create", null, "待清理目标", 0, 5],
      ]);
      for (const row of rows) {
        expect(row).toMatchObject({ actor_user_id: ownerId, scope_id: tempId, network_id: NET });
        expect(row.created_at).toBeTruthy();
        expect(row.doc).toBeUndefined();
      }
      expect(JSON.stringify(rows)).not.toContain("正文");
      const first = (await httpJson(tok, "GET", history + "?limit=2")).body;
      expect(first.history).toEqual(rows.slice(0, 2));
      expect(first.next_offset).toBe(2);
      const last = (await httpJson(tok, "GET", history + `?limit=100&offset=${first.next_offset}`)).body;
      expect(last.limit).toBe(50);
      expect(last.history).toEqual(rows.slice(2));
      expect(last.next_offset).toBeNull();
    }
    for (const tok of [null, foreignTok, foreignNodeTok]) {
      const denied = await httpJson(tok, "GET", history);
      expect(denied.status).toBe(tok ? 403 : 401);
      expect(denied.cacheControl).toBe("no-store");
      expect(denied.body.history).toBeUndefined();
    }
    for (const invalid of ["__root__", "missing", "%ZZ"]) {
      expect((await httpJson(ownerTok, "GET", `/api/networks/${NET}/org-goals/${invalid}/history`)).status).toBe(404);
    }
    expect((await httpJson(ownerTok, "PUT", history, { goal: "no" })).status).toBe(405);

    const del = deleteDepartment(NET, tempId);
    expect(del.ok).toBe(true);
    expect(db.get("SELECT 1 AS x FROM network_org_goals WHERE network_id = ?1 AND scope_id = ?2", NET, tempId)).toBeFalsy();
    expect((await httpJson(ownerTok, "GET", history)).status).toBe(404);
    expect(db.all("SELECT id FROM network_org_goals_audit WHERE network_id=?1 AND scope_id=?2", NET, tempId)).toHaveLength(5);

    const { register, deleteNetwork } = await import("./auth.js");
    const isolated = register(`og6896_${stamp}`, PW);
    const net = isolated.network_id!;
    const root = `/api/networks/${net}/org-goals/root`;
    const secret = "ntok_" + "private".repeat(3);
    expect((await httpJson(isolated.token!, "PUT", root, { goal: secret, doc: secret })).status).toBe(200);
    const audit = (await httpJson(isolated.token!, "GET", root + "/history")).body.history;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ scope_id: "root", action: "create", network_id: net });
    expect(JSON.stringify(audit)).not.toContain(secret);
    expect(deleteNetwork(isolated.user!.user_id, net).ok).toBe(true);
    expect(db.get("SELECT id FROM network_org_goals_audit WHERE network_id=?1", net)).toBeFalsy();
    expect(db.get("SELECT id FROM network_org_goals_audit WHERE network_id=?1", NET)).toBeTruthy();
  });

  test("org_whoami exposes org_goals chain (non-null ancestors only) without modifying tools/list schema", async () => {
    // Deep department node (api -> backend[null] -> eng -> root)
    const wApi = await callWhoami(nodeTok);
    expect(wApi.ok).toBe(true);
    expect(wApi.org_goals).toEqual({
      root_goal: "Q4 全网交付组织目标闭环 v2",
      department_goal: "REST 契约 100% 对齐客户端与 Dashboard",
      ancestors: [
        { scope_id: "root", name: NET_NAME, goal: "Q4 全网交付组织目标闭环 v2" },
        { scope_id: deptEng, name: "研发中心", goal: "核心链路稳定性 99.95%" },
      ],
    });

    // Unassigned node still sees root_goal + root ancestor, with department_goal: null
    const wFree = await callWhoami(unassignedNodeTok);
    expect(wFree.ok).toBe(true);
    expect(wFree.org_goals).toEqual({
      root_goal: "Q4 全网交付组织目标闭环 v2",
      department_goal: null,
      ancestors: [
        { scope_id: "root", name: NET_NAME, goal: "Q4 全网交付组织目标闭环 v2" },
      ],
    });

    // Foreign network node never sees this network's goals
    const wForeign = await callWhoami(foreignNodeTok);
    expect(wForeign.ok).toBe(true);
    expect(wForeign.org_goals).toEqual({
      root_goal: null,
      department_goal: null,
      ancestors: [],
    });

    // Verify org_whoami MCP tool input schema stays empty (zero tools/list bloat)
    const listed = await mcpRpc(nodeTok, "tools/list", {});
    const whoamiTool = listed.tools.find((t: any) => t.name === "org_whoami");
    expect(whoamiTool).toBeDefined();
    expect(Object.keys(whoamiTool.inputSchema?.properties ?? {})).toEqual([]);
  });

  test("board reads live goals with no projects, separate project content and unambiguous ancestry", async () => {
    const { replaceTaskGrants } = await import("./task-access.js");
    const { createDepartment } = await import("./departments.js");
    const catalog = "/api/requirements/projects?network_id=" + NET;
    const post = (scope: string, goal: string | null, doc: string | null) =>
      httpJson(ownerTok, "PUT", "/api/networks/" + NET + "/org-goals/" + scope, { goal, doc });
    const projects = async (token: string, args = {}) => {
      const result = await mcpRpc(token, "tools/call", { name: "projects_list", arguments: { network_id: NET, ...args } });
      return JSON.parse(result.content[0].text);
    };
    expect((await post("root", "共同方向", null)).status).toBe(200);
    expect((await post(deptEng, "提高质量", "## 验收清单")).status).toBe(200);
    expect((await post(deptBackend, null, "## 仅有正文")).status).toBe(200);
    expect((await post(deptApi, null, null)).status).toBe(200);
    const created = await httpJson(ownerTok, "POST", catalog, { name: "API小组", goal: "项目独立目标", doc: "项目原文" });
    expect(created.status).toBe(201);
    const id = created.body.project.id;
    const card = await httpJson(ownerTok, "POST", "/api/requirements?network_id=" + NET,
      { name: "核对边界", project_id: id, owner: { kind: "user", id: memberId } });
    expect(card.status).toBe(201);
    const cardPath = "/api/requirements/" + card.body.requirement.id + "?network_id=" + NET;
    const expected = ["root", deptEng, deptBackend];
    for (const token of [memberTok, viewerHeadTok, unassignedNodeTok, nodeTok]) {
      const list = await httpJson(token, "GET", catalog);
      expect(list.status).toBe(200);
      expect(list.cacheControl).toBe("no-store");
      expect(list.body.org_goals.find((g: any) => g.scope_id === deptBackend)).toMatchObject({
        path: ["研发中心", "后端组"], has_doc: true, goal: null,
      });
      expect(list.body.org_goals.every((g: any) => !("doc" in g))).toBe(true);
    }
    const nodeList = await projects(unassignedNodeTok);
    expect(nodeList.projects.find((p: any) => p.id === id).orgGoalScopeIds).toEqual(expected);
    const full = await projects(nodeTok, { id });
    expect(full.org_goals.map((g: any) => g.scope_id)).toEqual(expected);
    expect(full.project.doc).toBe("项目原文");
    const task = JSON.parse((await mcpRpc(nodeTok, "tools/call", { name: "requirements_get",
      arguments: { id: card.body.requirement.id } })).content[0].text).requirement;
    expect(task.project_goal).toBe("项目独立目标");
    expect(task.org_goals.map((g: any) => g.scope_id)).toEqual(expected);
    expect((await projects(nodeTok, { id, goal_scope_id: deptEng })).ok).toBe(false);
    expect((await projects(unassignedNodeTok, { goal_scope_id: deptEng })).org_goal.doc).toBe("## 验收清单");
    expect((await projects(foreignNodeTok, { goal_scope_id: deptEng })).ok).toBe(false);
    expect((await httpJson(foreignTok, "GET", catalog + "&goal_scope_id=" + deptEng)).status).toBe(403);

    expect(replaceTaskGrants({ networkId: NET, userId: memberId, taskAccess: "scoped", projectGrants: [], actorUserId: ownerId }).ok).toBe(true);
    const restricted = await projects(memberTok);
    expect(restricted.projects).toEqual([]);
    expect(restricted.org_goals[0].goal).toBe("共同方向");
    expect((await projects(memberTok, { id })).ok).toBe(false);
    const mine = (await httpJson(memberTok, "GET", cardPath)).body.requirement;
    expect(mine.org_goals.map((g: any) => g.scope_id)).toEqual(["root"]);
    expect(mine.project_goal).toBeUndefined();
    expect((await projects(memberTok, { goal_scope_id: deptBackend })).org_goal.doc).toBe("## 仅有正文");
    expect((await post(deptEng, "第二版", "## 新方向")).status).toBe(200);
    expect((await projects(memberTok, { goal_scope_id: deptEng })).org_goal.doc).toBe("## 新方向");
    expect((await projects(nodeTok, { id })).org_goals[1].goal).toBe("第二版");
    expect((await post(deptBackend, null, null)).status).toBe(200);
    expect((await projects(nodeTok, { id })).org_goals.map((g: any) => g.scope_id)).toEqual(["root", deptEng]);
    // A namesake with no goal is still ambiguous. Neither branch wins.
    expect(createDepartment(NET, ownerId, { name: "API小组", parent_id: deptSales }).ok).toBe(true);
    expect((await projects(nodeTok, { id })).org_goals.map((g: any) => g.scope_id)).toEqual(["root"]);
    expect((await projects(nodeTok, { id })).project.goal).toBe("项目独立目标");
  });

  test("PostgreSQL SQL translation compatibility for every ORG_GOALS_SQL statement", async () => {
    const { sqliteToPostgres } = await import("./db-adapter.js");
    const { ORG_GOALS_SQL } = await import("./org-goals.js");
    for (const [name, sql] of Object.entries(ORG_GOALS_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, `${name} translated non-empty`).toBeGreaterThan(0);
      expect(pg, `${name} no raw ?N placeholders`).not.toMatch(/\?\d+/);
      expect(pg, `${name} no SQLite julianday/json_extract/datetime`).not.toMatch(/\b(julianday|json_extract|datetime)\s*\(/i);
    }
    const pgUpsert = sqliteToPostgres(ORG_GOALS_SQL.upsert);
    expect(sqliteToPostgres(ORG_GOALS_SQL.createAudit)).toContain("BIGSERIAL PRIMARY KEY");
    expect(sqliteToPostgres(ORG_GOALS_SQL.history)).toContain("ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4");
    expect(sqliteToPostgres(ORG_GOALS_SQL.insertAudit)).toContain("$8");
    expect(pgUpsert).toContain("ON CONFLICT(network_id, scope_id) DO UPDATE SET");
    expect(pgUpsert).toContain("$1");
    expect(pgUpsert).toContain("$5");
  });
});
