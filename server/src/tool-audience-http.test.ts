// #478 —— tools/list 按调用者给(tool-audience.ts)。钉住:
//   1. 每个注册的工具都在 TOOL_AUDIENCE 里归了类(新工具忘了归类 → 红),表里也没有已经不存在的工具;
//   2. 兼容回放:对每种调用者(节点:正常 / 只读 / 受限 / enforce 开关;人:owner / member / viewer),把每个工具都真调一次 ——
//      今天调得通的(不是那几种「不看参数就拒」的错误),一定还在它的列表里(协议工具在 opt-in 的列表里);
//      列表里藏起来的,调用一定回那几种拒绝之一。tools/call 不受影响(只滤列表)。
//   3. 每种角色的 tools/list 字节数(打印 before / after),各有上限(#476 的总上限仍管「全部工具」)。
// 跑法:cd server && COMMHUB_DB=/tmp/x.db bun test src/tool-audience-http.test.ts(PG 在 tests/test2123-hub-postgres-ladder 里注册)
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { register, createNetworkTokenForNode } from "./auth.js";
import { db } from "./db.js";
import { TOOL_AUDIENCE } from "./tool-audience.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-tool-audience-"));
let BASE = "";
let hub: any = null;
const PW = "ToolAudiencePassw0rd!x";
let NET = "";
const T: Record<string, string> = {};

/** 处理函数里「不看参数就拒」的错误码(用户令牌调节点工具 / 节点令牌调人的工具 / #487 的拒绝)。 */
const REFUSALS = new Set(["network_token_required", "node_token_required", "caller_not_a_daemon", "user_token_required", "node_token_cannot_browse_files", "node_token_cannot_read_logs", "node_permission_denied"]);

async function rpc(token: string, method: string, params: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const raw = await res.text();
  const line = raw.split("\n").filter(x => x.startsWith("data:")).at(-1);
  return { json: line ? JSON.parse(line.slice(5)) : JSON.parse(raw), bytes: 0 };
}
async function listTools(token: string, all = false): Promise<{ names: string[]; bytes: number; tools: any[] }> {
  const { json } = await rpc(token, "tools/list", {}, all ? { "X-Anet-Tools": "all" } : {});
  const tools = json.result.tools as any[];
  return { names: tools.map(t => t.name), bytes: Buffer.byteLength(JSON.stringify({ tools }), "utf8"), tools };
}

// 参数:按 inputSchema 生成;名字认得的用真值;schema 有格式要求的给合法值(不给 → -32602,测试会让你补)。
const OVERRIDES: Record<string, Record<string, unknown>> = {
  get_skill: { skill_id: "skill_probe" },
  review_skill: { skill_id: "skill_probe" },
  mark_tasks_runtime_submitted: { task_ids: ["task_probe"] },
  mark_tasks_consumed: { task_ids: ["task_probe"] },
  upsert_network_secret: { key: "PROBE_KEY" },
  update_provider: { provider_id: "prov_probe" },
  schedule_batch_interval: { schedule_ids: ["sched_probe"], every_seconds: 60 },
  select_opencode_session_model: { session_id: "ses_probe", model: { providerID: "stub", id: "model" } },
};
function fill(schema: any, key: string, ctx: Record<string, unknown>): unknown {
  if (!schema) return "probe";
  if (ctx[key] !== undefined) return ctx[key];
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return fill(schema.anyOf.find((s: any) => s.type !== "null") ?? schema.anyOf[0], key, ctx);
  const t = Array.isArray(schema.type) ? schema.type.find((x: string) => x !== "null") : schema.type;
  if (t === "string") return schema.minLength && schema.minLength > 5 ? "p".repeat(schema.minLength) : "probe";
  if (t === "integer" || t === "number") return schema.minimum ?? 1;
  if (t === "boolean") return false;
  if (t === "array") return [];
  if (t === "object") { const o: Record<string, unknown> = {}; for (const k of schema.required ?? []) o[k] = fill(schema.properties?.[k], k, ctx); return o; }
  return "probe";
}
let ALL_TOOLS: any[] = [];
const argsFor = (tool: any) => ({ ...(fill(tool.inputSchema, "", { network_id: NET, alias: "probe-victim", new_alias: "probe-victim", node_id: "node_ta_victim" }) as object), ...(OVERRIDES[tool.name] ?? {}) });
async function callOutcome(token: string, tool: any): Promise<{ refused: boolean; schema: boolean; code: string }> {
  const { json } = await rpc(token, "tools/call", { name: tool.name, arguments: argsFor(tool) });
  if (json.error) return { refused: false, schema: json.error.code === -32602, code: `rpc:${json.error.code}` };
  const text = String(json.result?.content?.[0]?.text ?? "");
  if (/^MCP error -32602/.test(text)) return { refused: false, schema: true, code: "schema" };
  let body: any = null;
  try { body = JSON.parse(text); } catch {}
  const code = body && body.ok === false ? String(body.error) : "ok";
  // 受限成员的闸(agent_access_restricted)跑在处理函数前面,看传的 network_id;对节点 / 协议工具,处理函数后面还有一道
  // 不看参数的 network_token_required(用户令牌换哪个网络都过不去),所以这时它也算拒。对「两边都能用」的工具不算。
  const masked = code === "agent_access_restricted" && (TOOL_AUDIENCE[tool.name] === "node" || TOOL_AUDIENCE[tool.name] === "protocol");
  return { refused: REFUSALS.has(code) || masked, schema: false, code };
}

beforeAll(async () => {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
  process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
  process.env.HOST = "127.0.0.1";
  delete process.env.COMMHUB_NODE_PERMISSIONS;
  const owner = register(`ta_owner_${Date.now()}`, PW, undefined, "Owner");
  NET = owner.network_id!;
  T.owner = owner.token!;
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;
  const mk = async (k: string, role: string) => {
    const username = `ta_${k}_${Date.now()}`;
    await fetch(`${BASE}/api/admin/users`, { method: "POST", headers: { Authorization: `Bearer ${T.owner}`, "Content-Type": "application/json" }, body: JSON.stringify({ username, password: PW, network_id: NET, role }) });
    T[k] = (await (await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: PW }) })).json()).token;
  };
  await mk("member", "member");
  await mk("viewer", "viewer");
  for (const mode of ["normal", "readonly", "restricted"]) {
    T[`node_${mode}`] = createNetworkTokenForNode(owner.user!.user_id, NET, `ta-${mode}`, `node_ta_${mode}`).token!;
    db.run("UPDATE nodes SET permission_mode = ?1 WHERE node_id = ?2", [mode, `node_ta_${mode}`]);
  }
  createNetworkTokenForNode(owner.user!.user_id, NET, "probe-victim", "node_ta_victim");
  // 没有身份的调用者 = 不过滤:用 owner 的「全部」作为全集(owner 是用户令牌,协议工具对它不列;全集取并集)。
  const a = await listTools(T.node_normal, true);
  const b = await listTools(T.owner);
  const byName = new Map([...a.tools, ...b.tools].map(t => [t.name, t]));
  ALL_TOOLS = [...byName.values()];
}, 60_000);

afterAll(() => {
  delete process.env.COMMHUB_NODE_PERMISSIONS;
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("every tool is classified", () => {
  test("registry == TOOL_AUDIENCE (no unclassified tool, no stale entry)", async () => {
    const registered = ALL_TOOLS.map(t => t.name).sort();
    expect(registered.length).toBeGreaterThan(70);
    expect(registered.filter(n => !TOOL_AUDIENCE[n])).toEqual([]);
    expect(Object.keys(TOOL_AUDIENCE).filter(n => !registered.includes(n))).toEqual([]);
  });
});

test("create_node source_ref fails MCP validation without minting or enqueueing", async () => {
  const count = (table: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n;
  const before = [count("node_create_requests"), count("api_tokens")];
  const base = { daemon_node_id: "daemon_source_fixture", network_id: NET,
    node_spec: { name: "source-fixture", runtime: "opencode-cli" } };
  for (const source_ref of ["src_fixture", null, "", {}]) {
    for (const args of [{ ...base, source_ref }, { ...base, node_spec: { ...base.node_spec, source_ref } }]) {
      const { json } = await rpc(T.owner, "tools/call", { name: "create_node", arguments: args });
      const text = String(json.result?.content?.[0]?.text ?? "");
      expect(json.error?.code === -32602 || /^MCP error -32602/.test(text)).toBe(true);
    }
  }
  expect([count("node_create_requests"), count("api_tokens")]).toEqual(before);
  const ordinary = await rpc(T.owner, "tools/call", { name: "create_node", arguments: base });
  expect(JSON.parse(ordinary.json.result.content[0].text).error).toBe("daemon_not_found");
});

describe("compat replay: nothing callable today disappears from the list", () => {
  const cases: Array<[string, string, string | null]> = [
    ["node (normal, log)", "node_normal", null], ["node (readonly)", "node_readonly", null], ["node (restricted)", "node_restricted", null],
    ["node (normal, enforce)", "node_normal", "enforce"], ["owner", "owner", null], ["member", "member", null], ["viewer", "viewer", null],
  ];
  for (const [label, key, flag] of cases) {
    test(label, async () => {
      if (flag) process.env.COMMHUB_NODE_PERMISSIONS = flag; else delete process.env.COMMHUB_NODE_PERMISSIONS;
      try {
        const isNode = key.startsWith("node_");
        const listed = new Set((await listTools(T[key], isNode)).names);
        // 「调得通 ⇒ 列着」,等价于「藏起来的 ⇒ 一定是那几种拒绝」。
        const lost: string[] = [], schema: string[] = [];
        for (const tool of ALL_TOOLS) {
          const out = await callOutcome(T[key], tool);
          if (out.schema) schema.push(tool.name);
          if (!out.refused && !listed.has(tool.name)) lost.push(`${tool.name}(${out.code})`);
        }
        expect(schema).toEqual([]); // 每个工具都真跑到了处理函数(否则判不出能不能用)
        expect(lost).toEqual([]);
      } finally { delete process.env.COMMHUB_NODE_PERMISSIONS; }
    }, 120_000);
  }
});

describe("what each caller sees", () => {
  test("node: no human-only tools; protocol tools only with X-Anet-Tools: all; user: no node / protocol tools", async () => {
    const node = new Set((await listTools(T.node_normal)).names);
    const nodeAll = new Set((await listTools(T.node_normal, true)).names);
    const user = new Set((await listTools(T.owner)).names);
    for (const [name, a] of Object.entries(TOOL_AUDIENCE)) {
      // broadcast：节点默认不列（broadcast_not_granted），主人放开后才列。
      const nodeDefaultHidden = name === "broadcast";
      expect([name, node.has(name)]).toEqual([name, !nodeDefaultHidden && (a === "both" || a === "node")]);
      expect([name, nodeAll.has(name)]).toEqual([name, !nodeDefaultHidden && a !== "user"]);
      expect([name, user.has(name)]).toEqual([name, a === "both" || a === "user"]);
    }
    // ?tools=all is the same switch for clients that cannot set headers
    const viaQuery = await fetch(`${BASE}/mcp?tools=all`, { method: "POST", headers: { Authorization: `Bearer ${T.node_normal}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    const raw = await viaQuery.text();
    const parsed = JSON.parse(raw.split("\n").filter(x => x.startsWith("data:")).at(-1)!.slice(5));
    expect(parsed.result.tools.length).toBe(nodeAll.size);
  });

  test("node modes: readonly / restricted drop broadcast + node writes + human-only; enforce drops human-only for normal nodes", async () => {
    const ro = new Set((await listTools(T.node_readonly)).names);
    for (const n of ["broadcast", "update_node_config", "create_node", "clone_node", "upsert_provider"]) expect([n, ro.has(n)]).toEqual([n, false]);
    for (const n of ["send_task", "requirements_update", "report_status", "get_all_status"]) expect([n, ro.has(n)]).toEqual([n, true]); // 看参数才拒的照列
    expect(new Set((await listTools(T.node_normal)).names).has("upsert_provider")).toBe(true); // log 模式:调得通,照列
    process.env.COMMHUB_NODE_PERMISSIONS = "enforce";
    try { expect(new Set((await listTools(T.node_normal)).names).has("upsert_provider")).toBe(false); } finally { delete process.env.COMMHUB_NODE_PERMISSIONS; }
  });

  test("a hidden tool still answers tools/call exactly as before (only the list changes)", async () => {
    const p = await rpc(T.node_normal, "tools/call", { name: "projects_create", arguments: { network_id: NET, name: "示例项目" } });
    expect(JSON.parse(p.json.result.content[0].text).error).toBe("user_token_required");
    const r = await rpc(T.owner, "tools/call", { name: "report_status", arguments: argsFor(ALL_TOOLS.find(t => t.name === "report_status")) });
    expect(JSON.parse(r.json.result.content[0].text).error).toBe("network_token_required");
    const g = await rpc(T.node_normal, "tools/call", { name: "get_config_update", arguments: {} });
    expect(JSON.parse(g.json.result.content[0].text).ok).toBe(true); // 协议工具默认不列,但照常能调
  });
});

describe("bytes per role (#476 ceilings stay meaningful per role)", () => {
  // 全部工具(= 改动前每个调用者拿到的)71–72 KB;改动后按角色。改数字时在 PR 里写为什么。
  // 量出来(#478 合入时):全部 74 个工具 71,559 B;节点 52 个 57,632 B(−19%);人 56 个 54,780 B(−23%)。留 ~1.5 KB 余量。
  // Board #625 adds 2 human tools + 2 hidden daemon protocol tools. Measured:
  // all 78 / 73,969 B; user 58 / 56,615 B; node remains 52 / 58,320 B.
  // Board #733 adds 7 node-only schedule_* tools (user list unchanged). Measured before → after on the same run:
  // node 52 / 58,836 B → 59 / 61,607 B (+2,771 B, ~396 B per tool of which ~180 B is SDK per-tool overhead —
  // $schema + execution — after trimming schemas to bare field names; values are validated server-side);
  // all 78 / 74,485 B → 85 / 77,256 B; user 58 / 56,834 B → 58 / 56,834 B. main had 164 B node headroom left,
  // so any new node tool needs this; ceilings keep the same ~400–750 B margin.
  // Review follow-up: descriptions / schemas cut further → node 59 / 61,100 B, all 85 / 76,749 B (−507 B each),
  // leaving ≥ 700 B node margin even with #2488 (+116 B) merged.
  // Board #822 adds confirmed fork fields, not tools. Same-image main 102dd0f2 → candidate:
  // all 87 / 77,646 B → 78,976 B (+1,330); node 61 / 61,986 B → 62,368 B (+382);
  // user 58 / 56,950 B → 57,163 B (+213). start_node adds 213 B, report_status 169 B;
  // hidden pull/ack schemas account for the remaining 948 B. Keep strict receipt validation
  // and unchanged audiences; budget only this measured addition (~130/520 B node/all margin).
  // Board #654 adds report_status adoption_candidates (node-only schema, no new tool).
  // Same tree, field removed → restored: all 87 / 79,078 B → 79,591 B (+513);
  // node 61 / 62,433 B → 62,946 B (+513); user 58 / 57,228 B unchanged
  // (report_status is not on the user list). Budget only this measured addition
  // (~154/509 B node/all margin).
  // #906 plus Hub #938 clone_node (all 91 / 81,228 B; node 62 / 63,281 B;
  // user 60 / 58,169 B). OpenCode V2 catalog adds 2 user tools and 2 protocol
  // tools. Measured on this combined tree: all 95 / 85,069 B; node 62 / 63,281 B
  // unchanged (protocol tools stay off the node list); user 62 / 59,409 B.
  // Ceilings keep about 400 B and nothing else.
  // #1894（2026-10-23）：新增一个 `departments` MCP 工具（list/create/update/delete/
  // assign_agent 合并成一个，尽量小）。实测 node 64,112 B / user 60,117 B，比原上限
  // 分别高 412 / 279 B —— 这是有意的功能增长（组织架构可由 Agent 直接调），不是文案偷偷变长。
  // 留约 400 B 余量；再要加工具时请先合并动作或砍描述，别连续抬上限。
  // #2204（2026-10-25）：标签管理给 MCP。为了**不抬上限**，做了两件事：
  //   ① 合并成一个工具 `requirement_tags`（action 分派 list/rename/merge/delete/color/reparent），
  //      而不是 list + op 两个（照 #1894 `departments` 的先例）；
  //   ② 砍掉一批冗长描述里重复的解释性从句（每条约 20–100 B，信息点全部保留）。
  // 实测（含新工具）：all 97 / 86,020 B；node 64 / 64,464 B；user 64 / 59,680 B —— 三个上限**一个都没动**。
  // 下次再加工具，请先合并动作或砍描述，不要直接改这三个数。
  //
  // #3294（2026-10-31）：report_status 新增 `build_commit`（节点侧的字节标识）。
  // 第一次跑就撞上限：node 64,540 > 64,500（+40 B，全部来自那一句 describe）。
  // 按上面那条规矩**不抬上限**，把描述从
  //   "Build commit (hex, 7–40), from the packaged build-info.json"（63 字符）
  // 压到 "Build commit (hex)"（19 字符）⇒ node 64,497 B，余量 **3 B**。
  // ⚠️ 3 B 不是「刚好」，是**陷阱**：下一个人加一个字段名就会撞墙，而这条测试的失败会
  //    读成「谁又把描述写长了」。所以下面把余量打出来，余量低于 100 B 时大声说一句。
  // 2026-11-14:create_node 新增 department_id(新节点归哪个部门)。all 先撞墙 86,534 > 86,500(+34 B)。
  // 照规矩**不抬上限**:去掉工具描述末尾的 RFC / issue 编号(RFC-024/026/027/028、app#225、Hub #938,共 13 处,
  // 调用方用不上这些编号,上下文都在代码注释里),clone_node 描述顺手压短 —— 合计约 −156 B。
  // 2026-11-15:get_all_status / get_session_status 描述里点名 description / profile.description(节点职责介绍,
  // 让调用方知道去哪读别的节点「负责什么」)。照规矩不抬上限,两句都压到最短。
  // 2026-11-20 — agy 登录（start_agy_login / submit_agy_login_code）是真人功能，只能是 user 工具，
  // 两个工具 + 必填校验把 all 从 86.4KB 推到 88.0KB。node 不变（不走 node），user 仍在 60.5KB 内；
  // 只抬 all 的上限（#476 ratchet 的例外要写明原因）。
  // 2026-11-24 — request_secret（admin 需求：要密钥弹加密卡片，不让人把值贴进聊天）是 node 工具的
  // **新功能**，描述已压到一句、参数只给 key 写说明，实测 node 64,888 B（+~440 B）。user 不变（不列给人）。
  // 抬 node 上限到 65,300（余量 412 B）、all 到 90,300（实测 89,902，余量 398 B）；#476 ratchet 的例外写明原因。
  // 2026-11-30 — #5867 fixes report_status config_snapshot silently stripping 4 secret-diagnostics fields
  // (`launcher_secrets_delegated`, `external_secret_server`, `missing_secret_keys`, `respawn_secret_read_error`).
  // Node-only schema addition (user unchanged 60,023 B); existing LLM-facing report_status descriptions
  // stay untouched (claude-code calls report_status directly). Measured delta: +203 B
  // (node 65,178 -> 65,381 B; all 90,223 -> 90,426 B). Budget only this measured addition (~170 B margin).
  // 2026-12-11 — #6111 adds 3 bare optional parameters (`types`, `message_id`, `cursor`, no `.describe()`,
  // length checks enforced in handler) to `get_inbox` (audience: both) to fix 100-item head-of-line blocking.
  // Measured delta: +155 B (node 65,066 -> 65,221 B, ceiling unchanged 65,550 / 329 B margin;
  // user 59,932 -> 60,087 B, ceiling unchanged 60,500 / 413 B margin; all 90,515 -> 90,670 B,
  // main had only 85 B headroom left on `all` so only `all` bumps 90,600 -> 90,800 with 130 B margin).
  const CEILINGS = { node: 65_550, user: 60_500, all: 90_800 } as const;
  const MARGIN_FLOOR = 100;
  test("node / user / all", async () => {
    const node = await listTools(T.node_normal);
    const user = await listTools(T.owner);
    const all = { bytes: Buffer.byteLength(JSON.stringify({ tools: ALL_TOOLS }), "utf8"), names: ALL_TOOLS.map(t => t.name) };
    console.log(`tools/list bytes — all ${all.names.length} tools ${all.bytes} B; node ${node.names.length} tools ${node.bytes} B (−${Math.round(100 - node.bytes / all.bytes * 100)}%); user ${user.names.length} tools ${user.bytes} B (−${Math.round(100 - user.bytes / all.bytes * 100)}%)`);
    expect(node.bytes).toBeLessThanOrEqual(CEILINGS.node);
    expect(user.bytes).toBeLessThanOrEqual(CEILINGS.user);
    expect(all.bytes).toBeLessThanOrEqual(CEILINGS.all);
    // 余量也是读数：只报「没超」时，余量从 400 B 掉到 3 B 这件事是看不见的，
    // 下一个人撞墙时才知道上限早就被吃干了。
    const margins = { node: CEILINGS.node - node.bytes, user: CEILINGS.user - user.bytes, all: CEILINGS.all - all.bytes };
    console.log(`margin B — node ${margins.node}; user ${margins.user}; all ${margins.all}`);
    for (const [role, m] of Object.entries(margins)) {
      if (m < MARGIN_FLOOR) {
        console.log(`::warning::${role} 的 tools/list 余量只剩 ${m} B（< ${MARGIN_FLOOR}）—— 下一次加字段会先撞这里，请先砍描述或合并动作`);
      }
    }
  });
});
