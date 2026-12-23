// #5976 Phase 1 (Log-Only) — Shadow audit for legacy `role='child'` node tokens
// that still implicitly inherit their creator's `owner`/`admin` network role.
//
// Red lines:
//   1. Strictly log-only: NEVER changes allow/deny behavior of any MCP tool or REST route.
//   2. Bounded & aggregated: PRIMARY KEY (network_id, node_id, surface, action) with
//      UPSERT hit_count increment + MAX_CHILD_SHADOW_ROWS cap (no unbounded log growth).
//   3. Zero false positives:
//      - Ignores human tokens (`utok_`), `role='node_child'` (already capped at `member` by #5975),
//        and non-child tokens (`role IS NULL`).
//      - Ignores calls when creator role is not `owner`/`admin`.
//      - Ignores calls when the `'child'` node ALREADY holds an explicit covering `node_grants` entry.
//   4. SQLite + PostgreSQL compatible: TEXT/INTEGER columns, DEFAULT (datetime('now')),
//      standard ON CONFLICT DO UPDATE, zero `rowid`.

import { db } from "./db.js";
import { getUserNetworkRole } from "./auth.js";
import {
  findEffectiveNodeGrant,
  GRANT_CAPABILITIES,
  hasAnyGrant,
  type GrantCapability,
} from "./node-grants.js";
import { nodeIdentity, type NodePermissionMode } from "./node-permissions.js";

export const CHILD_TOKEN_SHADOW_DDL = `
  CREATE TABLE IF NOT EXISTS child_token_inherited_usage (
    network_id           TEXT NOT NULL,
    node_id              TEXT NOT NULL,
    token_id             TEXT NOT NULL,
    surface              TEXT NOT NULL,
    action               TEXT NOT NULL,
    inherited_role       TEXT NOT NULL,
    suggested_capability TEXT NOT NULL,
    hit_count            INTEGER NOT NULL DEFAULT 1,
    first_seen_at        TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at         TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (network_id, node_id, surface, action)
  );
  CREATE INDEX IF NOT EXISTS idx_child_token_inherited_net
    ON child_token_inherited_usage(network_id, last_seen_at DESC);
`;

db.exec(CHILD_TOKEN_SHADOW_DDL);

export const MAX_CHILD_SHADOW_ROWS = 10_000;
export type SuggestedCapability = GrantCapability | "no_grant_equivalent";

export type ChildShadowTargetScope =
  | { kind: "network" }
  | { kind: "department"; departmentId: string | null }
  | { kind: "node"; nodeId: string; departmentId?: string | null };

export interface ObserveLegacyChildInput {
  tokenId: string | null | undefined;
  nodeId?: string | null;
  networkId: string | null | undefined;
  surface: "mcp" | "rest";
  action: string;
  inheritedRole?: string | null;
  suggestedCapability: SuggestedCapability;
  targetScope?: ChildShadowTargetScope;
  permissionMode?: NodePermissionMode | null;
}

const GRANT_CAP_SET = new Set<string>(GRANT_CAPABILITIES);

export function isGrantCapability(cap: string): cap is GrantCapability {
  return GRANT_CAP_SET.has(cap);
}

/**
 * Check if a legacy `'child'` node already holds an explicit `node_grants` entry
 * that covers the requested capability/scope. If so, it is NOT relying on implicit
 * creator-role inheritance and must not be recorded as shadow debt.
 */
function hasCoveringExplicitGrant(
  networkId: string,
  nodeId: string,
  suggestedCapability: SuggestedCapability,
  targetScope?: ChildShadowTargetScope,
  permissionMode?: NodePermissionMode | null,
): boolean {
  if (!isGrantCapability(suggestedCapability)) return false;
  if (targetScope) {
    const matched = findEffectiveNodeGrant(
      networkId,
      nodeId,
      suggestedCapability,
      targetScope,
      permissionMode,
    );
    return !!matched && matched.level === "edit";
  }
  return hasAnyGrant(networkId, nodeId, suggestedCapability);
}

export const CHILD_TOKEN_SHADOW_UPSERT_SQL = `
  INSERT INTO child_token_inherited_usage (
    network_id, node_id, token_id, surface, action,
    inherited_role, suggested_capability, hit_count, first_seen_at, last_seen_at
  )
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, datetime('now'), datetime('now'))
  ON CONFLICT (network_id, node_id, surface, action) DO UPDATE SET
    token_id             = excluded.token_id,
    inherited_role       = excluded.inherited_role,
    suggested_capability = excluded.suggested_capability,
    hit_count            = child_token_inherited_usage.hit_count + 1,
    last_seen_at         = datetime('now')
`;

/**
 * Record one shadow observation when a legacy `role='child'` network token exercises
 * an `owner`/`admin`-only path without a covering explicit `node_grants` entry.
 *
 * Strictly log-only: never throws, never mutates caller permissions or responses.
 * Returns `true` if a shadow hit was recorded, `false` if skipped/ignored.
 */
export function observeLegacyChildInheritedUsage(input: ObserveLegacyChildInput): boolean {
  try {
    const networkId = input.networkId?.trim();
    const tokenId = input.tokenId?.trim();
    const action = input.action?.trim();
    if (!networkId || !tokenId || !action) return false;

    const tok = db.get<{
      role: string | null;
      delegated_from_node_id: string | null;
      bound_node_id: string | null;
      scope: string | null;
      user_id: string | null;
    }>(
      "SELECT role, delegated_from_node_id, bound_node_id, scope, user_id FROM api_tokens WHERE token_id = ?1",
      tokenId,
    );
    // Only legacy human-created `role='child'` network tokens (exclude human utok_,
    // exclude `role='node_child'` already capped by #5975, exclude plain non-child tokens).
    if (!tok || tok.scope !== "network" || tok.role !== "child" || tok.delegated_from_node_id) {
      return false;
    }

    const inheritedRole = input.inheritedRole ?? (tok.user_id ? getUserNetworkRole(tok.user_id, networkId) : null);
    if (inheritedRole !== "owner" && inheritedRole !== "admin") {
      return false;
    }

    const resolvedId = input.nodeId?.trim()
      || tok.bound_node_id?.trim()
      || nodeIdentity(tokenId, networkId)?.nodeId
      || `token:${tokenId}`;

    // Deduplication against explicit node_grants: if the node already has an explicit
    // grant covering this operation, do not emit false-positive shadow debt.
    if (
      !resolvedId.startsWith("token:")
      && hasCoveringExplicitGrant(networkId, resolvedId, input.suggestedCapability, input.targetScope, input.permissionMode)
    ) {
      return false;
    }

    // Bounded table guard: existing keys always increment; new keys respect MAX_CHILD_SHADOW_ROWS.
    const existing = db.get<{ hit_count: number | string }>(
      "SELECT hit_count FROM child_token_inherited_usage WHERE network_id = ?1 AND node_id = ?2 AND surface = ?3 AND action = ?4",
      networkId, resolvedId, input.surface, action,
    );
    if (!existing) {
      const totalRows = Number(
        db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM child_token_inherited_usage")?.n ?? 0,
      );
      if (totalRows >= MAX_CHILD_SHADOW_ROWS) return false;
    }

    db.run(CHILD_TOKEN_SHADOW_UPSERT_SQL, [
      networkId,
      resolvedId,
      tokenId,
      input.surface,
      action,
      inheritedRole,
      input.suggestedCapability,
    ]);
    return true;
  } catch {
    return false;
  }
}

export interface ChildTokenInheritedUsageItem {
  network_id: string;
  node_id: string;
  node_alias: string | null;
  token_id: string;
  surface: string;
  action: string;
  inherited_role: string;
  suggested_capability: SuggestedCapability;
  hit_count: number;
  first_seen_at: string;
  last_seen_at: string;
  has_suggested_grant_now: boolean;
}

export interface ChildTokenInheritedUsageReport {
  network_id: string;
  total_hits: number;
  unique_nodes: number;
  items: ChildTokenInheritedUsageItem[];
}

export const CHILD_TOKEN_SHADOW_LIST_SQL = `
  SELECT
    u.network_id,
    u.node_id,
    u.token_id,
    u.surface,
    u.action,
    u.inherited_role,
    u.suggested_capability,
    u.hit_count,
    u.first_seen_at,
    u.last_seen_at,
    n.alias AS node_alias,
    t.name  AS token_name
  FROM child_token_inherited_usage u
  LEFT JOIN nodes n ON n.node_id = u.node_id AND n.network_id = u.network_id
  LEFT JOIN api_tokens t ON t.token_id = u.token_id
  WHERE u.network_id = ?1
    AND (?2 IS NULL OR u.node_id = ?2)
  ORDER BY u.last_seen_at DESC, u.hit_count DESC, u.node_id, u.surface, u.action
  LIMIT ?3
`;

/**
 * Read-only migration inventory query for network owners/admins (`GET /api/networks/:id/child-token-audit`).
 */
export function listChildTokenInheritedUsage(input: {
  networkId: string;
  nodeId?: string | null;
  limit?: number;
}): ChildTokenInheritedUsageReport {
  const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 200)));
  const filterNodeId = input.nodeId?.trim() || null;

  const rows = db.all<{
    network_id: string;
    node_id: string;
    token_id: string;
    surface: string;
    action: string;
    inherited_role: string;
    suggested_capability: string;
    hit_count: number | string;
    first_seen_at: string;
    last_seen_at: string;
    node_alias: string | null;
    token_name: string | null;
  }>(CHILD_TOKEN_SHADOW_LIST_SQL, input.networkId, filterNodeId, limit);

  const agg = db.get<{ total_hits: number | string | null; unique_nodes: number | string | null }>(
    `SELECT COALESCE(SUM(hit_count), 0) AS total_hits, COUNT(DISTINCT node_id) AS unique_nodes
       FROM child_token_inherited_usage
      WHERE network_id = ?1 AND (?2 IS NULL OR node_id = ?2)`,
    input.networkId, filterNodeId,
  );

  const items: ChildTokenInheritedUsageItem[] = rows.map((r) => {
    const cap = (isGrantCapability(r.suggested_capability) ? r.suggested_capability : "no_grant_equivalent") as SuggestedCapability;
    const strippedTokenAlias = r.token_name?.startsWith("node:") ? r.token_name.slice(5) : r.token_name;
    const hasGrantNow = !r.node_id.startsWith("token:") && isGrantCapability(cap)
      ? hasAnyGrant(input.networkId, r.node_id, cap)
      : false;
    return {
      network_id: r.network_id,
      node_id: r.node_id,
      node_alias: r.node_alias ?? strippedTokenAlias ?? null,
      token_id: r.token_id,
      surface: r.surface,
      action: r.action,
      inherited_role: r.inherited_role,
      suggested_capability: cap,
      hit_count: Number(r.hit_count ?? 0),
      first_seen_at: r.first_seen_at,
      last_seen_at: r.last_seen_at,
      has_suggested_grant_now: hasGrantNow,
    };
  });

  return {
    network_id: input.networkId,
    total_hits: Number(agg?.total_hits ?? 0),
    unique_nodes: Number(agg?.unique_nodes ?? 0),
    items,
  };
}
