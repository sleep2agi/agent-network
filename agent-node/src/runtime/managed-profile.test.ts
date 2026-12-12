import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createManagedProfileReader,
  MANAGED_PROFILE_MAX_FILE_BYTES,
  managedProfileFileNameForRuntime,
  managedProfileSnapshotField,
  parseManagedProfile,
} from "./managed-profile.js";

const SAMPLE_DE_AGENTS_MD = `# AGENTS.md（ANet 数字员工托管岗位契约 · 不可越权删改）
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

<!-- ANET_MANAGED_PROFILE_END -->
`;

const SAMPLE_ME_AGENTS_MD = `# AGENTS.md（ANet 数字员工托管岗位契约 · 不可越权删改）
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
- **核心使命**：复刻《算力团队》按机器负责模式——专管 Embedding/Rerank 推理节点，白天保在线检索低延迟，夜间满载跑批量向量化。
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
- 严禁拿过期指标冒充实时状态；严禁未压测谎报性能提升；严禁泄露涉密调试原文。

## 5. 当期 OKR（2026-Q4 样板周期）
- **KR1**：白天在线时段 Embedding+Rerank 综合 P99 < 120ms，可用率 ≥ 99.95%
- **KR2**：夜间批处理推动本机有效卡时利用率 ≥ 72%，批次准时完工率 100%
## 6. 统一协作回执与每周五自进化复盘协议
- **跨节点交付回执**：必须附带可复核证据。

<!-- ANET_MANAGED_PROFILE_END -->
`;

describe("parseManagedProfile — #6140 contract", () => {
  test("parses DE sample accurately and never leaks host/model/runtime metadata", () => {
    const parsed = parseManagedProfile(SAMPLE_DE_AGENTS_MD);
    expect(parsed).toEqual({
      rev: 2,
      employee_id: "DE-KB-PM-0001",
      standard_name: "知识库-产品经理",
      category: "DE",
      category_label: "业务/职能正式编",
      grade: "D3 组负责人",
      grade_line: "L3 需求规划与验收",
      asset_id: null,
      human_sponsor: "human_kb_owner",
      supervisor_emp_id: "DE-KB-CMD-0001",
      supervisor_alias: "知识库-团队负责人",
      mission: "负责企业知识库产品的需求调研、PRD 撰写、版本路线图与业务验收，确保研发与算法投入对齐真实业务场景。",
      dos: [
        "收集一线业务部门高频问答痛点，输出清晰、可验收的 PRD 与原型需求",
        "统筹版本排期与优先级（P0/P1/P2），协调产品设计组、应用研发组、知识治理组与检索与网关组对齐交付",
        "负责上线前业务验收（UAT）与发布说明，追踪核心留存与满意度指标",
      ],
      donts: [
        "不得跳过技术评审或安全/密级评估强行要求带病上线",
        "不得直接修改线上数据库、配置或生产代码",
      ],
      contract: "上游：人类主管 / 知识库-团队负责人；下游：知识库-UI设计师、知识库-研发负责人、知识库-检索优化负责、知识库-测试工程师。SLA：P0 需求澄清 ≤ 2 小时。",
      redline: "严禁编造用户调研数据或虚报验收通过；严禁擅自降低密级权限管控要求。",
      okrs: [
        { id: "KR1", text: "核心需求 PRD 一次评审通过率 ≥ 90%，减少因需求歧义导致的研发返工" },
        { id: "KR2", text: "版本按期交付率 ≥ 95%，上线后 14 天内核心场景采纳率持续提升" },
      ],
    });

    const json = JSON.stringify(parsed);
    expect(json).not.toContain("vdev1");
    expect(json).not.toContain("deepseek");
    expect(json).not.toContain("OpenCode");
  });

  test("parses ME sample with ASSET-GPU-* and handles zero blank lines between ## 5. and ## 6.", () => {
    const parsed = parseManagedProfile(SAMPLE_ME_AGENTS_MD);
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
    expect(parsed!.dos).toHaveLength(3);
    expect(parsed!.donts).toHaveLength(2);
    expect(parsed!.okrs).toEqual([
      { id: "KR1", text: "白天在线时段 Embedding+Rerank 综合 P99 < 120ms，可用率 ≥ 99.95%" },
      { id: "KR2", text: "夜间批处理推动本机有效卡时利用率 ≥ 72%，批次准时完工率 100%" },
    ]);

    const json = JSON.stringify(parsed);
    expect(json).not.toContain("vdev1");
    expect(json).not.toContain("deepseek");
    expect(json).not.toContain("跨节点交付回执");
  });

  test("supports TR / SYS categories and top-level node without supervisor", () => {
    const trDoc = `<!-- ANET_MANAGED_PROFILE_BEGIN rev=3 employee_id=TR-QA-0009 -->
## 1. 身份与编制
- **数字工号**：\`TR-QA-0009\`
- **标准岗位名**：\`临时压测专员\`
- **编制类别**：TR(专项临时编)
- **职级与自主权**：\`D1 执行专员\` | \`L1 受限执行\`
- **双责任人**：人类主管 \`admin\` | 上级 \`无\`
## 2. 岗位使命与职责边界
- **核心使命**：执行专项压测。
<!-- ANET_MANAGED_PROFILE_END -->`;

    const parsed = parseManagedProfile(trDoc);
    expect(parsed).not.toBeNull();
    expect(parsed!.category).toBe("TR");
    expect(parsed!.category_label).toBe("专项临时编");
    expect(parsed!.human_sponsor).toBe("admin");
    expect(parsed!.supervisor_emp_id).toBeNull();
    expect(parsed!.supervisor_alias).toBeNull();
    expect(parsed!.asset_id).toBeNull();

    const sysDoc = trDoc.replace("TR-QA-0009", "SYS-GUARD-01").replace("TR-QA-0009", "SYS-GUARD-01").replace("TR(专项临时编)", "SYS（系统编）");
    const sysParsed = parseManagedProfile(sysDoc);
    expect(sysParsed!.category).toBe("SYS");
    expect(sysParsed!.category_label).toBe("系统编");
  });

  test("handles `### 明确不做什么`, `- **不做什么**：`, standalone bold labels, and `人类直属管理`", () => {
    const headingVariant = `<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 employee_id=DE-VAR-0002 -->
## 1. 身份与编制
- **数字工号**：\`DE-VAR-0002\`
- **标准岗位名**：\`总控负责人\`
- **编制类别**：DE（业务/职能正式编）
- **双责任人**：人类主管 \`human_owner\` ｜ 上级 \`人类直属管理\`
## 2. 岗位使命与职责边界
- **核心使命**：端到端负责团队交付。
### 你负责（做什么）
1. 拆解季度目标
2. 审核发布质量
### 明确不做什么
1. 禁止绕过评审直接合并
2. 禁止输出任何密钥明文
<!-- ANET_MANAGED_PROFILE_END -->`;

    const parsedHeading = parseManagedProfile(headingVariant);
    expect(parsedHeading).not.toBeNull();
    expect(parsedHeading!.supervisor_emp_id).toBeNull();
    expect(parsedHeading!.supervisor_alias).toBeNull();
    expect(parsedHeading!.dos).toEqual(["拆解季度目标", "审核发布质量"]);
    expect(parsedHeading!.donts).toEqual(["禁止绕过评审直接合并", "禁止输出任何密钥明文"]);

    const bulletVariant = headingVariant
      .replace("### 你负责（做什么）", "- **做什么**：")
      .replace("### 明确不做什么", "- **不做什么**：");
    const parsedBullet = parseManagedProfile(bulletVariant);
    expect(parsedBullet!.dos).toEqual(["拆解季度目标", "审核发布质量"]);
    expect(parsedBullet!.donts).toEqual(["禁止绕过评审直接合并", "禁止输出任何密钥明文"]);

    const boldVariant = headingVariant
      .replace("### 你负责（做什么）", "**你负责（做什么）**：")
      .replace("### 明确不做什么", "**显式边界（明确不做什么）**：");
    const parsedBold = parseManagedProfile(boldVariant);
    expect(parsedBold!.dos).toEqual(["拆解季度目标", "审核发布质量"]);
    expect(parsedBold!.donts).toEqual(["禁止绕过评审直接合并", "禁止输出任何密钥明文"]);
  });

  test("returns null on absent, malformed, or empty managed blocks", () => {
    expect(parseManagedProfile("")).toBeNull();
    expect(parseManagedProfile("# Regular AGENTS.md\nNo managed profile here.\n")).toBeNull();
    expect(parseManagedProfile("<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 -->\n## 1. 身份\n")).toBeNull();
    expect(parseManagedProfile("<!-- ANET_MANAGED_PROFILE_END -->\n<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 -->")).toBeNull();
    expect(parseManagedProfile("<!-- ANET_MANAGED_PROFILE_BEGIN rev=1 -->\n\n<!-- ANET_MANAGED_PROFILE_END -->")).toBeNull();
  });

  test("caps oversized blocks, long fields, and long lists safely without crashing", () => {
    const hugeDos = Array.from({ length: 30 }, (_, i) => `  ${i + 1}. 职责项_${i + 1}_${"x".repeat(400)}`).join("\n");
    const hugeOkrs = Array.from({ length: 20 }, (_, i) => `- **KR${i + 1}**：目标_${i + 1}_${"y".repeat(400)}`).join("\n");
    const hugeDoc = `<!-- ANET_MANAGED_PROFILE_BEGIN rev=9 employee_id=DE-HUGE-0001 -->
## 1. 身份与编制
- **数字工号**：\`DE-HUGE-0001\`
- **标准岗位名**：\`${"名".repeat(200)}\`
- **编制类别**：DE（正式编）
## 2. 岗位使命与职责边界
- **核心使命**：${"使".repeat(1200)}
- **你负责（做什么）**：
${hugeDos}
## 5. 当期 OKR
${hugeOkrs}
<!-- ANET_MANAGED_PROFILE_END -->`;

    const parsed = parseManagedProfile(hugeDoc);
    expect(parsed).not.toBeNull();
    expect(parsed!.standard_name!.length).toBeLessThanOrEqual(120);
    expect(parsed!.mission!.length).toBeLessThanOrEqual(600);
    expect(parsed!.dos.length).toBeLessThanOrEqual(12);
    expect(parsed!.dos.every((d) => d.length <= 240)).toBe(true);
    expect(parsed!.okrs.length).toBeLessThanOrEqual(10);
    expect(parsed!.okrs.every((o) => o.text.length <= 240)).toBe(true);
  });

  test("managedProfileSnapshotField omits key completely when profile is null", () => {
    const omitted = managedProfileSnapshotField(null);
    expect(Object.keys(omitted)).toEqual([]);
    expect("managed_profile" in omitted).toBe(false);

    const parsed = parseManagedProfile(SAMPLE_DE_AGENTS_MD);
    const present = managedProfileSnapshotField(parsed);
    expect(Object.keys(present)).toEqual(["managed_profile"]);
    expect(present.managed_profile.employee_id).toBe("DE-KB-PM-0001");
  });
});

describe("createManagedProfileReader — caching, runtime filename & bounds", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anet-managed-profile-"));
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("resolves CLAUDE.md for claude runtimes and AGENTS.md for others", () => {
    expect(managedProfileFileNameForRuntime("claude")).toBe("CLAUDE.md");
    expect(managedProfileFileNameForRuntime("claude-agent-sdk")).toBe("CLAUDE.md");
    expect(managedProfileFileNameForRuntime("claude-code-cli")).toBe("CLAUDE.md");
    expect(managedProfileFileNameForRuntime("opencode")).toBe("AGENTS.md");
    expect(managedProfileFileNameForRuntime("antigravity")).toBe("AGENTS.md");
    expect(managedProfileFileNameForRuntime("codex-app-server")).toBe("AGENTS.md");
    expect(managedProfileFileNameForRuntime(undefined)).toBe("AGENTS.md");

    writeFileSync(join(dir, "CLAUDE.md"), SAMPLE_DE_AGENTS_MD, "utf8");
    writeFileSync(join(dir, "AGENTS.md"), SAMPLE_ME_AGENTS_MD, "utf8");

    const claudeReader = createManagedProfileReader({ workDir: dir, runtime: "claude" });
    const otherReader = createManagedProfileReader({ workDir: dir, runtime: "opencode" });
    expect(claudeReader.read()?.employee_id).toBe("DE-KB-PM-0001");
    expect(otherReader.read()?.employee_id).toBe("ME-KB-EMB-0001");
  });

  test("returns null silently when file is missing or lacks managed block (0 disk reads when missing)", () => {
    const reader = createManagedProfileReader({ workDir: dir, runtime: "opencode" });
    expect(reader.read()).toBeNull();
    expect(reader.read()).toBeNull();
    expect(reader.getReadCount()).toBe(0);

    writeFileSync(join(dir, "AGENTS.md"), "# Plain rules\nNo managed block.\n", "utf8");
    expect(reader.read()).toBeNull();
    expect(reader.read()).toBeNull();
    // Cached negative result: read disk once, second call served from mtime+size cache.
    expect(reader.getReadCount()).toBe(1);
  });

  test("caches by (mtimeMs, size) and hot-refreshes when file changes or is removed", () => {
    const agentsPath = join(dir, "AGENTS.md");
    writeFileSync(agentsPath, SAMPLE_DE_AGENTS_MD, "utf8");

    const reader = createManagedProfileReader({ workDir: dir, runtime: "antigravity" });
    const first = reader.read();
    expect(first?.rev).toBe(2);
    expect(first?.employee_id).toBe("DE-KB-PM-0001");
    expect(reader.getReadCount()).toBe(1);

    // Unchanged stat -> zero additional disk reads.
    expect(reader.read()?.rev).toBe(2);
    expect(reader.read()?.rev).toBe(2);
    expect(reader.getReadCount()).toBe(1);

    // Same-size edit with bumped mtime -> hot-refreshes.
    const updated = SAMPLE_DE_AGENTS_MD.replace("rev=2", "rev=3");
    writeFileSync(agentsPath, updated, "utf8");
    const future = new Date(Date.now() + 10_000);
    utimesSync(agentsPath, future, future);

    const second = reader.read();
    expect(second?.rev).toBe(3);
    expect(reader.getReadCount()).toBe(2);

    // Deleting file transitions cleanly back to null without throwing.
    unlinkSync(agentsPath);
    expect(reader.read()).toBeNull();
    expect(managedProfileSnapshotField(reader.read())).toEqual({});
  });

  test("skips oversized files (>256 KiB) via stat without reading into memory", () => {
    const agentsPath = join(dir, "AGENTS.md");
    writeFileSync(agentsPath, "a".repeat(MANAGED_PROFILE_MAX_FILE_BYTES + 1024), "utf8");

    const reader = createManagedProfileReader({ workDir: dir, runtime: "opencode" });
    expect(reader.read()).toBeNull();
    expect(reader.getReadCount()).toBe(0);
  });

  test("handles directory masquerading as AGENTS.md without throwing", () => {
    mkdirSync(join(dir, "AGENTS.md"));
    const reader = createManagedProfileReader({ workDir: dir, runtime: "opencode" });
    expect(reader.read()).toBeNull();
    expect(reader.getReadCount()).toBe(0);
  });
});

describe("cli.ts report_status config_snapshot wiring (#6140)", () => {
  test("cli.ts attaches managedProfileSnapshotField inside config_snapshot", () => {
    const cliSrc = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    expect(cliSrc).toContain("createManagedProfileReader");
    expect(cliSrc).toContain("managedProfileSnapshotField(managedProfileReader.read())");
  });
});
