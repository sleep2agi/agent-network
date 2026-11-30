// ANet Hub — 安全删除保险库密钥（DELETE /api/secrets/:key）单元测试
import "./require-explicit-test-db";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "./db";
import {
  createSecretGrants,
  deleteNetworkSecretWithGrants,
  listSecretAuditLogs,
  listSecretGrants,
  syncSecretGrantsForNode,
} from "./secret-grants";
import { _resetVaultKeyForTest, vaultDelete, vaultListKeys, vaultUpsert } from "./vault";

const net = "net_vault_del_test";
const owner = "u_vd_owner";
const member = "u_vd_member";

let seq = 0;
const uid = (p: string) => `${p}_${++seq}_${Date.now()}`;

function cleanup() {
  db.run("DELETE FROM hub_provider_configs WHERE network_id = ?1", [net]);
  db.run("DELETE FROM providers WHERE network_id = ?1", [net]);
  db.run("DELETE FROM secret_audit_logs WHERE network_id = ?1", [net]);
  db.run("DELETE FROM secret_grants WHERE network_id = ?1", [net]);
  db.run("DELETE FROM nodes WHERE network_id = ?1", [net]);
  db.run("DELETE FROM network_members WHERE network_id = ?1", [net]);
  db.run("DELETE FROM networks WHERE network_id = ?1", [net]);
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2)", [owner, member]);
  process.env.ANET_HUB_SECRET_VAULT_KEY = "77".repeat(32);
  _resetVaultKeyForTest();
  for (const k of vaultListKeys(net)) vaultDelete(net, k);
}

function makeNode(id: string) {
  db.run(
    "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
    [id, net, JSON.stringify({ node_secrets_capable: true, secret_grants_capable: true })],
  );
  return id;
}

const human = (userId: string) => ({ userId, isNode: false, networkId: net });
const nodeCaller = (nodeId: string) => ({ ok: true as const, networkId: net, nodeId, alias: nodeId });

beforeEach(() => {
  cleanup();
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [owner]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [member]);
  db.run("INSERT INTO networks(network_id,network_name,owner_id) VALUES(?1,?1,?2)", [net, owner]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'owner')", [owner, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'member')", [member, net]);
});

afterAll(() => {
  cleanup();
});

describe("ANet Hub — 安全删除保险库密钥（deleteNetworkSecretWithGrants）", () => {
  test("删除密钥自动吊销关联活跃授权、通知节点清理并写入无明文审计日志", () => {
    const secretVal = "ghp_delete_me_never_in_audit_12345";
    vaultUpsert(net, "OLD_PAT", secretVal);
    const n1 = makeNode(uid("node_del"));

    const created = createSecretGrants(human(owner), {
      vault_key: "OLD_PAT",
      targets: [{ target_type: "node", target_id: n1, target_env_name: "GITHUB_TOKEN" }],
    });
    expect(created.ok).toBe(true);
    const grantId = (created as any).grants[0].grant_id;

    // 节点拉取 v1
    const sync1 = syncSecretGrantsForNode(nodeCaller(n1), []);
    expect(sync1.ok).toBe(true);
    expect((sync1 as any).upserts.length).toBe(1);

    // Owner 删除保险库密钥
    const del = deleteNetworkSecretWithGrants(human(owner), "OLD_PAT");
    expect(del.ok).toBe(true);
    if (!del.ok) return;
    expect(del.key).toBe("OLD_PAT");
    expect(del.revoked_grants).toBe(1);
    expect(del.notify_aliases).toEqual([n1]);

    // 密钥已从保险库消失，关联授权变为 revoked
    expect(vaultListKeys(net)).not.toContain("OLD_PAT");
    const grants = listSecretGrants(human(owner), { vault_key: "OLD_PAT", include_inactive: true });
    expect(grants.ok).toBe(true);
    expect((grants as any).grants[0].status).toBe("revoked");

    // 节点下次对账收到 deletes 清理指令
    const sync2 = syncSecretGrantsForNode(nodeCaller(n1), [{ grant_id: grantId, env_name: "GITHUB_TOKEN", version: 1 }]);
    expect(sync2.ok).toBe(true);
    expect((sync2 as any).upserts.length).toBe(0);
    expect((sync2 as any).deletes.length).toBe(1);
    expect((sync2 as any).deletes[0].env_name).toBe("GITHUB_TOKEN");

    // 审计日志包含 vault_delete 且零明文
    const audit = listSecretAuditLogs(human(owner), { vault_key: "OLD_PAT" });
    expect(audit.ok).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(secretVal);
    expect((audit as any).logs.some((l: any) => l.action === "vault_delete")).toBe(true);

    // 再次删除返回 vault_key_missing
    const delAgain = deleteNetworkSecretWithGrants(human(owner), "OLD_PAT");
    expect(delAgain.ok).toBe(false);
    expect((delAgain as any).error).toBe("vault_key_missing");
  });

  test("若共享 Provider（providers 或 hub_provider_configs）仍在引用该密钥，拒绝删除并返回引用列表保护配置", () => {
    vaultUpsert(net, "PROVIDER_IN_USE_KEY", "sk_provider_live_123");
    db.run(
      `INSERT INTO providers(provider_id, network_id, name, vendor, base_url, secret_key_ref, created_at, created_by, enabled)
       VALUES(?1, ?2, ?3, 'openai', 'https://api.example.com/v1', ?4, ?5, ?6, 1)`,
      ["prov_1", net, "Main-OpenAI", "PROVIDER_IN_USE_KEY", Date.now(), owner],
    );
    db.run(
      `INSERT INTO hub_provider_configs(network_id, provider_id, revision, config_json, secret_key_ref, updated_at)
       VALUES(?1, ?2, 1, '{}', ?3, ?4)`,
      [net, "deepseek-shared", "PROVIDER_IN_USE_KEY", Date.now()],
    );

    const del = deleteNetworkSecretWithGrants(human(owner), "PROVIDER_IN_USE_KEY");
    expect(del.ok).toBe(false);
    expect((del as any).error).toBe("vault_key_in_use_by_provider");
    expect((del as any).providers).toEqual([
      { provider_id: "prov_1", name: "Main-OpenAI" },
      { provider_id: "deepseek-shared", name: "deepseek-shared" },
    ]);
    // 密钥完整保留
    expect(vaultListKeys(net)).toContain("PROVIDER_IN_USE_KEY");
  });

  test("权限与入参守卫：普通成员、节点令牌、非法键名均被拒绝", () => {
    vaultUpsert(net, "GUARD_KEY", "val_guard_123");

    const byMember = deleteNetworkSecretWithGrants(human(member), "GUARD_KEY");
    expect(byMember.ok).toBe(false);
    expect((byMember as any).error).toBe("secret_admin_required");

    const byNode = deleteNetworkSecretWithGrants({ userId: null, isNode: true, networkId: net }, "GUARD_KEY");
    expect(byNode.ok).toBe(false);
    expect((byNode as any).error).toBe("user_token_required");

    const badKey = deleteNetworkSecretWithGrants(human(owner), "bad-lowercase");
    expect(badKey.ok).toBe(false);
    expect((badKey as any).error).toBe("invalid_secret_key");

    expect(vaultListKeys(net)).toContain("GUARD_KEY");
  });
});
