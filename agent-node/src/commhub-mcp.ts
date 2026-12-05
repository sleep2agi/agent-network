// In-process SDK-instance MCP server that proxies commhub tool calls to the
// commhub HTTP /mcp endpoint. Workaround for #102 root-cause: the claude
// binary's `--mcp-config` flag does not reliably register HTTP MCP servers
// at runtime — empirically (smoke test 2026-05-15) the binary received the
// `{type:"http", url:...}` config from `mcpServers` but never issued a
// single `/mcp` initialize / tools/list / tools/call from its subprocess,
// so the LLM saw an empty MCP tool list.
//
// Option A (通信龙-confirmed): keep the claude binary subprocess unchanged
// and instead pass an *in-process* McpServer instance via the SDK's
// `mcpServers: { commhub: { type: "sdk", instance, ... } }` path. The
// SDK proxies the binary's tool calls to this in-process instance over the
// already-working SDK transport channel; each registered tool handler then
// forwards the call to commhub's HTTP `/mcp` endpoint using the same Bearer
// auth + JSON-RPC protocol the parent process already uses (cli.ts:2634+).
//
// Net effect for the LLM: tools `mcp__commhub__send_task` /
// `..._get_all_status` / `..._send_message` / `..._send_reply` /
// `..._get_session_status` / `..._get_task` / `..._list_tasks` are visible
// and callable. The naming follows `mcp__<server>__<tool>` with server name
// "commhub" and the bare tool name (e.g. "send_task"), matching the
// commhub server's own registration (server/src/tools.ts).

// Dynamic-import the SDK to keep `--external @anthropic-ai/claude-agent-sdk`
// effective at bundle time — a static import here pulled bun into the SDK's
// optional-dependency resolution graph and copied the 222 MB linux-x64
// claude binary as a bundle asset, blowing up the published package size.
// (The original cli.ts already uses `await import("@anthropic-ai/claude-agent-sdk")`
// inside processWithClaude for the same reason — keep that pattern.)
import type { McpSdkServerConfigWithInstance, SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { renderTaskTrace, safeTaskTraceError, taskTraceEvent } from "./task-trace";
import {
  defaultControlledUploadRoots,
  uploadControlledLocalFile,
} from "./controlled-upload";
import {
  HUB_MAX_ATTACHMENTS,
  isAttachmentRejectionMcpResult,
  prepareBuiltinReplyAttachments,
  REPLY_ATTACHMENTS_META_BUDGET_MS,
  REPLY_ATTACHMENTS_UPLOAD_TIMEOUT_MS,
  type PrepareBuiltinReplyAttachmentsOptions,
} from "./runtime/reply-attachments";
import { probeHubStorageUploadLimit } from "./runtime/direct-storage";


interface CallToolContent { type: "text"; text: string }

function authHeaders(token?: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Per-request timeouts. The initialize handshake is cheap (just opens an
// MCP session) so 10 s is generous; the tools/call may queue server-side
// (db insert, SSE push) but the entire LLM-facing operation should still
// resolve well under 30 s. Without these, a hung commhub HTTP socket
// would pin the LLM tool call indefinitely — the LLM never sees an error,
// the agent looks "stuck mid-think", and the inbox loop can't progress.
// AbortSignal.timeout requires Node 17.3+ / Bun, both already required.
const COMMHUB_INIT_TIMEOUT_MS = 10_000;
const COMMHUB_CALL_TIMEOUT_MS = 30_000;

// One JSON-RPC initialize + tools/call against commhub /mcp per LLM tool
// invocation. Stateless: each call gets a fresh MCP session (commhub-server
// has no per-session sticky state for tool calls). Slight overhead (2 HTTP
// roundtrips per LLM call) but predictable and isolated.
export async function forwardToCommhub(
  hubUrl: string, token: string | undefined,
  toolName: string, args: unknown,
  ): Promise<{ content: CallToolContent[]; isError?: boolean }> {
  const traceArgs = args && typeof args === "object" && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};
  const traceStartedAt = Date.now();
  const isTaskSend = toolName === "send_task";
  const emitTrace = (status: "sending" | "delivered" | "failed", taskId: string | null, error?: unknown) => {
    if (!isTaskSend) return;
    process.stderr.write(`${renderTaskTrace(taskTraceEvent({
      from_alias: String(traceArgs.from_session || "<unknown>"),
      to_alias: String(traceArgs.alias || "<unknown>"),
      task_id: taskId,
      parent_task_id: typeof traceArgs.parent_task_id === "string" ? traceArgs.parent_task_id : null,
      network_id: typeof traceArgs.network_id === "string" ? traceArgs.network_id : null,
      transport: "sdk_mcp_proxy",
      status,
      duration_ms: Date.now() - traceStartedAt,
      lifecycle_tracking: "not_tracked",
      ...(error ? { error_code: "proxy_error", error_message: safeTaskTraceError(error) } : {}),
    }))}\n`);
  };
  const finish = (result: { content: CallToolContent[]; isError?: boolean }) => {
    if (isTaskSend) {
      const text = result.content?.[0]?.text || "";
      let taskId: string | null = null;
      try {
        const parsed = JSON.parse(text);
        taskId = parsed?.task_id || parsed?.message_id || parsed?.id || null;
      } catch {}
      emitTrace(result.isError ? "failed" : "delivered", taskId, result.isError ? text : undefined);
    }
    return result;
  };
  emitTrace("sending", null);
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      // commhub's WebStandardStreamableHTTPServerTransport requires
      // Accept including both application/json and text/event-stream.
      "Accept": "application/json, text/event-stream",
      ...authHeaders(token),
    };
    // Initialize the MCP session (commhub returns session id in mcp-session-id header).
    const initRes = await fetch(`${hubUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "agent-node-mcp-proxy", version: "1.0" },
        },
      }),
      signal: AbortSignal.timeout(COMMHUB_INIT_TIMEOUT_MS),
    });
    if (!initRes.ok) {
      const t = await initRes.text().catch(() => "");
      return finish({ isError: true, content: [{ type: "text", text: `commhub MCP initialize failed: HTTP ${initRes.status} ${t.slice(0, 200)}` }] });
    }
    const sessionId = initRes.headers.get("mcp-session-id") || initRes.headers.get("Mcp-Session-Id");
    const callHeaders = { ...headers, ...(sessionId ? { "mcp-session-id": sessionId } : {}) };
    const callRes = await fetch(`${hubUrl}/mcp`, {
      method: "POST",
      headers: callHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: toolName, arguments: args ?? {} },
      }),
      signal: AbortSignal.timeout(COMMHUB_CALL_TIMEOUT_MS),
    });
    const raw = await callRes.text();
    // commhub's response may be SSE-framed (text/event-stream) or plain JSON.
    // Extract the JSON-RPC envelope either way.
    let envelope: any = null;
    try {
      envelope = JSON.parse(raw);
    } catch {
      // SSE frames: lines starting with `data: <json>`
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/^data:\s*(\{.*\})\s*$/);
        if (m) { try { envelope = JSON.parse(m[1]); break; } catch {} }
      }
    }
    if (!envelope) {
      return finish({ isError: true, content: [{ type: "text", text: `commhub MCP tools/call: empty response (HTTP ${callRes.status})` }] });
    }
    if (envelope.error) {
      return finish({ isError: true, content: [{ type: "text", text: `commhub MCP error: ${JSON.stringify(envelope.error).slice(0, 400)}` }] });
    }
    const result = envelope.result;
    if (result && Array.isArray(result.content)) {
      // Pass commhub's content blocks through verbatim (preserves the
      // existing JSON-stringified payloads from commhub tools).
      return finish({ content: result.content as CallToolContent[], isError: result.isError === true });
    }
    return finish({ content: [{ type: "text", text: JSON.stringify(result ?? envelope) }] });
  } catch (e: any) {
    // AbortError surfaces with name "TimeoutError" from AbortSignal.timeout
    // (or "AbortError" in some runtimes); name the timeout case so the LLM
    // can reason about retrying versus surfacing to the operator.
    const isTimeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    const label = isTimeout ? "commhub MCP timeout" : "commhub MCP transport error";
    return finish({ isError: true, content: [{ type: "text", text: `${label}: ${e?.message || String(e)}` }] });
  }
}

const OUTBOUND_FROM_TOOLS = new Set(["send_task", "send_message", "send_reply"]);

export async function enrichSendReplyArgsWithAttachments(
  args: unknown,
  opts: Omit<PrepareBuiltinReplyAttachmentsOptions, "existingAttachmentIds">,
): Promise<unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const obj = args as Record<string, unknown>;
  if (typeof obj.text !== "string" || !obj.text) return args;

  const existingRaw = Array.isArray(obj.attachments)
    ? obj.attachments
    : (obj.meta && typeof obj.meta === "object" && !Array.isArray(obj.meta) && Array.isArray((obj.meta as any).attachments))
      ? (obj.meta as any).attachments
      : [];
  const keptExisting = existingRaw.slice(0, HUB_MAX_ATTACHMENTS);
  const remainingSlots = Math.max(0, HUB_MAX_ATTACHMENTS - keptExisting.length);
  const existingIds = new Set<string>();
  for (const item of keptExisting) {
    if (item && typeof item === "object" && typeof (item as any).file_id === "string") {
      existingIds.add((item as any).file_id);
    }
  }

  try {
    const prepared = await prepareBuiltinReplyAttachments(obj.text, {
      ...opts,
      includeHome: false,
      existingAttachmentIds: existingIds,
      maxTotalAttachments: remainingSlots,
      metaBudgetMs: opts.metaBudgetMs ?? opts.budgetMs ?? REPLY_ATTACHMENTS_META_BUDGET_MS,
      uploadTimeoutMs: opts.uploadTimeoutMs ?? REPLY_ATTACHMENTS_UPLOAD_TIMEOUT_MS,
      probeMaxBytes: opts.probeMaxBytes ?? (
        opts.maxBytes === undefined && opts.hubUrl && opts.authToken
          ? () => probeHubStorageUploadLimit({ hubUrl: opts.hubUrl, authToken: opts.authToken, fetch: opts.fetch })
          : undefined
      ),
    });
    if (prepared.attachments.length === 0 && prepared.text === obj.text) return args;
    const mergedAttachments = [...keptExisting, ...prepared.attachments].slice(0, HUB_MAX_ATTACHMENTS);
    return {
      ...obj,
      text: prepared.text,
      ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
    };
  } catch {
    return args;
  }
}

export async function forwardSendReplyWithAttachmentFallback<T>(
  args: unknown,
  opts: Omit<PrepareBuiltinReplyAttachmentsOptions, "existingAttachmentIds">,
  forward: (payload: unknown) => Promise<T>,
): Promise<T> {
  const enriched = await enrichSendReplyArgsWithAttachments(args, opts);
  const first = await forward(enriched);
  if (enriched !== args && isAttachmentRejectionMcpResult(first)) {
    return forward(args);
  }
  return first;
}

export function injectAgentFromSession(toolName: string, args: unknown, agentAlias?: string): unknown {
  const alias = agentAlias?.trim();
  if (!alias || !OUTBOUND_FROM_TOOLS.has(toolName)) return args ?? {};
  const base = args && typeof args === "object" && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};
  return { ...base, from_session: alias };
}

export interface CreateCommhubSdkMcpServerOptions {
  nodeDir?: string;
  configFilePath?: string;
  cwd?: string;
}

// Create the in-process SDK MCP server. The tool list is the agent-facing
// subset of commhub's 17 tools — i.e. everything an LLM legitimately needs
// to coordinate other agents. Excluded:
//   - report_status / report_completion / get_inbox / ack_inbox
//     → agent-node parent already handles those over its own MCP channel
//   - retry_task / cancel_task / reassign_task / broadcast
//     → admin / hub-side; not exposing them to the LLM by default
export async function createCommhubSdkMcpServer(
  hubUrl: string, token: string | undefined,
  // #146 PR-4 — accept three forms:
  //   - undefined         (test / legacy callers without identity)
  //   - static string     (legacy callers; alias never changes)
  //   - sync getter       () => string (cache-only read, legacy)
  //   - async getter      () => Promise<string> (the live-alias path)
  // For an unbounded-staleness-safe path the caller should pass the
  // async getter (e.g. cli.ts wires `() => aliasResolver.refresh()` so
  // every tool invocation revalidates the cache against the server
  // within the 30 s window). 通信牛 PR #228 二审 catch — without this
  // a long LLM turn that doesn't fire any sender-side commhub call
  // could read a permanently stale closure-captured alias.
  agentAliasOrGetter?: string | (() => string) | (() => Promise<string>),
  serverOpts?: CreateCommhubSdkMcpServerOptions,
): Promise<McpSdkServerConfigWithInstance> {
  const { createSdkMcpServer, tool } = await import("@anthropic-ai/claude-agent-sdk");
  const resolveAlias = async (): Promise<string | undefined> => {
    if (agentAliasOrGetter === undefined) return undefined;
    if (typeof agentAliasOrGetter !== "function") return agentAliasOrGetter;
    const value = agentAliasOrGetter();
    return value && typeof (value as any).then === "function"
      ? await (value as Promise<string>)
      : (value as string);
  };
  const fwd = (name: string) =>
    (async (args: unknown) => forwardToCommhub(hubUrl, token, name, injectAgentFromSession(name, args, await resolveAlias())));

  return createSdkMcpServer({
    name: "commhub",
    version: "0.1.0",
    tools: [
      tool(
        "send_task",
        "Dispatch a task to another agent (by alias). Returns task_id. Pass parent_task_id so the hub can chain replies back to the originator.",
        {
          alias: z.string().describe("Target agent alias"),
          task: z.string().describe("Task content"),
          priority: z.enum(["high", "normal", "low"]).optional(),
          parent_task_id: z.string().optional().describe("Parent task this dispatch is on behalf of"),
          ttl_seconds: z.number().optional(),
          context: z.string().optional(),
          meta: z.any().optional().describe("Optional structured metadata, e.g. image attachments."),
        },
        fwd("send_task"),
      ),
      tool(
        "send_message",
        "Send a chat message to another agent (no task lifecycle). Use for status updates / casual coordination.",
        {
          alias: z.string().describe("Target agent alias"),
          message: z.string().describe("Message content"),
        },
        fwd("send_message"),
      ),
      // #693 — re-introduced with CORRECT hub schema (alias + in_reply_to +
      // attachments). Prior schema used task_id and was dead-on-arrival.
      // Prefer auto-reply for text-only; use this when attaching file_id(s)
      // from upload_file so Dashboard shows real attachments.
      tool(
        "send_reply",
        "Reply to a Dashboard/UI task with optional attachments. attachments items MUST use type:\"file\" and a hub file_id from upload_file — raw local paths are rejected. For agent-to-agent replies prefer send_task.",
        {
          alias: z.string().describe("Target session alias (usually the task originator)"),
          text: z.string().describe("Reply text"),
          in_reply_to: z.string().optional().describe("Original task_id"),
          status: z.enum(["replied", "failed", "cancelled"]).optional(),
          attachments: z.any().optional().describe("[{type:\"file\", file_id, name?, mime?, size?}] from upload_file"),
          meta: z.any().optional(),
        },
        async (args: unknown) => {
          const alias = await resolveAlias();
          return forwardSendReplyWithAttachmentFallback(
            args,
            {
              hubUrl,
              authToken: token || "",
              cwd: serverOpts?.cwd ?? process.cwd(),
              alias,
              nodeDir: serverOpts?.nodeDir || process.env.ANET_NODE_DIR || undefined,
              configFilePath: serverOpts?.configFilePath || process.env.ANET_CONFIG_PATH || undefined,
              includeHome: false,
              metaBudgetMs: REPLY_ATTACHMENTS_META_BUDGET_MS,
              uploadTimeoutMs: REPLY_ATTACHMENTS_UPLOAD_TIMEOUT_MS,
            },
            (payload) => forwardToCommhub(hubUrl, token, "send_reply", injectAgentFromSession("send_reply", payload, alias)),
          );
        },
      ),
      tool(
        "upload_file",
        "Upload a controlled local file (generated image/attachment under this node\'s allowlisted dirs) to CommHub Hub. Returns {file_id,name,mime,size}. Then pass file_id into send_reply/send_task attachments — NEVER pass raw local paths. Rejects path traversal, symlinks, and files outside controlled roots. Max 12 MiB. Cross-host safe.",
        {
          path: z.string().describe("Local path under controlled roots (e.g. generated image path)"),
          name: z.string().optional().describe("Optional display filename"),
          mime: z.string().optional().describe("Optional MIME type"),
        },
        async (args: unknown) => {
          const a = (args && typeof args === "object" && !Array.isArray(args))
            ? args as Record<string, unknown>
            : {};
          const alias = await resolveAlias();
          const result = await uploadControlledLocalFile(String(a.path ?? ""), {
            hubUrl,
            authToken: token || "",
            alias,
            nodeDir: process.env.ANET_NODE_DIR || undefined,
            allowedRoots: defaultControlledUploadRoots({
              alias,
              nodeDir: process.env.ANET_NODE_DIR || undefined,
            }),
          }, {
            name: typeof a.name === "string" ? a.name : undefined,
            mime: typeof a.mime === "string" ? a.mime : undefined,
          });
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            isError: !result.ok,
          };
        },
      ),
      tool(
        "get_all_status",
        "Get status of all sessions in the current network (or globally for admin tokens). Use this to see who is online before send_task.",
        {},
        fwd("get_all_status"),
      ),
      tool(
        "get_session_status",
        "Get detailed status of a specific session by alias (inbox_pending, recent completions).",
        { alias: z.string() },
        fwd("get_session_status"),
      ),
      tool(
        "get_task",
        "Get task details by task_id — status, result, timestamps. Poll this to wait for a sub-task to finish.",
        { task_id: z.string() },
        fwd("get_task"),
      ),
      tool(
        "list_tasks",
        "List tasks with filters (e.g. your own pending/running).",
        {
          to_name: z.string().optional(),
          from_name: z.string().optional(),
          status: z.string().optional(),
          limit: z.number().optional(),
        },
        fwd("list_tasks"),
      ),
    ],
  });
}
