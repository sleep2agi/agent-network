// #6930 (parent #6927 / #6925 Track 2 PR 1) — Cloud Hub onboarding discovery, bounded 5/h+15/d
// registration rate limiting, optional Turnstile hook, first-user non-admin lockdown, and /api/auth/me default_network_id.
import "./require-explicit-test-db";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createNetworkTokenForNode } from "./auth.js";
import { db } from "./db.js";
import {
  CloudRegisterRateLimiter,
  isCloudMode,
  resetCloudRegisterRateLimiterForTest,
  setCloudTurnstileVerifierForTest,
} from "./cloud-onboarding.js";

const STRONG_PW = "CloudUserPassw0rd!9";
let hub: ReturnType<typeof Bun.serve> | null = null;
let BASE = "";

function wipeUsersAndNetworks(): void {
  for (const tbl of ["api_tokens", "network_members", "networks", "users"]) {
    db.run(`DELETE FROM ${tbl}`);
  }
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

beforeAll(async () => {
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub!.port}`;
});

afterEach(() => {
  delete process.env.COMMHUB_CLOUD_MODE;
  delete process.env.COMMHUB_REGISTRATION;
  delete process.env.COMMHUB_TURNSTILE_SECRET;
  delete process.env.COMMHUB_PLAN_UPSELL_URL;
  delete process.env.COMMHUB_CLOUD_REGISTER_PER_HOUR;
  delete process.env.COMMHUB_CLOUD_REGISTER_PER_DAY;
  resetCloudRegisterRateLimiterForTest();
  setCloudTurnstileVerifierForTest(null);
});

afterAll(() => {
  setCloudTurnstileVerifierForTest(null);
  resetCloudRegisterRateLimiterForTest();
  hub?.stop(true);
});

describe("#6930 GET /api/hub/capabilities & default-off open-source compatibility", () => {
  test("public capabilities reflects cloud_mode, self_register, turnstile_required, and plan_upsell_url", async () => {
    delete process.env.COMMHUB_CLOUD_MODE;
    expect(isCloudMode()).toBe(false);

    const rOff = await fetch(`${BASE}/api/hub/capabilities`);
    expect(rOff.status).toBe(200);
    expect(rOff.headers.get("cache-control")).toBe("no-store");
    expect(await rOff.json()).toEqual({
      ok: true,
      cloud_mode: false,
      self_register: true,
      turnstile_required: false,
      plan_upsell_url: null,
    });

    process.env.COMMHUB_CLOUD_MODE = "1";
    process.env.COMMHUB_TURNSTILE_SECRET = "ts_secret_test_only";
    process.env.COMMHUB_PLAN_UPSELL_URL = "https://anet.sh/pricing";
    const rOn = await fetch(`${BASE}/api/hub/capabilities`);
    expect(rOn.status).toBe(200);
    expect(await rOn.json()).toEqual({
      ok: true,
      cloud_mode: true,
      self_register: true,
      turnstile_required: true,
      plan_upsell_url: "https://anet.sh/pricing",
    });

    process.env.COMMHUB_REGISTRATION = "closed";
    const rClosed = await fetch(`${BASE}/api/hub/capabilities`);
    expect(((await rClosed.json()) as any).self_register).toBe(false);
  });

  test("default-off (COMMHUB_CLOUD_MODE=0) preserves first-user auto-admin & open-source behavior", async () => {
    wipeUsersAndNetworks();
    delete process.env.COMMHUB_CLOUD_MODE;

    const r1 = await postJson("/api/auth/register", { username: "oss_first", password: "anethub" });
    expect(r1.status).toBe(200);
    expect(r1.json.ok).toBe(true);
    expect(r1.json.user.role).toBe("admin");
    expect(typeof r1.json.network_id).toBe("string");

    // GET /api/auth/me includes backward-compatible default_network_id
    const me = await fetch(`${BASE}/api/auth/me`, {
      headers: { Authorization: `Bearer ${r1.json.token}` },
    });
    expect(me.status).toBe(200);
    const meJson: any = await me.json();
    expect(meJson.ok).toBe(true);
    expect(meJson.default_network_id).toBe(r1.json.network_id);
    expect(meJson.user.user_id).toBe(r1.json.user.user_id);

    // Node token /api/auth/me returns its bound network as default_network_id
    const ntok = createNetworkTokenForNode(r1.json.user.user_id, r1.json.network_id, "oss-node", "node_oss_1").token!;
    const meNode = await fetch(`${BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${ntok}` } });
    expect(meNode.status).toBe(200);
    expect(((await meNode.json()) as any).default_network_id).toBe(r1.json.network_id);
  });
});

describe("#6930 cloud mode first-user lockdown, rate limit 5/h+15/d, and Turnstile hook", () => {
  test("cloud mode disables first-user auto-admin, enforces strong password, and blocks /api/admin/users", async () => {
    wipeUsersAndNetworks();
    process.env.COMMHUB_CLOUD_MODE = "1";

    // Weak 4-char password rejected even for first user on empty DB
    const weak = await postJson("/api/auth/register", { username: "cloud_first", password: "weak" });
    expect(weak.status).toBe(400);
    expect(weak.json.ok).toBe(false);
    expect(weak.json.error).toBe("weak_password");

    // Strong password succeeds, role is strictly 'user' (never instance 'admin'), owns private network
    const first = await postJson("/api/auth/register", { username: "cloud_first", password: STRONG_PW });
    expect(first.status).toBe(200);
    expect(first.json.ok).toBe(true);
    expect(first.json.user.role).toBe("user");
    expect(typeof first.json.network_id).toBe("string");

    // Cannot access global /api/admin/users
    const adm = await fetch(`${BASE}/api/admin/users`, {
      headers: { Authorization: `Bearer ${first.json.token}` },
    });
    expect(adm.status).toBe(403);

    // Duplicate username normalized to contract code 'username_taken'
    const dup = await postJson("/api/auth/register", { username: "cloud_first", password: STRONG_PW });
    expect(dup.status).toBe(400);
    expect(dup.json.error).toBe("username_taken");

    // /api/auth/me returns default_network_id
    const me = await fetch(`${BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${first.json.token}` } });
    expect(me.status).toBe(200);
    const meJson: any = await me.json();
    expect(meJson.default_network_id).toBe(first.json.network_id);
    expect(meJson.networks[0].member_role).toBe("owner");
  });

  test("cloud mode enforces 5/hour/IP over HTTP with 429 rate_limited + retry_after_ms", async () => {
    wipeUsersAndNetworks();
    process.env.COMMHUB_CLOUD_MODE = "1";

    for (let i = 0; i < 5; i++) {
      const r = await postJson("/api/auth/register", { username: `cloud_rl_${i}`, password: STRONG_PW });
      expect(r.status).toBe(200);
    }

    const sixth = await postJson("/api/auth/register", { username: "cloud_rl_5", password: STRONG_PW });
    expect(sixth.status).toBe(429);
    expect(sixth.json.ok).toBe(false);
    expect(sixth.json.error).toBe("rate_limited");
    expect(typeof sixth.json.retry_after_ms).toBe("number");
    expect(sixth.json.retry_after_ms).toBeGreaterThan(0);
    expect(Number(sixth.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  test("CloudRegisterRateLimiter enforces 5/h, 15/d, and bounded Map cap (anti-OOM)", () => {
    const limiter = new CloudRegisterRateLimiter(3);
    const t0 = Date.parse("2026-12-28T00:00:00.000Z");
    const H = 60 * 60 * 1000;

    // 5 hits in hour 0 -> 6th blocked by hour window
    for (let i = 0; i < 5; i++) expect(limiter.check("203.0.113.10", { nowMs: t0 + i * 1000 }).allowed).toBe(true);
    const hBlock = limiter.check("203.0.113.10", { nowMs: t0 + 10_000 });
    expect(hBlock.allowed).toBe(false);
    if (!hBlock.allowed) {
      expect(hBlock.window).toBe("hour");
      expect(hBlock.retryAfterMs).toBeGreaterThan(0);
    }

    // 5 more in hour 2 + 5 more in hour 4 = 15 total in 24h -> 16th in hour 6 blocked by day window
    for (let i = 0; i < 5; i++) expect(limiter.check("203.0.113.10", { nowMs: t0 + 2 * H + i * 1000 }).allowed).toBe(true);
    for (let i = 0; i < 5; i++) expect(limiter.check("203.0.113.10", { nowMs: t0 + 4 * H + i * 1000 }).allowed).toBe(true);
    const dBlock = limiter.check("203.0.113.10", { nowMs: t0 + 6 * H });
    expect(dBlock.allowed).toBe(false);
    if (!dBlock.allowed) {
      expect(dBlock.window).toBe("day");
      expect(dBlock.retryAfterMs).toBeGreaterThan(0);
    }

    // After 24h elapses, day window rolls over
    expect(limiter.check("203.0.113.10", { nowMs: t0 + 25 * H }).allowed).toBe(true);

    // Bounded cap (maxEntries=3) evicts oldest and never grows unbounded
    limiter.check("203.0.113.11", { nowMs: t0 + 25 * H + 1 });
    limiter.check("203.0.113.12", { nowMs: t0 + 25 * H + 2 });
    limiter.check("203.0.113.13", { nowMs: t0 + 25 * H + 3 });
    limiter.check("203.0.113.14", { nowMs: t0 + 25 * H + 4 });
    expect(limiter.size).toBe(3);
  });

  test("optional Turnstile hook verifies token only when COMMHUB_TURNSTILE_SECRET is configured in cloud mode", async () => {
    wipeUsersAndNetworks();
    process.env.COMMHUB_CLOUD_MODE = "1";
    process.env.COMMHUB_TURNSTILE_SECRET = "ts_secret_never_leak_999";

    const calls: Array<{ token: string; remoteIp: string }> = [];
    setCloudTurnstileVerifierForTest(async ({ secret, token, remoteIp }) => {
      expect(secret).toBe("ts_secret_never_leak_999");
      calls.push({ token, remoteIp });
      return token === "valid-cf-token";
    });

    // Missing token -> 400 turnstile_required
    const miss = await postJson("/api/auth/register", { username: "ts_user_1", password: STRONG_PW });
    expect(miss.status).toBe(400);
    expect(miss.json.error).toBe("turnstile_required");
    expect(miss.text).not.toContain("ts_secret_never_leak_999");

    // Invalid token -> 403 turnstile_failed
    const bad = await postJson("/api/auth/register", { username: "ts_user_2", password: STRONG_PW, turnstile_token: "bad-tok" });
    expect(bad.status).toBe(403);
    expect(bad.json.error).toBe("turnstile_failed");

    // Valid token -> 200 ok
    const ok = await postJson("/api/auth/register", { username: "ts_user_3", password: STRONG_PW, turnstile_token: "valid-cf-token" });
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ok.json.user.role).toBe("user");
    expect(calls.length).toBe(2);
  });

  test("PG dual-stack dialect guard & zero query-token reads in cloud-onboarding.ts", () => {
    const src = readFileSync(join(import.meta.dir, "cloud-onboarding.ts"), "utf8");
    expect(src).not.toMatch(/\bjulianday\b|\bjson_extract\b|datetime\s*\(|\b_?rowid_?\b/i);
    expect(src).not.toMatch(/searchParams\.get\(\s*["']token["']\s*\)/);
  });
});
