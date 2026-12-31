// #7053 — Personal Secrets Vault (`user_secrets`) & Private-Node Grants Phase 1 HTTP tests.
// Covers:
//   - `/health` capability `user_secrets_v1`;
//   - Personal secret CRUD (GET/PUT/DELETE), rotation, cascade revoke, zero plaintext leakage;
//   - AES-256-GCM AAD isolation (`user:${user_id}:net:${network_id}:key:${key}`);
//   - Hard private-node guardrail (`node_not_private_to_owner` on null / dept / other user / other node / wildcard);
//   - Non-owner node refusal (`node_owner_required`), node-token refusal (`user_token_required`);
//   - Strict user isolation (network owner/admin cannot view/write/grant another user's personal secrets,
//     but CAN emergency-revoke via `POST /api/networks/:netId/users/:userId/user-secrets/revoke-all`);
//   - All 3 mandatory auto-revocation hooks:
//       1) `PUT /api/nodes/:id/inbox-allowlist` widens node -> `revoked_reason='node_shared'`
//       2) `PUT /api/nodes/:id/owner` changes/clears owner -> `revoked_reason='owner_changed'`
//       3) `DELETE /api/networks/:netId/members/:userId` removes member -> `revoked_reason='member_removed'`
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-user-secrets-"));
process.env.COMMHUB_DB ||= join(DIR, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
process.env.ANET_HUB_SECRET_VAULT_KEY = "76".repeat(32);

const PW = "UserSecrets-Pass1!";
let hub: ReturnType<typeof Bun.serve>;
let base = "";
let net = "";
let otherNet = "";

let ownerToken = "", ownerId = "";
let adminToken = "", adminId = "";
let aliceToken = "", aliceId = "", aliceUsername = "";
let bobToken = "", bobId = "", bobUsername = "";
let removableToken = "", removableId = "", removableUsername = "";
let nodeToken = "";

const NODE_ALICE_PRIV = "n_7053_alice_priv";
const NODE_ALICE_SHARED = "n_7053_alice_shared";
const NODE_BOB_PRIV = "n_7053_bob_priv";
const NODE_REMOVABLE_PRIV = "n_7053_rem_priv";
const NODE_OWNER = "n_7053_owner";
const ALL_NODES = [NODE_ALICE_PRIV, NODE_ALICE_SHARED, NODE_BOB_PRIV, NODE_REMOVABLE_PRIV, NODE_OWNER];

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function api(method: string, path: string, token: string | null, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function drainPendingNodeSecrets() {
  const { pullNodeSecrets, ackNodeSecrets } = await import("./scoped-secrets.js");
  for (const nid of ALL_NODES) {
    const d = { ok: true as const, networkId: net, daemonNodeId: nid, daemonAlias: nid };
    const pulled = pullNodeSecrets(d) as any;
    if (pulled?.ok && Array.isArray(pulled.requests)) {
      for (const req of pulled.requests) ackNodeSecrets(d, req.request_id, null, true);
    }
  }
}

beforeAll(async () => {
  const { db } = await import("./db.js");
  await import("./node-permissions.js");
  const { register, addNetworkMember, createNetworkTokenForNode } = await import("./auth.js");
  const { _resetVaultKeyForTest } = await import("./vault.js");
  _resetVaultKeyForTest();

  const stamp = Date.now();
  const mk = (tag: string) => {
    const username = `u7053_${tag}_${stamp}`;
    const r = register(username, PW);
    expect(r.ok).toBe(true);
    return { token: r.token!, id: r.user!.user_id, net: r.network_id!, username };
  };

  const owner = mk("owner");
  ownerToken = owner.token; ownerId = owner.id; net = owner.net;

  const admin = mk("admin");
  adminToken = admin.token; adminId = admin.id;
  expect(addNetworkMember(net, adminId, "admin", ownerId).ok).toBe(true);

  const alice = mk("alice");
  aliceToken = alice.token; aliceId = alice.id; aliceUsername = alice.username; otherNet = alice.net;
  expect(addNetworkMember(net, aliceId, "member", ownerId).ok).toBe(true);

  const bob = mk("bob");
  bobToken = bob.token; bobId = bob.id; bobUsername = bob.username;
  expect(addNetworkMember(net, bobId, "member", ownerId).ok).toBe(true);

  const rem = mk("rem");
  removableToken = rem.token; removableId = rem.id; removableUsername = rem.username;
  expect(addNetworkMember(net, removableId, "member", ownerId).ok).toBe(true);

  db.run("INSERT INTO network_departments (network_id, department_id, name, sort) VALUES (?1,'d-eng','Engineering',0)", [net]);

  const seedNode = (id: string, ownerUid: string | null, inbox: string[] | null) => {
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, department_id, inbox_allowlist, lifecycle_state, config_snapshot)
       VALUES (?1, ?1, ?1, ?2, ?3, 'd-eng', ?4, 'active', ?5)`,
      [id, net, ownerUid, inbox ? JSON.stringify(inbox) : null, JSON.stringify({ node_secrets_capable: true })],
    );
  };
  seedNode(NODE_ALICE_PRIV, aliceId, [`user:${aliceUsername}`]);
  seedNode(NODE_ALICE_SHARED, aliceId, null);
  seedNode(NODE_BOB_PRIV, bobId, [`user:${bobUsername}`]);
  seedNode(NODE_REMOVABLE_PRIV, removableId, [`user:${removableUsername}`]);
  seedNode(NODE_OWNER, ownerId, [`user:${owner.username}`]);

  const nt = createNetworkTokenForNode(ownerId, net, NODE_OWNER, NODE_OWNER);
  expect(nt.ok).toBe(true);
  nodeToken = nt.token!;

  const mod = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;
}, 60_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

beforeEach(async () => {
  await drainPendingNodeSecrets();
  const { db } = await import("./db.js");
  db.run("DELETE FROM user_secret_grants WHERE network_id IN (?1, ?2)", [net, otherNet]);
  db.run("DELETE FROM user_secrets WHERE network_id IN (?1, ?2)", [net, otherNet]);
  db.run("UPDATE nodes SET owner_user_id = ?1, inbox_allowlist = ?2 WHERE node_id = ?3", [aliceId, JSON.stringify([`user:${aliceUsername}`]), NODE_ALICE_PRIV]);
  db.run("UPDATE nodes SET owner_user_id = ?1, inbox_allowlist = NULL WHERE node_id = ?2", [aliceId, NODE_ALICE_SHARED]);
  db.run("UPDATE nodes SET owner_user_id = ?1, inbox_allowlist = ?2 WHERE node_id = ?3", [bobId, JSON.stringify([`user:${bobUsername}`]), NODE_BOB_PRIV]);
  db.run("UPDATE nodes SET owner_user_id = ?1, inbox_allowlist = ?2 WHERE node_id = ?3", [removableId, JSON.stringify([`user:${removableUsername}`]), NODE_REMOVABLE_PRIV]);
});

describe("#7053 Phase 1: user_secrets vault, AAD isolation & private-node grants", () => {
  test("GET /health advertises user_secrets_v1 capability", async () => {
    const health = (await (await fetch(`${base}/health`)).json()) as any;
    expect(health.capabilities).toContain("user_secrets_v1");
  });

  test("personal secret CRUD, version rotation, description guard, cascade delete, and zero plaintext leakage", async () => {
    const secretV1 = "ghp_alice_personal_secret_v1_99887766";
    const secretV2 = "ghp_alice_personal_secret_v2_11223344";

    // Unauthenticated -> 401; node token -> 403 user_token_required
    expect((await api("GET", `/api/user-secrets?network_id=${net}`, null)).status).toBe(401);
    const nodeGet = await api("GET", `/api/user-secrets?network_id=${net}`, nodeToken);
    expect(nodeGet.status).toBe(403);
    expect(nodeGet.body.error).toBe("user_token_required");
    const nodePut = await api("PUT", `/api/user-secrets/GITHUB_TOKEN?network_id=${net}`, nodeToken, { value: secretV1 });
    expect(nodePut.status).toBe(403);
    expect(nodePut.body.error).toBe("user_token_required");

    // Reserved keys & invalid values refused
    for (const badKey of ["PATH", "NODE_OPTIONS", "ANET_SECRET", "COMMHUB_TOKEN", "bad-key"]) {
      const r = await api("PUT", `/api/user-secrets/${encodeURIComponent(badKey)}?network_id=${net}`, aliceToken, { value: secretV1 });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("invalid_secret_key");
    }
    expect((await api("PUT", `/api/user-secrets/GITHUB_TOKEN?network_id=${net}`, aliceToken, { value: "" })).status).toBe(400);
    expect((await api("PUT", `/api/user-secrets/GITHUB_TOKEN?network_id=${net}`, aliceToken, { value: "abc\0def" })).status).toBe(400);
    expect((await api("PUT", `/api/user-secrets/GITHUB_TOKEN?network_id=${net}`, aliceToken, { value: secretV1, description: secretV1 })).body.error).toBe("description_contains_secret");

    // Create personal secret
    const put1 = await api("PUT", `/api/user-secrets/GITHUB_TOKEN?network_id=${net}`, aliceToken, {
      value: secretV1,
      description: "Alice personal GitHub PAT",
    });
    expect(put1.status).toBe(200);
    expect(put1.body.ok).toBe(true);
    expect(put1.body.secret.key).toBe("GITHUB_TOKEN");
    expect(put1.body.secret.version).toBe(1);
    expect(put1.body.secret.description).toBe("Alice personal GitHub PAT");
    expect(typeof put1.body.secret.fingerprint).toBe("string");
    expect(JSON.stringify(put1.body)).not.toContain(secretV1);

    // Rotate secret without description -> version increments, fingerprint changes, description preserved
    const put2 = await api("PUT", `/api/user-secrets/GITHUB_TOKEN?network_id=${net}`, aliceToken, { value: secretV2 });
    expect(put2.status).toBe(200);
    expect(put2.body.secret.version).toBe(2);
    expect(put2.body.secret.fingerprint).not.toBe(put1.body.secret.fingerprint);
    expect(put2.body.secret.description).toBe("Alice personal GitHub PAT");
    expect(JSON.stringify(put2.body)).not.toContain(secretV2);

    // List returns metadata only; owner/admin CANNOT see Alice's personal secrets!
    const aliceList = await api("GET", `/api/user-secrets?network_id=${net}`, aliceToken);
    expect(aliceList.status).toBe(200);
    expect(aliceList.body.secrets.map((s: any) => s.key)).toEqual(["GITHUB_TOKEN"]);
    expect(JSON.stringify(aliceList.body)).not.toContain(secretV1);
    expect(JSON.stringify(aliceList.body)).not.toContain(secretV2);

    const adminList = await api("GET", `/api/user-secrets?network_id=${net}`, adminToken);
    expect(adminList.status).toBe(200);
    expect(adminList.body.secrets).toEqual([]);
    expect(adminList.body.grants).toEqual([]);

    const ownerList = await api("GET", `/api/user-secrets?network_id=${net}`, ownerToken);
    expect(ownerList.status).toBe(200);
    expect(ownerList.body.secrets).toEqual([]);

    // Grant to Alice's private node, then delete secret -> cascades revoking active grant
    const granted = await api("POST", `/api/user-secrets/GITHUB_TOKEN/grants?network_id=${net}`, aliceToken, {
      node_id: NODE_ALICE_PRIV,
    });
    expect(granted.status).toBe(200);
    expect(granted.body.grant.status).toBe("active");
    expect(JSON.stringify(granted.body)).not.toContain(secretV2);

    const deleted = await api("DELETE", `/api/user-secrets/GITHUB_TOKEN?network_id=${net}`, aliceToken);
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
    expect(deleted.body.revoked_grants).toBe(1);

    const afterDel = await api("GET", `/api/user-secrets?network_id=${net}`, aliceToken);
    expect(afterDel.body.secrets).toEqual([]);
    expect(afterDel.body.grants[0].status).toBe("revoked");
    expect(afterDel.body.grants[0].revoked_reason).toBe("secret_deleted");
  });

  test("AES-256-GCM AAD strictly binds user:net:key so swapped ciphertext cannot decrypt across users, networks, or keys", async () => {
    const { db } = await import("./db.js");
    const { encryptUserSecret, decryptUserSecret, getUserSecretPlaintext } = await import("./user-secrets.js");

    const plain = "sk-aad-bound-personal-secret-554433";
    const enc = encryptUserSecret(aliceId, net, "MY_API_KEY", plain);
    expect(decryptUserSecret(aliceId, net, "MY_API_KEY", enc)).toBe(plain);

    // Cross-user, cross-network, cross-key decryption MUST fail closed
    expect(() => decryptUserSecret(bobId, net, "MY_API_KEY", enc)).toThrow(/vault_decrypt_failed/);
    expect(() => decryptUserSecret(aliceId, otherNet, "MY_API_KEY", enc)).toThrow(/vault_decrypt_failed/);
    expect(() => decryptUserSecret(aliceId, net, "OTHER_KEY", enc)).toThrow(/vault_decrypt_failed/);

    // Even if raw DB blobs are copied from Alice to Bob's row, decrypting as Bob fails AAD check!
    expect((await api("PUT", `/api/user-secrets/MY_API_KEY?network_id=${net}`, aliceToken, { value: plain })).status).toBe(200);
    const aliceRow = db.get<{ ciphertext: Buffer; iv: Buffer; tag: Buffer }>(
      "SELECT ciphertext, iv, tag FROM user_secrets WHERE user_id = ?1 AND network_id = ?2 AND key = 'MY_API_KEY'",
      aliceId, net,
    )!;
    db.run(
      `INSERT INTO user_secrets (user_id, network_id, key, ciphertext, iv, tag, version, fingerprint, created_at, updated_at)
       VALUES (?1, ?2, 'MY_API_KEY', ?3, ?4, ?5, 1, 'deadbe', ?6, ?6)`,
      [bobId, net, aliceRow.ciphertext, aliceRow.iv, aliceRow.tag, Date.now()],
    );
    expect(() => getUserSecretPlaintext(bobId, net, "MY_API_KEY")).toThrow(/vault_decrypt_failed/);
  });

  test("private-node guardrail: grants succeed only on owner's private node and deliver via node_secrets; shared/non-owner nodes refused", async () => {
    const { db } = await import("./db.js");
    const { pullNodeSecrets } = await import("./scoped-secrets.js");
    const secretVal = "ghp_private_node_delivery_7053";

    expect((await api("PUT", `/api/user-secrets/GITHUB_TOKEN?network_id=${net}`, aliceToken, { value: secretVal })).status).toBe(200);

    // 1. Shared node (inbox_allowlist = null) -> 400 node_not_private_to_owner
    const sharedNull = await api("POST", `/api/user-secrets/GITHUB_TOKEN/grants?network_id=${net}`, aliceToken, {
      node_id: NODE_ALICE_SHARED,
    });
    expect(sharedNull.status).toBe(400);
    expect(sharedNull.body.error).toBe("node_not_private_to_owner");

    // 2. Shared inbox variants (dept, another user, wildcard, another node, !strict alone) -> 400 node_not_private_to_owner
    for (const badInbox of [
      [`dept:d-eng`, `user:${aliceUsername}`],
      [`user:${aliceUsername}`, `user:${bobUsername}`],
      [`user:*`],
      [`user:${aliceUsername}`, NODE_BOB_PRIV],
      [`!strict`],
    ]) {
      db.run("UPDATE nodes SET inbox_allowlist = ?1 WHERE node_id = ?2", [JSON.stringify(badInbox), NODE_ALICE_SHARED]);
      const r = await api("POST", `/api/user-secrets/GITHUB_TOKEN/grants?network_id=${net}`, aliceToken, {
        node_id: NODE_ALICE_SHARED,
      });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("node_not_private_to_owner");
    }

    // 3. Node owned by Bob -> 403 node_owner_required (even though Bob's node is private)
    const notOwner = await api("POST", `/api/user-secrets/GITHUB_TOKEN/grants?network_id=${net}`, aliceToken, {
      node_id: NODE_BOB_PRIV,
    });
    expect(notOwner.status).toBe(403);
    expect(notOwner.body.error).toBe("node_owner_required");

    // 4. Network admin CANNOT grant on Alice's private node (nor grant Alice's secret)
    const adminTryGrant = await api("POST", `/api/user-secrets/GITHUB_TOKEN/grants?network_id=${net}`, adminToken, {
      node_id: NODE_ALICE_PRIV,
    });
    expect(adminTryGrant.status).toBe(403);
    expect(adminTryGrant.body.error).toBe("node_owner_required");

    // 5. Alice grants to her private node (with target_env_name alias) -> succeeds & queues node_secrets delivery
    const okGrant = await api("POST", `/api/user-secrets/GITHUB_TOKEN/grants?network_id=${net}`, aliceToken, {
      node_id: NODE_ALICE_PRIV,
      target_env_name: "MY_GH_PAT",
      revision: 0,
    });
    expect(okGrant.status).toBe(200);
    expect(okGrant.body.ok).toBe(true);
    expect(okGrant.body.grant.status).toBe("active");
    expect(okGrant.body.grant.target_env_name).toBe("MY_GH_PAT");
    expect(okGrant.body.delivery.queued).toBe(true);
    expect(String(okGrant.body.delivery.request_id)).toStartWith("nsk_");
    expect(JSON.stringify(okGrant.body)).not.toContain(secretVal);

    // Node pulls the delivered secret via standard node_secrets lane
    const pulled = pullNodeSecrets({ ok: true, networkId: net, daemonNodeId: NODE_ALICE_PRIV, daemonAlias: NODE_ALICE_PRIV }) as any;
    expect(pulled.ok).toBe(true);
    const req = pulled.requests.find((r: any) => r.request_id === okGrant.body.delivery.request_id);
    expect(req?.key).toBe("MY_GH_PAT");
    expect(req?.value).toBe(secretVal);

    // Admin cannot delete Alice's grant via self-only DELETE /api/user-secrets/grants/:id
    const adminDel = await api("DELETE", `/api/user-secrets/grants/${okGrant.body.grant.grant_id}?network_id=${net}`, adminToken);
    expect(adminDel.status).toBe(404);

    // Alice revokes her own grant
    const selfRevoke = await api("DELETE", `/api/user-secrets/grants/${okGrant.body.grant.grant_id}?network_id=${net}`, aliceToken);
    expect(selfRevoke.status).toBe(200);
    expect(selfRevoke.body.grant.status).toBe("revoked");
    expect(selfRevoke.body.grant.revoked_reason).toBe("user_revoked");
  });

  test("admin emergency revoke-all revokes all active personal grants for target user and logs audit; members cannot call it", async () => {
    const { db } = await import("./db.js");
    expect((await api("PUT", `/api/user-secrets/PAT_A?network_id=${net}`, aliceToken, { value: "secret-a-123" })).status).toBe(200);
    const g1 = await api("POST", `/api/user-secrets/PAT_A/grants?network_id=${net}`, aliceToken, { node_id: NODE_ALICE_PRIV });
    expect(g1.status).toBe(200);

    // Plain member cannot invoke emergency revoke-all
    const memTry = await api("POST", `/api/networks/${net}/users/${aliceId}/user-secrets/revoke-all`, bobToken);
    expect(memTry.status).toBe(403);
    expect(memTry.body.error).toBe("permission_denied");

    // Node token cannot invoke emergency revoke-all
    const nodeTry = await api("POST", `/api/networks/${net}/users/${aliceId}/user-secrets/revoke-all`, nodeToken);
    expect(nodeTry.status).toBe(403);
    expect(nodeTry.body.error).toBe("user_token_required");

    // Admin emergency revoke-all succeeds
    const rev = await api("POST", `/api/networks/${net}/users/${aliceId}/user-secrets/revoke-all`, adminToken);
    expect(rev.status).toBe(200);
    expect(rev.body.revoked_count).toBe(1);
    expect(rev.body.grant_ids).toEqual([g1.body.grant.grant_id]);

    const after = await api("GET", `/api/user-secrets?network_id=${net}`, aliceToken);
    expect(after.body.grants[0].status).toBe("revoked");
    expect(after.body.grants[0].revoked_reason).toBe("admin_revoked");

    const audit = db.get<{ action: string; detail: string }>(
      "SELECT action, detail FROM audit_log WHERE action = 'user_secrets_admin_revoked_all' AND target_id = ?1 ORDER BY id DESC LIMIT 1",
      aliceId,
    );
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit!.detail).reason).toBe("admin_revoked");
  });

  test("auto-revoke hook #1: widening PUT /api/nodes/:id/inbox-allowlist revokes active grants with revoked_reason='node_shared'", async () => {
    const { db } = await import("./db.js");
    expect((await api("PUT", `/api/user-secrets/GH_PAT?network_id=${net}`, aliceToken, { value: "secret-hook1" })).status).toBe(200);
    const g = await api("POST", `/api/user-secrets/GH_PAT/grants?network_id=${net}`, aliceToken, { node_id: NODE_ALICE_PRIV });
    expect(g.status).toBe(200);

    // Keeping strictly private (!strict + self) does NOT revoke
    const stillPriv = await api("PUT", `/api/nodes/${NODE_ALICE_PRIV}/inbox-allowlist`, aliceToken, {
      senders: ["!strict", `user:${aliceUsername}`],
    });
    expect(stillPriv.status).toBe(200);
    let check = await api("GET", `/api/user-secrets?network_id=${net}`, aliceToken);
    expect(check.body.grants[0].status).toBe("active");

    // Widening to include department -> immediately auto-revokes with revoked_reason='node_shared'
    const widened = await api("PUT", `/api/nodes/${NODE_ALICE_PRIV}/inbox-allowlist`, aliceToken, {
      senders: ["dept:d-eng", `user:${aliceUsername}`],
    });
    expect(widened.status).toBe(200);
    check = await api("GET", `/api/user-secrets?network_id=${net}`, aliceToken);
    expect(check.body.grants[0].status).toBe("revoked");
    expect(check.body.grants[0].revoked_reason).toBe("node_shared");

    const audit = db.get<{ detail: string }>(
      "SELECT detail FROM audit_log WHERE action = 'user_secret_grants_auto_revoked' AND target_id = ?1 ORDER BY id DESC LIMIT 1",
      NODE_ALICE_PRIV,
    );
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit!.detail).reason).toBe("node_shared");
  });

  test("auto-revoke hook #2: changing or clearing PUT /api/nodes/:id/owner revokes previous owner's grants with revoked_reason='owner_changed'", async () => {
    const { db } = await import("./db.js");
    expect((await api("PUT", `/api/user-secrets/GH_PAT?network_id=${net}`, aliceToken, { value: "secret-hook2" })).status).toBe(200);
    const g = await api("POST", `/api/user-secrets/GH_PAT/grants?network_id=${net}`, aliceToken, { node_id: NODE_ALICE_PRIV });
    expect(g.status).toBe(200);

    // Owner transfers NODE_ALICE_PRIV from alice -> bob
    const transferred = await api("PUT", `/api/nodes/${NODE_ALICE_PRIV}/owner?network_id=${net}`, ownerToken, {
      owner_user_id: bobId,
    });
    expect(transferred.status).toBe(200);

    const check = await api("GET", `/api/user-secrets?network_id=${net}`, aliceToken);
    expect(check.body.grants[0].status).toBe("revoked");
    expect(check.body.grants[0].revoked_reason).toBe("owner_changed");

    const audit = db.get<{ detail: string }>(
      "SELECT detail FROM audit_log WHERE action = 'user_secret_grants_auto_revoked' AND target_id = ?1 ORDER BY id DESC LIMIT 1",
      NODE_ALICE_PRIV,
    );
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit!.detail).reason).toBe("owner_changed");
  });

  test("auto-revoke hook #3: DELETE /api/networks/:netId/members/:userId revokes member's active grants with revoked_reason='member_removed'", async () => {
    const { db } = await import("./db.js");
    expect((await api("PUT", `/api/user-secrets/REM_PAT?network_id=${net}`, removableToken, { value: "secret-hook3" })).status).toBe(200);
    const g = await api("POST", `/api/user-secrets/REM_PAT/grants?network_id=${net}`, removableToken, { node_id: NODE_REMOVABLE_PRIV });
    expect(g.status).toBe(200);

    // Remove member from network
    const removed = await api("DELETE", `/api/networks/${net}/members/${removableId}`, ownerToken);
    expect(removed.status).toBe(200);

    const grantRow = db.get<{ status: string; revoked_reason: string | null }>(
      "SELECT status, revoked_reason FROM user_secret_grants WHERE grant_id = ?1",
      g.body.grant.grant_id,
    );
    expect(grantRow?.status).toBe("revoked");
    expect(grantRow?.revoked_reason).toBe("member_removed");

    const audit = db.get<{ detail: string }>(
      "SELECT detail FROM audit_log WHERE action = 'user_secret_grants_auto_revoked' AND target_id = ?1 ORDER BY id DESC LIMIT 1",
      removableId,
    );
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit!.detail).reason).toBe("member_removed");
  });
});
