// #6004 — Codex App-Server real-time live stream mapper & per-turn tracker.
//
// Translates owned-turn Codex App-Server WebSocket notifications into
// normalized `LocalStreamLiveEvent` updates for `localStreamBus`:
//   - `item/reasoning/summaryTextDelta` / `item/reasoning/textDelta` → `thinking`
//   - `item/agentMessage/delta`                                      → `text_delta`
//   - `item/started` (tool items)                                    → `tool_start`
//   - `item/completed` (tool items; fallback reasoning/agentMessage) → `tool_end` / `thinking` / `text_delta`
//
// Opt-in summary mode replaces the legacy reasoning mapping for this task.
// Only official summaryTextDelta notifications can become public_summary.
// Invariants:
//   1. Strictly filters to the bound `threadId` and active `turnId` so human TUI
//      turns or other threads never leak into this task's IPC stream.
//   2. Deduplicates completed `reasoning`/`agentMessage` items when incremental
//      deltas were already emitted for the same `item.id`, preventing double text.
//   3. Tracks tool start timestamps and emits `tool_start` / `tool_end` once per
//      `callId` with accurate `durationMs`.
//   4. `reset()` wipes all per-turn state on completion, error, interrupt, or retry.

import type { LocalStreamLiveEvent } from "../local-ipc-bus";

export type CodexAppServerLiveEvent = LocalStreamLiveEvent;

export const CODEX_APPSERVER_STREAM_METHODS = [
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/reasoning/delta",
  "item/agentMessage/delta",
  "item/started",
  "item/completed",
] as const;

export type CodexAppServerStreamMethod = (typeof CODEX_APPSERVER_STREAM_METHODS)[number];

function compactJsonOrString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    const joined = value
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object" && typeof (entry as any).text === "string") {
          return (entry as any).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
    return joined || undefined;
  }
  if (value && typeof value === "object") {
    try {
      const json = JSON.stringify(value);
      return json && json !== "{}" && json !== "[]" ? json : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function normalizeItemType(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[_-]/g, "").toLowerCase();
}

function isReasoningType(normType: string): boolean {
  return normType === "reasoning";
}

function isAgentMessageType(normType: string): boolean {
  return normType === "agentmessage";
}

function extractToolDescriptor(
  item: Record<string, any>,
): { callId: string; name: string; startSummary?: string; endStatus: string; endSummary?: string } | null {
  const norm = normalizeItemType(item.type);
  const callId =
    (typeof item.id === "string" && item.id)
    || (typeof item.callId === "string" && item.callId)
    || (typeof item.call_id === "string" && item.call_id)
    || "";

  if (norm === "commandexecution") {
    const exitCode = typeof item.exitCode === "number"
      ? item.exitCode
      : typeof item.exit_code === "number"
        ? item.exit_code
        : undefined;
    const endStatus = exitCode !== undefined
      ? (exitCode === 0 ? "completed" : "failed")
      : (typeof item.status === "string" && item.status ? item.status : "completed");
    return {
      callId,
      name: "command",
      startSummary: compactJsonOrString(item.command ?? item.parsedCmd),
      endStatus,
      endSummary: compactJsonOrString(item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? item.stderr),
    };
  }

  if (norm === "mcptoolcall") {
    const server = typeof item.server === "string" && item.server ? item.server : "mcp";
    const tool = typeof item.tool === "string" && item.tool
      ? item.tool
      : typeof item.name === "string" && item.name
        ? item.name
        : "tool";
    const hasError = Boolean(item.error);
    const endStatus = hasError
      ? "failed"
      : (typeof item.status === "string" && item.status ? item.status : "completed");
    return {
      callId,
      name: `${server}/${tool}`,
      startSummary: compactJsonOrString(item.arguments ?? item.input),
      endStatus,
      endSummary: compactJsonOrString(
        hasError
          ? (typeof item.error === "string" ? item.error : (item.error as any)?.message ?? item.error)
          : (item.result ?? item.output),
      ),
    };
  }

  if (norm === "filechange") {
    const changes = Array.isArray(item.changes)
      ? item.changes
          .map((c: any) => (typeof c?.path === "string" ? c.path : ""))
          .filter(Boolean)
          .slice(0, 8)
          .join(", ")
      : undefined;
    return {
      callId,
      name: "file_change",
      startSummary: changes || compactJsonOrString(item.path ?? item.file),
      endStatus: typeof item.status === "string" && item.status ? item.status : "completed",
      endSummary: changes || compactJsonOrString(item.output),
    };
  }

  if (norm === "websearch") {
    return {
      callId,
      name: "web_search",
      startSummary: compactJsonOrString(item.query ?? item.action),
      endStatus: typeof item.status === "string" && item.status ? item.status : "completed",
      endSummary: compactJsonOrString(item.output ?? item.query),
    };
  }

  if (norm === "toolcall" || norm === "dynamictoolcall") {
    const name =
      (typeof item.name === "string" && item.name)
      || (typeof item.tool === "string" && item.tool)
      || "tool";
    const hasError = Boolean(item.error);
    return {
      callId,
      name,
      startSummary: compactJsonOrString(item.arguments ?? item.input),
      endStatus: hasError
        ? "failed"
        : (typeof item.status === "string" && item.status ? item.status : "completed"),
      endSummary: compactJsonOrString(
        hasError
          ? (typeof item.error === "string" ? item.error : (item.error as any)?.message ?? item.error)
          : (item.result ?? item.output),
      ),
    };
  }

  return null;
}

function extractReasoningText(item: Record<string, any>): string {
  if (typeof item.text === "string" && item.text) return item.text;
  const fromSummary = compactJsonOrString(item.summary);
  if (fromSummary) return fromSummary;
  const fromContent = compactJsonOrString(item.content);
  if (fromContent) return fromContent;
  return "";
}

interface TrackedCodexTool {
  name: string;
  startedAtMs: number;
  started: boolean;
  ended: boolean;
}

export interface CodexAppServerLiveStreamTrackerOptions {
  threadId: () => string;
  onEvent: (event: CodexAppServerLiveEvent) => void;
  publicSummary?: { taskId: string; ownsTurn: (id: string) => boolean };
  now?: () => number;
}

export interface CodexAppServerLiveStreamTracker {
  /** Bind (or rebind after turn_rebound) the active turn ID owned by this task. */
  bindTurn(turnId: string): void;
  /** Currently bound turn ID, if any. */
  activeTurnId(): string | null;
  /** Handle one Codex App-Server WebSocket JSON-RPC notification. */
  handleNotification(method: string, params: unknown): void;
  /** Wipe per-turn deduplication maps and tool timers on finish or retry. */
  reset(): void;
}

export function createCodexAppServerLiveStreamTracker(
  opts: CodexAppServerLiveStreamTrackerOptions,
): CodexAppServerLiveStreamTracker {
  const now = opts.now ?? Date.now;
  let boundTurnId: string | null = null;
  let unnamedToolSeq = 0;
  let unnamedReasoningDeltaSeen = false;
  let unnamedAgentDeltaSeen = false;

  const streamedReasoningItems = new Set<string>();
  const streamedAgentItems = new Set<string>();
  const toolsByCallId = new Map<string, TrackedCodexTool>();

  const clearPerTurnState = () => {
    unnamedToolSeq = 0;
    unnamedReasoningDeltaSeen = false;
    unnamedAgentDeltaSeen = false;
    streamedReasoningItems.clear();
    streamedAgentItems.clear();
    toolsByCallId.clear();
  };

  const reset = () => {
    boundTurnId = null;
    clearPerTurnState();
  };

  const bindTurn = (turnId: string) => {
    if (!turnId) return;
    if (boundTurnId !== null && boundTurnId !== turnId) {
      // task_turn_rebound: switching to a new turnId must clear per-turn dedup
      // maps & tool timers so reused item/call IDs or completed-only items in
      // the rebound turn are never swallowed.
      clearPerTurnState();
    }
    boundTurnId = turnId;
  };

  const matchesScope = (params: Record<string, any>): boolean => {
    if (!boundTurnId) return false;
    const expectedThread = opts.threadId();
    // Fail-closed: never admit notifications before threadId is bound, nor
    // notifications missing or carrying a different threadId.
    if (!expectedThread) return false;
    const paramThreadId = typeof params.threadId === "string"
      ? params.threadId
      : typeof params.thread?.id === "string"
        ? params.thread.id
        : "";
    if (!paramThreadId || paramThreadId !== expectedThread) {
      return false;
    }
    const turnId = typeof params.turnId === "string"
      ? params.turnId
      : typeof params.turn?.id === "string"
        ? params.turn.id
        : "";
    return turnId === boundTurnId;
  };

  const handleNotification = (method: string, rawParams: unknown) => {
    if (!rawParams || typeof rawParams !== "object") return;
    const p = rawParams as Record<string, any>;
    if (!matchesScope(p)) return;

    const summary = opts.publicSummary;
    if (summary && method.startsWith("item/reasoning/")) {
      if (method !== "item/reasoning/summaryTextDelta" || !summary.taskId.trim()
        || !boundTurnId || p.turnId !== boundTurnId || p.threadId !== opts.threadId()
        || !summary.ownsTurn(boundTurnId) || (p.taskId !== undefined && p.taskId !== summary.taskId)
        || typeof p.delta !== "string" || !p.delta) return;
      opts.onEvent({ kind: "public_summary", source: method, taskId: summary.taskId, text: p.delta });
      return;
    }

    if (
      method === "item/reasoning/summaryTextDelta"
      || method === "item/reasoning/textDelta"
      || method === "item/reasoning/delta"
    ) {
      const delta = typeof p.delta === "string"
        ? p.delta
        : typeof p.text === "string"
          ? p.text
          : "";
      if (!delta) return;
      const itemId = typeof p.itemId === "string" ? p.itemId : (typeof p.item_id === "string" ? p.item_id : "");
      if (itemId) streamedReasoningItems.add(itemId);
      else unnamedReasoningDeltaSeen = true;
      opts.onEvent({ kind: "thinking", text: delta });
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = typeof p.delta === "string"
        ? p.delta
        : typeof p.text === "string"
          ? p.text
          : "";
      if (!delta) return;
      const itemId = typeof p.itemId === "string" ? p.itemId : (typeof p.item_id === "string" ? p.item_id : "");
      if (itemId) streamedAgentItems.add(itemId);
      else unnamedAgentDeltaSeen = true;
      opts.onEvent({ kind: "text_delta", text: delta });
      return;
    }

    const item = p.item && typeof p.item === "object" ? (p.item as Record<string, any>) : null;
    if (!item) return;

    if (method === "item/started") {
      const tool = extractToolDescriptor(item);
      if (!tool) return;
      const callId = tool.callId || `tool_${++unnamedToolSeq}`;
      let tracked = toolsByCallId.get(callId);
      if (!tracked) {
        tracked = { name: tool.name, startedAtMs: now(), started: false, ended: false };
        toolsByCallId.set(callId, tracked);
      }
      if (!tracked.started) {
        tracked.started = true;
        opts.onEvent({
          kind: "tool_start",
          callId,
          name: tracked.name,
          ...(tool.startSummary ? { summary: tool.startSummary } : {}),
        });
      }
      return;
    }

    if (method === "item/completed") {
      const norm = normalizeItemType(item.type);
      const itemId = typeof item.id === "string" ? item.id : "";

      if (isReasoningType(norm)) {
        if (summary) return;
        if ((itemId && streamedReasoningItems.has(itemId)) || unnamedReasoningDeltaSeen) {
          unnamedReasoningDeltaSeen = false;
          return;
        }
        const text = extractReasoningText(item);
        if (text) {
          if (itemId) streamedReasoningItems.add(itemId);
          opts.onEvent({ kind: "thinking", text });
        }
        return;
      }

      if (isAgentMessageType(norm)) {
        if ((itemId && streamedAgentItems.has(itemId)) || unnamedAgentDeltaSeen) {
          unnamedAgentDeltaSeen = false;
          return;
        }
        const text = typeof item.text === "string" ? item.text : "";
        if (text) {
          if (itemId) streamedAgentItems.add(itemId);
          opts.onEvent({ kind: "text_delta", text });
        }
        return;
      }

      const tool = extractToolDescriptor(item);
      if (!tool) return;
      const callId = tool.callId || `tool_${++unnamedToolSeq}`;
      let tracked = toolsByCallId.get(callId);
      if (!tracked) {
        tracked = { name: tool.name, startedAtMs: now(), started: false, ended: false };
        toolsByCallId.set(callId, tracked);
      }
      if (!tracked.started) {
        tracked.started = true;
        opts.onEvent({
          kind: "tool_start",
          callId,
          name: tracked.name,
          ...(tool.startSummary ? { summary: tool.startSummary } : {}),
        });
      }
      if (!tracked.ended) {
        tracked.ended = true;
        opts.onEvent({
          kind: "tool_end",
          callId,
          name: tracked.name,
          status: tool.endStatus,
          durationMs: Math.max(0, Math.round(now() - tracked.startedAtMs)),
          ...(tool.endSummary ? { summary: tool.endSummary } : {}),
        });
      }
    }
  };

  return {
    bindTurn,
    activeTurnId: () => boundTurnId,
    handleNotification,
    reset,
  };
}
