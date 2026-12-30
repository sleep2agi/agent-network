// #7030 — Post-login recovery for Codex nodes: safely recycle owned
// `codex-app-server` child processes (immediately when idle, deferred until
// turn idle when busy) so fresh `auth.json` takes effect immediately, and reset
// stuck `error` / model-auth-blocked Hub status back to `idle` without touching
// an active `working` turn.

export interface LastReportedStatusSnapshot { status: string; task?: string }

export interface CodexLoginRecoveryDeps {
  isBusy: () => boolean;
  canRecycleAppServer: () => boolean;
  recycleAppServer: (reason: string) => Promise<void>;
  reconsiderModelAuth: () => boolean;
  refreshLoginMonitors?: () => void;
  clearCatalogCache?: () => void;
  refreshQuota?: () => Promise<void>;
  getLastReportedStatus: () => LastReportedStatusSnapshot;
  reportStatus: (status: string, task?: string) => Promise<void>;
  syncHealthMonitor?: () => void;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface CodexLoginRecovery {
  hasPendingRecycle(): boolean;
  onLoginSuccess(): Promise<{ recycled: boolean; deferredRecycle: boolean; recoveredFromModelAuth: boolean; reportedStatus: string }>;
  flushPendingOnIdle(): Promise<boolean>;
}

const MODEL_LOGIN_BLOCK_RE = /\bmodel login (?:expired|revoked)\b/i;

export function resolvePostLoginStatusReport(input: {
  lastStatus: LastReportedStatusSnapshot;
  isBusy: boolean;
  recoveredFromModelAuth: boolean;
}): { status: string; task: string | undefined } {
  if (input.isBusy || input.lastStatus.status === "working") {
    return { status: input.lastStatus.status, task: input.lastStatus.task };
  }
  const hasStaleAuthTask = typeof input.lastStatus.task === "string" && MODEL_LOGIN_BLOCK_RE.test(input.lastStatus.task);
  if (input.lastStatus.status === "error" || input.recoveredFromModelAuth || hasStaleAuthTask) {
    return { status: "idle", task: "" };
  }
  return { status: input.lastStatus.status, task: input.lastStatus.task };
}

export function createCodexLoginRecovery(deps: CodexLoginRecoveryDeps): CodexLoginRecovery {
  let pendingRecycle = false;
  let inFlightFlush: Promise<boolean> | null = null;
  return {
    hasPendingRecycle: () => pendingRecycle,
    async onLoginSuccess() {
      const recoveredFromModelAuth = Boolean(deps.reconsiderModelAuth());
      deps.refreshLoginMonitors?.();
      deps.clearCatalogCache?.();
      let recycled = false;
      let deferredRecycle = false;
      if (deps.canRecycleAppServer()) {
        if (deps.isBusy()) {
          pendingRecycle = true;
          deferredRecycle = true;
          deps.log?.("[codex-login] turn in flight; deferring codex-app-server recycle until idle");
        } else {
          pendingRecycle = false;
          try { await deps.recycleAppServer("codex_login_success"); recycled = true; }
          catch (err: any) { deps.warn?.(`[codex-login] codex-app-server recycle failed: ${err?.message || err}`); }
        }
      }
      await deps.refreshQuota?.().catch(() => {});
      const next = resolvePostLoginStatusReport({ lastStatus: deps.getLastReportedStatus(), isBusy: deps.isBusy(), recoveredFromModelAuth });
      await deps.reportStatus(next.status, next.task).catch(() => {});
      deps.syncHealthMonitor?.();
      return { recycled, deferredRecycle, recoveredFromModelAuth, reportedStatus: next.status };
    },
    async flushPendingOnIdle() {
      if (!pendingRecycle || deps.isBusy()) return false;
      if (inFlightFlush) return inFlightFlush;
      if (!deps.canRecycleAppServer()) { pendingRecycle = false; return false; }
      pendingRecycle = false;
      inFlightFlush = (async () => {
        try { await deps.recycleAppServer("codex_login_deferred_idle"); return true; }
        catch (err: any) { deps.warn?.(`[codex-login] deferred codex-app-server recycle failed: ${err?.message || err}`); return false; }
        finally { inFlightFlush = null; }
      })();
      return inFlightFlush;
    },
  };
}
