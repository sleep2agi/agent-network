import { beforeAll, afterAll, expect, test } from "bun:test";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { validateHumanDisplayName } from "./member-display-name.js";
import { peopleDirectory } from "./requirements-people.js";
import { listGroupMembers } from "./department-groups.js";

test("validate before trimming, reject control characters and cap normalized names at 120", () => {
  for (const v of [undefined, true, 0, {}, [], "a\n", "\tb", "a\0b", "x\u0085", "\u202ey", "a".repeat(121)]) {
    expect(validateHumanDisplayName(v).ok).toBe(false);
  }
  for (const v of [null, "", "   "]) expect(validateHumanDisplayName(v)).toEqual({ ok: true, value: null });
  expect(validateHumanDisplayName(" " + "名".repeat(120) + " ")).toEqual({ ok: true, value: "名".repeat(120) });
});

function account(suffix: string) {
  const r = register("nick_" + suffix + Date.now(), "Test-Name-21!secure", undefined, "Global");
  if (!r.ok) throw Error("fixture user");
  return { id: r.user!.user_id, username: r.user!.username, token: r.token!, net: r.network_id! };
}
let owner: ReturnType<typeof account>, admin: typeof owner, member: typeof owner, outsider: typeof owner;
let hub: ReturnType<typeof import("./server.js").bootServer>;
let net: string, path: string, node: string;
beforeAll(async () => {
  owner = account("owner"); admin = account("admin"); member = account("member"); outsider = account("other");
  net = owner.net;
  expect(addNetworkMember(net, admin.id, "admin", owner.id).ok).toBe(true);
  expect(addNetworkMember(net, member.id, "member", owner.id).ok).toBe(true);
  path = "/api/networks/" + net + "/members";
  node = createNetworkTokenForNode(owner.id, net, "test-nick").token!;
  expect(Boolean(node)).toBe(true);
  hub = (await import("./server.js")).bootServer({ port: 0, hostname: "127.0.0.1" });
}, 30000);
afterAll(() => { hub?.stop(true); });

async function request(token: string, url: string, status: number, body?: unknown) {
  const res = await fetch("http://127.0.0.1:" + hub.port + url, {
    method: body === undefined ? "GET" : "PUT",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(status);
  return await res.json() as any;
}

test("ordinary users, outsiders and node credentials cannot rename others or escalate roles", async () => {
  for (const actor of [member.token, outsider.token, node]) {
    await request(actor, path + "/" + owner.id, 403, { display_name: "spoof" });
  }
  await request(node, "/api/auth/me", 403, { display_name: "spoof" });
  await request(owner.token, path + "/" + outsider.id, 404, { display_name: "bad" });
  await request(member.token, path + "/" + member.id, 400, { display_name: "bad", role: "admin" });
  await request(admin.token, path + "/" + member.id, 403, { role: "admin" });
  expect((await request(owner.token, path, 200)).members.find((m: any) => m.user_id === member.id).role).toBe("member");
});

test("owner, admin and self edit a network nickname without renaming another network or the account", async () => {
  const url = path + "/" + member.id;
  for (const [actor, name] of [[owner.token, "owner label"], [admin.token, "团队昵称"], [member.token, "my label"]]) {
    expect(await request(actor, url, 200, { display_name: "  " + name + "  " }))
      .toEqual({ ok: true, user_id: member.id, display_name: name });
    expect((await request(member.token, "/api/auth/me?network_id=" + net, 200)).user.display_name).toBe(name);
    expect((await request(owner.token, path, 200)).members.find((m: any) => m.user_id === member.id).display_name).toBe(name);
    const humans = await request(node, "/api/networks/" + net + "/humans", 200);
    expect(humans.humans.find((m: any) => m.user_id === member.id)).toEqual({
      user_id: member.id, username: member.username, display_name: name, avatar_url: null,
    });
    const people = await request(owner.token, "/api/requirements/people?network_id=" + net, 200);
    expect(people.people.find((m: any) => m.id === member.id)).toEqual({ id: member.id, kind: "user", networkId: net, name, display_name: name });
    expect(peopleDirectory(net, null, { q: name, limit: 10, offset: 0 }).people.map(p => p.user_id)).toEqual([member.id]);
  }
  db.run("INSERT INTO chat_group_members (group_id, user_id, network_id) VALUES (?1, ?2, ?3)", ["nick-test", member.id, net]);
  expect(listGroupMembers("nick-test")[0].display_name).toBe("my label");
  expect((await request(member.token, "/api/auth/me", 200)).user.display_name).toBe("Global");
  expect((await request(member.token, "/api/networks/" + member.net + "/members", 200)).members[0].display_name).toBe("Global");
  for (const bad of [123, "x\n", "a".repeat(121)]) await request(owner.token, url, 400, { display_name: bad });
  expect(listGroupMembers("nick-test")[0].display_name).toBe("my label");
  for (const v of ["", null]) {
    expect((await request(admin.token, url, 200, { display_name: v })).display_name).toBeNull();
    expect(listGroupMembers("nick-test")[0].display_name).toBe("");
    const people = await request(owner.token, "/api/requirements/people?network_id=" + net, 200);
    expect(people.people.find((m: any) => m.id === member.id)).toEqual({ id: member.id, kind: "user", networkId: net, name: member.username, display_name: "" });
  }
});

test("account update supports trim and clear, rejects invalid updates atomically", async () => {
  for (const v of ["  new name  ", null, ""]) {
    const updated = await request(outsider.token, "/api/auth/me", 200, { display_name: v });
    expect(updated.user.display_name).toBe(v?.trim() || null);
    await request(outsider.token, "/api/auth/me", 400, { display_name: "\n", email: "bad@example.test" });
    const profile = (await request(outsider.token, "/api/auth/me", 200)).user;
    expect(profile.display_name).toBe(v?.trim() || null);
    expect(profile.email).toBe(updated.user.email);
  }
});
