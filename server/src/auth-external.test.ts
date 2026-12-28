// #6949 PR-A — Unit tests for dual-stack user_identities, single-use auth_code,
// Google OAuth 2.0 + PKCE (S256), and Phone SMS OTP (Webhook + Aliyun Dysmsapi v3).
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SQLiteAdapter, sqliteToPostgres } from "./db-adapter.js";
import {
  USER_IDENTITIES_SCHEMA_DDL,
  USER_IDENTITIES_SQL,
  bindUserIdentity,
  createAuthCodeStore,
  deleteUserIdentities,
  ensureUserIdentitiesSchema,
  findUserIdentity,
  getAuthProvidersCapability,
  listUserIdentities,
  maskIdentityContact,
} from "./auth-identities.js";
import {
  computePkceS256,
  createGoogleOAuthService,
  isSafeRelativeNextPath,
  loadGoogleOAuthConfig,
} from "./auth-google.js";
import {
  createAliyunDysmsSender,
  createPhoneOtpService,
  createSmsSenderFromEnv,
  createWebhookSmsSender,
  normalizeE164Phone,
  type SmsSender,
} from "./auth-phone-otp.js";

function makeDb() {
  const adapter = new SQLiteAdapter(new Database(":memory:"));
  ensureUserIdentitiesSchema(adapter);
  return adapter;
}

describe("auth-identities dual-stack schema, auth_code store, and capability probe", () => {
  test("SQLite + PostgreSQL DDL/SQL compatibility (zero julianday/json_extract/rowid)", () => {
    const allSql = [USER_IDENTITIES_SCHEMA_DDL, ...Object.values(USER_IDENTITIES_SQL)];
    for (const sql of allSql) {
      expect(sql.toLowerCase()).not.toContain("julianday");
      expect(sql.toLowerCase()).not.toContain("json_extract");
      expect(sql.toLowerCase()).not.toContain("rowid");
      const pg = sqliteToPostgres(sql);
      expect(pg.length).toBeGreaterThan(0);
      expect(pg).not.toMatch(/\?\d+/);
    }
    expect(sqliteToPostgres(USER_IDENTITIES_SQL.findByProviderSub)).toContain("$1");
    expect(sqliteToPostgres(USER_IDENTITIES_SQL.findByProviderSub)).toContain("$2");
  });

  test("user_identities unique (provider, provider_sub), masked contact, idempotent bind, and cascade cleanup", () => {
    const db = makeDb();
    const b1 = bindUserIdentity(db, { userId: "u_1", provider: "google", providerSub: "g_sub_100", contact: "alice@example.com" });
    expect(b1.ok).toBe(true);
    if (!b1.ok) return;
    expect(b1.identity.email_or_phone_masked).toBe("al***@example.com");

    // Idempotent for same user
    expect(bindUserIdentity(db, { userId: "u_1", provider: "google", providerSub: "g_sub_100", contact: "alice@example.com" }).ok).toBe(true);
    // Conflict for different user
    expect(bindUserIdentity(db, { userId: "u_2", provider: "google", providerSub: "g_sub_100", contact: "alice@example.com" })).toEqual({
      ok: false, error: "identity_already_bound",
    });

    // Phone binding on same user
    const b2 = bindUserIdentity(db, { userId: "u_1", provider: "phone", providerSub: "+8613800001234", contact: "+8613800001234" });
    expect(b2.ok).toBe(true);
    if (b2.ok) expect(b2.identity.email_or_phone_masked).toBe("+86***1234");
    expect(findUserIdentity(db, "phone", "+8613800001234")?.user_id).toBe("u_1");
    expect(listUserIdentities(db, "u_1")).toHaveLength(2);
    expect(deleteUserIdentities(db, "u_1")).toBe(2);
    expect(listUserIdentities(db, "u_1")).toHaveLength(0);
    expect(maskIdentityContact("google", "a@b.co")).toBe("a***@b.co");
    expect(maskIdentityContact("phone", "+14155550199")).toBe("+14***0199");
  });

  test("auth_code store enforces 60s TTL, atomic single-use consume, and never leaks secrets in capability probe", () => {
    const store = createAuthCodeStore({ ttlMs: 60_000 });
    const t0 = 1_700_000_000_000;
    const issued = store.issue({ userId: "u_1", networkId: "net_1", token: "utok_dummy_test", provider: "google", isNewUser: true }, t0);
    expect(issued.code.startsWith("ac_")).toBe(true);
    expect(store.size()).toBe(1);

    // First consume succeeds; replay immediately fails
    const ok = store.consume(issued.code, t0 + 10_000);
    expect(ok).toEqual({ ok: true, payload: { userId: "u_1", networkId: "net_1", token: "utok_dummy_test", provider: "google", isNewUser: true } });
    expect(store.consume(issued.code, t0 + 10_001)).toEqual({ ok: false, error: "invalid_or_expired_auth_code" });

    // Expired code fails
    const exp = store.issue({ userId: "u_2", networkId: "net_2", token: "utok_dummy_2", provider: "phone" }, t0);
    expect(store.consume(exp.code, t0 + 60_000)).toEqual({ ok: false, error: "invalid_or_expired_auth_code" });
    expect(store.consume("not_a_code", t0)).toEqual({ ok: false, error: "invalid_or_expired_auth_code" });

    // Capability probe: fail-closed when unconfigured, zero secret leakage when configured
    expect(getAuthProvidersCapability({})).toEqual({
      password: true,
      google: { enabled: false, authorize_path: "/api/auth/google/start" },
      phone_otp: { enabled: false, regions: ["+86", "+1", "+852", "+65"] },
    });
    const cap = getAuthProvidersCapability({
      GOOGLE_OAUTH_CLIENT_ID: "cid_test_123",
      GOOGLE_OAUTH_CLIENT_SECRET: "csec_MUST_NEVER_APPEAR",
      GOOGLE_OAUTH_REDIRECT_URI: "https://platform.anet.sh/api/auth/google/callback",
      ALIYUN_SMS_ACCESS_KEY_ID: "ak_test",
      ALIYUN_SMS_ACCESS_KEY_SECRET: "sk_MUST_NEVER_APPEAR",
      ALIYUN_SMS_SIGN_NAME: "ANet",
      ALIYUN_SMS_TEMPLATE_CODE: "SMS_12345",
      SMS_ALLOWED_REGIONS: "+86, +1, bad, +44",
    });
    expect(cap).toEqual({
      password: true,
      google: { enabled: true, authorize_path: "/api/auth/google/start" },
      phone_otp: { enabled: true, regions: ["+86", "+1", "+44"] },
    });
    const capJson = JSON.stringify(cap);
    expect(capJson).not.toContain("MUST_NEVER_APPEAR");
    expect(capJson).not.toContain("cid_test_123");
  });
});

describe("auth-google OAuth 2.0 + PKCE (S256)", () => {
  const BASE_ENV = {
    GOOGLE_OAUTH_CLIENT_ID: "google-client-id.apps.googleusercontent.com",
    GOOGLE_OAUTH_CLIENT_SECRET: "google-test-secret",
    GOOGLE_OAUTH_REDIRECT_URI: "https://platform.anet.sh/api/auth/google/callback",
    COMMHUB_CORS_ORIGINS: "https://cloud.anet.sh, *",
  };

  test("fail-closed when unconfigured, blocks open redirects & untrusted redirectUri, validates PKCE S256 & single-use state", async () => {
    const uncfg = createGoogleOAuthService({ env: {} });
    expect(loadGoogleOAuthConfig({})).toBeNull();
    expect(uncfg.startGoogleOAuth()).toEqual({ ok: false, error: "google_oauth_not_configured" });
    expect(await uncfg.completeGoogleOAuth({ code: "c", state: "s" })).toEqual({ ok: false, error: "google_oauth_not_configured" });

    const svc = createGoogleOAuthService({ env: BASE_ENV });
    // Open redirect & scheme injection blocked on `next`
    for (const badNext of ["//evil.example", "https://evil.example/x", "http://evil.example", "javascript:alert(1)", "/\\evil", "relative/no-slash"]) {
      expect(isSafeRelativeNextPath(badNext)).toBe(false);
      expect(svc.startGoogleOAuth({ next: badNext })).toEqual({ ok: false, error: "invalid_next_path" });
    }
    // Untrusted redirectUri blocked
    expect(svc.startGoogleOAuth({ redirectUri: "https://evil.example/cb" })).toEqual({ ok: false, error: "redirect_uri_not_allowed" });

    // Valid start on allowlisted COMMHUB_CORS_ORIGINS origin
    const t0 = 1_700_000_000_000;
    const started = svc.startGoogleOAuth({ redirectUri: "https://cloud.anet.sh/api/auth/google/callback", next: "/console?tab=hubs", now: t0 });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const authUrl = new URL(started.authorizeUrl);
    expect(authUrl.origin).toBe("https://accounts.google.com");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("state")).toBe(started.state);
    const sentChallenge = authUrl.searchParams.get("code_challenge")!;

    // Complete OAuth: captures PKCE code_verifier matching S256 challenge
    let capturedVerifier = "";
    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/token")) {
        const form = new URLSearchParams(String(init?.body ?? ""));
        capturedVerifier = form.get("code_verifier") ?? "";
        expect(form.get("client_id")).toBe(BASE_ENV.GOOGLE_OAUTH_CLIENT_ID);
        expect(form.get("redirect_uri")).toBe("https://cloud.anet.sh/api/auth/google/callback");
        return new Response(JSON.stringify({ id_token: "fake.jwt.token" }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const done = await svc.completeGoogleOAuth({
      code: "auth_code_1", state: started.state, now: t0 + 1000, fetcher: mockFetch,
      verifyIdToken: async (tok, { clientId }) => ({
        sub: "10987654321", email: "Alice@Example.com", email_verified: true,
        aud: clientId, iss: "https://accounts.google.com", exp: Math.floor((t0 + 60_000) / 1000), name: "Alice",
      }),
    });
    expect(computePkceS256(capturedVerifier)).toBe(sentChallenge);
    expect(done).toEqual({
      ok: true,
      identity: { provider: "google", providerSub: "10987654321", email: "alice@example.com", name: "Alice" },
      next: "/console?tab=hubs",
    });

    // Replay of consumed state MUST fail
    expect(await svc.completeGoogleOAuth({ code: "auth_code_1", state: started.state, now: t0 + 2000, fetcher: mockFetch })).toEqual({
      ok: false, error: "invalid_or_expired_state",
    });

    // Default tokeninfo verifier uses POST body (never puts id_token in URL query string)
    const started2 = svc.startGoogleOAuth({ now: t0 });
    expect(started2.ok).toBe(true);
    if (started2.ok) {
      let infoMethod = "", infoUrl = "";
      const tokenInfoFetch: typeof fetch = (async (input, init) => {
        const url = String(input);
        if (url.includes("/tokeninfo")) {
          infoMethod = init?.method ?? "GET";
          infoUrl = url;
          expect(String(init?.body ?? "")).toContain("id_token=tok_via_post");
          return new Response(JSON.stringify({
            sub: "sub_post", email: "bob@example.com", email_verified: "true",
            aud: BASE_ENV.GOOGLE_OAUTH_CLIENT_ID, iss: "accounts.google.com",
            exp: String(Math.floor((t0 + 60_000) / 1000)),
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ id_token: "tok_via_post" }), { status: 200 });
      }) as typeof fetch;
      const done2 = await svc.completeGoogleOAuth({ code: "c2", state: started2.state, now: t0 + 50, fetcher: tokenInfoFetch });
      expect(done2.ok).toBe(true);
      expect(infoMethod).toBe("POST");
      expect(infoUrl).not.toContain("id_token=");
    }
  });

  test("rejects unverified email, wrong aud/iss, expired id_token, and expired state", async () => {
    const svc = createGoogleOAuthService({ env: BASE_ENV, stateTtlMs: 10_000 });
    const t0 = 1_700_000_000_000;
    const tokenOkFetch = (async () => new Response(JSON.stringify({ id_token: "tok" }), { status: 200 })) as unknown as typeof fetch;

    // Expired state
    const sExp = svc.startGoogleOAuth({ now: t0 });
    expect(sExp.ok).toBe(true);
    if (sExp.ok) {
      expect(await svc.completeGoogleOAuth({ code: "c", state: sExp.state, now: t0 + 10_000, fetcher: tokenOkFetch })).toEqual({
        ok: false, error: "invalid_or_expired_state",
      });
    }

    const validExp = Math.floor((t0 + 60_000) / 1000);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ sub: "s1", email: "a@b.com", email_verified: false, aud: BASE_ENV.GOOGLE_OAUTH_CLIENT_ID, iss: "https://accounts.google.com", exp: validExp }, "email_not_verified"],
      [{ sub: "s1", email: "a@b.com", email_verified: true, aud: "wrong-client", iss: "https://accounts.google.com", exp: validExp }, "invalid_id_token_audience"],
      [{ sub: "s1", email: "a@b.com", email_verified: true, aud: BASE_ENV.GOOGLE_OAUTH_CLIENT_ID, iss: "https://evil.example", exp: validExp }, "invalid_id_token_issuer"],
      [{ sub: "s1", email: "a@b.com", email_verified: true, aud: BASE_ENV.GOOGLE_OAUTH_CLIENT_ID, iss: "accounts.google.com" }, "invalid_id_token_exp"],
      [{ sub: "s1", email: "a@b.com", email_verified: true, aud: BASE_ENV.GOOGLE_OAUTH_CLIENT_ID, iss: "accounts.google.com", exp: Number.NaN }, "invalid_id_token_exp"],
      [{ sub: "s1", email: "a@b.com", email_verified: true, aud: BASE_ENV.GOOGLE_OAUTH_CLIENT_ID, iss: "accounts.google.com", exp: "not-a-number" }, "invalid_id_token_exp"],
      [{ sub: "s1", email: "a@b.com", email_verified: true, aud: BASE_ENV.GOOGLE_OAUTH_CLIENT_ID, iss: "accounts.google.com", exp: 0 }, "invalid_id_token_exp"],
      [{ sub: "s1", email: "a@b.com", email_verified: true, aud: BASE_ENV.GOOGLE_OAUTH_CLIENT_ID, iss: "accounts.google.com", exp: Math.floor((t0 - 1000) / 1000) }, "id_token_expired"],
    ];
    for (const [claims, expectedErr] of cases) {
      const s = svc.startGoogleOAuth({ now: t0 });
      expect(s.ok).toBe(true);
      if (!s.ok) continue;
      const res = await svc.completeGoogleOAuth({
        code: "c", state: s.state, now: t0 + 100, fetcher: tokenOkFetch,
        verifyIdToken: () => claims,
      });
      expect(res).toEqual({ ok: false, error: expectedErr });
    }
  });
});

describe("auth-phone-otp E.164 normalization, rate limits, brute-force breaker, and SMS drivers", () => {
  test("strictly normalizes ITU-T 1/2/3-digit E.164 calling codes and rejects unrecognized prefixes", () => {
    expect(normalizeE164Phone("138 0000 1234")).toEqual({ ok: true, e164: "+8613800001234", countryCode: "+86", nationalNumber: "13800001234" });
    expect(normalizeE164Phone("+86-139-0000-5678")).toEqual({ ok: true, e164: "+8613900005678", countryCode: "+86", nationalNumber: "13900005678" });
    expect(normalizeE164Phone("415-555-0199", "+1")).toEqual({ ok: true, e164: "+14155550199", countryCode: "+1", nationalNumber: "4155550199" });
    expect(normalizeE164Phone("+1 415 555 0199")).toEqual({ ok: true, e164: "+14155550199", countryCode: "+1", nationalNumber: "4155550199" });
    // 2-digit and 3-digit calling codes parsed accurately even when default countryCode="+86"
    expect(normalizeE164Phone("+65 9123 4567")).toEqual({ ok: true, e164: "+6591234567", countryCode: "+65", nationalNumber: "91234567" });
    expect(normalizeE164Phone("+852 9123 4567")).toEqual({ ok: true, e164: "+85291234567", countryCode: "+852", nationalNumber: "91234567" });
    expect(normalizeE164Phone("+886 912 345 678")).toEqual({ ok: true, e164: "+886912345678", countryCode: "+886", nationalNumber: "912345678" });
    expect(normalizeE164Phone("+44 7700 900077")).toEqual({ ok: true, e164: "+447700900077", countryCode: "+44", nationalNumber: "7700900077" });
    for (const bad of ["", "12800001234", "+861380000123", "+8612800001234", "abc", "+0123456789", "+1234567", "+89912345678", "+99912345678"]) {
      expect(normalizeE164Phone(bad)).toEqual({ ok: false, error: "invalid_phone" });
    }
    expect(normalizeE164Phone("91234567", "+899")).toEqual({ ok: false, error: "invalid_phone" });
  });

  test("enforces SMS_ALLOWED_REGIONS allowlist, blocks concurrent sendCode races, and wraps/rolls back sender exceptions", async () => {
    const t0 = 1_700_000_000_000;
    let sends = 0;
    let shouldThrow = false;
    const slowSender: SmsSender = {
      async sendOtp() {
        sends += 1;
        await Bun.sleep(25);
        if (shouldThrow) throw new Error("upstream socket reset");
        return { ok: true, messageId: `m_${sends}` };
      },
    };

    // 1. Default region allowlist (+86, +1, +852, +65) blocks non-allowlisted international numbers (e.g. +44, +81)
    const svc = createPhoneOtpService({ sender: slowSender });
    expect(await svc.sendCode({ phone: "+44 7700 900077", clientIp: "203.0.113.20", now: t0 })).toEqual({
      ok: false, status: 403, error: "region_not_allowed",
    });
    expect(await svc.sendCode({ phone: "+81 90 1234 5678", clientIp: "203.0.113.20", now: t0 })).toEqual({
      ok: false, status: 403, error: "region_not_allowed",
    });
    expect(sends).toBe(0);

    // Custom SMS_ALLOWED_REGIONS env allows +44 and rejects +1
    const customSvc = createPhoneOtpService({ sender: slowSender, env: { SMS_ALLOWED_REGIONS: "+86, +44" } });
    expect(await customSvc.sendCode({ phone: "+1 415 555 0199", clientIp: "203.0.113.21", now: t0 })).toEqual({
      ok: false, status: 403, error: "region_not_allowed",
    });
    expect((await customSvc.sendCode({ phone: "+44 7700 900077", clientIp: "203.0.113.21", now: t0 })).ok).toBe(true);
    expect(sends).toBe(1);

    // 2. Concurrent sendCode for same phone at identical timestamp: only 1 succeeds, 2nd returns 429 rate_limited
    const [r1, r2] = await Promise.all([
      svc.sendCode({ phone: "+852 9123 4567", clientIp: "203.0.113.22", now: t0 }),
      svc.sendCode({ phone: "+852 9123 4567", clientIp: "203.0.113.22", now: t0 }),
    ]);
    const okCount = [r1, r2].filter((r) => r.ok).length;
    const rateLimited = [r1, r2].find((r) => !r.ok);
    expect(okCount).toBe(1);
    expect(rateLimited).toMatchObject({ ok: false, status: 429, error: "rate_limited" });
    expect(sends).toBe(2);

    // 3. Thrown exception from sender.sendOtp returns structured 502 and rolls back reserved slot for retry
    shouldThrow = true;
    const failed = await svc.sendCode({ phone: "+65 9123 4567", clientIp: "203.0.113.23", now: t0 });
    expect(failed).toEqual({ ok: false, status: 502, error: "sms_delivery_failed" });
    shouldThrow = false;
    const retried = await svc.sendCode({ phone: "+65 9123 4567", clientIp: "203.0.113.23", now: t0 + 100 });
    expect(retried.ok).toBe(true);
  });

  test("fail-closed unconfigured, 60s cooldown, hourly/IP 429, 5-attempt breaker, single-use verify, and zero plaintext OTP logs", async () => {
    // Fail-closed when unconfigured
    const uncfg = createPhoneOtpService({ env: {} });
    expect(createSmsSenderFromEnv({})).toBeNull();
    expect(await uncfg.sendCode({ phone: "13800001234" })).toEqual({ ok: false, status: 503, error: "sms_not_configured" });

    const sentCodes: Array<{ phone: string; code: string }> = [];
    const logs: string[] = [];
    const origLog = console.log, origWarn = console.warn, origErr = console.error;
    const cap = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    console.log = cap; console.warn = cap; console.error = cap;

    try {
      const stubSender: SmsSender = {
        async sendOtp({ phoneE164, code }) { sentCodes.push({ phone: phoneE164, code }); return { ok: true, messageId: "msg_1" }; },
      };
      const svc = createPhoneOtpService({ sender: stubSender, maxPerHour: 2, maxPerDay: 3, maxIpPerHour: 4 });
      const t0 = 1_700_000_000_000;

      // 1. Send succeeds, never returns plaintext code
      const s1 = await svc.sendCode({ phone: "13800001234", clientIp: "203.0.113.10", now: t0 });
      expect(s1).toEqual({ ok: true, phone_masked: "+86***1234", cooldown_seconds: 60, expires_in_seconds: 300 });
      expect(sentCodes).toHaveLength(1);
      const otp1 = sentCodes[0]!.code;
      expect(otp1).toMatch(/^\d{6}$/);

      // 2. 60s cooldown enforced
      const cool = await svc.sendCode({ phone: "13800001234", clientIp: "203.0.113.10", now: t0 + 15_000 });
      expect(cool.ok).toBe(false);
      if (!cool.ok) { expect(cool.status).toBe(429); expect(cool.retry_after_ms).toBe(45_000); }

      // 3. 5 wrong attempts invalidate the OTP immediately (brute-force breaker)
      const wrong = otp1 === "000000" ? "999999" : "000000";
      for (let i = 1; i <= 4; i++) {
        expect(svc.verifyCode({ phone: "13800001234", code: wrong, now: t0 + 1000 * i })).toEqual({
          ok: false, status: 401, error: "invalid_or_expired_code", remaining_attempts: 5 - i,
        });
      }
      expect(svc.verifyCode({ phone: "13800001234", code: wrong, now: t0 + 5000 })).toEqual({
        ok: false, status: 429, error: "otp_attempts_exceeded",
      });
      // Even the real code now fails because record was burned
      expect(svc.verifyCode({ phone: "13800001234", code: otp1, now: t0 + 6000 })).toEqual({
        ok: false, status: 401, error: "invalid_or_expired_code",
      });

      // 4. After 60s cooldown, second send works and verifies ONCE (single-use)
      const s2 = await svc.sendCode({ phone: "13800001234", clientIp: "203.0.113.10", now: t0 + 61_000 });
      expect(s2.ok).toBe(true);
      const otp2 = sentCodes[1]!.code;
      expect(svc.verifyCode({ phone: "13800001234", code: otp2, now: t0 + 70_000 })).toEqual({
        ok: true, identity: { provider: "phone", providerSub: "+8613800001234", phoneE164: "+8613800001234", phoneMasked: "+86***1234" },
      });
      // Replay of used OTP fails
      expect(svc.verifyCode({ phone: "13800001234", code: otp2, now: t0 + 71_000 })).toEqual({
        ok: false, status: 401, error: "invalid_or_expired_code",
      });

      // 5. Hourly per-phone cap (maxPerHour=2) returns 429 even after 60s cooldown
      const s3 = await svc.sendCode({ phone: "13800001234", clientIp: "203.0.113.10", now: t0 + 130_000 });
      expect(s3.ok).toBe(false);
      if (!s3.ok) expect(s3.status).toBe(429);

      // 6. Per-IP cap (maxIpPerHour=4 across different phones) triggers 429
      expect((await svc.sendCode({ phone: "13800002222", clientIp: "203.0.113.10", now: t0 + 131_000 })).ok).toBe(true);
      expect((await svc.sendCode({ phone: "13800003333", clientIp: "203.0.113.10", now: t0 + 132_000 })).ok).toBe(true);
      const ipLimited = await svc.sendCode({ phone: "13800004444", clientIp: "203.0.113.10", now: t0 + 133_000 });
      expect(ipLimited.ok).toBe(false);
      if (!ipLimited.ok) expect(ipLimited.status).toBe(429);

      // 7. Zero plaintext OTP logged anywhere
      const allLogs = logs.join("\n");
      for (const item of sentCodes) expect(allLogs).not.toContain(item.code);
    } finally {
      console.log = origLog; console.warn = origWarn; console.error = origErr;
    }
  });

  test("Webhook SMS sender & Aliyun Dysmsapi v3 ACS3-HMAC-SHA256 request signing", async () => {
    // Webhook sender (verifies Bearer auth, payload, and explicit AbortSignal timeout)
    let webhookAuth = "";
    let webhookBody: any = null;
    let webhookSignal: AbortSignal | null | undefined = null;
    const wh = createWebhookSmsSender({
      url: "https://sms.example.test/send",
      token: "wh_test_token",
      fetcher: (async (_u, init) => {
        webhookAuth = (init?.headers as Record<string, string>)?.authorization ?? "";
        webhookBody = JSON.parse(String(init?.body ?? "{}"));
        webhookSignal = init?.signal;
        return new Response(JSON.stringify({ message_id: "wh_1" }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await wh.sendOtp({ phoneE164: "+8613800001234", code: "123456", ttlMinutes: 5 })).toEqual({ ok: true, messageId: "wh_1" });
    expect(webhookAuth).toBe("Bearer wh_test_token");
    expect(webhookBody).toEqual({ phone: "+8613800001234", code: "123456", ttl_minutes: 5 });
    expect(webhookSignal).toBeInstanceOf(AbortSignal);

    // Aliyun Dysmsapi v3 ACS3-HMAC-SHA256 signature headers, query params, and AbortSignal timeout
    let aliyunUrl = "";
    let aliyunHeaders: Record<string, string> = {};
    let aliyunSignal: AbortSignal | null | undefined = null;
    const ali = createAliyunDysmsSender({
      accessKeyId: "LTAI_TEST_KEY",
      accessKeySecret: "TEST_SECRET_VALUE",
      signName: "ANet",
      templateCode: "SMS_99999",
      now: () => new Date("2026-12-28T12:00:00.000Z"),
      fetcher: (async (url, init) => {
        aliyunUrl = String(url);
        aliyunHeaders = (init?.headers ?? {}) as Record<string, string>;
        aliyunSignal = init?.signal;
        return new Response(JSON.stringify({ Code: "OK", BizId: "biz_42" }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await ali.sendOtp({ phoneE164: "+8613800001234", code: "654321", ttlMinutes: 5 })).toEqual({ ok: true, messageId: "biz_42" });
    expect(aliyunSignal).toBeInstanceOf(AbortSignal);
    expect(aliyunUrl).toContain("https://dysmsapi.aliyuncs.com/?");
    expect(aliyunUrl).toContain("PhoneNumbers=13800001234");
    expect(aliyunUrl).toContain("SignName=ANet");
    expect(aliyunUrl).toContain("TemplateCode=SMS_99999");
    expect(aliyunHeaders["x-acs-action"]).toBe("SendSms");
    expect(aliyunHeaders["x-acs-version"]).toBe("2017-05-25");
    expect(aliyunHeaders["x-acs-date"]).toBe("2026-12-28T12:00:00Z");
    expect(aliyunHeaders.authorization).toMatch(/^ACS3-HMAC-SHA256 Credential=LTAI_TEST_KEY,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=[0-9a-f]{64}$/);
  });
});
