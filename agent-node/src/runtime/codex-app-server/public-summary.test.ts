import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createLocalStreamBus, emitLiveStreamEventToBus } from "../local-ipc-bus";
import { summarizeLiveStreamEventForRemoteStage } from "../../task-remote-stage";
import { createCodexAppServerLiveStreamTracker, type CodexAppServerLiveEvent } from "./live-stream";
import { codexAppServerThink, type CodexAppServerRuntimeSession } from "./runtime";

const source = "item/reasoning/summaryTextDelta";
const frame = { threadId: "th", turnId: "t", itemId: "r", summaryIndex: 0, delta: "example" };
function setup(enabled = true) {
  const events: CodexAppServerLiveEvent[] = [];
  const tracker = createCodexAppServerLiveStreamTracker({
    threadId: () => "th", onEvent: ev => events.push(ev),
    publicSummary: enabled ? { taskId: "a", ownsTurn: id => id === "t" } : undefined,
  });
  return { events, tracker };
}

test("no public channel by default", () => {
  const { tracker, events } = setup(false);
  tracker.bindTurn("t");
  tracker.handleNotification(source, frame);
  expect(events.some(e => e.kind === "public_summary")).toBe(false);
});

test("only explicit official deltas; no text fallback, generic thinking or completed items", () => {
  const { tracker, events } = setup();
  tracker.bindTurn("t");
  for (const method of ["item/reasoning/textDelta", "item/reasoning/delta", "reasoning/delta",
    "thinking", "item/reasoning/summaryTextDeltaExtra", "item/completed"]) {
    tracker.handleNotification(method, { ...frame, item: { type: "reasoning", text: "fixture", summary: ["fixture"] } });
  }
  for (const delta of [null, "", 42, undefined]) tracker.handleNotification(source, { ...frame, delta, text: "fixture" });
  expect(events).toEqual([]);
  tracker.handleNotification(source, frame);
  expect(events).toEqual([{ kind: "public_summary", taskId: "a", source, text: "example" }]);
  expect(summarizeLiveStreamEventForRemoteStage(events[0])).toBeNull();
});

test("requires bound task, thread and turn; reset and rebound revoke old scope", () => {
  const { tracker, events } = setup();
  tracker.handleNotification(source, frame);
  tracker.bindTurn("t");
  for (const other of [{ threadId: "other" }, { taskId: "b" }, { turnId: "other" },
    { threadId: undefined, thread: { id: "th" } }, { turnId: undefined, turn: { id: "t" } }]) {
    tracker.handleNotification(source, { ...frame, ...other });
  }
  tracker.bindTurn("other");
  tracker.handleNotification(source, frame);
  tracker.handleNotification(source, { ...frame, turnId: "other" });
  tracker.bindTurn("t");
  tracker.reset();
  tracker.handleNotification(source, frame);
  expect(events).toEqual([]);
});

test("IPC requires matching task and source; no inferred task, no remote stage", () => {
  const bus = createLocalStreamBus();
  const ev = { kind: "public_summary", taskId: "a", source, text: "example" } as const;
  emitLiveStreamEventToBus(bus, ev, "a");
  const frames: unknown[] = [];
  const off = bus.subscribe(f => frames.push(f));
  emitLiveStreamEventToBus(bus, ev);
  emitLiveStreamEventToBus(bus, ev, "b");
  emitLiveStreamEventToBus(bus, { ...ev, source: "thinking" } as any, "a");
  expect(frames).toEqual([]);
  expect(bus.replayAfter(0).events).toEqual([]);
  emitLiveStreamEventToBus(bus, ev, "a");
  expect(frames[0]).toMatchObject({ task_id: "a", kind: "public_summary", data: { source, text: "example" } });
  off();
});

for (const steered of [false, true]) {
  test("runtime filters pre-start, other tasks, late events and shared turns; steered=" + steered, async () => {
    const client = new EventEmitter();
    let threadId = "th";
    const bridge = Object.assign(new EventEmitter(), {
      getThreadId: () => threadId,
      submitTask: async () => {
        queueMicrotask(() => {
          client.emit(source, frame);
          bridge.emit("task_started", { taskId: "b", turnId: "t" });
          client.emit(source, frame);
          bridge.emit("task_started", { taskId: "a", turnId: "t", steered });
          client.emit(source, { ...frame, delta: "Bearer syntheticExample123456" });
          threadId = "other";
          client.emit(source, { ...frame, threadId });
          threadId = "th";
          bridge.emit("task_turn_rebound", { taskId: "a", fromTurnId: "t", toTurnId: "t2" });
          client.emit(source, frame);
          client.emit(source, { ...frame, turnId: "t2", delta: "second" });
          bridge.emit("task_started", { taskId: "b", turnId: "t2", steered: false });
          client.emit(source, { ...frame, turnId: "t2" });
          bridge.emit("task_reply", { taskId: "a", text: "ok" });
        });
        return { started: true, turnId: "t", steered };
      },
    });
    const session = { client, bridge, threadId: "th", isRunning: true } as unknown as CodexAppServerRuntimeSession;
    const bus = createLocalStreamBus();
    const frames: unknown[] = [];
    const off = bus.subscribe(f => frames.push(f));
    const outcome = await codexAppServerThink(session, {
      taskId: "a", text: "test", publicSummaryEnabled: true, reconciliationIntervalMs: 0,
      onLiveEvent: ev => emitLiveStreamEventToBus(bus, ev, "a"),
    });
    client.emit(source, frame);
    off();
    expect(outcome.failed).toBe(false);
    expect(client.listenerCount(source)).toBe(0);
    expect(frames).toHaveLength(steered ? 0 : 2);
    expect(JSON.stringify(frames)).not.toContain("syntheticExample");
    if (!steered) expect(frames[1]).toMatchObject({ task_id: "a", kind: "public_summary", data: { text: "second" } });
  });
}
