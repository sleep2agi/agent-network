// #6913 (parent #6893) — Network default commander configuration & send_task write_scopes conflict guard.
// Dual-stack SQLite + PostgreSQL compatible; zero ALTER TABLE on networks.
import { db } from "./db.js";

export const MAX_WRITE_SCOPES = 32;
export const MAX_WRITE_SCOPE_LEN = 300;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DRIVE_COLON_RE = /^[a-zA-Z]:/;

export const COMMAND_CONFIG_SQL = {
  createTable: `CREATE TABLE IF NOT EXISTS network_command_config (
    network_id TEXT PRIMARY KEY,
    default_commander_node_id TEXT,
    updated_by TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  selectByNetwork:
    "SELECT network_id, default_commander_node_id, updated_by, updated_at FROM network_command_config WHERE network_id = ?1",
  upsert: `INSERT INTO network_command_config (network_id, default_commander_node_id, updated_by, updated_at)
    VALUES (?1, ?2, ?3, datetime('now'))
    ON CONFLICT(network_id) DO UPDATE SET
      default_commander_node_id = excluded.default_commander_node_id,
      updated_by = excluded.updated_by,
      updated_at = datetime('now')`,
  clearNode:
    "UPDATE network_command_config SET default_commander_node_id = NULL, updated_at = datetime('now') WHERE default_commander_node_id = ?1",
  deleteNetwork:
    "DELETE FROM network_command_config WHERE network_id = ?1",
  selectNodeInNetwork: `SELECT n.node_id, COALESCE(s.alias, n.alias, n.node_name) AS alias, n.display_name, s.status
    FROM nodes n
    LEFT JOIN sessions s ON s.network_id = n.network_id AND s.node_id = n.node_id
    WHERE n.network_id = ?1 AND n.node_id = ?2 AND COALESCE(n.lifecycle_state, 'active') != 'deleted'
    LIMIT 1`,
  selectTeamLead: `SELECT t.team_id, t.lead_node_id AS node_id, COALESCE(s.alias, n.alias, n.node_name) AS alias, n.display_name, s.status
    FROM network_agent_teams t
    JOIN nodes n ON n.network_id = t.network_id AND n.node_id = t.lead_node_id
    LEFT JOIN sessions s ON s.network_id = n.network_id AND s.node_id = n.node_id
    WHERE t.network_id = ?1 AND t.team_id = ?2 AND COALESCE(n.lifecycle_state, 'active') != 'deleted'
    LIMIT 1`,
  selectActiveSiblings: `SELECT task_id, to_node_id, to_name, status, meta_json
    FROM tasks
    WHERE parent_task_id = ?1 AND network_id = ?2 AND status IN ('created', 'delivered', 'acked', 'running')`,
} as const;

db.exec(COMMAND_CONFIG_SQL.createTable);

type CommanderConfigRow = {
  network_id: string;
  default_commander_node_id: string | null;
  updated_by: string | null;
  updated_at: string;
};

type CommanderNodeRow = {
  node_id: string;
  alias: string | null;
  display_name: string | null;
  status: string | null;
};

export interface NetworkCommanderResponse {
  ok: true;
  network_id: string;
  default_commander_node_id: string | null;
  commander: { node_id: string; alias: string; display_name: string | null; status: string } | null;
  updated_by: string | null;
  updated_at: string | null;
}

export function clearNodeFromCommandConfig(nodeId: string): void {
  if (!nodeId) return;
  db.run(COMMAND_CONFIG_SQL.clearNode, [nodeId]);
}

export function deleteCommandConfigForNetwork(networkId: string): void {
  if (!networkId) return;
  db.run(COMMAND_CONFIG_SQL.deleteNetwork, [networkId]);
}

function loadCommanderNode(networkId: string, nodeId: string): CommanderNodeRow | null {
  return db.get<CommanderNodeRow>(COMMAND_CONFIG_SQL.selectNodeInNetwork, networkId, nodeId) ?? null;
}

export function getNetworkCommanderConfig(networkId: string): NetworkCommanderResponse {
  const row = db.get<CommanderConfigRow>(COMMAND_CONFIG_SQL.selectByNetwork, networkId);
  const node = row?.default_commander_node_id ? loadCommanderNode(networkId, row.default_commander_node_id) : null;
  return {
    ok: true,
    network_id: networkId,
    default_commander_node_id: node ? node.node_id : null,
    commander: node && node.alias
      ? { node_id: node.node_id, alias: node.alias, display_name: node.display_name ?? null, status: node.status ?? "offline" }
      : null,
    updated_by: row?.updated_by ?? null,
    updated_at: row?.updated_at ?? null,
  };
}

export function putNetworkCommanderConfig(
  networkId: string,
  actorUserId: string,
  body: Record<string, unknown>,
): NetworkCommanderResponse | { ok: false; status: number; error: string } {
  if (!Object.prototype.hasOwnProperty.call(body, "default_commander_node_id")) {
    return { ok: false, status: 400, error: "default_commander_node_id_required" };
  }
  const raw = body.default_commander_node_id;
  let nextNodeId: string | null = null;
  if (raw === null || raw === "") {
    nextNodeId = null;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 200 || CONTROL_CHAR_RE.test(trimmed)) {
      return { ok: false, status: 400, error: "invalid_commander_node_id" };
    }
    nextNodeId = trimmed || null;
  } else {
    return { ok: false, status: 400, error: "invalid_commander_node_id" };
  }

  if (nextNodeId !== null && !loadCommanderNode(networkId, nextNodeId)) {
    return { ok: false, status: 404, error: "node_not_found" };
  }

  db.run(COMMAND_CONFIG_SQL.upsert, [networkId, nextNodeId, actorUserId]);
  return getNetworkCommanderConfig(networkId);
}

export type ResolveCommanderResult =
  | {
      ok: true;
      source: "team_lead" | "network_default";
      node_id: string;
      alias: string;
      display_name: string | null;
      status: string;
    }
  | {
      ok: false;
      status: 409 | 403;
      error: "commander_not_configured" | "commander_not_granted";
    };

export function resolveNetworkCommander(
  networkId: string,
  opts?: { teamId?: string | null; canUseNode?: (ref: { nodeId: string; alias: string }) => boolean },
): ResolveCommanderResult {
  const teamId = typeof opts?.teamId === "string" && opts.teamId.trim() ? opts.teamId.trim() : null;
  if (teamId) {
    const lead = db.get<CommanderNodeRow>(COMMAND_CONFIG_SQL.selectTeamLead, networkId, teamId);
    if (lead?.node_id && lead.alias) {
      if (opts?.canUseNode && !opts.canUseNode({ nodeId: lead.node_id, alias: lead.alias })) {
        return { ok: false, status: 403, error: "commander_not_granted" };
      }
      return {
        ok: true,
        source: "team_lead",
        node_id: lead.node_id,
        alias: lead.alias,
        display_name: lead.display_name ?? null,
        status: lead.status ?? "offline",
      };
    }
  }

  const cfg = getNetworkCommanderConfig(networkId);
  if (cfg.commander) {
    if (opts?.canUseNode && !opts.canUseNode({ nodeId: cfg.commander.node_id, alias: cfg.commander.alias })) {
      return { ok: false, status: 403, error: "commander_not_granted" };
    }
    return {
      ok: true,
      source: "network_default",
      ...cfg.commander,
    };
  }
  return { ok: false, status: 409, error: "commander_not_configured" };
}

export function normalizeWriteScope(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_WRITE_SCOPE_LEN || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (DRIVE_COLON_RE.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.startsWith("~/")) return null;
  const unified = trimmed.replace(/\\/g, "/").replace(/\/+$/, "").replace(/\/{2,}/g, "/");
  if (!unified) return null;
  const parts = unified.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    clean.push(part);
  }
  return clean.length ? clean.join("/") : null;
}

export function parseWriteScopes(meta: unknown): { ok: true; scopes: string[] } | { ok: false; error: "invalid_write_scopes" } {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return { ok: true, scopes: [] };
  const raw = (meta as Record<string, unknown>).write_scopes;
  if (raw === undefined || raw === null) return { ok: true, scopes: [] };
  if (!Array.isArray(raw) || raw.length > MAX_WRITE_SCOPES) return { ok: false, error: "invalid_write_scopes" };
  const out = new Set<string>();
  for (const item of raw) {
    const norm = normalizeWriteScope(item);
    if (!norm) return { ok: false, error: "invalid_write_scopes" };
    out.add(norm);
  }
  return { ok: true, scopes: [...out] };
}

export function writeScopesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function checkParentWriteScopeConflict(opts: {
  parentTaskId: string | null;
  networkId: string | null;
  targetNodeId: string | null;
  targetAlias: string;
  writeScopes: string[];
}):
  | { ok: true }
  | {
      ok: false;
      error: "write_scope_conflict";
      conflicting_task_id: string;
      conflicting_alias: string;
      conflicting_node_id: string | null;
      overlapping_scopes: string[];
    } {
  if (!opts.parentTaskId || opts.writeScopes.length === 0) return { ok: true };
  type SiblingRow = { task_id: string; to_node_id: string | null; to_name: string; status: string; meta_json: string | null };
  const siblings = opts.networkId !== null
    ? db.all<SiblingRow>(COMMAND_CONFIG_SQL.selectActiveSiblings, opts.parentTaskId, opts.networkId)
    : db.all<SiblingRow>(
        "SELECT task_id, to_node_id, to_name, status, meta_json FROM tasks WHERE parent_task_id = ?1 AND network_id IS NULL AND status IN ('created', 'delivered', 'acked', 'running')",
        opts.parentTaskId,
      );

  for (const sib of siblings) {
    const sameNode = (opts.targetNodeId && sib.to_node_id && sib.to_node_id === opts.targetNodeId)
      || (!opts.targetNodeId && !sib.to_node_id && sib.to_name === opts.targetAlias)
      || (sib.to_name === opts.targetAlias && (!opts.targetNodeId || !sib.to_node_id));
    if (sameNode || !sib.meta_json) continue;
    let parsedMeta: unknown;
    try { parsedMeta = JSON.parse(sib.meta_json); } catch { continue; }
    const sibScopes = parseWriteScopes(parsedMeta);
    if (!sibScopes.ok || sibScopes.scopes.length === 0) continue;
    const overlaps: string[] = [];
    for (const s of opts.writeScopes) {
      if (sibScopes.scopes.some((other) => writeScopesOverlap(s, other))) overlaps.push(s);
    }
    if (overlaps.length > 0) {
      return {
        ok: false,
        error: "write_scope_conflict",
        conflicting_task_id: sib.task_id,
        conflicting_alias: sib.to_name,
        conflicting_node_id: sib.to_node_id ?? null,
        overlapping_scopes: overlaps,
      };
    }
  }
  return { ok: true };
}
