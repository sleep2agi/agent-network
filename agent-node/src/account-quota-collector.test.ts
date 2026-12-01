import { beforeEach, describe, expect, test } from "bun:test";
import {
  accountQuotaSnapshotField,
  accountQuotaSnapshotForHeartbeat,
  confirmAccountQuotaSnapshotDelivered,
  currentAccountQuotaHubSalt,
  ingestClaudeAccountInfo,
  ingestClaudeProviderMessage,
  noteAccountQuotaReportResult,
  noteClaudeRuntimeEnv,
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

describe("#5910 说明 a：盐按来源分开存，并带进快照", () => {
  test("两个网络各存各的；无盐返回不清；非法盐不接受", () => {
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    noteAccountQuotaReportResult({ quota_salt: SALT2 }, ID2);
    expect(currentAccountQuotaHubSalt(ID)).toBe(SALT);
    expect(currentAccountQuotaHubSalt(ID2)).toBe(SALT2);
    expect(currentAccountQuotaHubSalt()).toBeNull(); // 不指定来源且不止一个，不猜
    noteAccountQuotaReportResult({}, ID);
    noteAccountQuotaReportResult({ quota_salt: "short" }, ID);
    expect(currentAccountQuotaHubSalt(ID)).toBe(SALT);
  });

  test("双网络时快照按 identity 取盐，指纹不为 null", () => {
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    noteAccountQuotaReportResult({ quota_salt: SALT2 }, ID2);
    ingestClaudeAccountInfo({ email: "a@example.com", organization: "org" });
    const q1 = accountQuotaSnapshotField("claude", { now: NOW, identity: ID })!;
    const q2 = accountQuotaSnapshotField("claude", { now: NOW, identity: ID2 })!;
    expect(q1.account_fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(q2.account_fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(q1.account_fingerprint).not.toBe(q2.account_fingerprint);
  });
});

describe("#5910 说明 b：过期、完整对象、首次 null 绑定请求", () => {
  test("用当前时间 vs resets_at：上月的窗口现在不上报，但对象还在（windows=[]）", () => {
    ingestClaudeProviderMessage(claudeEvent({ utilization: 1, status: "rejected", resetsAt: 1793518800 }), new Date("2026-11-01T04:00:00Z"));
    const q = accountQuotaSnapshotField("claude", { now: NOW })!;
    expect(q.windows).toEqual([]);
    expect(q.login_state).toBe("logged_in");
  });

  test("account 档无 resets_at：24 小时后过期", () => {
    const w = { kind: "account" as const, used_percent: 10, resets_at: null, status: "ok" as const, observed_at: "2026-12-01T00:00:00Z" };
    expect(windowExpired(w, Date.parse("2026-12-01T23:59:00Z"))).toBe(false);
    expect(windowExpired(w, Date.parse("2026-12-02T00:01:00Z"))).toBe(true);
  });

  test("首次 null：只有同一个 token + ok 才算送达；其它 token / 失败都不算", () => {
    const first = accountQuotaSnapshotForHeartbeat("claude");
    expect(first.field).toEqual({ account_quota: null });
    expect(first.nullToken).toBeTruthy();
    confirmAccountQuotaSnapshotDelivered(first.nullToken! + 1, true); // 不同请求
    expect(accountQuotaSnapshotForHeartbeat("claude").field).toEqual({ account_quota: null });
    const second = accountQuotaSnapshotForHeartbeat("claude");
    confirmAccountQuotaSnapshotDelivered(second.nullToken, false); // 失败
    expect(accountQuotaSnapshotForHeartbeat("claude").field).toEqual({ account_quota: null });
    const third = accountQuotaSnapshotForHeartbeat("claude");
    confirmAccountQuotaSnapshotDelivered(third.nullToken, true);
    expect(accountQuotaSnapshotForHeartbeat("claude").field).toEqual({});
  });

  test("没有快照的上报（register/draining）不确认：token 为 undefined 时无效", () => {
    accountQuotaSnapshotForHeartbeat("claude");
    confirmAccountQuotaSnapshotDelivered(undefined, true);
    expect(accountQuotaSnapshotForHeartbeat("claude").field).toEqual({ account_quota: null });
  });

  test("有过读数后每次都给完整对象（过期也出现，windows=[]）", () => {
    ingestClaudeProviderMessage(claudeEvent(), new Date("2026-11-01T00:00:00Z"));
    const spread = accountQuotaSnapshotForHeartbeat("claude", { now: NOW });
    expect(spread.field.account_quota).toBeTruthy();
    expect((spread.field.account_quota as any).windows).toEqual([]);
  });

  test("外层 observed_at 用读数时间", () => {
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    expect(accountQuotaSnapshotField("claude", { now: new Date("2026-12-01T03:10:00Z") })!.observed_at).toBe("2026-12-01T03:00:00Z");
  });
});

describe("#5910 说明 c：同窗口沿用规则", () => {
  test("同窗口（resets ≤2 分钟、都不是 exhausted）才沿用旧百分比", () => {
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.9, resetsAt: 1796110000 }), NOW);
    ingestClaudeProviderMessage(claudeEvent({ utilization: null, resetsAt: 1796110060 }), new Date("2026-12-01T03:05:00Z"));
    const w = accountQuotaSnapshotField("claude", { now: NOW })!.windows[0];
    expect(w.used_percent).toBe(90);
    // 新事件没带 utilization ⇒ status 是 unknown（status 用新的，不沿用旧 ok）
    expect(w.status).toBe("unknown");
  });

  test("新窗口（resets 差 >2 分钟）不带百分比 ⇒ null，不带旧值", () => {
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.9, resetsAt: 1796101200 }), NOW);
    ingestClaudeProviderMessage(claudeEvent({ utilization: null, resetsAt: 1796120000 }), NOW);
    const w = accountQuotaSnapshotField("claude", { now: NOW })!.windows[0];
    expect(w.used_percent).toBeNull();
    expect(w.resets_at).toBe("2026-12-01T10:13:20Z");
  });

  test("任一侧 exhausted 都不沿用旧百分比", () => {
    ingestClaudeProviderMessage(claudeEvent({ used_percent: 1, utilization: 1, status: "exhausted", resetsAt: 1796110000 } as any), NOW);
    // 上一条本身不合法（status exhausted 不在事件类型里），这里直接构造窗口路径
    resetAccountQuotaCollectorForTests();
    ingestClaudeProviderMessage(claudeEvent({ utilization: 1, resetsAt: 1796110000 }), NOW);
    ingestClaudeProviderMessage(claudeEvent({ utilization: null, status: "rejected", resetsAt: 1796110060 }), new Date("2026-12-01T03:05:00Z"));
    expect(accountQuotaSnapshotField("claude", { now: NOW })!.windows[0].used_percent).toBeNull();
  });

  test("新事件没带 resets ⇒ 不沿用旧 resets（非同一窗口证据）", () => {
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.3, resetsAt: 1796110000 }), NOW);
    ingestClaudeProviderMessage(claudeEvent({ utilization: 0.4 }), new Date("2026-12-01T03:05:00Z"));
    const w = accountQuotaSnapshotField("claude", { now: NOW })!.windows[0];
    expect(w.used_percent).toBe(40);
    expect(w.resets_at).toBeNull();
  });

  test("换账号（AccountInfo email 变了）先清窗口", () => {
    ingestClaudeAccountInfo({ email: "a@example.com", organization: "org" });
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    expect(accountQuotaSnapshotField("claude", { now: NOW })!.windows).toHaveLength(1);
    ingestClaudeAccountInfo({ email: "b@example.com", organization: "org" });
    expect(accountQuotaSnapshotField("claude", { now: NOW })!.windows).toEqual([]);
  });
});

describe("#5910 AccountInfo / api_key / 事件门控", () => {
  test("AccountInfo：email+org → 指纹；无 email → null；字段缺失 → unknown", () => {
    resetAccountQuotaCollectorForTests();
    ingestClaudeAccountInfo({});
    expect(accountQuotaSnapshotField("claude", { now: NOW })).toBeUndefined();
    noteAccountQuotaReportResult({ quota_salt: SALT }, ID);
    ingestClaudeAccountInfo({ email: "  A@Example.com ", organization: "Org" });
    const q = accountQuotaSnapshotField("claude", { now: NOW, identity: ID })!;
    expect(q.login_state).toBe("logged_in");
    expect(q.account_fingerprint).toMatch(/^[0-9a-f]{16}$/);
    ingestClaudeAccountInfo({ organization: "Org" });
    expect(accountQuotaSnapshotField("claude", { now: NOW, identity: ID })?.account_fingerprint ?? null).toBeNull();
  });

  test("api_key：AccountInfo 优先；env 兜底只看 Anthropic 变量，且看子进程 env", () => {
    resetAccountQuotaCollectorForTests();
    ingestClaudeAccountInfo({ apiProvider: "bedrock", email: "a@example.com" });
    expect(accountQuotaSnapshotField("api_key", { now: NOW })!.provider).toBe("api_key");

    resetAccountQuotaCollectorForTests();
    // process.env 里有 key，但子进程 env 被剥掉 ⇒ 不算 api_key（入参决定）
    process.env.ANTHROPIC_API_KEY = "sk-should-not-matter";
    try {
      noteClaudeRuntimeEnv({});
      expect(accountQuotaSnapshotForHeartbeat("claude").field.account_quota?.provider ?? null).toBeNull();
      noteClaudeRuntimeEnv({ ANTHROPIC_AUTH_TOKEN: "tok" } as any);
      expect(accountQuotaSnapshotForHeartbeat("claude").field.account_quota?.provider).toBe("api_key");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  test("只收 type=rate_limit_event；异常不入循环", () => {
    expect(ingestClaudeProviderMessage({ type: "user", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.5 } }, NOW)).toBe(false);
    const throwing = { type: "rate_limit_event" };
    Object.defineProperty(throwing, "rate_limit_info", { get() { throw new Error("boom"); } });
    expect(ingestClaudeProviderMessage(throwing, NOW)).toBe(false);
    expect(() => ingestClaudeProviderMessage(null, NOW)).not.toThrow();
  });

  test("登出清窗口与账号痕迹；改登录态不覆盖 source", () => {
    ingestClaudeProviderMessage(claudeEvent(), NOW);
    const before = accountQuotaSnapshotField("claude", { now: NOW })!;
    expect(before.source).toBe("claude_rate_limit_event");
    setAccountQuotaLoginState("claude", "logged_out");
    const after = accountQuotaSnapshotField("claude", { now: NOW })!;
    expect(after.windows).toEqual([]);
    expect(after.source).toBe("claude_rate_limit_event");
  });
});

describe("#5910 心跳往返（假 Hub，真 HTTP）", () => {
  test("null 快照经假 Hub ok 后才省略；有读数后完整对象与盐写回", async () => {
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
        const hb = accountQuotaSnapshotForHeartbeat("claude", { now: NOW, identity });
        const res = await (await fetch(`${url}/mcp`, { method: "POST", body: JSON.stringify({ status, config_snapshot: hb.field }) })).json();
        noteAccountQuotaReportResult(res, identity);
        confirmAccountQuotaSnapshotDelivered(hb.nullToken, res.ok === true);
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
    } finally {
      server.stop(true);
    }
  });
});

describe("#5910 已移除的两处（防回归）", () => {
  test("不再有「拿到盐后补报心跳」：源码里没有 consumeAccountQuotaSaltRefresh / register 里写死 idle 补报", () => {
    const fs = require("node:fs");
    const cli = fs.readFileSync(new URL("./cli.ts", import.meta.url), "utf8");
    const collector = fs.readFileSync(new URL("./account-quota-collector.ts", import.meta.url), "utf8");
    expect(collector).not.toContain("consumeAccountQuotaSaltRefresh");
    expect(cli).not.toContain("consumeAccountQuotaSaltRefresh");
    expect(cli).not.toContain("setTimeout(() => { void reportStatus(");
    // api_key 判据必须用真正给 Claude 子进程的那份 env，不是 process.env
    expect(cli).toContain("noteClaudeRuntimeEnv(options.env)");
  });
});
