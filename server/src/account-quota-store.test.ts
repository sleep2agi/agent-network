import { describe, expect, test } from "bun:test";
import {
  ACCOUNT_QUOTA_MAX_BYTES,
  canWriteAndIssueSalt,
  decideAccountQuotaWrite,
  newQuotaSalt,
  readStoredAccountQuota,
  sanitizeAccountQuota,
  takeAccountQuota,
} from "./account-quota-store";

const ISO = "2026-12-01T03:00:00Z";
const iso = (min: number) => new Date(Date.parse(ISO) + min * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

function quota(over: Record<string, unknown> = {}) {
  return {
    login_state: "logged_in",
    provider: "claude",
    account_fingerprint: "0123456789abcdef",
    account_masked: "v***@example.invalid",
    windows: [
      { kind: "5h", used_percent: 42.5, resets_at: iso(60), status: "ok", observed_at: iso(0) },
      { kind: "week", used_percent: 80, resets_at: iso(4000), status: "ok", observed_at: iso(0) },
    ],
    source: "claude_rate_limit_event",
    observed_at: iso(0),
    ...over,
  };
}

describe("sanitizeAccountQuota（不合规整块丢，窗口单条丢）", () => {
  test("合法整块原样通过", () => {
    const q = sanitizeAccountQuota(quota())!;
    expect(q.provider).toBe("claude");
    expect(q.windows.map((w) => w.kind)).toEqual(["5h", "week"]);
  });

  test("缺 observed_at / 未知 provider ⇒ null", () => {
    expect(sanitizeAccountQuota({ ...quota(), observed_at: undefined })).toBeNull();
    expect(sanitizeAccountQuota({ ...quota(), provider: "tmwork" })).toBeNull();
    expect(sanitizeAccountQuota("nope")).toBeNull();
    expect(sanitizeAccountQuota(null)).toBeNull();
  });

  test("指纹非 16 hex ⇒ 降为 null（不拒整块）", () => {
    expect(sanitizeAccountQuota(quota({ account_fingerprint: "zzz" }))!.account_fingerprint).toBeNull();
  });

  test("掩码不合规 ⇒ 回落 ***（不泄露原值）", () => {
    expect(sanitizeAccountQuota(quota({ account_masked: "vansin@example.invalid" }))!.account_masked).toBe("***");
    expect(sanitizeAccountQuota(quota({ account_masked: "a***@x.com" }))!.account_masked).toBe("a***@x.com");
    expect(sanitizeAccountQuota(quota({ account_masked: "***@x.com" }))!.account_masked).toBe("***@x.com");
  });

  test("未知 kind 单条丢弃，不降级成 5h/week", () => {
    const q = sanitizeAccountQuota(quota({
      windows: [
        { kind: "55h", used_percent: 100, status: "exhausted", observed_at: iso(0) },
        { kind: "5h", used_percent: 10, status: "ok", observed_at: iso(0) },
      ],
    }))!;
    expect(q.windows.map((w) => w.kind)).toEqual(["5h"]);
  });

  test("account 级窗口保留并计入上限 2 条", () => {
    const q = sanitizeAccountQuota(quota({
      provider: "antigravity",
      windows: [
        { kind: "account", used_percent: null, resets_at: iso(3300), status: "exhausted", observed_at: iso(0) },
        { kind: "5h", used_percent: 1, status: "ok", observed_at: iso(0) },
        { kind: "week", used_percent: 2, status: "ok", observed_at: iso(0) },
      ],
    }))!;
    expect(q.windows).toHaveLength(2);
    expect(q.windows[0].kind).toBe("account");
  });

  test("百分比越界 ⇒ 丢该窗口（不是存成 null 冒充「正常但未知」）", () => {
    const q = sanitizeAccountQuota(quota({
      windows: [{ kind: "5h", used_percent: 150, status: "ok", observed_at: iso(0) }],
    }))!;
    expect(q.windows).toEqual([]);
  });

  test("api_key ⇒ windows 清空", () => {
    expect(sanitizeAccountQuota(quota({ provider: "api_key" }))!.windows).toEqual([]);
  });

  test("输出永远 ≤ 2 KiB（字段上限本身已封顶；2 KiB 是防御性上限）", () => {
    const q = sanitizeAccountQuota(quota({ account_masked: "x".repeat(4096) }))!;
    expect(q).not.toBeNull();
    expect(Buffer.byteLength(JSON.stringify(q), "utf8")).toBeLessThanOrEqual(ACCOUNT_QUOTA_MAX_BYTES);
    expect(q.account_masked).toBe("***"); // 超长掩码被拒，回落 ***，不泄露原值
  });
});

describe("takeAccountQuota（先取值再删，三种 presence）", () => {
  test("有值 ⇒ value，且快照里已无该键", () => {
    const snap = { model: "x", account_quota: quota() };
    const t = takeAccountQuota(snap);
    expect(t.presence).toBe("value");
    expect(t.snapshot).toEqual({ model: "x" });
    expect((snap as any).account_quota).toBeDefined(); // 不改入参
  });
  test("显式 null ⇒ presence=null", () => {
    expect(takeAccountQuota({ account_quota: null }).presence).toBe("null");
  });
  test("键不存在 ⇒ absent（不覆盖旧值）", () => {
    expect(takeAccountQuota({ model: "x" }).presence).toBe("absent");
  });
});

describe("decideAccountQuotaWrite（写入三分支 + 不写场景）", () => {
  test("本节点令牌 + 合法值 ⇒ 写", () => {
    const d = decideAccountQuotaWrite({
      isNodeToken: true, tokenBoundNodeId: "n1", reportedNodeId: "n1",
      taken: { presence: "value", value: quota() },
    });
    expect(d.write).toBe(true);
    expect(JSON.parse(d.nextColumn!).provider).toBe("claude");
    expect(d.reason).toBe("written");
  });
  test("键不存在 ⇒ 不写（旧值不动）", () => {
    const d = decideAccountQuotaWrite({
      isNodeToken: true, tokenBoundNodeId: "n1", reportedNodeId: "n1",
      taken: { presence: "absent", value: undefined },
    });
    expect(d.write).toBe(false);
    expect(d.reason).toBe("absent_kept");
  });
  test("显式 null ⇒ 清列", () => {
    const d = decideAccountQuotaWrite({
      isNodeToken: true, tokenBoundNodeId: "n1", reportedNodeId: "n1",
      taken: { presence: "null", value: null },
    });
    expect(d).toMatchObject({ write: true, nextColumn: null, reason: "cleared" });
  });
  test("坏值 ⇒ 不写（旧值不动）", () => {
    const d = decideAccountQuotaWrite({
      isNodeToken: true, tokenBoundNodeId: "n1", reportedNodeId: "n1",
      taken: { presence: "value", value: { provider: "claude" } },
    });
    expect(d).toMatchObject({ write: false, reason: "invalid_dropped" });
  });
  test("非节点令牌 / 令牌没绑到该节点 ⇒ 不写", () => {
    expect(decideAccountQuotaWrite({
      isNodeToken: false, tokenBoundNodeId: "n1", reportedNodeId: "n1",
      taken: { presence: "value", value: quota() },
    })).toMatchObject({ write: false, reason: "not_node_token" });
    expect(decideAccountQuotaWrite({
      isNodeToken: true, tokenBoundNodeId: "n2", reportedNodeId: "n1",
      taken: { presence: "value", value: quota() },
    })).toMatchObject({ write: false, reason: "token_not_bound_to_node" });
    expect(decideAccountQuotaWrite({
      isNodeToken: true, tokenBoundNodeId: null, reportedNodeId: "n1",
      taken: { presence: "value", value: quota() },
    })).toMatchObject({ write: false, reason: "token_not_bound_to_node" });
  });
});

describe("读列 / 盐 / 可见性", () => {
  test("列里坏 JSON ⇒ null（界面看不到）", () => {
    expect(readStoredAccountQuota("{not json")).toBeNull();
    expect(readStoredAccountQuota(null)).toBeNull();
    expect(readStoredAccountQuota(JSON.stringify(quota()))!.provider).toBe("claude");
  });

  test("盐是 64 hex，且两次不同", () => {
    const a = newQuotaSalt(), b = newQuotaSalt();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  test("写入+发盐判据：只有绑定到该 node 的节点令牌为真", () => {
    expect(canWriteAndIssueSalt({ isNodeToken: true, tokenBoundNodeId: "n1", reportedNodeId: "n1" })).toBe(true);
    expect(canWriteAndIssueSalt({ isNodeToken: true, tokenBoundNodeId: "n2", reportedNodeId: "n1" })).toBe(false);
    expect(canWriteAndIssueSalt({ isNodeToken: true, tokenBoundNodeId: null, reportedNodeId: "n1" })).toBe(false);
    expect(canWriteAndIssueSalt({ isNodeToken: false, tokenBoundNodeId: "n1", reportedNodeId: "n1" })).toBe(false);
  });

});

describe("时间字段必须严格 ISO（不接受 Date.parse 的宽松输入）", () => {
  test("括号注释 / 只有年份 / 英文月 一律拒绝整块", () => {
    for (const bad of ["1 (alice@corp.com)", "2026", "Dec 1 2026", "2026-12-01", "2026-12-01T03:00:00"]) {
      expect(sanitizeAccountQuota({ ...quota(), observed_at: bad })).toBeNull();
      const winCase = sanitizeAccountQuota(quota({
        windows: [{ kind: "5h", used_percent: 10, status: "ok", observed_at: bad }],
      }));
      expect(winCase === null || winCase.windows.length === 0).toBe(true);
    }
  });

  test("resets_at 带括号注释 ⇒ 置 null（不把邮箱带出去）", () => {
    const q = sanitizeAccountQuota(quota({
      windows: [{ kind: "5h", used_percent: 10, status: "ok", observed_at: iso(0), resets_at: "1 (alice@corp.com)" }],
    }))!;
    expect(q.windows[0].resets_at).toBeNull();
  });

  test("入库归一成秒精度", () => {
    const q = sanitizeAccountQuota(quota({
      observed_at: "2026-12-01T03:00:00.999Z",
      windows: [{ kind: "5h", used_percent: 10, status: "ok", observed_at: "2026-12-01T03:00:00.999Z" }],
    }))!;
    expect(q.observed_at).toBe("2026-12-01T03:00:00Z");
    expect(q.windows[0].observed_at).toBe("2026-12-01T03:00:00Z");
  });
});

describe("掩码域名必须像域名", () => {
  test("尖括号/带路径/像密钥的域名一律回落 ***", () => {
    for (const bad of ["a***@<img/src=x>", "a***@sk-ant-secretsecret", "a***@x.com/../token", "a***@x", "a***@-x.com-"]) {
      expect(sanitizeAccountQuota(quota({ account_masked: bad }))!.account_masked).toBe("***");
    }
    for (const good of ["a***@x.com", "***@example.invalid", "a***@sub.example.co.uk"]) {
      expect(sanitizeAccountQuota(quota({ account_masked: good }))!.account_masked).toBe(good);
    }
  });
});

describe("百分比非法 ⇒ 丢窗口；null/缺失 ⇒ 保留", () => {
  test("150 与 \"x\" 丢窗口", () => {
    const q = sanitizeAccountQuota(quota({
      windows: [
        { kind: "5h", used_percent: 150, status: "ok", observed_at: iso(0) },
        { kind: "week", used_percent: "x", status: "ok", observed_at: iso(0) },
      ],
    }))!;
    expect(q.windows).toEqual([]);
  });
  test("null 与缺失保留为未知比例", () => {
    const q = sanitizeAccountQuota(quota({
      windows: [
        { kind: "5h", used_percent: null, status: "unknown", observed_at: iso(0) },
        { kind: "week", status: "ok", observed_at: iso(0) },
      ],
    }))!;
    expect(q.windows).toHaveLength(2);
    expect(q.windows[0].used_percent).toBeNull();
  });
});

describe("登出 ⇒ 指纹 null 且窗口清空", () => {
  test("logged_out 清账号痕迹", () => {
    const q = sanitizeAccountQuota(quota({ login_state: "logged_out" }))!;
    expect(q.account_fingerprint).toBeNull();
    expect(q.account_masked).toBe("***");
    expect(q.windows).toEqual([]);
  });
});

describe("非法日历日期（2026-02-30 会被 Date.parse 滚成 03-02）", () => {
  test("滚过的日期一律拒绝", () => {
    expect(sanitizeAccountQuota({ ...quota(), observed_at: "2026-02-30T03:00:00Z" })).toBeNull();
    const q = sanitizeAccountQuota(quota({
      windows: [{ kind: "5h", used_percent: 10, status: "ok", observed_at: "2026-02-30T03:00:00Z" }],
    }));
    expect(q === null || q.windows.length === 0).toBe(true);
  });
});
