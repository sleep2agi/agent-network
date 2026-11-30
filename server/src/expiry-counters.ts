// 2026-10-31 —— **「这条任务到死都没被取走」要有计数**（#3271 的直接产物）。
//
// 现场：一台节点上有 4 条任务，一次又一次「等满 60 分钟 ⇒ expired」，而**积压数两次读数都是 4**。
// 「又过期了一条」是可见的（Hub 会发通知），但「这台节点连续 N 次一次都没取走」没有任何读数 ——
// 于是派单方只能靠人记住「这台不行」。
//
// 与 rejection-counters.ts 同一套约束：
//   ① 按**节点**分桶，不是只有一个总数（要回答「是哪一台」）
//   ② 窗口必须与 startedAt 一起读（进程重启归零，而「归零」与「没发生」同值）
//   ③ 键必须有限：node id 来自我们自己的节点表，不随请求内容膨胀
//
// 🔴 最要紧的一条区分：**「过期时已经被取走过」不算「never picked up」**。
//    server.ts 的 patrol 里那条注释（#500）已经写过：consumed_at < expires_at 的任务
//    只是「还没回报完成」，不是「没人取」。把它们算进来，计数就变成「过期了多少条」，
//    而那是另一个（更没用的）数。
//
// 本计数器属于「只有异常路径能让它 +1」那一类 ⇒ 必须有 must-fire：
// 注入一条真实过期（未消费）看它跳没跳，且**再注入一条已消费后过期的看它跳不跳**（负数用例）。
export type NeverConsumedExpiryCounters = {
  /** 统计窗口左端（进程启动时刻，ISO）。与「归零」区分必需。 */
  since: string;
  /** 累计「过期且从未被取走」的任务数（所有节点）。 */
  total: number;
  /** 按节点分桶；键是 node alias（可读），值是计数。空桶不出现。 */
  by_node: Record<string, number>;
  /** 每个节点最近一次「从未取走」的时刻（ISO）。**光有计数会永久拉黑一台恢复了的节点。** */
  last_at: Record<string, string>;
  /**
   * 2026-11-16 —— 每个节点最近几次「从未取走」的时刻（ISO，旧→新，最多 RECENT_CAP 条）。
   * 闸要数的是「最后一次回复**之后**」的过期；只有 count + lastAt 时，回复之前攒下的过期
   * 会和回复之后的一条一起被算进去（现场：TMA客户端欧 内存 4、库里回复之后只有 2，仍被拒）。
   */
  recent_at?: Record<string, string[]>;
};

/** 每个节点保留的最近过期时刻条数（够判阈值 3，键有限、不随请求膨胀）。 */
const RECENT_CAP = 16;
type Bucket = { count: number; lastAt: number; recent: number[] };
const counters = new Map<string, Bucket>();
let since = new Date().toISOString();

/** 记一次「过期且从未取走」。node 名用别名（人读），没有别名时退回 node id。 */
export function noteNeverConsumedExpiry(node: string, now = Date.now()): void {
  const key = node || "(unknown)";
  const prev = counters.get(key);
  const recent = [...(prev?.recent ?? []), now].slice(-RECENT_CAP);
  counters.set(key, { count: (prev?.count ?? 0) + 1, lastAt: now, recent });
}

export function neverConsumedExpiryCounters(): NeverConsumedExpiryCounters {
  let total = 0;
  const by_node: Record<string, number> = {};
  const last_at: Record<string, string> = {};
  const recent_at: Record<string, string[]> = {};
  for (const [k, v] of [...counters.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    by_node[k] = v.count;
    last_at[k] = new Date(v.lastAt).toISOString();
    recent_at[k] = v.recent.map(t => new Date(t).toISOString());
    total += v.count;
  }
  return { since, total, by_node, last_at, recent_at };
}

/** 仅测试用：清零并重置窗口。 */
export function resetNeverConsumedExpiryCountersForTest(now = new Date()): void {
  counters.clear();
  since = now.toISOString();
}

/**
 * #3271 —— 派单侧的**硬闸**判据（纯函数，便于单测）。
 *
 * 起因：一台节点连续 9 次「等满 60 分钟未取走」，而每一次都只是「又过期了一条」的通知。
 * 派单方只能靠人记住。⇒ 这里把它变成一个**在派单那一刻就拒绝**的判据，并留一个显式出口。
 *
 * 三条设计选择：
 *   ① 阈值取「本进程窗口内 ≥3 次」——一次两次可能是宿主重启，三次已经是形态。
 *   ② 出口是 `force`，且**只有人**能用（节点令牌不能自己给自己放行）——与既有的
 *      `assertNodeHealthy(force, forceAllowed)` 同一条规矩。
 *   ③ 拒绝体给全：alias / expiries / window_since / 下一步。只说 "refused" 会让调用方去猜。
 */
export const NEVER_CONSUME_LIMIT = 3;
/** 「最近一次从未取走」超过这个时长 ⇒ 不再拒发（节点可能已经恢复；计数仍留在读数里）。 */
export const NEVER_CONSUME_STALE_MS = 2 * 60 * 60_000;

/**
 * #3271 🔴 2026-10-31 修 —— 这道闸原来**只读进程内计数器**，而计数器随部署归零。
 *
 * 实测打脸：`.254` 部署（22:39）之后我给 TM官网运维 派了一条自检任务，
 * 它明明已经 10 次「到死没被取走」，闸却 `ok:true` 放行了 —— 因为计数器在重启时被清空。
 * ⇒ **证据的生命期比故障短**：故障以「周」计，计数器以「本次进程」计。
 *    一条只在本次进程内有效的判据，会被每一次发版重置，而发版比故障频繁得多。
 *
 * 所以判据必须有一个**持久**来源：tasks 表里已经写着每一条过期的 `status='expired'` 与
 * `consumed_at IS NULL` —— 那是过期发生时就落库的事实，不随重启消失。
 *
 * 两个来源**取并集**（不是二选一）：
 *   · 进程内计数器：本次进程内发生的最新鲜的那几条（可能在 tasks 行写之前就有）
 *   · tasks 表：跨重启的历史（窗口由调用方给，默认 7 天 —— 与「节点可能恢复」同一个取舍）
 */
export interface PersistentExpiryEvidence {
  /** 「最后一次成功回复之后」仍过期且无回复的条数。 */
  expiries: number;
  /** 这些过期里最近的一条（用于读数，不用于时效判断）。 */
  last_at: string | null;
  /** 该节点最后一次成功回复的时间（含 task_late_replies）；null = 从来没有回复过（那才是真正的「从未消费」）。 */
  last_reply_at: string | null;
  /**
   * #5893 —— 该节点最近一次被 cancel_task / expired-hygiene 清理过期行的时刻
   * （`tasks` 中 `status = 'cancelled'` 或 `status = 'expired' AND result IS NOT NULL` 的最新 `COALESCE(completed_at, created_at)`）。
   * 仅用来给进程内内存计数器 `recent_at` / `last_at` 划清「清理边界」：
   * 当 DB 中未取消过期行已被清到 `< limit` 时，清理之前留在内存里的旧时间戳不再继续锁死活节点 2 小时；
   * 若 DB 中仍有 `>= limit` 条未取消过期行，`fromDb >= limit` 仍会严格拒发。
   */
  last_cancelled_at?: string | null;
}

export const NEVER_CONSUME_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

function toSqliteUtc(ms: number): string {
  const normalized = new Date(ms).toISOString().replace("T", " ").replace("Z", "");
  return normalized.endsWith(".000") ? normalized.slice(0, -4) : normalized;
}

/** SQL 侧时间串规整：统一把 ISO 的 'T' / 'Z' / 尾随 '.000' 规整成可与 SQLite UTC 串一致比较的格式，同时保留非零毫秒精度。 */
const sqlNormTime = (expr: string) => `REPLACE(REPLACE(RTRIM(${expr}, 'Z'), 'T', ' '), '.000', '')`;

function pickNewerHubTime(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  const msA = parseHubTime(a);
  const msB = parseHubTime(b);
  if (msA !== null && msB !== null) return msB > msA ? b : a;
  if (msB !== null) return b;
  if (msA !== null) return a;
  return b > a ? b : a;
}

const SQLITE_WHOLE_SECOND_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/;

/**
 * 判断一条内存过期时刻 `memMs`（毫秒级）是否不晚于 DB 里的边界时刻 `boundaryRaw`（回复或取消）。
 * SQLite `datetime('now')` 只精确到整秒（丢弃毫秒），同一秒内先后发生「巡检标 expired → 立刻
 * cancel_task / task_late_replies」时，整秒字符串解析出的 ms 会比同秒的 `Date.now()` 小最多 999ms。
 * 因此当 `boundaryRaw` 为无小数的 SQLite 整秒字符串时按整秒比较；带小数或 ISO 串时按精确毫秒比较。
 */
function isAtOrBeforeBoundary(memMs: number, boundaryRaw: string | null | undefined): boolean {
  const boundaryMs = parseHubTime(boundaryRaw);
  if (boundaryMs === null) return false;
  if (typeof boundaryRaw === "string" && SQLITE_WHOLE_SECOND_RE.test(boundaryRaw)) {
    return Math.floor(memMs / 1000) * 1000 <= boundaryMs;
  }
  return memMs <= boundaryMs;
}

/**
 * #3271 🔴 2026-10-31 第二次修正 —— 判据的**语义**错了，不只是寿命。
 *
 * 第一次修正（内存 ∪ tasks 表）解决的是「部署清空计数器」，但生产实测仍然放行，查库后发现：
 *
 *     tasks WHERE to_name='TM官网运维'
 *       replied            252 条   ← 它其实会干活
 *       status='expired'    37 条   且 consumed_at 全为 NULL
 *       全库 consumed_at 非空 83,332 条（这个字段是被正常使用的）
 *
 * ⇒ **`consumed_at IS NULL` 不等于「从未取走」**：这台节点回复过 252 条，只是从不写这个字段。
 *    计数器叫「从未取走」，量的却是「没写 consumed_at」—— 我把字段名当成了行为名。
 *
 * 所以判据改为**以「最后一次成功回复」为界**：
 *   「在你最后一次回复之后，又有多少条过期且没人回」= 它到底还在不在服务。
 *   之后已经回复过 ⇒ 放行（它是活的，只是某几条没接）。
 *
 * 这也让固定 TTL 变得不必要：DB 这条路自带边界（回复时间），
 * 而固定 TTL 是凭直觉定的 —— 实测那台节点的故障节律是「天」，我给的是「2 小时」。
 *
 * #5893 2026-11-30 修正 —— 纳管迟到回复（`task_late_replies`）与清理边界（`last_cancelled_at`）：
 *   ① 节点超时后通过 `task_late_replies`（`status IN ('replied','completed')`）回传的结果同样是
 *      真实存活证据，必须与 `tasks` 回复取较新值作为 `last_reply_at`。
 *   ② 运维或 `expired-hygiene` 通过 `cancel_task` 清理过期行后，DB 中 `expiries` 已降到阈值以下，
 *      同时返回 `last_cancelled_at` 让闸清掉清理时刻之前留在内存桶里的旧过期时间戳，避免误锁 2 小时。
 */
export function persistentNeverConsumedExpiries(
  db: { get<T = any>(sql: string, ...params: any[]): T | null },
  alias: string,
  networkId: string | null,
  opts: { now?: number; lookbackMs?: number } = {},
): PersistentExpiryEvidence {
  const sinceMs = (opts.now ?? Date.now()) - (opts.lookbackMs ?? NEVER_CONSUME_LOOKBACK_MS);
  const since = toSqliteUtc(sinceMs);

  // ① 最后一次成功回复（replied / completed 都算「还活着」的证据；含 task_late_replies）。
  // 统一把 ISO 的 'T' / 'Z' / 尾随 '.000' 规整掉，保留非零毫秒精度，避免混用 ISO 与 SQLite 串时
  // 因为 ASCII 'T' > ' ' 导致 MAX() 选到更旧的 ISO 行，也避免同秒毫秒级事件被截断折叠。
  const normTaskTime = sqlNormTime("COALESCE(completed_at, created_at)");
  const normLateTime = sqlNormTime("lr.created_at");
  const reply = networkId
    ? db.get<{ last: string | null }>(
        `SELECT MAX(${normTaskTime}) AS last FROM tasks
          WHERE to_name = ?1 AND network_id = ?2 AND status IN ('replied','completed')`,
        alias, networkId)
    : db.get<{ last: string | null }>(
        `SELECT MAX(${normTaskTime}) AS last FROM tasks
          WHERE to_name = ?1 AND status IN ('replied','completed')`,
        alias);
  let nodeId: string | null = null;
  try {
    const nodeRow = networkId
      ? db.get<{ node_id: string | null }>(
          `SELECT node_id FROM nodes WHERE alias = ?1 AND network_id = ?2 LIMIT 1`,
          alias, networkId)
      : db.get<{ node_id: string | null }>(
          `SELECT node_id FROM nodes WHERE alias = ?1 LIMIT 1`,
          alias);
    nodeId = nodeRow?.node_id ?? null;
  } catch {
    // 最小化单测夹具可能未建 nodes 表：安全退回仅按 tasks.to_name 匹配。
    nodeId = null;
  }
  let lateReplyLast: string | null = null;
  try {
    const late = networkId
      ? (nodeId
          ? db.get<{ last: string | null }>(
              `SELECT MAX(${normLateTime}) AS last
                 FROM task_late_replies lr
                 JOIN tasks t ON t.task_id = lr.task_id
                WHERE t.network_id = ?2
                  AND (t.to_name = ?1 OR lr.from_node_id = ?3)
                  AND lr.status IN ('replied','completed')`,
              alias, networkId, nodeId)
          : db.get<{ last: string | null }>(
              `SELECT MAX(${normLateTime}) AS last
                 FROM task_late_replies lr
                 JOIN tasks t ON t.task_id = lr.task_id
                WHERE t.to_name = ?1 AND t.network_id = ?2
                  AND lr.status IN ('replied','completed')`,
              alias, networkId))
      : (nodeId
          ? db.get<{ last: string | null }>(
              `SELECT MAX(${normLateTime}) AS last
                 FROM task_late_replies lr
                 JOIN tasks t ON t.task_id = lr.task_id
                WHERE (t.to_name = ?1 OR lr.from_node_id = ?2)
                  AND lr.status IN ('replied','completed')`,
              alias, nodeId)
          : db.get<{ last: string | null }>(
              `SELECT MAX(${normLateTime}) AS last
                 FROM task_late_replies lr
                 JOIN tasks t ON t.task_id = lr.task_id
                WHERE t.to_name = ?1
                  AND lr.status IN ('replied','completed')`,
              alias));
    lateReplyLast = late?.last ?? null;
  } catch {
    // 最小化/老旧单测夹具可能未建 task_late_replies 表：安全降级，不抛异常。
    lateReplyLast = null;
  }
  const lastReplyAt = pickNewerHubTime(reply?.last ?? null, lateReplyLast);

  // ② 它之后仍「过期且无回复」的条数：以过期转终态时刻 COALESCE(completed_at, created_at)
  // 与边界比较，避免「早于回复入队、晚于回复才过期」的真实失效在 Hub 重启后被漏判。
  const lastReplyMs = parseHubTime(lastReplyAt);
  const boundary = lastReplyMs !== null && lastReplyMs > sinceMs ? toSqliteUtc(lastReplyMs) : since;
  const row = networkId
    ? db.get<{ n: number; last: string | null }>(
        `SELECT COUNT(*) AS n, MAX(${normTaskTime}) AS last FROM tasks
          WHERE to_name = ?1 AND network_id = ?2 AND status = 'expired' AND result IS NULL
            AND ${normTaskTime} > ?3
            -- #3271 后续 —— **诊断探针不算证据**：我自己派去测「它到底消不消费」的 probe，
            -- 过期后与「一条真活没人接」在表里同形；用它去证明节点不行，是自证。
            AND COALESCE(meta_json, '') NOT LIKE '%"probe"%'`,
        alias, networkId, boundary)
    : db.get<{ n: number; last: string | null }>(
        `SELECT COUNT(*) AS n, MAX(${normTaskTime}) AS last FROM tasks
          WHERE to_name = ?1 AND status = 'expired' AND result IS NULL
            AND ${normTaskTime} > ?2
            AND COALESCE(meta_json, '') NOT LIKE '%"probe"%'`,
        alias, boundary);

  // ③ 最近一次过期清理/取消时刻（cancel_task / expired-hygiene），仅用于解除陈旧内存假锁。
  const cancelled = networkId
    ? db.get<{ last: string | null }>(
        `SELECT MAX(${normTaskTime}) AS last FROM tasks
          WHERE to_name = ?1 AND network_id = ?2
            AND (status = 'cancelled' OR (status = 'expired' AND result IS NOT NULL))`,
        alias, networkId)
    : db.get<{ last: string | null }>(
        `SELECT MAX(${normTaskTime}) AS last FROM tasks
          WHERE to_name = ?1
            AND (status = 'cancelled' OR (status = 'expired' AND result IS NOT NULL))`,
        alias);

  return {
    expiries: Number(row?.n ?? 0),
    last_at: row?.last ?? null,
    last_reply_at: lastReplyAt,
    last_cancelled_at: cancelled?.last ?? null,
  };
}

export type NeverConsumeGate =
  | { ok: true }
  | { ok: false; error: "target_never_consumes"; alias: string; expiries: number; window_since: string; last_reply_at: string | null; message: string };

export function neverConsumeGate(input: {
  alias: string;
  counters: NeverConsumedExpiryCounters;
  force: boolean;
  /** 人令牌才能用 force；节点令牌传 false。 */
  forceAllowed: boolean;
  limit?: number;
  /** 「最近一次」的时效：超过它就不再拒发（节点可能已经恢复）。 */
  staleAfterMs?: number;
  now?: number;
  /** tasks 表里的历史（跨重启）。与进程内计数器**取并集**，见 persistentNeverConsumedExpiries 的注释。 */
  persistent?: PersistentExpiryEvidence;
}): NeverConsumeGate {
  const limit = input.limit ?? NEVER_CONSUME_LIMIT;
  // 2026-11-13 —— **内存计数也要以「最后一次回复」为界**（与 DB 证据同一条判据）。
  // 现场：TMA客户端欧 卡住期间攒了 ≥3 次内存过期，之后它恢复并正常回复了，DB 证据随即归零，
  // 但内存桶只有 count + lastAt，没有回复边界 ⇒ 闸继续拒发直到 2 小时 TTL 或 Hub 重启。
  // 有人为此重启了 Hub。回复本身就是「它活着」的证据：最后一次回复晚于内存里最近一次过期
  // ⇒ 那些内存计数全部发生在恢复之前，不再算数。
  //
  // 2026-11-30 (#5893) —— 同样适用于 `cancel_task` / `expired-hygiene` 清理边界（`last_cancelled_at`）：
  // 清理之前攒进内存桶的过期时间戳不再在 DB 已被清到 `< limit` 后继续锁死节点 2 小时；
  // 若 DB 里仍有 `>= limit` 条未取消过期行，下面的 `fromDb >= limit` 仍会严格拒发。
  const memLastAt = parseHubTime(input.counters.last_at?.[input.alias]);
  const lastReplyRaw = input.persistent?.last_reply_at ?? null;
  const lastCancelledRaw = input.persistent?.last_cancelled_at ?? null;
  const hasMemoryBoundary = parseHubTime(lastReplyRaw) !== null || parseHubTime(lastCancelledRaw) !== null;
  const isSupersededByDbBoundary = (t: number): boolean =>
    isAtOrBeforeBoundary(t, lastReplyRaw) || isAtOrBeforeBoundary(t, lastCancelledRaw);
  const memorySuperseded = memLastAt !== null && isSupersededByDbBoundary(memLastAt);
  // 2026-11-16 —— 只比「最近一次」不够：回复/清理之后哪怕再过期一条，之前攒的也会全部复活。
  // 有逐条时刻时，只数**晚于最后一次回复与清理边界**的那几条。
  const recent = input.counters.recent_at?.[input.alias];
  const fromMemory = memorySuperseded ? 0
    : recent && hasMemoryBoundary
      ? recent.map(parseHubTime).filter((t): t is number => t !== null && !isSupersededByDbBoundary(t)).length
      : (input.counters.by_node[input.alias] ?? 0);
  const fromDb = input.persistent?.expiries ?? 0;
  const expiries = Math.max(fromMemory, fromDb);
  if (expiries < limit) return { ok: true };
  // DB 证据**自带边界**（「最后一次回复之后」），所以它不需要固定 TTL —— 那个 TTL 是我拍的。
  // 只有「纯内存计数」这条路才需要时效：它没有回复时间可比，只能靠时长兜底。
  if (fromDb >= limit) {
    if (input.force && input.forceAllowed) return { ok: true };
    return {
      ok: false,
      error: "target_never_consumes",
      alias: input.alias,
      expiries,
      window_since: input.counters.since,
      last_reply_at: input.persistent?.last_reply_at ?? null,
      message:
        `this target has ${fromDb} expired task(s) with no reply since its last reply`
        + `${input.persistent?.last_reply_at ? ` (${input.persistent.last_reply_at})` : " (it has never replied)"}; `
        + `nothing will queue correctly here until it replies again — pass force:true (user tokens) if you know it recovered, `
        + `or as a user token cancel the expired rows (cancel_task accepts expired for user tokens) to clear this gate`,
    };
  }
  // 2026-10-31 —— **只数不衰减会把恢复了的节点永久拉黑**。
  // 实测的教训来自另一台机（TM中转运维）：连「抑制了多少」这个数本身都在被环缓冲淘汰，
  // 所以任何「累计」都只在它的窗口内可引用；这里把窗口写进判据：最近一次过期超过 TTL ⇒ 放行。
  // 两个来源的时间格式不同（内存是 ISO，tasks 表是 SQLite 的 "YYYY-MM-DD HH:MM:SS" UTC），
  // 原来按字符串排序再 Date.parse —— 后者会把 SQLite 时间当成**本地时间**解析（Hub 机是 UTC+8）。
  const lastAtMs = [input.counters.last_at?.[input.alias], input.persistent?.last_at ?? undefined]
    .map(parseHubTime)
    .filter((x): x is number => x !== null)
    .reduce<number | null>((a, b) => (a === null || b > a ? b : a), null);
  if (lastAtMs !== null) {
    const age = (input.now ?? Date.now()) - lastAtMs;
    if (age > (input.staleAfterMs ?? NEVER_CONSUME_STALE_MS)) return { ok: true };
  }
  if (input.force && input.forceAllowed) return { ok: true };
  return {
    ok: false,
    error: "target_never_consumes",
    alias: input.alias,
    expiries,
    window_since: input.counters.since,
    last_reply_at: input.persistent?.last_reply_at ?? null,
    message:
      `this target has expired ${expiries} task(s) without ever taking one (window since ${input.counters.since}); `
      + `nothing will queue correctly here until it consumes again — pass force:true (user tokens) if you know it recovered`,
  };
}

/**
 * 解析 Hub 里出现的两种时间：ISO（带 Z / 偏移）和 SQLite `datetime('now')` 的
 * "YYYY-MM-DD HH:MM:SS"（UTC、无时区标记）。后者必须按 UTC 解析，不能交给 Date.parse 当本地时间。
 */
export function parseHubTime(v: string | null | undefined): number | null {
  if (typeof v !== "string" || !v) return null;
  const sqlite = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(v);
  const ms = Date.parse(sqlite ? `${sqlite[1]}T${sqlite[2]}Z` : v);
  return Number.isFinite(ms) ? ms : null;
}
