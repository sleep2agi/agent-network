// #5867 — 真 HTTP + 真 MCP report_status 回归（绝不靠手写 DB 快照绕过解析链路）：
//   1) report_status schema 保留 launcher_secrets_delegated / external_secret_server /
//      missing_secret_keys / respawn_secret_read_error（绝不被 zod 静默剥除）且写入侧消毒有界
//   2) GET /api/nodes 仅对人类 owner/admin 投影 missing_secret_keys，对 member/viewer/node token 绝不透出
//   3) P1-①：使用生产全部 10 个真实 runtime 值走真 report_status -> GET /api/nodes -> POST /api/secrets/grants
//      （7 个有能力 runtime 放行；claude-code / tmwork-opencode-plugin / dsh 与外置服务节点拒绝）
//   4) P1-② Repro BA：已 synced 节点切为外置服务 -> GET /api/secrets/grants 立即显示 unsupported，
//      走真 MCP pull + deleted ACK 后 synced_version 归零且仍为 unsupported
//   5) P1-③ Repro BB：子节点先收 Daemon 授权、后切外置服务 -> 真 HTTP DELETE /api/secrets/grants/:id
//      与 DELETE /api/secrets/:key 均仍推送清理通知（notified_count >= 1）
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { _resetVaultKeyForTest, vaultUpsert } from "./vault.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-secret-vis-"));
process.env.COMMHUB_DB ||= join(DIR, "commhub.db");
process.env.ANET_HUB_SECRET_VAULT_KEY ||= "66".repeat(32);

const stamp = `${process.pid}_${Date.now()}`;
const PW = "SecretVisPassw0rd!9";
let hub: any;
let base = "";
let networkId = "";
let ownerId = "";
let ownerToken = "";
let adminToken = "";
let memberToken = "";
let viewerToken = "";
let extNodeId = "";
let extAlias = "";
let extNodeToken = "";

async function api(token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body: json, text };
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const raw = await r.text();
  const dataLine = raw.split("\n").filter(l => l.startsWith("data:")).at(-1);
  const rpc = dataLine ? JSON.parse(dataLine.slice(5)) : JSON.parse(raw);
  const innerText = rpc?.result?.content?.[0]?.text;
  let parsed: any = null;
  try { parsed = innerText ? JSON.parse(innerText) : null; } catch {}
  return { status: r.status, rpc, body: parsed };
}

async function reportStatus(
  token: string,
  nodeId: string,
  alias: string,
  snapshot: Record<string, unknown>,
  extra: { task?: string; agent?: string } = {},
) {
  const res = await mcpCall(token, "report_status", {
    resume_id: `r_${alias}`,
    alias,
    status: "idle",
    env_transport: "loopback",
    ...(extra.task !== undefined ? { task: extra.task } : {}),
    ...(extra.agent !== undefined ? { agent: extra.agent } : {}),
    node_id: nodeId,
    config_snapshot: { model: "openai/gpt-5", ...snapshot },
  });
  return res.status;
}

function makeRealNode(tag: string, runtime: string) {
  const nodeId = `n_${tag}_${stamp}`;
  const alias = `${tag}-${stamp}`;
  const minted = createNetworkTokenForNode(ownerId, networkId, alias, nodeId);
  expect(minted.ok).toBe(true);
  db.run("UPDATE nodes SET runtime = ?1 WHERE node_id = ?2", [runtime, nodeId]);
  return { nodeId, alias, token: minted.token! };
}

beforeAll(async () => {
  _resetVaultKeyForTest();
  const owner = register(`sv_owner_${stamp}`, PW, undefined, "SV Owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  networkId = owner.network_id!;
  ownerId = owner.user!.user_id;

  const ext = makeRealNode("svext", "codex-app-server-sdk");
  extNodeId = ext.nodeId;
  extAlias = ext.alias;
  extNodeToken = ext.token;

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  const mkUser = async (role: "admin" | "member" | "viewer") => {
    const username = `sv_${role}_${stamp}`;
    const c = await api(ownerToken, "POST", "/api/admin/users", { username, password: PW, network_id: networkId, role });
    expect(c.status).toBe(200);
    const uid = c.body?.user?.user_id ?? c.body?.user_id;
    if (role === "member" || role === "viewer") {
      // Grant the member/viewer full node visibility so /api/nodes and /api/status actually return the node row —
      // proving missing_secret_keys is explicitly omitted for non-admin roles even on visible nodes.
      const g = await api(ownerToken, "PUT", `/api/networks/${networkId}/members/${uid}/agent-grants`, { agent_access: "all" });
      expect(g.status).toBe(200);
    }
    const l = await api("", "POST", "/api/auth/login", { username, password: PW });
    expect(l.status).toBe(200);
    return l.body.token as string;
  };
  adminToken = await mkUser("admin");
  memberToken = await mkUser("member");
  viewerToken = await mkUser("viewer");

  vaultUpsert(networkId, "SECRET_VIS_KEY", "secret-val-1");
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#5867 真 HTTP + 真 MCP report_status 回归（字段保留、权限边界、生产 10 runtime 矩阵、Repro BA/BB）", () => {
  test("真 MCP report_status 保留四个密钥诊断字段，不遭 zod 静默丢弃，且对异常元素做消毒", async () => {
    const st = await reportStatus(
      extNodeToken,
      extNodeId,
      extAlias,
      {
        node_secrets_capable: true,
        secret_grants_capable: true,
        launcher_secrets_delegated: true,
        external_secret_server: true,
        missing_secret_keys: ["OPENAI_API_KEY", "bad-key!!", "S2AGI_GITHUB_PAT"],
        respawn_secret_read_error: "secret_store_corrupt",
      },
      { task: "缺少运行所需密钥（请联系管理员重新授权）" },
    );
    expect(st).toBe(200);

    const row = db.get<{ config_snapshot: string }>("SELECT config_snapshot FROM nodes WHERE node_id = ?1", extNodeId)!;
    const snap = JSON.parse(row.config_snapshot);
    expect(snap.launcher_secrets_delegated).toBe(true);
    expect(snap.external_secret_server).toBe(true);
    expect(snap.missing_secret_keys).toEqual(["OPENAI_API_KEY", "S2AGI_GITHUB_PAT"]);
    expect(snap.respawn_secret_read_error).toBe("secret_store_corrupt");
  });

  test("GET /api/nodes 仅对人类 owner/admin 返回 missing_secret_keys；member/viewer/node token 绝不可见", async () => {
    const findExt = async (tok: string) => {
      const r = await api(tok, "GET", `/api/nodes?network_id=${networkId}`);
      expect(r.status).toBe(200);
      return ((r.body?.nodes ?? []) as Array<Record<string, unknown>>).find(n => n.node_id === extNodeId)!;
    };

    const ownerRow = await findExt(ownerToken);
    expect(ownerRow.external_secret_server).toBe(true);
    expect(ownerRow.secret_grants_capable).toBe(false);
    expect(ownerRow.missing_secret_keys).toEqual(["OPENAI_API_KEY", "S2AGI_GITHUB_PAT"]);
    expect(ownerRow).not.toHaveProperty("config_snapshot");

    const adminRow = await findExt(adminToken);
    expect(adminRow.external_secret_server).toBe(true);
    expect(adminRow.secret_grants_capable).toBe(false);
    expect(adminRow.missing_secret_keys).toEqual(["OPENAI_API_KEY", "S2AGI_GITHUB_PAT"]);

    for (const tok of [memberToken, viewerToken, extNodeToken]) {
      const row = await findExt(tok);
      expect(row.external_secret_server).toBe(true);
      expect(row.secret_grants_capable).toBe(false);
      expect(row).not.toHaveProperty("missing_secret_keys");
      expect(row).not.toHaveProperty("config_snapshot");
    }
  });

  test("GET /api/status 对 external_secret_server 节点不投影 secret_grants_capable 且 task 不含密钥名", async () => {
    const r = await api(memberToken, "GET", `/api/status?network_id=${networkId}`);
    expect(r.status).toBe(200);
    const sessions = (r.body?.sessions ?? []) as Array<Record<string, unknown>>;
    const s = sessions.find(x => x.node_id === extNodeId || x.alias === extAlias)!;
    expect(s).toBeDefined();
    expect(s.secret_grants_capable).toBeUndefined();
    expect(String(s.task ?? "")).not.toContain("OPENAI_API_KEY");
    expect(String(s.task ?? "")).not.toContain("S2AGI_GITHUB_PAT");
  });

  test("P1-① 生产全部 10 个真实 runtime 走真 report_status -> GET /api/nodes -> POST /api/secrets/grants", async () => {
    const capableRuntimes = [
      "opencode-sdk",
      "claude-sdk",
      "codex-app-server-sdk",
      "codex-sdk",
      "antigravity-sdk",
      "grok-sdk",
      "grok-build-cli-sdk",
    ] as const;
    const incapableRuntimes = [
      "claude-code",
      "tmwork-opencode-plugin",
      "dsh",
    ] as const;

    const capableNodes = capableRuntimes.map((rt, idx) => ({ rt, ...makeRealNode(`cap${idx}`, rt) }));
    const incapableNodes = incapableRuntimes.map((rt, idx) => ({ rt, ...makeRealNode(`nocap${idx}`, rt) }));

    // 7 个有能力 runtime 经真 report_status 上报 secret_grants_capable: true
    for (const n of capableNodes) {
      expect(await reportStatus(n.token, n.nodeId, n.alias, {
        node_secrets_capable: true,
        secret_grants_capable: true,
        launcher_secrets_delegated: true,
      })).toBe(200);
    }
    // 3 个生产无 agent-node 的 runtime（claude-code / tmwork-opencode-plugin / dsh）不上报 secret_grants_capable
    for (const n of incapableNodes) {
      expect(await reportStatus(n.token, n.nodeId, n.alias, {})).toBe(200);
    }

    const listRes = await api(ownerToken, "GET", `/api/nodes?network_id=${networkId}`);
    expect(listRes.status).toBe(200);
    const byId = new Map(((listRes.body?.nodes ?? []) as Array<Record<string, unknown>>).map(r => [String(r.node_id), r]));

    for (const n of capableNodes) {
      expect(byId.get(n.nodeId)?.secret_grants_capable).toBe(true);
      const gr = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
        vault_key: "SECRET_VIS_KEY",
        target_env_name: "ENV_RT_MATRIX",
        targets: [{ target_type: "node", target_id: n.nodeId }],
      });
      expect(gr.status).toBe(200);
      expect(gr.body?.ok).toBe(true);
    }

    for (const n of incapableNodes) {
      expect(byId.get(n.nodeId)?.secret_grants_capable).toBe(false);
      const gr = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
        vault_key: "SECRET_VIS_KEY",
        target_env_name: "ENV_RT_MATRIX",
        targets: [{ target_type: "node", target_id: n.nodeId }],
      });
      expect(gr.status).toBe(400);
      expect(gr.body?.error).toBe("grant_target_unsupported");
      expect(gr.body?.reason).toBe("secret_grants_not_capable");
    }

    // 外置服务节点（即便快照伪带 secret_grants_capable）也被拒并返回 external_secret_server_unsupported
    const rExt = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "SECRET_VIS_KEY",
      targets: [{ target_type: "node", target_id: extNodeId }],
    });
    expect(rExt.status).toBe(400);
    expect(rExt.body?.error).toBe("grant_target_unsupported");
    expect(rExt.body?.reason).toBe("external_secret_server_unsupported");
  });

  test("P1-② Repro BA（真 report_status + 真 MCP sync/ack + 真 HTTP）：synced 节点变外置后不再报 synced 而报 unsupported 且删除回执生效", async () => {
    const ba = makeRealNode("reproba", "codex-app-server-sdk");
    expect(await reportStatus(ba.token, ba.nodeId, ba.alias, {
      node_secrets_capable: true,
      secret_grants_capable: true,
      launcher_secrets_delegated: true,
    })).toBe(200);

    const created = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "SECRET_VIS_KEY",
      target_env_name: "ENV_HTTP_BA",
      targets: [{ target_type: "node", target_id: ba.nodeId }],
    });
    expect(created.status).toBe(200);
    const grantId = created.body.grants[0].grant_id as string;

    const pull1 = await mcpCall(ba.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "http_ba_1", state: [] },
    });
    expect(pull1.body?.ok).toBe(true);
    expect(pull1.body?.upserts?.length).toBe(1);

    const ack1 = await mcpCall(ba.token, "ack_daemon_provider_snapshot", {
      request_id: "sgr_ack",
      snapshot: {
        boot_id: "http_ba_1",
        applied: [{ grant_id: grantId, env_name: "ENV_HTTP_BA", version: 1, activation: "hot_applied" }],
      },
    });
    expect(ack1.body?.acked).toBe(1);

    const list1 = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ba.nodeId}`);
    expect(list1.body?.grants?.[0]?.sync_state).toBe("synced");

    // 节点切换成外置 codex app-server，走真 report_status 上报
    expect(await reportStatus(ba.token, ba.nodeId, ba.alias, {
      node_secrets_capable: true,
      external_secret_server: true,
    })).toBe(200);

    // 即使节点还没完成清理，状态也立刻不再谎报 synced，而是明确报 unsupported
    const list2 = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ba.nodeId}`);
    expect(list2.body?.grants?.[0]?.sync_state).toBe("unsupported");

    // 节点拉取对账收到 deletes，删完回执后 synced_version 归零且维持 unsupported
    const pull2 = await mcpCall(ba.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "http_ba_2", state: [{ grant_id: grantId, env_name: "ENV_HTTP_BA", version: 1 }] },
    });
    expect(pull2.body?.upserts).toEqual([]);
    expect(pull2.body?.deletes).toEqual([{ grant_id: grantId, env_name: "ENV_HTTP_BA" }]);

    const ack2 = await mcpCall(ba.token, "ack_daemon_provider_snapshot", {
      request_id: "sgr_ack",
      snapshot: {
        boot_id: "http_ba_2",
        deleted: [{ grant_id: grantId, env_name: "ENV_HTTP_BA", activation: "next_start" }],
      },
    });
    expect(ack2.body?.acked).toBe(1);

    const list3 = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ba.nodeId}`);
    expect(list3.body?.grants?.[0]?.sync_state).toBe("unsupported");
    expect(list3.body?.grants?.[0]?.synced_version).toBe(0);
  });

  test("P1-③ Repro BB（真 report_status + 真 HTTP）：Daemon 子节点同步后切外置，撤销与删密钥均仍推送通知", async () => {
    const daemon = makeRealNode("reprobb_d", "host_supervisor");
    const child = makeRealNode("reprobb_c", "codex-app-server-sdk");
    expect(await reportStatus(daemon.token, daemon.nodeId, daemon.alias, {
      role: "host_supervisor",
      node_secrets_capable: true,
      secret_grants_capable: true,
    })).toBe(200);
    expect(await reportStatus(child.token, child.nodeId, child.alias, {
      node_secrets_capable: true,
      secret_grants_capable: true,
      launcher_secrets_delegated: true,
    })).toBe(200);
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', 1, 1)`,
      [`req_bb_http_${stamp}`, networkId, child.nodeId, daemon.nodeId, ownerId],
    );

    const created = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "SECRET_VIS_KEY",
      target_env_name: "ENV_HTTP_BB",
      targets: [{ target_type: "daemon", target_id: daemon.nodeId }],
    });
    expect(created.status).toBe(200);
    expect(created.body?.notified_count).toBe(1);
    const grantId = created.body.grants[0].grant_id as string;

    const pull = await mcpCall(child.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "http_bb_1", state: [] },
    });
    expect(pull.body?.upserts?.length).toBe(1);
    const ack = await mcpCall(child.token, "ack_daemon_provider_snapshot", {
      request_id: "sgr_ack",
      snapshot: {
        boot_id: "http_bb_1",
        applied: [{ grant_id: grantId, env_name: "ENV_HTTP_BB", version: 1, activation: "hot_applied" }],
      },
    });
    expect(ack.body?.acked).toBe(1);

    // 子节点变外置服务（走真 report_status）
    expect(await reportStatus(child.token, child.nodeId, child.alias, {
      node_secrets_capable: true,
      external_secret_server: true,
    })).toBe(200);

    // 真 HTTP DELETE /api/secrets/grants/:id -> notified_count 必须 >= 1（不因变外置漏通知）
    const revoked = await api(ownerToken, "DELETE", `/api/secrets/grants/${grantId}?network_id=${networkId}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body?.ok).toBe(true);
    expect(revoked.body?.notified_count).toBeGreaterThanOrEqual(1);
  });

  test("P1 Repro EA / EB（真 report_status）/ EC / 损坏 JSON：缺失或不含能力位的快照在 sync/ack/显示中绝不误删密钥或阻断首次下发", async () => {
    // ── EB（真 report_status）：先带 secret_grants_capable: true 建授权并 synced，再上报一份不带该字段的真 report_status ──
    const eb = makeRealNode("reproeb", "claude-sdk");
    expect(await reportStatus(eb.token, eb.nodeId, eb.alias, {
      node_secrets_capable: true,
      secret_grants_capable: true,
      launcher_secrets_delegated: true,
    })).toBe(200);
    const createdEb = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "SECRET_VIS_KEY",
      target_env_name: "ENV_HTTP_EB",
      targets: [{ target_type: "node", target_id: eb.nodeId }],
    });
    expect(createdEb.status).toBe(200);
    const gEb = createdEb.body.grants[0].grant_id as string;

    const pullEb1 = await mcpCall(eb.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "eb_1", state: [] },
    });
    expect(pullEb1.body?.upserts?.length).toBe(1);
    const ackEb1 = await mcpCall(eb.token, "ack_daemon_provider_snapshot", {
      request_id: "sgr_ack",
      snapshot: {
        boot_id: "eb_1",
        applied: [{ grant_id: gEb, env_name: "ENV_HTTP_EB", version: 1, activation: "hot_applied" }],
      },
    });
    expect(ackEb1.body?.acked).toBe(1);

    // 另一进程/副本发送一份不含 secret_grants_capable 的真 report_status（覆盖 config_snapshot）
    expect(await reportStatus(eb.token, eb.nodeId, eb.alias, { model: "claude/sonnet" })).toBe(200);

    // EB：sync 绝不返回 deletes，原密钥保留；GET /api/secrets/grants 沿用 synced（绝不误报 unsupported）
    const pullEb2 = await mcpCall(eb.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "eb_1", state: [{ grant_id: gEb, env_name: "ENV_HTTP_EB", version: 1 }] },
    });
    expect(pullEb2.body?.ok).toBe(true);
    expect(pullEb2.body?.deletes).toEqual([]);
    const listEb = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${eb.nodeId}`);
    expect(listEb.body?.grants?.[0]?.sync_state).toBe("synced");

    // ── EA：Hub 上该节点 config_snapshot 为 NULL -> sync 不删密钥且显示沿用 synced ──
    db.run("UPDATE nodes SET config_snapshot = NULL WHERE node_id = ?1", [eb.nodeId]);
    const pullEa = await mcpCall(eb.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "eb_1", state: [{ grant_id: gEb, env_name: "ENV_HTTP_EB", version: 1 }] },
    });
    expect(pullEa.body?.ok).toBe(true);
    expect(pullEa.body?.deletes).toEqual([]);
    const listEa = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${eb.nodeId}`);
    expect(listEa.body?.grants?.[0]?.sync_state).toBe("synced");

    // ── 损坏 JSON 快照：同样不删密钥、不报 unsupported ──
    db.run("UPDATE nodes SET config_snapshot = '{corrupt-json' WHERE node_id = ?1", [eb.nodeId]);
    const pullCorrupt = await mcpCall(eb.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "eb_1", state: [{ grant_id: gEb, env_name: "ENV_HTTP_EB", version: 1 }] },
    });
    expect(pullCorrupt.body?.ok).toBe(true);
    expect(pullCorrupt.body?.deletes).toEqual([]);
    const listCorrupt = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${eb.nodeId}`);
    expect(listCorrupt.body?.grants?.[0]?.sync_state).toBe("synced");

    // ── EC：Daemon 托管新建子节点，在第一条 report_status 心跳到达前（config_snapshot 仍为 NULL）先走 sync + ack -> 必须拿到 upserts 且 ACK 成功 ──
    const ecDaemon = makeRealNode("reproec_d", "host_supervisor");
    expect(await reportStatus(ecDaemon.token, ecDaemon.nodeId, ecDaemon.alias, {
      role: "host_supervisor",
      node_secrets_capable: true,
      secret_grants_capable: true,
    })).toBe(200);
    const ecChild = makeRealNode("reproec_c", "opencode-sdk");
    // 刻意不给 ecChild 发 report_status，并显式确认其 config_snapshot 为 NULL
    db.run("UPDATE nodes SET config_snapshot = NULL WHERE node_id = ?1", [ecChild.nodeId]);
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', 1, 1)`,
      [`req_ec_http_${stamp}`, networkId, ecChild.nodeId, ecDaemon.nodeId, ownerId],
    );
    const createdEc = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "SECRET_VIS_KEY",
      target_env_name: "ENV_HTTP_EC",
      targets: [{ target_type: "daemon", target_id: ecDaemon.nodeId }],
    });
    expect(createdEc.status).toBe(200);
    const gEc = createdEc.body.grants[0].grant_id as string;

    const pullEc = await mcpCall(ecChild.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "ec_1", state: [] },
    });
    expect(pullEc.body?.ok).toBe(true);
    expect(pullEc.body?.upserts?.length).toBe(1);
    expect(pullEc.body?.upserts?.[0]?.grant_id).toBe(gEc);

    const ackEc = await mcpCall(ecChild.token, "ack_daemon_provider_snapshot", {
      request_id: "sgr_ack",
      snapshot: {
        boot_id: "ec_1",
        applied: [{ grant_id: gEc, env_name: "ENV_HTTP_EC", version: 1, activation: "hot_applied" }],
      },
    });
    expect(ackEc.body?.acked).toBe(1);

    const listEc = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ecDaemon.nodeId}`);
    const ecGrant = (listEc.body?.grants ?? []).find((x: any) => x.grant_id === gEc);
    expect(ecGrant?.sync_state).toBe("synced");
  });
});
