// #6007 — Throttled, deduplicated, strictly-redacted remote task progress reporting.
//
// Pushes lightweight, metadata-only step summaries (`starting` | `thinking` | `tool` | `responding`)
// to Hub's memory-only `POST /api/tasks/:id/stage` endpoint so mobile and remote desktop clients
// see live progress during long turns without any DB write amplification.
//
// Invariants:
//   - >= 1.5s throttle per task with trailing coalesce so rapid chunks never flood Hub.
//   - Strict deduplication on `(stage, detail)`: 500 consecutive thought/message chunks emit once.
//   - Strict sanitization: single-line, <= 120 Unicode chars, never leaks tokens/secrets/URLs/paths/stdout.
//   - Silent degradation on old Hubs (404/405/501 disables remote stage for the process with zero error spam).
//   - Non-blocking: fire-and-forget with short timeout; errors never disrupt the model turn.

export type RemoteTaskStage = "starting" | "thinking" | "tool" | "responding";

export const DEFAULT_REMOTE_STAGE_THROTTLE_MS = 1_500;
export const REMOTE_STAGE_DETAIL_MAX_CHARS = 120;

export interface RemoteTaskStageUpdate {
  stage: RemoteTaskStage;
  detail?: string;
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
    .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|root|srv|mnt|media|run|Volumes|private|var|tmp|etc|opt)\/)[^\s"'<>:,)]+/g, "[REDACTED_PATH]")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

function extractSafeToolLabel(
  update: Record<string, unknown>,
  opts: SanitizeRemoteStageOptions = {},
): string | null {
  const candidates = [update.title, update.name, update.toolName, update.tool, update.kind];
  for (const cand of candidates) {
    if (typeof cand !== "string") continue;
    const trimmed = cand.trim();
    if (!trimmed) continue;
    const clean = sanitizeRemoteStageDetail(trimmed, { ...opts, maxChars: 64 });
    if (clean) return clean;
  }
  return null;
}

/** Map an ACP `session/update` payload to a safe remote stage summary (never leaks body/stdout). */
export function summarizeAcpUpdateForRemoteStage(
  update: Record<string, unknown>,
  opts: SanitizeRemoteStageOptions = {},
): RemoteTaskStageUpdate | null {
  const kind = update.sessionUpdate;
  if (kind === "agent_thought_chunk") {
    return { stage: "thinking", detail: "正在思考…" };
  }
  if (kind === "tool_call") {
    const label = extractSafeToolLabel(update, opts);
    return {
      stage: "tool",
      detail: label ? sanitizeRemoteStageDetail(`调用工具: ${label}`, opts) : "正在调用工具…",
    };
  }
  if (kind === "tool_call_update") {
    const label = extractSafeToolLabel(update, opts);
    const status = typeof update.status === "string" ? update.status : "";
    if (status === "completed") {
      return {
        stage: "tool",
        detail: label ? sanitizeRemoteStageDetail(`工具完成: ${label}`, opts) : "工具执行完成",
      };
    }
    if (status === "failed" || status === "error") {
      return {
        stage: "tool",
        detail: label ? sanitizeRemoteStageDetail(`工具异常: ${label}`, opts) : "工具执行异常",
      };
    }
    return {
      stage: "tool",
      detail: label ? sanitizeRemoteStageDetail(`调用工具: ${label}`, opts) : "正在调用工具…",
    };
  }
  if (kind === "agent_message_chunk") {
    return { stage: "responding", detail: "正在生成回复…" };
  }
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
          const name = typeof b.name === "string" ? sanitizeRemoteStageDetail(b.name, { ...opts, maxChars: 64 }) : "";
          return { stage: "tool", detail: name ? sanitizeRemoteStageDetail(`调用工具: ${name}`, opts) : "正在调用工具…" };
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
        const name = typeof cb.name === "string" ? sanitizeRemoteStageDetail(cb.name, { ...opts, maxChars: 64 }) : "";
        return { stage: "tool", detail: name ? sanitizeRemoteStageDetail(`调用工具: ${name}`, opts) : "正在调用工具…" };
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
    const label =
      typeof item.tool === "string" && item.tool.trim()
        ? sanitizeRemoteStageDetail(item.tool, { ...opts, maxChars: 64 })
        : itemType;
    return { stage: "tool", detail: sanitizeRemoteStageDetail(`调用工具: ${label}`, opts) };
  }
  if (itemType === "agent_message") {
    return { stage: "responding", detail: "正在生成回复…" };
  }
  return null;
}

export interface TaskRemoteStageReporterOptions {
  taskId: string | null;
  send: (payload: RemoteTaskStageWirePayload) => Promise<RemoteTaskStageSendResult>;
  minIntervalMs?: number;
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

/**
 * Create a non-blocking, throttled (>= 1.5s default), deduplicating remote stage reporter
 * for one logical Hub task.
 */
export function createTaskRemoteStageReporter(
  opts: TaskRemoteStageReporterOptions,
): TaskRemoteStageReporter {
  const minIntervalMs = opts.minIntervalMs ?? DEFAULT_REMOTE_STAGE_THROTTLE_MS;
  const now = opts.now ?? Date.now;

  let disposed = false;
  let localUnsupported = false;
  let lastSentAt = -Infinity;
  let lastSentKey = "";
  let stepCount = 0;
  let pending: { stage: RemoteTaskStage; detail?: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const isDisabled = () => disposed || localUnsupported || !opts.taskId || Boolean(opts.isUnsupported?.());

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const dispatchNow = (stage: RemoteTaskStage, detail: string | undefined) => {
    if (isDisabled()) return;
    const key = `${stage}\0${detail ?? ""}`;
    if (key === lastSentKey) return;

    lastSentKey = key;
    lastSentAt = now();
    stepCount += 1;
    const payload: RemoteTaskStageWirePayload = {
      taskId: opts.taskId!,
      stage,
      ...(detail ? { detail } : {}),
      stepCount,
    };

    void opts
      .send(payload)
      .then((res) => {
        if (!res.ok && isOldHubStageUnsupported(res)) {
          localUnsupported = true;
          clearTimer();
          pending = null;
          opts.onUnsupported?.();
          opts.debug?.(
            `[remote-stage] hub returned HTTP ${res.status}${res.error ? ` (${res.error})` : ""}; silently disabling remote stage updates for this process`,
          );
        }
      })
      .catch((err: unknown) => {
        opts.debug?.(
          `[remote-stage] stage push ignored task=${opts.taskId!.slice(0, 8)}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
        );
      });
  };

  return {
    report(update: RemoteTaskStageUpdate) {
      if (isDisabled()) return;
      const cleanDetail = update.detail
        ? sanitizeRemoteStageDetail(update.detail, { knownSecrets: opts.knownSecrets })
        : undefined;
      const detail = cleanDetail || undefined;
      const key = `${update.stage}\0${detail ?? ""}`;
      if (key === lastSentKey) {
        // Already the last emitted stage+detail; drop any superseded pending duplicate too.
        if (pending && `${pending.stage}\0${pending.detail ?? ""}` === key) {
          pending = null;
          clearTimer();
        }
        return;
      }

      const elapsed = now() - lastSentAt;
      if (elapsed >= minIntervalMs) {
        clearTimer();
        pending = null;
        dispatchNow(update.stage, detail);
        return;
      }

      // Within throttle window: coalesce to the latest stage+detail and flush at window end.
      pending = { stage: update.stage, detail };
      if (!timer) {
        const waitMs = Math.max(1, minIntervalMs - elapsed);
        timer = setTimeout(() => {
          timer = null;
          const next = pending;
          pending = null;
          if (next && !isDisabled()) {
            dispatchNow(next.stage, next.detail);
          }
        }, waitMs);
        timer.unref?.();
      }
    },
    dispose() {
      disposed = true;
      pending = null;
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
