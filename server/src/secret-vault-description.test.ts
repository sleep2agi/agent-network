// ANet Hub — 保险库密钥描述元数据（PATCH /api/secrets/:key/meta）权限、防误贴护栏与无轮换回归测试
import "./require-explicit-test-db";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { checkVaultSchemaColumns, db, vaultSchemaHealth } from "./db";
import { listSecretAuditLogs, updateSecretMeta } from "./secret-grants";
import {
  _resetVaultKeyForTest,
  isMissingDescriptionColumnError,
  looksLikeSecretPlaintext,
  MAX_SECRET_DESCRIPTION_LEN,
  normalizeSecretDescription,
  vaultDelete,
  VaultError,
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

  test("P1-⑤ Repro CB/CC/CD/CE + P2-⑥⑦ Repro CF/CH：跨密钥检查、upsert 反查、多行空白归一、解密失败拒绝、独立 description_updated_at 与控制/双向字符过滤", async () => {
    vaultUpsert(net, "HUB_KEY_A", "alpha_secret_value_001");
    vaultUpsert(net, "HUB_KEY_B", "beta_multiline_line1\nbeta_multiline_line2");

    // CF：改描述更新 description_updated_at，绝不改动密钥本体 updated_at
    const beforeMeta = vaultGetMeta(net, "HUB_KEY_A")!;
    expect(beforeMeta.updated_at).toBeTruthy();
    expect(beforeMeta.description_updated_at).toBeNull();
    await new Promise(r => setTimeout(r, 15));
    const updA = updateSecretMeta(human(owner), "HUB_KEY_A", { description: "主账号说明" }) as any;
    expect(updA.ok).toBe(true);
    expect(updA.updated_at).toBe(beforeMeta.updated_at);
    expect(updA.description_updated_at).toBeGreaterThan(beforeMeta.updated_at!);
    const afterMeta = vaultGetMeta(net, "HUB_KEY_A")!;
    expect(afterMeta.updated_at).toBe(beforeMeta.updated_at);
    expect(afterMeta.description_updated_at).toBe(updA.description_updated_at);

    // CB：把另一个密钥（HUB_KEY_B）的值写进 HUB_KEY_A 的描述 -> 拒绝
    expect(updateSecretMeta(human(owner), "HUB_KEY_A", {
      description: "beta_multiline_line1 beta_multiline_line2",
    })).toEqual({ ok: false, error: "description_contains_secret" });

    // CD：含换行密钥值粘贴进描述（换行被折叠或移除空白） -> 均拒绝
    expect(updateSecretMeta(human(owner), "HUB_KEY_B", {
      description: "备注 beta_multiline_line1\nbeta_multiline_line2 别删",
    })).toEqual({ ok: false, error: "description_contains_secret" });
    expect(updateSecretMeta(human(owner), "HUB_KEY_B", {
      description: "beta_multiline_line1beta_multiline_line2",
    })).toEqual({ ok: false, error: "description_contains_secret" });

    // CC：先写描述、后把同网络密钥 upsert 为同一值 -> 拒绝，且原密钥不被覆盖
    expect((updateSecretMeta(human(owner), "HUB_KEY_A", { description: "planned_next_secret_7788" }) as any).ok).toBe(true);
    expect(() => vaultUpsert(net, "HUB_KEY_A", "planned_next_secret_7788")).toThrow(/description_contains_secret/);
    expect(() => vaultUpsert(net, "HUB_KEY_C", "planned_next_secret_7788")).toThrow(/description_contains_secret/);
    expect(vaultGetMeta(net, "HUB_KEY_A")?.version).toBe(1);
    expect(vaultGetMeta(net, "HUB_KEY_C")).toBeNull();

    // CH：控制字符与双向文字符（U+202E / U+2066 / U+200E / \x00 / \x1B / \x7F / BOM）全部滤除
    const bidiRes = updateSecretMeta(human(owner), "HUB_KEY_A", {
      description: "\uFEFF正常\u202E反转\u2066隔离\u2069文本\u0000\u0007\u001B\u007F说明",
    }) as any;
    expect(bidiRes.ok).toBe(true);
    expect(bidiRes.description).toBe("正常反转隔离文本说明");

    // CE：主密钥缺失或换错主密钥导致解密失败 -> 写入非空描述直接拒绝（绝不静默放行），清空描述允许
    const savedMaster = process.env.ANET_HUB_SECRET_VAULT_KEY;
    try {
      delete process.env.ANET_HUB_SECRET_VAULT_KEY;
      _resetVaultKeyForTest();
      expect(updateSecretMeta(human(owner), "HUB_KEY_A", { description: "无主密钥时不可跳过防泄漏检查" })).toEqual({
        ok: false,
        error: "vault_master_key_missing",
      });

      process.env.ANET_HUB_SECRET_VAULT_KEY = "99".repeat(32);
      _resetVaultKeyForTest();
      expect(updateSecretMeta(human(owner), "HUB_KEY_A", { description: "错主密钥时不可跳过防泄漏检查" })).toEqual({
        ok: false,
        error: "vault_decrypt_failed",
      });

      // 清空描述不涉及明文泄漏风险，仍可操作
      expect((updateSecretMeta(human(owner), "HUB_KEY_A", { description: "" }) as any).ok).toBe(true);
    } finally {
      process.env.ANET_HUB_SECRET_VAULT_KEY = savedMaster;
      _resetVaultKeyForTest();
    }
  });

  test("#5867 跟进 ①②③：零宽/软连字符过滤、vaultUpsert 窄化 catch 与 conflict_key、network_secrets schema 探测", () => {
    vaultUpsert(net, "HUB_FOLLOW_A", "secret_token_alpha_999");

    // ① 零宽字符（U+200B/200C/200D/2060）与软连字符（U+00AD）一并滤除，插入密钥值中也能拦住
    expect(normalizeSecretDescription("正常\u200B零宽\u00AD软连\u2060说明")).toEqual({ ok: true, value: "正常零宽软连说明" });
    expect(updateSecretMeta(human(owner), "HUB_FOLLOW_A", {
      description: "备注 secret_\u200Btoken_\u00ADalpha_999 别删",
    })).toEqual({ ok: false, error: "description_contains_secret" });

    // ② vaultUpsert 反向碰撞携带 conflict_key，且仅放过「缺 description 列」错误，其它 DB 异常一律 fail-closed 抛错
    expect((updateSecretMeta(human(owner), "HUB_FOLLOW_A", { description: "next_rotated_value_5544" }) as any).ok).toBe(true);
    let caught: unknown;
    try {
      vaultUpsert(net, "HUB_FOLLOW_B", "next_rotated_value_5544");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(VaultError);
    expect((caught as VaultError).code).toBe("description_contains_secret");
    expect((caught as VaultError).detail?.conflict_key).toBe("HUB_FOLLOW_A");

    expect(isMissingDescriptionColumnError(new Error("SQLITE_ERROR: no such column: description"))).toBe(true);
    expect(isMissingDescriptionColumnError({ code: "42703", message: 'column "description" does not exist' })).toBe(true);
    expect(isMissingDescriptionColumnError(new Error("SQLITE_ERROR: no such column: other_col"))).toBe(false);
    expect(isMissingDescriptionColumnError(new Error("SQLITE_BUSY: database is locked"))).toBe(false);
    expect(isMissingDescriptionColumnError(new Error("SQLITE_IOERR: disk I/O error"))).toBe(false);

    const origAll = db.all;
    try {
      (db as any).all = () => { throw new Error("SQLITE_IOERR: simulated disk error"); };
      expect(() => vaultUpsert(net, "HUB_FOLLOW_IO", "brand_new_secret_112233")).toThrow(/SQLITE_IOERR/);
      expect(vaultGetMeta(net, "HUB_FOLLOW_IO")).toBeNull();

      (db as any).all = () => { throw new Error("no such column: description"); };
      const fallbackRes = vaultUpsert(net, "HUB_FOLLOW_LEGACY", "legacy_fixture_secret_112233");
      expect(fallbackRes.version).toBe(1);
    } finally {
      (db as any).all = origAll;
    }

    // ③ network_secrets schema 探测：正常主库健康；缺 description / description_updated_at 的旧表必须报 ok=false
    expect(vaultSchemaHealth.ok).toBe(true);
    expect(checkVaultSchemaColumns(db).ok).toBe(true);

    const legacySqlite = new Database(":memory:");
    try {
      legacySqlite.exec(`
        CREATE TABLE network_secrets (
          network_id TEXT NOT NULL,
          key TEXT NOT NULL,
          ciphertext BLOB NOT NULL,
          iv BLOB NOT NULL,
          tag BLOB NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          fingerprint TEXT,
          delivery_mode TEXT NOT NULL DEFAULT 'disk_0600',
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL,
          PRIMARY KEY (network_id, key)
        );
      `);
      const fakeDb = { get: (sql: string) => legacySqlite.query(sql).get() as any };
      const missing = checkVaultSchemaColumns(fakeDb);
      expect(missing.ok).toBe(false);
      expect(missing.error).toMatch(/description/i);

      legacySqlite.exec("ALTER TABLE network_secrets ADD COLUMN description TEXT");
      const stillMissing = checkVaultSchemaColumns(fakeDb);
      expect(stillMissing.ok).toBe(false);
      expect(stillMissing.error).toMatch(/description_updated_at/i);

      legacySqlite.exec("ALTER TABLE network_secrets ADD COLUMN description_updated_at BIGINT");
      const missingGroup = checkVaultSchemaColumns(fakeDb);
      expect(missingGroup.ok).toBe(false);
      expect(missingGroup.error).toMatch(/group_name/i);

      legacySqlite.exec("ALTER TABLE network_secrets ADD COLUMN group_name TEXT");
      expect(checkVaultSchemaColumns(fakeDb)).toEqual({ ok: true });
    } finally {
      legacySqlite.close();
    }
  });
});
