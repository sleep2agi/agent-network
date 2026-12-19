// A pre-submission receipt must never update the runtime clock or act as an inbox ACK.
import { db } from "./db.js";
import { resolveNodeCaller } from "./create-node.js";
import { pushTaskStageEvent } from "./task-stage-push.js";

const phases = ["waiting", "delayed", "attention", "not_started"] as const;
type Phase = typeof phases[number];
type Input = {
  version: 1; ticket: string; inbox_id: string; phase: Phase;
  elapsed_ms: number; budget_ms: number; waiting_ahead?: number;
  reason?: "timeout" | "queue_full" | "sender_limit";
};
export type QueueSnapshot = {
  version: 1; phase: Phase; queued_at: string; reported_at: string; deadline_at: string;
  next_update_at?: string; waiting_ahead?: number; reason?: Input["reason"];
};
type Task = {
  task_id: string; network_id: string; to_node_id: string | null; from_name: string; to_name: string;
  status: string; runtime_submitted_at?: string; consumed_at?: string; turn_id?: string; thread_id?: string;
  expires_at?: string; result?: string; queue?: QueueSnapshot;
};
type Slot = {
  task_id: string; inbox_id: string; ticket: string | null; phase_no: number;
  budget_ms: number; snapshot: string | null;
};

const fields = new Set(["version", "ticket", "inbox_id", "phase", "elapsed_ms", "budget_ms", "waiting_ahead", "reason"]);
const uint = (x: number, max: number) => Number.isSafeInteger(x) && x >= 0 && x <= max;
function valid(x: Input): boolean {
  if (!x || x.version !== 1 || !phases.includes(x.phase) || Object.keys(x).some(k => !fields.has(k))) return false;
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
function eligible(t: Task): boolean {
  if (t.runtime_submitted_at || t.consumed_at || t.thread_id || t.turn_id) return false;
  if (active.has(t.status)) return !t.result;
  // The failure reply and the last receipt are separate requests. Only a matching
  // failure may be annotated after the reply wins the race. Text alone never creates evidence.
  return t.status === "failed" && !!t.result?.includes("codex-app-server 错误: 任务 " + t.task_id + " 在队列中等待 ")
    && t.result.endsWith("仍未开始");
}

const iso = (ms: number) => new Date(ms).toISOString();
function snapshot(x: Input, prior: Slot | null, now: number, deadline: number): QueueSnapshot {
  const start = prior?.snapshot ? Date.parse(JSON.parse(prior.snapshot).queued_at) : now - x.elapsed_ms;
  const end = Math.min(start + x.budget_ms, deadline);
  const next = x.phase === "waiting" ? start + 180_000 : x.phase === "delayed" ? start + 600_000 : end;
  return {
    version: 1, phase: x.phase, queued_at: iso(start), reported_at: iso(now), deadline_at: iso(end),
    ...(next > now && next < end ? { next_update_at: iso(next) } : {}),
    ...(x.phase === "not_started" ? { reason: x.reason ?? "timeout" } : { waiting_ahead: x.waiting_ahead }),
  };
}

function writeReceipt(t: Task, x: Input, now: number) {
  const expiry = t.expires_at ? Date.parse(t.expires_at.includes("T") ? t.expires_at : t.expires_at.replace(" ", "T") + "Z") : Infinity;
  if (!eligible(t) || (t.status === "failed" && x.phase !== "not_started")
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
  db.run(`INSERT INTO task_queue_receipts (task_id, inbox_id, phase_no, budget_ms) VALUES (?1, ?2, -1, 0)
          ON CONFLICT(task_id) DO UPDATE SET inbox_id = excluded.inbox_id, ticket = NULL, phase_no = -1,
            budget_ms = 0, snapshot = NULL`, [taskId, inboxId]);
}

export async function reportTaskQueue(req: Request, encodedId: string, tokenId?: string | null, networkId?: string | null) {
  const refuse = (status: number, error: string) => Response.json({ ok: false, error }, { status });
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
  if (!valid(x)) return refuse(400, "invalid_queue_receipt");
  const caller = resolveNodeCaller(tokenId);
  if (!caller.ok || caller.kind !== "node" || caller.networkId !== networkId) return refuse(403, "node_token_required");
  if (db.transactionalFeaturesRefusal) return refuse(503, "queue_receipts_unavailable");
  const result = db.transaction(() => {
    const t = db.get<Task>(
      `SELECT task_id, network_id, from_name, to_name, to_node_id, status, result, expires_at,
              runtime_submitted_at, consumed_at, thread_id, turn_id
       FROM tasks WHERE task_id = ?1 AND network_id = ?2` + (db.dialect === "postgres" ? " FOR UPDATE" : ""), id, networkId);
    if (!t) return refuse(404, "task_not_found");
    if (t.to_node_id ? caller.nodeId !== t.to_node_id : caller.alias !== t.to_name) return refuse(403, "task_not_owned");
    const queue = writeReceipt(t, x, Date.now());
    return typeof queue === "string" ? refuse(409, queue) : { t, queue };
  });
  if (result instanceof Response) return result;
  const { t, queue } = result;
  if (queue) pushTaskStageEvent({ networkId, taskId: id, from: t.from_name, to: t.to_name, status: t.status, queue });
  return Response.json({ ok: true, changed: !!queue });
}

/** Enrich only already-authorized rows. One indexed lookup per page, no work for completed history. */
export function attachTaskQueues(rows: unknown[]) {
  const candidates = (rows as Task[]).filter(t => t && eligible(t));
  if (!candidates.length) return;
  const byId = new Map(candidates.map(t => [t.task_id, t]));
  const ids = [...byId.keys()];
  const slots = db.all<Pick<Slot, "task_id" | "snapshot">>(
    "SELECT task_id, snapshot FROM task_queue_receipts WHERE snapshot IS NOT NULL AND task_id IN ("
      + ids.map((_, i) => "?" + (i + 1)).join(",") + ")", ...ids);
  for (const slot of slots) {
    const t = byId.get(slot.task_id);
    if (!t || !slot.snapshot) continue;
    const q: QueueSnapshot = JSON.parse(slot.snapshot);
    if (active.has(t.status) || q.phase === "not_started") t.queue = q;
  }
}
