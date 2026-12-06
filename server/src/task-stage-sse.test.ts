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
import { buildTaskStagePayload, pushTaskStageEvent } from "./task-stage-push.js";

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
});
