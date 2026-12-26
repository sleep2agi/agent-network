import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAcpInitParams, selectAuthMethod } from "../grok-build-acp/runtime";
import * as acp from "../grok-build-acp/runtime";
import { AGY_AUTH_METHOD_PREFERENCE, createAgyWarmSessionManager, runAgyAcpTurn } from "./runtime";
import { agyReplyHistorySizeForTests, forgetAgySession } from "./replay";

describe("agy credential recovery", () => {
  const sid = "auth-reload";
  const banner = "⚠ UNAUTHENTICATED (code 401): Request is missing required authentication credential.";
  afterEach(() => {
    vi.restoreAllMocks();
    forgetAgySession(sid);
  });

  function simulate(second: string | Error) {
    const warmSession = createAgyWarmSessionManager();
    const invalidate = vi.spyOn(warmSession, "invalidate");
    const live: string[] = [];
    const sessions: (string | undefined)[] = [];
    const first = "working\n" + banner;
    vi.spyOn(acp, "runGrokAcpTurn").mockImplementation(async opts => {
      sessions.push(opts.sessionId);
      if (sessions.length > 2) throw new Error("unexpected third attempt");
      const retry = sessions.length === 2;
      if (retry) {
        expect(invalidate).toHaveBeenCalledWith("provider_auth_401");
        expect(agyReplyHistorySizeForTests(sid)).toBe(0);
        if (second instanceof Error) throw second;
      }
      opts.onPromptReady?.(sid, retry ? first : "");
      const replyText = retry ? String(second) : first;
      for (const text of retry ? [replyText] : ["working\n", banner.slice(0, 10), banner.slice(10)]) {
        opts.onLiveUpdate?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      }
      return { sessionId: sid, replyText, stopReason: "end_turn", state: { replyText, toolCalls: retry ? 0 : 1 } } as Awaited<ReturnType<typeof acp.runGrokAcpTurn>>;
    });
    const turn = runAgyAcpTurn({ prompt: "go", warmSession,
      onLiveUpdate: u => live.push((u.content as { text: string }).text) });
    return { turn, sessions, invalidate, live };
  }

  it("reloads the returned session once without streaming or remembering the rejection", async () => {
    const { turn, sessions, invalidate, live } = simulate("done");
    expect((await turn).replyText).toBe("done");
    expect(sessions).toEqual([undefined, sid]);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(live.join("")).toBe("working\ndone");
    expect(agyReplyHistorySizeForTests(sid)).toBe(1);
  });

  for (const second of [banner, new Error("ACP authenticate failed")]) {
    it(`evicts twice and reports a clean failure on ${second instanceof Error ? "handshake failure" : "another 401"}`, async () => {
      const { turn, sessions, invalidate, live } = simulate(second);
      await expect(turn).rejects.toMatchObject({ name: "AgyProviderFailure", code: "PROVIDER_AUTH_FAILED",
        userReplyText: "[PROVIDER_AUTH_FAILED] 本轮未完成，请检查模型账号的登录状态和访问权限。" });
      expect(sessions).toEqual([undefined, sid]);
      expect(invalidate).toHaveBeenCalledTimes(2);
      expect(live.join("")).toBe("working\n");
      expect(agyReplyHistorySizeForTests(sid)).toBe(0);
    });
  }
});

// 这一层不 spawn：只守「agy 的启动参数与模型策略」这两处差异，真正的 ACP 回合在 CI/真机跑。
const src = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8");

describe("antigravity-acp turn wrapper", () => {
  it("starts `agy acp` instead of grok agent stdio", () => {
    expect(src).toContain("AGY_ACP_ARGV");
    expect(src).toContain("argv: [...AGY_ACP_ARGV]");
  });
  it("applies the configured model and trusts session/set_model's empty Ok (agy sends no model events)", () => {
    expect(src).toContain("trustSetModelResult: true");
    expect(src).not.toContain("enforceModelReadback: false");
  });
  it("reuses the grok ACP turn implementation (no second protocol copy)", () => {
    expect(src).toContain('from "../grok-build-acp/runtime"');
    expect(src).not.toContain("new GrokAcpClient()");
  });
  it("labels shared ACP errors as antigravity, not grok (真机：报错指向 ~/.grok/sessions/)", () => {
    expect(src).toContain('runtimeLabel: opts.runtimeLabel ?? "antigravity"');
  });
  it("wires its fixed protocolVersion through to the shared turn call", () => {
    // 弱校验，只守"接线没掉"——真正的类型行为由下面 buildAcpInitParams 的断言守。
    expect(src).toContain("protocolVersion: 1");
  });
});

// 2026-11-20 —— 行为断言，不只是字面量存在。真机踩过的坑：protocolVersion 原来写死
// 成字符串 "1"；grok 的服务端类型宽容所以一直没暴露，agy 是 Go 写的 ACP server，对
// JSON 类型敏感，字符串会报 `-32602 unmarshal string into Go struct field …int`。
// 这里直接断言 typeof，换个位置把 1 写成 "1" 这种回归会被这条测试挡住。
describe("buildAcpInitParams — protocolVersion type", () => {
  it("defaults to the string \"1\" (grok's existing, battle-tested behaviour; unchanged)", () => {
    const params = buildAcpInitParams({ backendToolsHintEnabled: false });
    expect(params.protocolVersion).toBe("1");
    expect(typeof params.protocolVersion).toBe("string");
  });
  it("agy's override is sent as a JSON number, not a string", () => {
    const params = buildAcpInitParams({ protocolVersion: 1, backendToolsHintEnabled: false });
    expect(params.protocolVersion).toBe(1);
    expect(typeof params.protocolVersion).toBe("number");
  });
});

// 2026-11-20 —— 真机踩的第二个坑（跟 protocolVersion 同一类：grok 的逻辑被复用时
// 没考虑 agy 的 method id）：selectAuthMethod() 原来只认 grok 自己的两个 id
// （xai.api_key / cached_token），agy advertise 的 oauth-personal 等从来不在那张表
// 里——于是即使 admin 已经在这台机器上 `agy acp --login` 登录过（真机实测：
// `agy models` 能正常列出模型，证明 keyring 里有有效凭据），headless 回合依然每次
// 报 "no supported non-interactive auth method"：不是没登录，是选择逻辑不认识 agy
// 的方式。行为断言，不是字面量存在性检查。
describe("selectAuthMethod — agy's advertised methods are recognized", () => {
  const advertise = (...ids: string[]) => ({ authMethods: ids.map((id) => ({ id })) });

  it("grok's own two built-in rules are unaffected when no preference list is passed", () => {
    expect(selectAuthMethod(advertise("cached_token"), {})).toBe("cached_token");
    expect(() => selectAuthMethod(advertise("oauth-personal"), {})).toThrow(/no supported non-interactive/);
  });
  it("without a preference list, agy's real advertised methods are rejected (the bug, pinned)", () => {
    expect(() => selectAuthMethod(advertise("oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"), {}))
      .toThrow(/no supported non-interactive auth method/);
  });
  it("with agy's preference list, oauth-personal (a completed human login) is picked first", () => {
    expect(selectAuthMethod(
      advertise("oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"),
      {},
      AGY_AUTH_METHOD_PREFERENCE,
    )).toBe("oauth-personal");
  });
  it("falls through the preference list in order when the first choice isn't advertised", () => {
    expect(selectAuthMethod(advertise("agent-platform"), {}, AGY_AUTH_METHOD_PREFERENCE)).toBe("agent-platform");
  });
  it("never picks gemini-api-key (no env wiring for it yet — selecting it would just fail elsewhere)", () => {
    expect(AGY_AUTH_METHOD_PREFERENCE).not.toContain("gemini-api-key");
  });
});

describe("agy #3822 background task continuation", () => {
  const sid = "bg-cont-sess";
  const noSleep = async () => {};
  afterEach(() => {
    vi.restoreAllMocks();
    forgetAgySession(sid);
  });

  it("e2e over fake agy ACP stdio: continues once on warm session and converges on 0-tool summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-bg-e2e-"));
    const bin = join(dir, "fake-agy.js");
    writeFileSync(bin, `#!/usr/bin/env node
const rl = require("readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let n = 0, s = "fake-bg-sess";
rl.on("line", (l) => {
  if (!l.trim()) return;
  const r = JSON.parse(l);
  if (r.method === "initialize") return send({ jsonrpc: "2.0", id: r.id, result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal" }] } });
  if (r.method === "authenticate") return send({ jsonrpc: "2.0", id: r.id, result: {} });
  if (r.method === "session/new") return send({ jsonrpc: "2.0", id: r.id, result: { sessionId: s } });
  if (r.method === "session/prompt") {
    n += 1;
    if (n === 1) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: s, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", title: "run_command", status: "completed", rawOutput: "Tool is running as a background task with task id: bg-5step" } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: s, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正在按顺序执行 5 步任务…" } } } });
      return send({ jsonrpc: "2.0", id: r.id, result: { stopReason: "end_turn" } });
    }
    const text = r.params.prompt[0].text.includes("严禁重新执行") ? "5步全部完成(round=" + n + ")" : "bad-prompt";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: s, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    return send({ jsonrpc: "2.0", id: r.id, result: { stopReason: "end_turn" } });
  }
});`);
    chmodSync(bin, 0o755);
    const warmSession = createAgyWarmSessionManager();
    const submitted = vi.fn();
    const consumed = vi.fn();
    try {
      const res = await runAgyAcpTurn({
        prompt: "run 5 steps",
        binary: bin,
        cwd: dir,
        warmSession,
        drainMs: 10,
        onSubmitted: submitted,
        onConsumed: consumed,
        backgroundContinuation: { maxRounds: 3, delayMs: 0, sleep: noSleep },
      });
      expect(res.replyText).toBe("5步全部完成(round=2)");
      expect(submitted).toHaveBeenCalledTimes(1);
      expect(consumed).toHaveBeenCalledTimes(1);
    } finally {
      await warmSession.close("test-cleanup");
      forgetAgySession("fake-bg-sess");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps rounds, clamps timeoutMs, and appends [INCOMPLETE_BACKGROUND_TASK] when pending or cold", async () => {
    const warmSession = createAgyWarmSessionManager();
    const warn = vi.fn();
    const seenTimeouts: (number | undefined)[] = [];
    let clock = 1000;
    const spy = vi.spyOn(acp, "runGrokAcpTurn").mockImplementation(async (opts) => {
      seenTimeouts.push(opts.timeoutMs);
      clock += 200;
      opts.onPromptReady?.(sid, "");
      opts.onLiveUpdate?.({ sessionUpdate: "tool_call", toolCallId: "tc-stuck", title: "run_command", status: "in_progress" });
      return { sessionId: sid, replyText: "还在跑…", stopReason: "end_turn", state: { replyText: "还在跑…", toolCalls: 1 } } as Awaited<ReturnType<typeof acp.runGrokAcpTurn>>;
    });
    const res = await runAgyAcpTurn({
      prompt: "long job",
      warmSession,
      warn,
      timeoutMs: 1000,
      backgroundContinuation: { maxRounds: 2, delayMs: 50, now: () => clock, sleep: async (ms) => { clock += ms; } },
    });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(seenTimeouts).toEqual([1000, 750, 500]);
    expect(res.replyText).toContain("[INCOMPLETE_BACKGROUND_TASK]");
    expect(warn).toHaveBeenCalled();

    spy.mockClear();
    const coldRes = await runAgyAcpTurn({ prompt: "cold job", backgroundContinuation: { delayMs: 0, sleep: noSleep } });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(coldRes.replyText).toContain("[INCOMPLETE_BACKGROUND_TASK]");
  });

  it("runs 0 continuations for IsDaemon, completed tools, cancelled, shouldSuppressRetry, aborted, and provider failure", async () => {
    const warmSession = createAgyWarmSessionManager();
    const cases = [
      { name: "daemon", update: { sessionUpdate: "tool_call", toolCallId: "d1", title: "run_command", status: "in_progress", rawInput: { IsDaemon: true } }, stopReason: "end_turn" },
      { name: "completed", update: { sessionUpdate: "tool_call_update", toolCallId: "c1", title: "run_command", status: "completed", rawOutput: "done" }, stopReason: "end_turn" },
      { name: "cancelled", update: { sessionUpdate: "tool_call", toolCallId: "x1", title: "run_command", status: "in_progress" }, stopReason: "cancelled" },
      { name: "suppressed", update: { sessionUpdate: "tool_call", toolCallId: "s1", title: "run_command", status: "in_progress" }, stopReason: "end_turn", suppress: true },
      { name: "aborted", update: { sessionUpdate: "tool_call", toolCallId: "a1", title: "run_command", status: "in_progress" }, stopReason: "end_turn", abort: true },
    ];
    for (const c of cases) {
      const ac = new AbortController();
      if (c.abort) ac.abort();
      const spy = vi.spyOn(acp, "runGrokAcpTurn").mockImplementation(async (opts) => {
        opts.onPromptReady?.(sid, "");
        opts.onLiveUpdate?.(c.update);
        return { sessionId: sid, replyText: c.name, stopReason: c.stopReason, state: { replyText: c.name, toolCalls: 1 } } as Awaited<ReturnType<typeof acp.runGrokAcpTurn>>;
      });
      const res = await runAgyAcpTurn({
        prompt: c.name,
        warmSession,
        signal: ac.signal,
        shouldSuppressRetry: c.suppress ? () => true : undefined,
        backgroundContinuation: { maxRounds: 3, delayMs: 0, sleep: noSleep },
      });
      expect(spy, c.name).toHaveBeenCalledTimes(1);
      expect(res.replyText, c.name).not.toContain("[INCOMPLETE_BACKGROUND_TASK]");
      spy.mockRestore();
      forgetAgySession(sid);
    }

    const pfSpy = vi.spyOn(acp, "runGrokAcpTurn").mockImplementation(async (opts) => {
      opts.onPromptReady?.(sid, "");
      opts.onLiveUpdate?.({ sessionUpdate: "tool_call", toolCallId: "p1", title: "run_command", status: "in_progress" });
      return { sessionId: sid, replyText: "⚠ UNAUTHENTICATED (code 401): Request is missing required authentication credential.", stopReason: "end_turn", state: { replyText: "⚠ UNAUTHENTICATED (code 401): Request is missing required authentication credential.", toolCalls: 1 } } as Awaited<ReturnType<typeof acp.runGrokAcpTurn>>;
    });
    await expect(runAgyAcpTurn({
      prompt: "auth fail",
      warmSession,
      shouldSuppressRetry: () => true,
      backgroundContinuation: { maxRounds: 3, delayMs: 0, sleep: noSleep },
    })).rejects.toMatchObject({ name: "AgyProviderFailure", code: "PROVIDER_AUTH_FAILED" });
    expect(pfSpy).toHaveBeenCalledTimes(1);
  });
});
