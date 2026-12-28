// #6915 (parent #6893) — POST /api/tasks/:id/tree/recall, root-human descendant recall/retry/transfer,
// parent_task_id preservation, exact-64 truncated precision & PostgreSQL SQL compatibility.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-tree-ctrl-6915-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");

let hub: ReturnType<typeof Bun.serve>;
let base = "", netA = "";
let ownerUserId = "";
let memberTok = "", memberUsername = "";
let otherMemberTok = "", outsiderTok = "";
let cmdNodeTok = "";
const sfx = `${process.pid}_${Date.now()}`;
const cmdAlias = `tc-cmd-${sfx}`, cmdNodeId = `n_tc_cmd_${sfx}`;
const workerAAlias = `tc-wa-${sfx}`, workerANodeId = `n_tc_wa_${sfx}`;
const workerBAlias = `tc-wb-${sfx}`, workerBNodeId = `n_tc_wb_${sfx}`;

async function reqJson(method: string, path: string, token: string | null, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  const { addNetworkMember, createNetworkTokenForNode, register } = await import("./auth.js");
  expect(register(`tc_boot_${sfx}`, "TreeCtrl-0!", undefined, "boot").ok).toBe(true);

  const owner = register(`tc_owner_${sfx}`, "TreeCtrl-1!", undefined, "owner");
  ownerUserId = owner.user!.user_id; netA = owner.network_id!;

  memberUsername = `tc_mem_${sfx}`;
  const member = register(memberUsername, "TreeCtrl-2!", undefined, "mem");
  memberTok = member.token!;
  addNetworkMember(netA, member.user!.user_id, "member", ownerUserId, { agentAccess: "all" });

  const other = register(`tc_other_${sfx}`, "TreeCtrl-3!", undefined, "other");
  otherMemberTok = other.token!;
  addNetworkMember(netA, other.user!.user_id, "member", ownerUserId, { agentAccess: "all" });

  const outsider = register(`tc_out_${sfx}`, "TreeCtrl-4!", undefined, "out");
  outsiderTok = outsider.token!;

  cmdNodeTok = createNetworkTokenForNode(ownerUserId, netA, cmdAlias, cmdNodeId).token!;

  for (const [nid, al] of [[cmdNodeId, cmdAlias], [workerANodeId, workerAAlias], [workerBNodeId, workerBAlias]] as const) {
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, lifecycle_state)
       VALUES (?1, ?2, ?2, 'codex-app-server', ?3, ?4, 'active')
       ON CONFLICT(node_id) DO UPDATE SET alias=excluded.alias, lifecycle_state='active'`,
      [nid, al, netA, ownerUserId],
    );
    db.run(
      "INSERT INTO sessions (resume_id, alias, status, network_id, node_id, updated_at) VALUES (?1, ?2, 'idle', ?3, ?4, datetime('now'))",
      [`sdk-${nid}`, al, netA, nid],
    );
  }

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
}, 30_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

function seedTask(
  db: any,
  t: {
    id: string; parent?: string | null; fromName: string; fromNodeId?: string | null;
    toName: string; toNodeId: string; status: string; content?: string; result?: string | null;
    createdAt: string; withInbox?: boolean; runtimeSubmittedAt?: string | null;
  },
) {
  const meta = JSON.stringify({
    auth_origin: t.fromNodeId ? "node" : "user",
    ...(t.parent ? { parent_source: "explicit" } : {}),
  });
  db.run(
    `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, result, requires_response, created_at, delivered_at, runtime_submitted_at, expires_at, network_id, parent_task_id, meta_json)
     VALUES (?1, ?2, ?3, ?4, ?5, 'normal', ?6, ?7, ?8, 'reply', ?9, ?9, ?10, datetime('now', '+1 hour'), ?11, ?12, ?13)`,
    [
      t.id, t.fromNodeId ?? null, t.fromName, t.toNodeId, t.toName, t.status,
      t.content ?? `task ${t.id}`, t.result ?? null, t.createdAt, t.runtimeSubmittedAt ?? null, netA, t.parent ?? null, meta,
    ],
  );
  if (t.withInbox) {
    db.run(
      `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, from_session, requires_response, network_id, acked)
       VALUES (?1, ?1, ?2, ?3, 'task', 'normal', ?4, ?5, 'reply', ?6, 0)`,
      [t.id, t.toName, t.toNodeId, t.content ?? `task ${t.id}`, t.fromName, netA],
    );
  }
}

describe("#6915 task tree control, descendant intervention & exact-64 truncation", () => {
  test("1. POST /api/tasks/:id/tree/recall recalls non-terminal tree, preserves replied (#6880), enforces auth & idempotency", async () => {
    const { db } = await import("./db.js");
    const rootId = `tc_r1_${sfx}`, cDone = `tc_done_${sfx}`, cRun = `tc_run_${sfx}`, cWait = `tc_wait_${sfx}`, gcWait = `tc_gc_${sfx}`;
    seedTask(db, { id: rootId, fromName: memberUsername, toName: cmdAlias, toNodeId: cmdNodeId, status: "running", createdAt: "2026-12-28 08:30:01", withInbox: true });
    seedTask(db, { id: cDone, parent: rootId, fromName: cmdAlias, fromNodeId: cmdNodeId, toName: workerAAlias, toNodeId: workerANodeId, status: "replied", result: "已提交 PR 产物", createdAt: "2026-12-28 08:30:02" });
    seedTask(db, { id: cRun, parent: rootId, fromName: cmdAlias, fromNodeId: cmdNodeId, toName: workerBAlias, toNodeId: workerBNodeId, status: "running", createdAt: "2026-12-28 08:30:03", withInbox: true });
    seedTask(db, { id: cWait, parent: rootId, fromName: cmdAlias, fromNodeId: cmdNodeId, toName: workerAAlias, toNodeId: workerANodeId, status: "delivered", createdAt: "2026-12-28 08:30:04", withInbox: true });
    seedTask(db, { id: gcWait, parent: cWait, fromName: workerAAlias, fromNodeId: workerANodeId, toName: workerBAlias, toNodeId: workerBNodeId, status: "delivered", createdAt: "2026-12-28 08:30:05", withInbox: true });

    // Auth boundaries: node token 403, non-originator member 403, cross-network outsider 404
    expect((await reqJson("POST", `/api/tasks/${rootId}/tree/recall`, cmdNodeTok)).status).toBe(403);
    expect((await reqJson("POST", `/api/tasks/${rootId}/tree/recall`, otherMemberTok)).status).toBe(403);
    expect((await reqJson("POST", `/api/tasks/${rootId}/tree/recall`, outsiderTok)).status).toBe(404);

    // Root human originator recalls entire non-terminal tree; replied child is untouched
    const res = await reqJson("POST", `/api/tasks/${rootId}/tree/recall`, memberTok);
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.root_task_id).toBe(rootId);
    expect(new Set(res.json.recalled)).toEqual(new Set([gcWait, cWait, cRun, rootId]));
    expect(res.json.skipped_terminal).toEqual([{ task_id: cDone, status: "replied" }]);
    expect(res.json.truncated).toBe(false);

    // Verify DB state: replied preserved (#6880), others cancelled & inbox acked
    const doneRow = db.get<{ status: string; result: string }>("SELECT status, result FROM tasks WHERE task_id=?1", cDone);
    expect(doneRow).toEqual({ status: "replied", result: "已提交 PR 产物" });
    for (const id of [rootId, cRun, cWait, gcWait]) {
      expect(db.get<{ status: string }>("SELECT status FROM tasks WHERE task_id=?1", id)?.status).toBe("cancelled");
      expect(db.get<{ acked: number }>("SELECT acked FROM inbox WHERE task_id=?1", id)?.acked).toBe(1);
    }

    // Idempotent second call reports already_recalled and keeps skipped_terminal
    const replay = await reqJson("POST", `/api/tasks/${rootId}/tree/recall`, memberTok);
    expect(replay.status).toBe(200);
    expect(replay.json.recalled).toEqual([]);
    expect(new Set(replay.json.already_recalled)).toEqual(new Set([gcWait, cWait, cRun, rootId]));
    expect(replay.json.skipped_terminal).toEqual([{ task_id: cDone, status: "replied" }]);
  });

  test("2. Root human originator can recall/retry/transfer descendant unstarted tasks preserving parent_task_id, while uncertain is rejected (#6877)", async () => {
    const { db } = await import("./db.js");
    const root2 = `tc_r2_${sfx}`;
    const cRecall = `tc_crec_${sfx}`, cUncertain = `tc_cunc_${sfx}`, cRetry = `tc_cret_${sfx}`, cXfer = `tc_cxfr_${sfx}`;

    seedTask(db, { id: root2, fromName: memberUsername, toName: cmdAlias, toNodeId: cmdNodeId, status: "running", createdAt: "2026-12-28 08:31:00" });
    seedTask(db, { id: cRecall, parent: root2, fromName: cmdAlias, fromNodeId: cmdNodeId, toName: workerAAlias, toNodeId: workerANodeId, status: "delivered", createdAt: "2026-12-28 08:31:01", withInbox: true });
    seedTask(db, { id: cUncertain, parent: root2, fromName: cmdAlias, fromNodeId: cmdNodeId, toName: workerAAlias, toNodeId: workerANodeId, status: "failed", result: "submitted timeout", runtimeSubmittedAt: "2026-12-28 08:31:02", createdAt: "2026-12-28 08:31:02", withInbox: true });
    seedTask(db, { id: cRetry, parent: root2, fromName: cmdAlias, fromNodeId: cmdNodeId, toName: workerAAlias, toNodeId: workerANodeId, status: "failed", result: "Hub 确认任务未获开工许可，已退出队列。原消息已保留。", content: "重试子任务内容", createdAt: "2026-12-28 08:31:03", withInbox: true });
    seedTask(db, { id: cXfer, parent: root2, fromName: cmdAlias, fromNodeId: cmdNodeId, toName: workerAAlias, toNodeId: workerANodeId, status: "delivered", content: "改派子任务内容", createdAt: "2026-12-28 08:31:04", withInbox: true });

    const futureDeadline = new Date(Date.now() + 30 * 60_000).toISOString();
    db.run(
      `INSERT INTO task_queue_receipts (task_id, inbox_id, ticket, phase_no, budget_ms, snapshot) VALUES (?1, ?1, 'tk-u', 3, 60000, ?2)`,
      [cUncertain, JSON.stringify({ version: 1, phase: "uncertain", guarded: true, receipt_id: "11111111-1111-1111-1111-111111111111", deadline_at: futureDeadline })],
    );
    db.run(
      `INSERT INTO task_queue_receipts (task_id, inbox_id, ticket, phase_no, budget_ms, snapshot) VALUES (?1, ?1, 'tk-r', 3, 60000, ?2)`,
      [cRetry, JSON.stringify({ version: 1, phase: "not_started", guarded: true, receipt_id: "22222222-2222-2222-2222-222222222222", deadline_at: futureDeadline })],
    );
    db.run(
      `INSERT INTO task_queue_receipts (task_id, inbox_id, ticket, phase_no, budget_ms, snapshot) VALUES (?1, ?1, 'tk-x', 2, 60000, ?2)`,
      [cXfer, JSON.stringify({ version: 1, phase: "attention", guarded: true, receipt_id: "33333333-3333-3333-3333-333333333333", deadline_at: futureDeadline })],
    );

    // The UI must discover allowed actions through GET, without guessing from a failure message.
    const treePath = "/api/tasks/" + root2 + "/tree";
    const actions = (tree: { children: { task_id: string; queue?: { actions?: string[] } }[] }, id: string) =>
      tree.children.find(row => row.task_id === id)?.queue?.actions;
    const before = await reqJson("GET", treePath, memberTok);
    expect(before.status).toBe(200);
    expect(actions(before.json, cRetry)).toEqual(["retry", "transfer"]);
    expect(actions(before.json, cXfer)).toEqual(["transfer"]);
    expect(actions(before.json, cUncertain)).toBeUndefined();
    for (const actor of [otherMemberTok, cmdNodeTok]) {
      const readOnly = await reqJson("GET", treePath, actor);
      expect(readOnly.status).toBe(200);
      expect(actions(readOnly.json, cRetry)).toBeUndefined();
      expect(actions(readOnly.json, cXfer)).toBeUndefined();
    }
    expect((await reqJson("GET", treePath, outsiderTok)).status).toBe(404);

    // An already acknowledged delivery cannot be handed off, even if its receipt still says attention.
    db.run("UPDATE inbox SET acked=1 WHERE id=?1", [cXfer]);
    expect(actions((await reqJson("GET", treePath, memberTok)).json, cXfer)).toBeUndefined();
    db.run("UPDATE inbox SET acked=0 WHERE id=?1", [cXfer]);
    // A change of recipient is unavailable for attachments. A retry to the same worker is still safe.
    db.run("UPDATE tasks SET content=?1 WHERE task_id=?2", ["[Agent Network local attachments]", cRetry]);
    expect(actions((await reqJson("GET", treePath, memberTok)).json, cRetry)).toEqual(["retry"]);
    db.run("UPDATE tasks SET content=?1 WHERE task_id=?2", ["重试子任务内容", cRetry]);

    // Single descendant recall: non-originator 403, root human originator 200
    expect((await reqJson("POST", `/api/tasks/${cRecall}/recall`, otherMemberTok)).status).toBe(403);
    const recRes = await reqJson("POST", `/api/tasks/${cRecall}/recall`, memberTok);
    expect(recRes.status).toBe(200);
    expect(recRes.json.recalled).toBe(true);

    // Uncertain task (#6877) must be refused (409 queue_changed)
    const uncRes = await reqJson("POST", `/api/tasks/${cUncertain}/queue/retry`, memberTok, {
      receipt_id: "11111111-1111-1111-1111-111111111111", confirm: true,
    });
    expect(uncRes.status).toBe(409);

    // Non-originator & outsider cannot retry/transfer
    expect((await reqJson("POST", `/api/tasks/${cRetry}/queue/retry`, otherMemberTok, {
      receipt_id: "22222222-2222-2222-2222-222222222222", confirm: true,
    })).status).toBe(403);
    expect((await reqJson("POST", `/api/tasks/${cRetry}/queue/retry`, outsiderTok, {
      receipt_id: "22222222-2222-2222-2222-222222222222", confirm: true,
    })).status).toBe(403);

    // Root human originator retries unstarted failed child -> 200 and preserves parent_task_id
    const retRes = await reqJson("POST", `/api/tasks/${cRetry}/queue/retry`, memberTok, {
      receipt_id: "22222222-2222-2222-2222-222222222222", confirm: true,
    });
    expect(retRes.status).toBe(200);
    const retRow = db.get<{ parent_task_id: string | null; to_node_id: string | null }>(
      "SELECT parent_task_id, to_node_id FROM tasks WHERE task_id=?1", retRes.json.task_id,
    );
    expect(retRow).toEqual({ parent_task_id: root2, to_node_id: workerANodeId });

    // Root human originator transfers waiting child to idle workerB -> 200 and preserves parent_task_id
    const xferRes = await reqJson("POST", `/api/tasks/${cXfer}/queue/transfer`, memberTok, {
      receipt_id: "33333333-3333-3333-3333-333333333333", confirm: true, target_node_id: workerBNodeId,
    });
    expect(xferRes.status).toBe(200);
    const xferRow = db.get<{ parent_task_id: string | null; to_node_id: string | null }>(
      "SELECT parent_task_id, to_node_id FROM tasks WHERE task_id=?1", xferRes.json.task_id,
    );
    expect(xferRow).toEqual({ parent_task_id: root2, to_node_id: workerBNodeId });
    const after = await reqJson("GET", treePath, memberTok);
    expect(actions(after.json, cRetry)).toBeUndefined();
    expect(actions(after.json, cXfer)).toBeUndefined();
  });

  test("3. Exact-64 leaf children set truncated=false (and true once a deeper child exists) + PG SQL compat", async () => {
    const { db } = await import("./db.js");
    const { sqliteToPostgres } = await import("./db-adapter.js");
    const { TASK_TREE_MAX_NODES } = await import("./task-tree.js");
    const { TASK_TREE_CONTROL_SQL } = await import("./task-tree-control.js");

    const exactRoot = `tc_exact64_${sfx}`;
    seedTask(db, { id: exactRoot, fromName: memberUsername, toName: cmdAlias, toNodeId: cmdNodeId, status: "running", createdAt: "2026-12-28 08:32:00" });
    let firstLeaf = "";
    for (let i = 0; i < TASK_TREE_MAX_NODES; i++) {
      const cid = `tc_e64_${String(i).padStart(2, "0")}_${sfx}`;
      if (i === 0) firstLeaf = cid;
      seedTask(db, { id: cid, parent: exactRoot, fromName: cmdAlias, fromNodeId: cmdNodeId, toName: workerAAlias, toNodeId: workerANodeId, status: "delivered", createdAt: `2026-12-28 08:33:${String(i % 60).padStart(2, "0")}` });
    }
    const exactRes = await reqJson("GET", `/api/tasks/${exactRoot}/tree`, memberTok);
    expect(exactRes.status).toBe(200);
    expect(exactRes.json.children).toHaveLength(TASK_TREE_MAX_NODES);
    expect(exactRes.json.summary.truncated).toBe(false);

    // Adding 1 deeper child (depth 2) flips truncated to true
    seedTask(db, { id: `tc_e64_deep_${sfx}`, parent: firstLeaf, fromName: workerAAlias, fromNodeId: workerANodeId, toName: workerBAlias, toNodeId: workerBNodeId, status: "delivered", createdAt: "2026-12-28 08:34:00" });
    const deepRes = await reqJson("GET", `/api/tasks/${exactRoot}/tree`, memberTok);
    expect(deepRes.status).toBe(200);
    expect(deepRes.json.children).toHaveLength(TASK_TREE_MAX_NODES);
    expect(deepRes.json.summary.truncated).toBe(true);

    // PostgreSQL SQL translation compatibility
    for (const [name, sql] of Object.entries(TASK_TREE_CONTROL_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, `${name} translated`).toBeGreaterThan(0);
      expect(pg, `${name} no raw ?N`).not.toMatch(/\?\d+/);
      expect(pg, `${name} no SQLite-only fn`).not.toMatch(/\b(julianday|json_extract|datetime)\s*\(/i);
      expect(pg).toContain("$1");
    }
  });
});
