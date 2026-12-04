// #5910 PR1 —— 真 PostgreSQL 上的启动 / 迁移 / 写入 / 并发盐 / 回滚验收（负责人 2026-12-01 指定 a–f）。
//
// 约定：本文件只通过 HTTP 与 psql 读结果；不碰生产库、不读任何登录文件。
// 由 run.sh 起一个临时 PostgreSQL（127.0.0.1、随机密码、临时 HOME）并创建空库。
// 日志里**不打印盐**：只打 distinct 数与长度（盐只以 sha256 在父子进程之间传递）。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  TEST5910_PG_PORT: PG_PORT,
  TEST5910_PG_USER: PG_USER,
  TEST5910_PG_URL_BASE: PG_URL_BASE,
  TEST5910_PSQL: PSQL,
  TEST5910_NEW_DIR: NEW_DIR,
  TEST5910_OLD_DIR: OLD_DIR,
  TEST5910_WORK: WORK,
} = process.env as Record<string, string>;

const SALT_ONLY = process.argv.includes("--salt-only");
const MUTATED = process.argv.includes("--mutated");
const SALT_DB = MUTATED ? "anet_quota_saltmut_test" : "anet_quota_salt_test";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

function sql(db: string, query: string): string {
  const r = spawnSync(PSQL, ["-h", "127.0.0.1", "-p", PG_PORT, "-U", PG_USER, "-d", db, "-tAc", query], {
    env: { ...process.env, PGPASSWORD: process.env.PGPASSWORD! },
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`psql failed (${db}): ${r.stderr}`);
  return r.stdout.trim();
}

function hasColumn(db: string, table: string, column: string): boolean {
  return sql(db, `SELECT count(*) FROM information_schema.columns WHERE table_name='${table}' AND column_name='${column}'`) === "1";
}

type Hub = { proc: ChildProcess; port: number; logs: () => string; stop: () => Promise<void> };

async function startHub(dir: string, db: string, port: number, tag: string): Promise<Hub> {
  const home = mkdtempSync(join(tmpdir(), `aq-${tag}-`));
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env.NODE_ENV;
  delete env.COMMHUB_DB;
  delete env.COMMHUB_TEST_PG_URL;
  env.HOME = home;
  env.DATABASE_URL = `${PG_URL_BASE}/${db}`;
  env.COMMHUB_PG_EXPERIMENTAL = "1";
  env.PORT = String(port);
  env.HOST = "127.0.0.1";
  env.COMMHUB_UPLOADS_DIR = join(home, "uploads");
  const proc = spawn("bun", ["src/index.ts"], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  proc.stdout!.on("data", (b) => { log += String(b); });
  proc.stderr!.on("data", (b) => { log += String(b); });

  const deadline = Date.now() + 90_000;
  let up = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) break;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) { up = true; break; }
    } catch {}
    await Bun.sleep(300);
  }
  if (!up) {
    const tail = log.split("\n").filter(Boolean).slice(-8).join(" | ");
    throw new Error(`[${tag}] hub not listening on ${port} (exit=${proc.exitCode}): ${tail}`);
  }
  const stop = async () => {
    if (proc.exitCode !== null) return;
    proc.kill("SIGTERM");
    const t = Date.now() + 15_000;
    while (proc.exitCode === null && Date.now() < t) await Bun.sleep(100);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  };
  return { proc, port, logs: () => log, stop };
}

async function api(base: string, token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body: json };
}

async function mcp(base: string, token: string, name: string, args: Record<string, unknown>) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await r.text();
  const line = raw.split("\n").filter((l) => l.startsWith("data:")).at(-1);
  const rpc = line ? JSON.parse(line.slice(5)) : JSON.parse(raw);
  const inner = rpc?.result?.content?.[0]?.text;
  let parsed: any = null;
  try { parsed = inner ? JSON.parse(inner) : null; } catch {}
  return { status: r.status, body: parsed };
}

function quota(over: Record<string, unknown> = {}) {
  const at = "2026-12-01T03:00:00Z";
  return {
    login_state: "logged_in",
    provider: "claude",
    account_fingerprint: "0123456789abcdef",
    account_masked: "q***@example.invalid",
    windows: [{ kind: "5h", used_percent: 42.5, resets_at: "2026-12-01T04:00:00Z", status: "ok", observed_at: at }],
    source: "claude_rate_limit_event",
    observed_at: at,
    ...over,
  };
}

const stamp = `${process.pid}_${Date.now()}`;
const PW = "QuotaPgPassw0rd!7";
const NEW_PORT = 29214;
const OLD_PORT = 29215;

// ── e) 并发首次生成盐：5 个新网络 × 20 个进程（各一个 PgAdapter）+ 起跑栅栏 ──
function openProber(db: string, net: string, barrier: string, index: number): Promise<{ ok: boolean; sha: string; len: number; err: string }> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env.DATABASE_URL;
  delete env.COMMHUB_DB;
  env.NODE_ENV = "test";
  env.COMMHUB_TEST_PG_URL = `${PG_URL_BASE}/${db}`;
  env.COMMHUB_PG_EXPERIMENTAL = "1";
  env.HOME = mkdtempSync(join(tmpdir(), "aq-salt-"));
  env.AQ_NET = net;
  env.AQ_BARRIER = barrier;
  env.AQ_INDEX = String(index);
  return new Promise((resolve) => {
    const p = spawn("bun", [join(import.meta.dir, "salt-prober.ts")], { cwd: NEW_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout!.on("data", (b) => { out += String(b); });
    p.stderr!.on("data", (b) => { err += String(b); });
    p.on("close", (code) => {
      if (code !== 0) { resolve({ ok: false, sha: "", len: 0, err: err.split("\n").filter(Boolean).slice(-4).join(" | ") }); return; }
      try {
        const j = JSON.parse(out.trim().split("\n").filter(Boolean).at(-1)!);
        resolve({ ok: true, sha: j.sha, len: j.len, err: "" });
      } catch (e: any) { resolve({ ok: false, sha: "", len: 0, err: String(e?.message ?? e) }); }
    });
  });
}

async function saltScenario(db: string, migratePort: number) {
  // 1) 先用 hub 把库迁好（并发进程不再各自建表）
  const migrate = await startHub(NEW_DIR, db, migratePort, "salt-migrate");
  await migrate.stop();

  const perNetwork: Array<{ distinct: number; len: number; connections: number }> = [];
  for (let round = 0; round < 5; round++) {
    const net = `net_salt_${round}_${stamp}_${Math.random().toString(36).slice(2, 6)}`;
    // networks 上有 (owner_id, network_name) 唯一约束：5 个网络必须用不同的名字。
    sql(db, `INSERT INTO networks(network_id,network_name,owner_id) VALUES('${net}','salt-net-${round}-${stamp}','u_salt')`);
    const barrier = join(WORK, `barrier-${round}-${Date.now()}`);
    mkdirSync(barrier, { recursive: true });

    const pending = Array.from({ length: 20 }, (_, i) => openProber(db, net, barrier, i));
    // 等 20 个进程各自连上并完成第一次 SELECT（读到 NULL）
    const readyDeadline = Date.now() + 90_000;
    while (Date.now() < readyDeadline) {
      const ready = Array.from({ length: 20 }, (_, i) => existsSync(join(barrier, `ready-${i}`))).filter(Boolean).length;
      if (ready === 20) break;
      await Bun.sleep(50);
    }
    const readyCount = Array.from({ length: 20 }, (_, i) => existsSync(join(barrier, `ready-${i}`))).filter(Boolean).length;

    // 放行前确认 pg_stat_activity 里同时有 20 条连接（不含本断言查询自己）
    const connections = Number(sql(db, `SELECT count(*) FROM pg_stat_activity WHERE datname='${db}' AND pid <> pg_backend_pid()`));
    writeFileSync(join(barrier, "go"), "1");

    const results = await Promise.all(pending);
    const errs = results.filter((r) => !r.ok);
    if (errs.length) console.log(`prober errors: ${errs.slice(0, 2).map((e) => e.err).join(" || ")}`);
    const distinct = new Set(results.map((r) => r.sha)).size;
    const len = results[0]?.len ?? 0;
    const fromDb = sql(db, `SELECT quota_salt FROM networks WHERE network_id='${net}'`).trim();

    const ok = readyCount === 20 && errs.length === 0 && connections === 20 && distinct === 1
      && sha(fromDb) === results[0]?.sha && /^[0-9a-f]{64}$/.test(fromDb);
    check(
      `e) 5 个网络 × 20 进程（网络 ${round + 1}/5）级并发首次生成同一个盐`,
      ok,
      `distinct=${distinct} len=${len} ready=${readyCount} connections=${connections} dbLen=${fromDb.length}`,
    );
    perNetwork.push({ distinct, len, connections });
  }
}

async function main() {
  if (SALT_ONLY) {
    await saltScenario(SALT_DB, 29300);
    if (failures > 0) {
      console.log(`RESULT FAIL test5910 (salt-only, mutated=${MUTATED}) ${failures} failure(s)`);
      process.exit(1);
    }
    console.log(`RESULT PASS test5910 (salt-only, mutated=${MUTATED})`);
    return;
  }

  // ── a) 空库启动 ------------------------------------------------
  const fresh = await startHub(NEW_DIR, "anet_quota_a_test", NEW_PORT, "fresh");
  check("a) 空库：hub /health ok", true);
  check("a) 空库启动后 nodes.account_quota 存在", hasColumn("anet_quota_a_test", "nodes", "account_quota"));
  check("a) 空库启动后 networks.quota_salt 存在", hasColumn("anet_quota_a_test", "networks", "quota_salt"));
  await fresh.stop();

  // ── b) 老库（main）建库 → 新代码加列，整行老列不变 -------------------
  const old = await startHub(OLD_DIR, "anet_quota_b_test", OLD_PORT, "old");
  check("b) 老代码（main）在空库上启动 ok", true);
  await old.stop();
  check("b) 老库此时没有 account_quota 列（证明是 PR 之前的形态）", !hasColumn("anet_quota_b_test", "nodes", "account_quota"));
  sql("anet_quota_b_test", `INSERT INTO networks(network_id,network_name,owner_id) VALUES('net_old','old-net','u_old')`);
  sql("anet_quota_b_test", `INSERT INTO nodes(node_id,node_name,network_id,alias,created_at,updated_at) VALUES('n_old','old-node','net_old','old-alias',now(),now())`);
  // 「整行老列」= 加列**之前** information_schema 里的全部列（不是手挑 6 列）。
  const oldNodesCols = sql("anet_quota_b_test", "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name='nodes'");
  const oldNetworksCols = sql("anet_quota_b_test", "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name='networks'");
  const beforeRow = sql("anet_quota_b_test", `SELECT row_to_json(t)::text FROM (SELECT ${oldNodesCols} FROM nodes WHERE node_id='n_old') t`);
  const beforeNet = sql("anet_quota_b_test", `SELECT row_to_json(t)::text FROM (SELECT ${oldNetworksCols} FROM networks WHERE network_id='net_old') t`);

  const migrated = await startHub(NEW_DIR, "anet_quota_b_test", NEW_PORT, "migrate");
  check("b) 新代码在老库上启动 ok（加列）", true);
  check("b) 加列后 nodes.account_quota 存在", hasColumn("anet_quota_b_test", "nodes", "account_quota"));
  check("b) 加列后 networks.quota_salt 存在", hasColumn("anet_quota_b_test", "networks", "quota_salt"));
  const afterRow = sql("anet_quota_b_test", `SELECT row_to_json(t)::text FROM (SELECT ${oldNodesCols} FROM nodes WHERE node_id='n_old') t`);
  const afterNet = sql("anet_quota_b_test", `SELECT row_to_json(t)::text FROM (SELECT ${oldNetworksCols} FROM networks WHERE network_id='net_old') t`);
  check("b) nodes 整行老列没变", afterRow === beforeRow, `cols=${oldNodesCols.split(",").length}`);
  check("b) networks 整行老列没变", afterNet === beforeNet, `cols=${oldNetworksCols.split(",").length}`);
  await migrated.stop();

  // ── c) 再启动一次不报错，且日志里没有建表/加列错误 ------------------
  const again = await startHub(NEW_DIR, "anet_quota_b_test", NEW_PORT, "restart");
  const restartLog = again.logs();
  // 只看**建表/加列**这一类：PG 上还有与本 PR 无关的既有 SQLite 方言告警（julianday/datetime 等），
  // 它们不能算这次迁移的错误，但 duplicate column / already exists / 并发建表必须为 0。
  const badRestart = restartLog.split("\n").filter((l) =>
    /duplicate column|already exists|tuple concurrently updated|CREATE TABLE|ALTER TABLE|relation .* does not exist/i.test(l));
  check("c) 已加列的库再启动一次 ok", true);
  check("c) 重启日志没有建表/加列错误", badRestart.length === 0, badRestart.slice(0, 3).join(" | "));
  await again.stop();

  // ── d) 四种写入（真 HTTP report_status）---------------------------
  const hub = await startHub(NEW_DIR, "anet_quota_b_test", NEW_PORT, "writes");
  const base = `http://127.0.0.1:${NEW_PORT}`;
  const reg = await api(base, "", "POST", "/api/auth/register", { username: `aq_owner_${stamp}`, password: PW });
  check("d) 注册 owner ok", reg.status === 200 && !!reg.body?.token, `status=${reg.status}`);
  const ownerToken = reg.body?.token as string;
  const networkId = reg.body?.network_id as string;
  const mint = await api(base, ownerToken, "POST", "/api/auth/node-token", { network_id: networkId, node_name: `aq-node-${stamp}`, node_id: `n_q_${stamp}` });
  check("d) 生成节点令牌 ok", mint.status === 200 && !!mint.body?.token, `status=${mint.status} err=${mint.body?.error ?? ""}`);
  const nodeToken = mint.body?.token as string;
  const nodeId = `n_q_${stamp}`;
  const alias = `aq-node-${stamp}`;

  const report = (snapshot: Record<string, unknown>) =>
    mcp(base, nodeToken, "report_status", {
      resume_id: `r_${alias}`, alias, status: "idle", env_transport: "loopback", node_id: nodeId,
      config_snapshot: snapshot,
    });
  const column = () => sql("anet_quota_b_test", `SELECT COALESCE(account_quota,'<NULL>') FROM nodes WHERE node_id='${nodeId}'`);
  const snapshotRaw = () => sql("anet_quota_b_test", `SELECT COALESCE(config_snapshot,'') FROM nodes WHERE node_id='${nodeId}'`);
  const dbSalt = () => sql("anet_quota_b_test", `SELECT COALESCE(quota_salt,'') FROM networks WHERE network_id='${networkId}'`);

  const r1 = await report({ model: "openai/gpt-5", account_quota: quota() });
  const salt1 = r1.body?.quota_salt;
  check("d1) 有值：report_status ok 且列写入", r1.status === 200 && r1.body?.ok === true && column() !== "<NULL>", `status=${r1.status}`);
  const after1 = column();
  check("d1) 列里含脱敏账号", (() => { try { return JSON.parse(after1).account_masked === "q***@example.invalid"; } catch { return false; } })());
  check("d1) 首次上报返回 64 位小写 hex 盐，且等于库里那一个", /^[0-9a-f]{64}$/.test(String(salt1 ?? "")) && salt1 === dbSalt(), `len=${String(salt1 ?? "").length}`);
  check("d1) config_snapshot 里没有 account_quota", !snapshotRaw().includes("account_quota"));
  check("d1) config_snapshot 里没有指纹与掩码", !snapshotRaw().includes("0123456789abcdef") && !snapshotRaw().includes("q***@example.invalid"));

  const r2 = await report({ model: "openai/gpt-5" });
  check("d2) 缺键：列不变、盐不变", r2.status === 200 && column() === after1 && r2.body?.quota_salt === salt1);

  const r3 = await report({ model: "openai/gpt-5", account_quota: null });
  check("d3) 显式 null：列清空、盐不变", r3.status === 200 && column() === "<NULL>" && r3.body?.quota_salt === salt1, column());

  const set = await report({ model: "openai/gpt-5", account_quota: quota() });
  const r4a = await report({
    model: "openai/gpt-5",
    account_quota: quota({ windows: [{ kind: "5h", used_percent: 999, status: "ok", observed_at: "2026-12-01T03:00:00Z" }] }),
  });
  const afterBadWindow = column();
  check(
    "d4a) 坏窗口（used_percent=999）：心跳 ok、该窗被丢弃（不写成 ok）、盐不变",
    set.status === 200 && r4a.status === 200 && r4a.body?.ok === true && r4a.body?.quota_salt === salt1
      && (() => { try { const j = JSON.parse(afterBadWindow); return Array.isArray(j.windows) && j.windows.length === 0; } catch { return false; } })(),
    `status=${r4a.status} windows=${afterBadWindow.slice(0, 40)}…`,
  );
  const beforeBadFrame = column();
  const r4b = await report({ model: "openai/gpt-5", account_quota: "not-an-object" });
  check(
    "d4b) 坏帧（字符串）：心跳 ok、旧值不动、盐不变",
    r4b.status === 200 && r4b.body?.ok === true && r4b.body?.quota_salt === salt1 && column() === beforeBadFrame,
    `status=${r4b.status} unchanged=${column() === beforeBadFrame}`,
  );
  await hub.stop();

  // ── e) 并发首次生成盐（5 个新网络，每个 20 进程）------------------
  await saltScenario("anet_quota_b_test", 29216);

  // ── f) 回滚：老代码连已加列的库、心跳正常；再用新代码写一次 ----------
  const keepRow = sql("anet_quota_b_test", `SELECT COALESCE(account_quota,'<NULL>') FROM nodes WHERE node_id='${nodeId}'`);
  check("f) 回滚前新列里有数据（不是 <NULL>）", keepRow !== "<NULL>", `len=${keepRow.length}`);
  const rollback = await startHub(OLD_DIR, "anet_quota_b_test", OLD_PORT, "rollback");
  check("f) 老代码连已加列的库启动 ok", true);
  const hb = await mcp(`http://127.0.0.1:${OLD_PORT}`, nodeToken, "report_status", {
    resume_id: `r_${alias}`, alias, status: "idle", env_transport: "loopback", node_id: nodeId,
    config_snapshot: { model: "openai/gpt-5" },
  });
  check("f) 老代码心跳（report_status）ok", hb.status === 200 && hb.body?.ok === true, `status=${hb.status}`);
  await rollback.stop();
  check("f) 回滚后新列数据未被破坏", sql("anet_quota_b_test", `SELECT COALESCE(account_quota,'<NULL>') FROM nodes WHERE node_id='${nodeId}'`) === keepRow);
  check("f) 回滚后列还在", hasColumn("anet_quota_b_test", "nodes", "account_quota"));

  const back = await startHub(NEW_DIR, "anet_quota_b_test", NEW_PORT, "back-to-new");
  const r5 = await mcp(`http://127.0.0.1:${NEW_PORT}`, nodeToken, "report_status", {
    resume_id: `r_${alias}`, alias, status: "idle", env_transport: "loopback", node_id: nodeId,
    config_snapshot: { model: "openai/gpt-5", account_quota: quota({ account_masked: "z***@example.invalid" }) },
  });
  check(
    "f) 回滚后再用新代码启动，写入仍正常",
    r5.status === 200 && r5.body?.ok === true && column().includes("z***@example.invalid"),
    `status=${r5.status} col=${column().slice(0, 40)}…`,
  );
  await back.stop();

  if (failures > 0) {
    console.log(`RESULT FAIL test5910 ${failures} failure(s)`);
    process.exit(1);
  }
  console.log("RESULT PASS test5910 (a–f)");
}

await main();
