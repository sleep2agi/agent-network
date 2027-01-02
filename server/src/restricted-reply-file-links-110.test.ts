// #110 (#109 PR1) — 受限成员下载授权 Agent 在回复正文（tasks.result）以 Markdown 链接发出的同网络非私信文件：
//   1. `send_reply` 自动校验本地索引并回填结构化 `tasks.meta_json.reply_attachments`（真实 name/mime/size）；
//   2. `restrictedMemberSeesFile` 兼容存量历史行（`meta_json` 无 `reply_attachments`，仅 `tasks.result` 含文件链接），
//      配合 `idx_tasks_network_result_has_file` 部分索引保持毫秒级查询；
//   3. 严格 fail-closed：非授权 Agent、跨网络文件、DM 私信文件、受限成员自己在 `tasks.content` 写入 file_id、
//      长 ID 前缀撞车、撤销授权后一律返回 404。

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { register } from "./auth.js";
import { db, textHasApiFileRefSql } from "./db.js";
import { addAgentTimelineScope, type RestNetworkScope } from "./network-scope.js";
import {
  backfillReplyAttachmentsFromText,
  extractApiFileIdsFromText,
  restrictedMemberSeesFile,
  textReferencesApiFileId,
} from "./restricted-files.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-restricted-reply-110-"));
let BASE = "";
let hub: any = null;

const PW = "ReplyLinksTest!2027";
let adminToken = "";
let adminId = "";
let adminUsername = "";
let NET = "";
let OTHER_NET = "";
let otherAdminToken = "";
let flashToken = "";
let flashId = "";
let flashUsername = "";

const BOT_OK = { alias: "r110-bot-ok", node: "node_r110_ok" };
const BOT_DENIED = { alias: "r110-bot-denied", node: "node_r110_denied" };
let botOkNtok = "";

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

async function uploadFile(token: string, filename: string, content: string, mime = "text/markdown", query = ""): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([content], { type: mime }), filename);
  const res = await fetch(`${BASE}/api/upload${query}`, { method: "POST", headers: auth(token), body: form });
  expect(res.status).toBe(200);
  const body: any = await res.json();
  expect(body.ok).toBe(true);
  return body.file_id;
}

function seedNode(a: { alias: string; node: string }, networkId: string, ownerUserId: string) {
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, updated_at)
     VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'))`,
    [a.node, a.alias, networkId, ownerUserId],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, status, network_id, updated_at, last_seen_at)
     VALUES (?1, ?2, ?3, 'idle', ?4, datetime('now'), datetime('now'))`,
    [`resume_${a.node}`, a.alias, a.node, networkId],
  );
}

beforeAll(async () => {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
  process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
  process.env.HOST = "127.0.0.1";

  const suffix = Date.now();
  adminUsername = `r110_admin_${suffix}`;
  const admin = register(adminUsername, PW, undefined, "Admin");
  expect(admin.ok).toBe(true);
  adminToken = admin.token!;
  adminId = admin.user!.user_id;
  NET = admin.network_id!;
  db.run("UPDATE users SET role = 'admin' WHERE user_id = ?1", [adminId]);

  const other = register(`r110_other_${suffix}`, PW, undefined, "OtherAdmin");
  expect(other.ok).toBe(true);
  otherAdminToken = other.token!;
  OTHER_NET = other.network_id!;

  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;

  // Create restricted member `flash` (default agent_access='granted')
  flashUsername = `r110_flash_${suffix}`;
  const created = await sendJson(adminToken, "POST", "/api/admin/users", {
    username: flashUsername,
    password: PW,
    display_name: "Flash",
    network_id: NET,
    role: "member",
  });
  expect(created.status).toBe(200);
  const loginRes = await sendJson("", "POST", "/api/auth/login", { username: flashUsername, password: PW });
  expect(loginRes.status).toBe(200);
  flashToken = loginRes.body.token;
  flashId = loginRes.body.user.user_id;

  // Issue real bound node token for BOT_OK via /api/auth/node-token (creates nodes row + bound token)
  const minted = await sendJson(adminToken, "POST", "/api/auth/node-token", {
    network_id: NET,
    node_name: BOT_OK.alias,
    node_id: BOT_OK.node,
  });
  expect(minted.status).toBe(200);
  expect(minted.body.ok).toBe(true);
  botOkNtok = minted.body.token;
  db.run("UPDATE nodes SET owner_user_id = ?1 WHERE node_id = ?2", [flashId, BOT_OK.node]);
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, status, network_id, updated_at, last_seen_at)
     VALUES (?1, ?2, ?3, 'idle', ?4, datetime('now'), datetime('now'))`,
    [`resume_${BOT_OK.node}`, BOT_OK.alias, BOT_OK.node, NET],
  );
  seedNode(BOT_DENIED, NET, adminId);

  // Grant Flash access ONLY to BOT_OK
  const granted = await sendJson(adminToken, "PUT", `/api/networks/${NET}/members/${flashId}/agent-grants`, {
    agent_access: "granted",
    grants: [{ node_id: BOT_OK.node, can_message: true }],
  });
  expect(granted.status).toBe(200);
});

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("extractApiFileIdsFromText / textReferencesApiFileId pure checks", () => {
  test("matches relative and full origin links while rejecting prefix collisions and subpaths", () => {
    const idA = "49b5494858b943489cab3313b86abbc8";
    const idB = "7ce9066c21c544adbaea700ad9efdc1e";
    const longPrefix = `${idA}extra99`;
    const sample = [
      `[PR 描述](https://adev.hub.anet.sh/api/files/${idA})`,
      `[补丁](/api/files/${idB}?proxy=1)`,
      `[重复](/api/files/${idA})`,
      `[子路径](/api/files/${idA}/direct)`,
      `[长前缀](https://adev.hub.anet.sh/api/files/${longPrefix})`,
    ].join("\n");

    expect(extractApiFileIdsFromText(sample)).toEqual([idA, idB, longPrefix]);
    expect(textReferencesApiFileId(sample, idA)).toBe(true);
    expect(textReferencesApiFileId(sample, idB)).toBe(true);
    expect(textReferencesApiFileId(`[长前缀](/api/files/${longPrefix})`, idA)).toBe(false);
    expect(textReferencesApiFileId(`[子路径](/api/files/${idA}/direct)`, idA)).toBe(false);
  });
});

describe("#110 HTTP E2E — restricted member downloading Agent Markdown-linked files", () => {
  test("send_reply with Markdown links only backfills reply_attachments (real name/mime/size) and allows restricted download (200)", async () => {
    const fileId = await uploadFile(botOkNtok, "anet-001-pr-body.md", "# PR Body\nhello", "text/markdown");

    // Before reply, restricted member cannot download the file (404)
    expect((await fetch(`${BASE}/api/files/${fileId}`, { headers: auth(flashToken) })).status).toBe(404);

    // Create task addressed to BOT_OK and reply with Markdown link ONLY (no attachments param)
    const taskId = `t_r110_backfill_${Date.now()}`;
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, to_node_id, status, content, network_id)
       VALUES (?1, ?2, ?3, ?4, 'running', 'send me pr body', ?5)`,
      [taskId, flashUsername, BOT_OK.alias, BOT_OK.node, NET],
    );

    const reply = await callMcp(botOkNtok, "send_reply", {
      alias: flashUsername,
      from_session: BOT_OK.alias,
      in_reply_to: taskId,
      text: `已上传：[PR 描述](https://adev.hub.anet.sh/api/files/${fileId})`,
      network_id: NET,
    });
    expect(reply.ok).toBe(true);

    // Verify tasks.meta_json.reply_attachments was auto-backfilled with real upload metadata
    const row = db.get<{ meta_json: string | null }>("SELECT meta_json FROM tasks WHERE task_id = ?1", taskId);
    expect(row?.meta_json).toBeTruthy();
    const parsed = JSON.parse(row!.meta_json!);
    expect(Array.isArray(parsed.reply_attachments)).toBe(true);
    expect(parsed.reply_attachments).toHaveLength(1);
    expect(parsed.reply_attachments[0]).toMatchObject({
      type: "file",
      file_id: fileId,
      name: "anet-001-pr-body.md",
      mime: "text/markdown",
      size: Buffer.byteLength("# PR Body\nhello"),
    });

    // Restricted member downloads with HTTP 200
    const dl = await fetch(`${BASE}/api/files/${fileId}`, { headers: auth(flashToken) });
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe("# PR Body\nhello");
  });

  test("historical task row (no reply_attachments, link only in tasks.result on authorized Agent timeline) returns 200 and uses partial index", async () => {
    const fileId = await uploadFile(botOkNtok, "legacy-preview.html", "<h1>Preview</h1>", "text/html");
    expect((await fetch(`${BASE}/api/files/${fileId}`, { headers: auth(flashToken) })).status).toBe(404);

    // Simulate pre-fix row: admin asked BOT_OK, BOT_OK replied with Markdown link ONLY in tasks.result, meta_json has no reply_attachments
    const histTaskId = `t_r110_hist_${Date.now()}`;
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, to_node_id, status, content, result, network_id, meta_json)
       VALUES (?1, ?2, ?3, ?4, 'replied', '各项工作做的怎么样了？', ?5, ?6, '{"source":"dashboard-chat"}')`,
      [histTaskId, adminUsername, BOT_OK.alias, BOT_OK.node, `物料：[交互预览](https://adev.hub.anet.sh/api/files/${fileId})`, NET],
    );

    const dl = await fetch(`${BASE}/api/files/${fileId}`, { headers: auth(flashToken) });
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe("<h1>Preview</h1>");

    // Verify SQLite partial index exists and is used by EXPLAIN QUERY PLAN on the exact scoped SQL (before & after ANALYZE)
    if (db.dialect === "sqlite") {
      const idx = db.get<{ sql: string }>(
        `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_tasks_network_result_has_file'`,
      );
      expect(idx?.sql).toContain(`WHERE ${textHasApiFileRefSql("result")}`);
      const verifyPlan = () => {
        const scope: RestNetworkScope = { networkId: NET, networkIds: null, agentRestriction: { userId: flashId, username: flashUsername, networkIds: [NET] } };
        const params: unknown[] = [`%/api/files/${fileId}%`];
        const scopedSql = addAgentTimelineScope(
          `SELECT task_id, to_name, result FROM tasks WHERE ${textHasApiFileRefSql("result")} AND result LIKE ?1 ESCAPE '\\'`,
          params,
          scope,
          { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" },
        ) + " ORDER BY created_at DESC LIMIT 50";
        const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${scopedSql}`, ...params)
          .map(r => r.detail).join(" | ");
        expect(plan).toContain("idx_tasks_network_result_has_file");
      };
      verifyPlan();
      db.exec("ANALYZE");
      verifyPlan();
    }

    // Immediate revocation: removing grant immediately blocks historical result-linked file (404)
    db.run("DELETE FROM network_member_agent_grants WHERE network_id = ?1 AND user_id = ?2 AND node_id = ?3", [NET, flashId, BOT_OK.node]);
    expect((await fetch(`${BASE}/api/files/${fileId}`, { headers: auth(flashToken) })).status).toBe(404);

    // Restore grant for subsequent tests
    const restored = await sendJson(adminToken, "PUT", `/api/networks/${NET}/members/${flashId}/agent-grants`, {
      agent_access: "granted",
      grants: [{ node_id: BOT_OK.node, can_message: true }],
    });
    expect(restored.status).toBe(200);
  });

  test("fail-closed: unauthorized Agent, user tasks.content spoofing, cross-network, DM-scoped, and prefix collision all stay 404", async () => {
    const deniedAgentFile = await uploadFile(adminToken, "denied-agent.txt", "secret-denied", "text/plain", `?network_id=${NET}`);
    const spoofedContentFile = await uploadFile(adminToken, "spoofed.txt", "secret-spoof", "text/plain", `?network_id=${NET}`);
    const dmScopedFile = await uploadFile(adminToken, "private-dm.txt", "secret-dm", "text/plain", `?network_id=${NET}&purpose=dm`);
    const otherNetFile = await uploadFile(otherAdminToken, "other-net.txt", "secret-other", "text/plain", `?network_id=${OTHER_NET}`);
    const prefixTargetFile = await uploadFile(adminToken, "prefix-target.txt", "secret-prefix", "text/plain", `?network_id=${NET}`);

    // 1. Unauthorized Agent (BOT_DENIED) mentions file in result -> 404
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, to_node_id, status, content, result, network_id)
       VALUES (?1, ?2, ?3, ?4, 'replied', 'hi', ?5, ?6)`,
      [`t_r110_denied_${Date.now()}`, adminUsername, BOT_DENIED.alias, BOT_DENIED.node, `[x](/api/files/${deniedAgentFile})`, NET],
    );
    expect((await fetch(`${BASE}/api/files/${deniedAgentFile}`, { headers: auth(flashToken) })).status).toBe(404);

    // 2. Restricted member puts target file_id in their OWN tasks.content -> NEVER unlocks (404)
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, to_node_id, status, content, result, network_id)
       VALUES (?1, ?2, ?3, ?4, 'replied', ?5, 'ok done', ?6)`,
      [`t_r110_spoof_${Date.now()}`, flashUsername, BOT_OK.alias, BOT_OK.node, `read /api/files/${spoofedContentFile}`, NET],
    );
    expect((await fetch(`${BASE}/api/files/${spoofedContentFile}`, { headers: auth(flashToken) })).status).toBe(404);
    expect(restrictedMemberSeesFile(flashId, flashUsername, NET, spoofedContentFile)).toBe(false);

    // 3. DM-scoped file mentioned in BOT_OK reply -> NOT backfilled AND download stays 404
    const dmReplyTaskId = `t_r110_dm_${Date.now()}`;
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, to_node_id, status, content, network_id)
       VALUES (?1, ?2, ?3, ?4, 'running', 'dm check', ?5)`,
      [dmReplyTaskId, flashUsername, BOT_OK.alias, BOT_OK.node, NET],
    );
    const dmReply = await callMcp(botOkNtok, "send_reply", {
      alias: flashUsername,
      from_session: BOT_OK.alias,
      in_reply_to: dmReplyTaskId,
      text: `dm link: [dm](/api/files/${dmScopedFile}) and cross-net: [x](/api/files/${otherNetFile})`,
      network_id: NET,
    });
    expect(dmReply.ok).toBe(true);
    const dmTaskRow = db.get<{ meta_json: string | null }>("SELECT meta_json FROM tasks WHERE task_id = ?1", dmReplyTaskId);
    expect(dmTaskRow?.meta_json).toBeNull();
    expect((await fetch(`${BASE}/api/files/${dmScopedFile}`, { headers: auth(flashToken) })).status).toBe(404);
    expect((await fetch(`${BASE}/api/files/${otherNetFile}`, { headers: auth(flashToken) })).status).toBe(404);

    // 4. Prefix collision in tasks.result (`/api/files/${prefixTargetFile}999`) -> prefixTargetFile stays 404
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, to_node_id, status, content, result, network_id)
       VALUES (?1, ?2, ?3, ?4, 'replied', 'prefix', ?5, ?6)`,
      [`t_r110_prefix_${Date.now()}`, flashUsername, BOT_OK.alias, BOT_OK.node, `[other](/api/files/${prefixTargetFile}999)`, NET],
    );
    expect((await fetch(`${BASE}/api/files/${prefixTargetFile}`, { headers: auth(flashToken) })).status).toBe(404);

    // 5. Backfill helper ignores cross-network / DM-scoped / nonexistent IDs cleanly
    expect(
      backfillReplyAttachmentsFromText(
        `/api/files/${dmScopedFile} /api/files/${otherNetFile} /api/files/nonexistent999999`,
        [],
        NET,
      ),
    ).toEqual([]);

    // 6. P1-1 security: restricted member CANNOT unlock victim file via send_reply, self-authored tasks.result (to_name === username), or federated row;
    //    and non-network human send_reply does NOT trigger node-only text backfill.
    const victimFile = await uploadFile(adminToken, "victim-secret.txt", "top-secret", "text/plain", `?network_id=${NET}`);
    const targetTaskId = `t_r110_p1_${Date.now()}`;
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, to_node_id, status, content, network_id)
       VALUES (?1, ?2, ?3, ?4, 'running', 'open task', ?5)`,
      [targetTaskId, adminUsername, BOT_OK.alias, BOT_OK.node, NET],
    );
    const blockedReply = await callMcp(flashToken, "send_reply", {
      alias: BOT_OK.alias,
      in_reply_to: targetTaskId,
      text: `[steal](/api/files/${victimFile})`,
      network_id: NET,
    });
    expect(blockedReply.ok).toBe(false);
    expect(blockedReply.error).toBe("agent_access_restricted");
    expect((await fetch(`${BASE}/api/files/${victimFile}`, { headers: auth(flashToken) })).status).toBe(404);

    // Self-authored result row (BOT_OK -> flash, so flash is assignee `to_name === flashUsername`) MUST NOT unlock victimFile
    db.run(
      `INSERT INTO tasks (task_id, from_name, from_node_id, to_name, status, content, result, network_id)
       VALUES (?1, ?2, ?3, ?4, 'replied', 'ask flash', ?5, ?6)`,
      [`t_r110_self_res_${Date.now()}`, BOT_OK.alias, BOT_OK.node, flashUsername, `[steal](/api/files/${victimFile})`, NET],
    );
    expect(restrictedMemberSeesFile(flashId, flashUsername, NET, victimFile)).toBe(false);
    expect((await fetch(`${BASE}/api/files/${victimFile}`, { headers: auth(flashToken) })).status).toBe(404);

    // Federated task row (`fed_*`) referencing victimFile in result MUST NOT unlock victimFile
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, to_node_id, status, content, result, network_id)
       VALUES (?1, ?2, ?3, ?4, 'replied', 'fed', ?5, ?6)`,
      [`fed_r110_${Date.now()}`, adminUsername, BOT_OK.alias, BOT_OK.node, `[fed](/api/files/${victimFile})`, NET],
    );
    expect(restrictedMemberSeesFile(flashId, flashUsername, NET, victimFile)).toBe(false);
    expect((await fetch(`${BASE}/api/files/${victimFile}`, { headers: auth(flashToken) })).status).toBe(404);

    // Non-network human token calling send_reply does NOT trigger node-only text backfill
    const humanReplyTaskId = `t_r110_human_reply_${Date.now()}`;
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, to_node_id, status, content, network_id)
       VALUES (?1, ?2, ?3, ?4, 'running', 'human reply test', ?5)`,
      [humanReplyTaskId, adminUsername, BOT_OK.alias, BOT_OK.node, NET],
    );
    const humanReply = await callMcp(adminToken, "send_reply", {
      alias: adminUsername,
      in_reply_to: humanReplyTaskId,
      text: `[link](/api/files/${victimFile})`,
      network_id: NET,
    });
    expect(humanReply.ok).toBe(true);
    const humanRow = db.get<{ meta_json: string | null }>("SELECT meta_json FROM tasks WHERE task_id = ?1", humanReplyTaskId);
    expect(humanRow?.meta_json).toBeNull();
  });
});
