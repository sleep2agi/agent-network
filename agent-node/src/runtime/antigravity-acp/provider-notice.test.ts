import { describe, expect, test } from "bun:test";
import { runtimeErrorReplyText } from "../unverified-reply-text";
import { isTransientVendorError } from "../../vendor-error";
import { agyProviderFailure, possibleAgyNotice } from "./provider-notice";

const quota = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h51m22s.";

describe("Antigravity provider failure banners", () => {
  test("Google credential notices must be standalone or terminate a tool turn", () => {
    const auth = "⚠ UNAUTHENTICATED (code 401): Request is missing required authentication credential.";
    const full = auth + " Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.";
    const invalid = full.replace("is missing required authentication credential", "had invalid authentication credentials");
    expect(agyProviderFailure("partial\n" + invalid, 2)?.code).toBe("PROVIDER_AUTH_FAILED");
    expect(agyProviderFailure("partial\n" + invalid, 0)).toBeUndefined();
    for (const calls of [0, 2]) {
      expect(agyProviderFailure(invalid, calls)?.code).toBe("PROVIDER_AUTH_FAILED");
      expect(agyProviderFailure("> " + invalid, calls)).toBeUndefined();
      expect(agyProviderFailure("```text\n" + invalid + "\n```", calls)).toBeUndefined();
      expect(agyProviderFailure("~~~\n" + invalid, calls)).toBeUndefined();
      expect(agyProviderFailure(full, calls)?.code).toBe("PROVIDER_AUTH_FAILED");
      for (const text of ["HTTP 401 means unauthorized", auth.slice(2), "Example: " + auth,
        "```text\n" + auth + "\n```", "~~~\n" + auth, auth + "\nExplanation"]) {
        expect(agyProviderFailure(text, calls)).toBeUndefined();
      }
    }
    expect(agyProviderFailure("partial\n" + auth + "..", 1)?.code).toBe("PROVIDER_AUTH_FAILED");
    expect(agyProviderFailure("partial\n" + full, 0)).toBeUndefined();
  });
  test("end_turn without work preserves a safe reset interval and never replays a rejected prompt", () => {
    const failure = agyProviderFailure("\n" + quota + "\n", 0);
    expect(failure?.code).toBe("PROVIDER_QUOTA_EXHAUSTED");
    const text = runtimeErrorReplyText("antigravity", failure);
    expect(text).toContain("1h51m22s");
    expect(text).not.toContain("upgrade");
    expect(text).toContain("配额");
    expect(isTransientVendorError(text, true, failure?.code)).toBe(false);
    for (let i = 1; i <= quota.length; i++) expect(possibleAgyNotice(quota.slice(0, i))).toBe(true);
  });
  test("only complete notices get a failure code", () => {
    for (const [body, code] of [
      ["Quota exceeded", "PROVIDER_QUOTA_EXHAUSTED"],
      ["⚠️ Rate limit exceeded. Resets in 8m.", "PROVIDER_RATE_LIMITED"],
      ["⚠ 429 Too Many Requests", "PROVIDER_RATE_LIMITED"],
      ["⚠ HTTP 401 Unauthorized", "PROVIDER_AUTH_FAILED"],
      ["⚠ 403 Forbidden", "PROVIDER_AUTH_FAILED"],
      ["⚠ Network is unreachable.", "PROVIDER_UNREACHABLE"],
      ["⚠ HTTP 503 Service Unavailable", "PROVIDER_UNAVAILABLE"],
    ] as const) {
      expect(agyProviderFailure(body, 0)?.code).toBe(code);
    }
  });
  test("quotes, completed work, ordinary HTTP explanations and partial matches remain normal replies", () => {
    for (const body of [
      "", "⚠", "HTTP 401 Unauthorized", "This is a quota report.", "⚠ Quota usage: 40%",
      "> " + quota, "\u0060" + quota + "\u0060", quota + "\nSaved the report.",
      "Quota reached. Resets in unknown.", "⚠ " + "x".repeat(400),
    ]) expect(agyProviderFailure(body, 0)).toBeUndefined();
    expect(agyProviderFailure(quota, 1)).toBeUndefined();
    expect(possibleAgyNotice("⚠ " + "x".repeat(400))).toBe(false);
    expect(possibleAgyNotice("Report")).toBe(false);
  });
});
