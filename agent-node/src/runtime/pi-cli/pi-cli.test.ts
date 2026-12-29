import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeBucket } from "../../goals/store.js";
import { resolveReportedSessionId } from "../reported-session-id.js";
import { probeRuntimeReadiness, requiredCliStatus, type ReadinessDeps } from "../runtime-readiness.js";
import { resolveNodeBillingMode } from "../turn-token-usage.js";
import {
  buildPiCliArgs,
  checkPiReadiness,
  clearPiReadinessCache,
  parsePiVersion,
  PiExecutionError,
  PiJsonlLineSplitter,
  PiStreamAccumulator,
  PiTurnCancelledError,
  PiTurnTimeoutError,
  runPiCliTurn,
  type PiProgressEvent,
  type PiTokenUsage,
} from "./index.js";

const temps: string[] = [];

function makeTempDir(prefix = "anet-pi-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/**
 * Create a standalone executable fake `pi` script powered by Node/Bun so tests
 * exercise real child process spawning, stdin piping, JSONL streaming, session
 * resume args, non-zero exit handling, idle timeouts, and SIGTERM cancellation.
 */
function writeFakePiBin(dir: string, scriptBody: string, filename = "fake-pi.mjs"): string {
  const target = join(dir, filename);
  const full = `#!/usr/bin/env node\n${scriptBody}\n`;
  writeFileSync(target, full, { mode: 0o755 });
  chmodSync(target, 0o755);
  return target;
}

afterAll(() => {
  clearPiReadinessCache();
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

// ── Protocol & argument builder ─────────────────────────────────────────────

describe("pi-cli protocol & arg builder", () => {
  test("buildPiCliArgs builds verified Pi CLI flags and skips invalid thinking levels", () => {
    expect(buildPiCliArgs()).toEqual(["--mode", "json"]);
    expect(
      buildPiCliArgs({
        sessionId: "sess-123",
        sessionDir: "/tmp/pi-sessions",
        noSession: true, // ignored when sessionId is set
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        thinking: "high",
        appendSystemPrompt: "Be concise.",
        tools: ["read", "bash", "edit"],
      }),
    ).toEqual([
      "--mode", "json",
      "--session-dir", "/tmp/pi-sessions",
      "--session", "sess-123",
      "--provider", "anthropic",
      "--model", "claude-sonnet-4-5",
      "--thinking", "high",
      "--append-system-prompt", "Be concise.",
      "--tools", "read,bash,edit",
    ]);

    expect(
      buildPiCliArgs({
        noSession: true,
        thinking: "not-a-valid-level",
        noTools: true,
      }),
    ).toEqual(["--mode", "json", "--no-session", "--no-tools"]);
  });

  test("PiJsonlLineSplitter splits strictly on LF and preserves U+2028/U+2029 inside JSON", () => {
    const splitter = new PiJsonlLineSplitter();
    const withUnicodeSep = JSON.stringify({ type: "session", id: "s1", note: "a\u2028b\u2029c" });
    const out1 = splitter.push(withUnicodeSep.slice(0, 15));
    expect(out1).toEqual([]);
    const out2 = splitter.push(`${withUnicodeSep.slice(15)}\r\n{"type":"agent_start"}\n{"partial":`);
    expect(out2).toEqual([withUnicodeSep, '{"type":"agent_start"}']);
    expect(JSON.parse(out2[0]!).note).toBe("a\u2028b\u2029c");
    expect(splitter.flush()).toEqual(['{"partial":']);
  });

  test("PiStreamAccumulator extracts session, multi-turn text, and sums usage without double counting", () => {
    const acc = new PiStreamAccumulator();
    const events: PiProgressEvent[] = [];
    const feed = (obj: unknown) => {
      const ev = acc.consumeLine(JSON.stringify(obj));
      if (ev) events.push(ev);
    };

    feed({ type: "session", version: 3, id: "pi-sess-aaa", timestamp: "2026-12-29T00:00:00.000Z", cwd: "/repo" });
    feed({ type: "agent_start" });
    feed({ type: "turn_start" });
    feed({ type: "message_start", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", content: [] } });
    feed({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "checking..." } });
    feed({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        content: [{ type: "toolCall", id: "tc_1", name: "read", arguments: { path: "README.md" } }],
        stopReason: "toolUse",
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 135, cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } },
      },
    });
    feed({ type: "tool_execution_start", toolCallId: "tc_1", toolName: "read", args: { path: "README.md" } });
    feed({ type: "tool_execution_end", toolCallId: "tc_1", toolName: "read", result: { content: [] }, isError: false });
    feed({
      type: "turn_end",
      message: {
        role: "assistant",
        content: [],
        stopReason: "toolUse",
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 135, cost: { total: 0.003 } },
      },
      toolResults: [],
    });

    // Second turn inside same run
    feed({ type: "turn_start" });
    feed({ type: "message_start", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", content: [] } });
    feed({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Final " } });
    feed({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "answer." } });
    const finalMsg = {
      role: "assistant",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      content: [{ type: "text", text: "Final answer." }],
      stopReason: "stop",
      usage: { input: 200, output: 50, cacheRead: 40, cacheWrite: 0, totalTokens: 290, cost: { total: 0.007 } },
    };
    feed({ type: "message_end", message: finalMsg });
    feed({ type: "turn_end", message: finalMsg, toolResults: [] });
    feed({ type: "agent_end", messages: [finalMsg] });

    const summary = acc.finish();
    expect(summary.sessionId).toBe("pi-sess-aaa");
    expect(summary.replyText).toBe("Final answer.");
    expect(summary.stopReason).toBe("stop");
    expect(summary.model).toBe("claude-sonnet-4-5");
    expect(summary.provider).toBe("anthropic");
    expect(summary.usage).toEqual({
      inputTokens: 300,
      outputTokens: 70,
      cacheReadTokens: 50,
      cacheWriteTokens: 5,
      totalTokens: 425,
      costUsd: 0.01,
      turns: 2,
      model: "claude-sonnet-4-5",
      provider: "anthropic",
    });
    expect(events.map((e) => e.kind)).toEqual([
      "session",
      "agent_start",
      "turn_start",
      "thinking_delta",
      "tool_start",
      "tool_end",
      "turn_start",
      "text_delta",
      "text_delta",
    ]);
  });
});

// ── Health / readiness probe ────────────────────────────────────────────────

describe("pi-cli readiness probe", () => {
  test("parsePiVersion extracts semver strings", () => {
    expect(parsePiVersion("0.73.1\n")).toBe("0.73.1");
    expect(parsePiVersion("pi v0.73.1-beta.2")).toBe("0.73.1-beta.2");
    expect(parsePiVersion("no version here")).toBeNull();
  });

  test("checkPiReadiness succeeds, caches within TTL, and reports missing binary cleanly", () => {
    clearPiReadinessCache();
    const dir = makeTempDir("anet-pi-ready-");
    const bin = writeFakePiBin(
      dir,
      `if (process.argv.includes("--version")) { console.log("0.73.1"); process.exit(0); }`,
    );

    let now = 1_000;
    const r1 = checkPiReadiness(bin, { now: () => now, ttlMs: 60_000 });
    expect(r1.ok).toBe(true);
    expect(r1.version).toBe("0.73.1");

    // Replace binary with failing script to verify cache hit before TTL expires
    writeFakePiBin(dir, `process.exit(1);`);
    now += 10_000;
    const rCached = checkPiReadiness(bin, { now: () => now, ttlMs: 60_000 });
    expect(rCached.ok).toBe(true);
    expect(rCached.version).toBe("0.73.1");

    // Bypass cache -> sees failure
    const rFresh = checkPiReadiness(bin, { bypassCache: true, now: () => now });
    expect(rFresh.ok).toBe(false);
    expect(rFresh.version).toBeNull();

    // Missing binary -> ENOENT with userReplyText
    const rMissing = checkPiReadiness(join(dir, "definitely-missing-pi-bin"), { bypassCache: true });
    expect(rMissing.ok).toBe(false);
    expect(rMissing.missingBinary).toBe(true);
    expect(rMissing.userReplyText).toContain("Pi CLI");
  });

  test("runtime-readiness probeRuntimeReadiness & requiredCliStatus recognize pi-cli", async () => {
    const fakeDeps: ReadinessDeps = {
      platform: "linux",
      home: "/home/tester",
      childEnv: { PATH: "/usr/local/bin", HOME: "/home/tester", ANTHROPIC_API_KEY: "sk-test" },
      daemonEnv: { PATH: "/usr/local/bin" },
      fileExists: () => false,
      resolveOnPath: (bin) => (bin === "pi" ? "/usr/local/bin/pi" : null),
      execVersion: async () => ({ kind: "ok", stdout: "0.73.1\n" }),
      httpHead: async () => "reachable",
      codexSharedCount: () => 0,
      now: () => Date.parse("2026-12-29T00:00:00Z"),
    };

    const readiness = await probeRuntimeReadiness(["pi-cli"], fakeDeps);
    expect(readiness["pi-cli"]?.ok).toBe(true);
    expect(readiness["pi-cli"]?.state).toBe("ready");
    expect(readiness["pi-cli"]?.version).toBe("0.73.1");

    const cliStatus = await requiredCliStatus("pi-cli", "/usr/local/bin", fakeDeps.childEnv, fakeDeps, 2_000);
    expect(cliStatus).toEqual({ cli: "found", command: "pi", version: "0.73.1" });
  });
});

// ── End-to-end fake `pi` subprocess harness ─────────────────────────────────

describe("runPiCliTurn with fake pi executable", () => {
  test("handles normal reply, streaming deltas, tool events, stdin prompt with @/- prefix, and multi-turn session resume", async () => {
    const dir = makeTempDir("anet-pi-e2e-");
    const fakePi = writeFakePiBin(
      dir,
      `
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const modeIdx = args.indexOf("--mode");
if (modeIdx === -1 || args[modeIdx + 1] !== "json") {
  console.error("expected --mode json");
  process.exit(2);
}
const sessionIdx = args.indexOf("--session");
const incomingSession = sessionIdx !== -1 ? args[sessionIdx + 1] : null;
const modelIdx = args.indexOf("--model");
const model = modelIdx !== -1 ? args[modelIdx + 1] : "claude-sonnet-4-5";

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;
prompt = prompt.trim();

const stateFile = join(${JSON.stringify(dir)}, "sessions.json");
const store = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const sessionId = incomingSession || "pi-sess-001";
const history = store[sessionId] || [];
history.push(prompt);
store[sessionId] = history;
writeFileSync(stateFile, JSON.stringify(store));

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() });
emit({ type: "agent_start" });
emit({ type: "turn_start" });
emit({ type: "message_start", message: { role: "assistant", provider: "anthropic", model, content: [] } });
emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "echo ok" } });
emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [] }, isError: false });

const reply = incomingSession
  ? "Resumed(" + incomingSession + ") turns=" + history.length + " prev=" + history[0] + " cur=" + prompt
  : "Fresh(" + sessionId + ") echo=" + prompt;

emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply.slice(0, 8) } });
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: reply.slice(8) } });
const finalMsg = {
  role: "assistant",
  provider: "anthropic",
  model,
  content: [{ type: "text", text: reply }],
  stopReason: "stop",
  usage: { input: 120, output: 30, cacheRead: 15, cacheWrite: 0, totalTokens: 165, cost: { total: 0.004 } },
};
emit({ type: "message_end", message: finalMsg });
emit({ type: "turn_end", message: finalMsg, toolResults: [] });
emit({ type: "agent_end", messages: [finalMsg] });
`,
    );

    const seenSessions: string[] = [];
    const seenProgress: PiProgressEvent[] = [];
    const seenUsages: PiTokenUsage[] = [];
    let submitted = 0;
    let consumed = 0;

    // Turn 1: prompt starts with `@` and `-` to verify stdin delivery never confuses Pi arg parser
    const turn1 = await runPiCliTurn({
      binary: fakePi,
      cwd: dir,
      prompt: "@commhub - remember code ALPHA-99",
      model: "anthropic/claude-sonnet-4-5",
      onSession: (id) => seenSessions.push(id),
      onProgress: (ev) => seenProgress.push(ev),
      onUsage: (u) => seenUsages.push(u),
      onSubmitted: () => { submitted += 1; },
      onConsumed: () => { consumed += 1; },
    });

    expect(turn1.sessionId).toBe("pi-sess-001");
    expect(turn1.replyText).toBe("Fresh(pi-sess-001) echo=@commhub - remember code ALPHA-99");
    expect(turn1.stopReason).toBe("stop");
    expect(turn1.model).toBe("anthropic/claude-sonnet-4-5");
    expect(turn1.usage?.totalTokens).toBe(165);
    expect(seenSessions).toEqual(["pi-sess-001"]);
    expect(submitted).toBe(1);
    expect(consumed).toBe(1);
    expect(seenProgress.some((e) => e.kind === "tool_start" && e.toolName === "bash")).toBe(true);
    expect(seenProgress.filter((e) => e.kind === "text_delta").map((e) => e.delta).join("")).toBe(turn1.replyText);
    expect(seenUsages).toHaveLength(1);

    // Turn 2: resume with captured sessionId
    const turn2 = await runPiCliTurn({
      binary: fakePi,
      cwd: dir,
      sessionId: turn1.sessionId,
      prompt: "what was the code?",
    });

    expect(turn2.sessionId).toBe("pi-sess-001");
    expect(turn2.replyText).toContain("Resumed(pi-sess-001) turns=2");
    expect(turn2.replyText).toContain("ALPHA-99");
  });

  test("surfaces non-zero exit & model errors cleanly and redacts secrets in stderr", async () => {
    const dir = makeTempDir("anet-pi-err-");
    const fakeSecret = "sk-ant-FAKEsecretKey0123456789abcdefghijklMNOP";

    const failExitBin = writeFakePiBin(
      dir,
      `console.error("auth failed with key ${fakeSecret}"); process.exit(2);`,
      "fail-exit.mjs",
    );

    let err1: unknown;
    try {
      await runPiCliTurn({ binary: failExitBin, cwd: dir, prompt: "hi" });
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(PiExecutionError);
    expect((err1 as PiExecutionError).code).toBe("PI_NONZERO_EXIT");
    expect((err1 as PiExecutionError).exitCode).toBe(2);
    expect((err1 as PiExecutionError).message).not.toContain(fakeSecret);
    expect((err1 as PiExecutionError).stderrText).not.toContain(fakeSecret);

    const modelErrorBin = writeFakePiBin(
      dir,
      `
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ type: "session", version: 3, id: "pi-sess-err" });
emit({
  type: "message_end",
  message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 rate limit exceeded" },
});
emit({ type: "agent_end", messages: [] });
process.exit(0);
`,
      "model-err.mjs",
    );

    let err2: unknown;
    try {
      await runPiCliTurn({ binary: modelErrorBin, cwd: dir, prompt: "hi" });
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(PiExecutionError);
    expect((err2 as PiExecutionError).code).toBe("PI_MODEL_ERROR");
    expect((err2 as PiExecutionError).message).toContain("429 rate limit exceeded");
  });

  test("cancels active turn via AbortSignal with SIGTERM and preserves partialText", async () => {
    const dir = makeTempDir("anet-pi-abort-");
    const slowPi = writeFakePiBin(
      dir,
      `
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.on("SIGTERM", () => process.exit(143));
emit({ type: "session", version: 3, id: "pi-sess-slow" });
emit({ type: "agent_start" });
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Partial chunk" } });
setInterval(() => {}, 1000);
`,
    );

    const ac = new AbortController();
    let sawDelta = false;
    let err: unknown;
    try {
      await runPiCliTurn({
        binary: slowPi,
        cwd: dir,
        prompt: "long job",
        signal: ac.signal,
        killGraceMs: 200,
        onProgress: (ev) => {
          if (ev.kind === "text_delta" && !sawDelta) {
            sawDelta = true;
            ac.abort();
          }
        },
      });
    } catch (e) {
      err = e;
    }

    expect(sawDelta).toBe(true);
    expect(err).toBeInstanceOf(PiTurnCancelledError);
    expect((err as PiTurnCancelledError).partialText).toBe("Partial chunk");
  });

  test("enforces idle timeout and rejects with PiTurnTimeoutError", async () => {
    const dir = makeTempDir("anet-pi-timeout-");
    const silentPi = writeFakePiBin(
      dir,
      `
process.on("SIGTERM", () => process.exit(143));
setInterval(() => {}, 1000);
`,
    );

    let err: unknown;
    try {
      await runPiCliTurn({
        binary: silentPi,
        cwd: dir,
        prompt: "hang",
        timeoutMs: 180,
        killGraceMs: 150,
      });
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(PiTurnTimeoutError);
    expect((err as PiTurnTimeoutError).timeoutMs).toBe(180);
  });
});

// ── agent-node CLI registration & runtime helpers ───────────────────────────

describe("agent-node pi-cli registration & help", () => {
  const CLI = join(import.meta.dir, "..", "..", "cli.ts");

  const runAgentNode = (args: string[]): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      const child = spawn("bun", [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* gone */ }
        resolve({ code: null, out });
      }, 15_000);
      child.stdout.on("data", (d) => { out += String(d); });
      child.stderr.on("data", (d) => { out += String(d); });
      child.on("exit", (code) => { clearTimeout(timer); resolve({ code, out }); });
      child.on("error", () => { clearTimeout(timer); resolve({ code: null, out }); });
    });

  test("agent-node --help documents pi-cli alongside existing runtimes", async () => {
    const res = await runAgentNode(["--help"]);
    expect(res.code).toBe(0);
    const runtimeLine = res.out.split(/\r?\n/).find((l) => /--runtime <type>/.test(l)) ?? "";
    expect(runtimeLine).toContain("pi-cli");
    expect(res.out).toContain("Pi Coding Agent");
    expect(res.out).toContain('pi --mode json');
  }, 20_000);

  test("runtime helpers classify pi-cli and pi aliases cleanly", () => {
    expect(runtimeBucket("pi-cli")).toBe("pi");
    expect(runtimeBucket("pi")).toBe("pi");
    expect(runtimeBucket("pi-coding-agent")).toBe("pi");

    expect(
      resolveReportedSessionId({
        phase: "register",
        runtime: "pi",
        piSessionId: "pi-sess-99",
        fallbackSessionId: "old-sess",
      }),
    ).toBe("pi-sess-99");
    expect(
      resolveReportedSessionId({
        phase: "report_status",
        runtime: "pi",
        fallbackSessionId: "boot-sess",
      }),
    ).toBe("boot-sess");

    expect(resolveNodeBillingMode({ runtime: "pi", env: { ANTHROPIC_API_KEY: "sk-test" } })).toBe("api");
    expect(resolveNodeBillingMode({ runtime: "pi", env: {} })).toBe("unknown");
  });
});
