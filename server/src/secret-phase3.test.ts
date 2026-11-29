// ANet Hub Phase 3 — 高敏纯内存态（memory_only）与 X25519 + HKDF-SHA256 + AES-256-GCM 端到端信封加密测试
import "./require-explicit-test-db";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "./db";
import { generateNodeEnvelopeKeypair, openSecretEnvelope, sealSecretForNode } from "./secret-envelope";
import {
  createSecretGrants,
  listSecretAuditLogs,
  syncSecretGrantsForNode,
  updateSecretDeliveryMode,
} from "./secret-grants";
import { _resetVaultKeyForTest, vaultDelete, vaultListKeys, vaultUpsert } from "./vault";

const net = "net_anethub_p3";
const owner = "u_p3_owner";
const member = "u_p3_member";
const VAULT_KEY = "ULTRA_SENSITIVE_KEY";
const SECRET_VAL = "sk_ultra_sensitive_phase3_never_in_wire_or_disk_999";

let seq = 0;
const uid = (p: string) => `${p}_${++seq}_${Date.now()}`;

function cleanup() {
  db.run("DELETE FROM secret_audit_logs WHERE network_id = ?1", [net]);
  db.run("DELETE FROM secret_grants WHERE network_id = ?1", [net]);
  db.run("DELETE FROM nodes WHERE network_id = ?1", [net]);
  db.run("DELETE FROM network_members WHERE network_id = ?1", [net]);
  db.run("DELETE FROM networks WHERE network_id = ?1", [net]);
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2)", [owner, member]);
  process.env.ANET_HUB_SECRET_VAULT_KEY = "88".repeat(32);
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
  process.env.ANET_HUB_SECRET_VAULT_KEY = "88".repeat(32);
  _resetVaultKeyForTest();
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [owner]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [member]);
  db.run("INSERT INTO networks(network_id,network_name,owner_id) VALUES(?1,?1,?2)", [net, owner]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'owner')", [owner, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'member')", [member, net]);
});

afterAll(cleanup);

describe("ANet Hub Phase 3 — X25519 端到端信封加密与 memory_only 策略", () => {
  test("X25519 信封加密：目标私钥可解；错误私钥、篡改密文或跨上下文移植一律认证失败", () => {
    const target = generateNodeEnvelopeKeypair();
    const attacker = generateNodeEnvelopeKeypair();
    const ctx = "net_1|node_target|sgr_1|1";
    const env = sealSecretForNode(SECRET_VAL, target.publicKeyB64, ctx);

    expect(JSON.stringify(env)).not.toContain(SECRET_VAL);
    expect(openSecretEnvelope(env, target.privateKey, ctx)).toBe(SECRET_VAL);
    // 错误私钥无法解密
    expect(() => openSecretEnvelope(env, attacker.privateKey, ctx)).toThrow();
    // 跨节点/跨版本上下文移植认证失败
    expect(() => openSecretEnvelope(env, target.privateKey, "net_1|node_other|sgr_1|1")).toThrow();
    // 篡改密文认证失败
    const tampered = { ...env, ct: Buffer.from("tampered-bytes").toString("base64") };
    expect(() => openSecretEnvelope(tampered, target.privateKey, ctx)).toThrow();
  });

  test("syncSecretGrantsForNode 带 grantPubkey 时在线路中完全隐去明文 value，且支持 memory_only 策略升级触发重同步", () => {
    vaultUpsert(net, VAULT_KEY, SECRET_VAL);
    const nodeId = makeNode(uid("n_p3"));
    const kp = generateNodeEnvelopeKeypair();

    const created = createSecretGrants(human(owner), {
      vault_key: VAULT_KEY,
      targets: [{ target_type: "node", target_id: nodeId }],
    }) as any;
    expect(created.ok).toBe(true);
    const grantId = created.grants[0].grant_id as string;

    // 1. 拉取带 X25519 公钥 -> 响应体绝不含明文，仅含 sealed 信封
    const sync1 = syncSecretGrantsForNode(nodeCaller(nodeId), [], { grantPubkey: kp.publicKeyB64 }) as any;
    expect(sync1.ok).toBe(true);
    expect(sync1.sealed).toBe(true);
    expect(JSON.stringify(sync1)).not.toContain(SECRET_VAL);
    expect(sync1.upserts[0].value).toBeUndefined();
    expect(sync1.upserts[0].delivery_mode).toBe("disk_0600");
    expect(sync1.upserts[0].sealed).toBeDefined();

    const decrypted = openSecretEnvelope(
      sync1.upserts[0].sealed,
      kp.privateKey,
      `${net}|${nodeId}|${grantId}|1`,
    );
    expect(decrypted).toBe(SECRET_VAL);

    // 2. 非法公钥直接拒绝
    expect((syncSecretGrantsForNode(nodeCaller(nodeId), [], { grantPubkey: "not-a-valid-key" }) as any).error)
      .toBe("invalid_envelope_public_key");

    // 3. 管理员将密钥策略升级为 memory_only -> 版本递增、返回待唤醒别名、审计记策略变更
    expect((updateSecretDeliveryMode(human(member), VAULT_KEY, "memory_only") as any).error)
      .toBe("secret_admin_required");
    const pol = updateSecretDeliveryMode(human(owner), VAULT_KEY, "memory_only") as any;
    expect(pol.ok).toBe(true);
    expect(pol.delivery_mode).toBe("memory_only");
    expect(pol.version).toBe(2);
    expect(pol.notify_aliases).toEqual([nodeId]);

    // 节点带旧 v1 (disk_0600) 同步 -> 收到 v2 (memory_only) 密文信封
    const sync2 = syncSecretGrantsForNode(
      nodeCaller(nodeId),
      [{ grant_id: grantId, env_name: VAULT_KEY, version: 1, delivery_mode: "disk_0600" }],
      { grantPubkey: kp.publicKeyB64 },
    ) as any;
    expect(sync2.ok).toBe(true);
    expect(sync2.upserts).toHaveLength(1);
    expect(sync2.upserts[0].version).toBe(2);
    expect(sync2.upserts[0].delivery_mode).toBe("memory_only");
    expect(JSON.stringify(sync2)).not.toContain(SECRET_VAL);

    const audit = listSecretAuditLogs(human(owner), { vault_key: VAULT_KEY }) as any;
    expect(audit.logs.some((l: any) => l.action === "secret_policy_update")).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(SECRET_VAL);
  });
});
