import { DAEMON_RECONNECT_GRACE_MS, observeDaemonReport } from "./daemon-reachability.js";
// #5891 — Real Hub HTTP/MCP end-to-end test:
// When a daemon-created claude-agent-sdk child calls report_status with
// agent="agent-node:claude" (no config_snapshot.runtime), Hub stores
// nodes.runtime="claude-sdk". clone_node must still resolve createRow.runtime
// ("claude-agent-sdk") and dispatch cleanly, while an adopted node with only
// nodes.runtime="claude-sdk" and no snapshot.runtime is refused as ambiguous.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "clone-runtime-http-"));
process.env.COMMHUB_DB = join(dir, "hub.db");
process.env.COMMHUB_AUTH_TOKEN = "clone-runtime-http-master";

let hub: { stop: (closeActiveConnections?: boolean) => void; port: number };
let base = "";
let db: any;
let owner: any;
let daemonNodeId = "node_daemon_rt_http";
let daemonAlias = "rt-http-daemon";
let childToken = "";

async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  const wire = JSON.parse(dataLine ? dataLine.slice(6) : text);
  if (wire.error) throw new Error(`MCP error: ${JSON.stringify(wire.error)}`);
  return JSON.parse(wire.result.content[0].text);
}

beforeAll(async () => {
  ({ db } = await import("./db.js"));
  const { generateNetworkToken, hashToken, generateId } = await import("./db.js");
  const { register } = await import("./auth.js");
  const srv = await import("./server.js");
  hub = srv.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  owner = register(`rt_owner_${Date.now()}`, "RtFixture-Strong1!");
  expect(owner.ok).toBe(true);

  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, hostname, config_snapshot, lifecycle_state, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, 'rt-host', ?4, 'active', datetime('now'), datetime('now'))`,
    [
      daemonNodeId,
      daemonAlias,
      owner.network_id,
      JSON.stringify({ role: "host_supervisor", daemon_capabilities: { can_create_nodes: true, runtimes_supported: ["claude-agent-sdk"] } }),
    ],
  );

  // Seed a pending daemon create_node request + child token (same wire flow as create_node).
  childToken = generateNetworkToken();
  const childTokId = generateId("tok");
  db.run(
    `INSERT INTO api_tokens (token_id, user_id, network_id, scope, name, token_hash, role, node_identity_epoch)
     VALUES (?1, ?2, ?3, 'network', 'node:rt-claude-src', ?4, 'child', 2)`,
    [childTokId, owner.user.user_id, owner.network_id, hashToken(childToken)],
  );
  db.run(
    `INSERT INTO node_create_requests
       (request_id, daemon_node_id, child_name, network_id, runtime, model, flags_json, env_keys, status, child_token_id, created_at, created_by_token)
     VALUES ('cr_rt_claude_src', ?1, 'rt-claude-src', ?2, 'claude-agent-sdk', 'claude-sonnet-4-5', '{}', '[]', 'delivered', ?3, ?4, 'tok_owner')`,
    [daemonNodeId, owner.network_id, childTokId, Date.now()],
  );
}, 30_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
});

test("real Hub: report_status(agent='agent-node:claude') stores nodes.runtime='claude-sdk', then clone_node dispatches as claude-agent-sdk", async () => {
  const srcNodeId = "node_rt_claude_src";
  const rep = await mcp(childToken, "report_status", {
    resume_id: `sdk-${srcNodeId}`,
    alias: "rt-claude-src",
    node_id: srcNodeId,
    node_name: "rt-claude-src",
    status: "idle",
    agent: "agent-node:claude",
    model: "claude-sonnet-4-5",
    network_id: owner.network_id,
    // Matches real agent-node buildConfigSnapshot(): no `runtime` key in config_snapshot.
    config_snapshot: { model: "claude-sonnet-4-5", flags: {}, config_revision: 0, role: null, channels: [] },
  });
  expect(rep.ok).toBe(true);

  const storedNode = db.get("SELECT runtime FROM nodes WHERE node_id = ?1", srcNodeId) as { runtime: string | null } | null;
  expect(storedNode?.runtime).toBe("claude-sdk");

  const finalized = db.get(
    "SELECT status, child_node_id, runtime FROM node_create_requests WHERE request_id = 'cr_rt_claude_src'",
  ) as { status: string; child_node_id: string | null; runtime: string } | null;
  expect(finalized).toEqual({ status: "succeeded", child_node_id: srcNodeId, runtime: "claude-agent-sdk" });

  const clone = () => mcp(owner.token, "clone_node", {
    source_node_id: srcNodeId,
    daemon_node_id: daemonNodeId,
    name: "rt-claude-copy",
    copy_session: false,
    copy_secrets: false,
    workdir_policy: "new_empty",
    network_id: owner.network_id,
  });
  const daemon = { alias: daemonAlias, node_id: daemonNodeId, network_id: owner.network_id };
  observeDaemonReport(daemon, false, performance.now() - DAEMON_RECONNECT_GRACE_MS);
  try {
    expect(await clone()).toMatchObject({ ok: false, error: "daemon_unreachable", daemon_node_id: daemonNodeId });
    expect(db.get("SELECT request_id FROM node_create_requests WHERE child_name='rt-claude-copy'")).toBeFalsy();
  } finally {
    observeDaemonReport(daemon, true);
  }
  const cloned = await clone();
  expect(cloned.ok).toBe(true);
  expect(typeof cloned.request_id).toBe("string");

  const queued = db.get(
    "SELECT runtime, child_name FROM node_create_requests WHERE request_id = ?1",
    cloned.request_id,
  ) as { runtime: string; child_name: string } | null;
  expect(queued).toEqual({ runtime: "claude-agent-sdk", child_name: "rt-claude-copy" });
});

test("real Hub: adopted node with only nodes.runtime='claude-sdk' and no snapshot.runtime is refused as source_runtime_ambiguous", async () => {
  const { generateNetworkToken, hashToken, generateId } = await import("./db.js");
  const adoptedTok = generateNetworkToken();
  const adoptedTokId = generateId("tok");
  const adoptedId = "node_rt_claude_adopted";
  db.run(
    `INSERT INTO api_tokens (token_id, user_id, network_id, scope, name, token_hash, role, node_identity_epoch)
     VALUES (?1, ?2, ?3, 'network', 'node:rt-claude-adopted', ?4, 'member', 2)`,
    [adoptedTokId, owner.user.user_id, owner.network_id, hashToken(adoptedTok)],
  );
  const rep = await mcp(adoptedTok, "report_status", {
    resume_id: `sdk-${adoptedId}`,
    alias: "rt-claude-adopted",
    node_id: adoptedId,
    node_name: "rt-claude-adopted",
    status: "idle",
    agent: "agent-node:claude",
    network_id: owner.network_id,
    config_snapshot: { model: "claude-sonnet-4-5", flags: {}, config_revision: 0, role: null, channels: [] },
  });
  expect(rep.ok).toBe(true);
  db.run(
    `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
     VALUES ('adopt_rt_claude', ?1, ?2, ?3, '/tmp/ws', ?4, 'active', 1, 1)`,
    [owner.network_id, adoptedId, daemonNodeId, owner.user.user_id],
  );

  const cloned = await mcp(owner.token, "clone_node", {
    source_node_id: adoptedId,
    daemon_node_id: daemonNodeId,
    name: "rt-claude-adopted-copy",
    copy_session: false,
    copy_secrets: false,
    workdir_policy: "new_empty",
    network_id: owner.network_id,
  });
  expect(cloned.ok).toBe(false);
  expect(cloned.error).toBe("source_runtime_ambiguous");
  expect(cloned.reported_runtime).toBe("claude-sdk");
  expect(cloned.hint).toBe("这个节点不是通过本机管理进程建的，暂时不能 Fork。请在同一台机器用 App 新建一个节点，再把需要的内容交接过去。");
});
