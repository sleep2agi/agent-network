import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "../..");
const hub = "http://127.0.0.1:9200";
const root = process.cwd();
const channel = join(root, "telegram");
const alias = "tg-bot";
const id = "n_test15tg";
const bot = crypto.randomUUID();
const bun = [process.execPath, "--no-install"];
const text = (file: string) => readFileSync(file, "utf8");
class AssertionFailure extends Error {}
class SetupError extends Error {}
function check(label: string, ok: boolean) {
  if (!ok) throw new AssertionFailure(label);
  console.log("PASS " + label);
}

async function api(route: string, user?: string, body?: object) {
  const response = await fetch(hub + route, {
    headers: { "Content-Type": "application/json", ...(user && { Authorization: "Bearer " + user }) },
    method: body ? "POST" : "GET", body: body && JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new SetupError("Hub request failed");
  return await response.json();
}

async function waitFor(stage: string, test: () => Promise<boolean>) {
  const end = Date.now() + 20_000;
  do {
    if (await test()) return;
    await Bun.sleep(100);
  } while (Date.now() < end);
  throw new SetupError("Timeout waiting for " + stage);
}

function start(name: string, args: string[], cwd: string, env: Record<string, string>) {
  const base = join(process.cwd(), name);
  return Bun.spawn(args, { cwd, env, stdout: Bun.file(base + ".log"), stderr: Bun.file(base + ".err") });
}

async function stop(child: ReturnType<typeof start>) {
  if (child.exitCode !== null || child.signalCode) throw new SetupError("Child exited early");
  child.kill("SIGTERM");
  try {
    await waitFor("shutdown", async () => child.exitCode !== null || !!child.signalCode);
  } catch (err) {
    child.kill("SIGKILL");
    await child.exited;
    throw err;
  }
  return await child.exited;
}

function update(n: number, sender: number, chat: number, message: string) {
  return {
    update_id: 1000 + n,
    message: {
      message_id: 10 + n, chat: { id: chat },
      from: { id: sender, username: sender === 999 ? "alloweduser" : "blockeduser" }, text: message,
    },
  };
}

// Keep the original private messages. The group case separates sender from destination.
const updates = [
  update(1, 111, 111, "blocked task"),
  update(2, 999, 999, "telegram task from mock"),
  update(3, 111, -777, "blocked group task"),
  update(4, 999, -777, "allowed group task"),
];
const replies: { chat_id: number; reply_to_message_id: number; text: string }[] = [];
const polls: string[] = [];
let identities = 0;
let unexpected = 0;
function telegram() {
  return Bun.serve({
    hostname: "127.0.0.1", port: 9443,
    tls: { key: Bun.file("../mock.key"), cert: Bun.file("../mock.crt") },
    async fetch(req) {
      const url = new URL(req.url);
      const route = req.method + " " + url.pathname;
      const ok = (result: unknown) => Response.json({ ok: true, result });
      if (route === "POST /bot" + bot + "/getMe") {
        identities++;
        return ok({ id: 42, username: "mockbot", first_name: "Mock Bot" });
      }
      if (route === "GET /bot" + bot + "/getUpdates" && url.searchParams.get("timeout") === "30") {
        const offset = url.searchParams.get("offset") ?? "";
        polls.push(offset);
        if (polls.length === 1) return ok(updates.filter(u => u.update_id >= Number(offset)));
        await Bun.sleep(50);
        return ok([]);
      }
      if (route === "POST /bot" + bot + "/sendMessage") {
        replies.push(await req.json());
        return ok({ message_id: 500 + replies.length });
      }
      if (route === "POST /bot" + bot + "/setMessageReaction") return ok(true);
      unexpected++;
      return new Response(null, { status: 404 });
    },
  });
}

function turns(): string[] {
  return existsSync("turns.jsonl") ? text("turns.jsonl").trim().split("\n").map(line => JSON.parse(line)) : [];
}

async function exercise() {
  await waitFor("Hub", async () => api("/health").then(r => r.ok === true, () => false));
  check("S1 Hub healthy", (await api("/health")).ok === true);
  const user = await api("/api/auth/register", undefined, {
    username: "telegramuser", password: "Aa1!" + crypto.randomUUID(),
  });
  const net = user.network_id;
  check("S2 user and network", user.ok === true && user.token?.startsWith("utok_") && net?.startsWith("net_"));
  const issued = await api("/api/auth/node-token", user.token, { network_id: net, node_id: id, node_name: alias });
  check("S2 bound node identity", issued.node_id === id && issued.token?.startsWith("ntok_"));
  const status = async () => {
    const result = await api("/api/status?network_id=" + net + "&include_node_id=1", user.token);
    return result.sessions.find((s: any) => s.node_id === id && s.alias === alias)?.status;
  };

  mkdirSync(channel);
  writeFileSync("telegram/.env", "TELEGRAM_BOT_TOKEN=" + bot + "\n");
  writeFileSync("telegram/access.json", JSON.stringify({ allowFrom: ["999"] }));
  check("S3 Telegram channel files", existsSync("telegram/.env") && existsSync("telegram/access.json"));
  const dir = join(root, ".anet/nodes", alias);
  mkdirSync(dir, { recursive: true });
  const config = join(dir, "config.json");
  const profile = (runtime: string) => writeFileSync(config, JSON.stringify({
    alias, node_name: alias, node_id: id, hub, token: issued.token, network_id: net,
    channels: ["telegram:" + channel], runtime, model: "claude-sonnet-4-6",
  }));
  const cli = process.argv[2] === "packaged" ? "/workspace/agent-node/dist/cli.js" : join(repo, "agent-node/src/cli.ts");
  const args = [...bun, "--preload", join(import.meta.dir, "provider.ts"), cli, "--config", config, "--alias", alias];
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: join(repo, "mock.crt"), ANTHROPIC_API_KEY: crypto.randomUUID() };
  // The historical http-api adapter was removed. It must not silently select another runtime.
  profile("http-api");
  const old = Bun.spawnSync(["timeout", "-k", "2", "20", ...args], { env });
  check("S4 retired http-api rejected", old.exitCode === 1 &&
    old.stderr.toString().includes('Unsupported runtime "http-api"') && !identities && !polls.length && !unexpected);
  profile("claude-agent-sdk");
  check("S4 config written", JSON.parse(text(config)).node_id === id);

  async function launch(name: string, offset: number) {
    polls.length = 0;
    const child = start(name, args, root, env);
    let rc: number;
    const log = () => text(name + ".log") + text(name + ".err");
    try {
      await waitFor(name + " queue drain", async () => {
        if (child.exitCode !== null || child.signalCode) throw new SetupError("Node exited");
        if (!existsSync("telegram/state.json") || !log().includes("SSE connected")) return false;
        // The poll cursor advances before dispatch. The persisted cursor advances after replies.
        const state = text("telegram/state.json");
        return !!state && JSON.parse(state).offset === offset && polls.includes(String(offset)) && await status() === "idle";
      });
      check(name + " idle", await status() === "idle");
    } finally {
      rc = await stop(child);
    }
    check(name + " clean exit", rc === 0);
    check(name + " offline", await status() === "offline");
    return log();
  }

  const log = await launch("initial", 1005);
  check("S5 HTTPS bot identity", identities === 1 && log.includes("Telegram bot: @mockbot (Mock Bot)"));
  check("S5 real polling", polls[0] === "0" && log.includes("Telegram polling: " + channel) && !unexpected);
  const calls = turns();
  check("S6 allowed private task", calls.includes("telegram task from mock") && log.includes("telegram:alloweduser"));
  check("S6 allowed group sender", calls.includes("allowed group task"));
  check("S7 blocked senders ignored", !log.includes("telegram:blockeduser") && calls.length === 2 && replies.length === 2);
  check("S8 private error reply", replies[0].chat_id === 999 && replies[0].text === "执行出错: 需要设置 ANTHROPIC_API_KEY" &&
    log.includes("需要设置 ANTHROPIC_API_KEY"));
  check("S8 group reply destination", replies[1].chat_id === -777 && replies[1].text === "group reply");
  check("S8 reply threads", replies[0].reply_to_message_id === 12 && replies[1].reply_to_message_id === 14);

  // Same node and persisted cursor. Removing access must deny even a formerly allowed sender.
  unlinkSync("telegram/access.json");
  updates.push(update(5, 999, 999, "no longer allowed"));
  const restart = await launch("restart", 1006);
  check("S9 resume from saved offset", polls[0] === "1005" && identities === 2 && !unexpected);
  check("S9 missing allowlist denies", restart.includes("no longer allowed") && !restart.includes("telegram:alloweduser") &&
    turns().length === 2 && replies.length === 2);
}

async function main() {
  mkdirSync("uploads");
  const server = start("hub", [...bun, "src/index.ts"], join(repo, "server"), {
    ...process.env, PORT: "9200", HOST: "127.0.0.1", NODE_ENV: "test",
    COMMHUB_DB: join(root, "hub.db"), COMMHUB_UPLOADS_DIR: join(root, "uploads"),
  });
  try {
    const mock = telegram();
    try { await exercise(); } finally { mock.stop(true); }
  } finally {
    await stop(server);
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof AssertionFailure) {
    console.error("FAIL: " + error.message);
    process.exit(1);
  }
  console.error("ERROR: " + (error instanceof SetupError ? error.message : "Unexpected harness failure"));
  process.exit(2);
}
