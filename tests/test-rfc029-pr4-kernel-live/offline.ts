import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const workDir = join(tmpdir(), "node");
let stage = "config";

const opts = {
  cwd, workDir, binarySearchPath: process.env.PATH,
  expectedVersion: process.env.OPENCODE_VERSION_UNDER_TEST,
  log: () => {}, warn: () => {},
};

async function prompt(runtime: Awaited<ReturnType<typeof openOpencodeRuntime>>, index: number) {
  const label = ["first", "followup", "restart"][index];
  const { sessionId } = runtime;
  const events: string[] = [], chunks: string[] = [];
  stage = label + " prompt";
  const result = await opencodeThink(runtime, {
    ...opts, sessionId, prompt: provider.prompts[index], idleTimeoutMs: 180_000,
    onSubmitted: () => events.push("submitted"),
    onConsumed: () => events.push("consumed"),
    onLiveUpdate: u => {
      if (u.sessionUpdate === "agent_message_chunk") chunks.push((u.content as { text: string }).text);
    },
  });
  check(!result.rescued && result.sessionId === sessionId && provider.turns.length === index + 1,
    label + " one correlated prompt");
  check(provider.turns[index].history, label + " ordered conversation");
  check(provider.turns[index].model === provider.models[index === 2 ? 1 : 0], label + " selected model");
  check(events.join(",") === "submitted,consumed", label + " submitted then consumed once");
  check(chunks.length > 0 && chunks.length === result.state.chunks &&
    chunks.join("") === provider.answers[index], label + " exact live chunks");
  check(/[A-Za-z]/.test(result.replyText) && result.replyText === provider.answers[index], label + " exact reply");
  check(result.state.promptComplete && result.state.lastStopReason === "end_turn", label + " terminal end_turn");
}

// Each child has a private launch-scoped database. With this OpenCode pin
// session/load must fail visibly before session/new replaces the saved ID.
async function launch(previous?: { sessionId: string; pid: number }) {
  const label = previous ? "restart" : "initial";
  const start = performance.now();
  const saved: string[] = [], losses: string[] = [];
  let exits = 0;
  stage = label + " open";
  // Only the empty isolated project may read the custom loopback provider.
  const runtime = await openOpencodeRuntime({
    ...opts, unsafeTools: true, sessionId: previous?.sessionId,
    model: "pr4/" + provider.models[previous ? 1 : 0],
    warn: line => { if (line.includes("session lost on restart")) losses.push(line); },
    onSession: id => { saved.push(id); }, onExit: () => { exits++; },
  });
  const { client, sessionId } = runtime;
  const pid = client.processId!;
  try {
    check(client.isRunning && pid !== previous?.pid && pids().includes(pid) &&
      readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes("acp"), label + " real ACP child");
    check(previous ? losses.length === 1 &&
      losses[0].includes(`session/load(${previous.sessionId.slice(0, 12)}...) failed (opencode ACP error`) &&
      losses[0].includes("falling back to session/new") : !losses.length, label + " explicit load policy");
    check(/^ses_.+/.test(sessionId) && sessionId !== previous?.sessionId, label + " fresh session identity");
    check(saved.length === 1 && saved[0] === sessionId, label + " persisted once");
    if (previous) {
      await prompt(runtime, 2);
    } else {
      await prompt(runtime, 0);
      await prompt(runtime, 1);
      check(client.processId === pid && pids().includes(pid) && runtime.sessionId === sessionId,
        "followup same child and session");
    }
  } finally {
    await client.stop();
  }
  check(exits === 1 && !client.isRunning && !pids().length, label + " one exit and no orphan");
  check(performance.now() - start < 180_000, label + " under three minutes");
  return { sessionId: saved[0], pid };
}

try {
  mkdirSync(cwd);
  const config = join(workDir, ".config", "opencode");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  writeFileSync(join(config, "opencode.json"), JSON.stringify(provider.config), { mode: 0o600 });
  const first = await launch();
  await launch(first);
} catch (err) {
  console.error(err instanceof Assertion ? "FAIL: " + err.message : "ERROR: " + stage);
  process.exitCode = err instanceof Assertion ? 1 : 2;
} finally {
  provider.stop();
}
