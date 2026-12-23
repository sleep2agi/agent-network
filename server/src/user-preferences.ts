// #6655 (parent #6653 PR2) — User-level model visibility preference storage
// (`user_preferences`, SQLite + PostgreSQL dual-dialect compatible) and
// cross-user server-side model redaction across Hub status/nodes/SSE/token-usage APIs.
import { db } from "./db.js";

export interface UserPreferences {
  user_id: string;
  show_model_info: boolean;
  updated_at: number | null;
}

export interface ModelVisibilityCaller {
  /** Authenticated human user_id (null for node tokens or unauthenticated callers). */
  humanUserId: string | null;
  /** Authenticated node's own node_id when the caller is a node token (ntok_). */
  callerNodeId?: string | null;
}

export interface ModelVisibilityResolver {
  readonly hasAnyHidden: boolean;
  shouldHideNodeModel(
    nodeId: string | null | undefined,
    networkId: string | null | undefined,
    ownerUserId?: string | null,
  ): boolean;
  hiddenNodeIdsForNetwork(networkId: string, candidateNodeIds?: Iterable<string>): Set<string>;
}

let tableEnsured = false;
let prefsVersion = 0;
let cachedHiddenUsers: Set<string> | null = null;

export function ensureUserPreferencesTable(): void {
  if (tableEnsured) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id TEXT PRIMARY KEY,
      show_model_info INTEGER NOT NULL DEFAULT 1,
      updated_at BIGINT NOT NULL
    )
  `);
  tableEnsured = true;
}

// Create idempotently on module load (mirrors node-token-usage.ts; works on both SQLite & PG).
try {
  ensureUserPreferencesTable();
} catch {
  // Deferred until first DB access if loaded before DB init in tests.
}

export function userPreferencesVersion(): number {
  return prefsVersion;
}

export function _resetUserPreferencesCacheForTest(): void {
  cachedHiddenUsers = null;
  prefsVersion += 1;
}

function loadHiddenModelUserIds(): Set<string> {
  if (cachedHiddenUsers !== null) return cachedHiddenUsers;
  ensureUserPreferencesTable();
  const rows = db.all<{ user_id: string }>(
    "SELECT user_id FROM user_preferences WHERE show_model_info = 0",
  );
  cachedHiddenUsers = new Set(rows.map((r) => r.user_id));
  return cachedHiddenUsers;
}

export function hasHiddenModelUsers(): boolean {
  return loadHiddenModelUserIds().size > 0;
}

export function getUserPreferences(userId: string): UserPreferences {
  ensureUserPreferencesTable();
  const row = db.get<{ user_id: string; show_model_info: number | boolean; updated_at: number | string | null }>(
    "SELECT user_id, show_model_info, updated_at FROM user_preferences WHERE user_id = ?1",
    userId,
  );
  if (!row) {
    return { user_id: userId, show_model_info: true, updated_at: null };
  }
  const show = row.show_model_info === true || Number(row.show_model_info) !== 0;
  const updated = row.updated_at !== null && row.updated_at !== undefined && Number.isFinite(Number(row.updated_at))
    ? Number(row.updated_at)
    : null;
  return { user_id: row.user_id, show_model_info: show, updated_at: updated };
}

export function getUserShowModelInfo(userId: string): boolean {
  const hidden = loadHiddenModelUserIds();
  return !hidden.has(userId);
}

export function setUserPreferences(
  userId: string,
  patch: { show_model_info: boolean },
  nowMs = Date.now(),
): UserPreferences {
  ensureUserPreferencesTable();
  const flag = patch.show_model_info ? 1 : 0;
  const ts = Math.floor(nowMs);
  db.run(
    `INSERT INTO user_preferences (user_id, show_model_info, updated_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(user_id) DO UPDATE SET
       show_model_info = excluded.show_model_info,
       updated_at = excluded.updated_at`,
    [userId, flag, ts],
  );
  cachedHiddenUsers = null;
  prefsVersion += 1;
  return { user_id: userId, show_model_info: patch.show_model_info, updated_at: ts };
}

const NOOP_EMPTY_SET = new Set<string>();
const NOOP_RESOLVER: ModelVisibilityResolver = {
  hasAnyHidden: false,
  shouldHideNodeModel: () => false,
  hiddenNodeIdsForNetwork: () => NOOP_EMPTY_SET,
};

/**
 * Batch-resolve node model visibility for a single HTTP request (zero N+1).
 *
 * Rules (#6655):
 *  - When no user has disabled `show_model_info`, returns a zero-cost no-op resolver.
 *  - Owned node (`owner_user_id` non-empty): `effectiveOwnerId = owner_user_id`.
 *    Hidden iff `hiddenUsers.has(effectiveOwnerId)` AND caller is not that owner (nor that node itself).
 *  - Unowned / shared node (`owner_user_id` empty): check the network's `owner_id`
 *    and any network admins (`role IN ('owner','admin')`) who disabled `show_model_info`.
 *    Hidden for callers who are not the hiding owner/admin (nor that node itself).
 */
export function createModelVisibilityResolver(opts: {
  networkIds: Iterable<string | null | undefined>;
  caller: ModelVisibilityCaller;
}): ModelVisibilityResolver {
  const hiddenUsers = loadHiddenModelUserIds();
  if (hiddenUsers.size === 0) return NOOP_RESOLVER;

  const netIds = [...new Set([...opts.networkIds].filter((n): n is string => typeof n === "string" && n.length > 0))];
  const networkOwnerByNet = new Map<string, string | null>();
  const hiddenAdminsByNet = new Map<string, Set<string>>();

  if (netIds.length > 0) {
    const ph = netIds.map((_, i) => `?${i + 1}`).join(",");
    try {
      for (const row of db.all<{ network_id: string; owner_id: string | null }>(
        `SELECT network_id, owner_id FROM networks WHERE network_id IN (${ph})`,
        ...netIds,
      )) {
        networkOwnerByNet.set(row.network_id, row.owner_id ?? null);
      }
      for (const row of db.all<{ network_id: string; user_id: string }>(
        `SELECT network_id, user_id FROM network_members WHERE network_id IN (${ph}) AND role IN ('owner', 'admin')`,
        ...netIds,
      )) {
        if (!hiddenUsers.has(row.user_id)) continue;
        let set = hiddenAdminsByNet.get(row.network_id);
        if (!set) {
          set = new Set<string>();
          hiddenAdminsByNet.set(row.network_id, set);
        }
        set.add(row.user_id);
      }
    } catch {
      // Defensive: never crash read paths on schema edge cases.
    }
  }

  const { humanUserId, callerNodeId } = opts.caller;

  const shouldHideNodeModel = (
    nodeId: string | null | undefined,
    networkId: string | null | undefined,
    ownerUserId?: string | null,
  ): boolean => {
    if (callerNodeId && nodeId && callerNodeId === nodeId) return false;
    const explicitOwner = typeof ownerUserId === "string" && ownerUserId.trim() ? ownerUserId.trim() : null;
    if (explicitOwner) {
      if (!hiddenUsers.has(explicitOwner)) return false;
      return humanUserId !== explicitOwner;
    }
    if (!networkId) return false;
    const netOwner = networkOwnerByNet.get(networkId) ?? null;
    if (netOwner && hiddenUsers.has(netOwner)) {
      return humanUserId !== netOwner;
    }
    const hiddenAdmins = hiddenAdminsByNet.get(networkId);
    if (hiddenAdmins && hiddenAdmins.size > 0) {
      return !(humanUserId !== null && hiddenAdmins.has(humanUserId));
    }
    return false;
  };

  const hiddenNodeIdsForNetwork = (networkId: string, candidateNodeIds?: Iterable<string>): Set<string> => {
    const out = new Set<string>();
    if (!networkId) return out;
    const candidates = candidateNodeIds
      ? [...new Set([...candidateNodeIds].filter((id) => typeof id === "string" && id.length > 0))]
      : null;
    let rows: Array<{ node_id: string; owner_user_id: string | null }>;
    if (candidates && candidates.length === 0) return out;
    if (candidates) {
      const ph = candidates.map((_, i) => `?${i + 2}`).join(",");
      rows = db.all<{ node_id: string; owner_user_id: string | null }>(
        `SELECT node_id, owner_user_id FROM nodes WHERE network_id = ?1 AND node_id IN (${ph})`,
        networkId,
        ...candidates,
      );
    } else {
      rows = db.all<{ node_id: string; owner_user_id: string | null }>(
        "SELECT node_id, owner_user_id FROM nodes WHERE network_id = ?1",
        networkId,
      );
    }
    for (const r of rows) {
      if (shouldHideNodeModel(r.node_id, networkId, r.owner_user_id)) {
        out.add(r.node_id);
      }
    }
    return out;
  };

  return {
    hasAnyHidden: true,
    shouldHideNodeModel,
    hiddenNodeIdsForNetwork,
  };
}

const SNAPSHOT_MODEL_KEYS = new Set([
  "model",
  "current_model",
  "model_effective",
  "model_variant",
  "modelVariant",
  "provider",
  "codex_model_source",
  "model_catalog",
  "agy_models",
  "codex_models",
  "codex_model_efforts",
  "grok_models",
  "grok_model_efforts",
  "grok_model_contexts",
  "opencode_catalog",
  "opencode_catalog_variants",
  "unavailable_models",
]);

/** Strip sensitive model/provider fields from a config_snapshot or flags object without mutating input. */
export function redactSnapshotModelFields(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (SNAPSHOT_MODEL_KEYS.has(k)) {
      if (k === "model" || k === "current_model" || k === "model_variant" || k === "modelVariant" || k === "provider") {
        out[k] = null;
      }
      continue;
    }
    if (k === "flags" && v && typeof v === "object" && !Array.isArray(v)) {
      out.flags = redactSnapshotModelFields(v);
      continue;
    }
    out[k] = v;
  }
  return out;
}

const SSE_MODEL_SIGNAL_KEYS = [
  "model",
  "current_model",
  "model_variant",
  "modelVariant",
  "codex_model_source",
  "model_catalog",
  "config_snapshot",
  "sessions",
  "nodes",
];

function redactNodeRecordInEvent(rec: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...rec };
  for (const k of ["model", "current_model", "model_variant", "modelVariant", "codex_model_source", "model_catalog"]) {
    if (Object.prototype.hasOwnProperty.call(copy, k)) copy[k] = null;
  }
  if (copy.config_snapshot && typeof copy.config_snapshot === "object" && !Array.isArray(copy.config_snapshot)) {
    copy.config_snapshot = redactSnapshotModelFields(copy.config_snapshot);
  }
  return copy;
}

/**
 * Per-subscriber SSE event redactor for `/events/network/:id` and `/events/users/me`.
 * Returns the exact same `event` reference when no redaction is needed so `push.ts`
 * can reuse the shared pre-encoded byte buffer with zero allocation overhead.
 */
export function createSseModelRedactor(
  networkId: string,
  caller: ModelVisibilityCaller,
): (event: Record<string, unknown>) => Record<string, unknown> {
  return (event: Record<string, unknown>): Record<string, unknown> => {
    if (!hasHiddenModelUsers()) return event;
    const hasSignal = SSE_MODEL_SIGNAL_KEYS.some((k) => Object.prototype.hasOwnProperty.call(event, k));
    if (!hasSignal) return event;

    const resolver = createModelVisibilityResolver({ networkIds: [networkId], caller });
    if (!resolver.hasAnyHidden) return event;

    const lookupOwner = (nodeId: string | null, alias: string | null): { nodeId: string | null; ownerUserId: string | null } => {
      if (nodeId) {
        const row = db.get<{ node_id: string; owner_user_id: string | null }>(
          "SELECT node_id, owner_user_id FROM nodes WHERE network_id = ?1 AND node_id = ?2 LIMIT 1",
          networkId, nodeId,
        );
        if (row) return { nodeId: row.node_id, ownerUserId: row.owner_user_id ?? null };
      }
      if (alias) {
        const row = db.get<{ node_id: string; owner_user_id: string | null }>(
          "SELECT node_id, owner_user_id FROM nodes WHERE network_id = ?1 AND alias = ?2 LIMIT 1",
          networkId, alias,
        );
        if (row) return { nodeId: row.node_id, ownerUserId: row.owner_user_id ?? null };
      }
      return { nodeId, ownerUserId: null };
    };

    let changed = false;
    let out: Record<string, unknown> = event;

    // 1. Snapshot arrays (`sessions` / `nodes`)
    for (const arrKey of ["sessions", "nodes"] as const) {
      const list = event[arrKey];
      if (!Array.isArray(list)) continue;
      let arrChanged = false;
      const nextList = list.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const rec = item as Record<string, unknown>;
        const nid = typeof rec.node_id === "string" ? rec.node_id : null;
        const alias = typeof rec.alias === "string" ? rec.alias : null;
        const ownerExplicit = typeof rec.owner_user_id === "string" ? rec.owner_user_id : undefined;
        const info = ownerExplicit !== undefined ? { nodeId: nid, ownerUserId: ownerExplicit } : lookupOwner(nid, alias);
        if (resolver.shouldHideNodeModel(info.nodeId, networkId, info.ownerUserId)) {
          arrChanged = true;
          return redactNodeRecordInEvent(rec);
        }
        return item;
      });
      if (arrChanged) {
        if (!changed) { out = { ...event }; changed = true; }
        out[arrKey] = nextList;
      }
    }

    // 2. Top-level node status event
    const topHasModel = ["model", "current_model", "model_variant", "modelVariant", "codex_model_source", "model_catalog", "config_snapshot"]
      .some((k) => Object.prototype.hasOwnProperty.call(event, k));
    if (topHasModel) {
      const nid = typeof event.node_id === "string" ? event.node_id : null;
      const alias = typeof event.alias === "string" ? event.alias : (typeof event.from === "string" ? event.from : null);
      const ownerExplicit = typeof event.owner_user_id === "string" ? event.owner_user_id : undefined;
      const info = ownerExplicit !== undefined ? { nodeId: nid, ownerUserId: ownerExplicit } : lookupOwner(nid, alias);
      if (resolver.shouldHideNodeModel(info.nodeId, networkId, info.ownerUserId)) {
        out = redactNodeRecordInEvent(out);
        changed = true;
      }
    }

    return changed ? out : event;
  };
}
