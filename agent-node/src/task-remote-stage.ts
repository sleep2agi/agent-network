// #6007 / #6057 — Throttled, deduplicated, strictly-redacted remote task progress reporting.
//
// Pushes lightweight, metadata-only step summaries (`starting` | `thinking` | `tool` | `responding`)
// to Hub's memory-only `POST /api/tasks/:id/stage` endpoint so mobile and remote desktop clients
// see live progress during long turns without any DB write amplification.
//
// Invariants:
//   - >= 1.5s throttle per task for low-priority stages (`starting`/`thinking`/`responding`) with
//     trailing coalesce so rapid thought/message chunks never flood Hub.
//   - High-priority fidelity for `stage === "tool"`: tool steps live in a bounded FIFO queue and
//     are NEVER overwritten by `thinking` / `responding` within the throttle window; paced within
//     Hub's per-task token bucket (burst 4 @ 250ms, sustained @ 500ms) and serialized in-flight so
//     Hub never drops out-of-order steps.
//   - Strict deduplication on `(stage, detail)` for non-tool stages, and `(stage, detail, callId)`
//     for tool calls so consecutive calls to the same tool with different `callId`s are preserved.
//   - Strict sanitization: single-line, <= 120 Unicode chars, never leaks tokens/secrets/URLs/paths/stdout.
//   - Silent degradation on old Hubs (404/405/501 disables remote stage for the process with zero error spam).
//   - Non-blocking: fire-and-forget with short timeout; errors never disrupt the model turn.

import type { LocalStreamLiveEvent } from "./runtime/local-ipc-bus";

export type RemoteTaskStage = "starting" | "thinking" | "tool" | "responding";

export const DEFAULT_REMOTE_STAGE_THROTTLE_MS = 1_500;
export const DEFAULT_REMOTE_STAGE_TOOL_INTERVAL_MS = 250;
export const DEFAULT_REMOTE_STAGE_TOOL_SUSTAINED_INTERVAL_MS = 500;
export const DEFAULT_REMOTE_STAGE_TOOL_BURST = 4;
export const DEFAULT_REMOTE_STAGE_MAX_TOOL_QUEUE = 12;
export const REMOTE_STAGE_DETAIL_MAX_CHARS = 120;

export interface RemoteTaskStageUpdate {
  stage: RemoteTaskStage;
  detail?: string;
  /** Optional runtime tool invocation ID (local-only, never sent on wire). */
  callId?: string;
}

export interface RemoteTaskStageWirePayload {
  taskId: string;
  stage: RemoteTaskStage;
  detail?: string;
  stepCount: number;
}

export interface RemoteTaskStageSendResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface SanitizeRemoteStageOptions {
  maxChars?: number;
  knownSecrets?: readonly (string | undefined | null)[];
}

/**
 * Redact secrets/tokens/URLs/local paths, collapse to a single line, and clamp to <= 120 chars.
 */
export function sanitizeRemoteStageDetail(
  raw: string,
  opts: SanitizeRemoteStageOptions = {},
): string {
  const maxChars = opts.maxChars ?? REMOTE_STAGE_DETAIL_MAX_CHARS;
  let text = String(raw ?? "");

  if (opts.knownSecrets?.length) {
    for (const secret of opts.knownSecrets) {
      if (typeof secret === "string" && secret.length >= 6 && text.includes(secret)) {
        text = text.split(secret).join("[REDACTED]");
      }
    }
  }

  text = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\b(?:ntok|utok|ghp|gho|ghu|ghs|github_pat|xai|sk)[_-][A-Za-z0-9_-]{6,}\b/gi, "[REDACTED]")
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\b(token|secret|password|passwd|api[_-]?key|authorization)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[REDACTED_URL]")
    .replace(/(?:[A-Za-z]:\\|~\/|\/(?:home|Users|root|srv|mnt|media|run|Volumes|private|var|tmp|etc|opt|usr)\/)[^\s"'<>:,)]+/g, "[REDACTED_PATH]")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

const SAFE_TOOL_IDENT_RE = /^[A-Za-z0-9_.-]{1,48}$/;
const ACP_KIND_LABELS: Record<string, string> = {
  read: "读取文件", edit: "编辑文件", delete: "删除文件", move: "移动文件",
  search: "搜索内容", execute: "执行命令", fetch: "网络请求", think: "深度思考",
};

function safeToolIdent(v: unknown): string | null {
  return typeof v === "string" && SAFE_TOOL_IDENT_RE.test(v.trim()) ? v.trim() : null;
}

function normalizeToolDisplayName(raw: string): string {
  const stripped = raw.replace(/^default_api:/, "");
  const mcp = stripped.match(/^mcp__([A-Za-z0-9_.-]{1,32})__([A-Za-z0-9_.-]{1,48})$/);
  return mcp ? `${mcp[1]}/${mcp[2]}` : stripped;
}

function extractSafeCallId(obj: Record<string, unknown>): string | undefined {
  for (const cand of [obj.toolCallId, obj.id, obj.call_id, obj.callId]) {
    if (typeof cand === "string" && cand.trim()) return cand.trim().slice(0, 128);
  }
  return undefined;
}

function formatToolStage(
  phase: "started" | "completed" | "failed",
  label: string | null,
  opts: SanitizeRemoteStageOptions,
  callId?: string,
): RemoteTaskStageUpdate {
  const prefix = phase === "completed" ? "工具完成" : phase === "failed" ? "工具异常" : "调用工具";
  const fallback = phase === "completed" ? "工具执行完成" : phase === "failed" ? "工具执行异常" : "正在调用工具…";
  return {
    stage: "tool",
    detail: label ? sanitizeRemoteStageDetail(`${prefix}: ${label}`, opts) : fallback,
    ...(callId ? { callId } : {}),
  };
}

function extractMcpToolLabelFromInput(rawInput: unknown): string | null {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
  const input = rawInput as Record<string, unknown>;
  const tool = safeToolIdent(input.ToolName ?? input.toolName ?? input.tool_name ?? input.tool);
  if (!tool) return null;
  const server = safeToolIdent(input.ServerName ?? input.serverName ?? input.server_name ?? input.server);
  return server ? `${server}/${tool}` : tool;
}

function extractSafeToolLabel(
  update: Record<string, unknown>,
  opts: SanitizeRemoteStageOptions = {},
): string | null {
  const server = safeToolIdent(update.server ?? update.serverName);
  for (const cand of [update.title, update.name, update.toolName, update.tool]) {
    if (typeof cand !== "string" || !cand.trim()) continue;
    const normalized = normalizeToolDisplayName(cand.trim());
    if (normalized === "call_mcp_tool") {
      const mcp = extractMcpToolLabelFromInput(update.rawInput);
      if (mcp) return sanitizeRemoteStageDetail(mcp, { ...opts, maxChars: 64 }) || null;
    }
    const label = cand === update.tool && server && SAFE_TOOL_IDENT_RE.test(normalized) ? `${server}/${normalized}` : normalized;
    const clean = sanitizeRemoteStageDetail(label, { ...opts, maxChars: 64 });
    if (clean) return clean;
  }
  const mcp = extractMcpToolLabelFromInput(update.rawInput);
  if (mcp) return sanitizeRemoteStageDetail(mcp, { ...opts, maxChars: 64 }) || null;
  if (typeof update.kind === "string") {
    const rawKind = update.kind.trim().toLowerCase();
    if (rawKind && rawKind !== "other") {
      return sanitizeRemoteStageDetail(ACP_KIND_LABELS[rawKind] ?? update.kind.trim(), { ...opts, maxChars: 64 }) || null;
    }
  }
  return null;
}

/** Map an ACP `session/update` payload to a safe remote stage summary (never leaks body/stdout). */
export function summarizeAcpUpdateForRemoteStage(
  update: Record<string, unknown>,
  opts: SanitizeRemoteStageOptions = {},
): RemoteTaskStageUpdate | null {
  const kind = update.sessionUpdate;
  if (kind === "agent_thought_chunk") return { stage: "thinking", detail: "正在思考…" };
  if (kind === "tool_call") {
    return formatToolStage("started", extractSafeToolLabel(update, opts), opts, extractSafeCallId(update));
  }
  if (kind === "tool_call_update") {
    const status = typeof update.status === "string" ? update.status : "";
    const phase = status === "completed" ? "completed" : (status === "failed" || status === "error") ? "failed" : "started";
    return formatToolStage(phase, extractSafeToolLabel(update, opts), opts, extractSafeCallId(update));
  }
  if (kind === "agent_message_chunk") return { stage: "responding", detail: "正在生成回复…" };
  return null;
}

/** Map an internal runtime lifecycle phase to a safe remote stage summary. */
export function summarizePhaseForRemoteStage(phase: string): RemoteTaskStageUpdate | null {
  if (
    phase === "spawning" ||
    phase === "connecting" ||
    phase === "loading_session" ||
    phase === "setting_model"
  ) {
    return { stage: "starting", detail: "正在启动运行时…" };
  }
  if (phase === "prompting" || phase === "thinking") {
    return { stage: "thinking", detail: "正在思考…" };
  }
  if (phase === "running_tool") {
    return { stage: "tool", detail: "正在调用工具…" };
  }
  if (phase === "responding") {
    return { stage: "responding", detail: "正在生成回复…" };
  }
  return null;
}

/** Map a Claude Agent SDK message to a safe remote stage summary (never leaks content). */
export function summarizeClaudeMessageForRemoteStage(
  message: unknown,
  opts: SanitizeRemoteStageOptions = {},
): RemoteTaskStageUpdate | null {
  if (!message || typeof message !== "object") return null;
  const m = message as Record<string, unknown>;
  if (m.type === "assistant" && m.message && typeof m.message === "object") {
    const content = (m.message as Record<string, unknown>).content;
    if (Array.isArray(content)) {
      for (let i = content.length - 1; i >= 0; i--) {
        const block = content[i];
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_use") {
          const name = typeof b.name === "string" ? sanitizeRemoteStageDetail(normalizeToolDisplayName(b.name.trim()), { ...opts, maxChars: 64 }) : "";
          return formatToolStage("started", name || null, opts, extractSafeCallId(b));
        }
        if (b.type === "thinking") {
          return { stage: "thinking", detail: "正在思考…" };
        }
        if (b.type === "text") {
          return { stage: "responding", detail: "正在生成回复…" };
        }
      }
    }
  }
  if (m.type === "stream_event" && m.event && typeof m.event === "object") {
    const ev = m.event as Record<string, unknown>;
    if (ev.type === "content_block_start" && ev.content_block && typeof ev.content_block === "object") {
      const cb = ev.content_block as Record<string, unknown>;
      if (cb.type === "tool_use") {
        const name = typeof cb.name === "string" ? sanitizeRemoteStageDetail(normalizeToolDisplayName(cb.name.trim()), { ...opts, maxChars: 64 }) : "";
        return formatToolStage("started", name || null, opts, extractSafeCallId(cb));
      }
      if (cb.type === "thinking") return { stage: "thinking", detail: "正在思考…" };
      if (cb.type === "text") return { stage: "responding", detail: "正在生成回复…" };
    }
  }
  return null;
}

/** Map a Codex SDK stream event to a safe remote stage summary (never leaks content/paths). */
export function summarizeCodexEventForRemoteStage(
  event: unknown,
  opts: SanitizeRemoteStageOptions = {},
): RemoteTaskStageUpdate | null {
  if (!event || typeof event !== "object") return null;
  const ev = event as Record<string, unknown>;
  const item = ev.item && typeof ev.item === "object" ? (ev.item as Record<string, unknown>) : null;
  if (!item) return null;
  const itemType = typeof item.type === "string" ? item.type : "";
  if (itemType === "reasoning") {
    return { stage: "thinking", detail: "正在思考…" };
  }
  if (itemType === "command_execution" || itemType === "mcp_tool_call" || itemType === "file_change" || itemType === "web_search") {
    const server = safeToolIdent(item.server);
    const rawTool = typeof item.tool === "string" && item.tool.trim() ? normalizeToolDisplayName(item.tool.trim()) : "";
    const labelRaw = rawTool ? (server && SAFE_TOOL_IDENT_RE.test(rawTool) ? `${server}/${rawTool}` : rawTool) : itemType;
    const label = sanitizeRemoteStageDetail(labelRaw, { ...opts, maxChars: 64 }) || itemType;
    const phase = ev.type !== "item.completed"
      ? "started"
      : ((itemType === "command_execution" && typeof item.exit_code === "number" && item.exit_code !== 0)
        || item.status === "failed" || item.status === "error") ? "failed" : "completed";
    return formatToolStage(phase, label, opts, extractSafeCallId(item));
  }
  if (itemType === "agent_message") return { stage: "responding", detail: "正在生成回复…" };
  return null;
}

/** Map a normalized LocalStreamLiveEvent (OpenCode co-presence / Codex App-Server) to a safe remote stage summary. */
export function summarizeLiveStreamEventForRemoteStage(
  event: LocalStreamLiveEvent,
  opts: SanitizeRemoteStageOptions = {},
): RemoteTaskStageUpdate | null {
  if (event.kind === "thinking") return { stage: "thinking", detail: "正在思考…" };
  if (event.kind === "text_delta") return { stage: "responding", detail: "正在生成回复…" };
  const label = typeof event.name === "string" && event.name.trim()
    ? sanitizeRemoteStageDetail(normalizeToolDisplayName(event.name.trim()), { ...opts, maxChars: 64 }) || null
    : null;
  const callId = typeof event.callId === "string" && event.callId.trim() ? event.callId.trim().slice(0, 128) : undefined;
  if (event.kind === "tool_start") return formatToolStage("started", label, opts, callId);
  if (event.kind === "tool_end") {
    return formatToolStage(event.status === "error" || event.status === "failed" ? "failed" : "completed", label, opts, callId);
  }
  return null;
}

export interface TaskRemoteStageReporterOptions {
  taskId: string | null;
  send: (payload: RemoteTaskStageWirePayload) => Promise<RemoteTaskStageSendResult>;
  minIntervalMs?: number;
  /** Short minimum spacing for high-priority `tool` steps (default min(250ms, minIntervalMs)). */
  toolMinIntervalMs?: number;
  /** Bounded FIFO queue capacity for high-priority `tool` steps (default 12). */
  maxToolQueue?: number;
  now?: () => number;
  knownSecrets?: readonly (string | undefined | null)[];
  isUnsupported?: () => boolean;
  onUnsupported?: () => void;
  debug?: (message: string) => void;
}

export interface TaskRemoteStageReporter {
  report(update: RemoteTaskStageUpdate): void;
  dispose(): void;
}

function isOldHubStageUnsupported(res: RemoteTaskStageSendResult): boolean {
  if (res.status === 405 || res.status === 501) return true;
  // Distinguish old Hub route-missing 404 ({ error: "not_found" } / plain text) from
  // new Hub task-level race 404 ({ ok: false, error: "task_not_found" }).
  if (res.status === 404) {
    return res.error !== "task_not_found";
  }
  return false;
}

type ToolStepPhase = "started" | "completed" | "failed";
interface QueuedStageItem { stage: RemoteTaskStage; detail?: string; key: string; callId?: string; toolPhase?: ToolStepPhase; }

function parseToolDetail(detail: string | undefined): { phase: ToolStepPhase; label: string | null } {
  if (!detail) return { phase: "started", label: null };
  if (detail.startsWith("调用工具: ")) return { phase: "started", label: detail.slice(6).trim() || null };
  if (detail.startsWith("工具完成: ")) return { phase: "completed", label: detail.slice(6).trim() || null };
  if (detail.startsWith("工具异常: ")) return { phase: "failed", label: detail.slice(6).trim() || null };
  if (detail === "工具执行完成") return { phase: "completed", label: null };
  if (detail === "工具执行异常") return { phase: "failed", label: null };
  return { phase: "started", label: null };
}

/**
 * Create a non-blocking, throttled (>= 1.5s default for non-tool stages), deduplicating
 * remote stage reporter for one logical Hub task.
 *
 * #6057: `stage === "tool"` updates have high priority in a bounded FIFO queue so rapid
 * `thinking` / `responding` chunks inside the throttle window never overwrite tool steps.
 */
export function createTaskRemoteStageReporter(
  opts: TaskRemoteStageReporterOptions,
): TaskRemoteStageReporter {
  const minIntervalMs = opts.minIntervalMs ?? DEFAULT_REMOTE_STAGE_THROTTLE_MS;
  const toolIntervalMs = opts.toolMinIntervalMs ?? Math.min(DEFAULT_REMOTE_STAGE_TOOL_INTERVAL_MS, minIntervalMs);
  const sustainedToolIntervalMs = Math.max(
    toolIntervalMs,
    Math.min(DEFAULT_REMOTE_STAGE_TOOL_SUSTAINED_INTERVAL_MS, minIntervalMs),
  );
  const maxToolQueue = Math.max(1, opts.maxToolQueue ?? DEFAULT_REMOTE_STAGE_MAX_TOOL_QUEUE);
  const now = opts.now ?? Date.now;

  let disposed = false;
  let localUnsupported = false;
  let lastSentAt = -Infinity;
  let lastSentKey = "";
  let stepCount = 0;
  let pendingState: QueuedStageItem | null = null;
  const toolQueue: QueuedStageItem[] = [];
  const labelByCallId = new Map<string, string>();
  let toolBurstTokens = DEFAULT_REMOTE_STAGE_TOOL_BURST;
  let lastBurstRefillAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerDueAt = Infinity;
  let inFlight: Promise<void> | null = null;

  const isDisabled = () => disposed || localUnsupported || !opts.taskId || Boolean(opts.isUnsupported?.());

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    timerDueAt = Infinity;
  };

  const rememberToolLabel = (callId: string, label: string) => {
    labelByCallId.delete(callId);
    labelByCallId.set(callId, label);
    while (labelByCallId.size > 64) {
      const oldest = labelByCallId.keys().next().value;
      if (!oldest) break;
      labelByCallId.delete(oldest);
    }
  };

  const refillToolBurst = (at: number) => {
    if (lastBurstRefillAt === -Infinity) {
      lastBurstRefillAt = at;
      return;
    }
    if (sustainedToolIntervalMs <= 0) {
      toolBurstTokens = DEFAULT_REMOTE_STAGE_TOOL_BURST;
      lastBurstRefillAt = at;
      return;
    }
    const delta = Math.max(0, at - lastBurstRefillAt);
    toolBurstTokens = Math.min(
      DEFAULT_REMOTE_STAGE_TOOL_BURST,
      toolBurstTokens + delta / sustainedToolIntervalMs,
    );
    lastBurstRefillAt = at;
  };

  const currentToolIntervalMs = (at: number): number => {
    refillToolBurst(at);
    return toolBurstTokens >= 1 ? toolIntervalMs : sustainedToolIntervalMs;
  };

  const handleSendResult = (res: RemoteTaskStageSendResult) => {
    if (!res.ok && res.status === 429) {
      toolBurstTokens = 0;
      lastBurstRefillAt = now();
    }
    if (!res.ok && isOldHubStageUnsupported(res)) {
      localUnsupported = true;
      clearTimer();
      toolQueue.length = 0;
      pendingState = null;
      opts.onUnsupported?.();
      opts.debug?.(
        `[remote-stage] hub returned HTTP ${res.status}${res.error ? ` (${res.error})` : ""}; silently disabling remote stage updates for this process`,
      );
    }
  };

  const handleSendError = (err: unknown) => {
    opts.debug?.(
      `[remote-stage] stage push ignored task=${opts.taskId!.slice(0, 8)}: ` +
      `${err instanceof Error ? err.message : String(err)}`,
    );
  };

  const dispatchNow = (stage: RemoteTaskStage, detail: string | undefined, key: string) => {
    if (isDisabled()) return;
    if (key === lastSentKey) return;

    const at = now();
    lastSentKey = key;
    lastSentAt = at;
    if (stage === "tool") {
      refillToolBurst(at);
      toolBurstTokens = Math.max(0, toolBurstTokens - 1);
    }
    stepCount += 1;
    const payload: RemoteTaskStageWirePayload = {
      taskId: opts.taskId!,
      stage,
      ...(detail ? { detail } : {}),
      stepCount,
    };

    if (!inFlight) {
      let settled = false;
      let p: Promise<void>;
      try {
        p = Promise.resolve(opts.send(payload)).then(handleSendResult);
      } catch (err: unknown) {
        p = Promise.reject(err);
      }
      const tracked = p.catch(handleSendError).finally(() => {
        settled = true;
        if (inFlight === tracked) inFlight = null;
      });
      if (!settled) inFlight = tracked;
      return;
    }

    const next = inFlight
      .then(() => {
        if (isDisabled()) return;
        return Promise.resolve(opts.send(payload)).then(handleSendResult).catch(handleSendError);
      })
      .finally(() => {
        if (inFlight === next) inFlight = null;
      });
    inFlight = next;
  };

  const armTimer = (at: number, waitMs: number) => {
    const clamped = Math.max(1, waitMs);
    const dueAt = at + clamped;
    if (timer && timerDueAt <= dueAt) return;
    clearTimer();
    timerDueAt = dueAt;
    timer = setTimeout(onTimer, clamped);
    timer.unref?.();
  };

  const scheduleNextFlush = () => {
    if (isDisabled()) return;
    const at = now();
    const elapsed = Math.max(0, at - lastSentAt);
    if (toolQueue.length > 0) {
      armTimer(at, currentToolIntervalMs(at) - elapsed);
      return;
    }
    if (pendingState) {
      if (pendingState.key === lastSentKey) { pendingState = null; clearTimer(); return; }
      armTimer(at, minIntervalMs - elapsed);
    }
  };

  const onTimer = () => {
    timer = null;
    timerDueAt = Infinity;
    if (isDisabled()) return;

    if (toolQueue.length > 0) {
      const nextTool = toolQueue.shift()!;
      dispatchNow(nextTool.stage, nextTool.detail, nextTool.key);
      if (pendingState && pendingState.key === lastSentKey) {
        pendingState = null;
      }
      scheduleNextFlush();
      return;
    }

    if (pendingState) {
      const next = pendingState;
      pendingState = null;
      dispatchNow(next.stage, next.detail, next.key);
    }
  };

  return {
    report(update: RemoteTaskStageUpdate) {
      if (isDisabled()) return;
      const sanitizeOpts = { knownSecrets: opts.knownSecrets };
      let detail = update.detail
        ? sanitizeRemoteStageDetail(update.detail, sanitizeOpts) || undefined
        : undefined;
      const callId =
        typeof update.callId === "string" && update.callId.trim()
          ? update.callId.trim().slice(0, 128)
          : undefined;

      if (update.stage === "tool") {
        let parsed = parseToolDetail(detail);
        if (callId) {
          if (parsed.label) {
            rememberToolLabel(callId, parsed.label);
          } else {
            const remembered = labelByCallId.get(callId);
            if (remembered) {
              const prefix =
                parsed.phase === "completed"
                  ? "工具完成"
                  : parsed.phase === "failed"
                    ? "工具异常"
                    : "调用工具";
              detail = sanitizeRemoteStageDetail(`${prefix}: ${remembered}`, sanitizeOpts) || detail;
              parsed = { phase: parsed.phase, label: remembered };
            }
          }
        }
        const key = callId ? `tool\0${detail ?? ""}\0${callId}` : `tool\0${detail ?? ""}`;
        const item: QueuedStageItem = {
          stage: "tool",
          detail,
          key,
          callId,
          toolPhase: parsed.phase,
        };

        // Any older queued low-priority state (`thinking` / `responding`) is superseded by this newer tool step.
        pendingState = null;

        if (toolQueue.length === 0) {
          if (key === lastSentKey) {
            clearTimer();
            return;
          }
          const at = now();
          const elapsed = at - lastSentAt;
          if (elapsed >= currentToolIntervalMs(at)) {
            clearTimer();
            dispatchNow(item.stage, item.detail, item.key);
            return;
          }
          toolQueue.push(item);
          scheduleNextFlush();
          return;
        }

        // Queue already holds pending tool step(s): dedup/coalesce same callId cleanly.
        if (callId) {
          const existingIdx = toolQueue.findIndex((q) => q.callId === callId);
          if (existingIdx >= 0) {
            const existing = toolQueue[existingIdx]!;
            if (existing.key === key) return;
            // Fast tool started and completed/failed while still queued: upgrade in place.
            if (existing.toolPhase === "started" && (parsed.phase === "completed" || parsed.phase === "failed")) {
              toolQueue[existingIdx] = item;
            }
            return;
          }
        }
        const tail = toolQueue[toolQueue.length - 1]!;
        if (tail.key === key) return;
        // Replace an untitled generic placeholder (`running_tool`) when a named tool immediately follows.
        if (!tail.callId && tail.detail === "正在调用工具…" && detail && detail !== "正在调用工具…") {
          toolQueue[toolQueue.length - 1] = item;
          return;
        }
        toolQueue.push(item);
        while (toolQueue.length > maxToolQueue) {
          const dropIdx = toolQueue.findIndex((q) => q.toolPhase === "completed" || q.toolPhase === "failed");
          toolQueue.splice(dropIdx >= 0 ? dropIdx : 0, 1);
        }
        scheduleNextFlush();
        return;
      }

      // Low-priority stages (`starting` | `thinking` | `responding`):
      // NEVER overwrite queued tool steps; coalesce to latest low-priority state after tools drain.
      const key = `${update.stage}\0${detail ?? ""}`;
      if (toolQueue.length > 0) {
        pendingState = { stage: update.stage, detail, key };
        return;
      }
      if (key === lastSentKey) {
        if (pendingState) {
          pendingState = null;
          clearTimer();
        }
        return;
      }

      const at = now();
      const elapsed = at - lastSentAt;
      if (elapsed >= minIntervalMs) {
        clearTimer();
        pendingState = null;
        dispatchNow(update.stage, detail, key);
        return;
      }

      pendingState = { stage: update.stage, detail, key };
      scheduleNextFlush();
    },
    dispose() {
      disposed = true;
      toolQueue.length = 0;
      pendingState = null;
      labelByCallId.clear();
      clearTimer();
    },
  };
}

/** Post one ephemeral stage update to Hub's memory-only `POST /api/tasks/:id/stage` endpoint. */
export async function postTaskStageToHub(opts: {
  commhubUrl: string;
  authToken?: string;
  payload: RemoteTaskStageWirePayload;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<RemoteTaskStageSendResult> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const baseUrl = opts.commhubUrl.replace(/\/+$/, "");
  const res = await fetchFn(
    `${baseUrl}/api/tasks/${encodeURIComponent(opts.payload.taskId)}/stage`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(opts.authToken ? { Authorization: `Bearer ${opts.authToken}` } : {}),
      },
      body: JSON.stringify({
        stage: opts.payload.stage,
        ...(opts.payload.detail ? { detail: opts.payload.detail } : {}),
        step_count: opts.payload.stepCount,
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 2_000),
    },
  );
  let error: string | undefined;
  if (!res.ok) {
    try {
      const parsed = (await res.json()) as { error?: unknown } | null;
      if (parsed && typeof parsed.error === "string" && parsed.error.trim()) {
        error = parsed.error.trim();
      }
    } catch {
      // Non-JSON error body (e.g. legacy proxy/Hub plain-text 404)
    }
  }
  return { ok: res.ok, status: res.status, ...(error ? { error } : {}) };
}
