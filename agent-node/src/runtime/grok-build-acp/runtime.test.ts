import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runGrokAcpTurn, GrokModelMismatchError } from "./runtime";
import { buildGrokHomeEnvOverride } from "./grok-node-bridge";
import { probeGrokBillingStandalone } from "./grok-billing-probe";

describe("runGrokAcpTurn runtime evidence", () => {
  test("separates prompt submission from exact prompt-response consumption", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-acp-evidence-"));
    const fake = join(cwd, "fake-grok.js");
    writeFileSync(fake, `#!/usr/bin/env node
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
function send(payload) { process.stdout.write(JSON.stringify(payload) + "\\n"); }
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { authMethods: [{ id: "cached_token" }] } });
  } else if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/new") {
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "grok-evidence-session" } });
  } else if (req.method === "session/prompt") {
    setTimeout(() => send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } }), 25);
  }
});
`);
    chmodSync(fake, 0o755);
    const evidence: string[] = [];
    try {
      const turn = runGrokAcpTurn({
        cwd,
        binary: fake,
        prompt: "exact grok evidence",
        drainMs: 0,
        onSubmitted: () => evidence.push("submitted"),
        onConsumed: () => evidence.push("consumed"),
      });
      for (let i = 0; i < 100 && evidence.length === 0; i++) await Bun.sleep(2);
      expect(evidence).toEqual(["submitted"]);
      await turn;
      expect(evidence).toEqual(["submitted", "consumed"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("ignores unflagged historical session/update replay emitted during session/load (Antigravity ACP)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "acp-load-replay-"));
    const fake = join(cwd, "fake-agy.js");
    writeFileSync(fake, `#!/usr/bin/env node
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
function send(payload) { process.stdout.write(JSON.stringify(payload) + "\\n"); }
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { authMethods: [{ id: "cached_token" }] } });
  } else if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/load") {
    // Standard ACP replay without Grok's _meta.isReplay flag (exact agy acp behavior)
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PRIOR_TURN_1_96KB_" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "old-tool-1" } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PRIOR_TURN_2_" } } } });
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: req.params.sessionId } });
  } else if (req.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CURRENT_TURN_REPLY" } } } });
    send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
  }
});
`);
    chmodSync(fake, 0o755);
    try {
      const result = await runGrokAcpTurn({
        cwd,
        binary: fake,
        sessionId: "agy-existing-session",
        prompt: "what is 2+2?",
        drainMs: 0,
        runtimeLabel: "antigravity",
      });
      expect(result.replyText).toBe("CURRENT_TURN_REPLY");
      expect(result.replyText).not.toContain("PRIOR_TURN");
      expect(result.state.skippedReplay).toBe(3);
      expect(result.state.toolCalls).toBe(0);
      expect(result.state.chunks).toBe(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("#6007 triggers onConsumed idempotently on the first live session/update (not waiting for prompt end) and ignores replays", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "acp-early-consumed-"));
    const fake = join(cwd, "fake-agy-early-consumed.js");
    writeFileSync(fake, `#!/usr/bin/env node
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
function send(payload) { process.stdout.write(JSON.stringify(payload) + "\\n"); }
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { authMethods: [{ id: "cached_token" }] } });
  } else if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/load") {
    // Replay chunk during handshake must NOT trigger onConsumed
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD_REPLAY" } } } });
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: req.params.sessionId } });
  } else if (req.method === "session/prompt") {
    // Flagged replay chunk during prompt must NOT trigger onConsumed
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, _meta: { isReplay: true }, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "REPLAY_THOUGHT" } } } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "LIVE_THINKING" } } } });
    }, 10);
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "run_command" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } } } });
      send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
    }, 120);
  }
});
`);
    chmodSync(fake, 0o755);
    const events: string[] = [];
    let turnFinished = false;
    let consumedBeforeTurnFinished = false;
    try {
      const turn = runGrokAcpTurn({
        cwd,
        binary: fake,
        sessionId: "agy-early-sess",
        prompt: "long tool task",
        drainMs: 0,
        runtimeLabel: "antigravity",
        onSubmitted: () => events.push("submitted"),
        onConsumed: () => {
          events.push("consumed");
          consumedBeforeTurnFinished = !turnFinished;
        },
      });
      const result = await turn;
      turnFinished = true;
      expect(result.replyText).toBe("DONE");
      expect(consumedBeforeTurnFinished).toBe(true);
      // Fired exactly once (idempotent across thought + tool_call + message_chunk + prompt response)
      expect(events).toEqual(["submitted", "consumed"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// #1958 — the configured model must reach the agent and the agent's readback
// must match; a disagreement fails closed before any prompt is sent.
describe("runGrokAcpTurn model selection (#1958)", () => {
  // Fake grok: records argv + every request method/params to LOG_FILE.
  // Behaviour of session/set_model is driven by MODE:
  //   ok        → {_meta:{model:{Ok:<requested>}}} + model_changed(<requested>)
  //   drift     → Ok:"grok-4.7" + model_changed("grok-4.7") regardless of request
  //   unknown   → JSON-RPC -32602 "unknown model id"
  //   nomethod  → JSON-RPC -32601 method not found
  function writeFake(cwd: string): string {
    const fake = join(cwd, "fake-grok.js");
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require("fs");
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const logFile = process.env.LOG_FILE;
const mode = process.env.MODE || "ok";
const entries = { argv: process.argv.slice(2), calls: [] };
function flush() { fs.writeFileSync(logFile, JSON.stringify(entries)); }
function send(payload) { process.stdout.write(JSON.stringify(payload) + "\\n"); }
flush();
rl.on("line", (line) => {
  const req = JSON.parse(line);
  entries.calls.push({ method: req.method, params: req.params });
  flush();
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { authMethods: [{ id: "cached_token" }] } });
  } else if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/new" || req.method === "session/load") {
    send({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: { sessionId: "grok-model-session", update: { sessionUpdate: "model_changed", model_id: "grok-4.7" } } });
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "grok-model-session", models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }, { modelId: "grok-4.6" }] } } });
  } else if (req.method === "session/set_model") {
    if (mode === "unknown") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid params", data: "unknown model id" } });
    } else if (mode === "nomethod") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } });
    } else {
      const applied = mode === "drift" ? "grok-4.7" : req.params.modelId;
      send({ jsonrpc: "2.0", id: req.id, result: { _meta: { model: { Ok: applied } } } });
      send({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: { sessionId: "grok-model-session", update: { sessionUpdate: "model_changed", model_id: applied } } });
    }
  } else if (req.method === "session/prompt") {
    setTimeout(() => send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } }), 10);
  }
});
`);
    chmodSync(fake, 0o755);
    return fake;
  }
  function readLog(file: string): { argv: string[]; calls: Array<{ method: string; params: any }> } {
    return JSON.parse(readFileSync(file, "utf8"));
  }
  const methods = (log: { calls: Array<{ method: string }> }) => log.calls.map((c) => c.method);

  test("configured model goes on argv, is applied with session/set_model, and the readback is reported", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-acp-model-ok-"));
    const logFile = join(cwd, "log.json");
    try {
      const result = await runGrokAcpTurn({
        cwd, binary: writeFake(cwd), prompt: "hi", drainMs: 0, model: "grok-4.6",
        env: { LOG_FILE: logFile, MODE: "ok" },
      });
      const log = readLog(logFile);
      expect(log.argv).toEqual(["agent", "-m", "grok-4.6", "stdio"]);
      const setModel = log.calls.find((c) => c.method === "session/set_model");
      expect(setModel?.params).toEqual({ sessionId: "grok-model-session", modelId: "grok-4.6" });
      expect(methods(log).indexOf("session/set_model")).toBeLessThan(methods(log).indexOf("session/prompt"));
      expect(result.effectiveModel).toBe("grok-4.6");
      expect(result.modelSource).toBe("readback");
      expect(result.state.modelId).toBe("grok-4.6");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("agent applying a different model than configured fails closed before session/prompt", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-acp-model-drift-"));
    const logFile = join(cwd, "log.json");
    try {
      let caught: unknown;
      try {
        await runGrokAcpTurn({ cwd, binary: writeFake(cwd), prompt: "hi", drainMs: 0, model: "grok-4.6", env: { LOG_FILE: logFile, MODE: "drift" } });
      } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(GrokModelMismatchError);
      const msg = String((caught as Error).message);
      expect(msg).toContain('"grok-4.6"');
      expect(msg).toContain('"grok-4.7"');
      expect(methods(readLog(logFile))).not.toContain("session/prompt");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("agent rejecting the model id (-32602 unknown model id) surfaces verbatim and never retries without the model", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-acp-model-unknown-"));
    const logFile = join(cwd, "log.json");
    try {
      let caught: unknown;
      try {
        await runGrokAcpTurn({ cwd, binary: writeFake(cwd), prompt: "hi", drainMs: 0, model: "grok-nope-9", env: { LOG_FILE: logFile, MODE: "unknown" } });
      } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(GrokModelMismatchError);
      expect(String((caught as Error).message)).toContain("unknown model id");
      expect(String((caught as Error).message)).toContain('"grok-nope-9"');
      const log = readLog(logFile);
      expect(methods(log)).not.toContain("session/prompt");
      expect(log.calls.filter((c) => c.method === "session/set_model")).toHaveLength(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a grok build without session/set_model degrades to argv-only and says so", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-acp-model-nomethod-"));
    const logFile = join(cwd, "log.json");
    const stderr: string[] = [];
    try {
      const result = await runGrokAcpTurn({
        cwd, binary: writeFake(cwd), prompt: "hi", drainMs: 0, model: "grok-4.6",
        env: { LOG_FILE: logFile, MODE: "nomethod" }, onStderr: (l) => stderr.push(l),
      });
      expect(result.modelSource).toBe("argv");
      expect(result.effectiveModel).toBe("grok-4.6");
      expect(readLog(logFile).argv).toEqual(["agent", "-m", "grok-4.6", "stdio"]);
      expect(stderr.join("\n")).toContain("no session/set_model");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("no configured model: plain argv, no set_model, and the agent's default is reported as such", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-acp-model-default-"));
    const logFile = join(cwd, "log.json");
    try {
      const result = await runGrokAcpTurn({ cwd, binary: writeFake(cwd), prompt: "hi", drainMs: 0, env: { LOG_FILE: logFile, MODE: "ok" } });
      const log = readLog(logFile);
      expect(log.argv).toEqual(["agent", "stdio"]);
      expect(methods(log)).not.toContain("session/set_model");
      expect(result.modelSource).toBe("default");
      expect(result.effectiveModel).toBe("grok-4.7");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// #1893 — the ACP child must not inherit the whole agent-node process.env:
// config `env` secrets and shell proxy vars leaked into the grok subprocess.
// The sibling grok-build-cli path already projects through the exact
// allowlist in grok-child-env.ts; the ACP path now does the same.
describe("runGrokAcpTurn child environment (#1893)", () => {
  // Fake grok: dumps its own process.env to ENV_FILE on initialize, then
  // answers the standard handshake + prompt.
  function writeEnvFake(cwd: string): string {
    const fake = join(cwd, "fake-grok-env.js");
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require("fs");
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
function send(payload) { process.stdout.write(JSON.stringify(payload) + "\\n"); }
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    fs.writeFileSync(process.env.ENV_FILE, JSON.stringify(process.env));
    send({ jsonrpc: "2.0", id: req.id, result: { authMethods: [{ id: "cached_token" }] } });
  } else if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/new" || req.method === "session/load") {
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: "grok-env-session" } });
  } else if (req.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
  }
});
`);
    chmodSync(fake, 0o755);
    return fake;
  }

  test("config secrets and proxy vars in process.env do not leak into the ACP child", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-acp-env-leak-"));
    const envFile = join(cwd, "child-env.json");
    const saved: Record<string, string | undefined> = {};
    const set = (key: string, value: string) => {
      saved[key] = process.env[key];
      process.env[key] = value;
    };
    try {
      // Secrets a config `env` block would inject into agent-node, plus
      // shell proxy vars and other ambient credentials.
      set("ANET_NODE_SECRET", "node-secret-1893");
      set("COMMHUB_TOKEN", "ntok_secret_1893");
      set("AWS_SECRET_ACCESS_KEY", "aws-secret-1893");
      set("HTTP_PROXY", "http://proxy.example.invalid:8080");
      set("HTTPS_PROXY", "http://proxy.example.invalid:8080");
      set("ALL_PROXY", "socks5://proxy.example.invalid:1080");
      set("NO_PROXY", "localhost,127.0.0.1");
      set("GROK_CODE_XAI_API_KEY", "xai-key-1893");
      set("XAI_API_KEY", "xai-key-1893");
      set("PATH", "/usr/local/bin:/usr/bin:/bin");
      set("LANG", "C.UTF-8");
      const result = await runGrokAcpTurn({
        cwd,
        binary: writeEnvFake(cwd),
        prompt: "hi",
        drainMs: 0,
        env: { ENV_FILE: envFile },
      });
      expect(result.sessionId).toBe("grok-env-session");
      const childEnv = JSON.parse(readFileSync(envFile, "utf8")) as Record<string, string>;
      // Explicit opts.env overrides still reach the child.
      expect(childEnv.ENV_FILE).toBe(envFile);
      // Required inherited vars still reach the child.
      expect(childEnv.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
      expect(childEnv.LANG).toBe("C.UTF-8");
      // Overlay keys are inherited by design: GROK_CODE_XAI_API_KEY is the
      // hot-secret key the ACP runtime reads for xai.api_key auth.
      expect(childEnv.GROK_CODE_XAI_API_KEY).toBe("xai-key-1893");
      // Nothing else from the parent leaks.
      for (const key of [
        "ANET_NODE_SECRET", "COMMHUB_TOKEN", "AWS_SECRET_ACCESS_KEY",
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
        "XAI_API_KEY",
      ]) {
        expect(childEnv[key]).toBeUndefined();
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("production buildGrokHomeEnvOverride + raw spread opts.env + billing probe never bypass allowlist", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "grok-acp-prod-env-1893-"));
    const customHome = join(cwd, "isolated-node");
    const customGrokHome = join(customHome, ".grok");
    const customXdg = join(customHome, "xdg");
    const turnEnvFile = join(cwd, "turn-env.json");
    const rawSpreadEnvFile = join(cwd, "raw-spread-env.json");
    const billingEnvFile = join(cwd, "billing-env.json");
    const saved: Record<string, string | undefined> = {};
    const set = (key: string, value: string) => {
      saved[key] = process.env[key];
      process.env[key] = value;
    };
    const fakeBilling = join(cwd, "fake-grok-billing.js");
    writeFileSync(fakeBilling, `#!/usr/bin/env node
const fs = require("fs");
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
function send(payload) { process.stdout.write(JSON.stringify(payload) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    fs.writeFileSync(process.env.BILLING_ENV_FILE, JSON.stringify(process.env));
    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } });
  } else if (req.method === "_x.ai/billing") {
    send({ jsonrpc: "2.0", id: req.id, result: { used_percent: 30, reset_at: "2026-12-30T00:00:00Z" } });
  }
});
`);
    chmodSync(fakeBilling, 0o755);

    try {
      set("ANET_NODE_SECRET", "prod-node-secret-1893");
      set("COMMHUB_TOKEN", "ntok_prod_secret_1893");
      set("AWS_SECRET_ACCESS_KEY", "aws-prod-secret-1893");
      set("HTTP_PROXY", "http://proxy.example.invalid:8080");
      set("HTTPS_PROXY", "http://proxy.example.invalid:8080");
      set("ALL_PROXY", "socks5://proxy.example.invalid:1080");
      set("NO_PROXY", "localhost,127.0.0.1");
      set("GROK_CODE_XAI_API_KEY", "xai-code-prod-1893");
      set("XAI_API_KEY", "xai-ambient-prod-1893");
      set("PATH", "/usr/local/bin:/usr/bin:/bin");
      set("LANG", "C.UTF-8");

      const fakeBinary = writeEnvFake(cwd);
      const leakedKeys = [
        "ANET_NODE_SECRET", "COMMHUB_TOKEN", "AWS_SECRET_ACCESS_KEY",
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
        "XAI_API_KEY",
      ];

      // 1) Production runGrokAcpTurn shape: cli.ts builds grokTurnEnv via buildGrokHomeEnvOverride(..., process.env, homedir()).
      const grokTurnEnv = buildGrokHomeEnvOverride(customGrokHome, process.env, "/host/home");
      const turnRes = await runGrokAcpTurn({
        cwd,
        binary: fakeBinary,
        prompt: "hi",
        drainMs: 0,
        env: { ...grokTurnEnv, ENV_FILE: turnEnvFile, XDG_CONFIG_HOME: customXdg },
        managedChildEnv: { ANET_MANAGED_NODE_ID: "node_1893" },
      });
      expect(turnRes.sessionId).toBe("grok-env-session");
      const childTurnEnv = JSON.parse(readFileSync(turnEnvFile, "utf8")) as Record<string, string>;
      expect(childTurnEnv.HOME).toBe(customHome);
      expect(childTurnEnv.GROK_HOME).toBe(customGrokHome);
      expect(childTurnEnv.GROK_AUTH_PATH).toBe(join(customGrokHome, "auth.json"));
      expect(childTurnEnv.XDG_CONFIG_HOME).toBe(customXdg);
      expect(childTurnEnv.ANET_MANAGED_NODE_ID).toBe("node_1893");
      expect(childTurnEnv.GROK_CODE_XAI_API_KEY).toBe("xai-code-prod-1893");
      for (const key of leakedKeys) expect(childTurnEnv[key]).toBeUndefined();

      // 2) Defense-in-depth: even if a caller passes raw `{ ...process.env, HOME: ... }`, runtime/client strips unallowlisted parent keys.
      await runGrokAcpTurn({
        cwd,
        binary: fakeBinary,
        prompt: "hi",
        drainMs: 0,
        env: { ...process.env, HOME: customHome, ENV_FILE: rawSpreadEnvFile },
      });
      const childSpreadEnv = JSON.parse(readFileSync(rawSpreadEnvFile, "utf8")) as Record<string, string>;
      expect(childSpreadEnv.HOME).toBe(customHome);
      expect(childSpreadEnv.GROK_CODE_XAI_API_KEY).toBe("xai-code-prod-1893");
      for (const key of leakedKeys) expect(childSpreadEnv[key]).toBeUndefined();

      // 3) Production billing probe shape: cli.ts passes buildGrokHomeEnvOverride(resolvedGrokHome, process.env, homedir()).
      const billingEnv = buildGrokHomeEnvOverride(customGrokHome, process.env, "/host/home");
      const quota = await probeGrokBillingStandalone({
        binary: fakeBilling,
        cwd,
        env: { ...billingEnv, BILLING_ENV_FILE: billingEnvFile },
        timeoutMs: 5_000,
      });
      expect(quota?.source).toBe("acp_billing");
      expect(quota?.remaining_pct).toBe(70);
      const childBillingEnv = JSON.parse(readFileSync(billingEnvFile, "utf8")) as Record<string, string>;
      expect(childBillingEnv.HOME).toBe(customHome);
      expect(childBillingEnv.GROK_HOME).toBe(customGrokHome);
      expect(childBillingEnv.GROK_AUTH_PATH).toBe(join(customGrokHome, "auth.json"));
      expect(childBillingEnv.GROK_CODE_XAI_API_KEY).toBe("xai-code-prod-1893");
      for (const key of leakedKeys) expect(childBillingEnv[key]).toBeUndefined();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
