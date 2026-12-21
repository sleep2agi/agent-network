import { db } from "./db.js";

/** Metadata only: the body of an ordinary blocked task is never fetched by this scan. */
export function isAuthenticatedHumanInboxRow(row: { type: string; meta_json: unknown }): boolean {
  if (row.type !== "task" && row.type !== "broadcast") return false;
  let parsed: unknown;
  try { parsed = typeof row.meta_json === "string" ? JSON.parse(row.meta_json) : null; }
  catch { return false; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const meta = parsed as Record<string, unknown>;
  return meta.auth_origin === "user" && (meta.voice_call === true
    || (meta.source === "dashboard-chat"
      && typeof meta.client_request_id === "string" && /^dreq_[a-f0-9]{32}$/.test(meta.client_request_id)));
}

export type HumanFirstSelectedRow = {
  id: string;
  bucket: 0 | 1;
  priority_rank: 0 | 1 | 2;
  created_at: string;
  fifo_id: number;
};

type KeysetPos = { priority_rank: number; created_at: string; fifo_id: number };

function toSelected(
  row: { id: string; priority_rank: number; created_at: string; fifo_id: number },
  bucket: 0 | 1,
): HumanFirstSelectedRow {
  const rank = Number(row.priority_rank);
  return {
    id: row.id,
    bucket,
    priority_rank: rank === 0 || rank === 1 ? rank : 2,
    created_at: String(row.created_at),
    fifo_id: Number(row.fifo_id),
  };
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
    maxHuman: number;
    maxOrdinary: number;
    stopWhenHumanFull: boolean;
    stopWhenOrdinaryFull: boolean;
  },
): { human: HumanFirstSelectedRow[]; ordinary: HumanFirstSelectedRow[]; examined: number } {
  const human: HumanFirstSelectedRow[] = [];
  const ordinary: HumanFirstSelectedRow[] = [];
  let cursor: KeysetPos | undefined = opts.after;
  let examined = 0;
  const rank = "CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END";
  const done = () =>
    (opts.stopWhenHumanFull && human.length >= opts.maxHuman)
    || (opts.stopWhenOrdinaryFull && ordinary.length >= opts.maxOrdinary);

  while (!done()) {
    const pageParams = [...params];
    let sql = `SELECT id, type, meta_json, created_at, rowid AS fifo_id, ${rank} AS priority_rank ${whereSql}`;
    if (cursor) {
      const n = pageParams.length + 1;
      sql += ` AND (${rank}, created_at, rowid) > (?${n}, ?${n + 1}, ?${n + 2})`;
      pageParams.push(cursor.priority_rank, cursor.created_at, cursor.fifo_id);
    }
    sql += ` ORDER BY ${rank}, created_at, rowid LIMIT 256`;
    const page = db.all<{ id: string; type: string; meta_json: unknown; priority_rank: number; created_at: string; fifo_id: number }>(sql, ...pageParams);
    if (!page.length) break;
    for (const row of page) {
      examined++;
      if (isAuthenticatedHumanInboxRow(row)) {
        if (human.length < opts.maxHuman) human.push(toSelected(row, 0));
      } else if (ordinary.length < opts.maxOrdinary) {
        ordinary.push(toSelected(row, 1));
      }
      if (done()) break;
    }
    cursor = page[page.length - 1];
    if (page.length < 256) break;
  }
  return { human, ordinary, examined };
}

/** Caller supplies the already-authorized recipient/network WHERE clause. Both DB dialects
 * support this scalar keyset; no JSON SQL extension, OFFSET, or arbitrary depth cutoff. */
export function selectHumanInboxIds(whereSql: string, params: unknown[], limit: number) {
  const res = scanMetadata(whereSql, params, {
    maxHuman: limit,
    maxOrdinary: 0,
    stopWhenHumanFull: true,
    stopWhenOrdinaryFull: false,
  });
  return { ids: res.human.map((r) => r.id), examined: res.examined };
}

/**
 * #6111: Lossless total-order keyset pagination for `human_first=true`.
 *
 * Total order over all unread rows matching `whereSql`:
 *   (bucket, priority_rank, created_at, fifo_id)
 * where bucket=0 is authenticated human rows and bucket=1 is ordinary rows.
 *
 * - Page 1 (`!after`): single metadata pass collects up to `limit + 1` bucket-0
 *   rows and up to `limit + 1` bucket-1 rows without extra DB queries or extra
 *   examined-row inflation.
 * - Continuation in bucket 0 (`after.bucket === 0`): resumes bucket 0 strictly
 *   after `after`; if bucket 0 exhausts before `limit + 1` rows, seamlessly
 *   spills over to the start of bucket 1.
 * - Continuation in bucket 1 (`after.bucket === 1`): resumes bucket 1 strictly
 *   after `after`, skipping all bucket-0 rows so promoted rows from earlier
 *   pages are never duplicated.
 */
export function selectHumanFirstPage(
  whereSql: string,
  params: unknown[],
  limit: number,
  after?: { bucket: 0 | 1; priorityRank: 0 | 1 | 2; createdAt: string; fifoId: number },
): { selected: HumanFirstSelectedRow[]; hasMore: boolean; examined: number } {
  const need = limit + 1;
  if (!after) {
    const pass = scanMetadata(whereSql, params, {
      maxHuman: need,
      maxOrdinary: need,
      stopWhenHumanFull: true,
      stopWhenOrdinaryFull: false,
    });
    const combined = [...pass.human, ...pass.ordinary].slice(0, need);
    return {
      selected: combined.slice(0, limit),
      hasMore: combined.length > limit,
      examined: pass.examined,
    };
  }

  const afterPos: KeysetPos = {
    priority_rank: after.priorityRank,
    created_at: after.createdAt,
    fifo_id: after.fifoId,
  };

  if (after.bucket === 0) {
    const b0 = scanMetadata(whereSql, params, {
      after: afterPos,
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
    after: afterPos,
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
