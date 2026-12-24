// Real V1 release, real ACP stdio and production runtime. Only the model is local.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openOpencodeRuntime, opencodeThink } from "./agent-node/src/runtime/opencode-acp/runtime";
import { startModel } from "./model";

class Assertion extends Error {}
function check(ok: boolean, label: string) {
  if (!ok) throw new Assertion(label);
  console.log("PASS " + label);
}

function pids(): number[] {
  const p = spawnSync("pgrep", ["-f", "(^|/)opencode(\\.exe)?([[:space:]]|$)"], { encoding: "utf8" });
  if (p.status === 1) return [];
  if (p.status !== 0) throw new Error("pgrep failed");
  return p.stdout.trim().split(/\s+/).map(Number);
}

const provider = startModel();
const cwd = join(tmpdir(), "project");
const version = process.env.OPENCODE_VERSION_UNDER_TEST;
const options = {
  cwd, binarySearchPath: process.env.PATH, expectedVersion: version,
  log: () => {}, warn: () => {}, // no vendor logs or environment in the report
};
const free = "opencode/deepseek-v4-flash-free";
function prepare(name: string, model: string) {
  const workDir = join(tmpdir(), name);
  const dir = join(workDir, ".config", "opencode");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "opencode.json"), JSON.stringify({ ...provider.config, model }), { mode: 0o600 });
  return workDir;
}

let stage = "version probe";
async function run() {
  mkdirSync(cwd);
  const safeDir = prepare("safe", free);
  let spawned = false, rejected = false;
  try {
    const unexpected = await openOpencodeRuntime({
      ...options, workDir: safeDir, expectedVersion: "0.0.0", onClient: () => { spawned = true; },
    });
    await unexpected.client.stop();
  } catch (err) {
    rejected = err instanceof Error && err.message.startsWith("unsupported opencode version 0.0.0;");
  }
  check(rejected && !spawned && pids().length === 0, "unsupported pin rejected before spawn");

  // Inspect the effective config of a real default-policy session. Supplying
  // a custom provider here must not enable a loopback (or any other) override.
  stage = "safe session";
  const safe = await openOpencodeRuntime({ ...options, workDir: safeDir });
  let configRoot: string;
  try {
    const pid = safe.client.processId!;
    check(pids().includes(pid) && /^ses_.+/.test(safe.sessionId), "safe ACP session");
    const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    const key = "XDG_CONFIG_HOME=";
    configRoot = env.find(s => s.startsWith(key))!.slice(key.length);
    const cfg = JSON.parse(readFileSync(join(configRoot, "opencode/opencode.json"), "utf8"));
    check(env.includes("OPENCODE_PURE=1") && env.includes("OPENCODE_DISABLE_PROJECT_CONFIG=true") &&
      cfg.model === free && !cfg.provider?.test226 && cfg.tools.bash === false &&
      cfg.permission.bash === "deny" && provider.turns() === 0, "safe selector and isolation");
  } finally {
    await safe.client.stop();
  }
  check(!existsSync(dirname(configRoot)) && !safe.client.isRunning && !pids().length, "safe launch cleanup");

  // Only the empty disposable project opts into custom provider configuration.
  stage = "loopback session";
  const start = performance.now();
  const workDir = prepare("fixture", provider.config.model);
  const saved: string[] = [], events: string[] = [];
  let exits = 0, liveChunks = 0;
  const runtime = await openOpencodeRuntime({
    ...options, workDir, unsafeTools: true, model: provider.config.model,
    onSession: id => { saved.push(id); }, onExit: () => { exits++; },
  });
  const { client, sessionId } = runtime;
  try {
    const pid = client.processId!;
    check(client.isRunning && pids().includes(pid) &&
      readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes("acp"), "real ACP child");
    check(/^ses_.+/.test(sessionId) && saved.length === 1 && saved[0] === sessionId, "session/new persisted");
    stage = "session/prompt";
    const result = await opencodeThink(runtime, {
      ...options, workDir, sessionId, prompt: provider.prompt, idleTimeoutMs: 180_000,
      onSubmitted: () => events.push("submitted"),
      onConsumed: () => events.push("consumed"),
      onLiveUpdate: u => { if (u.sessionUpdate === "agent_message_chunk") liveChunks++; },
    });
    check(provider.turns() === 1 && !result.rescued && result.sessionId === sessionId, "single correlated prompt");
    check(events.join(",") === "submitted,consumed", "submitted then consumed once");
    check(result.state.chunks > 0 && result.state.chunks === liveChunks, "live message chunks");
    check(/[A-Za-z]/.test(result.replyText) && result.replyText === provider.answer, "exact nonempty reply");
    check(result.state.promptComplete && result.state.lastStopReason === "end_turn", "terminal end_turn");
  } finally {
    await client.stop();
  }
  check(exits === 1 && !client.isRunning && pids().length === 0, "one exit and no orphan");
  check(performance.now() - start < 180_000, "turn under three minutes");
}

try {
  await run();
} catch (err) {
  console.error(err instanceof Assertion ? "FAIL: " + err.message : "ERROR: " + stage);
  process.exitCode = err instanceof Assertion ? 1 : 2;
} finally {
  provider.stop();
}
