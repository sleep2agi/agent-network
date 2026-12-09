// #6025 — Defer recurring interval patrol schedules while the target node is
// actively `working` on a non-scheduled task (e.g. a long human/peer task),
// preventing periodic patrol cards from piling up under a waiting user bubble.
//
// Invariants:
//   - Applies ONLY to automatic ticks (`advanceSchedule === true`) of recurring
//     `interval` schedules with `overlap_policy === "skip"`.
//   - Manual `run-now`, one-shot (`once`), exact wall-clock (`daily` / `weekly`),
//     and `overlap_policy === "allow"` schedules are NEVER deferred or dropped.
//   - Requires BOTH a fresh `working`/`busy`/`running` session AND an open
//     non-scheduled task (`from_name <> 'scheduler'`) within the 24h horizon.
//   - Zero DDL; SQLite & PostgreSQL compatible (positional ?N binds, JS timestamps).

import { db } from "./db.js";
import { parseDbTimestampMs } from "./db-timestamp.js";
import { parseHubTimestamp } from "./hub-timestamp.js";

const SESSION_STALE_MS = 5 * 60_000;
const OPEN_TASK_HORIZON_MS = 24 * 3_600_000;
const BUSY_SESSION_STATUSES = new Set(["working", "busy", "running"]);
const DEFAULT_BUSY_DEFER_MIN_SEC = 120;
const DEFAULT_BUSY_DEFER_MAX_SEC = 300;
const MIN_ALLOWED_DEFER_SEC = 10;
const MAX_ALLOWED_DEFER_SEC = 3600;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const floored = Math.floor(n);
  if (floored < min || floored > max) return fallback;
  return floored;
}

/** Enabled by default; set COMMHUB_SCHEDULE_BUSY_DEFER=0 (or false) to disable. */
export function busyDeferEnabled(): boolean {
  const raw = String(process.env.COMMHUB_SCHEDULE_BUSY_DEFER ?? "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

export function busyDeferMinSeconds(): number {
  return envInt("COMMHUB_SCHEDULE_BUSY_DEFER_MIN_SEC", DEFAULT_BUSY_DEFER_MIN_SEC, MIN_ALLOWED_DEFER_SEC, MAX_ALLOWED_DEFER_SEC);
}

export function busyDeferMaxSeconds(): number {
  const min = busyDeferMinSeconds();
  return Math.max(min, envInt("COMMHUB_SCHEDULE_BUSY_DEFER_MAX_SEC", DEFAULT_BUSY_DEFER_MAX_SEC, MIN_ALLOWED_DEFER_SEC, MAX_ALLOWED_DEFER_SEC));
}

export function isBusyDeferEligible(
  row: { schedule_type: string; overlap_policy: string },
  advanceSchedule: boolean,
): boolean {
  if (!advanceSchedule) return false;
  if (!busyDeferEnabled()) return false;
  if (row.schedule_type !== "interval") return false;
  if (row.overlap_policy !== "skip") return false;
  return true;
}

/** Short-defer window clamped to [minSec, maxSec] around the schedule's base interval. */
export function computeBusyDeferSeconds(scheduleJson: string): number {
  const minSec = busyDeferMinSeconds();
  const maxSec = busyDeferMaxSeconds();
  let everySeconds = minSec;
  try {
    const parsed = JSON.parse(scheduleJson);
    const n = Number(parsed?.every_seconds);
    if (Number.isFinite(n) && n > 0) everySeconds = Math.floor(n);
  } catch {}
  return Math.min(maxSec, Math.max(minSec, everySeconds));
}

/** Strictly after both `advanceAfter` and `scheduledFor` so UNIQUE(schedule_id, scheduled_for) never collides. */
export function computeBusyDeferNextRunAt(scheduledFor: string, advanceAfter: Date, deferSeconds: number): string {
  const scheduledMs = parseHubTimestamp(scheduledFor) ?? 0;
  const baseMs = Math.max(advanceAfter.getTime(), scheduledMs);
  return new Date(baseMs + deferSeconds * 1000).toISOString();
}

type SessionRow = { status: string | null; updated_at: string | null; last_seen_at: string | null };
type BlockingTaskRow = { task_id: string; status: string; from_name: string | null };

export type TargetBusyBlocker = {
  taskId: string;
  taskStatus: string;
  fromName: string;
  sessionStatus: string;
};

/**
 * Returns the active non-scheduled task blocking `target` when its session is
 * freshly `working`/`busy`/`running`; otherwise `null`.
 */
export function findTargetBusyBlocker(
  nodeId: string,
  alias: string,
  networkId: string,
  nowMs = Date.now(),
): TargetBusyBlocker | null {
  const session = db.get<SessionRow>(
    "SELECT status, updated_at, last_seen_at FROM sessions WHERE node_id = ?1 AND network_id = ?2 ORDER BY updated_at DESC LIMIT 1",
    nodeId, networkId,
  ) ?? db.get<SessionRow>(
    "SELECT status, updated_at, last_seen_at FROM sessions WHERE alias = ?1 AND network_id = ?2 AND node_id IS NULL ORDER BY updated_at DESC LIMIT 1",
    alias, networkId,
  );
  if (!session) return null;
  const rawSeen = session.last_seen_at || session.updated_at;
  const seenMs = rawSeen ? parseDbTimestampMs(rawSeen) : 0;
  if (!Number.isFinite(seenMs) || nowMs - seenMs > SESSION_STALE_MS) return null;
  const sessionStatus = String(session.status || "").toLowerCase();
  if (!BUSY_SESSION_STATUSES.has(sessionStatus)) return null;

  const since = new Date(nowMs - OPEN_TASK_HORIZON_MS).toISOString().slice(0, 19).replace("T", " ");
  const orderSql = `ORDER BY
      CASE
        WHEN status = 'running' OR started_at IS NOT NULL OR consumed_at IS NOT NULL OR runtime_submitted_at IS NOT NULL THEN 0
        WHEN status = 'acked' THEN 1
        ELSE 2
      END ASC,
      created_at ASC,
      task_id ASC
    LIMIT 1`;
  const blocker = db.get<BlockingTaskRow>(
    `SELECT task_id, status, from_name
       FROM tasks
      WHERE network_id = ?1
        AND to_node_id = ?2
        AND from_name <> 'scheduler'
        AND status IN ('created', 'delivered', 'acked', 'running')
        AND created_at >= ?3
      ${orderSql}`,
    networkId, nodeId, since,
  ) ?? db.get<BlockingTaskRow>(
    `SELECT task_id, status, from_name
       FROM tasks
      WHERE network_id = ?1
        AND to_name = ?2
        AND to_node_id IS NULL
        AND from_name <> 'scheduler'
        AND status IN ('created', 'delivered', 'acked', 'running')
        AND created_at >= ?3
      ${orderSql}`,
    networkId, alias, since,
  );
  if (!blocker) return null;
  return {
    taskId: blocker.task_id,
    taskStatus: blocker.status,
    fromName: blocker.from_name || "unknown",
    sessionStatus,
  };
}
