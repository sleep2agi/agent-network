// #6949 PR-B (parent #6931) — End-to-end HTTP integration tests for Google OAuth 2.0 (PKCE),
// Phone SMS OTP login, /api/auth/providers, /api/auth/exchange, right-to-left XFF IP protection,
// #6952 quota/freeze enforcement, PG dialect compat, and default-OFF zero regression.
import "./require-explicit-test-db";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { db } from "./db.js";
import { addNetworkMember, register } from "./auth.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { setCloudTurnstileVerifierForTest } from "./cloud-onboarding.js";
import { USER_IDENTITIES_SCHEMA_DDL, USER_IDENTITIES_SQL } from "./auth-identities.js";
import { resolveExternalAuthClientIp } from "./auth-external-routes.js";
import { setTenantControl } from "./tenant-quotas.js";
import type { SmsSendInput, SmsSender } from "./auth-phone-otp.js";

const STRONG_PW = "ExternalAuthPass0rd!9";
let hub: ReturnType<typeof Bun.serve> | null = null;
let BASE = "";

const ENV_KEYS = [
  "COMMHUB_CLOUD_MODE",
  "COMMHUB_TENANT_QUOTAS_ENABLED",
  "COMMHUB_QUOTA_FREE_NETWORKS",
  "COMMHUB_REGISTRATION",
  "COMMHUB_TURNSTILE_SECRET",
  "COMMHUB_PHONE_OTP_TURNSTILE_ENABLED",
  "COMMHUB_TRUSTED_PROXY_IPS",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "GOOGLE_OAUTH_REDIRECT_URI",
  "GOOGLE_OAUTH_ALLOWED_ORIGINS",
  "SMS_WEBHOOK_URL",
  "SMS_WEBHOOK_TOKEN",
  "SMS_ALLOWED_REGIONS",
  "ALIYUN_SMS_ACCESS_KEY_ID",
  "ALIYUN_SMS_ACCESS_KEY_SECRET",
  "ALIYUN_SMS_SIGN_NAME",
  "ALIYUN_SMS_TEMPLATE_CODE",
];

let nextGoogleClaims: Record<string, unknown> = {
  sub: "google-sub-001",
  email: "alice@example.com",
  email_verified: true,
  aud: "test-google-client-id",
  iss: "https://accounts.google.com",
  exp: Math.floor(Date.now() / 1000) + 3600,
  name: "Alice Google",
};
let lastSentSms: SmsSendInput | null = null;
let smsHandler: ((input: SmsSendInput) => Promise<{ ok: true; messageId?: string } | { ok: false; error: string }>) | null = null;

function resetAll(): void {
  for (const k of ENV_KEYS) delete process.env[k];
  setCloudTurnstileVerifierForTest(null);
  lastSentSms = null;
  smsHandler = null;
  nextGoogleClaims = {
    sub: "google-sub-001",
    email: "alice@example.com",
    email_verified: true,
    aud: "test-google-client-id",
    iss: "https://accounts.google.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    name: "Alice Google",
  };
  for (const tbl of ["user_identities", "tenant_controls", "tenant_usage_daily", "api_tokens", "network_members", "networks", "users"]) {
    try { db.run(`DELETE FROM ${tbl}`); } catch {}
  }
}

async function reqJson(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    redirect: "manual",
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

beforeAll(async () => {
  const mod: any = await import("./server.js");
  const mockGoogleFetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("oauth2.googleapis.com/token")) {
      return Response.json({ id_token: "mock.google.id.token", access_token: "mock-access" });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const mockSmsSender: SmsSender = {
    async sendOtp(input) {
      if (!process.env.SMS_WEBHOOK_URL?.trim() && !process.env.ALIYUN_SMS_ACCESS_KEY_ID?.trim()) {
        return { ok: false, error: "sms_not_configured" };
      }
      lastSentSms = input;
      if (smsHandler) return smsHandler(input);
      return { ok: true, messageId: "msg_test_1" };
    },
  };

  hub = mod.bootServer({
    port: 0,
    hostname: "127.0.0.1",
    externalAuthDeps: {
      googleFetcher: mockGoogleFetcher,
      verifyGoogleIdToken: async () => nextGoogleClaims,
      smsSender: mockSmsSender,
    },
  });
  BASE = `http://127.0.0.1:${hub!.port}`;
});

afterEach(() => { resetAll(); });

afterAll(() => {
  resetAll();
  hub?.stop(true);
});

describe("#6949 PR-B — /api/auth/providers & default-OFF zero regression", () => {
  test("unconfigured defaults fail closed with zero secret leakage and preserve password auth", async () => {
    const prov = await reqJson("GET", "/api/auth/providers");
    expect(prov.status).toBe(200);
    expect(prov.headers.get("cache-control")).toContain("no-store");
    expect(prov.json).toEqual({
      ok: true,
      registration_mode: "open",
      github: { enabled: false, authorize_path: "/api/auth/github/start" },
      feishu: { enabled: false, authorize_path: "/api/auth/feishu/start", domain: "feishu" },
      providers: [
        { id: "password", enabled: true },
        { id: "google", enabled: false, auth_url: "/api/auth/google/start" },
        { id: "phone_otp", enabled: false },
        { id: "github", enabled: false, auth_url: "/api/auth/github/start" },
        { id: "feishu", enabled: false, auth_url: "/api/auth/feishu/start" },
      ],
      password: true,
      google: false,
      phone_otp: false,
      allowed_regions: ["+86", "+1", "+852", "+65"],
    });

    const gStart = await reqJson("GET", "/api/auth/google/start?next=/");
    expect(gStart.status).toBe(503);
    expect(gStart.json.error).toBe("google_oauth_not_configured");

    // Default unconfigured Hub without injected smsSender fails closed with 503 sms_not_configured
    const mod: any = await import("./server.js");
    const defaultHub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
    try {
      const sRes = await fetch(`http://127.0.0.1:${defaultHub.port}/api/auth/phone/send-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+8613800131234" }),
      });
      expect(sRes.status).toBe(503);
      expect((await sRes.json() as any).error).toBe("sms_not_configured");
    } finally {
      defaultHub.stop(true);
    }

    // Existing username/password registration & login still work identically
    const reg = await reqJson("POST", "/api/auth/register", { body: { username: "oss_pw_user", password: STRONG_PW } });
    expect(reg.status).toBe(200);
    expect(reg.json.ok).toBe(true);
    const login = await reqJson("POST", "/api/auth/login", { body: { username: "oss_pw_user", password: STRONG_PW } });
    expect(login.status).toBe(200);
    expect(login.json.ok).toBe(true);
  });

  test("configured providers (with trailing whitespace/newlines trimmed) expose capability without any secrets", async () => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = "  test-google-client-id\n";
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "  super-secret-google-val\n";
    process.env.GOOGLE_OAUTH_REDIRECT_URI = `  ${BASE}/api/auth/google/callback\n`;
    process.env.SMS_WEBHOOK_URL = "  https://sms.internal.example/send\n";
    process.env.SMS_WEBHOOK_TOKEN = "  secret-webhook-bearer\n";
    process.env.SMS_ALLOWED_REGIONS = " +86 , +65 \n";

    const prov = await reqJson("GET", "/api/auth/providers");
    expect(prov.status).toBe(200);
    expect(prov.json.providers).toEqual([
      { id: "password", enabled: true },
      { id: "google", enabled: true, auth_url: "/api/auth/google/start" },
      { id: "phone_otp", enabled: true },
      { id: "github", enabled: false, auth_url: "/api/auth/github/start" },
      { id: "feishu", enabled: false, auth_url: "/api/auth/feishu/start" },
    ]);
    expect(prov.json.password).toBe(true);
    expect(prov.json.google).toBe(true);
    expect(prov.json.phone_otp).toBe(true);
    expect(prov.json.allowed_regions).toEqual(["+86", "+65"]);
    // Matches Platform SocialPhoneAuth.tsx normalizeProviders filter
    const activeIds = prov.json.providers
      .filter((p: any) => p && typeof p.id === "string" && p.enabled !== false)
      .map((p: any) => p.id);
    expect(activeIds).toEqual(["password", "google", "phone_otp"]);
    for (const secret of ["test-google-client-id", "super-secret-google-val", "sms.internal.example", "secret-webhook-bearer"]) {
      expect(prov.text).not.toContain(secret);
    }
  });
});

describe("#6949 PR-B — Google OAuth 2.0 (PKCE) E2E + /api/auth/exchange", () => {
  function enableGoogleEnv() {
    process.env.GOOGLE_OAUTH_CLIENT_ID = "test-google-client-id\n";
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = "test-google-secret\n";
    process.env.GOOGLE_OAUTH_REDIRECT_URI = `${BASE}/api/auth/google/callback\n`;
    process.env.GOOGLE_OAUTH_ALLOWED_ORIGINS = "https://platform.anet.sh\n";
  }

  for (const provider of ["password", "google"]) {
    test("empty approval hub bootstraps an active " + provider + " admin, then requires approval", async () => {
      const original = db.get<{ config: string }>("SELECT config FROM hub_auth_settings")!.config;
      const signup = (username: string) => reqJson("POST", "/api/auth/register", { body: { username, password: STRONG_PW } });
      try {
        db.run("UPDATE hub_auth_settings SET config = ?1", [JSON.stringify({ ...JSON.parse(original), registration_mode: "approval" })]);
        let first;
        if (provider === "google") {
          enableGoogleEnv();
          const start = await reqJson("GET", "/api/auth/google/start?origin=https://platform.anet.sh");
          const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
          const callback = await reqJson("GET", `/api/auth/google/callback?code=fixture&state=${encodeURIComponent(state)}`);
          const code = new URL(callback.headers.get("location")!).searchParams.get("auth_code")!;
          first = await reqJson("POST", "/api/auth/exchange", { body: { code } });
        } else first = await signup("bootstrap60");
        expect(first.json.pending_approval).toBeUndefined();
        expect(first.json.user.role).toBe("admin");
        expect((await reqJson("GET", "/api/auth/me", { token: first.json.token })).status).toBe(200);
        expect(db.get<{ status: string }>("SELECT status FROM users WHERE role = 'admin'")!.status).toBe("active");
        const next = await signup("second60");
        expect(next.json.pending_approval).toBe(true);
        expect(next.json.user.status).toBe("pending");
        expect(!!next.json.token).toBe(false);
      } finally { db.run("UPDATE hub_auth_settings SET config = ?1", [original]); }
    });
  }

  test("approval also blocks external provisioning and exchange rechecks revoked sessions", async () => {
    enableGoogleEnv();
    const token = register("external_admin60", STRONG_PW).token!;
    const policy = (registration_mode: string) => reqJson("PUT", "/api/admin/auth-settings", { token, body: { registration_mode } });
    async function callback() {
      const start = await reqJson("GET", "/api/auth/google/start?origin=https://platform.anet.sh");
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      return reqJson("GET", `/api/auth/google/callback?code=fixture&state=${encodeURIComponent(state)}`);
    }
    try {
      expect((await policy("approval")).status).toBe(200);
      expect((await callback()).json.error).toBe("account_pending_approval");
      expect((await callback()).json.error).toBe("account_pending_approval");
      const id = db.get<{ user_id: string }>("SELECT user_id FROM users WHERE status = 'pending'")!.user_id;
      expect(db.get("SELECT 1 FROM api_tokens WHERE user_id = ?1", id)).toBeFalsy();
      const set = (status: string) => reqJson("POST", `/api/admin/users/${id}/status`, { token, body: { status } });
      await set("active");
      const code = new URL((await callback()).headers.get("location")!).searchParams.get("auth_code")!;
      await set("disabled");
      expect((await callback()).json.error).toBe("account_disabled");
      await set("active");
      expect((await reqJson("POST", "/api/auth/exchange", { body: { code } })).status).toBe(401);
    } finally { await policy("open"); }
  });

  test("existing Google identity lands in the team after being added as admin", async () => {
    enableGoogleEnv();
    const owner = register("googleTeamOwner12", STRONG_PW);
    async function signIn() {
      const start = await reqJson("GET", "/api/auth/google/start?origin=https://platform.anet.sh");
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const callback = await reqJson("GET", `/api/auth/google/callback?code=fixture&state=${encodeURIComponent(state)}`);
      const code = new URL(callback.headers.get("location")!).searchParams.get("auth_code")!;
      const exchange = await reqJson("POST", "/api/auth/exchange", { body: { code } });
      expect(exchange.status).toBe(200);
      return exchange.json;
    }
    const first = await signIn();
    expect(first.is_new_user).toBe(true);
    expect(addNetworkMember(owner.network_id!, first.user.user_id, "admin", owner.user!.user_id)).toEqual({ ok: true });
    const second = await signIn();
    expect(second.is_new_user).toBe(false);
    expect(second.network_id).toBe(owner.network_id);
    const me = await reqJson("GET", "/api/auth/me", { token: second.token });
    expect(me.json.networks.map((n: any) => n.network_id)).toEqual([owner.network_id, first.network_id]);
    expect(me.json.current_network).toBe(owner.network_id);
  });

  test("Platform redirect_uri flow: start?redirect_uri=.../login&next=/console/hub -> callback 302 /login?auth_code=&next= -> exchange { code } -> replay 401 -> 2nd login reuses user/network", async () => {
    enableGoogleEnv();
    process.env.COMMHUB_CLOUD_MODE = "1";

    // Open redirect, non-/login path, non-loopback http, credentials, hash, and bad next rejections
    const nonLoginRedirect = await reqJson("GET", "/api/auth/google/start?redirect_uri=https://platform.anet.sh/console/hub&next=/console");
    expect(nonLoginRedirect.status).toBe(400);
    expect(nonLoginRedirect.json.error).toBe("redirect_uri_not_allowed");
    expect((await reqJson("GET", "/api/auth/google/start?redirect_uri=https://platform.anet.sh/login/&next=/console")).status).toBe(400);
    expect((await reqJson("GET", "/api/auth/google/start?redirect_uri=https://evil.example/login&next=/console")).status).toBe(400);
    expect((await reqJson("GET", "/api/auth/google/start?redirect_uri=http://platform.anet.sh/login&next=/console")).status).toBe(400);
    expect((await reqJson("GET", "/api/auth/google/start?redirect_uri=https://user:pass@platform.anet.sh/login&next=/console")).status).toBe(400);
    expect((await reqJson("GET", `/api/auth/google/start?redirect_uri=${encodeURIComponent("https://platform.anet.sh/login#frag")}&next=/console`)).status).toBe(400);
    expect((await reqJson("GET", "/api/auth/google/start?origin=https://evil.example&next=/")).status).toBe(400);
    expect((await reqJson("GET", "/api/auth/google/start?next=//evil.example")).status).toBe(400);
    expect((await reqJson("GET", "/api/auth/google/start?next=https://evil.example/pwn")).status).toBe(400);

    // Forged state rejected
    const forged = await reqJson("GET", "/api/auth/google/callback?code=abc&state=forged_state");
    expect(forged.status).toBe(400);
    expect(forged.json.error).toBe("invalid_or_expired_state");

    // 1. Platform-exact Start OAuth flow with redirect_uri + next
    const start1 = await reqJson("GET", "/api/auth/google/start?redirect_uri=https%3A%2F%2Fplatform.anet.sh%2Flogin&next=%2Fconsole%2Fhub");
    expect(start1.status).toBe(302);
    const authUrl1 = new URL(start1.headers.get("location")!);
    expect(authUrl1.origin).toBe("https://accounts.google.com");
    expect(authUrl1.searchParams.get("code_challenge_method")).toBe("S256");
    const state1 = authUrl1.searchParams.get("state")!;
    expect(state1.length).toBeGreaterThan(10);

    // 2. Callback redirects 302 to /login?auth_code=ac_...&next=%2Fconsole%2Fhub (NEVER utok_)
    const cb1 = await reqJson("GET", `/api/auth/google/callback?code=google_code_1&state=${encodeURIComponent(state1)}`);
    expect(cb1.status).toBe(302);
    const loc1 = cb1.headers.get("location")!;
    expect(loc1).not.toContain("utok_");
    const locUrl1 = new URL(loc1);
    expect(locUrl1.origin).toBe("https://platform.anet.sh");
    expect(locUrl1.pathname).toBe("/login");
    expect(locUrl1.searchParams.get("next")).toBe("/console/hub");
    const authCode1 = locUrl1.searchParams.get("auth_code")!;
    expect(authCode1.startsWith("ac_")).toBe(true);

    // 3. Exchange using Platform hub-client.ts payload `{ code }` -> utok_, cloud mode assigns role="user"
    const ex1 = await reqJson("POST", "/api/auth/exchange", { body: { code: authCode1 } });
    expect(ex1.status).toBe(200);
    expect(ex1.json.ok).toBe(true);
    expect(ex1.json.token.startsWith("utok_")).toBe(true);
    expect(ex1.json.user.role).toBe("user");
    expect(ex1.json.user.email).toBe("alice@example.com");
    expect(ex1.json.is_new_user).toBe(true);

    // Returned token authenticates /api/auth/me
    const me = await reqJson("GET", "/api/auth/me", { token: ex1.json.token });
    expect(me.status).toBe(200);
    expect(me.json.user.user_id).toBe(ex1.json.user.user_id);
    expect(me.json.default_network_id).toBe(ex1.json.network_id);

    // 4. Replay of same auth_code -> 401
    const replay = await reqJson("POST", "/api/auth/exchange", { body: { auth_code: authCode1 } });
    expect(replay.status).toBe(401);
    expect(replay.json.error).toBe("invalid_or_expired_auth_code");

    // 5. Second login (using origin fallback) reuses exact user_id & network_id and redirects to /login?auth_code=&next=
    const start2 = await reqJson("GET", "/api/auth/google/start?next=/console&origin=https://platform.anet.sh");
    const state2 = new URL(start2.headers.get("location")!).searchParams.get("state")!;
    const cb2 = await reqJson("GET", `/api/auth/google/callback?code=google_code_2&state=${encodeURIComponent(state2)}`);
    expect(cb2.status).toBe(302);
    const locUrl2 = new URL(cb2.headers.get("location")!);
    expect(locUrl2.pathname).toBe("/login");
    expect(locUrl2.searchParams.get("next")).toBe("/console");
    const code2 = locUrl2.searchParams.get("auth_code")!;
    const ex2 = await reqJson("POST", "/api/auth/exchange", { body: { auth_code: code2 } });
    expect(ex2.status).toBe(200);
    expect(ex2.json.user.user_id).toBe(ex1.json.user.user_id);
    expect(ex2.json.network_id).toBe(ex1.json.network_id);
    expect(ex2.json.is_new_user).toBe(false);

    // 6. #6952 freeze guard blocks login without leaking freeze_reason
    const secretFreeze = "GOOGLE_INTERNAL_FREEZE_42";
    setTenantControl(db, { networkId: ex1.json.network_id, frozen: true, freezeReason: secretFreeze, updatedBy: "admin" });
    const start3 = await reqJson("GET", "/api/auth/google/start?next=/&origin=https://platform.anet.sh");
    const state3 = new URL(start3.headers.get("location")!).searchParams.get("state")!;
    const cb3 = await reqJson("GET", `/api/auth/google/callback?code=google_code_3&state=${encodeURIComponent(state3)}`);
    expect(cb3.status).toBe(403);
    expect(cb3.json).toEqual({ ok: false, error: "network_frozen" });
    expect(cb3.text).not.toContain(secretFreeze);

    // 7. #6952 network quota=0 blocks brand-new Google sign-up and rolls back users row
    process.env.COMMHUB_QUOTA_FREE_NETWORKS = "0";
    nextGoogleClaims = { ...nextGoogleClaims, sub: "google-sub-quota-blocked", email: "blocked@example.com" };
    const start4 = await reqJson("GET", "/api/auth/google/start?next=/&origin=https://platform.anet.sh");
    const state4 = new URL(start4.headers.get("location")!).searchParams.get("state")!;
    const cb4 = await reqJson("GET", `/api/auth/google/callback?code=google_code_4&state=${encodeURIComponent(state4)}`);
    expect(cb4.status).toBe(403);
    expect(cb4.json).toMatchObject({ ok: false, error: "quota_exceeded", quota: "networks" });
    expect(db.get("SELECT user_id FROM users WHERE email = 'blocked@example.com'")).toBeNull();
  });
});

describe("#6949 PR-B — Phone SMS OTP E2E + XFF spoofing defense", () => {
  test("send-code -> verify (first signup + 2nd login reuse), region 403, concurrent 429, 5-try lockout, Turnstile, and freeze guard", async () => {
    process.env.SMS_WEBHOOK_URL = "https://sms.test.local/otp";
    process.env.SMS_ALLOWED_REGIONS = "+86,+1";
    process.env.COMMHUB_CLOUD_MODE = "1";

    // Disallowed region -> 403
    const badRegion = await reqJson("POST", "/api/auth/phone/send-code", { body: { phone: "+447911123456" } });
    expect(badRegion.status).toBe(403);
    expect(badRegion.json.error).toBe("region_not_allowed");

    // Turnstile secret alone does NOT block Platform `{ phone, country_code }` (requires explicit COMMHUB_PHONE_OTP_TURNSTILE_ENABLED=1)
    process.env.COMMHUB_TURNSTILE_SECRET = "ts_test_secret";
    setCloudTurnstileVerifierForTest(async ({ token }) => token === "good_ts_tok");
    const noTsFlag = await reqJson("POST", "/api/auth/phone/send-code", { body: { phone: "13600136000", country_code: "+86" } });
    expect(noTsFlag.status).toBe(200);
    expect(noTsFlag.json.cooldown_seconds).toBe(60);

    // When COMMHUB_PHONE_OTP_TURNSTILE_ENABLED=1 is set without COMMHUB_TURNSTILE_SECRET -> fail-closed 503
    delete process.env.COMMHUB_TURNSTILE_SECRET;
    process.env.COMMHUB_PHONE_OTP_TURNSTILE_ENABLED = "1";
    const missingTsSecret = await reqJson("POST", "/api/auth/phone/send-code", { body: { phone: "13800131234", country_code: "+86" } });
    expect(missingTsSecret.status).toBe(503);
    expect(missingTsSecret.json.error).toBe("turnstile_not_configured");

    // When both COMMHUB_PHONE_OTP_TURNSTILE_ENABLED=1 and COMMHUB_TURNSTILE_SECRET are set, Turnstile is strictly enforced
    process.env.COMMHUB_TURNSTILE_SECRET = "ts_test_secret";
    expect((await reqJson("POST", "/api/auth/phone/send-code", { body: { phone: "13800131234", country_code: "+86" } })).status).toBe(400);
    expect((await reqJson("POST", "/api/auth/phone/send-code", { body: { phone: "13800131234", country_code: "+86", turnstile_token: "bad_tok" } })).status).toBe(403);

    // Concurrent send-code for same phone -> 1 succeeds (200), 2nd gets 429 with retry_after_ms
    smsHandler = async () => {
      await Bun.sleep(60);
      return { ok: true, messageId: "m_conc" };
    };
    const [c1, c2] = await Promise.all([
      reqJson("POST", "/api/auth/phone/send-code", { body: { phone: "13800131234", country_code: "+86", turnstile_token: "good_ts_tok" } }),
      reqJson("POST", "/api/auth/phone/send-code", { body: { phone: "13800131234", country_code: "+86", turnstile_token: "good_ts_tok" } }),
    ]);
    const statuses = [c1.status, c2.status].sort();
    expect(statuses).toEqual([200, 429]);
    const denied = c1.status === 429 ? c1 : c2;
    expect(denied.json.error).toBe("rate_limited");
    expect(denied.json.retry_after_ms).toBeGreaterThan(0);
    expect(lastSentSms?.phoneE164).toBe("+8613800131234");
    const validCode = lastSentSms!.code;

    // 5 wrong attempts lock out and invalidate OTP
    for (let i = 1; i <= 4; i++) {
      const bad = await reqJson("POST", "/api/auth/phone/verify", { body: { phone: "13800131234", country_code: "+86", code: "000000" } });
      expect(bad.status).toBe(401);
      expect(bad.json.remaining_attempts).toBe(5 - i);
    }
    const locked = await reqJson("POST", "/api/auth/phone/verify", { body: { phone: "13800131234", country_code: "+86", code: "000000" } });
    expect(locked.status).toBe(429);
    expect(locked.json.error).toBe("otp_attempts_exceeded");
    // Even the previously valid code is now invalidated
    expect((await reqJson("POST", "/api/auth/phone/verify", { body: { phone: "13800131234", country_code: "+86", code: validCode } })).status).toBe(401);

    // Delivery failure returns 502 and rolls back cooldown slot so immediate retry succeeds
    delete process.env.COMMHUB_PHONE_OTP_TURNSTILE_ENABLED;
    delete process.env.COMMHUB_TURNSTILE_SECRET;
    smsHandler = async () => ({ ok: false, error: "sms_delivery_failed" });
    const failSend = await reqJson("POST", "/api/auth/phone/send-code", { body: { phone: "13900139999", country_code: "+86" } });
    expect(failSend.status).toBe(502);
    expect(failSend.json.error).toBe("sms_delivery_failed");

    smsHandler = null;
    const okSend = await reqJson("POST", "/api/auth/phone/send-code", { body: { phone: "13900139999", country_code: "+86" } });
    expect(okSend.status).toBe(200);
    const code1 = lastSentSms!.code;

    // First verify auto-provisions user + isolated private network with masked display_name
    const v1 = await reqJson("POST", "/api/auth/phone/verify", { body: { phone: "13900139999", country_code: "+86", code: code1 } });
    expect(v1.status).toBe(200);
    expect(v1.json.ok).toBe(true);
    expect(v1.json.token.startsWith("utok_")).toBe(true);
    expect(v1.json.user.display_name).toBe("139****9999");
    expect(v1.json.user.role).toBe("user");
    expect(v1.json.is_new_user).toBe(true);

    // Token works on /api/auth/me
    const me = await reqJson("GET", "/api/auth/me", { token: v1.json.token });
    expect(me.status).toBe(200);
    expect(me.json.user.user_id).toBe(v1.json.user.user_id);

    // Second login for same phone (use fresh server instance or wait? Use fresh router via second test? Verify reuse via freeze/unfreeze + another OTP on a new phone? Wait: test reuse with a fresh OTP service via second phone? Better: verify with second bootServer sharing same DB!)
    const mod: any = await import("./server.js");
    let secondSmsCode = "";
    const hub2 = mod.bootServer({
      port: 0,
      hostname: "127.0.0.1",
      externalAuthDeps: {
        smsSender: {
          async sendOtp(inp: SmsSendInput) {
            secondSmsCode = inp.code;
            return { ok: true };
          },
        },
      },
    });
    try {
      const b2 = `http://127.0.0.1:${hub2.port}`;
      const s2 = await fetch(`${b2}/api/auth/phone/send-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+8613900139999" }),
      });
      expect(s2.status).toBe(200);
      const v2 = await (await fetch(`${b2}/api/auth/phone/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "+8613900139999", code: secondSmsCode }),
      })).json() as any;
      expect(v2.ok).toBe(true);
      expect(v2.user.user_id).toBe(v1.json.user.user_id);
      expect(v2.network_id).toBe(v1.json.network_id);
      expect(v2.is_new_user).toBe(false);

      // Freeze user's network -> phone verify returns 403 network_frozen without leaking freeze_reason
      setTenantControl(db, { networkId: v1.json.network_id, frozen: true, freezeReason: "PHONE_SECRET_REASON_88", updatedBy: "admin" });
      const hub3 = mod.bootServer({
        port: 0,
        hostname: "127.0.0.1",
        externalAuthDeps: {
          smsSender: { async sendOtp(inp: SmsSendInput) { secondSmsCode = inp.code; return { ok: true }; } },
        },
      });
      try {
        const b3 = `http://127.0.0.1:${hub3.port}`;
        await fetch(`${b3}/api/auth/phone/send-code`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ phone: "+8613900139999" }),
        });
        const frozenRes = await fetch(`${b3}/api/auth/phone/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ phone: "+8613900139999", code: secondSmsCode }),
        });
        expect(frozenRes.status).toBe(403);
        const frozenText = await frozenRes.text();
        expect(JSON.parse(frozenText)).toEqual({ ok: false, error: "network_frozen" });
        expect(frozenText).not.toContain("PHONE_SECRET_REASON_88");
      } finally {
        hub3.stop(true);
      }
    } finally {
      hub2.stop(true);
    }
  });

  test("untrusted X-Forwarded-For spoofing cannot bypass per-IP SMS rate limit; trusted proxy uses right-to-left XFF", async () => {
    // 1. Direct right-to-left unit verification of resolveExternalAuthClientIp
    const spoofReq = new Request("http://127.0.0.1/api/auth/phone/send-code", {
      headers: { "X-Forwarded-For": "1.2.3.4, 5.6.7.8", "X-Real-IP": "9.9.9.9" },
    });
    // Unset COMMHUB_TRUSTED_PROXY_IPS -> never trusts XFF
    expect(resolveExternalAuthClientIp(spoofReq, "127.0.0.1", {})).toBe("127.0.0.1");
    // Peer not in trusted proxy list -> ignores XFF
    expect(resolveExternalAuthClientIp(spoofReq, "198.51.100.7", { COMMHUB_TRUSTED_PROXY_IPS: "10.0.0.1" })).toBe("198.51.100.7");
    // Trusted proxy peer (exact + IPv4 CIDR + ::ffff: mapped IPv4) -> walks XFF right-to-left skipping trusted hops
    const chainedReq = new Request("http://127.0.0.1/api/auth/phone/send-code", {
      headers: { "X-Forwarded-For": "1.1.1.1, 203.0.113.42, 10.0.0.2" },
    });
    expect(resolveExternalAuthClientIp(chainedReq, "10.0.0.1", { COMMHUB_TRUSTED_PROXY_IPS: "10.0.0.1,10.0.0.2" })).toBe("203.0.113.42");

    // Docker Compose Caddy CIDR (172.16.0.0/12) + ::ffff: normalized peer & hops
    const caddyReq = new Request("http://127.0.0.1/api/auth/phone/send-code", {
      headers: { "X-Forwarded-For": "1.1.1.1, 203.0.113.42, 172.18.0.2" },
    });
    const prodTrusted = { COMMHUB_TRUSTED_PROXY_IPS: "127.0.0.1,10.0.0.0/8,172.16.0.0/12" };
    expect(resolveExternalAuthClientIp(caddyReq, "172.18.0.4", prodTrusted)).toBe("203.0.113.42");
    expect(resolveExternalAuthClientIp(caddyReq, "::ffff:172.18.0.4", prodTrusted)).toBe("203.0.113.42");
    expect(resolveExternalAuthClientIp(caddyReq, "198.51.100.7", prodTrusted)).toBe("198.51.100.7");

    // Malformed CIDRs NEVER fail-open to trust arbitrary peers
    expect(resolveExternalAuthClientIp(spoofReq, "172.18.0.4", { COMMHUB_TRUSTED_PROXY_IPS: "bad/cidr" })).toBe("172.18.0.4");
    expect(resolveExternalAuthClientIp(spoofReq, "172.18.0.4", { COMMHUB_TRUSTED_PROXY_IPS: "172.16.0.0/99" })).toBe("172.18.0.4");
    expect(resolveExternalAuthClientIp(spoofReq, "172.18.0.4", { COMMHUB_TRUSTED_PROXY_IPS: "999.16.0.0/12,172.16.0.0/-1" })).toBe("172.18.0.4");

    // 2. HTTP test: rotating spoofed XFF on untrusted direct connection hits 20/h IP limit on 21st phone
    process.env.SMS_WEBHOOK_URL = "https://sms.test.local/otp";
    const mod: any = await import("./server.js");
    const ipHub = mod.bootServer({
      port: 0,
      hostname: "127.0.0.1",
      externalAuthDeps: { smsSender: { async sendOtp() { return { ok: true }; } } },
    });
    try {
      const b = `http://127.0.0.1:${ipHub.port}`;
      for (let i = 0; i < 20; i++) {
        const phone = `+861370000${String(1000 + i)}`;
        const r = await fetch(`${b}/api/auth/phone/send-code`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": `198.51.100.${i + 1}` },
          body: JSON.stringify({ phone }),
        });
        expect(r.status).toBe(200);
      }
      const blocked = await fetch(`${b}/api/auth/phone/send-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.99" },
        body: JSON.stringify({ phone: "+8613700009999" }),
      });
      expect(blocked.status).toBe(429);
      const body = await blocked.json() as any;
      expect(body.error).toBe("rate_limited");
      expect(body.retry_after_ms).toBeGreaterThan(0);
    } finally {
      ipHub.stop(true);
    }
  });

  test("user_identities DDL and SQL translate cleanly to PostgreSQL via sqliteToPostgres", () => {
    const pgDdl = sqliteToPostgres(USER_IDENTITIES_SCHEMA_DDL);
    expect(pgDdl).toContain("CREATE TABLE IF NOT EXISTS user_identities");
    expect(pgDdl).not.toContain("julianday");
    expect(pgDdl).not.toContain("json_extract");
    for (const [k, sql] of Object.entries(USER_IDENTITIES_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, k).toBeGreaterThan(0);
      expect(pg, k).not.toMatch(/\?\d+/);
      expect(pg, k).not.toContain("julianday");
      expect(pg, k).not.toContain("json_extract");
    }
  });
});
