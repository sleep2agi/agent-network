import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OPENCODE_V2_CUSTOM_PROVIDER_OPS,
  OPENCODE_V2_PROVIDER_OPS,
  isOpenCodeV2CustomProviderOp,
  isSafeOpenCodeCustomProviderId,
  isSafeOpenCodePathSegment,
  projectOpenCodeV2CustomProviderSummary,
  sanitizeOpenCodeV2ProviderText,
} from "./opencode-v2-provider-contract.js";

// #6074 (#6072 PR2) & #6082 (#6072 PR3b) — Hub and agent-node share the OpenCode V2
// Provider DTO & redaction contract byte-identically so neither side can drift.
const HUB_PATH = join(import.meta.dir, "opencode-v2-provider-contract.ts");
const NODE_PATH = join(import.meta.dir, "..", "..", "..", "agent-node", "src", "shared", "opencode-v2-provider-contract.ts");

describe("#6074/#6082 — hub/node opencode-v2-provider-contract drift guard", () => {
  test("byte-identical source files", () => {
    expect(readFileSync(NODE_PATH, "utf-8")).toBe(readFileSync(HUB_PATH, "utf-8"));
  });

  test("exported ops and helpers match at runtime", async () => {
    const node = await import(NODE_PATH);
    expect(node.OPENCODE_V2_PROVIDER_OPS).toEqual(OPENCODE_V2_PROVIDER_OPS);
    expect(node.OPENCODE_V2_CUSTOM_PROVIDER_OPS).toEqual(OPENCODE_V2_CUSTOM_PROVIDER_OPS);
    expect(OPENCODE_V2_PROVIDER_OPS).toHaveLength(18);
    expect(OPENCODE_V2_CUSTOM_PROVIDER_OPS).toEqual([
      "list_custom_providers",
      "upsert_custom_provider",
      "delete_custom_provider",
      "apply_hub_provider",
    ]);
    expect(node.isOpenCodeV2CustomProviderOp("apply_hub_provider")).toBe(isOpenCodeV2CustomProviderOp("apply_hub_provider"));
    expect(node.isSafeOpenCodeCustomProviderId("my-custom_1")).toBe(isSafeOpenCodeCustomProviderId("my-custom_1"));
    expect(node.isSafeOpenCodePathSegment("openai")).toBe(isSafeOpenCodePathSegment("openai"));
    expect(node.isSafeOpenCodePathSegment("../etc")).toBe(false);
    expect(node.sanitizeOpenCodeV2ProviderText("Bearer sk-secret123456")).toBe(
      sanitizeOpenCodeV2ProviderText("Bearer sk-secret123456"),
    );
    const projected = projectOpenCodeV2CustomProviderSummary({
      id: "litellm",
      name: "LiteLLM",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://llm.example.com/v1" },
      headers: { Authorization: "Bearer sk-should-never-appear" },
      headerKeys: ["Authorization"],
      envNames: ["CUSTOM_LITELLM_API_KEY"],
      credentialPresent: true,
      models: [{ modelID: "gpt-4o", name: "GPT-4o" }],
    });
    expect(projected).toEqual(node.projectOpenCodeV2CustomProviderSummary({
      id: "litellm",
      name: "LiteLLM",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://llm.example.com/v1" },
      headers: { Authorization: "Bearer sk-should-never-appear" },
      headerKeys: ["Authorization"],
      envNames: ["CUSTOM_LITELLM_API_KEY"],
      credentialPresent: true,
      models: [{ modelID: "gpt-4o", name: "GPT-4o" }],
    }));
    expect(JSON.stringify(projected)).not.toContain("sk-should-never-appear");
  });
});
