// Durable per-node identity and model selection.
// The Hub node_id must survive restarts; the selected model is changed from the
// ANet App and applies to subsequent DSH turns.
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export function statePathFor(cfg) {
  return join(dirname(cfg.ledgerPath), "state.json");
}

export function newNodeId() {
  return `node_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

export function loadState(cfg, fallbackSelection) {
  const path = statePathFor(cfg);
  let stored = {};
  try { stored = JSON.parse(readFileSync(path, "utf8")); } catch { /* first run */ }
  const configuredId = cfg.nodeId?.trim() ?? "";
  if (configuredId && !NODE_ID_RE.test(configuredId)) throw new Error(`invalid nodeId: ${configuredId}`);
  const storedId = typeof stored.nodeId === "string" ? stored.nodeId.trim() : "";
  if (storedId && !NODE_ID_RE.test(storedId)) throw new Error(`invalid stored nodeId in ${path}`);
  if (configuredId && storedId && configuredId !== storedId) {
    throw new Error(`configured nodeId ${configuredId} does not match stored nodeId ${storedId}`);
  }
  const nodeId = configuredId || storedId || newNodeId();
  const provider = typeof stored.provider === "string" && stored.provider ? stored.provider : fallbackSelection.provider;
  const model = typeof stored.model === "string" && stored.model ? stored.model : fallbackSelection.model;
  const state = {
    nodeId,
    provider,
    model,
    projectDir: cfg.projectDir,
    path,
  };
  saveState(state);
  return state;
}

export function saveState(state) {
  mkdirSync(dirname(state.path), { recursive: true, mode: 0o700 });
  writeFileSync(state.path, `${JSON.stringify({
    nodeId: state.nodeId,
    provider: state.provider,
    model: state.model,
  }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(state.path, 0o600);
}
