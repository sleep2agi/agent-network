// #3294 —— 节点侧的**字节标识**：report_status 收 build_commit ⇒ /api/nodes 投影可见。
//
// 为什么不是「加一列就完了」：Hub 的 report_status schema 对**不认识的键是静默丢弃**的
// （源码里那段 #1545 注释写得很清楚）。所以这条链路必须三处同时成立：
//   ① schema 里有这个键（否则 zod 丢掉）
//   ② 写路径把它落库（否则写不进去）
//   ③ 读路径把它投影出来（否则界面上看不见）
// 少任何一处，现场表现都是「节点明明发了、hub 上没有」，与 daemon 侧 bug 一模一样。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register, createNetworkTokenForNode } from "./auth.js";
import { db } from "./db.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-build-commit-"));
const STAMP = Date.now();
let BASE = "";
let hub: any = null;
let USER = "";
let NET = "";
let ntok = "";
let utok = "";
let ALIAS = "";
const PW = "BuildCommitPassw0rd!x";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";   // 40 hex，固定值便于断言

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function rpc(method: string, params: any, token = ntok) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { ...auth(token), "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: method, arguments: params } }),
  });
  const raw = await res.text();
  const line = raw.split("\n").find((l) => l.startsWith("data: "));
  const env = JSON.parse(line ? line.slice(6) : raw);
  try { return JSON.parse(env.result.content[0].text); } catch { return { ok: false, raw }; }
}

async function nodes(token = ntok) {
  const res = await fetch(`${BASE}/api/nodes?network_id=${NET}`, { headers: auth(token) });
  return (await res.json()) as any;
}

beforeAll(async () => {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
  process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
  process.env.HOST = "127.0.0.1";
  USER = `bc_user_${STAMP}`;
  ALIAS = `bc-node-${STAMP}`;
  const reg = register(USER, PW);
  utok = reg.token!;
  NET = reg.network_id!;
  const minted = createNetworkTokenForNode(reg.user!.user_id, NET, ALIAS, `node_bc_${STAMP}`);
  expect(minted.ok).toBe(true);
  ntok = minted.token!;
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

function report(extra: Record<string, unknown> = {}) {
  return rpc("report_status", {
    resume_id: `resume_bc_${STAMP}`, alias: ALIAS, status: "idle",
    version: "2.5.0-preview.169", node_id: `node_bc_${STAMP}`, network_id: NET, ...extra,
  });
}

describe("#3294 节点上报 build_commit 的三段链路", () => {
  // 顺序是有意的：先没有、再有、再坏。同一行节点，三个阶段各读一次。
  test("① 没报 ⇒ null，且 note 说明「这不是缺陷」", async () => {
    // 老节点不报这个字段；把「没报」与「没有标识」压成同一个 null 会让人去查错方向，
    // 所以投影里同时给一个 note。
    expect((await report()).ok).toBe(true);
    const row = (await nodes()).nodes.find((n: any) => n.alias === ALIAS);
    expect(row).toBeDefined();
    expect(row.build_commit).toBeNull();
    expect(typeof row.build_note).toBe("string");
    expect(row.build_note).toContain("没有上报");
  });

  test("② 🔴 报了 ⇒ 落库 ⇒ /api/nodes 投影里读得到，且与 version 是两个东西", async () => {
    expect((await report({ build_commit: COMMIT })).ok).toBe(true);
    const row = (await nodes()).nodes.find((n: any) => n.alias === ALIAS);
    expect(row.build_commit).toBe(COMMIT);
    // ⚠️ `/api/nodes` 的投影里**没有** version 这一列（实测：拿到的 row.version 是 undefined）。
    // 所以「两个东西」这句不能靠对比 row.version 来断言 —— 那会变成在测一个不存在的字段。
    // 用上报时的字面量比：字节标识不可能是版本标签。
    expect(row.build_commit).not.toBe("2.5.0-preview.169");
  });

  test("③ 形状不对的 build_commit 被 schema 拒（不是静默丢弃）", async () => {
    // 与「静默丢弃」相反的那一半：**已知键但值不合规**必须报错，
    // 否则「发了个坏值」会和「没发」同形。
    const r = await report({ resume_id: `resume_bc3_${STAMP}`, build_commit: "NOT-HEX" });
    expect(r.ok).toBeFalsy();
  });
});

// #3144 —— 与 build_commit 同一个坑：**schema 里没有的键会被 zod 静默丢掉**。
// 所以「/api/nodes 能读到 opencode_catalog_seen_at」必须走一次真实的
// report_status → 落库 → 投影，而不是读一个镜像映射（镜像永远不会红）。
describe("#3144 opencode_catalog_seen_at 的三段链路（真 HTTP）", () => {
  test("报了两个字段 ⇒ 投影里都读得到", async () => {
    expect((await report({
      config_snapshot: {
        opencode_catalog: ["openai/gpt-6.1-terra", "kimi-code-plan-cn/k3.1-pro"],
        opencode_catalog_seen_at: "2026-11-01T02:00:00Z",
      },
    })).ok).toBe(true);
    const row = (await nodes()).nodes.find((n: any) => n.alias === ALIAS);
    expect(row.opencode_catalog).toEqual(["openai/gpt-6.1-terra", "kimi-code-plan-cn/k3.1-pro"]);
    expect(row.opencode_catalog_seen_at).toBe("2026-11-01T02:00:00Z");
  });

  test("只报目录、不报时刻 ⇒ 时刻是 null（不是空串、不是当前时间）", async () => {
    expect((await report({ config_snapshot: { opencode_catalog: ["a/b"] } })).ok).toBe(true);
    const row = (await nodes()).nodes.find((n: any) => n.alias === ALIAS);
    expect(row.opencode_catalog).toEqual(["a/b"]);
    expect(row.opencode_catalog_seen_at).toBeNull();
    expect(row.opencode_catalog_seen_at).not.toBe("");
    expect(row.opencode_catalog_variants).toBeNull();
  });

  test("admin 2026-11-11：思考档位随清单上报 ⇒ 投影里读得到", async () => {
    expect((await report({ config_snapshot: {
      opencode_catalog: ["deepseek/deepseek-flash"],
      opencode_catalog_variants: ["deepseek/deepseek-flash=none,low,high,max"],
    } })).ok).toBe(true);
    const row = (await nodes()).nodes.find((n: any) => n.alias === ALIAS);
    expect(row.opencode_catalog_variants).toEqual(["deepseek/deepseek-flash=none,low,high,max"]);
  });
});

test("variant capability survives authenticated report_status schema and storage", async () => {
  expect((await report({ config_snapshot: { opencode_variant_config_capable: true, model_effective: "fixture/model", modelVariant: "high" } })).ok).toBe(true);
  const row = db.get<{ config_snapshot: string }>("SELECT config_snapshot FROM nodes WHERE node_id = ?1", `node_bc_${STAMP}`);
  expect(JSON.parse(row!.config_snapshot).opencode_variant_config_capable).toBe(true);
  expect(JSON.parse(row!.config_snapshot)).toMatchObject({ model_effective: "fixture/model", modelVariant: "high" });
  const configResponse = await fetch(`${BASE}/api/nodes/node_bc_${STAMP}/config?network_id=${NET}`, { headers: auth(ntok) });
  expect(configResponse.status).toBe(200);
  expect(await configResponse.json()).toMatchObject({ model_effective: "fixture/model", modelVariant: "high", opencode_variant_config_capable: true });
  expect((await report({ config_snapshot: { opencode_variant_config_capable: "true" } })).ok).toBe(true);
  const bad = db.get<{ config_snapshot: string }>("SELECT config_snapshot FROM nodes WHERE node_id = ?1", `node_bc_${STAMP}`);
  expect(JSON.parse(bad!.config_snapshot).opencode_variant_config_capable).toBeUndefined();
});

test("variant-capable model update persists private ack policy across lost capability", async () => {
  const nodeId = `node_bc_${STAMP}`;
  expect((await report({ config_snapshot: { model: "fixture/model", opencode_variant_config_capable: true, flags: { opencodeGeneration: "v2", opencodeMode: "copresence" } } })).ok).toBe(true);
  db.run("UPDATE nodes SET runtime = ?1 WHERE node_id = ?2", ["opencode", nodeId]);
  const queued = await rpc("update_node_config", { node_id: nodeId, base_revision: 0, patch: { model: "fixture/model" } }, utok);
  expect(queued.ok).toBe(true);
  expect(JSON.parse(db.get<any>("SELECT patch_json FROM node_config_updates WHERE update_id = ?1", queued.update_id).patch_json)._anet_variant_ack_required).toBe(true);
  const pulled = await rpc("get_config_update", {});
  expect(pulled.update.patch._anet_variant_ack_required).toBeUndefined();
  expect((await report({ config_snapshot: { model: "fixture/model", flags: {} } })).ok).toBe(true);
  expect(db.get<any>("SELECT status FROM node_config_updates WHERE update_id = ?1", queued.update_id).status).toBe("pending");
  expect((await rpc("ack_config_update", { update_id: queued.update_id, status: "rejected", error: "test_complete" })).ok).toBe(true);
});

test("#4823 applied variant ack shows on GET config before the next heartbeat", async () => {
  const nodeId = `node_bc_${STAMP}`;
  expect((await report({ config_snapshot: { model: "fixture/model", modelVariant: "max", opencode_variant_config_capable: true, flags: { opencodeGeneration: "v2" } } })).ok).toBe(true);
  const readCfg = async () => (await (await fetch(`${BASE}/api/nodes/${nodeId}/config?network_id=${NET}`, { headers: auth(utok) })).json()) as any;
  const setVariant = async (modelVariant: string | null, ack: "applied" | "rejected") => {
    const before = await readCfg();
    const queued = await rpc("update_node_config", { node_id: nodeId, base_revision: before.config_revision, patch: { modelVariant } }, utok);
    expect(queued.ok).toBe(true);
    const pulled = await rpc("get_config_update", {});
    expect(pulled.update.update_id).toBe(queued.update_id);
    expect((await rpc("ack_config_update", { update_id: queued.update_id, status: ack, ...(ack === "rejected" ? { error: "variant_catalog" } : {}) })).ok).toBe(true);
    return readCfg();
  };
  expect((await readCfg()).modelVariant).toBe("max");
  // No heartbeat between ack and read: the hub must already show the new value.
  expect(await setVariant("high", "applied")).toMatchObject({ modelVariant: "high", last_update: { status: "applied" } });
  // A rejected ack never touches the shown value.
  expect(await setVariant("low", "rejected")).toMatchObject({ modelVariant: "high", last_update: { status: "rejected" } });
  // Clearing ("default" or null) shows null.
  expect((await setVariant("default", "applied")).modelVariant).toBeNull();
  // Other snapshot fields survive.
  const snap = JSON.parse(db.get<{ config_snapshot: string }>("SELECT config_snapshot FROM nodes WHERE node_id = ?1", nodeId)!.config_snapshot);
  expect(snap).toMatchObject({ model: "fixture/model", opencode_variant_config_capable: true, flags: { opencodeGeneration: "v2" } });
  // The next heartbeat is still the source of truth.
  expect((await report({ config_snapshot: { model: "fixture/model", modelVariant: "max", opencode_variant_config_capable: true } })).ok).toBe(true);
  expect((await readCfg()).modelVariant).toBe("max");
});

// Needs the TEST-ONLY OpenCode build at /tool/opencode (only in the V2 test image).
test.skipIf(!existsSync("/tool/opencode"))("TEST-ONLY real Hub HTTP and owned runtime variant via explicit node dispatch", async () => {
  const { openVettedOpenCodeCopresence } = await import("../../agent-node/src/runtime/opencode-copresence/runtime.js");
  const { OPENCODE_V2_BACKEND } = await import("../../agent-node/src/runtime/opencode-backend.js");
  const { applyVariantConfig } = await import("../../agent-node/src/runtime/opencode-copresence/variant-config-apply.js");
  const { readOpenCodeV2CatalogEndpoint } = await import("../../agent-node/src/runtime/opencode-v2-catalog-endpoint.js");
  const root = mkdtempSync(join(tmpdir(), "anet-hub-variant-"));
  const config = { model: "fixture/model", enabled_providers: ["fixture"], provider: { fixture: {
    name: "fixture", npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:1/v1", apiKey: "synthetic" },
    models: { model: { name: "model", limit: { context: 128000, output: 16000 }, variants: { high: {}, low: {} } } },
  } } };
  const noTmux = () => { throw Error("unexpected tmux"); };
  const session = await openVettedOpenCodeCopresence({ backend: OPENCODE_V2_BACKEND, binary: "/tool/opencode", cwd: root, workDir: root,
    env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"), ANET_VARIANT_TEST_ONLY: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    model: "fixture/model", startupTimeoutMs: 20000, tmuxRunner: noTmux, tmuxRespawn: noTmux });
  try {
    expect(session.variantConfigCapable).toBe(true);
    const endpoint = readOpenCodeV2CatalogEndpoint(root)!;
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      const r = await fetch(`${endpoint.url}/api/model`, { headers: { authorization: endpoint.authorization, "x-opencode-directory": endpoint.directory } });
      const body = await r.json() as any;
      ready = body.location?.directory === root && body.data?.some((row: any) => row.providerID === "fixture" && row.id === "model" && row.variants?.some((v: any) => v.id === "high"));
    }
    expect(ready).toBe(true);
    expect(await session.variantConfigReadback!()).toMatchObject({ providerID: "fixture", id: "model" });
    expect((await report({ config_snapshot: { opencode_variant_config_capable: true, model: "fixture/model" } })).ok).toBe(true);
    const nodeId = `node_bc_${STAMP}`;
    const queued = await rpc("update_node_config", { node_id: nodeId, base_revision: 0, patch: { modelVariant: "high" } }, utok);
    expect(queued.ok).toBe(true);
    const pulled = await rpc("get_config_update", {});
    expect(pulled.update).toMatchObject({ update_id: queued.update_id, patch: { modelVariant: "high" }, apply_mode: "hot" });
    const applied = await applyVariantConfig(session, pulled.update.patch);
    expect(applied).toMatchObject({ status: "applied", model: { providerID: "fixture", id: "model", variant: "high" } });
    // A matching heartbeat must not finalize the pending write.
    const observed = await session.variantConfigReadback!();
    expect(observed).toMatchObject({ providerID: "fixture", id: "model", variant: "high" });
    expect((await report({ config_snapshot: { opencode_variant_config_capable: true, model_effective: `${observed!.providerID}/${observed!.id}`, modelVariant: observed!.variant } })).ok).toBe(true);
    expect(db.get<any>("SELECT status FROM node_config_updates WHERE update_id = ?1", queued.update_id)?.status).toBe("pending");
    expect((await rpc("ack_config_update", { update_id: queued.update_id, status: "applied", new_revision: 1 })).ok).toBe(true);
    const read = await fetch(`${BASE}/api/nodes/${nodeId}/config?network_id=${NET}`, { headers: auth(utok) });
    expect(await read.json()).toMatchObject({ model_effective: "fixture/model", modelVariant: "high", last_update: { status: "applied" } });
    const invalid = await rpc("update_node_config", { node_id: nodeId, base_revision: 1, patch: { modelVariant: "not-listed" } }, utok);
    expect(invalid.ok).toBe(true);
    const invalidPull = await rpc("get_config_update", {});
    expect(await applyVariantConfig(session, invalidPull.update.patch)).toEqual({ status: "rejected", reason: "catalog" });
    expect(await session.selectedSessionModel!(session.sessionId)).toMatchObject({ variant: "high" });
    expect((await rpc("ack_config_update", { update_id: invalid.update_id, status: "rejected", error: "variant_catalog" })).ok).toBe(true);
    const clear = await rpc("update_node_config", { node_id: nodeId, base_revision: 1, patch: { modelVariant: null } }, utok);
    expect(clear.ok).toBe(true);
    const clearPull = await rpc("get_config_update", {});
    expect(clearPull.update.patch).toMatchObject({ modelVariant: null });
    expect(await applyVariantConfig(session, clearPull.update.patch)).toMatchObject({ status: "applied", model: { providerID: "fixture", id: "model", variant: "default" } });
    expect((await rpc("ack_config_update", { update_id: clear.update_id, status: "applied", new_revision: 2 })).ok).toBe(true);
    const actual = await session.variantConfigReadback!();
    expect(actual).toMatchObject({ providerID: "fixture", id: "model", variant: "default" });
    expect((await report({ config_snapshot: { opencode_variant_config_capable: true, model_effective: `${actual!.providerID}/${actual!.id}`, modelVariant: actual!.variant === "default" ? null : actual!.variant } })).ok).toBe(true);
    const clearRead = await fetch(`${BASE}/api/nodes/${nodeId}/config?network_id=${NET}`, { headers: auth(utok) });
    expect(await clearRead.json()).toMatchObject({ model_effective: "fixture/model", modelVariant: null, last_update: { status: "applied" } });
  } finally { await session.close(); }
}, 40000);
