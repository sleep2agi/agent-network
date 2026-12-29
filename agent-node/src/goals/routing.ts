import { parseGoalCommand } from "./parser";

// "antigravity" 来自 runtimeBucket()（agy / antigravity-acp）；不是 native Codex TUI，
// 所以 /goal 走的还是 Agent Network 调度路径（与 #3677 同一处改动）。
export type GoalRoutingRuntime = "claude" | "codex" | "grok" | "opencode" | "codex-app-server" | "antigravity" | "pi";

export interface ReplyMessageProvenance {
  messageType: string;
  interactiveDashboardTask: boolean;
}

const ANET_SCHEDULE_COMMAND_RE = /^\s*\/(?:agoal|aloop)\b/i;
const LEGACY_SCHEDULE_COMMAND_RE = /^\s*\/(?:goal|loop)\b/i;
const NATIVE_CODEX_GOAL_COMMAND_RE = /^\s*\/goal\b/i;

export const LEGACY_ANET_SCHEDULE_NOTICE =
  "提示：/goal 和 /loop 仅在非 Dashboard 路径处于兼容期；Agent Network 定时请改用 /aloop <间隔> <任务>。";

export const DASHBOARD_NATIVE_SCHEDULE_NOTICE =
  "提示：此 /goal 或 /loop 已原样交给节点 runtime；如需 Agent Network 定时任务，请用 /aloop <间隔> <任务>。";

/**
 * Select the Agent Network scheduled-goal path.
 *
 * Codex TUI owns `/goal` regardless of message provenance. CommHub relays do
 * not always carry Dashboard metadata (for example older desktop clients and
 * node-to-node forwarding), so provenance is not a safe routing boundary for
 * a native Codex command. Agent Network scheduling remains explicitly under
 * `/agoal` and `/aloop`.
 *
 * Authenticated Dashboard chat additionally owns the unprefixed vendor
 * command namespace for every runtime: `/goal` and `/loop` pass through.
 *
 * Non-Dashboard traffic retains `/goal` + `/loop` temporarily so existing
 * node-to-node automations do not silently change behavior. The caller adds a
 * deterministic migration notice through appendLegacyScheduledGoalNotice().
 */
export function shouldCreateScheduledGoal(
  content: string,
  runtime: GoalRoutingRuntime,
  interactiveDashboardTask: boolean,
): boolean {
  if (ANET_SCHEDULE_COMMAND_RE.test(content || "")) return true;
  if (!LEGACY_SCHEDULE_COMMAND_RE.test(content || "")) return false;
  if (runtime === "codex-app-server" && NATIVE_CODEX_GOAL_COMMAND_RE.test(content || "")) return false;
  return !interactiveDashboardTask;
}

/** Add a visible compatibility warning to old non-Dashboard scheduler names. */
export function appendLegacyScheduledGoalNotice(
  replyText: string,
  content: string,
  interactiveDashboardTask: boolean,
): string {
  if (interactiveDashboardTask || !LEGACY_SCHEDULE_COMMAND_RE.test(content || "")) return replyText;
  return `${LEGACY_ANET_SCHEDULE_NOTICE}\n\n${replyText}`;
}

/**
 * Dashboard `/goal` + `/loop` are native pass-through commands. If an old
 * scheduler-shaped interval is present, say so explicitly after the native
 * turn instead of silently changing `/loop` from ANet scheduling to native
 * runtime behavior. Put the notice first so the outer reply cap retains it.
 */
export function appendDashboardNativeScheduleNotice(
  replyText: string,
  content: string,
  interactiveDashboardTask: boolean,
): string {
  if (!interactiveDashboardTask || !LEGACY_SCHEDULE_COMMAND_RE.test(content || "")) return replyText;
  if (!parseGoalCommand(content).ok) return replyText;
  return `${DASHBOARD_NATIVE_SCHEDULE_NOTICE}\n\n${replyText}`;
}

/** Compose the Dashboard migration notice before ordinary reply filtering. */
export function prepareDashboardNativeSlashReply(
  replyText: string,
  content: string,
  provenance: ReplyMessageProvenance,
  failed: boolean,
  isLowValueReply: (text: string) => boolean,
): { text: string; shouldDeliver: boolean } {
  const { interactiveDashboardTask, messageType } = provenance;
  const text = appendDashboardNativeScheduleNotice(replyText, content, interactiveDashboardTask);
  // The Hub-stamped Dashboard provenance is the authorization fact here; an
  // agent alias or task type alone is not enough to bypass chatter filtering.
  const humanDashboardRequest = interactiveDashboardTask
    && (messageType === "task" || messageType === "broadcast");
  return { text, shouldDeliver: failed || humanDashboardRequest || !isLowValueReply(text) };
}
