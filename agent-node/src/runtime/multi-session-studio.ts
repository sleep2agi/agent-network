// #6507 — Experimental Single-Node Multi-Session Studio & Independent Verifier Gate.
//
// Strictly gated behind `flags.experimentalMultiSession` (default OFF -> 100% zero behavior
// change on all existing single-lane paths). Composes seamlessly with #6497 (#4416-#4424):
//   - Owner Priority Lane (`isInteractiveDashboardTask`): 0-wait steer/admission into Slot 1;
//   - Read-Only Fast Lane (`progressTarget` / `readProgress` + 90s read-only consult short session);
//   - Write Worker Pool (Slot 1 primary + Slot 2..N isolated `git-worktree.ts` ephemeral sessions)
//     with Scope/Branch Mutex and automatic fallback to #6503 `checkRoom` / `QueueTurns` +
//     #4416 `watchCodexQueue` + #4418 `QueueDecision` start grants;
//   - `< 2048 bytes` Active Slot Ledger (UTF-8 hard-capped whiteboard, zero chat history bloat);
//   - Optional Read-Only Verifier Gate (`enableVerifierGate: true`): independent read-only short
//     session inspecting diff/tests/acceptance criteria before delivery, with at most 1 repair round
//     and guaranteed 0-residue cleanup (`rollbackGitWorktree` + session purge) on all exit paths.

import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import {
  isInteractiveDashboardTask,
  parseInboxDispatchMeta,
  type InboxDispatchMessage,
} from "../inbox-dispatch";
import {
  sanitizeRemoteStageDetail,
  type RemoteTaskStageUpdate,
} from "../task-remote-stage";
import { daemonHome, type WorkdirEnv } from "./child-workdir";
import type { QueueDecision } from "./codex-app-server/queue-claim";
import {
  checkRoom,
  QueueAdmissionError,
  QueueTurns,
  type Refusal,
} from "./codex-app-server/queue-policy";
import { progressTarget, readProgress } from "./codex-app-server/progress-query";
import {
  watchCodexQueue,
  type QueueReceipt,
} from "./codex-app-server/queue-receipt";
import {
  prepareGitWorktree,
  rollbackGitWorktree,
  type PreparedGitWorktree,
} from "./git-worktree";
import type { SideThreadService } from "./side-thread/domain";

const execFileP = promisify(execFile);

export const MULTI_SESSION_HARD_MAX_LEDGER_BYTES = 2048;
export const MULTI_SESSION_MIN_LEDGER_BYTES = 256;
export const MULTI_SESSION_DEFAULT_MAX_WRITE_WORKERS = 2;
export const MULTI_SESSION_HARD_MAX_WRITE_WORKERS = 4;
export const MULTI_SESSION_READONLY_TIMEOUT_MS = 90_000;
export const MULTI_SESSION_DEFAULT_QUEUE_BUDGET_MS = 30 * 60_000;
export const MAX_VERIFIER_REPAIR_ROUNDS = 1;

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

export interface StudioQueueReceipt extends QueueReceipt {
  lane: StudioLane;
  worker_slot: number | null;
  subphase: StudioSubphase;
  wait_reason?: StudioWaitReason;
  conflicting_slot?: number;
}

/**
 * Strip local Studio telemetry extensions down to the exact v1 fields accepted
 * by Hub's `POST /api/tasks/:id/queue` validator (`server/src/task-queue-receipt.ts`),
 * preserving 100% wire compatibility with existing Hubs and clients.
 */
export function toWireQueueReceipt(receipt: QueueReceipt | StudioQueueReceipt): QueueReceipt {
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
    // Support explicit inline `[scope: path/a, path/b]` tags in task prompts.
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
 * Guarantees:
 *   - Contains ONLY structured active slot state, locked scopes/branches, and redlines
 *     (zero multi-turn conversation history).
 *   - Sanitizes task summaries via `sanitizeRemoteStageDetail`.
 *   - Strictly enforces `Buffer.byteLength(text, "utf8") <= min(maxBytes, 2048)`.
 */
export function renderActiveSlotLedger(opts: RenderSlotLedgerOptions): RenderedSlotLedger {
  const maxBytes = clampInt(
    opts.maxBytes,
    MULTI_SESSION_MIN_LEDGER_BYTES,
    MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
    MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
  );

  const sortedSlots = [...opts.slots].sort((a, b) => a.slot - b.slot);
  const otherSlots = opts.targetSlot !== undefined
    ? sortedSlots.filter((s) => s.slot !== opts.targetSlot)
    : sortedSlots;

  const otherLocks = Array.from(
    new Set(otherSlots.flatMap((s) => s.scopes.map((sc) => `${sc}@s${s.slot}`))),
  );
  const otherBranches = Array.from(
    new Set(otherSlots.map((s) => s.branch).filter(Boolean)),
  );

  const buildWithSummaryCap = (summaryMaxChars: number, maxScopeItems: number): string => {
    const lines: string[] = [];
    const roleTag =
      opts.role === "verifier"
        ? "VERIFIER(READ-ONLY)"
        : opts.role === "readonly_consult"
          ? "CONSULT(READ-ONLY,90s)"
          : `WORKER(slot=${opts.targetSlot ?? "?"})`;
    lines.push(`[ANet Studio Whiteboard | role=${roleTag}]`);
    if (opts.assignedScopes?.length) {
      lines.push(`own_scopes: ${opts.assignedScopes.slice(0, maxScopeItems).join(", ")}`);
    }
    if (opts.assignedBranch) {
      lines.push(`own_branch: ${opts.assignedBranch}`);
    }
    if (otherLocks.length > 0) {
      const shown = otherLocks.slice(0, maxScopeItems);
      const suffix = otherLocks.length > shown.length ? ` (+${otherLocks.length - shown.length})` : "";
      lines.push(`peer_locked_scopes(DO_NOT_TOUCH): ${shown.join(", ")}${suffix}`);
    } else {
      lines.push("peer_locked_scopes: none");
    }
    if (otherBranches.length > 0) {
      lines.push(`peer_locked_branches: ${otherBranches.slice(0, maxScopeItems).join(", ")}`);
    }
    lines.push("active_slots:");
    if (sortedSlots.length === 0) {
      lines.push("  - (none)");
    } else {
      for (const s of sortedSlots) {
        const safeSummary = summaryMaxChars > 0
          ? sanitizeRemoteStageDetail(s.summary, {
              maxChars: summaryMaxChars,
              knownSecrets: opts.knownSecrets,
            })
          : "";
        const scopeBrief = s.scopes.slice(0, Math.max(1, maxScopeItems)).join(",");
        const summaryPart = safeSummary ? ` | ${safeSummary}` : "";
        lines.push(
          `  - s${s.slot}[${s.subphase}] task=${s.taskId.slice(0, 8)} br=${s.branch || "-"} scopes=${scopeBrief}${summaryPart}`,
        );
      }
    }
    lines.push("redlines:");
    for (const rule of DEFAULT_SAFETY_REDLINES) {
      lines.push(`  - ${rule}`);
    }
    if (opts.role !== "worker") {
      lines.push("  - STRICT_READ_ONLY: zero file edits, zero git mutations, zero side effects");
    }
    return lines.join("\n");
  };

  for (const [sumCap, scopeCap] of [
    [72, 6],
    [40, 4],
    [20, 2],
    [0, 1],
  ] as const) {
    const candidate = buildWithSummaryCap(sumCap, scopeCap);
    const bytes = Buffer.byteLength(candidate, "utf8");
    if (bytes <= maxBytes) {
      return { text: candidate, byteLength: bytes, maxBytes };
    }
  }

  const fallback = truncateUtf8ToBytes(buildWithSummaryCap(0, 1), maxBytes);
  return {
    text: fallback,
    byteLength: Buffer.byteLength(fallback, "utf8"),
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

  render(opts: Omit<RenderSlotLedgerOptions, "slots" | "maxBytes" | "knownSecrets">): RenderedSlotLedger {
    return renderActiveSlotLedger({
      ...opts,
      slots: this.list(),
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
      maxBuffer: 2 * 1024 * 1024,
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
  fingerprint: string;
  statusPorcelain: string;
  diffStat: string;
  diffPatchExcerpt: string;
  changedFiles: string[];
}

/**
 * Capture a deterministic read-only fingerprint + diff summary of `workDir`.
 * Hashes both `git status --porcelain=v1 -uall` and the actual contents/stat of
 * modified/untracked files so ANY file write by a supposedly read-only Verifier
 * or Read-Only Consult session is immediately detected!
 */
export async function captureWorktreeEvidence(workDir: string): Promise<WorktreeEvidenceSnapshot> {
  const statusRes = await runGitCapture(workDir, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (!statusRes.ok) {
    return {
      isGitRepo: false,
      fingerprint: "non-git",
      statusPorcelain: "",
      diffStat: "",
      diffPatchExcerpt: "",
      changedFiles: [],
    };
  }
  const diffStatRes = await runGitCapture(workDir, ["diff", "--stat", "HEAD"]);
  const diffPatchRes = await runGitCapture(workDir, ["diff", "--unified=3", "HEAD"]);
  const headRes = await runGitCapture(workDir, ["rev-parse", "--verify", "HEAD"]);

  const hash = createHash("sha256");
  hash.update(`HEAD:${headRes.stdout.trim()}\n`);
  hash.update(`STATUS:\n${statusRes.stdout}\n`);

  const changedFiles: string[] = [];
  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (!line) continue;
    let rel = line.slice(3);
    const arrowIdx = rel.indexOf(" -> ");
    if (arrowIdx >= 0) rel = rel.slice(arrowIdx + 4);
    if (rel.startsWith("\"") && rel.endsWith("\"")) rel = rel.slice(1, -1);
    changedFiles.push(rel);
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

  return {
    isGitRepo: true,
    fingerprint: hash.digest("hex"),
    statusPorcelain: statusRes.stdout,
    diffStat: diffStatRes.stdout.trim(),
    diffPatchExcerpt: truncateUtf8ToBytes(diffPatchRes.stdout, 8_192),
    changedFiles,
  };
}

export interface VerifierInspectionInput {
  taskId: string;
  slot: number;
  round: number;
  workDir: string;
  taskPrompt: string;
  workerReply: string;
  acceptanceCriteria?: readonly string[];
  ledger: RenderedSlotLedger;
  evidence: WorktreeEvidenceSnapshot;
  signal?: AbortSignal;
}

export interface VerifierVerdict {
  passed: boolean;
  issues: string[];
  summary: string;
  sessionId?: string;
}

export interface WorkerExecutionInput {
  taskId: string;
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
  steerActivePrimary?: boolean;
  signal?: AbortSignal;
}

export interface WorkerExecutionResult {
  replyText: string;
  failed?: boolean;
  steered?: boolean;
  sessionId?: string;
}

export interface ReadOnlyConsultInput {
  taskId: string;
  from: string;
  workDir: string;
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
  taskId: string;
  inboxId?: string;
  from: string;
  text: string;
  message?: InboxDispatchMessage;
  interactiveDashboardTask?: boolean;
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
  queued: boolean;
  queueWaitMs: number;
  waitReason?: StudioWaitReason;
  replyText: string;
  failed: boolean;
  skipped?: boolean;
  worktreeBranch?: string;
  ledgerBytesInjected?: number;
  verification?: StudioVerificationReport;
}

export interface MultiSessionStudioOptions {
  nodeAlias: string;
  nodeId?: string | null;
  networkId?: () => string;
  sourceDir: string;
  /** Optional parent directory outside `sourceDir` for Slot 2+ temporary git worktrees. */
  worktreeParentDir?: string;
  baseBranch?: string;
  workdirEnv?: WorkdirEnv;
  config: MultiSessionStudioConfig;
  knownSecrets?: readonly (string | undefined | null)[];
  /** Execute or steer on Slot 1 (primary long-lived session in `sourceDir`). */
  runPrimaryWorker: (input: WorkerExecutionInput) => Promise<WorkerExecutionResult>;
  /** Execute on Slot 2..N in an isolated `git worktree` using a fresh short session. */
  runEphemeralWorker: (input: WorkerExecutionInput) => Promise<WorkerExecutionResult>;
  /** Execute a fresh read-only Verifier short session (required when `enableVerifierGate: true`). */
  runVerifier?: (input: VerifierInspectionInput) => Promise<VerifierVerdict>;
  /** Execute a 90s read-only consultation short session on `readonly_fast` lane. */
  runReadOnlyConsult?: (input: ReadOnlyConsultInput) => Promise<{ replyText: string; sessionId?: string }>;
  /** Optional Hub task lookup enabling `#6504` `/进度 <taskId>` / `/anet-status <taskId>` fast queries. */
  lookupHubTask?: (taskId: string) => Promise<Parameters<typeof readProgress>[0]["query"]>;
  /** Optional `#6502` Hub start-grant / inbox-pending check before starting a queued task. */
  shouldStartQueued?: (task: { taskId: string; inboxId?: string; from: string }) => Promise<QueueDecision>;
}

interface WaitingQueueEntry {
  taskId: string;
  inboxId?: string;
  from: string;
  terminalReply?: boolean;
  followUpAnswer?: boolean;
  interactiveDashboardTask?: boolean;
  submissionAttempted?: boolean;
  request: StudioTaskRequest;
  locks: TaskScopeLockSet;
  enqueuedAt: number;
  waitReason: StudioWaitReason;
  conflictingSlot?: number;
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
  return async function runShortSideThread(prompt: string): Promise<{ text: string; sideThreadId: string }> {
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

function defaultVerifierPrompt(input: VerifierInspectionInput): string {
  const checklist = input.acceptanceCriteria?.length
    ? input.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n")
    : "(verify task prompt completion, zero regressions, and clean diff)";
  return [
    input.ledger.text,
    "",
    `[Independent Read-Only Verifier Gate | round=${input.round}]`,
    "Inspect the worker draft and git diff below strictly in READ-ONLY mode (zero file writes).",
    `Acceptance Checklist:\n${checklist}`,
    `Git Status:\n${input.evidence.statusPorcelain || "(clean)"}`,
    `Git Diff Stat:\n${input.evidence.diffStat || "(no diff against HEAD)"}`,
    `Git Diff Excerpt:\n${input.evidence.diffPatchExcerpt || "(empty)"}`,
    `Task Prompt:\n${truncateUtf8ToBytes(input.taskPrompt, 2_048)}`,
    `Worker Draft Reply:\n${truncateUtf8ToBytes(input.workerReply, 2_048)}`,
    "",
    'Respond with JSON: {"passed": boolean, "issues": string[], "summary": string}',
  ].join("\n");
}

export function parseVerifierJsonReply(raw: string): VerifierVerdict {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim() ?? trimmed;
  const braceStart = fenced.indexOf("{");
  const braceEnd = fenced.lastIndexOf("}");
  if (braceStart >= 0 && braceEnd > braceStart) {
    try {
      const parsed = JSON.parse(fenced.slice(braceStart, braceEnd + 1)) as Record<string, unknown>;
      if (typeof parsed.passed === "boolean") {
        const issues = Array.isArray(parsed.issues)
          ? parsed.issues.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          : [];
        const summary = typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : parsed.passed
            ? "verifier approved"
            : (issues[0] ?? "verifier rejected draft");
        return {
          passed: parsed.passed && issues.length === 0,
          issues: parsed.passed ? issues : (issues.length > 0 ? issues : [summary]),
          summary,
        };
      }
    } catch {}
  }
  return {
    passed: false,
    issues: ["verifier did not return a valid structured pass verdict"],
    summary: "unparseable verifier response",
  };
}

export { defaultVerifierPrompt };

export class MultiSessionStudio {
  private readonly ledger: ActiveSlotLedger;
  private readonly activeLocks = new Map<number, TaskScopeLockSet>();
  private readonly waitingQueue: WaitingQueueEntry[] = [];
  private readonly queueTurns = new QueueTurns();
  private checkingEntry?: WaitingQueueEntry;
  private drainingQueue = false;
  private drainDirty = false;
  private queueDeferTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private maxObservedLedgerBytes = 0;

  constructor(private readonly opts: MultiSessionStudioOptions) {
    const cappedBytes = Math.min(
      MULTI_SESSION_HARD_MAX_LEDGER_BYTES,
      Math.max(MULTI_SESSION_MIN_LEDGER_BYTES, opts.config.maxLedgerBytes),
    );
    this.ledger = new ActiveSlotLedger(cappedBytes, opts.knownSecrets ?? []);
  }

  getActiveSlots(): ActiveSlotSnapshot[] {
    return this.ledger.list();
  }

  getWaitingCount(): number {
    return this.waitingQueue.length;
  }

  getMaxObservedLedgerBytes(): number {
    return this.maxObservedLedgerBytes;
  }

  renderLedgerSnapshot(role: "worker" | "verifier" | "readonly_consult" = "worker", targetSlot?: number): RenderedSlotLedger {
    const rendered = this.ledger.render({ role, targetSlot });
    if (rendered.byteLength > this.maxObservedLedgerBytes) {
      this.maxObservedLedgerBytes = rendered.byteLength;
    }
    return rendered;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.queueDeferTimer) {
      clearTimeout(this.queueDeferTimer);
      this.queueDeferTimer = undefined;
    }
    const drained = this.waitingQueue.splice(0, this.waitingQueue.length);
    for (const entry of drained) {
      if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
      entry.abortCleanup?.();
      entry.queueWatch?.removed();
      entry.resolve({
        taskId: entry.taskId,
        lane: "waiting_queue",
        workerSlot: null,
        queued: true,
        queueWaitMs: Math.max(0, Date.now() - entry.enqueuedAt),
        waitReason: entry.waitReason,
        replyText: `multi-session studio 已关闭：任务 ${entry.taskId} 未开始执行`,
        failed: true,
      });
    }
  }

  async dispatch(req: StudioTaskRequest): Promise<StudioTaskOutcome> {
    if (this.closed) {
      throw new Error("MultiSessionStudio is closed");
    }
    const meta = req.meta ?? (req.message ? parseInboxDispatchMeta(req.message) : null);
    const isOwnerInteractive =
      req.interactiveDashboardTask === true ||
      (req.message ? isInteractiveDashboardTask(req.message) : false);

    // ── Lane 1: Authenticated Owner Priority Lane (0 queue delay -> Slot 1) ──
    if (isOwnerInteractive) {
      return this.executeOwnerPriority(req, meta);
    }

    // ── Lane 2: Read-Only Fast Lane (#6504 `/进度` or 90s read-only consult) ──
    const progressTargetId = progressTarget({ type: "task", content: req.text });
    if (progressTargetId && this.opts.lookupHubTask && this.opts.nodeId && this.opts.networkId) {
      return this.executeScopedProgressFastPath(req, progressTargetId);
    }
    if (isReadOnlyConsultTask({ text: req.text, readOnly: req.readOnly, meta })) {
      return this.executeReadOnlyConsultFastPath(req);
    }

    // ── Lane 3: Write Worker Pool (Slot 1..maxWriteWorkers) + Scope/Branch Mutex ──
    const locks = extractTaskScopeLocks({
      text: req.text,
      scopes: req.scopes,
      branchLock: req.branchLock,
      meta,
    });

    const admission = this.tryClaimWriteSlot(locks);
    if (admission.claimedSlot !== null) {
      return this.executeOnClaimedSlot({
        slot: admission.claimedSlot,
        locks,
        req,
        queued: false,
        queueWaitMs: 0,
      });
    }

    // ── Smooth Fallback to #6503 Bounded Waiting Queue + #4416 Queue Receipts ──
    return this.enqueueWriteTask(req, locks, admission.waitReason, admission.conflictingSlot);
  }

  private async executeOwnerPriority(
    req: StudioTaskRequest,
    meta: Record<string, unknown> | null,
  ): Promise<StudioTaskOutcome> {
    const slot1Busy = this.activeLocks.has(1);
    if (slot1Busy) {
      // Steer straight into the active primary session with 0 waiting delay!
      const rendered = this.recordLedgerRender({ role: "worker", targetSlot: 1 });
      req.onStage?.({ stage: "thinking", detail: "lane=owner_priority · slot=1 · steer" });
      const res = await this.opts.runPrimaryWorker({
        taskId: req.taskId,
        from: req.from,
        slot: 1,
        lane: "owner_priority",
        workDir: this.opts.sourceDir,
        ephemeralWorktree: false,
        branch: "primary",
        scopes: this.activeLocks.get(1)?.scopes ?? ["*"],
        prompt: req.text,
        ledger: rendered,
        repairRound: 0,
        steerActivePrimary: true,
        signal: req.signal,
      });
      return {
        taskId: req.taskId,
        lane: "owner_priority",
        workerSlot: 1,
        steered: res.steered ?? true,
        queued: false,
        queueWaitMs: 0,
        replyText: res.replyText,
        failed: res.failed === true,
        ledgerBytesInjected: rendered.byteLength,
      };
    }

    const locks = extractTaskScopeLocks({
      text: req.text,
      scopes: req.scopes,
      branchLock: req.branchLock,
      meta,
    });
    this.claimSpecificSlot(1, locks, req, "owner_priority", this.opts.sourceDir, "primary", false);
    return this.executeOnClaimedSlot({
      slot: 1,
      locks,
      req,
      laneOverride: "owner_priority",
      queued: false,
      queueWaitMs: 0,
      alreadyRegisteredInLedger: true,
    });
  }

  private async executeScopedProgressFastPath(
    req: StudioTaskRequest,
    targetId: string,
  ): Promise<StudioTaskOutcome> {
    req.onStage?.({ stage: "responding", detail: "lane=readonly_fast · progress_query" });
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

  private async executeReadOnlyConsultFastPath(req: StudioTaskRequest): Promise<StudioTaskOutcome> {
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
    req.onStage?.({ stage: "thinking", detail: "lane=readonly_fast · slot=0 · 90s_consult" });

    // Only enforce physical zero-write check when no concurrent Slot 1 writer is mutating `sourceDir`.
    const checkSourceClean = !this.activeLocks.has(1);
    const beforeEvidence = checkSourceClean ? await captureWorktreeEvidence(this.opts.sourceDir) : null;

    const ac = new AbortController();
    const onParentAbort = () => ac.abort(req.signal?.reason);
    req.signal?.addEventListener("abort", onParentAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error("readonly_consult_timeout_90s"));
    }, MULTI_SESSION_READONLY_TIMEOUT_MS);

    try {
      const consultPromise = this.opts.runReadOnlyConsult({
        taskId: req.taskId,
        from: req.from,
        workDir: this.opts.sourceDir,
        prompt: req.text,
        ledger,
        signal: ac.signal,
      });
      const res = await Promise.race([
        consultPromise,
        new Promise<never>((_, reject) => {
          ac.signal.addEventListener(
            "abort",
            () => reject(ac.signal.reason ?? new Error("readonly_consult_aborted")),
            { once: true },
          );
        }),
      ]);

      if (beforeEvidence?.isGitRepo && !this.activeLocks.has(1)) {
        const afterEvidence = await captureWorktreeEvidence(this.opts.sourceDir);
        if (afterEvidence.fingerprint !== beforeEvidence.fingerprint) {
          return {
            taskId: req.taskId,
            lane: "readonly_fast",
            workerSlot: 0,
            queued: false,
            queueWaitMs: 0,
            replyText: "只读咨询通道检测到工作区写操作越界，已拒绝输出。",
            failed: true,
            ledgerBytesInjected: ledger.byteLength,
          };
        }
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
      const detail = timedOut ? "只读咨询超过 90 秒预算已终止" : String(err?.message || err);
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
    }
  }

  private tryClaimWriteSlot(incoming: TaskScopeLockSet):
    | { claimedSlot: number }
    | { claimedSlot: null; waitReason: StudioWaitReason; conflictingSlot?: number } {
    for (const [slot, activeLock] of this.activeLocks.entries()) {
      const check = hasScopeOrBranchConflict(activeLock, incoming);
      if (check.conflict) {
        return { claimedSlot: null, waitReason: "scope_conflict", conflictingSlot: slot };
      }
    }

    const maxSlots = this.opts.config.enabled ? this.opts.config.maxWriteWorkers : 1;
    for (let slot = 1; slot <= maxSlots; slot++) {
      if (!this.activeLocks.has(slot)) {
        // Reserve lock synchronously before any async `prepareGitWorktree` await!
        this.activeLocks.set(slot, incoming);
        return { claimedSlot: slot };
      }
    }
    return { claimedSlot: null, waitReason: "slots_full" };
  }

  private claimSpecificSlot(
    slot: number,
    locks: TaskScopeLockSet,
    req: StudioTaskRequest,
    lane: StudioLane,
    workDir: string,
    branch: string,
    ephemeralWorktree: boolean,
  ): void {
    this.activeLocks.set(slot, locks);
    this.ledger.upsert({
      slot,
      lane,
      taskId: req.taskId,
      from: req.from,
      summary: req.text.slice(0, 120),
      scopes: [...locks.scopes],
      branch,
      workDir,
      ephemeralWorktree,
      subphase: "running",
      startedAt: Date.now(),
    });
  }

  private recordLedgerRender(
    opts: Omit<RenderSlotLedgerOptions, "slots" | "maxBytes" | "knownSecrets">,
  ): RenderedSlotLedger {
    const rendered = this.ledger.render(opts);
    if (rendered.byteLength > this.maxObservedLedgerBytes) {
      this.maxObservedLedgerBytes = rendered.byteLength;
    }
    return rendered;
  }

  private async prepareSecondarySlotWorktree(slot: number, taskId: string): Promise<PreparedGitWorktree> {
    const safeTask = taskId
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 16) || "task";
    const nonce = randomBytes(3).toString("hex");
    const branch = `anet/slot${slot}-${safeTask}-${nonce}`;
    const workdirEnv: WorkdirEnv = this.opts.workdirEnv ?? {
      home: daemonHome(),
      platform: process.platform,
    };
    const explicitPath = this.opts.worktreeParentDir
      ? join(this.opts.worktreeParentDir, `wt-s${slot}-${safeTask}-${nonce}`)
      : undefined;

    return prepareGitWorktree({
      sourceDir: this.opts.sourceDir,
      nodeName: `${this.opts.nodeAlias}-s${slot}`,
      spec: {
        enabled: true,
        branch,
        ...(this.opts.baseBranch ? { base_branch: this.opts.baseBranch } : {}),
        ...(explicitPath ? { worktree_path: explicitPath } : {}),
      },
      workdirEnv,
    });
  }

  private async executeOnClaimedSlot(params: {
    slot: number;
    locks: TaskScopeLockSet;
    req: StudioTaskRequest;
    laneOverride?: "owner_priority" | "parallel_write";
    queued: boolean;
    queueWaitMs: number;
    waitReason?: StudioWaitReason;
    alreadyRegisteredInLedger?: boolean;
  }): Promise<StudioTaskOutcome> {
    const { slot, locks, req, queued, queueWaitMs, waitReason } = params;
    const lane: "owner_priority" | "parallel_write" = params.laneOverride ?? "parallel_write";
    const useEphemeralWorktree = slot >= 2;
    let preparedWorktree: PreparedGitWorktree | null = null;

    try {
      if (req.signal?.aborted) {
        throw req.signal.reason ?? new Error("task aborted before slot startup");
      }

      let workDir = this.opts.sourceDir;
      let branch = locks.branchLock ?? "primary";
      if (useEphemeralWorktree) {
        preparedWorktree = await this.prepareSecondarySlotWorktree(slot, req.taskId);
        workDir = preparedWorktree.worktreePath;
        branch = preparedWorktree.branch;
      }

      if (!params.alreadyRegisteredInLedger) {
        this.ledger.upsert({
          slot,
          lane,
          taskId: req.taskId,
          from: req.from,
          summary: req.text.slice(0, 120),
          scopes: [...locks.scopes],
          branch,
          workDir,
          ephemeralWorktree: useEphemeralWorktree,
          subphase: "running",
          startedAt: Date.now(),
        });
      }

      const injectedLedger = this.recordLedgerRender({
        role: "worker",
        targetSlot: slot,
        assignedScopes: locks.scopes,
        assignedBranch: branch,
      });

      req.onStage?.({
        stage: "starting",
        detail: `lane=${lane} · slot=${slot}${useEphemeralWorktree ? " · worktree" : ""}`,
      });

      const runWorker = slot === 1 ? this.opts.runPrimaryWorker : this.opts.runEphemeralWorker;
      let workerRes = await runWorker({
        taskId: req.taskId,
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
          replyText: workerRes.replyText,
          failed: true,
          ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branch } : {}),
          ledgerBytesInjected: injectedLedger.byteLength,
        };
      }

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

        const verifierOutcome = await this.runVerifierGateLoop({
          slot,
          lane,
          workDir,
          ephemeralWorktree: useEphemeralWorktree,
          branch,
          locks,
          req,
          initialWorkerReply: workerRes.replyText,
          runWorker,
        });
        workerRes = { replyText: verifierOutcome.finalReply, failed: !verifierOutcome.report.passed };
        verificationReport = verifierOutcome.report;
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
        ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branch } : {}),
        ledgerBytesInjected: injectedLedger.byteLength,
        ...(verificationReport ? { verification: verificationReport } : {}),
      };
    } catch (err: any) {
      return {
        taskId: req.taskId,
        lane,
        workerSlot: slot,
        queued,
        queueWaitMs,
        ...(waitReason ? { waitReason } : {}),
        replyText: `multi-session slot ${slot} 执行失败: ${String(err?.message || err)}`,
        failed: true,
        ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branch } : {}),
      };
    } finally {
      // Guaranteed 0-residue cleanup across success, verifier failure, runtime error, or abort!
      if (preparedWorktree) {
        const cleanup = await rollbackGitWorktree(preparedWorktree);
        if (!cleanup.ok && existsSync(preparedWorktree.worktreePath)) {
          // rollbackGitWorktree already falls back to rmSync + `git worktree prune`.
        }
      }
      this.ledger.remove(slot);
      this.activeLocks.delete(slot);
      void this.drainWaitingQueue();
    }
  }

  private async runVerifierGateLoop(params: {
    slot: number;
    lane: "owner_priority" | "parallel_write";
    workDir: string;
    ephemeralWorktree: boolean;
    branch: string;
    locks: TaskScopeLockSet;
    req: StudioTaskRequest;
    initialWorkerReply: string;
    runWorker: (input: WorkerExecutionInput) => Promise<WorkerExecutionResult>;
  }): Promise<{ finalReply: string; report: StudioVerificationReport }> {
    const { slot, lane, workDir, ephemeralWorktree, branch, locks, req, runWorker } = params;
    let currentReply = params.initialWorkerReply;
    const repairedIssues: string[] = [];
    const verifierSessionIds: string[] = [];

    for (let round = 1; round <= MAX_VERIFIER_REPAIR_ROUNDS + 1; round++) {
      this.ledger.updateSubphase(slot, "verifying");
      req.onStage?.({
        stage: "responding",
        detail: `verifying · slot=${slot} · round=${round}`,
      });

      const preEvidence = await captureWorktreeEvidence(workDir);
      const verifierLedger = this.recordLedgerRender({
        role: "verifier",
        targetSlot: slot,
        assignedScopes: locks.scopes,
        assignedBranch: branch,
      });

      const verdict = await this.opts.runVerifier!({
        taskId: req.taskId,
        slot,
        round,
        workDir,
        taskPrompt: req.text,
        workerReply: currentReply,
        acceptanceCriteria: req.acceptanceCriteria,
        ledger: verifierLedger,
        evidence: preEvidence,
        signal: req.signal,
      });
      if (verdict.sessionId) verifierSessionIds.push(verdict.sessionId);

      // Physical read-only enforcement: Verifier short session MUST NOT touch any file!
      if (preEvidence.isGitRepo) {
        const postEvidence = await captureWorktreeEvidence(workDir);
        if (postEvidence.fingerprint !== preEvidence.fingerprint) {
          return {
            finalReply: `独立质检会话越界写入文件（slot=${slot}, round=${round}），已拦截交付。`,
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

      if (verdict.passed) {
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

      const issues = verdict.issues.length > 0 ? verdict.issues : [verdict.summary || "verifier rejected output"];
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
        detail: `repairing · slot=${slot} · issues=${issues.length}`,
      });

      const repairLedger = this.recordLedgerRender({
        role: "worker",
        targetSlot: slot,
        assignedScopes: locks.scopes,
        assignedBranch: branch,
      });

      const repairRes = await runWorker({
        taskId: req.taskId,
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
    conflictingSlot?: number,
  ): Promise<StudioTaskOutcome> {
    const budgetMs = req.queueBudgetMs ?? MULTI_SESSION_DEFAULT_QUEUE_BUDGET_MS;
    return new Promise<StudioTaskOutcome>((resolve, reject) => {
      const entry: WaitingQueueEntry = {
        taskId: req.taskId,
        inboxId: req.inboxId,
        from: req.from,
        request: req,
        locks,
        enqueuedAt: Date.now(),
        waitReason,
        conflictingSlot,
        resolve,
        reject,
      };

      const queueWatch = req.onQueueReceipt
        ? watchCodexQueue({
            budgetMs,
            position: () => this.queueTurns.ahead(this.waitingQueue, entry),
            report: (receipt) =>
              req.onQueueReceipt!({
                ...receipt,
                lane: "waiting_queue",
                worker_slot: null,
                subphase: receipt.phase === "not_started" ? "failed" : "queued",
                wait_reason: entry.waitReason,
                ...(entry.conflictingSlot !== undefined ? { conflicting_slot: entry.conflictingSlot } : {}),
              }),
          })
        : undefined;
      entry.queueWatch = queueWatch;

      // Enforce #6503 bounded waiting limits (8 total ordinary, 2 per sender).
      try {
        checkRoom(this.waitingQueue, this.checkingEntry, entry);
      } catch (err) {
        if (err instanceof QueueAdmissionError) {
          queueWatch?.refused(err.reason);
          const msg = err.reason === "sender_limit" ? "同一发送人已有两条等待请求" : "普通协作队列已满";
          resolve({
            taskId: req.taskId,
            lane: "waiting_queue",
            workerSlot: null,
            queued: false,
            queueWaitMs: 0,
            waitReason,
            replyText: `multi-session 错误: 任务 ${req.taskId} 未进入队列（${msg}），仍未开始`,
            failed: true,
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
        detail: `queued · reason=${waitReason}${conflictingSlot ? ` · lock_slot=${conflictingSlot}` : ""}`,
      });

      entry.timeoutTimer = setTimeout(() => {
        const idx = this.waitingQueue.indexOf(entry);
        if (idx < 0) return;
        this.waitingQueue.splice(idx, 1);
        entry.abortCleanup?.();
        entry.queueWatch?.removed();
        entry.resolve({
          taskId: req.taskId,
          lane: "waiting_queue",
          workerSlot: null,
          queued: true,
          queueWaitMs: Math.max(0, Date.now() - entry.enqueuedAt),
          waitReason: entry.waitReason,
          replyText: `multi-session 错误: 任务 ${req.taskId} 在队列中等待 ${budgetMs}ms 超时，仍未开始`,
          failed: true,
        });
      }, budgetMs);
      entry.timeoutTimer.unref?.();

      if (req.signal) {
        const onAbort = () => {
          const idx = this.waitingQueue.indexOf(entry);
          if (idx < 0) return;
          this.waitingQueue.splice(idx, 1);
          if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
          entry.queueWatch?.removed();
          entry.resolve({
            taskId: req.taskId,
            lane: "waiting_queue",
            workerSlot: null,
            queued: true,
            queueWaitMs: Math.max(0, Date.now() - entry.enqueuedAt),
            waitReason: entry.waitReason,
            replyText: `multi-session 任务 ${req.taskId} 在排队期间已取消，未开始执行`,
            failed: true,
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
        const maxSlots = this.opts.config.enabled ? this.opts.config.maxWriteWorkers : 1;
        if (this.activeLocks.size >= maxSlots) break;

        // Pre-exclude any waiting entries whose scope/branch locks currently conflict
        // with active slots so QueueTurns.take never disturbs their FIFO relative order.
        const excluded = new Set<string>(skippedThisPass);
        for (const entry of this.waitingQueue) {
          for (const activeLock of this.activeLocks.values()) {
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

        // Check Hub pending / #6502 start grant before spending a worker slot!
        if (this.opts.shouldStartQueued) {
          let decision: QueueDecision = true;
          try {
            this.checkingEntry = candidate;
            decision = await this.opts.shouldStartQueued({
              taskId: candidate.taskId,
              inboxId: candidate.inboxId,
              from: candidate.from,
            });
          } catch {
            decision = true;
          } finally {
            this.checkingEntry = undefined;
          }

          if (decision === "defer") {
            sawDefer = true;
            skippedThisPass.add(candidate.taskId);
            this.waitingQueue.splice(Math.min(restoreAt, this.waitingQueue.length), 0, candidate);
            continue;
          }
          if (decision === false) {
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
        }

        // Re-verify slot availability & claim synchronously after async start-grant check!
        const claim = this.tryClaimWriteSlot(candidate.locks);
        if (claim.claimedSlot === null) {
          candidate.waitReason = claim.waitReason;
          candidate.conflictingSlot = claim.conflictingSlot;
          skippedThisPass.add(candidate.taskId);
          this.waitingQueue.splice(Math.min(restoreAt, this.waitingQueue.length), 0, candidate);
          continue;
        }

        if (candidate.timeoutTimer) clearTimeout(candidate.timeoutTimer);
        candidate.abortCleanup?.();
        candidate.queueWatch?.close();
        this.queueTurns.started(this.waitingQueue, candidate);
        const waitMs = Math.max(0, Date.now() - candidate.enqueuedAt);

        void this.executeOnClaimedSlot({
          slot: claim.claimedSlot,
          locks: candidate.locks,
          req: candidate.request,
          queued: true,
          queueWaitMs: waitMs,
          waitReason: candidate.waitReason,
        }).then(candidate.resolve, candidate.reject);
      }

      if (sawDefer && this.waitingQueue.length > 0 && !this.queueDeferTimer) {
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
