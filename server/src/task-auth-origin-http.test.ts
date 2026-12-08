import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-auth-origin-http-"));
let server: any;
let base = "";
let userToken = "";
let userName = "";
let otherUserToken = "";
let otherUserName = "";
let nodeToken = "";
let networkId = "";
const TARGET = `auth-origin-http-target-${process.pid}`;
const TARGET_NODE_ID = `node_auth_origin_target_${process.pid}`;
const TARGET_RESUME_ID = `resume_auth_origin_target_${process.pid}`;
const OWNERLESS_TARGET = `auth-origin-http-ownerless-${process.pid}`;
const OWNERLESS_NODE_ID = `node_auth_origin_ownerless_${process.pid}`;
const OWNERLESS_RESUME_ID = `resume_auth_origin_ownerless_${process.pid}`;

// 30s 而不是 bun 默认的 5s:这个 hook 跑 register()(KDF)+bootServer(),
// 本机空载基线 ~620ms,而 2026-08-17 与 2026-08-31 两次 CI 上它被 5s 上限打死
// (0 pass / 1 fail / Ran 1 test —— 见 #928、#1627)。5247ms 是**被截断的下界**,
// 不是测量值,所以余量按基线的 ~48x 取,而不是按那个数取。
beforeAll(async () => {
  process.env.COMMHUB_DB = process.env.COMMHUB_DB || join(PRIVATE_DB_DIR, "hub.db");
  const username = `auth_origin_${Date.now()}`;
  userName = username;
  const registered = register(username, "AuthOriginTest123!", undefined, "seed");
  expect(registered.ok).toBe(true);
  userToken = registered.token!;
  networkId = registered.network_id!;
  const userId = db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", [username])!.user_id;
  const otherUsername = `auth_origin_other_${Date.now()}`;
  otherUserName = otherUsername;
  const otherReg = register(otherUsername, "AuthOriginTest123!", undefined, "seed");
  expect(otherReg.ok).toBe(true);
  otherUserToken = otherReg.token!;
  const otherUserId = db.get<{ user_id: string }>("SELECT user_id FROM users WHERE username = ?1", [otherUsername])!.user_id;
  db.run(
    `INSERT OR IGNORE INTO network_members (network_id, user_id, role, joined_at)
     VALUES (?1, ?2, 'member', datetime('now'))`,
    [networkId, otherUserId],
  );
  const minted = createNetworkTokenForNode(userId, networkId, "auth-origin-node");
  expect(minted.ok).toBe(true);
  nodeToken = minted.token!;
  db.run(
    `INSERT INTO sessions (resume_id, alias, status, node_id, network_id, updated_at, last_seen_at)
     VALUES (?1, ?2, 'idle', ?3, ?4, datetime('now'), datetime('now'))`,
    [TARGET_RESUME_ID, TARGET, TARGET_NODE_ID, networkId],
  );
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at, lifecycle_state)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'), datetime('now'), 'active')`,
    [TARGET_NODE_ID, TARGET, networkId, userId],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, status, node_id, network_id, updated_at, last_seen_at)
     VALUES (?1, ?2, 'idle', ?3, ?4, datetime('now'), datetime('now'))`,
    [OWNERLESS_RESUME_ID, OWNERLESS_TARGET, OWNERLESS_NODE_ID, networkId],
  );
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, created_at, updated_at, lifecycle_state)
     VALUES (?1, ?2, ?2, ?3, NULL, datetime('now'), datetime('now'), 'active')`,
    [OWNERLESS_NODE_ID, OWNERLESS_TARGET, networkId],
  );
  const mod: any = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

afterAll(() => {
  try { server?.stop?.(true); } catch {}
  try { rmSync(PRIVATE_DB_DIR, { recursive: true, force: true }); } catch {}
});

async function postTask(
  token: string,
  from: string,
  marker: string,
  extraMeta: Record<string, unknown> = {},
  alias = TARGET,
) {
  const suffix = marker.endsWith("user")
    ? "1"
    : marker.endsWith("other")
      ? "3"
      : marker.endsWith("ownerless")
        ? "4"
        : "2";
  const response = await fetch(`${base}/api/task`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      alias,
      from,
      network_id: networkId,
      task: marker,
      meta: {
        source: "dashboard-chat",
        client_request_id: `dreq_${"a".repeat(31)}${suffix}`,
        auth_origin: "user",
        ...extraMeta,
      },
    }),
  });
  const body = await response.json() as any;
  expect([200, 202]).toContain(response.status);
  const taskId = body.task_id ?? body.message_id;
  expect(taskId).toBeTruthy();
  const inbox = db.get<{ meta_json: string; task_id: string }>(
    "SELECT meta_json, task_id FROM inbox WHERE id = ?1",
    [taskId],
  )!;
  expect(inbox.task_id).toBe(taskId);
  return JSON.parse(inbox.meta_json);
}

describe("POST /api/task server-authenticated origin", () => {
  test("user token stamps user and sender_is_node_owner=true for the node owner", async () => {
    const meta = await postTask(userToken, userName, "origin-user", { sender_is_node_owner: false });
    expect(meta.auth_origin).toBe("user");
    expect(meta.sender_is_node_owner).toBe(true);
  });

  test("non-owner human user cannot spoof sender_is_node_owner=true", async () => {
    const meta = await postTask(otherUserToken, otherUserName, "origin-other", { sender_is_node_owner: true });
    expect(meta.auth_origin).toBe("user");
    expect(meta.sender_is_node_owner).toBe(false);
  });

  test("ownerless target node explicitly stamps sender_is_node_owner=false (fail-closed, never omitted)", async () => {
    const meta = await postTask(userToken, userName, "origin-ownerless", { sender_is_node_owner: true }, OWNERLESS_TARGET);
    expect(meta.auth_origin).toBe("user");
    expect(meta.sender_is_node_owner).toBe(false);
  });

  test("node token cannot spoof Dashboard trust or node ownership through REST metadata", async () => {
    const meta = await postTask(nodeToken, "auth-origin-node", "origin-node", { sender_is_node_owner: true });
    expect(meta.auth_origin).toBe("node");
    expect(meta.sender_is_node_owner).toBe(false);
  });

  test("GET /health advertises task_sender_is_node_owner capability for both anonymous and authenticated callers", async () => {
    const anonRes = await fetch(`${base}/health`);
    expect(anonRes.status).toBe(200);
    const anonBody = await anonRes.json() as { capabilities?: unknown };
    expect(Array.isArray(anonBody.capabilities)).toBe(true);
    expect(anonBody.capabilities).toContain("task_sender_is_node_owner");

    const authRes = await fetch(`${base}/health`, {
      headers: { Authorization: `Bearer ${nodeToken}` },
    });
    expect(authRes.status).toBe(200);
    const authBody = await authRes.json() as { capabilities?: unknown };
    expect(Array.isArray(authBody.capabilities)).toBe(true);
    expect(authBody.capabilities).toContain("task_sender_is_node_owner");
  });
});
