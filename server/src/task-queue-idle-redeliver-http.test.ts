// #6548 (parent #6546 PR2) — Hub-side auto-redeliver on idle for proven `not_started`
// (0 side-effect) queued timeout tasks.
//
// Real HTTP + MCP + SSE integration tests covering:
//   1. E2E happy path (human REST + peer MCP send_task / send_peer_reply):
//      first proven unstarted queue timeout holds task (no failed status / no failure reply),
//      emits metadata-only task_stage SSE, then auto-redelivers once when target reports idle,
//      preserving task_id, auth meta, context, and original expires_at.
//   2. Strict 0-side-effect security gates: never hold/redeliver claimed (phase_no=4),
//      runtime_submitted/consumed/turn_id, unguarded, missing-slot, or non-plain tasks.
//   3. Hard caps: < 60s remaining TTL refuses hold; held task reaching expires_at retires
//      cleanly to expired without patrolPendingTaskExpiry extending TTL; 2nd not_started
//      timeout (auto_redeliver_count >= 1) settles to failed with manual retry/transfer.
//   4. Sender recall and queue/cancel while held prevent any subsequent redelivery.
//   5. Patrol fallback (lost send_reply after phase=not_started + idle sweep), concurrent
//      CAS idempotency, and FIFO ordering across multiple held tasks.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-idle-redeliver-6548-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}

const stamp = `${process.pid}_${Date.now()}`;
const PW = "IdleRedeliverPass0!6548";

let server: any;
let base = "";
let netA = "";
let ownerUsername = "";
let ownerToken = "";

let workerId = "";
let workerAlias = "";
let workerToken = "";

let peerId = "";
let peerAlias = "";
let peerToken = "";

interface SseCollector {
  events: any[];
  waitFor: (pred: (ev: any) => boolean, timeoutMs?: number) => Promise<any>;
  close: () => void;
}

async function openSse(urlPath: string, token: string): Promise<SseCollector> {
  const controller = new AbortController();
  const res = await fetch(`${base}${urlPath}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  const events: any[] = [];
  const waiters: Array<{ pred: (ev: any) => boolean; resolve: (ev: any) => void }> = [];

  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              const ev = JSON.parse(raw);
              events.push(ev);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i].pred(ev)) {
                  const w = waiters.splice(i, 1)[0];
                  w.resolve(ev);
                }
              }
            } catch {}
          }
        }
      }
    } catch {}
  })();

  const waitFor = (pred: (ev: any) => boolean, timeoutMs = 4000) => {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`SSE waitFor timeout (${timeoutMs}ms) on ${urlPath}; events=${JSON.stringify(events)}`)),
        timeoutMs,
      );
      waiters.push({
        pred,
        resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
      });
    });
  };

  await waitFor((ev) => ev.type === "connected", 4000);
  return {
    events,
    waitFor,
    close: () => { try { controller.abort(); } catch {} },
  };
}

async function api(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body: json, text };
}

async function mcpTool(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const dataLines = raw.split("\n").filter((x) => x.startsWith("data:"));
  const payload = dataLines.length
    ? JSON.parse(dataLines.at(-1)!.slice(5).trim())
    : JSON.parse(raw);
  if (payload.error) return { ok: false, rpc_error: payload.error };
  const text = payload.result?.content?.[0]?.text;
  try { return JSON.parse(text); } catch { return { ok: false, raw: text }; }
}

async function setWorkerStatus(status: "idle" | "working", task?: string) {
  const res = await mcpTool(workerToken, "report_status", {
    resume_id: `r_${workerId}`,
    alias: workerAlias,
    node_id: workerId,
    status,
    ...(task ? { task } : {}),
    config_snapshot: { peer_reply_inbox_capable: true },
  });
  expect(res.ok).toBe(true);
  return res;
}

async function createGuardedQueuedTask(opts: {
  label: string;
  sender?: "owner" | "peer";
  ttlSeconds?: number;
  guarded?: boolean;
  postNotStarted?: boolean;
  context?: string;
  content?: string;
}) {
  const sender = opts.sender ?? "owner";
  const text = opts.content ?? `auto redeliver case ${opts.label}`;
  let id: string;
  if (sender === "peer") {
    const sent = await mcpTool(peerToken, "send_task", {
      alias: workerAlias,
      task: text,
      ...(opts.context ? { context: opts.context } : {}),
      ttl_seconds: opts.ttlSeconds ?? 3600,
      network_id: netA,
    });
    expect(sent.ok).toBe(true);
    id = sent.task_id ?? sent.message_id;
  } else {
    const sent = await api(ownerToken, "POST", "/api/task", {
      alias: workerAlias,
      task: text,
      ttl_seconds: opts.ttlSeconds ?? 3600,
      network_id: netA,
      meta: { source: "dashboard-chat" },
    });
    expect(sent.status).toBe(200);
    id = sent.body.task_id;
  }

  const path = `/api/tasks/${id}`;
  const ticket = crypto.randomUUID();
  const waitingReport = {
    version: 1,
    ticket,
    inbox_id: id,
    phase: "waiting",
    elapsed_ms: 0,
    budget_ms: 1_800_000,
    waiting_ahead: 0,
    ...(opts.guarded === false ? {} : { guarded: true as const }),
  };
  const postQueue = (body: unknown) => api(workerToken, "POST", `${path}/queue`, body);
  expect((await postQueue(waitingReport)).body.changed).toBe(true);

  if (opts.postNotStarted !== false) {
    const { waiting_ahead: _, ...notStartedBase } = waitingReport;
    expect((await postQueue({
      ...notStartedBase,
      phase: "not_started",
      elapsed_ms: waitingReport.budget_ms,
      reason: "timeout",
    })).body.changed).toBe(true);
  }

  const read = () => api(ownerToken, "GET", path).then((r) => r.body.task);
  const receiptId = (await read()).queue?.receipt_id as string | undefined;
  const claim = (inboxId = id, t = ticket) =>
    api(workerToken, "POST", `${path}/queue/claim`, { inbox_id: inboxId, ticket: t });
  const timeoutText = `codex-app-server 错误: 任务 ${id} 在队列中等待 30 分钟仍未开始`;

  return { id, path, ticket, receiptId, waitingReport, postQueue, read, claim, timeoutText };
}

beforeAll(async () => {
  const dbMod = await import("./db.js");
  const authMod = await import("./auth.js");
  const { db } = dbMod;

  authMod.register(`ir_boot_${stamp}`, PW, undefined, "seed");
  ownerUsername = `ir_owner_${stamp}`;
  const owner = authMod.register(ownerUsername, PW, undefined, "seed");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  netA = owner.network_id!;

  const ownerId = db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", ownerUsername)!.user_id;

  workerId = `node_ir_worker_${stamp}`;
  workerAlias = `ir-worker-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [workerId, workerAlias, netA, ownerId],
  );
  const wt = authMod.createNetworkTokenForNode(ownerId, netA, workerAlias, workerId);
  expect(wt.ok).toBe(true);
  workerToken = wt.token!;

  peerId = `node_ir_peer_${stamp}`;
  peerAlias = `ir-peer-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [peerId, peerAlias, netA, ownerId],
  );
  const pt = authMod.createNetworkTokenForNode(ownerId, netA, peerAlias, peerId);
  expect(pt.ok).toBe(true);
  peerToken = pt.token!;

  const srvMod: any = await import("./server.js");
  server = srvMod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;

  await setWorkerStatus("idle");
  expect((await mcpTool(peerToken, "report_status", {
    resume_id: `r_${peerId}`,
    alias: peerAlias,
    node_id: peerId,
    status: "idle",
    config_snapshot: { peer_reply_inbox_capable: true },
  })).ok).toBe(true);
}, 30_000);

afterAll(() => {
  try { server?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6548 auto-redeliver on idle for proven not_started queue timeouts", () => {
  test("1. E2E human task: first unstarted timeout holds without failing, then auto-redelivers on idle and succeeds", async () => {
    const { db } = await import("./db.js");
    await setWorkerStatus("working", "long prior turn");
    const ownerSse = await openSse(`/events/${encodeURIComponent(ownerUsername)}?network_id=${netA}`, ownerToken);
    const workerSse = await openSse(`/events/${encodeURIComponent(workerAlias)}?network_id=${netA}`, workerToken);

    try {
      const t = await createGuardedQueuedTask({ label: "human-happy", ttlSeconds: 3600 });
      const initialTask = await t.read();
      const originalExpiry = initialTask.expires_at;

      const reply = await mcpTool(workerToken, "send_reply", {
        in_reply_to: t.id,
        status: "failed",
        text: t.timeoutText,
      });
      expect(reply.ok).toBe(true);
      expect(reply.held_for_idle_redeliver).toBe(true);
      expect(reply.auto_redeliver_count).toBe(1);

      // Task stays active (not failed), zero failure reply in sender inbox, old delivery acked & unclaimable.
      const heldTask = await t.read();
      expect(heldTask.status).toBe("delivered");
      expect(heldTask.result).toBeNull();
      expect(heldTask.queue.phase).toBe("not_started");
      expect(heldTask.queue.auto_redeliver_pending).toBe(true);
      expect(heldTask.queue.auto_redeliver_count).toBe(1);
      expect(heldTask.queue.actions).toBeUndefined();
      expect(db.get<any>("SELECT COUNT(*) AS n FROM inbox WHERE type='reply' AND in_reply_to=?1", t.id).n).toBe(0);
      expect(db.get<any>("SELECT acked FROM inbox WHERE id=?1", t.id).acked).toBe(1);
      expect((await t.claim()).status).toBe(409);

      const heldStage = await ownerSse.waitFor(
        (e) => e.type === "task_stage" && e.task_id === t.id && e.queue?.auto_redeliver_pending === true,
      );
      expect(heldStage.status).toBe("delivered");
      expect(JSON.stringify(heldStage)).not.toContain(t.ticket);
      expect(JSON.stringify(heldStage)).not.toContain("human-happy");

      // Worker finishes prior turn and reports idle -> Hub immediately auto-redelivers once.
      const idleRes = await setWorkerStatus("idle");
      expect(idleRes.inbox_count).toBeGreaterThanOrEqual(1);

      await workerSse.waitFor((e) => e.type === "new_task" && e.from === ownerUsername);
      await ownerSse.waitFor((e) => e.type === "task_stage" && e.task_id === t.id && e.status === "delivered" && !e.queue);

      const inbox = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
      const redelivered = inbox.messages.find((m: any) => m.task_id === t.id);
      expect(redelivered).toBeDefined();
      expect(redelivered.id).not.toBe(t.id);
      expect(redelivered.content).toBe("auto redeliver case human-happy");
      expect(redelivered.from_session).toBe(ownerUsername);
      const redeliveredDbInbox = db.get<any>("SELECT meta_json, node_id FROM inbox WHERE id=?1", redelivered.id);
      expect(redeliveredDbInbox.node_id).toBe(workerId);
      expect(JSON.parse(redeliveredDbInbox.meta_json)).toMatchObject({
        auth_origin: "user",
        source: "dashboard-chat",
      });

      const slot = db.get<any>("SELECT inbox_id, phase_no, auto_redeliver_count, awaiting_idle_redeliver FROM task_queue_receipts WHERE task_id=?1", t.id);
      expect(slot.inbox_id).toBe(redelivered.id);
      expect(slot.phase_no).toBe(-1);
      expect(slot.auto_redeliver_count).toBe(1);
      expect(slot.awaiting_idle_redeliver).toBe(0);

      // Original expires_at must never be extended.
      const afterRedeliver = await t.read();
      expect(afterRedeliver.expires_at).toBe(originalExpiry);
      expect(afterRedeliver.status).toBe("delivered");
      expect(afterRedeliver.queue?.phase).toBeUndefined();
      expect(afterRedeliver.queue).toEqual({ bumpable: true, position: "queued" });

      // Worker completes the redelivered task cleanly.
      expect((await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: redelivered.id })).ok).toBe(true);
      const done = await mcpTool(workerToken, "send_reply", {
        in_reply_to: t.id,
        status: "replied",
        text: "completed cleanly on idle redelivery",
      });
      expect(done.ok).toBe(true);
      expect((await t.read()).status).toBe("replied");
      expect((await t.read()).result).toBe("completed cleanly on idle redelivery");
      expect(db.get<any>("SELECT COUNT(*) AS n FROM inbox WHERE type='reply' AND in_reply_to=?1", t.id).n).toBe(1);
    } finally {
      ownerSse.close();
      workerSse.close();
    }
  });

  test("2. E2E peer send_task + send_peer_reply (including send_reply racing ahead of phase=not_started)", async () => {
    const { db } = await import("./db.js");
    await setWorkerStatus("working", "peer busy turn");

    // Simulate send_peer_reply winning the race before POST /queue { phase: "not_started" } arrives.
    const t = await createGuardedQueuedTask({
      label: "peer-race",
      sender: "peer",
      ttlSeconds: 3600,
      context: "important peer context",
      postNotStarted: false,
    });

    const peerReply = await mcpTool(workerToken, "send_peer_reply", {
      in_reply_to: t.id,
      status: "failed",
      text: t.timeoutText,
    });
    expect(peerReply.ok).toBe(true);
    expect(peerReply.held_for_idle_redeliver).toBe(true);
    // Legacy peers do not send a queue_inbox_id. The hold still identifies
    // this attempt until the Hub issues a replacement delivery.
    expect(await mcpTool(workerToken, "send_peer_reply", {
      in_reply_to: t.id, status: "failed", text: t.timeoutText,
    })).toMatchObject({ ok: true, duplicate: true, held_for_idle_redeliver: true });
    expect(db.get<any>("SELECT COUNT(*) AS n FROM inbox WHERE type='reply' AND in_reply_to=?1", t.id).n).toBe(0);

    // Late POST /queue { phase: "not_started" } for old inbox_id is a safe idempotent no-op.
    const { waiting_ahead: _, ...notStartedBase } = t.waitingReport;
    const lateReceipt = await t.postQueue({ ...notStartedBase, phase: "not_started", elapsed_ms: 1_800_000 });
    expect(lateReceipt.status).toBe(200);
    expect(lateReceipt.body.changed).toBe(false);

    // Worker returns idle -> redelivered row preserves peer auth_origin and context.
    await setWorkerStatus("idle");
    const inbox = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
    const row = inbox.messages.find((m: any) => m.task_id === t.id);
    expect(row).toBeDefined();
    expect(row.id).not.toBe(t.id);
    expect(row.from_session).toBe(peerAlias);
    expect(row.context).toBe("important peer context");
    const originalTaskRow = db.get<any>("SELECT from_node_id, meta_json FROM tasks WHERE task_id=?1", t.id);
    const dbInbox = db.get<any>("SELECT meta_json, node_id FROM inbox WHERE id=?1", row.id);
    expect(dbInbox.node_id).toBe(workerId);
    expect(originalTaskRow.from_node_id).toBe(peerId);
    expect(dbInbox.meta_json).toBe(originalTaskRow.meta_json);

    // Finish cleanly via send_peer_reply.
    expect((await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: row.id })).ok).toBe(true);
    const done = await mcpTool(workerToken, "send_peer_reply", {
      in_reply_to: t.id,
      status: "replied",
      text: "peer done after auto redeliver",
    });
    expect(done.ok).toBe(true);
    expect((await t.read()).status).toBe("replied");
  });

  test("lost acknowledgement never closes a held task or a newer delivery", async () => {
    const { db } = await import("./db.js");
    await setWorkerStatus("working", "prior turn");
    const t = await createGuardedQueuedTask({ label: "lost-ack", ttlSeconds: 3600 });
    const failure = { in_reply_to: t.id, status: "failed", text: t.timeoutText, queue_inbox_id: t.id };
    const first = await mcpTool(workerToken, "send_reply", failure);
    expect(first.held_for_idle_redeliver).toBe(true);
    expect(await mcpTool(workerToken, "send_reply", failure)).toMatchObject({
      ok: true, held_for_idle_redeliver: true, auto_redeliver_count: 1, duplicate: true,
    });
    expect((await t.read()).status).toBe("delivered");
    await setWorkerStatus("idle");
    const inbox = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
    const next = inbox.messages.find((m: any) => m.task_id === t.id);
    expect(next.id).not.toBe(t.id);
    expect(await mcpTool(workerToken, "send_reply", failure)).toMatchObject({ ok: false, error: "queue_attempt_mismatch" });
    expect((await t.read()).status).toBe("delivered");
    expect(db.get<any>("SELECT COUNT(*) AS n FROM inbox WHERE type='reply' AND in_reply_to=?1", t.id).n).toBe(0);
    const result = await mcpTool(workerToken, "send_reply", { in_reply_to: t.id, text: "fresh result" });
    expect(result.ok).toBe(true);
    expect(await mcpTool(workerToken, "send_reply", failure)).toMatchObject({ ok: false, error: "reply_task_terminal" });
    expect((await t.read()).result).toBe("fresh result");
    expect(db.get<any>("SELECT COUNT(*) AS n FROM inbox WHERE type='reply' AND in_reply_to=?1", t.id).n).toBe(1);
    await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: next.id });
  });

  test("3. Strict 0-side-effect guard: NEVER hold/redeliver claimed, submitted, unguarded, or non-plain tasks", async () => {
    const { db } = await import("./db.js");
    await setWorkerStatus("working", "guard checks");

    // (a) Claimed via /queue/claim (phase_no=4) MUST NEVER be held or auto-redelivered.
    const claimed = await createGuardedQueuedTask({ label: "claimed-deny", postNotStarted: false });
    expect((await claimed.claim()).body.start).toBe(true);
    const claimedReply = await mcpTool(workerToken, "send_reply", {
      in_reply_to: claimed.id,
      status: "failed",
      text: claimed.timeoutText,
    });
    expect(claimedReply.ok).toBe(true);
    expect(claimedReply.held_for_idle_redeliver).toBeUndefined();
    expect((await claimed.read()).status).toBe("failed");

    // (b) runtime_submitted_at set MUST NEVER be held.
    const submitted = await createGuardedQueuedTask({ label: "submitted-deny" });
    db.run("UPDATE tasks SET runtime_submitted_at=datetime('now') WHERE task_id=?1", [submitted.id]);
    const subReply = await mcpTool(workerToken, "send_reply", {
      in_reply_to: submitted.id,
      status: "failed",
      text: submitted.timeoutText,
    });
    expect(subReply.held_for_idle_redeliver).toBeUndefined();
    expect((await submitted.read()).status).toBe("failed");

    // (c) Unguarded delivery (no guarded:true proof) MUST NEVER be held.
    const unguarded = await createGuardedQueuedTask({ label: "unguarded-deny", guarded: false });
    const ungReply = await mcpTool(workerToken, "send_reply", {
      in_reply_to: unguarded.id,
      status: "failed",
      text: unguarded.timeoutText,
    });
    expect(ungReply.held_for_idle_redeliver).toBeUndefined();
    expect((await unguarded.read()).status).toBe("failed");

    // (d) Slash command (!plainRequest) MUST NEVER be held.
    const slash = await createGuardedQueuedTask({ label: "slash-deny", content: "/compact now" });
    const slashReply = await mcpTool(workerToken, "send_reply", {
      in_reply_to: slash.id,
      status: "failed",
      text: slash.timeoutText,
    });
    expect(slashReply.held_for_idle_redeliver).toBeUndefined();
    expect((await slash.read()).status).toBe("failed");

    // (e) Remaining TTL < 60s MUST NEVER be held.
    const shortTtl = await createGuardedQueuedTask({ label: "short-ttl", ttlSeconds: 45 });
    const shortReply = await mcpTool(workerToken, "send_reply", {
      in_reply_to: shortTtl.id,
      status: "failed",
      text: shortTtl.timeoutText,
    });
    expect(shortReply.held_for_idle_redeliver).toBeUndefined();
    expect((await shortTtl.read()).status).toBe("failed");

    await setWorkerStatus("idle");
  });

  test("4. Second not_started timeout falls cleanly to failed with manual retry/transfer (max 1 auto-redeliver)", async () => {
    const { db } = await import("./db.js");
    await setWorkerStatus("working", "busy #1");
    const t = await createGuardedQueuedTask({ label: "max-once", ttlSeconds: 3600 });

    // 1st timeout -> held.
    const first = await mcpTool(workerToken, "send_reply", {
      in_reply_to: t.id,
      status: "failed",
      text: t.timeoutText,
    });
    expect(first.held_for_idle_redeliver).toBe(true);

    // Node turns idle -> auto-redelivered once.
    await setWorkerStatus("idle");
    const inbox = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
    const secondDelivery = inbox.messages.find((m: any) => m.task_id === t.id);
    expect(secondDelivery).toBeDefined();
    expect(secondDelivery.id).not.toBe(t.id);

    // 2nd attempt enters guarded queue and also hits not_started timeout.
    await setWorkerStatus("working", "busy #2");
    const ticket2 = crypto.randomUUID();
    expect((await t.postQueue({
      version: 1, ticket: ticket2, inbox_id: secondDelivery.id, guarded: true,
      phase: "waiting", elapsed_ms: 0, budget_ms: 1_800_000, waiting_ahead: 0,
    })).body.changed).toBe(true);
    expect((await t.postQueue({
      version: 1, ticket: ticket2, inbox_id: secondDelivery.id, guarded: true,
      phase: "not_started", elapsed_ms: 1_800_000, budget_ms: 1_800_000, reason: "timeout",
    })).body.changed).toBe(true);

    const second = await mcpTool(workerToken, "send_reply", {
      in_reply_to: t.id,
      status: "failed",
      text: t.timeoutText,
    });
    expect(second.ok).toBe(true);
    expect(second.held_for_idle_redeliver).toBeUndefined();

    expect(await mcpTool(workerToken, "send_reply", {
      in_reply_to: t.id, queue_inbox_id: t.id, status: "failed", text: t.timeoutText,
    })).toMatchObject({ ok: false, error: "queue_attempt_mismatch" });
    expect(await mcpTool(workerToken, "send_reply", {
      in_reply_to: t.id, queue_inbox_id: secondDelivery.id, status: "failed", text: t.timeoutText,
    })).toMatchObject({ ok: true, duplicate: true, message_id: second.message_id });

    // Now cleanly terminal failed with manual retry/transfer exposed!
    const finalTask = await t.read();
    expect(finalTask.status).toBe("failed");
    expect(finalTask.result).toBe(t.timeoutText);
    expect(finalTask.queue.phase).toBe("not_started");
    expect(finalTask.queue.actions).toEqual(["retry", "transfer"]);
    expect(db.get<any>("SELECT COUNT(*) AS n FROM inbox WHERE type='reply' AND in_reply_to=?1", t.id).n).toBe(1);

    // Ack second delivery so it doesn't linger in worker inbox.
    await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: secondDelivery.id });
    await setWorkerStatus("idle");
  });

  test("5. Held task expires cleanly at expires_at (patrolPendingTaskExpiry never extends it; late idle never redelivers)", async () => {
    const { db } = await import("./db.js");
    const { retireUnclaimedQueues } = await import("./task-queue-receipt.js");
    const { patrolPendingTaskExpiry } = await import("./task-queue-expiry.js");

    await setWorkerStatus("working", "never finishes in time");
    const t = await createGuardedQueuedTask({ label: "expires-while-held", ttlSeconds: 300 });
    const first = await mcpTool(workerToken, "send_reply", {
      in_reply_to: t.id,
      status: "failed",
      text: t.timeoutText,
    });
    expect(first.held_for_idle_redeliver).toBe(true);
    const originalExpiry = (await t.read()).expires_at;

    // #6246 patrolPendingTaskExpiry must NOT extend expires_at for held tasks.
    patrolPendingTaskExpiry();
    expect((await t.read()).expires_at).toBe(originalExpiry);

    // Move expires_at into the past and run patrol -> cleanly expires and clears awaiting_idle_redeliver.
    db.run("UPDATE tasks SET expires_at=datetime('now', '-5 seconds') WHERE task_id=?1", [t.id]);
    expect(retireUnclaimedQueues()).toBe(1);

    const expiredTask = await t.read();
    expect(expiredTask.status).toBe("expired");
    expect(expiredTask.queue).toBeUndefined();
    const slot = db.get<any>("SELECT awaiting_idle_redeliver, snapshot FROM task_queue_receipts WHERE task_id=?1", t.id);
    expect(slot.awaiting_idle_redeliver).toBe(0);
    expect(JSON.parse(slot.snapshot).auto_redeliver_pending).toBeUndefined();

    // Late idle must NEVER resurrect the expired task.
    await setWorkerStatus("idle");
    const inbox = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
    expect(inbox.messages.find((m: any) => m.task_id === t.id)).toBeUndefined();
  });

  test("6. Sender recall and queue/cancel cancel a held task immediately and prevent redelivery", async () => {
    const { db } = await import("./db.js");
    const { retireUnclaimedQueues } = await import("./task-queue-receipt.js");
    await setWorkerStatus("working", "busy during cancel");

    // (a) POST /api/tasks/:id/recall
    const tRecall = await createGuardedQueuedTask({ label: "recall-while-held", ttlSeconds: 3600 });
    expect((await mcpTool(workerToken, "send_reply", {
      in_reply_to: tRecall.id, status: "failed", text: tRecall.timeoutText,
    })).held_for_idle_redeliver).toBe(true);

    const rec = await api(ownerToken, "POST", `${tRecall.path}/recall`, {});
    expect(rec.status).toBe(200);
    expect(rec.body.recalled).toBe(true);
    expect((await tRecall.read()).status).toBe("cancelled");
    expect(db.get<any>("SELECT awaiting_idle_redeliver FROM task_queue_receipts WHERE task_id=?1", tRecall.id).awaiting_idle_redeliver).toBe(0);

    // (b) POST /api/tasks/:id/queue/cancel
    const tCancel = await createGuardedQueuedTask({ label: "cancel-while-held", ttlSeconds: 3600 });
    expect((await mcpTool(workerToken, "send_reply", {
      in_reply_to: tCancel.id, status: "failed", text: tCancel.timeoutText,
    })).held_for_idle_redeliver).toBe(true);

    expect((await api(ownerToken, "POST", `${tCancel.path}/queue/cancel`, { receipt_id: "stale" })).status).toBe(409);
    const can = await api(ownerToken, "POST", `${tCancel.path}/queue/cancel`, { receipt_id: tCancel.receiptId });
    expect(can.status).toBe(200);
    expect(can.body.recalled).toBe(true);
    expect((await tCancel.read()).status).toBe("cancelled");
    expect(db.get<any>("SELECT awaiting_idle_redeliver FROM task_queue_receipts WHERE task_id=?1", tCancel.id).awaiting_idle_redeliver).toBe(0);

    // Neither task is redelivered on idle or patrol.
    await setWorkerStatus("idle");
    retireUnclaimedQueues();
    const inbox = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
    expect(inbox.messages.find((m: any) => m.task_id === tRecall.id || m.task_id === tCancel.id)).toBeUndefined();
  });

  test("7. Patrol holds lost-reply not_started while busy, sweeps idle targets, enforces CAS idempotency & FIFO order", async () => {
    const { db } = await import("./db.js");
    const { retireUnclaimedQueues } = await import("./task-queue-receipt.js");
    await setWorkerStatus("working", "lost send_reply");

    // Task 1: node posted phase=not_started but send_reply was dropped while node stayed working.
    const t1 = await createGuardedQueuedTask({ label: "patrol-fifo-1", ttlSeconds: 3600 });
    // Task 2: second held task behind t1 (via normal send_reply).
    const t2 = await createGuardedQueuedTask({ label: "patrol-fifo-2", ttlSeconds: 3600 });
    expect((await mcpTool(workerToken, "send_reply", {
      in_reply_to: t2.id, status: "failed", text: t2.timeoutText,
    })).held_for_idle_redeliver).toBe(true);

    // Advance patrol past t1's reported_at + 30s -> patrol holds t1 (does NOT fail it).
    const now = Date.now();
    expect(retireUnclaimedQueues(now + 35_000)).toBe(0);
    const t1Held = await t1.read();
    expect(t1Held.status).toBe("delivered");
    expect(t1Held.queue.auto_redeliver_pending).toBe(true);

    // Ensure t1 sorts ahead of t2 (distinct created_at timestamps for deterministic FIFO).
    db.run("UPDATE tasks SET created_at='2026-12-21 01:00:00' WHERE task_id=?1", [t1.id]);
    db.run("UPDATE tasks SET created_at='2026-12-21 01:01:00' WHERE task_id=?1", [t2.id]);

    // Target session transitions to idle directly in DB (simulating patrol sweep safety net) + concurrent report_status idle.
    db.run("UPDATE sessions SET status='idle', last_seen_at=datetime('now'), updated_at=datetime('now') WHERE node_id=?1", [workerId]);
    retireUnclaimedQueues(now + 36_000);

    // FIFO: only t1 (oldest) is redelivered on the first sweep; t2 remains held until next idle!
    const inboxAfterFirst = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
    const t1Rows = inboxAfterFirst.messages.filter((m: any) => m.task_id === t1.id);
    const t2Rows = inboxAfterFirst.messages.filter((m: any) => m.task_id === t2.id);
    expect(t1Rows).toHaveLength(1);
    expect(t2Rows).toHaveLength(0);
    expect((await t2.read()).queue.auto_redeliver_pending).toBe(true);

    // Complete t1 and report idle -> t2 is now redelivered exactly once (even under concurrent idle calls).
    expect((await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: t1Rows[0].id })).ok).toBe(true);
    expect((await mcpTool(workerToken, "send_reply", { in_reply_to: t1.id, status: "replied", text: "t1 done" })).ok).toBe(true);

    await Promise.all([setWorkerStatus("idle"), setWorkerStatus("idle")]);
    const inboxAfterSecond = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
    const t2Delivered = inboxAfterSecond.messages.filter((m: any) => m.task_id === t2.id);
    expect(t2Delivered).toHaveLength(1);
    expect((await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: t2Delivered[0].id })).ok).toBe(true);
    expect((await mcpTool(workerToken, "send_reply", { in_reply_to: t2.id, status: "replied", text: "t2 done" })).ok).toBe(true);
  });

  test("8. Patrol immediately redelivers overdue phase=not_started when target is already idle, and DDL translates cleanly to PostgreSQL", async () => {
    const { retireUnclaimedQueues } = await import("./task-queue-receipt.js");
    const { sqliteToPostgres } = await import("./db-adapter.js");

    // Target is already idle, node posted phase=not_started, send_reply was dropped.
    await setWorkerStatus("idle");
    const t = await createGuardedQueuedTask({ label: "patrol-already-idle", ttlSeconds: 3600 });
    const now = Date.now();
    expect(retireUnclaimedQueues(now + 35_000)).toBe(0);

    const inbox = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
    const row = inbox.messages.find((m: any) => m.task_id === t.id);
    expect(row).toBeDefined();
    expect(row.id).not.toBe(t.id);
    expect((await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: row.id })).ok).toBe(true);
    expect((await mcpTool(workerToken, "send_reply", { in_reply_to: t.id, status: "replied", text: "recovered via patrol" })).ok).toBe(true);
    expect((await t.read()).status).toBe("replied");

    // SQLite -> PostgreSQL DDL translation sanity check for the new additive columns & partial index.
    const ddl = [
      "ALTER TABLE task_queue_receipts ADD COLUMN auto_redeliver_count INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE task_queue_receipts ADD COLUMN awaiting_idle_redeliver INTEGER NOT NULL DEFAULT 0",
      "CREATE INDEX IF NOT EXISTS idx_task_queue_receipts_awaiting_idle ON task_queue_receipts(awaiting_idle_redeliver) WHERE awaiting_idle_redeliver = 1",
    ];
    for (const sql of ddl) {
      const pg = sqliteToPostgres(sql);
      expect(pg).not.toContain("julianday");
      expect(pg).toContain("task_queue_receipts");
    }
  });

  test("9. SQLite query-plan regression (no ANALYZE): Step 1 hits partial index only (0-row short-circuit), Step 2 hits tasks PK only", async () => {
    const { db } = await import("./db.js");
    const {
      AWAITING_IDLE_REDELIVER_IDS_SQL,
      buildHeldTasksByIdSql,
      redeliverAwaitingTasksForIdleNode,
      retireUnclaimedQueues,
    } = await import("./task-queue-receipt.js");

    // Seed thousands of historical tasks in the same network WITHOUT running ANALYZE,
    // reproducing the 1.7GB production SQLite condition where JOIN picked idx_tasks_network_*.
    const bulkCount = 3000;
    db.transaction(() => {
      for (let i = 0; i < bulkCount; i += 1) {
        const tid = `hist_6548_${stamp}_${i}`;
        db.run(
          `INSERT INTO tasks (task_id, from_name, to_node_id, to_name, priority, status, content, requires_response, created_at, delivered_at, completed_at, expires_at, network_id)
           VALUES (?1, ?2, ?3, ?4, 'normal', 'replied', 'historical task', 'reply', '2026-12-01 00:00:00', '2026-12-01 00:00:00', '2026-12-01 00:01:00', '2026-12-01 01:00:00', ?5)`,
          [tid, ownerUsername, workerId, workerAlias, netA],
        );
      }
    });

    if (db.dialect === "sqlite") {
      // Confirm sqlite_stat1 is absent / un-analyzed for tasks.
      const step1Plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${AWAITING_IDLE_REDELIVER_IDS_SQL}`);
      const step1Text = step1Plan.map((r) => r.detail).join("\n");
      expect(step1Text).toContain("idx_task_queue_receipts_awaiting_idle");
      expect(step1Text).not.toContain("idx_tasks_network_status");
      expect(step1Text).not.toContain("idx_tasks_network_created");
      expect(step1Text).not.toContain("SCAN");

      // Step 2 must strictly lookup tasks by PRIMARY KEY (never network_id index or table SCAN).
      const step2Sql = buildHeldTasksByIdSql("task_id, network_id, to_node_id, created_at", 2);
      const step2Plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${step2Sql}`, "hist_a", "hist_b");
      const step2Text = step2Plan.map((r) => r.detail).join("\n");
      expect(step2Text).toContain("sqlite_autoindex_tasks_1");
      expect(step2Text).not.toContain("idx_tasks_network_status");
      expect(step2Text).not.toContain("idx_tasks_network_created");
      expect(step2Text).not.toContain("SCAN");
    }

    // Path A (0 awaiting rows): short-circuits cleanly and stays sub-millisecond even with 3000+ historical tasks.
    await setWorkerStatus("idle");
    expect(redeliverAwaitingTasksForIdleNode({ networkId: netA, nodeId: workerId, alias: workerAlias })).toEqual([]);
    expect(retireUnclaimedQueues()).toBe(0);

    // Path B (non-empty awaiting row): Step 1 -> Step 2 PK lookup redelivers cleanly amid thousands of historical tasks.
    await setWorkerStatus("working", "busy amid 3000 history rows");
    const t = await createGuardedQueuedTask({ label: "bulk-history-redeliver", ttlSeconds: 3600 });
    expect((await mcpTool(workerToken, "send_reply", {
      in_reply_to: t.id,
      status: "failed",
      text: t.timeoutText,
    })).held_for_idle_redeliver).toBe(true);

    await setWorkerStatus("idle");
    const inbox = await mcpTool(workerToken, "get_inbox", { alias: workerAlias, limit: 50 });
    const redelivered = inbox.messages.find((m: any) => m.task_id === t.id);
    expect(redelivered).toBeDefined();
    expect(redelivered.id).not.toBe(t.id);
    expect((await mcpTool(workerToken, "ack_inbox", { alias: workerAlias, message_id: redelivered.id })).ok).toBe(true);
    expect((await mcpTool(workerToken, "send_reply", {
      in_reply_to: t.id,
      status: "replied",
      text: "fast pk redeliver done",
    })).ok).toBe(true);
    expect((await t.read()).status).toBe("replied");
  });
});
