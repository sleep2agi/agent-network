// #6352 (parent #6351 PR 1) — Real HTTP + MCP report_status E2E + auth/RBAC/isolation
// + zero MCP tools/list byte growth tests for Hub subscription accounts.
//
// Run (SQLite): cd server && bun run test --file=server/src/hub-subscription-accounts-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/hub-subscription-accounts-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { resetSubscriptionBackfillStateForTests } from "./hub-subscription-accounts.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let netA = "";
let netB = "";
let ownerAId = "";
let ownerAToken = "";
let adminAId = "";
let adminAToken = "";
let memberAId = "";
let memberAToken = "";
let viewerAId = "";
let viewerAToken = "";
let ownerBId = "";
let ownerBToken = "";

const NODE_OA1 = `sub6352-oa1-${stamp}`;
const NODE_OA1_ID = `n_sub6352_oa1_${stamp}`;
const NODE_OA2 = `sub6352-oa2-${stamp}`;
const NODE_OA2_ID = `n_sub6352_oa2_${stamp}`;
const NODE_MULTI = `sub6352-multi-${stamp}`;
const NODE_MULTI_ID = `n_sub6352_multi_${stamp}`;
const NODE_NETB = `sub6352-netb-${stamp}`;
const NODE_NETB_ID = `n_sub6352_netb_${stamp}`;

let tokOa1 = "";
let tokOa2 = "";
let tokMulti = "";
let tokNetB = "";

async function mcpRpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const raw = await res.text();
  const line = raw.split("\n").filter((x) => x.startsWith("data:")).at(-1);
  const rpc = line ? JSON.parse(line.slice(5)) : JSON.parse(raw);
  return { status: res.status, rpc };
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const { status, rpc } = await mcpRpc(token, "tools/call", { name, arguments: args });
  const text = String(rpc.result?.content?.[0]?.text ?? "");
  return { status, rpc, body: text ? JSON.parse(text) : null };
}

async function restFetch(token: string | null, path: string, init: RequestInit = {}) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  const text = await res.text();
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    text,
    body: text ? JSON.parse(text) : null,
  };
}

function seedRegisteredNode(opts: {
  nodeId: string;
  alias: string;
  networkId: string;
  ownerUserId: string;
  runtime?: string;
}) {
  const ts = new Date(Date.now() - 30_000).toISOString().replace("T", " ").slice(0, 19);
  db.run(
    `INSERT INTO nodes (
       node_id, node_name, alias, runtime, network_id, owner_user_id,
       lifecycle_state, config_snapshot, created_at, updated_at
     ) VALUES (?1, ?2, ?2, ?3, ?4, ?5, 'active', NULL, ?6, ?6)`,
    [opts.nodeId, opts.alias, opts.runtime ?? "codex-app-server", opts.networkId, opts.ownerUserId, ts],
  );
}

beforeAll(async () => {
  // Bootstrap super-admin first so ownerA / ownerB / adminA / memberA are ordinary users.
  const boot = register(`sub6352_boot_${stamp}`, "Sub6352-Boot-0!", undefined, "boot");
  expect(boot.ok).toBe(true);

  const regA = register(`sub6352_owner_a_${stamp}`, "Sub6352-OwnA-1!", undefined, "ownerA");
  expect(regA.ok).toBe(true);
  netA = regA.network_id!;
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;

  const regAdminA = register(`sub6352_admin_a_${stamp}`, "Sub6352-AdmA-1!", undefined, "adminA");
  expect(regAdminA.ok).toBe(true);
  adminAId = regAdminA.user!.user_id;
  adminAToken = regAdminA.token!;
  expect(addNetworkMember(netA, adminAId, "admin", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regMemberA = register(`sub6352_member_a_${stamp}`, "Sub6352-MemA-1!", undefined, "memberA");
  expect(regMemberA.ok).toBe(true);
  memberAId = regMemberA.user!.user_id;
  memberAToken = regMemberA.token!;
  expect(addNetworkMember(netA, memberAId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regViewerA = register(`sub6352_viewer_a_${stamp}`, "Sub6352-ViewA-1!", undefined, "viewerA");
  expect(regViewerA.ok).toBe(true);
  viewerAId = regViewerA.user!.user_id;
  viewerAToken = regViewerA.token!;
  expect(addNetworkMember(netA, viewerAId, "viewer", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regB = register(`sub6352_owner_b_${stamp}`, "Sub6352-OwnB-1!", undefined, "ownerB");
  expect(regB.ok).toBe(true);
  netB = regB.network_id!;
  ownerBId = regB.user!.user_id;
  ownerBToken = regB.token!;

  const t1 = createNetworkTokenForNode(ownerAId, netA, NODE_OA1, NODE_OA1_ID);
  const t2 = createNetworkTokenForNode(ownerAId, netA, NODE_OA2, NODE_OA2_ID);
  const t3 = createNetworkTokenForNode(ownerAId, netA, NODE_MULTI, NODE_MULTI_ID);
  const t4 = createNetworkTokenForNode(ownerBId, netB, NODE_NETB, NODE_NETB_ID);
  expect(t1.ok && t2.ok && t3.ok && t4.ok).toBe(true);
  tokOa1 = t1.token!;
  tokOa2 = t2.token!;
  tokMulti = t3.token!;
  tokNetB = t4.token!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(() => {
  db.run("DELETE FROM hub_subscription_account_deletions WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM hub_subscription_account_nodes WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM hub_subscription_accounts WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM sessions WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM nodes WHERE network_id IN (?1, ?2)", [netA, netB]);
  resetSubscriptionBackfillStateForTests();
  // Seed registered nodes (without config_snapshot) matching the node-bound tokens.
  seedRegisteredNode({ nodeId: NODE_OA1_ID, alias: NODE_OA1, networkId: netA, ownerUserId: ownerAId });
  seedRegisteredNode({ nodeId: NODE_OA2_ID, alias: NODE_OA2, networkId: netA, ownerUserId: ownerAId });
  seedRegisteredNode({ nodeId: NODE_MULTI_ID, alias: NODE_MULTI, networkId: netA, ownerUserId: ownerAId, runtime: "antigravity-sdk" });
  seedRegisteredNode({ nodeId: NODE_NETB_ID, alias: NODE_NETB, networkId: netB, ownerUserId: ownerBId });
});

afterAll(() => {
  try { server?.stop(true); } catch {}
});

describe("#6352 report_status auto-registration + REST GET/DELETE E2E", () => {
  test("aggregates OpenAI/Grok/AGY accounts from real report_status heartbeats, persists after offline, and supports provider filter", async () => {
    // 1. Node OA1 reports OpenAI with plaintext email (must be double-masked!) and T1 quota
    const r1 = await mcpCall(tokOa1, "report_status", {
      resume_id: `res_${NODE_OA1_ID}`,
      alias: NODE_OA1,
      node_id: NODE_OA1_ID,
      status: "idle",
      agent: "codex-app-server",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_account: "van.developer@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:00:00.000Z",
          source: "app_server_read",
          plan_type: "pro",
          primary: { used_pct: 25, remaining_pct: 75, window_minutes: 300, resets_at: "2026-12-16T06:00:00.000Z" },
          secondary: { used_pct: 40, remaining_pct: 60, window_minutes: 10080, resets_at: "2026-12-23T00:00:00.000Z" },
        },
      },
    });
    expect(r1.status).toBe(200);
    expect(r1.body?.ok).toBe(true);

    // 2. Node OA2 reports SAME masked OpenAI account with newer T2 quota
    const r2 = await mcpCall(tokOa2, "report_status", {
      resume_id: `res_${NODE_OA2_ID}`,
      alias: NODE_OA2,
      node_id: NODE_OA2_ID,
      status: "working",
      agent: "codex-app-server",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_account: "van***er@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:15:00.000Z",
          source: "app_server_updated",
          plan_type: "pro",
          primary: { used_pct: 60, remaining_pct: 40, window_minutes: 300, resets_at: "2026-12-16T06:00:00.000Z" },
          secondary: { used_pct: 45, remaining_pct: 55, window_minutes: 10080, resets_at: "2026-12-23T00:00:00.000Z" },
        },
      },
    });
    expect(r2.body?.ok).toBe(true);

    // 2b. Late/stale heartbeat from Node OA1 at T0 (01:05Z, 99% remaining) must NOT overwrite newer T2 (40%)!
    const rStale = await mcpCall(tokOa1, "report_status", {
      resume_id: `res_${NODE_OA1_ID}`,
      alias: NODE_OA1,
      node_id: NODE_OA1_ID,
      status: "idle",
      agent: "codex-app-server",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_account: "van***er@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:05:00.000Z",
          source: "rollout_token_count",
          plan_type: "pro",
          primary: { used_pct: 1, remaining_pct: 99, window_minutes: 300, resets_at: "2026-12-16T06:00:00.000Z" },
        },
      },
    });
    expect(rStale.body?.ok).toBe(true);

    // 3. Node MULTI reports Grok (exhausted) + Antigravity (healthy)
    const r3 = await mcpCall(tokMulti, "report_status", {
      resume_id: `res_${NODE_MULTI_ID}`,
      alias: NODE_MULTI,
      node_id: NODE_MULTI_ID,
      status: "idle",
      agent: "antigravity-sdk",
      config_snapshot: {
        grok_login_state: "logged_in",
        grok_account: "xai***09@x.ai",
        grok_quota: {
          status: "exhausted",
          observed_at: "2026-12-16T01:10:00.000Z",
          source: "acp_error_402",
          billing_cycle: "monthly",
          balance_exhausted: true,
          remaining_pct: 0,
          used_pct: 100,
          resets_at: "2027-01-01T00:00:00.000Z",
          remaining_usd: 0,
          limit_usd: 25,
          detail_code: "http_402_balance_exhausted",
        },
        agy_login_state: "logged_in",
        agy_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:12:00.000Z",
          account: "team.alpha@gmail.com",
          active_group: "Gemini 3 Pro",
          groups: [
            {
              name: "Gemini 3 Pro",
              buckets: [
                { id: "g5", window: "5h", remaining_pct: 80, remaining_fraction: 0.8, reset_at: "2026-12-16T06:00:00.000Z" },
                { id: "gw", window: "weekly", remaining_pct: 90, remaining_fraction: 0.9, reset_at: "2026-12-23T00:00:00.000Z" },
              ],
            },
          ],
        },
      },
    });
    expect(r3.body?.ok).toBe(true);

    // Query overview as ownerA
    const all = await restFetch(ownerAToken, `/api/hub/subscription-accounts?network_id=${netA}`);
    expect(all.status).toBe(200);
    expect(all.cacheControl).toBe("no-store");
    expect(all.text).not.toContain("van.developer@openai.com");
    expect(all.text).not.toContain("team.alpha@gmail.com");
    expect(all.body.ok).toBe(true);
    expect(all.body.network_id).toBe(netA);
    expect(all.body.summary).toEqual({
      total_accounts: 3,
      by_provider: { openai: 1, grok: 1, antigravity: 1 },
      low_quota_count: 1,
    });

    const oa = all.body.accounts.find((a: any) => a.provider === "openai");
    expect(oa.account_label).toBe("van***er@openai.com");
    expect(oa.plan_type).toBe("pro");
    expect(oa.quota.five_hour.remaining_pct).toBe(40);
    expect(oa.online_node_count).toBe(2);
    expect(oa.total_node_count).toBe(2);
    expect(oa.nodes.map((n: any) => n.node_id).sort()).toEqual([NODE_OA1_ID, NODE_OA2_ID].sort());

    const gr = all.body.accounts.find((a: any) => a.provider === "grok");
    expect(gr.status).toBe("exhausted");
    expect(gr.low_quota).toBe(true);
    expect(gr.quota.monthly.remaining_pct).toBe(0);
    expect(gr.quota.detail_code).toBe("http_402_balance_exhausted");

    const ag = all.body.accounts.find((a: any) => a.provider === "antigravity");
    expect(ag.account_label).toBe("tea***ha@gmail.com");
    expect(ag.status).toBe("ok");
    expect(ag.quota.five_hour.remaining_pct).toBe(80);
    expect(ag.quota.groups.length).toBe(1);

    // Provider filter & invalid provider 400
    const onlyOpenAi = await restFetch(ownerAToken, `/api/hub/subscription-accounts?network_id=${netA}&provider=openai`);
    expect(onlyOpenAi.status).toBe(200);
    expect(onlyOpenAi.body.summary.total_accounts).toBe(1);
    expect(onlyOpenAi.body.summary.by_provider).toEqual({ openai: 1, grok: 0, antigravity: 0 });
    expect(onlyOpenAi.body.accounts.length).toBe(1);

    const badProv = await restFetch(ownerAToken, `/api/hub/subscription-accounts?network_id=${netA}&provider=anthropic`);
    expect(badProv.status).toBe(400);
    expect(badProv.body.error).toBe("invalid_provider");

    // Node OA2 goes offline via report_status -> account persists, online_node_count drops 2 -> 1
    const rOff = await mcpCall(tokOa2, "report_status", {
      resume_id: `res_${NODE_OA2_ID}`,
      alias: NODE_OA2,
      node_id: NODE_OA2_ID,
      status: "offline",
    });
    expect(rOff.body?.ok).toBe(true);

    const afterOff = await restFetch(ownerAToken, `/api/hub/subscription-accounts?network_id=${netA}&provider=openai`);
    expect(afterOff.status).toBe(200);
    expect(afterOff.body.accounts[0].online_node_count).toBe(1);
    expect(afterOff.body.accounts[0].total_node_count).toBe(2);
    const n2Item = afterOff.body.accounts[0].nodes.find((n: any) => n.node_id === NODE_OA2_ID);
    expect(n2Item.status).toBe("offline");
    expect(n2Item.online).toBe(false);
  });

  test("enforces auth, human-token-only, cross-network 403, and owner/admin-only DELETE", async () => {
    const r = await mcpCall(tokOa1, "report_status", {
      resume_id: `res_${NODE_OA1_ID}`,
      alias: NODE_OA1,
      node_id: NODE_OA1_ID,
      status: "idle",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_account: "adm***01@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:00:00.000Z",
          source: "app_server_read",
          plan_type: "plus",
          primary: { used_pct: 10, remaining_pct: 90, window_minutes: 300, resets_at: null },
        },
      },
    });
    expect(r.body?.ok).toBe(true);

    const listOwner = await restFetch(ownerAToken, `/api/hub/subscription-accounts?network_id=${netA}`);
    expect(listOwner.status).toBe(200);
    const accountId = listOwner.body.accounts[0].id as string;
    expect(accountId).toMatch(/^sub_/);

    // 1. Unauthenticated -> 401
    expect((await restFetch(null, `/api/hub/subscription-accounts?network_id=${netA}`)).status).toBe(401);
    expect((await restFetch(null, `/api/hub/subscription-accounts/${accountId}`, { method: "DELETE" })).status).toBe(401);

    // 2. Node token (ntok_) -> 403 user_token_required
    const nodeGet = await restFetch(tokOa1, `/api/hub/subscription-accounts?network_id=${netA}`);
    expect(nodeGet.status).toBe(403);
    expect(nodeGet.body.error).toBe("user_token_required");

    const nodeDel = await restFetch(tokOa1, `/api/hub/subscription-accounts/${accountId}`, { method: "DELETE" });
    expect(nodeDel.status).toBe(403);
    expect(nodeDel.body.error).toBe("user_token_required");

    // 3. Cross-network user (ownerB) -> 403 on netA GET and DELETE (with or without network_id)
    expect((await restFetch(ownerBToken, `/api/hub/subscription-accounts?network_id=${netA}`)).status).toBe(403);
    const ownerBNetB = await restFetch(ownerBToken, `/api/hub/subscription-accounts?network_id=${netB}`);
    expect(ownerBNetB.status).toBe(200);
    expect(ownerBNetB.body.accounts.length).toBe(0);

    expect((await restFetch(ownerBToken, `/api/hub/subscription-accounts/${accountId}?network_id=${netA}`, { method: "DELETE" })).status).toBe(403);
    expect((await restFetch(ownerBToken, `/api/hub/subscription-accounts/${accountId}`, { method: "DELETE" })).status).toBe(403);

    // 4. Plain member & viewer in netA: CAN read GET, CANNOT DELETE (403)
    expect((await restFetch(memberAToken, `/api/hub/subscription-accounts?network_id=${netA}`)).status).toBe(200);
    expect((await restFetch(viewerAToken, `/api/hub/subscription-accounts?network_id=${netA}`)).status).toBe(200);

    const memberDel = await restFetch(memberAToken, `/api/hub/subscription-accounts/${accountId}?network_id=${netA}`, { method: "DELETE" });
    expect(memberDel.status).toBe(403);
    expect(memberDel.body.error).toBe("permission_denied");

    const viewerDel = await restFetch(viewerAToken, `/api/hub/subscription-accounts/${accountId}?network_id=${netA}`, { method: "DELETE" });
    expect(viewerDel.status).toBe(403);
    expect(viewerDel.body.error).toBe("permission_denied");

    // Non-existent ID probed by member still gets 403 (no ID enumeration)
    expect((await restFetch(memberAToken, `/api/hub/subscription-accounts/sub_does_not_exist?network_id=${netA}`, { method: "DELETE" })).status).toBe(403);

    // 5. Network admin in netA CAN DELETE -> 200, then 404 on repeat
    const adminDel = await restFetch(adminAToken, `/api/hub/subscription-accounts/${accountId}?network_id=${netA}`, { method: "DELETE" });
    expect(adminDel.status).toBe(200);
    expect(adminDel.cacheControl).toBe("no-store");
    expect(adminDel.body).toEqual({ ok: true, deleted: true, id: accountId, network_id: netA });

    const repeatDel = await restFetch(ownerAToken, `/api/hub/subscription-accounts/${accountId}?network_id=${netA}`, { method: "DELETE" });
    expect(repeatDel.status).toBe(404);
    expect(repeatDel.body.error).toBe("subscription_account_not_found");

    // List after delete is empty (does not resurrect from nodes.config_snapshot)
    const afterDel = await restFetch(ownerAToken, `/api/hub/subscription-accounts?network_id=${netA}`);
    expect(afterDel.status).toBe(200);
    expect(afterDel.body.accounts.length).toBe(0);
    expect(afterDel.body.summary.total_accounts).toBe(0);
  });

  test("persists deletion tombstones across post-delete report_status, Hub restart backfill, fallback keys, and cross-network same account", async () => {
    // 1. Register masked OpenAI account on NODE_OA1 + legacy fallback OpenAI account on NODE_OA2 in netA,
    //    and the exact same masked OpenAI account on NODE_NETB in netB.
    const rA1 = await mcpCall(tokOa1, "report_status", {
      resume_id: `res_${NODE_OA1_ID}`,
      alias: NODE_OA1,
      node_id: NODE_OA1_ID,
      status: "idle",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_account: "tmb***99@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:00:00.000Z",
          source: "app_server_read",
          plan_type: "pro",
          primary: { used_pct: 15, remaining_pct: 85, window_minutes: 300, resets_at: null },
        },
      },
    });
    const rA2 = await mcpCall(tokOa2, "report_status", {
      resume_id: `res_${NODE_OA2_ID}`,
      alias: NODE_OA2,
      node_id: NODE_OA2_ID,
      status: "idle",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:00:00.000Z",
          source: "app_server_read",
          plan_type: "plus",
          primary: { used_pct: 30, remaining_pct: 70, window_minutes: 300, resets_at: null },
        },
      },
    });
    const rB = await mcpCall(tokNetB, "report_status", {
      resume_id: `res_${NODE_NETB_ID}`,
      alias: NODE_NETB,
      node_id: NODE_NETB_ID,
      status: "idle",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_account: "tmb***99@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:00:00.000Z",
          source: "app_server_read",
          plan_type: "pro",
          primary: { used_pct: 20, remaining_pct: 80, window_minutes: 300, resets_at: null },
        },
      },
    });
    expect(rA1.body?.ok && rA2.body?.ok && rB.body?.ok).toBe(true);

    const beforeA = await restFetch(ownerAToken, `/api/hub/subscription-accounts?network_id=${netA}`);
    expect(beforeA.status).toBe(200);
    expect(beforeA.body.accounts.length).toBe(2);
    const maskedId = beforeA.body.accounts.find((a: any) => !a.is_anonymous_fallback).id as string;
    const fallbackId = beforeA.body.accounts.find((a: any) => a.is_anonymous_fallback).id as string;

    // 2. Delete both accounts in netA; repeat DELETE returns 404.
    expect((await restFetch(ownerAToken, `/api/hub/subscription-accounts/${maskedId}?network_id=${netA}`, { method: "DELETE" })).status).toBe(200);
    expect((await restFetch(ownerAToken, `/api/hub/subscription-accounts/${fallbackId}?network_id=${netA}`, { method: "DELETE" })).status).toBe(200);
    expect((await restFetch(ownerAToken, `/api/hub/subscription-accounts/${maskedId}?network_id=${netA}`, { method: "DELETE" })).status).toBe(404);

    // 3. Nodes in netA keep sending report_status with the deleted accounts -> heartbeats succeed, accounts NEVER resurrect!
    const rA1Again = await mcpCall(tokOa1, "report_status", {
      resume_id: `res_${NODE_OA1_ID}`,
      alias: NODE_OA1,
      node_id: NODE_OA1_ID,
      status: "working",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_account: "tmb***99@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:30:00.000Z",
          source: "app_server_updated",
          plan_type: "pro",
          primary: { used_pct: 40, remaining_pct: 60, window_minutes: 300, resets_at: null },
        },
      },
    });
    const rA2Again = await mcpCall(tokOa2, "report_status", {
      resume_id: `res_${NODE_OA2_ID}`,
      alias: NODE_OA2,
      node_id: NODE_OA2_ID,
      status: "idle",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T01:30:00.000Z",
          source: "app_server_updated",
          plan_type: "plus",
          primary: { used_pct: 45, remaining_pct: 55, window_minutes: 300, resets_at: null },
        },
      },
    });
    expect(rA1Again.body?.ok && rA2Again.body?.ok).toBe(true);

    const afterReportsA = await restFetch(ownerAToken, `/api/hub/subscription-accounts?network_id=${netA}`);
    expect(afterReportsA.status).toBe(200);
    expect(afterReportsA.body.accounts.length).toBe(0);
    expect(afterReportsA.body.summary.total_accounts).toBe(0);

    // 4. Simulate Hub restart (clear in-memory backfill state; nodes.config_snapshot still holds both snapshots)
    //    and query GET /api/hub/subscription-accounts -> still 0 accounts!
    resetSubscriptionBackfillStateForTests();
    const afterRestartA = await restFetch(ownerAToken, `/api/hub/subscription-accounts?network_id=${netA}`);
    expect(afterRestartA.status).toBe(200);
    expect(afterRestartA.body.accounts.length).toBe(0);
    expect(afterRestartA.body.summary.total_accounts).toBe(0);

    // 5. Cross-network isolation: netB's identical account is completely unaffected & still updates via report_status.
    const afterB = await restFetch(ownerBToken, `/api/hub/subscription-accounts?network_id=${netB}`);
    expect(afterB.status).toBe(200);
    expect(afterB.body.accounts.length).toBe(1);
    expect(afterB.body.accounts[0].account_label).toBe("tmb***99@openai.com");
    const rBAgain = await mcpCall(tokNetB, "report_status", {
      resume_id: `res_${NODE_NETB_ID}`,
      alias: NODE_NETB,
      node_id: NODE_NETB_ID,
      status: "idle",
      config_snapshot: {
        codex_login_state: "logged_in",
        codex_account: "tmb***99@openai.com",
        codex_quota: {
          status: "ok",
          observed_at: "2026-12-16T02:00:00.000Z",
          source: "app_server_updated",
          plan_type: "pro",
          primary: { used_pct: 50, remaining_pct: 50, window_minutes: 300, resets_at: null },
        },
      },
    });
    expect(rBAgain.body?.ok).toBe(true);
    const afterBUpdate = await restFetch(ownerBToken, `/api/hub/subscription-accounts?network_id=${netB}`);
    expect(afterBUpdate.body.accounts.length).toBe(1);
    expect(afterBUpdate.body.accounts[0].quota.five_hour.remaining_pct).toBe(50);
  });

  test("adds ZERO new MCP tools and keeps tools/list byte size within ceiling", async () => {
    const userTools = await mcpRpc(ownerAToken, "tools/list", {});
    expect(userTools.status).toBe(200);
    const tools = (userTools.rpc?.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.some((t) => /subscription/i.test(t.name))).toBe(false);
    const totalBytes = Buffer.byteLength(JSON.stringify({ tools }), "utf8");
    expect(totalBytes).toBeLessThanOrEqual(60_500);

    const nodeTools = await mcpRpc(tokOa1, "tools/list", {});
    expect(nodeTools.status).toBe(200);
    const nTools = (nodeTools.rpc?.result?.tools ?? []) as Array<{ name: string }>;
    expect(nTools.some((t) => /subscription/i.test(t.name))).toBe(false);
  });
});
