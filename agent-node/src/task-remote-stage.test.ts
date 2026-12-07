import { describe, expect, test } from "bun:test";
import {
  createTaskRemoteStageReporter,
  DEFAULT_REMOTE_STAGE_THROTTLE_MS,
  postTaskStageToHub,
  REMOTE_STAGE_DETAIL_MAX_CHARS,
  sanitizeRemoteStageDetail,
  summarizeAcpUpdateForRemoteStage,
  summarizeClaudeMessageForRemoteStage,
  summarizeCodexEventForRemoteStage,
  summarizePhaseForRemoteStage,
  type RemoteTaskStageWirePayload,
} from "./task-remote-stage";

describe("#6007 task remote stage sanitization & summarization", () => {
  test("sanitizeRemoteStageDetail redacts tokens, URLs, paths, knownSecrets, newlines and clamps to <= 120 chars", () => {
    const raw =
      "调用工具: run_command\nBearer secretTok123 ntok_abc12345678 ghp_deadbeef9999 " +
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345 " +
      "api_key=my_api_secret https://hub.example.com/api?k=1 /home/ubuntu/private/key.pem /root/.ssh/id_rsa /srv/app/db.env /mnt/data/cred.json " +
      "C:\\Users\\alice\\secret.txt myCustomSecretValue " +
      "这是一段非常长的测试摘要".repeat(20);
    const out = sanitizeRemoteStageDetail(raw, { knownSecrets: ["myCustomSecretValue"] });
    expect(out).not.toContain("\n");
    expect(out).not.toContain("secretTok123");
    expect(out).not.toContain("ntok_abc12345678");
    expect(out).not.toContain("ghp_deadbeef9999");
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(out).not.toContain("my_api_secret");
    expect(out).not.toContain("https://hub.example.com");
    expect(out).not.toContain("/home/ubuntu/private/key.pem");
    expect(out).not.toContain("/root/.ssh/id_rsa");
    expect(out).not.toContain("/srv/app/db.env");
    expect(out).not.toContain("/mnt/data/cred.json");
    expect(out).not.toContain("C:\\Users\\alice\\secret.txt");
    expect(out).not.toContain("myCustomSecretValue");
    expect(Array.from(out).length).toBeLessThanOrEqual(REMOTE_STAGE_DETAIL_MAX_CHARS);
    expect(out.endsWith("…")).toBe(true);
  });

  test("summarizeAcpUpdateForRemoteStage maps thought/tool/message safely without leaking bodies or stdout", () => {
    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "TOP-SECRET-THOUGHT" },
      }),
    ).toEqual({ stage: "thinking", detail: "正在思考…" });

    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        title: "run_command",
        rawInput: { command: "cat /etc/shadow" },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: run_command" });

    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call_update",
        title: "read_file /home/ubuntu/secret.env",
        status: "completed",
        rawOutput: "HUGE_STDOUT_WITH_SECRET_TOKEN",
      }),
    ).toEqual({ stage: "tool", detail: "工具完成: read_file [REDACTED_PATH]" });

    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "CONFIDENTIAL-REPLY-BODY" },
      }),
    ).toEqual({ stage: "responding", detail: "正在生成回复…" });

    expect(summarizeAcpUpdateForRemoteStage({ sessionUpdate: "unknown_kind" })).toBeNull();
  });

  test("summarizePhaseForRemoteStage, Claude and Codex summarizers produce bounded stage updates", () => {
    expect(summarizePhaseForRemoteStage("spawning")).toEqual({ stage: "starting", detail: "正在启动运行时…" });
    expect(summarizePhaseForRemoteStage("prompting")).toEqual({ stage: "thinking", detail: "正在思考…" });
    expect(summarizePhaseForRemoteStage("running_tool")).toEqual({ stage: "tool", detail: "正在调用工具…" });
    expect(summarizePhaseForRemoteStage("responding")).toEqual({ stage: "responding", detail: "正在生成回复…" });
    expect(summarizePhaseForRemoteStage("other")).toBeNull();

    expect(
      summarizeClaudeMessageForRemoteStage({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Bash" }] },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: Bash" });

    expect(
      summarizeCodexEventForRemoteStage({
        type: "item.started",
        item: { type: "reasoning", text: "secret chain of thought" },
      }),
    ).toEqual({ stage: "thinking", detail: "正在思考…" });

    expect(
      summarizeCodexEventForRemoteStage({
        type: "item.started",
        item: { type: "mcp_tool_call", tool: "send_task" },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: send_task" });
  });
});

describe("#6007 createTaskRemoteStageReporter throttling, dedup & old-Hub degradation", () => {
  test("deduplicates repeated stage+detail and throttles rapid changes with trailing coalesce (>= 1.5s default)", async () => {
    expect(DEFAULT_REMOTE_STAGE_THROTTLE_MS).toBe(1_500);
    let clock = 10_000;
    const sent: RemoteTaskStageWirePayload[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "task_throttle_1",
      minIntervalMs: 40,
      now: () => clock,
      send: async (p) => {
        sent.push(p);
        return { ok: true, status: 200 };
      },
    });

    try {
      // First thought emits immediately (step 1)
      reporter.report({ stage: "thinking", detail: "正在思考…" });
      // 50 identical thought chunks are deduplicated completely
      for (let i = 0; i < 50; i++) {
        clock += 5;
        reporter.report({ stage: "thinking", detail: "正在思考…" });
      }
      expect(sent).toEqual([{ taskId: "task_throttle_1", stage: "thinking", detail: "正在思考…", stepCount: 1 }]);

      // Rapid tool transitions within throttle window coalesce to the latest one
      clock = 10_010;
      reporter.report({ stage: "tool", detail: "调用工具: read_file" });
      reporter.report({ stage: "tool", detail: "调用工具: run_command" });
      reporter.report({ stage: "responding", detail: "正在生成回复…" });
      expect(sent).toHaveLength(1);

      // Wait for trailing flush
      clock = 10_060;
      await Bun.sleep(60);
      expect(sent).toEqual([
        { taskId: "task_throttle_1", stage: "thinking", detail: "正在思考…", stepCount: 1 },
        { taskId: "task_throttle_1", stage: "responding", detail: "正在生成回复…", stepCount: 2 },
      ]);
    } finally {
      reporter.dispose();
    }
  });

  test("dispose() cancels any pending trailing flush so no stray stage fires after turn completion", async () => {
    let clock = 20_000;
    const sent: RemoteTaskStageWirePayload[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "task_dispose_1",
      minIntervalMs: 50,
      now: () => clock,
      send: async (p) => {
        sent.push(p);
        return { ok: true, status: 200 };
      },
    });

    reporter.report({ stage: "thinking", detail: "正在思考…" });
    clock += 10;
    reporter.report({ stage: "tool", detail: "调用工具: grep" });
    reporter.dispose();

    clock += 100;
    await Bun.sleep(80);
    expect(sent).toHaveLength(1);
    reporter.report({ stage: "responding", detail: "正在生成回复…" });
    expect(sent).toHaveLength(1);
  });

  test("old Hub (404 not_found / 405 / 501) degrades silently, while new Hub 404 task_not_found NEVER disables future tasks", async () => {
    let clock = 30_000;
    let calls = 0;
    let unsupportedFlag = false;
    const debugLogs: string[] = [];

    // 1. New Hub race returning 404 { ok: false, error: "task_not_found" } must NOT disable future reports
    const newHubReporter = createTaskRemoteStageReporter({
      taskId: "task_raced_404",
      minIntervalMs: 1,
      now: () => clock,
      isUnsupported: () => unsupportedFlag,
      onUnsupported: () => { unsupportedFlag = true; },
      debug: (m) => debugLogs.push(m),
      send: async () => {
        calls += 1;
        return { ok: false, status: 404, error: "task_not_found" };
      },
    });
    newHubReporter.report({ stage: "thinking", detail: "正在思考…" });
    await Bun.sleep(10);
    expect(calls).toBe(1);
    expect(unsupportedFlag).toBe(false);
    expect(debugLogs).toHaveLength(0);

    clock += 5_000;
    newHubReporter.report({ stage: "tool", detail: "调用工具: read_file" });
    await Bun.sleep(10);
    expect(calls).toBe(2);
    expect(unsupportedFlag).toBe(false);
    newHubReporter.dispose();

    // 2. Old Hub returning 404 { ok: false, error: "not_found" } disables subsequent pushes cleanly
    calls = 0;
    const reporter = createTaskRemoteStageReporter({
      taskId: "task_old_hub",
      minIntervalMs: 1,
      now: () => clock,
      isUnsupported: () => unsupportedFlag,
      onUnsupported: () => { unsupportedFlag = true; },
      debug: (m) => debugLogs.push(m),
      send: async () => {
        calls += 1;
        return { ok: false, status: 404, error: "not_found" };
      },
    });

    reporter.report({ stage: "thinking", detail: "正在思考…" });
    await Bun.sleep(10);
    expect(calls).toBe(1);
    expect(unsupportedFlag).toBe(true);
    expect(debugLogs).toHaveLength(1);
    expect(debugLogs[0]).toContain("404");

    // Subsequent reports become instant no-ops
    clock += 5_000;
    reporter.report({ stage: "tool", detail: "调用工具: read_file" });
    await Bun.sleep(10);
    expect(calls).toBe(1);
    reporter.dispose();
  });

  test("postTaskStageToHub extracts JSON error codes on 404 (task_not_found vs old Hub plain-text 404)", async () => {
    const taskNotFound = await postTaskStageToHub({
      commhubUrl: "http://127.0.0.1:9200",
      authToken: "ntok_test_only",
      payload: { taskId: "missing", stage: "thinking", stepCount: 1 },
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false, error: "task_not_found", task_id: "missing" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch,
    });
    expect(taskNotFound).toEqual({ ok: false, status: 404, error: "task_not_found" });

    const legacy404 = await postTaskStageToHub({
      commhubUrl: "http://127.0.0.1:9200",
      authToken: "ntok_test_only",
      payload: { taskId: "legacy", stage: "thinking", stepCount: 1 },
      fetchImpl: (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch,
    });
    expect(legacy404).toEqual({ ok: false, status: 404 });
  });

  test("network failures are swallowed quietly and postTaskStageToHub formats the REST payload", async () => {
    const debugLogs: string[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "task_net_err",
      minIntervalMs: 0,
      debug: (m) => debugLogs.push(m),
      send: async () => { throw new Error("ECONNREFUSED"); },
    });
    expect(() => reporter.report({ stage: "thinking", detail: "正在思考…" })).not.toThrow();
    await Bun.sleep(10);
    expect(debugLogs.some((l) => l.includes("ECONNREFUSED"))).toBe(true);
    reporter.dispose();

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};
    const res = await postTaskStageToHub({
      commhubUrl: "http://127.0.0.1:9200/",
      authToken: "ntok_test_only",
      payload: { taskId: "task/123", stage: "tool", detail: "调用工具: read_file", stepCount: 3 },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    expect(res).toEqual({ ok: true, status: 200 });
    expect(capturedUrl).toBe("http://127.0.0.1:9200/api/tasks/task%2F123/stage");
    expect(capturedHeaders.Authorization).toBe("Bearer ntok_test_only");
    expect(capturedBody).toEqual({ stage: "tool", detail: "调用工具: read_file", step_count: 3 });
  });
});
