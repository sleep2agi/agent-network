// #6507 — Experimental Single-Node Multi-Session Studio & Independent Verifier Gate.
//
// Strictly gated behind `flags.experimentalMultiSession` (default OFF -> 100% zero behavior
// change on all existing single-lane paths). Composes seamlessly with #6497 (#4416-#4424):
//   - Verified Owner Priority Lane (`isTrustedInboundLocalOwnerMessage` + real runtime steer);
//   - Read-Only Fast Lane (`progressTarget` / `readProgress` + 90s credential-free isolated
//     read-only snapshot consult with real abort & exit wait);
//   - Write Worker Pool (Slot 1 primary + Slot 2..N generation-scoped isolated `git-worktree.ts`
//     ephemeral sessions) with Scope/Branch Mutex, atomic pre-grant slot reservation, durable
//     handoff + SHA-256 read-back verification before owned-only cleanup (never repo-wide prune);
//   - `< 2048 bytes` Active Slot Ledger (UTF-8 hard-capped whiteboard, per-field secret redaction,
//     guaranteed un-truncated safety redlines);
//   - Optional Read-Only Verifier Gate (`enableVerifierGate: true`): credential-free read-only
//     isolated snapshot, independent session ID, strict structured verdict + test evidence
//     (fail-closed on missing/ambiguous evidence), bounded 1 self-repair round.

import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { createCredentialRedactor } from "../credential-redaction";
import {
  isInteractiveDashboardTask,
  parseInboxDispatchMeta,
  type InboxDispatchMessage,
} from "../inbox-dispatch";
import {
  sanitizeRemoteStageDetail,
  type RemoteTaskStageUpdate,
} from "../task-remote-stage";
import type { TaskRuntimeEvidenceReporter } from "../task-runtime-evidence";
import type { AcpPermissionPolicy } from "./acp-runner/permission-policy";
import { cancelActiveAcpTurn, getActiveAcpTurn } from "./acp-runner/active-turn";
import { daemonHome, type WorkdirEnv } from "./child-workdir";
import type { ReplyAttachment } from "./reply-file-links";
import type { QueueDecision } from "./codex-app-server/queue-claim";
import {
  checkRoom,
  QueueAdmissionError,
  QueueTurns,
  type Refusal,
} from "./codex-app-server/queue-policy";
import { progressTarget, readProgress } from "./codex-app-server/progress-query";
import {
  postQueueReceipt,
  queueExpiredReply,
  watchCodexQueue,
  type QueueReceipt,
} from "./codex-app-server/queue-receipt";
import {
  prepareGitWorktree,
  withRepoWorktreeLock,
  type PreparedGitWorktree,
} from "./git-worktree";
import { isTrustedInboundLocalOwnerMessage } from "./local-attachment-path";
import { secretReasonFor } from "./node-files";
import { LIVE_RESIZE_MAX, type ParallelInputs } from "./parallel-sessions";
import { withWorkerFiles } from "./worker-attachments";
import type { SideThreadService } from "./side-thread/domain";
import { AcpTurnCancelledError, isTurnAbort } from "./user-stopped-turn";

const execFileP = promisify(execFile);

export const MULTI_SESSION_HARD_MAX_LEDGER_BYTES = 2048;
export const MULTI_SESSION_MIN_LEDGER_BYTES = 256;
export const MULTI_SESSION_DEFAULT_MAX_WRITE_WORKERS = 2;
export const MULTI_SESSION_HARD_MAX_WRITE_WORKERS = LIVE_RESIZE_MAX;
export const MULTI_SESSION_READONLY_TIMEOUT_MS = 90_000;
export const MULTI_SESSION_DEFAULT_CONSULT_CANCEL_GRACE_MS = 5_000;
export const MULTI_SESSION_DEFAULT_QUEUE_BUDGET_MS = 30 * 60_000;
export const MAX_VERIFIER_REPAIR_ROUNDS = 1;

/** Strict read-only ACP permission policy enforced for Consult & Verifier sessions. */
export const READ_ONLY_ACP_PERMISSIONS: AcpPermissionPolicy = Object.freeze({
  tools: Object.freeze(["Read", "Grep", "Glob"]),
  autoApprove: false,
});

export type StudioLane =
  | "owner_priority"
  | "readonly_fast"
  | "parallel_write"
  | "waiting_queue";

export type StudioSubphase =
  | "queued"
  | "running"
  | "verifying"
  | "repairing"
  | "completed"
  | "failed"
  | "skipped";

export type StudioWaitReason = "scope_conflict" | "slots_full";

export type WireQueueNotStartedReason = Refusal | "timeout";

export interface MultiSessionStudioConfig {
  enabled: boolean;
  maxWriteWorkers: number;
  enableVerifierGate: boolean;
  maxLedgerBytes: number;
}

export interface TaskScopeLockSet {
  scopes: string[];
  branchLock?: string;
}

export interface ScopeConflictCheck {
  conflict: boolean;
  reason?: "branch_lock" | "scope_lock";
  detail?: string;
}

export interface ActiveSlotSnapshot {
  slot: number;
  lane: StudioLane;
  taskId: string;
  from: string;
  summary: string;
  scopes: string[];
  branch: string;
  workDir: string;
  ephemeralWorktree: boolean;
  subphase: "running" | "verifying" | "repairing";
  startedAt: number;
}

export interface WireQueueReceipt extends Omit<QueueReceipt, "reason"> {
  reason?: WireQueueNotStartedReason;
}

export interface StudioQueueReceipt extends WireQueueReceipt {
  lane: StudioLane;
  worker_slot: number | null;
  subphase: StudioSubphase;
  wait_reason?: StudioWaitReason;
  conflicting_slot?: number;
}

/**
 * Full start-grant binding tuple required by P0-1:
 * `(network_id, node_id, task_id, inbox_id, claim_ticket, process_generation)`.
 */
export interface StartGrantBinding {
  networkId: string;
  nodeId: string;
  taskId: string;
  inboxId: string;
  ticket: string;
  processGeneration: string;
  from: string;
  /** True when the delivery enrolled in guarded Hub queue receipts and MUST acquire a Hub start grant. */
  requiresStartGrant: boolean;
  /** True on a one-shot idempotent reconciliation after a lost `/queue/claim` response. */
  reconcile?: boolean;
}

/**
 * Strip local Studio telemetry extensions down to the exact v1 fields accepted
 * by Hub's `POST /api/tasks/:id/queue` validator (`server/src/task-queue-receipt.ts`),
 * preserving 100% wire compatibility with existing Hubs and clients.
 */
export function toWireQueueReceipt(receipt: QueueReceipt | WireQueueReceipt | StudioQueueReceipt): WireQueueReceipt {
  return {
    version: 1,
    ticket: receipt.ticket,
    phase: receipt.phase,
    elapsed_ms: receipt.elapsed_ms,
    budget_ms: receipt.budget_ms,
    ...(receipt.waiting_ahead !== undefined ? { waiting_ahead: receipt.waiting_ahead } : {}),
    ...(receipt.reason !== undefined ? { reason: receipt.reason } : {}),
  };
}

/**
 * Format pre-start queue refusal/timeout/early-close failure wording so it is
 * 100% recognized by unmodified `server/src/task-queue-receipt.ts` (`eligibleQueueTask`
 * & `attachTaskQueues`) in BOTH "receipt-first" and "failure-first" arrival orders.
 */
export function formatStudioNotStartedFailureText(
  taskId: string,
  reason: WireQueueNotStartedReason,
  budgetMs: number,
  opts?: { earlyClose?: boolean },
): string {
  if (reason === "queue_full") {
    const core = `codex-app-server 错误: 任务 ${taskId} 未进入队列（普通协作队列已满），仍未开始`;
    return opts?.earlyClose ? `节点关闭前退出排队 — ${core}` : core;
  }
  if (reason === "sender_limit") {
    return `codex-app-server 错误: 任务 ${taskId} 未进入队列（同一发送人已有两条等待请求），仍未开始`;
  }
  return queueExpiredReply(taskId, budgetMs);
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  const truncated = Math.trunc(raw);
  if (truncated < min) return min;
  if (truncated > max) return max;
  return truncated;
}

/**
 * Parse `flags.experimentalMultiSession` from node `config.json`.
 * Defaults strictly to `enabled: false` (zero behavior change on existing nodes).
 * Supports both boolean form (`flags: { experimentalMultiSession: true, maxWriteWorkers: 2, ... }`)
 * and nested object form (`flags: { experimentalMultiSession: { enabled: true, ... } }`).
 * `maxLedgerBytes` is hard-capped at `2048` bytes.
 */
export function resolveMultiSessionConfig(flags: unknown): MultiSessionStudioConfig {
  const defaults: MultiSessionStudioConfig = {
    enabled: false,
    maxWriteWorkers: MULTI_SESSION_DEFAULT_MAX_WRITE_WORKERS,
    enableVerifierGate: false,
    maxLedgerBytes: MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
  };
  if (!flags || typeof flags !== "object" || Array.isArray(flags)) {
    return defaults;
  }
  const top = flags as Record<string, unknown>;
  const raw = top.experimentalMultiSession;
  if (raw === undefined || raw === null || raw === false) {
    return defaults;
  }
  if (raw === true) {
    return {
      enabled: true,
      maxWriteWorkers: clampInt(
        top.maxWriteWorkers,
        1,
        MULTI_SESSION_HARD_MAX_WRITE_WORKERS,
        MULTI_SESSION_DEFAULT_MAX_WRITE_WORKERS,
      ),
      enableVerifierGate: top.enableVerifierGate === true,
      maxLedgerBytes: clampInt(
        top.maxLedgerBytes,
        MULTI_SESSION_MIN_LEDGER_BYTES,
        MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
        MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
      ),
    };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.enabled !== true) {
      return defaults;
    }
    return {
      enabled: true,
      maxWriteWorkers: clampInt(
        obj.maxWriteWorkers ?? top.maxWriteWorkers,
        1,
        MULTI_SESSION_HARD_MAX_WRITE_WORKERS,
        MULTI_SESSION_DEFAULT_MAX_WRITE_WORKERS,
      ),
      enableVerifierGate: (obj.enableVerifierGate ?? top.enableVerifierGate) === true,
      maxLedgerBytes: clampInt(
        obj.maxLedgerBytes ?? top.maxLedgerBytes,
        MULTI_SESSION_MIN_LEDGER_BYTES,
        MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
        MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
      ),
    };
  }
  return defaults;
}

// ── P0-1: Strongly-bound start-grant claim registry ─────────────────────────

type ClaimConnection = { url: string; token: string; fetchImpl?: typeof fetch };

interface ClaimRecord {
  binding: StartGrantBinding;
  registered: Promise<number>;
  enrolled: boolean;
  legacy: boolean;
  claimAttempted: boolean;
  deadline: number;
  lastReceipt: WireQueueReceipt;
}

function bindingCompositeKey(b: Pick<StartGrantBinding, "networkId" | "nodeId" | "taskId" | "inboxId" | "ticket" | "processGeneration">): string {
  return `${b.networkId}\0${b.nodeId}\0${b.taskId}\0${b.inboxId}\0${b.ticket}\0${b.processGeneration}`;
}

function deliverySlotKey(b: Pick<StartGrantBinding, "networkId" | "nodeId" | "taskId" | "inboxId">): string {
  return `${b.networkId}\0${b.nodeId}\0${b.taskId}\0${b.inboxId}`;
}

/**
 * Strongly-bound queue claim registry for Multi-Session Studio.
 *
 * Unlike a bare `taskId -> inboxId` map that fails open (`return true`) when an
 * entry is overwritten or released, this registry binds every guarded claim to
 * `(networkId, nodeId, taskId, inboxId, ticket, processGeneration)` and fails
 * closed (`false`) if a binding was released, superseded, rejected (400/404),
 * or never enrolled. Legacy unguarded downgrade requires explicit opt-in via
 * `allowLegacyUnversionedHub: true` AND an HTTP 405/501 response.
 */
export class StudioQueueClaimRegistry {
  private readonly byComposite = new Map<string, ClaimRecord>();
  private readonly activeKeyByDelivery = new Map<string, string>();
  private readonly retiredKeys = new Set<string>();

  constructor(private readonly opts: { allowLegacyUnversionedHub?: boolean } = {}) {}

  async publish(
    connection: ClaimConnection,
    binding: StartGrantBinding,
    receipt: WireQueueReceipt,
    enabled: boolean,
  ): Promise<number> {
    const compKey = bindingCompositeKey(binding);
    const delKey = deliverySlotKey(binding);
    if (this.retiredKeys.has(compKey)) return 409;

    const existingForDelivery = this.activeKeyByDelivery.get(delKey);
    if (existingForDelivery && existingForDelivery !== compKey) {
      // A newer delivery/ticket superseded the old binding — retire the old one permanently.
      this.retiredKeys.add(existingForDelivery);
      this.byComposite.delete(existingForDelivery);
    }

    const prev = this.byComposite.get(compKey);
    const wire = toWireQueueReceipt(receipt) as QueueReceipt;
    if (!enabled || prev?.legacy) {
      return postQueueReceipt({ ...connection, taskId: binding.taskId, inboxId: binding.inboxId, receipt: wire });
    }
    if (receipt.phase === "not_started") {
      return postQueueReceipt({
        ...connection,
        taskId: binding.taskId,
        inboxId: binding.inboxId,
        receipt: wire,
        guarded: true,
      });
    }

    const record: ClaimRecord = prev ?? {
      binding,
      enrolled: false,
      legacy: false,
      claimAttempted: false,
      deadline: Date.now() + receipt.budget_ms - receipt.elapsed_ms,
      lastReceipt: receipt,
      registered: Promise.resolve(0),
    };
    record.lastReceipt = receipt;
    this.byComposite.set(compKey, record);
    this.activeKeyByDelivery.set(delKey, compKey);

    const result = postQueueReceipt({
      ...connection,
      taskId: binding.taskId,
      inboxId: binding.inboxId,
      receipt: wire,
      guarded: true,
    }).catch(() => 0);
    record.registered = result;
    const status = await result;
    if (status === 200) record.enrolled = true;
    // P0-1: 400 and 404 may be active-server rejections — NEVER treat them as legacy
    // and NEVER bypass `/queue/claim`! Only explicitly negotiated legacy Hubs returning
    // 405/501 on first registration may downgrade.
    if (!record.enrolled && !prev && this.opts.allowLegacyUnversionedHub === true && (status === 405 || status === 501)) {
      record.legacy = true;
    }
    return status;
  }

  /** Whether `/queue/claim` was actually transmitted for this binding (so Hub may already hold phase_no=4). */
  hasAttemptedClaim(
    binding: Pick<StartGrantBinding, "networkId" | "nodeId" | "taskId" | "inboxId" | "ticket" | "processGeneration">,
  ): boolean {
    const rec = this.byComposite.get(bindingCompositeKey(binding));
    return rec?.claimAttempted === true;
  }

  /** Retire a specific delivery binding so any stale ticket trying to claim later fails closed. */
  releaseBinding(binding: Pick<StartGrantBinding, "networkId" | "nodeId" | "taskId" | "inboxId" | "ticket" | "processGeneration">): void {
    const compKey = bindingCompositeKey(binding);
    const delKey = deliverySlotKey(binding);
    this.retiredKeys.add(compKey);
    this.byComposite.delete(compKey);
    if (this.activeKeyByDelivery.get(delKey) === compKey) {
      this.activeKeyByDelivery.delete(delKey);
    }
  }

  /** Retire all active bindings associated with an inbox delivery row. */
  releaseInbox(inboxId: string): void {
    for (const [compKey, rec] of this.byComposite.entries()) {
      if (rec.binding.inboxId === inboxId) {
        this.retiredKeys.add(compKey);
        this.byComposite.delete(compKey);
        const delKey = deliverySlotKey(rec.binding);
        if (this.activeKeyByDelivery.get(delKey) === compKey) {
          this.activeKeyByDelivery.delete(delKey);
        }
      }
    }
  }

  async beforeStart(
    connection: ClaimConnection,
    binding: StartGrantBinding,
    opts?: { reconcile?: boolean },
  ): Promise<QueueDecision> {
    const compKey = bindingCompositeKey(binding);
    const delKey = deliverySlotKey(binding);
    // Fail closed if this binding was retired, overwritten, or never registered!
    if (this.retiredKeys.has(compKey)) return false;
    if (this.activeKeyByDelivery.get(delKey) !== compKey) return false;
    const record = this.byComposite.get(compKey);
    if (!record) return false;

    try {
      const status = await record.registered;
      if (this.retiredKeys.has(compKey) || this.byComposite.get(compKey) !== record) return false;
      if (record.legacy) return true;
      // Fail closed if initial guarded registration was rejected by Hub (400/403/404/405/409/501 without legacy opt-in).
      if (!record.enrolled && status >= 400 && status < 500 && status !== 429) {
        return false;
      }
      if (!record.enrolled && status === 501) {
        return false;
      }
      const isReconcile = opts?.reconcile === true || binding.reconcile === true;
      if (!isReconcile && Date.now() >= record.deadline) return "defer";
      if (isReconcile && !record.claimAttempted) return "defer";

      if (!record.enrolled && (status === 0 || status >= 500 || status === 429)) {
        const elapsed = Math.max(0, record.lastReceipt.budget_ms - (record.deadline - Date.now()));
        const retryStatus = await this.publish(
          connection,
          binding,
          { ...record.lastReceipt, elapsed_ms: elapsed },
          true,
        );
        if (this.retiredKeys.has(compKey) || this.byComposite.get(compKey) !== record) return false;
        if (!record.enrolled) {
          return retryStatus >= 400 && retryStatus < 500 && retryStatus !== 429 ? false : "defer";
        }
        if (!isReconcile && Date.now() >= record.deadline) return "defer";
      }

      if (!record.enrolled) return "defer";
      const priorClaimAttempted = record.claimAttempted;
      record.claimAttempted = true;
      const response = await (connection.fetchImpl ?? fetch)(
        `${connection.url.replace(/\/+$/, "")}/api/tasks/${encodeURIComponent(binding.taskId)}/queue/claim`,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(2_000),
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${connection.token}`,
          },
          body: JSON.stringify({ inbox_id: binding.inboxId, ticket: binding.ticket }),
        },
      );
      const answer = (await response.json()) as { start?: boolean; error?: string };
      if (
        response.status === 409 &&
        (answer.error === "delivery_closed" || answer.error === "attempt_mismatch")
      ) {
        return false;
      }
      if (response.status === 409 && answer.error === "start_not_confirmed") {
        // P0-1: Hub checks `deadline_at > now` BEFORE checking `phase_no === 4` (H 193-199).
        // If `/queue/claim` was ALREADY attempted earlier (lost response), `409 start_not_confirmed`
        // past deadline does NOT prove Hub isn't at `phase_no === 4`! Return `"defer"` (uncertain)
        // so the caller performs explicit terminal failure settlement instead of silent `skipped`!
        return isReconcile || priorClaimAttempted ? "defer" : false;
      }
      if (this.retiredKeys.has(compKey) || this.byComposite.get(compKey) !== record) return false;
      // Note: if Hub returned 200 { start: true }, ALWAYS return `true` even if local
      // deadline elapsed while waiting for the response — Hub ALREADY wrote phase_no=4,
      // and the caller MUST settle terminally without emitting `not_started`!
      if (response.status === 200 && answer.start === true) return true;
      return "defer";
    } catch {
      return "defer";
    }
  }
}

// ── Scope / Branch Mutex & Read-Only Consult Classification ─────────────────

function normalizeScopeToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\+/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+|\/+$/g, "");
  if (!trimmed) return null;
  if (trimmed === "*") return "*";
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const segs = trimmed.split("/").filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) return null;
  const normalized = posix.normalize(segs.join("/")).replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized === "." || normalized.startsWith("..")) return null;
  return normalized.slice(0, 120);
}

function normalizeBranchLock(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160 || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Extract normalized module/directory scopes and optional target branch lock.
 * Fails closed to `["*"]` (workspace-wide mutex) whenever no explicit scope can
 * be identified, guaranteeing ambiguous write tasks serialize safely instead of colliding.
 */
export function extractTaskScopeLocks(input: {
  text: string;
  scopes?: readonly string[];
  branchLock?: string;
  meta?: Record<string, unknown> | null;
}): TaskScopeLockSet {
  const collected = new Set<string>();
  const addCandidate = (value: unknown) => {
    const norm = normalizeScopeToken(value);
    if (norm) collected.add(norm);
  };

  if (Array.isArray(input.scopes)) {
    for (const s of input.scopes) addCandidate(s);
  }
  const meta = input.meta;
  if (meta && typeof meta === "object") {
    if (Array.isArray(meta.scope_locks)) {
      for (const s of meta.scope_locks) addCandidate(s);
    } else if (typeof meta.scope_locks === "string") {
      for (const s of meta.scope_locks.split(",")) addCandidate(s);
    }
    if (typeof meta.module_scope === "string") addCandidate(meta.module_scope);
  }

  if (collected.size === 0 && typeof input.text === "string" && input.text.length > 0) {
    const tagRe = /\[scope:\s*([^\]]{1,240})\]/gi;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(input.text)) !== null) {
      for (const part of m[1].split(",")) addCandidate(part);
    }
  }

  const branchLock =
    normalizeBranchLock(input.branchLock) ??
    normalizeBranchLock(meta?.target_branch) ??
    normalizeBranchLock(meta?.branch_lock);

  const scopes = collected.size > 0 ? [...collected].sort() : ["*"];
  return {
    scopes: scopes.includes("*") ? ["*"] : scopes,
    ...(branchLock ? { branchLock } : {}),
  };
}

function singleScopeOverlaps(a: string, b: string): boolean {
  if (a === "*" || b === "*") return true;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Determine whether two write tasks conflict on target branch or module/directory prefix.
 */
export function hasScopeOrBranchConflict(
  active: TaskScopeLockSet,
  incoming: TaskScopeLockSet,
): ScopeConflictCheck {
  if (active.branchLock && incoming.branchLock && active.branchLock === incoming.branchLock) {
    return { conflict: true, reason: "branch_lock", detail: active.branchLock };
  }
  for (const sa of active.scopes) {
    for (const sb of incoming.scopes) {
      if (singleScopeOverlaps(sa, sb)) {
        return { conflict: true, reason: "scope_lock", detail: `${sa} <-> ${sb}` };
      }
    }
  }
  return { conflict: false };
}

/**
 * Detect whether a task message is an explicit read-only consultation eligible for
 * the 90s non-blocking read-only fast lane (never allowed to write files or publish).
 */
export function isReadOnlyConsultTask(input: {
  text: string;
  readOnly?: boolean;
  meta?: Record<string, unknown> | null;
}): boolean {
  if (input.readOnly === true) return true;
  if (input.meta?.readonly === true || input.meta?.lane === "readonly_fast") return true;
  if (typeof input.text !== "string") return false;
  const trimmed = input.text.trim();
  if (!trimmed || trimmed.length > 4_000) return false;
  return /^\[(?:readonly|只读咨询|只读查询)\](?:\s|:|：)/i.test(trimmed);
}

// ── P0-5: Per-Exit Redaction & Credential-Free Read-Only Environment ────────

const DEFAULT_SAFETY_REDLINES = [
  "NO push main / NO merge PR / NO npm publish",
  "NO secret/token/OAuth plaintext in output or logs",
  "Stay strictly inside assigned workDir & declared scopes",
] as const;

function truncateUtf8ToBytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let out = "";
  let used = 0;
  for (const ch of input) {
    const len = Buffer.byteLength(ch, "utf8");
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

/**
 * Scrub secrets/tokens/synthetic markers on ANY Studio text exit (scopes,
 * branches, summaries, diffs, drafts, verifier prompts).
 */
export function redactStudioText(
  raw: string,
  knownSecrets: readonly (string | undefined | null)[] = [],
  maxChars?: number,
): string {
  if (!raw) return "";
  const literals = knownSecrets.filter((s): s is string => typeof s === "string" && s.length >= 4);
  const redactor = createCredentialRedactor({ knownValues: literals });
  let text = redactor.redactText(raw).text;
  // Also catch synthetic markers or inline token patterns (e.g. `ntok_`, `utok_`, `ghp_`, `github_pat_`, `sk-`, `xai-`, `SECRET_...`, `TOKEN_...`).
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(?:ntok|utok|ghp|gho|ghu|ghs|github_pat|xai|sk)[_-][A-Za-z0-9_-]{4,}\b/gi, "[REDACTED]")
    .replace(/\b(token|secret|password|passwd|api[_-]?key|pat|credential|auth(?:orization)?)\s*[:=：]\s*([^\s,;/\]]+)/gi, "$1=[REDACTED]");
  for (const secret of literals) {
    if (text.includes(secret)) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  if (maxChars !== undefined) {
    return sanitizeRemoteStageDetail(text, { maxChars, knownSecrets: literals });
  }
  return text;
}

const READONLY_ENV_ALLOWLIST = new Set([
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TZ",
  "NO_COLOR",
  "NODE_ENV",
  "AGY_BIN",
  "GROK_BIN",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
]);

const SENSITIVE_ENV_KEY_RE = /(?:TOKEN|SECRET|PASSWORD|PASSWD|(?:^|_)PAT(?:$|_)|API_KEY|APIKEY|AUTH|COOKIE|CREDENTIAL|PRIVATE_KEY|COMMHUB|LOOPS|GITHUB|AWS_|GCP_|AZURE_|OPENAI|ANTHROPIC|XAI_)/i;

/**
 * Build a minimal, credential-free environment for read-only Consult and
 * Verifier short sessions so they NEVER inherit business tokens (`S2AGI_GITHUB_PAT`,
 * `AUTH_TOKEN`, `COMMHUB_*`, `LOOPS_*`, cloud keys, or any `knownSecrets`) and
 * NEVER inherit host user profile directories (`HOME`, `USERPROFILE`, `XDG_*`, `APPDATA`).
 */
export function buildReadOnlyChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  knownSecrets: readonly (string | undefined | null)[] = [],
  opts?: { isolatedHomeDir?: string },
): NodeJS.ProcessEnv {
  const literals = knownSecrets.filter((s): s is string => typeof s === "string" && s.length >= 4);
  const out: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    ANET_STUDIO_READONLY: "1",
  };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (!READONLY_ENV_ALLOWLIST.has(upper)) continue;
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
    if (literals.some((sec) => value.includes(sec))) continue;
    out[key] = value;
  }
  if (opts?.isolatedHomeDir) {
    out.HOME = opts.isolatedHomeDir;
    out.USERPROFILE = opts.isolatedHomeDir;
    out.XDG_CONFIG_HOME = opts.isolatedHomeDir;
    out.XDG_CACHE_HOME = opts.isolatedHomeDir;
    out.XDG_DATA_HOME = opts.isolatedHomeDir;
    out.XDG_RUNTIME_DIR = opts.isolatedHomeDir;
  }
  return out;
}

export interface RenderSlotLedgerOptions {
  slots: readonly ActiveSlotSnapshot[];
  targetSlot?: number;
  role: "worker" | "verifier" | "readonly_consult";
  assignedScopes?: readonly string[];
  assignedBranch?: string;
  maxBytes?: number;
  knownSecrets?: readonly (string | undefined | null)[];
}

export interface RenderedSlotLedger {
  text: string;
  byteLength: number;
  maxBytes: number;
}

/**
 * Render the `< 2048 bytes` Active Slot Whiteboard injected into newly spawned
 * ephemeral short sessions (worker or read-only verifier).
 *
 * Guarantees (P0-5):
 *   - Redacts EVERY field exit independently (`assignedScopes`, `assignedBranch`,
 *     `otherLocks`, `otherBranches`, `taskId`, `branch`, `scopes`, `summary`).
 *   - Never passes cross-sender free-text or multi-turn conversation history.
 *   - Reserves byte budget for `redlines:` FIRST so safety redlines are NEVER
 *     truncated even when fields are extremely long or `maxBytes` is minimal.
 *   - Strictly enforces `Buffer.byteLength(text, "utf8") <= min(maxBytes, 2048)`.
 */
export function renderActiveSlotLedger(opts: RenderSlotLedgerOptions): RenderedSlotLedger {
  const maxBytes = clampInt(
    opts.maxBytes,
    MULTI_SESSION_MIN_LEDGER_BYTES,
    MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
    MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
  );
  const secrets = opts.knownSecrets ?? [];
  const scrubField = (value: string, maxChars: number) =>
    redactStudioText(value, secrets, maxChars).replace(/[\r\n]+/g, " ").trim();

  const sortedSlots = [...opts.slots].sort((a, b) => a.slot - b.slot);
  const otherSlots = opts.targetSlot !== undefined
    ? sortedSlots.filter((s) => s.slot !== opts.targetSlot)
    : sortedSlots;

  const otherLocks = Array.from(
    new Set(otherSlots.flatMap((s) => s.scopes.map((sc) => `${scrubField(sc, 40)}@s${s.slot}`))),
  );
  const otherBranches = Array.from(
    new Set(otherSlots.map((s) => scrubField(s.branch, 40)).filter(Boolean)),
  );

  // Reserve the redline footer FIRST so long fields can NEVER truncate it!
  const redlineLines = [
    "redlines:",
    ...DEFAULT_SAFETY_REDLINES.map((rule) => `  - ${rule}`),
    ...(opts.role !== "worker"
      ? ["  - STRICT_READ_ONLY: zero file edits, zero git mutations, zero side effects"]
      : []),
  ];
  const redlineBlock = redlineLines.join("\n");
  const redlineBytes = Buffer.byteLength(redlineBlock, "utf8");

  const buildHeaderAndBody = (summaryMaxChars: number, maxScopeItems: number, fieldMaxChars: number): string => {
    const lines: string[] = [];
    const roleTag =
      opts.role === "verifier"
        ? "VERIFIER(READ-ONLY)"
        : opts.role === "readonly_consult"
          ? "CONSULT(READ-ONLY,90s)"
          : `WORKER(slot=${opts.targetSlot ?? "?"})`;
    lines.push(`[ANet Studio Whiteboard | role=${roleTag}]`);
    if (opts.assignedScopes?.length) {
      const cleanScopes = opts.assignedScopes.slice(0, maxScopeItems).map((sc) => scrubField(sc, fieldMaxChars));
      lines.push(`own_scopes: ${cleanScopes.join(", ")}`);
    }
    if (opts.assignedBranch) {
      lines.push(`own_branch: ${scrubField(opts.assignedBranch, fieldMaxChars)}`);
    }
    if (otherLocks.length > 0) {
      const shown = otherLocks.slice(0, maxScopeItems).map((x) => scrubField(x, fieldMaxChars));
      const suffix = otherLocks.length > shown.length ? ` (+${otherLocks.length - shown.length})` : "";
      lines.push(`peer_locked_scopes(DO_NOT_TOUCH): ${shown.join(", ")}${suffix}`);
    } else {
      lines.push("peer_locked_scopes: none");
    }
    if (otherBranches.length > 0) {
      lines.push(`peer_locked_branches: ${otherBranches.slice(0, maxScopeItems).map((b) => scrubField(b, fieldMaxChars)).join(", ")}`);
    }
    lines.push("active_slots:");
    if (sortedSlots.length === 0) {
      lines.push("  - (none)");
    } else {
      for (const s of sortedSlots) {
        const safeTask = scrubField(s.taskId, 16).slice(0, 8);
        const safeBranch = scrubField(s.branch || "-", fieldMaxChars) || "-";
        const scopeBrief = s.scopes
          .slice(0, Math.max(1, maxScopeItems))
          .map((sc) => scrubField(sc, fieldMaxChars))
          .join(",");
        const safeSummary = summaryMaxChars > 0 ? scrubField(s.summary, summaryMaxChars) : "";
        const summaryPart = safeSummary ? ` | ${safeSummary}` : "";
        lines.push(`  - s${s.slot}[${s.subphase}] task=${safeTask} br=${safeBranch} scopes=${scopeBrief}${summaryPart}`);
      }
    }
    return lines.join("\n");
  };

  for (const [sumCap, scopeCap, fieldCap] of [
    [72, 6, 48],
    [40, 4, 32],
    [20, 2, 24],
    [0, 1, 18],
  ] as const) {
    const body = buildHeaderAndBody(sumCap, scopeCap, fieldCap);
    const candidate = `${body}\n${redlineBlock}`;
    const bytes = Buffer.byteLength(candidate, "utf8");
    if (bytes <= maxBytes) {
      return { text: candidate, byteLength: bytes, maxBytes };
    }
  }

  // Hard fallback: truncate ONLY the body above redlines; redlines ALWAYS survive intact!
  if (redlineBytes >= maxBytes) {
    const fallback = truncateUtf8ToBytes(redlineBlock, maxBytes);
    return { text: fallback, byteLength: Buffer.byteLength(fallback, "utf8"), maxBytes };
  }
  const availableForBody = Math.max(0, maxBytes - redlineBytes - 1);
  const minimalBody = truncateUtf8ToBytes(buildHeaderAndBody(0, 1, 16), availableForBody).trimEnd();
  const combined = minimalBody ? `${minimalBody}\n${redlineBlock}` : redlineBlock;
  return {
    text: combined,
    byteLength: Buffer.byteLength(combined, "utf8"),
    maxBytes,
  };
}

export class ActiveSlotLedger {
  private readonly slots = new Map<number, ActiveSlotSnapshot>();

  constructor(
    private readonly maxBytes: number = MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
    private readonly knownSecrets: readonly (string | undefined | null)[] = [],
  ) {}

  upsert(snapshot: ActiveSlotSnapshot): void {
    this.slots.set(snapshot.slot, { ...snapshot, scopes: [...snapshot.scopes] });
  }

  updateSubphase(slot: number, subphase: ActiveSlotSnapshot["subphase"]): void {
    const existing = this.slots.get(slot);
    if (existing) {
      this.slots.set(slot, { ...existing, subphase });
    }
  }

  remove(slot: number): void {
    this.slots.delete(slot);
  }

  list(): ActiveSlotSnapshot[] {
    return [...this.slots.values()].sort((a, b) => a.slot - b.slot);
  }

  get(slot: number): ActiveSlotSnapshot | undefined {
    const s = this.slots.get(slot);
    return s ? { ...s, scopes: [...s.scopes] } : undefined;
  }

  render(opts: Omit<RenderSlotLedgerOptions, "slots" | "maxBytes" | "knownSecrets">, independent = false): RenderedSlotLedger {
    return renderActiveSlotLedger({
      ...opts,
      // Parallel jobs are unrelated. Admission still enforces every scope lock locally.
      // Do not inject a peer's summary, path, ticket or branch into another ACP prompt.
      slots: independent ? [] : this.list(),
      maxBytes: this.maxBytes,
      knownSecrets: this.knownSecrets,
    });
  }
}

async function runGitCapture(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileP("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      windowsHide: true,
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (e: any) {
    return {
      ok: false,
      stdout: typeof e?.stdout === "string" ? e.stdout : "",
      stderr: typeof e?.stderr === "string" ? e.stderr : String(e?.message || e),
    };
  }
}

export interface WorktreeEvidenceSnapshot {
  isGitRepo: boolean;
  headCommit?: string;
  baseCommit?: string;
  fingerprint: string;
  statusPorcelain: string;
  diffStat: string;
  diffPatchExcerpt: string;
  baselineToArtifactDiff: string;
  changedFiles: string[];
  /** Paths explicitly proven deleted by git diff/status in this turn (the ONLY paths exempt from snapshot copy). */
  deletedFiles: string[];
}

export async function resolveGitHeadCommit(workDir: string): Promise<string | undefined> {
  const headRes = await runGitCapture(workDir, ["rev-parse", "--verify", "HEAD"]);
  return headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : undefined;
}

/**
 * Validate a repo-relative file path strictly by path segments (rejecting `.`,
 * `..`, leading `/`, NUL bytes, and `.git`), while preserving legitimate filenames
 * containing `..` inside a filename segment (e.g. `one..two.txt`).
 */
export function isSafeRelativeRepoPath(rel: string): boolean {
  if (!rel || rel.includes("\0") || rel.startsWith("/") || rel.startsWith("\\")) return false;
  const normalized = rel.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (segments.length === 0) return false;
  if (segments[0] === ".git") return false;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return false;
  }
  return true;
}

/**
 * Detect sensitive/credential-bearing files that MUST NEVER be copied into a
 * read-only Consult or Verifier inspection snapshot (e.g. `.env`, `fixture.env`,
 * `*.pem`, `*.key`, `*secret*`, `*credential*`, `auth.json`, `node-secrets.json`).
 */
/**
 * Detect sensitive/credential-bearing files that MUST NEVER be copied into a
 * read-only Consult or Verifier inspection snapshot.
 *
 * Reuses `secretReasonFor` from `node-files.ts` (1:1 aligned with App Rust and
 * `node-files-secret-fixtures.json`) so genuine credentials (`fixture.env`,
 * `.env*`, `*.pem`, `*.key`, `auth.json`, `node-secrets.json`, `.ssh/`, `.aws/`,
 * `.kube/`) are excluded WITHOUT falsely excluding normal source files like
 * `token-usage.ts` or `TokenService.ts`!
 */
export function isSensitiveSnapshotFile(rel: string): boolean {
  const normalized = rel.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  if (secretReasonFor(normalized, "") === "secret") return true;
  const base = (segments[segments.length - 1] ?? "").toLowerCase();
  if (base === "node-secrets.json") return true;
  if (segments.some((seg) => /^\.kube$/i.test(seg))) return true;
  return false;
}

/**
 * Capture a deterministic read-only fingerprint + baseline-to-artifact diff summary
 * of `workDir`. Uses NUL-delimited `git -z` so non-ASCII/Unicode filenames (e.g.
 * `中文说明.md`) are NEVER octal-escaped or dropped. Tracks exact `deletedFiles`
 * proven deleted by git diff/status. Redacts secrets BEFORE byte-truncating diff excerpts!
 */
export async function captureWorktreeEvidence(
  workDir: string,
  baseCommit?: string,
  knownSecrets: readonly (string | undefined | null)[] = [],
): Promise<WorktreeEvidenceSnapshot> {
  const statusZRes = await runGitCapture(workDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!statusZRes.ok) {
    return {
      isGitRepo: false,
      fingerprint: "non-git",
      statusPorcelain: "",
      diffStat: "",
      diffPatchExcerpt: "",
      baselineToArtifactDiff: "",
      changedFiles: [],
      deletedFiles: [],
    };
  }
  const headRes = await runGitCapture(workDir, ["rev-parse", "--verify", "HEAD"]);
  const headCommit = headRes.ok ? headRes.stdout.trim() : undefined;
  const diffBase = baseCommit && baseCommit.trim() ? baseCommit.trim() : "HEAD";
  const diffStatRes = await runGitCapture(workDir, ["diff", "--stat", diffBase]);
  const diffPatchRes = await runGitCapture(workDir, ["diff", "--unified=3", diffBase]);

  const hash = createHash("sha256");
  hash.update(`HEAD:${headCommit ?? ""}\n`);
  hash.update(`STATUS_Z:\n${statusZRes.stdout}\n`);

  const changedFilesSet = new Set<string>();
  const deletedFilesSet = new Set<string>();
  const statusDisplayLines: string[] = [];

  if (baseCommit && headCommit && baseCommit !== headCommit) {
    // Parse NUL-delimited `--name-status -z` so Unicode names and deletions are exact!
    const committedRes = await runGitCapture(workDir, ["diff", "--name-status", "-z", `${baseCommit}..${headCommit}`]);
    if (committedRes.ok && committedRes.stdout.length > 0) {
      const tokens = committedRes.stdout.split("\0");
      for (let i = 0; i < tokens.length; i++) {
        const statusTok = tokens[i];
        if (!statusTok) continue;
        const kind = statusTok[0];
        if (kind === "R" || kind === "C") {
          const oldPath = tokens[i + 1];
          const newPath = tokens[i + 2];
          i += 2;
          if (oldPath && kind === "R") deletedFilesSet.add(oldPath);
          if (newPath) {
            changedFilesSet.add(newPath);
            deletedFilesSet.delete(newPath);
          }
        } else {
          const filePath = tokens[i + 1];
          i += 1;
          if (!filePath) continue;
          changedFilesSet.add(filePath);
          if (kind === "D") {
            deletedFilesSet.add(filePath);
          } else {
            deletedFilesSet.delete(filePath);
          }
        }
      }
    }
  }

  // Parse NUL-delimited `git status --porcelain=v1 -z --untracked-files=all`:
  // Each record is `XY <path>\0`; for R/C, the NEXT NUL token is the original source path!
  const statusTokens = statusZRes.stdout.split("\0");
  for (let i = 0; i < statusTokens.length; i++) {
    const rec = statusTokens[i];
    if (!rec || rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    const rel = rec.slice(3);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = statusTokens[i + 1];
      i += 1;
      if (origPath && (x === "R" || y === "R")) {
        deletedFilesSet.add(origPath);
      }
    }
    statusDisplayLines.push(`${x}${y} ${rel}`);
    changedFilesSet.add(rel);
    if (x === "D" || y === "D") {
      deletedFilesSet.add(rel);
    } else {
      deletedFilesSet.delete(rel);
    }
    const abs = join(workDir, rel);
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        hash.update(`SYMLINK:${rel}:${st.size}\n`);
      } else if (st.isFile() && st.size <= 512 * 1024) {
        hash.update(`FILE:${rel}:`);
        hash.update(readFileSync(abs));
        hash.update("\n");
      } else {
        hash.update(`STAT:${rel}:${st.mode}:${st.size}:${st.mtimeMs}\n`);
      }
    } catch {
      hash.update(`GONE:${rel}\n`);
    }
  }

  // P0-5: ALWAYS redact BEFORE byte truncation so secrets straddling the 8192B cut leave zero prefix!
  const redactedDiff = redactStudioText(diffPatchRes.stdout, knownSecrets);
  const diffExcerpt = truncateUtf8ToBytes(redactedDiff, 8_192);
  return {
    isGitRepo: true,
    headCommit,
    baseCommit,
    fingerprint: hash.digest("hex"),
    statusPorcelain: statusDisplayLines.join("\n"),
    diffStat: redactStudioText(diffStatRes.stdout.trim(), knownSecrets),
    diffPatchExcerpt: diffExcerpt,
    baselineToArtifactDiff: diffExcerpt,
    changedFiles: [...changedFilesSet].sort(),
    deletedFiles: [...deletedFilesSet].sort(),
  };
}

// ── P0-5: True Read-Only Non-Git Inspection Snapshot ────────────────────────

function walkFilesSorted(rootDir: string, relPrefix = ""): string[] {
  const out: string[] = [];
  const entries = readdirSync(join(rootDir, relPrefix), { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const abs = join(rootDir, rel);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      out.push(...walkFilesSorted(rootDir, rel));
    } else if (st.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export function captureDirectoryFingerprint(dir: string): string {
  const hash = createHash("sha256");
  const files = walkFilesSorted(dir);
  for (const rel of files) {
    const abs = join(dir, rel);
    const st = lstatSync(abs);
    hash.update(`F:${rel}:${st.size}:`);
    if (st.size <= 512 * 1024) {
      hash.update(readFileSync(abs));
    } else {
      hash.update(`${st.mtimeMs}`);
    }
    hash.update("\n");
  }
  return hash.digest("hex");
}

function chmodRecursive(dir: string, dirMode: number, fileMode: number): void {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      chmodRecursive(abs, dirMode, fileMode);
      try { chmodSync(abs, dirMode); } catch {}
    } else if (st.isFile()) {
      try { chmodSync(abs, fileMode); } catch {}
    }
  }
  try { chmodSync(dir, dirMode); } catch {}
}

export interface ReadOnlyInspectionSnapshot {
  snapshotDir: string;
  isolatedHomeDir: string;
  initialFingerprint: string;
  copiedFiles: number;
  missingRequiredFiles: string[];
  skippedSensitiveFiles: string[];
  verifyUnchanged: () => { unchanged: boolean; currentFingerprint: string };
  cleanup: () => void;
}

/**
 * Create a physically isolated, **non-git** read-only snapshot of `sourceDir`.
 *
 * - Contains ZERO `.git` metadata/refs (eliminates git-worktree shared-ref writes).
 * - Filters out sensitive/credential files (`*.env`, `.env*`, `*.pem`, `*.key`, `*secret*`, etc.).
 * - Copies ALL `requiredChangedFiles` FIRST (ahead of general repo files) and reports any
 *   missing/uncopyable required files in `missingRequiredFiles` so Verifier fails closed!
 * - Creates an isolated empty `0o555` `isolatedHomeDir` for `HOME` / `XDG_*`.
 * - Applies `0o444` (files) / `0o555` (directories) read-only OS permissions.
 */
export async function createReadOnlyInspectionSnapshot(opts: {
  sourceDir: string;
  snapshotParentDir?: string;
  generation: string;
  requiredChangedFiles?: readonly string[];
  /** Paths explicitly proven deleted by git diff/status (ONLY these are exempt when absent on disk). */
  deletedFiles?: readonly string[];
  maxFiles?: number;
  maxFileBytes?: number;
}): Promise<ReadOnlyInspectionSnapshot> {
  const parent = opts.snapshotParentDir ?? join(tmpdir(), "anet-studio-ro-snapshots");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const genTag = opts.generation.replace(/[^a-z0-9]/gi, "").slice(0, 6) || "gen0";
  const nonce = randomBytes(4).toString("hex");
  const snapshotDir = join(parent, `ro-g${genTag}-${nonce}`);
  const isolatedHomeDir = join(parent, `home-g${genTag}-${nonce}`);
  mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
  mkdirSync(isolatedHomeDir, { recursive: true, mode: 0o700 });

  const maxFiles = opts.maxFiles ?? 500;
  const maxFileBytes = opts.maxFileBytes ?? 2 * 1024 * 1024;
  let copiedFiles = 0;
  const copiedSet = new Set<string>();
  const deletedSet = new Set(opts.deletedFiles ?? []);
  const missingRequiredFiles: string[] = [];
  const skippedSensitiveFiles: string[] = [];

  const copyOne = (rel: string, required: boolean): void => {
    if (copiedSet.has(rel)) return;
    if (!isSafeRelativeRepoPath(rel)) {
      if (required) missingRequiredFiles.push(rel);
      return;
    }
    if (isSensitiveSnapshotFile(rel)) {
      skippedSensitiveFiles.push(rel);
      return;
    }
    const srcAbs = join(opts.sourceDir, rel);
    let st;
    try {
      st = lstatSync(srcAbs);
    } catch {
      // P0-5: ONLY exempt paths explicitly proven deleted by git diff/status!
      // Any nonexistent required path NOT in `deletedSet` MUST fail closed via `missingRequiredFiles`!
      if (required && !deletedSet.has(rel)) {
        missingRequiredFiles.push(rel);
      }
      return;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxFileBytes) {
      if (required) missingRequiredFiles.push(rel);
      return;
    }
    if (!required && copiedFiles >= maxFiles) return;
    const dstAbs = join(snapshotDir, rel);
    mkdirSync(dirname(dstAbs), { recursive: true, mode: 0o700 });
    copyFileSync(srcAbs, dstAbs);
    copiedSet.add(rel);
    copiedFiles++;
  };

  try {
    // 1. Copy ALL required changed files FIRST (never evicted by 505 untracked files!).
    if (opts.requiredChangedFiles?.length) {
      for (const reqRel of opts.requiredChangedFiles) {
        copyOne(reqRel, true);
      }
    }

    // 2. Copy tracked files BEFORE untracked files so noisy untracked dirs cannot crowd out tracked code!
    const trackedRes = await runGitCapture(opts.sourceDir, ["ls-files", "-z"]);
    const untrackedRes = trackedRes.ok
      ? await runGitCapture(opts.sourceDir, ["ls-files", "--others", "--exclude-standard", "-z"])
      : { ok: false, stdout: "", stderr: "" };
    let generalFiles: string[] = [];
    if (trackedRes.ok) {
      const tracked = trackedRes.stdout.split("\0").map((s) => s.trim()).filter(Boolean);
      const untracked = untrackedRes.ok
        ? untrackedRes.stdout.split("\0").map((s) => s.trim()).filter(Boolean)
        : [];
      generalFiles = [...tracked, ...untracked];
    } else {
      generalFiles = walkFilesSorted(opts.sourceDir).filter((r) => !r.startsWith("node_modules/"));
    }

    for (const rel of generalFiles) {
      if (copiedFiles >= maxFiles) break;
      copyOne(rel, false);
    }

    const initialFingerprint = captureDirectoryFingerprint(snapshotDir);
    if (process.platform !== "win32") {
      chmodRecursive(snapshotDir, 0o555, 0o444);
      try { chmodSync(isolatedHomeDir, 0o555); } catch {}
    }

    return {
      snapshotDir,
      isolatedHomeDir,
      initialFingerprint,
      copiedFiles,
      missingRequiredFiles,
      skippedSensitiveFiles,
      verifyUnchanged() {
        const currentFingerprint = captureDirectoryFingerprint(snapshotDir);
        return {
          unchanged: currentFingerprint === initialFingerprint,
          currentFingerprint,
        };
      },
      cleanup() {
        for (const dir of [snapshotDir, isolatedHomeDir]) {
          try {
            if (existsSync(dir)) {
              if (process.platform !== "win32") {
                chmodRecursive(dir, 0o700, 0o600);
              }
              rmSync(dir, { recursive: true, force: true });
            }
          } catch {
            /* best effort cleanup of temp snapshot */
          }
        }
      },
    };
  } catch (err) {
    for (const dir of [snapshotDir, isolatedHomeDir]) {
      try {
        if (existsSync(dir)) {
          if (process.platform !== "win32") chmodRecursive(dir, 0o700, 0o600);
          rmSync(dir, { recursive: true, force: true });
        }
      } catch {}
    }
    throw err;
  }
}

// ── P0-4: Durable Deliverable Handoff & Owned-Only Worktree Cleanup ─────────

export interface OwnedStudioWorktree extends PreparedGitWorktree {
  ownerGeneration: string;
  slot: number;
  taskId: string;
}

export interface HandoffFileRecord {
  relativePath: string;
  storedPath: string;
  bytes: number;
  sha256: string;
}

export interface WorktreeHandoffManifest {
  version: 1;
  taskId: string;
  slot: number;
  ownerGeneration: string;
  branch: string;
  baseCommit: string;
  /** Present only when a worker imported its project from an empty root. */
  initialBaseCommit?: string;
  headCommit: string;
  createdAt: string;
  commitsAhead: string[];
  bundleFile?: HandoffFileRecord;
  patchFile?: HandoffFileRecord;
  untrackedFiles: HandoffFileRecord[];
  attachmentSummary?: {
    uploaded: number;
    localOnly: number;
    failed: number;
  };
}

export interface WorktreeHandoffInput {
  taskId: string;
  slot: number;
  ownerGeneration: string;
  worktree: OwnedStudioWorktree;
  replyText: string;
  handoffDir: string;
}

export interface WorktreeHandoffResult {
  ok: boolean;
  replyText?: string;
  manifestPath?: string;
  manifest?: WorktreeHandoffManifest;
  error?: string;
}

function sha256File(filePath: string): { bytes: number; sha256: string } {
  const buf = readFileSync(filePath);
  return {
    bytes: buf.byteLength,
    sha256: createHash("sha256").update(buf).digest("hex"),
  };
}

/**
 * A newly allocated slot can start from an empty private repo and fetch the
 * actual project. Never treat a later fetch (or HEAD itself) as a new base
 * without proof of the initial import in this worktree's own HEAD log.
 */
async function handoffBase(wt: OwnedStudioWorktree, head: string): Promise<string | undefined> {
  const { worktreePath: dir, baseCommit: start } = wt;
  if (start === head || (await runGitCapture(dir, ["merge-base", "--is-ancestor", start, head])).ok) return start;

  // A nonempty original project, a shallow boundary with parents, a detached
  // worker or missing history must not silently drop any of the worker's work.
  const git = (...args: string[]) => runGitCapture(dir, args);
  const [root, tree, branch, fetch, log] = await Promise.all([
    git("cat-file", "commit", start), git("ls-tree", start), git("symbolic-ref", "HEAD"),
    git("rev-parse", "--verify", "FETCH_HEAD^{commit}"), git("reflog", "show", "-z", "--format=%H%x09%gs", "HEAD"),
  ]);
  if (!root.ok || /^parent /m.test(root.stdout.split("\n\n", 1)[0]) || !tree.ok || tree.stdout ||
      !branch.ok || branch.stdout.trim() !== "refs/heads/" + wt.branch || !fetch.ok || !log.ok) return;
  const fetched = fetch.stdout.trim();
  const entries = log.stdout.split("\0").filter(Boolean).reverse().map(line => {
    const tab = line.indexOf("\t");
    return { oid: line.slice(0, tab), action: line.slice(tab + 1) };
  });
  if (entries[0]?.oid !== start || entries.at(-1)?.oid !== head) return;
  let i = 0;
  while (entries[i]?.oid === start) i++;
  const first = entries[i];
  if (!first || !["reset: moving to FETCH_HEAD", "branch: Reset to FETCH_HEAD"].includes(first.action)) return;

  // checkout -B may record the same commit twice. Allow an upstream
  // fast-forward before work begins, never a reset past a task commit.
  let imported = first.oid;
  while (imported !== fetched) {
    const next = entries[++i];
    if (!next) return;
    if (next.oid === imported && next.action.startsWith("checkout: ")) continue;
    if (next.action !== "merge FETCH_HEAD: Fast-forward" && next.action !== `merge ${next.oid}: Fast-forward`) return;
    if (!(await git("merge-base", "--is-ancestor", imported, next.oid)).ok) return;
    imported = next.oid;
  }
  if (!(await git("merge-base", "--is-ancestor", imported, head)).ok) return;
  const chain = await git("rev-list", "--first-parent", `${imported}..${head}`);
  if (!chain.ok) return;
  const retained = new Set([imported, ...chain.stdout.trim().split("\n")]);
  if (entries.slice(i).some(entry => !retained.has(entry.oid))) return;
  return imported;
}

function handoffNotice(slot: number, error?: string): string {
  const why = error === "handoff_sensitive_path"
    ? "改动中有可能包含凭据的文件，已暂停打包。请先核对这些文件。"
    : error === "handoff_base_unverified"
      ? "无法确认项目从哪里开始修改，请先核对项目版本。"
      : error === "attachment"
        ? "附件未能交付，请检查附件后再补发。"
        : "成果未能完整保存，请先检查工作区。";
  return `副会话 ${slot} 的工作区已保留。${why} 无需重新执行任务。`;
}

/**
 * Durably persist commits (git bundle), uncommitted tracked diff (patch), and
 * untracked files from a Slot 2+ worktree BEFORE cleanup, then read back and
 * verify every SHA-256 checksum!
 */
export async function persistWorktreeDeliverables(opts: {
  taskId: string;
  slot: number;
  ownerGeneration: string;
  worktree: OwnedStudioWorktree;
  handoffDir: string;
  verifiedBaseCommit?: string;
}): Promise<WorktreeHandoffResult> {
  const { taskId, slot, ownerGeneration, worktree, handoffDir } = opts;
  try {
    mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
    const headRes = await runGitCapture(worktree.worktreePath, ["rev-parse", "--verify", "HEAD"]);
    if (!headRes.ok || !headRes.stdout.trim()) {
      return { ok: false, error: `failed to resolve HEAD in worktree: ${headRes.stderr}` };
    }
    const headCommit = headRes.stdout.trim();
    const baseCommit = await handoffBase(worktree, headCommit);
    if (!baseCommit || (opts.verifiedBaseCommit && opts.verifiedBaseCommit !== baseCommit)) {
      return { ok: false, error: "handoff_base_unverified" };
    }

    const commitsAheadRes = await runGitCapture(worktree.worktreePath, [
      "rev-list",
      `${baseCommit}..${headCommit}`,
    ]);
    if (!commitsAheadRes.ok) return { ok: false, error: "handoff_history_unavailable" };
    const commitsAhead = commitsAheadRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    // A bundle includes intermediate commits, even if a credential file was
    // later removed. Inspect every changed path before writing any artifact.
    const checks = [["diff", "-z", "--name-only", "--no-renames", headCommit, "--"]];
    if (commitsAhead.length) {
      checks.push(["log", "-m", "-z", "--format=", "--name-only", "--no-renames",
        `${baseCommit}..${headCommit}`]);
    }
    for (const args of checks) {
      const paths = await runGitCapture(worktree.worktreePath, args);
      if (!paths.ok) return { ok: false, error: "handoff_paths_unavailable" };
      if (paths.stdout.split("\0").some(rel => rel && (!isSafeRelativeRepoPath(rel) || isSensitiveSnapshotFile(rel)))) {
        return { ok: false, error: "handoff_sensitive_path" };
      }
    }
    let bundleFile: HandoffFileRecord | undefined;
    if (commitsAhead.length > 0) {
      const bundlePath = join(handoffDir, "commits.bundle");
      const bundleRes = await runGitCapture(worktree.worktreePath, [
        "bundle",
        "create",
        bundlePath,
        `${baseCommit}..HEAD`,
      ]);
      if (!bundleRes.ok || !existsSync(bundlePath)) {
        return { ok: false, error: `git bundle create failed: ${bundleRes.stderr}` };
      }
      const bundled = await runGitCapture(worktree.worktreePath, ["bundle", "list-heads", bundlePath, "HEAD"]);
      if (!bundled.ok || bundled.stdout.trim() !== headCommit + " HEAD") {
        return { ok: false, error: "handoff_head_changed" };
      }
      const digest = sha256File(bundlePath);
      bundleFile = {
        relativePath: "commits.bundle",
        storedPath: bundlePath,
        bytes: digest.bytes,
        sha256: digest.sha256,
      };
    }

    let patchFile: HandoffFileRecord | undefined;
    const diffRes = await runGitCapture(worktree.worktreePath, ["diff", "--binary", headCommit, "--"]);
    if (!diffRes.ok) {
      return { ok: false, error: `git diff HEAD failed: ${diffRes.stderr}` };
    }
    if (diffRes.stdout.length > 0) {
      const patchPath = join(handoffDir, "working-tree.patch");
      writeFileSync(patchPath, diffRes.stdout, { encoding: "utf8", mode: 0o600 });
      const digest = sha256File(patchPath);
      patchFile = {
        relativePath: "working-tree.patch",
        storedPath: patchPath,
        bytes: digest.bytes,
        sha256: digest.sha256,
      };
    }

    const untrackedFiles: HandoffFileRecord[] = [];
    const untrackedRes = await runGitCapture(worktree.worktreePath, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    if (!untrackedRes.ok) {
      return { ok: false, error: `git ls-files --others failed: ${untrackedRes.stderr}` };
    }
    const untrackedList = untrackedRes.stdout.split("\0").filter(Boolean);
    const skippedUntracked: string[] = [];
    for (const rel of untrackedList) {
      if (!isSafeRelativeRepoPath(rel) || isSensitiveSnapshotFile(rel)) {
        skippedUntracked.push(rel);
        continue;
      }
      const srcAbs = join(worktree.worktreePath, rel);
      let st;
      try {
        st = lstatSync(srcAbs);
      } catch {
        skippedUntracked.push(rel);
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink()) {
        skippedUntracked.push(rel);
        continue;
      }
      const dstAbs = join(handoffDir, "untracked", rel);
      mkdirSync(dirname(dstAbs), { recursive: true, mode: 0o700 });
      copyFileSync(srcAbs, dstAbs);
      const digest = sha256File(dstAbs);
      untrackedFiles.push({
        relativePath: rel,
        storedPath: dstAbs,
        bytes: digest.bytes,
        sha256: digest.sha256,
      });
    }

    // Fail closed if ANY untracked item (e.g. symlink mixed with regular files!) was omitted
    // from durable handoff OR if the worktree had changes yet handoff captured an empty manifest!
    const statusRes = await runGitCapture(worktree.worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const hasWorktreeChanges =
      commitsAhead.length > 0 || (statusRes.ok && statusRes.stdout.length > 0) || untrackedList.length > 0;
    const totalCaptured = (bundleFile ? 1 : 0) + (patchFile ? 1 : 0) + untrackedFiles.length;
    if (skippedUntracked.length > 0) {
      return {
        ok: false,
        error:
          totalCaptured === 0
            ? `empty_handoff_despite_worktree_changes (untracked_items_omitted_from_handoff: ${skippedUntracked.join(", ")})`
            : `untracked_items_omitted_from_handoff: ${skippedUntracked.join(", ")}`,
      };
    }
    if (hasWorktreeChanges && totalCaptured === 0) {
      return {
        ok: false,
        error: "empty_handoff_despite_worktree_changes",
      };
    }

    if (await resolveGitHeadCommit(worktree.worktreePath) !== headCommit) {
      return { ok: false, error: "handoff_head_changed" };
    }
    const manifest: WorktreeHandoffManifest = {
      version: 1,
      taskId,
      slot,
      ownerGeneration,
      branch: worktree.branch,
      baseCommit,
      ...(baseCommit !== worktree.baseCommit ? { initialBaseCommit: worktree.baseCommit } : {}),
      headCommit,
      createdAt: new Date().toISOString(),
      commitsAhead,
      ...(bundleFile ? { bundleFile } : {}),
      ...(patchFile ? { patchFile } : {}),
      untrackedFiles,
    };

    const manifestPath = join(handoffDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { encoding: "utf8", mode: 0o600 });

    const verified = verifyWorktreeHandoffManifest(manifestPath);
    if (!verified.ok) {
      return { ok: false, error: `handoff read-back verification failed: ${verified.error}` };
    }
    if (baseCommit !== worktree.baseCommit) {
      // Removing the slot also removes its FETCH_HEAD and branch. Keep the
      // prerequisite reachable locally even after GC, without bundling the project.
      const ref = "refs/anet/handoff-bases/" + baseCommit;
      const pin = await runGitCapture(worktree.worktreePath, ["update-ref", "--no-deref", ref, baseCommit, ""]);
      if (!pin.ok) {
        const existing = await runGitCapture(worktree.worktreePath, ["rev-parse", "--verify", ref]);
        if (!existing.ok || existing.stdout.trim() !== baseCommit) return { ok: false, error: "handoff_base_pin_failed" };
      }
    }
    return { ok: true, manifestPath, manifest };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/** Read back and verify every artifact recorded in a `WorktreeHandoffManifest`. */
export function verifyWorktreeHandoffManifest(
  manifestPath: string,
): { ok: true; manifest: WorktreeHandoffManifest } | { ok: false; error: string } {
  try {
    if (!existsSync(manifestPath)) return { ok: false, error: "manifest_missing" };
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as WorktreeHandoffManifest;
    if (!parsed || parsed.version !== 1 || !parsed.taskId || !parsed.branch) {
      return { ok: false, error: "manifest_malformed" };
    }
    const records: HandoffFileRecord[] = [
      ...(parsed.bundleFile ? [parsed.bundleFile] : []),
      ...(parsed.patchFile ? [parsed.patchFile] : []),
      ...(Array.isArray(parsed.untrackedFiles) ? parsed.untrackedFiles : []),
    ];
    for (const rec of records) {
      if (!existsSync(rec.storedPath)) return { ok: false, error: `artifact_missing:${rec.relativePath}` };
      const st = statSync(rec.storedPath);
      if (st.size !== rec.bytes) return { ok: false, error: `artifact_size_mismatch:${rec.relativePath}` };
      const actual = sha256File(rec.storedPath);
      if (actual.sha256 !== rec.sha256) return { ok: false, error: `artifact_sha256_mismatch:${rec.relativePath}` };
    }
    return { ok: true, manifest: parsed };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export interface OwnedWorktreeCleanupResult {
  ok: boolean;
  worktreeRemoved: boolean;
  branchDeleted: boolean;
  errors: string[];
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export interface RelocateLocalAttachmentsResult {
  ok: boolean;
  replyText: string;
  attachments: ReplyAttachment[];
  relocatedPaths: string[];
  error?: string;
}

/**
 * P0-4: Relocate `local_only` / worktree-relative outbound attachments from a
 * temporary Slot 2+ worktree into `<mainProjectDir>/.anet/local-attachments/studio-...`
 * with SHA-256 read-back verification BEFORE worktree deletion, rewriting both
 * `attachment.local_rel_path` and reply link references so the receiver can
 * reopen the file after worktree cleanup!
 */
export function relocateWorktreeLocalAttachments(opts: {
  worktreePath: string;
  mainProjectDir: string;
  taskId: string;
  ownerGeneration: string;
  replyText: string;
  attachments: readonly ReplyAttachment[];
}): RelocateLocalAttachmentsResult {
  const genTag = opts.ownerGeneration.replace(/[^a-z0-9]/gi, "").slice(0, 6) || "gen0";
  const safeTask = opts.taskId.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 28) || "task";
  const bucketRel = `.anet/local-attachments/studio-g${genTag}-${safeTask}`;
  let nextText = opts.replyText;
  const nextAttachments: ReplyAttachment[] = [];
  const relocatedPaths: string[] = [];

  try {
    for (const att of opts.attachments) {
      if (!att.local_rel_path) {
        nextAttachments.push(att);
        continue;
      }
      const origRel = att.local_rel_path.replace(/\\/g, "/");
      if (!isSafeRelativeRepoPath(origRel)) {
        return {
          ok: false,
          replyText: opts.replyText,
          attachments: [...opts.attachments],
          relocatedPaths,
          error: `unsafe_local_attachment_rel_path:${origRel}`,
        };
      }
      const srcInWorktree = join(opts.worktreePath, origRel);
      if (!existsSync(srcInWorktree)) {
        // File already lives in mainProjectDir (not only in worktree); keep as-is if readable.
        const srcInMain = join(opts.mainProjectDir, origRel);
        if (existsSync(srcInMain)) {
          nextAttachments.push(att);
          continue;
        }
        return {
          ok: false,
          replyText: opts.replyText,
          attachments: [...opts.attachments],
          relocatedPaths,
          error: `worktree_attachment_missing:${origRel}`,
        };
      }
      const srcDigest = sha256File(srcInWorktree);
      const durableRel = `${bucketRel}/${origRel}`;
      const dstInMain = join(opts.mainProjectDir, durableRel);
      mkdirSync(dirname(dstInMain), { recursive: true, mode: 0o700 });
      copyFileSync(srcInWorktree, dstInMain);
      const dstDigest = sha256File(dstInMain);
      if (dstDigest.bytes !== srcDigest.bytes || dstDigest.sha256 !== srcDigest.sha256) {
        return {
          ok: false,
          replyText: opts.replyText,
          attachments: [...opts.attachments],
          relocatedPaths,
          error: `relocate_sha256_mismatch:${origRel}`,
        };
      }
      relocatedPaths.push(dstInMain);
      // P0-4: Rewrite path strictly ONCE (never run a second `.split(origRel)` pass that
      // matches `origRel` inside the just-written `durableRel` suffix and duplicates the dir!).
      if (!nextText.includes(durableRel)) {
        if (nextText.includes(`(\`${origRel}\`)`)) {
          nextText = nextText.split(`(\`${origRel}\`)`).join(`(\`${durableRel}\`)`);
        } else if (nextText.includes(origRel)) {
          nextText = nextText.split(origRel).join(durableRel);
        }
      }
      nextAttachments.push({
        ...att,
        local_rel_path: durableRel,
      });
    }
    return {
      ok: true,
      replyText: nextText,
      attachments: nextAttachments,
      relocatedPaths,
    };
  } catch (err: any) {
    return {
      ok: false,
      replyText: opts.replyText,
      attachments: [...opts.attachments],
      relocatedPaths,
      error: `relocate_local_attachments_failed:${String(err?.message || err)}`,
    };
  }
}

/**
 * Clean up ONLY the exact worktree directory and temporary branch explicitly
 * owned by `expectedGeneration`. Verifies ownership generation, registered path,
 * AND actual current Git branch (`git symbolic-ref --short HEAD === wt.branch`)
 * before deletion — refusing deletion on branch drift! NEVER runs repo-wide `git worktree prune`!
 */
export async function cleanupOwnedStudioWorktree(
  wt: OwnedStudioWorktree,
  opts: { expectedGeneration: string; deleteBranch?: boolean },
): Promise<OwnedWorktreeCleanupResult> {
  return withRepoWorktreeLock(wt.sourceRepo, () => cleanupOwnedLocked(wt, opts));
}

async function cleanupOwnedLocked(
  wt: OwnedStudioWorktree,
  opts: { expectedGeneration: string; deleteBranch?: boolean },
): Promise<OwnedWorktreeCleanupResult> {
  const errors: string[] = [];
  if (wt.ownerGeneration !== opts.expectedGeneration) {
    return {
      ok: false,
      worktreeRemoved: false,
      branchDeleted: false,
      errors: [`ownership_mismatch: expected=${opts.expectedGeneration} actual=${wt.ownerGeneration}`],
    };
  }

  let worktreeRemoved = false;
  let branchDeleted = false;

  const listRes = await runGitCapture(wt.sourceRepo, ["worktree", "list", "--porcelain"]);
  const targetReal = realpathSafe(wt.worktreePath);
  const sourceReal = realpathSafe(wt.sourceRepo);
  if (targetReal === sourceReal) {
    return {
      ok: false,
      worktreeRemoved: false,
      branchDeleted: false,
      errors: ["refusing_to_remove_source_repo"],
    };
  }

  let registered = false;
  if (listRes.ok) {
    for (const line of listRes.stdout.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        const listedPath = line.slice("worktree ".length).trim();
        if (realpathSafe(listedPath) === targetReal) {
          registered = true;
          break;
        }
      }
    }
  }

  // P0-4: Verify actual checked-out branch inside the live worktree matches `wt.branch`!
  // If the branch drifted (switched branch / detached HEAD), REFUSE deletion and preserve!
  if (existsSync(wt.worktreePath)) {
    const branchRes = await runGitCapture(wt.worktreePath, ["symbolic-ref", "--short", "HEAD"]);
    const actualBranch = branchRes.ok ? branchRes.stdout.trim() : "(detached)";
    if (!branchRes.ok || actualBranch !== wt.branch) {
      return {
        ok: false,
        worktreeRemoved: false,
        branchDeleted: false,
        errors: [`branch_drift: expected=${wt.branch} actual=${actualBranch}`],
      };
    }
  }

  if (registered) {
    const rmRes = await runGitCapture(wt.sourceRepo, ["worktree", "remove", "--force", "--", wt.worktreePath]);
    if (rmRes.ok && !existsSync(wt.worktreePath)) {
      worktreeRemoved = true;
    } else {
      errors.push(`worktree_remove_failed: ${rmRes.stderr.trim() || "still_exists"}`);
    }
  } else if (!existsSync(wt.worktreePath)) {
    worktreeRemoved = true;
  } else {
    // Only remove the exact generation-stamped path if it is unlinked from git worktree metadata.
    const genTag = wt.ownerGeneration.replace(/[^a-z0-9]/gi, "").slice(0, 6);
    if (genTag && wt.worktreePath.includes(`-g${genTag}-`)) {
      try {
        rmSync(wt.worktreePath, { recursive: true, force: true });
        worktreeRemoved = !existsSync(wt.worktreePath);
      } catch (e: any) {
        errors.push(`owned_dir_rm_failed: ${String(e?.message || e)}`);
      }
    } else {
      errors.push("unregistered_worktree_without_generation_marker");
    }
  }

  if (opts.deleteBranch === false) {
    branchDeleted = true;
  } else {
    const brRes = await runGitCapture(wt.sourceRepo, ["branch", "-D", "--", wt.branch]);
    if (brRes.ok) {
      branchDeleted = true;
    } else {
      const check = await runGitCapture(wt.sourceRepo, ["show-ref", "--verify", "--quiet", `refs/heads/${wt.branch}`]);
      if (!check.ok) {
        branchDeleted = true;
      } else {
        errors.push(`branch_delete_failed: ${brRes.stderr.trim() || wt.branch}`);
      }
    }
  }

  return {
    ok: worktreeRemoved && branchDeleted && errors.length === 0,
    worktreeRemoved,
    branchDeleted,
    errors,
  };
}

// ── P0-3: Graceful Drain Helper (Promise.allSettled, never cut short) ───────

/**
 * Drain in-flight dispatches cleanly during node shutdown/restart:
 * 1. Immediately stops accepting new dispatches;
 * 2. Awaits EVERY in-flight promise via `Promise.allSettled` in a loop (so a
 *    single rejected dispatch NEVER terminates draining prematurely!) up to `hardCapMs`.
 */
export async function drainStudioDispatches(params: {
  stopAccepting: () => void;
  getPending: () => Iterable<Promise<unknown>>;
  hardCapMs?: number;
}): Promise<{ drained: boolean; elapsedMs: number; settledCount: number; rejectedCount: number }> {
  params.stopAccepting();
  const hardCapMs = params.hardCapMs ?? 60_000;
  const startedAt = Date.now();
  const observed = new Set<Promise<unknown>>();
  let settledCount = 0;
  let rejectedCount = 0;

  while (true) {
    const batch = [...params.getPending()].filter((p) => !observed.has(p));
    if (batch.length === 0) {
      return {
        drained: true,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        settledCount,
        rejectedCount,
      };
    }
    for (const p of batch) observed.add(p);

    const remainingMs = hardCapMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      return {
        drained: false,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        settledCount,
        rejectedCount,
      };
    }

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const results = await Promise.race([
      Promise.allSettled(batch),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, remainingMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut || results === null) {
      return {
        drained: false,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        settledCount,
        rejectedCount,
      };
    }
    for (const r of results) {
      settledCount++;
      if (r.status === "rejected") rejectedCount++;
    }
  }
}

// ── Verifier Contract (P0-5: Independent Session + Concrete Evidence) ───────

export interface VerifierEvidence {
  diffChecked: boolean;
  testsRun: string[];
  testsPassed?: boolean;
  acceptanceChecked: string[];
  changedFilesVerified?: string[];
}

export interface VerifierInspectionInput {
  taskId: string;
  slot: number;
  round: number;
  /** Isolated read-only non-git snapshot directory (NEVER the live writable worktree). */
  workDir: string;
  /** Read-only ACP permission policy enforced on the verifier runtime. */
  readOnlyPermissions: AcpPermissionPolicy;
  /** Credential-free environment for spawning the verifier runtime. */
  readOnlyEnv: NodeJS.ProcessEnv;
  taskPrompt: string;
  workerReply: string;
  workerSessionId?: string;
  acceptanceCriteria?: readonly string[];
  ledger: RenderedSlotLedger;
  evidence: WorktreeEvidenceSnapshot;
  knownSecrets?: readonly (string | undefined | null)[];
  signal?: AbortSignal;
}

export interface VerifierVerdict {
  passed: boolean;
  issues: string[];
  summary: string;
  sessionId?: string;
  evidence?: VerifierEvidence;
}

export interface OwnerSteerInput {
  taskId: string;
  inboxId?: string;
  from: string;
  prompt: string;
  activePrimaryTaskId: string;
  activePrimaryDeliveryId?: string;
  activePrimaryDeliveryToken?: string;
  activePrimarySessionId?: string;
  ledger: RenderedSlotLedger;
  signal?: AbortSignal;
}

export type OwnerSteerResult =
  | {
      steered: true;
      confirmedAtMs: number;
      replyText: string;
      failed?: boolean;
      sessionId?: string;
    }
  | {
      steered: false;
      reason: string;
    };

export interface WorkerExecutionInput {
  /** Per delivery. Never shared with the verifier or another slot. */
  workerEvidence?: TaskRuntimeEvidenceReporter;
  /** Resolved local inputs for this delivery only, never copied to the ledger or verifier. */
  imagePaths?: readonly string[];
  taskId: string;
  inboxId?: string;
  deliveryId: string;
  from: string;
  slot: number;
  lane: "owner_priority" | "parallel_write";
  workDir: string;
  ephemeralWorktree: boolean;
  branch: string;
  scopes: readonly string[];
  prompt: string;
  ledger: RenderedSlotLedger;
  repairRound: number;
  verifierIssues?: readonly string[];
  previousDraft?: string;
  signal?: AbortSignal;
  /** Called by runtime once the primary session turn is genuinely active and steer-bindable. */
  onPrimaryTurnBound?: (info: { sessionId?: string }) => void;
}

export interface WorkerExecutionResult {
  replyText: string;
  failed?: boolean;
  sessionId?: string;
}

export interface ReadOnlyConsultInput {
  slot: number;
  taskId: string;
  inboxId?: string;
  deliveryId: string;
  from: string;
  /** Isolated read-only non-git snapshot directory. */
  workDir: string;
  readOnlyPermissions: AcpPermissionPolicy;
  readOnlyEnv: NodeJS.ProcessEnv;
  prompt: string;
  ledger: RenderedSlotLedger;
  signal: AbortSignal;
}

export interface StudioVerificationReport {
  enabled: boolean;
  passed: boolean;
  rounds: number;
  repairedIssues: string[];
  unresolvedIssues: string[];
  verifierSessionIds: string[];
}

export interface StudioTaskRequest {
  /** Per delivery. Never shared with the verifier or another slot. */
  workerEvidence?: TaskRuntimeEvidenceReporter;
  imagePaths?: readonly string[];
  files?: ParallelInputs["files"];
  /** Unverified attachments / explicit /main requests stay on the persistent session even after queuing. */
  primaryOnly?: boolean;
  taskId: string;
  inboxId?: string;
  /** Per-delivery execution token correlating exact `UserStoppedTurn` receipt for internal owner-steer handoff. */
  deliveryToken?: string;
  from: string;
  text: string;
  message?: InboxDispatchMessage;
  /** True ONLY when Hub-authenticated sender is verified as this node's owner. */
  authenticatedNodeOwner?: boolean;
  /** Hub `/health` capability flag for `isTrustedInboundLocalOwnerMessage` when `message` is supplied. */
  hubSupportsSenderIsNodeOwner?: boolean;
  /** True for authenticated Dashboard user traffic (may be non-owner). */
  interactiveDashboardTask?: boolean;
  /** True for terminal peer reply deliveries (`replyExpected === false`), exempt from 8/2 ordinary peer cap. */
  terminalReply?: boolean;
  readOnly?: boolean;
  scopes?: readonly string[];
  branchLock?: string;
  acceptanceCriteria?: readonly string[];
  meta?: Record<string, unknown> | null;
  queueBudgetMs?: number;
  onQueueReceipt?: (receipt: StudioQueueReceipt) => void | Promise<void>;
  onStage?: (update: RemoteTaskStageUpdate) => void;
  signal?: AbortSignal;
}

export interface StudioTaskOutcome {
  taskId: string;
  lane: StudioLane;
  workerSlot: number | null;
  steered?: boolean;
  steerConfirmMs?: number;
  queued: boolean;
  queueWaitMs: number;
  waitReason?: StudioWaitReason;
  replyText: string;
  failed: boolean;
  /** True when this delivery was explicitly cancelled/stopped by user interrupt or stop. */
  cancelled?: boolean;
  /** True when this Slot 1 delivery was superseded by a verified owner-steer follow-up. */
  supersededByOwnerSteer?: boolean;
  /** Original cancellation error (`AcpTurnCancelledError` / `AbortError`) preserved for upstream `UserStoppedTurn`. */
  cancelledError?: unknown;
  skipped?: boolean;
  /** True when the task was refused or studio was closed before durable acceptance (must NOT ACK terminal replies). */
  notAccepted?: boolean;
  /** True when Hub already granted start before local close/abort (never report `not_started`). */
  grantedBeforeCancel?: boolean;
  /** True when failure is a pre-start queue refusal/timeout/early-close eligible for Hub retry/transfer. */
  preStartFailure?: boolean;
  worktreeBranch?: string;
  handoffManifestPath?: string;
  preservedWorktreePath?: string;
  cleanupAlert?: string;
  ledgerBytesInjected?: number;
  verification?: StudioVerificationReport;
}

export interface MultiSessionStudioOptions {
  /** A new message is an independent job, never an implicit request to cancel the owner. */
  independentTasks?: boolean;
  nodeAlias: string;
  nodeId?: string | null;
  networkId?: () => string;
  /** Stable per-process generation ID bound into start grants & worktree ownership. */
  processGeneration?: string;
  sourceDir: string;
  /** Optional parent directory outside `sourceDir` for Slot 2+ temporary git worktrees. */
  worktreeParentDir?: string;
  /** Optional durable directory for Slot 2+ handoff bundles/patches/untracked manifests before cleanup. */
  handoffBaseDir?: string;
  /** Optional parent directory for temporary read-only non-git inspection snapshots. */
  readOnlySnapshotParentDir?: string;
  baseBranch?: string;
  workdirEnv?: WorkdirEnv;
  config: MultiSessionStudioConfig;
  knownSecrets?: readonly (string | undefined | null)[];
  /** Override 90s consult timeout (test seam). */
  readOnlyConsultTimeoutMs?: number;
  /** Max time to wait for a cancelled consult runner to exit cleanly before returning. */
  consultCancelGraceMs?: number;
  /** Execute on Slot 1 (primary long-lived session in `sourceDir`). */
  runPrimaryWorker: (input: WorkerExecutionInput) => Promise<WorkerExecutionResult>;
  /** Optional real runtime steer handler for Hub-verified owner when Slot 1 has an active turn. */
  steerActivePrimary?: (input: OwnerSteerInput) => Promise<OwnerSteerResult>;
  /** Execute on Slot 2..N in an isolated `git worktree` using a fresh short session. */
  runEphemeralWorker: (input: WorkerExecutionInput) => Promise<WorkerExecutionResult>;
  /** Execute a fresh read-only Verifier short session (required when `enableVerifierGate: true`). */
  runVerifier?: (input: VerifierInspectionInput) => Promise<VerifierVerdict>;
  /** Execute a 90s read-only consultation short session on `readonly_fast` lane. */
  runReadOnlyConsult?: (input: ReadOnlyConsultInput) => Promise<{ replyText: string; sessionId?: string }>;
  /** Optional custom handoff hook (e.g. upload outbound attachments from Slot 2 worktree) executed BEFORE cleanup. */
  handoffWorktreeDeliverables?: (input: WorktreeHandoffInput) => Promise<WorktreeHandoffResult>;
  /** Optional alert sink for partial worktree creation or cleanup failures (never silently swallowed). */
  onCleanupAlert?: (alert: { taskId: string; slot: number; phase: "prepare" | "handoff" | "cleanup"; detail: string }) => void;
  /** Optional Hub task lookup enabling `#6504` `/进度 <taskId>` / `/anet-status <taskId>` fast queries. */
  lookupHubTask?: (taskId: string) => Promise<Parameters<typeof readProgress>[0]["query"]>;
  /** Optional `#6502` Hub start-grant check receiving full `(networkId, nodeId, taskId, inboxId, ticket, processGeneration)` binding. */
  shouldStartQueued?: (binding: StartGrantBinding) => Promise<QueueDecision>;
}

interface WaitingQueueEntry {
  taskId: string;
  inboxId?: string;
  from: string;
  ticket: string;
  terminalReply?: boolean;
  followUpAnswer?: boolean;
  interactiveDashboardTask?: boolean;
  submissionAttempted?: boolean;
  request: StudioTaskRequest;
  locks: TaskScopeLockSet;
  enqueuedAt: number;
  budgetMs: number;
  hardDeadlineAt: number;
  waitReason: StudioWaitReason;
  conflictingSlot?: number;
  phase: "queued" | "checking" | "granted" | "settled";
  /** True once a guarded `/queue/claim` was attempted and may have succeeded on Hub (persists across re-queue!). */
  grantPendingConfirmation?: boolean;
  lastClaimBinding?: StartGrantBinding;
  timedOut: boolean;
  aborted: boolean;
  reservedSlot?: number;
  queueWatch?: ReturnType<typeof watchCodexQueue>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  abortCleanup?: () => void;
  resolve: (outcome: StudioTaskOutcome) => void;
  reject: (err: unknown) => void;
}

/**
 * Adapter turning `SideThreadService` (#side-thread) into an automatically purged
 * ephemeral short-session runner for Slot 2+ workers and Verifier Gate checks.
 */
export function createSideThreadEphemeralRunner(opts: {
  service: SideThreadService;
  nodeId: string;
  sourceThreadId: string;
  anchorTurnId: string;
  timeoutMs?: number;
}) {
  return async function runShortSideThread(
    prompt: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; sideThreadId: string }> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("ephemeral side-thread aborted");
    }
    const reqKey = `studio-${randomUUID()}`;
    const created = await opts.service.create({
      requestKey: reqKey,
      nodeId: opts.nodeId,
      sourceThreadId: opts.sourceThreadId,
      boundary: { kind: "through", turnId: opts.anchorTurnId },
    });
    const deadline = Date.now() + (opts.timeoutMs ?? MULTI_SESSION_READONLY_TIMEOUT_MS);
    try {
      const started = await opts.service.startAttempt({
        sideThreadId: created.id,
        requestKey: `${reqKey}-attempt`,
        prompt,
      });
      let current = started;
      while (current.state === "starting" || current.state === "running") {
        if (signal?.aborted) {
          await opts.service.cancel(created.id).catch(() => {});
          throw signal.reason instanceof Error ? signal.reason : new Error("ephemeral side-thread aborted");
        }
        if (Date.now() >= deadline) {
          await opts.service.cancel(created.id).catch(() => {});
          throw new Error("ephemeral side-thread timed out");
        }
        await new Promise((r) => setTimeout(r, 5));
        const rec = opts.service.get(created.id);
        const found = rec?.attempts.find((a) => a.id === started.id);
        if (!found) break;
        current = found;
      }
      if (current.state !== "completed") {
        throw new Error(current.error || `ephemeral side-thread ended in state=${current.state}`);
      }
      return { text: current.result ?? "", sideThreadId: created.id };
    } finally {
      if (opts.service.get(created.id)?.activeAttemptId) {
        await opts.service.cancel(created.id).catch(() => {});
      }
      await opts.service.archive(created.id).catch(() => {});
      await opts.service.purge(created.id).catch(() => {});
    }
  };
}

export interface AcpPrimarySteerHandlerOptions {
  /**
   * Optional cancel hook allowing `cli.ts` to run `cancelActiveAcpTurn` inside the exact
   * superseded delivery's `UserStoppedTurn.interrupt(..., "owner_steer")` receipt so `processTask`
   * settles the superseded turn cleanly as `interrupted` (`failed=false`) instead of a runtime error.
   */
  cancelPrimaryTurn?: (target: {
    taskId: string;
    deliveryId?: string;
    deliveryToken?: string;
    slot: 1;
  }) => Promise<{ ok: boolean; interrupted?: boolean; reason?: string }> | { ok: boolean; interrupted?: boolean; reason?: string };
  /**
   * Execute the verified owner's follow-up prompt on the same primary session right after the
   * previous primary turn yields. Invoke `onSubmitted()` when the follow-up prompt is ACTUALLY
   * submitted to the runtime so `confirmedAtMs` measures real turn-handoff latency (never fake 0ms!).
   */
  runSteeredFollowUp: (input: OwnerSteerInput & { sessionId: string; onSubmitted: () => void }) => Promise<{
    replyText: string;
    failed?: boolean;
    sessionId?: string;
  }>;
}

/**
 * P0-2: Real ACP active-turn steer handler wired into `cli.ts`.
 *
 * Verifies a live Slot 1 ACP turn in `active-turn.ts`, cooperatively sends a
 * single `session/cancel` notification to yield the in-flight primary turn,
 * and measures `confirmedAtMs` when the verified owner's follow-up is ACTUALLY
 * submitted to the runtime (after the cancelled turn yields — never fake 0-1ms!).
 */
export function createAcpPrimarySteerHandler(
  opts: AcpPrimarySteerHandlerOptions,
): (input: OwnerSteerInput) => Promise<OwnerSteerResult> {
  return async (input: OwnerSteerInput): Promise<OwnerSteerResult> => {
    const activeTurn =
      getActiveAcpTurn({ taskId: input.activePrimaryTaskId, slot: 1 }) ??
      getActiveAcpTurn({ slot: 1 });
    if (!activeTurn) {
      return { steered: false, reason: "no_active_primary_acp_turn" };
    }
    if (input.activePrimarySessionId && activeTurn.sessionId !== input.activePrimarySessionId) {
      return { steered: false, reason: "active_primary_session_mismatch" };
    }
    const targetTaskId = activeTurn.taskId ?? input.activePrimaryTaskId;
    const cancelRes = opts.cancelPrimaryTurn
      ? await opts.cancelPrimaryTurn({
          taskId: targetTaskId,
          deliveryId: input.activePrimaryDeliveryId,
          deliveryToken: input.activePrimaryDeliveryToken,
          slot: 1,
        })
      : cancelActiveAcpTurn({ taskId: targetTaskId, slot: 1 }, "interrupt");
    if (!cancelRes.ok) {
      return { steered: false, reason: cancelRes.reason ?? "cancel_failed" };
    }
    let submittedAtMs: number | null = null;
    const res = await opts.runSteeredFollowUp({
      ...input,
      sessionId: activeTurn.sessionId,
      onSubmitted: () => {
        if (submittedAtMs === null) submittedAtMs = Date.now();
      },
    });
    const confirmedAtMs = submittedAtMs ?? Date.now();
    return {
      steered: true,
      confirmedAtMs,
      replyText: res.replyText,
      failed: res.failed === true,
      sessionId: res.sessionId ?? activeTurn.sessionId,
    };
  };
}

function defaultVerifierPrompt(input: VerifierInspectionInput): string {
  const secrets = input.knownSecrets ?? [];
  // P0-5: STRICTLY redact FIRST, THEN truncate to byte cap so secrets straddling
  // 2048/8192 byte boundaries NEVER leave raw prefixes behind!
  const scrub = (s: string, cap: number) => truncateUtf8ToBytes(redactStudioText(s, secrets), cap);
  const checklist = input.acceptanceCriteria?.length
    ? input.acceptanceCriteria.map((c, i) => `${i + 1}. ${scrub(c, 256)}`).join("\n")
    : "(verify task prompt completion, zero regressions, and clean baseline-to-artifact diff)";
  const changedList = input.evidence.changedFiles.length
    ? input.evidence.changedFiles.map((f) => scrub(f, 256)).join(", ")
    : "(none)";
  return [
    input.ledger.text,
    "",
    `[Independent Read-Only Verifier Gate | round=${input.round}]`,
    "Inspect the worker draft and baseline-to-artifact diff below strictly in READ-ONLY mode (zero file writes, zero external side effects).",
    `Acceptance Checklist:\n${checklist}`,
    `Changed Files:\n${scrub(changedList, 2_048)}`,
    `Git Status:\n${scrub(input.evidence.statusPorcelain || "(clean)", 2_048)}`,
    `Git Diff Stat:\n${scrub(input.evidence.diffStat || "(no diff against baseline)", 2_048)}`,
    `Baseline-to-Artifact Diff Excerpt:\n${scrub(input.evidence.baselineToArtifactDiff || input.evidence.diffPatchExcerpt || "(empty)", 8_192)}`,
    `Task Prompt:\n${scrub(input.taskPrompt, 2_048)}`,
    `Worker Draft Reply:\n${scrub(input.workerReply, 2_048)}`,
    "",
    'Respond STRICTLY with JSON (missing/empty evidence fails closed): {"passed": boolean, "issues": string[], "summary": string, "evidence": {"diff_checked": true, "tests_run": string[], "tests_passed": true, "changed_files_verified": string[], "acceptance_checked": string[]}}',
  ].join("\n");
}

function normalizeEvidenceList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim());
}

function hasSufficientVerifierEvidence(ev: VerifierEvidence | undefined): boolean {
  if (!ev) return false;
  if (ev.diffChecked !== true) return false;
  if (ev.testsPassed === false) return false;
  // P0-5: Empty tests_run with generic acceptance_checked (e.g. ["review"]) MUST fail closed!
  return ev.testsRun.length > 0;
}

/**
 * Strictly parse structured verifier JSON output.
 * Fail-closed: `passed: true` is ONLY accepted when `issues` is empty AND
 * `evidence.diff_checked === true` AND `evidence.tests_passed !== false` AND
 * non-empty concrete `evidence.tests_run` is reported!
 */
export function parseVerifierJsonReply(raw: string): VerifierVerdict {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)?.[1]?.trim() ?? trimmed;
  if (!fenced.startsWith("{") || !fenced.endsWith("}")) {
    return {
      passed: false,
      issues: ["verifier_format_invalid: response must be strict JSON object"],
      summary: "unparseable verifier response",
    };
  }
  try {
    const parsed = JSON.parse(fenced) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.passed !== "boolean") {
      return {
        passed: false,
        issues: ["verifier_format_invalid: missing boolean passed field"],
        summary: "invalid verifier verdict",
      };
    }
    const issues = normalizeEvidenceList(parsed.issues);
    const summary = typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim()
      : parsed.passed
        ? "verifier approved"
        : (issues[0] ?? "verifier rejected draft");

    const rawEv = parsed.evidence && typeof parsed.evidence === "object" && !Array.isArray(parsed.evidence)
      ? (parsed.evidence as Record<string, unknown>)
      : null;
    const rawTestsPassed = rawEv ? (rawEv.tests_passed ?? rawEv.testsPassed) : undefined;
    const changedFilesVerified = rawEv
      ? normalizeEvidenceList(rawEv.changed_files_verified ?? rawEv.changedFilesVerified)
      : [];
    const evidence: VerifierEvidence | undefined = rawEv
      ? {
          diffChecked: rawEv.diff_checked === true || rawEv.diffChecked === true,
          testsRun: normalizeEvidenceList(rawEv.tests_run ?? rawEv.testsRun ?? rawEv.checks),
          ...(typeof rawTestsPassed === "boolean" ? { testsPassed: rawTestsPassed } : {}),
          acceptanceChecked: normalizeEvidenceList(rawEv.acceptance_checked ?? rawEv.acceptanceChecked),
          ...(changedFilesVerified.length > 0 ? { changedFilesVerified } : {}),
        }
      : undefined;

    if (parsed.passed) {
      if (issues.length > 0) {
        return {
          passed: false,
          issues,
          summary,
          ...(evidence ? { evidence } : {}),
        };
      }
      if (!hasSufficientVerifierEvidence(evidence)) {
        return {
          passed: false,
          issues: ["verifier_insufficient_evidence: passed=true requires diff_checked=true, tests_passed!=false, and non-empty concrete tests_run"],
          summary: "verifier rejected: insufficient evidence",
          ...(evidence ? { evidence } : {}),
        };
      }
      return {
        passed: true,
        issues: [],
        summary,
        evidence,
      };
    }

    return {
      passed: false,
      issues: issues.length > 0 ? issues : [summary],
      summary,
      ...(evidence ? { evidence } : {}),
    };
  } catch {
    return {
      passed: false,
      issues: ["verifier_format_invalid: JSON parse failed"],
      summary: "unparseable verifier response",
    };
  }
}

export { defaultVerifierPrompt };

export class MultiSessionStudio {
  private scrubFailure(detail: string): string {
    return redactStudioText(detail, this.opts.knownSecrets ?? []);
  }

  readonly processGeneration: string;
  private readonly ledger: ActiveSlotLedger;
  private readonly activeLocks = new Map<number, TaskScopeLockSet>();
  /** Exact `deliveryId` of the `executeOnClaimedSlot` worker currently owning `activeLocks.get(slot)`. */
  private readonly activeLockDeliveryId = new Map<number, string>();
  private readonly activeSlotOwnerTaskId = new Map<number, string>();
  /** Current whiteboard (`ledger`) holder & monotonic generation per slot (prevents reverse-order leak or clobber). */
  private readonly slotLedgerOwner = new Map<number, { deliveryId: string; generation: number }>();
  private slotLedgerGeneration = 0;
  /**
   * Owner-steer Slot 1 scope/branch locks held from SYNCHRONOUSLY BEFORE ANY `await`
   * all the way through steer execution + Verifier Gate until `F`'s `finally`.
   * Kept completely separate from `activeLocks.get(1)` so `A`'s lock in `activeLocks.get(1)`
   * is NEVER overwritten or cleared until `A` itself actually exits!
   */
  private readonly activeSteerLocks = new Map<string, { slot: 1; taskId: string; lock: TaskScopeLockSet }>();
  /**
   * Exclusive owner-steer succession claim keyed by the superseded Slot 1 turn's exact
   * `deliveryId` (`A.deliveryId -> F.steerResId`). At most ONE owner follow-up `F` may claim
   * succession over a given active Slot 1 turn `A`; any subsequent `G` must queue normally!
   */
  private readonly claimedSteerSuccessors = new Map<string, string>();
  /** Exact deliveryIds superseded by verified owner steer (used to distinguish owner steer from generic stop). */
  private readonly supersededByOwnerSteerDeliveries = new Set<string>();
  private readonly waitingQueue: WaitingQueueEntry[] = [];
  private readonly queueTurns = new QueueTurns();
  private readonly activeConsultControllers = new Set<AbortController>();
  private readonly inFlightChecks = new Set<WaitingQueueEntry>();
  private activePrimarySteerTarget: {
    taskId: string;
    deliveryId: string;
    deliveryToken?: string;
    sessionId?: string;
    scopes: string[];
    branch: string;
    locks: TaskScopeLockSet;
  } | null = null;
  private checkingEntry?: WaitingQueueEntry;
  private drainingQueue = false;
  private drainDirty = false;
  private queueDeferTimer?: ReturnType<typeof setTimeout>;
  private acceptingNew = true;
  private closed = false;
  private maxObservedLedgerBytes = 0;
  private writeLimit: number;

  constructor(private readonly opts: MultiSessionStudioOptions) {
    this.processGeneration = opts.processGeneration ?? randomUUID();
    this.writeLimit = opts.config.enabled
      ? clampInt(opts.config.maxWriteWorkers, 1, MULTI_SESSION_HARD_MAX_WRITE_WORKERS, MULTI_SESSION_DEFAULT_MAX_WRITE_WORKERS) : 1;
    const cappedBytes = Math.min(
      MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
      Math.max(MULTI_SESSION_MIN_LEDGER_BYTES, opts.config.maxLedgerBytes),
    );
    this.ledger = new ActiveSlotLedger(cappedBytes, opts.knownSecrets ?? []);
  }

  getActiveSlots(): ActiveSlotSnapshot[] {
    return this.ledger.list();
  }

  getWriteLimit(): number {
    return this.writeLimit;
  }

  /** Resize the live pool, preserving the primary thread, reservations, and queue tickets. */
  resizeWriteLimit(limit: number): void {
    if (!this.opts.config.enabled || !Number.isInteger(limit) || limit < 2 || limit > MULTI_SESSION_HARD_MAX_WRITE_WORKERS) {
      throw new RangeError("invalid parallel limit");
    }
    const previous = this.writeLimit;
    this.writeLimit = limit;
    if (limit > previous) void this.drainWaitingQueue();
  }

  getWaitingCount(): number {
    return this.waitingQueue.length;
  }

  getMaxObservedLedgerBytes(): number {
    return this.maxObservedLedgerBytes;
  }

  /** Stop accepting new admissions (used before graceful drain). */
  stopAcceptingNew(): void {
    this.acceptingNew = false;
  }

  renderLedgerSnapshot(role: "worker" | "verifier" | "readonly_consult" = "worker", targetSlot?: number): RenderedSlotLedger {
    const rendered = this.ledger.render({ role, targetSlot }, this.opts.independentTasks);
    if (rendered.byteLength > this.maxObservedLedgerBytes) {
      this.maxObservedLedgerBytes = rendered.byteLength;
    }
    return rendered;
  }

  private emitStructuredNotStarted(
    entry: WaitingQueueEntry,
    preferredReason: WireQueueNotStartedReason,
    opts?: { earlyClose?: boolean },
  ): { reason: WireQueueNotStartedReason; replyText: string } {
    const elapsedMs = Math.max(0, Date.now() - entry.enqueuedAt);
    // Align strictly with unmodified `server/src/task-queue-receipt.ts` (H 40-42):
    // `reason: "timeout"` requires `elapsed_ms + 1000 >= budget_ms`; early close/abort
    // before the budget uses non-empty valid `reason: "queue_full"` so Hub accepts it!
    const effectiveReason: WireQueueNotStartedReason =
      preferredReason === "timeout" && elapsedMs + 1000 < entry.budgetMs
        ? "queue_full"
        : preferredReason;
    const wireElapsed =
      effectiveReason === "timeout" ? Math.max(elapsedMs, entry.budgetMs) : elapsedMs;

    entry.queueWatch?.close();
    if (entry.request.onQueueReceipt) {
      try {
        void Promise.resolve(
          entry.request.onQueueReceipt({
            version: 1,
            ticket: entry.ticket,
            phase: "not_started",
            elapsed_ms: wireElapsed,
            budget_ms: entry.budgetMs,
            reason: effectiveReason,
            lane: "waiting_queue",
            worker_slot: null,
            subphase: "failed",
            wait_reason: entry.waitReason,
            ...(entry.conflictingSlot !== undefined ? { conflicting_slot: entry.conflictingSlot } : {}),
          }),
        ).catch(() => {});
      } catch {
        /* receipt reporting must never throw during settlement */
      }
    }
    return {
      reason: effectiveReason,
      replyText: formatStudioNotStartedFailureText(entry.taskId, effectiveReason, entry.budgetMs, opts),
    };
  }

  /**
   * P0-1: Settle a waiting entry whose guarded `/queue/claim` was previously attempted
   * (`grantPendingConfirmation === true`) and therefore may already be at Hub `phase_no = 4`.
   * Reconciles ONCE with the original ticket and NEVER emits `not_started` (which would
   * collide with Hub `409 delivery_claimed`) and NEVER turns an expired/uncertain claim
   * into silent `skipped`!
   */
  private async settlePendingGrantExit(
    entry: WaitingQueueEntry,
    trigger: "close" | "timeout" | "abort",
  ): Promise<void> {
    const waitMs = Math.max(0, Date.now() - entry.enqueuedAt);
    let reconciled: QueueDecision = "defer";
    if (this.opts.shouldStartQueued && entry.lastClaimBinding) {
      try {
        reconciled = await this.opts.shouldStartQueued({ ...entry.lastClaimBinding, reconcile: true });
      } catch {
        reconciled = "defer";
      }
    }
    entry.queueWatch?.close();
    if (reconciled === false) {
      entry.resolve({
        taskId: entry.taskId,
        lane: "waiting_queue",
        workerSlot: null,
        queued: true,
        queueWaitMs: waitMs,
        waitReason: entry.waitReason,
        replyText: "",
        failed: false,
        skipped: true,
      });
      return;
    }
    entry.resolve({
      taskId: entry.taskId,
      lane: "waiting_queue",
      workerSlot: null,
      queued: true,
      queueWaitMs: waitMs,
      waitReason: entry.waitReason,
      grantedBeforeCancel: true,
      notAccepted: true,
      replyText:
        reconciled === true
          ? `任务 ${entry.taskId} 在 Hub 已获开工许可，因${trigger === "timeout" ? "等待超时" : "节点关闭或请求取消"}已终态结算`
          : `任务 ${entry.taskId} 开工许可确认状态未明（可能已在 Hub 获批），为防止状态分裂已终态失败结算`,
      failed: true,
    });
  }

  async close(): Promise<void> {
    this.acceptingNew = false;
    this.closed = true;
    if (this.queueDeferTimer) {
      clearTimeout(this.queueDeferTimer);
      this.queueDeferTimer = undefined;
    }
    // Abort all in-flight read-only consult sessions.
    for (const ac of this.activeConsultControllers) {
      try { ac.abort(new Error("studio_closed")); } catch {}
    }
    // Settle all waiting entries still in the queue (not currently mid-grant check).
    const drained = this.waitingQueue.splice(0, this.waitingQueue.length);
    const pendingReconciles: Promise<void>[] = [];
    for (const entry of drained) {
      if (entry.phase !== "queued") continue;
      entry.phase = "settled";
      if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
      entry.abortCleanup?.();
      if (entry.grantPendingConfirmation) {
        pendingReconciles.push(this.settlePendingGrantExit(entry, "close"));
        continue;
      }
      const { replyText } = this.emitStructuredNotStarted(entry, "queue_full", { earlyClose: true });
      entry.resolve({
        taskId: entry.taskId,
        lane: "waiting_queue",
        workerSlot: null,
        queued: true,
        queueWaitMs: Math.max(0, Date.now() - entry.enqueuedAt),
        waitReason: entry.waitReason,
        replyText,
        failed: true,
        preStartFailure: true,
        notAccepted: true,
      });
    }
    if (pendingReconciles.length > 0) {
      await Promise.allSettled(pendingReconciles);
    }
  }

  private resolveVerifiedOwner(req: StudioTaskRequest): boolean {
    if (req.authenticatedNodeOwner === true) return true;
    if (req.authenticatedNodeOwner === false) return false;
    if (req.message) {
      return isTrustedInboundLocalOwnerMessage(req.message, req.hubSupportsSenderIsNodeOwner === true);
    }
    return false;
  }

  async dispatch(req: StudioTaskRequest): Promise<StudioTaskOutcome> {
    if (this.closed || !this.acceptingNew) {
      return {
        taskId: req.taskId,
        lane: "waiting_queue",
        workerSlot: null,
        queued: false,
        queueWaitMs: 0,
        replyText: formatStudioNotStartedFailureText(req.taskId, "queue_full", req.queueBudgetMs ?? MULTI_SESSION_DEFAULT_QUEUE_BUDGET_MS),
        failed: true,
        notAccepted: true,
        preStartFailure: true,
      };
    }

    const meta = req.meta ?? (req.message ? parseInboxDispatchMeta(req.message) : null);
    const verifiedOwner = this.resolveVerifiedOwner(req);
    const hasExplicitScopeOrBranch = Boolean(
      (Array.isArray(req.scopes) && req.scopes.length > 0) ||
      req.branchLock ||
      (meta && typeof meta === "object" && (meta.scope_locks || meta.module_scope || meta.target_branch || meta.branch_lock)) ||
      /\[scope:\s*[^\]]{1,240}\]/i.test(req.text || ""),
    );
    const locks = extractTaskScopeLocks({
      text: req.text,
      scopes: req.scopes,
      branchLock: req.branchLock,
      meta,
    });

    const consult = isReadOnlyConsultTask({ text: req.text, readOnly: req.readOnly, meta });
    const independent = this.opts.independentTasks === true;
    // Secondary jobs write to independent worktrees. Keep explicit scope, wildcard and
    // target branch exclusions. Consultations never acquire write permission.
    if (independent && !hasExplicitScopeOrBranch) {
      locks.scopes = ["delivery-" + createHash("sha256").update(req.taskId).digest("hex").slice(0, 24)];
    }
    // ── Lane 1: Verified Node Owner Active-Turn Steer (P0-2) ──
    // ONLY when:
    //  1) Hub-verified node owner,
    //  2) Slot 1 has a real active steer-bindable turn `A`,
    //  3) Runtime supplies a real `steerActivePrimary` callback,
    //  4) `A.deliveryId` has NOT already been claimed by an earlier owner follow-up `F`,
    //  5) Slot 1 has NO other in-flight owner-steer handoff / Verifier / repair / settlement, AND
    //  6) `F`'s scopes/branch do NOT conflict with ANY protected lock other than `A`'s own exact lock!
    if (
      verifiedOwner &&
      this.activePrimarySteerTarget &&
      (!independent || (!consult && meta?.target_task_id === this.activePrimarySteerTarget.taskId && meta?.steer === true)) &&
      this.opts.steerActivePrimary &&
      !this.claimedSteerSuccessors.has(this.activePrimarySteerTarget.deliveryId) &&
      this.activeSteerLocks.size === 0
    ) {
      const target = this.activePrimarySteerTarget;
      const effectiveSteerLocks: TaskScopeLockSet = hasExplicitScopeOrBranch
        ? locks
        : {
            scopes: target.scopes.length > 0 ? [...target.scopes] : ["*"],
            ...((locks.branchLock ?? target.locks.branchLock)
              ? { branchLock: locks.branchLock ?? target.locks.branchLock }
              : {}),
          };

      const hasSteerLockConflict = (selfReservationId?: string): boolean => {
        for (const entry of this.listAllProtectedLocks()) {
          // P0-2 (#90826): NEVER blanket-skip all `slot === 1` entries!
          // Exempt ONLY (a) this steer's own pre-reservation and (b) the EXACT Slot 1 turn `A`
          // being legally superseded (`source === "active" && slot === 1 && deliveryId === target.deliveryId`).
          if (entry.source === "steer" && selfReservationId && entry.reservationId === selfReservationId) {
            continue;
          }
          if (entry.source === "active" && entry.slot === 1 && entry.deliveryId === target.deliveryId) {
            continue;
          }
          if (hasScopeOrBranchConflict(entry.lock, effectiveSteerLocks).conflict) {
            return true;
          }
        }
        return false;
      };

      if (!hasSteerLockConflict()) {
        // P0-2 (#90824 ① & ②, #90826):
        // 1) Atomically bind EXCLUSIVE succession right on `target.deliveryId` AND reserve F's
        //    scope/branch lock in `activeSteerLocks` SYNCHRONOUSLY BEFORE ANY `await` (including
        //    `resolveGitHeadCommit`), so both same-tick `B(lib)` AND same-tick second owner
        //    follow-up `G(lib)` immediately see the lock/claim and queue instead of racing!
        // 2) NEVER overwrite or delete A's lock in `activeLocks.get(1)` — A's old lock
        //    (`docs` + branch) stays protected in `activeLocks.get(1)` until A's own
        //    `executeOnClaimedSlot` finally runs AFTER A has ACTUALLY exited!
        const steerResId = `steer-${req.taskId}-${randomUUID().slice(0, 8)}`;
        const steerStartedAt = Date.now();
        const steerBranch = effectiveSteerLocks.branchLock ?? target.branch ?? "primary";
        this.claimedSteerSuccessors.set(target.deliveryId, steerResId);
        this.activeSteerLocks.set(steerResId, {
          slot: 1,
          taskId: req.taskId,
          lock: effectiveSteerLocks,
        });

        let handedOffLedger = false;
        let steeredAccepted = false;
        let prevSlot1OwnerTask: string | undefined;
        let prevSlot1LedgerOwner: { deliveryId: string; generation: number } | undefined;
        let prevSlot1Ledger: ActiveSlotSnapshot | undefined;
        let renderedBytes = 0;

        try {
          const steerBaseCommit = await resolveGitHeadCommit(this.opts.sourceDir);

          // P0-2 (#90824 ①, #90826): Re-validate across `await` using EXACT delivery identity,
          // exclusive succession claim ownership, F's cancellation state, and strict conflict check.
          if (req.signal?.aborted) {
            const abortErr = req.signal.reason ?? new AcpTurnCancelledError("");
            return {
              taskId: req.taskId,
              lane: "owner_priority",
              workerSlot: null,
              queued: false,
              queueWaitMs: 0,
              cancelled: true,
              cancelledError: abortErr,
              replyText: "已按要求停止。",
              failed: false,
            };
          }

          const postAwaitConflict = hasSteerLockConflict(steerResId);
          const targetStillExact =
            !this.closed &&
            this.activePrimarySteerTarget !== null &&
            this.activePrimarySteerTarget.deliveryId === target.deliveryId &&
            this.activePrimarySteerTarget.taskId === target.taskId &&
            this.claimedSteerSuccessors.get(target.deliveryId) === steerResId;

          if (targetStillExact && !postAwaitConflict) {
            prevSlot1OwnerTask = this.activeSlotOwnerTaskId.get(1);
            prevSlot1LedgerOwner = this.slotLedgerOwner.get(1);
            prevSlot1Ledger = this.ledger.get(1);

            this.supersededByOwnerSteerDeliveries.add(target.deliveryId);
            this.activeSlotOwnerTaskId.set(1, req.taskId);
            this.slotLedgerOwner.set(1, {
              deliveryId: steerResId,
              generation: ++this.slotLedgerGeneration,
            });
            handedOffLedger = true;

            const aScopes = this.activeLocks.get(1)?.scopes ?? target.scopes;
            const combinedScopes = Array.from(new Set([...effectiveSteerLocks.scopes, ...aScopes]));
            this.ledger.upsert({
              slot: 1,
              lane: "owner_priority",
              taskId: req.taskId,
              from: req.from,
              summary: redactStudioText(req.text, this.opts.knownSecrets ?? []).slice(0, 120),
              scopes: combinedScopes,
              branch: steerBranch,
              workDir: this.opts.sourceDir,
              ephemeralWorktree: false,
              subphase: "running",
              startedAt: steerStartedAt,
            });

            const rendered = this.recordLedgerRender({
              role: "worker",
              targetSlot: 1,
              assignedScopes: combinedScopes,
              assignedBranch: steerBranch,
            });
            renderedBytes = rendered.byteLength;
            req.onStage?.({ stage: "thinking", detail: "主会话正在处理追问" });

            const res = await this.opts.steerActivePrimary({
              taskId: req.taskId,
              inboxId: req.inboxId,
              from: req.from,
              prompt: req.text,
              activePrimaryTaskId: target.taskId,
              activePrimaryDeliveryId: target.deliveryId,
              activePrimaryDeliveryToken: target.deliveryToken,
              activePrimarySessionId: target.sessionId,
              ledger: rendered,
              signal: req.signal,
            });
            if (res.steered) {
              steeredAccepted = true;
              let finalReply = res.replyText;
              let finalFailed = res.failed === true;
              let verificationReport: StudioVerificationReport | undefined;

              // P0-2: Steered owner writes on Slot 1 MUST also obey Verifier Gate when enabled!
              if (!finalFailed && this.opts.config.enableVerifierGate) {
                if (!this.opts.runVerifier) {
                  finalReply = "独立质检门（enableVerifierGate）已开启，但未配置 runVerifier 处理器。";
                  finalFailed = true;
                } else {
                  const verifierOutcome = await this.runVerifierGateLoop({
                    slot: 1,
                    lane: "owner_priority",
                    deliveryId: steerResId,
                    workDir: this.opts.sourceDir,
                    baseCommit: steerBaseCommit,
                    ephemeralWorktree: false,
                    branch: steerBranch,
                    locks: effectiveSteerLocks,
                    req,
                    initialWorkerReply: res.replyText,
                    initialWorkerSessionId: res.sessionId,
                    runWorker: this.opts.runPrimaryWorker,
                  });
                  finalReply = verifierOutcome.finalReply;
                  finalFailed = !verifierOutcome.report.passed;
                  verificationReport = verifierOutcome.report;
                }
              }

              return {
                taskId: req.taskId,
                lane: "owner_priority",
                workerSlot: 1,
                steered: true,
                steerConfirmMs: Math.max(0, res.confirmedAtMs - steerStartedAt),
                queued: false,
                queueWaitMs: 0,
                replyText: finalFailed ? this.scrubFailure(finalReply) : finalReply,
                failed: finalFailed,
                ledgerBytesInjected: renderedBytes,
                ...(verificationReport ? { verification: verificationReport } : {}),
              };
            }
          }
        } catch (err: any) {
          if (handedOffLedger) {
            steeredAccepted = true;
          }
          if (err instanceof AcpTurnCancelledError || isTurnAbort(err)) {
            return {
              taskId: req.taskId,
              lane: "owner_priority",
              workerSlot: handedOffLedger ? 1 : null,
              steered: handedOffLedger,
              queued: false,
              queueWaitMs: 0,
              cancelled: true,
              cancelledError: err,
              replyText:
                err instanceof AcpTurnCancelledError && (err.partialReplyText ?? "").trim()
                  ? `已按要求停止。\n\n停止前已产出：\n${(err.partialReplyText ?? "").trim()}`
                  : "已按要求停止。",
              failed: false,
              ...(renderedBytes ? { ledgerBytesInjected: renderedBytes } : {}),
            };
          }
          return {
            taskId: req.taskId,
            lane: "owner_priority",
            workerSlot: handedOffLedger ? 1 : null,
            steered: handedOffLedger,
            queued: false,
            queueWaitMs: 0,
            replyText: `owner steer 执行失败: ${this.scrubFailure(String(err?.message || err))}`,
            failed: true,
            ...(renderedBytes ? { ledgerBytesInjected: renderedBytes } : {}),
          };
        } finally {
          // Always revoke ONLY F's own steer lock; A's lock in `activeLocks.get(1)`
          // is NEVER touched here and stays strictly owned by A until A exits!
          this.activeSteerLocks.delete(steerResId);
          if (!steeredAccepted) {
            // Handoff aborted/declined before taking over A -> release ONLY F's own claim on A!
            if (this.claimedSteerSuccessors.get(target.deliveryId) === steerResId) {
              this.claimedSteerSuccessors.delete(target.deliveryId);
            }
            if (handedOffLedger) {
              this.supersededByOwnerSteerDeliveries.delete(target.deliveryId);
            }
          } else if (this.activeLockDeliveryId.get(1) !== target.deliveryId) {
            // A already exited before F finished -> clean up succession registry entry (0 residue)!
            if (this.claimedSteerSuccessors.get(target.deliveryId) === steerResId) {
              this.claimedSteerSuccessors.delete(target.deliveryId);
            }
          }
          this.reconcileSlotLedgerOnExit(1, steerResId, {
            restoreSnapshot: prevSlot1Ledger,
            restoreOwnerTask: prevSlot1OwnerTask,
            restoreLedgerOwner: prevSlot1LedgerOwner,
          });
          void this.drainWaitingQueue();
        }
      }
      // Conflict with another protected lock, existing steer claim, OR runtime declined steer ->
      // fall through cleanly to ordinary scope-checked admission + waiting queue + Hub start grant!
    }

    // ── Lane 2: Read-Only Fast Lane (#6504 `/进度` or 90s credential-free snapshot consult) ──
    const progressTargetId = progressTarget({ type: "task", content: req.text });
    if (progressTargetId && this.opts.lookupHubTask && this.opts.nodeId && this.opts.networkId) {
      return this.executeScopedProgressFastPath(req, progressTargetId);
    }
    if (!independent && consult) {
      return this.executeReadOnlyConsultFastPath(req);
    }

    // ── Lane 3: Write Worker Pool (Slot 1..maxWriteWorkers) + Scope/Branch Mutex ──
    const admission = this.tryClaimWriteSlot(locks, req.primaryOnly);
    if (admission.claimedSlot !== null) {
      return this.executeOnClaimedSlot({
        slot: admission.claimedSlot,
        locks,
        req,
        laneOverride: verifiedOwner && admission.claimedSlot === 1 ? "owner_priority" : "parallel_write",
        queued: false,
        queueWaitMs: 0,
        ...(req.queueBudgetMs !== undefined ? { hardDeadlineAtMs: Date.now() + req.queueBudgetMs } : {}),
      });
    }

    // ── Smooth Fallback to #6503 Bounded Waiting Queue + #4416 Queue Receipts ──
    // P0-2: Only verified node owner is exempt from ordinary 8/2 peer caps; non-owner
    // Dashboard users MUST obey ordinary 8/2 admission limits!
    return this.enqueueWriteTask(
      req,
      locks,
      admission.waitReason,
      admission.conflictingSlot,
      verifiedOwner,
    );
  }

  private async executeScopedProgressFastPath(
    req: StudioTaskRequest,
    targetId: string,
  ): Promise<StudioTaskOutcome> {
    req.onStage?.({ stage: "responding", detail: "正在汇总任务进度" });
    const queryRow = await this.opts.lookupHubTask!(req.taskId);
    const replyText = await readProgress({
      network: this.opts.networkId!(),
      node: this.opts.nodeId,
      sender: req.from,
      queryId: req.taskId,
      query: queryRow,
      targetId,
      lookup: this.opts.lookupHubTask!,
    });
    return {
      taskId: req.taskId,
      lane: "readonly_fast",
      workerSlot: 0,
      queued: false,
      queueWaitMs: 0,
      replyText,
      failed: false,
    };
  }

  private async executeReadOnlyConsultFastPath(req: StudioTaskRequest, slot = 0): Promise<StudioTaskOutcome> {
    if (!this.opts.runReadOnlyConsult) {
      return {
        taskId: req.taskId,
        lane: "readonly_fast",
        workerSlot: 0,
        queued: false,
        queueWaitMs: 0,
        replyText: "当前运行时未启用只读咨询短会话处理器。",
        failed: true,
      };
    }
    const ledger = this.recordLedgerRender({ role: "readonly_consult" });
    req.onStage?.({ stage: "thinking", detail: `只读会话 ${slot} 正在查阅资料` });

    // P0-5: ALWAYS run read-only consult on a credential-free non-git read-only snapshot,
    // so integrity checking NEVER skips even when Slot 1 is busy mutating `sourceDir`!
    const snapshot = await createReadOnlyInspectionSnapshot({
      sourceDir: this.opts.sourceDir,
      snapshotParentDir: this.opts.readOnlySnapshotParentDir,
      generation: this.processGeneration,
    });
    // P0-3: Re-check close / stop-accepting / abort IMMEDIATELY after async snapshot creation!
    if (this.closed || !this.acceptingNew || req.signal?.aborted) {
      snapshot.cleanup();
      return {
        taskId: req.taskId,
        lane: "readonly_fast",
        workerSlot: 0,
        queued: false,
        queueWaitMs: 0,
        replyText: "只读咨询失败: 节点正在关闭或请求已取消（未启动执行）",
        failed: true,
        notAccepted: true,
        ledgerBytesInjected: ledger.byteLength,
      };
    }

    const readOnlyEnv = buildReadOnlyChildEnv(process.env, this.opts.knownSecrets, {
      isolatedHomeDir: snapshot.isolatedHomeDir,
    });
    const deliveryId = `consult-${req.taskId}-${randomUUID().slice(0, 8)}`;

    const ac = new AbortController();
    this.activeConsultControllers.add(ac);
    const onParentAbort = () => ac.abort(req.signal?.reason ?? new Error("readonly_consult_aborted"));
    if (req.signal?.aborted) {
      onParentAbort();
    } else {
      req.signal?.addEventListener("abort", onParentAbort, { once: true });
    }

    const timeoutMs = this.opts.readOnlyConsultTimeoutMs ?? MULTI_SESSION_READONLY_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error("readonly_consult_timeout_90s"));
    }, timeoutMs);
    timer.unref?.();

    const consultPromise = Promise.resolve().then(() =>
      this.opts.runReadOnlyConsult!({
        slot,
        taskId: req.taskId,
        inboxId: req.inboxId,
        deliveryId,
        from: req.from,
        workDir: snapshot.snapshotDir,
        readOnlyPermissions: READ_ONLY_ACP_PERMISSIONS,
        readOnlyEnv,
        prompt: req.text,
        ledger,
        signal: ac.signal,
      }),
    );
    // Prevent unhandled rejection when abort wins the race before runner finishes cancelling.
    const settledRunner = consultPromise.then(
      () => undefined,
      () => undefined,
    );

    try {
      const res = await Promise.race([
        consultPromise,
        new Promise<never>((_, reject) => {
          if (ac.signal.aborted) {
            reject(ac.signal.reason ?? new Error("readonly_consult_aborted"));
            return;
          }
          ac.signal.addEventListener(
            "abort",
            () => reject(ac.signal.reason ?? new Error("readonly_consult_aborted")),
            { once: true },
          );
        }),
      ]);

      const integrity = snapshot.verifyUnchanged();
      if (!integrity.unchanged) {
        return {
          taskId: req.taskId,
          lane: "readonly_fast",
          workerSlot: 0,
          queued: false,
          queueWaitMs: 0,
          replyText: "只读咨询通道检测到只读快照写操作越界，已拒绝输出。",
          failed: true,
          ledgerBytesInjected: ledger.byteLength,
        };
      }

      return {
        taskId: req.taskId,
        lane: "readonly_fast",
        workerSlot: 0,
        queued: false,
        queueWaitMs: 0,
        replyText: res.replyText,
        failed: false,
        ledgerBytesInjected: ledger.byteLength,
      };
    } catch (err: any) {
      // P0-3: On timeout/abort/close, ALWAYS wait for the underlying runner/ACP process
      // to REALLY exit (`await settledRunner`) BEFORE deleting `snapshotDir` and returning!
      if (!ac.signal.aborted) {
        ac.abort(err);
      }
      await settledRunner;

      const detail = timedOut ? "只读咨询超过 90 秒预算已终止" : this.scrubFailure(String(err?.message || err));
      return {
        taskId: req.taskId,
        lane: "readonly_fast",
        workerSlot: 0,
        queued: false,
        queueWaitMs: 0,
        replyText: `只读咨询失败: ${detail}`,
        failed: true,
        ledgerBytesInjected: ledger.byteLength,
      };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onParentAbort);
      this.activeConsultControllers.delete(ac);
      snapshot.cleanup();
    }
  }

  private listAllProtectedLocks(): Array<{
    slot: number;
    lock: TaskScopeLockSet;
    source: "active" | "steer";
    deliveryId?: string;
    reservationId?: string;
  }> {
    const out: Array<{
      slot: number;
      lock: TaskScopeLockSet;
      source: "active" | "steer";
      deliveryId?: string;
      reservationId?: string;
    }> = [];
    for (const [slot, lock] of this.activeLocks.entries()) {
      out.push({
        slot,
        lock,
        source: "active",
        deliveryId: this.activeLockDeliveryId.get(slot),
      });
    }
    for (const [reservationId, entry] of this.activeSteerLocks.entries()) {
      out.push({
        slot: entry.slot,
        lock: entry.lock,
        source: "steer",
        reservationId,
      });
    }
    return out;
  }

  /**
   * P0-2 (#90826): Unified generation-guarded whiteboard (`ActiveSlotLedger`) exit reconciler.
   * Guarantees:
   *  - Whenever `slot` has ZERO remaining active worker locks AND ZERO active steer locks,
   *    the whiteboard entry is unconditionally cleared regardless of exit ordering (0 residue!).
   *  - Never clobbers a newer active delivery currently holding `slot`.
   */
  private reconcileSlotLedgerOnExit(
    slot: number,
    exitingDeliveryId: string,
    opts?: {
      restoreSnapshot?: ActiveSlotSnapshot;
      restoreOwnerTask?: string;
      restoreLedgerOwner?: { deliveryId: string; generation: number };
    },
  ): void {
    const hasActiveWorker = this.activeLocks.has(slot);
    const hasActiveSteer = slot === 1 && this.activeSteerLocks.size > 0;

    if (!hasActiveWorker && !hasActiveSteer) {
      this.ledger.remove(slot);
      this.slotLedgerOwner.delete(slot);
      this.activeSlotOwnerTaskId.delete(slot);
      return;
    }

    if (slot === 1 && !hasActiveWorker && hasActiveSteer) {
      // Primary turn A exited while steered F still runs on Slot 1 -> narrow scopes to active steer(s).
      const currentLedger = this.ledger.get(1);
      if (currentLedger) {
        const steerScopes = Array.from(
          new Set([...this.activeSteerLocks.values()].flatMap((entry) => entry.lock.scopes)),
        );
        this.ledger.upsert({ ...currentLedger, scopes: steerScopes });
      }
      return;
    }

    if (slot === 1 && hasActiveWorker && !hasActiveSteer) {
      // Steer exited/declined while primary worker A is still live on Slot 1 -> restore A ONLY if
      // this exiting steer was still the ledger owner (never overwrite a newer delivery!).
      if (this.slotLedgerOwner.get(1)?.deliveryId === exitingDeliveryId) {
        const liveDeliveryId = this.activeLockDeliveryId.get(1);
        if (
          opts?.restoreSnapshot &&
          opts.restoreLedgerOwner &&
          liveDeliveryId === opts.restoreLedgerOwner.deliveryId
        ) {
          this.ledger.upsert(opts.restoreSnapshot);
          this.slotLedgerOwner.set(1, opts.restoreLedgerOwner);
          if (opts.restoreOwnerTask) {
            this.activeSlotOwnerTaskId.set(1, opts.restoreOwnerTask);
          }
        } else {
          const liveLock = this.activeLocks.get(1);
          const currentLedger = this.ledger.get(1);
          if (liveLock && currentLedger) {
            this.ledger.upsert({ ...currentLedger, scopes: [...liveLock.scopes] });
          }
        }
      }
    }
  }

  private occupiedSlotCount(): number {
    const occupied = new Set<number>(this.activeLocks.keys());
    if (this.activeSteerLocks.size > 0) {
      occupied.add(1);
    }
    return occupied.size;
  }

  private isSlotOccupied(slot: number): boolean {
    if (this.activeLocks.has(slot)) return true;
    return slot === 1 && this.activeSteerLocks.size > 0;
  }

  private tryClaimWriteSlot(incoming: TaskScopeLockSet, primaryOnly = false):
    | { claimedSlot: number }
    | { claimedSlot: null; waitReason: StudioWaitReason; conflictingSlot?: number } {
    for (const { slot, lock: activeLock } of this.listAllProtectedLocks()) {
      const check = hasScopeOrBranchConflict(activeLock, incoming);
      if (check.conflict) {
        return { claimedSlot: null, waitReason: "scope_conflict", conflictingSlot: slot };
      }
    }

    // After a decrease an occupied slot may be above the new limit. Count it
    // (including reservations awaiting a start grant) before reusing a low ID.
    if (this.occupiedSlotCount() >= this.writeLimit) return { claimedSlot: null, waitReason: "slots_full" };
    for (let slot = 1; slot <= (primaryOnly ? 1 : this.writeLimit); slot++) {
      if (!this.isSlotOccupied(slot)) {
        // Reserve lock synchronously before any async grant or `prepareGitWorktree` await!
        this.activeLocks.set(slot, incoming);
        return { claimedSlot: slot };
      }
    }
    return { claimedSlot: null, waitReason: "slots_full" };
  }

  private recordLedgerRender(
    opts: Omit<RenderSlotLedgerOptions, "slots" | "maxBytes" | "knownSecrets">,
  ): RenderedSlotLedger {
    const rendered = this.ledger.render(opts, this.opts.independentTasks);
    if (rendered.byteLength > this.maxObservedLedgerBytes) {
      this.maxObservedLedgerBytes = rendered.byteLength;
    }
    return rendered;
  }

  private async prepareSecondarySlotWorktree(slot: number, taskId: string): Promise<OwnedStudioWorktree> {
    const safeTask = taskId
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 16) || "task";
    const genTag = this.processGeneration.replace(/[^a-z0-9]/gi, "").slice(0, 6) || "gen0";
    const nonce = randomBytes(3).toString("hex");
    const branch = `anet/s${slot}-g${genTag}-${safeTask}-${nonce}`;
    const workdirEnv: WorkdirEnv = this.opts.workdirEnv ?? {
      home: daemonHome(),
      platform: process.platform,
    };
    const explicitPath = this.opts.worktreeParentDir
      ? join(this.opts.worktreeParentDir, `wt-s${slot}-g${genTag}-${safeTask}-${nonce}`)
      : undefined;

    try {
      // P0-4: Include per-delivery `safeTask-nonce` in `nodeName` so even WITHOUT
      // `worktreeParentDir` (default sibling worktree path), every delivery gets
      // its own unique directory and a preserved failed handoff NEVER collides!
      const prepared = await prepareGitWorktree({
        sourceDir: this.opts.sourceDir,
        nodeName: `${this.opts.nodeAlias}-s${slot}-g${genTag}-${safeTask}-${nonce}`,
        spec: {
          enabled: true,
          branch,
          ...(this.opts.baseBranch ? { base_branch: this.opts.baseBranch } : {}),
          ...(explicitPath ? { worktree_path: explicitPath } : {}),
        },
        workdirEnv,
      });
      return {
        ...prepared,
        ownerGeneration: this.processGeneration,
        slot,
        taskId,
      };
    } catch (err: any) {
      const detail = `prepare_worktree_failed(slot=${slot}, branch=${branch}): ${this.scrubFailure(String(err?.message || err))}`;
      this.opts.onCleanupAlert?.({ taskId, slot, phase: "prepare", detail });
      // Best-effort isolated cleanup of only this exact generation-stamped path if partially created.
      if (explicitPath && existsSync(explicitPath)) {
        try {
          rmSync(explicitPath, { recursive: true, force: true });
        } catch (rmErr: any) {
          this.opts.onCleanupAlert?.({
            taskId,
            slot,
            phase: "prepare",
            detail: `partial_dir_cleanup_failed(${explicitPath}): ${String(rmErr?.message || rmErr)}`,
          });
        }
      }
      throw err;
    }
  }

  private async executeOnClaimedSlot(params: {
    slot: number;
    locks: TaskScopeLockSet;
    req: StudioTaskRequest;
    laneOverride?: "owner_priority" | "parallel_write";
    queued: boolean;
    queueWaitMs: number;
    waitReason?: StudioWaitReason;
    hardDeadlineAtMs?: number;
  }): Promise<StudioTaskOutcome> {
    const { slot, locks, req, queued, queueWaitMs, waitReason, hardDeadlineAtMs } = params;
    const lane: "owner_priority" | "parallel_write" = params.laneOverride ?? "parallel_write";
    const useEphemeralWorktree = slot >= 2;
    const deliveryId = `slot${slot}-${req.taskId}-${randomUUID().slice(0, 8)}`;
    let preparedWorktree: OwnedStudioWorktree | null = null;
    let preserveWorktreeOnExit = false;
    let handoffManifestPath: string | undefined;
    let cleanupAlert: string | undefined;

    this.activeLockDeliveryId.set(slot, deliveryId);
    this.activeSlotOwnerTaskId.set(slot, req.taskId);
    this.slotLedgerOwner.set(slot, { deliveryId, generation: ++this.slotLedgerGeneration });

    try {
      if (req.signal?.aborted) {
        throw req.signal.reason ?? new Error("task aborted before slot startup");
      }
      if (hardDeadlineAtMs !== undefined && Date.now() >= hardDeadlineAtMs) {
        return {
          taskId: req.taskId,
          lane,
          workerSlot: null,
          queued,
          queueWaitMs,
          ...(waitReason ? { waitReason } : {}),
          grantedBeforeCancel: queued,
          notAccepted: true,
          replyText: `任务 ${req.taskId} 开工前已超过硬截止预算，已终态结算`,
          failed: true,
        };
      }

      if (this.opts.independentTasks && isReadOnlyConsultTask({
        text: req.text, readOnly: req.readOnly,
        meta: req.meta ?? (req.message ? parseInboxDispatchMeta(req.message) : null),
      })) {
        this.ledger.upsert({
          slot, lane: "readonly_fast", taskId: req.taskId, from: req.from, summary: "",
          scopes: [], branch: "", workDir: "", ephemeralWorktree: false,
          subphase: "running", startedAt: Date.now(),
        });
        const outcome = await this.executeReadOnlyConsultFastPath(req, slot);
        return { ...outcome, workerSlot: slot, queued, queueWaitMs };
      }
      let workDir = this.opts.sourceDir;
      let branch = locks.branchLock ?? "primary";
      if (useEphemeralWorktree) {
        preparedWorktree = await this.prepareSecondarySlotWorktree(slot, req.taskId);
        // P0-1: Re-check close, abort, AND hard deadline IMMEDIATELY after async worktree creation!
        if (this.closed || req.signal?.aborted) {
          throw req.signal?.reason ?? new Error("task aborted after worktree preparation");
        }
        if (hardDeadlineAtMs !== undefined && Date.now() >= hardDeadlineAtMs) {
          return {
            taskId: req.taskId,
            lane,
            workerSlot: null,
            queued,
            queueWaitMs,
            ...(waitReason ? { waitReason } : {}),
            grantedBeforeCancel: queued,
            notAccepted: true,
            replyText: `任务 ${req.taskId} 在准备副会话 ${slot} 时超过硬截止预算，已终止启动并清理工位`,
            failed: true,
          };
        }
        workDir = preparedWorktree.worktreePath;
        branch = preparedWorktree.branch;
      }

      // P0-5: Pin baseline HEAD commit BEFORE worker executes so Slot 1 commits
      // made during the turn are always included in baseline-to-artifact diff!
      const slotBaseCommit = preparedWorktree?.baseCommit ?? (await resolveGitHeadCommit(workDir));

      // P0-5: ALWAYS redact full text BEFORE truncating 120 chars for whiteboard summary!
      const redactedSummary = redactStudioText(req.text, this.opts.knownSecrets ?? []).slice(0, 120);
      this.ledger.upsert({
        slot,
        lane,
        taskId: req.taskId,
        from: req.from,
        summary: redactedSummary,
        scopes: [...locks.scopes],
        branch,
        workDir,
        ephemeralWorktree: useEphemeralWorktree,
        subphase: "running",
        startedAt: Date.now(),
      });

      const injectedLedger = this.recordLedgerRender({
        role: "worker",
        targetSlot: slot,
        assignedScopes: locks.scopes,
        assignedBranch: branch,
      });

      req.onStage?.({
        stage: "starting",
        detail: slot === 1 ? "正在准备主会话" : `正在准备副会话 ${slot}`,
      });

      const runWorker = slot === 1 ? this.opts.runPrimaryWorker : this.opts.runEphemeralWorker;
      let workerRes: WorkerExecutionResult;
      const runWithPrimaryBinding = async (input: WorkerExecutionInput): Promise<WorkerExecutionResult> => {
        if (slot !== 1) {
          const run = (prompt: string) => runWorker({ ...input, prompt, workerEvidence: req.workerEvidence, imagePaths: req.imagePaths });
          return req.files?.length ? withWorkerFiles(workDir, req.files, input.prompt, input.signal, run) : run(input.prompt);
        }
        const bindPrimary = (info: { sessionId?: string }) => {
          this.activePrimarySteerTarget = {
            taskId: req.taskId,
            deliveryId,
            deliveryToken: req.deliveryToken,
            sessionId: info.sessionId,
            scopes: [...locks.scopes],
            branch,
            locks: {
              scopes: [...locks.scopes],
              ...(locks.branchLock ? { branchLock: locks.branchLock } : {}),
            },
          };
        };
        try {
          return await runWorker({ ...input, onPrimaryTurnBound: bindPrimary });
        } finally {
          if (this.activePrimarySteerTarget?.deliveryId === deliveryId) {
            this.activePrimarySteerTarget = null;
          }
        }
      };

      workerRes = await runWithPrimaryBinding({
        taskId: req.taskId,
        inboxId: req.inboxId,
        deliveryId,
        from: req.from,
        slot,
        lane,
        workDir,
        ephemeralWorktree: useEphemeralWorktree,
        branch,
        scopes: locks.scopes,
        prompt: req.text,
        ledger: injectedLedger,
        repairRound: 0,
        signal: req.signal,
      });

      if (workerRes.failed === true) {
        return {
          taskId: req.taskId,
          lane,
          workerSlot: slot,
          queued,
          queueWaitMs,
          ...(waitReason ? { waitReason } : {}),
          replyText: this.scrubFailure(workerRes.replyText),
          failed: true,
          ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branch } : {}),
          ledgerBytesInjected: injectedLedger.byteLength,
        };
      }

      let verifiedBaseCommit: string | undefined;
      let verificationReport: StudioVerificationReport | undefined;
      if (this.opts.config.enableVerifierGate) {
        if (!this.opts.runVerifier) {
          return {
            taskId: req.taskId,
            lane,
            workerSlot: slot,
            queued,
            queueWaitMs,
            ...(waitReason ? { waitReason } : {}),
            replyText: "独立质检门（enableVerifierGate）已开启，但未配置 runVerifier 处理器。",
            failed: true,
            ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branch } : {}),
            ledgerBytesInjected: injectedLedger.byteLength,
          };
        }

        if (preparedWorktree) {
          const head = await resolveGitHeadCommit(workDir);
          verifiedBaseCommit = head && await handoffBase(preparedWorktree, head);
          if (!verifiedBaseCommit) {
            preserveWorktreeOnExit = true;
            const detail = "handoff_base_unverified";
            this.opts.onCleanupAlert?.({ taskId: req.taskId, slot, phase: "handoff", detail });
            return { taskId: req.taskId, lane, workerSlot: slot, queued, queueWaitMs, failed: true,
              replyText: handoffNotice(slot, detail), preservedWorktreePath: workDir, cleanupAlert: detail,
              worktreeBranch: preparedWorktree.branch, ledgerBytesInjected: injectedLedger.byteLength };
          }
        }
        const verifierOutcome = await this.runVerifierGateLoop({
          slot,
          lane,
          deliveryId,
          workDir,
          baseCommit: verifiedBaseCommit ?? slotBaseCommit,
          ephemeralWorktree: useEphemeralWorktree,
          branch,
          locks,
          req,
          initialWorkerReply: workerRes.replyText,
          initialWorkerSessionId: workerRes.sessionId,
          runWorker: runWithPrimaryBinding,
        });
        workerRes = {
          replyText: verifierOutcome.report.passed ? verifierOutcome.finalReply : this.scrubFailure(verifierOutcome.finalReply),
          failed: !verifierOutcome.report.passed,
          sessionId: workerRes.sessionId,
        };
        verificationReport = verifierOutcome.report;
      }

      // P0-4: On Slot 2+ success, DEFAULT TO PRESERVE worktree until BOTH durable
      // deliverable persistence AND outbound attachment handoff complete without
      // error or exception and pass SHA-256 read-back verification!
      if (useEphemeralWorktree && preparedWorktree && workerRes.failed !== true) {
        preserveWorktreeOnExit = true;
        const genTag = this.processGeneration.replace(/[^a-z0-9]/gi, "").slice(0, 6) || "gen0";
        const safeTask = req.taskId.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 32) || "task";
        const baseHandoffDir = this.opts.handoffBaseDir ?? join(tmpdir(), "anet-studio-handoffs");
        const handoffDir = join(baseHandoffDir, `s${slot}-g${genTag}-${safeTask}-${randomBytes(3).toString("hex")}`);

        let persisted: WorktreeHandoffResult;
        try {
          persisted = await persistWorktreeDeliverables({
            verifiedBaseCommit,
            taskId: req.taskId,
            slot,
            ownerGeneration: this.processGeneration,
            worktree: preparedWorktree,
            handoffDir,
          });
        } catch (err: any) {
          persisted = { ok: false, error: `persist_threw: ${this.scrubFailure(String(err?.message || err))}` };
        }
        if (!persisted.ok || !persisted.manifestPath) {
          const detail = this.scrubFailure(`handoff_persist_failed: ${persisted.error ?? "unknown"}`);
          this.opts.onCleanupAlert?.({ taskId: req.taskId, slot, phase: "handoff", detail });
          return {
            taskId: req.taskId,
            lane,
            workerSlot: slot,
            queued,
            queueWaitMs,
            ...(waitReason ? { waitReason } : {}),
            replyText: handoffNotice(slot, persisted.error),
            failed: true,
            worktreeBranch: preparedWorktree.branch,
            preservedWorktreePath: preparedWorktree.worktreePath,
            cleanupAlert: detail,
            ledgerBytesInjected: injectedLedger.byteLength,
            ...(verificationReport ? { verification: verificationReport } : {}),
          };
        }
        handoffManifestPath = persisted.manifestPath;

        if (this.opts.handoffWorktreeDeliverables) {
          let customHandoff: WorktreeHandoffResult;
          try {
            customHandoff = await this.opts.handoffWorktreeDeliverables({
              taskId: req.taskId,
              slot,
              ownerGeneration: this.processGeneration,
              worktree: preparedWorktree,
              replyText: workerRes.replyText,
              handoffDir,
            });
          } catch (err: any) {
            customHandoff = { ok: false, error: `handoff_callback_threw: ${this.scrubFailure(String(err?.message || err))}` };
          }
          if (!customHandoff.ok) {
            const detail = this.scrubFailure(`handoff_attachments_failed: ${customHandoff.error ?? "unknown"}`);
            this.opts.onCleanupAlert?.({ taskId: req.taskId, slot, phase: "handoff", detail });
            return {
              taskId: req.taskId,
              lane,
              workerSlot: slot,
              queued,
              queueWaitMs,
              ...(waitReason ? { waitReason } : {}),
              replyText: handoffNotice(slot, "attachment"),
              failed: true,
              worktreeBranch: preparedWorktree.branch,
              handoffManifestPath,
              preservedWorktreePath: preparedWorktree.worktreePath,
              cleanupAlert: detail,
              ledgerBytesInjected: injectedLedger.byteLength,
              ...(verificationReport ? { verification: verificationReport } : {}),
            };
          }
          if (typeof customHandoff.replyText === "string") {
            workerRes = { ...workerRes, replyText: customHandoff.replyText };
          }
          if (customHandoff.manifestPath) {
            handoffManifestPath = customHandoff.manifestPath;
          }
        }
        // Only after ALL handoff steps succeeded without error or exception is cleanup allowed!
        preserveWorktreeOnExit = false;
      }

      // Now that deliverables & attachments are durably persisted and verified,
      // clean ONLY our explicitly owned worktree & branch (NO repo-wide prune!).
      if (preparedWorktree && !preserveWorktreeOnExit) {
        const cleaned = await cleanupOwnedStudioWorktree(preparedWorktree, {
          expectedGeneration: this.processGeneration,
          deleteBranch: true,
        });
        preparedWorktree = null;
        if (!cleaned.ok) {
          cleanupAlert = this.scrubFailure(cleaned.errors.join("; "));
          this.opts.onCleanupAlert?.({
            taskId: req.taskId,
            slot,
            phase: "cleanup",
            detail: cleanupAlert,
          });
        }
      }

      return {
        taskId: req.taskId,
        lane,
        workerSlot: slot,
        queued,
        queueWaitMs,
        ...(waitReason ? { waitReason } : {}),
        replyText: workerRes.replyText,
        failed: workerRes.failed === true,
        ...(handoffManifestPath ? { handoffManifestPath } : {}),
        ...(cleanupAlert ? { cleanupAlert } : {}),
        ...(branch ? { worktreeBranch: branch } : {}),
        ledgerBytesInjected: injectedLedger.byteLength,
        ...(verificationReport ? { verification: verificationReport } : {}),
      };
    } catch (err: any) {
      // P0-3: Preserve user interrupt/stop OR owner-steer cancellation type & partial output
      // instead of flattening into a generic "multi-session slot X 执行失败" error!
      if (err instanceof AcpTurnCancelledError || isTurnAbort(err)) {
        const partial = err instanceof AcpTurnCancelledError ? (err.partialReplyText ?? "").trim() : "";
        const superseded = this.supersededByOwnerSteerDeliveries.has(deliveryId);
        return {
          taskId: req.taskId,
          lane,
          workerSlot: slot,
          queued,
          queueWaitMs,
          ...(waitReason ? { waitReason } : {}),
          cancelled: true,
          ...(superseded ? { supersededByOwnerSteer: true } : {}),
          cancelledError: err,
          replyText: superseded
            ? (partial ? `已被主人追问接替。\n\n接替前已产出：\n${partial}` : "已被主人追问接替。")
            : (partial ? `已按要求停止。\n\n停止前已产出：\n${partial}` : "已按要求停止。"),
          failed: false,
          ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branch } : {}),
        };
      }
      return {
        taskId: req.taskId,
        lane,
        workerSlot: slot,
        queued,
        queueWaitMs,
        ...(waitReason ? { waitReason } : {}),
        replyText: `multi-session slot ${slot} 执行失败: ${this.scrubFailure(String(err?.message || err))}`,
        failed: true,
        ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branch } : {}),
      };
    } finally {
      if (preparedWorktree && !preserveWorktreeOnExit) {
        const cleaned = await cleanupOwnedStudioWorktree(preparedWorktree, {
          expectedGeneration: this.processGeneration,
          deleteBranch: true,
        });
        if (!cleaned.ok) {
          const detail = this.scrubFailure(cleaned.errors.join("; "));
          this.opts.onCleanupAlert?.({
            taskId: req.taskId,
            slot,
            phase: "cleanup",
            detail,
          });
        }
      }
      // P0-2 (#90824 ②, #90826): Release this slot's lock ONLY after this worker has ACTUALLY exited
      // and ONLY if this delivery still owns `activeLocks.get(slot)`; reconcile whiteboard unconditionally
      // to 0 when no worker and no steer remain on `slot`!
      this.supersededByOwnerSteerDeliveries.delete(deliveryId);
      this.claimedSteerSuccessors.delete(deliveryId);
      if (this.activeLockDeliveryId.get(slot) === deliveryId) {
        this.activeLocks.delete(slot);
        this.activeLockDeliveryId.delete(slot);
      }
      this.reconcileSlotLedgerOnExit(slot, deliveryId);
      void this.drainWaitingQueue();
    }
  }

  private async runVerifierGateLoop(params: {
    slot: number;
    lane: "owner_priority" | "parallel_write";
    deliveryId: string;
    workDir: string;
    baseCommit?: string;
    ephemeralWorktree: boolean;
    branch: string;
    locks: TaskScopeLockSet;
    req: StudioTaskRequest;
    initialWorkerReply: string;
    initialWorkerSessionId?: string;
    runWorker: (input: WorkerExecutionInput) => Promise<WorkerExecutionResult>;
  }): Promise<{ finalReply: string; report: StudioVerificationReport }> {
    const { slot, lane, deliveryId, workDir, baseCommit, ephemeralWorktree, branch, locks, req, runWorker } = params;
    let currentReply = params.initialWorkerReply;
    let currentWorkerSessionId = params.initialWorkerSessionId;
    const repairedIssues: string[] = [];
    const verifierSessionIds: string[] = [];
    const priorVerifierSessionIds = new Set<string>();

    for (let round = 1; round <= MAX_VERIFIER_REPAIR_ROUNDS + 1; round++) {
      this.ledger.updateSubphase(slot, "verifying");
      req.onStage?.({
        stage: "responding",
        detail: `正在进行第 ${round} 轮检查`,
      });

      const preEvidence = await captureWorktreeEvidence(workDir, baseCommit, this.opts.knownSecrets);
      const verifierLedger = this.recordLedgerRender({
        role: "verifier",
        targetSlot: slot,
        assignedScopes: locks.scopes,
        assignedBranch: branch,
      });

      // P0-5: Run verifier strictly against an isolated non-git read-only snapshot
      // with isolated HOME/XDG, credential-free env, sensitive file exclusion,
      // and prioritized full coverage of all changed files!
      const roSnapshot = await createReadOnlyInspectionSnapshot({
        sourceDir: workDir,
        snapshotParentDir: this.opts.readOnlySnapshotParentDir,
        generation: this.processGeneration,
        requiredChangedFiles: preEvidence.changedFiles,
        deletedFiles: preEvidence.deletedFiles,
      });
      if (roSnapshot.missingRequiredFiles.length > 0) {
        roSnapshot.cleanup();
        return {
          finalReply: `独立质检快照缺失必需变更文件（${roSnapshot.missingRequiredFiles.join(", ")}），已阻断交付。`,
          report: {
            enabled: true,
            passed: false,
            rounds: round,
            repairedIssues,
            unresolvedIssues: [`verifier_snapshot_incomplete: ${roSnapshot.missingRequiredFiles.join(", ")}`],
            verifierSessionIds,
          },
        };
      }
      const readOnlyEnv = buildReadOnlyChildEnv(process.env, this.opts.knownSecrets, {
        isolatedHomeDir: roSnapshot.isolatedHomeDir,
      });

      let verdict: VerifierVerdict;
      let snapshotUnchanged = true;
      try {
        verdict = await this.opts.runVerifier!({
          taskId: req.taskId,
          slot,
          round,
          workDir: roSnapshot.snapshotDir,
          readOnlyPermissions: READ_ONLY_ACP_PERMISSIONS,
          readOnlyEnv,
          taskPrompt: req.text,
          workerReply: currentReply,
          workerSessionId: currentWorkerSessionId,
          acceptanceCriteria: req.acceptanceCriteria,
          ledger: verifierLedger,
          evidence: preEvidence,
          knownSecrets: this.opts.knownSecrets,
          signal: req.signal,
        });
        snapshotUnchanged = roSnapshot.verifyUnchanged().unchanged;
      } finally {
        roSnapshot.cleanup();
      }
      const normalizedVerifierSid = verdict.sessionId?.trim();
      const reusedPriorVerifierSession = Boolean(normalizedVerifierSid && priorVerifierSessionIds.has(normalizedVerifierSid));
      if (normalizedVerifierSid) {
        verifierSessionIds.push(normalizedVerifierSid);
        priorVerifierSessionIds.add(normalizedVerifierSid);
      }

      // Physical read-only enforcement on BOTH the read-only snapshot AND the live worktree!
      if (!snapshotUnchanged) {
        return {
          finalReply: `独立质检会话越界修改只读快照（slot=${slot}, round=${round}），已拦截交付。`,
          report: {
            enabled: true,
            passed: false,
            rounds: round,
            repairedIssues,
            unresolvedIssues: ["verifier_write_violation: verifier mutated read-only snapshot"],
            verifierSessionIds,
          },
        };
      }
      if (preEvidence.isGitRepo) {
        const postEvidence = await captureWorktreeEvidence(workDir, baseCommit, this.opts.knownSecrets);
        if (postEvidence.fingerprint !== preEvidence.fingerprint) {
          return {
            finalReply: `独立质检会话越界写入工作区文件（slot=${slot}, round=${round}），已拦截交付。`,
            report: {
              enabled: true,
              passed: false,
              rounds: round,
              repairedIssues,
              unresolvedIssues: ["verifier_write_violation: verifier mutated worktree files"],
              verifierSessionIds,
            },
          };
        }
      }

      // P0-5: Fail closed unless BOTH worker & verifier have distinct non-empty session IDs,
      // verifier did NOT reuse a session ID from an earlier round, concrete tests_run passed,
      // and evidence binds to all actual non-sensitive changed files!
      let effectivePassed = verdict.passed;
      const effectiveIssues = [...verdict.issues];
      if (effectivePassed) {
        const normalizedWorkerSid = currentWorkerSessionId?.trim();
        if (!normalizedWorkerSid) {
          effectivePassed = false;
          effectiveIssues.push("verifier_missing_worker_session_id: worker session ID is required to prove independence");
        }
        if (!normalizedVerifierSid) {
          effectivePassed = false;
          effectiveIssues.push("verifier_missing_session_id: independent verifier session ID is required");
        } else {
          if (normalizedWorkerSid && normalizedVerifierSid === normalizedWorkerSid) {
            effectivePassed = false;
            effectiveIssues.push("verifier_shared_worker_session: verifier must use an independent session");
          }
          if (reusedPriorVerifierSession) {
            effectivePassed = false;
            effectiveIssues.push("verifier_reused_session_id: each verifier round must use a fresh independent session");
          }
        }
        if (!hasSufficientVerifierEvidence(verdict.evidence)) {
          effectivePassed = false;
          effectiveIssues.push("verifier_insufficient_evidence: concrete diff_checked=true, tests_passed!=false, and non-empty tests_run required");
        }
        const sensitiveChanged = preEvidence.changedFiles.filter((f) => isSensitiveSnapshotFile(f));
        if (sensitiveChanged.length > 0) {
          effectivePassed = false;
          effectiveIssues.push(
            `verifier_sensitive_file_changed: ${sensitiveChanged.join(", ")} (sensitive files excluded from snapshot require explicit manual review)`,
          );
        }
        const nonSensitiveChanged = preEvidence.changedFiles.filter((f) => !isSensitiveSnapshotFile(f));
        if (nonSensitiveChanged.length > 0) {
          const verifiedSet = new Set(verdict.evidence?.changedFilesVerified ?? []);
          const uncovered = nonSensitiveChanged.filter((f) => !verifiedSet.has(f));
          if (uncovered.length > 0) {
            effectivePassed = false;
            effectiveIssues.push(`verifier_unverified_changed_files: missing verification coverage for ${uncovered.join(", ")}`);
          }
        }
        if (effectiveIssues.length > 0) {
          effectivePassed = false;
        }
      }

      if (effectivePassed) {
        return {
          finalReply: currentReply,
          report: {
            enabled: true,
            passed: true,
            rounds: round,
            repairedIssues,
            unresolvedIssues: [],
            verifierSessionIds,
          },
        };
      }

      const issues = effectiveIssues.length > 0 ? effectiveIssues : [verdict.summary || "verifier rejected output"];
      if (round > MAX_VERIFIER_REPAIR_ROUNDS) {
        return {
          finalReply: `独立质检未通过（自修 ${MAX_VERIFIER_REPAIR_ROUNDS} 轮后仍存在阻塞项）：${issues.join("；")}`,
          report: {
            enabled: true,
            passed: false,
            rounds: round,
            repairedIssues,
            unresolvedIssues: issues,
            verifierSessionIds,
          },
        };
      }

      // Bounce back to the original write worker slot for 1 bounded self-repair round!
      repairedIssues.push(...issues);
      this.ledger.updateSubphase(slot, "repairing");
      req.onStage?.({
        stage: "tool",
        detail: `正在修改检查发现的 ${issues.length} 项问题`,
      });

      const repairLedger = this.recordLedgerRender({
        role: "worker",
        targetSlot: slot,
        assignedScopes: locks.scopes,
        assignedBranch: branch,
      });

      const repairRes = await runWorker({
        taskId: req.taskId,
        inboxId: req.inboxId,
        deliveryId: `${deliveryId}-repair${round}`,
        from: req.from,
        slot,
        lane,
        workDir,
        ephemeralWorktree,
        branch,
        scopes: locks.scopes,
        prompt: req.text,
        ledger: repairLedger,
        repairRound: round,
        verifierIssues: issues,
        previousDraft: currentReply,
        signal: req.signal,
      });

      if (repairRes.failed === true) {
        return {
          finalReply: repairRes.replyText,
          report: {
            enabled: true,
            passed: false,
            rounds: round,
            repairedIssues: [],
            unresolvedIssues: issues,
            verifierSessionIds,
          },
        };
      }
      currentReply = repairRes.replyText;
      if (repairRes.sessionId) currentWorkerSessionId = repairRes.sessionId;
    }

    return {
      finalReply: currentReply,
      report: {
        enabled: true,
        passed: false,
        rounds: MAX_VERIFIER_REPAIR_ROUNDS + 1,
        repairedIssues,
        unresolvedIssues: ["verifier_loop_exhausted"],
        verifierSessionIds,
      },
    };
  }

  private enqueueWriteTask(
    req: StudioTaskRequest,
    locks: TaskScopeLockSet,
    waitReason: StudioWaitReason,
    conflictingSlot: number | undefined,
    interactiveDashboardTask: boolean,
  ): Promise<StudioTaskOutcome> {
    const budgetMs = req.queueBudgetMs ?? MULTI_SESSION_DEFAULT_QUEUE_BUDGET_MS;
    return new Promise<StudioTaskOutcome>((resolve, reject) => {
      let observedTicket: string = randomUUID();
      const now = Date.now();
      const entry: WaitingQueueEntry = {
        taskId: req.taskId,
        inboxId: req.inboxId,
        from: req.from,
        ticket: observedTicket,
        terminalReply: req.terminalReply === true,
        interactiveDashboardTask,
        request: req,
        locks,
        enqueuedAt: now,
        budgetMs,
        hardDeadlineAt: now + budgetMs,
        waitReason,
        conflictingSlot,
        phase: "queued",
        timedOut: false,
        aborted: false,
        resolve,
        reject,
      };

      const queueWatch = req.onQueueReceipt
        ? watchCodexQueue({
            budgetMs,
            position: () => this.queueTurns.ahead(this.waitingQueue, entry),
            report: (receipt) => {
              observedTicket = receipt.ticket;
              entry.ticket = receipt.ticket;
              return req.onQueueReceipt!({
                ...receipt,
                lane: "waiting_queue",
                worker_slot: null,
                subphase: receipt.phase === "not_started" ? "failed" : "queued",
                wait_reason: entry.waitReason,
                ...(entry.conflictingSlot !== undefined ? { conflicting_slot: entry.conflictingSlot } : {}),
              });
            },
          })
        : undefined;
      entry.queueWatch = queueWatch;

      // Enforce #6503 bounded waiting limits (8 total ordinary, 2 per sender).
      // P0-6: `entry.terminalReply === true` is preserved so terminal peer replies are EXEMPT!
      try {
        checkRoom(this.waitingQueue, this.checkingEntry, entry);
      } catch (err) {
        if (err instanceof QueueAdmissionError) {
          queueWatch?.refused(err.reason);
          resolve({
            taskId: req.taskId,
            lane: "waiting_queue",
            workerSlot: null,
            queued: false,
            queueWaitMs: 0,
            waitReason,
            replyText: formatStudioNotStartedFailureText(req.taskId, err.reason, budgetMs),
            failed: true,
            notAccepted: true,
            preStartFailure: true,
          });
          return;
        }
        reject(err);
        return;
      }

      this.waitingQueue.push(entry);
      queueWatch?.entered();
      req.onStage?.({
        stage: "starting",
        detail: waitReason === "scope_conflict" ? "正在等相关文件释放" : "正在等空闲会话",
      });

      entry.timeoutTimer = setTimeout(() => {
        entry.timedOut = true;
        if (entry.phase !== "queued") {
          // Entry is currently mid-grant check (or already granted/settled):
          // drainWaitingQueue will re-check `entry.timedOut` if grant defers!
          return;
        }
        const idx = this.waitingQueue.indexOf(entry);
        if (idx < 0) return;
        this.waitingQueue.splice(idx, 1);
        entry.phase = "settled";
        entry.abortCleanup?.();
        // P0-1: If a guarded `/queue/claim` was previously attempted and deferred back to
        // waitingQueue, NEVER blindly emit `not_started` (would hit Hub 409 delivery_claimed)!
        if (entry.grantPendingConfirmation) {
          void this.settlePendingGrantExit(entry, "timeout");
          return;
        }
        const { replyText } = this.emitStructuredNotStarted(entry, "timeout");
        entry.resolve({
          taskId: entry.taskId,
          lane: "waiting_queue",
          workerSlot: null,
          queued: true,
          queueWaitMs: Math.max(0, Date.now() - entry.enqueuedAt),
          waitReason: entry.waitReason,
          replyText,
          failed: true,
          preStartFailure: true,
          notAccepted: true,
        });
      }, budgetMs);
      entry.timeoutTimer.unref?.();

      if (req.signal) {
        const onAbort = () => {
          entry.aborted = true;
          if (entry.phase !== "queued") {
            // Entry is currently mid-grant check or already granted:
            // drainWaitingQueue will settle safely once grant resolves!
            return;
          }
          const idx = this.waitingQueue.indexOf(entry);
          if (idx < 0) return;
          this.waitingQueue.splice(idx, 1);
          entry.phase = "settled";
          if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
          // P0-1: Preserve grantPendingConfirmation across re-queue on abort too!
          if (entry.grantPendingConfirmation) {
            void this.settlePendingGrantExit(entry, "abort");
            return;
          }
          const reason = req.signal?.reason;
          // P0-3: Targeted user interrupt/stop on a waiting task exits cleanly as user-cancelled!
          if (reason instanceof AcpTurnCancelledError || isTurnAbort(reason)) {
            entry.queueWatch?.close();
            entry.resolve({
              taskId: req.taskId,
              lane: "waiting_queue",
              workerSlot: null,
              queued: true,
              queueWaitMs: Math.max(0, Date.now() - entry.enqueuedAt),
              waitReason: entry.waitReason,
              cancelled: true,
              cancelledError: reason,
              replyText: "已按要求停止。",
              failed: false,
            });
            return;
          }
          const { replyText } = this.emitStructuredNotStarted(entry, "queue_full", { earlyClose: true });
          entry.resolve({
            taskId: req.taskId,
            lane: "waiting_queue",
            workerSlot: null,
            queued: true,
            queueWaitMs: Math.max(0, Date.now() - entry.enqueuedAt),
            waitReason: entry.waitReason,
            replyText,
            failed: true,
            preStartFailure: true,
            notAccepted: true,
          });
        };
        if (req.signal.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener("abort", onAbort, { once: true });
        entry.abortCleanup = () => req.signal?.removeEventListener("abort", onAbort);
      }
    });
  }

  private async drainWaitingQueue(): Promise<void> {
    if (this.closed) return;
    if (this.drainingQueue) {
      this.drainDirty = true;
      return;
    }
    if (this.waitingQueue.length === 0) return;
    this.drainingQueue = true;

    try {
      const skippedThisPass = new Set<string>();
      let sawDefer = false;

      while (!this.closed && this.waitingQueue.length > 0) {
        if (this.occupiedSlotCount() >= this.writeLimit) break;

        // Pre-exclude any waiting entries whose scope/branch locks currently conflict
        // with active, steer-reserved, OR draining slots so QueueTurns.take preserves FIFO fairness.
        const excluded = new Set<string>(skippedThisPass);
        const protectedLocks = this.listAllProtectedLocks();
        for (const entry of this.waitingQueue) {
          for (const { lock: activeLock } of protectedLocks) {
            if (hasScopeOrBranchConflict(activeLock, entry.locks).conflict) {
              excluded.add(entry.taskId);
              break;
            }
          }
        }

        const beforeTake = this.waitingQueue.slice();
        const candidate = this.queueTurns.take(this.waitingQueue, excluded);
        if (!candidate) break;
        const restoreAt = Math.max(0, beforeTake.indexOf(candidate));

        // P0-1: Atomically reserve worker slot AND scope/branch lock BEFORE awaiting
        // Hub's `start grant`, so no concurrent arrival C can steal B's slot mid-grant!
        const reservation = this.tryClaimWriteSlot(candidate.locks, candidate.request.primaryOnly);
        if (reservation.claimedSlot === null) {
          candidate.waitReason = reservation.waitReason;
          candidate.conflictingSlot = reservation.conflictingSlot;
          skippedThisPass.add(candidate.taskId);
          this.waitingQueue.splice(Math.min(restoreAt, this.waitingQueue.length), 0, candidate);
          continue;
        }
        const reservedSlot = reservation.claimedSlot;
        candidate.reservedSlot = reservedSlot;
        candidate.phase = "checking";

        // Check Hub start-grant with full `(networkId, nodeId, taskId, inboxId, ticket, processGeneration)` binding!
        let decision: QueueDecision = true;
        let binding: StartGrantBinding | undefined;
        if (this.opts.shouldStartQueued) {
          binding = {
            networkId: this.opts.networkId?.() ?? "",
            nodeId: this.opts.nodeId ?? this.opts.nodeAlias,
            taskId: candidate.taskId,
            inboxId: candidate.inboxId ?? "",
            ticket: candidate.ticket,
            processGeneration: this.processGeneration,
            from: candidate.from,
            requiresStartGrant: Boolean(candidate.request.onQueueReceipt) && candidate.terminalReply !== true,
          };
          if (binding.requiresStartGrant) {
            // P0-1: Mark grantPendingConfirmation BEFORE invoking `/queue/claim` so even if
            // the response is lost and the entry re-enters waitingQueue, close/abort/timeout
            // will NEVER blindly post `not_started` (preventing 409 delivery_claimed)!
            candidate.grantPendingConfirmation = true;
            candidate.lastClaimBinding = binding;
          }
          try {
            this.checkingEntry = candidate;
            this.inFlightChecks.add(candidate);
            decision = await this.opts.shouldStartQueued(binding);
          } catch {
            // P0-1: Fail-closed on callback exceptions — NEVER default to `true`!
            decision = "defer";
          } finally {
            this.inFlightChecks.delete(candidate);
            if (this.checkingEntry === candidate) {
              this.checkingEntry = undefined;
            }
          }
        }

        const isAborted = candidate.aborted || candidate.request.signal?.aborted === true;
        const isExpired = candidate.timedOut || Date.now() >= candidate.hardDeadlineAt;

        if (decision === "defer") {
          // Release reserved slot cleanly!
          this.activeLocks.delete(reservedSlot);
          candidate.reservedSlot = undefined;

          // P0-1: Re-check close / cancel / hard deadline across await so defer NEVER hangs!
          if (this.closed || isAborted || isExpired) {
            candidate.phase = "settled";
            if (candidate.timeoutTimer) clearTimeout(candidate.timeoutTimer);
            candidate.abortCleanup?.();
            if (candidate.grantPendingConfirmation) {
              await this.settlePendingGrantExit(
                candidate,
                this.closed ? "close" : isAborted ? "abort" : "timeout",
              );
              continue;
            }
            const waitMs = Math.max(0, Date.now() - candidate.enqueuedAt);
            const preferredReason: WireQueueNotStartedReason = isExpired && !this.closed && !isAborted
              ? "timeout"
              : "queue_full";
            const { replyText } = this.emitStructuredNotStarted(candidate, preferredReason, {
              earlyClose: this.closed || isAborted,
            });
            candidate.resolve({
              taskId: candidate.taskId,
              lane: "waiting_queue",
              workerSlot: null,
              queued: true,
              queueWaitMs: waitMs,
              waitReason: candidate.waitReason,
              replyText,
              failed: true,
              preStartFailure: true,
              notAccepted: true,
            });
            continue;
          }

          candidate.phase = "queued";
          sawDefer = true;
          skippedThisPass.add(candidate.taskId);
          this.waitingQueue.splice(Math.min(restoreAt, this.waitingQueue.length), 0, candidate);
          continue;
        }

        if (decision === false) {
          this.activeLocks.delete(reservedSlot);
          candidate.reservedSlot = undefined;
          candidate.phase = "settled";
          if (candidate.timeoutTimer) clearTimeout(candidate.timeoutTimer);
          candidate.abortCleanup?.();
          candidate.queueWatch?.close();
          candidate.resolve({
            taskId: candidate.taskId,
            lane: "waiting_queue",
            workerSlot: null,
            queued: true,
            queueWaitMs: Math.max(0, Date.now() - candidate.enqueuedAt),
            waitReason: candidate.waitReason,
            replyText: "",
            failed: false,
            skipped: true,
          });
          continue;
        }

        // P0-1: `decision === true` — Hub HAS GRANTED START (H 211-219 never reclaims granted items)!
        // NEVER return to waitingQueue and NEVER emit `not_started` or "仍未开始"!
        candidate.phase = "granted";
        if (candidate.timeoutTimer) clearTimeout(candidate.timeoutTimer);
        candidate.abortCleanup?.();
        candidate.queueWatch?.close();
        this.queueTurns.started(this.waitingQueue, candidate);
        const waitMs = Math.max(0, Date.now() - candidate.enqueuedAt);

        // P0-1: Re-check close, abort, AND hard deadline (e.g. 40s budget, grant arrives at 60s)!
        // Terminal settlement — NEVER invoke worker, NEVER re-enqueue, NEVER emit `not_started`!
        if (this.closed || isAborted || isExpired) {
          this.activeLocks.delete(reservedSlot);
          candidate.reservedSlot = undefined;
          candidate.phase = "settled";
          candidate.resolve({
            taskId: candidate.taskId,
            lane: "waiting_queue",
            workerSlot: null,
            queued: true,
            queueWaitMs: waitMs,
            waitReason: candidate.waitReason,
            grantedBeforeCancel: true,
            notAccepted: true,
            replyText:
              isExpired && !this.closed && !isAborted
                ? `任务 ${candidate.taskId} 获开工许可时已超过等待预算，已终态结算`
                : `任务 ${candidate.taskId} 已获开工许可，但因节点关闭或请求取消已终态结算`,
            failed: true,
          });
          continue;
        }

        // Execute immediately on the already-reserved slot (carrying hardDeadlineAtMs so
        // async Slot 2 worktree creation also re-checks hard deadline before calling worker!).
        void this.executeOnClaimedSlot({
          slot: reservedSlot,
          locks: candidate.locks,
          req: candidate.request,
          queued: true,
          queueWaitMs: waitMs,
          waitReason: candidate.waitReason,
          hardDeadlineAtMs: candidate.hardDeadlineAt,
        }).then(candidate.resolve, candidate.reject);
      }

      if (sawDefer && this.waitingQueue.length > 0 && !this.closed && !this.queueDeferTimer) {
        this.queueDeferTimer = setTimeout(() => {
          this.queueDeferTimer = undefined;
          void this.drainWaitingQueue();
        }, 5_000);
        this.queueDeferTimer.unref?.();
      }
    } finally {
      this.drainingQueue = false;
      if (this.drainDirty && !this.closed && this.waitingQueue.length > 0) {
        this.drainDirty = false;
        void this.drainWaitingQueue();
      }
    }
  }
}
