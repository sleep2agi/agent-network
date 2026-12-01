import { beforeEach, describe, expect, test } from "bun:test";
import {
  accountQuotaSnapshotField,
  accountQuotaSnapshotSpread,
  confirmAccountQuotaSnapshotDelivered,
  consumeAccountQuotaSaltRefresh,
  currentAccountQuotaHubSalt,
  ingestClaudeAccountInfo,
  ingestClaudeProviderMessage,
  noteAccountQuotaReportResult,
  resetAccountQuotaCollectorForTests,
  setAccountQuotaLoginState,
  windowExpired,
} from "./account-quota-collector";

const NOW = new Date("2026-12-01T03:00:00Z");
const SALT = "b".repeat(64);
const SALT2 = "c".repeat(64);
const ID = { serverUrl: "https://hub.example", networkId: "net_1" };
const ID2 = { serverUrl: "https://hub.example", networkId: "net_2" };

beforeEach(() => resetAccountQuotaCollectorForTests());

function claudeEvent(over: Record<string, unknown> = {}) {
  return {
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.5, ...over },
  };
}

describe("#5910 说明 a：盐按来源分开存", () => {
  test("两个 Hub/网络各存各的；无盐返回不清；非法盐不接受", () => {
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    noteAccountQuotaReportResult({ quota_salt: SALT2 }, ID2);
    expect(currentAccountQuotaHubSalt(ID)).toBe(SALT);
    expect(currentAccountQuotaHubSalt(ID2)).toBe(SALT2);
    // 不指定来源且有两个来源时，不猜
    expect(currentAccountQuotaHubSalt()).toBeNull();
    noteAccountQuotaReportResult({}, ID);
    noteAccountQuotaReportResult({ quota_salt: "short" }, ID);
    expect(currentAccountQuotaHubSalt(ID)).toBe(SALT);
  });

  test("拿到盐之前已有读数 ⇒ 补报一次；没有读数不补报", () => {
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    expect(consumeAccountQuotaSaltRefresh()).toBe(true);
    expect(consumeAccountQuotaSaltRefresh()).toBe(false);

    resetAccountQuotaCollectorForTests();
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    expect(consumeAccountQuotaSaltRefresh()).toBe(false);
  });
});

describe("#5910 说明 b：过期与「完整对象」", () => {
  test("用当前时间 vs resets_at：上月的窗口现在不再上报，但对象还在（windows=[]）", () => {
    ingestClaudeProviderMessage(claudeEvent({ utilization: 1, status: "rejected", resetsAt: 1793518800 }), new Date("2026-11-01T04:00:00Z"));
    const q = accountQuotaSnapshotField("claude", { now: NOW })!;
    expect(q.windows).toEqual([]);
    expect(q.login_state).toBe("logged_in");
  });

  test("account 档没有 resets_at：24 小时后过期", () => {
    const w = { kind: "account" as const, used_percent: 10, resets_at: null, status: "ok" as const, observed_at: "2026-12-01T00:00:00Z" };
    expect(windowExpired(w, Date.parse("2026-12-01T23:59:00Z"))).toBe(false);
    expect(windowExpired(w, Date.parse("2026-12-02T00:01:00Z"))).toBe(true);
  });

  test("首次 null 以返回 ok 为准：失败下次再报，成功后省略", () => {
    expect(accountQuotaSnapshotSpread("claude")).toEqual({ account_quota: null });
    confirmAccountQuotaSnapshotDelivered(false);
    expect(accountQuotaSnapshotSpread("claude")).toEqual({ account_quota: null });
    confirmAccountQuotaSnapshotDelivered(true);
    expect(accountQuotaSnapshotSpread("claude")).toEqual({});
    // 不支持 runtime 同样只报 null，不猜 provider
    resetAccountQuotaCollectorForTests();
    expect(accountQuotaSnapshotSpread("opencode")).toEqual({ account_quota: null });
  });

  test("有过读数 ⇒ 每次都给完整对象（哪怕窗口已过期）", () => {
    ingestClaudeProviderMessage(claudeEvent(), new Date("2026-11-01T00:00:00Z"));
    const spread = accountQuotaSnapshotSpread("claude", { now: NOW });
    expect(spread.account_quota).toBeTruthy();
    expect((spread.account_quota as any).windows).toEqual([]);
    expect(accountQuotaSnapshotSpread("claude", { now: NOW })).toEqual(spread);
  });

  test("外层 observed_at 用读数时间", () => {
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    const q = accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T03:10:00Z") })!;
    expect(q.observed_at).toBe("2026-12-01T03:00:00Z");
  });
});

describe("#5910 说明 c：合并与身份", () => {
  test("同一窗口：新事件为准（rejected 不带百分比 → status=exhausted、沿用 90）", () => {
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.9, resetsAt: 1796110000 }), NOW);
    ingestClaudeProviderMessage(claudeEvent({ status: "rejected", utilization: null, resetsAt: 1796110060 }), new Date("2026-12-01T03:05:00Z"));
    const w = accountQuotaSnapshotField("claude", { now: NOW })!.windows[0];
    expect(w.status).toBe("exhausted");
    expect(w.used_percent).toBe(90);
  });

  test("不同窗口（resets 差 >2 分钟）取新的，不混算", () => {
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.9, resetsAt: 1796100000 }), NOW);
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.1, resetsAt: 1796120000 }), NOW);
    const w = accountQuotaSnapshotField("claude", { now: NOW })!.windows[0];
    expect(w.used_percent).toBe(10);
    expect(w.resets_at).toBe("2026-12-01T10:13:20Z");
  });

  test("换账号（AccountInfo 里的 email 变了）先清窗口", () => {
    ingestClaudeAccountInfo({ email: "a@example.com", organization: "org" });
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    expect(accountQuotaSnapshotField("claude", { now: NOW })!.windows).toHaveLength(1);
    ingestClaudeAccountInfo({ email: "b@example.com", organization: "org" });
    expect(accountQuotaSnapshotField("claude", { now: NOW })!.windows).toEqual([]);
  });

  test("新事件为准：rejected 之后 allowed（带百分比）⇒ status 回到 ok、用新百分比", () => {
    ingestClaudeProviderMessage(claudeEvent({ status: "rejected", utilization: null }), new Date("2026-12-01T03:00:00Z"));
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.2 }), new Date("2026-12-01T03:05:00Z"));
    const w = accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T03:06:00Z") })!.windows[0];
    expect(w.status).toBe("ok");
    expect(w.used_percent).toBe(20);
  });

  test("合并前先丢过期旧窗口：新事件不带 resets 时不继承过期的重置时间与 exhausted", () => {
    // resets = 2026-12-01T05:00:00Z
    ingestClaudeProviderMessage(claudeEvent({ status: "rejected", utilization: 1, resetsAt: 1796101200 }), new Date("2026-12-01T03:00:00Z"));
    expect(accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T05:30:00Z") })!.windows).toEqual([]);
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.3 }), new Date("2026-12-01T05:30:00Z"));
    const w = accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T05:31:00Z") })!.windows[0];
    expect(w.status).toBe("ok");
    expect(w.used_percent).toBe(30);
    expect(w.resets_at).toBeNull();
  });
});

describe("#5910 说明 d/e：只收 Claude 事件、api_key 判据", () => {
  test("只收 type=rate_limit_event；其它 type 与异常不影响", () => {
    expect(ingestClaudeProviderMessage({ type: "user", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.5 } }, NOW)).toBe(false);
    const throwing = { type: "rate_limit_event" };
    Object.defineProperty(throwing, "rate_limit_info", { get() { throw new Error("boom"); } });
    expect(ingestClaudeProviderMessage(throwing, NOW)).toBe(false);
    expect(() => ingestClaudeProviderMessage(null, NOW)).not.toThrow();
    expect(accountQuotaSnapshotField("claude", { now: NOW })).toBeUndefined();
  });

  test("AccountInfo：apiProvider 非 firstParty / apiKeySource ⇒ api_key，无窗口", () => {
    ingestClaudeAccountInfo({ apiProvider: "openrouter", email: "a@example.com" });
    const q = accountQuotaSnapshotField("api_key", { now: NOW })!;
    expect(q.provider).toBe("api_key");
    expect(q.windows).toEqual([]);
    expect(accountQuotaSnapshotSpread("claude", { now: NOW }).account_quota?.provider).toBe("api_key");
  });

  test("AccountInfo：字段缺失 ⇒ unknown，不当成已登录；有 email ⇒ 指纹", () => {
    ingestClaudeAccountInfo({});
    expect(accountQuotaSnapshotField("claude", { now: NOW })).toBeUndefined();
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    ingestClaudeAccountInfo({ email: "  A@Example.com ", organization: "Org" });
    const q = accountQuotaSnapshotField("claude", { now: NOW })!;
    expect(q.login_state).toBe("logged_in");
    expect(q.account_masked).toBe("***@Example.com");
    expect(q.account_fingerprint).toMatch(/^[0-9a-f]{16}$/);
    // 没有 email ⇒ 指纹 null
    resetAccountQuotaCollectorForTests();
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    ingestClaudeAccountInfo({ organization: "Org" });
    expect(accountQuotaSnapshotField("claude", { now: NOW })?.account_fingerprint ?? null).toBeNull();
  });

  test("登出清窗口与账号痕迹；改登录态不覆盖 source", () => {
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    const before = accountQuotaSnapshotField("claude", { now: NOW })!;
    expect(before.source).toBe("claude_rate_limit_event");
    setAccountQuotaLoginState("claude", "logged_out");
    const after = accountQuotaSnapshotField("claude", { now: NOW })!;
    expect(after.windows).toEqual([]);
    expect(after.account_fingerprint).toBeNull();
    expect(after.source).toBe("claude_rate_limit_event");
  });
});

describe("#5910 api_key 的 env 兜底（只看 Anthropic 变量）", () => {
  test("OPENAI_API_KEY 不算；ANTHROPIC_AUTH_TOKEN / 第三方 BASE_URL 才算", async () => {
    const { accountQuotaEnvSuggestsApiKey, noteClaudeRuntimeEnv } = await import("./account-quota-collector");
    expect(accountQuotaEnvSuggestsApiKey({ OPENAI_API_KEY: "sk-x" } as any)).toBe(false);
    expect(accountQuotaEnvSuggestsApiKey({ ANTHROPIC_API_KEY: "sk-x" } as any)).toBe(true);
    expect(accountQuotaEnvSuggestsApiKey({ ANTHROPIC_AUTH_TOKEN: "tok" } as any)).toBe(true);
    expect(accountQuotaEnvSuggestsApiKey({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" } as any)).toBe(false);
    expect(accountQuotaEnvSuggestsApiKey({ ANTHROPIC_BASE_URL: "https://proxy.example.com/v1" } as any)).toBe(true);
    // 一旦 AccountInfo 说清楚，env 兜底不再改判
    resetAccountQuotaCollectorForTests();
    ingestClaudeAccountInfo({ email: "a@example.com" });
    noteClaudeRuntimeEnv({ ANTHROPIC_API_KEY: "sk-x" } as any);
    expect(accountQuotaSnapshotSpread("claude", { now: NOW }).account_quota?.provider).toBe("claude");
  });
});

describe("#5910 心跳往返（假 Hub，真 HTTP）", () => {
  test("第一次：null 快照 → 假 Hub 返回 ok → 省略；有读数后：完整对象 + 盐写回", async () => {
    let lastBody: any = null;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        lastBody = await req.json();
        return Response.json({ ok: true, quota_salt: SALT });
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}`;
      const identity = { serverUrl: url, networkId: "net_hb" };
      const heartbeat = async (status: string) => {
        const snapshot = accountQuotaSnapshotSpread("claude", { now: NOW });
        const res = await (await fetch(`${url}/mcp`, { method: "POST", body: JSON.stringify({ status, config_snapshot: snapshot }) })).json();
        noteAccountQuotaReportResult(res, identity);
        confirmAccountQuotaSnapshotDelivered(res.ok === true);
        return res;
      };

      await heartbeat("idle");
      expect(lastBody.config_snapshot.account_quota).toBeNull();
      expect(currentAccountQuotaHubSalt(identity)).toBe(SALT);

      await heartbeat("idle");
      expect("account_quota" in lastBody.config_snapshot).toBe(false);

      ingestClaudeProviderMessage(claudeEvent({ utilization: 0.6 }), NOW);
      await heartbeat("working");
      expect(lastBody.status).toBe("working");
      expect(lastBody.config_snapshot.account_quota.windows[0].used_percent).toBe(60);
      // 有读数之后每次都是完整对象（过期后 windows=[]，但仍出现）
      const after = accountQuotaSnapshotSpread("claude", { now: new Date("2026-12-02T00:00:00Z") });
      expect(after.account_quota).toBeTruthy();
      expect((after.account_quota as any).windows).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("补报只取一次；失败不循环", () => {
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    expect(consumeAccountQuotaSaltRefresh()).toBe(true);
    expect(consumeAccountQuotaSaltRefresh()).toBe(false);
    // 「失败」不会把标记重新置真：只能等下一次拿到新盐/新读数
    expect(consumeAccountQuotaSaltRefresh()).toBe(false);
  });

  test("env 兜底只在没有 AccountInfo 时生效", async () => {
    const { noteClaudeRuntimeEnv } = await import("./account-quota-collector");
    noteClaudeRuntimeEnv({ ANTHROPIC_BASE_URL: "https://proxy.example.com" } as any);
    expect(accountQuotaSnapshotSpread("claude", { now: NOW }).account_quota?.provider).toBe("api_key");
  });
});
