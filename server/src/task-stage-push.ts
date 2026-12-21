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

import type { QueueSnapshot } from "./task-queue-receipt.js";
import { pushEvent, pushNetworkObserverEvent } from "./push.js";

export type TaskStagePhase = "starting" | "thinking" | "tool" | "responding";

export const VALID_TASK_STAGE_PHASES: ReadonlySet<TaskStagePhase> = new Set([
  "starting",
  "thinking",
  "tool",
  "responding",
]);

export const TASK_STAGE_DETAIL_MAX_CHARS = 120;

export function isValidTaskStagePhase(value: unknown): value is TaskStagePhase {
  return typeof value === "string" && VALID_TASK_STAGE_PHASES.has(value as TaskStagePhase);
}

/**
 * Defense-in-depth server-side sanitization for remote progress summaries (#6007):
 * - Single-line plain text (strips newlines / control characters).
 * - Redacts tokens, credentials, URLs, and local absolute filesystem paths.
 * - Clamps to <= 120 Unicode characters (never splits surrogate pairs).
 */
export function sanitizeTaskStageDetail(
  raw: unknown,
  maxChars = TASK_STAGE_DETAIL_MAX_CHARS,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const collapsed = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\b(?:ntok|utok|ghp|gho|ghu|ghs|github_pat|xai|sk)[_-][A-Za-z0-9_-]{6,}\b/gi, "[REDACTED]")
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\b(token|secret|password|passwd|api[_-]?key|authorization)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[REDACTED_URL]")
    .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|root|srv|mnt|media|run|Volumes|private|var|tmp|etc|opt)\/)[^\s"'<>:,)]+/g, "[REDACTED_PATH]")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return undefined;
  const chars = Array.from(collapsed);
  if (chars.length <= maxChars) return collapsed;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

export interface TaskStageInput {
  queue?: QueueSnapshot;
  networkId?: string | null;
  taskId: string;
  from?: string | null;
  to: string;
  status: string;
  runtimeSubmittedAt?: string | null;
  consumedAt?: string | null;
  /** #6007 — Optional ephemeral remote progress stage (memory-only, never persisted to DB). */
  stage?: TaskStagePhase | string | null;
  /** #6007 — Optional sanitized single-line summary (<=120 chars). */
  detail?: string | null;
  /** #6007 — Optional monotonic step counter for this turn. */
  stepCount?: number | null;
  /** #6007 — Optional ISO 8601 UTC timestamp for this stage update. */
  stageUpdatedAt?: string | null;
}

export interface TaskStagePayload {
  queue?: QueueSnapshot;
  type: "task_stage";
  task_id: string;
  from: string;
  to: string;
  status: string;
  runtime_submitted_at: string | null;
  consumed_at: string | null;
  stage?: TaskStagePhase;
  detail?: string;
  step_count?: number;
  stage_updated_at?: string;
}

export interface TaskStagePushDeps {
  pushToSession?: (sessionName: string, event: Record<string, unknown>, networkId?: string | null) => void;
  pushToObserver?: (networkId: string | null | undefined, event: Record<string, unknown>) => void;
}

type TaskStageSyncListener = (input: TaskStageInput, payload: TaskStagePayload) => void;
const syncListeners = new Set<TaskStageSyncListener>();

/** Internal hook so in-memory ephemeral stage cache stays aligned with DB-backed stage pushes. */
export function onTaskStagePushed(listener: TaskStageSyncListener): () => void {
  syncListeners.add(listener);
  return () => { syncListeners.delete(listener); };
}

/** Build a strictly whitelisted metadata-only `task_stage` SSE payload. */
export function buildTaskStagePayload(input: TaskStageInput): TaskStagePayload | null {
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  const from = typeof input.from === "string" ? input.from.trim() : "";
  const to = typeof input.to === "string" ? input.to.trim() : "";
  const status = typeof input.status === "string" ? input.status.trim() : "";
  if (!taskId || !to || !status) return null;

  const payload: TaskStagePayload = {
    type: "task_stage",
    task_id: taskId,
    from,
    to,
    status,
    runtime_submitted_at: typeof input.runtimeSubmittedAt === "string" && input.runtimeSubmittedAt ? input.runtimeSubmittedAt : null,
    consumed_at: typeof input.consumedAt === "string" && input.consumedAt ? input.consumedAt : null,
  };

  if (input.queue && !payload.runtime_submitted_at && !payload.consumed_at) {
    const q = input.queue;
    payload.queue = {
      version: 1, phase: q.phase, queued_at: q.queued_at, reported_at: q.reported_at,
      deadline_at: q.deadline_at, ...(q.next_update_at ? { next_update_at: q.next_update_at } : {}),
      ...(q.waiting_ahead != null ? { waiting_ahead: q.waiting_ahead } : {}),
      ...(q.reason ? { reason: q.reason } : {}),
      ...(q.guarded && q.receipt_id ? { guarded: true, receipt_id: q.receipt_id } : {}),
      ...(q.auto_redeliver_pending ? { auto_redeliver_pending: true } : {}),
      ...(typeof q.auto_redeliver_count === "number" && q.auto_redeliver_count > 0 ? { auto_redeliver_count: q.auto_redeliver_count } : {}),
    };
  }
  if (isValidTaskStagePhase(input.stage)) {
    payload.stage = input.stage;
  }
  const detail = sanitizeTaskStageDetail(input.detail);
  if (detail) {
    payload.detail = detail;
  }
  if (
    typeof input.stepCount === "number" &&
    Number.isInteger(input.stepCount) &&
    input.stepCount >= 0 &&
    input.stepCount <= 1_000_000
  ) {
    payload.step_count = input.stepCount;
  }
  if (typeof input.stageUpdatedAt === "string") {
    const ts = input.stageUpdatedAt.trim();
    if (ts.length > 0 && ts.length <= 64) {
      payload.stage_updated_at = ts;
    }
  }
  return payload;
}

/**
 * Push a metadata-only `task_stage` event after DB commit (or in-memory progress update).
 * Swallows all sink errors so SSE issues never impact task state transitions.
 */
export function pushTaskStageEvent(
  input: TaskStageInput,
  deps: TaskStagePushDeps = {},
): boolean {
  const payload = buildTaskStagePayload(input);
  if (!payload) return false;
  for (const listener of syncListeners) {
    try { listener(input, payload); } catch {}
  }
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
