// #6070 — Pure in-memory wakeup registry for `node_rules_requests` long-polling.
//
// Invariants:
//   1. ZERO DB writes: pure in-memory Map<requestId, Set<() => void>>.
//   2. Bounded & leak-free: completion wakeup, timeout, and AbortSignal disconnect
//      all funnel through a single idempotent cleanup path that deletes empty Sets
//      from the Map and unrefs timers.
//   3. Non-throwing notify: removes the Map entry before invoking callbacks and
//      isolates per-listener exceptions.

export const RULES_FILE_WAIT_MAX_MS = 25_000;
export const RULES_FILE_WAITER_MAX_KEYS = 4_000;
export const RULES_FILE_WAITER_MAX_PER_KEY = 32;

export type RulesFileWaitOutcome = "notified" | "timeout" | "aborted" | "immediate";

const waiters = new Map<string, Set<() => void>>();

/** Clamp optional `wait_ms` parameter to `[0, 25000]`; absent or non-finite → `0`. */
export function clampRulesFileWaitMs(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === "string" && raw.trim() === "") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(RULES_FILE_WAIT_MAX_MS, Math.floor(n)));
}

/**
 * Wake all long-poll waiters registered for `requestId`.
 * Safe to call repeatedly or when no waiters exist. Returns the number woken.
 */
export function notifyRulesFileResult(requestId: string): number {
  if (!requestId) return 0;
  const set = waiters.get(requestId);
  if (!set) return 0;
  waiters.delete(requestId);
  let woken = 0;
  for (const wake of set) {
    woken += 1;
    try {
      wake();
    } catch {}
  }
  return woken;
}

/**
 * Suspend until `notifyRulesFileResult(requestId)` fires, `waitMs` elapses, or
 * `signal` aborts. Guarantees cleanup of timer, abort listener, and Map entry.
 */
export function waitForRulesFileResult(
  requestId: string,
  waitMs: number,
  signal?: AbortSignal | null,
): Promise<RulesFileWaitOutcome> {
  const ms = clampRulesFileWaitMs(waitMs);
  if (!requestId || ms <= 0) return Promise.resolve("immediate");
  if (signal?.aborted) return Promise.resolve("aborted");

  let set = waiters.get(requestId);
  if (!set) {
    if (waiters.size >= RULES_FILE_WAITER_MAX_KEYS) {
      return Promise.resolve("immediate");
    }
    set = new Set<() => void>();
    waiters.set(requestId, set);
  }
  if (set.size >= RULES_FILE_WAITER_MAX_PER_KEY) {
    return Promise.resolve("immediate");
  }

  return new Promise<RulesFileWaitOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (outcome: RulesFileWaitOutcome) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {}
      }
      set!.delete(onNotify);
      if (set!.size === 0 && waiters.get(requestId) === set) {
        waiters.delete(requestId);
      }
      resolve(outcome);
    };

    const onNotify = () => finish("notified");
    const onAbort = () => finish("aborted");
    const onTimeout = () => finish("timeout");

    set!.add(onNotify);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(onTimeout, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

/** Diagnostic / test-only waiter count (total across all keys or for one requestId). */
export function getRulesFileWaiterCount(requestId?: string): number {
  if (requestId !== undefined) return waiters.get(requestId)?.size ?? 0;
  let total = 0;
  for (const set of waiters.values()) total += set.size;
  return total;
}

/** Diagnostic / test-only active key count in the waiter map. */
export function getRulesFileWaiterKeyCount(): number {
  return waiters.size;
}

/** Test-only helper to clear and wake all pending waiters between suites. */
export function clearRulesFileWaitersForTest(): void {
  const all = [...waiters.values()];
  waiters.clear();
  for (const set of all) {
    for (const wake of set) {
      try {
        wake();
      } catch {}
    }
  }
}
