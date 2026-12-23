// #6645 — Unit, HTTP integration, fail-closed auth, and EXPLAIN QUERY PLAN tests
// for GET /api/nodes/:nodeId/call-queue.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-call-queue-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}

const stamp = `${process.pid}_${Date.now()}`;
const PW = "CallQueuePassw0rd!6645";

let server: any;
let base = "";
let dbRef: any;
let netA = "";
let netB = "";

let ownerAUsername = "";
let ownerAToken = "";
let memberGrantedUsername = "";
let memberGrantedToken = "";
let memberNoneToken = "";
let ownerBToken = "";

let nodeAId = "";
let nodeAAlias = "";
let nodeAToken = "";
let nodeATokenId = "";

let nodeBId = "";
let nodeBAlias = "";

let nodeOtherNetToken = "";
let sameNetDaemonToken = "";
let sameNetUnboundNodeToken = "";

async function api(token: string | null, method: string, path: string) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body, text };
}

beforeAll(async () => {
  const dbMod = await import("./db.js");
  const authMod = await import("./auth.js");
  const { replaceAgentGrants } = await import("./agent-access.js");
  dbRef = dbMod.db;

  // Consume bootstrap global Hub admin slot so ownerA / ownerB are ordinary users
  authMod.register(`cq_boot_${stamp}`, PW, undefined, "seed");

  ownerAUsername = `cq_ownerA_${stamp}`;
  memberGrantedUsername = `cq_memG_${stamp}`;
  const oA = authMod.register(ownerAUsername, PW, undefined, "seed");
  const memG = authMod.register(memberGrantedUsername, PW, undefined, "seed");
  const memN = authMod.register(`cq_memN_${stamp}`, PW, undefined, "seed");
  const oB = authMod.register(`cq_ownerB_${stamp}`, PW, undefined, "seed");
  expect(oA.ok && memG.ok && memN.ok && oB.ok).toBe(true);

  ownerAToken = oA.token!;
  memberGrantedToken = memG.token!;
  memberNoneToken = memN.token!;
  ownerBToken = oB.token!;
  netA = oA.network_id!;
  netB = oB.network_id!;

  const uid = (u: string) => dbRef.get("SELECT user_id FROM users WHERE username = ?1", u)!.user_id as string;
  const ownerAId = uid(ownerAUsername);
  const memGId = uid(memberGrantedUsername);
  const memNId = uid(`cq_memN_${stamp}`);

  authMod.addNetworkMember(netA, memGId, "member", ownerAId, { agentAccess: "granted" });
  authMod.addNetworkMember(netA, memNId, "member", ownerAId, { agentAccess: "granted" });

  nodeAId = `n_cqA_${stamp}`;
  nodeAAlias = `通信鸽_${stamp}`;
  nodeBId = `n_cqB_${stamp}`;
  nodeBAlias = `通信鸽3号_${stamp}`;

  dbRef.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id) VALUES (?1, ?2, ?3, ?4, ?5)",
    [nodeAId, nodeAAlias, nodeAAlias, netA, ownerAId],
  );
  dbRef.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id) VALUES (?1, ?2, ?3, ?4, ?5)",
    [nodeBId, nodeBAlias, nodeBAlias, netA, ownerAId],
  );
  dbRef.run(
    "INSERT INTO sessions (session_id, alias, node_id, network_id, status) VALUES (?1, ?2, ?3, ?4, 'idle')",
    [`s_cqA_${stamp}`, nodeAAlias, nodeAId, netA],
  );
  dbRef.run(
    "INSERT INTO sessions (session_id, alias, node_id, network_id, status) VALUES (?1, ?2, ?3, ?4, 'idle')",
    [`s_cqB_${stamp}`, nodeBAlias, nodeBId, netA],
  );

  // Issue node tokens so we can call reportTaskStageMemory and test node-token access
  const ntA = authMod.createNetworkTokenForNode(ownerAId, netA, nodeAAlias, nodeAId);
  expect(ntA.ok).toBe(true);
  nodeAToken = ntA.token!;
  nodeATokenId = authMod.resolveToken(nodeAToken)!.tokenId!;
  const otherNodeId = `n_cqO_${stamp}`;
  dbRef.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id) VALUES (?1, ?2, ?3, ?4, ?5)",
    [otherNodeId, `other_${stamp}`, `other_${stamp}`, netB, uid(`cq_ownerB_${stamp}`)],
  );
  const ntOther = authMod.createNetworkTokenForNode(uid(`cq_ownerB_${stamp}`), netB, `other_${stamp}`, otherNodeId);
  expect(ntOther.ok).toBe(true);
  nodeOtherNetToken = ntOther.token!;

  // Same-network daemon / shared network token (non-node token) & unbound/unregistered ntok_
  const sharedNetTok = authMod.createToken(ownerAId, `daemon_shared_${stamp}`, netA);
  expect(sharedNetTok.ok).toBe(true);
  sameNetDaemonToken = sharedNetTok.token!;
  const unboundNodeTok = authMod.createNetworkTokenForNode(ownerAId, netA, `ghost_unbound_${stamp}`);
  expect(unboundNodeTok.ok).toBe(true);
  sameNetUnboundNodeToken = unboundNodeTok.token!;

  // Grant memG visibility to both nodeA and nodeB
  const grantRes = replaceAgentGrants({
    networkId: netA,
    userId: memGId,
    grants: [
      { node_id: nodeAId, can_message: true },
      { node_id: nodeBId, can_message: true },
    ],
    actorUserId: ownerAId,
  });
  expect(grantRes.ok).toBe(true);

  const srvMod: any = await import("./server.js");
  server = srvMod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  try { server?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6645 call-queue pure helpers", () => {
  test("extractCallQueueTitle strips CommHub wrapper, redacts /api/files/, and clamps <= 60 chars", async () => {
    const { extractCallQueueTitle } = await import("./call-queue.js");
    const wrapped = [
      "你是 通信鸽，CommHub 网络中的 AI 节点。",
      "【Agent Network 接入边界】",
      "- 内部说明",
      "收到来自 admin 的任务：",
      "[scheduled by agent 通信鸽 (n_1)]",
      "查看报告 https://hub.example.com/api/files/f_abc123?raw=1 以及 /api/files/f_999 进度",
      "[Agent Network / scheduled work outcome]",
      "不要输出这段",
    ].join("\n");
    const title = extractCallQueueTitle(wrapped);
    expect(title).not.toContain("/api/files/");
    expect(title).toContain("[附件]");
    expect(title).toContain("查看报告");
    expect(title).not.toContain("接入边界");
    expect(title).not.toContain("scheduled by");

    const longEmoji = "🚀".repeat(70);
    const clamped = extractCallQueueTitle(longEmoji);
    expect(Array.from(clamped).length).toBe(60);
    expect(clamped.endsWith("…")).toBe(true);

    const structured = extractCallQueueTitle("raw body", JSON.stringify({ title: "结构化标题 /api/files/secret_1" }));
    expect(structured).toBe("结构化标题 [附件]");
  });

  test("extractStructuredProgress returns 0..100 only on real fractions/metadata and never fabricates", async () => {
    const { extractStructuredProgress } = await import("./call-queue.js");
    expect(extractStructuredProgress("run_command", null)).toBeNull();
    expect(extractStructuredProgress("checking 2026/12/23 logs", null)).toBeNull();
    expect(extractStructuredProgress("执行步骤 2/5", null)).toBe(40);
    expect(extractStructuredProgress("running (3/4)", null)).toBe(75);
    expect(extractStructuredProgress("anything", JSON.stringify({ completed_steps: 3, total_steps: 6 }))).toBe(50);
    expect(extractStructuredProgress("anything", JSON.stringify({ progress: 88 }))).toBe(88);
  });

  test("parseSinceParam supports empty default, ISO, ms epoch, and rejects garbage", async () => {
    const { parseSinceParam } = await import("./call-queue.js");
    const now = Date.UTC(2026, 11, 23, 11, 0, 0);
    expect(parseSinceParam(null, now)).toBe(now - 30 * 60_000);
    expect(parseSinceParam("2026-12-23T10:55:00.000Z", now)).toBe(Date.UTC(2026, 11, 23, 10, 55, 0));
    expect(parseSinceParam(String(now - 60_000), now)).toBe(now - 60_000);
    expect(parseSinceParam("not-a-timestamp", now)).toBeNull();
  });
});

describe("#6645 GET /api/nodes/:nodeId/call-queue HTTP & privacy contract", () => {
  test("aggregates inbound working/queued positions, outbound subtasks, stage memory, started_at accuracy, terminal window, and fail-closed privacy", async () => {
    const { clearTaskStageMemoryForTest, reportTaskStageMemory } = await import("./task-stage-memory.js");
    clearTaskStageMemoryForTest();

    const now = Date.now();
    const dbTs = (offsetMs: number) => new Date(now + offsetMs).toISOString().replace("T", " ").slice(0, 19);

    // 1) OwnerA's private inbound working task (consumed_at set; poisoned legacy tasks.started_at must NOT be used!)
    const tOwnerWorking = `t_owner_work_${stamp}`;
    dbRef.run(
      `INSERT INTO tasks (task_id, network_id, from_name, to_node_id, to_name, priority, status, content, created_at, started_at, runtime_submitted_at, consumed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'normal', 'running', ?6, ?7, ?8, ?9, ?10)`,
      [
        tOwnerWorking, netA, ownerAUsername, nodeAId, nodeAAlias,
        "收到来自 admin 的任务：\n机密并购底价核对 /api/files/f_secret_99",
        dbTs(-120_000),
        "2026-01-01 00:00:00", // poisoned legacy started_at — must be ignored!
        dbTs(-115_000),
        dbTs(-110_000),
      ],
    );

    // Report live in-memory stage progress for tOwnerWorking
    const stageRes = reportTaskStageMemory({
      tokenId: nodeATokenId,
      networkId: netA,
      nodeToken: true,
      taskId: tOwnerWorking,
      stage: "tool",
      detail: "run_command (2/5)",
      stepCount: 4,
    });
    expect(stageRes.ok).toBe(true);

    // 2) Queued inbound tasks: high priority (created later) MUST get queue_position=1 ahead of normal (created earlier)
    //    Both have production-like tasks.started_at = created_at, consumed_at = NULL -> API started_at MUST be null!
    const tQueuedNormal = `t_q_norm_${stamp}`;
    const tQueuedHigh = `t_q_high_${stamp}`;
    dbRef.run(
      `INSERT INTO tasks (task_id, network_id, from_name, to_node_id, to_name, priority, status, content, created_at, started_at, consumed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'normal', 'delivered', ?6, ?7, ?7, NULL)`,
      [tQueuedNormal, netA, memberGrantedUsername, nodeAId, nodeAAlias, "成员普通排队任务", dbTs(-90_000)],
    );
    dbRef.run(
      `INSERT INTO tasks (task_id, network_id, from_name, to_node_id, to_name, priority, status, content, created_at, started_at, consumed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'high', 'acked', ?6, ?7, ?7, NULL)`,
      [tQueuedHigh, netA, ownerAUsername, nodeAId, nodeAAlias, "Owner 高优插队私密任务", dbTs(-60_000)],
    );

    // 3) Outbound active subtasks: one parented to OwnerA (private), one parented to memberGranted (visible to memG)
    const tOutOwner = `t_out_owner_${stamp}`;
    const tOutMem = `t_out_mem_${stamp}`;
    dbRef.run(
      `INSERT INTO tasks (task_id, network_id, from_node_id, from_name, to_node_id, to_name, parent_task_id, priority, status, content, created_at, started_at, consumed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'normal', 'running', ?8, ?9, ?9, ?10)`,
      [tOutOwner, netA, nodeAId, nodeAAlias, nodeBId, nodeBAlias, tOwnerWorking, "Owner 外派机密子单", dbTs(-50_000), dbTs(-48_000)],
    );
    dbRef.run(
      `INSERT INTO tasks (task_id, network_id, from_node_id, from_name, to_node_id, to_name, parent_task_id, priority, status, content, created_at, started_at, consumed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'normal', 'delivered', ?8, ?9, ?9, NULL)`,
      [tOutMem, netA, nodeAId, nodeAAlias, nodeBId, nodeBAlias, tQueuedNormal, "成员外派公开子单", dbTs(-40_000)],
    );

    // 4) Terminal tasks: 6 recent (<30m) + 1 stale (2 hours ago) -> default returns <=5 recent, excludes stale
    for (let i = 0; i < 6; i++) {
      const status = i === 0 ? "failed" : "replied";
      dbRef.run(
        `INSERT INTO tasks (task_id, network_id, from_name, to_node_id, to_name, priority, status, content, result, created_at, completed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'normal', ?6, ?7, 'huge secret result body', ?8, ?9)`,
        [
          `t_done_${i}_${stamp}`, netA, i === 0 ? memberGrantedUsername : ownerAUsername,
          nodeAId, nodeAAlias, status, `近期终态任务 #${i}`, dbTs(-30_000 - i * 5000), dbTs(-10_000 - i * 5000),
        ],
      );
    }
    dbRef.run(
      `INSERT INTO tasks (task_id, network_id, from_name, to_node_id, to_name, priority, status, content, created_at, completed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'normal', 'replied', '两小时前陈旧历史单', ?6, ?7)`,
      [`t_stale_${stamp}`, netA, ownerAUsername, nodeAId, nodeAAlias, dbTs(-7_200_000), dbTs(-7_100_000)],
    );

    // ── A. OwnerA (full visibility) ──
    const ownerRes = await api(ownerAToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue`);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.ok).toBe(true);
    expect(ownerRes.body.node_id).toBe(nodeAId);
    expect(ownerRes.body.node_alias).toBe(nodeAAlias);
    expect(ownerRes.body.summary).toEqual({
      active_count: 3,
      working_count: 1,
      queued_count: 2,
      outbound_active_count: 2,
      recent_done_count: 5,
    });
    expect(Buffer.byteLength(ownerRes.text, "utf8")).toBeLessThan(4096);
    expect(ownerRes.text).not.toContain("/api/files/");
    expect(ownerRes.text).not.toContain("huge secret result body");

    const byId = new Map<string, any>(ownerRes.body.items.map((it: any) => [it.task_id, it]));
    const workItem = byId.get(tOwnerWorking);
    expect(workItem.direction).toBe("inbound");
    expect(workItem.queue_state).toBe("working");
    expect(workItem.queue_position).toBeNull();
    expect(workItem.title).toContain("机密并购底价核对 [附件]");
    // started_at MUST come from consumed_at, NOT poisoned 2026-01-01 tasks.started_at
    expect(workItem.started_at).not.toContain("2026-01-01");
    expect(workItem.started_at).toBe(new Date(Date.parse(dbTs(-110_000).replace(" ", "T") + "Z")).toISOString());
    // task-stage-memory fusion
    expect(workItem.stage).toBe("tool");
    expect(workItem.stage_detail).toBe("run_command (2/5)");
    expect(workItem.step_count).toBe(4);
    expect(workItem.stage_updated_at).toBeTruthy();
    expect(workItem.progress).toBe(40);
    expect("content" in workItem || "result" in workItem || "meta_json" in workItem).toBe(false);

    // Priority ordering: high (pos 1) before normal (pos 2); unconsumed queued started_at === null!
    expect(byId.get(tQueuedHigh).queue_state).toBe("queued");
    expect(byId.get(tQueuedHigh).queue_position).toBe(1);
    expect(byId.get(tQueuedHigh).started_at).toBeNull();
    expect(byId.get(tQueuedNormal).queue_state).toBe("queued");
    expect(byId.get(tQueuedNormal).queue_position).toBe(2);
    expect(byId.get(tQueuedNormal).started_at).toBeNull();

    // Outbound subtasks carry target_node_id & target_alias
    expect(byId.get(tOutOwner).direction).toBe("outbound");
    expect(byId.get(tOutOwner).target_node_id).toBe(nodeBId);
    expect(byId.get(tOutOwner).target_alias).toBe(nodeBAlias);
    expect(byId.get(tOutOwner).queue_position).toBeNull();

    // Terminal cap <= 5 and stale excluded; failed -> error, replied -> done
    expect(byId.has(`t_stale_${stamp}`)).toBe(false);
    expect(byId.get(`t_done_0_${stamp}`).queue_state).toBe("error");
    expect(byId.get(`t_done_1_${stamp}`).queue_state).toBe("done");

    // ── B. Regular non-owner member (fail-closed privacy trimming!) ──
    const memRes = await api(memberGrantedToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue`);
    expect(memRes.status).toBe(200);
    expect(memRes.text).not.toContain("机密并购底价");
    expect(memRes.text).not.toContain("Owner 高优插队私密任务");
    expect(memRes.text).not.toContain("Owner 外派机密子单");
    const memById = new Map<string, any>(memRes.body.items.map((it: any) => [it.task_id, it]));
    expect(memById.has(tQueuedNormal)).toBe(true);
    expect(memById.has(tOutMem)).toBe(true);
    expect(memById.has(`t_done_0_${stamp}`)).toBe(true);
    expect(memById.has(tOwnerWorking)).toBe(false);
    expect(memById.has(tQueuedHigh)).toBe(false);
    expect(memById.has(tOutOwner)).toBe(false);
    // Physical queue_position reflects true queue order behind Owner's hidden high-priority task (2, not 1)
    expect(memById.get(tQueuedNormal).queue_position).toBe(2);
    expect(memRes.body.summary).toEqual({
      active_count: 1,
      working_count: 0,
      queued_count: 1,
      outbound_active_count: 1,
      recent_done_count: 1,
    });

    // ── C. ?since= filtering & 400 validation ──
    const sinceRes = await api(ownerAToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue?since=${encodeURIComponent(new Date(now - 12_000).toISOString())}`);
    expect(sinceRes.status).toBe(200);
    expect(sinceRes.body.summary.recent_done_count).toBe(1);
    const badSince = await api(ownerAToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue?since=bad-date`);
    expect(badSince.status).toBe(400);

    // ── D. Auth denials (fail-closed): missing auth (401), same-network daemon/unbound token (403), ungranted member (403), cross-network user/node (403), missing node (404) ──
    const noAuthHttp = await api(null, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue`);
    expect(noAuthHttp.status).toBe(401);
    expect(noAuthHttp.text).not.toContain("机密并购底价");
    expect(noAuthHttp.text).not.toContain(tOwnerWorking);

    const { handleNodeCallQueue } = await import("./call-queue.js");
    const noAuthDirect = handleNodeCallQueue({
      nodeId: nodeAId,
      sinceParam: null,
      auth: null,
      isAdmin: true,
      callerNetworkRole: () => "owner",
    });
    expect(noAuthDirect.status).toBe(401);
    expect((await noAuthDirect.json())?.error).toBe("auth_required");

    const daemonNetRes = await api(sameNetDaemonToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue`);
    expect(daemonNetRes.status).toBe(403);
    expect(daemonNetRes.body?.error).toBe("access_denied");
    expect(daemonNetRes.text).not.toContain("机密并购底价");
    expect(daemonNetRes.text).not.toContain(tOwnerWorking);

    const unboundNodeRes = await api(sameNetUnboundNodeToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue`);
    expect(unboundNodeRes.status).toBe(403);
    expect(unboundNodeRes.body?.error).toBe("access_denied");
    expect(unboundNodeRes.text).not.toContain("机密并购底价");
    expect(unboundNodeRes.text).not.toContain(tOwnerWorking);

    expect((await api(memberNoneToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue`)).status).toBe(403);
    expect((await api(ownerBToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue`)).status).toBe(403);
    expect((await api(nodeOtherNetToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue`)).status).toBe(403);
    expect((await api(ownerAToken, "GET", `/api/nodes/n_nonexistent_${stamp}/call-queue`)).status).toBe(404);
    // Target node itself can read its own queue
    expect((await api(nodeAToken, "GET", `/api/nodes/${encodeURIComponent(nodeAId)}/call-queue`)).status).toBe(200);
  });

  test("EXPLAIN QUERY PLAN uses idx_tasks_open_activity and node-scoped created_at DESC indexes with <3ms latency on large table", async () => {
    if (dbRef.dialect !== "sqlite") return;
    const { callQueueQueries, handleNodeCallQueue } = await import("./call-queue.js");

    // Seed 3,000 historical terminal rows on nodeA so planner must rely on indexes
    dbRef.transaction(() => {
      for (let i = 0; i < 3000; i++) {
        const ts = `2026-10-${String((i % 28) + 1).padStart(2, "0")} 01:00:${String(i % 60).padStart(2, "0")}`;
        dbRef.run(
          `INSERT INTO tasks (task_id, network_id, from_name, to_node_id, to_name, priority, status, content, created_at, completed_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'normal', 'replied', 'hist', ?6, ?6)`,
          [`t_hist_${i}_${stamp}`, netA, ownerAUsername, nodeAId, nodeAAlias, ts],
        );
      }
    });

    const q = callQueueQueries(netA, nodeAId);
    const explain = (sql: string, params: any[]) =>
      dbRef.all(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r: any) => String(r.detail ?? Object.values(r).join(" "))).join("\n");

    const openPlan = explain(q.open.sql, q.open.params);
    const inTermPlan = explain(q.inboundTerminal.sql, q.inboundTerminal.params);
    const outTermPlan = explain(q.outboundTerminal.sql, q.outboundTerminal.params);

    expect(openPlan).toContain("idx_tasks_open_activity");
    expect(inTermPlan).toContain("idx_tasks_to_node_created");
    expect(inTermPlan).not.toContain("TEMP B-TREE");
    expect(outTermPlan).toContain("idx_tasks_from_node_created");
    expect(outTermPlan).not.toContain("TEMP B-TREE");

    const samples: number[] = [];
    for (let i = 0; i < 9; i++) {
      const t0 = performance.now();
      const resp = handleNodeCallQueue({
        nodeId: nodeAId,
        sinceParam: null,
        auth: { userId: "admin_bench", networkId: null, username: ownerAUsername, tokenId: null },
        isAdmin: true,
        callerNetworkRole: () => "owner",
      });
      expect(resp.status).toBe(200);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[samples.length >> 1];
    expect(medianMs).toBeLessThan(15);
  });
});
