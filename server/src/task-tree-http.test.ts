// #6911 (parent #6893) — GET /api/tasks/:id/tree & GET /api/tasks?parent_task_id=<id>
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-task-tree-6911-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");

let hub: ReturnType<typeof Bun.serve>;
let base = "", netA = "", netB = "";
let ownerTok = "", ownerUserId = "", ownerUsername = "";
let restrictedTok = "", restrictedUserId = "";
let outsiderTok = "";
const sfx = `${process.pid}_${Date.now()}`;
const aliasA = `tt-worker-a-${sfx}`, nodeA = `n_tt_a_${sfx}`;
const aliasB = `tt-worker-b-${sfx}`, nodeB = `n_tt_b_${sfx}`;

async function getJson(token: string | null, path: string, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
  });
  const text = await res.text();
  return { status: res.status, etag: res.headers.get("etag"), body: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  const { addNetworkMember, register } = await import("./auth.js");
  const { replaceAgentGrants } = await import("./agent-access.js");

  expect(register(`tt_boot_${sfx}`, "TaskTree-0!", undefined, "boot").ok).toBe(true);
  ownerUsername = `tt_owner_${sfx}`;
  const owner = register(ownerUsername, "TaskTree-1!", undefined, "owner");
  ownerTok = owner.token!; ownerUserId = owner.user!.user_id; netA = owner.network_id!;

  const restricted = register(`tt_rest_${sfx}`, "TaskTree-2!", undefined, "rest");
  restrictedTok = restricted.token!; restrictedUserId = restricted.user!.user_id;
  addNetworkMember(netA, restrictedUserId, "member");

  const outsider = register(`tt_out_${sfx}`, "TaskTree-3!", undefined, "out");
  outsiderTok = outsider.token!; netB = outsider.network_id!;

  for (const [nid, al] of [[nodeA, aliasA], [nodeB, aliasB]] as const) {
    db.run(
      "INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, lifecycle_state) VALUES (?1, ?2, ?2, 'codex-app-server', ?3, ?4, 'active')",
      [nid, al, netA, ownerUserId],
    );
    db.run(
      "INSERT INTO sessions (resume_id, alias, status, network_id, node_id, updated_at) VALUES (?1, ?2, 'idle', ?3, ?4, datetime('now'))",
      [`sdk-${nid}`, al, netA, nid],
    );
  }
  expect(replaceAgentGrants({
    networkId: netA,
    userId: restrictedUserId,
    agentAccess: "granted",
    grants: [{ node_id: nodeA, can_message: true }],
    actorUserId: ownerUserId,
  }).ok).toBe(true);

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
}, 30_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

function insertTask(
  db: any,
  t: {
    id: string; parent?: string | null; net?: string; fromName?: string; fromNodeId?: string | null;
    toName: string; toNodeId: string; status: string; content?: string; result?: string | null; createdAt: string;
  },
) {
  db.run(
    `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, result, requires_response, created_at, delivered_at, expires_at, network_id, parent_task_id, meta_json)
     VALUES (?1, ?2, ?3, ?4, ?5, 'high', ?6, ?7, ?8, 'reply', ?9, ?9, datetime('now', '+1 hour'), ?10, ?11, ?12)`,
    [
      t.id, t.fromNodeId ?? null, t.fromName ?? ownerUsername, t.toNodeId, t.toName, t.status,
      t.content ?? `task ${t.id}`, t.result ?? null, t.createdAt, t.net ?? netA, t.parent ?? null,
      JSON.stringify({ auth_origin: t.fromNodeId ? "node" : "user", ...(t.parent ? { parent_source: "explicit" } : {}) }),
    ],
  );
}

describe("#6911 task tree aggregation & parent_task_id filtering", () => {
  test("1. 1-3 level tree aggregation, depth truncation, redaction, queue passthrough & ETag 304", async () => {
    const { db } = await import("./db.js");
    const rootId = `tt_root_${sfx}`;
    const c1 = `tt_c1_${sfx}`, c2 = `tt_c2_${sfx}`, c3 = `tt_c3_${sfx}`, c4 = `tt_c4_${sfx}`, foreignChild = `tt_fc_${sfx}`;

    insertTask(db, { id: rootId, toName: aliasA, toNodeId: nodeA, status: "running", content: "总控检查 https://hub.example/api/files/f_secret123", createdAt: "2026-12-28 08:00:01" });
    insertTask(db, {
      id: c1, parent: rootId, fromName: aliasA, fromNodeId: nodeA, toName: aliasA, toNodeId: nodeA,
      status: "replied", result: "完成排查 Bearer sk-live-secret-99999 详见 /api/files/raw_file_001.png", createdAt: "2026-12-28 08:00:02",
    });
    insertTask(db, { id: c2, parent: c1, fromName: aliasA, fromNodeId: nodeA, toName: aliasA, toNodeId: nodeA, status: "delivered", createdAt: "2026-12-28 08:00:03" });
    insertTask(db, { id: c3, parent: c2, fromName: aliasA, fromNodeId: nodeA, toName: aliasA, toNodeId: nodeA, status: "running", createdAt: "2026-12-28 08:00:04" });
    insertTask(db, { id: c4, parent: c3, fromName: aliasA, fromNodeId: nodeA, toName: aliasA, toNodeId: nodeA, status: "delivered", createdAt: "2026-12-28 08:00:05" });
    // Foreign-network row referencing same parent_task_id must never leak into netA tree
    insertTask(db, { id: foreignChild, parent: rootId, net: netB, toName: aliasA, toNodeId: nodeA, status: "delivered", createdAt: "2026-12-28 08:00:06" });

    // Seed inbox + queue receipt for c2 to verify attachTaskQueues passthrough
    db.run(
      `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, from_session, requires_response, network_id, acked)
       VALUES (?1, ?1, ?2, ?3, 'task', 'high', 'queued child', ?4, 'reply', ?5, 0)`,
      [c2, aliasA, nodeA, aliasA, netA],
    );
    db.run(
      `INSERT INTO task_queue_receipts (task_id, inbox_id, ticket, phase_no, budget_ms, snapshot)
       VALUES (?1, ?1, 'tkt-1', 2, 60000, ?2)`,
      [c2, JSON.stringify({ receipt_id: "qrec_6911_1", phase: "waiting", waiting_ahead: 1 })],
    );

    const first = await getJson(ownerTok, `/api/tasks/${rootId}/tree`);
    expect(first.status).toBe(200);
    expect(first.etag).toBeTruthy();
    expect(first.body.ok).toBe(true);
    expect(first.body.root.task_id).toBe(rootId);
    expect(first.body.root.depth).toBe(0);
    expect(first.body.children.map((c: any) => [c.task_id, c.depth])).toEqual([[c1, 1], [c2, 2], [c3, 3]]);
    expect(first.body.children.find((c: any) => c.task_id === c2)?.queue?.receipt_id).toBe("qrec_6911_1");
    expect(first.body.summary).toEqual({
      total: 3, created: 0, delivered: 1, acked: 0, running: 1, queued: 1,
      replied: 1, failed: 0, cancelled: 0, expired: 0, active: 2, terminal: 1,
      all_children_terminal: false, root_terminal: false, max_depth_reached: 3, truncated: true,
    });
    const serialized = JSON.stringify(first.body);
    expect(serialized).not.toContain("/api/files/");
    expect(serialized).not.toContain("sk-live-secret-99999");

    // ETag 304 on unchanged state, then 200 with fresh ETag after mutation
    const cached = await getJson(ownerTok, `/api/tasks/${rootId}/tree`, { "If-None-Match": first.etag! });
    expect(cached.status).toBe(304);
    db.run("UPDATE tasks SET status='replied', completed_at=datetime('now') WHERE task_id=?1", [c3]);
    const refreshed = await getJson(ownerTok, `/api/tasks/${rootId}/tree`, { "If-None-Match": first.etag! });
    expect(refreshed.status).toBe(200);
    expect(refreshed.etag).not.toBe(first.etag);
    expect(refreshed.body.summary.replied).toBe(2);

    // GET /api/tasks?parent_task_id=<rootId> returns only direct children in same network
    const direct = await getJson(ownerTok, `/api/tasks?parent_task_id=${rootId}`);
    expect(direct.status).toBe(200);
    expect(direct.body.tasks.map((t: any) => t.task_id)).toEqual([c1]);
    expect(direct.body.count).toBe(1);
    expect((await getJson(ownerTok, `/api/tasks?parent_task_id=`)).status).toBe(400);
  });

  test("2. Cross-network 404 & restricted-member isolation on tree and parent_task_id", async () => {
    const { db } = await import("./db.js");
    const mixRoot = `tt_mix_${sfx}`, childA = `tt_mix_a_${sfx}`, childB = `tt_mix_b_${sfx}`, hiddenRoot = `tt_hid_${sfx}`;
    insertTask(db, { id: mixRoot, toName: aliasA, toNodeId: nodeA, status: "running", createdAt: "2026-12-28 08:01:01" });
    insertTask(db, { id: childA, parent: mixRoot, fromName: aliasA, fromNodeId: nodeA, toName: aliasA, toNodeId: nodeA, status: "replied", createdAt: "2026-12-28 08:01:02" });
    insertTask(db, { id: childB, parent: mixRoot, fromName: ownerUsername, toName: aliasB, toNodeId: nodeB, status: "running", createdAt: "2026-12-28 08:01:03" });
    insertTask(db, { id: hiddenRoot, toName: aliasB, toNodeId: nodeB, status: "running", createdAt: "2026-12-28 08:01:04" });

    // Cross-network caller -> 404 on both endpoints
    expect((await getJson(outsiderTok, `/api/tasks/${mixRoot}/tree`)).status).toBe(404);
    expect((await getJson(outsiderTok, `/api/tasks?parent_task_id=${mixRoot}`)).status).toBe(404);

    // Restricted member (granted only aliasA): sees childA only, never childB; hiddenRoot -> 404
    const restTree = await getJson(restrictedTok, `/api/tasks/${mixRoot}/tree`);
    expect(restTree.status).toBe(200);
    expect(restTree.body.children.map((c: any) => c.task_id)).toEqual([childA]);
    expect(restTree.body.summary.total).toBe(1);
    expect((await getJson(restrictedTok, `/api/tasks/${hiddenRoot}/tree`)).status).toBe(404);
    expect((await getJson(restrictedTok, `/api/tasks?parent_task_id=${hiddenRoot}`)).status).toBe(404);
    const restList = await getJson(restrictedTok, `/api/tasks?parent_task_id=${mixRoot}&skip_stats=1`);
    expect(restList.status).toBe(200);
    expect(restList.body.tasks.map((t: any) => t.task_id)).toEqual([childA]);
  });

  test("3. Cycle guard, maxNodes=64 truncation & PostgreSQL SQL translation compatibility", async () => {
    const { db } = await import("./db.js");
    const { sqliteToPostgres } = await import("./db-adapter.js");
    const { TASK_TREE_MAX_NODES, TASK_TREE_SQL } = await import("./task-tree.js");

    // Cycle: cycA -> cycB -> cycA (must terminate cleanly and mark truncated)
    const cycA = `tt_cyca_${sfx}`, cycB = `tt_cycb_${sfx}`;
    insertTask(db, { id: cycA, parent: cycB, toName: aliasA, toNodeId: nodeA, status: "running", createdAt: "2026-12-28 08:02:01" });
    insertTask(db, { id: cycB, parent: cycA, toName: aliasA, toNodeId: nodeA, status: "running", createdAt: "2026-12-28 08:02:02" });
    const cycRes = await getJson(ownerTok, `/api/tasks/${cycA}/tree`);
    expect(cycRes.status).toBe(200);
    expect(cycRes.body.children.map((c: any) => c.task_id)).toEqual([cycB]);
    expect(cycRes.body.summary.truncated).toBe(true);

    // Wide fan-out > 64 children -> capped at TASK_TREE_MAX_NODES with truncated: true
    const wideRoot = `tt_wide_${sfx}`;
    insertTask(db, { id: wideRoot, toName: aliasA, toNodeId: nodeA, status: "running", createdAt: "2026-12-28 08:03:00" });
    for (let i = 0; i < TASK_TREE_MAX_NODES + 3; i++) {
      insertTask(db, {
        id: `tt_wc_${String(i).padStart(3, "0")}_${sfx}`, parent: wideRoot, toName: aliasA, toNodeId: nodeA,
        status: "delivered", createdAt: `2026-12-28 08:04:${String(i % 60).padStart(2, "0")}`,
      });
    }
    const wideRes = await getJson(ownerTok, `/api/tasks/${wideRoot}/tree`);
    expect(wideRes.status).toBe(200);
    expect(wideRes.body.children).toHaveLength(TASK_TREE_MAX_NODES);
    expect(wideRes.body.summary.total).toBe(TASK_TREE_MAX_NODES);
    expect(wideRes.body.summary.truncated).toBe(true);

    // PostgreSQL SQL translation compatibility
    for (const [name, sql] of Object.entries(TASK_TREE_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, `${name} translated`).toBeGreaterThan(0);
      expect(pg, `${name} no raw ?N`).not.toMatch(/\?\d+/);
      expect(pg, `${name} no SQLite-only fn`).not.toMatch(/\b(julianday|json_extract|datetime)\s*\(/i);
      expect(pg).toContain("$1");
    }
  });
});
