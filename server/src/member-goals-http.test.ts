// #6768（父卡 #6767）人类成员「近期目标与 OKR」+ org_whoami 主人 OKR 与全网团队 team_goals 全景回归单测：
//   - GET/PUT /api/networks/:id/member-goals(/:user_id)（支持 :user_id="me"、Cache-Control: no-store）
//   - 本人自写（含 member/viewer）、owner/admin 与 RFC-040 部门负责人代管子树成员、越权 403 member_goal_forbidden
//   - 跨网 403、非本网成员 404 member_not_found、ntok_ 只读（GET /me 与 PUT 均 403 user_token_required）
//   - 校验边界：period 32 / goal 200 / okrs 过滤空行后 8 条 / okr.text 200 / progress null 或 0..100 整数
//   - 部分更新保留未传字段、空态删行、移出成员联动清理 network_member_goals
//   - org_whoami 自动透出 owner_goals + 全网所有团队 team_goals 全景（跨部门/未分配节点均可读，跨网严格隔离，tools/list 0 变化）
//   - PostgreSQL SQL 翻译兼容校验

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-member-goals-6768-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
process.env.HOST = "127.0.0.1";

const PW = "MemberGoals6768!x";
const stamp = Date.now();

let db: any;
let hub: any;
let BASE = "";
let NET = "";
let FOREIGN_NET = "";

let ownerTok = "";
let adminTok = "";
let headTok = "";
let engMemberTok = "";
let subMemberTok = "";
let salesMemberTok = "";
let viewerTok = "";
let foreignTok = "";

let ownerId = "";
let headId = "";
let engMemberId = "";
let subMemberId = "";
let salesMemberId = "";
let viewerId = "";
let foreignUserId = "";

let deptEng = "";
let deptBackend = "";
let deptSales = "";
let deptDocOnly = "";
let deptEmpty = "";

let ownedNodeTok = "";
let unassignedNodeTok = "";
let foreignNodeTok = "";
let ownedNodeId = "";
let unassignedNodeId = "";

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
  const { createDepartment, setAgentDepartment, setMemberDepartment } = await import("./departments.js");
  const { bootServer } = await import("./server.js");

  const owner = register(`mg6768_owner_${stamp}`, PW);
  expect(owner.ok).toBe(true);
  ownerTok = owner.token!;
  ownerId = owner.user!.user_id;
  NET = owner.network_id!;

  const mk = (suffix: string, role: "admin" | "member" | "viewer") => {
    const r = register(`mg6768_${suffix}_${stamp}`, PW);
    expect(r.ok).toBe(true);
    expect(addNetworkMember(NET, r.user!.user_id, role, ownerId, { agentAccess: "all" }).ok).toBe(true);
    return { token: r.token!, id: r.user!.user_id };
  };

  adminTok = mk("admin", "admin").token;
  const head = mk("head", "member");
  headTok = head.token;
  headId = head.id;
  const engM = mk("engm", "member");
  engMemberTok = engM.token;
  engMemberId = engM.id;
  const subM = mk("subm", "member");
  subMemberTok = subM.token;
  subMemberId = subM.id;
  const salesM = mk("salesm", "member");
  salesMemberTok = salesM.token;
  salesMemberId = salesM.id;
  const vw = mk("viewer", "viewer");
  viewerTok = vw.token;
  viewerId = vw.id;

  const foreign = register(`mg6768_foreign_${stamp}`, PW);
  expect(foreign.ok).toBe(true);
  foreignTok = foreign.token!;
  foreignUserId = foreign.user!.user_id;
  FOREIGN_NET = foreign.network_id!;

  // Departments: eng (leader=headId) -> backend; sales; docOnly; empty
  deptEng = (createDepartment(NET, ownerId, { name: "A-研发中心", leader_user_id: headId }) as any).department.id;
  deptBackend = (createDepartment(NET, ownerId, { name: "B-后端组", parent_id: deptEng }) as any).department.id;
  deptSales = (createDepartment(NET, ownerId, { name: "C-商务部" }) as any).department.id;
  deptDocOnly = (createDepartment(NET, ownerId, { name: "D-文档纲领组" }) as any).department.id;
  deptEmpty = (createDepartment(NET, ownerId, { name: "E-无目标组" }) as any).department.id;

  expect(setMemberDepartment(NET, engMemberId, deptEng).ok).toBe(true);
  expect(setMemberDepartment(NET, subMemberId, deptBackend).ok).toBe(true);
  expect(setMemberDepartment(NET, salesMemberId, deptSales).ok).toBe(true);

  ownedNodeId = `node_mg6768_owned_${stamp}`;
  unassignedNodeId = `node_mg6768_free_${stamp}`;
  const foreignNodeId = `node_mg6768_foreign_${stamp}`;
  ownedNodeTok = createNetworkTokenForNode(ownerId, NET, `mg-owned-${stamp}`, ownedNodeId).token!;
  unassignedNodeTok = createNetworkTokenForNode(ownerId, NET, `mg-free-${stamp}`, unassignedNodeId).token!;
  foreignNodeTok = createNetworkTokenForNode(foreignUserId, FOREIGN_NET, `mg-for-${stamp}`, foreignNodeId).token!;

  // Bind ownedNodeId's human owner to subMemberId and department to deptBackend
  db.run("UPDATE nodes SET owner_user_id = ?1 WHERE network_id = ?2 AND node_id = ?3", [subMemberId, NET, ownedNodeId]);
  expect(setAgentDepartment(NET, ownedNodeId, deptBackend).ok).toBe(true);

  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6768 REST /api/networks/:id/member-goals & org_whoami owner_goals + team_goals", () => {
  test("initial empty GET list & detail, Cache-Control: no-store, and ntok_ read-only behavior", async () => {
    const selfList = await httpJson(engMemberTok, "GET", `/api/networks/${NET}/member-goals`);
    expect(selfList.status).toBe(200);
    expect(selfList.cacheControl).toBe("no-store");
    expect(selfList.body.ok).toBe(true);
    expect(selfList.body.network_id).toBe(NET);
    expect(selfList.body.self_user_id).toBe(engMemberId);
    expect(selfList.body.self_can_edit).toBe(true);
    expect(selfList.body.items[engMemberId]).toEqual({
      user_id: engMemberId,
      period: null,
      goal: null,
      okrs: [],
      updated_at: null,
      viewer_can: { edit: true },
    });

    const selfMe = await httpJson(engMemberTok, "GET", `/api/networks/${NET}/member-goals/me`);
    expect(selfMe.status).toBe(200);
    expect(selfMe.cacheControl).toBe("no-store");
    expect(selfMe.body).toEqual({
      ok: true,
      network_id: NET,
      user_id: engMemberId,
      period: null,
      goal: null,
      okrs: [],
      updated_at: null,
      viewer_can: { edit: true },
    });

    // Node token can read list & specific member, gets self_user_id=null / self_can_edit=false, and 403 on /me
    const nodeList = await httpJson(ownedNodeTok, "GET", `/api/networks/${NET}/member-goals`);
    expect(nodeList.status).toBe(200);
    expect(nodeList.cacheControl).toBe("no-store");
    expect(nodeList.body.self_user_id).toBeNull();
    expect(nodeList.body.self_can_edit).toBe(false);
    expect(nodeList.body.items).toEqual({});

    const nodeMember = await httpJson(ownedNodeTok, "GET", `/api/networks/${NET}/member-goals/${engMemberId}`);
    expect(nodeMember.status).toBe(200);
    expect(nodeMember.body.viewer_can).toEqual({ edit: false });

    const nodeMe = await httpJson(ownedNodeTok, "GET", `/api/networks/${NET}/member-goals/me`);
    expect(nodeMe.status).toBe(403);
    expect(nodeMe.cacheControl).toBe("no-store");
    expect(nodeMe.body).toEqual({ ok: false, error: "user_token_required" });
  });

  test("self-edit (member & viewer), department-head subtree management, partial updates, auto KR ids, and empty-row cleanup", async () => {
    // 1) Member writes own goals via /me (filters blank OKR rows, auto-assigns kr_1 / kr_2)
    const putSelf = await httpJson(engMemberTok, "PUT", `/api/networks/${NET}/member-goals/me`, {
      period: " 2026-Q4 ",
      goal: "  完成全链路稳定性压测  ",
      okrs: [
        { text: "  核心接口 P99 < 80ms  ", progress: 65 },
        { text: "   " }, // blank filtered
        { id: "custom_kr", text: "零线上 P0 事故", progress: null },
        { text: "补齐双库自动化回归" },
      ],
    });
    expect(putSelf.status).toBe(200);
    expect(putSelf.cacheControl).toBe("no-store");
    expect(putSelf.body.ok).toBe(true);
    expect(putSelf.body.user_id).toBe(engMemberId);
    expect(putSelf.body.period).toBe("2026-Q4");
    expect(putSelf.body.goal).toBe("完成全链路稳定性压测");
    expect(putSelf.body.okrs).toEqual([
      { id: "kr_1", text: "核心接口 P99 < 80ms", progress: 65 },
      { id: "custom_kr", text: "零线上 P0 事故", progress: null },
      { id: "kr_3", text: "补齐双库自动化回归", progress: null },
    ]);
    expect(typeof putSelf.body.updated_at).toBe("string");
    expect(putSelf.body.viewer_can).toEqual({ edit: true });

    // Partial update preserves omitted period & okrs
    const patchGoalOnly = await httpJson(engMemberTok, "PUT", `/api/networks/${NET}/member-goals/me`, {
      goal: "完成全链路稳定性压测 v2",
    });
    expect(patchGoalOnly.status).toBe(200);
    expect(patchGoalOnly.body.period).toBe("2026-Q4");
    expect(patchGoalOnly.body.goal).toBe("完成全链路稳定性压测 v2");
    expect(patchGoalOnly.body.okrs).toHaveLength(3);

    // 2) Viewer can also edit their OWN goal
    const putViewerSelf = await httpJson(viewerTok, "PUT", `/api/networks/${NET}/member-goals/me`, {
      period: "2026-Q4",
      goal: "观察并汇总关键指标",
      okrs: [{ text: "每周输出复盘报告", progress: 100 }],
    });
    expect(putViewerSelf.status).toBe(200);
    expect(putViewerSelf.body.goal).toBe("观察并汇总关键指标");

    // 3) Department head (leader of eng) can edit subMember (in child deptBackend) and engMember (in deptEng)
    const headEditSub = await httpJson(headTok, "PUT", `/api/networks/${NET}/member-goals/${subMemberId}`, {
      period: "2026-Q4",
      goal: "交付 Hub OKR 三端闭环",
      okrs: [
        { text: "PR1 Hub 落库与鉴权", progress: 100 },
        { text: "组织目标全景透出", progress: 80 },
      ],
    });
    expect(headEditSub.status).toBe(200);
    expect(headEditSub.body.user_id).toBe(subMemberId);
    expect(headEditSub.body.goal).toBe("交付 Hub OKR 三端闭环");
    expect(headEditSub.body.viewer_can).toEqual({ edit: true });

    // 4) Owner/admin can edit salesMember; check list items viewer_can accuracy for head vs member
    const adminEditSales = await httpJson(adminTok, "PUT", `/api/networks/${NET}/member-goals/${salesMemberId}`, {
      goal: "拓展 10 家标杆客户",
    });
    expect(adminEditSales.status).toBe(200);

    const headList = await httpJson(headTok, "GET", `/api/networks/${NET}/member-goals`);
    expect(headList.status).toBe(200);
    expect(headList.body.items[headId].viewer_can.edit).toBe(true);
    expect(headList.body.items[engMemberId].viewer_can.edit).toBe(true);
    expect(headList.body.items[subMemberId].viewer_can.edit).toBe(true);
    expect(headList.body.items[salesMemberId].viewer_can.edit).toBe(false);
    expect(headList.body.items[viewerId].viewer_can.edit).toBe(false);

    // 5) Clearing goal & okrs deletes DB row and returns empty state
    const clearViewer = await httpJson(viewerTok, "PUT", `/api/networks/${NET}/member-goals/me`, {
      goal: "   ",
      okrs: [],
    });
    expect(clearViewer.status).toBe(200);
    expect(clearViewer.body).toEqual({
      ok: true,
      network_id: NET,
      user_id: viewerId,
      period: null,
      goal: null,
      okrs: [],
      updated_at: null,
      viewer_can: { edit: true },
    });
    expect(db.get("SELECT 1 AS x FROM network_member_goals WHERE network_id = ?1 AND user_id = ?2", NET, viewerId)).toBeFalsy();
  });

  test("strict auth boundaries: forbidden cross-member edits, head outside subtree, ntok_ PUT, cross-network, 404 non-member", async () => {
    // Missing auth -> 401
    expect((await httpJson(null, "GET", `/api/networks/${NET}/member-goals`)).status).toBe(401);

    // Cross-network human & node -> 403
    for (const tok of [foreignTok, foreignNodeTok]) {
      expect((await httpJson(tok, "GET", `/api/networks/${NET}/member-goals`)).status).toBe(403);
      expect((await httpJson(tok, "GET", `/api/networks/${NET}/member-goals/${engMemberId}`)).status).toBe(403);
      expect((await httpJson(tok, "PUT", `/api/networks/${NET}/member-goals/${engMemberId}`, { goal: "hijack" })).status).toBe(403);
    }

    // Same-network ntok_ cannot PUT -> 403 user_token_required
    for (const target of ["me", engMemberId]) {
      const r = await httpJson(ownedNodeTok, "PUT", `/api/networks/${NET}/member-goals/${target}`, { goal: "node write" });
      expect(r.status).toBe(403);
      expect(r.cacheControl).toBe("no-store");
      expect(r.body).toEqual({ ok: false, error: "user_token_required" });
    }

    // Department head cannot edit member in sibling department (sales) or unassigned member (viewer)
    for (const target of [salesMemberId, viewerId]) {
      const r = await httpJson(headTok, "PUT", `/api/networks/${NET}/member-goals/${target}`, { goal: "out of scope" });
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ ok: false, error: "member_goal_forbidden" });
    }

    // Regular member & viewer cannot edit another member
    for (const tok of [engMemberTok, viewerTok]) {
      const r = await httpJson(tok, "PUT", `/api/networks/${NET}/member-goals/${subMemberId}`, { goal: "nope" });
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ ok: false, error: "member_goal_forbidden" });
    }

    // Foreign user_id (not a member of NET) -> 404 member_not_found
    expect((await httpJson(ownerTok, "GET", `/api/networks/${NET}/member-goals/${foreignUserId}`)).status).toBe(404);
    const putForeignMember = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/member-goals/${foreignUserId}`, { goal: "x" });
    expect(putForeignMember.status).toBe(404);
    expect(putForeignMember.body).toEqual({ ok: false, error: "member_not_found" });

    // Unsupported methods -> 405
    expect((await httpJson(ownerTok, "POST", `/api/networks/${NET}/member-goals`, {})).status).toBe(405);
    expect((await httpJson(ownerTok, "DELETE", `/api/networks/${NET}/member-goals/me`)).status).toBe(405);
  });

  test("Unicode length, 8-OKR cap, and progress integer bounds validation", async () => {
    const p32 = "期".repeat(32);
    const p33 = "期".repeat(33);
    const g200 = "🎯".repeat(200);
    const g201 = "🎯".repeat(201);

    expect((await httpJson(ownerTok, "PUT", `/api/networks/${NET}/member-goals/me`, { period: p33, goal: "ok" })).body)
      .toEqual({ ok: false, error: "period_too_long" });
    expect((await httpJson(ownerTok, "PUT", `/api/networks/${NET}/member-goals/me`, { goal: g201 })).body)
      .toEqual({ ok: false, error: "goal_too_long" });

    // 9 non-blank OKRs -> 400 too_many_okrs
    const nineOkrs = Array.from({ length: 9 }, (_, i) => ({ text: `KR ${i + 1}` }));
    expect((await httpJson(ownerTok, "PUT", `/api/networks/${NET}/member-goals/me`, { okrs: nineOkrs })).body)
      .toEqual({ ok: false, error: "too_many_okrs" });

    // OKR text > 200 code points -> 400 okr_text_too_long
    expect((await httpJson(ownerTok, "PUT", `/api/networks/${NET}/member-goals/me`, { okrs: [{ text: g201 }] })).body)
      .toEqual({ ok: false, error: "okr_text_too_long" });

    // Invalid progress values -> 400 invalid_okr_progress
    for (const badProgress of [-1, 101, 50.5, "50", true]) {
      const r = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/member-goals/me`, {
        okrs: [{ text: "KR", progress: badProgress }],
      });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ ok: false, error: "invalid_okr_progress" });
    }

    // Exact bounds succeed: 32-char period, 200-char goal, 8 non-blank OKRs (+ 2 blank filtered out), 0/100/null progress
    const eightPlusBlanks = [
      { text: "   " },
      ...Array.from({ length: 8 }, (_, i) => ({
        text: i === 0 ? g200 : `KR ${i + 1}`,
        progress: i === 0 ? 0 : i === 7 ? 100 : null,
      })),
      { text: "" },
    ];
    const okBound = await httpJson(ownerTok, "PUT", `/api/networks/${NET}/member-goals/me`, {
      period: p32,
      goal: g200,
      okrs: eightPlusBlanks,
    });
    expect(okBound.status).toBe(200);
    expect([...okBound.body.period].length).toBe(32);
    expect([...okBound.body.goal].length).toBe(200);
    expect(okBound.body.okrs).toHaveLength(8);
    expect(okBound.body.okrs[0].progress).toBe(0);
    expect(okBound.body.okrs[7].progress).toBe(100);
  });

  test("removing a network member cleans up their network_member_goals row", async () => {
    const { addNetworkMember, register, removeNetworkMember } = await import("./auth.js");
    const tmp = register(`mg6768_tmp_${stamp}`, PW);
    expect(tmp.ok).toBe(true);
    const tmpUid = tmp.user!.user_id;
    expect(addNetworkMember(NET, tmpUid, "member", ownerId).ok).toBe(true);

    const put = await httpJson(tmp.token!, "PUT", `/api/networks/${NET}/member-goals/me`, {
      period: "2026-Q4",
      goal: "离网即清理",
      okrs: [{ text: "临时 KR", progress: 10 }],
    });
    expect(put.status).toBe(200);
    expect(db.get("SELECT 1 AS x FROM network_member_goals WHERE network_id = ?1 AND user_id = ?2", NET, tmpUid)).toBeTruthy();

    const removed = removeNetworkMember(NET, tmpUid);
    expect(removed.ok).toBe(true);
    expect(db.get("SELECT 1 AS x FROM network_member_goals WHERE network_id = ?1 AND user_id = ?2", NET, tmpUid)).toBeFalsy();
  });

  test("org_whoami exposes owner_goals + full-network team_goals panorama (all nodes read all teams, cross-network isolated, tools/list unchanged)", async () => {
    // Seed org goals across multiple departments (including a doc-only dept, leaving deptEmpty unset)
    expect((await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/root`, {
      goal: "2026-Q4 全网总目标",
    })).status).toBe(200);
    expect((await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${deptEng}`, {
      goal: "研发中心：零事故",
      doc: "# 研发纲领",
    })).status).toBe(200);
    expect((await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${deptSales}`, {
      goal: "商务部：ARR 翻倍",
    })).status).toBe(200);
    expect((await httpJson(ownerTok, "PUT", `/api/networks/${NET}/org-goals/${deptDocOnly}`, {
      doc: "# 只有文档没有一句话目标",
    })).status).toBe(200);

    // 1) Node owned by subMemberId sees owner_goals AND full-network team_goals (3 teams, sorted by name, excluding deptEmpty)
    const wOwned = await callWhoami(ownedNodeTok);
    expect(wOwned.ok).toBe(true);
    expect(wOwned.owner_goals).toEqual({
      user_id: subMemberId,
      period: "2026-Q4",
      goal: "交付 Hub OKR 三端闭环",
      okrs: [
        { id: "kr_1", text: "PR1 Hub 落库与鉴权", progress: 100 },
        { id: "kr_2", text: "组织目标全景透出", progress: 80 },
      ],
    });
    expect(wOwned.team_goals.map((t: any) => ({
      scope_id: t.scope_id,
      name: t.name,
      parent_id: t.parent_id,
      goal: t.goal,
      has_doc: t.has_doc,
      has_updated_at: typeof t.updated_at === "string" && t.updated_at.length > 0,
    }))).toEqual([
      { scope_id: deptEng, name: "A-研发中心", parent_id: null, goal: "研发中心：零事故", has_doc: true, has_updated_at: true },
      { scope_id: deptSales, name: "C-商务部", parent_id: null, goal: "商务部：ARR 翻倍", has_doc: false, has_updated_at: true },
      { scope_id: deptDocOnly, name: "D-文档纲领组", parent_id: null, goal: null, has_doc: true, has_updated_at: true },
    ]);

    // 2) Unassigned node (no department, no owner_user_id set) STILL reads every team's OKR goals across the network!
    db.run("UPDATE nodes SET owner_user_id = NULL WHERE network_id = ?1 AND node_id = ?2", [NET, unassignedNodeId]);
    const wFree = await callWhoami(unassignedNodeTok);
    expect(wFree.ok).toBe(true);
    expect(wFree.owner_goals).toBeNull();
    expect(wFree.team_goals.map((t: any) => t.scope_id)).toEqual([deptEng, deptSales, deptDocOnly]);

    // 3) Foreign network node sees ZERO leakage from NET
    const wForeign = await callWhoami(foreignNodeTok);
    expect(wForeign.ok).toBe(true);
    expect(wForeign.owner_goals).toBeNull();
    expect(wForeign.team_goals).toEqual([]);

    // 4) MCP tools/list for org_whoami keeps empty input schema (0-byte change)
    const listed = await mcpRpc(ownedNodeTok, "tools/list", {});
    const whoamiTool = listed.tools.find((t: any) => t.name === "org_whoami");
    expect(whoamiTool).toBeDefined();
    expect(Object.keys(whoamiTool.inputSchema?.properties ?? {})).toEqual([]);
  });

  test("PostgreSQL SQL translation compatibility for MEMBER_GOALS_SQL and ORG_GOALS_SQL.selectTeamGoalsOverview", async () => {
    const { sqliteToPostgres } = await import("./db-adapter.js");
    const { MEMBER_GOALS_SQL } = await import("./member-goals.js");
    const { ORG_GOALS_SQL } = await import("./org-goals.js");

    for (const [name, sql] of [
      ...Object.entries(MEMBER_GOALS_SQL),
      ["selectTeamGoalsOverview", ORG_GOALS_SQL.selectTeamGoalsOverview],
    ]) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, `${name} translated non-empty`).toBeGreaterThan(0);
      expect(pg, `${name} no raw ?N placeholders`).not.toMatch(/\?\d+/);
      expect(pg, `${name} no SQLite-only dialect functions`).not.toMatch(/\b(julianday|json_extract|datetime)\s*\(/i);
    }
    const pgUpsert = sqliteToPostgres(MEMBER_GOALS_SQL.upsert);
    expect(pgUpsert).toContain("ON CONFLICT(network_id, user_id) DO UPDATE SET");
    expect(pgUpsert).toContain("$1");
    expect(pgUpsert).toContain("$6");
  });
});
