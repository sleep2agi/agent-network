// #6423 — Eliminate ~300ms event-loop stalls on GET /api/messages?scope=user&limit=le50.
//
// Root causes verified on 120k inbox + 15k user_inbox:
// 1. Hub 0.9.10 (#6409) added idx_inbox_network_from_created(network_id, from_session, created_at DESC).
//    SQLite's planner picked it for Q5 (inbox unread GROUP BY from_session) to skip TEMP B-TREE,
//    scanning all 112k+ network inbox rows (~312ms/req -> 2.4s–15s event-loop stalls under concurrency).
//    Fixed by covering composite index idx_inbox_pending_session_net_from(session_name, acked, network_id, from_session, type).
// 2. Q2/Q3 (user_inbox unread COUNT & GROUP BY from_session) picked idx_user_inbox_dm (no acked column),
//    scanning all acked + unacked rows twice (~34ms + ~35ms).
//    Fixed by partial covering index idx_user_inbox_pending_user_net_from(user_id, network_id, from_session, kind) WHERE acked = 0.
// 3. Q1/Q1b (user_inbox list / unacked=1 multi-network miss) lacked network_id in created_at DESC indexes (~35ms on empty-net miss).
//    Fixed by idx_user_inbox_user_net_created and partial idx_user_inbox_pending_user_net_created.
//
// Run (SQLite): cd server && COMMHUB_DB=:memory: bun test src/user-inbox-messages-6423-http.test.ts

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { addNetworkMember, register } from "./auth.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { db } from "./db.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let ownerUserId = "";
let ownerUsername = "";
let ownerToken = "";
let netMain = "";
let netEmpty = "";
let netCollide = "";
let netForeign = "";

let collideUserId = "";
let collideUsername = "";
let collideToken = "";

async function getUserMessages(token: string | null, query = "", headers: Record<string, string> = {}) {
  const qs = query ? `scope=user&${query}` : "scope=user";
  const res = await fetch(`${base}/api/messages?${qs}`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });
  const text = await res.text();
  return {
    status: res.status,
    etag: res.headers.get("etag"),
    body: text ? JSON.parse(text) : null,
  };
}

function explain(sql: string, ...params: unknown[]): string {
  return db
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
    .map((r) => r.detail)
    .join(" | ");
}

beforeAll(async () => {
  const boot = register(`u6423_boot_${stamp}`, "U6423-Boot-0!", undefined, "boot6423");
  expect(boot.ok).toBe(true);

  ownerUsername = `u6423_owner_${stamp}`;
  const regOwner = register(ownerUsername, "U6423-Owner-1!", undefined, "owner6423");
  expect(regOwner.ok).toBe(true);
  ownerUserId = regOwner.user!.user_id;
  ownerToken = regOwner.token!;
  netMain = regOwner.network_id!;

  // Second network where owner is a member but has 0 messages (multi-network miss case).
  const regEmptyOwner = register(`u6423_empty_${stamp}`, "U6423-Empty-1!", undefined, "empty6423");
  expect(regEmptyOwner.ok).toBe(true);
  netEmpty = regEmptyOwner.network_id!;
  expect(addNetworkMember(netEmpty, ownerUserId, "member", regEmptyOwner.user!.user_id).ok).toBe(true);

  // Foreign network where owner is NOT a member (403 isolation check).
  const regForeign = register(`u6423_foreign_${stamp}`, "U6423-Foreign-1!", undefined, "foreign6423");
  expect(regForeign.ok).toBe(true);
  netForeign = regForeign.network_id!;

  // Collision user whose username matches a node alias in netCollide.
  collideUsername = `u6423_col_${stamp}`;
  const regCol = register(collideUsername, "U6423-Col-1!", undefined, "col6423");
  expect(regCol.ok).toBe(true);
  collideUserId = regCol.user!.user_id;
  collideToken = regCol.token!;
  netCollide = regCol.network_id!;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, lifecycle_state)
     VALUES (?1, ?2, ?2, 'codex', ?3, ?4, 'active')`,
    [`n_col_${stamp}`, collideUsername, netCollide, collideUserId],
  );

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

afterAll(() => {
  try { server?.stop(true); } catch {}
  const nets = [netMain, netEmpty, netCollide, netForeign].filter(Boolean);
  if (nets.length) {
    const ph = nets.map((_, i) => `?${i + 1}`).join(", ");
    try { db.run(`DELETE FROM inbox WHERE network_id IN (${ph})`, nets); } catch {}
    try { db.run(`DELETE FROM user_inbox WHERE network_id IN (${ph})`, nets); } catch {}
    try { db.run(`DELETE FROM nodes WHERE network_id IN (${ph})`, nets); } catch {}
    try { db.run(`DELETE FROM sessions WHERE network_id IN (${ph})`, nets); } catch {}
    try { db.run(`DELETE FROM network_members WHERE network_id IN (${ph})`, nets); } catch {}
    try { db.run(`DELETE FROM networks WHERE network_id IN (${ph})`, nets); } catch {}
  }
});

describe("#6423 indexes & EXPLAIN QUERY PLAN", () => {
  test("required composite & partial covering indexes exist and translate cleanly to PostgreSQL", () => {
    const expectedIndexes = [
      "idx_inbox_pending_session_net_from",
      "idx_user_inbox_user_created",
      "idx_user_inbox_user_net_created",
      "idx_user_inbox_pending_user_net_created",
      "idx_user_inbox_pending_user_net_from",
    ];
    for (const name of expectedIndexes) {
      const row = db.get<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = ?1",
        name,
      );
      expect(row?.name).toBe(name);
      expect(sqliteToPostgres(row!.sql)).toContain(name);
    }
  });

  test("all GET /api/messages?scope=user queries hit covering/composite indexes with no full-network scan", () => {
    // Q1: user_inbox list (single net, all) -> idx_user_inbox_user_net_created, no TEMP B-TREE
    const pQ1 = explain(
      `SELECT message_id FROM user_inbox WHERE user_id = ?1 AND network_id = ?2 ORDER BY created_at DESC LIMIT ?3`,
      ownerUserId,
      netMain,
      50,
    );
    expect(pQ1).toContain("idx_user_inbox_user_net_created");
    expect(pQ1).not.toContain("TEMP B-TREE");

    // Q1b: user_inbox list (single net, unacked=1) -> idx_user_inbox_pending_user_net_created, no TEMP B-TREE
    const pQ1b = explain(
      `SELECT message_id FROM user_inbox WHERE user_id = ?1 AND acked = 0 AND network_id = ?2 ORDER BY created_at DESC LIMIT ?3`,
      ownerUserId,
      netMain,
      50,
    );
    expect(pQ1b).toContain("idx_user_inbox_pending_user_net_created");
    expect(pQ1b).not.toContain("TEMP B-TREE");

    // Q2: user_inbox unread count (single net) -> COVERING partial index, never idx_user_inbox_dm
    const pQ2 = explain(
      `SELECT COUNT(*) AS cnt FROM user_inbox WHERE user_id = ?1 AND acked = 0 AND network_id = ?2`,
      ownerUserId,
      netMain,
    );
    expect(pQ2).toContain("COVERING INDEX");
    expect(pQ2).not.toContain("idx_user_inbox_dm");

    // Q3: user_inbox unread byAgent (single net) -> COVERING idx_user_inbox_pending_user_net_from, no TEMP B-TREE
    const pQ3 = explain(
      `SELECT from_session AS agent, COUNT(*) AS n FROM user_inbox WHERE user_id = ?1 AND acked = 0 AND kind != 'human_dm' AND network_id = ?2 GROUP BY from_session`,
      ownerUserId,
      netMain,
    );
    expect(pQ3).toContain("COVERING INDEX idx_user_inbox_pending_user_net_from");
    expect(pQ3).not.toContain("TEMP B-TREE");
    expect(pQ3).not.toContain("idx_user_inbox_dm");

    // Q5: inbox unread byAgent (single net) -> COVERING idx_inbox_pending_session_net_from,
    // NEVER idx_inbox_network_from_created (the 0.9.10 300ms regression!), and NO TEMP B-TREE
    const pQ5 = explain(
      `SELECT from_session AS agent, COUNT(*) AS n FROM inbox WHERE session_name = ?1 AND acked = 0 AND type IN ('reply', 'task', 'message') AND network_id = ?2 GROUP BY from_session`,
      ownerUsername,
      netMain,
    );
    expect(pQ5).toContain("COVERING INDEX idx_inbox_pending_session_net_from");
    expect(pQ5).not.toContain("idx_inbox_network_from_created");
    expect(pQ5).not.toContain("TEMP B-TREE");

    // Q5b (multi-net IN) & Q5c (hub admin without network filter) -> COVERING idx_inbox_pending_session_net_from
    const pQ5b = explain(
      `SELECT from_session AS agent, COUNT(*) AS n FROM inbox WHERE session_name = ?1 AND acked = 0 AND type IN ('reply', 'task', 'message') AND network_id IN (?2, ?3) GROUP BY from_session`,
      ownerUsername,
      netMain,
      netEmpty,
    );
    expect(pQ5b).toContain("COVERING INDEX idx_inbox_pending_session_net_from");

    const pQ5c = explain(
      `SELECT from_session AS agent, COUNT(*) AS n FROM inbox WHERE session_name = ?1 AND acked = 0 AND type IN ('reply', 'task', 'message') GROUP BY from_session`,
      ownerUsername,
    );
    expect(pQ5c).toContain("COVERING INDEX idx_inbox_pending_session_net_from");
  });
});

describe("#6423 HTTP semantics, isolation, collision fail-closed, redaction & performance", () => {
  test("preserves auth, multi-network isolation, unread semantics, human_dm exclusion, alias collision fail-closed, redaction & ETag 304", async () => {
    // 1) Auth required & foreign network 403
    expect((await getUserMessages(null, `network_id=${netMain}`)).status).toBe(401);
    expect((await getUserMessages(ownerToken, `network_id=${netForeign}`)).status).toBe(403);

    // 2) Seed semantic fixtures in netMain + netForeign + netCollide
    db.transaction(() => {
      // user_inbox in netMain: 1 unacked from agent-a (with secret), 1 unacked human_dm, 1 unacked null from_session (-> hub), 1 acked
      db.run(
        `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, severity, meta_json, acked, created_at)
         VALUES
           (?1, ?5, ?6, 'agent-a', 'info', 'secret ntok_topSecretToken1234', 'body sk-secretOpenAiKey1234567890', 'info', '{"k":"ghp_123456789012345678901234"}', 0, '2026-12-18 08:00:04'),
           (?2, ?5, ?6, 'bob_human', 'human_dm', 'dm', 'hi human', 'info', NULL, 0, '2026-12-18 08:00:03'),
           (?3, ?5, ?6, NULL, 'info', 'sys', 'from hub', 'info', NULL, 0, '2026-12-18 08:00:02'),
           (?4, ?5, ?6, 'agent-a', 'info', 'old', 'already read', 'info', NULL, 1, '2026-12-18 08:00:01')`,
        [`ui_a_${stamp}`, `ui_dm_${stamp}`, `ui_hub_${stamp}`, `ui_ack_${stamp}`, netMain, ownerUserId],
      );
      // Foreign network row for same user_id (must never leak into netMain)
      db.run(
        `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, severity, acked, created_at)
         VALUES (?1, ?2, ?3, 'foreign-agent', 'info', 'f', 'foreign', 'info', 0, '2026-12-18 08:00:05')`,
        [`ui_foreign_${stamp}`, netForeign, ownerUserId],
      );
      // inbox rows to ownerUsername in netMain: 2 unacked reply/message from agent-a & agent-b, 1 acked (ignored), 1 system type (ignored)
      db.run(
        `INSERT INTO inbox (id, session_name, from_session, type, content, acked, created_at, network_id)
         VALUES
           (?1, ?5, 'agent-a', 'reply', 'r1', 0, '2026-12-18 08:00:04', ?6),
           (?2, ?5, 'agent-b', 'message', 'm1', 0, '2026-12-18 08:00:03', ?6),
           (?3, ?5, 'agent-b', 'task', 't1-acked', 1, '2026-12-18 08:00:02', ?6),
           (?4, ?5, 'agent-c', 'system', 'sys-ignored', 0, '2026-12-18 08:00:01', ?6)`,
        [`ib_r1_${stamp}`, `ib_m1_${stamp}`, `ib_ack_${stamp}`, `ib_sys_${stamp}`, ownerUsername, netMain],
      );
      // Collision case in netCollide: 1 user_inbox unacked + 2 inbox unacked for collideUsername (must skip inbox!)
      db.run(
        `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, severity, acked, created_at)
         VALUES (?1, ?2, ?3, 'agent-x', 'info', 't', 'c', 'info', 0, '2026-12-18 08:00:01')`,
        [`ui_col_${stamp}`, netCollide, collideUserId],
      );
      db.run(
        `INSERT INTO inbox (id, session_name, from_session, type, content, acked, created_at, network_id)
         VALUES
           (?1, ?3, 'agent-x', 'reply', 'node-todo-1', 0, '2026-12-18 08:00:02', ?4),
           (?2, ?3, 'agent-y', 'task', 'node-todo-2', 0, '2026-12-18 08:00:03', ?4)`,
        [`ib_col1_${stamp}`, `ib_col2_${stamp}`, collideUsername, netCollide],
      );
    });

    // 3) Check netMain response semantics
    const mainRes = await getUserMessages(ownerToken, `network_id=${netMain}&limit=50`);
    expect(mainRes.status).toBe(200);
    expect(mainRes.etag).toBeTruthy();
    expect(mainRes.body.ok).toBe(true);
    expect(mainRes.body.messages).toHaveLength(4);
    expect(mainRes.body.messages.map((m: any) => m.message_id)).not.toContain(`ui_foreign_${stamp}`);
    // unread / pending_count counts ALL unacked user_inbox rows (3: agent-a, human_dm, hub)
    expect(mainRes.body.unread).toBe(3);
    expect(mainRes.body.pending_count).toBe(3);
    // unread_by_agent excludes human_dm, merges user_inbox + inbox (reply/task/message only)
    expect(mainRes.body.unread_by_agent).toEqual({
      "agent-a": 2, // 1 user_inbox + 1 inbox reply
      "agent-b": 1, // 1 inbox message
      hub: 1,       // 1 user_inbox with null from_session
    });
    expect(mainRes.body.unread_total).toBe(4);

    // Redaction preserved
    const secretMsg = mainRes.body.messages.find((m: any) => m.message_id === `ui_a_${stamp}`);
    expect(secretMsg.title).toContain("ntok_***redacted***");
    expect(secretMsg.content).toContain("sk-***redacted***");
    expect(secretMsg.meta_json).toContain("ghp_***redacted***");
    expect(JSON.stringify(secretMsg)).not.toContain("topSecretToken1234");

    // ETag 304 on unchanged state
    const notMod = await getUserMessages(ownerToken, `network_id=${netMain}&limit=50`, {
      "If-None-Match": mainRes.etag!,
    });
    expect(notMod.status).toBe(304);

    // unacked=1 returns only unacked rows
    const unackedRes = await getUserMessages(ownerToken, `network_id=${netMain}&unacked=1&limit=50`);
    expect(unackedRes.status).toBe(200);
    expect(unackedRes.body.messages).toHaveLength(3);
    expect(unackedRes.body.messages.every((m: any) => m.acked === 0)).toBe(true);

    // Empty network returns 0 cleanly without leaking netMain
    const emptyRes = await getUserMessages(ownerToken, `network_id=${netEmpty}&limit=50`);
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.messages).toHaveLength(0);
    expect(emptyRes.body.unread).toBe(0);
    expect(emptyRes.body.unread_by_agent).toEqual({});
    expect(emptyRes.body.unread_total).toBe(0);

    // Collision user skips inbox half fail-closed, keeps user_inbox half
    const colRes = await getUserMessages(collideToken, `network_id=${netCollide}&limit=50`);
    expect(colRes.status).toBe(200);
    expect(colRes.body.unread).toBe(1);
    expect(colRes.body.unread_by_agent).toEqual({ "agent-x": 1 });
    expect(colRes.body.unread_total).toBe(1);
  });

  test("stays millisecond-fast on large dataset (40k inbox + 6k user_inbox) for both hit and empty-net miss", async () => {
    const pad = "p".repeat(512);
    db.transaction(() => {
      // 38,000 non-owner inbox rows + 2,000 unacked inbox replies to ownerUsername in netMain
      for (let i = 0; i < 38_000; i++) {
        const ts = `2026-12-${String(1 + (i % 18)).padStart(2, "0")} ${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:${String((i * 7) % 60).padStart(2, "0")}`;
        db.run(
          `INSERT INTO inbox (id, session_name, from_session, type, content, acked, created_at, network_id)
           VALUES (?1, ?2, ?3, 'task', ?4, ?5, ?6, ?7)`,
          [`ib_bulk_${stamp}_${i}`, `ag_${i % 30}`, `ag_${(i + 1) % 30}`, pad, i % 8 === 0 ? 0 : 1, ts, netMain],
        );
      }
      for (let i = 0; i < 2_000; i++) {
        const ts = `2026-12-${String(1 + (i % 18)).padStart(2, "0")} ${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`;
        db.run(
          `INSERT INTO inbox (id, session_name, from_session, type, content, acked, created_at, network_id)
           VALUES (?1, ?2, ?3, 'reply', ?4, 0, ?5, ?6)`,
          [`ib_own_${stamp}_${i}`, ownerUsername, `ag_${i % 10}`, pad, ts, netMain],
        );
      }
      // 6,000 user_inbox rows in netMain (5,500 acked=1, 500 acked=0)
      for (let i = 0; i < 6_000; i++) {
        const ts = `2026-12-${String(1 + (i % 18)).padStart(2, "0")} ${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`;
        db.run(
          `INSERT INTO user_inbox (message_id, network_id, user_id, from_session, kind, title, content, severity, acked, created_at)
           VALUES (?1, ?2, ?3, ?4, 'info', 't', ?5, 'info', ?6, ?7)`,
          [`ui_bulk_${stamp}_${i}`, netMain, ownerUserId, `ag_${i % 10}`, pad, i < 5_500 ? 1 : 0, ts],
        );
      }
    });

    // Warmup + verify ANALYZE keeps the covering index plan
    db.exec("ANALYZE");
    const postAnalyzePlan = explain(
      `SELECT from_session AS agent, COUNT(*) AS n FROM inbox WHERE session_name = ?1 AND acked = 0 AND type IN ('reply', 'task', 'message') AND network_id = ?2 GROUP BY from_session`,
      ownerUsername,
      netMain,
    );
    expect(postAnalyzePlan).toContain("COVERING INDEX idx_inbox_pending_session_net_from");
    expect(postAnalyzePlan).not.toContain("idx_inbox_network_from_created");
    expect(postAnalyzePlan).not.toContain("TEMP B-TREE");

    // Warmup HTTP request
    const warm = await getUserMessages(ownerToken, `network_id=${netMain}&limit=50`);
    expect(warm.status).toBe(200);
    expect(warm.body.messages).toHaveLength(50);
    // 500 bulk unacked + 3 earlier semantic unacked
    expect(warm.body.unread).toBe(503);
    // 2000 bulk inbox + 500 bulk user_inbox + 4 earlier semantic unread_total
    expect(warm.body.unread_total).toBe(2504);

    // Measure 5 consecutive HTTP requests (hit on netMain)
    const hitTimes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const res = await getUserMessages(ownerToken, `network_id=${netMain}&limit=50`);
      hitTimes.push(performance.now() - t0);
      expect(res.status).toBe(200);
      expect(res.body.unread_total).toBe(2504);
    }
    const medianHitMs = hitTimes.slice().sort((a, b) => a - b)[2]!;
    // Without #6423 indexes this regressed to ~150-300ms; with covering indexes it is a few ms.
    expect(medianHitMs).toBeLessThan(60);

    // Measure 5 consecutive HTTP requests (multi-network miss on netEmpty)
    const missTimes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const res = await getUserMessages(ownerToken, `network_id=${netEmpty}&limit=50`);
      missTimes.push(performance.now() - t0);
      expect(res.status).toBe(200);
      expect(res.body.messages).toHaveLength(0);
    }
    const medianMissMs = missTimes.slice().sort((a, b) => a - b)[2]!;
    expect(medianMissMs).toBeLessThan(40);
  }, 30_000);
});
