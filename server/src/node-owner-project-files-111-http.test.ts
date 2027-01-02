// #111 (#109 PR2) — 允许受限成员（agent_access=granted）中的节点主人（nodes.owner_user_id === userId）
// 只读浏览本人所拥有节点的项目文件（list_node_files / read_node_file / 本人发起的 get_rules_file_result 与 REST 长轮询）；
// 非节点主人受限成员、他人节点、不存在节点、会话型无 nodes 行、非 files 工具及改主后均严格 fail-closed 返回 agent_access_restricted。

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { register } from "./auth.js";
import { db } from "./db.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-owner-files-111-"));
let BASE = "";
let hub: any = null;

const PW = "OwnerFilesTest!2027";
let adminToken = "";
let adminId = "";
let NET = "";
let OTHER_NET = "";
let flashToken = "";
let flashId = "";
let carolToken = "";
let carolId = "";
let viewerToken = "";
let viewerId = "";

const BOT_OWNED = { alias: "p111-bot-owned", node: "node_p111_owned" };
const BOT_GRANTED_OTHER = { alias: "p111-bot-other", node: "node_p111_other" };
const BOT_CROSS_NET = { alias: "p111-bot-cross", node: "node_p111_cross" };
const BOT_VIEWER_OWNED = { alias: "p111-bot-viewer", node: "node_p111_viewer" };
const SESSION_ONLY_ALIAS = "p111-session-only";

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const jsonHeaders = (token: string) => ({ ...auth(token), "Content-Type": "application/json" });

async function sendJson(token: string, method: string, path: string, payload?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: jsonHeaders(token),
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body };
}

async function callMcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { ...jsonHeaders(token), Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-03-26" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const dataLines = raw.split("\n").filter(x => x.startsWith("data:"));
  const payload = dataLines.length ? JSON.parse(dataLines.at(-1)!.slice(5).trim()) : JSON.parse(raw);
  return JSON.parse(payload.result.content[0].text);
}

function seedNode(a: { alias: string; node: string }, networkId: string, ownerUserId: string) {
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'))`,
    [a.node, a.alias, networkId, ownerUserId],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, status, network_id, files_capable, updated_at, last_seen_at)
     VALUES (?1, ?2, ?3, 'idle', ?4, 1, datetime('now'), datetime('now'))`,
    [`resume_${a.node}`, a.alias, a.node, networkId],
  );
}

beforeAll(async () => {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
  process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
  process.env.HOST = "127.0.0.1";

  const suffix = Date.now();
  const admin = register(`p111_admin_${suffix}`, PW, undefined, "Admin");
  expect(admin.ok).toBe(true);
  adminToken = admin.token!;
  adminId = admin.user!.user_id;
  NET = admin.network_id!;
  db.run("UPDATE users SET role = 'admin' WHERE user_id = ?1", [adminId]);

  const other = register(`p111_other_${suffix}`, PW, undefined, "OtherAdmin");
  expect(other.ok).toBe(true);
  OTHER_NET = other.network_id!;

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;

  const mkUser = async (prefix: string, role: "member" | "viewer") => {
    const username = `${prefix}_${suffix}`;
    const c = await sendJson(adminToken, "POST", "/api/admin/users", {
      username,
      password: PW,
      display_name: prefix,
      network_id: NET,
      role,
    });
    expect(c.status).toBe(200);
    const l = await sendJson("", "POST", "/api/auth/login", { username, password: PW });
    expect(l.status).toBe(200);
    return { token: l.body.token as string, userId: l.body.user.user_id as string };
  };

  ({ token: flashToken, userId: flashId } = await mkUser("p111_flash", "member"));
  ({ token: carolToken, userId: carolId } = await mkUser("p111_carol", "member"));
  ({ token: viewerToken, userId: viewerId } = await mkUser("p111_viewer", "viewer"));

  seedNode(BOT_OWNED, NET, flashId);
  seedNode(BOT_GRANTED_OTHER, NET, adminId);
  seedNode(BOT_CROSS_NET, OTHER_NET, other.user!.user_id);
  seedNode(BOT_VIEWER_OWNED, NET, viewerId);

  // Session-only target (no nodes row)
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, status, network_id, files_capable, updated_at, last_seen_at)
     VALUES (?1, ?2, NULL, 'idle', ?3, 1, datetime('now'), datetime('now'))`,
    [`resume_sess_${suffix}`, SESSION_ONLY_ALIAS, NET],
  );

  // Grant Flash chat access to BOTH BOT_OWNED and BOT_GRANTED_OTHER (restricted agent_access=granted)
  expect((await sendJson(adminToken, "PUT", `/api/networks/${NET}/members/${flashId}/agent-grants`, {
    agent_access: "granted",
    grants: [
      { node_id: BOT_OWNED.node, can_message: true },
      { node_id: BOT_GRANTED_OTHER.node, can_message: true },
    ],
  })).status).toBe(200);

  // Grant Carol chat access to BOT_OWNED (she is NOT owner)
  expect((await sendJson(adminToken, "PUT", `/api/networks/${NET}/members/${carolId}/agent-grants`, {
    agent_access: "granted",
    grants: [{ node_id: BOT_OWNED.node, can_message: true }],
  })).status).toBe(200);
});

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#111 (#109 PR2) — restricted node owner read-only project files", () => {
  test("restricted node owner can list_node_files, read_node_file, and poll own result via MCP & REST", async () => {
    const enqList = await callMcp(flashToken, "list_node_files", { node_id: BOT_OWNED.node, network_id: NET });
    expect(enqList.ok).toBe(true);
    expect(enqList.op).toBe("files_list");
    expect(typeof enqList.request_id).toBe("string");

    // Mark request done as if node answered
    db.run(
      `UPDATE node_rules_requests SET status = 'done', result_content = ?1, acked_at = ?2 WHERE request_id = ?3`,
      [JSON.stringify({ path: "", entries: [{ name: "README.md", type: "file", size: 12 }], truncated: false, total: 1 }), Date.now(), enqList.request_id],
    );

    const mcpRes = await callMcp(flashToken, "get_rules_file_result", { request_id: enqList.request_id, network_id: NET });
    expect(mcpRes.ok).toBe(true);
    expect(mcpRes.status).toBe("done");
    expect(mcpRes.content).toContain("README.md");

    const restRes = await fetch(`${BASE}/api/rules-file-results/${encodeURIComponent(enqList.request_id)}?network_id=${NET}`, {
      headers: auth(flashToken),
    });
    expect(restRes.status).toBe(200);
    const restBody: any = await restRes.json();
    expect(restBody.ok).toBe(true);
    expect(restBody.content).toContain("README.md");

    // Also works by alias and read_node_file without explicit network_id (single-network user)
    const enqRead = await callMcp(flashToken, "read_node_file", { alias: BOT_OWNED.alias, path: "README.md" });
    expect(enqRead.ok).toBe(true);
    expect(enqRead.op).toBe("file_read");
    db.run(
      `UPDATE node_rules_requests SET status = 'done', result_content = ?1, acked_at = ?2 WHERE request_id = ?3`,
      [JSON.stringify({ path: "README.md", name: "README.md", kind: "text", content: "# Hello" }), Date.now(), enqRead.request_id],
    );
    const readRes = await callMcp(flashToken, "get_rules_file_result", { request_id: enqRead.request_id });
    expect(readRes.ok).toBe(true);
    expect(readRes.content).toContain("# Hello");
  });

  test("fail-closed: non-owned / nonexistent / cross-network / session-only targets and non-file admin tools all stay agent_access_restricted", async () => {
    // 1. Flash accessing another node (even granted for chat!), nonexistent node, cross-net node, session-only target -> identical agent_access_restricted
    for (const [toolName, args] of [
      ["list_node_files", { node_id: BOT_GRANTED_OTHER.node, network_id: NET }],
      ["list_node_files", { alias: BOT_GRANTED_OTHER.alias, network_id: NET }],
      ["read_node_file", { node_id: BOT_GRANTED_OTHER.node, path: "README.md", network_id: NET }],
      ["list_node_files", { node_id: "node_does_not_exist_111", network_id: NET }],
      ["list_node_files", { alias: "alias_does_not_exist_111", network_id: NET }],
      ["list_node_files", { node_id: BOT_CROSS_NET.node, network_id: NET }],
      ["list_node_files", { alias: SESSION_ONLY_ALIAS, network_id: NET }],
    ] as const) {
      const r = await callMcp(flashToken, toolName, args as any);
      expect(r.ok).toBe(false);
      expect(r.error).toBe("agent_access_restricted");
    }

    // 2. Non-file admin tools on Flash's OWN node stay strictly blocked
    for (const [toolName, args] of [
      ["read_node_rules_file", { node_id: BOT_OWNED.node, network_id: NET }],
      ["write_node_rules_file", { node_id: BOT_OWNED.node, content: "pwn", network_id: NET }],
      ["tail_node_logs", { node_id: BOT_OWNED.node, network_id: NET }],
      ["list_node_skills", { node_id: BOT_OWNED.node, network_id: NET }],
      ["read_node_skill", { node_id: BOT_OWNED.node, name: "demo", network_id: NET }],
      ["start_agy_login", { node_id: BOT_OWNED.node, network_id: NET }],
    ] as const) {
      const r = await callMcp(flashToken, toolName, args as any);
      expect(r.ok).toBe(false);
      expect(r.error).toBe("agent_access_restricted");
    }

    // 3. Non-owner restricted member (Carol, granted BOT_OWNED) is strictly blocked
    expect((await callMcp(carolToken, "list_node_files", { node_id: BOT_OWNED.node, network_id: NET })).error).toBe("agent_access_restricted");
    expect((await callMcp(carolToken, "read_node_file", { node_id: BOT_OWNED.node, path: "README.md", network_id: NET })).error).toBe("agent_access_restricted");

    // 4. Viewer role cannot browse files even if assigned as owner_user_id
    const viewerRes = await callMcp(viewerToken, "list_node_files", { node_id: BOT_VIEWER_OWNED.node, network_id: NET });
    expect(viewerRes.ok).toBe(false);
    expect(["permission_denied", "agent_access_restricted"]).toContain(viewerRes.error);
  });

  test("get_rules_file_result (MCP & REST) blocks other users' requests, non-file ops, unknown IDs, and immediately revokes after owner transfer", async () => {
    // Admin creates a read_node_rules_file (op='read', non-creator-locked for normal users) and a list_node_files on BOT_OWNED
    const adminRules = await callMcp(adminToken, "read_node_rules_file", { node_id: BOT_OWNED.node, network_id: NET });
    expect(adminRules.ok).toBe(true);
    db.run("UPDATE node_rules_requests SET status = 'done', result_content = 'ADMIN_SECRET_RULES', acked_at = ?1 WHERE request_id = ?2", [Date.now(), adminRules.request_id]);

    const adminFiles = await callMcp(adminToken, "list_node_files", { node_id: BOT_OWNED.node, network_id: NET });
    expect(adminFiles.ok).toBe(true);
    db.run("UPDATE node_rules_requests SET status = 'done', result_content = '{\"entries\":[]}', acked_at = ?1 WHERE request_id = ?2", [Date.now(), adminFiles.request_id]);

    // Flash cannot read admin's read_node_rules_file, admin's list_node_files, or unknown request_id (both MCP and REST)
    for (const rid of [adminRules.request_id, adminFiles.request_id, "rf_nonexistent_111"]) {
      const m = await callMcp(flashToken, "get_rules_file_result", { request_id: rid, network_id: NET });
      expect(m.ok).toBe(false);
      expect(m.error).toBe("agent_access_restricted");

      const r = await fetch(`${BASE}/api/rules-file-results/${encodeURIComponent(rid)}?network_id=${NET}`, {
        headers: auth(flashToken),
      });
      expect(r.status).toBe(403);
      const body: any = await r.json();
      expect(body.error).toBe("agent_access_restricted");
    }

    // Flash enqueues a valid own list_node_files request
    const ownReq = await callMcp(flashToken, "list_node_files", { node_id: BOT_OWNED.node, network_id: NET });
    expect(ownReq.ok).toBe(true);
    db.run("UPDATE node_rules_requests SET status = 'done', result_content = '{\"entries\":[\"ok\"]}', acked_at = ?1 WHERE request_id = ?2", [Date.now(), ownReq.request_id]);

    // Carol cannot read Flash's request (MCP or REST)
    expect((await callMcp(carolToken, "get_rules_file_result", { request_id: ownReq.request_id, network_id: NET })).error).toBe("agent_access_restricted");
    expect((await fetch(`${BASE}/api/rules-file-results/${encodeURIComponent(ownReq.request_id)}?network_id=${NET}`, { headers: auth(carolToken) })).status).toBe(403);

    // Transfer node ownership away from Flash -> immediate revocation for BOTH new enqueues AND polling own existing request_id
    db.run("UPDATE nodes SET owner_user_id = ?1 WHERE node_id = ?2", [adminId, BOT_OWNED.node]);
    expect((await callMcp(flashToken, "list_node_files", { node_id: BOT_OWNED.node, network_id: NET })).error).toBe("agent_access_restricted");
    expect((await callMcp(flashToken, "get_rules_file_result", { request_id: ownReq.request_id, network_id: NET })).error).toBe("agent_access_restricted");
    const postTransferRest = await fetch(`${BASE}/api/rules-file-results/${encodeURIComponent(ownReq.request_id)}?network_id=${NET}`, {
      headers: auth(flashToken),
    });
    expect(postTransferRest.status).toBe(403);
    expect(((await postTransferRest.json()) as any).error).toBe("agent_access_restricted");
  });
});
