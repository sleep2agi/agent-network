// #3271 —— 「到死都没被取走」的计数：**正控 + 负数用例**。
//
// 现场：一台节点上 4 条任务，一次又一次「等满 60 分钟 ⇒ expired」，而积压数**两次读数都是 4**。
// 「又过期了一条」是可见的（Hub 会发通知），但「这台节点连续 N 次一次都没取走」没有读数。
//
// 这个计数器属于「只有异常路径能让它 +1」那一类 ⇒ 必须有 must-fire：
//   ① 注入一条**未消费**就过期的任务 ⇒ 计数 +1（正控）
//   ② 注入一条**已消费**后过期的任务 ⇒ 计数**不动**（负数用例）
// 少了 ②，这个计数就退化成「过期了多少条」——而那是另一个更没用的数。
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "./db.js";
import { neverConsumedExpiryCounters, noteNeverConsumedExpiry, persistentNeverConsumedExpiries, resetNeverConsumedExpiryCountersForTest } from "./expiry-counters.js";
import { patrolExpiredTasks } from "./server.js";

const NET = "net_expiry_cnt";

function seedTask(id: string, opts: { toName: string; consumed: boolean; expiredSecondsAgo?: number }) {
  const ago = opts.expiredSecondsAgo ?? 120;
  db.run(
    `INSERT INTO tasks (task_id, network_id, from_name, to_name, content, status, created_at, expires_at, consumed_at)
     VALUES (?1, ?2, 'sender', ?3, 'fixture', 'delivered', datetime('now', '-1 hour'), datetime('now', ?4), ?5)`,
    [id, NET, opts.toName, `-${ago} seconds`, opts.consumed ? new Date(Date.now() - 3600_000).toISOString().replace("T", " ").slice(0, 19) : null],
  );
}

function cleanup() {
  try { db.run("DELETE FROM task_late_replies WHERE network_id = ?1", [NET]); } catch {}
  try { db.run("DELETE FROM tasks WHERE network_id = ?1", [NET]); } catch {}
}

beforeEach(() => { cleanup(); resetNeverConsumedExpiryCountersForTest(); });
afterAll(() => { cleanup(); });

describe("#3271 从未取走过的过期计数", () => {
  test("🔴 must-fire：未消费就过期的任务 ⇒ 该节点计数 +1", () => {
    seedTask("t_never_1", { toName: "stuck-node", consumed: false });
    patrolExpiredTasks();
    const c = neverConsumedExpiryCounters();
    expect(c.by_node["stuck-node"]).toBe(1);
    expect(c.total).toBe(1);
    expect(typeof c.since).toBe("string");   // 窗口左端必须在，否则「归零」与「没发生」同值
  });

  test("🔴 负数用例：**已消费**后过期的任务 ⇒ 计数不动（那不是「没人取」）", () => {
    seedTask("t_consumed_1", { toName: "busy-but-alive", consumed: true });
    patrolExpiredTasks();
    expect(neverConsumedExpiryCounters().total).toBe(0);
  });

  test("按节点分桶：两个节点各一条 ⇒ 各自 1，总数 2", () => {
    seedTask("t_a", { toName: "node-a", consumed: false });
    seedTask("t_b", { toName: "node-b", consumed: false });
    patrolExpiredTasks();
    const c = neverConsumedExpiryCounters();
    expect(c.by_node).toEqual({ "node-a": 1, "node-b": 1 });
    expect(c.total).toBe(2);
  });

  test("同一个节点连续 N 次 ⇒ 累加（这是「这一台从来不吃活」的证据形态）", () => {
    for (let i = 0; i < 4; i += 1) noteNeverConsumedExpiry("ghost-node");
    expect(neverConsumedExpiryCounters().by_node["ghost-node"]).toBe(4);
  });

  test("桶按名字排序且空桶不出现 —— 读数要能直接对比两次快照", () => {
    noteNeverConsumedExpiry("z-node");
    noteNeverConsumedExpiry("a-node");
    const c = neverConsumedExpiryCounters();
    expect(Object.keys(c.by_node)).toEqual(["a-node", "z-node"]);
  });
});

// ---- 派单侧硬闸（#3271）----
import { neverConsumeGate, NEVER_CONSUME_LIMIT, NEVER_CONSUME_STALE_MS, parseHubTime } from "./expiry-counters.js";

describe("#3271 派单侧硬闸：从未取走过的目标", () => {
  const NOW = Date.parse("2026-10-31T10:00:00.000Z");
  const counters = (n: number, alias = "ghost", lastAt = new Date(NOW - 60_000).toISOString()) => ({
    since: "2026-10-31T00:00:00.000Z",
    total: n,
    by_node: n > 0 ? { [alias]: n } : {},
    last_at: n > 0 ? { [alias]: lastAt } : {},
  });

  test("窗口内 0–2 次 ⇒ 放行（一次两次可能是宿主重启，三次才是形态）", () => {
    for (const n of [0, 1, 2]) {
      expect(neverConsumeGate({ alias: "ghost", counters: counters(n), force: false, forceAllowed: true, now: Date.parse("2026-10-31T10:00:00.000Z") }).ok).toBe(true);
    }
  });

  test("🔴 达到阈值 ⇒ 拒绝，且拒绝体给全（alias / expiries / window_since / 下一步）", () => {
    const r = neverConsumeGate({ alias: "ghost", counters: counters(NEVER_CONSUME_LIMIT), force: false, forceAllowed: true, now: Date.parse("2026-10-31T10:00:00.000Z") });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.error).toBe("target_never_consumes");
    expect(r.alias).toBe("ghost");
    expect(r.expiries).toBe(NEVER_CONSUME_LIMIT);
    expect(r.window_since).toBe("2026-10-31T00:00:00.000Z");
    expect(r.message).toContain("force:true");
  });

  test("人令牌 + force ⇒ 放行（出口存在，但必须显式）", () => {
    expect(neverConsumeGate({ alias: "ghost", counters: counters(9), force: true, forceAllowed: true, now: Date.parse("2026-10-31T10:00:00.000Z") }).ok).toBe(true);
  });

  test("🔴 节点令牌不能自己放行：force 传了也不算（forceAllowed=false）", () => {
    const r = neverConsumeGate({ alias: "ghost", counters: counters(9), force: true, forceAllowed: false, now: Date.parse("2026-10-31T10:00:00.000Z") });
    expect(r.ok).toBe(false);
  });

  test("别的节点的计数不影响本目标（分桶不是总数）", () => {
    const c = { since: "s", total: 9, by_node: { other: 9 }, last_at: { other: new Date().toISOString() } };
    expect(neverConsumeGate({ alias: "ghost", counters: c, force: false, forceAllowed: true, now: Date.parse("2026-10-31T10:00:00.000Z") }).ok).toBe(true);
  });
});

describe("#3271 证据的生命期必须 ≥ 故障的生命期（进程内计数器不够）", () => {
  const NOW = Date.parse("2026-10-31T10:00:00.000Z");
  const empty = { since: "2026-10-31T10:00:00.000Z", total: 0, by_node: {}, last_at: {} };

  // 🔴 这条是 2026-10-31 生产实测的 must-fire：
  //   `.254` 部署（22:39）后，我给一台**已经 10 次到死没被取走**的节点派单，
  //   闸返回 ok:true —— 因为计数器随进程重启归零，而故障是以「周」计的。
  test("🔴 内存计数为空，但 tasks 表里有 3 条历史 ⇒ 必须拒绝", () => {
    const r = neverConsumeGate({
      alias: "ghost", counters: empty, force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 3, last_at: new Date(NOW - 60_000).toISOString().replace("T", " ").slice(0, 19), last_reply_at: null },
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.expiries).toBe(3);
  });

  test("两个来源取**并集**（内存 2 + 表里 3 ⇒ 按 3 判，不是相加也不是取小）", () => {
    const counters = { since: "s", total: 2, by_node: { ghost: 2 }, last_at: { ghost: new Date(NOW - 60_000).toISOString() } };
    const r = neverConsumeGate({
      alias: "ghost", counters, force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 3, last_at: new Date(NOW - 60_000).toISOString().replace("T", " ").slice(0, 19), last_reply_at: null },
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.expiries).toBe(3);
  });

  // 🔴 语义修正（2026-10-31 第二次实测）：DB 证据**不用固定 TTL**。
  // 固定 2 小时是我拍的，而那台节点的故障节律是「天」——于是闸在 22 小时前的那次过期之后
  // 判「已恢复」并放行，而它这 22 小时一条都没回。
  // 现在 DB 证据自带边界（「最后一次回复之后」），陈旧不陈旧由回复本身回答。
  test("🔴 表里的历史很旧、但之后没有回复 ⇒ 仍然拒绝（固定 TTL 只留给纯内存计数）", () => {
    const r = neverConsumeGate({
      alias: "ghost", counters: empty, force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 9, last_at: "2026-10-20T00:00:00", last_reply_at: "2026-10-18T00:00:00" },
    });
    expect(r.ok).toBe(false);
  });

  test("纯内存计数仍然有 2 小时时效（没有回复时间可比，只能按时长兜底）", () => {
    const counters = { since: "s", total: 9, by_node: { ghost: 9 }, last_at: { ghost: new Date(NOW - 3 * 3600_000).toISOString() } };
    expect(neverConsumeGate({ alias: "ghost", counters, force: false, forceAllowed: true, now: NOW }).ok).toBe(true);
  });
});

describe("#3271 硬闸的时效：只数不衰减会把恢复了的节点永久拉黑", () => {
  const NOW = Date.parse("2026-10-31T10:00:00.000Z");
  const mk = (lastAtIso: string) => ({
    since: "2026-10-31T00:00:00.000Z",
    total: 5,
    by_node: { ghost: 5 },
    last_at: { ghost: lastAtIso },
  });

  test("最近一次是 1 分钟前 ⇒ 仍然拒（形态是新鲜的）", () => {
    const r = neverConsumeGate({ alias: "ghost", counters: mk(new Date(NOW - 60_000).toISOString()), force: false, forceAllowed: true, now: NOW });
    expect(r.ok).toBe(false);
  });

  test("🔴 最近一次超过 TTL ⇒ 放行（节点可能已恢复；计数仍留在读数里）", () => {
    const r = neverConsumeGate({ alias: "ghost", counters: mk(new Date(NOW - NEVER_CONSUME_STALE_MS - 1).toISOString()), force: false, forceAllowed: true, now: NOW });
    expect(r.ok).toBe(true);
  });

  test("读数里带 last_at —— 光有计数看不出「多久没犯了」", () => {
    resetNeverConsumedExpiryCountersForTest(new Date(NOW));
    noteNeverConsumedExpiry("ghost", NOW);
    const c = neverConsumedExpiryCounters();
    expect(c.last_at["ghost"]).toBe(new Date(NOW).toISOString());
    expect(c.by_node["ghost"]).toBe(1);
  });
});

describe("2026-11-13 内存计数也以「最后一次回复」为界（恢复了的节点不该等 Hub 重启）", () => {
  const NOW = Date.parse("2026-11-13T12:00:00.000Z");
  const sqlite = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
  const mem = (n: number, lastAtMs: number) => ({
    since: "2026-11-13T00:00:00.000Z", total: n, by_node: { ghost: n }, last_at: { ghost: new Date(lastAtMs).toISOString() },
  });

  test("🔴 内存 5 次过期（20 分钟前），之后节点回复过（5 分钟前）⇒ 放行", () => {
    const r = neverConsumeGate({
      alias: "ghost", counters: mem(5, NOW - 20 * 60_000), force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 0, last_at: null, last_reply_at: sqlite(NOW - 5 * 60_000) },
    });
    expect(r.ok).toBe(true);
  });

  test("负数用例：回复早于最近一次内存过期 ⇒ 仍然拒（它恢复前那一下不算恢复）", () => {
    const r = neverConsumeGate({
      alias: "ghost", counters: mem(5, NOW - 5 * 60_000), force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 0, last_at: null, last_reply_at: sqlite(NOW - 20 * 60_000) },
    });
    expect(r.ok).toBe(false);
  });

  test("负数用例：从来没回复过 ⇒ 内存计数照常生效", () => {
    const r = neverConsumeGate({
      alias: "ghost", counters: mem(5, NOW - 5 * 60_000), force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 0, last_at: null, last_reply_at: null },
    });
    expect(r.ok).toBe(false);
  });

  test("回复之后 DB 里又攒了 ≥3 条过期 ⇒ 仍然拒（DB 证据自带边界，不受这条修正影响）", () => {
    const r = neverConsumeGate({
      alias: "ghost", counters: mem(5, NOW - 20 * 60_000), force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 3, last_at: sqlite(NOW - 60_000), last_reply_at: sqlite(NOW - 5 * 60_000) },
    });
    expect(r.ok).toBe(false);
  });

  test("parseHubTime：SQLite 时间按 UTC 解析，不随宿主时区漂 8 小时", () => {
    expect(parseHubTime("2026-11-13 12:00:00")).toBe(NOW);
    expect(parseHubTime("2026-11-13T12:00:00")).toBe(NOW);
    expect(parseHubTime("2026-11-13T12:00:00.000Z")).toBe(NOW);
    expect(parseHubTime("2026-11-13T20:00:00+08:00")).toBe(NOW);
    expect(parseHubTime(null)).toBeNull();
    expect(parseHubTime("garbage")).toBeNull();
  });
});

describe("2026-11-16 内存计数只数「最后一次回复之后」的那几条（admin：TMA客户端欧 内存 4、回复后实际 2，仍被拒）", () => {
  const NOW = Date.parse("2026-11-16T03:00:00.000Z");
  const sqlite = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
  const iso = (ms: number) => new Date(ms).toISOString();
  const memAt = (times: number[]) => ({
    since: "2026-11-15T13:17:00.000Z", total: times.length, by_node: { tma: times.length },
    last_at: { tma: iso(times[times.length - 1]) }, recent_at: { tma: times.map(iso) },
  });

  test("🔴 回复前 3 次 + 回复后 1 次 ⇒ 只算 1 次，放行", () => {
    const h = 60 * 60_000;
    const r = neverConsumeGate({
      alias: "tma", counters: memAt([NOW - 13 * h, NOW - 12 * h, NOW - 11 * h, NOW - 1 * h]), force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 1, last_at: sqlite(NOW - h), last_reply_at: sqlite(NOW - 2 * h) },
    });
    expect(r.ok).toBe(true);
  });

  test("负数用例：回复后又过期 3 次 ⇒ 仍然拒，拒绝体带 last_reply_at", () => {
    const m = 60_000;
    const r = neverConsumeGate({
      alias: "tma", counters: memAt([NOW - 90 * m, NOW - 30 * m, NOW - 20 * m, NOW - 10 * m]), force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 0, last_at: null, last_reply_at: sqlite(NOW - 60 * m) },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.expiries).toBe(3);
      expect(r.last_reply_at).toBe(sqlite(NOW - 60 * m));
    }
  });

  test("没有 recent_at（旧快照）⇒ 退回原来的整桶计数", () => {
    const m = 60_000;
    const r = neverConsumeGate({
      alias: "tma", counters: { since: "x", total: 4, by_node: { tma: 4 }, last_at: { tma: iso(NOW - 10 * m) } }, force: false, forceAllowed: true, now: NOW,
      persistent: { expiries: 0, last_at: null, last_reply_at: sqlite(NOW - 60 * m) },
    });
    expect(r.ok).toBe(false);
  });

  test("noteNeverConsumedExpiry 记下逐条时刻，最多 16 条", () => {
    resetNeverConsumedExpiryCountersForTest(new Date(NOW));
    for (let i = 0; i < 20; i++) noteNeverConsumedExpiry("tma", NOW + i * 1000);
    const c = neverConsumedExpiryCounters();
    expect(c.by_node.tma).toBe(20);
    expect(c.recent_at?.tma.length).toBe(16);
    expect(c.recent_at?.tma[15]).toBe(iso(NOW + 19 * 1000));
    expect(c.last_at.tma).toBe(iso(NOW + 19 * 1000));
  });
});

describe("#5893 现场复现：纳管 task_late_replies + cancel_task/expired-hygiene 解除内存假锁", () => {
  const NOW = Date.parse("2026-11-30T19:46:00.000Z");
  const sqlite = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
  const iso = (ms: number) => new Date(ms).toISOString();
  const memAt = (alias: string, times: number[]) => ({
    since: "2026-11-30T12:00:00.000Z",
    total: times.length,
    by_node: { [alias]: times.length },
    last_at: { [alias]: iso(times[times.length - 1]) },
    recent_at: { [alias]: times.map(iso) },
  });

  test("🔴 复现①：连续 3 条巡检过期锁闸后，节点发 task_late_replies(replied) ⇒ 立即清闸放行", () => {
    seedTask("t_5893_lr_1", { toName: "tma-live", consumed: false });
    seedTask("t_5893_lr_2", { toName: "tma-live", consumed: false });
    seedTask("t_5893_lr_3", { toName: "tma-live", consumed: false });
    patrolExpiredTasks();

    const before = neverConsumeGate({
      alias: "tma-live",
      counters: neverConsumedExpiryCounters(),
      force: false,
      forceAllowed: false,
      persistent: persistentNeverConsumedExpiries(db, "tma-live", NET),
    });
    expect(before.ok).toBe(false);

    // 节点迟到回复（即使与 patrolExpiredTasks 在同一秒内，SQLite datetime('now') 截断毫秒也能清闸）
    db.run(
      `INSERT INTO task_late_replies (late_reply_id, inbox_id, task_id, network_id, from_node_id, thread_id, turn_id, status, result)
       VALUES ('lr_5893_1', 'inb_5893_1', 't_5893_lr_1', ?1, 'n_tma', 'th_1', 'turn_1', 'replied', 'done late')`,
      [NET],
    );

    const after = neverConsumeGate({
      alias: "tma-live",
      counters: neverConsumedExpiryCounters(),
      force: false,
      forceAllowed: false,
      persistent: persistentNeverConsumedExpiries(db, "tma-live", NET),
    });
    expect(after.ok).toBe(true);
  });

  test("🔴 复现②：连续 3 条巡检过期后被 cancel_task/expired-hygiene 清理至 <3 ⇒ 解除内存假锁立即放行", () => {
    seedTask("t_5893_hyg_1", { toName: "tma-hygiene", consumed: false });
    seedTask("t_5893_hyg_2", { toName: "tma-hygiene", consumed: false });
    seedTask("t_5893_hyg_3", { toName: "tma-hygiene", consumed: false });
    patrolExpiredTasks();

    const locked = neverConsumeGate({
      alias: "tma-hygiene",
      counters: neverConsumedExpiryCounters(),
      force: false,
      forceAllowed: false,
      persistent: persistentNeverConsumedExpiries(db, "tma-hygiene", NET),
    });
    expect(locked.ok).toBe(false);

    // 模拟 cancel_task / expired-hygiene 把过期行取消掉，DB 未取消过期行归零（< 3）
    db.run(
      `UPDATE tasks SET status = 'cancelled', result = 'expired-hygiene', completed_at = datetime('now')
        WHERE network_id = ?1 AND to_name = 'tma-hygiene' AND status = 'expired'`,
      [NET],
    );

    const unlocked = neverConsumeGate({
      alias: "tma-hygiene",
      counters: neverConsumedExpiryCounters(),
      force: false,
      forceAllowed: false,
      persistent: persistentNeverConsumedExpiries(db, "tma-hygiene", NET),
    });
    expect(unlocked.ok).toBe(true);
  });

  test("🔴 负例：4 条过期仅取消 1 条（DB 仍剩 3 条未取消且无回复）⇒ 仍严格拒发 target_never_consumes", () => {
    seedTask("t_5893_neg_1", { toName: "tma-dead", consumed: false });
    seedTask("t_5893_neg_2", { toName: "tma-dead", consumed: false });
    seedTask("t_5893_neg_3", { toName: "tma-dead", consumed: false });
    seedTask("t_5893_neg_4", { toName: "tma-dead", consumed: false });
    patrolExpiredTasks();

    db.run(
      `UPDATE tasks SET status = 'cancelled', result = 'expired-hygiene', completed_at = datetime('now')
        WHERE task_id = 't_5893_neg_1'`,
    );

    const r = neverConsumeGate({
      alias: "tma-dead",
      counters: neverConsumedExpiryCounters(),
      force: false,
      forceAllowed: false,
      persistent: persistentNeverConsumedExpiries(db, "tma-dead", NET),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe("target_never_consumes");
      expect(r.expiries).toBe(3);
    }
  });

  test("清理边界后只新增 1 次过期 ⇒ 放行；清理边界后再连续过期 3 次 ⇒ 再次拒发", () => {
    const m = 60_000;
    const cancelAt = sqlite(NOW - 30 * m);

    const oneAfter = neverConsumeGate({
      alias: "tma",
      counters: memAt("tma", [NOW - 60 * m, NOW - 50 * m, NOW - 40 * m, NOW - 10 * m]),
      force: false,
      forceAllowed: true,
      now: NOW,
      persistent: { expiries: 1, last_at: sqlite(NOW - 10 * m), last_reply_at: null, last_cancelled_at: cancelAt },
    });
    expect(oneAfter.ok).toBe(true);

    const threeAfter = neverConsumeGate({
      alias: "tma",
      counters: memAt("tma", [NOW - 60 * m, NOW - 20 * m, NOW - 15 * m, NOW - 10 * m]),
      force: false,
      forceAllowed: true,
      now: NOW,
      persistent: { expiries: 3, last_at: sqlite(NOW - 10 * m), last_reply_at: null, last_cancelled_at: cancelAt },
    });
    expect(threeAfter.ok).toBe(false);
    if (!threeAfter.ok) expect(threeAfter.expiries).toBe(3);
  });

  test("SQLite 整秒边界与毫秒级内存时间戳：同秒清理放行，次秒起新增过期继续计数", () => {
    const sec = Date.parse("2026-11-30T19:46:00.000Z");
    const sameSec = neverConsumeGate({
      alias: "tma",
      counters: memAt("tma", [sec + 100, sec + 300, sec + 650]),
      force: false,
      forceAllowed: true,
      now: sec + 900,
      persistent: { expiries: 0, last_at: null, last_reply_at: null, last_cancelled_at: "2026-11-30 19:46:00" },
    });
    expect(sameSec.ok).toBe(true);

    const nextSec = neverConsumeGate({
      alias: "tma",
      counters: memAt("tma", [sec + 1000, sec + 2000, sec + 3000]),
      force: false,
      forceAllowed: true,
      now: sec + 5000,
      persistent: { expiries: 0, last_at: null, last_reply_at: null, last_cancelled_at: "2026-11-30 19:46:00" },
    });
    expect(nextSec.ok).toBe(false);
  });
});
