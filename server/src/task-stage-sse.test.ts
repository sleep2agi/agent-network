// #5998 — Lightweight `task_stage` SSE push tests:
//   1. Full stage sequence: delivered → acked → running → runtime_submitted → consumed
//      (plus idempotent no-spam on repeat evidence calls, and matching /api/tasks fields)
//   2. Audience & permission isolation: sender + unrestricted observer + restricted member
//      with/without agent grants + cross-network tenant isolation
//   3. Strict metadata-only whitelist: zero task content / result / attachment leakage
//   4. Non-blocking fault tolerance: throwing push sinks never break primary DB writes
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTaskStagePayload, pushTaskStageEvent, sanitizeTaskStageDetail } from "./task-stage-push.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-task-stage-sse-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}

const stamp = `${process.pid}_${Date.now()}`;
const PW = "TaskStagePassw0rd!5998";

let server: any;
let base = "";
let netA = "";
let netB = "";

let ownerAUsername = "";
let ownerAToken = "";
let adminAToken = "";
let restrictedGrantedToken = "";
let restrictedNoneToken = "";
let ownerBToken = "";

let nodeXId = "";
let nodeXAlias = "";
let nodeXToken = "";

let nodeZId = "";
let nodeZAlias = "";
let nodeZToken = "";

interface SseCollector {
  events: any[];
  waitFor: (pred: (ev: any) => boolean, timeoutMs?: number) => Promise<any>;
  close: () => void;
}

async function openSse(urlPath: string, token: string): Promise<SseCollector> {
  const controller = new AbortController();
  const res = await fetch(`${base}${urlPath}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  const events: any[] = [];
  const waiters: Array<{ pred: (ev: any) => boolean; resolve: (ev: any) => void }> = [];

  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              const ev = JSON.parse(raw);
              events.push(ev);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i].pred(ev)) {
                  const w = waiters.splice(i, 1)[0];
                  w.resolve(ev);
                }
              }
            } catch {}
          }
        }
      }
    } catch {}
  })();

  const waitFor = (pred: (ev: any) => boolean, timeoutMs = 4000) => {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`SSE waitFor timeout (${timeoutMs}ms) on ${urlPath}; events=${JSON.stringify(events)}`)),
        timeoutMs,
      );
      waiters.push({
        pred,
        resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
      });
    });
  };

  await waitFor((ev) => ev.type === "connected", 4000);
  return {
    events,
    waitFor,
    close: () => {
      try { controller.abort(); } catch {}
    },
  };
}

async function api(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body: json, text };
}

async function mcpTool(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const dataLines = raw.split("\n").filter((x) => x.startsWith("data:"));
  const payload = dataLines.length
    ? JSON.parse(dataLines.at(-1)!.slice(5).trim())
    : JSON.parse(raw);
  if (payload.error) return { ok: false, rpc_error: payload.error };
  const text = payload.result?.content?.[0]?.text;
  try { return JSON.parse(text); } catch { return { ok: false, raw: text }; }
}

beforeAll(async () => {
  const dbMod = await import("./db.js");
  const authMod = await import("./auth.js");
  const { replaceAgentGrants } = await import("./agent-access.js");
  const { db } = dbMod;

  // Consume bootstrap global Hub admin slot so ownerA / ownerB are ordinary users
  authMod.register(`ts_boot_${stamp}`, PW, undefined, "seed");

  ownerAUsername = `ts_ownerA_${stamp}`;
  const oA = authMod.register(ownerAUsername, PW, undefined, "seed");
  const admA = authMod.register(`ts_adminA_${stamp}`, PW, undefined, "seed");
  const memGranted = authMod.register(`ts_memG_${stamp}`, PW, undefined, "seed");
  const memNone = authMod.register(`ts_memN_${stamp}`, PW, undefined, "seed");
  const oB = authMod.register(`ts_ownerB_${stamp}`, PW, undefined, "seed");
  expect(oA.ok && admA.ok && memGranted.ok && memNone.ok && oB.ok).toBe(true);

  ownerAToken = oA.token!;
  adminAToken = admA.token!;
  restrictedGrantedToken = memGranted.token!;
  restrictedNoneToken = memNone.token!;
  ownerBToken = oB.token!;
  netA = oA.network_id!;
  netB = oB.network_id!;

  const uid = (u: string) => db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", u)!.user_id;
  const ownerAId = uid(ownerAUsername);
  const adminAId = uid(`ts_adminA_${stamp}`);
  const memGId = uid(`ts_memG_${stamp}`);
  const memNId = uid(`ts_memN_${stamp}`);

  authMod.addNetworkMember(netA, adminAId, "admin", ownerAId, { agentAccess: "all" });
  authMod.addNetworkMember(netA, memGId, "member", ownerAId, { agentAccess: "granted" });
  authMod.addNetworkMember(netA, memNId, "member", ownerAId, { agentAccess: "granted" });

  nodeXId = `node_ts_x_${stamp}`;
  nodeXAlias = `ts-agent-x-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [nodeXId, nodeXAlias, netA, ownerAId],
  );
  const ntX = authMod.createNetworkTokenForNode(ownerAId, netA, nodeXAlias, nodeXId);
  expect(ntX.ok).toBe(true);
  nodeXToken = ntX.token!;

  nodeZId = `node_ts_z_${stamp}`;
  nodeZAlias = `ts-agent-z-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [nodeZId, nodeZAlias, netA, ownerAId],
  );
  const ntZ = authMod.createNetworkTokenForNode(ownerAId, netA, nodeZAlias, nodeZId);
  expect(ntZ.ok).toBe(true);
  nodeZToken = ntZ.token!;

  // Grant ONLY nodeX to memG (nodeZ remains ungranted); memN has zero grants
  const grantRes = replaceAgentGrants({
    networkId: netA,
    userId: memGId,
    grants: [{ node_id: nodeXId, can_message: true }],
    actorUserId: ownerAId,
  });
  expect(grantRes.ok).toBe(true);

  const srvMod: any = await import("./server.js");
  server = srvMod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;

  await mcpTool(nodeXToken, "report_status", { resume_id: `r_${nodeXId}`, alias: nodeXAlias, node_id: nodeXId, status: "idle" });
  await mcpTool(nodeZToken, "report_status", { resume_id: `r_${nodeZId}`, alias: nodeZAlias, node_id: nodeZId, status: "idle" });
}, 30_000);

afterAll(() => {
  try { server?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#5998 task_stage SSE push", () => {
  test("1. Unit: buildTaskStagePayload whitelists metadata only & pushTaskStageEvent isolates throwing sinks", () => {
    const rawWithSecret = {
      networkId: "net_1",
      taskId: "t_1",
      from: "alice",
      to: "agent-x",
      status: "acked",
      runtimeSubmittedAt: null,
      consumedAt: null,
      content: "SUPER-SECRET-PROMPT",
      result: "SUPER-SECRET-REPLY",
      attachments: [{ file_id: "f_1" }],
    } as any;
    const built = buildTaskStagePayload(rawWithSecret);
    expect(built).toEqual({
      type: "task_stage",
      task_id: "t_1",
      from: "alice",
      to: "agent-x",
      status: "acked",
      runtime_submitted_at: null,
      consumed_at: null,
    });
    expect(Object.keys(built!).sort()).toEqual([
      "consumed_at",
      "from",
      "runtime_submitted_at",
      "status",
      "task_id",
      "to",
      "type",
    ]);

    // Throwing pushToSession must NOT throw AND must NOT prevent pushToObserver from running
    let observerGot: Record<string, unknown> | null = null;
    expect(() =>
      pushTaskStageEvent(rawWithSecret, {
        pushToSession: () => { throw new Error("simulated session SSE failure"); },
        pushToObserver: (_net, ev) => { observerGot = ev; },
      }),
    ).not.toThrow();
    expect(observerGot).toEqual(built);

    // Both sinks throwing must still swallow cleanly
    expect(() =>
      pushTaskStageEvent(rawWithSecret, {
        pushToSession: () => { throw new Error("boom-1"); },
        pushToObserver: () => { throw new Error("boom-2"); },
      }),
    ).not.toThrow();

    // Missing required fields returns false without calling sinks
    let called = false;
    expect(pushTaskStageEvent({ taskId: "", from: "alice", to: "agent-x", status: "acked" }, {
      pushToSession: () => { called = true; },
      pushToObserver: () => { called = true; },
    })).toBe(false);
    expect(called).toBe(false);
  });

  test("2. Full lifecycle (delivered → acked → running → runtime_submitted → consumed), zero body leakage & strict ACL/tenant isolation", async () => {
    const secretPromptX = `CONFIDENTIAL-PROMPT-X-${Date.now()}`;
    const secretPromptZ = `CONFIDENTIAL-PROMPT-Z-${Date.now()}`;

    // Restricted member without grants cannot subscribe to owner's personal channel
    const hijackRes = await fetch(`${base}/events/${encodeURIComponent(ownerAUsername)}?network_id=${netA}`, {
      headers: { Authorization: `Bearer ${restrictedNoneToken}`, Accept: "text/event-stream" },
    });
    expect(hijackRes.status).toBe(403);

    const senderSub = await openSse(`/events/${encodeURIComponent(ownerAUsername)}?network_id=${netA}`, ownerAToken);
    const adminObs = await openSse(`/events/network/${netA}`, adminAToken);
    const grantedObs = await openSse(`/events/network/${netA}`, restrictedGrantedToken);
    const noneObs = await openSse(`/events/network/${netA}`, restrictedNoneToken);
    const foreignObs = await openSse(`/events/network/${netB}`, ownerBToken);

    try {
      // ── Task 1: ownerA → nodeX (memG IS granted nodeX; memN is NOT; ownerB is foreign) ──
      const dispatchX = await api(ownerAToken, "POST", "/api/task", {
        alias: nodeXAlias,
        task: secretPromptX,
        network_id: netA,
      });
      expect([200, 202]).toContain(dispatchX.status);
      const taskXId = dispatchX.body.task_id as string;

      // Stage 1: ack_inbox (delivered → acked)
      const ackRes = await mcpTool(nodeXToken, "ack_inbox", { alias: nodeXAlias, message_id: taskXId });
      expect(ackRes).toEqual({ ok: true });

      const ackSenderEv = await senderSub.waitFor((e) => e.type === "task_stage" && e.task_id === taskXId && e.status === "acked");
      const ackAdminEv = await adminObs.waitFor((e) => e.type === "task_stage" && e.task_id === taskXId && e.status === "acked");
      const ackGrantedEv = await grantedObs.waitFor((e) => e.type === "task_stage" && e.task_id === taskXId && e.status === "acked");

      expect(ackSenderEv).toEqual({
        type: "task_stage",
        task_id: taskXId,
        from: ownerAUsername,
        to: nodeXAlias,
        status: "acked",
        runtime_submitted_at: null,
        consumed_at: null,
      });
      expect(ackAdminEv).toMatchObject({
        type: "task_stage",
        task_id: taskXId,
        from: ownerAUsername,
        to: nodeXAlias,
        status: "acked",
        runtime_submitted_at: null,
        consumed_at: null,
        network_id: netA,
        scope: "network",
      });
      expect(ackGrantedEv.task_id).toBe(taskXId);

      // Stage 2: report_status(working) (acked → running)
      const runRes = await mcpTool(nodeXToken, "report_status", {
        resume_id: `r_${nodeXId}`,
        alias: nodeXAlias,
        node_id: nodeXId,
        status: "working",
        task: secretPromptX,
      });
      expect(runRes.ok).toBe(true);

      const runSenderEv = await senderSub.waitFor((e) => e.type === "task_stage" && e.task_id === taskXId && e.status === "running");
      const runAdminEv = await adminObs.waitFor((e) => e.type === "task_stage" && e.task_id === taskXId && e.status === "running");
      expect(runSenderEv.from).toBe(ownerAUsername);
      expect(runSenderEv.to).toBe(nodeXAlias);
      expect(runAdminEv.status).toBe("running");

      // Stage 3: mark_tasks_runtime_submitted
      const subRes = await mcpTool(nodeXToken, "mark_tasks_runtime_submitted", { task_ids: [taskXId] });
      expect(subRes.ok).toBe(true);

      const subSenderEv = await senderSub.waitFor(
        (e) => e.type === "task_stage" && e.task_id === taskXId && typeof e.runtime_submitted_at === "string" && e.consumed_at === null,
      );
      const subAdminEv = await adminObs.waitFor(
        (e) => e.type === "task_stage" && e.task_id === taskXId && typeof e.runtime_submitted_at === "string" && e.consumed_at === null,
      );
      expect(subSenderEv.status).toBe("running");
      expect(subAdminEv.runtime_submitted_at).toBe(subSenderEv.runtime_submitted_at);

      // Idempotent repeat call must NOT emit a duplicate task_stage frame
      const stageCountBeforeRepeat = senderSub.events.filter((e) => e.type === "task_stage" && e.task_id === taskXId).length;
      const repeatSubRes = await mcpTool(nodeXToken, "mark_tasks_runtime_submitted", { task_ids: [taskXId] });
      expect(repeatSubRes.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      expect(senderSub.events.filter((e) => e.type === "task_stage" && e.task_id === taskXId).length).toBe(stageCountBeforeRepeat);

      // Stage 4: mark_tasks_consumed
      const conRes = await mcpTool(nodeXToken, "mark_tasks_consumed", {
        task_ids: [taskXId],
        task_contexts: [{ task_id: taskXId, thread_id: "thr_5998", turn_id: "trn_5998" }],
      });
      expect(conRes.ok).toBe(true);

      const conSenderEv = await senderSub.waitFor(
        (e) => e.type === "task_stage" && e.task_id === taskXId && typeof e.consumed_at === "string",
      );
      const conAdminEv = await adminObs.waitFor(
        (e) => e.type === "task_stage" && e.task_id === taskXId && typeof e.consumed_at === "string",
      );
      expect(conSenderEv.runtime_submitted_at).toBe(subSenderEv.runtime_submitted_at);
      expect(conAdminEv.consumed_at).toBe(conSenderEv.consumed_at);

      // Verify /api/tasks matches pushed timestamps
      const taskRead = await api(ownerAToken, "GET", `/api/tasks?task_id=${encodeURIComponent(taskXId)}&skip_stats=1`);
      expect(taskRead.status).toBe(200);
      expect(taskRead.body.tasks[0].runtime_submitted_at).toBe(conSenderEv.runtime_submitted_at);
      expect(taskRead.body.tasks[0].consumed_at).toBe(conSenderEv.consumed_at);

      // ── Task 2: ownerA → nodeZ (UNGRANTED to memG and memN) ──
      const dispatchZ = await api(ownerAToken, "POST", "/api/task", {
        alias: nodeZAlias,
        task: secretPromptZ,
        network_id: netA,
      });
      expect([200, 202]).toContain(dispatchZ.status);
      const taskZId = dispatchZ.body.task_id as string;

      expect((await mcpTool(nodeZToken, "ack_inbox", { alias: nodeZAlias, message_id: taskZId })).ok).toBe(true);
      expect((await mcpTool(nodeZToken, "report_status", {
        resume_id: `r_${nodeZId}`, alias: nodeZAlias, node_id: nodeZId, status: "working", task: secretPromptZ,
      })).ok).toBe(true);
      expect((await mcpTool(nodeZToken, "mark_tasks_consumed", { task_ids: [taskZId] })).ok).toBe(true);

      // Wait until adminObs confirms all stages for taskZ arrived (proves flush completed)
      await adminObs.waitFor((e) => e.type === "task_stage" && e.task_id === taskZId && typeof e.consumed_at === "string");
      await new Promise((r) => setTimeout(r, 80));

      // Strict isolation checks:
      // 1. Restricted member granted ONLY nodeX NEVER sees any taskZ events
      expect(grantedObs.events.some((e) => e.task_id === taskZId)).toBe(false);
      // 2. Restricted member with zero grants NEVER sees taskX OR taskZ events
      expect(noneObs.events.some((e) => e.type === "task_stage")).toBe(false);
      // 3. Cross-network user NEVER sees any netA task_stage events
      expect(foreignObs.events.some((e) => e.type === "task_stage")).toBe(false);

      // Strict metadata-only / zero-content check across ALL streams
      for (const stream of [senderSub, adminObs, grantedObs, noneObs, foreignObs]) {
        const serialized = JSON.stringify(stream.events);
        expect(serialized).not.toContain(secretPromptX);
        expect(serialized).not.toContain(secretPromptZ);
        for (const ev of stream.events.filter((e) => e.type === "task_stage")) {
          expect(ev.content).toBeUndefined();
          expect(ev.result).toBeUndefined();
          expect(ev.attachments).toBeUndefined();
        }
      }
    } finally {
      senderSub.close();
      adminObs.close();
      grantedObs.close();
      noneObs.close();
      foreignObs.close();
    }
  });

  test("3. Restricted member sees own granted-agent stages on personal channel & observer, never sees ungranted-to-granted inter-agent stages", async () => {
    const memGUsername = `ts_memG_${stamp}`;
    const ownSub = await openSse(`/events/${encodeURIComponent(memGUsername)}?network_id=${netA}`, restrictedGrantedToken);
    const obsSub = await openSse(`/events/network/${netA}`, restrictedGrantedToken);
    const adminObs = await openSse(`/events/network/${netA}`, adminAToken);

    try {
      // 3a. memG sends directly to granted nodeX → memG receives task_stage on BOTH personal and observer streams
      const ownPrompt = `MEMG-OWN-PROMPT-${Date.now()}`;
      const ownDispatch = await api(restrictedGrantedToken, "POST", "/api/task", {
        alias: nodeXAlias,
        task: ownPrompt,
        network_id: netA,
      });
      expect([200, 202]).toContain(ownDispatch.status);
      const ownTaskId = ownDispatch.body.task_id as string;

      expect((await mcpTool(nodeXToken, "ack_inbox", { alias: nodeXAlias, message_id: ownTaskId })).ok).toBe(true);
      const ownAckEv = await ownSub.waitFor((e) => e.type === "task_stage" && e.task_id === ownTaskId && e.status === "acked");
      expect(ownAckEv.from).toBe(memGUsername);
      expect(ownAckEv.to).toBe(nodeXAlias);
      await obsSub.waitFor((e) => e.type === "task_stage" && e.task_id === ownTaskId && e.status === "acked");

      // 3b. Ungranted nodeZ sends to granted nodeX → admin sees it, restricted memG MUST NOT see it
      const hiddenPrompt = `HIDDEN-INTERAGENT-ZX-${Date.now()}`;
      const zxDispatch = await api(nodeZToken, "POST", "/api/task", {
        alias: nodeXAlias,
        task: hiddenPrompt,
        network_id: netA,
      });
      expect([200, 202]).toContain(zxDispatch.status);
      const zxTaskId = zxDispatch.body.task_id as string;

      expect((await mcpTool(nodeXToken, "ack_inbox", { alias: nodeXAlias, message_id: zxTaskId })).ok).toBe(true);
      expect((await mcpTool(nodeXToken, "mark_tasks_consumed", { task_ids: [zxTaskId] })).ok).toBe(true);

      await adminObs.waitFor((e) => e.type === "task_stage" && e.task_id === zxTaskId && typeof e.consumed_at === "string");
      await new Promise((r) => setTimeout(r, 80));

      expect(ownSub.events.some((e) => e.task_id === zxTaskId)).toBe(false);
      expect(obsSub.events.some((e) => e.task_id === zxTaskId)).toBe(false);
      expect(JSON.stringify(ownSub.events)).not.toContain(ownPrompt);
      expect(JSON.stringify(obsSub.events)).not.toContain(hiddenPrompt);
    } finally {
      ownSub.close();
      obsSub.close();
      adminObs.close();
    }
  });

  test("4. Closed / aborted SSE subscribers never block or fail ack_inbox, report_status(working), or runtime evidence", async () => {
    const flakySender = await openSse(`/events/${encodeURIComponent(ownerAUsername)}?network_id=${netA}`, ownerAToken);
    const flakyObserver = await openSse(`/events/network/${netA}`, adminAToken);
    // Immediately abort both streams before triggering stage transitions
    flakySender.close();
    flakyObserver.close();

    const prompt = `FLAKY-SSE-PROMPT-${Date.now()}`;
    const dispatch = await api(ownerAToken, "POST", "/api/task", {
      alias: nodeXAlias,
      task: prompt,
      network_id: netA,
    });
    expect([200, 202]).toContain(dispatch.status);
    const taskId = dispatch.body.task_id as string;

    expect(await mcpTool(nodeXToken, "ack_inbox", { alias: nodeXAlias, message_id: taskId })).toEqual({ ok: true });
    expect((await mcpTool(nodeXToken, "report_status", {
      resume_id: `r_${nodeXId}`, alias: nodeXAlias, node_id: nodeXId, status: "working", task: prompt,
    })).ok).toBe(true);
    expect((await mcpTool(nodeXToken, "mark_tasks_runtime_submitted", { task_ids: [taskId] })).ok).toBe(true);
    expect((await mcpTool(nodeXToken, "mark_tasks_consumed", { task_ids: [taskId] })).ok).toBe(true);
  });

  test("5. #6007 buildTaskStagePayload optional stage/detail/step_count/stage_updated_at & server-side sanitization", () => {
    const built = buildTaskStagePayload({
      networkId: "net_1",
      taskId: "t_6007",
      from: "alice",
      to: "agent-x",
      status: "running",
      runtimeSubmittedAt: "2026-12-07 12:00:00",
      consumedAt: "2026-12-07 12:00:01",
      stage: "tool",
      detail: "调用工具: run_command\nBearer secretTok999 ntok_secret123456 https://evil.example/a?t=1 /home/ubuntu/secret.key /srv/app/db.env /mnt/data/cred.json " + "长".repeat(150),
      stepCount: 4,
      stageUpdatedAt: "2026-12-07T12:00:05.000Z",
    });
    expect(built).toMatchObject({
      type: "task_stage",
      task_id: "t_6007",
      status: "running",
      stage: "tool",
      step_count: 4,
      stage_updated_at: "2026-12-07T12:00:05.000Z",
    });
    expect(built!.detail).toBeDefined();
    expect(built!.detail!).not.toContain("\n");
    expect(built!.detail!).not.toContain("secretTok999");
    expect(built!.detail!).not.toContain("ntok_secret123456");
    expect(built!.detail!).not.toContain("https://evil.example");
    expect(built!.detail!).not.toContain("/home/ubuntu/secret.key");
    expect(built!.detail!).not.toContain("/srv/app/db.env");
    expect(built!.detail!).not.toContain("/mnt/data/cred.json");
    expect(Array.from(built!.detail!).length).toBeLessThanOrEqual(120);
    expect(sanitizeTaskStageDetail("   \n\t  ")).toBeUndefined();

    // Invalid stage is ignored without breaking legacy fields
    const invalidStage = buildTaskStagePayload({
      taskId: "t_6007_bad",
      from: "alice",
      to: "agent-x",
      status: "running",
      stage: "evil_stage",
    });
    expect(invalidStage?.stage).toBeUndefined();
  });

  test("6. #6007 reportTaskStageMemory is strictly memory-only (ZERO DB writes, cached lookup after miss)", async () => {
    const { clearTaskStageMemoryForTest, reportTaskStageMemory } = await import("./task-stage-memory.js");
    clearTaskStageMemoryForTest();
    let lookups = 0;
    const pushed: Record<string, unknown>[] = [];
    const lookupTask = () => {
      lookups += 1;
      return {
        task_id: "t_mem_1",
        network_id: "net_mem",
        from_name: "alice",
        to_name: "agent-x",
        to_node_id: "node_mem_x",
        status: "running",
        runtime_submitted_at: "2026-12-07 12:00:00",
        consumed_at: "2026-12-07 12:00:01",
      };
    };
    const resolveCaller = () => ({ ok: true as const, kind: "node" as const, nodeId: "node_mem_x", alias: "agent-x", networkId: "net_mem" });
    const pushDeps = {
      pushToSession: (_s: string, ev: Record<string, unknown>) => { pushed.push(ev); },
      pushToObserver: () => {},
    };

    let clock = 1_700_000_000_000;
    for (let i = 1; i <= 10; i++) {
      clock += 600;
      const res = reportTaskStageMemory(
        {
          tokenId: "tok_mem_x",
          networkId: "net_mem",
          nodeToken: true,
          taskId: "t_mem_1",
          stage: i % 2 === 0 ? "tool" : "thinking",
          detail: i % 2 === 0 ? `调用工具: step_${i}` : "正在思考…",
          stepCount: i,
        },
        { now: () => clock, lookupTask, resolveCaller: resolveCaller as any, pushDeps },
      );
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.step_count).toBe(i);
    }
    // Only 1 read-only lookup on cache miss; remaining 9 updates hit pure memory
    expect(lookups).toBe(1);
    expect(pushed).toHaveLength(10);
    expect(pushed[9]).toMatchObject({
      type: "task_stage",
      task_id: "t_mem_1",
      stage: "tool",
      detail: "调用工具: step_10",
      step_count: 10,
    });

    // Out-of-order stale step (e.g. delayed step 1 "starting" arriving after step 10 "tool")
    // must be ignored without overwriting stage/detail or emitting a regressed SSE frame
    clock += 1_000;
    const staleRes = reportTaskStageMemory(
      {
        tokenId: "tok_mem_x",
        networkId: "net_mem",
        nodeToken: true,
        taskId: "t_mem_1",
        stage: "starting",
        detail: "正在启动运行时…",
        stepCount: 1,
      },
      { now: () => clock, lookupTask, resolveCaller: resolveCaller as any, pushDeps },
    );
    expect(staleRes.ok).toBe(true);
    if (staleRes.ok) {
      expect(staleRes.ignored).toBe(true);
      expect(staleRes.stage).toBe("tool");
      expect(staleRes.detail).toBe("调用工具: step_10");
      expect(staleRes.step_count).toBe(10);
    }
    expect(pushed).toHaveLength(10);

    // Rate-limit guard: burst flood beyond token bucket returns 429 without broadcasting
    clearTaskStageMemoryForTest();
    let floodClock = 1_700_000_500_000;
    const floodPushed: Record<string, unknown>[] = [];
    const floodPushDeps = {
      pushToSession: (_s: string, ev: Record<string, unknown>) => { floodPushed.push(ev); },
      pushToObserver: () => {},
    };
    const outcomes = [];
    for (let i = 1; i <= 5; i++) {
      outcomes.push(reportTaskStageMemory(
        {
          tokenId: "tok_mem_x",
          networkId: "net_mem",
          nodeToken: true,
          taskId: "t_mem_1",
          stage: "tool",
          detail: `step_${i}`,
          stepCount: i,
        },
        { now: () => floodClock, rateBurst: 3, rateRefillMs: 500, lookupTask, resolveCaller: resolveCaller as any, pushDeps: floodPushDeps },
      ));
    }
    expect(outcomes.slice(0, 3).every((r) => r.ok)).toBe(true);
    expect(outcomes[3]).toMatchObject({ ok: false, httpStatus: 429, error: "rate_limited" });
    expect(outcomes[4]).toMatchObject({ ok: false, httpStatus: 429, error: "rate_limited" });
    expect(floodPushed).toHaveLength(3);

    // Refill after 500ms allows the next step through
    floodClock += 500;
    const recovered = reportTaskStageMemory(
      {
        tokenId: "tok_mem_x",
        networkId: "net_mem",
        nodeToken: true,
        taskId: "t_mem_1",
        stage: "responding",
        detail: "正在生成回复…",
        stepCount: 4,
      },
      { now: () => floodClock, rateBurst: 3, rateRefillMs: 500, lookupTask, resolveCaller: resolveCaller as any, pushDeps: floodPushDeps },
    );
    expect(recovered.ok).toBe(true);
    expect(floodPushed).toHaveLength(4);
  });

  test("7. #6007 POST /api/tasks/:id/stage broadcasts SSE with zero DB writes, strict auth/ACL & terminal rejection", async () => {
    const { db } = await import("./db.js");
    const senderSub = await openSse(`/events/${encodeURIComponent(ownerAUsername)}?network_id=${netA}`, ownerAToken);
    const adminObs = await openSse(`/events/network/${netA}`, adminAToken);
    const grantedObs = await openSse(`/events/network/${netA}`, restrictedGrantedToken);
    const noneObs = await openSse(`/events/network/${netA}`, restrictedNoneToken);
    const foreignObs = await openSse(`/events/network/${netB}`, ownerBToken);

    try {
      const dispatch = await api(ownerAToken, "POST", "/api/task", {
        alias: nodeXAlias,
        task: `REMOTE-STAGE-PROMPT-${Date.now()}`,
        network_id: netA,
      });
      expect([200, 202]).toContain(dispatch.status);
      const taskId = dispatch.body.task_id as string;

      expect((await mcpTool(nodeXToken, "ack_inbox", { alias: nodeXAlias, message_id: taskId })).ok).toBe(true);
      expect((await mcpTool(nodeXToken, "report_status", {
        resume_id: `r_${nodeXId}`, alias: nodeXAlias, node_id: nodeXId, status: "working", task: "working",
      })).ok).toBe(true);
      expect((await mcpTool(nodeXToken, "mark_tasks_consumed", { task_ids: [taskId] })).ok).toBe(true);
      await senderSub.waitFor((e) => e.type === "task_stage" && e.task_id === taskId && typeof e.consumed_at === "string");

      // Auth / validation negative controls
      expect((await api(ownerAToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, { stage: "thinking" })).status).toBe(403);
      expect((await api(nodeZToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, { stage: "thinking" })).status).toBe(403);
      expect((await api(nodeXToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, { stage: "not_a_stage" })).status).toBe(400);
      expect((await api(nodeXToken, "POST", `/api/tasks/%ZZ/stage`, { stage: "thinking" })).status).toBe(400);
      // Oversized payload (> 4096 bytes) rejected with 413
      const oversized = await api(nodeXToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, {
        stage: "thinking",
        detail: "x".repeat(5_000),
      });
      expect(oversized.status).toBe(413);
      expect(oversized.body.error).toBe("payload_too_large");

      // Spy on db.run to PROVE zero SQLite/PG writes during 5 stage updates
      const origRun = db.run.bind(db) as (...args: any[]) => any;
      let dbWriteCalls = 0;
      (db as any).run = (...args: any[]) => {
        dbWriteCalls += 1;
        return origRun(...args);
      };
      try {
        const steps: Array<{ stage: string; detail: string }> = [
          { stage: "thinking", detail: "正在思考…" },
          { stage: "tool", detail: "调用工具: run_command Bearer secretABC123 /home/ubuntu/x.txt" },
          { stage: "tool", detail: "工具完成: run_command" },
          { stage: "responding", detail: "正在生成回复…" },
        ];
        for (let i = 0; i < steps.length; i++) {
          const r = await api(nodeXToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, {
            stage: steps[i]!.stage,
            detail: steps[i]!.detail,
            step_count: i + 1,
          });
          expect(r.status).toBe(200);
          expect(r.body.ok).toBe(true);
          expect(r.body.step_count).toBe(i + 1);
        }
        // Out-of-order delayed step_count=1 arriving after step_count=4 must be ignored with 0 DB writes
        const delayed = await api(nodeXToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, {
          stage: "starting",
          detail: "正在启动运行时…",
          step_count: 1,
        });
        expect(delayed.status).toBe(200);
        expect(delayed.body.ok).toBe(true);
        expect(delayed.body.ignored).toBe(true);
        expect(delayed.body.stage).toBe("responding");
        expect(delayed.body.step_count).toBe(4);
        expect(dbWriteCalls).toBe(0);
      } finally {
        (db as any).run = origRun;
      }

      // Sender, admin observer, and granted restricted member all receive extended SSE frames
      const toolEv = await senderSub.waitFor(
        (e) => e.type === "task_stage" && e.task_id === taskId && e.stage === "tool" && e.step_count === 2,
      );
      expect(toolEv.detail).toContain("调用工具: run_command");
      expect(toolEv.detail).not.toContain("secretABC123");
      expect(toolEv.detail).not.toContain("/home/ubuntu/x.txt");
      expect(typeof toolEv.stage_updated_at).toBe("string");
      expect(typeof toolEv.consumed_at).toBe("string");

      const respEv = await adminObs.waitFor(
        (e) => e.type === "task_stage" && e.task_id === taskId && e.stage === "responding" && e.step_count === 4,
      );
      expect(respEv.detail).toBe("正在生成回复…");
      await grantedObs.waitFor(
        (e) => e.type === "task_stage" && e.task_id === taskId && e.stage === "responding" && e.step_count === 4,
      );

      await new Promise((r) => setTimeout(r, 80));
      // Delayed step_count=1 ("starting") must NEVER have been broadcast over SSE
      expect(senderSub.events.some((e) => e.type === "task_stage" && e.task_id === taskId && e.stage === "starting")).toBe(false);
      // Unauthorised and cross-network streams never receive stage events
      expect(noneObs.events.some((e) => e.task_id === taskId)).toBe(false);
      expect(foreignObs.events.some((e) => e.task_id === taskId)).toBe(false);

      // After send_reply completes the task, cache is evicted and further stage updates return 409
      const replyRes = await mcpTool(nodeXToken, "send_reply", {
        in_reply_to: taskId,
        text: "all done",
      });
      expect(replyRes.ok).toBe(true);
      const afterDone = await api(nodeXToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, {
        stage: "responding",
        detail: "late",
      });
      expect(afterDone.status).toBe(409);
      expect(afterDone.body.error).toBe("task_stage_terminal");
    } finally {
      senderSub.close();
      adminObs.close();
      grantedObs.close();
      noneObs.close();
      foreignObs.close();
    }
  });

  test("8. #6059 pure-memory stageSteps ring buffer: dedup, duration_ms, 24-step cap, TTL & terminal eviction", async () => {
    const {
      MAX_STAGE_STEPS_PER_TASK,
      clearTaskStageMemoryForTest,
      evictTaskStageMemory,
      getTaskStageMemoryEntry,
      overlayTaskStageFromMemory,
      reportTaskStageMemory,
    } = await import("./task-stage-memory.js");
    clearTaskStageMemoryForTest();

    const makeLookup = (taskId: string, status = "running") => () => ({
      task_id: taskId,
      network_id: "net_6059",
      from_name: "alice",
      to_name: "agent-x",
      to_node_id: "node_x",
      status,
      runtime_submitted_at: "2026-12-09 12:00:00",
      consumed_at: "2026-12-09 12:00:01",
    });
    const resolveOwner = () => ({ ok: true as const, kind: "node" as const, nodeId: "node_x", alias: "agent-x", networkId: "net_6059" });
    const resolveOther = () => ({ ok: true as const, kind: "node" as const, nodeId: "node_other", alias: "agent-other", networkId: "net_6059" });
    const silentPushDeps = { pushToSession: () => {}, pushToObserver: () => {} };

    // A rejected 403 probe on cache miss must NOT cause overlayTaskStageFromMemory to attach empty fields
    let clock = 1_765_280_000_000;
    const denied = reportTaskStageMemory(
      { tokenId: "tok_other", networkId: "net_6059", nodeToken: true, taskId: "t_probe", stage: "thinking", detail: "nope" },
      { now: () => clock, lookupTask: makeLookup("t_probe"), resolveCaller: resolveOther as any, pushDeps: silentPushDeps },
    );
    expect(denied).toMatchObject({ ok: false, httpStatus: 403, error: "task_not_owned" });
    const untouchedAfterProbe = overlayTaskStageFromMemory(
      "net_6059",
      { task_id: "t_probe", network_id: "net_6059", status: "running" },
      { now: () => clock },
    );
    expect(Object.keys(untouchedAfterProbe).sort()).toEqual(["network_id", "status", "task_id"]);

    // Step accumulation, consecutive (stage, detail) dedup, non-consecutive repeat & duration_ms backfill
    const t0 = 1_765_280_100_000;
    const r1 = reportTaskStageMemory(
      { tokenId: "tok_x", networkId: "net_6059", nodeToken: true, taskId: "t_steps", stage: "thinking", detail: "阅读需求文档" },
      { now: () => t0, rateBurst: 64, lookupTask: makeLookup("t_steps"), resolveCaller: resolveOwner as any, pushDeps: silentPushDeps },
    );
    // Consecutive duplicate (stage, detail) without stepCount must NOT append duplicate step or inflate step_count
    const r1Dup = reportTaskStageMemory(
      { tokenId: "tok_x", networkId: "net_6059", nodeToken: true, taskId: "t_steps", stage: "thinking", detail: "阅读需求文档" },
      { now: () => t0 + 1_200, rateBurst: 64, lookupTask: makeLookup("t_steps"), resolveCaller: resolveOwner as any, pushDeps: silentPushDeps },
    );
    // Distinct step backfills duration_ms on previous step from its original started_at (t0 -> t0 + 3000)
    const r2 = reportTaskStageMemory(
      { tokenId: "tok_x", networkId: "net_6059", nodeToken: true, taskId: "t_steps", stage: "tool", detail: "调用工具: read_file" },
      { now: () => t0 + 3_000, rateBurst: 64, lookupTask: makeLookup("t_steps"), resolveCaller: resolveOwner as any, pushDeps: silentPushDeps },
    );
    // Consecutive duplicate with explicit monotonic stepCount keeps stepCount aligned without duplicating stage_steps
    const r2Dup = reportTaskStageMemory(
      { tokenId: "tok_x", networkId: "net_6059", nodeToken: true, taskId: "t_steps", stage: "tool", detail: "调用工具: read_file", stepCount: 5 },
      { now: () => t0 + 4_500, rateBurst: 64, lookupTask: makeLookup("t_steps"), resolveCaller: resolveOwner as any, pushDeps: silentPushDeps },
    );
    // Non-consecutive repeat of ("thinking", "阅读需求文档") IS recorded as a new step
    const r3 = reportTaskStageMemory(
      { tokenId: "tok_x", networkId: "net_6059", nodeToken: true, taskId: "t_steps", stage: "thinking", detail: "阅读需求文档", stepCount: 6 },
      { now: () => t0 + 8_000, rateBurst: 64, lookupTask: makeLookup("t_steps"), resolveCaller: resolveOwner as any, pushDeps: silentPushDeps },
    );
    expect([r1.ok, r1Dup.ok, r2.ok, r2Dup.ok, r3.ok]).toEqual([true, true, true, true, true]);
    expect(r1Dup.ok ? r1Dup.step_count : -1).toBe(1);

    const overlaid = overlayTaskStageFromMemory(
      "net_6059",
      { task_id: "t_steps", network_id: "net_6059", status: "running" },
      { now: () => t0 + 8_500 },
    );
    expect(overlaid.stage).toBe("thinking");
    expect(overlaid.detail).toBe("阅读需求文档");
    expect(overlaid.step_count).toBe(6);
    expect(overlaid.stage_updated_at).toBe(new Date(t0 + 8_000).toISOString());
    expect(overlaid.stage_steps).toEqual([
      { stage: "thinking", detail: "阅读需求文档", started_at: new Date(t0).toISOString(), duration_ms: 3_000 },
      { stage: "tool", detail: "调用工具: read_file", started_at: new Date(t0 + 3_000).toISOString(), duration_ms: 5_000 },
      { stage: "thinking", detail: "阅读需求文档", started_at: new Date(t0 + 8_000).toISOString() },
    ]);

    // Defensive clone: mutating overlaid stage_steps must not corrupt internal cache
    overlaid.stage_steps![0]!.detail = "MUTATED";
    overlaid.stage_steps!.push({ stage: "responding", started_at: new Date(t0 + 9_000).toISOString() });
    const entryAfterMutate = getTaskStageMemoryEntry("net_6059", "t_steps", t0 + 8_500);
    expect(entryAfterMutate?.stageSteps.length).toBe(3);
    expect(entryAfterMutate?.stageSteps[0]?.detail).toBe("阅读需求文档");

    // 30-minute TTL expiry returns row untouched with ZERO extra keys
    const expiredOverlay = overlayTaskStageFromMemory(
      "net_6059",
      { task_id: "t_steps", network_id: "net_6059", status: "running" },
      { now: () => t0 + 31 * 60_000 },
    );
    expect(Object.keys(expiredOverlay).sort()).toEqual(["network_id", "status", "task_id"]);
    expect(getTaskStageMemoryEntry("net_6059", "t_steps", t0 + 31 * 60_000)).toBeNull();

    // Bounded ring buffer: 30 distinct steps are trimmed to latest MAX_STAGE_STEPS_PER_TASK (24)
    expect(MAX_STAGE_STEPS_PER_TASK).toBe(24);
    const tCap = 1_765_281_000_000;
    const capStatuses: boolean[] = [];
    for (let i = 1; i <= 30; i++) {
      const r = reportTaskStageMemory(
        {
          tokenId: "tok_x",
          networkId: "net_6059",
          nodeToken: true,
          taskId: "t_cap",
          stage: i % 2 === 0 ? "tool" : "thinking",
          detail: `step_${i}`,
          stepCount: i,
        },
        { now: () => tCap + i * 1_000, rateBurst: 64, lookupTask: makeLookup("t_cap"), resolveCaller: resolveOwner as any, pushDeps: silentPushDeps },
      );
      capStatuses.push(r.ok);
    }
    expect(capStatuses.every(Boolean)).toBe(true);
    const capOverlay = overlayTaskStageFromMemory(
      "net_6059",
      { task_id: "t_cap", network_id: "net_6059", status: "running" },
      { now: () => tCap + 31_000 },
    );
    expect(capOverlay.stage_steps?.length).toBe(24);
    expect(capOverlay.stage_steps?.[0]).toEqual({
      stage: "thinking",
      detail: "step_7",
      started_at: new Date(tCap + 7_000).toISOString(),
      duration_ms: 1_000,
    });
    expect(capOverlay.stage_steps?.[23]).toEqual({
      stage: "tool",
      detail: "step_30",
      started_at: new Date(tCap + 30_000).toISOString(),
    });

    // Terminal statuses (replied/failed/cancelled/expired) never overlay AND evict the entry
    const terminalStatuses = ["replied", "failed", "cancelled", "expired"] as const;
    const terminalKeySets: string[][] = [];
    const terminalEvicted: boolean[] = [];
    for (const termStatus of terminalStatuses) {
      const tid = `t_term_${termStatus}`;
      reportTaskStageMemory(
        { tokenId: "tok_x", networkId: "net_6059", nodeToken: true, taskId: tid, stage: "tool", detail: "working" },
        { now: () => tCap, rateBurst: 64, lookupTask: makeLookup(tid), resolveCaller: resolveOwner as any, pushDeps: silentPushDeps },
      );
      const out = overlayTaskStageFromMemory(
        "net_6059",
        { task_id: tid, network_id: "net_6059", status: termStatus },
        { now: () => tCap + 100 },
      );
      terminalKeySets.push(Object.keys(out).sort());
      terminalEvicted.push(getTaskStageMemoryEntry("net_6059", tid, tCap + 100) === null);
    }
    expect(terminalKeySets).toEqual([
      ["network_id", "status", "task_id"],
      ["network_id", "status", "task_id"],
      ["network_id", "status", "task_id"],
      ["network_id", "status", "task_id"],
    ]);
    expect(terminalEvicted).toEqual([true, true, true, true]);

    // Explicit evictTaskStageMemory releases steps immediately
    evictTaskStageMemory("net_6059", "t_cap");
    expect(getTaskStageMemoryEntry("net_6059", "t_cap", tCap + 31_000)).toBeNull();
    const afterEvict = overlayTaskStageFromMemory(
      "net_6059",
      { task_id: "t_cap", network_id: "net_6059", status: "running" },
      { now: () => tCap + 31_000 },
    );
    expect(Object.keys(afterEvict).sort()).toEqual(["network_id", "status", "task_id"]);
  });

  test("9. #6059 GET /api/tasks & GET /api/tasks/:id overlay in-flight stage_steps with zero extra keys when absent or terminal", async () => {
    const { db } = await import("./db.js");
    const { getTaskStageMemoryEntry } = await import("./task-stage-memory.js");
    const OVERLAY_KEYS = ["stage", "detail", "step_count", "stage_updated_at", "stage_steps"];

    // Dispatch two active tasks: taskWithSteps receives stage reports; taskWithoutSteps stays plain
    const d1 = await api(ownerAToken, "POST", "/api/task", {
      alias: nodeXAlias,
      task: `REPLAY-STEPS-PROMPT-${Date.now()}`,
      network_id: netA,
    });
    expect([200, 202]).toContain(d1.status);
    const taskId = d1.body.task_id as string;

    const d2 = await api(ownerAToken, "POST", "/api/task", {
      alias: nodeZAlias,
      task: `PLAIN-NO-STAGE-PROMPT-${Date.now()}`,
      network_id: netA,
    });
    expect([200, 202]).toContain(d2.status);
    const plainTaskId = d2.body.task_id as string;

    expect((await mcpTool(nodeXToken, "ack_inbox", { alias: nodeXAlias, message_id: taskId })).ok).toBe(true);
    expect((await mcpTool(nodeXToken, "report_status", {
      resume_id: `r_${nodeXId}`, alias: nodeXAlias, node_id: nodeXId, status: "working", task: "working",
    })).ok).toBe(true);

    // Before any /stage report: BOTH GET /api/tasks and GET /api/tasks/:id must have ZERO overlay keys
    const listBefore = await api(ownerAToken, "GET", `/api/tasks?task_id=${encodeURIComponent(taskId)}&skip_stats=1`);
    const detailBefore = await api(ownerAToken, "GET", `/api/tasks/${encodeURIComponent(taskId)}`);
    expect(listBefore.status).toBe(200);
    expect(detailBefore.status).toBe(200);
    expect(OVERLAY_KEYS.filter((k) => k in listBefore.body.tasks[0])).toEqual([]);
    expect(OVERLAY_KEYS.filter((k) => k in detailBefore.body.task)).toEqual([]);

    // Record stages (including a consecutive duplicate & sensitive token/path to verify sanitization) with ZERO DB writes
    const origRun = db.run.bind(db) as (...args: any[]) => any;
    let dbWriteCalls = 0;
    (db as any).run = (...args: any[]) => {
      dbWriteCalls += 1;
      return origRun(...args);
    };
    try {
      const s1 = await api(nodeXToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, {
        stage: "thinking",
        detail: "分析改动范围",
        step_count: 1,
      });
      const s1Dup = await api(nodeXToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, {
        stage: "thinking",
        detail: "分析改动范围",
        step_count: 2,
      });
      await new Promise((r) => setTimeout(r, 20));
      const s2 = await api(nodeXToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, {
        stage: "tool",
        detail: "调用工具: run_command Bearer secretXYZ999 /home/ubuntu/private.key",
        step_count: 3,
      });
      expect([s1.status, s1Dup.status, s2.status]).toEqual([200, 200, 200]);
      expect(dbWriteCalls).toBe(0);
    } finally {
      (db as any).run = origRun;
    }

    // Fetch GET /api/tasks with raw fetch to also verify ETag invalidates when stage advances
    const rawList1 = await fetch(`${base}/api/tasks?task_id=${encodeURIComponent(taskId)}&skip_stats=1`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    expect(rawList1.status).toBe(200);
    const listRes1Etag = rawList1.headers.get("etag") ?? "";
    const listWithSteps = await rawList1.json();

    const detailWithSteps = await api(ownerAToken, "GET", `/api/tasks/${encodeURIComponent(taskId)}`);
    expect(detailWithSteps.status).toBe(200);

    // Advance one more step and check ETag does NOT falsely 304
    await new Promise((r) => setTimeout(r, 15));
    const s3 = await api(nodeXToken, "POST", `/api/tasks/${encodeURIComponent(taskId)}/stage`, {
      stage: "responding",
      detail: "正在整理回复",
      step_count: 4,
    });
    expect(s3.status).toBe(200);
    const rawList2 = await fetch(`${base}/api/tasks?task_id=${encodeURIComponent(taskId)}&skip_stats=1`, {
      headers: { Authorization: `Bearer ${ownerAToken}`, "If-None-Match": listRes1Etag },
    });
    const listRes2Status = rawList2.status;

    expect(listRes1Etag.length).toBeGreaterThan(0);
    expect(listRes2Status).toBe(200);

    // Verify overlaid fields on GET /api/tasks and GET /api/tasks/:id match exactly
    const listedTask = listWithSteps.tasks[0];
    const detailedTask = detailWithSteps.body.task;
    expect(listedTask.stage).toBe("tool");
    expect(listedTask.step_count).toBe(3);
    expect(typeof listedTask.stage_updated_at).toBe("string");
    expect(listedTask.detail).toContain("调用工具: run_command");
    expect(listedTask.detail).not.toContain("secretXYZ999");
    expect(listedTask.detail).not.toContain("/home/ubuntu/private.key");
    expect(listedTask.stage_steps).toHaveLength(2);
    expect(listedTask.stage_steps[0]).toMatchObject({ stage: "thinking", detail: "分析改动范围" });
    expect(typeof listedTask.stage_steps[0].started_at).toBe("string");
    expect(typeof listedTask.stage_steps[0].duration_ms).toBe("number");
    expect(listedTask.stage_steps[0].duration_ms).toBeGreaterThanOrEqual(0);
    expect(listedTask.stage_steps[1].stage).toBe("tool");
    expect(listedTask.stage_steps[1].detail).not.toContain("secretXYZ999");
    expect("duration_ms" in listedTask.stage_steps[1]).toBe(false);

    expect(detailedTask.stage).toBe("tool");
    expect(detailedTask.step_count).toBe(3);
    expect(detailedTask.stage_updated_at).toBe(listedTask.stage_updated_at);
    expect(detailedTask.stage_steps).toEqual(listedTask.stage_steps);

    // Broad list GET /api/tasks overlays the in-flight task with steps while leaving unrelated plain task key-clean
    const broadList = await api(ownerAToken, "GET", `/api/tasks?limit=20&skip_stats=1`);
    expect(broadList.status).toBe(200);
    const broadWithSteps = broadList.body.tasks.find((t: any) => t.task_id === taskId);
    const broadPlain = broadList.body.tasks.find((t: any) => t.task_id === plainTaskId);
    expect(broadWithSteps.stage).toBe("responding");
    expect(broadWithSteps.step_count).toBe(4);
    expect(broadWithSteps.stage_steps).toHaveLength(3);
    expect(OVERLAY_KEYS.filter((k) => k in broadPlain)).toEqual([]);

    // Terminal transition (send_reply -> replied) evicts cache and removes ALL overlay keys from both endpoints
    const replyRes = await mcpTool(nodeXToken, "send_reply", { in_reply_to: taskId, text: "done #6059" });
    expect(replyRes.ok).toBe(true);
    expect(getTaskStageMemoryEntry(netA, taskId)).toBeNull();

    const listAfterReply = await api(ownerAToken, "GET", `/api/tasks?task_id=${encodeURIComponent(taskId)}&skip_stats=1`);
    const detailAfterReply = await api(ownerAToken, "GET", `/api/tasks/${encodeURIComponent(taskId)}`);
    expect(listAfterReply.status).toBe(200);
    expect(detailAfterReply.status).toBe(200);
    expect(listAfterReply.body.tasks[0].status).toBe("replied");
    expect(detailAfterReply.body.task.status).toBe("replied");
    expect(OVERLAY_KEYS.filter((k) => k in listAfterReply.body.tasks[0])).toEqual([]);
    expect(OVERLAY_KEYS.filter((k) => k in detailAfterReply.body.task)).toEqual([]);
  });

  test("queue receipts are scoped, monotone, private and never manufacture execution evidence", async () => {
    const sender = await openSse("/events/" + encodeURIComponent(ownerAUsername) + "?network_id=" + netA, ownerAToken);
    const other = await openSse("/events/network/" + netA, restrictedNoneToken);
    try {
      const { db } = await import("./db.js");
      const id = (await api(ownerAToken, "POST", "/api/task", {
        alias: nodeXAlias, task: "queue-only synthetic question", network_id: netA,
      })).body.task_id;
      const path = "/api/tasks/" + encodeURIComponent(id);
      const report = { version: 1, inbox_id: id, ticket: crypto.randomUUID(), phase: "waiting", elapsed_ms: 0, budget_ms: 1800000, waiting_ahead: 0 };
      const post = (body: object, token = nodeXToken) => api(token, "POST", path + "/queue", body);
      const before = db.get("SELECT * FROM tasks WHERE task_id = ?1", id);
      expect((await post(report, nodeZToken)).status).toBe(403);
      expect((await post(report, ownerAToken)).status).toBe(403);
      expect((await post({ ...report, inbox_id: "wrong" })).status).toBe(409);
      expect((await post({ ...report, task: "not metadata" })).status).toBe(400);
      expect((await post({ ...report, elapsed_ms: -1 })).status).toBe(400);
      expect((await post({ ...report, phase: "attention" })).status).toBe(400);
      expect((await post({ ...report, ticket: "a".repeat(4096) })).status).toBe(413);
      expect((await post(report)).body).toEqual({ ok: true, changed: true });
      expect((await post(report)).body.changed).toBe(false);
      expect((await post({ ...report, ticket: crypto.randomUUID() })).status).toBe(409);
      const initial = await sender.waitFor(e => e.task_id === id && e.queue?.phase === "waiting");
      expect(initial.type).toBe("task_stage");
      expect(initial.queue.waiting_ahead).toBe(0);
      expect(Date.parse(initial.queue.next_update_at) - Date.parse(initial.queue.queued_at)).toBe(180000);
      expect(JSON.stringify(initial)).not.toContain(report.ticket);
      expect(JSON.stringify(initial)).not.toContain("synthetic question");
      expect((await post({ ...report, phase: "attention", elapsed_ms: 600000 })).body.changed).toBe(true);
      expect((await post({ ...report, phase: "delayed", elapsed_ms: 180000 })).body.changed).toBe(false);
      expect(db.get("SELECT * FROM tasks WHERE task_id = ?1", id)).toEqual(before);
      expect(db.get<any>("SELECT acked FROM inbox WHERE id = ?1", id).acked).toBe(0);
      const task = (await api(ownerAToken, "GET", path)).body.task;
      expect(task.queue.phase).toBe("attention");
      expect(task.queue.queued_at).toBe(initial.queue.queued_at);
      expect(task.runtime_submitted_at).toBeNull();
      expect(task.consumed_at).toBeNull();
      expect((await api(ownerAToken, "GET", "/api/tasks?task_id=" + id)).body.tasks[0].queue).toEqual(task.queue);
      expect((await mcpTool(nodeXToken, "get_task", { task_id: id })).task.queue).toEqual(task.queue);
      const tasks = (await mcpTool(nodeXToken, "list_tasks", { limit: 20 })).tasks;
      expect(tasks.find((t: any) => t.task_id === id).queue).toEqual(task.queue);
      expect(JSON.stringify(task)).not.toContain(report.ticket);
      expect(other.events.filter(e => e.task_id === id && e.queue)).toHaveLength(0);
      expect((await mcpTool(nodeXToken, "mark_tasks_runtime_submitted", { task_ids: [id] })).ok).toBe(true);
      expect((await post(report)).status).toBe(409);
      expect((await api(ownerAToken, "GET", path)).body.task.queue).toBeUndefined();
    } finally { sender.close(); other.close(); }
  });

  test("a verified queue exit may annotate a racing timeout but cannot follow the task into its next delivery", async () => {
    const { db } = await import("./db.js");
    const id = (await api(ownerAToken, "POST", "/api/task", {
      alias: nodeXAlias, task: "synthetic queue exit", network_id: netA,
    })).body.task_id;
    const route = "/api/tasks/" + id;
    const removed = { version: 1, ticket: crypto.randomUUID(), inbox_id: id, phase: "not_started", elapsed_ms: 1800000, budget_ms: 1800000 };
    const post = () => api(nodeXToken, "POST", route + "/queue", removed);
    const state = () => api(ownerAToken, "GET", route).then(r => r.body.task);
    db.run("UPDATE tasks SET status='failed', result='other failure' WHERE task_id=?1", [id]);
    expect((await post()).status).toBe(409);
    db.run("UPDATE tasks SET result=?2 WHERE task_id=?1", [id, "codex-app-server 错误: 任务 " + id + " 在队列中等待 30 分钟仍未开始"]);
    expect((await state()).queue).toBeUndefined();
    expect((await post()).body.changed).toBe(true);
    expect((await state()).queue.phase).toBe("not_started");
    expect((await state()).status).toBe("failed");
    expect((await mcpTool(ownerAToken, "retry_task", { task_id: id, network_id: netA })).ok).toBe(true);
    expect((await post()).status).toBe(409);
    const afterRetryQueue = (await state()).queue;
    expect(afterRetryQueue?.phase).toBeUndefined();
    expect(afterRetryQueue).toEqual({ bumpable: true, position: "queued" });
    const current = db.get<any>("SELECT inbox_id FROM task_queue_receipts WHERE task_id=?1", id);
    const next = { version: 1, ticket: crypto.randomUUID(), inbox_id: current.inbox_id, phase: "waiting",
      elapsed_ms: 0, budget_ms: 1800000, waiting_ahead: 1 };
    expect((await api(nodeXToken, "POST", route + "/queue", next)).body.changed).toBe(true);
    expect((await state()).queue.waiting_ahead).toBe(1);
    expect((await api(ownerAToken, "POST", route + "/recall", {})).body.ok).toBe(true);
    expect((await api(nodeXToken, "POST", route + "/queue", next)).status).toBe(409);
    expect((await state()).queue).toBeUndefined();
  });

  async function guardedAttempt(label: string, sender = ownerAToken) {
    const id = (await api(sender, "POST", "/api/task", {
      alias: nodeXAlias, task: "synthetic claim " + label, network_id: netA, meta: { source: "dashboard-chat" },
    })).body.task_id;
    const path = "/api/tasks/" + id;
    const claimBody = { inbox_id: id, ticket: crypto.randomUUID() };
    const report = { ...claimBody, version: 1, guarded: true, phase: "waiting", elapsed_ms: 0, budget_ms: 1800000, waiting_ahead: 0 };
    const send = (body: unknown) => api(nodeXToken, "POST", path + "/queue", body);
    expect((await send(report)).body.changed).toBe(true);
    const read = () => api(ownerAToken, "GET", path).then(r => r.body.task);
    const receipt_id = (await read()).queue.receipt_id;
    expect(receipt_id).toBeString();
    expect(receipt_id).not.toBe(claimBody.ticket);
    const claim = (token = nodeXToken, body = claimBody) => api(token, "POST", path + "/queue/claim", body);
    const cancel = (token = ownerAToken, revision = receipt_id) => api(token, "POST", path + "/queue/cancel", { receipt_id: revision });
    return { id, path, report, claimBody, receipt_id, send, read, claim, cancel };
  }

  test("cancel wins only before a guarded start, including after reconnect", async () => {
    const { db } = await import("./db.js");
    const a = await guardedAttempt("cancel first");
    expect((await a.cancel(ownerAToken, "stale")).status).toBe(409);
    expect((await a.cancel(nodeZToken)).status).not.toBe(200);
    expect((await a.cancel(nodeXToken)).status).not.toBe(200);
    expect((await a.send({ ...a.report, phase: "delayed", elapsed_ms: 180000 })).body.changed).toBe(true);
    expect((await a.read()).queue.receipt_id).toBe(a.receipt_id);
    expect((await a.cancel()).body.recalled).toBe(true);
    expect((await a.claim()).body.error).toBe("delivery_closed");
    expect((await a.claim()).body.error).toBe("delivery_closed");
    expect((await a.read()).status).toBe("cancelled");
    expect((await a.read()).queue).toBeUndefined();
    expect(db.get<any>("SELECT acked FROM inbox WHERE id=?1", a.id).acked).toBe(1);
  });

  test("a winning start is repeatable by the same ticket but never fabricates model evidence", async () => {
    const a = await guardedAttempt("grant first");
    expect((await a.claim(nodeZToken)).status).toBe(403);
    expect((await a.claim(ownerAToken)).status).toBe(403);
    expect((await a.claim(nodeXToken, { ...a.claimBody, ticket: a.receipt_id })).status).toBe(409);
    expect((await a.claim(nodeXToken, { ...a.claimBody, inbox_id: "stale" })).status).toBe(409);
    expect((await a.claim()).body.start).toBe(true);
    expect((await a.cancel()).status).toBe(409);
    expect((await a.claim()).body.start).toBe(true);
    expect((await a.send(a.report)).status).toBe(409);
    const current = await a.read();
    expect(current.queue).toBeUndefined();
    expect(current.runtime_submitted_at).toBeFalsy();
    expect(current.consumed_at).toBeFalsy();
    expect((await mcpTool(nodeXToken, "mark_tasks_runtime_submitted", { task_ids: [a.id] })).ok).toBe(true);
    expect((await a.claim()).status).toBe(409);
  });

  test("a concurrent cancel and claim have exactly one winner, terminal and expired receipts have none", async () => {
    const { db } = await import("./db.js");
    const a = await guardedAttempt("race");
    const [grant, cancel] = await Promise.all([a.claim(), a.cancel()]);
    expect([grant.status, cancel.status].sort()).toEqual([200, 409]);
    const expired = await guardedAttempt("deadline");
    db.run("UPDATE tasks SET expires_at=datetime('now', '-1 minute') WHERE task_id=?1", [expired.id]);
    expect((await expired.claim()).status).toBe(409);
    expect((await expired.cancel()).status).toBe(409);
    const failed = await guardedAttempt("finished");
    db.run("UPDATE tasks SET status='failed' WHERE task_id=?1", [failed.id]);
    expect((await failed.cancel()).status).toBe(409);
    expect((await failed.claim()).status).toBe(409);
  });

  test("protected inbox replays expose only a stop marker and legacy operations cannot reuse an attempt", async () => {
    const a = await guardedAttempt("protected replay");
    for (const opts of [{}, { message_id: a.id }, { human_first: true }]) {
      const inbox = await mcpTool(nodeXToken, "get_inbox", { alias: nodeXAlias, limit: 100, ...opts });
      const copy = inbox.messages.find((r: any) => r.id === a.id);
      expect(copy?.queue_guarded).toBe(true);
      expect(JSON.stringify(copy)).not.toContain(a.report.ticket);
      expect(JSON.stringify(copy)).not.toContain(a.receipt_id);
    }
    const redirect = await mcpTool(ownerAToken, "reassign_task", { task_id: a.id, new_alias: nodeZAlias, network_id: netA });
    expect(redirect.ok).toBe(false);
    expect((await a.cancel()).body.recalled).toBe(true);
    expect((await mcpTool(ownerAToken, "retry_task", { task_id: a.id, network_id: netA })).error).toBe("queue_revision_required");
    expect((await a.read()).status).toBe("cancelled");
  });

  async function removedAttempt(label: string, sender = ownerAToken) {
    const { db } = await import("./db.js");
    const a = await guardedAttempt(label, sender);
    const { waiting_ahead: _, ...report } = a.report;
    expect((await a.send({ ...report, phase: "not_started", elapsed_ms: report.budget_ms })).body.changed).toBe(true);
    const post = (kind: string, fields: object = {}, token = sender) =>
      api(token, "POST", a.path + "/queue/" + kind, { receipt_id: a.receipt_id, confirm: true, ...fields });
    expect((await post("retry")).status).toBe(409);
    db.run("UPDATE tasks SET status='failed', result=?2 WHERE task_id=?1",
      [a.id, "codex-app-server 错误: 任务 " + a.id + " 在队列中等待 30 分钟仍未开始"]);
    return { ...a, post };
  }

  test("retry requires a matching unstarted proof, sender and revision and has one successor", async () => {
    const { db } = await import("./db.js");
    const a = await removedAttempt("manual retry");
    const before = await a.read();
    expect(before.queue.actions).toEqual(["retry", "transfer"]);
    expect((await a.post("retry", { confirm: false })).status).toBe(409);
    expect((await a.post("retry", { task: "injected" })).status).toBe(409);
    expect((await a.post("retry", { receipt_id: "stale" })).status).toBe(409);
    for (const other of [nodeXToken, nodeZToken, ownerBToken, adminAToken]) {
      expect((await a.post("retry", {}, other)).status).not.toBe(200);
    }
    const pair = await Promise.all([a.post("retry"), a.post("retry")]);
    expect(pair[0].status).toBe(200);
    expect(pair[1].body.task_id).toBe(pair[0].body.task_id);
    expect(pair[0].body.task_id).not.toBe(a.id);
    const after = await a.read();
    expect(after.queue.outcome).toBe("requeued");
    expect(after.queue.actions).toBeUndefined();
    const child = db.get<any>("SELECT * FROM tasks WHERE task_id=?1", pair[0].body.task_id);
    expect(child.to_node_id).toBe(nodeXId);
    expect(child.content).toBe(before.content);
    expect(child.expires_at <= before.expires_at).toBe(true);
    expect(db.get<any>("SELECT count(*) n FROM inbox WHERE content=?1 AND acked=0", child.content).n).toBe(1);
    expect((await a.claim()).status).toBe(409);
    expect((await a.post("transfer", { target_node_id: nodeZId })).status).not.toBe(200);
  });

  test("a peer can retry only its own request, never as the human owner or to a new audience", async () => {
    const peer = await removedAttempt("peer control", nodeZToken);
    expect((await peer.post("retry", {}, ownerAToken)).status).toBe(403);
    expect((await peer.post("transfer", { target_node_id: nodeZId })).status).toBe(409);
    const sent = await peer.post("retry");
    expect(sent.status).toBe(200);
    const child = (await api(ownerAToken, "GET", "/api/tasks/" + sent.body.task_id)).body.task;
    expect(child.from_node_id).toBe(nodeZId);
    expect(JSON.parse(child.meta_json).auth_origin).toBe("node");
    expect(JSON.parse(child.meta_json).source).not.toBe("dashboard-chat");
  });

  test("expired, cancelled, changed and ambiguous requests are not restorable", async () => {
    const { db } = await import("./db.js");
    for (const [field, value] of [["expires_at", "2001-01-01 00:00:00"], ["status", "cancelled"],
      ["runtime_submitted_at", "2026-01-01"], ["turn_id","turnA"], ["thread_id","threadA"], ["result","other error"],
      ["meta_json", JSON.stringify({ attachments: [{ file_id: "not-shared" }] })]]) {
      const a = await removedAttempt("deny " + field);
      db.run("UPDATE tasks SET " + field + "=?2 WHERE task_id=?1", [a.id, value]);
      expect((await a.post("retry")).status).toBe(409);
      expect((await a.post("transfer", { target_node_id: nodeZId })).status).toBe(409);
    }
  });

  test("transfer requires a different eligible idle recipient and invalidates the old delivery", async () => {
    const { db } = await import("./db.js");
    const a = await removedAttempt("transfer once");
    expect((await a.post("transfer", { target_node_id: nodeXId })).status).toBe(409);
    expect((await a.post("transfer", { target_node_id: "unknown" })).status).toBe(409);
    expect((await a.post("transfer", { target_node_id: nodeZId }, ownerBToken)).status).toBe(403);
    expect((await a.post("transfer", { target_node_id: nodeZId }, restrictedGrantedToken)).status).toBe(403);
    const target = { target_node_id: nodeZId };
    db.run("UPDATE sessions SET status='working' WHERE node_id=?1", [nodeZId]);
    expect((await a.post("transfer", target)).status).toBe(409);
    db.run("UPDATE sessions SET status='idle', last_seen_at=datetime('now') WHERE node_id=?1", [nodeZId]);
    db.run("UPDATE tasks SET status='replied' WHERE to_node_id=?1 AND status IN ('created','delivered','acked','running')", [nodeZId]);
    const verified = await removedAttempt("positive handoff");
    const sent = await verified.post("transfer", target);
    expect(sent.status).toBe(200);
    expect((await verified.read()).queue.outcome).toBe("transferred");
    expect((await verified.post("transfer", target)).body.task_id).toBe(sent.body.task_id);
    expect((await verified.post("retry")).status).toBe(409);
    expect((await a.post("transfer", target)).status).toBe(409);
    db.run("UPDATE tasks SET status='replied' WHERE task_id=?1", [sent.body.task_id]);
    const [move, retry] = await Promise.all([a.post("transfer", target), a.post("retry")]);
    expect([move.status, retry.status].sort()).toEqual([200, 409]);
    const winner = move.status === 200 ? move : retry;
    const child = db.get<any>("SELECT * FROM tasks WHERE task_id=?1", winner.body.task_id);
    expect(child.to_node_id).toBe(move.status === 200 ? nodeZId : nodeXId);
    expect((await a.read()).queue.outcome).toBe(move.status === 200 ? "transferred" : "requeued");
    expect(db.get<any>("SELECT count(*) n FROM inbox WHERE content=?1 AND acked=0", child.content).n).toBe(1);
    expect((await a.claim()).status).toBe(409);
    if (move.status === 200) expect((await a.post("transfer", target)).body.task_id).toBe(child.task_id);
  });

  test("manual retry preserves only a verified dashboard origin and cannot transfer an inline attachment", async () => {
    const { db } = await import("./db.js");
    for (const valid of [false, true]) {
      const a = await removedAttempt("dashboard " + valid);
      const meta = { auth_origin: "user", source: "dashboard-chat", client_request_id: valid ? "dreq_" + "a".repeat(32) : "invalid" };
      db.run("UPDATE tasks SET meta_json=?2 WHERE task_id=?1", [a.id, JSON.stringify(meta)]);
      const sent = await a.post("retry");
      expect(sent.status).toBe(200);
      const child = db.get<any>("SELECT meta_json FROM tasks WHERE task_id=?1", sent.body.task_id);
      expect(JSON.parse(child.meta_json).source).toBe(valid ? "dashboard-chat" : undefined);
    }
    const file = await removedAttempt("notes /api/files/abc");
    expect((await file.read()).queue.actions).toEqual(["retry"]);
    expect((await file.post("transfer", { target_node_id: nodeZId })).status).toBe(409);
  });

  test("an immediate refusal can arrive after failure, without inventing a queue position or a new wait", async () => {
    const { db } = await import("./db.js");
    const id = (await api(ownerAToken, "POST", "/api/task", {
      alias: nodeXAlias, task: "synthetic admission limit", network_id: netA,
    })).body.task_id;
    const path = "/api/tasks/" + id;
    db.run("UPDATE tasks SET status='failed', result=?2 WHERE task_id=?1",
      [id, "codex-app-server 错误: 任务 " + id + " 未进入队列（同一发送人已有两条等待请求），仍未开始"]);
    const read = () => api(ownerAToken, "GET", path).then(r => r.body.task.queue);
    expect(await read()).toBeUndefined();
    const reply = await api(nodeXToken, "POST", path + "/queue", {
      inbox_id: id, version: 1, ticket: crypto.randomUUID(), phase: "not_started", reason: "sender_limit",
      elapsed_ms: 0, budget_ms: 1800000, guarded: true,
    });
    expect(reply.body.changed).toBe(true);
    const q = await read();
    expect(q.phase).toBe("not_started");
    expect(q.reason).toBe("sender_limit");
    expect(q.waiting_ahead).toBeUndefined();
    expect(q.next_update_at).toBeUndefined();
    expect(q.actions).toContain("retry");
  });

  test("restart: the patrol retires only unclaimed protected deliveries, keeping one manual retry", async () => {
    const { db } = await import("./db.js");
    const { retireUnclaimedQueues } = await import("./task-queue-receipt.js");
    const now = Date.now();
    function setDeadline(id: string, offset: number, guarded = true) {
      const slot = db.get<any>("SELECT snapshot FROM task_queue_receipts WHERE task_id=?1", id);
      const q = { ...JSON.parse(slot.snapshot), guarded, queued_at: new Date(now-1800000).toISOString(),
        deadline_at: new Date(now + offset).toISOString() };
      db.run("UPDATE task_queue_receipts SET snapshot=?2 WHERE task_id=?1", [id, JSON.stringify(q)]);
    }
    const pending = await guardedAttempt("restart pending");
    db.run("UPDATE tasks SET started_at=datetime('now') WHERE task_id=?1", [pending.id]);
    setDeadline(pending.id, -20000);
    const granted = await guardedAttempt("restart granted");
    expect((await granted.claim()).body.start).toBe(true);
    setDeadline(granted.id, -60000);
    const legacy = await guardedAttempt("restart legacy");
    setDeadline(legacy.id, -60000, false);
    const running = await guardedAttempt("restart in progress");
    setDeadline(running.id, -60000);
    db.run("UPDATE tasks SET runtime_submitted_at=datetime('now') WHERE task_id=?1", [running.id]);
    const cancelled = await guardedAttempt("restart cancelled");
    expect((await cancelled.cancel()).body.recalled).toBe(true);
    setDeadline(cancelled.id, -60000);
    retireUnclaimedQueues(now);
    expect((await pending.read()).queue.phase).toBe("waiting");
    expect(retireUnclaimedQueues(now + 11000)).toBe(1);
    expect(retireUnclaimedQueues(now + 11001)).toBe(0);
    const removed = await pending.read();
    expect(removed.status).toBe("failed");
    expect(removed.queue.phase).toBe("not_started");
    expect(removed.queue.actions).toContain("retry");
    expect(removed.consumed_at).toBeNull();
    expect((await pending.claim()).status).toBe(409);
    expect(db.get<any>("SELECT acked FROM inbox WHERE id=?1", pending.id).acked).toBe(1);
    expect((await api(ownerAToken, "POST", pending.path + "/queue/retry",
      { receipt_id: pending.receipt_id, confirm: true })).status).toBe(200);
    for (const a of [granted, legacy, running]) {
      expect((await a.read()).status).not.toBe("failed");
      expect(db.get<any>("SELECT acked FROM inbox WHERE id=?1", a.id).acked).toBe(0);
    }
    expect((await cancelled.read()).status).toBe("cancelled");
    const expired = await guardedAttempt("restart expired");
    db.run("UPDATE tasks SET expires_at=datetime('now', '-1 second') WHERE task_id=?1", [expired.id]);
    expect(retireUnclaimedQueues(now+11002)).toBe(1);
    expect((await expired.read()).status).toBe("expired");
    expect((await api(ownerAToken, "POST", expired.path + "/queue/retry",
      { receipt_id: expired.receipt_id, confirm: true })).status).toBe(409);
  });

  async function longWait(label: string, sender = ownerAToken) {
    const a = await guardedAttempt(label, sender);
    const path = a.path + "/queue/transfer";
    const body = { receipt_id: a.receipt_id, confirm: true, target_node_id: nodeZId };
    const move = (token = sender) => api(token, "POST", path, body);
    expect((await move()).status).toBe(409);
    expect((await a.send({ ...a.report, phase: "attention", elapsed_ms: 600000 })).body.changed).toBe(true);
    return { ...a, move, body };
  }

  test("a confirmed handoff during a long wait retires the original and never exposes two starts", async () => {
    const { db } = await import("./db.js");
    const a = await longWait("attention transfer");
    const before = await a.read();
    expect(before.queue.actions).toEqual(["transfer"]);
    expect((await a.move(adminAToken)).status).toBe(403);
    expect((await api(ownerAToken, "POST", a.path + "/queue/retry",
      { receipt_id: a.receipt_id, confirm: true })).status).toBe(409);
    db.run("UPDATE sessions SET status='working' WHERE node_id=?1", [nodeZId]);
    expect((await a.move()).status).toBe(409);
    expect((await a.read()).queue.phase).toBe("attention");
    db.run("UPDATE sessions SET status='idle', last_seen_at=datetime('now') WHERE node_id=?1", [nodeZId]);
    db.run("UPDATE tasks SET status='replied' WHERE to_node_id=?1 AND status IN ('created','delivered','acked','running')", [nodeZId]);
    const { prepareReplacement, takeReplacement } = await import("./task-queue-replace.js");
    const source = db.get<any>("SELECT * FROM tasks WHERE task_id=?1", a.id);
    const plan = prepareReplacement(source, a.body, true)!;
    expect(() => db.transaction(() => {
      expect(takeReplacement(plan)).toBe(true);
      throw new Error("simulate failed successor insert");
    })).toThrow("simulate failed successor insert");
    expect((await a.read()).queue.phase).toBe("attention");
    expect(db.get<any>("SELECT acked FROM inbox WHERE id=?1", a.id).acked).toBe(0);

    const sent = await a.move();
    expect(sent.status).toBe(200);
    expect((await a.move()).body.task_id).toBe(sent.body.task_id);
    const original = await a.read();
    expect(original.queue.phase).toBe("not_started");
    expect(original.queue.outcome).toBe("transferred");
    const { waiting_ahead: _, ...report } = a.report;
    expect((await a.send({ ...report, phase: "not_started", elapsed_ms: 1800000 })).status).toBe(409);
    await mcpTool(nodeXToken, "send_reply", {
      in_reply_to: a.id, status: "failed", text: "codex-app-server 错误: 任务 " + a.id + " 在队列中等待 30 分钟仍未开始",
    });
    expect((await a.read()).result).toBe(original.result);
    expect((await a.read()).queue.outcome).toBe("transferred");
    expect(original.queue.actions).toBeUndefined();
    expect(original.consumed_at).toBeNull();
    expect((await a.claim()).status).toBe(409);
    expect((await a.cancel()).status).toBe(409);
    expect(db.get<any>("SELECT count(*) n FROM inbox WHERE content=?1 AND acked=0", before.content).n).toBe(1);
    const child = db.get<any>("SELECT * FROM tasks WHERE task_id=?1", sent.body.task_id);
    expect(child.to_node_id).toBe(nodeZId);
    expect(child.expires_at <= before.expires_at).toBe(true);
    db.run("UPDATE tasks SET status='replied' WHERE task_id=?1", [sent.body.task_id]);

    const b = await longWait("grant against change");
    const [start, move] = await Promise.all([b.claim(), b.move()]);
    expect([start.status, move.status].sort()).toEqual([200, 409]);
    if (move.status === 200) db.run("UPDATE tasks SET status='replied' WHERE task_id=?1", [move.body.task_id]);
    const c = await longWait("cancel against change");
    const [swap, cancel] = await Promise.all([c.move(), c.cancel()]);
    expect([swap.status, cancel.status].sort()).toEqual([200, 409]);
  });

  test("no waiting handoff for peers, sensitive text, elapsed deadlines, invalidated deliveries or a start grant", async () => {
    const { db } = await import("./db.js");
    const peer = await longWait("peer waiting", nodeZToken);
    expect((await peer.read()).queue.actions).toBeUndefined();
    expect((await peer.move()).status).toBe(409);
    const secret = await longWait("token: example");
    expect((await secret.read()).queue.actions).toBeUndefined();
    expect((await secret.move()).status).toBe(409);
    const grant = await longWait("already claimed");
    expect((await grant.claim()).status).toBe(200);
    expect((await grant.move()).status).toBe(409);
    const stale = await longWait("expired");
    db.run("UPDATE tasks SET expires_at=datetime('now','-1 second') WHERE task_id=?1", [stale.id]);
    expect((await stale.move()).status).toBe(409);
    const gone = await longWait("acked delivery");
    db.run("UPDATE inbox SET acked=1 WHERE id=?1", [gone.id]);
    expect((await gone.move()).status).toBe(409);
  });
});
