// #5986 — Deterministic unit tests for SSE self-healing (connect timeout,
// 90s keepalive/read idle watchdog, wall-clock sleep/wake jump, non-loopback
// network interface fingerprinting, offline silent wait, heartbeat reverse-trigger,
// anti-storm wake jitter, and cli.ts wiring). Zero real timers, zero network I/O.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  computeNetworkSnapshot,
  createSseSelfHealController,
  DEFAULT_SSE_CONNECT_TIMEOUT_MS,
  DEFAULT_SSE_MONITOR_INTERVAL_MS,
  DEFAULT_SSE_READ_IDLE_TIMEOUT_MS,
  hasAddressOverlap,
  isLoopbackHubUrl,
  MAX_SSE_READ_IDLE_TIMEOUT_MS,
  MIN_ADAPTIVE_SSE_READ_IDLE_TIMEOUT_MS,
  MIN_SSE_READ_IDLE_TIMEOUT_MS,
  parseSseReadIdleTimeoutEnv,
  resolveAdaptiveReadIdleTimeoutMs,
  SSE_READ_IDLE_TIMEOUT_ENV,
  SseWatchdogError,
  type NetworkInterfacesMap,
} from "./sse-self-heal";
import { superviseChild } from "./supervise-child";

interface FakeTimer {
  id: number;
  kind: "timeout" | "interval";
  fn: () => void;
  delay: number;
  deadline: number;
  cleared: boolean;
  unrefed: boolean;
}

function makeClockHarness(initialNow = 1_000_000) {
  let nowMs = initialNow;
  let nextId = 1;
  const timers: FakeTimer[] = [];
  const sleeps: { deadline: number; resolve: () => void; cleanup?: () => void }[] = [];

  const setTimeoutFn = (fn: () => void, ms: number) => {
    const t: FakeTimer = {
      id: nextId++,
      kind: "timeout",
      fn,
      delay: Math.max(0, ms),
      deadline: nowMs + Math.max(0, ms),
      cleared: false,
      unrefed: false,
    };
    timers.push(t);
    return {
      __fakeTimer: t,
      unref() {
        t.unrefed = true;
      },
    };
  };

  const clearTimeoutFn = (handle: unknown) => {
    const t = (handle as { __fakeTimer?: FakeTimer } | null)?.__fakeTimer;
    if (t) t.cleared = true;
  };

  const setIntervalFn = (fn: () => void, ms: number) => {
    const t: FakeTimer = {
      id: nextId++,
      kind: "interval",
      fn,
      delay: Math.max(1, ms),
      deadline: nowMs + Math.max(1, ms),
      cleared: false,
      unrefed: false,
    };
    timers.push(t);
    return {
      __fakeTimer: t,
      unref() {
        t.unrefed = true;
      },
    };
  };

  const clearIntervalFn = clearTimeoutFn;

  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (ms <= 0 || signal?.aborted) {
        resolve();
        return;
      }
      const entry: { deadline: number; resolve: () => void; cleanup?: () => void } = {
        deadline: nowMs + ms,
        resolve,
      };
      if (signal) {
        const onAbort = () => {
          const idx = sleeps.indexOf(entry);
          if (idx !== -1) sleeps.splice(idx, 1);
          resolve();
        };
        entry.cleanup = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
      }
      sleeps.push(entry);
    });

  const activeTimeouts = () => timers.filter((t) => !t.cleared && t.kind === "timeout");
  const activeIntervals = () => timers.filter((t) => !t.cleared && t.kind === "interval");

  /** Advance clock smoothly in steps, firing timers & sleeps in chronological order. */
  const advance = (ms: number) => {
    const target = nowMs + ms;
    while (true) {
      let nextDeadline = target + 1;
      for (const t of timers) {
        if (!t.cleared && t.deadline <= target && t.deadline < nextDeadline) {
          nextDeadline = t.deadline;
        }
      }
      for (const s of sleeps) {
        if (s.deadline <= target && s.deadline < nextDeadline) {
          nextDeadline = s.deadline;
        }
      }
      if (nextDeadline > target) break;
      nowMs = nextDeadline;

      // Fire due timers
      for (const t of [...timers]) {
        if (t.cleared || t.deadline > nowMs) continue;
        if (t.kind === "timeout") {
          t.cleared = true;
        } else {
          t.deadline = nowMs + t.delay;
        }
        t.fn();
      }

      // Resolve due sleeps
      for (const s of [...sleeps]) {
        if (s.deadline > nowMs) continue;
        const idx = sleeps.indexOf(s);
        if (idx !== -1) sleeps.splice(idx, 1);
        s.cleanup?.();
        s.resolve();
      }
    }
    nowMs = target;
  };

  /** Jump wall clock directly (simulates OS sleep/lid close without firing intermediate ticks). */
  const jumpWallClock = (ms: number) => {
    nowMs += ms;
  };

  return {
    now: () => nowMs,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    sleep,
    advance,
    jumpWallClock,
    activeTimeouts,
    activeIntervals,
  };
}

function makeManualReader() {
  const queue: Array<ReadableStreamReadResult<Uint8Array>> = [];
  let pendingResolve: ((r: ReadableStreamReadResult<Uint8Array>) => void) | null = null;
  let pendingReject: ((e: unknown) => void) | null = null;
  let cancelled = false;
  let cancelReason: unknown;

  const reader = {
    read(): Promise<ReadableStreamReadResult<Uint8Array>> {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift()!);
      }
      return new Promise((resolve, reject) => {
        pendingResolve = resolve;
        pendingReject = reject;
      });
    },
    cancel(reason?: unknown): Promise<void> {
      cancelled = true;
      cancelReason = reason;
      if (pendingResolve) {
        const r = pendingResolve;
        pendingResolve = null;
        pendingReject = null;
        r({ done: true, value: undefined });
      }
      return Promise.resolve();
    },
    releaseLock() {},
    closed: Promise.resolve(undefined),
  } as unknown as ReadableStreamDefaultReader<Uint8Array>;

  return {
    reader,
    pushText(text: string) {
      const value = new TextEncoder().encode(text);
      if (pendingResolve) {
        const r = pendingResolve;
        pendingResolve = null;
        pendingReject = null;
        r({ done: false, value });
      } else {
        queue.push({ done: false, value });
      }
    },
    close() {
      if (pendingResolve) {
        const r = pendingResolve;
        pendingResolve = null;
        pendingReject = null;
        r({ done: true, value: undefined });
      } else {
        queue.push({ done: true, value: undefined });
      }
    },
    fail(err: Error) {
      if (pendingReject) {
        const rej = pendingReject;
        pendingResolve = null;
        pendingReject = null;
        rej(err);
      }
    },
    get cancelled() {
      return cancelled;
    },
    get cancelReason() {
      return cancelReason;
    },
  };
}

const flush = () => new Promise((r) => setImmediate(r));

const WIFI_A: NetworkInterfacesMap = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  awdl0: [{ address: "fe80::1234:5678%awdl0", family: "IPv6", internal: false }],
  en0: [{ address: "192.168.1.42", family: "IPv4", internal: false }],
};

const HOTSPOT_B: NetworkInterfacesMap = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  en0: [{ address: "172.20.10.2", family: "IPv4", internal: false }],
};

const OFFLINE_MACOS: NetworkInterfacesMap = {
  lo0: [
    { address: "127.0.0.1", family: "IPv4", internal: true },
    { address: "::1", family: "IPv6", internal: true },
  ],
  awdl0: [{ address: "fe80::a8b2:c3d4%awdl0", family: "IPv6", internal: false }],
  llw0: [{ address: "fe80::1111:2222%llw0", family: "IPv6", internal: false }],
  en0: [{ address: "169.254.12.34", family: "IPv4", internal: false }],
};

describe("computeNetworkSnapshot + isLoopbackHubUrl", () => {
  test("ignores loopback, APIPA 169.254.x.x, and IPv6 link-local fe80:: (macOS awdl0/llw0)", () => {
    const snap = computeNetworkSnapshot(OFFLINE_MACOS);
    expect(snap.online).toBe(false);
    expect(snap.fingerprint).toBe("");
    expect(snap.addresses).toEqual([]);
  });

  test("includes routable non-loopback IPv4/IPv6 addresses in deterministic sorted order", () => {
    const snap = computeNetworkSnapshot({
      en0: [
        { address: "2001:db8::1", family: "IPv6", internal: false },
        { address: "192.168.1.42", family: "IPv4", internal: false },
        { address: "fe80::1%en0", family: "IPv6", internal: false },
      ],
      utun3: [{ address: "100.64.0.9", family: "IPv4", internal: false }],
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    });
    expect(snap.online).toBe(true);
    expect(snap.addresses).toEqual(["IPv4:100.64.0.9", "IPv4:192.168.1.42", "IPv6:2001:db8::1"]);
    expect(snap.fingerprint).toBe("en0:IPv4:192.168.1.42,en0:IPv6:2001:db8::1,utun3:IPv4:100.64.0.9");
  });

  test("hasAddressOverlap distinguishes complete Wi-Fi switch from secondary interface churn", () => {
    expect(hasAddressOverlap(["IPv4:192.168.1.42"], ["IPv4:172.20.10.2"])).toBe(false);
    expect(
      hasAddressOverlap(
        ["IPv4:10.0.0.10", "IPv4:172.17.0.5"],
        ["IPv4:10.0.0.10"],
      ),
    ).toBe(true);
  });

  test("isLoopbackHubUrl recognizes localhost, 127.x, and [::1] only", () => {
    expect(isLoopbackHubUrl("http://127.0.0.1:9200")).toBe(true);
    expect(isLoopbackHubUrl("http://localhost:9200")).toBe(true);
    expect(isLoopbackHubUrl("http://[::1]:9200")).toBe(true);
    expect(isLoopbackHubUrl("https://hub.anet.sh")).toBe(false);
    expect(isLoopbackHubUrl("http://192.168.1.10:9200")).toBe(false);
  });
});

describe("SSE connect timeout (15s) + keepalive/read idle watchdog (90s)", () => {
  test("hung fetch aborts at 15_000ms with SseWatchdogError(connect_timeout) and aborts AbortSignal", async () => {
    const clock = makeClockHarness();
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => WIFI_A,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
    });

    const attempt = ctrl.beginAttempt();
    let observedSignal: AbortSignal | undefined;
    const fetchPromise = attempt.fetchWithTimeout((signal) => {
      observedSignal = signal;
      return new Promise<Response>(() => {}); // hangs forever
    });

    clock.advance(DEFAULT_SSE_CONNECT_TIMEOUT_MS - 1);
    await flush();
    expect(observedSignal?.aborted).toBe(false);

    clock.advance(1);
    let caught: unknown;
    try {
      await fetchPromise;
    } catch (e) {
      caught = e;
    } finally {
      attempt.dispose();
    }

    expect(observedSignal?.aborted).toBe(true);
    expect(caught).toBeInstanceOf(SseWatchdogError);
    expect((caught as SseWatchdogError).reason).toBe("connect_timeout");
    expect(clock.activeTimeouts().length).toBe(0);
  });

  test("successful fetch clears connect timer immediately (zero leaked timers)", async () => {
    const clock = makeClockHarness();
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => WIFI_A,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    const attempt = ctrl.beginAttempt();
    const res = await attempt.fetchWithTimeout(async () => ({ ok: true }));
    expect(res.ok).toBe(true);
    expect(clock.activeTimeouts().length).toBe(0);
    attempt.dispose();
  });

  test("keepalive comments every 30s reset single-shot 90s watchdog without leaking timers", async () => {
    const clock = makeClockHarness();
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => WIFI_A,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    const attempt = ctrl.beginAttempt();
    const manual = makeManualReader();

    // Simulate 10 × 30s keepalives (300s total > 90s watchdog).
    for (let i = 0; i < 10; i++) {
      const readPromise = attempt.readChunk(manual.reader);
      expect(clock.activeTimeouts().length).toBe(1);
      clock.advance(30_000);
      manual.pushText(": keepalive\n\n");
      const chunk = await readPromise;
      expect(chunk.done).toBe(false);
      // Still exactly one single-shot watchdog timer (reset, not stacked).
      expect(clock.activeTimeouts().length).toBe(1);
    }

    // Now go silent: should NOT fire at 89_999ms, MUST fire at 90_000ms.
    const stuckRead = attempt.readChunk(manual.reader);
    clock.advance(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS - 1);
    await flush();
    expect(attempt.signal.aborted).toBe(false);
    expect(manual.cancelled).toBe(false);

    clock.advance(1);
    let caught: unknown;
    try {
      await stuckRead;
    } catch (e) {
      caught = e;
    } finally {
      attempt.dispose();
    }

    expect(caught).toBeInstanceOf(SseWatchdogError);
    expect((caught as SseWatchdogError).reason).toBe("read_idle_timeout");
    expect(attempt.signal.aborted).toBe(true);
    expect(manual.cancelled).toBe(true);
    expect(clock.activeTimeouts().length).toBe(0);
  });
});

describe("Sleep/wake wall-clock jump + network interface fingerprint monitor", () => {
  test("startMonitor registers an unref()'d low-frequency interval; stop() cleans it up", () => {
    const clock = makeClockHarness();
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => WIFI_A,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
    });

    ctrl.startMonitor();
    expect(clock.activeIntervals().length).toBe(1);
    expect(clock.activeIntervals()[0].delay).toBe(DEFAULT_SSE_MONITOR_INTERVAL_MS);
    expect(clock.activeIntervals()[0].unrefed).toBe(true);

    ctrl.stop();
    expect(clock.activeIntervals().length).toBe(0);
    expect(ctrl.isStopped()).toBe(true);
  });

  test("wall-clock jump (> interval + 15s) logs at INFO level with clear sleep/wake or stall wording, tears down active SSE, and wakes", async () => {
    const clock = makeClockHarness();
    const infoLogs: string[] = [];
    const debugLogs: string[] = [];
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => WIFI_A,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
      log: (m) => infoLogs.push(m),
      debug: (m) => debugLogs.push(m),
    });

    const wakes: string[] = [];
    ctrl.wakeController.subscribe((r) => wakes.push(r ?? ""));

    const attempt = ctrl.beginAttempt();
    const manual = makeManualReader();
    const readP = attempt.readChunk(manual.reader);

    // Normal 15s tick => noop.
    clock.advance(15_000);
    expect(ctrl.runMonitorTick().kind).toBe("noop");
    expect(wakes).toEqual([]);
    expect(infoLogs).toEqual([]);

    // Simulate laptop lid close for 5 minutes (clock jumps 300s between ticks).
    clock.jumpWallClock(300_000);
    const res = ctrl.runMonitorTick();
    expect(res.kind).toBe("wall_clock_jump");
    expect(wakes).toEqual(["wall_clock_jump"]);
    expect(attempt.signal.aborted).toBe(true);
    expect(manual.cancelled).toBe(true);

    // Must be logged at INFO level (not debug) with explicit sleep/wake or event-loop stall wording.
    expect(infoLogs.length).toBe(1);
    expect(infoLogs[0]).toContain("wall-clock jump (sleep/wake or event-loop stall");
    expect(debugLogs.some((m) => m.includes("wall-clock jump"))).toBe(false);

    let caught: unknown;
    try {
      await readP;
    } catch (e) {
      caught = e;
    } finally {
      attempt.dispose();
    }
    expect(caught).toBeInstanceOf(SseWatchdogError);
    expect((caught as SseWatchdogError).reason).toBe("wall_clock_jump");
  });

  test("offline -> online interface recovery immediately wakes backoff sleep", () => {
    const clock = makeClockHarness();
    let ifaces: NetworkInterfacesMap = OFFLINE_MACOS;
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => ifaces,
      now: clock.now,
    });
    const wakes: string[] = [];
    ctrl.wakeController.subscribe((r) => wakes.push(r ?? ""));

    expect(ctrl.shouldSkipFetchForOffline()).toBe(true);
    clock.advance(15_000);
    expect(ctrl.runMonitorTick().kind).toBe("noop");

    // Wi-Fi reconnects
    ifaces = WIFI_A;
    clock.advance(15_000);
    expect(ctrl.runMonitorTick()).toEqual({ kind: "network_restored" });
    expect(wakes).toEqual(["network_restored"]);
    expect(ctrl.shouldSkipFetchForOffline()).toBe(false);
  });

  test("complete Wi-Fi -> Hotspot IP switch (zero overlap) aborts stale SSE and wakes", async () => {
    const clock = makeClockHarness();
    let ifaces: NetworkInterfacesMap = WIFI_A;
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => ifaces,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    const wakes: string[] = [];
    ctrl.wakeController.subscribe((r) => wakes.push(r ?? ""));

    const attempt = ctrl.beginAttempt();
    ctrl.markConnected();
    const manual = makeManualReader();
    const readP = attempt.readChunk(manual.reader);

    ifaces = HOTSPOT_B;
    clock.advance(15_000);
    expect(ctrl.runMonitorTick()).toEqual({ kind: "network_changed", overlap: false });
    expect(wakes).toEqual(["network_switched"]);
    expect(attempt.signal.aborted).toBe(true);

    let caught: unknown;
    try {
      await readP;
    } catch (e) {
      caught = e;
    } finally {
      attempt.dispose();
    }
    expect((caught as SseWatchdogError).reason).toBe("network_switched");
  });

  test("secondary interface churn WITH address overlap does NOT disrupt healthy SSE, but wakes sleeping SSE", () => {
    const clock = makeClockHarness();
    let ifaces: NetworkInterfacesMap = {
      eth0: [{ address: "10.0.0.10", family: "IPv4", internal: false }],
    };
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => ifaces,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    const wakes: string[] = [];
    ctrl.wakeController.subscribe((r) => wakes.push(r ?? ""));

    // Healthy connected SSE
    const attempt = ctrl.beginAttempt();
    ctrl.markConnected();
    ifaces = {
      eth0: [{ address: "10.0.0.10", family: "IPv4", internal: false }],
      veth1: [{ address: "172.17.0.5", family: "IPv4", internal: false }],
    };
    clock.advance(15_000);
    expect(ctrl.runMonitorTick()).toEqual({ kind: "network_changed", overlap: true });
    expect(attempt.signal.aborted).toBe(false);
    expect(wakes).toEqual([]);
    attempt.dispose();

    // Now SSE is sleeping in backoff and another secondary interface changes => wakes reconnect.
    ctrl.setSleeping(true);
    ifaces = {
      eth0: [{ address: "10.0.0.10", family: "IPv4", internal: false }],
    };
    clock.advance(15_000);
    expect(ctrl.runMonitorTick()).toEqual({ kind: "network_changed", overlap: true });
    expect(wakes).toEqual(["network_changed"]);
  });

  test("loopback Hub URL never skips fetch even when no external NIC exists", () => {
    const ctrl = createSseSelfHealController({
      hubUrl: "http://127.0.0.1:9200",
      networkInterfaces: () => OFFLINE_MACOS,
    });
    expect(ctrl.isLoopbackHub).toBe(true);
    expect(ctrl.shouldSkipFetchForOffline()).toBe(false);
  });
});

describe("Heartbeat reverse-trigger (reportStatus -> wake SSE)", () => {
  test("#3798 report sustained loss across retries, never startup, recovery or deliberate silence", () => {
    let now = 0, superseded = false;
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.example.org", now: () => now, isSuperseded: () => superseded,
    });
    try {
      now += 150_000;
      expect(ctrl.shouldReportRetry()).toBe(false);
      ctrl.startMonitor(); // no network interface yet, so no fetch
      now += 119_999;
      expect(ctrl.shouldReportRetry()).toBe(false);
      ctrl.beginAttempt().dispose();
      now++;
      expect(ctrl.shouldReportRetry()).toBe(true);
      const prior = ctrl.beginAttempt();
      const live = ctrl.beginAttempt();
      ctrl.markConnected();
      prior.dispose();
      now += 180_000;
      expect(ctrl.isConnected()).toBe(true);
      expect(ctrl.shouldReportRetry()).toBe(false);
      live.dispose();
      expect(ctrl.shouldReportRetry()).toBe(false);
      now += 120_000;
      superseded = true;
      expect(ctrl.shouldReportRetry()).toBe(false);
      superseded = false;
      expect(ctrl.shouldReportRetry()).toBe(true);
      ctrl.stop();
      expect(ctrl.shouldReportRetry()).toBe(false);
    } finally { ctrl.stop(); }
  });

  test("wakes SSE when disconnected and sleeping; no-op when connected or superseded", () => {
    const clock = makeClockHarness();
    let superseded = false;
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => OFFLINE_MACOS, // even if OS NIC view looks empty
      isSuperseded: () => superseded,
      now: clock.now,
    });
    const wakes: string[] = [];
    ctrl.wakeController.subscribe((r) => wakes.push(r ?? ""));

    // Before SSE starts => no wake
    expect(ctrl.onHeartbeatSuccess()).toBe(false);

    // SSE started and sleeping => wakes immediately AND grants offline-skip grace
    ctrl.setSleeping(true);
    expect(ctrl.onHeartbeatSuccess()).toBe(true);
    expect(wakes).toEqual(["heartbeat_ok"]);
    expect(ctrl.shouldSkipFetchForOffline()).toBe(false);

    // Grace expires after 30s
    clock.advance(31_000);
    expect(ctrl.shouldSkipFetchForOffline()).toBe(true);

    // Superseded => refuses to wake (no #507 flapping)
    superseded = true;
    expect(ctrl.onHeartbeatSuccess()).toBe(false);
    expect(wakes).toEqual(["heartbeat_ok"]);

    // Connected => refuses to wake
    superseded = false;
    const attempt = ctrl.beginAttempt();
    ctrl.setSleeping(false);
    ctrl.markConnected();
    expect(ctrl.onHeartbeatSuccess()).toBe(false);
    attempt.dispose();
  });
});

describe("End-to-end superviseChild + SseSelfHealController self-healing lifecycle", () => {
  test("90s zombie -> offline silent wait (0 fetches) -> Wi-Fi restore wakes in <=3s -> heartbeat wakes 5m slow mode", async () => {
    const clock = makeClockHarness();
    let ifaces: NetworkInterfacesMap = WIFI_A;
    let fetchCount = 0;
    let shouldFailFetch = false;
    let stopLoop = false;
    let currentReader: ReturnType<typeof makeManualReader> | null = null;
    const errors: string[] = [];

    const selfHeal = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => ifaces,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn,
    });
    selfHeal.startMonitor();

    const loopPromise = superviseChild({
      label: "sse-e2e",
      shutdownGate: () => stopLoop || selfHeal.isStopped(),
      baseDelayMs: 1_000,
      maxDelayMs: 30_000,
      jitterRatio: 0,
      firstRetrySpreadMs: 0,
      abandonAfterMs: 60_000,
      slowRetryAfterAbandonMs: 300_000,
      wakeController: selfHeal.wakeController,
      wakeJitterMs: selfHeal.wakeJitterMs,
      onSleepStateChange: (s) => selfHeal.setSleeping(s),
      onError: (e: unknown) => errors.push(e instanceof SseWatchdogError ? e.reason : String(e)),
      sleep: clock.sleep,
      random: () => 0.5, // wakeJitter = 1500ms
      now: clock.now,
      runOnce: async (ctrl) => {
        if (selfHeal.shouldSkipFetchForOffline()) {
          ctrl.deferNextAttempt(selfHeal.offlineFallbackWaitMs, { interruptible: true });
          return;
        }
        const attempt = selfHeal.beginAttempt();
        try {
          fetchCount++;
          if (shouldFailFetch) {
            throw new Error("hub unreachable");
          }
          const manual = makeManualReader();
          currentReader = manual;
          await attempt.fetchWithTimeout(async () => ({ ok: true }));
          selfHeal.markConnected();
          ctrl.markStable();
          while (true) {
            const { done } = await attempt.readChunk(manual.reader);
            if (done) break;
          }
        } finally {
          attempt.dispose();
        }
      },
    });

    await flush();
    expect(fetchCount).toBe(1);
    expect(selfHeal.isConnected()).toBe(true);

    // 1. Half-open zombie (NAT silently drops TCP while Wi-Fi is still up):
    //    no keepalive for 90s -> read_idle_timeout watchdog tears it down.
    clock.advance(89_000);
    await flush();
    expect(selfHeal.isConnected()).toBe(true);
    clock.advance(1_000); // hits 90_000ms read_idle_timeout
    await flush();
    expect(errors).toContain("read_idle_timeout");
    expect(selfHeal.isConnected()).toBe(false);

    // Now drop all network interfaces before reconnect so next runOnce enters offline silent wait.
    ifaces = OFFLINE_MACOS;
    clock.advance(1_000); // base retry wakes -> sees offline -> defers 5m silently
    await flush();

    // Advance 2 minutes while completely offline: ZERO extra fetch() calls!
    const fetchesWhileOffline = fetchCount;
    clock.advance(120_000);
    await flush();
    expect(fetchCount).toBe(fetchesWhileOffline);

    // 2. Wi-Fi returns -> 15s monitor detects network_restored -> wakes in 1.5s jitter!
    ifaces = WIFI_A;
    clock.advance(15_000); // monitor fires network_restored
    await flush();
    clock.advance(1_500); // anti-storm wake jitter completes
    await flush();
    expect(fetchCount).toBe(fetchesWhileOffline + 1);
    expect(selfHeal.isConnected()).toBe(true);

    // 3. Hub goes down for >60s -> supervisor enters 5-minute slow retry.
    shouldFailFetch = true;
    currentReader?.close();
    await flush();
    for (let i = 0; i < 10; i++) {
      clock.advance(30_000);
      await flush();
    }
    const fetchesInSlowMode = fetchCount;
    expect(selfHeal.isConnected()).toBe(false);

    // 4. Hub recovers and reportStatus heartbeat succeeds -> wakes SSE out of 5m sleep in 1.5s!
    shouldFailFetch = false;
    expect(selfHeal.onHeartbeatSuccess()).toBe(true);
    await flush();
    clock.advance(1_500);
    await flush();
    expect(fetchCount).toBe(fetchesInSlowMode + 1);
    expect(selfHeal.isConnected()).toBe(true);

    stopLoop = true;
    selfHeal.stop();
    await loopPromise;
    expect(clock.activeIntervals().length).toBe(0);
    expect(clock.activeTimeouts().length).toBe(0);
  });
});

describe("cli.ts wiring (#5986)", () => {
  const cli = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");

  test("connectSSE wires sseSelfHeal monitor, wakeController, offline silent skip, and watched fetch/read", () => {
    const start = cli.indexOf("async function connectSSE(");
    const end = cli.indexOf("\n// ── 启动 ──", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = cli.slice(start, end);

    expect(body).toContain("sseSelfHeal.startMonitor()");
    expect(body).toContain("wakeController: sseSelfHeal.wakeController");
    expect(body).toContain("wakeJitterMs: sseSelfHeal.wakeJitterMs");
    expect(body).toContain("onSleepStateChange: (sleeping) => sseSelfHeal.setSleeping(sleeping)");
    expect(body).toContain("sseSelfHeal.shouldSkipFetchForOffline()");
    expect(body).toContain("ctrl.deferNextAttempt(sseSelfHeal.offlineFallbackWaitMs, { interruptible: true })");
    expect(body).toContain("sseSelfHeal.beginAttempt()");
    expect(body).toContain("attempt.fetchWithTimeout(");
    expect(body).toContain("attempt.readChunk(reader)");
    expect(body).toContain("sseSelfHeal.markConnected({ keepaliveMs: ev.keepalive_ms })");
    expect(body).toContain("attempt.dispose()");
  });

  test("cli.ts wires ANET_SSE_READ_IDLE_TIMEOUT_MS env override and INFO logger into sseSelfHeal", () => {
    expect(cli).toContain("readIdleTimeoutEnv: process.env[SSE_READ_IDLE_TIMEOUT_ENV]");
    expect(cli).toContain("const log = (msg: string) => _log(\"info\", 1, msg);");
    const initStart = cli.indexOf("const sseSelfHeal = createSseSelfHealController(");
    const initEnd = cli.indexOf("});", initStart);
    expect(initStart).toBeGreaterThan(-1);
    const initBlock = cli.slice(initStart, initEnd);
    expect(initBlock).toContain("log,");
    expect(initBlock).toContain("warn,");
  });

  test("reportStatus wakes SSE on non-offline success and shutdown stops sseSelfHeal", () => {
    expect(cli).toContain('if (rawStatus !== "offline") sseSelfHeal.onHeartbeatSuccess();');
    expect(cli).toContain("sseSelfHeal.stop();");
  });
});

describe("Configurable & adaptive SSE read-idle watchdog (#5986 follow-up)", () => {
  test("parseSseReadIdleTimeoutEnv validates positive range [5s, 24h] and rejects bad values", () => {
    expect(parseSseReadIdleTimeoutEnv(undefined)).toBeUndefined();
    expect(parseSseReadIdleTimeoutEnv("")).toBeUndefined();
    expect(parseSseReadIdleTimeoutEnv("   ")).toBeUndefined();
    expect(parseSseReadIdleTimeoutEnv("abc")).toBeUndefined();
    expect(parseSseReadIdleTimeoutEnv("0")).toBeUndefined();
    expect(parseSseReadIdleTimeoutEnv("-10000")).toBeUndefined();
    expect(parseSseReadIdleTimeoutEnv(String(MIN_SSE_READ_IDLE_TIMEOUT_MS - 1))).toBeUndefined();
    expect(parseSseReadIdleTimeoutEnv(String(MAX_SSE_READ_IDLE_TIMEOUT_MS + 1))).toBeUndefined();
    expect(parseSseReadIdleTimeoutEnv("Infinity")).toBeUndefined();

    expect(parseSseReadIdleTimeoutEnv(" 120000 ")).toBe(120_000);
    expect(parseSseReadIdleTimeoutEnv(String(MIN_SSE_READ_IDLE_TIMEOUT_MS))).toBe(MIN_SSE_READ_IDLE_TIMEOUT_MS);
    expect(parseSseReadIdleTimeoutEnv(String(MAX_SSE_READ_IDLE_TIMEOUT_MS))).toBe(MAX_SSE_READ_IDLE_TIMEOUT_MS);
  });

  test("resolveAdaptiveReadIdleTimeoutMs scales 3x keepalive_ms with floor/cap and falls back to 90s for old Hubs", () => {
    expect(resolveAdaptiveReadIdleTimeoutMs(undefined)).toBe(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS);
    expect(resolveAdaptiveReadIdleTimeoutMs(null)).toBe(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS);
    expect(resolveAdaptiveReadIdleTimeoutMs("60000")).toBe(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS);
    expect(resolveAdaptiveReadIdleTimeoutMs(0)).toBe(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS);
    expect(resolveAdaptiveReadIdleTimeoutMs(-30_000)).toBe(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS);
    expect(resolveAdaptiveReadIdleTimeoutMs(Number.NaN)).toBe(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS);

    expect(resolveAdaptiveReadIdleTimeoutMs(30_000)).toBe(90_000);
    expect(resolveAdaptiveReadIdleTimeoutMs(60_000)).toBe(180_000);
    expect(resolveAdaptiveReadIdleTimeoutMs(120_000)).toBe(360_000);
    expect(resolveAdaptiveReadIdleTimeoutMs(1_000)).toBe(MIN_ADAPTIVE_SSE_READ_IDLE_TIMEOUT_MS);
    expect(resolveAdaptiveReadIdleTimeoutMs(1e12)).toBe(MAX_SSE_READ_IDLE_TIMEOUT_MS);
  });

  test("adapts active stream watchdog to 3x Hub connected.keepalive_ms (e.g. 60s -> 180s) without disconnecting at 90s", async () => {
    const clock = makeClockHarness();
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      networkInterfaces: () => WIFI_A,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    const attempt = ctrl.beginAttempt();
    const manual = makeManualReader();

    // First chunk is the Hub's connected event advertising keepalive_ms = 60_000.
    const firstRead = attempt.readChunk(manual.reader);
    manual.pushText('data: {"type":"connected","keepalive_ms":60000}\n\n');
    await firstRead;
    ctrl.markConnected({ keepaliveMs: 60_000 });

    expect(ctrl.getEffectiveReadIdleTimeoutMs()).toBe(180_000);
    expect(attempt.getReadIdleTimeoutMs()).toBe(180_000);

    // Must survive past the old hardcoded 90s and up to 179_999ms without aborting!
    const idleRead = attempt.readChunk(manual.reader);
    clock.advance(95_000);
    await flush();
    expect(attempt.signal.aborted).toBe(false);

    clock.advance(84_999);
    await flush();
    expect(attempt.signal.aborted).toBe(false);

    // Hits 180_000ms => aborts cleanly.
    clock.advance(1);
    let caught: unknown;
    try {
      await idleRead;
    } catch (e) {
      caught = e;
    } finally {
      attempt.dispose();
    }
    expect(caught).toBeInstanceOf(SseWatchdogError);
    expect((caught as SseWatchdogError).reason).toBe("read_idle_timeout");
    expect((caught as SseWatchdogError).message).toContain("180000ms");
  });

  test("explicit ANET_SSE_READ_IDLE_TIMEOUT_MS env overrides Hub keepalive_ms; invalid env warns and falls back", async () => {
    const clock = makeClockHarness();
    const ctrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      readIdleTimeoutEnv: "120000",
      networkInterfaces: () => WIFI_A,
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    const attempt = ctrl.beginAttempt();
    const manual = makeManualReader();
    const firstRead = attempt.readChunk(manual.reader);
    manual.pushText('data: {"type":"connected","keepalive_ms":60000}\n\n');
    await firstRead;
    ctrl.markConnected({ keepaliveMs: 60_000 });

    // Env override (120s) stays authoritative over Hub 3x60s=180s.
    expect(ctrl.getEffectiveReadIdleTimeoutMs()).toBe(120_000);

    const idleRead = attempt.readChunk(manual.reader);
    clock.advance(119_999);
    await flush();
    expect(attempt.signal.aborted).toBe(false);
    clock.advance(1);
    let caught: unknown;
    try {
      await idleRead;
    } catch (e) {
      caught = e;
    } finally {
      attempt.dispose();
    }
    expect(caught).toBeInstanceOf(SseWatchdogError);
    expect((caught as SseWatchdogError).reason).toBe("read_idle_timeout");
    expect((caught as SseWatchdogError).message).toContain("120000ms");

    // Invalid env logs a warning and falls back smoothly to Hub keepalive_ms / default 90s.
    const warnings: string[] = [];
    const fallbackCtrl = createSseSelfHealController({
      hubUrl: "https://hub.anet.sh",
      readIdleTimeoutEnv: "not-a-number",
      networkInterfaces: () => WIFI_A,
      warn: (m) => warnings.push(m),
    });
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain(SSE_READ_IDLE_TIMEOUT_ENV);
    expect(fallbackCtrl.getEffectiveReadIdleTimeoutMs()).toBe(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS);

    const fallbackAttempt = fallbackCtrl.beginAttempt();
    fallbackCtrl.markConnected({ keepaliveMs: undefined }); // older Hub without keepalive_ms
    expect(fallbackCtrl.getEffectiveReadIdleTimeoutMs()).toBe(DEFAULT_SSE_READ_IDLE_TIMEOUT_MS);
    fallbackCtrl.markConnected({ keepaliveMs: 50_000 }); // newer Hub adapts to 150s
    expect(fallbackCtrl.getEffectiveReadIdleTimeoutMs()).toBe(150_000);
    fallbackAttempt.dispose();
  });
});
