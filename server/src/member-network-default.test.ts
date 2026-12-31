import "./require-explicit-test-db";
import { expect, test } from "bun:test";
import { db } from "./db.js";
import {
  addNetworkMember, adminCreateUser, createNetwork, getUserAllNetworks, login,
  preferredNetworkId, register, removeNetworkMember, resolveToken,
} from "./auth.js";

const password = crypto.randomUUID();

test("bootstrap and standalone registration keep their owner network and tokens", () => {
  const first = register("bootstrap12", password);
  expect(first.user?.role).toBe("admin");
  expect(resolveToken(first.network_token!)?.networkId).toBe(first.network_id);
  const solo = register("solo12", password);
  expect(solo.user?.role).toBe("user");
  expect(getUserAllNetworks(solo.user!.user_id).map(n => [n.network_id, n.member_role])).toEqual([[solo.network_id, "owner"]]);
  expect(login("solo12", password).network_id).toBe(solo.network_id);
});

test("provisioning into a team is atomic and gives the creator no credentials", () => {
  const owner = register("manager12", password);
  const network_id = owner.network_id!;
  const actor = { userId: owner.user!.user_id, isHubAdmin: false };
  const created = adminCreateUser({ username: "direct12", password, network_id }, actor);
  if (!created.ok) throw Error(created.error);
  expect(created.network_id).toBe(network_id);
  expect(created.membership).toEqual({ network_id, role: "member", agent_access: "granted" });
  expect(db.get("SELECT 1 FROM api_tokens WHERE user_id = ?1", created.user.user_id)).toBeNull();
  expect(db.get("SELECT 1 FROM networks WHERE owner_id = ?1", created.user.user_id)).toBeNull();
  expect(adminCreateUser({ username: "denied12", password, network_id }, {
    userId: created.user.user_id, isHubAdmin: false,
  })).toEqual({ ok: false, error: "owner/admin required", status: 403 });
  expect(db.get("SELECT 1 FROM users WHERE username = 'denied12'")).toBeNull();
});

test("a team outranks the starter only while membership exists; manual owner networks retain priority", () => {
  const user = register("returning12", password);
  const uid = user.user!.user_id;
  const team = register("team12", password).network_id!;
  expect(addNetworkMember(team, uid, "admin").ok).toBe(true);
  expect(preferredNetworkId(db, uid)).toBe(team);
  expect(getUserAllNetworks(uid).map(n => n.network_id)).toEqual([team, user.network_id]);
  expect(resolveToken(user.network_token!)?.networkId).toBe(user.network_id);
  expect(removeNetworkMember(team, uid).ok).toBe(true);
  expect(preferredNetworkId(db, uid)).toBe(user.network_id);
  const manual = createNetwork(uid, "explicit12");
  if (!manual.ok || !("network_id" in manual)) throw Error("could not create explicit network");
  expect(addNetworkMember(team, uid, "member").ok).toBe(true);
  expect(preferredNetworkId(db, uid)).toBe(manual.network_id);
});

test("a starter with another member or an attached node keeps owner priority", () => {
  const owner = register("active12", password);
  const peer = register("peer12", password);
  const uid = owner.user!.user_id;
  const own = owner.network_id!;
  const team = peer.network_id!;
  expect(addNetworkMember(team, uid, "member").ok).toBe(true);
  expect(preferredNetworkId(db, uid)).toBe(team);
  expect(addNetworkMember(own, peer.user!.user_id, "member").ok).toBe(true);
  expect(preferredNetworkId(db, uid)).toBe(own);
  expect(removeNetworkMember(own, peer.user!.user_id).ok).toBe(true);
  expect(preferredNetworkId(db, uid)).toBe(team);
  db.run(
    "INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, updated_at) VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'))",
    ["node_active12", "active_node12", own, uid],
  );
  expect(preferredNetworkId(db, uid)).toBe(own);
});

test("same-second owner networks keep the original signup network as the quota default", () => {
  const user = register("quota12", password);
  const uid = user.user!.user_id;
  const second = "net_000000000000";
  db.run("INSERT INTO networks (network_id, network_name, owner_id) VALUES (?1, 'second', ?2)", [second, uid]);
  db.run("INSERT INTO network_members (network_id, user_id, role) VALUES (?1, ?2, 'owner')", [second, uid]);
  db.run("UPDATE networks SET created_at = '2026-01-01 00:00:00' WHERE owner_id = ?1", [uid]);
  db.run("UPDATE network_members SET joined_at = '2026-01-01 00:00:00' WHERE user_id = ?1", [uid]);
  expect(getUserAllNetworks(uid).map(n => n.network_id)).toEqual([user.network_id, second]);
  expect(preferredNetworkId(db, uid)).toBe(user.network_id);
});
