// #6176 — Hub PR 1:
// 1. Eliminate scheduled_task_runs 7.5s event-loop freeze via composite indexes + clean ORDER BY
//    (zero USE TEMP B-TREE on /runs, failureStreak, latestFailure, syncScheduledRunForTask, backoff hooks;
//     both SQLite and PostgreSQL DDL compatible).
// 2. Single-node light query for GET /api/nodes (?node_id=... & ?alias=...):
//    O(1) auxiliary lookups, empty-result short-circuit, identical RBAC / network / department scoping,
//    exact response shape, and dramatic payload size reduction vs full-network list.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteToPostgres } from "./db-adapter.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-6176-perf-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");

const PW = "Perf6176Passw0rd!";
let BASE = "";
let hub: any = null;
let db: any;
let ownerAToken = "";
let ownerAUserId = "";
let ownerBToken = "";
let ownerBUserId = "";
let deptUserToken = "";
let deptUserId = "";
const NET_A = `net_6176_a_${Date.now()}`;
const NET_B = `net_6176_b_${Date.now()}`;
const DEPT_A = `dept_6176_a_${Date.now()}`;
const DEPT_B = `dept_6176_b_${Date.now()}`;
const SCHED_HOT = `sched_6176_hot_${Date.now()}`;
const TARGET_NODE_ID = `node_6176_target_${Date.now()}`;
const TARGET_ALIAS = `alias-6176-target`;
const DEPT_B_NODE_ID = `n_6176_deptb_${Date.now()}`;
const NET_B_NODE_ID = `n_6176_netb_${Date.now()}`;

async function getJson(path: string, asToken = ownerAToken, etag?: string) {
  const headers: Record<string, string> = { Authorization: `Bearer ${asToken}` };
  if (etag) headers["If-None-Match"] = etag;
  const res = await fetch(`${BASE}${path}`, { headers });
  const text = await res.text();
  return {
    status: res.status,
    bytes: Buffer.byteLength(text, "utf8"),
    etag: res.headers.get("etag"),
    text,
    body: text ? JSON.parse(text) : null,
  };
}

function explain(sql: string, ...params: unknown[]): string[] {
  const rows = db.all(`EXPLAIN QUERY PLAN ${sql}`, ...params) as Array<{ detail?: string }>;
  return rows.map((r) => String(r.detail ?? ""));
}

beforeAll(async () => {
  process.env.HOST = "127.0.0.1";
  const { register } = await import("./auth.js");
  const dbMod = await import("./db.js");
  await import("./departments.js");
  const { setUserGrant } = await import("./user-grants.js");
  db = dbMod.db;

  // First user in an empty DB becomes global Hub admin; register a dedicated bootstrap admin
  // so ownerA / ownerB / deptUser are regular non-admin users for strict RBAC isolation testing.
  register(`perf6176_bootstrap_admin_${Date.now()}`, PW);

  const uA = register(`perf6176_a_${Date.now()}`, PW);
  ownerAToken = uA.token!;
  ownerAUserId = uA.user!.user_id;

  const uB = register(`perf6176_b_${Date.now()}`, PW);
  ownerBToken = uB.token!;
  ownerBUserId = uB.user!.user_id;

  const uDept = register(`perf6176_dept_${Date.now()}`, PW);
  deptUserToken = uDept.token!;
  deptUserId = uDept.user!.user_id;

  db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'Net A', ?2)", [NET_A, ownerAUserId]);
  db.run("INSERT INTO network_members (network_id, user_id, role) VALUES (?1, ?2, 'owner')", [NET_A, ownerAUserId]);
  db.run("INSERT INTO network_members (network_id, user_id, role) VALUES (?1, ?2, 'member')", [NET_A, deptUserId]);

  db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'Net B', ?2)", [NET_B, ownerBUserId]);
  db.run("INSERT INTO network_members (network_id, user_id, role) VALUES (?1, ?2, 'owner')", [NET_B, ownerBUserId]);

  // Departments & scoped grant for deptUserId (only DEPT_A)
  db.run("INSERT INTO network_departments (department_id, network_id, name, parent_id) VALUES (?1, ?2, 'Dept A', NULL)", [DEPT_A, NET_A]);
  db.run("INSERT INTO network_departments (department_id, network_id, name, parent_id) VALUES (?1, ?2, 'Dept B', NULL)", [DEPT_B, NET_A]);
  setUserGrant({
    networkId: NET_A,
    userId: deptUserId,
    capability: "manage_nodes",
    scopeKind: "department",
    scopeId: DEPT_A,
    level: "read",
    grantedBy: ownerAUserId,
  });

  // Seed 60 nodes in NET_A with realistic catalog snapshots (~2.5 KB each -> ~150 KB full list)
  const richSnapshot = JSON.stringify({
    role: "node",
    agy_login_capable: true,
    agy_login_state: "logged_in",
    agy_models: Array.from({ length: 18 }, (_, i) => `google/gemini-3.${i}-pro-preview`),
    opencode_catalog: Array.from({ length: 24 }, (_, i) => `anthropic/claude-sonnet-4-${i}`),
    opencode_catalog_variants: Array.from({ length: 12 }, (_, i) => `anthropic/claude-sonnet-4-${i}=high,max`),
    opencode_agents: ["build", "plan", "review"],
    codex_models: ["gpt-6.1-sol", "gpt-6-astra"],
    codex_model_efforts: ["gpt-6.1-sol=low,medium,high,xhigh,max,ultra"],
  });

  db.transaction(() => {
    // Target created node in DEPT_A
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, runtime, model, network_id, config_snapshot, lifecycle_state, department_id)
       VALUES (?1, ?2, ?2, 'antigravity-acp', 'google/gemini-3.0-pro-preview', ?3, ?4, 'active', ?5)`,
      [TARGET_NODE_ID, TARGET_ALIAS, NET_A, richSnapshot, DEPT_A],
    );
    const crId = `cr_${TARGET_NODE_ID.slice(5)}`;
    db.run(
      `INSERT INTO node_create_requests
         (request_id, daemon_node_id, child_name, network_id, runtime, model, flags_json, env_keys, status, created_at, created_by_token, child_node_id)
       VALUES (?1, 'node_daemon_a', ?2, ?3, 'antigravity-acp', 'google/gemini-3.0-pro-preview', '{}', '[]', 'completed', ?4, 'utok_test', ?5)`,
      [crId, TARGET_ALIAS, NET_A, Date.now(), TARGET_NODE_ID],
    );
    db.run(
      `INSERT INTO sessions (alias, node_id, network_id, status, env_transport, build_commit)
       VALUES (?1, ?2, ?3, 'idle', 'https', 'abc1234')`,
      [TARGET_ALIAS, TARGET_NODE_ID, NET_A],
    );

    // Node in DEPT_B (invisible to deptUserId)
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, runtime, model, network_id, config_snapshot, lifecycle_state, department_id)
       VALUES (?1, 'deptb-node', 'deptb-node', 'codex-app-server', 'gpt-6.1-sol', ?2, ?3, 'active', ?4)`,
      [DEPT_B_NODE_ID, NET_A, richSnapshot, DEPT_B],
    );

    // 58 extra filler nodes in NET_A
    for (let i = 0; i < 58; i++) {
      db.run(
        `INSERT INTO nodes (node_id, node_name, alias, runtime, model, network_id, config_snapshot, lifecycle_state, department_id)
         VALUES (?1, ?2, ?2, 'antigravity-acp', 'google/gemini-3.0-pro-preview', ?3, ?4, 'active', ?5)`,
        [`n_6176_filler_${i}`, `filler-node-${i}`, NET_A, richSnapshot, DEPT_A],
      );
    }

    // Node in NET_B with colliding alias to test cross-network isolation
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, runtime, model, network_id, config_snapshot, lifecycle_state)
       VALUES (?1, ?2, ?2, 'codex-app-server', 'gpt-6.1-sol', ?3, ?4, 'active')`,
      [NET_B_NODE_ID, TARGET_ALIAS, NET_B, richSnapshot],
    );

    // Seed schedule + 30,000 runs (25,000 on SCHED_HOT + 5,000 on sibling schedules)
    db.run(
      `INSERT INTO scheduled_tasks
         (schedule_id, network_id, created_by, name, target_node_id, target_alias, task_content, priority,
          schedule_type, schedule_json, timezone, status, next_run_at, overlap_policy)
       VALUES (?1, ?2, ?3, 'Hot Schedule 6176', ?4, ?5, 'ping', 'normal', 'interval',
               '{"type":"interval","every_seconds":60}', 'UTC', 'active', '2026-12-31T00:00:00.000Z', 'skip')`,
      [SCHED_HOT, NET_A, ownerAUserId, TARGET_NODE_ID, TARGET_ALIAS],
    );

    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
    for (let i = 0; i < 30_000; i++) {
      const sid = i < 25_000 ? SCHED_HOT : `sched_6176_other_${i % 5}`;
      const ts = new Date(baseMs + i * 1000).toISOString();
      const createdAt = ts.slice(0, 19).replace("T", " ");
      let status = "skipped";
      let errorCode: string | null = "target_offline";
      let taskId: string | null = null;
      if (sid === SCHED_HOT) {
        if (i === 0) {
          status = "replied";
          errorCode = null;
          taskId = `task_6176_ok_${i}`;
        } else if (i >= 24_996) {
          status = "failed";
          errorCode = "task_failed";
          taskId = `task_6176_fail_${i}`;
        }
      }
      db.run(
        `INSERT INTO scheduled_task_runs
           (run_id, schedule_id, network_id, scheduled_for, task_id, status, error_code, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
        [`srun_6176_${i}`, sid, NET_A, ts, taskId, status, errorCode, createdAt],
      );
      if (taskId) {
        db.run(
          `INSERT INTO tasks (task_id, from_name, to_node_id, to_name, status, content, result, network_id, created_at)
           VALUES (?1, 'scheduler', ?2, ?3, ?4, 'ping', ?5, ?6, ?7)`,
          [taskId, TARGET_NODE_ID, TARGET_ALIAS, status, status === "failed" ? `boom_${i}` : "ok", NET_A, createdAt],
        );
      }
    }
  });

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6176 Part 1: scheduled_task_runs query plans & latency", () => {
  test("EXPLAIN QUERY PLAN confirms zero TEMP B-TREE sorts and index seeks across all hot queries", () => {
    const runsPlan = explain(
      `SELECT r.run_id, r.schedule_id, r.scheduled_for, r.task_id, r.status, r.error_code,
              r.created_at, r.completed_at, t.result
         FROM scheduled_task_runs r
         LEFT JOIN tasks t ON t.task_id = r.task_id AND t.network_id = r.network_id
        WHERE r.schedule_id = ?1 AND r.network_id = ?2
        ORDER BY r.created_at DESC, r.scheduled_for DESC LIMIT ?3`,
      SCHED_HOT, NET_A, 20,
    );
    expect(runsPlan.join(" | ")).toContain("idx_scheduled_runs_sched_net_created_for");
    expect(runsPlan.join(" | ")).not.toContain("TEMP B-TREE");

    const lastSuccessPlan = explain(
      `SELECT run_id, scheduled_for FROM scheduled_task_runs
        WHERE schedule_id = ?1 AND status = 'replied'
        ORDER BY scheduled_for DESC LIMIT 1`,
      SCHED_HOT,
    );
    expect(lastSuccessPlan.join(" | ")).toContain("COVERING INDEX idx_scheduled_runs_sched_status_for");
    expect(lastSuccessPlan.join(" | ")).not.toContain("TEMP B-TREE");

    const failCountPlan = explain(
      `SELECT COUNT(*) AS n FROM scheduled_task_runs
        WHERE schedule_id = ?1 AND status = 'failed' AND scheduled_for > ?2`,
      SCHED_HOT, "2026-01-01T00:00:00.000Z",
    );
    expect(failCountPlan.join(" | ")).toContain("COVERING INDEX idx_scheduled_runs_sched_status_for");
    expect(failCountPlan.join(" | ")).not.toContain("TEMP B-TREE");

    const syncByTaskPlan = explain(
      `SELECT run_id, schedule_id FROM scheduled_task_runs
        WHERE task_id = ?1 AND network_id = ?2`,
      "task_6176_fail_24999", NET_A,
    );
    expect(syncByTaskPlan.join(" | ")).toContain("idx_scheduled_runs_task_id");

    const noProgressPlan = explain(
      `SELECT status, error_code FROM scheduled_task_runs
        WHERE schedule_id = ?1 ORDER BY scheduled_for DESC LIMIT 12`,
      SCHED_HOT,
    );
    expect(noProgressPlan.join(" | ")).not.toContain("TEMP B-TREE");

    const backoffPlan = explain(
      `SELECT r.run_id, r.status FROM scheduled_task_runs r
         LEFT JOIN tasks t ON t.task_id = r.task_id AND t.network_id = r.network_id
        WHERE r.schedule_id = ?1 AND r.network_id = ?2
        ORDER BY r.scheduled_for DESC LIMIT 6`,
      SCHED_HOT, NET_A,
    );
    expect(backoffPlan.join(" | ")).not.toContain("TEMP B-TREE");

    const lastErrPlan = explain(
      `SELECT error_code FROM scheduled_task_runs
        WHERE schedule_id = ?1 ORDER BY scheduled_for DESC LIMIT 1`,
      SCHED_HOT,
    );
    expect(lastErrPlan.join(" | ")).not.toContain("TEMP B-TREE");

    const nodesAliasPlan = explain(
      `SELECT node_id FROM nodes WHERE network_id = ?1 AND alias = ?2`,
      NET_A, TARGET_ALIAS,
    );
    expect(nodesAliasPlan.join(" | ")).toContain("idx_nodes_net_alias");
  });

  test("new composite index DDLs translate cleanly for PostgreSQL", () => {
    const ddls = [
      "CREATE INDEX IF NOT EXISTS idx_scheduled_runs_sched_net_created_for ON scheduled_task_runs(schedule_id, network_id, created_at DESC, scheduled_for DESC)",
      "CREATE INDEX IF NOT EXISTS idx_scheduled_runs_sched_status_for ON scheduled_task_runs(schedule_id, status, scheduled_for DESC, run_id)",
      "CREATE INDEX IF NOT EXISTS idx_scheduled_runs_task_id ON scheduled_task_runs(task_id, network_id)",
      "CREATE INDEX IF NOT EXISTS idx_nodes_net_alias ON nodes(network_id, alias)",
      "CREATE INDEX IF NOT EXISTS idx_ndb_node_created ON node_daemon_bindings(node_id, created_at DESC, request_id DESC)",
    ];
    for (const ddl of ddls) {
      expect(sqliteToPostgres(ddl)).toBe(ddl);
    }
  });

  test("GET /api/scheduled-tasks/:id/runs returns exact latest runs & consecutive_failures fast on 30k rows", async () => {
    // Warm up once, then measure
    const first = await getJson(`/api/scheduled-tasks/${SCHED_HOT}/runs?limit=20`, ownerAToken);
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.runs).toHaveLength(20);
    expect(first.body.runs[0].run_id).toBe("srun_6176_24999");
    expect(first.body.runs[0].status).toBe("failed");
    expect(first.body.runs[0].error_message).toBe("boom_24999");
    expect(first.body.runs[3].run_id).toBe("srun_6176_24996");
    expect(first.body.runs[4].run_id).toBe("srun_6176_24995");
    expect(first.body.runs[4].status).toBe("skipped");
    // 24996, 24997, 24998, 24999 are the 4 failed runs after the single replied run at index 0
    expect(first.body.consecutive_failures).toBe(4);

    const t0 = performance.now();
    const res = await getJson(`/api/scheduled-tasks/${SCHED_HOT}/runs?limit=20`, ownerAToken);
    const elapsedMs = performance.now() - t0;
    expect(res.status).toBe(200);
    expect(res.body.runs).toHaveLength(20);
    // Even including HTTP round-trip in CI, indexed /runs should stay well under 100ms (typically < 3ms).
    expect(elapsedMs).toBeLessThan(100);
  });
});

describe("#6176 Part 2: GET /api/nodes single-node light query (?node_id & ?alias)", () => {
  test("?node_id and ?alias match exact row shape of full list while drastically shrinking payload", async () => {
    const full = await getJson(`/api/nodes?network_id=${NET_A}`, ownerAToken);
    expect(full.status).toBe(200);
    expect(full.body.ok).toBe(true);
    expect(full.body.count).toBe(60);
    const fullRow = full.body.nodes.find((n: any) => n.node_id === TARGET_NODE_ID);
    expect(fullRow).toBeTruthy();

    const byId = await getJson(`/api/nodes?network_id=${NET_A}&node_id=${encodeURIComponent(` ${TARGET_NODE_ID} `)}`, ownerAToken);
    expect(byId.status).toBe(200);
    expect(byId.body.ok).toBe(true);
    expect(byId.body.count).toBe(1);
    expect(byId.body.nodes).toEqual([fullRow]);
    expect(byId.body.nodes[0].lifecycle_controllable).toBe(true);
    expect(byId.body.nodes[0].managed).toBe("created");
    expect(byId.body.nodes[0].env_transport).toBe("https");
    expect(byId.body.nodes[0].build_commit).toBe("abc1234");
    expect(byId.bytes).toBeLessThan(full.bytes / 20);

    const byAlias = await getJson(`/api/nodes?network_id=${NET_A}&alias=${encodeURIComponent(TARGET_ALIAS)}`, ownerAToken);
    expect(byAlias.status).toBe(200);
    expect(byAlias.body.count).toBe(1);
    expect(byAlias.body.nodes).toEqual([fullRow]);

    // Even when combined with light=1, single-node detail retains full catalogs (#5367 contract)
    const byIdWithLight = await getJson(`/api/nodes?network_id=${NET_A}&node_id=${TARGET_NODE_ID}&light=1`, ownerAToken);
    expect(byIdWithLight.status).toBe(200);
    expect(byIdWithLight.body.nodes).toEqual([fullRow]);

    // ETag 304 works on single-node response
    expect(byId.etag).toBeTruthy();
    const notMod = await getJson(`/api/nodes?network_id=${NET_A}&node_id=${TARGET_NODE_ID}`, ownerAToken, byId.etag!);
    expect(notMod.status).toBe(304);
    expect(notMod.text).toBe("");
  });

  test("misses return empty nodes array with count 0 and support 304", async () => {
    const missId = await getJson(`/api/nodes?network_id=${NET_A}&node_id=n_does_not_exist`, ownerAToken);
    expect(missId.status).toBe(200);
    expect(missId.body).toEqual({ ok: true, nodes: [], count: 0 });
    expect(missId.etag).toBeTruthy();

    const miss304 = await getJson(`/api/nodes?network_id=${NET_A}&node_id=n_does_not_exist`, ownerAToken, missId.etag!);
    expect(miss304.status).toBe(304);

    const missAlias = await getJson(`/api/nodes?network_id=${NET_A}&alias=no-such-alias-6176`, ownerAToken);
    expect(missAlias.status).toBe(200);
    expect(missAlias.body).toEqual({ ok: true, nodes: [], count: 0 });
  });

  test("enforces cross-network isolation and department scoping identically to full list", async () => {
    // Owner A cannot fetch Net B's node by node_id even without network_id query param
    const crossById = await getJson(`/api/nodes?node_id=${NET_B_NODE_ID}`, ownerAToken);
    expect(crossById.status).toBe(200);
    expect(crossById.body).toEqual({ ok: true, nodes: [], count: 0 });

    // Owner A querying colliding alias only sees Net A's node, never Net B's
    const crossByAlias = await getJson(`/api/nodes?alias=${encodeURIComponent(TARGET_ALIAS)}`, ownerAToken);
    expect(crossByAlias.status).toBe(200);
    expect(crossByAlias.body.count).toBe(1);
    expect(crossByAlias.body.nodes[0].node_id).toBe(TARGET_NODE_ID);
    expect(crossByAlias.body.nodes[0].network_id).toBe(NET_A);

    // Owner B querying colliding alias only sees Net B's node
    const ownerBByAlias = await getJson(`/api/nodes?alias=${encodeURIComponent(TARGET_ALIAS)}`, ownerBToken);
    expect(ownerBByAlias.status).toBe(200);
    expect(ownerBByAlias.body.count).toBe(1);
    expect(ownerBByAlias.body.nodes[0].node_id).toBe(NET_B_NODE_ID);
    expect(ownerBByAlias.body.nodes[0].network_id).toBe(NET_B);

    // Department-scoped user (DEPT_A only) can fetch DEPT_A node, NOT DEPT_B node
    const deptAllowed = await getJson(`/api/nodes?network_id=${NET_A}&node_id=${TARGET_NODE_ID}`, deptUserToken);
    expect(deptAllowed.status).toBe(200);
    expect(deptAllowed.body.count).toBe(1);
    expect(deptAllowed.body.nodes[0].node_id).toBe(TARGET_NODE_ID);

    const deptDenied = await getJson(`/api/nodes?network_id=${NET_A}&node_id=${DEPT_B_NODE_ID}`, deptUserToken);
    expect(deptDenied.status).toBe(200);
    expect(deptDenied.body).toEqual({ ok: true, nodes: [], count: 0 });
  });
});
