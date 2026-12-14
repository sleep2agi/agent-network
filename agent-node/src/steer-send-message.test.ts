// #4685 / #6243 — send_message(steer:true) 接线检查，实际任务回件由 test827 验证。
// 钉住：meta.delivery==="steer" 的消息必须走 runtime.steer，而不是排队 / 丢弃。
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("steer 消息必须并进当前轮次（不排队、不丢弃）", () => {
  const src = readFileSync(join(import.meta.dir, "cli.ts"), "utf8");

  test("wantsSteer 只认 meta.delivery==='steer'", () => {
    expect(src).toContain('meta?.delivery === "steer"');
  });

  test("message 消费里有 steer 分支，且调 session.steer", () => {
    const work = src.slice(src.indexOf("async function processInbox()"), src.indexOf("async function deliverOpencodeSteer("));
    expect(work).not.toContain("deliverOpencodeSteer(msg)");
    const fast = src.slice(src.indexOf("async function processOpencodeCopresenceMessages()"), src.indexOf("function scheduleWorkInboxDrain()"));
    expect(fast).toContain("if (wantsSteer(msg))");
    expect(fast).toContain("await deliverOpencodeSteer(msg)");
    expect(fast.indexOf("await deliverOpencodeSteer(msg)")).toBeLessThan(fast.indexOf("await ackMessage(msg.id)"));
    const block = src.slice(src.indexOf("async function deliverOpencodeSteer("), src.indexOf("async function processOpencodeCopresenceMessages()"));
    expect(block).toContain("session.steer(");
    expect(block).toContain("delivered: \"steer\"");
    expect(block).toContain('steer ${JSON.stringify(outcome)}');
  });

  test("没有在跑的一轮 / 不支持时判 missed（丢弃，不静默）", () => {
    const i = src.indexOf('async function deliverOpencodeSteer(');
    const block = src.slice(i, i + 1200);
    expect(block).toContain('delivered: "missed", reason: "no-running-turn"');
  });

  test("#6162 codex-app-server 开放 turn_steer_capable 并接入安全客户端 steer 通道", () => {
    expect(src).toContain("turn_steer_capable: opencodeCopresence || codexAppServer");
    const i = src.indexOf('if ((msg.type || "task") === "message" && RUNTIME === "codex-app-server" && wantsSteer(msg))');
    expect(i).toBeGreaterThan(-1);
    expect(src.slice(i, i + 200)).toContain("handleCodexClientSteerMessage(msg)");
    expect(src).toContain("session.steerActiveTurn(");
    expect(src).toContain("codexSession?.steerController?.beginInterrupt(codexTurnId)");
  });
});
