// #6198 PR 1a — Graceful no-kill reload controller for embedded `codex app-server`
// Hub Provider <-> Official Account switching, plus strict source-isolated catalog projection.
//
// Invariants:
//   - Only embedded controllable `codex app-server` (`canHotReload() === true`) performs
//     in-process child reload (never kills `agent-node`, never drops SSE, preserves threadId).
//   - External `--codex-url` / `codex-sdk` honestly report `reloadState: "restart_required"`.
//   - Idle switch: closes embedded child -> clears stale catalog -> reopens embedded child ->
//     increments monotonic `generation` -> refreshes isolated catalog & pushes `report_status` ->
//     returns `reloadState: "reloaded"`.
//   - Busy switch (in-flight turn): coalesces into a single pending reload, sets `pending: true`,
//     immediately pushes `report_status`, returns `reloadState: "pending_idle"`; when the turn
//     ends, `flushPendingOnIdle()` executes the reload, bumps `generation`, clears `pending`,
//     refreshes catalog, and pushes `report_status`.
//   - Source-isolated catalog: when `hubProvider` is active, `codex_models` ONLY exposes
//     `hubProvider.models` with empty `codex_model_efforts` (zero official OpenAI model leakage).

import type { CodexCatalogSnapshot } from "./codex-catalog.js";
import {
  buildCodexModelSourceSnapshot,
  type CodexHubProviderSummary,
  type CodexModelSourceSnapshot,
} from "./codex-hub-provider.js";

export type CodexProviderReloadState = "reloaded" | "pending_idle" | "restart_required";

export interface CodexProviderReloadOutcome {
  reloadState: CodexProviderReloadState;
  generation: number;
  activeSource: CodexModelSourceSnapshot;
  restoredDefaultOpenAiLogin?: boolean;
}

/**
 * #6198 — Strictly isolate `codex_models` / `codex_model_efforts` by active model source:
 *  - Active Hub Provider: expose ONLY `hubProvider.models` and zero official reasoning efforts.
 *  - Official account: expose the official live/disk Codex catalog.
 */
export function resolveCodexCatalogForSource(params: {
  hubProvider: CodexHubProviderSummary | null;
  officialCatalog: CodexCatalogSnapshot | null;
}): CodexCatalogSnapshot | null {
  if (params.hubProvider) {
    return {
      models: [...params.hubProvider.models],
      efforts: [],
    };
  }
  return params.officialCatalog;
}

export interface CodexProviderReloaderOptions {
  /** True ONLY for embedded controllable `codex app-server` (false for external `--codex-url` / `codex-sdk`). */
  canHotReload: () => boolean;
  /** True while a turn is currently executing on this node (`activeTurnDepth > 0 || !!activeTurnTask`). */
  isBusy: () => boolean;
  getHubProvider: () => CodexHubProviderSummary | null;
  getEffectiveModel: () => string | null;
  /** Clear cached live/disk official catalogs before reopening embedded `codex app-server`. */
  clearCatalogCache?: () => void;
  /** Close ONLY the embedded `codex app-server` child process (never kills `agent-node`). */
  closeEmbeddedAppServer: (reason: string) => Promise<void>;
  /** Reopen the embedded `codex app-server` child process with updated config.toml + env. */
  reopenEmbeddedAppServer: () => Promise<void>;
  /** Refresh quota/catalog hooks after reload completes (best-effort). */
  afterReload?: () => Promise<void> | void;
  /** Immediately push `report_status` heartbeat to Hub. */
  pushStatus: () => Promise<void>;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
  now?: () => number;
}

export interface CodexProviderReloader {
  canHotReload(): boolean;
  generation(): number;
  pending(): boolean;
  updatedAt(): number | null;
  hasPending(): boolean;
  activeSource(): CodexModelSourceSnapshot;
  handleMutation(params: {
    reason: string;
    restoredDefaultOpenAiLogin?: boolean;
  }): Promise<CodexProviderReloadOutcome>;
  flushPendingOnIdle(): Promise<boolean>;
}

export function createCodexProviderReloader(opts: CodexProviderReloaderOptions): CodexProviderReloader {
  const now = opts.now ?? (() => Date.now());
  let generation = 0;
  let pending = false;
  let updatedAt: number | null = null;
  let pendingReason: string | null = null;
  let inFlight: Promise<boolean> | null = null;

  const activeSource = (): CodexModelSourceSnapshot =>
    buildCodexModelSourceSnapshot({
      hubProvider: opts.getHubProvider(),
      effectiveModel: opts.getEffectiveModel(),
      generation,
      pending,
      updatedAt,
    });

  const executeSingleReload = async (reason: string): Promise<boolean> => {
    try {
      opts.clearCatalogCache?.();
      await opts.closeEmbeddedAppServer(reason);
      await opts.reopenEmbeddedAppServer();
      generation += 1;
      pending = false;
      updatedAt = now();
      try {
        await opts.afterReload?.();
      } catch (e: any) {
        opts.warn?.(`[codex-provider-reload] post-reload hook failed: ${e?.message || e}`);
      }
      await opts.pushStatus().catch(() => {});
      opts.log?.(
        `[codex-provider-reload] reloaded embedded codex app-server generation=${generation} source=${opts.getHubProvider()?.id ?? "official_account"} (${reason})`,
      );
      return true;
    } catch (e: any) {
      pending = false;
      updatedAt = now();
      opts.warn?.(`[codex-provider-reload] embedded reload failed (${reason}): ${e?.message || e}`);
      await opts.pushStatus().catch(() => {});
      return false;
    }
  };

  const runSerializedReload = async (reason: string): Promise<boolean> => {
    while (inFlight) {
      await inFlight.catch(() => false);
    }
    const p = executeSingleReload(reason).finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
    return await p;
  };

  return {
    canHotReload: () => opts.canHotReload(),
    generation: () => generation,
    pending: () => pending,
    updatedAt: () => updatedAt,
    hasPending: () => pending,
    activeSource,

    async handleMutation(params: {
      reason: string;
      restoredDefaultOpenAiLogin?: boolean;
    }): Promise<CodexProviderReloadOutcome> {
      const restored = params.restoredDefaultOpenAiLogin === true;
      if (!opts.canHotReload()) {
        updatedAt = now();
        await opts.pushStatus().catch(() => {});
        return {
          reloadState: "restart_required",
          generation,
          activeSource: activeSource(),
          ...(restored ? { restoredDefaultOpenAiLogin: true } : {}),
        };
      }

      if (opts.isBusy()) {
        pending = true;
        pendingReason = params.reason;
        updatedAt = now();
        await opts.pushStatus().catch(() => {});
        opts.log?.(
          `[codex-provider-reload] queued reload until turn completes generation=${generation} source=${opts.getHubProvider()?.id ?? "official_account"} (${params.reason})`,
        );
        return {
          reloadState: "pending_idle",
          generation,
          activeSource: activeSource(),
          ...(restored ? { restoredDefaultOpenAiLogin: true } : {}),
        };
      }

      pending = false;
      pendingReason = null;
      const ok = await runSerializedReload(params.reason);
      return {
        reloadState: ok ? "reloaded" : "restart_required",
        generation,
        activeSource: activeSource(),
        ...(restored ? { restoredDefaultOpenAiLogin: true } : {}),
      };
    },

    async flushPendingOnIdle(): Promise<boolean> {
      if (!pending || !opts.canHotReload() || opts.isBusy()) return false;
      let anySucceeded = false;
      // Coalesce multiple mutations during a turn; re-check once if another arrived mid-reload.
      while (pending && !opts.isBusy()) {
        const reason = pendingReason ?? "codex_provider_pending_idle";
        pending = false;
        pendingReason = null;
        const ok = await runSerializedReload(reason);
        if (ok) anySucceeded = true;
        else break;
      }
      return anySucceeded;
    },
  };
}
