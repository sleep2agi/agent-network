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

test("voice tasks jump ahead of scheduler/normal queues and inject oral protocol only in get_inbox while keeping tasks/messages pure", async () => {
  const { db } = await import("./db.js");
  const { VOICE_CALL_PROTOCOL_BLOCK, VOICE_CALL_PROTOCOL_HEADER } = await import("./voice-control.js");

  // Clean out earlier tests' pending inbox rows for this alias so ordering assertions are deterministic.
  db.run("UPDATE inbox SET acked = 1 WHERE session_name = ?1", [alias]);

  async function callMcp(token: string, name: string, args: Record<string, unknown>) {
    const res = await post(token, "/mcp", {
      jsonrpc: "2.0",
      id: Math.floor(Math.random() * 100000),
      method: "tools/call",
      params: { name, arguments: args },
    });
    const text = await res.text();
    const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
    const payload = JSON.parse(dataLine ? dataLine.slice(6) : text);
    return JSON.parse(payload.result.content[0].text);
  }

  // 1. Seed pending scheduler (normal + high), ordinary normal dashboard chat, low task, and spoofed voice_call attempt.
  const schedNormalId = "sched_normal_6563";
  const schedHighId = "sched_high_6563";
  db.run(
    `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, from_session, requires_response, network_id, meta_json, created_at)
     VALUES (?1, ?1, ?2, ?3, 'task', 'normal', '定时巡检（normal）', 'scheduler', 'reply', ?4, NULL, '2026-01-01 00:00:01')`,
    [schedNormalId, alias, nodeId, net],
  );
  db.run(
    `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, from_session, requires_response, network_id, meta_json, created_at)
     VALUES (?1, ?1, ?2, ?3, 'task', 'high', '定时巡检（high）', 'scheduler', 'reply', ?4, NULL, '2026-01-01 00:00:02')`,
    [schedHighId, alias, nodeId, net],
  );

  const normalChat = await post(account, "/api/task", {
    alias,
    network_id: net,
    priority: "normal",
    task: "普通聊天任务",
    meta: { source: "dashboard-chat", client_request_id: "dreq_00000000000000000000000000000001" },
  });
  expect(normalChat.status).toBe(200);
  const normalChatId = (await normalChat.json() as any).task_id;

  const spoofed = await post(account, "/api/task", {
    alias,
    network_id: net,
    priority: "low",
    task: "尝试伪造语音标记",
    meta: { source: "dashboard-chat", client_request_id: "dreq_00000000000000000000000000000002", voice_call: true },
  });
  expect(spoofed.status).toBe(200);
  const spoofedId = (await spoofed.json() as any).task_id;

  // Voice endpoint rejects explicit low priority downgrade.
  expect((await send({ priority: "low", task: "不允许降级", meta: { ...meta, client_request_id: "dreq_00000000000000000000000000000003" } })).status).toBe(400);

  // 2. Dispatch live voice-call task (omitting priority to mirror existing 0.2.760/0.2.761 clients).
  const spokenText = "帮我看一下服务有没有异常";
  const voiceReqId = "dreq_00000000000000000000000000006563";
  const voiceRes = await send({ task: spokenText, meta: { ...meta, client_request_id: voiceReqId } });
  expect(voiceRes.status).toBe(200);
  const voiceTaskId = voiceRes.data.task_id as string;

  // Idempotent replay works with both omitted priority and explicit high priority.
  const replayDefault = await send({ task: spokenText, meta: { ...meta, client_request_id: voiceReqId } });
  expect(replayDefault.status).toBe(200);
  expect(replayDefault.data.task_id).toBe(voiceTaskId);
  expect(replayDefault.data.idempotent_replay).toBe(true);
  const replayHigh = await send({ priority: "high", task: spokenText, meta: { ...meta, client_request_id: voiceReqId } });
  expect(replayHigh.status).toBe(200);
  expect(replayHigh.data.task_id).toBe(voiceTaskId);

  // 3. Verify human_first get_inbox (used by agent-node): voice task is #0 ahead of scheduler (even high!), normal chat, and low task.
  const humanInbox = await callMcp(agent, "get_inbox", { alias, limit: 10, human_first: true });
  expect(humanInbox.ok).toBe(true);
  expect(humanInbox.messages[0].id).toBe(voiceTaskId);
  expect(humanInbox.messages[0].priority).toBe("high");
  expect(humanInbox.messages[0].meta?.voice_call).toBe(true);
  expect(humanInbox.messages[0].content).toBe(`${VOICE_CALL_PROTOCOL_BLOCK}\n\n${spokenText}`);
  expect(humanInbox.messages.map((m: any) => m.id).indexOf(voiceTaskId))
    .toBeLessThan(humanInbox.messages.map((m: any) => m.id).indexOf(schedHighId));
  expect(humanInbox.messages.map((m: any) => m.id).indexOf(voiceTaskId))
    .toBeLessThan(humanInbox.messages.map((m: any) => m.id).indexOf(schedNormalId));
  expect(humanInbox.messages.map((m: any) => m.id).indexOf(voiceTaskId))
    .toBeLessThan(humanInbox.messages.map((m: any) => m.id).indexOf(normalChatId));

  // Non-voice / spoofed tasks must NOT receive voice_call flag or oral protocol.
  const spoofedRow = humanInbox.messages.find((m: any) => m.id === spoofedId);
  expect(spoofedRow?.meta?.voice_call).toBeUndefined();
  expect(spoofedRow?.content).toBe("尝试伪造语音标记");

  // Plain get_inbox: voice task (high) jumps ahead of scheduler (normal), normal chat, and low task.
  const plainInbox = await callMcp(agent, "get_inbox", { alias, limit: 10 });
  const plainIds = plainInbox.messages.map((m: any) => m.id);
  expect(plainIds.indexOf(voiceTaskId)).toBeLessThan(plainIds.indexOf(schedNormalId));
  expect(plainIds.indexOf(voiceTaskId)).toBeLessThan(plainIds.indexOf(normalChatId));
  expect(plainIds.indexOf(voiceTaskId)).toBeLessThan(plainIds.indexOf(spoofedId));
  const plainVoice = plainInbox.messages.find((m: any) => m.id === voiceTaskId);
  expect(plainVoice.content).toBe(`${VOICE_CALL_PROTOCOL_BLOCK}\n\n${spokenText}`);
  expect(plainVoice.meta?.voice_call).toBe(true);

  // Direct message_id get_inbox also injects the oral protocol.
  const directInbox = await callMcp(agent, "get_inbox", { alias, message_id: voiceTaskId });
  expect(directInbox.messages).toHaveLength(1);
  expect(directInbox.messages[0].content).toBe(`${VOICE_CALL_PROTOCOL_BLOCK}\n\n${spokenText}`);
  expect(directInbox.messages[0].meta?.voice_call).toBe(true);

  // 4. Verify REST /api/tasks/:id, /api/tasks, and /api/messages stay 100% pure user speech (no protocol leak into chat bubbles).
  const taskDetailRes = await fetch(`${base}/api/tasks/${voiceTaskId}`, { headers: { Authorization: "Bearer " + account } });
  expect(taskDetailRes.status).toBe(200);
  const taskDetail = await taskDetailRes.json() as any;
  expect(taskDetail.task.content).toBe(spokenText);
  expect(taskDetail.task.priority).toBe("high");
  expect(taskDetail.task.content).not.toContain(VOICE_CALL_PROTOCOL_HEADER);

  const tasksListRes = await fetch(`${base}/api/tasks?to=${encodeURIComponent(alias)}&network_id=${encodeURIComponent(net)}`, {
    headers: { Authorization: "Bearer " + account },
  });
  expect(tasksListRes.status).toBe(200);
  const listedVoice = ((await tasksListRes.json() as any).tasks as any[]).find((t) => t.task_id === voiceTaskId);
  expect(listedVoice.content).toBe(spokenText);
  expect(listedVoice.priority).toBe("high");

  const messagesRes = await fetch(`${base}/api/messages?alias=${encodeURIComponent(alias)}&since=2020-01-01%2000:00:00`, {
    headers: { Authorization: "Bearer " + account },
  });
  expect(messagesRes.status).toBe(200);
  const listedMsg = ((await messagesRes.json() as any).messages as any[]).find((m) => m.id === voiceTaskId);
  expect(listedMsg.content).toBe(spokenText);
  expect(listedMsg.content).not.toContain(VOICE_CALL_PROTOCOL_HEADER);

  // 5. Simulate unmodified agent-node@2.5.6 calling report_status(working) with the wrapped inbox content:
  // Hub strips the protocol so tasks.status transitions to 'running' and sessions.task shows pure user speech.
  const workingReport = await callMcp(agent, "report_status", {
    alias,
    node_id: nodeId,
    resume_id: "sdk-" + nodeId,
    status: "working",
    task: humanInbox.messages[0].content,
    task_id: voiceTaskId,
    network_id: net,
  });
  expect(workingReport.ok).toBe(true);
  const updatedTask = db.get<{ status: string; started_at: string | null }>(
    "SELECT status, started_at FROM tasks WHERE task_id = ?1",
    [voiceTaskId],
  );
  expect(updatedTask?.status).toBe("running");
  expect(updatedTask?.started_at).toBeTruthy();
  const sessionRow = db.get<{ task: string | null }>(
    "SELECT task FROM sessions WHERE alias = ?1 AND network_id = ?2",
    [alias, net],
  );
  expect(sessionRow?.task).toBe(spokenText);
});
