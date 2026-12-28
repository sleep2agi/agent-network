// #6948 — Regression tests for codex-app-server post-timeout fake-idle,
// activity self-healing, explicit interrupt unlocking, and #6877 no-blind-replay invariants.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { CodexAppServerBridge } from "../codex-app-server-bridge";
import type { CodexAppServerClient } from "../codex-app-server-client";
import { receiveVoiceControl } from "../voice-control";
import {
  augmentMultiSessionSnapshotForTimedOutTurn,
  matchesTimedOutInterruptTarget,
  resolveCodexTimeoutOccupancy,
} from "./timeout-occupancy";

const THREAD = "thr_6948_timeout";

class MockCodexTransport extends EventEmitter {
  calls: Array<{ method: string; params: any }> = [];
  history: any[] = [];
  failInterrupt = false;

  async request(method: string, params: any) {
    this.calls.push({ method, params });
    if (method === "turn/start") {
      const turnId = `turn_${this.calls.filter((c) => c.method === "turn/start").length}`;
      this.history.push({
        id: turnId,
        status: "inProgress",
        items: [{ type: "userMessage", clientId: params.clientUserMessageId }],
      });
      return { turn: { id: turnId } };
    }
    if (method === "turn/interrupt") {
      if (this.failInterrupt) throw new Error("turn already completed");
      return { ok: true };
    }
    if (method === "thread/read") {
      const active = this.history.some((t) => t.status === "inProgress");
      return { thread: { status: { type: active ? "active" : "idle" } } };
    }
    if (method === "thread/turns/list") {
      return { data: this.history };
    }
    return {};
  }
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("#6948 codex-app-server timeout occupancy, activity recovery, and interrupt unlock", () => {
  test("never reports fake idle or in_flight=0 while a responseTimedOut turn occupies Slot 1", () => {
    const timedOut = {
      taskId: "aed4f56a-1111-2222-3333-444444444444",
      turnId: "turn_1",
      threadId: THREAD,
      submittedAt: 1_700_000_000_000,
      timedOutAt: 1_700_000_600_000,
      resumedActivityAt: null,
      lastActivityKind: null,
    };

    // Idle report with rawInFlight=0 is promoted to occupied working + inFlight=1
    const occ = resolveCodexTimeoutOccupancy({
      rawStatus: "idle",
      rawTask: undefined,
      rawInFlight: 0,
      timedOutTurn: timedOut,
    });
    expect(occ.status).toBe("working");
    expect(occ.inFlight).toBe(1);
    expect(occ.taskId).toBe(timedOut.taskId);
    expect(occ.occupiedByTimedOutTurn).toBe(true);
    expect(occ.task).toContain("aed4f56a");
    expect(occ.task).toContain("停止");

    // Multi-session snapshot keeps Slot 1 occupied with hashed task_ref (no raw taskId leak)
    const msBefore = augmentMultiSessionSnapshotForTimedOutTurn(
      { version: 1, enabled: true, primary_slot: 1, max_slots: 3, slots: [], waiting: 0 },
      timedOut,
    );
    expect(msBefore.slots).toHaveLength(1);
    expect(msBefore.slots[0]?.slot).toBe(1);
    expect(msBefore.slots[0]?.phase).toBe("timeout_pending");
    expect(msBefore.slots[0]?.task_ref).toMatch(/^[0-9a-f]{16}$/);
    expect(msBefore.slots[0]?.task_ref).not.toContain("aed4f56a");

    // After resumed activity, status text & slot phase reflect live running progress
    const resumed = { ...timedOut, resumedActivityAt: 1_700_000_900_000, lastActivityKind: "progress" as const };
    const occResumed = resolveCodexTimeoutOccupancy({
      rawStatus: "idle",
      rawInFlight: 0,
      timedOutTurn: resumed,
    });
    expect(occResumed.task).toContain("恢复活跃");
    expect(occResumed.task).toContain("progress");
    const msResumed = augmentMultiSessionSnapshotForTimedOutTurn(
      { version: 1, enabled: true, primary_slot: 1, max_slots: 3, slots: [], waiting: 0 },
      resumed,
    );
    expect(msResumed.slots[0]?.phase).toBe("running");

    // Offline and explicit error statuses are NOT masked
    expect(resolveCodexTimeoutOccupancy({ rawStatus: "offline", rawInFlight: 0, timedOutTurn: timedOut })).toMatchObject({
      status: "offline",
      inFlight: 0,
      occupiedByTimedOutTurn: false,
    });
    expect(resolveCodexTimeoutOccupancy({ rawStatus: "error", rawInFlight: 0, timedOutTurn: timedOut })).toMatchObject({
      status: "error",
      inFlight: 0,
      occupiedByTimedOutTurn: false,
    });

    // When no timed-out turn exists, idle passes through untouched
    expect(resolveCodexTimeoutOccupancy({ rawStatus: "idle", rawInFlight: 0, timedOutTurn: null })).toEqual({
      status: "idle",
      task: undefined,
      inFlight: 0,
      taskId: null,
      occupiedByTimedOutTurn: false,
    });
  });

  test("post-timeout Codex activity recovers heartbeat visibility, preserves #6877 no-blind-submit, and turn/completed auto-unlocks slot", async () => {
    const client = new MockCodexTransport();
    const bridge = new CodexAppServerBridge({
      client: client as unknown as CodexAppServerClient,
      threadId: THREAD,
    });

    const marked: any[] = [];
    const resumed: any[] = [];
    const finished: any[] = [];
    const errors: any[] = [];
    bridge.on("timed_out_turn_marked", (e) => marked.push(e));
    bridge.on("timed_out_turn_resumed", (e) => resumed.push(e));
    bridge.on("timed_out_turn_finished", (e) => finished.push(e));
    bridge.on("task_error", (e) => errors.push(e));

    const started = await bridge.submitTask({ taskId: "aed4f56a", text: "build worktree" });
    expect(started).toEqual({ started: true, turnId: "turn_1" });
    client.emit("item/completed", {
      threadId: THREAD,
      turnId: "turn_1",
      item: { type: "userMessage", clientId: "anet:aed4f56a" },
    });

    // 10m idle timeout triggers markResponseTimeout
    bridge.markResponseTimeout("aed4f56a", "turn_1");
    expect(marked).toHaveLength(1);
    expect(bridge.hasTimedOutActiveTurn()).toBe(true);
    expect(bridge.getTimedOutActiveTurn()).toMatchObject({
      taskId: "aed4f56a",
      turnId: "turn_1",
      resumedActivityAt: null,
    });
    // Preserves #6547 invariant: right after timeout (no new activity yet), activeTurnLastActivityAt is null
    expect(bridge.activeTurnLastActivityAt()).toBeNull();

    // #6877 guard: new message MUST NOT be blindly submitted/steered into still-running timed-out turn
    await bridge.submitTask({ taskId: "follow_blocked", text: "status?", interactiveDashboardTask: true });
    await flush();
    expect(client.calls.filter((c) => c.method === "turn/start")).toHaveLength(1);
    expect(client.calls.filter((c) => c.method === "turn/steer")).toHaveLength(0);
    expect(errors.some((e) => e.taskId === "follow_blocked" && String(e.error).includes("未提交") && String(e.error).includes("停止"))).toBe(true);

    // Later, Codex resumes real work (command output / agent delta / item started)
    client.emit("item/commandExecution/outputDelta", {
      threadId: THREAD,
      turnId: "turn_1",
      delta: "npm ci added 120 packages",
    });
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ taskId: "aed4f56a", turnId: "turn_1", kind: "progress" });
    expect(bridge.getTimedOutActiveTurn()?.resumedActivityAt).toBeNumber();
    expect(bridge.getTimedOutActiveTurn()?.lastActivityKind).toBe("progress");
    expect(bridge.activeTurnLastActivityAt()).toBeNumber();
    expect(bridge.currentStatus()).toBe("working");

    // When Codex finally emits turn/completed, slot unlocks automatically and new tasks succeed
    client.history[0].status = "completed";
    client.emit("item/completed", {
      threadId: THREAD,
      turnId: "turn_1",
      item: { type: "agentMessage", phase: "final_answer", text: "done after 18m" },
    });
    client.emit("turn/completed", { threadId: THREAD, turn: { id: "turn_1", status: "completed" } });
    await flush();

    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ taskId: "aed4f56a", turnId: "turn_1", status: "completed", interrupted: false });
    expect(bridge.hasTimedOutActiveTurn()).toBe(false);
    expect(bridge.activeTurn()).toBeNull();

    const next = await bridge.submitTask({ taskId: "after_unlock", text: "next task" });
    expect(next).toEqual({ started: true, turnId: "turn_2" });
    client.emit("turn/completed", { threadId: THREAD, turn: { id: "turn_2", status: "completed" } });
  });

  test("explicit human interrupt unlocks responseTimedOut turn (ownsLiveTask + interruptActiveTurn + voice-control steer guard)", async () => {
    const client = new MockCodexTransport();
    const bridge = new CodexAppServerBridge({
      client: client as unknown as CodexAppServerClient,
      threadId: THREAD,
    });
    const finished: any[] = [];
    bridge.on("timed_out_turn_finished", (e) => finished.push(e));

    await bridge.submitTask({ taskId: "stuck_task", text: "long job" });
    bridge.markResponseTimeout("stuck_task", "turn_1");

    // #6948: ownsLiveTask returns true for timed-out active turn so stop/interrupt controls work
    expect(bridge.ownsLiveTask("stuck_task", THREAD, "turn_1")).toBe(true);
    expect(bridge.ownsLiveTask("other_task", THREAD, "turn_1")).toBe(false);

    // matchesTimedOutInterruptTarget scopes cleanly to Slot 1 / matching taskId
    const snap = bridge.getTimedOutActiveTurn();
    expect(matchesTimedOutInterruptTarget(snap)).toBe(true);
    expect(matchesTimedOutInterruptTarget(snap, { slot: 1, taskId: "stuck_task" })).toBe(true);
    expect(matchesTimedOutInterruptTarget(snap, { slot: 2 })).toBe(false);
    expect(matchesTimedOutInterruptTarget(snap, { taskId: "other" })).toBe(false);

    // Voice-control: steer MUST STILL be blocked on responseTimedOut turn (#6877), while interrupt succeeds (#6948)
    let steerCalls = 0;
    let interruptCalls = 0;
    const acks: Array<{ result: string }> = [];
    const session = {
      isRunning: true,
      bridge,
      steerActiveTurn: async () => { steerCalls++; return { ok: true, delivered: "steer" as const, turnId: "turn_1" }; },
    };
    const makePin = (operation: "steer" | "interrupt", text: string) => ({
      checkpoint: () => {},
      post: async (path: string, body: any) => {
        if (path.endsWith("/claim")) {
          return { ok: true, request_id: body.request_id, operation, text, task_id: "stuck_task", thread_id: THREAD, turn_id: "turn_1", valid_ms: 5000 };
        }
        acks.push({ result: body.result });
        return { ok: true };
      },
    });
    await receiveVoiceControl("req_steer_1", {
      pin: makePin("steer", "do not steer timed-out turn") as any,
      session: () => session,
      interrupt: async () => ({ ok: true, interrupted: true }),
    });
    expect(steerCalls).toBe(0);
    expect(acks[0]).toEqual({ result: "changed" });

    await receiveVoiceControl("req_int_1", {
      pin: makePin("interrupt", "") as any,
      session: () => session,
      interrupt: async () => {
        interruptCalls++;
        return bridge.interruptActiveTurn("turn_1");
      },
    });
    expect(interruptCalls).toBe(1);
    expect(acks[1]).toEqual({ result: "applied" });
    expect(client.calls.some((c) => c.method === "turn/interrupt" && c.params.turnId === "turn_1")).toBe(true);

    // Simulate Codex confirming interruption -> slot releases immediately
    client.history[0].status = "interrupted";
    client.emit("turn/completed", { threadId: THREAD, turn: { id: "turn_1", status: "interrupted" } });
    await flush();
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ taskId: "stuck_task", turnId: "turn_1", interrupted: true });
    expect(bridge.activeTurn()).toBeNull();
    expect(bridge.hasTimedOutActiveTurn()).toBe(false);

    // Fallback: if turn/interrupt errors because Codex already completed the turn, reconcile releases slot cleanly
    await bridge.submitTask({ taskId: "already_done_task", text: "finished quietly" });
    bridge.markResponseTimeout("already_done_task", "turn_2");
    client.history[1].status = "completed";
    client.failInterrupt = true;
    const reconciledInt = await bridge.interruptActiveTurn("turn_2");
    expect(reconciledInt).toEqual({
      ok: true,
      interrupted: true,
      turnId: "turn_2",
      reason: "already_completed_reconciled",
    });
    expect(bridge.activeTurn()).toBeNull();
    expect(bridge.hasTimedOutActiveTurn()).toBe(false);
  });

  test("cli.ts wires timeout occupancy, bridge timeout lifecycle events, and multi-session interrupt fallback", () => {
    const cli = readFileSync(new URL("../../cli.ts", import.meta.url), "utf8");
    expect(cli).toContain("resolveCodexTimeoutOccupancy");
    expect(cli).toContain("augmentMultiSessionSnapshotForTimedOutTurn");
    expect(cli).toContain("matchesTimedOutInterruptTarget");
    expect(cli).toContain('opened.bridge.on("timed_out_turn_marked"');
    expect(cli).toContain('opened.bridge.on("timed_out_turn_resumed"');
    expect(cli).toContain('opened.bridge.on("timed_out_turn_finished"');
  });
});
