// #6188 PR 2 — Hub narrow-purpose `broker_deploy_vercel` usage_scope, node-authenticated
// real-time X25519 lease & verify-ack HTTP endpoints, honest state machine, and #5867
// regression suite (compatible with both SQLite and PostgreSQL).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateNodeEnvelopeKeypair, openSecretEnvelope } from "./secret-envelope.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-secret-broker-http-"));
if (!process.env.COMMHUB_TEST_PG_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "commhub.db");
}
const MASTER_KEY = "77".repeat(32);
process.env.ANET_HUB_SECRET_VAULT_KEY = MASTER_KEY;

const stamp = `${process.pid}_${Date.now()}`;
const PW = "SecretBrokerHttpPassw0rd!9";
let hub: any;
let base = "";
let networkId = "";
let ownerToken = "";
let ownerUserId = "";
let memberToken = "";
let nodeAId = "";
let nodeAAlias = "";
let nodeAToken = "";
let nodeBId = "";
let nodeBAlias = "";
let nodeBToken = "";
let nodeUnverifiedId = "";
let nodeUnverifiedAlias = "";
let nodeUnverifiedToken = "";
let daemonId = "";

let dbMod: typeof import("./db.js");
let authMod: typeof import("./auth.js");
let vaultMod: typeof import("./vault.js");
let grantsMod: typeof import("./secret-grants.js");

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

async function mcpCall(token: string, toolName: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const raw = await res.text();
  const dataLine = raw.split("\n").filter((x) => x.startsWith("data:")).at(-1);
  const parsed = dataLine ? JSON.parse(dataLine.slice(5)) : JSON.parse(raw);
  const txt = parsed?.result?.content?.[0]?.text;
  let payload: any = null;
  if (txt) {
    try { payload = JSON.parse(txt); } catch { payload = { raw: txt }; }
  }
  return { status: res.status, rpc: parsed, payload };
}

beforeAll(async () => {
  dbMod = await import("./db.js");
  authMod = await import("./auth.js");
  vaultMod = await import("./vault.js");
  grantsMod = await import("./secret-grants.js");
  const srv = await import("./server.js");
  hub = srv.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  const reg = authMod.register(`sbrok_own_${stamp}`, PW, undefined, `sbrok_net_${stamp}`);
  expect(reg.ok).toBe(true);
  ownerToken = reg.token!;
  ownerUserId = reg.user!.user_id;
  networkId = reg.network_id!;

  // Create regular member with agent_access=all so nodeA is visible, proving secret_broker_keys is explicitly omitted for non-owner/admin
  const memName = `sbrok_mem_${stamp}`;
  const mkMem = await api(ownerToken, "POST", "/api/admin/users", {
    username: memName,
    password: PW,
    network_id: networkId,
    role: "member",
  });
  expect(mkMem.status).toBe(200);
  const memUid = mkMem.body?.user?.user_id ?? mkMem.body?.user_id;
  const grantMemVis = await api(ownerToken, "PUT", `/api/networks/${networkId}/members/${memUid}/agent-grants`, {
    agent_access: "all",
  });
  expect(grantMemVis.status).toBe(200);
  const loginMem = await api("", "POST", "/api/auth/login", { username: memName, password: PW });
  expect(loginMem.status).toBe(200);
  memberToken = loginMem.body.token;

  // Create 3 shared OpenCode V2 nodes + 1 host_supervisor daemon
  nodeAId = `node_brka_${stamp}`;
  nodeAAlias = `brka-${stamp}`;
  nodeAToken = authMod.createNetworkTokenForNode(ownerUserId, networkId, nodeAAlias, nodeAId).token!;

  nodeBId = `node_brkb_${stamp}`;
  nodeBAlias = `brkb-${stamp}`;
  nodeBToken = authMod.createNetworkTokenForNode(ownerUserId, networkId, nodeBAlias, nodeBId).token!;

  nodeUnverifiedId = `node_brku_${stamp}`;
  nodeUnverifiedAlias = `brku-${stamp}`;
  nodeUnverifiedToken = authMod.createNetworkTokenForNode(ownerUserId, networkId, nodeUnverifiedAlias, nodeUnverifiedId).token!;

  daemonId = `daemon_brk_${stamp}`;
  dbMod.db.run(
    "INSERT INTO nodes(node_id,node_name,alias,network_id,config_snapshot) VALUES(?1,?1,?1,?2,?3)",
    [daemonId, networkId, JSON.stringify({ role: "host_supervisor", scoped_secrets_capable: true, secret_grants_capable: true })],
  );

  // Heartbeat via real MCP `report_status` so Zod schema + trustedConfigSnapshotForNode are exercised end-to-end!
  const repA = await mcpCall(nodeAToken, "report_status", {
    resume_id: `resume_${nodeAId}`,
    alias: nodeAAlias,
    status: "idle",
    agent: "opencode",
    node_id: nodeAId,
    network_id: networkId,
    config_snapshot: {
      node_secrets_capable: true,
      external_secret_server: true,
      secret_broker: {
        capable: true,
        scopes: ["broker_deploy_vercel", "unknown_scope_must_be_dropped"],
        keys: ["VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID", "OPENAI_API_KEY"],
      },
    },
  });
  expect(repA.payload?.ok).toBe(true);

  const repB = await mcpCall(nodeBToken, "report_status", {
    resume_id: `resume_${nodeBId}`,
    alias: nodeBAlias,
    status: "idle",
    agent: "opencode",
    node_id: nodeBId,
    network_id: networkId,
    config_snapshot: {
      node_secrets_capable: true,
      external_secret_server: true,
      secret_broker: {
        capable: true,
        scopes: ["broker_deploy_vercel"],
        keys: ["VERCEL_TOKEN"],
      },
    },
  });
  expect(repB.payload?.ok).toBe(true);

  const repUnverified = await mcpCall(nodeUnverifiedToken, "report_status", {
    resume_id: `resume_${nodeUnverifiedId}`,
    alias: nodeUnverifiedAlias,
    status: "idle",
    agent: "opencode",
    node_id: nodeUnverifiedId,
    network_id: networkId,
    config_snapshot: {
      node_secrets_capable: true,
      external_secret_server: true,
      secret_broker: {
        capable: false,
        unsupported_reason: "v2_sse_tool_identity_unavailable",
      },
    },
  });
  expect(repUnverified.payload?.ok).toBe(true);
}, 60_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6188 PR 2 — Hub broker_deploy_vercel grants, live X25519 lease & honest state machine", () => {
  const SECRET_V1 = "mock_vrc_broker_v1_secret_alpha999";
  const SECRET_V2 = "mock_vrc_broker_v2_rotated_beta888";
  const UNRELATED_KEY_VAL = "sk-unrelated-openai-secret-99999999";

  test("1. #5867 preserved: /api/nodes & /api/status project secret_broker_* while keeping external_secret_server=true & secret_grants_capable=false", async () => {
    const ownerNodes = await api(ownerToken, "GET", `/api/nodes?network_id=${networkId}`);
    expect(ownerNodes.status).toBe(200);
    const rowA = ownerNodes.body.nodes.find((n: any) => n.node_id === nodeAId);
    expect(rowA).toBeTruthy();
    expect(rowA.external_secret_server).toBe(true);
    expect(rowA.secret_grants_capable).toBe(false);
    expect(rowA.secret_broker_capable).toBe(true);
    expect(rowA.secret_broker_scopes).toEqual(["broker_deploy_vercel"]);
    // OPENAI_API_KEY was stripped by Hub sanitizer; owner sees allowed broker keys only.
    expect(rowA.secret_broker_keys).toEqual(["VERCEL_ORG_ID", "VERCEL_PROJECT_ID", "VERCEL_TOKEN"]);
    expect(rowA.secret_broker_unsupported_reason).toBeUndefined();

    const rowU = ownerNodes.body.nodes.find((n: any) => n.node_id === nodeUnverifiedId);
    expect(rowU).toBeTruthy();
    expect(rowU.external_secret_server).toBe(true);
    expect(rowU.secret_grants_capable).toBe(false);
    expect(rowU.secret_broker_capable).toBeUndefined();
    expect(rowU.secret_broker_unsupported_reason).toBe("v2_sse_tool_identity_unavailable");

    // #5867 visibility boundary: regular member does NOT see secret_broker_keys
    const memNodes = await api(memberToken, "GET", `/api/nodes?network_id=${networkId}`);
    expect(memNodes.status).toBe(200);
    const memRowA = memNodes.body.nodes.find((n: any) => n.node_id === nodeAId);
    expect(memRowA.secret_broker_capable).toBe(true);
    expect(memRowA.secret_broker_scopes).toEqual(["broker_deploy_vercel"]);
    expect(memRowA.secret_broker_keys).toBeUndefined();

    // /api/status projects broker capability while keeping secret_grants_capable absent
    const statusRes = await api(ownerToken, "GET", `/api/status?network_id=${networkId}`);
    expect(statusRes.status).toBe(200);
    const sessA = statusRes.body.sessions.find((s: any) => s.node_id === nodeAId);
    expect(sessA?.secret_grants_capable).toBeUndefined();
    expect(sessA?.secret_broker_capable).toBe(true);
    expect(sessA?.secret_broker_scopes).toEqual(["broker_deploy_vercel"]);
    const sessU = statusRes.body.sessions.find((s: any) => s.node_id === nodeUnverifiedId);
    expect(sessU?.secret_broker_capable).toBeUndefined();
    expect(sessU?.secret_broker_unsupported_reason).toBe("v2_sse_tool_identity_unavailable");
  });

  test("2. Strict validation: #5867 runtime_env still refused; broker_deploy_vercel forbids daemon, non-allowlisted keys, disk_0600, and unverified nodes", async () => {
    vaultMod.vaultUpsert(networkId, "VERCEL_TOKEN", SECRET_V1);
    vaultMod.vaultUpsert(networkId, "VERCEL_ORG_ID", "team_mock_org_123");
    vaultMod.vaultUpsert(networkId, "OPENAI_API_KEY", UNRELATED_KEY_VAL);

    // Default runtime_env on shared OpenCode V2 MUST still fail with external_secret_server_unsupported (#5867)
    const runtimeRefused = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_TOKEN",
      targets: [{ target_type: "node", target_id: nodeAId }],
    });
    expect(runtimeRefused.status).toBe(400);
    expect(runtimeRefused.body.error).toBe("grant_target_unsupported");
    expect(runtimeRefused.body.reason).toBe("external_secret_server_unsupported");

    // Daemon target forbidden for broker_deploy_vercel
    const daemonRefused = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "daemon", target_id: daemonId }],
    });
    expect(daemonRefused.status).toBe(400);
    expect(daemonRefused.body.error).toBe("broker_scope_node_only");

    // Unrelated key (OPENAI_API_KEY) forbidden for broker_deploy_vercel
    const keyRefused = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "OPENAI_API_KEY",
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "node", target_id: nodeAId }],
    });
    expect(keyRefused.status).toBe(400);
    expect(keyRefused.body.error).toBe("broker_key_not_allowed");

    // disk_0600 forbidden for broker_deploy_vercel
    const diskRefused = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      delivery_mode: "disk_0600",
      targets: [{ target_type: "node", target_id: nodeAId }],
    });
    expect(diskRefused.status).toBe(400);
    expect(diskRefused.body.error).toBe("broker_scope_requires_memory_only");

    // Unverified shared node (lacking broker capability) refused with exact actionable reason
    const unverifiedRefused = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "node", target_id: nodeUnverifiedId }],
    });
    expect(unverifiedRefused.status).toBe(400);
    expect(unverifiedRefused.body.error).toBe("grant_target_unsupported");
    expect(unverifiedRefused.body.reason).toBe("v2_sse_tool_identity_unavailable");

    // Node B only declared keys=["VERCEL_TOKEN"], so VERCEL_ORG_ID must be refused
    const nodeKeyRefused = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_ORG_ID",
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "node", target_id: nodeBId }],
    });
    expect(nodeKeyRefused.status).toBe(400);
    expect(nodeKeyRefused.body.error).toBe("grant_key_not_deliverable");
    expect(nodeKeyRefused.body.usage_scope).toBe("broker_deploy_vercel");
    expect(nodeKeyRefused.body.deliverable_secret_keys).toEqual(["VERCEL_TOKEN"]);

    // Batch endpoint enforces identical narrow-scope rules (rejects daemon / disk_0600 / unrelated key)
    const batchInvalid = await api(ownerToken, "POST", `/api/secrets/grants/batch?network_id=${networkId}`, {
      vault_keys: ["VERCEL_TOKEN", "OPENAI_API_KEY"],
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "node", target_id: nodeAId }, { target_type: "daemon", target_id: daemonId }],
    });
    expect(batchInvalid.status).toBe(200);
    expect(batchInvalid.body.summary.failed).toBeGreaterThanOrEqual(3);
    const failedErrors = batchInvalid.body.results.filter((r: any) => !r.ok).map((r: any) => r.error);
    expect(failedErrors).toContain("broker_key_not_allowed");
    expect(failedErrors).toContain("broker_scope_node_only");
    // Clean up the single allowed cell (VERCEL_TOKEN -> nodeA) created during batch check so test 3 starts clean
    const createdByBatch = batchInvalid.body.results.find((r: any) => r.ok && r.grant_id);
    expect(createdByBatch?.grant_id).toBeTruthy();
    const afterBatch = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&usage_scope=broker_deploy_vercel`);
    const batchGrant = afterBatch.body.grants.find((g: any) => g.grant_id === createdByBatch.grant_id);
    expect(batchGrant?.sync_state).toBe("pending_verification");
    expect(batchGrant?.usage_scope).toBe("broker_deploy_vercel");
    expect(batchGrant?.delivery_mode).toBe("memory_only");
    await api(ownerToken, "DELETE", `/api/secrets/grants/${encodeURIComponent(createdByBatch.grant_id)}?network_id=${networkId}`);
  });

  test("3. Honest state machine (pending_verification -> broker_ready -> broker_degraded -> unsupported), isolated from legacy sync/ack", async () => {
    const created = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "node", target_id: nodeAId }],
    });
    expect(created.status).toBe(200);
    expect(created.body.grants).toHaveLength(1);
    const grant = created.body.grants[0];
    expect(grant.usage_scope).toBe("broker_deploy_vercel");
    expect(grant.delivery_mode).toBe("memory_only");
    expect(grant.sync_state).toBe("pending_verification");
    expect(grant.sync_state).not.toBe("synced");

    // Legacy general env sync MUST NEVER emit broker_deploy_vercel secrets
    const generalSync = grantsMod.syncSecretGrantsForNode({
      ok: true, networkId, nodeId: nodeAId, alias: nodeAAlias,
    }, []);
    expect(generalSync.ok).toBe(true);
    if (generalSync.ok) {
      expect(generalSync.upserts).toEqual([]);
    }

    // Legacy general ack MUST NEVER flip broker_deploy_vercel to synced
    grantsMod.ackSecretGrantsForNode(
      { ok: true, networkId, nodeId: nodeAId, alias: nodeAAlias },
      { applied: [{ grant_id: grant.grant_id, env_name: "VERCEL_TOKEN", version: 1, activation: "hot_applied" }] },
    );
    const afterLegacyAck = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&usage_scope=broker_deploy_vercel`);
    expect(afterLegacyAck.body.grants[0].sync_state).toBe("pending_verification");

    // Stale verify-ack (version 0 < vault_version 1) stays pending_verification
    const staleAck = await api(nodeAToken, "POST", "/api/node/secret-broker/verify-ack", {
      usage_scope: "broker_deploy_vercel",
      status: "ready",
      grants: [{ grant_id: grant.grant_id, version: 0 }],
    });
    expect(staleAck.status).toBe(200);
    expect(staleAck.body.updated).toEqual([]);
    const afterStale = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&usage_scope=broker_deploy_vercel`);
    expect(afterStale.body.grants[0].sync_state).toBe("pending_verification");

    // Real verified ready ACK transitions to broker_ready (still NEVER synced)
    const readyAck = await api(nodeAToken, "POST", "/api/node/secret-broker/verify-ack", {
      usage_scope: "broker_deploy_vercel",
      status: "ready",
      boot_id: "boot-nodeA-1",
      grants: [{ grant_id: grant.grant_id, version: 1 }],
    });
    expect(readyAck.status).toBe(200);
    expect(readyAck.body.updated).toHaveLength(1);
    expect(readyAck.body.updated[0].sync_state).toBe("broker_ready");
    const afterReady = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&usage_scope=broker_deploy_vercel`);
    expect(afterReady.body.grants[0].sync_state).toBe("broker_ready");

    // Degraded self-check ACK immediately drops state to broker_degraded
    const degradedAck = await api(nodeAToken, "POST", "/api/node/secret-broker/verify-ack", {
      usage_scope: "broker_deploy_vercel",
      status: "degraded",
      reason: "vercel_binary_not_found",
    });
    expect(degradedAck.status).toBe(200);
    const afterDegraded = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&usage_scope=broker_deploy_vercel`);
    expect(afterDegraded.body.grants[0].sync_state).toBe("broker_degraded");
    expect(afterDegraded.body.grants[0].last_error).toBe("vercel_binary_not_found");

    // Re-verifying recovers broker_ready; updating the grant resets to pending_verification
    await api(nodeAToken, "POST", "/api/node/secret-broker/verify-ack", {
      usage_scope: "broker_deploy_vercel",
      status: "ready",
    });
    const updatedGrant = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      ttl_seconds: 3600,
      targets: [{ target_type: "node", target_id: nodeAId }],
    });
    expect(updatedGrant.status).toBe(200);
    expect(updatedGrant.body.grants[0].sync_state).toBe("pending_verification");

    // Re-verify back to broker_ready, then simulate Node A losing broker capability -> unsupported
    await api(nodeAToken, "POST", "/api/node/secret-broker/verify-ack", {
      usage_scope: "broker_deploy_vercel",
      status: "ready",
    });
    await mcpCall(nodeAToken, "report_status", {
      resume_id: `resume_${nodeAId}`,
      alias: nodeAAlias,
      status: "idle",
      agent: "opencode",
      node_id: nodeAId,
      network_id: networkId,
      config_snapshot: {
        node_secrets_capable: true,
        external_secret_server: true,
        secret_broker: { capable: false, unsupported_reason: "sse_event_stream_unavailable" },
      },
    });
    const afterCapLost = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&usage_scope=broker_deploy_vercel`);
    expect(afterCapLost.body.grants[0].sync_state).toBe("unsupported");

    // Restore Node A broker capability for lease tests
    await mcpCall(nodeAToken, "report_status", {
      resume_id: `resume_${nodeAId}`,
      alias: nodeAAlias,
      status: "idle",
      agent: "opencode",
      node_id: nodeAId,
      network_id: networkId,
      config_snapshot: {
        node_secrets_capable: true,
        external_secret_server: true,
        secret_broker: {
          capable: true,
          scopes: ["broker_deploy_vercel"],
          keys: ["VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"],
        },
      },
    });
    await api(nodeAToken, "POST", "/api/node/secret-broker/verify-ack", {
      usage_scope: "broker_deploy_vercel",
      status: "ready",
    });
  });

  test("4. Real-time X25519 lease: positive decrypt, cross-node refusal, user-token refusal, rotation v1->v2, revoke/expiry refusal, and zero plaintext audit", async () => {
    const kpA = generateNodeEnvelopeKeypair();
    const kpB = generateNodeEnvelopeKeypair();

    // Unauthenticated -> 401
    expect((await api("", "POST", "/api/node/secret-broker/lease", {})).status).toBe(401);
    // Human owner token -> 403 node_token_required
    const humanLease = await api(ownerToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kpA.publicKeyB64,
    });
    expect(humanLease.status).toBe(403);
    expect(humanLease.body.error).toBe("node_token_required");

    // Missing/invalid X25519 pubkey -> 400 (zero plaintext fallback)
    const noPubkey = await api(nodeAToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
    });
    expect(noPubkey.status).toBe(400);
    expect(noPubkey.body.error).toBe("envelope_public_key_required");

    // Ungranted Node B -> 403 no_active_broker_grant
    const leaseB = await api(nodeBToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kpB.publicKeyB64,
    });
    expect(leaseB.status).toBe(403);
    expect(leaseB.body.error).toBe("no_active_broker_grant");
    expect(leaseB.text).not.toContain(SECRET_V1);

    // Cross-node impersonation (Node B asks for Node A's node_id) -> 403 cross_node_lease_denied
    const spoofLease = await api(nodeBToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kpB.publicKeyB64,
      node_id: nodeAId,
    });
    expect(spoofLease.status).toBe(403);
    expect(spoofLease.body.error).toBe("cross_node_lease_denied");

    // Cross-node verify-ack impersonation -> 403 cross_node_ack_denied
    const spoofAck = await api(nodeBToken, "POST", "/api/node/secret-broker/verify-ack", {
      usage_scope: "broker_deploy_vercel",
      status: "ready",
      node_id: nodeAId,
    });
    expect(spoofAck.status).toBe(403);
    expect(spoofAck.body.error).toBe("cross_node_ack_denied");

    // Positive Node A lease (v1): X25519 sealed, ZERO plaintext in wire body
    const leaseV1 = await api(nodeAToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kpA.publicKeyB64,
      boot_id: "boot-nodeA-1",
    });
    expect(leaseV1.status).toBe(200);
    expect(leaseV1.body.ok).toBe(true);
    expect(leaseV1.body.sealed).toBe(true);
    expect(leaseV1.text).not.toContain(SECRET_V1);
    expect(leaseV1.body.secrets).toHaveLength(1);
    const s1 = leaseV1.body.secrets[0];
    expect(s1.env_name).toBe("VERCEL_TOKEN");
    expect(s1.version).toBe(1);
    expect(s1.delivery_mode).toBe("memory_only");
    expect(s1.value).toBeUndefined();
    const ctx1 = `${networkId}|${nodeAId}|${s1.grant_id}|1|broker_deploy_vercel`;
    expect(openSecretEnvelope(s1.sealed, kpA.privateKey, ctx1)).toBe(SECRET_V1);
    // Wrong node ID in AAD fails GCM auth
    expect(() => openSecretEnvelope(s1.sealed, kpA.privateKey, `${networkId}|${nodeBId}|${s1.grant_id}|1|broker_deploy_vercel`)).toThrow();

    // Rotation v1 -> v2: next lease IMMEDIATELY returns v2 sealed secret, grant drops to pending_verification until re-verified
    vaultMod.vaultUpsert(networkId, "VERCEL_TOKEN", SECRET_V2);
    const postRotateList = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&usage_scope=broker_deploy_vercel`);
    expect(postRotateList.body.grants[0].sync_state).toBe("pending_verification");

    const leaseV2 = await api(nodeAToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kpA.publicKeyB64,
    });
    expect(leaseV2.status).toBe(200);
    expect(leaseV2.text).not.toContain(SECRET_V2);
    expect(leaseV2.text).not.toContain(SECRET_V1);
    const s2 = leaseV2.body.secrets[0];
    expect(s2.version).toBe(2);
    const ctx2 = `${networkId}|${nodeAId}|${s2.grant_id}|2|broker_deploy_vercel`;
    expect(openSecretEnvelope(s2.sealed, kpA.privateKey, ctx2)).toBe(SECRET_V2);

    // Revocation -> immediately refused fail-closed, state converges to revoked_cleaned
    const delRes = await api(ownerToken, "DELETE", `/api/secrets/grants/${encodeURIComponent(s2.grant_id)}?network_id=${networkId}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.grant.sync_state).toBe("revoked_cleaned");

    const afterRevokeLease = await api(nodeAToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kpA.publicKeyB64,
    });
    expect(afterRevokeLease.status).toBe(403);
    expect(afterRevokeLease.body.error).toBe("grant_revoked_or_expired");
    expect(afterRevokeLease.text).not.toContain(SECRET_V2);

    // Re-grant with TTL and expire it -> next lease immediately sweeps & refuses fail-closed
    const regrant = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      ttl_seconds: 120,
      targets: [{ target_type: "node", target_id: nodeAId }],
    });
    expect(regrant.status).toBe(200);
    const expGrantId = regrant.body.grants[0].grant_id;
    dbMod.db.run("UPDATE secret_grants SET expires_at = ?1 WHERE grant_id = ?2", [Date.now() - 2_000, expGrantId]);

    const afterExpireLease = await api(nodeAToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kpA.publicKeyB64,
    });
    expect(afterExpireLease.status).toBe(403);
    expect(afterExpireLease.body.error).toBe("grant_revoked_or_expired");
    const afterExpireList = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&include_inactive=1&usage_scope=broker_deploy_vercel`);
    const expRow = afterExpireList.body.grants.find((g: any) => g.grant_id === expGrantId);
    expect(expRow?.status).toBe("expired");
    expect(expRow?.sync_state).toBe("expired");

    // Delete vault key while an active broker_deploy_vercel grant exists -> immediately converges & lease fails closed
    const preDelGrant = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "VERCEL_TOKEN",
      usage_scope: "broker_deploy_vercel",
      targets: [{ target_type: "node", target_id: nodeAId }],
    });
    expect(preDelGrant.status).toBe(200);
    const delSecretRes = await api(ownerToken, "DELETE", `/api/secrets/VERCEL_TOKEN?network_id=${networkId}`);
    expect(delSecretRes.status).toBe(200);
    const afterSecretDeleteLease = await api(nodeAToken, "POST", "/api/node/secret-broker/lease", {
      usage_scope: "broker_deploy_vercel",
      grant_pubkey: kpA.publicKeyB64,
    });
    expect(afterSecretDeleteLease.status).toBe(403);
    expect(afterSecretDeleteLease.text).not.toContain(SECRET_V2);

    // Audit trail must contain broker events and ZERO plaintext secrets
    const audit = await api(ownerToken, "GET", `/api/secrets/audit?network_id=${networkId}&limit=100`);
    expect(audit.status).toBe(200);
    expect(audit.text).not.toContain(SECRET_V1);
    expect(audit.text).not.toContain(SECRET_V2);
    const actions = new Set(audit.body.logs.map((l: any) => l.action));
    expect(actions.has("broker_deploy_lease")).toBe(true);
    expect(actions.has("broker_verify_ack")).toBe(true);
    expect(actions.has("broker_lease_denied")).toBe(true);
    expect(actions.has("grant_revoke")).toBe(true);
    expect(actions.has("grant_expire")).toBe(true);
  });
});
