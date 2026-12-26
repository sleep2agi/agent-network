import { describe, expect, it } from "vitest";
import {
  AGY_INCOMPLETE_BACKGROUND_TAG,
  AgyBackgroundTurnTracker,
  appendIncompleteBackgroundNotice,
  buildBackgroundContinuationPrompt,
} from "./background-turn";

describe("AgyBackgroundTurnTracker", () => {
  it("ignores completed/failed tools and IsDaemon commands across updates", () => {
    const tracker = new AgyBackgroundTurnTracker();
    tracker.observe({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "run_command", status: "in_progress" });
    tracker.observe({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "ok" });
    tracker.observe({ sessionUpdate: "tool_call", toolCallId: "tc-2", title: "read_file", status: "failed" });
    tracker.observe({ sessionUpdate: "tool_call", toolCallId: "tc-d", title: "run_command", status: "in_progress", rawInput: { IsDaemon: true } });
    tracker.observe({ sessionUpdate: "tool_call_update", toolCallId: "tc-d", status: "in_progress", rawOutput: "running as a background task with task id: d-1" });
    expect(tracker.snapshot()).toEqual({ hasPending: false, count: 0, items: [] });
  });

  it("tracks in_progress tools and detached background tasks until manage_task reports terminal state", () => {
    const tracker = new AgyBackgroundTurnTracker();
    tracker.observe({ sessionUpdate: "tool_call", toolCallId: "tc-run", title: "run_command", status: "in_progress" });
    tracker.observe({ sessionUpdate: "tool_call_update", toolCallId: "tc-bg", title: "run_command", status: "completed", rawOutput: "Tool is running as a background task with task id: bg-42" });
    expect(tracker.snapshot().items.map((i) => i.id)).toEqual(["tc-run", "bg-42"]);

    tracker.observe({ sessionUpdate: "tool_call_update", toolCallId: "tc-run", status: "completed", rawOutput: "ok" });
    tracker.observe({ sessionUpdate: "tool_call_update", toolCallId: "tc-m1", title: "manage_task", status: "completed", rawInput: { Action: "status", TaskId: "bg-42" }, rawOutput: "status: running" });
    expect(tracker.snapshot()).toEqual({ hasPending: true, count: 1, items: [{ id: "bg-42", label: "manage_task" }] });

    tracker.observe({ sessionUpdate: "tool_call_update", toolCallId: "tc-m2", title: "manage_task", status: "completed", rawInput: { Action: "status", TaskId: "bg-42" }, rawOutput: "status: completed, exit code: 0" });
    expect(tracker.snapshot().hasPending).toBe(false);
  });

  it("builds side-effect-safe continuation prompt and idempotent incomplete notice", () => {
    const snap = { hasPending: true, count: 1, items: [{ id: "bg-7", label: "run_command" }] };
    const prompt = buildBackgroundContinuationPrompt(snap);
    expect(prompt).toContain("manage_task");
    expect(prompt).toContain("严禁重新执行");
    expect(prompt).toContain("run_command(bg-7)");

    const once = appendIncompleteBackgroundNotice("正在执行…", snap);
    expect(once).toContain(AGY_INCOMPLETE_BACKGROUND_TAG);
    expect(appendIncompleteBackgroundNotice(once, snap)).toBe(once);
  });
});
