// #6162 PR A — Unit & runtime integration tests for codex-app-server client `turn/steer`.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { CodexAppServerBridge } from "../codex-app-server-bridge";
import type { CodexAppServerClient } from "../codex-app-server-client";
import {
  createCodexClientSteerController,
  extractCodexSteerTurnId,
} from "./client-steer";
import { codexAppServerThink, type CodexAppServerRuntimeSession } from "./runtime";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("extractCodexSteerTurnId", () => {
  test("extracts flat turnId and nested turn.id", () => {
    expect(extractCodexSteerTurnId({ turnId: "t1" })).toBe("t1");
    expect(extractCodexSteerTurnId({ turn: { id: "t2" } })).toBe("t2");
    expect(extractCodexSteerTurnId({})).toBeNull();
    expect(extractCodexSteerTurnId(null)).toBeNull();
  });
});

describe("createCodexClientSteerController (#6162 PR A)", () => {
  function makeHarness(overrides?: {
    running?: boolean;
    threadId?: string;
    ownedTurnId?: string | null;
    externalTurnId?: string | null;
    requestTurnSteer?: (params: any) => Promise<unknown>;
  }) {
    const state = {
      running: overrides?.running ?? true,
      threadId: overrides?.threadId ?? "thread_6162",
      ownedTurnId: overrides?.ownedTurnId ?? null as string | null,
      externalTurnId: overrides?.externalTurnId ?? null as string | null,
    };
    const calls: Array<{ threadId: string; expectedTurnId: string; input: Array<{ type: "text"; text: string }> }> = [];
    const controller = createCodexClientSteerController({
      isSessionRunning: () => state.running,
      getThreadId: () => state.threadId,
      getActiveOwnedTurnId: () => state.ownedTurnId,
      getExternalActiveTurnId: () => state.externalTurnId,
      requestTurnSteer: async (params) => {
        calls.push(params);
        if (overrides?.requestTurnSteer) return overrides.requestTurnSteer(params);
        return { turnId: params.expectedTurnId };
      },
    });
    return { state, calls, controller };
  }

  test("a delayed voice follow-up cannot transfer to the next human turn", async () => {
    const first = deferred<any>();
    const { state, calls, controller } = makeHarness({ ownedTurnId: "A", requestTurnSteer: () => first.promise });
    controller.noteOwnedTurnActive("A", true);
    const speaking = controller.steerActiveTurn("first");
    await flush();
    const pending = controller.steerActiveTurn("second", (thread, turn) => thread === "thread_6162" && turn === "A");
    controller.clearOwnedTurn("A");
    state.ownedTurnId = "B";
    controller.noteOwnedTurnActive("B", true);
    first.resolve({ turnId: "A" });
    await speaking;
    expect((await pending).ok).toBe(false);
    expect(calls.length).toBe(1);
  });

  test("steers an active human-owned turn via turn/steer RPC with expectedTurnId", async () => {
    const { state, calls, controller } = makeHarness();
    state.ownedTurnId = "turn_human_1";
    controller.noteOwnedTurnActive("turn_human_1", true);

    const out = await controller.steerActiveTurn("  focus on tests first  ");
    expect(out).toEqual({ ok: true, delivered: "steer", turnId: "turn_human_1" });
    expect(calls).toEqual([
      {
        threadId: "thread_6162",
        expectedTurnId: "turn_human_1",
        input: [{ type: "text", text: "focus on tests first" }],
      },
    ]);
  });

  test("rejects empty or whitespace-only steer instructions without calling RPC", async () => {
    const { state, calls, controller } = makeHarness();
    state.ownedTurnId = "turn_human_1";
    controller.noteOwnedTurnActive("turn_human_1", true);

    const out = await controller.steerActiveTurn("   ");
    expect(out.ok).toBe(false);
    expect(out.delivered).toBe("failed");
    expect(calls).toHaveLength(0);
  });

  test("returns missed (no-running-turn) when session is down, thread missing, or no turn active", async () => {
    const h1 = makeHarness({ running: false, ownedTurnId: "t1" });
    h1.controller.noteOwnedTurnActive("t1", true);
    expect(await h1.controller.steerActiveTurn("hi")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "no-running-turn",
    });

    const h2 = makeHarness({ threadId: "", ownedTurnId: "t1" });
    h2.controller.noteOwnedTurnActive("t1", true);
    expect(await h2.controller.steerActiveTurn("hi")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "no-running-turn",
    });

    const h3 = makeHarness({ ownedTurnId: null, externalTurnId: null });
    expect(await h3.controller.steerActiveTurn("hi")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "no-running-turn",
    });
    expect(h1.calls).toHaveLength(0);
    expect(h2.calls).toHaveLength(0);
    expect(h3.calls).toHaveLength(0);
  });

  test("refuses steering a non-human owned turn (peer agent / scheduler) and unproven owned turns", async () => {
    const { state, calls, controller } = makeHarness();
    state.ownedTurnId = "turn_machine_1";
    controller.noteOwnedTurnActive("turn_machine_1", false);
    expect(await controller.steerActiveTurn("change plan")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "non-human-turn",
      turnId: "turn_machine_1",
    });

    // Unregistered owned turn also fails closed
    state.ownedTurnId = "turn_unknown_origin";
    expect(await controller.steerActiveTurn("change plan")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "non-human-turn",
      turnId: "turn_unknown_origin",
    });
    expect(calls).toHaveLength(0);
  });

  test("allows verified human TUI external turn and blocks unproven external turn", async () => {
    const { state, calls, controller } = makeHarness();
    state.externalTurnId = "ext_human_1";
    controller.noteExternalTurnActive("ext_human_1", true);
    expect(await controller.steerActiveTurn("check logs")).toEqual({
      ok: true,
      delivered: "steer",
      turnId: "ext_human_1",
    });
    expect(calls).toHaveLength(1);

    state.externalTurnId = "ext_orphan_net";
    controller.noteExternalTurnActive("ext_orphan_net", false);
    expect(await controller.steerActiveTurn("check logs")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "non-human-turn",
      turnId: "ext_orphan_net",
    });
    expect(calls).toHaveLength(1);
  });

  test("enforces strict mutual exclusion with interrupt: in-flight and completed interrupts block steer", async () => {
    const { state, calls, controller } = makeHarness();
    state.ownedTurnId = "turn_human_int";
    controller.noteOwnedTurnActive("turn_human_int", true);

    const endInterrupt = controller.beginInterrupt("turn_human_int");
    expect(await controller.steerActiveTurn("wait")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "interrupt-in-progress",
    });
    expect(calls).toHaveLength(0);

    // Interrupt succeeds -> turn stays permanently non-steerable even if bridge hasn't cleared activeTurnId yet
    endInterrupt(true);
    expect(await controller.steerActiveTurn("still blocked")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "turn-interrupted",
      turnId: "turn_human_int",
    });
    expect(calls).toHaveLength(0);
  });

  test("failed/no-op interrupt releases mutual-exclusion lock so healthy human turn remains steerable", async () => {
    const { state, calls, controller } = makeHarness();
    state.ownedTurnId = "turn_human_ok";
    controller.noteOwnedTurnActive("turn_human_ok", true);

    const endInterrupt = controller.beginInterrupt("turn_human_ok");
    endInterrupt(false);

    expect(await controller.steerActiveTurn("continue")).toEqual({
      ok: true,
      delivered: "steer",
      turnId: "turn_human_ok",
    });
    expect(calls).toHaveLength(1);
  });

  test("classifies interrupt racing an in-flight turn/steer RPC as missed (turn-interrupted)", async () => {
    const gate = deferred<unknown>();
    const { state, controller } = makeHarness({
      requestTurnSteer: () => gate.promise,
    });
    state.ownedTurnId = "turn_race";
    controller.noteOwnedTurnActive("turn_race", true);

    const steering = controller.steerActiveTurn("adjust output");
    await flush();
    const endInterrupt = controller.beginInterrupt("turn_race");
    endInterrupt(true);
    gate.reject(new Error("turn was interrupted"));

    expect(await steering).toEqual({
      ok: false,
      delivered: "missed",
      reason: "turn-interrupted",
      turnId: "turn_race",
    });
  });

  test("maps mismatched turnId and ended-turn RPC errors to missed, transport errors to failed", async () => {
    const hMismatch = makeHarness({
      requestTurnSteer: async () => ({ turnId: "different_turn" }),
    });
    hMismatch.state.ownedTurnId = "t1";
    hMismatch.controller.noteOwnedTurnActive("t1", true);
    expect(await hMismatch.controller.steerActiveTurn("hi")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "no-running-turn",
      turnId: "t1",
    });

    const hEnded = makeHarness({
      requestTurnSteer: async () => {
        throw new Error("expectedTurnId mismatch: no active turn");
      },
    });
    hEnded.state.ownedTurnId = "t1";
    hEnded.controller.noteOwnedTurnActive("t1", true);
    expect(await hEnded.controller.steerActiveTurn("hi")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "no-running-turn",
      turnId: "t1",
    });

    const hNet = makeHarness({
      requestTurnSteer: async () => {
        throw new Error("websocket closed unexpectedly");
      },
    });
    hNet.state.ownedTurnId = "t1";
    hNet.controller.noteOwnedTurnActive("t1", true);
    expect(await hNet.controller.steerActiveTurn("hi")).toEqual({
      ok: false,
      delivered: "failed",
      reason: "websocket closed unexpectedly",
      turnId: "t1",
    });
  });

  test("serializes concurrent client steer calls in submission order", async () => {
    const g1 = deferred<unknown>();
    const order: string[] = [];
    let n = 0;
    const { state, controller } = makeHarness({
      requestTurnSteer: async (params) => {
        const text = params.input[0].text;
        order.push(`start:${text}`);
        if (++n === 1) await g1.promise;
        order.push(`end:${text}`);
        return { turnId: params.expectedTurnId };
      },
    });
    state.ownedTurnId = "t_serial";
    controller.noteOwnedTurnActive("t_serial", true);

    const p1 = controller.steerActiveTurn("first");
    const p2 = controller.steerActiveTurn("second");
    await flush();
    expect(order).toEqual(["start:first"]);
    g1.resolve(undefined);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);
  });

  test("rebindOwnedTurn and clearOwnedTurn track active turn lifecycle accurately", async () => {
    const { state, controller } = makeHarness();
    state.ownedTurnId = "t_old";
    controller.noteOwnedTurnActive("t_old", true);
    controller.rebindOwnedTurn("t_old", "t_new", true);
    state.ownedTurnId = "t_new";
    expect((await controller.steerActiveTurn("after rebind")).ok).toBe(true);

    controller.clearOwnedTurn("t_new");
    expect(await controller.steerActiveTurn("after clear")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "non-human-turn",
      turnId: "t_new",
    });
  });
});

describe("codexAppServerThink + client-steer integration (#6162 PR A)", () => {
  class FakeClient extends EventEmitter {
    isConnected = true;
    calls: Array<{ method: string; params: any }> = [];
    async request(method: string, params: any) {
      this.calls.push({ method, params });
      if (method === "turn/start") return { turn: { id: "turn:" + params.clientUserMessageId } };
      if (method === "turn/steer") return { turnId: params.expectedTurnId };
      if (method === "turn/interrupt") return { ok: true };
      return {};
    }
  }

  function makeSession() {
    const client = new FakeClient();
    const bridge = new CodexAppServerBridge({
      client: client as unknown as CodexAppServerClient,
      threadId: "thread_int",
    });
    const steerController = createCodexClientSteerController({
      isSessionRunning: () => client.isConnected,
      getThreadId: () => bridge.getThreadId(),
      getActiveOwnedTurnId: () => bridge.getActiveTurnId(),
      getExternalActiveTurnId: () => bridge.externalActiveTurn(),
      requestTurnSteer: (params) => client.request("turn/steer", params),
    });
    const session: CodexAppServerRuntimeSession = {
      client: client as unknown as CodexAppServerClient,
      bridge,
      proc: null,
      threadId: "thread_int",
      steerController,
      steerActiveTurn: (text) => steerController.steerActiveTurn(text),
      get isRunning() {
        return client.isConnected;
      },
    };
    return { client, bridge, session };
  }

  test("human interactiveDashboardTask turn accepts client steer; non-human turn rejects it; completed turn returns no-running-turn", async () => {
    const { client, bridge, session } = makeSession();

    // 1. Human Dashboard turn -> steerable while active
    const humanThink = codexAppServerThink(session, {
      taskId: "human_task_1",
      text: "write a summary",
      from: "admin",
      interactiveDashboardTask: true,
      reconciliationIntervalMs: 0,
      timeoutMs: 5000,
    });
    await flush();
    const humanTurnId = bridge.getActiveTurnId()!;
    expect(humanTurnId).toBe("turn:anet:human_task_1");
    expect(bridge.ownsLiveTask("human_task_1", "thread_int", humanTurnId)).toBe(true);
    expect(bridge.ownsLiveTask("previous", "thread_int", humanTurnId)).toBe(false);
    expect(bridge.ownsLiveTask("human_task_1", "other", humanTurnId)).toBe(false);
    expect(bridge.ownsLiveTask("human_task_1", "thread_int", "previous")).toBe(false);

    const steerOk = await session.steerActiveTurn!("make it 3 bullets");
    expect(steerOk).toEqual({ ok: true, delivered: "steer", turnId: humanTurnId });
    expect(client.calls.filter((c) => c.method === "turn/steer")).toEqual([
      {
        method: "turn/steer",
        params: {
          threadId: "thread_int",
          expectedTurnId: humanTurnId,
          input: [{ type: "text", text: "make it 3 bullets" }],
        },
      },
    ]);

    // Complete human turn -> no active turn -> missed
    client.emit("item/completed", {
      threadId: "thread_int",
      turnId: humanTurnId,
      item: { type: "userMessage", clientId: "anet:human_task_1" },
    });
    client.emit("item/completed", {
      threadId: "thread_int",
      turnId: humanTurnId,
      item: { type: "agentMessage", phase: "final_answer", text: "done 3 bullets" },
    });
    client.emit("turn/completed", {
      threadId: "thread_int",
      turn: { id: humanTurnId, status: "completed" },
    });
    const res1 = await humanThink;
    expect(res1.failed).toBe(false);
    expect(res1.replyText).toBe("done 3 bullets");
    expect(bridge.ownsLiveTask("human_task_1", "thread_int", humanTurnId)).toBe(false);

    expect(await session.steerActiveTurn!("too late")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "no-running-turn",
    });

    // 2. Non-human peer/scheduled turn -> refused with non-human-turn (0 extra turn/steer calls)
    const machineThink = codexAppServerThink(session, {
      taskId: "peer_task_2",
      text: "cron job",
      from: "scheduler",
      interactiveDashboardTask: false,
      reconciliationIntervalMs: 0,
      timeoutMs: 5000,
    });
    await flush();
    const machineTurnId = bridge.getActiveTurnId()!;
    expect(await session.steerActiveTurn!("do not inject")).toEqual({
      ok: false,
      delivered: "missed",
      reason: "non-human-turn",
      turnId: machineTurnId,
    });
    expect(client.calls.filter((c) => c.method === "turn/steer")).toHaveLength(1);

    client.emit("item/completed", {
      threadId: "thread_int",
      turnId: machineTurnId,
      item: { type: "userMessage", clientId: "anet:peer_task_2" },
    });
    client.emit("item/completed", {
      threadId: "thread_int",
      turnId: machineTurnId,
      item: { type: "agentMessage", phase: "final_answer", text: "cron done" },
    });
    client.emit("turn/completed", {
      threadId: "thread_int",
      turn: { id: machineTurnId, status: "completed" },
    });
    expect((await machineThink).replyText).toBe("cron done");
  });
});
