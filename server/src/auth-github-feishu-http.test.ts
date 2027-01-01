import "./require-explicit-test-db";
import { afterAll, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { db } from "./db.js";
import { register } from "./auth.js";
import { _resetVaultKeyForTest } from "./vault.js";

const synthetic = () => randomBytes(24).toString("hex");
const secret = synthetic(), access = synthetic(), upstreamCode = synthetic(), openId = "ou_" + synthetic();
const email = "private@example.invalid", client = "https://frontend.example/login";
const hubOrigin = "https://hub.example", settings = "/api/admin/auth-settings";
const auth = "/api/auth/";
let hub: ReturnType<typeof Bun.serve>, base: string, admin: string, adminId: string;
let domain = "feishu", app = "cli_demo", githubId = 501, broken = false;
let calls = 0, wireOk = true;
const previous: Record<string, string | undefined> = Object.fromEntries(["ANET_HUB_SECRET_VAULT_KEY", "COMMHUB_CORS_ORIGINS", "COMMHUB_REGISTRATION"].map(k => [k, process.env[k]]));
const challenges = new Set<string>();
const observed: string[] = [];
const upstream = (async (input: RequestInfo | URL, init: RequestInit) => {
  calls++;
  const url = String(input), github = url.includes("github.com");
  const host = domain === "lark" ? "larksuite.com" : "feishu.cn";
  wireOk &&= init.redirect === "error";
  if (init.method === "POST") {
    wireOk &&= url === (github ? "https://github.com/login/oauth/access_token" : `https://open.${host}/open-apis/authen/v2/oauth/token`);
    const payload = github ? Object.fromEntries(new URLSearchParams(String(init.body))) : JSON.parse(String(init.body));
    const challenge = createHash("sha256").update(payload.code_verifier).digest("base64url");
    wireOk &&= challenges.delete(challenge) && payload.code === upstreamCode && payload.client_secret === secret &&
      payload.client_id === (github ? "gh_demo" : app) &&
      payload.redirect_uri === hubOrigin + auth + (github ? "github" : "feishu") + "/callback";
    if (broken) return Response.json({ error: secret, message: access }, { status: 400 });
    return Response.json({ code: 0, access_token: access });
  }
  wireOk &&= url === (github ? "https://api.github.com/user" : `https://open.${host}/open-apis/authen/v1/user_info`) &&
    new Headers(init.headers).get("Authorization") === "Bearer " + access;
  const profile = { name: "admin62", email, email_verified: false };
  return Response.json(github ? { ...profile, login: "admin62", id: githubId } : { code: 0, data: { ...profile, open_id: openId } });
}) as typeof fetch;

async function request(path: string, body?: unknown, cookie = "") {
  const r = await fetch(base + path, {
    method: path === settings ? "PUT" : body ? "POST" : "GET", redirect: "manual",
    headers: { "Content-Type": "application/json", Cookie: cookie,
      ...(path.startsWith("/api/admin/") ? { Authorization: "Bearer " + admin } : {}) },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  const location = r.headers.get("location") ?? "";
  observed.push(text, location);
  return { status: r.status, json: text ? JSON.parse(text) : null, location,
    cookie: (r.headers.get("set-cookie") ?? "").split(";")[0]! };
}
async function update(body: unknown) {
  expect((await request(settings, body)).status).toBe(200);
}
async function start(provider: string) {
  const r = await request(auth + provider + "/start?next=/console&redirect_uri=" + encodeURIComponent(client));
  expect(r.status).toBe(302);
  const url = new URL(r.location);
  const host = domain === "lark" ? "larksuite.com" : "feishu.cn";
  expect(url.origin + url.pathname).toBe(provider === "github" ? "https://github.com/login/oauth/authorize" :
    `https://accounts.${host}/open-apis/authen/v1/authorize`);
  expect(url.searchParams.get("redirect_uri")).toBe(hubOrigin + auth + provider + "/callback");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.has("code_verifier")).toBe(false);
  challenges.add(url.searchParams.get("code_challenge")!);
  const state = url.searchParams.get("state")!;
  return { state, run: (name = provider, cookie = r.cookie, s = state, suffix = "") =>
    request(auth + name + "/callback?code=" + upstreamCode + "&state=" + s + suffix, undefined, cookie) };
}
const exchange = (code: string) => request(auth + "exchange", { auth_code: code });
async function complete(provider: string) {
  const flow = await start(provider);
  const r = await flow.run();
  expect(r.status).toBe(302);
  const target = new URL(r.location);
  expect(target.origin + target.pathname).toBe(client);
  expect(target.searchParams.get("next")).toBe("/console");
  expect(target.searchParams.has("token")).toBe(false);
  expect(r.location.includes(flow.state)).toBe(false);
  expect((await flow.run()).status).toBe(400);
  expect(wireOk).toBe(true);
  return target.searchParams.get("auth_code")!;
}
async function signIn(provider: string) {
  const code = await complete(provider);
  const r = await exchange(code);
  expect(r.status).toBe(200);
  expect(r.json.provider).toBe(provider);
  expect(r.json.user.role).toBe("user");
  expect(r.json.user.user_id).not.toBe(adminId);
  expect((await exchange(code)).status).toBe(401);
  return r.json;
}

beforeAll(async () => {
  _resetVaultKeyForTest();
  process.env.ANET_HUB_SECRET_VAULT_KEY = randomBytes(32).toString("hex");
  process.env.COMMHUB_CORS_ORIGINS = "https://frontend.example";
  delete process.env.COMMHUB_REGISTRATION;
  const owner = register("admin62", synthetic(), email);
  admin = owner.token!;
  adminId = owner.user!.user_id;
  hub = (await import("./server.js")).bootServer({ port: 0, hostname: "127.0.0.1", externalAuthDeps: { socialFetcher: upstream } });
  base = "http://127.0.0.1:" + hub.port;
  await update({ github: { enabled: true, client_id: "gh_demo", client_secret: secret, callback_url: hubOrigin + auth + "github/callback" },
    feishu: { enabled: true, app_id: app, app_secret: secret, domain, callback_url: hubOrigin + auth + "feishu/callback" } });
}, 30000);
// Each case starts beyond the prior 10-minute state expiry simulation and rate window.
let clock = Date.now();
beforeEach(() => setSystemTime(new Date(clock += 661_000)));
afterAll(() => {
  hub?.stop(true);
  setSystemTime();
  _resetVaultKeyForTest();
  for (const k of ["ANET_HUB_SECRET_VAULT_KEY", "COMMHUB_CORS_ORIGINS", "COMMHUB_REGISTRATION"]) {
    if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k];
  }
});

test("real discovery and PKCE, no email merge, exact provider/app/domain identities", async () => {
  const discovery = (await request(auth + "providers")).json;
  for (const p of ["github", "feishu"]) {
    expect(discovery[p].enabled).toBe(true);
    expect(discovery.providers.some((v: any) => v.id === p && v.enabled)).toBe(true);
    const first = await signIn(p);
    expect(first.is_new_user).toBe(true);
    expect((await signIn(p)).user.user_id).toBe(first.user.user_id);
    expect(db.get<{ role: string; agent_access: string; task_access: string }>("SELECT role, agent_access, task_access FROM network_members WHERE user_id = ?1", first.user.user_id))
      .toEqual({ role: "member", agent_access: "granted", task_access: "scoped" });
  }
  const stale = await start("feishu");
  domain = "lark";
  await update({ feishu: { domain } });
  expect((await stale.run()).status).toBe(400);
  expect((await request(auth + "providers")).json.feishu.domain).toBe(domain);
  const lark = await signIn("feishu");
  expect(lark.is_new_user).toBe(true);
  expect((await signIn("feishu")).user.user_id).toBe(lark.user.user_id);
  app = "cli_second";
  await update({ feishu: { app_id: app } });
  expect((await signIn("feishu")).is_new_user).toBe(true);
  expect(!!db.get("SELECT 1 FROM user_identities WHERE provider_sub = ?1", domain + ":" + app + ":" + openId)).toBe(true);
});

test("redirect, state, browser and provider binding fail before upstream exchange", async () => {
  const before = calls;
  for (const dest of ["https://evil.frontend.example/login", "https://frontend.example.evil/login", client + "/more",
    client + "?next=evil", "http://frontend.example/login", "https://user@frontend.example/login", "//evil.example/login"])
    expect((await request(auth + "github/start?redirect_uri=" + encodeURIComponent(dest))).status).toBe(400);
  const cross = await start("github");
  expect((await cross.run("feishu")).status).toBe(400);
  expect((await cross.run()).status).toBe(400);
  const tampered = await start("github");
  expect((await tampered.run("github", undefined, tampered.state + "x")).status).toBe(400);
  expect((await tampered.run("github", "")).status).toBe(400);
  expect((await (await start("github")).run("github", undefined, undefined, "&redirect_uri=evil")).status).toBe(400);
  const expired = await start("feishu");
  try {
    setSystemTime(new Date(Date.now() + 600_001));
    expect((await expired.run()).status).toBe(400);
  } finally { setSystemTime(); }
  expect(calls).toBe(before);
});

test("existing identities survive closed mode, new users require approval with no usable session", async () => {
  await signIn("github");
  await update({ registration_mode: "closed" });
  expect((await signIn("github")).is_new_user).toBe(false);
  githubId++;
  expect((await (await start("github")).run()).json.error).toBe("registration_closed");
  expect(!!db.get("SELECT 1 FROM audit_log WHERE action = 'github_callback_failed' AND detail LIKE '%provision_denied%'")).toBe(true);
  await update({ registration_mode: "approval" });
  expect((await (await start("github")).run()).json.error).toBe("account_pending_approval");
  const id = db.get<{ user_id: string }>("SELECT user_id FROM users WHERE status = 'pending'")!.user_id;
  expect(!!db.get("SELECT 1 FROM api_tokens WHERE user_id = ?1", id)).toBe(false);
  expect((await request("/api/admin/users/" + id + "/status", { status: "active" })).status).toBe(200);
  expect((await signIn("github")).user.user_id).toBe(id);
  await update({ registration_mode: "open" });
  githubId++;
  const code = await complete("github");
  await update({ registration_mode: "closed" });
  expect((await exchange(code)).status).toBe(403);
  await update({ registration_mode: "open" });
  const expired = await complete("github");
  try {
    setSystemTime(new Date(Date.now() + 60_001));
    expect((await exchange(expired)).status).toBe(401);
  } finally { setSystemTime(); }
});

test("missing key, upstream errors and disclosure checks", async () => {
  const flow = await start("github");
  const key = process.env.ANET_HUB_SECRET_VAULT_KEY;
  delete process.env.ANET_HUB_SECRET_VAULT_KEY;
  try {
    expect((await request(auth + "providers")).json.github.enabled).toBe(false);
    expect((await request(auth + "feishu/start")).status).toBe(503);
    expect((await flow.run()).status).toBe(503);
  } finally { process.env.ANET_HUB_SECRET_VAULT_KEY = key; }
  broken = true;
  try { expect((await (await start("github")).run()).status).toBe(502); } finally { broken = false; }
  await signIn("github");
  await signIn("feishu");
  const audit = JSON.stringify(db.all("SELECT * FROM audit_log"));
  expect(audit.includes("oauth_upstream_failed")).toBe(true);
  expect(audit.includes("github_login")).toBe(true);
  expect(audit.includes("feishu_")).toBe(true);
  const visible = observed.join(" ") + audit;
  for (const value of [email, openId, secret, access, upstreamCode]) expect(visible.includes(value)).toBe(false);
  expect(/utok_|auth_code|code_verifier|state=/.test(audit)).toBe(false);
});

test("configuration is re-read and changes invalidate outstanding state", async () => {
  const callback_url = hubOrigin + auth + "github/callback";
  const pending = await start("github");
  await update({ github: { callback_url: "https://other.example/api/auth/github/callback" } });
  expect((await pending.run()).status).toBe(400);
  await update({ github: { callback_url: "" } });
  expect((await request(auth + "providers")).json.github.enabled).toBe(false);
  expect((await request(auth + "github/start")).status).toBe(503);
  await update({ github: { callback_url, enabled: false } });
  expect((await request(auth + "github/start")).status).toBe(503);
  await update({ github: { enabled: true } });
  const code = await complete("github");
  const id = db.get<{ user_id: string }>("SELECT user_id FROM user_identities WHERE provider = 'github' AND provider_sub = ?1", String(githubId))!.user_id;
  expect((await request("/api/admin/users/" + id + "/status", { status: "disabled" })).status).toBe(200);
  expect((await exchange(code)).status).toBe(401);
});

test("unreadable credentials produce a fixed audit reason without disclosing callback data", async () => {
  const original = db.get<{ config: string }>("SELECT config FROM hub_auth_settings")!.config;
  const config = JSON.parse(original);
  config.github.sealed.tag = randomBytes(16).toString("base64");
  try {
    db.run("UPDATE hub_auth_settings SET config = ?1", [JSON.stringify(config)]);
    const flow = await start("github");
    expect((await flow.run()).status).toBe(503);
    const audit = JSON.stringify(db.all("SELECT * FROM audit_log WHERE action = 'github_callback_failed'"));
    expect(audit.includes("oauth_reconfiguration_required")).toBe(true);
    for (const v of [flow.state, upstreamCode, config.github.sealed.tag]) expect(audit.includes(v)).toBe(false);
  } finally { db.run("UPDATE hub_auth_settings SET config = ?1", [original]); }
});

test("inactive Lark drafts stay private", async () => {
  await update({ feishu: { enabled: false, domain: "lark" } });
  try {
    const cap = (await request(auth + "providers")).json.feishu;
    expect(cap).toEqual({ enabled: false, domain: "feishu", authorize_path: "/api/auth/feishu/start" });
  } finally { await update({ feishu: { enabled: true, domain } }); }
});

test("provider rotation and spoofed forwarded headers cannot bypass either budget", async () => {
  const old = process.env.COMMHUB_TRUSTED_PROXY_IPS;
  delete process.env.COMMHUB_TRUSTED_PROXY_IPS;
  const marker = synthetic();
  try {
    for (const kind of ["start", "callback"]) {
      for (let i = 0; i < 32; i++) {
        const provider = i % 2 ? "github" : "feishu";
        const url = base + auth + provider + "/" + kind + "?state=" + marker + "&code=" + marker;
        const res = await fetch(url, { redirect: "manual", headers: { "X-Forwarded-For": "192.0.2." + i, "X-Real-IP": "192.0.2." + i } });
        expect(res.status).toBe(i < 30 ? kind === "start" ? 302 : 400 : 429);
        if (i >= 30) {
          expect(res.headers.get("cache-control")).toBe("private, no-store");
          expect((await res.json() as any).error).toBe("rate_limited");
        }
      }
    }
    const audit = JSON.stringify(db.all("SELECT * FROM audit_log WHERE action LIKE '%callback_failed'"));
    for (const value of [marker, email, access, secret, openId]) expect(audit.includes(value)).toBe(false);
    for (const reason of ["invalid_or_expired_state", "rate_limited", "feishu_callback_failed", "github_callback_failed"])
      expect(audit.includes(reason)).toBe(true);
    process.env.COMMHUB_TRUSTED_PROXY_IPS = "127.0.0.1";
    const forwarded = await fetch(base + auth + "github/start", { redirect: "manual", headers: { "X-Forwarded-For": "192.0.2.10" } });
    expect(forwarded.status).toBe(302);
  } finally {
    if (old === undefined) delete process.env.COMMHUB_TRUSTED_PROXY_IPS; else process.env.COMMHUB_TRUSTED_PROXY_IPS = old;
  }
});
