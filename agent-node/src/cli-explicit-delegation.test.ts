import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import {
  extractExplicitDelegation,
  inspectExplicitDelegation,
} from "./explicit-delegation";

describe("extractExplicitDelegation", () => {
  it("matches send_task alias/task call", () => {
    expect(extractExplicitDelegation('send_task(alias="通信SDK牛", task="review code")'))
      .toEqual({ alias: "通信SDK牛", childTask: "review code" });
  });

  it("matches mcp send_task positional call", () => {
    expect(extractExplicitDelegation('mcp_commhub__send_task("通信SDK牛", "review code")'))
      .toEqual({ alias: "通信SDK牛", childTask: "review code" });
  });

  it("matches 给 X 发任务", () => {
    expect(extractExplicitDelegation("给 通信SDK牛 发任务：review code"))
      .toEqual({ alias: "通信SDK牛", childTask: "review code" });
  });

  it("matches 和 X 沟通一下", () => {
    expect(extractExplicitDelegation("你和通信SDK牛沟通一下，看 Phase 1 进度"))
      .toEqual({ alias: "通信SDK牛", childTask: "看 Phase 1 进度" });
  });

  it("matches bare 和 X 沟通一下", () => {
    expect(extractExplicitDelegation("你和 A站助手 沟通一下"))
      .toEqual({ alias: "A站助手", childTask: "你和 A站助手 沟通一下" });
  });

  it("matches 和 X send_task 一下", () => {
    expect(extractExplicitDelegation("你和 通信牛 send_task 一下，确认 broaden wrapper 状态"))
      .toEqual({ alias: "通信牛", childTask: "确认 broaden wrapper 状态" });
  });

  it("matches 和 X send_task 一下 with no punctuation before body", () => {
    expect(extractExplicitDelegation("你和 通信牛 send_task 一下说你上线了"))
      .toEqual({ alias: "通信牛", childTask: "说你上线了" });
  });

  it("matches bare 和 X send_task 一下", () => {
    expect(extractExplicitDelegation("你和 通信牛 send_task 一下"))
      .toEqual({ alias: "通信牛", childTask: "你和 通信牛 send_task 一下" });
  });

  it("matches 让 X 做", () => {
    expect(extractExplicitDelegation("让 通信牛 review #189"))
      .toEqual({ alias: "通信牛", childTask: "review #189" });
  });

  it("matches 交给 X", () => {
    expect(extractExplicitDelegation("交给 测试马：跑 5-case smoke"))
      .toEqual({ alias: "测试马", childTask: "跑 5-case smoke" });
  });

  it("does not match no alias", () => {
    expect(extractExplicitDelegation("你帮我总结一下")).toBeNull();
    // #1104 —— 散文中间提到「让/请 X …」不是派单(真实父派单的原文片段,曾各自产出一条幽灵任务)。
    expect(extractExplicitDelegation("这次改动的价值在于它能让 节点丙 免于一次会丢授权的重启,请按这个方案执行。")).toBeNull();
    expect(extractExplicitDelegation("结论已写在 PR 里,后续如果有疑问请 节点丁 确认一下再合并。")).toBeNull();
    // 但真正的祈使派单(开头 / 行首)照旧
    expect(extractExplicitDelegation("让 通信牛 review #189")).toEqual({ alias: "通信牛", childTask: "review #189" });
    expect(extractExplicitDelegation("先看下面。\n请 测试马 跑一遍 5-case smoke")).toEqual({ alias: "测试马", childTask: "跑一遍 5-case smoke" });
  });

  it("does not match normal Q&A", () => {
    expect(extractExplicitDelegation("Grok runtime 是什么")).toBeNull();
  });

  // ─── #201 Layer 2 broaden — three new shapes Vincent hit in 6229 UAT ───
  // Grok 节点 sees these directly because the wrapper missed them, then
  // dies on the defensive prompt. After this broaden + Layer 1+3 prompt
  // softening, agent-node short-circuits to commhub_send_task before Grok.

  it("matches bare send_task <alias> <task> (MCP-like)", () => {
    expect(extractExplicitDelegation("send_task 总指挥 你好"))
      .toEqual({ alias: "总指挥", childTask: "你好" });
  });

  it("matches bare send_task with multi-word task body", () => {
    expect(extractExplicitDelegation("send_task 通信牛 请 review #189 broaden 进度"))
      .toEqual({ alias: "通信牛", childTask: "请 review #189 broaden 进度" });
  });

  it("matches 你去给 X 打个招呼", () => {
    expect(extractExplicitDelegation("你去给 总指挥 打个招呼"))
      .toEqual({ alias: "总指挥", childTask: "打个招呼" });
  });

  it("matches 你去给 X with longer body", () => {
    expect(extractExplicitDelegation("你去给 测试马 跑一遍 5-case smoke 验证 ntok flow"))
      .toEqual({ alias: "测试马", childTask: "跑一遍 5-case smoke 验证 ntok flow" });
  });

  it("matches 给 X 发个消息 BODY (verb-suffix stripped)", () => {
    expect(extractExplicitDelegation("给 通信牛 发个消息 询问 review 状态"))
      .toEqual({ alias: "通信牛", childTask: "询问 review 状态" });
  });

  it("matches 给 X 发 BODY (bare verb)", () => {
    expect(extractExplicitDelegation("给 总指挥 发 你好"))
      .toEqual({ alias: "总指挥", childTask: "你好" });
  });

  it("matches 给 X 沟通一下 BODY", () => {
    expect(extractExplicitDelegation("给 工程马 沟通一下 envRef preview.4 测试状态"))
      .toEqual({ alias: "工程马", childTask: "envRef preview.4 测试状态" });
  });

  it("matches 给 X 说 BODY", () => {
    expect(extractExplicitDelegation("给 通信SDK牛 说 #201 已修, 等你 review"))
      .toEqual({ alias: "通信SDK牛", childTask: "#201 已修, 等你 review" });
  });

  it("matches 给 X 发任务 (regression — specific pattern still wins)", () => {
    // Defense: ensures the more-specific `给 X 发任务/派任务/send_task` pattern
    // still wins for its dedicated form so behaviour is unchanged for users
    // who already learned this syntax (#189 broaden chain). Pattern ordering
    // puts the specific 发任务 form before the generic 发/说/沟通/打 form.
    expect(extractExplicitDelegation("给 通信SDK牛 发任务：review code"))
      .toEqual({ alias: "通信SDK牛", childTask: "review code" });
  });

  // Trade-off note: the bare `send_task <alias> <task>` pattern is
  // intentionally greedy because Vincent's UAT typings have no quotes /
  // commas / parens to disambiguate. Prose like "send_task 是 …" will be
  // parsed as delegate-to-`是`, which commhub then rejects ("alias not
  // found"); the failure is loud and recoverable. Better than the previous
  // failure mode (Grok seeing the raw text and dying on the defensive
  // prompt — #201 root cause).
});

describe("#6395 compound pure-text delegation & local-work safety boundary", () => {
  it("matches unambiguous pure-text compound relays (quoted/colon 把/将, polite prefixes, 告诉/转告/通知/转交给)", () => {
    expect(extractExplicitDelegation("把「PR #4359 已合入，可以开始 PR5」发给 小苹果公众号鸽"))
      .toEqual({ alias: "小苹果公众号鸽", childTask: "PR #4359 已合入，可以开始 PR5" });
    expect(extractExplicitDelegation('请帮我将"今天下午 3 点同步进度"转告给通信牛。'))
      .toEqual({ alias: "通信牛", childTask: "今天下午 3 点同步进度" });
    expect(extractExplicitDelegation("把以下消息发给 小苹果公众号鸽：今晚 8 点前同步排期"))
      .toEqual({ alias: "小苹果公众号鸽", childTask: "今晚 8 点前同步排期" });
    expect(extractExplicitDelegation("请把这句话转告给通信牛：测试已全绿"))
      .toEqual({ alias: "通信牛", childTask: "测试已全绿" });
    expect(extractExplicitDelegation("请转告 通信牛：PR #4359 已合入"))
      .toEqual({ alias: "通信牛", childTask: "PR #4359 已合入" });
    expect(extractExplicitDelegation("帮我通知小苹果公众号鸽：可以开始写稿"))
      .toEqual({ alias: "小苹果公众号鸽", childTask: "可以开始写稿" });
    expect(extractExplicitDelegation("请帮我给 通信牛 发个消息：确认 #6395 CI 状态"))
      .toEqual({ alias: "通信牛", childTask: "确认 #6395 CI 状态" });
    expect(extractExplicitDelegation("转交给小苹果公众号鸽：请确认本周排期"))
      .toEqual({ alias: "小苹果公众号鸽", childTask: "请确认本周排期" });
    expect(extractExplicitDelegation("帮我让 通信牛 review #6395"))
      .toEqual({ alias: "通信牛", childTask: "review #6395" });
    expect(extractExplicitDelegation("请 通信牛：确认 PR #4359 状态"))
      .toEqual({ alias: "通信牛", childTask: "确认 PR #4359 状态" });
    expect(extractExplicitDelegation("给通信SDK牛发任务：review code"))
      .toEqual({ alias: "通信SDK牛", childTask: "review code" });
  });

  it("NEVER intercepts #6378 local research/material/file delivery tasks (must fall through to LLM + commhub_upload)", () => {
    const cases: Array<[string, string]> = [
      ["把本地调研素材发给小苹果公众号鸽", "local_file_or_artifact_delivery"],
      ["把本地调研素材发给 小苹果公众号鸽", "local_file_or_artifact_delivery"],
      ["将本地调研素材转交给小苹果公众号鸽", "local_file_or_artifact_delivery"],
      ["给 小苹果公众号鸽 发 本地调研素材", "local_file_or_artifact_delivery"],
      ["你去给 小苹果公众号鸽 把本地调研素材发过去", "local_file_or_artifact_delivery"],
      ["把调研报告发给小苹果公众号鸽", "local_file_or_artifact_delivery"],
      ["把刚才的会议纪要转交给 通信牛", "local_file_or_artifact_delivery"],
      ["帮我把 skydive_analysis/skydive_deep_research_brief.md 发给小苹果公众号鸽", "file_path_or_extension"],
      ["把「./skydive_analysis/brief.md」发给 小苹果公众号鸽", "file_path_or_extension"],
      ["给 小苹果公众号鸽 发个消息：请查收 report.pdf", "file_path_or_extension"],
      ["请把 /work/reports/summary.md 转给 通信牛", "file_path_or_extension"],
    ];
    for (const [prompt, expectedReason] of cases) {
      expect(extractExplicitDelegation(prompt), prompt).toBeNull();
      expect(inspectExplicitDelegation(prompt), prompt).toEqual({
        kind: "bypassed_local_work",
        reason: expectedReason,
      });
    }
  });

  it("NEVER intercepts multi-step prerequisite work (先汇总/整理/分析再发给 X) or attachment/upload instructions", () => {
    const multiStep = [
      "先汇总一下本周进展，再发给 小苹果公众号鸽：请查收",
      "先分析一下最新数据，再给 通信牛 发 结论",
      "先帮我读取并整理本地调研素材，然后发给 小苹果公众号鸽：这是最新素材",
      "整理完调研素材后交给 小苹果公众号鸽：写公众号推文",
      "先读取本地调研素材并整理要点。\n请 小苹果公众号鸽 接收最新素材",
    ];
    for (const prompt of multiStep) {
      expect(extractExplicitDelegation(prompt), prompt).toBeNull();
      expect(inspectExplicitDelegation(prompt).kind, prompt).toBe("bypassed_local_work");
    }

    const attachmentTasks = [
      "给 小苹果公众号鸽 发任务：请看附件\n\n[飞书附件 — 已下载到本地]\n  - /work/a.png (file_id=abc123)",
      "请先用 upload_file 上传后发给 小苹果公众号鸽：完成",
      "把本地调研素材作为附件发给 小苹果公众号鸽",
      "send_task 小苹果公众号鸽 请看图\n\n[飞书附件 — 已下载到本地]\n  - /work/a.png (file_id=abc123)",
    ];
    for (const prompt of attachmentTasks) {
      expect(extractExplicitDelegation(prompt), prompt).toBeNull();
      expect(inspectExplicitDelegation(prompt), prompt).toEqual({
        kind: "bypassed_local_work",
        reason: "attachment_or_upload_intent",
      });
    }
  });

  it("NEVER intercepts unquoted ambiguous nouns, mid-prose mentions, or non-alias polite phrases", () => {
    const safeNoMatch = [
      "把那个东西发给小苹果公众号鸽",
      "刚才发给 通信牛，他还没回复，帮我看看原因",
      "请 帮我 总结一下",
      "请 把这段话优化一下",
      "先总结一下我们刚刚讨论的重点",
    ];
    for (const prompt of safeNoMatch) {
      expect(extractExplicitDelegation(prompt), prompt).toBeNull();
    }
  });

  it("cli.ts passes runtimeTask + hasAttachments guard to tryHandleExplicitDelegation", () => {
    const cli = readFileSync(join(import.meta.dir, "cli.ts"), "utf8");
    expect(cli).toContain("tryHandleExplicitDelegation(runtimeTask, from, taskId, false, { hasAttachments: Boolean(images?.length || studioContext?.attachments) })");
    expect(cli).toContain('if (opts?.hasAttachments)');
  });
});
