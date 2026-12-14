// #519 / #6264 — Inbound reply-loop & self-chain guard + terminal closing for
// skipped, low-value, and self-triggered tasks.
//
// An inbox row that agent-node decides NOT to answer must still leave the Hub
// task in a terminal state (`cancelled` + explicit reason via `cancel_task`),
// never orphaned in `acked`.
//
// #6264 update:
//   - Keep 0-tolerance echo guards: self `reply` and `own-prefix` (`[<alias>]`)
//     are ALWAYS rejected.
//   - Generalize trusted external self-triggers (`isTrustedSelfTrigger`):
//     `meta.im.bridge` (any IM bridge), `meta.allow_self === true`,
//     `meta.external_trigger === true`, `meta.trigger`, `meta.source`.
//   - Allow standalone local sentinel / script self-sent tasks (`meta === null`,
//     `msgType === "task"`) instead of blanket-killing them, guarded by a
//     deterministic self-chain / short-window rate-limit / duplicate-content
//     circuit breaker (`createSelfTaskCircuitBreaker`).
//   - Complete non-IM-bridge self-sent tasks via `report_completion`
//     (`closeSelfTaskWithoutWakeup`) so no self-reply inbox row or self-wake SSE
//     is ever emitted.

/** Tool caller: `(tool, args) => parsed JSON payload`. Throws on transport/app error. */
export type HubToolCall = (tool: string, args: Record<string, unknown>) => Promise<any>;

/** Message types that carry a Hub task row (same set the #1900 terminal guard checks). */
export function messageCarriesTask(msgType: string | undefined): boolean {
  const type = msgType || "task";
  return type === "task" || type === "broadcast";
}

export function parseMessageMeta(msg: any): Record<string, any> | null {
  if (!msg || typeof msg !== "object") return null;
  if (msg.meta && typeof msg.meta === "object" && !Array.isArray(msg.meta)) {
    return msg.meta as Record<string, any>;
  }
  if (typeof msg.meta_json === "string" && msg.meta_json.trim()) {
    try {
      const parsed = JSON.parse(msg.meta_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {}
  }
  return null;
}

/** Any IM channel bridge (Feishu, Telegram, Slack, etc.) that dispatches under the node's own alias. */
export function isIMBridgeMessage(msg: any): boolean {
  const meta = parseMessageMeta(msg);
  return typeof meta?.im?.bridge === "string" && meta.im.bridge.trim().length > 0;
}

/**
 * #6264 — Explicit trusted external self-trigger markers:
 *   - `meta.im.bridge` (any IM bridge)
 *   - `meta.allow_self === true`
 *   - `meta.external_trigger === true`
 *   - truthy / non-empty `meta.trigger`
 *   - truthy / non-empty `meta.source`
 */
export function isTrustedSelfTrigger(msg: any): boolean {
  const meta = parseMessageMeta(msg);
  if (!meta) return false;
  if (typeof meta.im?.bridge === "string" && meta.im.bridge.trim().length > 0) return true;
  if (meta.allow_self === true) return true;
  if (meta.external_trigger === true) return true;
  if (typeof meta.trigger === "string" ? meta.trigger.trim().length > 0 : Boolean(meta.trigger)) return true;
  if (typeof meta.source === "string" ? meta.source.trim().length > 0 : Boolean(meta.source)) return true;
  return false;
}

export type SelfLoopSkipReason = "self" | "self-chain" | "self-rate-limit" | "self-duplicate";

export interface SelfTaskCircuitBreakerOptions {
  /** Sliding rate-limit window for bare self-sent tasks (default: 60s). */
  windowMs?: number;
  /** Max bare self-sent tasks admitted per sliding window (default: 3). */
  maxPerWindow?: number;
  /** Short dedup window rejecting identical bare self-sent task text (default: 30s). */
  duplicateWindowMs?: number;
  /** Grace window right after a self-sent turn ends to catch immediate self-chain re-drains (default: 3s). */
  selfChainGraceMs?: number;
}

export interface SelfTaskCircuitBreaker {
  /** Evaluate a bare (non-trusted) self-sent task; admits and records if safe, or returns a breaker reason. */
  evaluateAndAdmit(input: {
    content: string;
    now: number;
    inReplyTo?: string | null;
    parentTaskId?: string | null;
  }): SelfLoopSkipReason | null;
  /** Mark entry into a self-sent task turn so nested/concurrent bare self-sends trip `self-chain`. */
  beginSelfTurn(taskId?: string): void;
  /** Mark exit from a self-sent task turn and arm the short post-turn self-chain grace window. */
  endSelfTurn(taskId?: string, now?: number): void;
  /** Snapshot for diagnostics/tests. */
  state(): { activeSelfTurns: number; recentCount: number; lastSelfTurnEndedAt: number | null };
}

export const DEFAULT_SELF_TASK_WINDOW_MS = 60_000;
export const DEFAULT_SELF_TASK_MAX_PER_WINDOW = 3;
export const DEFAULT_SELF_TASK_DUPLICATE_WINDOW_MS = 30_000;
export const DEFAULT_SELF_CHAIN_GRACE_MS = 3_000;

function normalizeSelfTaskContent(content: string): string {
  return content.trim().replace(/\s+/g, " ");
}

/**
 * #6264 — Deterministic circuit breaker for bare (`meta === null`) self-sent tasks.
 *
 * Allows standalone local sentinels / scripts (even when arriving while a normal
 * human/peer task is running), while deterministically stopping:
 *   1. Nested or immediate consecutive self-chaining (`self-chain`, depth >= 1);
 *   2. Short-window identical content floods (`self-duplicate`);
 *   3. Short-window burst loops exceeding `maxPerWindow` (`self-rate-limit`).
 */
export function createSelfTaskCircuitBreaker(
  opts: SelfTaskCircuitBreakerOptions = {},
): SelfTaskCircuitBreaker {
  const windowMs = Math.max(1_000, opts.windowMs ?? DEFAULT_SELF_TASK_WINDOW_MS);
  const maxPerWindow = Math.max(1, opts.maxPerWindow ?? DEFAULT_SELF_TASK_MAX_PER_WINDOW);
  const duplicateWindowMs = Math.max(0, opts.duplicateWindowMs ?? DEFAULT_SELF_TASK_DUPLICATE_WINDOW_MS);
  const selfChainGraceMs = Math.max(0, opts.selfChainGraceMs ?? DEFAULT_SELF_CHAIN_GRACE_MS);

  let activeSelfTurns = 0;
  let lastSelfTurnEndedAt: number | null = null;
  const recentAdmitted: Array<{ at: number; normalized: string }> = [];
  const recentSelfTaskIds = new Set<string>();

  const prune = (now: number) => {
    const cutoff = now - Math.max(windowMs, duplicateWindowMs);
    while (recentAdmitted.length > 0 && recentAdmitted[0]!.at < cutoff) {
      recentAdmitted.shift();
    }
    if (recentSelfTaskIds.size > 64) {
      const oldest = recentSelfTaskIds.values().next().value;
      if (oldest) recentSelfTaskIds.delete(oldest);
    }
  };

  return {
    evaluateAndAdmit({ content, now, inReplyTo, parentTaskId }) {
      prune(now);

      // (a) Self-Chain Guard: nested/concurrent self turn, immediate post-self-turn chain,
      //     reply-linked self task, or child of a self-sent task.
      if (inReplyTo && String(inReplyTo).trim()) return "self-chain";
      if (parentTaskId && recentSelfTaskIds.has(String(parentTaskId).trim())) return "self-chain";
      if (activeSelfTurns > 0) return "self-chain";
      if (lastSelfTurnEndedAt !== null && now - lastSelfTurnEndedAt <= selfChainGraceMs) {
        return "self-chain";
      }

      // (b) Short-window identical-content dedup guard.
      const normalized = normalizeSelfTaskContent(content);
      if (duplicateWindowMs > 0 && normalized) {
        const dupCutoff = now - duplicateWindowMs;
        if (recentAdmitted.some((r) => r.at >= dupCutoff && r.normalized === normalized)) {
          return "self-duplicate";
        }
      }

      // (c) Short-window burst rate-limit guard.
      const rateCutoff = now - windowMs;
      const inWindow = recentAdmitted.filter((r) => r.at >= rateCutoff).length;
      if (inWindow >= maxPerWindow) {
        return "self-rate-limit";
      }

      recentAdmitted.push({ at: now, normalized });
      return null;
    },
    beginSelfTurn(taskId) {
      activeSelfTurns += 1;
      if (taskId && taskId.trim()) recentSelfTaskIds.add(taskId.trim());
    },
    endSelfTurn(_taskId, now = Date.now()) {
      activeSelfTurns = Math.max(0, activeSelfTurns - 1);
      lastSelfTurnEndedAt = now;
    },
    state() {
      return {
        activeSelfTurns,
        recentCount: recentAdmitted.length,
        lastSelfTurnEndedAt,
      };
    },
  };
}

export interface InboundSkipInput {
  alias: string;
  from: string;
  content: string;
  msgType?: string;
  /** IM bridge rows (Feishu, Telegram, etc.) are sent under the node's own alias on purpose. */
  imBridge: boolean;
  /** #6264 — Explicit trusted external trigger (meta.im.bridge / allow_self / external_trigger / trigger / source). */
  trustedSelfTrigger?: boolean;
  /** #6264 — Optional circuit-breaker verdict for bare self-sent tasks. */
  selfLoopReason?: SelfLoopSkipReason | null;
  /** Last time this node replied to `from` (ms), for the chatter cooldown. */
  lastReplyAt?: number;
  now: number;
  cooldownMs: number;
  isLowValue: (text: string) => boolean;
}

/**
 * Inbound filter. Returns the skip reason, or null when the row must reach
 * the runtime.
 *
 * 0-tolerance echo guards (`reply` from self, `own-prefix` `[<alias>]`) always
 * hold. Bare self-sent `task` rows from local sentinels are permitted unless
 * tripped by the self-chain / rate-limit / duplicate circuit breaker (#6264).
 */
export function classifyInboundSkip(input: InboundSkipInput): string | null {
  const { alias, from, content, msgType } = input;
  const trustedSelf = Boolean(input.imBridge || input.trustedSelfTrigger);
  if (content.startsWith(`[${alias}]`)) return "own-prefix";
  if (from === alias) {
    if (msgType === "reply") return "self";
    if (!trustedSelf && !messageCarriesTask(msgType)) return "self";
    if (!trustedSelf && input.selfLoopReason) return input.selfLoopReason;
  }
  const actionable = msgType === "task" || msgType === "broadcast" || msgType === "reply";
  // Don't cooldown explicit tasks — humans often send rapid follow-ups from
  // Dashboard, and terminal peer replies must reach the runtime even when
  // short or rapid. Apply cooldown only to non-actionable chatter.
  if (!actionable && from !== "hub" && from !== "api") {
    if (input.lastReplyAt && input.now - input.lastReplyAt < input.cooldownMs) return "cooldown";
  }
  // Only apply low-value/agent-chatter filter to non-task types. Tasks are
  // explicit human or system requests and must always be processed.
  if (!actionable && input.isLowValue(content)) return "low-value-inbound";
  return null;
}

export const SELF_TASK_CLOSE_REASON =
  "skipped by agent-node: self-sent task (sender is this node; reply-loop guard), no turn ran. "
  + "To wake a node later, use a Hub scheduled task or /aloop instead of send_task to yourself. (#519)";

export const SELF_CHAIN_CLOSE_REASON =
  "skipped by agent-node: self-sent task blocked by self-chain circuit breaker (nested/consecutive self-trigger; reply-loop guard), no turn ran. "
  + "Use a Hub scheduled task, /aloop, or pass meta.allow_self=true for trusted external triggers. (#519/#6264)";

export const SELF_RATE_LIMIT_CLOSE_REASON =
  "skipped by agent-node: self-sent task blocked by short-window rate-limit circuit breaker (reply-loop guard), no turn ran. "
  + "Pass meta.allow_self=true or meta.trigger for trusted external triggers. (#519/#6264)";

export const SELF_DUPLICATE_CLOSE_REASON =
  "skipped by agent-node: duplicate self-sent task within short dedup window (reply-loop guard), no turn ran. (#519/#6264)";

export const OWN_PREFIX_CLOSE_REASON =
  "skipped by agent-node: task text starts with this node's own reply prefix (echo of its own reply; reply-loop guard), no turn ran. (#519)";

/** Close reason for a filter verdict, or null when the verdict does not close a task. */
export function skipCloseReason(reason: string): string | null {
  if (reason === "self") return SELF_TASK_CLOSE_REASON;
  if (reason === "self-chain") return SELF_CHAIN_CLOSE_REASON;
  if (reason === "self-rate-limit") return SELF_RATE_LIMIT_CLOSE_REASON;
  if (reason === "self-duplicate") return SELF_DUPLICATE_CLOSE_REASON;
  if (reason === "own-prefix") return OWN_PREFIX_CLOSE_REASON;
  return null;
}

export type CloseOutcome =
  | { kind: "closed"; tool: "cancel_task" | "report_completion" }
  | { kind: "not-closed"; tool: "cancel_task" | "report_completion"; detail: string }
  | { kind: "not-applicable"; detail: string }
  | { kind: "error"; tool: "cancel_task" | "report_completion"; detail: string };

/**
 * Terminalize a task the inbound filter refused to run. `cancelled` (not
 * `failed`): nothing went wrong, the node declined it on purpose. cancel_task
 * writes no inbox row, so this cannot wake anyone — including this node.
 */
export async function closeSkippedTask(
  call: HubToolCall,
  input: { taskId: string; msgType?: string; reason: string },
): Promise<CloseOutcome> {
  const closeReason = skipCloseReason(input.reason);
  if (!closeReason) return { kind: "not-applicable", detail: `reason ${input.reason} does not close a task` };
  if (!messageCarriesTask(input.msgType)) return { kind: "not-applicable", detail: `type ${input.msgType} carries no task` };
  if (!input.taskId) return { kind: "not-applicable", detail: "no task id" };
  try {
    const res = await call("cancel_task", { task_id: input.taskId, reason: closeReason });
    if (res && typeof res === "object" && res.ok === true) return { kind: "closed", tool: "cancel_task" };
    // ok:false = the row was already terminal (or not visible); nothing left open by us.
    return { kind: "not-closed", tool: "cancel_task", detail: JSON.stringify(res ?? null).slice(0, 200) };
  } catch (e: any) {
    return { kind: "error", tool: "cancel_task", detail: String(e?.message ?? e).slice(0, 200) };
  }
}

/**
 * Terminalize a task whose turn ran but whose reply was withheld as low-value.
 * report_completion moves the task to `replied` with the result text and does
 * NOT insert an inbox reply, so the sender is not woken by an acknowledgement.
 */
export async function closeLowValueTask(
  call: HubToolCall,
  input: { alias: string; taskId: string; msgType?: string; result: string },
): Promise<CloseOutcome> {
  if (!messageCarriesTask(input.msgType)) return { kind: "not-applicable", detail: `type ${input.msgType} carries no task` };
  if (!input.taskId) return { kind: "not-applicable", detail: "no task id" };
  const trimmed = input.result.trim();
  const result = `${trimmed || "(empty reply)"} [low-value reply withheld from sender by agent-node (#519)]`.slice(0, 4000);
  try {
    await call("report_completion", { alias: input.alias, task: input.taskId, result });
    return { kind: "closed", tool: "report_completion" };
  } catch (e: any) {
    return { kind: "error", tool: "report_completion", detail: String(e?.message ?? e).slice(0, 200) };
  }
}

/**
 * #6264 — Terminalize a completed non-IM-bridge self-sent task without inserting
 * an inbox reply row or pushing a self-wakeup SSE event (`report_completion` writes
 * the result onto the task row directly, preventing reply-loops at the source).
 */
export async function closeSelfTaskWithoutWakeup(
  call: HubToolCall,
  input: { alias: string; taskId: string; msgType?: string; result: string; failed?: boolean },
): Promise<CloseOutcome> {
  if (!messageCarriesTask(input.msgType)) return { kind: "not-applicable", detail: `type ${input.msgType} carries no task` };
  if (!input.taskId) return { kind: "not-applicable", detail: "no task id" };
  const trimmed = input.result.trim();
  const body = trimmed || (input.failed ? "(task failed)" : "(empty reply)");
  const result = (input.failed && !body.startsWith("[failed]") ? `[failed] ${body}` : body).slice(0, 4000);
  try {
    await call("report_completion", { alias: input.alias, task: input.taskId, result });
    return { kind: "closed", tool: "report_completion" };
  } catch (e: any) {
    return { kind: "error", tool: "report_completion", detail: String(e?.message ?? e).slice(0, 200) };
  }
}

export function formatCloseOutcome(taskId: string, outcome: CloseOutcome): string {
  switch (outcome.kind) {
    case "closed": return `closed task ${taskId} via ${outcome.tool} (#519)`;
    case "not-closed": return `task ${taskId} not closed by ${outcome.tool} (already terminal?): ${outcome.detail}`;
    case "not-applicable": return `task ${taskId} left as-is: ${outcome.detail}`;
    case "error": return `failed to close task ${taskId} via ${outcome.tool}: ${outcome.detail}`;
  }
}
