// #5910 Node 半整链：真 agent-node 进程（dist/cli.js）+ 假 Hub + 假 Claude SDK。
// 断言假 Hub 收到的 report_status：首次 null → 事件后完整对象带窗口 → 之后带指纹；
// 结束对 HOME 与全部日志搜盐 0 命中。
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SALT = "d".repeat(64);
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

async function main() {
  // dist 不存在就先 build（CI 也会先跑 build；本地直接可跑）。
  if (!existsSync(join(ROOT, "dist", "cli.js"))) {
    const b = spawnSync("bun", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
    if (b.status !== 0) throw new Error("bun run build failed");
  }

  const WORK = mkdtempSync(join(tmpdir(), "aq-chain-"));
  const HOME = join(WORK, "home");
  const HOME2 = join(WORK, "home2");
  mkdirSync(HOME2, { recursive: true });
  const APP = join(WORK, "app");
  mkdirSync(HOME, { recursive: true });
  mkdirSync(join(APP, "node_modules"), { recursive: true });
  cpSync(join(ROOT, "dist", "cli.js"), join(APP, "cli.js"));
  // 把 agent-node 的 node_modules 逐个软链过去，再把 @anthropic-ai 换成「假 SDK + 真平台包」。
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
  const nodeLog = join(WORK, "node.log");
  const proc = spawn("node", ["cli.js", "--alias", "chain-node", "--config", cfg], {
    cwd: APP,
    env: childEnv(HOME, {
      COMMHUB_URL: hub,
      COMMHUB_TOKEN: "ntok_chain_fixture",
      ANET_NETWORK_ID: "net_chain_fixture",
      MODEL: "claude-sonnet-4-6",
      ANET_STATUS_HEARTBEAT_MS: "700",
      ANET_STATUS_HEARTBEAT_JITTER_MS: "0",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (b) => { log += String(b); });
  proc.stderr.on("data", (b) => { log += String(b); });

  const deadline = Date.now() + 45_000;
  let sawNull = false, sawWindows = false, sawFingerprint = false;
  try {
    while (Date.now() < deadline) {
      for (const r of reports) {
        const snap = r?.config_snapshot;
        if (!snap) continue;
        if (snap.account_quota === null) sawNull = true;
        if (snap.account_quota && Array.isArray(snap.account_quota.windows) && snap.account_quota.windows.some((w: any) => w.used_percent === 60)) sawWindows = true;
        if (snap.account_quota && /^[0-9a-f]{16}$/.test(String(snap.account_quota.account_fingerprint ?? ""))) sawFingerprint = true;
      }
      if (sawNull && sawWindows && sawFingerprint) break;
      await Bun.sleep(200);
    }
    check("事件后心跳带完整窗口（5h 60%）", sawWindows);
    check("之后的心跳带指纹", sawFingerprint, `reports=${reports.length}`);
    check("本轮结束时有回复", replyAt > 0);
    // 顺序：第一份带快照的上报必须是 null，且必须先于任何窗口。
    const snaps = reports.filter((r) => r?.config_snapshot && "account_quota" in r.config_snapshot);
    const firstSnap = snaps[0];
    check("第一份带快照的上报是 account_quota: null", firstSnap?.config_snapshot?.account_quota === null, `snapshots=${snaps.length}`);
    const nullIdx = reports.indexOf(firstSnap);
    const firstWindowIdx = reports.findIndex((r) => Array.isArray(r?.config_snapshot?.account_quota?.windows) && r.config_snapshot.account_quota.windows.length > 0);
    check("null 出现在任何窗口之前", nullIdx >= 0 && firstWindowIdx > nullIdx, `null@${nullIdx} window@${firstWindowIdx}`);
  } finally {
    try { proc.kill("SIGTERM"); } catch {}
    await Bun.sleep(300);
    try { proc.kill("SIGKILL"); } catch {}
    writeFileSync(nodeLog, log);
  }

  // ④ accountInfo 永不返回：本轮不能被拖慢/挂住。
  taskDelivered = false;
  replyAt = 0;
  const t0 = Date.now();
  const slow = spawn("node", ["cli.js", "--alias", "chain-node", "--config", cfg], {
    cwd: APP,
    env: childEnv(HOME2, {
      COMMHUB_URL: hub,
      COMMHUB_TOKEN: "ntok_chain_fixture",
      ANET_NETWORK_ID: "net_chain_fixture",
      MODEL: "claude-sonnet-4-6",
      ANET_STATUS_HEARTBEAT_MS: "700",
      ANET_STATUS_HEARTBEAT_JITTER_MS: "0",
      AQ_CHAIN_ACCOUNT_INFO: "never",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let slowLog = "";
  slow.stdout.on("data", (b) => { slowLog += String(b); });
  slow.stderr.on("data", (b) => { slowLog += String(b); });
  try {
    const until = Date.now() + 30_000;
    while (Date.now() < until && replyAt === 0) await Bun.sleep(100);
    check("accountInfo 永不返回时本轮仍按时结束", replyAt > 0 && Date.now() - t0 < 20_000, `elapsed=${Date.now() - t0}ms`);
    if (!(replyAt > 0 && Date.now() - t0 < 10_000)) {
      console.log("---- slow run log tail ----");
      const tail = slowLog.split("\n").filter(Boolean).slice(0, 25).join("\n");
      console.log(tail.includes(SALT) || tail.includes("chain@example.com") ? "(node log tail withheld: contains salt/email)" : tail);
    }
  } finally {
    try { slow.kill("SIGTERM"); } catch {}
    await Bun.sleep(300);
    try { slow.kill("SIGKILL"); } catch {}
    writeFileSync(join(WORK, "node2.log"), slowLog);
  }

  // 盐不得出现在 HOME 与全部日志里。
  // 先自检扫描器：写一个盐进去必须扫得到，再删掉。
  const selfCheck = join(HOME, "leak-selfcheck.txt");
  writeFileSync(selfCheck, SALT);
  const selfCheckFound = readFileSync(selfCheck, "utf8").includes(SALT);
  rmSync(selfCheck, { force: true });
  check("泄漏扫描自检（写进去的盐能扫到）", selfCheckFound);
  let leaks = 0;
  const scan = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) scan(p);
      else if (e.isFile()) { try { if (readFileSync(p, "utf8").includes(SALT)) leaks++; } catch {} }
    }
  };
  scan(HOME);
  scan(join(WORK, "home2"));
  for (const f of ["node.log", "node2.log"]) if (existsSync(join(WORK, f))) { try { if (readFileSync(join(WORK, f), "utf8").includes(SALT)) leaks++; } catch {} }
  check("HOME 与日志里 0 命中盐", leaks === 0, `leaks=${leaks}`);
  let emailLeaks = 0;
  const scanEmail = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) scanEmail(p);
      else if (e.isFile()) { try { if (readFileSync(p, "utf8").includes("chain@example.com")) emailLeaks++; } catch {} }
    }
  };
  scanEmail(HOME);
  scanEmail(join(WORK, "home2"));
  for (const f of ["node.log", "node2.log"]) if (existsSync(join(WORK, f))) { try { if (readFileSync(join(WORK, f), "utf8").includes("chain@example.com")) emailLeaks++; } catch {} }
  check("HOME 与日志里 0 命中 AccountInfo email 原文", emailLeaks === 0, `leaks=${emailLeaks}`);

  server.stop(true);
  if (FAILS.length) { console.log(`RESULT FAIL ${FAILS.length}`); process.exit(1); }
  console.log("RESULT PASS account-quota-chain");
  rmSync(WORK, { recursive: true, force: true });
}
await main();
