/**
 * Non-Codex runtimes only need inbox recovery. The Codex reconciler also
 * polls outbound tasks and persists a cursor, which requires a bound token.
 * Feed the existing single-flight lane instead of opening a second consumer.
 */
export function createInboxRecovery(options: {
  intervalMs: number;
  suspended: () => boolean;
  wake: () => void;
  /** Poll only. Check lane occupancy before scheduling the work drain. */
  wakeBusyInformational?: () => void;
  every?: (tick: () => void, ms: number) => () => void;
}) {
  const every = options.every ?? ((tick, ms) => {
    const timer = setInterval(tick, ms);
    timer.unref();
    return () => clearInterval(timer);
  });
  const acknowledged = new Set<string>();
  let cancel: (() => void) | undefined;
  function wake(cause: "poll" | "ack") {
    if (!cancel || options.suspended()) return;
    if (cause === "poll") options.wakeBusyInformational?.();
    options.wake();
  }
  return {
    start() {
      cancel ??= every(() => wake("poll"), options.intervalMs);
    },
    stop() {
      cancel?.();
      cancel = undefined;
      acknowledged.clear();
    },
    /** A retry gets a new inbox row, even when it keeps the task ID. */
    acknowledged(id: string) {
      if (!cancel || !id || acknowledged.has(id)) return;
      acknowledged.add(id);
      // Four pages are ample for overlapping work and informational reads.
      if (acknowledged.size > 80) acknowledged.delete(acknowledged.values().next().value!);
      // The current drain is busy. One dirty bit covers all ACKs on its page,
      // SSE signals and timer ticks that arrived during the running turn.
      wake("ack");
    },
    pending<T extends { id: string }>(page: T[]): T[] {
      return page.filter(row => !acknowledged.has(row.id));
    },
  };
}
