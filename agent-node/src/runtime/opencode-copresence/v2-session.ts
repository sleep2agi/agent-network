// Board #543 — OpenCode V2 (`@opencode/cli` 2.x) co-presence core. PREVIEW.
//
// Same topology as V1 (one private loopback `serve`, the human TUI attached
// to it from a 0700 launcher, network tasks as visible turns in the same
// session), different upstream protocol. Everything below was measured
// against @opencode/cli 2.0.22 in Docker with a stub model (see the PR and
// tests/test543-opencode-v2-copresence):
//
//   readiness       GET /api/info → {version,…}; unauthenticated → 401
//   session         POST /api/session {title, model:{providerID,id}} → {data:{id:"ses_…"}}
//   human TUI       `opencode --server URL --session SID` (no `attach`)
//   network turn    POST /api/session/:id/prompt {text, delivery:"queue"}
//                   → {data:{id:"msg_…"}} immediately (async). "queue" waits
//                   for the running turn (the human's) to finish; the default
//                   "steer" is reserved for explicit follow-ups from the sender.
//   history         GET /api/session/:id/message?order=desc&limit≤200, then
//                   ?cursor=<cursor.next> (cursor must not be combined with
//                   order). Entries: {type:"user",id,text} /
//                   {type:"assistant",content:[{type:"text",text}|…],finish,error?} /
//                   {type:"idle",outcome:"succeeded"|"failed"} / …
//                   A queued prompt appears in history only when delivered;
//                   until then it is in GET /api/session/:id/inbox.
//   turn boundary   Our segment = the entries after our user entry up to the
//                   next unrelated `user` entry or `idle` marker. A queued prompt is
//                   delivered at the end of the running execution WITHOUT an
//                   idle in between, so "next user" is a boundary too.
//   provider error  the assistant entry carries error:{type,message,status}
//                   with finish:"error"; the idle marker says outcome:"failed".
//   cancel          DELETE /api/session/:id/inbox/:msgId (204) for an
//                   undelivered prompt.
//   notify          V2 has no /tui/* routes (405) — informational messages
//                   are logged only in this preview.

import { setTimeout as sleep } from "node:timers/promises";
import { redactUpstreamText } from "./redact-upstream-text";
import { spawn } from "child_process";
import { randomBytes } from "crypto";
import { publishLaunchHealth, publishSharedLaunchHealth } from "./launcher-health";
import { waitUntilIdle } from "../idle-wait";
import { QUEUED_VARIANT_TTL_MS, shouldApplyQueuedVariant } from "./queued-variant";
import { OPENCODE_V2_PIN } from "../opencode-versions";
import { opencodeDirectoryHeader, sameWorkspacePath } from "./workspace-path";
import { queueMissVerdict } from "./queue-miss-error";
import { buildOpenCodeV2UsageSnapshot } from "./usage";
import { serializeUploadAllowlistEnv } from "../../controlled-upload";
import { rmSync } from "fs";
import { join } from "path";
import {
  OpenCodeCopresenceTimeoutError,
  OpenCodeModelNotConfiguredError,
  fetchOpenCodeJson,
  normalizeNoticeSender,
  parseModelRef,
  resolveOpenCodeCopresenceModel,
  reserveLoopbackPort,
  stopProcessGroup,
  writeAttachScript,
  writeOpenCodeCommhubInstructions,
  OPENCODE_COMMHUB_TOKEN_ENV,
  OPENCODE_DEFAULT_TASK_TIMEOUT_MS,
  type OpenCodeCommhubInstructionsHandle,
  type OpenCodeCopresenceSession,
  type OpenVettedOpenCodeCopresenceOptions,
} from "./runtime";
import { unverifiedOwnerError } from "./reply-ownership";
import { fetchOpenCodeSessionControlJson } from "./http";
import { catalogAllowsSelection, catalogSupportsVariants, isWithinWorkspace, createV2SelectionController, equalV2ModelSelection, isV2SessionScope, readV2ModelSelection } from "./v2-model-selection";
import { isOwnedTestBuild, observeSharedTestBuild, sharedVariantAuthorized } from "./v2-test-build-identity";
import { forkV2Session } from "./v2-fork";
import { resumeV2Session } from "./v2-resume";
import { claimSharedSessionBridge } from "../source-resume-launcher";
import { OpenCodeProviderError, openCodeTurnError } from "../opencode-provider-error";
import {
  CAPACITY_RETRY_EXHAUSTED_TEXT,
  CAPACITY_RETRY_LIMIT,
  CAPACITY_RETRY_SIDE_EFFECT_TEXT,
  capacityRetryDecision,
  isOpencodeSideEffectPart,
  pauseForCapacityRetry,
} from "../capacity-retry";
import { readLinuxProcessGroupIdentity } from "./process-group";
import {
  ANET_MANAGED_NODE_DIR_ENV,
  registerManagedChild,
  unregisterManagedChild,
} from "../managed-child-registry";
import { relaunchPreviousAttach, stopRecordedAttach } from "./attach-tui";
import { resolve } from "path";
import { installV2RegistryPlugin, waitForOpenCodeV2Commhub } from "./v2-readiness";
import { removeOpenCodeV2CatalogEndpoint, writeOpenCodeV2CatalogEndpoint } from "../opencode-v2-catalog-endpoint";
import { createSessionBackgroundControl } from "./session-background";
import { v2Admission, v2ProgressWindow } from "./v2-progress";
import { admissionBudgetFor, resolveAdmissionCapMs } from "../opencode-timeout";
import { createOpenCodeLiveStreamTracker, startOpenCodeSseTap } from "./live-stream";

const USERNAME = "opencode";
const HISTORY_PAGE_LIMIT = 200;
const HISTORY_MAX_PAGES = 25;
const POLL_INTERVAL_MS = 250;
/**
 * History read timeout. `opencode serve` is single-threaded: while a turn runs a
 * model/tool step, `GET …/message?limit=200` can take >10 s. The former fixed
 * 10 s abort meant the bridge never saw the turn finish and the node stayed
 * "working" with an empty output (TMA客户端欧 / TM测试基建欧, 2026-11-09).
 * ANET_OPENCODE_HISTORY_TIMEOUT_MS overrides; clamped to 1 s–10 min.
 */
export function historyReadTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.ANET_OPENCODE_HISTORY_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 1_000 && raw <= 600_000 ? Math.trunc(raw) : 60_000;
}
/** Poll delay after `failures` consecutive history read failures: 250 ms, doubling, capped at 2 s. */
export function historyPollDelayMs(failures: number): number {
  return failures <= 0 ? POLL_INTERVAL_MS : Math.min(POLL_INTERVAL_MS * 2 ** Math.min(failures, 8), 2_000);
}

/**
 * #3071 —— 超时不等于结果丢失。
 *
 * 现场（2026-10-30 生产实测）：`仍在节点的 TUI 会话里运行…等待回复已达 30 分钟上限`
 * 的历史失败任务 289 条，其中 thread/turn 非空的 **0 条**；全库迟到结果只有 4 行。
 * 也就是说：那一轮最终跑完了，但**没有人在听**，结果直接蒸发。
 *
 * 为什么这个改动很小：bridge 判断「这一轮好了没」本来就是**轮询会话历史**
 * （`readEntriesAfter`），不是事件订阅。所以超时后只需要让这个轮询继续活着，
 * 等 turn 真的结束再补发一次 —— 不需要新的通道、不需要订阅生命周期。
 *
 * 三条边界：
 * · 硬上限 `capMs`：到点就放弃并记日志（不能让一个跑飞的 turn 永久占一个定时器）
 * · 定时器 `unref()`：不阻止进程退出
 * · 只补一次：`settled` 标志 + Hub 侧以 (task_id, thread, turn) 幂等
 */
export const LATE_REPLY_CAP_MS = 60 * 60_000;
/** #3806 — queue-miss 兜底迟到结果观察上限（10 分钟，远短于超时路径 60 分钟）。 */
export const QUEUE_MISS_LATE_REPLY_CAP_MS = 10 * 60_000;

export function queueMissLateReplyCapMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.ANET_OPENCODE_QUEUE_MISS_LATE_REPLY_CAP_MS);
  return Number.isFinite(raw) && raw >= 100 && raw <= LATE_REPLY_CAP_MS
    ? Math.trunc(raw)
    : QUEUE_MISS_LATE_REPLY_CAP_MS;
}

function sleepUnref(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    (timer as unknown as { unref?: () => void })?.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * #3166 —— **共享 server 的「活着」判据**。
 *
 * 原来是一个粘滞布尔 `sharedDisconnected`：一次 ECONNRESET 之后置 true，**没有任何地方置回 false**
 * ⇒ `isRunning` 从此恒为 false ⇒ 热切模型永久降级成重启（生产实测：一次抖动就够了）。
 *
 * 判据改成**带时间窗的提示**：连接类错误只说明「刚刚那一下断了」，不说明「现在也断着」。
 * 窗口之外，下一次切模型会真的去试；真断了就再记一次，代价是一次失败的尝试（不会更坏）。
 *
 * 为什么用纯函数：这条语义要能被单测钉住，而单测不该需要一台活着的 v2 server。
 */
export const SHARED_DISCONNECT_GRACE_MS = 30_000;

export function openCodeV2SessionAlive(input: {
  closed: boolean;
  /** 最近一次连接类错误的发生时刻（毫秒）；null = 没有记录过。 */
  disconnectedAt: number | null;
  now: number;
  /** 私服子进程；共享 server 为 null。 */
  child: { exitCode: number | null; signalCode: string | null } | null;
  graceMs?: number;
}): boolean {
  if (input.closed) return false;
  const grace = input.graceMs ?? SHARED_DISCONNECT_GRACE_MS;
  if (input.disconnectedAt !== null && input.now - input.disconnectedAt < grace) return false;
  const child = input.child;
  return !child || (child.exitCode === null && child.signalCode === null);
}

export type LateReplyPayload = {
  /** 会话 id，作为 thread_id 补发（Hub 在任务行没有上下文时才用它做幂等）。 */
  threadId: string;
  /** 本轮被接受时的 message id，作为 turn_id。 */
  turnId: string;
  replyText: string;
  status: "replied" | "failed";
};

type LateReplyVerdict =
  | { state: "pending" }
  | { state: "done"; replyText: string }
  | { state: "done_error"; error: unknown };

type LateReplyWatcherDeps = {
  /** 观察器刚挂上时回调一次（#3095 用它记录「正在等哪一轮」，供重启后识别）。 */
  onArmed?: () => void;
  /** 会话 id，补发时作为 thread_id（Hub 只在任务行没有上下文时才用它做幂等）。 */
  threadId: string;
  /** 本轮被接受时的 message id，补发时作为 turn_id。 */
  turnId: string;
  readEntries: () => Promise<OpenCodeV2Entry[] | null>;
  isRunning: () => boolean;
  onLateReply: (payload: LateReplyPayload) => void | Promise<void>;
  capMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  /** 测试缝：把「这一轮好了没」的判据换掉，避免测试去造真实的 history 形状。 */
  evaluate?: (after: OpenCodeV2Entry[]) => LateReplyVerdict;
  /**
   * Wedge breaker. When the window closes, our turn is still the live one and
   * its history has not changed for `stallMs`, interrupt the session. Without
   * it a tool call that never returns keeps the shared session "busy" forever
   * and every later task times out behind it (seen on 通信欧: 11 h). Only our
   * own, provably still-live turn qualifies: a pending verdict means no `idle`
   * or later `user` entry closed it.
   */
  interruptStalled?: () => Promise<boolean>;
  stallMs?: number;
  now?: () => number;
  /** 会话关闭/外部中止信号：触发后立刻清理定时器并退出观察，零残留句柄。 */
  signal?: AbortSignal;
};

/** A turn whose history has not moved for this long at window close is treated as wedged. */
export const LATE_REPLY_STALL_MS = 30 * 60_000;

function entriesSignature(after: readonly OpenCodeV2Entry[]): string {
  return JSON.stringify(after.map((e: any) => [e?.id, e?.type, e?.finish, e?.outcome, JSON.stringify(e?.content ?? null).length]));
}

function evaluateLateReply(after: OpenCodeV2Entry[], turnId: string): LateReplyVerdict {
  const verdict = openCodeV2TurnVerdict(after);
  if (verdict.state !== "done") return { state: "pending" };
  try {
    return { state: "done", replyText: openCodeV2Outcome(verdict, turnId).replyText };
  } catch (error) {
    return { state: "done_error", error };
  }
}

/** 超时之后继续盯着这一轮；结束时把结果交出去。返回一个可 await 的 promise（测试用）。 */
export function watchLateReply(deps: LateReplyWatcherDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const capMs = deps.capMs ?? LATE_REPLY_CAP_MS;
  const stallMs = deps.stallMs ?? LATE_REPLY_STALL_MS;
  const deadline = now() + capMs;
  let settled = false;
  let lastSig: string | null = null;
  let lastChangeAt = now();
  return (async () => {
    try { deps.onArmed?.(); } catch { /* 记录失败不影响观察 */ }
    while (!settled && now() < deadline && !deps.signal?.aborted) {
      if (!deps.isRunning()) return;
      const waitMs = Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - now()));
      await (deps.sleep ? deps.sleep(POLL_INTERVAL_MS) : sleepUnref(waitMs, deps.signal));
      if (!deps.isRunning() || deps.signal?.aborted || now() >= deadline) break;
      let after: OpenCodeV2Entry[] | null = null;
      try {
        after = await deps.readEntries();
      } catch (error: any) {
        deps.log?.(`[opencode-copresence] late-reply history read failed: ${error?.message ?? error}`);
        continue;
      }
      if (!after) continue;
      const sig = entriesSignature(after);
      if (sig !== lastSig) { lastSig = sig; lastChangeAt = now(); }
      const verdict = (deps.evaluate ?? ((entries) => evaluateLateReply(entries, deps.turnId)))(after);
      if (verdict.state === "pending") continue;
      settled = true;
      const payloadOk = verdict.state === "done"
        ? { threadId: deps.threadId, turnId: deps.turnId, replyText: verdict.replyText, status: "replied" as const }
        // provider 报错也算「这一轮结束了」：把失败原因交出去，
        // 比让它彻底消失有用（发送方至少知道为什么没成）。
        : { threadId: deps.threadId, turnId: deps.turnId, replyText: `[迟到结果] 这一轮以错误结束：${(verdict.error as any)?.message ?? verdict.error}`, status: "failed" as const };
      try {
        await deps.onLateReply(payloadOk);
      } catch (error: any) {
        deps.log?.(`[opencode-copresence] late-reply delivery failed: ${error?.message ?? error}`);
      }
      return;
    }
    if (settled || deps.signal?.aborted) return;
    deps.log?.(`[opencode-copresence] late-reply window closed (${Math.round(capMs / 60000)} min) without a result`);
    // History never read ⇒ we cannot prove the live turn is ours: leave it.
    if (!deps.interruptStalled || lastSig === null || !deps.isRunning()) return;
    const stalledFor = now() - lastChangeAt;
    if (stalledFor < stallMs) return;
    let interrupted = false;
    try { interrupted = await deps.interruptStalled(); } catch { interrupted = false; }
    deps.log?.(`[opencode-copresence] our turn ${deps.turnId} made no progress for ${Math.round(stalledFor / 60000)} min after the late-reply window; session interrupt ${interrupted ? "succeeded" : "FAILED"}`);
  })();
}

/** One V2 history entry, read defensively. */
export interface OpenCodeV2Entry {
  id?: string;
  type?: string;
  parentID?: string;
  parentId?: string;
  text?: string;
  content?: Array<{ type?: string; text?: string }>;
  finish?: string;
  error?: unknown;
  outcome?: string;
}

export type OpenCodeV2TurnVerdict =
  | { state: "pending" }
  | {
      state: "done";
      closedBy: "idle" | "user";
      assistants: OpenCodeV2Entry[];
      idleOutcome?: string;
    };

/**
 * A V2 steer adds another user record, even after a complete assistant
 * answer. Follow only IDs returned by this turn's own steer POSTs. A TUI
 * message, a queued prompt or an idle marker always ends our segment.
 */
export function afterOwnedSteers(after: OpenCodeV2Entry[], accepted: ReadonlySet<string>): OpenCodeV2Entry[] {
  if (!accepted.size) return after;
  let start = 0;
  for (const [index, entry] of after.entries()) {
    if (entry?.type === "idle" || entry?.error) break;
    if (entry?.type !== "user") continue;
    if (!entry.id || !accepted.has(entry.id)) break;
    start = index + 1;
  }
  return start ? after.slice(start) : after;
}

/**
 * `after` = history entries strictly after our submitted user entry, oldest
 * first. Pure; exported for unit tests.
 */
export function openCodeV2TurnVerdict(after: readonly OpenCodeV2Entry[]): OpenCodeV2TurnVerdict {
  const assistants: OpenCodeV2Entry[] = [];
  for (const entry of after) {
    if (entry?.type === "assistant") {
      assistants.push(entry);
      continue;
    }
    if (entry?.type === "idle") {
      return { state: "done", closedBy: "idle", assistants, idleOutcome: entry.outcome };
    }
    if (entry?.type === "user") {
      return { state: "done", closedBy: "user", assistants };
    }
    // agent-switched, model-switched, synthetic, compaction, … do not end a turn.
  }
  return { state: "pending" };
}

function assistantText(entry: OpenCodeV2Entry | undefined): string {
  return (entry?.content ?? [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("")
    .trim();
}

/** Final text of a finished segment; never empty (same contract as V1's
 *  parseMessageReply, #1451). */
export function openCodeV2ReplyText(assistants: readonly OpenCodeV2Entry[]): string {
  const last = assistants.at(-1);
  const text = assistantText(last);
  if (text) return text;
  // A tool-only final step: name what the model did instead of returning "".
  const kinds = new Set<string>();
  for (const entry of assistants) {
    for (const part of entry.content ?? []) {
      if (typeof part?.type === "string" && part.type !== "text") kinds.add(part.type);
    }
  }
  if (kinds.size > 0) return `[opencode: assistant responded with ${[...kinds].sort().join(", ")} (no text)]`;
  return "[opencode: assistant returned no reply]";
}

export interface OpenCodeV2Outcome {
  replyText: string;
}

/**
 * Turn a finished segment into the CommHub outcome, or throw:
 *   – a provider error on any assistant entry → OpenCodeProviderError (#540/#2356 parity)
 *   – the next user message landed before our turn reached a final answer
 *     (a human steered into it) → unverified-owner error carrying the text
 *   – idle outcome "failed" without an error entry → plain Error
 */
export function openCodeV2Outcome(
  verdict: Extract<OpenCodeV2TurnVerdict, { state: "done" }>,
  submittedId: string,
): OpenCodeV2Outcome {
  const failed = [...verdict.assistants].reverse().find((entry) => entry.error);
  if (failed) {
    const error = failed.error as any;
    const turnError = openCodeTurnError({
      info: {
        error: typeof error === "object" && error
          ? { name: typeof error.type === "string" && error.type ? error.type : error.name, message: error.message, data: error.data }
          : error,
      },
    });
    const partial = verdict.assistants.map((entry) => assistantText(entry)).filter(Boolean).join("\n");
    throw new OpenCodeProviderError(turnError!, partial);
  }
  const last = verdict.assistants.at(-1);
  if (verdict.closedBy === "user" && (!last || (last.finish !== "stop" && last.finish !== "length"))) {
    throw unverifiedOwnerError(
      openCodeV2ReplyText(verdict.assistants),
      undefined,
      submittedId,
      "another user message was delivered into this turn before it produced a final answer",
    );
  }
  if (verdict.closedBy === "idle" && verdict.idleOutcome && verdict.idleOutcome !== "succeeded") {
    // OpenCode gave no reason. In practice (2026-11-24, a node moved from a
    // borrowed shared server to its own) this is a node whose own OpenCode
    // home has no login for the model's provider: the turn fails in ~2 s with
    // no provider error at all. Say that, and how to fix it, instead of only
    // echoing the outcome code.
    throw new Error(
      `OpenCode v2 turn ended with outcome=${verdict.idleOutcome} without saying why. `
      + "Most often this node has no working login for its model provider. "
      + "Fix: run `opencode auth login` in this node's home, or add the provider key in the Dashboard's node secrets, then restart the node.",
    );
  }
  return { replyText: openCodeV2ReplyText(verdict.assistants) };
}

/** Local stdio bridge that lets the agent send files to the user
 *  (`upload-file-mcp-stdio`). Grok / Antigravity get it through ACP; owned
 *  OpenCode V2 nodes get it here. The Hub token stays out of the config text:
 *  OpenCode substitutes `{env:…}` from the child environment. */
export interface OpenCodeV2UploadMcp {
  command: string;
  args?: string[];
  hubUrl: string;
  alias?: string;
  nodeDir?: string;
  nodeId?: string;
  projectDir?: string;
  uploadRoots?: string[];
}

export function openCodeV2UploadMcpServer(upload: OpenCodeV2UploadMcp) {
  const hub = new URL(upload.hubUrl);
  if (!["http:", "https:"].includes(hub.protocol) || hub.username || hub.password) {
    throw new Error("OpenCode upload MCP Hub URL must be credential-free HTTP(S)");
  }
  if (!upload.command) throw new Error("OpenCode upload MCP command is required");
  const environment: Record<string, string> = {
    COMMHUB_URL: upload.hubUrl.replace(/\/+$/, ""),
    COMMHUB_TOKEN: `{env:${OPENCODE_COMMHUB_TOKEN_ENV}}`,
  };
  if (upload.alias) {
    environment.COMMHUB_ALIAS = upload.alias;
    environment.ANET_UPLOAD_ALIAS = upload.alias;
  }
  if (upload.nodeDir) environment.ANET_NODE_DIR = upload.nodeDir;
  if (upload.nodeId) environment.ANET_NODE_ID = upload.nodeId;
  if (upload.projectDir) environment.ANET_PROJECT_DIR = upload.projectDir;
  const serializedUploadRoots = serializeUploadAllowlistEnv(upload.uploadRoots);
  if (serializedUploadRoots) environment.ANET_UPLOAD_ROOTS = serializedUploadRoots;
  return { type: "local" as const, command: [upload.command, ...(upload.args ?? [])], environment };
}

/** Wire the CommHub MCP server into the V2 inline config, in V2's native
 *  `mcp.servers` shape (measured: connects with the `{env:…}` header
 *  substitution). Unlike V1 this does not touch permissions: V2 runs only
 *  with the unsafe-tools opt-in, whose inline policy already allows `*`. */
export function wireOpenCodeV2CommhubMcp(
  childEnv: NodeJS.ProcessEnv,
  opts: { url: string; token: string; alias?: string; upload?: OpenCodeV2UploadMcp },
): OpenCodeCommhubInstructionsHandle {
  const endpoint = new URL(opts.url);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error("OpenCode CommHub MCP URL must be credential-free HTTP(S)");
  }
  if (!opts.token) throw new Error("OpenCode CommHub MCP token is required");
  const uploadServer = opts.upload ? openCodeV2UploadMcpServer(opts.upload) : undefined;
  const instructionPath = join(childEnv.PWD ?? "", "ANET-COMMHUB.md");
  if (!childEnv.PWD || !resolve(instructionPath).startsWith(`${resolve(childEnv.PWD)}/`)) {
    throw new Error("OpenCode CommHub instruction path escaped the launch workspace");
  }
  const config = JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT ?? "{}");
  if (config.plugins !== undefined && !Array.isArray(config.plugins)) throw new Error("OpenCode v2 plugins must be an array");
  const pluginDirectory = installV2RegistryPlugin(childEnv.XDG_DATA_HOME);
  const instructions = writeOpenCodeCommhubInstructions(instructionPath, opts.alias, {
    hasUpload: Boolean(uploadServer),
  });
  config.mcp = {
    ...(config.mcp ?? {}),
    servers: {
      ...(config.mcp?.servers ?? {}),
      commhub: {
        type: "remote",
        url: endpoint.toString(),
        oauth: false,
        headers: { Authorization: `Bearer {env:${OPENCODE_COMMHUB_TOKEN_ENV}}` },
      },
      ...(uploadServer ? { commhub_upload: uploadServer } : {}),
    },
  };
  config.instructions = [...(config.instructions ?? []), instructionPath];
  config.plugins = [...(config.plugins ?? []), { package: pluginDirectory }];
  childEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  childEnv[OPENCODE_COMMHUB_TOKEN_ENV] = opts.token;
  return instructions;
}

async function waitForV2Health(
  child: ReturnType<typeof spawn> | undefined,
  url: string,
  password: string,
  timeoutMs: number,
): Promise<{ version: string; pid: number }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error("OpenCode v2 serve exited before readiness");
    }
    try {
      const info = await fetchOpenCodeJson(url, password, "/api/info", {}, 500);
      if (typeof info?.version === "string" && Number.isSafeInteger(info?.pid) && info.pid > 1) {
        const unauthenticated = await fetch(`${url}/api/info`, { signal: AbortSignal.timeout(500) });
        if (unauthenticated.status !== 401) {
          throw new Error(`OpenCode v2 serve authentication gate returned HTTP ${unauthenticated.status}`);
        }
        return { version: info.version, pid: info.pid };
      }
    } catch (error: any) {
      if (/authentication gate/.test(error?.message ?? "")) throw error;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`OpenCode v2 serve readiness timed out after ${timeoutMs}ms`);
}

/** Display form of a V2 session's selected model. Pure. */
export function openCodeV2SessionModelRef(body: unknown): string | undefined {
  const model = (body as { data?: { model?: { providerID?: unknown; id?: unknown } } } | null)?.data?.model;
  const providerID = model?.providerID;
  const id = model?.id;
  if (typeof providerID !== "string" || typeof id !== "string") return undefined;
  if (!providerID || !id || providerID !== providerID.trim() || id !== id.trim()) return undefined;
  if (providerID.includes("/") || id.includes("/") || providerID.includes("\n") || id.includes("\n")) return undefined;
  const ref = `${providerID}/${id}`;
  return ref.length <= 200 ? ref : undefined;
}

interface V2HistoryReadResult {
  /** Entries strictly after `messageId` (oldest first), or null when `messageId` is not in history yet. */
  after: OpenCodeV2Entry[] | null;
  /**
   * Real chronological history slice observed from `GET /api/session/:id/message`
   * (oldest first). Contains real pre-anchor entries + the real `messageId`
   * entry + `after` when found, or the observed pre-anchor entries while still
   * queued in `/inbox` so the live-stream tracker can poison human TUI IDs.
   */
  historySlice: OpenCodeV2Entry[];
  /** True when pagination stopped early due to queueDeadline or HISTORY_MAX_PAGES. */
  truncated?: boolean;
}

async function readEntriesWithHistorySlice(
  url: string,
  password: string,
  sessionId: string,
  messageId: string,
  queueDeadline = Infinity,
): Promise<V2HistoryReadResult> {
  const newerFirst: OpenCodeV2Entry[] = [];
  let path = `/api/session/${sessionId}/message?order=desc&limit=${HISTORY_PAGE_LIMIT}`;
  for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
    // A long history can span many slow pages. Recheck the native inbox
    // when admission expires, even if this scan hasn't found the prompt.
    const remaining = queueDeadline - Date.now();
    if (remaining <= 0) return { after: null, historySlice: newerFirst.reverse(), truncated: true };
    const body = await fetchOpenCodeJson(url, password, path, {}, Math.min(historyReadTimeoutMs(), remaining));
    if (!Array.isArray(body?.data)) throw Error("Invalid OpenCode v2 history response");
    const data: OpenCodeV2Entry[] = body.data;
    for (let i = 0; i < data.length; i++) {
      const entry = data[i]!;
      if (entry?.id === messageId) {
        const after = [...newerFirst].reverse();
        const olderOnPage = data.slice(i + 1).reverse();
        return {
          after,
          historySlice: [...olderOnPage, entry, ...after],
        };
      }
      newerFirst.push(entry);
    }
    const next = body?.cursor?.next;
    if (typeof next !== "string" || !next || data.length === 0) {
      return { after: null, historySlice: newerFirst.reverse() };
    }
    path = `/api/session/${sessionId}/message?limit=${HISTORY_PAGE_LIMIT}&cursor=${encodeURIComponent(next)}`;
  }
  return { after: null, historySlice: newerFirst.reverse(), truncated: true };
}

/** Entries after `messageId` (oldest first), or null when `messageId` is not
 *  in the session history (yet). */
async function readEntriesAfter(
  url: string,
  password: string,
  sessionId: string,
  messageId: string,
): Promise<OpenCodeV2Entry[] | null> {
  return (await readEntriesWithHistorySlice(url, password, sessionId, messageId)).after;
}

async function inboxHas(url: string, password: string, sessionId: string, messageId: string): Promise<boolean> {
  const body = await fetchOpenCodeJson(url, password, `/api/session/${sessionId}/inbox`, {}, 5_000);
  if (!Array.isArray(body?.data)) throw Error("Invalid OpenCode v2 inbox response");
  return body.data.some((entry: any) => entry?.id === messageId);
}

export async function openVettedOpenCodeV2Copresence(
  opts: OpenVettedOpenCodeCopresenceOptions,
): Promise<OpenCodeCopresenceSession> {
  const backend = opts.backend;
  if (!backend || backend.generation !== "v2") throw new Error("OpenCode v2 core requires the v2 backend");
  const normalizedModel = resolveOpenCodeCopresenceModel(opts.model, { allowUnconfigured: !opts.sharedServer });
  const initialModel = normalizedModel ? parseModelRef(normalizedModel)! : undefined;
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? (() => {});
  const shared = opts.sharedServer;
  if (shared && (!/^http:\/\/127\.0\.0\.1:\d+$/.test(shared.url) || !shared.password)) {
    throw new Error("OpenCode v2 shared server requires a loopback URL and password");
  }
  const port = shared ? undefined : await reserveLoopbackPort();
  const url = shared?.url ?? `http://127.0.0.1:${port}`;
  const password = shared?.password ?? randomBytes(32).toString("base64url");
  const childEnv: NodeJS.ProcessEnv = {
    ...opts.env,
    OPENCODE_SERVER_USERNAME: USERNAME,
    OPENCODE_SERVER_PASSWORD: password,
    ...(!shared ? {
      ...(opts.workDir ? { [ANET_MANAGED_NODE_DIR_ENV]: opts.workDir } : {}),
      ...(opts.managedChildEnv ?? {}),
    } : {}),
  };
  const secrets = Object.entries(childEnv)
    .filter(([key, value]) => value && /token|password|secret|api_?key|credential/i.test(key))
    .map(([, value]) => value!);
  function redact(line: string) {
    for (const value of secrets) line = line.replaceAll(value, "***");
    return redactUpstreamText(line
      .replace(/(?:authorization|cookie|token|password|passwd|secret|api[_-]?key|credential)["']?\s*[:=].*/i, "[redacted]")
      .replace(/\b(?:Bearer|Basic)\s+\S+|(?:atok_|ntok_)\S+/gi, "***"), 512);
  }

  function startPrivateServe() {
    const proc = spawn(opts.binary, backend!.serveArgs({ hostname: "127.0.0.1", port: port! }), {
      cwd: opts.cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform === "linux",
    });
    proc.once("error", (error) => warn(`[opencode-copresence] v2 serve error: ${redact(error.message)}`));
    if (!proc.pid) throw new Error("OpenCode v2 serve spawn returned no pid");
    const identity = readLinuxProcessGroupIdentity(proc.pid);
    if (process.platform === "linux" && (!identity || identity.pgrp !== proc.pid)) {
      try { proc.kill("SIGKILL"); } catch {}
      throw new Error("OpenCode v2 serve failed the detached process-group identity handshake");
    }
    const record = registerManagedChild(opts.workDir, {
      kind: "opencode-serve", pid: proc.pid, detached: process.platform === "linux", identity, warn,
    });
    // Keep complete lines across stream chunks. Drop oversized lines in
    // full so a credential suffix can never outlive its redaction prefix.
    function capture(stream: typeof proc.stderr) {
      const lines: string[] = [];
      let partial = "";
      let oversized = false;
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        const parts = chunk.split("\n");
        for (const [i, part] of parts.entries()) {
          if (partial.length + part.length > 8192) oversized = true;
          if (!oversized) partial += part;
          if (i === parts.length - 1) break;
          lines.push(oversized ? "[truncated]" : redact(partial.replace(/\r$/, "")));
          if (lines.length > 20) lines.shift();
          partial = "";
          oversized = false;
        }
      });
      return () => oversized || partial
        ? [...lines.slice(-19), oversized ? "[truncated]" : redact(partial)] : lines;
    }
    const stdout = capture(proc.stdout);
    const stderr = capture(proc.stderr);
    const details = () => {
      const hint = proc.signalCode === "SIGKILL" ? " (possible OOM / 疑似 OOM)" : "";
      return `exitCode=${proc.exitCode} signalCode=${proc.signalCode}${hint} stderr=${JSON.stringify(stderr())}`;
    };
    let stopped = false;
    const exited = () => proc.exitCode !== null || proc.signalCode !== null;
    proc.once("exit", () => {
      if (record) unregisterManagedChild(opts.workDir, record.pid, record.startTicks, warn);
      if (!stopped && !closed) warn(`[opencode-copresence] v2 serve exited ${details()}`);
    });
    return {
      proc, details, exited,
      startupOutput: () => [...stdout(), ...stderr()].join("\n").slice(-1000),
      async stop() {
        if (stopped) return;
        stopped = true;
        if (identity) await stopProcessGroup(proc, identity);
        else if (!exited()) try { proc.kill("SIGKILL"); } catch {}
      },
    };
  }

  let closed = false;
  let serve = shared ? undefined : startPrivateServe();
  let child = serve?.proc;
  const closeAbort = new AbortController();
  // #3166 —— 从粘滞布尔改成时间戳（理由见 openCodeV2SessionAlive）
  let sharedDisconnectedAt: number | null = null;
  let queue = Promise.resolve();
  let notifyWarned = false;
  const attachScriptPath = join(opts.workDir, "opencode-attach.sh");
  let attachScriptWritten = false;
  let catalogEndpointWritten = false;
  let clearLaunchHealth = () => {};
  let bridgeClaim: ReturnType<typeof claimSharedSessionBridge> | undefined;
  const clearCatalogEndpoint = () => {
    try { removeOpenCodeV2CatalogEndpoint(opts.workDir); } catch { /* already gone */ }
  };
  try {
    const { version, pid: serverPid } = await waitForV2Health(child, url, password, opts.startupTimeoutMs ?? 20_000);
    const ownedTestBuild = opts.env.ANET_VARIANT_TEST_ONLY === "1" && await isOwnedTestBuild({ version, serverPid, childPid: child?.pid });
    const profile = opts.env.ANET_SHARED_VARIANT_PROFILE;
    const sharedAuthorized = () => !!shared && typeof profile === "string" && profile === join(opts.workDir, "config.json")
      && opts.env.ANET_VARIANT_TEST_ONLY === "1" && typeof opts.resumeSessionId === "string"
      && sharedVariantAuthorized(profile, resolve(opts.cwd), url, password, opts.resumeSessionId, serverPid);
    const sharedEvidence = sharedAuthorized() ? await observeSharedTestBuild(url, version) : undefined;
    const sharedTestBuild = !!sharedEvidence && sharedEvidence.pid === serverPid;
    const variantTestBuild = ownedTestBuild || sharedTestBuild;
    const testIdentityCurrent = async () => {
      try {
        if (ownedTestBuild) return await isOwnedTestBuild({ version, serverPid, childPid: child?.pid });
        if (!sharedTestBuild || !sharedAuthorized()) return false;
        const info = await fetchOpenCodeJson(url, password, "/api/info", { redirect: "error" }, 3000);
        if (info?.version !== version || info.pid !== serverPid) return false;
        const current = await observeSharedTestBuild(url, version, sharedEvidence);
        return !!current && JSON.stringify(current) === JSON.stringify(sharedEvidence);
      } catch { return false; }
    };
    if ((!backend.isSupportedVersion(version) && !variantTestBuild) || (opts.expectedVersion && version !== opts.expectedVersion)) {
      throw new Error(`OpenCode v2 server version ${version} does not match the accepted version ${opts.expectedVersion ?? OPENCODE_V2_PIN}; refusing model/depth fallback (do not replace a shared server automatically)`);
    }
    if (sharedTestBuild && opts.reconcileResumedModel) throw Error("shared_variant_reconcile_refused");
    if (shared && opts.sharedMcpUrl) {
      // 共享 serve 对**见过的**目录按文件监听重载配置，有 3–10 秒延迟（vdev 2026-11-11 实测：
      // 写完 opencode.json 立刻读仍是旧内容，10 秒后才出现）。每次启动 MCP 代理端口都会换，
      // 所以同一目录第二次起节点时，一次性检查必然撞上旧端口 —— 改成在启动时限内轮询。
      const deadline = Date.now() + (opts.startupTimeoutMs ?? 20_000);
      for (;;) {
        const sources = await fetchOpenCodeJson(url, password, "/api/config", {
          headers: { "x-opencode-directory": opencodeDirectoryHeader(resolve(opts.cwd)) },
        }).catch(() => undefined);
        const project = Array.isArray(sources) ? sources.find((source) =>
          source?.type === "document" && sameWorkspacePath(source.path, join(resolve(opts.cwd), "opencode.json"))) : undefined;
        if (project?.info?.mcp?.servers?.commhub?.url === opts.sharedMcpUrl) break;
        if (Date.now() >= deadline) throw new Error("OpenCode v2 shared server did not load this workspace's CommHub MCP");
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (shared && opts.sharedMcpUrl) {
      await waitForOpenCodeV2Commhub(url, password, opts.startupTimeoutMs ?? 20_000, () => true, resolve(opts.cwd));
    } else if (JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT ?? "{}").mcp?.servers?.commhub) {
      await waitForOpenCodeV2Commhub(url, password, opts.startupTimeoutMs ?? 20_000,
        () => !child || (child.exitCode === null && child.signalCode === null));
    }
    let created: any;
    const requestedResume = shared ? opts.resumeSessionId : undefined;
    if (requestedResume !== undefined) {
      if (!/^ses_[A-Za-z0-9]+$/.test(requestedResume)) throw new Error("Invalid OpenCode v2 session id to resume");
      bridgeClaim = claimSharedSessionBridge({ project: resolve(opts.cwd), url, serverPid,
        sessionId: requestedResume, workDir: opts.workDir, consume: true });
      try {
        created = await resumeV2Session({ sessionId: requestedResume, directory: resolve(opts.cwd),
          request: path => fetchOpenCodeJson(url, password, path) });
      } catch (error: any) {
        if (/returned HTTP 404$/.test(error?.message ?? "")) {
          throw new Error("OpenCode v2 session to resume was not found on the shared server; refusing to create a new session", { cause: error });
        }
        throw error;
      }
    }
    if (!created && requestedResume === undefined && initialModel) {
      created = await fetchOpenCodeJson(url, password, "/api/session", {
        method: "POST",
        body: JSON.stringify({
          title: opts.title ?? "Agent Network shared TUI",
          location: { directory: resolve(opts.cwd) },
          model: { providerID: initialModel.providerID, id: initialModel.modelID },
        }),
      });
    }
    let sessionId = "";
    const windows = process.platform === "win32";
    if (created || requestedResume !== undefined || initialModel) {
      const resolvedId = created?.data?.id;
      if (typeof resolvedId !== "string" || !/^ses_[A-Za-z0-9]+$/.test(resolvedId)) {
        throw new Error(`OpenCode v2 ${requestedResume === undefined ? "POST /api/session" : "session resume response"} returned an invalid session id`);
      }
      if (requestedResume !== undefined && resolvedId !== requestedResume) {
        throw new Error("OpenCode v2 resumed session id does not match the requested session");
      }
      if (!isWithinWorkspace(created?.data?.location?.directory, resolve(opts.cwd))) {
        throw new Error("OpenCode v2 session directory does not match the node workspace");
      }
      sessionId = resolvedId;
      const resumedModelDiffers = Boolean(shared && opts.resumeSessionId && initialModel &&
        (created?.data?.model?.providerID !== initialModel.providerID || created?.data?.model?.id !== initialModel.modelID));
      if (resumedModelDiffers && initialModel && opts.reconcileResumedModel) {
        await fetchOpenCodeJson(url, password, `/api/session/${sessionId}/model`, {
          method: "POST",
          body: JSON.stringify({ model: { providerID: initialModel.providerID, id: initialModel.modelID } }),
        });
        const updated = await fetchOpenCodeJson(url, password, `/api/session/${sessionId}`);
        if (updated?.data?.model?.providerID !== initialModel.providerID || updated?.data?.model?.id !== initialModel.modelID) {
          throw new Error("OpenCode v2 resumed session model did not match the node configuration");
        }
      } else if (resumedModelDiffers) {
        warn("[opencode-copresence] keeping the resumed session's selected model; node config model differs");
      }
      clearLaunchHealth = shared
        ? publishSharedLaunchHealth(opts.workDir, sessionId, serverPid)
        : publishLaunchHealth(opts.workDir, sessionId, child!.pid!);
      // Windows: the attach script is a bash script and the catalog record holds a copy of the server
      // password protected only by a mode bit. Neither exists there: the bridge does not need them to
      // serve tasks, and a person joins the session with the command logged below.
      if (!windows) {
        writeAttachScript(backend, attachScriptPath, opts.binary, opts.env, url, password, sessionId, opts.cwd, opts.workDir,
          opts.sharedServer?.passwordFile, {
            excludedEnvNames: opts.attachExcludedEnvNames,
            outerEnv: opts.attachOuterEnv,
          });
        attachScriptWritten = true;
      }
    }
    function publishCatalog() {
      if (!windows) try {
        writeOpenCodeV2CatalogEndpoint(opts.workDir, {
          url,
          authorization: `Basic ${Buffer.from(`${USERNAME}:${password}`).toString("base64")}`,
          directory: resolve(opts.cwd),
        });
        catalogEndpointWritten = true;
      } catch {
        warn("[opencode-copresence] v2 catalog endpoint was not recorded");
      }
    }
    publishCatalog();
    if (sessionId) {
      log(`[opencode-copresence] v2 ${shared ? "shared" : "private"} ready version=${version} session=${sessionId.slice(0, 12)} attach=${
        windows ? `opencode ${backend.attachArgs({ url, sessionId, cwd: opts.cwd }).join(" ")}` : attachScriptPath}`);
      relaunchPreviousAttach(opts.workDir, attachScriptPath, { log, warn, respawn: opts.tmuxRespawn, tmux: opts.tmuxRunner });
    } else {
      log(`[opencode-copresence] v2 private loopback ready (no initial model; session deferred) version=${version} url=${url}`);
    }

    const directory = resolve(opts.cwd);
    const USAGE_SNAPSHOT_BUDGET_MS = 2_000;
    const MODEL_CATALOG_CACHE_TTL_MS = 5 * 60_000;
    let usageModelCatalogCache: { body: unknown; fetchedAt: number } | null = null;
    const scopedRequest = (path: string, init: RequestInit = {}, timeoutMs = 5_000) => fetchOpenCodeJson(url, password, path, {
      ...init, redirect: "error", headers: { "x-opencode-directory": opencodeDirectoryHeader(directory) },
    }, timeoutMs);
    // Neither the profile nor a cached capability is process attestation. Check
    // the independent local policy + exact native/OS instance around each access.
    const variantRequest = async (path: string, init: RequestInit = {}) => {
      if (!session.isRunning || !await testIdentityCurrent()) throw Error("shared_variant_identity_refused");
      if (sharedTestBuild && init.method === "POST") {
        const before = await scopedRequest(`/api/session/${sessionId}`);
        if (!isV2SessionScope(before, sessionId, directory) || !await testIdentityCurrent()) throw Error("shared_variant_session_refused");
      }
      const result = await scopedRequest(path, init);
      if (!session.isRunning || !await testIdentityCurrent()) throw Error("shared_variant_identity_refused");
      return result;
    };
    const readVariantSelection = async () => {
      // `variantRequest` pins the TEST-BUILD identity (it throws on a stock server),
      // so the capability readback must use the plain scoped request there. Without
      // this split a stock node reports opencode_variant_config_capable=false even
      // when the catalog exposes variants for the current model.
      const read = variantTestBuild ? variantRequest : scopedRequest;
      const body = await read(`/api/session/${sessionId}`);
      if (!isV2SessionScope(body, sessionId, directory)) return undefined;
      const explicit = readV2ModelSelection(body);
      if (explicit) return explicit;
      // An empty newly-created native Session legitimately has no model yet.
      // Resolve ONLY the native directory default, never the profile hint, a
      // guessed first catalog row or a startup reconciliation/model mutation.
      if (!sharedTestBuild || body.data.model !== undefined) return undefined;
      const fallback = await scopedRequest("/api/model/default");
      if (!sameWorkspacePath(fallback?.location?.directory, directory)) return undefined;
      const selected = readV2ModelSelection({ data: { model: fallback.data } });
      return selected ? { ...selected, variant: selected.variant ?? "default" } : undefined;
    };
    const selectSessionModel = createV2SelectionController(directory, {
      isCurrent: () => session.isRunning,
      // V2 has no proven atomic gate shared with the human TUI. Never replace
      // this with a GET /active snapshot: it races the next provider turn.
      acquireIdleLease: async () => variantTestBuild && session.isRunning && await testIdentityCurrent()
        ? { release() {} } : "unsupported" as const,
      nativeDefaultReadback: variantTestBuild,
      readCatalog: () => variantRequest("/api/model"),
      readSession: async () => {
        const result = await variantRequest(`/api/session/${sessionId}`);
        if (!isV2SessionScope(result, sessionId, directory)) throw new Error("OpenCode v2 session scope mismatch");
        return result;
      },
      switchModel: async model => {
        try { await variantRequest(`/api/session/${sessionId}/model`, { method: "POST", body: JSON.stringify({ model }) }); }
        catch (error: any) { if (error?.status === 409) return "busy" as const; throw error; }
      },
    });
    let agentSwitching = false;
    // Turns accepted but not yet settled. A variant applies to the NEXT turn, so writing
    // it while a turn of ours is queued/running would silently change that turn.
    let inFlight = 0;
    let variantSwitching = false;
    /** 客户端 MODEL_SWITCH_DEADLINE_MS=45s；等待留给写入 + 回读 10s 余量。 */
    // 🔴 外层 withDeadlineMs 是 45s。如果内部等满 35s、SSE 下发又花了 10s 以上，
    //    外层会先判 timeout/unknown —— 那时连 rejected/busy 都发不出去（#4415 实测踩到）。
    //    所以内部预算必须明显小于外层：25s，留 20s 给写入 + 回读 + ack。
    const VARIANT_IDLE_WAIT_MS = 25_000;
    // #4415 —— 排队状态。原来这段代码**只引用不声明**（tsc TS2304），
    // 后果不是「日志少一行」而是走到忙路径时抛 ReferenceError。
    // undefined = 没有排队意图；null = 排队「清空档位」；字符串 = 排队某个档位。
    let queuedVariant: string | null | undefined;
    /** 排队写入的时间戳，给 TTL 判定用（0 = 没有排队）。 */
    let queuedVariantAt = 0;
    /** 本轮开始时间，只用于日志里的 turn_age_ms；没有轮次时为 null。 */
    let turnStartedAt: number | null = null;
    /** #6188 — Active node-owned turn bound to this session for Deploy Broker caller verification. */
    let activeBrokerTurn: { sessionId: string; userMessageId: string } | null = null;
    // submit() serializes network turns. A steer never changes broker ownership.
    let livePrompt: { id: string; sender?: string; steers: Set<string>; posting: boolean } | null = null;
    const brokerHook = opts.deployBrokerTurnHook;
    if (shared) {
      opts.onSharedServerReady?.({ sessionId, serverUrl: url, serverVersion: version, serverPid });
    }

    /** 轮询等待空闲：有上界、可被会话停止打断。返回 true 表示等到了。 */
    const waitUntilIdle = async (o: { isBusy: () => boolean; budgetMs: number }): Promise<boolean> => {
      const deadline = Date.now() + o.budgetMs;
      const step = 250;
      while (Date.now() < deadline) {
        if (!o.isBusy()) return true;
        await new Promise((r) => setTimeout(r, Math.min(step, Math.max(0, deadline - Date.now()))));
      }
      return !o.isBusy();
    };
    let deferredSessionOpening: Promise<string> | null = null;
    const createDeferredSession = async (target: { providerID: string; modelID: string }): Promise<string> => {
      if (sessionId) return sessionId;
      if (deferredSessionOpening) return await deferredSessionOpening;
      deferredSessionOpening = (async () => {
        const nextCreated = await fetchOpenCodeJson(url, password, "/api/session", {
          method: "POST",
          body: JSON.stringify({
            title: opts.title ?? "Agent Network shared TUI",
            location: { directory },
            model: { providerID: target.providerID, id: target.modelID },
          }),
        });
        const nextId = nextCreated?.data?.id;
        if (typeof nextId !== "string" || !/^ses_[A-Za-z0-9]+$/.test(nextId)) {
          throw new Error("OpenCode v2 POST /api/session returned an invalid session id");
        }
        if (!isWithinWorkspace(nextCreated?.data?.location?.directory, directory)) {
          throw new Error("OpenCode v2 session directory does not match the node workspace");
        }
        const requestedRef = `${target.providerID}/${target.modelID}`;
        const actualRef = openCodeV2SessionModelRef(nextCreated)
          ?? openCodeV2SessionModelRef(await fetchOpenCodeJson(url, password, `/api/session/${nextId}`, {}, 2_000));
        if (actualRef !== requestedRef) {
          throw new Error("OpenCode v2 session model did not match requested model");
        }
        sessionId = nextId;
        clearLaunchHealth = publishLaunchHealth(opts.workDir, sessionId, child!.pid!);
        if (!windows) {
          writeAttachScript(backend, attachScriptPath, opts.binary, opts.env, url, password, sessionId, opts.cwd, opts.workDir,
            opts.sharedServer?.passwordFile, {
              excludedEnvNames: opts.attachExcludedEnvNames,
              outerEnv: opts.attachOuterEnv,
            });
          attachScriptWritten = true;
        }
        log(`[opencode-copresence] v2 private session created lazily session=${sessionId.slice(0, 12)} model=${requestedRef}`);
        relaunchPreviousAttach(opts.workDir, attachScriptPath, { log, warn, respawn: opts.tmuxRespawn, tmux: opts.tmuxRunner });
        await opts.onDeferredSession?.(sessionId);
        return sessionId;
      })();
      try { return await deferredSessionOpening; }
      finally { deferredSessionOpening = null; }
    };
    // Only a fully vetted generation can start another recovery. Rapid deaths
    // after readiness share the same budget, including crashes while idle.
    let recovery: Promise<void> | undefined;
    let exhausted = false;
    const restartDelays = [250, 500, 1000];
    let attempts = 0;
    function supervise(current: NonNullable<typeof serve>) {
      const readyAt = Date.now();
      const restart = () => {
        if (closed || serve !== current) return;
        clearLaunchHealth();
        clearCatalogEndpoint();
        if (Date.now() - readyAt >= 60_000) attempts = 0;
        recovery = recover().finally(() => { recovery = undefined; });
      };
      if (current.exited()) restart();
      else current.proc.once("exit", restart);
    }
    async function recover() {
      while (!closed && attempts < restartDelays.length) {
        const delay = restartDelays[attempts++];
        warn(`[opencode-copresence] v2 serve restart ${attempts}/${restartDelays.length} in ${delay}ms`);
        await sleep(delay, undefined, { signal: closeAbort.signal }).catch(() => {});
        if (closed) return;
        try {
          await serve!.stop();
          if (closed) return;
          const next = startPrivateServe();
          serve = next;
          child = next.proc;
          const timeout = opts.startupTimeoutMs ?? 20_000;
          const info = await waitForV2Health(child, url, password, timeout);
          if (info.version !== version || (ownedTestBuild && !await isOwnedTestBuild({
            version, serverPid: info.pid, childPid: child.pid,
          }))) throw Error("unexpected OpenCode build");
          if (JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT ?? "{}").mcp?.servers?.commhub) {
            await waitForOpenCodeV2Commhub(url, password, timeout, () => !closed && !next.exited());
          }
          if (sessionId) await resumeV2Session({ sessionId, directory, request: scopedRequest });
          if (closed) return;
          if (next.exited()) throw Error("serve exited during recovery");
          if (sessionId) clearLaunchHealth = publishLaunchHealth(opts.workDir, sessionId, child.pid!);
          publishCatalog();
          supervise(next);
          log(`[opencode-copresence] v2 serve recovered session=${sessionId}`);
          return;
        } catch (error) {
          if (closed) return;
          warn(`[opencode-copresence] v2 restart failed: ${redact(String(error))}`);
        }
      }
      exhausted = true;
      warn("[opencode-copresence] v2 serve restart limit reached");
      await serve?.stop().catch(() => {});
    }

    let backgroundControlCache: ReturnType<typeof createSessionBackgroundControl> | undefined;
    const session: OpenCodeCopresenceSession = {
      url,
      get sessionId() { return sessionId; },
      ...(shared ? { sharedServerMeta: { url, version, pid: serverPid } } : {}),
      ...(shared ? { async forkSession(sourceSessionId: string): Promise<import("./v2-fork").V2ForkResult> {
        // Runtime guard only, not authorization or atomic Server generation pinning.
        if (!shared || !session.isRunning || !sessionId || sourceSessionId !== sessionId) {
          return { status: "rejected", reason: "scope" };
        }
        const result = await forkV2Session({ sourceSessionId, expectedDirectory: resolve(opts.cwd), request: (path, init = {}) =>
          fetchOpenCodeJson(url, password, path, { ...init, redirect: "error", headers: { "x-opencode-directory": opencodeDirectoryHeader(resolve(opts.cwd)) } }, 5_000) });
        return session.isRunning ? result : { status: "unknown", reason: "verification_failed" };
      } } : {}),
      attachScriptPath,
      get variantConfigCapable() { return Boolean(sessionId) && session.isRunning; },
      // Historical interface name: identified TEST-ONLY build, NOT Server ownership.
      get variantConfigTestOwned() { return variantTestBuild; },
      async variantConfigReadback() {
        if (!sessionId || !session.isRunning) return undefined;
        if (variantTestBuild && !await testIdentityCurrent()) return undefined;
        try {
          const selected = await readVariantSelection();
          if (!selected) return undefined;
          const start = performance.now();
          const catalog = await scopedRequest("/api/model");
          const age = performance.now() - start;
          if (!session.isRunning || !Number.isFinite(age) || age < 0 || age > 5000 || !catalogSupportsVariants(catalog, directory, selected)) return undefined;
          const final = await readVariantSelection();
          if (!session.isRunning || !equalV2ModelSelection(final, selected)) return undefined;
          return selected;
        } catch { return undefined; }
      },
      get isRunning() {
        if (exhausted) return false;
        // Keep the CLI from disposing this session and opening a second private serve.
        if (recovery) return !closed;
        return openCodeV2SessionAlive({
          closed,
          disconnectedAt: sharedDisconnectedAt,
          now: Date.now(),
          child: child ? { exitCode: child.exitCode, signalCode: child.signalCode } : null,
        });
      },
      async admissionState() {
        if (inFlight || recovery) return "busy";
        if (!sessionId) return session.isRunning ? "idle" : "unknown";
        const state = await v2Admission(sessionId, scopedRequest);
        return !session.isRunning ? "unknown" : inFlight ? "busy" : state;
      },
      get backgroundControl() {
        if (!sessionId) return undefined;
        backgroundControlCache ??= createSessionBackgroundControl({
          sessionId,
          directory: resolve(opts.cwd),
          isCurrent: () => session.isRunning,
          request: (path, init) => fetchOpenCodeSessionControlJson(url, password, path, init),
        });
        return backgroundControlCache;
      },
      /** V2 only —— 显式 steer：把新指令并入**正在跑的那一轮**。
       *  与 submit 的 delivery:"queue" 相反；只发不读（结果从那轮回复里出来）。 */
      async steer(prompt: string, sender: string) {
        const text = prompt.trim();
        if (!text) throw new Error("steer needs a non-empty instruction");
        const turn = livePrompt;
        if (recovery || !sessionId || !session.isRunning || !turn || !sender || turn.sender !== sender || turn.posting) return false;
        // A queued Hub prompt may still be waiting behind a human at the TUI.
        // Confirm the native turn and its most recent user entry before writing.
        const active = await scopedRequest("/api/session/active");
        if (active?.data?.[sessionId]?.type !== "running") return false;
        const page = await scopedRequest(`/api/session/${sessionId}/message?order=desc&limit=${HISTORY_PAGE_LIMIT}`);
        const owner = page?.data?.find((row: OpenCodeV2Entry) => row.type === "user" || row.type === "idle");
        if (owner?.type !== "user" || (owner.id !== turn.id && !turn.steers.has(owner.id))) return false;
        if (recovery || turn !== livePrompt || !session.isRunning || turn.posting) return false;
        turn.posting = true;
        try {
          const accepted = await scopedRequest(`/api/session/${sessionId}/prompt`, {
            method: "POST",
            body: JSON.stringify({ text, delivery: "steer" }),
          }, 15_000);
          const id = accepted?.data?.id;
          if (typeof id !== "string" || !/^msg_[A-Za-z0-9]+$/.test(id)) {
            throw new Error("OpenCode v2 steer returned no message id");
          }
          if (turn !== livePrompt) return false;
          turn.steers.add(id);
          return true;
        } finally {
          turn.posting = false;
        }
      },
      async selectedModel() {
        if (!sessionId || !session.isRunning) return undefined;
        const body = await fetchOpenCodeJson(url, password, `/api/session/${sessionId}`, {}, 2_000);
        return openCodeV2SessionModelRef(body);
      },
      async selectedSessionModel(targetSessionId) {
        if (!sessionId || !session.isRunning || targetSessionId !== sessionId) return undefined;
        if (variantTestBuild) return readVariantSelection();
        const body = await scopedRequest(`/api/session/${sessionId}`);
        if (!session.isRunning || !isV2SessionScope(body, sessionId, directory)) return undefined;
        return readV2ModelSelection(body);
      },
      selectSessionModel(targetSessionId, model) {
        if (!sessionId || targetSessionId !== sessionId) return Promise.resolve({ status: "rejected", reason: "scope" });
        return selectSessionModel(model);
      },
      // Agent（Build）选择：POST /api/session/<ses_>/agent 实测 204，且 GET 回读
      // 真的变成新值。代价是这里必须自己回读——204 本身不代表任何事
      // （PATCH /api/session/{id} 也对未知字段回 204 却什么都不做）。
      async selectedSessionAgent(targetSessionId) {
        if (!sessionId || !session.isRunning || targetSessionId !== sessionId) return undefined;
        const body = await scopedRequest(`/api/session/${sessionId}`);
        if (!session.isRunning || !isV2SessionScope(body, sessionId, directory)) return undefined;
        const data = (body as any)?.data ?? body;
        const agent = (data as any)?.agent;
        return typeof agent === "string" && agent.length > 0 ? agent : undefined;
      },
      async selectSessionAgent(targetSessionId, agent) {
        if (!sessionId || targetSessionId !== sessionId || !session.isRunning) return { status: "rejected", reason: "scope" } as const;
        if (typeof agent !== "string" || agent.length === 0) return { status: "rejected", reason: "invalid" } as const;
        if (agentSwitching) return { status: "rejected", reason: "concurrent" } as const;
        agentSwitching = true;
        try {
          try {
            await scopedRequest(`/api/session/${sessionId}/agent`, {
              method: "POST",
              body: JSON.stringify({ agent }),
            });
          } catch (error: any) {
            if (error?.status === 409) return { status: "rejected", reason: "busy" } as const;
            throw error;
          }
          const after = await scopedRequest(`/api/session/${sessionId}`);
          if (!session.isRunning || !isV2SessionScope(after, sessionId, directory)) return { status: "unknown" } as const;
          const data = (after as any)?.data ?? after;
          return data?.agent === agent ? { status: "applied", agent } as const : { status: "unknown" } as const;
        } finally {
          agentSwitching = false;
        }
      },
      // #3952 / #6047 —— 会话累计用量、费用与当前上下文窗口快照（严格 2s 总限时，旁路失败静默降级）。
      // 调用方负责将累计 tokens/cost 转成增量后再上报，避免历史总量重复记账。
      async usageSnapshot() {
        if (!sessionId || !session.isRunning) return undefined;
        const deadline = Date.now() + USAGE_SNAPSHOT_BUDGET_MS;
        const remaining = () => Math.max(0, deadline - Date.now());
        try {
          const sessionBody = await scopedRequest(`/api/session/${sessionId}`, {}, remaining());
          if (!session.isRunning) return undefined;
          const budgetLeft = remaining();
          let messagesDescBody: unknown;
          let modelCatalogBody: unknown = usageModelCatalogCache && (Date.now() - usageModelCatalogCache.fetchedAt < MODEL_CATALOG_CACHE_TTL_MS)
            ? usageModelCatalogCache.body
            : undefined;
          if (budgetLeft > 50) {
            const needCatalog = modelCatalogBody === undefined;
            const [msgRes, catRes] = await Promise.all([
              scopedRequest(`/api/session/${sessionId}/message?order=desc&limit=20`, {}, budgetLeft).catch(() => undefined),
              needCatalog ? scopedRequest("/api/model", {}, budgetLeft).catch(() => undefined) : Promise.resolve(modelCatalogBody),
            ]);
            messagesDescBody = msgRes;
            if (needCatalog && catRes !== undefined) {
              usageModelCatalogCache = { body: catRes, fetchedAt: Date.now() };
              modelCatalogBody = catRes;
            }
          }
          return buildOpenCodeV2UsageSnapshot({
            sessionBody,
            messagesDescBody,
            modelCatalogBody,
            nowIso: new Date().toISOString(),
          });
        } catch {
          return undefined;
        }
      },
      /** Thinking-level write for stock (non-test) builds.
       *
       * Narrower than the test-build controller on purpose: it refuses while any of OUR
       * turns is queued/running (the variant would apply to that turn), writes the whole
       * model ref because the server replaces it, and always reads back — a mismatch
       * throws instead of acking success.
       *
       * Known limit (documented, not hidden): OpenCode exposes no session busy flag, so a
       * human turn started in the TUI at the same moment is not detectable here. The write
       * is therefore best-effort, not a proven-atomic switch.
       */
      async setSelectedModelAndVariant(modelRef: string, variant: string | null) {
        return session.setSelectedVariant!(variant, modelRef);
      },
      async setSelectedVariant(variant: string | null, modelRef?: string) {
        if (recovery || !session.isRunning) throw new Error("OpenCode copresence server is not running");
        if (variantSwitching) throw new Error("variant_busy (concurrent selection)");
        const target = modelRef === undefined ? undefined : parseModelRef(modelRef);
        if (modelRef !== undefined && (!target || modelRef !== `${target.providerID}/${target.modelID}` || modelRef.includes("#"))) throw new Error("variant_invalid model reference");
        if (variant !== null && (typeof variant !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(variant))) throw new Error("variant_invalid depth");
        variantSwitching = true;
        try {
          if (inFlight > 0) {
            // #4415: bounded wait within the client's 45s deadline. A depth-only
            // request may queue after timeout, but its ack must still say busy.
            const idle = await waitUntilIdle({
              isBusy: () => inFlight > 0 || !session.isRunning,
              budgetMs: VARIANT_IDLE_WAIT_MS,
            });
            if (!idle) {
              // Never queue just the depth of a combined request: that would apply
              // it to the old model. The caller receives busy, not false success.
              if (modelRef !== undefined) throw new Error(`variant_busy (combined selection, in_flight=${inFlight})`);
              queuedVariant = variant === "default" ? null : variant;
              queuedVariantAt = Date.now();
              log(`[variant] queued ${JSON.stringify(queuedVariant)} (in_flight=${inFlight}, turn_age_ms=${turnStartedAt ? Date.now() - turnStartedAt : -1})`);
              // Preserve the rejection evidence in the Hub ack, not only logs.
              throw new Error(`variant_busy (in_flight=${inFlight}, turn_age_ms=${turnStartedAt ? Date.now() - turnStartedAt : -1})`);
            }
          }
          if (!sessionId) {
            if (!target) throw new Error("OpenCode v2 session model is not configured");
            await createDeferredSession(target);
          }
          const body = await scopedRequest(`/api/session/${sessionId}`);
          if (!session.isRunning || !isV2SessionScope(body, sessionId, directory)) throw new Error("OpenCode v2 session scope unavailable");
          const current = readV2ModelSelection(body);
          if (!current) throw new Error("OpenCode v2 session scope unavailable");
          const model = { providerID: target?.providerID ?? current.providerID, id: target?.modelID ?? current.id,
            ...(variant === null || variant === "default" ? {} : { variant }) };
          if (modelRef !== undefined) {
            const catalog = await scopedRequest("/api/model");
            if (!catalogAllowsSelection(catalog, directory, model)) throw new Error("variant_catalog selection not listed");
            if (!session.isRunning || inFlight > 0) throw new Error("variant_busy (turn started during validation)");
            // Supersede an older queued depth only after this combined request is
            // admitted; otherwise it could undo the selection after the next turn.
            queuedVariant = undefined;
            queuedVariantAt = 0;
          }
          await fetchOpenCodeJson(url, password, `/api/session/${sessionId}/model`, {
            method: "POST", body: JSON.stringify({ model }),
          }, 10_000);
          const updated = await scopedRequest(`/api/session/${sessionId}`);
          const after = readV2ModelSelection(updated);
          const wanted = model.variant ?? "default";
          if (!session.isRunning || !isV2SessionScope(updated, sessionId, directory) || !after || after.providerID !== model.providerID || after.id !== model.id) throw new Error("OpenCode v2 session model/variant outcome unknown");
          if ((after.variant ?? "default") !== wanted) throw new Error("model_applied_variant_readback_mismatch");
          return after;
        } finally { variantSwitching = false; }
      },
      async setSelectedModel(modelRef: string) {
        if (recovery || !session.isRunning) throw new Error("OpenCode copresence server is not running");
        const parsed = parseModelRef(modelRef);
        if (!parsed || modelRef !== `${parsed.providerID}/${parsed.modelID}`) {
          throw new Error("OpenCode model must use provider/model form");
        }
        if (!sessionId) {
          await createDeferredSession(parsed);
          return;
        }
        if (variantTestBuild) {
          const current = await session.selectedSessionModel!(sessionId);
          if (!current) throw new Error("OpenCode v2 session scope unavailable");
          const target = { providerID: parsed.providerID, id: parsed.modelID,
            ...(current.variant === undefined || current.variant === "default" ? {} : { variant: current.variant }) };
          const outcome = await selectSessionModel(target);
          if (outcome.status !== "applied") throw new Error(`OpenCode v2 scoped model switch ${outcome.status}`);
          return;
        }
        await fetchOpenCodeJson(url, password, `/api/session/${sessionId}/model`, {
          method: "POST",
          body: JSON.stringify({ model: { providerID: parsed.providerID, id: parsed.modelID } }),
        }, 10_000);
        const updated = await fetchOpenCodeJson(url, password, `/api/session/${sessionId}`, {}, 2_000);
        if (openCodeV2SessionModelRef(updated) !== modelRef) {
          throw new Error("OpenCode v2 session model did not change");
        }
      },
      async notify(message: string, _timeoutMs?: number, sender?: string) {
        if (recovery || !session.isRunning) throw new Error("OpenCode copresence server is not running");
        // V2 has no TUI toast route. Logging (and resolving, so the message is
        // acked instead of retried forever) is the preview behaviour.
        if (!notifyWarned) {
          notifyWarned = true;
          warn("[opencode-copresence] v2 preview: OpenCode 2 has no TUI notification channel; informational messages are logged, not shown in the TUI");
        }
        const visibleSender = normalizeNoticeSender(sender);
        log(`[opencode-copresence] v2 message (not shown in TUI)${visibleSender ? ` from ${visibleSender}` : ""}: ${message.slice(0, 200)}`);
      },
      submit(prompt, timeoutMs = OPENCODE_DEFAULT_TASK_TIMEOUT_MS, sender, evidence) {
        const operation = queue.then(async () => {
          if (recovery) await recovery;
          if (recovery || !session.isRunning) throw new Error("OpenCode copresence server is not running");
          if (!sessionId) throw new OpenCodeModelNotConfiguredError();
          const budgetMs = timeoutMs > 0 ? timeoutMs : 0;
          const admissionMs = admissionBudgetFor(budgetMs, resolveAdmissionCapMs({
            env: opts.env.OPENCODE_ADMISSION_CAP_MS ?? process.env.OPENCODE_ADMISSION_CAP_MS,
          }));
          // Capacity backoff adds its wait back onto this deadline. The sleep
          // sits outside the poll, so it is not a #651-style reply timeout
          // and does not cancel the shared session.
          const window = v2ProgressWindow(budgetMs);
          let capacityRetries = 0;
          const visibleSender = normalizeNoticeSender(sender);
          const visiblePrompt = visibleSender ? `[来自 ${visibleSender}] ${prompt}` : prompt;
          const liveTracker = evidence?.onLiveEvent || budgetMs > 0
            ? createOpenCodeLiveStreamTracker({ sessionId, onEvent(event) {
                window.progress();
                evidence?.onLiveEvent?.(event);
              } })
            : null;
          // "queue", never the default "steer": a human turn in progress
          // finishes first and our prompt starts its own segment.
          capacityAttempts: for (;;) {
          const origin = serve;
          const interrupted = () => !!origin && (origin !== serve || origin.exited());
          const failure = (reason: string) => new Error(
            `OpenCode v2 serve exited while the network turn was pending: ${origin?.details()}; ${reason}; prompt not replayed`,
          );
          const needSseTap = Boolean(liveTracker || brokerHook);
          const sseAbort = needSseTap ? new AbortController() : null;
          let preSubmitEvents: unknown[] | null = liveTracker ? [] : null;
          if (needSseTap && sseAbort) {
            void startOpenCodeSseTap({
              url,
              password,
              directory,
              paths: ["/api/event", "/event"],
              onEvent: (raw) => {
                brokerHook?.onSseEvent(raw);
                if (liveTracker) {
                  if (preSubmitEvents) {
                    if (preSubmitEvents.length < 64) preSubmitEvents.push(raw);
                  } else {
                    liveTracker.ingestSseEvent(raw);
                  }
                }
              },
              signal: sseAbort.signal,
            });
            if (brokerHook) {
              await brokerHook.waitForSseReady(250);
            }
          }
          try {
          if (interrupted()) throw failure("prompt not submitted");
          const accepted = await fetchOpenCodeJson(url, password, `/api/session/${sessionId}/prompt`, {
            method: "POST",
            body: JSON.stringify({ text: visiblePrompt, delivery: "queue" }),
          }, 30_000).catch(error => {
            if (interrupted()) throw failure("submission status unknown");
            throw error;
          });
          const messageId = accepted?.data?.id;
          if (typeof messageId !== "string" || !/^msg_[A-Za-z0-9]+$/.test(messageId)) {
            throw new Error("OpenCode v2 prompt returned no message id");
          }
          const turn = { id: messageId, sender, steers: new Set<string>(), posting: false };
          livePrompt = turn;
          activeBrokerTurn = { sessionId, userMessageId: messageId };
          brokerHook?.onTurnStart(activeBrokerTurn);
          if (liveTracker) {
            liveTracker.beginTurn(messageId);
            const buffered = preSubmitEvents ?? [];
            preSubmitEvents = null;
            for (const raw of buffered) liveTracker.ingestSseEvent(raw);
          }
          evidence?.onSubmitted?.();
          let delivered = false;
          // #4481 —— 记下「见过什么」，三种原因才分得开：
          //   见过在队列里 → 后来不见了 = 真没跑；从没见过 = 提交就没落到队列；
          //   见过在历史里 = 其实跑过（只是 correlator 的分页窗口没找到）。
          let everQueued = false;
          let misses = 0;
          let readFailures = 0;
          const submittedAt = Date.now();
          // #6299: a local TUI turn can start between the idle check and POST.
          // Only the queued message is removable. Never interrupt the session.
          let queueDeadline = admissionMs > 0 ? submittedAt + admissionMs : Infinity;
          const withdraw = () => fetchOpenCodeJson(url, password, `/api/session/${sessionId}/inbox/${messageId}`, {
            method: "DELETE",
          }, 5_000).then(() => true, () => false);
          while (window.pending() || interrupted()) {
            if (interrupted()) {
              if (recovery) await recovery;
              if (closed || !session.isRunning) throw failure("recovery unavailable or restart limit reached");
              const read = await readEntriesWithHistorySlice(url, password, sessionId, messageId, Date.now() + 10_000)
                .catch(() => { throw failure("history unavailable; verify before retry"); });
              if (read.truncated) throw failure("history incomplete; verify before retry");
              const rows = read.after;
              if (rows) {
                if (!delivered) evidence?.onConsumed?.();
                const verdict = openCodeV2TurnVerdict(afterOwnedSteers(rows, turn.steers));
                if (turn.posting) throw failure("steer status unknown; verify before retry");
                if (verdict.state === "done" && verdict.assistants.length) {
                  // Do not enter the capacity retry path during recovery.
                  try {
                    const outcome = openCodeV2Outcome(verdict, messageId);
                    return { replyText: outcome.replyText, stdout: JSON.stringify(rows) };
                  } catch (error) {
                    if (error instanceof Error) error.message = failure(redact(error.message)).message;
                    throw error;
                  }
                }
                if (rows.some(entry => entry.type === "assistant" && entry.content?.some(part => isOpencodeSideEffectPart(part?.type)))) {
                  throw failure("partial tool execution; verify side effects before retry");
                }
              } else if (await inboxHas(url, password, sessionId, messageId).catch(() => true)) {
                throw failure("prompt may still be queued; verify before retry");
              }
              throw failure(`messageId=${messageId} incomplete; safe to retry after checking for partial side effects`);
            }
            if (!session.isRunning) throw new Error("OpenCode v2 serve exited while the network turn was pending");
            let after: OpenCodeV2Entry[] | null = null;
            let historySlice: OpenCodeV2Entry[] | null = null;
            let historyReadOk = false;
            try {
              const read = await readEntriesWithHistorySlice(url, password, sessionId, messageId, queueDeadline);
              after = read.after;
              historySlice = read.historySlice;
              historyReadOk = !read.truncated;
              readFailures = 0;
            } catch (error: any) {
              readFailures += 1;
              // A busy serve fails every read; one line per failure flooded the log every ~10 s.
              if (readFailures === 1 || readFailures % 10 === 0) {
                warn(`[opencode-copresence] v2 history read failed (will retry, #${readFailures}): ${error?.message ?? error}`);
              }
            }
            if (interrupted()) continue;
            if (historySlice) {
              // Feed the real chronological history slice (never synthesize a
              // fake user anchor): while still queued this poisons observed
              // human TUI message IDs without activating our turn; once our
              // real user entry lands it activates at the real anchor.
              liveTracker?.ingestV2EntriesAfter(historySlice);
            }
            if (after) {
              misses = 0;
              if (!delivered) {
                delivered = true;
                queueDeadline = Infinity;
                evidence?.onConsumed?.();
              }
              const verdict = openCodeV2TurnVerdict(afterOwnedSteers(after, turn.steers));
              if (verdict.state === "pending") window.history(after.length);
              // The history read can observe a user entry before its POST returns its ID.
              if (verdict.state === "done" && !turn.posting) {
                try {
                  const outcome = openCodeV2Outcome(verdict, messageId);
                  return { replyText: outcome.replyText, stdout: JSON.stringify(after) };
                } catch (error: any) {
                  if (error instanceof OpenCodeProviderError) {
                    // Replaying just the original prompt would lose the corrected request.
                    if (turn.steers.size) throw error;
                    const toolsRan = verdict.assistants.some((entry) =>
                      (entry.content ?? []).some((part) => isOpencodeSideEffectPart(part?.type)),
                    );
                    const decision = capacityRetryDecision(
                      capacityRetries,
                      `${error.upstreamName}: ${error.upstreamMessage}`,
                      toolsRan,
                    );
                    if (decision.action === "retry") {
                      capacityRetries += 1;
                      window.retry(decision.waitMs);
                      warn(`[opencode-copresence] model at capacity; retry ${decision.attempt}/${CAPACITY_RETRY_LIMIT} in ${decision.waitMs}ms; same model, reply deadline extended`);
                      await pauseForCapacityRetry(decision, {
                        sleep: evidence?.capacityRetrySleep,
                        onRetry: evidence?.onCapacityRetry,
                      });
                      if (interrupted()) throw failure("capacity retry cancelled");
                      continue capacityAttempts;
                    }
                    warn(`[opencode-copresence] provider error for this turn: ${error.upstreamName}: ${error.upstreamMessage}`);
                    if (decision.action === "exhaust" || decision.action === "side_effect") {
                      throw new OpenCodeProviderError(
                        {
                          name: error.upstreamName,
                          message: decision.action === "exhaust"
                            ? CAPACITY_RETRY_EXHAUSTED_TEXT
                            : CAPACITY_RETRY_SIDE_EFFECT_TEXT,
                        },
                        error.partialReplyText,
                      );
                    }
                  } else if (error?.ownershipReason) {
                    warn(`[opencode-copresence] reply ownership refused: ${error.ownershipReason}`);
                  }
                  throw error;
                }
              }
            } else if (!delivered) {
              let queued = true;
              let known = false;
              try {
                queued = await inboxHas(url, password, sessionId, messageId);
                known = true;
              } catch {}
              if (interrupted()) continue;
              // 只有**确认读到**才算「见过」；读失败仍然保守当作还在队列（不改原有行为）。
              if (known && queued) everQueued = true;
              if (Date.now() >= queueDeadline) {
                // A prompt can leave the inbox between GET and DELETE. Only a
                // confirmed withdrawal proves it will not run. Otherwise keep
                // looking for its reply under the existing progress deadline.
                queueDeadline = known ? Infinity : Date.now() + POLL_INTERVAL_MS;
                if (known && queued) {
                  if (await withdraw()) throw new OpenCodeCopresenceTimeoutError("admission", admissionMs);
                  warn("[opencode-copresence] queue withdrawal unconfirmed; continuing to watch the original prompt");
                }
                // The history scan may have stopped mid-page at the deadline.
                // It cannot count as a second absence of this message.
                misses = 0;
              }
              if (!historyReadOk) {
                // #3806 — 读历史失败（serve 忙）或分页被截断，不能证明消息不在历史里，严禁累计 miss。
                misses = 0;
              } else if (!queued) {
                // Delivered between the two reads, or removed. Two misses in
                // a row (a full poll apart) means it may have left the queue unrun.
                misses += 1;
                if (misses >= 2) {
                  // #3806 — 抛错前脱离 queueDeadline 补一次独立终检（历史 + 队列），吃掉出队落盘竞态。
                  let finalAfter: OpenCodeV2Entry[] | null = null;
                  let finalReadOk = false;
                  try {
                    const finalRead = await readEntriesWithHistorySlice(url, password, sessionId, messageId);
                    finalAfter = finalRead.after;
                    finalReadOk = !finalRead.truncated;
                    if (finalRead.historySlice.length) liveTracker?.ingestV2EntriesAfter(finalRead.historySlice);
                  } catch {
                    finalReadOk = false;
                  }
                  if (finalAfter) {
                    misses = 0;
                    delivered = true;
                    queueDeadline = Infinity;
                    evidence?.onConsumed?.();
                    continue;
                  }
                  let finalQueued = true;
                  if (finalReadOk) {
                    try {
                      finalQueued = await inboxHas(url, password, sessionId, messageId);
                      if (finalQueued) everQueued = true;
                    } catch {
                      finalQueued = true;
                    }
                  }
                  if (!finalReadOk || finalQueued) {
                    misses = 0;
                  } else {
                    // 终检仍未见：挂有界 10min 迟到结果观察（不传 interruptStalled / onArmed）。
                    if (evidence?.onLateReply) {
                      void watchLateReply({
                        threadId: sessionId,
                        turnId: messageId,
                        capMs: queueMissLateReplyCapMs(opts.env),
                        signal: closeAbort.signal,
                        readEntries: async () => {
                          const rows = await readEntriesAfter(url, password, sessionId, messageId).catch(() => null);
                          return rows && afterOwnedSteers(rows, turn.steers);
                        },
                        isRunning: () => session.isRunning,
                        onLateReply: evidence.onLateReply,
                        log: warn,
                      });
                    }
                    // #4481 —— 文案不再把原因单向猜成「被 TUI 移除」：
                    // 判据 + 会话/消息 id 一起带出去，Hub 的 last_update 上能直接分流。
                    throw new Error(queueMissVerdict({
                      sessionId, messageId, misses,
                      waitedMs: Date.now() - submittedAt,
                      everDelivered: delivered, everQueued,
                    }).message);
                  }
                }
              } else {
                misses = 0;
              }
            }
            const delay = Math.min(historyPollDelayMs(readFailures), queueDeadline - Date.now());
            if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          }
          if (!delivered) {
            // Still queued behind a (human) turn: withdraw it so it can never
            // run later with no one waiting for the answer.
            const withdrawn = await withdraw();
            warn(`[opencode-copresence] task deadline ${budgetMs}ms reached before delivery; ${withdrawn ? "withdrawn from the queue" : "withdraw FAILED — it may still run"}`);
            throw new OpenCodeCopresenceTimeoutError(withdrawn ? "admission" : "reply", budgetMs);
          }
          warn(`[opencode-copresence] task deadline ${budgetMs}ms reached; the turn continues in the TUI session`);
          // #3071 —— 这一轮还在跑，别把结果丢掉：把「等结果」留在后台。
          // 不 await：调用方要立刻拿到超时结论（Hub 侧任务要终结），
          // 补发走旁路，失败只写日志，绝不阻塞收件循环。
          if (evidence?.onLateReply) {
            void watchLateReply({
              threadId: sessionId,
              turnId: messageId,
              signal: closeAbort.signal,
              onArmed: evidence?.onLateReplyArmed
                ? () => evidence.onLateReplyArmed!({ threadId: sessionId, turnId: messageId })
                : undefined,
              readEntries: async () => {
                const rows = await readEntriesAfter(url, password, sessionId, messageId).catch(() => null);
                return rows && afterOwnedSteers(rows, turn.steers);
              },
              isRunning: () => session.isRunning,
              // OpenCode 2.x: POST /api/session/:id/interrupt → {interrupted:true}
              // (the V1 /session/:id/abort route does not exist on V2).
              interruptStalled: () => fetchOpenCodeJson(url, password, `/api/session/${sessionId}/interrupt`, {
                method: "POST", body: "{}",
              }, 5_000).then((r: any) => r?.interrupted === true, () => false),
              onLateReply: evidence.onLateReply,
              log: warn,
            });
          }
          throw new OpenCodeCopresenceTimeoutError("reply", budgetMs);
          } finally {
            livePrompt = null;
            if (activeBrokerTurn) {
              const ended = activeBrokerTurn;
              activeBrokerTurn = null;
              brokerHook?.onTurnEnd(ended);
            }
            preSubmitEvents = null;
            sseAbort?.abort();
            liveTracker?.reset();
          }
          }
        });
        inFlight += 1;
        if (turnStartedAt === null) turnStartedAt = Date.now();
        const observed = operation.catch((error: any) => {
          if (shared && /ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET|EPIPE/.test(error?.message ?? "")) {
            sharedDisconnectedAt = Date.now();
          }
          throw error;
        });
        queue = observed.then(() => undefined, () => undefined);
        void observed.finally(() => {
          inFlight = Math.max(0, inFlight - 1);
          // 这一轮结束了：如果期间用户点过档位，就在这里应用一次；只在**恰好归零**时做。
          if (inFlight === 0) turnStartedAt = null;
          if (inFlight === 0 && queuedVariant !== undefined) {
            const pending = queuedVariant;
            const queuedAt = queuedVariantAt;
            queuedVariant = undefined;
            // 判据抽在 queued-variant.ts（纯函数、有单测）：这一轮**恰好归零**且未过期才应用。
            if (shouldApplyQueuedVariant({ hasQueued: true, inFlight, queuedAt, now: Date.now() })) {
              log(`[variant] applying queued ${JSON.stringify(pending)} after ${Math.round((Date.now() - queuedAt) / 1000)}s`);
              // setSelectedVariant 在接口上是可选的（并非每个运行时都提供写入器）。
              // 直接调用会得到 TS2722，而且真到这一步会抛 TypeError —— 排队了却崩在应用处，
              // 比不排队更糟：用户以为切了。所以先确认存在，不存在就如实降级。
              const applyVariant = session.setSelectedVariant?.bind(session);
              if (!applyVariant) {
                warn('[variant] queued apply skipped: this runtime exposes no variant writer');
              } else {
                void applyVariant(pending).then(
                  (applied) => log(`[variant] queued applied -> ${JSON.stringify(applied)}`),
                  (error) => warn(`[variant] queued apply failed: ${String((error as any)?.message ?? error)}`),
                );
              }
            } else {
              warn(`[variant] queued apply dropped after ${Math.round((Date.now() - queuedAt) / 1000)}s (ttl ${QUEUED_VARIANT_TTL_MS / 60000}min)`);
            }
          }
        }).catch(() => {});
        return observed;
      },
      async close(mode?: { restart?: boolean }) {
        if (closed) return;
        closed = true;
        closeAbort.abort();
        if (activeBrokerTurn) {
          const ended = activeBrokerTurn;
          activeBrokerTurn = null;
          brokerHook?.onTurnEnd(ended);
        }
        clearLaunchHealth();
        clearCatalogEndpoint();
        bridgeClaim?.release();
        stopRecordedAttach(opts.workDir, { restart: mode?.restart === true, log, warn, tmux: opts.tmuxRunner });
        rmSync(attachScriptPath, { force: true });
        await serve?.stop();
      },
    };
    if (serve) supervise(serve);
    return session;
  } catch (error) {
    clearLaunchHealth();
    if (catalogEndpointWritten) clearCatalogEndpoint();
    if (attachScriptWritten) rmSync(attachScriptPath, { force: true });
    if (serve?.exited() && error instanceof Error) error.message += `: ${serve.details()}`;
    await serve?.stop().catch(() => {});
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      startupOutput: serve?.startupOutput() ?? "",
    });
  }
}
