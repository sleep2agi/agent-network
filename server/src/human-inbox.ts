import { db } from "./db.js";
import { INBOX_WORK_TYPE_RANK_SQL } from "./inbox-cursor.js";

/** Metadata only: the body of an ordinary blocked task is never fetched by this scan. */
export function isAuthenticatedHumanInboxRow(row: { type: string; meta_json: unknown }): boolean {
  if (row.type !== "task" && row.type !== "broadcast") return false;
  let parsed: unknown;
  try { parsed = typeof row.meta_json === "string" ? JSON.parse(row.meta_json) : null; }
  catch { return false; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const meta = parsed as Record<string, unknown>;
  return meta.auth_origin === "user" && (meta.voice_call === true
    || meta.command_mode === "orchestrate_v1"
    || (meta.source === "dashboard-chat"
      && typeof meta.client_request_id === "string" && /^dreq_[a-f0-9]{32}$/.test(meta.client_request_id)));
}

export type HumanFirstSelectedRow = {
  id: string;
  bucket: 0 | 1 | 2;
  priority_rank: 0 | 1 | 2;
  created_at: string;
  fifo_id: number;
  front_rank?: number;
};

type KeysetPos = { front_bucket: 0 | 1; front_sort: number; type_rank: 0 | 1; priority_rank: number; created_at: string; fifo_id: number };

const FRONT_BUCKET_SQL = "CASE WHEN front_rank IS NOT NULL THEN 0 ELSE 1 END";
const FRONT_SORT_SQL = "CASE WHEN front_rank IS NOT NULL THEN -front_rank ELSE 0 END";
const PRIORITY_RANK_SQL = "CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END";

function toSelected(
  row: { id: string; priority_rank: number; created_at: string; fifo_id: number; front_rank?: number | null },
  bucket: 0 | 1 | 2,
): HumanFirstSelectedRow {
  const rank = Number(row.priority_rank);
  const frontRank = row.front_rank !== null && row.front_rank !== undefined && Number.isFinite(Number(row.front_rank))
    ? Number(row.front_rank)
    : undefined;
  return {
    id: row.id,
    bucket,
    priority_rank: rank === 0 || rank === 1 ? rank : 2,
    created_at: String(row.created_at),
    fifo_id: Number(row.fifo_id),
    ...(frontRank !== undefined ? { front_rank: frontRank } : {}),
  };
}

function compareFrontRows(a: HumanFirstSelectedRow, b: HumanFirstSelectedRow): number {
  const fa = a.front_rank ?? 0;
  const fb = b.front_rank ?? 0;
  if (fa !== fb) return fb - fa;
  if (a.bucket !== b.bucket) return a.bucket - b.bucket;
  if (a.priority_rank !== b.priority_rank) return a.priority_rank - b.priority_rank;
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.fifo_id - b.fifo_id;
}

/**
 * Shared metadata-only keyset scanner for `human_first` inbox queries.
 * Caller supplies the already-authorized recipient/network/type WHERE clause.
 * Both DB dialects support this scalar keyset; no JSON SQL extension, OFFSET,
 * or arbitrary depth cutoff.
 */
function scanMetadata(
  whereSql: string,
  params: unknown[],
  opts: {
    after?: KeysetPos;
    frontFilter?: "only" | "none" | "all";
    maxFront?: number;
    maxHuman: number;
    maxOrdinary: number;
    stopWhenHumanFull: boolean;
    stopWhenOrdinaryFull: boolean;
    afterFrontRow?: HumanFirstSelectedRow;
  },
): { front: HumanFirstSelectedRow[]; human: HumanFirstSelectedRow[]; ordinary: HumanFirstSelectedRow[]; examined: number } {
  const front: HumanFirstSelectedRow[] = [];
  const human: HumanFirstSelectedRow[] = [];
  const ordinary: HumanFirstSelectedRow[] = [];
  const maxFront = opts.maxFront ?? 0;
  let cursor: KeysetPos | undefined = opts.after;
  let examined = 0;

  // SQL groups identical front ranks but only the metadata check below can
  // order humans within one group. Finish the boundary group across batches.
  let boundaryRank: number | undefined;
  scan: while (true) {
    const pageParams = [...params];
    let sql = `SELECT id, type, meta_json, front_rank, created_at, rowid AS fifo_id, ${FRONT_BUCKET_SQL} AS front_bucket, ${FRONT_SORT_SQL} AS front_sort, ${INBOX_WORK_TYPE_RANK_SQL} AS type_rank, ${PRIORITY_RANK_SQL} AS priority_rank ${whereSql}`;
    if (boundaryRank !== undefined) {
      pageParams.push(boundaryRank);
      sql += ` AND front_rank = ?${pageParams.length}`;
    } else if (opts.afterFrontRow?.front_rank !== undefined) {
      // Higher ranks are before the cursor. Keep its own group for tie-breaking.
      pageParams.push(opts.afterFrontRow.front_rank);
      sql += ` AND front_rank <= ?${pageParams.length}`;
    } else if (opts.frontFilter === "only") {
      sql += " AND front_rank IS NOT NULL";
    } else if (opts.frontFilter === "none") {
      sql += " AND front_rank IS NULL";
    }
    if (cursor) {
      const n = pageParams.length + 1;
      sql += ` AND (${FRONT_BUCKET_SQL}, ${FRONT_SORT_SQL}, ${INBOX_WORK_TYPE_RANK_SQL}, ${PRIORITY_RANK_SQL}, created_at, rowid) > (?${n}, ?${n + 1}, ?${n + 2}, ?${n + 3}, ?${n + 4}, ?${n + 5})`;
      pageParams.push(cursor.front_bucket, cursor.front_sort, cursor.type_rank, cursor.priority_rank, cursor.created_at, cursor.fifo_id);
    }
    sql += ` ORDER BY ${FRONT_BUCKET_SQL}, ${FRONT_SORT_SQL}, ${INBOX_WORK_TYPE_RANK_SQL}, ${PRIORITY_RANK_SQL}, created_at, rowid LIMIT 256`;
    const page = db.all<{
      id: string;
      type: string;
      meta_json: unknown;
      front_rank: number | null;
      front_bucket: number;
      front_sort: number;
      type_rank: number;
      priority_rank: number;
      created_at: string;
      fifo_id: number;
    }>(sql, ...pageParams);
    if (!page.length) break;
    for (const row of page) {
      if (boundaryRank !== undefined && (row.front_rank == null || Number(row.front_rank) !== boundaryRank)) break scan;
      examined++;
      const isHuman = isAuthenticatedHumanInboxRow(row);
      const isWork = Number(row.type_rank) === 0;
      const bucket: 0 | 1 | 2 = isHuman ? 0 : (isWork ? 1 : 2);
      if (row.front_rank !== null && row.front_rank !== undefined) {
        const selected = toSelected(row, bucket);
        if (opts.afterFrontRow && compareFrontRows(selected, opts.afterFrontRow) <= 0) {
          continue;
        }
        if (maxFront > 0) {
          front.push(selected);
          if (front.length === maxFront) boundaryRank = selected.front_rank;
        }
        continue;
      }
      if (isHuman) {
        if (human.length < opts.maxHuman) human.push(toSelected(row, 0));
      } else if (ordinary.length < opts.maxOrdinary) {
        ordinary.push(toSelected(row, isWork ? 1 : 2));
      }
      if (opts.stopWhenHumanFull && front.length + human.length >= opts.maxHuman) break scan;
      if (opts.stopWhenOrdinaryFull && ordinary.length >= opts.maxOrdinary) break scan;
    }
    // Retain only the best candidates while reading an unusually large tie.
    if (front.length > maxFront) {
      front.sort(compareFrontRows);
      front.length = maxFront;
    }
    const last = page[page.length - 1]!;
    cursor = {
      front_bucket: last.front_bucket === 0 ? 0 : 1,
      front_sort: Number(last.front_sort),
      type_rank: Number(last.type_rank) === 0 ? 0 : 1,
      priority_rank: Number(last.priority_rank),
      created_at: String(last.created_at),
      fifo_id: Number(last.fifo_id),
    };
    if (page.length < 256) break;
    // Once we reach unbumped receipts, the SQL order rules out any later
    // front row or human task/broadcast. Keep the lookahead for has_more.
    if (cursor.front_bucket === 1 && cursor.type_rank === 1 &&
        ordinary.length >= opts.maxOrdinary) break;
  }
  if (front.length > 1) front.sort(compareFrontRows);
  return {
    front: maxFront > 0 ? front.slice(0, maxFront) : [],
    human,
    ordinary,
    examined,
  };
}

/** Caller supplies the already-authorized recipient/network WHERE clause. Both DB dialects
 * support this scalar keyset; no JSON SQL extension, OFFSET, or arbitrary depth cutoff. */
export function selectHumanInboxIds(whereSql: string, params: unknown[], limit: number) {
  if (limit <= 0) return { ids: [], examined: 0 };
  const res = scanMetadata(whereSql, params, {
    frontFilter: "all",
    maxFront: limit,
    maxHuman: limit,
    maxOrdinary: 0,
    stopWhenHumanFull: true,
    stopWhenOrdinaryFull: false,
  });
  return { ids: [...res.front, ...res.human].slice(0, limit).map((r) => r.id), examined: res.examined };
}

/**
 * #6111 + #5379 + #6773: Lossless total-order keyset pagination for `human_first=true`.
 *
 * Total order over all unread rows matching `whereSql`:
 *   1. Bumped tier (`front_rank IS NOT NULL`): ordered by (front_rank DESC, bucket ASC, priority_rank ASC, created_at ASC, fifo_id ASC)
 *   2. Non-bumped human tier (`front_rank IS NULL`, bucket=0): ordered by (priority_rank ASC, created_at ASC, fifo_id ASC)
 *   3. Non-bumped ordinary executable work tier (`front_rank IS NULL`, bucket=1, control/task/broadcast): ordered by (priority_rank ASC, created_at ASC, fifo_id ASC)
 *   4. Non-bumped ordinary notification/receipt tier (`front_rank IS NULL`, bucket=2, reply/message/ack): ordered by (priority_rank ASC, created_at ASC, fifo_id ASC)
 */
export function selectHumanFirstPage(
  whereSql: string,
  params: unknown[],
  limit: number,
  after?: { bucket: 0 | 1 | 2; priorityRank: 0 | 1 | 2; createdAt: string; fifoId: number; frontRank?: number },
): { selected: HumanFirstSelectedRow[]; hasMore: boolean; examined: number } {
  const need = limit + 1;
  if (!after) {
    const pass = scanMetadata(whereSql, params, {
      frontFilter: "all",
      maxFront: need,
      maxHuman: need,
      maxOrdinary: need,
      stopWhenHumanFull: true,
      stopWhenOrdinaryFull: false,
    });
    const combined = [...pass.front, ...pass.human, ...pass.ordinary].slice(0, need);
    return {
      selected: combined.slice(0, limit),
      hasMore: combined.length > limit,
      examined: pass.examined,
    };
  }

  if (after.frontRank !== undefined) {
    const afterFrontRow: HumanFirstSelectedRow = {
      id: "",
      bucket: after.bucket,
      priority_rank: after.priorityRank,
      created_at: after.createdAt,
      fifo_id: after.fifoId,
      front_rank: after.frontRank,
    };
    const fRes = scanMetadata(whereSql, params, {
      frontFilter: "only",
      maxFront: need,
      maxHuman: 0,
      maxOrdinary: 0,
      stopWhenHumanFull: false,
      stopWhenOrdinaryFull: false,
      afterFrontRow,
    });
    let examined = fRes.examined;
    const combined: HumanFirstSelectedRow[] = [...fRes.front];
    if (combined.length < need) {
      const restNeed = need - combined.length;
      const rest = scanMetadata(whereSql, params, {
        frontFilter: "none",
        maxFront: 0,
        maxHuman: restNeed,
        maxOrdinary: restNeed,
        stopWhenHumanFull: true,
        stopWhenOrdinaryFull: false,
      });
      examined += rest.examined;
      combined.push(...rest.human, ...rest.ordinary);
    }
    const sliced = combined.slice(0, need);
    return {
      selected: sliced.slice(0, limit),
      hasMore: sliced.length > limit,
      examined,
    };
  }

  const afterPos: KeysetPos = {
    front_bucket: 1,
    front_sort: 0,
    type_rank: after.bucket === 2 ? 1 : 0,
    priority_rank: after.priorityRank,
    created_at: after.createdAt,
    fifo_id: after.fifoId,
  };

  if (after.bucket === 0) {
    const b0 = scanMetadata(whereSql, params, {
      frontFilter: "none",
      after: afterPos,
      maxFront: 0,
      maxHuman: need,
      maxOrdinary: 0,
      stopWhenHumanFull: true,
      stopWhenOrdinaryFull: false,
    });
    let examined = b0.examined;
    const combined: HumanFirstSelectedRow[] = [...b0.human];
    if (combined.length < need) {
      const b1Need = need - combined.length;
      const b1 = scanMetadata(whereSql, params, {
        frontFilter: "none",
        maxFront: 0,
        maxHuman: 0,
        maxOrdinary: b1Need,
        stopWhenHumanFull: false,
        stopWhenOrdinaryFull: true,
      });
      examined += b1.examined;
      combined.push(...b1.ordinary);
    }
    return {
      selected: combined.slice(0, limit),
      hasMore: combined.length > limit,
      examined,
    };
  }

  const b1 = scanMetadata(whereSql, params, {
    frontFilter: "none",
    after: afterPos,
    maxFront: 0,
    maxHuman: 0,
    maxOrdinary: need,
    stopWhenHumanFull: false,
    stopWhenOrdinaryFull: true,
  });
  return {
    selected: b1.ordinary.slice(0, limit),
    hasMore: b1.ordinary.length > limit,
    examined: b1.examined,
  };
}
