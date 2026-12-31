import "./require-explicit-test-db";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { register } from "./auth.js";
import { db } from "./db.js";

const password = crypto.randomUUID();
let hub: ReturnType<typeof Bun.serve>;
let owner: string;
let team: string;

beforeAll(async () => {
  const first = register("httpOwner12", password);
  owner = first.token!;
  team = first.network_id!;
  const { bootServer } = await import("./server.js");
  hub = bootServer({ hostname: "127.0.0.1", port: 0 });
});
afterAll(() => hub.stop(true));

async function api(path: string, token?: string, body?: object) {
  const response = await fetch(`http://127.0.0.1:${hub.port}/api/${path}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  expect(response.status).toBe(200);
  return await response.json() as any;
}

for (const role of ["admin", "member"]) {
  test(`direct ${role} creation lands on the shared network and no personal network`, async () => {
    const username = "direct_http_" + role;
    const result = await api("admin/users", owner, { username, password, network_id: team, role });
    const uid = result.user.user_id;
    expect(result).toEqual({
      ok: true, user: { username, user_id: uid, display_name: username, role: "user", email: null },
      personal_network_id: null, membership: { network_id: team, role, agent_access: "granted" },
    });
    expect(db.get("SELECT 1 FROM networks WHERE owner_id = ?1", uid)).toBeNull();
    const login = await api("auth/login", undefined, { username, password });
    expect(login.network_id).toBe(team);
    const me = await api("auth/me", login.token);
    expect(me.credential).toEqual({ kind: "user" });
    expect(me.current_network).toBe(team);
    expect(me.default_network_id).toBe(team);
    expect(me.networks.map((n: any) => [n.network_id, n.member_role, n.agent_access]))
      .toEqual([[team, role, role === "admin" ? "all" : "granted"]]);
  });
}

test("standalone admin provisioning keeps a personal network; direct add preserves it and selects the team", async () => {
  const username = "existing_http12";
  const created = await api("admin/users", owner, { username, password });
  expect(created.membership).toBeNull();
  expect(created.personal_network_id).toMatch(/^net_/);
  const uid = created.user.user_id;
  expect(await api(`networks/${team}/members`, owner, { user_id: uid, role: "admin" })).toEqual({ ok: true });
  const login = await api("auth/login", undefined, { username, password });
  expect(login.network_id).toBe(team);
  const me = await api("auth/me", login.token);
  expect(me.current_network).toBe(team);
  expect(me.default_network_id).toBe(team);
  expect(me.networks.map((n: any) => n.network_id)).toEqual([team, created.personal_network_id]);
  const other = await api("networks", owner, { name: "second-team" });
  await api(`networks/${other.network_id}/members`, owner, { user_id: uid });
  const multi = await api("auth/me", login.token);
  expect(multi.current_network).toBeNull();
  expect(multi.default_network_id).toBe(multi.networks[0].network_id);
  expect(multi.networks.at(-1).network_id).toBe(created.personal_network_id);
});

test("invite join changes the user landing but never rebinds a network token", async () => {
  const user = register("invite_http12", password);
  const invite = await api(`networks/${team}/invite`, owner, { role: "member" });
  const joined = await api("networks/join", user.token, { invite_code: invite.invite_code });
  expect(joined).toEqual({ ok: true, network_id: team, role: "member" });
  const me = await api("auth/me", user.token);
  expect(me.networks.map((n: any) => n.network_id)).toEqual([team, user.network_id]);
  expect(me.current_network).toBe(team);
  expect(me.default_network_id).toBe(team);
  const node = await api("auth/me", user.network_token);
  expect(node.networks.map((n: any) => n.network_id)).toEqual([user.network_id]);
  expect(node.current_network).toBe(user.network_id);
  expect(node.default_network_id).toBe(user.network_id);
});
