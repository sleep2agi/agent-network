// RFC-030 — codex-app-server runtime.
//
// Long-running session holder that owns (or attaches to) a `codex
// app-server` and drives turns through the CodexAppServerBridge. Mirrors
// the opencode-acp runtime's lifecycle contract (open once on boot / after
// a supervisor restart; `think` per turn).
//
// Two topologies:
//   1. Owned server (default). We spawn `codex app-server --listen ws://…`
//      on an ephemeral localhost port and the bridge owns a fresh thread.
//   2. Shared server (ANET_CODEX_APP_SERVER_URL set). We connect to an
//      already-running app-server — e.g. one a human `codex --remote` TUI
//      is also attached to — and resume the configured thread. The bridge
//      is the SECOND client; it never answers approvals (human TUI only).
//
// The bridge only wraps "run one codex turn". Inbound tasks arrive via the
// normal CommHub inbox (cli.ts), and replies go back out via the normal
// CommHub `send_task` — the runtime just returns the final text.

import { QueueAdmissionError } from "./queue-policy";
import { formatQueueTimeoutLabel, queueExpiredReply, watchCodexQueue, type QueueReceiptSink } from "./queue-receipt";
import { spawn, type ChildProcess } from "child_process";
import { resolveOwnedCodexPolicy, type OwnedCodexFlags } from "./owned-policy";
import { terminateOwnedCodexChild, trackOwnedCodexChild, trackDarwinCodexListener } from "./shutdown";
import { CodexAppServerClient, resolveWebSocketCtor } from "../codex-app-server-client";
import { CodexAppServerBridge } from "../codex-app-server-bridge";
import { waitForStartResources, type StartGateDeps } from "./start-resource-gate";
import type { CodexAppServerTaskActivity } from "../codex-app-server-bridge";
import { describeRolloutSize, resolveRecoveryMaxPayloadBytes, resolveResumeTimeoutMs } from "./resume-timeout";
import { codexSessionsRoot, findCodexRolloutFile } from "../codex-thread-size-check";
import { nodeRolloutGuard, OWNED_APPSERVER_POINT_AT_NEWER_CODEX } from "../codex-rollout-guard-node";
import { describeMissingOrdinalFailure, PAGINATED_ROLLOUT_MIN_CODEX, probeCodexVersionCached } from "../codex-rollout-history-guard";
import { hasExplicitTimeoutEnvMs, resolveTaskExpiryMs, resolveTimeoutEnvMs } from "./timeout-env";
import { verifyProcessTreeCodexHome, type ProcReader } from "../../codex-home-enforce";
import {
  ANET_MANAGED_BOOT_ID_ENV,
  ANET_MANAGED_NODE_DIR_ENV,
  registerManagedChild,
  unregisterManagedChild,
} from "../managed-child-registry";
import { getProcessBootId } from "../vault-grants";
import {
  CAPACITY_RETRY_EXHAUSTED_TEXT,
  CAPACITY_RETRY_LIMIT,
  CAPACITY_RETRY_SIDE_EFFECT_TEXT,
  capacityRetryDecision,
  pauseForCapacityRetry,
} from "../capacity-retry";
import {
  CODEX_APPSERVER_STREAM_METHODS,
  createCodexAppServerLiveStreamTracker,
  type CodexAppServerLiveEvent,
} from "./live-stream";
import {
  createCodexClientSteerController,
  extractCodexSteerTurnId,
  type CodexClientSteerController,
} from "./client-steer";
import {
  formatCodexAppServerClientError,
  isRetryingCodexClientError,
} from "./error-format";

export type { CodexClientSteerController, CodexClientSteerOutcome } from "./client-steer";
export { formatCodexAppServerClientError, isRetryingCodexClientError } from "./error-format";

const MODEL_LIST_MAX_PAGES = 5;

/**
 * Best-effort paginated `model/list` probe against `codex app-server`.
 * Older `codex-cli` versions that do not implement `model/list` (or return a
 * malformed payload) degrade cleanly to `null` without failing session startup.
 */
export async function probeCodexModelList(
  client: Pick<CodexAppServerClient, "request">,
): Promise<unknown> {
  try {
    const first = await client.request<Record<string, unknown> | null>("model/list", {});
    if (!first || typeof first !== "object") return first;
    const firstItems = Array.isArray(first.data)
      ? first.data
      : Array.isArray(first.models)
        ? first.models
        : null;
    let cursor: string | null = typeof first.nextCursor === "string" && first.nextCursor.trim()
      ? first.nextCursor.trim()
      : null;
    if (!firstItems || !cursor) return first;

    const merged: unknown[] = [...firstItems];
    const seenCursors = new Set<string>([cursor]);
    for (let page = 1; page < MODEL_LIST_MAX_PAGES && cursor; page += 1) {
      const next: Record<string, unknown> | null = await client.request<Record<string, unknown> | null>("model/list", { cursor });
      if (!next || typeof next !== "object") break;
      const pageItems = Array.isArray(next.data)
        ? next.data
        : Array.isArray(next.models)
          ? next.models
          : null;
      if (pageItems) merged.push(...pageItems);
      const nextCursor: string | null = typeof next.nextCursor === "string" && next.nextCursor.trim()
        ? next.nextCursor.trim()
        : null;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { data: merged };
  } catch {
    return null;
  }
}

export interface CodexAppServerRuntimeSession {
  client: CodexAppServerClient;
  bridge: CodexAppServerBridge;
  /** The child app-server we spawned, or null when attached to a shared one. */
  proc: ChildProcess | null;
  /** The thread the bridge is bound to (final id after create-or-resume). */
  threadId: string;
  /** #448 — the app-server ws url (owned or shared), for the health probe. */
  url?: string;
  /** #6162 PR A — client-initiated `turn/steer` controller with interrupt mutual exclusion. */
  steerController?: CodexClientSteerController;
  steerActiveTurn?: CodexClientSteerController["steerActiveTurn"];
  get isRunning(): boolean;
}

export async function recoverSharedTurnOnAttach(
  bridge: Pick<CodexAppServerBridge, "recoverSharedActiveTurn">,
  log: (message: string) => void,
  warn: (message: string) => void,
): Promise<void> {
  try {
    const recovered = await bridge.recoverSharedActiveTurn();
    if (recovered.turnId) {
      log(`[codex-app-server] recovered active shared turn ${recovered.turnId} (${recovered.steerable ? "human/steerable" : "network-or-unknown/FIFO-only"})`);
    }
  } catch (e) {
    // Older app-server versions may not hydrate active history. Do not make
    // the node unavailable; without a proven human turn, no steer is allowed.
    warn(`[codex-app-server] active-turn recovery unavailable: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function randomPort(): number {
  // Ephemeral-ish localhost range; collisions are retried by the caller.
  return 24000 + Math.floor(Math.random() * 4000);
}

/**
 * Env var the spawned codex app-server reads its CommHub bearer token from.
 * The token is passed via env (not written into config/argv) so it never
 * lands in a config file or a process-list snapshot of the -c flags.
 */
export const COMMHUB_MCP_TOKEN_ENV = "ANET_CODEX_COMMHUB_TOKEN";

export interface OwnedAppServerConfig extends OwnedCodexFlags {
  /** `-c model_reasoning_effort=<v>` when set. */
  reasoningEffort?: string;
  /**
   * When set, wires CommHub in as a streamable-HTTP MCP server so codex can
   * call `commhub_*` tools natively (send_task / send_message /
   * get_all_status …) instead of shelling out. The bearer token is read
   * from `COMMHUB_MCP_TOKEN_ENV` at connect time (set in the spawn env).
   */
  commhubMcpUrl?: string;
}

/**
 * Build argv for an OWNED `codex app-server`. `-c key=value` overrides
 * codex config.toml. approval_policy=never makes the app-server auto-run
 * without needing interactive approvals. sandbox_mode
 * bounds what those auto-runs can touch. commhubMcpUrl adds the CommHub MCP
 * server. Each field is omitted when unset so codex falls back to its own
 * defaults. Pure + exported for unit testing.
 */
export function buildOwnedAppServerArgs(url: string, cfgOpts: OwnedAppServerConfig = {}): string[] {
  const cfg: string[] = [];
  const { approvalPolicy, sandboxMode } = resolveOwnedCodexPolicy(cfgOpts);
  if (approvalPolicy) cfg.push("-c", `approval_policy=${approvalPolicy}`);
  if (sandboxMode) cfg.push("-c", `sandbox_mode=${sandboxMode}`);
  if (cfgOpts.reasoningEffort) cfg.push("-c", `model_reasoning_effort=${cfgOpts.reasoningEffort}`);
  if (cfgOpts.commhubMcpUrl) {
    cfg.push("-c", `mcp_servers.commhub.url="${cfgOpts.commhubMcpUrl}"`);
    cfg.push("-c", `mcp_servers.commhub.bearer_token_env_var="${COMMHUB_MCP_TOKEN_ENV}"`);
    // #720 — pre-approve commhub's tools. Without it codex asks 「Allow the commhub MCP
    // server to run tool …?」 on first use of each tool (approval_policy=never does not
    // cover it); nobody answers on an unattended node and the turn blocks. Accepted by
    // codex 0.133.0 and 0.159.2 (tests/test720-codex-commhub-tool-approval). commhub only.
    cfg.push("-c", `mcp_servers.commhub.default_tools_approval_mode="approve"`);
  }
  return ["app-server", ...cfg, "--listen", url];
}

async function waitWs(url: string, tries = 60, gapMs = 300): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const WS: any = resolveWebSocketCtor();
      const c = new WS(url);
      await new Promise<void>((res, rej) => {
        c.onopen = () => res();
        c.onerror = (e) => rej(e);
      });
      c.close();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, gapMs));
    }
  }
  throw new Error(`codex app-server WS never came up: ${url}`);
}

/**
 * Open (or attach to) a codex app-server and bind a bridge to a thread.
 * Persisted threadId is resumed; empty/stale falls back to a fresh thread
 * (see CodexAppServerBridge.bootstrap). `onThread` fires with a
 * freshly-created id so the caller can persist it back to node config.
 */
export async function openCodexAppServerRuntime(opts: {
  /** A new owned worker only. Never attach, resume or replace the primary thread. */
  workerCwd?: string;
  /** Attach to this app-server instead of spawning one (shared-TUI mode). */
  serverUrl?: string;
  /** Persisted thread id from node config; empty → create a fresh thread. */
  threadId?: string;
  deferThreadUntilTui?: boolean;
  initialDeferredThreadId?: string;
  onDeferredCandidate?: (threadId: string) => void | Promise<void>;
  /** codex binary (default "codex"); honored only when we spawn. */
  binary?: string;
  /** Only effective for a private headless process, never a shared TUI. */
  dangerouslySkipPermissions?: boolean;
  /** Native settings override the legacy shortcut. */
  approvalPolicy?: string;
  /**
   * codex sandbox mode for OWNED app-servers, `-c sandbox_mode=<v>`:
   * read-only | workspace-write | danger-full-access. Bounds the blast
   * radius of auto-approved commands. Ignored for shared servers.
   */
  sandboxMode?: string;
  /** Codex config override `model_reasoning_effort` for owned app-servers. */
  reasoningEffort?: string;
  /**
   * CommHub hub URL (e.g. http://127.0.0.1:9200). When set with
   * commhubToken, an OWNED app-server gets CommHub wired in as a
   * streamable-HTTP MCP server (`<hub>/mcp`) so codex can call `commhub_*`
   * tools natively. Ignored for the shared-server (adopt) topology — that
   * server's MCP config is owned by whoever spawned it.
   */
  commhubMcpUrl?: string;
  /** CommHub bearer token (node ntok) — passed to the app-server via env. */
  commhubToken?: string;
  /**
   * #448 — this node's own CODEX_HOME (from resolveNodeCodexHome, never from
   * the inherited env). When set, an OWNED app-server is spawned with exactly
   * this value and its /proc environ is checked after it binds; a mismatch
   * kills the child and fails the open. Ignored for shared servers (the
   * launcher that spawned that server checks it).
   */
  codexHome?: string;
  /** Node state directory for persisting owned child PID identity (SIGKILL orphan reclamation). */
  nodeDir?: string;
  /** Explicit `ANET_MANAGED_*` markers injected ONLY into owned `codex app-server` spawns. */
  managedChildEnv?: Record<string, string>;
  /** Test seam for the /proc check. */
  procReader?: ProcReader;
  procPlatform?: string;
  /**
   * #612 — test seam for the memory/load gate that runs before an OWNED
   * app-server is spawned (see start-resource-gate.ts). Not consulted when
   * attaching to a shared server.
   */
  startGate?: StartGateDeps;
  onThread?: (threadId: string, created: boolean) => void | Promise<void>;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  /** #5905 — Invoked synchronously right after spawning an owned `codex app-server` child so shutdown can terminate it even during waitWs/bootstrap. */
  onOwnedProcSpawned?: (proc: ChildProcess) => void;
  boundedQueue?: boolean;
  /** #1930 — see CodexAppServerBridgeOptions.shouldStartQueued. */
  shouldStartQueued?: (task: { taskId: string; text: string; from?: string }) => Promise<boolean | "defer">;
  /** Dynamic per-turn model / reasoning-effort overrides forwarded to `turn/start`. */
  getTurnOverrides?: () => { model?: string; effort?: string } | undefined;
  /** Best-effort live `model/list` RPC callback after connecting to the app-server. */
  onModelList?: (raw: unknown) => void;
  /** Formatted `client.on("error")` callback (never `[object Object]`; carries `willRetry`). */
  onClientError?: (info: { message: string; willRetry: boolean; raw: unknown }) => void;
  ownedFollowUpAdapter?: import("./owned-followup-controller").OwnedFollowUpAdapter;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}): Promise<CodexAppServerRuntimeSession> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const warn = opts.warn ?? ((m: string) => console.warn(m));

  let proc: ChildProcess | null = null;
  let connectingClient: CodexAppServerClient | undefined;
  let url = opts.serverUrl;
  if (opts.workerCwd && (url || opts.threadId || opts.deferThreadUntilTui)) {
    throw new Error("parallel Codex requires a fresh owned thread");
  }
  const ownedPolicy = !url && !opts.deferThreadUntilTui ? resolveOwnedCodexPolicy(opts) : undefined;

  // #1449 — owned-server 分支必须自己收尸。spawn 之后的 waitWs / connect /
  // bootstrap / recoverSharedTurnOnAttach 任何一步抛出，都会把这个我们**自己拥有**
  // 的 app-server 子进程留在后台占着端口；onExit 只是通知，不会杀它。supervisor
  // 每重试失败一次就攒一个僵尸，最终端口耗尽。
  // 只对我们自己 spawn 的子进程负责：attach 到共享 server 时 proc 为 null，不碰。
  try {
    if (!url) {
      // Owned-server topology: spawn `codex app-server --listen ws://…`.
      // Board #734 — before spawning: an older codex (< 0.145) must not resume a
      // paginated rollout. (Shared/co-presence servers are checked by the launcher
      // that started them.) Read-only; undeterminable cases only warn.
      if (opts.threadId) {
        const guardBinary = opts.binary ?? "codex";
        const guardEnv = { ...process.env, ...(opts.codexHome ? { CODEX_HOME: opts.codexHome } : {}) };
        const rolloutGuard = nodeRolloutGuard({
          threadId: opts.threadId,
          env: guardEnv,
          codexBin: guardBinary,
          codexVersion: () => probeCodexVersionCached(guardBinary),
          pointAtNewerCodex: OWNED_APPSERVER_POINT_AT_NEWER_CODEX,
        });
        for (const line of rolloutGuard.warnings) warn(line);
        if (rolloutGuard.block) {
          for (const line of rolloutGuard.block) warn(line);
          throw new Error(`refusing to start codex app-server: paginated rollout needs codex >= ${PAGINATED_ROLLOUT_MIN_CODEX} (board #734)`);
        }
      }
      // #612 — admit before spawning. The lease covers spawn + readiness
      // only; it is dropped before the bridge so the next start can proceed.
      const gate = await waitForStartResources("codex app-server", { log, warn, ...opts.startGate });
      let releasedGate = false;
      const releaseGate = () => {
        if (releasedGate) return;
        releasedGate = true;
        try { gate.release(); } catch { /* a dead pid, an expired lease, or a reused pid is reaped by the next admit */ }
      };
      try {
        const port = randomPort();
        url = `ws://127.0.0.1:${port}`;
        const binary = opts.binary ?? "codex";
        const wireCommhub = !!(opts.commhubMcpUrl && opts.commhubToken);
        const spawnArgs = buildOwnedAppServerArgs(url, {
          approvalPolicy: ownedPolicy?.approvalPolicy,
          sandboxMode: ownedPolicy?.sandboxMode,
          reasoningEffort: opts.reasoningEffort,
          commhubMcpUrl: wireCommhub ? opts.commhubMcpUrl : undefined,
        });
        // Token via env only (never in argv/config) so it can't leak through a
        // process list or on-disk config.
        const childEnv: NodeJS.ProcessEnv = wireCommhub
          ? { ...process.env, [COMMHUB_MCP_TOKEN_ENV]: opts.commhubToken }
          : { ...process.env };
        if (opts.codexHome) childEnv.CODEX_HOME = opts.codexHome;
        if (opts.managedChildEnv) Object.assign(childEnv, opts.managedChildEnv);
        if (opts.nodeDir) {
          if (!childEnv[ANET_MANAGED_NODE_DIR_ENV]) childEnv[ANET_MANAGED_NODE_DIR_ENV] = opts.nodeDir;
          if (!childEnv[ANET_MANAGED_BOOT_ID_ENV]) childEnv[ANET_MANAGED_BOOT_ID_ENV] = getProcessBootId();
        }
        log(`[codex-app-server] spawning ${binary} ${spawnArgs.join(" ")}${wireCommhub ? " (+commhub MCP)" : ""}`);
        proc = spawn(binary, spawnArgs, {
          stdio: ["ignore", "pipe", "pipe"],
          env: childEnv,
          ...(opts.workerCwd ? { cwd: opts.workerCwd } : {}),
        });
        trackOwnedCodexChild(proc);
        try { opts.onOwnedProcSpawned?.(proc); } catch { /* noop */ }
        const managedCodexRecord = opts.nodeDir && proc.pid
          ? registerManagedChild(opts.nodeDir, {
              kind: "codex-app-server",
              pid: proc.pid,
              detached: false,
              warn,
            })
          : null;
        proc.once("exit", () => {
          if (opts.nodeDir && managedCodexRecord) {
            unregisterManagedChild(opts.nodeDir, managedCodexRecord.pid, managedCodexRecord.startTicks, warn);
          }
        });
        proc.stderr?.on("data", (d) =>
          log(`[codex-app-server stderr] ${String(d).trim().slice(0, 300)}`),
        );
        if (opts.onExit) proc.on("exit", (code, signal) => opts.onExit!({ code, signal }));
        await waitWs(url);
        if (opts.nodeDir) trackDarwinCodexListener(proc, opts.nodeDir, port, warn);
        if (opts.codexHome && proc.pid) {
          const verdict = verifyProcessTreeCodexHome({
            rootPid: proc.pid, expected: opts.codexHome, label: "owned app-server",
            reader: opts.procReader, platform: opts.procPlatform,
          });
          if (!verdict.ok) {
            throw new Error(`refusing to use the owned app-server: ${verdict.message} (#448 fail-closed)`);
          }
          if (verdict.skipped) log(`[codex-app-server] CODEX_HOME check skipped: ${verdict.skipped}`);
          else log(`[codex-app-server] CODEX_HOME verified on ${verdict.checked.length} process(es)`);
        }
      } catch (err) {
        releaseGate();
        throw err;
      }
      releaseGate();
    } else {
      log(`[codex-app-server] attaching to shared server ${url}`);
    }

    const client = new CodexAppServerClient({
      url,
      clientLabel: "anet_codex_bridge",
      maxPayloadBytes: resolveRecoveryMaxPayloadBytes(opts.threadId, { ...process.env, ...(opts.codexHome ? { CODEX_HOME: opts.codexHome } : {}) }),
    });
    connectingClient = client;
    client.on("error", (e) => {
      const formatted = formatCodexAppServerClientError(e);
      warn(`[codex-app-server] client error: ${formatted}`);
      try {
        opts.onClientError?.({
          message: formatted,
          willRetry: isRetryingCodexClientError(e),
          raw: e,
        });
      } catch {
        /* never let diagnostic observer break client event loop */
      }
    });
    await client.connect();

    const resumeTimeoutMs = resolveResumeTimeoutMs(process.env, warn);
    const bridge = new CodexAppServerBridge({
      workerCwd: opts.workerCwd,
      client, threadId: opts.threadId, deferThreadUntilTui: opts.deferThreadUntilTui,
      initialDeferredThreadId: opts.initialDeferredThreadId,
      onDeferredCandidate: opts.onDeferredCandidate,
      isDeferredThreadMaterialized: opts.codexHome
        ? (threadId) => findCodexRolloutFile(codexSessionsRoot({ ...process.env, CODEX_HOME: opts.codexHome }), threadId) !== null
        : undefined,
      shouldStartQueued: opts.shouldStartQueued,
      boundedQueue: opts.boundedQueue,
      turnOverrides: opts.getTurnOverrides,
      ownedPolicy,
      ownedFollowUpAdapter: opts.ownedFollowUpAdapter,
      // Fresh-TUI materialization and persisted-thread resume are the same
      // recovery operation from an operator's perspective. One environment
      // setting governs both; the old hidden ~20 s retry cap is gone.
      resumeTimeoutMs,
      deferredThreadTimeoutMs: resumeTimeoutMs,
    });
    bridge.on("resume_timeout", (e: { threadId: string; attempt: number; attempts: number; timeoutMs: number; elapsedMs: number }) => {
      const next = e.attempt < e.attempts ? "retrying" : "giving up";
      warn(
        `[codex-app-server] thread/resume thread=${e.threadId} attempt ${e.attempt}/${e.attempts} ` +
          `timed out after ${e.timeoutMs}ms (elapsed ${e.elapsedMs}ms)${describeRolloutSize(e.threadId)} — ${next}`,
      );
    });
    bridge.on("thread_waiting", () => log("[codex-app-server] client-health role=bridge state=waiting-for-tui-thread"));
    bridge.on("thread_ready", (e: { threadId: string; created: boolean; resumeMs?: number }) => {
      if (e.created) {
        log(`[codex-app-server] created thread ${e.threadId.slice(0, 12)}…`);
      } else {
        const took = e.resumeMs === undefined ? "" : ` in ${e.resumeMs}ms${describeRolloutSize(e.threadId)}`;
        log(`[codex-app-server] resumed thread ${e.threadId.slice(0, 12)}…${took}`);
      }
      if (opts.onThread) void opts.onThread(e.threadId, e.created);
    });
    bridge.on("headless_approval", ({ method, accepted }: { method: string; accepted: boolean }) => {
      if (accepted) log(`[codex-app-server] approved ${method} for the current turn only`);
      else warn(`[codex-app-server] declined ${method}: no human approver or matching permission for this turn; use the configured workspace`);
    });
    bridge.on("waiting_human", () =>
      warn(`[codex-app-server] turn is waiting on a human approval — bridge will NOT answer`),
    );
    try {
      await bridge.bootstrap();
    } catch (bootErr) {
      // Board #734 — explain the mixed-codex-version failure; still fail closed.
      const lines = describeMissingOrdinalFailure(String((bootErr as Error)?.message ?? bootErr), {
        threadId: opts.threadId,
        rolloutPath: opts.threadId && opts.codexHome ? findCodexRolloutFile(codexSessionsRoot({ ...process.env, CODEX_HOME: opts.codexHome }), opts.threadId) : null,
      });
      for (const line of lines) warn(line);
      throw bootErr;
    }
    const isSessionAlive = (): boolean => {
      // Owned server: the child must be alive. Shared server: rely on the
      // ws client's connection state.
      if (proc) return proc.exitCode === null && !proc.killed;
      return client.isConnected;
    };
    const steerController = createCodexClientSteerController({
      isSessionRunning: isSessionAlive,
      getThreadId: () => bridge.getThreadId(),
      getActiveOwnedTurnId: () => bridge.getActiveTurnId(),
      getExternalActiveTurnId: () => bridge.externalActiveTurn(),
      requestTurnSteer: (params) => client.request("turn/steer", params),
    });
    bridge.on("external_turn_recovered", (ev: { turnId?: string; steerable?: boolean }) => {
      if (typeof ev?.turnId === "string" && ev.turnId) {
        steerController.noteExternalTurnActive(ev.turnId, ev.steerable === true);
      }
    });
    bridge.on("unowned_turn_drop", (ev: { turnId?: string; event?: string }) => {
      if (ev?.event === "turn/started" && typeof ev.turnId === "string" && ev.turnId) {
        steerController.noteExternalTurnActive(ev.turnId, true);
      }
    });
    bridge.on("status_changed", (ev: { current?: string }) => {
      if (ev?.current === "idle") steerController.clearAllTurns();
    });
    client.on("turn/completed", (params: unknown) => {
      const completedTurnId = extractCodexSteerTurnId(params);
      if (completedTurnId) steerController.clearTurn(completedTurnId);
    });

    if (opts.serverUrl) {
      await recoverSharedTurnOnAttach(bridge, log, warn);
    }
    if (opts.onModelList) {
      void probeCodexModelList(client)
        .then((res) => { if (res) opts.onModelList?.(res); })
        .catch(() => { /* best-effort live catalog probe */ });
    }

    return {
      client,
      bridge,
      proc,
      threadId: bridge.getThreadId(),
      url,
      steerController,
      steerActiveTurn: (instruction, guard) => steerController.steerActiveTurn(instruction, guard),
      get isRunning() {
        return isSessionAlive();
      },
    };
  } catch (e) {
    // Never wait on a failed WebSocket before terminating its server.
    void connectingClient?.close().catch(() => {});
    if (proc) {
      await terminateOwnedCodexChild(proc);
      const outcome = proc.exitCode === null && proc.signalCode === null
        ? "could not confirm owned child exit" : "killed owned child";
      warn(`[codex-app-server] startup failed, ${outcome} pid=${proc.pid ?? "?"}`);
    }
    throw e;
  }
}

export interface CodexAppServerThinkResult {
  replyText: string;
  failed: boolean;
  queued: boolean;
  queueExpired?: true;
  interrupted?: boolean;
  partialReplyText?: string;
  /**
   * #1930 — the queued row was dropped before its turn because the Hub no
   * longer lists it as pending (the model acked it meanwhile). Nothing ran,
   * nothing to reply; the caller must not deliver a reply for it.
   */
  skipped?: boolean;
}

/** Thrown by codexAppServerReplyOrThrow for a skipped outcome; duck-typed via `code`. */
export class CodexTaskSkippedError extends Error {
  readonly code = "codex_task_skipped" as const;
  constructor(readonly reason: string) {
    super(`codex-app-server: queued task skipped before its turn (${reason})`);
    this.name = "CodexTaskSkippedError";
  }
}

export function codexAppServerReplyOrThrow(outcome: CodexAppServerThinkResult): string {
  if (outcome.skipped) {
    throw new CodexTaskSkippedError("not pending on hub");
  }
  if (outcome.failed) {
    const error = new Error(outcome.replyText.replace(/^codex-app-server 错误:\s*/, ""));
    if (outcome.queueExpired) Object.assign(error, { userReplyText: outcome.replyText });
    if (outcome.interrupted) Object.assign(error, { name: "AbortError", partialReplyText: outcome.partialReplyText });
    throw error;
  }
  return outcome.replyText || "（无回复）";
}

/** Product default for FIFO admission (a queued task that never starts). */
export const DEFAULT_CODEX_QUEUE_TIMEOUT_MS = 30 * 60_000;
/** Authenticated Dashboard chat gets a longer, still finite admission window. */
export const DEFAULT_INTERACTIVE_CODEX_QUEUE_TIMEOUT_MS = 4 * 60 * 60_000;
/** Recent real model/tool activity window for active-turn queue grace. */
export const DEFAULT_CODEX_QUEUE_ACTIVE_TURN_WINDOW_MS = 120_000;
/** Poll cadence while deferring a queue deadline during a healthy active turn. */
export const DEFAULT_CODEX_QUEUE_ACTIVE_GRACE_CHECK_MS = 30_000;
const warnedQueueTimeoutValues = new Set<string>();

export interface CodexQueueTimeoutContext {
  /** Task expiry epoch ms (from inbox/get_task `expires_at` or `ttl_seconds`). */
  taskExpiresAtMs?: number;
  /** Reference clock for computing remaining TTL (default `Date.now()`). */
  now?: number;
}

/**
 * Queue admission deadline from `ANET_QUEUE_TIMEOUT_MS` (whole milliseconds).
 * Unset/empty -> audience default (for agent tasks, aligned up to the task's
 * remaining TTL and capped at `DEFAULT_INTERACTIVE_CODEX_QUEUE_TIMEOUT_MS`);
 * invalid values are ignored with one warning per distinct value (see timeout-env.ts).
 */
export function resolveCodexQueueTimeoutMs(
  raw: string | undefined,
  warn: (m: string) => void = () => {},
  interactiveDashboardTask = false,
  ctx?: CodexQueueTimeoutContext,
): number {
  let defaultMs = interactiveDashboardTask === true
    ? DEFAULT_INTERACTIVE_CODEX_QUEUE_TIMEOUT_MS
    : DEFAULT_CODEX_QUEUE_TIMEOUT_MS;
  if (
    interactiveDashboardTask !== true
    && typeof ctx?.taskExpiresAtMs === "number"
    && Number.isFinite(ctx.taskExpiresAtMs)
  ) {
    const now = ctx.now ?? Date.now();
    const remainingTtlMs = Math.floor(ctx.taskExpiresAtMs - now);
    if (remainingTtlMs > defaultMs) {
      defaultMs = Math.min(DEFAULT_INTERACTIVE_CODEX_QUEUE_TIMEOUT_MS, remainingTtlMs);
    }
  }
  return resolveTimeoutEnvMs("ANET_QUEUE_TIMEOUT_MS", raw, defaultMs, warnedQueueTimeoutValues, warn);
}

export { formatQueueTimeoutLabel } from "./queue-receipt";

/**
 * Run one Agent Network task through the bridge. Submits the task (which
 * queues FIFO if a turn is already in flight) and resolves when THIS task's
 * final answer (task_reply) or error (task_error) arrives.
 */
export function codexAppServerThink(
  session: CodexAppServerRuntimeSession,
  opts: {
    /** This signal is only for a dedicated child that the caller owns and closes. */
    workerSignal?: AbortSignal;
    taskId: string;
    text: string;
    imagePaths?: readonly string[];
    from?: string;
    timeoutMs?: number;
    /** A result of our own work is not a new peer request. */
    terminalReply?: boolean;
    /** FIFO admission deadline, separate from model execution. Explicit option/env wins over audience defaults. */
    queueTimeoutMs?: number;
    /** Optional task expiry timestamp (epoch ms or ISO/SQLite UTC string) from Hub inbox/get_task. */
    taskExpiresAt?: number | string | null;
    /** Optional task TTL in seconds (used when taskExpiresAt is absent). */
    taskTtlSeconds?: number | null;
    /** Optional task creation timestamp (used with taskTtlSeconds when taskExpiresAt is absent). */
    taskCreatedAt?: number | string | null;
    /** Test seam for active-turn grace liveness window (default 120_000ms). */
    activeTurnGraceWindowMs?: number;
    /** Test seam for active-turn grace re-check interval (default 30_000ms). */
    activeTurnGraceCheckIntervalMs?: number;
    /** Set only after isInteractiveDashboardTask verifies Hub-stamped origin; not inferred from alias or steering. */
    interactiveDashboardTask?: boolean;
    resumeOwnedFollowUp?: import("./receipt-ledger").OwnedFollowUpReceiptEntry;
    /** Test seam; production defaults to a 5s authoritative thread/read. */
    reconciliationIntervalMs?: number;
    log?: (m: string) => void;
    /** Dashboard chat may join the human TUI's current in-flight turn. */
    steerIfExternalTurn?: boolean;
    /** Exact owned-turn progress; callers may relay a throttled Hub heartbeat. */
    onActivity?: (event: CodexAppServerTaskActivity) => void;
    /** #6004 — real-time owned-turn thinking/text_delta/tool_start/tool_end stream for localStreamBus. */
    onLiveEvent?: (event: CodexAppServerLiveEvent) => void;
    /** Local opt-in only. Never inferred from messages or Hub metadata. */
    publicSummaryEnabled?: boolean;
    onQueueReceipt?: QueueReceiptSink;
    /** Exact body entered turn/start or turn/steer; FIFO admission is excluded. */
    onSubmitted?: (event: { taskId: string; turnId?: string; steered?: boolean }) => void;
    /** Exact task_started identity proof; queue admission alone is not enough. */
    onConsumed?: (event: { taskId: string; turnId: string; steered?: boolean }) => void;
    /**
     * Board #656. Fired once per capacity backoff while the node stays on this
     * same turn. Callers relay it as a non-terminal working status.
     */
    onCapacityRetry?: (attempt: number) => void | Promise<void>;
    /** Test seam. Production sleeps the real 30s / 60s / 120s backoff. */
    capacityRetrySleep?: (ms: number) => Promise<void>;
  },
): Promise<CodexAppServerThinkResult> {
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const log = opts.log ?? (() => {});
  const queuedAt = Date.now();
  const taskExpiresAtMs = resolveTaskExpiryMs(
    { expiresAt: opts.taskExpiresAt, ttlSeconds: opts.taskTtlSeconds, createdAt: opts.taskCreatedAt },
    queuedAt,
  );
  const explicitQueueTimeout = opts.queueTimeoutMs !== undefined
    || hasExplicitTimeoutEnvMs(process.env.ANET_QUEUE_TIMEOUT_MS);
  const queueTimeoutMs = opts.queueTimeoutMs
    ?? resolveCodexQueueTimeoutMs(
      process.env.ANET_QUEUE_TIMEOUT_MS,
      log,
      opts.interactiveDashboardTask === true,
      { taskExpiresAtMs, now: queuedAt },
    );
  const allowActiveTurnGrace = !explicitQueueTimeout;
  const activeTurnGraceWindowMs = opts.activeTurnGraceWindowMs ?? DEFAULT_CODEX_QUEUE_ACTIVE_TURN_WINDOW_MS;
  const activeTurnGraceCheckIntervalMs = opts.activeTurnGraceCheckIntervalMs ?? DEFAULT_CODEX_QUEUE_ACTIVE_GRACE_CHECK_MS;
  const graceHardCapAt = queuedAt + DEFAULT_INTERACTIVE_CODEX_QUEUE_TIMEOUT_MS;
  const graceDeadlineAt = taskExpiresAtMs !== undefined
    ? Math.min(taskExpiresAtMs, graceHardCapAt)
    : graceHardCapAt;
  const reconciliationIntervalMs = opts.reconciliationIntervalMs ?? 5_000;
  const { bridge, client } = session;

  return new Promise<CodexAppServerThinkResult>((resolve) => {
    let settled = false;
    let queueDeadlineElapsed = false;
    let activeTurnGraceDeferred = false;
    let activeTurnGraceLogged = false;
    let lastOtherTaskActivityAt = 0;
    const queueWatch = opts.onQueueReceipt && !opts.resumeOwnedFollowUp ? watchCodexQueue({
      budgetMs: queueTimeoutMs,
      position: () => bridge.unsubmittedQueueIndex(opts.taskId),
      report: opts.onQueueReceipt,
    }) : undefined;
    let submittedReported = false;
    let consumedReported = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastResponseActivityAt = 0;
    let queueTimer: ReturnType<typeof setTimeout> | undefined;
    let reconciliationTimer: ReturnType<typeof setTimeout> | undefined;
    let capacityRetries = 0;
    let capacityRetrying = false;
    let attemptTurnId: string | undefined;
    let toolsRan = false;
    let acceptedFollowUpInput = false;
    const sideEffectTurns = new Set<string>();
    // Only task_started proves ownership. Activity, steer and resume are insufficient.
    const currentThreadId = () => (typeof bridge.getThreadId === "function" ? bridge.getThreadId() : session.threadId) || "";
    let summaryThreadId: string | undefined;
    let summaryTurnId: string | undefined;
    const liveTracker = opts.onLiveEvent && typeof client?.on === "function"
      ? createCodexAppServerLiveStreamTracker({
          threadId: currentThreadId,
          onEvent: opts.onLiveEvent,
          publicSummary: opts.publicSummaryEnabled === true ? {
            taskId: opts.taskId,
            ownsTurn: id => id === summaryTurnId && currentThreadId() === summaryThreadId,
          } : undefined,
        })
      : null;
    if (liveTracker && opts.resumeOwnedFollowUp?.ownerTurnId) {
      liveTracker.bindTurn(opts.resumeOwnedFollowUp.ownerTurnId);
    }
    const clientLiveHandlers: Array<readonly [string, (params: unknown) => void]> = [];
    if (liveTracker) {
      for (const method of CODEX_APPSERVER_STREAM_METHODS) {
        if (opts.publicSummaryEnabled === true &&
          (method === "item/reasoning/textDelta" || method === "item/reasoning/delta")) continue;
        const handler = (params: unknown) => {
          try {
            liveTracker.handleNotification(method, params);
          } catch (error) {
            log(`[codex-app-server] live stream callback failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        };
        clientLiveHandlers.push([method, handler]);
        client.on(method, handler);
      }
    }
    const detachClientLiveHandlers = () => {
      if (typeof client?.off === "function") {
        for (const [method, handler] of clientLiveHandlers) {
          client.off(method, handler);
        }
      }
      clientLiveHandlers.length = 0;
      liveTracker?.reset();
    };
    const humanOwnedTurn = opts.interactiveDashboardTask === true;
    const onTurnRebound = (ev: { taskId?: string; fromTurnId?: string; toTurnId?: string }) => {
      if (ev.taskId !== opts.taskId || typeof ev.toTurnId !== "string") return;
      const previousTurnId = attemptTurnId;
      if (summaryTurnId && summaryTurnId === previousTurnId && ev.fromTurnId === summaryTurnId) {
        summaryTurnId = ev.toTurnId;
      }
      attemptTurnId = ev.toTurnId;
      session.steerController?.rebindOwnedTurn(previousTurnId, ev.toTurnId, humanOwnedTurn);
      liveTracker?.bindTurn(ev.toTurnId);
    };
    const finish = (r: CodexAppServerThinkResult) => {
      if (settled) return;
      settled = true;
      opts.workerSignal?.removeEventListener("abort", abortWorker);
      queueWatch?.close();
      session.steerController?.clearOwnedTurn(attemptTurnId);
      detachClientLiveHandlers();
      bridge.detachOwnedFollowUp?.(opts.taskId);
      bridge.off("task_reply", onReply);
      bridge.off("task_skipped", onSkipped);
      bridge.off("task_error", onError);
      bridge.off("task_runtime_submitted", onSubmitted);
      bridge.off("task_started", onStarted);
      bridge.off("task_turn_rebound", onTurnRebound);
      bridge.off("task_activity", onActivity);
      bridge.off("task_side_effect", onSideEffect);
      bridge.off("drain_deferred", onRequeued);
      bridge.off("steer_deferred", onRequeued);
      if (timer) clearTimeout(timer);
      if (queueTimer && !queueDeadlineElapsed && !r.skipped) {
        // #1935 — this call is ending while the task never entered a turn: the
        // admission deadline is still pending and no task_started arrived, so
        // the bridge FIFO row may still be sitting there.
        //
        // Every terminal path removes that row, matching the deadline path.
        // The invariant: **what we already reported to the sender must match
        // what the system does next.** We answered `failed` — the task must not
        // quietly run hours later; we answered with a reply — the duplicate row
        // must not run a second turn (#1900, except with no trace at all,
        // because by then these listeners are gone and even task_started logs
        // nothing).
        //
        // Only this task's row is touched, and only after its own terminal
        // outcome was reported. A wrong terminal (a ghost task_reply, say) is a
        // defect in whatever emitted it; keeping the row as insurance against
        // that would convert it into invisible duplicate execution.
        if (bridge.cancelQueuedTask(opts.taskId)) {
          log(`[codex-app-server] task ${opts.taskId} settled before admission; queued FIFO row cancelled`);
        } else {
          // Already out of FIFO (a start RPC is in flight) — we cannot stop it,
          // and no task_started reached us, so this one really can still run.
          log(`[codex-app-server] task ${opts.taskId} settled before admission; FIFO row already gone and may still execute`);
        }
      }
      if (queueTimer) clearTimeout(queueTimer);
      if (reconciliationTimer) clearTimeout(reconciliationTimer);
      resolve(r);
    };
    const onReply = (ev: { taskId: string; text: string }) => {
      if (ev.taskId !== opts.taskId) return;
      log(`[codex-app-server] task_reply ${ev.taskId} (${ev.text.length}ch)`);
      finish({ replyText: ev.text, failed: false, queued: false });
    };
    const onSkipped = (ev: { taskId: string; reason: string }) => {
      if (ev.taskId !== opts.taskId) return;
      // #1930 — the bridge dropped our queued row before its turn: the Hub no
      // longer had it pending. No turn ran, so no reply exists to deliver.
      log(`[codex-app-server] task ${ev.taskId} skipped before its turn (${ev.reason}); no turn started`);
      finish({ replyText: "", failed: false, queued: false, skipped: true });
    };
    const pauseDeadlinesForCapacityWait = () => {
      // #656 × #651: this backoff is not model-idle time and not an OpenCode
      // reply deadline. Drop both timers for the wait. They are re-armed only
      // after the same body is submitted again, so the sleep cannot fail the
      // task or be mistaken for the timeout that aborts a shared session.
      lastResponseActivityAt = Date.now();
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (queueTimer) {
        clearTimeout(queueTimer);
        queueTimer = undefined;
      }
    };
    const failCapacityOrFinish = (raw: string, queued = false) => {
      if (settled || capacityRetrying) return;
      log(`[codex-app-server] task_error ${opts.taskId}: ${raw}`);
      if (acceptedFollowUpInput) {
        finish({ replyText: `codex-app-server 错误: ${raw}`, failed: true, queued });
        return;
      }
      // Mutation anchor: a fake app-server test goes red if this call stops
      // deciding to retry (board #656).
      const capacityDecision = capacityRetryDecision(capacityRetries, raw, toolsRan);
      if (capacityDecision.action === "retry") {
        capacityRetrying = true;
        capacityRetries += 1;
        summaryTurnId = undefined;
        liveTracker?.reset();
        pauseDeadlinesForCapacityWait();
        log(`[codex-app-server] model at capacity; retry ${capacityDecision.attempt}/${CAPACITY_RETRY_LIMIT} in ${capacityDecision.waitMs}ms; same model, deadlines paused`);
        void pauseForCapacityRetry(capacityDecision, {
          sleep: opts.capacityRetrySleep,
          onRetry: opts.onCapacityRetry,
        }).then(async () => {
          if (settled) return;
          capacityRetrying = false;
          try {
            const submitted = await bridge.submitTask({
              taskId: opts.taskId,
              text: opts.text,
              ...(opts.imagePaths?.length ? { imagePaths: opts.imagePaths } : {}),
              from: opts.from,
              steerIfExternalTurn: opts.steerIfExternalTurn,
              interactiveDashboardTask: opts.interactiveDashboardTask === true,
              submissionAttempted: true,
            });
            if (settled) return;
            if (submitted.started) armResponseIdleTimer();
            else armQueueTimer();
          } catch (error) {
            if (settled) return;
            const message = error instanceof Error ? error.message : String(error);
            failCapacityOrFinish(message, queued);
          }
        });
        return;
      }
      const replyText = capacityDecision.action === "exhaust"
        ? `codex-app-server 错误: ${CAPACITY_RETRY_EXHAUSTED_TEXT}`
        : capacityDecision.action === "side_effect"
          ? `codex-app-server 错误: ${CAPACITY_RETRY_SIDE_EFFECT_TEXT}`
          : `codex-app-server 错误: ${raw}`;
      finish({ replyText, failed: true, queued });
    };
    const onError = (ev: { taskId: string; error: string; queued?: boolean; interrupted?: boolean; partialReplyText?: string }) => {
      if (ev.taskId !== opts.taskId) return;
      if (ev.interrupted) {
        finish({ replyText: `codex-app-server 错误: ${ev.error}`, failed: true, queued: false, interrupted: true, partialReplyText: ev.partialReplyText });
        return;
      }
      failCapacityOrFinish(ev.error, ev.queued);
    };
    const armResponseIdleTimer = () => {
      if (settled || timer) return;
      if (queueTimer) {
        clearTimeout(queueTimer);
        queueTimer = undefined;
      }
      lastResponseActivityAt = Date.now();
      const checkResponseIdle = async () => {
        const idleMs = Date.now() - lastResponseActivityAt;
        if (idleMs < timeoutMs) {
          timer = setTimeout(checkResponseIdle, timeoutMs - idleMs);
          return;
        }
        if (attemptTurnId && bridge.probeIdleTurn) {
          // Keep the timer handle installed so activity during the final read
          // still renews the deadline. A terminal notification wins the race.
          const checking = timer;
          const checkedTurnId = attemptTurnId;
          await bridge.probeIdleTurn(checkedTurnId);
          if (settled || timer !== checking) return;
          if (checkedTurnId !== attemptTurnId) lastResponseActivityAt = Date.now();
          const remaining = timeoutMs - (Date.now() - lastResponseActivityAt);
          if (remaining > 0) {
            timer = setTimeout(checkResponseIdle, remaining);
            return;
          }
          bridge.markResponseTimeout(opts.taskId, checkedTurnId);
        }
        timer = undefined;
        const label = opts.interactiveDashboardTask ? "任务" : `任务 ${opts.taskId} `;
        const duration = timeoutMs % 60_000 === 0 ? `${timeoutMs / 60_000} 分钟` : `${Math.ceil(timeoutMs / 1000)} 秒`;
        log(`[codex-app-server] response idle timeout task=${opts.taskId} turn=${attemptTurnId ?? "unknown"} idleMs=${idleMs}`);
        finish({
          replyText: `codex-app-server 错误: ${label}超时（开始处理后连续 ${duration}无活动）。Codex 可能仍在执行，请先在节点上检查进度，避免重复执行。`,
          failed: true,
          queued: false,
        });
      };
      timer = setTimeout(checkResponseIdle, timeoutMs);
    };
    // Capture before cancellation removes the evidence. An RPC that requeued
    // the row could already have reached the server. Never offer a retry there.
    const queueSnapshot = () => ({
      depth: bridge.queueDepth?.() ?? null,
      waitingAhead: bridge.unsubmittedQueueIndex?.(opts.taskId) ?? null,
      submittedAt: bridge.activeTurnSubmittedAt?.() ?? null,
    });
    const finishQueueTimeout = ({ depth, waitingAhead, submittedAt }: ReturnType<typeof queueSnapshot>) => {
      const now = Date.now();
      const waitedMs = Math.max(0, now - queuedAt);
      const wait = activeTurnGraceDeferred ? Math.max(queueTimeoutMs, waitedMs) : queueTimeoutMs;
      const unsubmitted = waitingAhead !== null && !submittedReported;
      if (unsubmitted) queueWatch?.removed();
      log(`[codex-app-server] queue_expired ${JSON.stringify({
        taskId: opts.taskId, budgetMs: queueTimeoutMs, waitedMs, depth, waitingAhead, unsubmitted,
        activeTurnAgeMs: submittedAt === null ? null : Math.max(0, now - submittedAt),
      })}`);
      finish({
        replyText: unsubmitted
          ? queueExpiredReply(opts.taskId, wait)
          : `任务 ${opts.taskId} 在队列中等待 ${formatQueueTimeoutLabel(wait)}后已移出队列。提交状态尚未确认，请先核对节点进度，避免重复执行。`,
        failed: true,
        queued: true,
        queueExpired: true,
      });
    };
    const onRequeued = (ev: { taskId: string }) => {
      if (!queueDeadlineElapsed || ev.taskId !== opts.taskId) return;
      // The deadline may fire while this row is between FIFO shift and a
      // failed turn/start or turn/steer RPC. If that RPC requeues it, remove
      // it immediately instead of leaving a ghost row behind a model timer.
      const snapshot = queueSnapshot();
      if (bridge.cancelQueuedTask(opts.taskId)) {
        finishQueueTimeout(snapshot);
      }
    };
    const onSubmitted = (ev: { taskId: string; turnId?: string; steered?: boolean; ownedFollowUp?: boolean }) => {
      if (ev.taskId === opts.taskId && ev.ownedFollowUp === true) acceptedFollowUpInput = true;
      if (ev.taskId !== opts.taskId || submittedReported) return;
      submittedReported = true;
      queueWatch?.close();
      try {
        opts.onSubmitted?.(ev);
      } catch (error) {
        log(`[codex-app-server] runtime-submitted callback failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const onSideEffect = (ev: { taskId: string; turnId: string }) => {
      if (ev.taskId !== opts.taskId || typeof ev.turnId !== "string") return;
      sideEffectTurns.add(ev.turnId);
      if (ev.turnId === attemptTurnId) toolsRan = true;
    };
    const onStarted = (ev: { taskId: string; turnId: string; steered?: boolean }) => {
      if (ev.taskId !== opts.taskId) {
        if (ev.turnId === summaryTurnId) summaryTurnId = undefined;
        return;
      }
      if (ev.turnId !== attemptTurnId) {
        attemptTurnId = ev.turnId;
        toolsRan = sideEffectTurns.has(ev.turnId);
      }
      if (opts.publicSummaryEnabled === true) {
        summaryThreadId = currentThreadId();
        summaryTurnId = ev.steered === false && !opts.resumeOwnedFollowUp ? ev.turnId : undefined;
      }
      session.steerController?.noteOwnedTurnActive(ev.turnId, humanOwnedTurn);
      liveTracker?.bindTurn(ev.turnId);
      log(`[codex-app-server] task_started ${ev.taskId} turn=${ev.turnId}${ev.steered ? " (steered)" : ""}`);
      if (!consumedReported) {
        consumedReported = true;
        queueWatch?.close();
        try {
          opts.onConsumed?.(ev);
        } catch (error) {
          log(`[codex-app-server] consumed callback failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      armResponseIdleTimer();
    };
    const onActivity = (ev: CodexAppServerTaskActivity) => {
      if (ev.taskId !== opts.taskId) {
        if (!timer) lastOtherTaskActivityAt = Date.now();
        return;
      }
      if (!timer) return;
      if (typeof ev.turnId === "string" && ev.turnId) liveTracker?.bindTurn(ev.turnId);
      // Hot path: streamed deltas may arrive many times per second. Updating
      // one timestamp avoids clear/set timer churn and per-token log floods;
      // the existing timer checks the timestamp at the current deadline and
      // reschedules only once for the remaining idle window.
      lastResponseActivityAt = Date.now();
      try {
        opts.onActivity?.(ev);
      } catch (error) {
        log(`[codex-app-server] activity heartbeat callback failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    // A shared app-server WebSocket can miss an individual terminal
    // notification while the authoritative thread history still records the
    // completed turn. Periodically reconcile the exact active turn so one
    // dropped frame cannot wedge this task and every later FIFO entry for the
    // lifetime of the bridge process.
    const scheduleReconciliation = () => {
      if (settled || reconciliationIntervalMs <= 0) return;
      reconciliationTimer = setTimeout(async () => {
        try {
          const reconciled = await bridge.reconcileActiveTurn();
          await bridge.reconcileOwnedFollowUps?.();
          if (reconciled.recovered) {
            log(`[codex-app-server] recovered missed terminal event for turn ${reconciled.turnId}`);
          }
        } catch (e) {
          // A failed read is not evidence that the turn completed. Preserve
          // the local claim and retry; the normal task timeout remains the
          // outer bound.
          log(`[codex-app-server] turn reconciliation failed: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          scheduleReconciliation();
        }
      }, reconciliationIntervalMs);
    };

    const abortWorker = () => finish({ replyText: "Codex worker cancelled", failed: true, queued: false });
    if (opts.workerSignal?.aborted) return abortWorker();
    opts.workerSignal?.addEventListener("abort", abortWorker, { once: true });
    bridge.on("task_reply", onReply);
    bridge.on("task_skipped", onSkipped);
    bridge.on("task_error", onError);
    bridge.on("task_runtime_submitted", onSubmitted);
    bridge.on("task_started", onStarted);
    bridge.on("task_turn_rebound", onTurnRebound);
    bridge.on("task_activity", onActivity);
    bridge.on("task_side_effect", onSideEffect);
    bridge.on("drain_deferred", onRequeued);
    bridge.on("steer_deferred", onRequeued);
    scheduleReconciliation();

    const getActiveTurnLastActivityAt = (): number | null => {
      if (typeof bridge.activeTurnLastActivityAt === "function") {
        return bridge.activeTurnLastActivityAt();
      }
      return lastOtherTaskActivityAt > 0 ? lastOtherTaskActivityAt : null;
    };

    const checkQueueDeadline = () => {
      if (settled) return;
      queueTimer = undefined;
      const now = Date.now();
      if (allowActiveTurnGrace && activeTurnGraceWindowMs > 0 && now < graceDeadlineAt) {
        const lastActiveAt = getActiveTurnLastActivityAt();
        if (lastActiveAt !== null) {
          const idleSinceActivityMs = Math.max(0, now - lastActiveAt);
          if (idleSinceActivityMs < activeTurnGraceWindowMs) {
            const remainingActiveMs = activeTurnGraceWindowMs - idleSinceActivityMs;
            const remainingGraceMs = graceDeadlineAt - now;
            const nextCheckMs = Math.max(
              1,
              Math.min(remainingActiveMs, remainingGraceMs, activeTurnGraceCheckIntervalMs),
            );
            activeTurnGraceDeferred = true;
            if (!activeTurnGraceLogged) {
              activeTurnGraceLogged = true;
              log(`[codex-app-server] queue deadline deferred for ${opts.taskId}: active turn had activity ${Math.round(idleSinceActivityMs / 1000)}s ago (grace cap in ${formatQueueTimeoutLabel(remainingGraceMs)})`);
            }
            queueTimer = setTimeout(checkQueueDeadline, nextCheckMs);
            return;
          }
        }
      }
      // A task still present in FIFO must be removed before we report a queue
      // timeout; otherwise it could execute later after its Hub row is already
      // terminal. If it already left FIFO (start RPC in flight or a lost
      // task_started event), switch to the normal response timer so the task
      // remains finite without falsely cancelling a running turn.
      queueDeadlineElapsed = true;
      const snapshot = queueSnapshot();
      if (!bridge.cancelQueuedTask(opts.taskId)) {
        // This is also the finite bound for a turn/start RPC that never
        // resolves and therefore cannot emit task_started: it has left FIFO,
        // so convert the elapsed admission deadline into the normal bounded
        // model-response wait instead of silently hanging forever.
        log(`[codex-app-server] queue deadline reached after task left FIFO; arming response timeout for ${opts.taskId}`);
        armResponseIdleTimer();
        return;
      }
      finishQueueTimeout(snapshot);
    };

    const armQueueTimer = () => {
      if (settled || queueTimer) return;
      queueTimer = setTimeout(checkQueueDeadline, queueTimeoutMs);
    };
    armQueueTimer();

    const submission = opts.resumeOwnedFollowUp
      ? bridge.resumeOwnedFollowUp(opts.resumeOwnedFollowUp).then(() => ({ started: true as const, turnId: opts.resumeOwnedFollowUp!.ownerTurnId, steered: false }))
      : bridge.submitTask({
        taskId: opts.taskId,
        text: opts.text,
        ...(opts.imagePaths?.length ? { imagePaths: opts.imagePaths } : {}),
        from: opts.from,
        steerIfExternalTurn: opts.steerIfExternalTurn,
        interactiveDashboardTask: opts.interactiveDashboardTask === true,
        terminalReply: opts.terminalReply === true,
      });
    submission.then((r) => {
        // Compatibility fallback for bridge implementations predating the
        // task_started event. The real bridge emits before this continuation;
        // armResponseIdleTimer is idempotent, so both paths cannot double-arm.
        if (r.started && r.turnId) liveTracker?.bindTurn(r.turnId);
        if (r.started) armResponseIdleTimer();
        if (!r.started) queueWatch?.entered();
        if (!r.started) log(`[codex-app-server] task ${opts.taskId} queued (a turn is in flight)`);
        else if (r.steered) log(`[codex-app-server] task ${opts.taskId} steered into human turn ${r.turnId}`);
      })
      .catch((e) => {
        if (e instanceof QueueAdmissionError && !settled) {
          queueWatch?.refused(e.reason);
          const message = e.reason === "sender_limit" ? "同一发送人已有两条等待请求" : "普通协作队列已满";
          finish({ replyText: `codex-app-server 错误: 任务 ${opts.taskId} 未进入队列（${message}），仍未开始`,
            failed: true, queued: false });
          return;
        }
        failCapacityOrFinish(String(e?.message ?? e));
      });
  });
}
