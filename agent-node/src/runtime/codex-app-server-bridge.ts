// RFC-030 Phase 0 — Minimal bridge for the shared-thread PoC.
//
// The bridge:
//   - Owns a single CodexAppServerClient connection.
//   - Binds one persistent thread (via `thread/resume`).
//   - Maps each Agent Network task_id ↔ one Codex `turnId`.
//   - Filters incoming events to the configured thread and `pendingTurns`
//     the bridge itself created (per RFC §7.5).
//   - Shared: leave approvals to the human TUI (§7.6).
//   - Owned: resolve headless approvals for the current network turn only.
//   - Emits `task_reply` with the final agent text mapped back to the
//     originating `task_id` when its turn completes.
//
// Scope discipline (通信龙): Phase 0 is a PoC only. This bridge deliberately
// does NOT:
//   - Persist routing or result data itself. #703 keeps the minimal durable
//     task↔turn receipt ledger beside node config; this bridge only exposes a
//     read-only exact-turn inspector for recovery.
//   - Reconnect on transport loss (Phase 1 will add `thread/resume` retry).
//   - Wire into CommHub / cli.ts (§8.4 is Phase 1).
//   - Steer / cancel / interrupt (§7.4 is future scope).
//   - Run a tool proxy (§8.6 later).

import { EventEmitter } from "events";
import { checkRoom, QueueTurns } from "./codex-app-server/queue-policy";
import { confirmedUnattendedPolicy, headlessApprovalReply, resolveOwnedCodexPolicy, type OwnedCodexPolicy } from "./codex-app-server/owned-policy";
import { CodexAppServerClient, type JsonRpcReverseRequest } from "./codex-app-server-client";
import { DEFAULT_RESUME_ATTEMPTS, DEFAULT_RESUME_TIMEOUT_MS } from "./codex-app-server/resume-timeout";
import { isCodexSideEffectItem } from "./capacity-retry";
import type { PersistedTurnResult, OwnedFollowUpReceiptEntry } from "./codex-app-server/receipt-ledger";
import { OwnedFollowUpController, provesFollowUpInput, type OwnedFollowUpAdapter } from "./codex-app-server/owned-followup-controller";
import { extractCodexTurnErrorText } from "./codex-app-server/error-format";
import { parseCodexTokenUsageNotification } from "./runtime-context-usage";

/** Newest turns read when recovering or reconciling a turn from history. */
const RECENT_TURNS_PAGE_SIZE = 10;

// ────────────────────────────────────────────────────────────────────────────
// Public shapes
// ────────────────────────────────────────────────────────────────────────────

export interface CodexAppServerBridgeOptions {
  /** Omit on attached/shared servers, even if the node has local flags. */
  ownedPolicy?: OwnedCodexPolicy;
  workerCwd?: string;
  ownedFollowUpAdapter?: OwnedFollowUpAdapter;
  client: CodexAppServerClient;
  /**
   * Persistent thread ID this bridge binds to (from node config). Leave
   * empty/undefined to have `bootstrap()` create a fresh thread and adopt
   * its id (network-runtime mode, where the bridge owns the thread). A
   * non-empty id is resumed; if the resume fails because the thread has no
   * persisted rollout yet, bootstrap falls back to creating a new one.
   */
  threadId?: string;
  /** Optional label for logs. */
  bridgeLabel?: string;
  /** Slow full-history fallback; production default avoids 5s multi-MB reads. */
  fullHistoryReconciliationIntervalMs?: number;
  /** Shared co-presence fresh start: wait for the human TUI to own a thread. */
  deferThreadUntilTui?: boolean;
  /**
   * #1930 — consulted when a *queued* row reaches the front of the FIFO,
   * right before its turn would start. Return false to drop it instead
   * (the bridge then emits `task_skipped` for that taskId). Rows that start
   * immediately on submit are never consulted: nothing external can have
   * changed between arrival and start.
   *
   * Why this exists: the model can `ack_inbox` a row on the Hub while that
   * row is still waiting here (the model's MCP goes straight to the Hub;
   * agent-node never sees the call). Without this gate the row still runs
   * one wasted turn when the queue reaches it. Legacy checks fail open.
   * An opted-in start grant can return "defer" on uncertainty. Never drop
   * such a row or pass its body to the runtime until the grant is confirmed.
   */
  boundedQueue?: boolean;
  shouldStartQueued?: (task: { taskId: string; text: string; from?: string }) => Promise<boolean | "defer">;
  deferredThreadTimeoutMs?: number;
  /**
   * Deadline for each startup `thread/resume` of a persisted thread. Defaults
   * to 300 s (see codex-app-server/resume-timeout.ts); the JSON-RPC client's
   * generic 30 s default is too short for threads with very large rollouts.
   */
  resumeTimeoutMs?: number;
  /** Total startup resume attempts when the resume times out (default 2). */
  resumeAttempts?: number;
  deferredResumeAttempts?: number;
  deferredResumeGapMs?: number;
  initialDeferredThreadId?: string;
  onDeferredCandidate?: (threadId: string) => void | Promise<void>;
  /**
   * Shared-TUI candidates are not durable until Codex creates their rollout.
   * Production supplies an exact CODEX_HOME lookup; the optional seam keeps
   * protocol-only users and unit fakes independent from a local filesystem.
   */
  isDeferredThreadMaterialized?: (threadId: string) => boolean | Promise<boolean>;
  /** Optional dynamic per-turn model / effort overrides injected into `turn/start`. */
  turnOverrides?: () => { model?: string; effort?: string } | undefined;
}

export type BridgeStatus =
  | "connecting"
  | "idle"
  | "working"
  | "waiting_human"
  | "offline";

export interface PendingTurn {
  followUpAnswer?: boolean;
  taskId: string;
  clientUserMessageId: string;
  submittedAt: number;
  turnId?: string;
  /** Raw id returned by turn/start; may be superseded by a goal successor race. */
  responseTurnId?: string;
  /** True once an app-server userMessage echoes our exact client id. */
  identityConfirmed?: boolean;
  /** task_started must precede any terminal task event. */
  startAnnounced?: boolean;
  /** The owning task already returned a timeout. Retain the claim, never steer it. */
  responseTimedOut?: boolean;
  /** Epoch ms when markResponseTimeout flagged this turn. */
  timedOutAt?: number;
  /** Latest real Codex activity observed AFTER markResponseTimeout (recovers live visibility). */
  resumedActivityAt?: number;
  lastActivityKind?: CodexAppServerTaskActivity["kind"];
  idleProbe?: Promise<void>;
  /** An unknown successor appeared before our client-id echo. */
  competingTurnObserved?: boolean;
  /** Terminal raced turn/start response or identity confirmation. */
  deferredTerminal?: { turnId: string; status?: string; error?: string };
  /** A tool item landed on this turn. Kept across the identity echo. */
  sideEffectObserved?: boolean;
  agentTextChunks: string[];
  finalText?: string;
}

interface SteeredTurn {
  tasks: Map<string, PendingTurn>;
  acceptedTaskIds: Set<string>;
  agentTextChunks: string[];
  finalText?: string;
  terminal?: { status?: string; error?: string };
  sideEffectObserved?: boolean;
}

interface QueuedCodexTask {
  imagePaths?: readonly string[];
  terminalReply?: boolean;
  followUpAnswer?: boolean;
  /** A deferred RPC may have reached the server. Never call it unsubmitted. */
  submissionAttempted?: boolean;
  taskId: string;
  text: string;
  from?: string;
  steerIfExternalTurn?: boolean;
  /** Explicit Hub-authenticated Dashboard audience, never inferred from alias or steer permission. */
  interactiveDashboardTask?: boolean;
}

export interface WaitingApproval {
  reverseRequestId: number | string;
  method: string;
  params: unknown;
  observedAt: number;
}

export interface TimedOutActiveTurnSnapshot {
  taskId: string;
  turnId: string;
  threadId: string | null;
  submittedAt: number;
  timedOutAt: number;
  resumedActivityAt: number | null;
  lastActivityKind: CodexAppServerTaskActivity["kind"] | null;
}

export interface ActiveTurnReconciliation {
  /** Whether a missed terminal notification was recovered from thread/read. */
  recovered: boolean;
  /** Active turn id observed when reconciliation started, if any. */
  turnId: string | null;
  /** Authoritative status returned by thread/read when a turn was found. */
  status?: string;
}

export interface CodexAppServerTaskActivity {
  taskId: string;
  turnId: string;
  kind: "item_started" | "agent_delta" | "item_completed" | "progress";
}

export class CodexBridgeNotReadyError extends Error {
  readonly code = "CODEX_BRIDGE_WAITING_FOR_TUI_THREAD";
  readonly retryable = true;
  constructor() { super("Codex bridge is waiting for the first TUI-owned thread; retry this task after binding"); }
}

// ────────────────────────────────────────────────────────────────────────────
// Bridge
// ────────────────────────────────────────────────────────────────────────────

/**
 * Events:
 *   - "status_changed"    → { previous, current }
 *   - "waiting_human"     → WaitingApproval (bridge did not respond)
 *   - "headless_approval" → { method, accepted } (no sensitive request data)
 *   - "approval_resolved" → { reverseRequestId } — from serverRequest/resolved
 *   - "task_started"      → { taskId, turnId, steered } — model budget starts
 *   - "task_activity"     → CodexAppServerTaskActivity — exact owned turn made progress
 *   - "task_side_effect"  → { taskId, turnId } — this round already ran a tool
 *   - "task_turn_rebound" → { taskId, fromTurnId, toTurnId } — client-id repair
 *   - "task_reply"        → { taskId, text }  — final agent message
 *   - "task_error"        → { taskId, error }
 *   - "task_skipped"      → { taskId, reason } — queued row dropped before its turn (#1930)
 *   - "cross_thread_drop" → { event } — event for a thread we don't own
 *   - "unowned_turn_drop" → { turnId, event } — turn started outside this bridge
 */
/** Startup resume of a persisted thread timed out on every attempt. */
export class CodexResumeTimeoutError extends Error {
  constructor(
    readonly threadId: string,
    readonly attempts: number,
    readonly timeoutMs: number,
    readonly elapsedMs: number,
  ) {
    super(
      `thread/resume ${threadId} timed out ${attempts}x (${timeoutMs}ms each, ${elapsedMs}ms total); ` +
        `the thread may just be very large — raise ANET_CODEX_RESUME_TIMEOUT_MS`,
    );
    this.name = "CodexResumeTimeoutError";
  }
}

export class CodexAppServerBridge extends EventEmitter {
  private client: CodexAppServerClient;
  private threadId: string;
  private readonly label: string;
  private status: BridgeStatus = "connecting";
  private activeTurnId: string | null = null;
  private readonly deferThreadUntilTui: boolean;
  private deferredThreadIds = new Set<string>();
  private deferredResolve: ((threadId: string) => void) | null = null;
  private deferredReject: ((error: Error) => void) | null = null;
  private deferredBindingId: string | null = null;
  private readonly deferredThreadTimeoutMs: number;
  private readonly resumeTimeoutMs: number;
  private readonly resumeAttempts: number;
  private readonly deferredResumeAttempts: number;
  private readonly deferredResumeGapMs: number;
  private readonly initialDeferredThreadId: string;
  private readonly onDeferredCandidate?: (threadId: string) => void | Promise<void>;
  private readonly isDeferredThreadMaterialized?: (threadId: string) => boolean | Promise<boolean>;
  private readonly shouldStartQueued?: CodexAppServerBridgeOptions["shouldStartQueued"];
  private readonly workerCwd?: string;
  private ownedPolicy?: OwnedCodexPolicy;
  private unattendedConfirmed = false;
  private readonly turnOverrides?: CodexAppServerBridgeOptions["turnOverrides"];
  private readonly ownedFollowUps?: OwnedFollowUpController;
  /**
   * A turn started by the human TUI. Dashboard chat is allowed to steer this
   * turn so a message sent while the human is actively using the TUI does not
   * sit behind a ten-minute FIFO timeout. Agent-to-agent tasks never steer a
   * human turn; callers must opt in explicitly.
   */
  private externalActiveTurnId: string | null = null;
  /** False when reconnect history proves the active turn came from anet. */
  private externalActiveTurnSteerable = false;
  /** Latest real model/tool activity timestamp observed on the current in-flight turn. */
  private lastInFlightActivityAt = 0;
  private lastInFlightActivityTurnId: string | null = null;
  private timedOutReconcileTimer: ReturnType<typeof setInterval> | null = null;
  /** Dashboard tasks accepted through turn/steer, grouped by human turn. */
  private steeredTurns = new Map<string, SteeredTurn>();
  /**
   * Synchronous claim taken BEFORE the `turn/start` RPC round-trip.
   * `activeTurnId` alone is insufficient as a mutual-exclusion guard: it is
   * only assigned after the server responds, so two concurrent
   * `startTaskTurn` calls could both pass the `activeTurnId === null` check
   * and double-start (通信龙 review finding #1).
   */
  private turnClaimed = false;
  private pendingTurns = new Map<string, PendingTurn>();
  /** Turn ids that already showed a tool item, even before identity is confirmed. */
  private sideEffectTurnIds = new Set<string>();
  /** Stable task identity across turn-id replacement races. */
  private pendingByClientUserMessageId = new Map<string, PendingTurn>();
  /** Reverse-request ids we've observed but not resolved (bridge policy). */
  private waitingApprovals = new Map<number | string, WaitingApproval>();
  /**
   * Waiting tasks: authenticated Dashboard first, stable FIFO within each lane.
   * The original single-lane queue (通信龙 review finding #2;
   * RFC §6.3 — Phase 0 gate requires the second concurrent task to queue
   * stably rather than error). Drained on turn completion/error.
   */
  private taskQueue: QueuedCodexTask[] = [];
  private readonly queueTurns?: QueueTurns;
  private checking?: QueuedCodexTask;
  private queueRetry?: ReturnType<typeof setTimeout>;
  private draining = false;
  private followUpSettlement = false;
  /** Coalesce watchdog reads so concurrent callers never stampede app-server. */
  private reconciliationInFlight: Promise<ActiveTurnReconciliation> | null = null;
  private readonly fullHistoryReconciliationIntervalMs: number;
  private lastFullHistoryReconciliationAt = Date.now();
  /** History-paging requests this app-server build rejected (see resumeThread). */
  private historyPagingUnsupported = new Set<"thread/resume" | "thread/turns/list">();

  constructor(opts: CodexAppServerBridgeOptions) {
    super();
    this.client = opts.client;
    this.threadId = opts.threadId ?? "";
    this.label = opts.bridgeLabel ?? `bridge:${(this.threadId || "new").slice(0, 8)}`;
    this.fullHistoryReconciliationIntervalMs =
      opts.fullHistoryReconciliationIntervalMs ?? 60_000;
    this.deferThreadUntilTui = opts.deferThreadUntilTui === true;
    this.deferredThreadTimeoutMs = opts.deferredThreadTimeoutMs ?? opts.resumeTimeoutMs ?? DEFAULT_RESUME_TIMEOUT_MS;
    this.resumeTimeoutMs = opts.resumeTimeoutMs ?? DEFAULT_RESUME_TIMEOUT_MS;
    this.resumeAttempts = Math.max(1, opts.resumeAttempts ?? DEFAULT_RESUME_ATTEMPTS);
    // An explicit attempt cap remains a test/debug seam. Production is
    // governed by deferredThreadTimeoutMs, not the old 100 * 200 ms window.
    this.deferredResumeAttempts = opts.deferredResumeAttempts ?? Number.POSITIVE_INFINITY;
    this.deferredResumeGapMs = opts.deferredResumeGapMs ?? 200;
    this.initialDeferredThreadId = opts.initialDeferredThreadId ?? "";
    this.onDeferredCandidate = opts.onDeferredCandidate;
    this.isDeferredThreadMaterialized = opts.isDeferredThreadMaterialized;
    this.shouldStartQueued = opts.shouldStartQueued;
    if (opts.boundedQueue) this.queueTurns = new QueueTurns();
    this.turnOverrides = opts.turnOverrides;
    this.workerCwd = opts.workerCwd;
    this.ownedPolicy = opts.ownedPolicy;
    if (opts.ownedFollowUpAdapter) this.ownedFollowUps = new OwnedFollowUpController(opts.ownedFollowUpAdapter, {
      threadId: () => this.threadId,
      steer: async (entry, text) => {
        const steerInput = { threadId: entry.threadId, expectedTurnId: entry.ownerTurnId, input: [{ type: "text", text }] };
        const request = this.client.request("turn/steer", steerInput);
        this.emit("task_runtime_submitted", { taskId: entry.taskId, turnId: entry.ownerTurnId, steered: true, ownedFollowUp: true });
        if (extractTurnId(await request) !== entry.ownerTurnId) throw new Error("owned steer did not confirm the expected turn");
      },
      acceptance: entry => this.findFollowUpAcceptance(entry),
      findAnswer: entry => this.findFollowUpAnswer(entry),
      inspect: (thread, turn, clientId) => this.inspectPersistedTurn(thread, turn, clientId),
      enqueueAnswer: (entry, text) => { this.enqueueWaitingTask({ taskId: entry.taskId, text, from: entry.replyTo, interactiveDashboardTask: true, followUpAnswer: true }); void this.drainQueue(); },
      adoptAnswer: entry => this.adoptFollowUpAnswer(entry),
      emit: (name, event) => { if (name === "task_skipped" && typeof event.taskId === "string") this.cancelQueuedTask(event.taskId); this.emit(name, event); },
    });
    this.attachClientListeners();
  }

  /** No action text is accepted here: resume only durable input/reply identities. */
  async resumeOwnedFollowUp(entry: OwnedFollowUpReceiptEntry): Promise<void> {
    if (!this.ownedFollowUps) throw new Error("owned follow-up adapter unavailable; preserve receipt");
    await this.ownedFollowUps.resume(entry);
  }
  detachOwnedFollowUp(taskId: string): void { this.ownedFollowUps?.forget(taskId); }
  hasOwnedFollowUp(taskId: string): boolean { return this.ownedFollowUps?.has(taskId) === true; }
  async reconcileOwnedFollowUps(): Promise<void> {
    if (!this.ownedFollowUps) return;
    await this.ownedFollowUps.reconcile();
    if (this.turnClaimed && !this.activeTurnId && [...this.pendingByClientUserMessageId.values()].some(p => p.followUpAnswer && !p.identityConfirmed)) {
      const result = await this.client.request<{ thread?: { status?: unknown } }>("thread/read", { threadId: this.threadId, includeTurns: false });
      if (extractThreadStatus(result.thread?.status) === "idle") {
        for (const [id, pending] of this.pendingByClientUserMessageId) if (pending.followUpAnswer && !pending.identityConfirmed) this.pendingByClientUserMessageId.delete(id);
        this.turnClaimed = false;
      }
    }
    void this.drainQueue();
  }

  private async followUpHistory(threadId: string): Promise<Array<{ id?: string; items?: any[] }>> {
    const turns: Array<{ id?: string; items?: any[] }> = [];
    if (!this.historyPagingUnsupported.has("thread/turns/list")) {
      try {
        let cursor: string | undefined;
        for (let pageNo = 0; pageNo < 100; pageNo++) {
          const page = await this.client.request<{ data?: Array<{ id?: string; items?: any[] }>; nextCursor?: string | null }>("thread/turns/list", { threadId, limit: 100, sortDirection: "desc", itemsView: "full", ...(cursor ? { cursor } : {}) });
          turns.push(...(page.data ?? []));
          if (!page.nextCursor) return turns;
          cursor = page.nextCursor;
        }
        throw new Error("follow-up history exceeded bounded pagination");
      } catch (error) {
        if (!isUnsupportedHistoryPaging(error, "thread/turns/list")) throw error;
        this.historyPagingUnsupported.add("thread/turns/list");
      }
    }
    const result = await this.client.request<{ thread?: { turns?: Array<{ id?: string; items?: any[] }> } }>("thread/read", { threadId, includeTurns: true });
    return result.thread?.turns ?? [];
  }
  private async findFollowUpAcceptance(entry: OwnedFollowUpReceiptEntry): Promise<boolean> {
    const turn = (await this.followUpHistory(entry.threadId)).find(turn => turn.id === entry.ownerTurnId);
    return turn?.items?.some(item => provesFollowUpInput(entry, item)) === true;
  }
  private async findFollowUpAnswer(entry: OwnedFollowUpReceiptEntry): Promise<string | null> {
    const matches = (await this.followUpHistory(entry.threadId)).filter(turn => turn.id !== entry.ownerTurnId && turn.items?.some(item => item.type === "userMessage" && item.clientId === `anet:${entry.taskId}`));
    return matches.length === 1 && typeof matches[0].id === "string" ? matches[0].id : null;
  }
  private adoptFollowUpAnswer(entry: OwnedFollowUpReceiptEntry): void {
    const existing = this.pendingByClientUserMessageId.get(`anet:${entry.taskId}`);
    if (existing) {
      if (existing.followUpAnswer && !existing.identityConfirmed && !this.activeTurnId) { this.bindPendingToTurn(existing, entry.turnId, true); this.announcePendingStart(existing); }
      return;
    }
    if (this.turnClaimed || (this.activeTurnId && this.activeTurnId !== entry.turnId) || (this.externalActiveTurnId && this.externalActiveTurnId !== entry.turnId)) return;
    const pending: PendingTurn = { taskId: entry.taskId, clientUserMessageId: `anet:${entry.taskId}`, submittedAt: Date.now(), turnId: entry.turnId, identityConfirmed: true, startAnnounced: true, followUpAnswer: true, agentTextChunks: [] };
    this.pendingByClientUserMessageId.set(pending.clientUserMessageId, pending);
    this.pendingTurns.set(entry.turnId, pending);
    this.activeTurnId = entry.turnId; this.turnClaimed = true;
    this.externalActiveTurnId = null; this.externalActiveTurnSteerable = false;
    this.setStatus("working");
  }

  /** The thread this bridge is bound to (final id after bootstrap adoption). */
  getThreadId(): string {
    return this.threadId;
  }

  /**
   * Read one exact, previously accepted turn after an agent-node restart.
   * This is deliberately read-only: recovery may create a reply, but it must
   * never start/re-run the model turn. Page until the id is found so a busy
   * thread cannot push an unfinished receipt outside the newest-ten window.
   */
  async inspectPersistedTurn(threadId: string, turnId: string, expectedClientUserMessageId?: string): Promise<PersistedTurnResult> {
    type StoredTurn = {
      id?: string;
      status?: string;
      error?: { message?: string } | null;
      completedAt?: number | null;
      items?: Array<{ type?: string; text?: string; phase?: string; clientId?: string }>;
    };
    let turns: StoredTurn[] = [];
    if (!this.historyPagingUnsupported.has("thread/turns/list")) {
      try {
        let cursor: string | undefined;
        for (let pageNo = 0; pageNo < 100; pageNo++) {
          const page = await this.client.request<{ data?: StoredTurn[]; nextCursor?: string | null }>(
            "thread/turns/list",
            {
              threadId,
              limit: 100,
              sortDirection: "desc",
              itemsView: "full",
              ...(cursor ? { cursor } : {}),
            },
          );
          turns.push(...(page?.data ?? []));
          const found = turns.find((candidate) => candidate.id === turnId);
          if (found) return classifyPersistedTurn(found, expectedClientUserMessageId);
          if (!page?.nextCursor) return { state: "missing" };
          cursor = page.nextCursor;
        }
        // A bounded scan is uncertainty, not proof of absence. Throw so the
        // receipt stays watching and a later pass can retry.
        throw new Error("turn history pagination exceeded 100 pages");
      } catch (error) {
        if (!isUnsupportedHistoryPaging(error, "thread/turns/list")) throw error;
        this.historyPagingUnsupported.add("thread/turns/list");
        this.emit("history_paging_unsupported", { method: "thread/turns/list" });
      }
    }
    const result = await this.client.request<{ thread?: { turns?: StoredTurn[] } }>(
      "thread/read", { threadId, includeTurns: true },
    );
    turns = result?.thread?.turns ?? [];
    const found = turns.find((candidate) => candidate.id === turnId);
    return found ? classifyPersistedTurn(found, expectedClientUserMessageId) : { state: "missing" };
  }

  /**
   * Perform initialize → initialized → (thread/resume | thread/start).
   *
   * REAL-WIRE CORRECTION (通信龙, verified against codex-cli 0.144.0 live
   * two-client PoC): `initialize` is scoped to the **app-server**, NOT to
   * each connection. When the human TUI (`codex --remote`) has already
   * initialized the shared server, a second client's `initialize` returns
   * `-32600: Already initialized`. RFC §7.2's "每个连接必须单独初始化" is
   * wrong for the shared-server topology — the bridge tolerates an
   * already-initialized server and proceeds straight to thread binding.
   *
   * Thread binding is create-or-resume (mirrors the opencode runtime's
   * session/load-else-new):
   *   - empty threadId → thread/start, adopt the returned id.
   *   - non-empty threadId → thread/resume; if that fails because the
   *     thread has no persisted rollout yet ("no rollout found"), fall
   *     back to thread/start so a stale/never-persisted id can't wedge
   *     the node at boot.
   * Emits "thread_ready" { threadId, created } so the runtime can persist
   * a freshly-created id back to node config.
   */
  async bootstrap(): Promise<void> {
    try {
      await this.client.request("initialize", {
        clientInfo: {
          name: "anet_codex_bridge",
          title: "Agent Network Codex Bridge",
          version: "0.1.0",
        },
      });
      this.client.notify("initialized", {});
    } catch (e) {
      if (!isAlreadyInitialized(e)) throw e;
      // Shared server already initialized by the human TUI — expected in the
      // second-client bridge role. Do NOT re-send `initialized`.
    }

    let created = false;
    let resumeMs: number | undefined;
    if (this.threadId) {
      try {
        resumeMs = await this.resumeWithDeadline(this.threadId);
      } catch (e) {
        if (this.ownedPolicy && /already has an active writer/i.test((e as Error)?.message ?? "")) {
          const code = (e as { code?: number }).code;
          throw Object.assign(new Error(`Codex thread ${this.threadId.slice(0, 12)} already has an active writer. ` +
            "Close the previous app-server for this node and retry. The thread ID and lock were preserved.", { cause: e }), { code });
        }
        if (!isNoRollout(e)) throw e;
        // Persisted id never got a rollout (e.g. node created but never ran
        // a turn) — create a fresh thread rather than wedging at boot.
        this.threadId = await this.startNewThread();
        created = true;
      }
    } else if (this.deferThreadUntilTui) {
      this.emit("thread_waiting", { reason: "waiting-for-tui-thread" });
      this.threadId = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("waiting-for-tui-thread timed out")), this.deferredThreadTimeoutMs);
        const done = (value: string) => { clearTimeout(timer); resolve(value); };
        const fail = (error: Error) => { clearTimeout(timer); reject(error); };
        this.deferredResolve = done;
        this.deferredReject = fail;
        if (this.initialDeferredThreadId) void this.bindDeferredThread(this.initialDeferredThreadId);
      });
    } else {
      this.threadId = await this.startNewThread();
      created = true;
    }

    this.emit("thread_ready", { threadId: this.threadId, created, resumeMs });
    this.setStatus("idle");
  }

  /**
   * Startup resume with its own deadline and a bounded retry on timeout.
   * A timeout is NOT treated like "no rollout": the thread exists and is merely
   * slow to load, so falling back to a new thread would silently drop its
   * history. The app-server keeps loading after our request times out, so the
   * retry usually lands on an already-loaded thread. Other errors propagate
   * unchanged. Returns the elapsed ms of the successful attempt.
   */
  private async resumeWithDeadline(threadId: string): Promise<number> {
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      const attemptStartedAt = Date.now();
      try {
        await this.resumeThread(threadId, this.resumeTimeoutMs);
        return Date.now() - attemptStartedAt;
      } catch (e) {
        if (!isRequestTimeout(e)) throw e;
        const elapsedMs = Date.now() - startedAt;
        this.emit("resume_timeout", {
          threadId, attempt, attempts: this.resumeAttempts, timeoutMs: this.resumeTimeoutMs, elapsedMs,
        });
        if (attempt >= this.resumeAttempts) {
          throw new CodexResumeTimeoutError(threadId, this.resumeAttempts, this.resumeTimeoutMs, elapsedMs);
        }
      }
    }
  }

  /**
   * `thread/resume` without history. By default codex hydrates every turn and
   * item of the thread into one response frame; on a long-lived thread the
   * connection died (1006) before the resume completed, and every later task
   * failed. Nothing here reads the resume response; readRecentTurns covers
   * the history the bridge needs.
   *
   * codex ≤0.150 gates `excludeTurns` behind the experimentalApi capability
   * (which this bridge does not negotiate) and rejects the request outright;
   * only that rejection falls back to the legacy form — a timeout never does.
   */
  private async resumeThread(threadId: string, timeoutMs?: number): Promise<void> {
    const params = { threadId, ...this.ownedPolicy?.thread };
    this.unattendedConfirmed = false;
    if (!this.historyPagingUnsupported.has("thread/resume")) {
      try {
        const resumed = await this.client.request("thread/resume", { ...params, excludeTurns: true }, timeoutMs);
        await this.checkResumedPolicy(resumed);
        return;
      } catch (e) {
        if (!isUnsupportedHistoryPaging(e, "excludeTurns")) throw e;
        this.historyPagingUnsupported.add("thread/resume");
        this.emit("history_paging_unsupported", { method: "thread/resume" });
      }
    }
    const resumed = await this.client.request("thread/resume", params, timeoutMs);
    await this.checkResumedPolicy(resumed);
  }

  private async checkResumedPolicy(resumed: unknown): Promise<void> {
    this.unattendedConfirmed = confirmedUnattendedPolicy(resumed);
    const policy = this.ownedPolicy;
    if (!policy || policy.sandboxMode || (resumed as { sandbox?: { type?: string } })?.sandbox?.type !== "dangerFullAccess") return;
    // The setting may have been removed instead of switched to false. Codex
    // 0.177 can restore a previous full sandbox even after the TOML changed.
    // Distinguish an intentional local setting from that stale grant before
    // the first turn. Never log config/read results (they may include secrets).
    const settings = await this.client.request<{ config?: { sandbox_mode?: string; approval_policy?: string } }>(
      "config/read", { includeLayers: false, cwd: this.workerCwd ?? process.cwd() }, 2_000,
    ).catch(() => undefined);
    const config = settings?.config;
    if (config?.sandbox_mode === "danger-full-access") return;
    this.ownedPolicy = resolveOwnedCodexPolicy({
      approvalPolicy: policy.approvalPolicy ?? (config?.approval_policy === "untrusted" ? "untrusted" : "on-request"),
      sandboxMode: config?.sandbox_mode === "workspace-write" ? "workspace-write" : "read-only",
    });
  }

  /**
   * The newest turns of the bound thread (items included), oldest first.
   * `thread/read {includeTurns:true}` has the same full-history problem as a
   * plain resume, so read one bounded page of `thread/turns/list` instead.
   * Every caller looks for the active or just-finished turn, which is always
   * among the newest. Builds without the paged API get the legacy full read.
   */
  private async readRecentTurns<T>(): Promise<T[]> {
    if (!this.historyPagingUnsupported.has("thread/turns/list")) {
      try {
        const page = await this.client.request<{ data?: T[] }>("thread/turns/list", {
          threadId: this.threadId,
          limit: RECENT_TURNS_PAGE_SIZE,
          sortDirection: "desc",
          itemsView: "full",
        });
        return [...(page?.data ?? [])].reverse();
      } catch (e) {
        if (!isUnsupportedHistoryPaging(e, "thread/turns/list")) throw e;
        this.historyPagingUnsupported.add("thread/turns/list");
        this.emit("history_paging_unsupported", { method: "thread/turns/list" });
      }
    }
    const result = await this.client.request<{ thread?: { turns?: T[] } }>(
      "thread/read", { threadId: this.threadId, includeTurns: true },
    );
    return result?.thread?.turns ?? [];
  }

  private async startNewThread(): Promise<string> {
    const started = await this.client.request<{
      threadId?: string;
      thread?: { id?: string; cwd?: string };
    }>("thread/start", this.workerCwd
      ? { ...this.ownedPolicy?.thread, cwd: this.workerCwd, ephemeral: true }
      : this.ownedPolicy?.thread ?? {});
    if (this.workerCwd && started?.thread?.cwd && started.thread.cwd !== this.workerCwd) {
      throw new Error("Codex did not enter the assigned worktree");
    }
    this.unattendedConfirmed = confirmedUnattendedPolicy(started);
    const id = started?.threadId ?? started?.thread?.id;
    if (!id) {
      throw new Error(
        "thread/start returned no threadId: " + JSON.stringify(started).slice(0, 200),
      );
    }
    return id;
  }

  /**
   * Start a turn for an Agent Network task. Returns the turnId the server
   * assigned. The final agent reply is delivered later via `task_reply`.
   */
  async startTaskTurn(input: {
    taskId: string;
    text: string;
    imagePaths?: readonly string[];
    from?: string;
    followUpAnswer?: boolean;
  }): Promise<string> {
    if (!this.threadId) throw new CodexBridgeNotReadyError();
    // Bridge discipline: one active turn at a time. The claim is taken
    // SYNCHRONOUSLY (before any await) so concurrent callers race cleanly:
    // exactly one proceeds, the rest throw. Queueing callers should use
    // `submitTask()` instead of this low-level primitive.
    if (this.turnClaimed || this.activeTurnId) {
      throw new Error(
        `${this.label}: refusing to start turn for task=${input.taskId} while turn=${this.activeTurnId ?? "(starting)"} active`,
      );
    }
    if (input.followUpAnswer) {
      if (!this.ownedFollowUps) throw new Error("follow-up answer controller unavailable");
      this.turnClaimed = true;
      try { await this.ownedFollowUps.beforeAnswer(input.taskId); this.ownedFollowUps.beginAnswer(input.taskId); }
      catch (error) { this.turnClaimed = false; throw error; }
    }
    this.turnClaimed = true;
    const clientUserMessageId = `anet:${input.taskId}`;
    const fromLabel = displaySender(input.from);
    const promptPrefix = fromLabel ? `[Agent Network/from=${fromLabel}/task=${input.taskId}] ` : `[Agent Network/task=${input.taskId}] `;
    const pending: PendingTurn = {
      taskId: input.taskId,
      clientUserMessageId,
      submittedAt: Date.now(),
      agentTextChunks: [],
      followUpAnswer: input.followUpAnswer === true,
    };
    // Install the stable identity before the RPC. Notifications can race the
    // turn/start response, and Codex may replace the response turn id when an
    // automatic goal successor starts at the same idle boundary.
    this.pendingByClientUserMessageId.set(clientUserMessageId, pending);
    // Optimistically claim active so a concurrent call races cleanly.
    this.setStatus("working");

    let resp: unknown;
    try {
      const overrides = this.turnOverrides?.();
      const turnParams: Record<string, unknown> = {
        ...this.ownedPolicy?.turn,
        threadId: this.threadId,
        clientUserMessageId,
        input: [
          { type: "text", text: promptPrefix + input.text },
          ...(input.imagePaths ?? []).map(path => ({ type: "localImage", path })),
        ],
      };
      if (overrides?.model) turnParams.model = overrides.model;
      if (overrides?.effort) turnParams.effort = overrides.effort;
      const request = this.client.request("turn/start", turnParams);
      // request() has synchronously accepted the exact body for transport.
      // This is weaker than task_started (model activity) but stronger than
      // FIFO admission, which never reaches this branch.
      this.emit("task_runtime_submitted", { taskId: input.taskId, steered: false });
      resp = await request;
    } catch (e) {
      // If the server accepted the turn but the RPC response was lost, the
      // echoed user-message client id is stronger evidence than the failed
      // response transport. Preserve the accepted task instead of duplicating
      // it on retry.
      if (pending.identityConfirmed && pending.turnId) {
        this.announcePendingStart(pending);
        return pending.turnId;
      }
      if (input.followUpAnswer) throw e; // keep unknown submission identity/claim; history reconciliation only
      this.pendingByClientUserMessageId.delete(clientUserMessageId);
      this.turnClaimed = false;
      this.setStatus("idle");
      throw e;
    }
    const responseTurnId = extractTurnId(resp);
    pending.responseTurnId = responseTurnId ?? undefined;
    if (!responseTurnId && !pending.turnId) {
      this.pendingByClientUserMessageId.delete(clientUserMessageId);
      this.turnClaimed = false;
      this.setStatus("idle");
      throw new Error(
        `${this.label}: turn/start response did not include a turnId (task=${input.taskId})`,
      );
    }
    if (!pending.turnId && responseTurnId) {
      this.bindPendingToTurn(pending, responseTurnId, false);
    } else if (responseTurnId && pending.turnId !== responseTurnId) {
      this.emit("task_turn_rebound", {
        taskId: pending.taskId,
        fromTurnId: responseTurnId,
        toTurnId: pending.turnId,
        clientUserMessageId,
      });
    }
    this.announcePendingStart(pending);
    return pending.turnId!;
  }

  private bindPendingToTurn(
    pending: PendingTurn,
    turnId: string,
    identityConfirmed: boolean,
  ): void {
    const previousTurnId = pending.turnId;
    if (previousTurnId && previousTurnId !== turnId && this.pendingTurns.get(previousTurnId) === pending) {
      this.pendingTurns.delete(previousTurnId);
    }
    pending.turnId = turnId;
    if (this.sideEffectTurnIds.has(turnId)) pending.sideEffectObserved = true;
    if (identityConfirmed) pending.identityConfirmed = true;
    if (identityConfirmed && pending.followUpAnswer && !pending.responseTimedOut) this.ownedFollowUps?.bindAnswer(pending.taskId, turnId);
    this.pendingTurns.set(turnId, pending);
    if (pending.identityConfirmed && pending.sideEffectObserved) {
      this.emit("task_side_effect", { taskId: pending.taskId, turnId });
    }
    this.activeTurnId = turnId;
    if (this.externalActiveTurnId === turnId) {
      this.externalActiveTurnId = null;
      this.externalActiveTurnSteerable = false;
    }
    if (previousTurnId && previousTurnId !== turnId) {
      if (this.lastInFlightActivityTurnId === previousTurnId) {
        this.lastInFlightActivityTurnId = turnId;
      }
      this.emit("task_turn_rebound", {
        taskId: pending.taskId,
        fromTurnId: previousTurnId,
        toTurnId: turnId,
        clientUserMessageId: pending.clientUserMessageId,
      });
    }
  }

  private announcePendingStart(pending: PendingTurn): void {
    if (pending.startAnnounced || !pending.turnId) return;
    pending.startAnnounced = true;
    this.emit("task_started", {
      taskId: pending.taskId,
      turnId: pending.turnId,
      steered: false,
    });
    const deferred = pending.deferredTerminal;
    if (deferred && deferred.turnId === pending.turnId) {
      pending.deferredTerminal = undefined;
      this.finishOwnedTurn(pending.turnId, deferred);
    }
  }

  /**
   * Queueing entry point (Phase 0 gate: "两个 Agent 同时派 task，只创建一个
   * active turn，另一个稳定排队"). If the thread is free the task starts
   * immediately; otherwise it joins stable human-first waiting lanes drained
   * on turn completion/error. Already claimed work retains its ownership.
   *
   * Human-priority note (§6.1): the bridge only ever starts a turn when the
   * shared thread is idle from ITS point of view; if the human TUI wins the
   * idle race, `turn/start` fails with an active-turn error and the task is
   * requeued at the front of its CLASS (original same-class order preserved) — the app-server is the
   * authority (§6.3).
   */
  async submitTask(input: QueuedCodexTask): Promise<
    { started: true; turnId: string; steered?: boolean } | { started: false; queuedAt: number }
  > {
    if (!this.threadId) { throw new CodexBridgeNotReadyError(); }
    const owner = this.activeTurnId ? this.pendingTurns.get(this.activeTurnId) : undefined;
    // Text-only steering cannot carry a native image payload. Keep it with its own turn.
    if (!input.imagePaths?.length && input.interactiveDashboardTask === true && this.ownedFollowUps && !this.draining &&
        !owner?.responseTimedOut && !owner?.idleProbe) {
      if (owner?.identityConfirmed && !owner.followUpAnswer && owner.turnId && await this.ownedFollowUps.admit(input, { taskId: owner.taskId, turnId: owner.turnId }))
        return { started: true, turnId: owner.turnId, steered: true };
    }
    if (this.followUpSettlement) {
      this.admitWaitingTask(input);
      this.emit("task_queued", { taskId: input.taskId, depth: this.taskQueue.length });
      return { started: false, queuedAt: this.taskQueue.length };
    }
    if (this.turnClaimed || this.activeTurnId || this.draining) {
      // Keep the new body cancellable while checking for a missed terminal.
      // Only an exact terminal releases the claim and drains the waiting lane.
      this.admitWaitingTask(input);
      const queuedAt = this.taskQueue.length;
      this.emit("task_queued", { taskId: input.taskId, depth: queuedAt });
      if (owner?.responseTimedOut && owner.turnId) {
        void this.probeIdleTurn(owner.turnId).then(() => this.rejectBlockedSubmissions(owner));
      }
      return { started: false, queuedAt };
    }
    if (this.externalActiveTurnId) {
      if (!input.imagePaths?.length && input.steerIfExternalTurn && this.externalActiveTurnSteerable) {
        return this.steerExternalTurn(input, this.externalActiveTurnId);
      }
      this.admitWaitingTask(input);
      this.emit("task_queued", { taskId: input.taskId, depth: this.taskQueue.length });
      return { started: false, queuedAt: this.taskQueue.length };
    }
    if (this.taskQueue.length > 0) {
      this.admitWaitingTask(input);
      this.emit("task_queued", { taskId: input.taskId, depth: this.taskQueue.length });
      return { started: false, queuedAt: this.taskQueue.length };
    }
    const turnId = await this.startTaskTurn(input);
    return { started: true, turnId };
  }

  private async steerExternalTurn(
    input: QueuedCodexTask,
    expectedTurnId: string,
  ): Promise<{ started: true; turnId: string; steered: true } | { started: false; queuedAt: number }> {
    const state = this.steeredTurns.get(expectedTurnId) ?? {
      tasks: new Map<string, PendingTurn>(),
      acceptedTaskIds: new Set<string>(),
      agentTextChunks: [],
    };
    state.tasks.set(input.taskId, {
      taskId: input.taskId,
      clientUserMessageId: `anet:${input.taskId}`,
      submittedAt: Date.now(),
      turnId: expectedTurnId,
      agentTextChunks: [],
    });
    this.steeredTurns.set(expectedTurnId, state);

    const fromLabel = displaySender(input.from);
    const promptPrefix = fromLabel
      ? `[Agent Network/from=${fromLabel}/task=${input.taskId}] `
      : `[Agent Network/task=${input.taskId}] `;
    try {
      const request = this.client.request("turn/steer", {
        threadId: this.threadId,
        input: [{ type: "text", text: promptPrefix + input.text }],
        expectedTurnId,
      });
      this.emit("task_runtime_submitted", {
        taskId: input.taskId,
        turnId: expectedTurnId,
        steered: true,
      });
      const response = await request;
      const acceptedTurnId = extractTurnId(response);
      if (acceptedTurnId !== expectedTurnId) {
        throw new Error(
          `${this.label}: turn/steer returned mismatched turnId=${acceptedTurnId ?? "(missing)"}; expected=${expectedTurnId}`,
        );
      }
      state.acceptedTaskIds.add(input.taskId);
      if (state.sideEffectObserved) {
        this.emit("task_side_effect", { taskId: input.taskId, turnId: expectedTurnId });
      }
      this.emit("task_started", {
        taskId: input.taskId,
        turnId: expectedTurnId,
        steered: true,
      });
      // If turn/completed raced the RPC response, attribution waits for this
      // acceptance proof and is emitted now rather than fail-open earlier.
      if (state.terminal) {
        const task = state.tasks.get(input.taskId);
        if (task) this.emitSteeredTask(state, task, state.terminal);
        state.tasks.delete(input.taskId);
        state.acceptedTaskIds.delete(input.taskId);
        if (state.tasks.size === 0) this.steeredTurns.delete(expectedTurnId);
      }
      this.emit("task_steered", { taskId: input.taskId, turnId: expectedTurnId });
      return { started: true, turnId: expectedTurnId, steered: true };
    } catch (error) {
      // The human turn may finish between turn/started and turn/steer. Remove
      // the optimistic mapping, preserve the task in FIFO, and immediately
      // try to drain: if the completion notification already raced past us,
      // no later event would otherwise wake the queue.
      state.tasks.delete(input.taskId);
      state.acceptedTaskIds.delete(input.taskId);
      if (state.tasks.size === 0) this.steeredTurns.delete(expectedTurnId);
      if (this.externalActiveTurnId === expectedTurnId) this.externalActiveTurnId = null;
      this.enqueueWaitingTask({ ...input, submissionAttempted: true });
      const queuedAt = this.taskQueue.length;
      this.emit("steer_deferred", {
        taskId: input.taskId,
        turnId: expectedTurnId,
        error: error instanceof Error ? error.message : String(error),
      });
      void this.drainQueue();
      return { started: false, queuedAt };
    }
  }

  /** Stable human-first waiting lanes; a deferred task retains its place within its lane. */
  private admitWaitingTask(input: QueuedCodexTask) {
    if (this.queueTurns) checkRoom(this.taskQueue, this.checking, input);
    this.enqueueWaitingTask(input);
  }

  private takeWaitingTask(deferred?: Set<string>) {
    if (this.queueTurns) return this.queueTurns.take(this.taskQueue, deferred);
    if (!deferred) return this.taskQueue.shift();
    const i = this.taskQueue.findIndex(t => !deferred.has(t.taskId));
    return i < 0 ? undefined : this.taskQueue.splice(i, 1)[0];
  }

  private enqueueWaitingTask(input: QueuedCodexTask, retry = false): void {
    const human = input.interactiveDashboardTask === true;
    const firstOrdinary = this.taskQueue.findIndex(task => task.interactiveDashboardTask !== true);
    const index = human && retry ? 0 : human || retry ? firstOrdinary : -1;
    this.taskQueue.splice(index < 0 ? this.taskQueue.length : index, 0,
      retry ? { ...input, submissionAttempted: true } : input);
  }

  /** Drain waiting work after a turn finishes. Already claimed work is never preempted. */
  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    if (this.followUpSettlement) return;
    if (this.turnClaimed || this.activeTurnId || this.externalActiveTurnId) return;
    let next = this.takeWaitingTask();
    if (!next) return;
    this.draining = true;
    // #1930 — a queued row may have been acked on the Hub (by the model's own
    // MCP call) while it sat here. Ask before spending a turn on it. Every
    // exception from the legacy check still counts as "start". A guarded
    // row explicitly defers on an unknown outcome, retaining its budget.
    const deferred = new Set<string>();
    while (next && this.shouldStartQueued && !next.followUpAnswer) {
      let start: boolean | "defer" = true;
      try {
        this.checking = next;
        start = await this.shouldStartQueued(next);
      } catch {
        start = true;
      } finally {
        this.checking = undefined;
      }
      if (start === "defer") {
        // This path has not touched the model. Leave the ordinary queue timeout armed.
        deferred.add(next.taskId);
        this.enqueueWaitingTask(next);
        this.emit("drain_deferred", { taskId: next.taskId, error: "queue_claim_pending" });
        if (this.taskQueue.length && !this.queueRetry) {
          this.queueRetry = setTimeout(() => {
            this.queueRetry = undefined;
            void this.drainQueue();
          }, 5000);
          this.queueRetry.unref?.();
        }
        next = this.takeWaitingTask(deferred);
        continue;
      }
      if (start) break;
      this.emit("task_skipped", { taskId: next.taskId, reason: "not-pending-on-hub" });
      next = this.takeWaitingTask(deferred);
    }
    if (!next) {
      this.draining = false;
      return;
    }
    try {
      await this.startTaskTurn(next);
      this.queueTurns?.started(this.taskQueue, next);
    } catch (e) {
      if (next.followUpAnswer) {
        if ((e as { code?: string })?.code !== "codex_task_skipped" && !this.ownedFollowUps?.answerSubmitted(next.taskId)) this.enqueueWaitingTask(next, true);
        this.emit("owned_followup_uncertain", { taskId: next.taskId, error: e instanceof Error ? e.message : String(e) });
        return;
      }
      // Lost the idle race to the human TUI (or transport error). Requeue at
      // the front of its class to preserve order; retry on the next idle transition.
      this.enqueueWaitingTask(next, true);
      this.emit("drain_deferred", {
        taskId: next.taskId,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      this.draining = false;
    }
  }

  /** Read-only accessors (for testing / observability). */
  currentStatus(): BridgeStatus {
    return this.status;
  }
  /** Submission clock for an owned turn only. An external turn has no known start. */
  activeTurnSubmittedAt(): number | null {
    return this.activeTurnId ? this.pendingTurns.get(this.activeTurnId)?.submittedAt ?? null : null;
  }

  activeTurn(): string | null {
    return this.activeTurnId;
  }
  externalActiveTurn(): string | null {
    return this.externalActiveTurnId;
  }

  /**
   * Epoch ms of the latest real model-stream or tool-progress activity on the
   * currently active healthy in-flight turn (owned or external), or `null` when
   * idle, timed out without post-timeout activity, or no real activity yet.
   */
  activeTurnLastActivityAt(): number | null {
    const activeId = this.activeTurnId ?? this.externalActiveTurnId;
    if (!activeId) return null;
    if (this.activeTurnId) {
      const owner = this.pendingTurns.get(this.activeTurnId);
      if (owner?.responseTimedOut) {
        return owner.resumedActivityAt && this.lastInFlightActivityTurnId === activeId
          ? owner.resumedActivityAt
          : null;
      }
    }
    return this.lastInFlightActivityTurnId === activeId && this.lastInFlightActivityAt > 0
      ? this.lastInFlightActivityAt
      : null;
  }

  private noteInFlightActivity(turnId: string, kind?: CodexAppServerTaskActivity["kind"]): void {
    if (!turnId) return;
    if (turnId === this.activeTurnId || turnId === this.externalActiveTurnId) {
      const now = Date.now();
      this.lastInFlightActivityTurnId = turnId;
      this.lastInFlightActivityAt = now;
      if (turnId === this.activeTurnId && kind) {
        const owner = this.pendingTurns.get(turnId);
        if (owner?.responseTimedOut) {
          owner.resumedActivityAt = now;
          owner.lastActivityKind = kind;
          if (this.waitingApprovals.size === 0) this.setStatus("working");
          this.emit("timed_out_turn_resumed", {
            taskId: owner.taskId,
            turnId,
            threadId: this.threadId || null,
            kind,
            resumedAt: now,
          });
        }
      }
    }
  }

  /**
   * Recover an already-running shared-server turn after bridge reconnect.
   * A live turn/started notification is sufficient in the normal topology,
   * but a restarted bridge missed that frame. Persisted first-user input is
   * the provenance gate: `[Agent Network/…]` means an orphaned network turn
   * and is never steerable; missing/unknown input also fails closed.
   */
  async recoverSharedActiveTurn(): Promise<{ turnId: string | null; steerable: boolean }> {
    const result = await this.client.request<{
      thread?: { status?: string | { type?: string } };
    }>("thread/read", { threadId: this.threadId, includeTurns: false });
    this.lastFullHistoryReconciliationAt = Date.now();
    if (extractThreadStatus(result?.thread?.status) !== "active") {
      return { turnId: null, steerable: false };
    }
    const turns = await this.readRecentTurns<{
      id?: string;
      status?: string;
      items?: Array<{
        type?: string;
        content?: Array<{ type?: string; text?: string }>;
      }>;
    }>();
    const active = [...turns]
      .reverse()
      .find((turn) => turn.status === "inProgress" && typeof turn.id === "string");
    if (!active?.id) return { turnId: null, steerable: false };
    const firstUserText = active.items
      ?.find((item) => item.type === "userMessage")
      ?.content
      ?.find((content) => content.type === "text" && typeof content.text === "string")
      ?.text;
    const steerable = typeof firstUserText === "string" && !/^\s*\[Agent Network(?:\/|\])/u.test(firstUserText);
    this.externalActiveTurnId = active.id;
    this.externalActiveTurnSteerable = steerable;
    if (this.waitingApprovals.size === 0) this.setStatus("working");
    this.emit("external_turn_recovered", { turnId: active.id, steerable });
    return { turnId: active.id, steerable };
  }
  pendingTurnCount(): number {
    return this.pendingTurns.size;
  }
  isWaitingHuman(): boolean {
    return this.waitingApprovals.size > 0;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Internals
  // ──────────────────────────────────────────────────────────────────────

  private attachClientListeners(): void {
    // Notifications we care about (§7.5). We use `.on(method)` rather than
    // parsing a single "notification" stream because the client dispatches
    // notifications on their method name.
    this.client.on("thread/status/changed", (params) => this.onStatusChanged(params));
    this.client.on("thread/tokenUsage/updated", (params) => this.onTokenUsageUpdated(params));
    this.client.on("account/rateLimits/updated", (params) => this.emit("rate_limits_updated", params));
    this.client.on("thread/started", (params) => void this.onDeferredThreadStarted(params));
    this.client.on("turn/started", (params) => this.onTurnStarted(params));
    this.client.on("item/started", (params) => this.onItemStarted(params));
    this.client.on("item/agentMessage/delta", (params) => this.onAgentDelta(params));
    // Long reasoning and tool calls can make progress without a new item
    // boundary. Count only actual output, never persist or forward its body.
    for (const method of [
      "item/reasoning/summaryTextDelta", "item/reasoning/textDelta", "item/reasoning/delta",
      "item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/plan/delta",
      "item/mcpToolCall/progress",
    ]) {
      const itemType = method.split("/")[1];
      this.client.on(method, (p: { threadId?: string; turnId?: string; delta?: unknown; message?: unknown }) => {
        const output = method === "item/mcpToolCall/progress" ? p?.message : p?.delta;
        if (p?.threadId !== this.threadId || typeof p.turnId !== "string" ||
            typeof output !== "string" || !output.length) return;
        // A missed item/started must not make a command safe to replay.
        if (!this.sideEffectTurnIds.has(p.turnId)) this.noteOwnedSideEffect(p.turnId, itemType);
        this.noteInFlightActivity(p.turnId, "progress");
        this.emitTaskActivity(p.turnId, "progress");
      });
    }
    this.client.on("item/completed", (params) => this.onItemCompleted(params));
    this.client.on("turn/completed", (params) => this.onTurnCompleted(params));
    this.client.on("error", (err) => this.emit("client_error", err));
    this.client.on("serverRequest/resolved", (params) => this.onApprovalResolved(params));

    // Shared TUI requests remain human-owned. Only headless approvals are handled.
    this.client.on("reverse_request", (rr: JsonRpcReverseRequest) =>
      this.onReverseRequest(rr),
    );

    this.client.on("close", () => {
      // Transport gone: release the claim so a future reconnect (Phase 1)
      // can restart cleanly. Queue is intentionally preserved — those tasks
      // were never accepted by the server.
      this.turnClaimed = false;
      this.lastInFlightActivityAt = 0;
      this.lastInFlightActivityTurnId = null;
      this.clearTimedOutReconcileTimer();
      this.setStatus("offline");
    });
  }

  private async onDeferredThreadStarted(params: unknown): Promise<void> {
    if (!this.deferThreadUntilTui || this.threadId || !this.deferredResolve) return;
    const thread = (params as any)?.thread;
    const id = typeof thread?.id === "string" ? thread.id : "";
    if (!id || thread?.threadSource !== "user") return;
    this.deferredThreadIds.add(id);
    if (this.deferredThreadIds.size !== 1) {
      this.deferredReject?.(new Error("ambiguous TUI thread identity while waiting-for-tui-thread"));
      this.deferredResolve = null;
      return;
    }
    await this.bindDeferredThread(id);
  }

  private async bindDeferredThread(id: string): Promise<void> {
    this.deferredThreadIds.add(id);
    if (this.deferredThreadIds.size !== 1) {
      this.deferredReject?.(new Error("ambiguous TUI thread identity while waiting-for-tui-thread"));
      this.deferredResolve = null;
      return;
    }
    if (this.deferredBindingId === id) return;
    this.deferredBindingId = id;
    try { await this.onDeferredCandidate?.(id); }
    catch (error) {
      this.deferredResolve = null;
      this.deferredReject?.(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const deadline = Date.now() + this.deferredThreadTimeoutMs;
    for (let attempt = 0; attempt < this.deferredResumeAttempts && Date.now() < deadline; attempt++) {
      try {
        await this.resumeThread(id);
        // A successful RPC is not proof that a fresh TUI thread survived to
        // disk. Codex can acknowledge it before the first turn creates the
        // rollout (for example while an update prompt blocks the TUI). Keep
        // only codexPendingThread until the exact rollout exists; otherwise a
        // later start would persist and try to resume a thread that never did.
        if (this.isDeferredThreadMaterialized && !await this.isDeferredThreadMaterialized(id)) {
          const remaining = deadline - Date.now();
          if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(this.deferredResumeGapMs, remaining)));
          continue;
        }
        const resolve = this.deferredResolve;
        this.deferredResolve = null;
        resolve?.(id);
        return;
      } catch (error) {
        if (!isNoRollout(error)) {
          this.deferredResolve = null;
          this.deferredReject?.(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        const remaining = deadline - Date.now();
        if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(this.deferredResumeGapMs, remaining)));
      }
    }
    this.deferredResolve = null;
    this.deferredReject?.(new Error(
      `TUI thread ${id} did not materialize within ${this.deferredThreadTimeoutMs}ms ` +
      `(configure ANET_CODEX_RESUME_TIMEOUT_MS)`,
    ));
  }

  private onReverseRequest(rr: JsonRpcReverseRequest): void {
    if (this.ownedPolicy) {
      const p = rr.params as { threadId?: string; turnId?: string } | null;
      const active = this.activeTurnId;
      const allow = this.ownedPolicy.allowUnattended && this.unattendedConfirmed
        && p?.threadId === this.threadId && !!active && p.turnId === active && this.pendingTurns.has(active);
      const reply = headlessApprovalReply(rr.method, rr.params, allow);
      if (reply) {
        // Only the decision is observable here. A request can carry sensitive
        // command lines, filesystem paths, or authorization URLs.
        this.client.respondToReverseRequest(rr.id, reply.result);
        this.emit("headless_approval", { method: rr.method, accepted: reply.accepted });
        return;
      }
      if (rr.method.endsWith("/requestApproval")) {
        this.client.errorReverseRequest(rr.id, -32601, "Unsupported approval on a headless node. Use an interactive client.");
        this.emit("headless_approval", { method: "unsupported approval", accepted: false });
        return;
      }
    }
    // Never answer for a human's TUI or assume consent for other RPCs.
    const waiting: WaitingApproval = {
      reverseRequestId: rr.id,
      method: rr.method,
      params: rr.params,
      observedAt: Date.now(),
    };
    this.waitingApprovals.set(rr.id, waiting);
    this.setStatus("waiting_human");
    this.emit("waiting_human", waiting);
  }

  private onApprovalResolved(params: unknown): void {
    // Server broadcasts `serverRequest/resolved` once *any* subscriber
    // responded. We just clean up our tracking and (if no more approvals
    // are outstanding, and a turn is active) return to working.
    const resolvedId = extractReverseRequestId(params);
    if (resolvedId === null) return;
    if (!this.waitingApprovals.delete(resolvedId)) return;
    this.emit("approval_resolved", { reverseRequestId: resolvedId });
    if (this.waitingApprovals.size === 0) {
      if (this.activeTurnId) this.setStatus("working");
      else this.setStatus("idle");
    }
  }

  private onStatusChanged(_params: unknown): void {
    // Phase 0 relies on the bridge's own accounting (activeTurnId +
    // waitingApprovals) rather than trusting server-reported status. But
    // we still forward as an event for observability.
    this.emit("status_notification", _params);
  }

  private onTokenUsageUpdated(params: unknown): void {
    const parsed = parseCodexTokenUsageNotification(params);
    if (!parsed) return;
    if (parsed.threadId && this.threadId && parsed.threadId !== this.threadId) return;
    this.emit("token_usage", parsed);
  }

  private onTurnStarted(params: unknown): void {
    // REAL-WIRE: turn/started params = { threadId, turn: { id, status, … } }.
    const p = params as { threadId?: string };
    if (!p || p.threadId !== this.threadId) {
      this.emit("cross_thread_drop", { event: "turn/started", params });
      return;
    }
    const turnId = extractTurnId(params);
    if (!turnId) return;
    if (!this.pendingTurns.has(turnId)) {
      const ownedTurnWasActive = this.activeTurnId !== null;
      const activePending = this.activeTurnId
        ? this.pendingTurns.get(this.activeTurnId)
        : undefined;
      if (activePending && !activePending.identityConfirmed) {
        activePending.competingTurnObserved = true;
      }
      // A turn we didn't start — e.g. the human TUI. Track its exact id so
      // authenticated Dashboard chat can use turn/steer. We still never map
      // a reply unless at least one task was explicitly and successfully
      // steered into this turn.
      this.externalActiveTurnId = turnId;
      this.externalActiveTurnSteerable = true;
      if (this.waitingApprovals.size === 0) this.setStatus("working");
      this.emit("unowned_turn_drop", { turnId, event: "turn/started" });
      if (ownedTurnWasActive) {
        // A successor can start immediately after our turn completes while
        // its terminal frame is lost. First join any in-flight cheap read,
        // then force one exact-history read. This avoids both a missed force
        // race and a 5-second loop over multi-megabyte thread history.
        void this.reconcileActiveTurn()
          .catch(() => ({ recovered: false, turnId: this.activeTurnId }))
          .then(() => this.reconcileActiveTurn(true))
          .catch((error) => this.emit("reconciliation_error", error));
      }
      return;
    }
  }

  private onItemStarted(params: unknown): void {
    const p = params as { threadId?: string; turnId?: string; item?: { type?: string } };
    if (!p || p.threadId !== this.threadId || typeof p.turnId !== "string") return;
    this.noteOwnedSideEffect(p.turnId, p.item?.type);
    if (p.item?.type !== "userMessage") this.noteInFlightActivity(p.turnId, "item_started");
    this.emitTaskActivity(p.turnId, "item_started");
  }

  private onAgentDelta(params: unknown): void {
    // REAL-WIRE: item/agentMessage/delta = { threadId, turnId, itemId, delta }
    // where `delta` is a plain string (NOT { text }).
    const p = params as { threadId?: string; turnId?: string; delta?: unknown };
    if (!p || p.threadId !== this.threadId) return;
    if (typeof p.turnId !== "string") return;
    if (typeof p.delta === "string" && p.delta.length > 0) {
      this.noteInFlightActivity(p.turnId, "agent_delta");
    }
    const pending = this.pendingTurns.get(p.turnId);
    if (!pending) {
      const steered = this.steeredTurns.get(p.turnId);
      if (steered && typeof p.delta === "string" && p.delta.length > 0) {
        steered.agentTextChunks.push(p.delta);
        this.emitTaskActivity(p.turnId, "agent_delta");
      }
      return; // Human TUI is receiving deltas too.
    }
    if (typeof p.delta === "string" && p.delta.length > 0) {
      pending.agentTextChunks.push(p.delta);
      this.emitTaskActivity(p.turnId, "agent_delta");
    }
  }

  private onItemCompleted(params: unknown): void {
    // REAL-WIRE: item/completed = { item: { type, text, phase, … }, threadId,
    // turnId }. The final agent answer is the agentMessage item with
    // phase === "final_answer". Capture it as the authoritative reply text.
    const p = params as {
      threadId?: string;
      turnId?: string;
      item?: { type?: string; text?: string; phase?: string; clientId?: string };
    };
    if (!p || p.threadId !== this.threadId) return;
    if (typeof p.turnId !== "string") return;
    this.noteOwnedSideEffect(p.turnId, p.item?.type);
    if (p.item?.type !== "userMessage") this.noteInFlightActivity(p.turnId, "item_completed");

    // Codex can accept turn/start with response id A, then let an automatic
    // goal successor win the same idle boundary and persist our user message
    // under turn id B. The echoed clientId is generated from the immutable Hub
    // task id and is therefore the only deterministic cross-surface join key.
    // Rebind before consuming answer/terminal events for B.
    if (p.item?.type === "userMessage" && typeof p.item.clientId === "string") {
      const byClientId = this.pendingByClientUserMessageId.get(p.item.clientId);
      if (byClientId) {
        this.bindPendingToTurn(byClientId, p.turnId, true);
        const deferred = byClientId.deferredTerminal;
        if (deferred) {
          byClientId.deferredTerminal = undefined;
          if (deferred.turnId === p.turnId && byClientId.startAnnounced) {
            this.finishOwnedTurn(p.turnId, deferred);
          }
        }
      }
    }
    const pending = this.pendingTurns.get(p.turnId);
    if (!pending) {
      const steered = this.steeredTurns.get(p.turnId);
      if (
        steered &&
        p.item?.type === "agentMessage" &&
        p.item.phase === "final_answer" &&
        typeof p.item.text === "string"
      ) {
        steered.finalText = p.item.text;
      }
      if (steered) this.emitTaskActivity(p.turnId, "item_completed");
      return;
    }
    if (
      p.item?.type === "agentMessage" &&
      p.item.phase === "final_answer" &&
      typeof p.item.text === "string"
    ) {
      pending.finalText = p.item.text;
    }
    this.emitTaskActivity(p.turnId, "item_completed");
  }

  /**
   * #5332 —— 停止当前回合（codex app-server 协议里有 `turn/interrupt`，二进制里确认存在）。
   * 没有在飞回合 ⇒ 明确回 no_active_turn，不假装成功。
   */
  getActiveTurnId(): string | null {
    return this.activeTurnId;
  }

  /** #6948 — Snapshot of the currently occupied responseTimedOut turn, or null. */
  getTimedOutActiveTurn(): TimedOutActiveTurnSnapshot | null {
    if (!this.activeTurnId) return null;
    const owner = this.pendingTurns.get(this.activeTurnId);
    if (!owner?.responseTimedOut) return null;
    return {
      taskId: owner.taskId,
      turnId: this.activeTurnId,
      threadId: this.threadId || null,
      submittedAt: owner.submittedAt,
      timedOutAt: owner.timedOutAt ?? owner.submittedAt,
      resumedActivityAt: owner.resumedActivityAt ?? null,
      lastActivityKind: owner.lastActivityKind ?? null,
    };
  }

  hasTimedOutActiveTurn(): boolean {
    return this.getTimedOutActiveTurn() !== null;
  }

  /**
   * A voice/stop control must never hit a later task or an external human TUI.
   * #6948: A `responseTimedOut` turn is still owned and running on Codex, so it
   * must remain interruptible (while steering remains blocked by #6877 guards).
   */
  ownsLiveTask(taskId: string, threadId: string, turnId: string): boolean {
    const owner = this.pendingTurns.get(turnId);
    return !!taskId && !!threadId && !!turnId && threadId === this.threadId &&
      this.activeTurnId === turnId && owner?.taskId === taskId;
  }

  private clearTimedOutReconcileTimer(): void {
    if (this.timedOutReconcileTimer) {
      clearInterval(this.timedOutReconcileTimer);
      this.timedOutReconcileTimer = null;
    }
  }

  private armTimedOutReconcileTimer(turnId: string): void {
    this.clearTimedOutReconcileTimer();
    this.timedOutReconcileTimer = setInterval(() => {
      if (this.activeTurnId !== turnId || !this.pendingTurns.get(turnId)?.responseTimedOut) {
        this.clearTimedOutReconcileTimer();
        return;
      }
      void this.reconcileActiveTurn().catch((error) => this.emit("reconciliation_error", error));
    }, 15_000);
    this.timedOutReconcileTimer.unref?.();
  }

  /** Only the owner can close admissions. A shorter-lived follow-up must
   * never quarantine an active owner, a replacement turn or a human TUI. */
  markResponseTimeout(taskId: string, turnId: string): void {
    const pending = this.pendingTurns.get(turnId);
    if (turnId !== this.activeTurnId || pending?.taskId !== taskId) return;
    pending.responseTimedOut = true;
    pending.timedOutAt = Date.now();
    pending.resumedActivityAt = undefined;
    pending.lastActivityKind = undefined;
    this.armTimedOutReconcileTimer(turnId);
    const snap = this.getTimedOutActiveTurn();
    if (snap) this.emit("timed_out_turn_marked", snap);
    this.rejectBlockedSubmissions(pending);
  }

  private rejectBlockedSubmissions(owner: PendingTurn): void {
    if (!this.activeTurnId || this.pendingTurns.get(this.activeTurnId) !== owner) return;
    for (const input of this.taskQueue.filter(row => !row.submissionAttempted && !row.followUpAnswer)) {
      this.emit("task_error", {
        taskId: input.taskId, queued: true,
        error: "上个任务超时，尚未确认结束。这条消息未提交给 Codex。可点击「停止」打断旧任务，或等待其完成后再发送。",
      });
      // A runtime listener normally cancels its own row on task_error.
      if (this.taskQueue.includes(input)) this.cancelQueuedTask(input.taskId);
    }
  }

  /** Bound the final read even on a broken socket. A failed read, a missing
   * turn or an aggregate idle status never authorizes release or replay. */
  async probeIdleTurn(turnId: string): Promise<void> {
    const pending = this.pendingTurns.get(turnId);
    if (!pending || turnId !== this.activeTurnId) return;
    if (pending.idleProbe) return pending.idleProbe;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = async () => {
      // A concurrent cheap status poll may not have requested any history.
      if (this.reconciliationInFlight) await this.reconciliationInFlight;
      if (turnId === this.activeTurnId && this.pendingTurns.get(turnId) === pending) {
        await this.reconcileActiveTurn(true);
      }
    };
    pending.idleProbe = Promise.race([
      probe().catch(error => { this.emit("reconciliation_error", error); }),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 2500); }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
      pending.idleProbe = undefined;
    });
    return pending.idleProbe;
  }

  async interruptActiveTurn(expectedTurnId?: string | null): Promise<{ ok: boolean; interrupted: boolean; turnId?: string | null; reason?: string }> {
    const turnId = this.activeTurnId;
    if (!turnId || (expectedTurnId !== undefined && turnId !== expectedTurnId)) {
      return { ok: false, interrupted: false, reason: "no_active_turn" };
    }
    const wasTimedOut = this.pendingTurns.get(turnId)?.responseTimedOut === true;
    try {
      await this.client.request("turn/interrupt", { threadId: this.threadId, turnId });
      // #6948: For timed-out turns, also reconcile history in case turn/completed was already missed or dropped.
      if (wasTimedOut && this.activeTurnId === turnId) {
        void this.probeIdleTurn(turnId);
      }
      return { ok: true, interrupted: true, turnId };
    } catch (error: any) {
      if (wasTimedOut) {
        await this.probeIdleTurn(turnId);
        if (this.activeTurnId !== turnId) {
          return { ok: true, interrupted: true, turnId, reason: "already_completed_reconciled" };
        }
      }
      return { ok: false, interrupted: false, turnId, reason: String(error?.message ?? error) };
    }
  }

  private noteOwnedSideEffect(turnId: string, itemType: string | undefined): void {
    if (!isCodexSideEffectItem(itemType)) return;
    this.sideEffectTurnIds.add(turnId);
    const pending = this.pendingTurns.get(turnId);
    if (pending) {
      pending.sideEffectObserved = true;
      if (pending.identityConfirmed) {
        this.emit("task_side_effect", { taskId: pending.taskId, turnId });
        for (const taskId of this.ownedFollowUps?.acceptedOn(turnId) ?? []) this.emit("task_side_effect", { taskId, turnId });
      }
      return;
    }
    const steered = this.steeredTurns.get(turnId);
    for (const taskId of this.ownedFollowUps?.acceptedOn(turnId) ?? []) this.emit("task_side_effect", { taskId, turnId });
    if (!steered) return;
    steered.sideEffectObserved = true;
    for (const taskId of steered.acceptedTaskIds) {
      this.emit("task_side_effect", { taskId, turnId });
    }
  }

  private emitTaskActivity(
    turnId: string,
    kind: CodexAppServerTaskActivity["kind"],
  ): void {
    const pending = this.pendingTurns.get(turnId);
    // turn/start's response id is not an identity proof: a concurrent goal
    // successor can persist our exact user message under a different turn.
    // Only the echoed clientUserMessageId makes this mapping authoritative.
    // Otherwise an unrelated response-id turn could keep our idle deadline
    // alive indefinitely (#587 race family).
    if (pending?.identityConfirmed) {
      this.emit("task_activity", { taskId: pending.taskId, turnId, kind } satisfies CodexAppServerTaskActivity);
      for (const taskId of this.ownedFollowUps?.acceptedOn(turnId) ?? []) this.emit("task_activity", { taskId, turnId, kind } satisfies CodexAppServerTaskActivity);
      return;
    }
    const steered = this.steeredTurns.get(turnId);
    for (const taskId of this.ownedFollowUps?.acceptedOn(turnId) ?? []) this.emit("task_activity", { taskId, turnId, kind } satisfies CodexAppServerTaskActivity);
    if (!steered) return;
    for (const taskId of steered.acceptedTaskIds) {
      this.emit("task_activity", { taskId, turnId, kind } satisfies CodexAppServerTaskActivity);
    }
  }

  private onTurnCompleted(params: unknown): void {
    // REAL-WIRE: turn/completed = { threadId, turn: { id, status, error, … } }.
    const p = params as {
      threadId?: string;
      turn?: { id?: string; status?: string; error?: { message?: string } | null };
    };
    if (!p || p.threadId !== this.threadId) {
      this.emit("cross_thread_drop", { event: "turn/completed", params });
      return;
    }
    const turnId = extractTurnId(params);
    if (!turnId) return;
    const turnErrorText = extractCodexTurnErrorText(p.turn?.error);
    const pending = this.pendingTurns.get(turnId);
    if (!pending) {
      // Human-TUI-initiated turn completed. Only tasks that were accepted by
      // turn/steer are mapped; an ordinary human-only turn remains invisible
      // to CommHub. All steered Dashboard tasks receive the same final answer
      // because app-server emits one final answer for the shared active turn.
      const finished = this.finishExternalTurn(turnId, {
        status: p.turn?.status,
        error: turnErrorText,
      });
      this.emit("unowned_turn_drop", { turnId, event: "turn/completed" });
      // Older app-server builds can omit turn/started for a competing human
      // turn. Preserve the historical idle wake-up for that notification.
      if (!finished) {
        if (this.waitingApprovals.size === 0) this.setStatus("idle");
        void this.drainQueue();
      }
      return;
    }
    // Preserve ordering (task_started before task_reply/error) when
    // notifications beat the turn/start response. Also distrust a terminal
    // for the response id after a distinct successor appeared but before the
    // exact client-id echo confirms which turn actually owns the task.
    const terminalNeedsIdentity =
      Boolean(turnErrorText) ||
      p.turn?.status === "failed" ||
      p.turn?.status === "interrupted";
    if (
      !pending.startAnnounced ||
      (!pending.identityConfirmed && (pending.competingTurnObserved || terminalNeedsIdentity))
      || (pending.followUpAnswer && !pending.identityConfirmed)
    ) {
      // This cached terminal cannot wait forever: startOwnedTaskTurn announces
      // the response-id claim before returning, and codexAppServerThink arms
      // its bounded model-response timer from task_started (with the resolved
      // submit result as a compatibility fallback). The cross-layer
      // identity-never-confirms test protects that dependency.
      pending.deferredTerminal = {
        turnId,
        status: p.turn?.status,
        error: turnErrorText,
      };
      return;
    }
    this.finishOwnedTurn(turnId, {
      status: p.turn?.status,
      error: turnErrorText,
    });
  }

  /**
   * Reconcile the bridge's local active-turn claim against app-server's
   * authoritative persisted thread state.
   *
   * WebSocket notifications are best-effort. If one `turn/completed` frame is
   * missed, the old implementation retained `activeTurnId` forever: every
   * later Agent Network task entered the FIFO and timed out even though the
   * exact persisted turn was completed. The aggregate thread can be idle or
   * already active with a successor; only an explicit terminal status for the
   * exact claimed turn releases it.
   */
  async reconcileActiveTurn(forceFullHistory = false): Promise<ActiveTurnReconciliation> {
    if (this.reconciliationInFlight) return this.reconciliationInFlight;
    const ownedAtStart = this.activeTurnId;
    const externalAtStart = this.externalActiveTurnId;
    const activeAtStart = ownedAtStart ?? externalAtStart;
    if (!activeAtStart) return { recovered: false, turnId: null };
    const claimedTurnChanged = () => ownedAtStart !== null
      ? this.activeTurnId !== activeAtStart
      : this.externalActiveTurnId !== activeAtStart;

    this.reconciliationInFlight = (async () => {
      // Most watchdog ticks stay cheap: a status-only read. The recent-turns
      // page (or, on builds without paging, the full history) is read only
      // when the thread is idle, a successor event explicitly forces an exact
      // check, or the slow fallback interval expires (covering loss of both
      // terminal and successor notifications).
      const statusResult = await this.client.request<{
        thread?: { status?: string | { type?: string } };
      }>("thread/read", { threadId: this.threadId, includeTurns: false });

      if (claimedTurnChanged()) {
        return { recovered: false, turnId: activeAtStart };
      }

      const threadStatus = extractThreadStatus(statusResult?.thread?.status);
      const fullHistoryDue =
        forceFullHistory ||
        !threadStatus ||
        threadStatus === "idle" ||
        Date.now() - this.lastFullHistoryReconciliationAt >=
          this.fullHistoryReconciliationIntervalMs;
      if (!fullHistoryDue) {
        return { recovered: false, turnId: activeAtStart, status: threadStatus };
      }

      const turns = await this.readRecentTurns<{
        id?: string;
        status?: string;
        error?: { message?: string } | null;
        items?: Array<{ type?: string; text?: string; phase?: string; clientId?: string }>;
      }>();
      this.lastFullHistoryReconciliationAt = Date.now();

      // A notification may have completed the turn while thread/read was in
      // flight. Never let an old snapshot release a newer active claim.
      if (claimedTurnChanged()) {
        return { recovered: false, turnId: activeAtStart };
      }

      const activePending = ownedAtStart
        ? this.pendingTurns.get(activeAtStart)
        : undefined;
      let turn = turns.find((candidate) => candidate.id === activeAtStart);
      if (activePending) {
        const clientMatchedTurn = turns.find((candidate) =>
          candidate.items?.some((item) =>
            item.type === "userMessage" &&
            item.clientId === activePending.clientUserMessageId
          )
        );
        if (clientMatchedTurn?.id) {
          this.bindPendingToTurn(activePending, clientMatchedTurn.id, true);
          turn = clientMatchedTurn;
        }
      }
      const resolvedTurnId = activePending?.turnId ?? activeAtStart;
      if (!turn || !isTerminalTurnStatus(turn.status)) {
        return {
          recovered: false,
          turnId: resolvedTurnId,
          status: turn?.status ?? threadStatus,
        };
      }

      const finalText = [...(turn.items ?? [])]
        .reverse()
        .find((item) =>
          item.type === "agentMessage" &&
          item.phase === "final_answer" &&
          typeof item.text === "string"
        )?.text;
      const recovered = ownedAtStart
        ? this.finishOwnedTurn(resolvedTurnId, {
          status: turn.status,
          error: turn.error?.message,
          finalText,
        })
        : this.finishExternalTurn(activeAtStart, {
          status: turn.status,
          error: turn.error?.message,
          finalText,
        });
      if (recovered) {
        this.emit("turn_reconciled", { turnId: resolvedTurnId, status: turn.status });
      }
      return { recovered, turnId: resolvedTurnId, status: turn.status };
    })().finally(() => {
      this.reconciliationInFlight = null;
    });
    return this.reconciliationInFlight;
  }

  private finishOwnedTurn(
    turnId: string,
    terminal: { status?: string; error?: string; finalText?: string },
  ): boolean {
    const pending = this.pendingTurns.get(turnId);
    if (!pending) return false;
    const wasTimedOut = pending.responseTimedOut === true;
    let followUpSettled: Promise<void> | undefined;
    if (!pending.followUpAnswer && this.ownedFollowUps?.onOwner(turnId)) {
      this.followUpSettlement = true;
      followUpSettled = this.ownedFollowUps.ownerFinished(pending.taskId, turnId);
    }
    if (terminal.finalText) pending.finalText = terminal.finalText;
    this.pendingTurns.delete(turnId);
    this.pendingByClientUserMessageId.delete(pending.clientUserMessageId);
    if (this.activeTurnId === turnId) {
      this.activeTurnId = null;
      this.turnClaimed = false;
      this.clearTimedOutReconcileTimer();
      if (this.lastInFlightActivityTurnId === turnId) {
        this.lastInFlightActivityAt = 0;
        this.lastInFlightActivityTurnId = null;
      }
      this.setStatus(this.waitingApprovals.size > 0 ? "waiting_human" : "idle");
    }
    if (wasTimedOut) {
      this.emit("timed_out_turn_finished", {
        taskId: pending.taskId,
        turnId,
        threadId: this.threadId || null,
        status: terminal.status ?? "completed",
        interrupted: terminal.status === "interrupted",
      });
    }
    const turnErr = terminal.error ??
      (terminal.status === "failed"
        ? "Codex turn failed without an error message"
        : terminal.status === "interrupted"
          ? "Codex turn was interrupted without an error message"
          : undefined);
    if (turnErr) {
      this.emit("task_error", {
        taskId: pending.taskId, error: turnErr,
        ...(terminal.status === "interrupted" ? { interrupted: true, partialReplyText: pending.finalText || pending.agentTextChunks.join("") } : {}),
      });
    } else {
      // Prefer the captured final_answer item; fall back to accumulated deltas.
      const text = pending.finalText && pending.finalText.length > 0
        ? pending.finalText
        : pending.agentTextChunks.join("");
      this.emit("task_reply", { taskId: pending.taskId, text });
    }
    // Either way the thread just went idle from our perspective → drain FIFO.
    if (followUpSettled) void followUpSettled.finally(() => { this.followUpSettlement = false; void this.drainQueue(); });
    else void this.drainQueue();
    return true;
  }

  private finishExternalTurn(
    turnId: string,
    terminal: { status?: string; error?: string; finalText?: string },
  ): boolean {
    if (this.externalActiveTurnId !== turnId && !this.steeredTurns.has(turnId)) return false;
    if (this.externalActiveTurnId === turnId) {
      this.externalActiveTurnId = null;
      this.externalActiveTurnSteerable = false;
      if (this.lastInFlightActivityTurnId === turnId) {
        this.lastInFlightActivityAt = 0;
        this.lastInFlightActivityTurnId = null;
      }
    }
    const steered = this.steeredTurns.get(turnId);
    if (steered) {
      if (terminal.finalText) steered.finalText = terminal.finalText;
      steered.terminal = { status: terminal.status, error: terminal.error };
      for (const [taskId, task] of steered.tasks) {
        if (!steered.acceptedTaskIds.has(taskId)) continue;
        this.emitSteeredTask(steered, task, steered.terminal);
        steered.tasks.delete(taskId);
        steered.acceptedTaskIds.delete(taskId);
      }
      if (steered.tasks.size === 0) this.steeredTurns.delete(turnId);
    }
    if (this.waitingApprovals.size === 0) this.setStatus("idle");
    void this.drainQueue();
    return true;
  }

  private emitSteeredTask(
    state: SteeredTurn,
    task: PendingTurn,
    terminal: { status?: string; error?: string },
  ): void {
    const turnErr = terminal.error ??
      (terminal.status === "failed"
        ? "Codex turn failed without an error message"
        : terminal.status === "interrupted"
          ? "Codex turn was interrupted without an error message"
          : undefined);
    const text = state.finalText && state.finalText.length > 0
      ? state.finalText
      : state.agentTextChunks.join("");
    if (turnErr) this.emit("task_error", { taskId: task.taskId, error: turnErr });
    else this.emit("task_reply", { taskId: task.taskId, text });
  }

  /** Read-only queue depth (for tests / observability). */
  /** Waiting rows ahead at the instant of this report, excluding the active turn.
   * A rejected RPC requeued for retry is not proof of never having attempted submission. */
  unsubmittedQueueIndex(taskId: string): number | null {
    const i = this.taskQueue.findIndex(row => row.taskId === taskId);
    const row = this.taskQueue[i];
    if (!row || row.submissionAttempted || row.followUpAnswer) return null;
    return this.queueTurns ? this.queueTurns.ahead(this.taskQueue, row) : i;
  }

  queueDepth(): number {
    return this.taskQueue.length;
  }

  /**
   * Remove one task that has not begun `turn/start`/`turn/steer` yet.
   * Used by the runtime's independent queue-wait deadline so a timed-out
   * Dashboard row cannot silently execute later after its Hub lifecycle has
   * already been closed as failed.
   */
  cancelQueuedTask(taskId: string): boolean {
    const index = this.taskQueue.findIndex((task) => task.taskId === taskId);
    if (index < 0) return false;
    this.taskQueue.splice(index, 1);
    if (!this.taskQueue.length && this.queueRetry) {
      clearTimeout(this.queueRetry);
      this.queueRetry = undefined;
    }
    this.emit("task_queue_cancelled", { taskId, depth: this.taskQueue.length });
    return true;
  }

  private setStatus(next: BridgeStatus): void {
    if (this.status === next) return;
    const previous = this.status;
    this.status = next;
    this.emit("status_changed", { previous, current: next });
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Field extractors — defensive against schema drift.
// ────────────────────────────────────────────────────────────────────────────

// REAL-WIRE (codex-cli 0.144.0): turn/start response and turn/{started,completed}
// events nest the id under `turn.id`; only item-level events use a flat
// `turnId`. Accept both so this survives either surface.
function extractTurnId(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const o = v as { turn?: { id?: unknown }; turnId?: unknown };
  if (o.turn && typeof o.turn === "object" && typeof o.turn.id === "string") return o.turn.id;
  if (typeof o.turnId === "string") return o.turnId;
  return null;
}

function isTerminalTurnStatus(status: unknown): status is "completed" | "failed" | "interrupted" {
  return status === "completed" || status === "failed" || status === "interrupted";
}

function classifyPersistedTurn(turn: {
  status?: string;
  error?: { message?: string } | null;
  completedAt?: number | null;
  items?: Array<{ type?: string; text?: string; phase?: string; clientId?: string }>;
}, expectedClientUserMessageId?: string): PersistedTurnResult {
  if (expectedClientUserMessageId && !turn.items?.some(item => item.type === "userMessage" && item.clientId === expectedClientUserMessageId)) return { state: "identity_unconfirmed" };
  if (!isTerminalTurnStatus(turn.status)) return { state: "running" };
  if (turn.status === "completed") {
    const text = [...(turn.items ?? [])].reverse().find((item) =>
      item.type === "agentMessage" && item.phase === "final_answer" && typeof item.text === "string"
    )?.text ?? "";
    return { state: "completed", text, ...(expectedClientUserMessageId ? { replyIdentityConfirmed: true as const } : {}) };
  }
  const persistedError = extractCodexTurnErrorText(turn.error);
  return {
    state: turn.status,
    ...(expectedClientUserMessageId ? { replyIdentityConfirmed: true as const } : {}),
    ...(persistedError ? { error: persistedError } : {}),
    ...(typeof turn.completedAt === "number" && Number.isFinite(turn.completedAt)
      ? { completedAt: turn.completedAt }
      : {}),
  };
}

function extractThreadStatus(status: unknown): string | undefined {
  if (typeof status === "string") return status;
  if (status && typeof status === "object") {
    const type = (status as { type?: unknown }).type;
    if (typeof type === "string") return type;
  }
  return undefined;
}

/** Recognise the app-server's "already initialized" rejection (shared server). */
function isAlreadyInitialized(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  const msg = (e as { message?: unknown })?.message;
  if (code === -32600) return true;
  return typeof msg === "string" && /already initialized/i.test(msg);
}

/** A JSON-RPC request that hit CodexAppServerClient's per-request deadline. */
function isRequestTimeout(e: unknown): boolean {
  const msg = (e as { message?: unknown })?.message;
  return typeof msg === "string" && /^codex request '[^']+' \(id=\d+\) timed out after \d+ms$/.test(msg);
}

/**
 * The app-server refused a history-paging param/method as unavailable in this
 * build: codex ≤0.150 answers "requires experimentalApi capability"; older or
 * stripped builds may answer unknown field / unknown variant / method not
 * found. Anything else (timeouts, transport loss, thread errors) is not this.
 */
function isUnsupportedHistoryPaging(e: unknown, name: string): boolean {
  const code = (e as { code?: unknown })?.code;
  const msg = (e as { message?: unknown })?.message;
  if (code !== -32600 && code !== -32601 && code !== -32602) return false;
  if (typeof msg !== "string" || !msg.includes(name)) return false;
  return /requires experimentalApi|unknown field|unknown variant|method not found/i.test(msg);
}

/** thread/resume against an id the app-server has no persisted rollout for. */
function isNoRollout(e: unknown): boolean {
  const msg = (e as { message?: unknown })?.message;
  return typeof msg === "string" && /no rollout found|not materialized yet/i.test(msg);
}

/**
 * Human-readable sender label for the codex prompt prefix. The hub defaults
 * `from_session` to "api" for dashboard/REST-originated tasks (server/src/
 * index.ts), which reads as opaque "from=api" in the TUI — map it to a clear
 * "控制台(dashboard)" so a human at the TUI knows it came from the panel.
 * Everything else (agent aliases, "hub") passes through unchanged.
 */
function displaySender(from?: string): string | undefined {
  if (!from) return undefined;
  if (from === "api") return "控制台(dashboard)";
  return from;
}

function extractReverseRequestId(params: unknown): number | string | null {
  if (!params || typeof params !== "object") return null;
  const p = params as { reverseRequestId?: unknown; requestId?: unknown };
  if (typeof p.reverseRequestId === "number" || typeof p.reverseRequestId === "string") return p.reverseRequestId;
  if (typeof p.requestId === "number" || typeof p.requestId === "string") return p.requestId;
  return null;
}
