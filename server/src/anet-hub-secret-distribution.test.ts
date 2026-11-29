// ANet Hub 密钥授权与分发 Phase 1 — 安全与单向流测试：
//   1. Daemon / 绑定子节点通道（requestScopedSecrets）支持 from_vault + 可选别名映射（vaultKey -> key）
//   2. 独立节点通道（requestNodeSecrets）支持 vaultKey 别名映射与缺失主密钥安全降级
//   3. 严格安全边界：值单向流向目标 Daemon/节点，任何读/回执接口零回显；member/isNode 一律拒
//   4. 渐进双轨兼容：未设置 ANET_HUB_SECRET_VAULT_KEY 时，老模式明文写入仍 100% 正常工作
import "./require-explicit-test-db";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { db } from "./db";
import {
  ackNodeSecrets,
  ackScopedSecrets,
  getScopedSecrets,
  pullNodeSecrets,
  pullScopedSecrets,
  requestNodeSecrets,
  requestScopedSecrets,
} from "./scoped-secrets";
import { _resetVaultKeyForTest, vaultDelete, vaultListKeys, vaultUpsert } from "./vault";

const net = "net_anethub_sd";
const owner = "u_anethub_sd_owner";
const member = "u_anethub_sd_member";
const VAULT_KEY = "PROD_GH_PAT";
const ALIAS_KEY = "GITHUB_TOKEN";
const SECRET_VALUE = "ghp_anethub_secret_value_never_echo_987654321";

let seq = 0;
function uid(prefix: string) {
  seq += 1;
  return `${prefix}_${seq}_${Date.now()}`;
}

function cleanup() {
  db.run("DELETE FROM node_daemon_bindings WHERE network_id = ?1", [net]);
  db.run("DELETE FROM node_create_requests WHERE network_id = ?1", [net]);
  db.run("DELETE FROM nodes WHERE network_id = ?1", [net]);
  db.run("DELETE FROM network_members WHERE network_id = ?1", [net]);
  db.run("DELETE FROM networks WHERE network_id = ?1", [net]);
  db.run("DELETE FROM users WHERE user_id IN (?1, ?2)", [owner, member]);
  process.env.ANET_HUB_SECRET_VAULT_KEY = "55".repeat(32);
  _resetVaultKeyForTest();
  for (const k of vaultListKeys(net)) vaultDelete(net, k);
}

function makeDaemon(id: string) {
  db.run(
    "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
    [id, net, JSON.stringify({ role: "host_supervisor", scoped_secrets_capable: true })],
  );
  return id;
}

function makeBoundChild(daemonId: string, childId: string) {
  db.run(
    "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
    [childId, net, JSON.stringify({ node_secrets_capable: true })],
  );
  db.run(
    `INSERT INTO node_daemon_bindings
      (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, '/tmp/test', ?5, 'active', ?6, ?6)`,
    [uid("bind"), net, childId, daemonId, owner, Date.now()],
  );
  return childId;
}

function makeNode(id: string) {
  db.run(
    "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
    [id, net, JSON.stringify({ node_secrets_capable: true })],
  );
  return id;
}

const human = (userId: string) => ({ userId, isNode: false, networkId: net });
const nodeCaller = (userId: string) => ({ userId, isNode: true, networkId: net });

beforeEach(() => {
  cleanup();
  process.env.ANET_HUB_SECRET_VAULT_KEY = "55".repeat(32);
  _resetVaultKeyForTest();
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [owner]);
  db.run("INSERT INTO users(user_id,username,password_hash,role) VALUES(?1,?1,'x','user')", [member]);
  db.run("INSERT INTO networks(network_id,network_name,owner_id) VALUES(?1,?1,?2)", [net, owner]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'owner')", [owner, net]);
  db.run("INSERT INTO network_members(user_id,network_id,role) VALUES(?1,?2,'member')", [member, net]);
  vaultUpsert(net, VAULT_KEY, SECRET_VALUE);
});

afterAll(cleanup);

describe("ANet Hub 密钥分发 Phase 1 — Daemon / 绑定节点 / 别名映射 / 双轨兼容", () => {
  test("Daemon 默认层支持 from_vault 单向注入，读与回执绝不回显明文", () => {
    const daemonId = makeDaemon(uid("d_vault"));
    const created = requestScopedSecrets(human(owner), daemonId, null, "put", VAULT_KEY, undefined, 0, true) as any;
    expect(created.ok).toBe(true);
    expect(JSON.stringify(created)).not.toContain(SECRET_VALUE);

    const readBefore = getScopedSecrets(human(owner), created.request_id) as any;
    expect(readBefore.ok).toBe(true);
    expect(JSON.stringify(readBefore)).not.toContain(SECRET_VALUE);

    const pulled = pullScopedSecrets({ ok: true, networkId: net, daemonNodeId: daemonId, daemonAlias: daemonId }) as any;
    expect(pulled.ok).toBe(true);
    const req = pulled.requests.find((r: any) => r.request_id === created.request_id);
    expect(req).toBeDefined();
    expect(req.key).toBe(VAULT_KEY);
    expect(req.value).toBe(SECRET_VALUE);

    const ack = ackScopedSecrets(
      { ok: true, networkId: net, daemonNodeId: daemonId, daemonAlias: daemonId },
      created.request_id,
      {
        network_id: net, daemon_node_id: daemonId, node_id: null,
        revision: 1, activation: "next_start",
        keys: [{ key: VAULT_KEY, source: "daemon" }],
      },
    ) as any;
    expect(ack.ok).toBe(true);
    expect(JSON.stringify(ack)).not.toContain(SECRET_VALUE);
  });

  test("Daemon 绑定子节点支持 from_vault + 别名映射（vaultKey=PROD_GH_PAT -> key=GITHUB_TOKEN）", () => {
    const daemonId = makeDaemon(uid("d_alias"));
    const childId = makeBoundChild(daemonId, uid("c_alias"));

    const created = requestScopedSecrets(
      human(owner), daemonId, childId, "put", ALIAS_KEY, undefined, 0, true, VAULT_KEY,
    ) as any;
    expect(created.ok).toBe(true);

    const pulled = pullScopedSecrets({ ok: true, networkId: net, daemonNodeId: daemonId, daemonAlias: daemonId }) as any;
    const req = pulled.requests.find((r: any) => r.request_id === created.request_id);
    expect(req.node_id).toBe(childId);
    expect(req.key).toBe(ALIAS_KEY);
    expect(req.value).toBe(SECRET_VALUE);
  });

  test("独立节点支持 from_vault + 别名映射（vaultKey -> key）且不泄明文", () => {
    const nodeId = makeNode(uid("n_alias"));
    const created = requestNodeSecrets(
      human(owner), nodeId, "put", ALIAS_KEY, undefined, 0, true, VAULT_KEY,
    ) as any;
    expect(created.ok).toBe(true);

    const pulled = pullNodeSecrets({ ok: true, networkId: net, daemonNodeId: nodeId, daemonAlias: nodeId }) as any;
    const req = pulled.requests.find((r: any) => r.request_id === created.request_id);
    expect(req.key).toBe(ALIAS_KEY);
    expect(req.value).toBe(SECRET_VALUE);

    const ack = ackNodeSecrets(
      { ok: true, networkId: net, daemonNodeId: nodeId, daemonAlias: nodeId },
      created.request_id,
      {
        network_id: net, daemon_node_id: null, node_id: nodeId,
        revision: 1, activation: "hot_applied",
        keys: [{ key: ALIAS_KEY, source: "node" }],
      },
    ) as any;
    expect(ack.ok).toBe(true);
    expect(JSON.stringify(ack)).not.toContain(SECRET_VALUE);
  });

  test("安全拒绝：member、isNode、混传 value、非 fromVault 传 vaultKey、缺失键均被拒", () => {
    const daemonId = makeDaemon(uid("d_sec"));
    expect((requestScopedSecrets(human(member), daemonId, null, "put", VAULT_KEY, undefined, 0, true) as any).error)
      .toBe("secret_admin_required");
    expect((requestScopedSecrets(nodeCaller(owner), daemonId, null, "put", VAULT_KEY, undefined, 0, true) as any).error)
      .toBe("user_token_required");
    expect((requestScopedSecrets(human(owner), daemonId, null, "put", VAULT_KEY, "manual", 0, true) as any).error)
      .toBe("invalid_secret_input");
    expect((requestScopedSecrets(human(owner), daemonId, null, "put", ALIAS_KEY, "manual", 0, false, VAULT_KEY) as any).error)
      .toBe("invalid_secret_input");
    expect((requestScopedSecrets(human(owner), daemonId, null, "put", "MISSING_KEY", undefined, 0, true) as any).error)
      .toBe("vault_key_missing");
  });

  test("渐进双轨兼容：未配 ANET_HUB_SECRET_VAULT_KEY 时，from_vault 优雅返回错误码，老模式明文写入 100% 照旧成功", () => {
    const nodeId = makeNode(uid("n_compat"));
    delete process.env.ANET_HUB_SECRET_VAULT_KEY;
    _resetVaultKeyForTest();

    // 新模式明确返回结构化错误，不抛未捕获异常
    const vaultTry = requestNodeSecrets(human(owner), nodeId, "put", VAULT_KEY, undefined, 0, true) as any;
    expect(vaultTry).toEqual({ ok: false, error: "vault_master_key_missing" });

    // 老模式直填完全不受影响
    const legacyPut = requestNodeSecrets(human(owner), nodeId, "put", "LEGACY_KEY", "legacy-val-ok", 0, false) as any;
    expect(legacyPut.ok).toBe(true);
  });
});
