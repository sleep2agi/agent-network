import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLocalStreamBus, emitLiveStreamEventToBus } from "../local-ipc-bus";
import {
  CODEX_APPSERVER_STREAM_METHODS,
  createCodexAppServerLiveStreamTracker,
  type CodexAppServerLiveEvent,
} from "./live-stream";
import { codexAppServerThink, type CodexAppServerRuntimeSession } from "./runtime";

describe("Codex App-Server live stream (#6004)", () => {
  test("maps reasoning deltas, agentMessage deltas, and tool lifecycle without duplicating completed text", () => {
    const events: CodexAppServerLiveEvent[] = [];
    let clock = 5_000;
    const tracker = createCodexAppServerLiveStreamTracker({
      threadId: () => "thr_1",
      onEvent: (ev) => events.push(ev),
      now: () => clock,
    });
    tracker.bindTurn("turn_1");

    // Foreign thread & foreign (human) turn are dropped
    tracker.handleNotification("item/agentMessage/delta", { threadId: "thr_other", turnId: "turn_1", delta: "NOPE" });
    tracker.handleNotification("item/agentMessage/delta", { threadId: "thr_1", turnId: "turn_human", delta: "HUMAN" });

    // Reasoning deltas (summaryTextDelta + textDelta)
    tracker.handleNotification("item/reasoning/summaryTextDelta", {
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "rs_1",
      delta: "Plan: ",
    });
    tracker.handleNotification("item/reasoning/textDelta", {
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "rs_1",
      delta: "inspect diff",
    });
    // Completed reasoning item for already-streamed itemId must NOT double-emit
    tracker.handleNotification("item/completed", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: { id: "rs_1", type: "reasoning", text: "Plan: inspect diff" },
    });

    // Non-streamed reasoning item falls back to item/completed
    tracker.handleNotification("item/completed", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: { id: "rs_2", type: "reasoning", summary: ["Verified constraints"] },
    });

    // Command execution tool start + end
    clock = 5_100;
    tracker.handleNotification("item/started", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: { id: "cmd_1", type: "commandExecution", command: "bun test" },
    });
    clock = 5_420;
    tracker.handleNotification("item/completed", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: { id: "cmd_1", type: "commandExecution", exitCode: 0, aggregatedOutput: "12 pass" },
    });

    // MCP tool call start + failed end
    clock = 5_500;
    tracker.handleNotification("item/started", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: { id: "mcp_1", type: "mcpToolCall", server: "commhub", tool: "get_task", arguments: { task_id: "t1" } },
    });
    clock = 5_600;
    tracker.handleNotification("item/completed", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: { id: "mcp_1", type: "mcpToolCall", server: "commhub", tool: "get_task", error: "timeout" },
    });

    // Agent message deltas + completed dedup
    tracker.handleNotification("item/agentMessage/delta", {
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "am_1",
      delta: "Done",
    });
    tracker.handleNotification("item/agentMessage/delta", {
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "am_1",
      delta: "!",
    });
    tracker.handleNotification("item/completed", {
      threadId: "thr_1",
      turnId: "turn_1",
      item: { id: "am_1", type: "agentMessage", phase: "final_answer", text: "Done!" },
    });

    expect(events).toEqual([
      { kind: "thinking", text: "Plan: " },
      { kind: "thinking", text: "inspect diff" },
      { kind: "thinking", text: "Verified constraints" },
      { kind: "tool_start", callId: "cmd_1", name: "command", summary: "bun test" },
      { kind: "tool_end", callId: "cmd_1", name: "command", status: "completed", durationMs: 320, summary: "12 pass" },
      { kind: "tool_start", callId: "mcp_1", name: "commhub/get_task", summary: '{"task_id":"t1"}' },
      { kind: "tool_end", callId: "mcp_1", name: "commhub/get_task", status: "failed", durationMs: 100, summary: "timeout" },
      { kind: "text_delta", text: "Done" },
      { kind: "text_delta", text: "!" },
    ]);
  });

  test("codexAppServerThink streams owned turn events to localStreamBus, redacts secrets, and cleans up client listeners", async () => {
    const client = new EventEmitter();
    const bridge = new EventEmitter() as any;
    bridge.getThreadId = () => "thr_live";
    bridge.cancelQueuedTask = () => false;
    bridge.reconcileActiveTurn = async () => ({ recovered: false, turnId: null });
    bridge.submitTask = async ({ taskId }: { taskId: string }) => {
      queueMicrotask(() => {
        bridge.emit("task_started", { taskId, turnId: "turn_live_1", steered: false });
        client.emit("item/reasoning/summaryTextDelta", {
          threadId: "thr_live",
          turnId: "turn_live_1",
          itemId: "r1",
          delta: "checking Bearer topSecretBearer123",
        });
        client.emit("item/started", {
          threadId: "thr_live",
          turnId: "turn_live_1",
          item: { id: "c1", type: "commandExecution", command: "curl http://bob:pw123@proxy:8080" },
        });
        client.emit("item/completed", {
          threadId: "thr_live",
          turnId: "turn_live_1",
          item: { id: "c1", type: "commandExecution", exitCode: 0, aggregatedOutput: "ok" },
        });
        client.emit("item/agentMessage/delta", {
          threadId: "thr_live",
          turnId: "turn_live_1",
          itemId: "m1",
          delta: "all good",
        });
        bridge.emit("task_reply", { taskId, text: "all good" });
      });
      return { started: true, turnId: "turn_live_1" };
    };

    const session = {
      client,
      bridge,
      proc: null,
      threadId: "thr_live",
      isRunning: true,
    } as unknown as CodexAppServerRuntimeSession;

    const bus = createLocalStreamBus();
    const received: Array<{ kind: string; task_id: string | null; data: Record<string, unknown> }> = [];
    const unsub = bus.subscribe((f) => received.push({ kind: f.kind, task_id: f.task_id, data: f.data }));

    const outcome = await codexAppServerThink(session, {
      taskId: "task-cx-1",
      text: "check status",
      reconciliationIntervalMs: 0,
      onLiveEvent: (ev) => emitLiveStreamEventToBus(bus, ev, "task-cx-1"),
    });
    unsub();

    expect(outcome).toEqual({ replyText: "all good", failed: false, queued: false });
    expect(received.map((f) => f.kind)).toEqual(["thinking", "tool_start", "tool_end", "text_delta"]);
    expect(received.every((f) => f.task_id === "task-cx-1")).toBe(true);
    expect(String(received[0]!.data.text)).not.toContain("topSecretBearer123");
    expect(String(received[0]!.data.text)).toContain("[REDACTED]");
    expect(String(received[1]!.data.summary)).not.toContain("pw123");
    expect(String(received[1]!.data.summary)).toContain("http://[REDACTED]@proxy:8080");
    expect(received[3]!.data.text).toBe("all good");

    // All client notification listeners must be removed after turn finishes
    for (const method of CODEX_APPSERVER_STREAM_METHODS) {
      expect(client.listenerCount(method)).toBe(0);
    }
  });

  test("zero-subscriber fast path updates phase snapshot without buffering or advancing seq", async () => {
    const client = new EventEmitter();
    const bridge = new EventEmitter() as any;
    bridge.getThreadId = () => "thr_z";
    bridge.cancelQueuedTask = () => false;
    bridge.reconcileActiveTurn = async () => ({ recovered: false, turnId: null });
    const bus = createLocalStreamBus();

    bridge.submitTask = async ({ taskId }: { taskId: string }) => {
      queueMicrotask(() => {
        bridge.emit("task_started", { taskId, turnId: "turn_z1", steered: false });
        client.emit("item/reasoning/textDelta", { threadId: "thr_z", turnId: "turn_z1", delta: "hidden" });
        expect(bus.snapshot().phase).toBe("thinking");
        client.emit("item/started", { threadId: "thr_z", turnId: "turn_z1", item: { id: "c1", type: "commandExecution", command: "ls" } });
        expect(bus.snapshot().phase).toBe("running_tool");
        client.emit("item/agentMessage/delta", { threadId: "thr_z", turnId: "turn_z1", delta: "hi" });
        expect(bus.snapshot().phase).toBe("streaming");
        bridge.emit("task_reply", { taskId, text: "hi" });
      });
      return { started: true, turnId: "turn_z1" };
    };

    const session = { client, bridge, proc: null, threadId: "thr_z", isRunning: true } as unknown as CodexAppServerRuntimeSession;
    await codexAppServerThink(session, {
      taskId: "task-z",
      text: "hello",
      reconciliationIntervalMs: 0,
      onLiveEvent: (ev) => emitLiveStreamEventToBus(bus, ev, "task-z"),
    });

    expect(bus.snapshot().last_seq).toBe(0);
    expect(bus.replayAfter(0).events).toEqual([]);
  });

  test("cli.ts wires codexAppServerThink onLiveEvent into localStreamBus", () => {
    const cli = readFileSync(join(import.meta.dir, "..", "..", "cli.ts"), "utf8");
    const fnStart = cli.indexOf("async function processWithCodexAppServer(");
    const fnEnd = cli.indexOf("async function processWithGrok(", fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = cli.slice(fnStart, fnEnd);
    expect(body).toContain("onLiveEvent: (ev) =>");
    expect(body).toContain("emitLiveStreamEventToBus(localStreamBus, ev, taskId)");
    expect(body).toContain("summarizeLiveStreamEventForRemoteStage(ev)");
  });

  test("bindTurn clears per-turn dedup state on task_turn_rebound so reused item/call IDs emit cleanly (#6004)", async () => {
    const events: CodexAppServerLiveEvent[] = [];
    let clock = 1_000;
    const tracker = createCodexAppServerLiveStreamTracker({
      threadId: () => "thr_rebound",
      onEvent: (ev) => events.push(ev),
      now: () => clock,
    });

    // Turn 1 emits named + unnamed reasoning/text deltas and a tool call
    tracker.bindTurn("turn_1");
    tracker.handleNotification("item/reasoning/summaryTextDelta", {
      threadId: "thr_rebound",
      turnId: "turn_1",
      itemId: "rs_shared",
      delta: "old-think",
    });
    tracker.handleNotification("item/reasoning/textDelta", {
      threadId: "thr_rebound",
      turnId: "turn_1",
      delta: "old-unnamed-think",
    });
    tracker.handleNotification("item/agentMessage/delta", {
      threadId: "thr_rebound",
      turnId: "turn_1",
      itemId: "am_shared",
      delta: "old-text",
    });
    tracker.handleNotification("item/agentMessage/delta", {
      threadId: "thr_rebound",
      turnId: "turn_1",
      delta: "old-unnamed-text",
    });
    clock = 1_100;
    tracker.handleNotification("item/started", {
      threadId: "thr_rebound",
      turnId: "turn_1",
      item: { id: "cmd_shared", type: "commandExecution", command: "old cmd" },
    });
    clock = 1_200;
    tracker.handleNotification("item/completed", {
      threadId: "thr_rebound",
      turnId: "turn_1",
      item: { id: "cmd_shared", type: "commandExecution", exitCode: 0, aggregatedOutput: "old ok" },
    });

    events.length = 0;

    // Rebind to turn_2 (task_turn_rebound): all per-turn dedup state must reset
    tracker.bindTurn("turn_2");
    // Late turn_1 frames must be ignored
    tracker.handleNotification("item/agentMessage/delta", {
      threadId: "thr_rebound",
      turnId: "turn_1",
      itemId: "am_late",
      delta: "LATE_OLD_TURN",
    });

    // turn_2 reuses the exact same item/call IDs and emits completed-only reasoning/text
    tracker.handleNotification("item/completed", {
      threadId: "thr_rebound",
      turnId: "turn_2",
      item: { id: "rs_shared", type: "reasoning", text: "new-think" },
    });
    clock = 2_000;
    tracker.handleNotification("item/started", {
      threadId: "thr_rebound",
      turnId: "turn_2",
      item: { id: "cmd_shared", type: "commandExecution", command: "new cmd" },
    });
    clock = 2_150;
    tracker.handleNotification("item/completed", {
      threadId: "thr_rebound",
      turnId: "turn_2",
      item: { id: "cmd_shared", type: "commandExecution", exitCode: 0, aggregatedOutput: "new ok" },
    });
    tracker.handleNotification("item/completed", {
      threadId: "thr_rebound",
      turnId: "turn_2",
      item: { id: "am_shared", type: "agentMessage", text: "new-text" },
    });

    expect(events).toEqual([
      { kind: "thinking", text: "new-think" },
      { kind: "tool_start", callId: "cmd_shared", name: "command", summary: "new cmd" },
      { kind: "tool_end", callId: "cmd_shared", name: "command", status: "completed", durationMs: 150, summary: "new ok" },
      { kind: "text_delta", text: "new-text" },
    ]);

    // End-to-end codexAppServerThink task_turn_rebound propagation
    const client = new EventEmitter();
    const bridge = new EventEmitter() as any;
    bridge.getThreadId = () => "thr_rb_e2e";
    bridge.cancelQueuedTask = () => false;
    bridge.reconcileActiveTurn = async () => ({ recovered: false, turnId: null });
    bridge.submitTask = async ({ taskId }: { taskId: string }) => {
      queueMicrotask(() => {
        bridge.emit("task_started", { taskId, turnId: "turn_a", steered: false });
        client.emit("item/agentMessage/delta", { threadId: "thr_rb_e2e", turnId: "turn_a", itemId: "m_same", delta: "first" });
        bridge.emit("task_turn_rebound", { taskId, fromTurnId: "turn_a", toTurnId: "turn_b" });
        client.emit("item/completed", {
          threadId: "thr_rb_e2e",
          turnId: "turn_b",
          item: { id: "m_same", type: "agentMessage", text: "rebound-final" },
        });
        bridge.emit("task_reply", { taskId, text: "rebound-final" });
      });
      return { started: true, turnId: "turn_a" };
    };
    const session = { client, bridge, proc: null, threadId: "thr_rb_e2e", isRunning: true } as unknown as CodexAppServerRuntimeSession;
    const bus = createLocalStreamBus();
    const frames: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const unsub = bus.subscribe((f) => frames.push({ kind: f.kind, data: f.data }));
    await codexAppServerThink(session, {
      taskId: "task-rb",
      text: "rebound test",
      reconciliationIntervalMs: 0,
      onLiveEvent: (ev) => emitLiveStreamEventToBus(bus, ev, "task-rb"),
    });
    unsub();

    expect(frames.filter((f) => f.kind === "text_delta").map((f) => f.data.text)).toEqual(["first", "rebound-final"]);
  });

  test("threadId scope fails closed when expected threadId is empty or notification threadId is missing/mismatched (#6004)", () => {
    const events: CodexAppServerLiveEvent[] = [];
    let currentThreadId = "";
    const tracker = createCodexAppServerLiveStreamTracker({
      threadId: () => currentThreadId,
      onEvent: (ev) => events.push(ev),
    });
    tracker.bindTurn("turn_scope");

    // Empty expected threadId must NOT admit any notification (even with matching turnId)
    tracker.handleNotification("item/agentMessage/delta", {
      threadId: "thr_other",
      turnId: "turn_scope",
      itemId: "m1",
      delta: "LEAK_UNBOUND_1",
    });
    tracker.handleNotification("item/agentMessage/delta", {
      turnId: "turn_scope",
      itemId: "m2",
      delta: "LEAK_UNBOUND_2",
    });
    expect(events).toEqual([]);

    // Once threadId is bound, missing or mismatched threadId is still rejected
    currentThreadId = "thr_bound";
    tracker.handleNotification("item/agentMessage/delta", {
      turnId: "turn_scope",
      itemId: "m3",
      delta: "LEAK_NO_THREAD",
    });
    tracker.handleNotification("item/agentMessage/delta", {
      threadId: "thr_other",
      turnId: "turn_scope",
      itemId: "m4",
      delta: "LEAK_OTHER_THREAD",
    });
    tracker.handleNotification("item/agentMessage/delta", {
      threadId: "thr_bound",
      turnId: "turn_scope",
      itemId: "m5",
      delta: "ALLOWED",
    });

    expect(events).toEqual([{ kind: "text_delta", text: "ALLOWED" }]);
  });
});
