import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { CodexAppServerBridge } from "../codex-app-server-bridge";
import type { CodexAppServerClient } from "../codex-app-server-client";
import type { QueueReceipt } from "./queue-receipt";
import {
  DEFAULT_CODEX_QUEUE_ACTIVE_TURN_WINDOW_MS,
  DEFAULT_CODEX_QUEUE_TIMEOUT_MS,
  DEFAULT_INTERACTIVE_CODEX_QUEUE_TIMEOUT_MS,
  codexAppServerThink,
  resolveCodexQueueTimeoutMs,
  type CodexAppServerRuntimeSession,
} from "./runtime";
import {
  extractInboxTaskExpiryMs,
  hasExplicitTimeoutEnvMs,
  parseTaskTimestampMs,
  resolveTaskExpiryMs,
} from "./timeout-env";

class MockQueuedBridge extends EventEmitter {
  queued = false;
  queueIndex: number | null = 0;
  cancelCalls = 0;
  activeLastActivityAt: number | null = null;

  async submitTask(): Promise<{ started: false; queuedAt: number }> {
    this.queued = true;
    this.queueIndex = 0;
    return { started: false, queuedAt: Date.now() };
  }

  unsubmittedQueueIndex(): number | null {
    return this.queued ? this.queueIndex : null;
  }

  cancelQueuedTask(): boolean {
    this.cancelCalls += 1;
    if (!this.queued) return false;
    this.queued = false;
    this.queueIndex = null;
    return true;
  }

  activeTurnLastActivityAt(): number | null {
    return this.activeLastActivityAt;
  }

  async reconcileActiveTurn() {
    return { recovered: false as const, turnId: null };
  }
}

class FakeAppServerClient extends EventEmitter {
  isConnected = true;
  private turnSeq = 0;
  readonly requests: Array<{ method: string; params: unknown }> = [];

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    this.requests.push({ method, params });
    if (method === "initialize") return { capabilities: {} } as T;
    if (method === "thread/start") return { thread: { id: "thr_grace_1" } } as T;
    if (method === "thread/read") return { thread: { id: "thr_grace_1", status: "active", turns: [] } } as T;
    if (method === "turn/start") {
      this.turnSeq += 1;
      return { turn: { id: `turn_${this.turnSeq}` } } as T;
    }
    return {} as T;
  }

  notify(_method: string, _params?: unknown) {}
  respondToReverseRequest() {}
  errorReverseRequest() {}
  async close() {
    this.isConnected = false;
  }
}

const sessionFor = (bridge: MockQueuedBridge) =>
  ({ bridge } as unknown as CodexAppServerRuntimeSession);

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

async function advance(ms: number) {
  await flush();
  jest.advanceTimersByTime(ms);
  await flush();
}

async function expectSettled<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  let value!: T;
  void promise.then((v) => {
    done = true;
    value = v;
  });
  await flush();
  expect(done).toBe(true);
  if (!done) throw new Error("expected promise to settle at current fake time");
  return value;
}

describe("#6547 task TTL parsing & queue timeout budget resolution", () => {
  test("parseTaskTimestampMs parses ISO, SQLite UTC, Postgres UTC, and epoch ms", () => {
    const expected = Date.parse("2026-12-21T03:00:00.000Z");
    expect(parseTaskTimestampMs("2026-12-21T03:00:00Z")).toBe(expected);
    expect(parseTaskTimestampMs("2026-12-21 03:00:00")).toBe(expected);
    expect(parseTaskTimestampMs("2026-12-21 03:00:00+00")).toBe(expected);
    expect(parseTaskTimestampMs("2026-12-21 03:00:00+00:00")).toBe(expected);
    expect(parseTaskTimestampMs(expected)).toBe(expected);
    for (const bad of [undefined, null, "", "   ", "not-a-date", 0, -1, NaN, Infinity]) {
      expect(parseTaskTimestampMs(bad)).toBeUndefined();
    }
  });

  test("resolveTaskExpiryMs & extractInboxTaskExpiryMs honor explicit expires_at then ttl_seconds", () => {
    const now = Date.parse("2026-12-21T02:00:00Z");
    expect(resolveTaskExpiryMs({ expiresAt: "2026-12-21 03:00:00" }, now)).toBe(now + 3_600_000);
    expect(resolveTaskExpiryMs({ ttlSeconds: 3600, createdAt: "2026-12-21 01:55:00" }, now))
      .toBe(Date.parse("2026-12-21T02:55:00Z"));
    expect(resolveTaskExpiryMs({ ttlSeconds: 3600 }, now)).toBe(now + 3_600_000);
    expect(resolveTaskExpiryMs({ ttlSeconds: 0 }, now)).toBeUndefined();

    // Inbox expires_at wins over hubTask expires_at; hubTask expires_at wins when inbox lacks it.
    expect(extractInboxTaskExpiryMs({
      msg: { expires_at: "2026-12-21 03:30:00" },
      hubTask: { expires_at: "2026-12-21 03:00:00" },
    }, now)).toBe(Date.parse("2026-12-21T03:30:00Z"));

    expect(extractInboxTaskExpiryMs({
      msg: { id: "ib_1", created_at: "2026-12-21 02:00:00" },
      hubTask: { expires_at: "2026-12-21 03:00:00" },
    }, now)).toBe(Date.parse("2026-12-21T03:00:00Z"));

    expect(extractInboxTaskExpiryMs({
      msg: { id: "ib_2", created_at: "2026-12-21 02:00:00" },
      meta: { ttl_seconds: 3600 },
    }, now)).toBe(Date.parse("2026-12-21T03:00:00Z"));
  });

  test("resolveCodexQueueTimeoutMs aligns agent tasks to remaining TTL up to 4h while preserving env & human defaults", () => {
    const now = Date.parse("2026-12-21T02:00:00Z");
    // ttl_seconds=3600 -> 60 minutes (never truncated to 30m)
    expect(resolveCodexQueueTimeoutMs(undefined, () => {}, false, {
      taskExpiresAtMs: now + 3_600_000,
      now,
    })).toBe(3_600_000);

    // Short TTL (10m) keeps the 30m floor
    expect(resolveCodexQueueTimeoutMs(undefined, () => {}, false, {
      taskExpiresAtMs: now + 10 * 60_000,
      now,
    })).toBe(DEFAULT_CODEX_QUEUE_TIMEOUT_MS);

    // Very long TTL (24h) caps at 4h
    expect(resolveCodexQueueTimeoutMs(undefined, () => {}, false, {
      taskExpiresAtMs: now + 24 * 60 * 60_000,
      now,
    })).toBe(DEFAULT_INTERACTIVE_CODEX_QUEUE_TIMEOUT_MS);

    // Authenticated human task keeps 4h even if taskExpiresAtMs is 60m
    expect(resolveCodexQueueTimeoutMs(undefined, () => {}, true, {
      taskExpiresAtMs: now + 3_600_000,
      now,
    })).toBe(DEFAULT_INTERACTIVE_CODEX_QUEUE_TIMEOUT_MS);

    // Explicit ANET_QUEUE_TIMEOUT_MS always wins
    expect(resolveCodexQueueTimeoutMs("90000", () => {}, false, {
      taskExpiresAtMs: now + 3_600_000,
      now,
    })).toBe(90_000);
    expect(hasExplicitTimeoutEnvMs("90000")).toBe(true);
    expect(hasExplicitTimeoutEnvMs("")).toBe(false);
    expect(hasExplicitTimeoutEnvMs("abc")).toBe(false);
  });
});

describe("#6547 codexAppServerThink TTL alignment, active-turn grace, and queueWatch consistency", () => {
  const savedEnv = process.env.ANET_QUEUE_TIMEOUT_MS;

  beforeEach(() => {
    delete process.env.ANET_QUEUE_TIMEOUT_MS;
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-21T02:00:00.000Z"));
  });

  afterEach(() => {
    jest.useRealTimers();
    if (savedEnv === undefined) delete process.env.ANET_QUEUE_TIMEOUT_MS;
    else process.env.ANET_QUEUE_TIMEOUT_MS = savedEnv;
  });

  test("ttl_seconds=3600 task survives 30m, takes over at 34m, and keeps queueWatch budget/deadline aligned", async () => {
    const bridge = new MockQueuedBridge();
    const receipts: QueueReceipt[] = [];
    let settled = false;
    const queuedAt = Date.now();
    const expiresAt = queuedAt + 3_600_000;

    const thinking = codexAppServerThink(sessionFor(bridge), {
      taskId: "peer_ttl_60m",
      text: "run after busy turn",
      taskExpiresAt: expiresAt,
      timeoutMs: 60_000,
      reconciliationIntervalMs: 0,
      onQueueReceipt: (r) => { receipts.push(r); },
    }).finally(() => { settled = true; });

    // Cross the legacy 30-minute mark and reach minute 34.
    await advance(34 * 60_000);
    expect(settled).toBe(false);
    expect(bridge.cancelCalls).toBe(0);
    expect(receipts.map((r) => r.phase)).toEqual(["waiting", "delayed", "attention"]);
    expect(receipts.every((r) => r.budget_ms === 3_600_000)).toBe(true);
    // Hub deadline_at = min(queued_at + budget_ms, expires_at) === expires_at (60m)
    expect(queuedAt + receipts[0].budget_ms).toBe(expiresAt);

    // Busy node goes idle at minute 34 and starts this queued task.
    bridge.queued = false;
    bridge.emit("task_started", { taskId: "peer_ttl_60m", turnId: "turn_34m" });
    await advance(10_000);
    bridge.emit("task_reply", { taskId: "peer_ttl_60m", text: "completed at 34m" });

    expect(await expectSettled(thinking)).toEqual({
      replyText: "completed at 34m",
      failed: false,
      queued: false,
    });
  });

  test("task with expires_at times out promptly at expires_at even when prior turn is still streaming", async () => {
    const bridge = new MockQueuedBridge();
    const receipts: QueueReceipt[] = [];
    const expiresAt = Date.now() + 3_600_000;

    const thinking = codexAppServerThink(sessionFor(bridge), {
      taskId: "peer_ttl_cap",
      text: "must stop at expires_at",
      taskExpiresAt: expiresAt,
      reconciliationIntervalMs: 0,
      onQueueReceipt: (r) => { receipts.push(r); },
    });

    // Keep prior turn actively emitting heartbeats up to minute 60.
    for (let minute = 0; minute < 60; minute += 1) {
      bridge.activeLastActivityAt = Date.now();
      await advance(60_000);
    }

    const result = await expectSettled(thinking);
    expect(result.failed).toBe(true);
    expect(result.queued).toBe(true);
    expect(result.replyText).toContain("在队列中等待 60 分钟仍未开始");
    expect(bridge.cancelCalls).toBe(1);
    expect(receipts.map((r) => r.phase)).toEqual(["waiting", "delayed", "attention", "not_started"]);
    expect(receipts[receipts.length - 1].budget_ms).toBe(3_600_000);
    expect(receipts[receipts.length - 1].elapsed_ms).toBeGreaterThanOrEqual(3_600_000);
  });

  test("active-turn grace defers 30m deadline while prior turn has recent activity and hands off at 34m", async () => {
    const bridge = new MockQueuedBridge();
    const logs: string[] = [];
    let settled = false;

    const thinking = codexAppServerThink(sessionFor(bridge), {
      taskId: "peer_active_grace",
      text: "wait for healthy active turn",
      timeoutMs: 60_000,
      reconciliationIntervalMs: 0,
      log: (m) => logs.push(m),
    }).finally(() => { settled = true; });

    // Advance to 29m30s, prior turn emits real activity.
    await advance(29 * 60_000 + 30_000);
    bridge.activeLastActivityAt = Date.now();

    // Advance past 30m to 34m with periodic real heartbeats every 60s (< 120s window).
    for (let i = 0; i < 4; i += 1) {
      await advance(60_000);
      bridge.activeLastActivityAt = Date.now();
    }
    await advance(30_000);
    expect(settled).toBe(false);
    expect(bridge.cancelCalls).toBe(0);
    expect(logs.some((l) => l.includes("queue deadline deferred"))).toBe(true);

    // Prior turn finishes; queued task takes over immediately.
    bridge.queued = false;
    bridge.activeLastActivityAt = null;
    bridge.emit("task_started", { taskId: "peer_active_grace", turnId: "turn_handoff" });
    bridge.emit("task_reply", { taskId: "peer_active_grace", text: "handed off cleanly" });

    expect(await expectSettled(thinking)).toEqual({
      replyText: "handed off cleanly",
      failed: false,
      queued: false,
    });
  });

  test("active-turn grace fails promptly once prior turn goes silent for 120s (zombie guard)", async () => {
    const bridge = new MockQueuedBridge();
    let settled = false;

    const thinking = codexAppServerThink(sessionFor(bridge), {
      taskId: "peer_zombie_after_grace",
      text: "must not wait forever",
      reconciliationIntervalMs: 0,
    }).finally(() => { settled = true; });

    // Activity at 29m30s defers the 30m deadline.
    await advance(29 * 60_000 + 30_000);
    bridge.activeLastActivityAt = Date.now();
    await advance(30_000); // 30m00s: idle=30s < 120s -> deferred
    expect(settled).toBe(false);

    // Prior turn stops emitting activity (hangs at 29m30s).
    await advance(60_000); // 31m00s: idle=90s < 120s -> still waiting
    expect(settled).toBe(false);

    await advance(DEFAULT_CODEX_QUEUE_ACTIVE_TURN_WINDOW_MS - 90_000); // 31m30s: idle=120s -> must fail!
    const result = await expectSettled(thinking);
    expect(result.failed).toBe(true);
    expect(result.queued).toBe(true);
    expect(result.replyText).toContain("在队列中等待 32 分钟仍未开始");
    expect(bridge.cancelCalls).toBe(1);
    expect(bridge.queued).toBe(false);
  });

  test("prior turn with no recent heartbeat times out right at 30m without deferral", async () => {
    const bridge = new MockQueuedBridge();
    const thinking = codexAppServerThink(sessionFor(bridge), {
      taskId: "peer_stalled_from_start",
      text: "stalled prior turn",
      reconciliationIntervalMs: 0,
    });

    // Stale activity 5 minutes before the 30m mark (> 120s window).
    await advance(25 * 60_000);
    bridge.activeLastActivityAt = Date.now();
    await advance(5 * 60_000);

    const result = await expectSettled(thinking);
    expect(result.failed).toBe(true);
    expect(result.queued).toBe(true);
    expect(result.replyText).toContain("在队列中等待 30 分钟仍未开始");
    expect(bridge.cancelCalls).toBe(1);
  });

  test("active-turn grace enforces the finite 4h ceiling when no expires_at is present", async () => {
    const bridge = new MockQueuedBridge();
    let settled = false;

    const thinking = codexAppServerThink(sessionFor(bridge), {
      taskId: "peer_4h_cap",
      text: "bounded even under continuous streaming",
      reconciliationIntervalMs: 0,
    }).finally(() => { settled = true; });

    // Stream continuously for 3h59m -> still waiting.
    for (let minute = 0; minute < 239; minute += 1) {
      bridge.activeLastActivityAt = Date.now();
      await advance(60_000);
    }
    expect(settled).toBe(false);

    // Hit 4h00m ceiling -> must fail despite fresh activity.
    bridge.activeLastActivityAt = Date.now();
    await advance(60_000);
    const result = await expectSettled(thinking);
    expect(result.failed).toBe(true);
    expect(result.queued).toBe(true);
    expect(result.replyText).toContain("在队列中等待 240 分钟仍未开始");
    expect(bridge.cancelCalls).toBe(1);
  });

  test("explicit ANET_QUEUE_TIMEOUT_MS wins over both TTL alignment and active-turn grace", async () => {
    process.env.ANET_QUEUE_TIMEOUT_MS = "120000";
    const bridge = new MockQueuedBridge();
    const thinking = codexAppServerThink(sessionFor(bridge), {
      taskId: "peer_env_priority",
      text: "explicit env must win",
      taskExpiresAt: Date.now() + 3_600_000,
      reconciliationIntervalMs: 0,
    });

    // Even with fresh activity on the prior turn, explicit env 2m timeout fires on time.
    await advance(60_000);
    bridge.activeLastActivityAt = Date.now();
    await advance(60_000);

    const result = await expectSettled(thinking);
    expect(result.failed).toBe(true);
    expect(result.queued).toBe(true);
    expect(result.replyText).toContain("在队列中等待 2 分钟仍未开始");
    expect(bridge.cancelCalls).toBe(1);
  });
});

describe("#6547 real CodexAppServerBridge active-turn activity & handoff", () => {
  const savedEnv = process.env.ANET_QUEUE_TIMEOUT_MS;

  beforeEach(() => {
    delete process.env.ANET_QUEUE_TIMEOUT_MS;
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-21T02:00:00.000Z"));
  });

  afterEach(() => {
    jest.useRealTimers();
    if (savedEnv === undefined) delete process.env.ANET_QUEUE_TIMEOUT_MS;
    else process.env.ANET_QUEUE_TIMEOUT_MS = savedEnv;
  });

  test("real bridge ignores userMessage echo, tracks real model/tool deltas, and hands off past 30m", async () => {
    const client = new FakeAppServerClient();
    const bridge = new CodexAppServerBridge({
      client: client as unknown as CodexAppServerClient,
      resumeTimeoutMs: 5_000,
    });
    await bridge.bootstrap();
    const session = { client, bridge } as unknown as CodexAppServerRuntimeSession;

    // Task 1 starts turn_1.
    const t1 = codexAppServerThink(session, {
      taskId: "task_1",
      text: "long running build",
      timeoutMs: 10 * 60_000,
      reconciliationIntervalMs: 0,
    });
    await flush();

    // User prompt echo alone must NOT count as model/tool activity.
    client.emit("item/started", {
      threadId: "thr_grace_1",
      turnId: "turn_1",
      item: { type: "userMessage", clientId: "anet:task_1" },
    });
    client.emit("item/completed", {
      threadId: "thr_grace_1",
      turnId: "turn_1",
      item: { type: "userMessage", clientId: "anet:task_1" },
    });
    expect(bridge.activeTurnLastActivityAt()).toBeNull();

    // Task 2 arrives while turn_1 is running (no expires_at -> 30m default + active-turn grace).
    let t2Settled = false;
    const t2 = codexAppServerThink(session, {
      taskId: "task_2",
      text: "queued peer task",
      timeoutMs: 10 * 60_000,
      reconciliationIntervalMs: 0,
    }).finally(() => { t2Settled = true; });
    await flush();

    // Turn 1 emits real tool output & agent deltas every minute for 34 minutes.
    for (let minute = 0; minute < 34; minute += 1) {
      await advance(60_000);
      client.emit("item/commandExecution/outputDelta", {
        threadId: "thr_grace_1",
        turnId: "turn_1",
        delta: `step ${minute}\n`,
      });
    }
    expect(bridge.activeTurnLastActivityAt()).toBe(Date.now());
    expect(t2Settled).toBe(false);

    // Turn 1 finishes at minute 34 -> bridge drains FIFO and starts turn_2 for task_2.
    client.emit("item/completed", {
      threadId: "thr_grace_1",
      turnId: "turn_1",
      item: { type: "agentMessage", phase: "final_answer", text: "task 1 done" },
    });
    client.emit("turn/completed", {
      threadId: "thr_grace_1",
      turn: { id: "turn_1", status: "completed" },
    });
    expect((await expectSettled(t1)).replyText).toBe("task 1 done");

    // Turn 2 completes cleanly.
    await flush();
    client.emit("item/completed", {
      threadId: "thr_grace_1",
      turnId: "turn_2",
      item: { type: "userMessage", clientId: "anet:task_2" },
    });
    client.emit("item/completed", {
      threadId: "thr_grace_1",
      turnId: "turn_2",
      item: { type: "agentMessage", phase: "final_answer", text: "task 2 done after 34m wait" },
    });
    client.emit("turn/completed", {
      threadId: "thr_grace_1",
      turn: { id: "turn_2", status: "completed" },
    });
    expect(await expectSettled(t2)).toEqual({
      replyText: "task 2 done after 34m wait",
      failed: false,
      queued: false,
    });
  });

  test("real bridge clears active grace on response timeout and tracks external human TUI activity", async () => {
    const client = new FakeAppServerClient();
    const bridge = new CodexAppServerBridge({
      client: client as unknown as CodexAppServerClient,
      resumeTimeoutMs: 5_000,
    });
    await bridge.bootstrap();

    // External human TUI turn emits agent deltas -> tracked as healthy active turn.
    client.emit("turn/started", { threadId: "thr_grace_1", turn: { id: "ext_turn_1" } });
    expect(bridge.activeTurnLastActivityAt()).toBeNull();
    client.emit("item/agentMessage/delta", {
      threadId: "thr_grace_1",
      turnId: "ext_turn_1",
      delta: "thinking...",
    });
    expect(bridge.activeTurnLastActivityAt()).toBe(Date.now());
    client.emit("turn/completed", {
      threadId: "thr_grace_1",
      turn: { id: "ext_turn_1", status: "completed" },
    });
    expect(bridge.activeTurnLastActivityAt()).toBeNull();

    // Owned turn marked responseTimedOut must stop reporting active grace.
    const started = await bridge.submitTask({ taskId: "owned_timeout", text: "hangs" });
    expect(started.started).toBe(true);
    if (!started.started) throw new Error("expected owned turn to start");
    client.emit("item/agentMessage/delta", {
      threadId: "thr_grace_1",
      turnId: started.turnId,
      delta: "partial",
    });
    expect(bridge.activeTurnLastActivityAt()).toBe(Date.now());
    bridge.markResponseTimeout("owned_timeout", started.turnId);
    expect(bridge.activeTurnLastActivityAt()).toBeNull();
  });
});

test("#6547 cli.ts extracts inbox/get_task expiry and forwards taskExpiresAt to codexAppServerThink", () => {
  const cli = readFileSync(new URL("../../cli.ts", import.meta.url), "utf8");
  expect(cli).toContain('import { extractInboxTaskExpiryMs } from "./runtime/codex-app-server/timeout-env";');
  expect(cli).toContain("const taskExpiresAtMs = extractInboxTaskExpiryMs({ msg, hubTask: hubTaskRecord, meta: msgMeta });");
  const appServer = cli.slice(
    cli.indexOf("async function processWithCodexAppServer("),
    cli.indexOf("async function processWithGrok("),
  );
  expect(appServer).toContain("taskExpiresAtMs?: number");
  expect(appServer).toContain("...(taskExpiresAtMs !== undefined ? { taskExpiresAt: taskExpiresAtMs } : {})");
});
