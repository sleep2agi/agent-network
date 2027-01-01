import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelActiveAcpTurn } from "../acp-runner/active-turn";
import { canRetryGrokSetup, GrokModelMismatchError, runGrokAcpTurn, type GrokAcpTurnOptions } from "./runtime";
import {
  computeAcpWarmContextKey,
  createGrokWarmSessionManager,
  resolveGrokWarmIdleTtlMs,
} from "./warm-session";
import type { GrokCatalogSnapshot } from "./grok-catalog";
import type { GrokQuotaSnapshot, GrokTurnUsageResult } from "./grok-usage-quota";

function writeFakeWarmGrok(cwd: string): string {
  const fake = join(cwd, "fake-warm-grok.js");
  writeFileSync(fake, `#!/usr/bin/env node
const fs = require("fs");
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const logFile = process.env.LOG_FILE;
const mode = process.env.MODE || "ok";

function append(entry) {
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}
append({ event: "spawn", argv: process.argv.slice(2) });

let activeModel = "grok-4.7";
function send(payload) { process.stdout.write(JSON.stringify(payload) + "\\n"); }

rl.on("line", (line) => {
  const req = JSON.parse(line);
  append({ event: "rpc", method: req.method, params: req.params });
  const reject = (message = "Internal error", data) =>
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message, data } });
  if (req.method === "session/cancel") return process.exit(0);
  if (mode === "always" && req.method === "initialize") return reject();
  if (mode === req.method && !fs.existsSync(logFile + ".once")) {
    fs.writeFileSync(logFile + ".once", "1");
    return reject();
  }
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        authMethods: [{ id: "cached_token" }],
        _meta: {
          modelState: {
            currentModelId: activeModel,
            availableModels: [
              { modelId: "grok-4.7", _meta: { totalContextTokens: 512000 } },
              { modelId: "grok-4.6", _meta: { totalContextTokens: 256000 } },
            ],
          },
        },
      },
    });
  } else if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/new" || req.method === "session/load") {
    send({
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: { sessionId: "grok-warm-ses", update: { sessionUpdate: "model_changed", model_id: activeModel } },
    });
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "grok-warm-ses",
        models: {
          currentModelId: activeModel,
          availableModels: [
            { modelId: "grok-4.7", _meta: { totalContextTokens: 512000 } },
            { modelId: "grok-4.6", _meta: { totalContextTokens: 256000 } },
          ],
        },
        configOptions: [
          { id: "reasoning_effort", currentValue: "medium", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
        ],
      },
    });
  } else if (req.method === "session/set_model") {
    if (mode === "nomethod_warm" || (mode === "legacy_switch" && req.params.modelId === "grok-4.6")) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (req.params.modelId === "grok-unknown") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid params", data: "unknown model id" } });
      return;
    }
    activeModel = req.params.modelId;
    if (mode === "empty_model") {
      send({ jsonrpc: "2.0", id: req.id, result: {} });
      for (const [sessionId, isReplay] of [["old", false], ["grok-warm-ses", true]]) {
        send({ jsonrpc: "2.0", method: "_x.ai/session_notification",
          params: { sessionId, _meta: { isReplay }, update: { sessionUpdate: "model_changed", model_id: "wrong" } } });
      }
      return;
    }
    send({ jsonrpc: "2.0", id: req.id, result: { _meta: { model: { Ok: activeModel } } } });
    send({
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: { sessionId: "grok-warm-ses", update: { sessionUpdate: "model_changed", model_id: activeModel } },
    });
  } else if (req.method === "session/set_config_option") {
    if (mode === "invalid_effort") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid params" } });
      return;
    }
    if (mode === "readback" || mode === "drift") {
      send({ jsonrpc: "2.0", id: req.id, result: { configOptions: [
        { id: "reasoning_effort", currentValue: mode === "drift" ? "low" : req.params.value }
      ] } });
      return;
    }
    if (mode === "no_config_option") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "_x.ai/billing") {
    send({ jsonrpc: "2.0", id: req.id, result: { billing: { used_percent: 20, balance_usd: 16, limit_usd: 20 } } });
  } else if (req.method === "session/prompt") {
    const key = req.params.prompt[0].text;
    const update = (sessionUpdate) => {
      if (sessionUpdate.startsWith("tool_call")) append({ event: "tool" });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId,
        update: { sessionUpdate, toolCallId: "write", content: { type: "text", text: "x" } } } });
    };
    if (key === "exit") return process.exit(1);
    if (key === "empty") return send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
    if (key === "silent") return;
    if (key === "cancel") return setTimeout(reject, 100);
    if (key === "interrupt") { update("agent_message_chunk"); return; }
    if (key === "internal") return reject();
    if (key === "ambiguous") return reject("HTTP 503 Service Unavailable");
    if (key === "number") return reject("request 429 disconnected");
    if (key === "tool") { update("tool_call"); return reject(); }
    if (key === "tool-rate") { update("tool_call_update"); return reject("Rate limit exceeded"); }
    if (key === "late") { reject("Rate limit exceeded"); return setTimeout(() => update("tool_call"), 5); }
    if (key === "stream") {
      let n = 0;
      const timer = setInterval(() => {
        update("agent_message_chunk");
        if (++n === 10) {
          clearInterval(timer);
          send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
        }
      }, 50);
      return;
    }
    if (key === "capacity") return reject("Selected model is at capacity.");
    if (key === "rate" && !fs.existsSync(logFile + ".rate")) {
      fs.writeFileSync(logFile + ".rate", "1");
      return reject("Internal error", { http_status: 429 });
    }
    if (mode === "402") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32603,
          message: "Internal error",
          data: { message: "API error (status 402 Payment Required): Grok Build usage balance exhausted", http_status: 402 },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "grok-warm-ses",
        _meta: { totalTokens: 12000 },
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLY:" + activeModel } },
      },
    });
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        stopReason: "end_turn",
        _meta: {
          modelId: mode === "empty_model" ? undefined : mode === "prompt_drift" ? "other" : activeModel,
          totalTokens: 12000,
          inputTokens: 11500,
          outputTokens: 500,
          cachedReadTokens: 8000,
          reasoningTokens: 120,
        },
      },
    });
  }
});
`);
  chmodSync(fake, 0o755);
  return fake;
}

function readLog(file: string): Array<Record<string, any>> {
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("#6174 Grok ACP warm hot-model switch, catalog, usage & 402 signals", () => {
  test("computeAcpWarmContextKey keeps model sensitivity by default and ignores model only when excludeModel=true", () => {
    const base = {
      binary: "grok",
      argv: ["agent", "-m", "grok-4.7", "stdio"],
      cwd: "/tmp/proj",
      model: "grok-4.7",
      backendToolsHintEnabled: true,
    };
    const changed = {
      ...base,
      argv: ["agent", "-m", "grok-4.6", "stdio"],
      model: "grok-4.6",
    };
    expect(computeAcpWarmContextKey(base)).not.toBe(computeAcpWarmContextKey(changed));
    expect(computeAcpWarmContextKey({ ...base, excludeModel: true }))
      .toBe(computeAcpWarmContextKey({ ...changed, excludeModel: true }));
    expect(resolveGrokWarmIdleTtlMs({ ANET_GROK_WARM_IDLE_TTL_MS: "0" })).toBe(0);
  });

  test("hot-switches model & config option in-place on the same warm child while reporting catalog + usage", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-hot-switch-"));
    const logFile = join(cwd, "events.jsonl");
    const warm = createGrokWarmSessionManager({ idleTtlMs: 60_000 });
    const catalogs: GrokCatalogSnapshot[] = [];
    const usages: GrokTurnUsageResult[] = [];
    const balances: GrokQuotaSnapshot[] = [];

    try {
      const bin = writeFakeWarmGrok(cwd);
      const t1 = await runGrokAcpTurn({
        cwd,
        binary: bin,
        model: "grok-4.7",
        prompt: "first",
        drainMs: 0,
        warmSession: warm,
        hotModelSwitch: true,
        reasoningEffort: "xhigh",
        probeBilling: true,
        env: { LOG_FILE: logFile },
        onCatalog: (c) => catalogs.push(c),
        onUsage: (u) => usages.push(u),
        onBalanceSignal: (b) => balances.push(b),
      });
      expect(t1.reusedWarmSession).toBeUndefined();
      expect(t1.replyText).toBe("REPLY:grok-4.7");
      expect(t1.effectiveModel).toBe("grok-4.7");
      expect(t1.catalog?.models).toEqual(["grok-4.7", "grok-4.6"]);
      expect(t1.catalog?.contextLimits).toEqual({ "grok-4.7": 512000, "grok-4.6": 256000 });
      expect(t1.turnUsage?.turnDelta?.inputTokens).toBe(3500);
      expect(t1.turnUsage?.contextSnapshot?.context_limit).toBe(512000);

      // Turn 2 switches to grok-4.6 on the SAME warm child (zero respawn!)
      // and probes `_x.ai/billing` post-turn on the live ACP client (#6182).
      const t2 = await runGrokAcpTurn({
        cwd,
        binary: bin,
        sessionId: t1.sessionId,
        model: "grok-4.6",
        prompt: "second",
        drainMs: 0,
        warmSession: warm,
        hotModelSwitch: true,
        reasoningEffort: "xhigh",
        probeBilling: true,
        env: { LOG_FILE: logFile },
        onUsage: (u) => usages.push(u),
        onBalanceSignal: (b) => balances.push(b),
      });
      expect(t2.reusedWarmSession).toBe(true);
      expect(t2.hotSwitchedModel).toBe(true);
      expect(t2.effectiveModel).toBe("grok-4.6");
      expect(t2.modelSource).toBe("readback");
      expect(t2.replyText).toBe("REPLY:grok-4.6");
      expect(t2.turnUsage?.contextSnapshot?.context_limit).toBe(256000);

      // Turn 3 with shouldProbeBilling: () => false skips redundant `_x.ai/billing` RPC
      const t3 = await runGrokAcpTurn({
        cwd,
        binary: bin,
        sessionId: t1.sessionId,
        model: "grok-4.6",
        prompt: "third",
        drainMs: 0,
        warmSession: warm,
        hotModelSwitch: true,
        reasoningEffort: "xhigh",
        probeBilling: true,
        shouldProbeBilling: () => false,
        env: { LOG_FILE: logFile },
        onUsage: (u) => usages.push(u),
        onBalanceSignal: (b) => balances.push(b),
      });
      expect(t3.reusedWarmSession).toBe(true);

      const events = readLog(logFile);
      const spawns = events.filter((e) => e.event === "spawn");
      expect(spawns).toHaveLength(1);
      const billingCalls = events.filter((e) => e.event === "rpc" && e.method === "_x.ai/billing");
      expect(billingCalls).toHaveLength(2);
      // session/set_config_option sent once (deduplicated across warm turns) with reasoning_effort=xhigh
      const configCalls = events.filter((e) => e.event === "rpc" && e.method === "session/set_config_option");
      expect(configCalls).toHaveLength(1);
      expect(configCalls[0]?.params).toEqual({ sessionId: "grok-warm-ses", configId: "reasoning_effort", value: "xhigh" });
      expect(catalogs.length).toBeGreaterThanOrEqual(1);
      expect(usages).toHaveLength(3);
      expect(balances[0]?.source).toBe("acp_billing");
      expect(balances[0]?.remaining_pct).toBe(80);
      expect(balances[1]?.source).toBe("acp_billing");
      expect(balances[1]?.remaining_pct).toBe(80);
      expect(balances[2]?.source).toBe("turn_ok");
      expect(balances.every((b) => b.status === "ok" && !b.balance_exhausted)).toBe(true);
    } finally {
      await warm.close("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("degrades gracefully when older grok returns -32601 on session/set_model or session/set_config_option", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-legacy-degrade-"));
    const logFile = join(cwd, "events.jsonl");
    const warm = createGrokWarmSessionManager({ idleTtlMs: 60_000 });
    try {
      const bin = writeFakeWarmGrok(cwd);
      const t1 = await runGrokAcpTurn({
        cwd,
        binary: bin,
        model: "grok-4.7",
        prompt: "first",
        drainMs: 0,
        warmSession: warm,
        hotModelSwitch: true,
        configOverrides: { reasoning_effort: "high" },
        env: { LOG_FILE: logFile, MODE: "no_config_option" },
      });
      expect(t1.replyText).toBe("REPLY:grok-4.7");

      // Now simulate older server rejecting session/set_model (-32601) during warm switch → cold respawn with -m grok-4.6
      const t2 = await runGrokAcpTurn({
        cwd,
        binary: bin,
        sessionId: t1.sessionId,
        model: "grok-4.6",
        prompt: "second",
        drainMs: 0,
        warmSession: warm,
        hotModelSwitch: true,
        env: { LOG_FILE: logFile, MODE: "nomethod_warm" },
      });
      expect(t2.effectiveModel).toBe("grok-4.6");
      expect(t2.modelSource).toBe("argv");
      const spawns = readLog(logFile).filter((e) => e.event === "spawn");
      expect(spawns).toHaveLength(2);
      expect(spawns[1]?.argv).toEqual(["agent", "-m", "grok-4.6", "stdio"]);
    } finally {
      await warm.close("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("fails closed on unknown model (-32602) and emits honest 402 exhausted balance signal without retrying", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-402-and-mismatch-"));
    const logFile = join(cwd, "events.jsonl");
    const warm = createGrokWarmSessionManager({ idleTtlMs: 60_000 });
    const signals: GrokQuotaSnapshot[] = [];
    try {
      const bin = writeFakeWarmGrok(cwd);
      const t1 = await runGrokAcpTurn({
        cwd,
        binary: bin,
        model: "grok-4.7",
        prompt: "ok turn",
        drainMs: 0,
        warmSession: warm,
        hotModelSwitch: true,
        env: { LOG_FILE: logFile },
      });

      // Unknown model during warm hot-switch must fail closed (GrokModelMismatchError), never cold-retry silently
      let mismatchErr: unknown;
      try {
        await runGrokAcpTurn({
          cwd,
          binary: bin,
          sessionId: t1.sessionId,
          model: "grok-unknown",
          prompt: "should fail",
          drainMs: 0,
          warmSession: warm,
          hotModelSwitch: true,
          env: { LOG_FILE: logFile },
        });
      } catch (e) {
        mismatchErr = e;
      }
      expect(mismatchErr).toBeInstanceOf(GrokModelMismatchError);

      // 402 exhausted error must surface honest balance_exhausted signal with null numeric fields
      let err402: unknown;
      try {
        await runGrokAcpTurn({
          cwd,
          binary: bin,
          model: "grok-4.7",
          prompt: "hit 402",
          drainMs: 0,
          env: { LOG_FILE: logFile, MODE: "402" },
          onBalanceSignal: (s) => signals.push(s),
        });
      } catch (e) {
        err402 = e;
      }
      expect(err402).toBeTruthy();
      expect(signals).toHaveLength(1);
      expect(signals[0]?.status).toBe("exhausted");
      expect(signals[0]?.balance_exhausted).toBe(true);
      expect(signals[0]?.detail_code).toBe("http_402_balance_exhausted");
      expect(signals[0]?.remaining_pct).toBeNull();
      expect(signals[0]?.remaining_usd).toBeNull();
    } finally {
      await warm.close("test");
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// Exercise the actual CLI catch and fresh-session path without booting a daemon.
const cli = readFileSync(join(import.meta.dir, "../../cli.ts"), "utf8");
const start = cli.indexOf("  const firstSessionId = grokSessionId", cli.indexOf("async function processWithGrok("));
const retryBody = new Bun.Transpiler({ loader: "ts" }).transformSync(
  "async function dispatch() {\n" + cli.slice(start, cli.indexOf("\n}", start)) + "\n}",
);
const dispatch = new Function("runOnce", "grokSessionId", "clearGrokSession", "turnMeta", "canRetryGrokSetup", `
  const grokLoginGeneration = 1, turnLoginGen = 1, grokLoginStateMonitor = null;
  const SESSION_ID = "", suppressActiveTurnRetries = false, warn = () => {};
  const classifyGrokModelAuthError = () => null, isGrokBalanceExhaustedError = () => false;
  const invalidateGrokWarmSession = async () => {};
  ${retryBody}
  return dispatch();
`);

async function exercise(prompt: string, opts: Partial<GrokAcpTurnOptions> = {}, setup = "") {
  const cwd = mkdtempSync(join(tmpdir(), "grok-replay-"));
  const logFile = join(cwd, "log");
  const warm = createGrokWarmSessionManager({ idleTtlMs: 60_000 });
  const waits: number[] = [];
  let clears = 0;
  const common = {
    cwd, binary: writeFakeWarmGrok(cwd), warmSession: warm, drainMs: 0,
    env: { LOG_FILE: logFile, MODE: setup },
    capacityRetrySleep: async (ms: number) => { waits.push(ms); },
  };
  try {
    const id = setup ? (setup === "session/new" ? undefined : "existing")
      : (await runGrokAcpTurn({ ...common, prompt: "prime" })).sessionId;
    const offset = setup ? 0 : readLog(logFile).length;
    const run = (sessionId?: string) => runGrokAcpTurn({ ...common, sessionId, prompt, ...opts });
    const outcome = await dispatch(run, id, () => clears++, opts, canRetryGrokSetup)
      .then((result: any) => ({ result, error: null }), (error: any) => ({ result: null, error }));
    const entries = readLog(logFile).slice(offset);
    return { ...outcome, clears, waits,
      prompts: entries.filter(e => e.method === "session/prompt").length,
      tools: entries.filter(e => e.event === "tool").length,
      spawns: entries.filter(e => e.event === "spawn").length,
    };
  } finally {
    await warm.close("test");
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("Grok ACP replay boundary (#47)", () => {
  for (const phase of ["initialize", "authenticate", "session/load", "session/new"]) {
    test(phase + " internal failure recovers once before submitting", async () => {
      const r = await exercise("ok", {}, phase);
      expect(r.result?.replyText).toBe("REPLY:grok-4.7");
      expect([r.spawns, r.prompts, r.tools, r.clears]).toEqual([2, 1, 0, phase === "session/new" ? 0 : 1]);
    });
  }
  test("repeated setup failure stops after a single rebuild", async () => {
    const r = await exercise("ok", {}, "always");
    expect(r.error).toBeInstanceOf(Error);
    expect([r.spawns, r.prompts, r.tools, r.clears]).toEqual([2, 0, 0, 1]);
  });
  test("a consumer callback is not evidence of provider refusal", async () => {
    const r = await exercise("empty", {
      onConsumed: () => { throw Object.assign(new Error("Rate limit exceeded"), { code: 429 }); },
    });
    expect([r.prompts, r.tools, r.clears, r.waits]).toEqual([1, 0, 0, []]);
  });
  for (const key of ["internal", "ambiguous", "number", "exit", "tool", "tool-rate", "silent"]) {
    test(key + " never replays a submitted warm turn", async () => {
      const r = await exercise(key, { timeoutMs: 300 });
      expect(r.error).toBeInstanceOf(Error);
      expect([r.prompts, r.tools, r.spawns, r.clears, r.waits]).toEqual([1, key.startsWith("tool") ? 1 : 0, 0, 0, []]);
      if (key === "silent") expect(r.error.userReplyText).toContain("静默超时");
      if (key !== "tool-rate") expect(r.error.userReplyText).toContain("未自动重试");
    });
  }
  test("a cold prompt failure cannot trigger the outer fresh-session path", async () => {
    const r = await exercise("internal", {}, "cold");
    expect(r.error.userReplyText).toContain("未自动重试");
    expect([r.spawns, r.prompts, r.tools, r.clears]).toEqual([1, 1, 0, 0]);
  });
  test("cooperative interrupt followed by process exit stays cancelled", async () => {
    const r = await exercise("interrupt", {
      taskId: "interrupt", onLiveUpdate: () => cancelActiveAcpTurn({ taskId: "interrupt" }),
    });
    expect(r.result?.stopReason).toBe("cancelled");
    expect([r.prompts, r.tools, r.spawns, r.clears]).toEqual([1, 0, 0, 0]);
  });
  test("live events extend a prompt beyond its idle budget", async () => {
    const r = await exercise("stream", { timeoutMs: 300 });
    expect(r.result?.replyText).toBe("x".repeat(10));
    expect([r.prompts, r.spawns, r.tools]).toEqual([1, 0, 0]);
  });
  test("only confirmed refusals retain bounded backoff", async () => {
    const rate = await exercise("rate");
    expect(rate.result?.replyText).toBe("REPLY:grok-4.7");
    expect([rate.prompts, rate.tools, rate.clears, rate.waits]).toEqual([2, 0, 0, [30000]]);
    const busy = await exercise("capacity");
    expect(busy.error.message).toContain("已自动重试 3 次");
    expect([busy.prompts, busy.tools, busy.clears, busy.waits]).toEqual([4, 0, 0, [30000, 60000, 120000]]);
  });
  test("late tool evidence or stop during backoff vetoes a capacity retry", async () => {
    const late = await exercise("late", { capacityRetrySleep: () => Bun.sleep(100) });
    expect([late.prompts, late.tools, late.clears]).toEqual([1, 1, 0]);
    expect(late.error.message).toContain("未自动重试");
    let stopped = false;
    const stop = await exercise("rate", {
      shouldSuppressRetry: () => stopped, capacityRetrySleep: async () => { stopped = true; },
    });
    expect([stop.prompts, stop.tools, stop.clears]).toEqual([1, 0, 0]);
    expect(stop.error).toBeInstanceOf(Error);
  });
  test("cancellation with an internal error never clears or resubmits", async () => {
    const abort = new AbortController();
    const r = await exercise("cancel", {
      signal: abort.signal, onSubmitted: () => setTimeout(() => abort.abort(new Error("Internal error")), 40),
    });
    expect(r.error).toBeInstanceOf(Error);
    expect([r.prompts, r.tools, r.spawns, r.clears]).toEqual([1, 0, 0, 0]);
  });
});

import { GrokSwitchTracker } from "./grok-node-bridge";

async function withSwitchFixture(mode: string, check: (turn: (model: string, effort: string) =>
  ReturnType<typeof runGrokAcpTurn>, tracker: GrokSwitchTracker, events: () => ReturnType<typeof readLog>) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "grok-receipt-"));
  const log = join(cwd, "events.jsonl");
  const warm = createGrokWarmSessionManager({ idleTtlMs: 60_000 });
  const tracker = new GrokSwitchTracker();
  try {
    const binary = writeFakeWarmGrok(cwd);
    let sessionId: string | undefined;
    await check(async (model, reasoningEffort) => {
      const current = tracker.begin();
      const result = await runGrokAcpTurn({
        cwd, binary, model, reasoningEffort, warmSession: warm, hotModelSwitch: true,
        env: { LOG_FILE: log, MODE: mode }, sessionId, prompt: "one business prompt", drainMs: 0,
        onSwitch: current.record,
      });
      sessionId = result.sessionId;
      return result;
    }, tracker, () => readLog(log));
  } finally {
    await warm.close("test");
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("effort-only hot switch, confirmed by RPC currentValue on the same session", async () => {
  await withSwitchFixture("readback", async (turn, tracker, events) => {
    const first = await turn("grok-4.7", "high");
    const next = await turn("grok-4.7", "low");
    expect(next.sessionId).toBe(first.sessionId);
    expect(next.reusedWarmSession).toBe(true);
    expect(events().filter(e => e.method === "session/set_model")).toHaveLength(1);
    expect(events().filter(e => e.method === "session/set_config_option")).toHaveLength(2);
    expect(tracker.fields("grok-4.7", "low")).toMatchObject({
      grok_model_switch: { status: "confirmed", accepted: true },
      grok_reasoning_effort_switch: { desired: "low", status: "confirmed", accepted: true },
    });
    await expect(turn("grok-unknown", "low")).rejects.toBeInstanceOf(GrokModelMismatchError);
    expect(tracker.fields("grok-unknown").grok_model_switch).toMatchObject({
      status: "unconfirmed", accepted: false, rpc_code: -32602,
    });
    expect(events().filter(e => e.method === "session/prompt")).toHaveLength(2);
  });
});

for (const [mode, status, accepted, code] of [
  ["no_config_option", "unsupported", false, -32601], ["invalid_effort", "unconfirmed", false, -32602],
  ["drift", "unconfirmed", true], ["ok", "accepted", true],
] as const) {
  test("independent effort receipt and exactly one prompt per turn: " + mode, async () => {
    await withSwitchFixture(mode, async (turn, tracker, events) => {
      await turn("grok-4.7", "low");
      const next = await turn("grok-4.6", "high");
      expect(next.hotSwitchedModel).toBe(true);
      expect(tracker.fields("grok-4.6", "high")).toMatchObject({
        grok_hot_config_capable: code !== -32601, grok_hot_model_capable: true,
        grok_model_switch: { desired: "grok-4.6", status: "confirmed" },
        grok_reasoning_effort_switch: { desired: "high", status, accepted, ...(code ? { rpc_code: code } : {}) },
      });
      expect(events().filter(e => e.method === "session/prompt")).toHaveLength(2);
      expect(events().filter(e => e.event === "spawn")).toHaveLength(1);
    });
  });
}

test("warm method missing retries setup cold once, argv is never confirmation", async () => {
  await withSwitchFixture("legacy_switch", async (turn, tracker, events) => {
    await turn("grok-4.7", "low");
    const result = await turn("grok-4.6", "medium");
    expect(result.warmMissReason).toBe("fallback");
    expect(result.modelSource).toBe("argv");
    expect(tracker.fields("grok-4.6", "medium")).toMatchObject({
      grok_hot_model_capable: false, grok_hot_config_capable: true,
      grok_model_switch: { status: "unsupported", accepted: false, rpc_code: -32601 },
      grok_reasoning_effort_switch: { status: "accepted", accepted: true },
    });
    expect(events().filter(e => e.method === "session/prompt")).toHaveLength(2);
  });
});

test("empty model ACK and stale/replayed notifications cannot confirm the requested model", async () => {
  await withSwitchFixture("empty_model", async (turn, tracker) => {
    await turn("grok-4.7", "low");
    expect(tracker.fields("grok-4.7").grok_model_switch).toMatchObject({ status: "accepted", accepted: true });
  });
});

test("contradictory prompt metadata revokes confirmation without replaying or retaining the child", async () => {
  await withSwitchFixture("prompt_drift", async (turn, tracker, events) => {
    await turn("grok-4.7", "high");
    expect(tracker.fields("grok-4.7").grok_model_switch).toMatchObject({ status: "unconfirmed", accepted: true });
    expect((await turn("grok-4.7", "low")).reusedWarmSession).toBeUndefined();
    expect(events().filter(e => e.method === "session/prompt")).toHaveLength(2);
  });
});
