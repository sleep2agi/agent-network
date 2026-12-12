// #6140 — Unit + HTTP integration + ACL isolation + doorbell E2E + PG compatibility tests
// for Digital Employee Feishu-style Profile Card (`GET /api/nodes/:node_id/profile-card`)
// & Performance storage (`PUT /api/nodes/:node_id/performance`).
//
// Run (SQLite): cd server && COMMHUB_DB=/tmp/test-6140.db bun test src/profile-card-http.test.ts
// Run (PG):     COMMHUB_TEST_PG_URL=... COMMHUB_PG_EXPERIMENTAL=1 bun test src/profile-card-http.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import "./require-explicit-test-db.js";
import { replaceAgentGrants } from "./agent-access.js";
import { addNetworkMember, createNetworkTokenForNode, register } from "./auth.js";
import { sqliteToPostgres } from "./db-adapter.js";
import { db } from "./db.js";
import { createDepartment } from "./departments.js";
import {
  MANAGED_PROFILE_MAX_BYTES,
  parseManagedProfile,
  sanitizeManagedProfileSnapshot,
  validateNodePerformance,
} from "./managed-profile.js";
import { formatNeedsYouUtcTimestamp } from "./needs-you.js";
import { replaceNodeGrants } from "./node-grants.js";
import { clearManagedProfileCacheForTest, resolveDepartmentPath } from "./profile-card.js";
import { parseManagedProfile as parseNodeManagedProfile } from "../../agent-node/src/runtime/managed-profile.js";
import { deleteUserGrant, setUserGrant } from "./user-grants.js";

// ── Real production AGENTS.md samples (DE / ME / Top-level Commander) ──

const SAMPLE_DE_MARKDOWN = `# 知识库-产品经理 · 岗位工作守则

<!-- ANET_MANAGED_PROFILE_BEGIN rev=2 employee_id=DE-KB-PM-0001 -->
## 1. 岗位身份与编制（不可自改）

- **数字工号**：\`DE-KB-PM-0001\`（不可变全局唯一锚点）
- **标准岗位名**：\`知识库-产品经理\`
- **编制类别**：DE（业务/职能正式编）
- **职级与自主权**：\`D3 组负责人\` ｜ \`L3 需求规划与验收\`
- **双责任人**：人类主管 \`human_kb_owner\` ｜ 上级 \`DE-KB-CMD-0001（知识库-团队负责人）\`
- **运行承载（动态元数据）**：宿主 \`vdev1\` ｜ 默认模型 \`deepseek/deepseek-flash\`（OpenCode V2）

## 2. 核心使命与职责边界

- **核心使命**：将业务方的知识库场景转化为清晰可验收的 PRD、检索指标与交付清单，驱动知识库产品闭环落地。
- **你负责**：
  1. 梳理业务知识库场景，输出结构化 PRD、验收标准与评测指标。
  2. 在看板维护需求卡与优先级，跟进前后端与算力侧交付。
  3. 组织发版前验收测试，对检索准确率与用户满意度负责。
- **显式边界（不做）**：
  1. 不直接修改线上生产代码、数据库结构或服务器配置。
  2. 不绕过团队负责人跨部门调配算力资产。

## 3. 协作契约（上下游）

- 上游：接收 \`知识库-团队负责人\` 拆解的季度目标与业务需求。
- 下游：向 \`知识库-全栈工程师\` 与 \`知识库-向量推理机-01\` 派发清晰任务单并组织验收。

## 4. 汇报与升级红线

- 关键里程碑延期超过 24 小时或需求范围发生重大变更时，须立即向 \`知识库-团队负责人\` 升级。

## 5. 当期 OKR / KPI（季度滚动）

- **KR1**：完成知识库 MVP 需求定义与首版验收，核心场景满意度 >= 90%。
- **KR2**：需求卡一次验收通过率（FPY）>= 85%，返工率持续下降。
## 6. 工作日志与补充备注（可自维护）

- 2026-12-12：初始化岗位档案。
<!-- ANET_MANAGED_PROFILE_END -->
`;

const SAMPLE_ME_MARKDOWN = `# 知识库-向量推理机-01 · 资产运维守则

<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 employee_id=ME-KB-EMB-0001 -->
## 1. 岗位身份与编制（不可自改）

- **数字工号**：\`ME-KB-EMB-0001\`（不可变全局唯一锚点）
- **标准岗位名**：\`知识库-向量推理机-01\`
- **编制类别**：ME（算力/机房资产编）
- **职级与自主权**：\`D2 高级专员 / 单机管家\` ｜ \`L2 授权自治\`
- **双责任人**：人类主管 \`human_infra_owner\` ｜ 上级 \`DE-KB-CMD-0001（知识库-团队负责人）\`
- **运行承载（动态元数据）**：宿主 \`vdev1（逻辑绑定资产 ASSET-GPU-KB-EMB-01）\` ｜ 默认模型 \`deepseek/deepseek-flash\`（OpenCode V2）

## 2. 核心使命与职责边界

- **核心使命**：保障知识库向量化与重排推理服务高可用、低延迟运行，守住算力底座稳定性。
- **你负责**：
  1. 维持向量化与 Rerank 推理服务健康，确保核心接口延迟 P99 < 120ms。
  2. 监控 GPU 显存与批处理吞吐，异常时自动自愈或上报。
- **显式边界（不做）**：
  1. 不变更业务侧检索策略与产品需求定义。

## 3. 协作契约（上下游）

- 上游：接收 \`知识库-团队负责人\` 与 \`知识库-产品经理\` 的模型上线与压测指令。

## 4. 汇报与升级红线

- GPU 显存持续超过 92% 或接口错误率 > 1% 时，立即向 \`human_infra_owner\` 与 \`知识库-团队负责人\` 告警。

## 5. 当期 OKR / KPI（季度滚动）

- **KR1**：向量推理服务月度可用性 >= 99.9%，P99 < 120ms。
- **KR2**：推理集群单卡利用率提升至 65% 以上，零未审批配置漂移。
## 6. 资产变更记录（无空行紧接）

- 2026-12-12：完成首版资产绑定。
<!-- ANET_MANAGED_PROFILE_END -->
`;

const SAMPLE_CMD_MARKDOWN = `# 知识库-团队负责人 · 岗位工作守则

<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 employee_id=DE-KB-CMD-0001 -->
## 1. 岗位身份与编制（不可自改）

- **数字工号**：\`DE-KB-CMD-0001\`（不可变全局唯一锚点）
- **标准岗位名**：\`知识库-团队负责人\`
- **编制类别**：DE（业务/职能正式编）
- **职级与自主权**：\`D4 团队负责人\` ｜ \`L4 目标拆解与预算决策\`
- **双责任人**：人类主管 \`human_kb_owner\` ｜ 上级 \`人类直属管理\`
- **运行承载（动态元数据）**：宿主 \`vdev1\` ｜ 默认模型 \`deepseek/deepseek-flash\`（OpenCode V2）

## 2. 核心使命与职责边界

- **核心使命**：统筹知识库团队产品、研发与算力协同，对端到端问答质量与业务价值交付负总责。
- **你负责**：
  1. 拆解季度目标并协调组内数字员工分工。
  2. 审批关键架构变更与质量门禁放行。
- **显式边界（不做）**：
  1. 不代替人类主管拍板跨团队预算审批。

## 3. 协作契约（上下游）

- 直接向人类主管 \`human_kb_owner\` 汇报，统筹下属 \`知识库-产品经理\` 与 \`知识库-向量推理机-01\`。

## 4. 汇报与升级红线

- 发现安全越权或核心指标连续两周下滑时，立即升级至 \`human_kb_owner\`。

## 5. 当期 OKR / KPI（季度滚动）

- **KR1**：知识库线上问答准确率 >= 95%，无依据幻觉率 < 1%。
- **KR2**：团队整体交付周期缩短 30%。
- **KR3**：全员托管档案与周度绩效闭环覆盖率 100%。
## 6. 团队治理日志

- 2026-12-12：组建样板间团队。
<!-- ANET_MANAGED_PROFILE_END -->
`;

// ── Test harness state ──

const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let server: ReturnType<typeof Bun.serve>;
let base = "";

let netA = "";
let netB = "";
let ownerAId = "";
let ownerAToken = "";
let adminAId = "";
let adminAToken = "";
let memberAId = "";
let memberAToken = "";
let viewerAId = "";
let viewerAToken = "";
let restrictedAId = "";
let restrictedAToken = "";
let ownerBId = "";
let ownerBToken = "";

let deptRootId = "";
let deptLeafId = "";

let nodeDeToken = "";
let nodeMeToken = "";
let nodeAuditorToken = "";
let nodeOtherNetToken = "";

const NODE_CMD_ID = `n_pc6140_cmd_${stamp}`;
const NODE_CMD_ALIAS = `知识库-团队负责人-${stamp}`;
const NODE_DE_ID = `n_pc6140_de_${stamp}`;
const NODE_DE_ALIAS = `知识库-产品经理-${stamp}`;
const NODE_ME_ID = `n_pc6140_me_${stamp}`;
const NODE_ME_ALIAS = `知识库-向量推理机-${stamp}`;
const NODE_OFFLINE_ID = `n_pc6140_off_${stamp}`;
const NODE_OFFLINE_ALIAS = `pc6140-offline-${stamp}`;
const NODE_AUDITOR_ID = `n_pc6140_aud_${stamp}`;
const NODE_AUDITOR_ALIAS = `pc6140-auditor-${stamp}`;
const NODE_OTHER_NET_ID = `n_pc6140_netb_${stamp}`;
const NODE_OTHER_NET_ALIAS = `pc6140-netb-${stamp}`;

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
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    text,
    body: text ? JSON.parse(text) : null,
  };
}

function seedNode(opts: {
  nodeId: string;
  alias: string;
  networkId: string;
  ownerUserId: string;
  departmentId?: string | null;
  avatarUrl?: string | null;
  status?: string;
  rulesFileCapable?: boolean;
  snapshot?: Record<string, unknown> | null;
  permissionMode?: string;
  lastSeenOffsetMs?: number;
}) {
  const ts = formatNeedsYouUtcTimestamp(Date.now() - (opts.lastSeenOffsetMs ?? 20_000));
  db.run(
    `INSERT INTO nodes (
       node_id, node_name, alias, runtime, model, hostname, server, network_id, owner_user_id,
       department_id, avatar_url, lifecycle_state, permission_mode, config_snapshot, created_at, updated_at
     ) VALUES (?1, ?2, ?3, 'opencode', 'deepseek/deepseek-flash', 'secret-host-box', 'secret-srv', ?4, ?5, ?6, ?7, 'active', ?8, ?9, ?10, ?11)`,
    [
      opts.nodeId,
      opts.alias,
      opts.alias,
      opts.networkId,
      opts.ownerUserId,
      opts.departmentId ?? null,
      opts.avatarUrl ?? null,
      opts.permissionMode ?? "normal",
      opts.snapshot ? JSON.stringify(opts.snapshot) : null,
      ts,
      ts,
    ],
  );
  if (opts.status !== undefined) {
    db.run(
      `INSERT INTO sessions (
         resume_id, alias, agent, status, node_id, network_id, rules_file_capable, updated_at, last_seen_at
       ) VALUES (?1, ?2, 'opencode', ?3, ?4, ?5, ?6, ?7, ?8)`,
      [
        `res_${opts.nodeId}`,
        opts.alias,
        opts.status,
        opts.nodeId,
        opts.networkId,
        opts.rulesFileCapable ? 1 : 0,
        ts,
        ts,
      ],
    );
  }
}

beforeAll(async () => {
  // Bootstrap first user so test owners/members are ordinary non-super-admin accounts.
  const boot = register(`pc6140_boot_${stamp}`, "Pc6140-Boot-0!", undefined, "boot");
  expect(boot.ok).toBe(true);

  const regA = register(`pc6140_owner_a_${stamp}`, "Pc6140-Owner-A1!", undefined, "ownerA");
  expect(regA.ok).toBe(true);
  netA = regA.network_id!;
  ownerAId = regA.user!.user_id;
  ownerAToken = regA.token!;

  // Set readable network name for department_path verification.
  db.run("UPDATE networks SET network_name = ?1 WHERE network_id = ?2", ["TMAI", netA]);

  const dRoot = createDepartment(netA, ownerAId, { name: "知识库团队（样板间）" });
  expect(dRoot.ok).toBe(true);
  if (dRoot.ok) deptRootId = dRoot.department.id;

  const dLeaf = createDepartment(netA, ownerAId, { name: "产品设计组", parent_id: deptRootId });
  expect(dLeaf.ok).toBe(true);
  if (dLeaf.ok) deptLeafId = dLeaf.department.id;

  const regAdmin = register(`pc6140_admin_a_${stamp}`, "Pc6140-Admin-A1!", undefined, "adminA");
  expect(regAdmin.ok).toBe(true);
  adminAId = regAdmin.user!.user_id;
  adminAToken = regAdmin.token!;
  expect(addNetworkMember(netA, adminAId, "admin", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regMember = register(`pc6140_member_a_${stamp}`, "Pc6140-Member-A1!", undefined, "memberA");
  expect(regMember.ok).toBe(true);
  memberAId = regMember.user!.user_id;
  memberAToken = regMember.token!;
  expect(addNetworkMember(netA, memberAId, "member", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regViewer = register(`pc6140_viewer_a_${stamp}`, "Pc6140-Viewer-A1!", undefined, "viewerA");
  expect(regViewer.ok).toBe(true);
  viewerAId = regViewer.user!.user_id;
  viewerAToken = regViewer.token!;
  expect(addNetworkMember(netA, viewerAId, "viewer", ownerAId, { agentAccess: "all" }).ok).toBe(true);

  const regRestr = register(`pc6140_restr_a_${stamp}`, "Pc6140-Restr-A1!", undefined, "restrA");
  expect(regRestr.ok).toBe(true);
  restrictedAId = regRestr.user!.user_id;
  restrictedAToken = regRestr.token!;
  expect(addNetworkMember(netA, restrictedAId, "member", ownerAId, { agentAccess: "granted" }).ok).toBe(true);

  const regB = register(`pc6140_owner_b_${stamp}`, "Pc6140-Owner-B1!", undefined, "ownerB");
  expect(regB.ok).toBe(true);
  netB = regB.network_id!;
  ownerBId = regB.user!.user_id;
  ownerBToken = regB.token!;

  const tokDe = createNetworkTokenForNode(ownerAId, netA, NODE_DE_ALIAS, NODE_DE_ID);
  expect(tokDe.ok).toBe(true);
  nodeDeToken = tokDe.token!;

  const tokMe = createNetworkTokenForNode(ownerAId, netA, NODE_ME_ALIAS, NODE_ME_ID);
  expect(tokMe.ok).toBe(true);
  nodeMeToken = tokMe.token!;

  const tokAud = createNetworkTokenForNode(ownerAId, netA, NODE_AUDITOR_ALIAS, NODE_AUDITOR_ID);
  expect(tokAud.ok).toBe(true);
  nodeAuditorToken = tokAud.token!;

  const tokOther = createNetworkTokenForNode(ownerBId, netB, NODE_OTHER_NET_ALIAS, NODE_OTHER_NET_ID);
  expect(tokOther.ok).toBe(true);
  nodeOtherNetToken = tokOther.token!;

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

beforeEach(() => {
  clearManagedProfileCacheForTest();
  db.run("DELETE FROM node_performance WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM node_grants WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM node_rules_requests WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM sessions WHERE network_id IN (?1, ?2)", [netA, netB]);
  db.run("DELETE FROM nodes WHERE network_id IN (?1, ?2)", [netA, netB]);
});

afterAll(() => {
  try { server?.stop(true); } catch {}
});

// ════════════════════════════════════════════════════════════════════════
// Part 1: Pure parser & sanitizer unit tests
// ════════════════════════════════════════════════════════════════════════

describe("#6140 managed-profile pure parser & sanitizer", () => {
  test("parses real DE sample (n_943666c2) accurately with zero host/model exposure", () => {
    const parsed = parseManagedProfile(SAMPLE_DE_MARKDOWN);
    expect(parsed).not.toBeNull();
    expect(parsed!.rev).toBe(2);
    expect(parsed!.employee_id).toBe("DE-KB-PM-0001");
    expect(parsed!.standard_name).toBe("知识库-产品经理");
    expect(parsed!.category).toBe("DE");
    expect(parsed!.category_label).toBe("业务/职能正式编");
    expect(parsed!.grade).toBe("D3 组负责人");
    expect(parsed!.grade_line).toBe("L3 需求规划与验收");
    expect(parsed!.asset_id).toBeNull();
    expect(parsed!.human_sponsor).toBe("human_kb_owner");
    expect(parsed!.supervisor_emp_id).toBe("DE-KB-CMD-0001");
    expect(parsed!.supervisor_alias).toBe("知识库-团队负责人");
    expect(parsed!.mission).toContain("PRD");
    expect(parsed!.dos.length).toBe(3);
    expect(parsed!.dos[0]).toContain("梳理业务知识库场景");
    expect(parsed!.donts.length).toBe(2);
    expect(parsed!.donts[0]).toContain("不直接修改线上生产代码");
    expect(parsed!.contract).toContain("知识库-全栈工程师");
    expect(parsed!.redline).toContain("24 小时");
    expect(parsed!.okrs).toEqual([
      { id: "KR1", text: "完成知识库 MVP 需求定义与首版验收，核心场景满意度 >= 90%。" },
      { id: "KR2", text: "需求卡一次验收通过率（FPY）>= 85%，返工率持续下降。" },
    ]);
    // Verify Phase-1 strict omission of runtime execution keys.
    expect(Object.keys(parsed!)).not.toContain("hostname");
    expect(Object.keys(parsed!)).not.toContain("model");
    expect(Object.keys(parsed!)).not.toContain("server");
  });

  test("parses real ME sample (n_b767384a): extracts ASSET id, preserves P99 < 120ms, splits ## 5./## 6. with no blank line", () => {
    const parsed = parseManagedProfile(SAMPLE_ME_MARKDOWN);
    expect(parsed).not.toBeNull();
    expect(parsed!.rev).toBe(1);
    expect(parsed!.employee_id).toBe("ME-KB-EMB-0001");
    expect(parsed!.standard_name).toBe("知识库-向量推理机-01");
    expect(parsed!.category).toBe("ME");
    expect(parsed!.category_label).toBe("算力/机房资产编");
    expect(parsed!.grade).toBe("D2 高级专员 / 单机管家");
    expect(parsed!.grade_line).toBe("L2 授权自治");
    expect(parsed!.asset_id).toBe("ASSET-GPU-KB-EMB-01");
    expect(parsed!.human_sponsor).toBe("human_infra_owner");
    expect(parsed!.supervisor_emp_id).toBe("DE-KB-CMD-0001");
    expect(parsed!.supervisor_alias).toBe("知识库-团队负责人");
    expect(parsed!.dos[0]).toContain("P99 < 120ms");
    expect(parsed!.okrs.length).toBe(2);
    expect(parsed!.okrs[0]!.text).toContain("P99 < 120ms");
    expect(parsed!.okrs[1]!.text).not.toContain("资产变更记录");
    expect(parsed!.okrs[1]!.text).not.toContain("完成首版资产绑定");
  });

  test("parses real Commander DE sample (n_7990fd51): 人类直属管理 yields null supervisor and preserves < 1%", () => {
    const parsed = parseManagedProfile(SAMPLE_CMD_MARKDOWN);
    expect(parsed).not.toBeNull();
    expect(parsed!.employee_id).toBe("DE-KB-CMD-0001");
    expect(parsed!.human_sponsor).toBe("human_kb_owner");
    expect(parsed!.supervisor_emp_id).toBeNull();
    expect(parsed!.supervisor_alias).toBeNull();
    expect(parsed!.okrs.length).toBe(3);
    expect(parsed!.okrs[0]!.text).toContain("无依据幻觉率 < 1%");
    expect(parsed!.okrs[2]!.text).not.toContain("团队治理日志");
  });

  test("#6140 regression: separates `你负责（做什么）` and `显式边界（明确不做什么）` cleanly and matches agent-node parser 100%", () => {
    const prodDeSample = `# AGENTS.md（ANet 数字员工托管岗位契约 · 不可越权删改）
<!-- ANET_MANAGED_PROFILE_BEGIN rev=2 employee_id=DE-KB-PM-0001 -->

## 1. 身份与编制
- **数字工号**：\`DE-KB-PM-0001\`（不可变全局唯一锚点）
- **标准岗位名**：\`知识库-产品经理\`
- **编制类别**：DE（业务/职能正式编）
- **归属部门**：知识库团队（样板间）· 产品设计组
- **职级与自主权**：\`D3 组负责人\` ｜ \`L3 需求规划与验收\`
- **双责任人**：人类主管 \`human_kb_owner\` ｜ 上级 \`DE-KB-CMD-0001（知识库-团队负责人）\`
- **运行承载（动态元数据）**：宿主 \`vdev1\` ｜ 默认模型 \`deepseek/deepseek-flash\`（OpenCode V2）

## 2. 岗位使命与职责边界
- **核心使命**：负责企业知识库产品的需求调研、PRD 撰写、版本路线图与业务验收，确保研发与算法投入对齐真实业务场景。
- **你负责（做什么）**：
  1. 收集一线业务部门高频问答痛点，输出清晰、可验收的 PRD 与原型需求
  2. 统筹版本排期与优先级（P0/P1/P2），协调产品设计组、应用研发组、知识治理组与检索与网关组对齐交付
  3. 负责上线前业务验收（UAT）与发布说明，追踪核心留存与满意度指标
- **显式边界（明确不做什么）**：
  1. 不得跳过技术评审或安全/密级评估强行要求带病上线
  2. 不得直接修改线上数据库、配置或生产代码

## 3. 上下游协作契约
- 上游：人类主管 / 知识库-团队负责人；下游：知识库-UI设计师、知识库-研发负责人、知识库-检索优化负责、知识库-测试工程师。SLA：P0 需求澄清 ≤ 2 小时。

## 4. 安全与诚信红线（一票否决 · 触发即定 D 级并熔断）
- 严禁编造用户调研数据或虚报验收通过；严禁擅自降低密级权限管控要求。

## 5. 当期 OKR（2026-Q4 样板周期）
- **KR1**：核心需求 PRD 一次评审通过率 ≥ 90%，减少因需求歧义导致的研发返工
- **KR2**：版本按期交付率 ≥ 95%，上线后 14 天内核心场景采纳率持续提升

## 6. 统一协作回执与每周五自进化复盘协议
- **跨节点交付回执**：向上游或下游交接任务时，必须附带可复核的客观证据。

<!-- ANET_MANAGED_PROFILE_END -->`;

    const prodMeSample = `# AGENTS.md（ANet 数字员工托管岗位契约 · 不可越权删改）
<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 employee_id=ME-KB-EMB-0001 -->

## 1. 身份与编制
- **数字工号**：\`ME-KB-EMB-0001\`（不可变全局唯一锚点）
- **标准岗位名**：\`知识库-向量推理机-01\`
- **编制类别**：ME（算力/机房资产编）
- **归属部门**：知识库团队（样板间）· 算力与运维组
- **职级与自主权**：\`D2 高级专员 / 单机管家\` ｜ \`L2 授权自治\`
- **双责任人**：人类主管 \`human_infra_owner\` ｜ 上级 \`DE-KB-CMD-0001（知识库-团队负责人）\`
- **运行承载（动态元数据）**：宿主 \`vdev1（逻辑绑定资产 ASSET-GPU-KB-EMB-01）\` ｜ 默认模型 \`deepseek/deepseek-flash\`（OpenCode V2）

## 2. 岗位使命与职责边界
- **核心使命**：专管 Embedding/Rerank 推理节点，白天保在线检索低延迟，夜间满载跑批量向量化。
- **你负责（做什么）**：
  1. 执行昼夜双模切换：08:30 切小 Batch 保在线 P99 < 120ms；20:30 切大 Batch 满载向量化
  2. 入口强校验 DE-KB-ING-0002 提交的密级 ACL 标签与校验和，缺项直接 REJECTED
  3. 持续监测显存、吞吐与延迟，异常 3 分钟内自动回退稳态镜像
- **显式边界（明确不做什么）**：
  1. 白天在线时段禁止同时重启全部推理副本（须滚动切换）
  2. 不得在无总负责调度令时私自承接非知识库训练任务

## 3. 上下游协作契约
- 上游：DE-KB-ING-0002；下游：ME-KB-VEC-0001。SLA：夜间入库批次 07:30 前 100% 交付。

## 4. 安全与诚信红线（一票否决 · 触发即定 D 级并熔断）
- 严禁拿过期指标冒充实时状态；严禁未压测谎报性能提升。

## 5. 当期 OKR（2026-Q4 样板周期）
- **KR1**：白天在线时段 Embedding+Rerank 综合 P99 < 120ms，可用率 ≥ 99.95%
- **KR2**：夜间批处理推动本机有效卡时利用率 ≥ 72%，批次准时完工率 100%
## 6. 统一协作回执与每周五自进化复盘协议
- 必须附带可复核证据。

<!-- ANET_MANAGED_PROFILE_END -->`;

    const serverDe = parseManagedProfile(prodDeSample);
    const nodeDe = parseNodeManagedProfile(prodDeSample);
    expect(serverDe).not.toBeNull();
    expect(serverDe!.dos).toEqual([
      "收集一线业务部门高频问答痛点，输出清晰、可验收的 PRD 与原型需求",
      "统筹版本排期与优先级（P0/P1/P2），协调产品设计组、应用研发组、知识治理组与检索与网关组对齐交付",
      "负责上线前业务验收（UAT）与发布说明，追踪核心留存与满意度指标",
    ]);
    expect(serverDe!.donts).toEqual([
      "不得跳过技术评审或安全/密级评估强行要求带病上线",
      "不得直接修改线上数据库、配置或生产代码",
    ]);
    expect(nodeDe).toEqual(serverDe);

    const serverMe = parseManagedProfile(prodMeSample);
    const nodeMe = parseNodeManagedProfile(prodMeSample);
    expect(serverMe).not.toBeNull();
    expect(serverMe!.dos).toHaveLength(3);
    expect(serverMe!.donts).toEqual([
      "白天在线时段禁止同时重启全部推理副本（须滚动切换）",
      "不得在无总负责调度令时私自承接非知识库训练任务",
    ]);
    expect(nodeMe).toEqual(serverMe);

    // Markdown heading & standalone label variants (`### 明确不做什么`, `- **不做什么**：`, `**显式边界（明确不做什么）**：`)
    const variantHeadingDoc = `<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 employee_id=DE-VAR-0001 -->
## 1. 身份与编制
- **数字工号**：\`DE-VAR-0001\`
- **标准岗位名**：\`测试变体专员\`
- **编制类别**：DE（业务/职能正式编）
- **职级与自主权**：\`D2 专员\` ｜ \`L2 自治\`
- **双责任人**：人类主管 \`human_owner\` ｜ 上级 \`人类直属管理\`
## 2. 岗位使命与职责边界
- **核心使命**：验证多种不做什么标题写法。
### 你负责（做什么）
1. 维护单测覆盖率
2. 评审 PR 风险
### 明确不做什么
1. 禁止绕过 CI 强合
2. 禁止打印凭据明文
## 3. 上下游协作契约
- 按 SLA 交付。
## 4. 安全与诚信红线
- 严禁伪造测试结果。
## 5. 当期 OKR
- **KR1**：单测通过率 100%
<!-- ANET_MANAGED_PROFILE_END -->`;

    const serverVar = parseManagedProfile(variantHeadingDoc);
    const nodeVar = parseNodeManagedProfile(variantHeadingDoc);
    expect(serverVar).not.toBeNull();
    expect(serverVar!.dos).toEqual(["维护单测覆盖率", "评审 PR 风险"]);
    expect(serverVar!.donts).toEqual(["禁止绕过 CI 强合", "禁止打印凭据明文"]);
    expect(nodeVar).toEqual(serverVar);

    const variantBulletDoc = variantHeadingDoc
      .replace("### 你负责（做什么）", "- **做什么**：")
      .replace("### 明确不做什么", "- **不做什么**：");
    const serverVar2 = parseManagedProfile(variantBulletDoc);
    const nodeVar2 = parseNodeManagedProfile(variantBulletDoc);
    expect(serverVar2!.dos).toEqual(["维护单测覆盖率", "评审 PR 风险"]);
    expect(serverVar2!.donts).toEqual(["禁止绕过 CI 强合", "禁止打印凭据明文"]);
    expect(nodeVar2).toEqual(serverVar2);
  });

  test("#6140 resolveDepartmentPath omits internal `default` network sentinel and deduplicates matching root", () => {
    const prevRow = db.get<{ network_name: string | null }>("SELECT network_name FROM networks WHERE network_id = ?1", netA);
    try {
      // Internal `default` sentinel should not be prepended as `default-...`.
      db.run("UPDATE networks SET network_name = ?1 WHERE network_id = ?2", ["default", netA]);
      expect(resolveDepartmentPath(netA, deptLeafId)).toBe("知识库团队（样板间）-产品设计组");

      // Matching root name should not be duplicated as `知识库团队（样板间）-知识库团队（样板间）-...`.
      db.run("UPDATE networks SET network_name = ?1 WHERE network_id = ?2", ["知识库团队（样板间）", netA]);
      expect(resolveDepartmentPath(netA, deptLeafId)).toBe("知识库团队（样板间）-产品设计组");

      // Custom network name continues to prepend cleanly.
      db.run("UPDATE networks SET network_name = ?1 WHERE network_id = ?2", ["TMAI", netA]);
      expect(resolveDepartmentPath(netA, deptLeafId)).toBe("TMAI-知识库团队（样板间）-产品设计组");
    } finally {
      db.run("UPDATE networks SET network_name = ?1 WHERE network_id = ?2", [prevRow?.network_name ?? "TMAI", netA]);
    }
  });

  test("handles missing/malformed blocks, strips HTML/script tags without corrupting inequalities, and stays linear-time", () => {
    expect(parseManagedProfile("# Regular AGENTS.md with no managed block")).toBeNull();
    expect(parseManagedProfile("<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 employee_id=DE-1 --> unclosed")).toBeNull();
    expect(parseManagedProfile("<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 employee_id=bad$$id -->\n<!-- ANET_MANAGED_PROFILE_END -->")).toBeNull();

    const xssSample = `<!-- ANET_MANAGED_PROFILE_BEGIN rev=3 employee_id=DE-SEC-0001 -->
## 1. 岗位身份与编制
- **标准岗位名**：\`<script>alert(1)</script>安全审计官<img src=x onerror=alert(2)>\`
- **编制类别**：SYS（系统基础编）
- **职级与自主权**：\`<b>D3</b>\` ｜ \`L3\`
## 2. 核心使命与职责边界
- **核心使命**：<style>body{display:none}</style>确保误报率 < 1% 且 P99 < 50ms。
## 5. 当期 OKR
- **KR1**：漏洞漏报率 < 0.5% <strong>达标</strong>
<!-- ANET_MANAGED_PROFILE_END -->`;
    const parsed = parseManagedProfile(xssSample);
    expect(parsed).not.toBeNull();
    expect(parsed!.standard_name).toBe("安全审计官");
    expect(parsed!.category).toBe("SYS");
    expect(parsed!.grade).toBe("D3");
    expect(parsed!.mission).toBe("确保误报率 < 1% 且 P99 < 50ms。");
    expect(parsed!.okrs[0]!.text).toBe("漏洞漏报率 < 0.5% 达标");

    // 32 KiB cap + linear-time ReDoS smoke check
    const hostile =
      "<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 employee_id=DE-PERF-1 -->\n"
      + "## 2. 核心使命\n- **核心使命**：" + "`".repeat(20_000) + "a".repeat(MANAGED_PROFILE_MAX_BYTES)
      + "\n<!-- ANET_MANAGED_PROFILE_END -->";
    const t0 = performance.now();
    const res = parseManagedProfile(hostile);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(100);
    // Block end lies past the 32 KiB cap, so parser safely refuses oversized block.
    expect(res).toBeNull();
  });

  test("sanitizeManagedProfileSnapshot strips runtime execution fields and untrusted supervisor_node_id", () => {
    const clean = sanitizeManagedProfileSnapshot({
      rev: 2,
      employee_id: "DE-KB-PM-0001",
      standard_name: "<script>bad</script>知识库-产品经理",
      category: "de",
      grade: "D3",
      asset_id: "ASSET-GPU-01",
      supervisor_emp_id: "DE-KB-CMD-0001",
      supervisor_alias: "知识库-团队负责人",
      supervisor_node_id: "n_spoofed_node",
      hostname: "prod-host-99",
      model: "secret-model",
      runtime: "opencode",
      dos: ["任务 1", "  ", "<img src=x>任务 2"],
      okrs: [{ id: "KR1", text: "延迟 < 100ms" }],
    });
    expect(clean).not.toBeNull();
    expect(clean!.standard_name).toBe("知识库-产品经理");
    expect(clean!.category).toBe("DE");
    expect(clean!.category_label).toBe("业务/职能正式编");
    expect(clean!.asset_id).toBe("ASSET-GPU-01");
    expect(clean!.dos).toEqual(["任务 1", "任务 2"]);
    expect(clean!.okrs).toEqual([{ id: "KR1", text: "延迟 < 100ms" }]);
    const keys = Object.keys(clean!);
    expect(keys).not.toContain("supervisor_node_id");
    expect(keys).not.toContain("hostname");
    expect(keys).not.toContain("model");
    expect(keys).not.toContain("runtime");

    expect(sanitizeManagedProfileSnapshot({ employee_id: "../bad" })).toBeNull();
    expect(sanitizeManagedProfileSnapshot("not-an-object")).toBeNull();
  });

  test("validateNodePerformance enforces schema, bounds, and strict ISO-8601 updated_at", () => {
    const ok = validateNodePerformance({
      period: "2026-W50",
      score: 92.5,
      tier: "A",
      fpy: 88.2,
      dimensions: [
        { name: "交付质量", weight: 50, score: 94 },
        { name: "响应时效", weight: 50, score: 91 },
      ],
      audit_summary: "<b>稳定达标</b>，延迟 < 120ms",
      weekly_review_patch: "补充边界 case 回归",
      updated_at: "2026-12-12T08:00:00Z",
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.performance.score).toBe(92.5);
      expect(ok.performance.audit_summary).toBe("稳定达标，延迟 < 120ms");
    }

    expect(validateNodePerformance({ period: "2026-W50", score: 101, tier: "S" }).ok).toBe(false);
    expect(validateNodePerformance({ period: "2026-W50", score: -1, tier: "D" }).ok).toBe(false);
    expect(validateNodePerformance({ period: "2026-W50", score: 80, tier: "Z" }).ok).toBe(false);
    expect(validateNodePerformance({ period: "2026-W50", score: 80, tier: "B", unknown_key: 1 }).ok).toBe(false);
    expect(validateNodePerformance({ period: "2026-W50", score: 80, tier: "B", updated_at: "March 5, 2026" }).ok).toBe(false);
    expect(validateNodePerformance({
      period: "2026-W50",
      score: 80,
      tier: "B",
      dimensions: Array.from({ length: 11 }, (_, i) => ({ name: `d${i}`, weight: 10, score: 80 })),
    }).ok).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════
// Part 2: HTTP integration tests — GET /profile-card & PUT /performance
// ════════════════════════════════════════════════════════════════════════

describe("#6140 HTTP integration: GET /api/nodes/:node_id/profile-card", () => {
  test("requires authentication (401) and rejects malformed node_id (400) / missing node (404)", async () => {
    const noAuth = await restFetch(null, `/api/nodes/${NODE_DE_ID}/profile-card`);
    expect(noAuth.status).toBe(401);

    const badUri = await restFetch(ownerAToken, "/api/nodes/%E0%A4%A/profile-card");
    expect(badUri.status).toBe(400);
    expect(badUri.body?.error).toBe("invalid_node_id");

    const missing = await restFetch(ownerAToken, "/api/nodes/n_does_not_exist/profile-card");
    expect(missing.status).toBe(404);
    expect(missing.body?.error).toBe("node_not_found");
  });

  test("serves snapshot governance via report_status, recursive department_path, Chinese alias lookup, and zero runtime fields", async () => {
    // Seed commander node with managed_profile snapshot
    const cmdParsed = parseManagedProfile(SAMPLE_CMD_MARKDOWN)!;
    seedNode({
      nodeId: NODE_CMD_ID,
      alias: NODE_CMD_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      departmentId: deptRootId,
      status: "idle",
      rulesFileCapable: true,
      snapshot: { managed_profile: cmdParsed },
    });

    // Seed DE node then update via MCP report_status with managed_profile + spoofed runtime/supervisor_node_id
    const deParsed = parseManagedProfile(SAMPLE_DE_MARKDOWN)!;
    seedNode({
      nodeId: NODE_DE_ID,
      alias: NODE_DE_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      departmentId: deptLeafId,
      avatarUrl: "https://example.com/avatars/de.png",
      status: "idle",
      rulesFileCapable: false,
    });

    const rep = await mcpCall(nodeDeToken, "report_status", {
      resume_id: `res_${NODE_DE_ID}`,
      alias: NODE_DE_ALIAS,
      node_id: NODE_DE_ID,
      status: "working",
      rules_file_capable: true,
      config_snapshot: {
        managed_profile: {
          ...deParsed,
          supervisor_node_id: "n_spoofed_evil",
          hostname: "evil-host",
          model: "evil-model",
        },
      },
    });
    expect(rep.status).toBe(200);
    expect(rep.body?.ok).toBe(true);

    // Lookup by node_id
    const byId = await restFetch(ownerAToken, `/api/nodes/${NODE_DE_ID}/profile-card`);
    expect(byId.status).toBe(200);
    expect(byId.cacheControl).toBe("no-store");
    expect(byId.body).toMatchObject({
      ok: true,
      node_id: NODE_DE_ID,
      alias: NODE_DE_ALIAS,
      status: "working",
      avatar_url: "https://example.com/avatars/de.png",
      department_id: deptLeafId,
      department_path: "TMAI-知识库团队（样板间）-产品设计组",
      has_managed_profile: true,
      profile_source: "snapshot",
      performance: null,
      raw_rules_available: true,
    });
    expect(byId.body.governance.employee_id).toBe("DE-KB-PM-0001");
    expect(byId.body.governance.supervisor_node_id).toBe(NODE_CMD_ID);
    expect(byId.body.governance.asset_id).toBeNull();
    // Phase-1 redline: ZERO host/model/runtime execution fields anywhere in response
    for (const forbidden of ["hostname", "server", "model", "runtime", "workdir", "config_path", "secret-host-box"]) {
      expect(byId.text).not.toContain(forbidden);
    }

    // Lookup by URL-encoded Chinese alias
    const byAlias = await restFetch(ownerAToken, `/api/nodes/${encodeURIComponent(NODE_DE_ALIAS)}/profile-card`);
    expect(byAlias.status).toBe(200);
    expect(byAlias.body.node_id).toBe(NODE_DE_ID);
    expect(byAlias.body.governance.employee_id).toBe("DE-KB-PM-0001");
    expect(byAlias.body.governance.supervisor_node_id).toBe(NODE_CMD_ID);
  });

  test("resolves rules_live via node_rules_requests doorbell, hits 5-min rules_cache, invalidates on write ack, and degrades cleanly on timeout/offline", async () => {
    const cmdParsed = parseManagedProfile(SAMPLE_CMD_MARKDOWN)!;
    seedNode({
      nodeId: NODE_CMD_ID,
      alias: NODE_CMD_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      departmentId: deptRootId,
      status: "idle",
      rulesFileCapable: true,
      snapshot: { managed_profile: cmdParsed },
    });

    // ME node: online + rules_file_capable, NO snapshot managed_profile
    seedNode({
      nodeId: NODE_ME_ID,
      alias: NODE_ME_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      departmentId: deptRootId,
      status: "idle",
      rulesFileCapable: true,
      snapshot: null,
    });

    // Fire GET /profile-card concurrently while simulated node pulls & acks op='read'
    const cardPromise = restFetch(ownerAToken, `/api/nodes/${NODE_ME_ID}/profile-card?wait_ms=4000`);

    let pulledReqId: string | null = null;
    for (let i = 0; i < 40; i++) {
      const pull = await mcpCall(nodeMeToken, "get_rules_file_request", {});
      if (pull.body?.request?.request_id) {
        pulledReqId = pull.body.request.request_id;
        expect(pull.body.request.op).toBe("read");
        break;
      }
      await Bun.sleep(25);
    }
    expect(pulledReqId).not.toBeNull();

    const ack = await mcpCall(nodeMeToken, "ack_rules_file_request", {
      request_id: pulledReqId!,
      status: "done",
      file_name: "AGENTS.md",
      exists: true,
      content: SAMPLE_ME_MARKDOWN,
    });
    expect(ack.body?.ok).toBe(true);

    const liveRes = await cardPromise;
    expect(liveRes.status).toBe(200);
    expect(liveRes.body.has_managed_profile).toBe(true);
    expect(liveRes.body.profile_source).toBe("rules_live");
    expect(liveRes.body.governance.employee_id).toBe("ME-KB-EMB-0001");
    expect(liveRes.body.governance.asset_id).toBe("ASSET-GPU-KB-EMB-01");
    expect(liveRes.body.governance.supervisor_node_id).toBe(NODE_CMD_ID);
    expect(liveRes.body.governance.okrs[0].text).toContain("P99 < 120ms");

    // Second GET immediately hits in-memory rules_cache without enqueuing a second doorbell request
    const countBefore = db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM node_rules_requests WHERE node_id = ?1",
      NODE_ME_ID,
    )!.cnt;
    const cachedRes = await restFetch(ownerAToken, `/api/nodes/${NODE_ME_ID}/profile-card`);
    expect(cachedRes.status).toBe(200);
    expect(cachedRes.body.profile_source).toBe("rules_cache");
    expect(cachedRes.body.governance.asset_id).toBe("ASSET-GPU-KB-EMB-01");
    const countAfter = db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM node_rules_requests WHERE node_id = ?1",
      NODE_ME_ID,
    )!.cnt;
    expect(countAfter).toBe(countBefore);

    // Simulate write_node_rules_file completion -> invalidates cache
    const writeReqId = `rf_w_${stamp}`;
    db.run(
      `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, status, created_at, created_by_token)
       VALUES (?1, ?2, ?3, 'write', '# updated', 'in_progress', ?4, 'test')`,
      [writeReqId, NODE_ME_ID, netA, Date.now()],
    );
    const ackWrite = await mcpCall(nodeMeToken, "ack_rules_file_request", {
      request_id: writeReqId,
      status: "done",
      file_name: "AGENTS.md",
      exists: true,
    });
    expect(ackWrite.body?.ok).toBe(true);

    // Now node does NOT answer live fetch -> short timeout degrades gracefully to 200 none AND expires rf_pc_ row!
    const timeoutRes = await restFetch(ownerAToken, `/api/nodes/${NODE_ME_ID}/profile-card?wait_ms=120`);
    expect(timeoutRes.status).toBe(200);
    expect(timeoutRes.body.has_managed_profile).toBe(false);
    expect(timeoutRes.body.governance).toBeNull();
    expect(timeoutRes.body.profile_source).toBe("none");

    const lingering = db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM node_rules_requests WHERE node_id = ?1 AND status IN ('pending', 'in_progress')",
      NODE_ME_ID,
    )!.cnt;
    expect(lingering).toBe(0);

    // Offline node without managed profile returns 200 graceful degradation with zero doorbell rows
    seedNode({
      nodeId: NODE_OFFLINE_ID,
      alias: NODE_OFFLINE_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      status: "offline",
      rulesFileCapable: true,
    });
    const offRes = await restFetch(ownerAToken, `/api/nodes/${NODE_OFFLINE_ID}/profile-card`);
    expect(offRes.status).toBe(200);
    expect(offRes.body).toMatchObject({
      ok: true,
      node_id: NODE_OFFLINE_ID,
      status: "offline",
      has_managed_profile: false,
      profile_source: "none",
      governance: null,
      performance: null,
      raw_rules_available: true,
    });
    const offReqs = db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM node_rules_requests WHERE node_id = ?1",
      NODE_OFFLINE_ID,
    )!.cnt;
    expect(offReqs).toBe(0);
  });

  test("enforces #563 restricted-member ACL, supervisor_alias fallback, and cross-network isolation", async () => {
    // Seed commander (without managed_profile so alias fallback is exercised!) and DE node in netA
    seedNode({
      nodeId: NODE_CMD_ID,
      alias: "知识库-团队负责人",
      networkId: netA,
      ownerUserId: ownerAId,
      status: "idle",
      rulesFileCapable: false,
      snapshot: null,
    });
    // Also seed a same-alias decoy in netB to verify zero cross-network supervisor leakage
    seedNode({
      nodeId: NODE_OTHER_NET_ID,
      alias: "知识库-团队负责人",
      networkId: netB,
      ownerUserId: ownerBId,
      status: "idle",
      snapshot: {
        managed_profile: parseManagedProfile(SAMPLE_CMD_MARKDOWN),
      },
    });
    seedNode({
      nodeId: NODE_DE_ID,
      alias: NODE_DE_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      status: "idle",
      snapshot: {
        managed_profile: parseManagedProfile(SAMPLE_DE_MARKDOWN),
      },
    });

    // Grant restricted member visibility ONLY to NODE_DE_ID (NOT NODE_CMD_ID)
    const grantRes = replaceAgentGrants({
      networkId: netA,
      userId: restrictedAId,
      agentAccess: "granted",
      grants: [{ node_id: NODE_DE_ID, can_message: true }],
      actorUserId: ownerAId,
    });
    expect(grantRes.ok).toBe(true);

    // Owner sees NODE_DE with supervisor_node_id resolved via same-network alias fallback (NOT netB decoy!)
    const ownerCard = await restFetch(ownerAToken, `/api/nodes/${NODE_DE_ID}/profile-card`);
    expect(ownerCard.status).toBe(200);
    expect(ownerCard.body.governance.supervisor_node_id).toBe(NODE_CMD_ID);

    // Restricted member can view NODE_DE, but supervisor_node_id MUST be null because NODE_CMD is hidden by ACL
    const restrCard = await restFetch(restrictedAToken, `/api/nodes/${NODE_DE_ID}/profile-card`);
    expect(restrCard.status).toBe(200);
    expect(restrCard.body.governance.employee_id).toBe("DE-KB-PM-0001");
    expect(restrCard.body.governance.supervisor_node_id).toBeNull();

    // Restricted member cannot directly query hidden NODE_CMD
    const restrHidden = await restFetch(restrictedAToken, `/api/nodes/${NODE_CMD_ID}/profile-card`);
    expect(restrHidden.status).toBe(404);

    // Cross-network ownerB cannot query netA's NODE_DE
    const crossNet = await restFetch(ownerBToken, `/api/nodes/${NODE_DE_ID}/profile-card`);
    expect(crossNet.status).toBe(404);

    // Node token can read same-network profile-card, but CANNOT read cross-network node
    const sameNetNodeRead = await restFetch(nodeDeToken, `/api/nodes/${NODE_CMD_ID}/profile-card`);
    expect(sameNetNodeRead.status).toBe(200);
    expect(sameNetNodeRead.body.node_id).toBe(NODE_CMD_ID);
    const crossNetNodeRead = await restFetch(nodeDeToken, `/api/nodes/${NODE_OTHER_NET_ID}/profile-card`);
    expect(crossNetNodeRead.status).toBe(404);

    // Deleted node returns 404
    db.run("UPDATE nodes SET lifecycle_state = 'deleted' WHERE node_id = ?1", [NODE_DE_ID]);
    const deletedRes = await restFetch(ownerAToken, `/api/nodes/${NODE_DE_ID}/profile-card`);
    expect(deletedRes.status).toBe(404);
  });
});

describe("#6140 HTTP integration: PUT /api/nodes/:node_id/performance", () => {
  const validPayload = {
    period: "2026-W50",
    score: 94.5,
    tier: "S",
    fpy: 91.2,
    dimensions: [
      { name: "交付质量", weight: 40, score: 96 },
      { name: "需求准确度", weight: 35, score: 94 },
      { name: "响应时效", weight: 25, score: 92 },
    ],
    audit_summary: "连续三周一次验收通过，零越权行为。",
    weekly_review_patch: "继续保持边界约束与验收清单模板。",
    updated_at: "2026-12-12T08:30:00Z",
  };

  test("enforces strict auth matrix (owner/admin/granted auditor node allowed; member/viewer/ungranted/self/readonly/cross-network 403) and round-trips into profile-card", async () => {
    seedNode({
      nodeId: NODE_DE_ID,
      alias: NODE_DE_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      departmentId: deptLeafId,
      status: "idle",
      snapshot: { managed_profile: parseManagedProfile(SAMPLE_DE_MARKDOWN) },
    });
    seedNode({
      nodeId: NODE_AUDITOR_ID,
      alias: NODE_AUDITOR_ALIAS,
      networkId: netA,
      ownerUserId: ownerAId,
      status: "idle",
      permissionMode: "normal",
    });
    seedNode({
      nodeId: NODE_OTHER_NET_ID,
      alias: NODE_OTHER_NET_ALIAS,
      networkId: netB,
      ownerUserId: ownerBId,
      status: "idle",
    });

    // 1. Unauthenticated -> 401
    const r401 = await restFetch(null, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(validPayload),
    });
    expect(r401.status).toBe(401);

    // 2. Plain member & viewer -> 403
    const rMember = await restFetch(memberAToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(validPayload),
    });
    expect(rMember.status).toBe(403);
    expect(rMember.body?.error).toBe("permission_denied");

    const rViewer = await restFetch(viewerAToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(validPayload),
    });
    expect(rViewer.status).toBe(403);

    // 3. Cross-network human & node -> 403
    const rCrossHuman = await restFetch(ownerBToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(validPayload),
    });
    expect(rCrossHuman.status).toBe(403);
    expect(rCrossHuman.body?.error).toBe("cross_network_forbidden");

    const rCrossNode = await restFetch(nodeOtherNetToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(validPayload),
    });
    expect(rCrossNode.status).toBe(403);
    expect(rCrossNode.body?.error).toBe("cross_network_forbidden");

    // 4. Ordinary ungranted node (even writing to ITSELF!) -> 403
    const rSelfNode = await restFetch(nodeDeToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(validPayload),
    });
    expect(rSelfNode.status).toBe(403);
    expect(rSelfNode.body?.error).toBe("performance_write_not_granted");

    // 5. Auditor node without grant -> 403
    const rAudNoGrant = await restFetch(nodeAuditorToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(validPayload),
    });
    expect(rAudNoGrant.status).toBe(403);

    // 6. Owner writes -> 200, and GET /profile-card reads it back
    const rOwner = await restFetch(ownerAToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(validPayload),
    });
    expect(rOwner.status).toBe(200);
    expect(rOwner.body.ok).toBe(true);
    expect(rOwner.body.performance).toEqual(validPayload);

    const cardAfterOwner = await restFetch(ownerAToken, `/api/nodes/${NODE_DE_ID}/profile-card`);
    expect(cardAfterOwner.status).toBe(200);
    expect(cardAfterOwner.body.performance).toEqual(validPayload);

    // 7. Network admin updates (upsert) -> 200
    const adminPayload = { ...validPayload, period: "2026-W51", score: 91, tier: "A" };
    const rAdmin = await restFetch(adminAToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(adminPayload),
    });
    expect(rAdmin.status).toBe(200);
    expect(rAdmin.body.performance.period).toBe("2026-W51");
    expect(rAdmin.body.performance.score).toBe(91);

    // 8. Same-network auditor node granted `rules·edit` covering target -> 200
    replaceNodeGrants(netA, NODE_AUDITOR_ID, [
      { capability: "rules", scope_kind: "department", scope_id: deptRootId, level: "edit" },
    ], ownerAId);
    const auditorPayload = { ...validPayload, period: "2026-W52", score: 96, tier: "S" };
    const rAudGranted = await restFetch(nodeAuditorToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(auditorPayload),
    });
    expect(rAudGranted.status).toBe(200);
    expect(rAudGranted.body.performance.period).toBe("2026-W52");

    // 9. Switch auditor node to readonly -> edit grant downgrades to read -> 403!
    db.run("UPDATE nodes SET permission_mode = 'readonly' WHERE node_id = ?1", [NODE_AUDITOR_ID]);
    const rAudReadonly = await restFetch(nodeAuditorToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify(auditorPayload),
    });
    expect(rAudReadonly.status).toBe(403);
    expect(rAudReadonly.body?.error).toBe("performance_write_not_granted");

    // 10. Department-scoped admin (#3665) narrowed to another department gets 403 out_of_scope
    const otherDept = createDepartment(netA, ownerAId, { name: `其他部门-${stamp}` });
    expect(otherDept.ok).toBe(true);
    if (otherDept.ok) {
      setUserGrant({
        networkId: netA,
        userId: adminAId,
        capability: "manage_nodes",
        scopeKind: "department",
        scopeId: otherDept.department.id,
        level: "edit",
        grantedBy: ownerAId,
      });
      try {
        const rOutOfScope = await restFetch(adminAToken, `/api/nodes/${NODE_DE_ID}/performance`, {
          method: "PUT",
          body: JSON.stringify(adminPayload),
        });
        expect(rOutOfScope.status).toBe(403);
        expect(rOutOfScope.body?.error).toBe("out_of_scope");
      } finally {
        deleteUserGrant(netA, adminAId, "manage_nodes", "department", otherDept.department.id);
      }
    }

    // 11. Invalid schema -> 400
    const rBad = await restFetch(ownerAToken, `/api/nodes/${NODE_DE_ID}/performance`, {
      method: "PUT",
      body: JSON.stringify({ period: "2026-W52", score: 150, tier: "S" }),
    });
    expect(rBad.status).toBe(400);
    expect(rBad.body?.error).toBe("invalid_performance");
    expect(rBad.body?.field).toBe("score");
  });
});

describe("#6140 PostgreSQL SQL translation parity", () => {
  test("node_performance DDL and upsert translate to PostgreSQL with zero SQLite dialect warnings", () => {
    const ddl = `CREATE TABLE IF NOT EXISTS node_performance (
      network_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      period TEXT NOT NULL,
      performance_json TEXT NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (network_id, node_id)
    )`;
    const upsert = `INSERT INTO node_performance (network_id, node_id, period, performance_json, updated_by, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT(network_id, node_id) DO UPDATE SET
        period = excluded.period,
        performance_json = excluded.performance_json,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at`;
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const pgDdl = sqliteToPostgres(ddl);
      const pgUpsert = sqliteToPostgres(upsert);
      expect(pgDdl).toContain("CREATE TABLE IF NOT EXISTS node_performance");
      expect(pgUpsert).toContain("$1");
      expect(pgUpsert).toContain("ON CONFLICT(network_id, node_id) DO UPDATE SET");
    } finally {
      console.warn = origWarn;
    }
    expect(warnings).toEqual([]);
  });
});
