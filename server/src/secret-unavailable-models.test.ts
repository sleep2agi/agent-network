import { describe, expect, test } from "bun:test";
import { trustedConfigSnapshotForNode } from "./tools.js";

describe("trustedConfigSnapshotForNode unavailable_models sanitization (P1 ①)", () => {
  test("preserves valid provider/model entries, trims and caps, drops invalid strings", () => {
    const snap = trustedConfigSnapshotForNode(
      {
        secret_grants_capable: true,
        missing_secret_keys: ["PRIMARY_API_KEY", "TYPO_API_KEY"],
        missing_secret_key_reasons: {
          PRIMARY_API_KEY: "revoked",
          TYPO_API_KEY: "never_set",
          BOGUS_KEY: "invalid_reason",
          "bad key": "revoked",
        },
        unavailable_models: [" primary/primary-model ", "backup/*", "bad model with spaces", "ok:model@1"],
      },
      null,
      "node_1",
    ) as Record<string, unknown>;
    expect(snap.unavailable_models).toEqual(["primary/primary-model", "backup/*", "ok:model@1"]);
    expect(snap.missing_secret_keys).toEqual(["PRIMARY_API_KEY", "TYPO_API_KEY"]);
    expect(snap.missing_secret_key_reasons).toEqual({
      PRIMARY_API_KEY: "revoked",
      TYPO_API_KEY: "never_set",
    });
  });

  test("omits unavailable_models when all entries are invalid or empty", () => {
    const snap = trustedConfigSnapshotForNode(
      { unavailable_models: ["", "has spaces"] },
      null,
      "node_1",
    ) as Record<string, unknown>;
    expect(snap.unavailable_models).toBeUndefined();
  });
});
