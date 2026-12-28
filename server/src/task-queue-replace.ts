import { db, logTaskEvent } from "./db.js";
import {
  canTransferWaiting, currentSlot, eligibleQueueTask, mayChangeRecipient, pendingQueueDelivery,
  plainRequest, queueTaskExpiry, transferredBeforeStart, type QueueSnapshot,
} from "./task-queue-receipt.js";

type QueueTask = Parameters<typeof eligibleQueueTask>[0];
export type QueueSource = QueueTask & {
  content: string; priority: string; requires_response: string; parent_task_id: string | null;
};

export type QueueReplacement = {
  closed?: QueueSnapshot;
  original: QueueSource; revision: string; target: string; transfer: boolean;
  rootHumanDelegated?: boolean;
  body: { alias: string; network_id: string; task: string; priority: string; ttl_seconds: number;
    parent_task_id?: string;
    meta: { client_request_id: string; source?: string } };
};

const delegatedSafeMeta = new Set(["auth_origin", "sender_is_node_owner", "source", "client_request_id", "parent_source", "write_scopes"]);
const delegatedSafeSources = new Set(["dashboard-chat", "command-bar", "studio"]);
const sensitiveContentRe = /(?:\/api\/files\/|\[Agent Network local attachments\]|-----BEGIN (?:\w+ )?PRIVATE KEY-----|Bearer\s+\S+|(?:api[_-]?key|token|password|secret|密钥|密码)\s*[:=：]\s*\S+)/i;

function requestEligibleForReplacement(t: QueueTask, rootHumanDelegated: boolean): boolean {
  if (!rootHumanDelegated) return plainRequest(t);
  if (!t.content?.trim() || t.requires_response !== "reply" || /^\s*\//.test(t.content)) return false;
  if (!t.meta_json) return true;
  try {
    const m = JSON.parse(t.meta_json);
    return !!m && typeof m === "object" && !Array.isArray(m)
      && (!m.source || delegatedSafeSources.has(String(m.source)))
      && Object.keys(m).every(k => delegatedSafeMeta.has(k));
  } catch { return false; }
}

function recipientChangeableForReplacement(t: QueueTask, rootHumanDelegated: boolean): boolean {
  if (!rootHumanDelegated) return mayChangeRecipient(t);
  return !!t.content && !sensitiveContentRe.test(t.content);
}

function waitingTransferableForReplacement(t: QueueTask, q: QueueSnapshot, rootHumanDelegated: boolean): boolean {
  if (!rootHumanDelegated) return canTransferWaiting(t, q);
  return eligibleQueueTask(t) && !!t.to_node_id
    && q.guarded === true && !!q.receipt_id && q.phase === "attention" && !q.outcome
    && Date.parse(q.deadline_at) > Date.now() && queueTaskExpiry(t) - Date.now() >= 1000
    && requestEligibleForReplacement(t, true) && recipientChangeableForReplacement(t, true);
}

// Read-only hint for the human sender of a task tree. The write path still
// checks the exact delivery, recipient availability and caller at confirmation.
export function delegatedQueueActions(t: QueueTask, q: QueueSnapshot, phase: number): QueueSnapshot["actions"] {
  const remaining = queueTaskExpiry(t) - Date.now();
  if (db.transactionalFeaturesRefusal || !t.parent_task_id || !t.network_id || !t.to_node_id || t.started_at ||
      !eligibleQueueTask(t) || q.guarded !== true || !q.receipt_id || q.outcome ||
      !Number.isFinite(remaining) || remaining < 1000) return;
  if (t.status === "failed") {
    if (phase !== 3 || q.phase !== "not_started" || !requestEligibleForReplacement(t, true)) return;
    return recipientChangeableForReplacement(t, true) ? ["retry", "transfer"] : ["retry"];
  }
  if (phase === 2 && waitingTransferableForReplacement(t, q, true)) return ["transfer"];
}

/** A public receipt ID is a revision, never a credential. The caller must already
 * be authorized to read the original, and pass the normal send path below. */
export function prepareReplacement(
  t: QueueSource,
  input: unknown,
  transfer: boolean,
  opts?: { rootHumanDelegated?: boolean },
): QueueReplacement | null {
  const delegated = opts?.rootHumanDelegated === true;
  if (db.transactionalFeaturesRefusal || !t.network_id || !t.to_node_id || !input || typeof input !== "object") return null;
  const x = input as Record<string, unknown>;
  if (Object.keys(x).some(k => k !== "receipt_id" && k !== "confirm" && !(transfer && k === "target_node_id"))
    || x.confirm !== true || typeof x.receipt_id !== "string" || !x.receipt_id) return null;
  const slot = currentSlot(t);
  if (!slot || slot.q.receipt_id !== x.receipt_id || !eligibleQueueTask(t) || !requestEligibleForReplacement(t, delegated)) return null;
  if (t.status === "failed") {
    if (slot.q.phase !== "not_started" || ![3, 5].includes(slot.s.phase_no)) return null;
  } else if (!transfer || slot.s.phase_no !== 2 || !waitingTransferableForReplacement(t, slot.q, delegated)) return null;
  const remaining = Math.floor((queueTaskExpiry(t) - Date.now()) / 1000);
  if (!Number.isFinite(remaining) || remaining < 1) return null;
  const target = transfer ? x.target_node_id : t.to_node_id;
  if (typeof target !== "string" || !target || target.length > 200 ||
    (transfer && (target === t.to_node_id || !recipientChangeableForReplacement(t, delegated)))) return null;
  const recipient = db.get<{ alias: string }>("SELECT alias FROM sessions WHERE network_id=?1 AND node_id=?2", t.network_id, target);
  if (!recipient?.alias) return null;
  const meta = t.meta_json ? JSON.parse(t.meta_json) : null;
  const interactive = !t.from_node_id && meta?.auth_origin === "user" && meta.source === "dashboard-chat" &&
    typeof meta.client_request_id === "string" && /^dreq_[a-f0-9]{32}$/.test(meta.client_request_id);
  // Reusing the revision makes a retransmitted confirmation idempotent even after
  // the HTTP response is lost. It cannot address a different recipient.
  return { original: t, revision: x.receipt_id, target, transfer, ...(delegated ? { rootHumanDelegated: true } : {}), body: {
    alias: recipient.alias, network_id: t.network_id, task: t.content, priority: t.priority,
    ttl_seconds: Math.min(86400, remaining),
    ...(t.parent_task_id ? { parent_task_id: t.parent_task_id } : {}),
    meta: { client_request_id: "dreq_" + x.receipt_id.replaceAll("-", ""),
      ...(interactive ? { source: "dashboard-chat" } : {}) },
  } };
}

/** Run inside the same transaction as creation of the replacement task and its inbox row. */
export function takeReplacement(plan: QueueReplacement): boolean {
  const prev = plan.original;
  const delegated = plan.rootHumanDelegated === true;
  const lock = db.dialect === "postgres" ? " FOR UPDATE" : "";
  const t = db.get<QueueSource>("SELECT * FROM tasks WHERE task_id=?1 AND network_id=?2" + lock, prev.task_id, prev.network_id);
  if (!t || t.status !== prev.status || !eligibleQueueTask(t) || !requestEligibleForReplacement(t, delegated) ||
      t.content !== prev.content || t.priority !== prev.priority || t.from_name !== prev.from_name ||
      t.from_node_id !== prev.from_node_id || t.to_node_id !== prev.to_node_id || t.meta_json !== prev.meta_json ||
      t.expires_at !== prev.expires_at || queueTaskExpiry(t) - Date.now() < 1000) return false;
  const slot = currentSlot(t);
  if (!slot || slot.q.receipt_id !== plan.revision) return false;
  const waiting = t.status !== "failed";
  if (waiting) {
    if (!plan.transfer || slot.s.phase_no !== 2 || !waitingTransferableForReplacement(t, slot.q, delegated) || !pendingQueueDelivery(t, slot.s)) return false;
  } else if (slot.s.phase_no !== 3 || slot.q.phase !== "not_started") return false;
  const receiver = db.get<{ status: string }>(
    "SELECT status FROM sessions WHERE node_id = ?1 AND network_id = ?2 AND alias = ?3" + lock,
    plan.target, t.network_id, plan.body.alias);
  if (!receiver || (plan.transfer && (receiver.status !== "idle" || db.get(
    "SELECT 1 FROM tasks WHERE network_id=?1 AND to_node_id=?2 AND status IN ('created','delivered','acked','running') LIMIT 1",
    t.network_id, plan.target)))) return false;
  // Race the start grant under the same task lock. The original stays
  // pending if the recipient became busy or the successor insert rolls back.
  const closed: QueueSnapshot = {
    ...slot.q, phase: "not_started", outcome: plan.transfer ? "transferred" : "requeued",
    ...(waiting ? { reported_at: new Date().toISOString(), next_update_at: undefined, waiting_ahead: undefined } : {}),
  };
  const marked = db.run(
    "UPDATE task_queue_receipts SET phase_no=5, snapshot=?1 WHERE task_id=?2 AND phase_no=?5 AND ticket=?3 AND inbox_id=?4",
    [JSON.stringify(closed), t.task_id, slot.s.ticket, slot.s.inbox_id, slot.s.phase_no]);
  if (!marked.changes) return false;
  if (waiting) {
    db.run("UPDATE tasks SET status='failed', completed_at=datetime('now'), result=?1 WHERE task_id=?2",
      [transferredBeforeStart, t.task_id]);
    logTaskEvent(t.task_id, t.status, "failed", t.from_name, "queue_transferred_before_start");
  }
  plan.closed = closed;
  db.run("UPDATE inbox SET acked=1 WHERE id=?1 AND network_id=?2 AND COALESCE(task_id,id)=?3",
    [slot.s.inbox_id, t.network_id, t.task_id]);
  return true;
}
