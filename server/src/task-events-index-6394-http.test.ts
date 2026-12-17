// #6394 — Regression test for `task_events(network_id, created_at DESC)` composite index:
// verifies index existence, idempotency, SQLite EXPLAIN QUERY PLAN (no TEMP B-TREE)
// under realistic multi-network data + ANALYZE, and `/api/task_events` HTTP ordering
// and network/task_id isolation.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-task-events-6394-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");

let db: typeof import("./db.js").db;
let server: ReturnType<typeof Bun.serve>;
let base = "";
let netAToken = "";
let netBToken = "";
let netAId = "";
let netBId = "";

async function api(path: string, bearer: string): Promise<any> {
  const res = await fetch(`${base}${path}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  expect(res.status).toBe(200);
  return res.json();
}

beforeAll(async () => {
  ({ db } = await import("./db.js"));
  const { register } = await import("./auth.js");
  const stamp = Date.now();
  const authA = register(`te6394_a_${stamp}`, "Te6394-Strong-A1!", undefined, "net-a");
  const authB = register(`te6394_b_${stamp}`, "Te6394-Strong-B1!", undefined, "net-b");
  expect(authA.ok).toBe(true);
  expect(authB.ok).toBe(true);
  netAToken = authA.token!;
  netAId = authA.network_id!;
  netBToken = authB.token!;
  netBId = authB.network_id!;

  // Seed multi-network rows across distinct timestamps so ANALYZE reflects real selectivity.
  db.exec("BEGIN");
  for (let i = 0; i < 60; i++) {
    const sec = String(i % 60).padStart(2, "0");
    db.run(
      `INSERT INTO task_events (task_id, from_status, to_status, actor, detail, network_id, created_at)
       VALUES (?1, 'pending', 'delivered', 'hub', ?2, ?3, ?4)`,
      [`task-a-${i % 10}`, `detail-a-${i}`, netAId, `2026-12-17 01:00:${sec}`],
    );
    db.run(
      `INSERT INTO task_events (task_id, from_status, to_status, actor, detail, network_id, created_at)
       VALUES (?1, 'pending', 'delivered', 'hub', ?2, ?3, ?4)`,
      [`task-b-${i % 10}`, `detail-b-${i}`, netBId, `2026-12-17 02:00:${sec}`],
    );
  }
  db.exec("COMMIT");
  db.exec("ANALYZE");

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

afterAll(() => {
  try {
    if (db && netAId && netBId) {
      db.run("DELETE FROM task_events WHERE network_id IN (?1, ?2)", [netAId, netBId]);
    }
  } catch {}
  try { server?.stop(true); } catch {}
  try { rmSync(PRIVATE_DB_DIR, { recursive: true, force: true }); } catch {}
});

describe("#6394 task_events composite index & /api/task_events regression", () => {
  test("1) idx_task_events_network_created exists and DDL is idempotent", () => {
    const row = db.get<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_task_events_network_created'",
    );
    expect(row?.name).toBe("idx_task_events_network_created");
    expect(row?.sql).toContain("network_id");
    expect(row?.sql).toContain("created_at DESC");

    // Re-running startup DDL is a no-op and never throws.
    expect(() =>
      db.exec("CREATE INDEX IF NOT EXISTS idx_task_events_network_created ON task_events(network_id, created_at DESC)"),
    ).not.toThrow();
  });

  test("2) EXPLAIN QUERY PLAN hits idx_task_events_network_created without TEMP B-TREE after ANALYZE", () => {
    const eqPlan = db.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT id, task_id, from_status, to_status, event_type, event_key, actor, detail, created_at
       FROM task_events WHERE 1=1 AND network_id = ?1 ORDER BY created_at DESC LIMIT ?2`,
      netAId,
      150,
    ).map((r) => r.detail).join(" | ");
    expect(eqPlan).toContain("idx_task_events_network_created");
    expect(eqPlan).not.toContain("TEMP B-TREE");

    const inPlan = db.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT id, task_id, from_status, to_status, event_type, event_key, actor, detail, created_at
       FROM task_events WHERE 1=1 AND network_id IN (?1) ORDER BY created_at DESC LIMIT ?2`,
      netAId,
      150,
    ).map((r) => r.detail).join(" | ");
    expect(inPlan).toContain("idx_task_events_network_created");
    expect(inPlan).not.toContain("TEMP B-TREE");

    const taskIdPlan = db.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT id, task_id, from_status, to_status, event_type, event_key, actor, detail, created_at
       FROM task_events WHERE 1=1 AND network_id = ?1 AND task_id = ?2 ORDER BY created_at DESC LIMIT ?3`,
      netAId,
      "task-a-1",
      50,
    ).map((r) => r.detail).join(" | ");
    expect(taskIdPlan).toContain("idx_task_events_task_time");
    expect(taskIdPlan).not.toContain("TEMP B-TREE");
  });

  test("3) GET /api/task_events preserves created_at DESC order, limit, task_id filter, and network isolation", async () => {
    const resA = await api(`/api/task_events?network_id=${encodeURIComponent(netAId)}&limit=10`, netAToken);
    expect(resA.ok).toBe(true);
    expect(resA.count).toBe(10);
    expect(resA.events).toHaveLength(10);
    // Strict created_at DESC ordering: 01:00:59 down to 01:00:50, and zero netB rows
    expect(resA.events[0].detail).toBe("detail-a-59");
    expect(resA.events[9].detail).toBe("detail-a-50");
    for (let i = 1; i < resA.events.length; i++) {
      expect(resA.events[i - 1].created_at >= resA.events[i].created_at).toBe(true);
    }
    expect(resA.events.every((e: any) => String(e.task_id).startsWith("task-a-"))).toBe(true);

    // task_id filtering stays isolated to caller's network
    const byTaskA = await api(
      `/api/task_events?network_id=${encodeURIComponent(netAId)}&task_id=task-a-3&limit=20`,
      netAToken,
    );
    expect(byTaskA.count).toBe(6);
    expect(byTaskA.events.every((e: any) => e.task_id === "task-a-3")).toBe(true);
    expect(byTaskA.events[0].detail).toBe("detail-a-53");
    expect(byTaskA.events[5].detail).toBe("detail-a-3");

    // Cross-network task_id returns empty (no leakage)
    const crossNet = await api(
      `/api/task_events?network_id=${encodeURIComponent(netAId)}&task_id=task-b-3&limit=20`,
      netAToken,
    );
    expect(crossNet.events).toEqual([]);

    // Net B sees only net B events in DESC order
    const resB = await api(`/api/task_events?network_id=${encodeURIComponent(netBId)}&limit=5`, netBToken);
    expect(resB.count).toBe(5);
    expect(resB.events[0].detail).toBe("detail-b-59");
    expect(resB.events.every((e: any) => String(e.task_id).startsWith("task-b-"))).toBe(true);
  });
});
