// #6174 / #6175 — Unit tests for Hub-side Grok login sanitization, catalog projection,
// quota honesty/sanitization, and Grok ACP hot config-apply validation.

import { describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import {
  GROK_DEVICE_VERIFICATION_BASE_URL,
  maskGrokAccount,
  sanitizeGrokLoginNodeResult,
  sanitizeGrokLoginProjection,
  sanitizeGrokLoginSnapshotInPlace,
  sanitizeGrokLoginState,
  sanitizeGrokVerificationUrl,
  validateGrokLoginAckForStorage,
} from "./grok-login.js";
import {
  projectGrokCatalog,
  sanitizeGrokCatalogSnapshotInPlace,
  sanitizeGrokModelContexts,
  sanitizeGrokModelEfforts,
  sanitizeGrokModelsList,
} from "./grok-catalog.js";
import {
  sanitizeGrokQuota,
  sanitizeGrokQuotaForSnapshot,
  sanitizeGrokQuotaSnapshotInPlace,
} from "./grok-quota-sanitize.js";
import {
  computeApplyMode,
  isGrokAcpRuntime,
  readGrokHotConfigCapable,
  validatePatch,
} from "./config-apply-validate.js";

describe("#6175 grok-login unit sanitization", () => {
  test("maskGrokAccount masks plaintext emails and rejects tokens/keys/control chars", () => {
    expect(maskGrokAccount("alice.smith@x.ai")).toBe("ali***th@x.ai");
    expect(maskGrokAccount("ali***th@x.ai")).toBe("ali***th@x.ai");
    expect(maskGrokAccount("xai-1234567890abcdef")).toBeNull();
    expect(maskGrokAccount("grok_1234567890abcdef")).toBeNull();
    expect(maskGrokAccount("eyJhbGciOiJSUzI1NiJ9.payload.sig")).toBeNull();
    expect(maskGrokAccount("sk-live-secret123")).toBeNull();
    expect(maskGrokAccount("Bearer abcdef123456")).toBeNull();
    expect(maskGrokAccount("alice@x.ai\ninjected")).toBeNull();
    expect(maskGrokAccount("a".repeat(300))).toBeNull();
    expect(maskGrokAccount(null)).toBeNull();
  });

  test("sanitizeGrokLoginState enforces strict 4-value whitelist", () => {
    expect(sanitizeGrokLoginState("logged_in")).toBe("logged_in");
    expect(sanitizeGrokLoginState("needs_login")).toBe("needs_login");
    expect(sanitizeGrokLoginState("expired")).toBe("expired");
    expect(sanitizeGrokLoginState("unknown")).toBe("unknown");
    expect(sanitizeGrokLoginState("not_logged_in")).toBeNull();
    expect(sanitizeGrokLoginState("active")).toBeNull();
    expect(sanitizeGrokLoginState(true)).toBeNull();
  });

  test("sanitizeGrokVerificationUrl allows only exact accounts.x.ai/oauth2/device (+ matching user_code)", () => {
    expect(sanitizeGrokVerificationUrl(GROK_DEVICE_VERIFICATION_BASE_URL, "ABCD-1234")).toBe(
      "https://accounts.x.ai/oauth2/device",
    );
    expect(
      sanitizeGrokVerificationUrl("https://accounts.x.ai/oauth2/device?user_code=ABCD-1234", "ABCD-1234"),
    ).toBe("https://accounts.x.ai/oauth2/device?user_code=ABCD-1234");
    expect(
      sanitizeGrokVerificationUrl("https://accounts.x.ai/oauth2/device?user_code=ABCD-1234-EF56", "ABCD-1234-EF56"),
    ).toBe("https://accounts.x.ai/oauth2/device?user_code=ABCD-1234-EF56");

    // Reject HTTP, spoofed host, wrong path, port, userinfo, hash, mismatched/extra params
    for (const bad of [
      "http://accounts.x.ai/oauth2/device",
      "https://accounts.x.ai.evil.com/oauth2/device",
      "https://evil.example/oauth2/device",
      "https://accounts.x.ai:8443/oauth2/device",
      "https://user:pass@accounts.x.ai/oauth2/device",
      "https://accounts.x.ai/oauth2/device#frag",
      "https://accounts.x.ai/oauth2/other",
      "https://accounts.x.ai/oauth2/device?user_code=ZZZZ-9999",
      "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234&redirect=https://evil.com",
      "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234&user_code=ABCD-1234",
      "javascript:alert(1)",
    ]) {
      expect(sanitizeGrokVerificationUrl(bad, "ABCD-1234")).toBeNull();
    }
  });

  test("snapshot ingest & read projection double-mask account and clear account on needs_login", () => {
    const raw: Record<string, unknown> = {
      grok_login_capable: true,
      grok_login_state: "logged_in",
      grok_account: "founder@x.ai",
    };
    sanitizeGrokLoginSnapshotInPlace(raw);
    expect(raw).toEqual({
      grok_login_capable: true,
      grok_login_state: "logged_in",
      grok_account: "fou***er@x.ai",
    });

    const needs: Record<string, unknown> = {
      grok_login_capable: "yes",
      grok_login_state: "needs_login",
      grok_account: "founder@x.ai",
    };
    sanitizeGrokLoginSnapshotInPlace(needs);
    expect(needs.grok_login_capable).toBeUndefined();
    expect(needs.grok_login_state).toBe("needs_login");
    expect(needs.grok_account).toBeNull();

    // Even if DB contains tampered plaintext email, read projection re-masks it
    expect(
      sanitizeGrokLoginProjection({
        grok_login_capable: true,
        grok_login_state: "expired",
        grok_account: "secret-leak@x.ai",
      }),
    ).toEqual({
      grok_login_capable: true,
      grok_login_state: "expired",
      grok_account: "sec***ak@x.ai",
    });

    // Legacy node without grok fields returns all nulls
    expect(sanitizeGrokLoginProjection({})).toEqual({
      grok_login_capable: null,
      grok_login_state: null,
      grok_account: null,
    });
  });

  test("sanitizeGrokLoginNodeResult & validateGrokLoginAckForStorage strip secrets and reject spoofed challenges", () => {
    const okAck = validateGrokLoginAckForStorage(
      "grok_login_start",
      "done",
      JSON.stringify({
        loginId: "login_123",
        status: "awaiting_user",
        challenge: {
          loginId: "login_123",
          verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234",
          userCode: "ABCD-1234",
          expiresAt: Date.now() + 60_000,
          access_token: "xai-should-be-dropped",
        },
        raw_stdout: "should-be-dropped",
      }),
      undefined,
    );
    expect(okAck.status).toBe("done");
    const parsed = JSON.parse(okAck.content!);
    expect(parsed.challenge.verificationUrl).toBe("https://accounts.x.ai/oauth2/device?user_code=ABCD-1234");
    expect(parsed.challenge.access_token).toBeUndefined();
    expect(parsed.raw_stdout).toBeUndefined();

    const spoofed = validateGrokLoginAckForStorage(
      "grok_login_start",
      "done",
      JSON.stringify({
        loginId: "login_bad",
        status: "awaiting_user",
        challenge: {
          loginId: "login_bad",
          verificationUrl: "https://evil.example/oauth2/device?user_code=ABCD-1234",
          userCode: "ABCD-1234",
          expiresAt: Date.now() + 60_000,
        },
      }),
      undefined,
    );
    expect(spoofed).toEqual({ status: "failed", content: null, error: "invalid_challenge" });

    const authRead = sanitizeGrokLoginNodeResult(
      "grok_login_read",
      JSON.stringify({
        loginId: "login_123",
        status: "authenticated",
        account: "dev@x.ai",
        jwt: "eyJhbGciOiJIUzI1NiJ9.a.b",
      }),
    );
    expect(authRead).toEqual({
      ok: true,
      payload: {
        loginId: "login_123",
        status: "authenticated",
        account: "de***@x.ai",
      },
    });
  });
});

describe("#6174 grok-catalog unit sanitization", () => {
  test("sanitizes models, reasoning efforts, totalContextTokens, and omits catalogs in light mode", () => {
    expect(sanitizeGrokModelsList(["grok-4.6", "grok-4.6", "https://evil.com/x", "bad model", "grok-4.5"])).toEqual([
      "grok-4.6",
      "grok-4.5",
    ]);
    expect(
      sanitizeGrokModelEfforts([
        "grok-4.6=low,medium,high,xhigh",
        "grok-4.6=duplicate",
        "bad=INVALID",
        "grok-4.5=low,medium,high",
      ]),
    ).toEqual(["grok-4.6=low,medium,high,xhigh", "grok-4.5=low,medium,high"]);

    expect(
      sanitizeGrokModelContexts({
        "grok-4.6": 512000,
        "grok-4.5": 256000.4,
        "bad-zero": 0,
        "bad-neg": -100,
        "bad-huge": 999_999_999,
        "https://evil.com": 128000,
      }),
    ).toEqual({ "grok-4.6": 512000, "grok-4.5": 256000 });

    const snap: Record<string, unknown> = {
      grok_models: ["grok-4.6", "grok-4.5"],
      grok_model_efforts: ["grok-4.6=low,medium,high,xhigh"],
      grok_model_contexts: { "grok-4.6": 512000 },
      grok_hot_config_capable: true,
      grok_hot_model_capable: true,
    };
    sanitizeGrokCatalogSnapshotInPlace(snap);

    expect(projectGrokCatalog(snap)).toEqual({
      grok_models: ["grok-4.6", "grok-4.5"],
      grok_model_efforts: ["grok-4.6=low,medium,high,xhigh"],
      grok_model_contexts: { "grok-4.6": 512000 },
      grok_hot_config_capable: true,
      grok_hot_model_capable: true,
    });
    expect(projectGrokCatalog(snap, { light: true })).toEqual({
      grok_models: undefined,
      grok_model_efforts: undefined,
      grok_hot_config_capable: true,
      grok_hot_model_capable: true,
    });
  });
});

describe("#6174 grok-quota honesty & double-layer sanitization", () => {
  test("accepts honest acp_billing, acp_error_402, and turn_ok snapshots while stripping extra keys", () => {
    const billing = sanitizeGrokQuota({
      status: "ok",
      observed_at: "2026-12-13T12:00:00.000Z",
      source: "acp_billing",
      balance_exhausted: false,
      remaining_pct: 74.26,
      used_pct: 25.74,
      resets_at: "2026-12-20T00:00:00Z",
      remaining_usd: 14.5,
      limit_usd: 20,
      detail_code: null,
      api_key: "xai-secret-drop-me",
      email: "user@x.ai",
    });
    expect(billing).toEqual({
      status: "ok",
      observed_at: "2026-12-13T12:00:00.000Z",
      source: "acp_billing",
      billing_cycle: null,
      balance_exhausted: false,
      remaining_pct: 74.3,
      used_pct: 25.7,
      resets_at: "2026-12-20T00:00:00.000Z",
      remaining_usd: 14.5,
      limit_usd: 20,
      detail_code: null,
    });

    // 402 balance exhausted keeps unobserved percentages/USD strictly null (never fabricates 0)
    const exhausted = sanitizeGrokQuota({
      status: "exhausted",
      observed_at: "2026-12-13T12:01:00.000Z",
      source: "acp_error_402",
      balance_exhausted: true,
      remaining_pct: null,
      used_pct: null,
      resets_at: null,
      remaining_usd: null,
      limit_usd: null,
      detail_code: "http_402_balance_exhausted",
    });
    expect(exhausted).toEqual({
      status: "exhausted",
      observed_at: "2026-12-13T12:01:00.000Z",
      source: "acp_error_402",
      billing_cycle: null,
      balance_exhausted: true,
      remaining_pct: null,
      used_pct: null,
      resets_at: null,
      remaining_usd: null,
      limit_usd: null,
      detail_code: "http_402_balance_exhausted",
    });

    // #6182 billing_cycle strict whitelist: WEEKLY/MONTHLY normalized, unknown dropped to null
    expect(
      sanitizeGrokQuota({
        status: "ok",
        observed_at: "2026-12-13T15:00:00.000Z",
        source: "acp_billing",
        billing_cycle: "WEEKLY",
        balance_exhausted: false,
        remaining_pct: 65.5,
        used_pct: 34.5,
        resets_at: "2026-12-14T00:00:00.000Z",
      })?.billing_cycle,
    ).toBe("weekly");
    expect(
      sanitizeGrokQuota({
        status: "ok",
        observed_at: "2026-12-13T15:00:00.000Z",
        source: "acp_billing",
        billing_cycle: "MONTHLY",
        balance_exhausted: false,
        remaining_pct: 80,
      })?.billing_cycle,
    ).toBe("monthly");
    expect(
      sanitizeGrokQuota({
        status: "ok",
        observed_at: "2026-12-13T15:00:00.000Z",
        source: "acp_billing",
        billing_cycle: "YEARLY_BAD",
        balance_exhausted: false,
        remaining_pct: 80,
      })?.billing_cycle,
    ).toBeNull();
  });

  test("rejects malformed/inconsistent/empty quota payloads and suppresses on needs_login", () => {
    // Inconsistent status vs balance_exhausted
    expect(
      sanitizeGrokQuota({
        status: "exhausted",
        observed_at: "2026-12-13T12:00:00Z",
        source: "acp_error_402",
        balance_exhausted: false,
      }),
    ).toBeNull();
    expect(
      sanitizeGrokQuota({
        status: "ok",
        observed_at: "2026-12-13T12:00:00Z",
        source: "turn_ok",
        balance_exhausted: true,
      }),
    ).toBeNull();
    // Vacuous unknown snapshot with no data -> null
    expect(
      sanitizeGrokQuota({
        status: "unknown",
        observed_at: "2026-12-13T12:00:00Z",
        source: "acp_billing",
        balance_exhausted: false,
        remaining_pct: null,
        used_pct: null,
        resets_at: null,
        remaining_usd: null,
        limit_usd: null,
        detail_code: null,
      }),
    ).toBeNull();
    // Invalid source or out-of-range pct
    expect(
      sanitizeGrokQuota({
        status: "ok",
        observed_at: "2026-12-13T12:00:00Z",
        source: "fabricated",
        balance_exhausted: false,
      }),
    ).toBeNull();
    const outOfRange = sanitizeGrokQuota({
      status: "ok",
      observed_at: "2026-12-13T12:00:00Z",
      source: "acp_billing",
      balance_exhausted: false,
      remaining_pct: 150,
      used_pct: -5,
      remaining_usd: -1,
    });
    expect(outOfRange?.remaining_pct).toBeNull();
    expect(outOfRange?.used_pct).toBeNull();
    expect(outOfRange?.remaining_usd).toBeNull();

    // needs_login suppresses grok_quota on both ingest and read
    const snap: Record<string, unknown> = {
      grok_login_state: "needs_login",
      grok_quota: {
        status: "ok",
        observed_at: "2026-12-13T12:00:00Z",
        source: "acp_billing",
        balance_exhausted: false,
        remaining_pct: 80,
      },
    };
    expect(sanitizeGrokQuotaForSnapshot(snap)).toBeNull();
    sanitizeGrokQuotaSnapshotInPlace(snap);
    expect(snap.grok_quota).toBeUndefined();
  });
});

describe("#6174 config-apply-validate for Grok ACP hot model/effort switch", () => {
  test("allows modelReasoningEffort on grok-build-acp and grok-sdk, rejects Codex-only flags & grok-build-cli", () => {
    expect(isGrokAcpRuntime("grok-build-acp")).toBe(true);
    expect(isGrokAcpRuntime("grok-sdk")).toBe(true);
    expect(isGrokAcpRuntime("grok-build-cli")).toBe(false);
    expect(isGrokAcpRuntime("grok-build-cli-sdk")).toBe(false);

    for (const rt of ["grok-build-acp", "grok-sdk"] as const) {
      expect(validatePatch("grok-4.6", { modelReasoningEffort: "xhigh" }, undefined, rt)).toBeNull();
      expect(validatePatch(undefined, { modelReasoningEffort: "medium" }, undefined, rt)).toBeNull();
      expect(validatePatch("grok-4.6", { modelReasoningEffort: "bogus" }, undefined, rt)?.field).toBe(
        "flags.modelReasoningEffort",
      );
      expect(validatePatch(undefined, { approvalPolicy: "never" }, undefined, rt)?.field).toBe(
        "flags.approvalPolicy",
      );
    }
    expect(validatePatch("grok-4.6", { modelReasoningEffort: "high" }, undefined, "grok-build-cli")?.field).toBe(
      "flags.modelReasoningEffort",
    );
    expect(validatePatch("grok-4.6", { modelReasoningEffort: "high" }, undefined, "grok-build-cli-sdk")?.field).toBe(
      "flags.modelReasoningEffort",
    );

    expect(readGrokHotConfigCapable(JSON.stringify({ grok_hot_config_capable: true }))).toBe(true);
    expect(readGrokHotConfigCapable(JSON.stringify({}))).toBe(false);

    for (const rt of ["grok-build-acp", "grok-sdk"] as const) {
      expect(
        computeApplyMode("grok-4.6", { modelReasoningEffort: "xhigh" }, undefined, {
          runtime: rt,
          grokHotConfigCapable: true,
        }),
      ).toBe("hot");
      expect(
        computeApplyMode("grok-4.6", {}, undefined, {
          runtime: rt,
          grokHotConfigCapable: true,
        }),
      ).toBe("hot");
      expect(
        computeApplyMode(undefined, { modelReasoningEffort: "high" }, undefined, {
          runtime: rt,
          grokHotConfigCapable: true,
        }),
      ).toBe("hot");
      expect(
        computeApplyMode("grok-4.6", { modelReasoningEffort: "xhigh" }, undefined, {
          runtime: rt,
          grokHotConfigCapable: false,
        }),
      ).toBe("restart");
      expect(
        computeApplyMode("grok-4.6", { modelReasoningEffort: "xhigh" }, ["telegram"], {
          runtime: rt,
          grokHotConfigCapable: true,
        }),
      ).toBe("restart");
    }
  });
});
