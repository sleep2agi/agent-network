// Real HTTP + real MCP verification for P1 ②:
// 1. OpenCode V2/V1 nodes advertise `secret_grants_deliverable_keys` through real `report_status`.
// 2. Hub rejects non-deliverable keys (e.g. GITHUB_TOKEN on OpenCode V2, any key on OpenCode V1)
//    with `grant_key_not_deliverable` and clear message "这个节点只能用模型服务商的密钥".
// 3. Online new grants acknowledged with `activation: "next_start"` show `sync_state: "pending_restart"`
//    (NOT `synced`), and converge to `synced` once the node restarts under a new `boot_id`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";
import { grantCountsByVaultKey } from "./secret-grants.js";
import { _resetVaultKeyForTest, vaultUpsert } from "./vault.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-secret-deliv-"));
process.env.COMMHUB_DB ||= join(DIR, "commhub.db");
process.env.ANET_HUB_SECRET_VAULT_KEY ||= "77".repeat(32);

const stamp = `${process.pid}_${Date.now()}`;
const PW = "DelivPassw0rd!9";

let hub: any;
let baseUrl = "";
let networkId = "";
let ownerId = "";
let ownerToken = "";
let memberToken = "";

async function api(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, text };
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  let payload: any = null;
  for (const line of text.split("\n")) {
    const trimmed = line.replace(/^data:\s*/, "").trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed?.result?.content?.[0]?.text) payload = JSON.parse(parsed.result.content[0].text);
    } catch {}
  }
  return { status: res.status, body: payload, raw: text };
}

function makeRealNode(tag: string, runtime: string) {
  const nodeId = `n_${tag}_${stamp}`;
  const alias = `${tag}-${stamp}`;
  const minted = createNetworkTokenForNode(ownerId, networkId, alias, nodeId);
  expect(minted.ok).toBe(true);
  db.run("UPDATE nodes SET runtime = ?1 WHERE node_id = ?2", [runtime, nodeId]);
  return { nodeId, alias, token: minted.token!, runtime };
}

beforeAll(async () => {
  _resetVaultKeyForTest();
  const owner = register(`dl_owner_${stamp}`, PW, undefined, "DL Owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  networkId = owner.network_id!;
  ownerId = owner.user!.user_id;

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${hub.port}`;

  const memberUsername = `dl_member_${stamp}`;
  const c = await api(ownerToken, "POST", "/api/admin/users", {
    username: memberUsername,
    password: PW,
    network_id: networkId,
    role: "member",
  });
  expect(c.status).toBe(200);
  const memberUid = c.body?.user?.user_id ?? c.body?.user_id;
  const g = await api(ownerToken, "PUT", `/api/networks/${networkId}/members/${memberUid}/agent-grants`, { agent_access: "all" });
  expect(g.status).toBe(200);
  const l = await api("", "POST", "/api/auth/login", { username: memberUsername, password: PW });
  expect(l.status).toBe(200);
  memberToken = l.body.token;

  vaultUpsert(networkId, "PROVIDER_API_KEY", "sk-provider-secret-p2");
  vaultUpsert(networkId, "GITHUB_TOKEN", "ghp_non_provider_secret_p2");
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("P1 ②: OpenCode deliverable secret keys + active pending_restart state (real HTTP + MCP)", () => {
  test("OpenCode V2 refuses non-provider keys with clear Chinese reason; provider key goes pending_restart -> synced after reboot", async () => {
    const ocV2 = makeRealNode("ocv2", "opencode-cli");
    const ocV1 = makeRealNode("ocv1", "opencode-cli");
    const agy = makeRealNode("agy", "antigravity-acp");

    // 1. Report capabilities through real MCP report_status
    for (const [node, snap] of [
      [ocV2, { secret_grants_capable: true, launcher_secrets_delegated: true, secret_grants_deliverable_keys: ["PROVIDER_API_KEY"] }],
      [ocV1, { secret_grants_capable: true, launcher_secrets_delegated: true, secret_grants_deliverable_keys: [] }],
      [agy, { secret_grants_capable: true, launcher_secrets_delegated: true }],
    ] as const) {
      const rep = await mcpCall(node.token, "report_status", {
        resume_id: `r_${node.alias}`,
        alias: node.alias,
        status: "idle",
        env_transport: "loopback",
        node_id: node.nodeId,
        agent: node.runtime,
        config_snapshot: { model: "stub/stub-model", ...snap },
      });
      expect(rep.status).toBe(200);
      expect(rep.body?.ok).toBe(true);
    }

    // 2. GET /api/nodes projection & member redaction
    const ownerNodes = await api(ownerToken, "GET", `/api/nodes?network_id=${networkId}`);
    const byIdOwner = new Map<string, any>((ownerNodes.body?.nodes ?? []).map((n: any) => [n.node_id, n]));
    expect(byIdOwner.get(ocV2.nodeId)?.secret_grants_capable).toBe(true);
    expect(byIdOwner.get(ocV2.nodeId)?.secret_grants_restricted).toBe(true);
    expect(byIdOwner.get(ocV2.nodeId)?.secret_grants_deliverable_keys).toEqual(["PROVIDER_API_KEY"]);
    expect(byIdOwner.get(ocV1.nodeId)?.secret_grants_capable).toBe(false);
    expect(byIdOwner.get(ocV1.nodeId)?.secret_grants_restricted).toBe(true);
    expect(byIdOwner.get(ocV1.nodeId)?.secret_grants_deliverable_keys).toEqual([]);
    expect(byIdOwner.get(agy.nodeId)?.secret_grants_capable).toBe(true);
    expect(byIdOwner.get(agy.nodeId)?.secret_grants_restricted).toBeUndefined();

    const memberNodes = await api(memberToken, "GET", `/api/nodes?network_id=${networkId}`);
    const byIdMember = new Map<string, any>((memberNodes.body?.nodes ?? []).map((n: any) => [n.node_id, n]));
    expect(byIdMember.get(ocV2.nodeId)?.secret_grants_deliverable_keys).toBeUndefined();
    expect(byIdMember.get(ocV2.nodeId)?.secret_grants_restricted).toBe(true);

    // 3. Reject non-provider key (GITHUB_TOKEN) on OpenCode V2 and ANY key on OpenCode V1
    const rejV2 = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "GITHUB_TOKEN",
      targets: [{ target_type: "node", target_id: ocV2.nodeId }],
    });
    expect(rejV2.status).toBe(400);
    expect(rejV2.body?.error).toBe("grant_key_not_deliverable");
    expect(rejV2.body?.message).toBe("这个节点只能用模型服务商的密钥");
    expect(rejV2.body?.deliverable_secret_keys).toEqual(["PROVIDER_API_KEY"]);

    const rejV1 = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "PROVIDER_API_KEY",
      targets: [{ target_type: "node", target_id: ocV1.nodeId }],
    });
    expect(rejV1.status).toBe(400);
    expect(rejV1.body?.error).toBe("grant_key_not_deliverable");
    expect(rejV1.body?.message).toBe("这个节点只能用模型服务商的密钥");

    // 4. Unrestricted Antigravity node accepts GITHUB_TOKEN normally
    const okAgy = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "GITHUB_TOKEN",
      targets: [{ target_type: "node", target_id: agy.nodeId }],
    });
    expect(okAgy.status).toBe(200);

    // 5. OpenCode V2 accepts PROVIDER_API_KEY; online ACK `next_start` shows `pending_restart`, NOT `synced`
    const okV2 = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "PROVIDER_API_KEY",
      targets: [{ target_type: "node", target_id: ocV2.nodeId }],
    });
    expect(okV2.status).toBe(200);
    const grantId = okV2.body.grants[0].grant_id as string;

    const pull1 = await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "ocv2_boot_1", state: [] },
    });
    expect(pull1.body?.upserts?.length).toBe(1);

    const ack1 = await mcpCall(ocV2.token, "ack_daemon_provider_snapshot", {
      request_id: "sgr_ack",
      snapshot: {
        boot_id: "ocv2_boot_1",
        applied: [{ grant_id: grantId, env_name: "PROVIDER_API_KEY", version: 1, activation: "next_start" }],
      },
    });
    expect(ack1.body?.acked).toBe(1);

    const listPendingRestart = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ocV2.nodeId}`);
    expect(listPendingRestart.body?.grants?.[0]?.sync_state).toBe("pending_restart");
    expect(grantCountsByVaultKey(networkId).get("PROVIDER_API_KEY")).toEqual({ active: 1, synced: 0 });

    // Same boot_id re-pull MUST stay pending_restart
    await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "ocv2_boot_1", state: [{ grant_id: grantId, env_name: "PROVIDER_API_KEY", version: 1 }] },
    });
    const listStillPending = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ocV2.nodeId}`);
    expect(listStillPending.body?.grants?.[0]?.sync_state).toBe("pending_restart");

    // 6. After restart under a NEW boot_id carrying the grant locally -> converges to `synced`
    await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "ocv2_boot_2", state: [{ grant_id: grantId, env_name: "PROVIDER_API_KEY", version: 1 }] },
    });
    const listSynced = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ocV2.nodeId}`);
    expect(listSynced.body?.grants?.[0]?.sync_state).toBe("synced");
    expect(grantCountsByVaultKey(networkId).get("PROVIDER_API_KEY")).toEqual({ active: 1, synced: 1 });

    // 7. Revoke -> restart (revoked_cleaned) -> re-grant on online node (`next_start`):
    //    must show ONLY the new active grant as `pending_restart` and NEVER resurrect the
    //    already-cleaned historical revoked grant back into `revoked_pending_restart`.
    const rev = await api(ownerToken, "DELETE", `/api/secrets/grants/${grantId}?network_id=${networkId}`);
    expect(rev.status).toBe(200);
    await mcpCall(ocV2.token, "ack_daemon_provider_snapshot", {
      request_id: "sgr_ack",
      snapshot: {
        boot_id: "ocv2_boot_2",
        deleted: [{ grant_id: grantId, env_name: "PROVIDER_API_KEY", activation: "next_start" }],
      },
    });
    await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "ocv2_boot_3", state: [] },
    });
    const cleanedList = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ocV2.nodeId}&include_inactive=1`);
    expect(cleanedList.body?.grants?.find((g: any) => g.grant_id === grantId)?.sync_state).toBe("revoked_cleaned");

    const regrant = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "PROVIDER_API_KEY",
      targets: [{ target_type: "node", target_id: ocV2.nodeId }],
    });
    expect(regrant.status).toBe(200);
    const grantId2 = regrant.body.grants[0].grant_id as string;
    await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "ocv2_boot_3", state: [] },
    });
    await mcpCall(ocV2.token, "ack_daemon_provider_snapshot", {
      request_id: "sgr_ack",
      snapshot: {
        boot_id: "ocv2_boot_3",
        applied: [{ grant_id: grantId2, env_name: "PROVIDER_API_KEY", version: 1, activation: "next_start" }],
      },
    });
    const afterRegrantActive = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ocV2.nodeId}`);
    expect(afterRegrantActive.body?.grants?.map((g: any) => ({ id: g.grant_id, state: g.sync_state }))).toEqual([
      { id: grantId2, state: "pending_restart" },
    ]);
    const afterRegrantAll = await api(ownerToken, "GET", `/api/secrets/grants?network_id=${networkId}&target_id=${ocV2.nodeId}&include_inactive=1`);
    expect(afterRegrantAll.body?.grants?.find((g: any) => g.grant_id === grantId)?.sync_state).toBe("revoked_cleaned");
  });

  test("daemon-level grant for non-provider key does not deliver to or mark synced an OpenCode V2 child", async () => {
    const daemon = makeRealNode("dmon", "host_supervisor");
    const ocChild = makeRealNode("occh", "opencode-cli");

    await mcpCall(daemon.token, "report_status", {
      resume_id: `r_${daemon.alias}`,
      alias: daemon.alias,
      status: "idle",
      env_transport: "loopback",
      node_id: daemon.nodeId,
      config_snapshot: { role: "host_supervisor", secret_grants_capable: true },
    });
    await mcpCall(ocChild.token, "report_status", {
      resume_id: `r_${ocChild.alias}`,
      alias: ocChild.alias,
      status: "idle",
      env_transport: "loopback",
      node_id: ocChild.nodeId,
      config_snapshot: { secret_grants_capable: true, launcher_secrets_delegated: true, secret_grants_deliverable_keys: ["PROVIDER_API_KEY"] },
    });
    db.run(
      `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, '/tmp', ?5, 'active', 1, 1)`,
      [`req_p2_${stamp}`, networkId, ocChild.nodeId, daemon.nodeId, ownerId],
    );

    const created = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "GITHUB_TOKEN",
      targets: [{ target_type: "daemon", target_id: daemon.nodeId }],
    });
    expect(created.status).toBe(200);

    // OpenCode child pulls -> Hub MUST NOT deliver GITHUB_TOKEN to it!
    const pull = await mcpCall(ocChild.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "ch_b1", state: [] },
    });
    expect(pull.body?.ok).toBe(true);
    expect(pull.body?.upserts).toEqual([]);
  });

  test("Repro KB: empty or narrowed deliverableKeys stops new deliveries but NEVER emits deletes for active in-use keys", async () => {
    const ocV2 = makeRealNode("ocv2kb", "opencode-cli");

    // 1. Node advertises PROVIDER_API_KEY and syncs it normally
    const rep1 = await mcpCall(ocV2.token, "report_status", {
      resume_id: `r_${ocV2.alias}`,
      alias: ocV2.alias,
      status: "idle",
      env_transport: "loopback",
      node_id: ocV2.nodeId,
      agent: ocV2.runtime,
      config_snapshot: {
        secret_grants_capable: true,
        launcher_secrets_delegated: true,
        secret_grants_deliverable_keys: ["PROVIDER_API_KEY"],
      },
    });
    expect(rep1.status).toBe(200);

    const granted = await api(ownerToken, "POST", `/api/secrets/grants?network_id=${networkId}`, {
      vault_key: "PROVIDER_API_KEY",
      targets: [{ target_type: "node", target_id: ocV2.nodeId }],
    });
    expect(granted.status).toBe(200);
    const grantId = granted.body.grants[0].grant_id as string;

    const pullInit = await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: { boot_id: "kb_b1", state: [] },
    });
    expect(pullInit.body?.upserts?.length).toBe(1);
    await mcpCall(ocV2.token, "ack_daemon_provider_snapshot", {
      request_id: "sgr_ack",
      snapshot: {
        boot_id: "kb_b1",
        applied: [{ grant_id: grantId, env_name: "PROVIDER_API_KEY", version: 1, activation: "hot_applied" }],
      },
    });

    // 2. Suppose node reports secret_grants_deliverable_keys: [] (worst-case KB scenario)
    const repEmpty = await mcpCall(ocV2.token, "report_status", {
      resume_id: `r_${ocV2.alias}`,
      alias: ocV2.alias,
      status: "idle",
      env_transport: "loopback",
      node_id: ocV2.nodeId,
      agent: ocV2.runtime,
      config_snapshot: {
        secret_grants_capable: true,
        launcher_secrets_delegated: true,
        secret_grants_deliverable_keys: [],
      },
    });
    expect(repEmpty.status).toBe(200);

    // Next sync MUST NOT emit deletes for the active in-use grant!
    const pullAfterEmpty = await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: {
        boot_id: "kb_b1",
        state: [{ grant_id: grantId, env_name: "PROVIDER_API_KEY", version: 1 }],
      },
    });
    expect(pullAfterEmpty.body?.ok).toBe(true);
    expect(pullAfterEmpty.body?.deletes).toEqual([]);
    expect(pullAfterEmpty.body?.upserts).toEqual([]);

    // Even if the secret rotates to v2 while deliverableKeys=[], Hub stops delivering the new version
    // AND still does NOT wipe the active key.
    vaultUpsert(networkId, "PROVIDER_API_KEY", "sk-provider-secret-p2-v2");
    const pullAfterRotate = await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: {
        boot_id: "kb_b1",
        state: [{ grant_id: grantId, env_name: "PROVIDER_API_KEY", version: 1 }],
      },
    });
    expect(pullAfterRotate.body?.ok).toBe(true);
    expect(pullAfterRotate.body?.deletes).toEqual([]);
    expect(pullAfterRotate.body?.upserts).toEqual([]);

    // 3. When node omits secret_grants_deliverable_keys (transient KA read error),
    //    existing grant remains healthy and receives the v2 rotation cleanly.
    const repOmitted = await mcpCall(ocV2.token, "report_status", {
      resume_id: `r_${ocV2.alias}`,
      alias: ocV2.alias,
      status: "idle",
      env_transport: "loopback",
      node_id: ocV2.nodeId,
      agent: ocV2.runtime,
      config_snapshot: {
        secret_grants_capable: true,
        launcher_secrets_delegated: true,
      },
    });
    expect(repOmitted.status).toBe(200);
    const pullAfterOmit = await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: {
        boot_id: "kb_b1",
        state: [{ grant_id: grantId, env_name: "PROVIDER_API_KEY", version: 1 }],
      },
    });
    expect(pullAfterOmit.body?.ok).toBe(true);
    expect(pullAfterOmit.body?.deletes).toEqual([]);
    expect(pullAfterOmit.body?.upserts?.length).toBe(1);
    expect(pullAfterOmit.body?.upserts?.[0]?.version).toBe(2);

    // 4. Explicit revocation STILL deletes cleanly even if deliverableKeys=[]
    await mcpCall(ocV2.token, "report_status", {
      resume_id: `r_${ocV2.alias}`,
      alias: ocV2.alias,
      status: "idle",
      env_transport: "loopback",
      node_id: ocV2.nodeId,
      agent: ocV2.runtime,
      config_snapshot: {
        secret_grants_capable: true,
        launcher_secrets_delegated: true,
        secret_grants_deliverable_keys: [],
      },
    });
    const rev = await api(ownerToken, "DELETE", `/api/secrets/grants/${grantId}?network_id=${networkId}`);
    expect(rev.status).toBe(200);
    const pullAfterRevoke = await mcpCall(ocV2.token, "pull_daemon_provider_snapshots", {
      local_grants: {
        boot_id: "kb_b1",
        state: [{ grant_id: grantId, env_name: "PROVIDER_API_KEY", version: 2 }],
      },
    });
    expect(pullAfterRevoke.body?.deletes).toEqual([{ grant_id: grantId, env_name: "PROVIDER_API_KEY" }]);
  });
});
