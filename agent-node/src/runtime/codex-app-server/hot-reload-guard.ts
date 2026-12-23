// #5882 — Distinguish intentional owned codex-app-server shutdowns triggered by
// hot secret reload/revocation (`onEnvApplied`) from unexpected crashes so they
// never consume the watchdog's crash budget or emit transient `node_degraded`.

export interface CodexHotReloadGuard {
  /** Mark a specific owned session as intentionally stopping for env reload and park idle health probes until the next session opens. */
  beginIntentionalStop(session: object | null | undefined): void;
  /** True iff `session` was marked via `beginIntentionalStop`. */
  isIntentionalStop(session: object | null | undefined): boolean;
  /** Clear parked state once a fresh owned session opens with updated env. */
  noteSessionOpened(): void;
  /** True while the owned child is intentionally parked awaiting the next turn. */
  isParked(): boolean;
}

export function createCodexHotReloadGuard(): CodexHotReloadGuard {
  const intentionalSessions = new WeakSet<object>();
  let parked = false;
  return {
    beginIntentionalStop(session) {
      if (session) intentionalSessions.add(session);
      parked = true;
    },
    isIntentionalStop(session) {
      return !!session && intentionalSessions.has(session);
    },
    noteSessionOpened() {
      parked = false;
    },
    isParked() {
      return parked;
    },
  };
}
