// #6174 / #6175 — End-to-end HTTP + MCP + RBAC + NeedsYou + PG translation tests
// for Hub-side Grok login projection, dynamic catalog, quota double-layer sanitization,
// and single-node `/api/nodes/:id/grok-login` Device Code relay.
//
// Run (SQLite): cd server && bun run test --file=server/src/grok-login-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/grok-login-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { GROK_DEVICE_VERIFICATION_BASE_URL } from "./grok-login.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { db } from "./db.js";
import { formatNeedsYouUtcTimestamp } from "./needs-you.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let netA = "";
let netB = "";
let ownerAId = "";
let ownerAToken = "";
let memberPlainId = "";
let memberPlainToken = "";
let memberOwnerId = "";
let memberOwnerToken = "";
let ownerBToken = "";
let nodeGrokToken = "";

const NODE_GROK = `gk6175-grok-${stamp}`;
const NODE_GROK_ID = `n_gk6175_grok_${stamp}`;
const NODE_EXPIRED = `gk6175-exp-${stamp}`;
const NODE_EXPIRED_ID = `n_gk6175_exp_${stamp}`;
const NODE_NEEDS = `gk6175-needs-${stamp}`;
const NODE_NEEDS_ID = `n_gk6175_needs_${stamp}`;
const NODE_LEGACY = `gk6175-legacy-${stamp}`;
const NODE_LEGACY_ID = `n_gk6175_legacy_${stamp}`;

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const line = raw.split("\n").filter((x) => x.startsWith("data:")).at(-1);
  const rpc = line ? JSON.parse(line.slice(5)) : JSON.parse(raw);
  const text = String(rpc.result?.content?.[0]?.text ?? "");
  return { status: res.status, rpc, body: text ? JSON.parse(text) : null };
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
  return { status: res.status, cacheControl: res.headers.get("cache-control"), text, body: text ? JSON.parse(text) : null };
}

function seedNode(opts: {
  nodeId: string;
  alias: string;
  networkId: string;
  ownerUserId: string;
  runtime?: string;
  status?: string;
  snapshot?: Record<string, unknown> | null;
  lifecycleState?: string;
}) {
  const ts = formatNeedsYouUtcTimestamp(Date.now() - 30_000);
  db.run(
    `INSERT INTO nodes (
       node_id, node_name, alias, runtime, network_id, owner_user_id,
       config_snapshot, lifecycle_state, created_at, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
    [
      opts.nodeId,
      opts.alias,
      opts.alias,
      opts.runtime ?? "grok-build-acp",
      opts.networkId,
      opts.ownerUserId,
      opts.snapshot ? JSON.stringify(opts.snapshot) : null,
      opts.lifecycleState ?? "active",
      ts,
    ],
  );
  db.run(
    `INSERT INTO sessions (
       resume_id, alias, node_id, network_id, status, agent, updated_at, last_seen_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
    [
      `res_${opts.nodeId}`,
      opts.alias,
      opts.nodeId,
      opts.networkId,
      opts.status ?? "idle",
      opts.runtime ?? "grok-build-acp",
      ts,
    ],
  );
}

beforeAll(async () => {
  process.env.HOST = "127.0.0.1";
  // Bootstrap admin so ownerA / ownerB are regular non-admin users for strict cross-network isolation.
  register(`gk6175_boot_admin_${stamp}`, "BootAdminPass123!");

  const uA = register(`gk6175_owner_a_${stamp}`, "OwnerAPass123!");
  expect(uA.ok).toBe(true);
  ownerAId = uA.user!.user_id;
  ownerAToken = uA.token!;
  netA = uA.network_id!;

  const uPlain = register(`gk6175_member_plain_${stamp}`, "MemberPlain123!");
  expect(uPlain.ok).toBe(true);
  memberPlainId = uPlain.user!.user_id;
  memberPlainToken = uPlain.token!;
  expect(addNetworkMember(netA, memberPlainId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const uNodeOwner = register(`gk6175_node_owner_${stamp}`, "NodeOwner123!");
  expect(uNodeOwner.ok).toBe(true);
  memberOwnerId = uNodeOwner.user!.user_id;
  memberOwnerToken = uNodeOwner.token!;
  expect(addNetworkMember(netA, memberOwnerId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const uB = register(`gk6175_owner_b_${stamp}`, "OwnerBPass123!");
  expect(uB.ok).toBe(true);
  ownerBToken = uB.token!;
  netB = uB.network_id!;

  seedNode({
    nodeId: NODE_GROK_ID,
    alias: NODE_GROK,
    networkId: netA,
    ownerUserId: memberOwnerId,
    runtime: "grok-build-acp",
    snapshot: { grok_login_capable: true, grok_login_state: "logged_in", grok_account: "o***@x.ai" },
  });
  seedNode({
    nodeId: NODE_EXPIRED_ID,
    alias: NODE_EXPIRED,
    networkId: netA,
    ownerUserId: ownerAId,
    runtime: "grok-build-acp",
    snapshot: { grok_login_capable: true, grok_login_state: "expired", grok_account: "raw-expired@x.ai" },
  });
  seedNode({
    nodeId: NODE_NEEDS_ID,
    alias: NODE_NEEDS,
    networkId: netA,
    ownerUserId: ownerAId,
    runtime: "grok-build-acp",
    snapshot: {
      grok_login_capable: true,
      grok_login_state: "needs_login",
      grok_account: "should-stay-null@x.ai",
      grok_quota: {
        status: "ok",
        observed_at: "2026-12-13T12:00:00Z",
        source: "acp_billing",
        balance_exhausted: false,
        remaining_pct: 90,
      },
    },
  });
  seedNode({
    nodeId: NODE_LEGACY_ID,
    alias: NODE_LEGACY,
    networkId: netA,
    ownerUserId: ownerAId,
    runtime: "claude-agent-sdk",
    snapshot: { model: "claude-sonnet-4-5" },
  });

  const minted = createNetworkTokenForNode(memberOwnerId, netA, NODE_GROK, NODE_GROK_ID);
  expect(minted.ok).toBe(true);
  nodeGrokToken = minted.token!;

  const { bootServer } = await import("./server.js");
  server = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

afterAll(() => {
  try { server?.stop?.(true); } catch {}
});

beforeEach(() => {
  db.run("DELETE FROM node_rules_requests WHERE node_id IN (?1, ?2, ?3, ?4)", [
    NODE_GROK_ID,
    NODE_EXPIRED_ID,
    NODE_NEEDS_ID,
    NODE_LEGACY_ID,
  ]);
});

describe("#6174 / #6175 Hub Grok projection, NeedsYou linkage, and Device Code REST relay", () => {
  test("report_status double-sanitizes grok_login/catalog/quota and projects across /api/nodes, /api/status, /config, MCP status, and /api/needs-you", async () => {
    const quotaIn = {
      status: "ok",
      observed_at: "2026-12-13T12:00:00.000Z",
      source: "acp_billing",
      balance_exhausted: false,
      remaining_pct: 66.66,
      used_pct: 33.34,
      resets_at: "2026-12-20T00:00:00.000Z",
      remaining_usd: 12.34,
      limit_usd: 20,
      detail_code: null,
      leaked_token: "xai-must-be-dropped",
    };

    const rep = await mcpCall(nodeGrokToken, "report_status", {
      resume_id: `res_${NODE_GROK_ID}`,
      alias: NODE_GROK,
      node_id: NODE_GROK_ID,
      network_id: netA,
      status: "idle",
      agent: "grok-build-acp",
      model: "grok-4.6",
      config_snapshot: {
        model: "grok-4.6",
        grok_login_capable: true,
        grok_login_state: "logged_in",
        grok_account: "plaintext-user@x.ai",
        grok_models: ["grok-4.6", "grok-4.5", "https://evil.example/bad"],
        grok_model_efforts: ["grok-4.6=low,medium,high,xhigh", "bad=UPPER"],
        grok_model_contexts: { "grok-4.6": 512000, "bad-zero": 0 },
        grok_hot_config_capable: true,
        grok_hot_model_capable: true,
        grok_quota: quotaIn,
      },
    });
    expect(rep.status).toBe(200);
    expect(rep.body?.ok).toBe(true);

    // 1. Verify persisted snapshot in DB is already sanitized (layer 1)
    const persisted = db.get<{ config_snapshot: string }>(
      "SELECT config_snapshot FROM nodes WHERE node_id = ?1",
      NODE_GROK_ID,
    );
    const snap = JSON.parse(persisted!.config_snapshot);
    expect(snap.grok_account).toBe("pla***er@x.ai");
    expect(snap.grok_models).toEqual(["grok-4.6", "grok-4.5"]);
    expect(snap.grok_model_efforts).toEqual(["grok-4.6=low,medium,high,xhigh"]);
    expect(snap.grok_model_contexts).toEqual({ "grok-4.6": 512000 });
    expect(snap.grok_quota.leaked_token).toBeUndefined();
    expect(snap.grok_quota.remaining_pct).toBe(66.7);

    // 2. GET /api/nodes (full + light=1)
    const nodesFull = await restFetch(ownerAToken, `/api/nodes?network_id=${netA}`);
    expect(nodesFull.status).toBe(200);
    const grokRow = nodesFull.body.nodes.find((n: any) => n.node_id === NODE_GROK_ID);
    const expRow = nodesFull.body.nodes.find((n: any) => n.node_id === NODE_EXPIRED_ID);
    const needsRow = nodesFull.body.nodes.find((n: any) => n.node_id === NODE_NEEDS_ID);
    const legacyRow = nodesFull.body.nodes.find((n: any) => n.node_id === NODE_LEGACY_ID);

    expect(grokRow.grok_login_capable).toBe(true);
    expect(grokRow.grok_login_state).toBe("logged_in");
    expect(grokRow.grok_account).toBe("pla***er@x.ai");
    expect(grokRow.grok_models).toEqual(["grok-4.6", "grok-4.5"]);
    expect(grokRow.grok_model_efforts).toEqual(["grok-4.6=low,medium,high,xhigh"]);
    expect(grokRow.grok_model_contexts).toEqual({ "grok-4.6": 512000 });
    expect(grokRow.grok_hot_config_capable).toBe(true);
    expect(grokRow.grok_hot_model_capable).toBe(true);
    expect(grokRow.grok_quota).toEqual({
      status: "ok",
      observed_at: "2026-12-13T12:00:00.000Z",
      source: "acp_billing",
      billing_cycle: null,
      balance_exhausted: false,
      remaining_pct: 66.7,
      used_pct: 33.3,
      resets_at: "2026-12-20T00:00:00.000Z",
      remaining_usd: 12.34,
      limit_usd: 20,
      detail_code: null,
    });

    // Layer 2 read-side re-masking on tampered DB row
    expect(expRow.grok_login_state).toBe("expired");
    expect(expRow.grok_account).toBe("raw***ed@x.ai");
    expect(needsRow.grok_login_state).toBe("needs_login");
    expect(needsRow.grok_account).toBeNull();
    expect(needsRow.grok_quota).toBeNull();

    // Legacy non-Grok node keeps all Grok fields null/absent (never fabricated)
    expect(legacyRow.grok_login_capable).toBeNull();
    expect(legacyRow.grok_login_state).toBeNull();
    expect(legacyRow.grok_account).toBeNull();
    expect(legacyRow.grok_models).toBeNull();
    expect(legacyRow.grok_model_efforts).toBeNull();
    expect(legacyRow.grok_model_contexts).toBeUndefined();
    expect(legacyRow.grok_quota).toBeNull();

    // light=1 omits grok_models / grok_model_efforts / grok_model_contexts but keeps login + quota
    const nodesLight = await restFetch(ownerAToken, `/api/nodes?network_id=${netA}&light=1`);
    const grokLight = nodesLight.body.nodes.find((n: any) => n.node_id === NODE_GROK_ID);
    expect(grokLight.grok_models).toBeUndefined();
    expect(grokLight.grok_model_efforts).toBeUndefined();
    expect(grokLight.grok_model_contexts).toBeUndefined();
    expect(grokLight.grok_login_capable).toBe(true);
    expect(grokLight.grok_account).toBe("pla***er@x.ai");
    expect(grokLight.grok_quota?.remaining_pct).toBe(66.7);

    // 3. GET /api/status (omitted for legacy row so golden keys stay untouched)
    const statusRes = await restFetch(ownerAToken, `/api/status?network_id=${netA}`);
    expect(statusRes.status).toBe(200);
    const grokSess = statusRes.body.sessions.find((s: any) => s.node_id === NODE_GROK_ID);
    const legacySess = statusRes.body.sessions.find((s: any) => s.node_id === NODE_LEGACY_ID);
    expect(grokSess.grok_login_capable).toBe(true);
    expect(grokSess.grok_login_state).toBe("logged_in");
    expect(grokSess.grok_account).toBe("pla***er@x.ai");
    expect(grokSess.grok_quota?.remaining_pct).toBe(66.7);
    expect("grok_login_capable" in legacySess).toBe(false);
    expect("grok_quota" in legacySess).toBe(false);

    // 4. GET /api/nodes/:id/config
    const cfgGrok = await restFetch(ownerAToken, `/api/nodes/${NODE_GROK_ID}/config?network_id=${netA}`);
    expect(cfgGrok.status).toBe(200);
    expect(cfgGrok.body.grok_login_capable).toBe(true);
    expect(cfgGrok.body.grok_login_state).toBe("logged_in");
    expect(cfgGrok.body.grok_account).toBe("pla***er@x.ai");
    expect(cfgGrok.body.grok_models).toEqual(["grok-4.6", "grok-4.5"]);
    expect(cfgGrok.body.grok_model_efforts).toEqual(["grok-4.6=low,medium,high,xhigh"]);
    expect(cfgGrok.body.grok_model_contexts).toEqual({ "grok-4.6": 512000 });
    expect(cfgGrok.body.grok_hot_config_capable).toBe(true);
    expect(cfgGrok.body.grok_quota?.remaining_pct).toBe(66.7);

    const cfgLegacy = await restFetch(ownerAToken, `/api/nodes/${NODE_LEGACY_ID}/config?network_id=${netA}`);
    expect(cfgLegacy.status).toBe(200);
    expect("grok_login_capable" in cfgLegacy.body).toBe(false);
    expect("grok_quota" in cfgLegacy.body).toBe(false);

    // 5. MCP get_all_status & get_session_status expose grok_quota for Grok node and omit for legacy
    const allStat = await mcpCall(ownerAToken, "get_all_status", { network_id: netA });
    const mcpGrok = allStat.body.sessions.find((s: any) => s.node_id === NODE_GROK_ID);
    const mcpLegacy = allStat.body.sessions.find((s: any) => s.node_id === NODE_LEGACY_ID);
    expect(mcpGrok.grok_quota?.remaining_pct).toBe(66.7);
    expect("grok_quota" in mcpLegacy).toBe(false);

    const oneStat = await mcpCall(ownerAToken, "get_session_status", { alias: NODE_GROK, network_id: netA });
    expect(oneStat.body.session.grok_quota?.remaining_pct).toBe(66.7);

    // 6. GET /api/needs-you surfaces expired + needs_login Grok alerts, not logged_in
    const ny = await restFetch(ownerAToken, `/api/needs-you?network_id=${netA}`);
    expect(ny.status).toBe(200);
    const alerts = (ny.body.items || []).filter((i: any) => i.kind === "alert");
    const expAlert = alerts.find((i: any) => i.node_id === NODE_EXPIRED_ID);
    const needsAlert = alerts.find((i: any) => i.node_id === NODE_NEEDS_ID);
    const okAlert = alerts.find((i: any) => i.node_id === NODE_GROK_ID);
    expect(expAlert?.action_target?.reason).toBe("grok_login");
    expect(needsAlert?.action_target?.reason).toBe("grok_login");
    expect(okAlert).toBeUndefined();
  });

  test("#52 report_status → full/config match, light omits receipts and MCP validates the target pair", async () => {
    const model = { desired: "grok-a", accepted: false, status: "unsupported", rpc_code: -32601 };
    const effort = { desired: "high", accepted: false, status: "unsupported", rpc_code: -32601 };
    const fields = { grok_model_switch: model, grok_reasoning_effort_switch: effort,
      grok_hot_config_capable: false, grok_hot_model_capable: false };
    const report = await mcpCall(nodeGrokToken, "report_status", {
      resume_id: `res_${NODE_GROK_ID}`, alias: NODE_GROK, node_id: NODE_GROK_ID,
      network_id: netA, status: "idle", agent: "grok-build-acp", model: "grok-a",
      config_snapshot: { ...fields, grok_unknown_extension: "drop", model: "grok-a", flags: { modelReasoningEffort: "high" },
        grok_login_capable: true, grok_login_state: "logged_in",
        grok_model_switch: { ...model, raw: "drop" }, grok_reasoning_effort_switch: { ...effort, detail: "drop" },
        grok_model_efforts: ["grok-a=high", "grok-b=low"] },
    });
    expect(report.body.ok).toBe(true);
    const stored = db.get<{ config_snapshot: string }>("SELECT config_snapshot FROM nodes WHERE node_id = ?1", NODE_GROK_ID);
    const snap = JSON.parse(stored!.config_snapshot);
    expect(snap).not.toHaveProperty("grok_unknown_extension");
    expect(snap.grok_model_switch).toEqual(model);
    expect(snap.grok_reasoning_effort_switch).toEqual(effort);
    const nodes = async (suffix: string) => (await restFetch(ownerAToken, `/api/nodes?network_id=${netA}${suffix}`))
      .body.nodes.find((n: any) => n.node_id === NODE_GROK_ID);
    const full = await nodes("");
    const config = (await restFetch(ownerAToken, `/api/nodes/${NODE_GROK_ID}/config?network_id=${netA}`)).body;
    for (const [key, value] of Object.entries(fields)) {
      expect(full[key]).toEqual(value);
      expect(config[key]).toEqual(value);
    }
    const light = await nodes("&light=1");
    expect(light.grok_hot_model_capable).toBe(false);
    expect(light.grok_hot_config_capable).toBe(false);
    expect(light).not.toHaveProperty("grok_model_switch");
    expect(light).not.toHaveProperty("grok_reasoning_effort_switch");
    const apply = async (patch: object) => (await mcpCall(ownerAToken, "update_node_config", {
      network_id: netA, node_id: NODE_GROK_ID, base_revision: config.config_revision, patch,
    })).body;
    for (const patch of [{ model: "grok-b" }, { flags: { modelReasoningEffort: "low" } }]) {
      expect(await apply(patch)).toMatchObject({ ok: false, error: "invalid_patch", field: "flags.modelReasoningEffort" });
    }
    expect(await apply({ model: "grok-b", flags: { modelReasoningEffort: "low" } }))
      .toMatchObject({ ok: true, apply_mode: "restart" });
  });

  test("Device Code REST relay enforces 401/403/404 permissions, completes start/read/status/cancel, locks creator token, and rejects spoofed URLs", async () => {
    // Unauthenticated -> 401
    const unauth = await restFetch(null, `/api/nodes/${NODE_GROK_ID}/grok-login`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    expect(unauth.status).toBe(401);

    // Node token -> 403 user_token_required
    const asNode = await restFetch(nodeGrokToken, `/api/nodes/${NODE_GROK_ID}/grok-login`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    expect(asNode.status).toBe(403);
    expect(asNode.body.error).toBe("user_token_required");

    // Cross-network user -> 403 cross_network_node
    const cross = await restFetch(ownerBToken, `/api/nodes/${NODE_GROK_ID}/grok-login`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    expect(cross.status).toBe(403);
    expect(cross.body.error).toBe("cross_network_node");

    // Plain member who does not own the node -> 403 permission_denied
    const plain = await restFetch(memberPlainToken, `/api/nodes/${NODE_GROK_ID}/grok-login`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    expect(plain.status).toBe(403);
    expect(plain.body.error).toBe("permission_denied");

    // Non-existent node -> 404
    const missing = await restFetch(ownerAToken, `/api/nodes/n_does_not_exist/grok-login`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    expect(missing.status).toBe(404);

    // Node owner (memberOwnerToken) initiates `start` with wait_ms=0
    const started = await restFetch(memberOwnerToken, `/api/nodes/${NODE_GROK_ID}/grok-login?wait_ms=0`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    expect(started.status).toBe(200);
    expect(started.cacheControl).toBe("no-store");
    expect(started.body.ok).toBe(true);
    expect(started.body.op).toBe("grok_login_start");
    const reqId = started.body.request_id as string;
    expect(reqId.startsWith("gl_")).toBe(true);

    // Duplicate in-flight start -> 409 grok_login_request_in_progress
    const dup = await restFetch(memberOwnerToken, `/api/nodes/${NODE_GROK_ID}/grok-login?wait_ms=0`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe("grok_login_request_in_progress");

    // Node pulls request & acks with valid accounts.x.ai URL + extra secret field
    const pulled = await mcpCall(nodeGrokToken, "get_rules_file_request", {});
    expect(pulled.body.ok).toBe(true);
    expect(pulled.body.request?.request_id).toBe(reqId);
    expect(pulled.body.request?.op).toBe("grok_login_start");

    const ack = await mcpCall(nodeGrokToken, "ack_rules_file_request", {
      request_id: reqId,
      status: "done",
      file_name: "grok-login",
      exists: true,
      content: JSON.stringify({
        loginId: "login_a1",
        status: "awaiting_user",
        challenge: {
          loginId: "login_a1",
          verificationUrl: `${GROK_DEVICE_VERIFICATION_BASE_URL}?user_code=WXYZ-5678`,
          userCode: "WXYZ-5678",
          expiresAt: Date.now() + 900_000,
          secret_token: "xai-drop-me",
        },
      }),
    });
    expect(ack.body.ok).toBe(true);
    expect(ack.body.status).toBe("done");

    // Another authorized user (ownerAToken) CANNOT read memberOwnerToken's request (creator-token lock)
    const stolenRead = await restFetch(ownerAToken, `/api/nodes/${NODE_GROK_ID}/grok-login/${reqId}`);
    expect(stolenRead.status).toBe(404);
    expect(stolenRead.body.error).toBe("request_not_found");

    // Creator reads sanitized challenge
    const readRes = await restFetch(memberOwnerToken, `/api/nodes/${NODE_GROK_ID}/grok-login/${reqId}`);
    expect(readRes.status).toBe(200);
    expect(readRes.cacheControl).toBe("no-store");
    expect(readRes.body.ok).toBe(true);
    expect(readRes.body.result.status).toBe("awaiting_user");
    expect(readRes.body.result.challenge.verificationUrl).toBe(
      "https://accounts.x.ai/oauth2/device?user_code=WXYZ-5678",
    );
    expect(readRes.body.result.challenge.secret_token).toBeUndefined();

    // `action: "status"` alias maps cleanly to `grok_login_read` and masks authenticated account
    const statusPoll = await restFetch(memberOwnerToken, `/api/nodes/${NODE_GROK_ID}/grok-login?wait_ms=0`, {
      method: "POST",
      body: JSON.stringify({ action: "status", login_id: "login_a1" }),
    });
    expect(statusPoll.status).toBe(200);
    expect(statusPoll.body.op).toBe("grok_login_read");
    const statusReqId = statusPoll.body.request_id as string;

    const pulledRead = await mcpCall(nodeGrokToken, "get_rules_file_request", {});
    expect(pulledRead.body.request?.op).toBe("grok_login_read");
    expect(JSON.parse(pulledRead.body.request?.content)).toEqual({ login_id: "login_a1" });
    await mcpCall(nodeGrokToken, "ack_rules_file_request", {
      request_id: statusReqId,
      status: "done",
      file_name: "grok-login",
      exists: true,
      content: JSON.stringify({ loginId: "login_a1", status: "authenticated", account: "winner@x.ai" }),
    });
    const statusDone = await restFetch(memberOwnerToken, `/api/nodes/${NODE_GROK_ID}/grok-login/${statusReqId}`);
    expect(statusDone.status).toBe(200);
    expect(statusDone.body.result).toEqual({
      loginId: "login_a1",
      status: "authenticated",
      account: "win***er@x.ai",
    });

    // `action: "cancel"` dispatches `grok_login_cancel`
    const cancelPost = await restFetch(memberOwnerToken, `/api/nodes/${NODE_GROK_ID}/grok-login?wait_ms=0`, {
      method: "POST",
      body: JSON.stringify({ action: "cancel", login_id: "login_a1" }),
    });
    expect(cancelPost.status).toBe(200);
    expect(cancelPost.body.op).toBe("grok_login_cancel");
    const cancelReqId = cancelPost.body.request_id as string;
    const pulledCancel = await mcpCall(nodeGrokToken, "get_rules_file_request", {});
    expect(pulledCancel.body.request?.op).toBe("grok_login_cancel");
    await mcpCall(nodeGrokToken, "ack_rules_file_request", {
      request_id: cancelReqId,
      status: "done",
      file_name: "grok-login",
      exists: true,
      content: JSON.stringify({ cancelled: true }),
    });
    const cancelDone = await restFetch(memberOwnerToken, `/api/nodes/${NODE_GROK_ID}/grok-login/${cancelReqId}`);
    expect(cancelDone.status).toBe(200);
    expect(cancelDone.body.result).toEqual({ cancelled: true });

    // Spoofed verification URL in ack is rejected at storage (`failed` + `invalid_challenge`)
    const badStart = await restFetch(ownerAToken, `/api/nodes/${NODE_GROK_ID}/grok-login?wait_ms=0`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    const badReqId = badStart.body.request_id as string;
    await mcpCall(nodeGrokToken, "get_rules_file_request", {});
    const badAck = await mcpCall(nodeGrokToken, "ack_rules_file_request", {
      request_id: badReqId,
      status: "done",
      file_name: "grok-login",
      exists: true,
      content: JSON.stringify({
        loginId: "login_evil",
        status: "awaiting_user",
        challenge: {
          loginId: "login_evil",
          verificationUrl: "https://evil-phish.example/oauth2/device?user_code=ABCD-1234",
          userCode: "ABCD-1234",
          expiresAt: Date.now() + 900_000,
        },
      }),
    });
    expect(badAck.body.status).toBe("failed");

    const badRead = await restFetch(ownerAToken, `/api/nodes/${NODE_GROK_ID}/grok-login/${badReqId}`);
    expect(badRead.status).toBe(200);
    expect(badRead.body.ok).toBe(false);
    expect(badRead.body.status).toBe("failed");
    expect(badRead.body.error).toBe("invalid_challenge");
  });

  test("grok-login SQL queries translate cleanly to PostgreSQL", () => {
    const queries = [
      "SELECT node_id, alias, network_id, owner_user_id, created_by_grant_by, department_id, lifecycle_state FROM nodes WHERE node_id = ?1",
      "SELECT request_id, created_at, pulled_at FROM node_rules_requests WHERE node_id = ?1 AND network_id = ?2 AND op = ?3 AND status IN ('pending', 'in_progress') ORDER BY created_at DESC LIMIT 1",
      "INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, status, created_at, created_by_token) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7)",
      "SELECT request_id, node_id, network_id, op, status, result_content, error, created_at, pulled_at, created_by_token FROM node_rules_requests WHERE request_id = ?1",
    ];
    for (const q of queries) {
      const pg = sqliteToPostgres(q);
      expect(pg).toContain("$1");
      expect(pg).not.toContain("?1");
    }
  });
});
