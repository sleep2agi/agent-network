import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { codexAppServerThink, type CodexAppServerRuntimeSession } from "./runtime";
import { postQueueReceipt, type QueueReceipt } from "./queue-receipt";

class Queue extends EventEmitter {
  index: number | null = 2;
  async submitTask() { return { started: false, queuedAt: 12 }; }
  unsubmittedQueueIndex() { return this.index; }
  cancelQueuedTask() { const waiting = this.index !== null; this.index = null; return waiting; }
}
const taskId = "peer-17";
function run(bridge: Queue, receipts: QueueReceipt[], budget = 1_800_000) {
  return codexAppServerThink({ bridge } as unknown as CodexAppServerRuntimeSession, {
    taskId, text: "not-for-progress", queueTimeoutMs: budget, reconciliationIntervalMs: 0,
    onQueueReceipt: row => { receipts.push(row); },
  });
}
const tick = async (ms: number) => {
  await Promise.resolve();
  jest.advanceTimersByTime(ms);
  await Promise.resolve();
};

describe("Codex queue receipts", () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  test("reports exact position, three and ten minute milestones, and proven removal only once", async () => {
    const q = new Queue(), receipts: QueueReceipt[] = [];
    const result = run(q, receipts);
    await tick(0);
    q.index = 0;
    await tick(180_000);
    await tick(420_000);
    await tick(1_200_000);
    expect((await result).failed).toBe(true);
    expect(receipts.map(row => row.phase)).toEqual(["waiting", "delayed", "attention", "not_started"]);
    expect(receipts.map(row => row.waiting_ahead)).toEqual([2, 0, 0, undefined]);
    expect(new Set(receipts.map(row => row.ticket)).size).toBe(1);
    expect(JSON.stringify(receipts)).not.toContain("not-for-progress");
  });

  test("submission, including before the queue promise resolves, suppresses stale reminders", async () => {
    for (const startEarly of [true, false]) {
      const q = new Queue(), receipts: QueueReceipt[] = [];
      const result = run(q, receipts);
      if (!startEarly) await tick(0);
      q.emit("task_runtime_submitted", { taskId });
      await tick(600_000);
      q.emit("task_reply", { taskId, text: "done" });
      expect((await result).failed).toBe(false);
      expect(receipts.length).toBe(startEarly ? 0 : 1);
    }
  });

  test("a different turn and a FIFO shift do not prove this row timed out before start", async () => {
    const q = new Queue(), receipts: QueueReceipt[] = [];
    const result = run(q, receipts);
    await tick(0);
    q.emit("task_started", { taskId: "someone-else", turnId: "one" });
    await tick(180_000);
    q.index = null;
    await tick(1_620_000);
    q.emit("task_reply", { taskId, text: "done" });
    expect((await result).failed).toBe(false);
    expect(receipts.map(row => row.phase)).toEqual(["waiting", "delayed"]);
  });

  test("custom admission budget does not inherit reminders from longer defaults", async () => {
    const q = new Queue(), receipts: QueueReceipt[] = [];
    const result = run(q, receipts, 2_000);
    await tick(2_000);
    await result;
    expect(receipts.map(row => row.phase)).toEqual(["waiting", "not_started"]);
    expect(receipts[0].budget_ms).toBe(2_000);
  });

  test("an old Hub sees only the additive queue endpoint, never a submission or heartbeat", async () => {
    const q = new Queue(), receipts: QueueReceipt[] = [];
    const result = run(q, receipts);
    await tick(0);
    const calls: unknown[] = [];
    expect(await postQueueReceipt({
      url: "http://unit.invalid/", token: "synthetic", taskId: "a/b", inboxId: "pending-attempt", receipt: receipts[0],
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push([url, init.method, init.redirect, JSON.parse(String(init.body))]);
        return new Response("", { status: 404 });
      }) as unknown as typeof fetch,
    })).toBe(404);
    expect(calls).toEqual([["http://unit.invalid/api/tasks/a%2Fb/queue", "POST", "error", { ...receipts[0], inbox_id: "pending-attempt" }]]);
    q.emit("task_skipped", { taskId, reason: "cancelled" });
    await result;
    await tick(1_800_000);
    expect(receipts).toHaveLength(1);
  });
});
