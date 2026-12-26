// #3822 — 观测单轮 agy ACP 实时工具事件，检测后台命令/工具未完结即 end_turn 的提前收尾。

export const DEFAULT_AGY_BG_MAX_ROUNDS = 3;
export const DEFAULT_AGY_BG_DELAY_MS = 3_000;
export const DEFAULT_AGY_BG_MAX_WAIT_MS = 180_000;
export const AGY_INCOMPLETE_BACKGROUND_TAG = "[INCOMPLETE_BACKGROUND_TASK]";

export interface AgyBackgroundContinuationOptions {
  /** 检测到未完结后台任务后的最大续跑轮数（默认 3；0 表示仅告警不续跑）。 */
  maxRounds?: number;
  /** 每轮续跑前的等待间隔（默认 3000ms）。 */
  delayMs?: number;
  /** 续跑阶段总墙钟等待上限（默认 180000ms，同时受剩余 timeoutMs 约束）。 */
  maxWaitMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface AgyBackgroundWorkSnapshot {
  hasPending: boolean;
  count: number;
  items: { id: string; label: string }[];
}

const ACTIVE_STATUSES = new Set(["in_progress", "pending", "running", "queued"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "error", "cancelled", "canceled"]);
const BG_HANDOFF_RE =
  /\brunning\s+as\s+a\s+background\s+task\b|\bbackground\s+task(?:\s+with)?\s+(?:task\s+)?id\b|\bcontinu(?:es|ing)\s+running\s+in\s+the\s+background\b|\bbackground\s+command\s+(?:started|running)\b/i;
const STILL_RUNNING_RE = /\bstill\s+running\b|\bstatus\s*[:=]\s*["']?(?:running|in_progress|pending)\b/i;
const TERMINAL_OUTPUT_RE = /\b(?:completed|exited|finished|terminated|killed|not\s+found|no\s+running\s+tasks?)\b|\bexit\s+code\s*[:=]?\s*-?\d+/i;
const TASK_ID_RE = /(?:background\s+task(?:\s+with)?\s+(?:task\s+)?id|task[_\s-]?id)\s*[:=#]\s*([a-zA-Z0-9._:-]{1,64})/i;
const DAEMON_STR_RE = /["']?(?:IsDaemon|isDaemon|is_daemon)["']?\s*:\s*true\b/i;

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const asRec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function isDaemonInput(rawInput: unknown): boolean {
  if (typeof rawInput === "string") return DAEMON_STR_RE.test(rawInput);
  const rec = asRec(rawInput);
  return Boolean(rec && (rec.IsDaemon === true || rec.isDaemon === true || rec.is_daemon === true));
}

function extractText(v: unknown, depth = 0): string {
  if (depth > 3 || v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((x) => extractText(x, depth + 1)).filter(Boolean).join("\n");
  const rec = asRec(v);
  if (!rec) return "";
  for (const k of ["text", "output", "stdout", "message", "content"]) {
    const part = extractText(rec[k], depth + 1);
    if (part) return part;
  }
  return "";
}

function extractTaskId(rawInput: unknown, output: string): string | undefined {
  const rec = asRec(rawInput);
  const fromInput = nonEmpty(rec?.TaskId) ?? nonEmpty(rec?.taskId) ?? nonEmpty(rec?.task_id);
  return fromInput ? fromInput.slice(0, 64) : TASK_ID_RE.exec(output)?.[1];
}

function isManageTaskCall(label: string, rawInput: unknown): boolean {
  if (/manage_task/i.test(label)) return true;
  const rec = asRec(rawInput);
  const action = nonEmpty(rec?.Action ?? rec?.action)?.toLowerCase();
  return Boolean((action === "status" || action === "kill" || action === "list") &&
    (rec?.TaskId !== undefined || rec?.taskId !== undefined || action === "list"));
}

/** 单轮独立后台工具/任务状态追踪器；每轮续跑应新建实例，避免首轮历史粘滞。 */
export class AgyBackgroundTurnTracker {
  private readonly tools = new Map<string, { label: string; status: string; isDaemon: boolean }>();
  private readonly detached = new Map<string, string>();

  observe(update: Record<string, unknown>): void {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = nonEmpty(update.toolCallId) ?? nonEmpty(update.id);
    const label = nonEmpty(update.title) ?? nonEmpty(update.name) ?? nonEmpty(update.kind) ?? "tool";
    const status = (nonEmpty(update.status) ?? "").toLowerCase();
    const rawInput = update.rawInput ?? update.input;
    const prev = id ? this.tools.get(id) : undefined;
    const isDaemon = prev?.isDaemon === true || isDaemonInput(rawInput);
    const mergedLabel = prev?.label && label === "tool" ? prev.label : label;
    if (id) this.tools.set(id, { label: mergedLabel, status: status || prev?.status || "", isDaemon });
    const out = [extractText(update.rawOutput), extractText(update.content)].filter(Boolean).join("\n");
    if (isDaemon || !out) return;
    if (isManageTaskCall(mergedLabel, rawInput)) {
      const refId = extractTaskId(rawInput, out);
      if (STILL_RUNNING_RE.test(out)) this.detached.set(refId ?? id ?? "background-task", mergedLabel);
      else if (TERMINAL_OUTPUT_RE.test(out)) refId ? this.detached.delete(refId) : this.detached.clear();
    } else if (BG_HANDOFF_RE.test(out)) {
      this.detached.set(extractTaskId(undefined, out) ?? id ?? mergedLabel, mergedLabel);
    }
  }

  snapshot(): AgyBackgroundWorkSnapshot {
    const items = new Map<string, string>();
    for (const [id, t] of this.tools) {
      if (!t.isDaemon && ACTIVE_STATUSES.has(t.status) && !TERMINAL_STATUSES.has(t.status)) items.set(id, t.label);
    }
    for (const [id, label] of this.detached) if (!items.has(id)) items.set(id, label);
    const list = Array.from(items, ([id, label]) => ({ id, label }));
    return { hasPending: list.length > 0, count: list.length, items: list };
  }
}

export function buildBackgroundContinuationPrompt(snapshot: AgyBackgroundWorkSnapshot): string {
  const summary = snapshot.items.slice(0, 5).map((i) => `${i.label}(${i.id})`).join(", ");
  return [
    `上一轮响应结束时检测到仍有 ${snapshot.count} 个后台命令/任务尚未完成${summary ? `：${summary}` : ""}。`,
    "请先通过 manage_task 检查既有后台任务状态，或等待其完成后汇总最终结果再回复。",
    "严禁重新执行已完成的前序步骤或重复触发有副作用的命令；若既有任务确已结束，请直接汇总最终结果。",
  ].join("\n");
}

export function appendIncompleteBackgroundNotice(reply: string, snapshot: AgyBackgroundWorkSnapshot): string {
  if (reply.includes(AGY_INCOMPLETE_BACKGROUND_TAG)) return reply;
  const notice = `⚠️ ${AGY_INCOMPLETE_BACKGROUND_TAG} 检测到仍有 ${snapshot.count} 个后台命令/任务尚未完成，以上仅阶段性进展，最终结果可能不完整。`;
  return reply.trim() ? `${reply.trimEnd()}\n\n${notice}` : notice;
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
