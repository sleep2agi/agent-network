// #6074 (#6072 PR2) — Hub OpenCode V2 Provider encrypted RPC relay, Vault secretKeyRef,
// long-poll wakeup, Daemon fallback, and strict auth/redaction HTTP integration tests.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleOpenCodeV2ProviderDoorbell } from "../../agent-node/src/runtime/opencode-v2-provider-dispatch.js";
import type { OpenCodeV2ProviderCatalogSnapshot } from "./shared/opencode-v2-provider-contract.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-ocv2-prov-relay-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}
const TEST_VAULT_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const PREV_VAULT_KEY = process.env.ANET_HUB_SECRET_VAULT_KEY;
process.env.ANET_HUB_SECRET_VAULT_KEY = TEST_VAULT_KEY;

let clearOpenCodeV2ProviderWaitersForTest: () => void;
let getOpenCodeV2ProviderWaiterCount: (requestId?: string) => number;
let getOpenCodeV2ProviderWaiterKeyCount: () => number;
let sweepExpiredOpenCodeV2ProviderRequests: (now?: number) => number;

const stamp = `${process.pid}_${Date.now()}`;
const PW = "OcV2ProvRelay!6074";

let server: any;
let base = "";
let mockOcServer: any;
let mockOcUrl = "";
const MOCK_OC_AUTH = `Basic ${Buffer.from("opencode:mock-local-pass-6074").toString("base64")}`;

let netA = "";
let netB = "";

let ownerAToken = "";
let adminAToken = "";
let nodeOwnerMemberToken = "";
let plainMemberAToken = "";
let viewerAToken = "";
let ownerBToken = "";

let nodeXId = "";
let nodeXAlias = "";
let nodeXToken = "";

let daemonId = "";
let daemonAlias = "";
let daemonToken = "";

let otherNodeId = "";
let otherNodeAlias = "";
let otherNodeToken = "";

interface SseClient {
  events: any[];
  close: () => void;
  waitFor: (pred: (ev: any) => boolean, timeoutMs?: number) => Promise<any>;
}

async function openSse(urlPath: string, token: string, onEvent?: (ev: any) => void): Promise<SseClient> {
  const controller = new AbortController();
  const res = await fetch(`${base}${urlPath}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  const events: any[] = [];
  const waiters: Array<{ pred: (ev: any) => boolean; resolve: (ev: any) => void }> = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";

  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              const ev = JSON.parse(raw);
              events.push(ev);
              onEvent?.(ev);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i]!.pred(ev)) {
                  const w = waiters.splice(i, 1)[0]!;
                  w.resolve(ev);
                }
              }
            } catch {}
          }
        }
      }
    } catch {}
  })();

  const waitFor = (pred: (ev: any) => boolean, timeoutMs = 4000) => {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`SSE timeout (${timeoutMs}ms) on ${urlPath}`)),
        timeoutMs,
      );
      waiters.push({
        pred,
        resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
      });
    });
  };
  await waitFor((e) => e.type === "connected");
  return { events, waitFor, close: () => { try { controller.abort(); } catch {} } };
}

async function api(token: string | null, method: string, path: string, body?: unknown, signal?: AbortSignal) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body: json, headers: res.headers };
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return pred();
}

const receivedUpstreamKeys: string[] = [];

beforeAll(async () => {
  // Start local loopback mock OpenCode V2 server implementing all 14 native provider endpoints
  let modelGeneration = 1;
  mockOcServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== MOCK_OC_AUTH) {
        return new Response("unauthorized", { status: 401 });
      }
      const url = new URL(req.url);
      const key = `${req.method} ${url.pathname}`;
      if (key === "GET /api/integration") {
        return Response.json({
          data: [
            {
              id: "openai",
              name: "OpenAI",
              methods: [
                { type: "key", id: "api-key", label: "API Key" },
                { type: "oauth", id: "chatgpt-oauth", label: "ChatGPT OAuth" },
              ],
              connections: [],
            },
            {
              id: "console",
              name: "OpenCode Console",
              methods: [{ type: "command", id: "cli-login", label: "CLI Login" }],
              connections: [],
            },
          ],
        });
      }
      if (key === "GET /api/provider") {
        return Response.json({ data: [{ id: "openai", activation: "enabled" }, { id: "console", activation: "auto" }] });
      }
      if (key === "GET /api/model") {
        return Response.json({
          data: [
            { providerID: "openai", id: `gpt-5.${modelGeneration}`, variants: ["low", "high"] },
          ],
        });
      }
      if (key === "GET /api/model/default") {
        return Response.json({ data: { providerID: "openai", id: `gpt-5.${modelGeneration}` } });
      }
      if (key === "GET /api/integration/openai") {
        return Response.json({
          data: {
            id: "openai",
            name: "OpenAI",
            methods: [{ type: "key", id: "api-key", label: "API Key" }],
            connections: [],
            modelCount: 1,
          },
        });
      }
      if (key === "POST /api/integration/openai/connect/key") {
        const b = (await req.json()) as any;
        if (typeof b?.key === "string") receivedUpstreamKeys.push(b.key);
        modelGeneration += 1;
        return Response.json({
          data: {
            id: "cred_openai_1",
            integrationID: "openai",
            label: b?.label ?? "Default",
            active: true,
            apiKey: b?.key, // Deliberately echo raw secret to prove redaction strips it!
          },
        });
      }
      if (key === "POST /api/integration/openai/connect/oauth") {
        return Response.json({
          data: {
            attempt: {
              attemptID: "att_oauth_1",
              status: "pending",
              url: "https://auth.openai.com/authorize?state=abc&access_token=ya29.leaked_secret",
              userCode: "ABCD-1234",
            },
          },
        });
      }
      if (key === "GET /api/integration/openai/connect/oauth/att_oauth_1") {
        return Response.json({ data: { attempt: { attemptID: "att_oauth_1", status: "pending" } } });
      }
      if (key === "POST /api/integration/openai/connect/oauth/att_oauth_1/complete") {
        modelGeneration += 1;
        return Response.json({
          data: {
            completed: true,
            credential: { id: "cred_oauth_1", integrationID: "openai", label: "ChatGPT", active: true, accessToken: "ya29.super_secret" },
          },
        });
      }
      if (key === "DELETE /api/integration/openai/connect/oauth/att_oauth_1") {
        return new Response(null, { status: 204 });
      }
      if (key === "POST /api/integration/console/connect/command") {
        return Response.json({
          data: { attempt: { attemptID: "att_cmd_1", status: "running", command: "opencode login" } },
        });
      }
      if (key === "GET /api/integration/console/connect/command/att_cmd_1") {
        return Response.json({ data: { attempt: { attemptID: "att_cmd_1", status: "succeeded" } } });
      }
      if (key === "DELETE /api/integration/console/connect/command/att_cmd_1") {
        return new Response(null, { status: 204 });
      }
      if (key === "GET /api/credential") {
        return Response.json({
          data: [{ id: "cred_openai_1", integrationID: "openai", label: "Default", active: true, secret: "sk-hidden-123456" }],
        });
      }
      if (key === "PATCH /api/credential/cred_openai_1") {
        const b = (await req.json()) as any;
        return Response.json({
          data: { id: "cred_openai_1", integrationID: "openai", label: b.label, active: true },
        });
      }
      if (key === "POST /api/credential/cred_openai_1/activate") {
        modelGeneration += 1;
        return Response.json({
          data: { id: "cred_openai_1", integrationID: "openai", label: "Renamed", active: true },
        });
      }
      if (key === "DELETE /api/credential/cred_openai_1") {
        modelGeneration += 1;
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  mockOcUrl = `http://127.0.0.1:${mockOcServer.port}/`;

  const dbMod = await import("./db.js");
  const authMod = await import("./auth.js");
  const vaultMod = await import("./vault.js");
  const relayMod = await import("./opencode-v2-provider-relay.js");
  clearOpenCodeV2ProviderWaitersForTest = relayMod.clearOpenCodeV2ProviderWaitersForTest;
  getOpenCodeV2ProviderWaiterCount = relayMod.getOpenCodeV2ProviderWaiterCount;
  getOpenCodeV2ProviderWaiterKeyCount = relayMod.getOpenCodeV2ProviderWaiterKeyCount;
  sweepExpiredOpenCodeV2ProviderRequests = relayMod.sweepExpiredOpenCodeV2ProviderRequests;
  const { db } = dbMod;
  vaultMod._resetVaultKeyForTest();

  // Consume bootstrap global Hub admin slot so network roles are tested strictly
  authMod.register(`ocp_boot_${stamp}`, PW, undefined, "seed");

  const oA = authMod.register(`ocp_ownerA_${stamp}`, PW, undefined, "seed");
  const admA = authMod.register(`ocp_adminA_${stamp}`, PW, undefined, "seed");
  const nodeOwn = authMod.register(`ocp_nodeOwn_${stamp}`, PW, undefined, "seed");
  const memA = authMod.register(`ocp_memA_${stamp}`, PW, undefined, "seed");
  const viewA = authMod.register(`ocp_viewA_${stamp}`, PW, undefined, "seed");
  const oB = authMod.register(`ocp_ownerB_${stamp}`, PW, undefined, "seed");
  expect(oA.ok && admA.ok && nodeOwn.ok && memA.ok && viewA.ok && oB.ok).toBe(true);

  ownerAToken = oA.token!;
  adminAToken = admA.token!;
  nodeOwnerMemberToken = nodeOwn.token!;
  plainMemberAToken = memA.token!;
  viewerAToken = viewA.token!;
  ownerBToken = oB.token!;
  netA = oA.network_id!;
  netB = oB.network_id!;

  const uid = (u: string) => db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", u)!.user_id;
  const ownerAId = uid(`ocp_ownerA_${stamp}`);
  const adminAId = uid(`ocp_adminA_${stamp}`);
  const nodeOwnId = uid(`ocp_nodeOwn_${stamp}`);
  const memAId = uid(`ocp_memA_${stamp}`);
  const viewAId = uid(`ocp_viewA_${stamp}`);

  authMod.addNetworkMember(netA, adminAId, "admin", ownerAId, { agentAccess: "all" });
  authMod.addNetworkMember(netA, nodeOwnId, "member", ownerAId, { agentAccess: "all" });
  authMod.addNetworkMember(netA, memAId, "member", ownerAId, { agentAccess: "all" });
  authMod.addNetworkMember(netA, viewAId, "viewer", ownerAId, { agentAccess: "all" });

  // Target OpenCode V2 node (owned by nodeOwnId)
  nodeXId = `node_ocp_x_${stamp}`;
  nodeXAlias = `ocp-node-x-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, config_snapshot, created_at, updated_at)
     VALUES (?1, ?2, ?2, 'opencode', ?3, ?4, ?5, datetime('now'), datetime('now'))`,
    [nodeXId, nodeXAlias, netA, nodeOwnId, JSON.stringify({ flags: { opencodeGeneration: "v2" } })],
  );
  const ntX = authMod.createNetworkTokenForNode(nodeOwnId, netA, nodeXAlias, nodeXId);
  expect(ntX.ok).toBe(true);
  nodeXToken = ntX.token!;

  // Bound host_supervisor Daemon for nodeX
  daemonId = `node_ocp_d_${stamp}`;
  daemonAlias = `ocp-daemon-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, config_snapshot, created_at, updated_at)
     VALUES (?1, ?2, ?2, 'claude', ?3, ?4, ?5, datetime('now'), datetime('now'))`,
    [daemonId, daemonAlias, netA, ownerAId, JSON.stringify({ role: "host_supervisor" })],
  );
  const ntD = authMod.createNetworkTokenForNode(ownerAId, netA, daemonAlias, daemonId);
  expect(ntD.ok).toBe(true);
  daemonToken = ntD.token!;

  db.run(
    `INSERT INTO node_daemon_bindings (request_id, network_id, node_id, daemon_node_id, workdir, requested_by, status, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, '/tmp/child', ?5, 'active', ?6, ?6)`,
    [`bind_${stamp}`, netA, nodeXId, daemonId, ownerAId, Date.now()],
  );

  // Unrelated node in netA (must never pull or ack nodeX's requests)
  otherNodeId = `node_ocp_o_${stamp}`;
  otherNodeAlias = `ocp-other-${stamp}`;
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, created_at, updated_at)
     VALUES (?1, ?2, ?2, 'opencode', ?3, ?4, datetime('now'), datetime('now'))`,
    [otherNodeId, otherNodeAlias, netA, ownerAId],
  );
  const ntO = authMod.createNetworkTokenForNode(ownerAId, netA, otherNodeAlias, otherNodeId);
  expect(ntO.ok).toBe(true);
  otherNodeToken = ntO.token!;

  // Seed Hub Vault secret in netA (and a distinct one in netB)
  vaultMod.vaultUpsert(netA, "OPENAI_VAULT_KEY", "sk-vault-super-secret-998877");
  vaultMod.vaultUpsert(netB, "OTHER_NET_VAULT_KEY", "sk-netb-secret-445566");

  const srvMod: any = await import("./server.js");
  server = srvMod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

afterAll(async () => {
  try { clearOpenCodeV2ProviderWaitersForTest?.(); } catch {}
  if (PREV_VAULT_KEY === undefined) delete process.env.ANET_HUB_SECRET_VAULT_KEY;
  else process.env.ANET_HUB_SECRET_VAULT_KEY = PREV_VAULT_KEY;
  const vaultMod = await import("./vault.js");
  vaultMod._resetVaultKeyForTest();
  try { server?.stop?.(true); } catch {}
  try { mockOcServer?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6074 OpenCode V2 Provider encrypted RPC relay", () => {
  test("1. Full 14-op end-to-end loop (Client POST -> SSE doorbell -> Node dispatch -> Loopback -> Ack -> <100ms wakeup + catalog refresh)", async () => {
    const refreshedCatalogs: OpenCodeV2ProviderCatalogSnapshot[] = [];
    const nodeSse = await openSse(`/events/${encodeURIComponent(nodeXAlias)}?network_id=${encodeURIComponent(netA)}`, nodeXToken, (ev) => {
      if (ev.type === "opencode_v2_provider_request") {
        void handleOpenCodeV2ProviderDoorbell(ev, {
          hubUrl: base,
          authToken: nodeXToken,
          selfNodeId: nodeXId,
          selfAlias: nodeXAlias,
          isHostSupervisor: false,
          nodeWorkDir: DIR,
          cwd: DIR,
          networkId: netA,
          log: () => {},
          warn: () => {},
          resolveEndpoint: () => ({ url: mockOcUrl, authorization: MOCK_OC_AUTH, directory: DIR }),
          onCatalogRefreshed: (cat) => { refreshedCatalogs.push(cat); },
        });
      }
    });

    try {
      const callOp = (body: Record<string, unknown>, token = ownerAToken) =>
        api(token, "POST", `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=10000&network_id=${encodeURIComponent(netA)}`, body);

      // 1. list_integrations (allowed for plain member too!)
      const r1 = await callOp({ op: "list_integrations" }, plainMemberAToken);
      expect(r1.status).toBe(200);
      expect(r1.headers.get("cache-control")).toBe("no-store");
      expect(r1.body.status).toBe("succeeded");
      expect(r1.body.executor_node_id).toBe(nodeXId);
      expect(r1.body.result.integrations.map((i: any) => i.id)).toEqual(["openai", "console"]);

      // 2. get_integration
      const r2 = await callOp({ op: "get_integration", integrationID: "openai" }, plainMemberAToken);
      expect(r2.body.status).toBe("succeeded");
      expect(r2.body.result.integration.id).toBe("openai");

      // 3. connect_key (direct key; must strip secret from SSE, DB, and response + trigger catalog refresh)
      const directKey = "sk-direct-e2e-secret-607400";
      const r3 = await callOp({ op: "connect_key", integrationID: "openai", key: directKey, label: "Primary" });
      expect(r3.body.status).toBe("succeeded");
      expect(r3.body.result.connected).toBe(true);
      expect(r3.body.result.credential.id).toBe("cred_openai_1");
      expect(r3.body.result.catalog.models.length).toBeGreaterThan(0);
      expect(JSON.stringify(r3.body)).not.toContain(directKey);
      expect(JSON.stringify(nodeSse.events)).not.toContain(directKey);
      expect(receivedUpstreamKeys).toContain(directKey);

      // 4-7. oauth_start / oauth_status / oauth_complete / oauth_cancel
      const r4 = await callOp({ op: "oauth_start", integrationID: "openai" });
      expect(r4.body.status).toBe("succeeded");
      expect(r4.body.result.attempt.attemptID).toBe("att_oauth_1");
      expect(JSON.stringify(r4.body)).not.toContain("ya29.leaked_secret");

      const r5 = await callOp({ op: "oauth_status", integrationID: "openai", attemptID: "att_oauth_1" });
      expect(r5.body.status).toBe("succeeded");
      expect(r5.body.result.attempt.status).toBe("pending");

      const r6 = await callOp({ op: "oauth_complete", integrationID: "openai", attemptID: "att_oauth_1", code: "oauth-code-9988" });
      expect(r6.body.status).toBe("succeeded");
      expect(r6.body.result.completed).toBe(true);
      expect(JSON.stringify(r6.body)).not.toContain("ya29.super_secret");

      const r7 = await callOp({ op: "oauth_cancel", integrationID: "openai", attemptID: "att_oauth_1" });
      expect(r7.body.status).toBe("succeeded");
      expect(r7.body.result.cancelled).toBe(true);

      // 8-10. command_start / command_status / command_cancel
      const r8 = await callOp({ op: "command_start", integrationID: "console" });
      expect(r8.body.status).toBe("succeeded");
      expect(r8.body.result.attempt.attemptID).toBe("att_cmd_1");

      const r9 = await callOp({ op: "command_status", integrationID: "console", attemptID: "att_cmd_1" });
      expect(r9.body.status).toBe("succeeded");
      expect(r9.body.result.attempt.status).toBe("succeeded");

      const r10 = await callOp({ op: "command_cancel", integrationID: "console", attemptID: "att_cmd_1" });
      expect(r10.body.status).toBe("succeeded");
      expect(r10.body.result.cancelled).toBe(true);

      // 11-14. list_credentials / rename_credential / activate_credential / delete_credential
      const r11 = await callOp({ op: "list_credentials" }, plainMemberAToken);
      expect(r11.body.status).toBe("succeeded");
      expect(r11.body.result.credentials[0].id).toBe("cred_openai_1");
      expect(JSON.stringify(r11.body)).not.toContain("sk-hidden-123456");

      const r12 = await callOp({ op: "rename_credential", credentialID: "cred_openai_1", label: "Renamed" });
      expect(r12.body.status).toBe("succeeded");
      expect(r12.body.result.credential.label).toBe("Renamed");

      const r13 = await callOp({ op: "activate_credential", credentialID: "cred_openai_1" });
      expect(r13.body.status).toBe("succeeded");
      expect(r13.body.result.activated).toBe(true);

      const r14 = await callOp({ op: "delete_credential", credentialID: "cred_openai_1" });
      expect(r14.body.status).toBe("succeeded");
      expect(r14.body.result.deleted).toBe(true);

      // Catalog hot-refresh fired on all 4 mutating ops (connect_key, oauth_complete, activate, delete)
      expect(await waitUntil(() => refreshedCatalogs.length === 4)).toBe(true);
      expect(refreshedCatalogs.length).toBe(4);
      expect(getOpenCodeV2ProviderWaiterKeyCount()).toBe(0);
    } finally {
      nodeSse.close();
    }
  });

  test("2. AES-GCM encryption at rest, one-shot pull wipe, <100ms long-poll wakeup, rogue ack redaction, and TTL wipe", async () => {
    const { db } = await import("./db.js");
    const vaultMod = await import("./vault.js");
    const secretVal = "sk-at-rest-aes-gcm-check-776655";

    // Enqueue without waiting so we can inspect encrypted row at rest
    const created = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "connect_key", integrationID: "openai", key: secretVal, label: "Encrypted" },
    );
    expect(created.status).toBe(200);
    expect(created.body.status).toBe("pending");
    const reqId = created.body.request_id as string;

    // DB row MUST hold AES-GCM ciphertext/iv/tag and NEVER plaintext
    const atRest = db.get<any>("SELECT ciphertext, iv, tag, plain_payload_json FROM opencode_v2_provider_requests WHERE request_id = ?1", reqId);
    expect(atRest.ciphertext).toBeTruthy();
    expect(atRest.iv).toBeTruthy();
    expect(atRest.tag).toBeTruthy();
    expect(atRest.plain_payload_json).toBeNull();
    expect(Buffer.from(atRest.ciphertext).toString("utf8")).not.toContain(secretVal);

    // Start client GET long-poll waiting for ack
    const pollPromise = api(
      ownerAToken,
      "GET",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider/${encodeURIComponent(reqId)}?wait_ms=10000&network_id=${encodeURIComponent(netA)}`,
    );
    expect(await waitUntil(() => getOpenCodeV2ProviderWaiterCount(reqId) === 1)).toBe(true);

    // Target node pulls once -> receives decrypted key, and DB ciphertext is IMMEDIATELY wiped
    const pulled = await api(nodeXToken, "GET", `/api/node/opencode-v2-provider-requests/${encodeURIComponent(reqId)}`);
    expect(pulled.status).toBe(200);
    expect(pulled.body.payload).toMatchObject({ op: "connect_key", integrationID: "openai", key: secretVal });

    const afterPull = db.get<any>("SELECT status, ciphertext, iv, tag, plain_payload_json FROM opencode_v2_provider_requests WHERE request_id = ?1", reqId);
    expect(afterPull.status).toBe("in_progress");
    expect(afterPull.ciphertext).toBeNull();
    expect(afterPull.iv).toBeNull();
    expect(afterPull.tag).toBeNull();
    expect(afterPull.plain_payload_json).toBeNull();

    // Second pull fails with 409
    const secondPull = await api(nodeXToken, "GET", `/api/node/opencode-v2-provider-requests/${encodeURIComponent(reqId)}`);
    expect(secondPull.status).toBe(409);

    // Node acks with a deliberately rogue secret field to prove Hub re-projection strips it
    const ackStart = Date.now();
    const ack = await api(nodeXToken, "POST", `/api/node/opencode-v2-provider-requests/${encodeURIComponent(reqId)}/ack`, {
      ok: true,
      data: {
        integrationID: "openai",
        connected: true,
        credential: {
          id: "cred_reproj_1",
          integrationID: "openai",
          active: true,
          apiKey: "sk-rogue-node-leak-9999",
          configuration: { region: "us-east", secretToken: "sk-rogue-cfg-leak-8888" },
        },
      },
    });
    const afterAck = Date.now();
    expect(ack.status).toBe(200);

    const polled = await pollPromise;
    expect(Date.now() - afterAck).toBeLessThan(100);
    expect(Date.now() - ackStart).toBeLessThan(2_000);
    expect(polled.status).toBe(200);
    expect(polled.body.status).toBe("succeeded");
    expect(polled.body.result.credential.id).toBe("cred_reproj_1");
    expect(polled.body.result.credential.configuration).toEqual({ region: "us-east" });
    expect(JSON.stringify(polled.body)).not.toContain("sk-rogue-node-leak-9999");
    expect(JSON.stringify(polled.body)).not.toContain("sk-rogue-cfg-leak-8888");

    // Unpulled request TTL expiry wipes ciphertext and wakes long-poller immediately
    const expCreate = await api(
      ownerAToken,
      "POST",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "connect_key", integrationID: "openai", key: "sk-expiring-secret-112233" },
    );
    const expId = expCreate.body.request_id as string;
    const expWait = api(
      ownerAToken,
      "GET",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider/${encodeURIComponent(expId)}?wait_ms=10000&network_id=${encodeURIComponent(netA)}`,
    );
    expect(await waitUntil(() => getOpenCodeV2ProviderWaiterCount(expId) === 1)).toBe(true);
    const beforeSweep = Date.now();
    expect(sweepExpiredOpenCodeV2ProviderRequests(Number(expCreate.body.expires_at) + 1)).toBe(1);
    const afterSweep = Date.now();
    const expPolled = await expWait;
    expect(Date.now() - afterSweep).toBeLessThan(100);
    expect(Date.now() - beforeSweep).toBeLessThan(2_000);
    expect(expPolled.body.status).toBe("expired");
    const expRow = db.get<any>("SELECT ciphertext, iv, tag, plain_payload_json FROM opencode_v2_provider_requests WHERE request_id = ?1", expId);
    expect(expRow).toEqual({ ciphertext: null, iv: null, tag: null, plain_payload_json: null });

    // Missing Vault master key fails closed for credential-bearing ops
    delete process.env.ANET_HUB_SECRET_VAULT_KEY;
    vaultMod._resetVaultKeyForTest();
    try {
      const failClosed = await api(
        ownerAToken,
        "POST",
        `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
        { op: "connect_key", integrationID: "openai", key: "sk-must-not-store-plain-1234" },
      );
      expect(failClosed.status).toBe(503);
      expect(failClosed.body.error).toBe("vault_master_key_missing");
    } finally {
      process.env.ANET_HUB_SECRET_VAULT_KEY = TEST_VAULT_KEY;
      vaultMod._resetVaultKeyForTest();
    }
  });

  test("3. Vault secretKeyRef resolution, admin-only boundary, and zero plaintext leakage", async () => {
    const nodeSse = await openSse(`/events/${encodeURIComponent(nodeXAlias)}?network_id=${encodeURIComponent(netA)}`, nodeXToken, (ev) => {
      if (ev.type === "opencode_v2_provider_request") {
        void handleOpenCodeV2ProviderDoorbell(ev, {
          hubUrl: base,
          authToken: nodeXToken,
          selfNodeId: nodeXId,
          selfAlias: nodeXAlias,
          isHostSupervisor: false,
          nodeWorkDir: DIR,
          cwd: DIR,
          networkId: netA,
          log: () => {},
          warn: () => {},
          resolveEndpoint: () => ({ url: mockOcUrl, authorization: MOCK_OC_AUTH, directory: DIR }),
        });
      }
    });

    try {
      // Admin/owner injects Vault secret via secretKeyRef (also verifying `integrationId` alias)
      const res = await api(
        adminAToken,
        "POST",
        `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=10000&network_id=${encodeURIComponent(netA)}`,
        { op: "connect_key", integrationId: "openai", secretKeyRef: "OPENAI_VAULT_KEY", label: "Vault Key" },
      );
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("succeeded");
      expect(res.body.result.connected).toBe(true);
      expect(receivedUpstreamKeys).toContain("sk-vault-super-secret-998877");
      expect(JSON.stringify(res.body)).not.toContain("sk-vault-super-secret-998877");
      expect(JSON.stringify(nodeSse.events)).not.toContain("sk-vault-super-secret-998877");

      // Non-admin member (even the node owner!) CANNOT pull network Vault secrets via secretKeyRef
      const memberRef = await api(
        nodeOwnerMemberToken,
        "POST",
        `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
        { op: "connect_key", integrationID: "openai", secretKeyRef: "OPENAI_VAULT_KEY" },
      );
      expect(memberRef.status).toBe(403);
      expect(memberRef.body.error).toBe("vault_admin_required");

      // Negative cases: both key + secretKeyRef, private HUB_PROVIDER_ prefix, missing/cross-network ref
      const both = await api(
        ownerAToken,
        "POST",
        `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
        { op: "connect_key", integrationID: "openai", key: "sk-1234", secretKeyRef: "OPENAI_VAULT_KEY" },
      );
      expect(both.status).toBe(400);

      const privatePrefix = await api(
        ownerAToken,
        "POST",
        `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
        { op: "connect_key", integrationID: "openai", secretKeyRef: "HUB_PROVIDER_PRIVATE" },
      );
      expect(privatePrefix.status).toBe(400);
      expect(privatePrefix.body.error).toBe("invalid_secret_key_ref");

      const crossNetRef = await api(
        ownerAToken,
        "POST",
        `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
        { op: "connect_key", integrationID: "openai", secretKeyRef: "OTHER_NET_VAULT_KEY" },
      );
      expect(crossNetRef.status).toBe(404);
      expect(crossNetRef.body.error).toBe("vault_key_missing");
    } finally {
      nodeSse.close();
    }
  });

  test("4. Online bound Daemon fallback when target node is offline; unbound node rejected", async () => {
    // Only bound Daemon is connected on SSE; nodeX itself is offline
    const daemonSse = await openSse(`/events/${encodeURIComponent(daemonAlias)}?network_id=${encodeURIComponent(netA)}`, daemonToken, (ev) => {
      if (ev.type === "opencode_v2_provider_request") {
        void handleOpenCodeV2ProviderDoorbell(ev, {
          hubUrl: base,
          authToken: daemonToken,
          selfNodeId: daemonId,
          selfAlias: daemonAlias,
          isHostSupervisor: true,
          nodeWorkDir: DIR,
          cwd: DIR,
          networkId: netA,
          log: () => {},
          warn: () => {},
          resolveEndpoint: (targetId) => targetId === nodeXId
            ? { url: mockOcUrl, authorization: MOCK_OC_AUTH, directory: DIR }
            : null,
        });
      }
    });

    try {
      const res = await api(
        ownerAToken,
        "POST",
        `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=10000&network_id=${encodeURIComponent(netA)}`,
        { op: "list_integrations" },
      );
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("succeeded");
      expect(res.body.executor_node_id).toBe(daemonId);
      expect(res.body.result.integrations.length).toBe(2);

      // Verify an unrelated node in the same network cannot pull or ack nodeX's pending request
      const pending = await api(
        ownerAToken,
        "POST",
        `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
        { op: "list_credentials" },
      );
      const pendingId = pending.body.request_id as string;
      const forgedPull = await api(otherNodeToken, "GET", `/api/node/opencode-v2-provider-requests/${encodeURIComponent(pendingId)}`);
      expect(forgedPull.status).toBe(404);
      const forgedAck = await api(otherNodeToken, "POST", `/api/node/opencode-v2-provider-requests/${encodeURIComponent(pendingId)}/ack`, { ok: true, data: { credentials: [] } });
      expect(forgedAck.status).toBe(404);
    } finally {
      daemonSse.close();
    }
  });

  test("5. Auth boundaries (401/403/404), node-owner direct key write, timeout & AbortSignal waiter cleanup", async () => {
    const postPath = `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`;

    // 401 unauthenticated & query-token rejected
    expect((await api(null, "POST", postPath, { op: "list_integrations" })).status).toBe(401);
    expect((await api(null, "POST", `${postPath}&token=${encodeURIComponent(ownerAToken)}`, { op: "list_integrations" })).status).toBe(401);

    // 403 node token forbidden on client routes; user token forbidden on node pull/ack routes
    const nodeOnClient = await api(nodeXToken, "POST", postPath, { op: "list_integrations" });
    expect(nodeOnClient.status).toBe(403);
    expect(nodeOnClient.body.error).toBe("user_token_required");

    const userOnPull = await api(ownerAToken, "GET", "/api/node/opencode-v2-provider-requests/ocp_fake");
    expect(userOnPull.status).toBe(403);
    expect(userOnPull.body.error).toBe("node_token_required");

    const userOnAck = await api(ownerAToken, "POST", "/api/node/opencode-v2-provider-requests/ocp_fake/ack", { ok: true, data: {} });
    expect(userOnAck.status).toBe(403);
    expect(userOnAck.body.error).toBe("node_token_required");

    // Viewer rejected for both read and write
    expect((await api(viewerAToken, "POST", postPath, { op: "list_integrations" })).status).toBe(403);
    expect((await api(viewerAToken, "POST", postPath, { op: "delete_credential", credentialID: "cred_1" })).status).toBe(403);

    // Plain member cannot mutate, while node owner CAN mutate with direct key
    const plainMut = await api(plainMemberAToken, "POST", postPath, { op: "delete_credential", credentialID: "cred_1" });
    expect(plainMut.status).toBe(403);
    expect(plainMut.body.error).toBe("provider_admin_required");

    const ownerMut = await api(nodeOwnerMemberToken, "POST", postPath, { op: "connect_key", integrationID: "openai", key: "sk-node-owner-direct-1234" });
    expect(ownerMut.status).toBe(200);
    expect(ownerMut.body.status).toBe("pending");

    // Cross-network caller: explicit netA -> 403, implicit -> 404
    expect((await api(ownerBToken, "POST", postPath, { op: "list_integrations" })).status).toBe(403);
    expect((await api(ownerBToken, "POST", `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0`, { op: "list_integrations" })).status).toBe(404);

    // Timeout on GET long-poll returns pending and cleans up waiters
    const pendingId = ownerMut.body.request_id as string;
    const timedOut = await api(
      nodeOwnerMemberToken,
      "GET",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider/${encodeURIComponent(pendingId)}?wait_ms=60&network_id=${encodeURIComponent(netA)}`,
    );
    expect(timedOut.status).toBe(200);
    expect(timedOut.body.status).toBe("pending");
    expect(getOpenCodeV2ProviderWaiterCount(pendingId)).toBe(0);

    // Client AbortSignal disconnects mid-long-poll -> waiter cleaned up with zero leak
    const ac = new AbortController();
    const aborted = fetch(
      `${base}/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider/${encodeURIComponent(pendingId)}?wait_ms=15000&network_id=${encodeURIComponent(netA)}`,
      { headers: { Authorization: `Bearer ${nodeOwnerMemberToken}` }, signal: ac.signal },
    ).catch(() => "aborted");
    expect(await waitUntil(() => getOpenCodeV2ProviderWaiterCount(pendingId) === 1)).toBe(true);
    ac.abort();
    await aborted;
    expect(await waitUntil(() => getOpenCodeV2ProviderWaiterCount(pendingId) === 0)).toBe(true);
    expect(getOpenCodeV2ProviderWaiterKeyCount()).toBe(0);
  });

  test("6. Proactive background TTL wipe clears ciphertext with ZERO subsequent API calls + startup sweep cleans leftover rows", async () => {
    const { db } = await import("./db.js");
    const authMod = await import("./auth.js");
    const vaultMod = await import("./vault.js");
    const relayMod = await import("./opencode-v2-provider-relay.js");

    const ownerResolved = authMod.resolveToken(ownerAToken)!;
    const ownerCaller = {
      authCtx: {
        userId: ownerResolved.user.user_id,
        networkId: ownerResolved.networkId,
        tokenId: ownerResolved.tokenId,
        isNodeChild: false,
      },
      rawCredential: ownerAToken,
      requestedNetworkId: netA,
    };

    // Create an encrypted pending request with short 45ms TTL and make ZERO read/pull/ack/sweep calls
    const secretVal = "sk-proactive-ttl-wipe-001122";
    const created = relayMod.createOpenCodeV2ProviderRequest(
      ownerCaller,
      nodeXId,
      { op: "connect_key", integrationID: "openai", key: secretVal, label: "Auto-Expire" },
      { ttlMs: 45, hasOnlineSubscriber: () => false, pushDoorbell: () => {} },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const reqId = created.requestId;

    // Immediately after creation: ciphertext present, expiry timer armed
    const beforeRow = db.get<any>(
      "SELECT status, ciphertext, iv, tag, plain_payload_json FROM opencode_v2_provider_requests WHERE request_id = ?1",
      reqId,
    );
    expect(beforeRow.status).toBe("pending");
    expect(beforeRow.ciphertext).toBeTruthy();
    expect(beforeRow.plain_payload_json).toBeNull();
    expect(relayMod.getOpenCodeV2ProviderExpiryTimerCount()).toBeGreaterThanOrEqual(1);

    // Register a waiter and wait passively — NO subsequent read/pull/ack/sweep API calls!
    const waitOutcome = await relayMod.waitForOpenCodeV2ProviderResult(reqId, 2_000);
    expect(waitOutcome).toBe("notified");

    // Inspect DB directly without calling any relay read endpoint
    const afterRow = db.get<any>(
      "SELECT status, error_code, ciphertext, iv, tag, plain_payload_json FROM opencode_v2_provider_requests WHERE request_id = ?1",
      reqId,
    );
    expect(afterRow).toEqual({
      status: "expired",
      error_code: "timeout",
      ciphertext: null,
      iv: null,
      tag: null,
      plain_payload_json: null,
    });

    // Startup sweep cleans leftover expired ciphertext rows persisted before a Hub restart
    const enc = vaultMod.encryptSecret(JSON.stringify({ op: "connect_key", integrationID: "openai", key: "sk-restart-leftover-999" }));
    const leftoverId = `ocp_leftover_${stamp}`;
    const past = Date.now() - 10_000;
    db.run(
      `INSERT INTO opencode_v2_provider_requests (
         request_id, network_id, target_node_id, executor_node_id,
         requested_by, created_by_token, op, status,
         ciphertext, iv, tag, plain_payload_json, created_at, expires_at
       ) VALUES (?1, ?2, ?3, ?3, ?4, ?5, 'connect_key', 'pending', ?6, ?7, ?8, NULL, ?9, ?10)`,
      [leftoverId, netA, nodeXId, ownerResolved.user.user_id, ownerResolved.tokenId, enc.ciphertext, enc.iv, enc.tag, past - 90_000, past],
    );
    const sweepTimer = relayMod.startOpenCodeV2ProviderSweepTimer(60_000);
    try {
      const cleaned = db.get<any>(
        "SELECT status, ciphertext, iv, tag, plain_payload_json FROM opencode_v2_provider_requests WHERE request_id = ?1",
        leftoverId,
      );
      expect(cleaned).toEqual({
        status: "expired",
        ciphertext: null,
        iv: null,
        tag: null,
        plain_payload_json: null,
      });
    } finally {
      clearInterval(sweepTimer);
    }
  });

  test("7. Network-scoped human atok_ token reads/writes same network (blocked cross-network), while ntok_ stays 403 user_token_required", async () => {
    const { db } = await import("./db.js");
    const authMod = await import("./auth.js");

    const ownerAId = db.get<{ user_id: string }>(
      "SELECT user_id FROM users WHERE username = ?1",
      `ocp_ownerA_${stamp}`,
    )!.user_id;
    const ownerBId = db.get<{ user_id: string }>(
      "SELECT user_id FROM users WHERE username = ?1",
      `ocp_ownerB_${stamp}`,
    )!.user_id;

    // Make ownerA also an admin of netB, AND add a node in netB — proves netA-bound atok_ cannot cross into netB even for a multi-network user!
    authMod.addNetworkMember(netB, ownerAId, "admin", ownerBId, { agentAccess: "all" });
    const nodeBId = `node_ocp_b_${stamp}`;
    const nodeBAlias = `ocp-node-b-${stamp}`;
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, created_at, updated_at)
       VALUES (?1, ?2, ?2, 'opencode', ?3, ?4, datetime('now'), datetime('now'))`,
      [nodeBId, nodeBAlias, netB, ownerBId],
    );

    // Mint a real network-scoped human `atok_` bound to netA
    const createdTok = authMod.createToken(ownerAId, "cli-netA-atok", netA);
    expect(createdTok.ok).toBe(true);
    const atokNetA = createdTok.token!;
    expect(atokNetA.startsWith("atok_")).toBe(true);

    // 1. Read op without ?network_id= succeeds using atok_'s bound network (netA)
    const readRes = await api(
      atokNetA,
      "POST",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0`,
      { op: "list_integrations" },
    );
    expect(readRes.status).toBe(200);
    expect(readRes.body.status).toBe("pending");

    // 2. Write op (including Vault secretKeyRef) with matching ?network_id=netA succeeds
    const writeRes = await api(
      atokNetA,
      "POST",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "connect_key", integrationID: "openai", secretKeyRef: "OPENAI_VAULT_KEY", label: "Via atok" },
    );
    expect(writeRes.status).toBe(200);
    expect(writeRes.body.status).toBe("pending");
    const writeReqId = writeRes.body.request_id as string;

    // 3. GET status with network-scoped atok_ succeeds
    const getRes = await api(
      atokNetA,
      "GET",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider/${encodeURIComponent(writeReqId)}?wait_ms=0`,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.body.request_id).toBe(writeReqId);

    // 4. Cross-network attempts with netA-bound atok_ MUST be rejected:
    //    - Explicit ?network_id=netB -> 403 access_denied
    //    - Implicit targeting nodeB (in netB) -> 404 node_not_found
    const crossExplicit = await api(
      atokNetA,
      "POST",
      `/api/nodes/${encodeURIComponent(nodeBId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netB)}`,
      { op: "list_integrations" },
    );
    expect(crossExplicit.status).toBe(403);
    expect(crossExplicit.body.error).toBe("access_denied");

    const crossImplicit = await api(
      atokNetA,
      "POST",
      `/api/nodes/${encodeURIComponent(nodeBId)}/opencode-v2/provider?wait_ms=0`,
      { op: "list_integrations" },
    );
    expect(crossImplicit.status).toBe(404);
    expect(crossImplicit.body.error).toBe("node_not_found");

    // 5. Real node token (ntok_) MUST still be refused with 403 user_token_required on BOTH POST and GET
    const ntokPost = await api(
      nodeXToken,
      "POST",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
      { op: "list_integrations" },
    );
    expect(ntokPost.status).toBe(403);
    expect(ntokPost.body.error).toBe("user_token_required");

    const ntokGet = await api(
      nodeXToken,
      "GET",
      `/api/nodes/${encodeURIComponent(nodeXId)}/opencode-v2/provider/${encodeURIComponent(writeReqId)}?wait_ms=0&network_id=${encodeURIComponent(netA)}`,
    );
    expect(ntokGet.status).toBe(403);
    expect(ntokGet.body.error).toBe("user_token_required");
  });
});
