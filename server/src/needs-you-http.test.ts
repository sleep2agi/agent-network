// #6130 (PR 1, Hub) — Unit + HTTP integration + permission boundary + PG SQL tests for GET /api/needs-you.
//
// Run (SQLite): cd server && bun run test --file=server/src/needs-you-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/needs-you-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { replaceAgentGrants } from "./agent-access.js";
import { sqliteToPostgres, type DbAdapter } from "./db-adapter.js";
import { db } from "./db.js";
import {
  formatNeedsYouUtcTimestamp,
  parseNeedsYouQuery,
  queryNeedsYou,
  selectNeedsYouItems,
  summarizeNeedsYouText,
  validateNeedsYouQuery,
  type NeedsYouItem,
} from "./needs-you.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let netA = "";
let netB = "";
let ownerAId = "";
let ownerAName = "";
let ownerAToken = "";
let memberAId = "";
let memberAName = "";
let memberAToken = "";
let restrictedAId = "";
let restrictedAName = "";
let restrictedAToken = "";
let ownerBId = "";
let ownerBName = "";
let ownerBToken = "";
let nodeTokenA = "";

const NODE_ERR = `ny6130-err-${stamp}`;
const NODE_AGY = `ny6130-agy-${stamp}`;
const NODE_SEC = `ny6130-sec-${stamp}`;
const NODE_OK = `ny6130-ok-${stamp}`;
const NODE_DEL = `ny6130-del-${stamp}`;
const NODE_B_SEC = `ny6130-bsec-${stamp}`;

const NODE_ERR_ID = `n_ny6130_err_${stamp}`;
const NODE_AGY_ID = `n_ny6130_agy_${stamp}`;
const NODE_SEC_ID = `n_ny6130_sec_${stamp}`;
const NODE_OK_ID = `n_ny6130_ok_${stamp}`;
const NODE_DEL_ID = `n_ny6130_del_${stamp}`;
const NODE_B_SEC_ID = `n_ny6130_bsec_${stamp}`;

async function getNeedsYou(token: string | null, query = "", headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/api/needs-you${query ? `?${query}` : ""}`, {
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
    text,
    body: text ? JSON.parse(text) : null,
  };
}

function seedNode(opts: {
  nodeId: string;
  alias: string;
  networkId: string;
  ownerUserId: string;
  status?: string;
  task?: string | null;
  snapshot?: Record<string, unknown> | null;
  lifecycleState?: string;
  updatedAt?: string;
}) {
  const ts = opts.updatedAt ?? formatNeedsYouUtcTimestamp(Date.now() - 60_000);
  db.run(
    `INSERT INTO nodes (
       node_id, node_name, alias, runtime, network_id, owner_user_id,
       lifecycle_state, config_snapshot, created_at, updated_at
     ) VALUES (?1, ?2, ?2, 'codex', ?3, ?4, ?5, ?6, ?7, ?7)`,
    [
      opts.nodeId,
      opts.alias,
      opts.networkId,
      opts.ownerUserId,
      opts.lifecycleState ?? "active",
      opts.snapshot ? JSON.stringify(opts.snapshot) : null,
      ts,
    ],
  );
  if (opts.status) {
    db.run(
      `INSERT INTO sessions (
         resume_id, alias, status, task, node_id, network_id, updated_at, last_seen_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
      [`res_${opts.nodeId}`, opts.alias, opts.status, opts.task ?? null, opts.nodeId, opts.networkId, ts],
    );
  }
}

function clearDynamicRows() {
  db.run("DELETE FROM user_inbox WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM skillhub_skills WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM tasks WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM sessions WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM nodes WHERE network_id IN (?1, ?2)", [netA, netB]);
}

beforeAll(async () => {
  // First registered user on a fresh DB becomes Hub super-admin; bootstrap one first so
  // ownerA, memberA, restrictedA, and ownerB are ordinary non-super-admin accounts.
  const boot = register(`ny6130_boot_${stamp}`, "Ny6130-Boot-0!", undefined, "bootAdmin");
  expect(boot.ok).toBe(true);

  ownerAName = `ny6130_owner_a_${stamp}`;
  const regOwnerA = register(ownerAName, "Ny6130-Owner-A1!", undefined, "ownerA");
  expect(regOwnerA.ok).toBe(true);
  netA = regOwnerA.network_id!;
  ownerAId = regOwnerA.user!.user_id;
  ownerAToken = regOwnerA.token!;

  memberAName = `ny6130_member_a_${stamp}`;
  const regMemberA = register(memberAName, "Ny6130-Member-A1!", undefined, "memberA");
  expect(regMemberA.ok).toBe(true);
  memberAId = regMemberA.user!.user_id;
  memberAToken = regMemberA.token!;
  expect(addNetworkMember(netA, memberAId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  restrictedAName = `ny6130_restr_a_${stamp}`;
  const regRestrA = register(restrictedAName, "Ny6130-Restr-A1!", undefined, "restrA");
  expect(regRestrA.ok).toBe(true);
  restrictedAId = regRestrA.user!.user_id;
  restrictedAToken = regRestrA.token!;
  expect(addNetworkMember(netA, restrictedAId, "member", ownerAId, { agentAccess: "granted" }).ok).toBe(true);

  ownerBName = `ny6130_owner_b_${stamp}`;
  const regOwnerB = register(ownerBName, "Ny6130-Owner-B1!", undefined, "ownerB");
  expect(regOwnerB.ok).toBe(true);
  netB = regOwnerB.network_id!;
  ownerBId = regOwnerB.user!.user_id;
  ownerBToken = regOwnerB.token!;

  // Create a node token for NODE_ERR in netA to verify node tokens receive 403.
  const tokNode = createNetworkTokenForNode(ownerAId, netA, NODE_ERR, NODE_ERR_ID);
  expect(tokNode.ok).toBe(true);
  nodeTokenA = tokNode.token!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(() => {
  clearDynamicRows();
});

afterAll(() => {
  try { server?.stop(true); } catch {}
});

describe("#6130 needs-you pure helpers", () => {
  test("parseNeedsYouQuery defaults to 30 and clamps to [1, 50]", () => {
    expect(parseNeedsYouQuery(new URLSearchParams())).toEqual({ limit: 30 });
    expect(parseNeedsYouQuery(new URLSearchParams("limit=0"))).toEqual({ limit: 1 });
    expect(parseNeedsYouQuery(new URLSearchParams("limit=-5"))).toEqual({ limit: 1 });
    expect(parseNeedsYouQuery(new URLSearchParams("limit=999"))).toEqual({ limit: 50 });
    expect(parseNeedsYouQuery(new URLSearchParams("limit=12.9"))).toEqual({ limit: 12 });
    expect(parseNeedsYouQuery(new URLSearchParams("limit=abc"))).toEqual({ limit: 30 });
  });

  test("summarizeNeedsYouText flattens whitespace, redacts tokens, and caps to <= 90 chars", () => {
    const raw = "第一行\n\t携带凭据 ntok_secret1234567890abcdef 和 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 与 ghp_1234567890abcdefghij1234567890abcd\r\n" + "字".repeat(120);
    const out = summarizeNeedsYouText(raw);
    expect(out).not.toContain("\n");
    expect(out).not.toContain("\r");
    expect(out).not.toContain("\t");
    expect(out).not.toContain("ntok_secret1234567890abcdef");
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(out).not.toContain("ghp_1234567890abcdefghij1234567890abcd");
    expect(Array.from(out).length).toBeLessThanOrEqual(90);
    expect(out.endsWith("…")).toBe(true);
  });

  test("#6158 validateNeedsYouQuery validates optional kind and rejects invalid_kind", () => {
    expect(validateNeedsYouQuery(new URLSearchParams())).toEqual({ ok: true, params: { limit: 30 } });
    expect(validateNeedsYouQuery(new URLSearchParams("kind="))).toEqual({ ok: true, params: { limit: 30 } });
    expect(validateNeedsYouQuery(new URLSearchParams("kind=%20%20"))).toEqual({ ok: true, params: { limit: 30 } });
    expect(validateNeedsYouQuery(new URLSearchParams("kind=reply&limit=15"))).toEqual({ ok: true, params: { limit: 15, kind: "reply" } });
    expect(validateNeedsYouQuery(new URLSearchParams("kind=alert"))).toEqual({ ok: true, params: { limit: 30, kind: "alert" } });
    expect(validateNeedsYouQuery(new URLSearchParams("kind=approval"))).toEqual({ ok: true, params: { limit: 30, kind: "approval" } });
    expect(validateNeedsYouQuery(new URLSearchParams("kind=failed_task"))).toEqual({ ok: true, params: { limit: 30, kind: "failed_task" } });
    expect(validateNeedsYouQuery(new URLSearchParams("kind=failed_tasks"))).toEqual({ ok: false, error: "invalid_kind" });
    expect(validateNeedsYouQuery(new URLSearchParams("kind=bogus"))).toEqual({ ok: false, error: "invalid_kind" });
  });

  test("#6158 selectNeedsYouItems prevents category starvation on default slice and filters cleanly by kind", () => {
    const baseMs = Date.UTC(2026, 11, 12, 12, 0, 0);
    const makeItem = (kind: NeedsYouItem["kind"], idx: number, minAgo: number): NeedsYouItem => ({
      kind,
      id: `${kind}_${String(idx).padStart(2, "0")}`,
      title: `${kind} ${idx}`,
      preview: "p",
      alias: "a",
      node_id: null,
      action_target: { kind: "chat", alias: "a", node_id: null },
      at: formatNeedsYouUtcTimestamp(baseMs - minAgo * 60_000),
    });

    const buckets = {
      reply: Array.from({ length: 20 }, (_, i) => makeItem("reply", i + 1, i + 1)),
      alert: Array.from({ length: 13 }, (_, i) => makeItem("alert", i + 1, 21 + i)),
      approval: Array.from({ length: 10 }, (_, i) => makeItem("approval", i + 1, 34 + i)),
      failed_task: Array.from({ length: 6 }, (_, i) => makeItem("failed_task", i + 1, 44 + i)),
    };

    // Unfiltered default limit=30: every non-zero category reserves >= 3 newest items, total=30, newest-first
    const fair = selectNeedsYouItems(buckets, 30);
    expect(fair).toHaveLength(30);
    const countKind = (k: NeedsYouItem["kind"]) => fair.filter((i) => i.kind === k).length;
    expect(countKind("reply")).toBe(20);
    expect(countKind("alert")).toBe(4);
    expect(countKind("approval")).toBe(3);
    expect(countKind("failed_task")).toBe(3);
    expect(fair.filter((i) => i.kind === "failed_task").map((i) => i.id)).toEqual([
      "failed_task_01",
      "failed_task_02",
      "failed_task_03",
    ]);
    for (let i = 1; i < fair.length; i++) {
      expect(fair[i - 1]!.at >= fair[i]!.at).toBe(true);
    }

    // Filtered by kind=failed_task: returns all 6 failed tasks
    const onlyFailed = selectNeedsYouItems(buckets, 30, "failed_task");
    expect(onlyFailed).toHaveLength(6);
    expect(onlyFailed.every((i) => i.kind === "failed_task")).toBe(true);
    expect(onlyFailed[0]!.id).toBe("failed_task_01");
  });
});

describe("#6130 GET /api/needs-you HTTP integration", () => {
  test("rejects unauthenticated (401) and node tokens (403 user_token_required)", async () => {
    const unauth = await getNeedsYou(null);
    expect(unauth.status).toBe(401);

    const asNode = await getNeedsYou(nodeTokenA, `network_id=${netA}`);
    expect(asNode.status).toBe(403);
    expect(asNode.body?.error).toBe("user_token_required");
  });

  test("aggregates all 4 queues, enforces 90-char redaction, 24h failed window, deleted exclusion, and limit cap", async () => {
    const now = Date.now();
    const ts = (minAgo: number) => formatNeedsYouUtcTimestamp(now - minAgo * 60_000);

    // 1) Visible nodes: 3 alerts (error, agy needs_login, missing_secret_keys) + healthy + offline + deleted
    seedNode({ nodeId: NODE_ERR_ID, alias: NODE_ERR, networkId: netA, ownerUserId: ownerAId, status: "error", task: "crash with ntok_1234567890abcdef1234", updatedAt: ts(10) });
    seedNode({ nodeId: NODE_AGY_ID, alias: NODE_AGY, networkId: netA, ownerUserId: ownerAId, status: "idle", snapshot: { agy_login_state: "needs_login" }, updatedAt: ts(8) });
    seedNode({ nodeId: NODE_SEC_ID, alias: NODE_SEC, networkId: netA, ownerUserId: ownerAId, status: "idle", snapshot: { missing_secret_keys: ["OPENAI_API_KEY", "GITHUB_TOKEN", "bad key!"] }, updatedAt: ts(6) });
    seedNode({ nodeId: NODE_OK_ID, alias: NODE_OK, networkId: netA, ownerUserId: ownerAId, status: "idle", snapshot: { agy_login_state: "logged_in" }, updatedAt: ts(5) });
    seedNode({ nodeId: `n_off_${stamp}`, alias: `ny6130-off-${stamp}`, networkId: netA, ownerUserId: ownerAId, status: "offline", updatedAt: ts(5) });
    seedNode({ nodeId: NODE_DEL_ID, alias: NODE_DEL, networkId: netA, ownerUserId: ownerAId, status: "error", snapshot: { agy_login_state: "needs_login", missing_secret_keys: ["DELETED_KEY"] }, lifecycleState: "deleted", updatedAt: ts(1) });

    // 2) Replies in user_inbox (2 unread + 1 acked ignored)
    db.run(
      `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, acked, created_at)
       VALUES (?1, ?2, ?3, ?4, 'info', ?5, ?6, 0, ?7)`,
      [
        `dm_unread_1_${stamp}`, netA, ownerAId, NODE_ERR,
        "请审批发版\n第二行",
        "需要你确认方案，附带泄露测试 utok_abcdefghijklmnopqrstuvwxyz123456 " + "长".repeat(120),
        ts(2),
      ],
    );
    db.run(
      `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, acked, created_at)
       VALUES (?1, ?2, ?3, ?4, 'human_dm', NULL, ?5, 0, ?6)`,
      [`dm_unread_2_${stamp}`, netA, ownerAId, memberAName, "有空看下这个 PR 吗？", ts(12)],
    );
    db.run(
      `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, acked, created_at)
       VALUES (?1, ?2, ?3, ?4, 'info', '已读', '不应出现', 1, ?5)`,
      [`dm_acked_${stamp}`, netA, ownerAId, NODE_OK, ts(1)],
    );

    // 3) Pending SkillHub skill (1 pending + 1 published ignored)
    db.run(
      `INSERT INTO skillhub_skills (skill_id, network_id, slug, name, description, version, content, content_hash, status, source_type, source_alias, created_at, updated_at)
       VALUES (?1, ?2, 'deploy-guard', 'Deploy Guard', '检查生产发布清单\n含换行', '1.0.0', '# skill', 'hash1', 'pending', 'node', ?3, ?4, ?4)`,
      [`sk_pend_${stamp}`, netA, NODE_OK, ts(3)],
    );
    db.run(
      `INSERT INTO skillhub_skills (skill_id, network_id, slug, name, description, version, content, content_hash, status, source_type, source_alias, created_at, updated_at)
       VALUES (?1, ?2, 'already-pub', 'Published Skill', '已发布', '1.0.0', '# pub', 'hash2', 'published', 'node', ?3, ?4, ?4)`,
      [`sk_pub_${stamp}`, netA, NODE_OK, ts(1)],
    );

    // 4) Failed / expired tasks sent by ownerA within 24h (+ old >24h + replied + other user + node-sent excluded)
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'failed', '原始任务内容', '失败原因: Bearer secret_token_value_1234567890', ?5, ?5, ?6)`,
      [`t_fail_${stamp}`, ownerAName, NODE_OK_ID, NODE_OK, ts(4), netA],
    );
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'expired', '超时任务内容', NULL, ?5, ?5, ?6)`,
      [`t_exp_${stamp}`, ownerAName, NODE_OK_ID, NODE_OK, ts(7), netA],
    );
    // Older than 24h → excluded
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'failed', 'old fail', 'old', ?5, ?5, ?6)`,
      [`t_old_${stamp}`, ownerAName, NODE_OK_ID, NODE_OK, ts(25 * 60), netA],
    );
    // Replied → excluded
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'replied', 'ok task', 'done', ?5, ?5, ?6)`,
      [`t_ok_${stamp}`, ownerAName, NODE_OK_ID, NODE_OK, ts(1), netA],
    );
    // Sent by another user → excluded
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'failed', 'other user fail', 'boom', ?5, ?5, ?6)`,
      [`t_other_${stamp}`, memberAName, NODE_OK_ID, NODE_OK, ts(1), netA],
    );
    // Sent by an agent node (from_node_id IS NOT NULL) → excluded
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, ?2, ?3, ?4, ?5, 'failed', 'node sent fail', 'boom', ?6, ?6, ?7)`,
      [`t_node_sent_${stamp}`, NODE_ERR_ID, ownerAName, NODE_OK_ID, NODE_OK, ts(1), netA],
    );

    const res = await getNeedsYou(ownerAToken, `network_id=${netA}`);
    expect(res.status).toBe(200);
    expect(res.etag).toBeTruthy();
    expect(res.body.ok).toBe(true);
    expect(res.body.counts).toEqual({ replies: 2, alerts: 3, approvals: 1, failed_tasks: 2 });
    expect(res.body.total).toBe(8);
    expect(res.body.items).toHaveLength(8);

    // Exact item schema, descending timestamps, single-line <= 90 chars, zero raw tokens
    const expectedKeys = ["action_target", "alias", "at", "id", "kind", "node_id", "preview", "title"];
    let prevAt = "9999-99-99 99:99:99";
    for (const item of res.body.items) {
      expect(Object.keys(item).sort()).toEqual(expectedKeys);
      expect(item.at <= prevAt).toBe(true);
      prevAt = item.at;
      expect(item.title).not.toContain("\n");
      expect(item.preview).not.toContain("\n");
      expect(Array.from(item.title).length).toBeLessThanOrEqual(90);
      expect(Array.from(item.preview).length).toBeLessThanOrEqual(90);
    }
    expect(res.text).not.toContain("utok_abcdefghijklmnopqrstuvwxyz123456");
    expect(res.text).not.toContain("ntok_1234567890abcdef1234");
    expect(res.text).not.toContain("secret_token_value_1234567890");
    expect(res.text).not.toContain("DELETED_KEY");
    expect(res.text).not.toContain("bad key!");

    const secAlert = res.body.items.find((i: any) => i.id === `alert:${NODE_SEC_ID}`);
    expect(secAlert).toBeTruthy();
    expect(secAlert.action_target).toEqual({ kind: "node", alias: NODE_SEC, node_id: NODE_SEC_ID, reason: "missing_secrets" });
    expect(secAlert.preview).toContain("OPENAI_API_KEY");

    const skillItem = res.body.items.find((i: any) => i.kind === "approval");
    expect(skillItem.action_target).toEqual({ kind: "skill_review", skill_id: `sk_pend_${stamp}`, slug: "deploy-guard", version: "1.0.0" });

    // limit=3 keeps exact total & counts while slicing items to newest 3
    const capped = await getNeedsYou(ownerAToken, `network_id=${netA}&limit=3`);
    expect(capped.status).toBe(200);
    expect(capped.body.total).toBe(8);
    expect(capped.body.counts).toEqual({ replies: 2, alerts: 3, approvals: 1, failed_tasks: 2 });
    expect(capped.body.items).toHaveLength(3);
    expect(capped.body.items.map((i: any) => i.id)).toEqual(res.body.items.slice(0, 3).map((i: any) => i.id));
  });

  test("#5867 & #563 permission boundary: plain member never sees missing_secret_keys or pending skills; restricted member only sees granted nodes", async () => {
    const now = Date.now();
    const ts = (minAgo: number) => formatNeedsYouUtcTimestamp(now - minAgo * 60_000);

    seedNode({ nodeId: NODE_ERR_ID, alias: NODE_ERR, networkId: netA, ownerUserId: ownerAId, status: "error", updatedAt: ts(5) });
    seedNode({ nodeId: NODE_AGY_ID, alias: NODE_AGY, networkId: netA, ownerUserId: ownerAId, status: "idle", snapshot: { agy_login_state: "needs_login" }, updatedAt: ts(4) });
    seedNode({ nodeId: NODE_SEC_ID, alias: NODE_SEC, networkId: netA, ownerUserId: ownerAId, status: "idle", snapshot: { missing_secret_keys: ["SECRET_PROD_KEY"] }, updatedAt: ts(3) });

    // Grant restrictedA ONLY NODE_ERR (not NODE_AGY or NODE_SEC).
    expect(replaceAgentGrants({
      networkId: netA,
      userId: restrictedAId,
      grants: [NODE_ERR_ID],
      actorUserId: ownerAId,
    }).ok).toBe(true);

    db.run(
      `INSERT INTO skillhub_skills (skill_id, network_id, slug, name, description, version, content, content_hash, status, source_type, source_alias, created_at, updated_at)
       VALUES (?1, ?2, 'admin-only-skill', 'Admin Skill', 'pending review', '1.0.0', '# s', 'h', 'pending', 'node', ?3, ?4, ?4)`,
      [`sk_admin_${stamp}`, netA, NODE_ERR, ts(2)],
    );
    db.run(
      `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, acked, created_at)
       VALUES (?1, ?2, ?3, ?4, 'info', 'Owner private', 'owner only msg', 0, ?5)`,
      [`dm_owner_${stamp}`, netA, ownerAId, NODE_ERR, ts(1)],
    );
    // Failed tasks for restrictedA: one to granted NODE_ERR, one to ungranted NODE_AGY
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'failed', 'to granted', 'err1', ?5, ?5, ?6)`,
      [`t_restr_ok_${stamp}`, restrictedAName, NODE_ERR_ID, NODE_ERR, ts(2), netA],
    );
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'failed', 'to ungranted', 'err2', ?5, ?5, ?6)`,
      [`t_restr_hide_${stamp}`, restrictedAName, NODE_AGY_ID, NODE_AGY, ts(1), netA],
    );

    const ownerRes = await getNeedsYou(ownerAToken, `network_id=${netA}`);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.counts).toEqual({ replies: 1, alerts: 3, approvals: 1, failed_tasks: 0 });
    expect(ownerRes.text).toContain("SECRET_PROD_KEY");
    expect(ownerRes.text).toContain("Admin Skill");

    // Plain member (agent_access=all, role=member): sees NODE_ERR + NODE_AGY, NEVER missing_secret_keys, NEVER pending skills, NEVER owner's inbox
    // Also sending owner's ETag must return 200 (never 304).
    const memberRes = await getNeedsYou(memberAToken, `network_id=${netA}`, { "If-None-Match": ownerRes.etag! });
    expect(memberRes.status).toBe(200);
    expect(memberRes.etag).not.toBe(ownerRes.etag);
    expect(memberRes.body.counts).toEqual({ replies: 0, alerts: 2, approvals: 0, failed_tasks: 0 });
    expect(memberRes.body.items.map((i: any) => i.node_id).sort()).toEqual([NODE_AGY_ID, NODE_ERR_ID].sort());
    expect(memberRes.text).not.toContain("SECRET_PROD_KEY");
    expect(memberRes.text).not.toContain("Admin Skill");
    expect(memberRes.text).not.toContain("owner only msg");

    // Restricted member (granted ONLY NODE_ERR): sees ONLY NODE_ERR alert + failed task to NODE_ERR
    const restrRes = await getNeedsYou(restrictedAToken, `network_id=${netA}`);
    expect(restrRes.status).toBe(200);
    expect(restrRes.body.counts).toEqual({ replies: 0, alerts: 1, approvals: 0, failed_tasks: 1 });
    expect(restrRes.body.items.map((i: any) => i.id).sort()).toEqual([`alert:${NODE_ERR_ID}`, `t_restr_ok_${stamp}`].sort());
    expect(restrRes.text).not.toContain(NODE_AGY);
    expect(restrRes.text).not.toContain("SECRET_PROD_KEY");
    expect(restrRes.text).not.toContain("Admin Skill");
  });

  test("enforces multi-tenant isolation and per-network role scoping for mixed-role users", async () => {
    const ts = formatNeedsYouUtcTimestamp(Date.now() - 120_000);
    seedNode({ nodeId: NODE_SEC_ID, alias: NODE_SEC, networkId: netA, ownerUserId: ownerAId, status: "idle", snapshot: { missing_secret_keys: ["NET_A_KEY"] }, updatedAt: ts });
    seedNode({ nodeId: NODE_B_SEC_ID, alias: NODE_B_SEC, networkId: netB, ownerUserId: ownerBId, status: "idle", snapshot: { missing_secret_keys: ["NET_B_KEY"] }, updatedAt: ts });
    db.run(
      `INSERT INTO skillhub_skills (skill_id, network_id, slug, name, description, version, content, content_hash, status, source_type, source_alias, created_at, updated_at)
       VALUES (?1, ?2, 'netb-skill', 'NetB Pending', 'b', '1.0.0', '# b', 'hb', 'pending', 'node', ?3, ?4, ?4)`,
      [`sk_netb_${stamp}`, netB, NODE_B_SEC, ts],
    );

    // Cross-tenant explicit network_id is denied (403)
    expect((await getNeedsYou(ownerAToken, `network_id=${netB}`)).status).toBe(403);
    expect((await getNeedsYou(ownerBToken, `network_id=${netA}`)).status).toBe(403);

    // ownerB default scope only sees netB
    const resB = await getNeedsYou(ownerBToken);
    expect(resB.status).toBe(200);
    expect(resB.body.counts).toEqual({ replies: 0, alerts: 1, approvals: 1, failed_tasks: 0 });
    expect(resB.text).toContain("NET_B_KEY");
    expect(resB.text).not.toContain("NET_A_KEY");

    // Add ownerA as a plain member in netB → cross-network query sees NET_A_KEY (owner in netA)
    // but NEVER sees NET_B_KEY or NetB Pending (plain member in netB).
    expect(addNetworkMember(netB, ownerAId, "member", ownerBId, { agentAccess: "all" }).ok).toBe(true);
    try {
      const mixed = await getNeedsYou(ownerAToken);
      expect(mixed.status).toBe(200);
      expect(mixed.body.counts).toEqual({ replies: 0, alerts: 1, approvals: 0, failed_tasks: 0 });
      expect(mixed.text).toContain("NET_A_KEY");
      expect(mixed.text).not.toContain("NET_B_KEY");
      expect(mixed.text).not.toContain("NetB Pending");
    } finally {
      db.run("DELETE FROM network_members WHERE network_id = ?1 AND user_id = ?2", [netB, ownerAId]);
    }
  });

  test("returns deterministic ETag 304 when unchanged and 200 with fresh ETag when queue mutates", async () => {
    const ts = formatNeedsYouUtcTimestamp(Date.now() - 60_000);
    db.run(
      `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, acked, created_at)
       VALUES (?1, ?2, ?3, ?4, 'info', 'ETag Test', 'ping', 0, ?5)`,
      [`dm_etag_${stamp}`, netA, ownerAId, NODE_OK, ts],
    );

    const first = await getNeedsYou(ownerAToken, `network_id=${netA}`);
    expect(first.status).toBe(200);
    expect(first.etag).toBeTruthy();
    expect(first.body.total).toBe(1);

    const notMod = await getNeedsYou(ownerAToken, `network_id=${netA}`, { "If-None-Match": first.etag! });
    expect(notMod.status).toBe(304);
    expect(notMod.etag).toBe(first.etag);
    expect(notMod.text).toBe("");

    // Mutate: mark the user_inbox row acked → must return 200 with new ETag and total=0
    db.run("UPDATE user_inbox SET acked = 1 WHERE message_id = ?1", [`dm_etag_${stamp}`]);
    const afterAck = await getNeedsYou(ownerAToken, `network_id=${netA}`, { "If-None-Match": first.etag! });
    expect(afterAck.status).toBe(200);
    expect(afterAck.etag).not.toBe(first.etag);
    expect(afterAck.body.total).toBe(0);
    expect(afterAck.body.counts).toEqual({ replies: 0, alerts: 0, approvals: 0, failed_tasks: 0 });
  });

  test("all SQL queries translate cleanly to PostgreSQL without SQLite-only dialect functions", () => {
    const ts = formatNeedsYouUtcTimestamp(Date.now() - 60_000);
    seedNode({ nodeId: NODE_ERR_ID, alias: NODE_ERR, networkId: netA, ownerUserId: ownerAId, status: "blocked", updatedAt: ts });
    db.run(
      `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, acked, created_at)
       VALUES (?1, ?2, ?3, ?4, 'info', 'PG test', 'hello', 0, ?5)`,
      [`dm_pg_${stamp}`, netA, ownerAId, NODE_ERR, ts],
    );
    db.run(
      `INSERT INTO skillhub_skills (skill_id, network_id, slug, name, description, version, content, content_hash, status, source_type, source_alias, created_at, updated_at)
       VALUES (?1, ?2, 'pg-skill', 'PG Skill', 'desc', '1.0.0', '# pg', 'hpg', 'pending', 'node', ?3, ?4, ?4)`,
      [`sk_pg_${stamp}`, netA, NODE_ERR, ts],
    );
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'failed', 'pg task', 'pg err', ?5, ?5, ?6)`,
      [`t_pg_${stamp}`, ownerAName, NODE_ERR_ID, NODE_ERR, ts, netA],
    );

    const captured: Array<{ sql: string; paramCount: number }> = [];
    const spyDb: DbAdapter = {
      dialect: "sqlite",
      atomicTransactions: db.atomicTransactions,
      transactionalFeaturesRefusal: db.transactionalFeaturesRefusal,
      run: (sql, params) => db.run(sql, params),
      exec: (sql) => db.exec(sql),
      transaction: (fn) => db.transaction(fn),
      close: () => {},
      get: <T = any>(sql: string, ...params: any[]) => {
        captured.push({ sql, paramCount: params.length });
        return db.get<T>(sql, ...params);
      },
      all: <T = any>(sql: string, ...params: any[]) => {
        captured.push({ sql, paramCount: params.length });
        return db.all<T>(sql, ...params);
      },
    };

    const res = queryNeedsYou(
      spyDb,
      { networkId: netA, networkIds: null },
      { userId: ownerAId, username: ownerAName, isAdmin: false, networkRole: () => "owner" },
      { limit: 30 },
    );
    expect(res.total).toBe(4);
    expect(captured.length).toBeGreaterThanOrEqual(8);

    for (const q of captured) {
      const pgSql = sqliteToPostgres(q.sql);
      expect(pgSql).not.toMatch(/\bjulianday\s*\(/i);
      expect(pgSql).not.toMatch(/\bdatetime\s*\(/i);
      expect(pgSql).not.toMatch(/\bjson_extract\s*\(/i);
      expect(pgSql).not.toMatch(/\browid\b/i);
      expect(pgSql).not.toContain("?");
      const refs = [...pgSql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
      if (refs.length > 0) {
        expect(Math.max(...refs)).toBeLessThanOrEqual(q.paramCount);
      }
    }
  });

  test("#6158 ?kind=failed_task returns all 6 older failed tasks under 40 newer replies, default slice avoids starvation, and invalid_kind returns 400", async () => {
    const now = Date.now();
    const ts = (secAgo: number) => formatNeedsYouUtcTimestamp(now - secAgo * 1000);

    seedNode({ nodeId: NODE_OK_ID, alias: NODE_OK, networkId: netA, ownerUserId: ownerAId, status: "idle", updatedAt: ts(300) });
    seedNode({ nodeId: NODE_ERR_ID, alias: NODE_ERR, networkId: netA, ownerUserId: ownerAId, status: "error", updatedAt: ts(120) });

    // 40 newer unread replies (secAgo 1..40)
    for (let i = 1; i <= 40; i++) {
      db.run(
        `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, acked, created_at)
         VALUES (?1, ?2, ?3, ?4, 'info', ?5, ?6, 0, ?7)`,
        [`dm_flood_${i}_${stamp}`, netA, ownerAId, NODE_OK, `Reply ${i}`, `body ${i}`, ts(i)],
      );
    }
    // 6 older failed tasks (secAgo 200..205) — previously completely starved out of Top 30
    for (let i = 1; i <= 6; i++) {
      db.run(
        `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
         VALUES (?1, NULL, ?2, ?3, ?4, 'failed', ?5, ?6, ?7, ?7, ?8)`,
        [`t_starved_${i}_${stamp}`, ownerAName, NODE_OK_ID, NODE_OK, `task ${i}`, `err ${i}`, ts(199 + i), netA],
      );
    }

    // 1) Default unfiltered request (limit=30): counts stay full (40+1+0+6=47), no category starved
    const defRes = await getNeedsYou(ownerAToken, `network_id=${netA}`);
    expect(defRes.status).toBe(200);
    expect(defRes.body.kind).toBeUndefined();
    expect(defRes.body.total).toBe(47);
    expect(defRes.body.counts).toEqual({ replies: 40, alerts: 1, approvals: 0, failed_tasks: 6 });
    expect(defRes.body.items).toHaveLength(30);
    expect(defRes.body.items.filter((i: any) => i.kind === "failed_task").length).toBeGreaterThanOrEqual(3);
    expect(defRes.body.items.filter((i: any) => i.kind === "alert").length).toBe(1);
    expect(defRes.body.items.filter((i: any) => i.kind === "reply").length).toBe(26);
    for (let i = 1; i < defRes.body.items.length; i++) {
      expect(defRes.body.items[i - 1].at >= defRes.body.items[i].at).toBe(true);
    }

    // 2) ?kind=failed_task returns ALL 6 failed tasks while preserving full total & counts
    const failRes = await getNeedsYou(ownerAToken, `network_id=${netA}&kind=failed_task`);
    expect(failRes.status).toBe(200);
    expect(failRes.body.kind).toBe("failed_task");
    expect(failRes.body.total).toBe(47);
    expect(failRes.body.counts).toEqual({ replies: 40, alerts: 1, approvals: 0, failed_tasks: 6 });
    expect(failRes.body.items).toHaveLength(6);
    expect(failRes.body.items.every((i: any) => i.kind === "failed_task")).toBe(true);
    expect(failRes.body.items[0].id).toBe(`t_starved_1_${stamp}`);

    // 3) Empty ?kind= behaves identically to unfiltered default
    const emptyKind = await getNeedsYou(ownerAToken, `network_id=${netA}&kind=`);
    expect(emptyKind.status).toBe(200);
    expect(emptyKind.etag).toBe(defRes.etag);
    expect(emptyKind.body).toEqual(defRes.body);

    // 4) Invalid kind returns 400 invalid_kind
    const badKind = await getNeedsYou(ownerAToken, `network_id=${netA}&kind=unknown_cat`);
    expect(badKind.status).toBe(400);
    expect(badKind.body).toEqual({ ok: false, error: "invalid_kind" });

    // 5) ETag 304 is isolated across kind values
    expect(failRes.etag).toBeTruthy();
    expect(failRes.etag).not.toBe(defRes.etag);
    const fail304 = await getNeedsYou(ownerAToken, `network_id=${netA}&kind=failed_task`, { "If-None-Match": failRes.etag! });
    expect(fail304.status).toBe(304);
    const crossMiss = await getNeedsYou(ownerAToken, `network_id=${netA}&kind=failed_task`, { "If-None-Match": defRes.etag! });
    expect(crossMiss.status).toBe(200);
    const replyRes = await getNeedsYou(ownerAToken, `network_id=${netA}&kind=reply&limit=10`, { "If-None-Match": failRes.etag! });
    expect(replyRes.status).toBe(200);
    expect(replyRes.body.kind).toBe("reply");
    expect(replyRes.body.items).toHaveLength(10);
    expect(replyRes.body.items.every((i: any) => i.kind === "reply")).toBe(true);
  });

  test("#6158 ?kind= enforces #5867 owner/admin & restricted-member isolation and isolates ETag even on empty queues", async () => {
    const now = Date.now();
    const ts = (minAgo: number) => formatNeedsYouUtcTimestamp(now - minAgo * 60_000);

    seedNode({ nodeId: NODE_ERR_ID, alias: NODE_ERR, networkId: netA, ownerUserId: ownerAId, status: "error", updatedAt: ts(5) });
    seedNode({ nodeId: NODE_SEC_ID, alias: NODE_SEC, networkId: netA, ownerUserId: ownerAId, status: "idle", snapshot: { missing_secret_keys: ["TOP_SECRET_KEY"] }, updatedAt: ts(3) });
    db.run(
      `INSERT INTO skillhub_skills (skill_id, network_id, slug, name, description, version, content, content_hash, status, source_type, source_alias, created_at, updated_at)
       VALUES (?1, ?2, 'priv-skill', 'Private Pending Skill', 'desc', '1.0.0', '# s', 'h', 'pending', 'node', ?3, ?4, ?4)`,
      [`sk_priv_${stamp}`, netA, NODE_ERR, ts(2)],
    );
    expect(replaceAgentGrants({
      networkId: netA,
      userId: restrictedAId,
      grants: [NODE_ERR_ID],
      actorUserId: ownerAId,
    }).ok).toBe(true);
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'failed', 'granted fail', 'e1', ?5, ?5, ?6)`,
      [`t_r6158_ok_${stamp}`, restrictedAName, NODE_ERR_ID, NODE_ERR, ts(2), netA],
    );
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, status, content, result, created_at, completed_at, network_id)
       VALUES (?1, NULL, ?2, ?3, ?4, 'failed', 'hidden fail', 'e2', ?5, ?5, ?6)`,
      [`t_r6158_hide_${stamp}`, restrictedAName, NODE_SEC_ID, NODE_SEC, ts(1), netA],
    );

    // Plain member asking ?kind=approval sees 0 approvals; ?kind=alert never leaks missing_secret_keys
    const memberApp = await getNeedsYou(memberAToken, `network_id=${netA}&kind=approval`);
    expect(memberApp.status).toBe(200);
    expect(memberApp.body.counts.approvals).toBe(0);
    expect(memberApp.body.items).toEqual([]);
    expect(memberApp.text).not.toContain("Private Pending Skill");

    const memberAlert = await getNeedsYou(memberAToken, `network_id=${netA}&kind=alert`);
    expect(memberAlert.status).toBe(200);
    expect(memberAlert.body.items.map((i: any) => i.node_id)).toEqual([NODE_ERR_ID]);
    expect(memberAlert.text).not.toContain("TOP_SECRET_KEY");

    // Restricted member asking ?kind=failed_task only sees granted NODE_ERR task
    const restrFail = await getNeedsYou(restrictedAToken, `network_id=${netA}&kind=failed_task`);
    expect(restrFail.status).toBe(200);
    expect(restrFail.body.counts.failed_tasks).toBe(1);
    expect(restrFail.body.items.map((i: any) => i.id)).toEqual([`t_r6158_ok_${stamp}`]);

    // Empty inbox ETag isolation between unfiltered and ?kind=failed_task (ownerB has 0 items)
    const emptyAll = await getNeedsYou(ownerBToken, `network_id=${netB}`);
    const emptyKind = await getNeedsYou(ownerBToken, `network_id=${netB}&kind=failed_task`, { "If-None-Match": emptyAll.etag! });
    expect(emptyAll.status).toBe(200);
    expect(emptyKind.status).toBe(200);
    expect(emptyKind.etag).not.toBe(emptyAll.etag);
  });
});
