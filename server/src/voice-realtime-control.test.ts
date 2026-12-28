// #6894 (parent #6527) — /api/voice/realtime direct_async control binding & voice_control_v1.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-voice-rt-ctrl-6894-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
process.env.ANET_HUB_SECRET_VAULT_KEY = "ab".repeat(32);

let hub: ReturnType<typeof Bun.serve>;
let base = "", netA = "", netB = "";
let ownerToken = "", ownerTokenId = "", ownerUserId = "", ownerUsername = "";
let memberToken = "", memberTokenId = "", memberUserId = "", memberUsername = "", outsiderToken = "";
let capNodeToken = "", noCapNodeToken = "";
let capAlias = "", capNodeId = "", noCapAlias = "", noCapNodeId = "";
let nextTaskPayload = { task: "排查最新构建失败日志", summary: "排查构建日志" };

const sseChunk = (delta: Record<string, unknown>) =>
  Buffer.from(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`, "utf8");

function parseSse(raw: string): Array<{ event: string; data: any }> {
  const out: Array<{ event: string; data: any }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    let event = "message", dataStr = "";
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
    }
    if (dataStr) out.push({ event, data: JSON.parse(dataStr) });
  }
  return out;
}

const mockStreamPost = async () => ({
  status: 200,
  contentType: "text/event-stream",
  stream: (async function* () {
    yield sseChunk({ content: "好的，后台去查了，你可以继续说。" });
    yield sseChunk({
      tool_calls: [{ function: { name: "confirm_and_dispatch", arguments: JSON.stringify(nextTaskPayload) } }],
    });
    yield Buffer.from("data: [DONE]\n\n", "utf8");
  })(),
});

const postJson = (token: string, path: string, body: object) =>
  fetch(base + path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  const { db } = await import("./db.js");
  const { addNetworkMember, createNetworkTokenForNode, register, resolveToken } = await import("./auth.js");
  const { vaultUpsert } = await import("./vault.js");
  const s = `${process.pid}_${Date.now()}`;
  capAlias = `rt-ctrl-cap-${s}`;
  capNodeId = `n_rt_cap_${s}`;
  noCapAlias = `rt-ctrl-nocap-${s}`;
  noCapNodeId = `n_rt_nocap_${s}`;

  expect(register(`rtc_boot_${s}`, "VoiceRtCtrl-0!", undefined, "boot").ok).toBe(true);
  ownerUsername = `rtc_owner_${s}`;
  const owner = register(ownerUsername, "VoiceRtCtrl-1!", undefined, "owner");
  ownerToken = owner.token!; ownerUserId = owner.user!.user_id;
  ownerTokenId = resolveToken(ownerToken)!.tokenId!; netA = owner.network_id!;

  memberUsername = `rtc_member_${s}`;
  const member = register(memberUsername, "VoiceRtCtrl-2!", undefined, "member");
  memberToken = member.token!; memberUserId = member.user!.user_id;
  memberTokenId = resolveToken(memberToken)!.tokenId!;
  addNetworkMember(netA, memberUserId, "admin");

  const outsider = register(`rtc_out_${s}`, "VoiceRtCtrl-3!", undefined, "outsider");
  outsiderToken = outsider.token!; netB = outsider.network_id!;
  addNetworkMember(netB, ownerUserId, "admin");

  capNodeToken = createNetworkTokenForNode(ownerUserId, netA, capAlias, capNodeId).token!;
  noCapNodeToken = createNetworkTokenForNode(ownerUserId, netA, noCapAlias, noCapNodeId).token!;

  vaultUpsert(netA, "hub_provider_dashscope_key", "sk-rt-ctrl-fixture-secret-6894");
  db.run(
    `INSERT INTO hub_provider_configs (network_id, provider_id, config_json, secret_key_ref, revision, updated_at, verification, verification_latency_ms)
     VALUES (?1, 'dashscope', ?2, 'hub_provider_dashscope_key', 1, ?3, 'verified', 120)
     ON CONFLICT(network_id, provider_id) DO UPDATE SET config_json=excluded.config_json, updated_at=excluded.updated_at`,
    [netA, JSON.stringify({ id: "dashscope", label: "DashScope", protocol: "openai-chat-completions", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", models: ["qwen-plus"], enabled: true }), Date.now()],
  );

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1", voiceRealtimeStreamPost: mockStreamPost });
  base = `http://127.0.0.1:${hub.port}`;

  for (const [tok, alias, nodeId, snap] of [
    [capNodeToken, capAlias, capNodeId, { voice_control_v1: true, runtime: "codex-app-server" }],
    [noCapNodeToken, noCapAlias, noCapNodeId, { runtime: "claude-code" }],
  ] as const) {
    const r = await postJson(tok, "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "report_status", arguments: { alias, node_id: nodeId, resume_id: `sdk-${nodeId}`, status: "idle", network_id: netA, config_snapshot: snap } },
    });
    expect((await r.text()).includes('"isError":true')).toBe(false);
  }
}, 30_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6894 /api/voice/realtime direct_async control binding & voice_control_v1", () => {
  test("unit: binds only owner + capable node on fresh dispatch, isolates binder errors, omits on replay/non-owner", async () => {
    const { handleVoiceRealtime, _resetVoiceRealtimeQuotasForTest } = await import("./voice-realtime.js");
    const { createVoiceControlRelay } = await import("./voice-control.js");
    _resetVoiceRealtimeQuotasForTest();
    const relay = createVoiceControlRelay(() => {}, 2000);
    const makeReq = (body: object) => new Request("http://127.0.0.1/api/voice/realtime", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const ownerCaller = { userId: ownerUserId, username: ownerUsername, tokenId: ownerTokenId, isAdmin: false, defaultNetworkId: netA };
    const memberCaller = { userId: memberUserId, username: memberUsername, tokenId: memberTokenId, isAdmin: false, defaultNetworkId: netA };
    const reqId = `dreq_${"1".repeat(32)}`;

    nextTaskPayload = { task: "单元验证直派控制绑定", summary: "单元验证" };
    const res1 = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: capAlias, node_id: capNodeId, text: "帮我查一下日志", dispatch_mode: "direct_async", client_request_id: reqId }),
      ownerCaller,
      { streamPost: mockStreamPost, notify: () => {}, notifyObserver: () => {}, bindVoiceControl: relay.bind },
    );
    const d1 = parseSse(await res1.text()).find(e => e.event === "task_dispatched")?.data;
    expect(d1?.voice_control_v1).toBe(true);
    expect(d1?.idempotent_replay).toBe(false);

    const resReplay = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: capAlias, node_id: capNodeId, text: "帮我查一下日志", dispatch_mode: "direct_async", client_request_id: reqId }),
      ownerCaller,
      { streamPost: mockStreamPost, notify: () => {}, notifyObserver: () => {}, bindVoiceControl: relay.bind },
    );
    const dReplay = parseSse(await resReplay.text()).find(e => e.event === "task_dispatched")?.data;
    expect(dReplay?.task_id).toBe(d1.task_id);
    expect(dReplay?.idempotent_replay).toBe(true);
    expect(dReplay?.voice_control_v1).toBeUndefined();

    let binderCalledForMember = false;
    nextTaskPayload = { task: "非所有者直派测试", summary: "非所有者" };
    const resMember = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: capAlias, node_id: capNodeId, text: "帮我跑一下单测", dispatch_mode: "direct_async" }),
      memberCaller,
      { streamPost: mockStreamPost, notify: () => {}, notifyObserver: () => {}, bindVoiceControl: (b) => { binderCalledForMember = true; return relay.bind(b); } },
    );
    const dMember = parseSse(await resMember.text()).find(e => e.event === "task_dispatched")?.data;
    expect(dMember?.task_id).toBeTruthy();
    expect(dMember?.voice_control_v1).toBeUndefined();
    expect(binderCalledForMember).toBe(false);

    nextTaskPayload = { task: "绑定异常隔离测试", summary: "异常隔离" };
    const resThrow = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: capAlias, node_id: capNodeId, text: "帮我检查状态", dispatch_mode: "direct_async" }),
      ownerCaller,
      { streamPost: mockStreamPost, notify: () => {}, notifyObserver: () => {}, bindVoiceControl: () => { throw new Error("boom"); } },
    );
    const dThrow = parseSse(await resThrow.text()).find(e => e.event === "task_dispatched")?.data;
    expect(dThrow?.task_id).toBeTruthy();
    expect(dThrow?.voice_control_v1).toBeUndefined();
  });

  test("HTTP/SSE integration: direct_async -> voice_control_v1 -> steer/interrupt 200 applied & security/expiry/replay/incapable guards", async () => {
    const { db } = await import("./db.js");
    const { _resetVoiceRealtimeQuotasForTest } = await import("./voice-realtime.js");
    _resetVoiceRealtimeQuotasForTest();

    nextTaskPayload = { task: "排查 Mac 构建失败日志", summary: "排查构建日志" };
    const rtRes = await postJson(ownerToken, "/api/voice/realtime", {
      network_id: netA, alias: capAlias, node_id: capNodeId,
      text: "帮我排查一下构建失败原因", dispatch_mode: "direct_async", client_request_id: `dreq_${"a".repeat(32)}`,
    });
    expect(rtRes.status).toBe(200);
    const dispatched = parseSse(await rtRes.text()).find(e => e.event === "task_dispatched")?.data;
    expect(dispatched?.voice_control_v1).toBe(true);
    const taskId = dispatched.task_id as string;

    const ctrlPath = "/api/voice/control";
    const baseCtrl = {
      network_id: netA, node_id: capNodeId, task_id: taskId,
      operation: "steer", request_id: "rt-steer-1", text: "只看最后一次运行",
      thread_id: "thread-rt-1", turn_id: "turn-rt-1",
    };

    expect((await postJson(ownerToken, ctrlPath, baseCtrl)).status).toBe(409);
    db.run("UPDATE tasks SET consumed_at=datetime('now'), thread_id='thread-rt-1', turn_id='turn-rt-1', status='running' WHERE task_id=?1", [taskId]);

    // Cross-user (member/outsider/node), cross-network, and mismatched turn rejections
    expect((await postJson(memberToken, ctrlPath, baseCtrl)).status).toBe(409);
    expect((await postJson(outsiderToken, ctrlPath, baseCtrl)).status).toBe(409);
    expect((await postJson(capNodeToken, ctrlPath, baseCtrl)).status).toBe(403);
    expect(await (await postJson(ownerToken, ctrlPath, { ...baseCtrl, network_id: netB })).json()).toEqual({ ok: false, result: "changed" });
    expect(await (await postJson(ownerToken, ctrlPath, { ...baseCtrl, turn_id: "turn-stale" })).json()).toEqual({ ok: false, result: "changed" });

    const sseRes = await fetch(`${base}/events/${encodeURIComponent(capAlias)}`, {
      headers: { Authorization: "Bearer " + capNodeToken }, signal: AbortSignal.timeout(5000),
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    async function nextVoiceControlEvent() {
      let buf = "";
      while (!buf.includes('"type":"voice_control"')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE closed");
        buf += new TextDecoder().decode(chunk.value);
      }
      const ev = buf.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6))).find(e => e.type === "voice_control");
      return { request_id: ev.request_id as string };
    }

    try {
      // Steer 200 applied
      const steerPending = postJson(ownerToken, ctrlPath, baseCtrl);
      const steerNotice = await nextVoiceControlEvent();
      const steerClaim = await postJson(capNodeToken, `${ctrlPath}/claim`, steerNotice);
      expect(steerClaim.status).toBe(200);
      expect(await steerClaim.json()).toMatchObject({ task_id: taskId, operation: "steer", text: baseCtrl.text, thread_id: "thread-rt-1", turn_id: "turn-rt-1" });
      expect((await postJson(capNodeToken, `${ctrlPath}/ack`, { ...steerNotice, result: "applied" })).status).toBe(200);
      expect(await (await steerPending).json()).toEqual({ ok: true, result: "applied" });

      // Duplicate replay -> 409 duplicate
      const dupResp = await postJson(ownerToken, ctrlPath, baseCtrl);
      expect(dupResp.status).toBe(409);
      expect(await dupResp.json()).toEqual({ ok: false, result: "duplicate" });

      // Interrupt 200 applied
      const stopCtrl = { ...baseCtrl, operation: "interrupt", request_id: "rt-stop-1", text: "" };
      const stopPending = postJson(ownerToken, ctrlPath, stopCtrl);
      const stopNotice = await nextVoiceControlEvent();
      expect((await postJson(capNodeToken, `${ctrlPath}/claim`, stopNotice)).status).toBe(200);
      expect((await postJson(capNodeToken, `${ctrlPath}/ack`, { ...stopNotice, result: "applied" })).status).toBe(200);
      expect(await (await stopPending).json()).toEqual({ ok: true, result: "applied" });

      // Expired task deadline & completed task -> 409 changed
      db.run("UPDATE tasks SET expires_at=datetime('now', '-1 minute') WHERE task_id=?1", [taskId]);
      expect(await (await postJson(ownerToken, ctrlPath, { ...baseCtrl, request_id: "rt-expired" })).json()).toEqual({ ok: false, result: "changed" });
      db.run("UPDATE tasks SET expires_at=datetime('now', '+1 hour'), status='replied' WHERE task_id=?1", [taskId]);
      expect(await (await postJson(ownerToken, ctrlPath, { ...baseCtrl, request_id: "rt-done" })).json()).toEqual({ ok: false, result: "changed" });
      expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM inbox WHERE content=?1", baseCtrl.text)?.n).toBe(0);
    } finally {
      await reader.cancel().catch(() => {});
    }

    // Incapable node -> no voice_control_v1 & /api/voice/control returns 409 changed
    nextTaskPayload = { task: "无能力节点直派任务", summary: "无能力节点" };
    const noCapRes = await postJson(ownerToken, "/api/voice/realtime", {
      network_id: netA, alias: noCapAlias, node_id: noCapNodeId,
      text: "帮我查一下磁盘空间", dispatch_mode: "direct_async", client_request_id: `dreq_${"b".repeat(32)}`,
    });
    const noCapDispatched = parseSse(await noCapRes.text()).find(e => e.event === "task_dispatched")?.data;
    expect(noCapDispatched?.task_id).toBeTruthy();
    expect(noCapDispatched?.voice_control_v1).toBeUndefined();
    db.run("UPDATE tasks SET consumed_at=datetime('now'), thread_id='t-nc', turn_id='u-nc', status='running' WHERE task_id=?1", [noCapDispatched.task_id]);
    const noCapCtrl = await postJson(ownerToken, ctrlPath, {
      network_id: netA, node_id: noCapNodeId, task_id: noCapDispatched.task_id,
      operation: "steer", request_id: "rt-nocap-1", text: "补充说明", thread_id: "t-nc", turn_id: "u-nc",
    });
    expect(noCapCtrl.status).toBe(409);
    expect(await noCapCtrl.json()).toEqual({ ok: false, result: "changed" });
  });
});
