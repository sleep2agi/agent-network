import { describe, expect, test } from "bun:test";
import { projectCodexCatalog, sanitizeCodexCatalogSnapshotInPlace, sanitizeCodexModelSource } from "./codex-catalog.js";
import { computeApplyMode, readCodexHotConfigCapable, validatePatch } from "./config-apply-validate.js";

describe("server codex-catalog & hot config", () => {
  test("sanitizes codex_models, codex_model_efforts, and codex_hot_config_capable in place", () => {
    const copy: Record<string, unknown> = {
      codex_models: ["gpt-6.3-astra", "gpt-6.3-astra", "bad id!", 42, "gpt-6.2-sol"],
      codex_model_efforts: [
        "gpt-6.3-astra=low,medium,high,xhigh,max,ultra,persistent",
        "bad id!=high",
        "gpt-6.2-sol=low,high",
        "no-equals-sign",
      ],
      codex_hot_config_capable: true,
    };
    sanitizeCodexCatalogSnapshotInPlace(copy);
    expect(copy).toEqual({
      codex_models: ["gpt-6.3-astra", "gpt-6.2-sol"],
      codex_model_efforts: [
        "gpt-6.3-astra=low,medium,high,xhigh,max,ultra,persistent",
        "gpt-6.2-sol=low,high",
      ],
      codex_hot_config_capable: true,
    });
  });

  test("drops invalid or non-boolean codex_hot_config_capable and respects light projection", () => {
    const copy: Record<string, unknown> = {
      codex_models: ["bad model"],
      codex_model_efforts: ["invalid"],
      codex_hot_config_capable: "yes",
    };
    sanitizeCodexCatalogSnapshotInPlace(copy);
    expect(copy).toEqual({});

    const full = projectCodexCatalog({
      codex_models: ["gpt-6.3-astra"],
      codex_model_efforts: ["gpt-6.3-astra=low,high,max"],
      codex_hot_config_capable: true,
    });
    expect(full).toEqual({
      codex_models: ["gpt-6.3-astra"],
      codex_model_efforts: ["gpt-6.3-astra=low,high,max"],
      codex_hot_config_capable: true,
      codex_provider_switch_capable: null,
      codex_model_source: null,
    });

    const light = projectCodexCatalog({
      codex_models: ["gpt-6.3-astra"],
      codex_model_efforts: ["gpt-6.3-astra=low,high,max"],
      codex_hot_config_capable: true,
    }, { light: true });
    expect(light).toEqual({
      codex_models: undefined,
      codex_model_efforts: undefined,
      codex_hot_config_capable: true,
      codex_provider_switch_capable: null,
      codex_model_source: null,
    });
  });

  test("#6198 sanitizes and projects codex_provider_switch_capable and codex_model_source in both full and light modes", () => {
    const hubSource = {
      kind: "hub_provider",
      provider_id: "deepseek",
      provider_label: "DeepSeek Global",
      protocol: "openai-chat-completions",
      model: "deepseek-chat",
      revision: 3,
      generation: 5,
      pending: false,
      updated_at: 1797200000000,
      apiKey: "sk-must-drop-999999",
    };
    const copy: Record<string, unknown> = {
      codex_provider_switch_capable: true,
      codex_model_source: hubSource,
    };
    sanitizeCodexCatalogSnapshotInPlace(copy);
    expect(copy).toEqual({
      codex_provider_switch_capable: true,
      codex_model_source: {
        kind: "hub_provider",
        provider_id: "deepseek",
        provider_label: "DeepSeek Global",
        protocol: "openai-chat-completions",
        model: "deepseek-chat",
        revision: 3,
        generation: 5,
        pending: false,
        updated_at: 1797200000000,
      },
    });
    expect(JSON.stringify(copy)).not.toContain("sk-must-drop");

    for (const light of [false, true]) {
      const projected = projectCodexCatalog(copy, { light });
      expect(projected.codex_provider_switch_capable).toBe(true);
      expect(projected.codex_model_source).toEqual(copy.codex_model_source);
    }

    // Dirty / secret-bearing / credential-URL / invalid fields are silently cleaned or dropped.
    expect(sanitizeCodexModelSource({
      kind: "hub_provider",
      provider_id: "minimax",
      provider_label: "https://user:pass@api.minimax.invalid/v1",
      protocol: "anthropic-messages",
      model: "../evil",
      revision: -1,
      generation: 2.5,
      pending: "yes",
    })).toEqual({
      kind: "hub_provider",
      provider_id: "minimax",
    });
    expect(sanitizeCodexModelSource({
      kind: "hub_provider",
      provider_id: "sk-secret1234567890",
    })).toBeNull();
    expect(sanitizeCodexModelSource({
      kind: "official_account",
      provider_id: "should-strip",
      provider_label: "should-strip",
      protocol: "openai-responses",
      model: "gpt-5.4",
      generation: 8,
      pending: true,
    })).toEqual({
      kind: "official_account",
      model: "gpt-5.4",
      generation: 8,
      pending: true,
    });
  });

  test("accepts extended reasoning efforts and classifies hot apply for capable codex-app-server", () => {
    for (const runtime of ["codex-app-server", "codex-app-server-sdk"]) {
      for (const effort of ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]) {
        expect(validatePatch(undefined, { modelReasoningEffort: effort }, undefined, runtime)).toBeNull();
      }
      expect(validatePatch(undefined, { copresenceFullAccess: true }, undefined, runtime)).toBeNull();
    }
    expect(validatePatch(undefined, { modelReasoningEffort: "high" }, undefined, "claude-sdk")).not.toBeNull();
    expect(readCodexHotConfigCapable(JSON.stringify({ codex_hot_config_capable: true }))).toBe(true);
    expect(readCodexHotConfigCapable(JSON.stringify({}))).toBe(false);

    for (const runtime of ["codex-app-server", "codex-app-server-sdk"]) {
      expect(computeApplyMode("gpt-6.3-astra", {}, undefined, {
        runtime,
        codexHotConfigCapable: true,
      })).toBe("hot");
      expect(computeApplyMode(undefined, { modelReasoningEffort: "persistent" }, undefined, {
        runtime,
        codexHotConfigCapable: true,
      })).toBe("hot");
      expect(computeApplyMode("gpt-6.3-astra", { modelReasoningEffort: "max" }, undefined, {
        runtime,
        codexHotConfigCapable: true,
      })).toBe("hot");
    }
    // Unrelated restart-tier flag forces restart even when hot-capable.
    expect(computeApplyMode(undefined, { modelReasoningEffort: "high", sandboxMode: "read-only" }, undefined, {
      runtime: "codex-app-server",
      codexHotConfigCapable: true,
    })).toBe("restart");
    // Older nodes without codexHotConfigCapable remain restart-tier.
    expect(computeApplyMode("gpt-6.3-astra", {}, undefined, {
      runtime: "codex-app-server",
      codexHotConfigCapable: false,
    })).toBe("restart");
  });
});
