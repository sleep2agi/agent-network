// #5332 —— ACP 回合取消（`session/cancel` 通知）。
//
// ACP 规范里取消是**通知**：client → agent 发 `session/cancel`，参数 { sessionId }，
// agent 以 stopReason=cancelled 结束本轮。传输层早就有 notify（client.ts:226），
// 缺的只是「把当前回合的 client/session 暴露给 control 处理器」。
//
// 这个模块只做登记与取消；不做重试、不猜结果 —— 发出去以后是否真的停由 agent 决定
// （老版本 agy 可能不认，真机验证后再决定能力位是否降级）。
export type ActiveAcpTurn = {
  client: { notify: (method: string, params?: unknown) => void; close?: (graceMs?: number) => Promise<void> };
  sessionId: string;
  runtime: string;
  taskId?: string;
  deliveryId?: string;
  slot?: number;
  /** Marked synchronously BEFORE notifying/aborting so retry & error handlers never re-dispatch a user-cancelled turn. */
  userCancelled?: boolean;
  /** Cooperative cancellation hook (marks runtime turn cancelled without abruptly killing stdin before cancel ack). */
  onUserCancel?: (mode?: "interrupt" | "stop") => void;
  /** Hard abort hook used only for explicit forced teardown (e.g. AbortSignal timeout). */
  abort?: (reason?: unknown) => void;
};

export type ActiveAcpTurnSelector = {
  taskId?: string;
  deliveryId?: string;
  slot?: number;
  sessionId?: string;
};

const activeTurns: ActiveAcpTurn[] = [];

function matchesSelector(turn: ActiveAcpTurn, selector: ActiveAcpTurnSelector): boolean {
  if (selector.deliveryId !== undefined && turn.deliveryId !== selector.deliveryId) return false;
  if (selector.taskId !== undefined && turn.taskId !== selector.taskId) return false;
  if (selector.slot !== undefined && turn.slot !== selector.slot) return false;
  if (selector.sessionId !== undefined && turn.sessionId !== selector.sessionId) return false;
  return true;
}

export function setActiveAcpTurn(turn: ActiveAcpTurn): void {
  const existingIdx = activeTurns.indexOf(turn);
  if (existingIdx >= 0) activeTurns.splice(existingIdx, 1);
  activeTurns.push(turn);
}

export function clearActiveAcpTurn(turn: ActiveAcpTurn): void {
  const idx = activeTurns.indexOf(turn);
  if (idx >= 0) activeTurns.splice(idx, 1);
}

export function getActiveAcpTurn(selector?: ActiveAcpTurnSelector): ActiveAcpTurn | null {
  if (!selector) return activeTurns.length > 0 ? activeTurns[activeTurns.length - 1] : null;
  for (let i = activeTurns.length - 1; i >= 0; i--) {
    if (matchesSelector(activeTurns[i], selector)) return activeTurns[i];
  }
  return null;
}

export function getActiveAcpTurns(): ActiveAcpTurn[] {
  return activeTurns.slice();
}

/** 测试用：清空（生产不需要，避免跨用例污染）。 */
export function __resetActiveAcpTurnForTest(): void {
  activeTurns.length = 0;
}

function cancelSingleTurn(
  turn: ActiveAcpTurn,
  mode: "interrupt" | "stop" = "interrupt",
): { ok: true; interrupted: true } | { ok: false; interrupted: false; reason: string } {
  // Mark user cancellation BEFORE sending the notification so even if the child
  // exits immediately without a formal stopReason frame, callers never retry!
  turn.userCancelled = true;
  try {
    turn.onUserCancel?.(mode);
  } catch {
    /* best-effort state mark */
  }
  try {
    turn.client.notify("session/cancel", { sessionId: turn.sessionId });
    return { ok: true, interrupted: true };
  } catch (error: any) {
    return { ok: false, interrupted: false, reason: String(error?.message ?? error) };
  }
}

export function cancelActiveAcpTurn(
  selector?: ActiveAcpTurnSelector,
  mode: "interrupt" | "stop" = "interrupt",
): { ok: true; interrupted: true } | { ok: false; interrupted: false; reason: string } {
  const turn = selector
    ? (getActiveAcpTurn(selector) ?? (selector.taskId ? null : (getActiveAcpTurn({ slot: 1 }) ?? getActiveAcpTurn())))
    : (getActiveAcpTurn({ slot: 1 }) ?? getActiveAcpTurn());
  if (!turn) return { ok: false, interrupted: false, reason: "no_active_turn" };
  return cancelSingleTurn(turn, mode);
}

export function cancelAllActiveAcpTurns(mode: "interrupt" | "stop" = "stop"): { ok: boolean; interruptedCount: number; errors: string[] } {
  if (activeTurns.length === 0) return { ok: false, interruptedCount: 0, errors: ["no_active_turn"] };
  let interruptedCount = 0;
  const errors: string[] = [];
  for (const turn of activeTurns.slice()) {
    const res = cancelSingleTurn(turn, mode);
    if (res.ok) interruptedCount++;
    else errors.push(res.reason);
  }
  return { ok: interruptedCount > 0, interruptedCount, errors };
}
