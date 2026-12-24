// Real OpenCode ACP runtime and stdio transport, with a package-owned mock child.
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOpencodeRuntime, opencodeThink } from "../../agent-node/src/runtime/opencode-acp/runtime";

const binary = "/opt/mock-global/node_modules/opencode-ai/bin/opencode.exe";
const launchBase = `/run/user/${process.getuid!()}`;

const roots = () => readdirSync(launchBase).filter(name => name.startsWith(".anet-opencode-launch-"));
let released = 0;

class AssertionFailure extends Error {}

function check(label: string, ok: boolean) {
  if (!ok) throw new AssertionFailure(label);
  console.log("PASS " + label);
}

async function turn(prompt: string, sessionId?: string) {
  const workDir = mkdtempSync(join(tmpdir(), "project-"));
  const warnings: string[] = [];
  const sessions: string[] = [];
  let exits = 0;
  let starts = 0;
  const log = () => {};
  const warn = (message: string) => warnings.push(message);
  const runtime = await openOpencodeRuntime({
    cwd: workDir, workDir, binary, expectedVersion: "1.18.34", sessionId, log, warn,
    onSession: id => { sessions.push(id); },
    onExit: () => { exits++; },
  });
  // The fixture emits one available_commands_update per prompt, including
  // the recovery query. Count actual frames rather than inferring from text.
  runtime.client.on("notification", n => {
    if (n.method === "session/update" && n.params?.update?.sessionUpdate === "available_commands_update") {
      starts++;
    }
  });
  try {
    if (!runtime.client.isRunning || roots().length !== 1) throw new Error("expected one active ACP launch");
    const outcome = await opencodeThink(runtime, {
      prompt, cwd: workDir, workDir, sessionId: runtime.sessionId,
      idleTimeoutMs: 10_000, log, warn,
    });
    return { ...outcome, starts, warnings, sessions };
  } catch (e) {
    if (prompt !== "fail prompt" || !(e instanceof Error) || !e.message.includes("mock terminal failure")) throw e;
    // Check BEFORE the harness cleanup can hide a missing runtime teardown.
    check("S-error failed prompt discards child", !runtime.client.isRunning && exits === 1);
    return null;
  } finally {
    await runtime.client.stop();
    if (runtime.client.isRunning || exits !== 1 || roots().length !== 0) {
      throw new Error("ACP child or private launch root survived teardown");
    }
    released++;
  }
}

async function main() {
  const happy = (await turn("hi"))!;
  check("S-happy replyText", happy.replyText === "hello world");
  check("S-happy rescued", happy.rescued === false && happy.starts === 1);
  check("S-happy chunks", happy.state.chunks === 2);
  check("S-happy stopReason", happy.state.promptComplete && happy.state.lastStopReason === "end_turn");
  const usage = happy.state.usage;
  check("S-happy terminal usage", usage?.inputTokens === 10 && usage.outputTokens === 2 &&
    usage.totalTokens === 12 && usage.thoughtTokens === 2);

  const thinking = (await turn("think only"))!;
  check("S-thinking replyText", thinking.replyText === "hello world");
  check("S-thinking rescued", thinking.rescued === true && thinking.starts === 2);
  check("S-thinking thoughtText", thinking.thoughtText === "Analyzing request." &&
    thinking.state.thoughtChunks === 2 && thinking.state.chunks === 0);

  const stale = (await turn("hi", "ses_stale_from_prior_boot"))!;
  check("S-load-fails replyText", stale.replyText === "hello world");
  const lost = stale.warnings.filter(w => w.includes("session lost on restart"));
  check("S-load-fails lost-session warning", lost.length === 1 && lost[0].includes("session not found (mock)"));
  check("S-load-fails fresh session", stale.sessionId === "ses_mock_new" &&
    stale.sessions.length === 1 && stale.sessions[0] === stale.sessionId && stale.starts === 1);

  const loaded = (await turn("hi", "ses_saved"))!;
  check("S-resume existing session", loaded.sessionId === "ses_saved" &&
    loaded.sessions.length === 1 && loaded.sessions[0] === loaded.sessionId);
  check("S-resume no fallback", loaded.replyText === "hello world" &&
    loaded.starts === 1 && !loaded.rescued && loaded.warnings.length === 0);

  process.env.ANET_DISABLE_383_REPROMPT = "1";
  try {
    const disabled = (await turn("think only"))!;
    check("S-disabled no rescue", disabled.starts === 1 && disabled.rescued === false);
    check("S-disabled thoughts stay private", disabled.replyText === "" && disabled.thoughtText === "Analyzing request.");
  } finally {
    delete process.env.ANET_DISABLE_383_REPROMPT;
  }

  check("S-error no success reply", (await turn("fail prompt")) === null);
  check("S-lifecycle all children and launch roots released", released === 6);
}

main().catch(e => {
  if (e instanceof AssertionFailure) {
    console.error("FAIL: " + e.message);
    process.exitCode = 1;
  } else {
    console.error("Harness error:", e instanceof Error ? e.message : "unknown ACP failure");
    process.exitCode = 2;
  }
});
