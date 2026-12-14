// #6264 — Verify Hub send_task propagates external self-trigger metadata (`allow_self`,
// `trigger`, `source`, `external_trigger`) into inbox & tasks rows and never erroneously
// infers an unrelated pending human task as `parent_task_id` on self-dispatches.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import "./require-explicit-test-db.js";
import { createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { registerTools } from "./tools.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const OWNER_USER = `u_6264_${stamp}`;
const NODE_ID = `n_6264_${stamp}`;
const NODE_ALIAS = `sentinel-node-${stamp}`;

let netId = "";
let ownerUserId = "";
let nodeTokenId = "";

type ToolHandler = (args: any) => Promise<{ content: Array<{ type: "text"; text: string }> }>;

function makeMcpClient(opts: { isNode: boolean; userId: string | null; alias: string | null; tokenId: string | null }) {
  const server = new McpServer({ name: "t6264", version: "0" }) as any;
  const handlers: Record<string, ToolHandler> = {};
  const orig = server.tool.bind(server);
  server.tool = (n: string, d: string, s: any, h: ToolHandler) => {
    handlers[n] = h;
    return orig(n, d, s, h);
  };
  registerTools(
    server,
    undefined,
    opts.isNode ? netId : null,
    opts.userId,
    opts.alias,
    opts.isNode,
    opts.tokenId,
  );
  return async (name: string, args: Record<string, unknown>) => {
    const r = await handlers[name](args);
    return JSON.parse(r.content[0].text);
  };
}

function cleanup() {
  if (!netId) return;
  for (const t of ["task_events", "completions"]) {
    try { db.run(`DELETE FROM ${t} WHERE network_id = ?1`, [netId]); } catch {}
  }
  for (const t of ["inbox", "tasks", "sessions", "nodes", "api_tokens", "network_members"]) {
    try { db.run(`DELETE FROM ${t} WHERE network_id = ?1`, [netId]); } catch {}
  }
  try { db.run("DELETE FROM networks WHERE network_id = ?1", [netId]); } catch {}
  try { db.run("DELETE FROM users WHERE user_id = ?1", [ownerUserId]); } catch {}
}

beforeEach(() => {
  cleanup();
  const reg = register(OWNER_USER, "P6264Owner-Strong-1!");
  expect(reg.ok).toBe(true);
  netId = reg.network_id!;
  ownerUserId = db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", OWNER_USER)!.user_id;

  const now = Date.now();
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, runtime, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, 'claude-agent-sdk', ?4, ?5, ?5)`,
    [NODE_ID, NODE_ALIAS, netId, ownerUserId, now],
  );
  db.run(
    `INSERT INTO sessions (session_id, alias, node_id, status, network_id, updated_at)
     VALUES (?1, ?2, ?3, 'idle', ?4, datetime('now'))`,
    [`sess_${NODE_ID}`, NODE_ALIAS, NODE_ID, netId],
  );
  const nt = createNetworkTokenForNode(ownerUserId, netId, NODE_ALIAS, NODE_ID);
  expect(nt.ok).toBe(true);
  nodeTokenId = nt.token_id!;
});

afterAll(() => {
  cleanup();
});

describe("#6264 Hub send_task self-trigger metadata & parent-inference safety", () => {
  test("send_task preserves allow_self / trigger / source in inbox & get_inbox and skips parent inference on self-dispatches", async () => {
    const humanCall = makeMcpClient({ isNode: false, userId: ownerUserId, alias: OWNER_USER, tokenId: null });
    const nodeCall = makeMcpClient({ isNode: true, userId: null, alias: NODE_ALIAS, tokenId: nodeTokenId });

    // 1. Human sends an unrelated task that sits in 'delivered' state
    const humanTask = await humanCall("send_task", {
      alias: NODE_ALIAS,
      task: "帮我看一下今天的统计数据",
      priority: "normal",
      network_id: netId,
    });
    expect(humanTask.ok).toBe(true);

    // 2. Local sentinel script sends a bare (meta=null) self-task with node's own token
    const bareSentinel = await nodeCall("send_task", {
      alias: NODE_ALIAS,
      task: "【VIP首发告警】DeepSeek V4.1 Flash API 上线",
      priority: "high",
      network_id: netId,
    });
    expect(bareSentinel.ok).toBe(true);
    const bareTaskId = bareSentinel.task_id ?? bareSentinel.message_id;
    expect(bareTaskId).toBeTruthy();
    const bareRow = db.get<{ parent_task_id: string | null; from_node_id: string | null; to_node_id: string | null }>(
      "SELECT parent_task_id, from_node_id, to_node_id FROM tasks WHERE task_id = ?1",
      bareTaskId,
    )!;
    // Must NOT hijack the pending human task as parent_task_id!
    expect(bareRow.parent_task_id).toBeNull();
    expect(bareRow.from_node_id).toBe(NODE_ID);
    expect(bareRow.to_node_id).toBe(NODE_ID);

    // 3. External sentinel sends self-task with explicit meta.allow_self + meta.trigger + meta.source
    const taggedSentinel = await nodeCall("send_task", {
      alias: NODE_ALIAS,
      task: "【VIP首发告警】DeepSeek V4.1 Flash HuggingFace 上线",
      priority: "high",
      meta: { allow_self: true, trigger: "vip_sentinel", source: "hf_watcher" },
      network_id: netId,
    });
    expect(taggedSentinel.ok).toBe(true);
    const taggedTaskId = taggedSentinel.task_id ?? taggedSentinel.message_id;
    expect(taggedTaskId).toBeTruthy();
    const taggedRow = db.get<{ parent_task_id: string | null; meta_json: string | null }>(
      "SELECT parent_task_id, meta_json FROM tasks WHERE task_id = ?1",
      taggedTaskId,
    )!;
    expect(taggedRow.parent_task_id).toBeNull();
    expect(JSON.parse(taggedRow.meta_json!)).toMatchObject({
      allow_self: true,
      trigger: "vip_sentinel",
      source: "hf_watcher",
      auth_origin: "node",
    });

    // 4. get_inbox surfaces the parsed meta verbatim to agent-node
    const inbox = await nodeCall("get_inbox", { alias: NODE_ALIAS, network_id: netId });
    expect(inbox.ok).toBe(true);
    const found = inbox.messages.find((m: any) => m.task_id === taggedTaskId);
    expect(found).toBeTruthy();
    expect(found.meta).toMatchObject({
      allow_self: true,
      trigger: "vip_sentinel",
      source: "hf_watcher",
      auth_origin: "node",
    });
  });
});
