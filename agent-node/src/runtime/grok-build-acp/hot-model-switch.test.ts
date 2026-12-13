import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrokModelMismatchError, runGrokAcpTurn } from "./runtime";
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
    if (mode === "nomethod_warm") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (req.params.modelId === "grok-unknown") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid params", data: "unknown model id" } });
      return;
    }
    activeModel = req.params.modelId;
    send({ jsonrpc: "2.0", id: req.id, result: { _meta: { model: { Ok: activeModel } } } });
    send({
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: { sessionId: "grok-warm-ses", update: { sessionUpdate: "model_changed", model_id: activeModel } },
    });
  } else if (req.method === "session/set_config_option") {
    if (mode === "no_config_option") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "_x.ai/billing") {
    send({ jsonrpc: "2.0", id: req.id, result: { billing: { used_percent: 20, balance_usd: 16, limit_usd: 20 } } });
  } else if (req.method === "session/prompt") {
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
          modelId: activeModel,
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
