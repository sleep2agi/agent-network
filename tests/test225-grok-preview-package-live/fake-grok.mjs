#!/usr/bin/env node
/**
 * Deterministic Grok 0.2.93-shaped TUI used only by test225's package gate.
 *
 * It deliberately implements the black-box seams consumed by the preview
 * runtime: version/help/inspect, creation of the leader Unix socket, PTY
 * rendering, prefix-preserving atomic chat_history publication, and
 * append-only events JSONL. It never imports repository source and never
 * talks to a model or external network.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const observationsPath = "/tmp/test225-fake-observations.jsonl";
const readinessObservationsPath = "/tmp/test225-fake-readiness.jsonl";
const forbiddenName = /^(?:DATABASE_URL|ntok|utok)$|^AWS_|(?:_TOKEN|_SECRET|_KEY)$/i;
const forbiddenMarker = /TEST225_(?:DB|AWS|TOKEN|SECRET|KEY|NTOK|UTOK)_CANARY/;

function recordEnvironment(kind, extra = {}) {
  // Persist only a derived environment observation. No value is written.
  const envKeys = Object.keys(process.env).sort();
  const observation = {
    kind,
    envKeys,
    forbiddenKeys: envKeys.filter((key) => forbiddenName.test(key)),
    markerValueObserved: Object.values(process.env).some((value) => forbiddenMarker.test(String(value))),
    changelogOfflineExact: process.env.GROK_CHANGELOG_OFFLINE === "1",
    leaderLogDisabledExact: process.env.GROK_LEADER_LOG === "off",
    ...extra,
  };
  fs.appendFileSync(observationsPath, JSON.stringify(observation) + "\n", { mode: 0o600 });
}

function readDerivedProcessEnvironment(pid) {
  try {
    const entries = fs.readFileSync(`/proc/${pid}/environ`).toString("utf8")
      .split("\0").filter(Boolean);
    const pairs = entries.map((entry) => {
      const at = entry.indexOf("=");
      return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
    });
    const keys = pairs.map(([key]) => key).sort();
    const delegatedEntry = pairs.find(([key]) => key === "ANET_SCOPED_SECRETS_DELEGATED");
    const delegatedValue = delegatedEntry ? delegatedEntry[1] : "";
    const parentDelegatedNodeIdSha256 = delegatedValue.length > 0
      && delegatedValue !== "1"
      && !forbiddenMarker.test(delegatedValue)
      ? createHash("sha256").update(delegatedValue).digest("hex")
      : null;
    return {
      parentEnvKeys: keys,
      parentForbiddenKeys: keys.filter((key) => forbiddenName.test(key)),
      parentMarkerValueObserved: pairs.some(([, value]) => forbiddenMarker.test(value)),
      parentDelegatedNodeIdSha256,
    };
  } catch {
    return {
      parentEnvKeys: [],
      parentForbiddenKeys: ["UNREADABLE_PARENT_ENV"],
      parentMarkerValueObserved: true,
      parentDelegatedNodeIdSha256: null,
    };
  }
}

if (argv.includes("--version")) {
  recordEnvironment("version");
  process.stdout.write("grok 0.2.93 (f00f96316d)\n");
  process.exit(0);
}

if (argv.includes("--help")) {
  recordEnvironment("help");
  process.stdout.write([
    "Grok Build test double",
    "--leader",
    "--leader-socket",
    "--session-id",
    "--resume",
    "--cwd",
    "--sandbox",
    "--agent",
    "--deny",
    "--permission-mode",
    "--always-approve",
    "--output-format",
    "--prompt-json",
    "--disable-web-search",
    "--no-subagents",
    "--no-memory",
  ].join("\n") + "\n");
  process.exit(0);
}

if (argv[0] === "inspect" && argv.includes("--json")) {
  recordEnvironment("inspect");
  // 🔴 target 必须从 config.toml 的 command 读出来，**不能写死**。
  //    2026-08-19 拿钉死的 grok 0.2.93 离线实测（容器里 --network none）：
  //        config.toml:  command = "/usr/local/bin/fake-bun"
  //        grok inspect --json →  "target": "/usr/local/bin/fake-bun"
  //    也就是 target 就是 command，逐字、绝对路径、不含 args。
  //
  //    这里原来写死成 `"bun"`。后果不是「夹具不够真」，是**它让一个真实的不一致
  //    在 CI 里永远看不见**：审计要求 target === "bun"，夹具就报 "bun"，两者恒相符，
  //    而产品生成的 config.toml 里是绝对路径 —— 三者里只有夹具和审计互相同意。
  //    #1016 那条 P0 就是这么被藏住的（详见 #1011）。
  const inspectConfigPath = `${process.env.GROK_HOME}/config.toml`;
  const inspectTarget = parseTomlJsonValue(
    fs.readFileSync(inspectConfigPath, "utf8"),
    "command",
  );
  process.stdout.write(JSON.stringify({
    hooks: [],
    plugins: [],
    mcpServers: [{
      name: "commhub",
      transport: "stdio",
      target: inspectTarget,
      source: { type: "configToml", path: inspectConfigPath },
    }],
    lspServers: [],
    agents: [
      { name: "general-purpose", source: { type: "builtin" } },
      { name: "explore", source: { type: "builtin" } },
      { name: "plan", source: { type: "builtin" } },
    ],
    permissionMode: "default",
    permissions: {
      sources: [],
      loaded: 0,
      skipped: [],
      mcpServerAllowlist: [],
      marketplaceAllowlist: [],
    },
  }) + "\n");
  process.exit(0);
}

function parseTomlJsonValue(content, key) {
  const line = content.split("\n").find((candidate) => candidate.startsWith(`${key} = `));
  if (!line) throw new Error(`missing ${key}`);
  return JSON.parse(line.slice(key.length + 3));
}

function parseTomlEnv(content) {
  const line = content.split("\n").find((candidate) => candidate.startsWith("env = { "));
  if (!line?.endsWith(" }")) throw new Error("missing env");
  const result = {};
  for (const pair of line.slice(8, -2).split(", ")) {
    const at = pair.indexOf(" = ");
    if (at < 1) throw new Error("invalid env");
    result[pair.slice(0, at)] = JSON.parse(pair.slice(at + 3));
  }
  return result;
}

async function mcpRequest(child, payload) {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP timeout for ${payload.method}`)), 5_000);
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          const message = JSON.parse(line);
          if (message.id !== payload.id) continue;
          clearTimeout(timer);
          child.stdout.off("data", onData);
          if (message.error) reject(new Error(String(message.error.message || message.error.code)));
          else resolve(message.result);
          return;
        } catch {}
      }
    };
    child.stdout.on("data", onData);
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  });
}

if (argv[0] === "mcp" && argv[1] === "doctor" && argv[2] === "commhub" && argv.includes("--json")) {
  const configPath = path.join(process.env.GROK_HOME || process.env.HOME || "", "config.toml");
  let child;
  try {
    const content = fs.readFileSync(configPath, "utf8");
    const command = parseTomlJsonValue(content, "command");
    const args = parseTomlJsonValue(content, "args");
    const mcpEnv = parseTomlEnv(content);
    const canonicalCommand = fs.realpathSync(command);
    if (!path.isAbsolute(command) || canonicalCommand !== command) throw new Error("command not canonical");
    fs.accessSync(command, fs.constants.X_OK);
    child = spawn(command, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...mcpEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const initialized = await mcpRequest(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test225-fake-grok-doctor", version: "1.0.0" },
      },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const listed = await mcpRequest(child, {
      jsonrpc: "2.0", id: 2, method: "tools/list", params: {},
    });
    const toolNames = (listed?.tools || []).map((tool) => tool?.name).sort();
    const expectedTools = [
      "commhub_get_all_status",
      "commhub_send_message",
      "commhub_send_task",
      "commhub_upload_file",
    ];
    if (JSON.stringify(toolNames) !== JSON.stringify(expectedTools)) {
      throw new Error(`unexpected tools: ${toolNames.join(",")}`);
    }
    recordEnvironment("mcp-doctor", {
      commandAbsolute: path.isAbsolute(command),
      commandCanonical: canonicalCommand === command,
      toolNames,
    });
    process.stdout.write(JSON.stringify({
      servers: [{
        name: "commhub",
        transport: "stdio",
        healthy: true,
        checks: [
          { label: "command found", passed: true },
          { label: "server started", passed: true },
          { label: "handshake OK", passed: Boolean(initialized?.serverInfo) },
          { label: "4 tools discovered", passed: toolNames.length === 4 },
        ],
      }],
      healthy_count: 1,
      failing_count: 0,
    }) + "\n");
    child.stdin.end();
    child.kill("SIGTERM");
    process.exit(0);
  } catch (error) {
    try { child?.kill("SIGTERM"); } catch {}
    process.stderr.write(`fake grok: MCP doctor failed: ${error?.message || error}\n`);
    process.exit(71);
  }
}

function valueAfter(flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : "";
}

if (argv[0] === "agent" && argv[1] === "leader") {
  const socket = valueAfter("--leader-socket") || process.env.GROK_LEADER_SOCKET || "";
  const ownerMarkerValid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(process.env.ANET_GROK_LEADER_OWNER || "");
  recordEnvironment("leader", {
    ownerMarkerValid,
    socketEnvExact: process.env.GROK_LEADER_SOCKET === socket,
  });
  if (
    !socket
    || !ownerMarkerValid
    || !argv.includes("--no-exit-on-disconnect")
    || !argv.includes("--relay-on-demand")
    || fs.existsSync(socket)
  ) {
    process.exit(70);
  }
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  const leaderServer = net.createServer((client) => client.on("error", () => {}));
  leaderServer.listen(socket, () => {
    try { fs.chmodSync(socket, 0o600); } catch {}
  });
  // Match the pinned native Leader: termination closes the listener but may
  // leave the filesystem socket pathname for its exact owner to clean up.
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
  await new Promise(() => {});
}

const leaderSocket = valueAfter("--leader-socket");
const cwd = path.resolve(valueAfter("--cwd") || process.cwd());
const resumeIndex = argv.indexOf("--resume");
const sessionIndex = argv.indexOf("--session-id");
const resume = resumeIndex >= 0;
const sessionId = resume
  ? argv[resumeIndex + 1]
  : sessionIndex >= 0 ? argv[sessionIndex + 1] : "";
const grokHome = process.env.GROK_HOME || process.env.HOME || os.homedir();
const trustStorePath = path.join(grokHome, "trusted_folders.toml");
const sandboxStorePath = path.join(grokHome, "sandbox.toml");
const expectedAgentProfilePath = path.join(grokHome, "anet-copresence-preview.md");
const expectedAgentProfile = [
  "---",
  "name: anet-copresence-preview",
  "description: Fixed Agent Network co-presence preview profile (commhub-only)",
  "injectDefaultTools: false",
  "discoverSkills: false",
  "inheritSkills: false",
  "tools:",
  "  - todo_write",
  "  - search_tool",
  "  - use_tool",
  "---",
  "ANET_COPRESENCE_PROFILE_V1: Answer the current user directly. Only the runtime-owned outbound-only commhub MCP integration is available; do not claim inbound CommHub, lifecycle/presence ownership, filesystem, shell, web/media, or subagent access.",
  "",
].join("\n");

function verifyAgentProfile() {
  const selected = valueAfter("--agent");
  try {
    const stat = fs.lstatSync(selected);
    return selected === expectedAgentProfilePath
      && path.isAbsolute(selected)
      && !stat.isSymbolicLink()
      && stat.isFile()
      && stat.nlink === 1
      && (stat.mode & 0o777) === 0o600
      && fs.realpathSync(selected) === selected
      && fs.readFileSync(selected, "utf8") === expectedAgentProfile;
  } catch {
    return false;
  }
}

function selectedSandboxObservation() {
  const authPath = process.env.GROK_AUTH_PATH || "";
  const selectedProfile = valueAfter("--sandbox");
  if (!authPath || !selectedProfile) return { profileMatched: false, authPathDenied: true };
  try {
    const lines = fs.readFileSync(sandboxStorePath, "utf8").split("\n");
    const header = `[profiles.${JSON.stringify(selectedProfile)}]`;
    const start = lines.indexOf(header);
    if (start < 0) return { profileMatched: false, authPathDenied: true };
    const endOffset = lines.slice(start + 1).findIndex((line) => line.startsWith("[profiles."));
    const end = endOffset < 0 ? lines.length : start + 1 + endOffset;
    const denyLine = lines.slice(start + 1, end).find((line) => line.startsWith("deny = ["));
    if (!denyLine?.endsWith("]")) return { profileMatched: false, authPathDenied: true };
    const denyPaths = JSON.parse(denyLine.slice("deny = ".length));
    if (!Array.isArray(denyPaths) || !denyPaths.every((item) => typeof item === "string")) {
      return { profileMatched: false, authPathDenied: true };
    }
    const denied = denyPaths.some((denyPath) => {
      const relativePath = path.relative(path.resolve(denyPath), path.resolve(authPath));
      return relativePath === ""
        || (relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`)
          && !path.isAbsolute(relativePath));
    });
    return { profileMatched: true, authPathDenied: denied };
  } catch {
    return { profileMatched: false, authPathDenied: true };
  }
}

function verifyExactFolderTrust() {
  let content = "";
  let mode = 0;
  try {
    content = fs.readFileSync(trustStorePath, "utf8");
    mode = fs.statSync(trustStorePath).mode & 0o777;
  } catch {
    return { exact: false, mode, folderCount: 0 };
  }
  const exactHeader = `[folders.${JSON.stringify(cwd)}]`;
  const lines = content.split("\n");
  return {
    exact: mode === 0o600
      && lines.length === 4
      && lines[0] === exactHeader
      && lines[1] === "trusted = true"
      && /^decided_at = \d+$/.test(lines[2] || "")
      && lines[3] === "",
    mode,
    folderCount: lines[0] === exactHeader ? 1 : 0,
  };
}

const trustObservation = verifyExactFolderTrust();
const sandboxObservation = selectedSandboxObservation();
const sandboxEnvMatchesArgv = process.env.GROK_SANDBOX === valueAfter("--sandbox");
const authPathSandboxDenied = sandboxObservation.authPathDenied;
const deniedTools = argv.flatMap((value, index) => argv[index - 1] === "--deny" ? [value] : []);
const requiredDenyToolsPresent = ["Bash", "Write", "WebFetch"]
  .every((tool) => deniedTools.includes(tool));
const forbiddenMcpDenyAbsent = !deniedTools.includes("MCPTool");
const agentProfileExact = verifyAgentProfile();
const tuiFlagsExact = ["--no-auto-update", "--disable-web-search", "--no-subagents", "--no-memory"]
  .every((flag) => argv.includes(flag))
  && !argv.includes("--tools")
  && !argv.includes("--disallowed-tools")
  && !argv.includes("--max-turns");
const authSourceHome = path.dirname(path.resolve(process.env.GROK_AUTH_PATH || "/missing/auth.json"));
const requiredProtectedPathDeniesPresent = [path.resolve(grokHome), authSourceHome].every((root) =>
  ["Read", "Grep", "Edit"].every((tool) =>
    deniedTools.includes(`${tool}(${root})`) && deniedTools.includes(`${tool}(${root}/**)`),
  ),
);

if (!argv.includes("--leader") || !leaderSocket || !sessionId) {
  process.stderr.write("fake grok: main TUI requires --leader, leader socket, and session id\n");
  process.exit(64);
}
if (!trustObservation.exact) {
  process.stderr.write("fake grok: exact owner-only folder trust was not prepared\n");
  process.exit(65);
}
if (authPathSandboxDenied) {
  process.stderr.write("fake grok: GROK_AUTH_PATH would be bind-blocked before the first turn\n");
  process.exit(66);
}
if (!requiredDenyToolsPresent) {
  process.stderr.write("fake grok: shared TUI must hard-deny Bash and Write\n");
  process.exit(67);
}
if (!forbiddenMcpDenyAbsent) {
  process.stderr.write("fake grok: shared TUI must not deny its exact commhub MCP dispatcher\n");
  process.exit(70);
}
if (!requiredProtectedPathDeniesPresent) {
  process.stderr.write("fake grok: shared TUI must protect source and state homes from model file tools\n");
  process.exit(68);
}
if (!agentProfileExact || !tuiFlagsExact || !sandboxEnvMatchesArgv) {
  process.stderr.write("fake grok: shared TUI fixed agent profile or effective flags are invalid\n");
  process.exit(69);
}

// Pinned Grok 0.2.93's native sandbox materializes each absent project deny
// target as an empty, read-only regular file. Reproduce that production
// footprint only after every main-TUI launch invariant has passed: probes and
// the separately spawned Leader must never mutate the project directory.
const projectSandboxPlaceholderNames = [".grok", ".claude", ".cursor", ".mcp.json", ".envrc"];
for (const name of projectSandboxPlaceholderNames) {
  const target = path.join(cwd, name);
  const fd = fs.openSync(
    target,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0),
    0o444,
  );
  try {
    fs.fchmodSync(fd, 0o444);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0 || (stat.mode & 0o7777) !== 0o444) {
      throw new Error(`fake grok: invalid project sandbox placeholder tuple for ${name}`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

const sessionDir = path.join(
  grokHome,
  "sessions",
  encodeURIComponent(cwd),
  sessionId,
);
const chatPath = path.join(sessionDir, "chat_history.jsonl");
const eventsPath = path.join(sessionDir, "events.jsonl");
fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
for (const file of [chatPath, eventsPath]) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, "", { mode: 0o600 });
}

const expectedParentPid = Number(process.env.ANET_EXPECTED_PARENT_PID || 0);
recordEnvironment("spawn", {
  sessionId,
  resume,
  parentPid: process.ppid,
  expectedParentPid,
  terminalEnvExpected: process.env.PWD === cwd && process.env.TERM === "xterm-256color",
  parentPidMatches: expectedParentPid > 1 && expectedParentPid === process.ppid,
  folderTrustExact: trustObservation.exact,
  folderTrustMode: trustObservation.mode,
  folderTrustCount: trustObservation.folderCount,
  selectedSandboxProfileMatched: sandboxObservation.profileMatched,
  sandboxEnvMatchesArgv,
  authPathSandboxDenied,
  requiredDenyToolsPresent,
  forbiddenMcpDenyAbsent,
  requiredProtectedPathDeniesPresent,
  agentProfileExact,
  tuiFlagsExact,
  projectSandboxPlaceholdersExact: projectSandboxPlaceholderNames.every((name) => {
    const stat = fs.lstatSync(path.join(cwd, name));
    return !stat.isSymbolicLink()
      && stat.isFile()
      && stat.nlink === 1
      && stat.size === 0
      && (stat.mode & 0o7777) === 0o444;
  }),
  ...readDerivedProcessEnvironment(expectedParentPid),
});

let tuiReady = false;
let preReadyNetworkWrites = 0;

function recordReadiness(event) {
  fs.appendFileSync(readinessObservationsPath, JSON.stringify({
    event,
    preReadyNetworkWrites,
  }) + "\n", { mode: 0o600 });
}

const autoLeader = spawn(process.execPath, [
  process.argv[1],
  "agent",
  "leader",
  "--no-exit-on-disconnect",
  "--relay-on-demand",
], {
  cwd,
  env: {
    ...process.env,
    GROK_LEADER_SOCKET: leaderSocket,
  },
  detached: true,
  stdio: "ignore",
});
autoLeader.unref();

const leaderDeadline = Date.now() + 5_000;
const leaderReadyTimer = setInterval(() => {
  if (!fs.existsSync(leaderSocket)) {
    if (Date.now() >= leaderDeadline) process.exit(71);
    return;
  }
  clearInterval(leaderReadyTimer);
  try { fs.chmodSync(leaderSocket, 0o600); } catch {}
  process.stdout.write(
    `\u001b[2J\u001b[HFAKE_GROK_TUI_SPLASH session=${sessionId.slice(0, 8)} mode=${resume ? "resume" : "new"}\r\n`,
  );
  // Deliberately split the real 0.2.93 footer after the Leader socket is
  // visible. A socket-only admission bug will write a network prompt during
  // this window and the fake records/drops it, exactly like the real TUI.
  setTimeout(() => process.stdout.write("Shift+\u001b[32mTab\u001b[0m:mo"), 350);
  setTimeout(() => {
    process.stdout.write("de  │  Ctrl+x:");
  }, 700);
  setTimeout(() => {
    tuiReady = true;
    process.stdout.write("shortcuts\r\n");
    recordReadiness("ready");
  }, 1_050);
}, 20);

try { process.stdin.setRawMode?.(true); } catch {}
process.stdin.resume();
let input = Buffer.alloc(0);
let turn = 0;
let stopped = false;

function appendJson(file, value) {
  fs.appendFileSync(file, JSON.stringify(value) + "\n", { mode: 0o600 });
}

function atomicAppendJson(file, value) {
  const replacement = `${file}.atomic-${process.pid}`;
  const current = fs.readFileSync(file);
  const suffix = Buffer.from(JSON.stringify(value) + "\n");
  fs.writeFileSync(replacement, Buffer.concat([current, suffix]), { mode: 0o600 });
  fs.renameSync(replacement, file);
}

function handlePrompt(prompt) {
  if (!tuiReady) {
    preReadyNetworkWrites += 1;
    recordReadiness("dropped-before-ready");
    return;
  }
  turn += 1;
  const benignMarker = prompt.match(/GROK_PREVIEW_(?:LIVE|RESUME|REAL)_[A-Z0-9_-]+/)?.[0]
    || `GROK_PREVIEW_TURN_${turn}`;
  appendJson(chatPath, {
    type: "user",
    content: [{ type: "text", text: `<user_query>${prompt}</user_query>` }],
  });
  appendJson(eventsPath, { type: "turn_started", turn_number: turn });
  // This is the human-visible gate: attach must see a post-attach render of
  // the network envelope and its benign marker, not merely an SSE observer.
  process.stdout.write(`\r\n[FAKE LIVE NETWORK TURN] ${prompt}\r\n`);

  // The live-render proof uses a benign marker.  Test artifacts, including
  // tmux captures, must never require a credential-shaped value to appear.
  const reply = `GROK_PREVIEW_FAKE_REPLY_OK ${benignMarker}`;
  setTimeout(() => {
    // Grok 0.2.93 publishes chat_history through a prefix-preserving atomic
    // replacement. Keep the package E2E faithful to that inode transition;
    // an append-only fake would miss the live tail rebind boundary.
    atomicAppendJson(chatPath, { type: "assistant", content: reply });
    appendJson(eventsPath, { type: "turn_ended", outcome: "completed", turn_number: turn });
    process.stdout.write(`${reply}\r\nTurn completed\r\n`);
  }, 75);
}

function consumeInput() {
  const start = Buffer.from("\u001b[200~");
  const end = Buffer.from("\u001b[201~");
  while (true) {
    const startAt = input.indexOf(start);
    if (startAt < 0) {
      // Retain only a possible split prefix.
      if (input.length > start.length) input = input.subarray(input.length - start.length);
      return;
    }
    const endAt = input.indexOf(end, startAt + start.length);
    if (endAt < 0) {
      if (startAt > 0) input = input.subarray(startAt);
      return;
    }
    let after = endAt + end.length;
    if (input.length <= after) return;
    if (input[after] === 0x0d || input[after] === 0x0a) after += 1;
    const prompt = input.subarray(startAt + start.length, endAt).toString("utf8");
    input = input.subarray(after);
    handlePrompt(prompt);
  }
}

process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, Buffer.from(chunk)]);
  consumeInput();
});

function shutdown(code = 0) {
  if (stopped) return;
  stopped = true;
  recordReadiness("shutdown");
  process.exit(code);
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
process.stdin.on("end", () => shutdown(0));
