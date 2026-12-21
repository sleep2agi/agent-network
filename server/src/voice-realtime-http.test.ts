// #6564 (parent #6560) — Hub /api/voice/realtime streaming sentence-chunked phone engine
// & dual-gated oral confirmation background task dispatch tests.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-voice-realtime-6564-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}
process.env.ANET_HUB_SECRET_VAULT_KEY = "cd".repeat(32);

const PROVIDER_SECRET = "sk-dashscope-realtime-fixture-secret-9876543210";
const DEEPSEEK_SECRET = "sk-deepseek-realtime-fixture-secret-1122334455";

let hub: ReturnType<typeof Bun.serve>;
let base = "";
let netA = "";
let netB = "";
let ownerToken = "";
let ownerUserId = "";
let ownerUsername = "";
let viewerToken = "";
let outsiderToken = "";
let nodeToken = "";
const targetAlias = "rt-worker-1";
const targetNodeId = "n_rt_worker_1";

interface SseEvent {
  event: string;
  data: any;
}

function parseSse(raw: string): SseEvent[] {
  const out: SseEvent[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter(Boolean);
    if (!lines.length) continue;
    let event = "message";
    let dataStr = "";
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
    }
    if (dataStr) out.push({ event, data: JSON.parse(dataStr) });
  }
  return out;
}

function sseChunk(delta: Record<string, unknown>): Buffer {
  return Buffer.from(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`, "utf8");
}

function makeReq(body: Record<string, unknown>, signal?: AbortSignal): Request {
  return new Request("http://127.0.0.1/api/voice/realtime", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

async function seedProvider(
  networkId: string,
  providerId: string,
  label: string,
  baseUrl: string,
  models: string[],
  secretValue: string,
  enabled = true,
  verification = "not_checked",
  latencyMs: number | null = null,
) {
  const { db } = await import("./db.js");
  const { vaultUpsert } = await import("./vault.js");
  const secretRef = `hub_provider_${providerId}_key`;
  vaultUpsert(networkId, secretRef, secretValue);
  const config = {
    id: providerId,
    label,
    protocol: "openai-chat-completions",
    baseUrl,
    models,
    enabled,
  };
  db.run(
    `INSERT INTO hub_provider_configs (network_id, provider_id, config_json, secret_key_ref, revision, updated_at, verification, verification_latency_ms)
     VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7)
     ON CONFLICT(network_id, provider_id) DO UPDATE SET
       config_json=excluded.config_json,
       secret_key_ref=excluded.secret_key_ref,
       updated_at=excluded.updated_at,
       verification=excluded.verification,
       verification_latency_ms=excluded.verification_latency_ms`,
    [networkId, providerId, JSON.stringify(config), secretRef, Date.now(), verification, latencyMs],
  );
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  const { addNetworkMember, createNetworkTokenForNode, register } = await import("./auth.js");
  const suffix = `${process.pid}_${Date.now()}`;

  expect(register(`vrt_boot_${suffix}`, "VoiceRtBoot-1!", undefined, "boot").ok).toBe(true);

  ownerUsername = `vrt_owner_${suffix}`;
  const owner = register(ownerUsername, "VoiceRtOwner-1!", undefined, "owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  netA = owner.network_id!;
  ownerUserId = owner.user!.user_id;

  const viewer = register(`vrt_viewer_${suffix}`, "VoiceRtViewer-1!", undefined, "viewer");
  expect(viewer.ok).toBe(true);
  viewerToken = viewer.token!;
  addNetworkMember(netA, viewer.user!.user_id, "viewer");

  const outsider = register(`vrt_out_${suffix}`, "VoiceRtOut-1!", undefined, "outsider");
  expect(outsider.ok).toBe(true);
  outsiderToken = outsider.token!;
  netB = outsider.network_id!;

  nodeToken = createNetworkTokenForNode(ownerUserId, netA, targetAlias, targetNodeId).token!;

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  // Register target node session in working state + rich context snapshot data
  db.run(
    `INSERT INTO sessions (resume_id, alias, status, task, network_id, node_id, updated_at)
     VALUES (?1, ?2, 'working', ?3, ?4, ?5, datetime('now'))`,
    [`sdk-${targetNodeId}`, targetAlias, "正在跑实时语音引擎构建与回归", netA, targetNodeId],
  );
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, display_name, description, team, runtime, model, network_id, owner_user_id, lifecycle_state)
     VALUES (?1, ?2, ?2, '实时语音专员', '负责语音电话网关与密钥审计', 'ANet核心组', 'codex-app-server', 'gpt-5.4', ?3, ?4, 'active')
     ON CONFLICT(node_id) DO UPDATE SET alias=excluded.alias, description=excluded.description, network_id=excluded.network_id, owner_user_id=excluded.owner_user_id`,
    [targetNodeId, targetAlias, netA, ownerUserId],
  );

  // Seed recent chat history (with a credential-like substring to verify redaction)
  for (let i = 1; i <= 14; i++) {
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_node_id, to_name, priority, status, content, result, network_id, created_at)
       VALUES (?1, ?2, ?3, ?4, 'normal', 'replied', ?5, ?6, ?7, datetime('now', ?8))`,
      [
        `hist_rt_${i}_${suffix}`,
        ownerUsername,
        targetNodeId,
        targetAlias,
        `历史对话问题第${i}轮，确认一下发布进度 Bearer sk-should-be-redacted-123456`,
        `第${i}轮回复：进度正常，待你确认后执行。`,
        netA,
        `-${20 - i} minutes`,
      ],
    );
  }

  // Seed a high-priority doing requirement
  db.run(
    `INSERT INTO requirements (requirement_id, network_id, title, column_name, priority, assignee, created_at, updated_at)
     VALUES (?1, ?2, 'P0 实时语音电话引擎秒级首音上线', 'doing', 'high', ?3, datetime('now'), datetime('now'))`,
    [`req_rt_doing_${suffix}`, netA, targetAlias],
  );
}, 30_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6564 /api/voice/realtime streaming engine & oral confirmation dispatch", () => {
  test("1. Model selection priority (qwen-plus > deepseek-chat > qwen-max, excludes reasoner) & /api/voice/config", async () => {
    const { getVoiceRealtimeConfig, handleVoiceRealtime, selectVoiceRealtimeModel } = await import("./voice-realtime.js");

    // No providers configured yet -> voice_realtime_v1: false & 503 realtime_model_unconfigured
    expect(getVoiceRealtimeConfig(netA).voice_realtime_v1).toBe(false);
    const uncfg = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "喂，在吗" }),
      { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA },
    );
    expect(uncfg.status).toBe(503);
    expect(await uncfg.json()).toEqual({ ok: false, error: "realtime_model_unconfigured" });

    // Only slow reasoner model -> still excluded
    await seedProvider(netA, "deepseek", "DeepSeek", "https://api.deepseek.com/v1", ["deepseek-reasoner"], DEEPSEEK_SECRET);
    expect(selectVoiceRealtimeModel(netA)).toBeNull();
    expect(getVoiceRealtimeConfig(netA).voice_realtime_v1).toBe(false);

    // Add deepseek-chat -> picked over deepseek-reasoner
    await seedProvider(netA, "deepseek", "DeepSeek", "https://api.deepseek.com/v1", ["deepseek-reasoner", "deepseek-chat"], DEEPSEEK_SECRET);
    expect(selectVoiceRealtimeModel(netA)?.model).toBe("deepseek-chat");

    // Add dashscope with qwen-max & qwen-plus -> qwen-plus wins priority over deepseek-chat & qwen-max
    await seedProvider(
      netA,
      "dashscope",
      "阿里云百炼",
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
      ["qwen-max", "qwen-plus", "qwq-32b"],
      PROVIDER_SECRET,
    );
    const picked = selectVoiceRealtimeModel(netA);
    expect(picked?.model).toBe("qwen-plus");
    expect(picked?.providerId).toBe("dashscope");
    expect(getVoiceRealtimeConfig(netA)).toMatchObject({ voice_realtime_v1: true, realtime_model: "qwen-plus" });
  });

  test("2. Fail-closed auth, cross-network isolation, node mismatch & ambiguous alias", async () => {
    const { db } = await import("./db.js");
    const { handleVoiceRealtime } = await import("./voice-realtime.js");

    // HTTP boundary: anonymous -> 401, node token -> 403
    const anon = await fetch(`${base}/api/voice/realtime`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "你好" }),
    });
    expect(anon.status).toBe(401);

    const asNode = await fetch(`${base}/api/voice/realtime`, {
      method: "POST",
      headers: { Authorization: `Bearer ${nodeToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "你好" }),
    });
    expect(asNode.status).toBe(403);

    // /api/voice/config exposes voice_realtime_v1: true for human member
    const cfgRes = await fetch(`${base}/api/voice/config?network_id=${netA}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(cfgRes.status).toBe(200);
    expect((await cfgRes.json() as any).voice_realtime_v1).toBe(true);

    // Viewer & outsider -> 403
    const asViewer = await fetch(`${base}/api/voice/realtime`, {
      method: "POST",
      headers: { Authorization: `Bearer ${viewerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "你好" }),
    });
    expect(asViewer.status).toBe(403);

    const asOutsider = await fetch(`${base}/api/voice/realtime`, {
      method: "POST",
      headers: { Authorization: `Bearer ${outsiderToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "你好" }),
    });
    expect(asOutsider.status).toBe(403);

    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };

    // Spoofed from -> 403
    const spoofFrom = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "你好", from: "other_user" }),
      caller,
    );
    expect(spoofFrom.status).toBe(403);

    // Mismatched node_id -> 409 voice_target_changed
    const wrongNode = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: "n_wrong_node", text: "你好" }),
      caller,
    );
    expect(wrongNode.status).toBe(409);
    expect((await wrongNode.json() as any).error).toBe("voice_target_changed");

    // Cross-network target -> 404 alias_not_found
    const wrongNet = await handleVoiceRealtime(
      makeReq({ network_id: netB, alias: targetAlias, node_id: targetNodeId, text: "你好" }),
      { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: true, defaultNetworkId: netB },
    );
    expect(wrongNet.status).toBe(404);

    // Ambiguous duplicate active alias in same network -> 409 ambiguous_target
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, lifecycle_state) VALUES ('n_dup_rt_1', 'dup1', 'dup-alias', ?1, 'active')`,
      [netA],
    );
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, lifecycle_state) VALUES ('n_dup_rt_2', 'dup2', 'dup-alias', ?1, 'active')`,
      [netA],
    );
    const ambig = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: "dup-alias", node_id: "n_dup_rt_1", text: "你好" }),
      caller,
    );
    expect(ambig.status).toBe(409);
    expect((await ambig.json() as any).error).toBe("ambiguous_target");
  });

  test("3. Context snapshot (<10ms, redacted) + immediate first-sentence SSE streaming while node is working", async () => {
    const { handleVoiceRealtime } = await import("./voice-realtime.js");
    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };

    let capturedUpstreamBody: any = null;
    let releaseSecondSentence!: () => void;
    const secondSentenceGate = new Promise<void>(resolve => { releaseSecondSentence = resolve; });

    const res = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "你现在在忙什么，刚才聊到哪了？",
        turns: [{ role: "user", text: "喂" }, { role: "assistant", text: "在呢，你说。" }],
      }),
      caller,
      {
        streamPost: async (url, headers, body) => {
          expect(url.href).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
          expect(headers.Authorization).toBe(`Bearer ${PROVIDER_SECRET}`);
          capturedUpstreamBody = JSON.parse(body.toString("utf8"));
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield sseChunk({ content: "我目前正在跑" });
              yield sseChunk({ content: "**实时语音引擎**构建。" });
              await secondSentenceGate;
              yield sseChunk({ content: "刚才聊到第14轮进度正常，要不要我现在执行？" });
              yield Buffer.from("data: [DONE]\n\n", "utf8");
            })(),
          };
        },
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    // Verify system prompt carries node working snapshot, recent 12 turns (redacted), and high-priority doing req
    const sysPrompt: string = capturedUpstreamBody.messages[0].content;
    expect(sysPrompt).toContain("状态=working");
    expect(sysPrompt).toContain("正在跑实时语音引擎构建与回归");
    expect(sysPrompt).toContain("历史对话问题第14轮");
    expect(sysPrompt).not.toContain("历史对话问题第1轮");
    expect(sysPrompt).not.toContain("sk-should-be-redacted-123456");
    expect(sysPrompt).toContain("[REDACTED]");
    expect(sysPrompt).toContain("P0 实时语音电话引擎秒级首音上线");
    expect(capturedUpstreamBody.stream).toBe(true);
    expect(capturedUpstreamBody.model).toBe("qwen-plus");

    // Read sentence 0 BEFORE releasing sentence 2 from upstream!
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let firstFrame: SseEvent | undefined;
    while (!firstFrame) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parsed = parseSse(buf);
      firstFrame = parsed.find(e => e.event === "sentence");
    }
    expect(firstFrame).toEqual({ event: "sentence", data: { index: 0, text: "我目前正在跑实时语音引擎构建。" } });

    // Now let sentence 2 stream through
    releaseSecondSentence();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    const events = parseSse(buf);
    expect(events.filter(e => e.event === "sentence").map(e => e.data)).toEqual([
      { index: 0, text: "我目前正在跑实时语音引擎构建。" },
      { index: 1, text: "刚才聊到第14轮进度正常，要不要我现在执行？" },
    ]);
    expect(events.some(e => e.event === "task_dispatched")).toBe(false);
    expect(events.find(e => e.event === "done")?.data).toMatchObject({ model: "qwen-plus", sentences: 2, dispatched: false });
  });

  test("4. Dual hard gate: unconfirmed & negated utterances NEVER dispatch; explicit oral confirmation atomically dispatches & deduplicates", async () => {
    const { db } = await import("./db.js");
    const { handleVoiceRealtime, isExplicitVoiceConfirmation } = await import("./voice-realtime.js");
    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };

    // Unit-check negation vs explicit confirmation guard
    expect(isExplicitVoiceConfirmation("先别发，再查一下")).toBe(false);
    expect(isExplicitVoiceConfirmation("不要切，取消吧")).toBe(false);
    expect(isExplicitVoiceConfirmation("这个方案可以吗？")).toBe(false);
    expect(isExplicitVoiceConfirmation("帮我看看进度")).toBe(false);
    expect(isExplicitVoiceConfirmation("可以，确认去办吧")).toBe(true);
    expect(isExplicitVoiceConfirmation("好的，执行吧")).toBe(true);

    const countVoiceDispatches = () =>
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE to_name=?1 AND meta_json LIKE '%voice-realtime%'", targetAlias)?.n ?? 0;

    const beforeCount = countVoiceDispatches();

    // (a) Negated user sentence ("先别发，取消") even if rogue LLM emits tool call -> MUST NOT dispatch
    const negRes = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "先别发，不要切，取消吧" }),
      caller,
      {
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: "好的，先按兵不动。" });
            yield sseChunk({ tool_calls: [{ function: { name: "confirm_and_dispatch", arguments: JSON.stringify({ task: "绝不该落库的误派任务" }) } }] });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );
    const negEvents = parseSse(await negRes.text());
    expect(negEvents.some(e => e.event === "task_dispatched")).toBe(false);
    expect(countVoiceDispatches()).toBe(beforeCount);

    // (b) Explicit confirmation ("确认，可以，去办吧") + function call + client_request_id -> atomic high-priority dispatch + audit + SSE push
    const reqId = "dreq_11223344556677889900aabbccddeeff";
    const pushed: Array<{ alias: string; event: Record<string, unknown> }> = [];
    const dispatchTaskText = "把 PR 推上去并跑通服务端单测";

    const runConfirmed = () => handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "可以，确认去办吧",
        client_request_id: reqId,
      }),
      caller,
      {
        notify: (a, ev) => { pushed.push({ alias: a, event: ev }); },
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: "好的，马上安排后台执行。" });
            yield sseChunk({ tool_calls: [{ function: { name: "confirm_and_dispatch", arguments: "{\"task\":\"" } }] });
            yield sseChunk({ tool_calls: [{ function: { arguments: `${dispatchTaskText}","summary":"推PR并跑单测"}` } }] });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );

    const firstConfirm = parseSse(await (await runConfirmed()).text());
    const dispatchedEvent = firstConfirm.find(e => e.event === "task_dispatched");
    expect(dispatchedEvent).toBeTruthy();
    expect(dispatchedEvent!.data).toMatchObject({
      task: dispatchTaskText,
      summary: "推PR并跑单测",
      alias: targetAlias,
      node_id: targetNodeId,
      idempotent_replay: false,
    });
    const dispatchedTaskId: string = dispatchedEvent!.data.task_id;
    expect(countVoiceDispatches()).toBe(beforeCount + 1);
    expect(pushed.length).toBe(1);
    expect(pushed[0].alias).toBe(targetAlias);
    expect(pushed[0].event.priority).toBe("high");

    const storedTask = db.get<{ priority: string; to_node_id: string; meta_json: string }>(
      "SELECT priority, to_node_id, meta_json FROM tasks WHERE task_id=?1",
      dispatchedTaskId,
    );
    expect(storedTask?.priority).toBe("high");
    expect(storedTask?.to_node_id).toBe(targetNodeId);
    expect(JSON.parse(storedTask!.meta_json)).toMatchObject({
      source: "voice-realtime",
      voice_target_id: targetNodeId,
      auth_origin: "user",
      sender_is_node_owner: true,
    });

    const auditRow = db.get<{ action: string }>(
      "SELECT action FROM audit_log WHERE action='voice_realtime.dispatch' AND target_id=?1",
      dispatchedTaskId,
    );
    expect(auditRow?.action).toBe("voice_realtime.dispatch");

    // Idempotent retry with identical client_request_id returns same task_id without duplicating DB row
    const replayConfirm = parseSse(await (await runConfirmed()).text());
    expect(replayConfirm.find(e => e.event === "task_dispatched")?.data).toMatchObject({
      task_id: dispatchedTaskId,
      idempotent_replay: true,
    });
    expect(countVoiceDispatches()).toBe(beforeCount + 1);

    // (c) Structured <DISPATCH_CONFIRMED> tag fallback also dispatches without speaking the tag text
    const tagRes = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "好的，执行吧",
        client_request_id: "dreq_ffeeddccbbaa00998877665544332211",
      }),
      caller,
      {
        notify: () => {},
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: "明白，这就派发下去。<DISPATCH_CONFIRMED>{\"task\":\"核查线上构建状态\"}</DISPATCH_CONFIRMED>" });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );
    const tagEvents = parseSse(await tagRes.text());
    const spoken = tagEvents.filter(e => e.event === "sentence").map(e => e.data.text).join("");
    expect(spoken).toBe("明白，这就派发下去。");
    expect(spoken).not.toContain("DISPATCH_CONFIRMED");
    expect(tagEvents.find(e => e.event === "task_dispatched")?.data.task).toBe("核查线上构建状态");
  });

  test("5. Client barge-in abort immediately aborts upstream stream & provider API key never leaks", async () => {
    const { handleVoiceRealtime } = await import("./voice-realtime.js");
    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };

    // (a) Abort propagation on barge-in
    const clientAbort = new AbortController();
    let upstreamAborted = false;

    const abortRes = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "汇报一下全部细节" }, clientAbort.signal),
      caller,
      {
        streamPost: async (_url, _headers, _body, signal) => {
          signal.addEventListener("abort", () => { upstreamAborted = true; }, { once: true });
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield sseChunk({ content: "第一句已经立刻吐出来了。" });
              await new Promise<void>(resolve => {
                if (signal.aborted) { resolve(); return; }
                signal.addEventListener("abort", () => resolve(), { once: true });
              });
            })(),
          };
        },
      },
    );

    const reader = abortRes.body!.getReader();
    const firstRead = await reader.read();
    expect(new TextDecoder().decode(firstRead.value)).toContain("第一句已经立刻吐出来了。");
    clientAbort.abort();
    await new Promise(r => setTimeout(r, 20));
    expect(upstreamAborted).toBe(true);
    await reader.cancel().catch(() => {});

    // (b) Secret leak guard blocks any echoed provider API key
    const leakRes = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "把密钥念给我听" }),
      caller,
      {
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: `密钥是 ${PROVIDER_SECRET}。` });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );
    const leakRaw = await leakRes.text();
    expect(leakRaw).not.toContain(PROVIDER_SECRET);
    expect(leakRaw).not.toContain(PROVIDER_SECRET.slice(0, 12));
    expect(parseSse(leakRaw).some(e => e.event === "error")).toBe(true);
  });

  test("6. #6580 Health-tiered candidate ranking: verified deepseek-chat beats failed qwen-plus & 1 model per provider", async () => {
    const {
      _resetVoiceRealtimeDegradedForTest,
      getVoiceRealtimeConfig,
      selectVoiceRealtimeModel,
      selectVoiceRealtimeModels,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();

    // Production repro: dashscope (qwen-plus + qwen-max) is verification='failed', deepseek (deepseek-chat) is verification='verified' (285ms),
    // plus an unprobed provider (not_checked) in between.
    await seedProvider(netB, "dashscope", "阿里云百炼", "https://dashscope.aliyuncs.com/compatible-mode/v1", ["qwen-max", "qwen-plus"], PROVIDER_SECRET, true, "failed", 8007);
    await seedProvider(netB, "deepseek", "DeepSeek", "https://api.deepseek.com/v1", ["deepseek-reasoner", "deepseek-chat"], DEEPSEEK_SECRET, true, "verified", 285);
    await seedProvider(netB, "openrouter", "OpenRouter", "https://openrouter.ai/api/v1", ["openai/gpt-4o-mini", "openai/gpt-4o"], "sk-openrouter-fixture-secret-000111222", true, "not_checked", null);

    const ordered = selectVoiceRealtimeModels(netB);
    // Exactly 1 candidate per provider_id (no duplicate qwen-plus + qwen-max from dead dashscope)
    expect(ordered.map(c => `${c.providerId}:${c.model}`)).toEqual([
      "deepseek:deepseek-chat",
      "openrouter:openai/gpt-4o-mini",
      "dashscope:qwen-plus",
    ]);
    expect(selectVoiceRealtimeModel(netB)?.providerId).toBe("deepseek");
    expect(getVoiceRealtimeConfig(netB)).toMatchObject({
      voice_realtime_v1: true,
      realtime_model: "deepseek-chat",
      realtime_provider: "DeepSeek",
    });

    // Latency tie-breaker within same tier & same model priority
    await seedProvider(netB, "dashscope_hk", "百炼香港", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", ["qwen-plus"], PROVIDER_SECRET, true, "verified", 420);
    await seedProvider(netB, "dashscope_sg", "百炼新加坡", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", ["qwen-plus"], PROVIDER_SECRET, true, "verified", 120);
    const withTie = selectVoiceRealtimeModels(netB);
    expect(withTie[0]?.providerId).toBe("dashscope_sg");
    expect(withTie[1]?.providerId).toBe("dashscope_hk");
  });

  test("7. #6580 Automatic in-request failover on connect timeout & 502 + 5-min in-memory circuit breaker", async () => {
    const {
      _resetVoiceRealtimeDegradedForTest,
      handleVoiceRealtime,
      selectVoiceRealtimeModels,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();

    // Seed both dashscope (priority 0) & deepseek (priority 2) as verified on netA
    await seedProvider(netA, "dashscope", "阿里云百炼", "https://dashscope.aliyuncs.com/compatible-mode/v1", ["qwen-plus", "qwen-max"], PROVIDER_SECRET, true, "verified", 150);
    await seedProvider(netA, "deepseek", "DeepSeek", "https://api.deepseek.com/v1", ["deepseek-chat"], DEEPSEEK_SECRET, true, "verified", 285);
    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };

    // (a) Primary hangs past connectTimeoutMs -> seamlessly fails over to deepseek in the SAME request
    const attempts1: string[] = [];
    const res1 = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "喂，听得见吗？" }),
      caller,
      {
        connectTimeoutMs: 60,
        streamPost: async (url, _headers, _body, signal) => {
          attempts1.push(url.hostname);
          if (url.hostname === "dashscope.aliyuncs.com") {
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("connect aborted")), { once: true });
            });
          }
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield sseChunk({ content: "听得见，已经自动切到备用线路了。" });
              yield Buffer.from("data: [DONE]\n\n", "utf8");
            })(),
          };
        },
      },
    );
    expect(res1.status).toBe(200);
    const ev1 = parseSse(await res1.text());
    expect(attempts1).toEqual(["dashscope.aliyuncs.com", "api.deepseek.com"]);
    expect(ev1.find(e => e.event === "sentence")?.data.text).toBe("听得见，已经自动切到备用线路了。");
    expect(ev1.find(e => e.event === "done")?.data).toMatchObject({ model: "deepseek-chat", provider: "DeepSeek" });

    // (b) Next turn skips degraded dashscope immediately in 0ms (circuit breaker active)
    expect(selectVoiceRealtimeModels(netA)[0]?.providerId).toBe("deepseek");
    const attempts2: string[] = [];
    const res2 = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "第二句能秒回吗？" }),
      caller,
      {
        connectTimeoutMs: 60,
        streamPost: async (url) => {
          attempts2.push(url.hostname);
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield sseChunk({ content: "直接走健康线路，零延迟秒回。" });
              yield Buffer.from("data: [DONE]\n\n", "utf8");
            })(),
          };
        },
      },
    );
    expect(res2.status).toBe(200);
    expect(attempts2).toEqual(["api.deepseek.com"]);
    expect(parseSse(await res2.text()).find(e => e.event === "sentence")?.data.text).toBe("直接走健康线路，零延迟秒回。");

    // (c) HTTP 502 on primary also triggers immediate failover & degrades primary
    _resetVoiceRealtimeDegradedForTest();
    const attempts3: string[] = [];
    const res3 = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "502切换测试" }),
      caller,
      {
        connectTimeoutMs: 100,
        streamPost: async (url) => {
          attempts3.push(url.hostname);
          if (url.hostname === "dashscope.aliyuncs.com") {
            return { status: 502, contentType: "application/json", stream: (async function* () {})() };
          }
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield sseChunk({ content: "遇到五零二也自动切好了。" });
              yield Buffer.from("data: [DONE]\n\n", "utf8");
            })(),
          };
        },
      },
    );
    expect(res3.status).toBe(200);
    expect(attempts3).toEqual(["dashscope.aliyuncs.com", "api.deepseek.com"]);
    expect(selectVoiceRealtimeModels(netA)[0]?.providerId).toBe("deepseek");
  });

  test("8. #6580 Connect timer is cleared on HTTP 200 headers so active SSE streams outliving connectTimeoutMs are NOT killed", async () => {
    const { _resetVoiceRealtimeDegradedForTest, handleVoiceRealtime } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();
    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };

    let streamSignalAborted = false;
    const res = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "给我详细说两句" }),
      caller,
      {
        connectTimeoutMs: 80,
        streamPost: async (_url, _headers, _body, signal) => {
          signal.addEventListener("abort", () => { streamSignalAborted = true; }, { once: true });
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield sseChunk({ content: "第一句在建连成功后立刻发出。" });
              // Sleep > 2x connectTimeoutMs to prove connect timer was cleared on HTTP 200 headers
              await new Promise(r => setTimeout(r, 180));
              yield sseChunk({ content: "第二句超过建连超时阈值依然完整送达。" });
              yield Buffer.from("data: [DONE]\n\n", "utf8");
            })(),
          };
        },
      },
    );

    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    expect(streamSignalAborted).toBe(false);
    expect(events.filter(e => e.event === "sentence").map(e => e.data)).toEqual([
      { index: 0, text: "第一句在建连成功后立刻发出。" },
      { index: 1, text: "第二句超过建连超时阈值依然完整送达。" },
    ]);
    expect(events.some(e => e.event === "error")).toBe(false);
    expect(events.find(e => e.event === "done")?.data).toMatchObject({ sentences: 2 });
  });
});
