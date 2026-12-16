// #6070 — Long-polling instant wakeup for `node_rules_requests`
// (rules / skills / files / logs):
//   1. Unit tests for `rules-file-waiter.ts` (clamping, instant multi-waiter wakeup,
//      timeout cleanup, AbortSignal cleanup, zero Map leaks)
//   2. HTTP integration tests for `GET /api/rules-file-results/:requestId`:
//      - <100ms wakeup on `ack_rules_file_request` (done & failed) and `expireRulesFileRequest`
//      - Already-terminal immediate return (0 wait, MCP-isomorphic payload)
//      - Timeout returns current non-terminal status (`pending` / `in_progress`)
//      - Strict auth: 401 unauth / query-token rejected, 403 viewer / cross-network,
//        404 foreign creator / node-token on creator-locked ops, zero waiter amplification
//      - `logs_tail` single-read purge parity across REST and MCP
//      - Client AbortSignal disconnect cleans up waiter without leaking or burning unread logs
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RULES_FILE_WAIT_MAX_MS,
  clampRulesFileWaitMs,
  clearRulesFileWaitersForTest,
  getRulesFileWaiterCount,
  getRulesFileWaiterKeyCount,
  notifyRulesFileResult,
  waitForRulesFileResult,
} from "./rules-file-waiter.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-rules-longpoll-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}

const stamp = `${process.pid}_${Date.now()}`;
const PW = "RulesLongPoll!6070";

let server: any;
let base = "";
let netA = "";
let netB = "";

let ownerAToken = "";
let memberAToken = "";
let viewerAToken = "";
let ownerBToken = "";
let nodeXId = "";
let nodeXAlias = "";
let nodeXToken = "";

async function restGet(path: string, token?: string, signal?: AbortSignal) {
  const res = await fetch(`${base}${path}`, {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal,
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body, headers: res.headers };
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

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return pred();
}

beforeAll(async () => {
  const dbMod = await import("./db.js");
  const authMod = await import("./auth.js");
  const { db } = dbMod;

  // Consume bootstrap admin slot so ownerA / ownerB are regular network owners
  authMod.register(`rlp_boot_${stamp}`, PW, undefined, "seed");

  const oA = authMod.register(`rlp_ownerA_${stamp}`, PW, undefined, "seed");
  const mA = authMod.register(`rlp_memberA_${stamp}`, PW, undefined, "seed");
  const vA = authMod.register(`rlp_viewerA_${stamp}`, PW, undefined, "seed");
  const oB = authMod.register(`rlp_ownerB_${stamp}`, PW, undefined, "seed");
  expect(oA.ok && mA.ok && vA.ok && oB.ok).toBe(true);

  ownerAToken = oA.token!;
  memberAToken = mA.token!;
  viewerAToken = vA.token!;
  ownerBToken = oB.token!;
  netA = oA.network_id!;
  netB = oB.network_id!;

  const uid = (u: string) => db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", u)!.user_id;
  const ownerAId = uid(`rlp_ownerA_${stamp}`);
  const memberAId = uid(`rlp_memberA_${stamp}`);
  const viewerAId = uid(`rlp_viewerA_${stamp}`);

  authMod.addNetworkMember(netA, memberAId, "member", ownerAId, { agentAccess: "all" });
  authMod.addNetworkMember(netA, viewerAId, "viewer", ownerAId, { agentAccess: "all" });

  nodeXId = `node_rlp_x_${stamp}`;
  nodeXAlias = `rlp-node-x-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [nodeXId, nodeXAlias, netA, ownerAId],
  );
  const ntX = authMod.createNetworkTokenForNode(ownerAId, netA, nodeXAlias, nodeXId);
  expect(ntX.ok).toBe(true);
  nodeXToken = ntX.token!;

  const srvMod: any = await import("./server.js");
  server = srvMod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;

  await mcpTool(nodeXToken, "report_status", {
    resume_id: `r_${nodeXId}`,
    alias: nodeXAlias,
    node_id: nodeXId,
    status: "idle",
    rules_file_capable: true,
    skills_capable: true,
    files_capable: true,
    logs_capable: true,
  });
}, 30_000);

afterAll(() => {
  clearRulesFileWaitersForTest();
  try { server?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6070 rules-file-waiter unit", () => {
  test("1. clampRulesFileWaitMs clamps 0..25000 and rejects invalid inputs", () => {
    expect(RULES_FILE_WAIT_MAX_MS).toBe(25_000);
    expect(clampRulesFileWaitMs(undefined)).toBe(0);
    expect(clampRulesFileWaitMs(null)).toBe(0);
    expect(clampRulesFileWaitMs("")).toBe(0);
    expect(clampRulesFileWaitMs("abc")).toBe(0);
    expect(clampRulesFileWaitMs(-500)).toBe(0);
    expect(clampRulesFileWaitMs("0")).toBe(0);
    expect(clampRulesFileWaitMs("1250.9")).toBe(1250);
    expect(clampRulesFileWaitMs(99_999)).toBe(25_000);
    expect(clampRulesFileWaitMs(Infinity)).toBe(0);
  });

  test("2. notifyRulesFileResult wakes all waiters immediately (<100ms) and cleans up Map", async () => {
    clearRulesFileWaitersForTest();
    const p1 = waitForRulesFileResult("req_unit_wake", 15_000);
    const p2 = waitForRulesFileResult("req_unit_wake", 15_000);
    expect(getRulesFileWaiterCount("req_unit_wake")).toBe(2);
    expect(getRulesFileWaiterKeyCount()).toBe(1);

    const t0 = Date.now();
    const woken = notifyRulesFileResult("req_unit_wake");
    const outcomes = await Promise.all([p1, p2]);
    const elapsed = Date.now() - t0;

    expect(woken).toBe(2);
    expect(outcomes).toEqual(["notified", "notified"]);
    expect(elapsed).toBeLessThan(100);
    expect(getRulesFileWaiterCount("req_unit_wake")).toBe(0);
    expect(getRulesFileWaiterKeyCount()).toBe(0);
    expect(notifyRulesFileResult("req_unit_wake")).toBe(0);
  });

  test("3. timeout and AbortSignal disconnect clean up waiters with zero leaks", async () => {
    clearRulesFileWaitersForTest();

    // Timeout cleans up
    const tOut = await waitForRulesFileResult("req_unit_timeout", 35);
    expect(tOut).toBe("timeout");
    expect(getRulesFileWaiterCount("req_unit_timeout")).toBe(0);
    expect(getRulesFileWaiterKeyCount()).toBe(0);

    // Pre-aborted signal returns immediately without registering
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await waitForRulesFileResult("req_unit_pre_abort", 10_000, preAborted.signal)).toBe("aborted");
    expect(getRulesFileWaiterKeyCount()).toBe(0);

    // Mid-wait abort cleans up immediately
    const ac = new AbortController();
    const waitPromise = waitForRulesFileResult("req_unit_abort", 15_000, ac.signal);
    expect(getRulesFileWaiterCount("req_unit_abort")).toBe(1);
    const t0 = Date.now();
    ac.abort();
    const abortOutcome = await waitPromise;
    expect(abortOutcome).toBe("aborted");
    expect(Date.now() - t0).toBeLessThan(100);
    expect(getRulesFileWaiterCount("req_unit_abort")).toBe(0);
    expect(getRulesFileWaiterKeyCount()).toBe(0);
  });
});

describe("#6070 GET /api/rules-file-results/:requestId long-polling HTTP", () => {
  test("4. ack_rules_file_request (done & failed) wakes long-polling client in <100ms; already-terminal returns immediately", async () => {
    const enq = await mcpTool(ownerAToken, "read_node_rules_file", { node_id: nodeXId, network_id: netA });
    expect(enq.ok).toBe(true);
    const reqId = enq.request_id as string;

    const pulled = await mcpTool(nodeXToken, "get_rules_file_request", { alias: nodeXAlias });
    expect(pulled.ok).toBe(true);
    expect(pulled.request.request_id).toBe(reqId);

    // Start long-poll with 10s wait_ms while request is in_progress
    const longPollPromise = restGet(
      `/api/rules-file-results/${encodeURIComponent(reqId)}?wait_ms=10000&network_id=${encodeURIComponent(netA)}`,
      ownerAToken,
    );
    const registered = await waitUntil(() => getRulesFileWaiterCount(reqId) === 1);
    expect(registered).toBe(true);

    const ackStart = Date.now();
    const ack = await mcpTool(nodeXToken, "ack_rules_file_request", {
      request_id: reqId,
      status: "done",
      file_name: "AGENTS.md",
      exists: true,
      content: "# AGENTS fast wake\n",
    });
    const afterAck = Date.now();
    expect(ack.ok).toBe(true);

    const res = await longPollPromise;
    const postAckWakeMs = Date.now() - afterAck;
    const totalSinceAckStartMs = Date.now() - ackStart;
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body).toMatchObject({
      ok: true,
      request_id: reqId,
      node_id: nodeXId,
      op: "read",
      status: "done",
      file_name: "AGENTS.md",
      exists: true,
      content: "# AGENTS fast wake\n",
      error: null,
    });
    expect(postAckWakeMs).toBeLessThan(100);
    expect(totalSinceAckStartMs).toBeLessThan(2_000);
    expect(getRulesFileWaiterCount(reqId)).toBe(0);

    // Already-terminal request returns immediately without waiting (even with wait_ms=15000)
    const tTerm = Date.now();
    const immediateRes = await restGet(
      `/api/rules-file-results/${encodeURIComponent(reqId)}?wait_ms=15000&network_id=${encodeURIComponent(netA)}`,
      ownerAToken,
    );
    expect(immediateRes.status).toBe(200);
    expect(immediateRes.body).toMatchObject({
      ok: true,
      request_id: reqId,
      status: "done",
      content: "# AGENTS fast wake\n",
    });
    expect(Date.now() - tTerm).toBeLessThan(2_000);
    expect(getRulesFileWaiterCount(reqId)).toBe(0);

    // Failed ack also wakes immediately
    const enqFail = await mcpTool(ownerAToken, "list_node_skills", { node_id: nodeXId, network_id: netA });
    expect(enqFail.ok).toBe(true);
    const failId = enqFail.request_id as string;
    await mcpTool(nodeXToken, "get_rules_file_request", { alias: nodeXAlias });

    const failPoll = restGet(
      `/api/rules-file-results/${encodeURIComponent(failId)}?wait_ms=10000&network_id=${encodeURIComponent(netA)}`,
      ownerAToken,
    );
    expect(await waitUntil(() => getRulesFileWaiterCount(failId) === 1)).toBe(true);
    const failAckAt = Date.now();
    await mcpTool(nodeXToken, "ack_rules_file_request", {
      request_id: failId,
      status: "failed",
      error: "permission_denied_on_disk",
    });
    const afterFailAck = Date.now();
    const failRes = await failPoll;
    expect(Date.now() - afterFailAck).toBeLessThan(100);
    expect(Date.now() - failAckAt).toBeLessThan(2_000);
    expect(failRes.status).toBe(200);
    expect(failRes.body).toMatchObject({
      ok: true,
      request_id: failId,
      op: "skills_list",
      status: "failed",
      error: "permission_denied_on_disk",
    });
    expect(getRulesFileWaiterCount(failId)).toBe(0);
  });

  test("5. wait_ms timeout returns current pending/in_progress status; expireRulesFileRequest wakes waiter immediately", async () => {
    const { expireRulesFileRequest } = await import("./rules-file-timeout.js");
    const enq = await mcpTool(ownerAToken, "read_node_rules_file", { node_id: nodeXId, network_id: netA });
    expect(enq.ok).toBe(true);
    const reqId = enq.request_id as string;

    // Default wait_ms=0 returns pending immediately
    const t0 = Date.now();
    const zeroWait = await restGet(
      `/api/rules-file-results/${encodeURIComponent(reqId)}?network_id=${encodeURIComponent(netA)}`,
      ownerAToken,
    );
    expect(zeroWait.status).toBe(200);
    expect(zeroWait.body).toMatchObject({ ok: true, request_id: reqId, status: "pending" });
    expect(Date.now() - t0).toBeLessThan(2_000);

    // Short wait_ms=70 times out cleanly and returns pending with 0 leaked waiters
    const t1 = Date.now();
    const timedOutPending = await restGet(
      `/api/rules-file-results/${encodeURIComponent(reqId)}?wait_ms=70&network_id=${encodeURIComponent(netA)}`,
      ownerAToken,
    );
    expect(timedOutPending.status).toBe(200);
    expect(timedOutPending.body).toMatchObject({ ok: true, request_id: reqId, status: "pending" });
    expect(Date.now() - t1).toBeGreaterThanOrEqual(45);
    expect(getRulesFileWaiterCount(reqId)).toBe(0);

    // Pull -> in_progress, then short wait_ms=60 returns in_progress
    await mcpTool(nodeXToken, "get_rules_file_request", { alias: nodeXAlias });
    const timedOutInProgress = await restGet(
      `/api/rules-file-results/${encodeURIComponent(reqId)}?wait_ms=60&network_id=${encodeURIComponent(netA)}`,
      ownerAToken,
    );
    expect(timedOutInProgress.status).toBe(200);
    expect(timedOutInProgress.body).toMatchObject({ ok: true, request_id: reqId, status: "in_progress" });
    expect(getRulesFileWaiterCount(reqId)).toBe(0);

    // External expiry via expireRulesFileRequest wakes a long-polling client immediately with status=timeout
    const waitExpiry = restGet(
      `/api/rules-file-results/${encodeURIComponent(reqId)}?wait_ms=10000&network_id=${encodeURIComponent(netA)}`,
      ownerAToken,
    );
    expect(await waitUntil(() => getRulesFileWaiterCount(reqId) === 1)).toBe(true);
    const expAt = Date.now();
    expect(expireRulesFileRequest(reqId, Date.now(), "expired_for_test")).toBe(1);
    const afterExp = Date.now();
    const expRes = await waitExpiry;
    expect(Date.now() - afterExp).toBeLessThan(100);
    expect(Date.now() - expAt).toBeLessThan(2_000);
    expect(expRes.status).toBe(200);
    expect(expRes.body).toMatchObject({
      ok: true,
      request_id: reqId,
      status: "timeout",
      timeout_reason: "pulled_no_ack",
      error: "expired_for_test",
    });
    expect(getRulesFileWaiterCount(reqId)).toBe(0);
  });

  test("6. Auth & tenant isolation: 401 unauth/query-token, 403 viewer/cross-net, 404 foreign creator/node-token, zero waiter leak", async () => {
    const enqFiles = await mcpTool(ownerAToken, "list_node_files", { node_id: nodeXId, network_id: netA });
    expect(enqFiles.ok).toBe(true);
    const filesReqId = enqFiles.request_id as string;

    // 1. Unauthenticated -> 401
    const noAuth = await restGet(`/api/rules-file-results/${encodeURIComponent(filesReqId)}?wait_ms=5000`);
    expect(noAuth.status).toBe(401);

    // 2. Query-string ?token= must be rejected with 401 (no query-token auth for node file/log results)
    const queryTok = await restGet(
      `/api/rules-file-results/${encodeURIComponent(filesReqId)}?token=${encodeURIComponent(ownerAToken)}&network_id=${encodeURIComponent(netA)}`,
    );
    expect(queryTok.status).toBe(401);

    // 3. Malformed percent-encoding -> 400
    const badId = await restGet(`/api/rules-file-results/%ZZ?network_id=${encodeURIComponent(netA)}`, ownerAToken);
    expect(badId.status).toBe(400);
    expect(badId.body.error).toBe("invalid_request_id");

    // 4. Viewer in same network -> 403 permission_denied (no waiting)
    const viewerRes = await restGet(
      `/api/rules-file-results/${encodeURIComponent(filesReqId)}?wait_ms=15000&network_id=${encodeURIComponent(netA)}`,
      viewerAToken,
    );
    expect(viewerRes.status).toBe(403);
    expect(viewerRes.body.ok).toBe(false);

    // 5. Cross-network user passing netA -> 403; omitting network_id -> 404 request_not_found
    const crossExplicit = await restGet(
      `/api/rules-file-results/${encodeURIComponent(filesReqId)}?wait_ms=15000&network_id=${encodeURIComponent(netA)}`,
      ownerBToken,
    );
    expect(crossExplicit.status).toBe(403);
    const crossImplicit = await restGet(
      `/api/rules-file-results/${encodeURIComponent(filesReqId)}?wait_ms=15000`,
      ownerBToken,
    );
    expect(crossImplicit.status).toBe(404);
    expect(crossImplicit.body).toMatchObject({ ok: false, error: "request_not_found" });

    // 6. Another member in the SAME network cannot read owner's creator-locked `files_list` -> 404
    const otherMemberRes = await restGet(
      `/api/rules-file-results/${encodeURIComponent(filesReqId)}?wait_ms=15000&network_id=${encodeURIComponent(netA)}`,
      memberAToken,
    );
    expect(otherMemberRes.status).toBe(404);
    expect(otherMemberRes.body).toMatchObject({ ok: false, error: "request_not_found" });

    // 7. Node token cannot read creator-locked `files_list` -> 404
    const nodeTokRes = await restGet(
      `/api/rules-file-results/${encodeURIComponent(filesReqId)}?wait_ms=15000`,
      nodeXToken,
    );
    expect(nodeTokRes.status).toBe(404);
    expect(nodeTokRes.body).toMatchObject({ ok: false, error: "request_not_found" });

    // None of the rejected requests ever registered a waiter
    expect(getRulesFileWaiterCount(filesReqId)).toBe(0);

    // Drain the pending files request so subsequent tests have an empty queue
    await mcpTool(nodeXToken, "get_rules_file_request", { alias: nodeXAlias });
    await mcpTool(nodeXToken, "ack_rules_file_request", {
      request_id: filesReqId,
      status: "done",
      content: JSON.stringify({ path: "", entries: [], truncated: false, total: 0 }),
    });
  });

  test("7. logs_tail single-read purge consistency & client disconnect cleanup without burning logs", async () => {
    const { db } = await import("./db.js");
    const SAMPLE_LOG = JSON.stringify({
      files: ["node.log"],
      lines: [{ ts: 1, level: "info", text: "hello #6070", key: "node.log:0" }],
      truncated: false,
      matched: 1,
      now_ts: 2,
    });

    // 7a. Client disconnects mid-long-poll -> waiter is cleaned up AND does NOT burn unread logs_tail
    const enqLogs = await mcpTool(ownerAToken, "tail_node_logs", { node_id: nodeXId, network_id: netA, lines: 50 });
    expect(enqLogs.ok).toBe(true);
    const logsReqId = enqLogs.request_id as string;

    const ac = new AbortController();
    const abortedFetch = fetch(
      `${base}/api/rules-file-results/${encodeURIComponent(logsReqId)}?wait_ms=15000&network_id=${encodeURIComponent(netA)}`,
      { headers: { Authorization: `Bearer ${ownerAToken}` }, signal: ac.signal },
    ).catch(() => "aborted");

    expect(await waitUntil(() => getRulesFileWaiterCount(logsReqId) === 1)).toBe(true);
    ac.abort();
    await abortedFetch;
    expect(await waitUntil(() => getRulesFileWaiterCount(logsReqId) === 0)).toBe(true);
    expect(getRulesFileWaiterKeyCount()).toBe(0);

    // 7b. Reconnect with a fresh long-poll; foreign user tries to read -> 404 without burning; node acks -> wakes <100ms & purges once
    await mcpTool(nodeXToken, "get_rules_file_request", { alias: nodeXAlias });
    const livePoll = restGet(
      `/api/rules-file-results/${encodeURIComponent(logsReqId)}?wait_ms=10000&network_id=${encodeURIComponent(netA)}`,
      ownerAToken,
    );
    expect(await waitUntil(() => getRulesFileWaiterCount(logsReqId) === 1)).toBe(true);

    const ackStart = Date.now();
    await mcpTool(nodeXToken, "ack_rules_file_request", {
      request_id: logsReqId,
      status: "done",
      content: SAMPLE_LOG,
    });
    const afterLogsAck = Date.now();

    const firstRead = await livePoll;
    expect(Date.now() - afterLogsAck).toBeLessThan(100);
    expect(Date.now() - ackStart).toBeLessThan(2_000);
    expect(firstRead.status).toBe(200);
    expect(firstRead.body).toMatchObject({
      ok: true,
      request_id: logsReqId,
      op: "logs_tail",
      status: "done",
      content: SAMPLE_LOG,
    });

    // DB row must now be purged (result_content = NULL, content = NULL, content_purged_at IS NOT NULL)
    const dbRow = db.get<{ content: string | null; result_content: string | null; content_purged_at: number | null }>(
      "SELECT content, result_content, content_purged_at FROM node_rules_requests WHERE request_id = ?1",
      logsReqId,
    );
    expect(dbRow?.result_content).toBeNull();
    expect(dbRow?.content).toBeNull();
    expect(typeof dbRow?.content_purged_at).toBe("number");

    // Second read via BOTH REST and MCP reports content_purged: true with no content
    const secondRest = await restGet(
      `/api/rules-file-results/${encodeURIComponent(logsReqId)}?network_id=${encodeURIComponent(netA)}`,
      ownerAToken,
    );
    expect(secondRest.status).toBe(200);
    expect(secondRest.body).toMatchObject({ ok: true, op: "logs_tail", status: "done", content_purged: true });
    expect(secondRest.body.content).toBeUndefined();

    const secondMcp = await mcpTool(ownerAToken, "get_rules_file_result", { request_id: logsReqId, network_id: netA });
    expect(secondMcp).toMatchObject({ ok: true, op: "logs_tail", status: "done", content_purged: true });
    expect(secondMcp.content).toBeUndefined();
    expect(getRulesFileWaiterKeyCount()).toBe(0);
  });
});

test("#6346 Antigravity login stays on the browser's original node over HTTP, including expiry before pickup", async () => {
  const { db } = await import("./db.js");
  const { expireRulesFileRequest } = await import("./rules-file-timeout.js");
  const user = (name: string, args: Record<string, unknown>) => mcpTool(ownerAToken, name, { ...args, network_id: netA });
  const pull = () => mcpTool(nodeXToken, "get_rules_file_request", {});
  for (const expire of [false, true]) {
    const start = await user("start_agy_login", { node_id: nodeXId });
    expect(start.ok).toBe(true);
    expect((await pull()).request).toMatchObject({ request_id: start.request_id, op: "agy_login_start" });
    const login = { login_id: "test-only", url: "https://accounts.google.com/o/oauth2/auth", expires_at: Date.now() + 300_000 };
    await mcpTool(nodeXToken, "ack_rules_file_request", { request_id: start.request_id, status: "done", content: JSON.stringify(login) });
    const response = await user("get_rules_file_result", { request_id: start.request_id });
    expect(JSON.parse(response.content)).toEqual(login);
    const payload = { request_id: start.request_id, login_id: login.login_id, code: "test-only-synthetic-code" };
    expect((await mcpTool(memberAToken, "submit_agy_login_code", { ...payload, network_id: netA })).ok).toBe(false);
    const submitted = await user("submit_agy_login_code", payload);
    expect(submitted.ok).toBe(true);
    const request_id = submitted.request_id;
    if (expire) {
      expect(expireRulesFileRequest(request_id, Date.now(), "offline")).toBe(1);
      expect((await pull()).request).toBeNull();
    } else {
      const received = (await pull()).request;
      expect(received).toMatchObject({ request_id, op: "agy_login_submit" });
      expect(JSON.parse(received.content)).toEqual({ login_id: login.login_id, code: payload.code });
      await mcpTool(nodeXToken, "ack_rules_file_request", { request_id, status: "done", content: '{"ok":true}' });
    }
    const result = await user("get_rules_file_result", { request_id });
    expect(result.status).toBe(expire ? "timeout" : "done");
    expect(JSON.stringify(result)).not.toContain(payload.code);
    expect(db.get<{ content: string | null }>("SELECT content FROM node_rules_requests WHERE request_id = ?1", request_id)?.content).toBeNull();
  }
}, 15_000);
