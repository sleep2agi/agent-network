// #5924 PR A — 保险库密钥分组（PATCH /api/secrets/:key/group）真 HTTP + 真 MCP 集成测试
// 本地走临时 SQLite；CI 通过 COMMHUB_TEST_PG_URL 在真实 PostgreSQL 上原样执行。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-secret-group-http-"));
process.env.COMMHUB_DB ||= join(DIR, "commhub.db");
const MASTER_KEY = "66".repeat(32);
process.env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;

const stamp = `${process.pid}_${Date.now()}`;
const PW = "SecretGroupHttpPassw0rd!9";
let hub: any;
let base = "";
let networkId = "";
let ownerToken = "";
let networkBId = "";
let ownerBToken = "";
let adminToken = "";
let memberToken = "";
let viewerToken = "";
let nodeToken = "";
let dbMod: typeof import("./db.js");
let vaultMod: typeof import("./vault.js");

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

async function rawApi(token: string, method: string, path: string, rawBody: string) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    body: rawBody,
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
  dbMod = await import("./db.js");
  vaultMod = await import("./vault.js");
  const authMod = await import("./auth.js");
  vaultMod._resetVaultKeyForTest();

  const owner = authMod.register(`sgh_owner_${stamp}`, PW, undefined, "SGH Owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  networkId = owner.network_id!;
  nodeToken = authMod.createNetworkTokenForNode(owner.user!.user_id, networkId, `sgh-node-${stamp}`, `n_sgh_${stamp}`).token!;

  const ownerB = authMod.register(`sgh_owner_b_${stamp}`, PW, undefined, "SGH Owner B");
  expect(ownerB.ok).toBe(true);
  ownerBToken = ownerB.token!;
  networkBId = ownerB.network_id!;

  const serverMod: any = await import("./server.js");
  hub = serverMod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  const mkUser = async (role: "admin" | "member" | "viewer") => {
    const username = `sgh_${role}_${stamp}`;
    const c = await api(ownerToken, "POST", "/api/admin/users", { username, password: PW, network_id: networkId, role });
    expect(c.status).toBe(200);
    const l = await api("", "POST", "/api/auth/login", { username, password: PW });
    expect(l.status).toBe(200);
    return l.body.token as string;
  };
  adminToken = await mkUser("admin");
  memberToken = await mkUser("member");
  viewerToken = await mkUser("viewer");

  vaultMod.vaultUpsert(networkId, "HTTP_GRP_A", "http_grp_secret_alpha_111");
  vaultMod.vaultUpsert(networkId, "HTTP_GRP_B", "http_grp_multi_1\nhttp_grp_multi_2");
}, 30_000);

afterAll(() => {
  process.env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;
  try { vaultMod?._resetVaultKeyForTest(); } catch {}
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#5924 PR A 真 HTTP + 真 MCP 回归（SQLite & PostgreSQL 通用）", () => {
  test("独立端点 PATCH /group 与 PATCH /meta 互不覆盖；严格 body 校验；大小写敏感；清空支持 null 与空白", async () => {
    // 1) 初始列表：owner/admin 带 include_grants=1 返回 group_name: null（键必须存在，供 App 能力探测）
    const initList = await api(ownerToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    expect(initList.status).toBe(200);
    const initA = (initList.body.keys as any[]).find(k => k.key === "HTTP_GRP_A");
    expect(initA).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(initA, "group_name")).toBe(true);
    expect(initA.group_name).toBeNull();
    const origUpdatedAt = initA.updated_at;

    // 2) 先写 description
    const meta1 = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/meta?network_id=${networkId}`, {
      description: "原有用途说明",
    });
    expect(meta1.status).toBe(200);
    const descUpdatedAt = meta1.body.description_updated_at;

    // 3) 写 group_name（含 NFC + emoji）绝不影响 description / updated_at / version
    await new Promise(r => setTimeout(r, 15));
    const grp1 = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, {
      group_name: "  Cafe\u0301 🔑  ",
    });
    expect(grp1.status).toBe(200);
    expect(grp1.body).toEqual({
      ok: true,
      network_id: networkId,
      key: "HTTP_GRP_A",
      group_name: "Caf\u00e9 🔑",
      updated_at: origUpdatedAt,
    });

    const afterGrp = await api(ownerToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    expect(afterGrp.status).toBe(200);
    const rowA = (afterGrp.body.keys as any[]).find(k => k.key === "HTTP_GRP_A");
    expect(rowA.group_name).toBe("Caf\u00e9 🔑");
    expect(rowA.description).toBe("原有用途说明");
    expect(rowA.description_updated_at).toBe(descUpdatedAt);
    expect(rowA.updated_at).toBe(origUpdatedAt);
    expect(rowA.version).toBe(1);

    // 4) 再改 /meta 的 description，绝不覆盖 group_name
    const meta2 = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/meta?network_id=${networkId}`, {
      description: "更新后的用途说明",
    });
    expect(meta2.status).toBe(200);
    const afterMeta2 = await api(ownerToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    const rowA2 = (afterMeta2.body.keys as any[]).find(k => k.key === "HTTP_GRP_A");
    expect(rowA2.description).toBe("更新后的用途说明");
    expect(rowA2.group_name).toBe("Caf\u00e9 🔑");

    // 5) 严格 body 校验：缺字段 / 多余字段 / 非对象 / 损坏 JSON 一律 400 且不修改已存分组
    for (const badBody of [{}, { group_name: "AI", description: "越界" }, { group_name: "AI", extra: 1 }, [], "AI", 42]) {
      const bad = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, badBody);
      expect(bad.status).toBe(400);
      expect(bad.body?.error).toBe("invalid_group_name");
    }
    const badJson = await rawApi(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, "{broken");
    expect(badJson.status).toBe(400);
    expect(badJson.body?.error).toBe("invalid JSON");

    // 按 Unicode 类别拒绝（Cc/Cf/Cs/Zl/Zp/Hangul filler，含家庭 emoji 与 JSON 转义孤立代理项），绝不静默删掉也绝不 500
    for (const badVal of [
      "AI\u0007模型", "AI\n模型", "\tAI",                    // Cc
      "AI\u202E模型", "AI\u200B模型", "AI\u180E模型",         // Cf
      "AI\u2061模型", "AI\u2064模型", `AI${"\u{E0041}"}模型`,  // Cf
      "研发👨‍👩‍👧‍👦组",                                          // Cf (ZWJ 复合表情)
      "AI\u2028模型",                                          // Zl
      "AI\u2029模型",                                          // Zp
      "AI\u115F模型", "AI\u1160模型", "AI\u3164模型", "AI\uFFA0模型", // Hangul fillers
    ]) {
      const r = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, { group_name: badVal });
      expect(r.status).toBe(400);
      expect(r.body?.error).toBe("invalid_group_name");
      expect(typeof r.body?.message).toBe("string");
      expect(r.body.message).toContain("分组名");
    }
    // 孤立代理项（经原始 JSON 转义送达，PG 若未拦截直接写库会因无效 UTF-8 报 500；必须稳定 400）
    for (const rawLone of ['{"group_name":"AI\\ud800模型"}', '{"group_name":"AI\\udc00模型"}']) {
      const r = await rawApi(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, rawLone);
      expect(r.status).toBe(400);
      expect(r.body?.error).toBe("invalid_group_name");
      expect(typeof r.body?.message).toBe("string");
    }
    const tooLong = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, {
      group_name: "🔑".repeat(41),
    });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body?.error).toBe("group_name_too_long");
    expect(typeof tooLong.body?.message).toBe("string");

    // 上述非法请求均未污染原分组
    const stillUnchanged = await api(ownerToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    expect((stillUnchanged.body.keys as any[]).find(k => k.key === "HTTP_GRP_A").group_name).toBe("Caf\u00e9 🔑");

    // 6) 大小写敏感：GitHub 与 github 并存
    expect((await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, { group_name: "GitHub" })).status).toBe(200);
    expect((await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_B/group?network_id=${networkId}`, { group_name: "github" })).status).toBe(200);
    const caseList = await api(ownerToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    expect((caseList.body.keys as any[]).find(k => k.key === "HTTP_GRP_A").group_name).toBe("GitHub");
    expect((caseList.body.keys as any[]).find(k => k.key === "HTTP_GRP_B").group_name).toBe("github");

    // 7) 清空分组：null 与纯空格均落库 NULL（验证 PostgreSQL typed NULL 绑定）
    const clrNull = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, { group_name: null });
    expect(clrNull.status).toBe(200);
    expect(clrNull.body.group_name).toBeNull();
    const clrBlank = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_B/group?network_id=${networkId}`, { group_name: "   " });
    expect(clrBlank.status).toBe(200);
    expect(clrBlank.body.group_name).toBeNull();
    const afterClr = await api(ownerToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    expect((afterClr.body.keys as any[]).find(k => k.key === "HTTP_GRP_A").group_name).toBeNull();
    expect((afterClr.body.keys as any[]).find(k => k.key === "HTTP_GRP_B").group_name).toBeNull();
  });

  test("读写权限边界：写仅 Owner（401/403/404/400）；读仅 Owner/Admin 且需 include_grants=1，绝不泄露给 Member/Viewer/默认模式/节点", async () => {
    expect((await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, { group_name: "核心生产" })).status).toBe(200);

    // 写权限
    expect((await api("", "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, { group_name: "x" })).status).toBe(401);
    for (const tok of [adminToken, memberToken, viewerToken]) {
      const r = await api(tok, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, { group_name: "越权" });
      expect(r.status).toBe(403);
      expect(r.body?.error).toBe("secret_owner_only");
    }
    expect((await api(nodeToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, { group_name: "越权" })).status).toBe(403);
    const missingKey = await api(ownerToken, "PATCH", `/api/secrets/MISSING_GRP_KEY/group?network_id=${networkId}`, { group_name: "生产" });
    expect(missingKey.status).toBe(404);
    expect(missingKey.body?.error).toBe("vault_key_missing");
    const badKey = await api(ownerToken, "PATCH", `/api/secrets/bad-key/group?network_id=${networkId}`, { group_name: "生产" });
    expect(badKey.status).toBe(400);
    expect(badKey.body?.error).toBe("invalid_secret_key");

    // 读权限：Owner/Admin 带 include_grants=1 可见 group_name
    for (const tok of [ownerToken, adminToken]) {
      const r = await api(tok, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
      expect(r.status).toBe(200);
      expect((r.body.keys as any[]).find(k => k.key === "HTTP_GRP_A").group_name).toBe("核心生产");

      // 不带 include_grants=1 严格保持 { key, updated_at }
      const plain = await api(tok, "GET", `/api/secrets?network_id=${networkId}`);
      expect(plain.status).toBe(200);
      const plainRow = (plain.body.keys as any[]).find(k => k.key === "HTTP_GRP_A");
      expect(Object.keys(plainRow).sort()).toEqual(["key", "updated_at"]);
      expect(plainRow).not.toHaveProperty("group_name");
    }

    // Member / Viewer 即使传 ?include_grants=1 也绝不可见 group_name
    for (const tok of [memberToken, viewerToken]) {
      const r = await api(tok, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
      expect(r.status).toBe(200);
      const row = (r.body.keys as any[]).find(k => k.key === "HTTP_GRP_A");
      expect(Object.keys(row).sort()).toEqual(["key", "updated_at"]);
      expect(row).not.toHaveProperty("group_name");
    }

    // 节点令牌 403
    expect((await api(nodeToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`)).status).toBe(403);
  });

  test("真 HTTP + 真 MCP 防泄漏、反向检查、主密钥缺失 503、删后重建不复活分组与 schema 探针", async () => {
    // 1) 启发式拦截
    const looksLike = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, {
      group_name: "sk-proj-abc1234567890XYZ",
    });
    expect(looksLike.status).toBe(400);
    expect(looksLike.body?.error).toBe("group_name_looks_like_secret");

    // 2) 跨密钥明文拦截（含多行折叠）
    const crossKey = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, {
      group_name: "http_grp_multi_1 http_grp_multi_2",
    });
    expect(crossKey.status).toBe(400);
    expect(crossKey.body?.error).toBe("group_name_contains_secret");

    // 3) 先写 group_name，后经真 MCP upsert_network_secret 写同值密钥 -> 拒绝并返回 conflict_key
    const preGrp = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, {
      group_name: "future_http_group_secret_7766",
    });
    expect(preGrp.status).toBe(200);
    const upConflict = await mcpCall(ownerToken, "upsert_network_secret", {
      network_id: networkId,
      key: "HTTP_GRP_C",
      value: "future_http_group_secret_7766",
    });
    expect(upConflict.body?.ok).toBe(false);
    expect(upConflict.body?.error).toBe("group_name_contains_secret");
    expect(upConflict.body?.conflict_key).toBe("HTTP_GRP_A");

    // 4) 主密钥缺失：写非空 group_name -> 503 vault_master_key_missing；清空 -> 200
    try {
      delete process.env.ANET_HUB_SECRET_VAULT_KEY;
      vaultMod._resetVaultKeyForTest();
      const noMaster = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, {
        group_name: "无主密钥应被拒",
      });
      expect(noMaster.status).toBe(503);
      expect(noMaster.body?.error).toBe("vault_master_key_missing");

      const clearNoMaster = await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_A/group?network_id=${networkId}`, {
        group_name: null,
      });
      expect(clearNoMaster.status).toBe(200);
      expect(clearNoMaster.body?.group_name).toBeNull();
    } finally {
      process.env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;
      vaultMod._resetVaultKeyForTest();
    }

    // 5) 删除密钥后，空分组自然消失；重建同名 key 时 group_name 仍为 null
    expect((await api(ownerToken, "PATCH", `/api/secrets/HTTP_GRP_B/group?network_id=${networkId}`, { group_name: "将被删除组" })).status).toBe(200);
    const delRes = await api(ownerToken, "DELETE", `/api/secrets/HTTP_GRP_B?network_id=${networkId}`);
    expect(delRes.status).toBe(200);
    const recreate = await mcpCall(ownerToken, "upsert_network_secret", {
      network_id: networkId,
      key: "HTTP_GRP_B",
      value: "recreated_http_grp_b_value_999",
    });
    expect(recreate.body?.ok).toBe(true);
    const afterRecreate = await api(ownerToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    expect((afterRecreate.body.keys as any[]).find(k => k.key === "HTTP_GRP_B").group_name).toBeNull();

    // 6) 当前后端（SQLite 或真实 PostgreSQL）schema 探针健康
    expect(dbMod.vaultSchemaHealth.ok).toBe(true);
    expect(dbMod.checkVaultSchemaColumns(dbMod.db)).toEqual({ ok: true });
  });

  test("跨网络隔离：两个网络同名密钥，PATCH A 不改 B 的 group_name 及整行，GET 各看各的，跨网操作 403", async () => {
    vaultMod.vaultUpsert(networkId, "HTTP_CROSS_SHARED", "http_cross_a_secret_001");
    vaultMod.vaultUpsert(networkBId, "HTTP_CROSS_SHARED", "http_cross_b_secret_002");

    expect((await api(ownerBToken, "PATCH", `/api/secrets/HTTP_CROSS_SHARED/meta?network_id=${networkBId}`, {
      description: "网络B专属说明",
    })).status).toBe(200);
    expect((await api(ownerBToken, "PATCH", `/api/secrets/HTTP_CROSS_SHARED/group?network_id=${networkBId}`, {
      group_name: "网络B原组",
    })).status).toBe(200);

    const readFullRow = (netId: string, key: string) => {
      const row = dbMod.db.get<any>(
        `SELECT network_id, key, ciphertext, iv, tag, version, fingerprint, delivery_mode,
                description, description_updated_at, group_name, created_at, updated_at
           FROM network_secrets WHERE network_id = ?1 AND key = ?2`,
        netId, key,
      );
      expect(row).toBeTruthy();
      return {
        ...row,
        ciphertext: Buffer.from(row.ciphertext).toString("hex"),
        iv: Buffer.from(row.iv).toString("hex"),
        tag: Buffer.from(row.tag).toString("hex"),
      };
    };

    const beforeRowB = readFullRow(networkBId, "HTTP_CROSS_SHARED");

    // 改网络 A 的同名密钥分组，再清空
    const patchA = await api(ownerToken, "PATCH", `/api/secrets/HTTP_CROSS_SHARED/group?network_id=${networkId}`, {
      group_name: "网络A新组",
    });
    expect(patchA.status).toBe(200);
    expect(readFullRow(networkBId, "HTTP_CROSS_SHARED")).toEqual(beforeRowB);

    // GET 各看各的
    const listA = await api(ownerToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    const listB = await api(ownerBToken, "GET", `/api/secrets?network_id=${networkBId}&include_grants=1`);
    expect(listA.status).toBe(200);
    expect(listB.status).toBe(200);
    expect((listA.body.keys as any[]).find(k => k.key === "HTTP_CROSS_SHARED")?.group_name).toBe("网络A新组");
    expect((listB.body.keys as any[]).find(k => k.key === "HTTP_CROSS_SHARED")?.group_name).toBe("网络B原组");

    // 清空网络 A 后，网络 B 整行仍丝毫未变
    const clearA = await api(ownerToken, "PATCH", `/api/secrets/HTTP_CROSS_SHARED/group?network_id=${networkId}`, {
      group_name: null,
    });
    expect(clearA.status).toBe(200);
    expect(readFullRow(networkBId, "HTTP_CROSS_SHARED")).toEqual(beforeRowB);

    // 跨网络写/读越权均被拒（ownerB 为普通用户非 Hub 超管，对网络 A 读/写均 403；owner 对网络 B 写也 403）
    const crossPatchAtoB = await api(ownerToken, "PATCH", `/api/secrets/HTTP_CROSS_SHARED/group?network_id=${networkBId}`, {
      group_name: "越权篡改",
    });
    expect(crossPatchAtoB.status).toBe(403);
    const crossPatchBtoA = await api(ownerBToken, "PATCH", `/api/secrets/HTTP_CROSS_SHARED/group?network_id=${networkId}`, {
      group_name: "越权篡改",
    });
    expect(crossPatchBtoA.status).toBe(403);
    const crossGetBtoA = await api(ownerBToken, "GET", `/api/secrets?network_id=${networkId}&include_grants=1`);
    expect(crossGetBtoA.status).toBe(403);
    expect(readFullRow(networkBId, "HTTP_CROSS_SHARED")).toEqual(beforeRowB);
  });
});
