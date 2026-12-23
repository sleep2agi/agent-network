// #5379 Phase 1 — Priority-front queue bump for pending (unacked, unstarted) tasks.
//
// Only human tokens (`utok_`) may bump a task to the front of a target node's inbox
// (verified by the REST route before calling here). All state checks and rank writes
// happen inside one DB transaction so a concurrent ack_inbox / claim / reply cannot
// race a bump onto an already-started or terminal task.
import type { DbAdapter } from "./db-adapter.js";
import { isMetaRecalled } from "./task-recall.js";

const TERMINAL_TASK_STATUSES = new Set(["replied", "failed", "expired", "cancelled"]);

export type BumpTaskFrontResult =
  | {
    ok: true;
    httpStatus: 200;
    task_id: string;
    queue_position: "front";
    already: boolean;
  }
  | {
    ok: false;
    httpStatus: 404 | 409;
    error: "task_not_found" | "not_queued" | "already_started";
    message?: string;
    task_id: string;
  };

/**
 * Compute the next strictly monotonic `front_rank` for a target node's pending inbox.
 * Must be called inside the caller's transaction so concurrent sends/bumps serialize.
 */
export function nextFrontRankForTarget(
  db: DbAdapter,
  sessionName: string,
  networkId: string | null,
  nowMs: number = Date.now(),
): number {
  const params: unknown[] = [sessionName];
  let sql = "SELECT MAX(front_rank) AS max_rank FROM inbox WHERE session_name = ?1 AND acked = 0 AND front_rank IS NOT NULL";
  if (networkId) {
    sql += " AND network_id = ?2";
    params.push(networkId);
  } else {
    sql += " AND network_id IS NULL";
  }
  const row = db.get<{ max_rank: number | null }>(sql, ...params);
  const currentMax = row?.max_rank !== null && row?.max_rank !== undefined && Number.isFinite(Number(row.max_rank))
    ? Number(row.max_rank)
    : 0;
  return Math.max(nowMs, currentMax + 1);
}

type TaskFrontLockRow = {
  task_id: string;
  network_id: string | null;
  to_name: string;
  status: string;
  started_at: string | null;
  runtime_submitted_at: string | null;
  consumed_at: string | null;
  thread_id: string | null;
  turn_id: string | null;
  result: string | null;
  meta_json: string | null;
};

type InboxFrontRow = {
  id: string;
  session_name: string;
  network_id: string | null;
  acked: number;
  front_rank: number | null;
  front_request_id: string | null;
};

export function bumpTaskToFront(
  db: DbAdapter,
  opts: {
    taskId: string;
    networkId: string | null;
    clientRequestId?: string | null;
    nowMs?: number;
  },
): BumpTaskFrontResult {
  const clientRequestId = opts.clientRequestId?.trim() || null;

  return db.transaction((): BumpTaskFrontResult => {
    const taskParams: unknown[] = [opts.taskId];
    let taskSql = `SELECT task_id, network_id, to_name, status, started_at, runtime_submitted_at,
                          consumed_at, thread_id, turn_id, result, meta_json
                     FROM tasks WHERE task_id = ?1`;
    if (opts.networkId) {
      taskSql += " AND network_id = ?2";
      taskParams.push(opts.networkId);
    }
    if (db.dialect === "postgres") taskSql += " FOR UPDATE";
    const task = db.get<TaskFrontLockRow>(taskSql, ...taskParams);
    if (!task) {
      return { ok: false, httpStatus: 404, error: "task_not_found", task_id: opts.taskId };
    }

    if (TERMINAL_TASK_STATUSES.has(task.status) || isMetaRecalled(task.meta_json).recalled) {
      return {
        ok: false,
        httpStatus: 409,
        error: "not_queued",
        message: "这条已经结束了",
        task_id: task.task_id,
      };
    }

    const receipt = db.get<{ phase_no: number }>(
      "SELECT phase_no FROM task_queue_receipts WHERE task_id = ?1",
      task.task_id,
    );
    const startedInTask =
      task.status === "running"
      || task.status === "acked"
      || Boolean(task.started_at)
      || Boolean(task.runtime_submitted_at)
      || Boolean(task.consumed_at)
      || Boolean(task.thread_id)
      || Boolean(task.turn_id)
      || Boolean(task.result)
      || (receipt !== null && receipt.phase_no >= 4);
    if (startedInTask) {
      return {
        ok: false,
        httpStatus: 409,
        error: "already_started",
        message: "对方已经开始做这条了",
        task_id: task.task_id,
      };
    }

    const inboxParams: unknown[] = [task.task_id];
    let inboxSql = `SELECT id, session_name, network_id, acked, front_rank, front_request_id
                      FROM inbox
                     WHERE type = 'task' AND COALESCE(task_id, id) = ?1`;
    if (task.network_id) {
      inboxSql += " AND network_id = ?2";
      inboxParams.push(task.network_id);
    }
    inboxSql += " ORDER BY acked ASC, created_at DESC, id DESC LIMIT 1";
    const inboxRow = db.get<InboxFrontRow>(inboxSql, ...inboxParams);
    if (!inboxRow) {
      return {
        ok: false,
        httpStatus: 409,
        error: "not_queued",
        message: "这条已经结束了",
        task_id: task.task_id,
      };
    }
    if (Number(inboxRow.acked) !== 0) {
      return {
        ok: false,
        httpStatus: 409,
        error: "already_started",
        message: "对方已经开始做这条了",
        task_id: task.task_id,
      };
    }

    // Idempotent replay by explicit client_request_id — do not bump ahead of newer bumps.
    if (
      clientRequestId
      && inboxRow.front_rank !== null
      && inboxRow.front_rank !== undefined
      && inboxRow.front_request_id === clientRequestId
    ) {
      return {
        ok: true,
        httpStatus: 200,
        task_id: task.task_id,
        queue_position: "front",
        already: true,
      };
    }

    // Check current #1 front-most bumped row for this target's pending inbox.
    const topParams: unknown[] = [inboxRow.session_name];
    let topSql = `SELECT id, front_rank
                    FROM inbox
                   WHERE session_name = ?1 AND acked = 0 AND front_rank IS NOT NULL`;
    if (inboxRow.network_id) {
      topSql += " AND network_id = ?2";
      topParams.push(inboxRow.network_id);
    } else {
      topSql += " AND network_id IS NULL";
    }
    topSql += " ORDER BY front_rank DESC, created_at ASC, id ASC LIMIT 1";
    const topBumped = db.get<{ id: string; front_rank: number }>(topSql, ...topParams);

    // Already at the very front of this target's pending queue — idempotent no-op.
    if (topBumped && topBumped.id === inboxRow.id) {
      if (clientRequestId && !inboxRow.front_request_id) {
        db.run(
          "UPDATE inbox SET front_request_id = ?1 WHERE id = ?2 AND acked = 0 AND front_request_id IS NULL",
          [clientRequestId, inboxRow.id],
        );
      }
      return {
        ok: true,
        httpStatus: 200,
        task_id: task.task_id,
        queue_position: "front",
        already: true,
      };
    }

    const currentMax = topBumped && Number.isFinite(Number(topBumped.front_rank))
      ? Number(topBumped.front_rank)
      : 0;
    const newRank = Math.max(opts.nowMs ?? Date.now(), currentMax + 1);
    const updated = db.run(
      `UPDATE inbox
          SET front_rank = ?1,
              front_request_id = COALESCE(?2, front_request_id)
        WHERE id = ?3 AND acked = 0`,
      [newRank, clientRequestId, inboxRow.id],
    );
    if (!updated.changes) {
      return {
        ok: false,
        httpStatus: 409,
        error: "already_started",
        message: "对方已经开始做这条了",
        task_id: task.task_id,
      };
    }
    return {
      ok: true,
      httpStatus: 200,
      task_id: task.task_id,
      queue_position: "front",
      already: false,
    };
  });
}
