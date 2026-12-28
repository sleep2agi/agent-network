// #6915 (parent #6893) — Whole-tree recall (POST /api/tasks/:id/tree/recall)
// and root-human-originator delegation checks for descendant recall / queue replacement.
import type { db as HubDb } from "./db.js";
import { addAgentTimelineScope, type RestNetworkScope } from "./network-scope.js";
import { TASK_REST_SELECT } from "./rest-projections.js";
import { recallTaskRecord, type RecallableTaskRow } from "./task-recall.js";
import { TASK_TREE_MAX_DEPTH, TASK_TREE_MAX_NODES } from "./task-tree.js";

const TIMELINE_COLS = {
  from: "from_name",
  to: "to_name",
  fromNodeId: "from_node_id",
  toNodeId: "to_node_id",
} as const;

const MAX_ANCESTOR_HOPS = 8;

export const TASK_TREE_CONTROL_SQL = {
  selectAncestor:
    "SELECT task_id, parent_task_id, network_id, from_node_id, from_name FROM tasks WHERE task_id = ?1 LIMIT 1",
  selectRoot:
    `SELECT ${TASK_REST_SELECT} FROM tasks WHERE task_id = ?1`,
  selectChildrenBatch:
    `SELECT ${TASK_REST_SELECT} FROM tasks WHERE parent_task_id IN (?1) AND network_id = ?2 ORDER BY created_at ASC, task_id ASC LIMIT ?3`,
  selectHasDeeper:
    "SELECT 1 AS more FROM tasks WHERE parent_task_id IN (?1) AND network_id = ?2 LIMIT 1",
} as const;

export interface AncestorTaskRow {
  task_id: string;
  parent_task_id: string | null;
  network_id: string | null;
  from_node_id: string | null;
  from_name: string | null;
}

/** Walk same-network parent_task_id links up to the root task (cycle-safe, bounded hops). */
export function resolveSameNetworkRootTask(
  database: typeof HubDb,
  task: Pick<AncestorTaskRow, "task_id" | "parent_task_id" | "network_id" | "from_node_id" | "from_name">,
): AncestorTaskRow | null {
  const netId = task.network_id ?? null;
  const visited = new Set<string>([task.task_id]);
  let current: AncestorTaskRow = {
    task_id: task.task_id,
    parent_task_id: task.parent_task_id ?? null,
    network_id: netId,
    from_node_id: task.from_node_id ?? null,
    from_name: task.from_name ?? null,
  };
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && current.parent_task_id; hop++) {
    const parentId = current.parent_task_id;
    if (visited.has(parentId)) return null;
    const parent = database.get<AncestorTaskRow>(TASK_TREE_CONTROL_SQL.selectAncestor, parentId);
    if (!parent || (parent.network_id ?? null) !== netId) return null;
    visited.add(parent.task_id);
    current = parent;
  }
  return current.parent_task_id ? null : current;
}

/** True iff task is a descendant of a same-network human-originated root sent by callerUsername. */
export function isRootHumanOriginator(
  database: typeof HubDb,
  task: Pick<AncestorTaskRow, "task_id" | "parent_task_id" | "network_id" | "from_node_id" | "from_name">,
  callerUsername: string | null | undefined,
): boolean {
  if (!callerUsername || !task.parent_task_id) return false;
  const root = resolveSameNetworkRootTask(database, task);
  if (!root || root.task_id === task.task_id) return false;
  return !root.from_node_id && root.from_name === callerUsername;
}

function appendSameNetworkFilter(sql: string, params: unknown[], netId: string | null): string {
  if (netId !== null) {
    params.push(netId);
    return `${sql} AND network_id = ?${params.length}`;
  }
  return `${sql} AND network_id IS NULL`;
}

export interface TreeRecallResult {
  ok: true;
  root_task_id: string;
  recalled: string[];
  already_recalled: string[];
  skipped_terminal: Array<{ task_id: string; status: string }>;
  truncated: boolean;
}

/**
 * Atomically recall every non-terminal task in a tree (descendants first, then root),
 * strictly skipping terminal tasks (replied/failed/expired/cancelled) to preserve #6880.
 */
export function recallTaskTree(
  database: typeof HubDb,
  opts: {
    scope: RestNetworkScope;
    root: RecallableTaskRow;
    actor: string;
    onRecalled?: (taskId: string, netId: string | null) => void;
  },
): TreeRecallResult {
  const { scope, root, actor, onRecalled } = opts;
  const rootNetId = typeof root.network_id === "string" && root.network_id ? root.network_id : null;
  const visited = new Set<string>([root.task_id]);
  const descendants: RecallableTaskRow[] = [];
  let frontier: string[] = [root.task_id];
  let truncated = false;

  for (let depth = 1; depth <= TASK_TREE_MAX_DEPTH && frontier.length > 0; depth++) {
    const remaining = TASK_TREE_MAX_NODES - descendants.length;
    if (remaining <= 0) break;
    const params: unknown[] = [...frontier];
    const inClause = frontier.map((_, i) => `?${i + 1}`).join(", ");
    let sql = `SELECT ${TASK_REST_SELECT} FROM tasks WHERE parent_task_id IN (${inClause})`;
    sql = appendSameNetworkFilter(sql, params, rootNetId);
    sql = addAgentTimelineScope(sql, params, scope, TIMELINE_COLS);
    params.push(remaining + 1);
    sql += ` ORDER BY created_at ASC, task_id ASC LIMIT ?${params.length}`;

    const rows = database.all<RecallableTaskRow>(sql, ...params);
    const nextFrontier: string[] = [];
    for (const row of rows) {
      if (visited.has(row.task_id)) {
        truncated = true;
        continue;
      }
      if (descendants.length >= TASK_TREE_MAX_NODES) {
        truncated = true;
        break;
      }
      visited.add(row.task_id);
      descendants.push(row);
      nextFrontier.push(row.task_id);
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

  const recalled: string[] = [];
  const alreadyRecalled: string[] = [];
  const skippedTerminal: Array<{ task_id: string; status: string }> = [];

  // Recall deepest descendants first, then root, so coordinators cannot observe half-cancelled roots.
  const ordered = [...descendants.reverse(), root];
  for (const item of ordered) {
    const outcome = recallTaskRecord(database, { task: item, actor });
    if (outcome.ok) {
      if (outcome.already_recalled) {
        alreadyRecalled.push(item.task_id);
      } else {
        recalled.push(item.task_id);
        onRecalled?.(item.task_id, rootNetId);
      }
    } else {
      skippedTerminal.push({ task_id: item.task_id, status: outcome.task_status });
    }
  }

  return {
    ok: true,
    root_task_id: root.task_id,
    recalled,
    already_recalled: alreadyRecalled,
    skipped_terminal: skippedTerminal,
    truncated,
  };
}
