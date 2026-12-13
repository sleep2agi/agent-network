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
      configOptions: [],
    });

    const sessSnap = parseGrokAcpCatalog(fixtureJson("t6-acp", "session-new.json"));
    expect(sessSnap).toEqual({
      models: ["grok-build"],
      currentModelId: "grok-build",
      contextLimits: { "grok-build": 512000 },
      configOptions: [],
    });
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
      configOptions: [
        {
          id: "reasoning_effort",
          category: "thought_level",
          currentValue: "medium",
          values: ["low", "medium", "high"],
        },
      ],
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
      configOptions: [],
    });
  });

  test("classifies logged_in, needs_login, and unknown honestly without inventing models", () => {
    expect(classifyGrokModelsOutput({ status: 0, stdout: "grok-4.7\ngrok-4.6\n", stderr: "" })).toEqual({
      models: ["grok-4.7", "grok-4.6"],
      loginState: "logged_in",
      contextLimits: {},
      configOptions: [],
    });
    expect(classifyGrokModelsOutput({ status: 1, stdout: "", stderr: "Please run `grok login` first" })).toEqual({
      models: null,
      loginState: "needs_login",
      contextLimits: {},
      configOptions: [],
    });
    expect(classifyGrokModelsOutput({ status: 127, stdout: "", stderr: "command not found" })).toEqual({
      models: null,
      loginState: "unknown",
      contextLimits: {},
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
