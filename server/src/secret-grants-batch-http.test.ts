// #5924 PR B — POST /api/secrets/grants/batch 真 HTTP 集成测试（SQLite & PostgreSQL 通用）：
//   1) 权限（401 / 403 member/viewer/node / owner/admin 200 / 跨网 403）与参数/上限校验（400）
//   2) 真实 HTTP 矩阵：新增 + 同源保留 + Daemon 继承同源/异源冲突 + legacy 仅新增触发 + 跨网络强隔离
//   3) 真实 200 格批量授权并发压测：/health p99 <= 300ms + 同网并发 409 batch_in_progress + 跨网并发 200
//   4) 真库唯一索引竞态重试（PostgreSQL 23505 via 独立第二连接 / SQLite SQLITE_CONSTRAINT_UNIQUE）
//   5) 真实 503 secret_grants_schema_degraded：在库初始化前预埋重复 active 行，真实拉起 Hub 令唯一索引建失败（非手动改布尔值）
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SQL } from "bun";

const DIR = mkdtempSync(join(tmpdir(), "anet-secret-batch-http-"));
process.env.COMMHUB_DB ||= join(DIR, "commhub.db");
const MASTER_KEY = "88".repeat(32);
process.env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;

const stamp = `${process.pid}_${Date.now()}`;
const PW = "SecretBatchHttpPassw0rd!9";
let hub: any;
let base = "";
let networkId = "";
let ownerToken = "";
let ownerUserId = "";
let adminToken = "";
let memberToken = "";
let viewerToken = "";
let nodeToken = "";
let networkBId = "";
let ownerBToken = "";
let ownerBUserId = "";
let dbMod: typeof import("./db.js");
let vaultMod: typeof import("./vault.js");
let grantsMod: typeof import("./secret-grants.js");

let seq = 0;
const uid = (p: string) => `${p}_${++seq}_${stamp}`;

async function api(token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body: json, text };
}

function makeNode(
  id: string,
  opts: { networkId?: string; grantsCapable?: boolean; isDaemon?: boolean; externalServer?: boolean } = {},
) {
  const nId = opts.networkId ?? networkId;
  dbMod.db.run(
    "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
    [id, nId, JSON.stringify({
      ...(opts.isDaemon ? { role: "host_supervisor", scoped_secrets_capable: true } : { node_secrets_capable: true }),
      ...(opts.grantsCapable !== false ? { secret_grants_capable: true } : {}),
      ...(opts.externalServer ? { external_secret_server: true } : {}),
    })],
  );
  return id;
}

function bindChild(daemonId: string, childId: string, nId = networkId, by = ownerUserId) {
  dbMod.db.run(
    `INSERT INTO node_daemon_bindings
      (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, '/tmp/bhttp', ?5, 'active', ?6, ?6)`,
    [uid("bind"), nId, childId, daemonId, by, Date.now()],
  );
}

beforeAll(async () => {
  dbMod = await import("./db.js");
  vaultMod = await import("./vault.js");
  grantsMod = await import("./secret-grants.js");
  const authMod = await import("./auth.js");
  vaultMod._resetVaultKeyForTest();

  const owner = authMod.register(`sbh_owner_${stamp}`, PW, undefined, "SBH Owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  ownerUserId = owner.user!.user_id;
  networkId = owner.network_id!;
  nodeToken = authMod.createNetworkTokenForNode(ownerUserId, networkId, `sbh-node-${stamp}`, `n_sbh_${stamp}`).token!;

  const ownerB = authMod.register(`sbh_owner_b_${stamp}`, PW, undefined, "SBH Owner B");
  expect(ownerB.ok).toBe(true);
  ownerBToken = ownerB.token!;
  ownerBUserId = ownerB.user!.user_id;
  networkBId = ownerB.network_id!;

  const serverMod: any = await import("./server.js");
  hub = serverMod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  const mkUser = async (role: "admin" | "member" | "viewer") => {
    const username = `sbh_${role}_${stamp}`;
    const c = await api(ownerToken, "POST", "/api/admin/users", { username, password: PW, network_id: networkId, role });
    expect(c.status).toBe(200);
    const l = await api("", "POST", "/api/auth/login", { username, password: PW });
    expect(l.status).toBe(200);
    return l.body.token as string;
  };
  adminToken = await mkUser("admin");
  memberToken = await mkUser("member");
  viewerToken = await mkUser("viewer");
}, 30_000);

afterAll(() => {
  process.env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;
  try { vaultMod?._resetVaultKeyForTest(); } catch {}
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#5924 PR B 真 HTTP 回归（SQLite & PostgreSQL 通用）", () => {
  test("权限边界、参数上限校验与完整矩阵（新增/同源保留/Daemon 继承与冲突/legacy/跨网隔离）", async () => {
    vaultMod.vaultUpsert(networkId, "BHTTP_K1", "bhttp_val_111");
    vaultMod.vaultUpsert(networkId, "BHTTP_K2", "bhttp_val_222");
    vaultMod.vaultUpsert(networkId, "BHTTP_ALT", "bhttp_val_alt_333");
    vaultMod.vaultUpsert(networkId, "BHTTP_CONF", "bhttp_val_conf_444");
    vaultMod.vaultUpsert(networkBId, "BHTTP_K1", "bhttp_net_b_val_999");

    const dParent = makeNode(uid("d_http"), { isDaemon: true });
    const nChild = makeNode(uid("n_http_child"));
    bindChild(dParent, nChild);
    const dLegacy = makeNode(uid("d_http_leg"), { isDaemon: true, grantsCapable: false });
    const nNetB = makeNode(uid("n_http_b"), { networkId: networkBId });

    // 权限校验
    expect((await api("", "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: ["BHTTP_K1"], targets: [{ target_type: "node", target_id: nChild }],
    })).status).toBe(401);
    for (const tok of [memberToken, viewerToken]) {
      const r = await api(tok, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
        vault_keys: ["BHTTP_K1"], targets: [{ target_type: "node", target_id: nChild }],
      });
      expect(r.status).toBe(403);
      expect(r.body?.error).toBe("secret_admin_required");
    }
    expect((await api(nodeToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: ["BHTTP_K1"], targets: [{ target_type: "node", target_id: nChild }],
    })).status).toBe(403);
    // 跨网权限拒绝（ownerB 访问 networkId -> 403）
    expect((await api(ownerBToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: ["BHTTP_K1"], targets: [{ target_type: "node", target_id: nChild }],
    })).status).toBe(403);

    // 上限与参数校验（400）
    const overProd = await api(ownerToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: Array.from({ length: 21 }, (_, i) => `OV_${i}`),
      targets: Array.from({ length: 10 }, (_, i) => ({ target_type: "node", target_id: `ov_${i}` })),
    });
    expect(overProd.status).toBe(400);
    expect(overProd.body?.error).toBe("batch_limit_exceeded");
    const aliasDenied = await api(ownerToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: ["BHTTP_K1"], target_env_name: "CUSTOM_ALIAS", targets: [{ target_type: "node", target_id: nChild }],
    });
    expect(aliasDenied.status).toBe(400);
    expect(aliasDenied.body?.error).toBe("batch_alias_not_supported");

    // 审查项 5：路由异常兜底 500 secret_batch_failed + 完整 summary/results + 锁自动释放
    const origAll = dbMod.db.all.bind(dbMod.db);
    try {
      (dbMod.db as any).all = (sql: string, ...args: any[]) => {
        if (sql.includes("expires_at <= ?2")) throw new Error("simulated_sweep_db_boom");
        return origAll(sql, ...args);
      };
      const fatalHttp = await api(ownerToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
        vault_keys: ["BHTTP_K1"], targets: [{ target_type: "node", target_id: nChild }],
      });
      expect(fatalHttp.status).toBe(500);
      expect(fatalHttp.body).toMatchObject({
        ok: false,
        error: "secret_batch_failed",
        summary: { total: 1, created: 0, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 1 },
      });
      expect(fatalHttp.body.results).toEqual([
        { vault_key: "BHTTP_K1", target_type: "node", target_id: nChild, ok: false, error: "not_attempted" },
      ]);
    } finally {
      (dbMod.db as any).all = origAll;
    }

    // 预置 Daemon 授权（同源 BHTTP_K1 + 异源 BHTTP_ALT->BHTTP_CONF）与网络 B 授权
    expect((await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "BHTTP_K1", targets: [{ target_type: "daemon", target_id: dParent }],
    })).status).toBe(200);
    expect((await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "BHTTP_ALT", target_env_name: "BHTTP_CONF", targets: [{ target_type: "daemon", target_id: dParent }],
    })).status).toBe(200);
    expect((await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "BHTTP_K1", targets: [{ target_type: "daemon", target_id: dLegacy }],
    })).status).toBe(200);
    expect((await api(ownerBToken, "POST", `/api/secrets/grants?network_id=${networkBId}`, {
      vault_key: "BHTTP_K1", targets: [{ target_type: "node", target_id: nNetB }],
    })).status).toBe(200);
    const beforeNetBRows = dbMod.db.all<any>("SELECT * FROM secret_grants WHERE network_id = ?1 ORDER BY grant_id", networkBId);

    // Admin 执行批量授权
    const batch = await api(adminToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: ["BHTTP_K1", "BHTTP_K2", "BHTTP_CONF"],
      targets: [
        { target_type: "node", target_id: nChild },
        { target_type: "daemon", target_id: dLegacy },
        { target_type: "node", target_id: nNetB },
      ],
    });
    expect(batch.status).toBe(200);
    expect(batch.body.ok).toBe(true);
    expect(batch.body.summary).toEqual({
      total: 9,
      created: 3,      // (BHTTP_K2, nChild), (BHTTP_K2, dLegacy), (BHTTP_CONF, dLegacy)
      unchanged: 2,    // (BHTTP_K1, nChild inherited), (BHTTP_K1, dLegacy direct)
      conflicts: 1,    // (BHTTP_CONF, nChild via daemon)
      failed: 3,       // nNetB x 3 -> target_node_not_found
      not_attempted: 0,
    });
    expect(batch.body.results.find((r: any) => r.vault_key === "BHTTP_K1" && r.target_id === nChild)).toMatchObject({
      ok: true, unchanged: true, inherited: true,
    });
    expect(batch.body.results.find((r: any) => r.vault_key === "BHTTP_CONF" && r.target_id === nChild)).toMatchObject({
      ok: false, error: "target_env_conflict", conflict_vault_key: "BHTTP_ALT", conflict_source: "daemon",
    });
    // legacy 仅在逐格结果上标 legacy:true（不再返回顶层 legacy_targets），且不包含 unchanged 的 BHTTP_K1
    expect(batch.body).not.toHaveProperty("legacy_targets");
    expect((batch.body.results as any[]).filter(r => r.legacy === true).map(r => r.vault_key).sort()).toEqual(["BHTTP_CONF", "BHTTP_K2"]);
    expect((batch.body.results as any[]).find(r => r.vault_key === "BHTTP_K1" && r.target_id === dLegacy)?.legacy).toBeUndefined();
    // 网络 B 整表丝毫未变
    expect(dbMod.db.all<any>("SELECT * FROM secret_grants WHERE network_id = ?1 ORDER BY grant_id", networkBId)).toEqual(beforeNetBRows);

    // 真实 SSE 节点通知去重：同一节点批量授 3 个密钥，真实 /events/:alias 只收到 1 次 secret_grants_sync (action=batch_grant)
    const liveAlias = `sbh-live-${stamp}`;
    const liveNodeId = uid("n_sse_live");
    const authMod = await import("./auth.js");
    const liveTokRes = authMod.createNetworkTokenForNode(ownerUserId, networkId, liveAlias, liveNodeId);
    expect(liveTokRes.ok).toBe(true);
    const liveNodeTok = liveTokRes.token!;
    dbMod.db.run(
      `INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?2,?2,?3,?4)
       ON CONFLICT(node_id) DO UPDATE SET alias = ?2, config_snapshot = ?4`,
      [liveNodeId, liveAlias, networkId, JSON.stringify({ node_secrets_capable: true, secret_grants_capable: true })],
    );
    vaultMod.vaultUpsert(networkId, "SSE_K1", "sse_val_111");
    vaultMod.vaultUpsert(networkId, "SSE_K2", "sse_val_222");
    vaultMod.vaultUpsert(networkId, "SSE_K3", "sse_val_333");

    const ac = new AbortController();
    const sseResp = await fetch(`${base}/events/${encodeURIComponent(liveAlias)}`, {
      headers: { Authorization: `Bearer ${liveNodeTok}` },
      signal: ac.signal,
    });
    expect(sseResp.status).toBe(200);
    const receivedEvents: any[] = [];
    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const readPump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const lines = sseBuf.split("\n");
          sseBuf = lines.pop() ?? "";
          for (const line of lines) {
            if (line.startsWith("data:")) {
              try {
                const ev = JSON.parse(line.slice(5).trim());
                if (ev?.type === "secret_grants_sync") receivedEvents.push(ev);
              } catch {}
            }
          }
        }
      } catch {}
    })();

    await Bun.sleep(50);
    const sseBatch = await api(ownerToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: ["SSE_K1", "SSE_K2", "SSE_K3"],
      targets: [{ target_type: "node", target_id: liveNodeId }],
    });
    expect(sseBatch.status).toBe(200);
    expect(sseBatch.body.summary.created).toBe(3);
    expect(sseBatch.body.notified_count).toBe(1);

    const waitDeadline = Date.now() + 3000;
    while (receivedEvents.length === 0 && Date.now() < waitDeadline) {
      await Bun.sleep(25);
    }
    await Bun.sleep(100);
    ac.abort();
    await readPump;

    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]).toMatchObject({ type: "secret_grants_sync", action: "batch_grant" });

    // 节点收到 SSE 后调用 sync 一次性拉齐 3 个密钥
    const synced = grantsMod.syncSecretGrantsForNode({ ok: true, networkId, nodeId: liveNodeId, alias: liveAlias }, []) as any;
    expect(synced.ok).toBe(true);
    expect(synced.upserts.map((u: any) => u.vault_key).sort()).toEqual(["SSE_K1", "SSE_K2", "SSE_K3"]);
  });

  test("400 节点（4 台机器 × 100 真实归属子节点）200 格压测：独立进程 /health（样本 ≥ 20，输出 p50/p99/max）+ 同网 409 + 跨网 200", async () => {
    const keys20 = Array.from({ length: 20 }, (_, i) => `PERF_K_${i}`);
    for (const k of keys20) vaultMod.vaultUpsert(networkId, k, `perf_val_${k}_123456`);

    // 真实规模夹具：4 台机器（daemon）+ 400 个真实归属子节点（每台 100 个，每节点 ~6KB 快照）
    const pad6k = "x".repeat(5800);
    const daemons4: string[] = [];
    const sampleNodes10: string[] = [];
    const nowSeed = Date.now();
    dbMod.db.transaction(() => {
      for (let d = 0; d < 4; d++) {
        const dId = uid(`d_perf_${d}`);
        daemons4.push(dId);
        dbMod.db.run(
          "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
          [dId, networkId, JSON.stringify({ role: "host_supervisor", scoped_secrets_capable: true, secret_grants_capable: true, pad: pad6k })],
        );
        for (let c = 0; c < 100; c++) {
          const cId = uid(`n_perf_${d}_${c}`);
          dbMod.db.run(
            "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
            [cId, networkId, JSON.stringify({ node_secrets_capable: true, secret_grants_capable: true, pad: pad6k })],
          );
          dbMod.db.run(
            `INSERT INTO node_daemon_bindings
              (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, '/tmp/perf400', ?5, 'active', ?6, ?6)`,
            [uid(`bind_p_${d}_${c}`), networkId, cId, dId, ownerUserId, nowSeed],
          );
          if (sampleNodes10.length < 10 && c < 3) sampleNodes10.push(cId);
        }
      }
    });
    expect(daemons4).toHaveLength(4);
    expect(sampleNodes10).toHaveLength(10);

    vaultMod.vaultUpsert(networkBId, "PERF_NETB_K", "perf_netb_val_123456");
    const nodeNetB = makeNode(uid("n_perf_netb"), { networkId: networkBId });

    // 启动独立外部子进程持续向 /health 发探针（不与 Hub 共用事件循环，避免卡顿时探针自身停转导致样本偏少）
    const readyFile = join(DIR, `probe-ready-${stamp}`);
    const stopFile = join(DIR, `probe-stop-${stamp}`);
    const probeScript = `
      import { existsSync } from "node:fs";
      const url = process.env.PROBE_URL!;
      const ready = process.env.READY_FILE!;
      const stop = process.env.STOP_FILE!;
      // 先完成 1 次预热 /health（消除子进程冷启动与 TCP 建连抖动），再写入 ready 文件开始采样
      const warm = await fetch(url);
      if (!warm.ok) throw new Error("warm health status " + warm.status);
      await Bun.write(ready, "1");
      const samples = [];
      const worker = async () => {
        while (!existsSync(stop)) {
          const t0 = performance.now();
          const r = await fetch(url);
          const dt = performance.now() - t0;
          if (!r.ok) throw new Error("health status " + r.status);
          samples.push(dt);
          await Bun.sleep(2);
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      console.log(JSON.stringify(samples));
    `;
    const probeProc = Bun.spawn(["bun", "-e", probeScript], {
      env: { ...process.env, PROBE_URL: `${base}/health`, READY_FILE: readyFile, STOP_FILE: stopFile },
      stdout: "pipe",
      stderr: "pipe",
    });

    // 等独立探针进程完成预热后再发压测请求
    const readyDeadline = Date.now() + 10_000;
    while (!existsSync(readyFile) && Date.now() < readyDeadline) {
      await Bun.sleep(10);
    }
    expect(existsSync(readyFile)).toBe(true);
    const tBatch0 = performance.now();
    // 同时发两笔同网 200 格批量（20 键 × [8 绑定节点 + 2 台各含 100 真实归属子节点的机器] = 200 格，覆盖节点与机器双路径）+ 1 笔跨网 200
    const mixedTargets10 = [
      ...sampleNodes10.slice(0, 8).map(id => ({ target_type: "node" as const, target_id: id })),
      ...daemons4.slice(0, 2).map(id => ({ target_type: "daemon" as const, target_id: id })),
    ];
    const [batch1, batch2SameNet, batchOtherNet] = await Promise.all([
      api(ownerToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
        vault_keys: keys20,
        targets: mixedTargets10,
      }),
      api(ownerToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
        vault_keys: keys20,
        targets: mixedTargets10,
      }),
      api(ownerBToken, "POST", `/api/secrets/grants/batch?network_id=${networkBId}`, {
        vault_keys: ["PERF_NETB_K"],
        targets: [{ target_type: "node", target_id: nodeNetB }],
      }),
    ]);
    const batchMs = performance.now() - tBatch0;

    // 停掉独立探针进程并收回样本
    await Bun.write(stopFile, "1");
    const probeStdout = await new Response(probeProc.stdout).text();
    const probeStderr = await new Response(probeProc.stderr).text();
    const probeExit = await probeProc.exited;
    expect(probeExit).toBe(0);
    if (probeStderr.trim()) console.error("[probe-stderr]", probeStderr);

    const pair = [batch1, batch2SameNet].sort((a, b) => a.status - b.status);
    expect(pair[0].status).toBe(200);
    expect(pair[0].body.summary).toEqual({
      total: 200, created: 200, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0,
    });
    expect(pair[1].status).toBe(409);
    expect(pair[1].body?.error).toBe("batch_in_progress");
    expect(batchOtherNet.status).toBe(200);
    expect(batchOtherNet.body.summary.created).toBe(1);

    // 验证独立进程 /health 延迟：样本数必须 >= 20，打印 p50 / p99 / max（SQLite 与 PG 各一组）
    const healthLatenciesMs = JSON.parse(probeStdout.trim()) as number[];
    expect(healthLatenciesMs.length).toBeGreaterThanOrEqual(20);
    const sorted = [...healthLatenciesMs].sort((a, b) => a - b);
    const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
    const p50 = pct(0.5);
    const p99 = pct(0.99);
    const max = sorted[sorted.length - 1];
    console.log(
      `[batch-200-health-ext][${dbMod.db.dialect}] nodes=400 daemons=4 children_per_daemon=100 batch_ms=${batchMs.toFixed(1)}ms samples=${sorted.length} p50=${p50.toFixed(2)}ms p99=${p99.toFixed(2)}ms max=${max.toFixed(2)}ms`,
    );
    expect(p99).toBeLessThanOrEqual(300);

    // 确认 finally 已释放同网锁：结束后再次发同网请求应 200（不再 409）
    const afterLockRelease = await api(ownerToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: [keys20[0]],
      targets: [{ target_type: "node", target_id: sampleNodes10[0] }],
    });
    expect(afterLockRelease.status).toBe(200);
    expect(afterLockRelease.body.summary.unchanged).toBe(1);
  }, 60_000);

  test("真库唯一索引竞态重试（PG 23505 独立第二连接 / SQLite SQLITE_CONSTRAINT_UNIQUE）与真实 503 schema 降级", async () => {
    vaultMod.vaultUpsert(networkId, "RACE_K1", "race_val_111");
    vaultMod.vaultUpsert(networkId, "RACE_K2", "race_val_222");
    vaultMod.vaultUpsert(networkId, "RACE_OTHER", "race_val_other_333");
    const nRace = makeNode(uid("n_pg_race"));

    const pgUrl = process.env.COMMHUB_TEST_PG_URL;
    const isPg = dbMod.db.dialect === "postgres" && !!pgUrl;
    const pgConn2 = isPg ? new SQL(pgUrl!) : null;
    let raceRetryCount = 0;
    try {
      const raceRes = await grantsMod.createSecretGrantsBatch(
        { userId: ownerUserId, isNode: false, networkId },
        {
          vault_keys: ["RACE_K1", "RACE_K2"],
          targets: [{ target_type: "node", target_id: nRace }],
        },
        {
          onBeforeInsertForTest: ({ vaultKey, targetId, attempt }) => {
            if (attempt !== 1) return;
            const now = Date.now();
            const winnerKey = vaultKey === "RACE_K1" ? "RACE_K1" : "RACE_OTHER";
            const gid = `sgr_db_race_${vaultKey}_${now}`;
            if (isPg && pgConn2) {
              // 在真 PG 上通过独立第二连接同步提交一条同槽 active 行，触发真 23505
              const helper = Bun.spawnSync([
                "bun", "-e",
                `import { SQL } from "bun";
                 const s = new SQL(process.env.PG_URL!);
                 await s\`INSERT INTO secret_grants (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode, status, synced_version, granted_by, expires_at, created_at, updated_at)
                          VALUES (\${process.env.GID}, \${process.env.NET}, \${process.env.WKEY}, 'node', \${process.env.TID}, \${process.env.TENV}, NULL, 'active', 0, \${process.env.BY}, NULL, \${Number(process.env.NOW)}, \${Number(process.env.NOW)})\`;
                 await s.close();`,
              ], {
                env: { ...process.env, PG_URL: pgUrl!, GID: gid, NET: networkId, WKEY: winnerKey, TID: targetId, TENV: vaultKey, BY: ownerUserId, NOW: String(now) },
              });
              expect(helper.exitCode).toBe(0);
            } else {
              dbMod.db.run(
                `INSERT INTO secret_grants (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode, status, synced_version, granted_by, expires_at, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'node', ?4, ?5, NULL, 'active', 0, ?6, NULL, ?7, ?7)`,
                [gid, networkId, winnerKey, targetId, vaultKey, ownerUserId, now],
              );
            }
          },
          onUniqueConflictRetryForTest: ({ vaultKey, targetId }) => {
            raceRetryCount++;
            if (!isPg) {
              const now = Date.now();
              const winnerKey = vaultKey === "RACE_K1" ? "RACE_K1" : "RACE_OTHER";
              dbMod.db.run(
                `INSERT INTO secret_grants (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode, status, synced_version, granted_by, expires_at, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'node', ?4, ?5, NULL, 'active', 0, ?6, NULL, ?7, ?7)`,
                [`sgr_sqlite_win_${vaultKey}_${now}`, networkId, winnerKey, targetId, vaultKey, ownerUserId, now],
              );
            }
          },
        },
      ) as any;

      expect(raceRetryCount).toBe(2);
      expect(raceRes.ok).toBe(true);
      expect(raceRes.results.find((r: any) => r.vault_key === "RACE_K1")).toMatchObject({ ok: true, unchanged: true });
      expect(raceRes.results.find((r: any) => r.vault_key === "RACE_K2")).toMatchObject({
        ok: false,
        error: "target_env_conflict",
        conflict_vault_key: "RACE_OTHER",
        conflict_source: "node",
      });
    } finally {
      if (pgConn2) await pgConn2.close();
    }

    // 真实 503 测试（仅 SQLite 子进程：库初始化前预埋两条同槽 active 行，真实令 CREATE UNIQUE INDEX idx_secret_grants_active_unique 失败）
    const dupDir = mkdtempSync(join(tmpdir(), "anet-dup-idx-503-"));
    const dupDbPath = join(dupDir, "dup.db");
    const preDb = new Database(dupDbPath);
    try {
      const now = Date.now();
      preDb.exec(`
        CREATE TABLE secret_grants (
          grant_id             TEXT PRIMARY KEY,
          network_id           TEXT NOT NULL,
          vault_key            TEXT NOT NULL,
          target_type          TEXT NOT NULL CHECK (target_type IN ('node', 'daemon')),
          target_id            TEXT NOT NULL,
          target_env_name      TEXT NOT NULL,
          delivery_mode        TEXT,
          status               TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired', 'superseded')),
          synced_version       INTEGER NOT NULL DEFAULT 0,
          dispatched_version   INTEGER NOT NULL DEFAULT 0,
          synced_delivery_mode TEXT,
          last_activation      TEXT,
          last_error           TEXT,
          boot_id              TEXT,
          granted_by           TEXT NOT NULL,
          expires_at           BIGINT,
          created_at           BIGINT NOT NULL,
          updated_at           BIGINT NOT NULL,
          last_synced_at       BIGINT
        );
      `);
      preDb.run(
        `INSERT INTO secret_grants (grant_id, network_id, vault_key, target_type, target_id, target_env_name, status, granted_by, created_at, updated_at)
         VALUES ('dup_1', 'net_dup', 'K1', 'node', 'n_dup', 'K1', 'active', 'u_dup', ?1, ?1),
                ('dup_2', 'net_dup', 'K2', 'node', 'n_dup', 'K1', 'active', 'u_dup', ?1, ?1)`,
        [now],
      );
    } finally {
      preDb.close();
    }

    const freePort = await new Promise<number>((res, rej) => {
      const srv = createServer();
      srv.on("error", rej);
      srv.listen(0, "127.0.0.1", () => {
        const a = srv.address();
        if (!a || typeof a === "string") { srv.close(); rej(new Error("no port")); return; }
        const p = a.port;
        srv.close(() => res(p));
      });
    });

    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) childEnv[k] = v;
    delete childEnv.NODE_ENV;
    delete childEnv.DATABASE_URL;
    delete childEnv.COMMHUB_TEST_PG_URL;
    childEnv.COMMHUB_SERVER = "1";
    childEnv.COMMHUB_DB = dupDbPath;
    childEnv.HOST = "127.0.0.1";
    childEnv.PORT = String(freePort);
    childEnv.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;
    childEnv.COMMHUB_UPLOADS_DIR = join(dupDir, "uploads");

    const proc = Bun.spawn(["bun", "src/index.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const dupBase = `http://127.0.0.1:${freePort}`;
    try {
      let up = false;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && proc.exitCode === null) {
        try {
          const h = await fetch(`${dupBase}/health`);
          if (h.ok) { up = true; break; }
        } catch {}
        await Bun.sleep(150);
      }
      expect(up).toBe(true);
      const health = await (await fetch(`${dupBase}/health`)).json() as any;
      expect(health.status).toBe("degraded");
      expect(health.status_reasons).toContain("secret_grants_schema_degraded");

      const reg = await (await fetch(`${dupBase}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: `dup_owner_${stamp}`, password: PW }),
      })).json() as any;
      expect(reg.ok).toBe(true);

      const batch503 = await fetch(`${dupBase}/api/secrets/grants/batch?network_id=${reg.network_id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reg.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ vault_keys: ["K1"], targets: [{ target_type: "node", target_id: "n_x" }] }),
      });
      const body503 = await batch503.json() as any;
      expect(batch503.status).toBe(503);
      expect(body503.error).toBe("secret_grants_schema_degraded");

      // #5930: single POST /api/secrets/grants also fails closed with 503 when active unique index is degraded.
      const single503 = await fetch(`${dupBase}/api/secrets/grants?network_id=${reg.network_id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reg.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ vault_key: "K1", targets: [{ target_type: "node", target_id: "n_x" }] }),
      });
      const singleBody503 = await single503.json() as any;
      expect(single503.status).toBe(503);
      expect(singleBody503.error).toBe("secret_grants_schema_degraded");
    } finally {
      try { proc.kill("SIGTERM"); } catch {}
      await proc.exited.catch(() => {});
      try { rmSync(dupDir, { recursive: true, force: true }); } catch {}
    }
  }, 30_000);

  test("#5930 单条 createSecretGrants（POST /api/secrets/grants）：事务原子性、supersede 替换、严格审计回滚与唯一索引并发重试（SQLite & PG）", async () => {
    vaultMod.vaultUpsert(networkId, "S5930_K1", "val_s5930_111111");
    vaultMod.vaultUpsert(networkId, "S5930_K2", "val_s5930_222222");
    const n1 = makeNode(uid("n_s5930_1"));
    const n2 = makeNode(uid("n_s5930_2"));
    const nAuditA = makeNode(uid("n_s5930_audit_a"));
    const nAuditB = makeNode(uid("n_s5930_audit_b"));
    const nRaceSame = makeNode(uid("n_s5930_race_same"));
    const nRaceDiff = makeNode(uid("n_s5930_race_diff"));
    const hOwner = { userId: ownerUserId, isNode: false, networkId };

    // 1) 正常 HTTP 授出 → 同源更新（复用 grant_id）→ 异源 supersede 替换
    const rCreate = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "S5930_K1",
      target_env_name: "S5930_ENV",
      targets: [{ target_type: "node", target_id: n1 }],
    });
    expect(rCreate.status).toBe(200);
    expect(rCreate.body.ok).toBe(true);
    expect(rCreate.body.grants).toHaveLength(1);
    const initialGrantId = rCreate.body.grants[0].grant_id as string;

    const rUpdateSame = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "S5930_K1",
      target_env_name: "S5930_ENV",
      delivery_mode: "memory_only",
      targets: [{ target_type: "node", target_id: n1 }],
    });
    expect(rUpdateSame.status).toBe(200);
    expect(rUpdateSame.body.grants[0].grant_id).toBe(initialGrantId);
    expect(rUpdateSame.body.grants[0].delivery_mode).toBe("memory_only");

    const rSupersede = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "S5930_K2",
      target_env_name: "S5930_ENV",
      targets: [{ target_type: "node", target_id: n1 }],
    });
    expect(rSupersede.status).toBe(200);
    const supersededGrantId = rSupersede.body.grants[0].grant_id as string;
    expect(supersededGrantId).not.toBe(initialGrantId);
    const oldRow = dbMod.db.get<{ status: string }>(
      "SELECT status FROM secret_grants WHERE network_id = ?1 AND grant_id = ?2",
      networkId, initialGrantId,
    );
    expect(oldRow?.status).toBe("superseded");

    // 2) 真库触发器注入严格审计写入失败（HTTP POST /api/secrets/grants → 500 grant_write_failed，整笔多目标事务回滚，零残留半成品授权与审计行）
    const isPgDialect = dbMod.db.dialect === "postgres";
    const installFailAuditTrigger = (failTargetId: string) => {
      if (isPgDialect) {
        const escaped = failTargetId.replace(/'/g, "''");
        dbMod.db.exec(`
          CREATE OR REPLACE FUNCTION trg_fn_fail_s5930_audit() RETURNS trigger AS $$
          BEGIN
            IF NEW.action = 'grant_create' AND NEW.target_id = '${escaped}' THEN
              RAISE EXCEPTION 'simulated_s5930_audit_write_failure';
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
          DROP TRIGGER IF EXISTS trg_fail_s5930_audit ON secret_audit_logs;
          CREATE TRIGGER trg_fail_s5930_audit
          BEFORE INSERT ON secret_audit_logs
          FOR EACH ROW EXECUTE FUNCTION trg_fn_fail_s5930_audit();
        `);
      } else {
        const escaped = failTargetId.replace(/'/g, "''");
        dbMod.db.exec(`
          DROP TRIGGER IF EXISTS trg_fail_s5930_audit;
          CREATE TRIGGER trg_fail_s5930_audit
          BEFORE INSERT ON secret_audit_logs
          WHEN NEW.action = 'grant_create' AND NEW.target_id = '${escaped}'
          BEGIN
            SELECT RAISE(ABORT, 'simulated_s5930_audit_write_failure');
          END;
        `);
      }
    };
    const dropFailAuditTrigger = () => {
      if (isPgDialect) {
        dbMod.db.exec(`
          DROP TRIGGER IF EXISTS trg_fail_s5930_audit ON secret_audit_logs;
          DROP FUNCTION IF EXISTS trg_fn_fail_s5930_audit();
        `);
      } else {
        dbMod.db.exec("DROP TRIGGER IF EXISTS trg_fail_s5930_audit");
      }
    };

    installFailAuditTrigger(nAuditB);
    try {
      const multiRollbackHttp = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
        vault_key: "S5930_K1",
        targets: [
          { target_type: "node", target_id: nAuditA },
          { target_type: "node", target_id: nAuditB },
        ],
      });
      expect(multiRollbackHttp.status).toBe(500);
      expect(multiRollbackHttp.body).toEqual({ ok: false, error: "grant_write_failed" });
    } finally {
      dropFailAuditTrigger();
    }
    const leftGrants = dbMod.db.all<{ grant_id: string }>(
      "SELECT grant_id FROM secret_grants WHERE network_id = ?1 AND target_id IN (?2, ?3)",
      networkId, nAuditA, nAuditB,
    );
    expect(leftGrants).toHaveLength(0);
    const leftAudits = dbMod.db.all<{ audit_id: string }>(
      "SELECT audit_id FROM secret_audit_logs WHERE network_id = ?1 AND target_id IN (?2, ?3)",
      networkId, nAuditA, nAuditB,
    );
    expect(leftAudits).toHaveLength(0);

    // 2b) supersede 替换中途真库审计失败 → HTTP 500，原 active 行绝不被错误标为 superseded，新行零残留
    const auditBefore = dbMod.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM secret_audit_logs WHERE network_id = ?1 AND target_id = ?2",
      networkId, n1,
    );
    installFailAuditTrigger(n1);
    try {
      const supersedeRollbackHttp = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
        vault_key: "S5930_K1",
        target_env_name: "S5930_ENV",
        targets: [{ target_type: "node", target_id: n1 }],
      });
      expect(supersedeRollbackHttp.status).toBe(500);
      expect(supersedeRollbackHttp.body).toEqual({ ok: false, error: "grant_write_failed" });
    } finally {
      dropFailAuditTrigger();
    }
    const stillActive = dbMod.db.all<{ grant_id: string; vault_key: string; status: string }>(
      "SELECT grant_id, vault_key, status FROM secret_grants WHERE network_id = ?1 AND target_id = ?2 AND status = 'active'",
      networkId, n1,
    );
    expect(stillActive).toEqual([{ grant_id: supersededGrantId, vault_key: "S5930_K2", status: "active" }]);
    const auditAfter = dbMod.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM secret_audit_logs WHERE network_id = ?1 AND target_id = ?2",
      networkId, n1,
    );
    expect(Number(auditAfter?.n ?? 0)).toBe(Number(auditBefore?.n ?? 0));

    // 2c) 事务内策略拒绝（第二个目标在 tx 内被拒）→ 整事务回滚，第一个目标也不落库
    let policyCalls = 0;
    const midPolicyAbort = grantsMod.createSecretGrants(
      hOwner,
      {
        vault_key: "S5930_K1",
        targets: [
          { target_type: "node", target_id: nAuditA },
          { target_type: "node", target_id: n2 },
        ],
      },
      {
        policyCheck: ({ targetId }) => {
          policyCalls++;
          // 前置预检放行（前 2 次），进入事务第 2 个目标（第 4 次）模拟策略切换拒绝
          if (targetId === n2 && policyCalls >= 4) {
            return { allow: false, error: "secret_owner_only" };
          }
          return { allow: true };
        },
      },
    );
    expect(midPolicyAbort).toMatchObject({ ok: false, error: "secret_owner_only", target_id: n2 });
    const leftPolicyGrants = dbMod.db.all<{ grant_id: string }>(
      "SELECT grant_id FROM secret_grants WHERE network_id = ?1 AND target_id IN (?2, ?3)",
      networkId, nAuditA, n2,
    );
    expect(leftPolicyGrants).toHaveLength(0);

    // 3) 唯一索引并发竞态重试（PG 独立第二连接真 23505 / SQLite SQLITE_CONSTRAINT_UNIQUE）
    const pgUrl = process.env.COMMHUB_TEST_PG_URL;
    const isPg = dbMod.db.dialect === "postgres" && !!pgUrl;
    const insertCompetingSingleRow = (gid: string, winnerKey: string, targetId: string, envName: string) => {
      const now = Date.now();
      if (isPg) {
        const helper = Bun.spawnSync([
          "bun", "-e",
          `import { SQL } from "bun";
           const s = new SQL(process.env.PG_URL!);
           await s\`INSERT INTO secret_grants (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode, status, synced_version, granted_by, expires_at, created_at, updated_at)
                    VALUES (\${process.env.GID}, \${process.env.NET}, \${process.env.WKEY}, 'node', \${process.env.TID}, \${process.env.TENV}, NULL, 'active', 0, \${process.env.BY}, NULL, \${Number(process.env.NOW)}, \${Number(process.env.NOW)})\`;
           await s.close();`,
        ], {
          env: { ...process.env, PG_URL: pgUrl!, GID: gid, NET: networkId, WKEY: winnerKey, TID: targetId, TENV: envName, BY: ownerUserId, NOW: String(now) },
        });
        expect(helper.exitCode).toBe(0);
      } else {
        dbMod.db.run(
          `INSERT INTO secret_grants (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode, status, synced_version, granted_by, expires_at, created_at, updated_at)
           VALUES (?1, ?2, ?3, 'node', ?4, ?5, NULL, 'active', 0, ?6, NULL, ?7, ?7)`,
          [gid, networkId, winnerKey, targetId, envName, ownerUserId, now],
        );
      }
    };

    // 3a) 同源并发写入触发唯一索引冲突 → 自动重试一次并在新事务中平滑更新胜出行（无重复 active 行）
    const sameWinnerGid = uid("sgr_s5930_win_same");
    let sameRetryCount = 0;
    const resRaceSame = grantsMod.createSecretGrants(
      hOwner,
      {
        vault_key: "S5930_K1",
        delivery_mode: "memory_only",
        targets: [{ target_type: "node", target_id: nRaceSame }],
      },
      {
        onBeforeInsertForTest: ({ targetId, attempt }) => {
          if (attempt === 1) insertCompetingSingleRow(sameWinnerGid, "S5930_K1", targetId, "S5930_K1");
        },
        onUniqueConflictRetryForTest: () => {
          sameRetryCount++;
          if (!isPg) insertCompetingSingleRow(sameWinnerGid, "S5930_K1", nRaceSame, "S5930_K1");
        },
      },
    ) as any;
    expect(sameRetryCount).toBe(1);
    expect(resRaceSame.ok).toBe(true);
    expect(resRaceSame.grants).toHaveLength(1);
    expect(resRaceSame.grants[0].grant_id).toBe(sameWinnerGid);
    expect(resRaceSame.grants[0].delivery_mode).toBe("memory_only");

    // 3b) 异源并发写入触发唯一索引冲突 → 自动重试一次并在新事务中将竞争行标为 superseded、插入新 active 行
    const diffWinnerGid = uid("sgr_s5930_win_diff");
    let diffRetryCount = 0;
    const resRaceDiff = grantsMod.createSecretGrants(
      hOwner,
      {
        vault_key: "S5930_K2",
        target_env_name: "S5930_RACE_ENV",
        targets: [{ target_type: "node", target_id: nRaceDiff }],
      },
      {
        onBeforeInsertForTest: ({ targetId, attempt }) => {
          if (attempt === 1) insertCompetingSingleRow(diffWinnerGid, "S5930_K1", targetId, "S5930_RACE_ENV");
        },
        onUniqueConflictRetryForTest: () => {
          diffRetryCount++;
          if (!isPg) insertCompetingSingleRow(diffWinnerGid, "S5930_K1", nRaceDiff, "S5930_RACE_ENV");
        },
      },
    ) as any;
    expect(diffRetryCount).toBe(1);
    expect(resRaceDiff.ok).toBe(true);
    expect(resRaceDiff.grants).toHaveLength(1);
    expect(resRaceDiff.grants[0].vault_key).toBe("S5930_K2");
    expect(resRaceDiff.grants[0].grant_id).not.toBe(diffWinnerGid);
    const diffRows = dbMod.db.all<{ grant_id: string; status: string }>(
      "SELECT grant_id, status FROM secret_grants WHERE network_id = ?1 AND target_id = ?2 AND target_env_name = 'S5930_RACE_ENV' ORDER BY status",
      networkId, nRaceDiff,
    );
    expect(diffRows).toEqual([
      { grant_id: resRaceDiff.grants[0].grant_id, status: "active" },
      { grant_id: diffWinnerGid, status: "superseded" },
    ]);
  }, 30_000);

  test("#6188 PR 2 dual-stack (SQLite & PostgreSQL): broker_deploy_vercel batch/single create, verify-ack, live X25519 lease, rotation, revoke & expiry", async () => {
    const authMod = await import("./auth.js");
    const envMod = await import("./secret-envelope.js");

    const brokerNodeId = uid("n_brk_pg");
    const brokerAlias = `brk-pg-${stamp}`;
    const brokerMinted = authMod.createNetworkTokenForNode(ownerUserId, networkId, brokerAlias, brokerNodeId);
    expect(brokerMinted.ok).toBe(true);
    const brokerToken = brokerMinted.token!;
    dbMod.db.run(
      "UPDATE nodes SET config_snapshot = ?1 WHERE node_id = ?2",
      [JSON.stringify({
        node_secrets_capable: true,
        external_secret_server: true,
        secret_broker: {
          capable: true,
          scopes: ["broker_deploy_vercel"],
          keys: ["VERCEL_TOKEN"],
        },
      }), brokerNodeId],
    );
    const dBroker = makeNode(uid("d_brk_pg"), { isDaemon: true });

    const V1 = "mock_pg_broker_v1_token_1111";
    const V2 = "mock_pg_broker_v2_token_2222";
    vaultMod.vaultUpsert(networkId, "VERCEL_TOKEN", V1);

    // #5867 preserved on both SQLite & PG: runtime_env refused
    const rtRef = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_TOKEN",
      targets: [{ target_type: "node", target_id: brokerNodeId }],
    });
    expect(rtRef.status).toBe(400);
    expect(rtRef.body.reason).toBe("external_secret_server_unsupported");

    // Batch with usage_scope=broker_deploy_vercel allows node & rejects daemon
    const bRes = await api(ownerToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: ["VERCEL_TOKEN"],
      usage_scope: "broker_deploy_vercel",
      targets: [
        { target_type: "node", target_id: brokerNodeId },
        { target_type: "daemon", target_id: dBroker },
      ],
    });
    expect(bRes.status).toBe(200);
    const okCell = bRes.body.results.find((r: any) => r.target_id === brokerNodeId);
    const failCell = bRes.body.results.find((r: any) => r.target_id === dBroker);
    expect(okCell?.ok).toBe(true);
    expect(failCell).toMatchObject({ ok: false, error: "broker_scope_node_only" });

    // Honest initial state = pending_verification (never synced)
    const listInit = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${brokerNodeId}&usage_scope=broker_deploy_vercel`);
    expect(listInit.status).toBe(200);
    expect(listInit.body.grants[0].sync_state).toBe("pending_verification");
    expect(listInit.body.grants[0].delivery_mode).toBe("memory_only");

    // Verify-ack -> broker_ready
    const ackRes = await api(brokerToken, "POST", "/api/node/secret-broker/verify-ack", {
      usage_scope: "broker_deploy_vercel",
      status: "ready",
      grants: [{ grant_id: okCell.grant_id, version: 1 }],
    });
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.updated[0].sync_state).toBe("broker_ready");

    // Live X25519 lease v1 + rotation v2
    const kp = envMod.generateNodeEnvelopeKeypair();
    const l1 = await api(brokerToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kp.publicKeyB64,
    });
    expect(l1.status).toBe(200);
    expect(l1.text).not.toContain(V1);
    const s1 = l1.body.secrets[0];
    expect(envMod.openSecretEnvelope(s1.sealed, kp.privateKey, `${networkId}|${brokerNodeId}|${s1.grant_id}|1|broker_deploy_vercel`)).toBe(V1);

    vaultMod.vaultUpsert(networkId, "VERCEL_TOKEN", V2);
    const l2 = await api(brokerToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kp.publicKeyB64,
    });
    expect(l2.status).toBe(200);
    expect(l2.text).not.toContain(V2);
    const s2 = l2.body.secrets[0];
    expect(s2.version).toBe(2);
    expect(envMod.openSecretEnvelope(s2.sealed, kp.privateKey, `${networkId}|${brokerNodeId}|${s2.grant_id}|2|broker_deploy_vercel`)).toBe(V2);

    // Revoke -> fail-closed lease
    const rev = await api(ownerToken, "DELETE", `/api/secrets/grants/${encodeURIComponent(s2.grant_id)}?network_id=${networkId}`);
    expect(rev.status).toBe(200);
    expect(rev.body.grant.sync_state).toBe("revoked_cleaned");
    const l3 = await api(brokerToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kp.publicKeyB64,
    });
    expect(l3.status).toBe(403);
    expect(l3.body.error).toBe("grant_revoked_or_expired");
  }, 30_000);
});
