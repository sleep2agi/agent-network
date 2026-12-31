// #6174 / #6175 PR 2A — Integration & unit tests for agent-node Grok ACP dynamic catalog,
// hot model/reasoningEffort config apply (with cold fallback), honest usage/quota bridge,
// isolated Grok login state monitoring, and cli.ts wiring invariants.

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeApplyMode, isGrokAcpRuntime, validateLocalPatch } from "./config-apply";
import { createGrokCatalogCache, parseGrokAcpCatalog, type GrokCatalogSnapshot } from "./grok-build-acp/grok-catalog";
import {
  buildGrokCatalogSnapshotFields,
  buildGrokHomeEnvOverride,
  classifyGrokModelAuthError,
  grokCatalogFieldsChanged,
  grokQuotaSnapshotChanged,
  mergeGrokQuotaSignal,
  resolveGrokHomeForNode,
  resolveGrokReasoningEffort,
} from "./grok-build-acp/grok-node-bridge";
import {
  buildGrokTurnOkQuotaSignal,
  classifyGrokBalanceError,
  createGrokSessionUsageAccumulator,
  type GrokQuotaSnapshot,
  type GrokTurnUsageResult,
} from "./grok-build-acp/grok-usage-quota";
import { runGrokAcpTurn } from "./grok-build-acp/runtime";
import { createGrokWarmSessionManager } from "./grok-build-acp/warm-session";
import { createGrokLoginStateMonitor } from "./grok-login";

function makeJwt(payload: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${hdr}.${body}.sig`;
}

describe("#6174 config-apply Grok ACP model + modelReasoningEffort validation & hot mode", () => {
  test("isGrokAcpRuntime matches Grok ACP aliases and excludes grok-build-cli and other runtimes", () => {
    expect(isGrokAcpRuntime("grok-build-acp")).toBe(true);
    expect(isGrokAcpRuntime("grok-build")).toBe(true);
    expect(isGrokAcpRuntime("grok-acp")).toBe(true);
    expect(isGrokAcpRuntime("grok")).toBe(true);
    expect(isGrokAcpRuntime("grok-build-cli")).toBe(false);
    expect(isGrokAcpRuntime("grok-cli")).toBe(false);
    expect(isGrokAcpRuntime("claude-agent-sdk")).toBe(false);
    expect(isGrokAcpRuntime("codex-app-server")).toBe(false);
    expect(isGrokAcpRuntime(null)).toBe(false);
  });

  test("validateLocalPatch allows flags.modelReasoningEffort on Grok ACP while still rejecting Codex-only flags", () => {
    expect(validateLocalPatch({ model: "grok-4.6", flags: { modelReasoningEffort: "xhigh" } }, { runtime: "grok-build-acp" })).toBeNull();
    expect(validateLocalPatch({ flags: { modelReasoningEffort: "high" } }, { runtime: "grok" })).toBeNull();

    const invalidEffort = validateLocalPatch({ flags: { modelReasoningEffort: "turbo" } }, { runtime: "grok-build-acp" });
    expect(invalidEffort?.field).toBe("flags.modelReasoningEffort");

    const codexOnly = validateLocalPatch({ flags: { approvalPolicy: "never" } }, { runtime: "grok-build-acp" });
    expect(codexOnly?.field).toBe("flags.approvalPolicy");

    const cliEffort = validateLocalPatch({ flags: { modelReasoningEffort: "high" } }, { runtime: "grok-build-cli" });
    expect(cliEffort?.field).toBe("flags.modelReasoningEffort");

    // Non-Grok runtimes keep existing behavior unchanged.
    const claudeEffort = validateLocalPatch({ flags: { modelReasoningEffort: "high" } }, { runtime: "claude-agent-sdk" });
    expect(claudeEffort?.field).toBe("flags.modelReasoningEffort");
  });

  test("computeApplyMode classifies Grok ACP model/effort patches as hot only when grokHotConfigCapable=true", () => {
    expect(computeApplyMode({ model: "grok-4.6" }, { runtime: "grok-build-acp", grokHotConfigCapable: true })).toBe("hot");
    expect(computeApplyMode({ flags: { modelReasoningEffort: "xhigh" } }, { runtime: "grok-build-acp", grokHotConfigCapable: true })).toBe("hot");
    expect(computeApplyMode({ model: "grok-4.6", flags: { modelReasoningEffort: "medium" } }, { runtime: "grok-build-acp", grokHotConfigCapable: true })).toBe("hot");

    // Mixed with restart-tier flag or channels -> restart
    expect(computeApplyMode({ model: "grok-4.6", flags: { timeout: 60_000 } }, { runtime: "grok-build-acp", grokHotConfigCapable: true })).toBe("restart");
    expect(computeApplyMode({ model: "grok-4.6", channels: ["telegram"] }, { runtime: "grok-build-acp", grokHotConfigCapable: true })).toBe("restart");

    // Without capability bit or on grok-build-cli -> restart (fail-safe)
    expect(computeApplyMode({ model: "grok-4.6" }, { runtime: "grok-build-acp", grokHotConfigCapable: false })).toBe("restart");
    expect(computeApplyMode({ model: "grok-4.6" }, { runtime: "grok-build-cli", grokHotConfigCapable: true })).toBe("restart");
  });
});

describe("#6174 / #6175 grok-node-bridge snapshot, quota honesty, env isolation & auth errors", () => {
  test("resolveGrokHomeForNode and buildGrokHomeEnvOverride isolate custom GROK_HOME without breaking default", () => {
    expect(resolveGrokHomeForNode({ configGrokHome: "/tmp/n1/.grok", envGrokHome: "/tmp/env/.grok", homeDir: "/home/user" })).toBe("/tmp/n1/.grok");
    expect(resolveGrokHomeForNode({ envGrokHome: "/tmp/env-grok", homeDir: "/home/user" })).toBe("/tmp/env-grok");
    expect(resolveGrokHomeForNode({ homeDir: "/home/user" })).toBe("/home/user/.grok");

    const defaultEnv = buildGrokHomeEnvOverride(
      "/home/user/.grok",
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/user",
        GROK_CODE_XAI_API_KEY: "xai-code-key",
        XAI_API_KEY: "xai-ambient-secret",
        ANET_NODE_SECRET: "node-secret",
        COMMHUB_TOKEN: "ntok_secret",
        HTTP_PROXY: "http://proxy.example.invalid:8080",
        HTTPS_PROXY: "http://proxy.example.invalid:8080",
      },
      "/home/user",
    );
    expect(defaultEnv.HOME).toBe("/home/user");
    expect(defaultEnv.PATH).toBe("/usr/bin:/bin");
    expect(defaultEnv.GROK_HOME).toBe("/home/user/.grok");
    expect(defaultEnv.GROK_AUTH_PATH).toBe("/home/user/.grok/auth.json");
    expect(defaultEnv.GROK_CODE_XAI_API_KEY).toBe("xai-code-key");
    expect(defaultEnv.XAI_API_KEY).toBeUndefined();
    expect(defaultEnv.ANET_NODE_SECRET).toBeUndefined();
    expect(defaultEnv.COMMHUB_TOKEN).toBeUndefined();
    expect(defaultEnv.HTTP_PROXY).toBeUndefined();
    expect(defaultEnv.HTTPS_PROXY).toBeUndefined();

    const customDot = buildGrokHomeEnvOverride(
      "/tmp/node-a/.grok",
      {
        PATH: "/usr/bin:/bin",
        HOME: "/home/user",
        ANET_NODE_SECRET: "node-secret",
        HTTP_PROXY: "http://proxy.example.invalid:8080",
      },
      "/home/user",
    );
    expect(customDot.HOME).toBe("/tmp/node-a");
    expect(customDot.GROK_HOME).toBe("/tmp/node-a/.grok");
    expect(customDot.GROK_AUTH_PATH).toBe("/tmp/node-a/.grok/auth.json");
    expect(customDot.ANET_NODE_SECRET).toBeUndefined();
    expect(customDot.HTTP_PROXY).toBeUndefined();

    const customFlat = buildGrokHomeEnvOverride("/tmp/node-b-grok", { HOME: "/home/user" }, "/home/user");
    expect(customFlat.HOME).toBe("/tmp/node-b-grok");
    expect(customFlat.GROK_HOME).toBe("/tmp/node-b-grok");
  });

  test("buildGrokCatalogSnapshotFields emits ACP capabilities + efforts and omits unavailable catalog/quota (never fakes 0)", async () => {
    let loggedIn = false;
    const cache = createGrokCatalogCache({
      runAsync: async () => ({
        status: 0,
        stdout: loggedIn ? "grok-4.6\n" : "You are not authenticated.\nAvailable models:\n- grok-4.6\n",
        stderr: "",
      }),
    });
    await cache.refresh();
    const unauthFields = buildGrokCatalogSnapshotFields({
      executionMode: "acp",
      catalog: cache.current(),
      quota: null,
    });
    expect(unauthFields).toEqual({
      grok_hot_config_capable: true,
      grok_hot_model_capable: true,
    });
    expect("grok_models" in unauthFields).toBe(false);
    expect("grok_model_efforts" in unauthFields).toBe(false);
    expect("grok_quota" in unauthFields).toBe(false);

    // Live ACP 1.0.112 catalog merges models + efforts
    const live112 = parseGrokAcpCatalog({
      agentCapabilities: { promptCapabilities: { image: true } },
      _meta: {
        agentVersion: "1.0.112",
        modelState: {
          currentModelId: "grok-4.6",
          availableModels: [
            {
              modelId: "grok-4.6",
              _meta: {
                totalContextTokens: 500000,
                reasoningEfforts: [{ value: "xhigh" }, { value: "high", default: true }, { value: "medium" }, { value: "low" }],
              },
            },
            {
              modelId: "grok-4.5",
              _meta: {
                totalContextTokens: 500000,
                reasoningEfforts: [{ value: "high", default: true }, { value: "medium" }, { value: "low" }],
              },
            },
          ],
        },
      },
    });
    expect(cache.mergeLiveCatalog(live112).models).toBeNull();
    loggedIn = true;
    await cache.forceRefresh();
    cache.mergeLiveCatalog(live112);

    const acpFields = buildGrokCatalogSnapshotFields({
      executionMode: "acp",
      catalog: cache.current(),
      quota: null,
    });
    expect(acpFields).toEqual({
      grok_hot_config_capable: true,
      grok_hot_model_capable: true,
      grok_models: ["grok-4.6", "grok-4.5"],
      grok_model_contexts: { "grok-4.6": 500000, "grok-4.5": 500000 },
      grok_model_efforts: ["grok-4.6=xhigh,high,medium,low", "grok-4.5=high,medium,low"],
    });
    expect(grokCatalogFieldsChanged(unauthFields, acpFields)).toBe(true);

    // grok-build-cli must NOT advertise ACP hot capabilities
    const cliFields = buildGrokCatalogSnapshotFields({
      executionMode: "cli",
      catalog: cache.current(),
      quota: null,
    });
    expect("grok_hot_config_capable" in cliFields).toBe(false);
    expect("grok_hot_model_capable" in cliFields).toBe(false);
    expect(cliFields.grok_models).toEqual(["grok-4.6", "grok-4.5"]);
  });

  test("mergeGrokQuotaSignal preserves honesty: omits empty turn_ok, retains billing across warm turns, surfaces & recovers 402", () => {
    const turnOk = buildGrokTurnOkQuotaSignal("2026-12-13T12:00:00.000Z");
    // Unobserved billing + turn_ok stays null (never fabricates all-null quota object)
    expect(mergeGrokQuotaSignal(null, turnOk)).toBeNull();

    const billing: GrokQuotaSnapshot = {
      status: "ok",
      observed_at: "2026-12-13T12:00:00.000Z",
      source: "acp_billing",
      balance_exhausted: false,
      remaining_pct: 78.5,
      used_pct: 21.5,
      resets_at: "2026-12-20T00:00:00.000Z",
      remaining_usd: 15.7,
      limit_usd: 20,
      detail_code: null,
    };
    const afterBilling = mergeGrokQuotaSignal(null, billing);
    expect(afterBilling).toEqual(billing);
    expect(grokQuotaSnapshotChanged(null, afterBilling)).toBe(true);

    // Warm turn without billing RPC keeps real billing numbers intact
    const afterWarmOk = mergeGrokQuotaSignal(afterBilling, buildGrokTurnOkQuotaSignal("2026-12-13T12:01:00.000Z"));
    expect(afterWarmOk).toEqual(billing);
    expect(grokQuotaSnapshotChanged(afterBilling, afterWarmOk)).toBe(false);

    // 402 error immediately marks balance_exhausted=true with null percentages (never 0%)
    const err402 = classifyGrokBalanceError({ http_status: 402, message: "402 Payment Required" }, "2026-12-13T12:02:00.000Z");
    expect(err402).not.toBeNull();
    const after402 = mergeGrokQuotaSignal(afterWarmOk, err402);
    expect(after402?.balance_exhausted).toBe(true);
    expect(after402?.remaining_pct).toBeNull();
    expect(after402?.detail_code).toBe("http_402_balance_exhausted");
    expect(grokQuotaSnapshotChanged(afterWarmOk, after402)).toBe(true);

    // Subsequent successful turn clears stale 402 honestly without fabricating percentages
    const recovered = mergeGrokQuotaSignal(after402, buildGrokTurnOkQuotaSignal("2026-12-13T12:05:00.000Z"));
    expect(recovered?.status).toBe("ok");
    expect(recovered?.balance_exhausted).toBe(false);
    expect(recovered?.remaining_pct).toBeNull();
    expect(grokQuotaSnapshotChanged(after402, recovered)).toBe(true);
  });

  test("classifyGrokModelAuthError distinguishes expired vs revoked and never misclassifies 402", () => {
    expect(classifyGrokModelAuthError(new Error("HTTP 401 Unauthorized"))).toBe("revoked");
    expect(classifyGrokModelAuthError(new Error("no supported non-interactive auth method"))).toBe("revoked");
    expect(classifyGrokModelAuthError(new Error("OAuth token expired; please re-authenticate"))).toBe("expired");
    expect(classifyGrokModelAuthError({ http_status: 402, message: "402 Payment Required" })).toBeNull();
    expect(classifyGrokModelAuthError(new Error("network socket timeout"))).toBeNull();
  });

  test("resolveGrokReasoningEffort validates effort values strictly", () => {
    expect(resolveGrokReasoningEffort({ modelReasoningEffort: "xhigh" })).toBe("xhigh");
    expect(resolveGrokReasoningEffort({ modelReasoningEffort: "low" })).toBe("low");
    expect(resolveGrokReasoningEffort({ modelReasoningEffort: "invalid-tier" })).toBeUndefined();
    expect(resolveGrokReasoningEffort(undefined)).toBeUndefined();
  });
});

function writeFakeGrokVersioned(
  dir: string,
  opts: { version: "1.0.24" | "1.0.112"; failWarmSetModel?: boolean },
): string {
  const fake = join(dir, `fake-grok-${opts.version}.mjs`);
  const imageCap = opts.version === "1.0.112";
  writeFileSync(
    fake,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.LOG_FILE;
const argv = process.argv.slice(2);
const mIdx = argv.indexOf("-m");
let currentModel = mIdx >= 0 && argv[mIdx + 1] ? argv[mIdx + 1] : "grok-4.6";
let setModelCalls = 0;
const log = (o) => logFile && appendFileSync(logFile, JSON.stringify(o) + "\\n");
log({ event: "spawn", pid: process.pid, argv, model: currentModel });

const availableModels = [
  {
    modelId: "grok-4.6",
    _meta: {
      totalContextTokens: 500000,
      supportsReasoningEffort: true,
      reasoningEffort: "high",
      reasoningEfforts: [
        { value: "xhigh" }, { value: "high", default: true }, { value: "medium" }, { value: "low" },
      ],
    },
  },
  {
    modelId: "grok-4.5",
    _meta: {
      totalContextTokens: 500000,
      supportsReasoningEffort: true,
      reasoningEffort: "high",
      reasoningEfforts: [
        { value: "high", default: true }, { value: "medium" }, { value: "low" },
      ],
    },
  },
];

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  log({ event: "rpc", pid: process.pid, method: req.method, params: req.params });
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: ${imageCap} } },
        authMethods: [{ id: "cached_token" }],
        _meta: { agentVersion: ${JSON.stringify(opts.version)}, modelState: { currentModelId: currentModel, availableModels } },
      },
    });
  } else if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/new" || req.method === "session/load") {
    const sid = req.params?.sessionId || "grok-ses-1";
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId: sid, models: { currentModelId: currentModel, availableModels } } });
  } else if (req.method === "session/set_model") {
    setModelCalls += 1;
    if (${opts.failWarmSetModel === true} && setModelCalls > 1) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    currentModel = req.params.modelId;
    send({ jsonrpc: "2.0", id: req.id, result: { _meta: { model: { Ok: currentModel } } } });
  } else if (req.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: req.id, result: { configOptions: [{ id: req.params.configId, currentValue: req.params.value }] } });
  } else if (req.method === "_x.ai/billing") {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "unsupported" } });
  } else if (req.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK:" + currentModel } },
      },
    });
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        stopReason: "end_turn",
        _meta: { totalTokens: 6000, inputTokens: 5000, cachedReadTokens: 1000, outputTokens: 1000, modelId: currentModel },
      },
    });
  }
});
`,
    "utf8",
  );
  chmodSync(fake, 0o755);
  return fake;
}

describe("#6174 / #6175 dual-version (1.0.24 & 1.0.112) warm fallback, usage accumulator & login isolation", () => {
  test("grok 1.0.112 supports hot model/effort switch, image capability, usage accumulation, and honest null quota", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grok-112-wire-"));
    const logFile = join(dir, "events.jsonl");
    const warm = createGrokWarmSessionManager({ idleTtlMs: 60_000 });
    const cache = createGrokCatalogCache();
    const acc = createGrokSessionUsageAccumulator();
    let quota: GrokQuotaSnapshot | null = null;
    let supportsImage: boolean | null = null;
    let lastContext: ReturnType<typeof acc.recordTurn> = null;

    try {
      const bin = writeFakeGrokVersioned(dir, { version: "1.0.112" });
      const runOpts = (model: string, effort: string, sessionId?: string) => ({
        cwd: dir,
        binary: bin,
        model,
        sessionId,
        prompt: "ping",
        drainMs: 0,
        warmSession: warm,
        hotModelSwitch: true,
        reasoningEffort: effort,
        probeBilling: true,
        env: { LOG_FILE: logFile },
        onCatalog: (c: GrokCatalogSnapshot) => {
          if (c.supportsImagePrompt !== null) supportsImage = c.supportsImagePrompt;
          cache.mergeLiveCatalog(c);
        },
        onUsage: (u: GrokTurnUsageResult) => {
          lastContext = acc.recordTurn("grok-ses-1", u);
        },
        onBalanceSignal: (q: GrokQuotaSnapshot) => {
          quota = mergeGrokQuotaSignal(quota, q);
        },
      });

      const t1 = await runGrokAcpTurn(runOpts("grok-4.6", "high"));
      expect(t1.effectiveModel).toBe("grok-4.6");
      expect(supportsImage).toBe(true);
      expect(quota).toBeNull(); // `_x.ai/billing` returned -32601 -> honestly stays null
      expect(lastContext).toMatchObject({
        context_tokens: 6000,
        context_limit: 500000,
        session_input: 4000, // uncached: 5000 - 1000
        session_output: 1000,
        session_cache_read: 1000,
      });

      // Turn 2: hot switch model + reasoningEffort on the SAME warm child
      const t2 = await runGrokAcpTurn(runOpts("grok-4.5", "medium", t1.sessionId));
      expect(t2.reusedWarmSession).toBe(true);
      expect(t2.hotSwitchedModel).toBe(true);
      expect(t2.effectiveModel).toBe("grok-4.5");
      expect(lastContext).toMatchObject({
        session_input: 8000,
        session_output: 2000,
        session_cache_read: 2000,
      });

      const fields = buildGrokCatalogSnapshotFields({ executionMode: "acp", catalog: cache.current(), quota });
      expect(fields.grok_models).toEqual(["grok-4.6", "grok-4.5"]);
      expect(fields.grok_model_efforts).toEqual(["grok-4.6=xhigh,high,medium,low", "grok-4.5=high,medium,low"]);
      expect("grok_quota" in fields).toBe(false);
    } finally {
      await warm.close("test");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("grok 1.0.24 hot-switch failure (-32601) automatically falls back to cold respawn with zero dropped turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grok-024-fallback-"));
    const logFile = join(dir, "events.jsonl");
    const warm = createGrokWarmSessionManager({ idleTtlMs: 60_000 });
    let supportsImage: boolean | null = null;

    try {
      const bin = writeFakeGrokVersioned(dir, { version: "1.0.24", failWarmSetModel: true });
      const t1 = await runGrokAcpTurn({
        cwd: dir,
        binary: bin,
        model: "grok-4.6",
        prompt: "first",
        drainMs: 0,
        warmSession: warm,
        hotModelSwitch: true,
        reasoningEffort: "high",
        env: { LOG_FILE: logFile },
        onCatalog: (c) => {
          if (c.supportsImagePrompt !== null) supportsImage = c.supportsImagePrompt;
        },
      });
      expect(t1.effectiveModel).toBe("grok-4.6");
      expect(supportsImage).toBe(false);

      // Turn 2 switches to grok-4.5; warm session/set_model fails with -32601 -> clean cold respawn with -m grok-4.5
      const t2 = await runGrokAcpTurn({
        cwd: dir,
        binary: bin,
        sessionId: t1.sessionId,
        model: "grok-4.5",
        prompt: "second",
        drainMs: 0,
        warmSession: warm,
        hotModelSwitch: true,
        reasoningEffort: "medium",
        env: { LOG_FILE: logFile },
      });
      expect(t2.reusedWarmSession).toBeUndefined();
      expect(t2.warmMissReason).toBe("fallback");
      expect(t2.effectiveModel).toBe("grok-4.5");
      expect(t2.replyText).toBe("OK:grok-4.5");

      const spawns = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .filter((e) => e.event === "spawn");
      expect(spawns).toHaveLength(2);
      expect(spawns[1].model).toBe("grok-4.5");
    } finally {
      await warm.close("test");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isolated Grok login state monitor masks account, reflects auth transitions, and never leaks raw tokens", () => {
    const root = mkdtempSync(join(tmpdir(), "grok-login-mon-"));
    const nodeA = join(root, "node-a");
    const nodeB = join(root, "node-b");
    let authState: "ok" | "expired" | "revoked" | "unknown" = "unknown";
    try {
      const futureExp = Math.floor(Date.now() / 1000) + 7200;
      const jwtA = makeJwt({ email: "alice.dev@example.com", exp: futureExp });
      const monitorA = createGrokLoginStateMonitor({
        grokHome: nodeA,
        getModelAuthState: () => authState,
      });
      const monitorB = createGrokLoginStateMonitor({ grokHome: nodeB });

      // Missing auth.json -> fail-closed needs_login
      expect(monitorA.snapshot()).toEqual({
        grok_login_capable: true,
        grok_login_state: "needs_login",
        grok_account: null,
      });

      // Write valid isolated auth.json ONLY in nodeA -> nodeB remains needs_login
      rmSync(nodeA, { recursive: true, force: true });
      const { mkdirSync } = require("node:fs") as typeof import("node:fs");
      mkdirSync(nodeA, { recursive: true, mode: 0o700 });
      mkdirSync(nodeB, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(nodeA, "auth.json"),
        JSON.stringify({
          "https://accounts.x.ai::grok-cli-client": {
            access_token: jwtA,
            refresh_token: "rt_secret_never_leak",
            expires_at: futureExp,
          },
        }),
        { mode: 0o600 },
      );

      expect(monitorA.tick()).toBe(true);
      const snapA = monitorA.snapshot();
      expect(snapA.grok_login_capable).toBe(true);
      expect(snapA.grok_login_state).toBe("logged_in");
      expect(snapA.grok_account).toContain("***");
      expect(JSON.stringify(snapA)).not.toContain("alice.dev@example.com");
      expect(JSON.stringify(snapA)).not.toContain("rt_secret_never_leak");
      expect(JSON.stringify(snapA)).not.toContain(jwtA);

      // Node B stays isolated (needs_login)
      expect(monitorB.refresh()).toEqual({ state: "needs_login", account: null });

      // Runtime 401 -> revoked flips monitorA to needs_login
      authState = "revoked";
      expect(monitorA.tick()).toBe(true);
      expect(monitorA.snapshot()).toEqual({
        grok_login_capable: true,
        grok_login_state: "needs_login",
        grok_account: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("#6174 / #6175 cli.ts wiring invariants (TDZ, non-Grok isolation, warm lifecycle, shutdown)", () => {
  test("cli.ts declares Grok monitors before use, gates snapshot strictly to RUNTIME === 'grok', wires warm hot-switch/usage, and closes on exit", () => {
    const cli = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");

    const monitorDeclIdx = cli.indexOf("let grokLoginStateMonitor:");
    const managerDeclIdx = cli.indexOf("let grokLoginManager:");
    const catalogDeclIdx = cli.indexOf("let grokCatalogCache:");
    const effectiveModelDeclIdx = cli.indexOf("let grokEffectiveModel:");
    const reportStatusIdx = cli.indexOf("const reportStatus = async");
    const startupInitIdx = cli.indexOf("grokLoginStateMonitor = createGrokLoginStateMonitor(");

    expect(monitorDeclIdx).toBeGreaterThan(0);
    expect(managerDeclIdx).toBeGreaterThan(0);
    expect(catalogDeclIdx).toBeGreaterThan(0);
    expect(effectiveModelDeclIdx).toBeGreaterThan(0);
    expect(effectiveModelDeclIdx).toBeLessThan(reportStatusIdx);
    expect(monitorDeclIdx).toBeLessThan(reportStatusIdx);
    expect(monitorDeclIdx).toBeLessThan(startupInitIdx);

    // Strictly gated to RUNTIME === "grok" in config_snapshot (zero side effects on non-Grok nodes)
    expect(cli).toContain('...(RUNTIME === "grok" ? grokLoginSnapshotFields() : {}),');
    expect(cli).toContain('...(RUNTIME === "grok" ? grokCatalogSnapshotFields() : {}),');
    expect(cli).toContain("...(grokLoginManager ? { grokLogin: grokLoginManager } : {}),");

    // ProcessWithGrok wires warmSession + hotModelSwitch + reasoningEffort + probeBilling + callbacks
    expect(cli).toContain("warmSession: getDefaultGrokWarmSession(),");
    expect(cli).toContain("hotModelSwitch: true,");
    expect(cli).toContain("reasoningEffort: grokReasoningEffort,");
    expect(cli).toContain("probeBilling: true,");
    expect(cli).toContain("shouldProbeBilling:");
    expect(cli).toContain("grokBillingProber = createGrokBillingProber(");
    expect(cli).toContain("grokBillingProber?.probeIfDue({ force: true })");
    expect(cli).toContain("grokBillingProber?.close();");
    expect(cli).toContain("grokUsageAccumulator.recordTurn(");
    expect(cli).toContain("updateRuntimeContextUsageSnapshot(accumulated, { push: true, forcePush: true })");

    // Config apply passes grokHotConfigCapable and cleans up warm runtime on restart/shutdown
    expect(cli).toContain('grokHotConfigCapable: RUNTIME === "grok" && GROK_EXECUTION_MODE === "acp"');
    expect(cli).toContain('closeGrokWarmRuntime("config restart_only")');
    expect(cli).toContain('closeGrokWarmRuntime("config restart")');
    expect(cli).toContain('closeGrokWarmRuntime("signal shutdown")');
    expect(cli).toContain("grokLoginManager?.close();");

    // Initial report handshake avoids pre-register push race
    expect(cli).toContain("grokInitialReportReady = true;");
  });
});
