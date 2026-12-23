// #5975 — 节点独立授权创建、启停与删除节点（扩展 node_grants，无需借用人类 admin 账号）。
//
// 边界与红线（ANet负责人 2026-12-04 拍板）：
//   1. 两档独立开关：node_lifecycle（创建与启停）与 node_delete（删除，默认关、独立授权），每次现查不缓存；
//   2. 只加不减兼容：人类令牌与既有未启用 #5975 授权的管理员节点流程零回归；
//   3. 绝不提权：节点不能改 node_grants；节点建出的子节点 api_tokens 标 role='node_child' + delegated_from_node_id，
//      绝不继承 admin/owner 角色；owner_user_id=NULL；0 条 node_grants；禁止 env_refs / copy_secrets / host_supervisor；
//      permission_mode 不得比创建者更宽松；
//   4. 严格删除禁区：只能删授权范围内且由节点创建的受管子节点（owner_user_id IS NULL && created_by_node_id IS NOT NULL）；
//      严禁删自己、daemon/host_supervisor、任何人类/admin 节点、上级/祖先/授权链节点；必须走安全删除管线；
//   5. 每小时创建上限：默认 10（ANET_NODE_CREATE_HOURLY_LIMIT），按 node_create_requests 持久化计数；
//   6. 防孤儿：创建者被删除时，未归属人类的子节点自动归到网络 owner/admin 名下；授权人与 owner/admin 均可管理子节点；
//   7. 全量审计 + 人话报错（每条拒绝码自带中文下一步指引）。

import { db } from "./db.js";
import { getEffectiveNetworkRole, getUserNetworkRole } from "./auth.js";
import { departmentSubtree } from "./department-heads.js";
import { findEffectiveNodeGrant, hasAnyGrant, listNodeGrantsForCapability, type GrantCapability, type GrantScopeKind } from "./node-grants.js";
import { nodeIdentity, type NodePermissionMode } from "./node-permissions.js";
import { resolveManagedDaemon } from "./node-daemon-bindings.js";
import { observeLegacyChildInheritedUsage } from "./child-token-shadow-audit.js";

export const DEFAULT_NODE_CREATE_HOURLY_LIMIT = 10;
export const NODE_CREATE_HOURLY_WINDOW_MS = 60 * 60 * 1000;
const MAX_ANCESTOR_HOPS = 16;

export const DELEGATED_LIFECYCLE_AUDIT_ACTIONS = [
  "node_delegated_create_node",
  "node_delegated_clone_node",
  "node_delegated_start_node",
  "node_delegated_stop_node",
  "node_delegated_restart_node",
  "node_delegated_delete_node",
  "node_delegated_lifecycle_denied",
  "node_orphan_children_adopted",
] as const;

export type DelegatedLifecycleAuditAction = (typeof DELEGATED_LIFECYCLE_AUDIT_ACTIONS)[number];

export type LifecycleGrantErrorCode =
  | "node_permission_mode_readonly"
  | "node_lifecycle_not_granted"
  | "node_delete_not_granted"
  | "node_lifecycle_department_required"
  | "node_lifecycle_scope_denied"
  | "cannot_delete_self"
  | "cannot_stop_self"
  | "cannot_delete_daemon_via_delete_node"
  | "cannot_delete_human_or_admin_node"
  | "cannot_delete_superior_node"
  | "node_create_rate_limited"
  | "node_privilege_escalation_denied";

export type LifecycleDenial = {
  ok: false;
  error: LifecycleGrantErrorCode;
  message: string;
  [k: string]: unknown;
};

export function nodeCreateHourlyLimit(): number {
  const raw = process.env.ANET_NODE_CREATE_HOURLY_LIMIT;
  if (raw === undefined || raw.trim() === "") return DEFAULT_NODE_CREATE_HOURLY_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000) return DEFAULT_NODE_CREATE_HOURLY_LIMIT;
  return n;
}

export function lifecycleDenied(
  error: LifecycleGrantErrorCode,
  message: string,
  extra: Record<string, unknown> = {},
): LifecycleDenial {
  return { ok: false, error, message, ...extra };
}

export function usernameById(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return db.get<{ username: string }>("SELECT username FROM users WHERE user_id = ?1", userId)?.username ?? null;
}

export type LifecycleCaller =
  | {
      kind: "human";
      userId: string | null;
      role: string | null;
    }
  | {
      kind: "node";
      tokenId: string | null;
      nodeId: string | null;
      alias: string | null;
      networkId: string;
      userId: string | null;
      permissionMode: NodePermissionMode;
      departmentId: string | null;
      tokenRole: string | null;
      delegatedFromNodeId: string | null;
      isNodeChild: boolean;
      /** 对非 node_child 的老节点保留兼容角色；node_child 恒为 'member'（绝不借用人类 admin/owner）。 */
      legacyHumanRole: string | null;
      hasLifecycleGrant: boolean;
      hasDeleteGrant: boolean;
    };

export function resolveLifecycleCaller(input: {
  callerTokenIsNetwork: boolean;
  callerTokenId: string | null | undefined;
  callerAlias: string | null | undefined;
  enforceUserId: string | null | undefined;
  networkId: string | null | undefined;
}): LifecycleCaller {
  const netId = input.networkId ?? null;
  const uid = input.enforceUserId ?? null;
  if (!input.callerTokenIsNetwork) {
    const role = uid && netId ? getUserNetworkRole(uid, netId) : null;
    return { kind: "human", userId: uid, role };
  }
  const effectiveNet = netId ?? "";
  const tokenRow = input.callerTokenId
    ? db.get<{ role: string | null; delegated_from_node_id: string | null; bound_node_id: string | null }>(
        "SELECT role, delegated_from_node_id, bound_node_id FROM api_tokens WHERE token_id = ?1",
        input.callerTokenId,
      )
    : undefined;
  const id = input.callerTokenId && effectiveNet ? nodeIdentity(input.callerTokenId, effectiveNet) : null;
  const nodeId = id?.nodeId ?? tokenRow?.bound_node_id ?? null;
  const nodeRow = nodeId
    ? db.get<{ alias: string | null; department_id: string | null; permission_mode: string | null }>(
        "SELECT alias, department_id, permission_mode FROM nodes WHERE node_id = ?1 AND network_id = ?2",
        nodeId, effectiveNet,
      )
    : undefined;
  const isNodeChild = tokenRow?.role === "node_child" || !!tokenRow?.delegated_from_node_id;
  const legacyHumanRole = getEffectiveNetworkRole({ userId: uid, isNodeChild }, effectiveNet);
  const hasLifecycleGrant = !!(nodeId && effectiveNet && hasAnyGrant(effectiveNet, nodeId, "node_lifecycle"));
  const hasDeleteGrant = !!(nodeId && effectiveNet && hasAnyGrant(effectiveNet, nodeId, "node_delete"));
  const rawMode = (id?.mode ?? nodeRow?.permission_mode ?? "normal") as NodePermissionMode;
  const permissionMode: NodePermissionMode = rawMode === "readonly" || rawMode === "restricted" ? rawMode : "normal";

  return {
    kind: "node",
    tokenId: input.callerTokenId ?? null,
    nodeId,
    alias: nodeRow?.alias ?? input.callerAlias ?? id?.aliases?.[0] ?? null,
    networkId: effectiveNet,
    userId: uid,
    permissionMode,
    departmentId: nodeRow?.department_id ?? null,
    tokenRole: tokenRow?.role ?? null,
    delegatedFromNodeId: tokenRow?.delegated_from_node_id ?? null,
    isNodeChild,
    legacyHumanRole,
    hasLifecycleGrant,
    hasDeleteGrant,
  };
}

export type DelegatedGrantContext = {
  actorNodeId: string;
  actorAlias: string | null;
  grantedByUserId: string | null;
  grantedByUsername: string | null;
  grantCapability: "node_lifecycle" | "node_delete";
  grantScopeKind: GrantScopeKind;
  grantScopeId: string;
  childPermissionMode: NodePermissionMode;
};

export type AuthorizeCreateResult =
  | { ok: true; mode: "human" }
  | { ok: true; mode: "legacy_admin_node" }
  | { ok: true; mode: "delegated_node"; delegated: DelegatedGrantContext }
  | LifecycleDenial;

export function authorizeDelegatedCreateOrClone(input: {
  caller: LifecycleCaller;
  networkId: string;
  requestedDepartmentId: string | null;
  runtime?: string | null;
  envRefs?: readonly unknown[] | null;
  isClone?: boolean;
  copySecrets?: boolean;
}): AuthorizeCreateResult {
  const { caller, networkId } = input;
  if (caller.kind === "human") return { ok: true, mode: "human" };

  // 只加不减兼容：非 node_child、从未启用 #5975 授权的既有 admin/owner 节点走原路径。
  if (
    !caller.isNodeChild
    && !caller.hasLifecycleGrant
    && !caller.hasDeleteGrant
    && (caller.legacyHumanRole === "admin" || caller.legacyHumanRole === "owner")
  ) {
    // #5976 Phase 1 (log-only): record legacy role='child' tokens relying on inherited creator admin/owner role.
    observeLegacyChildInheritedUsage({
      tokenId: caller.tokenId,
      nodeId: caller.nodeId,
      networkId,
      surface: "mcp",
      action: input.isClone ? "clone_node" : "create_node",
      inheritedRole: caller.legacyHumanRole,
      suggestedCapability: "node_lifecycle",
      targetScope: { kind: "department", departmentId: input.requestedDepartmentId },
      permissionMode: caller.permissionMode,
    });
    return { ok: true, mode: "legacy_admin_node" };
  }

  if (caller.permissionMode === "readonly") {
    return lifecycleDenied(
      "node_permission_mode_readonly",
      "这个节点当前是只读模式，不能执行创建、启停或删除操作，请管理员先在 节点详情 → 权限 里切回「正常」模式。",
    );
  }

  if (!caller.nodeId) {
    return lifecycleDenied(
      "node_lifecycle_not_granted",
      "这个节点尚未完成节点身份绑定且没有创建与启停节点权限，请管理员在 节点详情 → 权限 里打开「允许创建与启停节点」。",
    );
  }

  const allLifecycleGrants = listNodeGrantsForCapability(networkId, caller.nodeId, "node_lifecycle");
  if (allLifecycleGrants.length === 0) {
    return lifecycleDenied(
      "node_lifecycle_not_granted",
      "这个节点没有创建与启停节点权限，请管理员在 节点详情 → 权限 里打开「允许创建与启停节点」。",
    );
  }

  // 红线 ①：防提权（禁止节点注入保险库密钥、克隆密钥、创建 host_supervisor）
  if (Array.isArray(input.envRefs) && input.envRefs.length > 0) {
    return lifecycleDenied(
      "node_privilege_escalation_denied",
      "节点创建子节点时不能注入保险库密钥（env_refs），请去掉 env_refs 后重试，或由管理员亲自创建并单独授权密钥。",
      { reason: "env_refs_forbidden_for_node" },
    );
  }
  if (input.isClone && input.copySecrets === true) {
    return lifecycleDenied(
      "node_privilege_escalation_denied",
      "节点克隆子节点时不能复制密钥（copy_secrets），请将 copy_secrets 设为 false 后重试，或由管理员亲自操作。",
      { reason: "copy_secrets_forbidden_for_node" },
    );
  }
  if (input.runtime === "host_supervisor") {
    return lifecycleDenied(
      "node_privilege_escalation_denied",
      "节点不能创建宿主机监管节点（host_supervisor），请改选普通运行时，或由管理员在宿主机直接配置。",
      { reason: "host_supervisor_forbidden_for_node" },
    );
  }

  const matched = findEffectiveNodeGrant(
    networkId,
    caller.nodeId,
    "node_lifecycle",
    { kind: "department", departmentId: input.requestedDepartmentId },
    caller.permissionMode,
  );
  if (!matched || matched.level !== "edit") {
    const hasDeptGrant = allLifecycleGrants.some((g) => g.scope_kind === "department" && g.level === "edit");
    const hasNetGrant = allLifecycleGrants.some((g) => g.scope_kind === "network" && g.level === "edit");
    if (!hasNetGrant && hasDeptGrant && !input.requestedDepartmentId) {
      return lifecycleDenied(
        "node_lifecycle_department_required",
        "当前节点仅获得部门范围的创建授权，调用 create_node 时必须指定授权部门内的 department_id，或请管理员在 节点详情 → 权限 里授予整网范围。",
      );
    }
    if (!hasNetGrant && !hasDeptGrant) {
      return lifecycleDenied(
        "node_lifecycle_scope_denied",
        "当前节点的创建与启停授权仅针对单个既有节点，不能用于新建节点，请管理员在 节点详情 → 权限 里授予部门或整网范围。",
      );
    }
    return lifecycleDenied(
      "node_lifecycle_scope_denied",
      "目标部门超出这个节点的创建授权范围，请改选授权部门内的 department_id，或请管理员在 节点详情 → 权限 里扩大授权范围。",
      { department_id: input.requestedDepartmentId },
    );
  }

  const childPermissionMode: NodePermissionMode = caller.permissionMode === "restricted" ? "restricted" : "normal";
  return {
    ok: true,
    mode: "delegated_node",
    delegated: {
      actorNodeId: caller.nodeId,
      actorAlias: caller.alias,
      grantedByUserId: matched.granted_by,
      grantedByUsername: usernameById(matched.granted_by),
      grantCapability: "node_lifecycle",
      grantScopeKind: matched.scope_kind,
      grantScopeId: matched.scope_id,
      childPermissionMode,
    },
  };
}

/**
 * 红线 ③：每小时创建数量上限（默认 10，支持 ANET_NODE_CREATE_HOURLY_LIMIT）。
 * 依赖索引 idx_ncr_creator_node_created(created_by_node_id, created_at)，需在创建事务内调用以防并发超发。
 */
export function checkNodeCreateHourlyRateLimit(
  actorNodeId: string,
  nowMs = Date.now(),
): { ok: true; used: number; limit: number } | LifecycleDenial {
  const limit = nodeCreateHourlyLimit();
  const windowStart = nowMs - NODE_CREATE_HOURLY_WINDOW_MS;
  const row = db.get<{ cnt: number | string; oldest_at: number | string | null }>(
    `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest_at
       FROM node_create_requests
      WHERE created_by_node_id = ?1
        AND created_at >= ?2
        AND status IN ('pending', 'delivered', 'succeeded')`,
    actorNodeId, windowStart,
  );
  const used = Number(row?.cnt ?? 0);
  if (used >= limit) {
    const oldestNum = row?.oldest_at !== null && row?.oldest_at !== undefined ? Number(row.oldest_at) : NaN;
    const oldest = Number.isFinite(oldestNum) ? oldestNum : nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + NODE_CREATE_HOURLY_WINDOW_MS - nowMs) / 1000));
    const retryMins = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return lifecycleDenied(
      "node_create_rate_limited",
      `这个节点 1 小时内已经建了 ${used} 个节点，上限是 ${limit} 个，请 ${retryMins} 分钟后再试，或者让管理员调高 ANET_NODE_CREATE_HOURLY_LIMIT。`,
      { limit, used, window_seconds: 3600, retry_after_seconds: retryAfterSeconds, retry_after_minutes: retryMins },
    );
  }
  return { ok: true, used, limit };
}

export type AuthorizeTargetOpResult =
  | { ok: true; mode: "human" }
  | { ok: true; mode: "legacy_node" }
  | { ok: true; mode: "delegated_node"; delegated: DelegatedGrantContext }
  | LifecycleDenial;

export function authorizeDelegatedStartStopRestart(input: {
  caller: LifecycleCaller;
  networkId: string;
  operation: "start" | "stop" | "restart";
  target: {
    node_id: string;
    department_id: string | null;
    created_by_node_id: string | null;
  };
}): AuthorizeTargetOpResult {
  const { caller, networkId, operation, target } = input;
  if (caller.kind === "human") return { ok: true, mode: "human" };

  // 只加不减兼容：非 node_child、未启用 #5975 授权的既有节点操作老节点保持原行为。
  if (
    !caller.isNodeChild
    && !caller.hasLifecycleGrant
    && !caller.hasDeleteGrant
    && !target.created_by_node_id
  ) {
    return { ok: true, mode: "legacy_node" };
  }

  if (caller.permissionMode === "readonly") {
    return lifecycleDenied(
      "node_permission_mode_readonly",
      "这个节点当前是只读模式，不能执行创建、启停或删除操作，请管理员先在 节点详情 → 权限 里切回「正常」模式。",
    );
  }

  if (!caller.nodeId) {
    return lifecycleDenied(
      "node_lifecycle_not_granted",
      "这个节点没有创建与启停节点权限，请管理员在 节点详情 → 权限 里打开「允许创建与启停节点」。",
    );
  }

  if (operation === "stop" && target.node_id === caller.nodeId) {
    return lifecycleDenied(
      "cannot_stop_self",
      "节点不能停止自己，请由管理员或其他有权限的节点操作。",
    );
  }

  const allGrants = listNodeGrantsForCapability(networkId, caller.nodeId, "node_lifecycle");
  if (allGrants.length === 0) {
    return lifecycleDenied(
      "node_lifecycle_not_granted",
      "这个节点没有创建与启停节点权限，请管理员在 节点详情 → 权限 里打开「允许创建与启停节点」。",
    );
  }

  const matched = findEffectiveNodeGrant(
    networkId,
    caller.nodeId,
    "node_lifecycle",
    { kind: "node", nodeId: target.node_id, departmentId: target.department_id },
    caller.permissionMode,
  );
  if (!matched || matched.level !== "edit") {
    return lifecycleDenied(
      "node_lifecycle_scope_denied",
      "目标节点超出这个节点的启停授权范围，请确认目标节点归属，或请管理员在 节点详情 → 权限 里扩大授权范围。",
      { target_node_id: target.node_id },
    );
  }

  return {
    ok: true,
    mode: "delegated_node",
    delegated: {
      actorNodeId: caller.nodeId,
      actorAlias: caller.alias,
      grantedByUserId: matched.granted_by,
      grantedByUsername: usernameById(matched.granted_by),
      grantCapability: "node_lifecycle",
      grantScopeKind: matched.scope_kind,
      grantScopeId: matched.scope_id,
      childPermissionMode: caller.permissionMode === "restricted" ? "restricted" : "normal",
    },
  };
}

/**
 * 判断 targetNodeId 是否是 callerNodeId 的「上级 / 祖先 / 授权管理节点」：
 *   1) 沿 nodes.created_by_node_id 主键回溯祖先链（最多 16 跳，防环）；
 *   2) targetNodeId 是 caller 的宿主机监管 daemon；
 *   3) targetNodeId 持有覆盖 callerNodeId 的 node_lifecycle / node_delete 授权（走 idx_node_grants_net_cap）。
 */
export function isSuperiorNode(
  networkId: string,
  callerNodeId: string,
  targetNodeId: string,
  callerDepartmentId: string | null,
): boolean {
  // 1. 沿 created_by_node_id 主键回溯祖先链（每跳均为 PK 查找 nodes(node_id)）
  const visited = new Set<string>([callerNodeId]);
  let curId: string | null = callerNodeId;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && curId; hop++) {
    const parent: string | null = db.get<{ created_by_node_id: string | null }>(
      "SELECT created_by_node_id FROM nodes WHERE node_id = ?1 AND network_id = ?2",
      curId, networkId,
    )?.created_by_node_id ?? null;
    if (!parent) break;
    if (parent === targetNodeId) return true;
    if (visited.has(parent)) break;
    visited.add(parent);
    curId = parent;
  }

  // 2. target 是调用者的权威宿主机 daemon
  const callerDaemon = resolveManagedDaemon(callerNodeId);
  if (callerDaemon && callerDaemon === targetNodeId) return true;

  // 3. target 持有覆盖调用者的 node_lifecycle 或 node_delete 授权（走 idx_node_grants_net_cap）
  const targetGrants = db.all<{ scope_kind: GrantScopeKind; scope_id: string; level: string }>(
    `SELECT scope_kind, scope_id, level
       FROM node_grants
      WHERE network_id = ?1
        AND capability IN ('node_lifecycle', 'node_delete')
        AND node_id = ?2`,
    networkId, targetNodeId,
  );
  for (const g of targetGrants) {
    if (g.level !== "edit") continue;
    if (g.scope_kind === "network") return true;
    if (g.scope_kind === "node" && g.scope_id === callerNodeId) return true;
    if (g.scope_kind === "department" && callerDepartmentId && departmentSubtree(networkId, g.scope_id).has(callerDepartmentId)) {
      return true;
    }
  }
  return false;
}

export function authorizeDelegatedDelete(input: {
  caller: LifecycleCaller;
  networkId: string;
  target: {
    node_id: string;
    alias: string;
    department_id: string | null;
    owner_user_id: string | null;
    created_by_node_id: string | null;
    isDaemon: boolean;
  };
}): AuthorizeTargetOpResult {
  const { caller, networkId, target } = input;
  if (caller.kind === "human") return { ok: true, mode: "human" };

  // 只加不减兼容：非 node_child、从未启用 #5975 授权的既有 admin/owner 节点删老节点保持原行为。
  if (
    !caller.isNodeChild
    && !caller.hasLifecycleGrant
    && !caller.hasDeleteGrant
    && !target.created_by_node_id
    && (caller.legacyHumanRole === "admin" || caller.legacyHumanRole === "owner")
  ) {
    // #5976 Phase 1 (log-only): record legacy role='child' tokens relying on inherited creator admin/owner role.
    observeLegacyChildInheritedUsage({
      tokenId: caller.tokenId,
      nodeId: caller.nodeId,
      networkId,
      surface: "mcp",
      action: "delete_node",
      inheritedRole: caller.legacyHumanRole,
      suggestedCapability: "node_delete",
      targetScope: { kind: "node", nodeId: target.node_id, departmentId: target.department_id },
      permissionMode: caller.permissionMode,
    });
    return { ok: true, mode: "legacy_node" };
  }

  if (caller.permissionMode === "readonly") {
    return lifecycleDenied(
      "node_permission_mode_readonly",
      "这个节点当前是只读模式，不能执行创建、启停或删除操作，请管理员先在 节点详情 → 权限 里切回「正常」模式。",
    );
  }

  if (!caller.nodeId) {
    return lifecycleDenied(
      "node_delete_not_granted",
      "这个节点没有删除权限，请管理员在 节点详情 → 权限 里打开「允许删除节点」。",
    );
  }

  const allDeleteGrants = listNodeGrantsForCapability(networkId, caller.nodeId, "node_delete");
  if (allDeleteGrants.length === 0) {
    return lifecycleDenied(
      "node_delete_not_granted",
      "这个节点没有删除权限，请管理员在 节点详情 → 权限 里打开「允许删除节点」。",
    );
  }

  // 红线 ②（1）：绝不能删自己
  if (target.node_id === caller.nodeId) {
    return lifecycleDenied(
      "cannot_delete_self",
      "节点不能删除自己，请由管理员或其他有权限的节点操作。",
      { target_node_id: target.node_id },
    );
  }

  // 红线 ②（2）：绝不能删 daemon / host_supervisor
  if (target.isDaemon) {
    return lifecycleDenied(
      "cannot_delete_daemon_via_delete_node",
      "节点不能通过 delete_node 删除宿主机监管进程（daemon），请由管理员使用专门的删除宿主机流程。",
      { target_node_id: target.node_id },
    );
  }

  // 红线 ②（3）：最严口径（ANet负责人拍板）— 绝不能删任何人类/admin 节点，只能删节点创建的受管子节点
  if (target.owner_user_id !== null || target.created_by_node_id === null) {
    return lifecycleDenied(
      "cannot_delete_human_or_admin_node",
      "节点不能删除由管理员或人类创建的节点（仅可删除授权范围内由节点创建的受管子节点），请由管理员亲自删除。",
      { target_node_id: target.node_id, target_alias: target.alias },
    );
  }

  // 红线 ②（4）：绝不能删上级 / 祖先 / 授权链节点
  if (isSuperiorNode(networkId, caller.nodeId, target.node_id, caller.departmentId)) {
    return lifecycleDenied(
      "cannot_delete_superior_node",
      "节点不能删除创建自己的上级节点或对其拥有管理授权的上级节点，请由管理员操作。",
      { target_node_id: target.node_id, target_alias: target.alias },
    );
  }

  // 红线 ②（5）：目标必须在 node_delete 授权范围内
  const matched = findEffectiveNodeGrant(
    networkId,
    caller.nodeId,
    "node_delete",
    { kind: "node", nodeId: target.node_id, departmentId: target.department_id },
    caller.permissionMode,
  );
  if (!matched || matched.level !== "edit") {
    return lifecycleDenied(
      "node_lifecycle_scope_denied",
      "目标节点超出这个节点的删除授权范围，请确认目标节点归属，或请管理员在 节点详情 → 权限 里扩大授权范围。",
      { target_node_id: target.node_id, target_alias: target.alias },
    );
  }

  return {
    ok: true,
    mode: "delegated_node",
    delegated: {
      actorNodeId: caller.nodeId,
      actorAlias: caller.alias,
      grantedByUserId: matched.granted_by,
      grantedByUsername: usernameById(matched.granted_by),
      grantCapability: "node_delete",
      grantScopeKind: matched.scope_kind,
      grantScopeId: matched.scope_id,
      childPermissionMode: caller.permissionMode === "restricted" ? "restricted" : "normal",
    },
  };
}

/**
 * 补充要求 1（防孤儿）：当创建者节点被删除时，所有 created_by_node_id = deletedNodeId 且
 * owner_user_id IS NULL 的受管子节点自动归属到网络 owner（回退网络 admin → 原授权人），
 * 保留 created_by_node_id / created_by_node_alias 历史血缘，并写审计日志。
 * 需在删除节点的同一个 DB 事务内调用。
 */
export function adoptOrphanChildrenOfDeletedNode(
  deletedNodeId: string,
  networkId: string | null | undefined,
): { adopted: number; newOwnerUserId: string | null; childNodeIds: string[] } {
  if (!deletedNodeId || !networkId) return { adopted: 0, newOwnerUserId: null, childNodeIds: [] };
  const children = db.all<{ node_id: string; alias: string | null; created_by_grant_by: string | null }>(
    `SELECT node_id, alias, created_by_grant_by
       FROM nodes
      WHERE created_by_node_id = ?1
        AND network_id = ?2
        AND owner_user_id IS NULL`,
    deletedNodeId, networkId,
  );
  if (children.length === 0) return { adopted: 0, newOwnerUserId: null, childNodeIds: [] };

  const fallbackOwner =
    db.get<{ owner_id: string | null }>("SELECT owner_id FROM networks WHERE network_id = ?1", networkId)?.owner_id
    ?? db.get<{ user_id: string }>(
      "SELECT user_id FROM network_members WHERE network_id = ?1 AND role = 'owner' ORDER BY joined_at ASC LIMIT 1",
      networkId,
    )?.user_id
    ?? db.get<{ user_id: string }>(
      "SELECT user_id FROM network_members WHERE network_id = ?1 AND role = 'admin' ORDER BY joined_at ASC LIMIT 1",
      networkId,
    )?.user_id
    ?? null;

  const adoptedIds: string[] = [];
  for (const child of children) {
    const newOwner = fallbackOwner ?? child.created_by_grant_by;
    if (!newOwner) continue;
    db.run(
      "UPDATE nodes SET owner_user_id = ?1, updated_at = datetime('now') WHERE node_id = ?2 AND network_id = ?3 AND owner_user_id IS NULL",
      [newOwner, child.node_id, networkId],
    );
    adoptedIds.push(child.node_id);
  }

  if (adoptedIds.length > 0) {
    const ownerName = usernameById(fallbackOwner);
    db.run(
      `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, ip, network_id)
       VALUES (?1, ?2, 'node_orphan_children_adopted', 'node', ?3, ?4, NULL, ?5)`,
      [
        fallbackOwner,
        ownerName,
        deletedNodeId,
        JSON.stringify({
          deleted_creator_node_id: deletedNodeId,
          adopted_child_node_ids: adoptedIds,
          new_owner_user_id: fallbackOwner,
          new_owner_username: ownerName,
        }),
        networkId,
      ],
    );
  }
  return { adopted: adoptedIds.length, newOwnerUserId: fallbackOwner, childNodeIds: adoptedIds };
}

/**
 * 红线 ④：节点代理建/启/停/删审计落库（写进 audit_log，含谁授权的、哪个节点做的、做了什么、结果/拒绝原因）。
 */
export function auditDelegatedLifecycle(input: {
  action: DelegatedLifecycleAuditAction;
  networkId: string;
  actorNodeId: string | null;
  actorAlias: string | null;
  grantedByUserId: string | null;
  grantedByUsername?: string | null;
  grantCapability: GrantCapability;
  grantScopeKind?: GrantScopeKind | null;
  grantScopeId?: string | null;
  operation: "create" | "clone" | "start" | "stop" | "restart" | "delete";
  targetId: string | null;
  targetAlias?: string | null;
  daemonNodeId?: string | null;
  departmentId?: string | null;
  requestId?: string | null;
  outcome: "dispatched" | "denied";
  reason?: string | null;
  strict?: boolean;
}): void {
  const grantorName = input.grantedByUsername ?? usernameById(input.grantedByUserId);
  const detail = JSON.stringify({
    actor_node_id: input.actorNodeId,
    actor_alias: input.actorAlias,
    granted_by_user_id: input.grantedByUserId,
    granted_by_username: grantorName,
    grant_capability: input.grantCapability,
    grant_scope_kind: input.grantScopeKind ?? null,
    grant_scope_id: input.grantScopeId ?? null,
    operation: input.operation,
    target_node_id: input.targetId,
    target_alias: input.targetAlias ?? null,
    daemon_node_id: input.daemonNodeId ?? null,
    department_id: input.departmentId ?? null,
    request_id: input.requestId ?? null,
    outcome: input.outcome,
    ...(input.reason ? { reason: input.reason } : {}),
  });
  const write = () => {
    db.run(
      `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, ip, network_id)
       VALUES (?1, ?2, ?3, 'node', ?4, ?5, NULL, ?6)`,
      [
        input.grantedByUserId,
        grantorName,
        input.action,
        input.targetId ?? input.requestId ?? input.actorNodeId ?? "",
        detail,
        input.networkId,
      ],
    );
  };
  if (input.strict) {
    write();
  } else {
    try { write(); } catch (e: any) {
      console.warn(`[commhub] delegated lifecycle audit failed (${input.action}): ${e?.message || e}`);
    }
  }
}

export type LifecycleAuditRecord = {
  id: number;
  action: string;
  target_id: string | null;
  created_at: string;
  actor_node_id: string | null;
  actor_alias: string | null;
  granted_by_user_id: string | null;
  granted_by_username: string | null;
  grant_capability: string | null;
  grant_scope_kind: string | null;
  grant_scope_id: string | null;
  operation: string | null;
  target_node_id: string | null;
  target_alias: string | null;
  daemon_node_id: string | null;
  department_id: string | null;
  request_id: string | null;
  outcome: string | null;
  reason: string | null;
};

/**
 * 供人类在界面（节点详情 → 权限 / 事件日志）查看某节点或某网络的代理建删审计记录。
 * 走索引 idx_audit_net_action_created(network_id, action, created_at DESC)。
 */
export function listNodeLifecycleAudit(input: {
  networkId: string;
  nodeId?: string | null;
  limit?: number;
  allowedDepartments?: ReadonlySet<string> | null;
}): LifecycleAuditRecord[] {
  const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
  const actionsPh = DELEGATED_LIFECYCLE_AUDIT_ACTIONS.map((_, i) => `?${i + 2}`).join(", ");
  // Fetch bounded batch using idx_audit_net_action_created; post-filter by nodeId / dept when scoped.
  const fetchLimit = input.nodeId || input.allowedDepartments ? Math.min(500, limit * 5) : limit;
  const rows = db.all<{ id: number; action: string; target_id: string | null; detail: string | null; created_at: string; user_id: string | null; username: string | null }>(
    `SELECT id, action, target_id, detail, created_at, user_id, username
       FROM audit_log
      WHERE network_id = ?1
        AND action IN (${actionsPh})
      ORDER BY created_at DESC, id DESC
      LIMIT ?${DELEGATED_LIFECYCLE_AUDIT_ACTIONS.length + 2}`,
    input.networkId,
    ...DELEGATED_LIFECYCLE_AUDIT_ACTIONS,
    fetchLimit,
  );
  const out: LifecycleAuditRecord[] = [];
  for (const r of rows) {
    let d: Record<string, any> = {};
    if (r.detail) {
      try { d = JSON.parse(r.detail); } catch { d = {}; }
    }
    const actorNodeId = typeof d.actor_node_id === "string" ? d.actor_node_id : null;
    const targetNodeId = typeof d.target_node_id === "string" ? d.target_node_id : (r.target_id ?? null);
    const deptId = typeof d.department_id === "string" ? d.department_id : null;
    if (input.nodeId && actorNodeId !== input.nodeId && targetNodeId !== input.nodeId && d.deleted_creator_node_id !== input.nodeId) {
      continue;
    }
    if (input.allowedDepartments && (!deptId || !input.allowedDepartments.has(deptId))) {
      continue;
    }
    out.push({
      id: Number(r.id),
      action: r.action,
      target_id: r.target_id,
      created_at: r.created_at,
      actor_node_id: actorNodeId,
      actor_alias: typeof d.actor_alias === "string" ? d.actor_alias : null,
      granted_by_user_id: typeof d.granted_by_user_id === "string" ? d.granted_by_user_id : r.user_id,
      granted_by_username: typeof d.granted_by_username === "string" ? d.granted_by_username : r.username,
      grant_capability: typeof d.grant_capability === "string" ? d.grant_capability : null,
      grant_scope_kind: typeof d.grant_scope_kind === "string" ? d.grant_scope_kind : null,
      grant_scope_id: typeof d.grant_scope_id === "string" ? d.grant_scope_id : null,
      operation: typeof d.operation === "string" ? d.operation : null,
      target_node_id: targetNodeId,
      target_alias: typeof d.target_alias === "string" ? d.target_alias : null,
      daemon_node_id: typeof d.daemon_node_id === "string" ? d.daemon_node_id : null,
      department_id: deptId,
      request_id: typeof d.request_id === "string" ? d.request_id : null,
      outcome: typeof d.outcome === "string" ? d.outcome : null,
      reason: typeof d.reason === "string" ? d.reason : null,
    });
    if (out.length >= limit) break;
  }
  return out;
}
