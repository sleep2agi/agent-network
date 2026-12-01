import { beforeEach, describe, expect, test } from "bun:test";
import {
  accountQuotaSnapshotField,
  currentAccountQuotaHubSalt,
  ingestClaudeProviderMessage,
  ingestCodexRateLimits,
  resetAccountQuotaCollectorForTests,
  setAccountQuotaHubSalt,
  setAccountQuotaLoginState,
} from "./account-quota-collector";

const NOW = new Date("2026-12-01T03:00:00Z");
const SALT = "b".repeat(64);

beforeEach(() => resetAccountQuotaCollectorForTests());

describe("#5910 采集状态（进程内，不落盘不进日志）", () => {
  test("Claude 事件：同一窗口再次读数取较高 used_pct；不同 kind 各留一条", () => {
    expect(ingestClaudeProviderMessage({
      rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.2, resetsAt: 1796108400 },
    }, NOW)).toBe(true);
    expect(ingestClaudeProviderMessage({
      rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.8, resetsAt: 1796108400 + 3600 },
    }, NOW)).toBe(true);
    ingestClaudeProviderMessage({
      rate_limit_info: { status: "allowed", rateLimitType: "seven_day", utilization: 0.5 },
    }, NOW);
    const q = accountQuotaSnapshotField("claude")!;
    expect(q.provider).toBe("claude");
    expect(q.login_state).toBe("logged_in");
    expect(q.source).toBe("claude_rate_limit_event");
    expect(q.windows.map((w) => [w.kind, w.used_percent])).toEqual([["5h", 80], ["week", 50]]);
    // 没有账号标识 → 指纹必须是 null（不是空串，也不是假值）
    expect(q.account_fingerprint).toBeNull();
  });

  test("无关消息 / 非法读数不改变状态", () => {
    expect(ingestClaudeProviderMessage({ type: "assistant" }, NOW)).toBe(false);
    expect(ingestClaudeProviderMessage({ rate_limit_info: { rateLimitType: "five_hour", utilization: 2 } }, NOW)).toBe(false);
    expect(accountQuotaSnapshotField("claude")).toBeUndefined();
  });

  test("Codex 读数 → primary 5h / secondary week；无读数时不给空块", () => {
    expect(accountQuotaSnapshotField("codex")).toBeUndefined();
    expect(ingestCodexRateLimits({
      primary: { used_percent: 10, windowDurationMins: 300 },
      secondary: { used_percent: 55.5, windowDurationMins: 10080 },
    }, NOW)).toBe(true);
    const q = accountQuotaSnapshotField("codex")!;
    expect(q.source).toBe("codex_push");
    expect(q.windows.map((w) => [w.kind, w.used_percent])).toEqual([["5h", 10], ["week", 55.5]]);
  });

  test("盐只认 64 位小写 hex；有了盐但没有账号标识，指纹仍为 null", () => {
    setAccountQuotaHubSalt("NOT-A-SALT");
    expect(currentAccountQuotaHubSalt()).toBeNull();
    setAccountQuotaHubSalt(SALT);
    expect(currentAccountQuotaHubSalt()).toBe(SALT);
    ingestClaudeProviderMessage({
      rate_limit_info: { rateLimitType: "five_hour", utilization: 0.1 },
    }, NOW);
    expect(accountQuotaSnapshotField("claude")!.account_fingerprint).toBeNull();
  });

  test("登出清窗口与账号痕迹", () => {
    ingestCodexRateLimits({ primary: { used_percent: 10, windowDurationMins: 300 } }, NOW);
    setAccountQuotaLoginState("codex", "logged_out");
    const q = accountQuotaSnapshotField("codex")!;
    expect(q.login_state).toBe("logged_out");
    expect(q.windows).toEqual([]);
    expect(q.account_fingerprint).toBeNull();
    expect(q.account_masked).toBe("***");
  });
});

describe("接线（源码级断言，照 launched-by-cli-version 的做法）", () => {
  const src = require("node:fs").readFileSync(new URL("./cli.ts", import.meta.url), "utf8");

  test("心跳 config_snapshot 里真的摊了 account_quota", () => {
    expect(src).toContain("...accountQuotaSnapshotSpread(RUNTIME)");
    const cfg = src.indexOf("config_snapshot: configApplyDraining");
    expect(cfg).toBeGreaterThan(-1);
    expect(src.slice(cfg, cfg + 400)).toContain("accountQuotaSnapshotSpread");
  });

  test("Claude 消息循环把 rate_limit_event 喂进采集状态", () => {
    expect(src).toContain("ingestClaudeProviderMessage(m)");
  });

  test("两次 report_status 的返回体都把盐记下来", () => {
    // 注册那次 `result`、心跳那次 `heartbeatResult` 各一处；导入那一行也要在。
    expect(src).toContain("noteAccountQuotaReportResult(heartbeatResult)");
    expect(src).toContain("noteAccountQuotaReportResult(result)");
    expect(src).toContain("from \"./account-quota-collector.js\"");
  });
});
