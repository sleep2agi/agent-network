import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OPENCODE_V2_PROVIDER_OPS,
  isSafeOpenCodePathSegment,
  sanitizeOpenCodeV2ProviderText,
} from "./opencode-v2-provider-contract.js";

// #6074 (#6072 PR2) — Hub and agent-node share the OpenCode V2 native Provider
// DTO & redaction contract byte-identically so neither side can drift.
const HUB_PATH = join(import.meta.dir, "opencode-v2-provider-contract.ts");
const NODE_PATH = join(import.meta.dir, "..", "..", "..", "agent-node", "src", "shared", "opencode-v2-provider-contract.ts");

describe("#6074 — hub/node opencode-v2-provider-contract drift guard", () => {
  test("byte-identical source files", () => {
    expect(readFileSync(NODE_PATH, "utf-8")).toBe(readFileSync(HUB_PATH, "utf-8"));
  });

  test("exported ops and helpers match at runtime", async () => {
    const node = await import(NODE_PATH);
    expect(node.OPENCODE_V2_PROVIDER_OPS).toEqual(OPENCODE_V2_PROVIDER_OPS);
    expect(OPENCODE_V2_PROVIDER_OPS).toHaveLength(14);
    expect(node.isSafeOpenCodePathSegment("openai")).toBe(isSafeOpenCodePathSegment("openai"));
    expect(node.isSafeOpenCodePathSegment("../etc")).toBe(false);
    expect(node.sanitizeOpenCodeV2ProviderText("Bearer sk-secret123456")).toBe(
      sanitizeOpenCodeV2ProviderText("Bearer sk-secret123456"),
    );
  });
});
