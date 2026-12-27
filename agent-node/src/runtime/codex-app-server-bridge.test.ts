// RFC-030 Phase 0 — bridge behaviour tests for CodexAppServerBridge.
//
// Uses a real WS server as the fake `codex app-server` and drives it by hand
// to reproduce the scenarios that matter:
//   - bootstrap: initialize → initialized → thread/resume
//   - turn/start returns turnId, bridge tracks pending
//   - turn/completed on OUR turn triggers task_reply
//   - turn/completed on a HUMAN-TUI turn (unknown turnId) is dropped
//   - cross-thread events are dropped
//   - reverse request (approval) → waiting_human, NO response sent
//   - serverRequest/resolved clears waiting_human; status recovers
//   - two bridges pointed at the same fake server race for `idle` — only one
//     wins turn/start; the other observes the winner's turn and does not
//     produce a task_reply.

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { resolveOwnedCodexPolicy } from "./codex-app-server/owned-policy";
import { CodexAppServerClient } from "./codex-app-server-client";
import { CodexAppServerBridge, CodexBridgeNotReadyError, type CodexAppServerBridgeOptions } from "./codex-app-server-bridge";
import {
  codexAppServerThink,
  type CodexAppServerRuntimeSession,
} from "./codex-app-server/runtime";

// ────────────────────────────────────────────────────────────────────────────
// Fake app-server that autoreplies to initialize / thread/resume / turn/start.
// ────────────────────────────────────────────────────────────────────────────

interface FakeApp {
  url: string;
  received: object[];
  connections: Set<{ send: (s: string) => void }>;
  broadcast: (obj: object) => void;
  /** Send only to the client that most recently sent a request. */
  respondLast: (result: object | { error: object }) => void;
  /** Send to the client whose sequence number is offered. */
  connectionCount: () => number;
  stop: () => Promise<void>;
}

async function startFakeApp(config?: {
  onRequest?: (
    msg: { id: number; method: string; params?: unknown },
    respond: (r: { result?: unknown; error?: { code: number; message: string } }) => void,
    broadcast: (obj: object) => void,
  ) => void;
  /** onRequest answers thread/turns/list itself instead of via the thread/read shim. */
  handlesTurnsList?: boolean;
  /** Reject excludeTurns / thread/turns/list like a pre-0.151 codex. */
  legacyHistoryApi?: boolean;
}): Promise<FakeApp> {
  const received: object[] = [];
  const connections = new Set<{ send: (s: string) => void }>();
  let lastResponder: ((s: string) => void) | null = null;
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response("upgrade required", { status: 400 });
    },
    websocket: {
      open(ws) {
        const handle = { send: (s: string) => ws.send(s) };
        connections.add(handle);
        (ws as unknown as { data: { handle: { send: (s: string) => void } } }).data = { handle };
      },
      message(ws, raw) {
        const line = typeof raw === "string" ? raw : String(raw);
        const parsed = JSON.parse(line);
        received.push(parsed);
        const handle = (ws as unknown as { data: { handle: { send: (s: string) => void } } }).data.handle;
        lastResponder = handle.send;
        if (typeof parsed.id === "number" && typeof parsed.method === "string") {
          const respond = (r: { result?: unknown; error?: { code: number; message: string } }) => {
            handle.send(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, ...r }));
          };
          const broadcast = (obj: object) => {
            const line = JSON.stringify(obj);
            for (const c of connections) c.send(line);
          };
          if (config?.legacyHistoryApi && isHistoryPagingRequest(parsed)) {
            // codex ≤0.150 without the experimentalApi capability (real-wire text).
            const name = parsed.method === "thread/resume" ? "thread/resume.excludeTurns" : parsed.method;
            respond({ error: { code: -32600, message: `${name} requires experimentalApi capability` } });
          } else if (config?.onRequest && parsed.method === "thread/turns/list" && !config.handlesTurnsList) {
            // Tests describe history as a full thread/read snapshot; serve the
            // newest page of it the way codex does (desc, `limit` turns).
            config.onRequest(
              { ...parsed, method: "thread/read", params: { threadId: parsed.params?.threadId, includeTurns: true } },
              (r) => {
                if (r.error) return respond(r);
                const turns = (r.result as { thread?: { turns?: unknown[] } })?.thread?.turns ?? [];
                const data = [...turns].reverse().slice(0, parsed.params?.limit ?? turns.length);
                respond({ result: { data, nextCursor: null, backwardsCursor: null } });
              },
              broadcast,
            );
          } else if (config?.onRequest) {
            config.onRequest(parsed, respond, broadcast);
          } else {
            // Default: auto-ok initialize / thread/resume; assign turnId to turn/start.
            if (parsed.method === "initialize") {
              respond({ result: { serverInfo: { name: "fake-codex" } } });
            } else if (parsed.method === "thread/resume") {
              respond({ result: {} });
            } else if (parsed.method === "thread/start") {
              respond({ result: { threadId: "thread_new_xyz" } });
            } else if (parsed.method === "turn/start") {
              respond({ result: { turn: { id: `turn_${received.length}` } } });
            }
          }
        }
      },
      close(ws) {
        const handle = (ws as unknown as { data?: { handle?: { send: (s: string) => void } } }).data?.handle;
        if (handle) connections.delete(handle);
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}`,
    received,
    connections,
    broadcast: (obj: object) => {
      const line = JSON.stringify(obj);
      for (const c of connections) c.send(line);
    },
    respondLast: (r) => {
      if (lastResponder) lastResponder(JSON.stringify({ jsonrpc: "2.0", ...r }));
    },
    connectionCount: () => connections.size,
    stop: async () => {
      server.stop(true);
    },
  };
}

const THREAD = "thread_abc";

function isHistoryPagingRequest(msg: { method: string; params?: any }): boolean {
  return msg.method === "thread/turns/list" ||
    msg.method === "thread/items/list" ||
    (msg.method === "thread/resume" && msg.params?.excludeTurns !== undefined);
}

// ────────────────────────────────────────────────────────────────────────────
// Bootstrap + happy path
// ────────────────────────────────────────────────────────────────────────────

describe("CodexAppServerBridge — bootstrap + task mapping", () => {
  let app: FakeApp;
  let client: CodexAppServerClient;
  let bridge: CodexAppServerBridge;

  beforeEach(async () => {
    app = await startFakeApp();
    client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
  });
  afterEach(async () => {
    await client.close().catch(() => undefined);
    await app.stop();
  });

  test("bootstrap sends initialize + initialized + thread/resume in order", () => {
    const methods = app.received
      .map((m) => (m as { method?: string }).method)
      .filter(Boolean);
    expect(methods).toEqual(["initialize", "initialized", "thread/resume"]);
    expect(bridge.currentStatus()).toBe("idle");
  });

  test("empty threadId → bootstrap creates a thread (thread/start) and adopts its id", async () => {
    const app2 = await startFakeApp();
    const client2 = new CodexAppServerClient({ url: app2.url });
    await client2.connect();
    const bridge2 = new CodexAppServerBridge({ client: client2 }); // no threadId
    const ready: Array<{ threadId: string; created: boolean }> = [];
    bridge2.on("thread_ready", (e) => ready.push(e as never));
    await bridge2.bootstrap();
    const methods = app2.received.map((m) => (m as { method?: string }).method).filter(Boolean);
    expect(methods).toEqual(["initialize", "initialized", "thread/start"]);
    expect(bridge2.getThreadId()).toBe("thread_new_xyz");
    expect(ready).toEqual([{ threadId: "thread_new_xyz", created: true }]);
    expect((app2.received.find((m: any) => m.method === "thread/start") as any).params).toEqual({});
    // #6824: a second worker never resumes the primary or persists a new default.
    const workerApp = await startFakeApp();
    const workerClient = new CodexAppServerClient({ url: workerApp.url });
    try {
      await workerClient.connect();
      const worker = new CodexAppServerBridge({ client: workerClient, workerCwd: "/work/slot-2" });
      await worker.bootstrap();
      const starts = workerApp.received.filter((m: any) => /^thread\/(start|resume)$/.test(m.method));
      expect(starts).toMatchObject([{ method: "thread/start", params: { cwd: "/work/slot-2", ephemeral: true } }]);
      expect(bridge.getThreadId()).toEqual(THREAD);
    } finally {
      await workerClient.close().catch(() => undefined);
      await workerApp.stop();
    }
    expect(bridge2.currentStatus()).toBe("idle");
    await client2.close().catch(() => undefined);
    await app2.stop();
  });

  test("deferred co-presence binds the unique TUI-owned thread without thread/start", async () => {
    const app2 = await startFakeApp();
    const client2 = new CodexAppServerClient({ url: app2.url });
    await client2.connect();
    const bridge2 = new CodexAppServerBridge({ client: client2, deferThreadUntilTui: true });
    const waiting: unknown[] = [];
    bridge2.on("thread_waiting", (e) => waiting.push(e));
    const boot = bridge2.bootstrap();
    while (!waiting.length) await Bun.sleep(1);
    const notReady = await bridge2.submitTask({ taskId: "before-bind", text: "must retry", steerIfExternalTurn: true }).catch((e) => e);
    expect(notReady).toBeInstanceOf(CodexBridgeNotReadyError);
    expect(notReady.retryable).toBe(true);
    expect(app2.received.filter((m) => (m as any).method === "turn/start")).toHaveLength(0);
    app2.broadcast({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thread_tui_owned", threadSource: "user" } } });
    await boot;
    const methods = app2.received.map((m) => (m as { method?: string }).method).filter(Boolean);
    expect(methods).toEqual(["initialize", "initialized", "thread/resume"]);
    expect(bridge2.getThreadId()).toBe("thread_tui_owned");
    expect(waiting).toEqual([{ reason: "waiting-for-tui-thread" }]);
    await client2.close().catch(() => undefined);
    await app2.stop();
  });

  test("deferred binding ignores non-user events and deduplicates the same TUI id", async () => {
    const app2 = await startFakeApp(); const client2 = new CodexAppServerClient({ url: app2.url }); await client2.connect();
    const bridge2 = new CodexAppServerBridge({ client: client2, deferThreadUntilTui: true });
    const boot = bridge2.bootstrap(); await Bun.sleep(2);
    app2.broadcast({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "agent_owned", threadSource: "agent" } } });
    app2.broadcast({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "tui_one", threadSource: "user" } } });
    app2.broadcast({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "tui_one", threadSource: "user" } } });
    await boot;
    expect(app2.received.filter((m) => (m as any).method === "thread/resume")).toHaveLength(1);
    expect(bridge2.getThreadId()).toBe("tui_one");
    await client2.close(); await app2.stop();
  });

  test("deferred binding times out fail-closed without creating a thread", async () => {
    const app2 = await startFakeApp(); const client2 = new CodexAppServerClient({ url: app2.url }); await client2.connect();
    const bridge2 = new CodexAppServerBridge({ client: client2, deferThreadUntilTui: true, deferredThreadTimeoutMs: 10 });
    await expect(bridge2.bootstrap()).rejects.toThrow("waiting-for-tui-thread timed out");
    expect(app2.received.some((m) => (m as any).method === "thread/start")).toBe(false);
    await client2.close(); await app2.stop();
  });

  test("deferred binding rejects two distinct user-owned thread identities", async () => {
    const app2 = await startFakeApp({ onRequest: (msg, respond) => {
      if (msg.method === "initialize") respond({ result: {} });
      // Keep the first exact resume pending so a competing identity races it.
    } });
    const client2 = new CodexAppServerClient({ url: app2.url }); await client2.connect();
    const bridge2 = new CodexAppServerBridge({ client: client2, deferThreadUntilTui: true, deferredThreadTimeoutMs: 100 });
    const boot = bridge2.bootstrap(); await Bun.sleep(2);
    app2.broadcast({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "tui_a", threadSource: "user" } } });
    app2.broadcast({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "tui_b", threadSource: "user" } } });
    await expect(boot).rejects.toThrow("ambiguous TUI thread identity");
    expect(app2.received.some((m) => (m as any).method === "thread/start")).toBe(false);
    await client2.close(); await app2.stop();
  });

  test("deferred candidate persists before resume and restart retries only that exact id", async () => {
    const app2 = await startFakeApp(); let pending = "";
    const clientA = new CodexAppServerClient({ url: app2.url }); await clientA.connect();
    const bridgeA = new CodexAppServerBridge({ client: clientA, deferThreadUntilTui: true, onDeferredCandidate: (id) => { pending = id; throw new Error("simulated crash after persist"); } });
    const first = bridgeA.bootstrap(); await Bun.sleep(2);
    app2.broadcast({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "tui_persisted", threadSource: "user" } } });
    await expect(first).rejects.toThrow("simulated crash after persist");
    expect(pending).toBe("tui_persisted");
    await clientA.close();
    const clientB = new CodexAppServerClient({ url: app2.url }); await clientB.connect();
    const bridgeB = new CodexAppServerBridge({ client: clientB, deferThreadUntilTui: true, initialDeferredThreadId: pending, onDeferredCandidate: (id) => expect(id).toBe(pending) });
    await bridgeB.bootstrap();
    expect(bridgeB.getThreadId()).toBe("tui_persisted");
    expect(app2.received.some((m) => (m as any).method === "thread/start")).toBe(false);
    await clientB.close(); await app2.stop();
  });

  test("a successful resume does not promote a fresh candidate until its exact rollout materializes", async () => {
    const app2 = await startFakeApp();
    const client2 = new CodexAppServerClient({ url: app2.url });
    await client2.connect();
    let probes = 0;
    const ready: unknown[] = [];
    const bridge2 = new CodexAppServerBridge({
      client: client2,
      deferThreadUntilTui: true,
      initialDeferredThreadId: "tui-not-yet-durable",
      deferredThreadTimeoutMs: 100,
      deferredResumeGapMs: 5,
      isDeferredThreadMaterialized: () => ++probes >= 3,
    });
    bridge2.on("thread_ready", (event) => ready.push(event));
    await bridge2.bootstrap();
    expect(probes).toBe(3);
    expect(app2.received.filter((m) => (m as any).method === "thread/resume")).toHaveLength(3);
    expect(ready).toHaveLength(1);
    expect(bridge2.getThreadId()).toBe("tui-not-yet-durable");
    await client2.close(); await app2.stop();
  });

  test("an acknowledged but never-materialized fresh candidate fails closed and is never thread_ready", async () => {
    const app2 = await startFakeApp();
    const client2 = new CodexAppServerClient({ url: app2.url });
    await client2.connect();
    const ready: unknown[] = [];
    const bridge2 = new CodexAppServerBridge({
      client: client2,
      deferThreadUntilTui: true,
      initialDeferredThreadId: "tui-ack-without-rollout",
      deferredThreadTimeoutMs: 35,
      deferredResumeGapMs: 5,
      isDeferredThreadMaterialized: () => false,
    });
    bridge2.on("thread_ready", (event) => ready.push(event));
    await expect(bridge2.bootstrap()).rejects.toThrow(/(did not materialize|waiting-for-tui-thread timed out)/);
    expect(ready).toEqual([]);
    expect(app2.received.some((m) => (m as any).method === "thread/start")).toBe(false);
    await client2.close(); await app2.stop();
  });

  test("stale threadId with no rollout → resume fails, bootstrap falls back to thread/start", async () => {
    const app2 = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize") return respond({ result: {} });
        if (msg.method === "thread/resume")
          return respond({ error: { code: -32600, message: "no rollout found for thread id stale_id" } });
        if (msg.method === "thread/start") return respond({ result: { threadId: "thread_fresh" } });
      },
    });
    const client2 = new CodexAppServerClient({ url: app2.url });
    await client2.connect();
    const bridge2 = new CodexAppServerBridge({ client: client2, threadId: "stale_id" });
    const ready: Array<{ threadId: string; created: boolean }> = [];
    bridge2.on("thread_ready", (e) => ready.push(e as never));
    await bridge2.bootstrap();
    expect(bridge2.getThreadId()).toBe("thread_fresh");
    expect(ready).toEqual([{ threadId: "thread_fresh", created: true }]);
    expect(bridge2.currentStatus()).toBe("idle");
    await client2.close().catch(() => undefined);
    await app2.stop();
  });

  test("startTaskTurn returns the server-assigned turnId and marks bridge working", async () => {
    const submitted: Array<{ taskId: string; steered: boolean }> = [];
    bridge.on("task_runtime_submitted", (event) => submitted.push(event as never));
    const turnId = await bridge.startTaskTurn({ taskId: "task_1", text: "please help" });
    expect(turnId).toBeTypeOf("string");
    expect(bridge.currentStatus()).toBe("working");
    expect(bridge.activeTurn()).toBe(turnId);
    expect(bridge.activeTurnSubmittedAt()).toBeNumber();
    expect(bridge.pendingTurnCount()).toBe(1);
    expect(submitted).toEqual([{ taskId: "task_1", steered: false }]);
  });

  test("turn/completed for OUR turn fires task_reply mapped back to the task_id", async () => {
    const turnId = await bridge.startTaskTurn({ taskId: "task_1", text: "hello" });
    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (r) => replies.push(r as never));
    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId, item: { type: "agentMessage", phase: "final_answer", text: "done!" } } });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: turnId } },
    });
    await tick(10);
    expect(replies).toEqual([{ taskId: "task_1", text: "done!" }]);
    expect(bridge.currentStatus()).toBe("idle");
    expect(bridge.activeTurn()).toBeNull();
    expect(bridge.activeTurnSubmittedAt()).toBeNull();
  });

  test("only exact owned-turn item events emit task_activity", async () => {
    const turnId = await bridge.startTaskTurn({ taskId: "task_activity_owner", text: "work" });
    const activities: Array<{ taskId: string; turnId: string; kind: string }> = [];
    bridge.on("task_activity", (event) => activities.push(event as never));

    // A response turn id is not sufficient ownership proof. Activity before
    // the exact client-id echo must not renew this task's deadline.
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: THREAD, turnId, item: { id: "unconfirmed", type: "commandExecution" } },
    });
    app.broadcast({
      jsonrpc: "2.0", method: "item/commandExecution/outputDelta",
      params: { threadId: THREAD, turnId, itemId: "unconfirmed", delta: "before ownership" },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: THREAD, turnId, item: { type: "userMessage", clientId: "anet:task_activity_owner" } },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: THREAD, turnId, item: { id: "tool-1", type: "commandExecution" } },
    });
    app.broadcast({
      jsonrpc: "2.0", method: "item/commandExecution/outputDelta",
      params: { threadId: THREAD, turnId, itemId: "tool-1", delta: "streamed output" },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: THREAD, turnId, itemId: "agent-1", delta: "still working" },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: THREAD, turnId, item: { id: "tool-1", type: "commandExecution" } },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: THREAD, turnId: "turn_foreign", itemId: "agent-2", delta: "wrong turn" },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: "thread_foreign", turnId, item: { id: "tool-2", type: "commandExecution" } },
    });
    await tick(10);

    expect(activities).toEqual([
      { taskId: "task_activity_owner", turnId, kind: "item_completed" },
      { taskId: "task_activity_owner", turnId, kind: "item_started" },
      { taskId: "task_activity_owner", turnId, kind: "progress" },
      { taskId: "task_activity_owner", turnId, kind: "agent_delta" },
      { taskId: "task_activity_owner", turnId, kind: "item_completed" },
    ]);
  });

  test("a command before the identity echo is still a side effect; text is not", async () => {
    const turnId = await bridge.startTaskTurn({ taskId: "task_side_effect", text: "work" });
    const effects: Array<{ taskId: string; turnId: string }> = [];
    bridge.on("task_side_effect", (event) => effects.push(event as never));
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: THREAD, turnId, item: { id: "cmd", type: "commandExecution" } },
    });
    await tick(10);
    expect(effects).toEqual([]);
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: THREAD, turnId, item: { type: "userMessage", clientId: "anet:task_side_effect" } },
    });
    await tick(10);
    expect(effects).toEqual([{ taskId: "task_side_effect", turnId }]);
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: THREAD, turnId, item: { id: "think", type: "reasoning" } },
    });
    await tick(10);
    expect(effects).toHaveLength(1);
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: THREAD, turnId, item: { id: "edit", type: "fileChange" } },
    });
    await tick(10);
    expect(effects).toEqual([
      { taskId: "task_side_effect", turnId },
      { taskId: "task_side_effect", turnId },
    ]);
  });

  test("native image paths stay in the ordered turn input, outside the user prompt", async () => {
    const imagePaths = ["/cache/a.png", "/cache/second file.jpeg"];
    await bridge.submitTask({ taskId: "photos", text: "compare", from: "Alice", imagePaths });
    const start = app.received.find((entry: any) => entry.method === "turn/start") as any;
    expect(start.params.input).toEqual([
      { type: "text", text: "[Agent Network/from=Alice/task=photos] compare" },
      { type: "localImage", path: imagePaths[0] },
      { type: "localImage", path: imagePaths[1] },
    ]);
  });

  test("authenticated Dashboard native /goal text reaches the shared thread unchanged and replies", async () => {
    const exactPayload = "/goal 更新一下文档";
    const turnId = await bridge.startTaskTurn({
      taskId: "dashboard-native-goal",
      from: "dashboard-user",
      text: exactPayload,
    });
    const start = app.received.find((entry) => (entry as { method?: string }).method === "turn/start") as {
      params?: { threadId?: string; input?: Array<{ type?: string; text?: string }> };
    };
    expect(start.params?.threadId).toBe(THREAD);
    expect(start.params?.input?.[0]?.text).toBe(
      `[Agent Network/from=dashboard-user/task=dashboard-native-goal] ${exactPayload}`,
    );

    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (reply) => replies.push(reply as never));
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId,
        item: { type: "agentMessage", phase: "final_answer", text: "文档已更新" },
      },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: turnId, status: "completed" } },
    });
    await tick(10);
    expect(replies).toEqual([{ taskId: "dashboard-native-goal", text: "文档已更新" }]);
  });

  test("clientUserMessageId rebinds a task when a goal successor replaces the turn/start response id", async () => {
    await client.close();
    await app.stop();
    app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") {
          return respond({ result: {} });
        }
        if (msg.method === "thread/read") {
          return respond({ result: { thread: { status: { type: "active" }, turns: [] } } });
        }
        if (msg.method === "turn/start") {
          return respond({ result: { turn: { id: "turn_response_phantom" } } });
        }
      },
    });
    client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();

    const started: Array<{ taskId: string; turnId: string }> = [];
    const rebound: Array<{ taskId: string; fromTurnId: string; toTurnId: string }> = [];
    const replies: Array<{ taskId: string; text: string }> = [];
    const errors: Array<{ taskId: string; error: string }> = [];
    bridge.on("task_started", (event) => started.push(event as never));
    bridge.on("task_turn_rebound", (event) => rebound.push(event as never));
    bridge.on("task_reply", (event) => replies.push(event as never));
    bridge.on("task_error", (event) => errors.push(event as never));

    const result = await bridge.submitTask({ taskId: "goal-race", text: "answer me" });
    expect(result).toEqual({ started: true, turnId: "turn_response_phantom" });
    // Two turns are concurrently in progress. A positional/latest-turn
    // heuristic would bind the task to this first, wrong client id.
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: "turn_competing_wrong_client", status: "inProgress" } },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId: "turn_competing_wrong_client",
        item: { type: "userMessage", clientId: "anet:different-task" },
      },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: "turn_actual_successor", status: "inProgress" } },
    });
    // The response-id turn can report interrupted while the actual successor
    // is taking ownership. It must not fail the Hub task before identity is
    // confirmed by the echoed client id.
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_response_phantom", status: "interrupted" } },
    });
    await tick(10);
    expect(errors).toEqual([]);
    expect(replies).toEqual([]);

    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId: "turn_competing_wrong_client",
        item: { type: "agentMessage", phase: "final_answer", text: "wrong concurrent reply" },
      },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_competing_wrong_client", status: "completed" } },
    });
    await tick(10);
    expect(rebound).toEqual([]);
    expect(replies).toEqual([]);

    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId: "turn_actual_successor",
        item: { type: "userMessage", clientId: "anet:goal-race" },
      },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId: "turn_actual_successor",
        item: { type: "agentMessage", phase: "final_answer", text: "race-safe reply" },
      },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_actual_successor", status: "completed" } },
    });
    await tick(20);

    expect(started).toEqual([{ taskId: "goal-race", turnId: "turn_response_phantom", steered: false }]);
    expect(rebound).toEqual([{
      taskId: "goal-race",
      fromTurnId: "turn_response_phantom",
      toTurnId: "turn_actual_successor",
      clientUserMessageId: "anet:goal-race",
    }]);
    expect(errors).toEqual([]);
    expect(replies).toEqual([{ taskId: "goal-race", text: "race-safe reply" }]);
    expect(bridge.activeTurn()).toBeNull();
    expect(bridge.pendingTurnCount()).toBe(0);
  });

  test("client-id ownership observed before the RPC response wins without reversing task event order", async () => {
    await client.close();
    await app.stop();
    app = await startFakeApp({
      onRequest: (msg, respond, broadcast) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") {
          return respond({ result: {} });
        }
        if (msg.method === "turn/start") {
          broadcast({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              threadId: THREAD,
              turnId: "turn_actual_early",
              item: { type: "userMessage", clientId: "anet:early-race" },
            },
          });
          // The authoritative terminal arrives before turn/start returns and
          // therefore before task_started. It must be cached, then claimed
          // after the exact client id establishes ownership.
          broadcast({
            jsonrpc: "2.0",
            method: "item/completed",
            params: {
              threadId: THREAD,
              turnId: "turn_actual_early",
              item: { type: "agentMessage", phase: "final_answer", text: "early reply" },
            },
          });
          broadcast({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: { threadId: THREAD, turn: { id: "turn_actual_early", status: "completed" } },
          });
          setTimeout(() => respond({ result: { turn: { id: "turn_response_late" } } }), 5);
        }
      },
    });
    client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();

    const events: string[] = [];
    bridge.on("task_started", () => events.push("started"));
    bridge.on("task_reply", () => events.push("reply"));
    const result = await bridge.submitTask({ taskId: "early-race", text: "answer me" });
    expect(result).toEqual({ started: true, turnId: "turn_actual_early" });
    await tick(10);
    expect(events).toEqual(["started", "reply"]);
    expect(bridge.activeTurn()).toBeNull();
  });

  test("real bridge + runtime bounds a deferred terminal when exact client identity never arrives", async () => {
    await client.close();
    await app.stop();
    app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") {
          return respond({ result: {} });
        }
        if (msg.method === "thread/read") {
          return respond({ result: { thread: { status: { type: "active" }, turns: [] } } });
        }
        if (msg.method === "turn/start") {
          return respond({ result: { turn: { id: "turn_identity_phantom" } } });
        }
      },
    });
    client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();

    const thinking = codexAppServerThink(
      { bridge } as unknown as CodexAppServerRuntimeSession,
      {
        taskId: "identity-never-confirms-real-bridge",
        text: "must remain finite across both layers",
        timeoutMs: 25,
        queueTimeoutMs: 500,
        reconciliationIntervalMs: 0,
      },
    );
    while (!app.received.some((message) => (message as { method?: string }).method === "turn/start")) {
      await tick(1);
    }
    await tick(1);
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: "turn_competing_without_our_client_id", status: "inProgress" } },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_identity_phantom", status: "interrupted" } },
    });

    const observed = await Promise.race([
      thinking.then((result) => ({ kind: "result" as const, result })),
      new Promise<{ kind: "hung" }>((resolve) => setTimeout(() => resolve({ kind: "hung" }), 100)),
    ]);
    if (observed.kind === "hung") {
      bridge.emit("task_reply", {
        taskId: "identity-never-confirms-real-bridge",
        text: "mutation cleanup",
      });
      await thinking;
    }

    expect(observed.kind).toBe("result");
    if (observed.kind !== "result") return;
    expect(observed.result.failed).toBe(true);
    expect(observed.result.queued).toBe(false);
    expect(observed.result.replyText).toContain("开始处理后");
    expect(observed.result.replyText).not.toContain("在队列中等待");
    expect(bridge.pendingTurnCount()).toBe(1);
  });

  test("real bridge + runtime bounds an unresolved turn/start through the left-FIFO fallback", async () => {
    await client.close();
    await app.stop();
    app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") {
          return respond({ result: {} });
        }
        if (msg.method === "thread/read") {
          return respond({ result: { thread: { status: { type: "active" }, turns: [] } } });
        }
        if (msg.method === "turn/start") {
          // Simulate an accepted-or-lost RPC whose response never resolves and
          // whose userMessage clientId is never observed. The task has left
          // FIFO but cannot emit task_started, so #585's queue-deadline branch
          // must convert it to the bounded model-response timer.
          return;
        }
      },
    });
    client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();

    const thinking = codexAppServerThink(
      { bridge } as unknown as CodexAppServerRuntimeSession,
      {
        taskId: "turn-start-never-resolves-real-bridge",
        text: "must remain finite after leaving FIFO",
        timeoutMs: 25,
        queueTimeoutMs: 25,
        reconciliationIntervalMs: 0,
      },
    );
    const observed = await Promise.race([
      thinking.then((result) => ({ kind: "result" as const, result })),
      new Promise<{ kind: "hung" }>((resolve) => setTimeout(() => resolve({ kind: "hung" }), 100)),
    ]);
    if (observed.kind === "hung") {
      bridge.emit("task_reply", {
        taskId: "turn-start-never-resolves-real-bridge",
        text: "mutation cleanup",
      });
      await thinking;
    }

    expect(observed.kind).toBe("result");
    if (observed.kind !== "result") return;
    expect(observed.result.failed).toBe(true);
    expect(observed.result.queued).toBe(false);
    expect(observed.result.replyText).toContain("开始处理后");
    expect(observed.result.replyText).not.toContain("在队列中等待");
  });

  test("agentMessage/delta accumulates when server omits finalText", async () => {
    const turnId = await bridge.startTaskTurn({ taskId: "task_1", text: "hi" });
    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (r) => replies.push(r as never));
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: THREAD, turnId, delta: "hello " },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: THREAD, turnId, delta: "world" },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: turnId } },
    });
    await tick(10);
    expect(replies).toEqual([{ taskId: "task_1", text: "hello world" }]);
  });

  test("turn/completed for a HUMAN-TUI-initiated turn is dropped (§7.5)", async () => {
    // No startTaskTurn — bridge has no pending turns.
    const replies: unknown[] = [];
    const drops: unknown[] = [];
    bridge.on("task_reply", (r) => replies.push(r));
    bridge.on("unowned_turn_drop", (d) => drops.push(d));
    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: "turn_human_only", item: { type: "agentMessage", phase: "final_answer", text: "human turn text" } } });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_human_only" } },
    });
    await tick(10);
    expect(replies).toHaveLength(0);
    expect(drops).toHaveLength(1);
  });

  test("events for a DIFFERENT thread are dropped (defense in depth)", async () => {
    const drops: unknown[] = [];
    bridge.on("cross_thread_drop", (d) => drops.push(d));
    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "OTHER_THREAD", turnId: "whatever", item: { type: "agentMessage", phase: "final_answer", text: "nope" } } });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "OTHER_THREAD", turn: { id: "whatever" } },
    });
    await tick(10);
    expect(drops).toHaveLength(1);
  });

  test("startTaskTurn refuses a second task while one is active", async () => {
    await bridge.startTaskTurn({ taskId: "task_a", text: "first" });
    let caught: Error | null = null;
    try {
      await bridge.startTaskTurn({ taskId: "task_b", text: "second" });
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain("active");
  });

  test("turn/completed with an error field fires task_error, NOT task_reply", async () => {
    const turnId = await bridge.startTaskTurn({ taskId: "task_1", text: "hi" });
    const replies: unknown[] = [];
    const errors: Array<{ taskId: string; error: string }> = [];
    bridge.on("task_reply", (r) => replies.push(r));
    bridge.on("task_error", (e) => errors.push(e as never));
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId,
        item: { type: "userMessage", clientId: "anet:task_1" },
      },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: turnId, error: { message: "model unavailable" } } },
    });
    await tick(10);
    expect(replies).toHaveLength(0);
    expect(errors).toEqual([{ taskId: "task_1", error: "model unavailable" }]);
    expect(bridge.currentStatus()).toBe("idle");
  });

  test("turn/completed with interrupted status cannot become a successful reply", async () => {
    const turnId = await bridge.startTaskTurn({ taskId: "task_interrupted", text: "hi" });
    const replies: unknown[] = [];
    const errors: Array<{ taskId: string; error: string }> = [];
    bridge.on("task_reply", (r) => replies.push(r));
    bridge.on("task_error", (e) => errors.push(e as never));
    app.broadcast({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId,
        item: { type: "userMessage", clientId: "anet:task_interrupted" },
      },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: turnId, status: "interrupted" } },
    });
    await tick(10);
    expect(replies).toHaveLength(0);
    expect(errors).toEqual([{
      taskId: "task_interrupted",
      error: "Codex turn was interrupted without an error message",
      interrupted: true,
      partialReplyText: "",
    }]);
  });

  test("#5937 forwards account/rateLimits/updated server notifications as rate_limits_updated", async () => {
    const received: unknown[] = [];
    bridge.on("rate_limits_updated", (params) => received.push(params));
    const payload = {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 31, windowDurationMins: 300, resetsAt: 1_797_174_000 },
        secondary: { usedPercent: 62, windowDurationMins: 10080, resetsAt: 1_797_724_800 },
      },
    };
    app.broadcast({
      jsonrpc: "2.0",
      method: "account/rateLimits/updated",
      params: payload,
    });
    await tick(10);
    expect(received).toEqual([payload]);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Approval / waiting_human (§7.6)
// ────────────────────────────────────────────────────────────────────────────

describe("owned headless approvals (#6381)", () => {
  async function exercise(mode: "new" | "resume" | "old-api" | "restricted" | "managed" | "removed") {
    const app = await startFakeApp({
      legacyHistoryApi: mode === "old-api",
      onRequest(msg, respond) {
        if (msg.method === "config/read") return respond({ result: { config: { sandbox_mode: "read-only" } } });
        if (msg.method === "turn/start") return respond({ result: { turn: { id: "mine" } } });
        if (msg.method === "initialize") return respond({ result: {} });
        respond({ result: {
          thread: { id: THREAD },
          approvalPolicy: "never", sandbox: { type: mode === "managed" ? "readOnly" : "dangerFullAccess" },
        } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    const bridge = new CodexAppServerBridge({
      client, threadId: mode === "new" ? "" : THREAD,
      ownedPolicy: resolveOwnedCodexPolicy(mode === "removed" ? {} : { dangerouslySkipPermissions: mode !== "restricted" }),
      turnOverrides: () => ({ effort: "xhigh", model: "test-model" }),
    });
    try {
      await client.connect();
      await bridge.bootstrap();
      await bridge.startTaskTurn({ taskId: "headless", text: "copy file" });
      const sent = app.received as any[];
      const threads = sent.filter(m => m.method === "thread/start" || m.method === "thread/resume");
      expect(threads.length).toBe(mode === "old-api" ? 2 : 1);
      for (const { method, params } of threads) {
        expect(method).toBe(mode === "new" ? "thread/start" : "thread/resume");
        if (mode !== "new") expect(params.threadId).toBe(THREAD);
        if (mode === "restricted") expect(params).toMatchObject({ approvalPolicy: "on-request", sandbox: "read-only" });
        else if (mode !== "removed") expect(params).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
      }
      const turn = sent.find(m => m.method === "turn/start").params;
      expect(turn).toMatchObject({ threadId: THREAD, model: "test-model", effort: "xhigh" });
      if (mode === "restricted" || mode === "removed") expect(turn).toMatchObject({ approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } });
      else expect(turn).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
      const params = { threadId: THREAD, turnId: "mine", itemId: "it" };
      const request = (id: number | string, method: string, extra: object = {}) =>
        app.broadcast({ id, method, params: { ...params, ...extra } });
      const command = "item/commandExecution/requestApproval";
      request("cmd", command, { kind: "command" });
      request(201, "item/fileChange/requestApproval");
      request(202, command, { turnId: "someone-else" });
      request(203, command, { threadId: "other" });
      request(204, command, { kind: "humanCommand" });
      request(205, command, { availableDecisions: ["decline", "cancel"] });
      request(206, "item/permissions/requestApproval", { permissions: { fileSystem: { write: ["/out"] }, other: true } });
      request(207, "mcpServer/elicitation/request");
      request(208, "execCommandApproval");
      request(210, "item/tool/requestApproval");
      request(211, "item/tool/requestUserInput");
      request(209, command, { networkApprovalContext: { host: "example.org" } });
      const reply = (id: number | string) => sent.find(m => !m.method && m.id === id)?.result;
      for (let i = 0; i < 50 && !reply(209); i++) await tick(5);
      expect(sent.find(m => m.id === 210).error.message).toContain("headless");
      expect(reply(211)).toEqual({ answers: {} });
      const allow = mode !== "restricted" && mode !== "managed" && mode !== "removed";
      for (const id of ["cmd", 201]) expect(reply(id)).toEqual({ decision: allow ? "accept" : "decline" });
      for (const id of [202, 203, 204, 205, 209]) expect(reply(id)).toEqual({ decision: "decline" });
      expect(reply(206)).toEqual({ permissions: allow ? { fileSystem: { write: ["/out"] } } : {}, scope: "turn" });
      expect(reply(207).action).toBe("decline");
      expect(reply(208).decision.denied.rejection).toContain("headless");
      expect(bridge.currentStatus()).toBe("working");
    } finally {
      await client.close().catch(() => {});
      await app.stop();
    }
  }
  test("an active writer preserves the original thread and gives an actionable failure", async () => {
    const app = await startFakeApp({
      onRequest(msg, respond) {
        if (msg.method === "thread/resume") return respond({ error: { code: -32600, message: "already has an active writer" } });
        respond({ result: {} });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    try {
      await client.connect();
      const bridge = new CodexAppServerBridge({ client, threadId: THREAD, ownedPolicy: resolveOwnedCodexPolicy({}) });
      await expect(bridge.bootstrap()).rejects.toThrow("Close the previous app-server");
      expect(bridge.getThreadId()).toBe(THREAD);
      expect(app.received.some((m: any) => m.method === "thread/start")).toBe(false);
    } finally {
      await client.close().catch(() => {});
      await app.stop();
    }
  });
  test("new and resumed threads carry policy through normal and legacy wire paths", async () => {
    await exercise("new");
    await exercise("resume");
    await exercise("old-api");
  });
  test("no explicit opt-in or no server confirmation immediately declines exceptions", async () => {
    await exercise("restricted");
    await exercise("managed");
    await exercise("removed");
  });
});

describe("CodexAppServerBridge — approvals (waiting_human) §7.6", () => {
  let app: FakeApp;
  let client: CodexAppServerClient;
  let bridge: CodexAppServerBridge;

  beforeEach(async () => {
    app = await startFakeApp();
    client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
  });
  afterEach(async () => {
    await client.close().catch(() => undefined);
    await app.stop();
  });

  test("reverse-request approval records waiting_human and sends NO response", async () => {
    await bridge.startTaskTurn({ taskId: "task_1", text: "run tests" });
    const initialSentCount = app.received.length;
    const waits: unknown[] = [];
    bridge.on("waiting_human", (w) => waits.push(w));

    app.broadcast({
      jsonrpc: "2.0",
      id: 501,
      method: "item/tool/requestApproval",
      params: { toolName: "shell", command: "rm -rf /" },
    });
    await tick(10);

    // Bridge records
    expect(waits).toHaveLength(1);
    expect(bridge.isWaitingHuman()).toBe(true);
    expect(bridge.currentStatus()).toBe("waiting_human");

    // The critical anti-regression: bridge sent NOTHING back to the server
    // during the approval window. That is what routes the decision to the
    // human TUI (which is the second client).
    expect(app.received.length).toBe(initialSentCount);
  });

  test("serverRequest/resolved clears waiting_human and status recovers", async () => {
    await bridge.startTaskTurn({ taskId: "task_1", text: "…" });
    app.broadcast({
      jsonrpc: "2.0",
      id: 700,
      method: "item/tool/requestApproval",
      params: {},
    });
    await tick(10);
    expect(bridge.currentStatus()).toBe("waiting_human");

    app.broadcast({
      jsonrpc: "2.0",
      method: "serverRequest/resolved",
      params: { reverseRequestId: 700 },
    });
    await tick(10);
    expect(bridge.isWaitingHuman()).toBe(false);
    expect(bridge.currentStatus()).toBe("working");
  });

  test("multiple concurrent approvals: bridge stays waiting_human until all resolve", async () => {
    await bridge.startTaskTurn({ taskId: "task_1", text: "…" });
    app.broadcast({ jsonrpc: "2.0", id: 800, method: "item/tool/requestApproval", params: {} });
    app.broadcast({ jsonrpc: "2.0", id: 801, method: "item/tool/requestUserInput", params: {} });
    await tick(10);
    expect(bridge.currentStatus()).toBe("waiting_human");

    app.broadcast({
      jsonrpc: "2.0",
      method: "serverRequest/resolved",
      params: { reverseRequestId: 800 },
    });
    await tick(10);
    expect(bridge.currentStatus()).toBe("waiting_human"); // still one open

    app.broadcast({
      jsonrpc: "2.0",
      method: "serverRequest/resolved",
      params: { reverseRequestId: 801 },
    });
    await tick(10);
    expect(bridge.currentStatus()).toBe("working");
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Race: two bridges (or a bridge + a TUI) sharing one server (§6.1, §6.3)
// ────────────────────────────────────────────────────────────────────────────

describe("CodexAppServerBridge — two-client race for idle", () => {
  test("only one bridge wins turn/start; the other observes and does not reply", async () => {
    let firstStartAnswered = false;
    // Server policy: only one turn per thread at a time. Second concurrent
    // turn/start gets an error until the first turn/completed is broadcast.
    let activeTurn: string | null = null;
    const app = await startFakeApp({
      onRequest: (msg, respond, _broadcast) => {
        if (msg.method === "initialize") return respond({ result: {} });
        if (msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/start") {
          if (activeTurn) {
            return respond({
              error: { code: -32010, message: "thread busy" },
            });
          }
          const turnId = `turn_${msg.id}`;
          activeTurn = turnId;
          firstStartAnswered = true;
          return respond({ result: { turnId } });
        }
      },
    });

    const clientA = new CodexAppServerClient({ url: app.url });
    const clientB = new CodexAppServerClient({ url: app.url });
    await clientA.connect();
    await clientB.connect();
    const bridgeA = new CodexAppServerBridge({ client: clientA, threadId: THREAD, bridgeLabel: "A" });
    const bridgeB = new CodexAppServerBridge({ client: clientB, threadId: THREAD, bridgeLabel: "B" });
    await bridgeA.bootstrap();
    await bridgeB.bootstrap();

    // Both bridges try to grab the thread at the same time.
    const results = await Promise.allSettled([
      bridgeA.startTaskTurn({ taskId: "task_A", text: "A" }),
      bridgeB.startTaskTurn({ taskId: "task_B", text: "B" }),
    ]);
    const wins = results.filter((r) => r.status === "fulfilled").length;
    const losses = results.filter((r) => r.status === "rejected").length;
    expect(wins).toBe(1);
    expect(losses).toBe(1);
    expect(firstStartAnswered).toBe(true);

    // Now broadcast completion for whichever turn the server assigned.
    const winningTurnId = activeTurn!;
    const repliesA: Array<{ taskId: string }> = [];
    const repliesB: Array<{ taskId: string }> = [];
    bridgeA.on("task_reply", (r) => repliesA.push(r as never));
    bridgeB.on("task_reply", (r) => repliesB.push(r as never));

    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: winningTurnId, item: { type: "agentMessage", phase: "final_answer", text: "shared reply" } } });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: winningTurnId } },
    });
    await tick(15);

    // Exactly one bridge should attribute the reply to its own task.
    const totalReplies = repliesA.length + repliesB.length;
    expect(totalReplies).toBe(1);

    await clientA.close();
    await clientB.close();
    await app.stop();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function tick(ms = 5): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ────────────────────────────────────────────────────────────────────────────
// Dashboard → active human TUI turn steering.
// ────────────────────────────────────────────────────────────────────────────

describe("CodexAppServerBridge — authenticated Dashboard steering", () => {
  test("reconnect recovers an active human turn and keeps it steerable", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "thread/read") return respond({ result: { thread: {
          status: { type: "active", activeFlags: [] },
          turns: [{ id: "human-before-restart", status: "inProgress", items: [{ type: "userMessage", content: [{ type: "text", text: "human prompt" }] }] }],
        } } });
        if (msg.method === "turn/steer") return respond({ result: { turnId: "human-before-restart" } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    expect(await bridge.recoverSharedActiveTurn()).toEqual({ turnId: "human-before-restart", steerable: true });
    expect(await bridge.submitTask({ taskId: "dash-after-restart", text: "follow up", steerIfExternalTurn: true }))
      .toEqual({ started: true, turnId: "human-before-restart", steered: true });
    expect(app.received.filter((entry) => (entry as any).method === "turn/steer")).toHaveLength(1);
    await client.close();
    await app.stop();
  });

  test("reconnect provenance keeps an orphaned network turn FIFO-only", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "thread/read") return respond({ result: { thread: {
          status: { type: "active", activeFlags: [] },
          turns: [{ id: "network-before-restart", status: "inProgress", items: [{ type: "userMessage", content: [{ type: "text", text: "[Agent Network/task=old] work" }] }] }],
        } } });
        if (msg.method === "turn/start") return respond({ result: { turnId: "after-orphan" } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    expect(await bridge.recoverSharedActiveTurn()).toEqual({ turnId: "network-before-restart", steerable: false });
    expect((await bridge.submitTask({ taskId: "dash-not-mixed", text: "do not steer", steerIfExternalTurn: true })).started).toBe(false);
    expect(app.received.filter((entry) => (entry as any).method === "turn/steer")).toHaveLength(0);
    expect(bridge.queueDepth()).toBe(1);
    app.broadcast({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: THREAD, turn: { id: "network-before-restart", status: "completed" } } });
    await tick(20);
    expect(app.received.filter((entry) => (entry as any).method === "turn/start")).toHaveLength(1);
    await client.close();
    await app.stop();
  });

  test("reconnect provenance ignores leading whitespace before the network prefix", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "thread/read") return respond({ result: { thread: {
          status: { type: "active", activeFlags: [] },
          turns: [{ id: "spaced-network-before-restart", status: "inProgress", items: [{ type: "userMessage", content: [{ type: "text", text: "  \n[Agent Network/task=old] work" }] }] }],
        } } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    expect(await bridge.recoverSharedActiveTurn()).toEqual({ turnId: "spaced-network-before-restart", steerable: false });
    expect((await bridge.submitTask({ taskId: "dash-spaced-network", text: "queue safely", steerIfExternalTurn: true })).started).toBe(false);
    expect(app.received.filter((entry) => (entry as any).method === "turn/steer")).toHaveLength(0);
    await client.close();
    await app.stop();
  });

  test("reconnect stays FIFO-only when real-wire active history omits userMessage", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "thread/read") return respond({ result: { thread: {
          status: { type: "active", activeFlags: [] },
          turns: [{ id: "unknown-before-restart", status: "inProgress", items: [{ type: "agentMessage", text: "partial" }] }],
        } } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    expect(await bridge.recoverSharedActiveTurn()).toEqual({ turnId: "unknown-before-restart", steerable: false });
    expect((await bridge.submitTask({ taskId: "dash-unknown", text: "queue safely", steerIfExternalTurn: true })).started).toBe(false);
    expect(app.received.filter((entry) => (entry as any).method === "turn/steer")).toHaveLength(0);
    await client.close();
    await app.stop();
  });

  test("uses exact turn/steer contract and maps the human turn final answer", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/steer") {
          const expected = (msg.params as { expectedTurnId?: string })?.expectedTurnId;
          return respond({ result: { turnId: expected } });
        }
        if (msg.method === "turn/start") return respond({ result: { turnId: "must-not-start" } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    app.broadcast({ jsonrpc: "2.0", method: "turn/started", params: { threadId: THREAD, turn: { id: "human-1", status: "inProgress" } } });
    await tick(10);

    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (event) => replies.push(event as never));
    const started: unknown[] = [];
    bridge.on("task_started", (event) => started.push(event));
    const submitted = await bridge.submitTask({
      taskId: "dash-1",
      text: "第二条消息",
      from: "admin",
      steerIfExternalTurn: true,
    });
    expect(submitted).toEqual({ started: true, turnId: "human-1", steered: true });
    expect(started).toEqual([{ taskId: "dash-1", turnId: "human-1", steered: true }]);
    const steer = app.received.find((entry) => (entry as { method?: string }).method === "turn/steer") as any;
    expect(steer.params).toEqual({
      threadId: THREAD,
      expectedTurnId: "human-1",
      input: [{ type: "text", text: "[Agent Network/from=admin/task=dash-1] 第二条消息" }],
    });
    expect(app.received.filter((entry) => (entry as any).method === "turn/start")).toHaveLength(0);

    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: "human-1", item: { type: "agentMessage", phase: "final_answer", text: "收到并处理" } } });
    app.broadcast({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: THREAD, turn: { id: "human-1", status: "completed" } } });
    await tick(10);
    expect(replies).toEqual([{ taskId: "dash-1", text: "收到并处理" }]);
    await client.close();
    await app.stop();
  });

  // #521: emitSteeredTask carries its own copy of the "interrupted is not a
  // reply" mapping (finishOwnedTurn has the other). Before this test nothing
  // drove a steered turn to `interrupted`, so deleting that branch left every
  // test green and the Dashboard row would close as a successful reply holding
  // whatever partial text the human turn had streamed.
  test("an interrupted human turn surfaces the steered Dashboard row as an error, not a reply", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/steer") return respond({ result: { turnId: (msg.params as any).expectedTurnId } });
        if (msg.method === "turn/start") return respond({ result: { turnId: "must-not-start" } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    app.broadcast({ jsonrpc: "2.0", method: "turn/started", params: { threadId: THREAD, turn: { id: "human-int", status: "inProgress" } } });
    await tick(10);

    const replies: Array<{ taskId: string; text: string }> = [];
    const errors: Array<{ taskId: string; error: string }> = [];
    bridge.on("task_reply", (event) => replies.push(event as never));
    bridge.on("task_error", (event) => errors.push(event as never));
    expect(await bridge.submitTask({ taskId: "dash-int", text: "stop halfway", steerIfExternalTurn: true }))
      .toEqual({ started: true, turnId: "human-int", steered: true });

    // Partial text streamed before the interrupt must not become the reply.
    app.broadcast({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: THREAD, turnId: "human-int", delta: "half an answ" } });
    app.broadcast({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: THREAD, turn: { id: "human-int", status: "interrupted" } } });
    await tick(10);
    expect(replies).toEqual([]);
    expect(errors).toEqual([{ taskId: "dash-int", error: "Codex turn was interrupted without an error message" }]);
    await client.close();
    await app.stop();
  });

  test("multiple Dashboard rows steer one human turn while ordinary agent work stays queued", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/steer") return respond({ result: { turnId: (msg.params as any).expectedTurnId } });
        if (msg.method === "turn/start") return respond({ result: { turnId: "agent-after-human" } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    app.broadcast({ jsonrpc: "2.0", method: "turn/started", params: { threadId: THREAD, turn: { id: "human-many" } } });
    await tick(10);

    await Promise.all([
      bridge.submitTask({ taskId: "dash-a", text: "A", steerIfExternalTurn: true }),
      bridge.submitTask({ taskId: "dash-b", text: "B", steerIfExternalTurn: true }),
      bridge.submitTask({ taskId: "node-c", text: "C", from: "node" }),
    ]);
    expect(app.received.filter((entry) => (entry as any).method === "turn/steer")).toHaveLength(2);
    expect(bridge.queueDepth()).toBe(1);
    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (event) => replies.push(event as never));
    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: "human-many", item: { type: "agentMessage", phase: "final_answer", text: "shared" } } });
    app.broadcast({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: THREAD, turn: { id: "human-many", status: "completed" } } });
    await tick(20);
    expect(replies).toEqual([
      { taskId: "dash-a", text: "shared" },
      { taskId: "dash-b", text: "shared" },
    ]);
    expect(app.received.filter((entry) => (entry as any).method === "turn/start")).toHaveLength(1);
    await client.close();
    await app.stop();
  });

  test("steer mismatch fails closed and preserves the task in the normal FIFO", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/steer") return respond({ result: { turnId: "wrong-turn" } });
        if (msg.method === "turn/start") return respond({ result: { turnId: "recovered-turn" } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    app.broadcast({ jsonrpc: "2.0", method: "turn/started", params: { threadId: THREAD, turn: { id: "human-race" } } });
    await tick(10);
    const result = await bridge.submitTask({ taskId: "dash-race", text: "keep me", steerIfExternalTurn: true });
    expect(result.started).toBe(false);
    await tick(20);
    expect(app.received.filter((entry) => (entry as any).method === "turn/start")).toHaveLength(1);
    expect(bridge.pendingTurnCount()).toBe(1);
    await client.close();
    await app.stop();
  });

  test("turn completion cannot attribute a task before turn/steer acceptance", async () => {
    let answerSteer!: () => void;
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/steer") answerSteer = () => respond({ result: { turnId: "human-accept-race" } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    app.broadcast({ jsonrpc: "2.0", method: "turn/started", params: { threadId: THREAD, turn: { id: "human-accept-race" } } });
    await tick(10);
    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (event) => replies.push(event as never));
    const submission = bridge.submitTask({ taskId: "dash-accept-race", text: "late ack", steerIfExternalTurn: true });
    await tick(10);
    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: "human-accept-race", item: { type: "agentMessage", phase: "final_answer", text: "accepted answer" } } });
    app.broadcast({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: THREAD, turn: { id: "human-accept-race", status: "completed" } } });
    await tick(10);
    expect(replies).toHaveLength(0);
    answerSteer();
    await submission;
    expect(replies).toEqual([{ taskId: "dash-accept-race", text: "accepted answer" }]);
    await client.close();
    await app.stop();
  });

  test("reconciliation recovers a missed human turn completion and exact steered reply", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/steer") return respond({ result: { turnId: "human-missed" } });
        if (msg.method === "thread/read" && (msg.params as any).includeTurns === false) {
          return respond({ result: { thread: { status: "idle" } } });
        }
        if (msg.method === "thread/read") return respond({ result: { thread: { turns: [{ id: "human-missed", status: "completed", items: [{ type: "agentMessage", phase: "final_answer", text: "history answer" }] }] } } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    app.broadcast({ jsonrpc: "2.0", method: "turn/started", params: { threadId: THREAD, turn: { id: "human-missed" } } });
    await tick(10);
    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (event) => replies.push(event as never));
    await bridge.submitTask({ taskId: "dash-missed", text: "recover", steerIfExternalTurn: true });
    expect(await bridge.reconcileActiveTurn()).toEqual({ recovered: true, turnId: "human-missed", status: "completed" });
    expect(replies).toEqual([{ taskId: "dash-missed", text: "history answer" }]);
    await client.close();
    await app.stop();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 通信龙 additions — synchronous claim race fix + submitTask FIFO queue.
// ────────────────────────────────────────────────────────────────────────────

describe("CodexAppServerBridge — sync claim + FIFO queue (通信龙)", () => {
  test("concurrent startTaskTurn: exactly ONE turn/start reaches the server even with a slow response", async () => {
    let turnStartCount = 0;
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize") return respond({ result: {} });
        if (msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/start") {
          turnStartCount++;
          // Slow server: respond after 50ms so the pre-response race window
          // (the original bug) is wide open.
          setTimeout(() => respond({ result: { turn: { id: "turn_slow_1" } } }), 50);
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();

    const results = await Promise.allSettled([
      bridge.startTaskTurn({ taskId: "t-race-1", text: "one" }),
      bridge.startTaskTurn({ taskId: "t-race-2", text: "two" }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect(turnStartCount).toBe(1); // the load-bearing assertion: server saw ONE start
    await client.close();
    await app.stop();
  });

  test("submitTask queues the second task and drains it after turn/completed (order preserved)", async () => {
    let seq = 0;
    const turnStartTaskIds: string[] = [];
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize") return respond({ result: {} });
        if (msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/start") {
          seq++;
          const clientUserMessageId = (msg.params as any)?.clientUserMessageId as string;
          turnStartTaskIds.push(clientUserMessageId.replace(/^anet:/, ""));
          respond({ result: { turn: { id: `turn_q_${seq}` } } });
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();

    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (r) => replies.push(r as { taskId: string; text: string }));
    const queued: string[] = [];
    bridge.on("task_queued", (q) => queued.push((q as { taskId: string }).taskId));
    const started: Array<{ taskId: string; turnId: string; steered: boolean }> = [];
    bridge.on("task_started", (event) => started.push(event as never));

    const r1 = await bridge.submitTask({ taskId: "t-q-1", text: "first" });
    const r2 = await bridge.submitTask({ taskId: "t-q-2", text: "second" });
    expect(r1.started).toBe(true);
    expect(r2.started).toBe(false);
    expect(queued).toEqual(["t-q-2"]);
    expect(bridge.queueDepth()).toBe(1);
    // Wire gate: B is admitted into bridge FIFO, but no second turn/start is
    // emitted while A is active.
    expect(turnStartTaskIds).toEqual(["t-q-1"]);
    expect(started).toEqual([{ taskId: "t-q-1", turnId: "turn_q_1", steered: false }]);

    // Complete turn 1 → bridge should auto-drain and start turn 2.
    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: "turn_q_1", item: { type: "agentMessage", phase: "final_answer", text: "answer-1" } } });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_q_1" } },
    });
    // Wait for the drain's turn/start round-trip.
    await new Promise((r) => setTimeout(r, 80));
    expect(bridge.queueDepth()).toBe(0);
    expect(bridge.activeTurn()).toBe("turn_q_2");
    expect(turnStartTaskIds).toEqual(["t-q-1", "t-q-2"]);
    expect(started).toEqual([
      { taskId: "t-q-1", turnId: "turn_q_1", steered: false },
      { taskId: "t-q-2", turnId: "turn_q_2", steered: false },
    ]);

    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: "turn_q_2", item: { type: "agentMessage", phase: "final_answer", text: "answer-2" } } });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_q_2" } },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(replies.map((r) => r.taskId)).toEqual(["t-q-1", "t-q-2"]);
    expect(replies.map((r) => r.text)).toEqual(["answer-1", "answer-2"]);
    expect(bridge.currentStatus()).toBe("idle");
    await client.close();
    await app.stop();
  });

  test("cancelQueuedTask removes only the named FIFO row before it can execute", async () => {
    const startedTaskIds: string[] = [];
    let seq = 0;
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/start") {
          const clientId = String((msg.params as { clientUserMessageId?: string })?.clientUserMessageId ?? "");
          startedTaskIds.push(clientId.replace(/^anet:/, ""));
          return respond({ result: { turn: { id: `turn_cancel_${++seq}` } } });
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();

    await bridge.submitTask({ taskId: "cancel-active", text: "first" });
    await bridge.submitTask({ taskId: "cancel-me", text: "must never execute" });
    await bridge.submitTask({ taskId: "cancel-survivor", text: "third" });
    expect(bridge.queueDepth()).toBe(2);
    expect(bridge.cancelQueuedTask("missing-task")).toBe(false);
    expect(bridge.cancelQueuedTask("cancel-me")).toBe(true);
    expect(bridge.queueDepth()).toBe(1);

    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_cancel_1", status: "completed" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(startedTaskIds).toEqual(["cancel-active", "cancel-survivor"]);
    expect(bridge.activeTurn()).toBe("turn_cancel_2");
    await client.close();
    await app.stop();
  });

  test("thread/read recovers a completed owned turn while a successor keeps the thread active", async () => {
    let seq = 0;
    let firstTurnIsPersistedComplete = false;
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize") return respond({ result: {} });
        if (msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/start") {
          seq++;
          return respond({ result: { turn: { id: `turn_reconcile_${seq}` } } });
        }
        if (msg.method === "thread/read") {
          const includeTurns = (msg.params as { includeTurns?: boolean } | undefined)?.includeTurns;
          return respond({
            result: {
              thread: {
                id: THREAD,
                // Production UAT: the exact owned turn completed, but a new
                // TUI/goal turn started without an idle polling gap. Aggregate
                // thread status therefore stays active throughout.
                status: { type: "active" },
                turns: includeTurns && firstTurnIsPersistedComplete
                  ? [{
                      id: "turn_reconcile_1",
                      status: "completed",
                      items: [{
                        type: "agentMessage",
                        phase: "final_answer",
                        text: "recovered-answer-1",
                      }],
                    }]
                  : undefined,
              },
            },
          });
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (reply) => replies.push(reply as { taskId: string; text: string }));

    await bridge.submitTask({ taskId: "t-reconcile-1", text: "first" });
    await bridge.submitTask({ taskId: "t-reconcile-2", text: "second" });
    expect(bridge.activeTurn()).toBe("turn_reconcile_1");
    expect(bridge.queueDepth()).toBe(1);

    // No turn/completed notification is broadcast. A non-terminal persisted
    // status must not release the local claim.
    expect(await bridge.reconcileActiveTurn()).toEqual({
      recovered: false,
      turnId: "turn_reconcile_1",
      status: "active",
    });
    expect(bridge.activeTurn()).toBe("turn_reconcile_1");
    expect(bridge.queueDepth()).toBe(1);

    // Production failure shape: the exact owned turn is terminal, its
    // turn/completed frame is lost, and a successor starts immediately so the
    // aggregate thread never becomes idle. The successor notification forces
    // one exact-history reconciliation.
    firstTurnIsPersistedComplete = true;
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: THREAD, turn: { id: "human-successor" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(replies).toEqual([{ taskId: "t-reconcile-1", text: "recovered-answer-1" }]);
    expect(bridge.queueDepth()).toBe(1);
    expect(bridge.activeTurn()).toBeNull();
    expect(app.received.filter((entry) => (entry as { method?: string }).method === "turn/start")).toHaveLength(1);

    // Recovery must not start queued task 2 while the successor is active.
    // Its terminal event is the next legitimate FIFO drain edge.
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "human-successor", status: "completed" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(bridge.queueDepth()).toBe(0);
    expect(bridge.activeTurn()).toBe("turn_reconcile_2");
    expect(app.received.filter((entry) => (entry as { method?: string }).method === "turn/start")).toHaveLength(2);

    await client.close();
    await app.stop();
  });

  test("thread/read uses clientUserMessageId to recover a replacement turn when all live item events were lost", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") {
          return respond({ result: {} });
        }
        if (msg.method === "turn/start") {
          return respond({ result: { turn: { id: "turn_history_phantom" } } });
        }
        if (msg.method === "thread/read" && !(msg.params as { includeTurns?: boolean })?.includeTurns) {
          return respond({ result: { thread: { status: { type: "active" } } } });
        }
        if (msg.method === "thread/read") {
          return respond({
            result: {
              thread: {
                status: { type: "active" },
                turns: [{
                  id: "turn_history_actual",
                  status: "completed",
                  items: [
                    { type: "userMessage", clientId: "anet:history-race" },
                    { type: "agentMessage", phase: "final_answer", text: "history rebound reply" },
                  ],
                }],
              },
            },
          });
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (event) => replies.push(event as never));

    await bridge.submitTask({ taskId: "history-race", text: "first" });
    expect(await bridge.reconcileActiveTurn(true)).toEqual({
      recovered: true,
      turnId: "turn_history_actual",
      status: "completed",
    });
    expect(replies).toEqual([{ taskId: "history-race", text: "history rebound reply" }]);
    expect(bridge.activeTurn()).toBeNull();
    expect(bridge.pendingTurnCount()).toBe(0);
    await client.close();
    await app.stop();
  });

  test("slow full-history fallback recovers when both terminal and successor notifications are lost", async () => {
    let persistedComplete = false;
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/start") return respond({ result: { turn: { id: "turn_double_loss" } } });
        if (msg.method === "thread/read") {
          const includeTurns = (msg.params as { includeTurns?: boolean } | undefined)?.includeTurns;
          return respond({ result: { thread: {
            status: { type: "active" },
            turns: includeTurns && persistedComplete ? [{
              id: "turn_double_loss",
              status: "completed",
              items: [{ type: "agentMessage", phase: "final_answer", text: "fallback-answer" }],
            }] : undefined,
          } } });
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({
      client,
      threadId: THREAD,
      // Test seam: make the production 60s slow fallback due immediately.
      fullHistoryReconciliationIntervalMs: 0,
    });
    await bridge.bootstrap();
    const replies: Array<{ taskId: string; text: string }> = [];
    bridge.on("task_reply", (reply) => replies.push(reply as never));
    await bridge.submitTask({ taskId: "t-double-loss", text: "recover without frames" });

    persistedComplete = true;
    expect(await bridge.reconcileActiveTurn()).toEqual({
      recovered: true,
      turnId: "turn_double_loss",
      status: "completed",
    });
    expect(replies).toEqual([{ taskId: "t-double-loss", text: "fallback-answer" }]);
    // One metadata read, then one bounded page — never a full-history read.
    expect(app.received.filter((entry) => (entry as { method?: string }).method === "thread/read")).toHaveLength(1);
    expect(app.received.filter((entry) => (entry as { method?: string }).method === "thread/turns/list")).toHaveLength(1);
    await client.close();
    await app.stop();
  });

  test("full history never attributes a different completed turn to the owned task", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/start") return respond({ result: { turn: { id: "turn_exact_owner" } } });
        if (msg.method === "thread/read") {
          const includeTurns = (msg.params as { includeTurns?: boolean } | undefined)?.includeTurns;
          return respond({ result: { thread: {
            status: { type: "active" },
            turns: includeTurns ? [{
              id: "different_completed_turn",
              status: "completed",
              items: [{ type: "agentMessage", phase: "final_answer", text: "must-not-leak" }],
            }] : undefined,
          } } });
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({
      client,
      threadId: THREAD,
      fullHistoryReconciliationIntervalMs: 0,
    });
    await bridge.bootstrap();
    const replies: unknown[] = [];
    bridge.on("task_reply", (reply) => replies.push(reply));
    await bridge.submitTask({ taskId: "t-exact-owner", text: "do not steal another turn" });

    expect(await bridge.reconcileActiveTurn()).toEqual({
      recovered: false,
      turnId: "turn_exact_owner",
      status: "active",
    });
    expect(replies).toHaveLength(0);
    expect(bridge.activeTurn()).toBe("turn_exact_owner");
    await client.close();
    await app.stop();
  });

  test("thread/read never recovers an interrupted turn as success", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize") return respond({ result: {} });
        if (msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/start") {
          return respond({ result: { turn: { id: "turn_reconcile_interrupted" } } });
        }
        if (msg.method === "thread/read") {
          const includeTurns = (msg.params as { includeTurns?: boolean } | undefined)?.includeTurns;
          return respond({
            result: {
              thread: {
                id: THREAD,
                status: { type: "idle" },
                turns: includeTurns ? [{
                  id: "turn_reconcile_interrupted",
                  status: "interrupted",
                  items: [{ type: "agentMessage", phase: "final_answer", text: "partial text" }],
                }] : undefined,
              },
            },
          });
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    const replies: unknown[] = [];
    const errors: Array<{ taskId: string; error: string }> = [];
    bridge.on("task_reply", (reply) => replies.push(reply));
    bridge.on("task_error", (error) => errors.push(error as never));

    await bridge.submitTask({ taskId: "t-reconcile-interrupted", text: "first" });
    expect(await bridge.reconcileActiveTurn()).toEqual({
      recovered: true,
      turnId: "turn_reconcile_interrupted",
      status: "interrupted",
    });
    expect(replies).toHaveLength(0);
    expect(errors).toEqual([{
      taskId: "t-reconcile-interrupted",
      error: "Codex turn was interrupted without an error message",
      interrupted: true,
      partialReplyText: "partial text",
    }]);

    await client.close();
    await app.stop();
  });

  test("drain losing the idle race requeues at the FRONT and retries on next idle", async () => {
    let denials = 0;
    let seq = 0;
    let denyNext = false;
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize") return respond({ result: {} });
        if (msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "turn/start") {
          if (denyNext) {
            denyNext = false;
            denials++;
            return respond({ error: { code: -32009, message: "turn already active" } });
          }
          seq++;
          respond({ result: { turn: { id: `turn_d_${seq}` } } });
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    const deferred: string[] = [];
    bridge.on("drain_deferred", (d) => deferred.push((d as { taskId: string }).taskId));

    await bridge.submitTask({ taskId: "t-d-1", text: "first" });
    await bridge.submitTask({ taskId: "t-d-2", text: "second" }); // queued
    // Human TUI "wins" the next idle: server denies our drain's turn/start.
    denyNext = true;
    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: "turn_d_1", item: { type: "agentMessage", phase: "final_answer", text: "a1" } } });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_d_1" } },
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(denials).toBe(1);
    expect(deferred).toEqual(["t-d-2"]); // requeued, not lost
    expect(bridge.queueDepth()).toBe(1);

    // Simulate the human's turn finishing: we only observe idle again via our
    // own accounting when OUR turn completes — Phase 0 drains retry on the
    // next completion event we own. Trigger with a fresh submit+complete.
    const r3 = await bridge.submitTask({ taskId: "t-d-3", text: "third" });
    expect(r3.started).toBe(false); // goes behind t-d-2 in FIFO? No — unshift kept t-d-2 first
    expect(bridge.queueDepth()).toBe(2);
    // Free the thread: drain starts t-d-2 FIRST (order preserved).
    app.broadcast({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: "turn_d_999_unknown", item: { type: "agentMessage", phase: "final_answer", text: "human turn done" } } });
    app.broadcast({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: THREAD, turn: { id: "turn_d_999_unknown" } },
    });
    // Human turn completed → thread idle → drain starts t-d-2 FIRST (order kept).
    await new Promise((r) => setTimeout(r, 80));
    expect(bridge.queueDepth()).toBe(1); // t-d-3 still waiting
    expect(bridge.activeTurn()).toBe("turn_d_2");
    await client.close();
    await app.stop();
  });
});

// ─────────────────────────────────────────────
// #1930 — a queued row acked on the Hub while it waited must not spend a turn
// ─────────────────────────────────────────────

describe("CodexAppServerBridge — #1930 queued rows are re-checked before their turn", () => {
  let app: FakeApp;
  let client: CodexAppServerClient;

  const turnStarts = () => app.received.filter((m) => (m as { method?: string }).method === "turn/start");
  const completeTurn = async (turnId: string) => {
    app.broadcast({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: THREAD, turn: { id: turnId } } });
    await tick(20);
  };
  const mkBridge = async (shouldStartQueued?: CodexAppServerBridgeOptions["shouldStartQueued"]) => {
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD, shouldStartQueued });
    await bridge.bootstrap();
    return bridge;
  };

  beforeEach(async () => {
    app = await startFakeApp();
    client = new CodexAppServerClient({ url: app.url });
    await client.connect();
  });
  afterEach(async () => {
    await client.close().catch(() => undefined);
    await app.stop();
  });

  test("reproduction: a row queued behind a live turn, then acked on the Hub, still starts a turn when the gate is absent", async () => {
    const bridge = await mkBridge(undefined);
    const turnA = await bridge.startTaskTurn({ taskId: "task_a", text: "first" });
    const admission = await bridge.submitTask({ taskId: "inbox_reply_row", text: "[peer] pong", from: "peer" });
    expect(admission.started).toBe(false);
    // The Hub ack happens here in production (model → Hub MCP `ack_inbox`);
    // nothing about the FIFO changes, which is the whole point.
    await completeTurn(turnA);
    // Without a gate the queued row is drained into a real turn: this is the
    // wasted turn the field reported, one per queued row.
    expect(turnStarts()).toHaveLength(2);
  });

  test("with the gate saying the row is no longer pending, no turn starts and task_skipped is emitted", async () => {
    const asked: string[] = [];
    const bridge = await mkBridge(async (task) => { asked.push(task.taskId); return false; });
    const skipped: Array<{ taskId: string; reason: string }> = [];
    bridge.on("task_skipped", (e) => skipped.push(e as never));
    const turnA = await bridge.startTaskTurn({ taskId: "task_a", text: "first" });
    expect((await bridge.submitTask({ taskId: "inbox_reply_row", text: "[peer] pong" })).started).toBe(false);
    await completeTurn(turnA);
    expect(asked).toEqual(["inbox_reply_row"]);
    expect(turnStarts()).toHaveLength(1);
    expect(skipped).toEqual([{ taskId: "inbox_reply_row", reason: "not-pending-on-hub" }]);
    expect(bridge.activeTurn()).toBeNull();
    expect(bridge.currentStatus()).toBe("idle");
  });

  test("an uncertain grant retains its row, allows independent work and rechecks before starting", async () => {
    let attempt = 0;
    const bridge = await mkBridge(async task => task.taskId === "guard" && ++attempt === 1 ? "defer" : true);
    const first = await bridge.startTaskTurn({ taskId: "first", text: "first" });
    await bridge.submitTask({ taskId: "guard", text: "guarded" });
    await bridge.submitTask({ taskId: "ready", text: "another sender" });
    await completeTurn(first);
    expect(turnStarts()).toHaveLength(2);
    expect(bridge.unsubmittedQueueIndex("guard")).toBe(0);
    expect(bridge.unsubmittedQueueIndex("ready")).toBe(null);
    await completeTurn(bridge.activeTurn()!);
    expect(turnStarts()).toHaveLength(3);
    expect(attempt).toBe(2);
    expect(bridge.unsubmittedQueueIndex("guard")).toBe(null);
  });

  test("a deferred row can still be withdrawn without entering turn/start", async () => {
    const bridge = await mkBridge(async () => "defer");
    const first = await bridge.startTaskTurn({ taskId: "first", text: "first" });
    await bridge.submitTask({ taskId: "guard", text: "queued" });
    await completeTurn(first);
    expect(bridge.cancelQueuedTask("guard")).toBe(true);
    expect(turnStarts()).toHaveLength(1);
    expect(bridge.activeTurn()).toBe(null);
  });

  test("a row the gate confirms as pending starts exactly as before", async () => {
    const bridge = await mkBridge(async () => true);
    const skipped: unknown[] = [];
    bridge.on("task_skipped", (e) => skipped.push(e));
    const turnA = await bridge.startTaskTurn({ taskId: "task_a", text: "first" });
    await bridge.submitTask({ taskId: "still_pending", text: "work" });
    await completeTurn(turnA);
    expect(turnStarts()).toHaveLength(2);
    expect(skipped).toEqual([]);
  });

  test("the gate is fail-open: a throwing check starts the row", async () => {
    const bridge = await mkBridge(async () => { throw new Error("hub unreachable"); });
    const skipped: unknown[] = [];
    bridge.on("task_skipped", (e) => skipped.push(e));
    const turnA = await bridge.startTaskTurn({ taskId: "task_a", text: "first" });
    await bridge.submitTask({ taskId: "unknown_state", text: "work" });
    await completeTurn(turnA);
    expect(turnStarts()).toHaveLength(2);
    expect(skipped).toEqual([]);
  });

  test("a skipped row does not block the row behind it", async () => {
    const bridge = await mkBridge(async (task) => task.taskId !== "acked_row");
    const skipped: Array<{ taskId: string }> = [];
    bridge.on("task_skipped", (e) => skipped.push(e as never));
    const started: string[] = [];
    bridge.on("task_started", (e) => started.push((e as { taskId: string }).taskId));
    const turnA = await bridge.startTaskTurn({ taskId: "task_a", text: "first" });
    await bridge.submitTask({ taskId: "acked_row", text: "[peer] pong" });
    await bridge.submitTask({ taskId: "live_row", text: "real work" });
    await completeTurn(turnA);
    expect(skipped.map((s) => s.taskId)).toEqual(["acked_row"]);
    // task_a is the in-flight turn we started ourselves; acked_row must never
    // appear between it and the row queued behind it.
    expect(started).toEqual(["task_a", "live_row"]);
    expect(turnStarts()).toHaveLength(2);
  });

  test("the gate is never consulted for a row that starts immediately", async () => {
    const asked: string[] = [];
    const bridge = await mkBridge(async (task) => { asked.push(task.taskId); return false; });
    const admission = await bridge.submitTask({ taskId: "immediate", text: "now" });
    expect(admission.started).toBe(true);
    expect(asked).toEqual([]);
    expect(turnStarts()).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Full-history hydration. On a long-lived thread a plain `thread/resume` or
// `thread/read {includeTurns:true}` answers with every turn and item in one
// frame; the connection died (1006) mid-resume and every later task failed.
// A small fixture thread behaves the same either way, so these assert the
// OUTGOING frames rather than the outcome.
// ────────────────────────────────────────────────────────────────────────────

describe("CodexAppServerBridge — never hydrates full thread history", () => {
  const frames = (app: FakeApp, method: string) =>
    app.received.filter((entry) => (entry as { method?: string }).method === method) as Array<{ params?: any }>;
  const fullReads = (app: FakeApp) =>
    frames(app, "thread/read").filter((frame) => frame.params?.includeTurns === true);

  test("startup resume sends excludeTurns:true", async () => {
    const app = await startFakeApp();
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    expect(frames(app, "thread/resume").map((frame) => frame.params)).toEqual([{ threadId: THREAD, excludeTurns: true }]);
    await client.close();
    await app.stop();
  });

  test("deferred TUI-thread resume sends excludeTurns:true", async () => {
    const app = await startFakeApp();
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, deferThreadUntilTui: true, initialDeferredThreadId: "tui-thread" });
    await bridge.bootstrap();
    expect(bridge.getThreadId()).toBe("tui-thread");
    expect(frames(app, "thread/resume").map((frame) => frame.params)).toEqual([{ threadId: "tui-thread", excludeTurns: true }]);
    await client.close();
    await app.stop();
  });

  test("recovery and reconciliation read one bounded page, never includeTurns:true", async () => {
    // 500 persisted turns; the fake pages them like codex does.
    const history = Array.from({ length: 500 }, (_, i) => ({ id: `old-${i}`, status: "completed", items: [] as unknown[] }));
    history.push({ id: "human-live", status: "inProgress", items: [{ type: "userMessage", content: [{ type: "text", text: "human prompt" }] }] });
    let status: string = "active";
    const app = await startFakeApp({
      handlesTurnsList: true,
      onRequest: (msg, respond) => {
        const params = msg.params as any;
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "thread/read") {
          return respond({ result: { thread: { status: { type: status }, ...(params?.includeTurns ? { turns: history } : {}) } } });
        }
        if (msg.method === "thread/turns/list") {
          const newest = [...history].reverse().slice(0, params.limit ?? history.length);
          return respond({ result: { data: newest, nextCursor: "more", backwardsCursor: null } });
        }
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD, fullHistoryReconciliationIntervalMs: 0 });
    await bridge.bootstrap();
    expect(await bridge.recoverSharedActiveTurn()).toEqual({ turnId: "human-live", steerable: true });

    history[history.length - 1] = { id: "human-live", status: "completed", items: [{ type: "agentMessage", phase: "final_answer", text: "done" }] };
    status = "idle";
    expect(await bridge.reconcileActiveTurn(true)).toEqual({ recovered: true, turnId: "human-live", status: "completed" });

    expect(fullReads(app)).toHaveLength(0);
    const pages = frames(app, "thread/turns/list").map((frame) => frame.params);
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      expect(page).toMatchObject({ threadId: THREAD, sortDirection: "desc", itemsView: "full" });
      expect(page.limit).toBeGreaterThan(0);
      expect(page.limit).toBeLessThanOrEqual(10);
      expect(page.cursor).toBeUndefined();
    }
    await client.close();
    await app.stop();
  });

  test("pre-0.151 codex: capability rejection falls back to the legacy calls once", async () => {
    const app = await startFakeApp({
      legacyHistoryApi: true,
      onRequest: (msg, respond) => {
        if (msg.method === "initialize" || msg.method === "thread/resume") return respond({ result: {} });
        if (msg.method === "thread/read") return respond({ result: { thread: {
          status: { type: "active" },
          turns: [{ id: "legacy-live", status: "inProgress", items: [{ type: "userMessage", content: [{ type: "text", text: "human" }] }] }],
        } } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    const unsupported: unknown[] = [];
    bridge.on("history_paging_unsupported", (event) => unsupported.push(event));
    await bridge.bootstrap();
    expect(bridge.currentStatus()).toBe("idle");
    expect(await bridge.recoverSharedActiveTurn()).toEqual({ turnId: "legacy-live", steerable: true });
    expect(await bridge.recoverSharedActiveTurn()).toEqual({ turnId: "legacy-live", steerable: true });

    expect(frames(app, "thread/resume").map((frame) => frame.params)).toEqual([
      { threadId: THREAD, excludeTurns: true },
      { threadId: THREAD },
    ]);
    // The rejection is remembered: the second recovery goes straight to the legacy read.
    expect(frames(app, "thread/turns/list")).toHaveLength(1);
    expect(fullReads(app)).toHaveLength(2);
    expect(unsupported).toEqual([{ method: "thread/resume" }, { method: "thread/turns/list" }]);
    await client.close();
    await app.stop();
  });

  test("a resume timeout is retried with excludeTurns, never downgraded to full hydration", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize") return respond({ result: {} });
        // thread/resume: never answered (the huge-thread shape).
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD, resumeTimeoutMs: 30, resumeAttempts: 2 });
    await expect(bridge.bootstrap()).rejects.toThrow(/timed out 2x/);
    expect(frames(app, "thread/resume").map((frame) => frame.params)).toEqual([
      { threadId: THREAD, excludeTurns: true },
      { threadId: THREAD, excludeTurns: true },
    ]);
    await client.close();
    await app.stop();
  });

  test("an unrelated resume error is not treated as missing excludeTurns support", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize") return respond({ result: {} });
        if (msg.method === "thread/resume") return respond({ error: { code: -32600, message: "thread is archived" } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await expect(bridge.bootstrap()).rejects.toThrow(/thread is archived/);
    expect(frames(app, "thread/resume")).toHaveLength(1);
    await client.close();
    await app.stop();
  });

  test("forwards thread/tokenUsage/updated for owned thread and drops cross-thread updates", async () => {
    const app = await startFakeApp({
      onRequest: (msg, respond) => {
        if (msg.method === "initialize") return respond({ result: {} });
        if (msg.method === "thread/resume") return respond({ result: { thread: { id: THREAD } } });
      },
    });
    const client = new CodexAppServerClient({ url: app.url });
    await client.connect();
    const bridge = new CodexAppServerBridge({ client, threadId: THREAD });
    await bridge.bootstrap();
    const seen: any[] = [];
    bridge.on("token_usage", (u) => seen.push(u));

    app.broadcast({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "other-thread",
        turnId: "tu-other",
        tokenUsage: {
          last: { totalTokens: 99_999, inputTokens: 99_000, cachedInputTokens: 0, outputTokens: 999, reasoningOutputTokens: 0 },
          total: { totalTokens: 99_999, inputTokens: 99_000, cachedInputTokens: 0, outputTokens: 999, reasoningOutputTokens: 0 },
          modelContextWindow: 258_400,
        },
      },
    });
    app.broadcast({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: THREAD,
        turnId: "tu-1",
        tokenUsage: {
          last: { totalTokens: 72_500, inputTokens: 72_000, cachedInputTokens: 70_000, outputTokens: 500, reasoningOutputTokens: 0 },
          total: { totalTokens: 210_000, inputTokens: 208_000, cachedInputTokens: 195_000, outputTokens: 2_000, reasoningOutputTokens: 0 },
          modelContextWindow: 258_400,
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(seen).toHaveLength(1);
    expect(seen[0].threadId).toBe(THREAD);
    expect(seen[0].modelContextWindow).toBe(258_400);
    expect(seen[0].last?.totalTokens).toBe(72_500);
    await client.close();
    await app.stop();
  });
});
