// Server-side fail-closed guard for P1 ③ / ④b:
// Even when a delegated node reconnects with a brand-new `boot_id` and empty local_state,
// if `hasLiveOrphanChild: true` is reported, Hub MUST NOT falsely converge
// `revoked_pending_restart` or `pending_revoke` to `revoked_cleaned`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { register } from "./auth.js";
import { db } from "./db.js";
import {
  ackSecretGrantsForNode,
  createSecretGrants,
  listSecretGrants,
  revokeSecretGrant,
  syncSecretGrantsForNode,
} from "./secret-grants.js";
import { _resetVaultKeyForTest, vaultUpsert } from "./vault.js";

const uid = (p: string) => `${p}_${process.pid}_${randomUUID().slice(0, 8)}`;

let net = "";
let owner = "";
let prevVaultKey: string | undefined;

beforeAll(() => {
  prevVaultKey = process.env.ANET_HUB_SECRET_VAULT_KEY;
  process.env.ANET_HUB_SECRET_VAULT_KEY = "88".repeat(32);
  _resetVaultKeyForTest();

  const reg = register(uid("orph_owner"), "OrphPassw0rd!9", undefined, "Orph Owner");
  expect(reg.ok).toBe(true);
  net = reg.network_id!;
  owner = reg.user!.user_id;
});

afterAll(() => {
  if (prevVaultKey === undefined) delete process.env.ANET_HUB_SECRET_VAULT_KEY;
  else process.env.ANET_HUB_SECRET_VAULT_KEY = prevVaultKey;
});

describe("P1 ③ / ④b Hub orphan-child fail-closed guard", () => {
  test("boot_id change with hasLiveOrphanChild=true keeps revoked_pending_restart; once orphan dies it converges to revoked_cleaned", () => {
    const nodeId = uid("node_orph");
    db.run(
      "INSERT INTO nodes (node_id, network_id, node_name, alias, config_snapshot) VALUES (?1, ?2, ?3, ?3, ?4)",
      [nodeId, net, nodeId, JSON.stringify({ secret_grants_capable: true, launcher_secrets_delegated: true })],
    );
    vaultUpsert(net, "ORPHAN_TEST_KEY", "sk-orphan-guard-val-1");

    const h = { userId: owner, isNode: false, networkId: net };
    const nc = { ok: true as const, networkId: net, nodeId, alias: nodeId };

    const created = createSecretGrants(h, {
      vault_key: "ORPHAN_TEST_KEY",
      targets: [{ target_type: "node", target_id: nodeId }],
    }) as any;
    expect(created.ok).toBe(true);
    const gid = created.grants[0].grant_id;

    syncSecretGrantsForNode(nc, [], { bootId: "boot_sigkill_1" });
    ackSecretGrantsForNode(nc, {
      boot_id: "boot_sigkill_1",
      applied: [{ grant_id: gid, env_name: "ORPHAN_TEST_KEY", version: 1, activation: "next_start" }],
    });
    revokeSecretGrant(h, gid);
    ackSecretGrantsForNode(nc, {
      boot_id: "boot_sigkill_1",
      deleted: [{ grant_id: gid, env_name: "ORPHAN_TEST_KEY", activation: "next_start" }],
    });
    expect((listSecretGrants(h, { target_id: nodeId, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_restart");

    // New boot_id reconnects, BUT reports surviving orphan child -> MUST stay revoked_pending_restart!
    syncSecretGrantsForNode(nc, [], { bootId: "boot_sigkill_2", hasLiveOrphanChild: true });
    expect((listSecretGrants(h, { target_id: nodeId, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_restart");

    // Once the orphan is actually terminated (hasLiveOrphanChild=false) -> converges to revoked_cleaned!
    const syncAfterReap = syncSecretGrantsForNode(nc, [], { bootId: "boot_sigkill_2", hasLiveOrphanChild: false }) as any;
    expect((listSecretGrants(h, { target_id: nodeId, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_cleaned");
    expect(syncAfterReap.revoked_env_names).toEqual(["ORPHAN_TEST_KEY"]);

    // Re-granting the same env_name MUST clear it from `revoked_env_names` and return an explicit `[]`
    // so modern nodes can authoritatively clear local `revoked-vault-keys.json`.
    const regranted = createSecretGrants(h, {
      vault_key: "ORPHAN_TEST_KEY",
      targets: [{ target_type: "node", target_id: nodeId }],
    }) as any;
    expect(regranted.ok).toBe(true);
    const syncAfterRegrant = syncSecretGrantsForNode(nc, [], { bootId: "boot_sigkill_3", hasLiveOrphanChild: false }) as any;
    expect(syncAfterRegrant.ok).toBe(true);
    expect(syncAfterRegrant.revoked_env_names).toEqual([]);
  });
});
