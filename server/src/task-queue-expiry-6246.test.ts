// #6246 — Hub pending-queue expiry regression tests:
//   (a) Never expire claimed / submitted / started / in-flight tasks past 60m deadline.
//   (b) Pause / extend queued tasks' `expires_at` while target node is online & actively working
//       (with fresh heartbeat or active in-memory stage), while still expiring on idle / offline /
//       stale-heartbeat nodes and respecting the max-extend safety ceiling.
//   (c) Replace misleading "过期时 X 上还有 0 个比它早、没结束的任务" with accurate diagnostics
//       distinguishing recent preceding failure/timeout avalanche, completed prior work,
//       target offline, and genuinely idle non-consuming nodes.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetNeverConsumedExpiryCountersForTest } from "./expiry-counters.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-queue-expiry-6246-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
process.env.HOST = "127.0.0.1";
const PW = "QueueExpiry6246!x";
const stamp = Date.now();

let db: any;
let patrol: () => void;
let expireOffline: (now?: Date) => any[];
let clearStageMem: () => void;
let parseDbTimestampMs: (v: string) => number;
let KIND = "";
let hub: any = null;
let BASE = "";
let NET = "";
let bossToken = "";
let userToken = "";
let userId = "";

type NodeInfo = { alias: string; nodeId: string; token: string };
const nodes: Record<"sender" | "target", NodeInfo> = {} as any;

async function send(token: string, method: string, path: string, payload?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

async function tool(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const data = raw.split("\n").filter((x) => x.startsWith("data:"));
  const payload = data.length ? JSON.parse(data.at(-1)!.slice(5).trim()) : JSON.parse(raw);
  return JSON.parse(payload.result.content[0].text);
}

let seq = 0;
async function dispatch(token: string, to: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await send(token, "POST", "/api/task", {
    alias: to,
    task: `case6246 ${stamp} #${++seq}`,
    network_id: NET,
    force: true,
    ...extra,
  });
  expect(r.status).toBe(200);
  expect(r.body.ok).toBe(true);
  return r.body.task_id;
}

const backdateOverdue = (taskId: string, createdMinAgo = 61, expiredMinAgo = 1) => db.run(
  `UPDATE tasks
      SET created_at = datetime('now', ?2),
          delivered_at = datetime('now', ?2),
          expires_at = datetime('now', ?3)
    WHERE task_id = ?1`,
  [taskId, `-${createdMinAgo} minutes`, `-${expiredMinAgo} minutes`],
);

const taskRow = (taskId: string) => db.get(
  "SELECT status, expires_at, runtime_submitted_at, consumed_at, started_at, last_activity_at FROM tasks WHERE task_id = ?1",
  taskId,
) as {
  status: string;
  expires_at: string | null;
  runtime_submitted_at: string | null;
  consumed_at: string | null;
  started_at: string | null;
  last_activity_at: string | null;
};

const userNotices = () => db.all(
  "SELECT message_id, from_session, title, content, meta_json FROM user_inbox WHERE user_id = ?1 AND network_id = ?2 AND kind = ?3 ORDER BY created_at, message_id",
  userId, NET, KIND,
) as Array<{ message_id: string; from_session: string; title: string; content: string; meta_json: string }>;

const setTargetSession = async (status: "idle" | "working" | "offline", staleMinutesAgo?: number) => {
  const r = await tool(nodes.target.token, "report_status", {
    resume_id: `sdk-${nodes.target.nodeId}`,
    alias: nodes.target.alias,
    status,
    node_id: nodes.target.nodeId,
    network_id: NET,
  });
  expect(r.ok).toBe(true);
  if (typeof staleMinutesAgo === "number") {
    db.run(
      "UPDATE sessions SET last_seen_at = datetime('now', ?1), updated_at = datetime('now', ?1) WHERE alias = ?2 AND network_id = ?3",
      [`-${staleMinutesAgo} minutes`, nodes.target.alias, NET],
    );
  }
};

beforeAll(async () => {
  ({ db } = await import("./db.js"));
  ({ parseDbTimestampMs } = await import("./db-timestamp.js"));
  const { addNetworkMember, createNetworkTokenForNode, register } = await import("./auth.js");
  ({ TASK_EXPIRED_NOTICE_KIND: KIND } = await import("./task-expiry-notice.js"));
  ({ expireDeliveredToOfflineTargets: expireOffline } = await import("./task-offline-delivery.js"));
  ({ clearTaskStageMemoryForTest: clearStageMem } = await import("./task-stage-memory.js"));

  const boss = register(`qe6246_boss_${stamp}`, PW);
  expect(boss.ok).toBe(true);
  bossToken = boss.token!;
  NET = boss.network_id!;
  const bossId = boss.user!.user_id;

  const user = register(`qe6246_user_${stamp}`, PW);
  expect(user.ok).toBe(true);
  userToken = user.token!;
  userId = user.user!.user_id;
  expect(addNetworkMember(NET, userId, "member", bossId, { agentAccess: "all" }).ok).toBe(true);

  for (const key of ["sender", "target"] as const) {
    const alias = `qe6246-${key}-${stamp}`;
    const nodeId = `n_qe6246_${key}_${stamp}`;
    const minted = createNetworkTokenForNode(bossId, NET, alias, nodeId);
    expect(minted.ok).toBe(true);
    nodes[key] = { alias, nodeId, token: minted.token! };
  }

  const mod: any = await import("./server.js");
  patrol = mod.patrolExpiredTasks;
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;

  await tool(nodes.sender.token, "report_status", {
    resume_id: `sdk-${nodes.sender.nodeId}`,
    alias: nodes.sender.alias,
    status: "idle",
    node_id: nodes.sender.nodeId,
    network_id: NET,
  });
  await setTargetSession("idle");
}, 30_000);

beforeEach(async () => {
  resetNeverConsumedExpiryCountersForTest();
  clearStageMem();
  delete process.env.COMMHUB_BUSY_HEARTBEAT_FRESH_SECONDS;
  delete process.env.COMMHUB_BUSY_QUEUE_GRACE_MINUTES;
  delete process.env.COMMHUB_BUSY_QUEUE_MAX_EXTEND_HOURS;
  db.run("DELETE FROM tasks WHERE network_id = ?1", [NET]);
  db.run("DELETE FROM task_events WHERE network_id = ?1", [NET]);
  db.run("DELETE FROM task_late_replies WHERE network_id = ?1", [NET]);
  db.run("DELETE FROM task_terminal_events WHERE network_id = ?1", [NET]);
  db.run("DELETE FROM inbox WHERE network_id = ?1", [NET]);
  db.run("DELETE FROM user_inbox WHERE network_id = ?1", [NET]);
  await setTargetSession("idle");
});

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6246 (a) never mis-expire claimed / submitted / in-flight tasks", () => {
  test("task with runtime_submitted_at < expires_at (even if consumed_at is null or late) is never expired", async () => {
    const submittedOnly = await dispatch(userToken, nodes.target.alias);
    const submittedLateConsumed = await dispatch(userToken, nodes.target.alias);
    const neverTaken = await dispatch(userToken, nodes.target.alias);

    for (const id of [submittedOnly, submittedLateConsumed, neverTaken]) {
      backdateOverdue(id, 61, 1);
    }
    // Reproduces 主微软报销欧 Task 3: picked up & submitted at 16:00:57 (5m before 16:06 deadline)
    db.run("UPDATE tasks SET runtime_submitted_at = datetime('now', '-6 minutes') WHERE task_id = ?1", [submittedOnly]);
    db.run(
      "UPDATE tasks SET runtime_submitted_at = datetime('now', '-6 minutes'), consumed_at = datetime('now') WHERE task_id = ?1",
      [submittedLateConsumed],
    );

    patrol();

    expect(taskRow(submittedOnly).status).toBe("delivered");
    expect(taskRow(submittedLateConsumed).status).toBe("delivered");
    expect(taskRow(neverTaken).status).toBe("expired");
    const notices = userNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].content).toContain(neverTaken);
    expect(notices[0].content).not.toContain(submittedOnly);
    expect(notices[0].content).not.toContain(submittedLateConsumed);
  });

  test("task with started_at, last_activity_at, or live in-memory task_stage is never expired", async () => {
    const withStarted = await dispatch(userToken, nodes.target.alias);
    const withActivity = await dispatch(userToken, nodes.target.alias);
    const withLiveStage = await dispatch(userToken, nodes.target.alias);

    for (const id of [withStarted, withActivity, withLiveStage]) {
      backdateOverdue(id, 75, 15);
    }
    db.run("UPDATE tasks SET started_at = datetime('now', '-20 minutes') WHERE task_id = ?1", [withStarted]);
    db.run("UPDATE tasks SET last_activity_at = datetime('now', '-2 minutes') WHERE task_id = ?1", [withActivity]);

    const stageRes = await send(nodes.target.token, "POST", `/api/tasks/${withLiveStage}/stage`, {
      stage: "thinking",
      detail: "analyzing invoice",
      step_count: 1,
    });
    expect(stageRes.status).toBe(200);

    patrol();

    expect(taskRow(withStarted).status).toBe("delivered");
    expect(taskRow(withActivity).status).toBe("delivered");
    expect(taskRow(withLiveStage).status).toBe("delivered");
    expect(userNotices()).toHaveLength(0);
  });

  test("offline-delivery patrol (#2668) also protects tasks with runtime_submitted_at / started_at / live stage", async () => {
    const submitted = await dispatch(userToken, nodes.target.alias);
    const unconsumed = await dispatch(userToken, nodes.target.alias);
    for (const id of [submitted, unconsumed]) {
      db.run("UPDATE tasks SET delivered_at = datetime('now', '-45 minutes') WHERE task_id = ?1", [id]);
    }
    db.run("UPDATE tasks SET runtime_submitted_at = datetime('now', '-40 minutes') WHERE task_id = ?1", [submitted]);
    await setTargetSession("offline");

    const dropped = expireOffline();
    expect(dropped.map((d: any) => d.task_id)).toEqual([unconsumed]);
    expect(taskRow(submitted).status).toBe("delivered");
    expect(taskRow(unconsumed).status).toBe("expired");
  });
});

describe("#6246 (b) pause / extend queued TTL while target node is actively working", () => {
  test("active working node with fresh heartbeat extends queued task expires_at instead of expiring it", async () => {
    await setTargetSession("working");
    const queued = await dispatch(userToken, nodes.target.alias);
    backdateOverdue(queued, 62, 2);
    const beforeExpiresMs = parseDbTimestampMs(taskRow(queued).expires_at!);

    patrol();

    const after = taskRow(queued);
    expect(after.status).toBe("delivered");
    const afterExpiresMs = parseDbTimestampMs(after.expires_at!);
    expect(afterExpiresMs).toBeGreaterThan(Date.now() + 10 * 60_000);
    expect(afterExpiresMs).toBeGreaterThan(beforeExpiresMs);
    expect(userNotices()).toHaveLength(0);

    // Even right after the long task finishes and target flips to idle, the extended grace window
    // keeps the queued task alive so the node can pick it up without instant expiration.
    await setTargetSession("idle");
    patrol();
    expect(taskRow(queued).status).toBe("delivered");
    expect(userNotices()).toHaveLength(0);
  });

  test("stale working heartbeat (crashed node) does NOT pause expiry; idle / offline nodes expire normally", async () => {
    await setTargetSession("working");
    const staleWorkingTask = await dispatch(userToken, nodes.target.alias);
    backdateOverdue(staleWorkingTask, 62, 2);
    // Simulate crashed node: status stuck at 'working' but last heartbeat was 30m ago (> 10m freshness window)
    await setTargetSession("working", 30);

    patrol();

    expect(taskRow(staleWorkingTask).status).toBe("expired");
    expect(userNotices()).toHaveLength(1);
  });

  test("online node emitting live in-memory task_stage on an earlier task also pauses queued task expiry", async () => {
    const active = await dispatch(userToken, nodes.target.alias);
    const queued = await dispatch(userToken, nodes.target.alias);
    backdateOverdue(queued, 62, 2);
    const stageRes = await send(nodes.target.token, "POST", `/api/tasks/${active}/stage`, {
      stage: "tool",
      detail: "running reconciliation",
      step_count: 1,
    });
    expect(stageRes.status).toBe(200);

    patrol();

    expect(taskRow(queued).status).toBe("delivered");
    expect(parseDbTimestampMs(taskRow(queued).expires_at!)).toBeGreaterThan(Date.now() + 10 * 60_000);
    expect(userNotices()).toHaveLength(0);
  });

  test("max-extend safety ceiling eventually expires permanently wedged queued tasks", async () => {
    process.env.COMMHUB_BUSY_QUEUE_MAX_EXTEND_HOURS = "2";
    await setTargetSession("working");
    const ancient = await dispatch(userToken, nodes.target.alias);
    backdateOverdue(ancient, 180, 120); // 3 hours old (> 2h cap)

    patrol();

    expect(taskRow(ancient).status).toBe("expired");
    const notices = userNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].content).toContain("仍在忙碌执行其他任务");
    expect(notices[0].content).not.toContain("还有 0 个");
  });
});

describe("#6246 (c) accurate diagnostics when queued_ahead === 0 (never misleading '前方 0 个任务')", () => {
  test("preceding tasks failed/timed out during wait → explains prior busy/timeout avalanche instead of '还有 0 个'", async () => {
    // Reproduces 主微软报销欧: Task 1 & Task 2 created earlier, failed during Task 3's wait
    const t1 = await dispatch(userToken, nodes.target.alias);
    const t2 = await dispatch(userToken, nodes.target.alias);
    const t3 = await dispatch(userToken, nodes.target.alias);

    db.run(
      "UPDATE tasks SET status = 'failed', created_at = datetime('now', '-120 minutes'), completed_at = datetime('now', '-30 minutes') WHERE task_id = ?1",
      [t1],
    );
    db.run(
      "UPDATE tasks SET status = 'failed', created_at = datetime('now', '-90 minutes'), completed_at = datetime('now', '-10 minutes') WHERE task_id = ?1",
      [t2],
    );
    backdateOverdue(t3, 61, 1);

    patrol();

    expect(taskRow(t3).status).toBe("expired");
    const notices = userNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].content).not.toContain("还有 0 个");
    expect(notices[0].content).toContain("前序任务占用且刚发生失败/超时");
    expect(notices[0].content).toContain("失败/超时 2 个");
    expect(notices[0].content).toContain("并非一直空闲未处理");
  });

  test("target idle with zero prior tasks → explicitly says idle & no prior tasks (no '还有 0 个')", async () => {
    await setTargetSession("idle");
    const t = await dispatch(userToken, nodes.target.alias);
    backdateOverdue(t, 61, 1);

    patrol();

    expect(taskRow(t).status).toBe("expired");
    const notices = userNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].content).not.toContain("还有 0 个");
    expect(notices[0].content).toContain("处于空闲状态且无前序任务占用");
  });

  test("earlier task completed during wait → explains earlier task occupied and cleared (no '还有 0 个')", async () => {
    const earlier = await dispatch(userToken, nodes.target.alias);
    const queued = await dispatch(userToken, nodes.target.alias);
    db.run(
      "UPDATE tasks SET status = 'replied', created_at = datetime('now', '-100 minutes'), completed_at = datetime('now', '-5 minutes') WHERE task_id = ?1",
      [earlier],
    );
    backdateOverdue(queued, 61, 1);

    patrol();

    expect(taskRow(queued).status).toBe("expired");
    const notices = userNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].content).not.toContain("还有 0 个");
    expect(notices[0].content).toContain("曾被前序任务占用");
    expect(notices[0].content).toContain("完成 1 个");
  });

  test("target offline with zero prior tasks → explicitly says target offline (no '还有 0 个')", async () => {
    const t = await dispatch(userToken, nodes.target.alias);
    backdateOverdue(t, 61, 1);
    await setTargetSession("offline");

    patrol();

    expect(taskRow(t).status).toBe("expired");
    const notices = userNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].content).not.toContain("还有 0 个");
    expect(notices[0].content).toContain("处于离线状态");
  });
});
