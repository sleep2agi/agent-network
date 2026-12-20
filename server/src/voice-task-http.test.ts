import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "voice-task-"));
process.env.COMMHUB_DB ||= join(root, "test.db");
process.env.COMMHUB_UPLOADS_DIR = join(root, "uploads");
let hub: ReturnType<typeof Bun.serve>;
let base = "", net = "", account = "", agent = "", other = "";
const alias = "call-example", nodeId = "n_call_example";
const task = "检查上一次构建。";
const meta = { client_request_id: "dreq_12345678123456781234567812345678", voice_target_id: nodeId, source: "dashboard-chat" };

async function post(token: string, path: string, body: object) {
  return fetch(base + path, {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26" },
    body: JSON.stringify(body),
  });
}

async function send(patch: object = {}, token = account) {
  const response = await post(token, "/api/voice/tasks", { alias, network_id: net, task, meta, ...patch });
  return { status: response.status, data: await response.json() as any };
}

beforeAll(async () => {
  const { createNetworkTokenForNode, register, addNetworkMember } = await import("./auth.js");
  register("call_bootstrap", "Call-Example-1!");
  const user = register("call_member", "Call-Example-2!");
  account = user.token!;
  net = user.network_id!;
  const second = register("call_second", "Call-Example-3!");
  other = second.network_id!;
  addNetworkMember(other, user.user!.user_id, "admin");
  agent = createNetworkTokenForNode(user.user!.user_id, net, alias, nodeId).token!;
  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = "http://127.0.0.1:" + hub.port;
  const report = await post(agent, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "report_status", arguments: { alias, node_id: nodeId, resume_id: "sdk-" + nodeId,
      status: "idle", network_id: net, config_snapshot: { voice_control_v1: true, runtime: "codex-app-server" } } } });
  expect((await report.text()).includes("isError\":true")).toBe(false);
}, 30000);

afterAll(() => { hub?.stop(true); rmSync(root, { recursive: true, force: true }); });

test("the call uses a human, a specific network and employee, and one request id", async () => {
  const cfg = await fetch(base + "/api/voice/config?network_id=" + net, { headers: { Authorization: "Bearer " + account } });
  expect((await cfg.json() as any).voice_tasks_v1).toBe(true);
  expect((await send({}, agent)).status).toBe(403);
  expect((await send({ from: "someone_else" })).status).toBe(403);
  expect((await send({ meta: { source: "dashboard-chat", voice_target_id: nodeId } })).status).toBe(400);
  expect((await send({ meta: { ...meta, client_request_id: "dreq_call-second-12345678" } })).status).toBe(400);
  expect((await send({ meta: { ...meta, voice_target_id: "n_replaced" } })).status).toBe(409);
  expect((await send({ network_id: other })).status).toBe(404);
  const { db } = await import("./db.js");
  expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE content=?1", task)?.n).toBe(0);
  const first = await send();
  expect(first.status).toBe(200);
  expect(first.data.task_id).toBeTruthy();
  expect(first.data.voice_control_v1).toBe(true);
  expect((await send()).data.task_id).toBe(first.data.task_id);
  expect((await send({ task: "altered" })).status).toBe(409);
  expect(db.all("SELECT to_node_id, network_id FROM tasks WHERE content=?1", task)).toEqual([{ to_node_id: nodeId, network_id: net }]);
});

test("a bound, live task accepts one matching worker acknowledgement, never a general inbox control", async () => {
  const { db } = await import("./db.js");
  const sent = await send({ task: "Review latest example", meta: { ...meta, client_request_id: "dreq_abcdef0123456789abcdef0123456789" } });
  const taskId = sent.data.task_id;
  expect(sent.data.voice_control_v1).toBe(true);
  const path = "/api/voice/control";
  const control = { network_id: net, node_id: nodeId, task_id: taskId, operation: "steer",
    request_id: "test-f1", text: "latest run only", thread_id: "thread-A", turn_id: "A" };
  expect((await post(account, path, control)).status).toBe(409);
  db.run("UPDATE tasks SET thread_id='thread-A',turn_id='A',status='running' WHERE task_id=?1", [taskId]);
  expect((await post(account, path, control)).status).toBe(409);
  db.run("UPDATE tasks SET consumed_at=datetime('now') WHERE task_id=?1", [taskId]);
  expect((await post(agent, path, control)).status).toBe(403);
  expect((await post(account, path, { ...control, network_id: other })).status).toBe(409);
  expect((await post(account, path, { ...control, turn_id: "B" })).status).toBe(409);
  expect((await post(account, path, { ...control, node_id: "other" })).status).toBe(409);
  const signal = AbortSignal.timeout(3600);
  const res = await fetch(base + "/events/" + alias, { headers: { Authorization: "Bearer " + agent }, signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  async function nextControl() {
    let data = "";
    while (!data.includes('"type":"voice_control"')) {
      const frame = await reader.read();
      if (frame.done) throw new Error("SSE closed");
      data += new TextDecoder().decode(frame.value);
    }
    const event = data.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6))).find(e => e.type === "voice_control");
    expect(Object.keys(event).sort()).toEqual(["request_id", "type"]);
    return { request_id: event.request_id };
  }
  try {
    const waiting = post(account, path, control);
    const request = await nextControl();
    expect((await post(account, path + "/claim", request)).status).toBe(403);
    const claim = await post(agent, path + "/claim", request);
    expect(claim.status).toBe(200);
    expect(await claim.json()).toMatchObject({ task_id: taskId, text: control.text, thread_id: "thread-A", turn_id: "A" });
    expect((await post(agent, path + "/claim", request)).status).toBe(409);
    expect((await post(agent, path + "/ack", { ...request, result: "applied" })).status).toBe(200);
    expect(await (await waiting).json()).toEqual({ ok: true, result: "applied" });
    expect((await post(account, path, control)).status).toBe(409);
    const uncertain = post(account, path, { ...control, request_id: "lost-result" });
    const claimed = await nextControl();
    expect((await post(agent, path + "/claim", claimed)).status).toBe(200);
    expect((await post(agent, path + "/ack", { ...claimed, result: "unknown" })).status).toBe(200);
    const unconfirmed = await uncertain;
    expect(unconfirmed.status).toBe(202);
    expect(await unconfirmed.json()).toEqual({ ok: false, result: "unknown" });
    const changed = post(account, path, { ...control, request_id: "finished-in-flight" });
    const stale = await nextControl();
    db.run("UPDATE tasks SET status='replied' WHERE task_id=?1", [taskId]);
    expect((await post(agent, path + "/claim", stale)).status).toBe(409);
    expect((await changed).status).toBe(409);
    expect((await post(account, path, { ...control, request_id: "test-f2", operation: "interrupt", text: "" })).status).toBe(409);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM inbox WHERE content=?1", control.text)?.n).toBe(0);
  } finally { await reader.cancel().catch(() => {}); }
});
