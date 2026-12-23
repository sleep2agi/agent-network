// #5379 Phase 1 — POST /api/tasks/:task_id/front, queue_mode='front',
// get_inbox front_rank ordering (plain + human_first + pagination),
// and /api/tasks queue:{bumpable,position} projection.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-front-"));
if (!process.env.COMMHUB_TEST_PG_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}

let hub: ReturnType<typeof Bun.serve>;
let base = "";
let netA = "";
let netB = "";
let ownerToken = "";
let adminToken = "";
let member1Token = "";
let member2Token = "";
let otherNetToken = "";
let workerToken = "";
let workerAlias = "";
let workerNodeId = "";

async function api(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = await res.json().catch(() => null);
  return { status: res.status, body: parsed as any };
}

async function mcpTool(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `req_${crypto.randomUUID().slice(0, 8)}`,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const raw = await res.text();
  const dataLines = raw.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
  const envelope = JSON.parse(dataLines.length ? dataLines[dataLines.length - 1]! : raw);
  const content = envelope?.result?.content?.[0]?.text;
  return content ? JSON.parse(content) : envelope;
}

async function sendTask(token: string, alias: string, content: string, opts: Record<string, unknown> = {}) {
  const res = await api(token, "POST", "/api/task", {
    alias,
    task: content,
    network_id: netA,
    ...opts,
  });
  return res;
}

async function clearPendingInbox(alias: string) {
  const { db } = await import("./db.js");
  db.run("UPDATE inbox SET acked = 1 WHERE session_name = ?1 AND network_id = ?2 AND acked = 0", [alias, netA]);
}

beforeAll(async () => {
  process.env.COMMHUB_AUTH_TOKEN ||= "legacy-front-test-token";
  const { db } = await import("./db.js");
  const { register, createNetworkTokenForNode } = await import("./auth.js");
  const stamp = Date.now();

  // Seed first user so subsequent users are non-global-admin (strict role & network isolation).
  register(`front_boot_${stamp}`, "FrontBoot-1!", undefined, "seed");

  const owner = register(`front_owner_${stamp}`, "FrontOwner-1!", undefined, "seed");
  netA = owner.network_id!;
  ownerToken = owner.token!;
  const ownerId = owner.user!.user_id;

  const adminUser = register(`front_admin_${stamp}`, "FrontAdmin-1!", undefined, "seed");
  adminToken = adminUser.token!;
  db.run(
    `INSERT INTO network_members (network_id, user_id, role, joined_at) VALUES (?1, ?2, 'admin', datetime('now'))
     ON CONFLICT(network_id, user_id) DO UPDATE SET role = 'admin'`,
    [netA, adminUser.user!.user_id],
  );

  const m1 = register(`front_m1_${stamp}`, "FrontM1-1!", undefined, "seed");
  member1Token = m1.token!;
  db.run(
    `INSERT INTO network_members (network_id, user_id, role, joined_at) VALUES (?1, ?2, 'member', datetime('now'))
     ON CONFLICT(network_id, user_id) DO UPDATE SET role = 'member'`,
    [netA, m1.user!.user_id],
  );

  const m2 = register(`front_m2_${stamp}`, "FrontM2-1!", undefined, "seed");
  member2Token = m2.token!;
  db.run(
    `INSERT INTO network_members (network_id, user_id, role, joined_at) VALUES (?1, ?2, 'member', datetime('now'))
     ON CONFLICT(network_id, user_id) DO UPDATE SET role = 'member'`,
    [netA, m2.user!.user_id],
  );

  const outsider = register(`front_other_${stamp}`, "FrontOther-1!", undefined, "seed");
  netB = outsider.network_id!;
  otherNetToken = outsider.token!;

  workerNodeId = `node_front_worker_${stamp}`;
  workerAlias = `front_worker_${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [workerNodeId, workerAlias, netA, ownerId],
  );
  const wt = createNetworkTokenForNode(ownerId, netA, workerAlias, workerNodeId);
  expect(wt.ok).toBe(true);
  workerToken = wt.token!;

  const mod = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  // Report online session so /api/task delivers with 200.
  const hb = await mcpTool(workerToken, "report_status", {
    resume_id: `r_${workerNodeId}`,
    alias: workerAlias,
    node_id: workerNodeId,
    status: "idle",
    network_id: netA,
  });
  expect(hb.ok).toBe(true);
}, 60_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#5379 Phase 1: queue front bump & ordering", () => {
  test("bumping a normal queued task jumps ahead of priority=high in both plain and human_first get_inbox", async () => {
    await clearPendingInbox(workerAlias);
    const highRes = await sendTask(member1Token, workerAlias, "urgent high task", { priority: "high" });
    const norm1Res = await sendTask(member1Token, workerAlias, "normal task 1", { priority: "normal" });
    const norm2Res = await sendTask(member1Token, workerAlias, "normal task 2", {
      priority: "normal",
      meta: { source: "dashboard-chat", client_request_id: `dreq_${"a".repeat(32)}` },
    });
    expect(highRes.status).toBe(200);
    expect(norm1Res.status).toBe(200);
    expect(norm2Res.status).toBe(200);

    const highId = highRes.body.task_id;
    const norm1Id = norm1Res.body.task_id;
    const norm2Id = norm2Res.body.task_id;

    // Before bumping: plain get_inbox puts high first.
    const beforePlain = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 10, network_id: netA });
    expect(beforePlain.messages.map((m: any) => m.task_id)).toEqual([highId, norm1Id, norm2Id]);

    // Bump norm1 (ordinary normal task, non-dashboard meta) to the front.
    const bump = await api(member1Token, "POST", `/api/tasks/${norm1Id}/front`, {
      client_request_id: "front_bump_1",
    });
    expect(bump.status).toBe(200);
    expect(bump.body).toEqual({
      ok: true,
      task_id: norm1Id,
      queue_position: "front",
      already: false,
    });

    // Plain get_inbox: bumped norm1 strictly beats priority=high.
    const afterPlain = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 10, network_id: netA });
    expect(afterPlain.messages.map((m: any) => m.task_id)).toEqual([norm1Id, highId, norm2Id]);

    // human_first=true get_inbox: bumped norm1 ALSO beats dashboard-chat human row and priority=high.
    const afterHuman = await mcpTool(workerToken, "get_inbox", {
      alias: workerAlias,
      limit: 10,
      network_id: netA,
      human_first: true,
    });
    expect(afterHuman.messages.map((m: any) => m.task_id)).toEqual([norm1Id, norm2Id, highId]);
  });

  test("repeated bump and duplicate client_request_id are idempotent without churning front_rank", async () => {
    await clearPendingInbox(workerAlias);
    const { db } = await import("./db.js");
    const t1 = (await sendTask(ownerToken, workerAlias, "idem task 1")).body.task_id;
    const t2 = (await sendTask(ownerToken, workerAlias, "idem task 2")).body.task_id;

    const b1 = await api(ownerToken, "POST", `/api/tasks/${t1}/front`, { client_request_id: "idem_req_1" });
    expect(b1.status).toBe(200);
    expect(b1.body).toEqual({ ok: true, task_id: t1, queue_position: "front", already: false });
    const rank1 = db.get<{ front_rank: number }>("SELECT front_rank FROM inbox WHERE id = ?1", t1)!.front_rank;
    expect(rank1).toBeGreaterThan(0);

    // Clicking again while already #1 at the front -> already:true and rank unchanged.
    const b1Repeat = await api(ownerToken, "POST", `/api/tasks/${t1}/front`);
    expect(b1Repeat.status).toBe(200);
    expect(b1Repeat.body).toEqual({ ok: true, task_id: t1, queue_position: "front", already: true });
    expect(db.get<{ front_rank: number }>("SELECT front_rank FROM inbox WHERE id = ?1", t1)!.front_rank).toBe(rank1);

    // Bump t2 -> strictly larger monotonic front_rank, t2 now ahead of t1.
    const b2 = await api(ownerToken, "POST", `/api/tasks/${t2}/front`, { client_request_id: "idem_req_2" });
    expect(b2.status).toBe(200);
    expect(b2.body).toEqual({ ok: true, task_id: t2, queue_position: "front", already: false });
    const rank2 = db.get<{ front_rank: number }>("SELECT front_rank FROM inbox WHERE id = ?1", t2)!.front_rank;
    expect(rank2).toBeGreaterThan(rank1);

    // Replaying t1's old client_request_id stays idempotent and does NOT overtake t2.
    const b1Replay = await api(ownerToken, "POST", `/api/tasks/${t1}/front`, { client_request_id: "idem_req_1" });
    expect(b1Replay.status).toBe(200);
    expect(b1Replay.body).toEqual({ ok: true, task_id: t1, queue_position: "front", already: true });
    expect(db.get<{ front_rank: number }>("SELECT front_rank FROM inbox WHERE id = ?1", t1)!.front_rank).toBe(rank1);

    const orderBefore = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 10, network_id: netA });
    expect(orderBefore.messages.map((m: any) => m.task_id)).toEqual([t2, t1]);

    // Intentional new bump of t1 with a fresh client_request_id moves t1 ahead of t2.
    const b1Again = await api(ownerToken, "POST", `/api/tasks/${t1}/front`, { client_request_id: "idem_req_3" });
    expect(b1Again.status).toBe(200);
    expect(b1Again.body).toEqual({ ok: true, task_id: t1, queue_position: "front", already: false });
    const rank3 = db.get<{ front_rank: number }>("SELECT front_rank FROM inbox WHERE id = ?1", t1)!.front_rank;
    expect(rank3).toBeGreaterThan(rank2);

    const orderAfter = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 10, network_id: netA });
    expect(orderAfter.messages.map((m: any) => m.task_id)).toEqual([t1, t2]);
  });

  test("same front_rank batch preserves arrival order and keyset pagination traverses bumped and ordinary rows losslessly", async () => {
    await clearPendingInbox(workerAlias);
    const { db } = await import("./db.js");

    const tOrdHigh = (await sendTask(ownerToken, workerAlias, "ord high", { priority: "high" })).body.task_id;
    const tOrdNorm = (await sendTask(ownerToken, workerAlias, "ord norm", { priority: "normal" })).body.task_id;
    const tTie1 = (await sendTask(ownerToken, workerAlias, "tie batch 1", { priority: "normal" })).body.task_id;
    const tTie2 = (await sendTask(ownerToken, workerAlias, "tie batch 2", { priority: "normal" })).body.task_id;
    const tTop = (await sendTask(ownerToken, workerAlias, "top bumped", { priority: "low" })).body.task_id;

    // Assign identical front_rank to tTie1 and tTie2, and a higher rank to tTop.
    const baseRank = Date.now() + 50_000;
    db.run("UPDATE inbox SET front_rank = ?1 WHERE id IN (?2, ?3)", [baseRank, tTie1, tTie2]);
    db.run("UPDATE inbox SET front_rank = ?1 WHERE id = ?2", [baseRank + 10, tTop]);

    const expectedOrder = [tTop, tTie1, tTie2, tOrdHigh, tOrdNorm];

    // Paginate limit=2 in plain mode.
    const plainSeen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await mcpTool(workerToken, "get_inbox", {
        alias: workerAlias,
        limit: 2,
        network_id: netA,
        ...(cursor ? { cursor } : {}),
      });
      plainSeen.push(...page.messages.map((m: any) => m.task_id));
      if (!page.has_more) break;
      expect(page.next_cursor).toBeTruthy();
      cursor = page.next_cursor;
    }
    expect(plainSeen).toEqual(expectedOrder);

    // Paginate limit=2 in human_first mode.
    const humanSeen: string[] = [];
    cursor = undefined;
    for (let i = 0; i < 10; i++) {
      const page = await mcpTool(workerToken, "get_inbox", {
        alias: workerAlias,
        limit: 2,
        network_id: netA,
        human_first: true,
        ...(cursor ? { cursor } : {}),
      });
      humanSeen.push(...page.messages.map((m: any) => m.task_id));
      if (!page.has_more) break;
      expect(page.next_cursor).toBeTruthy();
      cursor = page.next_cursor;
    }
    expect(humanSeen).toEqual(expectedOrder);
  });

  test("returns 409 already_started once acked, runtime-submitted, or claimed in task_queue_receipts", async () => {
    await clearPendingInbox(workerAlias);
    const { db } = await import("./db.js");

    // Case 1: inbox row acked via ack_inbox.
    const tAcked = (await sendTask(ownerToken, workerAlias, "already acked task")).body.task_id;
    const ackRes = await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: tAcked, network_id: netA });
    expect(ackRes.ok).toBe(true);
    const rAcked = await api(ownerToken, "POST", `/api/tasks/${tAcked}/front`);
    expect(rAcked.status).toBe(409);
    expect(rAcked.body).toMatchObject({
      ok: false,
      error: "already_started",
      message: "对方已经开始做这条了",
    });

    // Case 2: runtime_submitted_at set even while inbox.acked=0.
    const tSubmitted = (await sendTask(ownerToken, workerAlias, "already submitted task")).body.task_id;
    const markRes = await mcpTool(workerToken, "mark_tasks_runtime_submitted", { task_ids: [tSubmitted] });
    expect(markRes.ok).toBe(true);
    const rSubmitted = await api(ownerToken, "POST", `/api/tasks/${tSubmitted}/front`);
    expect(rSubmitted.status).toBe(409);
    expect(rSubmitted.body).toMatchObject({
      ok: false,
      error: "already_started",
      message: "对方已经开始做这条了",
    });

    // Case 3: task_queue_receipts claimed (phase_no=4) even while inbox.acked=0.
    const tClaimed = (await sendTask(ownerToken, workerAlias, "already claimed task")).body.task_id;
    db.run(
      `INSERT INTO task_queue_receipts (task_id, inbox_id, ticket, phase_no, budget_ms, snapshot)
       VALUES (?1, ?1, ?2, 4, 1800000, NULL)
       ON CONFLICT(task_id) DO UPDATE SET phase_no = 4`,
      [tClaimed, crypto.randomUUID()],
    );
    const rClaimed = await api(ownerToken, "POST", `/api/tasks/${tClaimed}/front`);
    expect(rClaimed.status).toBe(409);
    expect(rClaimed.body).toMatchObject({
      ok: false,
      error: "already_started",
      message: "对方已经开始做这条了",
    });
  });

  test("returns 409 not_queued for terminal tasks (replied, failed, expired, cancelled)", async () => {
    await clearPendingInbox(workerAlias);
    const { db } = await import("./db.js");

    for (const status of ["replied", "failed", "expired", "cancelled"] as const) {
      const id = (await sendTask(ownerToken, workerAlias, `terminal ${status} task`)).body.task_id;
      db.run("UPDATE tasks SET status = ?1, completed_at = datetime('now') WHERE task_id = ?2", [status, id]);
      const res = await api(ownerToken, "POST", `/api/tasks/${id}/front`);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        ok: false,
        error: "not_queued",
        message: "这条已经结束了",
      });
    }
  });

  test("enforces human utok_ only, sender or network owner/admin, and cross-network isolation", async () => {
    await clearPendingInbox(workerAlias);
    const taskId = (await sendTask(member1Token, workerAlias, "perm boundary task")).body.task_id;

    // Node token ntok_ -> 403 permission_denied.
    const byNode = await api(workerToken, "POST", `/api/tasks/${taskId}/front`);
    expect(byNode.status).toBe(403);
    expect(byNode.body).toMatchObject({ ok: false, error: "permission_denied" });

    // Same-network other regular member (not sender, not owner/admin) -> 403 permission_denied.
    const byOtherMember = await api(member2Token, "POST", `/api/tasks/${taskId}/front`);
    expect(byOtherMember.status).toBe(403);
    expect(byOtherMember.body).toMatchObject({ ok: false, error: "permission_denied" });

    // Cross-network user -> 404 task_not_found (no cross-network existence leak).
    const byOutsider = await api(otherNetToken, "POST", `/api/tasks/${taskId}/front`);
    expect(byOutsider.status).toBe(404);
    expect(byOutsider.body).toMatchObject({ ok: false, error: "task_not_found" });

    // Nonexistent task -> 404 task_not_found.
    const missing = await api(ownerToken, "POST", "/api/tasks/nonexistent_task_id_5379/front");
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ ok: false, error: "task_not_found" });

    // Network admin can bump another member's queued task -> 200.
    const byAdmin = await api(adminToken, "POST", `/api/tasks/${taskId}/front`);
    expect(byAdmin.status).toBe(200);
    expect(byAdmin.body).toEqual({
      ok: true,
      task_id: taskId,
      queue_position: "front",
      already: false,
    });

    // Network owner also succeeds idempotently -> 200 already:true.
    const byOwner = await api(ownerToken, "POST", `/api/tasks/${taskId}/front`);
    expect(byOwner.status).toBe(200);
    expect(byOwner.body).toEqual({
      ok: true,
      task_id: taskId,
      queue_position: "front",
      already: true,
    });
  });

  test("POST /api/task supports queue_mode=front for human utok_ and rejects ntok_ with 403", async () => {
    await clearPendingInbox(workerAlias);
    const highId = (await sendTask(ownerToken, workerAlias, "baseline high before direct front", {
      priority: "high",
    })).body.task_id;

    // Node token trying queue_mode=front -> 403 permission_denied.
    const nodeDirect = await api(workerToken, "POST", "/api/task", {
      alias: workerAlias,
      task: "node cannot jump queue",
      network_id: netA,
      queue_mode: "front",
    });
    expect(nodeDirect.status).toBe(403);
    expect(nodeDirect.body).toMatchObject({ ok: false, error: "permission_denied" });

    // Human utok_ sending with queue_mode=front -> 200 with queue_position='front' and placed ahead of high.
    const frontRes = await sendTask(ownerToken, workerAlias, "human direct front jump", {
      priority: "normal",
      queue_mode: "front",
    });
    expect(frontRes.status).toBe(200);
    expect(frontRes.body.ok).toBe(true);
    expect(frontRes.body.queue_position).toBe("front");
    const frontId = frontRes.body.task_id;

    const inbox = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 10, network_id: netA });
    expect(inbox.messages.map((m: any) => m.task_id)).toEqual([frontId, highId]);
  });

  test("/api/tasks list and detail expose accurate read-only queue.bumpable and queue.position", async () => {
    await clearPendingInbox(workerAlias);
    const queuedId = (await sendTask(ownerToken, workerAlias, "projection queued task")).body.task_id;
    const directFrontId = (await sendTask(ownerToken, workerAlias, "projection direct front task", {
      queue_mode: "front",
    })).body.task_id;

    // Check list projection before bumping queuedId.
    const list1 = await api(ownerToken, "GET", `/api/tasks?to_name=${encodeURIComponent(workerAlias)}&limit=50`);
    expect(list1.status).toBe(200);
    const rowQueued = list1.body.tasks.find((t: any) => t.task_id === queuedId);
    const rowFront = list1.body.tasks.find((t: any) => t.task_id === directFrontId);
    expect(rowQueued.queue).toEqual({ bumpable: true, position: "queued" });
    expect(rowFront.queue).toEqual({ bumpable: true, position: "front" });

    // Check detail projection matches list.
    const detailQueued = await api(ownerToken, "GET", `/api/tasks/${queuedId}`);
    expect(detailQueued.body.task.queue).toEqual({ bumpable: true, position: "queued" });

    // Report a guarded waiting receipt on queuedId -> queue merges snapshot + bumpable/position.
    const report = await api(workerToken, "POST", `/api/tasks/${queuedId}/queue`, {
      version: 1,
      ticket: crypto.randomUUID(),
      inbox_id: queuedId,
      phase: "waiting",
      elapsed_ms: 0,
      budget_ms: 1800000,
      waiting_ahead: 1,
    });
    expect(report.status).toBe(200);

    // Bump queuedId -> position flips to "front" while preserving phase="waiting".
    const bumped = await api(ownerToken, "POST", `/api/tasks/${queuedId}/front`);
    expect(bumped.status).toBe(200);
    const detailBumped = await api(ownerToken, "GET", `/api/tasks/${queuedId}`);
    expect(detailBumped.body.task.queue.phase).toBe("waiting");
    expect(detailBumped.body.task.queue.bumpable).toBe(true);
    expect(detailBumped.body.task.queue.position).toBe("front");

    // Once acked, directFrontId (no receipt) no longer exposes a bumpable queue object.
    const ack = await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: directFrontId, network_id: netA });
    expect(ack.ok).toBe(true);
    const detailAcked = await api(ownerToken, "GET", `/api/tasks/${directFrontId}`);
    expect(detailAcked.body.task.queue).toBeUndefined();

    // Once queuedId is marked runtime_submitted, queue clears completely.
    const mark = await mcpTool(workerToken, "mark_tasks_runtime_submitted", { task_ids: [queuedId] });
    expect(mark.ok).toBe(true);
    const detailSubmitted = await api(ownerToken, "GET", `/api/tasks/${queuedId}`);
    expect(detailSubmitted.body.task.queue).toBeUndefined();
    expect(workerNodeId).toBeTruthy();
  });
});
