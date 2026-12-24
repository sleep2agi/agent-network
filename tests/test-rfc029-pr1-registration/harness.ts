import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeRuntime, normalizeRuntimeStrict } from "../../agent-network/src/normalize-runtime";
import { writeOpencodeRuntimeBinding } from "../../agent-network/src/opencode-runtime-binding";

const repo = join(import.meta.dir, "../..");
const cli = join(repo, "agent-network/bin/cli.ts");
const pair = "/opt/pair/node_modules/@sleep2agi/agent-node/dist/cli.js";
const hub = "http://127.0.0.1:9671";
const path = process.env.PATH!;
const installed = "/opt/v1/bin:" + path;
const bun = [process.execPath, "--no-install"];
const text = (file: string) => readFileSync(file, "utf8");
class AssertionFailure extends Error {}
class SetupError extends Error {}
function check(label: string, ok: boolean) {
  if (!ok) throw new AssertionFailure(label);
  console.log("PASS " + label);
}

// The per-user binding store must live outside the project.
function project(name: string) {
  const cwd = join(process.cwd(), name, "project");
  const HOME = join(process.cwd(), name, "home");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  return { cwd, env: { HOME, TMPDIR: process.env.TMPDIR!, PATH: path } };
}

function profile(p: ReturnType<typeof project>, name: string, runtime: string, net: string, token: string) {
  const config = JSON.stringify({
    node_id: "n_" + name, node_name: name, alias: name, runtime,
    network_id: net, hub, token, model: "opencode/deepseek-v4-flash-free",
  });
  for (const root of [p.cwd, p.env.HOME]) {
    const dir = join(root, ".anet/nodes", name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "config.json"), config, { mode: 0o600 });
  }
  return join(p.cwd, ".anet/nodes", name);
}

function command(p: ReturnType<typeof project>, args: string[]) {
  const result = Bun.spawnSync(["timeout", "-k", "2", "20", ...args], p);
  if (result.exitCode !== 0 && result.exitCode !== 1) throw new SetupError("Unexpected CLI exit");
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

async function api(route: string, user?: string, body?: object) {
  const response = await fetch(hub + route, {
    headers: { "Content-Type": "application/json", ...(user && { Authorization: "Bearer " + user }) },
    method: body ? "POST" : "GET", body: body && JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new SetupError("Hub request failed");
  return await response.json();
}

async function waitFor(test: () => Promise<boolean>) {
  const end = Date.now() + 20_000;
  do {
    if (await test()) return;
    await Bun.sleep(100);
  } while (Date.now() < end);
  throw new SetupError("Readiness timeout");
}

function start(name: string, args: string[], cwd: string, env: Record<string, string>) {
  const base = join(process.cwd(), name);
  return Bun.spawn(args, { cwd, env, stdout: Bun.file(base + ".log"), stderr: Bun.file(base + ".err") });
}

async function stop(child: ReturnType<typeof start>) {
  if (child.exitCode !== null || child.signalCode) throw new SetupError("Child exited early");
  child.kill("SIGTERM");
  try {
    await waitFor(async () => child.exitCode !== null || !!child.signalCode);
  } catch (err) {
    child.kill("SIGKILL");
    await child.exited;
    throw err;
  }
  return await child.exited;
}

async function registration() {
  const root = process.cwd();
  mkdirSync("uploads");
  const server = start("hub", [...bun, "src/index.ts"], join(repo, "server"), {
    ...process.env, PORT: "9671", HOST: "127.0.0.1", NODE_ENV: "test",
    COMMHUB_DB: join(root, "hub.db"), COMMHUB_UPLOADS_DIR: join(root, "uploads"),
  });
  try {
    await waitFor(async () => {
      if (server.exitCode !== null) throw new SetupError("Hub exited");
      return await api("/health").then(r => r.ok === true, () => false);
    });
    const user = await api("/api/auth/register", undefined, {
      username: "registration", password: "Aa1!" + crypto.randomUUID(),
    });
    const net = user.network_id;
    check("S4 local network created", user.ok === true && user.token?.startsWith("utok_") && net?.startsWith("net_"));
    for (const name of ["direct", "launched"]) {
      const id = "n_" + name;
      const issued = await api("/api/auth/node-token", user.token, { network_id: net, node_id: id, node_name: name });
      if (issued.node_id !== id || !issued.token?.startsWith("ntok_")) throw new SetupError("Node identity mismatch");
      const p = project(name);
      const node = profile(p, name, "opencode-cli", net, issued.token);
      writeOpencodeRuntimeBinding(node, p.env.HOME);
      const env = { ...p.env, PATH: installed, ANET_AGENT_NODE_BIN: pair };
      const args = name === "direct"
        ? [join(repo, "agent-node/src/cli.ts"), "--config", join(node, "config.json"), "--alias", name, "--runtime", "opencode-cli"]
        : [cli, "node", "start", name];
      const session = async () => {
        const result = await api("/api/status?network_id=" + net + "&include_node_id=1", user.token);
        return result.sessions.find((s: any) => s.node_id === id && s.alias === name);
      };
      const child = start(name, [...bun, ...args], p.cwd, env);
      let rc: number;
      try {
        await waitFor(async () => {
          if (child.exitCode !== null) throw new SetupError("Node exited");
          // The first idle report precedes SIGTERM handling. Wait for the SSE handshake too.
          return text(name + ".log").includes("SSE connected") && (await session())?.status === "idle";
        });
        const live = await session();
        const log = text(name + ".log") + text(name + ".err");
        check("S4 " + name + " runtime mapping", log.includes("runtime: opencode (input: opencode-cli)"));
        check("S4 " + name + " agent identity", live.agent === "agent-node:opencode");
        check("S4 " + name + " Hub runtime", live.runtime === "opencode-cli");
        if (name === "launched") {
          const pid = join(node, ".pid");
          check("S4 supervised PID", existsSync(pid) && Number(text(pid)) > 1);
        }
      } finally {
        rc = await stop(child);
      }
      check("S4 " + name + " clean exit", rc === 0);
      // shutdown awaits report_status before exiting. Require the original identity.
      check("S4 " + name + " offline", (await session())?.status === "offline" && !existsSync(join(node, ".pid")));
    }
  } finally {
    await stop(server);
  }
}

async function run() {
  check("S1 canonical runtime", normalizeRuntimeStrict("opencode-cli") === "opencode-cli");
  check("S1 short alias", normalizeRuntime("opencode") === "opencode-cli");

  const source = text(cli);
  const picker = source.split("function createRuntimeChoices() {")[1]?.split("\n}")[0];
  check("S2 wizard choice", picker?.includes('value: "opencode-cli"') && (source.match(/choices: createRuntimeChoices\(\)/g)?.length ?? 0) >= 2);
  const p = project("missing");
  const help = command(p, [...bun, cli, "--help"]);
  check("S2 usage lists runtime", help.code === 0 && help.out.includes("anet node create <name> --runtime opencode-cli"));

  const node = profile(p, "testnode", "opencode-cli", "net_local", crypto.randomUUID());
  const launch = [...bun, cli, "node", "start", "testnode"];
  const unbound = command(p, launch);
  check("S3 missing binding rejected", unbound.code === 1 && unbound.err.includes("OpenCode runtime binding is missing"));
  writeOpencodeRuntimeBinding(node, p.env.HOME);
  check("S3 absent from PATH", Bun.which("opencode", { PATH: path }) === null);
  const missing = command(p, launch);
  check("S3 missing package refused", missing.code === 1 && missing.err.includes("Incompatible opencode-ai runtime."));
  check("S3 exact install hint", missing.err.includes("npm install -g opencode-ai@1.18.34"));
  check("S3 no launch artifacts", !existsSync(join(node, ".pid")) && !existsSync(join(p.cwd, ".mcp.json")));

  const pin = command({ ...p, env: { ...p.env, PATH: installed } }, ["opencode", "--version"]);
  check("S4 real binary version", pin.code === 0 && pin.out.trim() === "1.18.34");
  await registration();

  const other = project("unknown");
  const bad = profile(other, "bogusnode", "future-runtime-typo", "net_local", crypto.randomUUID());
  chmodSync(join(other.env.HOME, ".anet"), 0o775);
  const refused = command(other, [...bun, cli, "node", "start", "bogusnode"]);
  check("S5 unknown runtime rejected", refused.code === 1 && refused.err.includes('unsupported runtime "future-runtime-typo"'));
  check("S5 no fallback artifacts", !existsSync(join(bad, ".pid")) && !existsSync(join(other.cwd, ".mcp.json")));
}

try {
  await run();
} catch (err) {
  const expected = err instanceof AssertionFailure;
  if (expected) console.error("FAIL: " + err.message);
  else console.error("ERROR: " + (err instanceof SetupError ? err.message : "unexpected registration failure"));
  process.exitCode = expected ? 1 : 2;
}
