import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyGrokModelsOutput,
  createGrokCatalogCache,
  GROK_CATALOG_MAX_MODELS,
  mergeGrokCatalogSnapshots,
  parseGrokAcpCatalog,
  parseGrokModelsCliOutput,
  probeGrokAcpModels,
} from "./grok-catalog";

function fixtureJson(...parts: string[]): unknown {
  const candidates = [
    join(process.cwd(), "../agent-network/docs/tests/p-grok-build-capability", ...parts),
    join(process.cwd(), "agent-network/docs/tests/p-grok-build-capability", ...parts),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error(`missing fixture: ${parts.join("/")}`);
  return JSON.parse(readFileSync(found, "utf8"));
}

describe("grok-catalog: ACP real-wire parsing", () => {
  test("extracts model catalog and 512k totalContextTokens from real t6-acp fixtures", () => {
    const initSnap = parseGrokAcpCatalog(fixtureJson("t6-acp", "init.json"));
    expect(initSnap).toEqual({
      models: ["grok-build"],
      currentModelId: "grok-build",
      contextLimits: { "grok-build": 512000 },
      modelEfforts: {},
      efforts: [],
      defaultEfforts: {},
      configOptions: [],
      agentVersion: "0.1.219",
      supportsImagePrompt: false,
    });

    const sessSnap = parseGrokAcpCatalog(fixtureJson("t6-acp", "session-new.json"));
    expect(sessSnap).toEqual({
      models: ["grok-build"],
      currentModelId: "grok-build",
      contextLimits: { "grok-build": 512000 },
      modelEfforts: {},
      efforts: [],
      defaultEfforts: {},
      configOptions: [],
      agentVersion: null,
      supportsImagePrompt: null,
    });
  });

  test("extracts grok 1.0.112 real-wire per-model reasoningEfforts, agentVersion, image capability, and _x.ai/models/list", async () => {
    const init112 = {
      protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { image: true, audio: false, embeddedContext: true } },
      _meta: {
        agentVersion: "1.0.112",
        modelState: {
          currentModelId: "grok-4.6",
          availableModels: [
            {
              modelId: "grok-4.6",
              _meta: {
                totalContextTokens: 500000,
                supportsReasoningEffort: true,
                reasoningEffort: "high",
                reasoningEfforts: [
                  { id: "xhigh", value: "xhigh", default: false },
                  { id: "high", value: "high", default: true },
                  { id: "medium", value: "medium", default: false },
                  { id: "low", value: "low", default: false },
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
                  { id: "high", value: "high", default: true },
                  { id: "medium", value: "medium", default: false },
                  { id: "low", value: "low", default: false },
                ],
              },
            },
          ],
        },
      },
    };
    const parsed = parseGrokAcpCatalog(init112);
    expect(parsed).toEqual({
      models: ["grok-4.6", "grok-4.5"],
      currentModelId: "grok-4.6",
      contextLimits: { "grok-4.6": 500000, "grok-4.5": 500000 },
      modelEfforts: {
        "grok-4.6": ["xhigh", "high", "medium", "low"],
        "grok-4.5": ["high", "medium", "low"],
      },
      efforts: [
        "grok-4.6=xhigh,high,medium,low",
        "grok-4.5=high,medium,low",
      ],
      defaultEfforts: { "grok-4.6": "high", "grok-4.5": "high" },
      configOptions: [],
      agentVersion: "1.0.112",
      supportsImagePrompt: true,
    });

    // Real `_x.ai/models/list` nests payload under `{ result: { currentModelId, availableModels } }`
    const probed = await probeGrokAcpModels({
      async request<R>(): Promise<R> {
        return { result: init112._meta.modelState } as R;
      },
    });
    expect(probed?.models).toEqual(["grok-4.6", "grok-4.5"]);
    expect(probed?.efforts).toEqual([
      "grok-4.6=xhigh,high,medium,low",
      "grok-4.5=high,medium,low",
    ]);

    // Older build returning -32601 degrades gracefully to null
    const legacy = await probeGrokAcpModels({
      async request(): Promise<never> {
        throw Object.assign(new Error("Method not found"), { code: -32601 });
      },
    });
    expect(legacy).toBeNull();
  });

  test("parses multi-model _x.ai/models/update + configOptions while dropping hidden/malformed entries", () => {
    const snap = parseGrokAcpCatalog({
      currentModelId: "grok-4.7",
      availableModels: [
        { modelId: "grok-4.7", _meta: { totalContextTokens: 512000 } },
        { modelId: "grok-4.6", _meta: { totalContextTokens: 256000 } },
        { modelId: "internal-hidden", hidden: true },
        { modelId: "bad model with spaces" },
        { modelId: "https://evil.example/token=abc" },
        { modelId: "grok-4.6", _meta: { totalContextTokens: -1 } }, // duplicate + invalid ctx
      ],
      configOptions: [
        {
          id: "reasoning_effort",
          category: "thought_level",
          currentValue: "medium",
          options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "bad value!" }],
        },
        {
          id: "invalid id",
          options: [{ value: "x" }],
        },
      ],
    });
    expect(snap).toEqual({
      models: ["grok-4.7", "grok-4.6"],
      currentModelId: "grok-4.7",
      contextLimits: { "grok-4.7": 512000, "grok-4.6": 256000 },
      modelEfforts: {},
      efforts: [],
      defaultEfforts: {},
      configOptions: [
        {
          id: "reasoning_effort",
          category: "thought_level",
          currentValue: "medium",
          values: ["low", "medium", "high"],
        },
      ],
      agentVersion: null,
      supportsImagePrompt: null,
    });
  });

  test("caps catalog at GROK_CATALOG_MAX_MODELS and returns null on empty/malformed inputs", () => {
    const huge = Array.from({ length: GROK_CATALOG_MAX_MODELS + 50 }, (_, i) => ({ modelId: `grok-m-${i}` }));
    const parsed = parseGrokAcpCatalog({ availableModels: huge });
    expect(parsed?.models).toHaveLength(GROK_CATALOG_MAX_MODELS);
    expect(parseGrokAcpCatalog(null)).toBeNull();
    expect(parseGrokAcpCatalog({})).toBeNull();
    expect(parseGrokAcpCatalog({ availableModels: [{ modelId: "not a slug" }] })).toBeNull();
  });
});

describe("grok-catalog: CLI parsing, login classification & cache", () => {
  test("parses JSON and tabular text outputs of `grok models` and ignores prose/headers", () => {
    const jsonSnap = parseGrokModelsCliOutput(JSON.stringify({
      currentModelId: "grok-4.7",
      models: [{ id: "grok-4.7", contextWindow: 512000 }, { id: "grok-4.6" }],
    }));
    expect(jsonSnap?.models).toEqual(["grok-4.7", "grok-4.6"]);
    expect(jsonSnap?.contextLimits).toEqual({ "grok-4.7": 512000 });

    const textSnap = parseGrokModelsCliOutput([
      "Available models:",
      "  * grok-4.7\tGrok 4.7 (default)",
      "    grok-4.6  Grok 4.6 fast",
      "    grok-4.5-mini",
      "Run grok login to unlock more models",
      "https://x.ai/docs?token=secret",
    ].join("\n"));
    expect(textSnap).toEqual({
      models: ["grok-4.7", "grok-4.6", "grok-4.5-mini"],
      currentModelId: "grok-4.7",
      contextLimits: {},
      modelEfforts: {},
      efforts: [],
      defaultEfforts: {},
      configOptions: [],
      agentVersion: null,
      supportsImagePrompt: null,
    });
  });

  test("classifies logged_in, needs_login (including grok 1.0.24/1.0.112 exit-0 unauth!), and unknown honestly", () => {
    expect(classifyGrokModelsOutput({ status: 0, stdout: "grok-4.7\ngrok-4.6\n", stderr: "" })).toEqual({
      models: ["grok-4.7", "grok-4.6"],
      loginState: "logged_in",
      contextLimits: {},
      modelEfforts: {},
      efforts: [],
      defaultEfforts: {},
      configOptions: [],
    });
    // Real grok 1.0.24 & 1.0.112 behavior: exit code 0 with "You are not authenticated." + fallback list
    expect(classifyGrokModelsOutput({
      status: 0,
      stdout: "You are not authenticated.\n\nDefault model: grok-4.6\n\nAvailable models:\n  * grok-4.6 (default)\n  - grok-4.5\n",
      stderr: "",
    })).toEqual({
      models: null,
      loginState: "needs_login",
      contextLimits: {},
      modelEfforts: {},
      efforts: [],
      defaultEfforts: {},
      configOptions: [],
    });
    expect(classifyGrokModelsOutput({ status: 1, stdout: "", stderr: "Please run `grok login` first" })).toEqual({
      models: null,
      loginState: "needs_login",
      contextLimits: {},
      modelEfforts: {},
      efforts: [],
      defaultEfforts: {},
      configOptions: [],
    });
    expect(classifyGrokModelsOutput({ status: 127, stdout: "", stderr: "command not found" })).toEqual({
      models: null,
      loginState: "unknown",
      contextLimits: {},
      modelEfforts: {},
      efforts: [],
      defaultEfforts: {},
      configOptions: [],
    });
  });

  test("createGrokCatalogCache caches TTL, supports forceRefresh, and merges live ACP metadata", async () => {
    let calls = 0;
    const cache = createGrokCatalogCache({
      run: () => {
        calls += 1;
        return { status: 0, stdout: calls === 1 ? "grok-4.6\n" : "grok-4.7\ngrok-4.6\n", stderr: "" };
      },
    }, 60_000);

    expect(cache.current()).toEqual({
      models: null,
      loginState: "unknown",
      contextLimits: {},
      modelEfforts: {},
      efforts: [],
      defaultEfforts: {},
      configOptions: [],
    });

    await cache.refresh(1_000);
    await cache.refresh(2_000); // within TTL → no re-probe
    expect(calls).toBe(1);
    expect(cache.current().models).toEqual(["grok-4.6"]);

    cache.mergeLiveCatalog(parseGrokAcpCatalog({
      currentModelId: "grok-4.7",
      availableModels: [{ modelId: "grok-4.7", _meta: { totalContextTokens: 512000 } }],
    }));
    expect(cache.current().models).toEqual(["grok-4.7", "grok-4.6"]);
    expect(cache.current().contextLimits).toEqual({ "grok-4.7": 512000 });

    await cache.forceRefresh(3_000);
    expect(calls).toBe(2);
    expect(mergeGrokCatalogSnapshots(null, null)).toBeNull();
  });
});

describe("#49 catalog login boundaries", () => {
  const live = parseGrokAcpCatalog({ availableModels: [{ modelId: "old", totalContextTokens: 1024 }] });
  const ok = { status: 0, stdout: "grok-new\n", stderr: "" };

  for (const reason of ["You are not authenticated.", "Access token has expired", "session_expired", "JWT expired", "refresh token revoked", "HTTP 401"]) {
    test(reason + " clears live and CLI data despite a successful exit and fallback list", async () => {
      let stderr = "";
      const cache = createGrokCatalogCache({ run: () => ({ ...ok, stderr }) }, 10);
      await cache.refresh(1);
      expect(cache.mergeLiveCatalog(live).contextLimits).toEqual({ old: 1024 });
      stderr = reason;
      const loggedOut = await cache.refresh(20);
      expect(loggedOut.loginState).toBe("needs_login");
      expect(loggedOut.models).toBeNull();
      expect(loggedOut.contextLimits).toEqual({});
      expect(cache.mergeLiveCatalog(live)).toEqual(loggedOut);
      stderr = "";
      expect((await cache.refresh(40)).models).toEqual(["grok-new"]);
      expect(cache.current().contextLimits).toEqual({});
    });
  }

  test("account switch fences an in-flight probe and clears old metadata immediately", async () => {
    let finish!: (out: typeof ok) => void;
    const pending = new Promise<typeof ok>(resolve => { finish = resolve; });
    let calls = 0;
    const cache = createGrokCatalogCache({ runAsync: async () => ++calls === 1 ? pending : ok });
    cache.mergeLiveCatalog(live);
    const old = cache.refresh();
    const switched = cache.forceRefresh();
    expect(cache.current().models).toBeNull();
    expect(cache.mergeLiveCatalog(live).contextLimits).toEqual({});
    finish({ ...ok, stdout: "grok-old\n" });
    expect((await old).models).toBeNull();
    expect((await switched).models).toEqual(["grok-new"]);
    expect(cache.current().contextLimits).toEqual({});
    expect(calls).toBe(2);
  });

  test("failed login refresh cannot revive cached limits", async () => {
    const cache = createGrokCatalogCache({ runAsync: async () => { throw new Error("offline"); } });
    cache.mergeLiveCatalog(live);
    expect((await cache.forceRefresh()).loginState).toBe("unknown");
    expect(cache.mergeLiveCatalog(live).models).toBeNull();
  });
});
