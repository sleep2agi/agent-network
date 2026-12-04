// RFC-041 第一阶段(board #487):节点(Agent)自己的权限 —— 先记录、后执行。
//
// 节点的权限 = 主人的权限 ∩ 节点的模式(nodes.permission_mode:normal 正常 / readonly 只读 / restricted 受限)。
//
//   • 模式是主人主动设的,**设了就立刻生效**(不看开关):只读的节点写什么都拒(mode_readonly);
//     受限的节点只碰派给它的任务、派活只给主人授权的 Agent(mode_restricted_not_assigned / agent_not_granted_to_owner)。
//   • 正常模式下的收紧(超出主人可见范围 beyond_owner_visibility、主人没被授权的 Agent agent_not_granted_to_owner、
//     只有人能做的事 human_only)由 Hub 开关 COMMHUB_NODE_PERMISSIONS 决定:
//       log(默认)—— 照常放行,只把「本来会被拒」按 (节点, 路由, 原因, 小时) 合并记进 node_permission_log;
//       enforce   —— 记录并拒绝(REST 403 / MCP 错误 node_permission_denied + reason + hint);
//       off       —— 不判也不记(显式模式仍然生效)。
//
// 判定的入口:REST(requirements.ts、/api/task、/api/broadcast、/api/nodes/:id 写)、MCP(tools.ts 按工具名包一层)、
// SSE(/events/:session、/events/network/:id)。只对节点令牌(ntok_)生效;用户令牌一条不变。
// 只增不改:nodes 多一列 permission_mode(默认 normal),新表 node_permission_log。回滚到上一版安全:旧代码不读它们。

import { db } from "./db.js";
import { canMessageAgent, type AgentRef } from "./agent-access.js";
import { resolveNodeCaller } from "./create-node.js";

export type NodePermissionMode = "normal" | "readonly" | "restricted";
export const NODE_PERMISSION_MODES: readonly NodePermissionMode[] = ["normal", "readonly", "restricted"];
export type NodePermissionsFlag = "log" | "off" | "enforce";
export type NodePermissionReason =
  | "beyond_owner_visibility"
  | "agent_not_granted_to_owner"
  | "mode_readonly"
  | "mode_restricted_not_assigned"
  | "human_only"
  | "owner_unknown"
  /** #2969 —— 主人给这个节点设了对端白名单，目标不在名单里。 */
  | "peer_not_allowed"
  /** #2969 后半 —— 主人在这个节点的接口白名单里没有列这个工具/路由。 */
  | "tool_not_allowed"
  /** #2969 续 —— 令牌解析不到节点行（常见成因：节点改过名、令牌名没跟着改）。
   *  这类令牌**没有 nodes 行**，两张白名单都管不到它；先按「记录」模式跑，看有多少。 */
  | "unbound_token"
  /** #2969 续 —— 主人在这个节点的 REST 白名单里没有列这条写路由。 */
  | "rest_not_allowed"
  /** 收件白名单 —— **目标**节点的主人设了收件白名单，发件人不在名单上。判的是收件方，不是调用方。 */
  | "sender_not_allowed"
  /** 节点默认不能全网广播：一条广播会唤醒网络里每个节点（2026-12-04 一个节点用 broadcast
   *  回单个对端，30 分钟内 3 次×499 个收件箱、全部要求回复）。主人显式放开才行。 */
  | "broadcast_not_granted";

/** 显式模式的原因:不看开关,永远拒。 */
// 白名单和 readonly/restricted 同类：**主人主动设的，设了就立刻生效**，不看开关。
const MODE_REASONS: ReadonlySet<NodePermissionReason> = new Set(["mode_readonly", "mode_restricted_not_assigned", "peer_not_allowed", "tool_not_allowed", "rest_not_allowed", "sender_not_allowed", "broadcast_not_granted"]);

// #2969 —— 节点级对端白名单：JSON 数组（alias 或 node_id）；NULL = 不限制。
// 只增不改：旧代码不读这一列；设为 NULL 时行为与现在完全一致。
// #2969 后半 —— 接口白名单：JSON 数组（MCP 工具名）；NULL = 不限制。
// #2969 续 —— REST 写接口白名单：JSON 数组（形如 "POST /api/task"）；NULL = 不限制。
// 只对**节点令牌的写方法**生效（GET / SSE 永不经过它，否则节点会变聋）。
// 收件白名单：JSON 数组（alias / node_id / user:<username|user_id> / user:* / !strict）；NULL = 谁都能发。
try { db.exec("ALTER TABLE nodes ADD COLUMN inbox_allowlist TEXT"); } catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
try { db.exec("ALTER TABLE nodes ADD COLUMN rest_allowlist TEXT"); } catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
try { db.exec("ALTER TABLE nodes ADD COLUMN tool_allowlist TEXT"); } catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
try { db.exec("ALTER TABLE nodes ADD COLUMN peer_allowlist TEXT"); } catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
try { db.exec("ALTER TABLE nodes ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'normal'"); } catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
db.exec(`
  CREATE TABLE IF NOT EXISTS node_permission_log (
    network_id TEXT NOT NULL,
    node_id    TEXT NOT NULL,
    route      TEXT NOT NULL,
    reason     TEXT NOT NULL,
    hour       TEXT NOT NULL,
    hits       INTEGER NOT NULL DEFAULT 1,
    sample     TEXT,
    PRIMARY KEY (network_id, node_id, route, reason, hour)
  );
  CREATE INDEX IF NOT EXISTS idx_node_permission_log_hour ON node_permission_log(network_id, hour);
`);

// #2823 —— 调用面计数。
//
// 为什么需要第二张表：`node_permission_log` 只记 **would-be denial**（`if (!verdict) return false`），
// 所以它回答不了「节点到底有没有在调这些受限工具」。生产实测 30 天 0 行，
// 分不清「没人越界」和「几乎没人碰过」——而这两者的结论完全相反（#525 的切 enforce 决策就卡在这）。
//
// 设计取舍：
//   · 只记**到达闸的调用**（nodeDecide 的入参就是 classified 工具），不记全部 MCP 调用；
//   · 与拒绝日志同一条纪律：按 (网络, 节点, 工具, 小时) 合并成一行 + hits，不逐次插行；
//   · 同样的 30 天保留期与 20000 行上限，超限后只加已有的行；
//   · 与 `node_permission_log` **分开**，绝不把放行样本混进拒绝统计（那会把既有报表口径改坏）。
db.exec(`
  CREATE TABLE IF NOT EXISTS node_tool_calls (
    network_id TEXT NOT NULL,
    node_id    TEXT NOT NULL,
    tool       TEXT NOT NULL,
    hour       TEXT NOT NULL,
    hits       INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (network_id, node_id, tool, hour)
  );
  CREATE INDEX IF NOT EXISTS idx_node_tool_calls_hour ON node_tool_calls(network_id, hour);
`);



let callLogFull = false;
/**
 * 行数上限。**刻意比 `LOG_MAX_ROWS`(20 000) 高一个数量级**。
 *
 * 为什么不能沿用 20 000：这张表的键是 `(network, node, tool, hour)` —— 每过一个小时
 * 就是一整批新键。生产实测（.184 上线 1 小时）：75 行/小时 ⇒ 1 800 行/天，
 * 20 000 ÷ 1 800 ≈ **11 天**，而保留期是 30 天。
 *
 * 撞上限的后果不是「变慢」，而是 `callLogFull` 只给已有行加次数、**不再插新行**，
 * 于是新的一小时一行都写不进去 —— 计数**静默归零**，不报错、不告警。
 * 而这张表正是 #525「要不要切 enforce」的判据，读到归零会把「没人调用」当成结论。
 *
 * 200 000 行 ≈ 26 MB（实测 91 行 = 12 KB），对这张表完全可接受；
 * 按当前速率可覆盖 30 天保留期且留 2 倍余量。
 */
export const TOOL_CALL_MAX_ROWS = 200_000;

/** 计一次「到达权限闸」的工具调用。绝不影响请求本身 —— 出错只写日志。 */
export function recordNodeToolCall(id: NodeIdentity, tool: string): void {
  try {
    const now = new Date();
    if (now.getTime() - lastPrune > PRUNE_EVERY_MS) {
      pruneNodePermissionLog(now);
      const calls = Number(db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM node_tool_calls")?.n ?? 0);
      callLogFull = calls >= TOOL_CALL_MAX_ROWS;
      db.run("DELETE FROM node_tool_calls WHERE hour < ?1", [hourOf(new Date(now.getTime() - LOG_RETENTION_DAYS * 86_400_000))]);
    }
    const hour = hourOf(now);
    const name = tool.slice(0, 120);
    const updated = db.run(
      "UPDATE node_tool_calls SET hits = hits + 1 WHERE network_id = ?1 AND node_id = ?2 AND tool = ?3 AND hour = ?4",
      [id.networkId, id.logKey, name, hour],
    );
    if (Number(updated?.changes ?? 0) > 0 || callLogFull) return;
    db.run(
      `INSERT INTO node_tool_calls (network_id, node_id, tool, hour, hits) VALUES (?1, ?2, ?3, ?4, 1)
       ON CONFLICT(network_id, node_id, tool, hour) DO UPDATE SET hits = node_tool_calls.hits + 1`,
      [id.networkId, id.logKey, name, hour],
    );
  } catch (e) {
    console.error(`[node-permissions] tool-call counter failed: ${(e as Error).message}`);
  }
}

/** 开关。未设 / 写错 → log(安全的默认:只记不拦)。每次现读:测试和运维改环境变量后无需重启模块。 */
export function nodePermissionsFlag(): NodePermissionsFlag {
  const raw = (process.env.COMMHUB_NODE_PERMISSIONS ?? "").trim().toLowerCase();
  return raw === "off" || raw === "enforce" ? raw : "log";
}

export type NodeIdentity = {
  networkId: string;
  /** 绑定的节点;老的未绑定令牌 = null(按「正常」判,记录时用 token:<token_id>)。 */
  nodeId: string | null;
  logKey: string;
  aliases: string[];
  ownerUserId: string | null;
  mode: NodePermissionMode;
  /** #2969 —— 对端白名单（alias / node_id 都算命中）。null = 不限制。 */
  peerAllowlist: string[] | null;
  /** #2969 后半 —— 接口白名单（MCP 工具名）。null = 不限制。 */
  toolAllowlist: string[] | null;
  /** #2969 续 —— REST 写接口白名单（形如 "POST /api/task"）。null = 不限制。 */
  restAllowlist: string[] | null;
};

/**
 * #2969 续 —— 路径归一化成路由标签。
 *
 * 为什么要归一化：白名单里存的是 `POST /api/task` 这种**形状稳定的标签**，
 * 而实际请求带的是具体 id（`PUT /api/nodes/n_abc123/attrs`）。不归一化，
 * 白名单就只能写死某台节点的 id —— 换一台就失效。
 *
 * 判据只看段数，不看语义：**看起来像 id 的段换成 `:id`**。
 * 「像 id」= 含下划线/连字符/数字，或纯数字，或 UUID 形状。
 * 宁可多换（把 `checklist` 这种词留下来是因为它不含数字也不含分隔符）。
 */
const ID_SEGMENT_RE = /^(?:[a-z]+_[A-Za-z0-9_-]+|[A-Za-z0-9]+-[A-Za-z0-9-]+|\d+|[0-9a-f]{8,})$/i;
export function restRouteLabel(method: string, pathname: string): string {
  const segs = pathname.split("/").filter(Boolean).map(seg => (ID_SEGMENT_RE.test(seg) ? ":id" : seg));
  return `${method.toUpperCase()} /${segs.join("/")}`;
}

/**
 * #2969 续 —— REST 写白名单判定。
 *
 * 只在**设置了清单**时才判（NULL = 不限制，与 MCP 白名单同构）；
 * 两条 SSE 流永远不经过这里 —— 调用方只对写方法调用本函数。
 */
export function restAllowlistVerdict(id: NodeIdentity, label: string): Verdict {
  if (!id.restAllowlist) return null;
  return id.restAllowlist.includes(label) ? null : { reason: "rest_not_allowed", sample: label };
}

export function normalizePeerAllowlist(raw: unknown): string[] | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const out = parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map(x => x.trim());
    return out.length ? out : null;
  } catch { return null; }
}

export const normalizeToolAllowlist = normalizePeerAllowlist;

function normalizeMode(raw: unknown): NodePermissionMode {
  return raw === "readonly" || raw === "restricted" ? raw : "normal";
}

/** 节点令牌 → 节点身份(一次带索引的查询)。不是节点令牌 / 查不到 → null。 */
export function nodeIdentity(tokenId: string | null | undefined, networkId: string | null | undefined): NodeIdentity | null {
  if (!tokenId || !networkId) return null;
  const row = db.get<{ user_id: string | null; name: string | null }>(
    `SELECT user_id, name FROM api_tokens WHERE token_id = ?1 AND network_id = ?2`,
    tokenId, networkId,
  );
  if (!row) return null;
  const resolved = resolveNodeCaller(tokenId);
  // Revoked or not node-shaped: this lookup is not a second revocation gate.
  if (!resolved.ok && resolved.reason === "not_a_node_token") {
    const aliases = row.name?.startsWith("node:") ? [row.name.slice(5)] : [];
    return {
      networkId,
      nodeId: null,
      logKey: `token:${tokenId}`,
      aliases,
      ownerUserId: row.user_id,
      mode: "normal",
      peerAllowlist: null,
      toolAllowlist: null,
      restAllowlist: null,
    };
  }
  if (!resolved.ok || resolved.networkId !== networkId) {
    return {
      networkId,
      nodeId: null,
      logKey: `token:${tokenId}`,
      aliases: [],
      ownerUserId: row.user_id,
      mode: "normal",
      peerAllowlist: null,
      toolAllowlist: null,
      restAllowlist: null,
    };
  }
  if (resolved.kind === "unregistered") {
    return {
      networkId,
      nodeId: null,
      logKey: `token:${tokenId}`,
      aliases: resolved.alias ? [resolved.alias] : [],
      ownerUserId: row.user_id,
      mode: "normal",
      peerAllowlist: null,
      toolAllowlist: null,
      restAllowlist: null,
    };
  }
  const node = db.get<{ owner_user_id: string | null; permission_mode: string | null; peer_allowlist: string | null; tool_allowlist: string | null; rest_allowlist: string | null }>(
    `SELECT owner_user_id, permission_mode, peer_allowlist, tool_allowlist, rest_allowlist FROM nodes WHERE node_id = ?1 AND network_id = ?2`,
    resolved.nodeId, networkId,
  );
  return {
    networkId,
    nodeId: resolved.nodeId,
    logKey: resolved.nodeId,
    aliases: [resolved.alias],
    ownerUserId: node?.owner_user_id || row.user_id || null,
    mode: normalizeMode(node?.permission_mode),
    peerAllowlist: normalizePeerAllowlist(node?.peer_allowlist),
    toolAllowlist: normalizeToolAllowlist(node?.tool_allowlist),
    restAllowlist: normalizePeerAllowlist(node?.rest_allowlist),
  };
}

export type Verdict = { reason: NodePermissionReason; sample?: string } | null;

/**
 * 判一次:verdict=null → 放行;否则按原因和开关决定拒不拒,并记一行(off 时正常模式的原因不记)。
 * 返回 true = 拒绝。
 */
export function nodeDecide(id: NodeIdentity, route: string, verdict: Verdict): boolean {
  // #2823 —— 先计数，再判定。放行与拒绝都算一次「到达闸的调用」，
  // 这样「受限工具被调了 N 次、其中本来会被拒 M 次」才可测；否则分母永远是 0。
  recordNodeToolCall(id, route);
  if (!verdict) return false;
  const explicit = MODE_REASONS.has(verdict.reason);
  const flag = nodePermissionsFlag();
  if (!explicit && flag === "off") return false;
  recordNodePermission(id, route, verdict.reason, verdict.sample);
  return explicit || flag === "enforce";
}

const HINTS: Record<NodePermissionReason, string> = {
  beyond_owner_visibility: "this node acts with its owner's permissions, and its owner cannot see or edit this; ask the owner for access, or assign the task to this node",
  agent_not_granted_to_owner: "this Agent has not been granted to this node's owner; ask a network admin to grant it",
  mode_readonly: "this node is in read-only mode; the node's owner can switch it to normal in the app",
  mode_restricted_not_assigned: "this node is in restricted mode and only touches tasks assigned to it; assign the task to this node, or have the owner switch it to normal",
  human_only: "only people can do this (members, projects, permissions, providers, secrets, other nodes); use a user token",
  owner_unknown: "this node's owner is unknown; recreate the node token from the owner's account",
  peer_not_allowed: "this node is limited to an explicit peer allowlist; the target is not on it — ask the node's owner to add it, or clear the allowlist",
  tool_not_allowed: "this node is limited to an explicit tool allowlist; this tool is not on it — ask the node's owner to add it, or clear the allowlist",
  unbound_token: "this token does not resolve to a node (usually the node was renamed and the token was not); rename or bind the token, or issue a node-bound token",
  rest_not_allowed: "this node is limited to an explicit REST write allowlist; this route is not on it — ask the node's owner to add it, or clear the allowlist",
  sender_not_allowed: "the target node only accepts tasks and messages from an explicit inbox allowlist and you are not on it — ask the target node's owner to add you (alias, node_id, or user:<username>), or clear its inbox allowlist",
  broadcast_not_granted: "nodes can't broadcast to the whole network by default, because one broadcast wakes every node. To answer one node use send_peer_reply; to reach a few nodes use send_task for each. If this node really needs to broadcast (e.g. release notices), ask the Hub operator to add it to ANET_NODE_BROADCAST, or, if the node already has a tool allowlist, add \"broadcast\" to it",
};

export function nodePermissionDeniedBody(reason: NodePermissionReason, route: string): { ok: false; error: "node_permission_denied"; reason: NodePermissionReason; route: string; hint: string } {
  return { ok: false, error: "node_permission_denied", reason, route, hint: HINTS[reason] };
}

// ── 记录:按 (网络, 节点, 路由, 原因, 小时) 合并;有上限、会清理 ──
export const LOG_RETENTION_DAYS = 30;
export const LOG_MAX_ROWS = 20_000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
let lastPrune = 0;
let logFull = false;

function hourOf(now = new Date()): string {
  return now.toISOString().slice(0, 13); // 2026-10-03T08
}

/** 清掉保留期外的行,并重新判断是否到了上限(到上限后只给已有的行加次数,不再新开行)。 */
export function pruneNodePermissionLog(now = new Date()): void {
  const cutoff = hourOf(new Date(now.getTime() - LOG_RETENTION_DAYS * 86_400_000));
  db.run("DELETE FROM node_permission_log WHERE hour < ?1", [cutoff]);
  const n = Number(db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM node_permission_log")?.n ?? 0);
  logFull = n >= LOG_MAX_ROWS;
  lastPrune = now.getTime();
}

export function recordNodePermission(id: NodeIdentity, route: string, reason: NodePermissionReason, sample?: string): void {
  try {
    const now = new Date();
    if (now.getTime() - lastPrune > PRUNE_EVERY_MS) pruneNodePermissionLog(now);
    const hour = hourOf(now);
    const s = sample ? sample.slice(0, 200) : null;
    const updated = db.run(
      "UPDATE node_permission_log SET hits = hits + 1, sample = COALESCE(?6, sample) WHERE network_id = ?1 AND node_id = ?2 AND route = ?3 AND reason = ?4 AND hour = ?5",
      [id.networkId, id.logKey, route.slice(0, 120), reason, hour, s],
    );
    if (Number(updated?.changes ?? 0) > 0 || logFull) return;
    db.run(
      `INSERT INTO node_permission_log (network_id, node_id, route, reason, hour, hits, sample) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6)
       ON CONFLICT(network_id, node_id, route, reason, hour) DO UPDATE SET hits = node_permission_log.hits + 1`,
      [id.networkId, id.logKey, route.slice(0, 120), reason, hour, s],
    );
  } catch (e) {
    // 记录失败绝不影响请求本身。
    console.error(`[node-permissions] log failed: ${(e as Error).message}`);
  }
}

/** Test-only:让下一次记录先清理一遍,并可改上限判断。 */
export function __resetNodePermissionLogStateForTest(): void { lastPrune = 0; logFull = false; }

// ── 规则 ──

/** 派活 / 发消息 / 重派给 target。发给自己永远可以。 */
export function dispatchVerdict(id: NodeIdentity, target: AgentRef): Verdict {
  if ((target.alias && id.aliases.includes(target.alias)) || (target.nodeId && id.nodeId && target.nodeId === id.nodeId)) return null;
  const sample = target.alias ?? target.nodeId ?? undefined;
  // #2969 —— 主人设了对端白名单：不在名单上的一律拒（显式原因，不看开关）。
  // 命中判定用 alias 或 node_id 任一即可 —— 主人按 alias 写、节点按 node_id 找，两边都要认。
  if (id.peerAllowlist) {
    const hit = (target.alias && id.peerAllowlist.includes(target.alias))
      || (target.nodeId && id.peerAllowlist.includes(target.nodeId));
    if (!hit) return { reason: "peer_not_allowed", sample };
  }
  if (id.mode === "readonly") return { reason: "mode_readonly", sample };
  if (!id.ownerUserId) return id.mode === "restricted" ? { reason: "mode_restricted_not_assigned", sample } : { reason: "owner_unknown" };
  if (!canMessageAgent(id.ownerUserId, id.networkId, target)) {
    // 受限是主人设的 → 必拒(模式原因);正常下是开关管的收紧。
    return { reason: id.mode === "restricted" ? "mode_restricted_not_assigned" : "agent_not_granted_to_owner", sample };
  }
  return null;
}

/**
 * #2969 后半 —— 接口白名单判定。
 *
 * 🔴 `always` 类**永远放行**：get_inbox / ack_inbox / send_reply / report_status 这些是节点
 * 自己的生命周期协议。把它们也挡掉，节点既不能干活、也不能报告自己干不了 —— 那会变成
 * 一个比"没受限"更隐蔽的假活节点。
 */
export function toolAllowlistVerdict(id: NodeIdentity, tool: string, alwaysClass: boolean): Verdict {
  if (!id.toolAllowlist || alwaysClass) return null;
  return id.toolAllowlist.includes(tool) ? null : { reason: "tool_not_allowed", sample: tool };
}

/** 广播:只读 / 受限都不行(会发给没派给它、也未必授权的 Agent)。 */
export function broadcastVerdict(id: NodeIdentity): Verdict {
  // #2969 —— 设了对端白名单的节点不能广播：广播的收件人是「任意对端」，
  // 与白名单的语义直接冲突（名单说「只能找这几个」，广播说「发给所有人」）。
  if (id.peerAllowlist) return { reason: "peer_not_allowed" };
  if (id.mode === "readonly") return { reason: "mode_readonly" };
  if (id.mode === "restricted") return { reason: "mode_restricted_not_assigned" };
  if (!id.ownerUserId) return { reason: "owner_unknown" };
  // 节点默认不能广播（与开关无关，见 MODE_REASONS）。
  // 放开的两条路，都由人做：
  //   ① Hub 运维把这个节点写进 ANET_NODE_BROADCAST（node_id 或 alias，逗号分隔；allow = 全部）；
  //   ② 节点本来就有接口白名单的，主人把 "broadcast" 加进去。
  // 人（用户令牌）发广播不经过这里，照旧可用。
  if (!nodeBroadcastAllowed(id)) return { reason: "broadcast_not_granted" };
  return null;
}

export function nodeBroadcastAllowed(id: Pick<NodeIdentity, "toolAllowlist" | "nodeId" | "aliases">, env: Record<string, string | undefined> = process.env): boolean {
  // ANET_NODE_BROADCAST：`allow` = 全部节点（旧行为）；否则是逗号分隔的 node_id / alias 名单。
  // 名单是给「发布锁 / 发布预告」这类正当通知用的（生产上 TMA门户欧、数字化门户欧、通信欧 都这么用）。
  const entries = (env.ANET_NODE_BROADCAST ?? "").split(",").map(x => x.trim()).filter(Boolean);
  if (entries.some(x => x.toLowerCase() === "allow")) return true;
  if (entries.length && ((id.nodeId && entries.includes(id.nodeId)) || id.aliases.some(a => entries.includes(a)))) return true;
  // 已有接口白名单的节点：主人把 broadcast 加进去即可（没有白名单的别这么做 —— 写 ["broadcast"] 会把其它工具全挡掉）。
  return Array.isArray(id.toolAllowlist) && id.toolAllowlist.includes("broadcast");
}

// ── 收件白名单(接收侧) ──
//
// 上面几条判的都是**调用方**能不能发；这里判**收件方**愿不愿意收。两边独立、都要过。
// 名单条目：
//   alias / node_id        → 匹配 Agent 发件人（节点令牌）
//   user:<username|user_id> → 匹配人（Dashboard / 桌面端的用户令牌）；user:* = 任何人
//   !strict                → 关掉下面的隐式放行
// 隐式放行（没有 !strict 时）：节点主人、网络 owner/admin、Hub 管理员、旧的无身份调用（open/legacy 模式，
// 本来就「谁都是谁」，名单在那里无从判起）。目的：主人设名单时不会把自己锁在门外。
// 节点发给自己永远放行（含 !strict）。
export const INBOX_STRICT_ENTRY = "!strict";

export type InboxSender =
  | { kind: "node"; nodeId: string | null; aliases: string[] }
  | { kind: "user"; userId: string; username: string | null; isHubAdmin?: boolean }
  | { kind: "legacy" };

/** 从调用方的令牌上下文得出发件人（REST 与 MCP 共用，免得两边口径漂）。 */
export function inboxSenderFromAuth(auth: { isNodeToken: boolean; tokenId: string | null; boundNetworkId: string | null; userId: string | null; username: string | null }): InboxSender {
  if (auth.isNodeToken) {
    const id = auth.boundNetworkId ? nodeIdentity(auth.tokenId, auth.boundNetworkId) : null;
    return { kind: "node", nodeId: id?.nodeId ?? null, aliases: id?.aliases ?? [] };
  }
  if (auth.userId) {
    const isHubAdmin = db.get<{ role: string | null }>("SELECT role FROM users WHERE user_id = ?1", auth.userId)?.role === "admin";
    return { kind: "user", userId: auth.userId, username: auth.username, isHubAdmin };
  }
  return { kind: "legacy" };
}

export function inboxSenderLabel(sender: InboxSender): string {
  if (sender.kind === "node") return sender.aliases[0] ?? (sender.nodeId ? `node:${sender.nodeId}` : "node:?");
  if (sender.kind === "user") return `user:${sender.username ?? sender.userId}`;
  return "legacy";
}

type InboxTargetRow = { node_id: string; alias: string | null; owner_user_id: string | null; inbox_allowlist: string | null };

function inboxTargetRow(networkId: string | null, target: AgentRef): InboxTargetRow | null {
  if (target.nodeId) {
    const row = db.get<InboxTargetRow>(
      "SELECT node_id, alias, owner_user_id, inbox_allowlist FROM nodes WHERE node_id = ?1", target.nodeId);
    if (row) return row;
  }
  if (target.alias && networkId) {
    return db.get<InboxTargetRow>(
      "SELECT node_id, alias, owner_user_id, inbox_allowlist FROM nodes WHERE alias = ?1 AND network_id = ?2 LIMIT 1", target.alias, networkId);
  }
  return null;
}

/** 名单里的部门项：`dept:<department_id>`（含它下面的子部门）。admin 2026-11-11「以部门去授权」。 */
export const INBOX_DEPT_PREFIX = "dept:";

/** 发件人所在部门及其所有上级部门（自下而上，最多 32 层防环）。拿不到部门 = 空。 */
function senderDepartmentChain(sender: InboxSender, networkId: string | null): string[] {
  if (!networkId) return [];
  let dept: string | null = null;
  if (sender.kind === "node") {
    const row = sender.nodeId
      ? db.get<{ department_id: string | null }>("SELECT department_id FROM nodes WHERE node_id = ?1", sender.nodeId)
      : sender.aliases[0]
        ? db.get<{ department_id: string | null }>("SELECT department_id FROM nodes WHERE alias = ?1 AND network_id = ?2 LIMIT 1", sender.aliases[0], networkId)
        : null;
    dept = row?.department_id ?? null;
  } else if (sender.kind === "user") {
    dept = db.get<{ department_id: string | null }>(
      "SELECT department_id FROM network_members WHERE network_id = ?1 AND user_id = ?2", networkId, sender.userId)?.department_id ?? null;
  }
  const chain: string[] = [];
  for (let i = 0; dept && i < 32 && !chain.includes(dept); i++) {
    chain.push(dept);
    dept = db.get<{ parent_id: string | null }>(
      "SELECT parent_id FROM network_departments WHERE network_id = ?1 AND department_id = ?2", networkId, dept)?.parent_id ?? null;
  }
  return chain;
}

function inboxDeptAllows(list: string[], sender: InboxSender, networkId: string | null): boolean {
  const depts = list.filter(e => e.startsWith(INBOX_DEPT_PREFIX)).map(e => e.slice(INBOX_DEPT_PREFIX.length));
  if (!depts.length) return false;
  return senderDepartmentChain(sender, networkId).some(d => depts.includes(d));
}

/** 纯判定（不记账）：名单 + 发件人 → 放不放行。 */
export function inboxAllows(
  list: string[] | null,
  sender: InboxSender,
  ctx: { targetNodeId: string; targetAlias: string | null; ownerUserId: string | null; networkId: string | null },
): boolean {
  if (!list) return true;
  if (sender.kind === "node") {
    if ((sender.nodeId && sender.nodeId === ctx.targetNodeId) || (ctx.targetAlias && sender.aliases.includes(ctx.targetAlias))) return true;
    return (!!sender.nodeId && list.includes(sender.nodeId)) || sender.aliases.some(a => list.includes(a))
      || inboxDeptAllows(list, sender, ctx.networkId);
  }
  const strict = list.includes(INBOX_STRICT_ENTRY);
  if (sender.kind === "legacy") return !strict;
  if (!strict) {
    if (sender.isHubAdmin) return true;
    if (ctx.ownerUserId && sender.userId === ctx.ownerUserId) return true;
    if (ctx.networkId) {
      const role = db.get<{ role: string }>("SELECT role FROM network_members WHERE network_id = ?1 AND user_id = ?2", ctx.networkId, sender.userId)?.role;
      if (role === "owner" || role === "admin") return true;
    }
  }
  return list.includes("user:*")
    || list.includes(`user:${sender.userId}`)
    || (!!sender.username && list.includes(`user:${sender.username}`))
    || inboxDeptAllows(list, sender, ctx.networkId);
}

export type InboxDenial = ReturnType<typeof nodePermissionDeniedBody> & { target: string; sender: string };

/**
 * 发往 target 之前判一次收件白名单。放行 → null；拒绝 → 拒绝体（REST 403 / MCP 文本同形），
 * 并按**目标节点**记一行 node_permission_log（主人在报表里能看到谁被挡在门外）。
 */
export function inboxDenied(networkId: string | null, target: AgentRef, sender: InboxSender, route: string): InboxDenial | null {
  const row = inboxTargetRow(networkId, target);
  if (!row) return null;
  const list = normalizePeerAllowlist(row.inbox_allowlist);
  if (!list) return null;
  if (inboxAllows(list, sender, { targetNodeId: row.node_id, targetAlias: row.alias ?? target.alias, ownerUserId: row.owner_user_id, networkId })) return null;
  const senderLabel = inboxSenderLabel(sender);
  const targetLabel = row.alias ?? target.alias ?? row.node_id;
  if (networkId) {
    recordNodePermission({
      networkId, nodeId: row.node_id, logKey: row.node_id, aliases: row.alias ? [row.alias] : [], ownerUserId: row.owner_user_id,
      mode: "normal", peerAllowlist: null, toolAllowlist: null, restAllowlist: null,
    }, route, "sender_not_allowed", senderLabel);
  }
  return { ...nodePermissionDeniedBody("sender_not_allowed", route), target: targetLabel, sender: senderLabel };
}

export type InboxSkipped = { alias: string; node_id: string | null; reason: "sender_not_allowed" };

/**
 * 广播：收件白名单不收这个发件人的收件人**跳过**（不让整条广播失败），并报告给调用方。
 * 快路径：全库没有任何节点设收件白名单时一次查询就返回，不逐个判。
 */
export function filterBroadcastByInbox<T extends { alias: string; node_id: string | null; network_id: string | null }>(
  targets: readonly T[], effectiveNetId: string | null, sender: InboxSender, route: string,
): { allowed: T[]; skipped: InboxSkipped[] } {
  if (!targets.length || !db.get("SELECT 1 AS ok FROM nodes WHERE inbox_allowlist IS NOT NULL LIMIT 1")) {
    return { allowed: [...targets], skipped: [] };
  }
  const allowed: T[] = [];
  const skipped: InboxSkipped[] = [];
  for (const t of targets) {
    if (inboxDenied(effectiveNetId ?? t.network_id ?? null, { alias: t.alias, nodeId: t.node_id }, sender, route)) {
      skipped.push({ alias: t.alias, node_id: t.node_id ?? null, reason: "sender_not_allowed" });
    } else {
      allowed.push(t);
    }
  }
  return { allowed, skipped };
}

/** 一般的写(管节点、提交技能、探测模型…):只读 / 受限拒;正常放行(由各自的既有规则管)。 */
export function writeVerdict(id: NodeIdentity, sample?: string): Verdict {
  if (id.mode === "readonly") return { reason: "mode_readonly", sample };
  if (id.mode === "restricted") return { reason: "mode_restricted_not_assigned", sample };
  return null;
}

/** 只有人能做的事。只读 / 受限下报模式原因(那是主人设的、必拒);正常下报 human_only。 */
export function humanOnlyVerdict(id: NodeIdentity, sample?: string): Verdict {
  return writeVerdict(id, sample) ?? { reason: "human_only", sample };
}

/** 订阅别的会话 / 整个网络的推送流:受限不行;正常按主人能不能看到那个 Agent。 */
export function streamVerdict(id: NodeIdentity, target: AgentRef | "network"): Verdict {
  if (target !== "network" && ((target.alias && id.aliases.includes(target.alias)) || (target.nodeId && target.nodeId === id.nodeId))) return null;
  if (id.mode === "restricted") return { reason: "mode_restricted_not_assigned", sample: target === "network" ? "network" : target.alias ?? undefined };
  if (!id.ownerUserId) return { reason: "owner_unknown" };
  if (target !== "network" && !canMessageAgent(id.ownerUserId, id.networkId, target)) {
    return { reason: "beyond_owner_visibility", sample: target.alias ?? undefined };
  }
  return null;
}

// ── MCP:每个工具归一类(test 钉住「每个注册的工具都归了类」,新工具忘了归类会红) ──
export type ToolClass = "always" | "read" | "dispatch" | "broadcast" | "requirements" | "schedule" | "node_write" | "human_only";
export const NODE_TOOL_CLASS: Readonly<Record<string, ToolClass>> = {
  daemon_provider_snapshot: "human_only",
  pull_daemon_provider_snapshots: "always", ack_daemon_provider_snapshot: "always",
  // 回复 / 上报 / 自己的收件箱 / 生命周期协议(节点自己的请求)—— 任何模式都能做
  report_status: "always", report_completion: "always", get_inbox: "always", ack_inbox: "always",
  mark_tasks_runtime_submitted: "always", mark_tasks_consumed: "always", send_reply: "always", send_peer_reply: "always", send_ack: "always", request_secret: "always",
  get_config_update: "always", ack_config_update: "always", get_rules_file_request: "always", ack_rules_file_request: "always", get_rules_file_result: "always",
  get_create_request: "always", ack_create_request: "always", get_stop_request: "always", ack_stop_request: "always",
  get_start_request: "always", ack_start_request: "always", get_probe_request: "always", ack_probe_request: "always",
  get_opencode_catalog_request: "always", ack_opencode_catalog: "always",
  list_my_pending_create_requests: "always", list_my_pending_lifecycle_requests: "always", list_my_children: "always",
  request_adopt_node: "human_only", unadopt_node: "human_only",
  get_adopt_request: "always", ack_adopt_request: "always",
  send_desktop_message: "always", // 发给人的私信,不是派活
  requirement_tags: "requirements",
  // 读
  get_all_status: "read", get_session_status: "read", get_task: "read", list_tasks: "read", get_completions: "read", org_whoami: "read",
  list_skills: "read", get_skill: "read", list_host_supervisors: "read", list_network_secrets: "read", list_providers: "read",
  get_probe_results: "read", read_node_rules_file: "read", list_node_skills: "read", read_node_skill: "read", list_node_files: "read",
  read_node_file: "read", tail_node_logs: "read",
  // 派活
  send_task: "dispatch", send_message: "dispatch", retry_task: "dispatch", reassign_task: "dispatch", cancel_task: "dispatch",
  broadcast: "broadcast",
  // 任务看板:在 requirements.ts 里按卡判(REST 与 MCP 同一处)
  requirements_list: "requirements", requirements_people: "requirements", requirements_get: "requirements", requirements_create: "requirements",
  // #1894 —— 组织架构：读是常规读，写由工具内部再判网络 owner/admin（普通成员/节点写会被拒并 audit）。
  departments: "requirements",
  requirements_update: "requirements", requirements_checklist_toggle: "requirements", requirements_upsert_by_external_ref: "requirements",
  requirements_events: "requirements", requirements_comment: "requirements", projects_list: "requirements",
  // 定时任务(#733):在 schedule-agent.ts 里按排程判(范围 / 目标 = send_task 的 dispatchVerdict / 配额)
  schedule_list: "read", schedule_get: "read", schedule_runs: "read",
  schedule_create: "schedule", schedule_update: "schedule", schedule_cancel: "schedule", schedule_run_now: "schedule",
  schedule_batch_interval: "schedule",
  // 写节点 / 技能 / 探测:只读、受限不行;正常由 RFC-036 等既有规则管
  update_node_config: "node_write", write_node_rules_file: "node_write", restart_node: "node_write", create_node: "node_write", clone_node: "node_write",
  stop_node: "node_write", delete_node: "node_write", start_node: "node_write", submit_skill: "node_write", probe_provider_model: "node_write",
  // 只有人能做
  upsert_network_secret: "human_only", upsert_provider: "human_only", update_provider: "human_only",
  projects_create: "human_only", projects_update: "human_only", review_skill: "human_only",
  read_opencode_catalog: "human_only", get_opencode_catalog: "human_only", select_opencode_session_model: "human_only",
};

/**
 * #2970 判据④ 演练发现的口径问题 —— `node_permission_log` 的行数**不等于**
 * 「打开 enforce 后行为会改变多少次」。
 *
 * 演练现场（`.208`，独立实例）：
 *
 *     log 模式  projects_create → user_token_required       （调用方**也是被拒的**）
 *               node_permission_log += 1（reason=human_only）
 *     enforce   projects_create → node_permission_denied / human_only
 *
 * 也就是说：`projects_create` 在 log 模式下就已经被处理函数自己的「只有人能做的操作」
 * 检查挡住了。**这一条计入 would-be denial，但它并不是 enforce 的增量。**
 *
 * 所以把原因码分三类，报表按类求和 —— 否则切 enforce 时拿到的是一份高估的影响面：
 *
 *   explicit             显式原因（MODE_REASONS）：**永远拒**，与开关无关 ⇒ 不计入影响面
 *   likely_already_blocked  human_only：多数写路由另有一道「只有人能操作」的检查，
 *                         log 模式下调用方本来就被拒 ⇒ 通常不是增量（逐路由不同，标而不减）
 *   changes_behavior      只有 enforce 才会拒的理由 ⇒ **这才是真切会变的**
 */
export type EnforceImpact = "explicit" | "likely_already_blocked" | "changes_behavior";

export function enforceImpactOf(reason: NodePermissionReason): EnforceImpact {
  if (MODE_REASONS.has(reason)) return "explicit";
  if (reason === "human_only") return "likely_already_blocked";
  return "changes_behavior";
}
