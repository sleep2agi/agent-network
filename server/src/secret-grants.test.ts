// ANet Hub 密钥授权与分发 Phase 2 — 持久化授权、离线补发、一键轮换、秒级吊销、TTL 过期、Daemon 继承与无明文审计测试
import "./require-explicit-test-db";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "./db";
import {
  ackSecretGrantsForNode,
  collectActiveGrantAliasesForVaultKey,
  createSecretGrants,
  expireElapsedSecretGrants,
  grantCountsByVaultKey,
  listSecretAuditLogs,
  listSecretGrants,
  revokeSecretGrant,
  syncSecretGrantsForNode,
} from "./secret-grants";
import { _resetVaultKeyForTest, vaultDelete, vaultListKeys, vaultUpsert } from "./vault";

const net = "net_anethub_p2";
const owner = "u_p2_owner";
const member = "u_p2_member";
const VAULT_KEY = "PROD_GITHUB_PAT";
const VAL_V1 = "ghp_phase2_secret_v1_never_echo_111111";
const VAL_V2 = "ghp_phase2_secret_v2_rotated_222222";

let seq = 0;
const uid = (p: string) => `${p}_${++seq}_${Date.now()}`;

function cleanup() {
  db.run("DELETE FROM network_secret_tombstones WHERE network_id = ?1", [net]);
  db.run("DELETE FROM secret_grant_node_states WHERE network_id = ?1", [net]);
  db.run("DELETE FROM secret_audit_logs WHERE network_id = ?1", [net]);
  db.run("DELETE FROM secret_grants WHERE network_id = ?1", [net]);
  db.run("DELETE FROM node_daemon_bindings WHERE network_id = ?1", [net]);
  db.run("DELETE FROM nodes WHERE network_id = ?1", [net]);
  db.run("DELETE FROM network_members WHERE network_id = ?1", [net]);
  db.run("DELETE FROM networks WHERE network_id = ?1", [net]);
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2)", [owner, member]);
  process.env.ANET_HUB_SECRET_VAULT_KEY = "77".repeat(32);
  _resetVaultKeyForTest();
  for (const k of vaultListKeys(net)) vaultDelete(net, k);
}

function makeNode(id: string, opts: { grantsCapable?: boolean; isDaemon?: boolean } = {}) {
  db.run(
    "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
    [id, net, JSON.stringify({
      ...(opts.isDaemon ? { role: "host_supervisor", scoped_secrets_capable: true } : { node_secrets_capable: true }),
      ...(opts.grantsCapable !== false ? { secret_grants_capable: true } : {}),
    })],
  );
  return id;
}

function bindChild(daemonId: string, childId: string) {
  db.run(
    `INSERT INTO node_daemon_bindings
      (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, '/tmp/p2', ?5, 'active', ?6, ?6)`,
    [uid("bind"), net, childId, daemonId, owner, Date.now()],
  );
}

const human = (userId: string) => ({ userId, isNode: false, networkId: net });
const nodeCaller = (nodeId: string) => ({ ok: true as const, networkId: net, nodeId, alias: nodeId });

beforeEach(() => {
  cleanup();
  process.env.ANET_HUB_SECRET_VAULT_KEY = "77".repeat(32);
  _resetVaultKeyForTest();
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [owner]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [member]);
  db.run("INSERT INTO networks(network_id,network_name,owner_id) VALUES(?1,?1,?2)", [net, owner]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'owner')", [owner, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'member')", [member, net]);
});

afterAll(cleanup);

describe("ANet Hub Phase 2 — 声明式授权、离线补发、全网轮换、秒级吊销与审计", () => {
  test("全生命周期闭环：建授权 → 离线节点重连补发 → 一键轮换 v1→v2 → 秒级吊销清理，管理面与审计零明文", () => {
    const v1 = vaultUpsert(net, VAULT_KEY, VAL_V1);
    expect(v1.version).toBe(1);
    expect(v1.fingerprint).toHaveLength(6);

    const nodeId = makeNode(uid("n_life"));
    const created = createSecretGrants(human(owner), {
      vault_key: VAULT_KEY,
      target_env_name: "GITHUB_TOKEN",
      targets: [{ target_type: "node", target_id: nodeId }],
    }) as any;
    expect(created.ok).toBe(true);
    expect(created.notify_aliases).toEqual([nodeId]);
    expect(created.grants[0].sync_state).toBe("pending_sync");
    expect(created.grants[0].vault_version).toBe(1);
    expect(JSON.stringify(created)).not.toContain(VAL_V1);

    const grantId = created.grants[0].grant_id as string;

    // 1. 离线节点上线对账：local_state 为空 -> 拿到 v1 upsert
    const sync1 = syncSecretGrantsForNode(nodeCaller(nodeId), []) as any;
    expect(sync1.ok).toBe(true);
    expect(sync1.upserts).toHaveLength(1);
    expect(sync1.upserts[0]).toMatchObject({
      grant_id: grantId,
      vault_key: VAULT_KEY,
      env_name: "GITHUB_TOKEN",
      version: 1,
      fingerprint: v1.fingerprint,
      value: VAL_V1,
    });
    expect(sync1.deletes).toHaveLength(0);

    // 节点落盘后 ACK
    const ack1 = ackSecretGrantsForNode(nodeCaller(nodeId), {
      applied: [{ grant_id: grantId, env_name: "GITHUB_TOKEN", version: 1, activation: "hot_applied" }],
    }) as any;
    expect(ack1.ok).toBe(true);

    // 已同步后再次拉取应为空 diff（幂等省流）
    const syncNoop = syncSecretGrantsForNode(nodeCaller(nodeId), [{ grant_id: grantId, env_name: "GITHUB_TOKEN", version: 1 }]) as any;
    expect(syncNoop.ok).toBe(true);
    expect(syncNoop.upserts).toHaveLength(0);
    expect(syncNoop.deletes).toHaveLength(0);

    const listed1 = listSecretGrants(human(owner), { vault_key: VAULT_KEY }) as any;
    expect(listed1.grants[0].sync_state).toBe("synced");
    expect(listed1.grants[0].last_activation).toBe("hot_applied");
    expect(grantCountsByVaultKey(net).get(VAULT_KEY)).toEqual({ active: 1, synced: 1 });

    // 2. 一处轮换（v1 -> v2）
    const v2 = vaultUpsert(net, VAULT_KEY, VAL_V2);
    expect(v2.version).toBe(2);
    expect(v2.fingerprint).not.toBe(v1.fingerprint);
    expect(collectActiveGrantAliasesForVaultKey(net, VAULT_KEY)).toEqual([nodeId]);

    const listedPending = listSecretGrants(human(owner), { vault_key: VAULT_KEY }) as any;
    expect(listedPending.grants[0].sync_state).toBe("pending_sync");
    expect(grantCountsByVaultKey(net).get(VAULT_KEY)).toEqual({ active: 1, synced: 0 });

    const sync2 = syncSecretGrantsForNode(nodeCaller(nodeId), [{ grant_id: grantId, env_name: "GITHUB_TOKEN", version: 1 }]) as any;
    expect(sync2.upserts).toHaveLength(1);
    expect(sync2.upserts[0].version).toBe(2);
    expect(sync2.upserts[0].value).toBe(VAL_V2);

    ackSecretGrantsForNode(nodeCaller(nodeId), {
      applied: [{ grant_id: grantId, env_name: "GITHUB_TOKEN", version: 2, activation: "hot_pending_idle" }],
    });
    const listedV2 = listSecretGrants(human(owner), { vault_key: VAULT_KEY }) as any;
    expect(listedV2.grants[0].sync_state).toBe("synced");
    expect(listedV2.grants[0].synced_version).toBe(2);

    // 3. 一键吊销 -> 下发 delete -> 确认清理
    const rev = revokeSecretGrant(human(owner), grantId) as any;
    expect(rev.ok).toBe(true);
    expect(rev.grant.sync_state).toBe("pending_revoke");
    expect(rev.notify_aliases).toEqual([nodeId]);

    const syncDel = syncSecretGrantsForNode(nodeCaller(nodeId), [{ grant_id: grantId, env_name: "GITHUB_TOKEN", version: 2 }]) as any;
    expect(syncDel.upserts).toHaveLength(0);
    expect(syncDel.deletes).toEqual([{ grant_id: grantId, env_name: "GITHUB_TOKEN" }]);

    ackSecretGrantsForNode(nodeCaller(nodeId), {
      deleted: [{ grant_id: grantId, env_name: "GITHUB_TOKEN", activation: "hot_applied" }],
    });
    const listedCleaned = listSecretGrants(human(owner), { vault_key: VAULT_KEY, include_inactive: true }) as any;
    expect(listedCleaned.grants[0].sync_state).toBe("revoked_cleaned");
    expect(listedCleaned.grants[0].synced_version).toBe(0);

    // 4. 全链路审计：事件齐全且绝不含任何明文
    const audit = listSecretAuditLogs(human(owner), { vault_key: VAULT_KEY }) as any;
    expect(audit.ok).toBe(true);
    const actions = audit.logs.map((l: any) => l.action);
    expect(actions).toContain("grant_create");
    expect(actions).toContain("grant_sync_pull");
    expect(actions).toContain("grant_sync_ack");
    expect(actions).toContain("grant_revoke");
    expect(actions).toContain("grant_revoke_ack");
    expect(JSON.stringify(audit)).not.toContain(VAL_V1);
    expect(JSON.stringify(audit)).not.toContain(VAL_V2);
  });

  test("Daemon 级联授权继承 + 节点直授覆盖 + TTL 自动过期清理", () => {
    vaultUpsert(net, VAULT_KEY, VAL_V1);
    vaultUpsert(net, "CHILD_ONLY_PAT", "ghp_child_override_val");
    const daemonId = makeNode(uid("d_inh"), { isDaemon: true });
    const childId = makeNode(uid("c_inh"));
    bindChild(daemonId, childId);

    // 授权给 Daemon（附带 TTL）
    const dGrant = createSecretGrants(human(owner), {
      vault_key: VAULT_KEY,
      target_env_name: "GITHUB_TOKEN",
      targets: [{ target_type: "daemon", target_id: daemonId }],
      ttl_seconds: 3600,
    }) as any;
    expect(dGrant.ok).toBe(true);
    expect(dGrant.notify_aliases).toEqual([childId]);

    // 绑定子节点拉取时自动继承 Daemon 授权
    const childSync = syncSecretGrantsForNode(nodeCaller(childId), []) as any;
    expect(childSync.upserts).toHaveLength(1);
    expect(childSync.upserts[0].value).toBe(VAL_V1);

    // 模拟 TTL 过期 -> expireElapsedSecretGrants 标记 expired -> 下次同步下发 delete
    db.run("UPDATE secret_grants SET expires_at = ?1 WHERE grant_id = ?2", [Date.now() - 1000, dGrant.grants[0].grant_id]);
    expect(expireElapsedSecretGrants(net)).toBe(1);
    const afterExp = syncSecretGrantsForNode(nodeCaller(childId), [
      { grant_id: dGrant.grants[0].grant_id, env_name: "GITHUB_TOKEN", version: 1 },
    ]) as any;
    expect(afterExp.upserts).toHaveLength(0);
    expect(afterExp.deletes).toEqual([{ grant_id: dGrant.grants[0].grant_id, env_name: "GITHUB_TOKEN" }]);
  });

  test("安全隔离 & 能力门禁：member/isNode 拒写、未报 secret_grants_capable 的普通节点拒授、旧 Daemon 标 legacy_targets、跨节点不可偷拉/偷 ACK", () => {
    vaultUpsert(net, VAULT_KEY, VAL_V1);
    const nodeA = makeNode(uid("n_a"));
    const nodeB = makeNode(uid("n_b"));
    const legacyNode = makeNode(uid("n_legacy"), { grantsCapable: false });
    const legacyDaemon = makeNode(uid("d_legacy"), { isDaemon: true, grantsCapable: false });

    expect((createSecretGrants(human(member), { vault_key: VAULT_KEY, targets: [{ target_type: "node", target_id: nodeA }] }) as any).error)
      .toBe("secret_admin_required");
    expect((createSecretGrants({ userId: owner, isNode: true, networkId: net }, { vault_key: VAULT_KEY, targets: [{ target_type: "node", target_id: nodeA }] }) as any).error)
      .toBe("user_token_required");

    // #5867 P1-①：没有上报 secret_grants_capable=true 的普通节点（含 claude-code / 插件 / 未升级老节点）
    // 必须直接拒绝授权，不再写入无法追踪或撤销的 secret_grants 行（混合提交零部分写入）。
    const refused = createSecretGrants(human(owner), {
      vault_key: VAULT_KEY,
      targets: [
        { target_type: "node", target_id: nodeA },
        { target_type: "node", target_id: legacyNode },
      ],
    }) as any;
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe("grant_target_unsupported");
    expect(refused.reason).toBe("secret_grants_not_capable");
    expect(refused.target_id).toBe(legacyNode);

    const res = createSecretGrants(human(owner), {
      vault_key: VAULT_KEY,
      targets: [
        { target_type: "node", target_id: nodeA },
        { target_type: "daemon", target_id: legacyDaemon },
      ],
    }) as any;
    expect(res.ok).toBe(true);
    expect(res.notify_aliases).toEqual([nodeA]);
    expect(res.legacy_targets.map((t: any) => t.target_id)).toEqual([legacyDaemon]);

    // 节点 B 不能拉到节点 A 的密钥，也不能替节点 A 做 ACK
    const syncB = syncSecretGrantsForNode(nodeCaller(nodeB), []) as any;
    expect(syncB.upserts).toHaveLength(0);
    const fakeAck = ackSecretGrantsForNode(nodeCaller(nodeB), {
      applied: [{ grant_id: res.grants[0].grant_id, env_name: VAULT_KEY, version: 1, activation: "hot_applied" }],
    }) as any;
    expect(fakeAck.acked).toBe(0);
  });
});
