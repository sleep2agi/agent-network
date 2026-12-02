// #2571（第三轮）—— 告警阈值从「全局常数」改成「每个目标自己的 p99 基线」。
//
// 现场（2026-10-27）：同一个 `10 分钟没消费就报警` 的判据，在两种节奏下表现相反 ——
//   7 天基线：delivered→首次活动 p90=6s、p99=12min ⇒ 超过 600s 只占 1.2%
//   某一晚：  p90=411s、p99=1573s             ⇒ 超过 600s 占 5.4%，其中 43% 最终成功
// 全队一起变慢时，全局常数会炸一屏；而单个节点卡死时，又必须能显形。
//
// 这个文件钉住四件事：
//   1. 没有基线（样本不足/老库）⇒ **与 .163 完全一致**（沿用全局下限，不漏报不误报）；
//   2. 基线比全局更宽（慢节点）⇒ 更晚才报；
//   3. 基线比全局更窄（快节点）⇒ **仍然不早于全局下限**（不允许比 600s 更敏感）；
//   4. 基线只由**成功且已进 runtime** 的样本算出来，且样本不足不写行。

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db } from "./db.js";
import { sqliteToPostgres } from "./db-adapter.js";
import {
  ALIAS_BASELINE_TABLE,
  BASELINE_MIN_SAMPLES,
  aliasBaseline,
  aliasBaselineRefreshState,
  ensureAliasBaselineTable,
  refreshAliasBaseline,
} from "./alias-baseline.js";
import { recordDeliveredStaleEvents } from "./task-lifecycle-watcher.js";

const stamp = `${Date.now()}`;
let NET = "";
const NOW = new Date("2026-10-27T03:00:00.000Z");

function iso(secondsAgo: number): string {
  return new Date(NOW.getTime() - secondsAgo * 1000).toISOString().slice(0, 19).replace("T", " ");
}

function seedTask(id: string, toName: string, deliveredSecondsAgo: number) {
  db.run(
    `INSERT INTO tasks (task_id, from_name, to_name, status, content, delivered_at, network_id)
     VALUES (?1, 'sender', ?2, 'delivered', 'baseline fixture', ?3, ?4)`,
    [id, toName, iso(deliveredSecondsAgo), NET],
  );
}

function seedSession(alias: string, status: string) {
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, status, network_id, registered_at)
     VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))`,
    [`res_${alias}_${stamp}`, alias, `n_${alias}_${stamp}`, status, NET],
  );
}

function setBaseline(alias: string, p99: number, samples = 100) {
  ensureAliasBaselineTable();
  db.run(
    `INSERT INTO ${ALIAS_BASELINE_TABLE} (alias, network_id, p99_seconds, samples, computed_at)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(alias, network_id) DO UPDATE SET p99_seconds = excluded.p99_seconds, samples = excluded.samples`,
    [alias, NET, p99, samples, NOW.toISOString()],
  );
}

const eventsFor = (taskId: string) =>
  db.all<{ event_type: string }>("SELECT event_type FROM task_events WHERE task_id = ?1", [taskId]).map(r => r.event_type);

beforeAll(async () => {
  const { register } = await import("./auth.js");
  const auth = register(`baseline_owner_${stamp}`, "Baseline-Owner-Strong-1!", undefined, "tester");
  expect(auth.ok).toBe(true);
  NET = auth.network_id!;
  ensureAliasBaselineTable();
});

afterAll(() => {
  try {
    db.run(`DELETE FROM task_events WHERE task_id LIKE ?1`, [`bl-%-${stamp}`]);
    db.run(`DELETE FROM tasks WHERE task_id LIKE ?1`, [`bl-%-${stamp}`]);
    db.run(`DELETE FROM sessions WHERE alias LIKE ?1`, [`bl-%-${stamp}`]);
    db.run(`DELETE FROM ${ALIAS_BASELINE_TABLE} WHERE alias LIKE ?1`, [`bl-%-${stamp}`]);
  } catch {}
});

describe("#2571 alias p99 baseline", () => {
  test("没有基线 ⇒ 沿用全局下限（与 .163 行为一致）", () => {
    seedSession(`bl-nobase-${stamp}`, "idle");
    seedTask(`bl-nobase-task-${stamp}`, `bl-nobase-${stamp}`, 700);
    recordDeliveredStaleEvents(NOW);
    expect(eventsFor(`bl-nobase-task-${stamp}`)).toContain("task.warning.delivered_stale_600s");
  });

  test("基线更宽（慢节点）：700 秒不报，超过 p99×1.5 才报", () => {
    seedSession(`bl-slow-${stamp}`, "idle");
    setBaseline(`bl-slow-${stamp}`, 3600); // 阈值 5400s
    seedTask(`bl-slow-700-${stamp}`, `bl-slow-${stamp}`, 700);
    seedTask(`bl-slow-6000-${stamp}`, `bl-slow-${stamp}`, 6000);
    recordDeliveredStaleEvents(NOW);
    expect(eventsFor(`bl-slow-700-${stamp}`)).toEqual([]);
    expect(eventsFor(`bl-slow-6000-${stamp}`)).toContain("task.warning.delivered_stale_600s");
  });

  test("基线极大（p99=50min）时，等满 30 分钟仍然报（上限兜底）", () => {
    seedSession(`bl-very-slow-${stamp}`, "idle");
    setBaseline(`bl-very-slow-${stamp}`, 3017); // ×1.5 = 4525s，若无上限就永远不报
    seedTask(`bl-very-slow-1900-${stamp}`, `bl-very-slow-${stamp}`, 1900);
    seedTask(`bl-very-slow-1700-${stamp}`, `bl-very-slow-${stamp}`, 1700);
    recordDeliveredStaleEvents(NOW);
    expect(eventsFor(`bl-very-slow-1900-${stamp}`)).toContain("task.warning.delivered_stale_600s");
    expect(eventsFor(`bl-very-slow-1700-${stamp}`)).toEqual([]);
  });

  test("基线更窄（快节点）：不允许比全局下限更敏感", () => {
    seedSession(`bl-fast-${stamp}`, "idle");
    setBaseline(`bl-fast-${stamp}`, 2); // 阈值 max(600, 3) = 600
    seedTask(`bl-fast-120-${stamp}`, `bl-fast-${stamp}`, 120);
    recordDeliveredStaleEvents(NOW);
    expect(eventsFor(`bl-fast-120-${stamp}`)).toEqual([]);
  });

  test("refresh 只用成功且已进 runtime 的样本", () => {
    const alias = `bl-refresh-${stamp}`;
    // 20 条成功的（delivered→started 各 10s），2 条失败的（不应计入）
    for (let i = 0; i < BASELINE_MIN_SAMPLES; i++) {
      db.run(
        `INSERT INTO tasks (task_id, from_name, to_name, status, content, delivered_at, started_at, completed_at, network_id)
         VALUES (?1, 'sender', ?2, 'replied', 'x', ?3, ?4, ?5, ?6)`,
        [`bl-ref-ok-${i}-${stamp}`, alias, iso(1000 - i), iso(990 - i), iso(985 - i), NET],
      );
    }
    for (let i = 0; i < 5; i++) {
      db.run(
        `INSERT INTO tasks (task_id, from_name, to_name, status, content, delivered_at, completed_at, network_id)
         VALUES (?1, 'sender', ?2, 'failed', 'x', ?3, ?4, ?5)`,
        [`bl-ref-bad-${i}-${stamp}`, alias, iso(5000 - i), iso(1000), NET],
      );
    }
    refreshAliasBaseline(NOW);
    const row = aliasBaseline(alias, NET);
    expect(row).not.toBeNull();
    expect(row!.samples).toBe(BASELINE_MIN_SAMPLES); // 失败的不算
    expect(row!.p99Seconds).toBeGreaterThanOrEqual(9); // 10s 左右的样本
    expect(row!.p99Seconds).toBeLessThanOrEqual(11);
  });

  test("刷新状态可读（/health 用）：时间 / 写入行数 / 当前总行数", () => {
    refreshAliasBaseline(NOW);
    const state = aliasBaselineRefreshState();
    expect(state).not.toBeNull();
    expect(typeof state!.at).toBe("string");
    expect(state!.rows).toBeGreaterThanOrEqual(0);
    expect(state!.aliases).toBeGreaterThanOrEqual(1); // 前面用例已写入若干 alias
  });

  test("样本不足不写基线行（退回全局）", () => {
    const alias = `bl-thin-${stamp}`;
    for (let i = 0; i < BASELINE_MIN_SAMPLES - 1; i++) {
      db.run(
        `INSERT INTO tasks (task_id, from_name, to_name, status, content, delivered_at, started_at, completed_at, network_id)
         VALUES (?1, 'sender', ?2, 'replied', 'x', ?3, ?4, ?5, ?6)`,
        [`bl-thin-${i}-${stamp}`, alias, iso(1000 - i), iso(995 - i), iso(990 - i), NET],
      );
    }
    refreshAliasBaseline(NOW);
    expect(aliasBaseline(alias, NET)).toBeNull();
  });

  test("#5936 PostgreSQL 方言下 refreshAliasBaseline 不发出 julianday / 2-arg MAX / 无别名子查询，且所有绑定参数均被引用", () => {
    const captured: Array<{ pgSql: string; params: unknown[] }> = [];
    const origRun = db.run.bind(db);
    const origExec = db.exec.bind(db);
    const origGet = db.get.bind(db);
    const origDialect = db.dialect;

    Object.defineProperty(db, "dialect", { value: "postgres", configurable: true, writable: true });
    (db as any).exec = (sql: string) => {
      if (origDialect === "postgres") return origExec(sql);
    };
    (db as any).run = (sql: string, params?: unknown[]) => {
      captured.push({ pgSql: sqliteToPostgres(sql), params: params ?? [] });
      if (origDialect === "postgres") return origRun(sql, params);
      return { changes: 0 };
    };
    (db as any).get = (sql: string, ...params: unknown[]) => {
      if (origDialect === "postgres") return origGet(sql, ...params);
      return { n: 0 };
    };
    try {
      refreshAliasBaseline(NOW);
    } finally {
      Object.defineProperty(db, "dialect", { value: origDialect, configurable: true, writable: true });
      (db as any).run = origRun;
      (db as any).exec = origExec;
      (db as any).get = origGet;
    }

    const upsert = captured.find((c) => /INSERT\s+INTO\s+alias_latency_baseline/i.test(c.pgSql));
    expect(upsert).toBeDefined();
    expect(upsert!.pgSql).not.toMatch(/\bjulianday\s*\(/i);
    expect(upsert!.pgSql).not.toMatch(/\bMAX\s*\([^,)]+,/i);
    expect(upsert!.pgSql).toMatch(/EXTRACT\s*\(\s*EPOCH\s+FROM/i);
    expect(upsert!.pgSql).toMatch(/\)\s+AS\s+base\b/i);
    expect(upsert!.pgSql).toMatch(/\)\s+AS\s+ranked\b/i);
    // 两个时间戳端点（active_at 与 delivered_at）都必须显式按 UTC 解释无时区文本，不依赖 PG 会话时区
    expect(upsert!.pgSql.match(/AT\s+TIME\s+ZONE\s+'UTC'/gi)?.length ?? 0).toBeGreaterThanOrEqual(2);
    // 防止正则里误用 `?` 被 sqliteToPostgres 替换成多余的 `$4+` 占位符
    expect(upsert!.pgSql).not.toMatch(/\$(?:[4-9]|[1-9]\d+)\b/);
    for (let i = 1; i <= upsert!.params.length; i++) {
      expect(upsert!.pgSql).toMatch(new RegExp(`\\$${i}\\b`));
    }
  });

  test("#5936 混合无时区 UTC 文本与带 Z/偏移 ISO（含夏令时切换边界）在非 UTC 会话时区下与 SQLite 一致", () => {
    const springNow = new Date("2026-03-09T00:00:00.000Z");
    const fallNow = new Date("2026-11-02T00:00:00.000Z");
    const springAlias = `bl-tz-spring-${stamp}`;
    const fallAlias = `bl-tz-fall-${stamp}`;

    // 2026-03-08 02:30:00 UTC 落在 America/New_York 春季夏令时跳变窗口；
    // 2026-11-01 01:30:00 UTC 落在秋季夏令时回拨重影窗口。
    // 每条样本真实耗时严格为 10 秒，混合：
    //   0) 无时区 UTC 文本 → 带 Z ISO
    //   1) 带 Z ISO → 无时区 UTC 文本
    //   2) 无时区 UTC 文本 → 显式 +08:00 ISO
    //   3) 无时区 UTC 文本 → 无时区 UTC 文本
    const seedMixedBatch = (alias: string, baseUtcMs: number) => {
      for (let i = 0; i < BASELINE_MIN_SAMPLES; i++) {
        const startMs = baseUtcMs + i * 60_000;
        const endMs = startMs + 10_000;
        const startPlain = new Date(startMs).toISOString().slice(0, 19).replace("T", " ");
        const endPlain = new Date(endMs).toISOString().slice(0, 19).replace("T", " ");
        const startZ = new Date(startMs).toISOString();
        const endZ = new Date(endMs).toISOString();
        const endPlus08 = `${new Date(endMs + 8 * 3600_000).toISOString().slice(0, 19)}+08:00`;

        const mode = i % 4;
        const deliveredAt = mode === 1 ? startZ : startPlain;
        const startedAt = mode === 0 ? endZ : mode === 1 ? endPlain : mode === 2 ? endPlus08 : endPlain;

        db.run(
          `INSERT INTO tasks (task_id, from_name, to_name, status, content, delivered_at, started_at, completed_at, created_at, network_id)
           VALUES (?1, 'sender', ?2, 'replied', 'tz-dst-fixture', ?3, ?4, ?5, ?6, ?7)`,
          [`bl-tz-${alias}-${i}-${stamp}`, alias, deliveredAt, startedAt, endPlain, startPlain, NET],
        );
      }
    };

    seedMixedBatch(springAlias, Date.parse("2026-03-08T02:20:00.000Z"));
    seedMixedBatch(fallAlias, Date.parse("2026-11-01T01:20:00.000Z"));

    const verifyAt = (alias: string, now: Date) => {
      refreshAliasBaseline(now);
      const row = aliasBaseline(alias, NET);
      expect(row).not.toBeNull();
      expect(row!.samples).toBe(BASELINE_MIN_SAMPLES);
      expect(row!.p99Seconds).toBe(10);
    };

    if (db.dialect === "postgres") {
      try {
        for (const tz of ["Asia/Shanghai", "America/New_York"]) {
          db.exec(`SET TIME ZONE '${tz}'`);
          verifyAt(springAlias, springNow);
          verifyAt(fallAlias, fallNow);
        }
      } finally {
        db.exec("SET TIME ZONE 'UTC'");
      }
    } else {
      verifyAt(springAlias, springNow);
      verifyAt(fallAlias, fallNow);
    }
  });
});
