// Antigravity CLI（agy）的回合执行：复用 grok 的 ACP 回合实现，只换启动参数与模型策略。
//
// 为什么复用而不是复制：ACP 的 initialize / session/new|load / 事件归约 / 容量重试已经在
// grok-build-acp/runtime.ts 里跑过真机；复制一份会变成第二份协议实现（本仓有过镜像漂移的前车之鉴）。
// 差异点有三个：
//   · 子进程是 `agy acp`（grok 是 `grok agent stdio`，并且带 -m）；
//   · agy 的 `session/set_model` 语义没验证过 —— 不读回、不 fail-closed，按 argv 记 modelSource；
//   · authenticate 选哪个方式：grok 内置的两条规则（xai.api_key / cached_token）只认识
//     grok 自己的 method id，agy advertise 的是 oauth-personal / oauth-business /
//     gemini-api-key / agent-platform，一个都不在那张表里——复用时漏了这点，真机上
//     admin 已经 `agy acp --login` 登录过（`agy models` 能正常列出模型）仍然每次报
//     "no supported non-interactive auth method"。优先级：oauth-personal（最常见的
//     人类直接登录场景）> oauth-business > agent-platform；不选 gemini-api-key——
//     那个要配套传 key，我们目前没有接这条，选了也只会在另一处失败，不如一开始
//     不选，让真正可用的方式先试。
import { runGrokAcpTurn, type GrokAcpTurnOptions, type GrokAcpTurnResult } from "../grok-build-acp/runtime";
import {
  createAcpWarmSessionManager,
  DEFAULT_ACP_WARM_IDLE_TTL_MS,
  resolveAcpWarmIdleTtlMs,
  type AcpWarmSessionManager,
  type AcpWarmSessionManagerOptions,
} from "../grok-build-acp/warm-session";
import { AgyProviderFailure, agyProviderFailure, possibleAgyNotice } from "./provider-notice";
export { AgyProviderFailure } from "./provider-notice";
import { agyLiveReplyStart, agyStripReplay, rememberAgyReply, seedAgyReplaysFromLoad } from "./replay";
import { agyBinary } from "./readiness";
import { AGY_ACP_ARGV } from "./session";
import {
  applyPostTurnStderrMcpFailure,
  clearAgySessionMcpHealth,
  evaluateAgyMcpHealth,
  formatAgyMcpHealthAlert,
  getAgySessionMcpHealth,
  recordAgySessionMcpHealth,
  type AgyMcpHealthSummary,
} from "./mcp-health";
import {
  finalizeAgyMcpSelfHeal,
  prepareAgyMcpSelfHeal,
  type AgyMcpSelfHealOptions,
  type AgyMcpSelfHealOutcome,
} from "./mcp-self-heal";
import {
  AgyBackgroundTurnTracker,
  appendIncompleteBackgroundNotice,
  buildBackgroundContinuationPrompt,
  DEFAULT_AGY_BG_DELAY_MS,
  DEFAULT_AGY_BG_MAX_ROUNDS,
  DEFAULT_AGY_BG_MAX_WAIT_MS,
  sleepWithAbort,
  type AgyBackgroundContinuationOptions,
} from "./background-turn";
export {
  AGY_INCOMPLETE_BACKGROUND_TAG,
  AgyBackgroundTurnTracker,
  DEFAULT_AGY_BG_DELAY_MS,
  DEFAULT_AGY_BG_MAX_ROUNDS,
  DEFAULT_AGY_BG_MAX_WAIT_MS,
  type AgyBackgroundContinuationOptions,
  type AgyBackgroundWorkSnapshot,
} from "./background-turn";

export {
  clearAgySessionMcpHealth,
  evaluateAgyMcpHealth,
  formatAgyMcpHealthAlert,
  getAgySessionMcpHealth,
  mcpHealthSnapshotField,
  probeRemoteCommhubMcp,
  recordAgySessionMcpHealth,
  type AgyMcpHealthSummary,
  type AgyMcpServerHealth,
  type AgyMcpServerStatus,
} from "./mcp-health";
export {
  AgyMcpSelfHealController,
  DEFAULT_AGY_MCP_SELF_HEAL_BASE_COOLDOWN_MS,
  DEFAULT_AGY_MCP_SELF_HEAL_CIRCUIT_OPEN_MS,
  DEFAULT_AGY_MCP_SELF_HEAL_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_AGY_MCP_SELF_HEAL_MAX_COOLDOWN_MS,
  DEFAULT_AGY_MCP_SELF_HEAL_MAX_REBUILDS_IN_WINDOW,
  DEFAULT_AGY_MCP_SELF_HEAL_WINDOW_MS,
  formatAgyMcpSelfHealLog,
  getWarmSessionMcpSelfHealController,
  isSelfHealEligibleMcpHealth,
  resetWarmSessionMcpSelfHealController,
  resolveAgyMcpSelfHealEnabled,
  type AgyMcpSelfHealConfig,
  type AgyMcpSelfHealOptions,
  type AgyMcpSelfHealOutcome,
  type AgyMcpSelfHealSkipReason,
} from "./mcp-self-heal";

export {
  agyReplyHistorySizeForTests,
  agyStripReplay,
  agyStripReplayedPrefix,
  forgetAgyReplayEvidence,
  forgetAgySession,
  rememberAgyReply,
  seedAgyReplaysFromLoad,
} from "./replay";

/** 导出供测试直接断言，不用拼 initialize 响应去跑真实握手。 */
export const AGY_AUTH_METHOD_PREFERENCE = ["oauth-personal", "oauth-business", "agent-platform"] as const;

/** #6005 — 默认空闲 60 分钟自动回收常驻 `agy acp` 子进程（支持 env 覆盖，0 = 关闭保活）。 */
export const DEFAULT_AGY_WARM_IDLE_TTL_MS = DEFAULT_ACP_WARM_IDLE_TTL_MS;

/**
 * #6005 — 标准 ACP 的 `agy` 不发 Grok 专有的 `_x.ai/session/prompt_complete`；
 * 默认保留 50ms 极短尾包安全窗口（较原 15s 快 300×，可接住 stdio 管道在 response 后微延迟到达的尾包），
 * 并支持调用方通过 `opts.drainMs` 显式覆盖。
 */
export const DEFAULT_AGY_PROMPT_DRAIN_MS = 50;

export function resolveAgyWarmIdleTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return resolveAcpWarmIdleTtlMs(env.ANET_AGY_WARM_IDLE_TTL_MS, DEFAULT_AGY_WARM_IDLE_TTL_MS);
}

export function createAgyWarmSessionManager(
  opts: AcpWarmSessionManagerOptions = {},
): AcpWarmSessionManager {
  return createAcpWarmSessionManager({
    ...opts,
    idleTtlMs: opts.idleTtlMs ?? resolveAgyWarmIdleTtlMs(),
  });
}

let defaultAgyWarmSession: AcpWarmSessionManager | null = null;

/** 进程级默认热保活管理器（由 `cli.ts` `processWithAntigravity` 复用并在 `shutdown()` 关闭）。 */
export function getDefaultAgyWarmSession(): AcpWarmSessionManager {
  if (!defaultAgyWarmSession || defaultAgyWarmSession.isClosed()) {
    defaultAgyWarmSession = createAgyWarmSessionManager();
  }
  return defaultAgyWarmSession;
}

/** 仅淘汰当前热实例（例如清会话 / 热密钥更新），管理器仍可供后续回合重建。 */
export async function invalidateAgyWarmSession(reason?: string): Promise<void> {
  const sid = defaultAgyWarmSession?.currentSessionId();
  clearAgySessionMcpHealth(sid);
  if (!defaultAgyWarmSession) return;
  await defaultAgyWarmSession.invalidate(reason);
}

/** 节点退出或计划重启时彻底关闭热保活子进程，零孤儿进程残留。 */
export async function closeAgyWarmSession(reason?: string): Promise<void> {
  const mgr = defaultAgyWarmSession;
  defaultAgyWarmSession = null;
  clearAgySessionMcpHealth();
  if (!mgr) return;
  await mgr.close(reason);
}

export type AgyTurnOptions = Omit<GrokAcpTurnOptions, "argv" | "enforceModelReadback" | "onPromptReady" | "onSessionReady"> & {
  /** 测试/多版本并行用；默认 AGY_BIN 或 PATH 里的 agy。 */
  binary?: string;
  /** #6005 — 置 true 时使用进程级默认热保活管理器（若已显式传 warmSession 则优先用前者）。 */
  keepAlive?: boolean;
  /** #6385 — 每次会话初始化或复用完成时上报 commhub MCP 健康摘要（只观测，不重建会话）。 */
  onMcpHealth?: (summary: AgyMcpHealthSummary) => void;
  /** #6385 — 远程 commhub MCP 健康探测的自定义 fetch（测试注入用）。 */
  mcpProbeFetch?: typeof fetch;
  /** #6385 — 远程 commhub MCP 健康探测超时（默认 5000ms）。 */
  mcpProbeTimeoutMs?: number;
  /** #6385 — 热复用健康会话的最小重探间隔（默认 60s；0 表示每次热复用均重探）。 */
  mcpWarmReprobeIntervalMs?: number;
  /** #6386 — 远程 commhub MCP 异常时的受控自动重建自愈配置（传 false 可关闭）。 */
  mcpSelfHeal?: false | AgyMcpSelfHealOptions;
  /** #3822 — 后台命令/工具未完结即 end_turn 时的同会话有界续跑配置（传 false 可关闭）。 */
  backgroundContinuation?: false | AgyBackgroundContinuationOptions;
};

export type AgyTurnResult = GrokAcpTurnResult & {
  /** #6385 — 本轮会话初始化/复用检测到的 commhub MCP 健康摘要。 */
  mcpHealth?: AgyMcpHealthSummary;
  /** #6386 — 本轮触发/跳过/完成远程 commhub MCP 自愈重建的结果摘要。 */
  mcpSelfHeal?: AgyMcpSelfHealOutcome;
};

/**
 * 换新会话重做成功时，回复前面要带这句话（负责人 review 第 3 条）：
 * 否则用户看到的是一条普通回复，实际上下文已经被换掉了 —— 属于「悄悄丢上下文」。
 */
export const AGY_FRESH_SESSION_RETRY_NOTE =
  "（上个会话没有生成新内容，已换新会话重做，之前聊过的内容它可能不记得）";

/** 换会话重做后的回复：带人话前缀，正文原样。 */
export function withFreshSessionRetryNote(reply: string): string {
  return `${AGY_FRESH_SESSION_RETRY_NOTE}\n${reply}`;
}

/** 这一轮只有回放、没有新内容时抛这个（给用户看的是人话，错误码只进结构化字段/日志）。 */
export class AgyReplayOnlyError extends Error {
  readonly code = "agy_replay_only_no_new_content";
  constructor() {
    super("这次没有生成新内容，请重发一次；如果反复出现，换一个新会话");
    this.name = "AgyReplayOnlyError";
  }
}

export async function runAgyAcpTurn(opts: AgyTurnOptions): Promise<AgyTurnResult> {
  return runAgyAttempt(opts, false);
}

// Each attempt owns its live buffer, stderr and MCP observations. The retry
// reloads the conversation, but never reuses the failed child's token source.
async function runAgyAttempt(opts: AgyTurnOptions, authRetry: boolean): Promise<AgyTurnResult> {
  const warmSession = opts.warmSession ?? (opts.keepAlive ? getDefaultAgyWarmSession() : undefined);
  const nowFn = (opts.mcpSelfHeal && opts.mcpSelfHeal.now) ? opts.mcpSelfHeal.now : Date.now;
  const bgCfg = opts.backgroundContinuation === false ? null : (opts.backgroundContinuation ?? {});
  const bgNow = bgCfg?.now ?? nowFn;
  const turnStartedAt = bgNow();
  // #6386 (PR2) — Pre-turn controlled self-heal (max 1 rebuild/turn, backoff + circuit breaker).
  const preparedSelfHeal = await prepareAgyMcpSelfHeal({
    warmSession,
    sessionId: opts.sessionId,
    mcpServers: opts.mcpServers,
    mcpSelfHeal: opts.mcpSelfHeal,
    env: opts.env,
    mcpProbeFetch: opts.mcpProbeFetch,
    mcpProbeTimeoutMs: opts.mcpProbeTimeoutMs,
    warn: opts.warn,
    now: nowFn,
  });
  let connecting = false;
  const turnStderrLines: string[] = [];
  let observedMcpHealth: AgyMcpHealthSummary | undefined;
  const emitMcpHealth = (sessionId: string, summary: AgyMcpHealthSummary, checkedAtMs: number) => {
    observedMcpHealth = summary;
    recordAgySessionMcpHealth(sessionId, summary, checkedAtMs);
    const alert = formatAgyMcpHealthAlert(summary);
    if (alert) opts.warn?.(alert);
    try {
      opts.onMcpHealth?.(summary);
    } catch {
      /* never let MCP health observer break turn execution */
    }
  };
  const runSingleRound = async (
    roundOpts: { prompt: string; sessionId?: string; timeoutMs?: number; isContinuation: boolean },
  ) => {
    const tracker = new AgyBackgroundTurnTracker();
    let pendingSession: string | undefined;
    let pendingText = "";
    let heldTail = "";
    const turnRaw = await runGrokAcpTurn({
      ...opts,
      prompt: roundOpts.prompt,
      sessionId: roundOpts.sessionId,
      timeoutMs: roundOpts.timeoutMs,
      warmSession,
      onSubmitted: roundOpts.isContinuation ? undefined : opts.onSubmitted,
      onConsumed: roundOpts.isContinuation ? undefined : opts.onConsumed,
      onPhase: phase => {
        connecting = phase === "connecting";
        opts.onPhase?.(phase);
      },
      onStderr: (line) => {
        if (turnStderrLines.length < 64) turnStderrLines.push(line);
        opts.onStderr?.(line);
      },
      onSessionReady: roundOpts.isContinuation ? undefined : async ({ sessionId, reusedWarm, requestedSessionId, initResponse, sessionResponse }) => {
        const prior = getAgySessionMcpHealth(sessionId);
        const nowMs = nowFn();
        const summary = await evaluateAgyMcpHealth({
          mcpServers: opts.mcpServers,
          sessionId,
          phase: reusedWarm || Boolean(requestedSessionId) ? "session_reuse" : "session_init",
          reusedWarm,
          initResponse,
          sessionResponse,
          stderrLines: turnStderrLines,
          priorSessionHealth: reusedWarm ? prior?.summary ?? null : null,
          priorCheckedAtMs: reusedWarm ? prior?.checkedAtMs ?? null : null,
          nowMs,
          probeFetch: opts.mcpProbeFetch,
          probeTimeoutMs: opts.mcpProbeTimeoutMs,
          warmReprobeIntervalMs: opts.mcpWarmReprobeIntervalMs,
        });
        emitMcpHealth(sessionId, summary, nowMs);
      },
      onPromptReady: (sessionId, replay) => {
        pendingSession = sessionId;
        pendingText = "";
        heldTail = "";
        if (replay && !agyProviderFailure(replay, 1)) seedAgyReplaysFromLoad(sessionId, replay);
      },
      onLiveUpdate: (update) => {
        tracker.observe(update);
        if (!opts.onLiveUpdate) return;
        const content = update.content as { type?: string; text?: string } | undefined;
        if (update.sessionUpdate !== "agent_message_chunk" ||
            content?.type !== "text" || typeof content.text !== "string") {
          opts.onLiveUpdate(update);
          return;
        }
        let text = content.text;
        if (pendingSession) {
          pendingText += text;
          const start = agyLiveReplyStart(pendingText, pendingSession);
          if (start === undefined || possibleAgyNotice(start)) return;
          pendingSession = undefined;
          pendingText = "";
          text = start;
        }
        // A warning can span chunks after normal output. Hold only the suspect
        // suffix until the completed turn distinguishes a banner from prose.
        const warning = text.indexOf("⚠");
        if (heldTail || warning >= 0) {
          const split = heldTail ? 0 : warning;
          heldTail += text.slice(split);
          text = text.slice(0, split);
        }
        if (text) opts.onLiveUpdate({ ...update, content: { ...content, text } });
      },
      // 报错/日志里的运行时名必须是 antigravity：共用 ACP 客户端但不能共用文案，
      // 否则 agy 节点报错会写 "grok ACP ... ~/.grok/sessions/"（真机踩过）。
      runtimeLabel: opts.runtimeLabel ?? "antigravity",
      binary: opts.binary ?? agyBinary(),
      argv: [...AGY_ACP_ARGV],
      // agy 走标准 ACP（不发 Grok 专有的 `_x.ai/session/prompt_complete`）；
      // 默认保留 50ms 极短尾包安全窗口（替代原 15s 等待），接住微延迟尾包且支持 opts.drainMs 覆盖。
      drainMs: opts.drainMs ?? DEFAULT_AGY_PROMPT_DRAIN_MS,
      // 2026-11-20：切模型是真的（负责人真机验证），但 agy 不发 model 事件，只能以
      // session/set_model 调用结果为准；不能再用「不读回、按 argv 记」那套。
      trustSetModelResult: true,
      // 真机实测（2026-11-20）：agy 的 ACP server 是 Go 写的，initialize 的
      // protocolVersion 字段类型是 int，Grok 默认发的字符串 "1" 在这里会被
      // Go 的 JSON 反序列化拒绝（-32602 unmarshal error）。agy 要数字。
      protocolVersion: 1,
      authMethodPreference: opts.authMethodPreference ?? AGY_AUTH_METHOD_PREFERENCE,
    });
    const { handshakeReplayText: _load, ...result } = turnRaw;
    return { result, tracker, pendingText, heldTail };
  };
  let primary: Awaited<ReturnType<typeof runSingleRound>>;
  try {
    primary = await runSingleRound({
      prompt: opts.prompt,
      sessionId: opts.sessionId,
      timeoutMs: opts.timeoutMs,
      isContinuation: false,
    });
  } catch (err) {
    finalizeAgyMcpSelfHeal({
      prepared: preparedSelfHeal,
      sessionId: opts.sessionId,
      observedMcpHealth,
      turnError: err,
      nowMs: nowFn(),
      warn: opts.warn,
    });
    if (authRetry && (connecting || /\b(?:authenticate|authentication|unauthenticated|401)\b/i.test(String(err)))) {
      if (opts.sessionId) clearAgySessionMcpHealth(opts.sessionId);
      await warmSession?.invalidate("provider_auth_401");
      throw new AgyProviderFailure("PROVIDER_AUTH_FAILED");
    }
    throw err;
  }
  let { result, tracker, pendingText, heldTail } = primary;
  const sessionId = result.sessionId;
  // #6385 — 若 prompt 执行期间 stderr 暴露出 commhub MCP 握手/断连异常，补充降级告警与状态上报。
  const postTurnNow = nowFn();
  const postTurnDegraded = applyPostTurnStderrMcpFailure(observedMcpHealth, turnStderrLines, postTurnNow);
  if (postTurnDegraded) emitMcpHealth(sessionId, postTurnDegraded, postTurnNow);
  const selfHealOutcome = finalizeAgyMcpSelfHeal({
    prepared: preparedSelfHeal,
    sessionId,
    observedMcpHealth,
    nowMs: postTurnNow,
    warn: opts.warn,
  });
  let { text: cleaned, replayOnly } = agyStripReplay(result.replyText ?? "", sessionId);
  if (cleaned !== result.replyText) {
    opts.onStderr?.(`[antigravity] stripped replayed prefix (${(result.replyText ?? "").length - cleaned.length} chars) from session ${String(sessionId).slice(0, 8)}`);
  }
  if (replayOnly && result.stopReason !== "cancelled") {
    // 2026-11-23 —— 绝不能把旧回复当本轮结果发出去；判失败，让人重发/换会话。
    // #6005 —— 同步清理卡在纯回放态的热实例，确保重试/下轮冷启新会话。
    clearAgySessionMcpHealth(sessionId);
    await warmSession?.invalidate("replay_only");
    opts.onStderr?.(`[antigravity] replay-only turn (${(result.replyText ?? "").length} chars of history, no new content) in session ${String(sessionId).slice(0, 8)}`);
    throw new AgyReplayOnlyError();
  }
  // 直到结束才能消歧的短回答（例如又答「好」），只补发一次。
  if (result.stopReason !== "cancelled") {
    const failure = agyProviderFailure(cleaned, result.state.toolCalls);
    if (failure?.code === "PROVIDER_AUTH_FAILED") {
      clearAgySessionMcpHealth(sessionId);
      await warmSession?.invalidate("provider_auth_401");
      if (!authRetry && !opts.shouldSuppressRetry?.()) {
        return runAgyAttempt({ ...opts, warmSession, sessionId: sessionId || opts.sessionId }, true);
      }
    }
    if (failure) throw failure;
  }
  const flushRemaining = (text: string, pText: string, tail: string) => {
    const remaining = pText ? text : tail;
    if (remaining) {
      opts.onLiveUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: remaining } });
    }
  };
  flushRemaining(cleaned, pendingText, heldTail);
  if (result.stopReason !== "cancelled") rememberAgyReply(cleaned, sessionId);

  // #3822 — 后台命令/工具未完结即 end_turn：热会话同 sessionId 有界续跑（每轮独立观测防粘滞），兜底明确标注非终态。
  let pendingBg = tracker.snapshot();
  if (bgCfg && pendingBg.hasPending && result.stopReason !== "cancelled" && !opts.shouldSuppressRetry?.() && !opts.signal?.aborted) {
    const maxRounds = Math.max(0, bgCfg.maxRounds ?? DEFAULT_AGY_BG_MAX_ROUNDS);
    const delayMs = Math.max(0, bgCfg.delayMs ?? DEFAULT_AGY_BG_DELAY_MS);
    const maxWaitMs = Math.max(0, bgCfg.maxWaitMs ?? DEFAULT_AGY_BG_MAX_WAIT_MS);
    const sleepFn = bgCfg.sleep ?? sleepWithAbort;
    const waitStartedAt = bgNow();
    const remainingBudgetMs = () => {
      const waitRem = maxWaitMs - (bgNow() - waitStartedAt);
      const turnRem = typeof opts.timeoutMs === "number" ? opts.timeoutMs - (bgNow() - turnStartedAt) : waitRem;
      return Math.min(waitRem, turnRem);
    };
    if (warmSession && sessionId) {
      for (let round = 1; round <= maxRounds && pendingBg.hasPending; round++) {
        if (opts.signal?.aborted || opts.shouldSuppressRetry?.()) break;
        const budgetBeforeSleep = remainingBudgetMs();
        if (budgetBeforeSleep <= 0) break;
        await sleepFn(Math.min(delayMs, budgetBeforeSleep), opts.signal);
        if (opts.signal?.aborted || opts.shouldSuppressRetry?.()) break;
        const budgetAfterSleep = remainingBudgetMs();
        if (budgetAfterSleep <= 0) break;
        let cont: Awaited<ReturnType<typeof runSingleRound>>;
        try {
          cont = await runSingleRound({
            prompt: buildBackgroundContinuationPrompt(pendingBg),
            sessionId,
            timeoutMs: typeof opts.timeoutMs === "number" ? Math.max(1, budgetAfterSleep) : opts.timeoutMs,
            isContinuation: true,
          });
        } catch (err) {
          if (err instanceof AgyProviderFailure || opts.signal?.aborted) throw err;
          opts.warn?.(`[antigravity] background continuation #${round} failed: ${err instanceof Error ? err.message : String(err)}`);
          break;
        }
        const stripped = agyStripReplay(cont.result.replyText ?? "", cont.result.sessionId);
        if (cont.result.stopReason === "cancelled") {
          result = cont.result;
          cleaned = stripped.text;
          pendingBg = { hasPending: false, count: 0, items: [] };
          break;
        }
        const failure = agyProviderFailure(stripped.text, cont.result.state.toolCalls);
        if (failure) throw failure;
        if (stripped.replayOnly) break;
        if (stripped.text.trim()) {
          result = cont.result;
          cleaned = stripped.text;
          flushRemaining(cleaned, cont.pendingText, cont.heldTail);
          rememberAgyReply(cleaned, cont.result.sessionId);
        }
        pendingBg = cont.tracker.snapshot();
      }
    }
    if (pendingBg.hasPending && result.stopReason !== "cancelled" && !opts.shouldSuppressRetry?.() && !opts.signal?.aborted) {
      const annotated = appendIncompleteBackgroundNotice(cleaned, pendingBg);
      const suffix = annotated.slice(cleaned.length);
      cleaned = annotated;
      if (suffix) {
        opts.onLiveUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: suffix } });
      }
      opts.warn?.(`[antigravity] #3822 turn ended with ${pendingBg.count} unfinished background task(s) in session ${String(sessionId).slice(0, 8)}`);
      opts.onStderr?.(`[antigravity] #3822 incomplete background tasks (${pendingBg.count}) in session ${String(sessionId).slice(0, 8)}`);
    }
  }
  return {
    ...result,
    replyText: cleaned,
    state: { ...result.state, replyText: cleaned },
    ...(observedMcpHealth ? { mcpHealth: observedMcpHealth } : {}),
    ...(selfHealOutcome ? { mcpSelfHeal: selfHealOutcome } : {}),
  };
}
