import { db } from "../db.js";
import { hasSubscribers } from "../push.js";
import { inboxAllows, normalizePeerAllowlist } from "../node-permissions.js";
import { isAgentRestricted, isHubAdmin, visibleAgents } from "../agent-access.js";
import { listSkillsHttp } from "../skillhub.js";
import { safeText, shortlist, type Option, type Scene } from "./engines.js";

type NodeRow = {
  inbox_allowlist: string | null; owner_user_id: string | null;
  node_id: string; alias: string; tags: string | null; config_snapshot: string | null;
};

function tagsOf(row: NodeRow): string {
  let tags: unknown;
  try { tags = JSON.parse(row.tags || "[]"); } catch { return ""; }
  return Array.isArray(tags) ? tags.filter(x => typeof x === "string").map(x => safeText(x))
    .filter(x => x && !x.includes(row.alias) && !x.includes(row.node_id)).join(", ").slice(0, 150) : "";
}

function executable(row: NodeRow) {
  try { return JSON.parse(row.config_snapshot || "{}")?.role !== "host_supervisor"; }
  catch { return false; }
}

export function candidates(networkId: string, userId: string, scene: Scene, text: string,
  exclude: string, remote: boolean, online: typeof hasSubscribers = hasSubscribers): Option[] {
  if (scene === "skill") {
    const { skills } = listSkillsHttp({ networkId, reviewer: false, statusFilter: "published", limit: 200 });
    const options = skills.map(s => ({
      id: s.skill_id, label: s.slug, detail: safeText(s.name + " " + s.description).slice(0, 180),
    })).filter(x => x.detail);
    return shortlist(text, options).map(x => x.option);
  }

  // Compute grants once for this caller, before building the vendor payload.
  const access = isAgentRestricted(userId, networkId) ? visibleAgents(userId, networkId) : null;
  const sender = { kind: "user" as const, userId, isHubAdmin: isHubAdmin(userId),
    username: db.get<{ username: string }>("SELECT username FROM users WHERE user_id=?1", userId)?.username ?? null };
  const rows = db.all<NodeRow>(
    "SELECT node_id,alias,tags,config_snapshot,inbox_allowlist,owner_user_id FROM nodes WHERE network_id=?1 AND COALESCE(lifecycle_state,'active')='active' AND alias IS NOT NULL ORDER BY updated_at DESC,node_id",
    networkId,
  );
  const options: Option[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const { node_id: id, alias: label } = row;
    if (!label || seen.has(label) || !executable(row)) continue;
    seen.add(label);
    if (label === exclude || id === exclude) continue;
    if (access && !access.messageNodeIds.includes(id) && !access.messageAliases.includes(label)) continue;
    if (!online(label, networkId) || !inboxAllows(normalizePeerAllowlist(row.inbox_allowlist), sender,
      { networkId, targetNodeId: id, targetAlias: label, ownerUserId: row.owner_user_id })) continue;
    // A private alias can be used for ranking on the Hub. Never substitute it
    // for missing public tags when sending choices to another service.
    const detail = tagsOf(row);
    if (!remote || detail) options.push({ id, label, detail });
  }
  return shortlist(text, options).map(x => x.option);
}
