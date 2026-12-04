// #5910 Node 半整链：真 agent-node 进程（dist/cli.js，用 node 跑）+ 假 Hub + 假 Claude SDK。
// 断言假 Hub 收到的 report_status：
//   第一段：首次带快照的上报是 null → 之后完整窗口 → 再之后带指纹（按 reports 下标）；
//   第二段（accountInfo 永不返回）：本轮照常结束、进程仍活着且后续心跳继续，SIGTERM 后 2s 内退出。
// 结束对 HOME 与全部日志搜盐 / email 原文，0 命中；扫描器自带自检。
// 子进程只带白名单 env，不继承本机真节点/生产凭据。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SALT = "d".repeat(64);
const EMAIL = "chain@example.com";
const FAILS: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) FAILS.push(name);
}

/** 子进程只允许这几个环境变量（本机跑也不会带上真节点/生产凭据）。 */
function childEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ["PATH", "TMPDIR", "LANG", "LC_ALL"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  env.HOME = home;
  env.TMPDIR = env.TMPDIR || join(home, "tmp");
  return { ...env, ...extra };
}

/** 递归扫描：返回命中数与读不了的文件数（读不了必须算失败，不能吞）。 */
function scan(roots: string[], needle: string): { hits: number; errors: number } {
  let hits = 0;
  let errors = 0;
  const walkFile = (p: string) => {
    let text: string;
    try { text = readFileSync(p, "utf8"); } catch { errors++; return; }
    if (text.includes(needle)) hits++;
  };
  const walk = (p: string) => {
    let st;
    try { st = statSync(p); } catch { errors++; return; }
    if (st.isFile()) { walkFile(p); return; }
    let entries;
    try { entries = readdirSync(p, { withFileTypes: true }); } catch { errors++; return; }
    for (const e of entries) {
      const full = join(p, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!e.isFile()) continue;
      walkFile(full);
    }
  };
  for (const r of roots) walk(r); // 不存在的 root 也要算 errors（walk 会 catch 到）
  return { hits, errors };
}

function waitExit(proc: ChildProcess, ms: number): Promise<boolean> {
  if (proc.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    proc.once("exit", () => { clearTimeout(t); resolve(true); });
  });
}

async function main() {
  if (!existsSync(join(ROOT, "dist", "cli.js"))) {
    const b = spawnSync("bun", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
    if (b.status !== 0) throw new Error("bun run build failed");
  }

  const WORK = mkdtempSync(join(tmpdir(), "aq-chain-"));
  const HOME = join(WORK, "home");
  const HOME2 = join(WORK, "home2");
  const APP = join(WORK, "app");
  mkdirSync(HOME, { recursive: true });
  mkdirSync(HOME2, { recursive: true });
  mkdirSync(join(WORK, "home3"), { recursive: true });
  mkdirSync(join(APP, "node_modules"), { recursive: true });
  cpSync(join(ROOT, "dist", "cli.js"), join(APP, "cli.js"));
  for (const entry of readdirSync(join(ROOT, "node_modules"))) {
    if (entry === "@anthropic-ai") continue;
    try { symlinkSync(join(ROOT, "node_modules", entry), join(APP, "node_modules", entry)); } catch {}
  }
  const antDir = join(APP, "node_modules", "@anthropic-ai");
  mkdirSync(antDir, { recursive: true });
  cpSync(join(ROOT, "scripts", "account-quota-chain-sdk"), join(antDir, "claude-agent-sdk"), { recursive: true });
  const realAnt = join(ROOT, "node_modules", "@anthropic-ai");
  for (const entry of readdirSync(realAnt)) {
    if (entry === "claude-agent-sdk") continue;
    try { symlinkSync(join(realAnt, entry), join(antDir, entry)); } catch {}
  }

  const reports: any[] = [];
  let taskDelivered = false;
  let replyAt = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body: any = await req.json().catch(() => ({}));
      const name = body?.params?.name;
      const args = body?.params?.arguments ?? {};
      const ok = (payload: unknown) => Response.json({ jsonrpc: "2.0", id: body?.id ?? 1, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
      if (name === "report_status") {
        reports.push(args);
        return ok({ ok: true, alias: args.alias, resume_id: args.resume_id, quota_salt: SALT });
      }
      if (name === "get_inbox") {
        if (!taskDelivered) {
          taskDelivered = true;
          return ok({ ok: true, messages: [{ id: "msg-1", type: "task", content: "say hi", task_id: "task-1", from: "admin", from_session: "human:admin", priority: "normal", created_at: new Date().toISOString() }] });
        }
        return ok({ ok: true, messages: [] });
      }
      if (name === "send_reply" || name === "send_peer_reply") {
        replyAt = Date.now();
        return ok({ ok: true });
      }
      if (name === "get_task") {
        return ok({ ok: true, task: { task_id: "task-1", status: "delivered", content: "say hi", from: "admin" } });
      }
      return ok({ ok: true });
    },
  });
  const hub = `http://127.0.0.1:${server.port}`;
  const cfg = join(WORK, "config.json");
  writeFileSync(cfg, JSON.stringify({
    runtime: "claude-agent-sdk", model: "claude-sonnet-4-6",
    hub, token: "ntok_chain_fixture", network_id: "net_chain_fixture",
    flags: { dangerouslySkipPermissions: true },
  }));

  const start = (home: string, extra: Record<string, string>) => {
    const proc = spawn("node", ["cli.js", "--alias", "chain-node", "--config", cfg], {
      cwd: APP,
      env: childEnv(home, {
        COMMHUB_URL: hub,
        COMMHUB_TOKEN: "ntok_chain_fixture",
        ANET_NETWORK_ID: "net_chain_fixture",
        MODEL: "claude-sonnet-4-6",
        ANET_STATUS_HEARTBEAT_MS: "700",
        ANET_STATUS_HEARTBEAT_JITTER_MS: "0",
        ...extra,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    proc.stdout.on("data", (b) => { log += String(b); });
    proc.stderr.on("data", (b) => { log += String(b); });
    return { proc, log: () => log };
  };

  // ── 第一段：正常 accountInfo ───────────────────────────────
  const first = start(HOME, {});
  const nodeLog = join(WORK, "node.log");
  let firstLog = "";
  try {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && replyAt === 0) await Bun.sleep(100);
    // 再等一轮心跳，确保窗口/指纹都上过报
    await Bun.sleep(1_600);
    const snaps = reports.filter((r) => r?.config_snapshot && "account_quota" in r.config_snapshot);
    const firstSnap = snaps[0];
    check("第一份带快照的上报是 account_quota: null", firstSnap?.config_snapshot?.account_quota === null, `snapshots=${snaps.length}`);
    const nullIdx = reports.indexOf(firstSnap);
    const firstWindowIdx = reports.findIndex((r) => Array.isArray(r?.config_snapshot?.account_quota?.windows) && r.config_snapshot.account_quota.windows.length > 0);
    const firstFpIdx = reports.findIndex((r) => /^[0-9a-f]{16}$/.test(String(r?.config_snapshot?.account_quota?.account_fingerprint ?? "")));
    check("顺序：null → 窗口 → 指纹（同一条上报可以有窗口+指纹）", nullIdx >= 0 && firstWindowIdx > nullIdx && firstFpIdx >= firstWindowIdx, `null@${nullIdx} window@${firstWindowIdx} fp@${firstFpIdx}`);
    const windowsOk = firstWindowIdx >= 0 && reports[firstWindowIdx].config_snapshot.account_quota.windows.some((w: any) => w.used_percent === 60);
    check("事件后心跳带完整窗口（5h 60%）", windowsOk);
    check("本轮结束时有回复", replyAt > 0);
  } finally {
    first.proc.kill("SIGTERM");
    await waitExit(first.proc, 5_000);
    if (first.proc.exitCode === null) first.proc.kill("SIGKILL");
    writeFileSync(nodeLog, first.log());
    firstLog = first.log();
  }

  // ── 第二段：accountInfo 永不返回 ────────────────────────────
  reports.length = 0;
  taskDelivered = false;
  replyAt = 0;
  const t0 = Date.now();
  const slow = start(HOME2, { AQ_CHAIN_ACCOUNT_INFO: "never" });
  const slowLogPath = join(WORK, "node2.log");
  let slowLog = "";
  try {
    const until = Date.now() + 30_000;
    while (Date.now() < until && replyAt === 0) await Bun.sleep(100);
    const turnMs = Date.now() - t0;
    check("accountInfo 永不返回时本轮仍按时结束", replyAt > 0 && turnMs < 20_000, `elapsed=${turnMs}ms`);

    // 本轮结束后进程还活着、心跳还在来
    const reportsAtTurnEnd = reports.length;
    await Bun.sleep(2_500);
    const alive = slow.proc.exitCode === null && !slow.proc.killed;
    check("本轮结束后进程仍活着，且又收到 ≥2 次心跳", alive && reports.length - reportsAtTurnEnd >= 2, `reports ${reportsAtTurnEnd}→${reports.length}`);

    // SIGTERM 后 2s 内退出（只证明能正常退出，验不到 unref）
    const termAt = Date.now();
    slow.proc.kill("SIGTERM");
    const exited = await waitExit(slow.proc, 2_000);
    const exitMs = Date.now() - termAt;
    check("SIGTERM 后 2s 内退出", exited && exitMs < 2_000, `exit=${exitMs}ms`);
    if (!exited) slow.proc.kill("SIGKILL");
  } finally {
    if (slow.proc.exitCode === null) slow.proc.kill("SIGKILL");
    writeFileSync(slowLogPath, slow.log());
    slowLog = slow.log();
  }

  // ── 第三段：accountInfo 发出后 1s 内 SIGTERM（验证 timer 不拖退出）──
  const early = start(join(WORK, "home3"), { AQ_CHAIN_ACCOUNT_INFO: "never" });
  try {
    await Bun.sleep(1_000);
    const termAt2 = Date.now();
    early.proc.kill("SIGTERM");
    const exited2 = await waitExit(early.proc, 2_000);
    const exitMs2 = Date.now() - termAt2;
    check("accountInfo 发出后 1s 内 SIGTERM，2s 内退出", exited2 && exitMs2 < 2_000, `exit=${exitMs2}ms`);
    if (!exited2) early.proc.kill("SIGKILL");
  } finally {
    if (early.proc.exitCode === null) early.proc.kill("SIGKILL");
    writeFileSync(join(WORK, "node3.log"), early.log());
  }

  // ── 泄漏扫描：自检 + 正式扫描 ───────────────────────────────
  const selfDir = join(HOME, "selfcheck");
  mkdirSync(selfDir, { recursive: true });
  const selfFile = join(selfDir, "leak-selfcheck.txt");
  writeFileSync(selfFile, `${SALT}\n${EMAIL}\n`);
  const selfSalt = scan([selfDir], SALT);
  const selfEmail = scan([selfDir], EMAIL);
  check("泄漏扫描自检：盐命中 1", selfSalt.hits === 1 && selfSalt.errors === 0, `hits=${selfSalt.hits} errors=${selfSalt.errors}`);
  check("泄漏扫描自检：email 命中 1", selfEmail.hits === 1 && selfEmail.errors === 0, `hits=${selfEmail.hits} errors=${selfEmail.errors}`);
  rmSync(selfDir, { recursive: true, force: true });

  const roots = [HOME, HOME2, nodeLog, slowLogPath];
  const saltScan = scan(roots, SALT);
  check("HOME 与日志里 0 命中盐（读失败也算红）", saltScan.hits === 0 && saltScan.errors === 0, `hits=${saltScan.hits} errors=${saltScan.errors}`);
  const emailScan = scan(roots, EMAIL);
  check("HOME 与日志里 0 命中 email 原文（读失败也算红）", emailScan.hits === 0 && emailScan.errors === 0, `hits=${emailScan.hits} errors=${emailScan.errors}`);

  // 失败时的日志尾部：先过同一扫描，含盐/邮箱就不打印。
  if (FAILS.length) {
    const unsafe = `${firstLog}\n${slowLog}`;
    if (unsafe.includes(SALT) || unsafe.includes(EMAIL)) {
      console.log("(node log tail withheld: contains salt/email)");
    } else {
      console.log("---- node2.log tail ----");
      console.log(slowLog.split("\n").filter(Boolean).slice(0, 25).join("\n"));
    }
  }

  server.stop(true);
  if (FAILS.length) { console.log(`RESULT FAIL ${FAILS.length}`); process.exit(1); }
  console.log("RESULT PASS account-quota-chain");
  rmSync(WORK, { recursive: true, force: true });
}
await main();
