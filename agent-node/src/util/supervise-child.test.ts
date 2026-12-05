// Coverage for the shared supervisor loop. Uses an injected sleep + random
// + now so every test runs in microseconds — no real timers, no flake.

import { describe, expect, test } from "bun:test";
import { createSupervisorWakeController, superviseChild } from "./supervise-child";

/**
 * Fake clock + sleep + random. `tick(ms)` advances the clock and resolves
 * any pending sleeps whose deadline has elapsed. Respects `AbortSignal` so
 * external `wake()` tests run deterministically with zero real timers.
 */
function makeHarness(opts?: { jitterAt?: number }) {
  let nowMs = 0;
  const pending: { deadline: number; resolve: () => void; cleanup?: () => void }[] = [];
  return {
    sleep: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (ms <= 0 || signal?.aborted) { resolve(); return; }
        const entry: { deadline: number; resolve: () => void; cleanup?: () => void } = {
          deadline: nowMs + ms,
          resolve,
        };
        if (signal) {
          const onAbort = () => {
            const idx = pending.indexOf(entry);
            if (idx !== -1) pending.splice(idx, 1);
            resolve();
          };
          entry.cleanup = () => signal.removeEventListener("abort", onAbort);
          signal.addEventListener("abort", onAbort, { once: true });
        }
        pending.push(entry);
      }),
    random: () => opts?.jitterAt ?? 0.5,
    now: () => nowMs,
    pendingCount: () => pending.length,
    tick(ms: number) {
      nowMs += ms;
      // Resolve any sleep whose deadline has now passed.
      const ready = pending.filter((p) => p.deadline <= nowMs);
      for (const r of ready) {
        const idx = pending.indexOf(r);
        if (idx !== -1) pending.splice(idx, 1);
        r.cleanup?.();
        r.resolve();
      }
    },
    drainAll() {
      while (pending.length > 0) {
        const next = pending.shift()!;
        nowMs = Math.max(nowMs, next.deadline);
        next.cleanup?.();
        next.resolve();
      }
    },
  };
}

describe("superviseChild — shutdown gate stops the loop", () => {
  test("shutdownGate=true from the start → runOnce never called", async () => {
    let calls = 0;
    await superviseChild({
      label: "test",
      shutdownGate: () => true,
      runOnce: async () => { calls++; },
    });
    expect(calls).toBe(0);
  });

  test("shutdownGate flips true after first iteration → exactly one runOnce", async () => {
    const h = makeHarness();
    let calls = 0;
    let stop = false;
    const p = superviseChild({
      label: "test",
      shutdownGate: () => stop,
      runOnce: async () => { calls++; stop = true; },
      sleep: h.sleep, random: h.random, now: h.now,
    });
    await p;
    expect(calls).toBe(1);
  });
});

describe("superviseChild — backoff growth + cap", () => {
  test("waits double the delay each iteration, capping at maxDelayMs", async () => {
    const h = makeHarness();
    const waits: number[] = [];
    let iter = 0;
    const stops = 8;
    const p = superviseChild({
      label: "backoff-test",
      shutdownGate: () => iter >= stops,
      runOnce: async () => { iter++; },
      baseDelayMs: 1000,
      maxDelayMs: 5000,
      jitterRatio: 0,  // deterministic
      onRetryWait: (waitMs, _delay) => { waits.push(waitMs); },
      sleep: h.sleep, random: h.random, now: h.now,
    });
    // Advance time enough for all sleeps to clear.
    const drain = (async () => {
      for (let i = 0; i < stops; i++) {
        h.tick(10_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    // base=1000, doubles 2000, 4000, capped at 5000, 5000, 5000…
    expect(waits.slice(0, 5)).toEqual([1000, 2000, 4000, 5000, 5000]);
  });
});

describe("superviseChild — runOnce that returns WITHOUT markStable is treated as failed (regression pin)", () => {
  // Pre-refactor connectSSE reset its backoff anytime fetch returned 200,
  // even if the SSE stream then dropped immediately without a "connected"
  // event. That meant a hub that 200s + drops every iteration produced a
  // hot ~1s reconnect loop instead of progressive backoff. The migrated
  // connectSSE only calls ctrl.markStable() on the "connected" event,
  // matching this helper's contract: clean runOnce return ≠ stable.
  // This test pins that contract so a future "convenience" patch can't
  // restore the old hot-loop.
  test("runOnce that returns cleanly without markStable → backoff doubles", async () => {
    const h = makeHarness();
    const waits: number[] = [];
    let iter = 0;
    const p = superviseChild({
      label: "no-markstable",
      shutdownGate: () => iter >= 4,
      runOnce: async () => { iter++; /* clean return, NO markStable */ },
      baseDelayMs: 1000,
      maxDelayMs: 30_000,
      jitterRatio: 0,
      onRetryWait: (w) => waits.push(w),
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 5; i++) {
        h.tick(60_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    // 4 iterations, no markStable → waits double each time: 1000, 2000, 4000
    // (no wait after the 4th iter triggers shutdown).
    expect(waits).toEqual([1000, 2000, 4000]);
  });
});

describe("superviseChild — markStable resets backoff", () => {
  test("after iteration that calls markStable, next wait is baseDelayMs again", async () => {
    const h = makeHarness();
    const waits: number[] = [];
    let iter = 0;
    const p = superviseChild({
      label: "stable-test",
      shutdownGate: () => iter >= 5,
      runOnce: async (ctrl) => {
        iter++;
        if (iter === 3) ctrl.markStable();
      },
      baseDelayMs: 100,
      maxDelayMs: 5000,
      jitterRatio: 0,
      onRetryWait: (w) => waits.push(w),
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 6; i++) {
        h.tick(10_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    // Iter 1: not stable → wait base=100
    // Iter 2: not stable → wait 200 (doubled)
    // Iter 3: markStable → reset; wait 100
    // Iter 4: not stable → wait 200 (doubled again)
    // Iter 5: shutdownGate fires → no wait after
    expect(waits).toEqual([100, 200, 100, 200]);
  });

  test("markStable called multiple times in one iteration is idempotent", async () => {
    const h = makeHarness();
    let iter = 0;
    const waits: number[] = [];
    const p = superviseChild({
      label: "idemp",
      shutdownGate: () => iter >= 3,
      runOnce: async (ctrl) => {
        iter++;
        ctrl.markStable();
        ctrl.markStable();
        ctrl.markStable();
      },
      baseDelayMs: 100,
      jitterRatio: 0,
      onRetryWait: (w) => waits.push(w),
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 4; i++) {
        h.tick(10_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    // All iterations stable → all waits stay at 100; 3 iters → 2 waits
    expect(waits).toEqual([100, 100]);
  });
});

describe("superviseChild — abandonAfterMs", () => {
  test("calls onAbandon and returns after cumulative downtime exceeds threshold", async () => {
    const h = makeHarness();
    let abandoned = false;
    let iter = 0;
    const p = superviseChild({
      label: "abandon",
      shutdownGate: () => false,  // never shutdown; abandon should fire
      runOnce: async () => {
        iter++;
        // each runOnce takes 100ms of fake time
        h.tick(100);
      },
      baseDelayMs: 50,
      maxDelayMs: 200,
      jitterRatio: 0,
      abandonAfterMs: 500,
      onAbandon: () => { abandoned = true; },
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      // Walk clock forward step by step until p resolves.
      for (let i = 0; i < 50 && !abandoned; i++) {
        h.tick(100);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    expect(abandoned).toBe(true);
  });

  test("markStable in any iteration resets downtime — abandon never fires", async () => {
    const h = makeHarness();
    let abandoned = false;
    let iter = 0;
    const p = superviseChild({
      label: "no-abandon",
      shutdownGate: () => iter >= 5,
      runOnce: async (ctrl) => {
        iter++;
        ctrl.markStable();
        h.tick(2000);  // each iter "lasts" 2s, but downtime resets each time
      },
      abandonAfterMs: 1000,
      onAbandon: () => { abandoned = true; },
      jitterRatio: 0,
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 10; i++) {
        h.tick(10_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    expect(abandoned).toBe(false);
  });
});

describe("superviseChild — slowRetryAfterAbandonMs", () => {
  test("keeps probing after the abandon threshold and fires onAbandon only once", async () => {
    const h = makeHarness();
    let abandonCalls = 0;
    let iterations = 0;
    let stable = false;
    const p = superviseChild({
      label: "slow-retry",
      shutdownGate: () => stable,
      runOnce: async (ctrl) => {
        iterations++;
        h.tick(100);
        if (stable) ctrl.markStable();
      },
      baseDelayMs: 50,
      maxDelayMs: 200,
      jitterRatio: 0,
      abandonAfterMs: 500,
      slowRetryAfterAbandonMs: 60_000,
      onAbandon: () => { abandonCalls++; },
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      // The slow cadence is 60s of fake time, so the clock has to jump that
      // far for the fake sleep to resolve.
      for (let i = 0; i < 8 && !stable; i++) {
        h.tick(60_000);
        await new Promise((r) => setImmediate(r));
      }
      stable = true;
      h.drainAll();
      await new Promise((r) => setImmediate(r));
    })();
    await Promise.all([p, drain]);
    // The supervisor never gave up: it kept retrying past the threshold.
    expect(iterations).toBeGreaterThan(3);
    // The milestone is reported once per outage, not once per attempt.
    expect(abandonCalls).toBe(1);
  });

  test("slow mode keeps a fixed cadence instead of falling back to the exponential backoff", async () => {
    const h = makeHarness();
    const waits: number[] = [];
    let iterations = 0;
    let stop = false;
    const p = superviseChild({
      label: "slow-cadence",
      shutdownGate: () => stop,
      runOnce: async () => { iterations++; h.tick(100); },
      baseDelayMs: 50,
      maxDelayMs: 200,
      jitterRatio: 0,
      abandonAfterMs: 500,
      slowRetryAfterAbandonMs: 60_000,
      onRetryWait: (waitMs) => { waits.push(waitMs); },
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 8 && iterations < 6; i++) {
        h.tick(60_000);
        await new Promise((r) => setImmediate(r));
      }
      stop = true;
      h.drainAll();
      await new Promise((r) => setImmediate(r));
    })();
    await Promise.all([p, drain]);
    // The first wait uses the normal backoff; every wait after the abandon
    // threshold uses the slow cadence (never maxDelayMs=200).
    expect(waits.length).toBeGreaterThan(1);
    expect(waits[0]).toBeLessThan(60_000);
    for (const w of waits.slice(1)) expect(w).toBe(60_000);
  });

  test("without slowRetryAfterAbandonMs the supervisor still stops for good", async () => {
    const h = makeHarness();
    let abandonCalls = 0;
    let iterations = 0;
    const p = superviseChild({
      label: "hard-abandon",
      shutdownGate: () => false,
      runOnce: async () => { iterations++; h.tick(100); },
      baseDelayMs: 50,
      maxDelayMs: 200,
      jitterRatio: 0,
      abandonAfterMs: 500,
      onAbandon: () => { abandonCalls++; },
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 50 && abandonCalls === 0; i++) {
        h.tick(100);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    expect(abandonCalls).toBe(1);
    // The loop returned: no further iterations after the abandon.
    const after = iterations;
    h.tick(10_000);
    await new Promise((r) => setImmediate(r));
    expect(iterations).toBe(after);
  });
});

describe("superviseChild — runOnce error handling", () => {
  test("runOnce throws → onError fires, loop continues", async () => {
    const h = makeHarness();
    const errors: string[] = [];
    let iter = 0;
    const p = superviseChild({
      label: "thrower",
      shutdownGate: () => iter >= 3,
      runOnce: async () => {
        iter++;
        throw new Error(`boom-${iter}`);
      },
      jitterRatio: 0,
      onError: (e: any) => errors.push(String(e?.message || e)),
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 4; i++) {
        h.tick(10_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    expect(errors).toEqual(["boom-1", "boom-2", "boom-3"]);
  });

  test("runOnce throws AND shutdownGate goes true → loop exits, no further iteration", async () => {
    const h = makeHarness();
    let iter = 0;
    let stop = false;
    const p = superviseChild({
      label: "throw-and-stop",
      shutdownGate: () => stop,
      runOnce: async () => {
        iter++;
        stop = true;
        throw new Error("boom");
      },
      jitterRatio: 0,
      onError: () => {},
      sleep: h.sleep, random: h.random, now: h.now,
    });
    await p;
    expect(iter).toBe(1);
  });
});

describe("superviseChild — jitter range", () => {
  test("jitterRatio=0.25 + random=0 → -25% of delay (lower bound)", async () => {
    const h = makeHarness({ jitterAt: 0 });  // random()=0 → jitter = delay * 0.25 * -1
    let iter = 0;
    const waits: number[] = [];
    const p = superviseChild({
      label: "jitter-low",
      shutdownGate: () => iter >= 2,
      runOnce: async () => { iter++; },
      baseDelayMs: 1000,
      jitterRatio: 0.25,
      onRetryWait: (w) => waits.push(w),
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 3; i++) {
        h.tick(10_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    // delay=1000, jitter = 1000 * 0.25 * (0*2-1) = -250 → waitMs = 750
    expect(waits[0]).toBe(750);
  });

  test("jitterRatio=0.25 + random=1 → +25% of delay (upper bound)", async () => {
    const h = makeHarness({ jitterAt: 1 });  // random()=1 → jitter = delay * 0.25 * 1
    let iter = 0;
    const waits: number[] = [];
    const p = superviseChild({
      label: "jitter-high",
      shutdownGate: () => iter >= 2,
      runOnce: async () => { iter++; },
      baseDelayMs: 1000,
      jitterRatio: 0.25,
      onRetryWait: (w) => waits.push(w),
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 3; i++) {
        h.tick(10_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    // delay=1000, jitter = +250 → 1250
    expect(waits[0]).toBe(1250);
  });

  test("jitterRatio=0 → deterministic waits at exact delay", async () => {
    const h = makeHarness();
    let iter = 0;
    const waits: number[] = [];
    const p = superviseChild({
      label: "no-jitter",
      shutdownGate: () => iter >= 3,
      runOnce: async () => { iter++; },
      baseDelayMs: 1000,
      jitterRatio: 0,
      onRetryWait: (w) => waits.push(w),
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 4; i++) {
        h.tick(10_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    // 3 iters → 2 waits (no wait after the last iter that triggers shutdown).
    expect(waits).toEqual([1000, 2000]);
  });

  test("waitMs floor 100 enforces minimum wait even with tiny base + negative jitter", async () => {
    const h = makeHarness({ jitterAt: 0 });
    let iter = 0;
    const waits: number[] = [];
    const p = superviseChild({
      label: "tiny",
      shutdownGate: () => iter >= 2,
      runOnce: async () => { iter++; },
      baseDelayMs: 10,
      jitterRatio: 0.9,  // jitter = 10 * 0.9 * -1 = -9 → would be 1 if no floor
      onRetryWait: (w) => waits.push(w),
      sleep: h.sleep, random: h.random, now: h.now,
    });
    const drain = (async () => {
      for (let i = 0; i < 3; i++) {
        h.tick(10_000);
        await new Promise((r) => setImmediate(r));
      }
    })();
    await Promise.all([p, drain]);
    expect(waits[0]).toBe(100);
  });
});

describe("superviseChild — defensive contract", () => {
  test("returns (does not throw) when runOnce never resolves and shutdown flips", async () => {
    // Pathological: runOnce hangs forever. If shutdownGate flips, the
    // helper can't unblock the in-flight runOnce — it'd return only
    // when runOnce settles. This test pins that behaviour (the
    // alternative — externally cancelling runOnce — is a future
    // enhancement out of v0.11 scope).
    //
    // We trigger the path by resolving runOnce after a short delay
    // AND flipping the gate during it.
    const h = makeHarness();
    let resolved = false;
    let stop = false;
    let runOnceResolve: () => void = () => {};
    const p = superviseChild({
      label: "hang-then-shutdown",
      shutdownGate: () => stop,
      runOnce: () => new Promise<void>((r) => { runOnceResolve = r; }),
      jitterRatio: 0,
      sleep: h.sleep, random: h.random, now: h.now,
    });
    // Schedule the unblock + the gate flip on next tick.
    setTimeout(() => {
      stop = true;
      runOnceResolve();
    }, 0);
    await p.then(() => { resolved = true; });
    expect(resolved).toBe(true);
  });
});

describe("superviseChild — external wakeController (#5986)", () => {
  const flush = () => new Promise((r) => setImmediate(r));

  test("wake() interrupts a 5-minute slow-retry sleep with anti-storm wakeJitterMs and resets backoff", async () => {
    const h = makeHarness({ jitterAt: 0.5 }); // wakeJitterMs=3000 => 1500ms jitter
    const wakeCtrl = createSupervisorWakeController();
    const waits: number[] = [];
    const wakes: Array<{ reason?: string; jitterMs: number }> = [];
    let iterations = 0;
    let stop = false;

    const p = superviseChild({
      label: "wake-slow",
      shutdownGate: () => stop,
      runOnce: async () => {
        iterations++;
        h.tick(100);
      },
      baseDelayMs: 1_000,
      maxDelayMs: 10_000,
      jitterRatio: 0,
      abandonAfterMs: 2_000,
      slowRetryAfterAbandonMs: 300_000,
      wakeController: wakeCtrl,
      wakeJitterMs: 3_000,
      onRetryWait: (w) => waits.push(w),
      onWake: (reason, jitterMs) => wakes.push({ reason, jitterMs }),
      sleep: h.sleep,
      random: h.random,
      now: h.now,
    });

    // Advance until supervisor enters 300_000ms slow retry sleep.
    for (let i = 0; i < 10 && !waits.includes(300_000); i++) {
      h.tick(10_000);
      await flush();
    }
    expect(waits.at(-1)).toBe(300_000);
    const itersBeforeWake = iterations;

    // Wake during the 5-minute sleep (only 5s elapsed out of 300s).
    h.tick(5_000);
    await flush();
    expect(iterations).toBe(itersBeforeWake);

    wakeCtrl.wake("network_restored");
    await flush();
    // Anti-storm jitter (1500ms) holds before running immediately.
    expect(wakes).toEqual([{ reason: "network_restored", jitterMs: 1_500 }]);
    expect(iterations).toBe(itersBeforeWake);

    // After 1500ms jitter elapses, next iteration runs without waiting 295s!
    stop = false;
    h.tick(1_500);
    await flush();
    expect(iterations).toBe(itersBeforeWake + 1);

    stop = true;
    wakeCtrl.wake("shutdown");
    h.drainAll();
    await p;
  });

  test("wake() never extends a sleep beyond its remaining duration", async () => {
    const h = makeHarness({ jitterAt: 0.99 }); // raw jitter = 2970ms
    const wakeCtrl = createSupervisorWakeController();
    const wakes: number[] = [];
    let iterations = 0;

    const p = superviseChild({
      label: "wake-cap-remaining",
      shutdownGate: () => iterations >= 2,
      runOnce: async () => { iterations++; },
      baseDelayMs: 5_000,
      jitterRatio: 0,
      wakeController: wakeCtrl,
      wakeJitterMs: 3_000,
      onWake: (_r, ms) => wakes.push(ms),
      sleep: h.sleep,
      random: h.random,
      now: h.now,
    });

    await flush();
    // 4600ms already elapsed => only 400ms remaining, less than 2970ms jitter.
    h.tick(4_600);
    await flush();
    wakeCtrl.wake("heartbeat_ok");
    await flush();
    expect(wakes).toEqual([400]);

    h.tick(400);
    await flush();
    await p;
    expect(iterations).toBe(2);
  });

  test("multiple rapid wake() calls during one sleep coalesce into a single wake", async () => {
    const h = makeHarness({ jitterAt: 0.5 });
    const wakeCtrl = createSupervisorWakeController();
    const wakes: string[] = [];
    let iterations = 0;

    const p = superviseChild({
      label: "wake-coalesce",
      shutdownGate: () => iterations >= 2,
      runOnce: async () => { iterations++; },
      baseDelayMs: 30_000,
      jitterRatio: 0,
      wakeController: wakeCtrl,
      wakeJitterMs: 2_000,
      onWake: (r) => wakes.push(r ?? ""),
      sleep: h.sleep,
      random: h.random,
      now: h.now,
    });

    await flush();
    wakeCtrl.wake("first");
    wakeCtrl.wake("second");
    wakeCtrl.wake("third");
    await flush();
    expect(wakes).toEqual(["first"]);

    h.tick(1_000);
    await flush();
    await p;
    expect(iterations).toBe(2);
  });

  test("wake() does NOT interrupt a non-interruptible deferNextAttempt (#507 superseded floor)", async () => {
    const h = makeHarness({ jitterAt: 0 });
    const wakeCtrl = createSupervisorWakeController();
    const wakes: string[] = [];
    let iterations = 0;

    const p = superviseChild({
      label: "superseded-protected",
      shutdownGate: () => iterations >= 2,
      runOnce: async (ctrl) => {
        iterations++;
        if (iterations === 1) ctrl.deferNextAttempt(30_000); // default interruptible: false
      },
      baseDelayMs: 1_000,
      jitterRatio: 0,
      wakeController: wakeCtrl,
      wakeJitterMs: 1_000,
      onWake: (r) => wakes.push(r ?? ""),
      sleep: h.sleep,
      random: h.random,
      now: h.now,
    });

    await flush();
    wakeCtrl.wake("heartbeat_ok");
    h.tick(5_000);
    await flush();
    expect(wakes).toEqual([]);
    expect(iterations).toBe(1);

    h.tick(25_000);
    await flush();
    await p;
    expect(iterations).toBe(2);
  });

  test("wake() DOES interrupt an interruptible deferNextAttempt (offline silent wait)", async () => {
    const h = makeHarness({ jitterAt: 0.5 });
    const wakeCtrl = createSupervisorWakeController();
    const wakes: Array<{ reason?: string; ms: number }> = [];
    const sleepStates: boolean[] = [];
    let iterations = 0;

    const p = superviseChild({
      label: "offline-interruptible",
      shutdownGate: () => iterations >= 2,
      runOnce: async (ctrl) => {
        iterations++;
        if (iterations === 1) ctrl.deferNextAttempt(300_000, { interruptible: true });
      },
      baseDelayMs: 1_000,
      jitterRatio: 0,
      wakeController: wakeCtrl,
      wakeJitterMs: 2_000,
      onWake: (reason, ms) => wakes.push({ reason, ms }),
      onSleepStateChange: (s) => sleepStates.push(s),
      sleep: h.sleep,
      random: h.random,
      now: h.now,
    });

    await flush();
    expect(sleepStates).toEqual([true]);

    wakeCtrl.wake("network_restored");
    await flush();
    expect(wakes).toEqual([{ reason: "network_restored", ms: 1_000 }]);

    h.tick(1_000);
    await flush();
    await p;
    expect(iterations).toBe(2);
    expect(sleepStates.at(-1)).toBe(false);
  });

  test("wake() fired during runOnce expedites the immediately following backoff wait", async () => {
    const h = makeHarness({ jitterAt: 0.5 });
    const wakeCtrl = createSupervisorWakeController();
    const waits: number[] = [];
    const wakes: Array<{ reason?: string; ms: number }> = [];
    let iterations = 0;

    const p = superviseChild({
      label: "wake-during-run",
      shutdownGate: () => iterations >= 2,
      runOnce: async () => {
        iterations++;
        if (iterations === 1) {
          // Simulates sleep/wake aborting an in-flight stream and waking immediately.
          wakeCtrl.wake("wall_clock_jump");
          throw new Error("aborted");
        }
      },
      baseDelayMs: 30_000,
      jitterRatio: 0,
      wakeController: wakeCtrl,
      wakeJitterMs: 3_000,
      onError: () => {},
      onRetryWait: (w) => waits.push(w),
      onWake: (reason, ms) => wakes.push({ reason, ms }),
      sleep: h.sleep,
      random: h.random,
      now: h.now,
    });

    await flush();
    // Instead of sleeping 30_000ms, it sleeps only the 1_500ms wake jitter.
    expect(wakes).toEqual([{ reason: "wall_clock_jump", ms: 1_500 }]);
    expect(waits).toEqual([1_500]);

    h.tick(1_500);
    await flush();
    await p;
    expect(iterations).toBe(2);
  });
});
