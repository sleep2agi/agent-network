// Docker only. The Hub, daemon, CLI and tmux server are real. The last
// agent-node in the worker directory is a non-receiving, credential-free stub.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const home = process.env.HOME!;
assert(home.startsWith("/tmp/r-") && existsSync("/.dockerenv") && !process.env.TMUX);
assert.equal(process.env.ANET_TMUX_SOCKET, join(home, "server.sock"));
assert.equal(process.env.COMMHUB_DB, join(home, "hub.db"));
const { bootServer } = await import("../../server/src/server.ts");
const listen = (port: number) => bootServer({ port, hostname: "127.0.0.1" });
let server = listen(0);
const port = server.port!, hub = "http://127.0.0.1:" + port;
const desk = join(home, "desk"), worker = join(home, "worker");
const put = (path: string, obj: unknown) => writeFileSync(path, JSON.stringify(obj), { mode: 0o600 });

async function request(path: string, token?: string, body?: unknown) {
  const res = await fetch(hub + path, {
    method: body ? "POST" : "GET", signal: AbortSignal.timeout(5000),
    headers: { ...(token ? { authorization: "Bearer " + token } : {}),
      "Content-Type": "application/json", accept: "application/json, text/event-stream" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw Error(path + " HTTP " + res.status);
  const text = await res.text();
  return JSON.parse(text.startsWith("event:") ? text.split("data: ")[1].split("\n")[0] : text);
}

let daemon: ReturnType<typeof spawn> | undefined;
try {
  const user = await request("/api/auth/register", undefined, {
    username: "recoverytest", password: randomUUID() + "Xx8!", email: "fixture@example.test",
  });
  const me = await request("/api/auth/me", user.token);
  const network = me.networks[0].network_id;
  async function enroll(alias: string, id: string, root: string, supervisor = false) {
    const auth = await request("/api/auth/node-token", user.token, { network_id: network, node_name: alias });
    const dir = join(root, ".anet/nodes", alias);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const cfg = join(dir, "config.json");
    put(cfg, { node_id: id, node_name: alias, alias, network_id: network, hub, token: auth.token,
      runtime: supervisor ? "claude-agent-sdk" : "antigravity-acp",
      ...(supervisor ? { role: "host_supervisor", daemonExtraPath: [join(home, "stubs")] } : {}) });
    return { cfg, dir, alias, id, token: auth.token };
  }
  const d = await enroll("desk", "n_syntheticdaemon", desk, true);
  const n = await enroll("review", "n_syntheticnode", worker);
  put(join(d.dir, "recovery.json"), { version: 1, daemon_node_id: d.id, on_connect: true,
    nodes: [{ alias: n.alias, node_id: n.id, workdir: "worker" }] });
  put(join(n.dir, ".lifecycle-owner.json"), { schema: 1, generation: "old", state: "starting",
    processes: [{ pid: 99999999, role: "wrapper", birth: "gone" }] });
  const result = await request("/mcp", n.token, { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "report_status", arguments: {
      node_id: n.id, node_name: n.alias, resume_id: "sdk-" + n.id, alias: n.alias,
      agent: "agent-node:antigravity", status: "idle", server: hostname(), hostname: hostname(),
      config_path: n.cfg, project_dir: worker,
    } } });
  assert(!result.error && !result.result?.isError, "manual registration");
  daemon = spawn("/usr/local/bin/node", [join(home, "agent-node/dist/cli.js"), "--alias", d.alias,
    "--config", d.cfg, "--runtime", "claude-agent-sdk"], { cwd: desk, env: {
      ...process.env, COMMHUB_ALIAS: d.alias, COMMHUB_NODE_ID: d.id, COMMHUB_TOKEN: d.token,
      COMMHUB_URL: hub, ANET_BIN_ABS: join(home, "agent-network/dist/bin/anet.cjs"),
      ANET_DAEMON_ALLOW_ENV_BIN: "1", ANET_CONFIG_UPDATE_CAPABLE: "1",
    } });
  let connects = 0;
  const states: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const limit = setTimeout(() => reject(Error("daemon timeout " + JSON.stringify({connects, states}))), 25000);
    const onLine = (line: string) => {
      if (line.includes("SSE connected")) connects++;
      const state = /\[daemon-recover\].*review=([a-z_]+)/.exec(line)?.[1];
      if (!state) return;
      states.push(state);
      if (states.length === 1) {
        server.stop(true);
        server = listen(port);
      } else {
        clearTimeout(limit);
        resolve();
      }
    };
    for (const input of [daemon!.stdout!, daemon!.stderr!]) createInterface({ input }).on("line", onLine);
    daemon!.on("exit", () => reject(Error("daemon exited before verification")));
  });
  assert.equal(connects, 2);
  assert.deepEqual(states, ["pending", "connection_missing"]);
  assert.equal(readFileSync(join(worker, "started"), "utf8"), "started\n");
  console.log("PASS two real SSE connections, one worker, no false receiver");
} finally {
  daemon?.kill();
  server.stop(true);
}
