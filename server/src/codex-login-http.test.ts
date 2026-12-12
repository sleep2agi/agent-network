// #6135 (parent #6131 PR 2) — Unit + HTTP integration + permission boundary + doorbell E2E + PG tests
// for Hub-side Codex login projection, NeedsYou linkage, and single-node Device Code relay.
//
// Run (SQLite): cd server && bun run test --file=server/src/codex-login-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/codex-login-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import {
  CODEX_DEVICE_VERIFICATION_URL,
  maskCodexAccount,
  sanitizeCodexLoginNodeResult,
  sanitizeCodexLoginProjection,
  sanitizeCodexLoginSnapshotInPlace,
  validateCodexLoginAckForStorage,
} from "./codex-login.js";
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
let nodeCodexToken = "";

const NODE_CODEX = `cx6135-codex-${stamp}`;
const NODE_CODEX_ID = `n_cx6135_codex_${stamp}`;
const NODE_EXPIRED = `cx6135-exp-${stamp}`;
const NODE_EXPIRED_ID = `n_cx6135_exp_${stamp}`;
const NODE_NEEDS = `cx6135-needs-${stamp}`;
const NODE_NEEDS_ID = `n_cx6135_needs_${stamp}`;
const NODE_PLAIN = `cx6135-other-${stamp}`;
const NODE_PLAIN_ID = `n_cx6135_other_${stamp}`;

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
       lifecycle_state, config_snapshot, created_at, updated_at
     ) VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`,
    [
      opts.nodeId,
      opts.alias,
      opts.runtime ?? "codex-app-server",
      opts.networkId,
      opts.ownerUserId,
      opts.lifecycleState ?? "active",
      opts.snapshot ? JSON.stringify(opts.snapshot) : null,
      ts,
    ],
  );
  db.run(
    `INSERT INTO sessions (
       resume_id, alias, agent, status, node_id, network_id, updated_at, last_seen_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
    [`res_${opts.nodeId}`, opts.alias, opts.runtime ?? "codex-app-server", opts.status ?? "idle", opts.nodeId, opts.networkId, ts],
  );
}

beforeAll(async () => {
  // Bootstrap super-admin first so ownerA / ownerB / members are ordinary non-super-admin accounts.
  const boot = register(`cx6135_boot_${stamp}`, "Cx6135-Boot-0!", undefined, "boot");
  expect(boot.ok).toBe(true);

  const regA = register(`cx6135_owner_a_${stamp}`, "Cx6135-Owner-A1!", undefined, "ownerA");
  expect(regA.ok).toBe(true);
  netA = regA.network_id!;
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;

  const regPlain = register(`cx6135_member_plain_${stamp}`, "Cx6135-Plain-1!", undefined, "memberPlain");
  expect(regPlain.ok).toBe(true);
  memberPlainId = regPlain.user!.user_id;
  memberPlainToken = regPlain.token!;
  expect(addNetworkMember(netA, memberPlainId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regNodeOwner = register(`cx6135_member_owner_${stamp}`, "Cx6135-NodeOwn-1!", undefined, "memberOwner");
  expect(regNodeOwner.ok).toBe(true);
  memberOwnerId = regNodeOwner.user!.user_id;
  memberOwnerToken = regNodeOwner.token!;
  expect(addNetworkMember(netA, memberOwnerId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regB = register(`cx6135_owner_b_${stamp}`, "Cx6135-Owner-B1!", undefined, "ownerB");
  expect(regB.ok).toBe(true);
  netB = regB.network_id!;
  ownerBToken = regB.token!;

  const tokNode = createNetworkTokenForNode(memberOwnerId, netA, NODE_CODEX, NODE_CODEX_ID);
  expect(tokNode.ok).toBe(true);
  nodeCodexToken = tokNode.token!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(() => {
  db.run("DELETE FROM node_rules_requests WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM sessions WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM nodes WHERE network_id IN (?1, ?2)", [netA, netB]);
});

afterAll(() => {
  try { server?.stop(true); } catch {}
});

describe("#6135 Hub codex_login sanitizer & validator unit tests", () => {
  test("maskCodexAccount preserves masked emails, force-masks plaintext emails, and rejects JWT / API keys / Codex secrets", () => {
    expect(maskCodexAccount("van***hu@gmail.com")).toBe("van***hu@gmail.com");
    expect(maskCodexAccount("alice.smith@openai.com")).toBe("ali***th@openai.com");
    expect(maskCodexAccount("eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sig")).toBeNull();
    expect(maskCodexAccount("sk-proj-1234567890abcdefghijklmnop")).toBeNull();
    expect(maskCodexAccount("rt_1234567890abcdef")).toBeNull();
    expect(maskCodexAccount("sess-1234567890abcdef")).toBeNull();
    expect(maskCodexAccount("oa_1234567890abcdef")).toBeNull();
    expect(maskCodexAccount("Bearer abcdefghijklmnop")).toBeNull();
    expect(maskCodexAccount("line1\nline2")).toBeNull();
    expect(maskCodexAccount(null)).toBeNull();
  });

  test("sanitizeCodexLoginSnapshotInPlace and sanitizeCodexLoginProjection enforce strict state & account bounds", () => {
    const dirty: Record<string, unknown> = {
      codex_login_capable: true,
      codex_login_state: "logged_in",
      codex_account: "alice.smith@openai.com",
    };
    sanitizeCodexLoginSnapshotInPlace(dirty);
    expect(dirty).toEqual({
      codex_login_capable: true,
      codex_login_state: "logged_in",
      codex_account: "ali***th@openai.com",
    });

    const jwtDirty: Record<string, unknown> = {
      codex_login_capable: "yes",
      codex_login_state: "weird_state",
      codex_account: "eyJhbGciOiJIUzI1NiJ9.payload.sig",
    };
    sanitizeCodexLoginSnapshotInPlace(jwtDirty);
    expect(jwtDirty.codex_login_capable).toBeUndefined();
    expect(jwtDirty.codex_login_state).toBeUndefined();
    expect(jwtDirty.codex_account).toBeNull();

    // needs_login forces codex_account = null on projection
    expect(sanitizeCodexLoginProjection({
      codex_login_capable: true,
      codex_login_state: "needs_login",
      codex_account: "van***hu@gmail.com",
    })).toEqual({
      codex_login_capable: true,
      codex_login_state: "needs_login",
      codex_account: null,
    });
  });

  test("sanitizeCodexLoginNodeResult strictly enforces verificationUrl allowlist, userCode format, and strips extra fields", () => {
    const valid = sanitizeCodexLoginNodeResult("codex_login_start", JSON.stringify({
      loginId: "login_123",
      status: "awaiting_user",
      challenge: {
        loginId: "login_123",
        verificationUrl: CODEX_DEVICE_VERIFICATION_URL,
        userCode: "ABCD-1234",
        expiresAt: Date.now() + 600_000,
        extra_secret: "sk-1234567890abcdef",
      },
      access_token: "eyJhbGciOiJIUzI1NiJ9.evil.sig",
    }));
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(JSON.stringify(valid.payload)).not.toContain("access_token");
      expect(JSON.stringify(valid.payload)).not.toContain("extra_secret");
      expect((valid.payload as any).challenge.verificationUrl).toBe(CODEX_DEVICE_VERIFICATION_URL);
      expect((valid.payload as any).challenge.userCode).toBe("ABCD-1234");
    }

    // Spoofed URLs MUST fail closed
    for (const badUrl of [
      "https://evil.example.com/codex/device",
      "http://auth.openai.com/codex/device",
      "https://auth.openai.com/codex/device?next=https://evil.com",
      "https://auth.openai.com/codex/device/extra",
    ]) {
      const r = validateCodexLoginAckForStorage("codex_login_start", "done", JSON.stringify({
        loginId: "login_bad",
        status: "awaiting_user",
        challenge: { loginId: "login_bad", verificationUrl: badUrl, userCode: "ABCD-1234", expiresAt: Date.now() + 60_000 },
      }), undefined);
      expect(r.status).toBe("failed");
      expect(r.error).toBe("invalid_challenge");
      expect(r.content).toBeNull();
    }

    // Bad userCode MUST fail closed
    for (const badCode of ["abcd-1234", "AB-12", "ABCD 1234", "ABCD-1234;rm"]) {
      const r = sanitizeCodexLoginNodeResult("codex_login_read", JSON.stringify({
        loginId: "login_bad_code",
        status: "awaiting_user",
        challenge: { loginId: "login_bad_code", verificationUrl: CODEX_DEVICE_VERIFICATION_URL, userCode: badCode, expiresAt: Date.now() + 60_000 },
      }));
      expect(r.ok).toBe(false);
    }
  });
});

describe("#6135 Hub projection, NeedsYou linkage, and Device Code REST relay", () => {
  test("report_status persists re-masked codex_login_* and projects on /api/nodes (full+light), /api/status, config-snapshot, and /api/needs-you", async () => {
    seedNode({ nodeId: NODE_CODEX_ID, alias: NODE_CODEX, networkId: netA, ownerUserId: memberOwnerId });
    seedNode({
      nodeId: NODE_EXPIRED_ID,
      alias: NODE_EXPIRED,
      networkId: netA,
      ownerUserId: ownerAId,
      snapshot: { codex_login_capable: true, codex_login_state: "expired", codex_account: "exp.user@openai.com" },
    });
    seedNode({
      nodeId: NODE_NEEDS_ID,
      alias: NODE_NEEDS,
      networkId: netA,
      ownerUserId: ownerAId,
      snapshot: { codex_login_capable: true, codex_login_state: "needs_login", codex_account: "rt_should_drop" },
    });
    seedNode({
      nodeId: NODE_PLAIN_ID,
      alias: NODE_PLAIN,
      networkId: netA,
      ownerUserId: ownerAId,
      runtime: "claude",
      snapshot: { model: "claude-sonnet" },
    });

    // Node reports plaintext email via report_status -> Hub must re-mask at ingest before storing!
    const rep = await mcpCall(nodeCodexToken, "report_status", {
      resume_id: `res_${NODE_CODEX_ID}`,
      alias: NODE_CODEX,
      status: "idle",
      node_id: NODE_CODEX_ID,
      network_id: netA,
      agent: "codex-app-server",
      config_snapshot: {
        codex_login_capable: true,
        codex_login_state: "logged_in",
        codex_account: "van.developer@openai.com",
      },
    });
    expect(rep.body?.ok).toBe(true);

    // Verify stored config_snapshot in DB NEVER contains plaintext email!
    const stored = db.get<{ config_snapshot: string }>("SELECT config_snapshot FROM nodes WHERE node_id = ?1", NODE_CODEX_ID);
    expect(stored?.config_snapshot).not.toContain("van.developer@openai.com");
    expect(stored?.config_snapshot).toContain("van***er@openai.com");

    // GET /api/nodes (full AND light=1)
    for (const suffix of ["", "&light=1"]) {
      const nodesRes = await restFetch(ownerAToken, `/api/nodes?network_id=${netA}${suffix}`);
      expect(nodesRes.status).toBe(200);
      expect(nodesRes.text).not.toContain("van.developer@openai.com");
      expect(nodesRes.text).not.toContain("exp.user@openai.com");
      expect(nodesRes.text).not.toContain("rt_should_drop");
      const byId = Object.fromEntries(nodesRes.body.nodes.map((n: any) => [n.node_id, n]));
      expect(byId[NODE_CODEX_ID].codex_login_capable).toBe(true);
      expect(byId[NODE_CODEX_ID].codex_login_state).toBe("logged_in");
      expect(byId[NODE_CODEX_ID].codex_account).toBe("van***er@openai.com");
      expect(byId[NODE_EXPIRED_ID].codex_login_state).toBe("expired");
      expect(byId[NODE_EXPIRED_ID].codex_account).toBe("exp***er@openai.com");
      expect(byId[NODE_NEEDS_ID].codex_login_state).toBe("needs_login");
      expect(byId[NODE_NEEDS_ID].codex_account).toBeNull();
      expect(byId[NODE_PLAIN_ID].codex_login_capable).toBeNull();
      expect(byId[NODE_PLAIN_ID].codex_login_state).toBeNull();
      expect(byId[NODE_PLAIN_ID].codex_account).toBeNull();
    }

    // GET /api/status (full projects Codex fields when present, omits on non-Codex rows)
    const statusRes = await restFetch(ownerAToken, `/api/status?network_id=${netA}`);
    expect(statusRes.status).toBe(200);
    const sessByNode = Object.fromEntries(statusRes.body.sessions.map((s: any) => [s.node_id, s]));
    expect(sessByNode[NODE_CODEX_ID].codex_login_capable).toBe(true);
    expect(sessByNode[NODE_CODEX_ID].codex_login_state).toBe("logged_in");
    expect(sessByNode[NODE_CODEX_ID].codex_account).toBe("van***er@openai.com");
    expect(sessByNode[NODE_PLAIN_ID].codex_login_capable).toBeUndefined();
    expect(sessByNode[NODE_PLAIN_ID].codex_login_state).toBeUndefined();
    expect(sessByNode[NODE_PLAIN_ID].codex_account).toBeUndefined();

    // GET /api/nodes/:id/config
    const snapRes = await restFetch(ownerAToken, `/api/nodes/${NODE_CODEX_ID}/config?network_id=${netA}`);
    expect(snapRes.status).toBe(200);
    expect(snapRes.body.codex_login_capable).toBe(true);
    expect(snapRes.body.codex_login_state).toBe("logged_in");
    expect(snapRes.body.codex_account).toBe("van***er@openai.com");

    // GET /api/needs-you alerts include expired + needs_login (NOT logged_in)
    const nyRes = await restFetch(ownerAToken, `/api/needs-you?network_id=${netA}`);
    expect(nyRes.status).toBe(200);
    expect(nyRes.body.counts.alerts).toBe(2);
    const alertIds = nyRes.body.items.filter((i: any) => i.kind === "alert").map((i: any) => i.node_id).sort();
    expect(alertIds).toEqual([NODE_EXPIRED_ID, NODE_NEEDS_ID].sort());
    for (const item of nyRes.body.items) {
      expect(item.action_target.reason).toBe("codex_login");
    }
  });

  test("Device Code REST relay enforces 401/403 permissions and completes start / read / cancel + spoofed URL rejection", async () => {
    seedNode({ nodeId: NODE_CODEX_ID, alias: NODE_CODEX, networkId: netA, ownerUserId: memberOwnerId });

    // 401 unauthenticated
    expect((await restFetch(null, `/api/nodes/${NODE_CODEX_ID}/codex-login`, { method: "POST", body: JSON.stringify({ action: "start" }) })).status).toBe(401);

    // 403 node token
    const asNode = await restFetch(nodeCodexToken, `/api/nodes/${NODE_CODEX_ID}/codex-login`, { method: "POST", body: JSON.stringify({ action: "start" }) });
    expect(asNode.status).toBe(403);
    expect(asNode.body.error).toBe("user_token_required");

    // 403 cross-network user
    const crossNet = await restFetch(ownerBToken, `/api/nodes/${NODE_CODEX_ID}/codex-login`, { method: "POST", body: JSON.stringify({ action: "start" }) });
    expect(crossNet.status).toBe(403);
    expect(crossNet.body.error).toBe("cross_network_node");

    // 403 non-owner plain member
    const asPlain = await restFetch(memberPlainToken, `/api/nodes/${NODE_CODEX_ID}/codex-login?network_id=${netA}`, { method: "POST", body: JSON.stringify({ action: "start" }) });
    expect(asPlain.status).toBe(403);
    expect(asPlain.body.error).toBe("permission_denied");

    // 200 node owner starts Device Code login (wait_ms=0 returns pending request_id)
    const startReq = await restFetch(memberOwnerToken, `/api/nodes/${NODE_CODEX_ID}/codex-login?network_id=${netA}&wait_ms=0`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    expect(startReq.status).toBe(200);
    expect(startReq.cacheControl).toBe("no-store");
    expect(startReq.body.ok).toBe(true);
    expect(startReq.body.pending).toBe(true);
    const startReqId = startReq.body.request_id as string;

    // Creator-token lock: even network owner cannot read memberOwner's request_id
    const foreignRead = await restFetch(ownerAToken, `/api/nodes/${NODE_CODEX_ID}/codex-login/${startReqId}?network_id=${netA}`);
    expect(foreignRead.status).toBe(404);

    // Node pulls & acks valid challenge (+ injected extra token field that Hub must strip!)
    const pulledStart = await mcpCall(nodeCodexToken, "get_rules_file_request", {});
    expect(pulledStart.body?.request?.request_id).toBe(startReqId);
    expect(pulledStart.body?.request?.op).toBe("codex_login_start");

    const expiresAt = Date.now() + 900_000;
    const ackStart = await mcpCall(nodeCodexToken, "ack_rules_file_request", {
      request_id: startReqId,
      status: "done",
      file_name: "codex-login",
      exists: true,
      content: JSON.stringify({
        loginId: "cx_login_1",
        status: "awaiting_user",
        challenge: {
          loginId: "cx_login_1",
          verificationUrl: CODEX_DEVICE_VERIFICATION_URL,
          userCode: "WXYZ-9876",
          expiresAt,
        },
        leaked_jwt: "eyJhbGciOiJIUzI1NiJ9.must_not_leak.sig",
      }),
    });
    expect(ackStart.body?.ok).toBe(true);
    expect(ackStart.body?.status).toBe("done");

    const startRes = await restFetch(memberOwnerToken, `/api/nodes/${NODE_CODEX_ID}/codex-login/${startReqId}?network_id=${netA}`);
    expect(startRes.status).toBe(200);
    expect(startRes.body.status).toBe("done");
    expect(startRes.body.result).toEqual({
      loginId: "cx_login_1",
      status: "awaiting_user",
      challenge: {
        loginId: "cx_login_1",
        verificationUrl: CODEX_DEVICE_VERIFICATION_URL,
        userCode: "WXYZ-9876",
        expiresAt,
      },
    });
    expect(startRes.text).not.toContain("must_not_leak");

    // Long-poll read: network owner polls status while node concurrently pulls & acks authenticated
    const readPromise = restFetch(ownerAToken, `/api/nodes/${NODE_CODEX_ID}/codex-login?network_id=${netA}&wait_ms=5000`, {
      method: "POST",
      body: JSON.stringify({ action: "read", login_id: "cx_login_1" }),
    });
    await Bun.sleep(60);
    const pulledRead = await mcpCall(nodeCodexToken, "get_rules_file_request", {});
    expect(pulledRead.body?.request?.op).toBe("codex_login_read");
    expect(JSON.parse(pulledRead.body?.request?.content || "{}")).toEqual({ login_id: "cx_login_1" });
    await mcpCall(nodeCodexToken, "ack_rules_file_request", {
      request_id: pulledRead.body.request.request_id,
      status: "done",
      file_name: "codex-login",
      exists: true,
      content: JSON.stringify({ loginId: "cx_login_1", status: "authenticated", account: "fresh.user@openai.com" }),
    });
    const readRes = await readPromise;
    expect(readRes.status).toBe(200);
    expect(readRes.body.status).toBe("done");
    expect(readRes.body.result).toEqual({ loginId: "cx_login_1", status: "authenticated", account: "fre***er@openai.com" });
    expect(readRes.text).not.toContain("fresh.user@openai.com");

    // Cancel flow
    const cancelPromise = restFetch(ownerAToken, `/api/nodes/${NODE_CODEX_ID}/codex-login?network_id=${netA}&wait_ms=5000`, {
      method: "POST",
      body: JSON.stringify({ action: "cancel", login_id: "cx_login_1" }),
    });
    await Bun.sleep(60);
    const pulledCancel = await mcpCall(nodeCodexToken, "get_rules_file_request", {});
    expect(pulledCancel.body?.request?.op).toBe("codex_login_cancel");
    await mcpCall(nodeCodexToken, "ack_rules_file_request", {
      request_id: pulledCancel.body.request.request_id,
      status: "done",
      file_name: "codex-login",
      exists: true,
      content: JSON.stringify({ cancelled: true }),
    });
    const cancelRes = await cancelPromise;
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.result).toEqual({ cancelled: true });

    // Spoofed URL ack from compromised node MUST be rejected at Hub ack boundary & never persisted
    const spoofStart = await restFetch(ownerAToken, `/api/nodes/${NODE_CODEX_ID}/codex-login?network_id=${netA}&wait_ms=0`, {
      method: "POST",
      body: JSON.stringify({ action: "start" }),
    });
    const spoofId = spoofStart.body.request_id as string;
    await mcpCall(nodeCodexToken, "get_rules_file_request", {});
    const spoofAck = await mcpCall(nodeCodexToken, "ack_rules_file_request", {
      request_id: spoofId,
      status: "done",
      file_name: "codex-login",
      exists: true,
      content: JSON.stringify({
        loginId: "cx_spoof",
        status: "awaiting_user",
        challenge: { loginId: "cx_spoof", verificationUrl: "https://phishing.evil/codex/device", userCode: "ABCD-1234", expiresAt },
      }),
    });
    expect(spoofAck.body?.status).toBe("failed");
    const dbRow = db.get<{ status: string; result_content: string | null; error: string | null }>(
      "SELECT status, result_content, error FROM node_rules_requests WHERE request_id = ?1",
      spoofId,
    );
    expect(dbRow).toEqual({ status: "failed", result_content: null, error: "invalid_challenge" });
    const spoofRead = await restFetch(ownerAToken, `/api/nodes/${NODE_CODEX_ID}/codex-login/${spoofId}?network_id=${netA}`);
    expect(spoofRead.body.ok).toBe(false);
    expect(spoofRead.body.error).toBe("invalid_challenge");
    expect(spoofRead.text).not.toContain("phishing.evil");
  });

  test("codex-login SQL queries translate cleanly to PostgreSQL", () => {
    const queries = [
      `SELECT node_id, alias, network_id, owner_user_id, created_by_grant_by, department_id, lifecycle_state FROM nodes WHERE node_id = ?1`,
      `SELECT request_id, created_at, pulled_at FROM node_rules_requests WHERE node_id = ?1 AND network_id = ?2 AND op = ?3 AND status IN ('pending', 'in_progress') ORDER BY created_at DESC LIMIT 1`,
      `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, status, created_at, created_by_token) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7)`,
      `SELECT request_id, node_id, network_id, op, status, result_content, error, created_at, pulled_at, created_by_token FROM node_rules_requests WHERE request_id = ?1`,
    ];
    for (const q of queries) {
      const pg = sqliteToPostgres(q);
      expect(pg).not.toMatch(/\bjulianday\s*\(/i);
      expect(pg).not.toMatch(/\bdatetime\s*\(/i);
      expect(pg).not.toMatch(/\bjson_extract\s*\(/i);
      expect(pg).not.toMatch(/\browid\b/i);
      expect(pg).not.toContain("?");
    }
  });
});
