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
const netB = "net_vault_group_test_b";
const owner = "u_vgrp_owner";
const ownerB = "u_vgrp_owner_b";
const admin = "u_vgrp_admin";
const member = "u_vgrp_member";

function cleanup() {
  db.run("DROP TRIGGER IF EXISTS trg_fail_secret_group_audit");
  db.run("DELETE FROM secret_audit_logs WHERE network_id IN (?1, ?2)", [net, netB]);
  db.run("DELETE FROM network_members WHERE network_id IN (?1, ?2)", [net, netB]);
  db.run("DELETE FROM networks WHERE network_id IN (?1, ?2)", [net, netB]);
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2, ?3, ?4)", [owner, ownerB, admin, member]);
  process.env.ANET_HUB_SECRET_VAULT_KEY = "77".repeat(32);
  _resetVaultKeyForTest();
  for (const n of [net, netB]) {
    for (const k of vaultListKeys(n)) vaultDelete(n, k);
    db.run("DELETE FROM network_secret_tombstones WHERE network_id = ?1", [n]);
  }
}

const human = (userId: string, networkId = net) => ({ userId, isNode: false, networkId });

beforeEach(() => {
  cleanup();
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [owner]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [ownerB]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [admin]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [member]);
  db.run("INSERT INTO networks(network_id,network_name,owner_id) VALUES(?1,?1,?2)", [net, owner]);
  db.run("INSERT INTO networks(network_id,network_name,owner_id) VALUES(?1,?1,?2)", [netB, ownerB]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'owner')", [owner, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'owner')", [ownerB, netB]);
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
      const r = normalizeSecretGroupName(bad) as any;
      expect(r.ok).toBe(false);
      expect(r.error).toBe("invalid_group_name");
      expect(typeof r.message).toBe("string");
      expect(r.message.length).toBeGreaterThan(0);
    }

    // NFC 规范化 + 去首尾普通空格 + 大小写敏感 + 全角半角不拦（由 App 相近组名提示兜住）
    expect(normalizeSecretGroupName("  Cafe\u0301 组  ")).toEqual({ ok: true, value: "Caf\u00e9 组" });
    expect(normalizeSecretGroupName("GitHub")).toEqual({ ok: true, value: "GitHub" });
    expect(normalizeSecretGroupName("github")).toEqual({ ok: true, value: "github" });
    expect(normalizeSecretGroupName("ＧｉｔＨｕｂ")).toEqual({ ok: true, value: "ＧｉｔＨｕｂ" });

    // 40 个 Unicode code point（含 astral emoji：UTF-16 长度为 80，但码点数为 40）
    const exactly40Emoji = "🔑".repeat(40);
    expect(exactly40Emoji.length).toBe(80);
    expect(normalizeSecretGroupName(exactly40Emoji)).toEqual({ ok: true, value: exactly40Emoji });
    const overEmoji = normalizeSecretGroupName("🔑".repeat(41)) as any;
    expect(overEmoji.ok).toBe(false);
    expect(overEmoji.error).toBe("group_name_too_long");
    expect(typeof overEmoji.message).toBe("string");

    const exactly40Cjk = "分".repeat(40);
    expect(normalizeSecretGroupName(exactly40Cjk)).toEqual({ ok: true, value: exactly40Cjk });
    const overCjk = normalizeSecretGroupName("分".repeat(41)) as any;
    expect(overCjk.ok).toBe(false);
    expect(overCjk.error).toBe("group_name_too_long");

    // 按 Unicode 类别拒绝（绝不静默剥离），每类至少一个用例，且返回人话提示：
    const forbiddenByClass: Array<{ cls: string; samples: string[] }> = [
      { cls: "Cc", samples: ["AI\u0000组", "AI\u0007组", "\tAI", "AI\n组", "AI\r组", "AI\u001B组", "AI\u007F组", "AI\u0085组"] },
      { cls: "Cf", samples: ["AI\u00AD组", "AI\u061C组", "AI\u180E组", "AI\u200B组", "AI\u200C组", "AI\u200D组", "研发👨‍👩‍👧‍👦组", "AI\u200E组", "AI\u202E组", "AI\u2060组", "AI\u2061组", "AI\u2062组", "AI\u2063组", "AI\u2064组", "AI\u2066组", "AI\u2069组", "\uFEFFAI", `AI${"\u{E0041}"}组`] },
      { cls: "Cs", samples: ["AI\uD800组", "AI\uDC00组", "\uD800", "\uDC00"] },
      { cls: "Zl", samples: ["AI\u2028组", "\u2028AI"] },
      { cls: "Zp", samples: ["AI\u2029组", "\u2029AI"] },
      { cls: "HangulFillers", samples: ["AI\u115F组", "AI\u1160组", "AI\u3164组", "AI\uFFA0组"] },
    ];
    for (const { samples } of forbiddenByClass) {
      for (const sample of samples) {
        const res = normalizeSecretGroupName(sample) as any;
        expect(res.ok).toBe(false);
        expect(res.error).toBe("invalid_group_name");
        expect(typeof res.message).toBe("string");
        expect(res.message).toContain("分组名");
        expect(res.message).not.toMatch(/surrogate|\\p\{|ZWJ/i);
      }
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

  test("跨网络隔离：两个网络同名密钥，修改 A 的分组绝不改动 B 的 group_name 或整行任意列，反向防泄漏检查也不跨网误杀", () => {
    vaultUpsert(net, "SHARED_CROSS_KEY", "cross_secret_net_a_111");
    vaultUpsert(netB, "SHARED_CROSS_KEY", "cross_secret_net_b_222");
    expect((updateSecretMeta(human(ownerB, netB), "SHARED_CROSS_KEY", { description: "网络B说明" }) as any).ok).toBe(true);
    expect((updateSecretGroup(human(ownerB, netB), "SHARED_CROSS_KEY", { group_name: "网络B原组" }) as any).ok).toBe(true);

    const readFullRow = (networkId: string, key: string) => {
      const row = db.get<any>(
        `SELECT network_id, key, ciphertext, iv, tag, version, fingerprint, delivery_mode,
                description, description_updated_at, group_name, created_at, updated_at
           FROM network_secrets WHERE network_id = ?1 AND key = ?2`,
        networkId, key,
      );
      expect(row).toBeTruthy();
      return {
        ...row,
        ciphertext: Buffer.from(row.ciphertext).toString("hex"),
        iv: Buffer.from(row.iv).toString("hex"),
        tag: Buffer.from(row.tag).toString("hex"),
      };
    };

    const beforeRowB = readFullRow(netB, "SHARED_CROSS_KEY");

    // 修改并清空网络 A 同名密钥的分组
    expect((updateSecretGroup(human(owner, net), "SHARED_CROSS_KEY", { group_name: "网络A新组" }) as any).ok).toBe(true);
    expect(vaultGetMeta(net, "SHARED_CROSS_KEY")?.group_name).toBe("网络A新组");
    expect(readFullRow(netB, "SHARED_CROSS_KEY")).toEqual(beforeRowB);

    expect((updateSecretGroup(human(owner, net), "SHARED_CROSS_KEY", { group_name: null }) as any).ok).toBe(true);
    expect(vaultGetMeta(net, "SHARED_CROSS_KEY")?.group_name).toBeNull();
    expect(readFullRow(netB, "SHARED_CROSS_KEY")).toEqual(beforeRowB);

    // 网络 A 的分组名绝不干扰网络 B 的 vaultUpsert 反向防泄漏检查
    expect((updateSecretGroup(human(owner, net), "SHARED_CROSS_KEY", { group_name: "shared_label_only_in_a" }) as any).ok).toBe(true);
    expect(vaultUpsert(netB, "OTHER_NET_B_KEY", "shared_label_only_in_a").version).toBe(1);
    expect(readFullRow(netB, "SHARED_CROSS_KEY")).toEqual(beforeRowB);
  });
});
