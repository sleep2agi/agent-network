import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCodexModelsCatalog, readCodexModelsCatalog } from "./codex-catalog.js";

describe("codex-catalog", () => {
  test("parses models_cache.json shape, filters hidden entries, and preserves effort tiers", () => {
    const parsed = parseCodexModelsCatalog({
      client_version: "0.177.3",
      models: [
        {
          slug: "gpt-6.3-astra",
          visibility: "list",
          default_reasoning_level: "low",
          supported_reasoning_levels: [
            { effort: "low", description: "Fast" },
            { effort: "medium" },
            { effort: "high" },
            { effort: "xhigh" },
            { effort: "max" },
            { effort: "ultra" },
            { effort: "persistent" },
          ],
        },
        {
          slug: "codex-auto-review",
          visibility: "hide",
          supported_reasoning_levels: [{ effort: "high" }],
        },
        {
          slug: "gpt-6.2-sol",
          visibility: "list",
          supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "max" }],
        },
      ],
    });
    expect(parsed).toEqual({
      models: ["gpt-6.3-astra", "gpt-6.2-sol"],
      efforts: [
        "gpt-6.3-astra=low,medium,high,xhigh,max,ultra,persistent",
        "gpt-6.2-sol=low,high,max",
      ],
    });
  });

  test("parses live model/list RPC response shape ({ data: [...] })", () => {
    const parsed = parseCodexModelsCatalog({
      data: [
        {
          id: "gpt-6.3-astra",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "high" },
            { reasoningEffort: "max" },
          ],
        },
        { id: "hidden-model", hidden: true },
        { id: "bad model with spaces" },
      ],
    });
    expect(parsed).toEqual({
      models: ["gpt-6.3-astra"],
      efforts: ["gpt-6.3-astra=low,high,max"],
    });
  });

  test("parses codex-cli 0.162.1 models (gpt-6.1-sol / gpt-6-astra) and degrades cleanly when effort fields are absent", () => {
    const parsed = parseCodexModelsCatalog({
      data: [
        {
          id: "gpt-6.1-sol",
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        },
        {
          id: "gpt-6-astra",
          supported_reasoning_efforts: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }],
        },
        {
          id: "legacy-codex-model",
        },
      ],
    });
    expect(parsed).toEqual({
      models: ["gpt-6.1-sol", "gpt-6-astra", "legacy-codex-model"],
      efforts: [
        "gpt-6.1-sol=low,medium,high,xhigh,max,ultra",
        "gpt-6-astra=low,high,ultra",
      ],
    });
  });

  test("reads models_cache.json from codexHome and returns null when absent or invalid", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-cat-"));
    try {
      expect(readCodexModelsCatalog(dir)).toBeNull();
      writeFileSync(join(dir, "models_cache.json"), "{broken json", "utf8");
      expect(readCodexModelsCatalog(dir)).toBeNull();
      writeFileSync(
        join(dir, "models_cache.json"),
        JSON.stringify({ models: [{ slug: "gpt-6.3-astra", visibility: "list", supported_reasoning_levels: [{ effort: "high" }] }] }),
        "utf8",
      );
      expect(readCodexModelsCatalog(dir)).toEqual({
        models: ["gpt-6.3-astra"],
        efforts: ["gpt-6.3-astra=high"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
