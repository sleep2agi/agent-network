import type { Refusal } from "./queue-policy";
import { randomUUID } from "node:crypto";

export function formatQueueTimeoutLabel(ms: number): string {
  return ms >= 60_000 ? `${Math.ceil(ms / 60_000)} 分钟` : `${Math.ceil(ms / 1000)} 秒`;
}

/** Old Hubs match this exact suffix to join a late receipt to its failed reply. */
export function queueExpiredReply(taskId: string, waitMs: number): string {
  return "接收节点排队超时，本次未执行。请先查看任务状态，若未自动重排，可重试或转交空闲节点。\n"
    + `codex-app-server 错误: 任务 ${taskId} 在队列中等待 ${formatQueueTimeoutLabel(waitMs)}仍未开始`;
}

/** Positive FIFO evidence only. Never carries task text, other senders or model progress. */
export interface QueueReceipt {
  version: 1;
  ticket: string;
  phase: "waiting" | "delayed" | "attention" | "not_started";
  elapsed_ms: number;
  budget_ms: number;
  waiting_ahead?: number;
  reason?: Refusal;
}
export type QueueReceiptSink = (update: QueueReceipt) => void | Promise<void>;

export function watchCodexQueue(opts: {
  budgetMs: number;
  position: () => number | null;
  report: QueueReceiptSink;
}) {
  const ticket = randomUUID();
  const since = Date.now();
  const timers: ReturnType<typeof setTimeout>[] = [];
  let closed = false;
  let entered = false;
  function publish(phase: QueueReceipt["phase"], position?: number, reason?: Refusal) {
    if (closed) return;
    const update: QueueReceipt = {
      version: 1, ticket, phase, ...(reason ? { reason } : {}),
      elapsed_ms: Math.max(0, Date.now() - since), budget_ms: opts.budgetMs,
      ...(position === undefined ? {} : { waiting_ahead: position }),
    };
    // Even synchronous failures of an optional reporter must not affect admission.
    try { void Promise.resolve(opts.report(update)).catch(() => {}); } catch {}
  }
  function close() {
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.length = 0;
  }
  return {
    entered() {
      if (closed || entered) return;
      const position = opts.position();
      if (position === null) return;
      entered = true;
      publish("waiting", position);
      for (const [after, phase] of [[180_000, "delayed"], [600_000, "attention"]] as const) {
        const remaining = after - (Date.now() - since);
        if (after >= opts.budgetMs || remaining <= 0) continue;
        timers.push(setTimeout(() => {
          const ahead = opts.position();
          if (ahead !== null && Date.now() - since < opts.budgetMs) publish(phase, ahead);
        }, remaining));
      }
    },
    /** Called only after removal succeeds, never when the row has already left the FIFO. */
    removed() {
      if (entered) publish("not_started");
      close();
    },
    refused(reason: Refusal) {
      if (!entered) publish("not_started", undefined, reason);
      close();
    },
    close,
  };
}

/** A dedicated endpoint lets old Hubs reject the signal without marking the task submitted. */
export async function postQueueReceipt(opts: {
  url: string; token: string; taskId: string; inboxId: string; receipt: QueueReceipt; guarded?: boolean; fetchImpl?: typeof fetch;
}): Promise<number> {
  const response = await (opts.fetchImpl ?? fetch)(
    `${opts.url.replace(/\/+$/, "")}/api/tasks/${encodeURIComponent(opts.taskId)}/queue`,
    {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(2_000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.token}` },
      body: JSON.stringify({ ...opts.receipt, inbox_id: opts.inboxId, ...(opts.guarded ? { guarded: true } : {}) }),
    },
  );
  await response.body?.cancel();
  return response.status;
}
