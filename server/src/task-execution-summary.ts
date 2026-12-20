// Optional, human-facing counts for the current chat or Studio. Independent of the
// timeline cursor, event window and page size. Never read the task body or receipt.
import type { DbAdapter } from "./db-adapter.js";
import { addAgentTimelineScope, type RestNetworkScope } from "./network-scope.js";
import { parseHubTimestamp } from "./hub-timestamp.js";
import { getTaskStageMemoryEntry } from "./task-stage-memory.js";
import { QUEUE_OPEN_STATUSES_SQL } from "./task-queue-ahead.js";

const DAY = 86_400_000;
const MAX_OPEN = 4096;
type Counts = { executing: number; queued: number; waiting: number };
type NodeCount = Counts & { alias: string; node_id: string | null };
type Row = {
  task_id: string; to_name: string; to_node_id: string | null; status: string;
  consumed_at: string | null; delivered_at: string | null; activity: string;
  expires_at: string | null; queue_phase: number | null;
};

export function executionQuery(scope: RestNetworkScope, toName: string | undefined, now: number) {
  // Matches idx_tasks_open_activity. Long-running tasks stay in the window when
  // activity is reported, even if created before the 24h stale boundary.
  const recent = "coalesce(last_activity_at, consumed_at, runtime_submitted_at, started_at, delivered_at, created_at)";
  const args: unknown[] = [new Date(now - DAY).toISOString().slice(0, 19).replace("T", " ")];
  let sql = `SELECT task_id, to_name, to_node_id, status, consumed_at, delivered_at, expires_at,
    ${recent} AS activity,
    (SELECT q.phase_no FROM task_queue_receipts q WHERE q.task_id = tasks.task_id AND q.snapshot IS NOT NULL) AS queue_phase
    FROM tasks WHERE completed_at IS NULL AND status IN ${QUEUE_OPEN_STATUSES_SQL} AND ${recent} >= ?1`;
  sql = addAgentTimelineScope(sql, args, scope, {
    from: "from_name", fromNodeId: "from_node_id", to: "to_name", toNodeId: "to_node_id",
  });
  if (toName) { args.push(toName); sql += " AND to_name = ?" + args.length; }
  return { sql: sql + " ORDER BY activity DESC, task_id LIMIT " + (MAX_OPEN + 1), args };
}

function classify(row: Row, networkId: string, now: number): keyof Counts | null {
  const activity = parseHubTimestamp(row.activity);
  if (activity === null || activity < now - DAY || activity > now + 60_000) return null;
  const stage = getTaskStageMemoryEntry(networkId, row.task_id, now)?.stage;
  // 'running', an ACK, runtime submission, process_in_flight_count or a
  // starting event alone can all precede the actual execution boundary.
  const consumed = parseHubTimestamp(row.consumed_at);
  if ((consumed !== null && consumed <= now + 60_000) ||
      stage === "thinking" || stage === "tool" || stage === "responding") return "executing";
  const expiry = parseHubTimestamp(row.expires_at);
  if (expiry !== null && expiry <= now) return null;
  if (row.queue_phase !== null && [0, 1, 2].includes(row.queue_phase)) return "queued";
  if (row.status === "created" && !row.delivered_at) return "queued";
  return "waiting";
}

export function executionProjection(
  database: DbAdapter, scope: RestNetworkScope, query: URLSearchParams,
  authenticatedHuman: boolean, toName?: string, now = Date.now(),
) {
  const net = scope.networkId;
  if (!authenticatedHuman || scope.denied || !net || query.get("network_id") !== net ||
      query.get("include_execution") !== "1") return {};
  const { sql, args } = executionQuery(scope, toName, now);
  // The optional projection must never prevent the timeline from loading.
  let rows: Row[];
  try { rows = database.all<Row>(sql, ...args); } catch { return {}; }
  const nodes = new Map<string, NodeCount>();
  const total: Counts = { executing: 0, queued: 0, waiting: 0 };
  // One row per primary key. Same thread, same alias or same process does not
  // mean the same task. A single node may own several active tasks.
  for (const row of rows.slice(0, MAX_OPEN)) {
    const key = classify(row, net, now);
    if (!key) continue;
    const id = JSON.stringify([row.to_node_id, row.to_name]);
    const item = nodes.get(id) ?? { alias: row.to_name, node_id: row.to_node_id, executing: 0, queued: 0, waiting: 0 };
    item[key]++;
    total[key]++;
    nodes.set(id, item);
  }
  // Keep ETag stable as long as counts are unchanged. The client records
  // successful observations (including 304) locally.
  return { execution: {
    version: 1, network_id: net, target: toName ?? null, restricted: !!scope.agentRestriction?.networkIds.includes(net),
    partial: rows.length > MAX_OPEN, ...total,
    nodes: [...nodes.values()].sort((a, b) => a.alias.localeCompare(b.alias) || (a.node_id ?? "").localeCompare(b.node_id ?? "")),
  } };
}
