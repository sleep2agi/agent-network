// #6004 — OpenCode Co-presence (V2 & V1) real-time live stream tracker & SSE tap.
//
// Converts OpenCode server SSE events (`message.updated`, `message.part.delta`,
// `message.part.updated`, and V2 `session.entry.updated`) AND V2 history-poll
// assistant segments (`readEntriesAfter`) into strictly deduplicated, purely
// incremental `LocalStreamLiveEvent` updates for `localStreamBus`:
//   - reasoning part  → `thinking` (pure delta)
//   - text part       → `text_delta` (pure delta)
//   - tool part       → `tool_start` / `tool_end` (paired once per call_id with durationMs)
//
// Safety & anti-duplication invariants:
//   1. Strictly filters to the bound `sessionId` and active turn's assistant
//      messages only (never replays pre-turn history, human TUI turns while
//      queued, or user-message echoes).
//   2. Tracks cumulative emitted text per part AND per `(messageId, kind)` so
//      interleaved SSE deltas, cumulative `message.part.updated` frames, and
//      250ms V2 history-poll snapshots NEVER double-emit already-sent text.
//   3. `reset()` wipes all per-turn offset tables and tool timers on turn
//      completion, interrupt, timeout, error, or capacity retry.

import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LocalStreamLiveEvent } from "../local-ipc-bus";
import { opencodeDirectoryHeader } from "./workspace-path";
import type { OpenCodeV2Entry } from "./v2-session";

export type OpenCodeLiveStreamEvent = LocalStreamLiveEvent;

const TOOL_PART_TYPES = new Set(["tool", "tool-call", "tool_call", "tool_use", "tool-invocation"]);

/**
 * Compute purely incremental text delta from an already-emitted prefix and a
 * newly observed cumulative string snapshot. Never re-emits previously sent
 * text, and ignores stale/shorter out-of-order snapshots.
 */
export function computeIncrementalDelta(prevEmitted: string, incomingFull: string): string {
  if (!incomingFull) return "";
  if (!prevEmitted) return incomingFull;
  if (incomingFull.startsWith(prevEmitted)) {
    return incomingFull.slice(prevEmitted.length);
  }
  if (prevEmitted.startsWith(incomingFull)) {
    return "";
  }
  // Rare diverged rewrite (e.g. "abc" → "abXYZ"): emit the new suffix after
  // the longest common prefix ("XYZ") so rewritten characters are not dropped.
  if (incomingFull.length <= prevEmitted.length) return "";
  let lcp = 0;
  const limit = Math.min(prevEmitted.length, incomingFull.length);
  while (lcp < limit && prevEmitted.charCodeAt(lcp) === incomingFull.charCodeAt(lcp)) {
    lcp += 1;
  }
  return incomingFull.slice(lcp);
}

function compactSummary(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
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

function resolveToolStatus(part: Record<string, any>, entryFinished: boolean): "running" | "completed" | "error" {
  const rawStatus = typeof part.state?.status === "string"
    ? part.state.status.toLowerCase()
    : typeof part.status === "string"
      ? part.status.toLowerCase()
      : "";
  if (rawStatus === "error" || rawStatus === "failed" || rawStatus === "cancelled" || rawStatus === "canceled") {
    return "error";
  }
  if (rawStatus === "completed" || rawStatus === "done" || rawStatus === "success" || rawStatus === "result") {
    return "completed";
  }
  if (rawStatus === "pending" || rawStatus === "running" || rawStatus === "in_progress" || rawStatus === "call") {
    return "running";
  }
  if (part.state?.error !== undefined || part.error !== undefined) return "error";
  if (part.state?.output !== undefined || part.output !== undefined || part.result !== undefined) return "completed";
  if (entryFinished) return "completed";
  return "running";
}

function resolveToolDurationMs(part: Record<string, any>, startedAtMs: number, nowMs: number): number {
  const time = part.state?.time ?? part.time;
  if (
    time
    && typeof time === "object"
    && typeof time.start === "number"
    && typeof time.end === "number"
    && Number.isFinite(time.start)
    && Number.isFinite(time.end)
    && time.end >= time.start
  ) {
    return Math.round(time.end - time.start);
  }
  return Math.max(0, Math.round(nowMs - startedAtMs));
}

interface TrackedToolState {
  name: string;
  startedAtMs: number;
  started: boolean;
  ended: boolean;
}

export interface OpenCodeLiveStreamTrackerOptions {
  sessionId: string;
  onEvent: (event: OpenCodeLiveStreamEvent) => void;
  now?: () => number;
}

export interface OpenCodeLiveStreamTracker {
  /** Begin tracking a newly submitted turn. Clears any prior turn state. */
  beginTurn(submittedMessageId: string, opts?: { activeImmediately?: boolean }): void;
  /** Confirm our queued prompt has been delivered and is now the live turn. */
  markTurnActive(): void;
  /** Whether the tracker currently owns an active turn. */
  isTurnActive(): boolean;
  /** Ingest one decoded OpenCode SSE JSON payload. */
  ingestSseEvent(raw: unknown): void;
  /** Ingest V2 `readEntriesAfter(submittedMessageId)` entries for the active turn segment. */
  ingestV2EntriesAfter(after: readonly OpenCodeV2Entry[]): void;
  /** Wipe all per-turn offset tables and tool state on turn end / abort / error / retry. */
  reset(): void;
}

export function createOpenCodeLiveStreamTracker(
  opts: OpenCodeLiveStreamTrackerOptions,
): OpenCodeLiveStreamTracker {
  const now = opts.now ?? Date.now;
  const sessionId = opts.sessionId;

  let submittedMessageId: string | null = null;
  let turnActive = false;

  const messageRoles = new Map<string, string>();
  const ownedAssistantMessageIds = new Set<string>();
  const ignoredMessageIds = new Set<string>();
  const partKindById = new Map<string, "reasoning" | "text" | "tool">();
  const emittedTextByPart = new Map<string, string>();
  const emittedTextByMessageKind = new Map<string, string>();
  const toolStateByCallId = new Map<string, TrackedToolState>();
  const sseToolMessageIds = new Set<string>();

  const reset = () => {
    submittedMessageId = null;
    turnActive = false;
    messageRoles.clear();
    ownedAssistantMessageIds.clear();
    ignoredMessageIds.clear();
    partKindById.clear();
    emittedTextByPart.clear();
    emittedTextByMessageKind.clear();
    toolStateByCallId.clear();
    sseToolMessageIds.clear();
  };

  const beginTurn = (messageId: string, beginOpts?: { activeImmediately?: boolean }) => {
    reset();
    submittedMessageId = messageId;
    messageRoles.set(messageId, "user");
    ignoredMessageIds.add(messageId);
    turnActive = beginOpts?.activeImmediately === true;
  };

  const markTurnActive = () => {
    if (submittedMessageId !== null) {
      turnActive = true;
    }
  };

  const isForeignOrUserMessage = (messageId: string | undefined): boolean => {
    if (!messageId) return false;
    if (messageId === submittedMessageId) return true;
    if (ignoredMessageIds.has(messageId)) return true;
    const role = messageRoles.get(messageId);
    if (role && role !== "assistant") return true;
    return false;
  };

  const emitTextDelta = (
    kind: "reasoning" | "text",
    partKey: string,
    messageId: string | undefined,
    delta: string,
    newPartFull: string,
  ) => {
    if (!delta) return;
    const prevPartBefore = emittedTextByPart.get(partKey) ?? "";
    emittedTextByPart.set(partKey, newPartFull);
    if (messageId) {
      const mk = `${messageId}:${kind}`;
      const prevMsgText = emittedTextByMessageKind.get(mk) ?? "";
      emittedTextByMessageKind.set(
        mk,
        prevMsgText === prevPartBefore || (prevMsgText && newPartFull.startsWith(prevMsgText))
          ? newPartFull
          : `${prevMsgText}${delta}`,
      );
    }
    opts.onEvent({
      kind: kind === "reasoning" ? "thinking" : "text_delta",
      text: delta,
    });
  };

  const handleCumulativeTextPart = (
    kind: "reasoning" | "text",
    partKey: string,
    messageId: string | undefined,
    fullText: string,
  ) => {
    const prev = emittedTextByPart.get(partKey) ?? "";
    const delta = computeIncrementalDelta(prev, fullText);
    if (!delta) return;
    emitTextDelta(kind, partKey, messageId, delta, fullText);
  };

  const handleToolPart = (
    part: Record<string, any>,
    fallbackCallId: string,
    entryFinished: boolean,
    fromSse: boolean,
    messageId?: string,
  ) => {
    const callId =
      (typeof part.callID === "string" && part.callID)
      || (typeof part.callId === "string" && part.callId)
      || (typeof part.toolCallId === "string" && part.toolCallId)
      || (typeof part.id === "string" && part.id)
      || fallbackCallId;
    const name =
      (typeof part.tool === "string" && part.tool)
      || (typeof part.name === "string" && part.name)
      || (typeof part.toolName === "string" && part.toolName)
      || "tool";
    const status = resolveToolStatus(part, entryFinished);

    if (fromSse && messageId) {
      sseToolMessageIds.add(messageId);
    }

    let tracked = toolStateByCallId.get(callId);
    if (!tracked) {
      const startFromPart = typeof part.state?.time?.start === "number"
        ? part.state.time.start
        : typeof part.time?.start === "number"
          ? part.time.start
          : now();
      tracked = { name, startedAtMs: startFromPart, started: false, ended: false };
      toolStateByCallId.set(callId, tracked);
    } else if (name && name !== "tool") {
      tracked.name = name;
    }

    if (!tracked.started) {
      tracked.started = true;
      const startSummary =
        compactSummary(part.state?.title)
        ?? compactSummary(part.title)
        ?? compactSummary(part.state?.input)
        ?? compactSummary(part.input)
        ?? compactSummary(part.args);
      opts.onEvent({
        kind: "tool_start",
        callId,
        name: tracked.name,
        ...(startSummary ? { summary: startSummary } : {}),
      });
    }

    if ((status === "completed" || status === "error") && !tracked.ended) {
      tracked.ended = true;
      const endSummary =
        status === "error"
          ? (compactSummary(part.state?.error) ?? compactSummary(part.error) ?? compactSummary(part.state?.output))
          : (compactSummary(part.state?.output) ?? compactSummary(part.output) ?? compactSummary(part.result) ?? compactSummary(part.state?.title));
      opts.onEvent({
        kind: "tool_end",
        callId,
        name: tracked.name,
        status,
        durationMs: resolveToolDurationMs(part, tracked.startedAtMs, now()),
        ...(endSummary ? { summary: endSummary } : {}),
      });
    }
  };

  const ingestAssistantEntry = (entry: OpenCodeV2Entry, fallbackIdx: number) => {
    const entryId = typeof entry.id === "string" && entry.id ? entry.id : `entry_${fallbackIdx}`;
    ownedAssistantMessageIds.add(entryId);
    const parts = Array.isArray(entry.content) ? entry.content : [];
    const entryFinished = typeof entry.finish === "string" && entry.finish.length > 0;

    // Group anonymous text/reasoning parts (entries returned by V2 history often
    // omit per-part `id`) by kind so we can diff cleanly against text already
    // emitted via SSE under SSE-assigned `part.id`s without ever duplicating.
    let anonymousReasoning = "";
    let anonymousText = "";
    let hasAnonymousReasoning = false;
    let hasAnonymousText = false;
    const pendingTools: Array<{ part: Record<string, any>; idx: number }> = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as Record<string, any> | null | undefined;
      if (!part || typeof part !== "object") continue;
      const pType = typeof part.type === "string" ? part.type : "";
      const explicitPartId = typeof part.id === "string" && part.id ? part.id : undefined;

      if (pType === "reasoning" || pType === "text") {
        const text = typeof part.text === "string" ? part.text : "";
        if (!text) continue;
        if (explicitPartId) {
          partKindById.set(explicitPartId, pType);
          handleCumulativeTextPart(pType, explicitPartId, entryId, text);
        } else if (pType === "reasoning") {
          hasAnonymousReasoning = true;
          anonymousReasoning += text;
        } else {
          hasAnonymousText = true;
          anonymousText += text;
        }
        continue;
      }

      if (TOOL_PART_TYPES.has(pType)) {
        const hasExplicitCallId = Boolean(
          (typeof part.callID === "string" && part.callID)
          || (typeof part.callId === "string" && part.callId)
          || (typeof part.toolCallId === "string" && part.toolCallId)
          || explicitPartId,
        );
        // If SSE already emitted tool events for this message and the polled
        // entry carries anonymous tool parts with no call ID, avoid duplicating.
        if (!hasExplicitCallId && sseToolMessageIds.has(entryId)) {
          continue;
        }
        pendingTools.push({ part, idx: i });
      }
    }

    if (hasAnonymousReasoning) {
      const mk = `${entryId}:reasoning`;
      const alreadyEmitted = emittedTextByMessageKind.get(mk) ?? "";
      const delta = computeIncrementalDelta(alreadyEmitted, anonymousReasoning);
      if (delta) {
        emittedTextByMessageKind.set(mk, anonymousReasoning);
        opts.onEvent({ kind: "thinking", text: delta });
      }
    }

    for (const { part, idx } of pendingTools) {
      handleToolPart(part, `${entryId}:tool:${idx}`, entryFinished, false, entryId);
    }

    if (hasAnonymousText) {
      const mk = `${entryId}:text`;
      const alreadyEmitted = emittedTextByMessageKind.get(mk) ?? "";
      const delta = computeIncrementalDelta(alreadyEmitted, anonymousText);
      if (delta) {
        emittedTextByMessageKind.set(mk, anonymousText);
        opts.onEvent({ kind: "text_delta", text: delta });
      }
    }
  };

  const getEntryParentId = (entry: OpenCodeV2Entry): string | undefined => {
    const raw = entry as Record<string, unknown>;
    if (typeof raw.parentID === "string" && raw.parentID) return raw.parentID;
    if (typeof raw.parentId === "string" && raw.parentId) return raw.parentId;
    return undefined;
  };

  const ingestV2EntriesAfter = (after: readonly OpenCodeV2Entry[]) => {
    if (!submittedMessageId) return;

    // Locate our exact submitted user entry when present in the history slice.
    // Any entries before it belong to a preceding (e.g. human TUI) turn while
    // our prompt was queued and must NEVER activate our turn or emit events.
    let anchorIdx = -1;
    for (let i = 0; i < after.length; i++) {
      const entry = after[i];
      if (!entry || typeof entry !== "object") continue;
      if (entry.id === submittedMessageId && (!entry.type || entry.type === "user")) {
        anchorIdx = i;
        break;
      }
    }

    if (anchorIdx >= 0) {
      for (let i = 0; i < anchorIdx; i++) {
        const prev = after[i];
        if (!prev || typeof prev !== "object") continue;
        if (typeof prev.id === "string" && prev.id) {
          ignoredMessageIds.add(prev.id);
          if (prev.type === "user" || prev.type === "assistant") {
            messageRoles.set(prev.id, prev.type);
          }
        }
      }
      turnActive = true;
    }

    const startIdx = anchorIdx >= 0 ? anchorIdx + 1 : 0;
    const anchoredByUserEntry = anchorIdx >= 0;

    for (let i = startIdx; i < after.length; i++) {
      const entry = after[i];
      if (!entry || typeof entry !== "object") continue;
      if (entry.type === "idle" || entry.type === "user") {
        // Strictly stop at our turn's boundary (matches openCodeV2TurnVerdict).
        // If our turn has not been anchored/activated yet, pre-turn idle/user
        // entries are earlier history; mark and continue scanning.
        if (anchoredByUserEntry || turnActive) break;
        if (typeof entry.id === "string" && entry.id) {
          ignoredMessageIds.add(entry.id);
        }
        continue;
      }
      if (entry.type !== "assistant") continue;

      const entryId = typeof entry.id === "string" && entry.id ? entry.id : undefined;
      const parentId = getEntryParentId(entry);

      if (parentId) {
        if (parentId !== submittedMessageId && !ownedAssistantMessageIds.has(parentId)) {
          if (entryId) ignoredMessageIds.add(entryId);
          continue;
        }
        turnActive = true;
        if (entryId) {
          ownedAssistantMessageIds.add(entryId);
          ignoredMessageIds.delete(entryId);
        }
      } else if (entryId && ignoredMessageIds.has(entryId)) {
        continue;
      } else if (!anchoredByUserEntry) {
        // Never treat unanchored assistant entries as our turn unless already
        // proven owned by our turn (e.g. via SSE `message.updated` parentID).
        if (!(entryId && ownedAssistantMessageIds.has(entryId))) {
          if (entryId) ignoredMessageIds.add(entryId);
          continue;
        }
      }

      ingestAssistantEntry(entry, i);
    }
  };

  const ingestSseEvent = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    let ev = raw as Record<string, any>;
    // Unwrap global event envelope `{ directory?, payload: { type, properties } }`
    if (ev.payload && typeof ev.payload === "object" && typeof ev.payload.type === "string") {
      ev = ev.payload as Record<string, any>;
    }
    const type = typeof ev.type === "string" ? ev.type : "";
    if (!type) return;
    const props = (ev.properties && typeof ev.properties === "object"
      ? ev.properties
      : ev.data && typeof ev.data === "object"
        ? ev.data
        : ev) as Record<string, any>;

    const eventSessionId =
      (typeof props.sessionID === "string" && props.sessionID)
      || (typeof props.sessionId === "string" && props.sessionId)
      || (typeof props.part?.sessionID === "string" && props.part.sessionID)
      || (typeof props.info?.sessionID === "string" && props.info.sessionID)
      || (typeof props.entry?.sessionID === "string" && props.entry.sessionID)
      || undefined;
    if (eventSessionId && eventSessionId !== sessionId) return;

    if (type === "message.updated") {
      const info = (props.info && typeof props.info === "object" ? props.info : props) as Record<string, any>;
      const id = typeof info.id === "string" ? info.id : undefined;
      const role = typeof info.role === "string" ? info.role : undefined;
      const parentId = typeof info.parentID === "string"
        ? info.parentID
        : typeof info.parentId === "string"
          ? info.parentId
          : undefined;
      if (!id) return;
      if (role) messageRoles.set(id, role);
      if (submittedMessageId && id === submittedMessageId) {
        turnActive = true;
        ignoredMessageIds.add(id);
        return;
      }
      if (role === "user") {
        ignoredMessageIds.add(id);
        return;
      }
      if (role === "assistant") {
        if (submittedMessageId && parentId) {
          if (parentId === submittedMessageId || ownedAssistantMessageIds.has(parentId)) {
            turnActive = true;
            ownedAssistantMessageIds.add(id);
            ignoredMessageIds.delete(id);
          } else {
            ignoredMessageIds.add(id);
          }
        } else if (!turnActive) {
          ignoredMessageIds.add(id);
        } else {
          ownedAssistantMessageIds.add(id);
        }
      }
      return;
    }

    if (!turnActive || !submittedMessageId) return;

    if (type === "message.part.delta") {
      const part = (props.part && typeof props.part === "object" ? props.part : undefined) as Record<string, any> | undefined;
      const messageId =
        (typeof props.messageID === "string" && props.messageID)
        || (typeof props.messageId === "string" && props.messageId)
        || (typeof part?.messageID === "string" && part.messageID)
        || undefined;
      if (isForeignOrUserMessage(messageId)) return;
      if (part?.role && part.role !== "assistant") return;

      const field = typeof props.field === "string" ? props.field : undefined;
      if (field && field !== "text" && field !== "reasoning") return;

      const delta = typeof props.delta === "string" ? props.delta : "";
      if (!delta) return;

      const partId =
        (typeof props.partID === "string" && props.partID)
        || (typeof props.partId === "string" && props.partId)
        || (typeof part?.id === "string" && part.id)
        || undefined;
      const rawPartType =
        (typeof part?.type === "string" && part.type)
        || (typeof props.partType === "string" && props.partType)
        || (partId ? partKindById.get(partId) : undefined)
        || (field === "reasoning" ? "reasoning" : undefined);

      if (rawPartType !== "reasoning" && rawPartType !== "text") return;
      if (partId) partKindById.set(partId, rawPartType);
      const partKey = partId ?? `${messageId ?? "active"}:${rawPartType}`;
      const prev = emittedTextByPart.get(partKey) ?? "";
      emitTextDelta(rawPartType, partKey, messageId, delta, prev + delta);
      return;
    }

    if (type === "message.part.updated") {
      const part = (props.part && typeof props.part === "object" ? props.part : props) as Record<string, any>;
      if (!part || typeof part !== "object") return;
      const messageId =
        (typeof part.messageID === "string" && part.messageID)
        || (typeof part.messageId === "string" && part.messageId)
        || (typeof props.messageID === "string" && props.messageID)
        || undefined;
      if (isForeignOrUserMessage(messageId)) return;
      if (part.role && part.role !== "assistant") return;

      const partId = typeof part.id === "string" && part.id ? part.id : undefined;
      const pType = typeof part.type === "string" ? part.type : "";

      if (pType === "reasoning" || pType === "text") {
        if (partId) partKindById.set(partId, pType);
        const partKey = partId ?? `${messageId ?? "active"}:${pType}`;
        if (typeof part.text === "string") {
          handleCumulativeTextPart(pType, partKey, messageId, part.text);
        } else if (typeof props.delta === "string" && props.delta) {
          const prev = emittedTextByPart.get(partKey) ?? "";
          emitTextDelta(pType, partKey, messageId, props.delta, prev + props.delta);
        }
        return;
      }

      if (TOOL_PART_TYPES.has(pType)) {
        if (partId) partKindById.set(partId, "tool");
        handleToolPart(part, partId ?? `${messageId ?? "active"}:tool`, false, true, messageId);
      }
      return;
    }

    if (type === "session.entry.updated" || type === "entry.updated") {
      const entry = (props.entry && typeof props.entry === "object" ? props.entry : props) as OpenCodeV2Entry;
      if (entry?.type === "assistant" && !isForeignOrUserMessage(entry.id)) {
        ingestAssistantEntry(entry, 0);
      }
    }
  };

  return {
    beginTurn,
    markTurnActive,
    isTurnActive: () => turnActive,
    ingestSseEvent,
    ingestV2EntriesAfter,
    reset,
  };
}

/**
 * Parse raw UTF-8 SSE text chunks into decoded JSON payloads.
 * Pure stateful parser exported for deterministic unit testing.
 */
export function createSseJsonParser(onEvent: (payload: unknown) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let lineBuffer = "";
  let dataLines: string[] = [];

  const safeEmit = (payload: unknown) => {
    try {
      onEvent(payload);
    } catch {
      // Isolate downstream callback errors so SSE parsing and cleanup continue.
    }
  };

  const dispatchData = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n").trim();
    dataLines = [];
    if (!raw || raw === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Ignore malformed/keepalive SSE frames.
      return;
    }
    safeEmit(parsed);
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      dispatchData();
      return;
    }
    if (line.startsWith(":")) return; // SSE comment / heartbeat
    if (line.startsWith("data:")) {
      const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
      dataLines.push(value);
      // Fast-path single-line JSON `data: {...}` so we don't stall if a proxy
      // delays the trailing empty line.
      if (dataLines.length === 1 && value.trim().startsWith("{") && value.trim().endsWith("}")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(value);
        } catch {
          // Multi-line JSON payload — wait for blank line.
          return;
        }
        dataLines = [];
        safeEmit(parsed);
      }
    }
  };

  return {
    push(chunk: string) {
      if (!chunk) return;
      lineBuffer += chunk;
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    },
    flush() {
      if (lineBuffer) {
        processLine(lineBuffer);
        lineBuffer = "";
      }
      dispatchData();
    },
  };
}

export interface OpenCodeSseTapOptions {
  url: string;
  password: string;
  directory?: string;
  paths: readonly string[];
  onEvent: (payload: unknown) => void;
  signal: AbortSignal;
}

function tapSingleSsePath(
  targetUrl: URL,
  headers: Record<string, string>,
  onEvent: (payload: unknown) => void,
  signal: AbortSignal,
): Promise<"fallback" | "done"> {
  if (signal.aborted) return Promise.resolve("done");
  const requestFn = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    let settled = false;
    let activeRes: IncomingMessage | null = null;
    const finish = (outcome: "fallback" | "done") => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => {
      try { activeRes?.destroy(); } catch {}
      try { req.destroy(); } catch {}
      finish("done");
    };
    const req = requestFn(
      targetUrl,
      {
        method: "GET",
        headers: { ...headers, connection: "close" },
        agent: false,
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        if (signal.aborted) {
          res.destroy();
          finish("done");
          return;
        }
        if (status === 404 || status === 405) {
          res.resume();
          res.destroy();
          finish("fallback");
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          res.destroy();
          finish("done");
          return;
        }
        const decoder = new TextDecoder();
        const parser = createSseJsonParser(onEvent);
        res.on("data", (chunk: Buffer | string) => {
          if (signal.aborted) return;
          try {
            const text = typeof chunk === "string"
              ? chunk
              : decoder.decode(chunk, { stream: true });
            if (text) parser.push(text);
          } catch {
            // Keep SSE tap resilient against unexpected decode/parser errors.
          }
        });
        res.on("end", () => {
          if (!signal.aborted) {
            try {
              parser.push(decoder.decode());
              parser.flush();
            } catch {}
          }
          finish("done");
        });
        res.on("close", () => finish("done"));
        res.on("error", () => finish("done"));
      },
    );
    req.on("error", () => finish("done"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    req.end();
  });
}

/**
 * Lightweight, best-effort per-turn SSE tap for OpenCode (`GET /api/event` or
 * `/event`). Uses dedicated `node:http(s)` transport so `signal.abort()` tears
 * down the underlying TCP socket immediately across Bun/Node versions without
 * stalling in a pending `fetch()` stream read. Exits quietly on 404/405/error.
 */
export function startOpenCodeSseTap(opts: OpenCodeSseTapOptions): Promise<void> {
  const auth = `Basic ${Buffer.from(`opencode:${opts.password}`).toString("base64")}`;
  const baseUrl = opts.url.replace(/\/+$/, "");
  return (async () => {
    for (const path of opts.paths) {
      if (opts.signal.aborted) return;
      try {
        const targetUrl = new URL(`${baseUrl}${path}`);
        if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") return;
        const headers: Record<string, string> = {
          authorization: auth,
          accept: "text/event-stream",
        };
        if (opts.directory) {
          headers["x-opencode-directory"] = opencodeDirectoryHeader(opts.directory);
        }
        const outcome = await tapSingleSsePath(targetUrl, headers, opts.onEvent, opts.signal);
        if (outcome === "fallback") continue;
        return;
      } catch {
        // Abort or transport drop: exit quietly; polling / final reply remains authoritative.
        return;
      }
    }
  })();
}
