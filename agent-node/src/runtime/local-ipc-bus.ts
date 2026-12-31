// #5995 — agent-node 本机私有 IPC v1 实时过程流总线与脱敏管线。
//
// 安全硬约束（红线 e / f）：
//   1. 严格管线顺序：「① 全量脱敏 → ② 按 UTF-8 字节截断（≤ 4 KiB）→ ③ 序列化出站」；
//      绝不先截断再脱敏（避免半截 token 逃逸正则）。
//   2. 复用 node-logs.ts（基于 credential-redaction.ts + #5987 log-redaction-fixtures.json）
//      并注入本进程已知凭据值与本机 IPC 握手 token，确保任何明文密钥与 IPC token 零泄露。
//   3. 环形缓冲严格双上限：最多 200 条事件且总序列化字节 ≤ 512 KiB，杜绝内存泄漏。

import { createLogRedactor, type LogRedactor } from "./node-logs";

export const LOCAL_IPC_EVENT_TEXT_MAX_BYTES = 4 * 1024;
export const LOCAL_IPC_RING_MAX_EVENTS = 200;
export const LOCAL_IPC_RING_MAX_BYTES = 512 * 1024;

export type LocalIpcNodeState = "idle" | "working";

export type LocalIpcPhase =
  | "idle"
  | "spawning"
  | "connecting"
  | "loading_session"
  | "setting_model"
  | "prompting"
  | "thinking"
  | "running_tool"
  | "streaming";

export type LocalIpcEventKind =
  | "public_summary"
  | "phase"
  | "thinking"
  | "tool_start"
  | "tool_end"
  | "text_delta"
  | "stdout"
  | "turn_state"
  | "task_completed"
  | "dropped";

export interface LocalIpcAttachmentMeta {
  type: "file" | "image";
  file_id?: string;
  name?: string;
  mime?: string;
  size?: number;
  local_rel_path?: string;
  local_only?: boolean;
  local_node_id?: string;
}

/**
 * #6012 — Whitelist attachment metadata fields for local IPC broadcast (`task_completed` etc.):
 * preserves `local_rel_path`, `local_only`, `local_node_id` alongside `file_id`/`name`/`mime`/`size`,
 * while stripping any host absolute `path` or unknown fields.
 */
export function sanitizeLocalIpcAttachments(
  raw: ReadonlyArray<Record<string, unknown>> | null | undefined,
): LocalIpcAttachmentMeta[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: LocalIpcAttachmentMeta[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const type = item.type === "image" ? "image" : "file";
    const entry: LocalIpcAttachmentMeta = { type };
    if (typeof item.file_id === "string" && item.file_id.length > 0) entry.file_id = item.file_id;
    if (typeof item.name === "string" && item.name.length > 0) entry.name = item.name;
    if (typeof item.mime === "string" && item.mime.length > 0) entry.mime = item.mime;
    if (typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0) entry.size = item.size;
    const relPath = typeof item.local_rel_path === "string" && item.local_rel_path.length > 0 ? item.local_rel_path : "";
    const nodeId = typeof item.local_node_id === "string" && item.local_node_id.trim().length > 0 ? item.local_node_id.trim() : "";
    // Blocker #9 — Never broadcast an unbound local_rel_path without a real local_node_id.
    if (relPath && nodeId) {
      entry.local_rel_path = relPath;
      entry.local_node_id = nodeId;
      if (typeof item.local_only === "boolean") entry.local_only = item.local_only;
    }
    if (!entry.file_id && !entry.local_rel_path) continue;
    out.push(entry);
  }
  return out;
}

export interface LocalIpcEventFrame {
  type: "event";
  seq: number;
  ts: string;
  task_id: string | null;
  kind: LocalIpcEventKind;
  data: Record<string, unknown>;
}

export interface LocalIpcStatusSnapshot {
  state: LocalIpcNodeState;
  phase: LocalIpcPhase;
  active_task_id: string | null;
  last_seq: number;
}

const TRUNCATED_SUFFIX = "…[truncated]";

/** 按 UTF-8 字节安全截断（不劈开多字节字符），保证总字节 ≤ maxBytes。 */
export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const totalBytes = Buffer.byteLength(input, "utf8");
  if (totalBytes <= maxBytes) return input;
  const suffixBytes = Buffer.byteLength(TRUNCATED_SUFFIX, "utf8");
  if (maxBytes <= suffixBytes) {
    return Buffer.from(input, "utf8").subarray(0, maxBytes).toString("utf8");
  }
  const budget = maxBytes - suffixBytes;
  // 按 Unicode code point 累加 UTF-8 字节，避免半个 UTF-8 序列变成 U+FFFD。
  let acc = "";
  let used = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > budget) break;
    acc += ch;
    used += chBytes;
  }
  return `${acc}${TRUNCATED_SUFFIX}`;
}

// Bounded scheme + non-overlapping userinfo classes guarantee strictly linear matching.
const SENSITIVE_URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{0,24}:\/\/)[^\s:@/]+:[^@\s/]+@/gi;

// Unprefixed suffix matcher (zero variable-length prefix → O(n), zero backtracking).
const SENSITIVE_PATH_SUFFIX_RE =
  /(?:\.anet[\\/]nodes[\\/][^\s"'`<>|\\/]+[\\/](?:secrets\.env|node-secrets\.json|vault-grants\.json)|\.codex[\\/]auth\.json|\.ssh[\\/]id_[A-Za-z0-9._-]+)/gi;

function isPathPrefixBoundary(ch: string): boolean {
  return (
    ch <= " "
    || ch === '"'
    || ch === "'"
    || ch === "`"
    || ch === "<"
    || ch === ">"
    || ch === "|"
    || ch === "="
    || ch === ","
    || ch === ";"
    || ch === "("
    || ch === ")"
    || ch === "["
    || ch === "]"
    || ch === "{"
    || ch === "}"
  );
}

/**
 * Strictly O(n) sensitive credential path redactor (Unix & Windows).
 * Matches only the anchored secret-store suffix first, then walks backwards
 * within the current token to cover any leading directory/drive prefix without
 * regex backtracking on long slash-heavy payloads.
 */
function redactSensitivePaths(text: string): string {
  SENSITIVE_PATH_SUFFIX_RE.lastIndex = 0;
  let match = SENSITIVE_PATH_SUFFIX_RE.exec(text);
  if (!match) return text;
  let out = "";
  let lastCopied = 0;
  while (match) {
    let start = match.index;
    const end = start + match[0].length;
    if (start > lastCopied && (text[start - 1] === "/" || text[start - 1] === "\\")) {
      while (start > lastCopied) {
        const ch = text[start - 1]!;
        if (isPathPrefixBoundary(ch)) break;
        if (ch === ":") {
          const isWinDrive =
            start >= lastCopied + 2
            && /[A-Za-z]/.test(text[start - 2]!)
            && (text[start] === "\\" || text[start] === "/");
          if (!isWinDrive) break;
        }
        start -= 1;
      }
    }
    out += text.slice(lastCopied, start);
    out += "[REDACTED_PATH]";
    lastCopied = end;
    match = SENSITIVE_PATH_SUFFIX_RE.exec(text);
  }
  out += text.slice(lastCopied);
  return out;
}

/** 严格顺序：① 全量脱敏 → ② 截断至 ≤ maxBytes（默认 4 KiB）。 */
export function redactAndTruncateText(
  raw: string,
  redactor: LogRedactor,
  maxBytes = LOCAL_IPC_EVENT_TEXT_MAX_BYTES,
): string {
  if (!raw) return "";
  let redacted = redactor.redact(raw);
  SENSITIVE_URL_USERINFO_RE.lastIndex = 0;
  redacted = redacted.replace(SENSITIVE_URL_USERINFO_RE, "$1[REDACTED]@");
  redacted = redactSensitivePaths(redacted);
  return truncateUtf8Bytes(redacted, maxBytes);
}

/** 递归对事件 data 对象中的所有字符串执行「先全量脱敏、再截断 ≤ 4 KiB」。 */
export function sanitizeEventData(
  data: Record<string, unknown>,
  redactor: LogRedactor,
  maxBytes = LOCAL_IPC_EVENT_TEXT_MAX_BYTES,
  depth = 0,
): Record<string, unknown> {
  if (depth > 4 || !data || typeof data !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === "string") {
      out[k] = redactAndTruncateText(v, redactor, maxBytes);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.slice(0, 32).map((item) => {
        if (typeof item === "string") return redactAndTruncateText(item, redactor, maxBytes);
        if (typeof item === "number" || typeof item === "boolean" || item === null) return item;
        if (item && typeof item === "object") {
          return sanitizeEventData(item as Record<string, unknown>, redactor, maxBytes, depth + 1);
        }
        return String(item);
      });
    } else if (v && typeof v === "object") {
      out[k] = sanitizeEventData(v as Record<string, unknown>, redactor, maxBytes, depth + 1);
    }
  }
  return out;
}

export interface LocalStreamBusOptions {
  /** 每次构造/刷新脱敏器时读取已知凭据值（如 node token、env 密钥）。 */
  getKnownSecrets?: () => Iterable<string | null | undefined>;
  /** 进程 env，用于自动收集 TOKEN/KEY/SECRET/PASSWORD 键对应的值。 */
  env?: Record<string, string | undefined>;
  maxEvents?: number;
  maxBytes?: number;
  now?: () => Date;
}

export interface LocalStreamBus {
  /** 追加额外需要强屏蔽的精确值（例如本机 IPC 握手 token）并刷新脱敏器。 */
  addKnownSecret(secret: string): void;
  /** 凭据热更新后重新拉取已知凭据集合。 */
  refreshRedactor(): void;
  /** 当前是否存在活跃的本机 IPC 订阅者（零订阅时热路径可跳过脱敏与缓冲）。 */
  hasSubscribers(): boolean;
  /** 脱敏 + 截断单段文本（供外部诊断/错误消息复用）。 */
  redactText(text: string, maxBytes?: number): string;
  /**
   * 发射一条实时过程事件：
   * - `phase` / `turn_state` 低频生命周期事件始终入环形缓冲并更新状态快照；
   * - 高频流事件（`text_delta` / `thinking` / `tool_start` / `tool_end` / `stdout`）
   *   在**无订阅者时跳过脱敏、截断与缓冲**（仅轻量更新内存状态快照并返回 `null`），避免挤占服务端热路径；
   *   有订阅者时执行「先全量脱敏 → 再 UTF-8 截断 → 入环形缓冲并广播」。
   */
  emit(kind: LocalIpcEventKind, data: Record<string, unknown>, taskId?: string | null): LocalIpcEventFrame | null;
  /** 发射当前阶段变化事件（消除 ACP 等启动黑盒；无 detail 的重复阶段自动去重）。 */
  emitPhase(phase: LocalIpcPhase, taskId?: string | null, detail?: string): LocalIpcEventFrame | null;
  /** 获取当前节点实时状态快照（供 `status` 命令返回）。 */
  snapshot(): LocalIpcStatusSnapshot;
  /** 返回环形缓冲中 `seq > afterSeq` 的历史事件（供 `subscribe` 断线续推）。 */
  replayAfter(afterSeq: number): { events: LocalIpcEventFrame[]; replayFromSeq: number; latestSeq: number };
  /** 订阅实时事件；返回取消订阅函数。 */
  subscribe(listener: (frame: LocalIpcEventFrame) => void): () => void;
}

interface RingEntry {
  frame: LocalIpcEventFrame;
  bytes: number;
}

const VALID_PHASES = new Set<LocalIpcPhase>([
  "idle",
  "spawning",
  "connecting",
  "loading_session",
  "setting_model",
  "prompting",
  "thinking",
  "running_tool",
  "streaming",
]);

export function createLocalStreamBus(opts: LocalStreamBusOptions = {}): LocalStreamBus {
  const maxEvents = Math.max(1, opts.maxEvents ?? LOCAL_IPC_RING_MAX_EVENTS);
  const maxBytes = Math.max(4 * 1024, opts.maxBytes ?? LOCAL_IPC_RING_MAX_BYTES);
  const now = opts.now ?? (() => new Date());
  const pinnedSecrets = new Set<string>();
  const listeners = new Set<(frame: LocalIpcEventFrame) => void>();
  const ring: RingEntry[] = [];
  let ringBytes = 0;
  let seq = 0;
  let state: LocalIpcNodeState = "idle";
  let phase: LocalIpcPhase = "idle";
  let activeTaskId: string | null = null;

  const buildRedactor = (): LogRedactor => {
    const known: string[] = [...pinnedSecrets];
    if (opts.getKnownSecrets) {
      for (const v of opts.getKnownSecrets()) {
        if (typeof v === "string" && v.length > 0) known.push(v);
      }
    }
    return createLogRedactor({ knownValues: known, env: opts.env });
  };

  let redactor = buildRedactor();

  const updateStateFromEvent = (
    kind: LocalIpcEventKind,
    data: Record<string, unknown>,
    taskId: string | null,
  ): void => {
    if (kind === "turn_state") {
      const st = data.state;
      if (st === "started") {
        state = "working";
        activeTaskId = taskId ?? activeTaskId;
        if (phase === "idle") phase = "connecting";
      } else if (st === "completed" || st === "failed" || st === "interrupted") {
        state = "idle";
        phase = "idle";
        activeTaskId = null;
      }
      return;
    }
    if (kind === "phase" && typeof data.phase === "string" && VALID_PHASES.has(data.phase as LocalIpcPhase)) {
      phase = data.phase as LocalIpcPhase;
      if (phase !== "idle") {
        state = "working";
        if (taskId) activeTaskId = taskId;
      }
      return;
    }
    if (kind === "thinking") {
      state = "working";
      phase = "thinking";
      if (taskId) activeTaskId = taskId;
    } else if (kind === "tool_start") {
      state = "working";
      phase = "running_tool";
      if (taskId) activeTaskId = taskId;
    } else if (kind === "text_delta") {
      state = "working";
      phase = "streaming";
      if (taskId) activeTaskId = taskId;
    }
  };

  const pushToRing = (frame: LocalIpcEventFrame): void => {
    const bytes = Buffer.byteLength(JSON.stringify(frame), "utf8") + 1;
    ring.push({ frame, bytes });
    ringBytes += bytes;
    while (ring.length > maxEvents || (ring.length > 1 && ringBytes > maxBytes)) {
      const evicted = ring.shift();
      if (evicted) ringBytes -= evicted.bytes;
    }
  };

  const emit = (
    kind: LocalIpcEventKind,
    data: Record<string, unknown>,
    taskId?: string | null,
  ): LocalIpcEventFrame | null => {
    const resolvedTaskId = taskId !== undefined ? taskId : activeTaskId;
    const isLifecycleEvent = kind === "phase" || kind === "turn_state" || kind === "task_completed";
    // 热路径零开销保护：无本机订阅者时，高频流事件（text_delta / thinking / tool_* / stdout）
    // 绝不跑脱敏正则、UTF-8 截断、JSON 序列化或环形缓冲分配，仅维护内存中的 phase/state 快照。
    if (!isLifecycleEvent && listeners.size === 0) {
      updateStateFromEvent(kind, data, resolvedTaskId ?? null);
      return null;
    }
    const sanitizedData = sanitizeEventData(data, redactor, LOCAL_IPC_EVENT_TEXT_MAX_BYTES);
    seq += 1;
    const frame: LocalIpcEventFrame = {
      type: "event",
      seq,
      ts: now().toISOString(),
      task_id: resolvedTaskId ?? null,
      kind,
      data: sanitizedData,
    };
    updateStateFromEvent(kind, sanitizedData, resolvedTaskId ?? null);
    pushToRing(frame);
    for (const listener of listeners) {
      try {
        listener(frame);
      } catch {
        // 单个订阅者异常绝不影响其他订阅者或主任务执行
      }
    }
    return frame;
  };

  return {
    addKnownSecret(secret: string): void {
      if (typeof secret === "string" && secret.length > 0) {
        pinnedSecrets.add(secret);
        redactor = buildRedactor();
      }
    },
    refreshRedactor(): void {
      redactor = buildRedactor();
    },
    hasSubscribers(): boolean {
      return listeners.size > 0;
    },
    redactText(text: string, maxBytesOverride = LOCAL_IPC_EVENT_TEXT_MAX_BYTES): string {
      return redactAndTruncateText(text, redactor, maxBytesOverride);
    },
    emit,
    emitPhase(nextPhase: LocalIpcPhase, taskId?: string | null, detail?: string): LocalIpcEventFrame | null {
      const resolvedTaskId = taskId !== undefined ? taskId : activeTaskId;
      if (!detail && phase === nextPhase && resolvedTaskId === activeTaskId && (nextPhase === "idle" || state === "working")) {
        return null;
      }
      return emit("phase", detail ? { phase: nextPhase, detail } : { phase: nextPhase }, taskId);
    },
    snapshot(): LocalIpcStatusSnapshot {
      return {
        state,
        phase,
        active_task_id: activeTaskId,
        last_seq: seq,
      };
    },
    replayAfter(afterSeq: number): { events: LocalIpcEventFrame[]; replayFromSeq: number; latestSeq: number } {
      const floor = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0;
      const events = ring.filter((e) => e.frame.seq > floor).map((e) => e.frame);
      const replayFromSeq = events.length > 0 ? events[0]!.seq : seq;
      return { events, replayFromSeq, latestSeq: seq };
    },
    subscribe(listener: (frame: LocalIpcEventFrame) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const MAPPER_EMPTY_DATA: Record<string, unknown> = Object.freeze({});

/** 将 ACP `session/update`（非 replay）实时通知映射为标准 LocalStreamBus 事件。 */
export function emitAcpUpdateToBus(
  bus: LocalStreamBus,
  update: Record<string, unknown> | null | undefined,
  taskId?: string | null,
): void {
  if (!update || typeof update !== "object") return;
  const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
  const subscribed = bus.hasSubscribers();
  if (kind === "agent_thought_chunk") {
    if (!subscribed) {
      bus.emit("thinking", MAPPER_EMPTY_DATA, taskId);
      return;
    }
    const content = update.content as Record<string, unknown> | undefined;
    if (content?.type === "text" && typeof content.text === "string" && content.text) {
      bus.emit("thinking", { text: content.text }, taskId);
    }
    return;
  }
  if (kind === "agent_message_chunk") {
    if (!subscribed) {
      bus.emit("text_delta", MAPPER_EMPTY_DATA, taskId);
      return;
    }
    const content = update.content as Record<string, unknown> | undefined;
    if (content?.type === "text" && typeof content.text === "string" && content.text) {
      bus.emit("text_delta", { text: content.text }, taskId);
    }
    return;
  }
  if (kind === "tool_call") {
    if (!subscribed) {
      bus.emit("tool_start", MAPPER_EMPTY_DATA, taskId);
      return;
    }
    const callId = typeof update.toolCallId === "string" ? update.toolCallId : (typeof update.id === "string" ? update.id : "");
    const name = typeof update.title === "string" ? update.title : (typeof update.name === "string" ? update.name : "tool");
    const summary = typeof update.kind === "string" ? update.kind : "";
    bus.emit("tool_start", { call_id: callId, name, ...(summary ? { summary } : {}) }, taskId);
    return;
  }
  if (kind === "tool_call_update") {
    if (!subscribed) return;
    const callId = typeof update.toolCallId === "string" ? update.toolCallId : (typeof update.id === "string" ? update.id : "");
    const name = typeof update.title === "string" ? update.title : (typeof update.name === "string" ? update.name : "tool");
    const status = typeof update.status === "string" ? update.status : "updated";
    const summary = typeof update.rawOutput === "string"
      ? update.rawOutput
      : typeof update.summary === "string"
        ? update.summary
        : "";
    if (status === "pending" || status === "in_progress") {
      bus.emit("tool_start", { call_id: callId, name, ...(summary ? { summary } : {}) }, taskId);
    } else {
      bus.emit("tool_end", { call_id: callId, name, status, ...(summary ? { summary } : {}) }, taskId);
    }
  }
}

/** 将 Claude Agent SDK 消息流映射为标准 LocalStreamBus 事件。 */
export function emitClaudeMessageToBus(
  bus: LocalStreamBus,
  m: any,
  taskId?: string | null,
): void {
  if (!m || typeof m !== "object") return;
  if (m.type === "system" && m.subtype === "init") {
    bus.emitPhase("prompting", taskId);
    return;
  }
  const subscribed = bus.hasSubscribers();
  if (m.type === "stream_event" && m.event?.type === "content_block_delta") {
    const delta = m.event.delta;
    if (delta?.type === "thinking_delta") {
      if (!subscribed) {
        bus.emit("thinking", MAPPER_EMPTY_DATA, taskId);
      } else if (typeof delta.thinking === "string" && delta.thinking) {
        bus.emit("thinking", { text: delta.thinking }, taskId);
      }
    } else if (delta?.type === "text_delta") {
      if (!subscribed) {
        bus.emit("text_delta", MAPPER_EMPTY_DATA, taskId);
      } else if (typeof delta.text === "string" && delta.text) {
        bus.emit("text_delta", { text: delta.text }, taskId);
      }
    }
    return;
  }
  if (m.type === "assistant" && Array.isArray(m.message?.content)) {
    for (const block of m.message.content) {
      if (block?.type === "tool_use") {
        if (!subscribed) {
          bus.emit("tool_start", MAPPER_EMPTY_DATA, taskId);
          return;
        }
        const name = typeof block.name === "string" ? block.name : "tool";
        const callId = typeof block.id === "string" ? block.id : "";
        let summary = "";
        try {
          if (block.input !== undefined) summary = JSON.stringify(block.input);
        } catch {}
        bus.emit("tool_start", { call_id: callId, name, ...(summary ? { summary } : {}) }, taskId);
      }
    }
    return;
  }
  if (m.type === "user" && Array.isArray(m.message?.content)) {
    if (!subscribed) return;
    for (const block of m.message.content) {
      if (block?.type === "tool_result") {
        const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const status = block.is_error ? "failed" : "completed";
        const summary = typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).filter(Boolean).join("\n")
            : "";
        bus.emit("tool_end", { call_id: callId, name: "tool", status, ...(summary ? { summary } : {}) }, taskId);
      }
    }
  }
}

/** 将 Codex SDK 事件流映射为标准 LocalStreamBus 事件。 */
export function emitCodexEventToBus(
  bus: LocalStreamBus,
  ev: any,
  taskId?: string | null,
): void {
  if (!ev || typeof ev !== "object") return;
  const it = ev.item as any;
  const subscribed = bus.hasSubscribers();
  if (ev.type === "item.started" && it) {
    if (it.type === "command_execution" || it.type === "mcp_tool_call") {
      if (!subscribed) {
        bus.emit("tool_start", MAPPER_EMPTY_DATA, taskId);
        return;
      }
      const name = it.type === "mcp_tool_call" ? `${it.server || "mcp"}/${it.tool || "tool"}` : "command";
      const summary = typeof it.command === "string" ? it.command : "";
      bus.emit("tool_start", { call_id: String(it.id ?? ""), name, ...(summary ? { summary } : {}) }, taskId);
    }
    return;
  }
  if (ev.type === "item.completed" && it) {
    if (it.type === "reasoning" && typeof it.text === "string" && it.text) {
      bus.emit("thinking", subscribed ? { text: it.text } : MAPPER_EMPTY_DATA, taskId);
    } else if (it.type === "agent_message" && typeof it.text === "string" && it.text) {
      bus.emit("text_delta", subscribed ? { text: it.text } : MAPPER_EMPTY_DATA, taskId);
    } else if (!subscribed) {
      return;
    } else if (it.type === "command_execution") {
      bus.emit("tool_end", {
        call_id: String(it.id ?? ""),
        name: "command",
        status: it.exit_code === 0 ? "completed" : "failed",
        ...(typeof it.aggregated_output === "string" && it.aggregated_output ? { summary: it.aggregated_output } : {}),
      }, taskId);
    } else if (it.type === "mcp_tool_call") {
      bus.emit("tool_end", {
        call_id: String(it.id ?? ""),
        name: `${it.server || "mcp"}/${it.tool || "tool"}`,
        status: String(it.status || "completed"),
      }, taskId);
    }
  }
}

/** 归一化实时流事件（供 OpenCode 共存与 Codex App-Server 复用）。 */
export type LocalStreamLiveEvent =
  | { kind: "public_summary"; source: "item/reasoning/summaryTextDelta"; taskId: string; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "text_delta"; text: string }
  | { kind: "tool_start"; callId: string; name: string; summary?: string }
  | { kind: "tool_end"; callId: string; name: string; status: string; durationMs?: number; summary?: string };

/**
 * 将归一化实时流事件（OpenCode 共存 / Codex App-Server 等）映射为标准
 * LocalStreamBus 事件，保持无订阅者零开销 fast-path 与全量脱敏管线。
 */
export function emitLiveStreamEventToBus(
  bus: LocalStreamBus,
  ev: LocalStreamLiveEvent | null | undefined,
  taskId?: string | null,
): void {
  if (!ev || typeof ev !== "object") return;
  const subscribed = bus.hasSubscribers();
  if (ev.kind === "public_summary") {
    // Never inherit the bus's current task or accept an unlabelled summary.
    if (ev.source !== "item/reasoning/summaryTextDelta" || !taskId?.trim() || ev.taskId !== taskId
      || typeof ev.text !== "string" || !ev.text || !subscribed) return;
    bus.emit("public_summary", { source: ev.source, text: ev.text }, taskId);
    return;
  }
  if (ev.kind === "thinking") {
    if (!ev.text) return;
    bus.emit("thinking", subscribed ? { text: ev.text } : MAPPER_EMPTY_DATA, taskId);
    return;
  }
  if (ev.kind === "text_delta") {
    if (!ev.text) return;
    bus.emit("text_delta", subscribed ? { text: ev.text } : MAPPER_EMPTY_DATA, taskId);
    return;
  }
  if (ev.kind === "tool_start") {
    if (!subscribed) {
      bus.emit("tool_start", MAPPER_EMPTY_DATA, taskId);
      return;
    }
    bus.emit("tool_start", {
      call_id: ev.callId,
      name: ev.name || "tool",
      ...(ev.summary ? { summary: ev.summary } : {}),
    }, taskId);
    return;
  }
  if (ev.kind === "tool_end") {
    if (!subscribed) return;
    bus.emit("tool_end", {
      call_id: ev.callId,
      name: ev.name || "tool",
      status: ev.status || "completed",
      ...(typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs)
        ? { duration_ms: Math.max(0, Math.round(ev.durationMs)) }
        : {}),
      ...(ev.summary ? { summary: ev.summary } : {}),
    }, taskId);
  }
}

