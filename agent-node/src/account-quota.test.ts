import { describe, expect, test } from "bun:test";
import {
  ACCOUNT_QUOTA_MAX_BYTES,
  acceptHubAccountSalt,
  accountFingerprint,
  buildAccountQuota,
  capAccountQuotaBytes,
  claudeRateLimitEventToWindows,
  codexRateLimitsToWindows,
  codexWindowKind,
  maskAccountEmail,
  mergeWindowReadings,
  normalizeWindow,
  quotaWindowLabel,
  unixSecondsToIso,
  utilizationToPercent,
  type AccountQuota,
  type QuotaWindow,
} from "./account-quota";

const NOW = new Date("2026-12-01T03:00:00Z");
const iso = (min: number) => new Date(NOW.getTime() + min * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

function win(over: Partial<QuotaWindow> = {}): QuotaWindow {
  return {
    kind: "5h",
    used_percent: 42.5,
    resets_at: iso(60),
    status: "ok",
    observed_at: iso(0),
    ...over,
  };
}

describe("maskAccountEmail（协议写死的三种情况）", () => {
  test("多字符本地名 → 首字符 + *** + @域名", () => {
    expect(maskAccountEmail("ab@x.com")).toBe("a***@x.com");
    expect(maskAccountEmail("vansin@example.invalid")).toBe("v***@example.invalid");
  });
  test("单字符本地名 → 本地名全打码", () => {
    expect(maskAccountEmail("a@x.com")).toBe("***@x.com");
  });
  test("无邮箱 / 解析不出 → ***", () => {
    expect(maskAccountEmail(null)).toBe("***");
    expect(maskAccountEmail("")).toBe("***");
    expect(maskAccountEmail("no-at-sign")).toBe("***");
    expect(maskAccountEmail("@x.com")).toBe("***");
    expect(maskAccountEmail("a@")).toBe("***");
  });
});

describe("accountFingerprint（每网络盐 + 不泄露原值）", () => {
  test("同账号同盐稳定，16 位小写 hex", () => {
    const a = accountFingerprint("claude", "acct-1", "salt-A");
    const b = accountFingerprint("claude", "acct-1", "salt-A");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });
  test("换网络盐 ⇒ 指纹不同（跨网络不可关联）", () => {
    expect(accountFingerprint("claude", "acct-1", "salt-A"))
      .not.toBe(accountFingerprint("claude", "acct-1", "salt-B"));
  });
  test("provider 参与派生：同 id 不同 provider 不同指纹", () => {
    expect(accountFingerprint("claude", "x", "s")).not.toBe(accountFingerprint("codex", "x", "s"));
  });
  test("缺账号标识或缺盐 ⇒ null（不合并，按节点各一行）", () => {
    expect(accountFingerprint("claude", null, "salt")).toBeNull();
    expect(accountFingerprint("claude", "acct", null)).toBeNull();
    expect(accountFingerprint("antigravity", "", "salt")).toBeNull();
  });
});

describe("实测形状转换（4 号补遗）", () => {
  test("utilization 0–1 → 已用百分比，一位小数", () => {
    expect(utilizationToPercent(0.425)).toBe(42.5);
    expect(utilizationToPercent(1)).toBe(100);
    expect(utilizationToPercent(0)).toBe(0);
    expect(utilizationToPercent(1.2)).toBeNull();
    expect(utilizationToPercent(-0.1)).toBeNull();
    expect(utilizationToPercent("0.5")).toBeNull();
  });
  test("resetsAt Unix 秒 → ISO 秒精度", () => {
    expect(unixSecondsToIso(1796100000)).toBe("2026-12-01T04:40:00Z");
    expect(unixSecondsToIso(0)).toBeNull();
    expect(unixSecondsToIso("1796100000")).toBeNull();
  });
  test("Codex windowDurationMins → kind，只认两档，其它不猜", () => {
    expect(codexWindowKind(300)).toBe("5h");
    expect(codexWindowKind(288)).toBe("5h");
    expect(codexWindowKind(10080)).toBe("week");
    expect(codexWindowKind(10000)).toBe("week");
    expect(codexWindowKind(3300)).toBeNull();
    expect(codexWindowKind(0)).toBeNull();
    expect(codexWindowKind(undefined)).toBeNull();
  });
});

describe("normalizeWindow（非法即丢弃，不改名不猜）", () => {
  test("合法窗口原样归一", () => {
    expect(normalizeWindow(win())).toEqual(win());
  });
  test("未知 kind 丢弃（不会降级成 5h/week）", () => {
    expect(normalizeWindow({ ...win(), kind: "55h" })).toBeNull();
    expect(normalizeWindow({ ...win(), kind: "month" })).toBeNull();
  });
  test("百分比非法 ⇒ 整窗丢弃（不是存成 null 冒充「正常但未知」）", () => {
    expect(normalizeWindow(win({ used_percent: 120 }))).toBeNull();
    expect(normalizeWindow(win({ used_percent: -1 }))).toBeNull();
    expect(normalizeWindow(win({ used_percent: "x" as any }))).toBeNull();
  });
  test("百分比为 null / 缺失 ⇒ 窗口保留，比例未知", () => {
    expect(normalizeWindow(win({ used_percent: null }))?.used_percent).toBeNull();
    const noPct = { ...win(), used_percent: undefined } as any;
    expect(normalizeWindow(noPct)?.used_percent).toBeNull();
  });
  test("observed_at 非法 → 整窗丢弃", () => {
    expect(normalizeWindow({ ...win(), observed_at: "not-a-date" })).toBeNull();
  });
  test("resets_at 非法 → 置 null（窗口保留）", () => {
    expect(normalizeWindow({ ...win(), resets_at: "nope" })?.resets_at).toBeNull();
  });
  test("account 级窗口必须显式传入，保留为 account", () => {
    expect(normalizeWindow(win({ kind: "account" }))?.kind).toBe("account");
  });
});

describe("buildAccountQuota", () => {
  test("完整输入：指纹、掩码、窗口、source、observed_at 秒精度", () => {
    const q = buildAccountQuota({
      provider: "claude",
      loginState: "logged_in",
      rawAccountId: "acct-1",
      accountEmail: "vansin@example.invalid",
      networkSalt: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
      windows: [win(), win({ kind: "week", used_percent: 80 })],
      source: "claude_rate_limit_event",
      now: NOW,
    })!;
    expect(q.provider).toBe("claude");
    expect(q.login_state).toBe("logged_in");
    expect(q.account_masked).toBe("v***@example.invalid");
    expect(q.account_fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(q.windows.map((w) => w.kind)).toEqual(["5h", "week"]);
    expect(q.observed_at).toBe("2026-12-01T03:00:00Z");
  });

  test("无盐 / 无账号标识 ⇒ 指纹 null（Hub 不合并）", () => {
    const q = buildAccountQuota({ provider: "antigravity", loginState: "logged_in", now: NOW })!;
    expect(q.account_fingerprint).toBeNull();
    expect(q.account_masked).toBe("***");
  });

  test("api_key 提供商强制清空窗口", () => {
    const q = buildAccountQuota({
      provider: "api_key",
      loginState: "logged_in",
      windows: [win()],
      source: "none",
      now: NOW,
    })!;
    expect(q.windows).toEqual([]);
  });

  test("同 kind 重复只保留第一条，最多 2 条", () => {
    const q = buildAccountQuota({
      provider: "codex",
      loginState: "logged_in",
      windows: [win({ used_percent: 10 }), win({ used_percent: 90 }), win({ kind: "week" }), win({ kind: "account" })],
      now: NOW,
    })!;
    expect(q.windows).toHaveLength(2);
    expect(q.windows[0].used_percent).toBe(10);
  });

  test("不认识 provider / login_state ⇒ unknown，不抛", () => {
    const q = buildAccountQuota({ provider: "tmwork" as any, loginState: "weird" as any, now: NOW })!;
    expect(q.provider).toBe("unknown");
    expect(q.login_state).toBe("unknown");
  });

  test("超 2 KiB ⇒ 整块 null（不上报半截）", () => {
    const q: AccountQuota = {
      login_state: "logged_in",
      provider: "codex",
      account_fingerprint: "0".repeat(16),
      account_masked: "a***@example.invalid",
      windows: [],
      source: "codex_push",
      observed_at: iso(0),
    };
    expect(capAccountQuotaBytes(q)).not.toBeNull();
    const huge = { ...q, account_masked: "x".repeat(ACCOUNT_QUOTA_MAX_BYTES) };
    expect(capAccountQuotaBytes(huge)).toBeNull();
  });
});

describe("mergeWindowReadings（协议 §3 合并口径）", () => {
  test("resets_at 相差 ≤2 分钟 ⇒ 取较高 used_percent", () => {
    const a = win({ used_percent: 30, resets_at: iso(60) });
    const b = win({ used_percent: 70, resets_at: iso(61) });
    expect(mergeWindowReadings(a, b).used_percent).toBe(70);
    expect(mergeWindowReadings(b, a).used_percent).toBe(70);
  });
  test("resets_at 相差 >2 分钟 ⇒ 取更晚那条（旧窗口丢弃，不相加不取中间）", () => {
    const old = win({ used_percent: 95, resets_at: iso(10) });
    const fresh = win({ used_percent: 5, resets_at: iso(120) });
    expect(mergeWindowReadings(old, fresh)).toEqual(fresh);
    expect(mergeWindowReadings(fresh, old)).toEqual(fresh);
  });
  test("任一侧缺 resets_at ⇒ 无法证明是同一窗口，但同 kind 仍按协议合并：百分比取较高、observed_at 取较新", () => {
    // 负责人 2026-12-01 第 3 轮：allowed 0.9 → rejected（不带 utilization）不能把 90% 洗回 10%。
    const older = win({ used_percent: 90, resets_at: null, observed_at: iso(-30) });
    const newer = win({ used_percent: 10, resets_at: null, observed_at: iso(0) });
    const merged = mergeWindowReadings(older, newer);
    expect(merged.used_percent).toBe(90);
    expect(merged.observed_at).toBe(iso(0));
  });
  test("同百分比同 resets_at ⇒ 取 observed_at 较新那条", () => {
    const a = win({ observed_at: iso(-5) });
    const b = win({ observed_at: iso(0) });
    expect(mergeWindowReadings(a, b)).toEqual(b);
  });
});

describe("quotaWindowLabel（界面人话，不出现 5h/week/account）", () => {
  test("三种 kind 的标签", () => {
    expect(quotaWindowLabel("5h")).toBe("5 小时额度");
    expect(quotaWindowLabel("week")).toBe("本周额度");
    expect(quotaWindowLabel("account")).toBe("账号额度");
  });
});

describe("严格 ISO 与掩码域名（负责人 2026-12-01 必改 1/2）", () => {
  test("括号注释 / 只有年份 / 英文月 一律当非法", () => {
    expect(normalizeWindow(win({ observed_at: "1 (alice@corp.com)" }))).toBeNull();
    expect(normalizeWindow(win({ observed_at: "2026" }))).toBeNull();
    expect(normalizeWindow(win({ observed_at: "Dec 1 2026" }))).toBeNull();
    expect(normalizeWindow(win({ resets_at: "1 (alice@corp.com)" }))?.resets_at).toBeNull();
  });

  test("归一成秒精度", () => {
    expect(normalizeWindow(win({ observed_at: "2026-12-01T03:00:00.999Z" }))?.observed_at).toBe("2026-12-01T03:00:00Z");
  });

  test("掩码域名必须像域名", () => {
    expect(maskAccountEmail("a***@<img/src=x>")).toBe("***");
    expect(maskAccountEmail("a***@sk-ant-secretsecret")).toBe("***");
    expect(maskAccountEmail("a***@x.com/../token")).toBe("***");
    expect(maskAccountEmail("a***@-x.com-")).toBe("***");
    expect(maskAccountEmail("a***@sub.example.co.uk")).toBe("a***@sub.example.co.uk");
  });

  test("登出 ⇒ 指纹 null、掩码 ***、窗口清空", () => {
    const q = buildAccountQuota({
      provider: "claude", loginState: "logged_out", rawAccountId: "acct-1",
      accountEmail: "vansin@example.invalid", networkSalt: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
      windows: [win()], source: "claude_rate_limit_event", now: NOW,
    })!;
    expect(q.account_fingerprint).toBeNull();
    expect(q.account_masked).toBe("***");
    expect(q.windows).toEqual([]);
  });
});

describe("非法日历日期（2026-02-30 会被 Date.parse 滚成 03-02）", () => {
  test("滚过的日期一律拒绝", () => {
    expect(normalizeWindow(win({ observed_at: "2026-02-30T03:00:00Z" }))).toBeNull();
    expect(normalizeWindow(win({ resets_at: "2026-02-30T03:00:00Z" }))?.resets_at).toBeNull();
  });
});

describe("#5910 盐与两种采集读数（Node 侧）", () => {
  const SALT = "a".repeat(64);

  test("Hub 盐只认 64 位小写 hex；其它一律当没有（fingerprint 为 null）", () => {
    expect(acceptHubAccountSalt(SALT)).toBe(SALT);
    for (const bad of [SALT.toUpperCase(), "a".repeat(63), "a".repeat(65), "", null, undefined, 42, "z".repeat(64)]) {
      expect(acceptHubAccountSalt(bad as any)).toBeNull();
      const q = buildAccountQuota({
        provider: "claude", loginState: "logged_in", rawAccountId: "acct-1",
        accountEmail: "ab@example.com", networkSalt: bad as any,
        windows: [{ kind: "5h", used_percent: 10, observed_at: "2026-12-01T03:00:00Z" }],
      });
      expect(q?.account_fingerprint).toBeNull();
    }
  });

  test("Claude rate_limit_event：five_hour 0..1 → 百分比，rejected → exhausted", () => {
    const at = new Date("2026-12-01T03:00:00Z");
    const [w] = claudeRateLimitEventToWindows({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.425, resetsAt: 1796108400 },
    }, at);
    expect(w.kind).toBe("5h");
    expect(w.used_percent).toBe(42.5);
    expect(w.status).toBe("ok");
    expect(w.resets_at).toBe("2026-12-01T07:00:00Z");
    const [rej] = claudeRateLimitEventToWindows({
      rate_limit_info: { status: "rejected", rateLimitType: "seven_day", utilization: 1 },
    }, at);
    expect(rej.kind).toBe("week");
    expect(rej.status).toBe("exhausted");
  });

  test("Claude：未知档位 / 越界 utilization 整窗丢弃", () => {
    expect(claudeRateLimitEventToWindows({ rate_limit_info: { rateLimitType: "seven_day_opus", utilization: 0.5 } })).toEqual([]);
    expect(claudeRateLimitEventToWindows({ rate_limit_info: { rateLimitType: "five_hour", utilization: 1.5 } })).toEqual([]);
    expect(claudeRateLimitEventToWindows(null)).toEqual([]);
  });

  test("Codex rate_limits：primary→5h、secondary→week，未知时长整窗丢弃", () => {
    const at = new Date("2026-12-01T03:00:00Z");
    const ws = codexRateLimitsToWindows({
      primary: { used_percent: 12.34, windowDurationMins: 300, resets_in_seconds: 1800 },
      secondary: { used_percent: 100, windowDurationMins: 10080, resets_at: "2026-12-05T00:00:00Z" },
    }, at);
    expect(ws.map((w) => [w.kind, w.used_percent, w.status])).toEqual([["5h", 12.3, "ok"], ["week", 100, "exhausted"]]);
    expect(ws[0].resets_at).toBe("2026-12-01T03:30:00Z");
    const dropped = codexRateLimitsToWindows({ primary: { used_percent: 5, windowDurationMins: 60 } }, at);
    expect(dropped).toEqual([]);
    const badPct = codexRateLimitsToWindows({ primary: { used_percent: 999, windowDurationMins: 300 } }, at);
    expect(badPct).toEqual([]);
  });
});
