import { db } from "./db.js";
import { currentSlot, eligibleQueueTask, mayChangeRecipient, plainRequest, queueTaskExpiry } from "./task-queue-receipt.js";

export type QueueSource = Parameters<typeof eligibleQueueTask>[0] & {
  content: string; priority: string; requires_response: string; parent_task_id: string | null;
};

export type QueueReplacement = {
  original: QueueSource; revision: string; target: string; transfer: boolean;
  body: { alias: string; network_id: string; task: string; priority: string; ttl_seconds: number;
    meta: { client_request_id: string; source?: string } };
};

/** A public receipt ID is a revision, never a credential. The caller must already
 * be authorized to read the original, and pass the normal send path below. */
export function prepareReplacement(t: QueueSource, input: unknown, transfer: boolean): QueueReplacement | null {
  if (db.transactionalFeaturesRefusal || !t.network_id || !t.to_node_id || !input || typeof input !== "object") return null;
  const x = input as Record<string, unknown>;
  if (Object.keys(x).some(k => k !== "receipt_id" && k !== "confirm" && !(transfer && k === "target_node_id"))
    || x.confirm !== true || typeof x.receipt_id !== "string" || !x.receipt_id) return null;
  const slot = currentSlot(t);
  if (!slot || slot.q.receipt_id !== x.receipt_id || slot.q.phase !== "not_started" ||
      ![3, 5].includes(slot.s.phase_no) || t.status !== "failed" || !eligibleQueueTask(t) || !plainRequest(t)) return null;
  const remaining = Math.floor((queueTaskExpiry(t) - Date.now()) / 1000);
  if (!Number.isFinite(remaining) || remaining < 1) return null;
  const target = transfer ? x.target_node_id : t.to_node_id;
  if (typeof target !== "string" || !target || target.length > 200 ||
    (transfer && (target === t.to_node_id || !mayChangeRecipient(t)))) return null;
  const recipient = db.get<{ alias: string }>("SELECT alias FROM sessions WHERE network_id=?1 AND node_id=?2", t.network_id, target);
  if (!recipient?.alias) return null;
  const meta = t.meta_json ? JSON.parse(t.meta_json) : null;
  const interactive = !t.from_node_id && meta?.auth_origin === "user" && meta.source === "dashboard-chat" &&
    typeof meta.client_request_id === "string" && /^dreq_[a-f0-9]{32}$/.test(meta.client_request_id);
  // Reusing the revision makes a retransmitted confirmation idempotent even after
  // the HTTP response is lost. It cannot address a different recipient.
  return { original: t, revision: x.receipt_id, target, transfer, body: {
    alias: recipient.alias, network_id: t.network_id, task: t.content, priority: t.priority,
    ttl_seconds: Math.min(86400, remaining),
    meta: { client_request_id: "dreq_" + x.receipt_id.replaceAll("-", ""),
      ...(interactive ? { source: "dashboard-chat" } : {}) },
  } };
}

/** Run inside the same transaction as creation of the replacement task and its inbox row. */
export function takeReplacement(plan: QueueReplacement): boolean {
  const prev = plan.original;
  const lock = db.dialect === "postgres" ? " FOR UPDATE" : "";
  const t = db.get<QueueSource>("SELECT * FROM tasks WHERE task_id=?1 AND network_id=?2" + lock, prev.task_id, prev.network_id);
  if (!t || t.status !== "failed" || !eligibleQueueTask(t) || !plainRequest(t) ||
      t.content !== prev.content || t.priority !== prev.priority || t.from_name !== prev.from_name ||
      t.from_node_id !== prev.from_node_id || t.to_node_id !== prev.to_node_id || t.meta_json !== prev.meta_json ||
      t.expires_at !== prev.expires_at || queueTaskExpiry(t) - Date.now() < 1000) return false;
  const slot = currentSlot(t);
  if (!slot || slot.s.phase_no !== 3 || slot.q.phase !== "not_started" || slot.q.receipt_id !== plan.revision) return false;
  const receiver = db.get<{ status: string }>(
    "SELECT status FROM sessions WHERE node_id = ?1 AND network_id = ?2 AND alias = ?3" + lock,
    plan.target, t.network_id, plan.body.alias);
  if (!receiver || (plan.transfer && (receiver.status !== "idle" || db.get(
    "SELECT 1 FROM tasks WHERE network_id=?1 AND to_node_id=?2 AND status IN ('created','delivered','acked','running') LIMIT 1",
    t.network_id, plan.target)))) return false;
  const snapshot = JSON.stringify({ ...slot.q, outcome: plan.transfer ? "transferred" : "requeued" });
  const marked = db.run(
    "UPDATE task_queue_receipts SET phase_no=5, snapshot=?1 WHERE task_id=?2 AND phase_no=3 AND ticket=?3 AND inbox_id=?4",
    [snapshot, t.task_id, slot.s.ticket, slot.s.inbox_id]);
  if (!marked.changes) return false;
  db.run("UPDATE inbox SET acked=1 WHERE id=?1 AND network_id=?2 AND COALESCE(task_id,id)=?3",
    [slot.s.inbox_id, t.network_id, t.task_id]);
  return true;
}
