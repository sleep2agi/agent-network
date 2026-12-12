// #6130 (PR 1, Hub) — Ultra-lightweight read-only "Needs You" global attention inbox (`GET /api/needs-you`).
//
// Aggregates 4 real human-intervention queues with zero DB migrations, zero MCP tools/list impact,
// strict human-token-only + multi-tenant + #5867 owner/admin + #3665 department isolation,
// deterministic ETag 304 compatibility, and pure SQL-92 (SQLite + PostgreSQL):
//   1. replies:      unread `user_inbox` rows addressed to the calling user.
//   2. alerts:       visible non-deleted nodes needing intervention (`status IN ('error','blocked')`,
//                    `agy_login_state='needs_login'`, or owner/admin-only `missing_secret_keys`).
//   3. approvals:    pending SkillHub skills (`skillhub_skills.status='pending'`, owner/admin only).
//   4. failed_tasks: caller-sent tasks (`from_node_id IS NULL`) failed/expired within the last 24h.

import { sanitizeCodexLoginState } from "./codex-login.js";
import type { DbAdapter } from "./db-adapter.js";
import { parseHubTimestamp } from "./hub-timestamp.js";
import {
  addAgentNetworkScope,
  addAgentTimelineScope,
  addHumanNetworkScope,
  type RestNetworkScope,
} from "./network-scope.js";
import { redactTokens } from "./redact-tokens.js";
import { canUserManageNode, userManageScope, type ManageScope } from "./user-grants.js";

export const NEEDS_YOU_DEFAULT_LIMIT = 30;
export const NEEDS_YOU_MIN_LIMIT = 1;
export const NEEDS_YOU_MAX_LIMIT = 50;
export const NEEDS_YOU_PREVIEW_MAX_CHARS = 90;
export const NEEDS_YOU_FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;

export type NeedsYouKind = "reply" | "alert" | "approval" | "failed_task";

export type NeedsYouActionTarget =
  | { kind: "chat"; alias: string; node_id: string | null; message_id?: string; task_id?: string }
  | { kind: "human_dm"; username: string; message_id: string }
  | { kind: "node"; alias: string; node_id: string | null; reason: "status" | "agy_login" | "codex_login" | "missing_secrets" }
  | { kind: "skill_review"; skill_id: string; slug: string; version: string };

export interface NeedsYouItem {
  kind: NeedsYouKind;
  id: string;
  title: string;
  preview: string;
  alias: string | null;
  node_id: string | null;
  action_target: NeedsYouActionTarget;
  at: string;
}

export interface NeedsYouCounts {
  replies: number;
  alerts: number;
  approvals: number;
  failed_tasks: number;
}

export interface NeedsYouPayload {
  ok: true;
  total: number;
  counts: NeedsYouCounts;
  items: NeedsYouItem[];
}

export interface NeedsYouQueryParams {
  limit: number;
}

export interface NeedsYouCaller {
  userId: string;
  username: string;
  isAdmin: boolean;
  networkRole: (networkId: string) => string | null;
}

interface RawUserInboxRow {
  message_id: string;
  network_id: string;
  from_session: string | null;
  kind: string | null;
  title: string | null;
  content: string | null;
  meta_json: string | null;
  created_at: string;
}

interface RawNodeAlertRow {
  node_id: string;
  alias: string | null;
  network_id: string | null;
  department_id: string | null;
  lifecycle_state: string | null;
  created_by_grant_by: string | null;
  config_snapshot: string | null;
  created_at: string;
  updated_at: string;
}

interface RawSessionAlertRow {
  alias: string | null;
  node_id: string | null;
  network_id: string;
  status: string | null;
  task: string | null;
  updated_at: string;
  last_seen_at: string | null;
}

interface RawPendingSkillRow {
  skill_id: string;
  network_id: string;
  slug: string;
  name: string;
  description: string | null;
  version: string;
  source_alias: string | null;
  created_at: string;
  updated_at: string | null;
}

interface RawFailedTaskRow {
  task_id: string;
  to_name: string;
  to_node_id: string | null;
  status: string;
  content: string | null;
  result: string | null;
  created_at: string;
  last_activity_at: string | null;
  completed_at: string | null;
}

const ASCII_CTRL_RE = /[\u0000-\u001f\u007f]+/g;
const BEARER_SECRET_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi;
const ENV_KEY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Format UTC epoch ms into Hub's canonical TEXT timestamp (`YYYY-MM-DD HH:MM:SS`). */
export function formatNeedsYouUtcTimestamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** Parse and clamp `GET /api/needs-you` query parameters (`limit` 1..50, default 30). */
export function parseNeedsYouQuery(searchParams: URLSearchParams): NeedsYouQueryParams {
  const rawLimit = searchParams.get("limit");
  let limit = NEEDS_YOU_DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit.trim() !== "") {
    const n = Number(rawLimit);
    if (Number.isFinite(n)) {
      limit = Math.min(NEEDS_YOU_MAX_LIMIT, Math.max(NEEDS_YOU_MIN_LIMIT, Math.floor(n)));
    }
  }
  return { limit };
}

/** Redact tokens/secrets, flatten whitespace/control chars to one line, and cap to <= 90 Unicode chars. */
export function summarizeNeedsYouText(raw: unknown, maxChars = NEEDS_YOU_PREVIEW_MAX_CHARS): string {
  if (typeof raw !== "string" || !raw) return "";
  const scrubbed = redactTokens(raw)
    .replace(BEARER_SECRET_RE, (_m, prefix: string) => `${prefix}***redacted***`)
    .replace(/[\r\n\t]+/g, " ")
    .replace(ASCII_CTRL_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!scrubbed) return "";
  const chars = Array.from(scrubbed);
  if (chars.length <= maxChars) return scrubbed;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function parseSnapshot(raw: string | null): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractNodeIdFromMeta(metaJson: string | null): string | null {
  const parsed = parseSnapshot(metaJson);
  if (!parsed) return null;
  const candidate = parsed.from_node_id ?? parsed.node_id;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

function extractMissingSecretKeys(snapshot: Record<string, unknown> | null): string[] {
  const raw = snapshot?.missing_secret_keys;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((k: unknown): k is string => typeof k === "string" && ENV_KEY_NAME_RE.test(k))
    .slice(0, 64);
}

function latestTimestamp(candidates: Array<string | null | undefined>, fallback: string): string {
  let bestTs = fallback;
  let bestMs = parseHubTimestamp(fallback) ?? -Infinity;
  for (const c of candidates) {
    if (typeof c !== "string" || !c) continue;
    const ms = parseHubTimestamp(c);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      bestTs = c;
    }
  }
  return bestTs;
}

/** Query and aggregate the lightweight `GET /api/needs-you` payload (SQLite & PG compatible). */
export function queryNeedsYou(
  database: DbAdapter,
  restScope: RestNetworkScope,
  caller: NeedsYouCaller,
  params: NeedsYouQueryParams,
  nowMs = Date.now(),
): NeedsYouPayload {
  const roleCache = new Map<string, string | null>();
  const scopeCache = new Map<string, ManageScope>();

  const roleFor = (networkId: string | null | undefined): string | null => {
    if (!networkId) return null;
    if (!roleCache.has(networkId)) roleCache.set(networkId, caller.networkRole(networkId));
    return roleCache.get(networkId) ?? null;
  };

  // #5867 & SkillHub rule: missing_secret_keys and pending skill reviews are strictly owner/admin-only.
  const isNetworkReviewer = (networkId: string | null | undefined): boolean => {
    if (!networkId) return false;
    if (caller.isAdmin) return true;
    const role = roleFor(networkId);
    return role === "owner" || role === "admin";
  };

  // #3665 parity with /api/nodes: department-scoped managers/admins only see nodes in their managed departments.
  const canSeeNodeByDept = (
    networkId: string | null | undefined,
    departmentId: string | null | undefined,
    createdByGrantBy: string | null | undefined,
  ): boolean => {
    if (!networkId || caller.isAdmin) return true;
    const role = roleFor(networkId);
    if (role === "owner") return true;
    if (!scopeCache.has(networkId)) scopeCache.set(networkId, userManageScope(networkId, caller.userId));
    const manageScope = scopeCache.get(networkId)!;
    if (manageScope.kind === "global" || manageScope.deptIds.size === 0) return true;
    return canUserManageNode(manageScope, departmentId ?? null)
      || (!!createdByGrantBy && createdByGrantBy === caller.userId);
  };

  // ── 1. Visible nodes & sessions → alerts (also builds net+alias → node_id lookup) ──
  const nodeParams: unknown[] = [];
  let nodeSql = `SELECT node_id, alias, network_id, department_id, lifecycle_state,
      created_by_grant_by, config_snapshot, created_at, updated_at
    FROM nodes WHERE 1=1`;
  nodeSql = addAgentNetworkScope(nodeSql, nodeParams, restScope, { alias: "alias", nodeId: "node_id" });
  nodeSql += " ORDER BY updated_at DESC, node_id ASC";
  const allScopedNodes = database.all<RawNodeAlertRow>(nodeSql, ...nodeParams);

  const sessParams: unknown[] = [];
  let sessSql = `SELECT alias, node_id, network_id, status, task, updated_at, last_seen_at
    FROM sessions WHERE 1=1`;
  sessSql = addAgentNetworkScope(sessSql, sessParams, restScope, { alias: "alias", nodeId: "node_id" });
  sessSql += " ORDER BY updated_at DESC";
  const visibleSessions = database.all<RawSessionAlertRow>(sessSql, ...sessParams);

  const sessionByNodeId = new Map<string, RawSessionAlertRow>();
  const sessionByNetAlias = new Map<string, RawSessionAlertRow>();
  for (const s of visibleSessions) {
    if (s.node_id && !sessionByNodeId.has(s.node_id)) sessionByNodeId.set(s.node_id, s);
    if (s.alias) {
      const k = `${s.network_id}\0${s.alias}`;
      if (!sessionByNetAlias.has(k)) sessionByNetAlias.set(k, s);
    }
  }

  const nodeIdByNetAlias = new Map<string, string>();
  const seenNodeIds = new Set<string>();
  const seenSessionKeys = new Set<string>();
  const alertItems: NeedsYouItem[] = [];

  for (const node of allScopedNodes) {
    const netId = node.network_id ?? "";
    const alias = (node.alias || node.node_id).trim();
    // Claim node_id & (network_id, alias) up front so deleted or dept-filtered nodes never leak through standalone session fallback.
    seenNodeIds.add(node.node_id);
    if (node.alias) seenSessionKeys.add(`${netId}\0${node.alias}`);
    if (node.lifecycle_state === "deleted") continue;
    if (!canSeeNodeByDept(node.network_id, node.department_id, node.created_by_grant_by)) continue;

    if (node.alias) nodeIdByNetAlias.set(`${netId}\0${node.alias}`, node.node_id);

    const sess = sessionByNodeId.get(node.node_id) ?? (node.alias ? sessionByNetAlias.get(`${netId}\0${node.alias}`) : undefined);
    if (sess?.alias) seenSessionKeys.add(`${sess.network_id}\0${sess.alias}`);

    const statusBad = sess?.status === "error" || sess?.status === "blocked" ? sess.status : null;
    const snap = parseSnapshot(node.config_snapshot);
    const agyNeedsLogin = snap?.agy_login_state === "needs_login";
    const codexState = sanitizeCodexLoginState(snap?.codex_login_state);
    const codexNeedsLogin = codexState === "expired" || codexState === "needs_login";
    const missingKeys = isNetworkReviewer(node.network_id) ? extractMissingSecretKeys(snap) : [];
    if (!statusBad && !agyNeedsLogin && !codexNeedsLogin && missingKeys.length === 0) continue;

    const reasons: string[] = [];
    if (agyNeedsLogin) reasons.push("Antigravity 登录失效，需重新登录");
    if (codexNeedsLogin) {
      reasons.push(codexState === "expired" ? "Codex 登录已过期，需重新登录" : "Codex 未登录，需完成登录");
    }
    if (missingKeys.length > 0) reasons.push(`缺少密钥: ${missingKeys.join(", ")}`);
    if (statusBad) {
      const taskHint = summarizeNeedsYouText(sess?.task, 50);
      reasons.push(taskHint ? `节点状态 ${statusBad}: ${taskHint}` : `节点状态 ${statusBad}`);
    }

    const primaryReason: "status" | "agy_login" | "codex_login" | "missing_secrets" = agyNeedsLogin
      ? "agy_login"
      : codexNeedsLogin
        ? "codex_login"
        : missingKeys.length > 0
          ? "missing_secrets"
          : "status";
    const title = primaryReason === "agy_login"
      ? `${alias} 需要重新登录 Antigravity`
      : primaryReason === "codex_login"
        ? (codexState === "expired" ? `${alias} Codex 登录已过期` : `${alias} 需要登录 Codex`)
        : primaryReason === "missing_secrets"
          ? `${alias} 缺少必要密钥`
          : statusBad === "blocked"
            ? `${alias} 已阻塞，等待介入`
            : `${alias} 状态异常`;
    const at = latestTimestamp([sess?.updated_at, node.updated_at, node.created_at], node.updated_at || node.created_at);

    alertItems.push({
      kind: "alert",
      id: `alert:${node.node_id}`,
      title: summarizeNeedsYouText(title),
      preview: summarizeNeedsYouText(reasons.join("；")),
      alias,
      node_id: node.node_id,
      action_target: { kind: "node", alias, node_id: node.node_id, reason: primaryReason },
      at,
    });
  }

  // Standalone sessions (no `nodes` row) that are in `error` or `blocked`.
  for (const sess of visibleSessions) {
    if (!sess.alias || (sess.status !== "error" && sess.status !== "blocked")) continue;
    if (sess.node_id && seenNodeIds.has(sess.node_id)) continue;
    const k = `${sess.network_id}\0${sess.alias}`;
    if (seenSessionKeys.has(k)) continue;
    if (!canSeeNodeByDept(sess.network_id, null, null)) continue;
    seenSessionKeys.add(k);
    const taskHint = summarizeNeedsYouText(sess.task, 60);
    alertItems.push({
      kind: "alert",
      id: `alert:${sess.node_id || `${sess.network_id}:${sess.alias}`}`,
      title: summarizeNeedsYouText(sess.status === "blocked" ? `${sess.alias} 已阻塞，等待介入` : `${sess.alias} 状态异常`),
      preview: summarizeNeedsYouText(taskHint ? `节点状态 ${sess.status}: ${taskHint}` : `节点状态 ${sess.status}`),
      alias: sess.alias,
      node_id: sess.node_id ?? null,
      action_target: { kind: "node", alias: sess.alias, node_id: sess.node_id ?? null, reason: "status" },
      at: sess.updated_at,
    });
  }

  // ── 2. Replies (unread `user_inbox` rows for this caller) ──
  const replyCountParams: unknown[] = [caller.userId];
  let replyCountSql = "SELECT COUNT(*) AS cnt FROM user_inbox WHERE user_id = ?1 AND acked = 0";
  replyCountSql = addHumanNetworkScope(replyCountSql, replyCountParams, restScope);
  const repliesCount = Number(database.get<{ cnt: number | string }>(replyCountSql, ...replyCountParams)?.cnt ?? 0);

  const replyItems: NeedsYouItem[] = [];
  if (repliesCount > 0) {
    const replyParams: unknown[] = [caller.userId];
    let replySql = `SELECT message_id, network_id, from_session, kind, title, content, meta_json, created_at
      FROM user_inbox WHERE user_id = ?1 AND acked = 0`;
    replySql = addHumanNetworkScope(replySql, replyParams, restScope);
    replySql += ` ORDER BY created_at DESC, message_id DESC LIMIT ?${replyParams.length + 1}`;
    replyParams.push(params.limit);
    for (const row of database.all<RawUserInboxRow>(replySql, ...replyParams)) {
      const fromAlias = typeof row.from_session === "string" && row.from_session.trim() ? row.from_session.trim() : null;
      const isHumanDm = row.kind === "human_dm";
      const nodeId = isHumanDm
        ? null
        : (extractNodeIdFromMeta(row.meta_json) ?? (fromAlias ? (nodeIdByNetAlias.get(`${row.network_id}\0${fromAlias}`) ?? null) : null));
      const actionTarget: NeedsYouActionTarget = isHumanDm
        ? { kind: "human_dm", username: fromAlias ?? "", message_id: row.message_id }
        : { kind: "chat", alias: fromAlias ?? "hub", node_id: nodeId, message_id: row.message_id };
      replyItems.push({
        kind: "reply",
        id: String(row.message_id),
        title: summarizeNeedsYouText(row.title || fromAlias || "新消息"),
        preview: summarizeNeedsYouText(row.content),
        alias: fromAlias,
        node_id: nodeId,
        action_target: actionTarget,
        at: String(row.created_at),
      });
    }
  }

  // ── 3. Approvals (pending SkillHub skills; owner/admin networks ONLY) ──
  let approvalsCount = 0;
  const approvalItems: NeedsYouItem[] = [];
  const approvalScope: RestNetworkScope | null = (() => {
    if (caller.isAdmin) return restScope;
    const candidates = restScope.networkId ? [restScope.networkId] : (restScope.networkIds ?? []);
    const reviewerNets = candidates.filter((netId) => isNetworkReviewer(netId));
    if (reviewerNets.length === 0) return null;
    return reviewerNets.length === 1
      ? { networkId: reviewerNets[0]!, networkIds: null }
      : { networkId: null, networkIds: reviewerNets };
  })();

  if (approvalScope) {
    const appCountParams: unknown[] = [];
    let appCountSql = "SELECT COUNT(*) AS cnt FROM skillhub_skills WHERE status = 'pending'";
    appCountSql = addHumanNetworkScope(appCountSql, appCountParams, approvalScope);
    approvalsCount = Number(database.get<{ cnt: number | string }>(appCountSql, ...appCountParams)?.cnt ?? 0);

    if (approvalsCount > 0) {
      const appParams: unknown[] = [];
      let appSql = `SELECT skill_id, network_id, slug, name, description, version, source_alias, created_at, updated_at
        FROM skillhub_skills WHERE status = 'pending'`;
      appSql = addHumanNetworkScope(appSql, appParams, approvalScope);
      appSql += ` ORDER BY COALESCE(updated_at, created_at) DESC, skill_id DESC LIMIT ?${appParams.length + 1}`;
      appParams.push(params.limit);
      for (const row of database.all<RawPendingSkillRow>(appSql, ...appParams)) {
        const alias = typeof row.source_alias === "string" && row.source_alias.trim() ? row.source_alias.trim() : null;
        const nodeId = alias ? (nodeIdByNetAlias.get(`${row.network_id}\0${alias}`) ?? null) : null;
        approvalItems.push({
          kind: "approval",
          id: String(row.skill_id),
          title: summarizeNeedsYouText(`待审核技能：${row.name || row.slug}`),
          preview: summarizeNeedsYouText(row.description || `${row.slug}@${row.version}`),
          alias,
          node_id: nodeId,
          action_target: { kind: "skill_review", skill_id: String(row.skill_id), slug: String(row.slug), version: String(row.version) },
          at: String(row.updated_at || row.created_at),
        });
      }
    }
  }

  // ── 4. Failed / expired tasks sent by this user within the last 24h ──
  let failedTasksCount = 0;
  const failedItems: NeedsYouItem[] = [];
  if (caller.username.trim()) {
    const cutoffSecMs = Math.floor((nowMs - NEEDS_YOU_FAILED_WINDOW_MS) / 1000) * 1000;
    const cutoffStr = formatNeedsYouUtcTimestamp(cutoffSecMs);

    const buildFailedWhere = (bind: unknown[]): string => {
      bind.push(caller.username);
      let sql = " FROM tasks WHERE from_name = ?1 AND from_node_id IS NULL AND status IN ('failed', 'expired')";
      sql = addAgentTimelineScope(sql, bind, restScope, {
        from: "from_name",
        to: "to_name",
        fromNodeId: "from_node_id",
        toNodeId: "to_node_id",
      });
      const cIdx = bind.length + 1;
      bind.push(cutoffStr);
      sql += ` AND (created_at >= ?${cIdx} OR (completed_at IS NOT NULL AND completed_at >= ?${cIdx}))`;
      return sql;
    };

    const failCountParams: unknown[] = [];
    const failCountSql = `SELECT COUNT(*) AS cnt${buildFailedWhere(failCountParams)}`;
    failedTasksCount = Number(database.get<{ cnt: number | string }>(failCountSql, ...failCountParams)?.cnt ?? 0);

    if (failedTasksCount > 0) {
      const failParams: unknown[] = [];
      let failSql = `SELECT task_id, to_name, to_node_id, status, content, result, created_at, last_activity_at, completed_at${buildFailedWhere(failParams)}`;
      failSql += ` ORDER BY COALESCE(completed_at, last_activity_at, created_at) DESC, task_id DESC LIMIT ?${failParams.length + 1}`;
      failParams.push(params.limit);
      for (const row of database.all<RawFailedTaskRow>(failSql, ...failParams)) {
        const at = latestTimestamp([row.completed_at, row.last_activity_at, row.created_at], row.created_at);
        const toNodeId = typeof row.to_node_id === "string" && row.to_node_id ? row.to_node_id : null;
        failedItems.push({
          kind: "failed_task",
          id: String(row.task_id),
          title: summarizeNeedsYouText(`${row.to_name} 任务${row.status === "expired" ? "已超时" : "执行失败"}`),
          preview: summarizeNeedsYouText(row.result || row.content),
          alias: String(row.to_name),
          node_id: toNodeId,
          action_target: { kind: "chat", alias: String(row.to_name), node_id: toNodeId, task_id: String(row.task_id) },
          at,
        });
      }
    }
  }

  // ── 5. Merge, sort newest-first (deterministic tie-break for ETag 304), cap to limit ──
  const merged = [...replyItems, ...alertItems, ...approvalItems, ...failedItems]
    .map((item) => ({ item, ms: parseHubTimestamp(item.at) ?? -Infinity }))
    .sort((a, b) => {
      if (a.ms !== b.ms) return b.ms - a.ms;
      if (a.item.at !== b.item.at) return a.item.at < b.item.at ? 1 : -1;
      if (a.item.kind !== b.item.kind) return a.item.kind < b.item.kind ? -1 : 1;
      return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
    })
    .slice(0, params.limit)
    .map((entry) => entry.item);

  const counts: NeedsYouCounts = {
    replies: repliesCount,
    alerts: alertItems.length,
    approvals: approvalsCount,
    failed_tasks: failedTasksCount,
  };

  return {
    ok: true,
    total: counts.replies + counts.alerts + counts.approvals + counts.failed_tasks,
    counts,
    items: merged,
  };
}
