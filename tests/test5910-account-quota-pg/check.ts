// #5910 PR1 —— 真 PostgreSQL 上的启动 / 迁移 / 写入 / 并发盐 / 回滚验收（负责人 2026-12-01 指定 a–f）。
//
// 约定：本文件只通过 HTTP 与 psql 读结果；不碰生产库、不读任何登录文件。
// 由 run.sh 起一个临时 PostgreSQL（127.0.0.1、随机密码、临时 HOME）并创建空库。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  TEST5910_PG_PORT: PG_PORT,
  TEST5910_PG_USER: PG_USER,
  TEST5910_PG_URL_BASE: PG_URL_BASE,
  TEST5910_PSQL: PSQL,
  TEST5910_NEW_DIR: NEW_DIR,
  TEST5910_OLD_DIR: OLD_DIR,
} = process.env as Record<string, string>;

const SALT_ONLY = process.argv.includes("--salt-only");
const MUTATED = process.argv.includes("--mutated");
const SALT_DB = MUTATED ? "aq_saltmut_test" : "aq_salt_test";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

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

// ── e) 并发首次生成盐：20 个独立进程（各一条连接）× 5 轮 -----------------
// 只调用 product 代码里的 ensureNetworkQuotaSaltWith；不导入 db.ts，避免每个进程重跑建表 DDL。
function openSaltProber(db: string, net: string): Promise<string[]> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env.NODE_ENV;
  delete env.COMMHUB_TEST_PG_URL;
  env.HOME = mkdtempSync(join(tmpdir(), "aq-salt-"));
  env.AQ_DB = db;
  env.AQ_NET = net;
  env.AQ_ITER = "5";
  return new Promise((resolve, reject) => {
    const p = spawn("bun", [join(import.meta.dir, "salt-prober.ts")], { cwd: NEW_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout!.on("data", (b) => { out += String(b); });
    p.stderr!.on("data", (b) => { err += String(b); });
    p.on("close", (code) => {
      if (code !== 0) { reject(new Error(`prober exit=${code}: ${err.split("\n").filter(Boolean).slice(-4).join(" | ")}`)); return; }
      try {
        const values = JSON.parse(out.trim().split("\n").filter(Boolean).at(-1)!).values as string[];
        if (values.some((v) => v === null) && err.trim()) console.log(`prober stderr: ${err.split("\n").filter(Boolean).slice(-4).join(" | ")}`);
        resolve(values);
      } catch (e) { reject(e); }
    });
  });
}

async function saltScenario(db: string, migratePort: number) {
  // 1) 先用 hub 把库迁好（并发进程不再各自建表）
  const migrate = await startHub(NEW_DIR, db, migratePort, "salt-migrate");
  await migrate.stop();

  // 2) 新建网络（此时 quota_salt 为 NULL，保证是首次生成）
  const net = `net_salt_${stamp}_${Math.random().toString(36).slice(2, 8)}`;
  sql(db, `INSERT INTO networks(network_id,network_name,owner_id) VALUES('${net}','salt-net','u_salt')`);

  // 3) 20 个进程同时开跑
  const results = await Promise.all(Array.from({ length: 20 }, () => openSaltProber(db, net)));
  const values = results.flat();
  const distinct = new Set(values);
  const fromDb = sql(db, `SELECT quota_salt FROM networks WHERE network_id='${net}'`).trim();
  check("e) 20 个进程 × 5 轮读到同一个盐", distinct.size === 1 && values[0] !== null, `distinct=${distinct.size} samples=${values.length} values=${[...distinct].slice(0, 3).map((v) => String(v).slice(0, 8)).join(",")}`);
  check("e) 库里的盐就是这个值", !!values[0] && fromDb === values[0], `db=${fromDb.slice(0, 12)}…`);
  check("e) 盐是 64 位小写 hex", /^[0-9a-f]{64}$/.test(fromDb), fromDb ? `${fromDb.length} chars` : "missing");
}

async function main() {
  // 盐专用模式（正常 / 变异）——只需要一条 network 行。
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
  const fresh = await startHub(NEW_DIR, "aq_a_test", NEW_PORT, "fresh");
  check("a) 空库：hub /health ok", true);
  check("a) 空库启动后 nodes.account_quota 存在", hasColumn("aq_a_test", "nodes", "account_quota"));
  check("a) 空库启动后 networks.quota_salt 存在", hasColumn("aq_a_test", "networks", "quota_salt"));
  await fresh.stop();

  // ── b) 老库（main）建库 → 新代码加列，老数据不变 -------------------
  const old = await startHub(OLD_DIR, "aq_b_test", OLD_PORT, "old");
  check("b) 老代码（main）在空库上启动 ok", true);
  await old.stop();
  check("b) 老库此时没有 account_quota 列（证明是 PR 之前的形态）", !hasColumn("aq_b_test", "nodes", "account_quota"));
  sql("aq_b_test", `INSERT INTO networks(network_id,network_name,owner_id) VALUES('net_old','old-net','u_old')`);
  sql("aq_b_test", `INSERT INTO nodes(node_id,node_name,network_id,alias,created_at,updated_at) VALUES('n_old','old-node','net_old','old-alias',now(),now())`);
  const beforeRow = sql("aq_b_test", `SELECT node_name||'/'||alias FROM nodes WHERE node_id='n_old'`);

  const migrated = await startHub(NEW_DIR, "aq_b_test", NEW_PORT, "migrate");
  check("b) 新代码在老库上启动 ok（加列）", true);
  check("b) 加列后 nodes.account_quota 存在", hasColumn("aq_b_test", "nodes", "account_quota"));
  check("b) 加列后 networks.quota_salt 存在", hasColumn("aq_b_test", "networks", "quota_salt"));
  check("b) 老网络行还在", sql("aq_b_test", `SELECT network_name FROM networks WHERE network_id='net_old'`) === "old-net");
  check("b) 老节点行没变", sql("aq_b_test", `SELECT node_name||'/'||alias FROM nodes WHERE node_id='n_old'`) === beforeRow, beforeRow);
  await migrated.stop();

  // ── c) 再启动一次不报错 -------------------------------------------
  const again = await startHub(NEW_DIR, "aq_b_test", NEW_PORT, "restart");
  check("c) 已加列的库再启动一次 ok", true);
  await again.stop();

  // ── d) 四种写入（真 HTTP report_status）---------------------------
  const hub = await startHub(NEW_DIR, "aq_b_test", NEW_PORT, "writes");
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
  const column = () => sql("aq_b_test", `SELECT COALESCE(account_quota,'<NULL>') FROM nodes WHERE node_id='${nodeId}'`);
  const snapshotRaw = () => sql("aq_b_test", `SELECT COALESCE(config_snapshot,'') FROM nodes WHERE node_id='${nodeId}'`);

  const r1 = await report({ model: "openai/gpt-5", account_quota: quota() });
  check("d1) 有值：report_status ok 且列写入", r1.status === 200 && r1.body?.ok === true && column() !== "<NULL>", `status=${r1.status}`);
  const after1 = column();
  check("d1) 列里含脱敏账号、不含明文指纹以外字段？(JSON 可解析)", (() => { try { return JSON.parse(after1).account_masked === "q***@example.invalid"; } catch { return false; } })());
  check("d1) config_snapshot 里没有 account_quota", !snapshotRaw().includes("account_quota"));

  const r2 = await report({ model: "openai/gpt-5" });
  check("d2) 缺键：列不变", r2.status === 200 && column() === after1);

  const r3 = await report({ model: "openai/gpt-5", account_quota: null });
  check("d3) 显式 null：列清空", r3.status === 200 && column() === "<NULL>", column());

  const set = await report({ model: "openai/gpt-5", account_quota: quota() });
  const r4a = await report({
    model: "openai/gpt-5",
    account_quota: quota({ windows: [{ kind: "5h", used_percent: 999, status: "ok", observed_at: "2026-12-01T03:00:00Z" }] }),
  });
  const afterBadWindow = column();
  check(
    "d4a) 坏窗口（used_percent=999）：心跳 ok、该窗被丢弃（不写成 ok）",
    set.status === 200 && r4a.status === 200 && r4a.body?.ok === true
      && (() => { try { const j = JSON.parse(afterBadWindow); return Array.isArray(j.windows) && j.windows.length === 0; } catch { return false; } })(),
    `status=${r4a.status} col=${afterBadWindow.slice(0, 60)}…`,
  );
  const beforeBadFrame = column();
  const r4b = await report({ model: "openai/gpt-5", account_quota: "not-an-object" });
  check(
    "d4b) 坏帧（字符串）：心跳 ok、旧值不动",
    r4b.status === 200 && r4b.body?.ok === true && column() === beforeBadFrame,
    `status=${r4b.status} unchanged=${column() === beforeBadFrame}`,
  );
  await hub.stop();

  // ── e) 并发首次生成盐（新网络，保证是首次）------------------------
  await saltScenario("aq_b_test", 29216);

  // ── f) 回滚：老代码连已加列的库、心跳正常 --------------------------
  const keepRow = sql("aq_b_test", `SELECT COALESCE(account_quota,'<NULL>') FROM nodes WHERE node_id='${nodeId}'`);
  const rollback = await startHub(OLD_DIR, "aq_b_test", OLD_PORT, "rollback");
  check("f) 老代码连已加列的库启动 ok", true);
  const hb = await mcp(`http://127.0.0.1:${OLD_PORT}`, nodeToken, "report_status", {
    resume_id: `r_${alias}`, alias, status: "idle", env_transport: "loopback", node_id: nodeId,
    config_snapshot: { model: "openai/gpt-5" },
  });
  check("f) 老代码心跳（report_status）ok", hb.status === 200 && hb.body?.ok === true, `status=${hb.status}`);
  await rollback.stop();
  check("f) 回滚后新列数据未被破坏", sql("aq_b_test", `SELECT COALESCE(account_quota,'<NULL>') FROM nodes WHERE node_id='${nodeId}'`) === keepRow);
  check("f) 回滚后列还在", hasColumn("aq_b_test", "nodes", "account_quota"));

  if (failures > 0) {
    console.log(`RESULT FAIL test5910 ${failures} failure(s)`);
    process.exit(1);
  }
  console.log("RESULT PASS test5910 (a–f)");
}

await main();
