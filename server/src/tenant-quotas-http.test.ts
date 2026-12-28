// #6952 (parent #6927 / #6925, Track 2 PR3) — HTTP E2E integration tests for
// runtime 5-dim cloud tenant quotas, network freeze guards, GET /api/auth/me cloud_quota,
// /api/admin/cloud/* RBAC & zero-PII metrics, concurrent anti-oversell, and #95323 hardening.
import "./require-explicit-test-db";
process.env.COMMHUB_AUTH_TOKEN ||= "legacy-master-token-for-test";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "./db.js";
import { sqliteToPostgres, type DbAdapter } from "./db-adapter.js";
import { getActiveNetworkSseCount } from "./push.js";
import { saveNetworkStorageConfig } from "./storage-relay.js";
import { TENANT_METRICS_SQL } from "./tenant-metrics.js";
import {
  TENANT_QUOTA_SCHEMA_DDL,
  TENANT_QUOTA_SQL,
  checkAndConsumeDailyTaskQuota,
  checkAndConsumeStorageQuota,
  checkNetworkCreationQuota,
  checkNodeQuota,
  checkSseConnectionQuota,
  checkStorageQuotaPreview,
  getNetworkCloudQuotaSummary,
  getTierQuotaLimits,
  refundStorageQuota,
  releaseExpiredStorageReservations,
  releaseStorageReservation,
  reserveStorageQuota,
  setTenantControl,
  settleStorageReservation,
} from "./tenant-quotas.js";
import { cloudTenantRateMonitor, resolveLegacySseNetworkId } from "./tenant-rest.js";

const STRONG_PW = "CloudQuotaPassw0rd!9";
const LEGACY_MASTER = "legacy_master_test_secret_6952";
const TEST_VAULT_KEY = "a".repeat(64);
let hub: ReturnType<typeof Bun.serve> | null = null;
let BASE = "";
let completeCalls = 0;

const ENV_KEYS = [
  "COMMHUB_CLOUD_MODE",
  "COMMHUB_TENANT_QUOTAS_ENABLED",
  "COMMHUB_QUOTA_FREE_NETWORKS",
  "COMMHUB_QUOTA_FREE_NODES",
  "COMMHUB_QUOTA_FREE_TASKS_DAILY",
  "COMMHUB_QUOTA_FREE_STORAGE_BYTES",
  "COMMHUB_QUOTA_FREE_SSE",
  "COMMHUB_QUOTA_PRO_NETWORKS",
];

function resetState(): void {
  for (const k of ENV_KEYS) delete process.env[k];
  cloudTenantRateMonitor.reset();
  completeCalls = 0;
  try { db.exec("DROP TRIGGER IF EXISTS test_fail_task_insert"); } catch {}
  for (const tbl of [
    "tenant_storage_reservations",
    "tenant_usage_daily",
    "tenant_controls",
    "network_storage_configs",
    "inbox",
    "tasks",
    "sessions",
    "nodes",
    "api_tokens",
    "network_members",
    "networks",
    "users",
  ]) {
    try { db.run(`DELETE FROM ${tbl}`); } catch {}
  }
}

async function reqJson(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

async function uploadBlob(token: string, networkId: string, byteLen: number, filename = "note.txt") {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(byteLen).fill(65)], filename, { type: "text/plain" }));
  const bodyBuf = await new Response(form).arrayBuffer();
  const contentType = new Response(form).headers.get("content-type"); // regenerated boundary below
  // Build deterministic multipart payload so Content-Length matches exact bytes sent.
  const boundary = "----AnetQuotaTestBoundary";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`),
    Buffer.alloc(byteLen, 65),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  void bodyBuf; void contentType;
  const res = await fetch(`${BASE}/api/upload?network_id=${encodeURIComponent(networkId)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": String(payload.byteLength),
    },
    body: payload,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

async function registerUser(username: string): Promise<{ userId: string; token: string; networkId: string }> {
  const r = await reqJson("POST", "/api/auth/register", { body: { username, password: STRONG_PW } });
  expect(r.status).toBe(200);
  expect(r.json?.ok).toBe(true);
  return { userId: r.json.user.user_id, token: r.json.token, networkId: r.json.network_id };
}

function seedOnlineAgent(networkId: string, nodeId: string, alias: string, ownerUserId: string) {
  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, lifecycle_state, updated_at) VALUES (?1, ?2, ?2, ?3, ?4, 'active', datetime('now'))",
    [nodeId, alias, networkId, ownerUserId],
  );
  db.run(
    "INSERT INTO sessions (session_id, node_id, alias, status, network_id, updated_at) VALUES (?1, ?2, ?3, 'idle', ?4, datetime('now'))",
    [`sess_${nodeId}`, nodeId, alias, networkId],
  );
}

beforeAll(async () => {
  process.env.COMMHUB_AUTH_TOKEN ||= LEGACY_MASTER;
  process.env.ANET_HUB_SECRET_VAULT_KEY = process.env.ANET_HUB_SECRET_VAULT_KEY || TEST_VAULT_KEY;
  const mod: any = await import("./server.js");
  hub = mod.bootServer({
    port: 0,
    hostname: "127.0.0.1",
    storageCompleteFn: async () => {
      completeCalls += 1;
      return { ok: true };
    },
  });
  BASE = `http://127.0.0.1:${hub!.port}`;
});

afterEach(() => {
  resetState();
});

afterAll(() => {
  resetState();
  hub?.stop(true);
});

describe("#6952 Track 2 PR3 — default OFF zero regression & #95323 hardening", () => {
  test("default OFF omits cloud_quota, bypasses limits/freeze, and issues zero DB queries in quota guards", async () => {
    const admin = await registerUser("oss_admin");
    const alice = await registerUser("oss_alice");
    seedOnlineAgent(alice.networkId, "node_oss_1", "agent_oss", alice.userId);
    setTenantControl(db, { networkId: alice.networkId, frozen: true, freezeReason: "should_be_ignored", updatedBy: admin.userId });
    process.env.COMMHUB_QUOTA_FREE_TASKS_DAILY = "1";

    const me = await reqJson("GET", "/api/auth/me", { token: alice.token });
    expect(me.status).toBe(200);
    expect(me.json.cloud_quota).toBeUndefined();

    // Frozen & limit=1 do not block when quotas are disabled
    const t1 = await reqJson("POST", "/api/task", { token: alice.token, body: { alias: "agent_oss", task: "ping 1", network_id: alice.networkId } });
    const t2 = await reqJson("POST", "/api/task", { token: alice.token, body: { alias: "agent_oss", task: "ping 2", network_id: alice.networkId } });
    expect(t1.status).toBe(200);
    expect(t2.status).toBe(200);

    // #95323 item 3: disabled env gate returns before touching DB at all
    let queries = 0;
    const spyDb = {
      dialect: "sqlite",
      atomicTransactions: true,
      transactionalFeaturesRefusal: null,
      run: () => { queries++; return { changes: 0, lastInsertRowid: 0 }; },
      get: () => { queries++; return null; },
      all: () => { queries++; return []; },
      exec: () => { queries++; },
      transaction: <T>(fn: () => T) => { queries++; return fn(); },
      close: () => {},
    } as unknown as DbAdapter;
    const offEnv: NodeJS.ProcessEnv = {};
    expect(checkNetworkCreationQuota(spyDb, { userId: "u1", env: offEnv }).ok).toBe(true);
    expect(checkNodeQuota(spyDb, { networkId: "n1", env: offEnv }).ok).toBe(true);
    expect(checkSseConnectionQuota(spyDb, { networkId: "n1", activeConnections: 99, env: offEnv }).ok).toBe(true);
    expect(checkAndConsumeDailyTaskQuota(spyDb, { networkId: "n1", increment: 5, env: offEnv }).ok).toBe(true);
    expect(checkStorageQuotaPreview(spyDb, { networkId: "n1", bytes: 999, env: offEnv }).ok).toBe(true);
    expect(checkAndConsumeStorageQuota(spyDb, { networkId: "n1", bytes: 999, env: offEnv }).ok).toBe(true);
    expect(queries).toBe(0);
  });

  test("#95323 item 1 & 2: freeze_reason strips ALL control chars (/g) and NaN/non-finite numbers fall back safely", async () => {
    const admin = await registerUser("harden_admin");
    const ctrl = setTenantControl(db, {
      networkId: admin.networkId,
      frozen: true,
      freezeReason: "line1\nline2\r\tline3\x00end",
      updatedBy: admin.userId,
    });
    expect(ctrl.freeze_reason).toBe("line1 line2  line3 end");
    expect(/[\x00-\x1f\x7f]/.test(ctrl.freeze_reason!)).toBe(false);

    const badEnv: NodeJS.ProcessEnv = {
      COMMHUB_TENANT_QUOTAS_ENABLED: "1",
      COMMHUB_QUOTA_FREE_NODES: "NaN",
      COMMHUB_QUOTA_FREE_TASKS_DAILY: "Infinity",
      COMMHUB_QUOTA_FREE_STORAGE_BYTES: "-500",
      COMMHUB_QUOTA_FREE_SSE: "3.7",
    };
    const lim = getTierQuotaLimits("free", badEnv);
    expect(lim.nodes_limit).toBe(3);
    expect(lim.tasks_daily_limit).toBe(500);
    expect(lim.storage_limit_bytes).toBe(200 * 1024 * 1024);
    expect(lim.sse_limit).toBe(10);

    setTenantControl(db, { networkId: admin.networkId, frozen: false, updatedBy: admin.userId });
    const tRes = checkAndConsumeDailyTaskQuota(db, { networkId: admin.networkId, increment: Number.NaN, env: badEnv });
    expect(tRes).toMatchObject({ ok: true, used: 1 });
    const sRes = checkAndConsumeStorageQuota(db, { networkId: admin.networkId, bytes: Number.POSITIVE_INFINITY, env: badEnv });
    expect(sRes).toMatchObject({ ok: true, used: 0 });
    const sseRes = checkSseConnectionQuota(db, { networkId: admin.networkId, activeConnections: Number.NaN, env: badEnv });
    expect(sseRes).toMatchObject({ ok: true, used: 0 });
  });
});

describe("#6952 Track 2 PR3 — 5-dim quotas, freeze/unfreeze, /api/auth/me & /api/admin/cloud/*", () => {
  test("enforces networks, nodes (with concurrent anti-oversell & refresh), daily tasks, storage, and SSE 429 + release", async () => {
    const admin = await registerUser("cloud_admin");
    const alice = await registerUser("cloud_alice");

    process.env.COMMHUB_TENANT_QUOTAS_ENABLED = "1";
    process.env.COMMHUB_QUOTA_FREE_NETWORKS = "1";
    process.env.COMMHUB_QUOTA_PRO_NETWORKS = "2";
    process.env.COMMHUB_QUOTA_FREE_NODES = "2";
    process.env.COMMHUB_QUOTA_FREE_TASKS_DAILY = "2";
    process.env.COMMHUB_QUOTA_FREE_STORAGE_BYTES = "200";
    process.env.COMMHUB_QUOTA_FREE_SSE = "2";

    // 1. Networks quota (Free = 1; Alice already has her personal network)
    const netDeny = await reqJson("POST", "/api/networks", { token: alice.token, body: { name: "extra_net" } });
    expect(netDeny.status).toBe(403);
    expect(netDeny.json).toMatchObject({ ok: false, error: "quota_exceeded", quota: "networks", quota_kind: "networks", limit: 1, used: 1, tier: "free" });

    // Upgrade to pro (limit=2) via admin tier-override and fire 4 concurrent POST /api/networks -> exactly 1 succeeds
    const ovPro = await reqJson("POST", `/api/admin/cloud/networks/${alice.networkId}/tier-override`, { token: admin.token, body: { tier: "pro" } });
    expect(ovPro.status).toBe(200);
    const netBurst = await Promise.all([1, 2, 3, 4].map((i) => reqJson("POST", "/api/networks", { token: alice.token, body: { name: `burst_${i}` } })));
    expect(netBurst.filter((r) => r.status === 200)).toHaveLength(1);
    expect(netBurst.filter((r) => r.status === 403 && r.json?.quota === "networks")).toHaveLength(3);
    // Reset tier override back to free for remaining assertions
    await reqJson("POST", `/api/admin/cloud/networks/${alice.networkId}/tier-override`, { token: admin.token, body: { tier: null } });

    // 2. Nodes quota (Free = 2): concurrent burst of 4 distinct node_ids -> exactly 2 succeed, 2 get 403
    const nodeBurst = await Promise.all([1, 2, 3, 4].map((i) => reqJson("POST", "/api/auth/node-token", {
      token: alice.token,
      body: { network_id: alice.networkId, node_name: `agent_${i}`, node_id: `node_q_${i}` },
    })));
    const okNodes = nodeBurst.filter((r) => r.status === 200);
    const deniedNodes = nodeBurst.filter((r) => r.status === 403 && r.json?.quota === "nodes");
    expect(okNodes).toHaveLength(2);
    expect(deniedNodes).toHaveLength(2);

    // Refreshing token for an existing node_id still succeeds even at node limit
    const existingNodeId = okNodes[0].json.node_id;
    const existingAlias = db.get<{ alias: string }>("SELECT alias FROM nodes WHERE node_id = ?1", existingNodeId)!.alias;
    const refreshRes = await reqJson("POST", "/api/auth/node-token", {
      token: alice.token,
      body: { network_id: alice.networkId, node_name: existingAlias, node_id: existingNodeId },
    });
    expect(refreshRes.status).toBe(200);

    // 3. Daily tasks quota (Free = 2)
    db.run(
      "INSERT INTO sessions (session_id, node_id, alias, status, network_id, updated_at) VALUES (?1, ?2, ?3, 'idle', ?4, datetime('now'))",
      [`sess_${existingNodeId}`, existingNodeId, existingAlias, alice.networkId],
    );
    const tk1 = await reqJson("POST", "/api/task", { token: alice.token, body: { alias: existingAlias, task: "job 1", network_id: alice.networkId } });
    const tk2 = await reqJson("POST", "/api/task", { token: alice.token, body: { alias: existingAlias, task: "job 2", network_id: alice.networkId } });
    const tk3 = await reqJson("POST", "/api/task", { token: alice.token, body: { alias: existingAlias, task: "job 3", network_id: alice.networkId } });
    expect(tk1.status).toBe(200);
    expect(tk2.status).toBe(200);
    expect(tk3.status).toBe(403);
    expect(tk3.json).toMatchObject({ ok: false, error: "quota_exceeded", quota: "tasks_daily", limit: 2, used: 2 });

    // 4. Attachment storage quota (Free = 200 bytes)
    const up1 = await uploadBlob(alice.token, alice.networkId, 120, "a.txt");
    expect(up1.status).toBe(200);
    const up2 = await uploadBlob(alice.token, alice.networkId, 120, "b.txt");
    expect(up2.status).toBe(403);
    expect(up2.json).toMatchObject({ ok: false, error: "quota_exceeded", quota: "storage_bytes", limit: 200, used: 120 });
    const presignDeny = await reqJson("POST", "/api/uploads/presign", {
      token: alice.token,
      body: { network_id: alice.networkId, name: "big.bin", size: 120 },
    });
    expect(presignDeny.status).toBe(403);
    expect(presignDeny.json).toMatchObject({ ok: false, error: "quota_exceeded", quota: "storage_bytes" });

    // 5. Concurrent SSE connections quota (Free = 2): burst of 4 -> 2 succeed, 2 get 429; abort releases slot
    const controllers = [0, 1, 2, 3].map(() => new AbortController());
    const sseBurst = await Promise.all(controllers.map((ac) => fetch(`${BASE}/events/users/me?network_id=${encodeURIComponent(alice.networkId)}`, {
      headers: { Authorization: `Bearer ${alice.token}` },
      signal: ac.signal,
    })));
    const okSse = sseBurst.filter((r) => r.status === 200);
    const deniedSse = sseBurst.filter((r) => r.status === 429);
    expect(okSse).toHaveLength(2);
    expect(deniedSse).toHaveLength(2);
    const denyBody = await deniedSse[0].json() as any;
    expect(denyBody).toMatchObject({ ok: false, error: "quota_exceeded", quota: "sse_connections", limit: 2, used: 2 });
    expect(getActiveNetworkSseCount(alice.networkId)).toBe(2);

    // Abort one active stream and verify slot is freed for a fresh connection
    const firstOkIdx = sseBurst.findIndex((r) => r.status === 200);
    controllers[firstOkIdx].abort();
    await okSse[0].body?.cancel().catch(() => {});
    for (let attempt = 0; attempt < 25 && getActiveNetworkSseCount(alice.networkId) >= 2; attempt++) {
      await Bun.sleep(20);
    }
    expect(getActiveNetworkSseCount(alice.networkId)).toBeLessThan(2);

    const acNext = new AbortController();
    const sseNext = await fetch(`${BASE}/events/users/me?network_id=${encodeURIComponent(alice.networkId)}`, {
      headers: { Authorization: `Bearer ${alice.token}` },
      signal: acNext.signal,
    });
    expect(sseNext.status).toBe(200);

    // Clean up all open SSE streams
    for (const ac of controllers) ac.abort();
    acNext.abort();
    await sseNext.body?.cancel().catch(() => {});
    await Promise.all(okSse.map((r) => r.body?.cancel().catch(() => {})));

    // 6. GET /api/auth/me includes live cloud_quota summary
    const me = await reqJson("GET", "/api/auth/me", { token: alice.token });
    expect(me.status).toBe(200);
    expect(me.json.cloud_quota).toMatchObject({
      tier: "free",
      frozen: false,
      freeze_reason: null,
      nodes_used: 2,
      nodes_limit: 2,
      tasks_today: 2,
      tasks_daily_limit: 2,
      storage_used_bytes: 120,
      storage_limit_bytes: 200,
      networks_limit: 1,
      sse_limit: 2,
    });
  });

  test("freeze blocks writes/tasks/uploads/SSE without leaking freeze_reason; admin endpoints enforce RBAC & zero PII", async () => {
    const admin = await registerUser("rbac_admin");
    const bob = await registerUser("rbac_bob");
    seedOnlineAgent(bob.networkId, "node_bob_1", "agent_bob", bob.userId);
    const adminNodeTok = await reqJson("POST", "/api/auth/node-token", {
      token: admin.token,
      body: { network_id: admin.networkId, node_name: "admin_agent", node_id: "node_adm_1" },
    });
    expect(adminNodeTok.status).toBe(200);

    process.env.COMMHUB_TENANT_QUOTAS_ENABLED = "1";
    const secretReason = "INTERNAL_ABUSE_CASE_7788_CONFIDENTIAL";

    // Non-admin / node token / query token / unauth are strictly rejected on /api/admin/cloud/*
    expect((await reqJson("GET", "/api/admin/cloud/metrics")).status).toBe(401);
    expect((await fetch(`${BASE}/api/admin/cloud/metrics?token=${encodeURIComponent(admin.token)}`)).status).toBe(401);
    expect((await reqJson("GET", "/api/admin/cloud/metrics", { token: bob.token })).status).toBe(403);
    expect((await reqJson("GET", "/api/admin/cloud/metrics", { token: adminNodeTok.json.token })).status).toBe(403);
    expect((await reqJson("POST", `/api/admin/cloud/networks/${bob.networkId}/freeze`, { token: bob.token, body: { reason: "x" } })).status).toBe(403);
    expect((await reqJson("POST", `/api/admin/cloud/networks/${bob.networkId}/tier-override`, { token: bob.token, body: { tier: "team" } })).status).toBe(403);

    // Admin freezes Bob's network with internal reason
    const frz = await reqJson("POST", `/api/admin/cloud/networks/${bob.networkId}/freeze`, {
      token: admin.token,
      body: { reason: secretReason },
    });
    expect(frz.status).toBe(200);
    expect(frz.headers.get("cache-control")).toBe("private, no-store");
    expect(frz.json.control.frozen).toBe(true);

    // Bob's hot paths return 403 network_frozen and NEVER leak secretReason
    const taskBlocked = await reqJson("POST", "/api/task", { token: bob.token, body: { alias: "agent_bob", task: "hi", network_id: bob.networkId } });
    const uploadBlocked = await uploadBlob(bob.token, bob.networkId, 16);
    const nodeBlocked = await reqJson("POST", "/api/auth/node-token", { token: bob.token, body: { network_id: bob.networkId, node_name: "new_bot", node_id: "node_bob_2" } });
    const sseBlocked = await reqJson("GET", `/events/users/me?network_id=${encodeURIComponent(bob.networkId)}`, { token: bob.token });
    for (const r of [taskBlocked, uploadBlocked, nodeBlocked, sseBlocked]) {
      expect(r.status).toBe(403);
      expect(r.json).toEqual({ ok: false, error: "network_frozen" });
      expect(r.text).not.toContain(secretReason);
    }

    // Bob's /api/auth/me shows frozen=true with freeze_reason=null (no internal reason leak)
    const bobMe = await reqJson("GET", "/api/auth/me", { token: bob.token });
    expect(bobMe.status).toBe(200);
    expect(bobMe.json.cloud_quota.frozen).toBe(true);
    expect(bobMe.json.cloud_quota.freeze_reason).toBeNull();
    expect(bobMe.text).not.toContain(secretReason);

    // Admin unfreezes -> Bob can dispatch tasks again
    const unfrz = await reqJson("POST", `/api/admin/cloud/networks/${bob.networkId}/unfreeze`, { token: admin.token });
    expect(unfrz.status).toBe(200);
    expect(unfrz.json.control.frozen).toBe(false);
    const taskOk = await reqJson("POST", "/api/task", { token: bob.token, body: { alias: "agent_bob", task: "after unfreeze", network_id: bob.networkId } });
    expect(taskOk.status).toBe(200);

    // Invalid tier / unknown network validation
    expect((await reqJson("POST", `/api/admin/cloud/networks/${bob.networkId}/tier-override`, { token: admin.token, body: { tier: "enterprise" } })).status).toBe(400);
    expect((await reqJson("POST", "/api/admin/cloud/networks/net_does_not_exist/freeze", { token: admin.token })).status).toBe(404);

    // Admin metrics snapshot: live totals + ZERO PII (no username, raw network_id, freeze_reason, or tokens)
    const metricsRes = await reqJson("GET", "/api/admin/cloud/metrics?top_n=5", { token: admin.token });
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get("cache-control")).toBe("private, no-store");
    expect(metricsRes.json.ok).toBe(true);
    expect(metricsRes.json.metrics.tasks_today_total).toBeGreaterThanOrEqual(1);
    expect(metricsRes.json.metrics.total_networks).toBeGreaterThanOrEqual(2);
    for (const forbidden of ["rbac_admin", "rbac_bob", bob.networkId, admin.networkId, secretReason, admin.token, bob.token]) {
      expect(metricsRes.text).not.toContain(forbidden);
    }
  });

  test("Blocker 1: SSE /events/network/:id, /events/:session, and legacy SSE paths enforce freeze, SSE quota, and release", async () => {
    const admin = await registerUser("leg_admin");
    const alice = await registerUser("leg_alice");
    seedOnlineAgent(alice.networkId, "node_leg_1", "agent_leg", alice.userId);
    const nodeTok = await reqJson("POST", "/api/auth/node-token", {
      token: alice.token,
      body: { network_id: alice.networkId, node_name: "agent_leg", node_id: "node_leg_1" },
    });
    expect(nodeTok.status).toBe(200);
    const masterTok = process.env.COMMHUB_AUTH_TOKEN || LEGACY_MASTER;

    process.env.COMMHUB_TENANT_QUOTAS_ENABLED = "1";
    process.env.COMMHUB_QUOTA_FREE_SSE = "1";

    // Freeze network -> /events/network/:id (utok_), /events/:session (ntok_ & utok_), and legacy helper all reject without leaking freeze_reason
    const secretReason = "LEGACY_FREEZE_SECRET_99";
    setTenantControl(db, { networkId: alice.networkId, frozen: true, freezeReason: secretReason, updatedBy: admin.userId });
    const obsFrozen = await reqJson("GET", `/events/network/${encodeURIComponent(alice.networkId)}`, { token: alice.token });
    const sessNodeFrozen = await reqJson("GET", "/events/agent_leg", { token: nodeTok.json.token });
    const sessUserFrozen = await reqJson("GET", `/events/agent_leg?network_id=${encodeURIComponent(alice.networkId)}`, { token: alice.token });
    for (const r of [obsFrozen, sessNodeFrozen, sessUserFrozen]) {
      expect(r.status).toBe(403);
      expect(r.json).toEqual({ ok: false, error: "network_frozen" });
      expect(r.text).not.toContain(secretReason);
    }
    // Legacy master token on /events/* is also blocked at requireAuth (401), and defense-in-depth resolver rejects frozen network without network_id
    expect((await reqJson("GET", `/events/network/${encodeURIComponent(alice.networkId)}`, { token: masterTok })).status).toBe(401);
    expect((await reqJson("GET", "/events/agent_leg", { token: masterTok })).status).toBe(401);
    expect(resolveLegacySseNetworkId(db, "agent_leg", null)).toEqual({ ok: false, body: { ok: false, error: "network_frozen" } });

    // Unfreeze -> resolver resolves owning network_id when omitted; /events/network/:id & /events/:session share 1-slot SSE cap and release on abort
    setTenantControl(db, { networkId: alice.networkId, frozen: false, updatedBy: admin.userId });
    expect(resolveLegacySseNetworkId(db, "agent_leg", null)).toEqual({ ok: true, networkId: alice.networkId });

    const ac1 = new AbortController();
    const obs1 = await fetch(`${BASE}/events/network/${encodeURIComponent(alice.networkId)}`, {
      headers: { Authorization: `Bearer ${alice.token}` },
      signal: ac1.signal,
    });
    expect(obs1.status).toBe(200);
    expect(getActiveNetworkSseCount(alice.networkId)).toBe(1);

    // 2nd observer stream & /events/:session stream both hit 429 quota_exceeded while slot is held
    const obs2 = await reqJson("GET", `/events/network/${encodeURIComponent(alice.networkId)}`, { token: alice.token });
    expect(obs2.status).toBe(429);
    expect(obs2.json).toMatchObject({ ok: false, error: "quota_exceeded", quota: "sse_connections", limit: 1, used: 1 });
    const sessBlocked = await reqJson("GET", "/events/agent_leg", { token: nodeTok.json.token });
    expect(sessBlocked.status).toBe(429);
    expect(sessBlocked.json).toMatchObject({ ok: false, error: "quota_exceeded", quota: "sse_connections" });

    // Abort observer stream -> slot freed -> /events/:session succeeds and reserves slot, then releases on abort
    ac1.abort();
    await obs1.body?.cancel().catch(() => {});
    for (let i = 0; i < 25 && getActiveNetworkSseCount(alice.networkId) > 0; i++) await Bun.sleep(20);
    expect(getActiveNetworkSseCount(alice.networkId)).toBe(0);

    const ac2 = new AbortController();
    const sess1 = await fetch(`${BASE}/events/agent_leg`, {
      headers: { Authorization: `Bearer ${nodeTok.json.token}` },
      signal: ac2.signal,
    });
    expect(sess1.status).toBe(200);
    expect(getActiveNetworkSseCount(alice.networkId)).toBe(1);

    const sess2 = await reqJson("GET", `/events/agent_leg?network_id=${encodeURIComponent(alice.networkId)}`, { token: alice.token });
    expect(sess2.status).toBe(429);

    ac2.abort();
    await sess1.body?.cancel().catch(() => {});
    for (let i = 0; i < 25 && getActiveNetworkSseCount(alice.networkId) > 0; i++) await Bun.sleep(20);
    expect(getActiveNetworkSseCount(alice.networkId)).toBe(0);
  });

  test("Blocker 2: external storage /api/uploads/presign reserves quota (no bypass, concurrent anti-oversell), repeated /complete is idempotent, and delta/cancel/expiry roll back cleanly", async () => {
    await registerUser("s3_admin");
    const alice = await registerUser("s3_alice");
    const saved = saveNetworkStorageConfig(alice.networkId, alice.userId, "s3_alice", {
      provider: "s3",
      enabled: true,
      bucket: "anet-quota-test-bucket",
      region: "us-east-1",
      access_key_id: "test_ak_id_6952",
      access_key_secret: "test_sk_val_6952",
    });
    expect(saved.ok).toBe(true);

    process.env.COMMHUB_TENANT_QUOTAS_ENABLED = "1";
    process.env.COMMHUB_QUOTA_FREE_STORAGE_BYTES = "250";

    // 1. Presign bypass blocked: repeated presign without calling complete immediately reserves quota
    const p1 = await reqJson("POST", "/api/uploads/presign", {
      token: alice.token,
      body: { network_id: alice.networkId, name: "a.bin", size: 120 },
    });
    const p2 = await reqJson("POST", "/api/uploads/presign", {
      token: alice.token,
      body: { network_id: alice.networkId, name: "b.bin", size: 120 },
    });
    const p3 = await reqJson("POST", "/api/uploads/presign", {
      token: alice.token,
      body: { network_id: alice.networkId, name: "c.bin", size: 120 },
    });
    expect(p1.status).toBe(200);
    expect(p1.json.mode).toBe("direct");
    expect(p2.status).toBe(200);
    expect(p2.json.mode).toBe("direct");
    expect(p3.status).toBe(403);
    expect(p3.json).toMatchObject({ ok: false, error: "quota_exceeded", quota: "storage_bytes", limit: 250, used: 240 });

    // 2. Concurrent & repeated /api/uploads/complete is strictly idempotent (never double-charges)
    const compBurst = await Promise.all([1, 2, 3].map(() => reqJson("POST", "/api/uploads/complete", {
      token: alice.token,
      body: { file_id: p1.json.file_id },
    })));
    for (const r of compBurst) expect(r.status).toBe(200);
    const compAgain = await reqJson("POST", "/api/uploads/complete", {
      token: alice.token,
      body: { file_id: p1.json.file_id },
    });
    expect(compAgain.status).toBe(200);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId).storage_used_bytes).toBe(240);
    expect(completeCalls).toBeGreaterThanOrEqual(1);

    // 3. Concurrent presign burst anti-oversell: limit=200, 4 concurrent presigns of 100 bytes -> exactly 2 succeed
    db.run("DELETE FROM tenant_storage_reservations");
    db.run("DELETE FROM tenant_usage_daily");
    process.env.COMMHUB_QUOTA_FREE_STORAGE_BYTES = "200";
    const burst = await Promise.all([1, 2, 3, 4].map((i) => reqJson("POST", "/api/uploads/presign", {
      token: alice.token,
      body: { network_id: alice.networkId, name: `par_${i}.bin`, size: 100 },
    })));
    expect(burst.filter((r) => r.status === 200)).toHaveLength(2);
    expect(burst.filter((r) => r.status === 403 && r.json?.quota === "storage_bytes")).toHaveLength(2);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId).storage_used_bytes).toBe(200);

    // 4. Delta reconciliation (smaller actual refunds diff, larger charges diff), cancel rollback, and expiry reclamation
    db.run("DELETE FROM tenant_storage_reservations");
    db.run("DELETE FROM tenant_usage_daily");
    const t0 = new Date("2026-12-28T12:00:00.000Z");
    const tLater = new Date("2026-12-28T12:05:00.000Z");
    expect(reserveStorageQuota(db, { fileId: "f_less", networkId: alice.networkId, bytes: 100, now: t0 }).ok).toBe(true);
    expect(settleStorageReservation(db, { fileId: "f_less", networkId: alice.networkId, actualBytes: 60, now: t0 })).toMatchObject({ ok: true, used: 60 });
    expect(settleStorageReservation(db, { fileId: "f_less", networkId: alice.networkId, actualBytes: 60, now: t0 })).toMatchObject({ ok: true, used: 60, idempotent: true });

    expect(reserveStorageQuota(db, { fileId: "f_more", networkId: alice.networkId, bytes: 50, now: t0 }).ok).toBe(true);
    expect(settleStorageReservation(db, { fileId: "f_more", networkId: alice.networkId, actualBytes: 80, now: t0 })).toMatchObject({ ok: true, used: 140 });

    expect(reserveStorageQuota(db, { fileId: "f_cancel", networkId: alice.networkId, bytes: 50, now: t0 }).ok).toBe(true);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId, { now: t0 }).storage_used_bytes).toBe(190);
    expect(releaseStorageReservation(db, { fileId: "f_cancel", status: "cancelled", now: t0 })).toBe(true);
    expect(releaseStorageReservation(db, { fileId: "f_cancel", status: "cancelled", now: t0 })).toBe(false);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId, { now: t0 }).storage_used_bytes).toBe(140);

    expect(reserveStorageQuota(db, { fileId: "f_exp", networkId: alice.networkId, bytes: 60, ttlMs: 10_000, now: t0 }).ok).toBe(true);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId, { now: t0 }).storage_used_bytes).toBe(200);
    // After expiry, reservation is automatically reclaimed and refunded (never negative)
    expect(releaseExpiredStorageReservations(db, { networkId: alice.networkId, now: tLater })).toBe(1);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId, { now: tLater }).storage_used_bytes).toBe(140);
    refundStorageQuota(db, { networkId: alice.networkId, bytes: 99999, now: tLater });
    expect(getNetworkCloudQuotaSummary(db, alice.networkId, { now: tLater }).storage_used_bytes).toBe(0);
  });

  test("Blocker 3: REST /api/task failure, MCP send_task failure, and local /api/upload disk-write failure roll back quota cleanly", async () => {
    await registerUser("tx_admin");
    const alice = await registerUser("tx_alice");
    seedOnlineAgent(alice.networkId, "node_tx_1", "agent_tx", alice.userId);
    const nodeTokRes = await reqJson("POST", "/api/auth/node-token", {
      token: alice.token,
      body: { network_id: alice.networkId, node_name: "sender_tx", node_id: "node_tx_sender" },
    });
    expect(nodeTokRes.status).toBe(200);

    process.env.COMMHUB_TENANT_QUOTAS_ENABLED = "1";
    process.env.COMMHUB_QUOTA_FREE_TASKS_DAILY = "1";
    process.env.COMMHUB_QUOTA_FREE_STORAGE_BYTES = "100";

    // 1. REST POST /api/task DB write failure inside transaction rolls back daily task quota
    db.exec(`
      CREATE TRIGGER test_fail_task_insert BEFORE INSERT ON tasks
      BEGIN SELECT RAISE(ABORT, 'simulated_task_write_fail'); END;
    `);
    const restFail = await reqJson("POST", "/api/task", {
      token: alice.token,
      body: { alias: "agent_tx", task: "must fail", network_id: alice.networkId },
    });
    expect(restFail.status).toBe(500);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId).tasks_today).toBe(0);

    // 2. MCP send_task DB write failure inside transaction rolls back daily task quota
    const mcpCall = async (taskText: string) => {
      const res = await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${nodeTokRes.json.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "send_task",
            arguments: { alias: "agent_tx", task: taskText, from_session: "sender_tx" },
          },
        }),
      });
      return { status: res.status, text: await res.text() };
    };
    const mcpFail = await mcpCall("mcp must fail");
    expect(mcpFail.text).toContain("simulated_task_write_fail");
    expect(getNetworkCloudQuotaSummary(db, alice.networkId).tasks_today).toBe(0);

    // Drop trigger -> normal dispatch now succeeds using the intact 1/1 quota slot
    db.exec("DROP TRIGGER test_fail_task_insert");
    const restOk = await reqJson("POST", "/api/task", {
      token: alice.token,
      body: { alias: "agent_tx", task: "now succeeds", network_id: alice.networkId },
    });
    expect(restOk.status).toBe(200);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId).tasks_today).toBe(1);

    // 3. Replacement race (sent=false -> 409 queue_changed) does not consume extra quota
    process.env.COMMHUB_QUOTA_FREE_TASKS_DAILY = "5";
    const taskId = restOk.json.id ?? restOk.json.task_id;
    db.run("UPDATE tasks SET status = 'completed' WHERE task_id = ?1", taskId);
    const raceRes = await reqJson("POST", `/api/tasks/${encodeURIComponent(taskId)}/queue/retry`, {
      token: alice.token,
      body: { alias: "agent_tx", task: "stale retry", network_id: alice.networkId },
    });
    expect([404, 409]).toContain(raceRes.status);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId).tasks_today).toBe(1);

    // 4. Local POST /api/upload disk-write failure symmetrically refunds storage quota (never negative)
    const prevUploadsDir = process.env.COMMHUB_UPLOADS_DIR;
    const tmpDir = mkdtempSync(join(tmpdir(), "anet-quota-fail-"));
    const blockingFile = join(tmpDir, "not-a-dir");
    writeFileSync(blockingFile, "block mkdirSync");
    try {
      process.env.COMMHUB_UPLOADS_DIR = blockingFile;
      const failUp = await uploadBlob(alice.token, alice.networkId, 80, "fail.txt");
      expect(failUp.status).toBe(500);
      expect(getNetworkCloudQuotaSummary(db, alice.networkId).storage_used_bytes).toBe(0);
    } finally {
      if (prevUploadsDir === undefined) delete process.env.COMMHUB_UPLOADS_DIR;
      else process.env.COMMHUB_UPLOADS_DIR = prevUploadsDir;
      rmSync(tmpDir, { recursive: true, force: true });
    }
    // Subsequent real upload of 80 bytes succeeds with the refunded quota
    const okUp = await uploadBlob(alice.token, alice.networkId, 80, "ok.txt");
    expect(okUp.status).toBe(200);
    expect(getNetworkCloudQuotaSummary(db, alice.networkId).storage_used_bytes).toBe(80);
  });

  test("SQLite/PG dual-stack SQL translation check for quota and metrics queries", () => {
    expect(sqliteToPostgres(TENANT_QUOTA_SCHEMA_DDL)).toContain("BIGINT");
    for (const [k, sql] of [...Object.entries(TENANT_QUOTA_SQL), ...Object.entries(TENANT_METRICS_SQL)]) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, k).toBeGreaterThan(0);
      expect(pg, k).not.toMatch(/\?\d+/);
      expect(pg, k).not.toContain("julianday");
      expect(pg, k).not.toContain("json_extract");
      expect(pg, k).not.toContain("datetime(");
    }
  });
});
