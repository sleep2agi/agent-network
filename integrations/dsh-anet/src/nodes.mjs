// Durable node registry: one record per ANet node (name/alias + hub + token +
// project directory + dedicated DSH session). Stored 0600 next to the legacy
// single-node config so existing installs migrate on first load.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function registryPath(env = process.env) {
  return expandHome(env.DSH_ANET_NODES ?? join(homedir(), ".anet", "dsh", "nodes.json"));
}

export function legacyConfigPath(env = process.env) {
  return expandHome(env.DSH_COMMHUB_CONFIG ?? join(homedir(), ".anet", "dsh", "config.json"));
}

/** Pre-rename locations, read once during migration. */
function oldRegistryPaths(env) {
  return [
    expandHome(env.DSH_COMMHUB_CONFIG_REGISTRY ?? join(homedir(), ".dsh-commhub", "nodes.json")),
    expandHome(join(homedir(), ".dsh-anet", "nodes.json")),
  ];
}

function oldConfigPaths(env) {
  return [
    expandHome(join(homedir(), ".dsh-commhub", "config.json")),
    expandHome(join(homedir(), ".dsh-commhub", "nodes.json")),
    expandHome(join(homedir(), ".dsh-anet", "config.json")),
  ];
}

export function expandHome(path) {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "node";

export function newNodeId() {
  return `node_${randomUUID().slice(0, 10)}`;
}

export function newSessionId(name) {
  return `anet-${slug(name)}-${randomUUID().slice(0, 8)}`;
}

export function normalizeNode(draft, { id, sessionId, projectDir } = {}) {
  const name = String(draft.name ?? draft.alias ?? "").trim();
  return {
    id: id ?? newNodeId(),
    nodeId: String(draft.nodeId ?? draft.node_id ?? "").trim(),
    name,
    hub: String(draft.hub ?? "").trim().replace(/\/+$/, ""),
    networkId: String(draft.networkId ?? "").trim(),
    token: String(draft.token ?? "").trim(),
    projectDir: resolve(projectDir ?? draft.projectDir ?? process.cwd()),
    sessionId: sessionId ?? draft.sessionId ?? newSessionId(name),
    provider: String(draft.provider ?? "").trim(),
    model: String(draft.model ?? "").trim(),
    createdAt: draft.createdAt ?? new Date().toISOString(),
  };
}

export function validateNode(node, nodes = []) {
  if (!node.name) return "节点名称不能为空";
  if (node.name.length > 200) return "节点名称过长";
  if (nodes.some((other) => other.name === node.name && other.id !== node.id)) return `节点名称 "${node.name}" 已存在`;
  if (!/^https?:\/\//.test(node.hub)) return "Hub 必须是 http(s) 地址";
  if (!/^ntok_/.test(node.token)) return "Node Token 必须是 ntok_ 开头";
  if (!node.projectDir || !node.projectDir.startsWith("/")) return "项目目录必须是绝对路径";
  return undefined;
}

/** Load nodes, migrating the pre-UI single config once. */
export function loadNodes(env = process.env) {
  const path = registryPath(env);
  for (const candidate of [path, ...oldRegistryPaths(env)]) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      if (Array.isArray(parsed?.nodes)) {
        const nodes = parsed.nodes.map((n) => normalizeNode(n, { id: n.id, sessionId: n.sessionId, projectDir: n.projectDir }));
        if (candidate !== path) saveNodes(nodes, { path });
        return { path, nodes };
      }
    } catch { /* try the next candidate */ }
  }
  let nodes = [];
  for (const candidate of [legacyConfigPath(env), ...oldConfigPaths(env)]) {
    try {
      const legacy = JSON.parse(readFileSync(candidate, "utf8"));
      if (legacy?.alias && legacy?.hub && legacy?.token) {
        nodes = [normalizeNode({ ...legacy, name: legacy.alias, projectDir: process.cwd() })];
        break;
      }
    } catch { /* no legacy config here */ }
  }
  saveNodes(nodes, { path });
  return { path, nodes };
}

export function saveNodes(nodes, { path = registryPath(), env = process.env } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify({ version: 1, nodes }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function findNodeBySession(nodes, sessionId) {
  return nodes.find((node) => node.sessionId === sessionId);
}

// Project only the fields needed by the settings card. In particular,
// credentials used by the loop must never travel in a /nodes refresh.
export function publicNode(node, health) {
  return {
    id: node.id, nodeId: node.nodeId || null, name: node.name, hub: node.hub, networkId: node.networkId,
    projectDir: node.projectDir, sessionId: node.sessionId, provider: node.provider || null, model: node.model || null,
    createdAt: node.createdAt,
    status: health?.status ?? "stopped",
    lastError: health?.lastError ?? null,
  };
}
