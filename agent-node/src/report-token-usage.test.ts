// #3952 —— 节点侧把每轮的 token 用量报给 Hub。
//
// 为什么需要源码契约测试：用量上报是**旁路** —— 报不上时回合照样成功、心跳照样绿。
// 于是它漏了也没人喊（这正是它此前一直只写日志的原因）。判据只能钉在「调用点还在不在、
// 是不是挂在拿到数字之后」。
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(join(import.meta.dir, "cli.ts"), "utf8");

function fnBody(signature: string): string {
  const start = src.indexOf(signature);
  expect(start).toBeGreaterThan(-1);
  // 顶层函数以列 0 的 `}` 收尾（不数括号：签名里有对象类型字面量）
  const end = src.indexOf("\n}\n", start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end + 3);
}

describe("#3952 节点上报 token 用量", () => {
  test("上报函数存在，且失败被吞掉（不阻塞回合）", () => {
    const body = fnBody("function reportTokenUsage(");
    expect(body).toContain('callCommHub("report_token_usage"');
    expect(body).toMatch(/\.catch\(/);
    // 镜像否定：不许 await —— 记账不该让回合等待
    expect(body).not.toMatch(/await callCommHub\("report_token_usage"/);
  });

  test("ACP 主会话和短会话都用本次投递的任务、会话记账，缺少用量时不编造记录", () => {
    const report = fnBody("function reportAcpTurnUsage(");
    expect(report).toContain("if (!turnDelta) return;");
    expect(report).toContain("sessionKey: sessionKey ?? null");
    expect(report).toContain("taskId: taskId ?? null");
    expect(fnBody("async function processWithAntigravity(")).toContain("reportAcpTurnUsage(usage, taskId, boundSessionId)");
    expect(fnBody("async function processWithGrok(")).toContain("reportAcpTurnUsage(usage, taskId, activeTurnSessionId");
    const isolated = fnBody("async function runIsolatedStudioShortSession(");
    expect(isolated).toContain("reportAcpTurnUsage(usage, opts.taskId, workerSessionId)");
    expect(isolated.match(/\.\.\.accountTurn,/g)).toHaveLength(2);
    expect(isolated).not.toMatch(/(?:agy|grok)SessionId/);
  });

  test("claude 与 codex 两条路径都接了（只接一条 = 另一种运行时永远没有数据）", () => {
    expect(src).toContain("reportTokenUsage(MODEL, u.input_tokens, u.output_tokens");
    expect(src).toContain("reportTokenUsage(MODEL, outcome.usage?.input_tokens, outcome.usage?.output_tokens");
  });

  test("claude 路径把 turns / cost 一起带上（它们本来就在 result message 里）", () => {
    const idx = src.indexOf("reportTokenUsage(MODEL, u.input_tokens, u.output_tokens");
    const tail = src.slice(idx, idx + 400);
    expect(tail).toContain("turns:");
    expect(tail).toContain("costUsd:");
  });

  test("只报计数：调用点附近不出现 prompt / content / message 之类的字段", () => {
    const idx = src.indexOf("reportTokenUsage(MODEL, u.input_tokens, u.output_tokens");
    const tail = src.slice(idx, idx + 400);
    expect(tail).not.toMatch(/prompt|content|message_id|credential/i);
  });
});

// #3952 —— opencode 的用量是**累计值**：必须报增量，且首轮只对齐不报。
describe("#3952 opencode 增量上报", () => {
  test("存在「首轮只对齐」的分支，且对负数（会话重置）不报并透传 costUsd 增量", () => {
    const fn = fnBody("function reportOpencodeUsageDelta(");
    expect(fn).toContain("opencodeUsageBaseline = cur; return;");      // 首轮对齐
    expect(fn).toMatch(/dIn < 0 \|\| dOut < 0 \|\| dCache < 0/);        // 变小 = 重置 ⇒ 不报
    expect(fn).toContain("cacheReadTokens: dCache");                    // cache 单列传出
    expect(fn).toContain("costUsd: dCost");                             // #6047: cost_usd 增量透传
    expect(fn).toContain("toOpenCodeUsageHeartbeatSnapshot(");          // #6047: 同步刷新轻量心跳快照
  });

  test("轮询里真的调它（接线，不只写函数），且心跳 config_snapshot 附带 opencode_usage", () => {
    const idx = src.indexOf("async function pollOpencodeSessionModel()");
    const end = src.indexOf("\n}\n", idx);
    const body = src.slice(idx, end);
    expect(body).toContain("session.usageSnapshot?.()");
    expect(body).toContain("reportOpencodeUsageDelta(rawSession)");
    expect(body).toContain("OPENCODE_USAGE_HEARTBEAT_THROTTLE_MS");
    // 心跳 config_snapshot 仅读缓存附带纯计数 opencode_usage，绝不阻塞
    expect(src).toContain('RUNTIME === "opencode" && OPENCODE_GENERATION === "v2" && opencodeUsageHeartbeatSnapshot');
    expect(src).toContain("opencode_usage: opencodeUsageHeartbeatSnapshot");
    // costUsd 负增量（会话切换/重置）同样不报负数
    const fn = fnBody("function reportOpencodeUsageDelta(");
    expect(fn).toContain("dCost !== undefined && dCost < 0");
    // 回合结束后非阻塞刷新用量，不 await
    const procIdx = src.indexOf("async function processWithOpencode(");
    const procEnd = src.indexOf("async function ensureOpencodeCopresenceRuntime()", procIdx);
    const procBody = src.slice(procIdx, procEnd);
    expect(procBody).toContain("void pollOpencodeSessionModel().catch(");
    expect(procBody).not.toContain("await pollOpencodeSessionModel(");
  });
});

describe("Codex & Claude context_usage and missing Codex lanes token reporting", () => {
  test("codex-stdio, codex-app-server, codex-sdk, and claude all wire context usage snapshots and token reporting", () => {
    const stdioBody = fnBody("async function processWithCodexStdio(");
    expect(stdioBody).toContain("reportCodexTurnUsage(codexStdioThreadId, outcome.tokenUsage");

    const appSrvBody = fnBody("async function processWithCodexAppServer(");
    expect(appSrvBody).toContain("reportCodexTurnUsage(session.bridge.getThreadId() || session.threadId, latestCodexAppServerTokenUsage");

    const codexSdkBody = fnBody("async function processWithCodex(");
    expect(codexSdkBody).toContain("reportCodexTurnUsage(codexThread.id, null, { reportAudit: false })");

    const claudeBody = fnBody("async function processWithClaude(");
    expect(claudeBody).toContain("extractClaudeAssistantContextTokens(m)");
    expect(claudeBody).toContain("recordClaudeContextUsage(m, lastAssistantContextTokens, lastAssistantModel)");

    // Heartbeat config_snapshot carries context_usage + back-compat opencode_usage mirror from memory cache
    expect(src).toContain("context_usage: runtimeContextUsageHeartbeatSnapshot, opencode_usage: runtimeContextUsageHeartbeatSnapshot");
  });
});
