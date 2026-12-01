// #5910 PR1 —— 账号额度的**进程内采集状态**（Node 侧接线用）。
//
// 行为以 PR #4037 正文的「四条说明」为准：
//   1. 盐只在拿到合法值时写；换 Hub / 换网络才清；无盐返回不动盐。
//   2. 过期窗口不再上报；外层 observed_at 用读数时间，不用 now。
//   3. 同窗口合并：status 取更重，百分比取较高，observed_at 取较新；exhausted 不补 100。
//   4. 只收 `type === "rate_limit_event"`；ingest 外包 try/catch；进程第一次带快照的上报
//      没读数就明确报 null（不支持的 runtime 也报）；账号变化先清窗口；API Key 报 api_key。
//
// 红线：不落盘、不进日志、不读任何登录文件；没有账号标识时 fingerprint 就是 null。

import {
  acceptHubAccountSalt,
  buildAccountQuota,
  claudeRateLimitEventToWindows,
  codexRateLimitsToWindows,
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
  /** 最近一次合并读数的时刻（ms）—— 外层 observed_at 用它，不用 now。 */
  updatedAt: number;
}

export interface QuotaHubIdentity {
  serverUrl: string;
  networkId: string;
}

const states = new Map<AccountProviderKind, ProviderState>();
/** 盐 + 它的来源；来源变了才清（说明 1）。 */
let salt: { value: string; key: string } | null = null;
/** 进程内是否已经有过一次「带快照的上报」（说明 4：只有第一次允许明确报 null）。 */
let firstSnapshotSent = false;
/** 盐到手后是否需要补报一次（说明 b）。 */
let saltRefreshPending = false;

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function identityKey(identity: QuotaHubIdentity): string {
  return `${identity.serverUrl}\n${identity.networkId}`;
}

/**
 * `report_status` 的返回体带盐（每网络懒生成）。
 *   · 合法盐 → 写入，并记住来源；
 *   · 来源（Hub / 网络）变了 → 先清旧盐；
 *   · 没有合法盐（draining / 老 Hub / 失败返回体）→ **不动**。
 */
export function noteAccountQuotaReportResult(result: unknown, identity?: QuotaHubIdentity | null): void {
  const key = identity ? identityKey(identity) : null;
  if (key && salt && salt.key !== key) salt = null;
  const hadSalt = !!salt;
  const raw = result && typeof result === "object" ? (result as Record<string, unknown>).quota_salt : undefined;
  const value = acceptHubAccountSalt(raw);
  if (value && key) {
    salt = { value, key };
    // 说明 b：之前没有盐、但已经有读数（fingerprint 只能是 null）⇒ 拿到盐后补报一次。
    if (!hadSalt && anyProviderHasReadings()) saltRefreshPending = true;
  }
}

/** 是否有任何 provider 已经采到读数（决定「拿到盐后要不要补报」）。 */
function anyProviderHasReadings(): boolean {
  for (const s of states.values()) if (s.windows.length > 0) return true;
  return false;
}

/**
 * 取一次「需要补报」的信号：拿到盐之前已经有读数，指纹报的是 null。
 * 调用方拿到 true 后**补报一次**（同 status），之后就为 false。
 */
export function consumeAccountQuotaSaltRefresh(): boolean {
  if (!saltRefreshPending) return false;
  saltRefreshPending = false;
  return true;
}

export function currentAccountQuotaHubSalt(): string | null {
  return salt?.value ?? null;
}

/** runtime → provider；apiKeyMode 时一律 api_key（说明 4）。 */
export function accountQuotaProviderForRuntime(
  runtime: string | null | undefined,
  opts: { apiKeyMode?: boolean } = {},
): AccountProviderKind | null {
  if (opts.apiKeyMode) return "api_key";
  const r = String(runtime ?? "");
  if (r.startsWith("claude")) return "claude";
  if (r.startsWith("codex")) return "codex";
  if (r.includes("antigravity")) return "antigravity";
  return null;
}

/** 用 API Key / 自定义 base URL 的节点不是订阅账号（说明 4）。 */
export function accountQuotaApiKeyMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const has = (name: string) => {
    const v = env[name];
    return typeof v === "string" && v.trim().length > 0;
  };
  return has("ANTHROPIC_API_KEY") || has("OPENAI_API_KEY") || has("CODEX_API_KEY");
}

function stateFor(provider: AccountProviderKind, source: AccountQuotaSource): ProviderState {
  let s = states.get(provider);
  if (!s) {
    // 没有证据时一律 unknown（说明 4），不要默认成已登录。
    s = { provider, loginState: "unknown", windows: [], source, rawAccountId: null, accountEmail: null, updatedAt: 0 };
    states.set(provider, s);
  }
  return s;
}

/** 账号标识变化 ⇒ 先清窗口再记新值（说明 3/4）。 */
export function setAccountQuotaIdentity(provider: AccountProviderKind, rawAccountId: string | null): void {
  const s = stateFor(provider, "none");
  const next = rawAccountId ? String(rawAccountId).trim() || null : null;
  if (s.rawAccountId !== next) {
    s.windows = [];
    s.updatedAt = 0;
  }
  s.rawAccountId = next;
}

function mergeInto(state: ProviderState, incoming: QuotaWindow[], now: number): void {
  for (const w of incoming) {
    const idx = state.windows.findIndex((cur) => cur.kind === w.kind);
    if (idx === -1) state.windows.push(w);
    else state.windows[idx] = mergeWindowReadings(state.windows[idx], w);
  }
  state.updatedAt = now;
}

/**
 * Claude SDK 的 `rate_limit_event`（其他消息原样忽略，返回 false）。
 * 事件本身说明账号是登录态；拿不到账号标识，所以 fingerprint 仍为 null。
 */
export function ingestClaudeProviderMessage(message: unknown, now: Date = new Date()): boolean {
  try {
    if (!message || typeof message !== "object") return false;
    if ((message as Record<string, unknown>).type !== "rate_limit_event") return false;
    const mapped = claudeRateLimitEventToWindows(message, now);
    if (mapped.length === 0) return false;
    const state = stateFor("claude", "claude_rate_limit_event");
    state.source = "claude_rate_limit_event";
    state.loginState = "logged_in";
    mergeInto(state, mapped, now.getTime());
    return true;
  } catch {
    // 只读遥测：任何异常都不许打断消息循环（说明 4）。
    return false;
  }
}

/** Codex 的 `account/rateLimits/read` 结果或 rollout `token_count.rate_limits`（同形）。 */
export function ingestCodexRateLimits(payload: unknown, now: Date = new Date()): boolean {
  try {
    const mapped = codexRateLimitsToWindows(payload, now);
    if (mapped.length === 0) return false;
    const state = stateFor("codex", "codex_push");
    state.source = "codex_push";
    state.loginState = "logged_in";
    mergeInto(state, mapped, now.getTime());
    return true;
  } catch {
    return false;
  }
}

/** 登录态变化（登出清窗口与账号痕迹；不覆盖已有的读数来源）。 */
export function setAccountQuotaLoginState(provider: AccountProviderKind, loginState: AccountLoginState): void {
  const s = stateFor(provider, "none");
  s.loginState = loginState;
  if (loginState === "logged_out") {
    s.windows = [];
    s.rawAccountId = null;
    s.accountEmail = null;
    s.updatedAt = 0;
  }
}

/** 说明 2：过期窗口不再上报。`resets_at` 已过 → 过期；为空按读数时间 + 窗口长度。 */
export function windowExpired(w: QuotaWindow, nowMs: number): boolean {
  if (w.resets_at) {
    const reset = Date.parse(w.resets_at);
    return Number.isFinite(reset) && reset <= nowMs;
  }
  const born = Date.parse(w.observed_at);
  if (!Number.isFinite(born)) return true;
  if (w.kind === "5h") return nowMs - born > FIVE_HOURS_MS;
  if (w.kind === "week") return nowMs - born > WEEK_MS;
  // account 档没有官方长度：不猜，只在 resets_at 缺失时继续保留。
  return false;
}

function liveWindows(state: ProviderState, nowMs: number): QuotaWindow[] {
  return state.windows.filter((w) => !windowExpired(w, nowMs));
}

/**
 * 该 provider 当下要上报的 `account_quota`（没有读数 → undefined）。
 * 外层 `observed_at` 用读数时间（updatedAt），不是 now。
 */
export function accountQuotaSnapshotField(
  provider: AccountProviderKind,
  opts: { now?: Date } = {},
): AccountQuota | undefined {
  const state = states.get(provider);
  if (!state) return undefined;
  const now = opts.now ?? new Date();
  const windows = liveWindows(state, now.getTime());
  // API Key 节点没有窗口，但要明确报出 provider（说明 4），不能让自己消失。
  if (provider !== "api_key" && windows.length === 0 && state.loginState === "unknown") return undefined;
  return buildAccountQuota({
    provider,
    loginState: state.loginState,
    rawAccountId: state.rawAccountId,
    accountEmail: state.accountEmail,
    networkSalt: salt?.value ?? null,
    windows,
    source: state.source,
    now: state.updatedAt > 0 ? new Date(state.updatedAt) : now,
  }) ?? undefined;
}

/**
 * 心跳里直接摊开用（说明 4）：
 *   · 进程**第一次**带快照的上报：没有读数就 `account_quota: null`（不支持 runtime 也报），
 *     让 Hub 清掉重启前的旧账号；
 *   · 之后：没有读数就省略（缺键 = 不变）。
 */
export function accountQuotaSnapshotSpread(
  runtime: string | null | undefined,
  opts: { apiKeyMode?: boolean; now?: Date } = {},
): { account_quota?: AccountQuota | null } {
  const provider = accountQuotaProviderForRuntime(runtime, { apiKeyMode: opts.apiKeyMode });
  if (opts.apiKeyMode) {
    const state = stateFor("api_key", "none");
    state.loginState = "unknown";
    state.windows = [];
    state.rawAccountId = null;
  }
  const value = provider ? accountQuotaSnapshotField(provider, { now: opts.now }) : undefined;
  const first = !firstSnapshotSent;
  firstSnapshotSent = true;
  if (value) return { account_quota: value };
  return first ? { account_quota: null } : {};
}

/** 仅测试用：清空进程内状态。 */
export function resetAccountQuotaCollectorForTests(): void {
  states.clear();
  salt = null;
  firstSnapshotSent = false;
  saltRefreshPending = false;
}
