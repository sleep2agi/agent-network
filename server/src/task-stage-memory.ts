// #6007 — Pure in-memory ephemeral remote task progress state + SSE broadcaster.
//
// Performance & safety invariants:
//   1. ZERO DB writes: high-frequency progress steps (`starting`/`thinking`/`tool`/`responding`)
//      NEVER execute INSERT / UPDATE / DELETE / transactions against SQLite or PostgreSQL.
//   2. Read-only ownership cache: at most one read-only SELECT on cache miss to verify the
//      caller node owns the task and resolve SSE routing (`from`, `to`, `network_id`).
//      DB-committed stage pushes (`ack_inbox`, `report_status`, `mark_tasks_runtime_submitted`,
//      `mark_tasks_consumed`) refresh cached timestamps in memory automatically.
//   3. Strict node-token auth: only the owning node (`ntok_` resolved via `resolveNodeCaller`)
//      may report progress for its active task.
//   4. Bounded memory: LRU eviction at MAX_TRACKED_TASKS + 30-minute TTL so long-running Hubs
//      never leak memory.

import { db } from "./db.js";
import { resolveNodeCaller } from "./create-node.js";
import {
  isValidTaskStagePhase,
  onTaskStagePushed,
  pushTaskStageEvent,
  sanitizeTaskStageDetail,
  type TaskStagePhase,
  type TaskStagePushDeps,
} from "./task-stage-push.js";

const ACTIVE_TASK_STATUSES = new Set(["created", "delivered", "acked", "running"]);
const MAX_TRACKED_TASKS = 2_000;
const ENTRY_TTL_MS = 30 * 60_000;
export const MAX_STAGE_STEPS_PER_TASK = 24;
export const TASK_STAGE_RATE_BURST = 6;
export const TASK_STAGE_RATE_REFILL_MS = 500;

/** #6059 — Single in-memory step summary aligned with App `HubTaskStageStepSummary`. */
export interface TaskStageMemoryStep {
  stage: TaskStagePhase;
  detail?: string;
  started_at: string;
  duration_ms?: number;
}

export interface TaskStageOverlay {
  stage: TaskStagePhase;
  detail?: string;
  step_count: number;
  stage_updated_at: string;
  stage_steps: TaskStageMemoryStep[];
}

export interface TaskStageMemoryEntry {
  taskId: string;
  networkId: string;
  from: string;
  to: string;
  toNodeId: string | null;
  status: string;
  runtimeSubmittedAt: string | null;
  consumedAt: string | null;
  stage?: TaskStagePhase;
  detail?: string;
  stepCount: number;
  stageUpdatedAt?: string;
  stageSteps: TaskStageMemoryStep[];
  rateTokens: number;
  lastRateRefillAt: number;
  cachedAt: number;
}

export interface ReportTaskStageInput {
  tokenId: string | null | undefined;
  networkId: string | null | undefined;
  nodeToken: boolean;
  taskId: string;
  stage: unknown;
  detail?: unknown;
  stepCount?: unknown;
}

export type ReportTaskStageResult =
  | {
      ok: true;
      httpStatus: 200;
      ignored?: boolean;
      task_id: string;
      stage: TaskStagePhase;
      detail?: string;
      step_count: number;
      stage_updated_at: string;
    }
  | {
      ok: false;
      httpStatus: 400 | 403 | 404 | 409 | 429;
      error: string;
      task_id?: string;
    };

const cache = new Map<string, TaskStageMemoryEntry>();

function cacheKey(networkId: string, taskId: string): string {
  return `${networkId}\0${taskId}`;
}

function setEntry(entry: TaskStageMemoryEntry): void {
  const key = cacheKey(entry.networkId, entry.taskId);
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_TRACKED_TASKS) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    cache.delete(oldest);
  }
}

function getFreshEntry(networkId: string, taskId: string, nowMs: number): TaskStageMemoryEntry | null {
  const key = cacheKey(networkId, taskId);
  const existing = cache.get(key);
  if (!existing) return null;
  if (nowMs - existing.cachedAt > ENTRY_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return existing;
}

/** Evict a task's in-memory stage entry (e.g. when the task reaches a terminal state). */
export function evictTaskStageMemory(networkId: string | null | undefined, taskId: string): void {
  if (!networkId || !taskId) return;
  cache.delete(cacheKey(networkId, taskId));
}

/** Read-only test/diagnostic snapshot of an in-memory task stage entry. */
export function getTaskStageMemoryEntry(
  networkId: string,
  taskId: string,
  nowMs = Date.now(),
): TaskStageMemoryEntry | null {
  return getFreshEntry(networkId, taskId, nowMs);
}

/** #6246 — Read-only check: does this exact task have a fresh active in-memory progress stage? */
export function hasActiveTaskStage(
  networkId: string | null | undefined,
  taskId: string,
  nowMs = Date.now(),
): boolean {
  const net = typeof networkId === "string" && networkId.trim() ? networkId.trim() : "default";
  if (!taskId) return false;
  const entry = getFreshEntry(net, taskId, nowMs);
  return !!(entry && entry.stage && entry.stageUpdatedAt && ACTIVE_TASK_STATUSES.has(entry.status));
}

/** #6246 — Read-only check: does `targetAlias` currently have any fresh active in-memory stage? */
export function hasActiveTaskStageForTarget(
  networkId: string | null | undefined,
  targetAlias: string,
  nowMs = Date.now(),
): boolean {
  if (!targetAlias) return false;
  const net = typeof networkId === "string" && networkId.trim() ? networkId.trim() : "default";
  for (const [key, entry] of cache) {
    if (nowMs - entry.cachedAt > ENTRY_TTL_MS) {
      cache.delete(key);
      continue;
    }
    if (
      entry.networkId === net
      && entry.to === targetAlias
      && entry.stage
      && entry.stageUpdatedAt
      && ACTIVE_TASK_STATUSES.has(entry.status)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * #6059 — Pure in-memory read-only overlay for in-flight tasks on `GET /api/tasks`
 * and `GET /api/tasks/:id`.
 *
 * Strictly attaches `stage`, `detail` (when present), `step_count`, `stage_updated_at`,
 * and `stage_steps` ONLY when the task status is active (`created`/`delivered`/`acked`/`running`)
 * AND a fresh in-memory entry with at least one recorded step exists.
 * Returns `row` untouched (ZERO extra keys) when terminal or absent, preserving exact
 * response-shape contracts (`GOLDEN_RESPONSE_KEYS.task`) and legacy clients.
 */
export function overlayTaskStageFromMemory<
  T extends { task_id?: unknown; network_id?: unknown; status?: unknown },
>(
  networkId: string | null | undefined,
  row: T,
  deps: { now?: () => number } = {},
): T & Partial<TaskStageOverlay> {
  if (!row || typeof row !== "object") return row;
  const taskId = typeof row.task_id === "string" ? row.task_id.trim() : "";
  const netId = typeof networkId === "string" && networkId.trim()
    ? networkId.trim()
    : (typeof row.network_id === "string" && row.network_id.trim() ? row.network_id.trim() : "");
  if (!taskId || !netId) return row;

  const status = typeof row.status === "string" ? row.status : "";
  if (!ACTIVE_TASK_STATUSES.has(status)) {
    evictTaskStageMemory(netId, taskId);
    return row;
  }

  const nowMs = (deps.now ?? Date.now)();
  const entry = getFreshEntry(netId, taskId, nowMs);
  if (!entry || !entry.stage || !entry.stageUpdatedAt || entry.stageSteps.length === 0) {
    return row;
  }

  const stageSteps: TaskStageMemoryStep[] = entry.stageSteps.map((step) => ({
    stage: step.stage,
    ...(step.detail ? { detail: step.detail } : {}),
    started_at: step.started_at,
    ...(typeof step.duration_ms === "number" ? { duration_ms: step.duration_ms } : {}),
  }));

  return {
    ...row,
    stage: entry.stage,
    ...(entry.detail ? { detail: entry.detail } : {}),
    step_count: entry.stepCount,
    stage_updated_at: entry.stageUpdatedAt,
    stage_steps: stageSteps,
  };
}

/** Test-only helper to reset in-memory stage cache between suites. */
export function clearTaskStageMemoryForTest(): void {
  cache.clear();
}

// Keep cached routing/status/evidence timestamps aligned with DB-backed stage pushes
// (zero extra DB queries when ack_inbox / report_status / runtime_submitted / consumed fire).
onTaskStagePushed((input, payload) => {
  if (!input.networkId) return;
  const key = cacheKey(input.networkId, payload.task_id);
  const existing = cache.get(key);
  if (!existing) return;
  if (!ACTIVE_TASK_STATUSES.has(payload.status)) {
    cache.delete(key);
    return;
  }
  existing.status = payload.status;
  existing.runtimeSubmittedAt = payload.runtime_submitted_at;
  existing.consumedAt = payload.consumed_at;
  if (payload.from) existing.from = payload.from;
  if (payload.to) existing.to = payload.to;
});

/**
 * Process an ephemeral remote progress report from the owning node token and
 * broadcast an extended `task_stage` SSE frame.
 *
 * Strictly ZERO DB writes — at most one read-only SELECT on cache miss.
 */
export function reportTaskStageMemory(
  input: ReportTaskStageInput,
  deps: {
    now?: () => number;
    rateBurst?: number;
    rateRefillMs?: number;
    pushDeps?: TaskStagePushDeps;
    lookupTask?: (networkId: string, taskId: string) => {
      task_id: string;
      network_id: string | null;
      from_name: string | null;
      to_name: string;
      to_node_id: string | null;
      status: string;
      runtime_submitted_at: string | null;
      consumed_at: string | null;
    } | null | undefined;
    resolveCaller?: typeof resolveNodeCaller;
  } = {},
): ReportTaskStageResult {
  const nowMs = (deps.now ?? Date.now)();
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  if (!taskId || taskId.length > 200) {
    return { ok: false, httpStatus: 400, error: "invalid_task_id" };
  }
  if (!isValidTaskStagePhase(input.stage)) {
    return { ok: false, httpStatus: 400, error: "invalid_stage", task_id: taskId };
  }
  if (!input.nodeToken || !input.networkId || !input.tokenId) {
    return { ok: false, httpStatus: 403, error: "node_token_required", task_id: taskId };
  }

  const resolveCallerFn = deps.resolveCaller ?? resolveNodeCaller;
  const caller = resolveCallerFn(input.tokenId);
  if (!caller.ok || caller.kind !== "node" || caller.networkId !== input.networkId) {
    return { ok: false, httpStatus: 403, error: "node_token_required", task_id: taskId };
  }

  let entry = getFreshEntry(input.networkId, taskId, nowMs);
  if (!entry) {
    const lookup = deps.lookupTask ?? ((netId: string, id: string) => db.get<{
      task_id: string;
      network_id: string | null;
      from_name: string | null;
      to_name: string;
      to_node_id: string | null;
      status: string;
      runtime_submitted_at: string | null;
      consumed_at: string | null;
    }>(
      `SELECT task_id, network_id, from_name, to_name, to_node_id, status, runtime_submitted_at, consumed_at
       FROM tasks
       WHERE network_id = ?1 AND task_id = ?2
       LIMIT 1`,
      netId,
      id,
    ));
    const row = lookup(input.networkId, taskId);
    if (!row) {
      return { ok: false, httpStatus: 404, error: "task_not_found", task_id: taskId };
    }
    const rateBurst = Math.max(1, deps.rateBurst ?? TASK_STAGE_RATE_BURST);
    entry = {
      taskId: row.task_id,
      networkId: input.networkId,
      from: typeof row.from_name === "string" ? row.from_name : "",
      to: row.to_name,
      toNodeId: row.to_node_id ?? null,
      status: row.status,
      runtimeSubmittedAt: row.runtime_submitted_at ?? null,
      consumedAt: row.consumed_at ?? null,
      stepCount: 0,
      stageSteps: [],
      rateTokens: rateBurst,
      lastRateRefillAt: nowMs,
      cachedAt: nowMs,
    };
    if (ACTIVE_TASK_STATUSES.has(entry.status)) {
      setEntry(entry);
    }
  }

  const isOwned = entry.toNodeId
    ? entry.toNodeId === caller.nodeId
    : entry.to === caller.alias;
  if (!isOwned) {
    return { ok: false, httpStatus: 403, error: "task_not_owned", task_id: taskId };
  }
  if (!ACTIVE_TASK_STATUSES.has(entry.status)) {
    evictTaskStageMemory(input.networkId, taskId);
    return { ok: false, httpStatus: 409, error: "task_stage_terminal", task_id: taskId };
  }

  // Per-task in-memory token bucket rate guard (zero DB writes)
  const rateBurst = Math.max(1, deps.rateBurst ?? TASK_STAGE_RATE_BURST);
  const rateRefillMs = Math.max(1, deps.rateRefillMs ?? TASK_STAGE_RATE_REFILL_MS);
  const elapsedMs = Math.max(0, nowMs - entry.lastRateRefillAt);
  const refilled = Math.min(rateBurst, entry.rateTokens + elapsedMs / rateRefillMs);
  entry.lastRateRefillAt = nowMs;
  if (refilled < 1) {
    entry.rateTokens = refilled;
    return { ok: false, httpStatus: 429, error: "rate_limited", task_id: taskId };
  }
  entry.rateTokens = refilled - 1;

  const incomingStep =
    typeof input.stepCount === "number" &&
    Number.isInteger(input.stepCount) &&
    input.stepCount >= 1 &&
    input.stepCount <= 1_000_000
      ? input.stepCount
      : null;

  // Out-of-order / stale step guard: never let a delayed lower-or-equal step_count
  // overwrite a newer stage/detail or broadcast a regressed SSE frame with a newer timestamp.
  if (incomingStep !== null && entry.stepCount > 0 && incomingStep <= entry.stepCount) {
    return {
      ok: true,
      httpStatus: 200,
      ignored: true,
      task_id: entry.taskId,
      stage: entry.stage ?? input.stage,
      ...(entry.detail ? { detail: entry.detail } : {}),
      step_count: entry.stepCount,
      stage_updated_at: entry.stageUpdatedAt ?? new Date(nowMs).toISOString(),
    };
  }

  const detail = sanitizeTaskStageDetail(input.detail);
  const stageUpdatedAt = new Date(nowMs).toISOString();

  const prevStep = entry.stageSteps.length > 0
    ? entry.stageSteps[entry.stageSteps.length - 1]
    : undefined;
  const isConsecutiveDuplicate = Boolean(
    prevStep &&
    prevStep.stage === input.stage &&
    (prevStep.detail ?? undefined) === detail,
  );
  const nextStep = incomingStep !== null
    ? incomingStep
    : (isConsecutiveDuplicate ? Math.max(1, entry.stepCount) : entry.stepCount + 1);

  if (!isConsecutiveDuplicate) {
    if (prevStep) {
      const prevStartedMs = Date.parse(prevStep.started_at);
      if (Number.isFinite(prevStartedMs)) {
        prevStep.duration_ms = Math.max(0, Math.round(nowMs - prevStartedMs));
      }
    }
    entry.stageSteps.push({
      stage: input.stage,
      ...(detail ? { detail } : {}),
      started_at: stageUpdatedAt,
    });
    while (entry.stageSteps.length > MAX_STAGE_STEPS_PER_TASK) {
      entry.stageSteps.shift();
    }
  }

  entry.stage = input.stage;
  entry.detail = detail;
  entry.stepCount = nextStep;
  entry.stageUpdatedAt = stageUpdatedAt;
  entry.cachedAt = nowMs;
  setEntry(entry);

  pushTaskStageEvent(
    {
      networkId: entry.networkId,
      taskId: entry.taskId,
      from: entry.from,
      to: entry.to,
      status: entry.status,
      runtimeSubmittedAt: entry.runtimeSubmittedAt,
      consumedAt: entry.consumedAt,
      stage: input.stage,
      detail,
      stepCount: nextStep,
      stageUpdatedAt,
    },
    deps.pushDeps,
  );

  return {
    ok: true,
    httpStatus: 200,
    task_id: entry.taskId,
    stage: input.stage,
    ...(detail ? { detail } : {}),
    step_count: nextStep,
    stage_updated_at: stageUpdatedAt,
  };
}
