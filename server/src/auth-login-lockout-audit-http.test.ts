// #6663 — HTTP regression tests for /api/auth/login:
// 1. (username, clientIP) lockout isolation prevents cross-IP DoS against admin.
// 2. audit_log.ip is populated (non-NULL) for login_failed, login_locked, login, and login_rate_limited.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-login-guard-6663-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");

const AUTH_LOGIN = "/api/auth/login";

let hub: ReturnType<typeof Bun.serve>;
let base = "";
let username = "";
const PASSWORD = "LoginGuard-Strong-6663!";

async function postLogin(user: string, password: string, clientIp: string) {
  const res = await fetch(`${base}${AUTH_LOGIN}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": clientIp,
    },
    body: JSON.stringify({ username: user, password }),
  });
  const body = await res.json() as any;
  return { status: res.status, body };
}

beforeAll(async () => {
  const { register } = await import("./auth.js");
  const { sharedLoginFailureLockout, sharedLoginIpRateLimiter } = await import("./auth_login_guard.js");
  sharedLoginFailureLockout.reset();
  sharedLoginIpRateLimiter.reset();

  username = `admin_guard_${Date.now()}`;
  const reg = register(username, PASSWORD);
  expect(reg.ok).toBe(true);

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
});

afterAll(() => {
  hub?.stop(true);
  try { rmSync(PRIVATE_DB_DIR, { recursive: true, force: true }); } catch {}
});

describe("#6663 /api/auth/login IP-scoped lockout & audit_log.ip", () => {
  test("IP A hitting 5 failures locks IP A without blocking IP B, and populates audit_log.ip across all 4 login actions", async () => {
    const { db } = await import("./db.js");
    const ipAttacker = "203.0.113.10";
    const ipLegit = "198.51.100.20";
    const ipFlood = "198.51.100.99";

    // 1. Attacker IP A triggers 5 consecutive wrong-password failures
    for (let i = 0; i < 5; i++) {
      const r = await postLogin(username, "WrongPass-000!", ipAttacker);
      expect(r.status).toBe(401);
    }

    // 6th attempt from attacker IP A is rejected 429 login_locked
    const lockedAttempt = await postLogin(username, PASSWORD, ipAttacker);
    expect(lockedAttempt.status).toBe(429);
    expect(lockedAttempt.body.error).toBe("login_locked");

    // 2. Legit user from IP B can still log in cleanly (no cross-IP DoS)
    const legitLogin = await postLogin(username, PASSWORD, ipLegit);
    expect(legitLogin.status).toBe(200);
    expect(legitLogin.body.ok).toBe(true);

    // Attacker IP A remains locked even after legit IP B succeeded
    const stillLocked = await postLogin(username, PASSWORD, ipAttacker);
    expect(stillLocked.status).toBe(429);
    expect(stillLocked.body.error).toBe("login_locked");

    // 3. Separate IP exceeding 10/min triggers 429 rate_limited and writes login_rate_limited with audit_log.ip
    for (let i = 0; i < 10; i++) {
      await postLogin(`flood_user_${i}`, "WrongPass-000!", ipFlood);
    }
    const rateLimited = await postLogin("flood_user_11", "WrongPass-000!", ipFlood);
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body.error).toBe("rate_limited");

    // 4. Verify audit_log.ip is non-NULL and accurate for all 4 login audit actions
    const failedRow = db.get<{ action: string; ip: string | null }>(
      "SELECT action, ip FROM audit_log WHERE action = 'login_failed' AND username = ?1 ORDER BY id DESC LIMIT 1",
      username,
    );
    expect(failedRow).toEqual({ action: "login_failed", ip: ipAttacker });

    const lockedRow = db.get<{ action: string; ip: string | null }>(
      "SELECT action, ip FROM audit_log WHERE action = 'login_locked' AND username = ?1 ORDER BY id DESC LIMIT 1",
      username,
    );
    expect(lockedRow).toEqual({ action: "login_locked", ip: ipAttacker });

    const okRow = db.get<{ action: string; ip: string | null }>(
      "SELECT action, ip FROM audit_log WHERE action = 'login' AND username = ?1 ORDER BY id DESC LIMIT 1",
      username,
    );
    expect(okRow).toEqual({ action: "login", ip: ipLegit });

    const rlRow = db.get<{ action: string; ip: string | null; detail: string | null }>(
      "SELECT action, ip, detail FROM audit_log WHERE action = 'login_rate_limited' AND detail = ?1 ORDER BY id DESC LIMIT 1",
      ipFlood,
    );
    expect(rlRow).toEqual({ action: "login_rate_limited", ip: ipFlood, detail: ipFlood });
  });
});
