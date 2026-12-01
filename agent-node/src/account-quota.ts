// 账号登录态 + 窗口额度（5 小时 / 本周 / 账号级）的**纯逻辑**（#5910 PR1）。
//
// 设计来源：`#5910` 协议稿 v0.2（`ANet负责人` 2026-12-01 拍板）。三条红线：
//   1. 只读遥测：不抓屏、不跑 TUI、不为了取数多起进程；
//   2. 绝不外发完整邮箱 / 账号号 / token —— 账号标识只以「每网络盐 + HMAC」派生指纹出现；
//   3. 缺数据就说「看不到」，不用 0% 冒充（null 与 0 必须可区分）。
//
// 本文件不 import react-native / expo，可在 bun 下直接单测。

import { createHmac } from "node:crypto";

export type AccountLoginState = "logged_in" | "logged_out" | "unknown";
export type AccountProviderKind = "claude" | "codex" | "antigravity" | "api_key" | "unknown";
export type QuotaWindowKind = "5h" | "week" | "account";
export type QuotaWindowStatus = "ok" | "exhausted" | "unknown";
export type AccountQuotaSource =
  | "claude_rate_limit_event"
  | "codex_push"
  | "limit_capture"
  | "none";

export interface QuotaWindow {
  kind: QuotaWindowKind;
  /** 已用百分比，0..100 一位小数；null = 窗口存在但比例未知。 */
  used_percent: number | null;
  /** ISO-8601（秒精度，UTC）；null = 未知。 */
  resets_at: string | null;
  status: QuotaWindowStatus;
  /** 该窗口读数时刻（ISO-8601）。 */
  observed_at: string;
}

export interface AccountQuota {
  login_state: AccountLoginState;
  provider: AccountProviderKind;
  /** 16 位小写 hex；null = 无可用标识（agy / 未登录）。 */
  account_fingerprint: string | null;
  /** 掩码邮箱，规则见 maskAccountEmail；无邮箱为 "***"。 */
  account_masked: string;
  windows: QuotaWindow[];
  source: AccountQuotaSource;
  observed_at: string;
}

/** 协议硬上限：整块序列化后不得超过 2 KiB（超了整块丢弃，不上报）。 */
export const ACCOUNT_QUOTA_MAX_BYTES = 2 * 1024;
/** 协议硬上限：窗口数。 */
export const ACCOUNT_QUOTA_MAX_WINDOWS = 2;

const PROVIDERS: readonly AccountProviderKind[] = ["claude", "codex", "antigravity", "api_key", "unknown"];
const KIND_LABEL: Record<QuotaWindowKind, string> = { "5h": "5h", week: "week", account: "account" };

/**
 * 掩码规则（协议写死，不要再改口径）：
 *   - 本地名首字符 + "***" + "@域名"：`ab@x.com` → `a***@x.com`
 *   - 本地名只有 1 个字符时全部打码：`a@x.com` → `***@x.com`
 *   - 无邮箱 / 解析不出 → `***`
 * 单测覆盖这三种情况（见 account-quota.test.ts）。
 */
export function maskAccountEmail(email: string | null | undefined): string {
  if (typeof email !== "string") return "***";
  const trimmed = email.trim();
  if (!trimmed) return "***";
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return "***";
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  // 域名必须像域名：label(.label)+，每个 label 首尾不许是连字符。
  // 挡掉 `a***@<img/src=x>`、`a***@sk-ant-secret`、`a***@x.com/../token` 这类。
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(domain)) return "***";
  if (local.length <= 1) return `***@${domain}`;
  return `${[...local][0]}***@${domain}`;
}

/**
 * Hub 下发的盐只认 **64 位小写 hex**（`newQuotaSalt()` 的形状）。其它任何值一律当没有：
 * 拿一个不合法的盐去算指纹会把「不可关联」变成可猜（例如盐为空串时 HMAC 退化成公开前缀）。
 */
export function acceptHubAccountSalt(raw: unknown): string | null {
  return typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw) ? raw : null;
}

/**
 * 账号指纹：`HMAC-SHA256(每网络盐, provider + ':' + rawAccountId)` 取前 16 hex。
 * 盐由 Hub 随 `report_status` 返回体下发（每网络懒生成、不轮换），因此同一账号在不同网络得到
 * 不同指纹 —— 跨网络不可关联。原始账号标识**永不外发**。
 */
export function accountFingerprint(
  provider: AccountProviderKind,
  rawAccountId: string | null | undefined,
  networkSalt: string | null | undefined,
): string | null {
  if (!rawAccountId || !networkSalt) return null;
  const id = String(rawAccountId).trim();
  if (!id) return null;
  const mac = createHmac("sha256", networkSalt);
  mac.update(`${provider}:${id}`);
  return mac.digest("hex").slice(0, 16);
}

/** 把 0–1 的 utilization（4 号实测的实际形状）转成已用百分比；越界/非数 → null。 */
export function utilizationToPercent(utilization: unknown): number | null {
  if (typeof utilization !== "number" || !Number.isFinite(utilization)) return null;
  if (utilization < 0 || utilization > 1) return null;
  return Math.round(utilization * 1000) / 10;
}

const STRICT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * 严格 ISO-8601（UTC）。**不用 Date.parse 当判据**：它接受 `1 (alice@corp.com)`、`2026`、`Dec 1 2026`
 * 这类宽松输入，会把注释里的邮箱原样带到界面上（负责人已复现）。
 */
export function isStrictIsoSeconds(v: unknown): v is string {
  return typeof v === "string" && v.length <= 32 && STRICT_ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
}

/**
 * 归一后必须与输入前 19 位一致，否则是滚过的非法日期（`2026-02-30` → `2026-03-02`）。
 */
export function isCalendarStableIso(v: unknown): v is string {
  return isStrictIsoSeconds(v) && toSecondIso(v).slice(0, 19) === v.slice(0, 19);
}

/** 归一成秒精度 ISO（毫秒截断）。 */
export function toSecondIso(v: string): string {
  return new Date(Math.floor(Date.parse(v) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Unix 秒（4 号实测的实际形状）→ ISO 秒精度；非法值 → null。 */
export function unixSecondsToIso(seconds: unknown): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const ms = seconds * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Codex 用 `windowDurationMins` 区分窗口（4 号实测）。只认两档，其它值不猜：
 * 约 300 分钟 → 5h；约 10080 分钟 → week。容差 ±10%（避免 288/10080 这类换算误差）。
 */
export function codexWindowKind(minutes: unknown): QuotaWindowKind | null {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return null;
  if (Math.abs(minutes - 300) <= 30) return "5h";
  if (Math.abs(minutes - 10080) <= 1008) return "week";
  return null;
}

function normalizeKind(kind: unknown): QuotaWindowKind | null {
  if (kind === "5h" || kind === "week" || kind === "account") return kind;
  return null;
}

function normalizeStatus(status: unknown, usedPercent: number | null): QuotaWindowStatus {
  if (status === "exhausted" || status === "ok" || status === "unknown") return status;
  return usedPercent === null ? "unknown" : "ok";
}

/**
 * 归一化单个窗口：非法的 kind / 越界百分比 / 非法时间一律返回 null（由调用方丢弃该窗口），
 * **不改名、不猜**。`kind: 'account'` 必须显式传入，绝不从 5h/week 推出来。
 */
export function normalizeWindow(input: unknown): QuotaWindow | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const kind = normalizeKind(raw.kind);
  if (!kind) return null;
  // 非法（150 / "x" / NaN）⇒ 整窗丢弃；null 或缺失 ⇒ 保留为「比例未知」。
  if (raw.used_percent !== undefined && raw.used_percent !== null) {
    const ok = typeof raw.used_percent === "number" && Number.isFinite(raw.used_percent)
      && raw.used_percent >= 0 && raw.used_percent <= 100;
    if (!ok) return null;
  }
  const usedPercent = typeof raw.used_percent === "number" && Number.isFinite(raw.used_percent)
    ? Math.round(raw.used_percent * 10) / 10
    : null;
  const resetsAt = isCalendarStableIso(raw.resets_at) ? toSecondIso(raw.resets_at) : null;
  const observedAt = isCalendarStableIso(raw.observed_at) ? toSecondIso(raw.observed_at) : null;
  if (!observedAt) return null;
  const status = normalizeStatus(raw.status, usedPercent);
  return { kind, used_percent: usedPercent, resets_at: resetsAt, status, observed_at: observedAt };
}

/** 截断到 2 KiB：超了返回 null，调用方整块丢弃并记一条 debug（不上报半截数据）。 */
export function capAccountQuotaBytes(quota: AccountQuota): AccountQuota | null {
  const bytes = Buffer.byteLength(JSON.stringify(quota), "utf8");
  return bytes <= ACCOUNT_QUOTA_MAX_BYTES ? quota : null;
}

export interface BuildAccountQuotaInput {
  provider: AccountProviderKind | string | null | undefined;
  loginState: AccountLoginState | null | undefined;
  rawAccountId?: string | null;
  accountEmail?: string | null;
  networkSalt?: string | null;
  windows?: readonly unknown[] | null;
  source?: AccountQuotaSource | null;
  now?: Date;
}

/**
 * 组装上报用的 `account_quota`：
 *   - provider 不认识 → `unknown`；login_state 不认识 → `unknown`；
 *   - 窗口按 `kind` 去重保留先出现的那条（同 kind 的多条由调用方先合并），最多 2 条；
 *   - 没有 salt / 没有账号标识 → `account_fingerprint: null`（Hub 侧按节点各显示一行，不合并）；
 *   - 结果超过 2 KiB → 返回 null。
 */
export function buildAccountQuota(input: BuildAccountQuotaInput): AccountQuota | null {
  const provider: AccountProviderKind = PROVIDERS.includes(input.provider as AccountProviderKind)
    ? (input.provider as AccountProviderKind)
    : "unknown";
  const loginState: AccountLoginState =
    input.loginState === "logged_in" || input.loginState === "logged_out" ? input.loginState : "unknown";
  const now = input.now ?? new Date();
  const observedAt = new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const seen = new Set<QuotaWindowKind>();
  const windows: QuotaWindow[] = [];
  for (const candidate of input.windows ?? []) {
    const w = normalizeWindow(candidate);
    if (!w || seen.has(w.kind)) continue;
    seen.add(w.kind);
    windows.push(w);
    if (windows.length >= ACCOUNT_QUOTA_MAX_WINDOWS) break;
  }
  // provider 是 API Key 时没有窗口额度；登出时连账号痕迹一起清掉，避免界面留着旧账号。
  const effectiveWindows = provider === "api_key" || loginState === "logged_out" ? [] : windows;
  const quota: AccountQuota = {
    login_state: loginState,
    provider,
    account_fingerprint: loginState === "logged_out"
      ? null
      : accountFingerprint(provider, input.rawAccountId, acceptHubAccountSalt(input.networkSalt)),
    account_masked: loginState === "logged_out" ? "***" : maskAccountEmail(input.accountEmail),
    windows: effectiveWindows,
    source: input.source ?? "none",
    observed_at: observedAt,
  };
  return capAccountQuotaBytes(quota);
}

/**
 * 两条窗口读数合并（多节点 / 多事件按 kind 累积；协议 §3 + 负责人 2026-12-01 第 3 轮）：
 *   - 选「底座」：`resets_at` 相差 ≤2 分钟 ⇒ 同一窗口，取较高 used_percent 那条；
 *     相差 >2 分钟 ⇒ 取 `resets_at` 更晚那条；任一侧缺失 ⇒ 取 `observed_at` 更新的那条；
 *   - 叠加字段：`status` 取**更重**（exhausted > ok > unknown），`used_percent` 取**较高**的非空值，
 *     `observed_at` 取**较新**；`exhausted` 且没有百分比时保持 null（不补 100）。
 */
export function mergeWindowReadings(a: QuotaWindow, b: QuotaWindow): QuotaWindow {
  const aReset = a.resets_at ? Date.parse(a.resets_at) : NaN;
  const bReset = b.resets_at ? Date.parse(b.resets_at) : NaN;
  let base: QuotaWindow;
  if (Number.isFinite(aReset) && Number.isFinite(bReset)) {
    const gapMin = Math.abs(aReset - bReset) / 60000;
    if (gapMin > 2) {
      // 不同窗口：旧窗口整体丢弃，不把两轮读数混在一起。
      return aReset > bReset ? a : b;
    }
    base = pickHigher(a, b);
  } else {
    base = Date.parse(a.observed_at) >= Date.parse(b.observed_at) ? a : b;
  }
  return {
    kind: base.kind,
    // 同一窗口：只有一边有百分比时保留那个值；两边都没有就是 null。
    used_percent: maxPercent(a.used_percent, b.used_percent),
    resets_at: base.resets_at ?? a.resets_at ?? b.resets_at,
    status: heavierStatus(a.status, b.status),
    observed_at: laterObservedAt(a.observed_at, b.observed_at),
  };
}

function pickHigher(a: QuotaWindow, b: QuotaWindow): QuotaWindow {
  const aPct = a.used_percent ?? -1;
  const bPct = b.used_percent ?? -1;
  if (aPct === bPct) return Date.parse(a.observed_at) >= Date.parse(b.observed_at) ? a : b;
  return aPct > bPct ? a : b;
}

function maxPercent(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

const STATUS_RANK: Record<QuotaWindowStatus, number> = { unknown: 0, ok: 1, exhausted: 2 };

function heavierStatus(a: QuotaWindowStatus, b: QuotaWindowStatus): QuotaWindowStatus {
  return STATUS_RANK[a] >= STATUS_RANK[b] ? a : b;
}

function laterObservedAt(a: string, b: string): string {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * Codex 官方结构化读数（`account/rateLimits/read` 与 rollout `token_count.rate_limits` 同形）：
 * `{ primary: { used_percent, windowDurationMins, resets_at|resets_in_seconds }, secondary: {…} }`
 * → primary 5h / secondary 本周；只认 0..100 的 used_percent，其它值整窗丢弃。
 * ⚠️ 字段名来源：任务卡 `#5910` 的采集原则 + 4 号的静态核实；**我本人没有拿到官方类型定义或
 * 脱敏样例**，`used_percent` 与 `windowDurationMins/resets_in_seconds` 混用了两种命名 — 这一条
 * 在拿到样例前按「没验」处理（负责人 2026-12-01 第 3 轮）。
 */
export function codexRateLimitsToWindows(rateLimits: unknown, now: Date = new Date()): QuotaWindow[] {
  if (!rateLimits || typeof rateLimits !== "object") return [];
  const root = rateLimits as Record<string, unknown>;
  const observedAt = new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const out: QuotaWindow[] = [];
  const mapping: Array<[unknown, QuotaWindowKind]> = [[root.primary, "5h"], [root.secondary, "week"]];
  for (const [slot, fallbackKind] of mapping) {
    if (!slot || typeof slot !== "object") continue;
    const w = slot as Record<string, unknown>;
    // 有 windowDurationMins 就按它判档（4 号实测）；给了但判不出（未知档位）就整窗丢弃，不猜。
    const durationGiven = typeof w.windowDurationMins === "number";
    const byDuration = durationGiven ? codexWindowKind(w.windowDurationMins) : null;
    if (durationGiven && byDuration === null) continue;
    const kind = byDuration ?? fallbackKind;
    const used = w.used_percent;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) continue;
    const resetsAt = isCalendarStableIso(w.resets_at)
      ? toSecondIso(w.resets_at)
      // `resets_in_seconds` 是**相对**剩余秒数（官方 rollout 的形状），不是 epoch：按 now 推。
      : typeof w.resets_in_seconds === "number" && Number.isFinite(w.resets_in_seconds) && w.resets_in_seconds >= 0
        ? unixSecondsToIso(Math.floor(now.getTime() / 1000) + w.resets_in_seconds)
        : unixSecondsToIso(w.resets_at);
    out.push({
      kind,
      used_percent: Math.round(used * 10) / 10,
      resets_at: resetsAt,
      status: used >= 100 ? "exhausted" : "ok",
      observed_at: observedAt,
    });
  }
  return out;
}

/** Claude 的 rate_limit_type → 窗口档位：只认 5 小时与 7 天，其余（如 7 天 Opus 子限额）不映射。 */
const CLAUDE_RATE_LIMIT_KIND: Record<string, QuotaWindowKind> = {
  five_hour: "5h",
  seven_day: "week",
};

/**
 * Claude SDK 的 `rate_limit_event`：
 * `{ rate_limit_info: { status, rateLimitType, utilization (0..1), resetsAt (ISO 或 epoch 秒) } }`。
 * `status: rejected`（已触发限额）→ exhausted；其余 → ok；utilization 越界 → 整窗丢弃。
 */
export function claudeRateLimitEventToWindows(event: unknown, now: Date = new Date()): QuotaWindow[] {
  if (!event || typeof event !== "object") return [];
  const info = (event as Record<string, unknown>).rate_limit_info;
  if (!info || typeof info !== "object") return [];
  const r = info as Record<string, unknown>;
  const kind = CLAUDE_RATE_LIMIT_KIND[String(r.rateLimitType ?? "")];
  if (!kind) return [];
  const observedAt = new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  let usedPercent: number | null = null;
  if (r.utilization !== undefined && r.utilization !== null) {
    usedPercent = utilizationToPercent(r.utilization);
    if (usedPercent === null) return [];
  }
  const resetsRaw = r.resetsAt ?? r.resets_at;
  const resetsAt = isCalendarStableIso(resetsRaw)
    ? toSecondIso(resetsRaw)
    : unixSecondsToIso(typeof resetsRaw === "string" && /^\d+$/.test(resetsRaw) ? Number(resetsRaw) : resetsRaw);
  const rejected = r.status === "rejected" || r.status === "exceeded" || r.status === "exhausted";
  return [{
    kind,
    used_percent: usedPercent,
    resets_at: resetsAt,
    status: rejected ? "exhausted" : usedPercent === null ? "unknown" : "ok",
    observed_at: observedAt,
  }];
}

/** 展示层：窗口 kind 的人话标签（界面不出现 5h/week/account 这些内部词）。 */
export function quotaWindowLabel(kind: QuotaWindowKind): string {
  if (kind === "5h") return "5 小时额度";
  if (kind === "week") return "本周额度";
  return "账号额度";
}

export { KIND_LABEL as quotaWindowKindDebugLabel };
