// #6407 — Hub 零卡顿：消除受限成员 / 私信 / 群聊附件鉴权的全表 LIKE 扫描。
//
// 回归断言：
// 1. tasks / inbox / user_inbox / chat_group_messages 四张表均存在由数据库自动维护的部分索引
//    （WHERE instr(meta_json, '"file_id"') > 0）；
// 2. EXPLAIN QUERY PLAN 在 ANALYZE 前后均命中对应部分索引，不再全扫无附件行；
// 3. 在 28,000+ 无附件干扰行 + 少量有附件行下，restrictedMemberSeesFile / dmParticipantSeesFile /
//    groupMemberSeesFile 权限判定（含自插 file_id 拒绝、未授权 Agent 拒绝、跨网拒绝、撤权/退群即时失效）
//    100% 精确且毫秒级完成。

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db, metaJsonHasFileIdSql } from "./db.js";
import "./department-groups.js";
import { restrictedMemberSeesFile } from "./restricted-files.js";
import { dmParticipantSeesFile, HUMAN_DM_KIND } from "./human-dm.js";
import { groupMemberSeesFile } from "./group-messages.js";
import { addAgentTimelineScope, addOwnTrafficScope, type RestNetworkScope } from "./network-scope.js";

const NET = "net_rf6407_main";
const NET_OTHER = "net_rf6407_other";
const U_ALICE = "u_rf6407_alice";
const U_BOB = "u_rf6407_bob";
const ALICE_NAME = "rf6407_alice";
const BOB_NAME = "rf6407_bob";
const BOT_OK = { node: "n_rf6407_bot_ok", alias: "rf6407_bot_ok" };
const BOT_DENIED = { node: "n_rf6407_bot_denied", alias: "rf6407_bot_denied" };
const BOT_OTHER_NET = { node: "n_rf6407_bot_other", alias: "rf6407_bot_other" };
const GRP = "grp_rf6407_team";

const F_TASK_OTHER_ATT = "f_rf6407_task_other_att";
const F_TASK_SELF_ATT = "f_rf6407_task_self_att";
const F_TASK_REPLY_ATT = "f_rf6407_task_reply_att";
const F_TASK_DENIED_AGENT = "f_rf6407_task_denied_agent";
const F_TASK_OTHER_NET = "f_rf6407_task_other_net";
const F_INBOX_TO_SELF = "f_rf6407_inbox_to_self";
const F_INBOX_FROM_SELF = "f_rf6407_inbox_from_self";
const F_USER_INBOX_SELF = "f_rf6407_user_inbox_self";
const F_DM_SENT_BY_ALICE = "f_rf6407_dm_sent_by_alice";
const F_GROUP_ATT = "f_rf6407_group_att";
const F_NONEXISTENT = "f_rf6407_nonexistent_999";

const NOISE_TASKS = 12_000;
const NOISE_INBOX = 12_000;
const NOISE_USER_INBOX = 2_000;
const NOISE_GROUP = 2_000;

function cleanup() {
  db.run("DELETE FROM chat_group_messages WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM chat_group_members WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM chat_groups WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM user_inbox WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM inbox WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM tasks WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM network_member_agent_grants WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM sessions WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM nodes WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM network_members WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM networks WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2)", [U_ALICE, U_BOB]);
}

function explainDetails(sql: string, ...params: unknown[]): string[] {
  return db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail);
}

beforeAll(() => {
  cleanup();

  db.transaction(() => {
    db.run("INSERT INTO users (user_id, username, password_hash, role) VALUES (?1, ?2, 'x', 'member')", [U_ALICE, ALICE_NAME]);
    db.run("INSERT INTO users (user_id, username, password_hash, role) VALUES (?1, ?2, 'x', 'member')", [U_BOB, BOB_NAME]);
    db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'RF6407 Main', ?2)", [NET, U_BOB]);
    db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'RF6407 Other', ?2)", [NET_OTHER, U_BOB]);
    db.run("INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'member', 'granted')", [NET, U_ALICE]);
    db.run("INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'owner', 'all')", [NET, U_BOB]);
    db.run("INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'owner', 'all')", [NET_OTHER, U_BOB]);

    for (const [net, bot] of [[NET, BOT_OK], [NET, BOT_DENIED], [NET_OTHER, BOT_OTHER_NET]] as const) {
      db.run("INSERT INTO nodes (node_id, node_name, alias, network_id) VALUES (?1, ?2, ?2, ?3)", [bot.node, bot.alias, net]);
      db.run("INSERT INTO sessions (session_id, alias, node_id, network_id, status) VALUES (?1, ?2, ?3, ?4, 'online')", [`s_${bot.node}`, bot.alias, bot.node, net]);
    }
    db.run("INSERT INTO network_member_agent_grants (network_id, user_id, node_id, can_message) VALUES (?1, ?2, ?3, 1)", [NET, U_ALICE, BOT_OK.node]);

    db.run("INSERT INTO chat_groups (group_id, network_id, name, created_by) VALUES (?1, ?2, 'RF6407 Team', ?3)", [GRP, NET, U_BOB]);
    db.run("INSERT INTO chat_group_members (group_id, user_id, network_id) VALUES (?1, ?2, ?3)", [GRP, U_ALICE, NET]);
    db.run("INSERT INTO chat_group_members (group_id, user_id, network_id) VALUES (?1, ?2, ?3)", [GRP, U_BOB, NET]);

    // 24,000+ non-attachment noise rows across tasks & inbox (mix of NULL and non-file JSON)
    for (let i = 0; i < NOISE_TASKS; i++) {
      const meta = i % 3 === 0 ? `{"source":"scheduler","seq":${i}}` : null;
      db.run(
        "INSERT INTO tasks (task_id, from_name, to_name, from_node_id, to_node_id, content, status, network_id, meta_json, created_at) VALUES (?1, ?2, ?3, NULL, ?4, 'noise', 'replied', ?5, ?6, '2026-12-01 00:00:00')",
        [`t_rf6407_n_${i}`, BOB_NAME, BOT_OK.alias, BOT_OK.node, NET, meta],
      );
    }
    for (let i = 0; i < NOISE_INBOX; i++) {
      const meta = i % 4 === 0 ? `{"source":"hub","seq":${i}}` : null;
      db.run(
        "INSERT INTO inbox (id, session_name, from_session, type, content, network_id, meta_json, created_at) VALUES (?1, ?2, ?3, 'message', 'noise', ?4, ?5, '2026-12-01 00:00:00')",
        [`ib_rf6407_n_${i}`, ALICE_NAME, BOT_OK.alias, NET, meta],
      );
    }
    for (let i = 0; i < NOISE_USER_INBOX; i++) {
      const meta = i % 5 === 0 ? `{"kind":"note","seq":${i}}` : null;
      db.run(
        "INSERT INTO user_inbox (message_id, network_id, user_id, sender_user_id, from_session, kind, content, meta_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'noise', ?7, '2026-12-01 00:00:00')",
        [`ui_rf6407_n_${i}`, NET, U_ALICE, U_BOB, BOB_NAME, HUMAN_DM_KIND, meta],
      );
    }
    for (let i = 0; i < NOISE_GROUP; i++) {
      const meta = i % 5 === 0 ? `{"mentions":[],"seq":${i}}` : null;
      db.run(
        "INSERT INTO chat_group_messages (message_id, group_id, network_id, sender_user_id, from_session, content, meta_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'noise', ?6, '2026-12-01 00:00:00')",
        [`gm_rf6407_n_${i}`, GRP, NET, U_BOB, BOB_NAME, meta],
      );
    }

    // Small set of real attachment rows covering every allow/deny branch
    db.run(
      "INSERT INTO tasks (task_id, from_name, to_name, from_node_id, to_node_id, content, status, network_id, meta_json, created_at) VALUES (?1, ?2, ?3, NULL, ?4, 'att', 'replied', ?5, ?6, '2026-12-02 00:00:01')",
      ["t_rf6407_other_att", BOB_NAME, BOT_OK.alias, BOT_OK.node, NET, JSON.stringify({ attachments: [{ file_id: F_TASK_OTHER_ATT, name: "a.png" }] })],
    );
    db.run(
      "INSERT INTO tasks (task_id, from_name, to_name, from_node_id, to_node_id, content, status, network_id, meta_json, created_at) VALUES (?1, ?2, ?3, NULL, ?4, 'self', 'replied', ?5, ?6, '2026-12-02 00:00:02')",
      ["t_rf6407_self_att", ALICE_NAME, BOT_OK.alias, BOT_OK.node, NET, JSON.stringify({ attachments: [{ file_id: F_TASK_SELF_ATT, name: "b.png" }] })],
    );
    db.run(
      "INSERT INTO tasks (task_id, from_name, to_name, from_node_id, to_node_id, content, status, network_id, meta_json, created_at) VALUES (?1, ?2, ?3, NULL, ?4, 'reply', 'replied', ?5, ?6, '2026-12-02 00:00:03')",
      ["t_rf6407_reply_att", ALICE_NAME, BOT_OK.alias, BOT_OK.node, NET, JSON.stringify({ reply_attachments: [{ file_id: F_TASK_REPLY_ATT, name: "c.png" }] })],
    );
    db.run(
      "INSERT INTO tasks (task_id, from_name, to_name, from_node_id, to_node_id, content, status, network_id, meta_json, created_at) VALUES (?1, ?2, ?3, NULL, ?4, 'denied', 'replied', ?5, ?6, '2026-12-02 00:00:04')",
      ["t_rf6407_denied_agent", BOB_NAME, BOT_DENIED.alias, BOT_DENIED.node, NET, JSON.stringify({ attachments: [{ file_id: F_TASK_DENIED_AGENT, name: "d.png" }] })],
    );
    db.run(
      "INSERT INTO tasks (task_id, from_name, to_name, from_node_id, to_node_id, content, status, network_id, meta_json, created_at) VALUES (?1, ?2, ?3, NULL, ?4, 'other-net', 'replied', ?5, ?6, '2026-12-02 00:00:05')",
      ["t_rf6407_other_net", BOB_NAME, BOT_OTHER_NET.alias, BOT_OTHER_NET.node, NET_OTHER, JSON.stringify({ attachments: [{ file_id: F_TASK_OTHER_NET, name: "e.png" }] })],
    );

    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, content, network_id, meta_json, created_at) VALUES (?1, ?2, ?3, 'message', 'to-alice', ?4, ?5, '2026-12-02 00:00:06')",
      ["ib_rf6407_to_self", ALICE_NAME, BOT_OK.alias, NET, JSON.stringify({ attachments: [{ file_id: F_INBOX_TO_SELF, name: "f.png" }] })],
    );
    db.run(
      "INSERT INTO inbox (id, session_name, from_session, type, content, network_id, meta_json, created_at) VALUES (?1, ?2, ?3, 'message', 'from-alice', ?4, ?5, '2026-12-02 00:00:07')",
      ["ib_rf6407_from_self", BOT_OK.alias, ALICE_NAME, NET, JSON.stringify({ attachments: [{ file_id: F_INBOX_FROM_SELF, name: "g.png" }] })],
    );

    db.run(
      "INSERT INTO user_inbox (message_id, network_id, user_id, sender_user_id, from_session, kind, content, meta_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'dm-in', ?7, '2026-12-02 00:00:08')",
      ["ui_rf6407_in", NET, U_ALICE, U_BOB, BOB_NAME, HUMAN_DM_KIND, JSON.stringify({ attachments: [{ file_id: F_USER_INBOX_SELF, name: "h.png" }] })],
    );
    db.run(
      "INSERT INTO user_inbox (message_id, network_id, user_id, sender_user_id, from_session, kind, content, meta_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'dm-out', ?7, '2026-12-02 00:00:09')",
      ["ui_rf6407_out", NET, U_BOB, U_ALICE, ALICE_NAME, HUMAN_DM_KIND, JSON.stringify({ attachments: [{ file_id: F_DM_SENT_BY_ALICE, name: "i.png" }] })],
    );

    db.run(
      "INSERT INTO chat_group_messages (message_id, group_id, network_id, sender_user_id, from_session, content, meta_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'grp-att', ?6, '2026-12-02 00:00:10')",
      ["gm_rf6407_att", GRP, NET, U_BOB, BOB_NAME, JSON.stringify({ attachments: [{ file_id: F_GROUP_ATT, name: "j.png" }] })],
    );
  });
});

afterAll(() => {
  cleanup();
});

describe("#6407 — partial indexes eliminate full-table LIKE scans on file authz", () => {
  test("all four partial indexes exist with matching file_id predicate", () => {
    if (db.dialect !== "sqlite") return;
    const expected = [
      ["idx_tasks_network_has_file", "tasks"],
      ["idx_inbox_network_has_file", "inbox"],
      ["idx_user_inbox_network_has_file", "user_inbox"],
      ["idx_chat_group_messages_network_has_file", "chat_group_messages"],
    ] as const;

    for (const [indexName, tableName] of expected) {
      const row = db.get<{ tbl_name: string; sql: string }>(
        "SELECT tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = ?1",
        indexName,
      );
      expect(row).not.toBeNull();
      expect(row!.tbl_name).toBe(tableName);
      expect(row!.sql).toContain(`WHERE ${metaJsonHasFileIdSql()}`);
    }
  });

  test("EXPLAIN QUERY PLAN hits partial indexes before and after ANALYZE", () => {
    if (db.dialect !== "sqlite") return;
    const hasFile = metaJsonHasFileIdSql();
    const needle = `%"${F_NONEXISTENT.replace(/_/g, "\\_")}"%`;
    const scope: RestNetworkScope = {
      networkId: NET,
      networkIds: null,
      agentRestriction: { userId: U_ALICE, username: ALICE_NAME, networkIds: [NET] },
    };

    const verifyAllPlans = () => {
      const taskParams: unknown[] = [needle];
      const taskSql = addAgentTimelineScope(
        `SELECT from_name, to_name, meta_json FROM tasks WHERE ${hasFile} AND meta_json LIKE ?1 ESCAPE '\\'`,
        taskParams,
        scope,
        { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" },
      ) + " LIMIT 50";
      expect(explainDetails(taskSql, ...taskParams).join(" | ")).toContain("idx_tasks_network_has_file");

      const inboxParams: unknown[] = [needle];
      const inboxSql = addOwnTrafficScope(
        `SELECT session_name, meta_json FROM inbox WHERE ${hasFile} AND meta_json LIKE ?1 ESCAPE '\\'`,
        inboxParams,
        scope,
        { from: "from_session", to: "session_name" },
      ) + " LIMIT 50";
      expect(explainDetails(inboxSql, ...inboxParams).join(" | ")).toContain("idx_inbox_network_has_file");

      const uiPlan = explainDetails(
        `SELECT meta_json FROM user_inbox WHERE user_id = ?1 AND network_id = ?2 AND ${hasFile} AND meta_json LIKE ?3 ESCAPE '\\' LIMIT 50`,
        U_ALICE, NET, needle,
      ).join(" | ");
      expect(uiPlan).toContain("idx_user_inbox_network_has_file");

      const dmPlan = explainDetails(
        `SELECT meta_json FROM user_inbox WHERE network_id = ?1 AND kind = '${HUMAN_DM_KIND}' AND (user_id = ?2 OR sender_user_id = ?2) AND ${hasFile} AND meta_json LIKE ?3 ESCAPE '\\' LIMIT 50`,
        NET, U_ALICE, needle,
      ).join(" | ");
      expect(dmPlan).toContain("idx_user_inbox_network_has_file");

      const grpPlan = explainDetails(
        `SELECT meta_json FROM chat_group_messages WHERE network_id = ?1 AND group_id IN (SELECT group_id FROM chat_group_members WHERE network_id = ?1 AND user_id = ?2) AND ${hasFile} AND meta_json LIKE ?3 ESCAPE '\\' LIMIT 50`,
        NET, U_ALICE, needle,
      ).join(" | ");
      expect(grpPlan).toContain("idx_chat_group_messages_network_has_file");
    };

    verifyAllPlans();
    db.exec("ANALYZE");
    verifyAllPlans();
  });

  test("authorization semantics stay exact (fail-closed + immediate revocation) and execute in milliseconds over 28k+ noise rows", () => {
    // Allow branches
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_TASK_OTHER_ATT)).toBe(true);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_TASK_REPLY_ATT)).toBe(true);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_INBOX_TO_SELF)).toBe(true);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_USER_INBOX_SELF)).toBe(true);
    expect(dmParticipantSeesFile(U_ALICE, NET, F_USER_INBOX_SELF)).toBe(true);
    expect(dmParticipantSeesFile(U_ALICE, NET, F_DM_SENT_BY_ALICE)).toBe(true);
    expect(groupMemberSeesFile(U_ALICE, NET, F_GROUP_ATT)).toBe(true);

    // Deny / fail-closed branches
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_TASK_SELF_ATT)).toBe(false);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_TASK_DENIED_AGENT)).toBe(false);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_TASK_OTHER_NET)).toBe(false);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_INBOX_FROM_SELF)).toBe(false);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_NONEXISTENT)).toBe(false);
    expect(dmParticipantSeesFile(U_ALICE, NET, F_NONEXISTENT)).toBe(false);
    expect(groupMemberSeesFile(U_ALICE, NET, F_NONEXISTENT)).toBe(false);

    // Latency check: worst-case miss across 28,000+ noise rows stays millisecond-level
    const iterations = 10;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_NONEXISTENT)).toBe(false);
      expect(dmParticipantSeesFile(U_ALICE, NET, F_NONEXISTENT)).toBe(false);
      expect(groupMemberSeesFile(U_ALICE, NET, F_NONEXISTENT)).toBe(false);
    }
    const avgMs = (performance.now() - t0) / iterations;
    expect(avgMs).toBeLessThan(50);

    // Immediate revocation (no stale positive cache)
    db.run("DELETE FROM network_member_agent_grants WHERE network_id = ?1 AND user_id = ?2 AND node_id = ?3", [NET, U_ALICE, BOT_OK.node]);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_TASK_OTHER_ATT)).toBe(false);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_TASK_REPLY_ATT)).toBe(false);
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_INBOX_TO_SELF)).toBe(false);
    // Direct user_inbox attachment remains visible even after agent grant revocation
    expect(restrictedMemberSeesFile(U_ALICE, ALICE_NAME, NET, F_USER_INBOX_SELF)).toBe(true);

    db.run("DELETE FROM chat_group_members WHERE group_id = ?1 AND user_id = ?2", [GRP, U_ALICE]);
    expect(groupMemberSeesFile(U_ALICE, NET, F_GROUP_ATT)).toBe(false);
  });
});
