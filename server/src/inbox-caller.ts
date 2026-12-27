import { db } from "./db.js";
import { getUserNetworkRole } from "./auth.js";
import { resolveNodeCaller } from "./create-node.js";
import { resolveCanonicalAlias } from "./rename.js";

type InboxCaller = {
  tokenId?: string | null;
  userId?: string | null;
  networkId?: string | null;
  nodeToken: boolean;
  identityRejected: boolean;
};

export type InboxPrincipal = { nodeId: string | null; networkId: string };

/** Preserve legacy unaddressed mail. An explicit transport or canonical
 * assignee is authoritative even if a display alias has since been reused.
 * The same predicate guards counts, previews, page reads and the ACK write. */
export function inboxPrincipalFilter(principal: InboxPrincipal | undefined, params: unknown[]): string {
  if (!principal) return ""; // Human/delegated access is authorized separately.
  const node = `?${params.push(principal.nodeId ?? "")}`;
  const net = `?${params.push(principal.networkId)}`;
  return ` AND (inbox.node_id IS NULL OR inbox.node_id = ${node})
    AND (inbox.type <> 'task' OR NOT EXISTS (
      SELECT 1 FROM tasks AS addressed WHERE addressed.task_id = COALESCE(inbox.task_id, inbox.id)
        AND ((addressed.to_node_id IS NOT NULL AND addressed.to_node_id <> ${node})
          OR (addressed.network_id IS NOT NULL AND addressed.network_id <> ${net}))))`;
}

/** Inbox reads and ACKs act as the recipient, not as a dispatch target. */
export function resolveInboxCaller(alias: string, caller: InboxCaller):
  { ok: true; alias: string; delegated: boolean; principal?: InboxPrincipal } | { ok: false; error: string } {
  const denied = { ok: false as const, error: "inbox_identity_mismatch" };
  if (caller.identityRejected) return denied;
  const requested = alias.trim();
  if (caller.nodeToken) {
    const node = resolveNodeCaller(caller.tokenId);
    if (node.ok) {
      if (node.networkId !== caller.networkId) return denied;
      const canonical = resolveCanonicalAlias(node.networkId, requested).alias;
      if (canonical !== node.alias) return denied;
      return { ok: true, alias: node.alias, delegated: false,
        principal: { nodeId: node.kind === "node" ? node.nodeId : null, networkId: node.networkId } };
    }
    // Registration tokens are network-scoped human tokens, not node tokens.
    // Missing/foreign/ambiguous node identities never fall back to the issuer.
    if (node.reason !== "not_a_node_token" || !caller.tokenId) return denied;
    const token = db.get<{ name: string | null }>(
      "SELECT name FROM api_tokens WHERE token_id = ?1 AND revoked_at IS NULL", caller.tokenId,
    );
    if (!token || token.name?.startsWith("node:")) return denied;
  }
  // Preserve open-development and legacy global-token mode.
  if (!caller.userId) return { ok: true, alias: requested, delegated: false };
  const user = db.get<{ username: string }>("SELECT username FROM users WHERE user_id = ?1", caller.userId);
  if (user?.username === requested) return { ok: true, alias: requested, delegated: false };
  if (!caller.networkId) return { ok: false, error: "network_id_required" };
  const role = getUserNetworkRole(caller.userId, caller.networkId);
  if (!role) return denied;
  const canonical = resolveCanonicalAlias(caller.networkId, requested).alias;
  // 走到这里说明请求的不是调用者自己的名字 ⇒ 一定是代读。
  // ⚠️ 不能用 canonical !== requested 判：canonical 就是请求值的规范化结果，两者恒等，会把代读标成 self。
  if (role === "owner" || role === "admin") return { ok: true, alias: canonical, delegated: true };
  const owned = db.get<{ node_id: string }>(
    "SELECT node_id FROM nodes WHERE alias = ?1 AND network_id = ?2 AND owner_user_id = ?3 LIMIT 1",
    canonical, caller.networkId, caller.userId,
  );
  // 用户读「自己拥有的节点」= 代读（不是读自己），必须标记，避免静默。
  return owned ? { ok: true, alias: canonical, delegated: true } : denied;
}
