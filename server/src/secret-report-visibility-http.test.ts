// #5867 — 真 HTTP + 真 MCP report_status 回归：
//   1) report_status schema 保留 launcher_secrets_delegated / external_secret_server /
//      missing_secret_keys / respawn_secret_read_error（绝不被 zod 静默剥除）
//   2) GET /api/nodes 仅对 owner/admin 投影 missing_secret_keys，对 member/viewer/node token 绝不透出
//   3) GET /api/status 对 external_secret_server 节点不宣称 secret_grants_capable
//   4) POST /api/secrets/grants 对外置服务节点与 claude-code-cli 节点返回 400 grant_target_unsupported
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
let ownerToken = "";
let adminToken = "";
let memberToken = "";
let viewerToken = "";
let extNodeId = "";
let extAlias = "";
let extNodeToken = "";
let cliNodeId = "";
let cliAlias = "";
let cliNodeToken = "";

async function api(token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body: json, text };
}

async function reportStatus(token: string, nodeId: string, alias: string, snapshot: Record<string, unknown>, task?: string) {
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
      params: {
        name: "report_status",
        arguments: {
          resume_id: `r_${alias}`,
          alias,
          status: "idle",
          ...(task !== undefined ? { task } : {}),
          node_id: nodeId,
          config_snapshot: { model: "openai/gpt-5", ...snapshot },
        },
      },
    }),
  });
  await r.text();
  return r.status;
}

beforeAll(async () => {
  _resetVaultKeyForTest();
  const owner = register(`sv_owner_${stamp}`, PW, undefined, "SV Owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  networkId = owner.network_id!;
  const ownerId = owner.user!.user_id;

  extNodeId = `n_sv_ext_${stamp}`;
  extAlias = `sv-ext-${stamp}`;
  extNodeToken = createNetworkTokenForNode(ownerId, networkId, extAlias, extNodeId).token!;

  cliNodeId = `n_sv_cli_${stamp}`;
  cliAlias = `sv-cli-${stamp}`;
  cliNodeToken = createNetworkTokenForNode(ownerId, networkId, cliAlias, cliNodeId).token!;
  db.run("UPDATE nodes SET runtime = 'claude-code-cli' WHERE node_id = ?1", [cliNodeId]);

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

describe("#5867 report_status 保留字段、missing_secret_keys 权限边界与授权拒绝", () => {
  test("真 MCP report_status 保留四个密钥诊断字段，不遭 zod 静默丢弃", async () => {
    const st = await reportStatus(
      extNodeToken,
      extNodeId,
      extAlias,
      {
        node_secrets_capable: true,
        secret_grants_capable: true,
        launcher_secrets_delegated: true,
        external_secret_server: true,
        missing_secret_keys: ["OPENAI_API_KEY", "S2AGI_GITHUB_PAT"],
        respawn_secret_read_error: "secret_store_corrupt",
      },
      "缺少运行所需密钥（请联系管理员重新授权）",
    );
    expect(st).toBe(200);

    const row = db.get<{ config_snapshot: string }>("SELECT config_snapshot FROM nodes WHERE node_id = ?1", extNodeId)!;
    const snap = JSON.parse(row.config_snapshot);
    expect(snap.launcher_secrets_delegated).toBe(true);
    expect(snap.external_secret_server).toBe(true);
    expect(snap.missing_secret_keys).toEqual(["OPENAI_API_KEY", "S2AGI_GITHUB_PAT"]);
    expect(snap.respawn_secret_read_error).toBe("secret_store_corrupt");
  });

  test("GET /api/nodes 仅对 owner/admin 返回 missing_secret_keys；member/viewer/node token 绝不可见", async () => {
    const findExt = async (tok: string) => {
      const r = await api(tok, "GET", `/api/nodes?network_id=${networkId}`);
      expect(r.status).toBe(200);
      return ((r.body?.nodes ?? []) as Array<Record<string, unknown>>).find(n => n.node_id === extNodeId)!;
    };

    const ownerRow = await findExt(ownerToken);
    expect(ownerRow.external_secret_server).toBe(true);
    expect(ownerRow.missing_secret_keys).toEqual(["OPENAI_API_KEY", "S2AGI_GITHUB_PAT"]);
    expect(ownerRow).not.toHaveProperty("config_snapshot");

    const adminRow = await findExt(adminToken);
    expect(adminRow.external_secret_server).toBe(true);
    expect(adminRow.missing_secret_keys).toEqual(["OPENAI_API_KEY", "S2AGI_GITHUB_PAT"]);

    for (const tok of [memberToken, viewerToken, extNodeToken]) {
      const row = await findExt(tok);
      expect(row.external_secret_server).toBe(true);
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

  test("POST /api/secrets/grants 拒绝 external_secret_server 与 claude-code-cli 节点并返回 400 grant_target_unsupported", async () => {
    const rExt = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "SECRET_VIS_KEY",
      targets: [{ target_type: "node", target_id: extNodeId }],
    });
    expect(rExt.status).toBe(400);
    expect(rExt.body?.error).toBe("grant_target_unsupported");
    expect(rExt.body?.reason).toBe("external_secret_server_unsupported");

    const rCli = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "SECRET_VIS_KEY",
      targets: [{ target_type: "node", target_id: cliNodeId }],
    });
    expect(rCli.status).toBe(400);
    expect(rCli.body?.error).toBe("grant_target_unsupported");
    expect(rCli.body?.reason).toBe("claude_code_cli_unsupported");
  });
});
