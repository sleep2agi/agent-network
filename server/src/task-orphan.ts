// #758 —— 「孤儿任务」:任务还停在 acked / running,接收节点却已经回到 idle(或 offline)、
// 并且在任务开工之后还报过状态 —— 节点转去干别的了,没回这一条。
//
// 生产只读实测:17 条任务 acked / running 超过 1 小时,接收节点早已 idle;最长一条(admin 的 P0)挂了 15.7 小时。
// 以前巡检只对 delivered 记警告(task-lifecycle-watcher.ts),acked / running 这一段谁都看不见。
//
// 规则(每次 5 分钟任务巡检跑一遍,server.ts runTaskPatrol):
//   status ∈ {acked, running}
//   ∧ 开工时刻 = COALESCE(started_at, delivered_at, created_at) 早于 COMMHUB_ORPHAN_TASK_MINUTES(默认 60;0 = 关)
//   ∧ 开工时刻在最近 COMMHUB_ORPHAN_TASK_LOOKBACK_HOURS 内(默认 72;0 = 不设上限)—— 首次部署不爆发历史通知
//   ∧ 接收节点(sessions 同网络同别名)当前 status ∈ {idle, offline}
//   ∧ 节点最后一次报状态 COALESCE(last_seen_at, updated_at) 晚于开工时刻
// 命中后对每条任务**只做一次**:
//   - task_events 写一行 event_type = event_key = task.orphan_suspected(唯一索引 (task_id, event_key) 兜底,
//     ON CONFLICT DO NOTHING;只有真插进去的那一次才往下走)。
//   - 通知派活的一方,与过期通知同一条路(task-expiry-notice.ts 的 classifyExpirySender / deliver):
//     agent → inbox reply + new_reply;人 → user_inbox;scheduler / hub / api → 不发。
//   - **不改任务状态**:不 fail、不关、不碰过期语义。

import { createHash } from "node:crypto";
import { db } from "./db.js";
import { parseDbTimestampMs } from "./db-timestamp.js";
import { addNetworkScope, type RestNetworkScope } from "./network-scope.js";
import { classifyExpirySender, deliver, type ExpiredTaskRow } from "./task-expiry-notice.js";

export const ORPHAN_TASK_ENV = "COMMHUB_ORPHAN_TASK_MINUTES";
export const ORPHAN_DEFAULT_MINUTES = 60;
export const ORPHAN_LOOKBACK_ENV = "COMMHUB_ORPHAN_TASK_LOOKBACK_HOURS";
export const ORPHAN_DEFAULT_LOOKBACK_HOURS = 72;
export const ORPHAN_EVENT_TYPE = "task.orphan_suspected";
export const ORPHAN_NOTICE_KIND = "task_orphan_suspected";
export const ORPHAN_ACTIVE_STATUSES = ["acked", "running"] as const;
const ORPHAN_TERMINAL_STATUSES = new Set(["cancelled", "replied", "failed", "expired"]);
const BATCH_LIMIT = 200;

function isOrphanActiveStatus(status: string | null | undefined): boolean {
  return status === "acked" || status === "running";
}

function orphanNoticeDigest(taskId: string, kind: string = ORPHAN_NOTICE_KIND): string {
  return createHash("sha256").update(`${kind}:${taskId}`).digest("hex").slice(0, 24);
}

/** #5396: Deterministic agent inbox.id per (task_id, kind) for ON CONFLICT(id) DO NOTHING idempotency. */
export function orphanAgentNoticeId(taskId: string, kind: string = ORPHAN_NOTICE_KIND): string {
  return `orph_${orphanNoticeDigest(taskId, kind)}`;
}

/** #5396: Deterministic user_inbox.message_id per (task_id, kind) for ON CONFLICT(message_id) DO NOTHING idempotency. */
export function orphanUserNoticeId(taskId: string, kind: string = ORPHAN_NOTICE_KIND): string {
  return `dm_orphan_${orphanNoticeDigest(taskId, kind)}`;
}

export type OrphanSuppressionReason =
  | "task_not_active_before_deliver"
  | "duplicate_notice_id"
  | "task_cancelled_cleanup"
  | "inbox_read_terminal_task";

const orphanMetrics = {
  orphan_reminder_suppressed: 0,
  by_reason: {
    task_not_active_before_deliver: 0,
    duplicate_notice_id: 0,
    task_cancelled_cleanup: 0,
    inbox_read_terminal_task: 0,
  } as Record<OrphanSuppressionReason, number>,
};

export function recordOrphanReminderSuppressed(
  reason: OrphanSuppressionReason,
  count = 1,
  context?: { taskId?: string; alias?: string; status?: string | null },
): void {
  if (count <= 0) return;
  orphanMetrics.orphan_reminder_suppressed += count;
  orphanMetrics.by_reason[reason] = (orphanMetrics.by_reason[reason] ?? 0) + count;
  const ctx = [
    context?.taskId ? `task=${context.taskId.slice(0, 8)}` : "",
    context?.alias ? `alias=${context.alias}` : "",
    context?.status ? `status=${context.status}` : "",
  ].filter(Boolean).join(" ");
  console.log(
    `[patrol] orphan_reminder_suppressed reason=${reason} count=${count} total=${orphanMetrics.orphan_reminder_suppressed}${ctx ? ` ${ctx}` : ""}`,
  );
}

export function getOrphanReminderMetrics(): {
  orphan_reminder_suppressed: number;
  by_reason: Record<OrphanSuppressionReason, number>;
} {
  return {
    orphan_reminder_suppressed: orphanMetrics.orphan_reminder_suppressed,
    by_reason: { ...orphanMetrics.by_reason },
  };
}

export function resetOrphanReminderMetricsForTest(): void {
  orphanMetrics.orphan_reminder_suppressed = 0;
  for (const k of Object.keys(orphanMetrics.by_reason) as OrphanSuppressionReason[]) {
    orphanMetrics.by_reason[k] = 0;
  }
}

function extractOrphanTaskId(inReplyTo: string | null | undefined, metaJson: string | null | undefined): string | null {
  if (typeof metaJson === "string" && metaJson.includes(ORPHAN_NOTICE_KIND)) {
    try {
      const m = JSON.parse(metaJson);
      const id = m?.[ORPHAN_NOTICE_KIND]?.task_id;
      if (typeof id === "string" && id.trim()) return id.trim();
    } catch {}
  }
  return typeof inReplyTo === "string" && inReplyTo.trim() ? inReplyTo.trim() : null;
}

/**
 * #5396: When a task is cancelled, immediately ACK any unconsumed orphan reminder rows
 * in `inbox` (`orph_...`) and `user_inbox` (`dm_orphan_...`) for that task so stale
 * "acked N min" snapshots cannot be redelivered or linger in `inbox_pending`.
 */
export function ackOrphanRemindersForTask(taskId: string, networkId?: string | null): number {
  const agentId = orphanAgentNoticeId(taskId);
  const inboxParams: unknown[] = [agentId, taskId];
  let inboxSql = `UPDATE inbox
     SET acked = 1
   WHERE acked = 0
     AND type = 'reply'
     AND from_session = 'hub'
     AND (id = ?1 OR (in_reply_to = ?2 AND id LIKE 'orph!_%' ESCAPE '!'))`;
  if (networkId) {
    inboxSql += " AND network_id = ?3";
    inboxParams.push(networkId);
  }
  const inboxChanges = db.run(inboxSql, inboxParams).changes;

  const userMsgId = orphanUserNoticeId(taskId);
  const userParams: unknown[] = [userMsgId, ORPHAN_NOTICE_KIND];
  let userSql = `UPDATE user_inbox
     SET acked = 1, acked_at = datetime('now')
   WHERE acked = 0
     AND kind = ?2
     AND message_id = ?1`;
  if (networkId) {
    userSql += " AND network_id = ?3";
    userParams.push(networkId);
  }
  let userChanges = db.run(userSql, userParams).changes;

  // Also sweep any pre-existing legacy random `dm_orphan_<uuid>` rows for this task.
  const legacyParams: unknown[] = [ORPHAN_NOTICE_KIND];
  let legacySql = "SELECT message_id, meta_json FROM user_inbox WHERE acked = 0 AND kind = ?1";
  if (networkId) {
    legacySql += " AND network_id = ?2";
    legacyParams.push(networkId);
  }
  const legacyIds: string[] = [];
  for (const row of db.all<{ message_id: string; meta_json: string | null }>(legacySql, ...legacyParams)) {
    if (extractOrphanTaskId(null, row.meta_json) === taskId) legacyIds.push(row.message_id);
  }
  if (legacyIds.length > 0) {
    const ph = legacyIds.map((_, i) => `?${i + 1}`).join(", ");
    userChanges += db.run(
      `UPDATE user_inbox SET acked = 1, acked_at = datetime('now') WHERE acked = 0 AND message_id IN (${ph})`,
      legacyIds,
    ).changes;
  }

  const total = inboxChanges + userChanges;
  if (total > 0) {
    recordOrphanReminderSuppressed("task_cancelled_cleanup", total, { taskId, status: "cancelled" });
  }
  return total;
}

/**
 * #5396: Defense-in-depth on `get_inbox`: before counting or returning pending rows for `alias`,
 * auto-ACK any unconsumed `orph_` orphan reminder whose referenced task is already in a terminal
 * state (`cancelled` / `replied` / `failed` / `expired`).
 */
export function suppressStaleOrphanInboxRows(alias: string, scope: RestNetworkScope): number {
  const params: unknown[] = [alias];
  let sql = `SELECT id, in_reply_to, meta_json
    FROM inbox
   WHERE session_name = ?1
     AND acked = 0
     AND type = 'reply'
     AND from_session = 'hub'
     AND id LIKE 'orph!_%' ESCAPE '!'`;
  sql = addNetworkScope(sql, params, scope);
  const pending = db.all<{ id: string; in_reply_to: string | null; meta_json: string | null }>(sql, ...params);
  if (pending.length === 0) return 0;

  const candidates: Array<{ id: string; taskId: string }> = [];
  for (const row of pending) {
    const taskId = extractOrphanTaskId(row.in_reply_to, row.meta_json);
    if (taskId) candidates.push({ id: row.id, taskId });
  }
  if (candidates.length === 0) return 0;

  const taskIds = [...new Set(candidates.map((c) => c.taskId))];
  const taskPh = taskIds.map((_, i) => `?${i + 1}`).join(", ");
  const statusByTask = new Map<string, string>();
  for (const t of db.all<{ task_id: string; status: string }>(
    `SELECT task_id, status FROM tasks WHERE task_id IN (${taskPh})`,
    ...taskIds,
  )) {
    statusByTask.set(t.task_id, t.status);
  }

  const staleIds: string[] = [];
  let firstTaskId: string | undefined;
  let firstStatus: string | undefined;
  for (const c of candidates) {
    const st = statusByTask.get(c.taskId);
    if (st !== undefined && ORPHAN_TERMINAL_STATUSES.has(st)) {
      staleIds.push(c.id);
      if (!firstTaskId) {
        firstTaskId = c.taskId;
        firstStatus = st;
      }
    }
  }
  if (staleIds.length === 0) return 0;

  const stalePh = staleIds.map((_, i) => `?${i + 1}`).join(", ");
  const res = db.run(`UPDATE inbox SET acked = 1 WHERE acked = 0 AND id IN (${stalePh})`, staleIds);
  if (res.changes > 0) {
    recordOrphanReminderSuppressed("inbox_read_terminal_task", res.changes, {
      alias,
      taskId: firstTaskId,
      status: firstStatus,
    });
  }
  return res.changes;
}

/** 未设 / 非数字 → 默认 60;0 或负数 → 关闭(null)。 */
/** True for tasks that only carry a peer's reply (meta.peer_reply_wake); no answer is expected. */
export function isPeerReplyWake(metaJson: unknown): boolean {
  if (typeof metaJson !== "string" || !metaJson.includes("peer_reply_wake")) return false;
  try {
    const m = JSON.parse(metaJson);
    return !!m && typeof m === "object" && !!m.peer_reply_wake && typeof m.peer_reply_wake === "object";
  } catch { return false; }
}

export function orphanTaskMinutes(env: Record<string, string | undefined> = process.env): number | null {
  const raw = (env[ORPHAN_TASK_ENV] ?? "").trim();
  if (!raw) return ORPHAN_DEFAULT_MINUTES;
  const n = Number(raw);
  if (!Number.isFinite(n)) return ORPHAN_DEFAULT_MINUTES;
  return n > 0 ? n : null;
}

/** 只看开工时刻在最近 N 小时内的任务:未设 / 非数字 / 负数 → 默认 72;0 → 不设上限。
 *  首次部署时不把几周前的历史 acked / running 一次性全标出来、给派活方(包括 owner)刷一屏通知。 */
export function orphanLookbackHours(env: Record<string, string | undefined> = process.env): number | null {
  const raw = (env[ORPHAN_LOOKBACK_ENV] ?? "").trim();
  const n = raw ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 0) return ORPHAN_DEFAULT_LOOKBACK_HOURS;
  return n === 0 ? null : n;
}

type OrphanRow = ExpiredTaskRow & { status: string; started: string; node_status: string; node_seen: string };

export type OrphanFlagged = { task_id: string; notified: "agent" | "user" | null };

export { orphanNoticeText } from "./task-orphan-notice-text.js";
import { orphanNoticeText } from "./task-orphan-notice-text.js";

/** 一次巡检的孤儿阶段。返回本次新标记的任务(测试 / 日志用)。调用方负责吞异常。 */
export function flagOrphanTasks(
  opts: { minutes?: number | null; lookbackHours?: number | null; nowMs?: number; beforeDeliver?: (taskId: string) => void } = {},
): OrphanFlagged[] {
  const minutes = opts.minutes === undefined ? orphanTaskMinutes() : opts.minutes;
  if (!minutes || minutes <= 0) return [];
  const cutoff = `datetime('now', '-${Math.max(1, Math.round(minutes * 60))} seconds')`;
  const started = "COALESCE(t.started_at, t.delivered_at, t.created_at)";
  const lookback = opts.lookbackHours === undefined ? orphanLookbackHours() : opts.lookbackHours;
  const lookbackSql = lookback && lookback > 0
    ? `AND ${started} >= datetime('now', '-${Math.max(1, Math.round(lookback * 3600))} seconds')`
    : "";
  const rows = db.all<OrphanRow>(
    `SELECT t.task_id, t.network_id, t.from_name, t.from_node_id, t.to_name, t.content, t.created_at, t.expires_at,
            t.parent_task_id, t.meta_json, t.status, ${started} AS started,
            s.status AS node_status, COALESCE(s.last_seen_at, s.updated_at) AS node_seen
       FROM tasks t
       JOIN sessions s ON s.alias = t.to_name AND s.network_id = COALESCE(t.network_id, 'default')
      WHERE t.status IN ('acked', 'running')
        AND ${started} < ${cutoff}
        ${lookbackSql}
        AND s.status IN ('idle', 'offline')
        AND COALESCE(s.last_seen_at, s.updated_at) > ${started}
        AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = t.task_id AND e.event_key = '${ORPHAN_EVENT_TYPE}')
      ORDER BY t.created_at ASC LIMIT ${BATCH_LIMIT}`,
  );
  const nowMs = opts.nowMs ?? Date.now();
  const flagged: OrphanFlagged[] = [];
  for (const r of rows) {
    // #5396: Re-check live task status before recording event or delivering reminder.
    const liveBeforeEvent = db.get<{ status: string }>("SELECT status FROM tasks WHERE task_id = ?1", r.task_id);
    if (!liveBeforeEvent || !isOrphanActiveStatus(liveBeforeEvent.status)) {
      recordOrphanReminderSuppressed("task_not_active_before_deliver", 1, {
        taskId: r.task_id,
        status: liveBeforeEvent?.status ?? "missing",
      });
      continue;
    }
    const route = classifyExpirySender(r);
    const who = route.kind === "none" ? `none (${route.reason})` : `${route.kind} ${route.kind === "agent" ? route.alias : route.username}`;
    const detail = `${r.to_name} is ${r.node_status} (last status ${r.node_seen}) since ${r.status} at ${r.started}; notify: ${who}`;
    const res = db.run(
      `INSERT INTO task_events (task_id, from_status, to_status, event_type, event_key, actor, detail, network_id)
       VALUES (?1, ?2, ?2, '${ORPHAN_EVENT_TYPE}', '${ORPHAN_EVENT_TYPE}', 'patrol', ?3, ?4)
       ON CONFLICT(task_id, event_key) DO NOTHING`,
      [r.task_id, r.status, detail, r.network_id ?? null],
    );
    if (res.changes < 1) continue; // 只做一次:别的巡检 / 别的 Hub worker 已经标过了
    let notified: OrphanFlagged["notified"] = null;
    // A peer reply delivered as a wake task (channel fallback when atomic peer replies are not
    // supported) is an answer, not a request: the reader owes nothing back. Mark it checked (above)
    // so it never re-enters the batch, but do not tell the sender it "went unanswered".
    if (route.kind !== "none" && !isPeerReplyWake(r.meta_json)) {
      try {
        opts.beforeDeliver?.(r.task_id);
        const liveBeforeDeliver = db.get<{ status: string }>("SELECT status FROM tasks WHERE task_id = ?1", r.task_id);
        if (!liveBeforeDeliver || !isOrphanActiveStatus(liveBeforeDeliver.status)) {
          recordOrphanReminderSuppressed("task_not_active_before_deliver", 1, {
            taskId: r.task_id,
            status: liveBeforeDeliver?.status ?? "missing",
          });
        } else {
          const startedMs = parseDbTimestampMs(r.started);
          const openMin = Number.isFinite(startedMs) ? Math.max(0, Math.round((nowMs - startedMs) / 60_000)) : null;
          const meta = { task_orphan_suspected: { task_id: r.task_id, target: r.to_name, status: r.status, node_status: r.node_status } };
          const id = deliver(route, r.network_id, r.to_name, r.task_id, orphanNoticeText(r, openMin, route.kind), meta, {
            kind: ORPHAN_NOTICE_KIND,
            status: "orphan_suspected",
            agentPrefix: "orph_",
            userPrefix: "dm_orphan_",
            agentMessageId: orphanAgentNoticeId(r.task_id),
            userMessageId: orphanUserNoticeId(r.task_id),
            requireTaskStatuses: ORPHAN_ACTIVE_STATUSES,
          });
          if (id) {
            notified = route.kind;
          } else {
            const after = db.get<{ status: string }>("SELECT status FROM tasks WHERE task_id = ?1", r.task_id);
            const reason: OrphanSuppressionReason = !after || !isOrphanActiveStatus(after.status)
              ? "task_not_active_before_deliver"
              : "duplicate_notice_id";
            recordOrphanReminderSuppressed(reason, 1, { taskId: r.task_id, status: after?.status ?? "missing" });
          }
        }
      } catch (e: any) {
        console.error(`[patrol] orphan notice failed task=${r.task_id}: ${e?.message || e}`);
      }
    }
    flagged.push({ task_id: r.task_id, notified });
  }
  return flagged;
}
