import { beforeEach, describe, expect, test } from "bun:test";
import {
  accountQuotaSnapshotField,
  accountQuotaSnapshotSpread,
  currentAccountQuotaHubSalt,
  ingestClaudeProviderMessage,
  ingestCodexRateLimits,
  consumeAccountQuotaSaltRefresh,
  noteAccountQuotaReportResult,
  resetAccountQuotaCollectorForTests,
  setAccountQuotaIdentity,
  setAccountQuotaLoginState,
  windowExpired,
} from "./account-quota-collector";

const NOW = new Date("2026-12-01T03:00:00Z");
const SALT = "b".repeat(64);
const SALT2 = "c".repeat(64);
const ID = { serverUrl: "https://hub.example", networkId: "net_1" };

beforeEach(() => resetAccountQuotaCollectorForTests());

function claudeEvent(over: Record<string, unknown> = {}) {
  return {
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.5, ...over },
  };
}

describe("#5910 盐的生命周期（说明 1）", () => {
  test("只写合法盐；无盐 / 非法盐的返回体不动旧盐", () => {
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    expect(currentAccountQuotaHubSalt()).toBe(SALT);
    noteAccountQuotaReportResult({ quota_salt: null }, ID);
    noteAccountQuotaReportResult({ quota_salt: "short" }, ID);
    noteAccountQuotaReportResult({}, ID);
    noteAccountQuotaReportResult(undefined, ID);
    expect(currentAccountQuotaHubSalt()).toBe(SALT);
  });

  test("换 Hub 或换网络才清盐（来源变了先清，再按新返回体写）", () => {
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    noteAccountQuotaReportResult({}, { ...ID, networkId: "net_2" });
    expect(currentAccountQuotaHubSalt()).toBeNull();
    noteAccountQuotaReportResult({ quota_salt: SALT2 }, { ...ID, networkId: "net_2" });
    expect(currentAccountQuotaHubSalt()).toBe(SALT2);
    // 回到旧网络：来源不同 ⇒ 清盐（再收到返回体才会重新写）
    noteAccountQuotaReportResult({}, ID);
    expect(currentAccountQuotaHubSalt()).toBeNull();
  });
});

describe("#5910 读数时效（说明 2）", () => {
  test("resets_at 已过的窗口不上报", () => {
    ingestClaudeProviderMessage(claudeEvent({ resetsAt: "2026-11-01T05:00:00Z", utilization: 1, status: "rejected" }), new Date("2026-11-01T04:00:00Z"));
    // 读数发生在 resets 之前，但现在是 12-01：这条窗口早该消失（可以留「已登录、无窗口」的壳）
    expect(accountQuotaSnapshotField("claude", { now: NOW })?.windows ?? []).toEqual([]);
  });

  test("resets_at 为空：5h 超过 5 小时、week 超过 7 天不再上报", () => {
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.4 }), new Date("2026-11-30T20:00:00Z"));
    expect(accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T00:00:00Z") })?.windows).toHaveLength(1);
    expect(accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T02:00:00Z") })?.windows ?? []).toEqual([]);
    resetAccountQuotaCollectorForTests();
    ingestClaudeProviderMessage({
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "seven_day", utilization: 0.4 },
    }, new Date("2026-11-20T00:00:00Z"));
    expect(accountQuotaSnapshotField("claude", { now: new Date("2026-11-26T00:00:00Z") })?.windows).toHaveLength(1);
    expect(accountQuotaSnapshotField("claude", { now: new Date("2026-11-28T00:00:00Z") })?.windows ?? []).toEqual([]);
  });

  test("外层 observed_at 用读数时间，不是查询时的 now", () => {
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    const q = accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T03:00:30Z") })!;
    expect(q.observed_at).toBe("2026-12-01T03:00:00Z");
  });

  test("windowExpired 的边界", () => {
    const w = { kind: "5h" as const, used_percent: 1, resets_at: null, status: "ok" as const, observed_at: "2026-12-01T00:00:00Z" };
    expect(windowExpired(w, Date.parse("2026-12-01T04:59:59Z"))).toBe(false);
    expect(windowExpired(w, Date.parse("2026-12-01T05:00:01Z"))).toBe(true);
  });
});

describe("#5910 同窗口合并（说明 3）", () => {
  test("allowed 0.9 → rejected（不带 utilization）：status=exhausted、百分比保持 90", () => {
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.9 }), new Date("2026-12-01T03:00:00Z"));
    ingestClaudeProviderMessage(claudeEvent({ status: "rejected" }), new Date("2026-12-01T03:05:00Z"));
    const q = accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T03:06:00Z") })!;
    expect(q.windows[0].status).toBe("exhausted");
    expect(q.windows[0].used_percent).toBe(90);
    expect(q.observed_at).toBe("2026-12-01T03:05:00Z");
  });

  test("先后顺序反过来（rejected 在前、allowed 在后）仍保持 exhausted", () => {
    ingestClaudeProviderMessage(claudeEvent({ status: "rejected", utilization: null }), new Date("2026-12-01T03:00:00Z"));
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.2 }), new Date("2026-12-01T03:05:00Z"));
    const q = accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T03:06:00Z") })!;
    expect(q.windows[0].status).toBe("exhausted");
    expect(q.windows[0].used_percent).toBe(20);
  });

  test("exhausted 但没有百分比：不补 100", () => {
    ingestClaudeProviderMessage({
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", status: "rejected" },
    }, NOW);
    expect(accountQuotaSnapshotField("claude", { now: NOW })!.windows[0].used_percent).toBeNull();
  });
});

describe("#5910 runtime / 账号门控与明确清空（说明 4）", () => {
  test("只收 type=rate_limit_event；其它 type 与异常都不影响", () => {
    expect(ingestClaudeProviderMessage({ type: "user", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.5 } }, NOW)).toBe(false);
    const throwing = { type: "rate_limit_event" };
    Object.defineProperty(throwing, "rate_limit_info", { get() { throw new Error("boom"); } });
    expect(ingestClaudeProviderMessage(throwing, NOW)).toBe(false);
    expect(() => ingestClaudeProviderMessage(null, NOW)).not.toThrow();
    expect(accountQuotaSnapshotField("claude", { now: NOW })).toBeUndefined();
  });

  test("进程第一次带快照的上报：没读数明确报 null；之后省略", () => {
    expect(accountQuotaSnapshotSpread("claude")).toEqual({ account_quota: null });
    expect(accountQuotaSnapshotSpread("claude")).toEqual({});
    resetAccountQuotaCollectorForTests();
    expect(accountQuotaSnapshotSpread("grok")).toEqual({ account_quota: null });
    expect(accountQuotaSnapshotSpread("grok")).toEqual({});
  });

  test("有无读数都按读数给出快照，时钟不再是 now", () => {
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    const spread = accountQuotaSnapshotSpread("claude", { now: new Date("2026-12-01T03:10:00Z") });
    expect(spread.account_quota?.observed_at).toBe("2026-12-01T03:00:00Z");
  });

  test("API Key / 自定义 base URL：provider=api_key、无窗口", () => {
    const spread = accountQuotaSnapshotSpread("claude", { apiKeyMode: true });
    expect(spread.account_quota?.provider).toBe("api_key");
    expect(spread.account_quota?.windows).toEqual([]);
  });

  test("换账号先清窗口；默认 login_state 是 unknown；改登录态不改 source", () => {
    setAccountQuotaIdentity("claude", "acct-1");
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    expect(accountQuotaSnapshotField("claude", { now: NOW })!.windows).toHaveLength(1);
    setAccountQuotaIdentity("claude", "acct-2");
    expect(accountQuotaSnapshotField("claude", { now: NOW })?.windows ?? []).toEqual([]);

    resetAccountQuotaCollectorForTests();
    expect(accountQuotaSnapshotField("codex", { now: NOW })).toBeUndefined();
    ingestCodexRateLimits({ primary: { used_percent: 10, windowDurationMins: 300 } }, NOW);
    const before = accountQuotaSnapshotField("codex", { now: NOW })!;
    expect(before.source).toBe("codex_push");
    setAccountQuotaLoginState("codex", "logged_in");
    expect(accountQuotaSnapshotField("codex", { now: NOW })!.source).toBe("codex_push");
  });
});

describe("#5910 假 Hub 心跳（真 HTTP 往返，不是字面量对象）", () => {
  test("成功返回体的盐写入；失败/空返回体不清盐", async () => {
    let mode: "ok" | "fail" = "ok";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        if (mode === "fail") return new Response(JSON.stringify({ ok: false, error: "down" }), { status: 500, headers: { "content-type": "application/json" } });
        return Response.json({ ok: true, quota_salt: SALT });
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const okBody = await (await fetch(`${url}/mcp`)).json();
      noteAccountQuotaReportResult(okBody, ID);
      expect(currentAccountQuotaHubSalt()).toBe(SALT);
      mode = "fail";
      const failResp = await fetch(`${url}/mcp`);
      let failBody: unknown = null;
      try { failBody = await failResp.json(); } catch { failBody = null; }
      noteAccountQuotaReportResult(failBody, ID);
      expect(currentAccountQuotaHubSalt()).toBe(SALT);
    } finally {
      server.stop(true);
    }
  });
});

describe("#5910 说明 b：拿到盐后补报一次", () => {
  test("之前没盐、已有读数 ⇒ 返回一次 true（之后 false）", () => {
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    expect(consumeAccountQuotaSaltRefresh()).toBe(true);
    expect(consumeAccountQuotaSaltRefresh()).toBe(false);
  });

  test("没有读数时不补报；已经有盐时也不补报", () => {
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    expect(consumeAccountQuotaSaltRefresh()).toBe(false);
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    expect(consumeAccountQuotaSaltRefresh()).toBe(false);
  });
});
