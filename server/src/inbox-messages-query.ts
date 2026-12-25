// #6409 — `GET /api/messages`（非 scope=user）的受限成员索引化查询构造与执行。
//
// 根因：`addOwnTrafficScope` 在受限网络里生成的跨列 OR
//   `(from_session = me AND session_name IN (...)) OR (session_name = me AND from_session IN (...))`
// 会让 SQLite 退化为倒扫 `idx_inbox_network_created` 全网 11.2 万行 inbox（现网 2.5s 事件循环停顿）。
//
// 解法：对受限网络拆成两条有界单向索引查询（各取 `ORDER BY created_at DESC LIMIT limit`），
// 分别命中 `idx_inbox_network_from_created(network_id, from_session, created_at DESC)` 与
// `idx_inbox_network_session_created(network_id, session_name, created_at DESC)`，再合并去重按
// `created_at DESC` 截断前 `limit` 条。其中对方列使用 `col || ''`（SQLite/PG 标准字符串拼接，
// NULL 保持 NULL），避免单授权 Agent（`IN (?4)` 等价于 `= ?4`）时规划器误选热门 Agent 索引。

import { db } from "./db.js";
import { addAgentTimelineScope, addOwnTrafficScope, resolveOwnTrafficScopePlan, type RestNetworkScope } from "./network-scope.js";

const INBOX_SELECT = `SELECT id, session_name as to_alias, from_session as from_alias, type, priority, content, acked, created_at, network_id,
  CASE WHEN EXISTS(SELECT 1 FROM task_late_replies lr WHERE lr.inbox_id=inbox.id) THEN 1 ELSE 0 END AS late
  FROM inbox`;

export type ParameterizedSql = { sql: string; params: unknown[] };

function formatMessageRow(row: any) {
  const { late, ...rest } = row;
  return { ...rest, ...(late === 1 || late === true ? { late: true } : {}) };
}

/**
 * 为 `GET /api/messages` 生成受限成员路径下的有界索引查询列表。
 * 每条 SQL 均自带 `ORDER BY created_at DESC LIMIT ?`，执行后合并去重按 `created_at DESC` 取前 `limit`。
 */
export function buildRestrictedInboxMessageQueries(
  scope: RestNetworkScope,
  opts: { since: string; alias: string | null; limit: number },
): ParameterizedSql[] {
  const { since, alias, limit } = opts;
  const plan = resolveOwnTrafficScopePlan(scope);
  const queries: ParameterizedSql[] = [];

  if (plan.unrestrictedNetworkIds.length > 0) {
    const params: unknown[] = [since];
    let sql = `${INBOX_SELECT} WHERE created_at >= ?1`;
    if (alias) {
      params.push(alias);
      sql += ` AND session_name = ?${params.length}`;
    }
    const netPlaceholders = plan.unrestrictedNetworkIds
      .map((id) => { params.push(id); return `?${params.length}`; })
      .join(", ");
    sql += ` AND network_id IN (${netPlaceholders}) ORDER BY created_at DESC LIMIT ?${params.length + 1}`;
    params.push(limit);
    queries.push({ sql, params });
  }

  for (const r of plan.restrictedNetworks) {
    // Branch A（自己发给授权 Agent）：from_session = me AND session_name IN (aliases)
    // 命中 idx_inbox_network_from_created(network_id, from_session, created_at DESC)
    if (!alias || r.aliases.includes(alias)) {
      const targetAliases = alias ? [alias] : r.aliases;
      const params: unknown[] = [r.networkId, r.username, since];
      const aliasPlaceholders = targetAliases
        .map((a) => { params.push(a); return `?${params.length}`; })
        .join(", ");
      const sql = `${INBOX_SELECT} WHERE network_id = ?1 AND from_session = ?2 AND created_at >= ?3 AND session_name || '' IN (${aliasPlaceholders}) ORDER BY created_at DESC LIMIT ?${params.length + 1}`;
      params.push(limit);
      queries.push({ sql, params });
    }

    // Branch B（授权 Agent 发给自己）：session_name = me AND from_session IN (aliases)
    // 命中 idx_inbox_network_session_created(network_id, session_name, created_at DESC)
    if (!alias || alias === r.username) {
      const params: unknown[] = [r.networkId, r.username, since];
      const aliasPlaceholders = r.aliases
        .map((a) => { params.push(a); return `?${params.length}`; })
        .join(", ");
      const sql = `${INBOX_SELECT} WHERE network_id = ?1 AND session_name = ?2 AND created_at >= ?3 AND from_session || '' IN (${aliasPlaceholders}) ORDER BY created_at DESC LIMIT ?${params.length + 1}`;
      params.push(limit);
      queries.push({ sql, params });
    }
  }

  return queries;
}

/**
 * 为 `GET /api/messages?alias=...` 的 `pending_count` 生成受限成员路径下的有界索引计数查询列表。
 */
export function buildRestrictedPendingInboxCountQueries(
  scope: RestNetworkScope,
  alias: string,
): ParameterizedSql[] {
  const plan = resolveOwnTrafficScopePlan(scope);
  const queries: ParameterizedSql[] = [];

  if (plan.unrestrictedNetworkIds.length > 0) {
    const params: unknown[] = [alias];
    const netPlaceholders = plan.unrestrictedNetworkIds
      .map((id) => { params.push(id); return `?${params.length}`; })
      .join(", ");
    queries.push({
      sql: `SELECT COUNT(*) AS cnt FROM inbox WHERE session_name = ?1 AND acked = 0 AND network_id IN (${netPlaceholders})`,
      params,
    });
  }

  for (const r of plan.restrictedNetworks) {
    // resolveOwnTrafficScopePlan 已排除 usernameIsAgentAlias，
    // 同一网络内 alias 不可能同时既是 r.username 又在 r.aliases 中，两条分支互斥零重复。
    if (r.aliases.includes(alias)) {
      queries.push({
        sql: `SELECT COUNT(*) AS cnt FROM inbox WHERE network_id = ?1 AND from_session = ?2 AND session_name || '' = ?3 AND acked = 0`,
        params: [r.networkId, r.username, alias],
      });
    } else if (alias === r.username) {
      const params: unknown[] = [r.networkId, r.username];
      const aliasPlaceholders = r.aliases
        .map((a) => { params.push(a); return `?${params.length}`; })
        .join(", ");
      queries.push({
        sql: `SELECT COUNT(*) AS cnt FROM inbox WHERE network_id = ?1 AND session_name = ?2 AND acked = 0 AND from_session || '' IN (${aliasPlaceholders})`,
        params,
      });
    }
  }

  return queries;
}

export function queryRecentInboxMessages(
  scope: RestNetworkScope,
  opts: { since: string; alias: string | null; limit: number },
): any[] {
  const { since, alias, limit } = opts;
  if (!scope.agentRestriction) {
    const params: any[] = [since];
    let sql = `${INBOX_SELECT} WHERE created_at >= ?1`;
    if (alias) {
      params.push(alias);
      sql += ` AND session_name = ?${params.length}`;
    }
    sql = addOwnTrafficScope(sql, params, scope, { from: "from_session", to: "session_name" });
    sql += ` ORDER BY created_at DESC LIMIT ?${params.length + 1}`;
    params.push(limit);
    return db.all<any>(sql, ...params).map(formatMessageRow);
  }

  const queries = buildRestrictedInboxMessageQueries(scope, opts);
  if (queries.length === 0) return [];
  if (queries.length === 1) {
    return db.all<any>(queries[0].sql, ...queries[0].params).map(formatMessageRow);
  }

  const byId = new Map<string, any>();
  for (const q of queries) {
    for (const row of db.all<any>(q.sql, ...q.params)) {
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
  }
  const merged = Array.from(byId.values());
  merged.sort((a, b) => (b.created_at > a.created_at ? 1 : b.created_at < a.created_at ? -1 : 0));
  const sliced = limit >= 0 ? merged.slice(0, limit) : merged;
  return sliced.map(formatMessageRow);
}

export function countPendingInboxMessages(scope: RestNetworkScope, alias: string): number {
  if (!scope.agentRestriction) {
    const countParams: any[] = [alias];
    let countSql = "SELECT COUNT(*) AS cnt FROM inbox WHERE session_name = ?1 AND acked = 0";
    countSql = addOwnTrafficScope(countSql, countParams, scope, { from: "from_session", to: "session_name" });
    return Number(db.get<{ cnt: number | string }>(countSql, ...countParams)?.cnt ?? 0);
  }

  let total = 0;
  for (const q of buildRestrictedPendingInboxCountQueries(scope, alias)) {
    total += Number(db.get<{ cnt: number | string }>(q.sql, ...q.params)?.cnt ?? 0);
  }
  return total;
}

/** Opt-in for a single network. Bind the already scoped inbox page to the
 * logical task of a verified reply in one bounded query. inbox.id is a
 * transport id; inbox.node_id is the recipient, never the worker. */
export function attachReplyUsageReferences(
  rows: { id: string; type: string; network_id?: string; late?: boolean; task_id?: string }[],
  scope: RestNetworkScope, networkId: string, allowed: ReadonlySet<string> | null,
): void {
  const page = new Map(rows.filter(r => r.network_id === networkId && r.type === "reply" && !r.late).map(r => [r.id, r]));
  if (!page.size || allowed?.size === 0) return;
  const params = [networkId, ...page.keys()];
  const ids = Array.from(page.keys(), (_, i) => `?${i + 2}`).join(", ");
  const sql = addAgentTimelineScope(
    `SELECT i.id, t.task_id, t.to_node_id
       FROM inbox i JOIN tasks t ON t.network_id = i.network_id AND t.task_id = i.in_reply_to
      WHERE i.network_id = ?1 AND i.id IN (${ids}) AND i.type = 'reply'
        AND t.status = 'replied' AND t.from_name = i.session_name AND t.to_name = i.from_session`,
    params, scope, {
      network: "t.network_id", from: "t.from_name", to: "t.to_name",
      fromNodeId: "t.from_node_id", toNodeId: "t.to_node_id",
    },
  );
  for (const match of db.all<{ id: string; task_id: string; to_node_id: string | null }>(sql, ...params)) {
    const row = page.get(match.id);
    if (row && match.to_node_id && (!allowed || allowed.has(match.to_node_id))) row.task_id = match.task_id;
  }
}
