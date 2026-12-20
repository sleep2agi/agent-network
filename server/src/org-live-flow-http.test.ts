// #6119 (parent #6118 PR 1) — Unit + HTTP integration + PG dialect tests for GET /api/org/live-flow.
//
// Run (SQLite): cd server && COMMHUB_DB=/tmp/org-live-flow-6119.db bun test src/org-live-flow-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/org-live-flow-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { replaceAgentGrants } from "./agent-access.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { db } from "./db.js";
import {
  extractFlowDeliverables,
  formatUtcDbTimestamp,
  parseOrgLiveFlowQuery,
  queryOrgLiveFlow,
  summarizeFlowPreview,
} from "./org-live-flow.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let netA = "";
let netB = "";
let ownerAId = "";
let ownerAToken = "";
let restrictedMemberToken = "";
let ownerBToken = "";
let nodeAlphaToken = "";

const ALPHA = `org6119-alpha-${stamp}`;
const BETA = `org6119-beta-${stamp}`;
const GAMMA = `org6119-gamma-${stamp}`;
const OTHER_NODE = `org6119-other-${stamp}`;
const ALPHA_ID = `n_org6119_alpha_${stamp}`;
const BETA_ID = `n_org6119_beta_${stamp}`;
const GAMMA_ID = `n_org6119_gamma_${stamp}`;
const OTHER_ID = `n_org6119_other_${stamp}`;

async function getFlow(token: string | null, query = "", headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/api/org/live-flow${query ? `?${query}` : ""}`, {
    method: "GET",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });
  const text = await res.text();
  return {
    status: res.status,
    etag: res.headers.get("etag"),
    cacheControl: res.headers.get("cache-control"),
    rawBytes: Buffer.byteLength(text, "utf8"),
    text,
    body: text ? JSON.parse(text) : null,
  };
}

function clearTasks() {
  db.run("DELETE FROM tasks WHERE network_id IN (?1, ?2)", [netA, netB]);
}

function insertTask(opts: {
  id: string;
  from: string;
  to: string;
  fromNodeId?: string | null;
  toNodeId?: string | null;
  status?: string;
  content?: string;
  result?: string | null;
  metaJson?: string | null;
  createdAt: string;
  lastActivityAt?: string | null;
  completedAt?: string | null;
  networkId?: string;
}) {
  db.run(
    `INSERT INTO tasks (
       task_id, from_name, from_node_id, to_name, to_node_id, priority, status,
       content, result, meta_json, created_at, last_activity_at, completed_at, network_id
     ) VALUES (?1, ?2, ?3, ?4, ?5, 'normal', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
    [
      opts.id,
      opts.from,
      opts.fromNodeId ?? null,
      opts.to,
      opts.toNodeId ?? null,
      opts.status ?? "delivered",
      opts.content ?? `task:${opts.id}`,
      opts.result ?? null,
      opts.metaJson ?? null,
      opts.createdAt,
      opts.lastActivityAt ?? null,
      opts.completedAt ?? null,
      opts.networkId ?? netA,
    ],
  );
}

beforeAll(async () => {
  // First registered user on a fresh DB becomes Hub super-admin; create one first so
  // both ownerA and ownerB are ordinary non-admin network owners for true multi-tenant tests.
  const boot = register(`org6119_boot_${stamp}`, "Org6119-Boot-0!", undefined, "bootAdmin");
  expect(boot.ok).toBe(true);

  const regA = register(`org6119_owner_a_${stamp}`, "Org6119-Strong-A1!", undefined, "ownerA");
  expect(regA.ok).toBe(true);
  netA = regA.network_id!;
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;

  const regB = register(`org6119_owner_b_${stamp}`, "Org6119-Strong-B1!", undefined, "ownerB");
  expect(regB.ok).toBe(true);
  netB = regB.network_id!;
  ownerBToken = regB.token!;

  const regRestricted = register(`org6119_restr_${stamp}`, "Org6119-Strong-R1!", undefined, "restrUser");
  expect(regRestricted.ok).toBe(true);
  restrictedMemberToken = regRestricted.token!;
  const addMem = addNetworkMember(netA, regRestricted.user!.user_id, "member", ownerAId, { agentAccess: "granted" });
  expect(addMem.ok).toBe(true);

  const seedNode = (nodeId: string, alias: string, netId: string, ownerId: string) => {
    db.run(
      "INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, lifecycle_state) VALUES (?1, ?2, ?2, 'codex', ?3, ?4, 'active')",
      [nodeId, alias, netId, ownerId],
    );
    db.run(
      "INSERT INTO sessions (resume_id, alias, status, node_id, network_id, updated_at, last_seen_at) VALUES (?1, ?2, 'idle', ?3, ?4, datetime('now'), datetime('now'))",
      [`res_${nodeId}`, alias, nodeId, netId],
    );
  };

  seedNode(ALPHA_ID, ALPHA, netA, ownerAId);
  seedNode(BETA_ID, BETA, netA, ownerAId);
  seedNode(GAMMA_ID, GAMMA, netA, ownerAId);
  seedNode(OTHER_ID, OTHER_NODE, netB, regB.user!.user_id);

  // Grant restricted member visibility ONLY to ALPHA (not BETA or GAMMA).
  const granted = replaceAgentGrants({
    networkId: netA,
    userId: regRestricted.user!.user_id,
    grants: [ALPHA_ID],
    actorUserId: ownerAId,
  });
  expect(granted.ok).toBe(true);

  const tokAlpha = createNetworkTokenForNode(ownerAId, netA, ALPHA, ALPHA_ID);
  expect(tokAlpha.ok).toBe(true);
  nodeAlphaToken = tokAlpha.token!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(clearTasks);

afterAll(() => {
  try { clearTasks(); } catch {}
  try { server?.stop(true); } catch {}
});

describe("#6119 org-live-flow pure helpers & PG dialect compatibility", () => {
  test("parseOrgLiveFlowQuery clamps window_minutes/limit, parses ISO/SQLite/epoch since, and rejects bad since", () => {
    const def = parseOrgLiveFlowQuery(new URLSearchParams());
    expect(def).toEqual({
      ok: true,
      params: { windowMinutes: 15, explicitWindow: false, sinceMs: null, limit: 80, includeScheduled: false },
    });

    const clamped = parseOrgLiveFlowQuery(new URLSearchParams({
      window_minutes: "999",
      limit: "500",
      include_scheduled: "1",
      since: "2026-12-12T07:55:00Z",
    }));
    expect(clamped.ok).toBe(true);
    if (clamped.ok) {
      expect(clamped.params.windowMinutes).toBe(120);
      expect(clamped.params.explicitWindow).toBe(true);
      expect(clamped.params.limit).toBe(150);
      expect(clamped.params.includeScheduled).toBe(true);
      expect(clamped.params.sinceMs).toBe(Date.parse("2026-12-12T07:55:00Z"));
    }

    const lowClamp = parseOrgLiveFlowQuery(new URLSearchParams({ window_minutes: "0", limit: "-5" }));
    expect(lowClamp.ok).toBe(true);
    if (lowClamp.ok) {
      expect(lowClamp.params.windowMinutes).toBe(1);
      expect(lowClamp.params.limit).toBe(1);
    }

    const epochSec = parseOrgLiveFlowQuery(new URLSearchParams({ since: "1765526100" }));
    expect(epochSec.ok && epochSec.params.sinceMs).toBe(1765526100 * 1000);
    const epochMs = parseOrgLiveFlowQuery(new URLSearchParams({ since: "1765526100000" }));
    expect(epochMs.ok && epochMs.params.sinceMs).toBe(1765526100000);
    const zonedIso = parseOrgLiveFlowQuery(new URLSearchParams({ since: "2026-12-12T15:55:00+08:00" }));
    expect(zonedIso.ok && zonedIso.params.sinceMs).toBe(Date.parse("2026-12-12T07:55:00Z"));

    expect(parseOrgLiveFlowQuery(new URLSearchParams({ since: "not-a-timestamp" }))).toEqual({
      ok: false,
      error: "invalid_since",
    });
  });

  test("summarizeFlowPreview strips newlines, redacts tokens, and truncates safely to <= 90 chars", () => {
    const leaky = "第一行\n\n携带凭据 ntok_secretValue12345 与 Bearer abcdef1234567890 和 github_pat_1234567890123456789012\t继续说明";
    const preview = summarizeFlowPreview(leaky);
    expect(preview).not.toContain("\n");
    expect(preview).not.toContain("\t");
    expect(preview).not.toContain("secretValue12345");
    expect(preview).not.toContain("abcdef1234567890");
    expect(preview).not.toContain("1234567890123456789012");
    expect(preview).toContain("ntok_***redacted***");
    expect(Array.from(preview).length).toBeLessThanOrEqual(90);

    const longCjk = `【组织架构图升级】${"交付物实时飘动测试🚀".repeat(20)}`;
    const truncated = summarizeFlowPreview(longCjk);
    expect(Array.from(truncated).length).toBe(90);
    expect(truncated.endsWith("…")).toBe(true);
  });

  test("extractFlowDeliverables extracts real files, PRs, and requirement cards (max 3), ignores noise/hex, never fabricates", () => {
    // 1) Real reply_attachments + attachments + PR + requirement card -> capped at 3, files prioritized & deduped.
    const meta = JSON.stringify({
      reply_attachments: [
        { file_id: "file_aaa11111", name: "/secret/host/path/arch-report.pdf", mime: "application/pdf", size: 4096 },
        { file_id: "file_bbb22222", filename: "diagram.png", mime_type: "image/png", size_bytes: 2048 },
      ],
      attachments: [
        { file_id: "file_aaa11111", name: "arch-report.pdf", mime: "application/pdf", size: 4096 },
      ],
    });
    const res = "已完成 https://github.com/sleep2agi/agent-network/pull/4169 并更新需求卡 #6119 和 #6118";
    const delivs = extractFlowDeliverables(meta, res);
    expect(delivs).toEqual([
      { kind: "file", source: "reply", label: "arch-report.pdf", name: "arch-report.pdf", mime: "application/pdf", size: 4096 },
      { kind: "file", source: "reply", label: "diagram.png", name: "diagram.png", mime: "image/png", size: 2048 },
      { kind: "pr", source: "reply", label: "PR #4169", ref: "#4169" },
    ]);

    // 2) PR + requirement card without files; PR number is not double-counted as requirement card.
    const prAndReq = extractFlowDeliverables(null, "已提 PR #4169，对应子卡 #6119 与父卡 `#6118`");
    expect(prAndReq).toEqual([
      { kind: "pr", source: "reply", label: "PR #4169", ref: "#4169" },
      { kind: "requirement", source: "reply", label: "#6119", ref: "#6119" },
      { kind: "requirement", source: "reply", label: "#6118", ref: "#6118" },
    ]);

    // 3) Ordinary prose + CSS hex colors -> empty array (never fabricated!).
    expect(extractFlowDeliverables("{broken json", "样式使用 #0071E3 和 #123456，收到请查收")).toEqual([]);
    expect(extractFlowDeliverables(null, null)).toEqual([]);
  });

  test("generated SQL translates cleanly to PostgreSQL with zero SQLite-only dialect functions", () => {
    const captured: string[] = [];
    const fakeDb = {
      all(sql: string) {
        captured.push(sql);
        return [];
      },
    } as any;
    queryOrgLiveFlow(
      fakeDb,
      { networkId: "net_pg_check", networkIds: null },
      { windowMinutes: 15, explicitWindow: false, sinceMs: null, limit: 80, includeScheduled: false },
      Date.parse("2026-12-12T08:00:00Z"),
    );
    expect(captured).toHaveLength(1);
    const pgSql = sqliteToPostgres(captured[0]!);
    expect(pgSql).not.toMatch(/\b(julianday|datetime|json_extract|rowid|sqlite_)\b/i);
    expect(pgSql).toContain("$1");
    expect(pgSql).toContain("$2");
    expect(pgSql).toContain("COALESCE(completed_at, last_activity_at, created_at)");
  });
});

describe("#6119 GET /api/org/live-flow HTTP integration", () => {
  test("enforces auth (401), read-only GET (POST -> 404), and multi-tenant + restricted-agent isolation", async () => {
    const anon = await getFlow(null);
    expect(anon.status).toBe(401);

    const postRes = await fetch(`${base}/api/org/live-flow?network_id=${netA}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    expect(postRes.status).toBe(404);

    const nowTs = formatUtcDbTimestamp(Date.now() - 60_000);
    insertTask({ id: `t_a_hub_alpha_${stamp}`, from: "hub", to: ALPHA, toNodeId: ALPHA_ID, content: "hub to alpha", createdAt: nowTs, networkId: netA });
    insertTask({ id: `t_a_ab_${stamp}`, from: ALPHA, fromNodeId: ALPHA_ID, to: BETA, toNodeId: BETA_ID, content: "alpha to ungranted beta", createdAt: nowTs, networkId: netA });
    insertTask({ id: `t_a_bg_${stamp}`, from: BETA, fromNodeId: BETA_ID, to: GAMMA, toNodeId: GAMMA_ID, content: "beta to gamma secret", createdAt: nowTs, networkId: netA });
    insertTask({ id: `t_b_other_${stamp}`, from: "hub", to: OTHER_NODE, toNodeId: OTHER_ID, content: "netB confidential", createdAt: nowTs, networkId: netB });

    // 1) Owner A sees all NetA tasks, zero NetB leakage.
    const ownA = await getFlow(ownerAToken, `network_id=${netA}`);
    expect(ownA.status).toBe(200);
    expect(ownA.body.ok).toBe(true);
    expect(ownA.body.events.map((e: any) => e.task_id).sort()).toEqual(
      [`t_a_ab_${stamp}`, `t_a_bg_${stamp}`, `t_a_hub_alpha_${stamp}`].sort(),
    );
    expect(ownA.text).not.toContain("netB confidential");

    // 2) Owner A (non-admin) cannot query NetB, and Owner B (non-admin) cannot query NetA.
    const crossNetAB = await getFlow(ownerAToken, `network_id=${netB}`);
    expect(crossNetAB.status).toBe(403);
    const crossNetBA = await getFlow(ownerBToken, `network_id=${netA}`);
    expect(crossNetBA.status).toBe(403);

    // 3) Restricted member in NetA (granted ONLY ALPHA) follows #563 addAgentTimelineScope:
    //    sees hub -> ALPHA, hides ALPHA -> ungranted BETA, BETA -> GAMMA, and NetB.
    const restr = await getFlow(restrictedMemberToken, `network_id=${netA}`);
    expect(restr.status).toBe(200);
    expect(restr.body.events.map((e: any) => e.task_id)).toEqual([`t_a_hub_alpha_${stamp}`]);
    expect(restr.text).not.toContain("alpha to ungranted beta");
    expect(restr.text).not.toContain("beta to gamma secret");
    expect(restr.text).not.toContain("netB confidential");

    // 4) Node token (ntok) stays pinned to NetA even when passing network_id=netB.
    const nodePinned = await getFlow(nodeAlphaToken, `network_id=${netB}`);
    expect(nodePinned.status).toBe(200);
    expect(nodePinned.body.events.every((e: any) => e.task_id.startsWith("t_a_"))).toBe(true);
    expect(nodePinned.text).not.toContain("netB confidential");

    // 5) Owner B sees only NetB task.
    const ownB = await getFlow(ownerBToken, `network_id=${netB}`);
    expect(ownB.status).toBe(200);
    expect(ownB.body.events.map((e: any) => e.task_id)).toEqual([`t_b_other_${stamp}`]);
  });

  test("filters by window_minutes, since (ISO & epoch, incl. completed_at catch-up), include_scheduled, and limit", async () => {
    const now = Date.now();
    const ts5mAgo = formatUtcDbTimestamp(now - 5 * 60_000);
    const ts40mAgo = formatUtcDbTimestamp(now - 40 * 60_000);
    const ts2mAgo = formatUtcDbTimestamp(now - 2 * 60_000);

    insertTask({ id: `t_recent_${stamp}`, from: ALPHA, fromNodeId: ALPHA_ID, to: BETA, toNodeId: BETA_ID, status: "delivered", content: "recent 5m", createdAt: ts5mAgo });
    insertTask({ id: `t_old_${stamp}`, from: ALPHA, fromNodeId: ALPHA_ID, to: BETA, toNodeId: BETA_ID, status: "replied", content: "old 40m", result: "old done", createdAt: ts40mAgo, completedAt: ts40mAgo });
    // Started 40m ago, completed 2m ago -> MUST appear in recent window and since=3m ago!
    insertTask({ id: `t_longrun_${stamp}`, from: BETA, fromNodeId: BETA_ID, to: GAMMA, toNodeId: GAMMA_ID, status: "replied", content: "long task", result: "finished PR #4169", createdAt: ts40mAgo, completedAt: ts2mAgo });
    // Scheduled patrol task from 2m ago -> excluded by default, included when include_scheduled=1.
    insertTask({ id: `t_sched_${stamp}`, from: "scheduler", to: ALPHA, toNodeId: ALPHA_ID, status: "replied", content: "patrol tick", result: "ok", createdAt: ts2mAgo, completedAt: ts2mAgo });

    // Default window=15m, include_scheduled=0: gets t_recent & t_longrun (NOT t_old, NOT t_sched).
    const def = await getFlow(ownerAToken, `network_id=${netA}`);
    expect(def.status).toBe(200);
    expect(def.body.window_minutes).toBe(15);
    expect(def.body.events.map((e: any) => e.task_id).sort()).toEqual([`t_longrun_${stamp}`, `t_recent_${stamp}`].sort());
    expect(def.body.cursor).toBe(ts2mAgo);

    // window_minutes=60 brings in t_old too.
    const wide = await getFlow(ownerAToken, `network_id=${netA}&window_minutes=60`);
    expect(wide.status).toBe(200);
    expect(wide.body.window_minutes).toBe(60);
    expect(wide.body.events.map((e: any) => e.task_id).sort()).toEqual([`t_longrun_${stamp}`, `t_old_${stamp}`, `t_recent_${stamp}`].sort());

    // include_scheduled=1 brings in scheduler task.
    const withSched = await getFlow(ownerAToken, `network_id=${netA}&include_scheduled=1`);
    expect(withSched.status).toBe(200);
    expect(withSched.body.events.map((e: any) => e.task_id)).toContain(`t_sched_${stamp}`);

    // since (epoch ms = 3m ago) catches only t_longrun (via completed_at), not t_recent (5m ago).
    const sinceEpoch = await getFlow(ownerAToken, `network_id=${netA}&since=${now - 3 * 60_000}`);
    expect(sinceEpoch.status).toBe(200);
    expect(sinceEpoch.body.events.map((e: any) => e.task_id)).toEqual([`t_longrun_${stamp}`]);

    // since (ISO string = 45m ago, without explicit window_minutes) catches up old tasks cleanly.
    const sinceIso = await getFlow(ownerAToken, `network_id=${netA}&since=${encodeURIComponent(new Date(now - 45 * 60_000).toISOString())}`);
    expect(sinceIso.status).toBe(200);
    expect(sinceIso.body.events).toHaveLength(3);

    // limit=1 caps event list to newest 1.
    const lim1 = await getFlow(ownerAToken, `network_id=${netA}&limit=1`);
    expect(lim1.status).toBe(200);
    expect(lim1.body.events).toHaveLength(1);
    expect(lim1.body.events[0].task_id).toBe(`t_longrun_${stamp}`);

    // Invalid since -> 400.
    const badSince = await getFlow(ownerAToken, `network_id=${netA}&since=bogus-date`);
    expect(badSince.status).toBe(400);
    expect(badSince.body).toEqual({ ok: false, error: "invalid_since" });
  });

  test("returns ultra-light redacted payloads (<= 90 chars, zero raw content/result/meta_json), extracts deliverables, aggregates edges, and supports ETag 304", async () => {
    const now = Date.now();
    const hugeContent = `请处理架构图需求\n携带令牌 ntok_hiddenSecret987654321\n${"背景正文细节".repeat(3000)}`;
    const hugeResult = `已提交 PR #4169 并同步子卡 #6119\n包含令牌 sk-secretOpenAIKey1234567890\n${"完整报告正文".repeat(3000)}`;
    const meta = JSON.stringify({
      reply_attachments: [
        { file_id: "file_report111", name: "architecture-v1.pdf", mime: "application/pdf", size: 8192 },
      ],
      internal_trace: "must-never-leak-into-live-flow",
    });

    // Seed 12 tasks on ALPHA -> BETA (high-frequency edge): 5 replied (3 with deliverables), 7 delivered.
    for (let i = 0; i < 12; i++) {
      const ts = formatUtcDbTimestamp(now - (12 - i) * 10_000);
      const isReplied = i >= 7; // i = 7,8,9,10,11 -> 5 replied
      const hasDeliverables = i >= 9; // i = 9,10,11 -> 3 tasks with 3 deliverables each = 9 deliverables total
      insertTask({
        id: `t_edge_${String(i).padStart(2, "0")}_${stamp}`,
        from: ALPHA,
        fromNodeId: ALPHA_ID,
        to: BETA,
        toNodeId: BETA_ID,
        status: isReplied ? "replied" : "delivered",
        content: i === 11 ? hugeContent : `探针任务 #${i}\n多行描述`,
        result: isReplied ? (hasDeliverables ? (i === 11 ? hugeResult : "完成 PR #4169 与子卡 #6119") : "纯文本完成，无附件") : null,
        metaJson: hasDeliverables ? meta : null,
        createdAt: ts,
        completedAt: isReplied ? ts : null,
      });
    }
    // Seed 1 reverse edge task BETA -> ALPHA.
    const revTs = formatUtcDbTimestamp(now - 5_000);
    insertTask({
      id: `t_rev_${stamp}`,
      from: BETA,
      fromNodeId: BETA_ID,
      to: ALPHA,
      toNodeId: ALPHA_ID,
      status: "delivered",
      content: "反向确认消息",
      createdAt: revTs,
    });

    const first = await getFlow(ownerAToken, `network_id=${netA}`);
    expect(first.status).toBe(200);
    expect(first.etag).toBeTruthy();
    expect(first.cacheControl).toBe("private, no-cache");
    // Despite >36 KB raw content/result on task #11, the entire 13-event live-flow response stays tiny!
    expect(first.rawBytes).toBeLessThan(10_000);
    expect(first.text).not.toContain("must-never-leak-into-live-flow");
    expect(first.text).not.toContain("hiddenSecret987654321");
    expect(first.text).not.toContain("secretOpenAIKey1234567890");

    // Verify exact event key set (zero raw content/result/meta_json).
    const newestAlphaBeta = first.body.events.find((e: any) => e.task_id === `t_edge_11_${stamp}`);
    expect(newestAlphaBeta).toBeDefined();
    expect(Object.keys(newestAlphaBeta).sort()).toEqual([
      "attachment_direction",
      "completed_at",
      "created_at",
      "deliverables",
      "from_name",
      "from_node_id",
      "message_preview",
      "reply_attachment_count",
      "reply_preview",
      "request_attachment_count",
      "status",
      "task_id",
      "to_name",
      "to_node_id",
    ]);
    expect(Array.from(newestAlphaBeta.message_preview).length).toBeLessThanOrEqual(90);
    expect(Array.from(newestAlphaBeta.reply_preview).length).toBeLessThanOrEqual(90);
    expect(newestAlphaBeta.message_preview).toContain("ntok_***redacted***");
    expect(newestAlphaBeta.reply_preview).toContain("sk-***redacted***");
    expect(newestAlphaBeta.deliverables).toEqual([
      { kind: "file", source: "reply", label: "architecture-v1.pdf", name: "architecture-v1.pdf", mime: "application/pdf", size: 8192 },
      { kind: "pr", source: "reply", label: "PR #4169", ref: "#4169" },
      { kind: "requirement", source: "reply", label: "#6119", ref: "#6119" },
    ]);
    expect(newestAlphaBeta.request_attachment_count).toBe(0);
    expect(newestAlphaBeta.reply_attachment_count).toBe(1);
    expect(newestAlphaBeta.attachment_direction).toBe("reply");

    // Verify high-frequency edge aggregation collapses 12 tasks into 1 edge + 1 reverse edge = 2 edges total.
    expect(first.body.edges).toHaveLength(2);
    const abEdge = first.body.edges.find((e: any) => e.from_name === ALPHA && e.to_name === BETA);
    expect(abEdge).toBeDefined();
    expect(Object.keys(abEdge).sort()).toEqual([
      "count",
      "deliverable_count",
      "from_name",
      "latest_at",
      "latest_preview",
      "latest_status",
      "latest_task_id",
      "replied_count",
      "reply_attachment_count",
      "reply_deliverable_count",
      "request_attachment_count",
      "to_name",
    ]);
    expect(abEdge.count).toBe(12);
    expect(abEdge.replied_count).toBe(5);
    expect(abEdge.deliverable_count).toBe(9);
    expect(abEdge.reply_deliverable_count).toBe(9);
    expect(abEdge.request_attachment_count).toBe(0);
    expect(abEdge.reply_attachment_count).toBe(3);
    expect(abEdge.latest_task_id).toBe(`t_edge_11_${stamp}`);
    expect(abEdge.latest_status).toBe("replied");
    expect(abEdge.latest_preview).toBe(newestAlphaBeta.reply_preview);

    // ETag 304 Not Modified on unchanged state.
    const cached = await getFlow(ownerAToken, `network_id=${netA}`, { "If-None-Match": first.etag! });
    expect(cached.status).toBe(304);
    expect(cached.text).toBe("");
    expect(cached.etag).toBe(first.etag);

    // Inserting a newer task invalidates ETag and returns 200 with new cursor.
    const newerTs = formatUtcDbTimestamp(now + 1_000);
    insertTask({
      id: `t_new_after_etag_${stamp}`,
      from: ALPHA,
      fromNodeId: ALPHA_ID,
      to: GAMMA,
      toNodeId: GAMMA_ID,
      status: "delivered",
      content: "增量新消息",
      createdAt: newerTs,
    });
    const refreshed = await getFlow(ownerAToken, `network_id=${netA}`, { "If-None-Match": first.etag! });
    expect(refreshed.status).toBe(200);
    expect(refreshed.etag).not.toBe(first.etag);
    expect(refreshed.body.cursor).toBe(newerTs);
    expect(refreshed.body.events[0].task_id).toBe(`t_new_after_etag_${stamp}`);

    // Verify existing GET /api/tasks?task_id=...&limit=1 remains completely unchanged for click-to-inspect detail view.
    const detailRes = await fetch(`${base}/api/tasks?network_id=${netA}&task_id=${encodeURIComponent(`t_edge_11_${stamp}`)}&limit=1`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
    });
    expect(detailRes.status).toBe(200);
    const detailBody: any = await detailRes.json();
    expect(detailBody.ok).toBe(true);
    expect(detailBody.tasks).toHaveLength(1);
    expect(detailBody.tasks[0].content).toBe(hugeContent);
    expect(detailBody.tasks[0].result).toBe(hugeResult);
  });
});

describe("#6515 current executions", () => {
  test("counts exact starts outside history and event windows, not submissions, ACKs or stale tasks", async () => {
    const now = Date.now();
    const ago = (mins: number) => formatUtcDbTimestamp(now - mins * 60_000);
    const make = (kind: string, status = "running", target = ALPHA, targetId = ALPHA_ID, mins = 6) => {
      const id = `exec_${kind}_${stamp}`;
      insertTask({ id, from: "hub", to: target, toNodeId: targetId, status, createdAt: ago(mins) });
      return id;
    };
    const started = make("consumed", "acked", ALPHA, ALPHA_ID, 130);
    const long = make("long", "running", ALPHA, ALPHA_ID, 1500);
    const stale = make("stale", "running", ALPHA, ALPHA_ID, 1600);
    const terminal = make("done", "replied");
    const hidden = make("beta", "delivered", BETA, BETA_ID);
    db.run("UPDATE tasks SET consumed_at=created_at WHERE task_id IN (?1, ?2, ?3, ?4, ?5)", [started, long, stale, terminal, hidden]);
    db.run("UPDATE tasks SET last_activity_at=?1 WHERE task_id=?2", [ago(3), long]);
    const notStarted = make("claim", "acked");
    db.run("UPDATE tasks SET started_at=created_at, runtime_submitted_at=created_at WHERE task_id=?1", [notStarted]);
    const queued = make("queue");
    db.run("INSERT INTO task_queue_receipts (task_id, inbox_id, phase_no, budget_ms, snapshot) VALUES (?1, ?2, 1, 1000, ?3)",
      [queued, queued, JSON.stringify({ version: 1, phase: "delayed" })]);
    db.run("UPDATE tasks SET expires_at=?1 WHERE task_id=?2", [ago(1), make("expired", "created")]);
    const cross = `cross_${stamp}`;
    insertTask({ id: cross, from: "hub", to: ALPHA, toNodeId: OTHER_ID, networkId: netB, createdAt: ago(1) });
    db.run("UPDATE tasks SET consumed_at=created_at WHERE task_id=?1", [cross]);
    const query = `network_id=${netA}&limit=1&window_minutes=1`;
    const live = query + "&include_execution=1";
    expect((await getFlow(ownerAToken, query)).body.execution).toBeUndefined();
    expect((await getFlow(nodeAlphaToken, live)).body.execution).toBeUndefined();
    expect((await getFlow(ownerBToken, live)).status).toBe(403);
    const first = await getFlow(ownerAToken, live);
    expect(first.body.execution).toMatchObject({ network_id: netA, target: null, version: 1, executing: 3, waiting: 1, queued: 1, partial: false });
    expect(first.body.execution.nodes).toHaveLength(2);
    const restricted = (await getFlow(restrictedMemberToken, live)).body.execution;
    expect(restricted).toMatchObject({ restricted: true, executing: 2, waiting: 1, queued: 1 });
    expect(JSON.stringify(restricted)).not.toContain(BETA);
    expect(JSON.stringify(restricted)).not.toContain(queued);
    const tasks = async (extra = "") => (await fetch(base + "/api/tasks?" + live + "&to_name=" + ALPHA + "&skip_stats=1" + extra, {
      headers: { Authorization: "Bearer " + ownerAToken },
    })).json() as Promise<any>;
    const chat = await tasks();
    expect(chat.tasks).toHaveLength(1);
    expect(chat.execution).toMatchObject({ target: ALPHA, executing: 2, waiting: 1, queued: 1 });
    expect((await tasks("&from_name=hub")).execution).toBeUndefined();
    const only = await getFlow(ownerAToken, live + "&execution_only=1&to_name=" + ALPHA);
    expect(only.body).toEqual({ ok: true, execution: chat.execution });
    expect((await getFlow(ownerAToken, live + "&execution_only=1")).body).toEqual({ ok: true, execution: first.body.execution });
    expect((await getFlow(ownerAToken, live, { "If-None-Match": first.etag! })).status).toBe(304);
    db.run("UPDATE tasks SET status='replied', completed_at=?1 WHERE task_id=?2", [ago(2), started]);
    const changed = await getFlow(ownerAToken, live, { "If-None-Match": first.etag! });
    expect(changed.status).toBe(200);
    expect(changed.body.execution.executing).toBe(2);
    expect((await tasks()).execution.executing).toBe(1);
  });

  test("requires fresh work evidence and a scoped human read, preserving legacy payloads", async () => {
    const { executionProjection, executionQuery } = await import("./task-execution-summary.js");
    const { reportTaskStageMemory } = await import("./task-stage-memory.js");
    const now = Date.now();
    const scope = { networkId: netA, networkIds: null };
    const qs = new URLSearchParams({ network_id: netA, include_execution: "1" });
    for (const stage of ["starting", "thinking", "tool", "responding"]) {
      const id = stage + "_" + stamp;
      insertTask({ id, from: "hub", to: ALPHA, toNodeId: ALPHA_ID, status: "running", createdAt: formatUtcDbTimestamp(now) });
      const pushed = reportTaskStageMemory({ tokenId: "fixture", networkId: netA, nodeToken: true, taskId: id, stage }, {
        resolveCaller: () => ({ ok: true, kind: "node", nodeId: ALPHA_ID, alias: ALPHA, networkId: netA } as const),
        pushDeps: { pushToSession: () => {}, pushToObserver: () => {} },
      });
      expect(pushed.ok).toBe(true);
    }
    expect(executionProjection(db, scope, qs, true).execution).toMatchObject({ executing: 3, waiting: 1, queued: 0 });
    expect(executionProjection(db, scope, qs, false)).toEqual({});
    expect(executionProjection(db, { networkId: null, networkIds: [netA] }, qs, true)).toEqual({});
    expect(executionProjection(db, { networkId: netB, networkIds: null }, qs, true)).toEqual({});
    const { sql, args } = executionQuery(scope, ALPHA, now);
    expect(sqliteToPostgres(sql)).toContain("$3");
    if (!process.env.COMMHUB_TEST_PG_URL) {
      const plan = db.all<any>("EXPLAIN QUERY PLAN " + sql, ...args);
      expect(JSON.stringify(plan)).toContain("idx_tasks_open_activity");
    }
  });
});
