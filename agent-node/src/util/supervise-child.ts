// Shared supervisor loop for long-running children that may die and need to
// be respawned (a forked worker, an SSE stream reader, a websocket
// connection, …). Both `connectFeishu` (forked worker) and `connectSSE`
// (fetch stream reader) re-implemented the same while-loop + exponential-
// backoff + jitter + stable-uptime-reset pattern with subtle differences;
// this helper consolidates the pattern so adding the next channel-class
// supervisor (wechat / discord / a second hub stream) is a few lines of
// glue, not another copy-paste of the supervisor body.
//
// Contract
// ========
//   superviseChild({label, runOnce, shutdownGate, ...})
//
// `runOnce(ctrl)` runs ONE iteration of the supervised child:
//   - for connectFeishu: spawn a worker subprocess + await its exit
//   - for connectSSE: open a fetch stream + drain it until EOF
// The supervisor calls `runOnce` again after each iteration ends, with
// jittered exponential backoff between iterations.
//
// The controller passed to runOnce exposes `markStable()`. Callers invoke
// this when the iteration has crossed the threshold that counts as
// "actually working" — for connectFeishu it's the worker surviving for
// `stableResetMs`; for connectSSE it's receiving the "connected" event
// (NOT just fetch returning 200, because a hub that 200s then drops the
// stream immediately is not "stable"). markStable resets the backoff to
// `baseDelayMs` AND zeroes the cumulative-downtime counter.
//
// Exceptions thrown by `runOnce` are caught and logged via `opts.onError`;
// they do NOT terminate the supervisor — the next iteration is scheduled
// per backoff. This mirrors the pre-fix connectSSE behaviour (a `catch
// (err)` inside the body that just warned and continued the outer while).
// To intentionally stop the supervisor, set the shutdown gate to true.
//
// Shutdown
// ========
// `shutdownGate()` is consulted (1) before every new iteration and
// (2) after every iteration ends. If true, the supervisor returns
// without scheduling another iteration. The helper does NOT signal /
// kill the child itself — that responsibility stays with the caller's
// top-level shutdown hook (which knows whether it's holding a child
// process handle, a fetch reader, etc.). This keeps the helper free
// of child_process / fetch-specific surface.

export interface DeferNextAttemptOpts {
  /**
   * When true, an external `wakeController.wake()` may interrupt this deferred
   * wait early (used for offline silent waits that should wake as soon as the
   * network comes back). Default false — `#507` superseded backoffs stay
   * non-interruptible so duplicate copies cannot flap.
   */
  interruptible?: boolean;
}

/**
 * External wake signal for `superviseChild` (#5986). Calling `wake(reason)`
 * interrupts an active backoff sleep (subject to `wakeJitterMs` anti-storm
 * spread and non-interruptible `deferNextAttempt` floors).
 */
export interface SupervisorWakeController {
  wake(reason?: string): void;
  subscribe(listener: (reason?: string) => void): () => void;
}

export function createSupervisorWakeController(): SupervisorWakeController {
  const listeners = new Set<(reason?: string) => void>();
  return {
    wake(reason?: string) {
      for (const listener of [...listeners]) {
        try { listener(reason); } catch { /* ignore */ }
      }
    },
    subscribe(listener: (reason?: string) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/**
 * Per-iteration controller passed into `runOnce`.
 */
export interface SupervisedIterationController {
  /**
   * Signal that this iteration crossed the "actually working" threshold.
   * Resets the backoff to `baseDelayMs` and zeroes the cumulative
   * downtime counter. Safe to call multiple times per iteration — only
   * the first call has effect within a single iteration.
   */
  markStable(): void;
  /**
   * #507 — wait at least `minWaitMs` (no jitter applied below it) before the
   * NEXT iteration, regardless of the current backoff. Used by connectSSE when
   * the Hub says another copy of this node took the stream: the normal ~1 s
   * reconnect would just steal it back and flap. Last call within an
   * iteration wins; the floor applies to one wait only.
   */
  deferNextAttempt(minWaitMs: number, opts?: DeferNextAttemptOpts): void;
}

export interface SuperviseChildOpts {
  /** Short label for log / error messages. e.g. "feishu" / "sse". */
  label: string;
  /** Returns true when the supervisor should stop without rescheduling. */
  shutdownGate: () => boolean;
  /**
   * One iteration of the supervised child. Resolves when the iteration
   * ends (child exits / stream closes); throws to log + reschedule.
   * Receives a controller for the iteration to call `markStable` on
   * once the work crosses its "really working" threshold.
   */
  runOnce: (ctrl: SupervisedIterationController) => Promise<void>;
  /** Initial backoff delay in ms. Default 1_000. */
  baseDelayMs?: number;
  /** Maximum backoff after exponential growth. Default 30_000. */
  maxDelayMs?: number;
  /**
   * Jitter ratio (±N×delay). Default 0.25 (±25%). Set 0 to disable.
   * The waited time per backoff is `max(100, delay + delay * jitter *
   * (Math.random() * 2 - 1))`.
   */
  jitterRatio?: number;
  /**
   * 额外把**首次重连**摊开的窗口（ms）。默认 0 = 不摊开。
   *
   * #2363 —— 为什么需要：Hub 重启时，全网节点的 SSE 会在同一刻断掉，而
   * `jitterRatio` 只给 ±25% 的抖动（base 1s ⇒ 750–1250ms），于是 300+ 个节点
   * 仍然挤在约 0.5 秒的窗口里重连。生产实测（`.160` 的 `mcp_inflight_peak`）：
   * 重启后 59 秒内出现 **308 个请求同时在飞**，按 ≈1.3 MB/条 ≈ 400 MB RSS —
   * 这正是历史上那些“夜里突然 450 MB”的来源。
   *
   * 窗口只加在「刚稳定过又断开」的第一次重试上（`delay === baseDelayMs`），
   * 指数退避的后续重试保持原样，因此不影响“Hub 真挂了”时的收敛速度上限。
   */
  firstRetrySpreadMs?: number;
  /**
   * If cumulative downtime (consecutive iterations that did NOT call
   * markStable, plus their inter-iteration sleeps) exceeds this, the
   * supervisor invokes `onAbandon` and returns. Default `Infinity`
   * (never abandon). Set to a finite value (e.g. 3_600_000 = 1 h) to
   * give up after a long unsuccessful run.
   */
  abandonAfterMs?: number;
  /**
   * After the abandon threshold is exceeded, keep probing at this fixed
   * cadence instead of stopping for good.
   *
   * Why this exists: an agent-node whose SSE supervisor gave up keeps
   * reporting heartbeats, so the Hub still lists it as online, but it never
   * receives another task — the node looks alive and is deaf. Production
   * case (2026-11-22): a laptop lost the network for >1h, the supervisor
   * stopped reconnecting, and the node silently dropped every task pushed
   * afterwards until somebody restarted it by hand.
   *
   * `onAbandon` still fires exactly once per outage so operators see the
   * milestone; the supervisor then keeps reconnecting slowly and recovers on
   * its own as soon as the network is back. Default: undefined → the
   * supervisor stops (historical behaviour).
   */
  slowRetryAfterAbandonMs?: number;
  /** Called once if the supervisor abandons. */
  onAbandon?: () => void;
  /** Called with the runOnce error before scheduling the next iteration. */
  onError?: (err: unknown) => void;
  /** Called before sleeping with the resolved backoff (and the jittered wait). */
  onRetryWait?: (waitMs: number, backoffMs: number) => void;
  /**
   * Optional external wake controller (#5986). Calling `wake()` interrupts an
   * active retry sleep (or expedites the sleep immediately after the current
   * iteration finishes) unless a non-interruptible `deferNextAttempt` floor is
   * active.
   */
  wakeController?: SupervisorWakeController;
  /**
   * Anti-storm jitter window (ms) applied when an external `wake()` interrupts
   * a retry sleep (`Math.floor(random() * wakeJitterMs)`, capped at the
   * remaining backoff wait so `wake()` never extends a sleep). Default 0.
   */
  wakeJitterMs?: number;
  /** Called when an external `wake()` interrupts or expedites a retry wait. */
  onWake?: (reason: string | undefined, wakeWaitMs: number) => void;
  /** Called when the supervisor enters (`true`) or leaves (`false`) inter-iteration sleep. */
  onSleepStateChange?: (sleeping: boolean) => void;
  /**
   * Sleep primitive — overridden by tests to skip real timers. Default
   * uses `setTimeout` and resolves early if `signal` aborts. Must respect
   * `ms <= 0` as "no wait".
   */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Random source — overridden by tests for deterministic jitter.
   * Default `Math.random`.
   */
  random?: () => number;
  /** Current-time source — overridden by tests. Default `Date.now`. */
  now?: () => number;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Run the supervisor loop. Resolves when the shutdown gate triggers or
 * the abandon threshold fires; never throws (runOnce errors are routed
 * to `onError`).
 */
export async function superviseChild(opts: SuperviseChildOpts): Promise<void> {
  const baseDelayMs = opts.baseDelayMs ?? 1_000;
  const maxDelayMs = opts.maxDelayMs ?? 30_000;
  const jitterRatio = opts.jitterRatio ?? 0.25;
  const firstRetrySpreadMs = opts.firstRetrySpreadMs ?? 0;
  const wakeJitterMs = opts.wakeJitterMs ?? 0;
  const abandonAfterMs = opts.abandonAfterMs ?? Number.POSITIVE_INFINITY;
  const slowRetryAfterAbandonMs = opts.slowRetryAfterAbandonMs;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;

  let delay = baseDelayMs;
  let downSince: number | null = null;
  let abandonNotified = false;
  let slowMode = false;

  let phase: "idle" | "running" | "sleeping" | "waking" = "idle";
  let currentSleepAbort: AbortController | null = null;
  let currentSleepNonInterruptible = false;
  let wokeCurrentSleep = false;
  let wakeReason: string | undefined;
  let pendingWakeDuringRun = false;
  let pendingWakeReason: string | undefined;

  const unsubscribeWake = opts.wakeController?.subscribe((reason) => {
    if (opts.shutdownGate()) {
      currentSleepAbort?.abort();
      return;
    }
    if (phase === "sleeping") {
      if (currentSleepNonInterruptible || wokeCurrentSleep) return;
      wokeCurrentSleep = true;
      wakeReason = reason;
      currentSleepAbort?.abort();
      return;
    }
    if (phase === "running") {
      pendingWakeDuringRun = true;
      pendingWakeReason = reason;
    }
  });

  try {
    while (!opts.shutdownGate()) {
      let stable = false;
      let minNextWaitMs = 0;
      let minNextWaitInterruptible = false;
      const ctrl: SupervisedIterationController = {
        deferNextAttempt(minWaitMs: number, deferOpts?: DeferNextAttemptOpts) {
          minNextWaitMs = Number.isFinite(minWaitMs) && minWaitMs > 0 ? minWaitMs : 0;
          minNextWaitInterruptible = Boolean(deferOpts?.interruptible);
        },
        markStable() {
          if (stable) return;
          stable = true;
          delay = baseDelayMs;
          downSince = null;
          slowMode = false;
          abandonNotified = false;
        },
      };

      pendingWakeDuringRun = false;
      pendingWakeReason = undefined;
      phase = "running";
      try {
        await opts.runOnce(ctrl);
      } catch (err) {
        opts.onError?.(err);
      } finally {
        phase = "idle";
      }

      if (opts.shutdownGate()) break;

      if (!stable) {
        if (downSince === null) downSince = now();
        if (now() - downSince > abandonAfterMs) {
          if (slowRetryAfterAbandonMs === undefined || slowRetryAfterAbandonMs <= 0) {
            opts.onAbandon?.();
            return;
          }
          // Milestone fires once per outage; the supervisor keeps probing.
          if (!abandonNotified) {
            opts.onAbandon?.();
            abandonNotified = true;
          }
          slowMode = true;
        }
      }

      // Jittered sleep, then double the backoff (capped). The min 100 ms
      // floor matches the pre-helper connectFeishu behaviour and avoids
      // a hot-loop edge case if a caller sets baseDelayMs very small.
      // Slow mode keeps a fixed cadence: the exponential backoff below must
      // not shrink it back to seconds, otherwise a long outage turns into a
      // hot reconnect loop against a hub that is still down.
      const effectiveDelay = slowMode ? (slowRetryAfterAbandonMs as number) : delay;
      const jitterDelta = jitterRatio > 0 ? effectiveDelay * jitterRatio * (random() * 2 - 1) : 0;
      // #2363 —— 首次重连（刚从稳定态断开）额外摊开，避免全网同时重连形成尖峰；
      // 后续指数退避不摊开，保证 Hub 长时间不可用时的重试仍然可预期。
      const herdSpread = firstRetrySpreadMs > 0 && delay === baseDelayMs && !slowMode
        ? Math.floor(random() * firstRetrySpreadMs)
        : 0;
      const waitMs = Math.max(100, Math.round(effectiveDelay + jitterDelta) + herdSpread, minNextWaitMs);
      const nonInterruptibleFloor = minNextWaitMs > 0 && !minNextWaitInterruptible;

      if (pendingWakeDuringRun && minNextWaitMs <= 0) {
        const reason = pendingWakeReason;
        pendingWakeDuringRun = false;
        pendingWakeReason = undefined;
        const wakeWaitMs = Math.min(waitMs, wakeJitterMs > 0 ? Math.floor(random() * wakeJitterMs) : 0);
        opts.onWake?.(reason, wakeWaitMs);
        opts.onRetryWait?.(wakeWaitMs, baseDelayMs);
        if (wakeWaitMs > 0 && !opts.shutdownGate()) {
          const wakeAbort = new AbortController();
          currentSleepAbort = wakeAbort;
          phase = "waking";
          opts.onSleepStateChange?.(true);
          try {
            await sleep(wakeWaitMs, wakeAbort.signal);
          } finally {
            currentSleepAbort = null;
            phase = "idle";
            opts.onSleepStateChange?.(false);
          }
        }
        delay = baseDelayMs;
        continue;
      }

      opts.onRetryWait?.(waitMs, delay);
      const sleepStart = now();
      const sleepAbort = new AbortController();
      currentSleepAbort = sleepAbort;
      currentSleepNonInterruptible = nonInterruptibleFloor;
      wokeCurrentSleep = false;
      wakeReason = undefined;
      phase = "sleeping";
      opts.onSleepStateChange?.(true);
      try {
        await sleep(waitMs, sleepAbort.signal);
      } finally {
        currentSleepAbort = null;
        currentSleepNonInterruptible = false;
        phase = "idle";
        opts.onSleepStateChange?.(false);
      }

      if (opts.shutdownGate()) break;

      if (wokeCurrentSleep) {
        const elapsed = Math.max(0, now() - sleepStart);
        const remaining = Math.max(0, waitMs - elapsed);
        const rawWakeJitter = wakeJitterMs > 0 ? Math.floor(random() * wakeJitterMs) : 0;
        const wakeWaitMs = Math.min(remaining, rawWakeJitter);
        const reason = wakeReason;
        wokeCurrentSleep = false;
        wakeReason = undefined;
        opts.onWake?.(reason, wakeWaitMs);
        if (wakeWaitMs > 0 && !opts.shutdownGate()) {
          const wakeAbort = new AbortController();
          currentSleepAbort = wakeAbort;
          phase = "waking";
          opts.onSleepStateChange?.(true);
          try {
            await sleep(wakeWaitMs, wakeAbort.signal);
          } finally {
            currentSleepAbort = null;
            phase = "idle";
            opts.onSleepStateChange?.(false);
          }
        }
        delay = baseDelayMs;
      } else if (!slowMode) {
        delay = Math.min(delay * 2, maxDelayMs);
      }
    }
  } finally {
    unsubscribeWake?.();
  }
}
