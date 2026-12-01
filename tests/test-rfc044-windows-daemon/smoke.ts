// Real Hub + packaged CLI/agent-node + real Claude SDK, only the model HTTP is a stub.
import { spawn, execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync, unlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { executables, isolateForkClient } from "./fork-network";
import { forkKey, forkModel, forkTurns, prepareWindowsSpelling, releaseBusy } from "./fork-turns";
import { codexSdkEvidence, installCodexEvidence } from "./codex-evidence";

const exec = promisify(execFile);
const source = resolve(import.meta.dir, "../..");
const forkMode = process.argv.includes("--fork-turns");
const evidence = forkMode ? process.env.RFC044_FORK_REPORT : undefined;
if (forkMode) {
  assert(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted" && evidence,
    "Fork fixture requires a disposable hosted runner and an evidence path");
  writeFileSync(evidence, `Fork CI ${process.platform} commit=${process.env.GITHUB_SHA ?? "unknown"}\n`, { mode: 0o600 });
}
function forkLog(line: string) {
  if (evidence) appendFileSync(evidence, line + "\n");
  console.log(line);
}
const root = mkdtempSync(join(forkMode ? realpathSync.native(process.env.RUNNER_TEMP!) : tmpdir(), "anet-rfc044-private "));
let home = join(root, forkMode && process.platform === "darwin" ? "app-homé" : "app-home");
const cloud = join(root, "cloud-home"), work = join(root, "workspace");
const prefix = join(root, "prefix", "node_modules", "@sleep2agi");
for (const path of [home, cloud, work, prefix]) mkdirSync(path, { recursive: true });
if (forkMode) home = realpathSync.native(home);
process.env.COMMHUB_DB = join(root, "hub.db");
process.env.COMMHUB_NODE_PERMISSIONS = "enforce";
process.env.HOME = home;
process.env.USERPROFILE = home;
const sourceNode = process.env.RFC044_NODE || execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim();
assert(sourceNode, "Node executable required as an input artifact");
const runtimeDir = join(root, "private-node");
mkdirSync(runtimeDir, { recursive: true });
const node = join(runtimeDir, process.platform === "win32" ? "node.exe" : "node");
cpSync(sourceNode, node);
for (const name of ["agent-network", "agent-node"]) {
  if (name === "agent-node" && process.env.RFC044_EXPECT_RUNTIME) {
    assert.equal(JSON.parse(readFileSync(join(source, name, "package.json"), "utf8")).version, process.env.RFC044_EXPECT_RUNTIME,
      "acceptance must use the expected published runtime, not a source substitute");
  }
  const dest = join(prefix, name);
  mkdirSync(dest, { recursive: true });
  for (const entry of ["dist", "package.json", "node_modules"]) {
    cpSync(join(source, name, entry), join(dest, entry), { recursive: true, dereference: true });
  }
}
const cli = join(prefix, "agent-network", "dist", "bin", "anet.cjs");
// Model the non-group-writable installation policy; do not bypass the gate.
if (process.platform !== "win32") chmodSync(cli, 0o755);
mkdirSync(join(home, ".anet"), { recursive: true });
mkdirSync(join(cloud, ".anet"), { recursive: true });
const sentinel = join(cloud, ".anet", "config.json");
writeFileSync(sentinel, "CLOUD-CONFIG-MUST-NOT-BE-READ-OR-WRITTEN");
let vendorHits = 0;
let codexRequests: { models: number; responses: number; other: number; last: number | null } | undefined;
function countCodexRequests() {
  const tally = codexRequests = { models: 0, responses: 0, other: 0, last: null };
  return () => {
    codexRequests = undefined;
    return tally;
  };
}
const reply = "WINDOWS_SDK_FIRST_REPLY";
const vendor = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 120, async fetch(req) {
  if (forkMode) {
    const tally = codexRequests;
    if (!tally) return forkModel(req);
    const path = new URL(req.url).pathname;
    tally[path === "/v1/models" ? "models" : path === "/v1/responses" ? "responses" : "other"]++;
    const response = await forkModel(req);
    tally.last = response.status;
    return response;
  }
  const url = new URL(req.url);
  if (req.method !== "POST" || !url.pathname.startsWith("/v1/messages")) return Response.json({ ok: true });
  const body = await req.json() as any;
  vendorHits++;
  const message = { id: "msg_rfc044", type: "message", role: "assistant", model: body.model,
    content: [{ type: "text", text: reply }], stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 4 } };
  if (!body.stream) return Response.json(message);
  const events = [
    ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } }],
    ["message_stop", { type: "message_stop" }],
  ];
  return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
} });
const { bootServer } = await import("../../server/src/server.js");
// bootServer already sets idleTimeout: 255 for Hub SSE.
const hub = bootServer({ port: 0, hostname: "127.0.0.1" });
let idle10Vendor: ReturnType<typeof Bun.serve> | undefined;
const base = `http://127.0.0.1:${hub.port}`;
const env: NodeJS.ProcessEnv = { ...(forkMode ? { SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT, LANG: "C.UTF-8" } : process.env), HOME: home, USERPROFILE: home,
  PATH: process.platform === "win32"
    ? [dirname(node), win32.join(process.env.SystemRoot!, "System32"), win32.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0")].join(";")
    : `${dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin` };
if (process.platform === "win32") { env.HOMEDRIVE = home.slice(0, 2); env.HOMEPATH = home.slice(2); }
for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_CODE_OAUTH|OPENAI_API_KEY)/.test(key)) delete env[key];
let daemon: ReturnType<typeof spawn> | undefined;
let daemonSpawnFailed = false;
let daemonOnlineState = "NO_SESSION";
const daemonStages = new Set<string>();
const waitLabels = new Set(["daemon online", "Hub daemon child limit", "model turn reply", "node registration", "source session config key",
  "CLI source archive with canary", "busy source stream and archive growth", "Fork Hub registration",
  "Windows explicit secret copy refusal", "stop acknowledgement"]);
function captureDaemonStages(stream: NodeJS.ReadableStream | null) {
  const rules: Array<[RegExp, string]> = [
    [/\[anet daemon\] using anet binary:/, "[daemon] BIN_PIN_VERIFIED"],
    [/\[anet\] using the agent-node installed beside anet/, "[daemon] PAIRED_RUNTIME_SELECTED"],
    [/NODE_START_CANCELLED_BY_CONCURRENT_STOP/, "[daemon] START_CANCELLED"],
    [/NODE_CHILD_BIRTH_UNAVAILABLE|NODE_LIFECYCLE_BIRTH_UNAVAILABLE/, "[daemon] PROCESS_BIRTH_UNAVAILABLE"],
    [/NODE_CHILD_PID_MISSING/, "[daemon] CHILD_PID_MISSING"],
    [/anet_bin_unsafe_path:/, "[daemon] BIN_PIN_REJECTED"],
    [/\[startup\] waiting for initial report_status/, "[startup] INITIAL_REPORT_STARTED"],
    [/\[startup\] initial report_status timed out/, "[startup] INITIAL_REPORT_TIMED_OUT"],
    [/\[startup\] initial report_status completed/, "[startup] INITIAL_REPORT_RETURNED"],
    [/initial reportStatus failed:/, "[startup] INITIAL_REPORT_FAILED"],
  ];
  let partial = "";
  const capture = (line: string) => {
    for (const [pattern, code] of rules) if (pattern.test(line)) daemonStages.add(code);
  };
  stream?.on("data", (chunk: Buffer) => {
    const lines = (partial + chunk.toString("utf8")).split("\n");
    partial = lines.pop()!.slice(-2048);
    for (const line of lines) capture(line);
  });
  stream?.on("end", () => { capture(partial); partial = ""; });
}
function daemonWaitFailure(label: string, reason: string): never {
  forkLog(`wait: ${label}; reason=${reason}; exit=${daemon?.exitCode ?? "none"}; signal=${daemon?.signalCode ?? "none"}; daemon_online=${daemonOnlineState}`);
  throw Error("Fork wait failed; see structured evidence");
}
let launchDaemon = (args: string[]) => ({ file: node, args });
let token = "", net = "";
let launchStartedAt = 0;
const cloudCase = process.env.RFC044_CLOUD_CONFIG_CASE;
assert(!cloudCase || ["different-hub", "missing", "invalid-json"].includes(cloudCase), "unknown cloud config case");
const globalConfig = join(home, ".anet", "config.json");
let originalGlobal: Buffer | undefined;
function assertGlobalUnchanged() {
  if (!cloudCase) return;
  if (originalGlobal === undefined) assert(!existsSync(globalConfig), "missing user config must remain absent");
  else assert.deepEqual(readFileSync(globalConfig), originalGlobal, "user global config bytes must not change");
}
async function mcp(name: string, args: Record<string, unknown>) {
  const response = await fetch(`${base}/mcp`, { method: "POST", ...(forkMode ? { signal: AbortSignal.timeout(10000) } : {}), headers: {
    Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { ...args, network_id: net } } }) });
  const text = await response.text();
  const data = text.split("\n").find(line => line.startsWith("data: "));
  const wire = JSON.parse(data ? data.slice(6) : text);
  assert(!wire.error, JSON.stringify(wire.error));
  return JSON.parse(wire.result.content[0].text);
}
async function wait<T>(read: () => Promise<T | null | false>, label: string, ms = 60_000): Promise<T> {
  const safeLabel = waitLabels.has(label) ? label : "unknown stage";
  if (forkMode) forkLog(`wait: ${safeLabel}`);
  const checkDaemon = () => {
    if (!forkMode || !daemon) return;
    if (daemonSpawnFailed) daemonWaitFailure(safeLabel, "SPAWN_ERROR");
    if (daemon.exitCode !== null || daemon.signalCode !== null) daemonWaitFailure(safeLabel, "DAEMON_EXITED");
  };
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    checkDaemon();
    let value: T | null | false;
    try { value = await read(); }
    catch (error) {
      checkDaemon();
      if (forkMode) forkLog(`wait: ${safeLabel}; reason=READ_FAILED`);
      throw error;
    }
    checkDaemon();
    if (value) return value;
    await Bun.sleep(250);
  }
  checkDaemon();
  if (forkMode) daemonWaitFailure(safeLabel, "TIMEOUT");
  throw Error(`timeout: ${label}; diagnostics in ${root}`);
}
function stopTree(pid: number) {
  if (pid <= 1) return;
  try {
    if (process.platform === "win32") execFileSync(win32.join(process.env.SystemRoot!, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
    else process.kill(pid, "SIGKILL");
  } catch {}
}
try {
  let codex: string | undefined;
  let windowsSpelling: Awaited<ReturnType<typeof prepareWindowsSpelling>> | undefined;
  if (forkMode) {
    for (const key of ["TMPDIR", "TEMP", "TMP", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "APPDATA", "LOCALAPPDATA"]) {
      const dir = join(root, `isolated-${key.toLowerCase()}`);
      mkdirSync(dir, { mode: 0o700 });
      env[key] = dir;
    }
    const payload = process.platform === "darwin" ? process.env.RFC044_CODEX_NATIVE : undefined;
    if (payload && existsSync(payload)) {
      codex = join(runtimeDir, "codex");
      cpSync(payload, codex);
      chmodSync(codex, 0o700);
    }
    const aclScript = join(root, "windows-acl-evidence.js");
    const aclConfig = join(work, "config.json");
    async function aclEvidence(stage: string, sample: number, command: { file: string; args: string[] }, childEnv: NodeJS.ProcessEnv) {
      const start = performance.now();
      let result = { runtime: "UNCONFIRMED", ms: 0, code: "OTHER", bytes: 0 };
      try {
        const { stdout } = await exec(command.file, command.args, { env: childEnv, timeout: 24000, maxBuffer: 4096, windowsHide: true });
        const { runtime, ms, code, bytes } = JSON.parse(stdout);
        if (runtime === "NODE" && Number.isInteger(ms) && ms >= 0 && ms <= 24000 && Number.isInteger(bytes) && bytes >= 0 && bytes <= 262144 &&
          typeof code === "string" && /^(?:OK|ETIMEDOUT|ENOENT|EACCES|EPERM|ENOBUFS|OTHER|EXIT_[0-9]{1,10}|PARSE_(?:EMPTY|JSON|SID|FIELDS|ACE)|DRIVE_EMPTY)$/.test(code)) {
          result = { runtime, ms, code, bytes };
        }
      } catch { result.ms = Math.round(performance.now() - start); }
      forkLog(`windows_acl: stage=${stage}; sample=${sample}; ms=${result.ms}; code=${result.code}; bytes=${result.bytes}; runtime=${result.runtime}`);
      assert.equal(result.runtime, "NODE", "Windows ACL Node execution unconfirmed");
      return result;
    }
    if (process.platform === "win32") {
      const options = { entrypoints: [join(import.meta.dir, "windows-acl-evidence.ts")], target: "node" as const, format: "cjs" as const };
      const bundle = await Bun.build(options);
      assert(bundle.success && bundle.outputs.length === 1, "Windows ACL evidence build failed");
      writeFileSync(aclScript, await bundle.outputs[0]!.text(), { mode: 0o600 });
      writeFileSync(aclConfig, "{}\n", { mode: 0o600, flag: "wx" });
      const command = launchDaemon([aclScript, aclConfig]);
      const fullProbeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|CREDENTIAL|AUTH|COOKIE)/i.test(key)));
      const minimal = [];
      for (let sample = 1; sample <= 20; sample++) {
        minimal.push(await aclEvidence("before_minimal", sample, command, env));
        if (sample <= 3) await aclEvidence("before_full", sample, command, fullProbeEnv);
      }
      const max = Math.max(...minimal.map(result => result.ms));
      forkLog(`windows_acl_minimal_summary: samples=${minimal.length}; first_ms=${minimal[0]!.ms}; max_ms=${max}; over_15000=${max > 15000 ? "YES" : "NO"}`);
    }
    if (process.platform === "win32") windowsSpelling = await prepareWindowsSpelling(work, env.SystemRoot!, forkLog);
    launchDaemon = await isolateForkClient({ root, node, binaries: process.platform === "win32" ? executables(root) : [], env,
      model: vendor.port!, hub: hub.port, log: forkLog });
    if (process.platform === "win32") {
      for (let sample = 1; sample <= 3; sample++) {
        await aclEvidence("after_isolation", sample, launchDaemon([aclScript, aclConfig]), env);
      }
      unlinkSync(aclConfig);
    }
    if (codex) {
      const version = launchDaemon(["-e", `const r=require('node:child_process').spawnSync(process.argv[1], ['--version'], {encoding:'utf8'}); if(r.status===0) process.stdout.write(r.stdout);`, codex]);
      let valid = false;
      try { valid = /^codex-cli 0\.133\.0\s*$/.test((await exec(version.file, version.args, { env, encoding: "utf8", timeout: 8000, windowsHide: true })).stdout); } catch {}
      if (!valid) codex = undefined;
    }
    forkLog(`runtime: Node ${process.version}, Bun ${Bun.version}, Codex ${codex ? "0.133.0" : "NOT_RUN (no valid pinned native executable)"}`);
  }
  if (!forkMode && process.platform === "win32") {
    // Exercise the product child-env builder, not the runner's developer PATH.
    // This boundary probe precedes (and is not a substitute for) the SDK reply.
    const { minimalEnv } = await import("../../agent-node/src/runtime/create-node-daemon.js");
    const childEnv = minimalEnv({}, "win32", { ...env, PATH: "C:\\untrusted-user-path" });
    assert(!childEnv.PATH?.includes("untrusted-user-path"));
    const probe = await exec(node, ["-e", `
      const { execFileSync } = require('node:child_process');
      const path = require('node:path');
      const assert = require('node:assert/strict');
      const system32 = path.join(process.env.SystemRoot, 'System32');
      assert.throws(() => execFileSync('where.exe', ['git.exe'], {stdio:'pipe', windowsHide:true}), 'clean-machine SDK acceptance must not find git');
      for (const tool of ['cmd.exe', 'where.exe', 'taskkill.exe', 'powershell.exe']) {
        const found = execFileSync('where.exe', [tool], {encoding:'utf8', windowsHide:true}).trim().split(/\\r?\\n/)[0];
        const expected = tool === 'powershell.exe'
          ? path.join(system32, 'WindowsPowerShell', 'v1.0', tool) : path.join(system32, tool);
        assert.equal(found.toLowerCase(), expected.toLowerCase());
      }
      assert.equal(execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',"'rfc044-os-path-ok'"], {encoding:'utf8', windowsHide:true}).trim(), 'rfc044-os-path-ok');
      console.log('rfc044-os-path-ok');
    `], { cwd: work, env: childEnv, timeout: 30_000 });
    assert.match(probe.stdout, /rfc044-os-path-ok/);
    try {
      const helper = await exec(node, [join(prefix, "agent-network", "dist", "helper-probe.mjs")], {
        cwd: work, env, shell: false, windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024,
      });
      console.log(helper.stdout);
      assert.match(helper.stdout, /product_env_node_chain_ok/);
    } catch (error: any) {
      console.log(String(error.stdout ?? "")); console.error(String(error.stderr ?? ""));
      throw Error("native private-Node product-env helper probe failed");
    }
  }
  const response = await fetch(`${base}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: `rfc044_${Date.now()}`, password: forkMode ? `Fixture!${randomUUID()}` : "RFC044Smoke123!" }) });
  const login = await response.json() as any;
  assert(login.ok, JSON.stringify(login)); token = login.token; net = login.network_id;
  writeFileSync(join(home, ".anet", "config.json"), JSON.stringify({ hub: base, token, network_id: net }), { mode: 0o600 });
  launchStartedAt = Date.now();
  const initCommand = launchDaemon([cli, "daemon", "init", "local-daemon", "--force"]);
  const init = await exec(initCommand.file, initCommand.args, { cwd: work, env, timeout: 30_000 });
  assert.match(init.stdout, /host_supervisor/);
  const daemonConfig = JSON.parse(readFileSync(join(work, ".anet", "nodes", "local-daemon", "config.json"), "utf8"));
  // Exercise the user's actual HOME, not an unrelated cloud-home sentinel.
  // Only init receives local credentials; daemon start and its children must
  // leave the subsequent user configuration untouched.
  if (cloudCase) {
    if (cloudCase === "missing") unlinkSync(globalConfig);
    else writeFileSync(globalConfig, cloudCase === "invalid-json" ? "CLOUD-SENTINEL-NOT-JSON\n" :
      '{ "hub": "http://127.0.0.1:1", "token": "fake-cloud-only", "network_id": "fake-cloud-network", "keep": [1, 2] }\n');
    originalGlobal = existsSync(globalConfig) ? readFileSync(globalConfig) : undefined;
  }
  if (process.platform === "win32") assert.deepEqual(daemonConfig.runtimes_supported, ["claude-agent-sdk"]);
  if (forkMode) {
    const dir = join(work, ".anet", "nodes", "local-daemon");
    const defaults = { ANTHROPIC_API_KEY: forkKey, ANTHROPIC_BASE_URL: `http://127.0.0.1:${vendor.port}`,
      OPENAI_API_KEY: forkKey, OPENAI_BASE_URL: `http://127.0.0.1:${vendor.port}/v1` };
    if (process.platform === "darwin") daemonConfig.runtimes_supported = codex ? ["claude-agent-sdk", "codex-sdk"] : ["claude-agent-sdk"];
    daemonConfig.max_concurrent_children = 200;
    daemonConfig.allowed_secret_keys = Object.keys(defaults);
    if (codex) daemonConfig.daemonExtraPath = [runtimeDir];
    writeFileSync(join(dir, "config.json"), JSON.stringify(daemonConfig), { mode: 0o600 });
    writeFileSync(join(dir, "scoped-secrets.json"), JSON.stringify({ schema: 1, revision: 0, network_id: net,
      daemon_node_id: daemonConfig.node_id, defaults, nodes: {} }), { mode: 0o600 });
    const pin = join(root, "path.conf");
    writeFileSync(pin, `ANET_BIN_ABS=${cli}\n`, { mode: 0o600 });
    env.ANET_DAEMON_PATH_CONF = pin;
    if (process.platform === "darwin") {
      const binary = join(root, "darwin-birth-probe");
      let compiled = false;
      try {
        await exec("/usr/bin/clang", ["-Wall", "-Wextra", "-Werror", join(import.meta.dir, "darwin-birth-probe.c"), "-o", binary],
          { cwd: root, env, timeout: 15000 });
        compiled = true;
      } catch { forkLog("macOS libproc: COMPILE_FAILED"); }
      if (compiled) {
        // Reuse the exact sandbox invocation, substituting only the leaf executable.
        const sandboxed = launchDaemon([]);
        for (const [label, file, args] of [["control", binary, []],
          ["sandboxed", sandboxed.file, [...sandboxed.args.slice(0, -1), binary]]] as const) {
          try {
            await exec(file, [...args], { cwd: root, env, timeout: 5000 });
            forkLog(`macOS libproc ${label}: PASS`);
          } catch (error) {
            const code = (error as { code?: unknown })?.code;
            forkLog(`macOS libproc ${label}: ${typeof code === "number" && Number.isInteger(code) ? `EXIT_${code}` : "EXEC_FAILED"}`);
          }
        }
      }
      const probeArgs = ["-e", `
        const cp = require('node:child_process'), net = require('node:net'), path = require('node:path');
        const ps = cp.spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 3000 });
        const psResult = [ps.status === 0 && Boolean(ps.stdout?.trim()), ps.status, ps.signal,
          ps.error ? ['EACCES', 'EPERM', 'ENOENT', 'ETIMEDOUT', 'ENOTSUP'].includes(ps.error.code) ? 'SPAWN_' + ps.error.code : 'SPAWN_OTHER' : /sysctl/i.test(ps.stderr ?? '') ? 'SYSCTL' :
            /operation not permitted|permission denied/i.test(ps.stderr ?? '') ? 'PERMISSION' : ps.stderr?.trim() ? 'OTHER' : 'NONE'];
        async function probe(socket) {
          const server = net.createServer(client => client.end());
          const code = error => ['EACCES', 'EPERM', 'ENAMETOOLONG', 'EINVAL', 'ECONNREFUSED', 'ENOENT'].includes(error?.code) ? error.code : 'OTHER';
          let bound = false;
          try {
            await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
            bound = true;
            await new Promise((resolve, reject) => {
              const client = net.createConnection(socket);
              client.once('error', reject).once('connect', () => { client.destroy(); resolve(); });
            });
            return 'PASS';
          } catch (error) { return (bound ? 'CONNECT_' : 'BIND_') + code(error); }
          finally { if (bound) server.close(); }
        }
        (async () => {
          const deep = path.join(process.env.TMPDIR, 'native-start-probe.sock');
          console.log(JSON.stringify(process.argv[1] === 'ps-only' ? [psResult] :
            [psResult, Buffer.byteLength(deep) >= 104, await probe(path.resolve('native-start-probe.sock')), await probe(deep)]));
        })().catch(() => process.exit(1));`];
      const diagnostic = launchDaemon(probeArgs);
      const safePs = (value: unknown) => {
        if (!Array.isArray(value)) return "UNKNOWN";
        const [ok, status, signal, kind] = value;
        const safeSignal = ["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV", "SIGBUS", "SIGILL"].includes(signal) ? signal : signal === null ? "none" : "UNKNOWN";
        return `${ok === true ? "PASS" : "FAIL"}/${Number.isInteger(status) ? status : "none"}/${safeSignal}/${["SPAWN_EACCES", "SPAWN_EPERM", "SPAWN_ENOENT", "SPAWN_ETIMEDOUT", "SPAWN_ENOTSUP", "SPAWN_OTHER", "SYSCTL", "PERMISSION", "OTHER", "NONE"].includes(kind) ? kind : "UNKNOWN"}`;
      };
      try {
        const { stdout } = await exec(node, [...probeArgs, "ps-only"], { cwd: root, env, timeout: 5000, maxBuffer: 4096 });
        forkLog(`macOS startup control: ps_birth=${safePs(JSON.parse(stdout)[0])}`);
      } catch { forkLog("macOS startup control: PROBE_FAILED"); }
      try {
        const { stdout } = await exec(diagnostic.file, diagnostic.args, { cwd: root, env, timeout: 8000, maxBuffer: 4096 });
        const [ps, longTmp, scratchSocket, tmpSocket] = JSON.parse(stdout);
        const socketResult = (value: unknown) => typeof value === "string" && /^(PASS|(BIND|CONNECT)_(EACCES|EPERM|ENAMETOOLONG|EINVAL|ECONNREFUSED|ENOENT|OTHER))$/.test(value) ? value : "UNKNOWN";
        forkLog(`macOS startup probe: ps_birth=${safePs(ps)}; tmp_socket_ge_104_bytes=${longTmp === true}; scratch_uds=${socketResult(scratchSocket)}; tmp_uds=${socketResult(tmpSocket)}`);
      } catch { forkLog("macOS startup probe: PROBE_FAILED"); }
    }
  }
  const daemonCommand = launchDaemon([cli, "daemon", "start", "local-daemon"]);
  daemon = spawn(daemonCommand.file, daemonCommand.args, { cwd: work, env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
  if (forkMode) {
    daemon.once("error", () => { daemonSpawnFailed = true; });
    captureDaemonStages(daemon.stdout);
    captureDaemonStages(daemon.stderr);
  }
  else { daemon.stdout?.on("data", data => process.stdout.write(data)); daemon.stderr?.on("data", data => process.stderr.write(data)); }
  await wait(async () => {
    const { session } = await mcp("get_session_status", { alias: "local-daemon" });
    daemonOnlineState = !session?.node_id ? "NO_SESSION" : session.node_id !== daemonConfig.node_id ? "WRONG_IDENTITY" :
      session.status !== "idle" ? "NOT_IDLE" : "IDLE";
    return session?.node_id === daemonConfig.node_id && session.status === "idle" ? session : null;
  }, "daemon online");
  if (forkMode) {
    const { db } = await import("../../server/src/db.js");
    // Read the same isolated Hub snapshot as create_node; never edit Hub rows.
    await wait(async () => {
      const row = db.get<{ config_snapshot: string | null }>(
        "SELECT config_snapshot FROM nodes WHERE node_id = ?1 AND network_id = ?2", daemonConfig.node_id, net);
      return Boolean(row?.config_snapshot && JSON.parse(row.config_snapshot)?.daemon_capabilities?.max_concurrent_children === 200);
    }, "Hub daemon child limit");
    forkLog("Hub daemon child limit: PASS; max_concurrent_children=200");
    const file = join(root, "codex-sdk-evidence.private");
    let instrumented = false;
    await forkTurns({ mcp, wait, work, home, daemonId: daemonConfig.node_id, codex, windowsSpelling, modelPort: vendor.port!, log: forkLog,
      prepareBusyIdle10: process.platform === "win32" ? () => {
        // Only after the 20 formal samples have stopped their nodes. Route the
        // new, isolated control node to a separate server under the same firewall.
        idle10Vendor = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 10, fetch: req => forkModel(req, true) });
        assert(idle10Vendor.port && idle10Vendor.port !== 9200, "invalid idle-10 control port");
        const file = join(work, ".anet", "nodes", "local-daemon", "scoped-secrets.json");
        const scoped = JSON.parse(readFileSync(file, "utf8"));
        scoped.defaults.ANTHROPIC_BASE_URL = `http://127.0.0.1:${idle10Vendor.port}`;
        scoped.revision++;
        writeFileSync(file, JSON.stringify(scoped), { mode: 0o600 });
      } : undefined,
      observeCodex: process.platform === "darwin" ? label => {
        if (!instrumented) {
          installCodexEvidence(join(prefix, "agent-node"), file);
          instrumented = true;
        }
        writeFileSync(file, "", { mode: 0o600 });
        const count = countCodexRequests();
        return () => {
          const observed = codexSdkEvidence(file);
          const tally = count();
          forkLog(`${label}: models=${tally.models}; responses=${tally.responses}; other=${tally.other}; last_http=${tally.last ?? "NONE"}; ${observed.summary}`);
          for (const summary of observed.diagnostics) forkLog(`${label} sdk_error: ${summary}`);
          return { responses: tally.responses, dns: [...observed.diagnostics].some(line => /(?:^codes=|,)DNS(?=,|;)/.test(line)) };
        };
      } : undefined,
      createStatus: id => db.get<{status: string; error: string | null}>("SELECT status, error FROM node_create_requests WHERE request_id = ?1", id),
      stopStatus: id => db.get<{status: string}>("SELECT status FROM node_stop_requests WHERE request_id = ?1", id)?.status ?? null });
  } else {
  // Local on-disk secret path only, no secret value passes through Hub.
  const childDir = join(work, ".anet", "nodes", "first-agent");
  mkdirSync(childDir, { recursive: true });
  writeFileSync(join(childDir, "secrets.env"), `ANTHROPIC_API_KEY=sk-local-fixture-only\nANTHROPIC_BASE_URL=http://127.0.0.1:${vendor.port}\nCLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\n`, { mode: 0o600 });
  const created = await mcp("create_node", { daemon_node_id: daemonConfig.node_id,
    node_spec: { name: "first-agent", runtime: "claude-agent-sdk", model: "claude-sonnet-4-5", channels: [] } });
  assert(created.ok, JSON.stringify(created));
  const child = await wait(async () => {
    const { session } = await mcp("get_session_status", { alias: "first-agent" });
    return session?.node_id && session.status === "idle" ? session : null;
  }, "child online");
  assertGlobalUnchanged();
  const sent = await mcp("send_task", { alias: "first-agent", task: "Say hello. Do not use any tools." });
  const taskId = sent.task_id ?? sent.message_id;
  assert(sent.ok && taskId, JSON.stringify(sent));
  const task = await wait(async () => {
    const result = await mcp("get_task", { task_id: taskId });
    const row = result.task ?? result;
    if (["failed", "cancelled"].includes(row.status)) throw Error(JSON.stringify(row));
    return typeof row.result === "string" && row.result.includes(reply) ? row : null;
  }, "first SDK reply", 120_000);
  assert(vendorHits > 0);
  assert.equal(readFileSync(sentinel, "utf8"), "CLOUD-CONFIG-MUST-NOT-BE-READ-OR-WRITTEN");
  if (!cloudCase) assert.equal(JSON.parse(readFileSync(globalConfig, "utf8")).hub, base);
  assertGlobalUnchanged();
  assert.equal(JSON.parse(readFileSync(join(childDir, "config.json"), "utf8")).hub, base);
  const elapsed = Date.now() - launchStartedAt;
  assert(elapsed <= 180_000, `init-to-reply exceeded 3 minutes: ${elapsed}ms`);
  console.log(JSON.stringify({ ok: true, platform: process.platform, first_reply: task.result, model_requests: vendorHits, init_to_reply_ms: elapsed, cloud_sentinel: "unchanged", actual_home_config_case: cloudCase ?? "bootstrap", actual_home_config: cloudCase ? "byte-for-byte unchanged (missing remains absent)" : "bootstrap" }));
  const stopStartedAt = Date.now();
  const stopped = await mcp("stop_node", { node_id: child.node_id });
  assert(stopped.ok, JSON.stringify(stopped));
  const { db } = await import("../../server/src/db.js");
  const { DAEMON_CLI_STOP_TIMEOUT_MS } = await import("../../agent-node/src/runtime/stop-daemon.js");
  await wait(async () => {
    const row = db.get<{ status: string; error: string | null }>("SELECT status, error FROM node_stop_requests WHERE request_id = ?1", stopped.request_id);
    if (row?.status === "stop_failed") throw Error(JSON.stringify(row));
    return row?.status === "stopped" ? row : null;
  }, "daemon acknowledges native process-tree stop", DAEMON_CLI_STOP_TIMEOUT_MS + 15_000);
  const stopElapsed = Date.now() - stopStartedAt;
  console.log(JSON.stringify({ platform: process.platform, stopped: true, stop_ms: stopElapsed }));
  if (process.platform === "win32") assert(stopElapsed <= 15_000, `Windows stop exceeded 15 seconds: ${stopElapsed}ms`);
  assertGlobalUnchanged();
  }
} catch (error) {
  if (forkMode) {
    // Evidence contains only fixed tokens, never subprocess lines or stack frames.
    for (const line of daemonStages) forkLog(line);
    forkLog("FAIL: see last structured stage");
    throw Error("native Fork regression failed; see structured Fork evidence");
  }
  // Native SDK/bootstrap errors must be actionable, including a missing git
  // dependency. Emit only bounded logs, never the credential-bearing config.
  for (const name of ["local-daemon", "first-agent"]) {
    try {
      const dir = join(work, ".anet", "nodes", name);
      const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
      let log = readFileSync(join(dir, "logs", "spawn.log"), "utf8").slice(-12_000);
      for (const value of [token, cfg.token, cfg.auth_token, "sk-local-fixture-only"]) {
        if (typeof value === "string" && value.length) log = log.split(value).join("[redacted]");
      }
      console.error(`[${name} spawn.log tail]\n${log}`);
    } catch {}
  }
  throw error;
} finally {
  if (forkMode) releaseBusy();
  // Only handles/receipts from this disposable workspace, never name-based kills.
  try {
    for (const name of readdirSync(join(work, ".anet", "nodes"))) {
      try {
        const owner = JSON.parse(readFileSync(join(work, ".anet", "nodes", name, ".lifecycle-owner.json"), "utf8"));
        for (const proc of [...(owner.processes ?? [])].reverse()) stopTree(proc.pid);
      } catch {}
    }
  } catch {}
  if (daemon?.pid) stopTree(daemon.pid);
  hub.stop(true); vendor.stop(true); idle10Vendor?.stop(true);
  console.log(`Evidence workspace: ${root}`);
}
