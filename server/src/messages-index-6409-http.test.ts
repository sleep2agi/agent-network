// #6409 — Hub 零卡顿：优化受限成员 GET /api/messages 倒扫全网 inbox。
//
// 回归断言：
// 1. inbox 上新增两条复合索引 idx_inbox_network_session_created / idx_inbox_network_from_created；
// 2. EXPLAIN QUERY PLAN 在 ANALYZE 前后均命中新复合索引，不扫 idx_inbox_network_created、无 TEMP B-TREE；
// 3. 在 32,000+ 噪声 inbox 行下（含热门授权 Agent 大量他人往来），真 HTTP GET /api/messages 覆盖：
//    双向往来、未授权 Agent 拒绝、他人往来拒绝、跨网隔离、撞名 fail-closed、alias 过滤、
//    多网络混合（不受限 + 受限）、late 标记、pending_count 精确计数、ETag 304 与毫秒级延迟。

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { db } from "./db.js";
import { register, addNetworkMember } from "./auth.js";
import { replaceAgentGrants } from "./agent-access.js";
import {
  buildRestrictedInboxMessageQueries,
  buildRestrictedPendingInboxCountQueries,
} from "./inbox-messages-query.js";
import type { RestNetworkScope } from "./network-scope.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-msg-6409-"));
const PW = "MsgIdx6409Pass!";
let BASE = "";
let hub: any = null;

let ownerToken = "", ownerId = "", ownerName = "";
let aliceToken = "", aliceId = "", aliceName = "";
let netRestricted = "";
let netUnrestricted = "";
let netCollide = "";
let netOther = "";

const BOT_OK = { node: "n_m6409_bot_ok", alias: "m6409_bot_ok" };
const BOT_OK2 = { node: "n_m6409_bot_ok2", alias: "m6409_bot_ok2" };
const BOT_DENIED = { node: "n_m6409_bot_denied", alias: "m6409_bot_denied" };
const BOT_UNRES = { node: "n_m6409_bot_unres", alias: "m6409_bot_unres" };
const BOT_OTHER = { node: "n_m6409_bot_other", alias: "m6409_bot_other" };
const BOT_COLLIDE = { node: "n_m6409_bot_collide", alias: "" }; // set to aliceName in beforeAll

const NOISE_PAIRS = 16_000; // 32,000 noise rows total on hot BOT_OK
const SINCE = "2026-12-01 00:00:00";

async function httpGet(token: string, path: string, extraHeaders?: Record<string, string>) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, ...(extraHeaders ?? {}) },
  });
  const body = res.status === 304 ? null : await res.json().catch(() => null);
  return { status: res.status, etag: res.headers.get("etag"), body: body as any };
}

function explain(sql: string, params: unknown[]): string {
  return db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail).join(" | ");
}

function seedAgent(netId: string, nodeId: string, alias: string, ownerUserId: string) {
  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id) VALUES (?1, ?2, ?2, ?3, ?4)",
    [nodeId, alias, netId, ownerUserId],
  );
  db.run(
    "INSERT INTO sessions (session_id, alias, node_id, status, network_id, updated_at, last_seen_at) VALUES (?1, ?2, ?3, 'idle', ?4, datetime('now'), datetime('now'))",
    [`s_${nodeId}`, alias, nodeId, netId],
  );
}

function cleanupData() {
  const nets = [netRestricted, netUnrestricted, netCollide, netOther].filter(Boolean);
  for (const n of nets) {
    db.run("DELETE FROM task_late_replies WHERE network_id = ?1", [n]);
    db.run("DELETE FROM inbox WHERE network_id = ?1", [n]);
    db.run("DELETE FROM network_member_agent_grants WHERE network_id = ?1", [n]);
    db.run("DELETE FROM sessions WHERE network_id = ?1", [n]);
    db.run("DELETE FROM nodes WHERE network_id = ?1", [n]);
    db.run("DELETE FROM network_members WHERE network_id = ?1", [n]);
    db.run("DELETE FROM networks WHERE network_id = ?1", [n]);
  }
}

beforeAll(async () => {
  process.env.COMMHUB_DATA_DIR = DIR;
  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, startWatchers: false });
  BASE = `http://127.0.0.1:${hub.port}`;

  const suffix = Math.random().toString(36).slice(2, 8);
  ownerName = `m6409_owner_${suffix}`;
  aliceName = `m6409_alice_${suffix}`;
  BOT_COLLIDE.alias = aliceName;

  const oReg = await register(ownerName, PW);
  if (!oReg.ok) throw new Error(oReg.error);
  ownerId = oReg.user.user_id;
  ownerToken = oReg.token;
  netRestricted = oReg.network_id;

  const aReg = await register(aliceName, PW);
  if (!aReg.ok) throw new Error(aReg.error);
  aliceId = aReg.user.user_id;
  aliceToken = aReg.token;
  netUnrestricted = aReg.network_id; // alice is owner (unrestricted) of her own network

  // Add alice as restricted member of netRestricted
  addNetworkMember(netRestricted, aliceId, "member");
  db.run("UPDATE network_members SET agent_access = 'granted' WHERE network_id = ?1 AND user_id = ?2", [netRestricted, aliceId]);

  // Create netCollide where alice is restricted AND an agent has alias === aliceName
  netCollide = `net_m6409_col_${suffix}`;
  netOther = `net_m6409_oth_${suffix}`;
  db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'M6409 Collide', ?2)", [netCollide, ownerId]);
  db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'M6409 Other', ?2)", [netOther, ownerId]);
  addNetworkMember(netCollide, ownerId, "owner");
  addNetworkMember(netCollide, aliceId, "member");
  db.run("UPDATE network_members SET agent_access = 'granted' WHERE network_id = ?1 AND user_id = ?2", [netCollide, aliceId]);
  addNetworkMember(netOther, ownerId, "owner");

  seedAgent(netRestricted, BOT_OK.node, BOT_OK.alias, ownerId);
  seedAgent(netRestricted, BOT_OK2.node, BOT_OK2.alias, ownerId);
  seedAgent(netRestricted, BOT_DENIED.node, BOT_DENIED.alias, ownerId);
  seedAgent(netUnrestricted, BOT_UNRES.node, BOT_UNRES.alias, aliceId);
  seedAgent(netCollide, BOT_COLLIDE.node, BOT_COLLIDE.alias, ownerId);
  seedAgent(netOther, BOT_OTHER.node, BOT_OTHER.alias, ownerId);

  // Grant alice ONLY BOT_OK on netRestricted, and BOT_COLLIDE on netCollide
  const g1 = replaceAgentGrants({ networkId: netRestricted, userId: aliceId, grants: [{ node_id: BOT_OK.node, can_message: true }], actorUserId: ownerId });
  if (!g1.ok) throw new Error(g1.error);
  const g2 = replaceAgentGrants({ networkId: netCollide, userId: aliceId, grants: [{ node_id: BOT_COLLIDE.node, can_message: true }], actorUserId: ownerId });
  if (!g2.ok) throw new Error(g2.error);

  db.transaction(() => {
    // 32,000 noise rows on hot BOT_OK (owner <-> BOT_OK), including unacked rows to verify pending_count isolation
    for (let i = 0; i < NOISE_PAIRS; i++) {
      const ts = `2026-12-10 ${String(Math.floor(i / 3600) % 24).padStart(2, "0")}:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`;
      const ack = i < 5 ? 0 : 1; // 5 unacked owner->BOT_OK rows must NOT leak into alice's pending_count
      db.run(
        "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'task', 'normal', 'noise', ?4, ?5, ?6)",
        [`ib_m6409_nt_${i}`, BOT_OK.alias, ownerName, ack, netRestricted, ts],
      );
      db.run(
        "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'reply', 'normal', 'noise', 1, ?4, ?5)",
        [`ib_m6409_nf_${i}`, ownerName, BOT_OK.alias, netRestricted, ts],
      );
    }

    // Real restricted-network rows for alice <-> BOT_OK (both directions + late + pending)
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'task', 'normal', 'alice-to-ok-1', 0, ?4, '2026-12-18 00:10:01')",
      ["ib_m6409_a_to_ok_1", BOT_OK.alias, aliceName, netRestricted],
    );
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'task', 'normal', 'alice-to-ok-2', 1, ?4, '2026-12-18 00:10:02')",
      ["ib_m6409_a_to_ok_2", BOT_OK.alias, aliceName, netRestricted],
    );
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'reply', 'normal', 'ok-to-alice-1', 0, ?4, '2026-12-18 00:10:03')",
      ["ib_m6409_ok_to_a_1", aliceName, BOT_OK.alias, netRestricted],
    );
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'reply', 'normal', 'ok-to-alice-late', 0, ?4, '2026-12-18 00:10:05')",
      ["ib_m6409_ok_to_a_late", aliceName, BOT_OK.alias, netRestricted],
    );
    db.run(
      "INSERT INTO task_late_replies (late_reply_id, inbox_id, task_id, network_id, from_node_id, thread_id, turn_id, status, result) VALUES ('lr_m6409_1', 'ib_m6409_ok_to_a_late', 't_m6409_1', ?1, ?2, 'th_1', 'tu_1', 'replied', 'late body')",
      [netRestricted, BOT_OK.node],
    );

    // Denied-agent rows on netRestricted (must NOT appear for alice or count in pending_count)
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'task', 'normal', 'denied-out', 0, ?4, '2026-12-18 00:10:06')",
      ["ib_m6409_denied_out", BOT_DENIED.alias, aliceName, netRestricted],
    );
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'reply', 'normal', 'denied-in', 0, ?4, '2026-12-18 00:10:07')",
      ["ib_m6409_denied_in", aliceName, BOT_DENIED.alias, netRestricted],
    );

    // Unrestricted network (alice's personal network) rows — including traffic between others
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'task', 'normal', 'unres-msg', 0, ?4, '2026-12-18 00:10:04')",
      ["ib_m6409_unres_1", BOT_UNRES.alias, "scheduler", netUnrestricted],
    );

    // Collide network rows (username === agent alias -> fail-closed!)
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'reply', 'normal', 'collide-msg', 0, ?4, '2026-12-18 00:10:08')",
      ["ib_m6409_collide_1", aliceName, BOT_COLLIDE.alias, netCollide],
    );

    // Foreign network rows (cross-network isolation)
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, priority, content, acked, network_id, created_at) VALUES (?1, ?2, ?3, 'reply', 'normal', 'foreign-msg', 0, ?4, '2026-12-18 00:10:09')",
      ["ib_m6409_other_1", aliceName, BOT_OTHER.alias, netOther],
    );
  });
});

afterAll(() => {
  try { hub?.stop(true); } catch {}
  cleanupData();
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6409 — indexed GET /api/messages for restricted members", () => {
  test("both composite inbox indexes exist with DESC created_at", () => {
    if (db.dialect !== "sqlite") return;
    for (const [name, col] of [
      ["idx_inbox_network_session_created", "session_name"],
      ["idx_inbox_network_from_created", "from_session"],
    ] as const) {
      const row = db.get<{ tbl_name: string; sql: string }>(
        "SELECT tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = ?1",
        name,
      );
      expect(row).not.toBeNull();
      expect(row!.tbl_name).toBe("inbox");
      expect(row!.sql).toContain(`(network_id, ${col}, created_at DESC)`);
    }
  });

  test("EXPLAIN QUERY PLAN hits new composite indexes before and after ANALYZE (never scans idx_inbox_network_created)", () => {
    if (db.dialect !== "sqlite") return;
    const scopeSingle: RestNetworkScope = {
      networkId: netRestricted,
      networkIds: null,
      agentRestriction: { userId: aliceId, username: aliceName, networkIds: [netRestricted] },
    };

    const assertPlans = () => {
      // 1-agent restricted member (no alias) -> 2 bounded branches
      const qs1 = buildRestrictedInboxMessageQueries(scopeSingle, { since: SINCE, alias: null, limit: 200 });
      expect(qs1.length).toBe(2);
      const pOut = explain(qs1[0].sql, qs1[0].params);
      const pIn = explain(qs1[1].sql, qs1[1].params);
      expect(pOut).toContain("idx_inbox_network_from_created");
      expect(pOut).not.toContain("idx_inbox_network_created");
      expect(pOut).not.toContain("TEMP B-TREE");
      expect(pIn).toContain("idx_inbox_network_session_created");
      expect(pIn).not.toContain("idx_inbox_network_created");
      expect(pIn).not.toContain("TEMP B-TREE");

      // alias=BOT_OK -> only outgoing branch using idx_inbox_network_from_created
      const qsAliasAgent = buildRestrictedInboxMessageQueries(scopeSingle, { since: SINCE, alias: BOT_OK.alias, limit: 200 });
      expect(qsAliasAgent.length).toBe(1);
      const pAliasAgent = explain(qsAliasAgent[0].sql, qsAliasAgent[0].params);
      expect(pAliasAgent).toContain("idx_inbox_network_from_created");
      expect(pAliasAgent).not.toContain("TEMP B-TREE");

      // alias=aliceName -> only incoming branch using idx_inbox_network_session_created
      const qsAliasMe = buildRestrictedInboxMessageQueries(scopeSingle, { since: SINCE, alias: aliceName, limit: 200 });
      expect(qsAliasMe.length).toBe(1);
      const pAliasMe = explain(qsAliasMe[0].sql, qsAliasMe[0].params);
      expect(pAliasMe).toContain("idx_inbox_network_session_created");
      expect(pAliasMe).not.toContain("TEMP B-TREE");

      // alias=BOT_DENIED -> 0 queries (short-circuit)
      expect(buildRestrictedInboxMessageQueries(scopeSingle, { since: SINCE, alias: BOT_DENIED.alias, limit: 200 })).toEqual([]);
      expect(buildRestrictedPendingInboxCountQueries(scopeSingle, BOT_DENIED.alias)).toEqual([]);

      // pending_count branches hit targeted indexes
      const pcAgent = buildRestrictedPendingInboxCountQueries(scopeSingle, BOT_OK.alias);
      expect(pcAgent.length).toBe(1);
      expect(explain(pcAgent[0].sql, pcAgent[0].params)).toContain("idx_inbox_network_from_created");

      const pcMe = buildRestrictedPendingInboxCountQueries(scopeSingle, aliceName);
      expect(pcMe.length).toBe(1);
      const pPcMe = explain(pcMe[0].sql, pcMe[0].params);
      expect(pPcMe.includes("idx_inbox_pending") || pPcMe.includes("idx_inbox_network_session_created")).toBe(true);
    };

    assertPlans();
    db.exec("ANALYZE");
    assertPlans();
  });

  test("HTTP GET /api/messages enforces exact ACL, bidirectional order, late, alias, pending_count, mixed networks, collision fail-closed, ETag 304, and ms latency over 32k noise rows", async () => {
    // 1. Restricted network without alias: bidirectional own <-> BOT_OK only, DESC order, late=true preserved
    const t0 = performance.now();
    const r1 = await httpGet(aliceToken, `/api/messages?network_id=${netRestricted}&since=${encodeURIComponent(SINCE)}&limit=200`);
    const elapsedMs = performance.now() - t0;
    expect(r1.status).toBe(200);
    expect(r1.body.ok).toBe(true);
    expect(r1.body.pending_count).toBeUndefined();
    expect(r1.body.messages.map((m: any) => m.id)).toEqual([
      "ib_m6409_ok_to_a_late",
      "ib_m6409_ok_to_a_1",
      "ib_m6409_a_to_ok_2",
      "ib_m6409_a_to_ok_1",
    ]);
    expect(r1.body.messages[0].late).toBe(true);
    expect(r1.body.messages[1].late).toBeUndefined();
    expect(elapsedMs).toBeLessThan(150);

    // 2. ETag / 304 Not Modified via conditionalJson
    expect(r1.etag).toBeTruthy();
    const r304 = await httpGet(aliceToken, `/api/messages?network_id=${netRestricted}&since=${encodeURIComponent(SINCE)}&limit=200`, {
      "If-None-Match": r1.etag!,
    });
    expect(r304.status).toBe(304);

    // 3. alias=BOT_OK: only outgoing alice -> BOT_OK, pending_count=1 (ignores owner's 5 unacked rows!)
    const rAliasAgent = await httpGet(aliceToken, `/api/messages?network_id=${netRestricted}&alias=${encodeURIComponent(BOT_OK.alias)}&since=${encodeURIComponent(SINCE)}&limit=200`);
    expect(rAliasAgent.status).toBe(200);
    expect(rAliasAgent.body.messages.map((m: any) => m.id)).toEqual([
      "ib_m6409_a_to_ok_2",
      "ib_m6409_a_to_ok_1",
    ]);
    expect(rAliasAgent.body.pending_count).toBe(1);

    // 4. alias=aliceName: only incoming BOT_OK -> alice, pending_count=2 (ignores BOT_DENIED unacked!)
    const rAliasMe = await httpGet(aliceToken, `/api/messages?network_id=${netRestricted}&alias=${encodeURIComponent(aliceName)}&since=${encodeURIComponent(SINCE)}&limit=200`);
    expect(rAliasMe.status).toBe(200);
    expect(rAliasMe.body.messages.map((m: any) => m.id)).toEqual([
      "ib_m6409_ok_to_a_late",
      "ib_m6409_ok_to_a_1",
    ]);
    expect(rAliasMe.body.pending_count).toBe(2);

    // 5. alias=BOT_DENIED: empty & pending_count=0
    const rAliasDenied = await httpGet(aliceToken, `/api/messages?network_id=${netRestricted}&alias=${encodeURIComponent(BOT_DENIED.alias)}&since=${encodeURIComponent(SINCE)}&limit=200`);
    expect(rAliasDenied.status).toBe(200);
    expect(rAliasDenied.body.messages).toEqual([]);
    expect(rAliasDenied.body.pending_count).toBe(0);

    // 6. Username collides with agent alias on netCollide -> fail-closed
    const rCollide = await httpGet(aliceToken, `/api/messages?network_id=${netCollide}&since=${encodeURIComponent(SINCE)}&limit=200`);
    expect(rCollide.status).toBe(200);
    expect(rCollide.body.messages).toEqual([]);
    const rCollideAlias = await httpGet(aliceToken, `/api/messages?network_id=${netCollide}&alias=${encodeURIComponent(aliceName)}&since=${encodeURIComponent(SINCE)}&limit=200`);
    expect(rCollideAlias.status).toBe(200);
    expect(rCollideAlias.body.messages).toEqual([]);
    expect(rCollideAlias.body.pending_count).toBe(0);

    // 7. Mixed networks (no network_id param): merges unrestricted netUnrestricted + restricted netRestricted,
    //    excludes netCollide (collision) and netOther (not a member), sorted by created_at DESC + honors limit
    const rMixed = await httpGet(aliceToken, `/api/messages?since=${encodeURIComponent(SINCE)}&limit=200`);
    expect(rMixed.status).toBe(200);
    expect(rMixed.body.messages.map((m: any) => m.id)).toEqual([
      "ib_m6409_ok_to_a_late", // 00:10:05 (restricted)
      "ib_m6409_unres_1",      // 00:10:04 (unrestricted)
      "ib_m6409_ok_to_a_1",    // 00:10:03 (restricted)
      "ib_m6409_a_to_ok_2",    // 00:10:02 (restricted)
      "ib_m6409_a_to_ok_1",    // 00:10:01 (restricted)
    ]);

    // Limit truncation across merged branches
    const rLimited = await httpGet(aliceToken, `/api/messages?since=${encodeURIComponent(SINCE)}&limit=3`);
    expect(rLimited.status).toBe(200);
    expect(rLimited.body.messages.map((m: any) => m.id)).toEqual([
      "ib_m6409_ok_to_a_late",
      "ib_m6409_unres_1",
      "ib_m6409_ok_to_a_1",
    ]);

    // 8. Worst-case miss latency over 32k noise rows (since in future) stays single-digit ms
    const futureSince = "2026-12-30 00:00:00";
    const tMiss0 = performance.now();
    for (let i = 0; i < 5; i++) {
      const rMiss = await httpGet(aliceToken, `/api/messages?network_id=${netRestricted}&since=${encodeURIComponent(futureSince)}&limit=300`);
      expect(rMiss.status).toBe(200);
      expect(rMiss.body.messages).toEqual([]);
    }
    const avgMissMs = (performance.now() - tMiss0) / 5;
    expect(avgMissMs).toBeLessThan(50);

    // 9. Multi-agent grant also preserves exact plan & semantics
    const gMulti = replaceAgentGrants({
      networkId: netRestricted,
      userId: aliceId,
      grants: [
        { node_id: BOT_OK.node, can_message: true },
        { node_id: BOT_OK2.node, can_message: true },
      ],
      actorUserId: ownerId,
    });
    expect(gMulti.ok).toBe(true);
    const scopeMulti: RestNetworkScope = {
      networkId: netRestricted,
      networkIds: null,
      agentRestriction: { userId: aliceId, username: aliceName, networkIds: [netRestricted] },
    };
    const qsMulti = buildRestrictedInboxMessageQueries(scopeMulti, { since: SINCE, alias: null, limit: 200 });
    expect(qsMulti.length).toBe(2);
    expect(explain(qsMulti[0].sql, qsMulti[0].params)).toContain("idx_inbox_network_from_created");
    expect(explain(qsMulti[1].sql, qsMulti[1].params)).toContain("idx_inbox_network_session_created");
  });
});
