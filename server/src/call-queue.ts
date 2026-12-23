// #6645 — Lightweight read-only call task queue endpoint: GET /api/nodes/:nodeId/call-queue
// Aggregates inbound active/queued tasks, outbound active subtasks, and recent terminal tasks
// (<= 5, default 30m or ?since=), fused with `task-stage-memory`, with fail-closed auth & privacy.

import { db } from "./db.js";
import { parseDbTimestampMs } from "./db-timestamp.js";
import { canSeeAgent, isAgentRestricted, usernameIsAgentAlias, visibleAgents } from "./agent-access.js";
import { resolveNodeCaller } from "./create-node.js";
import { getTaskStageMemoryEntry } from "./task-stage-memory.js";
import type { TaskStagePhase } from "./task-stage-push.js";

const OPEN_ACTIVITY_EXPR = "coalesce(last_activity_at, consumed_at, runtime_submitted_at, started_at, delivered_at, created_at)";
const ACTIVE_STATUS_SET = new Set(["created", "delivered", "acked", "running"]);
const DONE_STATUS_SET = new Set(["replied", "completed"]);
const DEFAULT_TERMINAL_WINDOW_MS = 30 * 60_000;
const MAX_TERMINAL_ITEMS = 5;
const MAX_TITLE_CHARS = 60;
const MAX_RESPONSE_BYTES = 3950;
const TASK_COLS =
  "task_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, meta_json, parent_task_id, created_at, runtime_submitted_at, consumed_at, completed_at";

export type CallQueueDirection = "inbound" | "outbound";
export type CallQueueState = "working" | "queued" | "done" | "error";

export interface CallQueueItem {
  task_id: string;
  title: string;
  direction: CallQueueDirection;
  queue_state: CallQueueState;
  raw_status: string;
  queue_position: number | null;
  target_node_id: string | null;
  target_alias: string;
  from_alias: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  stage: TaskStagePhase | null;
  stage_detail: string | null;
  step_count: number | null;
  stage_updated_at: string | null;
  progress: number | null;
}

export interface CallQueueAuth {
  userId: string;
  networkId: string | null;
  username: string;
  tokenId: string | null;
}

interface RawTaskRow {
  task_id: string;
  from_node_id: string | null;
  from_name: string;
  to_node_id: string | null;
  to_name: string;
  priority: string;
  status: string;
  content: string;
  meta_json: string | null;
  parent_task_id: string | null;
  created_at: string;
  runtime_submitted_at: string | null;
  consumed_at: string | null;
  completed_at: string | null;
}

type VisibilityPolicy =
  | { kind: "full" }
  | { kind: "none" }
  | { kind: "peer_node"; nodeId: string }
  | { kind: "human_scoped"; username: string; restricted: boolean; visibleNodeIds: Set<string>; visibleAliases: Set<string> };

/** Exported for EXPLAIN QUERY PLAN & scale tests. */
export function callQueueQueries(networkId: string, nodeId: string) {
  return {
    open: {
      sql: `SELECT ${TASK_COLS} FROM tasks
            WHERE network_id = ?1 AND completed_at IS NULL
              AND status IN ('created', 'delivered', 'acked', 'running')
              AND ${OPEN_ACTIVITY_EXPR} >= datetime('now', '-86400 seconds')
              AND (to_node_id = ?2 OR from_node_id = ?2)
            ORDER BY ${OPEN_ACTIVITY_EXPR} DESC, task_id DESC LIMIT ?3`,
      params: [networkId, nodeId, 80] as any[],
    },
    inboundTerminal: {
      sql: `SELECT ${TASK_COLS} FROM tasks
            WHERE to_node_id = ?1 AND (network_id || '') = ?2
              AND (status || '') IN ('replied', 'completed', 'failed', 'cancelled', 'expired')
            ORDER BY created_at DESC LIMIT ?3`,
      params: [nodeId, networkId, 25] as any[],
    },
    outboundTerminal: {
      sql: `SELECT ${TASK_COLS} FROM tasks
            WHERE from_node_id = ?1 AND (network_id || '') = ?2
              AND (to_node_id IS NULL OR to_node_id != ?1)
              AND (status || '') IN ('replied', 'completed', 'failed', 'cancelled', 'expired')
            ORDER BY created_at DESC LIMIT ?3`,
      params: [nodeId, networkId, 25] as any[],
    },
  };
}

function toIsoOrNull(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const ms = parseDbTimestampMs(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function parseSinceParam(raw: string | null, nowMs: number): number | null {
  if (raw === null || raw.trim() === "") return nowMs - DEFAULT_TERMINAL_WINDOW_MS;
  const s = raw.trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    return n < 1e11 ? n * 1000 : n;
  }
  const ms = parseDbTimestampMs(s);
  return Number.isFinite(ms) ? ms : null;
}

const priorityRank = (p: string | null | undefined) => (p === "high" ? 0 : !p || p === "normal" ? 1 : 2);

function parseMetaObj(metaJson: string | null | undefined): Record<string, unknown> | null {
  if (!metaJson) return null;
  try {
    const v = JSON.parse(metaJson);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

/** Extract clean single-line summary (<= 60 chars), stripping CommHub wrappers & bare /api/files/ (#5916). */
export function extractCallQueueTitle(content: string, metaJson?: string | null): string {
  const meta = parseMetaObj(metaJson);
  let text = (typeof meta?.title === "string" && meta.title.trim()) || (typeof meta?.summary === "string" && meta.summary.trim()) || "";
  if (!text) {
    let body = String(content || "");
    const recv = [...body.matchAll(/收到来自\s+[^\r\n]{1,120}?\s+的(?:任务|消息|指令)[：:]\s*\r?\n?/g)];
    if (recv.length > 0) body = body.slice((recv[recv.length - 1].index ?? 0) + recv[recv.length - 1][0].length);
    body = body.replace(/[\r\n]+\[Agent Network\s*\/[\s\S]*$/i, "");
    text = body.split(/\r?\n/).map((l) => l.trim()).find(
      (l) => l.length > 0 && !/^\[scheduled by [^\]]+\]$/i.test(l) && !/^你是\s+.+，CommHub 网络中的 AI 节点/.test(l) && !/^【Agent Network 接入边界】/.test(l),
    ) ?? "";
  }
  const clean = text
    .replace(/\[[^\]]*\]\((?:https?:\/\/[^)\s]*)?\/api\/files\/[^)\s]+\)/gi, "[附件]")
    .replace(/(?:https?:\/\/[^\s"'<>)\]]*)?\/api\/files\/[A-Za-z0-9._-]+(?:\?[^\s"'<>)\]]*)?/gi, "[附件]")
    .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, " ")
    .replace(/^[#>\s]+/, "").replace(/\s+/g, " ").trim();
  if (!clean) return "（无标题任务）";
  const chars = Array.from(clean);
  return chars.length <= MAX_TITLE_CHARS ? clean : `${chars.slice(0, MAX_TITLE_CHARS - 1).join("")}…`;
}

/** Extract real structured fractional progress (0..100) only; never fabricate percentages. */
export function extractStructuredProgress(stageDetail: string | null, metaJson?: string | null): number | null {
  const meta = parseMetaObj(metaJson);
  if (meta) {
    if (typeof meta.progress === "number" && Number.isFinite(meta.progress) && meta.progress >= 0 && meta.progress <= 100) return Math.round(meta.progress);
    const done = typeof meta.completed_steps === "number" ? meta.completed_steps : typeof meta.done === "number" ? meta.done : null;
    const total = typeof meta.total_steps === "number" ? meta.total_steps : typeof meta.total === "number" ? meta.total : null;
    if (done !== null && total !== null && total > 0 && done >= 0 && done <= total) return Math.round((done / total) * 100);
  }
  if (!stageDetail) return null;
  const frac = /(?:^|[\s(（第步])(\d{1,3})\s*\/\s*(\d{1,3})(?:$|[\s)）步项个])/.exec(stageDetail);
  if (!frac) return null;
  const done = Number(frac[1]), total = Number(frac[2]);
  return total > 0 && done >= 0 && done <= total ? Math.round((done / total) * 100) : null;
}

function buildHumanParentOwnershipMap(networkId: string, rows: RawTaskRow[], username: string): Set<string> {
  const owned = new Set<string>(), visited = new Set<string>();
  const pending = new Set<string>(rows.map((r) => r.parent_task_id).filter((id): id is string => !!id));
  const info = new Map<string, { fromName: string; fromNodeId: string | null; parentId: string | null }>();
  for (let hop = 0; hop < 4 && pending.size > 0; hop++) {
    const batch = [...pending].filter((id) => !visited.has(id));
    pending.clear();
    if (!batch.length) break;
    batch.forEach((id) => visited.add(id));
    const ph = batch.map((_, i) => `?${i + 2}`).join(", ");
    for (const f of db.all<{ task_id: string; from_name: string; from_node_id: string | null; parent_task_id: string | null }>(
      `SELECT task_id, from_name, from_node_id, parent_task_id FROM tasks WHERE network_id = ?1 AND task_id IN (${ph})`, networkId, ...batch,
    )) {
      info.set(f.task_id, { fromName: f.from_name, fromNodeId: f.from_node_id, parentId: f.parent_task_id });
      if (f.parent_task_id && !visited.has(f.parent_task_id)) pending.add(f.parent_task_id);
    }
  }
  for (const id of info.keys()) {
    let cur: string | null = id;
    for (let depth = 0; depth < 5 && cur; depth++) {
      const p = info.get(cur);
      if (!p) break;
      if (p.fromNodeId == null) { if (p.fromName === username) owned.add(id); break; }
      cur = p.parentId;
    }
  }
  return owned;
}

function canCallerSeeRow(row: RawTaskRow, dir: CallQueueDirection, policy: VisibilityPolicy, ownedParents: Set<string>): boolean {
  if (policy.kind === "full") return true;
  if (policy.kind === "none") return false;
  if (policy.kind === "peer_node") return row.from_node_id === policy.nodeId || row.to_node_id === policy.nodeId;
  if (dir === "inbound") {
    if (row.from_node_id == null && row.from_name === policy.username) return true;
    if (row.from_node_id != null && row.parent_task_id && ownedParents.has(row.parent_task_id)) {
      return !policy.restricted || policy.visibleNodeIds.has(row.from_node_id) || policy.visibleAliases.has(row.from_name);
    }
    return false;
  }
  const targetIsSelf = row.to_node_id == null && row.to_name === policy.username;
  if (policy.restricted && !targetIsSelf && !((!!row.to_node_id && policy.visibleNodeIds.has(row.to_node_id)) || policy.visibleAliases.has(row.to_name))) {
    return false;
  }
  return targetIsSelf || (!!row.parent_task_id && ownedParents.has(row.parent_task_id));
}

function projectRow(row: RawTaskRow, dir: CallQueueDirection, nodeId: string, nodeAlias: string, networkId: string, queuePos: number | null): CallQueueItem {
  const active = ACTIVE_STATUS_SET.has(row.status);
  const stageMem = active ? getTaskStageMemoryEntry(networkId, row.task_id) : null;
  const consumed = row.consumed_at ?? stageMem?.consumedAt ?? null;
  const submitted = row.runtime_submitted_at ?? stageMem?.runtimeSubmittedAt ?? null;
  const queueState: CallQueueState = active ? (consumed !== null || row.status === "running" ? "working" : "queued") : DONE_STATUS_SET.has(row.status) ? "done" : "error";
  const stageDetail = active && stageMem?.detail ? stageMem.detail : null;
  return {
    task_id: row.task_id,
    title: extractCallQueueTitle(row.content, row.meta_json),
    direction: dir,
    queue_state: queueState,
    raw_status: row.status,
    queue_position: dir === "inbound" && queueState === "queued" ? queuePos : null,
    target_node_id: dir === "inbound" ? nodeId : row.to_node_id ?? null,
    target_alias: dir === "inbound" ? nodeAlias : row.to_name,
    from_alias: row.from_name,
    created_at: toIsoOrNull(row.created_at) ?? row.created_at,
    started_at: toIsoOrNull(consumed ?? submitted),
    completed_at: toIsoOrNull(row.completed_at),
    stage: active && stageMem?.stage ? stageMem.stage : null,
    stage_detail: stageDetail,
    step_count: active && stageMem && stageMem.stepCount > 0 ? stageMem.stepCount : null,
    stage_updated_at: active && stageMem?.stageUpdatedAt ? toIsoOrNull(stageMem.stageUpdatedAt) : null,
    progress: active ? extractStructuredProgress(stageDetail, row.meta_json) : null,
  };
}

export function handleNodeCallQueue(input: {
  nodeId: string;
  sinceParam: string | null;
  auth: CallQueueAuth | null;
  isAdmin: boolean;
  callerNetworkRole: (networkId: string) => string | null;
  nowMs?: number;
}): Response {
  if (!input.auth) return Response.json({ ok: false, error: "auth_required" }, { status: 401 });

  const nowMs = input.nowMs ?? Date.now();
  const sinceMs = parseSinceParam(input.sinceParam, nowMs);
  if (sinceMs === null) return Response.json({ ok: false, error: "invalid_since" }, { status: 400 });

  const node = db.get<{ node_id: string; alias: string | null; node_name: string; network_id: string | null; owner_user_id: string | null }>(
    "SELECT node_id, alias, node_name, network_id, owner_user_id FROM nodes WHERE node_id = ?1 LIMIT 1",
    input.nodeId,
  );
  if (!node || !node.network_id) return Response.json({ ok: false, error: "node_not_found" }, { status: 404 });
  const networkId = node.network_id;
  const nodeAlias = (node.alias && node.alias.trim()) || node.node_name || node.node_id;

  let policy: VisibilityPolicy = { kind: "none" };
  if (input.auth.networkId) {
    if (input.auth.networkId !== networkId) return Response.json({ ok: false, error: "access_denied" }, { status: 403 });
    const caller = resolveNodeCaller(input.auth.tokenId);
    if (!caller.ok || caller.kind !== "node" || caller.networkId !== networkId) {
      return Response.json({ ok: false, error: "access_denied" }, { status: 403 });
    }
    policy = caller.nodeId === node.node_id ? { kind: "full" } : { kind: "peer_node", nodeId: caller.nodeId };
  } else {
    const role = input.callerNetworkRole(networkId);
    if (!input.isAdmin && !role) return Response.json({ ok: false, error: "access_denied" }, { status: 403 });
    const restricted = !input.isAdmin && isAgentRestricted(input.auth.userId, networkId);
    if (restricted && !canSeeAgent(input.auth.userId, networkId, { nodeId: node.node_id, alias: node.alias ?? undefined })) {
      return Response.json({ ok: false, error: "access_denied" }, { status: 403 });
    }
    const fullAccess = input.isAdmin || role === "owner" || role === "admin" || (!!node.owner_user_id && node.owner_user_id === input.auth.userId);
    if (fullAccess) {
      policy = { kind: "full" };
    } else if (usernameIsAgentAlias(networkId, input.auth.username)) {
      policy = { kind: "none" };
    } else {
      const vis = restricted ? visibleAgents(input.auth.userId, networkId) : null;
      policy = { kind: "human_scoped", username: input.auth.username, restricted, visibleNodeIds: new Set(vis?.nodeIds ?? []), visibleAliases: new Set(vis?.aliases ?? []) };
    }
  }

  const q = callQueueQueries(networkId, node.node_id);
  const openRows = db.all<RawTaskRow>(q.open.sql, ...q.open.params);
  const inTermRows = db.all<RawTaskRow>(q.inboundTerminal.sql, ...q.inboundTerminal.params);
  const outTermRows = db.all<RawTaskRow>(q.outboundTerminal.sql, ...q.outboundTerminal.params);
  const ownedParents = policy.kind === "human_scoped" ? buildHumanParentOwnershipMap(networkId, [...openRows, ...inTermRows, ...outTermRows], policy.username) : new Set<string>();

  const allInboundQueued: RawTaskRow[] = [];
  const inboundWorking: RawTaskRow[] = [], inboundQueued: RawTaskRow[] = [], outboundActive: RawTaskRow[] = [];
  for (const row of openRows) {
    const isIn = row.to_node_id === node.node_id;
    const isOut = !isIn && row.from_node_id === node.node_id && row.to_node_id !== node.node_id;
    if (!isIn && !isOut) continue;
    if (isIn) {
      const consumed = row.consumed_at ?? getTaskStageMemoryEntry(networkId, row.task_id)?.consumedAt ?? null;
      const isWorking = consumed !== null || row.status === "running";
      if (!isWorking) allInboundQueued.push(row);
      if (!canCallerSeeRow(row, "inbound", policy, ownedParents)) continue;
      (isWorking ? inboundWorking : inboundQueued).push(row);
    } else {
      if (!canCallerSeeRow(row, "outbound", policy, ownedParents)) continue;
      outboundActive.push(row);
    }
  }
  const byQueueOrder = (a: RawTaskRow, b: RawTaskRow) =>
    priorityRank(a.priority) - priorityRank(b.priority) || parseDbTimestampMs(a.created_at) - parseDbTimestampMs(b.created_at) || a.task_id.localeCompare(b.task_id);
  allInboundQueued.sort(byQueueOrder);
  const physicalQueuePos = new Map<string, number>();
  allInboundQueued.forEach((r, i) => physicalQueuePos.set(r.task_id, i + 1));

  inboundWorking.sort((a, b) => parseDbTimestampMs(a.created_at) - parseDbTimestampMs(b.created_at) || a.task_id.localeCompare(b.task_id));
  inboundQueued.sort(byQueueOrder);
  outboundActive.sort((a, b) => parseDbTimestampMs(b.created_at) - parseDbTimestampMs(a.created_at) || a.task_id.localeCompare(b.task_id));

  const termPool: Array<{ row: RawTaskRow; dir: CallQueueDirection; sortMs: number }> = [];
  const seenTerm = new Set<string>();
  for (const [rows, dir] of [[inTermRows, "inbound"] as const, [outTermRows, "outbound"] as const]) {
    for (const row of rows) {
      if (seenTerm.has(row.task_id) || !canCallerSeeRow(row, dir, policy, ownedParents)) continue;
      const sortMs = parseDbTimestampMs(row.completed_at ?? row.created_at);
      if (!Number.isFinite(sortMs) || sortMs < sinceMs) continue;
      seenTerm.add(row.task_id);
      termPool.push({ row, dir, sortMs });
    }
  }
  termPool.sort((a, b) => b.sortMs - a.sortMs || a.row.task_id.localeCompare(b.row.task_id));
  const recentTerm = termPool.slice(0, MAX_TERMINAL_ITEMS);

  const payload = {
    ok: true,
    node_id: node.node_id,
    node_alias: nodeAlias,
    server_time: new Date(nowMs).toISOString(),
    summary: {
      active_count: inboundWorking.length + inboundQueued.length,
      working_count: inboundWorking.length,
      queued_count: inboundQueued.length,
      outbound_active_count: outboundActive.length,
      recent_done_count: recentTerm.length,
    },
    items: [
      ...inboundWorking.map((r) => projectRow(r, "inbound", node.node_id, nodeAlias, networkId, null)),
      ...inboundQueued.map((r) => projectRow(r, "inbound", node.node_id, nodeAlias, networkId, physicalQueuePos.get(r.task_id) ?? null)),
      ...outboundActive.map((r) => projectRow(r, "outbound", node.node_id, nodeAlias, networkId, null)),
      ...recentTerm.map((t) => projectRow(t.row, t.dir, node.node_id, nodeAlias, networkId, null)),
    ],
  };
  while (payload.items.length > 0 && Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_RESPONSE_BYTES) payload.items.pop();
  return Response.json(payload);
}
