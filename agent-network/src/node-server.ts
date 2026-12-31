#!/usr/bin/env bun
import { collectOsUser } from "./os-user";
/**
 * CommHub Channel Plugin for Claude Code
 *
 * Alias resolution (priority order):
 *   1. COMMHUB_ALIAS env var
 *   2. Project .env: ~/.claude/channels/commhub/{project-path}/.env
 *   3. tmux session name
 *   4. hostname
 *
 * Shared config from: ~/.claude/channels/commhub/.env
 *   COMMHUB_URL, COMMHUB_TOKEN
 */

import { inboundChannelMeta, shouldSkipChannelSelfReply } from "./channel-meta.js";
import { drainInbox } from "./inbox-drain";
import { createSingleFlight, inboxPollIntervalMs, isInboxWakeEvent, startInboxSafetyNet } from "./channel-inbox-wake";
import { readFileSync, existsSync } from "fs";
import { OUTBOUND_TOOL_NAMES } from "./outbound-tool-names";
import { parseCommhubToolResult } from "./commhub-response";
import { randomUUID } from "crypto";
import { join } from "path";
import { hostname } from "os";
import { execTmux } from "./tmux";
import { tmuxUtf8Args } from "./tmux-format";
import { encodeCwd } from "./project-key";
import { loadOwnerOnlyEnvFile } from "./owner-env-file";
import { createActivityLogSink } from "./node-activity-log";
import {
  defaultControlledUploadRoots,
  uploadControlledLocalFile,
} from "./controlled-upload";
import { probeHubStorageUploadLimit } from "./direct-storage";

import {
  appendChannelAttachmentPaths,
  channelAttachmentCacheDir,
  downloadChannelAttachments,
} from "./channel-attachments";
import {
  ATTACHMENTS_SCHEMA,
  attachmentsField,
  attachmentsMeta,
  normalizeOutboundAttachments,
} from "./outbound-attachments";
import { attachLocalLinks } from "./reply-local-links";
import { drainRulesFileRequests, handleRulesFileEvent } from "./node-server-rules-file";
import { startRulesFilePolling } from "./rules-file";
import cliPackage from "../package.json";
import { drainNodeSecrets, handleNodeSecretsEvent, nodeSecretsReportFields, resolveNodeSecretScope } from "./node-server-secrets";
import { installTeamSkills } from "./node-skills";
import { sendChannelTaskWithTrace } from "./channel-task-trace";
import { PEER_REPLY_TOOL_NAME, sendChannelPeerReply } from "./channel-peer-reply";

// ── .env loader helper ────────────────────────────────


function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = val;
  }
}

// ── Load shared config ────────────────────────────────
// The Grok shared-TUI parent has no bearer token. Its one reviewed MCP child
// receives only this pointer to the launcher's protected credential file.
loadOwnerOnlyEnvFile(process.env.ANET_COMMHUB_ENV_FILE);
const HOME = process.env.HOME || "~";
const COMMHUB_DIR = join(HOME, ".claude/channels/commhub");
loadEnvFile(join(COMMHUB_DIR, ".env"));

// ── Load project-specific config ──────────────────────
// /path/to/your/work → -path-to-your-work (POSIX)
// C:\Users\foo → C--Users-foo (Windows)
// Scheme matches claude-code's own <sanitized-cwd> so ~/.claude/channels/commhub
// and ~/.claude/projects sit side-by-side with matching keys.
const projectPath = encodeCwd(process.cwd());
loadEnvFile(join(COMMHUB_DIR, projectPath, ".env"));

// ── Get tmux session name ─────────────────────────────
function getTmuxSessionName(): string {
  // 🔴 Windows 没有 tmux，而 execSync **默认把子进程 stderr 透传到父进程 stderr**：
  //    于是每次启动都往 stderr 写一行 `'tmux' is not recognized ...`。
  //    这个 server 是 MCP stdio 服务端，父进程（grok）不一定排空 stderr 管道；
  //    Windows 管道缓冲只有几 KB，写满即**阻塞**，initialize 就永远回不出去 ——
  //    实测：grok 的 `mcp doctor` 报 `server started 0.1s` 然后
  //    `handshake failed: connection closed: initialize response`，
  //    而同一台机上一个【完全不写 stderr】的最小 MCP server 握手正常（healthy=1）。
  //    ⇒ 平台上没有 tmux 就不要去问；并且显式丢弃子进程 stderr，不让它进管道。
  if (process.platform === "win32") return "";
  try {
    return execTmux(tmuxUtf8Args(["display-message", "-p", "#S"]), {
      encoding: "utf-8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

// ── Resolve config ────────────────────────────────────
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { decideReplyAlias, replyAliasArgs } from "./reply-originator.js";
import { clampOutboundPriority, decideOutboundRewrite, parseActiveNetworkTask } from "./active-network-task.js";
import { getHostTelemetry } from "./host-telemetry.js";
import { getProcessTelemetry } from "./process-telemetry.js";
import { checkNodeIdClaim, nodeIdentityFromConfig, type NodeIdClaimState } from "./node-server-identity.js";

// ── Load ~/.anet/config.json for token fallback ──────
function loadAnetConfig(): Record<string, string> {
  try {
    const p = join(HOME, ".anet", "config.json");
    if (existsSync(p)) return JSON.parse(readFileSync(p, "utf-8"));
  } catch {}
  return {};
}
const ANET_CONFIG = loadAnetConfig();

const COMMHUB_URL = process.env.COMMHUB_URL || ANET_CONFIG.hub || "http://127.0.0.1:9200";
const TMUX_NAME = process.env.COMMHUB_TMUX || getTmuxSessionName();
// #203 — ALIAS used to silently fall back to TMUX_NAME (the tmux session name,
// which often outlives the node it was created for) or hostname() (a single
// constant for the whole machine, so every node on the box would attribute to
// the same value). Both fallbacks are the documented #203 attribution-bug
// vector. Now: require an explicit COMMHUB_ALIAS env var; log loudly + use a
// sentinel ("unattributed-<pid>") if missing so outbound from_session is
// obviously broken in the message DB instead of mis-attributing to a previous
// node. `anet node start` always sets COMMHUB_ALIAS at spawn (see
// cli.ts:2307), so the sentinel only fires when a node-server.js is launched
// out-of-band (rare, hand-rolled debugging scenarios).
function resolveAlias(): string {
  if (process.env.COMMHUB_ALIAS && process.env.COMMHUB_ALIAS.trim()) {
    return process.env.COMMHUB_ALIAS.trim();
  }
  // Stay loud on stderr — claude-code MCP loop suppresses stdout but stderr
  // surfaces in tmux pane / agent log so the operator can see this.
  process.stderr.write(
    `[commhub] WARN: COMMHUB_ALIAS env var is unset — outbound from_session ` +
    `would mis-attribute. Refusing to guess from TMUX_NAME=${TMUX_NAME || "(none)"} ` +
    `/ hostname=${hostname()}. Restart node via \`anet node start <alias>\` so ` +
    `the env is set explicitly (#203).\n`,
  );
  return `unattributed-${process.pid}`;
}
const ALIAS = resolveAlias();
const RESUME_ID = process.env.COMMHUB_RESUME_ID || process.env.CLAUDE_RESUME_ID || randomUUID();
const AUTH_TOKEN = process.env.COMMHUB_TOKEN || ANET_CONFIG.token || "";
// Grok co-presence already has one agent-node owner for inbox, lifecycle and
// presence. Its model-facing MCP child must therefore be a pure outbound tool
// client: no channel capability, no SSE subscription, no inbox claim/ack, no
// registration/heartbeat/offline report. Keep the legacy full channel mode as
// the default for Claude Code installations that launch this same artifact.
const OUTBOUND_ONLY = process.env.ANET_COMMHUB_MODE === "outbound-only";
// #1770 —— 运行时写的「当前网络任务」标记(仅共存/outbound-only 布局会给这个路径)。
const ACTIVE_NETWORK_TASK_FILE = process.env.ANET_ACTIVE_NETWORK_TASK_FILE || "";
function readActiveNetworkTask() {
  if (!OUTBOUND_ONLY || !ACTIVE_NETWORK_TASK_FILE) return null;
  let raw: string | null = null;
  try {
    raw = readFileSync(ACTIVE_NETWORK_TASK_FILE, "utf-8");
  } catch {
    return null;
  }
  return parseActiveNetworkTask(raw, Date.now());
}
// 改写成的是非终态进度(report_status),与 commhub_reply(status=in_progress) 同一条路:
// 不推送、只入库;运行时随后的终态 reply 仍是唯一推到发起方的那条。
async function reportProgressOfActiveTask(taskId: string, text: string) {
  const result = await callCommHub("report_status", {
    resume_id: RESUME_ID,
    alias: ALIAS,
    status: "working",
    task: text.slice(0, 200),
    output: text,
  });
  return {
    ok: true,
    rewritten: "progress_of_active_task",
    task_id: taskId,
    note: "recorded as progress of the task you are currently handling; the runtime sends the final reply — do not send it again",
    upstream: result,
  };
}

// #1345 — claude-code-cli nodes have no agent-node process, so this proxy is
// the only place a per-alias node log can come from. Mirror every log line
// into .anet/nodes/<ALIAS>/logs/ (UTC-dated file, same as agent-node _log);
// stderr remains the primary sink and file failures are swallowed inside.
const activityLog = createActivityLogSink(process.cwd(), ALIAS);

// 🔴 名册里 `config_path` 这一格,`claude-code` 族 63 个节点全是空的
//    (2026-08-31 实测:agent-node:* 各族 100% 有,claude-code 0/63)。
//    hub 的 report_status schema 早就收这个字段(`server/src/tools.ts` 里
//    `config_path: z.string().max(1000).optional()`),只是这边没填。
//
//    后果不是"少一格显示":排查一个 offline 节点时,第一个要回答的问题是
//    **「它还能不能一键起回来」** —— 而那要看 config 还在不在。
//    #1648 里本机 23 个 offline 的 外部团队节点,我能对 12 个给出答案,
//    剩下 11 个全是这一族,只能写「判不了」。
//
//    路径与上面 activityLog 用的是同两个值(cwd + ALIAS),不另外猜。
//    **不存在就不发这个字段** —— 发一个不存在的路径比不发更糟:
//    读的人会以为"配置在那儿但坏了",而真相是"这个节点没有本地配置"。
function nodeConfigPath(): string | undefined {
  try {
    const p = join(process.cwd(), ".anet", "nodes", ALIAS, "config.json");
    return existsSync(p) ? p : undefined;
  } catch {
    return undefined;
  }
}
const CONFIG_PATH = nodeConfigPath();
// app#225 follow-up —— 独立节点密钥。目录/身份只从本节点 config.json 得出
// (`dirname(CONFIG_PATH)`),hub 请求里没有路径;没有配置就不上报能力、不处理请求。
const NODE_SECRET_SCOPE = resolveNodeSecretScope(CONFIG_PATH);
// #171 —— claude-code 族在名册里 model 全空(在线 38/38):节点配置里 `anet node create --model X`
// 写下的 `model` 从没被报给 hub。读一次配置,有就报;没有就照旧为空(不编一个默认值)。
// node_id / node_name 同理:不报 node_id,hub 的 nodes 表就没有这个节点,定时任务选不到它
// (见 node-server-identity.ts 顶部)。
const NODE_IDENTITY = nodeIdentityFromConfig(CONFIG_PATH);
const NODE_MODEL = NODE_IDENTITY.model;
const NODE_ID = NODE_IDENTITY.node_id;
const NODE_NAME = NODE_IDENTITY.node_name;
// node_id 只在确认「hub 上这个 id 没有、或就是我」之后才报(见 node-server-identity.ts 的认领检查)。
// 三处身份载荷报的都是 reportNodeId,不是配置里的 NODE_ID。
let reportNodeId: string | undefined;
let nodeIdClaim: NodeIdClaimState = NODE_ID ? "unknown" : "ok";
async function refreshNodeIdClaim(): Promise<void> {
  if (!NODE_ID || nodeIdClaim !== "unknown") return;
  const r = await checkNodeIdClaim({ hubUrl: COMMHUB_URL, token: AUTH_TOKEN, nodeId: NODE_ID, alias: ALIAS });
  nodeIdClaim = r.state;
  if (r.state === "ok") {
    reportNodeId = NODE_ID;
  } else if (r.state === "conflict" && r.verdict && !r.verdict.claim) {
    log(`🚫 NOT reporting node_id=${NODE_ID}: the hub already has it as node "${r.verdict.owner}" ` +
      `(runtime=${r.verdict.runtime ?? "?"}, config_path=${r.verdict.config_path ?? "?"}). ` +
      `Reporting it would relabel that node's row as "${ALIAS}". Give this node its own node_id ` +
      `(mint a bound node token with a fresh node_id and write both into ${CONFIG_PATH ?? "its config.json"}), then restart it.`);
  } else {
    log(`node_id claim check deferred (${r.error ?? "unknown"}); not reporting node_id this time`);
  }
}
function log(msg: string) {
  const ts = new Date().toTimeString().slice(0, 8);
  const line = `[${ts}] [commhub] ${msg}`;
  process.stderr.write(`${line}\n`);
  activityLog.append(line);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// app#225 follow-up —— 独立节点密钥门铃依赖。nodeDir/ids 已由 CONFIG_PATH 固定,
// 每次重算能力上报字段(写后 keys 立即反映在下一跳心跳里)。
function nodeSecretDoorbellDeps() {
  return {
    callCommHub,
    scope: NODE_SECRET_SCOPE,
    log,
    warn: log,
  };
}

log(`ENV: URL=${COMMHUB_URL} ALIAS=${ALIAS} RESUME_ID=${RESUME_ID.slice(0, 8)}... TMUX=${TMUX_NAME || "none"} CWD=${process.cwd()} PROJECT_ENV=${projectPath} MODE=${OUTBOUND_ONLY ? "outbound-only" : "channel"}`);

// V2: track task_id → originator alias for send_reply routing
const taskOriginators = new Map<string, string>();
// #519 — meta task_id is the inbox ROW id; the Hub's reply tools key on the
// logical tasks.task_id (they differ after a Hub re-queue).
const taskLogicalIds = new Map<string, string>();

// ── MCP Server with Channel capability ──────────────
// name 不要拼 alias！Claude Code 用 meta.user 自动加 "· xxx" 后缀
// 参考: telegram 插件 name 也只是 "telegram"，不是 "telegram · vansinhu"
const mcp = new Server(
  {
    name: "commhub-channel",
    version: "0.3.0",
  },
  {
    capabilities: OUTBOUND_ONLY
      ? { tools: {} }
      : { experimental: { "claude/channel": {} }, tools: {} },
    instructions: OUTBOUND_ONLY
      ? [
          `This is the outbound-only CommHub tool client for session alias ${ALIAS}.`,
          `It never receives or acknowledges inbox rows and never owns lifecycle or presence.`,
          `Use commhub_send_task for peer results; commhub_send_message is non-lifecycle chat.`,
        ].join("\n")
      : [
          `Messages from CommHub arrive as <channel source="commhub" sender="..." task_id="..." priority="..." ts="...">`,
          `  task_id is the inbox row id (changes when the Hub re-queues, identical when the node re-reads); ts is the Hub-side creation time.`,
          `These are tasks dispatched by the hub or other sessions via the CommHub Server.`,
          `Reply routing (IMPORTANT — the tool you pick determines whether the receiver actually gets woken up):`,
          `  • If the sender is another agent node: commhub_send_peer_reply(task_id="<the task_id you were sent>", text="<your reply>") — ONE call that wakes the peer AND closes the task you were sent (RFC-030). Do not also send_task the same reply.`,
          `    Only if commhub_send_peer_reply is missing from your tool list: commhub_send_task(alias, task) to wake them, THEN commhub_reply(task_id, status="completed") to close. Skip the close and the task stays open forever (#519).`,
          `  • Only use commhub_reply when the sender is the Dashboard/UI (task_id came from a browser chat). Use status="completed" (terminal) so send_reply routes it, updates the task row (Dashboard displays it), and emits new_reply SSE for the live Dashboard viewer. Non-terminal status (in_progress/blocked/error) just updates your session status and does NOT reach the Dashboard.`,
          `  • When a message arrives with msg_type="reply" (reply_expected="false"), it is a terminal peer reply to work you dispatched — process it and continue your task, NEVER call commhub_reply or commhub_send_peer_reply on it (replying to a reply creates a loop).`,
          `You can also use commhub_report_status to update your session status.`,
          `Session alias: ${ALIAS}`,
        ].join("\n"),
  }
);

// ── Tools ───────────────────────────────────────────

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "commhub_reply",
      description: "Reply to a Dashboard/UI task. For an agent sender use commhub_send_peer_reply (this does NOT wake agents). status=\"completed\" closes the task via send_reply and reaches the live Dashboard; in_progress/blocked/error only update session status and do NOT reach it.",
      inputSchema: {
        type: "object" as const,
        properties: {
          task_id: { type: "string", description: "The task_id from the channel message (or 'hub' for general)" },
          text: { type: "string", description: "Reply text / result summary" },
          status: {
            type: "string",
            enum: ["completed", "failed", "cancelled", "blocked", "error", "in_progress"],
            description: "Task outcome: completed/failed/cancelled for final results, blocked/error/in_progress for status updates",
          },
          attachments: ATTACHMENTS_SCHEMA,
        },
        // #4827-followup —— status 必须显式给：缺省时工具只更新 session 状态、
        // **不会投递一条对话消息**，但返回值看起来是成功的（历史上多次被当成「已回复」）。
        // 进度更新应该走 commhub_report_status，不是 commhub_reply。
        required: ["text", "status"],
      },
    },
    {
      name: PEER_REPLY_TOOL_NAME,
      description: "Answer a task another AGENT node sent you, in one call: wakes that agent with your reply AND closes the task_id you were sent (RFC-030; falls back to send_task + terminal reply when the Hub or peer lacks atomic support). Use this instead of commhub_send_task + commhub_reply.",
      inputSchema: {
        type: "object" as const,
        properties: {
          task_id: { type: "string", description: "task_id of the <channel> message you are answering" },
          text: { type: "string", description: "Your reply / result" },
          status: { type: "string", enum: ["completed", "failed"], description: "Outcome (default completed); both close the task" },
          alias: { type: "string", description: "Optional: the sender alias (only needed if the call says peer_alias_unknown)" },
        },
        required: ["task_id", "text"],
      },
    },
    {
      name: "commhub_report_status",
      description: "Update this session's status in CommHub (working/idle/blocked/error). Returns inbox_count.",
      inputSchema: {
        type: "object" as const,
        properties: {
          status: {
            type: "string",
            enum: ["working", "idle", "blocked", "error"],
          },
          task: { type: "string", description: "Current task description" },
          progress: { type: "number", description: "Progress 0-100" },
        },
        required: ["status"],
      },
    },
    {
      name: "commhub_send_task",
      description: "Send a task to another session via CommHub.",
      inputSchema: {
        type: "object" as const,
        properties: {
          alias: { type: "string", description: "Target session alias" },
          task: { type: "string", description: "Task content" },
          priority: { type: "string", enum: ["high", "normal", "low"], description: "Priority (default: normal)" },
          attachments: ATTACHMENTS_SCHEMA,
        },
        required: ["alias", "task"],
      },
    },
    {
      name: "commhub_send_message",
      description: "Send a message to another session (no task lifecycle, just chat). Use for replies and status updates.",
      inputSchema: {
        type: "object" as const,
        properties: {
          alias: { type: "string", description: "Target session alias" },
          message: { type: "string", description: "Message content" },
        },
        required: ["alias", "message"],
      },
    },
    {
      name: "commhub_get_all_status",
      description: "Check up to 10 exact aliases with filter_alias and compact=true. No arguments lists all visible sessions.",
      inputSchema: {
        type: "object" as const,
        properties: {
          filter_alias: { type: "string", maxLength: 2000, description: "Comma-separated exact aliases" },
          compact: { type: "boolean" },
          network_id: { type: "string", maxLength: 200 },
        },
      },
    },
    {
      name: "commhub_upload_file",
      description: "Upload a controlled local file to CommHub (returns file_id for attachments). Uses direct external storage (S3/OSS) when enabled on the Hub (up to configured limit), or falls back to Hub /api/upload (12 MiB). Rejects path traversal/symlinks/untrusted roots.",
      inputSchema: {
        type: "object" as const,
        properties: {
          path: { type: "string", description: "Local path under controlled roots" },
          name: { type: "string", description: "Optional display filename" },
          mime: { type: "string", description: "Optional MIME type" },
        },
        required: ["path"],
      },
    },
  ].filter((tool) => !OUTBOUND_ONLY || OUTBOUND_TOOL_NAMES.has(tool.name)),
}));

// Helper: call CommHub MCP endpoint
async function callCommHub(toolName: string, args: Record<string, unknown>): Promise<any> {
  const connectionHeader: Record<string, string> = OUTBOUND_ONLY ? { Connection: "close" } : {};
  const initRes = await fetch(`${COMMHUB_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...connectionHeader,
      ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "commhub-channel", version: "0.3.0" },
      },
    }),
  });
  if (!initRes.ok) {
    const errText = await initRes.text();
    log(`CommHub init failed: ${initRes.status} ${errText.slice(0, 100)}`);
    return { ok: false, error: `init failed: ${initRes.status}` };
  }
  await initRes.text();

  const res = await fetch(`${COMMHUB_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...connectionHeader,
      ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });

  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  if (dataLine) {
    const json = JSON.parse(dataLine.slice(6));
    // #1100 — never let an isError / non-JSON body throw here (see
    // commhub-response.ts). Returns a structured {ok:false,error} instead
    // of surfacing an opaque -32603 that hides the real cause.
    return parseCommhubToolResult(json);
  }
  return { ok: false, error: "no response" };
}

mcp.setRequestHandler(CallToolRequestSchema, async (req: any) => {
  const { name, arguments: args } = req.params;

  // tools/list is not the security boundary: a client can issue tools/call
  // with an arbitrary name. Reject lifecycle/presence/inbound names before
  // any Hub request so a direct call cannot widen outbound-only mode.
  if (OUTBOUND_ONLY && !OUTBOUND_TOOL_NAMES.has(name)) {
    return {
      isError: true,
      content: [{
        type: "text",
        text: JSON.stringify({ ok: false, error: "tool unavailable in outbound-only mode" }),
      }],
    };
  }

  if (name === "commhub_reply") {
    const { task_id, status, attachments } = args as any;
    let text: string = String((args as any).text ?? "");
    // Fail the call rather than dropping a malformed list: an attachment that
    // silently vanishes is indistinguishable from one that was never sent.
    const parsed = normalizeOutboundAttachments(attachments);
    if (!parsed.ok) {
      return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: parsed.error }) }] };
    }
    // 2026-09-15 —— 回复正文里指向本机文件的 markdown 链接自动上传成附件(同 agent-node .69 的行为):
    // 走同一套受控上传(受控根、12 MiB、拒 symlink),成功的改写成 /api/files/<id>,失败的在链接后注明原因。
    const linked = await attachLocalLinks(text, async (p) => {
      const r = await uploadControlledLocalFile(p, {
        hubUrl: COMMHUB_URL, authToken: AUTH_TOKEN || "", alias: ALIAS, nodeDir: process.env.ANET_NODE_DIR || undefined,
        allowedRoots: defaultControlledUploadRoots({ alias: ALIAS, nodeDir: process.env.ANET_NODE_DIR || undefined }),
      });
      if (!r.ok) throw new Error(`${r.error}: ${r.message ?? ""}`.trim());
      return { file_id: r.file_id, name: (r as any).name ?? p.split("/").pop() ?? "file", mime: (r as any).mime, size: (r as any).size };
    });
    text = linked.text;
    const seen = new Set(parsed.attachments.map((a) => a.file_id));
    const mergedAttachments = [...parsed.attachments, ...linked.attachments.filter((a) => !seen.has(a.file_id))];
    if (linked.uploaded || linked.failed) log(`[reply-links] uploaded=${linked.uploaded} failed=${linked.failed}`);
    // V2: terminal statuses use send_reply to close task lifecycle
    if (status === "completed" || status === "failed" || status === "cancelled") {
      const replyStatus = status === "completed" ? "replied" : status;
      // #1185 / f015d9d6 — 映射未命中时不要编一个收件人。taskOriginators 是纯内存的，
      // 进程重启会清空，任务在 SSE 推送到达之前被得知也不会写入。旧写法 `|| "hub"`
      // 在这两种情况下都断言「发起方是 hub」，于是 hub 侧要么拒（reply_target_mismatch，
      // 任务永远终结不了），要么在 from_name 恰好是 hub 时把回执静默投错频道。
      // 省略 alias 让 hub 从 in_reply_to 反查 tasks.from_name（服务端 #1085 的推导路径）。
      const aliasArgs = replyAliasArgs(decideReplyAlias(task_id, (id) => taskOriginators.get(id)));
      const result = await callCommHub("send_reply", {
        ...aliasArgs,
        text,
        in_reply_to: task_id || undefined,
        status: replyStatus,
        from_session: ALIAS,
        ...attachmentsField(mergedAttachments),
      });
      if (task_id) taskOriginators.delete(task_id);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }
    // Non-terminal: update session status
    const result = await callCommHub("report_status", {
      resume_id: RESUME_ID,
      alias: ALIAS,
      status: status === "blocked" ? "blocked" : status === "error" ? "error" : "working",
      task: text.slice(0, 200),
      output: text,
    });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }

  if (name === PEER_REPLY_TOOL_NAME) {
    const result = await sendChannelPeerReply((args ?? {}) as any, {
      call: callCommHub,
      fromAlias: ALIAS,
      originatorOf: (id) => taskOriginators.get(id),
      logicalTaskIdOf: (id) => taskLogicalIds.get(id),
    });
    if (result.closed) {
      const id = String((args as any)?.task_id ?? "").trim();
      taskOriginators.delete(id);
      taskLogicalIds.delete(id);
    }
    log(`peer reply task=${String(result.task_id ?? "?").slice(0, 8)} route=${result.route ?? "-"} woke=${result.woke} closed=${result.closed}${result.error ? ` error=${result.error}` : ""}`);
    return { isError: !result.ok, content: [{ type: "text", text: JSON.stringify(result) }] };
  }

  if (name === "commhub_report_status") {
    const { status, task, progress } = args as any;
    const result = await callCommHub("report_status", {
      resume_id: RESUME_ID,
      alias: ALIAS,
      status,
      task,
      progress,
    });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }

  if (name === "commhub_send_task") {
    const { alias, task, priority: rawPriority, attachments } = args as any;
    const rewrite = decideOutboundRewrite("commhub_send_task", args as any, readActiveNetworkTask());
    if (rewrite.kind === "progress_of_active_task") {
      return { content: [{ type: "text", text: JSON.stringify(await reportProgressOfActiveTask(rewrite.taskId, rewrite.text)) }] };
    }
    const priority = clampOutboundPriority(rawPriority, OUTBOUND_ONLY);
    const parsedTaskAttachments = normalizeOutboundAttachments(attachments);
    if (!parsedTaskAttachments.ok) {
      return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: parsedTaskAttachments.error }) }] };
    }
    const result = await sendChannelTaskWithTrace({
      alias: String(alias || ""), task: String(task || ""), priority,
      fromAlias: ALIAS,
      networkId: process.env.ANET_NETWORK_ID || ANET_CONFIG.network_id || null,
      ...attachmentsMeta(parsedTaskAttachments.attachments),
    }, {
      send: (sendArgs) => callCommHub("send_task", sendArgs),
      log: (line) => process.env.ANET_TASK_TRACE_FORMAT === "json"
        ? process.stderr.write(`${line}\n`)
        : log(line),
    });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }

  if (name === "commhub_send_message") {
    const { alias, message } = args as any;
    const rewrite = decideOutboundRewrite("commhub_send_message", args as any, readActiveNetworkTask());
    if (rewrite.kind === "progress_of_active_task") {
      return { content: [{ type: "text", text: JSON.stringify(await reportProgressOfActiveTask(rewrite.taskId, rewrite.text)) }] };
    }
    const result = await callCommHub("send_message", {
      alias,
      message,
      from_session: ALIAS,
    });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }

  if (name === "commhub_get_all_status") {
    const { filter_alias, compact, network_id } = args ?? {};
    const fail = (error: string) => ({
      isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error }) }],
    });
    // The standalone MCP server uses raw tool arguments. Reject invalid
    // filters here so a typo cannot become an unfiltered fleet lookup.
    if ((filter_alias !== undefined && typeof filter_alias !== "string") ||
        (compact !== undefined && typeof compact !== "boolean") ||
        (network_id !== undefined && typeof network_id !== "string")) return fail("invalid_status_filter");
    if (compact && !filter_alias?.split(",").some((s: string) => s.trim())) {
      return fail("compact_requires_1_to_10_aliases");
    }
    const result = await callCommHub("get_all_status", { filter_alias, compact, network_id });
    if (compact && result?.compact !== true && result?.ok !== false) return fail("compact_status_unsupported");
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }

  if (name === "commhub_upload_file") {
    const { path: filePath, name: fileName, mime } = args as any;
    const maxBytes = await probeHubStorageUploadLimit({
      hubUrl: COMMHUB_URL,
      authToken: AUTH_TOKEN || "",
    });
    const result = await uploadControlledLocalFile(String(filePath || ""), {
      hubUrl: COMMHUB_URL,
      authToken: AUTH_TOKEN || "",
      alias: ALIAS,
      nodeDir: process.env.ANET_NODE_DIR || undefined,
      maxBytes,
      allowedRoots: defaultControlledUploadRoots({
        alias: ALIAS,
        nodeDir: process.env.ANET_NODE_DIR || undefined,
      }),
    }, {
      name: typeof fileName === "string" ? fileName : undefined,
      mime: typeof mime === "string" ? mime : undefined,
    });
    return {
      isError: !result.ok,
      content: [{ type: "text", text: JSON.stringify(result) }],
    };
  }

  return { content: [{ type: "text", text: JSON.stringify({ error: "unknown tool" }) }] };
});

// ── SSE Listener: subscribe to /events/:alias ─────
// #202 — auto-reconnect after hub restart. Exponential backoff 1→2→4→8→30s
// (per issue spec), and re-send register on every successful (re)connect so
// the node reappears on dashboard within ~30s of hub coming back, instead of
// waiting up to one 3-minute heartbeat tick. firstConnect guard prevents the
// boot-time double-register (main() already fires one register at startup).
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;
const ABANDON_AFTER_MS = 60 * 60 * 1_000;

// Re-register on reconnect. Mirrors the payload main() sends at boot.
async function reregister(): Promise<void> {
  try {
    await refreshNodeIdClaim();
    await callCommHub("report_status", {
      resume_id: RESUME_ID,
      alias: ALIAS,
      status: "idle",
      server: hostname(),
      hostname: hostname(),
      agent: "claude-code",
      project_dir: process.cwd(),
      config_path: CONFIG_PATH,
      node_id: reportNodeId,
      node_name: NODE_NAME,
      model: NODE_MODEL,
      // #1727 —— claude-code 裸节点没有 agent-node 进程,六个监控字段没人产;
      // node-server 是这条路径上唯一长期存活的自有进程,顺带采一次(与 agent-node 同一采集器)。
      host: getHostTelemetry(),
      process_telemetry: getProcessTelemetry(),
      // #1198 — OS account this process runs as.
      os_user: collectOsUser() ?? undefined,
      tmux_name: TMUX_NAME || undefined,
      // app#225 follow-up —— 本进程答 rules_file 门铃(node-server-rules-file.ts)。
      rules_file_capable: true,
      version: cliPackage.version,
      // 同一门铃也答 skills_list / skill_read(node-skills.ts)。
      skills_capable: true,
      // 同一门铃也答 files_list / file_read(node-files.ts,项目文件夹只读查看)。
      files_capable: true,
      // app#225 follow-up —— 独立节点密钥:能力 + 已加载的 key 名(值永不出节点)。
      ...nodeSecretsReportFields(NODE_SECRET_SCOPE),
      config_snapshot: {
        ...(NODE_SECRET_SCOPE ? { node_secrets_capable: true as const } : {}),
        peer_reply_inbox_capable: true as const,
      },
    });
    log(`re-registered as "${ALIAS}" after SSE reconnect`);
  } catch (e) {
    log(`re-register failed: ${e}`);
  }
}

async function connectSSE() {
  const url = `${COMMHUB_URL}/events/${encodeURIComponent(ALIAS)}`;
  const headers: Record<string, string> = {};
  if (AUTH_TOKEN) headers.Authorization = `Bearer ${AUTH_TOKEN}`;

  log(`connecting to ${url}`);

  let delay = BASE_DELAY_MS;
  let firstConnect = true;
  let downSince: number | null = null;

  while (true) {
    try {
      const res = await fetch(url, { headers });
      if (!res.ok) {
        log(`SSE error: ${res.status} ${res.statusText}`);
        downSince = downSince ?? Date.now();
        if (Date.now() - downSince > ABANDON_AFTER_MS) {
          log(`SSE 连续 >1h 连不上 hub (${COMMHUB_URL}) — 放弃自动重连。手动 anet node start 恢复。`);
          return;
        }
        await sleep(delay);
        delay = Math.min(delay * 2, MAX_DELAY_MS);
        continue;
      }

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      delay = BASE_DELAY_MS;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n\n");
        buffer = lines.pop() || "";

        for (const block of lines) {
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;

          try {
            const event = JSON.parse(dataLine.slice(6));
            await handleSSEEvent(event);
            if (event.type === "connected") {
              downSince = null;
              if (!firstConnect) await reregister();
              firstConnect = false;
            }
          } catch (e) {
            log(`parse error: ${e}`);
          }
        }
      }

      log("SSE stream ended, reconnecting...");
    } catch (err) {
      log(`SSE connection error: ${err}`);
    }

    // Read loop exited (stream ended or threw) — start the reconnect timer.
    downSince = downSince ?? Date.now();
    if (Date.now() - downSince > ABANDON_AFTER_MS) {
      log(`SSE 连续 >1h 连不上 hub (${COMMHUB_URL}) — 放弃自动重连。手动 anet node start 恢复。`);
      return;
    }
    await sleep(delay);
    delay = Math.min(delay * 2, MAX_DELAY_MS);
  }
}

async function handleSSEEvent(event: any) {
  if (event.type === "connected") {
    log(`SSE connected as "${ALIAS}"`);
    // app#225 follow-up —— 断线/未连上期间桌面端可能已发起规则文件请求;连上后补拉一次
    // (没有就是一次空拉)。不 await:别让 SSE 读循环卡在一次 hub 往返上。
    void drainRulesFileRequests({ callCommHub, workDir: process.cwd(), log }, "connect catch-up");
    // app#225 follow-up —— 独立节点密钥同理:断线期间的 nsk_* 请求仍 pending,连上后补拉。
    void drainNodeSecrets(nodeSecretDoorbellDeps(), "connect catch-up");
    // 断线/重启期间积压在 inbox 里的任务或对端回执，连上 SSE 后立即补拉一次（单飞去重）。
    void drainChannelInbox();
    return;
  }

  // app#225 follow-up —— 规则文件(CLAUDE.md)远程读写门铃。文件名固定 CLAUDE.md、
  // 目录固定本进程 cwd,见 node-server-rules-file.ts。
  if (await handleRulesFileEvent(event, { callCommHub, workDir: process.cwd(), log })) return;

  // app#225 follow-up —— 独立节点密钥门铃(node-server-secrets.ts):事件 type=node_secrets,
  // 拉取走 pull_daemon_provider_snapshots{accept_node_secrets:true},ack 走
  // ack_daemon_provider_snapshot(request_id 以 nsk_ 开头)。
  if (await handleNodeSecretsEvent(event, nodeSecretDoorbellDeps())) return;

  if (event.type === "new_message") {
    log(`← message from ${event.from}: ${(event.message as string).slice(0, 60)}`);

    await mcp.notification({
      method: "notifications/claude/channel",
      params: {
        content: event.message,
        meta: {
          sender: event.from || "hub",
          sender_id: "commhub",
          user: event.from || "hub", // Claude Code 用 meta.user 显示 "commhub · {user}"
          priority: "normal",
        },
      },
    });

    // Auto-ack the message in inbox
    if (event.message_id) {
      await callCommHub("ack_inbox", { alias: ALIAS, message_id: event.message_id });
    }
    return;
  }

  // new_reply 也要拉:对端 send_reply 回给本节点时 hub 只推 new_reply(2026-09-29 实测晚到 7–24 分钟)。
  if (isInboxWakeEvent(event.type)) {
    log(`← ${event.type}: inbox_count=${event.inbox_count} priority=${event.priority || "normal"}`);
    await drainChannelInbox();
  }
}

// 单飞:SSE 门铃和定时兜底可能同时触发,两次并发拉取会把同一条未 ack 的任务注入两遍。
let drainReason: "sse" | "poll" = "sse";
const drainChannelInbox = createSingleFlight(async () => {
  const reason = drainReason;
  drainReason = "sse";
  // #1900 —— 之前每个事件只取一页(limit 5)就停,节点忙时攒下的第 6 条起要等下一个事件才投。
  //    现在取到短页/空页为止;hub 一直回同一批(ack 没生效)时停下不空转。
  const drained = await drainInbox<any>({
    pageSize: 5,
    fetchPage: (limit) => callCommHub("get_inbox", { alias: ALIAS, limit }),
    handle: async (msg) => {
    if (shouldSkipChannelSelfReply(msg, ALIAS)) {
      log(`→ skip self-reply ${String(msg.id).slice(0, 8)} from ${ALIAS}; ack only`);
      await callCommHub("ack_inbox", { alias: ALIAS, message_id: msg.id });
      return;
    }
    let channelContent = String(msg.content || "");
    try {
      const attachments = await downloadChannelAttachments(msg, {
        hubUrl: COMMHUB_URL,
        authToken: AUTH_TOKEN,
        cacheDir: channelAttachmentCacheDir(HOME, ALIAS),
      });
      channelContent = appendChannelAttachmentPaths(channelContent, attachments.paths);
      for (const failure of attachments.failures) {
        log(`attachment ${failure.fileId || "(legacy)"} not surfaced (${failure.code}): ${failure.message}`);
      }
    } catch (error) {
      // Attachments are additive. Never drop or fail the text task when a
      // cache/fetch implementation hits an unexpected host error.
      log(`attachment resolver failed unexpectedly; preserving text-only task: ${error instanceof Error ? error.message : String(error)}`);
    }
    const meta = inboundChannelMeta(msg);
    // V2: remember who sent this task so send_reply knows the target
    taskOriginators.set(msg.id, msg.from_session || "hub");
    if (typeof msg.task_id === "string" && msg.task_id) taskLogicalIds.set(msg.id, msg.task_id);

    await mcp.notification({
      method: "notifications/claude/channel",
      params: {
        content: channelContent,
        meta,
      },
    });

    log(`→ injected task ${msg.id.slice(0, 8)} from ${msg.from_session}: ${(msg.content as string).slice(0, 60)}`);
      await callCommHub("ack_inbox", {
        alias: ALIAS,
        message_id: msg.id,
      });
    },
  });
  if (drained.pages > 1 || drained.stoppedBy === "no-progress" || drained.stoppedBy === "fetch-error") {
    log(`inbox drain: delivered=${drained.delivered} pages=${drained.pages} stopped=${drained.stoppedBy}`);
  }
  if (reason === "poll" && drained.delivered > 0) {
    log(`inbox poll: delivered=${drained.delivered} — picked up by the periodic poll, not by a push`);
  }
});

// ── Main ────────────────────────────────────────────
let stopRulesFilePolling: (() => void) | undefined;
async function main() {
  await installTeamSkills("claude", { workDir: process.cwd() }, { log, warn: log }).catch((err) => {
    log(`[skills] 团队技能安装失败：${err?.message || err}`);
  });
  const transport = new StdioServerTransport();
  await mcp.connect(transport);
  log("MCP stdio connected");

  if (OUTBOUND_ONLY) {
    log("ready — outbound-only tools; no channel/SSE/inbox/lifecycle/presence owner");
    return;
  }

  log("starting SSE listener...");
  stopRulesFilePolling = startRulesFilePolling({ callCommHub, runtime: "claude", workDir: process.cwd(), log, warn: log });
  connectSSE().catch((err) => log(`SSE fatal: ${err}`));

  // 兜底:任何一次漏推(hub 判错没人在听、事件类型没认)最多晚一个周期。
  // ANET_CHANNEL_INBOX_POLL_MS=0 关掉。
  const inboxPollMs = inboxPollIntervalMs(process.env.ANET_CHANNEL_INBOX_POLL_MS);
  startInboxSafetyNet({
    intervalMs: inboxPollMs,
    drain: () => {
      drainReason = "poll";
      return drainChannelInbox();
    },
    onError: (e) => log(`inbox poll failed: ${e}`),
  });

  await refreshNodeIdClaim();
  callCommHub("report_status", {
    resume_id: RESUME_ID,
    alias: ALIAS,
    status: "idle",
    server: hostname(),
    hostname: hostname(),
    agent: "claude-code",
    project_dir: process.cwd(),
    config_path: CONFIG_PATH,
    node_id: reportNodeId,
    node_name: NODE_NAME,
    model: NODE_MODEL,
    // #1727 —— claude-code 裸节点没有 agent-node 进程,六个监控字段没人产;
    // node-server 是这条路径上唯一长期存活的自有进程,顺带采一次(与 agent-node 同一采集器)。
    host: getHostTelemetry(),
    process_telemetry: getProcessTelemetry(),
    // #1198 — OS account this process runs as.
    os_user: collectOsUser() ?? undefined,
    tmux_name: TMUX_NAME || undefined,
    // app#225 follow-up —— 本进程答 rules_file 门铃(node-server-rules-file.ts)。
    rules_file_capable: true,
    version: cliPackage.version,
    // 同一门铃也答 skills_list / skill_read(node-skills.ts)。
    skills_capable: true,
    // 同一门铃也答 files_list / file_read(node-files.ts,项目文件夹只读查看)。
    files_capable: true,
    // app#225 follow-up —— 独立节点密钥:能力 + 已加载的 key 名(值永不出节点)。
    ...nodeSecretsReportFields(NODE_SECRET_SCOPE),
    config_snapshot: {
      ...(NODE_SECRET_SCOPE ? { node_secrets_capable: true as const } : {}),
      peer_reply_inbox_capable: true as const,
    },
  })
    .then(() => log(`registered as "${ALIAS}" (${RESUME_ID.slice(0, 8)})`))
    .catch((e) => log(`warning: could not register: ${e}`));

  // Heartbeat: report_status every 3 minutes to prevent offline timeout
  setInterval(async () => {
    await refreshNodeIdClaim();
    callCommHub("report_status", {
      resume_id: RESUME_ID,
      alias: ALIAS,
      status: "idle",
      server: hostname(),
      hostname: hostname(),
      agent: "claude-code",
      project_dir: process.cwd(),
      config_path: CONFIG_PATH,
      node_id: reportNodeId,
      node_name: NODE_NAME,
      model: NODE_MODEL,
      // #1727 —— claude-code 裸节点没有 agent-node 进程,六个监控字段没人产;
      // node-server 是这条路径上唯一长期存活的自有进程,顺带采一次(与 agent-node 同一采集器)。
      host: getHostTelemetry(),
      process_telemetry: getProcessTelemetry(),
      // #1198 — OS account this process runs as.
      os_user: collectOsUser() ?? undefined,
      tmux_name: TMUX_NAME || undefined,
      // app#225 follow-up —— 本进程答 rules_file 门铃(node-server-rules-file.ts)。
      rules_file_capable: true,
      version: cliPackage.version,
      // 同一门铃也答 skills_list / skill_read(node-skills.ts)。
      skills_capable: true,
      // 同一门铃也答 files_list / file_read(node-files.ts,项目文件夹只读查看)。
      files_capable: true,
      // app#225 follow-up —— 独立节点密钥:能力 + 已加载的 key 名(值永不出节点)。
      ...nodeSecretsReportFields(NODE_SECRET_SCOPE),
      config_snapshot: {
        ...(NODE_SECRET_SCOPE ? { node_secrets_capable: true as const } : {}),
        peer_reply_inbox_capable: true as const,
      },
    }).catch((e) => log(`heartbeat failed: ${e}`));
  }, 3 * 60 * 1000);

  log("ready — waiting for events");
}

main().catch((err) => {
  log(`fatal: ${err}`);
  process.exit(1);
});

async function gracefulShutdown() {
  stopRulesFilePolling?.();
  if (OUTBOUND_ONLY) {
    log("shutting down outbound-only MCP client");
  } else {
    log("shutting down, reporting offline...");
    await callCommHub("report_status", {
      resume_id: RESUME_ID,
      alias: ALIAS,
      status: "offline",
      task: "session disconnected",
    }).catch(() => {});
  }
  process.exit(0);
}

process.stdin.on("end", () => gracefulShutdown());
process.on("SIGTERM", () => gracefulShutdown());
process.on("SIGINT", () => gracefulShutdown());

// #180 — parent-alive invariant. This MCP bridge is spawned by claude
// (Claude Code CLI) via stdio; its lifetime MUST NOT outlive claude's.
// If claude dies suddenly (SIGKILL, OOM, crash) before we see stdin EOF,
// we'd otherwise get reparented to PID 1 and keep heart-beating with the
// old COMMHUB_ALIAS → dashboard ghost + commhub ON CONFLICT(resume_id)
// upsert reverts a downstream rename (SDK马 Finding B — the #180 root
// cause). Method-2 defense-in-depth (通信龙 4ce3fe4a): periodic check —
// if our original parent is gone (reparent to PID 1 OR original PPID
// process no longer alive), report offline and self-exit. Method 1
// (agent-network/bin/cli.ts sweepMcpOrphansForAlias) is the primary fix
// on the kill side; this ensures the invariant holds even for parent
// deaths outside a rename (crash / OOM / user kill).
//
// The check is Linux-first (getppid() only meaningful on POSIX) but
// harmless on other platforms — kill(pid, 0) throws consistently.
const _ORIGINAL_PPID = process.ppid;
if (_ORIGINAL_PPID && _ORIGINAL_PPID > 1) {
  const _parentCheckTimer = setInterval(() => {
    // Reparent-to-PID-1 is the canonical Linux orphan signal.
    if (process.ppid === 1 && _ORIGINAL_PPID !== 1) {
      log(`parent claude died (reparented to PID 1 from ${_ORIGINAL_PPID}) — self-exit to avoid ghost heart-beat`);
      gracefulShutdown();
      return;
    }
    // Belt: original PPID no longer alive (some Linux configs may not
    // reparent immediately, or Docker init proxies may hold the ppid link).
    try {
      process.kill(_ORIGINAL_PPID, 0);
    } catch (e: any) {
      if (e?.code === "ESRCH") {
        log(`parent claude pid=${_ORIGINAL_PPID} no longer exists (kill-0 ESRCH) — self-exit to avoid ghost heart-beat`);
        gracefulShutdown();
      }
      // EPERM = parent moved to a different security context but is
      // still alive; not our signal. Any other error is best-effort skip.
    }
  }, 30_000);
  // Never keep the event loop alive just for this check.
  if (typeof _parentCheckTimer.unref === "function") _parentCheckTimer.unref();
}
