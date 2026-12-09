// #6025 — Scheduled patrol busy-defer when target node is working on a
// non-scheduled long task + read-surface queued-state contract verification.
//
// Run: COMMHUB_DB=/tmp/6025-busy-defer.db bun test src/scheduled-busy-defer.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-6025-busy-defer-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");

let createNetworkTokenForNode: typeof import("./auth.js").createNetworkTokenForNode;
let register: typeof import("./auth.js").register;
let db: typeof import("./db.js").db;
let busyDeferEnabled: typeof import("./scheduled-busy-defer.js").busyDeferEnabled;
let computeBusyDeferNextRunAt: typeof import("./scheduled-busy-defer.js").computeBusyDeferNextRunAt;
let computeBusyDeferSeconds: typeof import("./scheduled-busy-defer.js").computeBusyDeferSeconds;
let findTargetBusyBlocker: typeof import("./scheduled-busy-defer.js").findTargetBusyBlocker;
let isBusyDeferEligible: typeof import("./scheduled-busy-defer.js").isBusyDeferEligible;
let dispatchScheduledOccurrence: typeof import("./scheduled-tasks.js").dispatchScheduledOccurrence;
let getScheduleRow: typeof import("./scheduled-tasks.js").getScheduleRow;
let runDueScheduledTasks: typeof import("./scheduled-tasks.js").runDueScheduledTasks;
let scanStarvedSchedules: typeof import("./schedule-starved.js").scanStarvedSchedules;

const stamp = Date.now();
const NODE_ID = `n_busy_defer_${stamp}`;
const ALIAS = `busy-defer-node-${stamp}`;
const OTHER_NET_NODE_ID = `n_busy_defer_other_${stamp}`;

let server: any;
let base = "";
let ownerToken = "";
let ownerId = "";
let networkId = "";
let otherNetworkId = "";
let nodeToken = "";

async function api(token: string, path: string, init?: RequestInit) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  return { status: res.status, body: await res.json() as any };
}

async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await r.text();
  const line = raw.split("\n").find((x) => x.startsWith("data: "));
  const envelope = JSON.parse(line ? line.slice(6) : raw);
  return JSON.parse(envelope.result.content[0].text);
}

function setSession(status: "idle" | "working" | "offline", minutesAgo = 0, targetNodeId = NODE_ID, targetNetId = networkId): void {
  const seen = new Date(Date.now() - minutesAgo * 60_000).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
  db.run(
    "UPDATE sessions SET status = ?1, updated_at = ?2, last_seen_at = ?2 WHERE node_id = ?3 AND network_id = ?4",
    [status, seen, targetNodeId, targetNetId],
  );
}

function insertNonScheduledTask(opts: {
  taskId?: string;
  fromName?: string;
  status?: string;
  started?: boolean;
  createdMinutesAgo?: number;
  toNodeId?: string | null;
  toName?: string;
  netId?: string;
} = {}): string {
  const taskId = opts.taskId ?? `t_human_${crypto.randomUUID()}`;
  const created = new Date(Date.now() - (opts.createdMinutesAgo ?? 2) * 60_000)
    .toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
  const startedAt = opts.started ? created : null;
  db.run(
    `INSERT INTO tasks
       (task_id, from_name, to_node_id, to_name, priority, status, content, requires_response,
        created_at, delivered_at, started_at, expires_at, network_id)
     VALUES (?1, ?2, ?3, ?4, 'normal', ?5, ?6, 'reply', ?7, ?7, ?8, datetime('now', '+1 hour'), ?9)`,
    [
      taskId,
      opts.fromName ?? "admin",
      opts.toNodeId === undefined ? NODE_ID : opts.toNodeId,
      opts.toName ?? ALIAS,
      opts.status ?? "running",
      `Long human task ${taskId}`,
      created,
      startedAt,
      opts.netId ?? networkId,
    ],
  );
  return taskId;
}

function seedSchedule(opts: {
  scheduleType?: "interval" | "once" | "daily" | "weekly";
  scheduleJson?: string;
  overlapPolicy?: "skip" | "allow";
  noChangeBackoff?: number;
  backoffStreak?: number;
  backoffEffectiveSeconds?: number | null;
  lastRunAt?: string | null;
  nextRunAt?: string;
  name?: string;
} = {}): any {
  const scheduleId = `sched_6025_${crypto.randomUUID()}`;
  const scheduleType = opts.scheduleType ?? "interval";
  const scheduleJson = opts.scheduleJson ?? (
    scheduleType === "interval"
      ? JSON.stringify({ type: "interval", every_seconds: 600 })
      : scheduleType === "once"
        ? JSON.stringify({ type: "once", run_at: new Date(Date.now() - 5_000).toISOString() })
        : scheduleType === "daily"
          ? JSON.stringify({ type: "daily", time: "09:00" })
          : JSON.stringify({ type: "weekly", time: "09:00", weekdays: [1] })
  );
  const nextRunAt = opts.nextRunAt ?? new Date(Date.now() - 5_000).toISOString();
  db.run(
    `INSERT INTO scheduled_tasks
       (schedule_id, network_id, created_by, name, target_node_id, target_alias, task_content, priority,
        schedule_type, schedule_json, timezone, overlap_policy, status, next_run_at, last_run_at,
        no_change_backoff, backoff_streak, backoff_effective_seconds)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, '10m patrol check', 'normal', ?7, ?8, 'UTC', ?9, 'active', ?10, ?11, ?12, ?13, ?14)`,
    [
      scheduleId,
      networkId,
      ownerId,
      opts.name ?? "10m patrol",
      NODE_ID,
      ALIAS,
      scheduleType,
      scheduleJson,
      opts.overlapPolicy ?? "skip",
      nextRunAt,
      opts.lastRunAt ?? null,
      opts.noChangeBackoff ?? 0,
      opts.backoffStreak ?? 0,
      opts.backoffEffectiveSeconds ?? null,
    ],
  );
  return getScheduleRow(scheduleId)!;
}

function clearNetworkDynamicState(): void {
  for (const table of ["task_events", "inbox", "scheduled_task_runs", "scheduled_tasks", "tasks", "user_inbox"]) {
    db.run(`DELETE FROM ${table} WHERE network_id IN (?1, ?2)`, [networkId, otherNetworkId]);
  }
  setSession("idle", 0, NODE_ID, networkId);
  setSession("idle", 0, OTHER_NET_NODE_ID, otherNetworkId);
  delete process.env.COMMHUB_SCHEDULE_BUSY_DEFER;
  delete process.env.COMMHUB_SCHEDULE_BUSY_DEFER_MIN_SEC;
  delete process.env.COMMHUB_SCHEDULE_BUSY_DEFER_MAX_SEC;
  delete process.env.COMMHUB_SCHEDULE_STARVED_AUTOPAUSE;
}

beforeAll(async () => {
  ({ createNetworkTokenForNode, register } = await import("./auth.js"));
  ({ db } = await import("./db.js"));
  ({
    busyDeferEnabled,
    computeBusyDeferNextRunAt,
    computeBusyDeferSeconds,
    findTargetBusyBlocker,
    isBusyDeferEligible,
  } = await import("./scheduled-busy-defer.js"));
  ({ dispatchScheduledOccurrence, getScheduleRow, runDueScheduledTasks } = await import("./scheduled-tasks.js"));
  ({ scanStarvedSchedules } = await import("./schedule-starved.js"));

  const owner = register(`owner_6025_${stamp}`, "BusyDefer-Strong-1!", undefined, "seed-6025");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  ownerId = owner.user!.user_id;
  networkId = owner.network_id!;

  const other = register(`other_6025_${stamp}`, "BusyDefer-Strong-2!", undefined, "seed-6025-other");
  expect(other.ok).toBe(true);
  otherNetworkId = other.network_id!;

  const ntok = createNetworkTokenForNode(ownerId, networkId, ALIAS, NODE_ID);
  expect(ntok.ok).toBe(true);
  nodeToken = ntok.token!;

  db.run(
    "INSERT INTO sessions (resume_id, alias, status, node_id, network_id, updated_at, last_seen_at) VALUES (?1, ?2, 'idle', ?3, ?4, datetime('now'), datetime('now'))",
    [`r_${NODE_ID}`, ALIAS, NODE_ID, networkId],
  );
  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id) VALUES (?1, ?2, ?2, 'antigravity-acp', ?3, ?4)",
    [OTHER_NET_NODE_ID, ALIAS, otherNetworkId, other.user!.user_id],
  );
  db.run(
    "INSERT INTO sessions (resume_id, alias, status, node_id, network_id, updated_at, last_seen_at) VALUES (?1, ?2, 'idle', ?3, ?4, datetime('now'), datetime('now'))",
    [`r_${OTHER_NET_NODE_ID}`, ALIAS, OTHER_NET_NODE_ID, otherNetworkId],
  );

  const mod: any = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(clearNetworkDynamicState);

afterAll(() => {
  clearNetworkDynamicState();
  try { server?.stop?.(true); } catch {}
  try { rmSync(PRIVATE_DB_DIR, { recursive: true, force: true }); } catch {}
});

describe("#6025 pure busy-defer helpers", () => {
  test("eligibility gate permits only automatic interval+skip ticks when enabled", () => {
    expect(busyDeferEnabled()).toBe(true);
    expect(isBusyDeferEligible({ schedule_type: "interval", overlap_policy: "skip" }, true)).toBe(true);
    expect(isBusyDeferEligible({ schedule_type: "interval", overlap_policy: "skip" }, false)).toBe(false);
    expect(isBusyDeferEligible({ schedule_type: "interval", overlap_policy: "allow" }, true)).toBe(false);
    expect(isBusyDeferEligible({ schedule_type: "once", overlap_policy: "skip" }, true)).toBe(false);
    expect(isBusyDeferEligible({ schedule_type: "daily", overlap_policy: "skip" }, true)).toBe(false);
    expect(isBusyDeferEligible({ schedule_type: "weekly", overlap_policy: "skip" }, true)).toBe(false);

    process.env.COMMHUB_SCHEDULE_BUSY_DEFER = "0";
    expect(busyDeferEnabled()).toBe(false);
    expect(isBusyDeferEligible({ schedule_type: "interval", overlap_policy: "skip" }, true)).toBe(false);
  });

  test("computeBusyDeferSeconds clamps base interval to [min, max]", () => {
    expect(computeBusyDeferSeconds(JSON.stringify({ type: "interval", every_seconds: 60 }))).toBe(120);
    expect(computeBusyDeferSeconds(JSON.stringify({ type: "interval", every_seconds: 180 }))).toBe(180);
    expect(computeBusyDeferSeconds(JSON.stringify({ type: "interval", every_seconds: 600 }))).toBe(300);
    expect(computeBusyDeferSeconds(JSON.stringify({ type: "interval", every_seconds: 3600 }))).toBe(300);

    const now = new Date("2026-12-08T22:22:00.000Z");
    expect(computeBusyDeferNextRunAt("2026-12-08T22:20:00.000Z", now, 300)).toBe("2026-12-08T22:27:00.000Z");
    expect(computeBusyDeferNextRunAt("2026-12-08T22:25:00.000Z", now, 300)).toBe("2026-12-08T22:30:00.000Z");
  });
});

describe("#6025 scheduler busy-defer when target node is working on non-scheduled task", () => {
  test("10m interval patrol defers quietly while target works on a non-scheduled long task, then dispatches once idle", async () => {
    const humanTaskId = insertNonScheduledTask({ status: "running", started: true, createdMinutesAgo: 36 });
    setSession("working", 0);

    const prevLastRun = "2026-12-08T22:00:00.000Z";
    const now = new Date();
    const dueAt = new Date(now.getTime() - 10_000).toISOString();
    const sched = seedSchedule({
      scheduleType: "interval",
      scheduleJson: JSON.stringify({ type: "interval", every_seconds: 600 }),
      noChangeBackoff: 1,
      backoffStreak: 3,
      backoffEffectiveSeconds: 600,
      lastRunAt: prevLastRun,
      nextRunAt: dueAt,
    });

    const tick = runDueScheduledTasks(now);
    expect(tick.processed).toBe(1);
    expect(tick.failed).toBe(0);

    // Zero patrol task or inbox row created while human long task is active
    const schedTasks = db.all("SELECT * FROM tasks WHERE network_id = ?1 AND from_name = 'scheduler'", networkId);
    expect(schedTasks).toHaveLength(0);
    const schedInbox = db.all("SELECT * FROM inbox WHERE network_id = ?1 AND from_session = 'scheduler'", networkId);
    expect(schedInbox).toHaveLength(0);

    // Auditable skipped run records target_busy + blocking human task id; zero user alert spam
    const runsRes = await api(ownerToken, `/api/scheduled-tasks/${sched.schedule_id}/runs`);
    expect(runsRes.status).toBe(200);
    expect(runsRes.body.runs).toHaveLength(1);
    expect(runsRes.body.runs[0]).toMatchObject({
      status: "skipped",
      error_code: "target_busy",
      blocked_by_task_id: humanTaskId,
      blocked_by_state: "in_progress",
      task_id: null,
    });
    expect(db.all("SELECT * FROM user_inbox WHERE network_id = ?1", networkId)).toHaveLength(0);

    // Short-deferred by 300s (not full 600s), preserving last_run_at, revision, and backoff state
    const afterDefer = getScheduleRow(sched.schedule_id)!;
    expect(afterDefer.last_run_at).toBe(prevLastRun);
    expect(afterDefer.revision).toBe(sched.revision);
    expect(afterDefer.backoff_streak).toBe(3);
    expect(afterDefer.backoff_effective_seconds).toBe(600);
    const deferredMs = Date.parse(afterDefer.next_run_at!) - now.getTime();
    expect(deferredMs).toBeGreaterThanOrEqual(299_000);
    expect(deferredMs).toBeLessThanOrEqual(301_000);

    // Once the long non-scheduled task finishes and node returns to idle, the deferred slot fires cleanly
    db.run("UPDATE tasks SET status = 'replied', completed_at = datetime('now') WHERE task_id = ?1", [humanTaskId]);
    setSession("idle", 0);
    const later = new Date(Date.parse(afterDefer.next_run_at!) + 1_000);
    // Keep session heartbeat fresh relative to `later`
    const laterStr = later.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "");
    db.run("UPDATE sessions SET updated_at = ?1, last_seen_at = ?1 WHERE node_id = ?2 AND network_id = ?3", [laterStr, NODE_ID, networkId]);

    const recoveredTick = runDueScheduledTasks(later);
    expect(recoveredTick.processed).toBe(1);
    const createdPatrols = db.all<any>("SELECT task_id, status FROM tasks WHERE network_id = ?1 AND from_name = 'scheduler'", networkId);
    expect(createdPatrols).toHaveLength(1);
    expect(createdPatrols[0].status).toBe("delivered");
  });

  test("idle node dispatches normally even if an old unacked non-scheduled task exists", () => {
    insertNonScheduledTask({ status: "delivered", started: false });
    setSession("idle", 0);
    const sched = seedSchedule({ scheduleType: "interval" });

    const out = dispatchScheduledOccurrence(sched, sched.next_run_at!, true, new Date());
    expect(out.status).toBe("delivered");
    expect(out.taskId).toBeTruthy();
  });

  test("working node with ONLY a scheduled task (no non-scheduled open task) does not trigger target_busy for another schedule", () => {
    const schedA = seedSchedule({ name: "patrol-A" });
    const runA = dispatchScheduledOccurrence(schedA, new Date(Date.now() - 10_000).toISOString(), true, new Date());
    expect(runA.status).toBe("delivered");
    db.run("UPDATE tasks SET status = 'running', started_at = datetime('now') WHERE task_id = ?1", [runA.taskId]);
    setSession("working", 0);

    // Schedule B sees working session but zero non-scheduled open tasks → dispatches normally
    const schedB = seedSchedule({ name: "patrol-B" });
    const runB = dispatchScheduledOccurrence(schedB, new Date(Date.now() - 5_000).toISOString(), true, new Date());
    expect(runB.status).toBe("delivered");
    expect(runB.taskId).toBeTruthy();
  });

  test("one-shot (once) and exact wall-clock (daily / weekly) schedules are NEVER deferred or lost when target is busy", () => {
    insertNonScheduledTask({ status: "running", started: true });
    setSession("working", 0);

    for (const scheduleType of ["once", "daily", "weekly"] as const) {
      const sched = seedSchedule({ scheduleType, name: `exact-${scheduleType}` });
      const out = dispatchScheduledOccurrence(sched, sched.next_run_at!, true, new Date());
      expect(out.status).toBe("delivered");
      expect(out.taskId).toBeTruthy();
      const after = getScheduleRow(sched.schedule_id)!;
      if (scheduleType === "once") {
        expect(after.status).toBe("completed");
      } else {
        expect(after.status).toBe("active");
      }
    }
  });

  test("manual run-now (advanceSchedule=false) and overlap_policy=allow bypass busy-defer", async () => {
    insertNonScheduledTask({ status: "running", started: true });
    setSession("working", 0);

    const patrol = seedSchedule({ scheduleType: "interval", overlapPolicy: "skip" });
    const manual = await api(ownerToken, `/api/scheduled-tasks/${patrol.schedule_id}/run-now`, { method: "POST" });
    expect(manual.status).toBe(202);
    expect(manual.body.status).toBe("delivered");
    expect(manual.body.taskId).toBeTruthy();

    const allowSched = seedSchedule({ scheduleType: "interval", overlapPolicy: "allow" });
    const allowOut = dispatchScheduledOccurrence(allowSched, allowSched.next_run_at!, true, new Date());
    expect(allowOut.status).toBe("delivered");
    expect(allowOut.taskId).toBeTruthy();
  });

  test("network isolation & 24h horizon: busy task in another network or >24h old never blocks this schedule", () => {
    setSession("working", 0, NODE_ID, networkId);
    setSession("working", 0, OTHER_NET_NODE_ID, otherNetworkId);
    // Busy task in OTHER network with same alias
    insertNonScheduledTask({ toNodeId: OTHER_NET_NODE_ID, toName: ALIAS, netId: otherNetworkId, status: "running", started: true });
    // Orphan task > 24h old in THIS network
    insertNonScheduledTask({ createdMinutesAgo: 26 * 60, status: "running", started: true });

    expect(findTargetBusyBlocker(NODE_ID, ALIAS, networkId, Date.now())).toBeNull();

    const sched = seedSchedule({ scheduleType: "interval" });
    const out = dispatchScheduledOccurrence(sched, sched.next_run_at!, true, new Date());
    expect(out.status).toBe("delivered");
    expect(out.taskId).toBeTruthy();
  });

  test("COMMHUB_SCHEDULE_BUSY_DEFER=0 kill-switch restores immediate dispatch", () => {
    insertNonScheduledTask({ status: "running", started: true });
    setSession("working", 0);
    process.env.COMMHUB_SCHEDULE_BUSY_DEFER = "0";

    const sched = seedSchedule({ scheduleType: "interval" });
    const out = dispatchScheduledOccurrence(sched, sched.next_run_at!, true, new Date());
    expect(out.status).toBe("delivered");
    expect(out.taskId).toBeTruthy();
  });

  test("repeated target_busy defers never trigger starved-schedule auto-pause", () => {
    const sched = seedSchedule({ scheduleType: "interval" });
    for (let i = 0; i < 25; i++) {
      db.run(
        `INSERT INTO scheduled_task_runs (run_id, schedule_id, network_id, scheduled_for, status, error_code, created_at)
         VALUES (?1, ?2, ?3, ?4, 'skipped', 'target_busy', datetime('now'))`,
        [`run_busy_${i}`, sched.schedule_id, networkId, new Date(Date.now() - (i + 1) * 60_000).toISOString()],
      );
    }
    process.env.COMMHUB_SCHEDULE_STARVED_AUTOPAUSE = "1";
    const scan = scanStarvedSchedules();
    expect(scan.candidates).not.toContain(sched.schedule_id);
    expect(scan.paused).not.toContain(sched.schedule_id);
    expect(getScheduleRow(sched.schedule_id)!.status).toBe("active");
  });

  test("end-to-end 22:22 replay: queued human message read-surface signals stay clean without patrol injection", async () => {
    // 1. Human sends long task A, node picks it up and marks working (status='running', started_at!=null)
    const sendA = await api(ownerToken, "/api/task", {
      method: "POST",
      body: JSON.stringify({ alias: ALIAS, task: "36-minute deep refactor task", network_id: networkId }),
    });
    expect(sendA.status).toBe(200);
    expect(sendA.body.queue_ahead).toBe(0);
    expect(sendA.body.target_busy).toBe(false);
    const taskAId = sendA.body.task_id as string;

    const workingReport = await mcp(nodeToken, "report_status", {
      resume_id: `r_${NODE_ID}`,
      alias: ALIAS,
      node_id: NODE_ID,
      status: "working",
      task: "36-minute deep refactor task",
    });
    expect(workingReport.ok).toBe(true);

    // 2. Human sends follow-up message B while A is still running
    const sendB = await api(ownerToken, "/api/task", {
      method: "POST",
      body: JSON.stringify({ alias: ALIAS, task: "follow-up question while busy", network_id: networkId }),
    });
    expect(sendB.status).toBe(200);
    expect(sendB.body.queue_ahead).toBe(1);
    expect(sendB.body.target_busy).toBe(true);
    const taskBId = sendB.body.task_id as string;

    // 3. 10-minute patrol becomes due right while A is running and B is waiting
    const patrol = seedSchedule({
      scheduleType: "interval",
      scheduleJson: JSON.stringify({ type: "interval", every_seconds: 600 }),
      nextRunAt: new Date(Date.now() - 5_000).toISOString(),
    });
    expect(runDueScheduledTasks().processed).toBe(1);

    // 4. Verify client read surfaces:
    //    - GET /api/tasks has ONLY A (running, started_at!=null) and B (delivered, started_at==null) — zero patrol card!
    const listRes = await api(ownerToken, `/api/tasks?network_id=${encodeURIComponent(networkId)}&to_name=${encodeURIComponent(ALIAS)}&skip_stats=1`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.tasks.map((t: any) => t.task_id).sort()).toEqual([taskAId, taskBId].sort());
    const rowA = listRes.body.tasks.find((t: any) => t.task_id === taskAId);
    const rowB = listRes.body.tasks.find((t: any) => t.task_id === taskBId);
    expect(rowA.status).toBe("running");
    expect(rowA.started_at).toBeTruthy();
    expect(rowB.status).toBe("delivered");
    expect(rowB.started_at).toBeNull();
    expect(rowB.runtime_submitted_at).toBeNull();
    expect(rowB.consumed_at).toBeNull();

    //    - GET /api/status keeps sessions.task on A and reports working + queue_depth=2
    const statusRes = await api(ownerToken, `/api/status?network_id=${encodeURIComponent(networkId)}&alias=${encodeURIComponent(ALIAS)}`);
    expect(statusRes.status).toBe(200);
    const sessionRow = statusRes.body.sessions.find((s: any) => s.node_id === NODE_ID);
    expect(sessionRow.status).toBe("working");
    expect(sessionRow.task).toContain("36-minute deep refactor task");
    expect(sessionRow.queue_depth).toBe(2);

    //    - Patrol recorded auditable target_busy blocked by the active running task A (not queued B)
    const runsRes = await api(ownerToken, `/api/scheduled-tasks/${patrol.schedule_id}/runs`);
    expect(runsRes.body.runs[0]).toMatchObject({
      status: "skipped",
      error_code: "target_busy",
      blocked_by_task_id: taskAId,
      blocked_by_state: "in_progress",
    });
  });
});
