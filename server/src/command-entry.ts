// #6919 (parent #6893) — Unified human command entry (`POST /api/command`)
// and zero-node-upgrade `get_inbox` delivery projection for `command_mode=orchestrate_v1`.
import { canMessageAgent, isAgentRestricted } from "./agent-access.js";
import { resolveNetworkCommander } from "./command-config.js";
import { commandConfirmations, detectHighRiskCommand, hashCommandText, type CommandConfirmationStore } from "./command-safety.js";
import { db } from "./db.js";
import { sessionTaskOnDispatch } from "./session-task-on-dispatch.js";
import { TASK_CONTENT_MAX, sessionTaskPreview } from "./shared/task-content-limit.js";
import { stampTaskAuthOrigin } from "./task-auth-origin.js";
import { clientRequestIdFromMeta, idempotentTaskId, idempotentTaskMatches, type StoredIdempotentTask } from "./task-idempotency.js";

export const COMMAND_ORCHESTRATE_HEADER = "[总控调度上下文]";
export const COMMAND_ORCHESTRATE_END = "[/总控调度上下文]";
export const COMMAND_ORCHESTRATE_BLOCK =
  `${COMMAND_ORCHESTRATE_HEADER}\n` +
  `本任务来自人类极简总控入口（command_mode=orchestrate_v1），请按总控协调模式执行：\n` +
  `1. 评估意图并按需通过 send_task(parent_task_id=<当前task_id>) 拆派给同网有权限且在线的协作节点；并行写文件时声明 meta.write_scopes 防撞。\n` +
  `2. 涉及发包、切生产、删节点/全量升级、删库/强推 main、外部付费或密钥变更等高危动作时，未经人类显式确认不得直接执行。\n` +
  `3. 汇总子任务结果后向发起人返回一条简洁清晰的闭环回执。\n` +
  `${COMMAND_ORCHESTRATE_END}`;
const COMMAND_ORCHESTRATE_PREFIX = `${COMMAND_ORCHESTRATE_BLOCK}\n\n`;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SOURCE_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const DEFAULT_TTL_SECONDS = 3600;

export const COMMAND_ENTRY_SQL = {
  selectNetwork: "SELECT 1 AS ok FROM networks WHERE network_id = ?1 LIMIT 1",
  selectIdempotentTask:
    "SELECT task_id, from_name, to_node_id, to_name, priority, content, network_id, meta_json, status FROM tasks WHERE task_id = ?1",
  selectNodeOwner: "SELECT owner_user_id FROM nodes WHERE node_id = ?1",
  insertInbox: `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, from_session, requires_response, network_id, meta_json, front_rank)
    VALUES (?1, ?1, ?2, ?3, 'task', 'high', ?4, ?5, 'reply', ?6, ?7, NULL)`,
  insertTask: `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, requires_response, created_at, delivered_at, expires_at, network_id, parent_task_id, meta_json)
    VALUES (?1, NULL, ?2, ?3, ?4, 'high', 'delivered', ?5, 'reply', datetime('now'), datetime('now'), datetime('now', '+3600 seconds'), ?6, NULL, ?7)`,
  touchSession: `UPDATE sessions SET task = ${sessionTaskOnDispatch("?1")}, updated_at = datetime('now') WHERE alias = ?2 AND network_id = ?3`,
} as const;

export function isAuthenticatedOrchestrateMeta(meta: unknown): boolean {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const r = meta as Record<string, unknown>;
  return r.auth_origin === "user" && r.command_mode === "orchestrate_v1";
}

export function formatCommandOrchestrateInboxContent(content: string, meta: unknown): string {
  if (!isAuthenticatedOrchestrateMeta(meta) || content.startsWith(COMMAND_ORCHESTRATE_PREFIX)) return content;
  return `${COMMAND_ORCHESTRATE_PREFIX}${content}`;
}

export function stripCommandOrchestrateProtocol(text: string): string {
  return text.startsWith(COMMAND_ORCHESTRATE_PREFIX) ? text.slice(COMMAND_ORCHESTRATE_PREFIX.length) : text;
}

function cleanOptionalId(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= 200 && !CONTROL_CHAR_RE.test(trimmed) ? trimmed : null;
}

export function parseCommandEntryBody(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false as const, error: "invalid_input" };
  const obj = raw as Record<string, unknown>;
  const networkId = typeof obj.network_id === "string" ? obj.network_id.trim() : "";
  if (!networkId || networkId.length > 200 || CONTROL_CHAR_RE.test(networkId)) return { ok: false as const, error: "network_id_required" };
  const text = typeof obj.text === "string" ? obj.text.trim() : "";
  if (!text || text.length > TASK_CONTENT_MAX) return { ok: false as const, error: "invalid_text" };
  const clientRequestId = clientRequestIdFromMeta({ client_request_id: obj.client_request_id });
  if (!clientRequestId) return { ok: false as const, error: "invalid_client_request_id" };
  let scope: { team_id?: string; project_id?: string } | undefined;
  if (obj.scope !== undefined && obj.scope !== null) {
    if (typeof obj.scope !== "object" || Array.isArray(obj.scope)) return { ok: false as const, error: "invalid_scope" };
    const s = obj.scope as Record<string, unknown>;
    const teamId = cleanOptionalId(s.team_id);
    const projectId = cleanOptionalId(s.project_id);
    if (teamId === null || projectId === null) return { ok: false as const, error: "invalid_scope" };
    if (teamId || projectId) scope = { ...(teamId ? { team_id: teamId } : {}), ...(projectId ? { project_id: projectId } : {}) };
  }
  const confirmToken = cleanOptionalId(obj.confirm_token);
  if (confirmToken === null) return { ok: false as const, error: "invalid_confirm_token" };
  const source = obj.source === undefined || obj.source === null || obj.source === ""
    ? "command-entry"
    : typeof obj.source === "string" && SOURCE_RE.test(obj.source.trim()) ? obj.source.trim() : "";
  if (!source) return { ok: false as const, error: "invalid_source" };
  return { ok: true as const, data: { networkId, text, clientRequestId, scope, confirmToken, source } };
}

export interface CommandEntryContext {
  rawBody: unknown;
  rawToken: string;
  restAuth: { userId: string; username: string; tokenId: string | null; networkId?: string | null; isNodeChild?: boolean } | null;
  isAdmin: boolean;
  isHumanToken: boolean;
  callerNetworkRole: (networkId: string) => string | null;
  canWriteAsHuman: (networkId: string) => boolean;
  resolveTarget: (alias: string, networkId: string) => {
    canonicalAlias: string; renamed: boolean;
    target: { state: "not_found" | "offline" | "online"; alias: string; message?: string; session?: { status?: string | null; node_id?: string | null } };
  };
  checkInboxDenied: (networkId: string, ref: { alias: string; nodeId: string | null }) => unknown | null;
  checkNodeGuards: (alias: string, networkId: string) => unknown | null;
  getQueueInfo: (alias: string, networkId: string, status: string | null | undefined, ttlSeconds: number) => object | null | undefined;
  checkDedup: (from: string, to: string, text: string, scope: { requestId: string; networkId: string }) => { duplicate: boolean; payload?: unknown };
  recordDedup: (from: string, to: string, text: string, scope: { requestId: string; networkId: string }) => void;
  onDispatched: (evt: { taskId: string; networkId: string; from: string; toAlias: string; online: boolean; renamedFrom?: string }) => void;
  confirmStore?: CommandConfirmationStore;
  now?: number;
}

export function handleCommandEntry(ctx: CommandEntryContext): { status: number; body: Record<string, unknown> } {
  if (!ctx.restAuth) return { status: 401, body: { ok: false, error: "auth_required" } };
  const humanUtok = Boolean(
    ctx.rawToken.startsWith("utok_") && ctx.restAuth.userId && ctx.restAuth.tokenId && !ctx.restAuth.networkId && !ctx.restAuth.isNodeChild && ctx.isHumanToken,
  );
  if (!humanUtok || !ctx.restAuth.tokenId) return { status: 403, body: { ok: false, error: "user_token_required" } };

  const parsed = parseCommandEntryBody(ctx.rawBody);
  if (!parsed.ok) return { status: 400, body: { ok: false, error: parsed.error } };
  const { networkId, text, clientRequestId, scope, confirmToken, source } = parsed.data;

  if (!ctx.isAdmin && !ctx.callerNetworkRole(networkId)) return { status: 403, body: { ok: false, error: "access_denied" } };
  if (!db.get(COMMAND_ENTRY_SQL.selectNetwork, networkId)) return { status: 404, body: { ok: false, error: "network_not_found" } };
  if (!ctx.canWriteAsHuman(networkId)) return { status: 403, body: { ok: false, error: "permission_denied" } };

  const restricted = !ctx.isAdmin && isAgentRestricted(ctx.restAuth.userId, networkId);
  const commander = resolveNetworkCommander(networkId, {
    teamId: scope?.team_id ?? null,
    canUseNode: restricted ? (ref) => canMessageAgent(ctx.restAuth!.userId, networkId, ref) : undefined,
  });
  if (!commander.ok) return { status: commander.status, body: { ok: false, error: commander.error } };

  const { canonicalAlias: targetAlias, renamed, target } = ctx.resolveTarget(commander.alias, networkId);
  if (target.state === "not_found") return { status: 404, body: { ok: false, error: "alias_not_found", alias: targetAlias } };
  const targetNodeId = target.session?.node_id ?? commander.node_id;
  const inboxRefused = ctx.checkInboxDenied(networkId, { alias: targetAlias, nodeId: targetNodeId });
  if (inboxRefused) return { status: 403, body: inboxRefused as Record<string, unknown> };

  const fromSession = ctx.restAuth.username;
  const ownerRow = db.get<{ owner_user_id: string | null }>(COMMAND_ENTRY_SQL.selectNodeOwner, targetNodeId);
  const senderIsNodeOwner = Boolean(ownerRow?.owner_user_id && ownerRow.owner_user_id === ctx.restAuth.userId);
  const risk = detectHighRiskCommand(text);
  const stamped = stampTaskAuthOrigin(
    { source, client_request_id: clientRequestId, ...(scope ? { command_scope: scope } : {}) },
    "user",
    { senderIsNodeOwner },
  ) as Record<string, unknown>;
  const metaJson = JSON.stringify({ ...stamped, command_mode: "orchestrate_v1", ...(risk.high_risk ? { high_risk_confirmed: true } : {}) });

  const taskId = idempotentTaskId(networkId, fromSession, clientRequestId);
  const commanderSummary = { node_id: commander.node_id, alias: targetAlias, display_name: commander.display_name, source: commander.source };
  const existing = db.get<StoredIdempotentTask & { to_node_id: string | null }>(COMMAND_ENTRY_SQL.selectIdempotentTask, taskId);
  if (existing) {
    if (!idempotentTaskMatches(existing, { fromName: fromSession, toName: targetAlias, priority: "high", content: text, networkId, metaJson })) {
      return { status: 409, body: { ok: false, error: "idempotency_conflict", message: "client_request_id was already used with a different task payload" } };
    }
    return {
      status: 200,
      body: {
        ok: true, task_id: existing.task_id, message_id: existing.task_id, task_status: existing.status,
        idempotent_replay: true, command_mode: "orchestrate_v1", commander: commanderSummary,
        actual_to: { alias: existing.to_name, to_node_id: existing.to_node_id ?? null, network_id: existing.network_id ?? null },
      },
    };
  }

  if (risk.high_risk) {
    const store = ctx.confirmStore ?? commandConfirmations;
    const now = ctx.now ?? Date.now();
    const binding = { userId: ctx.restAuth.userId, tokenId: ctx.restAuth.tokenId, networkId, commanderNodeId: commander.node_id, textSha256: hashCommandText(text) };
    const verified = confirmToken ? store.consume(confirmToken, binding, now) : null;
    if (!verified?.ok) {
      const issued = store.issue(binding, now);
      return {
        status: 428,
        body: {
          ok: false, error: "confirmation_required", ...(verified ? { reason: verified.reason } : {}),
          message: "High-risk command requires explicit human confirmation",
          risk_reasons: risk.reasons, ...issued, commander: commanderSummary,
        },
      };
    }
  }

  const dedupScope = { requestId: clientRequestId, networkId };
  const dedup = ctx.checkDedup(fromSession, targetAlias, text, dedupScope);
  if (dedup.duplicate) return { status: 429, body: (dedup.payload ?? { ok: false, error: "duplicate_send" }) as Record<string, unknown> };
  const guardErr = ctx.checkNodeGuards(targetAlias, networkId);
  if (guardErr) return { status: 409, body: guardErr as Record<string, unknown> };

  const queueInfo = ctx.getQueueInfo(targetAlias, networkId, target.session?.status, DEFAULT_TTL_SECONDS);
  db.transaction(() => {
    db.run(COMMAND_ENTRY_SQL.insertInbox, [taskId, targetAlias, targetNodeId, text, fromSession, networkId, metaJson]);
    db.run(COMMAND_ENTRY_SQL.insertTask, [taskId, fromSession, targetNodeId, targetAlias, text, networkId, metaJson]);
    db.run(COMMAND_ENTRY_SQL.touchSession, [sessionTaskPreview(text), targetAlias, networkId]);
  });

  ctx.onDispatched({ taskId, networkId, from: fromSession, toAlias: targetAlias, online: target.state === "online", ...(renamed ? { renamedFrom: commander.alias } : {}) });
  ctx.recordDedup(fromSession, targetAlias, text, dedupScope);
  const actualTo = { alias: targetAlias, to_node_id: targetNodeId, network_id: networkId };
  return target.state === "offline"
    ? { status: 202, body: { ok: false, error: "alias_offline", message: target.message, alias: targetAlias, queued: true, task_id: taskId, message_id: taskId, session_status: target.session?.status ?? "offline", command_mode: "orchestrate_v1", commander: commanderSummary, actual_to: actualTo, ...(queueInfo ?? {}) } }
    : { status: 200, body: { ok: true, task_id: taskId, message_id: taskId, command_mode: "orchestrate_v1", commander: commanderSummary, actual_to: actualTo, ...(queueInfo ?? {}) } };
}
