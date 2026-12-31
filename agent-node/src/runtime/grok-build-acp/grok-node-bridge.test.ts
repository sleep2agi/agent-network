import { describe, expect, test } from "bun:test";
import { classifyGrokModelsOutput, parseGrokAcpCatalog, type GrokCatalogProbeResult } from "./grok-catalog";
import { buildGrokCatalogSnapshotFields, grokCatalogFieldsChanged } from "./grok-node-bridge";

const catalog = classifyGrokModelsOutput({
  status: 0, stderr: "", stdout: JSON.stringify({ models: [
    { id: "grok-a", _meta: { totalContextTokens: 128000 } },
    { id: "grok-b", contextWindow: 256000 },
    { id: "grok-c" },
  ] }),
});
const project = (data: GrokCatalogProbeResult, executionMode: "acp" | "cli" = "acp") =>
  buildGrokCatalogSnapshotFields({ executionMode, catalog: data, quota: null });

describe("#49 Grok model context projection", () => {
  test("map limits by slug, omit missing windows and orphan keys in both modes", () => {
    const data = { ...catalog, contextLimits: { orphan: 4096, ...catalog.contextLimits } };
    for (const mode of ["cli", "acp"] as const) {
      const fields = project(data, mode);
      expect(fields.grok_models).toEqual(["grok-a", "grok-b", "grok-c"]);
      expect(fields.grok_model_contexts).toEqual({ "grok-a": 128000, "grok-b": 256000 });
    }
  });

  test("reject malformed limits in the parser and again at the snapshot boundary", () => {
    for (const value of [null, "123", false, 0, -1, 1.5, NaN, Infinity, 100000001, 100000000.1]) {
      const parsed = parseGrokAcpCatalog({ availableModels: [{ modelId: "grok-a", totalContextTokens: value }] });
      expect(parsed?.contextLimits).toEqual({});
      const contextLimits = { "grok-a": value as number };
      expect(project({ ...catalog, contextLimits })).not.toHaveProperty("grok_model_contexts");
    }
    const contextLimits = { "grok-a": 1, "grok-b": 100000000 };
    expect(project({ ...catalog, contextLimits }).grok_model_contexts).toEqual(contextLimits);
  });

  test("only real window changes trigger updates, including removal", () => {
    const before = project(catalog);
    const after = project({ ...catalog, contextLimits: { ...catalog.contextLimits, "grok-b": 512000 } });
    const empty = project({ ...catalog, contextLimits: {} });
    expect(grokCatalogFieldsChanged(before, after)).toBe(true);
    expect(grokCatalogFieldsChanged(after, empty)).toBe(true);
    expect(grokCatalogFieldsChanged(empty, before)).toBe(true);
    expect(grokCatalogFieldsChanged(before, {
      ...before, grok_model_contexts: { "grok-b": 256000, "grok-a": 128000 },
    })).toBe(false);
  });

  test("never publish a stale catalog for unauthenticated or unknown probes", () => {
    for (const loginState of ["needs_login", "unknown"] as const) {
      expect(project({ ...catalog, loginState })).toEqual({
        grok_hot_config_capable: true, grok_hot_model_capable: true,
      });
    }
  });
});

import { GrokSwitchTracker } from "./grok-node-bridge";

test("switch receipts stay scoped to the latest turn, configuration, child and account", () => {
  const tracker = new GrokSwitchTracker();
  const snapshot = (executionMode: "cli" | "acp" = "acp") => buildGrokCatalogSnapshotFields({
    executionMode, switches: tracker.fields("grok-a", "high"), catalog, quota: null,
  });
  expect(snapshot().grok_model_switch).toEqual({ desired: "grok-a", status: "desired", accepted: false });
  const first = tracker.begin();
  const confirmed = { desired: "grok-a", status: "confirmed", accepted: true } as const;
  first.record("model", confirmed);
  first.record("reasoning_effort", { desired: "high", status: "unsupported", accepted: false, rpc_code: -32601 });
  const before = snapshot();
  expect(before).toMatchObject({ grok_hot_config_capable: false, grok_hot_model_capable: true });
  expect(snapshot("cli")).not.toHaveProperty("grok_model_switch");
  tracker.configure(false, true);
  expect(first.record("reasoning_effort", { ...confirmed, desired: "high" })).toBe(false);
  expect(snapshot()).toMatchObject({
    grok_model_switch: confirmed, grok_reasoning_effort_switch: { status: "desired" }, grok_hot_config_capable: false,
  });
  expect(grokCatalogFieldsChanged(before, snapshot())).toBe(true);
  const second = tracker.begin();
  second.cold();
  expect(snapshot().grok_model_switch).toMatchObject({ status: "desired" });
  const latest = tracker.begin();
  latest.record("model", confirmed);
  expect(second.current()).toBe(false);
  expect(second.cold()).toBe(false);
  expect(second.record("model", { ...confirmed, status: "unconfirmed" })).toBe(false);
  expect(snapshot().grok_model_switch).toEqual(confirmed);
  tracker.reset();
  expect(latest.record("model", confirmed)).toBe(false);
  expect(snapshot()).toMatchObject({
    grok_model_switch: { status: "desired" }, grok_reasoning_effort_switch: { status: "desired" },
    grok_hot_config_capable: true, grok_hot_model_capable: true,
  });
});
