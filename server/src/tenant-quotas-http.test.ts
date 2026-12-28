// #6952 (parent #6927 / #6925, Track 2 PR3) — HTTP E2E integration tests for
// runtime 5-dim cloud tenant quotas, network freeze guards, GET /api/auth/me cloud_quota,
// /api/admin/cloud/* RBAC & zero-PII metrics, concurrent anti-oversell, and #95323 hardening.
import "./require-explicit-test-db";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { db } from "./db.js";
import { sqliteToPostgres, type DbAdapter } from "./db-adapter.js";
import { getActiveNetworkSseCount } from "./push.js";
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
  getTierQuotaLimits,
  setTenantControl,
} from "./tenant-quotas.js";
import { cloudTenantRateMonitor } from "./tenant-rest.js";

const STRONG_PW = "CloudQuotaPassw0rd!9";
let hub: ReturnType<typeof Bun.serve> | null = null;
let BASE = "";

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
  for (const tbl of [
    "tenant_usage_daily",
    "tenant_controls",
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
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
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
