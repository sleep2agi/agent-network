// #5924 PR B — 批量密钥授权（createSecretGrantsBatch）单元测试：
//   - 已有同源保留（unchanged 不改有效期/存储方式/不审/不推 SSE/不触 legacy）
//   - 同名不同源冲突（direct + daemon 继承冲突，绝不覆盖）
//   - Daemon 继承一致性（同 resolveNodeParentDaemon：同源 inherited:true，异源 conflict_source:"daemon"）
//   - 到期 active 授权（sweepExpiredSecretGrants + 格内事务二次检查，绝不丢清理通知）
//   - 单格短事务（审计失败仅回滚单格）、格内重查角色/密钥/节点/.317 策略钩子
//   - 并发锁（同网 409 / 跨网并发允许 / finally 释放）、上限（50/100/200）、20s 截止（not_attempted + finally 刷 SSE）
//   - 唯一索引竞态重试（SQLITE_CONSTRAINT_UNIQUE / PG 23505）与跨网络强隔离
import "./require-explicit-test-db";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "./db";
import {
  createSecretGrants,
  createSecretGrantsBatch,
  isSecretGrantUniqueConstraintError,
  listSecretAuditLogs,
  listSecretGrants,
  setSecretGrantPolicyCheckForTest,
  syncSecretGrantsForNode,
} from "./secret-grants";
import { _resetVaultKeyForTest, vaultDelete, vaultListKeys, vaultUpsert } from "./vault";

const net = "net_batch_grants_unit_a";
const netB = "net_batch_grants_unit_b";
const owner = "u_bg_owner_a";
const admin = "u_bg_admin_a";
const member = "u_bg_member_a";
const ownerB = "u_bg_owner_b";

let seq = 0;
const uid = (p: string) => `${p}_${++seq}_${Date.now()}`;

function cleanup() {
  setSecretGrantPolicyCheckForTest(null);
  db.run("DROP TRIGGER IF EXISTS trg_fail_batch_grant_audit");
  for (const n of [net, netB]) {
    db.run("DELETE FROM network_secret_tombstones WHERE network_id = ?1", [n]);
    db.run("DELETE FROM secret_grant_node_states WHERE network_id = ?1", [n]);
    db.run("DELETE FROM secret_audit_logs WHERE network_id = ?1", [n]);
    db.run("DELETE FROM secret_grants WHERE network_id = ?1", [n]);
    db.run("DELETE FROM node_daemon_bindings WHERE network_id = ?1", [n]);
    db.run("DELETE FROM node_create_requests WHERE network_id = ?1", [n]);
    db.run("DELETE FROM nodes WHERE network_id = ?1", [n]);
    db.run("DELETE FROM network_members WHERE network_id = ?1", [n]);
    db.run("DELETE FROM networks WHERE network_id = ?1", [n]);
  }
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2, ?3, ?4)", [owner, admin, member, ownerB]);
  process.env.ANET_HUB_SECRET_VAULT_KEY = "77".repeat(32);
  _resetVaultKeyForTest();
  for (const n of [net, netB]) {
    for (const k of vaultListKeys(n)) vaultDelete(n, k);
  }
}

function makeNode(
  id: string,
  opts: {
    networkId?: string;
    grantsCapable?: boolean;
    isDaemon?: boolean;
    externalServer?: boolean;
    deliverableKeys?: string[];
  } = {},
) {
  const nId = opts.networkId ?? net;
  db.run(
    "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
    [id, nId, JSON.stringify({
      ...(opts.isDaemon ? { role: "host_supervisor", scoped_secrets_capable: true } : { node_secrets_capable: true }),
      ...(opts.grantsCapable !== false ? { secret_grants_capable: true } : {}),
      ...(opts.externalServer ? { external_secret_server: true } : {}),
      ...(opts.deliverableKeys ? { secret_grants_deliverable_keys: opts.deliverableKeys } : {}),
    })],
  );
  return id;
}

function bindChild(daemonId: string, childId: string, networkId = net, requestedBy = owner) {
  db.run(
    `INSERT INTO node_daemon_bindings
      (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, '/tmp/bg', ?5, 'active', ?6, ?6)`,
    [uid("bind"), networkId, childId, daemonId, requestedBy, Date.now()],
  );
}

const human = (userId: string, networkId = net) => ({ userId, isNode: false, networkId });
const nodeCaller = (nodeId: string, networkId = net) => ({ ok: true as const, networkId, nodeId, alias: nodeId });

beforeEach(() => {
  cleanup();
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [owner]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [admin]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [member]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [ownerB]);
  db.run("INSERT INTO networks(network_id,network_name,owner_id) VALUES(?1,?1,?2)", [net, owner]);
  db.run("INSERT INTO networks(network_id,network_name,owner_id) VALUES(?1,?1,?2)", [netB, ownerB]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'owner')", [owner, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'admin')", [admin, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'member')", [member, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'owner')", [ownerB, netB]);
});

afterAll(cleanup);

describe("#5924 PR B — 批量密钥授权（createSecretGrantsBatch）", () => {
  test("基础矩阵、去重、已有同源 unchanged 不改有效期/存储方式/不审/不推 SSE/不触 legacy、异源冲突跳过", async () => {
    vaultUpsert(net, "KEY_NEW", "val_new_secret_111");
    vaultUpsert(net, "KEY_EXIST", "val_exist_secret_222");
    vaultUpsert(net, "KEY_ALT", "val_alt_secret_333");
    vaultUpsert(net, "KEY_CONFLICT", "val_conflict_secret_444");

    const n1 = makeNode(uid("n_mat"));
    const legacyDaemon = makeNode(uid("d_leg"), { isDaemon: true, grantsCapable: false });

    // 预置 1: n1 已有 KEY_EXIST（带 3600s 有效期与 memory_only）
    const preExist = createSecretGrants(human(owner), {
      vault_key: "KEY_EXIST",
      targets: [{ target_type: "node", target_id: n1 }],
      ttl_seconds: 3600,
      delivery_mode: "memory_only",
    }) as any;
    expect(preExist.ok).toBe(true);
    const origGrantId = preExist.grants[0].grant_id as string;
    const origExpiresAt = preExist.grants[0].expires_at as number;

    // 预置 2: n1 已有 target_env_name = KEY_CONFLICT 但指向 KEY_ALT（别名占用）
    const preConflict = createSecretGrants(human(owner), {
      vault_key: "KEY_ALT",
      target_env_name: "KEY_CONFLICT",
      targets: [{ target_type: "node", target_id: n1 }],
    }) as any;
    expect(preConflict.ok).toBe(true);

    // 预置 3: legacyDaemon 已有 KEY_EXIST
    const preLeg = createSecretGrants(human(owner), {
      vault_key: "KEY_EXIST",
      targets: [{ target_type: "daemon", target_id: legacyDaemon }],
    }) as any;
    expect(preLeg.ok).toBe(true);

    const auditBefore = (listSecretAuditLogs(human(owner), { vault_key: "KEY_EXIST", limit: 100 }) as any).logs.length;

    // 批量提交（包含重复 key/target，应自动去重）
    const res = await createSecretGrantsBatch(human(admin), {
      vault_keys: ["KEY_NEW", "KEY_EXIST", "KEY_CONFLICT", "KEY_NEW"],
      targets: [
        { target_type: "node", target_id: n1 },
        { target_type: "daemon", target_id: legacyDaemon },
        { target_type: "node", target_id: n1 },
      ],
      ttl_seconds: 86400,
      delivery_mode: "disk_0600",
    }) as any;

    expect(res.ok).toBe(true);
    expect(res.summary).toEqual({
      total: 6,
      created: 3,      // (KEY_NEW, n1), (KEY_NEW, legacyDaemon), (KEY_CONFLICT, legacyDaemon)
      unchanged: 2,    // (KEY_EXIST, n1), (KEY_EXIST, legacyDaemon)
      conflicts: 1,    // (KEY_CONFLICT, n1)
      failed: 0,
      not_attempted: 0,
    });
    expect(JSON.stringify(res)).not.toContain("val_new_secret_111");
    expect(JSON.stringify(res)).not.toContain("val_exist_secret_222");

    // 校验 unchanged 单元格：保留原 grant_id / expires_at / delivery_mode，不写审计，legacyDaemon 的 unchanged 不进 legacy_targets
    const existNodeCell = res.results.find((r: any) => r.vault_key === "KEY_EXIST" && r.target_id === n1);
    expect(existNodeCell).toMatchObject({ ok: true, unchanged: true, grant_id: origGrantId });
    const rowExist = db.get<any>("SELECT * FROM secret_grants WHERE grant_id = ?1", origGrantId);
    expect(Number(rowExist.expires_at)).toBe(origExpiresAt);
    expect(rowExist.delivery_mode).toBe("memory_only");

    const auditAfter = (listSecretAuditLogs(human(owner), { vault_key: "KEY_EXIST", limit: 100 }) as any).logs.length;
    expect(auditAfter).toBe(auditBefore);

    // 补充条 #3：不返回顶层 legacy_targets；仅新创建的 legacyDaemon 格带 legacy:true，unchanged 格不带 legacy:true
    expect(res).not.toHaveProperty("legacy_targets");
    const legKeys = (res.results as any[]).filter(r => r.target_id === legacyDaemon && r.legacy === true).map(r => r.vault_key).sort();
    expect(legKeys).toEqual(["KEY_CONFLICT", "KEY_NEW"]);
    const legUnchanged = (res.results as any[]).find(r => r.target_id === legacyDaemon && r.vault_key === "KEY_EXIST");
    expect(legUnchanged).toMatchObject({ ok: true, unchanged: true });
    expect(legUnchanged.legacy).toBeUndefined();

    // 校验冲突格：conflict_vault_key === KEY_ALT, conflict_source === "node"，原授权未被覆盖
    const conflictCell = res.results.find((r: any) => r.vault_key === "KEY_CONFLICT" && r.target_id === n1);
    expect(conflictCell).toMatchObject({
      ok: false,
      error: "target_env_conflict",
      conflict_vault_key: "KEY_ALT",
      conflict_source: "node",
    });
    const activeConflictSlot = db.get<any>(
      "SELECT vault_key FROM secret_grants WHERE network_id = ?1 AND target_type = 'node' AND target_id = ?2 AND target_env_name = 'KEY_CONFLICT' AND status = 'active'",
      net, n1,
    );
    expect(activeConflictSlot.vault_key).toBe("KEY_ALT");

    // 仅给发生新增的在线能力节点发 SSE，去重一次
    expect(res.notify_aliases).toEqual([n1]);

    // 再次只批已存在的 KEY_EXIST 到 n1 -> 0 新增、0 通知、0 legacy
    const noop = await createSecretGrantsBatch(human(owner), {
      vault_keys: ["KEY_EXIST"],
      targets: [
        { target_type: "node", target_id: n1 },
        { target_type: "daemon", target_id: legacyDaemon },
      ],
    }) as any;
    expect(noop.ok).toBe(true);
    expect(noop.summary).toEqual({ total: 2, created: 0, unchanged: 2, conflicts: 0, failed: 0, not_attempted: 0 });
    expect(noop.notify_aliases).toEqual([]);
    expect(noop).not.toHaveProperty("legacy_targets");
    expect((noop.results as any[]).some(r => r.legacy === true)).toBe(false);
  });

  test("补充条 #1 — Node 与 Daemon 继承一致性：Daemon 同源→unchanged+inherited，Daemon 异源→conflict_source:daemon（绝不插节点覆盖）", async () => {
    vaultUpsert(net, "KEY_INHERITED", "val_inh_111");
    vaultUpsert(net, "KEY_D_ORIG", "val_dorig_222");
    vaultUpsert(net, "KEY_D_CONFLICT", "val_dconf_333");
    vaultUpsert(net, "KEY_FRESH", "val_fresh_444");

    const daemonId = makeNode(uid("d_parent"), { isDaemon: true });
    const childId = makeNode(uid("n_child"));
    bindChild(daemonId, childId);

    // Daemon 上有同源 KEY_INHERITED，及异源 (KEY_D_ORIG -> target_env_name=KEY_D_CONFLICT)
    const d1 = createSecretGrants(human(owner), {
      vault_key: "KEY_INHERITED",
      targets: [{ target_type: "daemon", target_id: daemonId }],
    }) as any;
    const d2 = createSecretGrants(human(owner), {
      vault_key: "KEY_D_ORIG",
      target_env_name: "KEY_D_CONFLICT",
      targets: [{ target_type: "daemon", target_id: daemonId }],
    }) as any;
    expect(d1.ok && d2.ok).toBe(true);

    const auditCountBefore = (listSecretAuditLogs(human(owner), { limit: 200 }) as any).logs.length;

    const res = await createSecretGrantsBatch(human(owner), {
      vault_keys: ["KEY_INHERITED", "KEY_D_CONFLICT", "KEY_FRESH"],
      targets: [{ target_type: "node", target_id: childId }],
    }) as any;

    expect(res.ok).toBe(true);
    expect(res.summary).toEqual({ total: 3, created: 1, unchanged: 1, conflicts: 1, failed: 0, not_attempted: 0 });

    const inhCell = res.results.find((r: any) => r.vault_key === "KEY_INHERITED");
    expect(inhCell).toMatchObject({
      ok: true,
      unchanged: true,
      inherited: true,
      grant_id: d1.grants[0].grant_id,
    });
    // 绝不给 childId 额外插一条重复的 node 授权
    const childInhRow = db.get<any>(
      "SELECT * FROM secret_grants WHERE network_id = ?1 AND target_type = 'node' AND target_id = ?2 AND target_env_name = 'KEY_INHERITED' AND status = 'active'",
      net, childId,
    );
    expect(childInhRow).toBeNull();

    const confCell = res.results.find((r: any) => r.vault_key === "KEY_D_CONFLICT");
    expect(confCell).toMatchObject({
      ok: false,
      error: "target_env_conflict",
      conflict_vault_key: "KEY_D_ORIG",
      conflict_source: "daemon",
    });
    // 绝不插节点覆盖行
    const childConfRow = db.get<any>(
      "SELECT * FROM secret_grants WHERE network_id = ?1 AND target_type = 'node' AND target_id = ?2 AND target_env_name = 'KEY_D_CONFLICT' AND status = 'active'",
      net, childId,
    );
    expect(childConfRow).toBeNull();

    // 只有 KEY_FRESH 写入了 1 条审计日志
    const auditCountAfter = (listSecretAuditLogs(human(owner), { limit: 200 }) as any).logs.length;
    expect(auditCountAfter - auditCountBefore).toBe(1);

    // 子节点同步时仍能正确拿到 Daemon 继承的 KEY_INHERITED + KEY_D_ORIG(as KEY_D_CONFLICT) + 节点新增的 KEY_FRESH
    const sync = syncSecretGrantsForNode(nodeCaller(childId), []) as any;
    expect(sync.ok).toBe(true);
    expect(sync.upserts.map((u: any) => `${u.env_name}:${u.vault_key}`).sort()).toEqual([
      "KEY_D_CONFLICT:KEY_D_ORIG",
      "KEY_FRESH:KEY_FRESH",
      "KEY_INHERITED:KEY_INHERITED",
    ]);

    // 批量授予机器（Daemon）时：延后合并解析出的通知列表必须包含本网归属子节点，且绝不把跨网错绑节点纳入通知
    vaultUpsert(net, "KEY_DAEMON_NOTIFY", "val_dnotify_555");
    const foreignNode = makeNode(uid("n_foreign_notify"), { networkId: netB });
    // 即使本网绑定表被异常塞入一条指向 B 网 node_id 的脏行，resolveDaemonChildren 也必须靠 nodes.network_id 拦住
    bindChild(daemonId, foreignNode, net);
    const daemonNotified: string[] = [];
    const dBatch = await createSecretGrantsBatch(
      human(owner),
      {
        vault_keys: ["KEY_DAEMON_NOTIFY"],
        targets: [{ target_type: "daemon", target_id: daemonId }],
      },
      { onFlushNotify: aliases => daemonNotified.push(...aliases) },
    ) as any;
    expect(dBatch.ok).toBe(true);
    expect(dBatch.summary.created).toBe(1);
    expect(daemonNotified).toContain(childId);
    expect(daemonNotified).not.toContain(foreignNode);
  });

  test("补充条 #2 — 已到期 active 授权：入口 sweep 不丢通知；格内到期事务内转 expired 再建新授权", async () => {
    vaultUpsert(net, "KEY_EXP_SWEEP", "val_expsweep_111");
    vaultUpsert(net, "KEY_EXP_MID", "val_expmid_222");
    vaultUpsert(net, "KEY_OTHER", "val_other_333");

    const nSweep = makeNode(uid("n_exps"));
    const nMid = makeNode(uid("n_expm"));

    // 1) 入口前已到期的授权（占着 KEY_EXP_SWEEP 槽位，且另有一条无关已到期授权也要发清理通知）
    const gSweep = createSecretGrants(human(owner), {
      vault_key: "KEY_OTHER",
      target_env_name: "KEY_EXP_SWEEP",
      targets: [{ target_type: "node", target_id: nSweep }],
      ttl_seconds: 60,
    }) as any;
    db.run("UPDATE secret_grants SET expires_at = ?1 WHERE grant_id = ?2", [Date.now() - 5000, gSweep.grants[0].grant_id]);

    // 2) 格内才到期的直接授权（入口 sweep 时尚未到期，执行到该格时已到期）
    const gMid = createSecretGrants(human(owner), {
      vault_key: "KEY_OTHER",
      target_env_name: "KEY_EXP_MID",
      targets: [{ target_type: "node", target_id: nMid }],
      ttl_seconds: 60,
    }) as any;

    // 3) 格内才到期的机器（Daemon）授权：入口 sweep 时尚未到期，进入子节点格前到期 -> 必须转 expired、通知兄弟子节点、并为子节点新建节点授权
    vaultUpsert(net, "KEY_DAEMON_MID_EXP", "val_dmidexp_444");
    const dMidExp = makeNode(uid("d_mid_exp"), { isDaemon: true });
    const nChildExp = makeNode(uid("n_cexp"));
    const nChildSibling = makeNode(uid("n_csib"));
    bindChild(dMidExp, nChildExp);
    bindChild(dMidExp, nChildSibling);
    const gDaemonMid = createSecretGrants(human(owner), {
      vault_key: "KEY_OTHER",
      target_env_name: "KEY_DAEMON_MID_EXP",
      targets: [{ target_type: "daemon", target_id: dMidExp }],
      ttl_seconds: 60,
    }) as any;
    expect(gDaemonMid.ok).toBe(true);

    const res = await createSecretGrantsBatch(
      human(owner),
      {
        vault_keys: ["KEY_EXP_SWEEP", "KEY_EXP_MID", "KEY_DAEMON_MID_EXP"],
        targets: [
          { target_type: "node", target_id: nSweep },
          { target_type: "node", target_id: nMid },
          { target_type: "node", target_id: nChildExp },
        ],
      },
      {
        onBeforeCellForTest: ({ vaultKey, targetId }) => {
          if (vaultKey === "KEY_EXP_MID" && targetId === nMid) {
            db.run("UPDATE secret_grants SET expires_at = ?1 WHERE grant_id = ?2", [Date.now() - 1000, gMid.grants[0].grant_id]);
          }
          if (vaultKey === "KEY_DAEMON_MID_EXP" && targetId === nChildExp) {
            db.run("UPDATE secret_grants SET expires_at = ?1 WHERE grant_id = ?2", [Date.now() - 1000, gDaemonMid.grants[0].grant_id]);
          }
        },
      },
    ) as any;

    expect(res.ok).toBe(true);
    // 直接授权到期槽位被正常新授
    const c1 = res.results.find((r: any) => r.vault_key === "KEY_EXP_SWEEP" && r.target_id === nSweep);
    const c2 = res.results.find((r: any) => r.vault_key === "KEY_EXP_MID" && r.target_id === nMid);
    const c3 = res.results.find((r: any) => r.vault_key === "KEY_DAEMON_MID_EXP" && r.target_id === nChildExp);
    expect(c1).toMatchObject({ ok: true, created: true });
    expect(c2).toMatchObject({ ok: true, created: true });
    expect(c3).toMatchObject({ ok: true, created: true });
    expect(c1.grant_id).not.toBe(gSweep.grants[0].grant_id);
    expect(c2.grant_id).not.toBe(gMid.grants[0].grant_id);
    expect(c3.grant_id).not.toBe(gDaemonMid.grants[0].grant_id);
    // 机器授权行本身必须已转为 expired，且同机器下未在 batch 目标里的兄弟子节点也收到清理通知
    const daemonRowAfter = db.get<{ status: string }>("SELECT status FROM secret_grants WHERE grant_id = ?1", gDaemonMid.grants[0].grant_id);
    expect(daemonRowAfter?.status).toBe("expired");
    expect(res.notify_aliases).toContain(nSweep);
    expect(res.notify_aliases).toContain(nMid);
    expect(res.notify_aliases).toContain(nChildExp);
    expect(res.notify_aliases).toContain(nChildSibling);
  });

  test("单格短事务原子回滚、格内重查角色/密钥/能力/.317 策略钩子、20s 截止与并发锁", async () => {
    vaultUpsert(net, "KEY_1", "val_k1_111");
    vaultUpsert(net, "KEY_2", "val_k2_222");
    vaultUpsert(net, "KEY_3", "val_k3_333");

    const nOk = makeNode(uid("n_ok"));
    const nDeliv = makeNode(uid("n_deliv"), { deliverableKeys: ["KEY_1"] });
    const nExt = makeNode(uid("n_ext"), { externalServer: true });

    // 1) 单格审计失败只回滚该格，不影响其它格
    db.run(`
      CREATE TRIGGER trg_fail_batch_grant_audit
      BEFORE INSERT ON secret_audit_logs
      WHEN NEW.action = 'grant_create' AND NEW.vault_key = 'KEY_2'
      BEGIN
        SELECT RAISE(ABORT, 'simulated_audit_fail_k2');
      END;
    `);
    const resTx = await createSecretGrantsBatch(human(owner), {
      vault_keys: ["KEY_1", "KEY_2", "KEY_3"],
      targets: [
        { target_type: "node", target_id: nOk },
        { target_type: "node", target_id: nDeliv },
        { target_type: "node", target_id: nExt },
      ],
    }) as any;
    db.run("DROP TRIGGER IF EXISTS trg_fail_batch_grant_audit");

    expect(resTx.ok).toBe(true);
    // (KEY_1, nOk) created, (KEY_1, nDeliv) created, (KEY_3, nOk) created;
    // (KEY_2, nOk) audit rollback -> failed; (KEY_2, nDeliv) & (KEY_3, nDeliv) not deliverable -> failed; nExt x3 unsupported -> failed
    expect(resTx.results.find((r: any) => r.vault_key === "KEY_1" && r.target_id === nOk)).toMatchObject({ ok: true, created: true });
    expect(resTx.results.find((r: any) => r.vault_key === "KEY_2" && r.target_id === nOk)).toMatchObject({ ok: false, error: "grant_write_failed" });
    expect(resTx.results.find((r: any) => r.vault_key === "KEY_3" && r.target_id === nOk)).toMatchObject({ ok: true, created: true });
    expect(resTx.results.find((r: any) => r.vault_key === "KEY_1" && r.target_id === nDeliv)).toMatchObject({ ok: true, created: true });
    expect(resTx.results.find((r: any) => r.vault_key === "KEY_3" && r.target_id === nDeliv)).toMatchObject({ ok: false, error: "grant_key_not_deliverable" });
    expect(resTx.results.find((r: any) => r.vault_key === "KEY_1" && r.target_id === nExt)).toMatchObject({ ok: false, error: "grant_target_unsupported" });
    // KEY_2 未落库（回滚证实）
    expect(db.get("SELECT 1 FROM secret_grants WHERE network_id = ?1 AND vault_key = 'KEY_2' AND status = 'active'", net)).toBeNull();

    // 2) .317 owner_only 单入口策略钩子：单把 createSecretGrants 与批量 createSecretGrantsBatch 共用同一入口，被拒均 0 写入
    const nPol1 = makeNode(uid("n_pol1"));
    const nPol2 = makeNode(uid("n_pol2"));
    try {
      // 只通过全局单入口注入拒绝策略（不靠批量传参），验证单把与批量同时受控
      setSecretGrantPolicyCheckForTest(({ vaultKey, targetId }) => {
        if (vaultKey === "KEY_2" && targetId === nPol2) {
          return { allow: false, error: "secret_owner_only", message: "高敏密钥仅网络所有者可授权" };
        }
        return { allow: true };
      });
      // 单把多目标：第 2 个目标被策略拒 -> 整批先校验、零写入（连 nPol1 都不写）
      const singleDenied = createSecretGrants(human(admin), {
        vault_key: "KEY_2",
        targets: [
          { target_type: "node", target_id: nPol1 },
          { target_type: "node", target_id: nPol2 },
        ],
      }) as any;
      expect(singleDenied).toMatchObject({ ok: false, error: "secret_owner_only" });
      expect(db.all("SELECT 1 FROM secret_grants WHERE network_id = ?1 AND target_id IN (?2, ?3)", net, nPol1, nPol2)).toHaveLength(0);

      // 批量：被拒格（KEY_2, nPol2）0 写入，允许格正常落库；全拒策略下批量 0 写入
      const resPol = await createSecretGrantsBatch(human(admin), {
        vault_keys: ["KEY_1", "KEY_2"],
        targets: [{ target_type: "node", target_id: nPol2 }],
      }) as any;
      expect(resPol.ok).toBe(true);
      expect(resPol.results.find((r: any) => r.vault_key === "KEY_1")).toMatchObject({ ok: true, created: true });
      expect(resPol.results.find((r: any) => r.vault_key === "KEY_2")).toMatchObject({ ok: false, error: "secret_owner_only" });
      expect(db.get("SELECT 1 FROM secret_grants WHERE network_id = ?1 AND vault_key = 'KEY_2' AND target_id = ?2", net, nPol2)).toBeNull();

      setSecretGrantPolicyCheckForTest(() => ({ allow: false, error: "secret_owner_only" }));
      const nPolDenyAll = makeNode(uid("n_pol_all"));
      const singleDenyAll = createSecretGrants(human(owner), {
        vault_key: "KEY_1",
        targets: [{ target_type: "node", target_id: nPolDenyAll }],
      }) as any;
      const batchDenyAll = await createSecretGrantsBatch(human(owner), {
        vault_keys: ["KEY_1", "KEY_2"],
        targets: [{ target_type: "node", target_id: nPolDenyAll }],
      }) as any;
      expect(singleDenyAll).toMatchObject({ ok: false, error: "secret_owner_only" });
      expect(batchDenyAll.ok).toBe(true);
      expect(batchDenyAll.summary.created).toBe(0);
      expect(batchDenyAll.summary.failed).toBe(2);
      expect(db.all("SELECT 1 FROM secret_grants WHERE network_id = ?1 AND target_id = ?2", net, nPolDenyAll)).toHaveLength(0);
    } finally {
      setSecretGrantPolicyCheckForTest(null);
    }

    // 3) 格内重查角色、密钥与目标节点：
    //    3a) 中途 admin 被降级为 member -> 后续格立刻返回 secret_admin_required
    const nMid = makeNode(uid("n_mid"));
    let seen = 0;
    const resDemote = await createSecretGrantsBatch(
      human(admin),
      { vault_keys: ["KEY_1", "KEY_2", "KEY_3"], targets: [{ target_type: "node", target_id: nMid }] },
      {
        onBeforeCellForTest: () => {
          seen++;
          if (seen === 2) {
            db.run("UPDATE network_members SET role = 'member' WHERE user_id = ?1 AND network_id = ?2", [admin, net]);
          }
        },
      },
    ) as any;
    expect(resDemote.ok).toBe(true);
    expect(resDemote.results[0]).toMatchObject({ ok: true, created: true });
    expect(resDemote.results[1]).toMatchObject({ ok: false, error: "secret_admin_required" });
    expect(resDemote.results[2]).toMatchObject({ ok: false, error: "secret_admin_required" });
    db.run("UPDATE network_members SET role = 'admin' WHERE user_id = ?1 AND network_id = ?2", [admin, net]);

    //    3b) 中途删除密钥 -> 正好返回 vault_key_missing；中途删除目标节点 -> 正好返回 target_node_not_found
    vaultUpsert(net, "KEY_MID_DEL", "val_mid_del_555");
    const nMidKeep = makeNode(uid("n_mid_keep"));
    const nMidDel = makeNode(uid("n_mid_del"));
    const resMidDel = await createSecretGrantsBatch(
      human(owner),
      {
        vault_keys: ["KEY_1", "KEY_MID_DEL"],
        targets: [
          { target_type: "node", target_id: nMidKeep },
          { target_type: "node", target_id: nMidDel },
        ],
      },
      {
        onBeforeCellForTest: ({ vaultKey, targetId }) => {
          if (vaultKey === "KEY_1" && targetId === nMidDel) {
            db.run("DELETE FROM nodes WHERE network_id = ?1 AND node_id = ?2", [net, nMidDel]);
          }
          if (vaultKey === "KEY_MID_DEL" && targetId === nMidKeep) {
            vaultDelete(net, "KEY_MID_DEL");
          }
        },
      },
    ) as any;
    expect(resMidDel.ok).toBe(true);
    expect(resMidDel.results.find((r: any) => r.vault_key === "KEY_1" && r.target_id === nMidKeep)).toMatchObject({ ok: true, created: true });
    expect(resMidDel.results.find((r: any) => r.vault_key === "KEY_1" && r.target_id === nMidDel)).toMatchObject({ ok: false, error: "target_node_not_found" });
    expect(resMidDel.results.find((r: any) => r.vault_key === "KEY_MID_DEL" && r.target_id === nMidKeep)).toMatchObject({ ok: false, error: "vault_key_missing" });
    expect(resMidDel.results.find((r: any) => r.vault_key === "KEY_MID_DEL" && r.target_id === nMidDel)).toMatchObject({ ok: false, error: "vault_key_missing" });

    //    3c) 循环内未预期异常：返回 ok:false, error:secret_batch_failed + 已完成 results/summary + 其余 not_attempted + 释放锁 + 推送已完成通知
    const nFatal = makeNode(uid("n_fatal"));
    const flushedOnFatal: string[] = [];
    const resFatal = await createSecretGrantsBatch(
      human(owner),
      { vault_keys: ["KEY_1", "KEY_2", "KEY_3"], targets: [{ target_type: "node", target_id: nFatal }] },
      {
        onBeforeCellForTest: ({ vaultKey }) => {
          if (vaultKey === "KEY_2") throw new Error("simulated_fatal_loop_boom");
        },
        onFlushNotify: (aliases) => flushedOnFatal.push(...aliases),
      },
    ) as any;
    expect(resFatal.ok).toBe(false);
    expect(resFatal.error).toBe("secret_batch_failed");
    expect(resFatal.summary).toEqual({ total: 3, created: 1, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 2 });
    expect(resFatal.results[0]).toMatchObject({ vault_key: "KEY_1", ok: true, created: true });
    expect(resFatal.results[1]).toMatchObject({ vault_key: "KEY_2", ok: false, error: "not_attempted" });
    expect(resFatal.results[2]).toMatchObject({ vault_key: "KEY_3", ok: false, error: "not_attempted" });
    expect(flushedOnFatal).toContain(nFatal);
    // 锁必须已释放，后续批量请求正常执行
    const afterFatal = await createSecretGrantsBatch(human(owner), {
      vault_keys: ["KEY_2"], targets: [{ target_type: "node", target_id: nFatal }],
    }) as any;
    expect(afterFatal.ok).toBe(true);
    expect(afterFatal.summary.created).toBe(1);

    //    3d) 仅识别 UNIQUE 约束错误，不误把 NOT NULL / FOREIGN KEY / 宽泛 SQLITE_CONSTRAINT 当唯一索引竞态重试
    expect(isSecretGrantUniqueConstraintError({ code: "23505" })).toBe(true);
    expect(isSecretGrantUniqueConstraintError({ code: "SQLITE_CONSTRAINT_UNIQUE" })).toBe(true);
    expect(isSecretGrantUniqueConstraintError({ code: "SQLITE_CONSTRAINT_NOTNULL", message: "NOT NULL constraint failed" })).toBe(false);
    expect(isSecretGrantUniqueConstraintError({ code: "SQLITE_CONSTRAINT_FOREIGNKEY", message: "FOREIGN KEY constraint failed" })).toBe(false);
    expect(isSecretGrantUniqueConstraintError({ code: "SQLITE_CONSTRAINT", message: "CHECK constraint failed" })).toBe(false);

    // 4) 超时截止：前 1 格成功，后续标记 not_attempted，且已提交格的 notify_aliases 仍在 finally 返回
    const nDead = makeNode(uid("n_dead"));
    const resDeadline = await createSecretGrantsBatch(
      human(owner),
      { vault_keys: ["KEY_1", "KEY_2", "KEY_3"], targets: [{ target_type: "node", target_id: nDead }] },
      {
        deadlineMs: 30,
        onBeforeCellForTest: ({ vaultKey }) => {
          if (vaultKey === "KEY_1") {
            const until = Date.now() + 45;
            while (Date.now() < until) { /* busy wait 45ms to cross 30ms test deadline */ }
          }
        },
      },
    ) as any;
    expect(resDeadline.ok).toBe(true);
    expect(resDeadline.results[0]).toMatchObject({ ok: true, created: true });
    expect(resDeadline.results[1]).toMatchObject({ ok: false, error: "not_attempted" });
    expect(resDeadline.results[2]).toMatchObject({ ok: false, error: "not_attempted" });
    expect(resDeadline.summary.not_attempted).toBe(2);
    expect(resDeadline.notify_aliases).toContain(nDead);

    // 5) 唯一索引竞态重试（SQLITE_CONSTRAINT_UNIQUE）：同源并发 -> unchanged；异源并发 -> target_env_conflict
    const nRace = makeNode(uid("n_race"));
    let retryHookCalls = 0;
    const insertCompetingRow = (vaultKey: string, targetId: string, tag: string) => {
      const now = Date.now();
      const winnerKey = vaultKey === "KEY_1" ? "KEY_1" : "KEY_3";
      db.run(
        `INSERT INTO secret_grants (grant_id, network_id, vault_key, target_type, target_id, target_env_name, delivery_mode, status, synced_version, granted_by, expires_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'node', ?4, ?5, NULL, 'active', 0, ?6, NULL, ?7, ?7)`,
        [`sgr_race_${tag}_${vaultKey}_${now}`, net, winnerKey, targetId, vaultKey, owner, now],
      );
    };
    const resRace = await createSecretGrantsBatch(
      human(owner),
      { vault_keys: ["KEY_1", "KEY_2"], targets: [{ target_type: "node", target_id: nRace }] },
      {
        onBeforeInsertForTest: ({ vaultKey, targetId, attempt }) => {
          if (attempt === 1) insertCompetingRow(vaultKey, targetId, "trigger");
        },
        onUniqueConflictRetryForTest: ({ vaultKey, targetId }) => {
          // SQLite 单连接事务回滚会连同 attempt 1 内插入的行一起回滚，因此仅在真实捕获到唯一索引冲突进入重试后落库胜出竞争者
          retryHookCalls++;
          insertCompetingRow(vaultKey, targetId, "winner");
        },
      },
    ) as any;
    expect(retryHookCalls).toBe(2);
    expect(resRace.ok).toBe(true);
    expect(resRace.results.find((r: any) => r.vault_key === "KEY_1")).toMatchObject({ ok: true, unchanged: true });
    expect(resRace.results.find((r: any) => r.vault_key === "KEY_2")).toMatchObject({
      ok: false,
      error: "target_env_conflict",
      conflict_vault_key: "KEY_3",
      conflict_source: "node",
    });

    // 6) 同网并发锁（batch_in_progress）确定性校验 + 跨网并发允许 + finally 释放
    const keys25 = Array.from({ length: 25 }, (_, i) => `LCK_K_${i}`);
    for (const k of keys25) vaultUpsert(net, k, `lck_val_${k}_123`);
    const nLock = makeNode(uid("n_lock"));
    vaultUpsert(netB, "LCK_B_KEY", "lck_b_val_123");
    const nLockB = makeNode(uid("n_lock_b"), { networkId: netB });

    const p1 = createSecretGrantsBatch(human(owner, net), {
      vault_keys: keys25,
      targets: [{ target_type: "node", target_id: nLock }],
    });
    const p2SameNet = createSecretGrantsBatch(human(owner, net), {
      vault_keys: ["LCK_K_0"],
      targets: [{ target_type: "node", target_id: nLock }],
    });
    const p3OtherNet = createSecretGrantsBatch(human(ownerB, netB), {
      vault_keys: ["LCK_B_KEY"],
      targets: [{ target_type: "node", target_id: nLockB }],
    });
    const [r1, r2, r3] = await Promise.all([p1, p2SameNet, p3OtherNet]) as any[];
    expect(r1.ok).toBe(true);
    expect(r1.summary.created).toBe(25);
    expect(r2).toMatchObject({ ok: false, error: "batch_in_progress" });
    expect(r3.ok).toBe(true);
    expect(r3.summary.created).toBe(1);
    // 结束了锁已释放，再次发起可正常执行
    const rAfter = await createSecretGrantsBatch(human(owner, net), {
      vault_keys: ["LCK_K_0"],
      targets: [{ target_type: "node", target_id: nLock }],
    }) as any;
    expect(rAfter.ok).toBe(true);
    expect(rAfter.summary.unchanged).toBe(1);

    // 7) 事件循环分片让出验证：200 格批量授权期间必须多次让出事件循环（每 20 格或 50ms setImmediate）
    const yKeys = Array.from({ length: 20 }, (_, i) => `YLD_K_${i}`);
    for (const k of yKeys) vaultUpsert(net, k, `yld_val_${k}_123`);
    const yNodes = Array.from({ length: 10 }, (_, i) => makeNode(uid(`n_yld_${i}`)));
    let yieldFinished = false;
    let eventLoopTicksDuringBatch = 0;
    const tickPump = () => {
      if (yieldFinished) return;
      eventLoopTicksDuringBatch++;
      setImmediate(tickPump);
    };
    setImmediate(tickPump);
    const yRes = await createSecretGrantsBatch(human(owner, net), {
      vault_keys: yKeys,
      targets: yNodes.map(id => ({ target_type: "node" as const, target_id: id })),
    }).finally(() => { yieldFinished = true; }) as any;
    expect(yRes.ok).toBe(true);
    expect(yRes.summary.created).toBe(200);
    // 200 格按每 20 格让出一次，至少应经历 >= 5 次事件循环轮转（若去掉 setImmediate 让出则为 0）
    expect(eventLoopTicksDuringBatch).toBeGreaterThanOrEqual(5);
  });

  test("上限校验、同网并发锁 409、跨网并发允许、以及跨网络强隔离（不改 B 网任何行）", async () => {
    vaultUpsert(net, "SHARED_KEY", "val_net_a_111");
    vaultUpsert(netB, "SHARED_KEY", "val_net_b_222");
    const nA = makeNode(uid("n_iso_a"), { networkId: net });
    const nB = makeNode(uid("n_iso_b"), { networkId: netB });

    // 网络 B 预置一条有效授权 + 一条已过期的 active 授权，确保网络 A 的批量授权与 sweep 绝不触碰网络 B
    vaultUpsert(netB, "NETB_EXPIRED_KEY", "val_net_b_exp_333");
    const bActive = createSecretGrants(human(ownerB, netB), {
      vault_key: "SHARED_KEY",
      targets: [{ target_type: "node", target_id: nB }],
      ttl_seconds: 3600,
    }) as any;
    const bExpired = createSecretGrants(human(ownerB, netB), {
      vault_key: "NETB_EXPIRED_KEY",
      targets: [{ target_type: "node", target_id: nB }],
      ttl_seconds: 60,
    }) as any;
    expect(bActive.ok && bExpired.ok).toBe(true);
    db.run("UPDATE secret_grants SET expires_at = ?1 WHERE grant_id = ?2", [Date.now() - 5000, bExpired.grants[0].grant_id]);

    const readNetBRows = () => db.all<any>("SELECT * FROM secret_grants WHERE network_id = ?1 ORDER BY grant_id", netB);
    const beforeNetB = readNetBRows();

    // 尝试把网络 B 的节点传进网络 A 的批量授权 -> target_node_not_found
    const crossTarget = await createSecretGrantsBatch(human(owner, net), {
      vault_keys: ["SHARED_KEY"],
      targets: [
        { target_type: "node", target_id: nA },
        { target_type: "node", target_id: nB },
      ],
    }) as any;
    expect(crossTarget.ok).toBe(true);
    expect(crossTarget.results.find((r: any) => r.target_id === nA)).toMatchObject({ ok: true, created: true });
    expect(crossTarget.results.find((r: any) => r.target_id === nB)).toMatchObject({ ok: false, error: "target_node_not_found" });
    expect(readNetBRows()).toEqual(beforeNetB);

    // 上限校验：>50 keys / >100 targets / 乘积 >200 / 禁止 target_env_name
    const keys51 = Array.from({ length: 51 }, (_, i) => `K_${i}`);
    expect((await createSecretGrantsBatch(human(owner, net), { vault_keys: keys51, targets: [{ target_type: "node", target_id: nA }] }) as any).error)
      .toBe("batch_limit_exceeded");
    const targets101 = Array.from({ length: 101 }, (_, i) => ({ target_type: "node" as const, target_id: `n_${i}` }));
    expect((await createSecretGrantsBatch(human(owner, net), { vault_keys: ["SHARED_KEY"], targets: targets101 }) as any).error)
      .toBe("batch_limit_exceeded");
    const keys21 = Array.from({ length: 21 }, (_, i) => `KP_${i}`);
    const targets10 = Array.from({ length: 10 }, (_, i) => ({ target_type: "node" as const, target_id: `tp_${i}` }));
    expect((await createSecretGrantsBatch(human(owner, net), { vault_keys: keys21, targets: targets10 }) as any).error)
      .toBe("batch_limit_exceeded");
    expect((await createSecretGrantsBatch(human(owner, net), { vault_keys: ["SHARED_KEY"], target_env_name: "ALIAS", targets: [{ target_type: "node", target_id: nA }] } as any) as any).error)
      .toBe("batch_alias_not_supported");

    // 审查项 3：机器授权查询 + resolveNodeParentDaemon 两个查询（node_create_requests / node_daemon_bindings）的跨网络隔离
    vaultUpsert(net, "KEY_X_DAEMON", "val_xdaemon_111");
    vaultUpsert(net, "KEY_X_REQ", "val_xreq_222");
    vaultUpsert(net, "KEY_X_BIND", "val_xbind_333");
    vaultUpsert(net, "KEY_X_EVIL", "val_xevil_444");

    const dNetA = makeNode(uid("d_xnet_a"), { networkId: net, isDaemon: true });
    const nChildOfDA = makeNode(uid("n_xnet_child"), { networkId: net });
    bindChild(dNetA, nChildOfDA, net, owner);

    // 3a) 在 B 网插入一条同 target_id = dNetA 的机器授权，覆盖 KEY_X_DAEMON 槽位 -> A 网子节点绝不受 B 网同 id 机器授权影响
    db.run(
      `INSERT INTO secret_grants (grant_id, network_id, vault_key, target_type, target_id, target_env_name, status, granted_by, created_at, updated_at)
       VALUES (?1, ?2, 'KEY_B_EVIL', 'daemon', ?3, 'KEY_X_DAEMON', 'active', ?4, ?5, ?5)`,
      [uid("sgr_xnet_d"), netB, dNetA, ownerB, Date.now()],
    );

    // 3b) 在 A 网给 dNetA 预置 KEY_X_REQ 与 KEY_X_BIND 的异源授权；
    //     然后在 B 网分别通过 node_create_requests 与 node_daemon_bindings 把两个 A 网独立节点挂到 dNetA 下
    expect((createSecretGrants(human(owner, net), {
      vault_key: "KEY_X_EVIL", target_env_name: "KEY_X_REQ", targets: [{ target_type: "daemon", target_id: dNetA }],
    }) as any).ok).toBe(true);
    expect((createSecretGrants(human(owner, net), {
      vault_key: "KEY_X_EVIL", target_env_name: "KEY_X_BIND", targets: [{ target_type: "daemon", target_id: dNetA }],
    }) as any).ok).toBe(true);

    const reqSuffix = `xreq_${++seq}_${Date.now()}`;
    const nUnboundByReq = makeNode(`node_${reqSuffix}`, { networkId: net });
    const nUnboundByBind = makeNode(uid("node_xbind"), { networkId: net });

    // B 网 node_create_requests（request_id = cr_<reqSuffix> 映射到 node_<reqSuffix>）
    db.run(
      `INSERT INTO node_create_requests (request_id, daemon_node_id, child_name, network_id, runtime, flags_json, env_keys, status, created_at, created_by_token)
       VALUES (?1, ?2, ?3, ?4, 'codex', '{}', '[]', 'done', ?5, 'tok_test')`,
      [`cr_${reqSuffix}`, dNetA, `child_${reqSuffix}`, netB, Date.now()],
    );
    // B 网 node_daemon_bindings（node_id = nUnboundByBind 指向 dNetA）
    bindChild(dNetA, nUnboundByBind, netB, ownerB);

    const resCrossDaemon = await createSecretGrantsBatch(human(owner, net), {
      vault_keys: ["KEY_X_DAEMON"],
      targets: [{ target_type: "node", target_id: nChildOfDA }],
    }) as any;
    expect(resCrossDaemon.ok).toBe(true);
    expect(resCrossDaemon.results[0]).toMatchObject({ ok: true, created: true });

    const resCrossReq = await createSecretGrantsBatch(human(owner, net), {
      vault_keys: ["KEY_X_REQ"],
      targets: [{ target_type: "node", target_id: nUnboundByReq }],
    }) as any;
    expect(resCrossReq.ok).toBe(true);
    expect(resCrossReq.results[0]).toMatchObject({ ok: true, created: true });

    const resCrossBind = await createSecretGrantsBatch(human(owner, net), {
      vault_keys: ["KEY_X_BIND"],
      targets: [{ target_type: "node", target_id: nUnboundByBind }],
    }) as any;
    expect(resCrossBind.ok).toBe(true);
    expect(resCrossBind.results[0]).toMatchObject({ ok: true, created: true });
  });

  test("已解绑的 node_daemon_bindings（status != 'active'）不触发继承/冲突，也不接收宿主机批量通知", async () => {
    vaultUpsert(net, "KEY_UNBOUND_SAME", "val_ub_same_111");
    vaultUpsert(net, "KEY_UNBOUND_DIFF", "val_ub_diff_222");
    vaultUpsert(net, "KEY_UNBOUND_ALT", "val_ub_alt_333");
    vaultUpsert(net, "KEY_UNBOUND_NOTIFY", "val_ub_notify_444");

    const dHost = makeNode(uid("d_ub_host"), { isDaemon: true });
    const nUnbound = makeNode(uid("n_ub_revoked"));
    const nActiveChild = makeNode(uid("n_ub_active"));

    // nActiveChild 为有效绑定（status='active'）；nUnbound 为已解绑历史记录（status='revoked'）
    bindChild(dHost, nActiveChild, net, owner);
    db.run(
      `INSERT INTO node_daemon_bindings
        (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp/batch-unbound', ?5, 'revoked', ?6, ?6)`,
      [uid("bind_revoked"), net, nUnbound, dHost, owner, Date.now()],
    );

    // 宿主机 dHost 上存在同名 active 授权（KEY_UNBOUND_SAME）和异源占用（KEY_UNBOUND_ALT -> KEY_UNBOUND_DIFF）
    expect((createSecretGrants(human(owner, net), {
      vault_key: "KEY_UNBOUND_SAME",
      targets: [{ target_type: "daemon", target_id: dHost }],
    }) as any).ok).toBe(true);
    expect((createSecretGrants(human(owner, net), {
      vault_key: "KEY_UNBOUND_ALT",
      target_env_name: "KEY_UNBOUND_DIFF",
      targets: [{ target_type: "daemon", target_id: dHost }],
    }) as any).ok).toBe(true);

    // 1) 盯死 resolveNodeParentDaemon 的 status = 'active'：已解绑节点照常新建，不算继承也不算冲突
    const resNode = await createSecretGrantsBatch(human(owner, net), {
      vault_keys: ["KEY_UNBOUND_SAME", "KEY_UNBOUND_DIFF"],
      targets: [{ target_type: "node", target_id: nUnbound }],
    }) as any;
    expect(resNode.ok).toBe(true);
    expect(resNode.summary).toEqual({
      total: 2, created: 2, unchanged: 0, conflicts: 0, failed: 0, not_attempted: 0,
    });
    expect(resNode.results[0]).toMatchObject({ vault_key: "KEY_UNBOUND_SAME", ok: true, created: true });
    expect(resNode.results[1]).toMatchObject({ vault_key: "KEY_UNBOUND_DIFF", ok: true, created: true });

    // 2) 盯死 resolveDaemonChildren 的 status = 'active'：给 dHost 批量授权只通知在绑子节点，不通知已解绑节点
    const notified: string[] = [];
    const resDaemon = await createSecretGrantsBatch(
      human(owner, net),
      {
        vault_keys: ["KEY_UNBOUND_NOTIFY"],
        targets: [{ target_type: "daemon", target_id: dHost }],
      },
      { onFlushNotify: aliases => notified.push(...aliases) },
    ) as any;
    expect(resDaemon.ok).toBe(true);
    expect(resDaemon.summary.created).toBe(1);
    expect(notified).toContain(nActiveChild);
    expect(notified).not.toContain(nUnbound);
  });
});
