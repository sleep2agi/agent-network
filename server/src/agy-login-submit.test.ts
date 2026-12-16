// #6347 — Regression tests for `submit_agy_login_code` + `get_rules_file_request`
// end-to-end relay on both regular `n_...` nodes and `session:` targets.
//
// Verifies:
//   1. Regular `n_...` node: `submit_agy_login_code` no longer throws
//      `ReferenceError: alias is not defined`, strictly binds to `row.node_id`
//      and `row.network_id` (ignoring caller-supplied `node_id`/`alias`/`network_id`),
//      delivers `{ login_id, code }` in `get_rules_file_request`, and purges
//      `content` immediately on `ack_rules_file_request`.
//   2. `session:` target (no `nodes` row): `submit_agy_login_code` resolves
//      `alias = row.node_id.slice("session:".length)` and relays `{ login_id, code }`
//      to that session while ignoring mismatched caller-supplied `node_id`/`alias`.
//   3. Guards preserved: network/node token rejected (`user_token_required`),
//      missing or non-`agy_login_start` `request_id` rejected (`login_request_not_found`),
//      and cross-network user cannot submit against another network's start request.
//
// Run: cd server && COMMHUB_DB=/tmp/agy-login-submit.db bun test src/agy-login-submit.test.ts
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { db } from "./db.js";
import { registerTools } from "./tools.js";

const NET = "net_agy_submit_6347";
const OTHER_NET = "net_agy_submit_6347_other";
const USER = "u_agy_submit_6347_owner";
const OTHER_USER = "u_agy_submit_6347_foreign";
const NODE_ID = "n_agy_submit_6347_target";
const NODE_ALIAS = "agy-submit-6347-target";
const DECOY_NODE_ID = "n_agy_submit_6347_decoy";
const DECOY_NODE_ALIAS = "agy-submit-6347-decoy";
const SESSION_ALIAS = "agy-submit-6347-session";
const SESSION_RESUME = "agy-submit-6347-resume-1";
const T_NODE = "tok_agy_submit_6347_node";
const T_DECOY = "tok_agy_submit_6347_decoy";
const T_SESSION = "tok_agy_submit_6347_session";

function cleanup() {
  for (const net of [NET, OTHER_NET]) {
    try { db.run("DELETE FROM node_rules_requests WHERE network_id = ?1", [net]); } catch {}
    try { db.run("DELETE FROM sessions WHERE network_id = ?1", [net]); } catch {}
    try { db.run("DELETE FROM nodes WHERE network_id = ?1", [net]); } catch {}
    try { db.run("DELETE FROM api_tokens WHERE network_id = ?1", [net]); } catch {}
    try { db.run("DELETE FROM network_members WHERE network_id = ?1", [net]); } catch {}
    try { db.run("DELETE FROM networks WHERE network_id = ?1", [net]); } catch {}
  }
  for (const u of [USER, OTHER_USER]) {
    try { db.run("DELETE FROM users WHERE user_id = ?1", [u]); } catch {}
  }
}

function seedWorld() {
  db.run(
    `INSERT INTO users (user_id, username, password_hash, role, created_at) VALUES (?1, ?2, 'x', 'user', datetime('now'))`,
    [USER, USER],
  );
  db.run(
    `INSERT INTO users (user_id, username, password_hash, role, created_at) VALUES (?1, ?2, 'x', 'user', datetime('now'))`,
    [OTHER_USER, OTHER_USER],
  );
  db.run(`INSERT INTO networks (network_id, network_name, owner_id, created_at) VALUES (?1, ?2, ?3, datetime('now'))`, [NET, NET, USER]);
  db.run(`INSERT INTO networks (network_id, network_name, owner_id, created_at) VALUES (?1, ?2, ?3, datetime('now'))`, [OTHER_NET, OTHER_NET, OTHER_USER]);
  db.run(`INSERT INTO network_members (user_id, network_id, role, joined_at) VALUES (?1, ?2, 'owner', datetime('now'))`, [USER, NET]);
  db.run(`INSERT INTO network_members (user_id, network_id, role, joined_at) VALUES (?1, ?2, 'owner', datetime('now'))`, [OTHER_USER, OTHER_NET]);

  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [NODE_ID, NODE_ALIAS, NODE_ALIAS, NET],
  );
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, datetime('now'), datetime('now'))`,
    [DECOY_NODE_ID, DECOY_NODE_ALIAS, DECOY_NODE_ALIAS, NET],
  );

  const tok = (id: string, userId: string, net: string, alias: string) => db.run(
    `INSERT INTO api_tokens (token_id, user_id, network_id, scope, name, token_hash, expires_at, revoked_at) VALUES (?1, ?2, ?3, 'network', ?4, ?5, NULL, NULL)`,
    [id, userId, net, `node:${alias}`, `hash_${id}`],
  );
  tok(T_NODE, USER, NET, NODE_ALIAS);
  tok(T_DECOY, USER, NET, DECOY_NODE_ALIAS);
  tok(T_SESSION, USER, NET, SESSION_ALIAS);
}

type Identity = { net: string; userId: string; alias: string; isNetworkToken: boolean; tokenId: string };
const asUser: Identity = { net: NET, userId: USER, alias: USER, isNetworkToken: false, tokenId: "tok_agy_submit_6347_user" };
const asOtherUser: Identity = { net: OTHER_NET, userId: OTHER_USER, alias: OTHER_USER, isNetworkToken: false, tokenId: "tok_agy_submit_6347_other_user" };
const asNode: Identity = { net: NET, userId: USER, alias: NODE_ALIAS, isNetworkToken: true, tokenId: T_NODE };
const asDecoyNode: Identity = { net: NET, userId: USER, alias: DECOY_NODE_ALIAS, isNetworkToken: true, tokenId: T_DECOY };
const asSession: Identity = { net: NET, userId: USER, alias: SESSION_ALIAS, isNetworkToken: true, tokenId: T_SESSION };

async function connect(id: Identity) {
  const server = new McpServer({ name: "agy-submit-6347-test", version: "1" });
  registerTools(server, undefined, id.net, id.userId, id.alias, id.isNetworkToken, id.tokenId);
  const client = new Client({ name: "agy-submit-6347-client", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args });
    if (r?.isError) {
      const msg = r.content?.[0]?.text ?? JSON.stringify(r);
      throw new Error(`MCP tool ${name} returned error: ${msg}`);
    }
    const first = r.content?.[0];
    if (!first || first.type !== "text") throw new Error(`no text result from ${name}: ${JSON.stringify(r).slice(0, 300)}`);
    return JSON.parse(first.text);
  };
  const close = async () => { await client.close(); await server.close(); };
  return { call, close };
}

beforeEach(() => { cleanup(); seedWorld(); });
afterAll(cleanup);

describe("#6347 submit_agy_login_code", () => {
  test("regular n_... node succeeds, ignores caller-supplied node_id/alias/network_id, relays content, and purges on ack", async () => {
    const u = await connect(asUser);
    const n = await connect(asNode);
    const decoy = await connect(asDecoyNode);
    try {
      const start = await u.call("start_agy_login", { node_id: NODE_ID });
      expect(start).toMatchObject({ ok: true, op: "agy_login_start" });
      const startReqId = start.request_id as string;

      const pulledStart = await n.call("get_rules_file_request", {});
      expect(pulledStart.request).toMatchObject({ request_id: startReqId, op: "agy_login_start" });
      expect(pulledStart.request.content).toBeUndefined();

      const ackStart = await n.call("ack_rules_file_request", {
        request_id: startReqId,
        status: "done",
        file_name: "agy-login",
        exists: true,
        content: JSON.stringify({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=test", login_id: "login-n1", expires_at: Date.now() + 60_000 }),
      });
      expect(ackStart).toMatchObject({ ok: true, status: "done" });

      // Caller intentionally passes mismatched node_id/alias/network_id; Hub must bind strictly to row.node_id/row.network_id.
      const submit = await u.call("submit_agy_login_code", {
        request_id: startReqId,
        login_id: "login-n1",
        code: "oauth-code-regular-node",
        node_id: DECOY_NODE_ID,
        alias: DECOY_NODE_ALIAS,
        network_id: OTHER_NET,
      });
      expect(submit).toMatchObject({ ok: true, op: "agy_login_submit" });
      const submitReqId = submit.request_id as string;

      const rowBeforeAck = db.get<{ node_id: string; network_id: string; op: string; content: string | null }>(
        "SELECT node_id, network_id, op, content FROM node_rules_requests WHERE request_id = ?1",
        submitReqId,
      );
      expect(rowBeforeAck).toMatchObject({ node_id: NODE_ID, network_id: NET, op: "agy_login_submit" });
      expect(JSON.parse(rowBeforeAck?.content || "{}")).toEqual({ login_id: "login-n1", code: "oauth-code-regular-node" });

      // Decoy node must not receive the request.
      expect(await decoy.call("get_rules_file_request", {})).toEqual({ ok: true, request: null });

      // Target node pulls the submit request and MUST receive `{ login_id, code }` in `content`.
      const pulledSubmit = await n.call("get_rules_file_request", {});
      expect(pulledSubmit).toEqual({
        ok: true,
        request: {
          request_id: submitReqId,
          op: "agy_login_submit",
          content: JSON.stringify({ login_id: "login-n1", code: "oauth-code-regular-node" }),
        },
      });

      const ackSubmit = await n.call("ack_rules_file_request", {
        request_id: submitReqId,
        status: "done",
        file_name: "agy-login",
        exists: true,
        content: JSON.stringify({ ok: true }),
      });
      expect(ackSubmit).toMatchObject({ ok: true, status: "done" });

      // Auth code content is purged immediately upon ack.
      const rowAfterAck = db.get<{ content: string | null; content_purged_at: number | null }>(
        "SELECT content, content_purged_at FROM node_rules_requests WHERE request_id = ?1",
        submitReqId,
      );
      expect(rowAfterAck?.content).toBeNull();
      expect(rowAfterAck?.content_purged_at).toBeNumber();

      const res = await u.call("get_rules_file_result", { request_id: submitReqId });
      expect(res).toMatchObject({ ok: true, request_id: submitReqId, node_id: NODE_ID, op: "agy_login_submit", status: "done" });
    } finally {
      await u.close();
      await n.close();
      await decoy.close();
    }
  }, 20_000);

  test("regular n_... node succeeds with minimal desktop-app args (no node_id/alias passed to submit)", async () => {
    const u = await connect(asUser);
    const n = await connect(asNode);
    try {
      const start = await u.call("start_agy_login", { node_id: NODE_ID });
      expect(start.ok).toBe(true);
      await n.call("get_rules_file_request", {});
      await n.call("ack_rules_file_request", {
        request_id: start.request_id,
        status: "done",
        file_name: "agy-login",
        exists: true,
        content: JSON.stringify({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=min", login_id: "login-min", expires_at: Date.now() + 60_000 }),
      });

      const submit = await u.call("submit_agy_login_code", {
        request_id: start.request_id,
        login_id: "login-min",
        code: "http://localhost:12345/callback?code=min-code",
      });
      expect(submit).toMatchObject({ ok: true, op: "agy_login_submit" });

      const pulled = await n.call("get_rules_file_request", {});
      expect(pulled.request).toMatchObject({
        request_id: submit.request_id,
        op: "agy_login_submit",
        content: JSON.stringify({ login_id: "login-min", code: "http://localhost:12345/callback?code=min-code" }),
      });
    } finally {
      await u.close();
      await n.close();
    }
  }, 20_000);

  test("session: prefixed target resolves alias from start row and ignores mismatched caller node_id/alias", async () => {
    const u = await connect(asUser);
    const s = await connect(asSession);
    const n = await connect(asNode);
    try {
      const reg = await s.call("report_status", {
        resume_id: SESSION_RESUME,
        alias: SESSION_ALIAS,
        status: "idle",
        agent: "antigravity",
        rules_file_capable: true,
      });
      expect(reg.ok).not.toBe(false);

      const start = await u.call("start_agy_login", { alias: SESSION_ALIAS });
      expect(start).toMatchObject({ ok: true, op: "agy_login_start" });
      const startRow = db.get<{ node_id: string }>(
        "SELECT node_id FROM node_rules_requests WHERE request_id = ?1",
        start.request_id,
      );
      expect(startRow?.node_id).toBe(`session:${SESSION_ALIAS}`);

      const pulledStart = await s.call("get_rules_file_request", {});
      expect(pulledStart.request).toMatchObject({ request_id: start.request_id, op: "agy_login_start" });
      await s.call("ack_rules_file_request", {
        request_id: start.request_id,
        status: "done",
        file_name: "agy-login",
        exists: true,
        content: JSON.stringify({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=sess", login_id: "login-sess", expires_at: Date.now() + 60_000 }),
      });

      const submit = await u.call("submit_agy_login_code", {
        request_id: start.request_id,
        login_id: "login-sess",
        code: "oauth-code-session-target",
        node_id: NODE_ID,
        alias: NODE_ALIAS,
      });
      expect(submit).toMatchObject({ ok: true, op: "agy_login_submit" });

      const submitRow = db.get<{ node_id: string; network_id: string }>(
        "SELECT node_id, network_id FROM node_rules_requests WHERE request_id = ?1",
        submit.request_id,
      );
      expect(submitRow).toEqual({ node_id: `session:${SESSION_ALIAS}`, network_id: NET });

      // Regular node must not pull session's request.
      expect(await n.call("get_rules_file_request", {})).toEqual({ ok: true, request: null });

      const pulledSubmit = await s.call("get_rules_file_request", {});
      expect(pulledSubmit).toEqual({
        ok: true,
        request: {
          request_id: submit.request_id,
          op: "agy_login_submit",
          content: JSON.stringify({ login_id: "login-sess", code: "oauth-code-session-target" }),
        },
      });

      const ackSubmit = await s.call("ack_rules_file_request", {
        request_id: submit.request_id,
        status: "done",
        file_name: "agy-login",
        exists: true,
        content: JSON.stringify({ ok: true }),
      });
      expect(ackSubmit).toMatchObject({ ok: true, status: "done" });

      const res = await u.call("get_rules_file_result", { request_id: submit.request_id });
      expect(res).toMatchObject({ ok: true, request_id: submit.request_id, node_id: `session:${SESSION_ALIAS}`, op: "agy_login_submit", status: "done" });
    } finally {
      await u.close();
      await s.close();
      await n.close();
    }
  }, 20_000);

  test("preserves token-scope, op-match, and cross-network guards", async () => {
    const u = await connect(asUser);
    const otherU = await connect(asOtherUser);
    const n = await connect(asNode);
    try {
      // 1. Node/network token cannot call submit_agy_login_code.
      expect(await n.call("submit_agy_login_code", {
        request_id: "rf_nonexistent",
        login_id: "L1",
        code: "c1",
      })).toEqual({ ok: false, error: "user_token_required" });

      // 2. Non-existent or non-agy_login_start request_id is rejected.
      expect(await u.call("submit_agy_login_code", {
        request_id: "rf_does_not_exist",
        login_id: "L1",
        code: "c1",
      })).toEqual({ ok: false, error: "login_request_not_found" });

      const readReq = await u.call("read_node_rules_file", { node_id: NODE_ID });
      expect(readReq.ok).toBe(true);
      expect(await u.call("submit_agy_login_code", {
        request_id: readReq.request_id,
        login_id: "L1",
        code: "c1",
      })).toEqual({ ok: false, error: "login_request_not_found" });

      // 3. Cross-network user cannot submit against another network's start request.
      const start = await u.call("start_agy_login", { node_id: NODE_ID });
      expect(start.ok).toBe(true);
      const foreign = await otherU.call("submit_agy_login_code", {
        request_id: start.request_id,
        login_id: "L1",
        code: "c1",
      });
      expect(foreign.ok).toBe(false);
    } finally {
      await u.close();
      await otherU.close();
      await n.close();
    }
  }, 20_000);
});
