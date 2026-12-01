// #5924 PR A — 保险库密钥分组（group_name）单元测试：规范化、权限、防误贴护栏、反向检查、原子回滚与 schema 探针
import "./require-explicit-test-db";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { checkVaultSchemaColumns, db, vaultSchemaHealth } from "./db";
import { listSecretAuditLogs, updateSecretGroup, updateSecretMeta } from "./secret-grants";
import {
  _resetVaultKeyForTest,
  isMissingGroupNameColumnError,
  MAX_SECRET_GROUP_NAME_LEN,
  normalizeSecretGroupName,
  vaultDelete,
  VaultError,
  vaultGetMeta,
  vaultListKeys,
  vaultUpsert,
} from "./vault";

const net = "net_vault_group_test";
const owner = "u_vgrp_owner";
const admin = "u_vgrp_admin";
const member = "u_vgrp_member";

function cleanup() {
  db.run("DROP TRIGGER IF EXISTS trg_fail_secret_group_audit");
  db.run("DELETE FROM secret_audit_logs WHERE network_id = ?1", [net]);
  db.run("DELETE FROM network_members WHERE network_id = ?1", [net]);
  db.run("DELETE FROM networks WHERE network_id = ?1", [net]);
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2, ?3)", [owner, admin, member]);
  process.env.ANET_HUB_SECRET_VAULT_KEY = "77".repeat(32);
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

describe("#5924 PR A — 保险库密钥分组（group_name）", () => {
  test("normalizeSecretGroupName：NFC、去首尾空白、40 Unicode 码点上限、大小写敏感，且严格拒绝控制/零宽/双向字符（绝不静默删掉）", () => {
    expect(MAX_SECRET_GROUP_NAME_LEN).toBe(40);
    expect(normalizeSecretGroupName(null)).toEqual({ ok: true, value: null });
    expect(normalizeSecretGroupName("")).toEqual({ ok: true, value: null });
    expect(normalizeSecretGroupName("   ")).toEqual({ ok: true, value: null });

    // 非字符串一律拒绝（包括 undefined，防止缺字段时被误清空）
    for (const bad of [undefined, 123, true, {}, []]) {
      expect(normalizeSecretGroupName(bad)).toEqual({ ok: false, error: "invalid_group_name" });
    }

    // NFC 规范化 + 去首尾普通空格 + 大小写敏感
    expect(normalizeSecretGroupName("  Cafe\u0301 组  ")).toEqual({ ok: true, value: "Caf\u00e9 组" });
    expect(normalizeSecretGroupName("GitHub")).toEqual({ ok: true, value: "GitHub" });
    expect(normalizeSecretGroupName("github")).toEqual({ ok: true, value: "github" });

    // 40 个 Unicode code point（含 astral emoji：UTF-16 长度为 80，但码点数为 40）
    const exactly40Emoji = "🔑".repeat(40);
    expect(exactly40Emoji.length).toBe(80);
    expect(normalizeSecretGroupName(exactly40Emoji)).toEqual({ ok: true, value: exactly40Emoji });
    expect(normalizeSecretGroupName("🔑".repeat(41))).toEqual({ ok: false, error: "group_name_too_long" });

    const exactly40Cjk = "分".repeat(40);
    expect(normalizeSecretGroupName(exactly40Cjk)).toEqual({ ok: true, value: exactly40Cjk });
    expect(normalizeSecretGroupName("分".repeat(41))).toEqual({ ok: false, error: "group_name_too_long" });

    // 控制字符 / 零宽字符 / 软连字符 / 双向文字符：必须直接拒绝（绝不静默剥离）
    for (const badChar of [
      "\u0000", "\u0007", "\t", "\n", "\r", "\u001B", "\u007F", "\u0085",
      "\u00AD", "\u061C", "\u200B", "\u200C", "\u200D", "\u200E", "\u200F",
      "\u202A", "\u202E", "\u2060", "\u2066", "\u2069", "\uFEFF",
    ]) {
      expect(normalizeSecretGroupName(`AI${badChar}模型`)).toEqual({ ok: false, error: "invalid_group_name" });
      expect(normalizeSecretGroupName(`${badChar}AI模型`)).toEqual({ ok: false, error: "invalid_group_name" });
    }
  });

  test("Owner 可设置、修改、清空分组，不改 version/updated_at/description；轮换保留分组，删除后重建清空不入墓碑", async () => {
    const v1 = vaultUpsert(net, "HUB_GRP_MAIN", "grp_main_secret_value_001");
    expect(v1.version).toBe(1);
    expect(vaultGetMeta(net, "HUB_GRP_MAIN")?.group_name).toBeNull();

    const descRes = updateSecretMeta(human(owner), "HUB_GRP_MAIN", { description: "主服务说明" }) as any;
    expect(descRes.ok).toBe(true);
    const beforeMeta = vaultGetMeta(net, "HUB_GRP_MAIN")!;

    await new Promise(r => setTimeout(r, 15));
    const set1 = updateSecretGroup(human(owner), "HUB_GRP_MAIN", { group_name: "  AI 模型  " }) as any;
    expect(set1.ok).toBe(true);
    expect(set1.group_name).toBe("AI 模型");
    expect(set1.updated_at).toBe(beforeMeta.updated_at);

    const afterSet1 = vaultGetMeta(net, "HUB_GRP_MAIN")!;
    expect(afterSet1.group_name).toBe("AI 模型");
    expect(afterSet1.version).toBe(1);
    expect(afterSet1.updated_at).toBe(beforeMeta.updated_at);
    expect(afterSet1.description).toBe("主服务说明");
    expect(afterSet1.description_updated_at).toBe(beforeMeta.description_updated_at);

    // 轮换密钥后，分组与描述均保留
    const v2 = vaultUpsert(net, "HUB_GRP_MAIN", "grp_main_secret_value_rotated");
    expect(v2.version).toBe(2);
    expect(vaultGetMeta(net, "HUB_GRP_MAIN")?.group_name).toBe("AI 模型");
    expect(vaultGetMeta(net, "HUB_GRP_MAIN")?.description).toBe("主服务说明");

    // 清空分组（null 与空白字符串）
    const cleared = updateSecretGroup(human(owner), "HUB_GRP_MAIN", { group_name: null }) as any;
    expect(cleared.ok).toBe(true);
    expect(cleared.group_name).toBeNull();
    expect(vaultGetMeta(net, "HUB_GRP_MAIN")?.group_name).toBeNull();
    expect(vaultGetMeta(net, "HUB_GRP_MAIN")?.version).toBe(2);

    const set2 = updateSecretGroup(human(owner), "HUB_GRP_MAIN", { group_name: "测试环境" }) as any;
    expect(set2.ok).toBe(true);
    const clearedByBlank = updateSecretGroup(human(owner), "HUB_GRP_MAIN", { group_name: "   " }) as any;
    expect(clearedByBlank.ok).toBe(true);
    expect(clearedByBlank.group_name).toBeNull();

    // 审计日志记录 secret_meta_update 且不含分组名明文
    const audit = listSecretAuditLogs(human(owner), { vault_key: "HUB_GRP_MAIN" }) as any;
    expect(audit.ok).toBe(true);
    const groupLogs = audit.logs.filter((l: any) => l.action === "secret_meta_update" && String(l.detail ?? "").startsWith("group_"));
    expect(groupLogs.length).toBe(4);
    expect(JSON.stringify(groupLogs)).not.toContain("AI 模型");
    expect(JSON.stringify(groupLogs)).not.toContain("测试环境");

    // 删除密钥后，空分组自然消失；重建同名 key 绝不从墓碑复活 group_name
    expect((updateSecretGroup(human(owner), "HUB_GRP_MAIN", { group_name: "临时分组" }) as any).ok).toBe(true);
    expect(vaultDelete(net, "HUB_GRP_MAIN")).toBe(true);
    vaultUpsert(net, "HUB_GRP_MAIN", "grp_main_secret_recreated_333");
    expect(vaultGetMeta(net, "HUB_GRP_MAIN")?.group_name).toBeNull();
  });

  test("权限隔离：仅 Owner 可改分组，Admin / Member / Node 拒绝；缺失或非法 key 返回对应错误", () => {
    vaultUpsert(net, "HUB_GRP_AUTH", "grp_auth_secret_value_002");

    expect(updateSecretGroup(human(admin), "HUB_GRP_AUTH", { group_name: "运维" })).toEqual({
      ok: false,
      error: "secret_owner_only",
    });
    expect(updateSecretGroup(human(member), "HUB_GRP_AUTH", { group_name: "运维" })).toEqual({
      ok: false,
      error: "secret_owner_only",
    });
    expect(updateSecretGroup({ userId: owner, isNode: true, networkId: net }, "HUB_GRP_AUTH", { group_name: "运维" })).toEqual({
      ok: false,
      error: "user_token_required",
    });
    expect(updateSecretGroup(human(owner), "NO_SUCH_KEY", { group_name: "运维" })).toEqual({
      ok: false,
      error: "vault_key_missing",
    });
    expect(updateSecretGroup(human(owner), "bad-key", { group_name: "运维" })).toEqual({
      ok: false,
      error: "invalid_secret_key",
    });
  });

  test("防误贴护栏：启发式拦截、跨密钥明文比对、主密钥缺失 fail-closed 与 vaultUpsert 反向检查（含 narrow catch）", () => {
    vaultUpsert(net, "HUB_GRP_A", "alpha_grp_secret_111");
    vaultUpsert(net, "HUB_GRP_B", "beta_grp_line1\nbeta_grp_line2");

    // 启发式密钥明文拦截
    for (const suspicious of [
      "sk-proj-abc1234567890XYZ",
      "ghp_1234567890abcdefghij",
      "xai-abcdefghijklmnop123456",
      "AKIAIOSFODNN7EXAMPLE",
      "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6",
      "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
    ]) {
      expect(updateSecretGroup(human(owner), "HUB_GRP_A", { group_name: suspicious })).toEqual({
        ok: false,
        error: "group_name_looks_like_secret",
      });
    }

    // 跨密钥实际明文拦截（含多行折叠）
    expect(updateSecretGroup(human(owner), "HUB_GRP_A", { group_name: "alpha_grp_secret_111" })).toEqual({
      ok: false,
      error: "group_name_contains_secret",
    });
    expect(updateSecretGroup(human(owner), "HUB_GRP_A", { group_name: "beta_grp_line1 beta_grp_line2" })).toEqual({
      ok: false,
      error: "group_name_contains_secret",
    });
    expect(updateSecretGroup(human(owner), "HUB_GRP_A", { group_name: "组 beta_grp_line1beta_grp_line2" })).toEqual({
      ok: false,
      error: "group_name_contains_secret",
    });

    // 反向检查：先设置 group_name，后 vaultUpsert 同值密钥 -> 抛 VaultError(group_name_contains_secret, { conflict_key })
    expect((updateSecretGroup(human(owner), "HUB_GRP_A", { group_name: "future_group_val_8899" }) as any).ok).toBe(true);
    let caught: unknown;
    try {
      vaultUpsert(net, "HUB_GRP_C", "future_group_val_8899");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(VaultError);
    expect((caught as VaultError).code).toBe("group_name_contains_secret");
    expect((caught as VaultError).detail?.conflict_key).toBe("HUB_GRP_A");
    expect(vaultGetMeta(net, "HUB_GRP_C")).toBeNull();

    // isMissingGroupNameColumnError 仅放过缺 group_name 列，绝不吞 IO/锁/其它列错误
    expect(isMissingGroupNameColumnError(new Error("SQLITE_ERROR: no such column: group_name"))).toBe(true);
    expect(isMissingGroupNameColumnError({ code: "42703", message: 'column "group_name" does not exist' })).toBe(true);
    expect(isMissingGroupNameColumnError(new Error("SQLITE_ERROR: no such column: other_col"))).toBe(false);
    expect(isMissingGroupNameColumnError(new Error("SQLITE_BUSY: database is locked"))).toBe(false);
    expect(isMissingGroupNameColumnError(new Error("SQLITE_IOERR: disk I/O error"))).toBe(false);

    const origAll = db.all.bind(db);
    try {
      (db as any).all = (sql: string, ...args: any[]) => {
        if (sql.includes("group_name")) throw new Error("SQLITE_IOERR: simulated disk error");
        return origAll(sql, ...args);
      };
      expect(() => vaultUpsert(net, "HUB_GRP_IO", "brand_new_grp_secret_1122")).toThrow(/SQLITE_IOERR/);
      expect(vaultGetMeta(net, "HUB_GRP_IO")).toBeNull();

      (db as any).all = (sql: string, ...args: any[]) => {
        if (sql.includes("group_name")) throw new Error("no such column: group_name");
        return origAll(sql, ...args);
      };
      const legacyRes = vaultUpsert(net, "HUB_GRP_LEGACY", "legacy_grp_secret_1122");
      expect(legacyRes.version).toBe(1);
    } finally {
      (db as any).all = origAll;
    }

    // 主密钥缺失/错主密钥：设非空 group_name fail-closed，清空允许
    const savedMaster = process.env.ANET_HUB_SECRET_VAULT_KEY;
    try {
      delete process.env.ANET_HUB_SECRET_VAULT_KEY;
      _resetVaultKeyForTest();
      expect(updateSecretGroup(human(owner), "HUB_GRP_A", { group_name: "无主密钥应拒绝" })).toEqual({
        ok: false,
        error: "vault_master_key_missing",
      });

      process.env.ANET_HUB_SECRET_VAULT_KEY = "99".repeat(32);
      _resetVaultKeyForTest();
      expect(updateSecretGroup(human(owner), "HUB_GRP_A", { group_name: "错主密钥应拒绝" })).toEqual({
        ok: false,
        error: "vault_decrypt_failed",
      });

      expect((updateSecretGroup(human(owner), "HUB_GRP_A", { group_name: null }) as any).ok).toBe(true);
      expect(vaultGetMeta(net, "HUB_GRP_A")?.group_name).toBeNull();
    } finally {
      process.env.ANET_HUB_SECRET_VAULT_KEY = savedMaster;
      _resetVaultKeyForTest();
    }
  });

  test("原子事务与 schema 探针：审计失败整笔回滚；旧表缺 group_name 列时 checkVaultSchemaColumns 报不健康", () => {
    vaultUpsert(net, "HUB_GRP_TX", "grp_tx_secret_003");
    db.run(`
      CREATE TRIGGER trg_fail_secret_group_audit
      BEFORE INSERT ON secret_audit_logs
      WHEN NEW.action = 'secret_meta_update'
      BEGIN
        SELECT RAISE(ABORT, 'audit_disk_full');
      END;
    `);
    expect(() => updateSecretGroup(human(owner), "HUB_GRP_TX", { group_name: "不应落库" })).toThrow();
    expect(vaultGetMeta(net, "HUB_GRP_TX")?.group_name).toBeNull();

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
          description TEXT,
          description_updated_at BIGINT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL,
          PRIMARY KEY (network_id, key)
        );
      `);
      const fakeDb = { get: (sql: string) => legacySqlite.query(sql).get() as any };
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
