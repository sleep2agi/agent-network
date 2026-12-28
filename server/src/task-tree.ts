// #6911 (parent #6893) — Read-only task tree aggregation (GET /api/tasks/:id/tree)
// and parent_task_id visibility check for GET /api/tasks?parent_task_id=<id>.
import type { db as HubDb } from "./db.js";
import { addAgentTimelineScope, type RestNetworkScope } from "./network-scope.js";
import { redactTokens } from "./redact-tokens.js";
import { TASK_REST_SELECT } from "./rest-projections.js";
import { withBusyElapsed } from "./scheduled-failure-code.js";
import { withTaskAttachmentSummary } from "./task-attachment-summary.js";
import { attachTaskQueues } from "./task-queue-receipt.js";
import { delegatedQueueActions } from "./task-queue-replace.js";
import { overlayTaskStageFromMemory } from "./task-stage-memory.js";

export const TASK_TREE_MAX_DEPTH = 3;
export const TASK_TREE_MAX_NODES = 64;
export const TASK_TREE_CONTENT_PREVIEW_CHARS = 160;
export const TASK_TREE_RESULT_PREVIEW_CHARS = 240;

const TIMELINE_COLS = {
  from: "from_name",
  to: "to_name",
  fromNodeId: "from_node_id",
  toNodeId: "to_node_id",
} as const;

const TERMINAL_STATUSES = new Set(["replied", "failed", "cancelled", "expired"]);
const FILE_URL_RE = /(?:https?:\/\/[^\s)>"']+)?\/api\/files\/[A-Za-z0-9._-]+(?:\?[^\s)>"']*)?/gi;

export const TASK_TREE_SQL = {
  selectRoot: `SELECT ${TASK_REST_SELECT} FROM tasks WHERE task_id = ?1`,
  selectParentScope: "SELECT task_id, network_id FROM tasks WHERE task_id = ?1",
  selectChildrenBatch: `SELECT ${TASK_REST_SELECT} FROM tasks WHERE parent_task_id IN (?1) AND network_id = ?2 ORDER BY created_at ASC, task_id ASC LIMIT ?3`,
  selectHasDeeper: "SELECT 1 AS more FROM tasks WHERE parent_task_id IN (?1) AND network_id = ?2 LIMIT 1",
} as const;

export interface TaskTreeNode {
  task_id: string;
  parent_task_id: string | null;
  depth: number;
  from_node_id: string | null;
  from_name: string | null;
  to_node_id: string | null;
  to_name: string | null;
  priority: string | null;
  status: string;
  created_at: string | null;
  delivered_at: string | null;
  started_at: string | null;
  runtime_submitted_at: string | null;
  consumed_at: string | null;
  completed_at: string | null;
  expires_at: string | null;
  network_id: string | null;
  thread_id: string | null;
  turn_id: string | null;
  content_preview: string | null;
  result_preview: string | null;
  request_attachment_count: number;
  reply_attachment_count: number;
  attachment_direction: string;
  queue?: unknown;
  stage?: unknown;
  stage_history?: unknown;
  busy_elapsed_ms?: number;
}

export interface TaskTreeSummary {
  total: number;
  created: number;
  delivered: number;
  acked: number;
  running: number;
  queued: number;
  replied: number;
  failed: number;
  cancelled: number;
  expired: number;
  active: number;
  terminal: number;
  all_children_terminal: boolean;
  root_terminal: boolean;
  max_depth_reached: number;
  truncated: boolean;
}

export interface TaskTreeResult {
  ok: true;
  root: TaskTreeNode;
  children: TaskTreeNode[];
  summary: TaskTreeSummary;
}

export function sanitizeTaskTreePreview(text: unknown, maxChars: number): string | null {
  if (typeof text !== "string") return null;
  const cleaned = redactTokens(text)
    .replace(FILE_URL_RE, "[attachment]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : cleaned;
}

export function findVisibleParentTask(
  database: typeof HubDb,
  scope: RestNetworkScope,
  parentTaskId: string,
): { task_id: string; network_id: string | null } | null {
  const params: unknown[] = [parentTaskId];
  let sql: string = TASK_TREE_SQL.selectParentScope;
  sql = addAgentTimelineScope(sql, params, scope, TIMELINE_COLS);
  sql += " LIMIT 1";
  const row = database.get<{ task_id: string; network_id: string | null }>(sql, ...params);
  return row ? { task_id: row.task_id, network_id: row.network_id ?? null } : null;
}

function projectNode(raw: any, depth: number): TaskTreeNode {
  const enriched = overlayTaskStageFromMemory(
    typeof raw.network_id === "string" ? raw.network_id : null,
    withTaskAttachmentSummary(withBusyElapsed(raw)),
  );
  const node: TaskTreeNode = {
    task_id: String(enriched.task_id),
    parent_task_id: enriched.parent_task_id ?? null,
    depth,
    from_node_id: enriched.from_node_id ?? null,
    from_name: enriched.from_name ?? null,
    to_node_id: enriched.to_node_id ?? null,
    to_name: enriched.to_name ?? null,
    priority: enriched.priority ?? null,
    status: String(enriched.status ?? "unknown"),
    created_at: enriched.created_at ?? null,
    delivered_at: enriched.delivered_at ?? null,
    started_at: enriched.started_at ?? null,
    runtime_submitted_at: enriched.runtime_submitted_at ?? null,
    consumed_at: enriched.consumed_at ?? null,
    completed_at: enriched.completed_at ?? null,
    expires_at: enriched.expires_at ?? null,
    network_id: enriched.network_id ?? null,
    thread_id: enriched.thread_id ?? null,
    turn_id: enriched.turn_id ?? null,
    content_preview: sanitizeTaskTreePreview(enriched.content, TASK_TREE_CONTENT_PREVIEW_CHARS),
    result_preview: sanitizeTaskTreePreview(enriched.result, TASK_TREE_RESULT_PREVIEW_CHARS),
    request_attachment_count: enriched.request_attachment_count,
    reply_attachment_count: enriched.reply_attachment_count,
    attachment_direction: enriched.attachment_direction,
  };
  if (enriched.queue !== undefined) node.queue = enriched.queue;
  if (enriched.stage !== undefined) node.stage = enriched.stage;
  if (enriched.stage_history !== undefined) node.stage_history = enriched.stage_history;
  if (typeof enriched.busy_elapsed_ms === "number") node.busy_elapsed_ms = enriched.busy_elapsed_ms;
  return node;
}

function appendSameNetworkFilter(sql: string, params: unknown[], netId: string | null): string {
  if (netId !== null) {
    params.push(netId);
    return `${sql} AND network_id = ?${params.length}`;
  }
  return `${sql} AND network_id IS NULL`;
}

export function buildTaskTree(
  database: typeof HubDb,
  scope: RestNetworkScope,
  rootTaskId: string,
  opts?: { maxDepth?: number; maxNodes?: number; humanViewer?: string | null },
): TaskTreeResult | null {
  const maxDepth = Math.max(1, Math.min(opts?.maxDepth ?? TASK_TREE_MAX_DEPTH, TASK_TREE_MAX_DEPTH));
  const maxNodes = Math.max(1, Math.min(opts?.maxNodes ?? TASK_TREE_MAX_NODES, TASK_TREE_MAX_NODES));

  const rootParams: unknown[] = [rootTaskId];
  let rootSql: string = TASK_TREE_SQL.selectRoot;
  rootSql = addAgentTimelineScope(rootSql, rootParams, scope, TIMELINE_COLS);
  rootSql += " LIMIT 1";
  const rawRoot = database.get<any>(rootSql, ...rootParams);
  if (!rawRoot) return null;

  const rootNetId = typeof rawRoot.network_id === "string" && rawRoot.network_id ? rawRoot.network_id : null;
  const visited = new Set<string>([String(rawRoot.task_id)]);
  const collected: Array<{ raw: any; depth: number }> = [];
  let frontier: string[] = [String(rawRoot.task_id)];
  let truncated = false;
  let maxDepthReached = 0;

  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const remaining = maxNodes - collected.length;
    if (remaining <= 0) break;
    const params: unknown[] = [...frontier];
    const inClause = frontier.map((_, i) => `?${i + 1}`).join(", ");
    let sql = `SELECT ${TASK_REST_SELECT} FROM tasks WHERE parent_task_id IN (${inClause})`;
    sql = appendSameNetworkFilter(sql, params, rootNetId);
    sql = addAgentTimelineScope(sql, params, scope, TIMELINE_COLS);
    params.push(remaining + 1);
    sql += ` ORDER BY created_at ASC, task_id ASC LIMIT ?${params.length}`;

    const rows = database.all<any>(sql, ...params);
    const nextFrontier: string[] = [];
    for (const row of rows) {
      const id = String(row.task_id);
      if (visited.has(id)) {
        truncated = true;
        continue;
      }
      if (collected.length >= maxNodes) {
        truncated = true;
        break;
      }
      visited.add(id);
      collected.push({ raw: row, depth });
      maxDepthReached = Math.max(maxDepthReached, depth);
      nextFrontier.push(id);
    }
    frontier = nextFrontier;
  }

  if (!truncated && frontier.length > 0) {
    const params: unknown[] = [...frontier];
    const inClause = frontier.map((_, i) => `?${i + 1}`).join(", ");
    let moreSql = `SELECT 1 AS more FROM tasks WHERE parent_task_id IN (${inClause})`;
    moreSql = appendSameNetworkFilter(moreSql, params, rootNetId);
    moreSql = addAgentTimelineScope(moreSql, params, scope, TIMELINE_COLS);
    moreSql += " LIMIT 1";
    if (database.get<{ more: number }>(moreSql, ...params)) {
      truncated = true;
    }
  }

  const allRaw = [rawRoot, ...collected.map((c) => c.raw)];
  // Only a scoped, human-originated root confers delegated child controls.
  // All descendants above come from the same network and visible ancestor chain.
  const viewer = opts?.humanViewer;
  const ownsRoot = !!viewer && !rawRoot.parent_task_id && !rawRoot.from_node_id && rawRoot.from_name === viewer;
  attachTaskQueues(allRaw, ownsRoot ? (row, receipt, phase) => {
    // A direct sender uses the ordinary queue policy, not delegation.
    if (!row.from_node_id && row.from_name === viewer) return;
    return delegatedQueueActions(row, receipt, phase);
  } : undefined);

  const root = projectNode(rawRoot, 0);
  const children = collected.map((c) => projectNode(c.raw, c.depth));

  const counts = { created: 0, delivered: 0, acked: 0, running: 0, replied: 0, failed: 0, cancelled: 0, expired: 0 };
  for (const child of children) {
    if (child.status in counts) counts[child.status as keyof typeof counts]++;
  }
  const queued = counts.created + counts.delivered + counts.acked;
  const active = queued + counts.running;
  const terminal = counts.replied + counts.failed + counts.cancelled + counts.expired;

  return {
    ok: true,
    root,
    children,
    summary: {
      total: children.length,
      ...counts,
      queued,
      active,
      terminal,
      all_children_terminal: children.length > 0 && active === 0,
      root_terminal: TERMINAL_STATUSES.has(root.status),
      max_depth_reached: maxDepthReached,
      truncated,
    },
  };
}
