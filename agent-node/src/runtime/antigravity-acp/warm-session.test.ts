import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachLocalFileLinks } from "../reply-file-links";
import { cancelActiveAcpTurn } from "../acp-runner/active-turn";
import { sanitizeWarmFallbackCause } from "../grok-build-acp/runtime";
import { AcpWarmSessionClosedError, computeAcpWarmContextKey } from "../grok-build-acp/warm-session";
import {
  AgyReplayOnlyError,
  createAgyWarmSessionManager,
  DEFAULT_AGY_PROMPT_DRAIN_MS,
  DEFAULT_AGY_WARM_IDLE_TTL_MS,
  forgetAgyReplayEvidence,
  forgetAgySession,
  rememberAgyReply,
  resolveAgyWarmIdleTtlMs,
  runAgyAcpTurn,
} from "./runtime";

interface MockLogEntry {
  kind: "spawn" | "rpc" | "exit";
  pid: number;
  hasCurrentTaskId?: boolean;
  method?: string;
  params?: Record<string, unknown>;
}

function writeMockAgyBinary(cwd: string): string {
  const script = join(cwd, "fake-agy-warm.js");
  writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require("fs");
const readline = require("readline");
const logFile = process.env.MOCK_LOG_FILE;
const crashCounterFile = process.env.MOCK_CRASH_COUNTER_FILE || "";
const crashOnPrompt = Number(process.env.MOCK_CRASH_ON_PROMPT || "0");
const replayPrevious = process.env.MOCK_REPLAY_PREV === "1";
const replayOnlyOnPrompt = Number(process.env.MOCK_REPLAY_ONLY_ON_PROMPT || "0");
const slowPromptMs = Number(process.env.MOCK_SLOW_PROMPT_MS || "0");
const trailingChunkDelayMs = Number(process.env.MOCK_TRAILING_CHUNK_DELAY_MS || "0");
const cold = process.env.MOCK_COLD_HISTORY ? JSON.parse(fs.readFileSync(process.env.MOCK_COLD_HISTORY, "utf8")) : null;
function sendText(text) {
  send({ jsonrpc: "2.0", method: "session/update", params: {
    sessionId: activeSession, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  } });
}
const emitStderrTag = process.env.MOCK_STDERR_TAG || "";
const rl = readline.createInterface({ input: process.stdin });

function log(entry) {
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}
function send(payload) {
  process.stdout.write(JSON.stringify(payload) + "\\n");
}

log({ kind: "spawn", hasCurrentTaskId: Object.prototype.hasOwnProperty.call(process.env, "CURRENT_TASK_ID") });

let sessionSeq = 0;
let activeSession = "";
let promptSeqInProc = 0;
let previousReplies = [];
let pendingPrompt = null;

rl.on("close", () => {
  log({ kind: "exit" });
  process.exit(0);
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  log({ kind: "rpc", method: req.method, params: req.params });

  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal", name: "OAuth" }] },
    });
    return;
  }
  if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "session/new") {
    sessionSeq += 1;
    activeSession = "agy-warm-sess-" + process.pid + "-" + sessionSeq;
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: activeSession } });
    return;
  }
  if (req.method === "session/load") {
    activeSession = (req.params && req.params.sessionId) || "agy-loaded-sess";
    if (cold && cold.load) sendText(cold.load);
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: activeSession } });
    return;
  }
  if (req.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "session/cancel") {
    if (pendingPrompt) {
      const p = pendingPrompt;
      pendingPrompt = null;
      clearTimeout(p.timer);
      send({ jsonrpc: "2.0", id: p.id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (req.method === "session/prompt") {
    promptSeqInProc += 1;
    if (crashCounterFile && crashOnPrompt > 0) {
      let count = 0;
      try { count = Number(fs.readFileSync(crashCounterFile, "utf8").trim()) || 0; } catch {}
      count += 1;
      fs.writeFileSync(crashCounterFile, String(count));
      if (count === crashOnPrompt) {
        process.exit(1);
      }
    }
    const promptText =
      req.params && Array.isArray(req.params.prompt) && req.params.prompt[0]
        ? String(req.params.prompt[0].text || "")
        : "";
    const finish = () => {
      pendingPrompt = null;
      if (emitStderrTag) {
        process.stderr.write(emitStderrTag + ":" + promptText + "\\n");
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSession,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "thinking:" + promptText },
          },
        },
      });
      const freshReply = "reply[" + promptText + "]@" + process.pid + "#" + promptSeqInProc;
      const isReplayOnly = replayOnlyOnPrompt > 0 && promptSeqInProc === replayOnlyOnPrompt && previousReplies.length >= 2;
      const emittedText = isReplayOnly
        ? previousReplies.join("")
        : (replayPrevious && previousReplies.length > 0
            ? previousReplies.join("") + freshReply
            : freshReply);
      if (!isReplayOnly) {
        previousReplies.push(freshReply);
      }
      for (const chunk of cold ? cold.chunks : [emittedText]) sendText(chunk);
      send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
      if (trailingChunkDelayMs > 0) {
        setTimeout(() => {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: activeSession,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: ":TRAILING_TAIL" },
              },
            },
          });
        }, trailingChunkDelayMs);
      }
    };
    if (slowPromptMs > 0) {
      const timer = setTimeout(finish, slowPromptMs);
      pendingPrompt = { id: req.id, timer };
    } else {
      finish();
    }
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(script, 0o755);
  return script;
}

function readLog(logFile: string): MockLogEntry[] {
  const raw = readFileSync(logFile, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line) as MockLogEntry);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await Bun.sleep(20);
  }
  return !isPidAlive(pid);
}

describe("antigravity-acp warm keep-alive (#6005)", () => {
  test("resolveAgyWarmIdleTtlMs defaults to 60m, supports env override and 0 kill-switch", () => {
    expect(DEFAULT_AGY_WARM_IDLE_TTL_MS).toBe(60 * 60_000);
    expect(resolveAgyWarmIdleTtlMs({})).toBe(60 * 60_000);
    expect(resolveAgyWarmIdleTtlMs({ ANET_AGY_WARM_IDLE_TTL_MS: "60000" })).toBe(60_000);
    expect(resolveAgyWarmIdleTtlMs({ ANET_AGY_WARM_IDLE_TTL_MS: "0" })).toBe(0);
    expect(resolveAgyWarmIdleTtlMs({ ANET_AGY_WARM_IDLE_TTL_MS: "-10" })).toBe(60 * 60_000);
    expect(resolveAgyWarmIdleTtlMs({ ANET_AGY_WARM_IDLE_TTL_MS: "not-a-number" })).toBe(60 * 60_000);
  });

  test("computeAcpWarmContextKey hashes secrets without retaining plaintext and reacts to any context change", () => {
    const base = {
      binary: "agy",
      argv: ["acp"],
      cwd: "/tmp/work",
      model: "gemini-3-pro",
      mcpServers: [{ type: "http" as const, name: "commhub", url: "http://127.0.0.1:9200/mcp", headers: [{ name: "Authorization", value: "Bearer secret-tok-1" }] }],
      protocolVersion: 1,
      authMethodPreference: ["oauth-personal"],
      backendToolsHintEnabled: true,
      env: { SECRET_KEY: "super-secret-value-1" },
    };
    const k1 = computeAcpWarmContextKey(base);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k1).not.toContain("super-secret-value-1");
    expect(k1).not.toContain("secret-tok-1");
    expect(computeAcpWarmContextKey({ ...base })).toBe(k1);
    // Per-turn volatile CURRENT_TASK_ID MUST NOT poison the warm context key (#6005)
    expect(computeAcpWarmContextKey({ ...base, env: { ...base.env, CURRENT_TASK_ID: "task-1" } })).toBe(k1);
    expect(computeAcpWarmContextKey({ ...base, env: { ...base.env, CURRENT_TASK_ID: "task-2" } })).toBe(k1);
    expect(computeAcpWarmContextKey({ ...base, model: "claude-sonnet" })).not.toBe(k1);
    expect(computeAcpWarmContextKey({ ...base, cwd: "/tmp/other" })).not.toBe(k1);
    expect(computeAcpWarmContextKey({ ...base, env: { SECRET_KEY: "super-secret-value-2" } })).not.toBe(k1);
    expect(computeAcpWarmContextKey({
      ...base,
      mcpServers: [{ type: "http", name: "commhub", url: "http://127.0.0.1:9200/mcp", headers: [{ name: "Authorization", value: "Bearer secret-tok-2" }] }],
    })).not.toBe(k1);
  });

  test("1) cold start on turn 1 -> warm reuse on turn 2+ (1 spawn, 1 initialize/session, direct session/prompt, replay stripping & live stream preserved)", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-reuse-"));
    const logFile = join(cwd, "mock.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const sessionIds: string[] = [];

    try {
      const phases1: string[] = [];
      const live1: Record<string, unknown>[] = [];
      const stderr1: string[] = [];
      const t1 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "turn-one",
        model: "gemini-3-pro",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_REPLAY_PREV: "1", MOCK_STDERR_TAG: "diag" },
        onPhase: (p) => phases1.push(p),
        onLiveUpdate: (u) => live1.push(u),
        onStderr: (line) => stderr1.push(line),
        onSession: (id) => { sessionIds.push(id); },
      });

      expect(t1.reusedWarmSession).toBeUndefined();
      expect(t1.replyText).toContain("reply[turn-one]@");
      expect(phases1).toEqual(["spawning", "connecting", "loading_session", "setting_model", "prompting"]);
      expect(live1.some((u) => u.sessionUpdate === "agent_thought_chunk")).toBe(true);
      expect(stderr1).toContain("diag:turn-one");
      expect(warmSession.hasWarmSession()).toBe(true);

      const phases2: string[] = [];
      const live2: Record<string, unknown>[] = [];
      const stderr2: string[] = [];
      const t2 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t1.sessionId,
        prompt: "turn-two",
        model: "gemini-3-pro",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_REPLAY_PREV: "1", MOCK_STDERR_TAG: "diag" },
        onPhase: (p) => phases2.push(p),
        onLiveUpdate: (u) => live2.push(u),
        onStderr: (line) => stderr2.push(line),
        onSession: (id) => { sessionIds.push(id); },
      });

      expect(t2.reusedWarmSession).toBe(true);
      expect(t2.sessionId).toBe(t1.sessionId);
      // Turn 2 skipped spawning/connecting/loading_session/setting_model completely
      expect(phases2).toEqual(["prompting"]);
      // agyStripReplayedPrefix stripped Turn 1's replayed prefix cleanly
      expect(t2.replyText).toStartWith("reply[turn-two]@");
      expect(t2.replyText).not.toContain("reply[turn-one]");
      expect(live2.filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => (u.content as { text: string }).text).join("")).toBe(t2.replyText);
      expect(live2.some((u) => u.sessionUpdate === "agent_thought_chunk")).toBe(true);
      // Turn 1's callbacks did NOT receive Turn 2's events (zero cross-turn leak)
      expect(stderr1).not.toContain("diag:turn-two");
      expect(stderr2).toContain("diag:turn-two");
      expect(sessionIds).toEqual([t1.sessionId, t1.sessionId]);

      const entries = readLog(logFile);
      const spawns = entries.filter((e) => e.kind === "spawn");
      const rpcs = entries.filter((e) => e.kind === "rpc").map((e) => e.method);
      expect(spawns).toHaveLength(1);
      expect(rpcs.filter((m) => m === "initialize")).toHaveLength(1);
      expect(rpcs.filter((m) => m === "authenticate")).toHaveLength(1);
      expect(rpcs.filter((m) => m === "session/new")).toHaveLength(1);
      expect(rpcs.filter((m) => m === "session/load")).toHaveLength(0);
      expect(rpcs.filter((m) => m === "session/set_model")).toHaveLength(1);
      expect(rpcs.filter((m) => m === "session/prompt")).toHaveLength(2);
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("2) model change, sessionId reset (/new), cwd change, or mcpServers change cleanly rebuilds child (spawn count = 2)", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-rebuild-"));
    const cwd2 = join(cwd, "sub");
    mkdirSync(cwd2);
    const logFile = join(cwd, "mock.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const sessionIds: string[] = [];

    try {
      // Turn 1: model-a
      const t1 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "m1",
        model: "model-a",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      sessionIds.push(t1.sessionId);
      const pid1 = readLog(logFile).filter((e) => e.kind === "spawn")[0]!.pid;

      // Turn 2: switch to model-b (same sessionId) -> must close pid1 and respawn
      const t2 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t1.sessionId,
        prompt: "m2",
        model: "model-b",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      expect(t2.reusedWarmSession).toBeUndefined();
      expect(await waitForPidExit(pid1)).toBe(true);
      const spawnsAfterModel = readLog(logFile).filter((e) => e.kind === "spawn");
      expect(spawnsAfterModel).toHaveLength(2);
      const pid2 = spawnsAfterModel[1]!.pid;
      expect(pid2).not.toBe(pid1);

      // Turn 3: reset session (/new -> sessionId: undefined) -> must close pid2 and respawn
      const t3 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: undefined,
        prompt: "new-session",
        model: "model-b",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      sessionIds.push(t3.sessionId);
      expect(t3.reusedWarmSession).toBeUndefined();
      expect(t3.sessionId).not.toBe(t1.sessionId);
      expect(await waitForPidExit(pid2)).toBe(true);
      expect(readLog(logFile).filter((e) => e.kind === "spawn")).toHaveLength(3);

      // Turn 4: change cwd -> must respawn
      const t4 = await runAgyAcpTurn({
        cwd: cwd2,
        binary: fakeBin,
        sessionId: t3.sessionId,
        prompt: "other-cwd",
        model: "model-b",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      expect(t4.reusedWarmSession).toBeUndefined();
      expect(readLog(logFile).filter((e) => e.kind === "spawn")).toHaveLength(4);
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("3a) warm child killed while idle self-heals via cold restart on next turn", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-idle-crash-"));
    const logFile = join(cwd, "mock.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const sessionIds: string[] = [];

    try {
      const t1 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "before-kill",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      sessionIds.push(t1.sessionId);
      const pid1 = readLog(logFile).filter((e) => e.kind === "spawn")[0]!.pid;
      process.kill(pid1, "SIGKILL");
      expect(await waitForPidExit(pid1)).toBe(true);
      await Bun.sleep(30);
      expect(warmSession.hasWarmSession()).toBe(false);

      const t2 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t1.sessionId,
        prompt: "after-kill",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      expect(t2.reusedWarmSession).toBeUndefined();
      expect(t2.sessionId).toBe(t1.sessionId);
      expect(t2.replyText).toContain("reply[after-kill]@");
      expect(readLog(logFile).filter((e) => e.kind === "spawn")).toHaveLength(2);

      // Turn 3 reuses the newly healed warm child
      const t3 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t1.sessionId,
        prompt: "after-heal",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      expect(t3.reusedWarmSession).toBe(true);
      expect(readLog(logFile).filter((e) => e.kind === "spawn")).toHaveLength(2);
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("3b) warm child crashing mid-prompt automatically falls back once to cold restart and preserves session", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-prompt-crash-"));
    const logFile = join(cwd, "mock.jsonl");
    const counterFile = join(cwd, "prompt-count.txt");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const sessionIds: string[] = [];

    try {
      const t1 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "first-ok",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_CRASH_COUNTER_FILE: counterFile, MOCK_CRASH_ON_PROMPT: "2" },
      });
      sessionIds.push(t1.sessionId);

      // Turn 2 hits warm child -> warm child exits(1) on prompt #2 -> auto cold restart succeeds on prompt #3
      const stderr: string[] = [];
      const t2 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t1.sessionId,
        prompt: "second-self-heal",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_CRASH_COUNTER_FILE: counterFile, MOCK_CRASH_ON_PROMPT: "2" },
        onStderr: (line) => stderr.push(line),
      });
      expect(t2.sessionId).toBe(t1.sessionId);
      expect(t2.replyText).toContain("reply[second-self-heal]@");
      expect(stderr.some((l) => l.includes("falling back to cold restart"))).toBe(true);
      expect(readLog(logFile).filter((e) => e.kind === "spawn")).toHaveLength(2);
      expect(warmSession.hasWarmSession()).toBe(true);
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("3c) user cancel aborts active warm turn and closes child cleanly without leaving zombies", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-cancel-"));
    const logFile = join(cwd, "mock.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const sessionIds: string[] = [];

    try {
      const t1 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "warm-up",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_SLOW_PROMPT_MS: "20" },
      });
      sessionIds.push(t1.sessionId);
      const pid1 = readLog(logFile).filter((e) => e.kind === "spawn")[0]!.pid;

      const t2Promise = runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t1.sessionId,
        prompt: "to-be-cancelled",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_SLOW_PROMPT_MS: "20" },
        onSubmitted: () => {
          setTimeout(() => { cancelActiveAcpTurn(); }, 5);
        },
      });
      const t2 = await t2Promise;
      expect(t2.stopReason).toBe("cancelled");
      expect(warmSession.hasWarmSession()).toBe(false);
      expect(await waitForPidExit(pid1)).toBe(true);
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("4) idle TTL automatically evicts and closes warm child; subsequent turn cold-starts cleanly", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-ttl-"));
    const logFile = join(cwd, "mock.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const evicted: string[] = [];
    const warmSession = createAgyWarmSessionManager({
      idleTtlMs: 120,
      onIdleEvict: (reason) => evicted.push(reason),
    });
    const sessionIds: string[] = [];

    try {
      const t1 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "before-ttl",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      sessionIds.push(t1.sessionId);
      const pid1 = readLog(logFile).filter((e) => e.kind === "spawn")[0]!.pid;
      expect(warmSession.hasWarmSession()).toBe(true);
      expect(isPidAlive(pid1)).toBe(true);

      // Wait past idle TTL
      expect(await waitForPidExit(pid1, 2_000)).toBe(true);
      expect(warmSession.hasWarmSession()).toBe(false);
      expect(evicted).toEqual(["idle_ttl"]);

      const t2 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t1.sessionId,
        prompt: "after-ttl",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      expect(t2.reusedWarmSession).toBeUndefined();
      expect(readLog(logFile).filter((e) => e.kind === "spawn")).toHaveLength(2);
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("5) consecutive and concurrent multi-turn runs have zero listener leak and close() terminates child cleanly", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-leak-"));
    const logFile = join(cwd, "mock.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const sessionIds: string[] = [];

    try {
      const t1 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "seq-0",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_STDERR_TAG: "s" },
        onStderr: () => undefined,
      });
      sessionIds.push(t1.sessionId);
      const pid1 = readLog(logFile).filter((e) => e.kind === "spawn")[0]!.pid;

      // 4 consecutive warm turns
      for (let i = 1; i <= 4; i++) {
        const res = await runAgyAcpTurn({
          cwd,
          binary: fakeBin,
          sessionId: t1.sessionId,
          prompt: `seq-${i}`,
          warmSession,
          env: { MOCK_LOG_FILE: logFile, MOCK_STDERR_TAG: "s" },
          onStderr: () => undefined,
        });
        expect(res.reusedWarmSession).toBe(true);
        expect(warmSession.listenerCountsForTest()).toEqual({
          notification: 0,
          stderr: 0,
          exit: 1,
          error: 1,
        });
      }

      // 3 concurrent turns on the same warmSession serialize cleanly with zero cross-talk
      const concurrent = await Promise.all([
        runAgyAcpTurn({
          cwd,
          binary: fakeBin,
          sessionId: t1.sessionId,
          prompt: "conc-A",
          warmSession,
          env: { MOCK_LOG_FILE: logFile, MOCK_STDERR_TAG: "s" },
          onStderr: () => undefined,
        }),
        runAgyAcpTurn({
          cwd,
          binary: fakeBin,
          sessionId: t1.sessionId,
          prompt: "conc-B",
          warmSession,
          env: { MOCK_LOG_FILE: logFile, MOCK_STDERR_TAG: "s" },
          onStderr: () => undefined,
        }),
        runAgyAcpTurn({
          cwd,
          binary: fakeBin,
          sessionId: t1.sessionId,
          prompt: "conc-C",
          warmSession,
          env: { MOCK_LOG_FILE: logFile, MOCK_STDERR_TAG: "s" },
          onStderr: () => undefined,
        }),
      ]);

      expect(concurrent.map((r) => r.reusedWarmSession)).toEqual([true, true, true]);
      expect(concurrent[0]!.replyText).toContain("reply[conc-A]@");
      expect(concurrent[1]!.replyText).toContain("reply[conc-B]@");
      expect(concurrent[2]!.replyText).toContain("reply[conc-C]@");
      expect(readLog(logFile).filter((e) => e.kind === "spawn")).toHaveLength(1);
      expect(warmSession.listenerCountsForTest()).toEqual({
        notification: 0,
        stderr: 0,
        exit: 1,
        error: 1,
      });

      // Shutdown cleanup terminates the warm child cleanly
      await warmSession.close("signal shutdown");
      expect(warmSession.isClosed()).toBe(true);
      expect(warmSession.hasWarmSession()).toBe(false);
      expect(await waitForPidExit(pid1)).toBe(true);
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("6) close() while turn A is in-flight rejects queued turn B without spawning a new child (zero orphans)", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-close-queue-"));
    const logFile = join(cwd, "mock.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const sessionIds: string[] = [];

    try {
      let submittedA!: () => void;
      const aSubmitted = new Promise<void>((resolve) => { submittedA = resolve; });

      // Turn A is slow and in-flight
      const turnAPromise = runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "in-flight-A",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_SLOW_PROMPT_MS: "500" },
        onSession: (id) => { sessionIds.push(id); },
        onSubmitted: () => submittedA(),
      });
      await aSubmitted;

      const spawnsBeforeClose = readLog(logFile).filter((e) => e.kind === "spawn");
      expect(spawnsBeforeClose).toHaveLength(1);
      const pidA = spawnsBeforeClose[0]!.pid;

      // Turn B queues behind Turn A on the same warmSession
      const turnBPromise = runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "queued-B",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_SLOW_PROMPT_MS: "500" },
      });

      // Let Turn B enqueue on runExclusive, then trigger shutdown close()
      await Bun.sleep(10);
      await warmSession.close("signal shutdown");

      // Turn A settles (rejected due to child closed) and Turn B MUST reject with AcpWarmSessionClosedError
      await turnAPromise.catch(() => undefined);
      let errB: unknown;
      try {
        await turnBPromise;
      } catch (e) {
        errB = e;
      }
      expect(errB).toBeInstanceOf(AcpWarmSessionClosedError);

      // Post-close call is also rejected immediately before queuing
      let errC: unknown;
      try {
        await runAgyAcpTurn({
          cwd,
          binary: fakeBin,
          prompt: "after-close-C",
          warmSession,
          env: { MOCK_LOG_FILE: logFile },
        });
      } catch (e) {
        errC = e;
      }
      expect(errC).toBeInstanceOf(AcpWarmSessionClosedError);

      // Crucially: spawn count stayed 1 (queued Turn B never cold-spawned) and pidA exited cleanly
      expect(readLog(logFile).filter((e) => e.kind === "spawn")).toHaveLength(1);
      expect(await waitForPidExit(pidA)).toBe(true);
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("7) default 50ms drain buffer captures trailing session/update emitted 15ms after session/prompt response", async () => {
    if (process.platform === "win32") return;
    expect(DEFAULT_AGY_PROMPT_DRAIN_MS).toBe(50);
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-trailing-"));
    const logFile = join(cwd, "mock.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const sessionIds: string[] = [];

    try {
      const liveChunks: string[] = [];
      const res = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "trailing-test",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_TRAILING_CHUNK_DELAY_MS: "15" },
        onLiveUpdate: (u) => {
          const content = u.content as { text?: string } | undefined;
          if (u.sessionUpdate === "agent_message_chunk" && typeof content?.text === "string") {
            liveChunks.push(content.text);
          }
        },
      });
      sessionIds.push(res.sessionId);
      expect(res.replyText).toContain("reply[trailing-test]@");
      expect(res.replyText).toEndWith(":TRAILING_TAIL");
      expect(liveChunks).toContain(":TRAILING_TAIL");
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a split quota notice after replay fails without a live or final success", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-stop-notice-"));
    const sessionId = "agy-notice-replay";
    const fixture = join(cwd, "history.json");
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    try {
      const previous = "An earlier ordinary answer with no quota warning.";
      rememberAgyReply(previous, sessionId);
      writeFileSync(fixture, JSON.stringify({ load: previous, chunks: [
        previous, "\n", "⚠ Indi", "vidual quota reached. Please upgrade your subscription ",
        "to increase your limits. Resets in 1h51m22s.\n",
      ] }));
      const live: string[] = [];
      const attempt = runAgyAcpTurn({
        cwd, binary: writeMockAgyBinary(cwd), sessionId, warmSession, prompt: "next",
        env: { MOCK_LOG_FILE: join(cwd, "mock.jsonl"), MOCK_COLD_HISTORY: fixture },
        onLiveUpdate: (u) => {
          if (u.sessionUpdate === "agent_message_chunk") live.push((u.content as { text: string }).text);
        },
      });
      await expect(attempt).rejects.toMatchObject({ code: "PROVIDER_QUOTA_EXHAUSTED" });
      expect(live).toEqual([]);
      expect(warmSession.hasWarmSession()).toBe(true);
    } finally {
      await warmSession.close("test cleanup");
      forgetAgySession(sessionId);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("cold session/load with partial history keeps old files out of live and final replies", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-cold-history-"));
    const sessionId = "agy-cold-history";
    const logFile = join(cwd, "mock.jsonl");
    const fixture = join(cwd, "history.json");
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    try {
      const link = (name: string) => {
        const path = join(cwd, name + ".png");
        writeFileSync(path, "synthetic");
        return `[${name}](${path})`;
      };
      const previous = Array.from({ length: 27 }, (_, i) => link("old-" + i) + "历史".repeat(710));
      for (const turn of previous) rememberAgyReply(turn, sessionId);
      const current = link("current");
      const replay = previous.join("");
      // 模拟未带 isReplay 的多帧回放，最后一帧跨越新旧正文的边界。
      writeFileSync(fixture, JSON.stringify({ load: previous[0], chunks: [
        replay.slice(0, 13), replay.slice(13, -5), replay.slice(-5) + current.slice(0, 3), current.slice(3),
      ] }));
      const live: string[] = [];
      const opts = {
        cwd, binary: writeMockAgyBinary(cwd), sessionId, warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_COLD_HISTORY: fixture },
        onLiveUpdate: (u: Record<string, unknown>) => {
          if (u.sessionUpdate === "agent_message_chunk") live.push((u.content as { text: string }).text);
        },
      };
      const result = await runAgyAcpTurn({ ...opts, prompt: "new" });
      expect(readLog(logFile).some((e) => e.method === "session/load")).toBe(true);
      expect(result.reusedWarmSession).toBeFalsy();
      const uploaded: string[] = [];
      const files = await attachLocalFileLinks(result.replyText, {
        roots: [cwd],
        upload: async ({ name, size, mime }) => {
          uploaded.push(name);
          return { name, size, mime, file_id: "fake" };
        },
      });
      expect(uploaded).toEqual(["current.png"]);
      expect(files.failed).toBe(0);
      expect(result.replyText).toBe(current);
      expect(result.state.replyText).toBe(current);
      expect(result.handshakeReplayText).toBeUndefined();
      expect(live).toEqual([current.slice(0, 3), current.slice(3)]);

      // 再次冷启，这次只有历史。不得推送旧正文或上传文件，交由 CLI 的换会话分支处理。
      await warmSession.invalidate("test cold resume");
      writeFileSync(fixture, JSON.stringify({ chunks: [replay, current] }));
      live.length = 0;
      await expect(runAgyAcpTurn({ ...opts, prompt: "again" })).rejects.toBeInstanceOf(AgyReplayOnlyError);
      expect(live).toHaveLength(0);
      expect(warmSession.hasWarmSession()).toBe(false);
    } finally {
      await warmSession.close("test cleanup");
      forgetAgySession(sessionId);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("#6444 unmarked 30,405-char k=1 prompt replay throws AgyReplayOnlyError on turn 2 and invalidates warm child", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-k1-30405-"));
    const sessionId = "agy-k1-30405-session";
    const logFile = join(cwd, "mock.jsonl");
    const fixture = join(cwd, "history-k1.json");
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    try {
      const blob30405 = "【历史汇总】R189-R195 视频生成报告。".repeat(1400).slice(0, 30_405);
      // handshakeReplayText 为空（无 load 字段），session/prompt 直接吐出未标 isReplay 的 30,405 字历史
      writeFileSync(fixture, JSON.stringify({
        chunks: [blob30405.slice(0, 12_000), blob30405.slice(12_000)],
      }));
      const live: string[] = [];
      const opts = {
        cwd,
        binary: writeMockAgyBinary(cwd),
        sessionId,
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_COLD_HISTORY: fixture },
        onLiveUpdate: (u: Record<string, unknown>) => {
          if (u.sessionUpdate === "agent_message_chunk") live.push((u.content as { text: string }).text);
        },
      };

      // 首轮（无本地历史缓存）：原样记录为 1 条
      const t1 = await runAgyAcpTurn({ ...opts, prompt: "turn-1" });
      expect(t1.replyText.length).toBe(30_405);
      expect(warmSession.hasWarmSession()).toBe(true);

      // 次轮（热复用再次吐出完全相同的 30,405 字且零新内容）：必须抛 AgyReplayOnlyError、零流式旧正文泄漏、立即淘汰热子进程
      live.length = 0;
      await expect(runAgyAcpTurn({ ...opts, prompt: "turn-2-ask-video" })).rejects.toBeInstanceOf(AgyReplayOnlyError);
      expect(live).toHaveLength(0);
      expect(warmSession.hasWarmSession()).toBe(false);
    } finally {
      await warmSession.close("test cleanup");
      forgetAgySession(sessionId);
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("8) AgyReplayOnlyError invalidates warm child immediately so next turn cold-starts fresh", async () => {
    if (process.platform === "win32") return;
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-replay-only-"));
    const logFile = join(cwd, "mock.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const sessionIds: string[] = [];

    try {
      const t1 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "r1",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_REPLAY_ONLY_ON_PROMPT: "3" },
      });
      sessionIds.push(t1.sessionId);
      const pid1 = readLog(logFile).filter((e) => e.kind === "spawn")[0]!.pid;

      const t2 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t1.sessionId,
        prompt: "r2",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_REPLAY_ONLY_ON_PROMPT: "3" },
      });
      expect(t2.reusedWarmSession).toBe(true);

      // Prompt #3 emits exact concatenation of r1 + r2 with no new content -> AgyReplayOnlyError
      let caught: unknown;
      try {
        await runAgyAcpTurn({
          cwd,
          binary: fakeBin,
          sessionId: t1.sessionId,
          prompt: "r3-replay-only",
          warmSession,
          env: { MOCK_LOG_FILE: logFile, MOCK_REPLAY_ONLY_ON_PROMPT: "3" },
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AgyReplayOnlyError);
      expect((caught as AgyReplayOnlyError).code).toBe("agy_replay_only_no_new_content");
      // Warm instance must be destroyed and old child exited
      expect(warmSession.hasWarmSession()).toBe(false);
      expect(await waitForPidExit(pid1)).toBe(true);

      // Next turn cold-starts a fresh child (spawn count = 2) and succeeds
      const t4 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: undefined,
        prompt: "r4-fresh",
        warmSession,
        env: { MOCK_LOG_FILE: logFile, MOCK_REPLAY_ONLY_ON_PROMPT: "3" },
      });
      sessionIds.push(t4.sessionId);
      expect(t4.reusedWarmSession).toBeUndefined();
      expect(t4.replyText).toContain("reply[r4-fresh]@");
      expect(readLog(logFile).filter((e) => e.kind === "spawn")).toHaveLength(2);
    } finally {
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("sanitizeWarmFallbackCause redacts tokens, URLs, and local paths and clamps length", () => {
    const raw = new Error(
      "failed Bearer abc123XYZ token=mysecret99 ntok_supersecret123456 at https://example.com/mcp?tok=1 in /home/ubuntu/secret/config.json " +
        "x".repeat(220),
    );
    const out = sanitizeWarmFallbackCause(raw);
    expect(out).not.toContain("abc123XYZ");
    expect(out).not.toContain("mysecret99");
    expect(out).not.toContain("ntok_supersecret123456");
    expect(out).not.toContain("https://example.com");
    expect(out).not.toContain("/home/ubuntu/secret/config.json");
    expect(out).toContain("Bearer [REDACTED]");
    expect(out).toContain("[REDACTED_TOKEN]");
    expect(out).toContain("[REDACTED_URL]");
    expect(out).toContain("[REDACTED_PATH]");
    expect(out.length).toBeLessThanOrEqual(160);
  });

  test("9) per-turn process.env.CURRENT_TASK_ID changes never poison warm hit rate or leak stale task ID into warm child", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agy-warm-taskid-"));
    const logFile = join(cwd, "events.jsonl");
    const fakeBin = writeMockAgyBinary(cwd);
    const warmSession = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const prevCurrentTaskId = process.env.CURRENT_TASK_ID;
    const sessionIds: string[] = [];

    try {
      // Turn 1 with CURRENT_TASK_ID="task-1"
      process.env.CURRENT_TASK_ID = "task-1";
      const t1 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        prompt: "turn-one",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      sessionIds.push(t1.sessionId);
      expect(t1.reusedWarmSession).toBeUndefined();
      expect(t1.warmMissReason).toBe("no_entry");

      // Turn 2 with a different CURRENT_TASK_ID="task-2" (simulating cli.ts processTask)
      process.env.CURRENT_TASK_ID = "task-2";
      const t2 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t1.sessionId,
        prompt: "turn-two",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      expect(t2.reusedWarmSession).toBe(true);
      expect(t2.warmMissReason).toBeUndefined();
      expect(t2.sessionId).toBe(t1.sessionId);

      // Must spawn exactly once and never bake stale CURRENT_TASK_ID into the warm child's env
      const spawns = readLog(logFile).filter((e) => e.kind === "spawn");
      expect(spawns).toHaveLength(1);
      expect(spawns[0]!.hasCurrentTaskId).toBe(false);

      // Structured miss reasons: session_mismatch & context_changed
      const t3 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: undefined,
        prompt: "turn-new-session",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      sessionIds.push(t3.sessionId);
      expect(t3.reusedWarmSession).toBeUndefined();
      expect(t3.warmMissReason).toBe("session_mismatch");

      const t4 = await runAgyAcpTurn({
        cwd,
        binary: fakeBin,
        sessionId: t3.sessionId,
        model: "gemini-changed-model",
        prompt: "turn-model-change",
        warmSession,
        env: { MOCK_LOG_FILE: logFile },
      });
      sessionIds.push(t4.sessionId);
      expect(t4.reusedWarmSession).toBeUndefined();
      expect(t4.warmMissReason).toBe("context_changed");
    } finally {
      if (prevCurrentTaskId === undefined) delete process.env.CURRENT_TASK_ID;
      else process.env.CURRENT_TASK_ID = prevCurrentTaskId;
      await warmSession.close("test cleanup");
      for (const sid of sessionIds) {
        forgetAgySession(sid);
        forgetAgyReplayEvidence(sid);
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("cli.ts wires processWithAntigravity warmSession, INFO warm hit/miss log, awaited hot-model invalidation, and settled shutdown/restart cleanup", () => {
    const cli = readFileSync(new URL("../../cli.ts", import.meta.url), "utf8");
    expect(cli).toContain("warmSession: getDefaultAgyWarmSession()");
    expect(cli).toContain("`[antigravity] warm=${warmTag} session=${String(result.sessionId).slice(0, 8)}`");
    expect(cli).toContain('closeAntigravityWarmRuntime("signal shutdown")');
    expect(cli).toContain('closeAntigravityWarmRuntime("config restart")');
    expect(cli).toContain('closeAntigravityWarmRuntime("config restart_only")');
    expect(cli).toContain('invalidateAgyWarmSession("hot-secret-applied")');
    expect(cli).toMatch(/await import\("\.\/runtime\/antigravity-acp\/runtime"\)\s*\.then\(\(m\) => m\.invalidateAgyWarmSession\("hot-model-update"\)\)/);
    expect(cli).toMatch(/Promise\.allSettled\(\[\s*closeOpencodeRuntime\("signal shutdown"\),\s*closeAntigravityWarmRuntime\("signal shutdown"\)/);
  });
});
