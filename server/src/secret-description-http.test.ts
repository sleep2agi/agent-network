// #4003 — 真 HTTP + 真 MCP 回归（绝不跳过 HTTP 路由）：
//   1) P1-④：GET /api/secrets?include_grants=1 仅向 owner/admin 返回 description / description_updated_at /
//      version / fingerprint / delivery_mode / active_grants_count / synced_grants_count；
//      普通 member / viewer 即使传 ?include_grants=1 也只能拿到 { key, updated_at }；node token 403
//   2) P1-⑤ CB/CC/CD/CE：跨密钥值、多行换行值、先写描述后真 MCP upsert_network_secret 反查、
//      解密失败返回 503 拒绝保存
//   3) P2-⑥⑦ CF/CH：PATCH /api/secrets/:key/meta 不改 updated_at 只更新 description_updated_at；
//      控制字符与双向文字符（U+202E）自动过滤
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNetworkTokenForNode, register } from "./auth.js";
import { vaultSchemaHealth } from "./db.js";
import { _resetVaultKeyForTest, vaultUpsert } from "./vault.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-secret-desc-http-"));
process.env.COMMHUB_DB ||= join(DIR, "commhub.db");
const MASTER_KEY = "55".repeat(32);
process.env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;

const stamp = `${process.pid}_${Date.now()}`;
const PW = "SecretDescHttpPassw0rd!7";
let hub: any;
let base = "";
let networkId = "";
let ownerToken = "";
let adminToken = "";
let memberToken = "";
let viewerToken = "";
let nodeToken = "";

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
  return { status: r.status, body: parsed };
}

beforeAll(async () => {
  _resetVaultKeyForTest();
  const owner = register(`sdh_owner_${stamp}`, PW, undefined, "SDH Owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  networkId = owner.network_id!;
  nodeToken = createNetworkTokenForNode(owner.user!.user_id, networkId, `sdh-node-${stamp}`, `n_sdh_${stamp}`).token!;

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  const mkUser = async (role: "admin" | "member" | "viewer") => {
    const username = `sdh_${role}_${stamp}`;
    const c = await api(ownerToken, "POST", "/api/admin/users", { username, password: PW, network_id: networkId, role });
    expect(c.status).toBe(200);
    const l = await api("", "POST", "/api/auth/login", { username, password: PW });
    expect(l.status).toBe(200);
    return l.body.token as string;
  };
  adminToken = await mkUser("admin");
  memberToken = await mkUser("member");
  viewerToken = await mkUser("viewer");

  vaultUpsert(networkId, "HTTP_DESC_A", "alpha_secret_http_111");
  vaultUpsert(networkId, "HTTP_DESC_B", "beta_multi_part1\nbeta_multi_part2");
}, 30_000);

afterAll(() => {
  process.env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;
  _resetVaultKeyForTest();
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#4003 真 HTTP 回归（④ 成员不可见元数据、⑤ CB/CC/CD/CE、⑥ CF、⑦ CH）", () => {
  test("P1-④ + P2-⑥⑦：owner/admin 可见 description/version/fingerprint/授权数；member/viewer 传 ?include_grants=1 仅见 {key, updated_at}；PATCH 不改 updated_at 且过滤控制/双向字符", async () => {
    const beforeList = await api(ownerToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    expect(beforeList.status).toBe(200);
    const beforeA = (beforeList.body.keys as any[]).find(k => k.key === "HTTP_DESC_A");
    expect(beforeA).toBeDefined();
    const origUpdatedAt = beforeA.updated_at;

    await new Promise(r => setTimeout(r, 15));
    const patched = await api(ownerToken, "PATCH", `/api/secrets/HTTP_DESC_A/meta?network_id=${networkId}`, {
      description: "生产语音\u202E主账号\u0007说明",
    });
    expect(patched.status).toBe(200);
    expect(patched.body.ok).toBe(true);
    expect(patched.body.description).toBe("生产语音主账号说明");
    expect(patched.body.updated_at).toBe(origUpdatedAt);
    expect(patched.body.description_updated_at).toBeGreaterThan(origUpdatedAt);

    // Owner 与 Admin 均可见扩展元数据
    for (const tok of [ownerToken, adminToken]) {
      const r = await api(tok, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
      expect(r.status).toBe(200);
      const rowA = (r.body.keys as any[]).find(k => k.key === "HTTP_DESC_A");
      expect(rowA.description).toBe("生产语音主账号说明");
      expect(rowA.description_updated_at).toBe(patched.body.description_updated_at);
      expect(rowA.updated_at).toBe(origUpdatedAt);
      expect(rowA.version).toBe(1);
      expect(typeof rowA.fingerprint).toBe("string");
      expect(rowA.fingerprint.length).toBe(6);
      expect(rowA.active_grants_count).toBe(0);
      expect(rowA.synced_grants_count).toBe(0);
    }

    // Member 与 Viewer 即使显式带 ?include_grants=1 也绝不可见 description / version / fingerprint / delivery_mode / 授权数
    for (const tok of [memberToken, viewerToken]) {
      const r = await api(tok, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
      expect(r.status).toBe(200);
      const rowA = (r.body.keys as any[]).find(k => k.key === "HTTP_DESC_A");
      expect(Object.keys(rowA).sort()).toEqual(["key", "updated_at"]);
      expect(rowA).not.toHaveProperty("description");
      expect(rowA).not.toHaveProperty("description_updated_at");
      expect(rowA).not.toHaveProperty("version");
      expect(rowA).not.toHaveProperty("fingerprint");
      expect(rowA).not.toHaveProperty("delivery_mode");
      expect(rowA).not.toHaveProperty("active_grants_count");
      expect(rowA).not.toHaveProperty("synced_grants_count");
    }

    // 节点令牌 403
    const nodeRes = await api(nodeToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    expect(nodeRes.status).toBe(403);
  });

  test("P1-⑤ 真 HTTP + 真 MCP Repro CB / CC / CD / CE：跨密钥、换行值、upsert 反查与解密失败 503 拒绝", async () => {
    // CB + CD：把 HTTP_DESC_B 的多行值粘贴进 HTTP_DESC_A 的描述 -> 400 description_contains_secret
    const cb = await api(ownerToken, "PATCH", `/api/secrets/HTTP_DESC_A/meta?network_id=${networkId}`, {
      description: "借用 beta_multi_part1 beta_multi_part2 备注",
    });
    expect(cb.status).toBe(400);
    expect(cb.body?.error).toBe("description_contains_secret");

    // CC：先写描述，再通过真 MCP upsert_network_secret 把密钥设成同一值 -> 拒绝
    const preDesc = await api(ownerToken, "PATCH", `/api/secrets/HTTP_DESC_A/meta?network_id=${networkId}`, {
      description: "future_secret_val_998877",
    });
    expect(preDesc.status).toBe(200);
    const upSame = await mcpCall(ownerToken, "upsert_network_secret", {
      network_id: networkId,
      key: "HTTP_DESC_A",
      value: "future_secret_val_998877",
    });
    expect(upSame.body?.ok).toBe(false);
    expect(upSame.body?.error).toBe("description_contains_secret");
    expect(upSame.body?.conflict_key).toBe("HTTP_DESC_A");

    // CE：主密钥丢失时写入非空描述返回 503，绝不静默放行
    try {
      delete process.env.ANET_HUB_SECRET_VAULT_KEY;
      _resetVaultKeyForTest();
      const ce = await api(ownerToken, "PATCH", `/api/secrets/HTTP_DESC_A/meta?network_id=${networkId}`, {
        description: "此时主密钥缺失应被拒",
      });
      expect(ce.status).toBe(503);
      expect(ce.body?.error).toBe("vault_master_key_missing");
    } finally {
      process.env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;
      _resetVaultKeyForTest();
    }

    // #5867 跟进 ③：vaultSchemaHealth 降级时真实 /health 返回 degraded + vault_schema_degraded
    const hOk = await api(ownerToken, "GET", "/health");
    expect(hOk.status).toBe(200);
    expect(hOk.body?.status).toBe("ok");
    expect(hOk.body?.status_reasons).toEqual([]);

    const origHealthOk = vaultSchemaHealth.ok;
    try {
      vaultSchemaHealth.ok = false;
      const hDeg = await api(ownerToken, "GET", "/health");
      expect(hDeg.status).toBe(200);
      expect(hDeg.body?.status).toBe("degraded");
      expect(hDeg.body?.status_reasons).toContain("vault_schema_degraded");
    } finally {
      vaultSchemaHealth.ok = origHealthOk;
    }
  });
});
