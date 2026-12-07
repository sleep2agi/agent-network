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
    expect(body).toContain("onLiveEvent: (ev) => emitLiveStreamEventToBus(localStreamBus, ev, taskId)");
  });
});
