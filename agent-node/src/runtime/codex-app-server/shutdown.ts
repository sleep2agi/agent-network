// #5905 — Explicit owned `codex app-server` child-process cleanup on agent-node
// shutdown (SIGTERM / SIGINT / SIGHUP) and planned restarts (exit 75).
//
// Invariants:
//   1. Owned `codex app-server` children (main session, dedicated side-thread
//      session, and any in-flight startup spawn) are explicitly terminated with
//      SIGTERM -> grace wait -> SIGKILL fallback before agent-node exits.
//   2. External / shared `codexAppServerUrl` servers are NEVER killed: only our
//      WebSocket client handle is closed and the session reference invalidated.
//   3. Errors from client.close() or already-dead children are caught and logged
//      so shutdown always completes cleanly without throwing.

import type { ChildProcess } from "node:child_process";
import { terminateOwnedChildProcess } from "../hot-secrets";
import { reclaimExitedCodexWrapperChild, registerManagedChild } from "../managed-child-registry";
import { darwinCodexListener, noteDarwinCodexShutdown } from "./darwin-process";

// A shared main session can still have a private side-thread process.
// Only actual spawn handles get the marker, never an attached URL.
const owned = new WeakMap<ChildProcess, { beforeTerminate?: () => void; cleanup?: () => Promise<void> }>();

export function trackOwnedCodexChild(proc: ChildProcess): void {
  owned.set(proc, {});
}

export function trackDarwinCodexListener(
  proc: ChildProcess, nodeDir: string, port: number, warn: (message: string) => void,
): void {
  const state = owned.get(proc);
  if (!state || process.platform !== "darwin" || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  const parent = proc.pid;
  const pid = darwinCodexListener(parent, port);
  if (!pid) return; // direct binary, or no independently verifiable child
  const record = registerManagedChild(nodeDir, { kind: "codex-app-server", pid, detached: false, warn });
  if (!record) return;
  // An abruptly killed wrapper won't forward the signal to its listener.
  // Keep the second record until the actual writer is confirmed gone.
  state.beforeTerminate = () => noteDarwinCodexShutdown(record, nodeDir, parent, port);
  let cleanup: Promise<void> | undefined;
  state.cleanup = () => cleanup ??= reclaimExitedCodexWrapperChild(nodeDir, record, warn)
    .catch(() => warn(`[codex-app-server] unable to reap listener pid=${pid}; retaining record`));
  proc.once("exit", state.cleanup);
}

export async function terminateOwnedCodexChild(proc: ChildProcess | null | undefined, graceMs?: number) {
  if (!proc) return;
  const state = owned.get(proc);
  if (proc.exitCode === null && proc.signalCode === null) state?.beforeTerminate?.();
  await terminateOwnedChildProcess(proc, graceMs);
  if (proc.exitCode !== null || proc.signalCode !== null) await state?.cleanup?.();
}

export interface ClosableCodexSession {
  client: { close(): void };
  proc: ChildProcess | null;
  threadId?: string;
}

export interface CodexSessionManagerLike<T extends ClosableCodexSession> {
  current(): T | null;
  pending(): Promise<T> | null;
  invalidate(session?: T | null): void;
}

export interface CloseCodexAppServerRuntimeDeps<T extends ClosableCodexSession> {
  reason: string;
  /** Non-empty when attached to an external/shared server rather than owning a child. */
  sharedServerUrl?: string | null;
  sessionManager: CodexSessionManagerLike<T>;
  /** Optional dedicated side-thread owned session getter & clearer. */
  takeSideThreadSession?: () => T | null;
  /** Optional in-flight spawned owned child processes (e.g. still inside waitWs/bootstrap). */
  inFlightOwnedProcs?: ReadonlySet<ChildProcess>;
  /** Optional hook invoked before invalidating/closing a session (e.g. persist threadId). */
  onBeforeClose?: (session: T) => void;
  /** SIGTERM grace window before escalating to SIGKILL (default 2000ms). */
  graceMs?: number;
  /** Bounded wait for an in-flight session open to settle (default 1500ms). */
  pendingWaitMs?: number;
  /** Injectable terminator for deterministic unit testing (defaults to terminateOwnedChildProcess). */
  terminateProc?: (proc: ChildProcess | null | undefined, graceMs?: number) => Promise<void>;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface CloseCodexAppServerRuntimeResult {
  closedSessions: number;
  terminatedProcs: number;
  skippedSharedKill: boolean;
}

export async function closeCodexAppServerRuntime<T extends ClosableCodexSession>(
  deps: CloseCodexAppServerRuntimeDeps<T>,
): Promise<CloseCodexAppServerRuntimeResult> {
  const log = deps.log ?? (() => {});
  const warn = deps.warn ?? (() => {});
  const graceMs = deps.graceMs ?? 2_000;
  const pendingWaitMs = deps.pendingWaitMs ?? 1_500;
  const terminate = deps.terminateProc ?? terminateOwnedCodexChild;
  const isShared = Boolean(deps.sharedServerUrl && deps.sharedServerUrl.trim());

  const closedSessionSet = new Set<T>();
  const terminatedProcSet = new Set<ChildProcess>();
  let skippedSharedKill = false;

  const closeSingleSession = async (session: T | null | undefined, label: string): Promise<void> => {
    if (!session || closedSessionSet.has(session)) return;
    closedSessionSet.add(session);
    try {
      deps.onBeforeClose?.(session);
    } catch (e: any) {
      warn(`[codex-app-server] pre-close hook failed (${label}, ${deps.reason}): ${e?.message || e}`);
    }
    try {
      deps.sessionManager.invalidate(session);
    } catch { /* noop */ }
    try {
      session.client.close();
    } catch (e: any) {
      warn(`[codex-app-server] client close failed (${label}, ${deps.reason}): ${e?.message || e}`);
    }
    if (!session.proc || (isShared && !owned.has(session.proc))) {
      if (isShared) {
        skippedSharedKill = true;
        log(`[codex-app-server] detached from shared server (${label}, ${deps.reason})`);
      }
      return;
    }
    const proc = session.proc;
    if (terminatedProcSet.has(proc)) return;
    terminatedProcSet.add(proc);
    log(`[codex-app-server] stopping owned app-server child pid=${proc.pid ?? "?"} (${label}, ${deps.reason})`);
    try {
      await terminate(proc, graceMs);
    } catch (e: any) {
      warn(`[codex-app-server] terminate owned child failed (${label}, ${deps.reason}): ${e?.message || e}`);
    }
  };

  const tasks: Array<Promise<void>> = [];

  // 1. Close active main session (if already opened).
  const active = deps.sessionManager.current();
  if (active) {
    tasks.push(closeSingleSession(active, "main"));
  }

  // 2. Close dedicated side-thread owned session (if any).
  const side = deps.takeSideThreadSession?.() ?? null;
  if (side) {
    tasks.push(closeSingleSession(side, "side-thread"));
  }

  // 3. Terminate any in-flight owned child processes spawned during startup
  //    (e.g. still inside waitWs/bootstrap before sessionManager.current() is populated).
  if (deps.inFlightOwnedProcs && deps.inFlightOwnedProcs.size > 0) {
    for (const proc of [...deps.inFlightOwnedProcs]) {
      if (isShared && !owned.has(proc)) continue;
      if (terminatedProcSet.has(proc)) continue;
      terminatedProcSet.add(proc);
      log(`[codex-app-server] stopping in-flight owned child pid=${proc.pid ?? "?"} (${deps.reason})`);
      tasks.push(
        terminate(proc, graceMs).catch((e: any) => {
          warn(`[codex-app-server] terminate in-flight child failed (${deps.reason}): ${e?.message || e}`);
        }),
      );
    }
  }

  // 4. Handle any in-flight getOrOpen() promise so a late-finishing open cannot
  //    orphan a freshly created server.
  const opening = deps.sessionManager.pending();
  if (opening) {
    // Always attach late-close guard even if pendingWaitMs expires first.
    const lateGuard = opening
      .then((lateSession) => closeSingleSession(lateSession, "pending"))
      .catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const boundedWait = Promise.race([
      lateGuard,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, pendingWaitMs));
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    tasks.push(boundedWait);
  }

  await Promise.allSettled(tasks);

  // Re-check current() in case pending() installed a session concurrently.
  const remaining = deps.sessionManager.current();
  if (remaining && !closedSessionSet.has(remaining)) {
    await closeSingleSession(remaining, "main-after-pending");
  }

  return {
    closedSessions: closedSessionSet.size,
    terminatedProcs: terminatedProcSet.size,
    skippedSharedKill,
  };
}
