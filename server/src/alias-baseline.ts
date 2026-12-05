// #2571（第三轮）—— 每个目标自己的「投递→首次活动」p99 基线。
//
// 为什么需要（2026-10-27 实测）：
//   同一个「10 分钟没消费就报警」的判据，在两种节奏下表现完全相反 ——
//     7 天基线：delivered→首次活动 p50=1s p90=6s  p99=12min ⇒ >600s 只占 1.2%
//     某一晚：  p50=32s  p90=411s p99=1573s        ⇒ >600s 占 5.4%，其中 43% 最终成功
//   全局常数不可能同时适配“全员都在跑长 turn”和“某个节点单独卡死”。
//   ⇒ 判据改成 **age > max(全局下限, 该 alias 自己的 p99 × 1.5)**：
//     全队一起变慢 ⇒ 各自基线一起抬高，不炸屏；单个节点变慢 ⇒ 它自己的基线没高，立刻显形。
//
// 这张表只是**缓存**（派生数据）：算错了重算即可，不影响投递/回复语义。
// 样本不足（< MIN_SAMPLES）的 alias 不写行 ⇒ 巡逻退回全局阈值（行为与 .163 完全一致）。

import { db } from "./db.js";

export const ALIAS_BASELINE_TABLE = "alias_latency_baseline";
export const BASELINE_WINDOW_DAYS = 7;
export const BASELINE_MIN_SAMPLES = 20;
/** 阈值 = max(全局下限, p99 × 这个倍数)。1.5 是“比它自己最慢的 1% 再宽 50%”。 */
export const BASELINE_P99_FACTOR = 1.5;

/**
 * 基线的**上限**：再慢的节点，等满 30 分钟也必须报。
 *
 * 没有这条上限时，p99=3017s（50 分钟）的节点会把自己的阈值推到 75 分钟 —— 它卡死时永远不报。
 * 生产实测（2026-10-27 用最近 24h 数据回溯模拟）：加基线后 46 条 → 8 条（-83%），
 * 但被抑制的样本里出现了 `TMA设计师` 两条最终 **failed** 的任务（它的 p99 是 50 分钟）
 * ⇒ 慢节点需要一条“无论如何都要响”的底线。
 */
export const BASELINE_MAX_SECONDS = 1800;

// #2571 —— 最近一次刷新的结果，供 /health 暴露（只读、聚合，不含 alias 明细）。
// 为什么需要：告警阈值依赖这张缓存表；「为什么这条没报/为什么报了」第一个要看的就是
// 「基线最近一次什么时候算的、算出来几行」。否则只能进机器 sqlite。
let lastRefresh: { at: string; rows: number; aliases: number } | null = null;

export function aliasBaselineRefreshState(): { at: string; rows: number; aliases: number } | null {
  return lastRefresh;
}

export function ensureAliasBaselineTable(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${ALIAS_BASELINE_TABLE} (
      alias        TEXT NOT NULL,
      network_id   TEXT NOT NULL,
      p99_seconds  INTEGER NOT NULL,
      samples      INTEGER NOT NULL,
      computed_at  TEXT NOT NULL,
      PRIMARY KEY (alias, network_id)
    );
    CREATE INDEX IF NOT EXISTS idx_alias_baseline_computed
      ON ${ALIAS_BASELINE_TABLE}(computed_at);
  `);
}

/**
 * #5936: PostgreSQL 时间戳统一按 UTC 解释，不依赖会话 TimeZone：
 * - 带 `Z` 或显式偏移（`+08:00` / `-0500` / `+08`）的 ISO 文本保留原偏移直接 `CAST(... AS TIMESTAMPTZ)`；
 * - 无时区文本（`YYYY-MM-DD HH:MM:SS`）用 `CAST(... AS TIMESTAMP) AT TIME ZONE 'UTC'` 强制按 UTC 解释；
 * - 正则中用 `{0,1}` 替代 `?`，避免被 `sqliteToPostgres()` 误替换成 `$N` 占位符。
 */
function pgUtcTimestamptz(expr: string): string {
  return `CASE WHEN (${expr}) ~* '(Z|:[0-9]{2}(\\.[0-9]+){0,1}[+-][0-9]{2}(:[0-9]{2}|[0-9]{2}){0,1})$' THEN CAST(${expr} AS TIMESTAMPTZ) ELSE CAST(${expr} AS TIMESTAMP) AT TIME ZONE 'UTC' END`;
}

/**
 * 重新计算基线。只统计**成功任务**（replied）且已经进过 runtime 的样本：
 * 失败/未开始的任务会把“没消费”混进“消费慢”，两者不是一回事。
 */
export function refreshAliasBaseline(now = new Date()): { rows: number } {
  ensureAliasBaselineTable();
  const iso = now.toISOString();
  const since = new Date(now.getTime() - BASELINE_WINDOW_DAYS * 86_400_000).toISOString();
  // #5936: PostgreSQL 没有 SQLite 的 `julianday(...)` 和双参 `MAX(a, b)`，也要求
  // FROM 子查询必须有别名；按方言输出标准 PG 表达式（`EXTRACT(EPOCH FROM ...)` +
  // `pgUtcTimestamptz` 消除会话时区/夏令时依赖 + `TRUNC/FLOOR` 对齐向零截断），SQLite 路径保持不变。
  const pgActiveExpr = "COALESCE(NULLIF(started_at, ''), NULLIF(runtime_submitted_at, ''), NULLIF(completed_at, ''))";
  const sql = db.dialect === "postgres"
    ? `INSERT INTO ${ALIAS_BASELINE_TABLE} (alias, network_id, p99_seconds, samples, computed_at)
       SELECT alias, network_id, CAST(TRUNC(CAST(seconds AS NUMERIC)) AS BIGINT), samples, ?2
         FROM (
           SELECT to_name AS alias,
                  network_id,
                  seconds,
                  samples,
                  ROW_NUMBER() OVER (PARTITION BY to_name, network_id ORDER BY seconds) AS rn,
                  CAST(FLOOR(samples * 0.99) AS BIGINT) AS p99_rank
             FROM (
               SELECT to_name,
                      network_id,
                      EXTRACT(EPOCH FROM (
                        (${pgUtcTimestamptz(pgActiveExpr)})
                        - (${pgUtcTimestamptz("delivered_at")})
                      )) AS seconds,
                      COUNT(*) OVER (PARTITION BY to_name, network_id) AS samples
                 FROM tasks
                WHERE status = 'replied'
                  AND delivered_at IS NOT NULL
                  AND delivered_at <> ''
                  AND ${pgActiveExpr} IS NOT NULL
                  AND created_at >= ?1
             ) AS base
         ) AS ranked
        WHERE samples >= ?3
          AND rn = CASE WHEN p99_rank > 1 THEN p99_rank ELSE 1 END
       ON CONFLICT(alias, network_id) DO UPDATE SET
         p99_seconds = excluded.p99_seconds,
         samples = excluded.samples,
         computed_at = excluded.computed_at`
    : `INSERT INTO ${ALIAS_BASELINE_TABLE} (alias, network_id, p99_seconds, samples, computed_at)
       SELECT alias, network_id, CAST(seconds AS INTEGER), samples, ?2
         FROM (
           SELECT to_name AS alias,
                  network_id,
                  seconds,
                  samples,
                  ROW_NUMBER() OVER (PARTITION BY to_name, network_id ORDER BY seconds) AS rn,
                  CAST(samples * 0.99 AS INTEGER) AS p99_rank
             FROM (
               SELECT to_name,
                      network_id,
                      (julianday(COALESCE(started_at, runtime_submitted_at, completed_at)) - julianday(delivered_at)) * 86400.0 AS seconds,
                      COUNT(*) OVER (PARTITION BY to_name, network_id) AS samples
                 FROM tasks
                WHERE status = 'replied'
                  AND delivered_at IS NOT NULL
                  AND COALESCE(started_at, runtime_submitted_at, completed_at) IS NOT NULL
                  AND created_at >= ?1
             ) AS base
         ) AS ranked
        WHERE samples >= ?3
          AND rn = MAX(1, p99_rank)
       ON CONFLICT(alias, network_id) DO UPDATE SET
         p99_seconds = excluded.p99_seconds,
         samples = excluded.samples,
         computed_at = excluded.computed_at`;
  const result = db.run(sql, [since, iso, BASELINE_MIN_SAMPLES]);
  // 窗口内没有样本的 alias（长期不活跃）不该继续用旧基线兜着。
  db.run(`DELETE FROM ${ALIAS_BASELINE_TABLE} WHERE computed_at < ?1`, [since]);
  const aliases = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${ALIAS_BASELINE_TABLE}`)?.n ?? 0;
  lastRefresh = { at: iso, rows: result.changes, aliases: Number(aliases) };
  return { rows: result.changes };
}

/** 只读查询（排障 / 测试用）。 */
export function aliasBaseline(alias: string, networkId: string): { p99Seconds: number; samples: number } | null {
  try {
    const row = db.get<{ p99_seconds: number; samples: number }>(
      `SELECT p99_seconds, samples FROM ${ALIAS_BASELINE_TABLE} WHERE alias = ?1 AND network_id = ?2`,
      alias, networkId,
    );
    return row ? { p99Seconds: Number(row.p99_seconds), samples: Number(row.samples) } : null;
  } catch {
    // 表还没建（老库/单测里没跑过 refresh）⇒ 当作没有基线。
    return null;
  }
}
