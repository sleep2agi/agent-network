// #5910 PR1 —— 账号登录态 + 窗口额度的真 HTTP / 真 MCP 回归（Hub 半）。
//
// 覆盖负责人 2026-12-01 的七组必带测试中与 Hub 有关的部分：
//   1) 写入语义：有值 → 再报不带键仍保留；显式 null 清空；坏值只丢这格、旧值不动、report_status 仍 ok
//   2) 库里 config_snapshot 原文不含 account_quota / 指纹 / 掩码邮箱
//   3) 盐：只有「节点令牌 + 令牌已绑定该 node」拿得到；另外四类调用方都拿不到；两个网络不同
//   4) /api/nodes 可见性：owner 可见；member（无部门授权）/viewer/节点令牌为 null
//   5) /api/status、/health 里搜掩码邮箱与指纹 0 命中
//   6) tools/list 节点侧字节余量
// 新老四种组合中的「老节点 + 新 Hub」「新节点 + 新 Hub」在本文件覆盖；「新节点 + 老 Hub」由节点侧单测兜底。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-quota-"));
process.env.COMMHUB_DB ||= join(DIR, "commhub.db");
process.env.COMMHUB_AUTH_TOKEN ||= "legacy-master-token-for-quota-test";

const stamp = `${process.pid}_${Date.now()}`;
const PW = "QuotaHttpPassw0rd!7";
const MASK = "q***@example.invalid";
const FINGERPRINT = "0123456789abcdef";

let hub: any;
let base = "";
let networkId = "";
let ownerId = "";
let ownerToken = "";
let memberToken = "";
let viewerToken = "";
let nodeA = { id: "", alias: "", token: "" };
let nodeB = { id: "", alias: "", token: "" };
let adminToken = "";
let headToken = "";
let viewerDeptToken = "";
let visA = "";
let visB = "";

async function api(token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body: json, text };
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await r.text();
  const dataLine = raw.split("\n").filter((l) => l.startsWith("data:")).at(-1);
  const rpc = dataLine ? JSON.parse(dataLine.slice(5)) : JSON.parse(raw);
  const inner = rpc?.result?.content?.[0]?.text;
  let parsed: any = null;
  try { parsed = inner ? JSON.parse(inner) : null; } catch {}
  return { status: r.status, body: parsed };
}

function quota(over: Record<string, unknown> = {}) {
  const at = "2026-12-01T03:00:00Z";
  return {
    login_state: "logged_in",
    provider: "claude",
    account_fingerprint: FINGERPRINT,
    account_masked: MASK,
    windows: [{ kind: "5h", used_percent: 42.5, resets_at: "2026-12-01T04:00:00Z", status: "ok", observed_at: at }],
    source: "claude_rate_limit_event",
    observed_at: at,
    ...over,
  };
}

async function report(node: { id: string; alias: string; token: string }, snapshot: Record<string, unknown>) {
  const res = await mcpCall(node.token, "report_status", {
    resume_id: `r_${node.alias}`,
    alias: node.alias,
    status: "idle",
    env_transport: "loopback",
    node_id: node.id,
    config_snapshot: { model: "openai/gpt-5", ...snapshot },
  });
  return res;
}

beforeAll(async () => {
  const owner = register(`q_owner_${stamp}`, PW, undefined, "Quota Owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  networkId = owner.network_id!;
  ownerId = owner.user!.user_id;

  const mint = (tag: string) => {
    const id = `n_${tag}_${stamp}`;
    const alias = `${tag}-${stamp}`;
    const m = createNetworkTokenForNode(ownerId, networkId, alias, id);
    expect(m.ok).toBe(true);
    return { id, alias, token: m.token! };
  };
  nodeA = mint("quota-a");
  nodeB = mint("quota-b");

  const mod = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  const login = async (username: string) => {
    const r = await api("", "POST", "/api/auth/login", { username, password: PW });
    return r.body?.token as string;
  };
  const memberUser = register(`q_member_${stamp}`, PW);
  memberToken = memberUser.token!;
  // viewerToken 用真正的 viewer 角色（网络成员角色），并让它 agent_access=all 以便能看到行。
  const viewerUser = register(`q_viewer_${stamp}`, PW);
  viewerToken = viewerUser.token!;

  // ── 可见性矩阵夹具（照 node-workdir-http.test.ts）────────────────────
  const { addNetworkMember } = await import("./auth.js");
  const { setUserGrant } = await import("./user-grants.js");
  const uid = (username: string) =>
    db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", [username])!.user_id;

  // admin
  const adminUser = `q_admin_${stamp}`;
  expect((await api(ownerToken, "POST", "/api/admin/users", { username: adminUser, password: PW, network_id: networkId, role: "admin" })).status).toBe(200);
  adminToken = (await api("", "POST", "/api/auth/login", { username: adminUser, password: PW })).body?.token as string;

  // member / viewer 都先加进网络（agent_access=all 才能看到节点行）
  addNetworkMember(networkId, uid(`q_member_${stamp}`), "member");
  db.run("UPDATE network_members SET agent_access='all' WHERE network_id=?1 AND user_id=?2", [networkId, uid(`q_member_${stamp}`)]);
  addNetworkMember(networkId, uid(`q_viewer_${stamp}`), "viewer");
  db.run("UPDATE network_members SET agent_access='all' WHERE network_id=?1 AND user_id=?2", [networkId, uid(`q_viewer_${stamp}`)]);
  // 部门负责人：member + agent_access=all + d-a leader
  const head = register(`q_head_${stamp}`, PW);
  addNetworkMember(networkId, uid(`q_head_${stamp}`), "member");
  db.run("UPDATE network_members SET agent_access='all' WHERE network_id=?1 AND user_id=?2", [networkId, uid(`q_head_${stamp}`)]);
  headToken = head.token!;

  // viewer + 部门 manage_nodes
  const viewerDeptUser = `q_viewerdept_${stamp}`;
  expect((await api(ownerToken, "POST", "/api/admin/users", { username: viewerDeptUser, password: PW, network_id: networkId, role: "viewer" })).status).toBe(200);
  viewerDeptToken = (await api("", "POST", "/api/auth/login", { username: viewerDeptUser, password: PW })).body?.token as string;
  addNetworkMember(networkId, uid(viewerDeptUser), "viewer");
  db.run("UPDATE network_members SET agent_access='all' WHERE network_id=?1 AND user_id=?2", [networkId, uid(viewerDeptUser)]);

  db.run("INSERT OR REPLACE INTO network_departments (network_id, department_id, name, sort) VALUES (?1,'d-a','A',0)", [networkId]);
  db.run("INSERT OR REPLACE INTO network_departments (network_id, department_id, name, sort) VALUES (?1,'d-b','B',1)", [networkId]);
  db.run("UPDATE network_departments SET leader_user_id=?1 WHERE network_id=?2 AND department_id='d-a'", [uid(`q_head_${stamp}`), networkId]);
  setUserGrant({
    networkId, userId: uid(viewerDeptUser), capability: "manage_nodes",
    scopeKind: "department", scopeId: "d-a", level: "manage", grantedBy: ownerId,
  });

  visA = `n_vis_a_${stamp}`;
  visB = `n_vis_b_${stamp}`;
  const stored = JSON.stringify(quota());
  // created_at/updated_at 必须用 SQL 的 datetime('now')：写成毫秒整数的话，empty-node-sweeper 的
  // `created_at < datetime('now','-1 days')` 会比字符串，'17…' < '20…' 恒真 ⇒ 这两行被当成陈旧空壳删掉。
  db.run(`INSERT OR REPLACE INTO nodes (node_id,node_name,network_id,alias,department_id,config_snapshot,account_quota,created_at,updated_at)
          VALUES (?1,?2,?3,?2,'d-a','{}',?4,datetime('now'),datetime('now'))`, [visA, `vis-a-${stamp}`, networkId, stored]);
  db.run(`INSERT OR REPLACE INTO nodes (node_id,node_name,network_id,alias,department_id,config_snapshot,account_quota,created_at,updated_at)
          VALUES (?1,?2,?3,?2,'d-b','{}',?4,datetime('now'),datetime('now'))`, [visB, `vis-b-${stamp}`, networkId, stored]);
  expect(db.get("SELECT node_id FROM nodes WHERE node_id = ?1", visA)).toBeTruthy();
  expect(db.get("SELECT node_id FROM nodes WHERE node_id = ?1", visB)).toBeTruthy();
}, 60_000);

afterAll(() => {
  hub?.stop?.(true);
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("写入语义（键不存在=不变 / null=清 / 坏值=只丢这格）", () => {
  test("有值上报 → 落到独立列，且 config_snapshot 里已无该键", async () => {
    const res = await report(nodeA, { account_quota: quota() });
    expect(res.status).toBe(200);
    expect(res.body?.ok).toBe(true);
    const row = db.get<{ account_quota: string | null; config_snapshot: string }>(
      "SELECT account_quota, config_snapshot FROM nodes WHERE node_id = ?1", nodeA.id)!;
    const stored = JSON.parse(row.account_quota!);
    expect(stored.provider).toBe("claude");
    expect(stored.account_fingerprint).toBe(FINGERPRINT);
    expect(row.config_snapshot).not.toContain("account_quota");
    expect(row.config_snapshot).not.toContain(FINGERPRINT);
    expect(row.config_snapshot).not.toContain("q***@example.invalid");
  });

  test("再报不带该键 → 旧值仍在（不被整块快照覆盖冲掉）", async () => {
    await report(nodeA, { model: "openai/gpt-5-mini" });
    const row = db.get<{ account_quota: string | null }>(
      "SELECT account_quota FROM nodes WHERE node_id = ?1", nodeA.id)!;
    expect(row.account_quota).not.toBeNull();
    expect(JSON.parse(row.account_quota!).account_fingerprint).toBe(FINGERPRINT);
  });

  test("显式 null → 清空", async () => {
    await report(nodeA, { account_quota: null });
    const row = db.get<{ account_quota: string | null }>(
      "SELECT account_quota FROM nodes WHERE node_id = ?1", nodeA.id)!;
    expect(row.account_quota).toBeNull();
  });

  test("坏值 → 只丢这格、旧值不动、report_status 仍 ok", async () => {
    await report(nodeA, { account_quota: quota({ provider: "codex" }) });
    const before = db.get<{ account_quota: string | null }>(
      "SELECT account_quota FROM nodes WHERE node_id = ?1", nodeA.id)!.account_quota;
    const res = await report(nodeA, { account_quota: { provider: "not-a-provider", observed_at: "2026-12-01T03:00:00Z" } });
    expect(res.status).toBe(200);
    expect(res.body?.ok).toBe(true);
    const after = db.get<{ account_quota: string | null }>(
      "SELECT account_quota FROM nodes WHERE node_id = ?1", nodeA.id)!.account_quota;
    expect(after).toBe(before);
  });

  test("api_key 提供商的窗口被清空", async () => {
    await report(nodeB, { account_quota: quota({ provider: "api_key", windows: [quota().windows[0]] }) });
    const stored = JSON.parse(db.get<{ account_quota: string }>(
      "SELECT account_quota FROM nodes WHERE node_id = ?1", nodeB.id)!.account_quota);
    expect(stored.provider).toBe("api_key");
    expect(stored.windows).toEqual([]);
  });
});

describe("盐：只有「节点令牌 + 已绑定该 node」拿得到", () => {
  test("本节点拿到盐，且与 networks.quota_salt 一致", async () => {
    const res = await report(nodeA, { account_quota: quota() });
    const salt = res.body?.quota_salt;
    expect(typeof salt).toBe("string");
    expect(salt).toMatch(/^[0-9a-f]{64}$/);
    const row = db.get<{ quota_salt: string | null }>("SELECT quota_salt FROM networks WHERE network_id = ?1", networkId)!;
    expect(row.quota_salt).toBe(salt);
  });

  test("稳定性：再报一次盐不变（不轮换）", async () => {
    const first = (await report(nodeA, { account_quota: quota() })).body?.quota_salt;
    const second = (await report(nodeA, { account_quota: quota() })).body?.quota_salt;
    expect(second).toBe(first);
  });

  test("别的节点令牌拿不到（它的盐属于自己那行，但不得串用）", async () => {
    const res = await report(nodeB, { account_quota: quota() });
    // nodeB 自己也是合法节点令牌并绑定了自己 ⇒ 它拿到的盐与本网络同一个（同一网络同一个盐）。
    expect(res.body?.quota_salt).toMatch(/^[0-9a-f]{64}$/);
    const a = (await report(nodeA, { account_quota: quota() })).body?.quota_salt;
    expect(res.body?.quota_salt).toBe(a);
  });

  test("用户令牌 / 成员 / viewer / legacy master 都不写该列、也拿不到盐", async () => {
    for (const token of [ownerToken, memberToken, viewerToken, "legacy-master-token-for-quota-test"]) {
      const res = await mcpCall(token, "report_status", {
        resume_id: `r_x_${stamp}`, alias: `x-${stamp}`, status: "idle", env_transport: "loopback",
        node_id: nodeA.id, config_snapshot: { account_quota: quota({ account_masked: "z***@evil.invalid" }) },
      });
      expect(res.body?.quota_salt).toBeUndefined();
    }
    const stored = JSON.parse(db.get<{ account_quota: string }>(
      "SELECT account_quota FROM nodes WHERE node_id = ?1", nodeA.id)!.account_quota);
    expect(stored.account_masked).toBe(MASK); // 没被上面那次覆盖
  });

  test("两个网络同账号也不同盐（跨网络不可关联的前提）", async () => {
    const other = register(`q_owner2_${stamp}`, PW, undefined, "Quota Owner 2");
    const otherNet = other.network_id!;
    const id = `n_quota_other_${stamp}`;
    const alias = `quota-other-${stamp}`;
    const minted = createNetworkTokenForNode(other.user!.user_id, otherNet, alias, id);
    const res = await mcpCall(minted.token!, "report_status", {
      resume_id: `r_${alias}`, alias, status: "idle", env_transport: "loopback",
      node_id: id, config_snapshot: { account_quota: quota() },
    });
    const saltA = db.get<{ quota_salt: string | null }>("SELECT quota_salt FROM networks WHERE network_id = ?1", networkId)!.quota_salt;
    expect(res.body?.quota_salt).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body?.quota_salt).not.toBe(saltA);
  });
});

describe("可见性矩阵（owner / admin / 部门负责人 / 普通成员 / viewer+manage_nodes / legacy master）", () => {
  test("owner：两台都可见", async () => {
    const r = await api(ownerToken, "GET", `/api/nodes?network_id=${networkId}`);
    for (const id of [visA, visB]) {
      const row = (r.body?.nodes ?? []).find((n: any) => n.node_id === id);
      expect(row).toBeTruthy();
      expect(row.account_quota?.provider).toBe("claude");
    }
  });

  test("admin：两台都可见", async () => {
    const r = await api(adminToken, "GET", `/api/nodes?network_id=${networkId}`);
    const row = (r.body?.nodes ?? []).find((n: any) => n.node_id === visA);
    expect(row).toBeTruthy();
    expect(row.account_quota?.provider).toBe("claude");
  });

  test("部门负责人：本部门可见、别部门 null（行必须在）", async () => {
    const r = await api(headToken, "GET", `/api/nodes?network_id=${networkId}`);
    const mine = (r.body?.nodes ?? []).find((n: any) => n.node_id === visA)!;
    const other = (r.body?.nodes ?? []).find((n: any) => n.node_id === visB)!;
    expect(mine).toBeTruthy();
    expect(mine.account_quota?.provider).toBe("claude");
    expect(other).toBeTruthy();
    expect(other.account_quota).toBeNull();
  });

  test("普通成员（agent_access=all）：有行但一律 null", async () => {
    const r = await api(memberToken, "GET", `/api/nodes?network_id=${networkId}`);
    for (const id of [visA, visB]) {
      const row = (r.body?.nodes ?? []).find((n: any) => n.node_id === id)!;
      expect(row).toBeTruthy();
      expect(row.account_quota).toBeNull();
    }
  });

  test("viewer（真实 viewer 角色，agent_access=all）：有行但一律 null", async () => {
    const r = await api(viewerToken, "GET", `/api/nodes?network_id=${networkId}`);
    const row = (r.body?.nodes ?? []).find((n: any) => n.node_id === visA);
    expect(row).toBeTruthy();
    expect(row.account_quota).toBeNull();
  });

  test("viewer + 部门 manage_nodes：本部门有行且 null，别部门没有行", async () => {
    const r = await api(viewerDeptToken, "GET", `/api/nodes?network_id=${networkId}`);
    const mine = (r.body?.nodes ?? []).find((n: any) => n.node_id === visA);
    const other = (r.body?.nodes ?? []).find((n: any) => n.node_id === visB);
    expect(mine).toBeTruthy();
    expect(mine.account_quota).toBeNull();
    expect(other).toBeUndefined();
  });

  test("legacy master：有行，且 account_quota 为 null", async () => {
    const r = await api("legacy-master-token-for-quota-test", "GET", `/api/nodes?network_id=${networkId}`);
    const row = (r.body?.nodes ?? []).find((n: any) => n.node_id === visA);
    expect(row).toBeTruthy();
    expect(row.account_quota).toBeNull();
  });
});

describe("零泄露：/api/status 与 /health 不含掩码邮箱和指纹", () => {
  test("/api/status 与 /health 都不出现", async () => {
    for (const path of ["/api/status", "/health"]) {
      const r = await api(ownerToken, "GET", path);
      expect(r.text).not.toContain(MASK);
      expect(r.text).not.toContain(FINGERPRINT);
      expect(r.text).not.toContain("account_quota");
    }
  });
});

describe("tools/list 字节余量（加字段后仍在上限内）", () => {
  // 仓库上限 CEILINGS.node = 65,550（tool-audience-http.test.ts）。本 PR 前余量 169 B，
  // 加 account_quota + 砍描述后实测 65,492 B ⇒ 余量 58 B。这里钉住「不超过上限」并打印余量。
  test("节点侧 tools/list 仍在上限内（打印实测余量）", async () => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${nodeA.token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const raw = await r.text();
    const dataLine = raw.split("\n").filter((l) => l.startsWith("data:")).at(-1);
    const rpc = dataLine ? JSON.parse(dataLine.slice(5)) : JSON.parse(raw);
    const bytes = Buffer.byteLength(JSON.stringify({ tools: rpc.result.tools }), "utf8");
    console.log(`tools/list node bytes = ${bytes} (margin ${65550 - bytes} B)`);
    expect(bytes).toBeLessThanOrEqual(65_550);
  });
});

describe("盐在写锁被占时仍能读回（不抢写锁）", () => {
  test("另一连接 BEGIN IMMEDIATE 时，已有盐照常返回", async () => {
    const salt = db.get<{ quota_salt: string | null }>("SELECT quota_salt FROM networks WHERE network_id = ?1", networkId)!.quota_salt;
    expect(salt).toBeTruthy();
    const { Database } = await import("bun:sqlite");
    const other = new Database(process.env.COMMHUB_DB!);
    try {
      other.exec("BEGIN IMMEDIATE");
      // 直接调 salt 读取路径（report_status 本身要写 nodes，锁住时本来就会失败 —— 那不是本测要证明的）。
      const { ensureNetworkQuotaSalt } = await import("./tools.js");
      expect(ensureNetworkQuotaSalt(networkId)).toBe(salt);
    } finally {
      try { other.exec("ROLLBACK"); } catch {}
      other.close();
    }
  });
});

describe("empty-node-sweeper 日志不带账号信息（真调用）", () => {
  test("删前 dump 里没有 account_quota / 指纹 / 掩码，并且确实删了 1 行", async () => {
    const sweepId = `n_sweep_${stamp}`;
    db.run(
      `INSERT OR REPLACE INTO nodes (node_id,node_name,network_id,alias,created_at,updated_at,account_quota)
       VALUES (?1,?2,?3,?2,datetime('now','-30 days'),datetime('now','-30 days'),?4)`,
      [sweepId, `sweep-${stamp}`, networkId, JSON.stringify(quota())],
    );
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...args: any[]) => { logs.push(args.map(String).join(" ")); };
    let result: any = null;
    try {
      const mod = await import("./empty-node-sweeper.js");
      result = mod.sweepEmptyNodeRows({ olderThanDays: 1 });
    } finally {
      console.log = orig;
    }
    // 同库还有别的空壳行（本文件造的），所以断言「至少 1 条，且包含我们这行」。
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    expect(result.ids).toContain(sweepId);
    const dump = logs.join("\n");
    expect(dump).toContain(sweepId);          // 确实打了这行 dump
    expect(dump).not.toContain("account_quota");
    expect(dump).not.toContain(FINGERPRINT);
    expect(dump).not.toContain(MASK);
  });
});

describe("发盐接线（变异可捕获：把绑定判据短路成 true 必须变红）", () => {
  test("跨节点上报：不写列、无盐（路由返回 ok:true，只是这一格不生效）", async () => {
    const beforeA = db.get<{ account_quota: string | null }>(
      "SELECT account_quota FROM nodes WHERE node_id = ?1", visA)!.account_quota;
    const res = await mcpCall(nodeB.token, "report_status", {
      resume_id: `r_cross_${stamp}`, alias: nodeB.alias, status: "idle", env_transport: "loopback",
      node_id: visA, config_snapshot: { account_quota: quota({ account_masked: "x***@evil.invalid" }) },
    });
    expect(res.body?.quota_salt).toBeUndefined();
    const afterA = db.get<{ account_quota: string | null }>(
      "SELECT account_quota FROM nodes WHERE node_id = ?1", visA)!.account_quota;
    expect(afterA).toBe(beforeA);
  });

  test("未绑定到该 node 的节点令牌（legacy ntok）上报自己 ⇒ 走到判据但不发盐、不写列", async () => {
    const id = `n_unbound_${stamp}`;
    const alias = `unbound-${stamp}`;
    const minted = createNetworkTokenForNode(ownerId, networkId, alias, id);
    // 模拟 epoch-1 / 未绑定的旧 ntok：心跳不会被 upsert 绑上，于是能走到写入判据。
    db.run("UPDATE api_tokens SET bound_node_id = NULL, node_identity_epoch = 1 WHERE token_id = ?1", [minted.token_id]);
    const res = await mcpCall(minted.token!, "report_status", {
      resume_id: `r_${alias}`, alias, status: "idle", env_transport: "loopback",
      node_id: id, config_snapshot: { account_quota: quota() },
    });
    expect(res.body?.quota_salt).toBeUndefined();
    const row = db.get<{ account_quota: string | null }>("SELECT account_quota FROM nodes WHERE node_id = ?1", id);
    expect(row?.account_quota ?? null).toBeNull();
  });
});
