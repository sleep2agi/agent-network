// #5975 — 节点独立授权创建、启停与删除节点（node_lifecycle / node_delete）全链路测试。
//
// 经真实 HTTP 入口（bootServer + REST + /mcp）覆盖：
//   1. 两档独立开关（node_lifecycle 创建与启停 / node_delete 删除默认关）+ 仅接受 edit + 范围（network/department/node）；
//   2. 只加不减兼容（人类与未启用 #5975 授权的既有管理员节点路径不变）；
//   3. 红线 ① 绝不提权（节点不能改 node_grants；禁止 env_refs / copy_secrets / host_supervisor；
//      子节点令牌 role='node_child' + delegated_from_node_id 绝不借用 owner/admin 角色；restricted 建 restricted；readonly 禁建）；
//   4. 红线 ② 严格删除禁区（禁删自己 / daemon / 人类或 admin 节点 / 上级祖先 / 授权链上级 / 范围外 / 禁绕过 REST DELETE）；
//      合法删除走安全删除管线（confirm_alias + node_stop_requests + ack_stop_request）；
//   5. 红线 ③ 每小时创建上限（ANET_NODE_CREATE_HOURLY_LIMIT，含滚动 60 分钟窗口与中文下一步指引）；
//   6. 红线 ④ 全量审计落库 + 人类只读查询接口（GET /api/nodes/:id/lifecycle-audit 与 GET /api/node-lifecycle-audit）；
//   7. 红线 ⑤ 撤销授权当场生效，已建出的子节点继续运行不受影响；
//   8. 防孤儿（GET /api/nodes 血缘投影 + 授权人可见可管 + 创建者经 MCP/REST 被删时孤儿子节点自动归属 owner/admin 且心跳不断）；
//   9. 性能守卫（SQLite EXPLAIN QUERY PLAN 验证所有新查询均走索引，零全表扫描）。
//
// 跑法：COMMHUB_DB=/tmp/x.db bun test server/src/node-lifecycle-grants.test.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { nodeCreateHourlyLimit } from "./node-lifecycle-grants.js";

const activeDbPath = process.env.COMMHUB_DB ?? (process.env.COMMHUB_TEST_PG_URL ? "postgres" : undefined);
if (!activeDbPath) throw new Error("node-lifecycle-grants test requires COMMHUB_DB (or COMMHUB_TEST_PG_URL) before module import");

const stamp = Date.now();
const PW = "LifecycleGrants123!";
let server: any;
let base = "";
let net = "";

const user: Record<string, { id: string; name: string; token: string }> = {};
const node: Record<string, { id: string; alias: string; token: string }> = {};
const deptA = `dept_lg_a_${stamp}`;
const deptASub = `dept_lg_asub_${stamp}`;
const deptB = `dept_lg_b_${stamp}`;
let daemonId = "";
let daemonAlias = "";
let daemonToken = "";

async function call(token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json };
}

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await r.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "));
  const msg = JSON.parse(data ? data.slice(6) : text);
  const inner = msg.result?.content?.[0]?.text;
  try { return JSON.parse(inner); } catch { return { raw: inner ?? msg }; }
}

const putGrants = (token: string, nodeId: string, grants: unknown) =>
  call(token, "PUT", `/api/nodes/${nodeId}/grants`, { grants });

/** 模拟 daemon 拉取 create_node 请求 + 子节点首次 report_status 注册，返回子节点 id / alias / token。 */
async function materializeChildFromCreate(requestId: string): Promise<{ nodeId: string; alias: string; token: string }> {
  const pulled = await mcp(daemonToken, "get_create_request", { request_id: requestId });
  expect(pulled.ok).toBe(true);
  const childToken: string = pulled.child_token;
  const childAlias: string = pulled.node_spec?.name ?? pulled.child_name;
  const childNodeId = `node_${requestId.slice(3)}`;
  expect(typeof childToken).toBe("string");
  expect(typeof childAlias).toBe("string");
  const ack = await mcp(daemonToken, "ack_create_request", {
    request_id: requestId,
    status: "started",
    child_pid: 42424,
  });
  expect(ack.ok).toBe(true);
  const reg = await mcp(childToken, "report_status", {
    resume_id: `r_${childNodeId}`,
    alias: childAlias,
    status: "idle",
    node_id: childNodeId,
    node_name: childAlias,
    agent: pulled.node_spec?.runtime || "opencode-cli",
    model: pulled.node_spec?.model || "gpt-5",
    hostname: "host-test",
  });
  expect(reg.ok).toBe(true);
  const doneRow = db.get<{ status: string; child_node_id: string | null }>(
    "SELECT status, child_node_id FROM node_create_requests WHERE request_id = ?1",
    requestId,
  );
  expect(doneRow?.status).toBe("succeeded");
  expect(doneRow?.child_node_id).toBe(childNodeId);
  return { nodeId: childNodeId, alias: childAlias, token: childToken };
}

beforeAll(async () => {
  const boss = register(`lg_boss_${stamp}`, PW);
  net = boss.network_id!;
  user.boss = { id: boss.user!.user_id, name: `lg_boss_${stamp}`, token: boss.token! };

  for (const k of ["lead", "own", "other"] as const) {
    const name = `lg_${k}_${stamp}`;
    const u = register(name, PW);
    user[k] = { id: u.user!.user_id, name, token: u.token! };
    expect(addNetworkMember(net, user[k].id, "member", user.boss.id, { agentAccess: "all" }).ok).toBe(true);
  }

  // 部门树：deptA → deptASub（lead 是 deptA 负责人），deptB（独立部门）
  db.run(
    "INSERT INTO network_departments (network_id, department_id, name, parent_id, sort, created_by, leader_user_id) VALUES (?1, ?2, '研发部', NULL, 0, ?3, ?4)",
    [net, deptA, user.boss.id, user.lead.id],
  );
  db.run(
    "INSERT INTO network_departments (network_id, department_id, name, parent_id, sort, created_by) VALUES (?1, ?2, '研发子组', ?3, 0, ?4)",
    [net, deptASub, deptA, user.boss.id],
  );
  db.run(
    "INSERT INTO network_departments (network_id, department_id, name, parent_id, sort, created_by) VALUES (?1, ?2, '运营部', NULL, 1, ?3)",
    [net, deptB, user.boss.id],
  );

  // Daemon（host_supervisor）
  daemonId = `node_lg_daemon_${stamp}`;
  daemonAlias = `lg-daemon-${stamp}`;
  const dt = createNetworkTokenForNode(user.boss.id, net, daemonAlias, daemonId);
  expect(dt.ok).toBe(true);
  daemonToken = dt.token!;
  db.run(
    `UPDATE nodes SET config_snapshot = ?1, runtimes_supported = ?2, lifecycle_state = 'active' WHERE node_id = ?3`,
    [
      JSON.stringify({
        role: "host_supervisor",
        daemon_capabilities: {
          can_create_nodes: true,
          runtimes_supported: ["opencode-cli", "codex"],
          allowed_secret_keys: ["API_KEY"],
          max_concurrent_children: 100,
        },
      }),
      JSON.stringify(["opencode-cli", "codex"]),
      daemonId,
    ],
  );
  db.run(
    "INSERT INTO sessions (resume_id, alias, status, node_id, network_id) VALUES (?1, ?2, 'idle', ?3, ?4)",
    [`r_${daemonId}`, daemonAlias, daemonId, net],
  );

  // 各类普通节点：
  //   mgr       — member(own) 名下，用于测 #5975 授权主路径
  //   mgrAdmin  — owner(boss) 名下，用于测授予 #5975 后建出的子节点绝不继承 owner 角色
  //   legacyAdm — owner(boss) 名下、从不授 #5975，用于测只加不减兼容
  //   humanA    — boss 名下、deptA，人类/admin 节点（禁删红线靶子）
  //   peerA     — own 名下、deptA，用于 clone 源节点 / 授权链上级测试
  for (const [key, ownerKey, dept] of [
    ["mgr", "own", deptA],
    ["mgrAdmin", "boss", deptA],
    ["legacyAdm", "boss", deptA],
    ["humanA", "boss", deptA],
    ["peerA", "own", deptA],
  ] as const) {
    const id = `node_lg_${key}_${stamp}`;
    const alias = `lg-${key}-${stamp}`;
    const t = createNetworkTokenForNode(user[ownerKey].id, net, alias, id);
    expect(t.ok).toBe(true);
    node[key] = { id, alias, token: t.token! };
    db.run("UPDATE nodes SET department_id = ?1, runtime = 'opencode-cli', lifecycle_state = 'active' WHERE node_id = ?2", [dept, id]);
    db.run("INSERT INTO sessions (resume_id, alias, status, node_id, network_id) VALUES (?1, ?2, 'idle', ?3, ?4)", [`r_${id}`, alias, id, net]);
  }
  // 给 humanA 和 peerA 补 succeeded create_request（模拟由 daemon 创建的人类节点，以便测 delete_node / clone_node）
  for (const k of ["humanA", "peerA"] as const) {
    db.run(
      `INSERT INTO node_create_requests
         (request_id, daemon_node_id, child_name, network_id, runtime, model, flags_json, env_keys, status, child_node_id, created_at, created_by_token, department_id)
       VALUES (?1, ?2, ?3, ?4, 'opencode-cli', 'gpt-5', '{}', '[]', 'succeeded', ?5, ?6, 'tok_seed', ?7)`,
      [`cr_lg_${k}_${stamp}`, daemonId, node[k].alias, net, node[k].id, Date.now() - 10_000, deptA],
    );
  }

  const mod: any = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 60_000);

beforeEach(async () => {
  delete process.env.ANET_NODE_CREATE_HOURLY_LIMIT;
  // 清空 mgr / mgrAdmin 授权并恢复 normal 模式
  await putGrants(user.boss.token, node.mgr.id, []);
  await putGrants(user.boss.token, node.mgrAdmin.id, []);
  db.run("UPDATE nodes SET permission_mode = 'normal' WHERE node_id IN (?1, ?2)", [node.mgr.id, node.mgrAdmin.id]);
});

afterAll(() => {
  delete process.env.ANET_NODE_CREATE_HOURLY_LIMIT;
  server?.stop?.(true);
});

describe("1. 两档独立授权配置 + /health 能力广告", () => {
  test("/health 报 node_lifecycle_grants；GET /grants 暴露两档能力且仅接受 edit", async () => {
    const h = await (await fetch(`${base}/health`)).json() as any;
    expect(h.capabilities).toContain("node_lifecycle_grants");

    const g = await call(user.boss.token, "GET", `/api/nodes/${node.mgr.id}/grants`);
    expect(g.status).toBe(200);
    expect(g.body.capabilities).toContain("node_lifecycle");
    expect(g.body.capabilities).toContain("node_delete");

    // 均拒绝 level='read'
    expect((await putGrants(user.boss.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "network", level: "read" }])).status).toBe(400);
    expect((await putGrants(user.boss.token, node.mgr.id, [{ capability: "node_delete", scope_kind: "network", level: "read" }])).status).toBe(400);

    // 均接受 level='edit'，且两档互相独立
    const ok = await putGrants(user.boss.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "department", scope_id: deptA, level: "edit" }]);
    expect(ok.status).toBe(200);
    expect(ok.body.grants).toHaveLength(1);
    expect(ok.body.grants[0].capability).toBe("node_lifecycle");
  });

  test("部门负责人只能授本部门子树；节点令牌绝不能改 node_grants（红线 ①）", async () => {
    expect((await putGrants(user.lead.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "department", scope_id: deptASub, level: "edit" }])).status).toBe(200);
    expect((await putGrants(user.lead.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "department", scope_id: deptB, level: "edit" }])).status).toBe(403);
    expect((await putGrants(user.lead.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "network", level: "edit" }])).status).toBe(403);

    // 普通成员（节点主人）不能给自己的节点授权
    expect((await putGrants(user.own.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "department", scope_id: deptA, level: "edit" }])).status).toBe(403);

    // 节点令牌试图改 node_grants ⇒ 403 user_token_required
    const byNode = await putGrants(node.mgrAdmin.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "network", level: "edit" }]);
    expect(byNode.status).toBe(403);
    expect(byNode.body.error).toBe("user_token_required");
  });
});

describe("2. node_lifecycle 代理创建、克隆与启停 + 范围校验", () => {
  test("无授权节点调 create_node ⇒ node_lifecycle_not_granted + 中文提示 + 拒绝审计", async () => {
    const r = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `no-grant-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("node_lifecycle_not_granted");
    expect(String(r.message)).toContain("节点详情 → 权限");
    const deniedAudit = db.get<{ cnt: number | string }>(
      "SELECT COUNT(*) AS cnt FROM audit_log WHERE network_id = ?1 AND action = 'node_delegated_lifecycle_denied'",
      net,
    );
    expect(Number(deniedAudit?.cnt ?? 0)).toBeGreaterThanOrEqual(1);
  });

  test("node 范围授权不能新建；department 范围必须传子树内 department_id，成功建出子节点并落血缘", async () => {
    // 仅 node 范围 ⇒ 不能 create_node
    await putGrants(user.boss.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "node", scope_id: node.peerA.id, level: "edit" }]);
    const byNodeScope = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `node-scope-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    expect(byNodeScope.ok).toBe(false);
    expect(byNodeScope.error).toBe("node_lifecycle_scope_denied");

    // 部门负责人 lead 授予 deptA（覆盖子部门 deptASub）
    expect((await putGrants(user.lead.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "department", scope_id: deptA, level: "edit" }])).status).toBe(200);

    // 不传 department_id ⇒ node_lifecycle_department_required
    const missingDept = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `missing-dept-${stamp}`, runtime: "opencode-cli" },
    });
    expect(missingDept.ok).toBe(false);
    expect(missingDept.error).toBe("node_lifecycle_department_required");
    expect(String(missingDept.message)).toContain("department_id");

    // 传范围外部门 deptB ⇒ node_lifecycle_scope_denied
    const wrongDept = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `wrong-dept-${stamp}`, runtime: "opencode-cli" },
      department_id: deptB,
    });
    expect(wrongDept.ok).toBe(false);
    expect(wrongDept.error).toBe("node_lifecycle_scope_denied");

    // 传子部门 deptASub ⇒ 放行并完成注册
    const created = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `sub-child-${stamp}`, runtime: "opencode-cli" },
      department_id: deptASub,
    });
    expect(created.ok).toBe(true);
    const child = await materializeChildFromCreate(created.request_id);

    // 验库：owner_user_id = NULL、血缘三列完整、api_tokens 标 role='node_child' + delegated_from_node_id、0 条 node_grants
    const row = db.get<any>(
      "SELECT owner_user_id, department_id, created_by_node_id, created_by_node_alias, created_by_grant_by, permission_mode FROM nodes WHERE node_id = ?1",
      child.nodeId,
    );
    expect(row.owner_user_id).toBeNull();
    expect(row.department_id).toBe(deptASub);
    expect(row.created_by_node_id).toBe(node.mgr.id);
    expect(row.created_by_node_alias).toBe(node.mgr.alias);
    expect(row.created_by_grant_by).toBe(user.lead.id);
    expect(row.permission_mode).toBe("normal");

    const tokRow = db.get<{ role: string; delegated_from_node_id: string | null }>(
      "SELECT role, delegated_from_node_id FROM api_tokens WHERE request_id = ?1",
      created.request_id,
    );
    expect(tokRow?.role).toBe("node_child");
    expect(tokRow?.delegated_from_node_id).toBe(node.mgr.id);

    const grantsCnt = db.get<{ cnt: number | string }>("SELECT COUNT(*) AS cnt FROM node_grants WHERE node_id = ?1", child.nodeId);
    expect(Number(grantsCnt?.cnt ?? 0)).toBe(0);

    // stop_node / start_node / restart_node 全链路 + 禁止 stop 自己
    const stopSelf = await mcp(node.mgr.token, "stop_node", { node_id: node.mgr.id });
    expect(stopSelf.ok).toBe(false);
    expect(stopSelf.error).toBe("cannot_stop_self");

    const stopped = await mcp(node.mgr.token, "stop_node", { node_id: child.nodeId });
    expect(stopped.ok).toBe(true);
    const ackStop = await mcp(daemonToken, "ack_stop_request", { request_id: stopped.request_id, status: "stopped" });
    expect(ackStop.ok).toBe(true);

    const started = await mcp(node.mgr.token, "start_node", { node_id: child.nodeId });
    expect(started.ok).toBe(true);
    db.run("UPDATE nodes SET lifecycle_state = 'active' WHERE node_id = ?1", [child.nodeId]);

    const restarted = await mcp(node.mgr.token, "restart_node", { node_id: child.nodeId });
    expect(restarted.ok).toBe(true);

    // clone_node 范围内成功且强制 copy_secrets = false
    const cloned = await mcp(node.mgr.token, "clone_node", { source_node_id: child.nodeId, name: `cloned-child-${stamp}` });
    expect(cloned.ok).toBe(true);
    const cloneReq = db.get<{ clone_json: string; created_by_node_id: string }>(
      "SELECT clone_json, created_by_node_id FROM node_create_requests WHERE request_id = ?1",
      cloned.request_id,
    );
    expect(JSON.parse(cloneReq!.clone_json).copy_secrets).toBe(false);
    expect(cloneReq!.created_by_node_id).toBe(node.mgr.id);
  });
});

describe("3. 只加不减兼容（人类与既有未授 #5975 管理员节点零回归）", () => {
  test("普通人类 member 建节点仍报 insufficient_role_for_create_node；既有未授权 admin 节点照旧建", async () => {
    const humanMember = await mcp(user.own.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `human-mem-${stamp}`, runtime: "opencode-cli" },
      network_id: net,
    });
    expect(humanMember.ok).toBe(false);
    expect(humanMember.error).toBe("insufficient_role_for_create_node");

    const legacyAdmin = await mcp(node.legacyAdm.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `legacy-adm-${stamp}`, runtime: "opencode-cli" },
    });
    expect(legacyAdmin.ok).toBe(true);
    const req = db.get<{ created_by_node_id: string | null }>(
      "SELECT created_by_node_id FROM node_create_requests WHERE request_id = ?1",
      legacyAdmin.request_id,
    );
    expect(req?.created_by_node_id).toBeNull();
  });
});

describe("4. 红线 ① 绝不提权（密钥/host_supervisor/owner 角色隔离/permission_mode 上限）", () => {
  test("禁止 env_refs / clone(copy_secrets=true) / runtime=host_supervisor；readonly 节点即使有授权也拒", async () => {
    await putGrants(user.boss.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "network", level: "edit" }]);

    const envAttempt = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `esc-env-${stamp}`, runtime: "opencode-cli", env_refs: ["API_KEY"] },
    });
    expect(envAttempt.ok).toBe(false);
    expect(envAttempt.error).toBe("node_privilege_escalation_denied");
    expect(envAttempt.reason).toBe("env_refs_forbidden_for_node");

    const copySecAttempt = await mcp(node.mgr.token, "clone_node", {
      source_node_id: node.peerA.id,
      name: `esc-clone-${stamp}`,
      copy_secrets: true,
    });
    expect(copySecAttempt.ok).toBe(false);
    expect(copySecAttempt.error).toBe("node_privilege_escalation_denied");
    expect(copySecAttempt.reason).toBe("copy_secrets_forbidden_for_node");

    const daemonAttempt = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `esc-sup-${stamp}`, runtime: "host_supervisor" },
    });
    expect(daemonAttempt.ok).toBe(false);
    expect(daemonAttempt.error).toBe("node_privilege_escalation_denied");
    expect(daemonAttempt.reason).toBe("host_supervisor_forbidden_for_node");

    // readonly 节点即使有授权也绝不能建
    db.run("UPDATE nodes SET permission_mode = 'readonly' WHERE node_id = ?1", [node.mgr.id]);
    const roRes = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `ro-child-${stamp}`, runtime: "opencode-cli" },
    });
    expect(roRes.ok).toBe(false);
  });

  test("owner 名下的授权节点建出的子节点绝不借用 owner/admin 角色；restricted 创建者建出 restricted 子节点", async () => {
    await putGrants(user.boss.token, node.mgrAdmin.id, [{ capability: "node_lifecycle", scope_kind: "network", level: "edit" }]);
    db.run("UPDATE nodes SET permission_mode = 'restricted' WHERE node_id = ?1", [node.mgrAdmin.id]);

    const c = await mcp(node.mgrAdmin.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `adm-child-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    expect(c.ok).toBe(true);
    const child = await materializeChildFromCreate(c.request_id);

    // 权限上限：restricted 创建者建出的子节点自动落为 restricted
    const childRow = db.get<{ permission_mode: string }>("SELECT permission_mode FROM nodes WHERE node_id = ?1", child.nodeId);
    expect(childRow?.permission_mode).toBe("restricted");

    // 切回 normal 后再验证：子节点依然不能借用 boss(owner) 的角色干任何管理员操作！
    db.run("UPDATE nodes SET permission_mode = 'normal' WHERE node_id = ?1", [child.nodeId]);
    const childCreate = await mcp(child.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `grand-no-grant-${stamp}`, runtime: "opencode-cli" },
    });
    expect(childCreate.ok).toBe(false);
    expect(childCreate.error).toBe("node_lifecycle_not_granted");

    const childDept = await mcp(child.token, "departments", { action: "create", name: "越权部门" });
    expect(childDept.ok).toBe(false);

    const childSecret = await mcp(child.token, "upsert_network_secret", { key: "ESC_KEY", value: "nope" });
    expect(childSecret.ok).toBe(false);
    expect(childSecret.error).toBe("secret_owner_only");
    expect(childSecret.caller_role).toBe("member");
  });

  test("红线 ① 复审收口：node_child（user_id 为 owner/admin）改 admin-only flag、调 8 个 owner/admin MCP 工具及 REST admin 路径全部被拒", async () => {
    // 1) 由 owner 名下的 mgrAdmin 代理创建子节点（其 api_tokens.user_id = user.boss.id，网络角色为 owner）
    await putGrants(user.boss.token, node.mgrAdmin.id, [{ capability: "node_lifecycle", scope_kind: "network", level: "edit" }]);
    const c = await mcp(node.mgrAdmin.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `cap-audit-child-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    expect(c.ok).toBe(true);
    const child = await materializeChildFromCreate(c.request_id);

    // 确认该子节点令牌的 user_id 确实是网络 owner（boss），且带 role='node_child'
    const tokMeta = db.get<{ user_id: string; role: string; delegated_from_node_id: string | null }>(
      "SELECT user_id, role, delegated_from_node_id FROM api_tokens WHERE request_id = ?1",
      c.request_id,
    );
    expect(tokMeta?.user_id).toBe(user.boss.id);
    expect(tokMeta?.role).toBe("node_child");
    expect(tokMeta?.delegated_from_node_id).toBe(node.mgrAdmin.id);

    // 1. update_node_config 修改 admin-only 安全 flag（dangerouslySkipPermissions / permissionMode）必须被拒且不落队列
    const beforeUpdates = Number(db.get<{ cnt: number | string }>("SELECT COUNT(*) AS cnt FROM node_config_updates WHERE node_id = ?1", node.peerA.id)?.cnt ?? 0);
    const updDanger = await mcp(child.token, "update_node_config", {
      node_id: node.peerA.id,
      base_revision: 0,
      patch: { flags: { dangerouslySkipPermissions: true } },
    });
    expect(updDanger.ok).toBe(false);
    expect(updDanger.error).toBe("insufficient_role_for_security_flag");
    expect(updDanger.field).toBe("flags.dangerouslySkipPermissions");

    const updPermFlag = await mcp(child.token, "update_node_config", {
      node_id: node.peerA.id,
      base_revision: 0,
      patch: { flags: { permissionMode: "bypassPermissions" } },
    });
    expect(updPermFlag.ok).toBe(false);
    expect(updPermFlag.error).toBe("insufficient_role_for_security_flag");
    const afterUpdates = Number(db.get<{ cnt: number | string }>("SELECT COUNT(*) AS cnt FROM node_config_updates WHERE node_id = ?1", node.peerA.id)?.cnt ?? 0);
    expect(afterUpdates).toBe(beforeUpdates);

    // 2. 至少 5 个（此处实测 8 个）需要 owner/admin 的 MCP 工具，node_child 调用全部被拒
    const mcpAdminCalls: Array<{ name: string; res: any; expectedError?: string }> = [
      { name: "update_node_config(security_flag)", res: updDanger, expectedError: "insufficient_role_for_security_flag" },
      {
        name: "create_node",
        res: await mcp(child.token, "create_node", { daemon_node_id: daemonId, node_spec: { name: `no-esc-c-${stamp}`, runtime: "opencode-cli" } }),
        expectedError: "node_lifecycle_not_granted",
      },
      {
        name: "departments(create)",
        res: await mcp(child.token, "departments", { action: "create", name: `esc-dept-${stamp}` }),
      },
      {
        name: "upsert_network_secret",
        res: await mcp(child.token, "upsert_network_secret", { key: "CHILD_ESC_SECRET", value: "blocked" }),
        expectedError: "secret_owner_only",
      },
      {
        name: "upsert_provider",
        res: await mcp(child.token, "upsert_provider", {
          name: `esc-prov-${stamp}`,
          vendor: "openai",
          base_url: "https://api.openai.com/v1",
          secret_key_ref: "API_KEY",
        }),
        expectedError: "insufficient_role_for_provider",
      },
      {
        name: "update_provider",
        res: await mcp(child.token, "update_provider", { provider_id: "prov_nonexistent", patch: { enabled: false } }),
        expectedError: "insufficient_role_for_provider",
      },
      {
        name: "probe_provider_model",
        res: await mcp(child.token, "probe_provider_model", { provider_id: "prov_nonexistent", model_name: "gpt-5", daemon_node_id: daemonId }),
        expectedError: "insufficient_role_for_probe",
      },
      {
        name: "review_skill",
        res: await mcp(child.token, "review_skill", { skill_id: "skill_nonexistent", decision: "published" }),
        expectedError: "skill_review_admin_required",
      },
    ];
    for (const item of mcpAdminCalls) {
      expect(item.res.ok).toBe(false);
      if (item.expectedError) expect(item.res.error).toBe(item.expectedError);
    }

    // 3. REST admin/owner 路径全部拒收 node_child 令牌（403），且 ntok 可达的 /api/host-supervisors 强制按普通 member 脱敏
    const restAdminChecks: Array<[string, string, unknown?]> = [
      ["PUT", `/api/nodes/${node.peerA.id}/grants`, { grants: [] }],
      ["GET", `/api/networks/${net}/node-permission-report`],
      ["GET", `/api/nodes/${node.mgrAdmin.id}/lifecycle-audit`],
      ["GET", `/api/node-lifecycle-audit?network_id=${net}`],
      ["PUT", `/api/networks/${net}/rules`, { content: "hijack", expected_revision: 0 }],
      ["POST", `/api/networks/${net}/agent-groups`, { name: `esc-grp-${stamp}`, node_ids: [] }],
      ["POST", `/api/networks/${net}/invite`, {}],
      ["GET", `/api/secrets?network_id=${net}`],
      ["POST", `/api/secrets/grants`, { vault_key: "API_KEY", target_kind: "node", target_ids: [child.nodeId] }],
      ["GET", `/api/admin/users`],
      ["PUT", `/api/voice/config`, { network_id: net }],
      ["PUT", `/api/storage/config`, { network_id: net }],
    ];
    for (const [method, path, body] of restAdminChecks) {
      const r = await call(child.token, method, path, body);
      expect(r.status).toBe(403);
    }

    // /api/host-supervisors：owner 可见完整 host_telemetry 字段（cpu_cores / mem_gb / ip_internal），
    // 而 owner 名下的 node_child 必须被按 member 脱敏（三项字段均不得出现）
    db.run("UPDATE sessions SET cpu_cores = 8, mem_total_gb = 32, ip = '10.0.0.99' WHERE node_id = ?1", [daemonId]);
    const supOwner = await call(user.boss.token, "GET", `/api/host-supervisors?network_id=${net}`);
    expect(supOwner.status).toBe(200);
    const daemonForOwner = supOwner.body.daemons.find((d: any) => d.daemon_node_id === daemonId);
    expect(Object.prototype.hasOwnProperty.call(daemonForOwner?.host_telemetry ?? {}, "cpu_cores")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(daemonForOwner?.host_telemetry ?? {}, "ip_internal")).toBe(true);

    const supChild = await call(child.token, "GET", `/api/host-supervisors?network_id=${net}`);
    expect(supChild.status).toBe(200);
    const daemonForChild = supChild.body.daemons.find((d: any) => d.daemon_node_id === daemonId);
    expect(Object.prototype.hasOwnProperty.call(daemonForChild?.host_telemetry ?? {}, "cpu_cores")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(daemonForChild?.host_telemetry ?? {}, "mem_gb")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(daemonForChild?.host_telemetry ?? {}, "ip_internal")).toBe(false);
  });

  test("静态守卫：tools.ts 不允许直接调用 getUserNetworkRole(enforceUserId；server.ts 不允许直接用调用方身份绕过封顶", () => {
    const toolsSrc = readFileSync(join(import.meta.dir, "tools.ts"), "utf8");
    expect(toolsSrc).not.toMatch(/getUserNetworkRole\s*\(\s*enforceUserId\b/);
    const serverSrc = readFileSync(join(import.meta.dir, "server.ts"), "utf8");
    expect(serverSrc).not.toMatch(/getUserNetworkRole\s*\(\s*(?:restAuth\.userId|resolved\.user\.user_id|authCtx\.userId)\b/);
  });
});

describe("5. 红线 ② 严格删除禁区与安全删除管线", () => {
  test("仅开 node_lifecycle 没开 node_delete ⇒ 拒删并提示打开「允许删除节点」", async () => {
    await putGrants(user.boss.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "network", level: "edit" }]);
    const c = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `del-need-grant-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    expect(c.ok).toBe(true);
    const child = await materializeChildFromCreate(c.request_id);

    const denied = await mcp(node.mgr.token, "delete_node", { node_id: child.nodeId, confirm_alias: child.alias });
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe("node_delete_not_granted");
    expect(String(denied.message)).toContain("允许删除节点");
  });

  test("严禁删自己 / daemon / 人类节点 / 祖先节点 / 授权链上级 / 范围外 / 禁绕过 REST DELETE；合法删走安全删除管线", async () => {
    await putGrants(user.boss.token, node.mgr.id, [
      { capability: "node_lifecycle", scope_kind: "network", level: "edit" },
      { capability: "node_delete", scope_kind: "department", scope_id: deptA, level: "edit" },
    ]);

    // 建 deptA 子节点 childA、deptB 子节点 childB
    const cA = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `del-child-a-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    const childA = await materializeChildFromCreate(cA.request_id);
    const cB = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `del-child-b-${stamp}`, runtime: "opencode-cli" },
      department_id: deptB,
    });
    const childB = await materializeChildFromCreate(cB.request_id);

    // 建三层祖先链：mgr → childA → grandA，给 grandA 全网 node_delete 授权
    await putGrants(user.boss.token, childA.nodeId, [{ capability: "node_lifecycle", scope_kind: "network", level: "edit" }]);
    const cG = await mcp(childA.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `del-grand-a-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    const grandA = await materializeChildFromCreate(cG.request_id);
    await putGrants(user.boss.token, grandA.nodeId, [{ capability: "node_delete", scope_kind: "network", level: "edit" }]);

    // 1) 禁删自己
    expect((await mcp(node.mgr.token, "delete_node", { node_id: node.mgr.id, confirm_alias: node.mgr.alias })).error).toBe("cannot_delete_self");

    // 2) 禁删 daemon / host_supervisor
    expect((await mcp(node.mgr.token, "delete_node", { node_id: daemonId, confirm_alias: daemonAlias })).error).toBe("cannot_delete_daemon_via_delete_node");

    // 3) 禁删人类 / admin 节点（owner_user_id IS NOT NULL || created_by_node_id IS NULL）
    expect((await mcp(node.mgr.token, "delete_node", { node_id: node.humanA.id, confirm_alias: node.humanA.alias })).error).toBe("cannot_delete_human_or_admin_node");

    // 4) 禁删直接父节点（childA）与祖父节点（mgr）—— 即使 grandA 有全网 node_delete 且 childA owner_user_id IS NULL
    expect((await mcp(grandA.token, "delete_node", { node_id: childA.nodeId, confirm_alias: childA.alias })).error).toBe("cannot_delete_superior_node");
    // 即使撤销 childA 的 lifecycle 授权，仅凭祖先链回溯依然禁删 childA！
    await putGrants(user.boss.token, childA.nodeId, []);
    expect((await mcp(grandA.token, "delete_node", { node_id: childA.nodeId, confirm_alias: childA.alias })).error).toBe("cannot_delete_superior_node");

    // 5) 禁删持有覆盖自己的授权链上级（建一个同级无血缘节点 supPeer，给 supPeer 覆盖 grandA 的 node_lifecycle 授权）
    const cSup = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `del-sup-peer-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    const supPeer = await materializeChildFromCreate(cSup.request_id);
    await putGrants(user.boss.token, supPeer.nodeId, [{ capability: "node_lifecycle", scope_kind: "department", scope_id: deptA, level: "edit" }]);
    expect((await mcp(grandA.token, "delete_node", { node_id: supPeer.nodeId, confirm_alias: supPeer.alias })).error).toBe("cannot_delete_superior_node");

    // 6) 范围外（mgr 只有 deptA 的 node_delete，删 deptB 的 childB ⇒ node_lifecycle_scope_denied）
    expect((await mcp(node.mgr.token, "delete_node", { node_id: childB.nodeId, confirm_alias: childB.alias })).error).toBe("node_lifecycle_scope_denied");

    // 7) 禁绕过安全删除管线直接调 REST DELETE /api/nodes/:id
    const restBypass = await call(node.mgr.token, "DELETE", `/api/nodes/${grandA.nodeId}`);
    expect(restBypass.status).toBe(403);
    expect(restBypass.body.error).toBe("node_delete_must_use_safe_pipeline");
    expect(db.get("SELECT node_id FROM nodes WHERE node_id = ?1", grandA.nodeId)).toBeTruthy();

    // 8) 合法删走安全删除管线：
    //    先验证当 grandA 持有全网 node_delete 时连 mgr 也不能删它（防止反向删掉更高权限的管理节点），
    //    把 grandA 换为普通非管理授权（schedules）后，mgr 可经安全删除管线删除 grandA 并一并清理其 node_grants。
    expect((await mcp(node.mgr.token, "delete_node", { node_id: grandA.nodeId, confirm_alias: grandA.alias })).error).toBe("cannot_delete_superior_node");
    await putGrants(user.boss.token, grandA.nodeId, [{ capability: "schedules", scope_kind: "node", scope_id: grandA.nodeId, level: "read" }]);
    expect((await mcp(node.mgr.token, "delete_node", { node_id: grandA.nodeId, confirm_alias: "wrong-alias" })).error).toBe("confirm_alias_mismatch");
    const delOk = await mcp(node.mgr.token, "delete_node", { node_id: grandA.nodeId, confirm_alias: grandA.alias });
    expect(delOk.ok).toBe(true);
    expect(delOk.lifecycle_state).toBe("deleting");
    const stopRow = db.get<{ action: string; status: string }>("SELECT action, status FROM node_stop_requests WHERE request_id = ?1", delOk.request_id);
    expect(stopRow?.action).toBe("delete");
    const ackDel = await mcp(daemonToken, "ack_stop_request", { request_id: delOk.request_id, status: "stopped" });
    expect(ackDel.ok).toBe(true);
    expect(db.get("SELECT node_id FROM nodes WHERE node_id = ?1", grandA.nodeId)).toBeFalsy();
    // grandA 的 node_grants 也已随删除清理干净
    const leftoverGrants = db.get<{ cnt: number | string }>("SELECT COUNT(*) AS cnt FROM node_grants WHERE node_id = ?1", grandA.nodeId);
    expect(Number(leftoverGrants?.cnt ?? 0)).toBe(0);
  });
});

describe("6. 红线 ③ 每小时创建上限（ANET_NODE_CREATE_HOURLY_LIMIT）", () => {
  test("默认上限为 10；设 ANET_NODE_CREATE_HOURLY_LIMIT=2 时第 3 个被拒并带中文指引，超 60 分钟旧记录不计入", async () => {
    expect(nodeCreateHourlyLimit()).toBe(10);
    process.env.ANET_NODE_CREATE_HOURLY_LIMIT = "2";
    expect(nodeCreateHourlyLimit()).toBe(2);

    // 清掉 mgr 在窗口内的测试创建记录以独立计数
    db.run("UPDATE node_create_requests SET created_at = ?1 WHERE created_by_node_id = ?2", [Date.now() - 2 * 60 * 60 * 1000, node.mgr.id]);
    await putGrants(user.boss.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "network", level: "edit" }]);

    const r1 = await mcp(node.mgr.token, "create_node", { daemon_node_id: daemonId, node_spec: { name: `rl-1-${stamp}`, runtime: "opencode-cli" } });
    const r2 = await mcp(node.mgr.token, "create_node", { daemon_node_id: daemonId, node_spec: { name: `rl-2-${stamp}`, runtime: "opencode-cli" } });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);

    const r3 = await mcp(node.mgr.token, "create_node", { daemon_node_id: daemonId, node_spec: { name: `rl-3-${stamp}`, runtime: "opencode-cli" } });
    expect(r3.ok).toBe(false);
    expect(r3.error).toBe("node_create_rate_limited");
    expect(r3.limit).toBe(2);
    expect(r3.used).toBe(2);
    expect(String(r3.message)).toContain("1 小时内已经建了 2 个节点");
    expect(String(r3.message)).toContain("ANET_NODE_CREATE_HOURLY_LIMIT");
    // 确认被限流的那次没有留下脏 request 行
    expect(db.get("SELECT request_id FROM node_create_requests WHERE child_name = ?1", `rl-3-${stamp}`)).toBeFalsy();

    // 把第一条拨到 61 分钟前 ⇒ 窗口释放，再次创建成功
    db.run("UPDATE node_create_requests SET created_at = ?1 WHERE request_id = ?2", [Date.now() - 61 * 60 * 1000, r1.request_id]);
    const r4 = await mcp(node.mgr.token, "create_node", { daemon_node_id: daemonId, node_spec: { name: `rl-4-${stamp}`, runtime: "opencode-cli" } });
    expect(r4.ok).toBe(true);
  });
});

describe("7. 红线 ④ 全量审计 + 界面读接口 & 红线 ⑤ 撤销立刻生效", () => {
  test("GET /api/nodes/:id/lifecycle-audit 与 /api/node-lifecycle-audit 仅限人类，含成功与拒绝记录", async () => {
    const byOwner = await call(user.boss.token, "GET", `/api/nodes/${node.mgr.id}/lifecycle-audit?limit=50`);
    expect(byOwner.status).toBe(200);
    expect(byOwner.body.ok).toBe(true);
    expect(byOwner.body.audits.length).toBeGreaterThanOrEqual(2);
    const dispatched = byOwner.body.audits.find((a: any) => a.action === "node_delegated_create_node" && a.outcome === "dispatched");
    expect(dispatched).toBeTruthy();
    expect(dispatched.actor_node_id).toBe(node.mgr.id);
    expect(dispatched.granted_by_user_id).toBeTruthy();
    expect(dispatched.granted_by_username).toBeTruthy();
    expect(dispatched.grant_capability).toBe("node_lifecycle");

    const denied = byOwner.body.audits.find((a: any) => a.action === "node_delegated_lifecycle_denied" && a.outcome === "denied");
    expect(denied).toBeTruthy();
    expect(denied.reason).toBeTruthy();

    // 全网审计接口：owner 200，部门负责人 200（仅限其部门），无关普通成员 403，节点令牌 403 user_token_required
    expect((await call(user.boss.token, "GET", `/api/node-lifecycle-audit?network_id=${net}`)).status).toBe(200);
    expect((await call(user.lead.token, "GET", `/api/node-lifecycle-audit?network_id=${net}`)).status).toBe(200);
    expect((await call(user.other.token, "GET", `/api/node-lifecycle-audit?network_id=${net}`)).status).toBe(403);
    const byNode = await call(node.mgr.token, "GET", `/api/nodes/${node.mgr.id}/lifecycle-audit`);
    expect(byNode.status).toBe(403);
    expect(byNode.body.error).toBe("user_token_required");
  });

  test("红线 ⑤：撤销授权当场生效，但已建出的子节点继续正常运行", async () => {
    db.run("UPDATE node_create_requests SET created_at = ?1 WHERE created_by_node_id = ?2", [Date.now() - 2 * 60 * 60 * 1000, node.mgr.id]);
    await putGrants(user.boss.token, node.mgr.id, [{ capability: "node_lifecycle", scope_kind: "network", level: "edit" }]);
    const c = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `survive-revoke-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    expect(c.ok).toBe(true);
    const child = await materializeChildFromCreate(c.request_id);

    // 撤销授权
    expect((await putGrants(user.boss.token, node.mgr.id, [])).status).toBe(200);

    // 下一次调用立刻被拒
    const afterRevoke = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `after-revoke-${stamp}`, runtime: "opencode-cli" },
    });
    expect(afterRevoke.ok).toBe(false);
    expect(afterRevoke.error).toBe("node_lifecycle_not_granted");

    // 已建出的子节点仍可正常上报心跳、状态保持 active
    const hb = await mcp(child.token, "report_status", { resume_id: `r_${child.nodeId}`, alias: child.alias, status: "idle", node_id: child.nodeId });
    expect(hb.ok).toBe(true);
  });
});

describe("8. 防孤儿机制（血缘展示 + 授权人管理 + 创建者被删自动归属 owner）", () => {
  test("GET /api/nodes 返回血缘字段；授权人可见可管子节点；创建者经 MCP 与 REST 被删时子节点自动归属 owner 且心跳不断", async () => {
    db.run("UPDATE node_create_requests SET created_at = ?1 WHERE created_by_node_id = ?2", [Date.now() - 2 * 60 * 60 * 1000, node.mgr.id]);
    // 建两个临时创建者 subCreator1（稍后经 MCP delete_node 删）与 subCreator2（稍后经 REST DELETE 删）
    await putGrants(user.boss.token, node.mgr.id, [
      { capability: "node_lifecycle", scope_kind: "network", level: "edit" },
      { capability: "node_delete", scope_kind: "network", level: "edit" },
    ]);
    const sc1 = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `sub-creator-mcp-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    const sub1 = await materializeChildFromCreate(sc1.request_id);

    const sc2 = await mcp(node.mgr.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `sub-creator-rest-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    const sub2 = await materializeChildFromCreate(sc2.request_id);

    // 部门负责人 lead 给 sub1 与 sub2 授 deptA 的 node_lifecycle，分别建出 orphan1 / orphan2
    expect((await putGrants(user.lead.token, sub1.nodeId, [{ capability: "node_lifecycle", scope_kind: "department", scope_id: deptA, level: "edit" }])).status).toBe(200);
    expect((await putGrants(user.lead.token, sub2.nodeId, [{ capability: "node_lifecycle", scope_kind: "department", scope_id: deptA, level: "edit" }])).status).toBe(200);

    const o1Req = await mcp(sub1.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `orphan-mcp-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    expect(o1Req.ok).toBe(true);
    const orphan1 = await materializeChildFromCreate(o1Req.request_id);

    const o2Req = await mcp(sub2.token, "create_node", {
      daemon_node_id: daemonId,
      node_spec: { name: `orphan-rest-${stamp}`, runtime: "opencode-cli" },
      department_id: deptA,
    });
    expect(o2Req.ok).toBe(true);
    const orphan2 = await materializeChildFromCreate(o2Req.request_id);

    // GET /api/nodes 血缘投影与授权人管理权
    const leadList = await call(user.lead.token, "GET", `/api/nodes?network_id=${net}`);
    expect(leadList.status).toBe(200);
    const o1Row = leadList.body.nodes.find((n: any) => n.node_id === orphan1.nodeId);
    expect(o1Row).toBeTruthy();
    expect(o1Row.created_by_node_id).toBe(sub1.nodeId);
    expect(o1Row.created_by_node_alias).toBe(sub1.alias);
    expect(o1Row.created_by_grant_by).toBe(user.lead.id);
    expect(o1Row.created_by_grant_by_username).toBe(user.lead.name);
    expect(o1Row.viewer_can.permission_mode).toBe(true);

    // 节点令牌查 GET /api/nodes 不暴露人类授权人用户名
    const nodeList = await call(node.mgr.token, "GET", `/api/nodes?network_id=${net}`);
    const o1FromNode = nodeList.body.nodes.find((n: any) => n.node_id === orphan1.nodeId);
    expect(o1FromNode.created_by_grant_by_username).toBeNull();

    // 授权人 lead 可以直接改 orphan1 的 permission_mode
    expect((await call(user.lead.token, "PUT", `/api/nodes/${orphan1.nodeId}/permission-mode`, { mode: "restricted" })).status).toBe(200);
    expect((await call(user.lead.token, "PUT", `/api/nodes/${orphan1.nodeId}/permission-mode`, { mode: "normal" })).status).toBe(200);

    // 路径 A：通过 MCP delete_node + ack_stop_request 删除创建者 sub1 ⇒ orphan1 自动归属网络 owner (boss)
    const delSub1 = await mcp(user.boss.token, "delete_node", { node_id: sub1.nodeId, confirm_alias: sub1.alias, network_id: net });
    expect(delSub1.ok).toBe(true);
    expect((await mcp(daemonToken, "ack_stop_request", { request_id: delSub1.request_id, status: "stopped" })).ok).toBe(true);

    const adopted1 = db.get<{ owner_user_id: string | null; created_by_node_id: string | null; created_by_node_alias: string | null }>(
      "SELECT owner_user_id, created_by_node_id, created_by_node_alias FROM nodes WHERE node_id = ?1",
      orphan1.nodeId,
    );
    expect(adopted1?.owner_user_id).toBe(user.boss.id);
    expect(adopted1?.created_by_node_id).toBe(sub1.nodeId);
    expect(adopted1?.created_by_node_alias).toBe(sub1.alias);

    // 审计落库 node_orphan_children_adopted
    const adoptAudit = db.get<{ detail: string }>(
      "SELECT detail FROM audit_log WHERE network_id = ?1 AND action = 'node_orphan_children_adopted' AND target_id = ?2 ORDER BY id DESC LIMIT 1",
      net, sub1.nodeId,
    );
    expect(adoptAudit).toBeTruthy();
    expect(JSON.parse(adoptAudit!.detail).adopted_child_node_ids).toContain(orphan1.nodeId);

    // 归属后 orphan1 的心跳依然正常（绝不因 owner_mismatch 断联！）
    const hbAfterAdopt = await mcp(orphan1.token, "report_status", { resume_id: `r_${orphan1.nodeId}`, alias: orphan1.alias, status: "idle", node_id: orphan1.nodeId });
    expect(hbAfterAdopt.ok).toBe(true);

    // 归属到 owner 名下后，节点再也不能删除 orphan1（现已有人类归属）
    const delAdoptedByNode = await mcp(node.mgr.token, "delete_node", { node_id: orphan1.nodeId, confirm_alias: orphan1.alias });
    expect(delAdoptedByNode.ok).toBe(false);
    expect(delAdoptedByNode.error).toBe("cannot_delete_human_or_admin_node");

    // 路径 B：通过 REST DELETE /api/nodes/:id 删除创建者 sub2 ⇒ orphan2 自动归属网络 owner (boss)
    const delSub2 = await call(user.boss.token, "DELETE", `/api/nodes/${sub2.nodeId}?network_id=${net}`);
    expect(delSub2.status).toBe(200);
    const adopted2 = db.get<{ owner_user_id: string | null }>("SELECT owner_user_id FROM nodes WHERE node_id = ?1", orphan2.nodeId);
    expect(adopted2?.owner_user_id).toBe(user.boss.id);
    // sub2 的授权行已清理
    expect(Number(db.get<{ cnt: number | string }>("SELECT COUNT(*) AS cnt FROM node_grants WHERE node_id = ?1", sub2.nodeId)?.cnt ?? 0)).toBe(0);
  });
});

describe("9. 性能守卫（SQLite EXPLAIN QUERY PLAN 零全表扫描）", () => {
  test("全部新增/涉及查询均走索引（不使用 SCAN）", () => {
    if (db.dialect !== "sqlite") return;
    const queries: Array<{ label: string; sql: string; params: unknown[] }> = [
      {
        label: "node_grants_lookup",
        sql: "EXPLAIN QUERY PLAN SELECT scope_kind, scope_id, level, granted_by FROM node_grants WHERE network_id = ?1 AND node_id = ?2 AND capability = ?3",
        params: [net, node.mgr.id, "node_lifecycle"],
      },
      {
        label: "node_grants_superior_check",
        sql: "EXPLAIN QUERY PLAN SELECT scope_kind, scope_id, level FROM node_grants WHERE network_id = ?1 AND capability IN ('node_lifecycle', 'node_delete') AND node_id = ?2",
        params: [net, node.mgr.id],
      },
      {
        label: "ncr_hourly_rate_limit",
        sql: "EXPLAIN QUERY PLAN SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest_at FROM node_create_requests WHERE created_by_node_id = ?1 AND created_at >= ?2 AND status IN ('pending', 'delivered', 'succeeded')",
        params: [node.mgr.id, Date.now() - 3600_000],
      },
      {
        label: "nodes_orphan_children",
        sql: "EXPLAIN QUERY PLAN SELECT node_id, alias, created_by_grant_by FROM nodes WHERE created_by_node_id = ?1 AND network_id = ?2 AND owner_user_id IS NULL",
        params: [node.mgr.id, net],
      },
      {
        label: "nodes_grantor_visible",
        sql: "EXPLAIN QUERY PLAN SELECT node_id FROM nodes WHERE network_id = ?1 AND created_by_grant_by = ?2",
        params: [net, user.lead.id],
      },
      {
        label: "audit_lifecycle_list",
        sql: "EXPLAIN QUERY PLAN SELECT id, action, target_id, detail, created_at, user_id, username FROM audit_log WHERE network_id = ?1 AND action IN ('node_delegated_create_node', 'node_delegated_delete_node') ORDER BY created_at DESC, id DESC LIMIT 50",
        params: [net],
      },
    ];
    for (const q of queries) {
      const plan = db.all<{ detail: string }>(q.sql, ...q.params).map((r) => r.detail).join(" | ");
      expect(plan.toUpperCase()).toContain("SEARCH");
      expect(plan.toUpperCase()).not.toContain("SCAN ");
    }
  });
});
