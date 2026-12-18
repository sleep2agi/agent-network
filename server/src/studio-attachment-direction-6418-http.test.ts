// #6418 (parent #6412 PR 2/2) — Regression tests for request vs reply attachment
// directionality across GET /api/org/live-flow, GET /api/tasks, GET /api/tasks/:id,
// and network observer SSE (POST /api/task + MCP send_reply).
//
// Run (SQLite): cd server && COMMHUB_DB=:memory: bun test src/studio-attachment-direction-6418-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { replaceAgentGrants } from "./agent-access.js";
import { db } from "./db.js";
import {
  extractFlowDeliverables,
  formatUtcDbTimestamp,
  queryOrgLiveFlow,
} from "./org-live-flow.js";
import { __resetSSEClientsForTest } from "./push.js";
import { summarizeTaskAttachments } from "./task-attachment-summary.js";
import { registerTools } from "./tools.js";

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let netA = "";
let ownerAId = "";
let ownerAToken = "";
let restrictedUserId = "";
let restrictedToken = "";

const ALPHA = `att6418-alpha-${stamp}`;
const BETA = `att6418-beta-${stamp}`;
const GAMMA = `att6418-gamma-${stamp}`;
const ALPHA_ID = `n_att6418_alpha_${stamp}`;
const BETA_ID = `n_att6418_beta_${stamp}`;
const GAMMA_ID = `n_att6418_gamma_${stamp}`;
let betaTokenId = "";

async function api(token: string, path: string, init?: RequestInit) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function readFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  label = "frame",
  timeoutMs = 2_000,
): Promise<Record<string, any>> {
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error(`no SSE frame (${label}) within ${timeoutMs}ms`)), remaining),
      ),
    ]);
    if (result.done) throw new Error("SSE stream closed early");
    buf += decoder.decode(result.value, { stream: true });
    const sep = buf.indexOf("\n\n");
    if (sep === -1) continue;
    const rawFrame = buf.slice(0, sep);
    buf = buf.slice(sep + 2);
    const dataLine = rawFrame.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    return JSON.parse(dataLine.slice(6));
  }
  throw new Error(`no SSE frame within ${timeoutMs}ms`);
}

function clearTasks() {
  db.run("DELETE FROM tasks WHERE network_id = ?1", [netA]);
  db.run("DELETE FROM inbox WHERE network_id = ?1", [netA]);
  db.run("DELETE FROM task_events WHERE network_id = ?1", [netA]);
}

function insertTask(opts: {
  id: string;
  from: string;
  to: string;
  fromNodeId?: string | null;
  toNodeId?: string | null;
  status?: string;
  content?: string;
  result?: string | null;
  metaJson?: string | null;
  createdAt: string;
  completedAt?: string | null;
}) {
  db.run(
    `INSERT INTO tasks (
       task_id, from_name, from_node_id, to_name, to_node_id, priority, status,
       content, result, meta_json, created_at, completed_at, network_id
     ) VALUES (?1, ?2, ?3, ?4, ?5, 'normal', ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
    [
      opts.id,
      opts.from,
      opts.fromNodeId ?? null,
      opts.to,
      opts.toNodeId ?? null,
      opts.status ?? "delivered",
      opts.content ?? `task:${opts.id}`,
      opts.result ?? null,
      opts.metaJson ?? null,
      opts.createdAt,
      opts.completedAt ?? null,
      netA,
    ],
  );
}

beforeAll(async () => {
  const boot = register(`att6418_boot_${stamp}`, "Att6418-Boot-0!", undefined, "boot6418");
  expect(boot.ok).toBe(true);

  const regA = register(`att6418_owner_${stamp}`, "Att6418-Owner-1!", undefined, "owner6418");
  expect(regA.ok).toBe(true);
  netA = regA.network_id!;
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;

  const regRestr = register(`att6418_restr_${stamp}`, "Att6418-Restr-1!", undefined, "restr6418");
  expect(regRestr.ok).toBe(true);
  restrictedUserId = regRestr.user!.user_id;
  restrictedToken = regRestr.token!;
  const addMem = addNetworkMember(netA, restrictedUserId, "member", ownerAId, { agentAccess: "granted" });
  expect(addMem.ok).toBe(true);

  const seedNode = (nodeId: string, alias: string) => {
    db.run(
      "INSERT INTO nodes (node_id, node_name, alias, runtime, network_id, owner_user_id, lifecycle_state) VALUES (?1, ?2, ?2, 'codex', ?3, ?4, 'active')",
      [nodeId, alias, netA, ownerAId],
    );
    db.run(
      "INSERT INTO sessions (resume_id, alias, status, node_id, network_id, updated_at, last_seen_at) VALUES (?1, ?2, 'idle', ?3, ?4, datetime('now'), datetime('now'))",
      [`res_${nodeId}`, alias, nodeId, netA],
    );
  };
  seedNode(ALPHA_ID, ALPHA);
  seedNode(BETA_ID, BETA);
  seedNode(GAMMA_ID, GAMMA);

  const betaTok = createNetworkTokenForNode(ownerAId, netA, BETA, BETA_ID);
  expect(betaTok.ok).toBe(true);
  betaTokenId = betaTok.token_id!;

  // Restricted member can ONLY view ALPHA (not BETA <-> GAMMA).
  const granted = replaceAgentGrants({
    networkId: netA,
    userId: restrictedUserId,
    grants: [ALPHA_ID],
    actorUserId: ownerAId,
  });
  expect(granted.ok).toBe(true);

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(() => {
  clearTasks();
  __resetSSEClientsForTest();
});

afterAll(() => {
  __resetSSEClientsForTest();
  server?.stop(true);
  clearTasks();
  try { db.run("DELETE FROM user_agent_grants WHERE network_id = ?1", [netA]); } catch {}
  try { db.run("DELETE FROM api_tokens WHERE network_id = ?1", [netA]); } catch {}
  try { db.run("DELETE FROM sessions WHERE network_id = ?1", [netA]); } catch {}
  try { db.run("DELETE FROM nodes WHERE network_id = ?1", [netA]); } catch {}
  try { db.run("DELETE FROM network_members WHERE network_id = ?1", [netA]); } catch {}
  try { db.run("DELETE FROM networks WHERE network_id = ?1", [netA]); } catch {}
});

describe("#6418 summarizeTaskAttachments & extractFlowDeliverables unit cases", () => {
  test("distinguishes request-only, reply-only, both, legacy-unknown, and none honestly", () => {
    // 1) Request-only attachments: NEVER misclassified as reply!
    const reqOnlyMeta = JSON.stringify({
      attachments: [
        { type: "file", file_id: "file_req111", name: "spec.pdf", mime: "application/pdf", size: 1024 },
        { type: "file", file_id: "file_req222", name: "mockup.png", mime: "image/png", size: 2048 },
      ],
    });
    expect(summarizeTaskAttachments(reqOnlyMeta)).toEqual({
      request_attachment_count: 2,
      reply_attachment_count: 0,
      attachment_direction: "request",
    });
    expect(extractFlowDeliverables(reqOnlyMeta, null)).toEqual([
      { kind: "file", source: "request", label: "spec.pdf", name: "spec.pdf", mime: "application/pdf", size: 1024 },
      { kind: "file", source: "request", label: "mockup.png", name: "mockup.png", mime: "image/png", size: 2048 },
    ]);

    // 2) Reply-only attachments.
    const replyOnlyMeta = JSON.stringify({
      reply_attachments: [
        { type: "file", file_id: "file_rep111", name: "final-report.pdf", mime: "application/pdf", size: 4096 },
      ],
    });
    expect(summarizeTaskAttachments(replyOnlyMeta)).toEqual({
      request_attachment_count: 0,
      reply_attachment_count: 1,
      attachment_direction: "reply",
    });
    expect(extractFlowDeliverables(replyOnlyMeta, "完成 PR #4370")).toEqual([
      { kind: "file", source: "reply", label: "final-report.pdf", name: "final-report.pdf", mime: "application/pdf", size: 4096 },
      { kind: "pr", source: "reply", label: "PR #4370", ref: "#4370" },
    ]);

    // 3) Both directions (same file_id in both dedupes preferring source='reply').
    const bothMeta = JSON.stringify({
      attachments: [
        { type: "file", file_id: "file_shared1", name: "shared.pdf", mime: "application/pdf", size: 100 },
        { type: "file", file_id: "file_reqonly", name: "input.csv", mime: "text/csv", size: 200 },
      ],
      reply_attachments: [
        { type: "file", file_id: "file_shared1", name: "shared.pdf", mime: "application/pdf", size: 100 },
      ],
    });
    expect(summarizeTaskAttachments(bothMeta)).toEqual({
      request_attachment_count: 2,
      reply_attachment_count: 1,
      attachment_direction: "both",
    });
    expect(extractFlowDeliverables(bothMeta, null)).toEqual([
      { kind: "file", source: "reply", label: "shared.pdf", name: "shared.pdf", mime: "application/pdf", size: 100 },
      { kind: "file", source: "request", label: "input.csv", name: "input.csv", mime: "text/csv", size: 200 },
    ]);

    // 4) Legacy / undirected attachment metadata -> honestly "unknown", reply_attachment_count === 0.
    for (const legacy of [
      JSON.stringify({ attachment: true }),
      JSON.stringify({ attachment_count: 3 }),
      JSON.stringify({ has_attachment: true }),
      JSON.stringify({ files: [{ name: "old-export.zip" }] }),
    ]) {
      expect(summarizeTaskAttachments(legacy)).toEqual({
        request_attachment_count: 0,
        reply_attachment_count: 0,
        attachment_direction: "unknown",
      });
      expect(extractFlowDeliverables(legacy, null)).toEqual([]);
    }

    // 5) Empty / null / malformed JSON -> "none".
    for (const empty of [null, undefined, "", "{}", "{broken", JSON.stringify({ attachment_count: 0, attachments: [] })]) {
      expect(summarizeTaskAttachments(empty)).toEqual({
        request_attachment_count: 0,
        reply_attachment_count: 0,
        attachment_direction: "none",
      });
    }
  });
});

describe("#6418 HTTP live-flow, tasks REST, restricted ACL, single-query & observer SSE", () => {
  test("live-flow and /api/tasks expose directional counts without misclassifying request or legacy attachments as reply", async () => {
    const now = Date.now();
    const ts = (secAgo: number) => formatUtcDbTimestamp(now - secAgo * 1_000);

    // ALPHA -> BETA: 1 request-only task (must have reply_deliverable_count=0 so no golden delivery diamond!)
    insertTask({
      id: `t_req_only_${stamp}`,
      from: ALPHA,
      fromNodeId: ALPHA_ID,
      to: BETA,
      toNodeId: BETA_ID,
      status: "replied",
      content: "请审阅需求文档",
      result: "已审阅无误",
      metaJson: JSON.stringify({
        attachments: [{ file_id: "file_req_a1", name: "requirements.pdf", mime: "application/pdf", size: 512 }],
      }),
      createdAt: ts(30),
      completedAt: ts(25),
    });

    // BETA -> ALPHA: 1 reply-only task + 1 both-directions task
    insertTask({
      id: `t_rep_only_${stamp}`,
      from: BETA,
      fromNodeId: BETA_ID,
      to: ALPHA,
      toNodeId: ALPHA_ID,
      status: "replied",
      content: "请生成设计图",
      result: "设计图已附在回复里",
      metaJson: JSON.stringify({
        reply_attachments: [{ file_id: "file_rep_b1", name: "design.png", mime: "image/png", size: 4096 }],
      }),
      createdAt: ts(20),
      completedAt: ts(15),
    });
    insertTask({
      id: `t_both_${stamp}`,
      from: BETA,
      fromNodeId: BETA_ID,
      to: ALPHA,
      toNodeId: ALPHA_ID,
      status: "replied",
      content: "把原始 CSV 转成报告",
      result: "已转换",
      metaJson: JSON.stringify({
        attachments: [{ file_id: "file_in_b2", name: "raw.csv", mime: "text/csv", size: 128 }],
        reply_attachments: [{ file_id: "file_out_b2", name: "summary.xlsx", mime: "application/vnd.ms-excel", size: 2048 }],
      }),
      createdAt: ts(14),
      completedAt: ts(10),
    });

    // ALPHA -> GAMMA: 1 legacy undirected record
    insertTask({
      id: `t_legacy_${stamp}`,
      from: ALPHA,
      fromNodeId: ALPHA_ID,
      to: GAMMA,
      toNodeId: GAMMA_ID,
      status: "replied",
      content: "历史任务",
      result: "历史回复",
      metaJson: JSON.stringify({ attachment_count: 2 }),
      createdAt: ts(9),
      completedAt: ts(8),
    });

    // BETA -> GAMMA: hidden from restricted member (who only has grant on ALPHA)
    insertTask({
      id: `t_secret_bg_${stamp}`,
      from: BETA,
      fromNodeId: BETA_ID,
      to: GAMMA,
      toNodeId: GAMMA_ID,
      status: "replied",
      content: "机密内部交付",
      result: "已交付机密附件",
      metaJson: JSON.stringify({
        reply_attachments: [{ file_id: "file_secret99", name: "secret-plan.pdf", mime: "application/pdf", size: 9999 }],
      }),
      createdAt: ts(5),
      completedAt: ts(4),
    });

    // 1) Owner sees full live-flow with accurate directionality.
    const flow = await api(ownerAToken, `/api/org/live-flow?network_id=${netA}`);
    expect(flow.status).toBe(200);
    const byId = new Map<string, any>(flow.body.events.map((e: any) => [e.task_id, e]));

    const reqEv = byId.get(`t_req_only_${stamp}`);
    expect(reqEv.request_attachment_count).toBe(1);
    expect(reqEv.reply_attachment_count).toBe(0);
    expect(reqEv.attachment_direction).toBe("request");
    expect(reqEv.deliverables).toEqual([
      { kind: "file", source: "request", label: "requirements.pdf", name: "requirements.pdf", mime: "application/pdf", size: 512 },
    ]);

    const repEv = byId.get(`t_rep_only_${stamp}`);
    expect(repEv.request_attachment_count).toBe(0);
    expect(repEv.reply_attachment_count).toBe(1);
    expect(repEv.attachment_direction).toBe("reply");
    expect(repEv.deliverables[0].source).toBe("reply");

    const bothEv = byId.get(`t_both_${stamp}`);
    expect(bothEv.request_attachment_count).toBe(1);
    expect(bothEv.reply_attachment_count).toBe(1);
    expect(bothEv.attachment_direction).toBe("both");
    expect(bothEv.deliverables.map((d: any) => [d.name, d.source])).toEqual([
      ["summary.xlsx", "reply"],
      ["raw.csv", "request"],
    ]);

    const legacyEv = byId.get(`t_legacy_${stamp}`);
    expect(legacyEv.request_attachment_count).toBe(0);
    expect(legacyEv.reply_attachment_count).toBe(0);
    expect(legacyEv.attachment_direction).toBe("unknown");
    expect(legacyEv.deliverables).toEqual([]);

    // Edge assertions: ALPHA->BETA has request attachment only -> reply_deliverable_count === 0!
    const abEdge = flow.body.edges.find((e: any) => e.from_name === ALPHA && e.to_name === BETA);
    expect(abEdge.deliverable_count).toBe(1);
    expect(abEdge.reply_deliverable_count).toBe(0);
    expect(abEdge.request_attachment_count).toBe(1);
    expect(abEdge.reply_attachment_count).toBe(0);

    // Edge assertions: BETA->ALPHA has 1 request + 2 reply attachments -> reply_deliverable_count === 2!
    const baEdge = flow.body.edges.find((e: any) => e.from_name === BETA && e.to_name === ALPHA);
    expect(baEdge.deliverable_count).toBe(3);
    expect(baEdge.reply_deliverable_count).toBe(2);
    expect(baEdge.request_attachment_count).toBe(1);
    expect(baEdge.reply_attachment_count).toBe(2);

    // Edge assertions: ALPHA->GAMMA legacy -> reply_deliverable_count === 0.
    const agEdge = flow.body.edges.find((e: any) => e.from_name === ALPHA && e.to_name === GAMMA);
    expect(agEdge.reply_deliverable_count).toBe(0);
    expect(agEdge.request_attachment_count).toBe(0);
    expect(agEdge.reply_attachment_count).toBe(0);

    // 2) GET /api/tasks & GET /api/tasks/:id match the exact same summary contract.
    const taskList = await api(ownerAToken, `/api/tasks?network_id=${netA}&skip_stats=1`);
    expect(taskList.status).toBe(200);
    const listById = new Map<string, any>(taskList.body.tasks.map((t: any) => [t.task_id, t]));
    expect(listById.get(`t_req_only_${stamp}`).attachment_direction).toBe("request");
    expect(listById.get(`t_req_only_${stamp}`).request_attachment_count).toBe(1);
    expect(listById.get(`t_req_only_${stamp}`).reply_attachment_count).toBe(0);
    expect(listById.get(`t_rep_only_${stamp}`).attachment_direction).toBe("reply");
    expect(listById.get(`t_both_${stamp}`).attachment_direction).toBe("both");
    expect(listById.get(`t_legacy_${stamp}`).attachment_direction).toBe("unknown");

    const detailBoth = await api(ownerAToken, `/api/tasks/t_both_${stamp}?network_id=${netA}`);
    expect(detailBoth.status).toBe(200);
    expect(detailBoth.body.task.request_attachment_count).toBe(1);
    expect(detailBoth.body.task.reply_attachment_count).toBe(1);
    expect(detailBoth.body.task.attachment_direction).toBe("both");

    // 3) Restricted-member isolation: ZERO leakage of BETA <-> GAMMA tasks or attachments.
    const restrFlow = await api(restrictedToken, `/api/org/live-flow?network_id=${netA}`);
    expect(restrFlow.status).toBe(200);
    expect(restrFlow.body.events.map((e: any) => e.task_id)).not.toContain(`t_secret_bg_${stamp}`);
    expect(JSON.stringify(restrFlow.body)).not.toContain("secret-plan.pdf");

    const restrList = await api(restrictedToken, `/api/tasks?network_id=${netA}&skip_stats=1`);
    expect(restrList.status).toBe(200);
    expect(restrList.body.tasks.map((t: any) => t.task_id)).not.toContain(`t_secret_bg_${stamp}`);

    const restrDetail = await api(restrictedToken, `/api/tasks/t_secret_bg_${stamp}?network_id=${netA}`);
    expect(restrDetail.status).toBe(404);
  });

  test("single-query check: queryOrgLiveFlow issues exactly 1 SQL query with zero N+1 regardless of attachment count", () => {
    const now = Date.now();
    const ts = formatUtcDbTimestamp(now - 5_000);
    let queryCount = 0;
    const countingDb = {
      all(sql: string, ...params: unknown[]) {
        queryCount += 1;
        return db.all(sql, ...params);
      },
      get() {
        throw new Error("queryOrgLiveFlow must not perform per-row db.get N+1 queries");
      },
    } as any;

    for (let i = 0; i < 6; i++) {
      insertTask({
        id: `t_nq_${i}_${stamp}`,
        from: ALPHA,
        fromNodeId: ALPHA_ID,
        to: BETA,
        toNodeId: BETA_ID,
        status: "replied",
        metaJson: JSON.stringify({
          attachments: [{ file_id: `file_nq_req_${i}`, name: `in_${i}.txt`, size: 10 }],
          reply_attachments: [{ file_id: `file_nq_rep_${i}`, name: `out_${i}.txt`, size: 20 }],
        }),
        createdAt: ts,
        completedAt: ts,
      });
    }

    const payload = queryOrgLiveFlow(
      countingDb,
      { networkId: netA, networkIds: null },
      { windowMinutes: 15, explicitWindow: false, sinceMs: null, limit: 80, includeScheduled: false },
      now,
    );
    expect(queryCount).toBe(1);
    expect(payload.events).toHaveLength(6);
    expect(payload.edges[0].request_attachment_count).toBe(6);
    expect(payload.edges[0].reply_attachment_count).toBe(6);
    expect(payload.edges[0].reply_deliverable_count).toBe(6);
  });

  test("observer SSE marks request vs reply attachment counts and respects restricted visibility", async () => {
    const ownerCtrl = new AbortController();
    const ownerRes = await fetch(`${base}/events/network/${netA}`, {
      headers: { Authorization: `Bearer ${ownerAToken}` },
      signal: ownerCtrl.signal,
    });
    expect(ownerRes.status).toBe(200);
    const ownerReader = ownerRes.body!.getReader();
    const ownerConn = await readFrame(ownerReader, "ownerConn");
    expect(ownerConn.type).toBe("connected");

    // Restricted observer connects via real /events/network/:id (only ALPHA granted, NOT BETA).
    const restrCtrl = new AbortController();
    const restrRes = await fetch(`${base}/events/network/${netA}`, {
      headers: { Authorization: `Bearer ${restrictedToken}` },
      signal: restrCtrl.signal,
    });
    expect(restrRes.status).toBe(200);
    const restrReader = restrRes.body!.getReader();
    const restrConn = await readFrame(restrReader, "restrConn");
    expect(restrConn.type).toBe("connected");

    // 1) POST /api/task with a request attachment to BETA (invisible to restricted observer).
    const reqTaskRes = await api(ownerAToken, "/api/task", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        alias: BETA,
        task: "请根据附件产出交付",
        network_id: netA,
        attachments: [
          { type: "file", file_id: "file_obs_req1", name: "private-input.pdf", mime: "application/pdf", size: 512 },
        ],
      }),
    });
    expect([200, 202]).toContain(reqTaskRes.status);
    const taskId = reqTaskRes.body.task_id as string;

    const ownerTaskEvt = await readFrame(ownerReader, "ownerTaskEvt");
    expect(ownerTaskEvt.type).toBe("new_task");
    expect(ownerTaskEvt.task_id).toBe(taskId);
    expect(ownerTaskEvt.request_attachment_count).toBe(1);
    expect(ownerTaskEvt.attachment_source).toBe("request");
    expect("reply_attachment_count" in ownerTaskEvt).toBe(false);
    expect(JSON.stringify(ownerTaskEvt)).not.toContain("private-input.pdf");

    // 2) MCP send_reply from BETA with a reply attachment.
    const tools: Record<string, (args: any) => Promise<any>> = {};
    const mcp = new McpServer({ name: "test-6418", version: "0.0.1" });
    const origTool = mcp.tool.bind(mcp);
    (mcp as any).tool = (name: string, ...rest: any[]) => {
      tools[name] = rest[rest.length - 1];
      return (origTool as any)(name, ...rest);
    };
    registerTools(mcp, "127.0.0.1", netA, ownerAId, BETA, true, betaTokenId);

    const replyRaw = await tools.send_reply({
      alias: `att6418_owner_${stamp}`,
      from_session: BETA,
      in_reply_to: taskId,
      text: "交付附件已完成",
      attachments: [
        { type: "file", file_id: "file_obs_rep1", name: "deliverable.pdf", mime: "application/pdf", size: 1024 },
      ],
    });
    const replyBody = JSON.parse(replyRaw.content[0].text);
    expect(replyBody.ok).toBe(true);

    const ownerReplyEvt = await readFrame(ownerReader, "ownerReplyEvt");
    expect(ownerReplyEvt.type).toBe("new_reply");
    expect(ownerReplyEvt.task_id).toBe(taskId);
    expect(ownerReplyEvt.reply_attachment_count).toBe(1);
    expect(ownerReplyEvt.attachment_source).toBe("reply");
    expect("request_attachment_count" in ownerReplyEvt).toBe(false);
    expect(JSON.stringify(ownerReplyEvt)).not.toContain("deliverable.pdf");

    // 3) POST /api/task without attachments to ALPHA -> restrReader's FIRST data event is this visible event,
    // proving the earlier owner <-> BETA attachment events were filtered out and never leaked!
    const visibleRes = await api(ownerAToken, "/api/task", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        alias: ALPHA,
        task: "纯文本巡检",
        network_id: netA,
      }),
    });
    expect([200, 202]).toContain(visibleRes.status);
    const visibleTaskId = visibleRes.body.task_id as string;

    const restrEvt = await readFrame(restrReader, "restrEvt");
    expect(restrEvt.type).toBe("new_task");
    expect(restrEvt.task_id).toBe(visibleTaskId);
    expect(restrEvt.request_attachment_count).toBe(0);
    expect("attachment_source" in restrEvt).toBe(false);

    ownerCtrl.abort();
    restrCtrl.abort();
  });
});
