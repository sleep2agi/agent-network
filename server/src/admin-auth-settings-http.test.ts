import { beforeEach, setSystemTime, beforeAll, afterAll, test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { createNetwork, register, resolveToken, issueUserToken } from "./auth.js";
import { db } from "./db.js";
import { bindUserIdentity } from "./auth-identities.js";
import { decryptSecret, _resetVaultKeyForTest } from "./vault.js";

const settings = "/api/admin/auth-settings", users = "/api/admin/users";
const password = "Synthetic-only-60!", username = "approval_user";
const login = (pw = password) => call("/api/auth/login", { username, password: pw }, "");
const me = (token: string) => call("/api/auth/me", undefined, token);
let hub: any, admin: string, adminId: string, node: string, member: string;
const previous = { mode: process.env.COMMHUB_REGISTRATION, key: process.env.ANET_HUB_SECRET_VAULT_KEY };

async function call(path: string, body?: unknown, token = admin) {
  const res = await fetch(`http://127.0.0.1:${hub.port}${path}`, {
    method: body === undefined ? "GET" : path === settings ? "PUT" : "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() as any };
}

beforeAll(async () => {
  delete process.env.COMMHUB_REGISTRATION;
  delete process.env.ANET_HUB_SECRET_VAULT_KEY;
  _resetVaultKeyForTest();
  const first = register("auth60admin", password);
  admin = first.token!;
  adminId = first.user!.user_id;
  node = first.network_token!;
  member = register("auth60member", password).token!;
  hub = (await import("./server.js")).bootServer({ hostname: "127.0.0.1", port: 0 });
}, 30000);

// Keep each HTTP case in its own real limiter window.
beforeEach(() => setSystemTime(new Date(Date.now() + 61_000)));

afterAll(() => {
  setSystemTime();
  hub?.stop(true);
  _resetVaultKeyForTest();
  if (previous.key === undefined) delete process.env.ANET_HUB_SECRET_VAULT_KEY;
  else process.env.ANET_HUB_SECRET_VAULT_KEY = previous.key;
  if (previous.mode === undefined) delete process.env.COMMHUB_REGISTRATION;
  else process.env.COMMHUB_REGISTRATION = previous.mode;
});

test("only a human Hub admin may govern accounts or credentials", async () => {
  for (const token of [member, node, ""]) {
    const expected = token ? 403 : 401;
    for (const path of [settings, users]) expect((await call(path, undefined, token)).status).toBe(expected);
    expect((await call(settings, { registration_mode: "closed" }, token)).status).toBe(expected);
    for (const action of ["status", "reset-password", "revoke-sessions"])
      expect((await call(users + "/" + adminId + "/" + action, {}, token)).status).toBe(expected);
  }
  const disable = () => call(users + "/" + adminId + "/status", { status: "disabled" });
  expect((await disable()).data.error).toBe("last_active_admin");
  const second = register("secondadmin", password).user!.user_id;
  db.run("UPDATE users SET role = 'admin' WHERE user_id = ?1", [second]);
  expect((await disable()).data.error).toBe("cannot_disable_self");
  expect((await call(users + "/" + second + "/status", { status: "disabled" })).status).toBe(200);
  expect((await disable()).data.error).toBe("last_active_admin");
  expect((await call(users + "/missing/status", { status: "active" })).status).toBe(404);
});

test("vault required, partial updates preserve ciphertext, discovery remains disabled until PR2", async () => {
  const a = randomBytes(24).toString("hex"), b = randomBytes(24).toString("hex");
  const github = { enabled: true, client_id: "gh", client_secret: a, callback_url: "http://localhost:8080/cb" };
  const feishu = { enabled: true, app_id: "fs", app_secret: b, domain: "lark", callback_url: "https://example.org/cb" };
  expect((await call(settings, { github })).status).toBe(503);
  process.env.ANET_HUB_SECRET_VAULT_KEY = randomBytes(32).toString("hex");
  for (const bad of [{ registration_mode: "invalid" }, { github: { enabled: true, client_id: "gh" } },
    { feishu: { enabled: true, app_secret: b } }, { feishu: { domain: "invalid" } },
    ...["http://localhost.evil", "http://localhost@evil", "file:///tmp", "https://a\nb", "https://a/%0d", "https://"].map(callback_url => ({ github: { callback_url } }))])
    expect((await call(settings, bad)).status).toBe(400);
  const saved = await call(settings, { github, feishu });
  expect(saved.status).toBe(200);
  expect(saved.data.github.has_client_secret).toBe(true);
  expect(saved.data.feishu.has_app_secret).toBe(true);
  const raw = () => db.get<{ config: string }>("SELECT config FROM hub_auth_settings")!.config;
  const before = raw();
  expect((await call(settings, { github: { client_secret: "" }, feishu: {} })).status).toBe(200);
  expect(raw() === before).toBe(true);
  const discovery = (await call("/api/auth/providers", undefined, "")).data;
  expect(discovery.github.enabled || discovery.feishu.enabled).toBe(false);
  const outputs = JSON.stringify([saved, await call(settings), discovery, raw(), db.all("SELECT * FROM audit_log")]);
  for (const [name, secret] of [["github", a], ["feishu", b]]) {
    expect(outputs.includes(secret)).toBe(false);
    const { ciphertext, tag, iv } = JSON.parse(raw())[name].sealed;
    expect(decryptSecret({ ciphertext: Buffer.from(ciphertext, "base64"), tag: Buffer.from(tag, "base64"),
      iv: Buffer.from(iv, "base64") }) === secret).toBe(true);
  }
  expect((await call(settings, { github: { clear_secret: true } })).status).toBe(400);
  const clear = { enabled: false, clear_secret: true };
  const result = await call(settings, { github: clear, feishu: clear });
  expect(result.data.github.has_client_secret).toBe(false);
  expect(result.data.feishu.has_app_secret).toBe(false);
  expect(raw().includes("sealed")).toBe(false);
});

test("approval gates token issuance, login and existing sessions, even after reactivation", async () => {
  const signup = () => call("/api/auth/register", { username, password }, "");
  const mode = (registration_mode: string) => call(settings, { registration_mode });
  await mode("closed");
  expect((await signup()).status).toBe(403);
  process.env.COMMHUB_REGISTRATION = "closed";
  expect((await mode("open")).data.registration_mode).toBe("closed");
  expect((await signup()).status).toBe(403);
  delete process.env.COMMHUB_REGISTRATION;
  await mode("approval");
  expect((await call("/api/auth/providers")).data.registration_mode).toBe("approval");
  const { data } = await signup();
  expect(Object.keys(data).sort()).toEqual(["ok", "pending_approval", "user"]);
  expect(data.ok && data.pending_approval).toBe(true);
  const id = data.user.user_id, path = users + "/" + id;
  expect(db.get("SELECT 1 FROM api_tokens WHERE user_id = ?1", id)).toBeFalsy();
  expect((await login()).data.error).toBe("account_pending_approval");
  const stale = issueUserToken(id, "synthetic").token;
  expect(resolveToken(stale) === null).toBe(true);
  const status = (status: string) => call(path + "/status", { status });
  expect((await status("pending")).status).toBe(400);
  expect((await status("active")).status).toBe(200);
  expect((await me(stale)).status).toBe(401);
  const other = (await login()).data.token;
  const session = (await login()).data.token;
  expect((await me(session)).status).toBe(200);
  bindUserIdentity(db, { userId: id, provider: "google", providerSub: "private-subject" });
  const account = (await call(users)).data.users.find((u: any) => u.user_id === id);
  expect(account.status).toBe("active");
  expect(account.active_sessions).toBe(2);
  expect(account.identities).toEqual([{ provider: "google" }]);
  expect((await call(path + "/revoke-sessions", {})).data.revoked).toBe(2);
  for (const t of [session, other]) expect((await me(t)).status).toBe(401);
  const old = (await login()).data.token;
  const reset = (new_password: string) => call(path + "/reset-password", { new_password });
  for (const weak of ["short", "password"]) expect((await reset(weak)).status).toBe(400);
  const next = randomBytes(24).toString("hex");
  expect((await reset(next)).status).toBe(200);
  expect((await me(old)).status).toBe(401);
  expect((await login()).status).toBe(401);
  const fresh = (await login(next)).data.token;
  expect((await me(fresh)).status).toBe(200);
  const net = db.get<{ network_id: string }>("SELECT network_id FROM networks WHERE owner_id = ?1", id)!;
  const ntok = (await import("./auth.js")).createToken(id, "synthetic-node", net.network_id).token!;
  expect(!!resolveToken(ntok)).toBe(true);
  await status("disabled");
  expect(!!resolveToken(ntok)).toBe(false);
  expect((await me(fresh)).status).toBe(401);
  expect((await login(next)).data.error).toBe("account_disabled");
  await status("active");
  expect(!!resolveToken(ntok)).toBe(false);
  expect((await me(fresh)).status).toBe(401);
  expect((await login(next)).status).toBe(200);
  const audit = JSON.stringify(db.all("SELECT * FROM audit_log"));
  expect(audit.includes(next)).toBe(false);
  for (const action of ["admin_reset_password", "admin_status", "admin_revoke_sessions", "admin_auth_settings"])
    expect(audit.includes(action)).toBe(true);
  await mode("open");
});

test("admin auth shares a per-IP limit across endpoints", async () => {
  for (let i = 0; i < 30; i++) expect((await call(settings)).status).toBe(200);
  expect((await call(users + "/" + adminId + "/status", { status: "active" })).status).toBe(429);
});

test("missing or malformed settings fail closed", async () => {
  const config = db.get<{ config: string }>("SELECT config FROM hub_auth_settings")!.config;
  try {
    db.run("DELETE FROM hub_auth_settings");
    expect((await call("/api/auth/providers")).data.registration_mode).toBe("closed");
    db.run("INSERT INTO hub_auth_settings (id, config) VALUES (1, 'invalid')");
    expect((await call("/api/auth/register", { username: "broken60", password }, "")).data.error).toBe("registration_closed");
  } finally {
    db.run("DELETE FROM hub_auth_settings");
    db.run("INSERT INTO hub_auth_settings (id, config) VALUES (1, ?1)", [config]);
  }
});

for (const action of ["revoke-sessions", "status", "reset-password"]) {
  test(action + " ends active HTTP streams across networks and rejects reconnect", async () => {
    const name = "stream_" + action;
    const account = register(name, password);
    const id = account.user!.user_id;
    const other = createNetwork(id, name + "_other").network_id!;
    const paths = ["/events/users/me?network_id=" + account.network_id,
      "/events/network/" + account.network_id, "/events/network/" + other,
      "/events/" + name + "?network_id=" + account.network_id];
    const abort = new AbortController();
    const connect = (path: string) => fetch(`http://127.0.0.1:${hub.port}${path}`, {
      headers: { Authorization: "Bearer " + account.token }, signal: abort.signal,
    });
    try {
      const readers = await Promise.all(paths.map(async path => {
        const res = await connect(path);
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        expect((await reader.read()).done).toBe(false);
        return reader;
      }));
      // An already-open observer must be found even if its membership row disappeared.
      db.run("DELETE FROM network_members WHERE network_id = ?1 AND user_id = ?2", [other, id]);
      const body = action === "status" ? { status: "disabled" } : action === "reset-password" ? { new_password: password + "2" } : {};
      expect((await call(users + "/" + id + "/" + action, body)).status).toBe(200);
      const timer = setTimeout(() => abort.abort(), 2000);
      try {
        await Promise.all(readers.map(async reader => {
          while (!(await reader.read()).done) { /* drain any queued presence events */ }
        }));
      } finally { clearTimeout(timer); }
      expect(abort.signal.aborted).toBe(false);
      for (const path of paths) expect((await connect(path)).status).toBe(401);
    } finally { abort.abort(); }
  });
}
