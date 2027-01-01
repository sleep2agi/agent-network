import { grokImagePrompt, type GrokImageInput } from "../readable-attachment-prompt";
import { acpFileCapabilities, type AcpPermissionPolicy } from "../acp-runner/permission-policy";
import { setActiveAcpTurn, clearActiveAcpTurn, cancelActiveAcpTurn, type ActiveAcpTurn } from "../acp-runner/active-turn";
import { attachAcpUserReplyText } from "../acp-runner/user-error";
import { acpPromptStopReason } from "../user-stopped-turn";
import { GrokAcpClient, grokAgentStdioArgs } from "./client";
import {
  AcpWarmSessionClosedError,
  computeAcpWarmContextKey,
  stripVolatileAcpWarmEnv,
  VOLATILE_ACP_WARM_ENV_KEYS,
  type AcpWarmMissReason,
  type AcpWarmSessionManager,
} from "./warm-session";
import { newGrokTurnState, reduceGrokAcpNotification } from "./events";
import type { GrokAcpNotification, GrokTurnState } from "./events";
import {
  mergeGrokCatalogSnapshots,
  parseGrokAcpCatalog,
  type GrokCatalogSnapshot,
} from "./grok-catalog";
import {
  buildGrokTurnOkQuotaSignal,
  classifyGrokBalanceError,
  extractGrokPromptUsage,
  probeGrokAcpBilling,
  type GrokQuotaSnapshot,
  type GrokTurnUsageResult,
} from "./grok-usage-quota";
import {
  CAPACITY_RETRY_EXHAUSTED_TEXT,
  CAPACITY_RETRY_SIDE_EFFECT_TEXT,
  capacityRetryDecision,
  pauseForCapacityRetry,
} from "../capacity-retry";
import { filterAcpExplicitEnv, projectAcpInheritedEnv } from "../acp-runner/child-env";

// #204 — ACP `session/new` / `session/load` accepts an mcpServers list. Empty
// list lets Grok CLI fall back to reading `<cwd>/.mcp.json`, which is the
// Vincent 5月28日 UAT bug source (file written once with `COMMHUB_ALIAS=<old>`
// then never refreshed, so every subsequent grok-build-acp node attributes
// outbound send_task as the *old* node). Caller now injects an explicit
// commhub entry per-session, sourced from the current node's identity, so
// stale-file env can't leak in.
//
// preview.3 schema correction (#204 regression): McpServer is an untagged
// serde enum with three variants — Stdio / Http / Sse. The Stdio variant
// has NO `type` discriminator field and uses `env: [{name,value}]` (array
// of EnvVariable, not key→value object). preview.2 wrongly used the
// .mcp.json file format shape (with `type: "stdio"` + object env), which
// failed Grok's serde untagged-enum validation with `-32602 Invalid params
// / data did not match any variant of untagged enum McpServer`. Schema
// reference: @zed-industries/agent-client-protocol@0.4.5
// schema/schema.json → $defs.McpServer.anyOf[Stdio].
export interface AcpEnvVariable {
  name: string;
  value: string;
}
export interface AcpHttpHeader {
  name: string;
  value: string;
}
// #204 preview.6 — supports both Stdio and Http McpServer variants per the
// ACP McpServer untagged enum (schema/schema.json $defs.McpServer.anyOf).
// Stdio path is left in place for `.mcp.json`-like setups; the preferred
// preview.6 transport is **Http**, which avoids spawning a subprocess
// entirely (no bun / node-server.js / framing-mismatch class of bugs that
// preview.2 → preview.5 chain ran into) and lets commhub-server's `/mcp`
// endpoint derive `from_session` directly from the ntok's tokenName
// (server/src/index.ts:446 — `node:<alias>` → callerAlias, the d1d867e
// 通信牛 hub-side bind that #194/#203/#204 all built on).
export type AcpMcpServerEntry =
  | {
      // Stdio variant (legacy, kept for completeness/fallback)
      name: string;
      command: string;
      args: string[];
      env: AcpEnvVariable[];
    }
  | {
      // Http variant — `type` discriminator IS required for Http/Sse per
      // schema (because url+headers field set is shared between them).
      type: "http";
      name: string;
      url: string;
      headers: AcpHttpHeader[];
    };

export type GrokSwitchAxis = "model" | "reasoning_effort";
export interface GrokSwitchReceipt {
  desired: string;
  status: "desired" | "accepted" | "confirmed" | "unconfirmed" | "unsupported";
  accepted: boolean;
  rpc_code?: number;
}

// A warm hit may reuse evidence only from this exact ACP child.
const imageClients = new WeakSet<GrokAcpClient>();
const evidence = new WeakMap<GrokAcpClient, Partial<Record<GrokSwitchAxis, GrokSwitchReceipt>>>();
function receipt(client: GrokAcpClient, opts: GrokAcpTurnOptions, axis: GrokSwitchAxis, value: GrokSwitchReceipt) {
  if ((opts.runtimeLabel ?? "grok") !== "grok") return;
  evidence.set(client, { ...evidence.get(client), [axis]: value });
  try { opts.onSwitch?.(axis, { ...value }); } catch { /* diagnostics cannot trigger a retry */ }
}

export interface GrokAcpTurnOptions {
  onSwitch?: (axis: GrokSwitchAxis, value: GrokSwitchReceipt) => void;
  permissions?: AcpPermissionPolicy;
  prompt: string;
  images?: readonly GrokImageInput[];
  cwd?: string;
  sessionId?: string;
  /**
   * #1958 — model id the node is configured for. Passed as `grok agent -m
   * <model> stdio` AND applied with `session/set_model` after session/new |
   * session/load (the flag alone only sets the CLI-level model; a resumed
   * session keeps its own). The agent's readback must equal this id or the
   * turn fails closed before any prompt is sent. Undefined = agent default.
   */
  model?: string;
  /** ACP 子进程的可执行文件（默认 grok）；agy 传 agy。 */
  binary?: string;
  /** ACP 子进程的 argv（默认 `grok agent stdio`）；agy 传 ["acp"]。 */
  argv?: string[];
  /** Node state dir for registering owned per-turn ACP child PID (SIGKILL orphan reclamation). */
  nodeDir?: string;
  /** Explicit `ANET_MANAGED_*` ownership markers for the spawned ACP child process. */
  managedChildEnv?: Record<string, string>;
  /** Optional warning sink for managed-child persistence diagnostics. */
  warn?: (msg: string) => void;
  /**
   * 运行时标签，只用于错误文案（`grok` / `antigravity`）。默认 `grok`；
   * agy 这条链必须传 `antigravity`，否则报错会把人指向 `~/.grok/sessions/`
   * 和 `flags.grokAcpTimeoutMs`，对 agy 节点完全不适用。
   */
  runtimeLabel?: string;
  /**
   * 是否强制 `session/set_model` 读回等于配置模型（grok 需要，#1958）。
   * agy 目前没有验证过的 set_model 语义，接的时候传 false，按 argv 记 modelSource。
   */
  enforceModelReadback?: boolean;
  /**
   * 2026-11-20 —— 有些 ACP server（agy）`session/set_model` 返回 `{}` 成功，但**不发**
   * `model_changed` / 任何 model 通知，读回这条路不存在。真机验证（负责人 2026-11-20）：
   * set_model 换成 gemini-3.8-flash-high 后同一 session 追问「你是什么模型」，回
   * 「我是 Gemini 3.8 Flash」—— 调用被接受就是生效。置 true 时以「调用没报错」为生效判据，
   * modelSource 记 `set_model`（区别于有硬读回的 `readback`）。
   */
  trustSetModelResult?: boolean;
  /**
   * 2026-11-20 —— ACP `initialize` 的 `protocolVersion`。Grok 的服务端对类型宽容，
   * 一直发字符串 `"1"`（默认不变）；agy（Go 写的 ACP server）对 JSON 类型敏感，
   * 字符串会报 `cannot unmarshal string into Go struct field …protocolVersion of
   * type int`（真机实测抓到），agy 侧传数字 `1`。
   */
  protocolVersion?: number | string;
  /**
   * 2026-11-20 —— `authenticate` 选哪个非交互方式。`selectAuthMethod()` 原本硬编码
   * 只认 grok 自己的两个 method id（`xai.api_key` / `cached_token`），agy 的
   * advertised 方式（`oauth-personal` 等）永远不在这张表里，于是即使 admin 已经在
   * 这台机器上 `agy acp --login` 登录过（`agy models` 能正常列出模型，证明 keyring
   * 里有有效凭据），headless 回合还是每次都报 "no supported non-interactive auth
   * method" 并拒绝往下走——不是没登录，是我们的选择逻辑根本不认识 agy 的方式。
   * 真机实测抓到。调用方可以传一份按优先级排列的 method id 列表；默认不变
   * （grok 继续用内置的两条规则）。
   */
  authMethodPreference?: readonly string[];
  timeoutMs?: number;
  /**
   * #261 P1 redirect (2026-06-28) — handshake deadline (initialize +
   * authenticate + session/new|load). Decoupled from `timeoutMs` so a
   * stuck handshake fails fast (~45s) instead of hiding behind the
   * 300s prompt deadline. Defaults to min(45_000, timeoutMs) so a
   * caller that sets a tight `timeoutMs` doesn't accidentally get a
   * loose handshake deadline.
   */
  handshakeTimeoutMs?: number;
  drainMs?: number;
  env?: NodeJS.ProcessEnv;
  /** When true, do NOT inherit host `process.env`; spawn child strictly with `opts.env` (for credential-free read-only/verifier sessions). */
  isolatedEnv?: boolean;
  /** Per-delivery cancellation signal: sends `session/cancel` and tears down the child process before settling. */
  signal?: AbortSignal;
  /** Per-delivery metadata bound to `ActiveAcpTurn` so concurrent slots never overwrite each other's cancel target. */
  taskId?: string;
  deliveryId?: string;
  slot?: number;
  /**
   * #204 — explicit MCP server list passed verbatim to `session/new` /
   * `session/load`. When provided, Grok CLI no longer falls back to the
   * cwd `.mcp.json`, so per-node env (COMMHUB_ALIAS / TOKEN / URL /
   * RESUME_ID) is always fresh. Empty list / undefined preserves the
   * pre-#204 behaviour.
   */
  mcpServers?: AcpMcpServerEntry[];
  onSession?: (sessionId: string) => void | Promise<void>;
  /**
   * #6385 — Observer invoked after cold handshake (`session/new|load`) or warm
   * session reuse, right before `session/prompt`, for non-invasive MCP/session
   * health verification. Errors thrown by this observer are swallowed.
   */
  onSessionReady?: (info: {
    sessionId: string;
    reusedWarm: boolean;
    requestedSessionId?: string;
    initResponse?: unknown;
    sessionResponse?: unknown;
  }) => void | Promise<void>;
  /** AGY 在首帧到达前就需要 load 的历史，以便实时文本与最终回复走同一套去重。 */
  onPromptReady?: (sessionId: string, handshakeReplayText: string) => void;
  onEvent?: (event: GrokAcpNotification, state: GrokTurnState) => void;
  /** #5995 — 启动/握手各阶段回调，消除 ACP 启动黑盒。 */
  onPhase?: (phase: "spawning" | "connecting" | "loading_session" | "setting_model" | "prompting") => void;
  /** #5995 — 仅在 session/prompt 期间且非历史回放的 session/update 原始 update 对象。 */
  onLiveUpdate?: (update: Record<string, unknown>) => void;
  /** #5995 — 当用户发起 stop 时返回 true，阻止容量重试循环继续休眠重试。 */
  shouldSuppressRetry?: () => boolean;
  /** Exact session/prompt request entered the ACP client. */
  onSubmitted?: () => void;
  /**
   * #6007 — Triggered idempotently once the runtime enters active execution for
   * this prompt (first live non-replay `session/update` thought/tool/message chunk,
   * with fallback when `session/prompt` completes).
   */
  onConsumed?: () => void;
  /** Board #656. Non-terminal progress while the same session and model are retried. */
  onCapacityRetry?: (attempt: number) => void | Promise<void>;
  /** Test seam for the 30s / 60s / 120s capacity backoff. */
  capacityRetrySleep?: (ms: number) => Promise<void>;
  /**
   * #204 preview.4 — Grok agent's stderr stream (handshake errors, MCP
   * subprocess crash logs, etc.). Caller routes this to agent-node's
   * `debug()` / `warn()` so MCP subprocess failures surface in
   * `anet logs <alias>` instead of being silently dropped.
   */
  onStderr?: (chunk: string) => void;
  /**
   * #6005 — Optional persistent warm ACP session manager.
   * When omitted (Grok default), each turn spawns and closes its own child process.
   * When provided (e.g. Antigravity `agy acp` or Grok warm keep-alive), a healthy
   * warm child matching `(cwd, model, sessionId, mcpServers, env)` skips
   * spawn/handshake/session-load and goes straight to `session/prompt`.
   */
  warmSession?: AcpWarmSessionManager;
  /**
   * #6174 — When true alongside `warmSession`, model changes hot-switch in-place
   * on the warm session via `session/set_model` (with `#1958` readback verification)
   * instead of tearing down and respawning the ACP child process. Older builds
   * returning `-32601 Method not found` degrade cleanly to a cold respawn with `-m`.
   */
  hotModelSwitch?: boolean;
  /**
   * #6174 — Optional reasoning effort override (e.g. `"low" | "medium" | "high" | "xhigh"`,
   * verified on `grok 1.0.24` & `1.0.112`). Applied via ACP `session/set_config_option`
   * (`configId: "reasoning_effort"`), degrading cleanly on older builds without it.
   */
  reasoningEffort?: string;
  /**
   * #6174 — Optional ACP `session/set_config_option` overrides (e.g. `{ reasoning_effort: "high" }`).
   * Applied best-effort after `session/new|load` or warm hit; `-32601 Method not found`
   * degrades cleanly without failing the turn.
   */
  configOverrides?: Record<string, string>;
  /**
   * #6174 / #6182 — When true, issue a bounded best-effort `_x.ai/billing` RPC on the
   * live ACP client after `session/prompt` completes (covering both cold and warm turns)
   * to surface real billing/quota metrics via `onBalanceSignal`. Silently degrades to
   * `null` if unsupported, unauthenticated, or timed out.
   */
  probeBilling?: boolean;
  /** #6182 — Optional throttle/eligibility gate consulted right before post-turn `_x.ai/billing`. */
  shouldProbeBilling?: () => boolean;
  /** #6174 — Passive live model catalog & context-window callback (zero extra RPCs). */
  onCatalog?: (catalog: GrokCatalogSnapshot) => void;
  /** #6174 — Passive per-turn token & context-occupancy callback from `session/prompt` `_meta`. */
  onUsage?: (usage: GrokTurnUsageResult) => void;
  /** #6174 — Honest balance/quota signal callback (402 exhausted or clean turn recovery). */
  onBalanceSignal?: (quota: GrokQuotaSnapshot) => void;
}

export interface GrokAcpTurnResult {
  sessionId: string;
  replyText: string;
  stopReason?: string;
  promptResponse: unknown;
  state: GrokTurnState;
  /**
   * 2026-11-23 —— 握手阶段（session/load 回放）收到的助手文本（agent_message_chunk 拼接）。
   * antigravity 用它给「历史回复」做种子：进程重启后也能识别回放（见 antigravity-acp/runtime.ts）。
   */
  handshakeReplayText?: string;
  /** #1958 — model id the session actually ran with, when the agent told us. */
  effectiveModel?: string;
  /**
   * #1958 — where `effectiveModel` comes from:
   *   readback — agent confirmed it (`session/set_model` Ok / `model_changed` / session response);
   *   set_model — the agent accepted `session/set_model` but emits no model events; the
   *              call itself is the confirmation (agy 2026-11-20 verified on a real node);
   *   argv     — a model was configured and passed on argv, but this grok build has no
   *              `session/set_model` and reported nothing, so it is the *requested* id;
   *   default  — no model configured; the id is whatever the agent reported (or unknown).
   */
  modelSource: GrokModelSource;
  /** #6005 — True when this turn reused an already-warm ACP child process and session. */
  reusedWarmSession?: boolean;
  /** #6005 — Structured warm-session miss reason when `warmSession` was enabled and fell back to cold start. */
  warmMissReason?: AcpWarmMissReason;
  /** #6174 — True when `model` was hot-switched in-place on a warm session via `session/set_model`. */
  hotSwitchedModel?: boolean;
  /** #6174 — Observed model catalog & context-window metadata from this turn's ACP frames. */
  catalog?: GrokCatalogSnapshot;
  /** #6174 — Extracted per-turn token delta & active context snapshot from `session/prompt` `_meta`. */
  turnUsage?: GrokTurnUsageResult;
}

export type GrokModelSource = "readback" | "set_model" | "argv" | "default";

interface SessionResponse {
  sessionId?: string;
  session_id?: string;
  models?: { currentModelId?: string; availableModels?: Array<{ modelId?: string }> };
}

interface SetModelResponse {
  _meta?: { model?: { Ok?: string } };
}

/** JSON-RPC error surfaced by GrokAcpClient.request (see client.ts onStdout). */
function rpcErrorParts(err: unknown): { code?: number; message: string; data?: unknown } {
  const e = err as { code?: number; message?: string; data?: unknown; rpcCode?: number } | undefined;
  const code = typeof e?.code === "number" ? e.code : (typeof e?.rpcCode === "number" ? e.rpcCode : undefined);
  return { code, message: String(e?.message ?? err), data: e?.data };
}

export class GrokModelMismatchError extends Error {
  constructor(
    readonly requested: string,
    readonly reported: string | undefined,
    readonly available: string[],
    detail?: string,
    readonly runtimeLabel = "grok",
  ) {
    const cli = runtimeLabel === "antigravity" ? "agy" : "grok";
    // 账号漂移最常见的表现：模型列表突然只剩一小撮（真机：27 → 6），配置的模型
    // 根本不在里面。这时报「模型不存在」会把人带偏，补一句账号排查提示。
    const looksLikeAccountDrift =
      available.length > 0 && available.length <= 8 && !available.includes(requested);
    super(
      `${runtimeLabel} ACP model check failed: configured model "${requested}" but the agent ${reported ? `reports "${reported}"` : "reported no model"}` +
      (detail ? ` (${detail})` : "") +
      (available.length ? `; available: ${available.join(", ")}` : "") +
      ". Refusing to run the turn on a model other than the configured one (#1958)." +
      (looksLikeAccountDrift
        ? ` The model list looks smaller than expected — the account behind the CLI may have changed (shared credential slot). Verify with \`${cli} models\` and re-run \`${cli} acp --login\` if needed.`
        : ""),
    );
    this.name = "GrokModelMismatchError";
  }
}

interface InitializeResponse {
  agentCapabilities?: { promptCapabilities?: { image?: boolean } };
  authMethods?: Array<{ id?: string; name?: string }>;
}

/**
 * Run one Grok ACP prompt turn.
 *
 * This is intentionally not wired into agent-node's dispatch yet. It is the
 * smallest reusable adapter surface for Phase 1 integration:
 *   1. initialize ACP,
 *   2. load or create a session,
 *   3. persist the returned durable session id immediately,
 *   4. reduce streamed notifications with replay filtering,
 *   5. return the accumulated reply text.
 */

/**
 * 2026-11-20 —— `initialize` 请求体的纯构造。抽出来是因为这里踩过真机坑：
 * `protocolVersion` 原来写死成字符串 "1"（Grok 的服务端类型宽容），agy（Go 写的
 * ACP server）对 JSON 类型敏感，字符串会报 `-32602 unmarshal string into Go
 * struct field …int`。默认值不变（grok 继续发字符串），调用方可以显式覆盖
 * （agy 传数字 1）。纯函数，方便直接断言字段类型，不用 mock 真实的 ACP 子进程。
 */
/** Shared with the session-level `_meta` hint further down in runGrokAcpTurn — one list, not two. */
const BACKEND_TOOLS_HINT = ["x_keyword_search", "x_user_search", "video_gen", "web_search"];

export function buildAcpInitParams(opts: {
  permissions?: AcpPermissionPolicy;
  protocolVersion?: number | string;
  backendToolsHintEnabled: boolean;
}): Record<string, unknown> {
  // Never request extra backend tools on a restricted node.
  const sendHint = opts.backendToolsHintEnabled && !opts.permissions?.tools && opts.permissions?.autoApprove !== false;
  const backendToolsHint = BACKEND_TOOLS_HINT;
  return {
    protocolVersion: opts.protocolVersion ?? "1",
    clientCapabilities: {
      fs: acpFileCapabilities(opts.permissions),
      // Only advertise capabilities implemented by GrokAcpClient.
      // Claiming terminal support lets Grok send terminal/* client
      // requests, which this adapter cannot satisfy and can surface as
      // generic ACP -32603 internal errors.
      terminal: false,
      ...(sendHint ? { _meta: { "x.ai/requestedBackendTools": backendToolsHint } } : {}),
    },
    ...(sendHint ? { _meta: { "x.ai/requestedBackendTools": backendToolsHint } } : {}),
  };
}

class WarmTurnFallbackError extends Error {
  constructor(readonly causeMessage: string) {
    super(causeMessage);
    this.name = "WarmTurnFallbackError";
  }
}

/**
 * Redact potential secrets/tokens/URLs/local paths and clamp length before
 * emitting a warm-fallback diagnostic cause to `onStderr`.
 */
export function sanitizeWarmFallbackCause(error: unknown, maxLen = 160): string {
  const raw = error instanceof Error ? error.message : String(error ?? "unknown error");
  const redacted = raw
    .replace(/\r?\n/g, " ")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(?:ntok|utok|ghp|gho|ghu|ghs|github_pat|xai|sk)_[A-Za-z0-9_-]{6,}\b/gi, "[REDACTED_TOKEN]")
    .replace(/\b(token|secret|password|passwd|api[_-]?key|authorization)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[REDACTED_URL]")
    .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|private|var|tmp|etc|opt)\/)[^\s"'<>:,)]+/g, "[REDACTED_PATH]")
    .replace(/\s+/g, " ")
    .trim();
  if (!redacted) return "unknown error";
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 3)}...` : redacted;
}

function isNonRetryableWarmPromptError(error: unknown): boolean {
  if (error instanceof GrokModelMismatchError) return true;
  if (error instanceof AcpWarmSessionClosedError) return true;
  const message = error instanceof Error ? error.message : String(error);
  if (
    message === CAPACITY_RETRY_EXHAUSTED_TEXT ||
    message === CAPACITY_RETRY_SIDE_EFFECT_TEXT ||
    /402\s*Payment\s*Required|usage balance exhausted|账号额度耗尽/i.test(message)
  ) {
    return true;
  }
  return false;
}

// Positive evidence only: a matching error string from a callback, prompt,
// drain or cleanup must never authorize the CLI to discard the session.
class GrokSetupInternalError extends Error {}

export function canRetryGrokSetup(error: unknown, cancelled: boolean): boolean {
  return !cancelled && error instanceof GrokSetupInternalError;
}

// The shared classifier also covers ambiguous 5xx and transport failures.
// After submission only an explicit provider refusal can justify resending.
function isCapacityRefusal(error: unknown): boolean {
  const { code, message, data } = rpcErrorParts(error);
  if (code === undefined || /cancelled|canceled|aborted/i.test(message)) return false;
  const details = data as { http_status?: unknown; type?: unknown; message?: unknown } | undefined;
  if (details?.http_status != null) return String(details.http_status) === "429";
  const reason = message.replace(/^grok ACP error -?\d+: /, "");
  if (typeof details?.message === "string" && /^API error \(status 429\b/i.test(details.message)) return true;
  return code === 429 || details?.type === "rate_limit_error" || details?.type === "overloaded_error"
    || /^(?:selected model is at capacity|model is at capacity|at capacity|overloaded(?:_error)?|rate[_ -]?limit(?:ed| exceeded)?|too many requests|(?:HTTP |status )429|429 too many requests)\b/i.test(reason);
}

export async function runGrokAcpTurn(opts: GrokAcpTurnOptions): Promise<GrokAcpTurnResult> {
  const warm = opts.warmSession;
  if (!warm) {
    return runGrokAcpTurnCore(opts, undefined, false);
  }
  return warm.runExclusive(async () => {
    try {
      return await runGrokAcpTurnCore(opts, warm, true);
    } catch (error) {
      if (error instanceof WarmTurnFallbackError) {
        if (opts.signal?.aborted || opts.shouldSuppressRetry?.()) throw error;
        if (warm.isClosed()) {
          throw new AcpWarmSessionClosedError();
        }
        opts.onStderr?.(
          `[${opts.runtimeLabel ?? "grok"}] warm ACP session failed (${error.causeMessage}); falling back to cold restart`,
        );
        return await runGrokAcpTurnCore(opts, warm, false);
      }
      throw error;
    }
  });
}

async function runGrokAcpTurnCore(
  opts: GrokAcpTurnOptions,
  warm: AcpWarmSessionManager | undefined,
  allowWarmReuse: boolean,
): Promise<GrokAcpTurnResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  // #261 P1 redirect — handshake (init+auth+session) is a separate
  // class of operation from the unbounded prompt stream and must fail
  // fast. Defaults to min(45s, timeoutMs) so legacy callers that only
  // set a tight `timeoutMs` still get a coherent (≤ timeoutMs) deadline.
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? Math.min(45_000, timeoutMs);
  const drainMs = opts.drainMs ?? 15_000;
  // #1893 — the ACP child must not inherit agent-node's whole process.env:
  // config `env` secrets and shell proxy vars leaked into the grok subprocess.
  // Project the inherited side through the reviewed exact allowlist (the same
  // boundary grok-build-cli uses via grok-child-env.ts) instead of copying
  // process.env. The allowlist is a *filter*, not a source: only keys it lists
  // survive from process.env; every other key must come from the explicit
  // opts.env / managedChildEnv overlays below.
  //
  // The overlay keys stay outside the allowlist on purpose:
  //   - hot secrets (e.g. `GROK_CODE_XAI_API_KEY`): written to process.env by
  //     the hot-secret controller and intentionally forwarded so a rotated key
  //     reaches the ACP child without a node restart;
  //   - `ANET_GROK_BACKEND_TOOLS_HINT` / `ANET_GROK_TUI_FALLBACK`: read on the
  //     node side from childEnv (hint default, TUI-fallback warning);
  //   - `ANET_MANAGED_*` ownership markers (managedChildEnv).
  // The client re-projects through the same allowlist at the spawn boundary
  // (plus the overlay keys above), so this boundary and the client stay in
  // sync — one reviewed key list, no second copy.
  // When `opts.isolatedEnv` is set (#6817), skip host inheritance altogether.
  const rawChildEnv: NodeJS.ProcessEnv = opts.isolatedEnv
    ? { ...(opts.env ?? {}), ...(opts.managedChildEnv ?? {}) }
    : {
        ...projectAcpInheritedEnv(process.env),
        ...filterAcpExplicitEnv(opts.env, process.env),
        ...(opts.managedChildEnv ?? {}),
      };
  // #6005 — A warm ACP child serves multiple tasks; never bake a per-turn volatile key
  // like `CURRENT_TASK_ID` into the persistent child's environment or context fingerprint.
  const childEnv = warm ? stripVolatileAcpWarmEnv(rawChildEnv) : rawChildEnv;
  const _hintEnabled = (childEnv.ANET_GROK_BACKEND_TOOLS_HINT ?? "on").toLowerCase() !== "off";
  const resolvedBinary = opts.binary ?? "grok";
  const resolvedArgv = opts.argv ?? grokAgentStdioArgs(opts.model);
  const hotModelSwitch = opts.hotModelSwitch === true;
  const turnGeneration = warm ? warm.currentGeneration() : 0;
  const contextKey = warm
    ? computeAcpWarmContextKey({
        binary: resolvedBinary,
        argv: resolvedArgv,
        cwd: opts.cwd,
        model: opts.model,
        excludeModel: hotModelSwitch,
        mcpServers: opts.mcpServers,
        protocolVersion: opts.protocolVersion,
        authMethodPreference: opts.authMethodPreference,
        backendToolsHintEnabled: _hintEnabled,
        permissions: opts.permissions,
        env: childEnv,
      })
    : "";
  const warmLookup = warm && allowWarmReuse
    ? await warm.takeMatchingWithReason(contextKey, opts.sessionId)
    : null;
  const warmEntry = warmLookup?.entry ?? null;
  const warmMissReason: AcpWarmMissReason | undefined = !warm
    ? undefined
    : warmEntry
      ? undefined
      : !allowWarmReuse
        ? "fallback"
        : warmLookup?.reason ?? "no_entry";
  const reusedWarm = warmEntry !== null;
  const client = warmEntry ? warmEntry.client : new GrokAcpClient(opts.runtimeLabel ?? "grok", opts.permissions);
  warm?.trackInFlight(client);

  let clientExited = false;
  const onExitTrack = () => { clientExited = true; };
  client.on("exit", onExitTrack);

  let currentSessionIdForAbort: string | undefined;
  let userCancelledTurn = false;
  let cancelNotifySent = false;
  let abortClosePromise: Promise<void> | null = null;
  const onSignalAbort = () => {
    userCancelledTurn = true;
    if (currentSessionIdForAbort && !cancelNotifySent) {
      cancelNotifySent = true;
      try {
        client.notify("session/cancel", { sessionId: currentSessionIdForAbort });
      } catch {
        /* best-effort cancel before forceful close */
      }
    }
    if (!abortClosePromise) {
      abortClosePromise = client.close(200).catch(() => undefined);
    }
  };
  if (opts.signal) {
    if (!opts.signal.aborted) {
      opts.signal.addEventListener("abort", onSignalAbort, { once: true });
    }
  }

  const state = newGrokTurnState(opts.sessionId);
  // Antigravity shares this runner but has its own recovery contract.
  const grok = (opts.runtimeLabel ?? "grok") === "grok";
  // session/load may replay historical tool events without an isReplay flag.
  let openingSession = false;
  let submitted = false;
  let executionSeen = false;
  let acceptingPromptUpdates = false;
  let retained = false;
  let hotSwitchedModel = false;
  let liveCatalog: GrokCatalogSnapshot | null = warmEntry?.catalog ?? null;
  let lastCatalogSignature = liveCatalog ? JSON.stringify(liveCatalog) : "";
  let lastObservedTotalTokens: number | null = null;
  const appliedConfig: Record<string, string> = warmEntry?.appliedConfig ? { ...warmEntry.appliedConfig } : {};

  const noteCatalog = (raw: unknown) => {
    const parsed = parseGrokAcpCatalog(raw);
    if (!parsed) return;
    liveCatalog = mergeGrokCatalogSnapshots(liveCatalog, parsed);
    const sig = liveCatalog ? JSON.stringify(liveCatalog) : "";
    if (liveCatalog && sig !== lastCatalogSignature) {
      lastCatalogSignature = sig;
      try {
        opts.onCatalog?.(liveCatalog);
      } catch {
        /* never let diagnostic observer break turn execution */
      }
    }
  };

  // 握手期（acceptingPromptUpdates=false）收到的 assistant 文本 = session/load 回放出来的历史。
  let handshakeReplayText = "";
  let consumedReported = false;
  const reportConsumedOnce = () => {
    if (consumedReported) return;
    consumedReported = true;
    opts.onConsumed?.();
  };
  const onNotification = (msg: GrokAcpNotification) => {
    if (grok && msg.method === "_x.ai/session_notification") {
      const p = msg.params as { sessionId?: string; _meta?: { isReplay?: boolean } } | undefined;
      if (p?._meta?.isReplay || (state.sessionId && p?.sessionId !== state.sessionId)) return;
    }
    if (msg?.method === "_x.ai/models/update") {
      noteCatalog(msg.params);
    }
    if (!acceptingPromptUpdates) {
      const p: any = (msg as any)?.params;
      const u: any = p?.update;
      if (msg?.method === "session/update" && u?.sessionUpdate === "agent_message_chunk" && u?.content?.type === "text" && typeof u.content.text === "string") {
        handshakeReplayText += u.content.text;
      }
    }
    // Keep watching during backoff. A delayed notification invalidates a
    // refusal even when the normal turn reducer is no longer accepting updates.
    if (grok) {
      const p = msg.params as { _meta?: { isReplay?: boolean }; update?: { sessionUpdate?: string } } | undefined;
      const tool = p?.update?.sessionUpdate;
      if (p?._meta?.isReplay !== true && (
        (submitted && (msg.method === "_x.ai/session/prompt_complete" || msg.method === "session/update"))
        || (!(openingSession && opts.sessionId) && (tool === "tool_call" || tool === "tool_call_update"))
      )) executionSeen = true;
    }
    reduceGrokAcpNotification(state, msg, { ignoreTurnUpdates: !acceptingPromptUpdates });
    if (acceptingPromptUpdates && msg?.method === "session/update") {
      const p: any = (msg as any)?.params;
      if (p?._meta?.isReplay !== true) {
        const metaTotal = p?._meta?.totalTokens ?? p?._meta?.total_tokens;
        if (typeof metaTotal === "number" && Number.isFinite(metaTotal) && metaTotal >= 0) {
          lastObservedTotalTokens = Math.round(metaTotal);
        }
      }
      if (p?._meta?.isReplay !== true && p?.update && typeof p.update === "object") {
        const update = p.update as Record<string, unknown>;
        const kind = update.sessionUpdate;
        // #6007 — 首条非回放实时执行通知（思考/工具/正文）即证明运行时已进入执行，
        // 立刻幂等触发 onConsumed，不再等到整轮 promptRequest 结束（可能长达 10+ 分钟）。
        if (
          kind === "agent_thought_chunk" ||
          kind === "tool_call" ||
          kind === "tool_call_update" ||
          kind === "agent_message_chunk"
        ) {
          reportConsumedOnce();
        }
        opts.onLiveUpdate?.(update);
      }
    }
    opts.onEvent?.(msg, state);
  };
  client.on("notification", onNotification);

  // #204 preview.4 — surface grok agent stderr (which carries MCP subprocess
  // handshake errors) to caller so silent MCP-startup failures become
  // visible. Buffered per-line so partial chunks don't truncate words.
  let stderrBuffer = "";
  const onStderr = (chunk: string) => {
    if (!opts.onStderr) return;
    stderrBuffer += chunk;
    const lines = stderrBuffer.split(/\r?\n/);
    stderrBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim()) opts.onStderr(line);
    }
  };
  if (opts.onStderr) client.on("stderr", onStderr);

  const effectiveConfigOverrides: Record<string, string> | undefined = (() => {
    const merged: Record<string, string> = {};
    if (opts.reasoningEffort && opts.reasoningEffort.trim()) {
      merged.reasoning_effort = opts.reasoningEffort.trim().toLowerCase();
    }
    if (opts.configOverrides) {
      for (const [k, v] of Object.entries(opts.configOverrides)) {
        if (k.trim() && typeof v === "string" && v.trim()) merged[k.trim()] = v.trim();
      }
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
  })();

  try {
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error
        ? opts.signal.reason
        : new Error(String(opts.signal.reason ?? "ACP turn aborted before start"));
    }
    let sessionId: string;
    let modelCheck: { effectiveModel?: string; modelSource: GrokModelSource };
    let billingQuota: GrokQuotaSnapshot | null = null;
    let initResponseForHook: unknown;
    let sessionResponseForHook: unknown;

    if (warmEntry) {
      // #6005 warm hit: child is already initialized, authenticated, and loaded on the
      // exact matching session/cwd/mcpServers/env — skip straight to session/prompt
      // (or hot-switch model/config in-place when `hotModelSwitch: true`, #6174).
      sessionId = warmEntry.sessionId;
      state.sessionId = sessionId;
      if (warmEntry.effectiveModel) state.modelId = warmEntry.effectiveModel;
      modelCheck = { effectiveModel: warmEntry.effectiveModel, modelSource: warmEntry.modelSource };
      await opts.onSession?.(sessionId);

      const requestedModel = opts.model?.trim();
      const prior = evidence.get(client)?.model;
      if (prior && prior.desired === requestedModel && requestedModel === warmEntry.effectiveModel) {
        receipt(client, opts, "model", prior);
      }
      if (hotModelSwitch && requestedModel && requestedModel !== warmEntry.effectiveModel) {
        opts.onPhase?.("setting_model");
        const syntheticSession: SessionResponse = {
          sessionId,
          models: {
            currentModelId: warmEntry.effectiveModel,
            availableModels: (liveCatalog?.models ?? []).map((modelId) => ({ modelId })),
          },
        };
        const switched = await applyConfiguredModel(
          client,
          sessionId,
          syntheticSession,
          state,
          opts,
          handshakeTimeoutMs,
          { warmHotSwitch: true },
        );
        modelCheck = switched;
        hotSwitchedModel = true;
        // A previous model's readback cannot establish the new model's effort.
        if (evidence.get(client)?.reasoning_effort?.status === "confirmed") delete appliedConfig.reasoning_effort;
        warm?.updateEntryState(warmEntry, {
          effectiveModel: switched.effectiveModel,
          modelSource: switched.modelSource,
          catalog: liveCatalog,
        });
      }
      if (effectiveConfigOverrides) {
        await applyConfiguredOptions(client, sessionId, effectiveConfigOverrides, appliedConfig, opts, handshakeTimeoutMs);
        warm?.updateEntryState(warmEntry, { appliedConfig });
      }
    } else {
      if (warm?.isClosed()) {
        throw new AcpWarmSessionClosedError();
      }
      opts.onPhase?.("spawning");
      client.start({
        cwd: opts.cwd,
        env: childEnv,
        ...(opts.isolatedEnv ? { isolatedEnv: true } : {}),
        ...(warm ? { omitEnvKeys: VOLATILE_ACP_WARM_ENV_KEYS } : {}),
        binary: opts.binary,
        model: opts.model,
        argv: opts.argv,
        nodeDir: opts.nodeDir,
        warn: opts.warn,
      });

      if ((childEnv.ANET_GROK_TUI_FALLBACK ?? "").toLowerCase() === "1") {
        // Visible via opts.onStderr → cli.ts warn() — surfaces in `anet logs`.
        opts.onStderr?.(
          `[grok] ANET_GROK_TUI_FALLBACK=1 recognised — full TUI exec routing ` +
          `is deferred (#205 follow-up). Continuing on ACP stdio path. To use ` +
          `Grok's backend tools (X search / video_gen), see RFC-021 §11.`,
        );
      }
      const initParams: Record<string, unknown> = buildAcpInitParams({
        protocolVersion: opts.protocolVersion,
        backendToolsHintEnabled: _hintEnabled,
        permissions: opts.permissions,
      });
      // #261 P1 redirect (2026-06-28) — handshake (initialize / authenticate
      // / session/new|load) now uses `handshakeTimeoutMs` (default 45s),
      // decoupled from the long-running `session/prompt` deadline.
      opts.onPhase?.("connecting");
      openingSession = true;
      const init = await client.request<InitializeResponse>("initialize", initParams, handshakeTimeoutMs);
      if (grok && init.agentCapabilities?.promptCapabilities?.image === true) imageClients.add(client);
      initResponseForHook = init;
      noteCatalog(init);
      const authMethod = selectAuthMethod(init, childEnv, opts.authMethodPreference, opts.runtimeLabel ?? "grok");
      await client.request("authenticate", { methodId: authMethod, meta: { headless: true } }, handshakeTimeoutMs);

      const mcpServers = opts.mcpServers ?? [];
      // P0-5: Never request backend write/search/web tools on restricted or read-only sessions!
      const sendSessionBackendToolsHint =
        _hintEnabled && !opts.permissions?.tools && opts.permissions?.autoApprove !== false;
      const sessionExtra = sendSessionBackendToolsHint
        ? { _meta: { "x.ai/requestedBackendTools": BACKEND_TOOLS_HINT } }
        : {};
      opts.onPhase?.("loading_session");
      const session = opts.sessionId
        ? await client.request<SessionResponse>("session/load", { sessionId: opts.sessionId, cwd: opts.cwd, mcpServers, ...sessionExtra }, handshakeTimeoutMs)
        : await client.request<SessionResponse>("session/new", { cwd: opts.cwd, mcpServers, ...sessionExtra }, handshakeTimeoutMs);
      openingSession = false;
      sessionResponseForHook = session;
      noteCatalog(session);

      const resolvedSessionId = extractSessionId(session) ?? opts.sessionId;
      if (!resolvedSessionId) throw new Error(`${opts.runtimeLabel ?? "grok"} ACP session response did not include sessionId`);
      sessionId = resolvedSessionId;

      state.sessionId = sessionId;
      await opts.onSession?.(sessionId);

      // #1958 — pin the session to the configured model and verify the readback.
      opts.onPhase?.("setting_model");
      modelCheck = await applyConfiguredModel(client, sessionId, session, state, opts, handshakeTimeoutMs);
      if (effectiveConfigOverrides) {
        await applyConfiguredOptions(client, sessionId, effectiveConfigOverrides, appliedConfig, opts, handshakeTimeoutMs);
      }
    }

    if (opts.onSessionReady) {
      try {
        await opts.onSessionReady({
          sessionId,
          reusedWarm,
          requestedSessionId: opts.sessionId,
          initResponse: initResponseForHook,
          sessionResponse: sessionResponseForHook,
        });
      } catch {
        /* never let diagnostic observer break turn execution */
      }
    }
    opts.onPromptReady?.(sessionId, handshakeReplayText);

    // #211 — session/prompt is the only unbounded request in this flow.
    // Board #656. The idle timer belongs to one prompt request. A capacity
    // rejection settles that request (timer cleared) before the backoff, so
    // the wait is not an idle timeout. Same session, same prompt, no model change.
    // Pin the exact same blocks for bounded capacity retries on this client.
    const prompt = grok && opts.images?.length
      ? grokImagePrompt(opts.prompt, opts.images, imageClients.has(client))
      : [{ type: "text", text: opts.prompt }];
    let promptResponse: unknown;
    let capacityRetries = 0;
    for (;;) {
      const toolsAtStart = state.toolCalls;
      let awaitingResponse = false;
      try {
        // Do not acknowledge a stop during session setup, retry backoff, or
        // the drain after the runtime has already ended this prompt.
        currentSessionIdForAbort = sessionId;
        if (opts.signal?.aborted) {
          onSignalAbort();
          throw opts.signal.reason instanceof Error
            ? opts.signal.reason
            : new Error(String(opts.signal.reason ?? "ACP turn aborted"));
        }
        const activeTurn: ActiveAcpTurn = { client, sessionId, runtime: "acp" };
        setActiveAcpTurn(activeTurn);
        try {
          if (opts.taskId) activeTurn.taskId = opts.taskId;
          if (opts.deliveryId) activeTurn.deliveryId = opts.deliveryId;
          if (opts.slot !== undefined) activeTurn.slot = opts.slot;
          // Mark user-cancelled synchronously without prematurely killing stdin;
          // `cancelActiveAcpTurn()` sends the single `session/cancel` notification
          // so cooperative ACP children confirm cleanly with stopReason="cancelled".
          activeTurn.onUserCancel = () => {
            userCancelledTurn = true;
            cancelNotifySent = true;
          };
          activeTurn.abort = () => onSignalAbort();
          acceptingPromptUpdates = true;
          opts.onPhase?.("prompting");
          if (grok && (opts.signal?.aborted || userCancelledTurn || opts.shouldSuppressRetry?.())) {
            throw new Error("Grok ACP turn cancelled before submission");
          }
          if (grok && executionSeen) throw new Error(CAPACITY_RETRY_SIDE_EFFECT_TEXT);
          // Mark before entering the transport: even a write failure can be ambiguous.
          submitted = true;
          const promptRequest = client.requestWithIdleTimeout("session/prompt", {
            sessionId,
            prompt,
          }, timeoutMs);
          // An observer exception must not orphan a rejecting transport promise.
          try { opts.onSubmitted?.(); } catch (error) {
            void promptRequest.catch(() => undefined);
            throw error;
          }
          awaitingResponse = true;
          promptResponse = await promptRequest;
          awaitingResponse = false;
        } finally {
          clearActiveAcpTurn(activeTurn);
        }
        reportConsumedOnce();
        break;
      } catch (error) {
        acceptingPromptUpdates = false;
        // If this turn was cancelled by `interrupt`/`stop` (not an AbortSignal timeout)
        // and the child exited before sending a formal cancelled response, surface it
        // cleanly as `stopReason="cancelled"` instead of throwing a generic crash error
        // that would trigger fresh-session retries!
        if (userCancelledTurn && !opts.signal?.aborted) {
          promptResponse = { stopReason: "cancelled" };
          state.lastStopReason = "cancelled";
          break;
        }
        if (userCancelledTurn || opts.shouldSuppressRetry?.() || opts.signal?.aborted) throw error;
        // A callback failure is never a refusal by the provider.
        if (grok && !awaitingResponse) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const decision = capacityRetryDecision(capacityRetries, message, state.toolCalls > toolsAtStart || (grok && executionSeen));
        if (grok && (decision.action === "retry" || decision.action === "exhaust") && !isCapacityRefusal(error)) throw error;
        if (decision.action !== "retry") {
          if (decision.action === "exhaust") {
            throw new Error(CAPACITY_RETRY_EXHAUSTED_TEXT);
          }
          if (decision.action === "side_effect") {
            throw new Error(CAPACITY_RETRY_SIDE_EFFECT_TEXT);
          }
          throw error;
        }
        capacityRetries += 1;
        await pauseForCapacityRetry(decision, {
          sleep: opts.capacityRetrySleep,
          onRetry: opts.onCapacityRetry,
        });
      }
    }
    await waitForPromptDrain(state, drainMs);

    const stopReason = acpPromptStopReason(promptResponse, state.lastStopReason);
    // A correlated prompt response can supersede setup evidence, never retry a submitted turn.
    const actual = (promptResponse as { _meta?: { modelId?: unknown } })?._meta?.modelId;
    const priorModel = evidence.get(client)?.model;
    const drift = grok && typeof actual === "string" && !!actual && !!priorModel && actual !== priorModel.desired;
    if (priorModel?.accepted && (drift || (actual === priorModel.desired && priorModel.status === "accepted"))) {
      receipt(client, opts, "model", { ...priorModel, status: drift ? "unconfirmed" : "confirmed" });
    }
    const activeModelForUsage = grok && typeof actual === "string" && actual ? actual
      : modelCheck.modelSource === "argv" && grok ? undefined
      : modelCheck.effectiveModel ?? state.modelId ?? liveCatalog?.currentModelId ?? null;
    const contextLimitForUsage = activeModelForUsage
      ? (liveCatalog?.contextLimits[activeModelForUsage] ?? null)
      : null;
    const turnUsage = extractGrokPromptUsage(promptResponse, {
      fallbackTotalTokens: lastObservedTotalTokens,
      contextLimit: contextLimitForUsage,
      modelId: activeModelForUsage,
    });
    if (turnUsage.turnDelta || turnUsage.contextSnapshot) {
      try {
        opts.onUsage?.(turnUsage);
      } catch {
        /* never let diagnostic observer break turn completion */
      }
    }
    if (
      opts.probeBilling
      && stopReason !== "cancelled"
      && !opts.shouldSuppressRetry?.()
      && (warmEntry ? warmEntry.alive : !clientExited)
      && (!opts.shouldProbeBilling || opts.shouldProbeBilling())
    ) {
      billingQuota = await probeGrokAcpBilling(client, Math.min(5_000, handshakeTimeoutMs));
    }
    try {
      opts.onBalanceSignal?.(billingQuota ?? buildGrokTurnOkQuotaSignal());
    } catch {
      /* never let diagnostic observer break turn completion */
    }

    const canRetain =
      !drift && Boolean(warm) &&
      !warm!.isClosed() &&
      warm!.idleTtlMs > 0 &&
      stopReason !== "cancelled" &&
      !userCancelledTurn &&
      !opts.shouldSuppressRetry?.() &&
      !opts.signal?.aborted &&
      (warmEntry ? warmEntry.alive : !clientExited);
    if (warm && canRetain) {
      if (warmEntry) {
        warm.updateEntryState(warmEntry, {
          effectiveModel: modelCheck.effectiveModel,
          modelSource: modelCheck.modelSource,
          catalog: liveCatalog,
          appliedConfig,
        });
        retained = warm.retainExisting(warmEntry, turnGeneration);
      } else {
        retained = await warm.storeNew({
          client,
          sessionId,
          contextKey,
          effectiveModel: modelCheck.effectiveModel,
          modelSource: modelCheck.modelSource,
          catalog: liveCatalog,
          appliedConfig,
          turnGeneration,
        });
      }
    }

    return {
      sessionId,
      replyText: state.replyText,
      ...(handshakeReplayText ? { handshakeReplayText } : {}),
      // Standard ACP returns the reason on session/prompt. Grok also emits
      // its own prompt_complete notification, which older builds rely on.
      stopReason,
      promptResponse,
      state,
      effectiveModel: modelCheck.effectiveModel,
      modelSource: modelCheck.modelSource,
      ...(reusedWarm ? { reusedWarmSession: true } : warmMissReason ? { warmMissReason } : {}),
      ...(hotSwitchedModel ? { hotSwitchedModel: true } : {}),
      ...(liveCatalog ? { catalog: liveCatalog } : {}),
      ...(turnUsage.turnDelta || turnUsage.contextSnapshot ? { turnUsage } : {}),
    };
  } catch (error) {
    const balanceSignal = classifyGrokBalanceError(error);
    if (balanceSignal) {
      try {
        opts.onBalanceSignal?.(balanceSignal);
      } catch {
        /* noop */
      }
    }
    const cancelled = userCancelledTurn || opts.signal?.aborted || opts.shouldSuppressRetry?.()
      || state.lastStopReason === "cancelled" || (error instanceof Error && error.name === "AbortError");
    const safeSetup = !cancelled && !warm?.isClosed() && state.toolCalls === 0
      && (!grok || (!submitted && !executionSeen)) && !isNonRetryableWarmPromptError(error);
    if (grok && safeSetup && openingSession && error instanceof Error
      && !/cancelled|canceled|aborted/i.test(error.message)
      && /ACP error -32603\b|Internal error/i.test(error.message)) {
      throw attachAcpUserReplyText(Object.assign(new GrokSetupInternalError(error.message, { cause: error }),
        rpcErrorParts(error)), "grok");
    }
    if (error instanceof WarmTurnFallbackError) {
      if (!safeSetup) throw new Error("ACP session restart suppressed", { cause: error });
      throw error;
    }
    if (safeSetup && reusedWarm && warm) {
      throw new WarmTurnFallbackError(sanitizeWarmFallbackCause(error));
    }
    if (grok && submitted && !cancelled && error instanceof Error && !isNonRetryableWarmPromptError(error)) {
      const reason = /idle for/i.test(error.message) ? "长时间未收到事件，静默超时" : "执行结果未知";
      throw Object.assign(error, {
        userReplyText: `Grok 已提交请求，${reason}，未自动重试。请先核对会话和工具执行结果，确认未执行后再手动重试。`,
      });
    }
    throw attachAcpUserReplyText(error, opts.runtimeLabel ?? "grok");
  } finally {
    // 回合结束就撤销监听：热复用时绝不遗留跨回合监听器，冷退或失败时彻底关停子进程。
    opts.signal?.removeEventListener("abort", onSignalAbort);
    client.off("notification", onNotification);
    client.off("exit", onExitTrack);
    if (opts.onStderr) {
      client.off("stderr", onStderr);
      // Flush trailing partial line (if any) so we don't lose the last
      // chunk of stderr output (e.g. an error without a newline).
      if (stderrBuffer.trim()) opts.onStderr(stderrBuffer);
    }
    warm?.clearInFlight(client);
    if (abortClosePromise) {
      await abortClosePromise;
    }
    if (!retained) {
      if (warm && warmEntry) {
        await warm.discard(warmEntry);
      } else {
        await client.close().catch(() => undefined);
      }
    }
  }
}

async function waitForPromptDrain(state: GrokTurnState, drainMs: number): Promise<void> {
  if (state.promptComplete || drainMs <= 0) return;
  const started = Date.now();
  while (!state.promptComplete) {
    const remaining = drainMs - (Date.now() - started);
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
  }
}

function sessionModels(session: unknown): { current?: string; available: string[] } {
  const direct = session && typeof session === "object" ? session as SessionResponse : undefined;
  const models = direct?.models;
  const available = (models?.availableModels ?? [])
    .map((m) => m?.modelId)
    .filter((id): id is string => typeof id === "string");
  return { current: typeof models?.currentModelId === "string" ? models.currentModelId : undefined, available };
}

/**
 * #1958 — after session/new | session/load: if a model is configured, apply it
 * with `session/set_model` and verify the agent's readback; fail closed on any
 * disagreement. Observed on grok 1.0.5 (2026-09-23):
 *   - `-m <id>` on argv sets only the CLI-level model (`_x.ai/models/update`);
 *     session/new and session/load still report the session's own id in the
 *     response (`result.models.currentModelId`) and a `model_changed`
 *     notification — which is how a "grok-4.7" node kept running 4.6.
 *   - `session/set_model {sessionId, modelId}` → `{_meta:{model:{Ok:"<id>"}}}`
 *     plus `model_changed`; an unknown id → JSON-RPC -32602 "unknown model id".
 * A grok build without `session/set_model` (-32601) degrades to argv-only and
 * says so; nothing else is retried without the model.
 */
async function applyConfiguredModel(
  client: GrokAcpClient,
  sessionId: string,
  session: unknown,
  state: GrokTurnState,
  opts: GrokAcpTurnOptions,
  timeoutMs: number,
  extra?: { warmHotSwitch?: boolean },
): Promise<{ effectiveModel?: string; modelSource: GrokModelSource }> {
  // agy 这类没有验证过 set_model 读回的 runtime：不猜、不读回，按 argv 记来源。
  if (opts.enforceModelReadback === false) {
    return { effectiveModel: opts.model, modelSource: opts.model ? "argv" : "default" };
  }
  const { current, available } = sessionModels(session);
  const requested = opts.model?.trim();
  if (!requested) {
    return { effectiveModel: state.modelId ?? current, modelSource: "default" };
  }
  let confirmed: string | undefined;
  // session/new | session/load already emitted one `model_changed` (the
  // session's own id); only a notification that arrives *after* set_model
  // is the readback for it.
  const changesBefore = state.modelChanges;
  try {
    const res = await client.request<SetModelResponse>("session/set_model", { sessionId, modelId: requested }, timeoutMs);
    const ok = res?._meta?.model?.Ok;
    confirmed = typeof ok === "string" ? ok : undefined;
    // agy：没有 model_changed 可等，调用本身成功即生效（真机已验证会真的换模型）。
    if (opts.trustSetModelResult) {
      // agy 在部分路径会回空对象；「没报错」不等于「换了模型」，至少要在日志里说清楚。
      if (!confirmed) {
        opts.onStderr?.(
          `[agy] session/set_model returned no _meta.model.Ok; trusting the call because agy emits no model events — ` +
          `cannot prove "${requested}" took effect on this session.`,
        );
      }
      return { effectiveModel: requested, modelSource: "set_model" };
    }
  } catch (err) {
    const { code, message, data } = rpcErrorParts(err);
    const label = opts.runtimeLabel ?? "grok";
    if (code === -32601 || /method not found/i.test(message)) {
      receipt(client, opts, "model", { desired: requested, status: "unsupported", accepted: false, rpc_code: code });
      if (extra?.warmHotSwitch) {
        // Warm child was spawned with the previous model; fall back to cold respawn with `-m <requested>`.
        throw new WarmTurnFallbackError("session/set_model unsupported (-32601) during warm hot-switch");
      }
      opts.onStderr?.(
        `[${label}] #1958 this ${label} build has no session/set_model (${message}); ` +
        `model "${requested}" was passed on argv only — the session may still run its own model.`,
      );
      return { effectiveModel: requested, modelSource: "argv" };
    }
    receipt(client, opts, "model", { desired: requested, status: "unconfirmed", accepted: false, rpc_code: code });
    // -32602 "unknown model id" and anything else: fail closed, verbatim.
    throw new GrokModelMismatchError(
      requested,
      state.modelId ?? current,
      available,
      `session/set_model rejected: ${message}${data !== undefined ? ` ${typeof data === "string" ? data : JSON.stringify(data)}` : ""}`,
      opts.runtimeLabel ?? "grok",
    );
  }
  // Prefer the notification that followed set_model; give it a moment to land.
  const started = Date.now();
  while (state.modelChanges === changesBefore && Date.now() - started < 1_500) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const reported = confirmed && confirmed !== requested ? confirmed
    : state.modelChanges > changesBefore ? state.modelId : (confirmed ?? state.modelId ?? current);
  const fresh = state.modelChanges > changesBefore || confirmed !== undefined;
  receipt(client, opts, "model", {
    desired: requested, accepted: true,
    status: reported !== requested ? "unconfirmed" : fresh ? "confirmed" : "accepted",
  });
  if (reported !== requested) {
    throw new GrokModelMismatchError(requested, reported, available, "after session/set_model", opts.runtimeLabel ?? "grok");
  }
  return { effectiveModel: reported, modelSource: "readback" };
}

/**
 * #6174 — Best-effort ACP `session/set_config_option` application (e.g. reasoning effort).
 * Skips unchanged values on warm sessions and degrades cleanly when an older ACP server
 * returns `-32601 Method not found`.
 */
async function applyConfiguredOptions(
  client: GrokAcpClient,
  sessionId: string,
  overrides: Record<string, string>,
  appliedConfig: Record<string, string>,
  opts: GrokAcpTurnOptions,
  timeoutMs: number,
): Promise<void> {
  const label = opts.runtimeLabel ?? "grok";
  for (const [rawId, rawVal] of Object.entries(overrides)) {
    const configId = rawId.trim();
    const value = typeof rawVal === "string" ? rawVal.trim() : "";
    if (!configId || !value) continue;
    const effort = configId === "reasoning_effort";
    if (appliedConfig[configId] === value) {
      const previous = evidence.get(client)?.reasoning_effort;
      if (effort && previous?.desired === value) receipt(client, opts, "reasoning_effort", previous);
      continue;
    }
    try {
      const res = await client.request<{ configOptions?: Array<{ id: string; currentValue?: string }> }>(
        "session/set_config_option", { sessionId, configId, value }, timeoutMs);
      if (effort) {
        // An empty success acknowledges the RPC. Only a correlated currentValue is readback.
        const current = Array.isArray(res?.configOptions)
          ? res.configOptions.find(o => o?.id === configId)?.currentValue : undefined;
        const mismatch = current !== undefined && current !== value;
        receipt(client, opts, "reasoning_effort", {
          desired: value, accepted: true,
          status: mismatch ? "unconfirmed" : current === value ? "confirmed" : "accepted",
        });
        if (mismatch) { delete appliedConfig[configId]; continue; }
      }
      appliedConfig[configId] = value;
    } catch (err) {
      const { code, message } = rpcErrorParts(err);
      const unsupported = code === -32601 || /method not found/i.test(message);
      if (effort) {
        delete appliedConfig[configId];
        receipt(client, opts, "reasoning_effort", {
          desired: value, accepted: false, status: unsupported ? "unsupported" : "unconfirmed", rpc_code: code,
        });
      }
      if (unsupported) {
        opts.onStderr?.(`[${label}] session/set_config_option not supported by this build; skipping ${configId}`);
        return;
      }
      opts.onStderr?.(`[${label}] session/set_config_option(${configId}) failed (non-fatal): ${sanitizeWarmFallbackCause(err)}`);
    }
  }
}

export function selectAuthMethod(init: InitializeResponse, env: NodeJS.ProcessEnv, preference?: readonly string[], runtimeLabel = "grok"): string {
  const ids = new Set((init.authMethods ?? []).map((method) => method.id).filter((id): id is string => typeof id === "string"));
  // 调用方显式给的优先级表（目前只有 agy 传）先试——保持 grok 的两条内置规则不变，
  // 不让这份新表影响它。
  if (preference) {
    for (const id of preference) if (ids.has(id)) return id;
  }
  if (env.GROK_CODE_XAI_API_KEY && ids.has("xai.api_key")) return "xai.api_key";
  if (ids.has("cached_token")) return "cached_token";
  throw new Error(`${runtimeLabel} ACP authenticate failed: no supported non-interactive auth method (advertised=${JSON.stringify([...ids])})`);
}

function extractSessionId(value: unknown): string | undefined {
  const direct = value && typeof value === "object" ? value as SessionResponse : undefined;
  if (typeof direct?.sessionId === "string") return direct.sessionId;
  if (typeof direct?.session_id === "string") return direct.session_id;
  const result = (value && typeof value === "object" ? (value as { result?: unknown }).result : undefined);
  const nested = result && typeof result === "object" ? result as SessionResponse : undefined;
  if (typeof nested?.sessionId === "string") return nested.sessionId;
  if (typeof nested?.session_id === "string") return nested.session_id;
  return undefined;
}
