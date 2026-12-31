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

  for (const first of [200, 503, 429, "network error"] as const) {
    test(`first send: ${first} — only a transient failure admits the next equivalent event`, async () => {
      let clock = 0;
      const sent: string[] = [];
      const reporter = createTaskRemoteStageReporter({
        taskId: "stage-recovery",
        now: () => clock,
        send: (payload) => postTaskStageToHub({
          commhubUrl: "https://hub.invalid",
          payload,
          fetchImpl: (async (_url: string | URL | Request, _init?: RequestInit) => {
            sent.push(`${payload.stepCount}:${payload.stage}`);
            const status = sent.length === 1 ? first : 200;
            if (status === "network error") throw new TypeError("offline");
            return Response.json({}, { status });
          }) as typeof fetch,
        }),
      });
      try {
        for (clock of [0, 2000, 4000, 6000]) {
          reporter.report({ stage: clock === 6000 ? "responding" : "thinking" });
          await Bun.sleep(0);
          if (clock === 0) expect(sent).toEqual(["1:thinking"]);
        }
        expect(sent).toEqual(first === 200
          ? ["1:thinking", "2:responding"]
          : ["1:thinking", "2:thinking", "3:responding"]);
      } finally {
        reporter.dispose();
      }
    });
  }

  test("429 releases the tool key without bypassing sustained throttling or dispose", async () => {
    let clock = 0;
    const sent: number[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "stage-backoff",
      now: () => clock,
      send: async ({ stepCount }) => {
        sent.push(stepCount);
        return { ok: false, status: 429 };
      },
    });
    try {
      const tool = { stage: "tool", detail: "调用工具: read", callId: "read-1" } as const;
      reporter.report(tool);
      await Bun.sleep(0);
      clock = DEFAULT_REMOTE_STAGE_TOOL_INTERVAL_MS;
      reporter.report(tool);
      await Bun.sleep(0);
      expect(sent).toEqual([1]);
      clock = 1000;
      await Bun.sleep(300);
      expect(sent).toEqual([1, 2]);
      reporter.dispose();
      reporter.report(tool);
      await Bun.sleep(0);
      expect(sent).toEqual([1, 2]);
    } finally {
      reporter.dispose();
    }
  });

  for (const sameKeyAgain of [false, true]) {
    test(`late failure preserves a newer dispatch (same key again: ${sameKeyAgain})`, async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const sent: string[] = [];
      const reporter = createTaskRemoteStageReporter({
        taskId: "stage-race",
        minIntervalMs: 0,
        send: async ({ stage, stepCount }) => {
          sent.push(stage);
          if (stepCount === 1) {
            await gate;
            return { ok: false, status: 503 };
          }
          return { ok: true, status: 200 };
        },
      });
      try {
        reporter.report({ stage: "thinking" });
        reporter.report({ stage: "responding" });
        if (sameKeyAgain) reporter.report({ stage: "thinking" });
        expect(sent).toEqual(["thinking"]);
        release();
        await Bun.sleep(0);
        reporter.report({ stage: sameKeyAgain ? "thinking" : "responding" });
        await Bun.sleep(0);
        expect(sent).toEqual(sameKeyAgain ? ["thinking", "responding", "thinking"] : ["thinking", "responding"]);
      } finally {
        reporter.dispose();
      }
    });
  }

  test("a queued synchronous send error does not poison subsequent sends", async () => {
    const sent: number[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "stage-queue",
      minIntervalMs: 0,
      send: ({ stepCount }) => {
        sent.push(stepCount);
        if (stepCount === 2) throw new TypeError("offline");
        return Promise.resolve({ ok: true, status: 200 });
      },
    });
    try {
      reporter.report({ stage: "starting" });
      reporter.report({ stage: "thinking" });
      await Bun.sleep(0);
      reporter.report({ stage: "thinking" });
      await Bun.sleep(0);
      expect(sent).toEqual([1, 2, 3]);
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

describe("#6249 remote stage sanitized tool target summaries", () => {
  test("OpenCode V2 summarizeLiveStreamEventForRemoteStage extracts readable safe targets across read/edit/write/bash/grep/glob/webfetch/mcp", () => {
    // read: POSIX absolute path, Windows absolute path, and JSON input
    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-r1",
        name: "read",
        summary: "/home/ubuntu/work/2026报销/报销汇总.xlsx",
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: read · 报销汇总.xlsx", callId: "oc-r1" });

    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-r2",
        name: "read",
        summary: "C:\\Users\\alice\\Documents\\2026报销\\报销汇总.xlsx",
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: read · 报销汇总.xlsx", callId: "oc-r2" });

    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-r3",
        name: "read",
        summary: JSON.stringify({ filePath: "/home/ubuntu/repo/server/src/server.ts", offset: 1, limit: 120 }),
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: read · server.ts", callId: "oc-r3" });

    // edit / write: extracts filename only, never leaks content/oldString/newString (including truncated JSON)
    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-e1",
        name: "edit",
        summary: JSON.stringify({
          filePath: "/home/ubuntu/repo/agent-node/src/task-remote-stage.ts",
          oldString: "SECRET_OLD_FILE_BODY",
          newString: "SECRET_NEW_FILE_BODY",
        }),
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: edit · task-remote-stage.ts", callId: "oc-e1" });

    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-w1",
        name: "write",
        summary: '{"filePath":"/home/ubuntu/work/月度报告.md","content":"HUGE_TRUNCATED_BODY_WITHOUT_CLOSING_QUOTE',
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: write · 月度报告.md", callId: "oc-w1" });

    // bash: short command, shell wrapper unwrap, JSON description preference, path shortening, multiline truncation
    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-b1",
        name: "bash",
        summary: "python3 /home/ubuntu/reimburse/check_invoice.py --month 2026-12",
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: bash · python3 check_invoice.py --month 2026-12", callId: "oc-b1" });

    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-b2",
        name: "bash",
        summary: JSON.stringify({
          command: "python3 /home/ubuntu/reimburse/check_invoice.py\necho second-line",
          description: "校验报销发票汇总",
        }),
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: bash · 校验报销发票汇总", callId: "oc-b2" });

    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-b3",
        name: "bash",
        summary: "/bin/bash -lc 'bun test src/task-remote-stage.test.ts'",
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: bash · bun test src/task-remote-stage.test.ts", callId: "oc-b3" });

    // grep / glob
    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-g1",
        name: "grep",
        summary: JSON.stringify({ pattern: "报销金额", path: "/home/ubuntu/reimburse" }),
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: grep · 报销金额", callId: "oc-g1" });

    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-g2",
        name: "glob",
        summary: JSON.stringify({ pattern: "**/*.xlsx", path: "/home/ubuntu/reimburse" }),
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: glob · **/*.xlsx", callId: "oc-g2" });

    // webfetch: domain only, stripping userinfo, path, query & token
    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-f1",
        name: "webfetch",
        summary: JSON.stringify({
          url: "https://user:pass@learn.microsoft.com:8443/en-us/graph/api?access_token=ghp_deadbeef9999#top",
        }),
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: webfetch · learn.microsoft.com", callId: "oc-f1" });

    // MCP tool: preserves server/tool + allowlisted target, never leaks task/message body
    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-m1",
        name: "commhub/send_task",
        summary: JSON.stringify({ alias: "通信鸽3号", task: "PRIVATE_TASK_BODY_NEVER_LEAK" }),
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: commhub/send_task · 通信鸽3号", callId: "oc-m1" });

    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-m2",
        name: "commhub/requirements_get",
        summary: JSON.stringify({ id: "#6249" }),
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: commhub/requirements_get · #6249", callId: "oc-m2" });
  });

  test("strictly redacts secrets/tokens/sensitive paths, clamps overlong targets, and degrades empty/unsafe summaries to bare tool name", () => {
    // Empty, whitespace, empty JSON, and redundant same-as-name summaries degrade cleanly
    for (const summary of [undefined, "", "   ", "{}", "read"]) {
      expect(
        summarizeLiveStreamEventForRemoteStage({
          kind: "tool_start",
          callId: "oc-empty",
          name: "read",
          ...(summary !== undefined ? { summary } : {}),
        }),
      ).toEqual({ stage: "tool", detail: "调用工具: read", callId: "oc-empty" });
    }

    // Sensitive filenames & system paths never leak even as basenames
    for (const sensitivePath of [
      "/home/ubuntu/.env",
      "/home/ubuntu/work/prod.env",
      "/home/ubuntu/.ssh/id_rsa",
      "/home/ubuntu/private/server.pem",
      "/etc/shadow",
      "C:\\Users\\alice\\credentials.json",
      "/home/ubuntu/secret.txt",
    ]) {
      expect(
        summarizeLiveStreamEventForRemoteStage({
          kind: "tool_start",
          callId: "oc-sens",
          name: "read",
          summary: sensitivePath,
        }),
      ).toEqual({ stage: "tool", detail: "调用工具: read", callId: "oc-sens" });
    }

    // Bash command with tokens, CLI secret flags & knownSecrets strictly redacted
    const cmdUpdate = summarizeLiveStreamEventForRemoteStage(
      {
        kind: "tool_start",
        callId: "oc-sec-cmd",
        name: "bash",
        summary:
          "API_KEY=mySecret123 python3 /home/ubuntu/app/sync.py --token sk-secretToken9999 --note myCustomSecretValue",
      },
      { knownSecrets: ["myCustomSecretValue"] },
    )!;
    expect(cmdUpdate.detail).toContain("bash · ");
    expect(cmdUpdate.detail).toContain("sync.py");
    expect(cmdUpdate.detail).not.toContain("/home/ubuntu");
    expect(cmdUpdate.detail).not.toContain("mySecret123");
    expect(cmdUpdate.detail).not.toContain("sk-secretToken9999");
    expect(cmdUpdate.detail).not.toContain("myCustomSecretValue");

    // Malformed webfetch URL with token never leaks URL or token
    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-bad-url",
        name: "webfetch",
        summary: "https://[::1/bad?token=ghp_deadbeef9999",
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: webfetch", callId: "oc-bad-url" });

    // Overlong filename is hard-clamped to <= REMOTE_STAGE_DETAIL_MAX_CHARS
    const longName = `超长报销明细表格_${"数据".repeat(80)}.xlsx`;
    const clamped = summarizeLiveStreamEventForRemoteStage({
      kind: "tool_start",
      callId: "oc-long",
      name: "read",
      summary: `/home/ubuntu/work/${longName}`,
    })!;
    expect(clamped.detail).toContain("调用工具: read · 超长报销明细表格_");
    expect(clamped.detail).not.toContain("/home/ubuntu");
    expect(Array.from(clamped.detail ?? "").length).toBeLessThanOrEqual(REMOTE_STAGE_DETAIL_MAX_CHARS);
    expect(clamped.detail?.endsWith("…")).toBe(true);
  });

  test("reporter reuses tool_start target label for tool_end/error via callId without leaking tool_end output", async () => {
    let clock = 80_000;
    const sent: RemoteTaskStageWirePayload[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "task_6249_pair",
      minIntervalMs: 60,
      toolMinIntervalMs: 20,
      knownSecrets: ["topSecretInvoiceKey"],
      now: () => clock,
      send: async (p) => {
        sent.push(p);
        return { ok: true, status: 200 };
      },
    });

    try {
      // 1. OpenCode V2 read start -> end (tool_end.summary is file body; MUST reuse start target)
      reporter.report(summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-call-read-1",
        name: "read",
        summary: "/home/ubuntu/reimburse/报销汇总.xlsx",
      })!);

      clock += 30;
      reporter.report(summarizeLiveStreamEventForRemoteStage({
        kind: "tool_end",
        callId: "oc-call-read-1",
        name: "read",
        status: "completed",
        summary: "SHEET1_CONFIDENTIAL_CONTENT topSecretInvoiceKey",
      })!);

      // 2. Second read on another file that fails -> 工具异常 keeps exact target label
      clock += 30;
      reporter.report(summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-call-read-2",
        name: "read",
        summary: JSON.stringify({ filePath: "C:\\Users\\alice\\Desktop\\发票明细.pdf" }),
      })!);

      clock += 30;
      reporter.report(summarizeLiveStreamEventForRemoteStage({
        kind: "tool_end",
        callId: "oc-call-read-2",
        name: "read",
        status: "error",
        summary: "ENOENT: /home/ubuntu/reimburse/private",
      })!);

      // 3. Fast start -> end while queued coalesces cleanly to 工具完成 WITH start target
      clock += 5;
      reporter.report(summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "oc-call-bash-3",
        name: "bash",
        summary: "python3 check_invoice.py --key topSecretInvoiceKey",
      })!);
      clock += 5;
      reporter.report(summarizeLiveStreamEventForRemoteStage({
        kind: "tool_end",
        callId: "oc-call-bash-3",
        name: "bash",
        status: "completed",
        summary: "STDOUT_NEVER_SHOWN",
      })!);

      await Bun.sleep(90);
      expect(sent.map((s) => ({ detail: s.detail, stepCount: s.stepCount }))).toEqual([
        { detail: "调用工具: read · 报销汇总.xlsx", stepCount: 1 },
        { detail: "工具完成: read · 报销汇总.xlsx", stepCount: 2 },
        { detail: "调用工具: read · 发票明细.pdf", stepCount: 3 },
        { detail: "工具异常: read · 发票明细.pdf", stepCount: 4 },
        { detail: "工具完成: bash · python3 check_invoice.py --key [REDACTED]", stepCount: 5 },
      ]);

      for (const item of sent) {
        expect(item.detail ?? "").not.toContain("SHEET1_CONFIDENTIAL_CONTENT");
        expect(item.detail ?? "").not.toContain("topSecretInvoiceKey");
        expect(item.detail ?? "").not.toContain("STDOUT_NEVER_SHOWN");
        expect(item.detail ?? "").not.toContain("/home/ubuntu");
        expect(item.detail ?? "").not.toContain("C:\\Users\\alice");
      }
    } finally {
      reporter.dispose();
    }
  });

  test("extracts safe tool targets consistently across Claude, Codex SDK, Codex App-Server, and ACP", async () => {
    // Claude Agent SDK: Read / Bash / Grep / WebFetch / MCP
    expect(
      summarizeClaudeMessageForRemoteStage({
        type: "assistant",
        message: {
          content: [{
            type: "tool_use",
            id: "toolu_read_1",
            name: "Read",
            input: { file_path: "/home/ubuntu/work/报销汇总.xlsx" },
          }],
        },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: Read · 报销汇总.xlsx", callId: "toolu_read_1" });

    expect(
      summarizeClaudeMessageForRemoteStage({
        type: "assistant",
        message: {
          content: [{
            type: "tool_use",
            id: "toolu_mcp_1",
            name: "mcp__commhub__send_task",
            input: { alias: "通信鸽4号", task: "PRIVATE_TASK_PROMPT" },
          }],
        },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: commhub/send_task · 通信鸽4号", callId: "toolu_mcp_1" });

    expect(
      summarizeClaudeMessageForRemoteStage({
        type: "assistant",
        message: {
          content: [{
            type: "tool_use",
            id: "toolu_wf_1",
            name: "WebFetch",
            input: { url: "https://docs.anthropic.com/en/docs?api_key=sk-1234567890" },
          }],
        },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: WebFetch · docs.anthropic.com", callId: "toolu_wf_1" });

    // Codex SDK: command_execution, file_change (multi-file), web_search, mcp_tool_call
    expect(
      summarizeCodexEventForRemoteStage({
        type: "item.started",
        item: {
          id: "codex_cmd_1",
          type: "command_execution",
          command: "bun test /home/ubuntu/repo/agent-node/src/task-remote-stage.test.ts",
        },
      }),
    ).toEqual({
      stage: "tool",
      detail: "调用工具: command_execution · bun test task-remote-stage.test.ts",
      callId: "codex_cmd_1",
    });

    expect(
      summarizeCodexEventForRemoteStage({
        type: "item.completed",
        item: {
          id: "codex_fc_1",
          type: "file_change",
          changes: [
            { path: "/home/ubuntu/repo/agent-node/src/a.ts" },
            { path: "/home/ubuntu/repo/agent-node/src/b.ts" },
            { path: "/home/ubuntu/repo/agent-node/src/c.ts" },
          ],
        },
      }),
    ).toEqual({
      stage: "tool",
      detail: "工具完成: file_change · a.ts, b.ts 等3个文件",
      callId: "codex_fc_1",
    });

    expect(
      summarizeCodexEventForRemoteStage({
        type: "item.started",
        item: { id: "codex_ws_1", type: "web_search", query: "OpenCode V2 tool summary" },
      }),
    ).toEqual({
      stage: "tool",
      detail: "调用工具: web_search · OpenCode V2 tool summary",
      callId: "codex_ws_1",
    });

    // Codex App-Server normalized LocalStreamLiveEvent
    expect(
      summarizeLiveStreamEventForRemoteStage({
        kind: "tool_start",
        callId: "cas-1",
        name: "file_change",
        summary: "/home/ubuntu/repo/src/a.ts, /home/ubuntu/repo/src/b.ts",
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: file_change · a.ts, b.ts", callId: "cas-1" });

    // Antigravity / OpenCode ACP: bare tool title + rawInput, and call_mcp_tool with safe Arguments
    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "acp-r1",
        title: "default_api:read_file",
        rawInput: { Path: "/home/ubuntu/work/报销汇总.xlsx" },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: read_file · 报销汇总.xlsx", callId: "acp-r1" });

    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "acp-cmd-1",
        title: "run_command",
        rawInput: { CommandLine: "bun test", toolSummary: "Unit test execution" },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: run_command · Unit test execution", callId: "acp-cmd-1" });

    expect(
      summarizeAcpUpdateForRemoteStage({
        sessionUpdate: "tool_call",
        toolCallId: "acp-mcp-1",
        title: "default_api:call_mcp_tool",
        rawInput: {
          ServerName: "commhub",
          ToolName: "requirements_get",
          Arguments: { id: "#6249" },
        },
      }),
    ).toEqual({ stage: "tool", detail: "调用工具: commhub/requirements_get · #6249", callId: "acp-mcp-1" });

    // Queued bare Claude content_block_start upgrades in place when assistant tool_use arrives with input
    let clock = 90_000;
    const sent: RemoteTaskStageWirePayload[] = [];
    const reporter = createTaskRemoteStageReporter({
      taskId: "task_6249_claude_upgrade",
      minIntervalMs: 1_500,
      toolMinIntervalMs: 25,
      now: () => clock,
      send: async (p) => {
        sent.push(p);
        return { ok: true, status: 200 };
      },
    });
    try {
      reporter.report({ stage: "thinking", detail: "正在思考…" });
      clock += 5;
      reporter.report(summarizeClaudeMessageForRemoteStage({
        type: "stream_event",
        event: { type: "content_block_start", content_block: { type: "tool_use", id: "toolu_up_1", name: "Read", input: {} } },
      })!);
      clock += 5;
      reporter.report(summarizeClaudeMessageForRemoteStage({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "toolu_up_1", name: "Read", input: { file_path: "/home/ubuntu/work/报销汇总.xlsx" } }],
        },
      })!);
      await Bun.sleep(60);
      expect(sent.map((s) => s.detail)).toEqual([
        "正在思考…",
        "调用工具: Read · 报销汇总.xlsx",
      ]);
    } finally {
      reporter.dispose();
    }
  });
});
