#!/usr/bin/env bun
// #5924 PR A — 真实升级 / 重启幂等 / 回滚旧代码换值 / 再升级 验证脚本（支持 SQLite 与 PostgreSQL）
//
// 流程：
//   Stage 1: 旧代码（main@d8b1050d）在空库启动，建一条带 description 的密钥；停服，核对旧库无 group_name 列并快照全部 12 列
//   Stage 2: 新代码首次启动加列，核对 /health 健康、group_name 为 NULL 且全部 12 个旧列逐列不变；停服
//   Stage 3: 新代码再次启动（验证幂等加列与健康探针），设置 group_name；停服
//   Stage 4: 回滚到旧代码启动，读列表、用旧代码 MCP upsert_network_secret 换一次密钥值（v1 → v2）；停服
//   Stage 5: 再回到新代码启动，验证 version=2、新指纹生效且 group_name 与 description 原样保留；停服
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { SQL } from "bun";

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return undefined;
  return process.argv[idx + 1];
}

const backend = argValue("--backend") as "sqlite" | "postgres" | undefined;
const oldDirArg = argValue("--old-dir");
const newDirArg = argValue("--new-dir");
const pgUrl = argValue("--pg-url");

if (backend !== "sqlite" && backend !== "postgres") {
  console.error("Usage: bun scripts/verify-secret-group-migration.ts --backend sqlite|postgres --old-dir <dir> --new-dir <dir> [--pg-url <url>]");
  process.exit(2);
}
if (!oldDirArg || !newDirArg) {
  console.error("Missing --old-dir or --new-dir");
  process.exit(2);
}
if (backend === "postgres" && !pgUrl) {
  console.error("Missing --pg-url for --backend postgres");
  process.exit(2);
}

const OLD_DIR = resolve(oldDirArg);
const NEW_DIR = resolve(newDirArg);
const MASTER_KEY = "aa".repeat(32);
const WORK = mkdtempSync(join(tmpdir(), `anet-mig-group-${backend}-`));
const SQLITE_DB = join(WORK, "hub.db");
const KEY_NAME = "MIG_SECRET_KEY";
const VAL_V1 = "mig_old_secret_value_v1_alpha";
const VAL_V2 = "mig_old_code_rotated_v2_beta";
const DESC_TEXT = "老版本原有用途说明";
const GROUP_TEXT = "核心生产组";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED [${backend}]: ${msg}`);
}

function sha256Prefix6(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 6);
}

async function freePort(): Promise<number> {
  return await new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        rej(new Error("failed to allocate free port"));
        return;
      }
      const p = addr.port;
      srv.close(() => res(p));
    });
  });
}

interface HubProc {
  base: string;
  stop: () => Promise<void>;
  logs: () => string;
}

async function startHubProcess(serverDir: string, label: string): Promise<HubProc> {
  const port = await freePort();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  delete env.NODE_ENV;
  delete env.COMMHUB_TEST_PG_URL;
  delete env.DATABASE_URL;
  delete env.COMMHUB_DB;

  env.HOST = "127.0.0.1";
  env.PORT = String(port);
  env.COMMHUB_SERVER = "1";
  env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;
  env.COMMHUB_UPLOADS_DIR = join(WORK, "uploads");
  if (backend === "postgres") {
    env.DATABASE_URL = pgUrl!;
    env.COMMHUB_PG_EXPERIMENTAL = "1";
  } else {
    env.COMMHUB_DB = SQLITE_DB;
  }

  let logBuf = "";
  const proc = Bun.spawn(["bun", "src/index.ts"], {
    cwd: serverDir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  const drain = async (stream: ReadableStream<Uint8Array> | null) => {
    if (!stream) return;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        logBuf += dec.decode(value, { stream: true });
      }
    } catch {}
  };
  void drain(proc.stdout);
  void drain(proc.stderr);

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Hub (${label}) exited early with code ${proc.exitCode}:\n${logBuf}`);
    }
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await Bun.sleep(200);
  }
  if (!ready) {
    try { proc.kill("SIGKILL"); } catch {}
    throw new Error(`Hub (${label}) did not become healthy within 30s:\n${logBuf}`);
  }

  return {
    base,
    logs: () => logBuf,
    stop: async () => {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        const stopDeadline = Date.now() + 10_000;
        while (proc.exitCode === null && Date.now() < stopDeadline) {
          await Bun.sleep(100);
        }
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await proc.exited;
        }
      }
    },
  };
}

async function api(base: string, token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body: json, text };
}

async function mcpCall(base: string, token: string, name: string, args: Record<string, unknown>) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const raw = await r.text();
  const dataLine = raw.split("\n").filter(l => l.startsWith("data:")).at(-1);
  const rpc = dataLine ? JSON.parse(dataLine.slice(5)) : JSON.parse(raw);
  const innerText = rpc?.result?.content?.[0]?.text;
  let parsed: any = null;
  try { parsed = innerText ? JSON.parse(innerText) : null; } catch {}
  return { status: r.status, body: parsed };
}

interface LegacyColumnsSnapshot {
  network_id: string;
  key: string;
  ciphertext: string;
  iv: string;
  tag: string;
  version: number;
  fingerprint: string | null;
  delivery_mode: string;
  description: string | null;
  description_updated_at: number | null;
  created_at: number;
  updated_at: number;
}

async function inspectDb(networkId: string, key: string): Promise<{
  hasGroupColumn: boolean;
  groupName: string | null;
  legacy: LegacyColumnsSnapshot;
}> {
  if (backend === "sqlite") {
    const conn = new Database(SQLITE_DB, { readonly: true });
    try {
      const cols = conn.query("PRAGMA table_info(network_secrets)").all() as Array<{ name: string }>;
      const hasGroupColumn = cols.some(c => c.name === "group_name");
      const sql = hasGroupColumn
        ? `SELECT network_id, key, ciphertext, iv, tag, version, fingerprint, delivery_mode,
                  description, description_updated_at, group_name, created_at, updated_at
             FROM network_secrets WHERE network_id = ?1 AND key = ?2`
        : `SELECT network_id, key, ciphertext, iv, tag, version, fingerprint, delivery_mode,
                  description, description_updated_at, created_at, updated_at
             FROM network_secrets WHERE network_id = ?1 AND key = ?2`;
      const row = conn.query(sql).get(networkId, key) as any;
      assert(row, "row missing in SQLite network_secrets");
      return {
        hasGroupColumn,
        groupName: hasGroupColumn ? (row.group_name ?? null) : null,
        legacy: {
          network_id: String(row.network_id),
          key: String(row.key),
          ciphertext: Buffer.from(row.ciphertext).toString("hex"),
          iv: Buffer.from(row.iv).toString("hex"),
          tag: Buffer.from(row.tag).toString("hex"),
          version: Number(row.version),
          fingerprint: row.fingerprint ?? null,
          delivery_mode: String(row.delivery_mode),
          description: row.description ?? null,
          description_updated_at: row.description_updated_at !== null && row.description_updated_at !== undefined ? Number(row.description_updated_at) : null,
          created_at: Number(row.created_at),
          updated_at: Number(row.updated_at),
        },
      };
    } finally {
      conn.close();
    }
  }

  const sql = new SQL(pgUrl!);
  try {
    const colRows = await sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'network_secrets'
    `;
    const hasGroupColumn = colRows.some((c: any) => c.column_name === "group_name");
    const rows = hasGroupColumn
      ? await sql`
          SELECT network_id, key, encode(ciphertext, 'hex') AS ciphertext,
                 encode(iv, 'hex') AS iv, encode(tag, 'hex') AS tag,
                 version, fingerprint, delivery_mode, description,
                 description_updated_at, group_name, created_at, updated_at
          FROM network_secrets
          WHERE network_id = ${networkId} AND key = ${key}
        `
      : await sql`
          SELECT network_id, key, encode(ciphertext, 'hex') AS ciphertext,
                 encode(iv, 'hex') AS iv, encode(tag, 'hex') AS tag,
                 version, fingerprint, delivery_mode, description,
                 description_updated_at, created_at, updated_at
          FROM network_secrets
          WHERE network_id = ${networkId} AND key = ${key}
        `;
    assert(rows.length === 1, `expected 1 row in PG network_secrets, got ${rows.length}`);
    const row: any = rows[0];
    return {
      hasGroupColumn,
      groupName: hasGroupColumn ? (row.group_name ?? null) : null,
      legacy: {
        network_id: String(row.network_id),
        key: String(row.key),
        ciphertext: String(row.ciphertext),
        iv: String(row.iv),
        tag: String(row.tag),
        version: Number(row.version),
        fingerprint: row.fingerprint ?? null,
        delivery_mode: String(row.delivery_mode),
        description: row.description ?? null,
        description_updated_at: row.description_updated_at !== null && row.description_updated_at !== undefined ? Number(row.description_updated_at) : null,
        created_at: Number(row.created_at),
        updated_at: Number(row.updated_at),
      },
    };
  } finally {
    await sql.close();
  }
}

async function main() {
  let token = "";
  let networkId = "";
  let snapshotStage1!: LegacyColumnsSnapshot;

  // ── Stage 1: Old code (main@d8b1050d) creates DB + 1 secret with description ──
  const hub1 = await startHubProcess(OLD_DIR, "stage1-old");
  try {
    const reg = await api(hub1.base, "", "POST", "/api/auth/register", {
      username: `mig_owner_${Date.now()}`,
      password: "MigTestPassword!99",
      display_name: "Migration Owner",
    });
    assert(reg.status === 200 && reg.body?.ok, `register failed: ${reg.status} ${reg.text}`);
    token = reg.body.token;
    networkId = reg.body.network_id;

    const up = await mcpCall(hub1.base, token, "upsert_network_secret", {
      network_id: networkId,
      key: KEY_NAME,
      value: VAL_V1,
    });
    assert(up.body?.ok === true, `stage1 upsert failed: ${JSON.stringify(up)}`);

    const meta = await api(hub1.base, token, "PATCH", `/api/secrets/${KEY_NAME}/meta?network_id=${networkId}`, {
      description: DESC_TEXT,
    });
    assert(meta.status === 200 && meta.body?.ok, `stage1 meta failed: ${meta.status} ${meta.text}`);
  } finally {
    await hub1.stop();
  }

  const dbAfterStage1 = await inspectDb(networkId, KEY_NAME);
  assert(dbAfterStage1.hasGroupColumn === false, "Stage 1 old DB must NOT have group_name column yet");
  snapshotStage1 = dbAfterStage1.legacy;
  assert(snapshotStage1.version === 1, `expected v1, got ${snapshotStage1.version}`);
  assert(snapshotStage1.description === DESC_TEXT, `expected description preserved in Stage 1`);
  console.log(`[${backend}] Stage 1 PASS: old schema created without group_name, 12 legacy columns snapshotted`);

  // ── Stage 2: New code 1st boot adds group_name column without altering ANY legacy column ──
  const hub2 = await startHubProcess(NEW_DIR, "stage2-new-first-boot");
  try {
    const h = await api(hub2.base, token, "GET", "/health");
    assert(h.status === 200 && h.body?.status === "ok", `stage2 /health degraded: ${h.text}`);
    const list = await api(hub2.base, token, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    assert(list.status === 200 && list.body?.ok, `stage2 GET /api/secrets failed: ${list.text}`);
    const row = (list.body.keys as any[]).find(k => k.key === KEY_NAME);
    assert(row && Object.prototype.hasOwnProperty.call(row, "group_name") && row.group_name === null, `stage2 expected group_name:null, got ${JSON.stringify(row)}`);
    assert(row.description === DESC_TEXT && row.version === 1, `stage2 row mismatch: ${JSON.stringify(row)}`);
  } finally {
    await hub2.stop();
  }

  const dbAfterStage2 = await inspectDb(networkId, KEY_NAME);
  assert(dbAfterStage2.hasGroupColumn === true, "Stage 2 new DB must have group_name column");
  assert(dbAfterStage2.groupName === null, `Stage 2 existing row group_name must be null, got ${dbAfterStage2.groupName}`);
  assert(
    JSON.stringify(dbAfterStage2.legacy) === JSON.stringify(snapshotStage1),
    `Stage 2 legacy columns mutated!\nbefore=${JSON.stringify(snapshotStage1)}\nafter=${JSON.stringify(dbAfterStage2.legacy)}`,
  );
  console.log(`[${backend}] Stage 2 PASS: new code added group_name=NULL and all 12 legacy columns are byte-identical`);

  // ── Stage 3: New code 2nd boot (idempotent) + set group_name ──
  const hub3 = await startHubProcess(NEW_DIR, "stage3-new-second-boot");
  try {
    const h = await api(hub3.base, token, "GET", "/health");
    assert(h.status === 200 && h.body?.status === "ok", `stage3 /health degraded: ${h.text}`);
    const setGrp = await api(hub3.base, token, "PATCH", `/api/secrets/${KEY_NAME}/group?network_id=${networkId}`, {
      group_name: GROUP_TEXT,
    });
    assert(setGrp.status === 200 && setGrp.body?.group_name === GROUP_TEXT, `stage3 PATCH /group failed: ${setGrp.status} ${setGrp.text}`);
    assert(setGrp.body.updated_at === snapshotStage1.updated_at, `stage3 PATCH /group changed updated_at`);

    const list = await api(hub3.base, token, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    const row = (list.body.keys as any[]).find(k => k.key === KEY_NAME);
    assert(row?.group_name === GROUP_TEXT && row?.description === DESC_TEXT && row?.version === 1, `stage3 list mismatch: ${JSON.stringify(row)}`);
  } finally {
    await hub3.stop();
  }
  console.log(`[${backend}] Stage 3 PASS: new code 2nd boot healthy & group_name="${GROUP_TEXT}" set`);

  // ── Stage 4: Rollback to Old code (main@d8b1050d) — list + rotate value via old code ──
  const hub4 = await startHubProcess(OLD_DIR, "stage4-old-rollback");
  try {
    const h = await api(hub4.base, token, "GET", "/health");
    assert(h.status === 200 && h.body?.status === "ok", `stage4 old /health failed: ${h.text}`);

    const listBefore = await api(hub4.base, token, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    assert(listBefore.status === 200 && listBefore.body?.ok, `stage4 old GET /api/secrets failed: ${listBefore.text}`);
    const rowBefore = (listBefore.body.keys as any[]).find(k => k.key === KEY_NAME);
    assert(rowBefore?.version === 1 && rowBefore?.description === DESC_TEXT, `stage4 old list mismatch: ${JSON.stringify(rowBefore)}`);

    const rot = await mcpCall(hub4.base, token, "upsert_network_secret", {
      network_id: networkId,
      key: KEY_NAME,
      value: VAL_V2,
    });
    assert(rot.body?.ok === true, `stage4 old upsert rotation failed: ${JSON.stringify(rot)}`);

    const listAfter = await api(hub4.base, token, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    const rowAfter = (listAfter.body.keys as any[]).find(k => k.key === KEY_NAME);
    assert(rowAfter?.version === 2 && rowAfter?.fingerprint === sha256Prefix6(VAL_V2), `stage4 rotation not reflected: ${JSON.stringify(rowAfter)}`);
  } finally {
    await hub4.stop();
  }
  console.log(`[${backend}] Stage 4 PASS: old code rollback booted, listed, and rotated secret v1 -> v2`);

  // ── Stage 5: Re-upgrade back to New code — verify group_name & description survived rotation ──
  const hub5 = await startHubProcess(NEW_DIR, "stage5-new-reupgrade");
  try {
    const h = await api(hub5.base, token, "GET", "/health");
    assert(h.status === 200 && h.body?.status === "ok", `stage5 /health degraded: ${h.text}`);

    const list = await api(hub5.base, token, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    assert(list.status === 200 && list.body?.ok, `stage5 GET /api/secrets failed: ${list.text}`);
    const row = (list.body.keys as any[]).find(k => k.key === KEY_NAME);
    assert(row?.version === 2, `stage5 expected version=2, got ${JSON.stringify(row)}`);
    assert(row?.fingerprint === sha256Prefix6(VAL_V2), `stage5 expected new fingerprint, got ${JSON.stringify(row)}`);
    assert(row?.group_name === GROUP_TEXT, `stage5 group_name lost after rollback+rotate! got ${JSON.stringify(row)}`);
    assert(row?.description === DESC_TEXT, `stage5 description lost! got ${JSON.stringify(row)}`);
  } finally {
    await hub5.stop();
  }

  const dbAfterStage5 = await inspectDb(networkId, KEY_NAME);
  assert(dbAfterStage5.hasGroupColumn === true && dbAfterStage5.groupName === GROUP_TEXT, "Stage 5 DB group_name mismatch");
  assert(dbAfterStage5.legacy.version === 2 && dbAfterStage5.legacy.fingerprint === sha256Prefix6(VAL_V2), "Stage 5 DB version/fingerprint mismatch");
  assert(dbAfterStage5.legacy.description === DESC_TEXT, "Stage 5 DB description mismatch");
  console.log(`PASS [${backend}]: all 5 migration/reboot/rollback/rotation/re-upgrade stages verified.`);
}

try {
  await main();
} finally {
  try { rmSync(WORK, { recursive: true, force: true }); } catch {}
}
