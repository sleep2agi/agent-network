import { describe, expect, test } from "bun:test";
import {
  createTaskRemoteStageReporter,
  DEFAULT_REMOTE_STAGE_MAX_TOOL_QUEUE,
  DEFAULT_REMOTE_STAGE_THROTTLE_MS,
  DEFAULT_REMOTE_STAGE_TOOL_INTERVAL_MS,
  postTaskStageToHub,
  REMOTE_STAGE_DETAIL_MAX_CHARS,
  sanitizeRemoteStageDetail,
  summarizeAcpUpdateForRemoteStage,
  summarizeClaudeMessageForRemoteStage,
  summarizeCodexEventForRemoteStage,
  summarizeLiveStreamEventForRemoteStage,
  summarizePhaseForRemoteStage,
  type RemoteTaskStageWirePayload,
} from "./task-remote-stage";

describe("#6007 task remote stage sanitization & summarization", () => {
  test("sanitizeRemoteStageDetail redacts tokens, URLs, paths, knownSecrets, newlines and clamps to <= 120 chars", () => {
    const raw =
      "调用工具: run_command\nBearer secretTok123 ntok_abc12345678 ghp_deadbeef9999 " +
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345 " +
      "api_key=my_api_secret https://hub.example.com/api?k=1 /home/ubuntu/private/key.pem ~/.ssh/config /root/.ssh/id_rsa /srv/app/db.env /mnt/data/cred.json " +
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
    expect(out).not.toContain("~/.ssh/config");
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

  test("#6057 extracts human-readable sanitized labels & callIds across Antigravity ACP, Claude, Codex and OpenCode live events", () => {
    // Antigravity MCP wrapper: extracts server/tool safely without leaking rawInput arguments or secrets
    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "tc-mcp-1",
        title: "default_api:call_mcp_tool",
        rawInput: {
          ServerName: "commhub",
          ToolName: "requirements_list",
          Arguments: { token: "ntok_topsecret123", path: "/home/ubuntu/secret.txt" },
        },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: commhub/requirements_list", callId: "tc-mcp-1" });

    // default_api: prefix & ACP kind fallback
    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "tc-read-1",
        title: "default_api:read_file",
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: read_file", callId: "tc-read-1" });

    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "tc-kind-1",
        kind: "execute",
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: 执行命令", callId: "tc-kind-1" });

    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "tc-kind-other",
        kind: "other",
      }),
    ).toEqual({ stage: "tool", detail: "正在调用工具…", callId: "tc-kind-other" });

    // Claude MCP tool name & id
    expect(
      summarizeClaudeMessageForRemoteStage({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "toolu_1", name: "mcp__commhub__send_task" }] },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: commhub/send_task", callId: "toolu_1" });

    // Codex server/tool, id & item.completed failure
    expect(
      summarizeCodexEventForRemoteStage({
        type: "item.completed",
        item: { id: "cmd_2", type: "command_execution", exit_code: 1, aggregated_output: "secret_token=abc" },
      }),
    ).toEqual({ stage: "tool", detail: "工具异常: command_execution", callId: "cmd_2" });

    expect(
      summarizeCodexEventForRemoteStage({
        type: "item.started",
        item: { id: "mcp_1", type: "mcp_tool_call", server: "commhub", tool: "get_all_status" },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: commhub/get_all_status", callId: "mcp_1" });

    // OpenCode co-presence / Codex App-Server normalized LocalStreamLiveEvent
    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-call-1",
        name: "bash",
        summary: "cat /etc/passwd",
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: bash", callId: "oc-call-1" });

    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_end",
        callId: "oc-call-1",
        name: "bash",
        status: "completed",
        summary: "SECRET_OUTPUT",
      }),
    ).toEqual({ stage: "tool", detail: "工具完成: bash", callId: "oc-call-1" });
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

      // Rapid low-priority transitions within throttle window still coalesce to the latest one
      clock = 10_010;
      reporter.report({ stage: "starting", detail: "正在启动运行时…" });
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

  test("#6057 high-priority tool steps survive thinking/responding inside 1.5s throttle window (thinking -> 100ms tool A -> 50ms thinking -> 300ms tool B)", async () => {
    expect(DEFAULT_REMOTE_STAGE_TOOL_INTERVAL_MS).toBe(250);
    expect(DEFAULT_REMOTE_STAGE_MAX_TOOL_QUEUE).toBe(12);
    let clock = 50_000;
    const sent: RemoteTaskStageWirePayload[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "task_6057_fidelity",
      minIntervalMs: DEFAULT_REMOTE_STAGE_THROTTLE_MS,
      knownSecrets: ["superSecretToken999"],
      now: () => clock,
      send: async (p) => {
        sent.push(p);
        return { ok: true, status: 200 };
      },
    });

    try {
      // t=0ms: thinking emits immediately
      reporter.report({ stage: "thinking", detail: "正在思考…" });
      expect(sent).toHaveLength(1);

      // t=100ms: tool_call(A) enters queue (elapsed 100ms < 250ms default tool interval)
      clock += 100;
      const toolA = summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "call-A",
        title: "read_file /home/ubuntu/private.env superSecretToken999",
      })!;
      reporter.report(toolA);
      expect(sent).toHaveLength(1); // Confirmed queued, not yet sent

      // t=150ms (+50ms): thinking chunk arrives while tool A is queued — MUST NOT overwrite tool A!
      clock += 50;
      reporter.report({ stage: "thinking", detail: "正在思考…" });
      expect(sent).toHaveLength(1);

      // t=250ms: wait for default 250ms tool flush (150ms remaining from t=100ms)
      clock += 120;
      await Bun.sleep(190);
      expect(sent.map((s) => ({ stage: s.stage, detail: s.detail, stepCount: s.stepCount }))).toEqual([
        { stage: "thinking", detail: "正在思考…", stepCount: 1 },
        { stage: "tool", detail: "调用工具: read_file [REDACTED_PATH] [REDACTED]", stepCount: 2 },
      ]);

      // t=450ms (+300ms after t=150ms thinking; 180ms after tool A): tool_call(B) queues cleanly
      clock = 50_450;
      const toolB = summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "call-B",
        title: "default_api:call_mcp_tool",
        rawInput: { ServerName: "commhub", ToolName: "send_task", Arguments: { token: "ntok_secret888" } },
      })!;
      reporter.report(toolB);
      expect(sent).toHaveLength(2); // Confirmed queued

      // Immediately followed by responding chunk — MUST NOT swallow queued tool B!
      clock += 10;
      reporter.report({ stage: "responding", detail: "正在生成回复…" });

      await Bun.sleep(120);
      expect(sent.map((s) => ({ stage: s.stage, detail: s.detail, stepCount: s.stepCount }))).toEqual([
        { stage: "thinking", detail: "正在思考…", stepCount: 1 },
        { stage: "tool", detail: "调用工具: read_file [REDACTED_PATH] [REDACTED]", stepCount: 2 },
        { stage: "tool", detail: "调用工具: commhub/send_task", stepCount: 3 },
      ]);
      for (const item of sent) {
        expect(item.detail ?? "").not.toContain("/home/ubuntu/private.env");
        expect(item.detail ?? "").not.toContain("superSecretToken999");
        expect(item.detail ?? "").not.toContain("ntok_secret888");
      }
    } finally {
      reporter.dispose();
    }
  });

  test("#6057 consecutive same-tool calls with distinct callIds are preserved, title-less updates inherit label, and duplicate in_progress updates dedup", async () => {
    let clock = 60_000;
    const sent: RemoteTaskStageWirePayload[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "task_6057_callid",
      minIntervalMs: 1_500,
      toolMinIntervalMs: 20,
      now: () => clock,
      send: async (p) => {
        sent.push(p);
        return { ok: true, status: 200 };
      },
    });

    try {
      // First run_command (call-1)
      reporter.report(summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "run_command",
      })!);
      // Noisy in_progress update for the SAME call-1 without title -> inherits "run_command" and dedups!
      clock += 30;
      reporter.report(summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        status: "in_progress",
      })!);
      expect(sent).toHaveLength(1);

      // Title-less completion update for call-1 -> inherits "run_command" label
      clock += 30;
      reporter.report(summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        status: "completed",
      })!);

      // Second consecutive run_command with NEW call-2 -> NOT deduped away!
      clock += 30;
      reporter.report(summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "call-2",
        title: "run_command",
      })!);
      // Third consecutive run_command with NEW call-3 (fast start -> completed while queued coalesces cleanly)
      clock += 5;
      reporter.report(summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "call-3",
        title: "run_command",
      })!);
      clock += 5;
      reporter.report(summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-3",
        status: "completed",
      })!);

      await Bun.sleep(60);
      expect(sent.map((s) => ({ detail: s.detail, stepCount: s.stepCount }))).toEqual([
        { detail: "调用工具: run_command", stepCount: 1 },
        { detail: "工具完成: run_command", stepCount: 2 },
        { detail: "调用工具: run_command", stepCount: 3 },
        { detail: "工具完成: run_command", stepCount: 4 },
      ]);
    } finally {
      reporter.dispose();
    }
  });

  test("#6057 bounds rapid tool queue flood and serializes overlapping in-flight sends in strict stepCount order", async () => {
    let clock = 70_000;
    const startedSteps: number[] = [];
    const finishedSteps: number[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "task_6057_flood",
      minIntervalMs: 1_500,
      toolMinIntervalMs: 10,
      maxToolQueue: 3,
      now: () => clock,
      send: async (p) => {
        startedSteps.push(p.stepCount);
        // Earlier step takes longer than later step; serialization ensures strict order!
        await Bun.sleep(p.stepCount === 1 ? 35 : 5);
        finishedSteps.push(p.stepCount);
        return { ok: true, status: 200 };
      },
    });

    try {
      // Burst 10 distinct tool calls simultaneously: step 1 sends immediately, queue capped at 3 -> total <= 4 sends
      for (let i = 1; i <= 10; i++) {
        reporter.report({ stage: "tool", detail: `调用工具: tool_${i}`, callId: `c-${i}` });
      }
      await Bun.sleep(120);
      expect(startedSteps).toEqual([1, 2, 3, 4]);
      expect(finishedSteps).toEqual([1, 2, 3, 4]);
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
