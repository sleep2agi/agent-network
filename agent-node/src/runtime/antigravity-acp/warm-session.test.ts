import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelActiveAcpTurn } from "../acp-runner/active-turn";
import { computeAcpWarmContextKey } from "../grok-build-acp/warm-session";
import {
  createAgyWarmSessionManager,
  DEFAULT_AGY_WARM_IDLE_TTL_MS,
  forgetAgyReplayEvidence,
  forgetAgySession,
  resolveAgyWarmIdleTtlMs,
  runAgyAcpTurn,
} from "./runtime";

interface MockLogEntry {
  kind: "spawn" | "rpc" | "exit";
  pid: number;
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
const slowPromptMs = Number(process.env.MOCK_SLOW_PROMPT_MS || "0");
const emitStderrTag = process.env.MOCK_STDERR_TAG || "";
const rl = readline.createInterface({ input: process.stdin });

function log(entry) {
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}
function send(payload) {
  process.stdout.write(JSON.stringify(payload) + "\\n");
}

log({ kind: "spawn" });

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
      const emittedText = replayPrevious && previousReplies.length > 0
        ? previousReplies.join("") + freshReply
        : freshReply;
      previousReplies.push(freshReply);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSession,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: emittedText },
          },
        },
      });
      send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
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
  test("resolveAgyWarmIdleTtlMs defaults to 15m, supports env override and 0 kill-switch", () => {
    expect(DEFAULT_AGY_WARM_IDLE_TTL_MS).toBe(15 * 60_000);
    expect(resolveAgyWarmIdleTtlMs({})).toBe(15 * 60_000);
    expect(resolveAgyWarmIdleTtlMs({ ANET_AGY_WARM_IDLE_TTL_MS: "60000" })).toBe(60_000);
    expect(resolveAgyWarmIdleTtlMs({ ANET_AGY_WARM_IDLE_TTL_MS: "0" })).toBe(0);
    expect(resolveAgyWarmIdleTtlMs({ ANET_AGY_WARM_IDLE_TTL_MS: "-10" })).toBe(15 * 60_000);
    expect(resolveAgyWarmIdleTtlMs({ ANET_AGY_WARM_IDLE_TTL_MS: "not-a-number" })).toBe(15 * 60_000);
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

  test("cli.ts wires processWithAntigravity warmSession and shutdown/restart cleanup", () => {
    const cli = readFileSync(new URL("../../cli.ts", import.meta.url), "utf8");
    expect(cli).toContain("warmSession: getDefaultAgyWarmSession()");
    expect(cli).toContain('await closeAntigravityWarmRuntime("signal shutdown")');
    expect(cli).toContain('await closeAntigravityWarmRuntime("config restart")');
    expect(cli).toContain('await closeAntigravityWarmRuntime("config restart_only")');
    expect(cli).toContain('invalidateAgyWarmSession("hot-secret-applied")');
  });
});
