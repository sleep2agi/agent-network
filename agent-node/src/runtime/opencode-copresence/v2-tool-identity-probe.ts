// #6188 PR 1 — Authoritative OpenCode V2 shared-server caller identity verifier,
// single-use anti-replay guard, and fail-closed capability probe.
//
// Empirically verified against real `@opencode/cli@2.0.22`:
//   - OpenCode V2 exposes MCP servers to the model via Code Mode (`execute`)
//     as `tools.<mcpServerName>.<toolName>(input)`.
//   - BEFORE the MCP `POST /mcp` (`tools/call`) HTTP handler returns:
//       1) `GET /api/session/:id/message?order=desc` immediately shows the active
//          assistant message strictly after the node-submitted `user` entry,
//          carrying `{ type: "tool", id: <outerCallId>, name: "execute",
//          state: { status: "running", ... } }`.
//       2) `GET /api/event` SSE immediately emits `session.tool.progress` with:
//            data.sessionID === <boundSessionId>,
//            data.assistantMessageID === <assistantEntryId>,
//            data.id === <outerCallId>,
//            data.metadata.toolCalls[idx] === {
//              tool: "<mcpServerName>.<toolName>",
//              status: "running",
//              input: { ...exact full arguments including call_nonce... }
//            }
//   - Raw `fetch()` inside Code Mode or external `curl` with a stolen Bearer
//     token from `opencode.json` NEVER produces a matching `session.tool.progress`
//     entry for `<mcpServerName>.<toolName>` under the node's bound session and
//     active turn.
//   - Any server/version that cannot provide verifiable in-flight tool-call
//     identity fails closed and never advertises `secret_broker_capable`.

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import { createSseJsonParser } from "./live-stream";
import { isWithinWorkspacePath, opencodeDirectoryHeader, sameWorkspacePath } from "./workspace-path";

export const VERIFIED_INFLIGHT_TOOL_IDENTITY_V2_VERSIONS: ReadonlySet<string> = new Set([
  "2.0.22",
]);

export const V2_DEPLOY_BROKER_IDENTITY_MODE = "v2_sse_progress_and_history_turn_verified" as const;

export type V2ToolIdentityUnsupportedReason =
  | "borrowed_v1_unsupported"
  | "external_codex_unsupported"
  | "not_shared_v2_server"
  | "invalid_shared_server_url"
  | "session_not_bound"
  | "server_info_unavailable"
  | "unverified_opencode_v2_version"
  | "session_scope_mismatch"
  | "sse_event_stream_unavailable"
  | "deploy_broker_mcp_not_connected";

export type V2ToolIdentityProbeResult =
  | {
      capable: true;
      identityMode: typeof V2_DEPLOY_BROKER_IDENTITY_MODE;
      serverVersion: string;
      serverPid: number;
    }
  | {
      capable: false;
      reason: V2ToolIdentityUnsupportedReason;
      detail: string;
    };

export type V2CallerVerifyFailureCode =
  | "no_active_node_turn"
  | "meta_session_mismatch"
  | "server_identity_mismatch"
  | "session_scope_mismatch"
  | "active_turn_not_in_history"
  | "turn_owner_mismatch"
  | "caller_session_unverified"
  | "call_already_consumed";

export interface V2VerifiedToolCallProof {
  sessionId: string;
  userMessageId: string;
  assistantMessageId: string;
  callId: string;
  toolCallIndex: number | null;
  toolName: string;
  mode: "code_mode_sse_progress" | "direct_history_tool";
  replayKey: string;
}

export type V2CallerVerifyResult =
  | { ok: true; proof: V2VerifiedToolCallProof }
  | { ok: false; code: V2CallerVerifyFailureCode; detail: string };

export interface V2ActiveNodeTurn {
  sessionId: string;
  userMessageId: string;
}

export interface ObservedInflightToolCall {
  sessionId: string;
  assistantMessageId: string;
  outerCallId: string;
  toolCallIndex: number | null;
  tool: string;
  status: "running" | "pending";
  input: unknown;
  observedAt: number;
}

const SESSION_ID_RE = /^ses_[A-Za-z0-9]+$/;
const MESSAGE_ID_RE = /^msg_[A-Za-z0-9]+$/;
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:\d+$/;
const RUNNING_STATUSES: ReadonlySet<string> = new Set(["running", "pending"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Canonical JSON deep equality:
 * - Object key order is ignored; explicit `undefined` properties are omitted.
 * - Non-finite numbers (`NaN`, `Infinity`) never equal anything.
 * - Arrays must match in exact length and order.
 */
export function canonicalJsonEquals(a: unknown, b: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof a === "number" || typeof b === "number") {
    return typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b) && a === b;
  }
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!canonicalJsonEquals(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Object.keys(a).filter((k) => a[k] !== undefined).sort();
  const keysB = Object.keys(b).filter((k) => b[k] !== undefined).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (key !== keysB[i]) return false;
    if (!canonicalJsonEquals(a[key], b[key], depth + 1)) return false;
  }
  return true;
}

/**
 * Match observed OpenCode V2 tool name against a node's exact deploy broker MCP
 * server + tool name (Code Mode uses `<server>.<tool>`, direct registry uses
 * `<server>_<tool>`). Never matches generic `execute`/`shell` or another server.
 */
export function matchesExpectedDeployTool(
  observedTool: unknown,
  mcpServerName: string,
  mcpToolName: string,
): boolean {
  if (typeof observedTool !== "string" || !observedTool || !mcpServerName || !mcpToolName) return false;
  return observedTool === `${mcpServerName}.${mcpToolName}` || observedTool === `${mcpServerName}_${mcpToolName}`;
}

export interface V2ToolCallReplayGuard {
  hasConsumed(replayKey: string, callNonce: string): boolean;
  tryConsume(replayKey: string, callNonce: string): boolean;
  size(): { callKeys: number; nonces: number };
}

/**
 * Single-use anti-replay guard tracking both consumed `(session:msg:call:idx)`
 * keys and consumed `call_nonce` values. Atomic in single-threaded JS.
 */
export function createV2ToolCallReplayGuard(maxEntries = 10_000): V2ToolCallReplayGuard {
  const cap = Math.max(64, Math.trunc(maxEntries));
  const consumedKeys = new Set<string>();
  const consumedNonces = new Set<string>();

  const pruneOldest = (set: Set<string>) => {
    while (set.size > cap) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  };

  return {
    hasConsumed(replayKey: string, callNonce: string): boolean {
      return consumedKeys.has(replayKey) || consumedNonces.has(callNonce);
    },
    tryConsume(replayKey: string, callNonce: string): boolean {
      if (!replayKey || !callNonce) return false;
      if (consumedKeys.has(replayKey) || consumedNonces.has(callNonce)) return false;
      consumedKeys.add(replayKey);
      consumedNonces.add(callNonce);
      pruneOldest(consumedKeys);
      pruneOldest(consumedNonces);
      return true;
    },
    size() {
      return { callKeys: consumedKeys.size, nonces: consumedNonces.size };
    },
  };
}

export interface V2ToolIdentityObserver {
  ingestSseEvent(raw: unknown): void;
  listRunningCalls(filter?: {
    assistantMessageIds?: ReadonlySet<string>;
    mcpServerName?: string;
    mcpToolName?: string;
  }): ObservedInflightToolCall[];
  waitForUpdate(timeoutMs: number): Promise<void>;
  isConnected(): boolean;
  lastEventAt(): number | null;
  clearTurn(assistantMessageId?: string): void;
}

/**
 * Stateful observer of OpenCode V2 `/api/event` SSE frames, strictly scoped
 * to ONE pinned `boundSessionId`. Tracks in-flight Code-Mode MCP tool calls
 * (`session.tool.progress` -> `data.metadata.toolCalls[]`) and direct tool calls.
 */
export function createV2ToolIdentityObserver(
  boundSessionId: string,
  opts: { now?: () => number } = {},
): V2ToolIdentityObserver {
  const now = opts.now ?? Date.now;
  let connected = false;
  let lastAt: number | null = null;
  const activeCalls = new Map<string, ObservedInflightToolCall>();
  const waiters = new Set<() => void>();

  const notifyWaiters = () => {
    for (const resolveWaiter of [...waiters]) {
      waiters.delete(resolveWaiter);
      resolveWaiter();
    }
  };

  const removeOuterCall = (assistantMessageId: string, outerCallId: string) => {
    const prefix = `${assistantMessageId}:${outerCallId}:`;
    for (const key of [...activeCalls.keys()]) {
      if (key.startsWith(prefix)) activeCalls.delete(key);
    }
  };

  const ingestSseEvent = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const ev = raw as Record<string, any>;
    const type = typeof ev.type === "string" ? ev.type : "";
    lastAt = now();

    if (type === "server.connected") {
      connected = true;
      notifyWaiters();
      return;
    }

    // Standard OpenCode V2 durable/live events carry payload under `data`.
    const data = ev.data && typeof ev.data === "object" ? ev.data as Record<string, any> : null;
    if (data) {
      const sid = typeof data.sessionID === "string" ? data.sessionID : "";
      if (sid && sid !== boundSessionId) return;

      if (type === "session.tool.progress") {
        if (sid !== boundSessionId) return;
        const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : "";
        const outerCallId = typeof data.id === "string" ? data.id : "";
        const toolCalls = Array.isArray(data.metadata?.toolCalls) ? data.metadata.toolCalls : null;
        if (!assistantMessageId || !outerCallId || !toolCalls) return;

        // Replace snapshot for this outer execute call with the latest progress array.
        removeOuterCall(assistantMessageId, outerCallId);
        for (let idx = 0; idx < toolCalls.length; idx++) {
          const item = toolCalls[idx];
          if (!item || typeof item !== "object") continue;
          const tool = typeof item.tool === "string" ? item.tool : "";
          const status = typeof item.status === "string" ? item.status.toLowerCase() : "";
          if (!tool || !RUNNING_STATUSES.has(status)) continue;
          const key = `${assistantMessageId}:${outerCallId}:${idx}`;
          activeCalls.set(key, {
            sessionId: boundSessionId,
            assistantMessageId,
            outerCallId,
            toolCallIndex: idx,
            tool,
            status: status === "pending" ? "pending" : "running",
            input: item.input,
            observedAt: now(),
          });
        }
        notifyWaiters();
        return;
      }

      if (type === "session.tool.called") {
        if (sid !== boundSessionId) return;
        const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : "";
        const callId = typeof data.id === "string" ? data.id : "";
        const toolName = typeof data.name === "string" ? data.name : "";
        if (assistantMessageId && callId && toolName && toolName !== "execute") {
          const key = `${assistantMessageId}:${callId}:direct`;
          activeCalls.set(key, {
            sessionId: boundSessionId,
            assistantMessageId,
            outerCallId: callId,
            toolCallIndex: null,
            tool: toolName,
            status: "running",
            input: data.input,
            observedAt: now(),
          });
          notifyWaiters();
        }
        return;
      }

      if (
        type === "session.tool.completed"
        || type === "session.tool.failed"
        || type === "session.tool.error"
      ) {
        if (sid !== boundSessionId) return;
        const assistantMessageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : "";
        const outerCallId = typeof data.id === "string" ? data.id : "";
        if (assistantMessageId && outerCallId) {
          removeOuterCall(assistantMessageId, outerCallId);
          notifyWaiters();
        }
        return;
      }

      if (type === "session.idle" || type === "session.execution.ended") {
        if (sid === boundSessionId) {
          activeCalls.clear();
          notifyWaiters();
        }
        return;
      }
    }

    // Secondary compatibility: legacy/variant `message.part.updated` format.
    if (type === "message.part.updated") {
      const part = ev.properties?.part;
      if (!part || typeof part !== "object") return;
      if (part.sessionID !== boundSessionId || part.type !== "tool") return;
      const assistantMessageId = typeof part.messageID === "string" ? part.messageID : "";
      const callId = typeof part.callID === "string" ? part.callID : (typeof part.id === "string" ? part.id : "");
      const tool = typeof part.tool === "string" ? part.tool : (typeof part.name === "string" ? part.name : "");
      const status = typeof part.state?.status === "string" ? part.state.status.toLowerCase() : "";
      if (!assistantMessageId || !callId) return;
      const key = `${assistantMessageId}:${callId}:direct`;
      if (tool && RUNNING_STATUSES.has(status)) {
        activeCalls.set(key, {
          sessionId: boundSessionId,
          assistantMessageId,
          outerCallId: callId,
          toolCallIndex: null,
          tool,
          status: status === "pending" ? "pending" : "running",
          input: part.state?.input ?? part.input,
          observedAt: now(),
        });
      } else {
        activeCalls.delete(key);
      }
      notifyWaiters();
    }
  };

  return {
    ingestSseEvent,
    listRunningCalls(filter) {
      const out: ObservedInflightToolCall[] = [];
      for (const entry of activeCalls.values()) {
        if (filter?.assistantMessageIds && !filter.assistantMessageIds.has(entry.assistantMessageId)) {
          continue;
        }
        if (
          filter?.mcpServerName
          && filter?.mcpToolName
          && !matchesExpectedDeployTool(entry.tool, filter.mcpServerName, filter.mcpToolName)
        ) {
          continue;
        }
        out.push(entry);
      }
      return out;
    },
    waitForUpdate(timeoutMs: number): Promise<void> {
      const wait = Math.max(1, Math.trunc(timeoutMs));
      return new Promise<void>((resolveWait) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          waiters.delete(finish);
          resolveWait();
        };
        const timer = setTimeout(finish, wait);
        timer.unref?.();
        waiters.add(finish);
      });
    },
    isConnected: () => connected,
    lastEventAt: () => lastAt,
    clearTurn(assistantMessageId?: string) {
      if (!assistantMessageId) {
        activeCalls.clear();
        return;
      }
      for (const [k, v] of [...activeCalls.entries()]) {
        if (v.assistantMessageId === assistantMessageId) activeCalls.delete(k);
      }
    },
  };
}

export interface HistoryRunningToolPart {
  assistantMessageId: string;
  callId: string;
  name: string;
  status: "running" | "pending";
  input: unknown;
}

export type ActiveTurnHistoryVerdict =
  | { ok: true; ownedAssistantMessageIds: Set<string>; runningToolParts: HistoryRunningToolPart[] }
  | { ok: false; code: "active_turn_not_in_history" | "turn_owner_mismatch"; detail: string };

/**
 * Inspect `GET /api/session/:id/message?order=desc` data array and extract
 * running tool parts belonging STRICTLY to `activeUserMessageId` (with zero
 * intervening foreign `user` or `idle` entries).
 */
export function extractActiveTurnRunningTools(
  entriesNewestFirst: readonly Record<string, any>[],
  activeUserMessageId: string,
): ActiveTurnHistoryVerdict {
  const afterNewestFirst: Record<string, any>[] = [];
  let foundAnchor = false;
  for (const entry of entriesNewestFirst) {
    if (entry && entry.id === activeUserMessageId && entry.type === "user") {
      foundAnchor = true;
      break;
    }
    afterNewestFirst.push(entry);
  }
  if (!foundAnchor) {
    return {
      ok: false,
      code: "active_turn_not_in_history",
      detail: "Active node-submitted user turn not found in bound session history",
    };
  }

  const chronological = afterNewestFirst.reverse();
  const ownedAssistantMessageIds = new Set<string>();
  const runningToolParts: HistoryRunningToolPart[] = [];

  for (const entry of chronological) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "user") {
      return {
        ok: false,
        code: "turn_owner_mismatch",
        detail: "A foreign or subsequent user message superseded the active node turn",
      };
    }
    if (entry.type === "idle") {
      return {
        ok: false,
        code: "turn_owner_mismatch",
        detail: "The active node turn has already reached idle",
      };
    }
    if (entry.type !== "assistant" || typeof entry.id !== "string" || !entry.id) continue;
    ownedAssistantMessageIds.add(entry.id);
    const parts = Array.isArray(entry.content) ? entry.content : [];
    for (const part of parts) {
      if (!part || typeof part !== "object" || part.type !== "tool") continue;
      const rawStatus = typeof part.state?.status === "string"
        ? part.state.status.toLowerCase()
        : typeof part.status === "string"
          ? part.status.toLowerCase()
          : "";
      if (!RUNNING_STATUSES.has(rawStatus)) continue;
      const callId = (typeof part.id === "string" && part.id)
        || (typeof part.callID === "string" && part.callID)
        || "";
      const name = (typeof part.name === "string" && part.name)
        || (typeof part.tool === "string" && part.tool)
        || "";
      if (!callId || !name) continue;
      runningToolParts.push({
        assistantMessageId: entry.id,
        callId,
        name,
        status: rawStatus === "pending" ? "pending" : "running",
        input: part.state?.input ?? part.input,
      });
    }
  }

  return { ok: true, ownedAssistantMessageIds, runningToolParts };
}

export interface VerifyV2DeployToolCallerOptions {
  /** Pinned shared server identity owned by this node. */
  expectedServerVersion: string;
  expectedServerPid: number;
  boundSessionId: string;
  workspaceRoot: string;
  /** Registered deploy broker MCP server name and tool name for THIS node. */
  mcpServerName: string;
  mcpToolName: string;
  /** Currently active node-dispatched turn (`null` when idle or during human TUI turns). */
  getActiveTurn: () => V2ActiveNodeTurn | null;
  /** Raw validated MCP `params.arguments` (must already contain validated `call_nonce`). */
  requestArguments: Record<string, unknown> & { call_nonce: string };
  /** Optional MCP `params._meta["ai.opencode/sessionID"]` (checked if present, never trusted alone). */
  metaSessionId?: unknown;
  /** Scoped SSE observer bound to `boundSessionId`. */
  observer: V2ToolIdentityObserver;
  /** Single-use anti-replay guard shared across calls on this node. */
  replayGuard: V2ToolCallReplayGuard;
  /** Authenticated read-only HTTP client to the shared OpenCode V2 server. */
  fetchJson: (path: string) => Promise<any>;
  /** Bounded grace window waiting for SSE `session.tool.progress` when TCP lags behind POST /mcp. */
  sseMatchGraceMs?: number;
  platform?: NodeJS.Platform;
}

/**
 * Four-gate authoritative caller verification for a shared OpenCode V2 deploy broker:
 *   Gate 1: Active node-dispatched turn on `boundSessionId` (fail-closed when idle or TUI turn).
 *   Gate 2: Shared server `(version, pid)` + session workspace attestation.
 *   Gate 3: Bound session `/api/session/:id/message` proves active turn ownership & running tool.
 *   Gate 4: Exact running tool-call match (`sessionID`, `assistantMessageID`, `callID`,
 *           expected deploy tool name, canonical `input` incl. `call_nonce`) + atomic single-use
 *           anti-replay consumption.
 */
export async function verifyV2DeployToolCaller(
  opts: VerifyV2DeployToolCallerOptions,
): Promise<V2CallerVerifyResult> {
  const platform = opts.platform ?? process.platform;
  const activeAtStart = opts.getActiveTurn();

  // Gate 1: active node-owned turn required (local TUI turns fail closed by default)
  if (
    !activeAtStart
    || activeAtStart.sessionId !== opts.boundSessionId
    || !SESSION_ID_RE.test(opts.boundSessionId)
    || !MESSAGE_ID_RE.test(activeAtStart.userMessageId)
  ) {
    return {
      ok: false,
      code: "no_active_node_turn",
      detail: "No active node-dispatched turn is currently running on the bound session",
    };
  }

  // Optional _meta hint: reject immediately on mismatch, never trust on match alone.
  if (
    opts.metaSessionId !== undefined
    && opts.metaSessionId !== null
    && opts.metaSessionId !== opts.boundSessionId
  ) {
    return {
      ok: false,
      code: "meta_session_mismatch",
      detail: "MCP _meta sessionID does not match this node's bound session",
    };
  }

  // Gate 2: verify shared server process identity and bound session scope
  let info: any;
  let sessionBody: any;
  try {
    [info, sessionBody] = await Promise.all([
      opts.fetchJson("/api/info"),
      opts.fetchJson(`/api/session/${opts.boundSessionId}`),
    ]);
  } catch {
    return {
      ok: false,
      code: "server_identity_mismatch",
      detail: "Unable to query shared OpenCode V2 server identity",
    };
  }

  if (info?.version !== opts.expectedServerVersion || info?.pid !== opts.expectedServerPid) {
    return {
      ok: false,
      code: "server_identity_mismatch",
      detail: "Shared OpenCode V2 server version or pid no longer matches the pinned instance",
    };
  }

  const sessionData = sessionBody?.data ?? sessionBody;
  const sessionDir = sessionData?.location?.directory;
  if (
    sessionData?.id !== opts.boundSessionId
    || !isWithinWorkspacePath(sessionDir, resolve(opts.workspaceRoot), platform)
  ) {
    return {
      ok: false,
      code: "session_scope_mismatch",
      detail: "Bound session id or workspace directory failed scope verification",
    };
  }

  // Gate 3: read bound session history to confirm active turn ownership & running tool parts
  let messagesBody: any;
  try {
    messagesBody = await opts.fetchJson(`/api/session/${opts.boundSessionId}/message?order=desc&limit=20`);
  } catch {
    return {
      ok: false,
      code: "active_turn_not_in_history",
      detail: "Failed to read bound session message history",
    };
  }
  const entries = Array.isArray(messagesBody?.data) ? messagesBody.data : [];
  const history = extractActiveTurnRunningTools(entries, activeAtStart.userMessageId);
  if (!history.ok) {
    return { ok: false, code: history.code, detail: history.detail };
  }
  if (history.runningToolParts.length === 0) {
    return {
      ok: false,
      code: "caller_session_unverified",
      detail: "Bound session active turn has no running tool call",
    };
  }

  const runningOuterCallIdsByAssistant = new Map<string, Set<string>>();
  for (const part of history.runningToolParts) {
    let set = runningOuterCallIdsByAssistant.get(part.assistantMessageId);
    if (!set) {
      set = new Set<string>();
      runningOuterCallIdsByAssistant.set(part.assistantMessageId, set);
    }
    set.add(part.callId);
  }

  const findCandidateMatch = (): Omit<V2VerifiedToolCallProof, "userMessageId"> | null => {
    // Path A (primary on @opencode/cli@2.0.22 Code Mode): SSE `session.tool.progress`
    // cross-checked against Gate 3 owned assistant message + running outer `execute` callID.
    const sseMatches = opts.observer.listRunningCalls({
      assistantMessageIds: history.ownedAssistantMessageIds,
      mcpServerName: opts.mcpServerName,
      mcpToolName: opts.mcpToolName,
    });
    for (const candidate of sseMatches) {
      const runningOuters = runningOuterCallIdsByAssistant.get(candidate.assistantMessageId);
      if (!runningOuters || !runningOuters.has(candidate.outerCallId)) continue;
      if (!canonicalJsonEquals(candidate.input, opts.requestArguments)) continue;
      const idxSuffix = candidate.toolCallIndex === null ? "direct" : String(candidate.toolCallIndex);
      const replayKey = `${opts.boundSessionId}:${candidate.assistantMessageId}:${candidate.outerCallId}:${idxSuffix}`;
      return {
        sessionId: opts.boundSessionId,
        assistantMessageId: candidate.assistantMessageId,
        callId: candidate.outerCallId,
        toolCallIndex: candidate.toolCallIndex,
        toolName: candidate.tool,
        mode: "code_mode_sse_progress",
        replayKey,
      };
    }

    // Path B (future/direct-tool builds): direct running deploy tool part in `/message`.
    for (const part of history.runningToolParts) {
      if (!matchesExpectedDeployTool(part.name, opts.mcpServerName, opts.mcpToolName)) continue;
      if (!canonicalJsonEquals(part.input, opts.requestArguments)) continue;
      const replayKey = `${opts.boundSessionId}:${part.assistantMessageId}:${part.callId}:direct`;
      return {
        sessionId: opts.boundSessionId,
        assistantMessageId: part.assistantMessageId,
        callId: part.callId,
        toolCallIndex: null,
        toolName: part.name,
        mode: "direct_history_tool",
        replayKey,
      };
    }

    return null;
  };

  let matched = findCandidateMatch();
  const graceMs = Math.max(0, Math.min(2_000, opts.sseMatchGraceMs ?? 300));
  if (!matched && graceMs > 0) {
    const deadline = Date.now() + graceMs;
    while (!matched && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await opts.observer.waitForUpdate(remaining);
      matched = findCandidateMatch();
    }
  }

  if (!matched) {
    return {
      ok: false,
      code: "caller_session_unverified",
      detail: "No running deploy tool call in the bound session matches this invocation's arguments and call_nonce",
    };
  }

  // Re-check turn ownership synchronously right before atomic single-use consumption.
  const activeAtCommit = opts.getActiveTurn();
  if (
    !activeAtCommit
    || activeAtCommit.sessionId !== activeAtStart.sessionId
    || activeAtCommit.userMessageId !== activeAtStart.userMessageId
  ) {
    return {
      ok: false,
      code: "no_active_node_turn",
      detail: "Active node turn ended before verification completed",
    };
  }

  if (!opts.replayGuard.tryConsume(matched.replayKey, opts.requestArguments.call_nonce)) {
    return {
      ok: false,
      code: "call_already_consumed",
      detail: "This tool callID or call_nonce has already been consumed",
    };
  }

  return {
    ok: true,
    proof: {
      ...matched,
      userMessageId: activeAtStart.userMessageId,
    },
  };
}

export interface ProbeV2SharedToolIdentityOptions {
  runtime: string;
  opencodeGeneration?: "v1" | "v2" | string;
  opencodeBorrowedV1?: boolean;
  codexAppServerUrl?: string;
  sharedServerUrl?: string;
  sharedServerPassword?: string;
  boundSessionId?: string;
  workspaceRoot: string;
  expectedMcpServerName?: string;
  timeoutMs?: number;
  verifiedVersions?: ReadonlySet<string>;
  platform?: NodeJS.Platform;
  /** Test seam to override HTTP JSON fetch; defaults to native fetch against loopback URL. */
  fetchJson?: (path: string) => Promise<any>;
  /** Test seam to override SSE `/api/event` readiness check. */
  probeSseConnected?: (timeoutMs: number) => Promise<boolean>;
}

async function defaultFetchOpenCodeJson(
  baseUrl: string,
  password: string,
  directory: string,
  path: string,
  timeoutMs: number,
): Promise<any> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
      "x-opencode-directory": opencodeDirectoryHeader(directory),
      accept: "application/json",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function defaultProbeSseConnected(
  baseUrl: string,
  password: string,
  directory: string,
  timeoutMs: number,
): Promise<boolean> {
  const target = new URL(`${baseUrl}/api/event`);
  const requestFn = target.protocol === "https:" ? httpsRequest : httpRequest;
  return await new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { req.destroy(); } catch {}
      resolveProbe(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();

    const req = requestFn(
      target,
      {
        method: "GET",
        agent: false,
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
          accept: "text/event-stream",
          "x-opencode-directory": opencodeDirectoryHeader(directory),
          connection: "close",
        },
      },
      (res) => {
        const ct = String(res.headers["content-type"] ?? "").toLowerCase();
        if (res.statusCode !== 200 || !ct.includes("text/event-stream")) {
          res.resume();
          finish(false);
          return;
        }
        const decoder = new TextDecoder();
        const parser = createSseJsonParser((payload) => {
          if (payload && typeof payload === "object" && (payload as any).type === "server.connected") {
            finish(true);
          }
        });
        res.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
          if (text) parser.push(text);
        });
        res.on("end", () => finish(false));
        res.on("error", () => finish(false));
      },
    );
    req.on("error", () => finish(false));
    req.end();
  });
}

/**
 * Pre-enablement fail-closed capability probe for shared OpenCode V2 deploy broker.
 * Advertises `capable: true` ONLY when every identity verification precondition is
 * concretely verified against the live loopback shared OpenCode V2 server.
 */
export async function probeV2SharedToolIdentityCapability(
  opts: ProbeV2SharedToolIdentityOptions,
): Promise<V2ToolIdentityProbeResult> {
  if (opts.opencodeBorrowedV1) {
    return {
      capable: false,
      reason: "borrowed_v1_unsupported",
      detail: "Borrowed OpenCode V1 does not expose verifiable in-flight tool-call session identity",
    };
  }
  if (opts.runtime === "codex-app-server" || opts.codexAppServerUrl) {
    return {
      capable: false,
      reason: "external_codex_unsupported",
      detail: "External Codex app-server is outside the OpenCode V2 deploy broker scope",
    };
  }
  if (opts.runtime !== "opencode" || opts.opencodeGeneration !== "v2" || !opts.sharedServerUrl) {
    return {
      capable: false,
      reason: "not_shared_v2_server",
      detail: "Deploy broker identity probe applies only to shared OpenCode V2 nodes",
    };
  }
  if (!LOOPBACK_URL_RE.test(opts.sharedServerUrl) || !opts.sharedServerPassword) {
    return {
      capable: false,
      reason: "invalid_shared_server_url",
      detail: "Shared OpenCode V2 server requires a loopback URL and private password",
    };
  }
  if (!opts.boundSessionId || !SESSION_ID_RE.test(opts.boundSessionId)) {
    return {
      capable: false,
      reason: "session_not_bound",
      detail: "Node has not yet exclusively bound an OpenCode V2 session",
    };
  }

  const timeoutMs = Math.max(300, Math.min(15_000, opts.timeoutMs ?? 3_000));
  const platform = opts.platform ?? process.platform;
  const directory = resolve(opts.workspaceRoot);
  const fetchJson = opts.fetchJson
    ?? ((path: string) => defaultFetchOpenCodeJson(opts.sharedServerUrl!, opts.sharedServerPassword!, directory, path, timeoutMs));
  const probeSse = opts.probeSseConnected
    ?? ((ms: number) => defaultProbeSseConnected(opts.sharedServerUrl!, opts.sharedServerPassword!, directory, ms));

  let info: any;
  try {
    info = await fetchJson("/api/info");
  } catch {
    return {
      capable: false,
      reason: "server_info_unavailable",
      detail: "Shared OpenCode V2 server /api/info probe failed",
    };
  }

  const version = typeof info?.version === "string" ? info.version : "";
  const pid = Number(info?.pid);
  if (!version || !Number.isSafeInteger(pid) || pid <= 1) {
    return {
      capable: false,
      reason: "server_info_unavailable",
      detail: "Shared OpenCode V2 server /api/info did not return a valid version and pid",
    };
  }

  const allowedVersions = opts.verifiedVersions ?? VERIFIED_INFLIGHT_TOOL_IDENTITY_V2_VERSIONS;
  if (!allowedVersions.has(version)) {
    return {
      capable: false,
      reason: "unverified_opencode_v2_version",
      detail: `OpenCode V2 version ${version} has not passed the in-flight tool-call identity verification gate`,
    };
  }

  let sessionBody: any;
  try {
    sessionBody = await fetchJson(`/api/session/${opts.boundSessionId}`);
  } catch {
    return {
      capable: false,
      reason: "session_scope_mismatch",
      detail: "Failed to verify bound session on shared OpenCode V2 server",
    };
  }
  const sessionData = sessionBody?.data ?? sessionBody;
  if (
    sessionData?.id !== opts.boundSessionId
    || !isWithinWorkspacePath(sessionData?.location?.directory, directory, platform)
  ) {
    return {
      capable: false,
      reason: "session_scope_mismatch",
      detail: "Shared OpenCode V2 session id or directory does not match this node",
    };
  }

  const sseOk = await probeSse(timeoutMs).catch(() => false);
  if (!sseOk) {
    return {
      capable: false,
      reason: "sse_event_stream_unavailable",
      detail: "Shared OpenCode V2 /api/event SSE stream did not confirm server.connected",
    };
  }

  if (opts.expectedMcpServerName) {
    let mcpBody: any;
    try {
      mcpBody = await fetchJson("/api/mcp");
    } catch {
      return {
        capable: false,
        reason: "deploy_broker_mcp_not_connected",
        detail: "Failed to query shared OpenCode V2 /api/mcp status",
      };
    }
    if (mcpBody?.location?.directory && !sameWorkspacePath(mcpBody.location.directory, directory, platform)) {
      return {
        capable: false,
        reason: "deploy_broker_mcp_not_connected",
        detail: "Shared OpenCode V2 /api/mcp observation returned a different workspace",
      };
    }
    const list = Array.isArray(mcpBody?.data) ? mcpBody.data : [];
    const matching = list.filter((entry: any) => entry?.name === opts.expectedMcpServerName);
    if (matching.length !== 1 || matching[0]?.status?.status !== "connected") {
      return {
        capable: false,
        reason: "deploy_broker_mcp_not_connected",
        detail: `Deploy broker MCP server "${opts.expectedMcpServerName}" is not connected in OpenCode V2`,
      };
    }
  }

  return {
    capable: true,
    identityMode: V2_DEPLOY_BROKER_IDENTITY_MODE,
    serverVersion: version,
    serverPid: pid,
  };
}
