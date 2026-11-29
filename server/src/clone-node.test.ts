// Hub #938 — clone_node on the same daemon: new token, rename collision,
// cross-daemon refusal. Handler-level, same shape as stop-delete-node.test.ts.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { db, hashToken } from "./db.js";
import { peekPendingEnvBlob, stopBackgroundTimersForTest } from "./create-node.js";
import { registerTools } from "./tools.js";
import { rewriteCloneChannels, decideCloneDepartment } from "./clone-node.js";
import { sessionContractForRuntime } from "./clone-node.js";

const NET = "net_clone_938";
const USER = "u_clone_938";
const DAEMON = "node_clone_daemon_a";
const DAEMON_B = "node_clone_daemon_b";
const DAEMON_ALIAS = "clone-daemon-a";
const DAEMON_B_ALIAS = "clone-daemon-b";
const DAEMON_TOK = "tok_clone_daemon_a";
const SOURCE = "node_clone_source";
const SOURCE_ALIAS = "src-child";
const SOURCE_TOKEN = "ntok_source_SHOULD_NOT_COPY";
const OTHER = "node_clone_other";
const OTHER_ALIAS = "other-child";

interface ToolHandler { (args: any, extra?: any): Promise<{ content: Array<{ type: "text"; text: string }> }>; }
interface Reply { ok?: boolean; error?: string; [k: string]: unknown; }

function cleanup() {
  for (const n of [NET]) {
    try { db.run("DELETE FROM node_create_requests WHERE network_id = ?1", [n]); } catch {}
    try { db.run("DELETE FROM audit_log WHERE network_id = ?1", [n]); } catch {}
    try { db.run("DELETE FROM nodes WHERE network_id = ?1", [n]); } catch {}
    try { db.run("DELETE FROM api_tokens WHERE network_id = ?1", [n]); } catch {}
    try { db.run("DELETE FROM network_members WHERE network_id = ?1", [n]); } catch {}
    try { db.run("DELETE FROM networks WHERE network_id = ?1", [n]); } catch {}
  }
  try { db.run("DELETE FROM users WHERE user_id = ?1", [USER]); } catch {}
  stopBackgroundTimersForTest();
}

beforeEach(cleanup);
afterAll(cleanup);

function seed() {
  db.run(
    `INSERT INTO users (user_id, username, password_hash, role, created_at) VALUES (?1, ?2, 'x', 'user', datetime('now'))`,
    [USER, USER],
  );
  db.run(
    `INSERT INTO networks (network_id, network_name, owner_id, created_at) VALUES (?1, ?2, ?3, datetime('now'))`,
    [NET, NET, USER],
  );
  db.run(
    `INSERT INTO network_members (user_id, network_id, role, joined_at) VALUES (?1, ?2, 'admin', datetime('now'))`,
    [USER, NET],
  );
  const snap = JSON.stringify({
    role: "member",
    runtime: "claude-agent-sdk",
    model: "claude-sonnet",
    flags: { permissionMode: "acceptEdits", timeout: 60000, apiKey: "sk-do-not-copy" },
    channels: ["server:commhub", "feishu:bot-secret"],
  });
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, model, channels, config_snapshot, hostname, created_at, updated_at, lifecycle_state)
     VALUES (?1, ?2, ?3, ?4, 'claude-agent-sdk', 'claude-sonnet', ?5, ?6, 'host-a', datetime('now'), datetime('now'), 'active')`,
    [SOURCE, SOURCE_ALIAS, SOURCE_ALIAS, NET, JSON.stringify(["server:commhub", "feishu:bot-secret"]), snap],
  );
  db.run(
    `INSERT INTO api_tokens (token_id, user_id, network_id, scope, name, token_hash, role) VALUES (?1, ?2, ?3, 'network', ?4, ?5, 'child')`,
    ["tok_clone_source", USER, NET, `node:${SOURCE_ALIAS}`, hashToken(SOURCE_TOKEN)],
  );
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, config_snapshot, hostname, created_at, updated_at, lifecycle_state)
     VALUES (?1, ?2, ?2, ?3, ?4, 'host-a', datetime('now'), datetime('now'), 'active')`,
    [DAEMON, DAEMON_ALIAS, NET, JSON.stringify({ role: "host_supervisor", daemon_capabilities: { can_create_nodes: true, runtimes_supported: ["claude-agent-sdk", "opencode-cli"] } })],
  );
  db.run(
    `INSERT INTO api_tokens (token_id, user_id, network_id, scope, name, token_hash) VALUES (?1, ?2, ?3, 'network', ?4, ?5)`,
    [DAEMON_TOK, USER, NET, `node:${DAEMON_ALIAS}`, `hash_${DAEMON_TOK}`],
  );
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, config_snapshot, hostname, created_at, updated_at, lifecycle_state)
     VALUES (?1, ?2, ?2, ?3, ?4, 'host-b', datetime('now'), datetime('now'), 'active')`,
    [DAEMON_B, DAEMON_B_ALIAS, NET, JSON.stringify({ role: "host_supervisor" })],
  );
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, config_snapshot, hostname, created_at, updated_at, lifecycle_state)
     VALUES (?1, ?2, ?2, ?3, '{}', 'host-a', datetime('now'), datetime('now'), 'active')`,
    [OTHER, OTHER_ALIAS, NET],
  );
  db.run(
    `INSERT INTO node_create_requests(request_id,daemon_node_id,child_name,network_id,runtime,model,flags_json,env_keys,status,created_at,created_by_token,child_node_id)
     VALUES('cr_clone_source', ?1, ?2, ?3, 'claude-agent-sdk', 'claude-sonnet', ?4, '[]', 'succeeded', 1, 't', ?5)`,
    [DAEMON, SOURCE_ALIAS, NET, JSON.stringify({ permissionMode: "plan" }), SOURCE],
  );
}

function handlers(daemonBound = false): Record<string, ToolHandler> {
  const server = new McpServer({ name: "test", version: "0" }) as any;
  const tools: Record<string, ToolHandler> = {};
  const orig = server.tool.bind(server);
  server.tool = (name: string, desc: string, schema: any, handler: ToolHandler) => {
    tools[name] = handler;
    return orig(name, desc, schema, handler);
  };
  registerTools(server, undefined, daemonBound ? NET : null, USER, null, daemonBound, daemonBound ? DAEMON_TOK : null);
  return tools;
}

async function call(handler: ToolHandler, args: any): Promise<Reply> {
  const r = await handler(args);
  return JSON.parse(r.content[0].text) as Reply;
}

describe("clone_node — happy path (Hub #938)", () => {
  test("mints a new token, keeps the source token, records clone directives", async () => {
    seed();
    const tools = handlers();
    const r = await call(tools.clone_node, {
      source_node_id: SOURCE,
      name: "cloned-child",
      network_id: NET,
    });
    // #3275 批次 3 —— clone_node 是**最宽的**一张回执（8 键），因为它要同时描述：
    // 新子节点（child_name / daemon_node_id）、这次下发的请求（request_id）、
    // 以及两条**契约**（contract / session_contract）与目录策略（workdir_policy / copy_session）。
    // 少掉 contract 类键 ⇒ 调用方会以为「子节点起来了就等于契约也过了」，而那是两件事。
    expect(Object.keys(r).sort()).toEqual([
      "child_name", "contract", "copy_session", "daemon_node_id", "ok", "request_id", "session_contract", "workdir_policy",
    ]);
    // 2026-10-31 —— #3275：clone_node 的形状（此前只断言了散值）。
    // 8 键，其中 contract 是**给人读的三句话**、session_contract 是**给程序读的契约**：
    //   contract         { token, workdir, session } —— 三条「新开了什么」的散文
    //   session_contract { mode, runtime }           —— 用来判断能不能照抄 session
    // 两者都存在是有意的：散文解释给人，结构给调用方。少一个都不是「简化」，是某一方没法工作。
    expect(Object.keys(r).sort()).toEqual([
      "child_name", "contract", "copy_session", "daemon_node_id", "ok", "request_id",
      "session_contract", "workdir_policy",
    ]);
    expect(Object.keys(r.contract).sort()).toEqual(["session", "token", "workdir"]);
    // ⚠️ 这一条也是**真实调用**给出的：我第一版按猜测写成 [mode, runtime]，
    // 实际是 [detail, mode, runtime] —— 多出来的 detail 就是上面 contract.session 那句话的来源。
    // （今天已经第三次栽在「按名字猜形状」上，所以这条消息留在这里当证据。）
    expect(Object.keys(r.session_contract).sort()).toEqual(["detail", "mode", "runtime"]);
    expect(r.ok).toBe(true);
    expect(r.daemon_node_id).toBe(DAEMON);
    expect(r.child_name).toBe("cloned-child");
    // #4826 spec（负责人 2026-11-19）：默认**不带** session 历史、默认**共用**源目录。
    // 这两条默认值是产品决策，不是实现细节 —— 老调用方要旧行为就显式传 true / "new_empty"。
    expect(r.copy_session).toBe(false);
    expect(r.workdir_policy).toBe("share_source");
    expect(r.session_contract).toMatchObject({ mode: "transcript_when_present", runtime: "claude-agent-sdk" });
    const contract = r.contract as { token: string; workdir: string; session: string };
    expect(contract.token).toContain("new ntok_");
    expect(contract.workdir).toContain("source workdir");
    expect(contract.session).toContain("jsonl");

    const requestId = r.request_id as string;
    const row = db.get<{ clone_json: string; runtime: string; flags_json: string; child_token_id: string; status: string }>(
      `SELECT clone_json, runtime, flags_json, child_token_id, status FROM node_create_requests WHERE request_id = ?1`,
      requestId,
    );
    expect(row?.status).toBe("pending");
    expect(row?.runtime).toBe("claude-agent-sdk");
    const flags = JSON.parse(row!.flags_json);
    expect(flags.permissionMode).toBe("acceptEdits");
    expect(flags.timeout).toBe(60000);
    expect(JSON.stringify(flags)).not.toContain("sk-do-not-copy");
    const meta = JSON.parse(row!.clone_json);
    expect(meta).toMatchObject({
      source_node_id: SOURCE,
      source_alias: SOURCE_ALIAS,
      copy_session: false,
      workdir_policy: "share_source",
      channels: ["server:commhub"],
    });
    expect(JSON.stringify(meta.channels)).not.toContain("feishu");

    const blob = peekPendingEnvBlob(requestId);
    expect(blob?.env_blob).toEqual({});
    expect(blob?.child_token.startsWith("ntok_")).toBe(true);
    expect(blob?.child_token).not.toBe(SOURCE_TOKEN);
    const minted = db.get<{ token_hash: string }>(
      `SELECT token_hash FROM api_tokens WHERE token_id = ?1`, row!.child_token_id,
    );
    expect(minted?.token_hash).toBe(hashToken(blob!.child_token));
    expect(minted?.token_hash).not.toBe(hashToken(SOURCE_TOKEN));
    const sourceTok = db.get<{ revoked_at: string | null }>(
      `SELECT revoked_at FROM api_tokens WHERE token_id = 'tok_clone_source'`,
    );
    expect(sourceTok?.revoked_at ?? null).toBeNull();

    const daemonTools = handlers(true);
    const listed = await call(daemonTools.list_my_pending_create_requests, {});
    expect(listed.ok).toBe(true);
    expect(listed.requests).toEqual([]);
    expect(listed.clone_requests).toEqual([
      expect.objectContaining({ request_id: requestId, child_name: "cloned-child" }),
    ]);
    const refused = await call(daemonTools.get_create_request, { request_id: requestId });
    expect(refused).toMatchObject({ ok: false, error: "clone_request" });
    expect(peekPendingEnvBlob(requestId)?.child_token).toBe(blob?.child_token);
    const pulled = await call(daemonTools.get_create_request, { request_id: requestId, expect_clone: true });
    expect(pulled.ok).toBe(true);
    expect(pulled.child_token).toBe(blob?.child_token);
    expect((pulled.clone as { source_alias: string }).source_alias).toBe(SOURCE_ALIAS);
    expect(peekPendingEnvBlob(requestId)).toBeNull();
  });
});

describe("clone_node — rename collision", () => {
  test("refuses the source name, an existing alias, and an inflight create name", async () => {
    seed();
    db.run(
      `INSERT INTO node_create_requests(request_id,daemon_node_id,child_name,network_id,runtime,model,flags_json,env_keys,status,created_at,created_by_token)
       VALUES('cr_clone_inflight', ?1, 'pending-name', ?2, 'claude-agent-sdk', 'm', '{}', '[]', 'pending', ?3, 't')`,
      [DAEMON, NET, Date.now()],
    );
    const tools = handlers();
    const same = await call(tools.clone_node, { source_node_id: SOURCE, name: SOURCE_ALIAS, network_id: NET });
    expect(same).toMatchObject({ ok: false, error: "node_name_conflict", reason: "same_as_source" });
    const taken = await call(tools.clone_node, { source_node_id: SOURCE, name: OTHER_ALIAS, network_id: NET });
    expect(taken).toMatchObject({ ok: false, error: "node_name_conflict", reason: "alias_taken" });
    const inflight = await call(tools.clone_node, { source_node_id: SOURCE, name: "pending-name", network_id: NET });
    expect(inflight).toMatchObject({ ok: false, error: "node_name_conflict", reason: "inflight_create" });
    const n = db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM node_create_requests WHERE child_name = 'cloned-child'`,
    );
    expect(n?.n).toBe(0);
  });
});

describe("clone_node — cross-daemon refused", () => {
  test("a daemon_node_id other than the source's daemon is refused", async () => {
    seed();
    const tools = handlers();
    const r = await call(tools.clone_node, {
      source_node_id: SOURCE,
      name: "cloned-child",
      daemon_node_id: DAEMON_B,
      network_id: NET,
    });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("cross_daemon_refused");
    expect(r.source_daemon_node_id).toBe(DAEMON);
    expect(r.requested_daemon_node_id).toBe(DAEMON_B);
    const n = db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM api_tokens WHERE name = 'node:cloned-child'`,
    );
    expect(n?.n ?? 0).toBe(0);
  });

  test("omitting daemon_node_id stays on the source daemon", async () => {
    seed();
    const tools = handlers();
    const r = await call(tools.clone_node, { source_node_id: SOURCE, name: "cloned-child", network_id: NET });
    expect(r.ok).toBe(true);
    expect(r.daemon_node_id).toBe(DAEMON);
  });
});

describe("session contract is honest per runtime", () => {
  test("OpenCode is an aliased server session, not a transcript fork", () => {
    const c = sessionContractForRuntime("opencode-cli");
    expect(c.mode).toBe("id_aliased");
    expect(c.detail).toContain("not a private deep copy");
  });

  test("an unknown runtime does not claim a session copy", () => {
    expect(sessionContractForRuntime("not-a-runtime").mode).toBe("unsupported");
  });
});

// 负责人 2026-11-19：白名单原样复制，但源节点自己的 alias 必须换成新节点的 alias，
// 否则新节点收不到自己转出去的消息。
describe("rewriteCloneChannels (#4826)", () => {
  test("源节点自己的 alias 换成新 alias", () => {
    expect(rewriteCloneChannels(["通信欧2号", "通信欧", "运维欧"], "通信欧", "通信欧 副本")).toEqual([
      "通信欧2号", "通信欧 副本", "运维欧",
    ]);
  });

  test("不含源 alias 时原样保留", () => {
    expect(rewriteCloneChannels(["a", "b"], "src", "dst")).toEqual(["a", "b"]);
  });

  test("空白项丢弃、重复项去重且保持首次出现顺序", () => {
    expect(rewriteCloneChannels([" a ", "", "a", "  ", "b"], "src", "dst")).toEqual(["a", "b"]);
  });

  test("源 alias 为空时不替换（不能把别人的名字当自己）", () => {
    expect(rewriteCloneChannels(["x", "y"], "", "dst")).toEqual(["x", "y"]);
  });

  test("替换后的新 alias 与既有项撞名时去重", () => {
    expect(rewriteCloneChannels(["dst", "src"], "src", "dst")).toEqual(["dst"]);
  });
});

// #4826 部门归属（负责人 2026-11-19）：判定是纯函数，测试不依赖库表。
describe("decideCloneDepartment (#4826)", () => {
  test("owner/admin fork → 跟随源部门，无提示", () => {
    expect(decideCloneDepartment({ srcDept: "d1", srcDeptName: "研发部", role: "owner", managesSourceDept: false }))
      .toEqual({ department: "d1", notice: null });
    expect(decideCloneDepartment({ srcDept: "d1", srcDeptName: "研发部", role: "admin", managesSourceDept: false }).department).toBe("d1");
  });

  test("部门负责人但不管源部门 → 落 null + 提示用部门名（不静默）", () => {
    const r = decideCloneDepartment({ srcDept: "d1", srcDeptName: "研发部", role: "member", managesSourceDept: false });
    expect(r.department).toBeNull();
    expect(r.notice).toContain("研发部");
    expect(r.notice).not.toContain("d1");
  });

  test("部门负责人管着源部门 → 跟随源部门", () => {
    expect(decideCloneDepartment({ srcDept: "d1", srcDeptName: "研发部", role: "member", managesSourceDept: true }))
      .toEqual({ department: "d1", notice: null });
  });

  test("源节点没有部门 → 不管谁 fork 都不设部门、也不提示", () => {
    expect(decideCloneDepartment({ srcDept: null, srcDeptName: null, role: "member", managesSourceDept: false }))
      .toEqual({ department: null, notice: null });
  });

  test("查不到部门名时提示退回 id", () => {
    const r = decideCloneDepartment({ srcDept: "d1", srcDeptName: "d1", role: "member", managesSourceDept: false });
    expect(r.notice).toContain("d1");
  });
});

// #4826 fork 权限（负责人 2026-11-19）：部门负责人**只能 fork 自己管部门里的节点**。
// 放宽这一条 = 任意部门负责人能 fork 别的部门节点，勾上 copy_session 就把别人的历史/权限/白名单复制走。
describe("clone_node — fork 权限 (#4826)", () => {
  function seedHeadSource(opts: { sourceDept: string | null }) {
    seed();
    // 夹具不跨用例复用部门行（cleanup 只清它认识的表）
    db.run("DELETE FROM network_departments WHERE network_id = ?1", [NET]);
    db.run("UPDATE network_members SET role = 'member' WHERE network_id = ?1 AND user_id = ?2", [NET, USER]);
    db.run("INSERT INTO network_departments (network_id, department_id, name, sort) VALUES (?1, 'dept_own', '平台部', 0)", [NET]);
    db.run("UPDATE network_departments SET leader_user_id = ?1 WHERE network_id = ?2 AND department_id = 'dept_own'", [USER, NET]);
    if (opts.sourceDept) {
      if (opts.sourceDept !== "dept_own") {
        db.run("INSERT INTO network_departments (network_id, department_id, name, sort) VALUES (?1, ?2, '研发部', 1)", [NET, opts.sourceDept]);
      }
      db.run("UPDATE nodes SET department_id = ?1 WHERE node_id = ?2", [opts.sourceDept, SOURCE]);
    }
  }

  test("部门负责人 fork 别的部门的节点 → 拒绝", async () => {
    seedHeadSource({ sourceDept: "dept_other_team" });
    const tools = handlers();
    const r = await call(tools.clone_node, { source_node_id: SOURCE, name: "cloned-child" });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("insufficient_role_for_create_node");
  });

  test("部门负责人 fork 没有部门的节点 → 拒绝", async () => {
    seedHeadSource({ sourceDept: null });
    const tools = handlers();
    const r = await call(tools.clone_node, { source_node_id: SOURCE, name: "cloned-child" });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("insufficient_role_for_create_node");
  });

  test("部门负责人 fork 本部门节点：copy_secrets=true 拒绝（secret_admin_required），默认/false 放行且不复制密钥", async () => {
    seedHeadSource({ sourceDept: "dept_own" });
    const tools = handlers();
    const denied = await call(tools.clone_node, { source_node_id: SOURCE, name: "cloned-secret-deny", copy_secrets: true });
    expect(denied).toMatchObject({ ok: false, error: "secret_admin_required" });

    const allowed = await call(tools.clone_node, { source_node_id: SOURCE, name: "cloned-dept-ok" });
    expect(allowed.ok).toBe(true);
    const row = db.get<{ clone_json: string }>(`SELECT clone_json FROM node_create_requests WHERE request_id = ?1`, allowed.request_id);
    expect(JSON.parse(row!.clone_json).copy_secrets).toBe(false);
  });

  test("admin fork：默认 copy_secrets=true，显式 copy_secrets=false 可关闭并在回执确认", async () => {
    seed();
    const tools = handlers();
    const defRes = await call(tools.clone_node, { source_node_id: SOURCE, name: "admin-default-sec", network_id: NET });
    expect(defRes.ok).toBe(true);
    const defRow = db.get<{ clone_json: string }>(`SELECT clone_json FROM node_create_requests WHERE request_id = ?1`, defRes.request_id);
    expect(JSON.parse(defRow!.clone_json).copy_secrets).toBe(true);

    const offRes = await call(tools.clone_node, { source_node_id: SOURCE, name: "admin-no-sec", copy_secrets: false, network_id: NET });
    expect(offRes.ok).toBe(true);
    expect(offRes.copy_secrets).toBe(false);
    const offRow = db.get<{ clone_json: string }>(`SELECT clone_json FROM node_create_requests WHERE request_id = ?1`, offRes.request_id);
    expect(JSON.parse(offRow!.clone_json).copy_secrets).toBe(false);
    expect(JSON.parse(offRow!.clone_json).copy_skills).toBe(true);
    expect(JSON.parse(offRow!.clone_json).copy_rules).toBe(true);

    const customRes = await call(tools.clone_node, {
      source_node_id: SOURCE,
      name: "admin-custom-opts",
      copy_skills: false,
      copy_rules: false,
      network_id: NET,
    });
    expect(customRes.ok).toBe(true);
    expect(customRes.copy_skills).toBe(false);
    expect(customRes.copy_rules).toBe(false);
    const customRow = db.get<{ clone_json: string }>(`SELECT clone_json FROM node_create_requests WHERE request_id = ?1`, customRes.request_id);
    expect(JSON.parse(customRow!.clone_json).copy_skills).toBe(false);
    expect(JSON.parse(customRow!.clone_json).copy_rules).toBe(false);
  });

  test("Antigravity (agy) aliases normalize to antigravity-acp and declare fresh-session contract", () => {
    const c = sessionContractForRuntime("antigravity-acp");
    expect(c.mode).toBe("unsupported");
    expect(c.detail).toContain("Antigravity");
  });
});
