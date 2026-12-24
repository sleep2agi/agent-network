import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { serveModel } from "./model.mjs";

const base = "http://127.0.0.1:9219";
const alias = "agent-b", id = "n_test19agentb";
const cfg = resolve(".anet/nodes", alias, "config.json");
const model = await serveModel();
let stage = "health", hub, agent;
class Assertion extends Error {}
function check(ok, label) {
  if (!ok) throw new Assertion(label);
  console.log("PASS " + label);
}
function launch(cmd, args, log, env) {
  const fd = openSync(log, "w");
  try {
    return spawn(cmd, args, {
      detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, ...env },
    });
  } finally {
    closeSync(fd);
  }
}
const alive = child => child.exitCode === null && child.signalCode === null;
async function wait(child, probe, label) {
  const end = Date.now() + 30_000;
  while (Date.now() < end && alive(child)) {
    const result = await probe();
    if (result) return result;
    await delay(100);
  }
  throw Error(label);
}
async function stop(child) {
  if (!child) return;
  if (alive(child)) child.kill("SIGTERM");
  for (let i = 0; i < 100 && alive(child); i++) await delay(50);
  try { process.kill(-child.pid, "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; }
  if (alive(child)) throw Error("shutdown");
}

async function api(path, token, body, status = 200, method = body ? "POST" : "GET") {
  const res = await fetch(base + path, {
    method, signal: AbortSignal.timeout(5000),
    headers: {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(token && { Authorization: "Bearer " + token }),
    },
    body: JSON.stringify(body),
  });
  // For a denied operation, a real successful result is a counterexample.
  // Unexpected HTTP failures or malformed responses never count as witnesses.
  if (res.status !== status && !(status !== 200 && res.status === 200)) throw Error();
  if (status !== 200) {
    const doc = await res.json();
    if (doc.ok !== (res.status === 200)) throw Error();
    return doc;
  }
  const raw = await res.text();
  if (path !== "/mcp" || !raw.startsWith("event:") && !raw.startsWith("data:")) return JSON.parse(raw);
  const lines = raw.split(/\r?\n/).filter(l => l.startsWith("data:"));
  return lines.map(l => JSON.parse(l.slice(5))).find(msg => msg.id === body.id);
}
async function mcp(token, name, args) {
  const id = randomUUID();
  const rpc = await api("/mcp", token, {
    jsonrpc: "2.0", id, method: "tools/call",
    params: { name, arguments: args },
  });
  if (rpc?.id !== id || rpc.jsonrpc !== "2.0" || rpc.error || !rpc.result || rpc.result.isError) throw Error("MCP " + name);
  return JSON.parse(rpc.result.content[0].text);
}

async function register(who) {
  const reg = await api("/api/auth/register", null, {
    username: "collab_" + who, email: who + "@example.test", password: "Aa1!" + randomUUID(),
  });
  check(reg.ok === true && reg.token?.startsWith("utok_"), "register user " + who);
  return reg.token;
}
async function issue(user, network_id, node_name, node_id) {
  const cred = await api("/api/auth/node-token", user, { network_id, node_name, node_id });
  check(cred.ok === true && cred.token?.startsWith("ntok_") && cred.node_id === node_id, "bound " + node_name);
  return cred.token;
}

for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]]) {
  process.once(signal, () => {
    for (const child of [agent, hub]) {
      if (child?.pid) try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }
    process.exit(code);
  });
}

async function run() {
  hub = launch("bun", [resolve("../server/src/index.ts")], "hub.log", {
    PORT: "9219", HOST: "127.0.0.1", NODE_ENV: "test",
    COMMHUB_DB: resolve("hub.db"), COMMHUB_UPLOADS_DIR: resolve("uploads"),
  });
  await wait(hub, async () => {
    try { return (await api("/health")).ok === true; }
    catch (e) { if (e.cause?.code !== "ECONNREFUSED") throw e; }
  }, "health");
  check(alive(hub), "Hub healthy");
  stage = "accounts";
  const a = await register("a");
  const net = await api("/api/networks", a, { name: "team-collab", description: "real collab network" });
  const network_id = net.network_id;
  check(net.ok === true && network_id?.startsWith("net_"), "A created team network");
  const sender = await issue(a, network_id, "agent-a", "n_test19agenta");
  const inv = await api(`/api/networks/${network_id}/invite`, a, { role: "member", max_uses: 1 });
  check(inv.ok === true && inv.invite_code?.startsWith("inv_"), "A created single-use invite");
  const b = await register("b");
  const join = { invite_code: inv.invite_code };
  const joined = await api("/api/networks/join", b, join);
  check(joined.ok === true && joined.network_id === network_id && joined.role === "member", "B joined as member");
  const members = (await api(`/api/networks/${network_id}/members`, a)).members;
  const memberB = members.find(m => m.username === "collab_b");
  check(members.some(m => m.username === "collab_a" && m.role === "owner") &&
    memberB?.role === "member" && !!memberB.user_id, "owner and member identities");
  const route = `/api/networks/${network_id}/members/${memberB.user_id}/agent-grants`;
  const denied = await api("/api/auth/node-token", b, { network_id, node_name: alias, node_id: id }, 400);
  check(denied.ok === false && denied.error === "restricted members cannot create network tokens" &&
    !denied.token, "restricted B cannot mint a node credential");
  const self = await api(route, b, { agent_access: "all" }, 403, "PUT");
  check(self.ok === false && self.error === "owner/admin required", "B cannot grant itself access");
  const grant = await api(route, a, { agent_access: "all" }, 200, "PUT");
  check(grant.ok === true && grant.user_id === memberB.user_id && grant.agent_access === "all" &&
    grant.restricted === false, "A authorized B");
  const recipient = await issue(b, network_id, alias, id);
  const c = await register("c");
  const reuse = await api("/api/networks/join", c, join, 400);
  const member = (await api("/api/auth/me", c)).networks.some(n => n.network_id === network_id);
  check(reuse.ok === false && reuse.error === "invite code fully used" && !member, "invite reuse denied");

  stage = "node config";
  mkdirSync(resolve(".anet/nodes", alias), { recursive: true });
  const runtime = "claude-agent-sdk";
  writeFileSync(cfg, JSON.stringify({
    network_id, alias, node_name: alias, node_id: id, hub: base, token: recipient,
    runtime, model: "claude-sonnet-4-5-20250929",
  }), { mode: 0o600 });
  const sessions = async () => (await api(`/api/status?network_id=${network_id}&include_node_id=1`, a)).sessions;
  const target = async () => (await sessions()).find(s => s.alias === alias && s.node_id === id);
  let lastId, lastPid;
  for (const phase of ["initial", "restart"]) {
    stage = phase + " registration";
    const file = phase + ".log";
    const log = () => readFileSync(file, "utf8");
    agent = launch("node", [resolve("../agent-node/dist/cli.js"), "--config", cfg, "--alias", alias, "--runtime", runtime], file, {
      ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "fixture-only",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_RETRIES: "0",
      DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1",
    });
    await wait(agent, () => log().includes("SSE connected"), "SSE");
    check(agent.pid !== lastPid && log().includes("启动") && log().includes("已注册到 CommHub"), phase + " process registered");
    const row = await target();
    check(row?.network_id === network_id && row.status === "idle" &&
      (!lastPid || !!JSON.parse(readFileSync(cfg, "utf8")).session), phase + " idle and SSE connected");
    if (!lastPid) {
      stage = "sender";
      const registered = await mcp(sender, "report_status", {
        alias: "agent-a", node_id: "n_test19agenta", resume_id: "agent-a-resume", status: "idle", network_id,
      });
      check(registered.ok === true, "A registered sender session");
    }
    stage = phase + " send_task";
    const task = "collab task from user A " + randomUUID();
    const sent = await mcp(sender, "send_task", { alias, from_session: "agent-a", task, network_id });
    const tid = sent.message_id;
    check(sent.ok === true && !!tid && tid !== lastId && sent.actual_to?.alias === alias &&
      sent.actual_to.network_id === network_id && sent.actual_to.to_node_id === id, phase + " MCP delivery");
    stage = phase + " reply";
    const receipt = await wait(agent, async () => {
      const query = await api(`/api/tasks?network_id=${network_id}&task_id=${tid}`, a);
      return query.tasks.find(t => t.task_id === tid && ["replied", "failed", "cancelled"].includes(t.status));
    }, "receipt");
    check(log().includes("← SSE new_task"), phase + " new_task event");
    check(log().includes(task), phase + " task in node log");
    const turn = model.turns.at(-1);
    check(model.turns.length === (lastId ? 2 : 1) && turn?.text.includes(task), phase + " exact prompt at provider");
    check(receipt.status === "replied" && receipt.network_id === network_id && receipt.content === task &&
      receipt.from_node_id === "n_test19agenta" && receipt.from_name === "agent-a" &&
      receipt.to_node_id === id && receipt.to_name === alias &&
      receipt.result === "[agent-b] " + turn.answer, phase + " correlated reply");
    await wait(agent, async () => (await target())?.status === "idle", "idle after reply");
    const rows = await sessions();
    const online = (name, node) => rows.filter(s => s.alias === name).length === 1 &&
      rows.some(s => s.alias === name && s.node_id === node && s.network_id === network_id && s.status === "idle");
    check(online("agent-a", "n_test19agenta") && online(alias, id), phase + " both agents online");

    stage = phase + " stop";
    lastId = tid;
    lastPid = agent.pid;
    await stop(agent);
    check(agent.exitCode === 0 && (await target())?.status === "offline", phase + " clean offline");
    agent = undefined;
  }
}

try {
  await run();
} catch (e) {
  console.error(e instanceof Assertion ? "FAIL: " + e.message : "ERROR: " + stage);
  process.exitCode = e instanceof Assertion ? 1 : 2;
} finally {
  try { await stop(agent); } finally {
    model.close();
    await stop(hub);
  }
}
