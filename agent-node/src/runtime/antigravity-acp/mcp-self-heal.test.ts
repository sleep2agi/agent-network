// #6386 (parent #6378, PR2) — Deterministic unit & mock-ACP integration tests for
// controlled automatic ACP session self-heal when remote `commhub` MCP is missing
// or degraded (zero false kills, backoff + circuit breaker, clean process teardown,
// zero secret/URL/path leakage).
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpMcpServerEntry } from "../grok-build-acp/runtime";
import { clearAgySessionMcpHealth, type AgyMcpHealthSummary } from "./mcp-health";
import {
  AgyMcpSelfHealController,
  formatAgyMcpSelfHealLog,
  isSelfHealEligibleMcpHealth,
  resolveAgyMcpSelfHealEnabled,
} from "./mcp-self-heal";
import { createAgyWarmSessionManager, runAgyAcpTurn } from "./runtime";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-mcp-self-heal-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearAgySessionMcpHealth();
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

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

/**
 * Mock `agy` binary that logs spawn pid + argv, and reads dynamic behavior from a
 * JSON state file so successive rebuilds within one test can simulate recovery or
 * persistent ACP-side MCP failures cleanly.
 */
function writeMockAgy(dir: string): string {
  const scriptPath = join(dir, "mock-agy.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import * as readline from "node:readline";

const logFile = process.env.MOCK_LOG || "";
const stateFile = process.env.MOCK_STATE || "";
const log = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + "\\n"); };
const readState = () => {
  if (!stateFile) return {};
  try { return JSON.parse(readFileSync(stateFile, "utf8")); } catch { return {}; }
};

log({ kind: "spawn", pid: process.pid, argv: process.argv.slice(2) });
let seq = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const send = (res) => process.stdout.write(JSON.stringify(res) + "\\n");
  const st = readState();
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        authMethods: [{ id: "oauth-personal", name: "OAuth" }],
        agentCapabilities: {
          mcpCapabilities: { http: st.httpMcpSupported !== false, sse: true },
        },
      },
    });
  } else if (msg.method === "authenticate") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/new" || msg.method === "session/load") {
    const sid = msg.params?.sessionId || ("agy-sh-" + (++seq));
    log({ kind: msg.method, pid: process.pid, sessionId: sid });
    const result = { sessionId: sid };
    if (Array.isArray(st.sessionMcpServers)) result.mcpServers = st.sessionMcpServers;
    send({ jsonrpc: "2.0", id: msg.id, result });
  } else if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    if (typeof st.promptStderr === "string" && st.promptStderr) {
      process.stderr.write(st.promptStderr + "\\n");
    }
    const text = msg.params?.prompt?.[0]?.text || "";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text + "@" + process.pid } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function readSpawns(logFile: string): Array<{ pid: number; argv: string[] }> {
  const raw = readFileSync(logFile, "utf8").trim();
  if (!raw) return [];
  return raw
    .split("\n")
    .map((l) => JSON.parse(l) as { kind: string; pid: number; argv?: string[] })
    .filter((e) => e.kind === "spawn")
    .map((e) => ({ pid: e.pid, argv: e.argv ?? [] }));
}

function makeMcpServers(opts: { includeCommhub?: boolean; token?: string; url?: string } = {}): AcpMcpServerEntry[] {
  const servers: AcpMcpServerEntry[] = [];
  if (opts.includeCommhub !== false) {
    servers.push({
      type: "http",
      name: "commhub",
      url: opts.url ?? "https://hub.example.invalid/mcp",
      headers: [
        { name: "Authorization", value: `Bearer ${opts.token ?? "ntok_secret_selfheal_999"}` },
      ],
    });
  }
  servers.push({
    name: "commhub_upload",
    command: "bun",
    args: ["upload.ts"],
    env: [{ name: "COMMHUB_TOKEN", value: opts.token ?? "ntok_secret_selfheal_999" }],
  });
  return servers;
}

function makeMockMcpFetch(state: { mode: "sse_ok" | "http_502" | "network_error"; calls: number }): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    state.calls += 1;
    const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
    if (state.mode === "http_502") {
      return new Response("502 Bad Gateway Bearer ntok_leak_body_111 https://commhub.internal.example/mcp /home/testuser/.anet/secret.env", { status: 502 });
    }
    if (state.mode === "network_error") {
      throw new Error("ECONNREFUSED https://commhub.internal.example/mcp atok_leak_err_222 /home/testuser/.anet/node.json");
    }
    if (reqBody.method === "initialize") {
      const payload = { jsonrpc: "2.0", id: reqBody.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } };
      return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    const listPayload = {
      jsonrpc: "2.0",
      id: reqBody.id,
      result: { tools: [{ name: "send_task" }, { name: "report_status" }, { name: "get_all_status" }] },
    };
    return new Response(`event: message\ndata: ${JSON.stringify(listPayload)}\n\n`, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as typeof fetch;
}

describe("#6386 antigravity-acp controlled MCP self-heal (PR2)", () => {
  test("1) healthy sessions, non-recoverable reasons, and kill-switch never kill or rebuild warm child (spawnCount === 1)", async () => {
    if (process.platform === "win32") return;
    const dir = makeTmpDir();
    const logFile = join(dir, "mock.log");
    const stateFile = join(dir, "state.json");
    writeFileSync(stateFile, JSON.stringify({}), "utf8");
    const bin = writeMockAgy(dir);
    const warm = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const warnings: string[] = [];
    const hub = { mode: "sse_ok" as const, calls: 0 };

    try {
      const t1 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        prompt: "healthy-1",
        warmSession: warm,
        env: { MOCK_LOG: logFile, MOCK_STATE: stateFile },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hub),
        warn: (m) => warnings.push(m),
      });
      expect(t1.mcpHealth?.status).toBe("healthy");
      expect(t1.mcpSelfHeal).toBeUndefined();

      const t2 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "healthy-2",
        warmSession: warm,
        env: { MOCK_LOG: logFile, MOCK_STATE: stateFile },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hub),
        warn: (m) => warnings.push(m),
      });
      expect(t2.reusedWarmSession).toBe(true);
      expect(t2.mcpHealth?.status).toBe("healthy");
      expect(t2.mcpSelfHeal).toBeUndefined();
      expect(warnings).toEqual([]);
      expect(readSpawns(logFile)).toHaveLength(1);
    } finally {
      await warm.close();
    }

    // Non-recoverable reasons: commhub_mcp_not_configured & acp_http_mcp_unsupported
    const dir2 = makeTmpDir();
    const log2 = join(dir2, "mock.log");
    const state2 = join(dir2, "state.json");
    writeFileSync(state2, JSON.stringify({ httpMcpSupported: false }), "utf8");
    const warm2 = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    try {
      const a1 = await runAgyAcpTurn({
        cwd: dir2,
        binary: bin,
        prompt: "no-http-1",
        warmSession: warm2,
        env: { MOCK_LOG: log2, MOCK_STATE: state2 },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hub),
      });
      expect(a1.mcpHealth?.commhub.reason).toBe("acp_http_mcp_unsupported");
      const a2 = await runAgyAcpTurn({
        cwd: dir2,
        binary: bin,
        sessionId: a1.sessionId,
        prompt: "no-http-2",
        warmSession: warm2,
        env: { MOCK_LOG: log2, MOCK_STATE: state2 },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hub),
      });
      expect(a2.reusedWarmSession).toBe(true);
      expect(a2.mcpSelfHeal).toBeUndefined();
      expect(readSpawns(log2)).toHaveLength(1);
    } finally {
      await warm2.close();
    }

    // Eligibility + env kill-switch unit checks
    expect(resolveAgyMcpSelfHealEnabled(undefined)).toBe(true);
    expect(resolveAgyMcpSelfHealEnabled("0")).toBe(false);
    expect(resolveAgyMcpSelfHealEnabled("false")).toBe(false);
    expect(resolveAgyMcpSelfHealEnabled("off")).toBe(false);
    expect(resolveAgyMcpSelfHealEnabled("0", true)).toBe(true);
    expect(isSelfHealEligibleMcpHealth({
      status: "missing",
      checked_at: new Date().toISOString(),
      phase: "session_init",
      reused_warm: false,
      commhub: { name: "commhub", transport: "unknown", status: "missing", connected: false, tool_count: 0, has_send_task: false, reason: "commhub_mcp_not_configured" },
      servers: [],
    }, makeMcpServers({ includeCommhub: false }))).toBe(false);
  }, 20_000);

  test("2) warm reuse hitting degraded/missing remote commhub MCP triggers controlled rebuild, exits old pid cleanly, and recovers healthy", async () => {
    if (process.platform === "win32") return;
    const dir = makeTmpDir();
    const logFile = join(dir, "mock.log");
    const stateFile = join(dir, "state.json");
    writeFileSync(stateFile, JSON.stringify({}), "utf8");
    const bin = writeMockAgy(dir);
    const warm = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const warnings: string[] = [];
    const healthEvents: AgyMcpHealthSummary[] = [];
    const hub = { mode: "http_502" as "http_502" | "sse_ok", calls: 0 };

    try {
      // Turn 1: Hub 502 outage during cold start -> warm child spawned without commhub MCP.
      const t1 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        prompt: "turn-1",
        warmSession: warm,
        env: { MOCK_LOG: logFile, MOCK_STATE: stateFile },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hub),
        warn: (m) => warnings.push(m),
        onMcpHealth: (s) => healthEvents.push(s),
      });
      expect(t1.mcpHealth?.status).toBe("degraded");
      const spawns1 = readSpawns(logFile);
      expect(spawns1).toHaveLength(1);
      const pid1 = spawns1[0]!.pid;
      expect(spawns1[0]!.argv).toEqual(["acp"]);

      // Hub recovers before Turn 2!
      hub.mode = "sse_ok";
      const t2 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "turn-2",
        warmSession: warm,
        env: { MOCK_LOG: logFile, MOCK_STATE: stateFile },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hub),
        warn: (m) => warnings.push(m),
        onMcpHealth: (s) => healthEvents.push(s),
      });

      // Old unhealthy child was evicted & exited cleanly; fresh child spawned with identical argv.
      expect(await waitForPidExit(pid1)).toBe(true);
      const spawns2 = readSpawns(logFile);
      expect(spawns2).toHaveLength(2);
      const pid2 = spawns2[1]!.pid;
      expect(pid2).not.toBe(pid1);
      expect(spawns2[1]!.argv).toEqual(["acp"]);

      expect(t2.reusedWarmSession).toBeUndefined();
      expect(t2.sessionId).toBe(t1.sessionId);
      expect(t2.mcpHealth?.status).toBe("healthy");
      expect(t2.mcpHealth?.commhub.has_send_task).toBe(true);
      expect(t2.mcpSelfHeal).toMatchObject({
        attempted: true,
        rebuilt: true,
        recovered: true,
        triggerReason: "commhub_mcp_http_error",
        consecutiveFailures: 0,
        circuitOpen: false,
      });
      expect(healthEvents.map((e) => e.status)).toEqual(["degraded", "healthy"]);
      expect(warnings.some((w) => w.includes("[antigravity][mcp-self-heal]") && w.includes("event=rebuilding"))).toBe(true);
      expect(warnings.some((w) => w.includes("[antigravity][mcp-self-heal]") && w.includes("event=recovered"))).toBe(true);

      // Turn 3: now healthy -> normal warm reuse on pid2 (no extra spawn!).
      const t3 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "turn-3",
        warmSession: warm,
        env: { MOCK_LOG: logFile, MOCK_STATE: stateFile },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hub),
        warn: (m) => warnings.push(m),
      });
      expect(t3.reusedWarmSession).toBe(true);
      expect(t3.mcpSelfHeal).toBeUndefined();
      expect(readSpawns(logFile)).toHaveLength(2);

      await warm.close();
      expect(await waitForPidExit(pid2)).toBe(true);
    } finally {
      await warm.close();
    }
  }, 20_000);

  test("3) post-turn stderr drop & session_missing_commhub_mcp also self-heal cleanly on next warm turn", async () => {
    if (process.platform === "win32") return;
    const dir = makeTmpDir();
    const logFile = join(dir, "mock.log");
    const stateFile = join(dir, "state.json");
    writeFileSync(stateFile, JSON.stringify({ promptStderr: "ERROR commhub MCP connection closed unexpectedly" }), "utf8");
    const bin = writeMockAgy(dir);
    const warm = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const hub = { mode: "sse_ok" as const, calls: 0 };

    try {
      const t1 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        prompt: "drop-mid-turn",
        warmSession: warm,
        env: { MOCK_LOG: logFile, MOCK_STATE: stateFile },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hub),
      });
      expect(t1.mcpHealth?.status).toBe("degraded");
      expect(t1.mcpHealth?.commhub.reason).toBe("acp_stderr_mcp_error");
      const pid1 = readSpawns(logFile)[0]!.pid;

      // Clear stderr fault for rebuilt child.
      writeFileSync(stateFile, JSON.stringify({}), "utf8");
      const t2 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "after-stderr-drop",
        warmSession: warm,
        env: { MOCK_LOG: logFile, MOCK_STATE: stateFile },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hub),
      });
      expect(await waitForPidExit(pid1)).toBe(true);
      expect(readSpawns(logFile)).toHaveLength(2);
      expect(t2.mcpHealth?.status).toBe("healthy");
      expect(t2.mcpSelfHeal).toMatchObject({ attempted: true, rebuilt: true, recovered: true, triggerReason: "acp_stderr_mcp_error" });
    } finally {
      await warm.close();
    }
  }, 20_000);

  test("4) continuous Hub outage and persistent ACP MCP failure trigger backoff + circuit breaker without restart storm", async () => {
    if (process.platform === "win32") return;
    // 4a: Hub stays 502 continuously -> pre-probe defers rebuild (ZERO extra spawns!) + cooldown + circuit breaker.
    const dirA = makeTmpDir();
    const logA = join(dirA, "mock.log");
    const stateA = join(dirA, "state.json");
    writeFileSync(stateA, JSON.stringify({}), "utf8");
    const bin = writeMockAgy(dirA);
    const warmA = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const hubDown = { mode: "http_502" as const, calls: 0 };
    let nowA = 1_000_000;
    const warningsA: string[] = [];
    const ctrlA = new AgyMcpSelfHealController({
      baseCooldownMs: 10_000,
      maxCooldownMs: 40_000,
      maxConsecutiveFailures: 2,
      windowMs: 60_000,
      maxRebuildsInWindow: 3,
      circuitOpenMs: 60_000,
    });

    try {
      const t1 = await runAgyAcpTurn({
        cwd: dirA,
        binary: bin,
        prompt: "down-1",
        warmSession: warmA,
        env: { MOCK_LOG: logA, MOCK_STATE: stateA },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubDown),
        mcpSelfHeal: { controller: ctrlA, now: () => nowA },
        warn: (m) => warningsA.push(m),
      });
      expect(t1.mcpHealth?.status).toBe("degraded");
      const callsAfterT1 = hubDown.calls;

      // Turn 2: Hub still 502 -> pre-probe sees Hub down -> defers rebuild, does NOT spawn child #2!
      nowA += 1_000;
      const t2 = await runAgyAcpTurn({
        cwd: dirA,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "down-2",
        warmSession: warmA,
        env: { MOCK_LOG: logA, MOCK_STATE: stateA },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubDown),
        mcpSelfHeal: { controller: ctrlA, now: () => nowA },
        warn: (m) => warningsA.push(m),
      });
      expect(t2.reusedWarmSession).toBe(true);
      expect(t2.mcpSelfHeal).toMatchObject({
        attempted: true,
        rebuilt: false,
        recovered: false,
        skippedReason: "hub_still_unhealthy",
        consecutiveFailures: 1,
        circuitOpen: false,
      });
      expect(readSpawns(logA)).toHaveLength(1);
      const callsAfterT2 = hubDown.calls;
      expect(callsAfterT2).toBeGreaterThan(callsAfterT1);

      // Turn 3 (inside 10s cooldown): immediately skipped without even hitting Hub!
      nowA += 3_000;
      const t3 = await runAgyAcpTurn({
        cwd: dirA,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "down-3",
        warmSession: warmA,
        env: { MOCK_LOG: logA, MOCK_STATE: stateA },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubDown),
        mcpSelfHeal: { controller: ctrlA, now: () => nowA },
        warn: (m) => warningsA.push(m),
      });
      expect(t3.mcpSelfHeal).toMatchObject({ attempted: false, rebuilt: false, skippedReason: "cooldown", circuitOpen: false });
      expect(hubDown.calls).toBe(callsAfterT2);
      expect(readSpawns(logA)).toHaveLength(1);

      // Turn 4 (after cooldown): failure #2 trips circuit breaker OPEN!
      nowA += 12_000;
      const t4 = await runAgyAcpTurn({
        cwd: dirA,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "down-4",
        warmSession: warmA,
        env: { MOCK_LOG: logA, MOCK_STATE: stateA },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubDown),
        mcpSelfHeal: { controller: ctrlA, now: () => nowA },
        warn: (m) => warningsA.push(m),
      });
      expect(t4.mcpSelfHeal).toMatchObject({ skippedReason: "hub_still_unhealthy", consecutiveFailures: 2, circuitOpen: true });

      // Turn 5 (inside circuit_open lockout): blocked by circuit_open!
      nowA += 20_000;
      const t5 = await runAgyAcpTurn({
        cwd: dirA,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "down-5",
        warmSession: warmA,
        env: { MOCK_LOG: logA, MOCK_STATE: stateA },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubDown),
        mcpSelfHeal: { controller: ctrlA, now: () => nowA },
        warn: (m) => warningsA.push(m),
      });
      expect(t5.mcpSelfHeal).toMatchObject({ attempted: false, rebuilt: false, skippedReason: "circuit_open", circuitOpen: true });
      expect(readSpawns(logA)).toHaveLength(1);
      const serializedWarnings = JSON.stringify(warningsA);
      for (const forbidden of ["ntok_secret_selfheal_999", "ntok_leak_body_111", "https://commhub.internal.example", "/home/testuser"]) {
        expect(serializedWarnings).not.toContain(forbidden);
      }
    } finally {
      await warmA.close();
    }

    // 4b: Persistent ACP-side failure (sessionResponse omits commhub) -> rebuilds hit backoff & trip circuit breaker, then half-open recovers!
    const dirB = makeTmpDir();
    const logB = join(dirB, "mock.log");
    const stateB = join(dirB, "state.json");
    writeFileSync(stateB, JSON.stringify({ sessionMcpServers: ["commhub_upload"] }), "utf8");
    const warmB = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const hubOk = { mode: "sse_ok" as const, calls: 0 };
    let nowB = 2_000_000;
    const ctrlB = new AgyMcpSelfHealController({
      baseCooldownMs: 10_000,
      maxCooldownMs: 40_000,
      maxConsecutiveFailures: 2,
      windowMs: 60_000,
      maxRebuildsInWindow: 3,
      circuitOpenMs: 60_000,
    });

    try {
      const b1 = await runAgyAcpTurn({
        cwd: dirB,
        binary: bin,
        prompt: "acp-miss-1",
        warmSession: warmB,
        env: { MOCK_LOG: logB, MOCK_STATE: stateB },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubOk),
        mcpSelfHeal: { controller: ctrlB, now: () => nowB },
      });
      expect(b1.mcpHealth?.commhub.reason).toBe("session_missing_commhub_mcp");
      expect(readSpawns(logB)).toHaveLength(1);

      // Rebuild #1 -> still missing -> failure #1, 10s cooldown
      nowB += 1_000;
      const b2 = await runAgyAcpTurn({
        cwd: dirB,
        binary: bin,
        sessionId: b1.sessionId,
        prompt: "acp-miss-2",
        warmSession: warmB,
        env: { MOCK_LOG: logB, MOCK_STATE: stateB },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubOk),
        mcpSelfHeal: { controller: ctrlB, now: () => nowB },
      });
      expect(b2.mcpSelfHeal).toMatchObject({ attempted: true, rebuilt: true, recovered: false, consecutiveFailures: 1, circuitOpen: false });
      expect(readSpawns(logB)).toHaveLength(2);

      // Within cooldown -> skipped (still 2 spawns)
      nowB += 4_000;
      const b3 = await runAgyAcpTurn({
        cwd: dirB,
        binary: bin,
        sessionId: b1.sessionId,
        prompt: "acp-miss-3",
        warmSession: warmB,
        env: { MOCK_LOG: logB, MOCK_STATE: stateB },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubOk),
        mcpSelfHeal: { controller: ctrlB, now: () => nowB },
      });
      expect(b3.mcpSelfHeal).toMatchObject({ attempted: false, rebuilt: false, skippedReason: "cooldown" });
      expect(readSpawns(logB)).toHaveLength(2);

      // After cooldown -> Rebuild #2 -> still missing -> failure #2 -> circuit OPEN!
      nowB += 12_000;
      const b4 = await runAgyAcpTurn({
        cwd: dirB,
        binary: bin,
        sessionId: b1.sessionId,
        prompt: "acp-miss-4",
        warmSession: warmB,
        env: { MOCK_LOG: logB, MOCK_STATE: stateB },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubOk),
        mcpSelfHeal: { controller: ctrlB, now: () => nowB },
      });
      expect(b4.mcpSelfHeal).toMatchObject({ attempted: true, rebuilt: true, recovered: false, consecutiveFailures: 2, circuitOpen: true });
      expect(readSpawns(logB)).toHaveLength(3);

      // Inside circuit_open window -> skipped (still 3 spawns!)
      nowB += 30_000;
      const b5 = await runAgyAcpTurn({
        cwd: dirB,
        binary: bin,
        sessionId: b1.sessionId,
        prompt: "acp-miss-5",
        warmSession: warmB,
        env: { MOCK_LOG: logB, MOCK_STATE: stateB },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubOk),
        mcpSelfHeal: { controller: ctrlB, now: () => nowB },
      });
      expect(b5.mcpSelfHeal).toMatchObject({ attempted: false, rebuilt: false, skippedReason: "circuit_open", circuitOpen: true });
      expect(readSpawns(logB)).toHaveLength(3);

      // After circuitOpenMs + windowMs elapse and ACP mounts commhub -> half-open probe recovers!
      nowB += 70_000;
      writeFileSync(stateB, JSON.stringify({ sessionMcpServers: ["commhub", "commhub_upload"] }), "utf8");
      const b6 = await runAgyAcpTurn({
        cwd: dirB,
        binary: bin,
        sessionId: b1.sessionId,
        prompt: "acp-recovered",
        warmSession: warmB,
        env: { MOCK_LOG: logB, MOCK_STATE: stateB },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch(hubOk),
        mcpSelfHeal: { controller: ctrlB, now: () => nowB },
      });
      expect(b6.mcpHealth?.status).toBe("healthy");
      expect(b6.mcpSelfHeal).toMatchObject({ attempted: true, rebuilt: true, recovered: true, consecutiveFailures: 0, circuitOpen: false });
      expect(readSpawns(logB)).toHaveLength(4);

      const allPids = readSpawns(logB).map((s) => s.pid);
      await warmB.close();
      for (const pid of allPids) {
        expect(await waitForPidExit(pid)).toBe(true);
      }
    } finally {
      await warmB.close();
    }
  }, 20_000);

  test("5) rolling window limit enforced & zero secret/URL/path leakage across self-heal logs and outcomes", async () => {
    // Rolling window limit unit check
    const ctrl = new AgyMcpSelfHealController({
      baseCooldownMs: 0,
      maxCooldownMs: 0,
      maxConsecutiveFailures: 10,
      windowMs: 60_000,
      maxRebuildsInWindow: 2,
      circuitOpenMs: 60_000,
    });
    expect(ctrl.canAttempt(1_000).allow).toBe(true);
    ctrl.recordRebuild(1_000);
    ctrl.recordSuccess();
    expect(ctrl.canAttempt(2_000).allow).toBe(true);
    ctrl.recordRebuild(2_000);
    ctrl.recordSuccess();
    const blocked = ctrl.canAttempt(3_000);
    expect(blocked).toMatchObject({ allow: false, reason: "window_limit", windowRebuilds: 2 });
    expect(ctrl.canAttempt(62_000).allow).toBe(true);

    // Log sanitization check (zero bearer tokens, ANet tokens, URLs, or local paths)
    const logLine = formatAgyMcpSelfHealLog({
      event: "deferred",
      sessionId: "2fd3a10d-secret-session-full",
      triggerReason: "commhub_mcp_http_error",
      detailReason: "commhub_mcp_http_error",
      consecutiveFailures: 1,
      backoffMs: 30_000,
      error: "Bearer ntok_leak_body_111 atok_leak_err_222 https://commhub.internal.example/mcp /home/testuser/.anet/secret.env",
    });
    expect(logLine).toContain("[antigravity][mcp-self-heal]");
    expect(logLine).toContain("session=2fd3a10d");
    expect(logLine).not.toContain("2fd3a10d-secret-session-full");
    for (const forbidden of [
      "ntok_leak_body_111",
      "atok_leak_err_222",
      "https://commhub.internal.example",
      "/home/testuser",
    ]) {
      expect(logLine).not.toContain(forbidden);
    }
    expect(logLine).toContain("Bearer [REDACTED]");
    expect(logLine).toContain("[REDACTED_TOKEN]");
    expect(logLine).toContain("[REDACTED_URL]");
    expect(logLine).toContain("[REDACTED_PATH]");
  });
});
