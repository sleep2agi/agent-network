// #6246 — Hub pending-queue expiry patrol policy:
//   1. Never expire tasks that a node has already claimed/submitted/started/progressed
//      (`runtime_submitted_at < expires_at`, `consumed_at < expires_at`, `started_at`,
//      `last_activity_at`, or fresh in-memory `task_stage`).
//   2. Pause / extend queued tasks' `expires_at` while the target node is online and actively
//      working (fresh heartbeat + busy session status or live in-flight stage), bounded by a
//      safety ceiling so permanently wedged nodes still eventually expire.
//   3. Preserve normal expiry when the target node is offline, stale-heartbeat, or idle and
//      failing to consume pending tasks.
//
// SQLite + PostgreSQL portable: timestamps use UTC `YYYY-MM-DD HH:MM:SS` text (RFC-039 §4.1)
// and numeric age math runs in JS via `parseDbTimestampMs` (no `julianday` / `datetime(col)`).

import { db, syncScheduledRunForTask } from "./db.js";
import { parseDbTimestampMs } from "./db-timestamp.js";
import type { ExpiredTaskRow } from "./task-expiry-notice.js";
import { hasActiveTaskStage, hasActiveTaskStageForTarget } from "./task-stage-memory.js";

export const BUSY_HEARTBEAT_FRESH_SECONDS_ENV = "COMMHUB_BUSY_HEARTBEAT_FRESH_SECONDS";
export const BUSY_HEARTBEAT_FRESH_DEFAULT_SECONDS = 600; // 10 min (>3x 3-min heartbeat interval)

export const BUSY_QUEUE_GRACE_MINUTES_ENV = "COMMHUB_BUSY_QUEUE_GRACE_MINUTES";
export const BUSY_QUEUE_GRACE_DEFAULT_MINUTES = 15;

export const BUSY_QUEUE_MAX_EXTEND_HOURS_ENV = "COMMHUB_BUSY_QUEUE_MAX_EXTEND_HOURS";
export const BUSY_QUEUE_MAX_EXTEND_DEFAULT_HOURS = 12;

const BUSY_SESSION_STATUSES = new Set(["working", "busy", "running"]);

function readPositiveNumberEnv(key: string, fallback: number, env: Record<string, string | undefined> = process.env): number {
  const raw = (env[key] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function busyHeartbeatFreshSeconds(env?: Record<string, string | undefined>): number {
  return Math.max(30, Math.round(readPositiveNumberEnv(BUSY_HEARTBEAT_FRESH_SECONDS_ENV, BUSY_HEARTBEAT_FRESH_DEFAULT_SECONDS, env)));
}

export function busyQueueGraceMinutes(env?: Record<string, string | undefined>): number {
  return Math.max(1, Math.round(readPositiveNumberEnv(BUSY_QUEUE_GRACE_MINUTES_ENV, BUSY_QUEUE_GRACE_DEFAULT_MINUTES, env)));
}

export function busyQueueMaxExtendHours(env?: Record<string, string | undefined>): number {
  return Math.max(1, readPositiveNumberEnv(BUSY_QUEUE_MAX_EXTEND_HOURS_ENV, BUSY_QUEUE_MAX_EXTEND_DEFAULT_HOURS, env));
}

export function formatUtcDbTimestamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

type PendingExpiryCandidate = ExpiredTaskRow & {
  status: string;
  runtime_submitted_at: string | null;
  started_at: string | null;
  last_activity_at: string | null;
};

/**
 * True when the task already has authoritative proof that a node claimed or started executing it.
 * Such tasks MUST NOT be marked expired as "never picked up" by the pending-queue patrol.
 */
export function hasTaskExecutionEvidence(
  task: Pick<
    PendingExpiryCandidate,
    "task_id" | "network_id" | "status" | "expires_at" | "consumed_at" | "runtime_submitted_at" | "started_at" | "last_activity_at"
  >,
  nowMs = Date.now(),
): boolean {
  if (task.status !== "created" && task.status !== "delivered") return true;
  if (task.started_at || task.last_activity_at) return true;
  const expiresMs = task.expires_at ? parseDbTimestampMs(task.expires_at) : NaN;
  if (task.consumed_at) {
    const consumedMs = parseDbTimestampMs(task.consumed_at);
    if (!Number.isFinite(expiresMs) || (Number.isFinite(consumedMs) && consumedMs < expiresMs)) {
      return true;
    }
  }
  if (task.runtime_submitted_at) {
    const submittedMs = parseDbTimestampMs(task.runtime_submitted_at);
    if (!Number.isFinite(expiresMs) || (Number.isFinite(submittedMs) && submittedMs < expiresMs)) {
      return true;
    }
  }
  if (hasActiveTaskStage(task.network_id, task.task_id, nowMs)) return true;
  return false;
}

export interface TargetSessionState {
  status: string | null;
  fresh: boolean;
  activelyWorking: boolean;
}

/**
 * Inspect whether the target node has an online, fresh-heartbeat session that is actively working
 * (either reporting `working`/`busy`/`running` or emitting fresh live `task_stage` progress).
 */
export function inspectTargetSessionState(
  targetAlias: string,
  networkId: string | null | undefined,
  toNodeId: string | null | undefined,
  nowMs = Date.now(),
  freshSeconds = busyHeartbeatFreshSeconds(),
): TargetSessionState {
  const net = networkId ?? "default";
  const row = toNodeId
    ? db.get<{ status: string | null; last_seen_at: string | null; updated_at: string | null }>(
        `SELECT status, last_seen_at, updated_at FROM sessions
          WHERE network_id = ?1 AND (node_id = ?2 OR alias = ?3)
          ORDER BY COALESCE(last_seen_at, updated_at) DESC LIMIT 1`,
        net,
        toNodeId,
        targetAlias,
      )
    : db.get<{ status: string | null; last_seen_at: string | null; updated_at: string | null }>(
        `SELECT status, last_seen_at, updated_at FROM sessions
          WHERE network_id = ?1 AND alias = ?2
          ORDER BY COALESCE(last_seen_at, updated_at) DESC LIMIT 1`,
        net,
        targetAlias,
      );
  if (!row) return { status: null, fresh: false, activelyWorking: false };
  const status = typeof row.status === "string" ? row.status.trim().toLowerCase() : null;
  const seenText = row.last_seen_at || row.updated_at;
  const seenMs = seenText ? parseDbTimestampMs(seenText) : NaN;
  const fresh = Number.isFinite(seenMs) && (nowMs - seenMs) <= freshSeconds * 1000;
  if (!fresh || !status || status === "offline") {
    return { status: status ?? "offline", fresh, activelyWorking: false };
  }
  const activelyWorking = BUSY_SESSION_STATUSES.has(status) || hasActiveTaskStageForTarget(net, targetAlias, nowMs);
  return { status, fresh, activelyWorking };
}

export interface PendingExpiryPatrolResult {
  expired: ExpiredTaskRow[];
  deferredCount: number;
}

/**
 * Run one atomic pending-queue expiry pass:
 * - Excludes any task already claimed/submitted/started/in-flight.
 * - Extends `expires_at` by `busyQueueGraceMinutes` while the target is actively working (up to `busyQueueMaxExtendHours`).
 * - Expires truly unconsumed overdue tasks when the target is idle/offline/stale or past the safety ceiling.
 */
export function patrolPendingTaskExpiry(nowMs = Date.now()): PendingExpiryPatrolResult {
  const graceMs = busyQueueGraceMinutes() * 60_000;
  const candidateCutoff = formatUtcDbTimestamp(nowMs + graceMs);
  const maxExtendMs = Math.round(busyQueueMaxExtendHours() * 3_600_000);
  const freshSeconds = busyHeartbeatFreshSeconds();

  return db.transaction(() => {
    // #6548 hotfix — probe the tiny partial index once instead of a per-row correlated
    // NOT EXISTS subquery so patrolPendingTaskExpiry keeps its exact pre-0.9.11 SQLite plan.
    const heldForIdleIds = new Set(
      db.all<{ task_id: string }>(
        "SELECT task_id FROM task_queue_receipts WHERE awaiting_idle_redeliver = 1 LIMIT 500",
      ).map((r) => r.task_id),
    );
    const candidates = db.all<PendingExpiryCandidate>(
      `SELECT task_id, network_id, from_name, from_node_id, to_name, to_node_id, content,
              status, created_at, expires_at, consumed_at, runtime_submitted_at, started_at, last_activity_at,
              parent_task_id, meta_json
         FROM tasks
        WHERE expires_at IS NOT NULL
          AND expires_at <= ?1
          AND status IN ('created', 'delivered')
          AND (consumed_at IS NULL OR consumed_at >= expires_at)
          AND (runtime_submitted_at IS NULL OR runtime_submitted_at >= expires_at)
          AND started_at IS NULL
          AND last_activity_at IS NULL`,
      candidateCutoff,
    );

    const expired: ExpiredTaskRow[] = [];
    let deferredCount = 0;
    const busyCache = new Map<string, boolean>();
    const isTargetBusy = (task: PendingExpiryCandidate): boolean => {
      const key = `${task.network_id ?? "default"}\0${task.to_name}\0${task.to_node_id ?? ""}`;
      const cached = busyCache.get(key);
      if (cached !== undefined) return cached;
      const busy = inspectTargetSessionState(
        task.to_name,
        task.network_id,
        task.to_node_id,
        nowMs,
        freshSeconds,
      ).activelyWorking;
      busyCache.set(key, busy);
      return busy;
    };

    for (const task of candidates) {
      if (heldForIdleIds.size > 0 && heldForIdleIds.has(task.task_id)) continue;
      // (a) Belt-and-suspenders: never expire a task with execution evidence (including live memory stage).
      if (hasTaskExecutionEvidence(task, nowMs)) continue;

      const expiresMs = task.expires_at ? parseDbTimestampMs(task.expires_at) : NaN;
      if (!Number.isFinite(expiresMs)) continue;

      const createdMs = task.created_at ? parseDbTimestampMs(task.created_at) : NaN;
      const maxDeadlineMs = Number.isFinite(createdMs) ? createdMs + maxExtendMs : nowMs + graceMs;

      // (b) While the target is online and actively working, pause/extend pending queue TTL
      //     (up to the safety ceiling) so queued tasks are not hard-killed behind a long turn.
      if (isTargetBusy(task) && nowMs < maxDeadlineMs) {
        const nextExpiresMs = Math.min(nowMs + graceMs, maxDeadlineMs);
        if (nextExpiresMs > expiresMs) {
          const nextExpiresText = formatUtcDbTimestamp(nextExpiresMs);
          const ext = db.run(
            `UPDATE tasks SET expires_at = ?2
              WHERE task_id = ?1
                AND status IN ('created', 'delivered')
                AND (consumed_at IS NULL OR consumed_at >= expires_at)
                AND (runtime_submitted_at IS NULL OR runtime_submitted_at >= expires_at)
                AND started_at IS NULL
                AND last_activity_at IS NULL`,
            [task.task_id, nextExpiresText],
          );
          if (ext.changes >= 1) deferredCount++;
        }
        continue;
      }

      // Only expire tasks that are strictly past their deadline.
      if (expiresMs >= nowMs) continue;

      const result = db.run(
        `UPDATE tasks SET status = 'expired', completed_at = datetime('now')
          WHERE task_id = ?1
            AND expires_at < datetime('now')
            AND status IN ('created', 'delivered')
            AND (consumed_at IS NULL OR consumed_at >= expires_at)
            AND (runtime_submitted_at IS NULL OR runtime_submitted_at >= expires_at)
            AND started_at IS NULL
            AND last_activity_at IS NULL`,
        [task.task_id],
      );
      if (result.changes < 1) continue;
      // #2022 — retire inbox rows in the same transaction.
      db.run(
        `UPDATE inbox SET acked = 1 WHERE COALESCE(task_id, id) = ?1 AND acked = 0`,
        [task.task_id],
      );
      syncScheduledRunForTask(task.task_id, task.network_id);
      expired.push(task);
    }

    return { expired, deferredCount };
  });
}
