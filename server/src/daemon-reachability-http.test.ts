import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DAEMON_RECONNECT_GRACE_MS as GRACE, daemonUnreachable, daemonStreamChanged,
  observeDaemonReport, daemonCreateStatus,
} from "./daemon-reachability";

const dir = mkdtempSync(join(tmpdir(), "daemon-reachability-"));
const previous = process.env.COMMHUB_DB;
const alias = "daemon-stream-" + Date.now();
const nodeId = "n_" + alias;
let hub: ReturnType<typeof import("./server.js").bootServer>;
let db: typeof import("./db.js").db;
let base: string, owner: string, token: string, network: string;
const spec = { name: "child-3827", runtime: "opencode-cli" };

beforeAll(async () => {
  process.env.COMMHUB_DB = join(dir, "test.db");
  ({ db } = await import("./db.js"));
  const { register, createNetworkTokenForNode } = await import("./auth.js");
  const account = register("reach_" + Date.now(), "Fixture-reach-3827!");
  if (!account.ok || !account.user || !account.token || !account.network_id) throw Error("missing owner");
  owner = account.token;
  network = account.network_id;
  const daemon = createNetworkTokenForNode(account.user.user_id, network, alias, nodeId);
  if (!daemon.ok || !daemon.token) throw Error("missing daemon");
  token = daemon.token;
  const { bootServer } = await import("./server.js");
  hub = bootServer({ hostname: "127.0.0.1", port: 0 });
  base = "http://127.0.0.1:" + hub.port;
}, 30_000);

afterAll(() => {
  hub?.stop(true);
  if (previous === undefined) delete process.env.COMMHUB_DB;
  else process.env.COMMHUB_DB = previous;
  rmSync(dir, { recursive: true, force: true });
});

async function call(bearer: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.text();
  expect(res.status).toBe(200);
  const response = JSON.parse(body.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? body);
  if (response.error) throw Error("unexpected MCP error " + response.error.code);
  return JSON.parse(response.result.content[0].text);
}

async function heartbeat() {
  const result = await call(token, "report_status", {
    alias, node_id: nodeId, resume_id: "r_" + nodeId, status: "idle",
    config_snapshot: { role: "host_supervisor", daemon_capabilities: { can_create_nodes: true } },
  });
  expect(result.ok).toBe(true);
}

async function picker() {
  const res = await fetch(base + "/api/host-supervisors?network_id=" + network, { headers: { Authorization: "Bearer " + owner } });
  expect(res.status).toBe(200);
  const body = await res.json() as { daemons: {daemon_node_id: string}[] };
  return body.daemons.find(d => d.daemon_node_id === nodeId);
}

function totals() {
  return ["api_tokens", "node_create_requests"].map(table =>
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM " + table + " WHERE network_id=?1", network)?.n);
}

test("#3827 live HTTP alone cannot keep a broken daemon selectable or enqueue a create", async () => {
  let t = Math.ceil(performance.now());
  const clock = spyOn(performance, "now").mockImplementation(() => t);
  const { createSSEStream } = await import("./push.js");
  const monitor = createSSEStream(alias, network);
  const abort = new AbortController();
  try {
    await heartbeat();
    t += GRACE - 1;
    expect(await picker()).toMatchObject({ online: true, can_create_nodes: true });
    await heartbeat();
    t += 2;
    const blocked = { online: true, can_create_nodes: false, create_nodes_blocked_reason: "daemon_unreachable" };
    expect(await picker()).toMatchObject(blocked);
    const list = await call(owner, "list_host_supervisors", { network_id: network });
    expect(list.daemons.find((d: {daemon_node_id: string}) => d.daemon_node_id === nodeId)).toMatchObject(blocked);
    const before = totals();
    const create = () => call(owner, "create_node", { network_id: network, daemon_node_id: nodeId, node_spec: spec });
    expect(await create()).toMatchObject({ ok: false, error: "daemon_unreachable", daemon_node_id: nodeId });
    expect(totals()).toEqual(before);

    // A real owner SSE connection restores service without waiting for another report.
    const stream = await fetch(base + "/events/" + alias, { signal: abort.signal, headers: { Authorization: "Bearer " + token } });
    expect(stream.status).toBe(200);
    expect(await picker()).toMatchObject({ online: true, can_create_nodes: true });
    await heartbeat();
    t += GRACE + 1;
    expect(await picker()).toMatchObject({ online: true, can_create_nodes: true });
    expect((await create()).ok).toBe(true);
    expect(totals()).toEqual(before.map(n => n! + 1));

    // A real disconnect starts its own grace period. An ordinary monitor
    // with the same alias remains connected for this entire test.
    const { hasNodeSubscriber } = await import("./push.js");
    abort.abort();

    const deadline = Date.now() + 1_500;
    while (hasNodeSubscriber(alias, network, nodeId) && Date.now() < deadline) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(hasNodeSubscriber(alias, network, nodeId)).toBe(false);
    expect(await picker()).toMatchObject({ can_create_nodes: true });
    t += GRACE;
    expect(await picker()).toMatchObject(blocked);
  } finally {
    clock.mockRestore();
    await monitor.body?.cancel();
    abort.abort();
  }
}, 15_000);

test("#3827 disconnect starts fresh grace, reconnect resets it, identities never cross", () => {
  const d = { alias: "isolated", node_id: "reach-3827", network_id: "A" };
  const ready = { role: "host_supervisor", daemon_capabilities: { can_create_nodes: true } };
  const at = Math.floor(performance.now()) - GRACE * 3;
  observeDaemonReport(d, true, at);
  daemonStreamChanged(d, false, at);
  daemonStreamChanged(d, false, at + GRACE / 2);
  for (const other of [{ ...d, network_id: "B" }, { ...d, alias: "other" }, { ...d, node_id: "different" }]) {
    daemonStreamChanged(other, true, at + GRACE);
    expect(daemonUnreachable(other, true)).toBe(false);
  }
  expect(daemonUnreachable(d, true, at + GRACE - 1)).toBe(false);
  expect(daemonUnreachable(d, true, at + GRACE)).toBe(true);
  expect(daemonCreateStatus(d, JSON.stringify(ready))).toEqual({ can_create_nodes: false, create_nodes_blocked_reason: "daemon_unreachable" });
  expect(daemonCreateStatus(d, { role: "host_supervisor" })).toEqual({});
  expect(daemonCreateStatus(d, "{")).toEqual({});
  expect(daemonUnreachable(d, false)).toBe(false);
  daemonStreamChanged(d, true);
  expect(daemonCreateStatus(d, ready)).toEqual({ can_create_nodes: true });
});
