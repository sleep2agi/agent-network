// Short-lived management lane, not task/message text and not a secret archive.
import { randomUUID } from 'node:crypto';
import { db } from './db';
import { getUserNetworkRole } from './auth';
import { providerScanTargets } from './daemon-provider-snapshots';
import { validScopedSecretKey } from './shared/scoped-secret-contract';
import { observeSecretWrite, transportOf } from './env-transport-gate.js';
import { secretTransportVerdict } from './env-transport-policy.js';
import { vaultGet, VaultError } from './vault';
import { canUserManageNode, hasManageNodesEditGrant, userManageScope } from './user-grants.js';
export const SECRET_ACTIVATION_STATES = ['next_start', 'hot_applied', 'hot_pending_idle', 'shadowed'] as const;
export type SecretActivation = (typeof SECRET_ACTIVATION_STATES)[number];
const isValidSecretActivation = (v: unknown): v is SecretActivation =>
  typeof v === 'string' && (SECRET_ACTIVATION_STATES as readonly string[]).includes(v);

type Human = { userId?: string | null; isNode: boolean; networkId: string | null };
type Daemon = { ok: false; error: string } | { ok: true; networkId: string; daemonNodeId: string; daemonAlias: string };
type Request = { request_id: string; network_id: string; daemon_node_id: string | null; node_id: string | null;
  requested_by?: string | null;
  action: 'list' | 'put' | 'delete' | 'reload'; key?: string; value?: string; revision?: number;
  status: 'pending' | 'succeeded' | 'failed' | 'expired'; expires_at: number; snapshot?: any; error?: string };
const requests = new Map<string, Request>();
const denied = (error: string) => ({ ok: false as const, error });
function authorizeAdmin(h: Human) {
  return h.isNode || !h.userId ? denied('user_token_required') : !h.networkId
    || !['owner','admin'].includes(getUserNetworkRole(h.userId, h.networkId) ?? '') ? denied('secret_admin_required') : null;
}

type NodeAuthRow = { owner_user_id: string | null; department_id: string | null; lifecycle_state: string | null };
function loadNodeAuthRow(networkId: string, nodeId: string): NodeAuthRow | null {
  return db.get<NodeAuthRow>(
    'SELECT owner_user_id, department_id, lifecycle_state FROM nodes WHERE network_id=?1 AND node_id=?2',
    networkId, nodeId,
  ) ?? null;
}

/**
 * #7043 — 独立节点私有密钥通道（`node_secret_*` / `nsk_*` / 节点待填举手列表）精细鉴权：
 *   1. 节点令牌或无 userId ⇒ `user_token_required`；
 *   2. 非该网络有效成员 ⇒ `secret_admin_required`；
 *   3. 网络 `owner` ⇒ 放行（含 `from_vault`）；
 *   4. 网络 `admin` ⇒ 默认放行（含 `from_vault`），若被 `user_grants` 收窄到部门范围则校验目标节点归属该部门子树；
 *   5. `from_vault: true` 严格仅限网络 `owner`/`admin`，其余成员一律 `secret_admin_required`；
 *   6. 目标节点主人（`nodes.owner_user_id === h.userId`）或对目标节点拥有 `manage_nodes:edit` 授权的有效成员 ⇒ 放行。
 */
export function authorizeNodeSecretAccess(
  h: Human,
  nodeId: string,
  opts?: { fromVault?: boolean },
): { ok: false; error: string } | null {
  if (h.isNode || !h.userId) return denied('user_token_required');
  if (!h.networkId) return denied('secret_admin_required');
  const role = getUserNetworkRole(h.userId, h.networkId);
  if (!role) return denied('secret_admin_required');

  if (role === 'owner') return null;

  const node = loadNodeAuthRow(h.networkId, nodeId);

  if (role === 'admin') {
    const scope = userManageScope(h.networkId, h.userId);
    if (scope.kind === 'global' || scope.deptIds.size === 0) return null;
    if (node && node.lifecycle_state !== 'deleted' && canUserManageNode(scope, node.department_id ?? null)) {
      return null;
    }
    return denied('secret_admin_required');
  }

  if (opts?.fromVault) return denied('secret_admin_required');
  if (!node || node.lifecycle_state === 'deleted') return denied('secret_admin_required');
  if (node.owner_user_id && node.owner_user_id === h.userId) return null;
  if (hasManageNodesEditGrant(h.networkId, h.userId, node.department_id ?? null)) return null;
  return denied('secret_admin_required');
}
function daemonSupported(network: string, daemon: string) {
  const row = db.get<{ config_snapshot: string }>('SELECT config_snapshot FROM nodes WHERE network_id=?1 AND node_id=?2', network, daemon);
  try { const s = JSON.parse(row?.config_snapshot ?? '{}'); return s.role === 'host_supervisor' && s.scoped_secrets_capable === true; } catch { return false; }
}
function expire() {
  for (const [id,r] of requests) {
    if (r.expires_at < Date.now() && r.status === 'pending') { r.status = 'expired'; delete r.value; }
    if (r.expires_at + 600_000 < Date.now()) requests.delete(id);
  }
}
const timer = setInterval(expire, 10_000); timer.unref();
function nodeSupported(network: string, node: string) {
  const row = db.get<{ config_snapshot: string }>('SELECT config_snapshot FROM nodes WHERE network_id=?1 AND node_id=?2', network, node);
  try { return JSON.parse(row?.config_snapshot ?? '{}').node_secrets_capable === true; } catch { return false; }
}
// Independent node lane: no supervisor lookup, binding, or Daemon credential.
//
// `fromVault`（2026-11-01，#3148）—— **把保险库里的值直接推给这个节点**，调用方不必再持有明文。
//
// 背景：RFC-028 的保险库是「只进不出」——`list_network_secrets` 只回键名，没有任何取值接口。
// 这是对的：给 agent 一个读口，等于把整个网络的密钥变成任何一次 prompt 注入都能 dump 的东西。
// 但它带来一个真实的死结（admin 2026-11-01 在客户端里撞到）：
//
//     密钥已经在保险库里了，可**没有任何路径**把它送到真正要用的那个进程；
//     于是人只能把明文再复制一遍，或者干脆写进工作区文件 —— 两条都比保险库更差。
//
// 所以这里补的是**流向**而不是**读权**：值从保险库直接写进目标节点的那次请求，
// 调用方（必须是 owner/admin）只提供键名。读侧仍然拿不到任何明文：
//   · getScopedSecrets 只回 status/snapshot/error
//   · 节点 ack 回来的 snapshot 里只有 {key, source}，没有值
/** Resolve a write-only Vault secret for one-way put injection (supports optional alias mapping vaultKey -> key). */
function resolveVaultPutValue(
  networkId: string,
  action: Request['action'],
  key: string | undefined,
  value: string | undefined,
  fromVault: boolean | undefined,
  vaultKey: string | undefined,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (!fromVault) {
    if (vaultKey !== undefined) return denied('invalid_secret_input');
    return { ok: true, value };
  }
  if (action !== 'put') return denied('invalid_secret_input');
  if (value !== undefined) return denied('invalid_secret_input');
  if (!validScopedSecretKey(key)) return denied('invalid_secret_input');
  const sourceKey = vaultKey ?? key!;
  if (!validScopedSecretKey(sourceKey)) return denied('invalid_secret_input');
  try {
    const resolved = vaultGet(networkId, sourceKey);
    if (typeof resolved !== 'string' || !resolved) return denied('vault_key_missing');
    return { ok: true, value: resolved };
  } catch (e) {
    if (e instanceof VaultError) return denied(e.code);
    throw e;
  }
}

export function requestNodeSecrets(h: Human, node: string, action: Request['action'], key?: string, value?: string, revision?: number, fromVault?: boolean, vaultKey?: string) {
  const refusal = authorizeNodeSecretAccess(h, node, { fromVault: fromVault === true }); if (refusal) return refusal;
  if (!nodeSupported(h.networkId!, node)) return denied('node_secrets_upgrade_required');
  const resolved = resolveVaultPutValue(h.networkId!, action, key, value, fromVault, vaultKey);
  if (!resolved.ok) return resolved;
  value = resolved.value;
  if (action === 'reload') {
    if (value !== undefined || (key !== undefined && !validScopedSecretKey(key))) return denied('invalid_secret_input');
  } else if (action !== 'list' && (!validScopedSecretKey(key) || !Number.isSafeInteger(revision) || revision! < 0
    || (action === 'put' && (typeof value !== 'string' || !value || Buffer.byteLength(value) > 8192 || value.includes('\0'))))) return denied('invalid_secret_input');
  expire();
  // #1510 — transport gate (log-only by default). A `put` carries the secret, so
  // that is the only action worth observing; delete/list/reload leak nothing.
  if (action === 'put') {
    const transport = transportOf(h.networkId!, node);
    const verdict = secretTransportVerdict(transport);
    if (verdict) return denied(verdict);
    // 记录的是**来源**，不是值：from_vault 的注入要能从审计里区分出来。
    observeSecretWrite(h.networkId!, node, `node_secret_${action}${fromVault ? '_from_vault' : ''}`);
  }
  if ([...requests.values()].some(r => r.network_id === h.networkId && r.daemon_node_id === null && r.node_id === node && r.status === 'pending')) return denied('secret_store_busy');
  if (requests.size >= 1000) return denied('secret_queue_busy');
  const r: Request = { request_id: `nsk_${randomUUID()}`, network_id: h.networkId!, daemon_node_id: null,
    node_id: node, requested_by: h.userId!, action,
    ...(action === 'list' ? {} : action === 'reload' ? (key ? { key } : {}) : { key, revision, ...(action === 'put' ? { value } : {}) }),
    expires_at: Date.now() + 120_000, status: 'pending' };
  requests.set(r.request_id, r);
  return { ok: true as const, request_id: r.request_id, status: r.status, expires_at: r.expires_at };
}
export function pullNodeSecrets(d: Daemon) {
  if (!d.ok || !nodeSupported(d.networkId, d.daemonNodeId)) return denied('caller_not_a_secret_node');
  expire();
  return { ok: true, requests: [...requests.values()].filter(r => r.network_id === d.networkId && r.daemon_node_id === null
    && r.node_id === d.daemonNodeId && r.status === 'pending').map(({ status, snapshot, error, ...input }) => input) };
}
export function ackNodeSecrets(d: Daemon, id: string, snapshot: any, failed = false) {
  if (!d.ok || !nodeSupported(d.networkId, d.daemonNodeId)) return denied('caller_not_a_secret_node');
  expire(); const r = requests.get(id);
  if (!r || r.network_id !== d.networkId || r.daemon_node_id !== null || r.node_id !== d.daemonNodeId) return denied('request_not_found');
  if (r.status !== 'pending') return { ok: r.status === 'succeeded' || r.status === 'failed', status: r.status };
  if (!failed) {
    if (!snapshot || Object.keys(snapshot).some(k => !['network_id','daemon_node_id','node_id','revision','activation','keys'].includes(k))
      || snapshot.network_id !== r.network_id || snapshot.daemon_node_id !== null || snapshot.node_id !== r.node_id
      || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !isValidSecretActivation(snapshot.activation)
      || !Array.isArray(snapshot.keys) || snapshot.keys.length > 128 || new Set(snapshot.keys.map((x:any)=>x?.key)).size !== snapshot.keys.length
      || snapshot.keys.some((x:any)=>!x || Object.keys(x).some(k=>!['key','source'].includes(k)) || !validScopedSecretKey(x.key) || x.source !== 'node')
      || (r.action !== 'list' && r.action !== 'reload' && snapshot.revision !== r.revision! + 1)
      || (r.action === 'put' && !snapshot.keys.some((x:any)=>x.key === r.key))
      || (r.action === 'delete' && snapshot.keys.some((x:any)=>x.key === r.key))) return denied('invalid_secret_receipt');
    r.snapshot = snapshot;
  }
  r.status = failed ? 'failed' : 'succeeded'; if (failed) r.error = 'secret_operation_unavailable'; delete r.value;
  return { ok: true, status: r.status };
}
export function requestScopedSecrets(h: Human, daemon: string, node: string | null, action: Request['action'], key?: string, value?: string, revision?: number, fromVault?: boolean, vaultKey?: string) {
  const refusal = authorizeAdmin(h); if (refusal) return refusal;
  if (!daemonSupported(h.networkId!, daemon)) return denied('scoped_secrets_upgrade_required');
  if (node !== null && !providerScanTargets(h.networkId!, daemon).some(t => t.node_id === node)) return denied('secret_target_not_bound');
  const resolved = resolveVaultPutValue(h.networkId!, action, key, value, fromVault, vaultKey);
  if (!resolved.ok) return resolved;
  value = resolved.value;
  if (action !== 'list' && (!validScopedSecretKey(key)
    || !Number.isSafeInteger(revision) || revision! < 0 || (action === 'put' && (typeof value !== 'string' || !value || Buffer.byteLength(value) > 8192 || value.includes('\0'))))) return denied('invalid_secret_input');
  expire();
  // #1510 — same observation on the daemon lane (the daemon applies the value).
  if (action === 'put') {
    const transport = transportOf(h.networkId!, daemon);
    const verdict = secretTransportVerdict(transport);
    if (verdict) return denied(verdict);
    observeSecretWrite(h.networkId!, daemon, `secret_${action}${fromVault ? '_from_vault' : ''}`);
  }
  if ([...requests.values()].some(r => r.network_id === h.networkId && r.daemon_node_id === daemon && r.status === 'pending')) return denied('secret_store_busy');
  if (requests.size >= 1000) return denied('secret_queue_busy');
  const r: Request = { request_id: `dsk_${randomUUID()}`, network_id: h.networkId!, daemon_node_id: daemon,
    node_id: node, action, ...(action === 'list' ? {} : { key, revision, ...(action === 'put' ? { value } : {}) }),
    expires_at: Date.now() + 120_000, status: 'pending' };
  requests.set(r.request_id, r);
  return { ok: true as const, request_id: r.request_id, status: r.status, expires_at: r.expires_at };
}
export function getScopedSecrets(h: Human, id: string) {
  if (h.isNode || !h.userId) return denied('user_token_required');
  if (!h.networkId) return denied('secret_admin_required');
  const role = getUserNetworkRole(h.userId, h.networkId);
  if (!role) return denied('secret_admin_required');
  const isNetAdmin = role === 'owner' || role === 'admin';

  // Daemon lane (`dsk_*`) and any non-`nsk_*` request stay strictly network owner/admin only.
  if (!id.startsWith('nsk_')) {
    if (!isNetAdmin) return denied('secret_admin_required');
    expire();
    const r = requests.get(id);
    if (!r || r.network_id !== h.networkId) return denied('request_not_found');
    return { ok: true as const, request_id: id, daemon_node_id: r.daemon_node_id, node_id: r.node_id,
      status: r.status, ...(r.snapshot ? { snapshot: r.snapshot } : {}), ...(r.error ? { error: r.error } : {}) };
  }

  expire();
  const r = requests.get(id);
  if (!r || r.network_id !== h.networkId || r.daemon_node_id !== null || !r.node_id) {
    return denied(isNetAdmin ? 'request_not_found' : 'secret_admin_required');
  }
  const refusal = authorizeNodeSecretAccess(h, r.node_id);
  if (refusal) return refusal;
  // Non-admin callers (node owner / dept manage_nodes:edit) can only read their own `nsk_*` requests.
  if (!isNetAdmin && r.requested_by !== h.userId) return denied('secret_admin_required');
  return { ok: true as const, request_id: id, daemon_node_id: r.daemon_node_id, node_id: r.node_id,
    status: r.status, ...(r.snapshot ? { snapshot: r.snapshot } : {}), ...(r.error ? { error: r.error } : {}) };
}
export function pullScopedSecrets(d: Daemon) {
  if (!d.ok || !daemonSupported(d.networkId, d.daemonNodeId)) return denied('caller_not_a_daemon'); expire();
  const targets = providerScanTargets(d.networkId, d.daemonNodeId);
  return { ok: true, requests: [...requests.values()].filter(r => r.network_id === d.networkId && r.daemon_node_id === d.daemonNodeId && r.status === 'pending')
    .flatMap(r => {
      if (r.node_id !== null && !targets.some(t => t.node_id === r.node_id)) { r.status = 'failed'; r.error = 'secret_target_not_bound'; delete r.value; return []; }
      const { status, snapshot, error, ...input } = r;
      return [{ ...input, targets }];
    }) };
}
export function ackScopedSecrets(d: Daemon, id: string, snapshot: any, failed = false) {
  if (!d.ok || !daemonSupported(d.networkId, d.daemonNodeId)) return denied('caller_not_a_daemon'); expire();
  const r = requests.get(id);
  if (!r || r.network_id !== d.networkId || r.daemon_node_id !== d.daemonNodeId) return denied('request_not_found');
  if (r.status !== 'pending') return { ok: r.status === 'succeeded' || r.status === 'failed', status: r.status };
  let notifyChildren: { network_id: string; node_ids: string[]; key: string; action: 'put' | 'delete'; revision: number } | undefined;
  if (!failed) {
    if (!snapshot || Object.keys(snapshot).some(k => !['network_id','daemon_node_id','node_id','revision','activation','keys'].includes(k))
      || snapshot.network_id !== r.network_id || snapshot.daemon_node_id !== r.daemon_node_id || snapshot.node_id !== r.node_id
      || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !isValidSecretActivation(snapshot.activation)
      || !Array.isArray(snapshot.keys) || snapshot.keys.length > 256 || new Set(snapshot.keys.map((x:any)=>x.key)).size !== snapshot.keys.length
      || snapshot.keys.some((x:any) => !x || Object.keys(x).some(k=>!['key','source'].includes(k)) || !validScopedSecretKey(x.key)
        || !['daemon','node'].includes(x.source) || (r.node_id === null && x.source !== 'daemon'))
      || (r.action !== 'list' && snapshot.revision !== r.revision! + 1)
      || (r.action === 'put' && !snapshot.keys.some((x:any)=>x.key === r.key && x.source === (r.node_id ? 'node' : 'daemon')))) return denied('invalid_secret_receipt');
    const boundTargets = providerScanTargets(r.network_id, r.daemon_node_id);
    if (r.node_id !== null && !boundTargets.some(t=>t.node_id === r.node_id)) return denied('secret_target_not_bound');
    r.snapshot = snapshot;
    if ((r.action === 'put' || r.action === 'delete') && r.key) {
      const nodeIds = r.node_id !== null ? [r.node_id] : boundTargets.map(t => t.node_id);
      if (nodeIds.length > 0) {
        notifyChildren = { network_id: r.network_id, node_ids: nodeIds, key: r.key, action: r.action, revision: snapshot.revision };
      }
    }
  }
  r.status = failed ? 'failed' : 'succeeded'; if (failed) r.error = 'secret_operation_unavailable'; delete r.value;
  return { ok: true as const, status: r.status, ...(notifyChildren ? { notify_children: notifyChildren } : {}) };
}
