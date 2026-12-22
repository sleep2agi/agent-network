// #6564 (parent #6560) — Hub /api/voice/realtime streaming sentence-chunked phone engine
// & dual-gated oral confirmation background task dispatch tests.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    const ev2Sentences = parseSse(await res2.text()).filter(e => e.event === "sentence").map(e => e.data.text);
    expect(ev2Sentences).toEqual(["直接走健康线路，", "零延迟秒回。"]);
    expect(ev2Sentences.join("")).toBe("直接走健康线路，零延迟秒回。");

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

  test("9. #6630 First-clause early flush (comma >=6 chars / no-punct >=18 chars) + compressed snapshot (<=6 recent) & max_tokens=180", async () => {
    const {
      _resetVoiceRealtimeDegradedForTest,
      _resetVoiceRealtimeQuotasForTest,
      extractSpokenSentences,
      handleVoiceRealtime,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();
    _resetVoiceRealtimeQuotasForTest();

    // (a) Unit-verify extractSpokenSentences clause rules
    // First clause >=6 chars on comma flushes immediately; subsequent clause keeps comma intact until full sentence stop.
    const c1 = extractSpokenSentences("正在排查接口延迟，我马上看日志，稍后同步。", 0, false);
    expect(c1.sentences).toEqual(["正在排查接口延迟，", "我马上看日志，稍后同步。"]);
    expect(c1.remainder).toBe("");

    // Short opener (<6 chars) merges with next clause comma before early flush.
    const c2 = extractSpokenSentences("好的，后台去查了，你可以继续说", 0, false);
    expect(c2.sentences).toEqual(["好的，后台去查了，"]);
    expect(c2.remainder).toBe("你可以继续说");

    // No punctuation >=18 chars flushes index 0 immediately.
    const c3 = extractSpokenSentences("我马上帮你把生产服务和后台任务状态全都查一遍", 0, false);
    expect(c3.sentences).toEqual(["我马上帮你把生产服务和后台任务状态全都查一遍"]);
    expect(c3.remainder).toBe("");

    // Subsequent clause (emittedCount >= 1) does NOT split on comma.
    const c4 = extractSpokenSentences("接口延迟已经回落，目前错误率为零", 1, false);
    expect(c4.sentences).toEqual([]);
    expect(c4.remainder).toBe("接口延迟已经回落，目前错误率为零");

    // (b) Streaming E2E: sentence 0 flushes on first comma BEFORE rest of upstream response arrives,
    // and upstream payload uses compressed snapshot (<=6 recent) + max_tokens=180.
    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };
    let capturedBody: any = null;
    let releaseTail!: () => void;
    const tailGate = new Promise<void>(resolve => { releaseTail = resolve; });

    const res = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "帮我看看服务延迟情况" }),
      caller,
      {
        streamPost: async (_url, _headers, body) => {
          capturedBody = JSON.parse(body.toString("utf8"));
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield sseChunk({ content: "好的，后台去查了，" });
              await tailGate;
              yield sseChunk({ content: "结果出来会通知你，你可以继续说。" });
              yield Buffer.from("data: [DONE]\n\n", "utf8");
            })(),
          };
        },
      },
    );

    expect(res.status).toBe(200);
    expect(capturedBody.max_tokens).toBe(180);
    const sysPrompt: string = capturedBody.messages[0].content;
    expect(sysPrompt).toContain("历史对话问题第14轮");
    expect(sysPrompt).not.toContain("历史对话问题第8轮");

    // Must receive index 0 BEFORE releasing tailGate!
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let raw = "";
    let firstSentence: SseEvent | undefined;
    while (!firstSentence) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
      firstSentence = parseSse(raw).find(e => e.event === "sentence");
    }
    expect(firstSentence).toEqual({ event: "sentence", data: { index: 0, text: "好的，后台去查了，" } });

    releaseTail();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
    }
    const allSentences = parseSse(raw).filter(e => e.event === "sentence").map(e => e.data);
    expect(allSentences).toEqual([
      { index: 0, text: "好的，后台去查了，" },
      { index: 1, text: "结果出来会通知你，你可以继续说。" },
    ]);
  });

  test("10. #6630 Direct async dispatch (default) vs high-risk gate vs confirm_only mode", async () => {
    const { db } = await import("./db.js");
    const {
      _resetVoiceRealtimeDegradedForTest,
      _resetVoiceRealtimeQuotasForTest,
      canDispatchVoiceRealtimeTask,
      handleVoiceRealtime,
      isHighRiskVoiceDispatch,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();
    _resetVoiceRealtimeQuotasForTest();
    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };

    // Unit-check gate logic
    expect(isHighRiskVoiceDispatch("帮我把生产数据库删库重来")).toBe(true);
    expect(isHighRiskVoiceDispatch("帮我重启生产 Hub 并全量升级节点")).toBe(true);
    expect(isHighRiskVoiceDispatch("帮我详细排查一下服务器有没有异常")).toBe(false);
    expect(canDispatchVoiceRealtimeTask("帮我详细排查一下服务器有没有异常", { task: "排查服务器日志与磁盘告警" }, "direct_async")).toBe(true);
    expect(canDispatchVoiceRealtimeTask("先别派，算了", { task: "排查服务器日志" }, "direct_async")).toBe(false);
    expect(canDispatchVoiceRealtimeTask("把生产数据库删库", { task: "执行删库操作" }, "direct_async")).toBe(false);
    expect(canDispatchVoiceRealtimeTask("确认，重启生产服务，去办吧", { task: "重启生产服务" }, "direct_async")).toBe(true);
    expect(canDispatchVoiceRealtimeTask("帮我查一下构建日志", { task: "查构建日志" }, "confirm_only")).toBe(false);
    expect(canDispatchVoiceRealtimeTask("好的，确认查一下构建日志", { task: "查构建日志" }, "confirm_only")).toBe(true);

    // Invalid dispatch_mode -> 400
    const badMode = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "测试", dispatch_mode: "bogus" }),
      caller,
    );
    expect(badMode.status).toBe(400);

    const countDispatches = () =>
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE to_name=?1 AND meta_json LIKE '%voice-realtime%'", targetAlias)?.n ?? 0;
    const baseCount = countDispatches();

    // (a) Default direct_async: normal spoken task with question phrasing ("有没有") dispatches in 1 step with async: true
    // and sentence frames are emitted BEFORE task_dispatched.
    const directRes = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "帮我详细排查一下服务器有没有异常",
        client_request_id: "dreq_66300000000000000000000000000001",
      }),
      caller,
      {
        notify: () => {},
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: "好的，后台去查了，你可以继续说。" });
            yield sseChunk({
              tool_calls: [{
                function: {
                  name: "confirm_and_dispatch",
                  arguments: JSON.stringify({ task: "排查服务器日志与异常告警", summary: "排查服务器异常" }),
                },
              }],
            });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );
    expect(directRes.status).toBe(200);
    const directEvents = parseSse(await directRes.text());
    const lastSentenceIdx = directEvents.map(e => e.event).lastIndexOf("sentence");
    const dispatchIdx = directEvents.findIndex(e => e.event === "task_dispatched");
    expect(lastSentenceIdx).toBeGreaterThanOrEqual(0);
    expect(dispatchIdx).toBeGreaterThan(lastSentenceIdx);
    expect(directEvents[dispatchIdx].data).toMatchObject({
      task: "排查服务器日志与异常告警",
      summary: "排查服务器异常",
      alias: targetAlias,
      node_id: targetNodeId,
      async: true,
      idempotent_replay: false,
    });
    expect(countDispatches()).toBe(baseCount + 1);

    // (b) High-risk destructive task WITHOUT explicit confirmation MUST be blocked even in direct_async!
    const highRiskBlocked = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "帮我切生产并全量升级所有节点",
        client_request_id: "dreq_66300000000000000000000000000002",
      }),
      caller,
      {
        notify: () => {},
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: "这个操作风险高，请您明确说确认后再执行。" });
            yield sseChunk({
              tool_calls: [{
                function: {
                  name: "confirm_and_dispatch",
                  arguments: JSON.stringify({ task: "切生产并全量升级所有节点" }),
                },
              }],
            });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );
    const hrBlockedEvents = parseSse(await highRiskBlocked.text());
    expect(hrBlockedEvents.some(e => e.event === "task_dispatched")).toBe(false);
    expect(hrBlockedEvents.find(e => e.event === "done")?.data.dispatched).toBe(false);
    expect(countDispatches()).toBe(baseCount + 1);

    // (c) confirm_only mode strictly blocks normal task without explicit confirmation
    const confirmOnlyBlocked = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "帮我查一下最近构建日志",
        dispatch_mode: "confirm_only",
        client_request_id: "dreq_66300000000000000000000000000003",
      }),
      caller,
      {
        notify: () => {},
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: "要我帮你查最近构建日志吗？请确认。" });
            yield sseChunk({
              tool_calls: [{
                function: {
                  name: "confirm_and_dispatch",
                  arguments: JSON.stringify({ task: "查询最近构建日志" }),
                },
              }],
            });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );
    const coEvents = parseSse(await confirmOnlyBlocked.text());
    expect(coEvents.some(e => e.event === "task_dispatched")).toBe(false);
    expect(countDispatches()).toBe(baseCount + 1);
  });

  test("11. #6630 Concurrent follow-up allows 4 active streams without 429 & per-origin TLS Keep-Alive agent reuses without leak", async () => {
    const {
      _resetVoiceRealtimeAgentsForTest,
      _resetVoiceRealtimeDegradedForTest,
      _resetVoiceRealtimeQuotasForTest,
      getVoiceRealtimeKeepAliveAgent,
      handleVoiceRealtime,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();
    _resetVoiceRealtimeQuotasForTest();
    _resetVoiceRealtimeAgentsForTest();

    // (a) Keep-Alive agent reuse by origin & bounded eviction (32 max, no leak)
    const a1 = getVoiceRealtimeKeepAliveAgent("https://dashscope.aliyuncs.com");
    const a2 = getVoiceRealtimeKeepAliveAgent("https://dashscope.aliyuncs.com");
    const b1 = getVoiceRealtimeKeepAliveAgent("https://api.deepseek.com");
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b1);
    expect((a1 as any).keepAlive).toBe(true);
    expect(a1.maxSockets).toBe(32);

    // Fill past 32 origins -> oldest ("https://dashscope.aliyuncs.com") is evicted & destroyed, next call creates fresh instance
    for (let i = 0; i < 32; i++) {
      getVoiceRealtimeKeepAliveAgent(`https://origin-${i}.example.com`);
    }
    const a3 = getVoiceRealtimeKeepAliveAgent("https://dashscope.aliyuncs.com");
    expect(a3).not.toBe(a1);
    _resetVoiceRealtimeAgentsForTest();

    // (b) 4 simultaneous in-flight voice follow-ups succeed (no 429); 5th gets 429 until one completes
    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };
    const gates: Array<() => void> = [];
    const startHeldTurn = (idx: number) => handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: `连续追问第${idx}句` }),
      caller,
      {
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: `第${idx}句马上回复。` });
            await new Promise<void>(resolve => { gates.push(resolve); });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );

    const activeResponses = await Promise.all([1, 2, 3, 4].map(startHeldTurn));
    for (const r of activeResponses) expect(r.status).toBe(200);

    // 5th concurrent turn hits 429 rate_limited
    const fifth = await startHeldTurn(5);
    expect(fifth.status).toBe(429);
    expect(await fifth.json()).toEqual({ ok: false, error: "rate_limited" });

    // Release all 4 streams and drain so slots return to 0
    for (const releaseGate of gates) releaseGate();
    await Promise.all(activeResponses.map(r => r.text()));

    // Subsequent turn succeeds again cleanly
    const afterRelease = await handleVoiceRealtime(
      makeReq({ network_id: netA, alias: targetAlias, node_id: targetNodeId, text: "释放后再问一句" }),
      caller,
      {
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: "已经恢复正常了。" });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );
    expect(afterRelease.status).toBe(200);
    expect(parseSse(await afterRelease.text()).find(e => e.event === "sentence")?.data.text).toBe("已经恢复正常了。");
  });

  test("12. #6639 Inline vision_frame routes to OpenAI-compat vision model with data URL & advertises voice_vision_v1", async () => {
    const {
      _resetVoiceRealtimeDegradedForTest,
      _resetVoiceRealtimeQuotasForTest,
      getVoiceRealtimeConfig,
      handleVoiceRealtime,
      matchesImageMagicBytes,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();
    _resetVoiceRealtimeQuotasForTest();

    // Minimal valid WebP (RIFF....WEBP)
    const validWebp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "ascii"),
      Buffer.from("VP8 ", "ascii"),
      Buffer.alloc(16, 0x2a),
    ]);
    expect(matchesImageMagicBytes(validWebp, "image/webp")).toBe(true);
    expect(matchesImageMagicBytes(validWebp, "image/png")).toBe(false);

    // Seed a verified vision provider on netA alongside existing qwen-plus
    await seedProvider(
      netA,
      "dashscope-vl",
      "通义视觉",
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
      ["qwen-vl-plus"],
      PROVIDER_SECRET,
      true,
      "verified",
      190,
    );
    expect(getVoiceRealtimeConfig(netA)).toMatchObject({
      voice_realtime_v1: true,
      voice_vision_v1: true,
      realtime_vision_model: "qwen-vl-plus",
      realtime_vision_provider: "通义视觉",
    });

    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };
    let capturedBody: any = null;
    let capturedUrl = "";

    const res = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "帮我看下这个报错弹窗是什么意思",
        vision_frame: {
          mime: "image/webp",
          data_base64: validWebp.toString("base64"),
          source: "screen",
          width: 1280,
          height: 720,
        },
      }),
      caller,
      {
        streamPost: async (url, _headers, body) => {
          capturedUrl = url.href;
          capturedBody = JSON.parse(body.toString("utf8"));
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield sseChunk({ content: "我看到屏幕上报了连接超时，可以先重试一次。" });
              yield Buffer.from("data: [DONE]\n\n", "utf8");
            })(),
          };
        },
      },
    );

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
    expect(capturedBody.model).toBe("qwen-vl-plus");
    const lastMsg = capturedBody.messages[capturedBody.messages.length - 1];
    expect(Array.isArray(lastMsg.content)).toBe(true);
    expect(lastMsg.content[1]).toEqual({
      type: "image_url",
      image_url: { url: `data:image/webp;base64,${validWebp.toString("base64")}`, detail: "low" },
    });

    const events = parseSse(await res.text());
    expect(events.filter(e => e.event === "sentence").map(e => e.data.text).join("")).toBe(
      "我看到屏幕上报了连接超时，可以先重试一次。",
    );
    expect(events.find(e => e.event === "done")?.data).toMatchObject({
      model: "qwen-vl-plus",
      vision_used: true,
      vision_degraded: false,
      dispatched: false,
    });
  });

  test("13. #6639 Anthropic Messages vision route streams text + tool_use & persists inline frame as structured meta.attachments", async () => {
    const { db } = await import("./db.js");
    const { vaultUpsert } = await import("./vault.js");
    const {
      _resetVoiceRealtimeDegradedForTest,
      _resetVoiceRealtimeQuotasForTest,
      handleVoiceRealtime,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();
    _resetVoiceRealtimeQuotasForTest();

    // Isolated network with ONLY an anthropic-messages vision provider
    const { register } = await import("./auth.js");
    const anthUser = register(`vrt_anth_${process.pid}_${Date.now()}`, "VoiceAnth-1!", undefined, "anth");
    expect(anthUser.ok).toBe(true);
    const netAnth = anthUser.network_id!;
    const anthAlias = "rt-anth-worker";
    const anthNodeId = "n_rt_anth_1";
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, display_name, runtime, model, network_id, owner_user_id, lifecycle_state)
       VALUES (?1, ?2, ?2, 'Anthropic视觉节点', 'claude-agent-sdk', 'claude-sonnet-4-5', ?3, ?4, 'active')`,
      [anthNodeId, anthAlias, netAnth, anthUser.user!.user_id],
    );
    db.run(
      `INSERT INTO sessions (alias, node_id, status, network_id) VALUES (?1, ?2, 'online', ?3)`,
      [anthAlias, anthNodeId, netAnth],
    );

    const anthSecret = "sk-ant-fixture-secret-vision-1234567890";
    vaultUpsert(netAnth, "hub_provider_anthropic_key", anthSecret);
    db.run(
      `INSERT INTO hub_provider_configs (network_id, provider_id, config_json, secret_key_ref, revision, updated_at, verification, verification_latency_ms)
       VALUES (?1, 'anthropic', ?2, 'hub_provider_anthropic_key', 1, ?3, 'verified', 210)`,
      [
        netAnth,
        JSON.stringify({
          id: "anthropic",
          label: "Anthropic",
          protocol: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
          models: ["claude-sonnet-4-5"],
          enabled: true,
        }),
        Date.now(),
      ],
    );

    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 0x55),
    ]);
    const uploadsRoot = join(DIR, "uploads-anth");
    const observerEvents: any[] = [];
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: any = null;

    const res = await handleVoiceRealtime(
      makeReq({
        network_id: netAnth,
        alias: anthAlias,
        node_id: anthNodeId,
        text: "帮我把画面里这个 TypeScript 报错顺手修掉",
        dispatch_mode: "direct_async",
        vision_frame: {
          mime: "image/png",
          data_base64: validPng.toString("base64"),
          source: "window",
          width: 960,
          height: 540,
        },
      }),
      { userId: anthUser.user!.user_id, username: anthUser.user!.username, tokenId: "tok_anth", isAdmin: false, defaultNetworkId: netAnth },
      {
        uploadsRoot,
        notify: () => {},
        notifyObserver: (_nid, ev) => { observerEvents.push(ev); },
        streamPost: async (url, headers, body) => {
          capturedUrl = url.href;
          capturedHeaders = headers;
          capturedBody = JSON.parse(body.toString("utf8"));
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield Buffer.from(
                `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "好的，后台去修这个报错，你可以继续说。" } })}\n\n`,
                "utf8",
              );
              yield Buffer.from(
                `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", content_block: { type: "tool_use", id: "toolu_1", name: "confirm_and_dispatch", input: {} } })}\n\n`,
                "utf8",
              );
              yield Buffer.from(
                `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: JSON.stringify({ task: "修复截图里的 TypeScript 类型报错，不要写 /api/files/evil1234", summary: "修复截图中的 TS 报错" }) } })}\n\n`,
                "utf8",
              );
              yield Buffer.from(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`, "utf8");
            })(),
          };
        },
      },
    );

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe("https://api.anthropic.com/v1/messages");
    expect(capturedHeaders["x-api-key"]).toBe(anthSecret);
    expect(capturedHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(capturedBody.model).toBe("claude-sonnet-4-5");
    expect(capturedBody.messages[0].content[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: validPng.toString("base64") },
    });

    const events = parseSse(await res.text());
    const dispatched = events.find(e => e.event === "task_dispatched");
    expect(dispatched).toBeTruthy();
    expect(dispatched!.data.attachments).toHaveLength(1);
    const att = dispatched!.data.attachments[0];
    expect(att).toMatchObject({ type: "file", mime: "image/png", size: validPng.length });
    expect(att.file_id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);

    // Stored DB row carries structured meta.attachments and ZERO bare /api/files/<id> in content (#5916)
    const row = db.get<{ content: string; meta_json: string }>(
      "SELECT content, meta_json FROM tasks WHERE task_id=?1",
      dispatched!.data.task_id,
    );
    expect(row!.content).not.toContain("/api/files/");
    const meta = JSON.parse(row!.meta_json);
    expect(meta.attachments).toHaveLength(1);
    expect(meta.attachments[0].file_id).toBe(att.file_id);
    expect(observerEvents.at(-1)?.request_attachment_count).toBe(1);

    // Verify persisted index entry is scoped to netAnth & caller
    const idx = JSON.parse(readFileSync(join(uploadsRoot, ".index", `${att.file_id}.json`), "utf8"));
    expect(idx.network_id).toBe(netAnth);
    expect(idx.owner_id).toBe(anthUser.user!.user_id);
    expect(idx.mime).toBe("image/png");
  });

  test("14. #6639 Inline vision_frame rejects >120KB with 413 and invalid magic bytes / MIME with 400", async () => {
    const {
      _resetVoiceRealtimeQuotasForTest,
      handleVoiceRealtime,
      MAX_INLINE_VISION_BYTES,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeQuotasForTest();
    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };

    // > 120 KB valid WebP -> 413 vision_frame_too_large
    const oversizedWebp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "ascii"),
      Buffer.alloc(MAX_INLINE_VISION_BYTES + 1024, 0x41),
    ]);
    const r413 = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "看下这张超大图",
        vision_frame: { mime: "image/webp", data_base64: oversizedWebp.toString("base64") },
      }),
      caller,
      { streamPost: async () => { throw new Error("must not call upstream on >120KB frame"); } },
    );
    expect(r413.status).toBe(413);
    expect(await r413.json()).toEqual({ ok: false, error: "vision_frame_too_large" });

    // Spoofed magic bytes (plain text claiming image/webp) -> 400 invalid_vision_frame
    const rBadMagic = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "看下伪造图",
        vision_frame: { mime: "image/webp", data_base64: Buffer.from("NOT_A_REAL_WEBP_IMAGE").toString("base64") },
      }),
      caller,
      { streamPost: async () => { throw new Error("must not call upstream on spoofed magic bytes"); } },
    );
    expect(rBadMagic.status).toBe(400);
    expect(await rBadMagic.json()).toEqual({ ok: false, error: "invalid_vision_frame" });

    // Disallowed MIME (image/svg+xml) -> 400 invalid_vision_frame
    const rSvg = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "看下 svg",
        vision_frame: { mime: "image/svg+xml", data_base64: Buffer.from("<svg/>").toString("base64") },
      }),
      caller,
      { streamPost: async () => { throw new Error("must not call upstream on svg"); } },
    );
    expect(rSvg.status).toBe(400);
    expect(await rSvg.json()).toEqual({ ok: false, error: "invalid_vision_frame" });
  });

  test("15. #6639 Uploaded file_id enforces same-network + DM fail-closed 403, <=2MB cap, and reuses file_id on direct_async dispatch", async () => {
    const { db } = await import("./db.js");
    const {
      _resetVoiceRealtimeDegradedForTest,
      _resetVoiceRealtimeQuotasForTest,
      handleVoiceRealtime,
      MAX_FILE_VISION_BYTES,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();
    _resetVoiceRealtimeQuotasForTest();

    const uploadsRoot = join(DIR, "uploads-fileid-authz");
    const validJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x33)]);
    const writeFixtureUpload = (
      fileId: string,
      opts: { networkId: string; ownerId: string; scope?: "dm"; sizeOverride?: number; bytes?: Buffer },
    ) => {
      const bytes = opts.bytes ?? validJpeg;
      const bucket = "2026-12-22";
      mkdirSync(join(uploadsRoot, bucket), { recursive: true });
      mkdirSync(join(uploadsRoot, ".index"), { recursive: true });
      writeFileSync(join(uploadsRoot, bucket, `${fileId}.jpg`), bytes);
      const entry: Record<string, unknown> = {
        file_id: fileId,
        date_bucket: bucket,
        ext: ".jpg",
        name: `${fileId}.jpg`,
        mime: "image/jpeg",
        size: opts.sizeOverride ?? bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        uploaded_at: new Date().toISOString(),
        owner_id: opts.ownerId,
        network_id: opts.networkId,
        ...(opts.scope ? { scope: opts.scope } : {}),
      };
      writeFileSync(join(uploadsRoot, ".index", `${fileId}.json`), JSON.stringify(entry));
    };

    const caller = { userId: ownerUserId, username: ownerUsername, tokenId: "tok_owner", isAdmin: false, defaultNetworkId: netA };

    // (a) Cross-network file_id (belongs to netB) -> 403 file_access_denied
    writeFixtureUpload("crossnet_12345678", { networkId: netB, ownerId: ownerUserId });
    const rCrossNet = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "看下别网的图",
        vision_frame: { mime: "image/jpeg", file_id: "crossnet_12345678" },
      }),
      caller,
      { uploadsRoot, streamPost: async () => { throw new Error("must not call upstream on cross-network file_id"); } },
    );
    expect(rCrossNet.status).toBe(403);
    expect(await rCrossNet.json()).toEqual({ ok: false, error: "file_access_denied" });

    // (b) DM-scoped file uploaded by another user in same network -> 403 file_access_denied
    writeFixtureUpload("dmsecret_12345678", { networkId: netA, ownerId: "u_someone_else", scope: "dm" });
    const rDmDenied = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "看下私信图",
        vision_frame: { mime: "image/jpeg", file_id: "dmsecret_12345678" },
      }),
      caller,
      { uploadsRoot, streamPost: async () => { throw new Error("must not call upstream on unauthorized DM file"); } },
    );
    expect(rDmDenied.status).toBe(403);
    expect(await rDmDenied.json()).toEqual({ ok: false, error: "file_access_denied" });

    // (c) >2MB same-network file_id -> 413 vision_frame_too_large
    writeFixtureUpload("toobigfl_12345678", { networkId: netA, ownerId: ownerUserId, sizeOverride: MAX_FILE_VISION_BYTES + 1 });
    const rTooBig = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "看下超大附件",
        vision_frame: { mime: "image/jpeg", file_id: "toobigfl_12345678" },
      }),
      caller,
      { uploadsRoot, streamPost: async () => { throw new Error("must not call upstream on >2MB file_id"); } },
    );
    expect(rTooBig.status).toBe(413);
    expect(await rTooBig.json()).toEqual({ ok: false, error: "vision_frame_too_large" });

    // (d) Authorized same-network file_id -> succeeds & reuses exact file_id in meta.attachments on direct_async dispatch
    writeFixtureUpload("validimg_12345678", { networkId: netA, ownerId: ownerUserId });
    const rOk = await handleVoiceRealtime(
      makeReq({
        network_id: netA,
        alias: targetAlias,
        node_id: targetNodeId,
        text: "按这张图帮我后台查一下",
        dispatch_mode: "direct_async",
        vision_frame: { mime: "image/jpeg", file_id: "validimg_12345678", source: "camera" },
      }),
      caller,
      {
        uploadsRoot,
        notify: () => {},
        streamPost: async () => ({
          status: 200,
          contentType: "text/event-stream",
          stream: (async function* () {
            yield sseChunk({ content: "好的，后台按这张图去查了。" });
            yield sseChunk({
              tool_calls: [{
                function: {
                  name: "confirm_and_dispatch",
                  arguments: JSON.stringify({ task: "根据用户提供的设备照片核查报错灯状态", summary: "核查照片中的设备状态" }),
                },
              }],
            });
            yield Buffer.from("data: [DONE]\n\n", "utf8");
          })(),
        }),
      },
    );
    expect(rOk.status).toBe(200);
    const events = parseSse(await rOk.text());
    const dispatched = events.find(e => e.event === "task_dispatched");
    expect(dispatched).toBeTruthy();
    expect(dispatched!.data.attachments).toHaveLength(1);
    expect(dispatched!.data.attachments[0].file_id).toBe("validimg_12345678");
    const taskRow = db.get<{ meta_json: string }>("SELECT meta_json FROM tasks WHERE task_id=?1", dispatched!.data.task_id);
    expect(JSON.parse(taskRow!.meta_json).attachments[0].file_id).toBe("validimg_12345678");
  });

  test("16. #6639 No-vision-model graceful SSE fallback (never 500 or drop call)", async () => {
    const { db } = await import("./db.js");
    const { register } = await import("./auth.js");
    const {
      _resetVoiceRealtimeDegradedForTest,
      _resetVoiceRealtimeQuotasForTest,
      getVoiceRealtimeConfig,
      handleVoiceRealtime,
    } = await import("./voice-realtime.js");
    _resetVoiceRealtimeDegradedForTest();
    _resetVoiceRealtimeQuotasForTest();

    const validWebp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "ascii"),
      Buffer.alloc(16, 0x11),
    ]);

    // (a) Network with ZERO models at all -> still 200 SSE vision_fallback + spoken sentence (never 500/503)
    const emptyOwner = register(`vrt_novis_empty_${process.pid}_${Date.now()}`, "NoVisEmpty-1!", undefined, "nv");
    expect(emptyOwner.ok).toBe(true);
    const netEmpty = emptyOwner.network_id!;
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, lifecycle_state) VALUES ('n_nv_empty', 'nv-empty', 'nv-empty', 'codex-sdk', ?1, ?2, 'active')`,
      [netEmpty, emptyOwner.user!.user_id],
    );
    db.run(`INSERT INTO sessions (alias, node_id, status, network_id) VALUES ('nv-empty', 'n_nv_empty', 'online', ?1)`, [netEmpty]);
    expect(getVoiceRealtimeConfig(netEmpty)).toMatchObject({ voice_realtime_v1: false, voice_vision_v1: false });

    const rEmpty = await handleVoiceRealtime(
      makeReq({
        network_id: netEmpty,
        alias: "nv-empty",
        node_id: "n_nv_empty",
        text: "你看我屏幕上有啥",
        vision_frame: { mime: "image/webp", data_base64: validWebp.toString("base64") },
      }),
      { userId: emptyOwner.user!.user_id, username: emptyOwner.user!.username, tokenId: "tok_nv_e", isAdmin: false, defaultNetworkId: netEmpty },
    );
    expect(rEmpty.status).toBe(200);
    expect(rEmpty.headers.get("content-type")).toContain("text/event-stream");
    const emptyEvents = parseSse(await rEmpty.text());
    expect(emptyEvents.find(e => e.event === "vision_fallback")?.data).toEqual({
      reason: "no_vision_model",
      degraded_to_text: true,
    });
    expect(emptyEvents.filter(e => e.event === "sentence").length).toBe(1);
    expect(emptyEvents.find(e => e.event === "done")?.data).toMatchObject({
      vision_used: false,
      vision_degraded: true,
      dispatched: false,
    });

    // (b) Network with ONLY text-only model (deepseek-chat) -> emits vision_fallback + streams text-only model smoothly
    await seedProvider(netEmpty, "deepseek", "DeepSeek", "https://api.deepseek.com/v1", ["deepseek-chat"], DEEPSEEK_SECRET, true, "verified", 250);
    expect(getVoiceRealtimeConfig(netEmpty)).toMatchObject({ voice_realtime_v1: true, voice_vision_v1: false });

    let receivedBody: any = null;
    const rDegraded = await handleVoiceRealtime(
      makeReq({
        network_id: netEmpty,
        alias: "nv-empty",
        node_id: "n_nv_empty",
        text: "你看我屏幕上有啥",
        vision_frame: { mime: "image/webp", data_base64: validWebp.toString("base64") },
      }),
      { userId: emptyOwner.user!.user_id, username: emptyOwner.user!.username, tokenId: "tok_nv_e", isAdmin: false, defaultNetworkId: netEmpty },
      {
        streamPost: async (_url, _headers, body) => {
          receivedBody = JSON.parse(body.toString("utf8"));
          return {
            status: 200,
            contentType: "text/event-stream",
            stream: (async function* () {
              yield sseChunk({ content: "当前看不到你的画面，你可以直接口述报错信息。" });
              yield Buffer.from("data: [DONE]\n\n", "utf8");
            })(),
          };
        },
      },
    );
    expect(rDegraded.status).toBe(200);
    // Text-only fallback must NOT send image_url blocks to a text-only model
    expect(typeof receivedBody.messages[receivedBody.messages.length - 1].content).toBe("string");
    const degEvents = parseSse(await rDegraded.text());
    expect(degEvents[0]).toEqual({
      event: "vision_fallback",
      data: { reason: "no_vision_model", degraded_to_text: true },
    });
    expect(degEvents.filter(e => e.event === "sentence").map(e => e.data.text).join("")).toBe("当前看不到你的画面，你可以直接口述报错信息。");
    expect(degEvents.find(e => e.event === "done")?.data).toMatchObject({
      model: "deepseek-chat",
      vision_used: false,
      vision_degraded: true,
    });
  });
});
