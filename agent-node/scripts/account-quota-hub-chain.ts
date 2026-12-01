// #5910 临时 Hub 真进程链：真 Hub（server/src）+ 真 agent-node（dist/cli.js）+ 假 Claude SDK。
// 断言：
//   1. Hub 落库的 nodes.account_quota：provider/window/masked/fingerprint 与假 SDK 一致；
//   2. 双网络：各自 networks.quota_salt 不同，同一账号在两个网络里的 fingerprint 不同；
//   3. Dashboard 读口 /api/nodes（owner 令牌）返回同样的字段（fingerprint 打码后才打印）。
// 只在本机 127.0.0.1 + 临时库 + 白名单 env 下跑；不碰生产。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, ".."); // agent-node/
const REPO = join(ROOT, "..");
const SALT_RE = /^[0-9a-f]{64}$/;
const FAILS: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) FAILS.push(name);
}

function childEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["PATH", "TMPDIR", "LANG", "LC_ALL"]) if (process.env[k]) env[k] = process.env[k];
  env.HOME = home;
  env.TMPDIR = env.TMPDIR || join(home, "tmp");
  return { ...env, ...extra };
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (p ? resolve(p) : reject(new Error("no port"))));
    });
    srv.on("error", reject);
  });
}

async function api(base: string, token: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body: json };
}


async function postTaskWhenRoutable(base: string, token: string, net: string, alias: string): Promise<any> {
  const end = Date.now() + 45_000;
  let last: any = null;
  while (Date.now() < end) {
    last = await api(base, token, "POST", "/api/task", { alias, task: "say hi", priority: "normal", network_id: net });
    if (last.status === 200 && last.body?.message_id) return last;
    await Bun.sleep(500);
  }
  return last;
}

async function waitFor(fn: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await Bun.sleep(300);
  }
  return false;
}

async function main() {
  if (!existsSync(join(ROOT, "dist", "cli.js"))) {
    const b = spawnSync("bun", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
    if (b.status !== 0) throw new Error("bun run build failed");
  }
  const WORK = mkdtempSync(join(tmpdir(), "aq-hub-chain-"));
  const HOME = join(WORK, "home");
  const HOME2 = join(WORK, "home2");
  for (const d of [HOME, HOME2, join(WORK, "uploads"), join(WORK, "db")]) mkdirSync(d, { recursive: true });
  // 每个节点独立的应用目录（cli 的实例锁在 cwd 下的 agent-node.lock）。
  const prepareApp = (dir: string) => {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    cpSync(join(ROOT, "dist", "cli.js"), join(dir, "cli.js"));
    for (const entry of readdirSync(join(ROOT, "node_modules"))) {
      if (entry === "@anthropic-ai") continue;
      try { symlinkSync(join(ROOT, "node_modules", entry), join(dir, "node_modules", entry)); } catch {}
    }
    const antDir = join(dir, "node_modules", "@anthropic-ai");
    mkdirSync(antDir, { recursive: true });
    cpSync(join(ROOT, "scripts", "account-quota-chain-sdk"), join(antDir, "claude-agent-sdk"), { recursive: true });
    const realAnt = join(ROOT, "node_modules", "@anthropic-ai");
    for (const entry of readdirSync(realAnt)) {
      if (entry === "claude-agent-sdk") continue;
      try { symlinkSync(join(realAnt, entry), join(antDir, entry)); } catch {}
    }
    return dir;
  };
  const APP_A = prepareApp(join(WORK, "app-a"));
  const APP_B = prepareApp(join(WORK, "app-b"));

  const port = await freePort();
  const hubBase = `http://127.0.0.1:${port}`;
  const hubLog = join(WORK, "hub.log");
  const hub = spawn("bun", ["src/index.ts"], {
    cwd: join(REPO, "server"),
    env: {
      ...childEnv(join(WORK, "hub-home")),
      PORT: String(port),
      HOST: "127.0.0.1",
      COMMHUB_DB: join(WORK, "db", "hub.db"),
      COMMHUB_UPLOADS_DIR: join(WORK, "uploads"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let hubLogText = "";
  let nodeALog = "";
  let nodeBLog = "";
  hub.stdout.on("data", (b) => { hubLogText += String(b); });
  hub.stderr.on("data", (b) => { hubLogText += String(b); });

  const stop = async (p: ChildProcess) => { try { p.kill("SIGTERM"); } catch {} await Bun.sleep(400); try { p.kill("SIGKILL"); } catch {} };

  try {
    const up = await waitFor(async () => {
      try { return (await fetch(`${hubBase}/health`)).ok; } catch { return false; }
    }, 60_000);
    check("真 Hub 启动 (/health)", up);
    if (!up) { console.log(hubLogText.slice(-1500)); throw new Error("hub not up"); }

    const regA = await api(hubBase, null, "POST", "/api/auth/register", { username: `chainA_${Date.now()}`, password: "ChainA_Passw0rd!7" });
    const tokenA = regA.body?.token as string;
    const netA = regA.body?.network_id as string;
    check("网络 A 注册 ok", regA.status === 200 && !!tokenA && !!netA, `status=${regA.status}`);

    const aliasA = `hub-chain-a-${Date.now()}`;
    const nodeIdA = `n_hub_a_${Date.now()}`;
    const mintA = await api(hubBase, tokenA, "POST", "/api/auth/node-token", { network_id: netA, node_name: aliasA, node_id: nodeIdA });
    const ntA = mintA.body?.token as string;
    check("网络 A 节点令牌 ok", mintA.status === 200 && !!ntA, `status=${mintA.status}`);

    const launch = (appDir: string, home: string, token: string, net: string, alias: string, cfgPath: string, nodeId: string) => {
      writeFileSync(cfgPath, JSON.stringify({ runtime: "claude-agent-sdk", model: "claude-sonnet-4-6", hub: hubBase, token, network_id: net, node_id: nodeId, flags: { dangerouslySkipPermissions: true } }));
      const p = spawn("node", ["cli.js", "--alias", alias, "--config", cfgPath], {
        cwd: appDir,
        env: childEnv(home, {
          COMMHUB_URL: hubBase, COMMHUB_TOKEN: token, ANET_NETWORK_ID: net, MODEL: "claude-sonnet-4-6",
          ANET_STATUS_HEARTBEAT_MS: "700", ANET_STATUS_HEARTBEAT_JITTER_MS: "0",
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      p.stdout.on("data", (b) => { log += String(b); });
      p.stderr.on("data", (b) => { log += String(b); });
      return { p, log: () => log };
    };

    const cfgA = join(WORK, "config-a.json");
    const nodeA = launch(APP_A, HOME, ntA!, netA, aliasA, cfgA, nodeIdA);
    await Bun.sleep(2_000);
    check("节点 A 进程没有立刻退出", nodeA.p.exitCode === null, `exit=${nodeA.p.exitCode} log=${nodeA.log().split("\n").filter(Boolean).slice(0, 3).join(" | ").slice(0, 300)}`);
    nodeALog = nodeA.log();
    try {
      // 等节点出现在 /api/nodes
      const seen = await waitFor(async () => {
        const r = await api(hubBase, tokenA, "GET", `/api/nodes?network_id=${netA}`);
        return (r.body?.nodes ?? []).some((n: any) => n.alias === aliasA);
      }, 45_000);
      check("节点 A 报到并出现在 /api/nodes", seen);
      if (!seen) {
        console.log("---- A log (live) ----");
        console.log(nodeA.log().split("\n").filter(Boolean).slice(-20).join("\n"));
      }

      const taskA = await postTaskWhenRoutable(hubBase, tokenA, netA, aliasA);
      check("任务 A 派发成功", taskA.status === 200 && !!taskA.body?.message_id, `status=${taskA.status} body=${JSON.stringify(taskA.body).slice(0, 160)}`);
      const quotaOk = await waitFor(async () => {
        const r = await api(hubBase, tokenA, "GET", `/api/nodes?network_id=${netA}`);
        const row = (r.body?.nodes ?? []).find((n: any) => n.alias === aliasA);
        return !!row?.account_quota?.windows?.length;
      }, 60_000);
      check("Hub 落库 account_quota 有窗口", quotaOk);
      if (!quotaOk) {
        const r = await api(hubBase, tokenA, "GET", `/api/nodes?network_id=${netA}`);
        const row = (r.body?.nodes ?? []).find((n: any) => n.alias === aliasA);
        console.log("A row keys:", Object.keys(row ?? {}).join(","));
        console.log("A row raw:", JSON.stringify(row ?? null).slice(0, 900));
        try {
          const { Database } = await import("bun:sqlite");
          const db = new Database(join(WORK, "db", "hub.db"));
          const dbRow: any = db.query("SELECT alias,updated_at,account_quota,substr(config_snapshot,1,200) AS snap FROM nodes WHERE alias = ?1").get(aliasA);
          console.log("DB row:", JSON.stringify({ ...dbRow, account_quota: dbRow?.account_quota ? "SET" : null }).slice(0, 700));
        } catch (e: any) { console.log("DB read failed:", String(e?.message ?? e)); }
        console.log("---- A log (quota missing) ----");
        console.log(nodeA.log().split("\n").filter(Boolean).slice(-20).join("\n"));
      }

      const fpOk = await waitFor(async () => {
        const r = await api(hubBase, tokenA, "GET", `/api/nodes?network_id=${netA}`);
        const row = (r.body?.nodes ?? []).find((n: any) => n.alias === aliasA);
        return /^[0-9a-f]{16}$/.test(String(row?.account_quota?.account_fingerprint ?? ""));
      }, 20_000);
      check("指纹随后补上（AccountInfo 晚到）", fpOk);
      const rA = await api(hubBase, tokenA, "GET", `/api/nodes?network_id=${netA}`);
      const rowA = (rA.body?.nodes ?? []).find((n: any) => n.alias === aliasA);
      const qA = rowA?.account_quota;
      check("落库字段：provider=claude / 5h 60% / masked / fingerprint",
        qA?.provider === "claude" && qA?.windows?.[0]?.used_percent === 60
          && typeof qA?.account_masked === "string" && /^[0-9a-f]{16}$/.test(String(qA?.account_fingerprint ?? "")),
        `provider=${qA?.provider} pct=${qA?.windows?.[0]?.used_percent}`);

      // 网络 B：同一台机器上的同账号（假 SDK 的 email 相同），盐不同 ⇒ 指纹不同
      const regB = await api(hubBase, null, "POST", "/api/auth/register", { username: `chainB_${Date.now()}`, password: "ChainB_Passw0rd!7" });
      const tokenB = regB.body?.token as string;
      const netB = regB.body?.network_id as string;
      const aliasB = `hub-chain-b-${Date.now()}`;
      const nodeIdB = `n_hub_b_${Date.now()}`;
      const mintB = await api(hubBase, tokenB, "POST", "/api/auth/node-token", { network_id: netB, node_name: aliasB, node_id: nodeIdB });
      const ntB = mintB.body?.token as string;
      check("网络 B 注册 + 节点令牌 ok", regB.status === 200 && mintB.status === 200 && !!ntB);

      const cfgB = join(WORK, "config-b.json");
      const nodeB = launch(APP_B, HOME2, ntB!, netB, aliasB, cfgB, nodeIdB);
      await Bun.sleep(2_000);
      check("节点 B 进程没有立刻退出", nodeB.p.exitCode === null, `exit=${nodeB.p.exitCode} log=${nodeB.log().split("\n").filter(Boolean).slice(0, 3).join(" | ").slice(0, 300)}`);
      nodeBLog = nodeB.log();
      try {
        const seenB = await waitFor(async () => {
          const r = await api(hubBase, tokenB, "GET", `/api/nodes?network_id=${netB}`);
          return (r.body?.nodes ?? []).some((n: any) => n.alias === aliasB);
        }, 45_000);
        check("节点 B 报到", seenB);
        const taskB = await postTaskWhenRoutable(hubBase, tokenB, netB, aliasB);
        check("任务 B 派发成功", taskB.status === 200 && !!taskB.body?.message_id, `status=${taskB.status}`);
        if (taskB.status !== 200) {
          console.log("---- B log (task 404) ----");
          console.log(nodeB.log().split("\n").filter(Boolean).slice(-20).join("\n"));
        }
        const bOk = await waitFor(async () => {
          const r = await api(hubBase, tokenB, "GET", `/api/nodes?network_id=${netB}`);
          const row = (r.body?.nodes ?? []).find((n: any) => n.alias === aliasB);
          return !!row?.account_quota?.account_fingerprint;
        }, 60_000);
        check("网络 B 落库 account_quota", bOk);
        const rB = await api(hubBase, tokenB, "GET", `/api/nodes?network_id=${netB}`);
        const qB = (rB.body?.nodes ?? []).find((n: any) => n.alias === aliasB)?.account_quota;
        check("双网络指纹不同（盐按网络隔离）",
          !!qA?.account_fingerprint && !!qB?.account_fingerprint && qA.account_fingerprint !== qB.account_fingerprint,
          `A=${String(qA?.account_fingerprint).slice(0, 4)}… B=${String(qB?.account_fingerprint).slice(0, 4)}…`);

        // 给 Dashboard/App 用的真实返回 JSON（打码后打印）
        const masked = {
          provider: qA?.provider,
          login_state: qA?.login_state,
          account_masked: qA?.account_masked,
          account_fingerprint: `sha256:${String(qA?.account_fingerprint).slice(0, 4)}…(masked)`,
          windows: (qA?.windows ?? []).map((w: any) => ({ kind: w.kind, used_percent: w.used_percent, status: w.status, resets_at: w.resets_at, observed_at: w.observed_at })),
          source: qA?.source,
          observed_at: qA?.observed_at,
        };
        console.log("DASHBOARD_FIELDS_JSON " + JSON.stringify(masked));
      } finally {
        nodeBLog = nodeB.log();
        await stop(nodeB.p);
      }
    } finally {
      nodeALog = nodeA.log();
      await stop(nodeA.p);
    }
  } finally {
    await stop(hub);
    writeFileSync(hubLog, hubLogText);
    if (FAILS.length) {
      console.log("---- node A log tail ----");
      console.log((nodeALog || "").split("\n").filter(Boolean).slice(-15).join("\n"));
      console.log("---- node B log tail ----");
      console.log((nodeBLog || "").split("\n").filter(Boolean).slice(-15).join("\n"));
      console.log("---- hub.log tail ----");
      console.log(hubLogText.split("\n").filter(Boolean).slice(-20).join("\n"));
    }
  }

  rmSync(WORK, { recursive: true, force: true });
  if (FAILS.length) { console.log(`RESULT FAIL ${FAILS.length}`); process.exit(1); }
  console.log("RESULT PASS account-quota-hub-chain");
}
await main();
