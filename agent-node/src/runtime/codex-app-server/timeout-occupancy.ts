// #6948 — Prevent fake-idle status/in-flight reporting and enable explicit interrupt
// recovery when a codex-app-server turn hits response idle timeout without confirmed completion.
import { createHash } from "node:crypto";
import type { TimedOutActiveTurnSnapshot } from "../codex-app-server-bridge.js";

export interface CodexTimeoutOccupancyInput {
  rawStatus: string;
  rawTask?: string;
  rawInFlight: number;
  timedOutTurn: TimedOutActiveTurnSnapshot | null;
}

export interface CodexTimeoutOccupancyResult {
  status: string;
  task: string | undefined;
  inFlight: number;
  taskId: string | null;
  occupiedByTimedOutTurn: boolean;
}

export function formatTimedOutTurnStatusText(turn: TimedOutActiveTurnSnapshot): string {
  const shortId = turn.taskId.slice(0, 8);
  if (turn.resumedActivityAt !== null) {
    const kind = turn.lastActivityKind ?? "progress";
    return `原任务 ${shortId} 超时后恢复活跃（最近事件: ${kind}），等待结束或可点击停止打断`;
  }
  return `原任务 ${shortId} 超时待确认结束（仍在后台执行，可点击停止打断）`;
}

/**
 * While an owned codex-app-server turn is still claimed in `responseTimedOut`
 * state (unconfirmed completion), never report `idle` or `in_flight = 0` to Hub.
 * Offline and explicit error states are preserved.
 */
export function resolveCodexTimeoutOccupancy(
  input: CodexTimeoutOccupancyInput,
): CodexTimeoutOccupancyResult {
  const { rawStatus, rawTask, rawInFlight, timedOutTurn } = input;
  const safeInFlight = Math.max(0, Math.floor(rawInFlight));
  if (!timedOutTurn || rawStatus === "offline" || rawStatus === "error") {
    return {
      status: rawStatus,
      task: rawTask,
      inFlight: safeInFlight,
      taskId: null,
      occupiedByTimedOutTurn: false,
    };
  }
  const inFlight = Math.max(1, safeInFlight);
  const status = !rawStatus || rawStatus === "idle" ? "working" : rawStatus;
  const task = rawTask && rawTask.trim().length > 0
    ? rawTask
    : formatTimedOutTurnStatusText(timedOutTurn);
  return {
    status,
    task,
    inFlight,
    taskId: timedOutTurn.taskId,
    occupiedByTimedOutTurn: true,
  };
}

/**
 * When multi-session Slot 1 already exited its JS wrapper on response timeout
 * while the underlying codex-app-server turn is still live, keep Slot 1 visibly
 * occupied in `config_snapshot.multi_session.slots` with a hashed task_ref.
 */
export function augmentMultiSessionSnapshotForTimedOutTurn<
  T extends { enabled?: boolean; slots?: Array<{ slot: number; phase: string; task_ref: string }> },
>(snapshot: T, timedOutTurn: TimedOutActiveTurnSnapshot | null): T {
  if (!timedOutTurn || !snapshot.enabled) return snapshot;
  const slots = Array.isArray(snapshot.slots) ? snapshot.slots : [];
  if (slots.some((s) => s.slot === 1)) return snapshot;
  const taskRef = createHash("sha256").update(timedOutTurn.taskId).digest("hex").slice(0, 16);
  const nextSlots = [
    {
      slot: 1,
      phase: timedOutTurn.resumedActivityAt !== null ? "running" : "timeout_pending",
      task_ref: taskRef,
    },
    ...slots,
  ].sort((a, b) => a.slot - b.slot);
  return { ...snapshot, slots: nextSlots };
}

export function matchesTimedOutInterruptTarget(
  timedOutTurn: TimedOutActiveTurnSnapshot | null,
  selector?: { taskId?: string; slot?: number },
): timedOutTurn is TimedOutActiveTurnSnapshot {
  if (!timedOutTurn) return false;
  if (selector?.slot !== undefined && selector.slot !== 1) return false;
  if (selector?.taskId && selector.taskId !== timedOutTurn.taskId) return false;
  return true;
}
