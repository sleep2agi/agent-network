// #5910 PR1 —— 账号额度的**进程内采集状态**（Node 侧接线用）。
//
// 只做三件事：
//   1. 把 runtime 事件里的读数（Claude `rate_limit_event` / Codex `rate_limits`）归一成窗口，
//      按 kind 合并（协议 §3：同一窗口取较高 used_pct）；
//   2. 记住 Hub 随 `report_status` 返回体下发的每网络盐（只认 64 位小写 hex）；
//   3. 给心跳的 `config_snapshot.account_quota` 提供一个确定形状的字段。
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
  updatedAt: number;
}

const states = new Map<AccountProviderKind, ProviderState>();
let hubSalt: string | null = null;

/** Hub 下发的盐：不是 64 位小写 hex 就当没有（fingerprint 会因此为 null）。 */
export function setAccountQuotaHubSalt(raw: unknown): void {
  hubSalt = acceptHubAccountSalt(raw);
}

export function currentAccountQuotaHubSalt(): string | null {
  return hubSalt;
}

function stateFor(provider: AccountProviderKind, source: AccountQuotaSource): ProviderState {
  let s = states.get(provider);
  if (!s) {
    s = { provider, loginState: "logged_in", windows: [], source, rawAccountId: null, accountEmail: null, updatedAt: 0 };
    states.set(provider, s);
  }
  s.source = source;
  return s;
}

/** 同一 kind 的读数按协议合并（≤2 分钟视为同一窗口取较高值）。 */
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
  const mapped = claudeRateLimitEventToWindows(message, now);
  if (mapped.length === 0) return false;
  const state = stateFor("claude", "claude_rate_limit_event");
  state.loginState = "logged_in";
  mergeInto(state, mapped, now.getTime());
  return true;
}

/** Codex 的 `account/rateLimits/read` 结果或 rollout `token_count.rate_limits`（同形）。 */
export function ingestCodexRateLimits(payload: unknown, now: Date = new Date()): boolean {
  const mapped = codexRateLimitsToWindows(payload, now);
  if (mapped.length === 0) return false;
  const state = stateFor("codex", "codex_push");
  state.loginState = "logged_in";
  mergeInto(state, mapped, now.getTime());
  return true;
}

/** 登录态变化（登出时清窗口，避免界面留着旧额度）。 */
export function setAccountQuotaLoginState(provider: AccountProviderKind, loginState: AccountLoginState): void {
  const state = stateFor(provider, "none");
  state.loginState = loginState;
  if (loginState === "logged_out") {
    state.windows = [];
    state.rawAccountId = null;
    state.accountEmail = null;
  }
}

/**
 * 心跳里 `config_snapshot.account_quota` 的值。没有读数 → undefined（不上报空块）。
 * 每个 runtime 只看自己的 provider，避免把 Claude 的窗口挂到 Codex 节点上。
 */
export function accountQuotaSnapshotField(provider: AccountProviderKind): AccountQuota | undefined {
  const state = states.get(provider);
  if (!state) return undefined;
  if (state.windows.length === 0 && state.loginState === "unknown") return undefined;
  return buildAccountQuota({
    provider,
    loginState: state.loginState,
    rawAccountId: state.rawAccountId,
    accountEmail: state.accountEmail,
    networkSalt: hubSalt,
    windows: state.windows,
    source: state.source,
  }) ?? undefined;
}

/** 仅测试用：清空进程内状态。 */
export function resetAccountQuotaCollectorForTests(): void {
  states.clear();
  hubSalt = null;
}

/** runtime 字符串 → 额度 provider；不支持的 runtime 返回 null（不上报）。 */
export function accountQuotaProviderForRuntime(runtime: string | null | undefined): AccountProviderKind | null {
  const r = String(runtime ?? "");
  if (r.startsWith("claude")) return "claude";
  if (r.startsWith("codex")) return "codex";
  if (r.includes("antigravity")) return "antigravity";
  return null;
}

/** 心跳里直接摊开用：不支持 / 还没读数 → 空对象（旧 Hub 会静默丢弃未知键）。 */
export function accountQuotaSnapshotSpread(runtime: string | null | undefined): { account_quota?: AccountQuota } {
  const provider = accountQuotaProviderForRuntime(runtime);
  if (!provider) return {};
  const q = accountQuotaSnapshotField(provider);
  return q ? { account_quota: q } : {};
}

/** `report_status` 的返回体里带盐（每网络懒生成）：记下来给下一次心跳算指纹。 */
export function noteAccountQuotaReportResult(result: unknown): void {
  if (!result || typeof result !== "object") return;
  setAccountQuotaHubSalt((result as Record<string, unknown>).quota_salt);
}
