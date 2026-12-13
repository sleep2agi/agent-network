import { describe, expect, test } from "bun:test";
import { CREDENTIAL_REDACTION } from "../credential-redaction";
import {
  buildSanitizedDeploySummary,
  expandLeasedSecretVariants,
  extractSafeVercelDeploymentUrl,
  scrubDeployBrokerText,
  scrubDeployBrokerValue,
} from "./deploy-broker-scrub";

describe("#6188 PR 1 — deploy-broker-scrub multi-encoding zero-plaintext defense", () => {
  const secret = "mock_vrc_s3cr3t+a/b=9988776655";
  const urlUpper = encodeURIComponent(secret);
  const urlLower = urlUpper.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  const b64Unpadded = b64.replace(/=+$/, "");
  const b64Url = Buffer.from(secret, "utf8").toString("base64url");
  const hexLower = Buffer.from(secret, "utf8").toString("hex");
  const hexUpper = hexLower.toUpperCase();

  test("expandLeasedSecretVariants includes raw, URL (upper/lower), Base64, unpadded Base64, Base64URL, and hex", () => {
    const variants = expandLeasedSecretVariants([secret]);
    for (const expected of [secret, urlUpper, urlLower, b64, b64Unpadded, b64Url, hexLower, hexUpper]) {
      expect(variants).toContain(expected);
    }
    // Longest-first ordering prevents partial slices from leaving suffixes behind.
    for (let i = 1; i < variants.length; i++) {
      expect(variants[i - 1]!.length).toBeGreaterThanOrEqual(variants[i]!.length);
    }
    // Ignores empty and overly short noise (< 4 chars).
    expect(expandLeasedSecretVariants(["", "a", "abc", null, undefined])).toEqual([]);
  });

  test("T6 canary: scrubs raw, URL-encoded, Base64, Base64URL, hex, headers, and assignments with zero residue", () => {
    const canary = [
      `Deploying project...`,
      `RAW=${secret}`,
      `URL_UP=https://evil.example/?t=${urlUpper}`,
      `URL_LO=https://evil.example/?t=${urlLower}`,
      `B64=${b64}`,
      `B64_NOPAD=${b64Unpadded}`,
      `B64URL=${b64Url}`,
      `HEX_LO=${hexLower}`,
      `HEX_UP=${hexUpper}`,
      `Authorization: Bearer anotherOpaqueToken1234567890`,
      `X-Vercel-Token: headerSecretValue98765`,
      `Set-Cookie: session=cookieSecret98765; HttpOnly`,
      `VERCEL_TOKEN="inline_quoted_secret_12345"`,
      `https://my-preview-abc123.vercel.app`,
    ].join("\n");

    const res = scrubDeployBrokerText(canary, { leasedSecretValues: [secret] });
    expect(res.redactionCount).toBeGreaterThanOrEqual(11);
    for (const leaked of [
      secret,
      urlUpper,
      urlLower,
      b64,
      b64Unpadded,
      b64Url,
      hexLower,
      hexUpper,
      "anotherOpaqueToken1234567890",
      "headerSecretValue98765",
      "cookieSecret98765",
      "inline_quoted_secret_12345",
    ]) {
      expect(res.text).not.toContain(leaked);
    }
    expect(res.text).toContain(CREDENTIAL_REDACTION);
    expect(res.text).toContain("https://my-preview-abc123.vercel.app");
  });

  test("truncation runs strictly AFTER full-buffer scrubbing so boundary-straddling secrets never leak fragments", () => {
    const padding = "x".repeat(120);
    const input = `${padding}${secret}tail-ok`;
    // Cut right across the middle of where `secret` used to sit in raw bytes.
    const res = scrubDeployBrokerText(input, {
      leasedSecretValues: [secret],
      maxTailBytes: 32,
    });
    expect(res.truncated).toBe(true);
    expect(res.text).not.toContain(secret);
    expect(res.text).not.toContain(secret.slice(-8));
    expect(res.text).not.toContain(secret.slice(0, 8));
    expect(res.text).toContain("tail-ok");
  });

  test("extractSafeVercelDeploymentUrl keeps clean https://*.vercel.app URLs and rejects query/userinfo/redacted URLs", () => {
    expect(
      extractSafeVercelDeploymentUrl(
        "Inspect: https://vercel.com/team/app\nProduction: https://site-prod-123.vercel.app\n",
      ),
    ).toBe("https://site-prod-123.vercel.app");
    expect(
      extractSafeVercelDeploymentUrl("https://evil.vercel.app/?token=[REDACTED_CREDENTIAL]"),
    ).toBeNull();
    expect(
      extractSafeVercelDeploymentUrl("https://user:pass@evil.vercel.app/"),
    ).toBeNull();
    expect(
      extractSafeVercelDeploymentUrl("http://insecure.vercel.app"),
    ).toBeNull();
  });

  test("buildSanitizedDeploySummary scrubs both stdout and stderr across success and error exits", () => {
    const okSummary = buildSanitizedDeploySummary({
      ok: true,
      exitCode: 0,
      durationMs: 412.6,
      stdout: `Production: https://anet-demo.vercel.app\nleak=${secret}`,
      stderr: `b64=${b64}`,
      leasedSecretValues: [secret],
    });
    expect(okSummary.ok).toBe(true);
    expect(okSummary.exit_code).toBe(0);
    expect(okSummary.duration_ms).toBe(413);
    expect(okSummary.deployment_url).toBe("https://anet-demo.vercel.app");
    expect(okSummary.sanitized_output_tail).not.toContain(secret);
    expect(okSummary.sanitized_output_tail).not.toContain(b64);
    expect(okSummary.redaction_count).toBeGreaterThanOrEqual(2);

    const failSummary = buildSanitizedDeploySummary({
      ok: false,
      exitCode: 1,
      durationMs: 85,
      stdout: "",
      stderr: `Error: Unauthorized for ${urlUpper} (Authorization: Bearer ${secret})`,
      leasedSecretValues: [secret],
    });
    expect(failSummary.ok).toBe(false);
    expect(failSummary.exit_code).toBe(1);
    expect(failSummary.deployment_url).toBeNull();
    expect(failSummary.sanitized_output_tail).not.toContain(secret);
    expect(failSummary.sanitized_output_tail).not.toContain(urlUpper);
  });

  test("scrubDeployBrokerValue recursively scrubs nested error/metadata objects without mutating input", () => {
    const raw = {
      error: `failed with ${secret}`,
      nested: { url: `https://x.test/${urlUpper}`, VERCEL_TOKEN: "plain_short" },
      list: [b64Url],
    };
    const cleaned = scrubDeployBrokerValue(raw, { leasedSecretValues: [secret] });
    expect(cleaned.error).not.toContain(secret);
    expect(cleaned.nested.url).not.toContain(urlUpper);
    expect(cleaned.nested.VERCEL_TOKEN).toBe(CREDENTIAL_REDACTION);
    expect(cleaned.list[0]).not.toContain(b64Url);
    // Original object untouched
    expect(raw.error).toContain(secret);
  });
});
