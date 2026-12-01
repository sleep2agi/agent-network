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

async function main() {
  // dist 不存在就先 build（CI 也会先跑 build；本地直接可跑）。
  if (!existsSync(join(ROOT, "dist", "cli.js"))) {
    const b = spawnSync("bun", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
    if (b.status !== 0) throw new Error("bun run build failed");
  }

  const WORK = mkdtempSync(join(tmpdir(), "aq-chain-"));
  const HOME = join(WORK, "home");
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
  const proc = spawn("bun", ["cli.js", "--alias", "chain-node", "--config", cfg], {
    cwd: APP,
    env: {
      ...process.env,
      HOME,
      COMMHUB_URL: hub,
      COMMHUB_TOKEN: "ntok_chain_fixture",
      ANET_NETWORK_ID: "net_chain_fixture",
      MODEL: "claude-sonnet-4-6",
      ANET_STATUS_HEARTBEAT_MS: "700",
      ANET_STATUS_HEARTBEAT_JITTER_MS: "0",
    },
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
    check("假 Hub 收到首次 null 快照", sawNull);
    check("事件后心跳带完整窗口（5h 60%）", sawWindows);
    if (!sawWindows) {
      console.log("---- last snapshots ----");
      for (const r of reports.slice(-3)) console.log(JSON.stringify(r.config_snapshot?.account_quota ?? "no-key").slice(0, 220));
      console.log("---- node log tail ----");
      console.log(log.split("\n").filter(Boolean).slice(-12).join("\n"));
    }
    check("之后的心跳带指纹", sawFingerprint, `reports=${reports.length}`);
  } finally {
    try { proc.kill("SIGTERM"); } catch {}
    await Bun.sleep(300);
    try { proc.kill("SIGKILL"); } catch {}
    server.stop(true);
    writeFileSync(nodeLog, log);
  }

  // 盐不得出现在 HOME 与全部日志里。
  let leaks = 0;
  const scan = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) scan(p);
      else if (e.isFile()) { try { if (readFileSync(p, "utf8").includes(SALT)) leaks++; } catch {} }
    }
  };
  scan(WORK);
  check("HOME 与日志里 0 命中盐", leaks === 0, `leaks=${leaks}`);

  if (FAILS.length) { console.log(`RESULT FAIL ${FAILS.length}`); process.exit(1); }
  console.log("RESULT PASS account-quota-chain");
  rmSync(WORK, { recursive: true, force: true });
}
await main();
