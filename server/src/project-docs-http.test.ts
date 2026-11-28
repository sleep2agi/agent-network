// 项目大目标与方向文档（admin 2026-11-28）：REST + MCP + 单卡透出 project_goal。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { register } from "./auth.js";
import { db, hashToken } from "./db.js";

const DIR = mkdtempSync(join(tmpdir(), "anet-project-docs-"));
let BASE = "";
let hub: any = null;
const PW = "ProjDocsPassw0rd!2026";
let NET = "";
let OWNER_TOK = "";
let NODE_TOK = "";

async function rest(token: string, method: string, path: string, payload?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const line = text.split("\n").find(l => l.startsWith("data:"))?.slice(5).trim() ?? text;
  const rpc = JSON.parse(line);
  return JSON.parse(rpc.result.content[0].text);
}

beforeAll(async () => {
  process.env.COMMHUB_DB ||= join(DIR, "hub.db");
  process.env.COMMHUB_UPLOADS_DIR = join(DIR, "uploads");
  process.env.HOST = "127.0.0.1";
  const a = register(`projdoc_owner_${Date.now()}`, PW, undefined, "Owner");
  expect(a.ok).toBe(true);
  OWNER_TOK = a.token!;
  NET = a.network_id!;
  db.run("UPDATE users SET role = 'admin' WHERE user_id = ?1", [a.user!.user_id]);
  const mod: any = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  BASE = `http://127.0.0.1:${hub.port}`;

  NODE_TOK = `ntok_projdoc_${Date.now()}`;
  db.run(
    `INSERT INTO api_tokens (token_id, user_id, network_id, scope, name, token_hash, role) VALUES (?1, ?2, ?3, 'network', 'node:doc-reader', ?4, 'child')`,
    [`tok_projdoc_${Date.now()}`, a.user!.user_id, NET, hashToken(NODE_TOK)],
  );
}, 30_000);

afterAll(() => {
  try { hub?.stop?.(true); } catch {}
  try { rmSync(DIR, { recursive: true, force: true }); } catch {}
});

describe("project goal & direction doc (REST + MCP + task get)", () => {
  test("create/update goal & doc, list omits full doc body, single GET & MCP projects_list(id) return full doc + parentGoal, task GET exposes project_goal", async () => {
    // 1) 父项目带 goal 与 doc
    const parent = await rest(OWNER_TOK, "POST", "/api/requirements/projects", {
      network_id: NET,
      name: "ANet-Core",
      goal: "让所有节点像一支对齐目标的工程团队一样稳定协作",
      doc: "## 1. 北极星\n- 全平台稳定\n\n## 2. 红线\n- 不静默吞错",
    });
    expect(parent.status).toBe(201);
    expect(parent.body.project.goal).toBe("让所有节点像一支对齐目标的工程团队一样稳定协作");
    expect(parent.body.project.hasDoc).toBe(true);
    expect(parent.body.project.doc).toContain("北极星");
    expect(typeof parent.body.project.docUpdatedAt).toBe("string");
    const parentId = parent.body.project.id as string;

    // 2) 子项目
    const child = await rest(OWNER_TOK, "POST", "/api/requirements/projects", {
      network_id: NET,
      name: "ANet-Desktop",
      parent_id: parentId,
    });
    expect(child.status).toBe(201);
    const childId = child.body.project.id as string;

    // 3) PATCH 更新子项目目标与文档
    const patched = await rest(OWNER_TOK, "PATCH", `/api/requirements/projects/${childId}?network_id=${NET}`, {
      goal: "桌面端与移动端交互流畅、支持离线缓存",
      doc: "## 当前主线\n- 项目文档视图\n- Fork 体验打磨",
    });
    expect(patched.status).toBe(200);
    expect(patched.body.project.goal).toBe("桌面端与移动端交互流畅、支持离线缓存");
    expect(patched.body.project.hasDoc).toBe(true);
    expect(patched.body.project.doc).toContain("项目文档视图");

    // 4) 列表接口轻量：含 goal/hasDoc/docUpdatedAt，不把整篇 doc 塞进列表
    const list = await rest(OWNER_TOK, "GET", `/api/requirements/projects?network_id=${NET}`);
    expect(list.status).toBe(200);
    const listedChild = list.body.projects.find((p: any) => p.id === childId);
    expect(listedChild.goal).toBe("桌面端与移动端交互流畅、支持离线缓存");
    expect(listedChild.hasDoc).toBe(true);
    expect("doc" in listedChild).toBe(false);

    // 5) 单项目 GET（节点令牌只读）返回完整 doc 与 parentGoal
    const singleNode = await mcp(NODE_TOK, "projects_list", { network_id: NET, id: childId });
    expect(singleNode.ok).toBe(true);
    expect(singleNode.project.doc).toContain("Fork 体验打磨");
    expect(singleNode.project.parentGoal).toBe("让所有节点像一支对齐目标的工程团队一样稳定协作");

    // 6) 建任务卡后，节点读单张任务卡（requirements_get）自动附带 project_goal 与 project_has_doc
    const card = await rest(OWNER_TOK, "POST", "/api/requirements", {
      network_id: NET,
      name: "实现项目文档页",
      project_id: childId,
    });
    expect(card.status).toBe(201);
    const gotCard = await mcp(NODE_TOK, "requirements_get", { network_id: NET, id: card.body.requirement.id });
    expect(gotCard.ok).toBe(true);
    expect(gotCard.requirement.project_goal).toBe("桌面端与移动端交互流畅、支持离线缓存");
    expect(gotCard.requirement.project_has_doc).toBe(true);

    // 7) 校验超长 goal / doc 被拒绝
    const badGoal = await rest(OWNER_TOK, "PATCH", `/api/requirements/projects/${childId}?network_id=${NET}`, {
      goal: "x".repeat(201),
    });
    expect(badGoal.status).toBe(400);
    expect(badGoal.body.error).toBe("invalid_project_goal");
    const badDoc = await rest(OWNER_TOK, "PATCH", `/api/requirements/projects/${childId}?network_id=${NET}`, {
      doc: "y".repeat(32001),
    });
    expect(badDoc.status).toBe(400);
    expect(badDoc.body.error).toBe("invalid_project_doc");
  });
});
