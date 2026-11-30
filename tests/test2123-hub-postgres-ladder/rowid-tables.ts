// #5431 PR-1: PostgreSQL regression checks for the two tables added to
// `db.ts`'s PG `rowid BIGSERIAL` list by PR #3863 (`daemon_provider_snapshots`
// and `session_source_transports`), plus schema check across all 6 B-class tables.
//
// Runs on real PostgreSQL inside test2123-hub-postgres-ladder (COMMHUB_TEST_PG_URL +
// COMMHUB_PG_EXPERIMENTAL=1) and can also be executed locally against SQLite
// (COMMHUB_DB=/tmp/x.db bun tests/test2123-hub-postgres-ladder/rowid-tables.ts).
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createNetworkTokenForNode, register } from "../../server/src/auth.js";
import { db } from "../../server/src/db.js";
import { bootServer } from "../../server/src/server.js";
import { createSessionSourceTransport } from "../../server/src/session-source-transport.js";
import { SOURCE_DELIVERY_CAPABILITY } from "../../server/src/contracts/session-source-delivery.js";
import { SOURCE_FORK_CAPABILITY, SOURCE_FORK_ROOT } from "../../server/src/contracts/session-source-transport.js";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} rowid-tables: ${name}${ok ? "" : ` — ${detail}`}`);
  if (!ok) failed++;
}

const dir = mkdtempSync(join(tmpdir(), "anet-rowid-5431-"));
process.env.COMMHUB_UPLOADS_DIR = join(dir, "uploads");
process.env.HOST = "127.0.0.1";

const stamp = Date.now();
const server = bootServer({ port: 0, hostname: "127.0.0.1" });
const base = `http://127.0.0.1:${server.port}`;

try {
  // 1. Verify PG schema carries explicit `rowid` column on all 6 B-class tables.
  if (db.dialect === "postgres") {
    const expected = [
      "daemon_provider_snapshots",
      "inbox",
      "nodes",
      "session_source_transports",
      "side_chat_operations",
      "user_inbox",
    ];
    const found = db.all<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'rowid'
          AND table_name IN ('daemon_provider_snapshots','inbox','nodes','session_source_transports','side_chat_operations','user_inbox')
        ORDER BY table_name`,
    ).map((r) => r.table_name);
    check(
      "all 6 B-class tables expose explicit rowid column on PostgreSQL",
      JSON.stringify(found) === JSON.stringify(expected),
      `got=${JSON.stringify(found)} want=${JSON.stringify(expected)}`,
    );
  } else {
    console.log(`INFO rowid-tables: running on dialect=${db.dialect} (PG schema check runs in test2123 PG container)`);
  }

  // 2. Seed owner, network, and host_supervisor daemon node.
  const owner = register(`rowid_owner_${stamp}`, "RowidOwnerPass123!", undefined, "seed");
  check("seed owner registered", owner.ok === true && !!owner.token && !!owner.network_id, JSON.stringify(owner));
  const ownerToken = owner.token!;
  const ownerId = owner.user!.user_id;
  const networkId = owner.network_id!;

  const daemonNodeId = `n_rowid_daemon_${stamp}`;
  const daemonAlias = `rowid-daemon-${stamp}`;
  const daemonSnapshot = JSON.stringify({
    role: "host_supervisor",
    daemon_capabilities: {
      source_node_delivery: SOURCE_DELIVERY_CAPABILITY,
      source_fork_transport: SOURCE_FORK_CAPABILITY,
    },
  });
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, config_snapshot)
     VALUES (?1, ?2, ?2, 'codex-app-server', ?3, ?4, ?5)`,
    [daemonNodeId, daemonAlias, networkId, ownerId, daemonSnapshot],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, status, node_id, network_id, env_transport, last_seen_at)
     VALUES (?1, ?2, 'idle', ?3, ?4, 'https', datetime('now'))`,
    [`r_${daemonNodeId}`, daemonAlias, daemonNodeId, networkId],
  );

  // 3. `daemon_provider_snapshots` (server.ts:4477 GET + server.ts:4549 POST):
  //    Insert two rows with the EXACT same `created_at`. The older row has a
  //    lexicographically LARGER request_id (`dpa_zzzz_older`) so ONLY `rowid DESC`
  //    (not `request_id DESC`) selects the newer row (`dpa_aaaa_newer`).
  const sameTs = 1796000000000;
  db.run(
    `INSERT INTO daemon_provider_snapshots
       (request_id, network_id, daemon_node_id, requested_by, status, created_at, expires_at, observed_at, snapshot_json, error)
     VALUES (?1, ?2, ?3, ?4, 'failed', ?5, ?6, ?7, ?8, 'older_failure')`,
    [
      `dpa_zzzz_older_${stamp}`,
      networkId,
      daemonNodeId,
      ownerId,
      sameTs,
      sameTs + 60_000,
      sameTs + 100,
      JSON.stringify({ expected_revision: 1, provider: "old-provider" }),
    ],
  );
  db.run(
    `INSERT INTO daemon_provider_snapshots
       (request_id, network_id, daemon_node_id, requested_by, status, created_at, expires_at, observed_at, snapshot_json, error)
     VALUES (?1, ?2, ?3, ?4, 'succeeded', ?5, ?6, ?7, ?8, NULL)`,
    [
      `dpa_aaaa_newer_${stamp}`,
      networkId,
      daemonNodeId,
      ownerId,
      sameTs,
      sameTs + 60_000,
      sameTs + 500,
      JSON.stringify({ expected_revision: 2, provider: "new-provider" }),
    ],
  );

  const getRes = await fetch(`${base}/api/nodes/${encodeURIComponent(daemonNodeId)}/provider-selection`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  const getBody = (await getRes.json()) as any;
  check(
    "GET /api/nodes/:id/provider-selection breaks created_at tie via rowid DESC",
    getRes.status === 200
      && getBody.ok === true
      && getBody.state === "applied"
      && getBody.revision === 2
      && getBody.selection?.provider === "new-provider",
    `status=${getRes.status} body=${JSON.stringify(getBody)}`,
  );

  const postRes = await fetch(`${base}/api/nodes/${encodeURIComponent(daemonNodeId)}/provider-selection`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ revision: 2, selection: {} }),
  });
  const postBody = (await postRes.json()) as any;
  check(
    "POST /api/nodes/:id/provider-selection reads `before` via rowid DESC without PG error",
    postRes.status === 404
      && postBody.error === "daemon_not_found"
      && postBody.before?.expected_revision === 2
      && postBody.before?.provider === "new-provider",
    `status=${postRes.status} body=${JSON.stringify(postBody)}`,
  );

  // 4. `session_source_transports` (session-source-transport.ts:338 `/pull` ORDER BY rowid):
  //    Insert two active rows where the FIRST row has a lexicographically LARGER
  //    request_id (`srcf_ffff...`) than the SECOND (`srcf_0000...`). Verify `ORDER BY rowid`
  //    preserves insertion FIFO order AND the real `/pull` HTTP handler executes cleanly.
  const minted = createNetworkTokenForNode(ownerId, networkId, daemonAlias, daemonNodeId);
  check("minted bound daemon token", minted.ok === true && !!minted.token && !!minted.token_id, JSON.stringify(minted));
  const daemonToken = minted.token!;
  const daemonTokenId = minted.token_id!;
  const instanceId = "11111111-2222-4333-8444-555555555555";
  const reqFirst = "srcf_ffffffff-ffff-4fff-8fff-ffffffffffff";
  const reqSecond = "srcf_00000000-0000-4000-8000-000000000000";
  const expiresAt = Date.now() + 75_000;

  for (const [reqId, intentId, childName] of [
    [reqFirst, `intent-1-${stamp}`, `child-a-${stamp}`],
    [reqSecond, `intent-2-${stamp}`, `child-b-${stamp}`],
  ] as const) {
    db.run(
      `INSERT INTO session_source_transports
         (request_id, user_id, requester_token_id, network_id, intent_id, source_node_id,
          daemon_node_id, daemon_token_id, daemon_instance_id, session_id, child_name,
          state, expires_at, evidence_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'sess_1', ?10, 'evidence_pending', ?11, ?12)`,
      [
        reqId,
        ownerId,
        "tok_requester",
        networkId,
        intentId,
        daemonNodeId,
        daemonNodeId,
        daemonTokenId,
        instanceId,
        childName,
        expiresAt,
        `ev_${intentId}`,
      ],
    );
  }

  const fifoIds = db.all<{ request_id: string }>(
    `SELECT request_id FROM session_source_transports
      WHERE daemon_node_id=?1 AND network_id=?2 AND daemon_token_id=?3
        AND state NOT IN ('registration_confirmed','refused','unknown_rotation_required')
      ORDER BY rowid`,
    daemonNodeId,
    networkId,
    daemonTokenId,
  ).map((r) => r.request_id);
  check(
    "session_source_transports ORDER BY rowid preserves insertion FIFO order",
    JSON.stringify(fifoIds) === JSON.stringify([reqFirst, reqSecond]),
    `got=${JSON.stringify(fifoIds)}`,
  );

  // Execute the real production `createSessionSourceTransport` `/daemon` + `/pull` handler.
  const handle = createSessionSourceTransport({ enabled: true });
  const callTransport = async (suffix: string, payload: Record<string, unknown>) => {
    const url = new URL(`http://hub.test${SOURCE_FORK_ROOT}${suffix}`);
    const req = new Request(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemonToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const res = await handle(req, url);
    if (!res) return { status: 0, body: null };
    return { status: res.status, body: await res.json() };
  };

  const regDaemon = await callTransport("/daemon", {
    expected: { node_id: daemonNodeId, network_id: networkId },
    capability: SOURCE_FORK_CAPABILITY,
    instance_id: instanceId,
  });
  check(
    "POST /api/node-session-control/source/daemon registers daemon",
    regDaemon.status === 200 && (regDaemon.body as any)?.ok === true,
    JSON.stringify(regDaemon),
  );

  // Capture the exact order in which `/pull` visits and settles rows from
  // `session-source-transport.ts:338` (`ORDER BY rowid`). If the production
  // query lost `ORDER BY rowid` or sorted by `request_id`, `reqSecond`
  // (`srcf_0000...`) would be visited before `reqFirst` (`srcf_ffff...`).
  const visitedByPull: string[] = [];
  const origRun = db.run.bind(db);
  (db as any).run = (sql: string, params?: any) => {
    if (sql.includes("UPDATE session_source_transports SET state=") && Array.isArray(params) && typeof params[1] === "string") {
      visitedByPull.push(params[1]);
    }
    return origRun(sql, params);
  };
  let pullRes: { status: number; body: any };
  try {
    pullRes = await callTransport("/pull", {
      expected: { node_id: daemonNodeId, network_id: networkId },
      capability: SOURCE_FORK_CAPABILITY,
      instance_id: instanceId,
    });
  } finally {
    (db as any).run = origRun;
  }
  check(
    "POST /api/node-session-control/source/pull executes ORDER BY rowid cleanly",
    pullRes.status === 200 && (pullRes.body as any)?.ok === true,
    JSON.stringify(pullRes),
  );
  check(
    "production /pull handler visits rows in insertion FIFO order (rowid ASC, not request_id)",
    JSON.stringify(visitedByPull) === JSON.stringify([reqFirst, reqSecond]),
    `visited=${JSON.stringify(visitedByPull)} want=${JSON.stringify([reqFirst, reqSecond])}`,
  );

  const settledStates = db.all<{ request_id: string; state: string }>(
    `SELECT request_id, state FROM session_source_transports
      WHERE daemon_node_id=?1 AND network_id=?2 ORDER BY rowid`,
    daemonNodeId,
    networkId,
  );
  check(
    "unbacked seeded rows settled after /pull traversal",
    settledStates.length === 2 && settledStates.every((r) => r.state === "unknown_rotation_required"),
    JSON.stringify(settledStates),
  );
} finally {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`ROWID_TABLES_FAILED=${failed}`);
process.exit(failed ? 1 : 0);
