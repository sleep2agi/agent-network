import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { db } from "./db.js";
import { resetTaskQueueReceipt } from "./task-queue-receipt.js";
import { pendingInboxCount } from "./inbox-count.js";
import { registerTools } from "./tools.js";
import { CommHubError } from "../../agent-node/src/reply-reliability.js";
import { sendPeerReplyCompatible } from "../../agent-node/src/peer-reply-send.js";
import { __resetSSEClientsForTest, createSSEStream } from "./push.js";
import { eventBus } from "./event_bus.js";

const NET = "net_peer_reply_698";
const USER = "user_peer_reply_698";
const A = "peer-a-698";
const B = "peer-b-698";
const A_ID = "node-peer-a-698";
const B_ID = "node-peer-b-698";

type ToolHandler = (args: any) => Promise<{ content: Array<{ type: "text"; text: string }> }>;

const statusFailures = {
  tasks: { trigger: "test698_abort_terminal", column: "task_id", message: "test698 injected" },
  scheduled_task_runs: { trigger: "test698_abort_run", column: "run_id", message: "test698 injected run" },
};

// Fail the real write inside the transaction, on the selected fixture row only.
function abortStatusUpdate(table: keyof typeof statusFailures, id: string) {
  const { trigger, column, message } = statusFailures[table];
  const match = `OLD.${column} = '${id.replaceAll("'", "''")}'`;
  const create = `CREATE TRIGGER ${trigger} BEFORE UPDATE OF status ON ${table}`;
  if (db.dialect === "postgres") {
    db.exec(`CREATE FUNCTION ${trigger}() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION '${message}'; END; $$ LANGUAGE plpgsql;
      ${create} FOR EACH ROW WHEN (${match}) EXECUTE FUNCTION ${trigger}()`);
  } else {
    db.exec(`${create} WHEN ${match} BEGIN SELECT RAISE(ABORT, '${message}'); END`);
  }
}

function cleanup() {
  __resetSSEClientsForTest();
  for (const [table, { trigger }] of Object.entries(statusFailures)) {
    db.exec(db.dialect === "postgres"
      ? `DROP TRIGGER IF EXISTS ${trigger} ON ${table}; DROP FUNCTION IF EXISTS ${trigger}()`
      : `DROP TRIGGER IF EXISTS ${trigger}`);
  }
  for (const table of ["scheduled_task_runs", "scheduled_tasks", "tasks", "inbox", "task_events", "sessions", "api_tokens", "nodes", "rename_txn"]) {
    try { db.run(`DELETE FROM ${table} WHERE network_id = ?1`, [NET]); } catch {}
  }
  try { db.run("DELETE FROM network_members WHERE network_id = ?1", [NET]); } catch {}
  try { db.run("DELETE FROM networks WHERE network_id = ?1", [NET]); } catch {}
  try { db.run("DELETE FROM users WHERE user_id = ?1", [USER]); } catch {}
}

function seed() {
  db.run("INSERT INTO users (user_id, username, password_hash, role, created_at) VALUES (?1, ?1, 'x', 'user', datetime('now'))", [USER]);
  db.run("INSERT INTO networks (network_id, network_name, owner_id, created_at) VALUES (?1, ?1, ?2, datetime('now'))", [NET, USER]);
  db.run("INSERT INTO network_members (user_id, network_id, role, joined_at) VALUES (?1, ?2, 'owner', datetime('now'))", [USER, NET]);
  for (const [alias, nodeId] of [[A, A_ID], [B, B_ID]] as const) {
    db.run(
      "INSERT INTO nodes (node_id, node_name, alias, network_id, hostname, config_snapshot, created_at, updated_at, lifecycle_state) VALUES (?1, ?2, ?2, ?3, 'host', ?4, datetime('now'), datetime('now'), 'active')",
      [nodeId, alias, NET, JSON.stringify({ peer_reply_inbox_capable: true })],
    );
    db.run(
      "INSERT INTO sessions (resume_id, alias, status, node_id, network_id, peer_reply_inbox_capable, updated_at, last_seen_at) VALUES (?1, ?2, 'idle', ?3, ?4, 1, datetime('now'), datetime('now'))",
      [`resume-${alias}`, alias, nodeId, NET],
    );
    createSSEStream(alias, NET);
    db.run(
      "INSERT INTO api_tokens (token_id, token_hash, user_id, network_id, name, scope, bound_node_id) VALUES (?1, ?2, ?3, ?4, ?5, 'network', ?6)",
      [`token-${alias}`, `hash-token-${alias}`, USER, NET, `node:${alias}`, nodeId],
    );
  }
}

function toolsFor(alias: string): Record<string, ToolHandler> {
  const server = new McpServer({ name: "peer-reply-698", version: "0" }) as any;
  const tools: Record<string, ToolHandler> = {};
  const original = server.tool.bind(server);
  server.tool = (name: string, description: string, schema: any, handler: ToolHandler) => {
    tools[name] = handler;
    return original(name, description, schema, handler);
  };
  registerTools(server, undefined, NET, USER, alias, true, `token-${alias}`);
  return tools;
}

async function call(handler: ToolHandler, args: any) {
  const result = await handler(args);
  return JSON.parse(result.content[0].text);
}

async function callOrThrow(handler: ToolHandler, args: any) {
  const payload = await call(handler, args);
  if (payload?.ok === false) {
    throw new CommHubError(`app-level rejection: ${payload.error}`, {
      code: payload.error,
      payload,
      appLevel: true,
    });
  }
  return payload;
}

async function dispatch(from: string, to: string, content: string): Promise<string> {
  const sent = await call(toolsFor(from).send_task, { alias: to, task: content, priority: "normal" });
  expect(sent.ok).toBe(true);
  return sent.task_id ?? sent.message_id;
}

function task(taskId: string) {
  return db.get<any>("SELECT * FROM tasks WHERE task_id = ?1", taskId);
}

function replies(taskId: string) {
  return db.all<any>("SELECT * FROM inbox WHERE in_reply_to = ?1 ORDER BY rowid", taskId);
}

function bindScheduledRun(taskId: string): { runId: string; scheduleId: string } {
  const suffix = crypto.randomUUID();
  const runId = `srun_${suffix}`;
  const scheduleId = `sched_${suffix}`;
  db.run(
    `INSERT INTO scheduled_tasks
       (schedule_id, network_id, name, target_node_id, target_alias, task_content, priority,
        schedule_type, schedule_json, timezone, status, next_run_at)
     VALUES (?1, ?2, 'peer reply schedule', ?3, ?4, 'scheduled peer task', 'normal',
             'interval', '{"type":"interval","every_seconds":3600}', 'UTC', 'active', datetime('now', '+1 hour'))`,
    [scheduleId, NET, B_ID, B],
  );
  db.run(
    `INSERT INTO scheduled_task_runs
       (run_id, schedule_id, network_id, scheduled_for, task_id, status, completed_at)
     VALUES (?1, ?2, ?3, datetime('now'), ?4, 'delivered', NULL)`,
    [runId, scheduleId, NET, taskId],
  );
  return { runId, scheduleId };
}

beforeEach(() => { cleanup(); seed(); });
afterAll(cleanup);

describe("#3799 delivery acknowledgement with a terminal reply", () => {
  for (const tool of ["send_peer_reply", "send_reply"]) {
    test(tool + " confirms just the worker's delivery even if the worker never sends a later ACK", async () => {
      const taskId = await dispatch(A, B, "work " + tool);
      const worker = toolsFor(B);
      const result = await call(worker[tool], {
        alias: A, text: "result", status: "replied", in_reply_to: taskId, ack_inbox_id: taskId,
      });
      expect(result.ok).toBe(true);
      expect(pendingInboxCount(B, NET)).toBe(0);
      expect(result.acked_inbox_id).toBe(taskId);
      expect(task(taskId).status).toBe("replied");
      const [reply] = replies(taskId);
      expect(reply).toMatchObject({ type: "reply", session_name: A, from_session: B, acked: 0 });
      expect((await call(worker.ack_inbox, { alias: B, message_id: reply.id })).ok).toBe(false);
      expect(pendingInboxCount(A, NET)).toBe(1);
      expect((await call(toolsFor(A).ack_inbox, { alias: A, message_id: reply.id })).ok).toBe(true);
      expect(pendingInboxCount(A, NET)).toBe(0);
    });
  }

  test("offers the option on bound task rows only and preserves the old reply shape", async () => {
    const taskId = await dispatch(A, B, "legacy handoff");
    const worker = toolsFor(B);
    for (const opts of [{}, { human_first: true }, { message_id: taskId }]) {
      const { messages } = await call(worker.get_inbox, { alias: B, ...opts });
      expect(messages[0].reply_ack_capable).toBe(true);
      expect(messages[0]).not.toHaveProperty("_delivery_node_id");
    }
    const r = await call(worker.send_peer_reply, { alias: A, text: "ok", in_reply_to: taskId });
    expect(r.ok).toBe(true);
    expect(r).not.toHaveProperty("acked_inbox_id");
    expect(pendingInboxCount(B, NET)).toBe(1);
    expect((await call(worker.ack_inbox, { alias: B, message_id: taskId })).ok).toBe(true);
    const { messages } = await call(toolsFor(A).get_inbox, { alias: A });
    expect(messages[0].type).toBe("reply");
    expect(messages[0]).not.toHaveProperty("reply_ack_capable");
  });

  test("a legacy task without a matching node binding uses separate ACKs", async () => {
    const taskId = await dispatch(A, B, "legacy task");
    db.run("UPDATE tasks SET to_node_id = NULL WHERE task_id = ?1", [taskId]);
    const worker = toolsFor(B);
    const { messages } = await call(worker.get_inbox, { alias: B });
    expect(messages[0]).not.toHaveProperty("reply_ack_capable");
    expect((await call(worker.send_reply, { alias: A, in_reply_to: taskId, text: "ok" })).ok).toBe(true);
    expect(pendingInboxCount(B, NET)).toBe(1);
    expect((await call(worker.ack_inbox, { alias: B, message_id: taskId })).ok).toBe(true);
  });

  test("a re-dispatch can only close its current transport, never the previous or adjacent row", async () => {
    const taskId = await dispatch(A, B, "retry with same logical task");
    const other = await dispatch(A, B, "unrelated");
    const current = "new-" + taskId;
    db.run("UPDATE inbox SET acked = 1 WHERE id = ?1", [taskId]);
    db.run(
      `INSERT INTO inbox (id, task_id, session_name, node_id, type, content, network_id, requires_response)
       SELECT ?1, task_id, session_name, node_id, type, content, network_id, requires_response FROM inbox WHERE id = ?2`,
      [current, taskId],
    );
    const readCurrent = async () => (await call(toolsFor(B).get_inbox, { alias: B, message_id: current })).messages[0];
    expect(await readCurrent()).not.toHaveProperty("reply_ack_capable");
    resetTaskQueueReceipt(taskId, current);
    expect((await readCurrent()).reply_ack_capable).toBe(true);
    const worker = toolsFor(B);
    const args = { alias: A, in_reply_to: taskId, text: "new answer" };
    expect((await call(worker.send_peer_reply, { ...args, ack_inbox_id: taskId })).error).toBe("reply_ack_mismatch");
    expect(task(taskId).status).toBe("delivered");
    expect(replies(taskId)).toHaveLength(0);
    const done = await call(worker.send_peer_reply, { ...args, ack_inbox_id: current });
    expect(done.acked_inbox_id).toBe(current);
    const pending = await call(worker.get_inbox, { alias: B });
    expect(pending.messages.map((m: { id: string }) => m.id)).toEqual([other]);
  });

  test("a failed, queued, or foreign reply cannot opt into a delivery ACK", async () => {
    const taskId = await dispatch(A, B, "bound worker only");
    const args = { alias: A, text: "result", in_reply_to: taskId, ack_inbox_id: taskId };
    for (const extra of [{ status: "failed" }, { status: "cancelled" }, { queue_inbox_id: taskId }]) {
      expect((await call(toolsFor(B).send_reply, { ...args, ...extra })).ok).toBe(false);
    }
    expect((await call(toolsFor(A).send_peer_reply, args)).ok).toBe(false);
    expect(task(taskId).status).toBe("delivered");
    expect(replies(taskId)).toHaveLength(0);
    expect(pendingInboxCount(B, NET)).toBe(1);
  });

  test("another delivery cannot settle this task or consume any inbox row", async () => {
    const taskId = await dispatch(A, B, "first");
    const another = await dispatch(A, B, "second");
    const worker = toolsFor(B);
    const args = { alias: A, in_reply_to: taskId, text: "no cross-ack" };
    for (const id of [another, "unknown"]) {
      const r = await call(worker.send_peer_reply, { ...args, ack_inbox_id: id });
      expect(r.ok).toBe(false);
      expect(task(taskId).status).toBe("delivered");
      expect(replies(taskId)).toHaveLength(0);
      expect(pendingInboxCount(B, NET)).toBe(2);
    }
  });
});

describe("#698 atomic peer reply", () => {
  test("exact bound token works even when sessions.node_id is NULL", async () => {
    const taskId = await dispatch(A, B, "session row is not identity");
    db.run("UPDATE sessions SET node_id = NULL WHERE alias = ?1 AND network_id = ?2", [B, NET]);
    const result = await call(toolsFor(B).send_peer_reply, {
      alias: A, text: "bound-token wins", in_reply_to: taskId, status: "replied",
    });
    // 2026-10-31 —— #3275：send_peer_reply 的形状（此前只断言 ok）。
    // 三键各有用处：message_id 是这条回复的收据；session_status 让调用方不必再查一次
    // 「我这边的会话现在是什么状态」——原子性就体现在这里：回复落库与会话状态是同一次写。
    expect(Object.keys(result).sort()).toEqual(["message_id", "ok", "session_status"]);
    expect(result.session_status).toBe("idle");
    expect(result.ok).toBe(true);
    expect(task(taskId).status).toBe("replied");
  });

  test("a rollback heartbeat clears the current-session capability before any peer write", async () => {
    const tools = toolsFor(A);
    await call(tools.report_status, {
      resume_id: `resume-${A}`, alias: A, status: "idle", node_id: A_ID,
      config_snapshot: { config_update_capable: true, peer_reply_inbox_capable: true },
    });
    expect(db.get<any>(
      "SELECT peer_reply_inbox_capable FROM sessions WHERE alias = ?1 AND network_id = ?2",
      A, NET,
    ).peer_reply_inbox_capable).toBe(1);
    await call(tools.report_status, {
      resume_id: `resume-${A}`, alias: A, status: "idle", node_id: A_ID,
      config_snapshot: { config_update_capable: true },
    });
    expect(db.get<any>(
      "SELECT peer_reply_inbox_capable FROM sessions WHERE alias = ?1 AND network_id = ?2",
      A, NET,
    ).peer_reply_inbox_capable).toBe(0);

    const taskId = await dispatch(A, B, "recipient rolled back");
    const result = await call(toolsFor(B).send_peer_reply, {
      alias: A, text: "must use legacy", in_reply_to: taskId, status: "replied",
    });
    expect(result).toEqual(expect.objectContaining({ ok: false, error: "peer_reply_unsupported" }));
    expect(task(taskId).status).toBe("delivered");
    expect(replies(taskId)).toHaveLength(0);
  });

  test("a capable but disconnected recipient commits atomically for reconnect drain", async () => {
    const taskId = await dispatch(A, B, "recipient disconnected");
    __resetSSEClientsForTest();
    const result = await call(toolsFor(B).send_peer_reply, {
      alias: A, text: "stored for reconnect", in_reply_to: taskId, status: "replied",
    });
    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(task(taskId)).toEqual(expect.objectContaining({ status: "replied", result: "stored for reconnect" }));
    expect(replies(taskId)).toHaveLength(1);
  });

  test("recipient capability is bound to the exact canonical alias, not another session on the same node", async () => {
    const taskId = await dispatch(A, B, "same node must not lend capability across aliases");
    db.run(
      "UPDATE sessions SET peer_reply_inbox_capable = 0 WHERE alias = ?1 AND network_id = ?2",
      [A, NET],
    );
    db.run(
      `INSERT INTO sessions
         (resume_id, alias, status, node_id, network_id, peer_reply_inbox_capable, updated_at, last_seen_at)
       VALUES ('resume-wrong-alias-698', 'wrong-alias-698', 'idle', ?1, ?2, 1,
               datetime('now', '+1 minute'), datetime('now', '+1 minute'))`,
      [A_ID, NET],
    );
    const result = await call(toolsFor(B).send_peer_reply, {
      alias: A, text: "must not borrow wrong alias capability", in_reply_to: taskId, status: "replied",
    });
    expect(result).toEqual(expect.objectContaining({ ok: false, error: "peer_reply_unsupported" }));
    expect(task(taskId)).toEqual(expect.objectContaining({ status: "delivered", result: null }));
    expect(replies(taskId)).toHaveLength(0);
  });

  test("origin rename during work routes the terminal reply to the canonical alias and stable node", async () => {
    const taskId = await dispatch(A, B, "origin will rename");
    const renamed = `${A}-renamed`;
    db.run(
      `INSERT INTO rename_txn (txn_id, network_id, old_alias, new_alias, status, committed_at)
       VALUES (?1, ?2, ?3, ?4, 'committed', datetime('now'))`,
      [`rtxn-${crypto.randomUUID()}`, NET, A, renamed],
    );
    db.run("UPDATE nodes SET alias = ?1 WHERE node_id = ?2 AND network_id = ?3", [renamed, A_ID, NET]);
    db.run("UPDATE sessions SET alias = ?1 WHERE node_id = ?2 AND network_id = ?3", [renamed, A_ID, NET]);
    eventBus.emit("rename-committed", {
      networkId: NET, old_alias: A, new_alias: renamed, node_id: A_ID,
    });
    const result = await call(toolsFor(B).send_peer_reply, {
      alias: A, text: "reply after rename", in_reply_to: taskId, status: "replied",
    });
    expect(result.ok).toBe(true);
    expect(task(taskId).status).toBe("replied");
    expect(replies(taskId)).toEqual([
      expect.objectContaining({ session_name: renamed, node_id: A_ID, requires_response: "none" }),
    ]);
  });

  test("legacy caller or recipient capability downgrade returns unsupported with zero writes", async () => {
    for (const mode of ["caller-unbound", "recipient-downgraded", "legacy-task-origin"] as const) {
      cleanup(); seed();
      const taskId = await dispatch(A, B, `compat-${mode}`);
      if (mode === "caller-unbound") {
        db.run("UPDATE api_tokens SET bound_node_id = NULL WHERE token_id = ?1", [`token-${B}`]);
      } else if (mode === "recipient-downgraded") {
        db.run("UPDATE sessions SET peer_reply_inbox_capable = 0 WHERE node_id = ?1 AND network_id = ?2", [A_ID, NET]);
      } else {
        db.run("UPDATE tasks SET from_node_id = NULL WHERE task_id = ?1", [taskId]);
      }
      const result = await call(toolsFor(B).send_peer_reply, {
        alias: A, text: "must fall back", in_reply_to: taskId, status: "replied",
      });
      expect(result).toEqual(expect.objectContaining({
        ok: false,
        error: mode === "legacy-task-origin" ? "peer_reply_origin_not_node" : "peer_reply_unsupported",
        reply_queued: false,
      }));
      expect(task(taskId)).toEqual(expect.objectContaining({ status: "delivered", result: null }));
      expect(replies(taskId)).toHaveLength(0);
    }
  });

  test("old Hub or legacy recipient falls back once and terminalizes the original", async () => {
    for (const mode of ["old-hub", "legacy-recipient"] as const) {
      cleanup(); seed();
      const taskId = await dispatch(A, B, `mixed-${mode}`);
      if (mode === "legacy-recipient") {
        db.run("UPDATE sessions SET peer_reply_inbox_capable = 0 WHERE node_id = ?1 AND network_id = ?2", [A_ID, NET]);
      }
      const tools = toolsFor(B);
      let atomicCalls = 0;
      let legacyReplyCalls = 0;
      const routed = await sendPeerReplyCompatible({
        target: A, text: `fallback-${mode}`, taskId, failed: false, fromAlias: B,
      }, {
        sendAtomic: async (args) => {
          atomicCalls++;
          if (mode === "old-hub") {
            throw new CommHubError("JSON-RPC error: -32601: unknown tool send_peer_reply", { code: -32601 });
          }
          return callOrThrow(tools.send_peer_reply, {
            alias: args.target, text: args.text, in_reply_to: args.taskId, status: "replied",
          });
        },
        sendLegacyReply: async (args) => {
          legacyReplyCalls++;
          return callOrThrow(tools.send_reply, {
            alias: args.target, text: args.text, in_reply_to: args.taskId, status: "replied",
          });
        },
      });
      expect(routed.route).toBe("legacy-reply");
      expect([atomicCalls, legacyReplyCalls]).toEqual([1, 1]);
      expect(task(taskId)).toEqual(expect.objectContaining({ status: "replied", result: `fallback-${mode}` }));
      expect(replies(taskId)).toHaveLength(1);
      expect(db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id = ?1 AND requires_response = 'reply'",
        taskId,
      )?.n).toBe(0);
    }
  });

  test("node-id rotation falls back to alias-bound terminal send_reply", async () => {
    const taskId = await dispatch(A, B, "rotate B after dispatch");
    const rotatedNodeId = `${B_ID}-rotated`;
    db.run(
      "INSERT INTO nodes (node_id, node_name, alias, network_id, hostname, config_snapshot, created_at, updated_at, lifecycle_state) VALUES (?1, ?2, ?2, ?3, 'host-rotated', ?4, datetime('now'), datetime('now'), 'active')",
      [rotatedNodeId, B, NET, JSON.stringify({ peer_reply_inbox_capable: true })],
    );
    db.run("UPDATE api_tokens SET bound_node_id = ?1 WHERE token_id = ?2", [rotatedNodeId, `token-${B}`]);
    db.run("UPDATE sessions SET node_id = ?1 WHERE alias = ?2 AND network_id = ?3", [rotatedNodeId, B, NET]);

    const tools = toolsFor(B);
    let atomicCalls = 0;
    let legacyReplyCalls = 0;
    const routed = await sendPeerReplyCompatible({
      target: A, text: "result after identity rotation", taskId, failed: false, fromAlias: B,
    }, {
      sendAtomic: async (args) => {
        atomicCalls++;
        return callOrThrow(tools.send_peer_reply, {
          alias: args.target, text: args.text, in_reply_to: args.taskId, status: "replied",
        });
      },
      sendLegacyReply: async (args) => {
        legacyReplyCalls++;
        return callOrThrow(tools.send_reply, {
          alias: args.target, text: args.text, in_reply_to: args.taskId, status: "replied",
        });
      },
    });

    expect(routed.route).toBe("legacy-reply");
    expect([atomicCalls, legacyReplyCalls]).toEqual([1, 1]);
    expect(task(taskId)).toEqual(expect.objectContaining({ status: "replied", result: "result after identity rotation" }));
    expect(replies(taskId)).toHaveLength(1);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id = ?1", taskId)?.n).toBe(0);
  });

  test("compatibility send_reply cannot terminalize another node's task or target a third party", async () => {
    const taskId = await dispatch(A, B, "compatibility ownership boundary");

    const foreign = await call(toolsFor(A).send_reply, {
      alias: A, text: "foreign close attempt", in_reply_to: taskId, status: "replied",
    });
    expect(foreign).toEqual(expect.objectContaining({ ok: false, error: "reply_task_not_owned" }));
    expect(task(taskId)).toEqual(expect.objectContaining({ status: "delivered", result: null }));
    expect(replies(taskId)).toHaveLength(0);

    const wrongTarget = await call(toolsFor(B).send_reply, {
      alias: B, text: "wrong target attempt", in_reply_to: taskId, status: "replied",
    });
    expect(wrongTarget).toEqual(expect.objectContaining({ ok: false, error: "reply_target_mismatch" }));
    expect(task(taskId)).toEqual(expect.objectContaining({ status: "delivered", result: null }));
    expect(replies(taskId)).toHaveLength(0);

    const valid = await call(toolsFor(B).send_reply, {
      alias: A, text: "valid compatibility close", in_reply_to: taskId, status: "replied",
    });
    expect(valid.ok).toBe(true);
    expect(task(taskId)).toEqual(expect.objectContaining({ status: "replied", result: "valid compatibility close" }));
    expect(replies(taskId)).toHaveLength(1);
  });

  test("owner node terminalizes exact original and emits one no-response reply without a task row", async () => {
    const taskId = await dispatch(A, B, "do work");
    const result = await call(toolsFor(B).send_peer_reply, {
      alias: A,
      text: "done exactly once",
      in_reply_to: taskId,
      status: "replied",
    });
    expect(result.ok).toBe(true);
    expect(task(taskId)).toEqual(expect.objectContaining({ status: "replied", result: "done exactly once" }));
    expect(task(taskId).completed_at).toBeTruthy();
    expect(replies(taskId)).toHaveLength(1);
    expect(replies(taskId)[0]).toEqual(expect.objectContaining({
      session_name: A,
      node_id: A_ID,
      type: "reply",
      requires_response: "none",
      content: "done exactly once",
    }));
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id = ?1", taskId)?.n).toBe(0);
  });

  // #3259 收口 —— 迟到通道只对「终态但没成功交付过回复」的任务开放；
  // `replied` 的任务再补就是重复投递，仍然必须以 reply_task_terminal 拒绝。
  test("terminal replay is rejected and cannot deliver twice", async () => {
    const taskId = await dispatch(A, B, "idempotent work");
    const handler = toolsFor(B).send_peer_reply;
    expect((await call(handler, { alias: A, text: "first", in_reply_to: taskId, status: "replied" })).ok).toBe(true);
    const replay = await call(handler, { alias: A, text: "second", in_reply_to: taskId, status: "replied" });
    expect(replay).toEqual(expect.objectContaining({ ok: false, error: "reply_task_terminal", reply_queued: false }));
    expect(task(taskId).result).toBe("first");
    expect(replies(taskId)).toHaveLength(1);
  });

  test("all declared peer reply outcomes become exact terminal task states", async () => {
    for (const status of ["replied", "failed", "cancelled"] as const) {
      const taskId = await dispatch(A, B, `terminal-${status}`);
      const result = await call(toolsFor(B).send_peer_reply, {
        alias: A,
        text: `result-${status}`,
        in_reply_to: taskId,
        status,
      });
      expect(result.ok).toBe(true);
      expect(task(taskId)).toEqual(expect.objectContaining({
        status,
        result: `result-${status}`,
      }));
      expect(task(taskId).completed_at).toBeTruthy();
      expect(replies(taskId)).toHaveLength(1);
      expect(replies(taskId)[0].requires_response).toBe("none");
    }
  });

  test("foreign node and wrong origin target are rejected with zero writes", async () => {
    const taskId = await dispatch(A, B, "owned by B");
    const foreign = await call(toolsFor(A).send_peer_reply, { alias: A, text: "forge", in_reply_to: taskId, status: "replied" });
    expect(foreign).toEqual(expect.objectContaining({ ok: false, error: "reply_task_not_owned" }));
    const wrongTarget = await call(toolsFor(B).send_peer_reply, { alias: B, text: "misroute", in_reply_to: taskId, status: "replied" });
    expect(wrongTarget).toEqual(expect.objectContaining({ ok: false, error: "reply_target_mismatch" }));
    expect(task(taskId).status).toBe("delivered");
    expect(replies(taskId)).toHaveLength(0);
  });

  test("task update failure rolls back the reply inbox insert", async () => {
    const taskId = await dispatch(A, B, "atomic failure");
    abortStatusUpdate("tasks", taskId);
    await expect(call(toolsFor(B).send_peer_reply, {
      alias: A,
      text: "must rollback",
      ack_inbox_id: taskId,
      in_reply_to: taskId,
      status: "replied",
    })).rejects.toThrow("test698 injected");
    expect(pendingInboxCount(B, NET)).toBe(1);
    expect(task(taskId).status).toBe("delivered");
    expect(task(taskId).result).toBeNull();
    expect(replies(taskId)).toHaveLength(0);
  });

  test("node-token peer reply terminalizes the exact scheduled run in the same transaction", async () => {
    const taskId = await dispatch(A, B, "scheduled work");
    const { runId } = bindScheduledRun(taskId);
    const result = await call(toolsFor(B).send_peer_reply, {
      alias: A, text: "scheduled done", in_reply_to: taskId, status: "replied",
    });
    expect(result.ok).toBe(true);
    expect(task(taskId).status).toBe("replied");
    expect(db.get<any>("SELECT status, completed_at FROM scheduled_task_runs WHERE run_id = ?1", runId))
      .toEqual(expect.objectContaining({ status: "replied" }));
  });

  test("scheduled-run write failure rolls back task and reply inbox together", async () => {
    const taskId = await dispatch(A, B, "scheduled rollback");
    const { runId } = bindScheduledRun(taskId);
    abortStatusUpdate("scheduled_task_runs", runId);
    await expect(call(toolsFor(B).send_peer_reply, {
      alias: A, text: "must all roll back", in_reply_to: taskId, status: "replied",
    })).rejects.toThrow("test698 injected run");
    expect(task(taskId).status).toBe("delivered");
    expect(db.get<any>("SELECT status FROM scheduled_task_runs WHERE run_id = ?1", runId)?.status).toBe("delivered");
    expect(replies(taskId)).toHaveLength(0);
  });

  test("three exchanges leave only dispatched work rows and no open tasks", async () => {
    for (let i = 0; i < 3; i++) {
      const taskId = await dispatch(A, B, `work-${i}`);
      expect((await call(toolsFor(B).send_peer_reply, {
        alias: A,
        text: `result-${i}`,
        in_reply_to: taskId,
        status: "replied",
      })).ok).toBe(true);
    }
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE network_id = ?1", NET)?.n).toBe(3);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE network_id = ?1 AND status IN ('created','delivered','acked','running')", NET)?.n).toBe(0);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM inbox WHERE network_id = ?1 AND type = 'reply' AND requires_response = 'none'", NET)?.n).toBe(3);
  });
});
