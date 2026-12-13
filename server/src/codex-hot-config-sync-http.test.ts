// #6184 — Regression proof for live codex-app-server-sdk hot config & model sync:
//   1. `update_node_config` accepts `flags.modelReasoningEffort` (incl. `persistent`)
//      for `runtime: "codex-app-server-sdk"` and classifies it as `apply_mode: "hot"`.
//   2. Subsequent `report_status` heartbeats that carry `config_snapshot.model`
//      without top-level `model` sync both `nodes.model` and `sessions.model`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNetworkTokenForNode, register } from "./auth.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-codex-6184-"));
const STAMP = Date.now();
let BASE = "";
let hub: any = null;
let NET = "";
let ntok = "";
let utok = "";
let ALIAS = "";
let NODE_ID = "";

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function rpc(method: string, params: any, token = ntok) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { ...auth(token), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: method, arguments: params } }),
  });
  const raw = await res.text();
  const line = raw.split("\n").find((l) => l.startsWith("data: "));
  const env = JSON.parse(line ? line.slice(6) : raw);
  return JSON.parse(env.result.content[0].text);
}

beforeAll(async () => {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
  process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
  process.env.HOST = "127.0.0.1";
  ALIAS = `codex-6184-${STAMP}`;
  NODE_ID = `n_codex6184_${STAMP}`;
  const reg = register(`u_codex6184_${STAMP}`, "Codex6184Passw0rd!x");
  utok = reg.token!;
  NET = reg.network_id!;
  const minted = createNetworkTokenForNode(reg.user!.user_id, NET, ALIAS, NODE_ID);
  expect(minted.ok).toBe(true);
  ntok = minted.token!;
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6184 codex-app-server-sdk effort validation & hot model sync", () => {
  test("accepts modelReasoningEffort on codex-app-server-sdk and syncs nodes.model + sessions.model from heartbeat snapshot", async () => {
    const resumeId = `sdk-${NODE_ID}`;
    const regReport = await rpc("report_status", {
      resume_id: resumeId,
      alias: ALIAS,
      node_id: NODE_ID,
      status: "idle",
      agent: "agent-node:codex-app-server",
      runtime: "codex-app-server-sdk",
      model: "gpt-6.1-sol",
      network_id: NET,
      config_snapshot: {
        model: "gpt-6.1-sol",
        codex_hot_config_capable: true,
        codex_models: ["gpt-6.3-astra", "gpt-6.1-sol"],
        codex_model_efforts: ["gpt-6.3-astra=low,medium,high,xhigh,max,ultra,persistent"],
      },
    });
    expect(regReport.ok).toBe(true);

    // 1. Hot-switching thinking effort on `codex-app-server-sdk` must NOT fail with invalid_patch.
    const cfgBefore = await (await fetch(`${BASE}/api/nodes/${NODE_ID}/config`, { headers: auth(utok) })).json() as any;
    const queued = await rpc("update_node_config", {
      node_id: NODE_ID,
      base_revision: cfgBefore.config_revision ?? 0,
      patch: { flags: { modelReasoningEffort: "persistent" } },
    }, utok);
    expect(queued.ok).toBe(true);
    expect(queued.apply_mode).toBe("hot");

    // 2. Heartbeat after hot model switch omits top-level `model` and puts the new model in config_snapshot.
    const hb = await rpc("report_status", {
      resume_id: resumeId,
      alias: ALIAS,
      node_id: NODE_ID,
      status: "idle",
      network_id: NET,
      config_snapshot: {
        model: "gpt-6.3-astra",
        codex_hot_config_capable: true,
        flags: { modelReasoningEffort: "persistent" },
      },
    });
    expect(hb.ok).toBe(true);

    const nodesRes = await (await fetch(`${BASE}/api/nodes?network_id=${NET}&node_id=${NODE_ID}`, { headers: auth(utok) })).json() as any;
    const nodeRow = (nodesRes.nodes || []).find((n: any) => n.node_id === NODE_ID);
    expect(nodeRow?.model).toBe("gpt-6.3-astra");

    const statusRes = await (await fetch(`${BASE}/api/status?network_id=${NET}&alias=${encodeURIComponent(ALIAS)}`, { headers: auth(utok) })).json() as any;
    const sessRow = (statusRes.sessions || []).find((s: any) => s.alias === ALIAS);
    expect(sessRow?.model).toBe("gpt-6.3-astra");
  });
});
