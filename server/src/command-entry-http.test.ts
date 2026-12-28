import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "command-entry-"));
process.env.COMMHUB_DB = join(root, "test.db");
process.env.COMMHUB_UPLOADS_DIR = join(root, "uploads");

let hub: ReturnType<typeof Bun.serve>;
let base = "";
let net1 = "";
let net2 = "";
let ownerToken1 = "";
let ownerToken2 = "";
let memberUnrestrictedToken = "";
let memberRestrictedToken = "";
let memberRestrictedUserId = "";
let outsiderToken = "";
let commanderAToken = "";
let commanderBToken = "";

const cmdAAlias = "cmd-alpha";
const cmdANodeId = "n_cmd_alpha";
const cmdBAlias = "cmd-beta";
const cmdBNodeId = "n_cmd_beta";
const team1Id = "team_cmd_01";

async function reqJson(token: string, method: string, path: string, body?: object) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, headers: res.headers, data: (await res.json()) as any };
}

async function callMcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 100000), method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  const payload = JSON.parse(dataLine ? dataLine.slice(6) : text);
  return JSON.parse(payload.result.content[0].text);
}

beforeAll(async () => {
  const { register, login, addNetworkMember, createNetworkTokenForNode } = await import("./auth.js");
  const { db } = await import("./db.js");

  register("cmd_bootstrap_admin", "CmdEntry-Admin-1!");
  const owner = register("cmd_owner", "CmdEntry-Owner-1!");
  ownerToken1 = owner.token!;
  net1 = owner.network_id!;
  ownerToken2 = login("cmd_owner", "CmdEntry-Owner-1!").token!;

  const member2 = register("cmd_member_open", "CmdEntry-Mem-2!");
  memberUnrestrictedToken = member2.token!;
  addNetworkMember(net1, member2.user!.user_id, "member", owner.user!.user_id, { agentAccess: "all" });

  const memberR = register("cmd_member_restricted", "CmdEntry-Mem-3!");
  memberRestrictedToken = memberR.token!;
  memberRestrictedUserId = memberR.user!.user_id;
  addNetworkMember(net1, memberRestrictedUserId, "member", owner.user!.user_id, { agentAccess: "granted" });

  const outsider = register("cmd_outsider", "CmdEntry-Out-4!");
  outsiderToken = outsider.token!;
  net2 = outsider.network_id!;

  commanderAToken = createNetworkTokenForNode(owner.user!.user_id, net1, cmdAAlias, cmdANodeId).token!;
  commanderBToken = createNetworkTokenForNode(owner.user!.user_id, net1, cmdBAlias, cmdBNodeId).token!;

  const { bootServer } = await import("./server.js");
  hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${hub.port}`;

  for (const [tok, alias, nodeId] of [
    [commanderAToken, cmdAAlias, cmdANodeId],
    [commanderBToken, cmdBAlias, cmdBNodeId],
  ] as const) {
    const r = await callMcp(tok, "report_status", { alias, node_id: nodeId, resume_id: `sdk-${nodeId}`, status: "idle", network_id: net1 });
    expect(r.ok).toBe(true);
  }

  db.run(
    `INSERT INTO network_agent_teams (team_id, network_id, name, lead_node_id, created_at, updated_at)
     VALUES (?1, ?2, 'Core Team', ?3, datetime('now'), datetime('now'))`,
    [team1Id, net1, cmdBNodeId],
  );
}, 30000);

afterAll(() => {
  hub?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("command-safety pure classifier & 120s token store", () => {
  test("detects all 5 high-risk classes without false positives on ordinary queries/dev commands", async () => {
    const { detectHighRiskCommand } = await import("./command-safety.js");
    expect(detectHighRiskCommand("帮我发 npm 新包 commhub-server@0.9.22").reasons.map((r) => r.category)).toContain("npm_publish");
    expect(detectHighRiskCommand("请切生产环境并重启生产 Hub").reasons.map((r) => r.category)).toContain("production_change");
    expect(detectHighRiskCommand("删除节点 n_old 并全量升级所有节点").reasons.map((r) => r.category)).toContain("node_destructive_or_mass_upgrade");
    expect(detectHighRiskCommand("执行 DROP TABLE tasks 并强推 main").reasons.map((r) => r.category)).toContain("destructive_db_or_git");
    expect(detectHighRiskCommand("更换密钥 S2AGI_GITHUB_PAT 并开启外部付费调用").reasons.map((r) => r.category)).toContain("billing_or_secret_mutation");

    for (const safe of [
      "查一下 ANet 看板所有 doing 任务的进度",
      "让通信鸽2号和通信牛并行排查 PR #4662 单测并汇总结论",
      "查一下生产 Hub 的健康状态和在线节点数",
      "把 PR 合入 main 前跑完本地 typecheck",
    ]) {
      expect(detectHighRiskCommand(safe).high_risk).toBe(false);
    }
  });

  test("120s one-time confirmation token enforces TTL expiry, single-use, and full 5-tuple binding", async () => {
    const { createCommandConfirmationStore, hashCommandText, COMMAND_CONFIRM_TTL_MS } = await import("./command-safety.js");
    const store = createCommandConfirmationStore(COMMAND_CONFIRM_TTL_MS);
    const t0 = 1_700_000_000_000;
    const binding = {
      userId: "u1",
      tokenId: "t1",
      networkId: "n1",
      commanderNodeId: "node1",
      textSha256: hashCommandText("npm publish"),
    };
    const issued = store.issue(binding, t0);
    expect(issued.ttl_seconds).toBe(120);
    expect(store.consume(issued.confirm_token, { ...binding, userId: "u2" }, t0 + 1000)).toEqual({ ok: false, reason: "binding_mismatch" });
    expect(store.consume(issued.confirm_token, { ...binding, tokenId: "t2" }, t0 + 1000)).toEqual({ ok: false, reason: "binding_mismatch" });
    expect(store.consume(issued.confirm_token, { ...binding, networkId: "n2" }, t0 + 1000)).toEqual({ ok: false, reason: "binding_mismatch" });
    expect(store.consume(issued.confirm_token, { ...binding, commanderNodeId: "node2" }, t0 + 1000)).toEqual({ ok: false, reason: "binding_mismatch" });
    expect(store.consume(issued.confirm_token, { ...binding, textSha256: hashCommandText("npm publish --dry-run") }, t0 + 1000)).toEqual({ ok: false, reason: "binding_mismatch" });
    expect(store.consume(issued.confirm_token, binding, t0 + COMMAND_CONFIRM_TTL_MS - 1)).toEqual({ ok: true });
    expect(store.consume(issued.confirm_token, binding, t0 + COMMAND_CONFIRM_TTL_MS - 1)).toEqual({ ok: false, reason: "not_found_or_used" });

    const expiring = store.issue(binding, t0);
    expect(store.consume(expiring.confirm_token, binding, t0 + COMMAND_CONFIRM_TTL_MS)).toEqual({ ok: false, reason: "expired" });
  });

  test("COMMAND_ENTRY_SQL is PostgreSQL dual-stack compatible via sqliteToPostgres", async () => {
    const { COMMAND_ENTRY_SQL } = await import("./command-entry.js");
    const { sqliteToPostgres } = await import("./db-adapter.js");
    for (const [name, sql] of Object.entries(COMMAND_ENTRY_SQL)) {
      const pg = sqliteToPostgres(sql);
      expect(pg.length, name).toBeGreaterThan(0);
      expect(pg, name).not.toContain("datetime(");
    }
  });
});

describe("POST /api/command end-to-end", () => {
  test("fails closed 409 when commander unconfigured, then enforces auth/network/grant isolation", async () => {
    const { db } = await import("./db.js");
    const { replaceAgentGrants } = await import("./agent-access.js");

    const uncfg = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text: "查一下节点状态",
      client_request_id: "dreq_69190000000000000000000000000001",
    });
    expect(uncfg.status).toBe(409);
    expect(uncfg.data.error).toBe("commander_not_configured");
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE content = ?1", "查一下节点状态")?.n).toBe(0);

    // Configure default commander = cmd-alpha
    const putCfg = await reqJson(ownerToken1, "PUT", `/api/networks/${net1}/commander`, { default_commander_node_id: cmdANodeId });
    expect(putCfg.status).toBe(200);

    // Node token forbidden (403)
    const asNode = await reqJson(commanderAToken, "POST", "/api/command", {
      network_id: net1,
      text: "节点冒充人类",
      client_request_id: "dreq_69190000000000000000000000000002",
    });
    expect(asNode.status).toBe(403);
    expect(asNode.data.error).toBe("user_token_required");

    // Cross-network outsider forbidden (403)
    const asOutsider = await reqJson(outsiderToken, "POST", "/api/command", {
      network_id: net1,
      text: "跨网探测",
      client_request_id: "dreq_69190000000000000000000000000003",
    });
    expect(asOutsider.status).toBe(403);

    // Restricted member without grant -> 403 commander_not_granted
    const noGrant = await reqJson(memberRestrictedToken, "POST", "/api/command", {
      network_id: net1,
      text: "受限成员无授权测试",
      client_request_id: "dreq_69190000000000000000000000000004",
    });
    expect(noGrant.status).toBe(403);
    expect(noGrant.data.error).toBe("commander_not_granted");

    // Read-only grant still cannot message commander -> 403
    expect(replaceAgentGrants({
      networkId: net1, userId: memberRestrictedUserId, actorUserId: "cmd_owner",
      grants: [{ node_id: cmdANodeId, can_message: false }],
    }).ok).toBe(true);
    const readOnly = await reqJson(memberRestrictedToken, "POST", "/api/command", {
      network_id: net1,
      text: "受限成员只读授权测试",
      client_request_id: "dreq_69190000000000000000000000000005",
    });
    expect(readOnly.status).toBe(403);
    expect(readOnly.data.error).toBe("commander_not_granted");

    // With can_message grant -> 200
    expect(replaceAgentGrants({
      networkId: net1, userId: memberRestrictedUserId, actorUserId: "cmd_owner",
      grants: [{ node_id: cmdANodeId, can_message: true }],
    }).ok).toBe(true);
    const granted = await reqJson(memberRestrictedToken, "POST", "/api/command", {
      network_id: net1,
      text: "受限成员授权后查进度",
      client_request_id: "dreq_69190000000000000000000000000006",
    });
    expect(granted.status).toBe(200);
    expect(granted.data.ok).toBe(true);
    expect(granted.data.commander.node_id).toBe(cmdANodeId);
  });

  test("dispatches cleanly with idempotency, team scope routing, pure DB text, and get_inbox orchestration projection", async () => {
    const { db } = await import("./db.js");
    const { COMMAND_ORCHESTRATE_BLOCK, COMMAND_ORCHESTRATE_HEADER } = await import("./command-entry.js");

    // Clear previous inbox items on cmd-alpha and seed a high-priority scheduler task
    db.run("UPDATE inbox SET acked = 1 WHERE session_name = ?1", [cmdAAlias]);
    const schedHighId = "sched_high_6919";
    db.run(
      `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, from_session, requires_response, network_id, meta_json, created_at)
       VALUES (?1, ?1, ?2, ?3, 'task', 'high', '定时巡检任务', 'scheduler', 'reply', ?4, NULL, '2026-01-01 00:00:01')`,
      [schedHighId, cmdAAlias, cmdANodeId, net1],
    );

    const text = "梳理今天所有 P0 需求卡进度并给出阻塞清单";
    const reqId = "dreq_69190000000000000000000000000010";
    const first = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text,
      client_request_id: reqId,
      source: "dashboard-command",
    });
    expect(first.status).toBe(200);
    expect(first.data.ok).toBe(true);
    expect(first.data.command_mode).toBe("orchestrate_v1");
    expect(first.data.commander).toMatchObject({ node_id: cmdANodeId, alias: cmdAAlias, source: "network_default" });
    const taskId = first.data.task_id as string;

    // Idempotent replay
    const replay = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text,
      client_request_id: reqId,
      source: "dashboard-command",
    });
    expect(replay.status).toBe(200);
    expect(replay.data.task_id).toBe(taskId);
    expect(replay.data.idempotent_replay).toBe(true);

    // Payload mismatch on same client_request_id -> 409
    const conflict = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text: "完全不同的指令",
      client_request_id: reqId,
      source: "dashboard-command",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.data.error).toBe("idempotency_conflict");

    // Team scope routes to team lead (cmd-beta)
    const teamCmd = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text: "团队专项巡检",
      client_request_id: "dreq_69190000000000000000000000000011",
      scope: { team_id: team1Id },
    });
    expect(teamCmd.status).toBe(200);
    expect(teamCmd.data.commander).toMatchObject({ node_id: cmdBNodeId, alias: cmdBAlias, source: "team_lead" });

    // Spoofed command_mode via /api/task must be stripped and NOT receive orchestration context
    const spoofed = await reqJson(ownerToken1, "POST", "/api/task", {
      alias: cmdAAlias,
      network_id: net1,
      task: "伪造总控标记",
      meta: { source: "dashboard-chat", client_request_id: "dreq_69190000000000000000000000000012", command_mode: "orchestrate_v1" },
    });
    expect(spoofed.status).toBe(200);
    const spoofedId = spoofed.data.task_id as string;

    // DB rows & REST /api/tasks/:id stay 100% pure user text (no header pollution)
    const dbTask = db.get<{ content: string; priority: string }>("SELECT content, priority FROM tasks WHERE task_id = ?1", taskId);
    const dbInbox = db.get<{ content: string }>("SELECT content FROM inbox WHERE id = ?1", taskId);
    expect(dbTask).toEqual({ content: text, priority: "high" });
    expect(dbInbox?.content).toBe(text);
    const detail = await reqJson(ownerToken1, "GET", `/api/tasks/${taskId}`);
    expect(detail.status).toBe(200);
    expect(detail.data.task.content).toBe(text);
    expect(detail.data.task.content).not.toContain(COMMAND_ORCHESTRATE_HEADER);

    // get_inbox (human_first, plain, message_id) injects [总控调度上下文] and prioritizes ahead of scheduler high
    const humanInbox = await callMcp(commanderAToken, "get_inbox", { alias: cmdAAlias, limit: 10, human_first: true });
    expect(humanInbox.ok).toBe(true);
    expect(humanInbox.messages[0].id).toBe(taskId);
    expect(humanInbox.messages[0].content).toBe(`${COMMAND_ORCHESTRATE_BLOCK}\n\n${text}`);
    expect(humanInbox.messages[0].meta?.command_mode).toBe("orchestrate_v1");
    expect(humanInbox.messages.map((m: any) => m.id).indexOf(taskId))
      .toBeLessThan(humanInbox.messages.map((m: any) => m.id).indexOf(schedHighId));
    const spoofedRow = humanInbox.messages.find((m: any) => m.id === spoofedId);
    expect(spoofedRow?.meta?.command_mode).toBeUndefined();
    expect(spoofedRow?.content).toBe("伪造总控标记");

    const directInbox = await callMcp(commanderAToken, "get_inbox", { alias: cmdAAlias, message_id: taskId });
    expect(directInbox.messages[0].content).toBe(`${COMMAND_ORCHESTRATE_BLOCK}\n\n${text}`);

    // report_status echoing projected inbox text strips the header cleanly
    const rep = await callMcp(commanderAToken, "report_status", {
      alias: cmdAAlias,
      node_id: cmdANodeId,
      resume_id: `sdk-${cmdANodeId}`,
      status: "working",
      task: `${COMMAND_ORCHESTRATE_BLOCK}\n\n${text}`,
      network_id: net1,
    });
    expect(rep.ok).toBe(true);
    const sess = db.get<{ task: string }>("SELECT task FROM sessions WHERE alias = ?1 AND network_id = ?2", cmdAAlias, net1);
    expect(sess?.task).not.toContain(COMMAND_ORCHESTRATE_HEADER);
    expect(sess?.task).toContain("梳理今天所有 P0 需求卡进度");
  });

  test("high-risk command returns 428 without DB write and enforces one-time token binding (anti-tamper/cross-user/cross-token/anti-replay)", async () => {
    const { db } = await import("./db.js");
    const dangerousText = "请立即发 npm 新版本 commhub-server@0.9.22 并切生产 Hub";
    const reqId1 = "dreq_69190000000000000000000000000020";

    // 1. Missing confirm_token -> 428 + zero DB writes
    const gate = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text: dangerousText,
      client_request_id: reqId1,
    });
    expect(gate.status).toBe(428);
    expect(gate.headers.get("cache-control")).toBe("private, no-store");
    expect(gate.data.ok).toBe(false);
    expect(gate.data.error).toBe("confirmation_required");
    expect(gate.data.ttl_seconds).toBe(120);
    expect(String(gate.data.confirm_token)).toMatch(/^cmdc_[a-f0-9]{48}$/);
    expect(gate.data.risk_reasons.map((r: any) => r.category)).toEqual(expect.arrayContaining(["npm_publish", "production_change"]));
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE content = ?1", dangerousText)?.n).toBe(0);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM inbox WHERE content = ?1", dangerousText)?.n).toBe(0);

    const token1 = gate.data.confirm_token as string;

    // 2. Tampered text -> 428 binding_mismatch + zero DB writes
    const tampered = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text: `${dangerousText} 且删除节点`,
      client_request_id: reqId1,
      confirm_token: token1,
    });
    expect(tampered.status).toBe(428);
    expect(tampered.data.reason).toBe("binding_mismatch");

    // 3. Cross-user (another member in same network) -> 428 binding_mismatch
    const crossUser = await reqJson(memberUnrestrictedToken, "POST", "/api/command", {
      network_id: net1,
      text: dangerousText,
      client_request_id: "dreq_69190000000000000000000000000021",
      confirm_token: token1,
    });
    expect(crossUser.status).toBe(428);
    expect(crossUser.data.reason).toBe("binding_mismatch");

    // 4. Same user, different utok_ (tokenId binding) -> 428 binding_mismatch
    const crossToken = await reqJson(ownerToken2, "POST", "/api/command", {
      network_id: net1,
      text: dangerousText,
      client_request_id: reqId1,
      confirm_token: token1,
    });
    expect(crossToken.status).toBe(428);
    expect(crossToken.data.reason).toBe("binding_mismatch");

    // 5. Different commander (team_1 -> cmd-beta) -> 428 binding_mismatch
    const crossCommander = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text: dangerousText,
      client_request_id: reqId1,
      scope: { team_id: team1Id },
      confirm_token: token1,
    });
    expect(crossCommander.status).toBe(428);
    expect(crossCommander.data.reason).toBe("binding_mismatch");

    // Still zero DB writes after all rejected attempts
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE content LIKE ?1", "请立即发 npm 新版本%")?.n).toBe(0);

    // 6. Exact valid binding -> 200 and writes exactly 1 row
    const confirmed = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text: dangerousText,
      client_request_id: reqId1,
      confirm_token: token1,
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.data.ok).toBe(true);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE content = ?1", dangerousText)?.n).toBe(1);

    // 7. Token replay on a NEW client_request_id -> 428 not_found_or_used + still 1 row
    const replayedToken = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text: dangerousText,
      client_request_id: "dreq_69190000000000000000000000000022",
      confirm_token: token1,
    });
    expect(replayedToken.status).toBe(428);
    expect(replayedToken.data.reason).toBe("not_found_or_used");
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE content = ?1", dangerousText)?.n).toBe(1);

    // 8. Network retry with SAME client_request_id + SAME payload -> 200 idempotent_replay
    const idempotentRetry = await reqJson(ownerToken1, "POST", "/api/command", {
      network_id: net1,
      text: dangerousText,
      client_request_id: reqId1,
      confirm_token: token1,
    });
    expect(idempotentRetry.status).toBe(200);
    expect(idempotentRetry.data.task_id).toBe(confirmed.data.task_id);
    expect(idempotentRetry.data.idempotent_replay).toBe(true);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE content = ?1", dangerousText)?.n).toBe(1);
  });
});
