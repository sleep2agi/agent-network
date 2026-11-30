// ANet Hub — 保险库密钥描述元数据（PATCH /api/secrets/:key/meta）权限、防误贴护栏与无轮换回归测试
import "./require-explicit-test-db";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "./db";
import { listSecretAuditLogs, updateSecretMeta } from "./secret-grants";
import {
  _resetVaultKeyForTest,
  looksLikeSecretPlaintext,
  MAX_SECRET_DESCRIPTION_LEN,
  normalizeSecretDescription,
  vaultDelete,
  vaultGetMeta,
  vaultListKeys,
  vaultUpsert,
} from "./vault";

const net = "net_vault_desc_test";
const owner = "u_vdesc_owner";
const admin = "u_vdesc_admin";
const member = "u_vdesc_member";

function cleanup() {
  db.run("DROP TRIGGER IF EXISTS trg_fail_secret_meta_audit");
  db.run("DELETE FROM secret_audit_logs WHERE network_id = ?1", [net]);
  db.run("DELETE FROM network_members WHERE network_id = ?1", [net]);
  db.run("DELETE FROM networks WHERE network_id = ?1", [net]);
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2, ?3)", [owner, admin, member]);
  process.env.ANET_HUB_SECRET_VAULT_KEY = "88".repeat(32);
  _resetVaultKeyForTest();
  for (const k of vaultListKeys(net)) vaultDelete(net, k);
  db.run("DELETE FROM network_secret_tombstones WHERE network_id = ?1", [net]);
}

const human = (userId: string) => ({ userId, isNode: false, networkId: net });

beforeEach(() => {
  cleanup();
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [owner]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [admin]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [member]);
  db.run("INSERT INTO networks(network_id,network_name,owner_id) VALUES(?1,?1,?2)", [net, owner]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'owner')", [owner, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'admin')", [admin, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'member')", [member, net]);
});

afterAll(() => cleanup());

describe("ANet Hub — 保险库密钥用途描述", () => {
  test("Owner 可设置、更新、清空描述，且不递增 version；轮换密钥值时自动保留原描述", () => {
    const v1 = vaultUpsert(net, "HUB_ALI_BAILIAN", "custom_bailian_val_9988");
    expect(v1.version).toBe(1);

    const set1 = updateSecretMeta(human(owner), "HUB_ALI_BAILIAN", {
      description: "  阿里云百炼主账号\n用于语音与生图（https://bailian.console.aliyun.com/console） ",
    }) as any;
    expect(set1.ok).toBe(true);
    expect(set1.description).toBe("阿里云百炼主账号 用于语音与生图（https://bailian.console.aliyun.com/console）");

    const meta1 = vaultGetMeta(net, "HUB_ALI_BAILIAN");
    expect(meta1?.version).toBe(1); // 改描述绝不触发版本递增/节点重同步
    expect(meta1?.description).toBe(set1.description);

    // 轮换密钥值后，原描述保持不变
    const v2 = vaultUpsert(net, "HUB_ALI_BAILIAN", "custom_bailian_val_rotated");
    expect(v2.version).toBe(2);
    expect(vaultGetMeta(net, "HUB_ALI_BAILIAN")?.description).toBe(set1.description);

    // 清空描述
    const cleared = updateSecretMeta(human(owner), "HUB_ALI_BAILIAN", { description: "   " }) as any;
    expect(cleared.ok).toBe(true);
    expect(cleared.description).toBeNull();
    expect(vaultGetMeta(net, "HUB_ALI_BAILIAN")?.description).toBeNull();
    expect(vaultGetMeta(net, "HUB_ALI_BAILIAN")?.version).toBe(2);

    // 审计日志记录 secret_meta_update 且不含描述正文
    const audit = listSecretAuditLogs(human(owner), { vault_key: "HUB_ALI_BAILIAN" }) as any;
    expect(audit.ok).toBe(true);
    const metaLogs = audit.logs.filter((l: any) => l.action === "secret_meta_update");
    expect(metaLogs.length).toBe(2);
    expect(JSON.stringify(metaLogs)).not.toContain("阿里云百炼");
  });

  test("权限隔离：仅 Owner 可修改描述，Admin / Member / Node 令牌一律拒绝；缺失 key 返回 vault_key_missing", () => {
    vaultUpsert(net, "HUB_GITHUB_S2AGI_PAT", "test_pat_value_alpha");

    expect(updateSecretMeta(human(admin), "HUB_GITHUB_S2AGI_PAT", { description: "组织仓库 PAT" })).toEqual({
      ok: false,
      error: "secret_owner_only",
    });
    expect(updateSecretMeta(human(member), "HUB_GITHUB_S2AGI_PAT", { description: "组织仓库 PAT" })).toEqual({
      ok: false,
      error: "secret_owner_only",
    });
    expect(updateSecretMeta({ userId: owner, isNode: true, networkId: net }, "HUB_GITHUB_S2AGI_PAT", { description: "x" })).toEqual({
      ok: false,
      error: "user_token_required",
    });
    expect(updateSecretMeta(human(owner), "NON_EXISTENT_KEY", { description: "不存在" })).toEqual({
      ok: false,
      error: "vault_key_missing",
    });
  });

  test("防误贴护栏：拦截常见密钥前缀、私钥头、与当前密钥明文一致/包含的内容，但放行正常备注与控制台 URL", () => {
    vaultUpsert(net, "HUB_CUSTOM_API", "my_unprefixed_secret_2026_xyz");

    // 常见前缀 / 私钥 / 高熵 Token 均被拦
    for (const suspicious of [
      "sk-proj-abc1234567890XYZ",
      "ghp_1234567890abcdefghij",
      "github_pat_11AABBCCDD1234567890",
      "xai-abcdefghijklmnop123456",
      "-----BEGIN RSA PRIVATE KEY-----",
      "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6",
      "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
    ]) {
      expect(looksLikeSecretPlaintext(suspicious)).toBe(true);
      const r = updateSecretMeta(human(owner), "HUB_CUSTOM_API", { description: suspicious });
      expect(r).toEqual({ ok: false, error: "description_looks_like_secret" });
    }

    // 与实际存储值一致或包含实际存储值（即使无常见前缀）也被拦
    expect(updateSecretMeta(human(owner), "HUB_CUSTOM_API", { description: "my_unprefixed_secret_2026_xyz" })).toEqual({
      ok: false,
      error: "description_contains_secret",
    });
    expect(updateSecretMeta(human(owner), "HUB_CUSTOM_API", { description: "备注 my_unprefixed_secret_2026_xyz 别删" })).toEqual({
      ok: false,
      error: "description_contains_secret",
    });

    // 超长拒绝
    expect(normalizeSecretDescription("字".repeat(MAX_SECRET_DESCRIPTION_LEN + 1))).toEqual({
      ok: false,
      error: "invalid_secret_description",
    });

    // 正常中文/英文/URL 描述放行
    const ok = updateSecretMeta(human(owner), "HUB_CUSTOM_API", {
      description: "服务号 SF 微信小程序密钥，到期 2027-05-01，控制台 https://mp.weixin.qq.com/wxamp/devprofile/get_profile?token=123",
    }) as any;
    expect(ok.ok).toBe(true);
  });

  test("原子事务：审计日志写入失败时，描述更新自动回滚", () => {
    vaultUpsert(net, "HUB_ROLLBACK_KEY", "safe_val_rollback_99");
    db.run(`
      CREATE TRIGGER trg_fail_secret_meta_audit
      BEFORE INSERT ON secret_audit_logs
      WHEN NEW.action = 'secret_meta_update'
      BEGIN
        SELECT RAISE(ABORT, 'audit_disk_full');
      END;
    `);
    expect(() => updateSecretMeta(human(owner), "HUB_ROLLBACK_KEY", { description: "不应落库" })).toThrow();
    expect(vaultGetMeta(net, "HUB_ROLLBACK_KEY")?.description).toBeNull();
  });
});
