// #5401 — HTTP integration tests for MCP tool-level rejection structured logs
// and HTTP 401 auth-layer rejection structured logs.
//
// Verifies against a real `bootServer` instance:
//   1. MCP `tools/call` `from_session_identity_mismatch` -> `MCP_TOOL_REJECTED` with `branch=identity`, masked `token_id`, zero raw token/task body leak;
//   2. MCP `tools/call` unknown tool -> `MCP_TOOL_REJECTED` with `branch=tool_missing` & `error=tool_not_found`;
//   3. MCP `tools/call` audience refusal (node -> `projects_create`, user -> `report_status`) -> `MCP_TOOL_REJECTED` with `branch=audience`;
//   4. MCP `tools/call` policy refusal (restricted member `agent_not_granted`) -> `MCP_TOOL_REJECTED` with `branch=policy`;
//   5. Successful MCP `tools/call` logs ZERO `MCP_TOOL_REJECTED` lines;
//   6. HTTP 401 auth layer on `/mcp` and `/api/*` (missing token, invalid bearer token, query `?token=...`, `tokenRejection` `not_network_member` & `node_owner_restricted`) -> `AUTH_REJECTED` with `branch=auth`, `reason`, masked `token_id`, zero raw token leak, and unchanged 401 JSON body.

import "./require-explicit-test-db.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createNetworkTokenForNode, register } from "./auth.js";
import { db } from "./db.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-mcp-reject-log-"));
let BASE = "";
let hub: any = null;
const PW = "McpRejectLogPassw0rd!x";
let NET = "";
let ownerToken = "";
let ownerTokenId = "";
let nodeToken = "";
let nodeTokenId = "";
let restrictedUserToken = "";
let restrictedNodeToken = "";
let restrictedNodeTokenId = "";
let removedMemberNodeToken = "";
let removedMemberNodeTokenId = "";

const NODE_A = { alias: "mcp-rej-node-a", id: "node_mcprej_a" };
const NODE_B = { alias: "mcp-rej-node-b", id: "node_mcprej_b" };
const SECRET_TASK_BODY = "TOP-SECRET-MCP-PAYLOAD-5401";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": "2025-03-26",
};

async function captureLogs<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const value = await fn();
    return { value, lines };
  } finally {
    console.log = orig;
  }
}

async function callMcpTool(token: string | null, name: string, args: Record<string, unknown>, extraUrl = "") {
  return captureLogs(async () => {
    const headers: Record<string, string> = { ...MCP_HEADERS };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${BASE}/mcp${extraUrl}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const raw = await res.text();
    let json: any = raw;
    const dataLine = raw.split("\n").filter(l => l.startsWith("data:")).at(-1);
    try { json = dataLine ? JSON.parse(dataLine.slice(5)) : JSON.parse(raw); } catch {}
    return { status: res.status, json };
  });
}

function assertZeroLeak(lines: string[], forbidden: string[]) {
  for (const line of lines) {
    for (const secret of forbidden) {
      if (secret) expect(line).not.toContain(secret);
    }
  }
}

beforeAll(async () => {
  process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
  process.env.HOST = "127.0.0.1";

  const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
  const owner = register(`mcprej_owner_${suffix}`, PW, undefined, "Owner");
  expect(owner.ok).toBe(true);
  ownerToken = owner.token!;
  ownerTokenId = owner.token_id!;
  NET = owner.network_id!;
  db.run("UPDATE users SET role = 'admin' WHERE user_id = ?1", [owner.user!.user_id]);

  for (const n of [NODE_A, NODE_B]) {
    db.run(
      `INSERT INTO nodes (node_id, node_name, alias, network_id, owner_user_id, updated_at)
       VALUES (?1, ?2, ?2, ?3, ?4, datetime('now'))`,
      [n.id, n.alias, NET, owner.user!.user_id],
    );
    db.run(
      `INSERT INTO sessions (resume_id, alias, node_id, status, network_id, updated_at, last_seen_at)
       VALUES (?1, ?2, ?3, 'idle', ?4, datetime('now'), datetime('now'))`,
      [`resume_${n.id}`, n.alias, n.id, NET],
    );
  }

  const nt = createNetworkTokenForNode(owner.user!.user_id, NET, NODE_A.alias, NODE_A.id);
  expect(nt.ok).toBe(true);
  nodeToken = nt.token!;
  nodeTokenId = nt.token_id!;

  // Boot Hub
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;

  // Restricted member in NET (agent_access='granted', zero grants)
  const rMember = register(`mcprej_restricted_${suffix}`, PW, undefined, "Restricted");
  expect(rMember.ok).toBe(true);
  restrictedUserToken = rMember.token!;
  db.run(
    "INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'member', 'all')",
    [NET, rMember.user!.user_id],
  );
  const rNt = createNetworkTokenForNode(rMember.user!.user_id, NET, "mcprej-restricted-node");
  expect(rNt.ok).toBe(true);
  restrictedNodeToken = rNt.token!;
  restrictedNodeTokenId = rNt.token_id!;
  // Switch member to restricted after issuing ntok -> triggers tokenRejection('node_owner_restricted')
  db.run(
    "UPDATE network_members SET agent_access = 'granted' WHERE network_id = ?1 AND user_id = ?2",
    [NET, rMember.user!.user_id],
  );

  // Removed member whose legacy ntok_ remains in api_tokens -> triggers tokenRejection('not_network_member')
  const goneMember = register(`mcprej_removed_${suffix}`, PW, undefined, "Removed");
  expect(goneMember.ok).toBe(true);
  db.run(
    "INSERT INTO network_members (network_id, user_id, role, agent_access) VALUES (?1, ?2, 'member', 'all')",
    [NET, goneMember.user!.user_id],
  );
  const gNt = createNetworkTokenForNode(goneMember.user!.user_id, NET, "mcprej-removed-node");
  expect(gNt.ok).toBe(true);
  removedMemberNodeToken = gNt.token!;
  removedMemberNodeTokenId = gNt.token_id!;
  db.run("DELETE FROM network_members WHERE network_id = ?1 AND user_id = ?2", [NET, goneMember.user!.user_id]);
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("#5401 MCP tools/call rejection structured logs", () => {
  test("from_session_identity_mismatch logs one structured line with branch=identity and zero secrets", async () => {
    const { value, lines } = await callMcpTool(nodeToken, "send_task", {
      alias: NODE_B.alias,
      task: SECRET_TASK_BODY,
      from_session: "impersonated-other-node",
    });
    expect(value.status).toBe(200);
    const payload = JSON.parse(value.json.result.content[0].text);
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe("from_session_identity_mismatch");

    const mcpLines = lines.filter(l => l.includes("MCP_TOOL_REJECTED"));
    expect(mcpLines.length).toBe(1);
    expect(mcpLines[0]).toMatch(/^\[\d\d:\d\d:\d\d\] MCP_TOOL_REJECTED time=\d{4}-\d{2}-\d{2}T/);
    expect(mcpLines[0]).toContain("tool=send_task");
    expect(mcpLines[0]).toContain("branch=identity");
    expect(mcpLines[0]).toContain("error=from_session_identity_mismatch");
    expect(mcpLines[0]).toContain(`alias=${NODE_A.alias}`);
    expect(mcpLines[0]).toContain(`target=${NODE_B.alias}`);
    expect(mcpLines[0]).toContain(`net=${NET}`);
    expect(mcpLines[0]).toMatch(/token_id=tok_[A-Za-z0-9]{3}\*\*\*[A-Za-z0-9]{2}/);
    assertZeroLeak(mcpLines, [nodeToken, nodeTokenId, SECRET_TASK_BODY]);
  });

  test("unknown MCP tool logs one structured line with branch=tool_missing and error=tool_not_found", async () => {
    const { value, lines } = await callMcpTool(nodeToken, "nonexistent_tool_5401", { alias: NODE_B.alias });
    expect(value.status).toBe(200);
    expect(value.json.result.isError).toBe(true);

    const mcpLines = lines.filter(l => l.includes("MCP_TOOL_REJECTED"));
    expect(mcpLines.length).toBe(1);
    expect(mcpLines[0]).toContain("tool=nonexistent_tool_5401");
    expect(mcpLines[0]).toContain("branch=tool_missing");
    expect(mcpLines[0]).toContain("error=tool_not_found");
    assertZeroLeak(mcpLines, [nodeToken, nodeTokenId]);
  });

  test("audience mismatch (node calling user tool / user calling node tool) logs branch=audience without changing response", async () => {
    const nodeCallsUserTool = await callMcpTool(nodeToken, "projects_create", { network_id: NET, name: "p1" });
    expect(nodeCallsUserTool.value.status).toBe(200);
    const p1 = JSON.parse(nodeCallsUserTool.value.json.result.content[0].text);
    expect(p1.ok).toBe(false);
    expect(p1.error).toBe("user_token_required");
    const l1 = nodeCallsUserTool.lines.filter(l => l.includes("MCP_TOOL_REJECTED"));
    expect(l1.length).toBe(1);
    expect(l1[0]).toContain("tool=projects_create");
    expect(l1[0]).toContain("branch=audience");
    expect(l1[0]).toContain("error=user_token_required");
    assertZeroLeak(l1, [nodeToken, nodeTokenId]);

    const userCallsNodeTool = await callMcpTool(ownerToken, "org_whoami", {});
    expect(userCallsNodeTool.value.status).toBe(200);
    const p2 = JSON.parse(userCallsNodeTool.value.json.result.content[0].text);
    expect(p2.ok).toBe(false);
    expect(p2.error).toBe("network_token_required");
    const l2 = userCallsNodeTool.lines.filter(l => l.includes("MCP_TOOL_REJECTED"));
    expect(l2.length).toBe(1);
    expect(l2[0]).toContain("tool=org_whoami");
    expect(l2[0]).toContain("branch=audience");
    expect(l2[0]).toContain("error=network_token_required");
    assertZeroLeak(l2, [ownerToken, ownerTokenId]);
  });

  test("policy refusal (restricted member agent_not_granted) logs branch=policy and zero task body", async () => {
    const { value, lines } = await callMcpTool(restrictedUserToken, "send_task", {
      alias: NODE_B.alias,
      task: SECRET_TASK_BODY,
      network_id: NET,
    });
    expect(value.status).toBe(200);
    const payload = JSON.parse(value.json.result.content[0].text);
    expect(payload.ok).toBe(false);
    expect(payload.error).toBe("agent_not_granted");

    const mcpLines = lines.filter(l => l.includes("MCP_TOOL_REJECTED"));
    expect(mcpLines.length).toBe(1);
    expect(mcpLines[0]).toContain("tool=send_task");
    expect(mcpLines[0]).toContain("branch=policy");
    expect(mcpLines[0]).toContain("error=agent_not_granted");
    expect(mcpLines[0]).toContain(`target=${NODE_B.alias}`);
    assertZeroLeak(mcpLines, [restrictedUserToken, SECRET_TASK_BODY]);
  });

  test("successful MCP tool call emits zero MCP_TOOL_REJECTED lines", async () => {
    const { value, lines } = await callMcpTool(nodeToken, "send_task", {
      alias: NODE_B.alias,
      task: "hello-success-5401",
    });
    expect(value.status).toBe(200);
    const payload = JSON.parse(value.json.result.content[0].text);
    expect(payload.ok).not.toBe(false);
    expect(lines.filter(l => l.includes("MCP_TOOL_REJECTED")).length).toBe(0);
    expect(lines.filter(l => l.includes("AUTH_REJECTED")).length).toBe(0);
  });
});

describe("#5401 HTTP 401 auth-layer rejection structured logs", () => {
  test("missing token & unknown bearer token on /mcp and /api/* emit AUTH_REJECTED with zero secret leak", async () => {
    const missing = await callMcpTool(null, "send_task", { alias: NODE_B.alias, task: "hi" });
    expect(missing.value.status).toBe(401);
    expect(missing.value.json.error).toBe("unauthorized");
    const mLines = missing.lines.filter(l => l.includes("AUTH_REJECTED"));
    expect(mLines.length).toBe(1);
    expect(mLines[0]).toContain("status=401");
    expect(mLines[0]).toContain("branch=auth");
    expect(mLines[0]).toContain("reason=missing_token");
    expect(mLines[0]).toContain("method=POST");
    expect(mLines[0]).toContain("path=/mcp");
    expect(mLines[0]).toContain("token_hint=-");

    const bogusBearer = "ntok_BOGUS_SECRET_VALUE_5401_ABCDEF";
    const invalidBearer = await callMcpTool(bogusBearer, "send_task", { alias: NODE_B.alias, task: "hi" });
    expect(invalidBearer.value.status).toBe(401);
    const bLines = invalidBearer.lines.filter(l => l.includes("AUTH_REJECTED"));
    expect(bLines.length).toBe(1);
    expect(bLines[0]).toContain("reason=invalid_token");
    expect(bLines[0]).toContain("token_hint=ntok_***");
    assertZeroLeak(bLines, [bogusBearer, "BOGUS_SECRET_VALUE"]);

    const bogusQuery = "utok_QUERY_SECRET_VALUE_5401_XYZ";
    const query401 = await captureLogs(async () => {
      const res = await fetch(`${BASE}/api/tasks/task_999/stage?token=${bogusQuery}`, { method: "POST" });
      return { status: res.status, json: await res.json() };
    });
    expect(query401.value.status).toBe(401);
    const qLines = query401.lines.filter(l => l.includes("AUTH_REJECTED"));
    expect(qLines.length).toBe(1);
    expect(qLines[0]).toContain("path=/api/tasks/:id/stage");
    expect(qLines[0]).not.toContain("?");
    assertZeroLeak(qLines, [bogusQuery, "QUERY_SECRET_VALUE"]);
  });

  test("tokenRejection (not_network_member & node_owner_restricted) logs reason + masked token_id and preserves 401 JSON", async () => {
    const r1 = await callMcpTool(removedMemberNodeToken, "get_inbox", {});
    expect(r1.value.status).toBe(401);
    expect(r1.value.json.error).toBe("unauthorized");
    expect(r1.value.json.reason).toBe("not_network_member");
    expect(typeof r1.value.json.hint).toBe("string");
    const l1 = r1.lines.filter(l => l.includes("AUTH_REJECTED"));
    expect(l1.length).toBe(1);
    expect(l1[0]).toContain("branch=auth");
    expect(l1[0]).toContain("reason=not_network_member");
    expect(l1[0]).toContain("path=/mcp");
    expect(l1[0]).toContain("token_hint=ntok_***");
    expect(l1[0]).toMatch(/token_id=tok_[A-Za-z0-9]{3}\*\*\*[A-Za-z0-9]{2}/);
    assertZeroLeak(l1, [removedMemberNodeToken, removedMemberNodeTokenId]);

    const r2 = await captureLogs(async () => {
      const res = await fetch(`${BASE}/api/nodes`, {
        headers: { Authorization: `Bearer ${restrictedNodeToken}` },
      });
      return { status: res.status, json: await res.json() };
    });
    expect(r2.value.status).toBe(401);
    expect(r2.value.json.reason).toBe("node_owner_restricted");
    const l2 = r2.lines.filter(l => l.includes("AUTH_REJECTED"));
    expect(l2.length).toBe(1);
    expect(l2[0]).toContain("branch=auth");
    expect(l2[0]).toContain("reason=node_owner_restricted");
    expect(l2[0]).toContain("path=/api/nodes");
    expect(l2[0]).toContain("token_hint=ntok_***");
    expect(l2[0]).toMatch(/token_id=tok_[A-Za-z0-9]{3}\*\*\*[A-Za-z0-9]{2}/);
    assertZeroLeak(l2, [restrictedNodeToken, restrictedNodeTokenId]);
  });
});
