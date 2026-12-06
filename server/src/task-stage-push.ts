// #5998 — Lightweight, metadata-only SSE stage pushes (`task_stage`) when a task
// advances through delivered → acked → running → runtime_submitted → consumed.
//
// Security & performance invariants:
//   1. Strict metadata whitelist: NEVER includes task content, reply result, or attachments.
//   2. Audience isolation: pushes only to the original sender's channel (`pushEvent(from, ...)`)
//      and authorized network observers (`pushNetworkObserverEvent`, which enforces restricted
//      member `eventFilter` and network isolation).
//   3. Non-blocking & fault-tolerant: invoked strictly AFTER DB write/commit; any push failure
//      is caught and swallowed per sink so SSE can never fail or slow down the write path.

import { pushEvent, pushNetworkObserverEvent } from "./push.js";

export interface TaskStageInput {
  networkId?: string | null;
  taskId: string;
  from?: string | null;
  to: string;
  status: string;
  runtimeSubmittedAt?: string | null;
  consumedAt?: string | null;
}

export interface TaskStagePayload {
  type: "task_stage";
  task_id: string;
  from: string;
  to: string;
  status: string;
  runtime_submitted_at: string | null;
  consumed_at: string | null;
}

export interface TaskStagePushDeps {
  pushToSession?: (sessionName: string, event: Record<string, unknown>, networkId?: string | null) => void;
  pushToObserver?: (networkId: string | null | undefined, event: Record<string, unknown>) => void;
}

/** Build a strictly whitelisted metadata-only `task_stage` SSE payload. */
export function buildTaskStagePayload(input: TaskStageInput): TaskStagePayload | null {
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  const from = typeof input.from === "string" ? input.from.trim() : "";
  const to = typeof input.to === "string" ? input.to.trim() : "";
  const status = typeof input.status === "string" ? input.status.trim() : "";
  if (!taskId || !to || !status) return null;
  return {
    type: "task_stage",
    task_id: taskId,
    from,
    to,
    status,
    runtime_submitted_at: typeof input.runtimeSubmittedAt === "string" && input.runtimeSubmittedAt ? input.runtimeSubmittedAt : null,
    consumed_at: typeof input.consumedAt === "string" && input.consumedAt ? input.consumedAt : null,
  };
}

/**
 * Push a metadata-only `task_stage` event after DB commit.
 * Swallows all sink errors so SSE issues never impact task state transitions.
 */
export function pushTaskStageEvent(
  input: TaskStageInput,
  deps: TaskStagePushDeps = {},
): boolean {
  const payload = buildTaskStagePayload(input);
  if (!payload) return false;
  const pushToSession = deps.pushToSession ?? pushEvent;
  const pushToObserver = deps.pushToObserver ?? pushNetworkObserverEvent;
  const frame = payload as unknown as Record<string, unknown>;

  if (payload.from) {
    try {
      pushToSession(payload.from, frame, input.networkId ?? null);
    } catch {}
  }
  if (input.networkId) {
    try {
      pushToObserver(input.networkId, frame);
    } catch {}
  }
  return true;
}
