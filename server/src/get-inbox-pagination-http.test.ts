// #6111 —— Hub get_inbox 100 条队头阻塞修复：
//   - types?: Array<"task" | "message" | "reply" | "broadcast">
//   - message_id?: string（exact inbox.id 或 type='task' 逻辑 task_id 直取，免疫任意长度积压）
//   - cursor?: string（基于 (priority_rank, created_at, rowid) 的稳定 keyset 游标分页，非法报 invalid_cursor）
//   - 响应增强：total_pending / has_more / next_cursor（保持 { ok: true, messages } 与 human_first 100% 兼容）
//
// 跑法：
//   SQLite: cd server && COMMHUB_DB=/tmp/get-inbox-6111.db bun test src/get-inbox-pagination-http.test.ts
//   PG:     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/get-inbox-pagination-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { decodeInboxCursor, encodeInboxCursor, INBOX_CURSOR_VERSION, INBOX_HUMAN_CURSOR_VERSION } from "./inbox-cursor.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";
let netA = "";
let netB = "";
let ownerAId = "";
let ownerAToken = "";
let nodeAToken = "";
let nodeBToken = "";

const NODE_A = `inbox6111-a-${stamp}`;
const NODE_B = `inbox6111-b-${stamp}`;
const NODE_A_ID = `n_6111_a_${stamp}`;
const NODE_B_ID = `n_6111_b_${stamp}`;

async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/mcp`, {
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
  const dataLine = raw.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : raw);
}

async function callTool(token: string, name: string, args: Record<string, unknown>) {
  const json = await rpc(token, "tools/call", { name, arguments: args });
  if (json.error) return { rpcError: json.error };
  const text = json.result?.content?.[0]?.text ?? "{}";
  if (json.result?.isError) return { isError: true, text };
  return JSON.parse(text);
}

function clearInbox() {
  db.run("DELETE FROM inbox WHERE network_id IN (?1, ?2)", [netA, netB]);
}

function insertInboxRow(opts: {
  id: string;
  session?: string;
  type?: "task" | "message" | "reply" | "broadcast";
  priority?: "high" | "normal" | "low";
  content?: string;
  createdAt?: string;
  acked?: number;
  taskId?: string | null;
  networkId?: string;
  metaJson?: string | null;
}) {
  db.run(
    `INSERT INTO inbox (id, session_name, type, priority, content, from_session, acked, created_at, task_id, network_id, meta_json)
     VALUES (?1, ?2, ?3, ?4, ?5, 'peer', ?6, ?7, ?8, ?9, ?10)`,
    [
      opts.id,
      opts.session ?? NODE_A,
      opts.type ?? "message",
      opts.priority ?? "normal",
      opts.content ?? `body:${opts.id}`,
      opts.acked ?? 0,
      opts.createdAt ?? "2026-12-11 01:00:00",
      opts.taskId ?? null,
      opts.networkId ?? netA,
      opts.metaJson ?? null,
    ],
  );
}

function seedProductionBacklog154() {
  const highReplies: string[] = [];
  const normReplies: string[] = [];
  const tasks: string[] = [];
  const broadcasts: string[] = [];
  const messages: string[] = [];
  db.transaction(() => {
    // 1) 120 historical unread replies (mix of high & normal, older timestamps)
    for (let i = 0; i < 40; i++) {
      const id = `r6111_hi_${String(i).padStart(3, "0")}`;
      insertInboxRow({ id, type: "reply", priority: "high", createdAt: "2026-12-01 00:00:00" });
      highReplies.push(id);
    }
    for (let i = 0; i < 80; i++) {
      const id = `r6111_norm_${String(i).padStart(3, "0")}`;
      insertInboxRow({ id, type: "reply", priority: "normal", createdAt: "2026-12-02 00:00:00" });
      normReplies.push(id);
    }
    // 2) 14 historical scheduler tasks (normal, 2026-12-03)
    for (let i = 0; i < 14; i++) {
      const id = `t6111_row_${String(i).padStart(3, "0")}`;
      const logicalTaskId = `task6111_logical_${String(i).padStart(3, "0")}`;
      insertInboxRow({ id, taskId: logicalTaskId, type: "task", priority: "normal", createdAt: "2026-12-03 00:00:00" });
      tasks.push(id);
    }
    // 3) 8 historical broadcasts (normal, 2026-12-04)
    for (let i = 0; i < 8; i++) {
      const id = `b6111_${String(i).padStart(3, "0")}`;
      insertInboxRow({ id, type: "broadcast", priority: "normal", createdAt: "2026-12-04 00:00:00" });
      broadcasts.push(id);
    }
    // 4) 12 newly arrived send_message rows at #143–#154 (same-second inverse IDs to verify FIFO rowid tie-break!)
    for (let i = 12; i >= 1; i--) {
      const id = `m6111_new_${String(i).padStart(3, "0")}`;
      insertInboxRow({ id, type: "message", priority: "normal", createdAt: "2026-12-11 03:00:00" });
      messages.push(id);
    }
  });
  // #6773: executable work items (task/broadcast) sort ahead of notification/receipt items (reply/message).
  return [...tasks, ...broadcasts, ...highReplies, ...normReplies, ...messages];
}

beforeAll(async () => {
  const regA = register(`inbox6111_owner_a_${stamp}`, "Inbox6111-Strong-A1!", undefined, "ownerA");
  expect(regA.ok).toBe(true);
  netA = regA.network_id!;
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;

  const regB = register(`inbox6111_owner_b_${stamp}`, "Inbox6111-Strong-B1!", undefined, "ownerB");
  expect(regB.ok).toBe(true);
  netB = regB.network_id!;

  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, lifecycle_state) VALUES (?1, ?2, ?2, 'codex', ?3, ?4, 'active')",
    [NODE_A_ID, NODE_A, netA, ownerAId],
  );
  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, lifecycle_state) VALUES (?1, ?2, ?2, 'codex', ?3, ?4, 'active')",
    [NODE_B_ID, NODE_B, netA, ownerAId],
  );

  const tokA = createNetworkTokenForNode(ownerAId, netA, NODE_A, NODE_A_ID);
  expect(tokA.ok).toBe(true);
  nodeAToken = tokA.token!;

  const tokB = createNetworkTokenForNode(ownerAId, netA, NODE_B, NODE_B_ID);
  expect(tokB.ok).toBe(true);
  nodeBToken = tokB.token!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(clearInbox);

afterAll(() => {
  try { clearInbox(); } catch {}
  try { server?.stop(true); } catch {}
});

describe("#6111 inbox-cursor codec", () => {
  test("encodes and decodes canonical v1 (plain) and v2 (human_first) cursors and rejects malformed inputs", () => {
    const encodedPlain = encodeInboxCursor({ typeRank: 0, priorityRank: 1, createdAt: "2026-12-11 03:00:00", fifoId: 154 });
    expect(decodeInboxCursor(encodedPlain)).toEqual({
      kind: "plain",
      typeRank: 0,
      priorityRank: 1,
      createdAt: "2026-12-11 03:00:00",
      fifoId: 154,
    });
    expect(encodeInboxCursor({ kind: "plain", typeRank: 0, priorityRank: 1, createdAt: "2026-12-11 03:00:00", fifoId: 154 })).toBe(encodedPlain);

    const encodedHumanBucket0 = encodeInboxCursor({
      kind: "human_first",
      bucket: 0,
      priorityRank: 0,
      createdAt: "2026-12-11 03:00:00",
      fifoId: 42,
    });
    expect(decodeInboxCursor(encodedHumanBucket0)).toEqual({
      kind: "human_first",
      bucket: 0,
      priorityRank: 0,
      createdAt: "2026-12-11 03:00:00",
      fifoId: 42,
    });
    const encodedHumanBucket1 = encodeInboxCursor({
      kind: "human_first",
      bucket: 1,
      priorityRank: 2,
      createdAt: "2026-12-11 03:00:00",
      fifoId: 99,
    });
    expect(decodeInboxCursor(encodedHumanBucket1)).toEqual({
      kind: "human_first",
      bucket: 1,
      priorityRank: 2,
      createdAt: "2026-12-11 03:00:00",
      fifoId: 99,
    });
    const encodedHumanBucket2 = encodeInboxCursor({
      kind: "human_first",
      bucket: 2,
      priorityRank: 1,
      createdAt: "2026-12-11 03:00:00",
      fifoId: 105,
    });
    expect(decodeInboxCursor(encodedHumanBucket2)).toEqual({
      kind: "human_first",
      bucket: 2,
      priorityRank: 1,
      createdAt: "2026-12-11 03:00:00",
      fifoId: 105,
    });

    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
    expect(decodeInboxCursor("")).toBeNull();
    expect(decodeInboxCursor("not-valid-base64!")).toBeNull();
    expect(decodeInboxCursor("a".repeat(600))).toBeNull();
    // Legacy v1/v2 pre-#6773 cursors are rejected loudly so callers restart under work-first ordering.
    expect(decodeInboxCursor(b64([1, 1, "2026-12-11 03:00:00", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([2, 0, 1, "2026-12-11 03:00:00", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_HUMAN_CURSOR_VERSION + 1, 0, 1, "2026-12-11 03:00:00", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_CURSOR_VERSION, 2, 1, "2026-12-11 03:00:00", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_CURSOR_VERSION, 1, "2026-12-11 03:00:00", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_HUMAN_CURSOR_VERSION, 1, "2026-12-11 03:00:00", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_HUMAN_CURSOR_VERSION, 3, 1, "2026-12-11 03:00:00", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_HUMAN_CURSOR_VERSION, -1, 1, "2026-12-11 03:00:00", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_CURSOR_VERSION, 0, 3, "2026-12-11 03:00:00", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_CURSOR_VERSION, 0, 1, "", 1]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_CURSOR_VERSION, 0, 1, "2026-12-11 03:00:00", 0]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_CURSOR_VERSION, 0, 1, "2026-12-11 03:00:00", -5]))).toBeNull();
    expect(decodeInboxCursor(b64([INBOX_CURSOR_VERSION, 0, 1, "2026-12-11 03:00:00", 1.5]))).toBeNull();
    expect(decodeInboxCursor(b64({ priorityRank: 1 }))).toBeNull();
  });
});

describe("#6111 get_inbox head-of-line fix (types[], message_id, cursor)", () => {
  test("154-row backlog: default limit=100 exposes total_pending=154 / has_more=true / next_cursor, while types=['message'] & message_id bypass blocking", async () => {
    const expectedOrder = seedProductionBacklog154();

    // 1) Legacy limit=100 sees first 100 rows and cannot see #143-#154 messages directly,
    //    but now gets total_pending=154, has_more=true, and a non-null next_cursor.
    const first100 = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 100 });
    expect(first100.ok).toBe(true);
    expect(first100.messages).toHaveLength(100);
    expect(first100.total_pending).toBe(154);
    expect(first100.has_more).toBe(true);
    expect(typeof first100.next_cursor).toBe("string");
    expect(first100.messages.some((m: any) => m.type === "message")).toBe(false);
    // Internal pagination columns must never leak into message payloads.
    expect(first100.messages[0]._fifo_id).toBeUndefined();
    expect(first100.messages[0]._priority_rank).toBeUndefined();

    // 2) types=["message"] bypasses all 120 reply / 14 task / 8 broadcast rows immediately.
    const onlyMessages = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 50, types: ["message"] });
    expect(onlyMessages.ok).toBe(true);
    expect(onlyMessages.total_pending).toBe(12);
    expect(onlyMessages.has_more).toBe(false);
    expect(onlyMessages.next_cursor).toBeNull();
    expect(onlyMessages.messages.map((m: any) => m.id)).toEqual(expectedOrder.slice(142));

    // 3) types=["message"] with limit=5 paginates cleanly 5 + 5 + 2 = 12.
    const seenMsgs: string[] = [];
    let cur: string | undefined;
    let pages = 0;
    while (true) {
      pages++;
      const p = await callTool(nodeAToken, "get_inbox", {
        alias: NODE_A,
        limit: 5,
        types: ["message", "message"], // duplicate type entries deduped
        ...(cur ? { cursor: cur } : {}),
      });
      expect(p.ok).toBe(true);
      expect(p.total_pending).toBe(12);
      seenMsgs.push(...p.messages.map((m: any) => m.id));
      if (!p.has_more) {
        expect(p.next_cursor).toBeNull();
        break;
      }
      expect(typeof p.next_cursor).toBe("string");
      cur = p.next_cursor;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBe(3);
    expect(seenMsgs).toEqual(expectedOrder.slice(142));

    // 4) types=["task", "broadcast"] returns 14 + 8 = 22 rows; empty types=[] falls back to unfiltered.
    const tb = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 50, types: ["task", "broadcast"] });
    expect(tb.ok).toBe(true);
    expect(tb.total_pending).toBe(22);
    expect(tb.messages).toHaveLength(22);
    expect(tb.has_more).toBe(false);

    const emptyTypes = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 10, types: [] });
    expect(emptyTypes.ok).toBe(true);
    expect(emptyTypes.total_pending).toBe(154);
    expect(emptyTypes.messages).toHaveLength(10);
    expect(emptyTypes.has_more).toBe(true);

    // 5) message_id direct fetch pulls #154 message directly despite 153 rows ahead of it.
    const directMsg = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, message_id: "m6111_new_001" });
    expect(directMsg.ok).toBe(true);
    expect(directMsg.total_pending).toBe(1);
    expect(directMsg.has_more).toBe(false);
    expect(directMsg.next_cursor).toBeNull();
    expect(directMsg.messages).toHaveLength(1);
    expect(directMsg.messages[0].id).toBe("m6111_new_001");

    // 6) message_id direct fetch matches type='task' logical task_id (buried past #120).
    const directTask = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, message_id: "task6111_logical_013" });
    expect(directTask.ok).toBe(true);
    expect(directTask.total_pending).toBe(1);
    expect(directTask.messages).toHaveLength(1);
    expect(directTask.messages[0].id).toBe("t6111_row_013");
    expect(directTask.messages[0].task_id).toBe("task6111_logical_013");

    // 7) message_id composed with mismatched types returns empty.
    const mismatchType = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, message_id: "m6111_new_001", types: ["task"] });
    expect(mismatchType.ok).toBe(true);
    expect(mismatchType.messages).toEqual([]);
    expect(mismatchType.total_pending).toBe(0);
    expect(mismatchType.has_more).toBe(false);
    expect(mismatchType.next_cursor).toBeNull();
  });

  test("cursor keyset traverses all 154+ rows with zero drops/duplicates and stays stable across mid-stream ACKs", async () => {
    const expectedOrder = seedProductionBacklog154();
    // Add 3 low-priority rows to exercise all 3 priority ranks (0, 1, 2).
    for (let i = 0; i < 3; i++) {
      const id = `l6111_low_${i}`;
      insertInboxRow({ id, type: "message", priority: "low", createdAt: "2026-12-01 00:00:00" });
      expectedOrder.push(id);
    }

    const collected: string[] = [];
    let cursor: string | undefined;
    let pageCount = 0;
    while (true) {
      pageCount++;
      const page = await callTool(nodeAToken, "get_inbox", {
        alias: NODE_A,
        limit: 37,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.ok).toBe(true);
      expect(page.total_pending).toBe(157);
      collected.push(...page.messages.map((m: any) => m.id));
      if (!page.has_more) {
        expect(page.next_cursor).toBeNull();
        break;
      }
      expect(typeof page.next_cursor).toBe("string");
      cursor = page.next_cursor;
      expect(pageCount).toBeLessThan(10);
    }
    expect(pageCount).toBe(5);
    expect(collected).toEqual(expectedOrder);
    expect(new Set(collected).size).toBe(157);

    // Mid-stream ACK stability: ACK first 10 rows after getting page 1 cursor;
    // page 2 must still start at index 10 without skipping indices 10..19 (as OFFSET would).
    const p1 = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 10 });
    expect(p1.messages.map((m: any) => m.id)).toEqual(expectedOrder.slice(0, 10));
    expect(p1.has_more).toBe(true);
    for (const m of p1.messages) {
      const ack = await callTool(nodeAToken, "ack_inbox", { alias: NODE_A, message_id: m.id });
      expect(ack.ok).toBe(true);
    }
    const p2 = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 10, cursor: p1.next_cursor });
    expect(p2.ok).toBe(true);
    expect(p2.total_pending).toBe(147);
    expect(p2.messages.map((m: any) => m.id)).toEqual(expectedOrder.slice(10, 20));
  });

  test("message_id direct fetch handles retried tasks (old acked row + new unread transport row) and missing/acked/blank ids", async () => {
    const logicalId = `retry_logical_${stamp}`;
    insertInboxRow({ id: logicalId, taskId: logicalId, type: "task", acked: 1, content: "old attempt", createdAt: "2026-12-10 00:00:00" });
    insertInboxRow({ id: `retry_transport_${stamp}`, taskId: logicalId, type: "task", acked: 0, content: "fresh attempt", createdAt: "2026-12-11 00:00:00" });

    const r = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, message_id: logicalId });
    expect(r.ok).toBe(true);
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0].id).toBe(`retry_transport_${stamp}`);
    expect(r.messages[0].task_id).toBe(logicalId);
    expect(r.messages[0].content).toBe("fresh attempt");

    const missing = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, message_id: "does-not-exist" });
    expect(missing.ok).toBe(true);
    expect(missing.messages).toEqual([]);
    expect(missing.total_pending).toBe(0);

    const blank = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, message_id: "   " });
    expect(blank.ok).toBe(true);
    expect(blank.messages).toEqual([]);
    expect(blank.total_pending).toBe(0);
  });

  test("cross-node and cross-tenant message_id isolation never leaks foreign rows", async () => {
    insertInboxRow({ id: `secret_node_a_${stamp}`, session: NODE_A, networkId: netA, content: "nodeA secret" });
    insertInboxRow({ id: `secret_foreign_net_${stamp}`, session: NODE_A, networkId: netB, content: "foreign tenant secret" });

    // 1) Node B pretending to read Node A's alias is rejected by resolveInboxCaller.
    const imposter = await callTool(nodeBToken, "get_inbox", { alias: NODE_A, message_id: `secret_node_a_${stamp}` });
    expect(imposter.ok).toBe(false);
    expect(imposter.error).toBe("inbox_identity_mismatch");

    // 2) Node B querying its own alias with Node A's exact message_id sees empty list.
    const crossNode = await callTool(nodeBToken, "get_inbox", { alias: NODE_B, message_id: `secret_node_a_${stamp}` });
    expect(crossNode.ok).toBe(true);
    expect(crossNode.messages).toEqual([]);
    expect(crossNode.total_pending).toBe(0);

    // 3) Node A querying with foreign network's exact message_id (with or without network_id override) sees empty list.
    const crossTenant1 = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, message_id: `secret_foreign_net_${stamp}` });
    expect(crossTenant1.ok).toBe(true);
    expect(crossTenant1.messages).toEqual([]);
    expect(crossTenant1.total_pending).toBe(0);

    const crossTenant2 = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, network_id: netB, message_id: `secret_foreign_net_${stamp}` });
    expect(crossTenant2.ok).toBe(true);
    expect(crossTenant2.messages).toEqual([]);
    expect(crossTenant2.total_pending).toBe(0);

    // 4) Node A can still fetch its own message_id cleanly.
    const own = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, message_id: `secret_node_a_${stamp}` });
    expect(own.ok).toBe(true);
    expect(own.messages).toHaveLength(1);
    expect(own.messages[0].content).toBe("nodeA secret");
  });

  test("invalid_cursor returns explicit error instead of 500", async () => {
    insertInboxRow({ id: `cur_row_${stamp}` });
    const badCursors = [
      "",
      "not-a-cursor!!!",
      "e30", // "{}"
      Buffer.from(JSON.stringify([99, 0, "2026-12-11 00:00:00", 1])).toString("base64url"),
      Buffer.from(JSON.stringify([1, 5, "2026-12-11 00:00:00", 1])).toString("base64url"),
      Buffer.from(JSON.stringify([1, 0, "2026-12-11 00:00:00", 0])).toString("base64url"),
      "a".repeat(520),
    ];
    for (const bad of badCursors) {
      const r = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 10, cursor: bad });
      expect(r.ok).toBe(false);
      expect(r.error).toBe("invalid_cursor");
    }
  });

  test("human_first mixed full traversal: promoted rows buried behind ordinary rows paginate to completion with 0 duplicates and 0 omissions", async () => {
    const humanMeta = (n: number) => JSON.stringify({
      auth_origin: "user",
      source: "dashboard-chat",
      client_request_id: `dreq_${n.toString(16).padStart(32, "0")}`,
    });
    const ordinaryIds: string[] = [];
    const humanMidId = `hf_human_mid_${stamp}`;
    const humanTailId = `hf_human_tail_${stamp}`;

    db.transaction(() => {
      for (let i = 0; i < 60; i++) {
        const id = `hf_reply_${String(i).padStart(3, "0")}`;
        insertInboxRow({ id, type: "reply", priority: "high", createdAt: "2026-12-01 00:00:00" });
        ordinaryIds.push(id);
      }
      insertInboxRow({
        id: humanMidId,
        type: "broadcast",
        priority: "high",
        content: "urgent human broadcast buried at #61",
        createdAt: "2026-12-01 12:00:00",
        metaJson: humanMeta(1),
      });
      for (let i = 60; i < 120; i++) {
        const id = `hf_reply_${String(i).padStart(3, "0")}`;
        insertInboxRow({ id, type: "reply", priority: "high", createdAt: "2026-12-02 00:00:00" });
        ordinaryIds.push(id);
      }
      insertInboxRow({
        id: humanTailId,
        taskId: `hf_human_task_${stamp}`,
        type: "task",
        priority: "normal",
        content: "urgent human dashboard request at #122",
        createdAt: "2026-12-11 03:30:00",
        metaJson: humanMeta(2),
      });
    });

    const expectedTotalOrder = [humanMidId, humanTailId, ...ordinaryIds];
    const collected: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    while (true) {
      pages++;
      const page = await callTool(nodeAToken, "get_inbox", {
        alias: NODE_A,
        limit: 10,
        human_first: true,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.ok).toBe(true);
      expect(page.total_pending).toBe(122);
      expect(page.human_inbox?.version).toBe(1);
      expect(page.human_inbox?.mode).toBe("metadata-keyset");
      if (pages === 1) {
        expect(page.human_inbox.examined).toBe(122);
        expect(page.messages).toHaveLength(10);
        expect(page.messages[0].id).toBe(humanMidId);
        expect(page.messages[1].id).toBe(humanTailId);
        expect(page.messages[2].id).toBe("hf_reply_000");
        expect(page.messages[9].id).toBe("hf_reply_007");
      } else if (pages === 2) {
        expect(page.messages[0].id).toBe("hf_reply_008");
      }
      collected.push(...page.messages.map((m: any) => m.id));
      if (!page.has_more) {
        expect(page.next_cursor).toBeNull();
        break;
      }
      expect(typeof page.next_cursor).toBe("string");
      cursor = page.next_cursor;
      expect(pages).toBeLessThan(20);
    }

    expect(pages).toBe(13);
    expect(collected).toHaveLength(122);
    expect(new Set(collected).size).toBe(122);
    expect(collected).toEqual(expectedTotalOrder);

    // Combining human_first + types=["task"] filters scan and result to task rows only.
    const humanTasksOnly = await callTool(nodeAToken, "get_inbox", {
      alias: NODE_A,
      limit: 10,
      human_first: true,
      types: ["task"],
    });
    expect(humanTasksOnly.ok).toBe(true);
    expect(humanTasksOnly.total_pending).toBe(1);
    expect(humanTasksOnly.has_more).toBe(false);
    expect(humanTasksOnly.next_cursor).toBeNull();
    expect(humanTasksOnly.human_inbox).toEqual({ version: 1, mode: "metadata-keyset", examined: 1 });
    expect(humanTasksOnly.messages.map((m: any) => m.id)).toEqual([humanTailId]);
  });

  test("human_first all-promoted first page (promoted_count >= limit): traverses all promoted and ordinary rows with 0 duplicates and 0 omissions", async () => {
    const humanMeta = (n: number) => JSON.stringify({
      auth_origin: "user",
      source: "dashboard-chat",
      client_request_id: `dreq_${(0x1000 + n).toString(16).padStart(32, "0")}`,
    });

    // Case A: promoted_count (25) > limit (10), interspersed with 40 ordinary rows across priorities.
    const expectedHuman: string[] = [];
    const expectedOrdinary: string[] = [];
    db.transaction(() => {
      // High-priority interspersed (12 human + 15 ordinary, same-second inverse IDs on human rows to verify FIFO)
      for (let i = 12; i >= 1; i--) {
        const hId = `h_hi_${String(i).padStart(3, "0")}`;
        insertInboxRow({
          id: hId,
          taskId: `ht_hi_${i}`,
          type: "task",
          priority: "high",
          createdAt: "2026-12-01 00:00:00",
          metaJson: humanMeta(100 + i),
        });
        expectedHuman.push(hId);
        const oId = `o_hi_${String(12 - i).padStart(3, "0")}`;
        insertInboxRow({ id: oId, type: "reply", priority: "high", createdAt: "2026-12-01 00:00:00" });
        expectedOrdinary.push(oId);
      }
      for (let i = 12; i < 15; i++) {
        const oId = `o_hi_${String(i).padStart(3, "0")}`;
        insertInboxRow({ id: oId, type: "reply", priority: "high", createdAt: "2026-12-01 01:00:00" });
        expectedOrdinary.push(oId);
      }
      // Normal-priority interspersed (13 human + 20 ordinary)
      for (let i = 0; i < 20; i++) {
        const oId = `o_norm_${String(i).padStart(3, "0")}`;
        insertInboxRow({ id: oId, type: "message", priority: "normal", createdAt: "2026-12-02 00:00:00" });
        expectedOrdinary.push(oId);
        if (i < 13) {
          const hId = `h_norm_${String(i).padStart(3, "0")}`;
          insertInboxRow({
            id: hId,
            type: i % 2 === 0 ? "task" : "broadcast",
            priority: "normal",
            createdAt: "2026-12-02 00:00:00",
            metaJson: humanMeta(200 + i),
          });
          expectedHuman.push(hId);
        }
      }
      // Low-priority tail (5 ordinary)
      for (let i = 0; i < 5; i++) {
        const oId = `o_low_${String(i).padStart(3, "0")}`;
        insertInboxRow({ id: oId, type: "reply", priority: "low", createdAt: "2026-12-03 00:00:00" });
        expectedOrdinary.push(oId);
      }
    });

    const expectedAll = [...expectedHuman, ...expectedOrdinary];
    expect(expectedAll).toHaveLength(65);

    const collected: string[] = [];
    let cursor: string | undefined;
    let firstPageCursor = "";
    let firstPageIds: string[] = [];
    let pages = 0;
    while (true) {
      pages++;
      const page = await callTool(nodeAToken, "get_inbox", {
        alias: NODE_A,
        limit: 10,
        human_first: true,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.ok).toBe(true);
      expect(page.total_pending).toBe(65);
      if (pages === 1) {
        // First page is 100% promoted rows and MUST have has_more=true and non-null next_cursor.
        expect(page.messages).toHaveLength(10);
        expect(page.messages.every((m: any) => m.id.startsWith("h_"))).toBe(true);
        expect(page.has_more).toBe(true);
        expect(typeof page.next_cursor).toBe("string");
        firstPageCursor = page.next_cursor;
        firstPageIds = page.messages.map((m: any) => m.id);
      }
      collected.push(...page.messages.map((m: any) => m.id));
      if (!page.has_more) {
        expect(page.next_cursor).toBeNull();
        break;
      }
      expect(typeof page.next_cursor).toBe("string");
      cursor = page.next_cursor;
      expect(pages).toBeLessThan(15);
    }

    expect(pages).toBe(7);
    expect(collected).toHaveLength(65);
    expect(new Set(collected).size).toBe(65);
    expect(collected).toEqual(expectedAll);

    // Mid-stream ACK stability during human_first bucket-0 -> bucket-1 traversal:
    // ACK all 10 rows from page 1, then resume from firstPageCursor; must visit remaining 55 rows with 0 drops/duplicates.
    for (const id of firstPageIds) {
      const ack = await callTool(nodeAToken, "ack_inbox", { alias: NODE_A, message_id: id });
      expect(ack.ok).toBe(true);
    }
    const resumed: string[] = [];
    let rCur: string | undefined = firstPageCursor;
    let rPages = 0;
    while (rCur) {
      rPages++;
      const p = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 10, human_first: true, cursor: rCur });
      expect(p.ok).toBe(true);
      expect(p.total_pending).toBe(55);
      resumed.push(...p.messages.map((m: any) => m.id));
      if (!p.has_more) {
        expect(p.next_cursor).toBeNull();
        break;
      }
      expect(typeof p.next_cursor).toBe("string");
      rCur = p.next_cursor;
      expect(rPages).toBeLessThan(15);
    }
    expect(resumed).toEqual(expectedAll.slice(10));

    // Case B: exact boundary promoted_count === limit (10 human + 15 ordinary, limit=10).
    clearInbox();
    const bHuman: string[] = [];
    const bOrdinary: string[] = [];
    db.transaction(() => {
      for (let i = 0; i < 15; i++) {
        const oId = `eq_ord_${String(i).padStart(3, "0")}`;
        insertInboxRow({ id: oId, type: "reply", priority: "high", createdAt: "2026-12-01 00:00:00" });
        bOrdinary.push(oId);
        if (i < 10) {
          const hId = `eq_hum_${String(i).padStart(3, "0")}`;
          insertInboxRow({
            id: hId,
            type: "task",
            priority: "normal",
            createdAt: "2026-12-02 00:00:00",
            metaJson: humanMeta(500 + i),
          });
          bHuman.push(hId);
        }
      }
    });
    const bCollected: string[] = [];
    let bCur: string | undefined;
    let bPages = 0;
    while (true) {
      bPages++;
      const p = await callTool(nodeAToken, "get_inbox", {
        alias: NODE_A,
        limit: 10,
        human_first: true,
        ...(bCur ? { cursor: bCur } : {}),
      });
      expect(p.ok).toBe(true);
      expect(p.total_pending).toBe(25);
      if (bPages === 1) {
        expect(p.messages.map((m: any) => m.id)).toEqual(bHuman);
        expect(p.has_more).toBe(true);
        expect(typeof p.next_cursor).toBe("string");
      }
      bCollected.push(...p.messages.map((m: any) => m.id));
      if (!p.has_more) {
        expect(p.next_cursor).toBeNull();
        break;
      }
      bCur = p.next_cursor;
      expect(bPages).toBeLessThan(10);
    }
    expect(bPages).toBe(3);
    expect(bCollected).toEqual([...bHuman, ...bOrdinary]);
    expect(new Set(bCollected).size).toBe(25);

    // Case C: exact boundary promoted_count === limit with 0 ordinary rows (10 human, 0 ordinary, limit=10).
    clearInbox();
    db.transaction(() => {
      for (let i = 0; i < 10; i++) {
        insertInboxRow({
          id: `only_hum_${String(i).padStart(3, "0")}`,
          type: "task",
          priority: "normal",
          createdAt: "2026-12-02 00:00:00",
          metaJson: humanMeta(600 + i),
        });
      }
    });
    const onlyHumPage = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 10, human_first: true });
    expect(onlyHumPage.ok).toBe(true);
    expect(onlyHumPage.total_pending).toBe(10);
    expect(onlyHumPage.messages).toHaveLength(10);
    expect(onlyHumPage.has_more).toBe(false);
    expect(onlyHumPage.next_cursor).toBeNull();
  });

  test("cursor mode mismatch between plain (v1) and human_first (v2) returns explicit invalid_cursor", async () => {
    db.transaction(() => {
      for (let i = 0; i < 15; i++) {
        insertInboxRow({ id: `mix_ord_${String(i).padStart(3, "0")}`, type: "reply", priority: "high", createdAt: "2026-12-01 00:00:00" });
      }
      insertInboxRow({
        id: `mix_hum_${stamp}`,
        type: "task",
        priority: "normal",
        createdAt: "2026-12-02 00:00:00",
        metaJson: JSON.stringify({
          auth_origin: "user",
          source: "dashboard-chat",
          client_request_id: "dreq_fedcba9876543210fedcba9876543210",
        }),
      });
    });

    const plainP1 = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 5 });
    expect(plainP1.ok).toBe(true);
    expect(typeof plainP1.next_cursor).toBe("string");

    const humanP1 = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 5, human_first: true });
    expect(humanP1.ok).toBe(true);
    expect(typeof humanP1.next_cursor).toBe("string");

    // Passing v2 human_first cursor without human_first (or with human_first=false) -> invalid_cursor.
    const mismatchToPlain1 = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 5, cursor: humanP1.next_cursor });
    expect(mismatchToPlain1).toEqual({ ok: false, error: "invalid_cursor" });
    const mismatchToPlain2 = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 5, human_first: false, cursor: humanP1.next_cursor });
    expect(mismatchToPlain2).toEqual({ ok: false, error: "invalid_cursor" });

    // Passing v1 plain cursor with human_first=true -> invalid_cursor.
    const mismatchToHuman = await callTool(nodeAToken, "get_inbox", { alias: NODE_A, limit: 5, human_first: true, cursor: plainP1.next_cursor });
    expect(mismatchToHuman).toEqual({ ok: false, error: "invalid_cursor" });
  });

  test("tools/list exposes compact get_inbox schema with types, message_id, cursor", async () => {
    for (const tok of [nodeAToken, ownerAToken]) {
      const list = await rpc(tok, "tools/list", {});
      const getInbox = (list.result?.tools as any[]).find((t) => t.name === "get_inbox");
      expect(getInbox).toBeDefined();
      const props = getInbox.inputSchema?.properties ?? {};
      expect(props.types?.type).toBe("array");
      expect(props.types?.items?.enum).toEqual(["task", "message", "reply", "broadcast"]);
      expect(props.message_id?.type).toBe("string");
      expect(props.cursor?.type).toBe("string");
      expect(Buffer.byteLength(JSON.stringify(getInbox), "utf8")).toBeLessThan(800);
    }
  });
});
