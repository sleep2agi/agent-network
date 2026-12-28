// #6913 (parent #6893) — Network default commander config & send_task write_scopes conflict guard.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "anet-cmd-cfg-6913-"));
if (!process.env.COMMHUB_TEST_PG_URL && !process.env.DATABASE_URL) {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
}
process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");

let hub: ReturnType<typeof Bun.serve>;
let base = "", netA = "", netB = "";
let ownerTok = "", ownerUserId = "", ownerUsername = "";
let adminTok = "", memberTok = "", outsiderTok = "";
let cmdNodeTok = "", workerATok = "", workerBTok = "";
const sfx = `${process.pid}_${Date.now()}`;
const cmdAlias = `cc-cmd-${sfx}`, cmdNodeId = `n_cc_cmd_${sfx}`;
const workerAAlias = `cc-wa-${sfx}`, workerANodeId = `n_cc_wa_${sfx}`;
const workerBAlias = `cc-wb-${sfx}`, workerBNodeId = `n_cc_wb_${sfx}`;
const tempAlias = `cc-tmp-${sfx}`, tempNodeId = `n_cc_tmp_${sfx}`;

async function reqJson(method: string, path: string, token: string | null, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    if (line) try { json = JSON.parse(line.slice(6)); } catch {}
  }
  return { status: res.status, cacheControl: res.headers.get("cache-control"), json };
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const r = await reqJson("POST", "/mcp", token, {
    jsonrpc: "2.0", id: Math.floor(Math.random() * 1e6), method: "tools/call",
    params: { name, arguments: args },
  });
  expect(r.status).toBe(200);
  return JSON.parse(r.json.result.content[0].text);
}

beforeAll(async () => {
  const { addNetworkMember, createNetworkTokenForNode, register } = await import("./auth.js");
  expect(register(`cc_boot_${sfx}`, "CmdCfg-0!", undefined, "boot").ok).toBe(true);

  ownerUsername = `cc_owner_${sfx}`;
  const owner = register(ownerUsername, "CmdCfg-1!", undefined, "owner");
  ownerTok = owner.token!; ownerUserId = owner.user!.user_id; netA = owner.network_id!;

  const admin = register(`cc_admin_${sfx}`, "CmdCfg-2!", undefined, "admin");
  adminTok = admin.token!;
  addNetworkMember(netA, admin.user!.user_id, "admin");

  const member = register(`cc_mem_${sfx}`, "CmdCfg-3!", undefined, "mem");
  memberTok = member.token!;
  addNetworkMember(netA, member.user!.user_id, "member");

  const outsider = register(`cc_out_${sfx}`, "CmdCfg-4!", undefined, "out");
  outsiderTok = outsider.token!; netB = outsider.network_id!;

  cmdNodeTok = createNetworkTokenForNode(ownerUserId, netA, cmdAlias, cmdNodeId).token!;
  workerATok = createNetworkTokenForNode(ownerUserId, netA, workerAAlias, workerANodeId).token!;
  workerBTok = createNetworkTokenForNode(ownerUserId, netA, workerBAlias, workerBNodeId).token!;
  const tempTok = createNetworkTokenForNode(ownerUserId, netA, tempAlias, tempNodeId).token!;

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  for (const [tok, alias, nodeId] of [
    [cmdNodeTok, cmdAlias, cmdNodeId],
    [workerATok, workerAAlias, workerANodeId],
    [workerBTok, workerBAlias, workerBNodeId],
    [tempTok, tempAlias, tempNodeId],
  ] as const) {
    const res = await mcpCall(tok, "report_status", { alias, node_id: nodeId, resume_id: `sdk-${nodeId}`, status: "idle", network_id: netA });
    expect(res.ok).toBe(true);
  }
}, 30_000);

afterAll(() => {
  try { hub?.stop(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#6913 default commander config & send_task write_scopes conflict guard", () => {
  test("1. GET/PUT /api/networks/:id/commander auth, no-store, resolve priority, node & network cleanup", async () => {
    const { db } = await import("./db.js");
    const { deleteNetwork, register } = await import("./auth.js");
    const { createAgentTeam, updateAgentTeam } = await import("./agent-teams.js");
    const { resolveNetworkCommander } = await import("./command-config.js");

    const path = `/api/networks/${netA}/commander`;
    // Unconfigured fail-closed
    expect(resolveNetworkCommander(netA)).toEqual({ ok: false, status: 409, error: "commander_not_configured" });

    const initial = await reqJson("GET", path, memberTok);
    expect(initial.status).toBe(200);
    expect(initial.cacheControl).toBe("private, no-store");
    expect(initial.json).toMatchObject({ ok: true, network_id: netA, default_commander_node_id: null, commander: null });

    // Auth boundaries: unauth 401, outsider 403, member PUT 403, node PUT 403, invalid node 404, bad method 405
    expect((await reqJson("GET", path, null)).status).toBe(401);
    expect((await reqJson("GET", path, outsiderTok)).status).toBe(403);
    expect((await reqJson("PUT", path, outsiderTok, { default_commander_node_id: cmdNodeId })).status).toBe(403);
    expect((await reqJson("PUT", path, memberTok, { default_commander_node_id: cmdNodeId })).status).toBe(403);
    expect((await reqJson("PUT", path, cmdNodeTok, { default_commander_node_id: cmdNodeId })).status).toBe(403);
    expect((await reqJson("PUT", path, ownerTok, { default_commander_node_id: "n_missing" })).status).toBe(404);
    expect((await reqJson("POST", path, ownerTok, {})).status).toBe(405);

    // Owner/Admin PUT & member/node GET
    const setRes = await reqJson("PUT", path, adminTok, { default_commander_node_id: cmdNodeId });
    expect(setRes.status).toBe(200);
    expect(setRes.cacheControl).toBe("private, no-store");
    expect(setRes.json).toMatchObject({
      ok: true, network_id: netA, default_commander_node_id: cmdNodeId,
      commander: { node_id: cmdNodeId, alias: cmdAlias, status: "idle" },
    });
    expect((await reqJson("GET", path, cmdNodeTok)).json.default_commander_node_id).toBe(cmdNodeId);

    // resolveNetworkCommander priority: team lead > network default; restricted canUseNode -> 403
    const team = createAgentTeam(netA, ownerUserId, null, () => false, { name: `team-${sfx}` });
    expect(team.ok).toBe(true);
    const teamId = (team as any).team.id as string;
    expect(updateAgentTeam(netA, teamId, null, () => false, { lead_node_id: workerANodeId }).ok).toBe(true);
    expect(resolveNetworkCommander(netA, { teamId })).toMatchObject({ ok: true, source: "team_lead", node_id: workerANodeId, alias: workerAAlias });
    expect(resolveNetworkCommander(netA, { teamId: "team_unknown" })).toMatchObject({ ok: true, source: "network_default", node_id: cmdNodeId, alias: cmdAlias });
    expect(resolveNetworkCommander(netA, { canUseNode: () => false })).toEqual({ ok: false, status: 403, error: "commander_not_granted" });

    // Clear with null -> 409 on resolve
    const cleared = await reqJson("PUT", path, ownerTok, { default_commander_node_id: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json.default_commander_node_id).toBeNull();
    expect(resolveNetworkCommander(netA)).toEqual({ ok: false, status: 409, error: "commander_not_configured" });

    // Deleting target node cleans up network_command_config
    expect((await reqJson("PUT", path, ownerTok, { default_commander_node_id: tempNodeId })).status).toBe(200);
    expect((await reqJson("DELETE", `/api/nodes/${tempNodeId}`, ownerTok)).status).toBe(200);
    expect((await reqJson("GET", path, ownerTok)).json.default_commander_node_id).toBeNull();

    // Deleting network cleans up network_command_config row
    const iso = register(`cc_iso_${sfx}`, "CmdCfg-5!");
    const isoNet = iso.network_id!;
    db.run("INSERT INTO network_command_config (network_id, default_commander_node_id, updated_by) VALUES (?1, 'n_x', ?2)", [isoNet, iso.user!.user_id]);
    expect(deleteNetwork(iso.user!.user_id, isoNet).ok).toBe(true);
    expect(db.get("SELECT 1 AS x FROM network_command_config WHERE network_id = ?1", isoNet)).toBeFalsy();
  });

  test("2. send_task write_scopes normalization, traversal block, active sibling conflict & PG SQL compat", async () => {
    const { db } = await import("./db.js");
    const { sqliteToPostgres } = await import("./db-adapter.js");
    const { COMMAND_CONFIG_SQL, normalizeWriteScope } = await import("./command-config.js");

    // Path normalization & traversal guards
    expect(normalizeWriteScope("./server/src//task-tree.ts")).toBe("server/src/task-tree.ts");
    expect(normalizeWriteScope("server\\src\\server.ts/")).toBe("server/src/server.ts");
    for (const bad of ["", "../etc/passwd", "server/../secret.ts", "/etc/passwd", "\\abs\\path", "~/ssh", "C:/win", "a\x00b"]) {
      expect(normalizeWriteScope(bad)).toBeNull();
    }

    // tools/list send_task schema stays untouched (no write_scopes top-level bloat)
    const listed = await reqJson("POST", "/mcp", cmdNodeTok, { jsonrpc: "2.0", id: 9, method: "tools/list", params: {} });
    const sendTool = listed.json.result.tools.find((t: any) => t.name === "send_task");
    expect(sendTool.inputSchema.properties.write_scopes).toBeUndefined();

    // Create a root task assigned to commander node
    const rootRes = await reqJson("POST", "/api/task", ownerTok, {
      alias: cmdAlias, network_id: netA, task: "总控协调任务",
      meta: { source: "dashboard-chat", client_request_id: "dreq_69130000000000000000000000000001" },
    });
    expect(rootRes.status).toBe(200);
    const parentId = rootRes.json.task_id as string;

    // Traversal write_scopes rejected
    const badScopeRes = await mcpCall(cmdNodeTok, "send_task", {
      alias: workerAAlias, task: "非法路径", parent_task_id: parentId, meta: { write_scopes: ["../secret.env"] },
    });
    expect(badScopeRes).toMatchObject({ ok: false, error: "invalid_write_scopes" });

    // Child 1 on workerA claims server/src/voice
    const c1 = await mcpCall(cmdNodeTok, "send_task", {
      alias: workerAAlias, task: "改 voice 模块", parent_task_id: parentId, meta: { write_scopes: ["./server/src/voice/"] },
    });
    expect(c1.ok).toBe(true);
    const c1Id = (c1.task_id ?? c1.message_id) as string;
    expect(c1Id).toBeTruthy();

    // Child 2 on workerB overlapping prefix -> write_scope_conflict
    const c2 = await mcpCall(cmdNodeTok, "send_task", {
      alias: workerBAlias, task: "改 voice 子文件", parent_task_id: parentId, meta: { write_scopes: ["server/src/voice/control.ts"] },
    });
    expect(c2).toMatchObject({
      ok: false, error: "write_scope_conflict", conflicting_task_id: c1Id, conflicting_alias: workerAAlias,
      overlapping_scopes: ["server/src/voice/control.ts"],
    });

    // Non-overlapping sibling prefix (voice-other.ts != voice/*) -> allowed
    const c3 = await mcpCall(cmdNodeTok, "send_task", {
      alias: workerBAlias, task: "改其他文件", parent_task_id: parentId, meta: { write_scopes: ["server/src/voice-other.ts"] },
    });
    expect(c3.ok).toBe(true);

    // Same worker (workerA) or legacy task without write_scopes -> allowed
    const cSame = await mcpCall(cmdNodeTok, "send_task", {
      alias: workerAAlias, task: "同节点补充", parent_task_id: parentId, meta: { write_scopes: ["server/src/voice/control.ts"] },
    });
    expect(cSame.ok).toBe(true);
    const cLegacy = await mcpCall(cmdNodeTok, "send_task", {
      alias: workerBAlias, task: "旧节点不带范围", parent_task_id: parentId,
    });
    expect(cLegacy.ok).toBe(true);

    // Once workerA tasks become terminal (replied), workerB can safely claim server/src/voice/control.ts
    const cSameId = (cSame.task_id ?? cSame.message_id) as string;
    db.run("UPDATE tasks SET status='replied', completed_at=datetime('now') WHERE task_id IN (?1, ?2)", [c1Id, cSameId]);
    const cAfterDone = await mcpCall(cmdNodeTok, "send_task", {
      alias: workerBAlias, task: "串行接力改 voice", parent_task_id: parentId, meta: { write_scopes: ["server/src/voice/control.ts"] },
    });
    expect(cAfterDone.ok).toBe(true);

    // PostgreSQL SQL translation compatibility for every COMMAND_CONFIG_SQL statement
    for (const [name, sql] of Object.entries(COMMAND_CONFIG_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, `${name} translated`).toBeGreaterThan(0);
      expect(pg, `${name} no raw ?N`).not.toMatch(/\?\d+/);
      expect(pg, `${name} no SQLite-only fn`).not.toMatch(/\b(julianday|json_extract|datetime)\s*\(/i);
    }
    expect(sqliteToPostgres(COMMAND_CONFIG_SQL.upsert)).toContain("ON CONFLICT(network_id) DO UPDATE SET");
  });
});
