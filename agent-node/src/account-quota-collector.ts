// #5910 PR1 —— 账号额度的**进程内采集状态**（Node 侧接线用，只做 Claude）。
//
// 行为以 PR #4037 正文的「四条说明」为准（负责人 2026-12-01 第 5 轮已把 5 处意见并入）：
//   1. 盐按 (serverUrl, networkId) 分开存；合法值才写，换 Hub/网络才清；拿到盐后补报一次。
//   2. 过期用**当前时间** vs resets_at；account 档无 resets_at 24 小时后过期；
//      有过读数之后每次带快照都报完整对象（过期窗口剔除、空了 `windows: []`），
//      只有「从没有过证据」且首次 null 已成功送达之后才省略。
//   3. 合并：标识都为空且没换账号/登录态/provider ⇒ 同窗口合并；否则先清。
//   4. 只收 `type === "rate_limit_event"`；异常不打断消息循环；首次 null 以返回 ok 为准。
//   5. api_key 判据写死（AccountInfo）；不支持的 runtime 只报 null，不猜 provider。
//
// 红线：不落盘、不进日志、不读任何登录文件；没有 email 时 fingerprint 就是 null。

import {
  acceptHubAccountSalt,
  accountFingerprint,
  buildAccountQuota,
  claudeRateLimitEventToWindows,
  mergeWindowReadings,
  type AccountLoginState,
  type AccountProviderKind,
  type AccountQuota,
  type AccountQuotaSource,
  type QuotaWindow,
} from "./account-quota.js";

interface ProviderState {
  provider: AccountProviderKind;
  loginState: AccountLoginState;
  windows: QuotaWindow[];
  source: AccountQuotaSource;
  rawAccountId: string | null;
  accountEmail: string | null;
  /** 是否曾经拿到过任何证据（读数 / 账号信息）。决定「能不能省略这一格」。 */
  everHadEvidence: boolean;
  /** 最近一次合并读数的时刻（ms）—— 外层 observed_at 用它。 */
  updatedAt: number;
}

export interface QuotaHubIdentity {
  serverUrl: string;
  networkId: string;
}

const states = new Map<AccountProviderKind, ProviderState>();
/** 盐按来源分开存（同一个进程可能连两个 Hub / 两个网络）。 */
const salts = new Map<string, string>();
/** Claude runtime 当前用的是订阅账号还是 API Key（由 AccountInfo 决定，默认 claude）。 */
let activeClaudeProvider: AccountProviderKind = "claude";
/** AccountInfo 是权威来源；一旦拿到，env 兜底不再改判。 */
let accountInfoSeen = false;
/** 首次「明确 null」是否已经成功送达；失败就下次再报。 */
let firstNullDelivered = false;
let firstNullPending = false;
let saltRefreshPending = false;

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const ACCOUNT_MS = 24 * 60 * 60 * 1000;

function identityKey(identity: QuotaHubIdentity): string {
  return `${identity.serverUrl}\n${identity.networkId}`;
}

/**
 * `report_status` 的返回体带盐（每网络懒生成）。
 *   · 合法盐 → 按来源写入；
 *   · 没有合法盐（draining / 老 Hub / 失败返回体）→ **不动**该来源的旧盐。
 */
export function noteAccountQuotaReportResult(result: unknown, identity?: QuotaHubIdentity | null): void {
  if (!identity) return;
  const key = identityKey(identity);
  const had = salts.has(key);
  const raw = result && typeof result === "object" ? (result as Record<string, unknown>).quota_salt : undefined;
  const value = acceptHubAccountSalt(raw);
  if (!value) return;
  salts.set(key, value);
  // 说明 b —— 之前没盐、且已经有读数（那次指纹只能是 null）⇒ 拿到盐后补报一次。
  if (!had && anyProviderHasReadings()) saltRefreshPending = true;
}

function anyProviderHasReadings(): boolean {
  for (const s of states.values()) if (s.windows.length > 0) return true;
  return false;
}

export function currentAccountQuotaHubSalt(identity?: QuotaHubIdentity | null): string | null {
  if (identity) return salts.get(identityKey(identity)) ?? null;
  if (salts.size === 1) return [...salts.values()][0];
  return null;
}

/** 取一次「需要补报」的信号（拿到盐之前已有读数）。 */
export function consumeAccountQuotaSaltRefresh(): boolean {
  if (!saltRefreshPending) return false;
  saltRefreshPending = false;
  return true;
}

/** 只做 Claude；其余 runtime（opencode / grok / codex / agy）不猜 provider。 */
export function accountQuotaProviderForRuntime(runtime: string | null | undefined): AccountProviderKind | null {
  return String(runtime ?? "").startsWith("claude") ? activeClaudeProvider : null;
}

/**
 * Claude 子进程实际拿到的 env（config.json 的 env 已注入 process.env）里，是否明显是 API Key / 第三方端点。
 * 只看 Anthropic 相关变量；`ANTHROPIC_BASE_URL` 指向非 api.anthropic.com 视为第三方端点。
 */
export function accountQuotaEnvSuggestsApiKey(env: NodeJS.ProcessEnv = process.env): boolean {
  const nonEmpty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  if (nonEmpty(env.ANTHROPIC_API_KEY)) return true;
  if (nonEmpty(env.ANTHROPIC_AUTH_TOKEN)) return true;
  const base = typeof env.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL.trim() : "";
  if (!base) return false;
  try {
    return new URL(base).hostname !== "api.anthropic.com";
  } catch {
    return true;
  }
}

/** 没有 AccountInfo 时的兜底：env 指向 API Key / 第三方端点 ⇒ 改报 api_key（并清掉订阅账号的旧窗口）。 */
export function noteClaudeRuntimeEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (accountInfoSeen) return;
  if (!accountQuotaEnvSuggestsApiKey(env)) return;
  if (activeClaudeProvider !== "api_key") {
    clearProvider(activeClaudeProvider);
    activeClaudeProvider = "api_key";
  }
  // 已经知道是 API Key：要能报出 provider（不是「还没读到」）。
  const state = stateFor("api_key", "none");
  state.everHadEvidence = true;
  state.loginState = "unknown";
  state.windows = [];
}

function stateFor(provider: AccountProviderKind, source: AccountQuotaSource): ProviderState {
  let s = states.get(provider);
  if (!s) {
    s = { provider, loginState: "unknown", windows: [], source, rawAccountId: null, accountEmail: null, everHadEvidence: false, updatedAt: 0 };
    states.set(provider, s);
  }
  return s;
}

/** 换 provider / 换账号 ⇒ 清窗口（不跨账号合并）。 */
function clearProvider(provider: AccountProviderKind): void {
  const s = states.get(provider);
  if (!s) return;
  s.windows = [];
  s.updatedAt = 0;
}

export function setAccountQuotaIdentity(provider: AccountProviderKind, rawAccountId: string | null): void {
  const s = stateFor(provider, "none");
  const next = rawAccountId ? String(rawAccountId).trim() || null : null;
  if (s.rawAccountId !== next) {
    clearProvider(provider);
    s.rawAccountId = next;
    s.everHadEvidence = true; // 有过账号信息 ⇒ 以后每次都要报（哪怕窗口空）
  }
}

function mergeInto(state: ProviderState, incoming: QuotaWindow[], now: number): void {
  // 合并前先丢过期旧窗口：否则旧 resets_at / exhausted 会被带进新读数（第 5 轮 ③-2）。
  state.windows = state.windows.filter((w) => !windowExpired(w, now));
  for (const w of incoming) {
    const idx = state.windows.findIndex((cur) => cur.kind === w.kind);
    if (idx === -1) state.windows.push(w);
    else state.windows[idx] = mergeWindowReadings(state.windows[idx], w);
  }
  state.updatedAt = now;
  state.everHadEvidence = true;
}

/** Claude SDK 的 `rate_limit_event`（其它消息忽略，返回 false；异常不抛出）。 */
export function ingestClaudeProviderMessage(message: unknown, now: Date = new Date()): boolean {
  try {
    if (!message || typeof message !== "object") return false;
    if ((message as Record<string, unknown>).type !== "rate_limit_event") return false;
    const mapped = claudeRateLimitEventToWindows(message, now);
    if (mapped.length === 0) return false;
    const provider = activeClaudeProvider;
    const state = stateFor(provider, "claude_rate_limit_event");
    state.source = "claude_rate_limit_event";
    state.loginState = "logged_in";
    mergeInto(state, mapped, now.getTime());
    return true;
  } catch {
    return false;
  }
}

export interface ClaudeAccountInfo {
  email?: string | null;
  organization?: string | null;
  subscriptionType?: string | null;
  tokenSource?: string | null;
  apiKeySource?: string | null;
  apiProvider?: string | null;
}

/**
 * Claude `AccountInfo`（0.3.289 sdk.d.ts）：没有账号 id。
 *   · `apiProvider` 不是 firstParty，或有 `apiKeySource` ⇒ api_key；
 *   · 有 email / subscriptionType ⇒ 订阅账号（claude）；
 *   · 字段缺失 ⇒ unknown（不当成已登录）。
 * 指纹输入 = 小写去空白 email + organization，只在内存。
 */
export function ingestClaudeAccountInfo(info: unknown): boolean {
  if (!info || typeof info !== "object") return false;
  const i = info as ClaudeAccountInfo;
  const email = typeof i.email === "string" && i.email.trim() ? i.email.trim() : null;
  const org = typeof i.organization === "string" && i.organization.trim() ? i.organization.trim() : null;
  const apiKeySource = typeof i.apiKeySource === "string" && i.apiKeySource.trim() ? i.apiKeySource.trim() : null;
  const apiProvider = typeof i.apiProvider === "string" && i.apiProvider.trim() ? i.apiProvider.trim() : null;
  accountInfoSeen = true;
  const isApiKey = !!apiKeySource || (!!apiProvider && apiProvider !== "firstParty");
  const provider: AccountProviderKind = isApiKey ? "api_key" : (email || i.subscriptionType ? "claude" : "unknown");
  if (provider !== activeClaudeProvider) {
    clearProvider(activeClaudeProvider);
    activeClaudeProvider = provider;
  }
  const state = stateFor(provider, "none");
  const nextId = email ? `${email.toLowerCase()}|${org ?? ""}` : null;
  // 账号标识变了 ⇒ 先清窗口（不跨账号合并）。
  if (state.rawAccountId !== null && nextId !== null && state.rawAccountId !== nextId) clearProvider(provider);
  state.accountEmail = email;
  state.rawAccountId = nextId;
  state.loginState = provider === "unknown" ? "unknown" : "logged_in";
  state.everHadEvidence = true;
  state.updatedAt = Date.now();
  return true;
}

/** 登录态变化（登出清窗口与账号痕迹；不覆盖读数来源）。 */
export function setAccountQuotaLoginState(provider: AccountProviderKind, loginState: AccountLoginState): void {
  const s = stateFor(provider, "none");
  s.loginState = loginState;
  s.everHadEvidence = true;
  if (loginState === "logged_out") {
    s.windows = [];
    s.rawAccountId = null;
    s.accountEmail = null;
    s.updatedAt = 0;
  }
}

/** 说明 2：用**当前时间** vs resets_at；account 档无 resets_at 24 小时后过期。 */
export function windowExpired(w: QuotaWindow, nowMs: number): boolean {
  if (w.resets_at) {
    const reset = Date.parse(w.resets_at);
    return Number.isFinite(reset) && reset <= nowMs;
  }
  const born = Date.parse(w.observed_at);
  if (!Number.isFinite(born)) return true;
  if (w.kind === "5h") return nowMs - born > FIVE_HOURS_MS;
  if (w.kind === "week") return nowMs - born > WEEK_MS;
  return nowMs - born > ACCOUNT_MS;
}

function liveWindows(state: ProviderState, nowMs: number): QuotaWindow[] {
  return state.windows.filter((w) => !windowExpired(w, nowMs));
}

/**
 * 该 provider 当下要上报的完整对象；`undefined` = 这个进程还没有任何证据。
 * 外层 `observed_at` 用读数时间（updatedAt），不是 now。
 */
export function accountQuotaSnapshotField(
  provider: AccountProviderKind,
  opts: { now?: Date } = {},
): AccountQuota | undefined {
  const state = states.get(provider);
  if (!state || !state.everHadEvidence) return undefined;
  const now = opts.now ?? new Date();
  return buildAccountQuota({
    provider,
    loginState: state.loginState,
    rawAccountId: state.rawAccountId,
    accountEmail: state.accountEmail,
    networkSalt: currentAccountQuotaHubSalt(),
    windows: liveWindows(state, now.getTime()),
    source: state.source,
    now: state.updatedAt > 0 ? new Date(state.updatedAt) : now,
  }) ?? undefined;
}

/**
 * 心跳里直接摊开用（说明 2/5）：
 *   · 有过证据 ⇒ 每次都给完整对象（过期窗口已剔除，空了 `windows: []`）；
 *   · 从没有过证据 ⇒ 只报一次 `account_quota: null`（不支持 runtime 也报），
 *     且以 `report_status` 返回 ok 为准；失败就下次再报。
 */
export function accountQuotaSnapshotSpread(
  runtime: string | null | undefined,
  opts: { now?: Date } = {},
): { account_quota?: AccountQuota | null } {
  const provider = accountQuotaProviderForRuntime(runtime);
  const value = provider ? accountQuotaSnapshotField(provider, { now: opts.now }) : undefined;
  if (value) return { account_quota: value };
  if (!firstNullDelivered) {
    firstNullPending = true;
    return { account_quota: null };
  }
  return {};
}

/** 首次 null 是否送达：只有 `report_status` 返回 ok 才算（失败下次再报）。 */
export function confirmAccountQuotaSnapshotDelivered(ok: boolean): void {
  if (!firstNullPending || !ok) return;
  firstNullPending = false;
  firstNullDelivered = true;
}

/** 仅测试用：清空进程内状态。 */
export function resetAccountQuotaCollectorForTests(): void {
  states.clear();
  salts.clear();
  activeClaudeProvider = "claude";
  accountInfoSeen = false;
  firstNullDelivered = false;
  firstNullPending = false;
  saltRefreshPending = false;
}

export { accountFingerprint as __accountFingerprintForTests };
