// 账号登录态 + 窗口额度（`#5910` PR1，Hub 半）的**纯逻辑 + 落库助手**。
//
// 协议口径（v0.2 + 负责人 2026-12-01 补充）：
//   · `report_status` 仍以 `config_snapshot.account_quota` 送达；Hub 取出后存 `nodes.account_quota` 独立列，
//     并在写 `config_snapshot` **之前**把该键删掉（`tools.ts` 每次上报整块覆盖快照，混在里面会被冲掉，
//     且 `config_snapshot` 有多个读取口，会绕过可见范围）。
//   · 语义写死：**键不存在 = 不变**；**显式 null = 清掉**；**不合规 = 只丢这一格、旧值不动、心跳照常**。
//   · 每网络盐 `networks.quota_salt` 懒生成 32 字节随机、不轮换；并发首生成只能有一个赢。
//   · 读：`/api/nodes` 默认拒绝；owner/admin 全量，member 仅能管的节点，其余 null。
//
// 本文件不碰任何派单/鉴权行为，只读写这一列。

import { randomBytes } from "node:crypto";

export const ACCOUNT_QUOTA_MAX_BYTES = 2 * 1024;
export const ACCOUNT_QUOTA_MAX_WINDOWS = 2;
export const ACCOUNT_QUOTA_KEY = "account_quota";

export type QuotaKind = "5h" | "week" | "account";
export type QuotaStatus = "ok" | "exhausted" | "unknown";

export interface SanitizedQuotaWindow {
  kind: QuotaKind;
  used_percent: number | null;
  resets_at: string | null;
  status: QuotaStatus;
  observed_at: string;
}

export interface SanitizedAccountQuota {
  login_state: "logged_in" | "logged_out" | "unknown";
  provider: "claude" | "codex" | "antigravity" | "api_key" | "unknown";
  account_fingerprint: string | null;
  account_masked: string;
  windows: SanitizedQuotaWindow[];
  source: "claude_rate_limit_event" | "codex_push" | "limit_capture" | "none";
  observed_at: string;
}

const PROVIDERS = ["claude", "codex", "antigravity", "api_key", "unknown"] as const;
const SOURCES = ["claude_rate_limit_event", "codex_push", "limit_capture", "none"] as const;
const KINDS: readonly QuotaKind[] = ["5h", "week", "account"];
const STATUSES: readonly QuotaStatus[] = ["ok", "exhausted", "unknown"];

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** 严格 ISO-8601（UTC、秒或毫秒精度）。**不接受**括号注释、"2026"、"Dec 1 2026" 这类 Date.parse 的宽松输入 ——
 *  实测 `resets_at: "1 (alice@corp.com)"` 能过 Date.parse 并把邮箱带回 /api/nodes。 */
export const isStrictIso = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 32 && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));

/** 入库前归一成**秒精度** ISO（毫秒截断）。 */
export const toSecondIso = (v: string): string =>
  new Date(Math.floor(Date.parse(v) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * 归一后必须与输入的前 19 位（`YYYY-MM-DDTHH:MM:SS`）一致，否则是滚过的非法日期
 * （`2026-02-30` 会被 Date.parse 滚成 03-02，静默存下错误时间）。
 */
export const isCalendarStableIso = (v: unknown): v is string =>
  isStrictIso(v) && toSecondIso(v).slice(0, 19) === v.slice(0, 19);

/**
 * 严格校验 + 归一。**任何不合规 ⇒ 返回 null**（调用方据此「只丢这一格、旧值不动」）。
 * 注意：`windows` 里单条不合规只丢该条，不连坐整块。
 */
export function sanitizeAccountQuota(raw: unknown): SanitizedAccountQuota | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!isCalendarStableIso(o.observed_at)) return null;
  const loginState = o.login_state === "logged_in" || o.login_state === "logged_out" ? o.login_state : "unknown";
  const provider = PROVIDERS.includes(o.provider as any) ? (o.provider as SanitizedAccountQuota["provider"]) : null;
  if (!provider) return null;
  const source = SOURCES.includes(o.source as any) ? (o.source as SanitizedAccountQuota["source"]) : "none";
  const fingerprint = typeof o.account_fingerprint === "string" && /^[0-9a-f]{16}$/.test(o.account_fingerprint)
    ? o.account_fingerprint
    : null;
  const maskedRaw = typeof o.account_masked === "string" ? o.account_masked.trim() : "";
  // 域名只允许 label(.label)+（字母数字与连字符）；`a***@<img/src=x>`、`a***@x.com/../token` 一律回落 ***。
  const accountMasked = maskedRaw && maskedRaw.length <= 64
    && /^(\*\*\*|[^@\s*]\*\*\*)@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(maskedRaw)
    ? maskedRaw
    : "***";

  const windows: SanitizedQuotaWindow[] = [];
  const seen = new Set<QuotaKind>();
  const rawWindows = Array.isArray(o.windows) ? o.windows : [];
  for (const w of rawWindows) {
    if (!w || typeof w !== "object") continue;
    const win = w as Record<string, unknown>;
    if (!KINDS.includes(win.kind as QuotaKind) || seen.has(win.kind as QuotaKind)) continue;
    if (!isCalendarStableIso(win.observed_at)) continue;
    const usedRaw = win.used_percent;
    // 非法（150 / "x" / NaN）⇒ **整窗丢弃**；`null` 或缺失 ⇒ 保留为「比例未知」。
    if (usedRaw !== undefined && usedRaw !== null) {
      const ok = typeof usedRaw === "number" && Number.isFinite(usedRaw) && usedRaw >= 0 && usedRaw <= 100;
      if (!ok) continue;
    }
    const usedPercent = typeof usedRaw === "number" && Number.isFinite(usedRaw)
      ? Math.round(usedRaw * 10) / 10
      : null;
    const status = STATUSES.includes(win.status as QuotaStatus)
      ? (win.status as QuotaStatus)
      : (usedPercent === null ? "unknown" : "ok");
    seen.add(win.kind as QuotaKind);
    windows.push({
      kind: win.kind as QuotaKind,
      used_percent: usedPercent,
      resets_at: isCalendarStableIso(win.resets_at) ? toSecondIso(win.resets_at) : null,
      status,
      observed_at: toSecondIso(win.observed_at),
    });
    if (windows.length >= ACCOUNT_QUOTA_MAX_WINDOWS) break;
  }

  const quota: SanitizedAccountQuota = {
    login_state: loginState,
    // 未登录时不许带账号标识与窗口（否则登出后界面还能看到旧账号）。
    provider,
    account_fingerprint: loginState === "logged_out" ? null : fingerprint,
    account_masked: loginState === "logged_out" ? "***" : accountMasked,
    windows: provider === "api_key" || loginState === "logged_out" ? [] : windows,
    source,
    observed_at: toSecondIso(o.observed_at),
  };
  return Buffer.byteLength(JSON.stringify(quota), "utf8") <= ACCOUNT_QUOTA_MAX_BYTES ? quota : null;
}

export type QuotaPresence = "absent" | "null" | "value";

export interface TakenQuota {
  /** 去掉 `account_quota` 之后的快照（原样保留其它键）。 */
  snapshot: Record<string, unknown> | null;
  presence: QuotaPresence;
  /** presence === "value" 时为原始值（未校验，交给 sanitize）。 */
  value: unknown;
}

/**
 * 从快照里**取出** `account_quota` 并从返回的快照对象里删掉它（不改入参）。
 * 语义：键不存在 ⇒ absent（不覆盖旧值）；显式 null ⇒ null（清空）；其它 ⇒ value。
 */
export function takeAccountQuota(snapshot: unknown): TakenQuota {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return { snapshot: null, presence: "absent", value: undefined };
  }
  const copy = { ...(snapshot as Record<string, unknown>) };
  const has = Object.prototype.hasOwnProperty.call(copy, ACCOUNT_QUOTA_KEY);
  if (!has) return { snapshot: copy, presence: "absent", value: undefined };
  const value = copy[ACCOUNT_QUOTA_KEY];
  delete copy[ACCOUNT_QUOTA_KEY];
  return { snapshot: copy, presence: value === null ? "null" : "value", value };
}

/** 该列里存的 JSON 字符串 → 结构化对象；读不到/坏值 ⇒ null（界面「看不到」）。 */
export function readStoredAccountQuota(column: string | null | undefined): SanitizedAccountQuota | null {
  if (!column) return null;
  try {
    return sanitizeAccountQuota(JSON.parse(column));
  } catch {
    return null;
  }
}

export interface QuotaWriteDecision {
  /** 是否允许写入该节点这一列。 */
  write: boolean;
  /** presence 为 value 时写入的 JSON；null 表示清列。 */
  nextColumn: string | null;
  reason: "token_not_bound_to_node" | "not_node_token" | "invalid_dropped" | "absent_kept" | "cleared" | "written";
}

/**
 * 写入决策（纯函数，便于单测）：
 *   - 调用方不是节点令牌 / 令牌未绑定到该 node ⇒ 不写（`write=false`，列保持不动）。
 *   - `presence=absent` ⇒ 不写。
 *   - `presence=null` ⇒ 清列。
 *   - `presence=value` 但校验不过 ⇒ 不写（旧值不动），心跳不受影响。
 */
export function decideAccountQuotaWrite(input: {
  isNodeToken: boolean;
  tokenBoundNodeId: string | null | undefined;
  reportedNodeId: string;
  taken: Pick<TakenQuota, "presence" | "value">;
}): QuotaWriteDecision {
  if (!input.isNodeToken) return { write: false, nextColumn: null, reason: "not_node_token" };
  if (!canWriteAndIssueSalt(input)) {
    return { write: false, nextColumn: null, reason: "token_not_bound_to_node" };
  }
  if (input.taken.presence === "absent") return { write: false, nextColumn: null, reason: "absent_kept" };
  if (input.taken.presence === "null") return { write: true, nextColumn: null, reason: "cleared" };
  const sanitized = sanitizeAccountQuota(input.taken.value);
  if (!sanitized) return { write: false, nextColumn: null, reason: "invalid_dropped" };
  return { write: true, nextColumn: JSON.stringify(sanitized), reason: "written" };
}

/** 32 字节随机盐（hex 64 字符）。 */
export function newQuotaSalt(): string {
  return randomBytes(32).toString("hex");
}

/** 唯一一句「并发首次生成盐」的 SQL：`WHERE … IS NULL` 让后写的 UPDATE 变成 0 行。 */
export const ISSUE_SALT_SQL = "UPDATE networks SET quota_salt = ?1 WHERE network_id = ?2 AND quota_salt IS NULL";

/**
 * 懒生成每网络盐（**吃 db 的版本**，便于在 PostgreSQL 上用多个独立连接并发验证同一句 SQL）。
 * 先 SELECT 再 UPDATE：盐通常已存在，避免每个心跳都抢 networks 的写锁（SQLite 下匹配 0 行的
 * UPDATE 也会拿写锁，被占时直接 database is locked）。只有确实为 NULL 才写。
 */
export function ensureNetworkQuotaSaltWith(
  db: { get<T = unknown>(sql: string, ...params: any[]): T | undefined; run(sql: string, ...params: any[]): unknown },
  networkId: string | null | undefined,
): string | null {
  if (!networkId) return null;
  try {
    const existing = db.get<{ quota_salt: string | null }>(
      "SELECT quota_salt FROM networks WHERE network_id = ?1", networkId,
    );
    if (existing?.quota_salt) return existing.quota_salt;
    db.run(ISSUE_SALT_SQL, [newQuotaSalt(), networkId]);
    const row = db.get<{ quota_salt: string | null }>("SELECT quota_salt FROM networks WHERE network_id = ?1", networkId);
    return row?.quota_salt ?? null;
  } catch {
    return null;
  }
}

/** 写入 + 发盐的联合判据（抽成纯函数，便于直接喂四种调用方断言）。 */
export function canWriteAndIssueSalt(input: {
  isNodeToken: boolean;
  tokenBoundNodeId: string | null | undefined;
  reportedNodeId: string;
}): boolean {
  return input.isNodeToken
    && !!input.tokenBoundNodeId
    && input.tokenBoundNodeId === input.reportedNodeId;
}

