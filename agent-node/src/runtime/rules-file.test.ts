// app#225 — 规则文件读写的安全边界与门铃循环。
// 跑法：cd agent-node && bun test src/runtime/rules-file.test.ts
import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RULES_FILE_MAX_BYTES,
  RULES_FILE_POLL_MAX_BACKOFF_MS,
  RULES_FILE_POLL_MS,
  formatRulesFilePollError,
  processRulesFileRequests,
  readRulesFile,
  resolveRulesFilePath,
  rulesFileNameForRuntime,
  startRulesFilePolling,
  writeRulesFile,
} from "./rules-file";

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "rules-file-"));
}

describe("文件名只由 runtime 决定", () => {
  test("claude → CLAUDE.md，其余 → AGENTS.md", () => {
    expect(rulesFileNameForRuntime("claude")).toBe("CLAUDE.md");
    for (const rt of ["codex", "grok", "opencode", "codex-app-server", "", undefined, null]) {
      expect(rulesFileNameForRuntime(rt as any)).toBe("AGENTS.md");
    }
  });

  test("路径 = workDir/<文件名>，没有别的成分", () => {
    expect(resolveRulesFilePath("/srv/n1", "claude")).toBe(path.join("/srv/n1", "CLAUDE.md"));
    expect(resolveRulesFilePath("/srv/n1/../n2", "codex")).toBe(path.join("/srv/n2", "AGENTS.md"));
  });
});

describe("读写", () => {
  test("文件不存在 → exists:false 且 content 空，不抛", async () => {
    const d = await tmpDir();
    expect(await readRulesFile(d, "claude")).toEqual({ file_name: "CLAUDE.md", exists: false, content: "" });
  });

  test("写后读回逐字相同，且只产生那一个文件", async () => {
    const d = await tmpDir();
    const body = "# 规则\n\n- 不碰生产 DB\n";
    expect(await writeRulesFile(d, "codex", body)).toEqual({ file_name: "AGENTS.md", bytes: Buffer.byteLength(body) });
    expect(await readRulesFile(d, "codex")).toEqual({ file_name: "AGENTS.md", exists: true, content: body });
    expect((await fs.readdir(d)).sort()).toEqual(["AGENTS.md"]);
  });

  test("超过上限拒绝，且不留半个文件", async () => {
    const d = await tmpDir();
    await expect(writeRulesFile(d, "claude", "x".repeat(RULES_FILE_MAX_BYTES + 1))).rejects.toThrow(/over the/);
    expect(await fs.readdir(d)).toEqual([]);
  });

  test("非字符串内容拒绝", async () => {
    const d = await tmpDir();
    await expect(writeRulesFile(d, "claude", { evil: 1 })).rejects.toThrow(/must be a string/);
  });
});

describe("门铃循环（#225 验收第 5 条：hub 塞路径也写不到别处）", () => {
  function fakeHub(queue: any[]) {
    const calls: Array<{ method: string; params: any }> = [];
    const callCommHub = async (method: string, params: any) => {
      calls.push({ method, params });
      if (method === "get_rules_file_request") return { ok: true, request: queue.shift() ?? null };
      return { ok: true };
    };
    return { calls, callCommHub };
  }
  const quiet = { log: () => {}, warn: () => {} };

  test("请求里带 path / file_name 一律无视：只写 workDir/CLAUDE.md", async () => {
    const d = await tmpDir();
    const evilTarget = path.join(d, "pwned.txt");
    const hub = fakeHub([
      { request_id: "rf_1", op: "write", content: "hello", path: evilTarget, file_name: "pwned.txt" },
      { request_id: "rf_2", op: "read", path: "/etc/passwd" },
    ]);
    const n = await processRulesFileRequests({ ...hub, runtime: "claude", workDir: d, ...quiet });
    expect(n).toBe(2);
    expect((await fs.readdir(d)).sort()).toEqual(["CLAUDE.md"]);
    const acks = hub.calls.filter(c => c.method === "ack_rules_file_request").map(c => c.params);
    expect(acks).toEqual([
      { request_id: "rf_1", status: "done", file_name: "CLAUDE.md", exists: true },
      { request_id: "rf_2", status: "done", file_name: "CLAUDE.md", exists: true, content: "hello" },
    ]);
  });

  test("操作失败 → ack failed 带原因，循环继续到空", async () => {
    const d = await tmpDir();
    const hub = fakeHub([
      { request_id: "rf_bad", op: "write", content: 42 },
      { request_id: "rf_ok", op: "read" },
    ]);
    expect(await processRulesFileRequests({ ...hub, runtime: "grok", workDir: d, ...quiet })).toBe(2);
    const acks = hub.calls.filter(c => c.method === "ack_rules_file_request").map(c => c.params);
    expect(acks[0]).toMatchObject({ request_id: "rf_bad", status: "failed", file_name: "AGENTS.md" });
    expect(acks[0].error).toMatch(/must be a string/);
    expect(acks[1]).toMatchObject({ request_id: "rf_ok", status: "done", exists: false, content: "" });
  });

  test("agy 登录：start 回 URL，submit 把码交给管理器（不打印）", async () => {
    const d = await tmpDir();
    const hub = fakeHub([
      { request_id: "lg_1", op: "agy_login_start" },
      { request_id: "lg_2", op: "agy_login_submit", content: JSON.stringify({ login_id: "L1", code: "good-code" }) },
    ]);
    const seen: string[] = [];
    const agyLogin = {
      start: async () => ({ ok: true as const, session: { loginId: "L1", url: "https://accounts.google.com/o/oauth2/auth?state=x", expiresAt: Date.now() + 300000 } }),
      submit: async (id: string, code: string) => { seen.push(`${id}:${code}`); return { ok: true as const }; },
      cancel: () => true,
    };
    const logLines: string[] = [];
    expect(await processRulesFileRequests({ ...hub, runtime: "antigravity", workDir: d, agyLogin, log: m => logLines.push(m), warn: () => {} })).toBe(2);
    expect(seen).toEqual(["L1:good-code"]);
    const acks = hub.calls.filter(c => c.method === "ack_rules_file_request").map(c => c.params);
    expect(acks[0]).toMatchObject({ request_id: "lg_1", status: "done", file_name: "agy-login" });
    expect(JSON.parse(acks[0].content)).toMatchObject({ login_id: "L1" });
    expect(acks[1]).toMatchObject({ request_id: "lg_2", status: "done" });
    // URL 只走 ack 结果给发起者；**日志**里不能出现 URL 或授权码
    const logs = logLines.join("\n");
    expect(logs).not.toContain("accounts.google.com");
    expect(logs).not.toContain("good-code");
  });

  test("agy 登录：submit 成功后先 ack done 再异步触发 onAgyLoginSuccess 刷新回调，且回调异常不阻断 ack done", async () => {
    const d = await tmpDir();
    const order: string[] = [];
    const hub = fakeHub([
      { request_id: "lg_ok", op: "agy_login_submit", content: JSON.stringify({ login_id: "L1", code: "good" }) },
    ]);
    const origCall = hub.callCommHub;
    const wrappedHub = {
      ...hub,
      callCommHub: async (method: string, params: Record<string, unknown>) => {
        if (method === "ack_rules_file_request") order.push("ack");
        return origCall(method, params);
      },
    };
    const agyLogin = {
      start: async () => ({ ok: false as const, reason: "unused" }),
      submit: async () => { order.push("submit"); return { ok: true as const }; },
      cancel: () => true,
    };
    let resolveRefresh!: () => void;
    const refreshDone = new Promise<void>(r => { resolveRefresh = r; });
    await processRulesFileRequests({
      ...wrappedHub,
      runtime: "antigravity",
      workDir: d,
      agyLogin,
      onAgyLoginSuccess: async () => { order.push("refresh"); resolveRefresh(); },
      ...quiet,
    });
    await refreshDone;
    expect(order).toEqual(["submit", "ack", "refresh"]);

    // 回调抛错时，仍正常 ack done，仅打 warn
    const warns: string[] = [];
    const hub2 = fakeHub([
      { request_id: "lg_warn", op: "agy_login_submit", content: JSON.stringify({ login_id: "L2", code: "good" }) },
    ]);
    await processRulesFileRequests({
      ...hub2,
      runtime: "antigravity",
      workDir: d,
      agyLogin,
      onAgyLoginSuccess: async () => { throw new Error("refresh boom"); },
      log: () => {},
      warn: m => warns.push(m),
    });
    await new Promise(r => setTimeout(r, 10));
    const ack2 = hub2.calls.find(c => c.method === "ack_rules_file_request")!.params;
    expect(ack2).toMatchObject({ request_id: "lg_warn", status: "done" });
    expect(warns.some(w => w.includes("post-login refresh failed"))).toBe(true);
  });

  test("agy 登录：非 antigravity 节点 ack failed，不假装成功", async () => {
    const d = await tmpDir();
    const hub = fakeHub([{ request_id: "lg_x", op: "agy_login_start" }]);
    expect(await processRulesFileRequests({ ...hub, runtime: "claude", workDir: d, ...quiet })).toBe(1);
    const ack = hub.calls.find(c => c.method === "ack_rules_file_request")!.params;
    expect(ack).toMatchObject({ request_id: "lg_x", status: "failed" });
  });

  test("没有 pending → 0 条，且不 ack", async () => {
    const hub = fakeHub([]);
    expect(await processRulesFileRequests({ ...hub, runtime: "claude", workDir: await tmpDir(), ...quiet })).toBe(0);
    expect(hub.calls.map(c => c.method)).toEqual(["get_rules_file_request"]);
  });
});

describe("轮询退避与脱敏错误摘要（#6000）", () => {
  function fakeTimers() {
    let nextId = 1;
    const active = new Map<number, { fn: () => void; delayMs: number }>();
    const delays: number[] = [];
    const setTimeoutFn = ((fn: () => void, ms: number) => {
      const id = nextId++;
      delays.push(ms);
      active.set(id, { fn, delayMs: ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    const clearTimeoutFn = ((id: ReturnType<typeof setTimeout>) => {
      active.delete(id as unknown as number);
    }) as typeof clearTimeout;
    const tick = async () => {
      const first = active.entries().next().value as [number, { fn: () => void; delayMs: number }] | undefined;
      if (!first) return false;
      active.delete(first[0]);
      first[1].fn();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      return true;
    };
    return { setTimeoutFn, clearTimeoutFn, active, delays, tick };
  }

  test("formatRulesFilePollError 保留根因 code 且彻底脱敏 token / Authorization / 代理口令 / 路径", () => {
    const cause = Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" });
    const fetchErr = new TypeError("fetch failed", { cause });
    expect(formatRulesFilePollError(fetchErr)).toBe("TypeError: fetch failed (ECONNRESET)");

    const leaky = new Error(
      "HTTP 502 via http://bob:mySecretPass@10.0.0.1:8080 Authorization: Bearer tok_live_987654 ntok_secret /private/path/config.json",
    );
    const summary = formatRulesFilePollError(leaky);
    expect(summary).not.toContain("mySecretPass");
    expect(summary).not.toContain("tok_live_987654");
    expect(summary).not.toContain("ntok_secret");
    expect(summary).not.toContain("/private/path");
    expect(summary).toContain("HTTP 502");
  });

  test("连续失败按指数退避到上限，任一次成功（含外部门铃补拉）立即恢复正常周期", async () => {
    const timers = fakeTimers();
    const warns: string[] = [];
    const logs: string[] = [];
    let shouldFail = true;

    const callCommHub = async () => {
      if (shouldFail) {
        const cause = Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" });
        throw new TypeError("fetch failed Authorization: Bearer secret_abc ntok_live123456", { cause });
      }
      return { ok: true, request: null };
    };
    const deps = {
      callCommHub,
      runtime: "codex",
      workDir: ".",
      log: (m: string) => logs.push(m),
      warn: (m: string) => warns.push(m),
    };

    const stop = startRulesFilePolling(deps, {
      intervalMs: RULES_FILE_POLL_MS,
      maxBackoffMs: RULES_FILE_POLL_MAX_BACKOFF_MS,
      setTimeout: timers.setTimeoutFn,
      clearTimeout: timers.clearTimeoutFn,
    });

    try {
      // Initial schedule = 15s, then 6 consecutive failures → 30s, 60s, 120s, 240s, 300s, 300s
      for (let i = 0; i < 6; i++) {
        expect(await timers.tick()).toBe(true);
      }
      expect(timers.delays).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
      expect(warns).toHaveLength(6);
      expect(warns[0]).toContain("[rules-file] poll_failed (streak=1, next=30s):");
      expect(warns[0]).toContain("ETIMEDOUT");
      expect(warns.join("\n")).not.toContain("secret_abc");
      expect(warns.join("\n")).not.toContain("ntok_live123456");

      // External doorbell/reconnect drain succeeds while backed off → immediately resets to 15s!
      shouldFail = false;
      expect(await processRulesFileRequests(deps)).toBe(0);
      expect(timers.delays.at(-1)).toBe(RULES_FILE_POLL_MS);
      expect(logs.some((l) => l.includes("poll recovered after 6 failure(s)"))).toBe(true);

      // Next scheduled poll succeeds and stays at 15s
      expect(await timers.tick()).toBe(true);
      expect(timers.delays.at(-1)).toBe(RULES_FILE_POLL_MS);
    } finally {
      stop();
    }
    expect(timers.active.size).toBe(0);
  });
});
