// #3271 第二次修正的**数据层**判据：证据必须以「最后一次成功回复」为界。
//
// 为什么这条要有 DB 级测试：边界逻辑在 SQL 里（`created_at > MAX(COALESCE(completed_at, created_at))`），
// 纯函数测试用假的 get() 喂数据只能证明「我按我想的组装了」，证明不了「SQL 真的这么筛」。
//
// 现场（2026-10-31 生产实测）：
//   TM官网运维 replied 252 条、expired 37 条，而 consumed_at 全为 NULL
//   ⇒「consumed_at IS NULL」被当成了「从未取走」，然而它明明会回。
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { db } from "./db.js";
import { persistentNeverConsumedExpiries } from "./expiry-counters.js";

const NET = "net_expiry_evidence";
const NET_OTHER = "net_expiry_evidence_other";
const ALIAS = "ghost-node";

function task(
  id: string,
  status: string,
  createdAt: string,
  extra: {
    result?: string | null;
    completed_at?: string | null;
    consumed_at?: string | null;
    toName?: string;
    networkId?: string;
  } = {},
) {
  db.run(
    `INSERT INTO tasks (task_id, to_name, status, content, network_id, created_at, result, completed_at, consumed_at)
     VALUES (?1, ?2, ?3, 'probe', ?4, ?5, ?6, ?7, ?8)`,
    [
      id,
      extra.toName ?? ALIAS,
      status,
      extra.networkId ?? NET,
      createdAt,
      extra.result ?? null,
      extra.completed_at ?? null,
      extra.consumed_at ?? null,
    ],
  );
}

function lateReply(
  id: string,
  taskId: string,
  status: "replied" | "failed" | "cancelled",
  createdAt: string,
  networkId = NET,
  fromNodeId = "n_test",
) {
  db.run(
    `INSERT INTO task_late_replies (late_reply_id, inbox_id, task_id, network_id, from_node_id, thread_id, turn_id, status, result, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'th_1', ?6, ?7, 'late body', ?8)`,
    [id, `inb_${id}`, taskId, networkId, fromNodeId, `turn_${id}`, status, createdAt],
  );
}

function cleanup() {
  try { db.run("DELETE FROM task_late_replies WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]); } catch {}
  try { db.run("DELETE FROM nodes WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]); } catch {}
  db.run("DELETE FROM tasks WHERE network_id IN (?1, ?2)", [NET, NET_OTHER]);
}

beforeEach(cleanup);
afterAll(cleanup);

describe("#3271 持久证据：以「最后一次回复」为界", () => {
  test("🔴 回复之后的过期才算数：回复之前的过期不计入", () => {
    const now = Date.parse("2026-10-31T22:00:00.000Z");
    // 两次过期在回复之前 —— 那说明它当时还在服务，不该算作「之后没回」
    task("t_old1", "expired", "2026-10-30 10:00:00");
    task("t_old2", "expired", "2026-10-30 11:00:00");
    // 一次成功回复（completed_at 比 created_at 晚）
    task("t_reply", "replied", "2026-10-30 12:00:00", { result: "ok", completed_at: "2026-10-30 12:05:00" });
    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now });
    expect(ev.last_reply_at).toBe("2026-10-30 12:05:00");
    expect(ev.expiries).toBe(0);
  });

  test("🔴 回复之后又连续过期 ⇒ 计数（这才是「它没在服务」）", () => {
    const now = Date.parse("2026-10-31T22:00:00.000Z");
    task("t_reply", "replied", "2026-10-29 12:00:00", { result: "ok", completed_at: "2026-10-29 12:05:00" });
    task("t_e1", "expired", "2026-10-31 09:00:00");
    task("t_e2", "expired", "2026-10-31 10:00:00");
    task("t_e3", "expired", "2026-10-31 11:00:00");
    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now });
    expect(ev.expiries).toBe(3);
    expect(ev.last_at).toBe("2026-10-31 11:00:00");
    expect(ev.last_reply_at).toBe("2026-10-29 12:05:00");
  });

  test("「过期但有回复」不算：那是失败，不是没人接", () => {
    const now = Date.parse("2026-10-31T22:00:00.000Z");
    task("t_e1", "expired", "2026-10-31 09:00:00", { result: "回过了但还是被判过期" });
    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now });
    expect(ev.expiries).toBe(0);
  });

  test("从来没有回复过 ⇒ last_reply_at 为 null（那才是真正的「从未消费」）", () => {
    const now = Date.parse("2026-10-31T22:00:00.000Z");
    task("t_e1", "expired", "2026-10-31 09:00:00");
    task("t_e2", "expired", "2026-10-31 10:00:00");
    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now });
    expect(ev.last_reply_at).toBeNull();
    expect(ev.expiries).toBe(2);
  });

  test("窗口外的旧账不算：lookback 之外的不再计入", () => {
    const now = Date.parse("2026-10-31T22:00:00.000Z");
    task("t_ancient", "expired", "2026-01-01 00:00:00");
    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now });
    expect(ev.expiries).toBe(0);
  });

  // #3271 后续 —— 诊断探针不算证据。
  // 现场：我给一台节点派了 3 条 probe 去测「它到底消不消费」，其中 2 条过期 ⇒
  // 「回复后无回复过期 = 2」，再涨一条就会触发闸 —— 而那一条也会是我的 probe。
  // **用自己的探针去证明节点不行，是自证。** ⇒ meta_json 里带 `"probe"` 的行不参与计数。
  test("🔴 meta_json 里带 probe 的过期不计入（诊断流量不是证据）", () => {
    const now = Date.parse("2026-10-31T22:00:00.000Z");
    db.run(
      `INSERT INTO tasks (task_id, to_name, status, content, network_id, created_at, meta_json)
       VALUES ('t_probe', ?1, 'expired', 'probe', ?2, '2026-10-31 09:00:00', '{"probe":true}')`,
      [ALIAS, NET]);
    task("t_real", "expired", "2026-10-31 10:00:00");
    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now });
    expect(ev.expiries).toBe(1);            // 只剩那条真活
  });

  test("别的节点的账不串台", () => {
    const now = Date.parse("2026-10-31T22:00:00.000Z");
    db.run(
      `INSERT INTO tasks (task_id, to_name, status, content, network_id, created_at)
       VALUES ('t_other', 'someone-else', 'expired', 'probe', ?1, '2026-10-31 09:00:00')`, [NET]);
    expect(persistentNeverConsumedExpiries(db, ALIAS, NET, { now }).expiries).toBe(0);
    expect(persistentNeverConsumedExpiries(db, "someone-else", NET, { now }).expiries).toBe(1);
  });
});

describe("#5893 持久证据：纳管 task_late_replies 与 cancel_task/expired-hygiene 清理边界", () => {
  const NOW = Date.parse("2026-11-30T20:00:00.000Z");

  test("🔴 task_late_replies (status='replied') 推进 last_reply_at 并清空之前的过期计数", () => {
    task("t_reply_old", "replied", "2026-11-30 18:00:00", { result: "ok", completed_at: "2026-11-30 18:05:00" });
    task("t_e1", "expired", "2026-11-30 18:30:00", { completed_at: "2026-11-30 19:00:00" });
    task("t_e2", "expired", "2026-11-30 18:40:00", { completed_at: "2026-11-30 19:10:00" });
    task("t_e3", "expired", "2026-11-30 18:50:00", { completed_at: "2026-11-30 19:20:00" });
    lateReply("lr_1", "t_e1", "replied", "2026-11-30 19:40:00");

    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now: NOW });
    expect(ev.last_reply_at).toBe("2026-11-30 19:40:00");
    expect(ev.expiries).toBe(0);
  });

  test("tasks 正常回复比 task_late_replies 更新时，保留较新的 tasks 回复时刻", () => {
    task("t_e1", "expired", "2026-11-30 18:30:00", { completed_at: "2026-11-30 19:00:00" });
    lateReply("lr_old", "t_e1", "replied", "2026-11-30 19:10:00");
    task("t_reply_new", "replied", "2026-11-30 19:20:00", { result: "ok", completed_at: "2026-11-30 19:50:00" });

    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now: NOW });
    expect(ev.last_reply_at).toBe("2026-11-30 19:50:00");
    expect(ev.expiries).toBe(0);
  });

  test("负例：failed / cancelled 迟到回复、或别的节点/别的网络的迟到回复，不推进 last_reply_at", () => {
    task("t_e1", "expired", "2026-11-30 18:30:00", { completed_at: "2026-11-30 19:00:00" });
    task("t_e2", "expired", "2026-11-30 18:40:00", { completed_at: "2026-11-30 19:10:00" });
    task("t_e3", "expired", "2026-11-30 18:50:00", { completed_at: "2026-11-30 19:20:00" });
    task("t_other_node", "expired", "2026-11-30 18:55:00", { toName: "other-node" });
    task("t_other_net", "expired", "2026-11-30 18:55:00", { networkId: NET_OTHER });

    lateReply("lr_fail", "t_e1", "failed", "2026-11-30 19:40:00");
    lateReply("lr_cancel", "t_e2", "cancelled", "2026-11-30 19:41:00");
    lateReply("lr_other_node", "t_other_node", "replied", "2026-11-30 19:42:00");
    lateReply("lr_other_net", "t_other_net", "replied", "2026-11-30 19:43:00", NET_OTHER);

    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now: NOW });
    expect(ev.last_reply_at).toBeNull();
    expect(ev.expiries).toBe(3);
  });

  test("兼容：缺少 task_late_replies 表的最小化 SQLite 夹具不抛异常，且支持 status='completed'", () => {
    const bare = new Database(":memory:");
    bare.exec(`
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        to_name TEXT,
        network_id TEXT,
        status TEXT,
        result TEXT,
        created_at TEXT,
        completed_at TEXT,
        meta_json TEXT
      );
    `);
    bare.run(
      `INSERT INTO tasks (task_id, to_name, network_id, status, created_at)
       VALUES ('b1', 'ghost', 'n1', 'expired', '2026-11-30 19:00:00'),
              ('b2', 'ghost', 'n1', 'expired', '2026-11-30 19:10:00'),
              ('b3', 'ghost', 'n1', 'expired', '2026-11-30 19:20:00')`,
    );
    const adapter = {
      get: <T = any>(sql: string, ...params: any[]) => bare.query(sql).get(...params) as T | null,
    };
    const ev1 = persistentNeverConsumedExpiries(adapter, "ghost", "n1", { now: NOW });
    expect(ev1.last_reply_at).toBeNull();
    expect(ev1.expiries).toBe(3);

    // 建出无 CHECK 约束的 task_late_replies 表并写入 status='completed'，验证同样纳管
    bare.exec(`
      CREATE TABLE task_late_replies (
        late_reply_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    bare.run(
      `INSERT INTO task_late_replies (late_reply_id, task_id, status, created_at)
       VALUES ('lr_c1', 'b1', 'completed', '2026-11-30 19:40:00')`,
    );
    const ev2 = persistentNeverConsumedExpiries(adapter, "ghost", "n1", { now: NOW });
    expect(ev2.last_reply_at).toBe("2026-11-30 19:40:00");
    expect(ev2.expiries).toBe(0);
    bare.close();
  });

  test("cancel_task / expired-hygiene 取消过期行后返回 last_cancelled_at，部分取消留 ≥3 条时仍保留 3", () => {
    task("t_c1", "cancelled", "2026-11-30 18:10:00", { result: "expired-hygiene", completed_at: "2026-11-30 19:45:00" });
    task("t_e1", "expired", "2026-11-30 18:20:00", { completed_at: "2026-11-30 19:20:00" });
    task("t_e2", "expired", "2026-11-30 18:30:00", { completed_at: "2026-11-30 19:30:00" });
    task("t_e3", "expired", "2026-11-30 18:40:00", { completed_at: "2026-11-30 19:40:00" });

    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now: NOW });
    expect(ev.last_cancelled_at).toBe("2026-11-30 19:45:00");
    expect(ev.expiries).toBe(3);
  });

  test("混合 ISO ('T') 与 SQLite (' ') 时间戳时按实际时间比较，且保留非零毫秒精度", () => {
    // 较旧的回复是 ISO 格式（18:00），较新的回复是 SQLite 空格格式（19:30）
    task("t_reply_iso_old", "replied", "2026-11-30T18:00:00.000Z", { result: "ok" });
    task("t_reply_sql_new", "replied", "2026-11-30 19:20:00", { result: "ok", completed_at: "2026-11-30 19:30:00" });
    // 19:00 过期行早于 19:30 回复，不应计入
    task("t_e_before", "expired", "2026-11-30T19:00:00.000Z");

    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now: NOW });
    expect(ev.last_reply_at).toBe("2026-11-30 19:30:00");
    expect(ev.expiries).toBe(0);

    // 同秒内 .100Z 回复之后 .900Z 才过期，不能因为截断到整秒而把过期吞掉
    task("t_reply_ms", "replied", "2026-11-30T19:40:00.100Z", { result: "ok", completed_at: "2026-11-30T19:40:00.100Z" });
    task("t_e_after_ms", "expired", "2026-11-30T19:35:00.000Z", { completed_at: "2026-11-30T19:40:00.900Z" });
    const evMs = persistentNeverConsumedExpiries(db, ALIAS, NET, { now: NOW });
    expect(evMs.last_reply_at).toBe("2026-11-30 19:40:00.100");
    expect(evMs.expiries).toBe(1);
  });

  test("🔴 边界按过期转终态时刻 completed_at 判：早于回复入队但晚于回复才过期的 3 条仍须计入", () => {
    task("t_e1", "expired", "2026-11-30 18:00:00", { completed_at: "2026-11-30 19:10:00" });
    task("t_e2", "expired", "2026-11-30 18:05:00", { completed_at: "2026-11-30 19:20:00" });
    task("t_e3", "expired", "2026-11-30 18:10:00", { completed_at: "2026-11-30 19:30:00" });
    // 回复发生在 18:30（晚于 created_at，早于 3 条的 completed_at）
    task("t_reply_mid", "replied", "2026-11-30 18:25:00", { result: "ok", completed_at: "2026-11-30 18:30:00" });

    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now: NOW });
    expect(ev.last_reply_at).toBe("2026-11-30 18:30:00");
    expect(ev.expiries).toBe(3);
  });

  test("🔴 节点改名后历史任务仍挂旧 alias，但 task_late_replies 带稳定 from_node_id ⇒ 仍能识别存活", () => {
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, runtime, network_id)
       VALUES ('n_renamed_5893', ?1, ?1, 'codex-app-server', ?2)`,
      [ALIAS, NET],
    );
    // 改名前旧 alias 上的一条任务，后来由同一 node_id 发回迟到回复
    task("t_old_alias", "expired", "2026-11-30 18:00:00", { toName: "legacy-alias-before-rename", completed_at: "2026-11-30 18:30:00" });
    // 改名后新 alias 上先攒了 3 条过期
    task("t_new_e1", "expired", "2026-11-30 18:40:00", { completed_at: "2026-11-30 19:00:00" });
    task("t_new_e2", "expired", "2026-11-30 18:50:00", { completed_at: "2026-11-30 19:10:00" });
    task("t_new_e3", "expired", "2026-11-30 18:55:00", { completed_at: "2026-11-30 19:20:00" });
    lateReply("lr_renamed", "t_old_alias", "replied", "2026-11-30 19:40:00", NET, "n_renamed_5893");

    const ev = persistentNeverConsumedExpiries(db, ALIAS, NET, { now: NOW });
    expect(ev.last_reply_at).toBe("2026-11-30 19:40:00");
    expect(ev.expiries).toBe(0);
  });
});
