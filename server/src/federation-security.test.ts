import "./require-explicit-test-db";
import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createNetworkTokenForNode, register } from "./auth";
import { db, hashToken } from "./db";
import { sqliteToPostgres } from "./db-adapter";
import { EXTERNAL_WORK_INBOX_SQL, EXTERNAL_WORK_TASKS_SQL, externalWork } from "./federation-security";
import { bootServer } from "./server";

let httpServer: ReturnType<typeof bootServer> | null = null;
afterAll(() => { httpServer?.stop(true); });

async function withFederationMessaging<T>(enabled: boolean, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.COMMHUB_FEDERATION_MESSAGING;
  if (enabled) process.env.COMMHUB_FEDERATION_MESSAGING = "1";
  else delete process.env.COMMHUB_FEDERATION_MESSAGING;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.COMMHUB_FEDERATION_MESSAGING;
    else process.env.COMMHUB_FEDERATION_MESSAGING = prev;
  }
}

test("externalWork queries use partial indexes and never scan idx_inbox_network_created", async () => {
  const net = "net_plan_" + randomUUID().slice(0, 8);
  const targetNode = "node_plan_target_" + randomUUID().slice(0, 8);
  const targetAlias = "plan_target_" + randomUUID().slice(0, 8);
  const tokId = "tok_plan_" + randomUUID().slice(0, 8);

  db.transaction(() => {
    for (let i = 0; i < 25; i++) {
      const nid = i === 0 ? targetNode : `node_plan_${i}_${randomUUID().slice(0, 6)}`;
      const alias = i === 0 ? targetAlias : `plan_alias_${i}_${randomUUID().slice(0, 6)}`;
      db.run("INSERT INTO nodes(node_id, node_name, alias, network_id) VALUES (?1, ?2, ?3, ?4)", [nid, alias, alias, net]);
    }
    db.run(
      "INSERT INTO api_tokens(token_id, token_hash, user_id, network_id, name, scope, bound_node_id) VALUES (?1, ?2, ?3, ?4, ?5, 'network', ?6)",
      [tokId, hashToken("raw-" + tokId), "user_plan", net, `node:${targetAlias}`, targetNode],
    );
    for (let i = 0; i < 4000; i++) {
      const nid = i % 5 === 0 ? targetNode : `node_other_${i % 20}`;
      db.run("INSERT INTO tasks(task_id, network_id, to_node_id, to_name, content, status) VALUES (?1, ?2, ?3, ?4, 'local', ?5)",
        [`local_t_${net}_${i}`, net, nid, targetAlias, i % 3 === 0 ? "delivered" : "completed"]);
      db.run("INSERT INTO inbox(id, network_id, session_name, node_id, content, acked, in_reply_to) VALUES (?1, ?2, ?3, ?4, 'local', ?5, ?6)",
        [`local_m_${net}_${i}`, net, targetAlias, nid, i % 2 === 0 ? 0 : 1, `local_t_${net}_${i}`]);
    }
  });

  const assertPlans = () => {
    const taskPlan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${EXTERNAL_WORK_TASKS_SQL}`, targetNode, net).map((r) => r.detail).join("\n");
    const inboxPlan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${EXTERNAL_WORK_INBOX_SQL}`, targetNode, net).map((r) => r.detail).join("\n");
    const aliasNodePlan = db.all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT node_id, network_id FROM nodes WHERE network_id = ?1 AND alias = ?2", net, targetAlias,
    ).map((r) => r.detail).join("\n");

    expect(taskPlan).toContain("idx_tasks_fed_in_active");
    expect(taskPlan).not.toContain("SCAN");
    expect(taskPlan).not.toContain("idx_tasks_to_node_created");

    expect(inboxPlan).toContain("idx_inbox_fed_out_unacked");
    expect(inboxPlan).not.toContain("SCAN");
    expect(inboxPlan).not.toContain("idx_inbox_network_created");

    expect(aliasNodePlan).toContain("idx_nodes_net_alias");
    expect(aliasNodePlan).not.toContain("SCAN");
  };

  // Both before ANALYZE (fresh upgrade) and after ANALYZE must hit partial indexes.
  assertPlans();
  db.exec("ANALYZE");
  assertPlans();

  await withFederationMessaging(true, () => {
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) expect(externalWork(db, tokId)).toBe(false);
    expect((performance.now() - t0) / 100).toBeLessThan(1);

    db.run("INSERT INTO tasks(task_id, network_id, to_node_id, to_name, content, status) VALUES (?1, ?2, ?3, ?4, 'ext', 'running')",
      ["fed_in_" + "b".repeat(64), net, targetNode, targetAlias]);
    const t1 = performance.now();
    for (let i = 0; i < 100; i++) expect(externalWork(db, tokId)).toBe(true);
    expect((performance.now() - t1) / 100).toBeLessThan(1);
  });

  // PostgreSQL adapter translation preserves substr() predicates and positional params.
  const pgTasks = sqliteToPostgres(EXTERNAL_WORK_TASKS_SQL);
  const pgInbox = sqliteToPostgres(EXTERNAL_WORK_INBOX_SQL);
  expect(pgTasks).toContain("$1");
  expect(pgTasks).toContain("$2");
  expect(pgTasks).toContain("substr(t.task_id, 1, 7) = 'fed_in_'");
  expect(pgTasks).not.toContain("?");
  expect(pgInbox).toContain("$1");
  expect(pgInbox).toContain("$2");
  expect(pgInbox).toContain("substr(i.in_reply_to, 1, 8) = 'fed_out_'");
  expect(pgInbox).not.toContain("?");
});

test("externalWork preserves zero-trust semantics across bound, delegated, legacy, and non-node tokens", async () => {
  const owner = register("fed_sec_" + randomUUID().slice(0, 6), randomUUID());
  const net = owner.network_id!, userId = owner.user!.user_id, userRawToken = owner.token!;
  const alias = "worker_" + randomUUID().slice(0, 6);
  const nodeId = "node_" + randomUUID().slice(0, 8);
  const bound = createNetworkTokenForNode(userId, net, alias, nodeId);

  const legacyTokId = "tok_legacy_" + randomUUID().slice(0, 8);
  const childTokRaw = "ntok_" + randomUUID().replace(/-/g, "");
  const childTokId = "tok_child_" + randomUUID().slice(0, 8);
  const plainNetTokId = "tok_plain_" + randomUUID().slice(0, 8);
  const trickedHumanTokId = "tok_human_" + randomUUID().slice(0, 8);

  db.run("INSERT INTO api_tokens(token_id, token_hash, user_id, network_id, name, scope) VALUES (?1, ?2, ?3, ?4, ?5, 'network')",
    [legacyTokId, hashToken("raw-" + legacyTokId), userId, net, `node:${alias}`]);
  db.run("INSERT INTO api_tokens(token_id, token_hash, user_id, network_id, name, scope, role, delegated_from_node_id) VALUES (?1, ?2, ?3, ?4, 'node:child', 'network', 'node_child', ?5)",
    [childTokId, hashToken(childTokRaw), userId, net, nodeId]);
  db.run("INSERT INTO api_tokens(token_id, token_hash, user_id, network_id, name, scope) VALUES (?1, ?2, ?3, ?4, 'default', 'network')",
    [plainNetTokId, hashToken("raw-" + plainNetTokId), userId, net]);
  db.run("INSERT INTO api_tokens(token_id, token_hash, user_id, network_id, name, scope) VALUES (?1, ?2, ?3, NULL, ?4, 'user')",
    [trickedHumanTokId, hashToken("raw-" + trickedHumanTokId), userId, `node:${alias}`]);

  await withFederationMessaging(true, async () => {
    // Lookalike prefixes (uppercase or LIKE '_' wildcard spoof) must NOT match.
    db.run("INSERT INTO tasks(task_id, network_id, to_node_id, to_name, content, status) VALUES (?1, ?2, ?3, ?4, 'spoof', 'delivered'), (?5, ?2, ?3, ?4, 'spoof', 'delivered')",
      ["FED_IN_" + "1".repeat(64), net, nodeId, alias, "fedXinX" + "2".repeat(64)]);
    db.run("INSERT INTO inbox(id, network_id, session_name, node_id, content, acked, in_reply_to) VALUES (?1, ?2, ?3, ?4, 'spoof', 0, ?5), (?6, ?2, ?3, ?4, 'spoof', 0, ?7)",
      ["m_s1_" + randomUUID(), net, alias, nodeId, "FED_OUT_123", "m_s2_" + randomUUID(), "fedXoutX123"]);
    expect(externalWork(db, bound.token_id)).toBe(false);

    // Active fed_in_ task restricts bound, legacy, and delegated child tokens, but never human/plain tokens.
    const fedTaskId = "fed_in_" + "c".repeat(64);
    db.run("INSERT INTO tasks(task_id, network_id, to_node_id, to_name, content, status) VALUES (?1, ?2, ?3, ?4, 'ext', 'delivered')",
      [fedTaskId, net, nodeId, alias]);
    expect(externalWork(db, bound.token_id)).toBe(true);
    expect(externalWork(db, legacyTokId)).toBe(true);
    expect(externalWork(db, childTokId)).toBe(true);
    expect(externalWork(db, plainNetTokId)).toBe(false);
    expect(externalWork(db, trickedHumanTokId)).toBe(false);

    // HTTP layer: human session token short-circuits and succeeds; bound & delegated node tokens get 403 federation_restricted.
    httpServer = bootServer({ hostname: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${httpServer.port}`;
    const humanRes = await fetch(`${base}/api/nodes?network_id=${net}`, { headers: { Authorization: `Bearer ${userRawToken}` } });
    expect(humanRes.status).toBe(200);

    for (const restrictedTok of [bound.token!, childTokRaw]) {
      const r = await fetch(`${base}/api/nodes`, { headers: { Authorization: `Bearer ${restrictedTok}` } });
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ ok: false, error: "federation_restricted" });
    }

    // Completing fed_in_ lifts restriction; unacked fed_out_ reply re-engages it until acked.
    db.run("UPDATE tasks SET status = 'completed' WHERE task_id = ?1", [fedTaskId]);
    expect(externalWork(db, bound.token_id)).toBe(false);
    expect((await fetch(`${base}/api/nodes`, { headers: { Authorization: `Bearer ${bound.token!}` } })).status).toBe(200);

    const replyMsgId = "m_fed_out_" + randomUUID();
    db.run("INSERT INTO inbox(id, network_id, session_name, node_id, content, acked, in_reply_to) VALUES (?1, ?2, ?3, ?4, 'reply', 0, ?5)",
      [replyMsgId, net, alias, nodeId, "fed_out_" + randomUUID()]);
    expect(externalWork(db, bound.token_id)).toBe(true);
    expect(externalWork(db, childTokId)).toBe(true);

    db.run("UPDATE inbox SET acked = 1 WHERE id = ?1", [replyMsgId]);
    expect(externalWork(db, bound.token_id)).toBe(false);
  });

  expect(await withFederationMessaging(false, () => externalWork(db, bound.token_id))).toBe(false);
});
