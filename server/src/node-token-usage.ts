// #3952（admin 2026-11-05「要对节点进行 Token 审计，能看到节点消耗了多少 Token」）
//
// 现状：Hub 里**没有任何** token 用量记账 —— 只有 api_tokens（那是鉴权用的令牌 id，
// 和"消耗了多少 token"是两回事）。节点侧其实**看得到**用量（claude/codex 的每轮结果里
// 都有 input_tokens / output_tokens，只是打进了日志），但从来没有上报。
//
// 本模块只做「记账 + 读账」，不做采集：
//   写  reportTokenUsage()  节点令牌专用，按 (network, node, hour, model) 累加
//   读  readTokenUsage()    人（成员/owner/admin）按节点聚合
//
// 已知边界：turns / cost_usd 列 NOT NULL DEFAULT 0 ⇒ 「没报」与「报了 0」在存储上同形。
//   要区分得再加一列 has_turns；当前不值这个复杂度（谁要区分，读 normalizeUsage 的返回值）。
//
// 三条口径（写死，避免以后各说各话）：
//   ① hour 是 **UTC 小时桶**（'YYYY-MM-DDTHH'），与 node_tool_calls 同口径。
//   ② 累加而不是覆盖：同一小时同一 model 多次上报要相加 —— 一轮一报是常态。
//   ③ **只收计数，不收内容**：没有 prompt、没有消息 id、没有凭据。
//      这一点由 schema 的形状保证（列就那几个），也由测试钉住。

import { db } from './db';

// 建表放在**本模块**而不是别处的 schema 大块：那样只要 import 了本模块，表就一定在。
// （2026-11-05 踩过：放 node-permissions.ts 的 exec 块里，单测没 import 它 ⇒ no such table。）
db.exec(`
  CREATE TABLE IF NOT EXISTS node_token_usage (
    network_id    TEXT NOT NULL,
    node_id       TEXT NOT NULL,
    hour          TEXT NOT NULL,
    model         TEXT NOT NULL DEFAULT 'unknown',
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    turns         INTEGER NOT NULL DEFAULT 0,
    cost_usd      REAL NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (network_id, node_id, hour, model)
  );
  CREATE INDEX IF NOT EXISTS idx_node_token_usage_hour ON node_token_usage(network_id, hour);
`);
// 已存在的库补列（SQLite 没有 IF NOT EXISTS for ADD COLUMN）
try { db.exec("ALTER TABLE node_token_usage ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0"); } catch {}

export interface TokenUsageInput {
  networkId: string;
  nodeId: string;
  /** 'YYYY-MM-DDTHH'（UTC）；缺省 = 现在这一小时 */
  hour?: string | null;
  /** provider/model 或运行时的自有标识；缺省 'unknown' —— 不假装知道 */
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  /** 缓存命中的读入量。**必须单列**：opencode 实测 cache.read 是 input+output 的 289 倍，
   *  混进去算会让「谁用得多」变成「谁用得久」。 */
  cacheReadTokens?: number | null;
  /** 有的运行时只给总轮数/费用；没有就留空，**不填 0**（0 与"不知道"是两件事） */
  turns?: number | null;
  costUsd?: number | null;
}

const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const MODEL_MAX = 100;

export function currentHourUtc(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 13);
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (!Number.isSafeInteger(Math.round(value))) return null;
  return Math.round(value);
}

/** 校验 + 归一。返回 null 表示「这一份上报不合规」——调用方负责拒绝，不静默丢。 */
export function normalizeUsage(input: TokenUsageInput): {
  hour: string; model: string;
  inputTokens: number; outputTokens: number; cacheReadTokens: number;
  turns: number | null; costUsd: number | null;
} | null {
  const hour = typeof input.hour === 'string' && input.hour ? input.hour : currentHourUtc();
  if (!HOUR_RE.test(hour)) return null;
  const rawModel = typeof input.model === 'string' ? input.model.trim() : '';
  if (rawModel.length > MODEL_MAX) return null;
  const model = rawModel || 'unknown';
  const inputTokens = nonNegativeInt(input.inputTokens) ?? 0;
  const outputTokens = nonNegativeInt(input.outputTokens) ?? 0;
  const cacheReadTokens = nonNegativeInt(input.cacheReadTokens) ?? 0;
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && input.turns == null && input.costUsd == null) {
    // 什么都没报：不写一行全 0 的记录（那会让"没有用量"和"没上报"在报表上同形）。
    return null;
  }
  const turns = nonNegativeInt(input.turns);
  const costRaw = input.costUsd;
  const costUsd = typeof costRaw === 'number' && Number.isFinite(costRaw) && costRaw >= 0 ? costRaw : null;
  return { hour, model, inputTokens, outputTokens, cacheReadTokens, turns, costUsd };
}

/** 记账：同一 (network, node, hour, model) 累加。turns/cost 可空，空则保持原值。 */
export function reportTokenUsage(input: TokenUsageInput): { ok: true; hour: string; model: string } | { ok: false; error: string } {
  const norm = normalizeUsage(input);
  if (!norm) return { ok: false, error: 'invalid_token_usage' };
  db.run(
    `INSERT INTO node_token_usage(network_id, node_id, hour, model, input_tokens, output_tokens, cache_read_tokens, turns, cost_usd, updated_at)
     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, datetime('now'))
     ON CONFLICT(network_id, node_id, hour, model) DO UPDATE SET
       input_tokens  = node_token_usage.input_tokens  + excluded.input_tokens,
       output_tokens = node_token_usage.output_tokens + excluded.output_tokens,
       cache_read_tokens = node_token_usage.cache_read_tokens + excluded.cache_read_tokens,
       turns         = COALESCE(node_token_usage.turns, 0)         + COALESCE(excluded.turns, 0),
       cost_usd      = COALESCE(node_token_usage.cost_usd, 0)      + COALESCE(excluded.cost_usd, 0),
       updated_at    = datetime('now')`,
    // turns / cost_usd 这里存 0 = 「没有这一项」。**存储层不区分「0 轮」与「没报轮数」**，
    // 这是已知偏差（见文件头「已知边界」）；要区分得加一列 has_turns，成本不值。
    [input.networkId, input.nodeId, norm.hour, norm.model, norm.inputTokens, norm.outputTokens,
      norm.cacheReadTokens, norm.turns ?? 0, norm.costUsd ?? 0],
  );
  return { ok: true, hour: norm.hour, model: norm.model };
}

export interface NodeTokenUsageRow {
  node_id: string;
  alias: string | null;
  input_tokens: number;
  output_tokens: number;
  /** input+output（**不含 cache**）—— 报表默认看这个 */
  total_tokens: number;
  /** 单列；opencode 上它可能是 total 的几百倍 */
  cache_read_tokens: number;
  turns: number;
  cost_usd: number;
  models: number;
  first_hour: string | null;
  last_hour: string | null;
}

export interface TokenUsageTotals {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  cost_usd: number;
}

export function sumTokenUsage(nodes: readonly NodeTokenUsageRow[]): TokenUsageTotals {
  return nodes.reduce((acc, r) => ({
    input_tokens: acc.input_tokens + r.input_tokens,
    output_tokens: acc.output_tokens + r.output_tokens,
    // cache 单列：它可能是 total 的几百倍，绝不能加进 total
    cache_read_tokens: acc.cache_read_tokens + r.cache_read_tokens,
    total_tokens: acc.total_tokens + r.total_tokens,
    cost_usd: Number((acc.cost_usd + r.cost_usd).toFixed(6)),
  }), { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, total_tokens: 0, cost_usd: 0 });
}

function roundCostUsd(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Number(n.toFixed(6)) : 0;
}

function cleanFilterNodeId(nodeId: string | null | undefined): string | null {
  return typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : null;
}

export interface TokenUsageReadOpts {
  nodeId?: string | null;
  /**
   * #6403 — Caller's visible node_id set in this network.
   * - `undefined` / `null`: full-network view.
   * - `ReadonlySet<string>`: hard filter to ONLY these node_ids (empty set short-circuits safely without SQL `IN ()`).
   */
  allowedNodeIds?: ReadonlySet<string> | null;
  nowMs?: number;
}

type NodeScopeFilter =
  | { empty: true }
  | { empty: false; clause: string };

export function appendNodeScopeFilter(
  params: any[],
  column: string,
  nodeId: string | null | undefined,
  allowedNodeIds: ReadonlySet<string> | null | undefined,
): NodeScopeFilter {
  const filterNodeId = cleanFilterNodeId(nodeId);
  if (allowedNodeIds !== undefined && allowedNodeIds !== null) {
    if (allowedNodeIds.size === 0) return { empty: true };
    if (filterNodeId) {
      if (!allowedNodeIds.has(filterNodeId)) return { empty: true };
      params.push(filterNodeId);
      return { empty: false, clause: ` AND ${column} = ?${params.length}` };
    }
    const placeholders = [...allowedNodeIds].map((id) => {
      params.push(id);
      return `?${params.length}`;
    }).join(", ");
    return { empty: false, clause: ` AND ${column} IN (${placeholders})` };
  }
  if (filterNodeId) {
    params.push(filterNodeId);
    return { empty: false, clause: ` AND ${column} = ?${params.length}` };
  }
  return { empty: false, clause: "" };
}

export interface TokenUsageHourlyBucket {
  hour: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens: number;
  cost_usd: number;
}

export interface TokenUsageDailyBucket {
  date: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens: number;
  cost_usd: number;
  active_nodes: number;
}

export interface TokenUsageByModelRow {
  model: string;
  node_count: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens: number;
  cost_usd: number;
}

export interface TokenUsageByDepartmentRow {
  department_id: string | null;
  department_name: string | null;
  node_count: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens: number;
  cost_usd: number;
}

/**
 * #6053 —— 最近 24 个连续 UTC 小时桶（无数据的空桶补 0，从旧到新排列，含当前 UTC 小时）。
 * 严守 networkId 隔离，可选按单节点 nodeId 过滤；cache_read_tokens 单列不混入 total_tokens。
 */
export function readTokenUsageHourly24h(
  networkId: string,
  opts?: TokenUsageReadOpts,
): TokenUsageHourlyBucket[] {
  const nowMs = opts?.nowMs ?? Date.now();
  const currentHourStartMs = Math.floor(nowMs / 3_600_000) * 3_600_000;
  const hours: string[] = [];
  for (let i = 23; i >= 0; i -= 1) {
    hours.push(currentHourUtc(currentHourStartMs - i * 3_600_000));
  }
  const params: any[] = [networkId, hours[0], hours[hours.length - 1]];
  const scopeFilter = appendNodeScopeFilter(params, "node_id", opts?.nodeId, opts?.allowedNodeIds);
  if (scopeFilter.empty) {
    return hours.map((hour) => ({
      hour, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_tokens: 0, cost_usd: 0,
    }));
  }
  const rows = db.all<{
    hour: string;
    input_tokens: number | string | null;
    output_tokens: number | string | null;
    cache_read_tokens: number | string | null;
    cost_usd: number | string | null;
  }>(
    `SELECT hour,
            SUM(input_tokens)      AS input_tokens,
            SUM(output_tokens)     AS output_tokens,
            SUM(cache_read_tokens) AS cache_read_tokens,
            SUM(cost_usd)          AS cost_usd
       FROM node_token_usage
      WHERE network_id = ?1 AND hour >= ?2 AND hour <= ?3${scopeFilter.clause}
      GROUP BY hour`,
    ...params,
  );
  const byHour = new Map(rows.map((r) => [r.hour, r]));
  return hours.map((hour) => {
    const r = byHour.get(hour);
    const input = Number(r?.input_tokens ?? 0);
    const output = Number(r?.output_tokens ?? 0);
    return {
      hour,
      input_tokens: input,
      output_tokens: output,
      total_tokens: input + output,
      cache_read_tokens: Number(r?.cache_read_tokens ?? 0),
      cost_usd: roundCostUsd(r?.cost_usd),
    };
  });
}

/**
 * #6053 —— 最近 N 天（1..90，默认 30）连续 UTC 日桶（无数据补 0，从旧到新排列，含今日 UTC）。
 * 支撑 GitHub Contribution 同款热力格子墙，同时返回当日有上报记录的去重活跃节点数 active_nodes。
 */
export function readTokenUsageDailySeries(
  networkId: string,
  days = 30,
  opts?: TokenUsageReadOpts,
): TokenUsageDailyBucket[] {
  const clampedDays = Number.isFinite(days) ? Math.max(1, Math.min(90, Math.floor(days))) : 30;
  const nowMs = opts?.nowMs ?? Date.now();
  const todayStartMs = Math.floor(nowMs / 86_400_000) * 86_400_000;
  const dates: string[] = [];
  for (let i = clampedDays - 1; i >= 0; i -= 1) {
    dates.push(new Date(todayStartMs - i * 86_400_000).toISOString().slice(0, 10));
  }
  const params: any[] = [networkId, `${dates[0]}T00`, `${dates[dates.length - 1]}T23`];
  const scopeFilter = appendNodeScopeFilter(params, "node_id", opts?.nodeId, opts?.allowedNodeIds);
  if (scopeFilter.empty) {
    return dates.map((date) => ({
      date, input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_tokens: 0, cost_usd: 0, active_nodes: 0,
    }));
  }
  const rows = db.all<{
    date: string;
    input_tokens: number | string | null;
    output_tokens: number | string | null;
    cache_read_tokens: number | string | null;
    cost_usd: number | string | null;
    active_nodes: number | string | null;
  }>(
    `SELECT SUBSTR(hour, 1, 10)  AS date,
            SUM(input_tokens)      AS input_tokens,
            SUM(output_tokens)     AS output_tokens,
            SUM(cache_read_tokens) AS cache_read_tokens,
            SUM(cost_usd)          AS cost_usd,
            COUNT(DISTINCT node_id) AS active_nodes
       FROM node_token_usage
      WHERE network_id = ?1 AND hour >= ?2 AND hour <= ?3${scopeFilter.clause}
      GROUP BY SUBSTR(hour, 1, 10)`,
    ...params,
  );
  const byDate = new Map(rows.map((r) => [r.date, r]));
  return dates.map((date) => {
    const r = byDate.get(date);
    const input = Number(r?.input_tokens ?? 0);
    const output = Number(r?.output_tokens ?? 0);
    return {
      date,
      input_tokens: input,
      output_tokens: output,
      total_tokens: input + output,
      cache_read_tokens: Number(r?.cache_read_tokens ?? 0),
      cost_usd: roundCostUsd(r?.cost_usd),
      active_nodes: Number(r?.active_nodes ?? 0),
    };
  });
}

/**
 * #6053 —— 按模型聚合（在 sinceHours 窗口内），按 total_tokens DESC 排序。
 */
export function readTokenUsageByModel(
  networkId: string,
  sinceHours = 24,
  opts?: TokenUsageReadOpts & { hiddenNodeIds?: ReadonlySet<string> | null },
): TokenUsageByModelRow[] {
  const hours = Math.max(1, Math.min(24 * 90, Math.floor(sinceHours)));
  const since = currentHourUtc((opts?.nowMs ?? Date.now()) - hours * 3_600_000);
  const params: any[] = [networkId, since];
  const scopeFilter = appendNodeScopeFilter(params, "node_id", opts?.nodeId, opts?.allowedNodeIds);
  if (scopeFilter.empty) return [];
  const hiddenNodeIds = opts?.hiddenNodeIds;
  if (hiddenNodeIds && hiddenNodeIds.size > 0) {
    // #6655 — Per-node redaction: nodes whose owner disabled `show_model_info` have their
    // model names aggregated under `"hidden"` so commercial/private model IDs are never leaked.
    const perNodeRows = db.all<{
      node_id: string;
      model: string;
      input_tokens: number | string | null;
      output_tokens: number | string | null;
      cache_read_tokens: number | string | null;
      cost_usd: number | string | null;
    }>(
      `SELECT node_id,
              model,
              SUM(input_tokens)       AS input_tokens,
              SUM(output_tokens)      AS output_tokens,
              SUM(cache_read_tokens)  AS cache_read_tokens,
              SUM(cost_usd)           AS cost_usd
         FROM node_token_usage
        WHERE network_id = ?1 AND hour >= ?2${scopeFilter.clause}
        GROUP BY node_id, model`,
      ...params,
    );
    const agg = new Map<string, {
      nodes: Set<string>;
      input: number;
      output: number;
      cacheRead: number;
      cost: number;
    }>();
    for (const r of perNodeRows) {
      const effectiveModel = hiddenNodeIds.has(r.node_id) ? "hidden" : r.model;
      let bucket = agg.get(effectiveModel);
      if (!bucket) {
        bucket = { nodes: new Set<string>(), input: 0, output: 0, cacheRead: 0, cost: 0 };
        agg.set(effectiveModel, bucket);
      }
      bucket.nodes.add(r.node_id);
      bucket.input += Number(r.input_tokens ?? 0);
      bucket.output += Number(r.output_tokens ?? 0);
      bucket.cacheRead += Number(r.cache_read_tokens ?? 0);
      bucket.cost += Number(r.cost_usd ?? 0);
    }
    return [...agg.entries()]
      .map(([model, b]) => ({
        model,
        node_count: b.nodes.size,
        input_tokens: b.input,
        output_tokens: b.output,
        total_tokens: b.input + b.output,
        cache_read_tokens: b.cacheRead,
        cost_usd: roundCostUsd(b.cost),
      }))
      .sort((a, b) => (b.total_tokens - a.total_tokens) || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  }
  const rows = db.all<{
    model: string;
    node_count: number | string | null;
    input_tokens: number | string | null;
    output_tokens: number | string | null;
    cache_read_tokens: number | string | null;
    cost_usd: number | string | null;
  }>(
    `SELECT model,
            COUNT(DISTINCT node_id) AS node_count,
            SUM(input_tokens)       AS input_tokens,
            SUM(output_tokens)      AS output_tokens,
            SUM(cache_read_tokens)  AS cache_read_tokens,
            SUM(cost_usd)           AS cost_usd
       FROM node_token_usage
      WHERE network_id = ?1 AND hour >= ?2${scopeFilter.clause}
      GROUP BY model
      ORDER BY (SUM(input_tokens) + SUM(output_tokens)) DESC, model ASC`,
    ...params,
  );
  return rows.map((r) => {
    const input = Number(r.input_tokens ?? 0);
    const output = Number(r.output_tokens ?? 0);
    return {
      model: r.model,
      node_count: Number(r.node_count ?? 0),
      input_tokens: input,
      output_tokens: output,
      total_tokens: input + output,
      cache_read_tokens: Number(r.cache_read_tokens ?? 0),
      cost_usd: roundCostUsd(r.cost_usd),
    };
  });
}

/**
 * #6053 —— 按节点归属部门聚合（查 nodes.department_id + network_departments.name），
 * 未归属节点归为 { department_id: null, department_name: null }，按 total_tokens DESC 排序。
 */
export function readTokenUsageByDepartment(
  networkId: string,
  sinceHours = 24,
  opts?: TokenUsageReadOpts,
): TokenUsageByDepartmentRow[] {
  const hours = Math.max(1, Math.min(24 * 90, Math.floor(sinceHours)));
  const since = currentHourUtc((opts?.nowMs ?? Date.now()) - hours * 3_600_000);
  const params: any[] = [networkId, since];
  const scopeFilter = appendNodeScopeFilter(params, "u.node_id", opts?.nodeId, opts?.allowedNodeIds);
  if (scopeFilter.empty) return [];
  const rows = db.all<{
    department_id: string | null;
    node_count: number | string | null;
    input_tokens: number | string | null;
    output_tokens: number | string | null;
    cache_read_tokens: number | string | null;
    cost_usd: number | string | null;
  }>(
    `SELECT n.department_id         AS department_id,
            COUNT(DISTINCT u.node_id) AS node_count,
            SUM(u.input_tokens)       AS input_tokens,
            SUM(u.output_tokens)      AS output_tokens,
            SUM(u.cache_read_tokens)  AS cache_read_tokens,
            SUM(u.cost_usd)           AS cost_usd
       FROM node_token_usage u
       LEFT JOIN nodes n ON n.node_id = u.node_id AND n.network_id = u.network_id
      WHERE u.network_id = ?1 AND u.hour >= ?2${scopeFilter.clause}
      GROUP BY n.department_id`,
    ...params,
  );
  const deptNames = new Map<string, string>();
  try {
    for (const d of db.all<{ department_id: string; name: string }>(
      "SELECT department_id, name FROM network_departments WHERE network_id = ?1",
      networkId,
    )) {
      deptNames.set(d.department_id, d.name);
    }
  } catch { /* minimal unit-test DB without departments.ts imported */ }

  // Normalize blank string department_id to null so empty/NULL share one unassigned bucket.
  const merged = new Map<string | null, TokenUsageByDepartmentRow>();
  for (const r of rows) {
    const deptId = typeof r.department_id === 'string' && r.department_id.trim() ? r.department_id.trim() : null;
    const input = Number(r.input_tokens ?? 0);
    const output = Number(r.output_tokens ?? 0);
    const cache = Number(r.cache_read_tokens ?? 0);
    const cost = Number(r.cost_usd ?? 0);
    const nodeCount = Number(r.node_count ?? 0);
    const prev = merged.get(deptId);
    if (prev) {
      prev.node_count += nodeCount;
      prev.input_tokens += input;
      prev.output_tokens += output;
      prev.total_tokens = prev.input_tokens + prev.output_tokens;
      prev.cache_read_tokens += cache;
      prev.cost_usd = roundCostUsd(prev.cost_usd + cost);
    } else {
      merged.set(deptId, {
        department_id: deptId,
        department_name: deptId ? (deptNames.get(deptId) ?? null) : null,
        node_count: nodeCount,
        input_tokens: input,
        output_tokens: output,
        total_tokens: input + output,
        cache_read_tokens: cache,
        cost_usd: roundCostUsd(cost),
      });
    }
  }
  return [...merged.values()].sort((a, b) => {
    if (b.total_tokens !== a.total_tokens) return b.total_tokens - a.total_tokens;
    if (a.department_id === b.department_id) return 0;
    if (a.department_id === null) return 1;
    if (b.department_id === null) return -1;
    return a.department_id.localeCompare(b.department_id);
  });
}

/**
 * 读账：按节点聚合。`sinceHours` 用 UTC 小时桶比较（与写入同口径）。
 * 可选 `opts.nodeId` 按单节点精确过滤（仍受 networkId 隔离约束）。
 *
 * 排序：total_tokens 降序 —— 审计第一眼要看"谁最多"，而不是按名字排。
 */
export function readTokenUsage(
  networkId: string,
  sinceHours = 24,
  opts?: TokenUsageReadOpts,
): NodeTokenUsageRow[] {
  const hours = Math.max(1, Math.min(24 * 90, Math.floor(sinceHours)));
  const since = currentHourUtc((opts?.nowMs ?? Date.now()) - hours * 3600_000);
  const params: any[] = [networkId, since];
  const scopeFilter = appendNodeScopeFilter(params, "u.node_id", opts?.nodeId, opts?.allowedNodeIds);
  if (scopeFilter.empty) return [];
  const rows = db.all<{
    node_id: string; alias: string | null;
    input_tokens: number | string; output_tokens: number | string;
    // #3950 —— SELECT 里已经有 SUM(cache_read_tokens)，类型漏了它时
    // `r.cache_read_tokens` 在 TS 上是错的，而运行期是 undefined ⇒ totals 变成 NaN。
    cache_read_tokens: number | string | null;
    turns: number | string; cost_usd: number | string; models: number | string;
    first_hour: string | null; last_hour: string | null;
  }>(
    // Several sessions can refer to one node. Look up the latest fallback alias
    // without joining those sessions into the rows summed for the network.
    `SELECT u.node_id,
            COALESCE(n.alias, (
              SELECT s.alias FROM sessions s
               WHERE s.node_id = u.node_id AND s.network_id = u.network_id
                 AND NULLIF(TRIM(s.alias), '') IS NOT NULL
               ORDER BY s.updated_at DESC, s.resume_id DESC LIMIT 1
            )) AS alias,
            SUM(u.input_tokens)  AS input_tokens,
            SUM(u.output_tokens) AS output_tokens,
            SUM(u.cache_read_tokens) AS cache_read_tokens,
            SUM(u.turns)         AS turns,
            SUM(u.cost_usd)      AS cost_usd,
            COUNT(DISTINCT u.model) AS models,
            MIN(u.hour) AS first_hour,
            MAX(u.hour) AS last_hour
       FROM node_token_usage u
       LEFT JOIN nodes n ON n.node_id = u.node_id AND n.network_id = u.network_id
      WHERE u.network_id = ?1 AND u.hour >= ?2${scopeFilter.clause}
      GROUP BY u.network_id, u.node_id, n.alias
      ORDER BY (SUM(u.input_tokens) + SUM(u.output_tokens)) DESC`,
    ...params,
  );
  // PostgreSQL can return SUM(bigint) as a decimal string. Normalize at the
  // adapter boundary before adding the counters for each node and network.
  return rows.map((r) => {
    const input = Number(r.input_tokens ?? 0);
    const output = Number(r.output_tokens ?? 0);
    return {
      ...r,
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: Number(r.cache_read_tokens ?? 0),
      turns: Number(r.turns ?? 0),
      cost_usd: Number(r.cost_usd ?? 0),
      models: Number(r.models),
      total_tokens: input + output,
    };
  });
}

/** 记账表与读账口径都只认这几个列 —— 形状就是「不收内容」的保证。 */
export const NODE_TOKEN_USAGE_COLUMNS = [
  'network_id', 'node_id', 'hour', 'model',
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'turns', 'cost_usd', 'updated_at',
] as const;

// ── 覆盖率：让「只有一行」不被读成「只有一个节点在干活」 ──
//
// 生产实测（2026-11-06）：203 个 agent-node 里只有 1 个 >= .180（会报 token），
// 其余停在 .164 / .146。于是 /api/token-usage 只返回 1 行 —— 那不是"系统没工作"，
// 是"几乎没有节点拥有这个能力"。这两个解释在报表上同形，分母必须一起给。

/** agent-node 从哪一版开始上报 token（.180 加 claude/codex，.181 加 opencode 增量）。 */
export const TOKEN_USAGE_MIN_PREVIEW = 180;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const PREVIEW_NUM_RE = /^preview\.(\d+)$/;

/**
 * 这个 version 字符串会不会上报 token：true / false / null（解析不出或非 2.5+ 版本线，不猜）。
 *
 * #6046 —— 修复干净正式版（2.5.0 / 2.5.1 / 2.6.0 / 3.x）与 >2.5.0 预发版此前被误判为 null 的问题：
 *   - 任意 SemVer > 2.5.0（含 2.5.1、2.6.0、3.0.0 及 2.5.1-preview.1 等）⇒ true
 *   - 正式版 2.5.0（无 prerelease）⇒ true
 *   - 2.5.0-preview.<N> ⇒ N >= 180 为 true，N < 180 为 false
 *   - 2.5.0 其它未知 prerelease / < 2.5.0（如 agent-network@2.3.0 或 2.4.x） / 非 SemVer ⇒ null
 */
export function reportsTokenUsage(version: string | null | undefined): boolean | null {
  const raw = typeof version === "string" ? version.trim() : "";
  const m = SEMVER_RE.exec(raw);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const prerelease = m[4] ?? null;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  if (major > 2 || (major === 2 && minor > 5) || (major === 2 && minor === 5 && patch > 0)) {
    return true;
  }
  if (major === 2 && minor === 5 && patch === 0) {
    if (!prerelease) return true;
    const pm = PREVIEW_NUM_RE.exec(prerelease);
    if (!pm) return null;
    return Number(pm[1]) >= TOKEN_USAGE_MIN_PREVIEW;
  }
  // < 2.5.0（可能是 agent-network 2.3.x 通道或其他旧版本线）⇒ 不猜
  return null;
}

export interface TokenUsageCoverage {
  reporting_nodes: number;
  /** 会话里能解析出版本、且版本 >= 阈值的数量（能力分母） */
  capable_nodes: number;
  sessions_with_version: number;
  /** 解析不出版本线的会话数（不含在 capable 里，也不假装它们不能报） */
  sessions_without_known_version: number;
}

export function tokenUsageCoverage(
  networkId: string,
  reportingNodes: number,
  get: (sql: string, ...params: any[]) => Array<{ version: string | null }>,
  opts?: { nodeId?: string | null; allowedNodeIds?: ReadonlySet<string> | null },
): TokenUsageCoverage {
  const params: any[] = [networkId];
  const scopeFilter = appendNodeScopeFilter(params, "node_id", opts?.nodeId, opts?.allowedNodeIds);
  if (scopeFilter.empty) {
    return {
      reporting_nodes: 0,
      capable_nodes: 0,
      sessions_with_version: 0,
      sessions_without_known_version: 0,
    };
  }
  const rows = get(`SELECT version FROM sessions WHERE network_id = ?1${scopeFilter.clause}`, ...params);
  let capable = 0, known = 0;
  for (const r of rows) {
    const verdict = reportsTokenUsage(r.version);
    if (verdict === null) continue;
    known += 1;
    if (verdict) capable += 1;
  }
  return {
    reporting_nodes: reportingNodes,
    capable_nodes: capable,
    sessions_with_version: known,
    sessions_without_known_version: rows.length - known,
  };
}
