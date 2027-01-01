// A pre-submission receipt must never update the runtime clock or act as an inbox ACK.
import { db, logTaskEvent, syncScheduledRunForTask } from "./db.js";
import { pendingInboxCount } from "./inbox-count.js";
import { assertNodeActive } from "./lifecycle-guard.js";
import { pushEvent, pushNetworkObserverEvent } from "./push.js";
import { isMetaRecalled, recallTaskRecord } from "./task-recall.js";
import { resolveNodeCaller } from "./create-node.js";
import { inspectTargetSessionState } from "./task-queue-expiry.js";
import { pushTaskStageEvent } from "./task-stage-push.js";

const phases = ["waiting", "delayed", "attention", "not_started"] as const;
type Phase = typeof phases[number];
export const AUTO_REDELIVER_MIN_REMAINING_MS = 60_000;
export const AUTO_REDELIVER_MAX_COUNT = 1;
type Input = {
  version: 1; ticket: string; inbox_id: string; phase: Phase; guarded?: true;
  elapsed_ms: number; budget_ms: number; waiting_ahead?: number;
  reason?: "timeout" | "queue_full" | "sender_limit";
};
export type QueueSnapshot = {
  version: 1; phase: Phase; queued_at: string; reported_at: string; deadline_at: string;
  guarded?: true; receipt_id?: string;
  outcome?: "requeued" | "transferred";
  actions?: ("retry" | "transfer")[];
  next_update_at?: string; waiting_ahead?: number; reason?: Input["reason"];
  auto_redeliver_pending?: true;
  auto_redeliver_count?: number;
  bumpable?: boolean;
  position?: "front" | "queued";
};
export type TaskQueuePositionSummary = {
  bumpable: boolean;
  position: "front" | "queued";
};
type Task = {
  from_node_id: string | null; meta_json: string | null;
  content: string; priority?: string; requires_response: string; parent_task_id: string | null;
  task_id: string; network_id: string; to_node_id: string | null; from_name: string; to_name: string;
  status: string; started_at?: string | null; runtime_submitted_at?: string; consumed_at?: string; turn_id?: string; thread_id?: string;
  expires_at?: string; result?: string; queue?: QueueSnapshot | TaskQueuePositionSummary;
};
type Slot = {
  task_id: string; inbox_id: string; ticket: string | null; phase_no: number;
  budget_ms: number; snapshot: string | null;
  auto_redeliver_count?: number; awaiting_idle_redeliver?: number;
};

const fields = new Set(["version", "ticket", "inbox_id", "phase", "elapsed_ms", "budget_ms", "waiting_ahead", "reason", "guarded"]);
const uint = (x: number, max: number) => Number.isSafeInteger(x) && x >= 0 && x <= max;
function valid(x: Input): boolean {
  if (!x || x.version !== 1 || !phases.includes(x.phase) || Object.keys(x).some(k => !fields.has(k))) return false;
  if (x.guarded !== undefined && x.guarded !== true) return false;
  if (typeof x.ticket !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(x.ticket)
      || typeof x.inbox_id !== "string" || !x.inbox_id || x.inbox_id.length > 200
      || !uint(x.budget_ms, 2_147_483_647) || !x.budget_ms || !uint(x.elapsed_ms, 2_147_483_647)) return false;
  if (x.phase === "not_started") return x.waiting_ahead === undefined &&
    (x.reason === "queue_full" || x.reason === "sender_limit" ||
      ((x.reason === undefined || x.reason === "timeout") && x.elapsed_ms + 1000 >= x.budget_ms));
  return !("reason" in x) && x.waiting_ahead !== undefined && uint(x.waiting_ahead, 1_000_000)
    && x.elapsed_ms < x.budget_ms && x.elapsed_ms + 1000 >= [0, 180_000, 600_000][phases.indexOf(x.phase)];
}

const active = new Set(["created", "delivered", "acked", "running"]);
export const transferredBeforeStart = "发送人已确认转交，原节点未开始执行。";
const unclaimedResult = "Hub 确认任务未获开工许可，已退出队列。原消息已保留。";
export function isQueueNotStartedReplyText(taskId: string, text: string | null | undefined): boolean {
  if (!text?.endsWith("仍未开始")) return false;
  const start = "codex-app-server 错误: 任务 " + taskId + " ";
  return text.includes(start + "在队列中等待 ") ||
    text.endsWith(start + "未进入队列（普通协作队列已满），仍未开始") ||
    text.endsWith(start + "未进入队列（同一发送人已有两条等待请求），仍未开始");
}

function inferQueueNotStartedReason(text: string | null | undefined): NonNullable<Input["reason"]> {
  if (text?.includes("普通协作队列已满")) return "queue_full";
  if (text?.includes("同一发送人已有两条等待请求")) return "sender_limit";
  return "timeout";
}

export function eligibleQueueTask(t: Task): boolean {
  if (t.runtime_submitted_at || t.consumed_at || t.thread_id || t.turn_id) return false;
  if (active.has(t.status)) return !t.result;
  // The failure reply and the last receipt are separate requests. Only a matching
  // failure may be annotated after the reply wins the race. Text alone never creates evidence.
  if (t.status === "failed" && (t.result === unclaimedResult || t.result === transferredBeforeStart)) return true;
  return t.status === "failed" && isQueueNotStartedReplyText(t.task_id, t.result);
}

const safeMeta = new Set(["auth_origin", "sender_is_node_owner", "source", "client_request_id"]);
export function plainRequest(t: Task): boolean {
  if (!t.content?.trim() || t.parent_task_id || t.requires_response !== "reply" || /^\s*\//.test(t.content)) return false;
  if (!t.meta_json) return true;
  try {
    const m = JSON.parse(t.meta_json);
    return m && typeof m === "object" && !Array.isArray(m) &&
      (!m.source || m.source === "dashboard-chat") && Object.keys(m).every(k => safeMeta.has(k));
  } catch { return false; }
}

// Only ordinary text may be handed to a different recipient. Reject even
// legacy inline attachment/secret envelopes without structured metadata.
export function mayChangeRecipient(t: Task): boolean {
  return !t.from_node_id && !!t.content && !/(?:\/api\/files\/|\[Agent Network local attachments\]|-----BEGIN (?:\w+ )?PRIVATE KEY-----|Bearer\s+\S+|(?:api[_-]?key|token|password|secret|密钥|密码)\s*[:=：]\s*\S+)/i.test(t.content);
}

// Only a guarded 10-minute receipt can offer a move during the wait. A
// client clock, delivery timestamp or a busy session is not such evidence.
export function canTransferWaiting(t: Task, q: QueueSnapshot, now = Date.now()) {
  return active.has(t.status) && eligibleQueueTask(t) && !!t.to_node_id &&
    q.guarded === true && !!q.receipt_id && q.phase === "attention" && !q.outcome &&
    Date.parse(q.deadline_at) > now && queueTaskExpiry(t) - now >= 1000 &&
    plainRequest(t) && mayChangeRecipient(t);
}

const iso = (ms: number) => new Date(ms).toISOString();
function snapshot(x: Input, prior: Slot | null, now: number, deadline: number): QueueSnapshot {
  const last: QueueSnapshot | undefined = prior?.snapshot ? JSON.parse(prior.snapshot) : undefined;
  const start = last ? Date.parse(last.queued_at) : now - x.elapsed_ms;
  const end = Math.min(start + x.budget_ms, deadline);
  const next = x.phase === "waiting" ? start + 180_000 : x.phase === "delayed" ? start + 600_000 : end;
  return {
    version: 1, phase: x.phase, queued_at: iso(start), reported_at: iso(now), deadline_at: iso(end),
    // A public revision protects against stale taps. The private execution ticket is never returned.
    ...((last ? last.guarded : x.guarded) ? { guarded: true, receipt_id: last?.receipt_id ?? crypto.randomUUID() } : {}),
    ...(x.phase !== "not_started" && next > now && next < end ? { next_update_at: iso(next) } : {}),
    ...(x.phase === "not_started" ? { reason: x.reason ?? "timeout" } : { waiting_ahead: x.waiting_ahead }),
  };
}

export function queueTaskExpiry(t: Pick<Task, "expires_at">) {
  return t.expires_at ? Date.parse(t.expires_at.includes("T") ? t.expires_at : t.expires_at.replace(" ", "T") + "Z") : Infinity;
}

function writeReceipt(t: Task, x: Input, now: number) {
  const expiry = queueTaskExpiry(t);
  if (!eligibleQueueTask(t) || (t.status === "failed" && x.phase !== "not_started")
      || !(expiry > now)) return "task_not_waiting";
  const delivery = db.get<{ acked: number }>(
    "SELECT acked FROM inbox WHERE id = ?1 AND network_id = ?2 AND COALESCE(task_id, id) = ?3",
    x.inbox_id, t.network_id, t.task_id,
  );
  if (!delivery || (delivery.acked && x.phase !== "not_started")) return "delivery_not_pending";
  const prev = db.get<Slot>("SELECT task_id, inbox_id, ticket, phase_no, budget_ms, snapshot FROM task_queue_receipts WHERE task_id = ?1", t.task_id);
  if (prev && (prev.inbox_id !== x.inbox_id || (prev.ticket && (prev.ticket !== x.ticket || prev.budget_ms !== x.budget_ms)))) {
    return "different_attempt";
  }
  const rank = phases.indexOf(x.phase);
  if (prev && prev.phase_no > 3) return "delivery_claimed";
  if (prev && prev.phase_no >= rank) return null;
  const queue = snapshot(x, prev ?? null, now, expiry);
  const res = db.run(
    `INSERT INTO task_queue_receipts (task_id, inbox_id, ticket, phase_no, budget_ms, snapshot)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(task_id) DO UPDATE SET ticket = excluded.ticket, phase_no = excluded.phase_no,
       budget_ms = excluded.budget_ms, snapshot = excluded.snapshot
     WHERE task_queue_receipts.inbox_id = excluded.inbox_id
       AND (task_queue_receipts.ticket IS NULL OR task_queue_receipts.ticket = excluded.ticket)
       AND task_queue_receipts.phase_no < excluded.phase_no`,
    [t.task_id, x.inbox_id, x.ticket, rank, x.budget_ms, JSON.stringify(queue)],
  );
  return res.changes ? queue : null;
}

/** Part of retry_task's transaction. A delayed POST for the previous inbox row is no longer eligible. */
export function resetTaskQueueReceipt(taskId: string, inboxId: string) {
  db.run(`INSERT INTO task_queue_receipts (task_id, inbox_id, phase_no, budget_ms, awaiting_idle_redeliver) VALUES (?1, ?2, -1, 0, 0)
          ON CONFLICT(task_id) DO UPDATE SET inbox_id = excluded.inbox_id, ticket = NULL, phase_no = -1,
            budget_ms = 0, snapshot = NULL, awaiting_idle_redeliver = 0`, [taskId, inboxId]);
}

// All mutations lock the task first, then compare the exact inbox attempt. Rank
// 4 reserves the start, not proof that turn/start reached the model.
function lockTask(id: string, networkId: string) {
  return db.get<Task>(
    `SELECT task_id, network_id, from_name, from_node_id, to_name, to_node_id, status, result, expires_at,
            content, priority, requires_response, parent_task_id,
            meta_json, runtime_submitted_at, consumed_at, thread_id, turn_id
       FROM tasks WHERE task_id = ?1 AND network_id = ?2` + (db.dialect === "postgres" ? " FOR UPDATE" : ""), id, networkId);
}

export function currentSlot(t: Task) {
  const s = db.get<Slot>("SELECT * FROM task_queue_receipts WHERE task_id = ?1", t.task_id);
  if (!s?.snapshot || !s.ticket) return null;
  const q = JSON.parse(s.snapshot) as QueueSnapshot;
  if (q.guarded !== true || !q.receipt_id) return null;
  return { s, q };
}
/** The original queue still owns these rows, even if its process has restarted.
 * Never put a ticket, task body or other sender's information in get_inbox. */
export function markProtectedDeliveries<T extends { id: string; type: string; task_id?: string | null }>(rows: T[]): T[] {
  const ids = rows.filter(r => r.type === "task").map(r => r.task_id || r.id);
  if (!ids.length) return rows;
  const slots = db.all<Pick<Slot, "task_id" | "inbox_id" | "snapshot">>(
    "SELECT task_id, inbox_id, snapshot FROM task_queue_receipts WHERE snapshot IS NOT NULL AND task_id IN ("
      + ids.map((_, i) => "?" + (i + 1)).join(",") + ")", ...ids);
  const guarded = new Map(slots.filter(s => s.snapshot && JSON.parse(s.snapshot).guarded === true).map(s => [s.task_id, s.inbox_id]));
  if (!guarded.size) return rows;
  return rows.map(r => r.type === "task" && guarded.get(r.task_id || r.id) === r.id ? { ...r, queue_guarded: true } : r);
}

/** Called within retry/reassign's transaction. Unconditional legacy writes
 * cannot resurrect a cancelled guarded task or duplicate a start grant. */
export function allowsLegacyRedispatch(task: Task) {
  const current = task.network_id ? lockTask(task.task_id, task.network_id) : task;
  return !!current && !isMetaRecalled(current.meta_json).recalled && current.status === task.status && current.to_name === task.to_name && !currentSlot(current);
}

export function pendingQueueDelivery(t: Task, s: Slot) {
  return !!db.get("SELECT id FROM inbox WHERE id = ?1 AND network_id = ?2 AND COALESCE(task_id, id) = ?3 AND acked = 0",
    s.inbox_id, t.network_id, t.task_id);
}

const refuse = (status: number, error: string) => Response.json({ ok: false, error }, { status });
function claim(t: Task, x: Pick<Input, "ticket" | "inbox_id">) {
  const slot = currentSlot(t);
  if (!slot || slot.s.inbox_id !== x.inbox_id || slot.s.ticket !== x.ticket) return refuse(409, "attempt_mismatch");
  const { s, q } = slot;
  const now = Date.now();
  if (!active.has(t.status) || !(queueTaskExpiry(t) > now) || !pendingQueueDelivery(t, s)) return refuse(409, "delivery_closed");
  if (!eligibleQueueTask(t) || !(Date.parse(q.deadline_at) > now)) return refuse(409, "start_not_confirmed");
  if (s.phase_no !== 4 && !db.run(
    `UPDATE task_queue_receipts SET phase_no = 4
      WHERE task_id = ?1 AND inbox_id = ?2 AND ticket = ?3 AND phase_no BETWEEN 0 AND 2`,
    [t.task_id, s.inbox_id, s.ticket]).changes) return refuse(409, "start_not_confirmed");
  return Response.json({ ok: true, start: true });
}

export type HeldQueueStageEvent = {
  duplicate?: true;
  networkId: string;
  taskId: string;
  from: string;
  to: string;
  status: "delivered";
  queue: QueueSnapshot;
};

export type IdleRedeliveredTask = {
  taskId: string;
  networkId: string;
  inboxId: string;
  from: string;
  toAlias: string;
  priority: string;
};

function canHoldForIdleRedeliver(t: Task, s: Slot, q: QueueSnapshot, now: number): boolean {
  if (!active.has(t.status) || !eligibleQueueTask(t) || !t.to_node_id) return false;
  if (isMetaRecalled(t.meta_json).recalled || !plainRequest(t)) return false;
  if (q.guarded !== true || !q.receipt_id || q.outcome) return false;
  if (s.phase_no < 0 || s.phase_no > 3) return false;
  if ((s.auto_redeliver_count ?? 0) >= AUTO_REDELIVER_MAX_COUNT) return false;
  if ((s.awaiting_idle_redeliver ?? 0) !== 0) return false;
  const remaining = queueTaskExpiry(t) - now;
  return remaining >= AUTO_REDELIVER_MIN_REMAINING_MS;
}

function holdSlotForIdleInTx(
  t: Task,
  s: Slot,
  q: QueueSnapshot,
  actor: string,
  reason: NonNullable<Input["reason"]>,
  now: number,
): HeldQueueStageEvent | null {
  if (!canHoldForIdleRedeliver(t, s, q, now)) return null;
  const nextCount = (s.auto_redeliver_count ?? 0) + 1;
  const held: QueueSnapshot = {
    ...q,
    phase: "not_started",
    reported_at: iso(now),
    reason: q.reason ?? reason,
    next_update_at: undefined,
    waiting_ahead: undefined,
    auto_redeliver_pending: true,
    auto_redeliver_count: nextCount,
  };
  const updated = db.run(
    `UPDATE task_queue_receipts
        SET phase_no = 3,
            snapshot = ?1,
            auto_redeliver_count = auto_redeliver_count + 1,
            awaiting_idle_redeliver = 1
      WHERE task_id = ?2 AND inbox_id = ?3 AND ticket = ?4
        AND phase_no BETWEEN 0 AND 3
        AND auto_redeliver_count < ?5
        AND awaiting_idle_redeliver = 0`,
    [JSON.stringify(held), t.task_id, s.inbox_id, s.ticket, AUTO_REDELIVER_MAX_COUNT],
  );
  if (!updated.changes) return null;
  db.run(
    "UPDATE inbox SET acked = 1 WHERE id = ?1 AND network_id = ?2 AND COALESCE(task_id, id) = ?3",
    [s.inbox_id, t.network_id, t.task_id],
  );
  db.run(
    `UPDATE tasks SET status = 'delivered', started_at = NULL
      WHERE task_id = ?1 AND network_id = ?2 AND status IN ('created', 'delivered', 'acked', 'running')`,
    [t.task_id, t.network_id],
  );
  syncScheduledRunForTask(t.task_id, t.network_id);
  logTaskEvent(t.task_id, t.status, "delivered", actor, "queue_not_started_hold_for_idle");
  return {
    networkId: t.network_id,
    taskId: t.task_id,
    from: t.from_name,
    to: t.to_name,
    status: "delivered",
    queue: held,
  };
}

/**
 * #6548 — Called inside send_reply / send_peer_reply's transaction when a node reports a
 * queue-not-started failure. Only proven unstarted guarded deliveries (phase_no IN 0..3,
 * never claimed at 4) with >= 60s remaining TTL and auto_redeliver_count < 1 are held for
 * automatic redelivery once the target node returns idle.
 */
export function holdUnstartedQueueForIdleRedeliverInTx(opts: {
  taskId: string;
  networkId: string | null | undefined;
  actor: string;
  replyText: string;
  now?: number;
}): HeldQueueStageEvent | null {
  if (db.transactionalFeaturesRefusal || !opts.networkId) return null;
  if (!isQueueNotStartedReplyText(opts.taskId, opts.replyText)) return null;
  const now = opts.now ?? Date.now();
  const t = lockTask(opts.taskId, opts.networkId);
  if (!t) return null;
  const slot = currentSlot(t);
  if (!slot) return null;
  const reason = inferQueueNotStartedReason(opts.replyText);
  // A lost response must not use up the one retry or turn a held task into a failure.
  const { s, q } = slot;
  if (active.has(t.status) && eligibleQueueTask(t) && s.awaiting_idle_redeliver === 1
      && s.phase_no === 3 && q.auto_redeliver_pending === true && q.reason === reason) {
    return { networkId: t.network_id, taskId: t.task_id, from: t.from_name, to: t.to_name,
      status: "delivered", queue: q, duplicate: true };
  }
  return holdSlotForIdleInTx(t, s, q, opts.actor, reason, now);
}

function expireHeldTaskInTx(
  t: Task,
  s: Slot,
  q: QueueSnapshot,
  actor: string,
  now: number,
) {
  const closed: QueueSnapshot = {
    ...q,
    phase: "not_started",
    reported_at: iso(now),
    reason: q.reason ?? "timeout",
    next_update_at: undefined,
    waiting_ahead: undefined,
    auto_redeliver_pending: undefined,
  };
  const updated = db.run(
    `UPDATE task_queue_receipts
        SET phase_no = 3, snapshot = ?1, awaiting_idle_redeliver = 0
      WHERE task_id = ?2 AND inbox_id = ?3 AND awaiting_idle_redeliver = 1`,
    [JSON.stringify(closed), t.task_id, s.inbox_id],
  );
  if (!updated.changes) return null;
  db.run(
    `UPDATE tasks SET status = 'expired', completed_at = datetime('now'), result = ?1
      WHERE task_id = ?2 AND network_id = ?3 AND status IN ('created', 'delivered', 'acked', 'running')`,
    ["任务在开工前已到期。", t.task_id, t.network_id],
  );
  db.run(
    "UPDATE inbox SET acked = 1 WHERE COALESCE(task_id, id) = ?1 AND network_id = ?2 AND acked = 0",
    [t.task_id, t.network_id],
  );
  syncScheduledRunForTask(t.task_id, t.network_id);
  logTaskEvent(t.task_id, t.status, "expired", actor, "queue_not_started_expired");
  return {
    networkId: t.network_id,
    taskId: t.task_id,
    from: t.from_name,
    to: t.to_name,
    status: "expired",
    queue: closed,
  };
}

function redeliverHeldTaskInTx(
  t: Task,
  s: Slot,
  targetAlias: string,
  now: number,
): IdleRedeliveredTask | null {
  if (!active.has(t.status) || !eligibleQueueTask(t) || !t.to_node_id) return null;
  if (isMetaRecalled(t.meta_json).recalled || !plainRequest(t)) return null;
  if (s.phase_no !== 3 || (s.awaiting_idle_redeliver ?? 0) !== 1) return null;
  if (!(queueTaskExpiry(t) > now)) return null;
  if (!assertNodeActive(targetAlias, t.network_id).ok) return null;

  const prevInbox = db.get<{ context: string | null }>(
    "SELECT context FROM inbox WHERE id = ?1 AND network_id = ?2",
    s.inbox_id, t.network_id,
  );
  const newInboxId = crypto.randomUUID();
  const claimed = db.run(
    `UPDATE task_queue_receipts
        SET inbox_id = ?1,
            ticket = NULL,
            phase_no = -1,
            budget_ms = 0,
            snapshot = NULL,
            awaiting_idle_redeliver = 0
      WHERE task_id = ?2
        AND inbox_id = ?3
        AND phase_no = 3
        AND awaiting_idle_redeliver = 1`,
    [newInboxId, t.task_id, s.inbox_id],
  );
  if (!claimed.changes) return null;

  db.run(
    "UPDATE inbox SET acked = 1 WHERE COALESCE(task_id, id) = ?1 AND network_id = ?2 AND acked = 0",
    [t.task_id, t.network_id],
  );
  const priority = t.priority || "normal";
  db.run(
    `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, context, from_session, requires_response, network_id, meta_json)
     VALUES (?1, ?2, ?3, ?4, 'task', ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    [
      newInboxId, t.task_id, targetAlias, t.to_node_id, priority,
      t.content, prevInbox?.context ?? null, t.from_name,
      t.requires_response || "reply", t.network_id, t.meta_json ?? null,
    ],
  );
  db.run(
    `UPDATE tasks
        SET status = 'delivered',
            to_name = ?1,
            started_at = NULL,
            delivered_at = datetime('now')
      WHERE task_id = ?2 AND network_id = ?3
        AND status IN ('created', 'delivered', 'acked', 'running')`,
    [targetAlias, t.task_id, t.network_id],
  );
  syncScheduledRunForTask(t.task_id, t.network_id);
  logTaskEvent(t.task_id, t.status, "delivered", "hub:auto_redeliver", "queue_not_started_idle_redeliver");
  return {
    taskId: t.task_id,
    networkId: t.network_id,
    inboxId: newInboxId,
    from: t.from_name,
    toAlias: targetAlias,
    priority,
  };
}

function pushIdleRedeliverEvents(item: IdleRedeliveredTask) {
  try {
    pushEvent(item.toAlias, {
      type: "new_task",
      inbox_count: pendingInboxCount(item.toAlias, item.networkId),
      priority: item.priority,
      from: item.from,
    }, item.networkId);
  } catch {}
  try {
    pushNetworkObserverEvent(item.networkId, {
      type: "new_task",
      task_id: item.taskId,
      from: item.from,
      to: item.toAlias,
      status: "delivered",
      priority: item.priority,
    });
  } catch {}
  pushTaskStageEvent({
    networkId: item.networkId,
    taskId: item.taskId,
    from: item.from,
    to: item.toAlias,
    status: "delivered",
  });
}

/**
 * #6548 hotfix — Always probe the tiny partial index `idx_task_queue_receipts_awaiting_idle`
 * FIRST without joining `tasks`. On large SQLite databases without ANALYZE stats, joining
 * `task_queue_receipts` with `tasks` lets SQLite pick `idx_tasks_network_created` /
 * `idx_tasks_network_status` and scan millions of historical tasks on every `report_status(idle)`.
 * When 0 rows are awaiting redelivery (99.99% of heartbeats), this short-circuits in <0.02ms
 * without touching `tasks` at all; when non-empty, Step 2 fetches only those exact task_ids
 * by PRIMARY KEY and filters/sorts FIFO in JS (SQLite + PostgreSQL identical).
 */
export const AWAITING_IDLE_REDELIVER_IDS_SQL =
  "SELECT task_id FROM task_queue_receipts WHERE awaiting_idle_redeliver = 1 LIMIT 500";

export function buildHeldTasksByIdSql(columns: string, count: number): string {
  const placeholders = Array.from({ length: count }, (_, i) => `?${i + 1}`).join(",");
  return `SELECT ${columns} FROM tasks WHERE task_id IN (${placeholders})`;
}

function listAwaitingIdleRedeliverTaskIds(): string[] {
  return db.all<{ task_id: string }>(AWAITING_IDLE_REDELIVER_IDS_SQL).map((r) => r.task_id);
}

function compareCreatedFifo(
  a: { created_at?: string | null; task_id: string },
  b: { created_at?: string | null; task_id: string },
): number {
  const ca = a.created_at ?? "";
  const cb = b.created_at ?? "";
  return ca < cb ? -1 : ca > cb ? 1 : a.task_id.localeCompare(b.task_id);
}

/**
 * #6548 — Triggered after a node reports status='idle' (and by patrol as a safety net).
 * Re-delivers at most `limit` (default 1, oldest FIFO) proven unstarted held task(s)
 * for this idle node, preserving original task_id, auth context, and expires_at.
 */
export function redeliverAwaitingTasksForIdleNode(opts: {
  networkId: string;
  nodeId: string;
  alias?: string | null;
  now?: number;
  limit?: number;
}): IdleRedeliveredTask[] {
  if (db.transactionalFeaturesRefusal || !opts.networkId || !opts.nodeId) return [];
  const heldIds = listAwaitingIdleRedeliverTaskIds();
  if (heldIds.length === 0) return [];
  const now = opts.now ?? Date.now();
  const limit = Math.max(1, opts.limit ?? 1);
  const candidates = db.all<{
    task_id: string;
    network_id: string | null;
    to_node_id: string | null;
    created_at: string | null;
  }>(
    buildHeldTasksByIdSql("task_id, network_id, to_node_id, created_at", heldIds.length),
    ...heldIds,
  )
    .filter((t) => t.network_id === opts.networkId && t.to_node_id === opts.nodeId)
    .sort(compareCreatedFifo)
    .slice(0, 50);
  const delivered: IdleRedeliveredTask[] = [];
  for (const row of candidates) {
    if (delivered.length >= limit) break;
    const outcome = db.transaction(() => {
      const t = lockTask(row.task_id, opts.networkId);
      if (!t) return null;
      const slot = currentSlot(t);
      if (!slot || (slot.s.awaiting_idle_redeliver ?? 0) !== 1) return null;
      if (!active.has(t.status) || !eligibleQueueTask(t) || isMetaRecalled(t.meta_json).recalled || !plainRequest(t)) {
        db.run("UPDATE task_queue_receipts SET awaiting_idle_redeliver = 0 WHERE task_id = ?1 AND awaiting_idle_redeliver = 1", [t.task_id]);
        return null;
      }
      if (queueTaskExpiry(t) <= now) {
        const expiredEv = expireHeldTaskInTx(t, slot.s, slot.q, "patrol", now);
        return expiredEv ? { kind: "expired" as const, event: expiredEv } : null;
      }
      const lock = db.dialect === "postgres" ? " FOR UPDATE" : "";
      const sess = db.get<{ status: string | null; alias: string | null }>(
        `SELECT status, alias FROM sessions
          WHERE network_id = ?1 AND node_id = ?2
          ORDER BY COALESCE(last_seen_at, updated_at) DESC LIMIT 1` + lock,
        opts.networkId, opts.nodeId,
      );
      if (!sess || String(sess.status ?? "").trim().toLowerCase() !== "idle") return null;
      const targetAlias = (sess.alias || opts.alias || t.to_name).trim();
      if (!targetAlias) return null;
      const item = redeliverHeldTaskInTx(t, slot.s, targetAlias, now);
      return item ? { kind: "redelivered" as const, item } : null;
    });
    if (!outcome) continue;
    if (outcome.kind === "expired") {
      pushTaskStageEvent(outcome.event);
    } else {
      pushIdleRedeliverEvents(outcome.item);
      delivered.push(outcome.item);
    }
  }
  return delivered;
}

// A receiver that dies mid-wait cannot send its last receipt. Only a delivery
// that enrolled in mandatory grants can be retired on the Hub's own evidence.
// Leave time for the normal terminal reply. Never extend the original TTL.
function due(q: QueueSnapshot, t: Pick<Task, "expires_at">, now: number) {
  if (q.guarded !== true || !q.receipt_id || q.outcome) return false;
  const at = Date.parse(q.phase === "not_started" ? q.reported_at : q.deadline_at);
  return Math.min(queueTaskExpiry(t), at + 30_000) <= now;
}

export function retireUnclaimedQueues(now = Date.now()): number {
  if (db.transactionalFeaturesRefusal) return 0;
  let retired = 0;

  // Phase A (#6548): settle expired held tasks or sweep idle targets for tasks awaiting idle redeliver.
  // Short-circuit via partial index `idx_task_queue_receipts_awaiting_idle` before touching `tasks`.
  const heldIds = listAwaitingIdleRedeliverTaskIds();
  const heldRows = heldIds.length === 0
    ? []
    : db.all<Pick<Task, "task_id" | "network_id" | "to_name" | "to_node_id" | "expires_at"> & { created_at: string | null }>(
        buildHeldTasksByIdSql("task_id, network_id, to_name, to_node_id, expires_at, created_at", heldIds.length),
        ...heldIds,
      )
        .sort(compareCreatedFifo)
        .slice(0, 200);
  const redeliveredNodes = new Set<string>();
  for (const row of heldRows) {
    if (!row.network_id) continue;
    const outcome = db.transaction(() => {
      const t = lockTask(row.task_id, row.network_id);
      if (!t) return null;
      const slot = currentSlot(t);
      if (!slot || (slot.s.awaiting_idle_redeliver ?? 0) !== 1) return null;
      if (!active.has(t.status) || !eligibleQueueTask(t) || isMetaRecalled(t.meta_json).recalled || !plainRequest(t)) {
        db.run("UPDATE task_queue_receipts SET awaiting_idle_redeliver = 0 WHERE task_id = ?1 AND awaiting_idle_redeliver = 1", [t.task_id]);
        return null;
      }
      if (queueTaskExpiry(t) <= now) {
        const expiredEv = expireHeldTaskInTx(t, slot.s, slot.q, "patrol", now);
        return expiredEv ? { kind: "expired" as const, event: expiredEv } : null;
      }
      if (!t.to_node_id) return null;
      const nodeKey = `${t.network_id}\0${t.to_node_id}`;
      if (redeliveredNodes.has(nodeKey)) return null;
      const targetState = inspectTargetSessionState(t.to_name, t.network_id, t.to_node_id, now);
      if (!targetState.fresh || targetState.status !== "idle") return null;
      const sess = db.get<{ alias: string | null }>(
        `SELECT alias FROM sessions WHERE network_id = ?1 AND node_id = ?2
          ORDER BY COALESCE(last_seen_at, updated_at) DESC LIMIT 1`,
        t.network_id, t.to_node_id,
      );
      const targetAlias = (sess?.alias || t.to_name).trim();
      const item = targetAlias ? redeliverHeldTaskInTx(t, slot.s, targetAlias, now) : null;
      if (item) redeliveredNodes.add(nodeKey);
      return item ? { kind: "redelivered" as const, item } : null;
    });
    if (!outcome) continue;
    if (outcome.kind === "expired") {
      pushTaskStageEvent(outcome.event);
      if (++retired >= 200) return retired;
    } else {
      pushIdleRedeliverEvents(outcome.item);
    }
  }

  // Phase B: retire or hold overdue non-held guarded waits (phase_no IN 0..3).
  const rows = db.all<Pick<Task, "task_id" | "network_id" | "expires_at"> & { snapshot: string }>(
    `SELECT t.task_id,t.network_id,t.expires_at,r.snapshot FROM tasks t
       JOIN task_queue_receipts r ON r.task_id=t.task_id
      WHERE t.status IN ('created','delivered','acked','running')
        AND t.consumed_at IS NULL AND t.runtime_submitted_at IS NULL
        AND t.thread_id IS NULL AND t.turn_id IS NULL
        AND r.phase_no BETWEEN 0 AND 3 AND r.snapshot IS NOT NULL
        AND r.awaiting_idle_redeliver = 0`);
  for (const row of rows) {
    if (!row.network_id || !due(JSON.parse(row.snapshot), row, now)) continue;
    const outcome = db.transaction(() => {
      const t = lockTask(row.task_id, row.network_id);
      if (!t || !active.has(t.status) || !eligibleQueueTask(t)) return null;
      const slot = currentSlot(t);
      if (!slot || slot.s.phase_no < 0 || slot.s.phase_no > 3 || (slot.s.awaiting_idle_redeliver ?? 0) !== 0
          || !due(slot.q, t, now) || (slot.s.phase_no < 3 && !pendingQueueDelivery(t, slot.s))) return null;
      const { s, q } = slot;
      const expired = queueTaskExpiry(t) <= now;
      if (!expired && s.phase_no === 3 && canHoldForIdleRedeliver(t, s, q, now)) {
        const targetState = inspectTargetSessionState(t.to_name, t.network_id, t.to_node_id, now);
        const heldEv = holdSlotForIdleInTx(t, s, q, "patrol", q.reason ?? "timeout", now);
        if (heldEv) {
          if (targetState.fresh && targetState.status === "idle" && t.to_node_id) {
            const nodeKey = `${t.network_id}\0${t.to_node_id}`;
            if (!redeliveredNodes.has(nodeKey)) {
              const refreshed = currentSlot(t);
              const sess = db.get<{ alias: string | null }>(
                `SELECT alias FROM sessions WHERE network_id = ?1 AND node_id = ?2
                  ORDER BY COALESCE(last_seen_at, updated_at) DESC LIMIT 1`,
                t.network_id, t.to_node_id,
              );
              const targetAlias = (sess?.alias || t.to_name).trim();
              const item = refreshed && targetAlias ? redeliverHeldTaskInTx(t, refreshed.s, targetAlias, now) : null;
              if (item) {
                redeliveredNodes.add(nodeKey);
                return { kind: "redelivered" as const, item };
              }
            }
          }
          return { kind: "held" as const, event: heldEv };
        }
      }
      const status = expired ? "expired" : "failed";
      const closed: QueueSnapshot = { ...q, phase: "not_started", reported_at: iso(now),
        reason: q.reason ?? "timeout", next_update_at: undefined, waiting_ahead: undefined,
        auto_redeliver_pending: undefined };
      if (!db.run(`UPDATE task_queue_receipts SET phase_no=3, snapshot=?1, awaiting_idle_redeliver=0
          WHERE task_id=?2 AND inbox_id=?3 AND ticket=?4 AND phase_no BETWEEN 0 AND 3 AND awaiting_idle_redeliver=0`,
        [JSON.stringify(closed), t.task_id, s.inbox_id, s.ticket]).changes) return null;
      db.run("UPDATE tasks SET status=?1, completed_at=datetime('now'), result=?2 WHERE task_id=?3",
        [status, expired ? "任务在开工前已到期。" : unclaimedResult, t.task_id]);
      db.run("UPDATE inbox SET acked=1 WHERE id=?1 AND network_id=?2 AND COALESCE(task_id,id)=?3",
        [s.inbox_id, t.network_id, t.task_id]);
      syncScheduledRunForTask(t.task_id, t.network_id);
      logTaskEvent(t.task_id, t.status, status, "patrol", "queue_not_started");
      return {
        kind: "retired" as const,
        event: { networkId: t.network_id, taskId: t.task_id, from: t.from_name, to: t.to_name, status, queue: closed },
      };
    });
    if (!outcome) continue;
    if (outcome.kind === "redelivered") {
      pushIdleRedeliverEvents(outcome.item);
    } else if (outcome.kind === "held") {
      pushTaskStageEvent(outcome.event);
    } else {
      pushTaskStageEvent(outcome.event);
      if (++retired >= 200) break;
    }
  }
  return retired;
}

/** Call only after the existing recall route's authenticated sender and network checks. */
export function cancelWaiting(taskId: string, networkId: string, revision: string, actor: string, senderId?: string | null) {
  if (db.transactionalFeaturesRefusal) return undefined;
  return db.transaction(() => {
    const t = lockTask(taskId, networkId);
    if (!t || !active.has(t.status) || !eligibleQueueTask(t) || !(queueTaskExpiry(t) > Date.now())) return;
    if (senderId ? t.from_node_id !== senderId : t.from_node_id || t.from_name !== actor) return;
    const slot = currentSlot(t);
    if (!slot || slot.q.receipt_id !== revision) return;
    const heldForIdle = slot.s.phase_no === 3 && (slot.s.awaiting_idle_redeliver ?? 0) === 1;
    if (!heldForIdle && (slot.s.phase_no < 0 || slot.s.phase_no > 2
        || !(Date.parse(slot.q.deadline_at) > Date.now()) || !pendingQueueDelivery(t, slot.s))) return;
    return recallTaskRecord(db, { task: t, actor });
  });
}

export async function reportTaskQueue(req: Request, encodedId: string, tokenId?: string | null, networkId?: string | null, requestStart = false) {
  if (!networkId || !tokenId) return refuse(403, "node_token_required");
  let id: string;
  try { id = decodeURIComponent(encodedId); } catch { return refuse(400, "invalid_task_id"); }
  if (!id || id.length > 200) return refuse(400, "invalid_task_id");
  const sizeLimit = 2048;
  if (Number(req.headers.get("content-length")) > sizeLimit) return refuse(413, "payload_too_large");
  let x: Input;
  try {
    const raw = await req.text();
    if (Buffer.byteLength(raw) > sizeLimit) return refuse(413, "payload_too_large");
    x = JSON.parse(raw);
  } catch { return refuse(400, "invalid_json"); }
  if (requestStart) {
    if (!x || typeof x.ticket !== "string" || typeof x.inbox_id !== "string" ||
      Object.keys(x).some(k => k !== "ticket" && k !== "inbox_id")) return refuse(400, "invalid_claim");
  } else if (!valid(x)) return refuse(400, "invalid_queue_receipt");
  const caller = resolveNodeCaller(tokenId);
  if (!caller.ok || caller.kind !== "node" || caller.networkId !== networkId) return refuse(403, "node_token_required");
  if (db.transactionalFeaturesRefusal) return refuse(503, "queue_receipts_unavailable");
  const result = db.transaction(() => {
    const t = lockTask(id, networkId);
    if (!t) return refuse(404, "task_not_found");
    if (t.to_node_id ? caller.nodeId !== t.to_node_id : caller.alias !== t.to_name) return refuse(403, "task_not_owned");
    if (requestStart) return claim(t, x);
    const queue = writeReceipt(t, x, Date.now());
    return typeof queue === "string" ? refuse(409, queue) : { t, queue };
  });
  if (result instanceof Response) return result;
  const { t, queue } = result;
  if (queue) pushTaskStageEvent({ networkId, taskId: id, from: t.from_name, to: t.to_name, status: t.status, queue });
  return Response.json({ ok: true, changed: !!queue });
}

/** Enrich only already-authorized rows. One indexed lookup per page, no work for completed history. */
export function attachTaskQueues(
  rows: unknown[],
  delegated?: (task: Task, snapshot: QueueSnapshot, phase: number) => QueueSnapshot["actions"],
) {
  const candidates = (rows as Task[]).filter(t => t && eligibleQueueTask(t));
  if (!candidates.length) return;
  const byId = new Map(candidates.map(t => [t.task_id, t]));
  const ids = [...byId.keys()];
  const placeholders = ids.map((_, i) => "?" + (i + 1)).join(",");

  type SlotHint = Pick<Slot, "task_id" | "phase_no" | "snapshot"> & { has_ticket?: number; inbox_id?: string };
  const slots = db.all<SlotHint>(
    `SELECT task_id, phase_no, snapshot${delegated ? ", inbox_id, CASE WHEN ticket <> '' THEN 1 ELSE 0 END AS has_ticket" : ""}
     FROM task_queue_receipts WHERE task_id IN (${placeholders})`,
    ...ids,
  );
  const slotByTask = new Map<string, SlotHint>();
  for (const slot of slots) slotByTask.set(slot.task_id, slot);

  // #5379 Phase 1 — read latest inbox row per candidate task so queued bubbles know
  // bumpable (unacked, unstarted, non-terminal) and position ("front" | "queued").
  const inboxRows = db.all<{ logical_task_id: string; acked: number; front_rank: number | null; id?: string; network_id?: string }>(
    `SELECT COALESCE(task_id, id) AS logical_task_id, acked, front_rank${delegated ? ", id, network_id" : ""}
       FROM inbox
      WHERE type = 'task' AND COALESCE(task_id, id) IN (${placeholders})
      ORDER BY acked ASC, created_at DESC, id DESC`,
    ...ids,
  );
  const latestInbox = new Map<string, { acked: number; front_rank: number | null }>();
  const pending = new Set<string>();
  for (const row of inboxRows) {
    // Confirm the receipt still refers to the unacknowledged delivery in this
    // network. Reuse the batch above rather than querying each descendant.
    if (delegated && row.id && Number(row.acked) === 0 &&
        row.network_id === byId.get(row.logical_task_id)?.network_id &&
        row.id === slotByTask.get(row.logical_task_id)?.inbox_id) pending.add(row.logical_task_id);
    if (!latestInbox.has(row.logical_task_id)) {
      latestInbox.set(row.logical_task_id, { acked: Number(row.acked), front_rank: row.front_rank });
    }
  }

  for (const t of candidates) {
    const slot = slotByTask.get(t.task_id);
    const inbox = latestInbox.get(t.task_id);
    const claimedOrStarted =
      t.status === "running"
      || t.status === "acked"
      || Boolean(t.started_at)
      || Boolean(t.runtime_submitted_at)
      || Boolean(t.consumed_at)
      || Boolean(t.thread_id)
      || Boolean(t.turn_id)
      || Boolean(t.result)
      || isMetaRecalled(t.meta_json).recalled
      || (slot !== undefined && slot.phase_no >= 4);
    const bumpable = active.has(t.status) && !claimedOrStarted && inbox !== undefined && inbox.acked === 0;
    const position: "front" | "queued" = inbox?.front_rank !== null && inbox?.front_rank !== undefined
      ? "front"
      : "queued";

    const hasVisibleSnapshot =
      slot !== undefined
      && slot.snapshot !== null
      && (slot.phase_no === 0 || slot.phase_no === 1 || slot.phase_no === 2 || slot.phase_no === 3 || slot.phase_no === 5);

    if (hasVisibleSnapshot && slot.snapshot) {
      const q: QueueSnapshot = JSON.parse(slot.snapshot);
      if (t.parent_task_id) {
        // Never inherit another viewer's actions from a stored snapshot.
        delete q.actions;
        const actions = slot.has_ticket && (slot.phase_no !== 2 || pending.has(t.task_id)) &&
          delegated?.(t, q, slot.phase_no);
        if (actions) q.actions = actions;
      } else if (canTransferWaiting(t, q)) {
        q.actions = ["transfer"];
      } else if (t.status === "failed" && q.guarded && q.phase === "not_started" && !q.outcome &&
          !!t.to_node_id && queueTaskExpiry(t) - Date.now() >= 1000 && plainRequest(t)) {
        // Endpoint availability only. Authorization, target and receipt are rechecked at confirmation.
        q.actions = mayChangeRecipient(t) ? ["retry", "transfer"] : ["retry"];
      }
      if (active.has(t.status) || q.phase === "not_started") {
        t.queue = { ...q, bumpable, position };
      }
    } else if (bumpable) {
      t.queue = { bumpable: true, position };
    }
  }
}
