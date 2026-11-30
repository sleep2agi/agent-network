// ANet Hub — 安全删除保险库密钥与 P1/P2 Review 复现回归测试（Repro A/B/C/E/F/G + Q1）
import "./require-explicit-test-db";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "./db";
import {
  ackSecretGrantsForNode,
  createSecretGrants,
  deleteNetworkSecretWithGrants,
  listSecretAuditLogs,
  listSecretGrants,
  revokeSecretGrant,
  sweepExpiredSecretGrants,
  syncSecretGrantsForNode,
  updateSecretDeliveryMode,
} from "./secret-grants";
import { _resetVaultKeyForTest, vaultDelete, vaultGetMeta, vaultListKeys, vaultSetDeliveryMode, vaultUpsert } from "./vault";

const net = "net_vault_del_test";
const owner = "u_vd_owner";
const admin = "u_vd_admin";
const member = "u_vd_member";

let seq = 0;
const uid = (p: string) => `${p}_${++seq}_${Date.now()}`;

function cleanup() {
  db.run("DROP TRIGGER IF EXISTS trg_fail_secret_audit_test");
  db.run("DELETE FROM hub_provider_configs WHERE network_id = ?1", [net]);
  db.run("DELETE FROM providers WHERE network_id = ?1", [net]);
  db.run("DELETE FROM node_daemon_bindings WHERE network_id = ?1", [net]);
  db.run("DELETE FROM secret_grant_node_states WHERE network_id = ?1", [net]);
  db.run("DELETE FROM secret_audit_logs WHERE network_id = ?1", [net]);
  db.run("DELETE FROM secret_grants WHERE network_id = ?1", [net]);
  db.run("DELETE FROM nodes WHERE network_id = ?1", [net]);
  db.run("DELETE FROM network_members WHERE network_id = ?1", [net]);
  db.run("DELETE FROM networks WHERE network_id = ?1", [net]);
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2, ?3)", [owner, admin, member]);
  process.env.ANET_HUB_SECRET_VAULT_KEY = "77".repeat(32);
  _resetVaultKeyForTest();
  for (const k of vaultListKeys(net)) vaultDelete(net, k);
  db.run("DELETE FROM network_secret_tombstones WHERE network_id = ?1", [net]);
}

function makeNode(id: string, extraSnap: Record<string, unknown> = {}) {
  db.run(
    "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
    [id, net, JSON.stringify({ node_secrets_capable: true, secret_grants_capable: true, ...extraSnap })],
  );
  return id;
}

const human = (userId: string) => ({ userId, isNode: false, networkId: net });
const nodeCaller = (nodeId: string) => ({ ok: true as const, networkId: net, nodeId, alias: nodeId });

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

afterAll(() => {
  cleanup();
});

describe("ANet Hub — 安全删除保险库密钥与 Review P1/P2 回归", () => {
  test("删除密钥自动吊销关联活跃授权、通知节点清理并写入无明文审计日志", () => {
    const secretVal = "ghp_delete_me_never_in_audit_12345";
    vaultUpsert(net, "OLD_PAT", secretVal);
    const n1 = makeNode(uid("node_del"));

    const created = createSecretGrants(human(owner), {
      vault_key: "OLD_PAT",
      target_env_name: "GITHUB_TOKEN",
      targets: [{ target_type: "node", target_id: n1 }],
    });
    expect(created.ok).toBe(true);
    const grantId = (created as any).grants[0].grant_id;

    const sync1 = syncSecretGrantsForNode(nodeCaller(n1), []);
    expect(sync1.ok).toBe(true);
    expect((sync1 as any).upserts.length).toBe(1);

    const del = deleteNetworkSecretWithGrants(human(owner), "OLD_PAT");
    expect(del.ok).toBe(true);
    if (!del.ok) return;
    expect(del.key).toBe("OLD_PAT");
    expect(del.revoked_grants).toBe(1);
    expect(del.notify_aliases).toEqual([n1]);

    expect(vaultListKeys(net)).not.toContain("OLD_PAT");
    const grants = listSecretGrants(human(owner), { vault_key: "OLD_PAT", include_inactive: true });
    expect(grants.ok).toBe(true);
    expect((grants as any).grants[0].status).toBe("revoked");

    const sync2 = syncSecretGrantsForNode(nodeCaller(n1), [{ grant_id: grantId, env_name: "GITHUB_TOKEN", version: 1 }]);
    expect(sync2.ok).toBe(true);
    expect((sync2 as any).upserts.length).toBe(0);
    expect((sync2 as any).deletes.length).toBe(1);
    expect((sync2 as any).deletes[0].env_name).toBe("GITHUB_TOKEN");

    const audit = listSecretAuditLogs(human(owner), { vault_key: "OLD_PAT" });
    expect(audit.ok).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(secretVal);
    expect((audit as any).logs.some((l: any) => l.action === "vault_delete")).toBe(true);

    const delAgain = deleteNetworkSecretWithGrants(human(owner), "OLD_PAT");
    expect(delAgain.ok).toBe(false);
    expect((delAgain as any).error).toBe("vault_key_missing");
  });

  test("若共享 Provider（providers 或 hub_provider_configs）仍在引用该密钥，拒绝删除并返回引用列表", () => {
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
    expect(vaultListKeys(net)).toContain("PROVIDER_IN_USE_KEY");
  });

  test("Q1 权限收紧：删除密钥与 memory_only 降级回 disk_0600 严格仅限 Owner（Admin 与 Member 均拒）", () => {
    vaultUpsert(net, "OWNER_GUARD_KEY", "val_owner_guard");

    // Admin 可以升级为 memory_only，但不能降级回 disk_0600，也不能删除密钥本体
    const upByAdmin = updateSecretDeliveryMode(human(admin), "OWNER_GUARD_KEY", "memory_only");
    expect(upByAdmin.ok).toBe(true);

    const downByAdmin = updateSecretDeliveryMode(human(admin), "OWNER_GUARD_KEY", "disk_0600");
    expect(downByAdmin.ok).toBe(false);
    expect((downByAdmin as any).error).toBe("secret_owner_only");

    const delByAdmin = deleteNetworkSecretWithGrants(human(admin), "OWNER_GUARD_KEY");
    expect(delByAdmin.ok).toBe(false);
    expect((delByAdmin as any).error).toBe("secret_owner_only");

    const delByMember = deleteNetworkSecretWithGrants(human(member), "OWNER_GUARD_KEY");
    expect(delByMember.ok).toBe(false);
    expect((delByMember as any).error).toBe("secret_owner_only");

    const delByNode = deleteNetworkSecretWithGrants({ userId: null, isNode: true, networkId: net }, "OWNER_GUARD_KEY");
    expect(delByNode.ok).toBe(false);
    expect((delByNode as any).error).toBe("user_token_required");

    // Owner 降级与删除均成功
    const downByOwner = updateSecretDeliveryMode(human(owner), "OWNER_GUARD_KEY", "disk_0600");
    expect(downByOwner.ok).toBe(true);
    const delByOwner = deleteNetworkSecretWithGrants(human(owner), "OWNER_GUARD_KEY");
    expect(delByOwner.ok).toBe(true);
  });

  test("Repro A（P1-1）：删后重建同名密钥，版本号单调递增 + 新 grant_id，离线持 v3 旧值的节点必然收到新值", () => {
    vaultUpsert(net, "ROTATE_ME", "old_v1");
    vaultUpsert(net, "ROTATE_ME", "old_v2");
    const v3 = vaultUpsert(net, "ROTATE_ME", "old_v3");
    expect(v3.version).toBe(3);

    const n1 = makeNode(uid("node_repro_a"));
    const g1 = createSecretGrants(human(owner), {
      vault_key: "ROTATE_ME",
      target_env_name: "MY_TOKEN",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any;
    const oldGrantId = g1.grants[0].grant_id;

    // 节点曾同步到 v3 后离线，期间 Owner 删除并重建同名密钥，再重新授权
    expect(deleteNetworkSecretWithGrants(human(owner), "ROTATE_ME").ok).toBe(true);
    const recreated = vaultUpsert(net, "ROTATE_ME", "brand_new_secret");
    expect(recreated.version).toBeGreaterThan(3); // 版本墓碑保证永不归 1

    const g2 = createSecretGrants(human(owner), {
      vault_key: "ROTATE_ME",
      target_env_name: "MY_TOKEN",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any;
    expect(g2.grants[0].grant_id).not.toBe(oldGrantId); // 换新 grant_id

    // 离线节点重连汇报手里仍是 oldGrantId + v3
    const sync = syncSecretGrantsForNode(nodeCaller(n1), [
      { grant_id: oldGrantId, env_name: "MY_TOKEN", version: 3 },
    ]) as any;
    expect(sync.ok).toBe(true);
    expect(sync.upserts.length).toBe(1);
    expect(sync.upserts[0].value).toBe("brand_new_secret");
    expect(sync.upserts[0].grant_id).toBe(g2.grants[0].grant_id);
  });

  test("Repro B（P1-1）：不删只改授权指向另一个低版本 vault_key，换新 grant_id 强制离线节点刷新", () => {
    vaultUpsert(net, "KEY_HIGH", "h1");
    vaultUpsert(net, "KEY_HIGH", "h2");
    vaultUpsert(net, "KEY_HIGH", "h3"); // v3
    vaultUpsert(net, "KEY_LOW", "low_fresh_val"); // v1

    const n1 = makeNode(uid("node_repro_b"));
    const g1 = createSecretGrants(human(owner), {
      vault_key: "KEY_HIGH",
      target_env_name: "SHARED_ENV",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any;
    const oldGrantId = g1.grants[0].grant_id;

    const g2 = createSecretGrants(human(owner), {
      vault_key: "KEY_LOW",
      target_env_name: "SHARED_ENV",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any;
    expect(g2.grants[0].grant_id).not.toBe(oldGrantId);

    const sync = syncSecretGrantsForNode(nodeCaller(n1), [
      { grant_id: oldGrantId, env_name: "SHARED_ENV", version: 3 },
    ]) as any;
    expect(sync.upserts.length).toBe(1);
    expect(sync.upserts[0].value).toBe("low_fresh_val");
    expect(sync.upserts[0].grant_id).toBe(g2.grants[0].grant_id);
  });

  test("Repro C（P1-3）：Daemon 级联授权按子节点分别追踪，1 个子节点删完不代表整条已清理", () => {
    vaultUpsert(net, "DAEMON_KEY", "daemon_secret_v1");
    const d1 = makeNode(uid("daemon_c"), { role: "host_supervisor" });
    const c1 = makeNode(uid("child_c1"));
    const c2 = makeNode(uid("child_c2"));
    const now = Date.now();
    db.run(
      "INSERT INTO node_daemon_bindings(request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at) VALUES(?1,?2,?3,?4,'/tmp/w1','test','active',?5,?5),(?6,?2,?7,?4,'/tmp/w2','test','active',?5,?5)",
      [uid("b"), net, c1, d1, now, uid("b"), c2],
    );

    const g = createSecretGrants(human(owner), {
      vault_key: "DAEMON_KEY",
      targets: [{ target_type: "daemon", target_id: d1 }],
    }) as any;
    const grantId = g.grants[0].grant_id;

    // 只有 c1 同步时，整条仍为 pending_sync（c2 尚未同步）
    ackSecretGrantsForNode(nodeCaller(c1), {
      applied: [{ grant_id: grantId, env_name: "DAEMON_KEY", version: 1, activation: "hot_applied" }],
    });
    let listed = listSecretGrants(human(owner), { vault_key: "DAEMON_KEY" }) as any;
    expect(listed.grants[0].sync_state).toBe("pending_sync");
    expect(listed.grants[0].child_states.length).toBe(2);

    // c2 也同步后，整条才变为 synced
    ackSecretGrantsForNode(nodeCaller(c2), {
      applied: [{ grant_id: grantId, env_name: "DAEMON_KEY", version: 1, activation: "hot_applied" }],
    });
    listed = listSecretGrants(human(owner), { vault_key: "DAEMON_KEY" }) as any;
    expect(listed.grants[0].sync_state).toBe("synced");

    // 撤销后，只有 c1 清理完：整条必须是 pending_revoke，绝不能标为 revoked_cleaned！
    revokeSecretGrant(human(owner), grantId);
    ackSecretGrantsForNode(nodeCaller(c1), {
      deleted: [{ grant_id: grantId, env_name: "DAEMON_KEY", activation: "hot_applied" }],
    });
    listed = listSecretGrants(human(owner), { vault_key: "DAEMON_KEY" }) as any;
    expect(listed.grants[0].sync_state).toBe("pending_revoke");

    // c2 汇报 hot_pending_idle -> 聚合为 revoked_pending_idle
    ackSecretGrantsForNode(nodeCaller(c2), {
      deleted: [{ grant_id: grantId, env_name: "DAEMON_KEY", activation: "hot_pending_idle" }],
    });
    listed = listSecretGrants(human(owner), { vault_key: "DAEMON_KEY" }) as any;
    expect(listed.grants[0].sync_state).toBe("revoked_pending_idle");

    // c2 空闲刷完报 hot_applied -> 全部子节点真清完 -> revoked_cleaned
    ackSecretGrantsForNode(nodeCaller(c2), {
      deleted: [{ grant_id: grantId, env_name: "DAEMON_KEY", activation: "hot_applied" }],
    });
    listed = listSecretGrants(human(owner), { vault_key: "DAEMON_KEY", include_inactive: true }) as any;
    expect(listed.grants[0].sync_state).toBe("revoked_cleaned");
  });

  test("Repro E（P1-2）：删除回执如实区分 hot_pending_idle / next_start / hot_applied，未真清不报 revoked_cleaned", () => {
    vaultUpsert(net, "HONEST_DEL_KEY", "val_e");
    const n1 = makeNode(uid("node_e1"));
    const n2 = makeNode(uid("node_e2"));

    const g = createSecretGrants(human(owner), {
      vault_key: "HONEST_DEL_KEY",
      targets: [
        { target_type: "node", target_id: n1 },
        { target_type: "node", target_id: n2 },
      ],
    }) as any;
    const g1Id = g.grants.find((x: any) => x.target_id === n1).grant_id;
    const g2Id = g.grants.find((x: any) => x.target_id === n2).grant_id;

    ackSecretGrantsForNode(nodeCaller(n1), { applied: [{ grant_id: g1Id, env_name: "HONEST_DEL_KEY", version: 1, activation: "hot_applied" }] });
    ackSecretGrantsForNode(nodeCaller(n2), { applied: [{ grant_id: g2Id, env_name: "HONEST_DEL_KEY", version: 1, activation: "next_start" }] });

    revokeSecretGrant(human(owner), g1Id);
    revokeSecretGrant(human(owner), g2Id);

    // n1 正忙（hot_pending_idle）-> revoked_pending_idle；n2 非热更新（next_start）-> revoked_pending_restart
    ackSecretGrantsForNode(nodeCaller(n1), { deleted: [{ grant_id: g1Id, env_name: "HONEST_DEL_KEY", activation: "hot_pending_idle" }] });
    ackSecretGrantsForNode(nodeCaller(n2), { deleted: [{ grant_id: g2Id, env_name: "HONEST_DEL_KEY", activation: "next_start" }] });

    const activeView = listSecretGrants(human(owner), { vault_key: "HONEST_DEL_KEY" }) as any;
    const row1 = activeView.grants.find((x: any) => x.grant_id === g1Id);
    const row2 = activeView.grants.find((x: any) => x.grant_id === g2Id);
    expect(row1.sync_state).toBe("revoked_pending_idle");
    expect(row2.sync_state).toBe("revoked_pending_restart");

    // n1 空闲后补发 hot_applied -> 升级为真正的 revoked_cleaned
    ackSecretGrantsForNode(nodeCaller(n1), { deleted: [{ grant_id: g1Id, env_name: "HONEST_DEL_KEY", activation: "hot_applied" }] });
    const allView = listSecretGrants(human(owner), { vault_key: "HONEST_DEL_KEY", include_inactive: true }) as any;
    expect(allView.grants.find((x: any) => x.grant_id === g1Id).sync_state).toBe("revoked_cleaned");
  });

  test("Repro F（P2-6）：sweepExpiredSecretGrants 主动扫描到期授权并返回待推送 SSE 节点清单", () => {
    vaultUpsert(net, "TTL_KEY", "ttl_val");
    const n1 = makeNode(uid("node_f"));
    const created = createSecretGrants(human(owner), {
      vault_key: "TTL_KEY",
      targets: [{ target_type: "node", target_id: n1 }],
      ttl_seconds: 60,
    }) as any;
    const grantId = created.grants[0].grant_id;

    // 模拟时间推进超过 TTL
    const swept = sweepExpiredSecretGrants(undefined, Date.now() + 120_000);
    expect(swept.expiredCount).toBeGreaterThanOrEqual(1);
    expect(swept.notices.some(n => n.grantId === grantId && n.alias === n1 && n.networkId === net)).toBe(true);
  });

  test("Repro G（P2-5）：删除操作全流程在事务内，审计日志写入失败时整笔删除与吊销自动回滚", () => {
    vaultUpsert(net, "TX_KEY", "tx_secret_val");
    const n1 = makeNode(uid("node_g"));
    const g = createSecretGrants(human(owner), {
      vault_key: "TX_KEY",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any;
    const grantId = g.grants[0].grant_id;

    // 注入 SQLite 触发器模拟 vault_delete 审计写入失败
    db.exec(`
      CREATE TRIGGER trg_fail_secret_audit_test
      BEFORE INSERT ON secret_audit_logs
      WHEN NEW.action = 'vault_delete'
      BEGIN
        SELECT RAISE(ABORT, 'simulated_audit_disk_full');
      END;
    `);

    expect(() => deleteNetworkSecretWithGrants(human(owner), "TX_KEY")).toThrow(/simulated_audit_disk_full/);

    // 事务已回滚：密钥仍在保险库，关联授权仍为 active
    expect(vaultListKeys(net)).toContain("TX_KEY");
    const grants = listSecretGrants(human(owner), { vault_key: "TX_KEY" }) as any;
    expect(grants.grants.find((x: any) => x.grant_id === grantId).status).toBe("active");

    db.run("DROP TRIGGER IF EXISTS trg_fail_secret_audit_test");
  });

  test("Repro H & J（P1-①）：离线节点撤销→重授→再撤销不误报 revoked_cleaned；旧清理回执不伤新 active 授权", () => {
    vaultUpsert(net, "REPRO_H_KEY", "val_h_1");
    const n1 = makeNode(uid("node_h"));

    // 1. 建授权并同步
    const g1 = (createSecretGrants(human(owner), {
      vault_key: "REPRO_H_KEY",
      target_env_name: "ENV_H",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any).grants[0].grant_id;
    ackSecretGrantsForNode(nodeCaller(n1), {
      boot_id: "boot_h1",
      applied: [{ grant_id: g1, env_name: "ENV_H", version: 1, activation: "hot_applied" }],
    });

    // 2. 离线撤销 -> pending_revoke -> 重新授权（旧行标 superseded 绝不删！）-> 再撤销
    revokeSecretGrant(human(owner), g1);
    const g2 = (createSecretGrants(human(owner), {
      vault_key: "REPRO_H_KEY",
      target_env_name: "ENV_H",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any).grants[0].grant_id;
    expect(g2).not.toBe(g1);

    // Repro J：若在 g2 active 时收到旧 g1 的迟到清理回执，只清 g1，绝不把 g2 标非 active，且 active 排首位
    const lateAck = ackSecretGrantsForNode(nodeCaller(n1), {
      boot_id: "boot_h1",
      deleted: [{ grant_id: g1, env_name: "ENV_H", activation: "hot_applied" }],
    }) as any;
    expect(lateAck.acked).toBe(1);
    const afterJ = listSecretGrants(human(owner), { vault_key: "REPRO_H_KEY", include_inactive: true }) as any;
    expect(afterJ.grants[0].grant_id).toBe(g2);
    expect(afterJ.grants[0].status).toBe("active");

    // 现在测 Repro H 完整路径（用独立节点 n2）：同步 -> 撤销 -> 重授 -> 再撤销，全过程绝不出现 revoked_cleaned
    const n2 = makeNode(uid("node_h2"));
    const h1 = (createSecretGrants(human(owner), {
      vault_key: "REPRO_H_KEY",
      target_env_name: "ENV_H2",
      targets: [{ target_type: "node", target_id: n2 }],
    }) as any).grants[0].grant_id;
    ackSecretGrantsForNode(nodeCaller(n2), {
      boot_id: "boot_h2",
      applied: [{ grant_id: h1, env_name: "ENV_H2", version: 1, activation: "hot_applied" }],
    });
    revokeSecretGrant(human(owner), h1);
    const h2 = (createSecretGrants(human(owner), {
      vault_key: "REPRO_H_KEY",
      target_env_name: "ENV_H2",
      targets: [{ target_type: "node", target_id: n2 }],
    }) as any).grants[0].grant_id;
    revokeSecretGrant(human(owner), h2);

    const allH = listSecretGrants(human(owner), { target_id: n2, include_inactive: true }) as any;
    const defaultH = listSecretGrants(human(owner), { target_id: n2 }) as any;
    expect(allH.grants.some((x: any) => x.sync_state === "revoked_cleaned")).toBe(false);
    expect(defaultH.grants.length).toBeGreaterThanOrEqual(1);

    // 节点上线后 Hub 仍下发删 h1；节点确认 hot_applied 后两条全部收敛为 revoked_cleaned
    const sync = syncSecretGrantsForNode(nodeCaller(n2), [{ grant_id: h1, env_name: "ENV_H2", version: 1 }], { bootId: "boot_h2" }) as any;
    expect(sync.deletes.length).toBe(1);
    ackSecretGrantsForNode(nodeCaller(n2), {
      boot_id: "boot_h2",
      deleted: [{ grant_id: h1, env_name: "ENV_H2", activation: "hot_applied" }],
    });
    const allCleaned = listSecretGrants(human(owner), { target_id: n2, include_inactive: true }) as any;
    expect(allCleaned.grants.every((x: any) => x.sync_state === "revoked_cleaned")).toBe(true);
  });

  test("Repro I（P1-①）：已同步授权改为 memory_only 后离线撤销，保留节点持值事实，绝不误报 revoked_cleaned", () => {
    vaultUpsert(net, "REPRO_I_KEY", "val_i_1");
    const n1 = makeNode(uid("node_i"));
    const g1 = (createSecretGrants(human(owner), {
      vault_key: "REPRO_I_KEY",
      target_env_name: "ENV_I",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any).grants[0].grant_id;
    ackSecretGrantsForNode(nodeCaller(n1), {
      boot_id: "boot_i1",
      applied: [{ grant_id: g1, env_name: "ENV_I", version: 1, activation: "hot_applied" }],
    });

    // 改为 memory_only（不清空 synced_version，而是用 synced_delivery_mode 标示需重发）
    const upgraded = createSecretGrants(human(owner), {
      vault_key: "REPRO_I_KEY",
      target_env_name: "ENV_I",
      delivery_mode: "memory_only",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any;
    expect(upgraded.grants[0].sync_state).toBe("pending_sync");

    // 节点离线期间撤销 -> 磁盘仍有旧值 -> 必须是 pending_revoke，绝非 revoked_cleaned
    revokeSecretGrant(human(owner), g1);
    const listed = listSecretGrants(human(owner), { target_id: n1, include_inactive: true }) as any;
    expect(listed.grants[0].sync_state).toBe("pending_revoke");
  });

  test("Repro K（P1-②）：委托新启动器 boot_id 变化且本地无记录时自动收敛；同进程重连不误收", () => {
    vaultUpsert(net, "REPRO_K_KEY", "val_k_1");
    const nRestart = makeNode(uid("node_k_restart"), { secret_grants_capable: true, launcher_secrets_delegated: true });
    const nBusy = makeNode(uid("node_k_busy"), { secret_grants_capable: true, launcher_secrets_delegated: true });
    const nMem = makeNode(uid("node_k_mem"), { secret_grants_capable: true, launcher_secrets_delegated: true });

    const gR = (createSecretGrants(human(owner), {
      vault_key: "REPRO_K_KEY",
      target_env_name: "ENV_KR",
      targets: [{ target_type: "node", target_id: nRestart }],
    }) as any).grants[0].grant_id;
    const gB = (createSecretGrants(human(owner), {
      vault_key: "REPRO_K_KEY",
      target_env_name: "ENV_KB",
      targets: [{ target_type: "node", target_id: nBusy }],
    }) as any).grants[0].grant_id;
    const gM = (createSecretGrants(human(owner), {
      vault_key: "REPRO_K_KEY",
      target_env_name: "ENV_KM",
      delivery_mode: "memory_only",
      targets: [{ target_type: "node", target_id: nMem }],
    }) as any).grants[0].grant_id;

    ackSecretGrantsForNode(nodeCaller(nRestart), { boot_id: "boot_1", applied: [{ grant_id: gR, env_name: "ENV_KR", version: 1, activation: "next_start" }] });
    ackSecretGrantsForNode(nodeCaller(nBusy), { boot_id: "boot_1", applied: [{ grant_id: gB, env_name: "ENV_KB", version: 1, activation: "hot_applied" }] });
    ackSecretGrantsForNode(nodeCaller(nMem), { boot_id: "boot_1", applied: [{ grant_id: gM, env_name: "ENV_KM", version: 1, delivery_mode: "memory_only", activation: "hot_applied" }] });

    deleteNetworkSecretWithGrants(human(owner), "REPRO_K_KEY");
    ackSecretGrantsForNode(nodeCaller(nRestart), { boot_id: "boot_1", deleted: [{ grant_id: gR, env_name: "ENV_KR", activation: "next_start" }] });
    ackSecretGrantsForNode(nodeCaller(nBusy), { boot_id: "boot_1", deleted: [{ grant_id: gB, env_name: "ENV_KB", activation: "hot_pending_idle" }] });

    // 同进程 SSE 重连（boot_id 未变）绝不误判为已重启清理
    syncSecretGrantsForNode(nodeCaller(nRestart), [], { bootId: "boot_1" });
    syncSecretGrantsForNode(nodeCaller(nBusy), [], { bootId: "boot_1" });
    syncSecretGrantsForNode(nodeCaller(nMem), [], { bootId: "boot_1" });
    expect((listSecretGrants(human(owner), { target_id: nRestart, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_restart");
    expect((listSecretGrants(human(owner), { target_id: nBusy, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_idle");
    expect((listSecretGrants(human(owner), { target_id: nMem, include_inactive: true }) as any).grants[0].sync_state).toBe("pending_revoke");

    // 真实重启后带上新 boot_id = "boot_2" 且本地清单为空 -> 三者全部收敛为 revoked_cleaned
    syncSecretGrantsForNode(nodeCaller(nRestart), [], { bootId: "boot_2" });
    syncSecretGrantsForNode(nodeCaller(nBusy), [], { bootId: "boot_2" });
    syncSecretGrantsForNode(nodeCaller(nMem), [], { bootId: "boot_2" });
    expect((listSecretGrants(human(owner), { target_id: nRestart, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_cleaned");
    expect((listSecretGrants(human(owner), { target_id: nBusy, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_cleaned");
    expect((listSecretGrants(human(owner), { target_id: nMem, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_cleaned");
  });

  test("Repro L（P2-④）：memory_only 密钥删后重建自动沿用高敏纯内存策略", () => {
    vaultUpsert(net, "REPRO_L_KEY", "val_l_1");
    vaultSetDeliveryMode(net, "REPRO_L_KEY", "memory_only");
    deleteNetworkSecretWithGrants(human(owner), "REPRO_L_KEY");
    vaultUpsert(net, "REPRO_L_KEY", "val_l_2");
    expect(vaultGetMeta(net, "REPRO_L_KEY")?.delivery_mode).toBe("memory_only");
  });

  test("Repro S（P1）：下发密钥后 apply ACK 丢失，离线撤销仍保留 pending_revoke 且默认列表可见", () => {
    vaultUpsert(net, "REPRO_S_KEY", "val_s_1");
    const n1 = makeNode(uid("node_s"), { secret_grants_capable: true, launcher_secrets_delegated: true });
    const g1 = (createSecretGrants(human(owner), {
      vault_key: "REPRO_S_KEY",
      target_env_name: "ENV_S",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any).grants[0].grant_id;

    // 节点拉取拿走了明文/密文，但 apply ACK 丢失
    const sync = syncSecretGrantsForNode(nodeCaller(n1), [], { bootId: "boot_s1" }) as any;
    expect(sync.upserts.length).toBe(1);

    // 离线撤销：Hub 已记录 dispatched_version > 0，必须报 pending_revoke 且留在默认列表
    revokeSecretGrant(human(owner), g1);
    const allS = listSecretGrants(human(owner), { target_id: n1, include_inactive: true }) as any;
    const shownS = listSecretGrants(human(owner), { target_id: n1 }) as any;
    expect(allS.grants[0].sync_state).toBe("pending_revoke");
    expect(shownS.grants.length).toBe(1);

    // 同进程重连不误收敛；确认 delete ACK 后才收敛为 revoked_cleaned
    syncSecretGrantsForNode(nodeCaller(n1), [], { bootId: "boot_s1" });
    expect((listSecretGrants(human(owner), { target_id: n1, include_inactive: true }) as any).grants[0].sync_state).toBe("pending_revoke");
    ackSecretGrantsForNode(nodeCaller(n1), { boot_id: "boot_s1", deleted: [{ grant_id: g1, env_name: "ENV_S", activation: "hot_applied" }] });
    expect((listSecretGrants(human(owner), { target_id: n1, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_cleaned");
  });

  test("Repro X/Y Hub 防护（P1）：旧 CLI 启动器与外置长寿服务不因 boot_id 变化误收敛；revoked_shadowed 留在默认列表", () => {
    vaultUpsert(net, "REPRO_XY_KEY", "val_xy_1");
    // 1) 旧 CLI 启动器（有 launched_by_cli_version 但无 launcher_secrets_delegated: true）
    const nOldCli = makeNode(uid("node_old_cli"), {
      secret_grants_capable: true,
      launched_by_cli_version: "0.9.0-preview.314",
    });
    // 2) 外置长寿服务（历史已授权节点后改为 external_secret_server: true，如共享 OpenCode / 外置 codex app-server）
    const nExtSrv = makeNode(uid("node_ext_srv"), {
      secret_grants_capable: true,
      launcher_secrets_delegated: true,
    });
    // 3) 吊销时上报 shadowed（外层环境变量遮蔽）
    const nShadow = makeNode(uid("node_shadow"), {
      secret_grants_capable: true,
      launcher_secrets_delegated: true,
    });

    const gOld = (createSecretGrants(human(owner), {
      vault_key: "REPRO_XY_KEY",
      target_env_name: "ENV_XY_1",
      targets: [{ target_type: "node", target_id: nOldCli }],
    }) as any).grants[0].grant_id;
    const gExt = (createSecretGrants(human(owner), {
      vault_key: "REPRO_XY_KEY",
      target_env_name: "ENV_XY_2",
      targets: [{ target_type: "node", target_id: nExtSrv }],
    }) as any).grants[0].grant_id;
    // 授权建立后节点切到外置长寿服务（新授权会直接被 #5867 拒绝，此处验证历史遗留授权仍不误收敛）
    db.run(
      "UPDATE nodes SET config_snapshot = ?1 WHERE node_id = ?2",
      [JSON.stringify({ node_secrets_capable: true, launcher_secrets_delegated: true, external_secret_server: true }), nExtSrv],
    );
    const gSh = (createSecretGrants(human(owner), {
      vault_key: "REPRO_XY_KEY",
      target_env_name: "ENV_XY_3",
      targets: [{ target_type: "node", target_id: nShadow }],
    }) as any).grants[0].grant_id;

    ackSecretGrantsForNode(nodeCaller(nOldCli), { boot_id: "b1", applied: [{ grant_id: gOld, env_name: "ENV_XY_1", version: 1, activation: "next_start" }] });
    ackSecretGrantsForNode(nodeCaller(nExtSrv), { boot_id: "b1", applied: [{ grant_id: gExt, env_name: "ENV_XY_2", version: 1, activation: "next_start" }] });
    ackSecretGrantsForNode(nodeCaller(nShadow), { boot_id: "b1", applied: [{ grant_id: gSh, env_name: "ENV_XY_3", version: 1, activation: "shadowed" }] });

    deleteNetworkSecretWithGrants(human(owner), "REPRO_XY_KEY");
    ackSecretGrantsForNode(nodeCaller(nOldCli), { boot_id: "b1", deleted: [{ grant_id: gOld, env_name: "ENV_XY_1", activation: "next_start" }] });
    ackSecretGrantsForNode(nodeCaller(nExtSrv), { boot_id: "b1", deleted: [{ grant_id: gExt, env_name: "ENV_XY_2", activation: "next_start" }] });
    ackSecretGrantsForNode(nodeCaller(nShadow), { boot_id: "b1", deleted: [{ grant_id: gSh, env_name: "ENV_XY_3", activation: "shadowed" }] });

    // 换新 boot_id = "b2"（如旧 CLI exit-75 远程重启或外置服务未重启）— 三者均绝不误收敛为 revoked_cleaned！
    syncSecretGrantsForNode(nodeCaller(nOldCli), [], { bootId: "b2" });
    syncSecretGrantsForNode(nodeCaller(nExtSrv), [], { bootId: "b2" });
    syncSecretGrantsForNode(nodeCaller(nShadow), [], { bootId: "b2" });

    expect((listSecretGrants(human(owner), { target_id: nOldCli, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_restart");
    expect((listSecretGrants(human(owner), { target_id: nExtSrv, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_restart");
    const shadowAll = listSecretGrants(human(owner), { target_id: nShadow, include_inactive: true }) as any;
    const shadowDefault = listSecretGrants(human(owner), { target_id: nShadow }) as any;
    expect(shadowAll.grants[0].sync_state).toBe("revoked_shadowed");
    expect(shadowDefault.grants.length).toBe(1);
    expect(shadowDefault.grants[0].sync_state).toBe("revoked_shadowed");
  });

  test("Repro Q & U（P2）：新启动器丢失删除 ACK 后重启可收敛；node 授权被 daemon 授权接管后自动清理旧 revoked 授权", () => {
    vaultUpsert(net, "REPRO_QU_KEY", "val_qu_1");
    // Q: 托管新启动器（launcher_secrets_delegated: true）删盘但丢 ACK，同 boot_id 不收，新 boot_id 收敛
    const nQ = makeNode(uid("node_q"), { secret_grants_capable: true, launched_by_cli_version: "0.9.0-preview.315", launcher_secrets_delegated: true });
    const gQ = (createSecretGrants(human(owner), {
      vault_key: "REPRO_QU_KEY",
      target_env_name: "ENV_Q",
      targets: [{ target_type: "node", target_id: nQ }],
    }) as any).grants[0].grant_id;
    ackSecretGrantsForNode(nodeCaller(nQ), { boot_id: "bq1", applied: [{ grant_id: gQ, env_name: "ENV_Q", version: 1, delivery_mode: "disk_0600", activation: "hot_applied" }] });
    revokeSecretGrant(human(owner), gQ);
    syncSecretGrantsForNode(nodeCaller(nQ), [], { bootId: "bq1" });
    expect((listSecretGrants(human(owner), { target_id: nQ, include_inactive: true }) as any).grants[0].sync_state).toBe("pending_revoke");
    syncSecretGrantsForNode(nodeCaller(nQ), [], { bootId: "bq2" });
    expect((listSecretGrants(human(owner), { target_id: nQ, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_cleaned");

    // U: node 授权撤销后同一环境变量由 daemon 授权接管，子节点确认新授权 hot_applied 后旧 node 授权收敛为 revoked_cleaned
    const daemonId = makeNode(uid("daemon_u"), { role: "host_supervisor", secret_grants_capable: true });
    const childId = makeNode(uid("child_u"), { secret_grants_capable: true, launcher_secrets_delegated: true });
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', 1, 1)`,
      [uid("req_u"), net, childId, daemonId, owner],
    );
    const gNode = (createSecretGrants(human(owner), {
      vault_key: "REPRO_QU_KEY",
      target_env_name: "ENV_U",
      targets: [{ target_type: "node", target_id: childId }],
    }) as any).grants[0].grant_id;
    ackSecretGrantsForNode(nodeCaller(childId), { boot_id: "bu1", applied: [{ grant_id: gNode, env_name: "ENV_U", version: 1, activation: "hot_applied" }] });
    const gDaemon = (createSecretGrants(human(owner), {
      vault_key: "REPRO_QU_KEY",
      target_env_name: "ENV_U",
      targets: [{ target_type: "daemon", target_id: daemonId }],
    }) as any).grants[0].grant_id;
    revokeSecretGrant(human(owner), gNode);
    ackSecretGrantsForNode(nodeCaller(childId), { boot_id: "bu1", applied: [{ grant_id: gDaemon, env_name: "ENV_U", version: 1, activation: "hot_applied" }] });
    const allU = listSecretGrants(human(owner), { target_id: childId, include_inactive: true }) as any;
    expect(allU.grants.find((x: any) => x.grant_id === gNode)?.sync_state).toBe("revoked_cleaned");
  });

  test("Repro AA & AB（fail-closed）：缺少 launcher_secrets_delegated 或无 config_snapshot 的节点，换 boot_id 绝不自动收敛", () => {
    vaultUpsert(net, "REPRO_AA_KEY", "val_aa_1");
    // AA: 无 launched_by_cli_version 也无 launcher_secrets_delegated（如早于 2026-11-10 的旧 CLI 或裸起）
    const nAA = makeNode(uid("node_aa"), { secret_grants_capable: true });
    // AB: 授权后 config_snapshot 缺失（变为 NULL）
    const nAB = makeNode(uid("node_ab"), { secret_grants_capable: true });

    const gAA = (createSecretGrants(human(owner), {
      vault_key: "REPRO_AA_KEY",
      target_env_name: "ENV_AA",
      targets: [{ target_type: "node", target_id: nAA }],
    }) as any).grants[0].grant_id;
    const gAB = (createSecretGrants(human(owner), {
      vault_key: "REPRO_AA_KEY",
      target_env_name: "ENV_AB",
      targets: [{ target_type: "node", target_id: nAB }],
    }) as any).grants[0].grant_id;

    ackSecretGrantsForNode(nodeCaller(nAA), { boot_id: "b1", applied: [{ grant_id: gAA, env_name: "ENV_AA", version: 1, activation: "next_start" }] });
    ackSecretGrantsForNode(nodeCaller(nAB), { boot_id: "b1", applied: [{ grant_id: gAB, env_name: "ENV_AB", version: 1, activation: "next_start" }] });
    db.run("UPDATE nodes SET config_snapshot = NULL WHERE node_id = ?1", [nAB]);
    deleteNetworkSecretWithGrants(human(owner), "REPRO_AA_KEY");
    ackSecretGrantsForNode(nodeCaller(nAA), { boot_id: "b1", deleted: [{ grant_id: gAA, env_name: "ENV_AA", activation: "next_start" }] });
    ackSecretGrantsForNode(nodeCaller(nAB), { boot_id: "b1", deleted: [{ grant_id: gAB, env_name: "ENV_AB", activation: "next_start" }] });

    // 即使换新 boot_id = "b2" 且本地清单为空，仍保持 revoked_pending_restart，绝不误收敛为 revoked_cleaned
    syncSecretGrantsForNode(nodeCaller(nAA), [], { bootId: "b2" });
    syncSecretGrantsForNode(nodeCaller(nAB), [], { bootId: "b2" });
    expect((listSecretGrants(human(owner), { target_id: nAA, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_restart");
    expect((listSecretGrants(human(owner), { target_id: nAB, include_inactive: true }) as any).grants[0].sync_state).toBe("revoked_pending_restart");
  });

  test("#5867 P1-①②③（能力门禁 + Repro BA + Repro BB）：按 secret_grants_capable 判不支持、切外置后报 unsupported 且可清理、撤销/删除/到期仍通知已变外置子节点", () => {
    vaultUpsert(net, "HARDEN_5867_KEY", "val_5867_1");
    const nValid = makeNode(uid("node_valid_5867"), { launcher_secrets_delegated: true });
    const nExtFlag = makeNode(uid("node_ext_flag"), { external_secret_server: true });
    const nCodexExt = makeNode(uid("node_codex_ext"), { flags: { codexAppServerUrl: "ws://127.0.0.1:4500" } });
    const nOcShared = makeNode(uid("node_oc_shared"), { flags: { opencodeSharedServerUrl: "http://127.0.0.1:4096" } });
    const nOcBorrowed = makeNode(uid("node_oc_borrowed"), { flags: { opencodeBorrowedV1: true } });

    // 生产真实无 agent-node 的 runtime（无 secret_grants_capable）：claude-code / tmwork-opencode-plugin / dsh
    const mkIncapable = (rt: string) => {
      const id = uid(`node_${rt.replace(/[^a-z0-9]/g, "_")}`);
      db.run(
        "INSERT INTO nodes(node_id,node_name,alias,network_id,runtime,config_snapshot) VALUES(?1,?1,?1,?2,?3,?4)",
        [id, net, rt, JSON.stringify({})],
      );
      return id;
    };
    const nClaudeCode = mkIncapable("claude-code");
    const nTmPlugin = mkIncapable("tmwork-opencode-plugin");
    const nDsh = mkIncapable("dsh");

    // 1) 每个不支持节点都必须拒绝并携带准确 reason
    for (const [id, wantReason] of [
      [nExtFlag, "external_secret_server_unsupported"],
      [nCodexExt, "external_secret_server_unsupported"],
      [nOcShared, "external_secret_server_unsupported"],
      [nOcBorrowed, "external_secret_server_unsupported"],
      [nClaudeCode, "secret_grants_not_capable"],
      [nTmPlugin, "secret_grants_not_capable"],
      [nDsh, "secret_grants_not_capable"],
    ] as const) {
      const res = createSecretGrants(human(owner), {
        vault_key: "HARDEN_5867_KEY",
        target_env_name: "ENV_5867",
        targets: [{ target_type: "node", target_id: id }],
      }) as any;
      expect(res.ok).toBe(false);
      expect(res.error).toBe("grant_target_unsupported");
      expect(res.target_id).toBe(id);
      expect(res.reason).toBe(wantReason);
    }

    // 2) 混合有效目标与不支持目标必须原子失败（零部分写入）
    const mixed = createSecretGrants(human(owner), {
      vault_key: "HARDEN_5867_KEY",
      target_env_name: "ENV_5867",
      targets: [
        { target_type: "node", target_id: nValid },
        { target_type: "node", target_id: nClaudeCode },
      ],
    }) as any;
    expect(mixed.ok).toBe(false);
    expect(mixed.error).toBe("grant_target_unsupported");
    expect((listSecretGrants(human(owner), { vault_key: "HARDEN_5867_KEY", include_inactive: true }) as any).grants).toEqual([]);

    // 3) Repro BA：节点先 synced，后切换为外置服务 -> 立即报 unsupported（绝不报 synced），删完回执后 synced_version 归零且仍报 unsupported
    const nBa = makeNode(uid("node_ba"), { launcher_secrets_delegated: true });
    const gBa = (createSecretGrants(human(owner), {
      vault_key: "HARDEN_5867_KEY",
      target_env_name: "ENV_BA",
      targets: [{ target_type: "node", target_id: nBa }],
    }) as any).grants[0].grant_id;
    syncSecretGrantsForNode(nodeCaller(nBa), [], { bootId: "ba1" });
    ackSecretGrantsForNode(nodeCaller(nBa), {
      boot_id: "ba1",
      applied: [{ grant_id: gBa, env_name: "ENV_BA", version: 1, activation: "hot_applied" }],
    });
    expect((listSecretGrants(human(owner), { target_id: nBa }) as any).grants[0].sync_state).toBe("synced");

    // 节点变成外置服务
    db.run(
      "UPDATE nodes SET config_snapshot = ?1 WHERE node_id = ?2",
      [JSON.stringify({ node_secrets_capable: true, external_secret_server: true }), nBa],
    );
    expect((listSecretGrants(human(owner), { target_id: nBa }) as any).grants[0].sync_state).toBe("unsupported");

    const syncBa = syncSecretGrantsForNode(nodeCaller(nBa), [
      { grant_id: gBa, env_name: "ENV_BA", version: 1 },
    ], { bootId: "ba2" }) as any;
    expect(syncBa.upserts).toEqual([]);
    expect(syncBa.deletes).toEqual([{ grant_id: gBa, env_name: "ENV_BA" }]);

    const ackBa = ackSecretGrantsForNode(nodeCaller(nBa), {
      boot_id: "ba2",
      deleted: [{ grant_id: gBa, env_name: "ENV_BA", activation: "next_start" }],
    }) as any;
    expect(ackBa.acked).toBe(1);
    const afterBa = (listSecretGrants(human(owner), { target_id: nBa }) as any).grants[0];
    expect(afterBa.sync_state).toBe("unsupported");
    expect(afterBa.synced_version).toBe(0);

    // 4) Repro BB：子节点先收到 Daemon 授权、后变外置 -> 撤销 / 删除 / 到期通知绝不漏掉该子节点
    const daemonId = makeNode(uid("daemon_5867"), { role: "host_supervisor" });
    const nChildBb = makeNode(uid("child_bb"), { launcher_secrets_delegated: true });
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', 1, 1),
              (?6, ?2, ?7, ?4, '/tmp', ?5, 'active', 1, 1),
              (?8, ?2, ?9, ?4, '/tmp', ?5, 'active', 1, 1)`,
      [uid("req_bb"), net, nChildBb, daemonId, owner, uid("req_ext"), nCodexExt, uid("req_cc"), nClaudeCode],
    );
    // 建授权时只通知具备能力的子节点（不通知外置/无能力节点）
    const dg = createSecretGrants(human(owner), {
      vault_key: "HARDEN_5867_KEY",
      target_env_name: "ENV_BB",
      targets: [{ target_type: "daemon", target_id: daemonId }],
    }) as any;
    expect(dg.ok).toBe(true);
    expect(dg.notify_aliases).toEqual([nChildBb]);
    const gDaemonId = dg.grants[0].grant_id;

    // 子节点同步并 ACK
    expect((syncSecretGrantsForNode(nodeCaller(nChildBb), []) as any).upserts.length).toBe(1);
    ackSecretGrantsForNode(nodeCaller(nChildBb), {
      boot_id: "bb1",
      applied: [{ grant_id: gDaemonId, env_name: "ENV_BB", version: 1, activation: "hot_applied" }],
    });

    // 子节点变成外置服务 -> 撤销该 Daemon 授权必须仍通知 nChildBb
    db.run(
      "UPDATE nodes SET config_snapshot = ?1 WHERE node_id = ?2",
      [JSON.stringify({ node_secrets_capable: true, external_secret_server: true }), nChildBb],
    );
    const revBb = revokeSecretGrant(human(owner), gDaemonId) as any;
    expect(revBb.ok).toBe(true);
    expect(revBb.notify_aliases).toContain(nChildBb);

    // 再验证：到期扫描与删除密钥路径同样包含已变外置的有状态子节点
    vaultUpsert(net, "HARDEN_BB_DEL", "val_bb_del");
    const nChildBb2 = makeNode(uid("child_bb2"), { launcher_secrets_delegated: true });
    const daemonId2 = makeNode(uid("daemon_bb2"), { role: "host_supervisor" });
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', 1, 1)`,
      [uid("req_bb2"), net, nChildBb2, daemonId2, owner],
    );
    const dg2 = createSecretGrants(human(owner), {
      vault_key: "HARDEN_BB_DEL",
      target_env_name: "ENV_BB2",
      targets: [{ target_type: "daemon", target_id: daemonId2 }],
      ttl_seconds: 60,
    }) as any;
    ackSecretGrantsForNode(nodeCaller(nChildBb2), {
      boot_id: "bb2",
      applied: [{ grant_id: dg2.grants[0].grant_id, env_name: "ENV_BB2", version: 1, activation: "hot_applied" }],
    });
    db.run(
      "UPDATE nodes SET config_snapshot = ?1 WHERE node_id = ?2",
      [JSON.stringify({ node_secrets_capable: true, external_secret_server: true }), nChildBb2],
    );
    // 验证 deleteNetworkSecretWithGrants 包含 nChildBb2
    const delBb2 = deleteNetworkSecretWithGrants(human(owner), "HARDEN_BB_DEL") as any;
    expect(delBb2.ok).toBe(true);
    expect(delBb2.notify_aliases).toContain(nChildBb2);

    // 验证 sweepExpiredSecretGrants 包含已变外置的有状态子节点
    vaultUpsert(net, "HARDEN_BB_EXP", "val_bb_exp");
    const nChildBb3 = makeNode(uid("child_bb3"), { launcher_secrets_delegated: true });
    const daemonId3 = makeNode(uid("daemon_bb3"), { role: "host_supervisor" });
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', 1, 1)`,
      [uid("req_bb3"), net, nChildBb3, daemonId3, owner],
    );
    const dg3 = createSecretGrants(human(owner), {
      vault_key: "HARDEN_BB_EXP",
      target_env_name: "ENV_BB3",
      targets: [{ target_type: "daemon", target_id: daemonId3 }],
      ttl_seconds: 60,
    }) as any;
    ackSecretGrantsForNode(nodeCaller(nChildBb3), {
      boot_id: "bb3",
      applied: [{ grant_id: dg3.grants[0].grant_id, env_name: "ENV_BB3", version: 1, activation: "hot_applied" }],
    });
    db.run(
      "UPDATE nodes SET config_snapshot = ?1 WHERE node_id = ?2",
      [JSON.stringify({ node_secrets_capable: true, external_secret_server: true }), nChildBb3],
    );
    const swept = sweepExpiredSecretGrants(net, Date.now() + 120_000);
    expect(swept.expiredCount).toBeGreaterThanOrEqual(1);
    expect(swept.notices.map(n => n.alias)).toContain(nChildBb3);
  });

  test("Repro EA / EB / EC / 损坏 JSON：建授权严守能力门禁，但 sync/ack/显示仅在明确外置标志时按不支持处理", () => {
    vaultUpsert(net, "REPRO_E_KEY", "val_e_1");
    const nE = makeNode(uid("node_e"), { launcher_secrets_delegated: true });
    const gE = (createSecretGrants(human(owner), {
      vault_key: "REPRO_E_KEY",
      target_env_name: "ENV_E",
      targets: [{ target_type: "node", target_id: nE }],
    }) as any).grants[0].grant_id;
    syncSecretGrantsForNode(nodeCaller(nE), [], { bootId: "e1" });
    ackSecretGrantsForNode(nodeCaller(nE), {
      boot_id: "e1",
      applied: [{ grant_id: gE, env_name: "ENV_E", version: 1, activation: "hot_applied" }],
    });

    // EA (NULL) / EB (snapshot omitting secret_grants_capable) / 损坏 JSON 均不得返回 deletes，也不得改判 unsupported
    for (const snapVal of [null, JSON.stringify({ model: "gpt-5" }), "{broken-json"]) {
      db.run("UPDATE nodes SET config_snapshot = ?1 WHERE node_id = ?2", [snapVal, nE]);
      const syncRes = syncSecretGrantsForNode(nodeCaller(nE), [
        { grant_id: gE, env_name: "ENV_E", version: 1 },
      ], { bootId: "e1" }) as any;
      expect(syncRes.ok).toBe(true);
      expect(syncRes.deletes).toEqual([]);
      expect((listSecretGrants(human(owner), { target_id: nE }) as any).grants[0].sync_state).toBe("synced");
    }

    // EC：Daemon 子节点无 config_snapshot（心跳尚未到），首次 sync 必须收到 Daemon 授权 upserts 并能 ACK 成功
    const dEc = makeNode(uid("daemon_ec"), { role: "host_supervisor" });
    const cEc = uid("child_ec");
    db.run("INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,NULL)", [cEc, net]);
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', 1, 1)`,
      [uid("req_ec"), net, cEc, dEc, owner],
    );
    const dgEc = createSecretGrants(human(owner), {
      vault_key: "REPRO_E_KEY",
      target_env_name: "ENV_EC",
      targets: [{ target_type: "daemon", target_id: dEc }],
    }) as any;
    expect(dgEc.ok).toBe(true);
    const syncEc = syncSecretGrantsForNode(nodeCaller(cEc), [], { bootId: "ec1" }) as any;
    expect(syncEc.upserts.length).toBe(1);
    const ackEc = ackSecretGrantsForNode(nodeCaller(cEc), {
      boot_id: "ec1",
      applied: [{ grant_id: dgEc.grants[0].grant_id, env_name: "ENV_EC", version: 1, activation: "hot_applied" }],
    }) as any;
    expect(ackEc.acked).toBe(1);
    expect((listSecretGrants(human(owner), { target_id: dEc }) as any).grants[0].sync_state).toBe("synced");
  });
});
