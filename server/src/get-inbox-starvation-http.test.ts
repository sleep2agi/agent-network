// #6773（父卡 #6771 第 1 步）Hub get_inbox 可执行任务优先于 reply/message 防队头饿死回归单测：
//   1. 复现线上真实故障：31 条较早的未 ACK reply（含自回执 from_session = alias 与 peer chain_* 回执）
//      与 message 积压在收件箱，再入队 1 条较晚的 normal priority scheduler task；
//      验证 get_inbox(limit=20, human_first=true) 与 get_inbox(limit=20) 第 1 页首位均立即返回该 task。
//   2. 验证 control(high) > task(normal) > broadcast(normal) > reply/message/ack（即使 reply 为 high 优先级）。
//   3. 用 next_cursor 从第 1 页一路翻到底，验证 1 条 task + 31 条 reply/message = 32 条全部无重无漏，
//      且跨 work→non-work 桶边界中途 ACK 稳定不丢行。
//   4. 验证显式传 types=["reply"] 或 types=["message"] 仍只返回对应类型。
//   5. 验证 INBOX_WORK_TYPE_RANK_SQL 与 6 元 keyset 元组比较在 sqliteToPostgres() 翻译下原生兼容。

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-inbox-starvation-6773-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
process.env.HOST = "127.0.0.1";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const NODE_ALIAS = `starve6773-${stamp}`;
const NODE_ID = `n_starve6773_${stamp}`;

let db: any;
let hub: any;
let base = "";
let netId = "";
let nodeToken = "";

async function callInbox(args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${nodeToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_inbox", arguments: { alias: NODE_ALIAS, ...args } },
    }),
  });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const dataLine = raw.split("\n").find((l) => l.startsWith("data:"));
  const json = JSON.parse(dataLine ? dataLine.slice(5).trim() : raw);
  expect(json.error).toBeUndefined();
  return JSON.parse(json.result.content[0].text);
}

async function ackRow(messageId: string) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${nodeToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "ack_inbox", arguments: { alias: NODE_ALIAS, message_id: messageId } },
    }),
  });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const dataLine = raw.split("\n").find((l) => l.startsWith("data:"));
  const json = JSON.parse(dataLine ? dataLine.slice(5).trim() : raw);
  return JSON.parse(json.result.content[0].text);
}

function insertRow(opts: {
  id: string;
  type: "control" | "task" | "broadcast" | "reply" | "message" | "ack";
  priority?: "high" | "normal" | "low";
  from?: string;
  createdAt: string;
  taskId?: string | null;
  metaJson?: string | null;
}) {
  db.run(
    `INSERT INTO inbox (id, session_name, type, priority, content, from_session, acked, created_at, task_id, network_id, meta_json)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?10)`,
    [
      opts.id,
      NODE_ALIAS,
      opts.type,
      opts.priority ?? "normal",
      `body:${opts.id}`,
      opts.from ?? "peer-agent",
      opts.createdAt,
      opts.taskId ?? null,
      netId,
      opts.metaJson ?? null,
    ],
  );
}

function seed31RepliesAndMessagesPlus1SchedulerTask() {
  const expectedRepliesAndMsgs: string[] = [];
  const highReplies: string[] = [];
  const normRepliesAndMsgs: string[] = [];
  const taskId = `sched_task_6773_${stamp}`;

  db.transaction(() => {
    // 10 older self-replies (from_session = NODE_ALIAS, normal)
    for (let i = 0; i < 10; i++) {
      const id = `self_reply_${String(i).padStart(2, "0")}`;
      insertRow({
        id,
        type: "reply",
        priority: "normal",
        from: NODE_ALIAS,
        createdAt: `2026-12-20 00:${String(i).padStart(2, "0")}:00`,
      });
      normRepliesAndMsgs.push(id);
    }
    // 6 older high-priority external peer chain_* replies (even high priority replies must not starve tasks!)
    for (let i = 0; i < 6; i++) {
      const id = `chain_reply_hi_${String(i).padStart(2, "0")}`;
      insertRow({
        id,
        type: "reply",
        priority: "high",
        from: `chain_peer_${i}`,
        createdAt: `2026-12-20 01:${String(i).padStart(2, "0")}:00`,
      });
      highReplies.push(id);
    }
    // 5 older normal external peer chain_* replies
    for (let i = 0; i < 5; i++) {
      const id = `chain_reply_norm_${String(i).padStart(2, "0")}`;
      insertRow({
        id,
        type: "reply",
        priority: "normal",
        from: `chain_peer_${i}`,
        createdAt: `2026-12-20 02:${String(i).padStart(2, "0")}:00`,
      });
      normRepliesAndMsgs.push(id);
    }
    // 10 older normal messages
    for (let i = 0; i < 10; i++) {
      const id = `old_msg_${String(i).padStart(2, "0")}`;
      insertRow({
        id,
        type: "message",
        priority: "normal",
        from: "peer-notifier",
        createdAt: `2026-12-20 03:${String(i).padStart(2, "0")}:00`,
      });
      normRepliesAndMsgs.push(id);
    }
    // 1 newer normal scheduler task arriving 4 days later
    insertRow({
      id: taskId,
      taskId,
      type: "task",
      priority: "normal",
      from: "scheduler",
      createdAt: "2026-12-24 12:00:00",
    });
  });

  expectedRepliesAndMsgs.push(...highReplies, ...normRepliesAndMsgs);
  expect(expectedRepliesAndMsgs).toHaveLength(31);
  return { taskId, expectedAll: [taskId, ...expectedRepliesAndMsgs] };
}

beforeAll(async () => {
  ({ db } = await import("./db.js"));
  const { register, createNetworkTokenForNode } = await import("./auth.js");
  const { bootServer } = await import("./server.js");

  const reg = register(`starve6773_owner_${stamp}`, "Starve6773!StrongA1");
  expect(reg.ok).toBe(true);
  netId = reg.network_id!;
  const ownerId = reg.user!.user_id;

  const minted = createNetworkTokenForNode(ownerId, netId, NODE_ALIAS, NODE_ID);
  expect(minted.ok).toBe(true);
  nodeToken = minted.token!;

  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
}, 30_000);

beforeEach(() => {
  db.run("DELETE FROM inbox WHERE network_id = ?1", [netId]);
});

afterAll(() => {
  try { db.run("DELETE FROM inbox WHERE network_id = ?1", [netId]); } catch {}
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6773 get_inbox work-first ordering prevents reply/message starvation", () => {
  test("empty filtered inbox skips both page queries and still validates cursors", async () => {
    insertRow({ id: "excluded", type: "task", createdAt: "2026-12-01 00:00:00" });
    const reads = spyOn(db, "all");
    try {
      for (const human_first of [false, true]) {
        const opts = { human_first, types: ["reply"] };
        expect(await callInbox(opts)).toEqual({
          ok: true, messages: [], total_pending: 0, has_more: false, next_cursor: null,
          ...(human_first ? { human_inbox: { version: 1, mode: "metadata-keyset", examined: 0 } } : {}),
        });
        expect((await callInbox({ ...opts, cursor: "invalid" })).error).toBe("invalid_cursor");
      }
      expect(reads.mock.calls.filter(([sql]) => /FROM inbox WHERE.*ORDER BY/s.test(String(sql)))).toHaveLength(0);
    } finally {
      reads.mockRestore();
    }
  });

  test("human_first stops after reaching the receipt tail, never at a fixed work depth", async () => {
    const createdAt = "2026-12-01 00:00:00";
    db.transaction(() => {
      for (let i = 0; i < 768; i++) insertRow({ id: "receipt_" + i, type: "reply", createdAt });
      insertRow({ id: "ordinary", type: "task", createdAt });
    });
    const opts = { human_first: true, limit: 20 };
    const page = await callInbox(opts);
    expect(page.total_pending).toBe(769);
    expect(page.human_inbox.examined).toBeLessThanOrEqual(256);
    expect(page.messages[0].id).toBe("ordinary");
    expect(page.messages[19].id).toBe("receipt_18");
    expect(page.has_more).toBe(true);
    expect((await callInbox({ ...opts, cursor: page.next_cursor })).messages[0].id).toBe("receipt_19");

    db.transaction(() => {
      for (let i = 0; i < 256; i++) insertRow({ id: "worker_" + i, type: "task", createdAt });
      insertRow({ id: "human", type: "task", priority: "low", createdAt,
        metaJson: JSON.stringify({ auth_origin: "user", voice_call: true }) });
    });
    const deep = await callInbox(opts);
    expect(deep.total_pending).toBe(1026);
    expect(deep.messages[0].id).toBe("human");
    expect(deep.messages[1].id).toBe("ordinary");
    expect(deep.human_inbox.examined).toBeLessThanOrEqual(512);
  });

  test("31 older unread replies/messages never starve a newer normal scheduler task out of limit=20 (both human_first=true and plain)", async () => {
    const { taskId, expectedAll } = seed31RepliesAndMessagesPlus1SchedulerTask();

    for (const humanFirst of [true, false]) {
      const p1 = await callInbox({ limit: 20, ...(humanFirst ? { human_first: true } : {}) });
      expect(p1.ok).toBe(true);
      expect(p1.total_pending).toBe(32);
      expect(p1.messages).toHaveLength(20);
      expect(p1.has_more).toBe(true);
      expect(typeof p1.next_cursor).toBe("string");
      // The newer normal scheduler task MUST be #1 on page 1, ahead of all 31 older replies/messages.
      expect(p1.messages[0].id).toBe(taskId);
      expect(p1.messages[0].type).toBe("task");
      expect(p1.messages[0].from_session).toBe("scheduler");
      // Internal pagination columns never leak.
      expect(p1.messages[0]._type_rank).toBeUndefined();
      expect(p1.messages[0]._priority_rank).toBeUndefined();
      expect(p1.messages[0]._fifo_id).toBeUndefined();

      // Traverse all remaining pages via next_cursor -> exact 32 rows, 0 duplicates, 0 omissions.
      const collected = p1.messages.map((m: any) => m.id);
      let cursor: string | null = p1.next_cursor;
      let pages = 1;
      while (cursor) {
        pages++;
        const next = await callInbox({ limit: 20, cursor, ...(humanFirst ? { human_first: true } : {}) });
        expect(next.ok).toBe(true);
        expect(next.total_pending).toBe(32);
        collected.push(...next.messages.map((m: any) => m.id));
        if (!next.has_more) {
          expect(next.next_cursor).toBeNull();
          break;
        }
        cursor = next.next_cursor;
        expect(pages).toBeLessThan(10);
      }
      expect(pages).toBe(2);
      expect(collected).toHaveLength(32);
      expect(new Set(collected).size).toBe(32);
      expect(collected).toEqual(expectedAll);
    }
  });

  test("full total order across human, control(high), task(normal), broadcast(normal), and reply/message/ack + lossless multi-page cursor & mid-stream ACK", async () => {
    const humanMeta = JSON.stringify({
      auth_origin: "user",
      source: "dashboard-chat",
      client_request_id: "dreq_0123456789abcdef0123456789abcdef",
    });

    db.transaction(() => {
      // Older high-priority reply & message & ack
      insertRow({ id: "old_hi_reply", type: "reply", priority: "high", createdAt: "2026-12-01 00:00:00" });
      insertRow({ id: "old_hi_msg", type: "message", priority: "high", createdAt: "2026-12-01 00:01:00" });
      insertRow({ id: "old_ack", type: "ack", priority: "high", createdAt: "2026-12-01 00:02:00" });
      // Newer work items
      insertRow({ id: "work_ctrl_hi", type: "control", priority: "high", createdAt: "2026-12-24 10:00:00" });
      insertRow({ id: "work_task_norm", type: "task", priority: "normal", from: "scheduler", createdAt: "2026-12-24 11:00:00" });
      insertRow({ id: "work_bcast_norm", type: "broadcast", priority: "normal", createdAt: "2026-12-24 11:05:00" });
      // Authenticated human task arriving latest
      insertRow({ id: "human_task_norm", type: "task", priority: "normal", createdAt: "2026-12-24 12:00:00", metaJson: humanMeta });
    });

    const wantHumanFirst = [
      "human_task_norm",
      "work_ctrl_hi",
      "work_task_norm",
      "work_bcast_norm",
      "old_hi_reply",
      "old_hi_msg",
      "old_ack",
    ];
    const wantPlain = [
      "work_ctrl_hi",
      "work_task_norm",
      "work_bcast_norm",
      "human_task_norm",
      "old_hi_reply",
      "old_hi_msg",
      "old_ack",
    ];

    for (const [humanFirst, want] of [[true, wantHumanFirst], [false, wantPlain]] as const) {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const p = await callInbox({ limit: 2, ...(humanFirst ? { human_first: true } : {}), ...(cursor ? { cursor } : {}) });
        expect(p.ok).toBe(true);
        seen.push(...p.messages.map((m: any) => m.id));
        if (!p.has_more) {
          expect(p.next_cursor).toBeNull();
          break;
        }
        cursor = p.next_cursor;
      }
      expect(seen).toEqual(want);
    }

    // Mid-stream ACK across work -> non-work transition in human_first mode (page size 3 -> ends on work_task_norm, bucket=1)
    const p1 = await callInbox({ limit: 3, human_first: true });
    expect(p1.messages.map((m: any) => m.id)).toEqual(wantHumanFirst.slice(0, 3));
    for (const m of p1.messages) {
      expect((await ackRow(m.id)).ok).toBe(true);
    }
    const rest: string[] = [];
    let cur: string | undefined = p1.next_cursor;
    while (cur) {
      const p = await callInbox({ limit: 2, human_first: true, cursor: cur });
      expect(p.ok).toBe(true);
      rest.push(...p.messages.map((m: any) => m.id));
      cur = p.has_more ? p.next_cursor : undefined;
    }
    expect(rest).toEqual(wantHumanFirst.slice(3));
  });

  test("explicit types=['reply'] and types=['message'] still filter strictly to requested type", async () => {
    seed31RepliesAndMessagesPlus1SchedulerTask();

    const repliesOnly = await callInbox({ limit: 50, types: ["reply"] });
    expect(repliesOnly.ok).toBe(true);
    expect(repliesOnly.total_pending).toBe(21);
    expect(repliesOnly.messages).toHaveLength(21);
    expect(repliesOnly.messages.every((m: any) => m.type === "reply")).toBe(true);
    expect(repliesOnly.has_more).toBe(false);

    const msgsOnly = await callInbox({ limit: 50, human_first: true, types: ["message"] });
    expect(msgsOnly.ok).toBe(true);
    expect(msgsOnly.total_pending).toBe(10);
    expect(msgsOnly.messages).toHaveLength(10);
    expect(msgsOnly.messages.every((m: any) => m.type === "message")).toBe(true);
    expect(msgsOnly.has_more).toBe(false);
  });

  test("human_first keeps a front-rank tie intact across metadata batches and cursors", async () => {
    const createdAt = "2026-12-01 00:00:00";
    const ids = Array.from({ length: 256 }, (_, i) => "front_" + i);
    db.transaction(() => {
      for (const id of ids) insertRow({ id, type: "task", createdAt });
      insertRow({ id: "front_human", type: "task", priority: "low", createdAt,
        metaJson: JSON.stringify({ auth_origin: "user", voice_call: true }) });
      db.run("UPDATE inbox SET front_rank = 42 WHERE network_id = ?1", [netId]);
      insertRow({ id: "tail", type: "reply", createdAt });
    });
    // The human is physically on batch two, but comes first within the tie.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 3; i++) {
      const page = await callInbox({ human_first: true, limit: 100, cursor });
      expect(page.messages[0].id).toBe(i === 0 ? "front_human" : ids[i * 100 - 1]);
      seen.push(...page.messages.map((m: { id: string }) => m.id));
      expect(page.has_more).toBe(i < 2);
      cursor = page.next_cursor;
    }
    expect(seen).toEqual(["front_human", ...ids, "tail"]);
  });

  test("SQLite & PostgreSQL translation compatibility for INBOX_WORK_TYPE_RANK_SQL and 6-column keyset tuple", async () => {
    const { sqliteToPostgres } = await import("./db-adapter.js");
    const { INBOX_WORK_TYPE_RANK_SQL } = await import("./inbox-cursor.js");

    const sampleSql = `SELECT id FROM inbox WHERE session_name = ?1 AND acked = 0
      AND (CASE WHEN front_rank IS NOT NULL THEN 0 ELSE 1 END,
           CASE WHEN front_rank IS NOT NULL THEN -front_rank ELSE 0 END,
           ${INBOX_WORK_TYPE_RANK_SQL},
           CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
           created_at, rowid) > (?2, ?3, ?4, ?5, ?6, ?7)
      ORDER BY ${INBOX_WORK_TYPE_RANK_SQL}, created_at, rowid LIMIT ?8`;
    const pg = sqliteToPostgres(sampleSql);
    expect(pg).not.toMatch(/\?\d+/);
    expect(pg).toContain("CASE WHEN type IN ('control', 'task', 'broadcast') THEN 0 ELSE 1 END");
    expect(pg).toContain("($2, $3, $4, $5, $6, $7)");
    expect(pg).toContain("LIMIT $8");
  });
});
