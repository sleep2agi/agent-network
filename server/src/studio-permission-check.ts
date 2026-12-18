// #6417 (parent #6412) — 只读 Studio 派单权限裁决。
//
// 严格复用 Hub 既有单一真源：
//   - 节点可见性：agent-access.ts `canSeeAgent`（直授 / 分组 / 部门 / 代理子节点）
//   - 发件侧规则：node-permissions.ts `toolAllowlistVerdict` / `dispatchVerdict` / `nodePermissionsFlag`
//   - 收件侧规则：node-permissions.ts `inboxAllows`（alias / node_id / dept:<id> 32 层部门链）
// 零信息泄露红线：
//   - 任一端不可见、不存在或跨网越权 → 统一 `nodes_not_accessible`（403），绝不区分原因防探测；
//   - 裁决体只含结构化 `status` 与粗粒度 `reason`，绝不返回 allowlist 成员名、列表或目标敏感属性。

import { db } from "./db.js";
import { canSeeAgent } from "./agent-access.js";
import {
  dispatchVerdict,
  inboxAllows,
  nodePermissionsFlag,
  normalizePeerAllowlist,
  normalizeToolAllowlist,
  toolAllowlistVerdict,
  type InboxSender,
  type NodeIdentity,
  type NodePermissionReason,
} from "./node-permissions.js";

export type StudioDispatchStatus = "allowed" | "restricted" | "unverified";

export type StudioDispatchReason =
  | "allowed"
  | "self_dispatch"
  | "allowlist_restricted"
  | "peer_allowlist_restricted"
  | "tool_allowlist_restricted"
  | "sender_readonly"
  | "sender_restricted"
  | "sender_owner_unknown"
  | "sender_owner_not_granted"
  | "target_stopped"
  | "target_offline";

export type StudioDispatchVerdict = {
  status: StudioDispatchStatus;
  reason: StudioDispatchReason;
};

export type StudioPermissionCheckResult =
  | {
      ok: true;
      network_id: string;
      from_node_id: string;
      to_node_id: string;
      forward: StudioDispatchVerdict;
      reverse: StudioDispatchVerdict;
    }
  | {
      ok: false;
      status: 403;
      error: "nodes_not_accessible";
    };

type StudioNodeRow = {
  node_id: string;
  alias: string | null;
  owner_user_id: string | null;
  permission_mode: string | null;
  peer_allowlist: string | null;
  tool_allowlist: string | null;
  rest_allowlist: string | null;
  inbox_allowlist: string | null;
  lifecycle_state: string | null;
};

const EXPLICIT_DISPATCH_REASONS: ReadonlySet<NodePermissionReason> = new Set([
  "mode_readonly",
  "mode_restricted_not_assigned",
  "peer_not_allowed",
  "tool_not_allowed",
]);

function mapDispatchReason(reason: NodePermissionReason): StudioDispatchReason {
  if (reason === "peer_not_allowed") return "peer_allowlist_restricted";
  if (reason === "tool_not_allowed") return "tool_allowlist_restricted";
  if (reason === "mode_readonly") return "sender_readonly";
  if (reason === "mode_restricted_not_assigned") return "sender_restricted";
  if (reason === "owner_unknown") return "sender_owner_unknown";
  return "sender_owner_not_granted";
}

function loadNodeInNetwork(networkId: string, nodeId: string): StudioNodeRow | null {
  return db.get<StudioNodeRow>(
    `SELECT node_id, alias, owner_user_id, permission_mode,
            peer_allowlist, tool_allowlist, rest_allowlist, inbox_allowlist, lifecycle_state
       FROM nodes
      WHERE network_id = ?1 AND node_id = ?2`,
    networkId, nodeId,
  );
}

function isTargetOnline(networkId: string, target: StudioNodeRow): boolean {
  const row = target.alias
    ? db.get<{ status: string | null }>(
        "SELECT status FROM sessions WHERE network_id = ?1 AND (node_id = ?2 OR alias = ?3) ORDER BY updated_at DESC LIMIT 1",
        networkId, target.node_id, target.alias,
      )
    : db.get<{ status: string | null }>(
        "SELECT status FROM sessions WHERE network_id = ?1 AND node_id = ?2 ORDER BY updated_at DESC LIMIT 1",
        networkId, target.node_id,
      );
  return !!row && String(row.status ?? "").toLowerCase() !== "offline";
}

function evaluateDirection(networkId: string, sender: StudioNodeRow, target: StudioNodeRow): StudioDispatchVerdict {
  if (sender.node_id === target.node_id) {
    return { status: "allowed", reason: "self_dispatch" };
  }

  // 1. 发件侧检查（与 nodeDecide 同口径，纯只读不写日志）
  const senderIdentity: NodeIdentity = {
    networkId,
    nodeId: sender.node_id,
    logKey: sender.node_id,
    aliases: sender.alias ? [sender.alias] : [],
    ownerUserId: sender.owner_user_id,
    mode: sender.permission_mode === "readonly" || sender.permission_mode === "restricted" ? sender.permission_mode : "normal",
    peerAllowlist: normalizePeerAllowlist(sender.peer_allowlist),
    toolAllowlist: normalizeToolAllowlist(sender.tool_allowlist),
    restAllowlist: normalizePeerAllowlist(sender.rest_allowlist),
  };

  if (toolAllowlistVerdict(senderIdentity, "send_task", false)) {
    return { status: "restricted", reason: "tool_allowlist_restricted" };
  }

  const sendVerdict = dispatchVerdict(senderIdentity, { nodeId: target.node_id, alias: target.alias });
  if (sendVerdict) {
    const blocks = EXPLICIT_DISPATCH_REASONS.has(sendVerdict.reason) || nodePermissionsFlag() === "enforce";
    if (blocks) {
      return { status: "restricted", reason: mapDispatchReason(sendVerdict.reason) };
    }
  }

  // 2. 收件侧白名单与部门规则（复用 inboxAllows，支持 alias / node_id / dept:<id>）
  const inboxSender: InboxSender = {
    kind: "node",
    nodeId: sender.node_id,
    aliases: sender.alias ? [sender.alias] : [],
  };
  const inboxOk = inboxAllows(normalizePeerAllowlist(target.inbox_allowlist), inboxSender, {
    targetNodeId: target.node_id,
    targetAlias: target.alias,
    ownerUserId: target.owner_user_id,
    networkId,
  });
  if (!inboxOk) {
    return { status: "restricted", reason: "allowlist_restricted" };
  }

  // 3. 权限通过后再看目标生命周期与在线状态（区分 allowed 与 unverified）
  if (target.lifecycle_state && target.lifecycle_state !== "active") {
    return { status: "unverified", reason: "target_stopped" };
  }
  if (!isTargetOnline(networkId, target)) {
    return { status: "unverified", reason: "target_offline" };
  }
  return { status: "allowed", reason: "allowed" };
}

export function evaluateStudioPermissionCheck(input: {
  networkId: string;
  userId: string;
  fromNodeId: string;
  toNodeId: string;
}): StudioPermissionCheckResult {
  const { networkId, userId, fromNodeId, toNodeId } = input;
  const fromNode = loadNodeInNetwork(networkId, fromNodeId);
  const toNode = fromNodeId === toNodeId ? fromNode : loadNodeInNetwork(networkId, toNodeId);

  if (
    !fromNode || !toNode
    || !canSeeAgent(userId, networkId, { nodeId: fromNode.node_id, alias: fromNode.alias })
    || !canSeeAgent(userId, networkId, { nodeId: toNode.node_id, alias: toNode.alias })
  ) {
    return { ok: false, status: 403, error: "nodes_not_accessible" };
  }

  return {
    ok: true,
    network_id: networkId,
    from_node_id: fromNode.node_id,
    to_node_id: toNode.node_id,
    forward: evaluateDirection(networkId, fromNode, toNode),
    reverse: evaluateDirection(networkId, toNode, fromNode),
  };
}
