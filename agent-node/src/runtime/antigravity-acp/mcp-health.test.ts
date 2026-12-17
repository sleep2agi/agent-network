// #6385 (parent #6378, PR1) — Deterministic unit & mock-ACP integration tests for
// Antigravity ACP remote `commhub` MCP mount/health detection, alert logging, and
// backward-compatible status snapshot reporting (zero auto-reconnect in PR1).
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpMcpServerEntry } from "../grok-build-acp/runtime";
import {
  clearAgySessionMcpHealth,
  evaluateAgyMcpHealth,
  formatAgyMcpHealthAlert,
  mcpHealthSnapshotField,
  probeRemoteCommhubMcp,
  sanitizeMcpHealthError,
  type AgyMcpHealthSummary,
} from "./mcp-health";
import { createAgyWarmSessionManager, runAgyAcpTurn } from "./runtime";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-mcp-health-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearAgySessionMcpHealth();
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

/** Minimal mock `agy` binary supporting configurable initialize/session/stderr behavior. */
function writeMockAgy(dir: string): string {
  const scriptPath = join(dir, "mock-agy.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import * as readline from "node:readline";

const logFile = process.env.MOCK_LOG || "";
const log = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + "\\n"); };
log({ kind: "spawn", pid: process.pid });

let seq = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  log({ kind: "rpc", method });
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");

  if (method === "initialize") {
    const httpCap = process.env.MOCK_HTTP_MCP_CAP === "false" ? false : true;
    reply({
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: httpCap } },
      authMethods: [{ id: "oauth-personal", name: "Google" }],
    });
    return;
  }
  if (method === "authenticate") {
    reply({});
    return;
  }
  if (method === "session/new" || method === "session/load") {
    if (process.env.MOCK_HANDSHAKE_STDERR) {
      process.stderr.write(process.env.MOCK_HANDSHAKE_STDERR + "\\n");
    }
    const sessionId = params?.sessionId || ("sess-" + (++seq) + "-" + process.pid);
    const extra = process.env.MOCK_SESSION_MCP_JSON ? { mcpServers: JSON.parse(process.env.MOCK_SESSION_MCP_JSON) } : {};
    reply({ sessionId, ...extra });
    return;
  }
  if (method === "session/set_model") {
    reply({ _meta: { model: { Ok: params?.modelId || "" } } });
    return;
  }
  if (method === "session/prompt") {
    if (process.env.MOCK_PROMPT_STDERR) {
      process.stderr.write(process.env.MOCK_PROMPT_STDERR + "\\n");
    }
    const text = params?.prompt?.[0]?.text || "";
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: params?.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } } },
    }) + "\\n");
    reply({ stopReason: "end_turn" });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function makeMcpServers(opts: { includeCommhub?: boolean; includeUpload?: boolean; token?: string; url?: string } = {}): AcpMcpServerEntry[] {
  const servers: AcpMcpServerEntry[] = [];
  if (opts.includeCommhub !== false) {
    servers.push({
      type: "http",
      name: "commhub",
      url: opts.url ?? "https://hub.example.invalid/mcp",
      headers: [
        { name: "Authorization", value: `Bearer ${opts.token ?? "ntok_secret_test_token_123456"}` },
        { name: "X-Commhub-MCP-Transport", value: "acp-http" },
      ],
    });
  }
  if (opts.includeUpload !== false) {
    servers.push({
      name: "commhub_upload",
      command: "bun",
      args: ["upload.ts"],
      env: [{ name: "COMMHUB_TOKEN", value: opts.token ?? "ntok_secret_test_token_123456" }],
    });
  }
  return servers;
}

function makeMockMcpFetch(behavior: {
  mode: "json_ok" | "sse_ok" | "missing_send_task" | "http_502" | "http_401" | "timeout" | "rpc_error" | "network_error";
  toolNames?: string[];
  counter?: { calls: number };
}): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (behavior.counter) behavior.counter.calls += 1;
    const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
    if (behavior.mode === "timeout") {
      const err = new Error("The operation timed out");
      err.name = "TimeoutError";
      throw err;
    }
    if (behavior.mode === "network_error") {
      throw new Error("ECONNREFUSED https://hub.example.invalid/mcp Bearer ntok_leak_999999");
    }
    if (behavior.mode === "http_502") {
      return new Response("502 Bad Gateway token=ntok_body_secret_777", { status: 502 });
    }
    if (behavior.mode === "http_401") {
      return new Response("Unauthorized Bearer ntok_auth_secret_888", { status: 401 });
    }
    if (behavior.mode === "rpc_error") {
      return Response.json({ jsonrpc: "2.0", id: reqBody.id, error: { code: -32603, message: "internal failure /home/testuser/.anet/secret.json" } });
    }
    if (reqBody.method === "initialize") {
      const initPayload = { jsonrpc: "2.0", id: reqBody.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } };
      if (behavior.mode === "sse_ok") {
        return new Response(`event: message\ndata: ${JSON.stringify(initPayload)}\n\n`, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return Response.json(initPayload);
    }
    const tools = (behavior.toolNames ?? (behavior.mode === "missing_send_task" ? ["get_all_status", "report_status"] : ["send_task", "report_status", "get_all_status"]))
      .map((name) => ({ name }));
    const listPayload = { jsonrpc: "2.0", id: reqBody.id, result: { tools } };
    if (behavior.mode === "sse_ok") {
      return new Response(`event: message\ndata: ${JSON.stringify(listPayload)}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return Response.json(listPayload);
  }) as typeof fetch;
}

describe("#6385 antigravity-acp commhub MCP health detection", () => {
  test("1) healthy remote commhub MCP mount (both JSON and Streamable HTTP SSE) reports healthy with zero alerts", async () => {
    const dir = makeTmpDir();
    const bin = writeMockAgy(dir);
    const warm = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const warnings: string[] = [];
    const observed: AgyMcpHealthSummary[] = [];
    const probeCounter = { calls: 0 };

    try {
      const t1 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        prompt: "first",
        warmSession: warm,
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch({ mode: "sse_ok", counter: probeCounter }),
        warn: (m) => warnings.push(m),
        onMcpHealth: (s) => observed.push(s),
      });

      expect(t1.replyText).toBe("ok:first");
      expect(warnings).toEqual([]);
      expect(observed).toHaveLength(1);
      expect(t1.mcpHealth).toMatchObject({
        status: "healthy",
        phase: "session_init",
        reused_warm: false,
        commhub: { name: "commhub", transport: "http", status: "healthy", connected: true, tool_count: 3, has_send_task: true },
      });
      // Non-probed stdio server stays honest (`unknown`, `connected: null`).
      const uploadEntry = t1.mcpHealth?.servers.find((s) => s.name === "commhub_upload");
      expect(uploadEntry).toMatchObject({ name: "commhub_upload", transport: "stdio", status: "unknown", connected: null });
      expect(probeCounter.calls).toBe(2); // initialize + tools/list

      // Warm reuse within reprobe interval skips redundant HTTP probe and stays healthy.
      const t2 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "second",
        warmSession: warm,
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch({ mode: "sse_ok", counter: probeCounter }),
        mcpWarmReprobeIntervalMs: 60_000,
        warn: (m) => warnings.push(m),
        onMcpHealth: (s) => observed.push(s),
      });
      expect(t2.reusedWarmSession).toBe(true);
      expect(t2.mcpHealth).toMatchObject({ status: "healthy", phase: "session_reuse", reused_warm: true });
      expect(probeCounter.calls).toBe(2);
      expect(warnings).toEqual([]);
    } finally {
      await warm.close();
    }
  }, 20_000);

  test("2) cold & warm reuse silently missing remote commhub MCP emits clear warning without auto-rebuilding (PR1 scope)", async () => {
    const dir = makeTmpDir();
    const logFile = join(dir, "mock.log");
    const bin = writeMockAgy(dir);
    const warm = createAgyWarmSessionManager({ idleTtlMs: 60_000 });
    const warnings: string[] = [];

    try {
      // Case A: remote commhub MCP fails during cold session/new (e.g. Hub 502 outage).
      const t1 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        prompt: "turn-1",
        warmSession: warm,
        env: { MOCK_LOG: logFile },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch({ mode: "http_502" }),
        warn: (m) => warnings.push(m),
      });
      expect(t1.replyText).toBe("ok:turn-1");
      expect(t1.mcpHealth).toMatchObject({
        status: "degraded",
        phase: "session_init",
        reused_warm: false,
        commhub: { status: "degraded", connected: false, reason: "commhub_mcp_http_error", has_send_task: false },
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("[antigravity][mcp-health]");
      expect(warnings[0]).toContain("reason=commhub_mcp_http_error");

      // Case B: warm reuse of that SAME session AFTER remote Hub recovers STILL reports degraded
      // (because that warm ACP child never mounted commhub) when PR2 self-heal is explicitly disabled.
      const t2 = await runAgyAcpTurn({
        cwd: dir,
        binary: bin,
        sessionId: t1.sessionId,
        prompt: "turn-2",
        warmSession: warm,
        env: { MOCK_LOG: logFile },
        mcpServers: makeMcpServers(),
        mcpProbeFetch: makeMockMcpFetch({ mode: "json_ok" }),
        mcpWarmReprobeIntervalMs: 0,
        mcpSelfHeal: false,
        warn: (m) => warnings.push(m),
      });
      expect(t2.reusedWarmSession).toBe(true);
      expect(t2.sessionId).toBe(t1.sessionId);
      expect(t2.mcpHealth).toMatchObject({
        status: "degraded",
        phase: "session_reuse",
        reused_warm: true,
        commhub: { status: "degraded", connected: false, reason: "commhub_mcp_http_error" },
      });
      expect(warnings).toHaveLength(2);
      expect(warnings[1]).toContain("phase=session_reuse");
      expect(warnings[1]).toContain("warm=true");

      // Confirm PR1 did NOT rebuild/respawn the warm ACP child process.
      const spawns = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.kind === "spawn");
      expect(spawns).toHaveLength(1);
    } finally {
      await warm.close();
    }
  }, 20_000);

  test("3) detects missing commhub in mcpServers, session mounting only commhub_upload, and missing send_task tool", async () => {
    // 3a: mcpServers omits commhub completely
    const missingCfg = await evaluateAgyMcpHealth({
      mcpServers: makeMcpServers({ includeCommhub: false }),
      sessionId: "sess-only-upload",
      phase: "session_init",
      reusedWarm: false,
    });
    expect(missingCfg.status).toBe("missing");
    expect(missingCfg.commhub.reason).toBe("commhub_mcp_not_configured");
    expect(formatAgyMcpHealthAlert(missingCfg)).toContain("reason=commhub_mcp_not_configured");

    // 3b: ACP session response lists only commhub_upload (exact #6378 incident shape)
    const sessionMissing = await evaluateAgyMcpHealth({
      mcpServers: makeMcpServers(),
      sessionId: "sess-dropped-commhub",
      phase: "session_reuse",
      reusedWarm: false,
      sessionResponse: { sessionId: "sess-dropped-commhub", mcpServers: [{ name: "commhub_upload", status: "connected" }] },
      probeFetch: makeMockMcpFetch({ mode: "json_ok" }),
    });
    expect(sessionMissing.status).toBe("missing");
    expect(sessionMissing.commhub.reason).toBe("session_missing_commhub_mcp");
    expect(sessionMissing.servers.find((s) => s.name === "commhub_upload")).toMatchObject({ status: "healthy", connected: true });

    // 3c: commhub connected but missing required send_task capability
    const noSendTask = await evaluateAgyMcpHealth({
      mcpServers: makeMcpServers(),
      sessionId: "sess-no-send-task",
      phase: "session_init",
      reusedWarm: false,
      probeFetch: makeMockMcpFetch({ mode: "missing_send_task" }),
    });
    expect(noSendTask.status).toBe("degraded");
    expect(noSendTask.commhub).toMatchObject({ connected: true, tool_count: 2, has_send_task: false, reason: "commhub_mcp_missing_send_task" });
  });

  test("4) detects handshake failures (timeout, 401, RPC error, mcpCapabilities.http=false, and ACP stderr errors)", async () => {
    const httpEntry = makeMcpServers()[0] as Extract<AcpMcpServerEntry, { type: "http" }>;

    const timeoutRes = await probeRemoteCommhubMcp(httpEntry, { fetch: makeMockMcpFetch({ mode: "timeout" }) });
    expect(timeoutRes).toMatchObject({ ok: false, reason: "commhub_mcp_timeout", hasSendTask: false });

    const authRes = await probeRemoteCommhubMcp(httpEntry, { fetch: makeMockMcpFetch({ mode: "http_401" }) });
    expect(authRes).toMatchObject({ ok: false, reason: "commhub_mcp_http_error" });

    const rpcRes = await probeRemoteCommhubMcp(httpEntry, { fetch: makeMockMcpFetch({ mode: "rpc_error" }) });
    expect(rpcRes).toMatchObject({ ok: false, reason: "commhub_mcp_rpc_error" });

    const unsupported = await evaluateAgyMcpHealth({
      mcpServers: makeMcpServers(),
      phase: "session_init",
      reusedWarm: false,
      initResponse: { agentCapabilities: { mcpCapabilities: { http: false } } },
    });
    expect(unsupported.commhub.reason).toBe("acp_http_mcp_unsupported");

    // Post-turn stderr failure downgrades an initially healthy session and alerts immediately.
    const dir = makeTmpDir();
    const bin = writeMockAgy(dir);
    const warnings: string[] = [];
    const observed: AgyMcpHealthSummary[] = [];
    const turn = await runAgyAcpTurn({
      cwd: dir,
      binary: bin,
      prompt: "mid-turn-drop",
      mcpServers: makeMcpServers(),
      mcpProbeFetch: makeMockMcpFetch({ mode: "json_ok" }),
      env: { MOCK_PROMPT_STDERR: "WARN mcp server commhub connection refused: Bearer ntok_stderr_secret_555" },
      warn: (m) => warnings.push(m),
      onMcpHealth: (s) => observed.push(s),
    });
    expect(turn.mcpHealth?.status).toBe("degraded");
    expect(turn.mcpHealth?.commhub.reason).toBe("acp_stderr_mcp_error");
    expect(observed.map((s) => s.status)).toEqual(["healthy", "degraded"]);
    expect(warnings.some((w) => w.includes("reason=acp_stderr_mcp_error"))).toBe(true);
    expect(warnings.join("\n")).not.toContain("ntok_stderr_secret_555");
  }, 20_000);

  test("5) heartbeat snapshot projection is backward-compatible and never leaks tokens, URLs, or host paths", async () => {
    expect(mcpHealthSnapshotField(null)).toEqual({});
    expect(mcpHealthSnapshotField(undefined)).toEqual({});

    const secretToken = "ntok_super_secret_token_do_not_leak_987654";
    const secretUrl = "https://commhub.internal.example/mcp?token=utok_query_secret_111";
    const summary = await evaluateAgyMcpHealth({
      mcpServers: makeMcpServers({ token: secretToken, url: secretUrl }),
      sessionId: "2fd3a10d-full-session-uuid",
      phase: "session_init",
      reusedWarm: false,
      probeFetch: makeMockMcpFetch({ mode: "network_error" }),
    });

    const alert = formatAgyMcpHealthAlert(summary);
    const snapshot = mcpHealthSnapshotField(summary);
    const serialized = JSON.stringify({ alert, snapshot });

    expect(alert).toBeTruthy();
    expect(snapshot).toHaveProperty("mcp_health");
    expect((snapshot.mcp_health as AgyMcpHealthSummary).session_id_prefix).toBe("2fd3a10d");
    expect((snapshot.mcp_health as AgyMcpHealthSummary).commhub.status).toBe("degraded");

    // Zero secret/URL/path leakage across both log alert and heartbeat snapshot.
    for (const forbidden of [secretToken, "ntok_leak_999999", "utok_query_secret_111", "https://hub.example.invalid", "https://commhub.internal.example", "Authorization"]) {
      expect(serialized).not.toContain(forbidden);
    }

    // Direct sanitizer check for local paths & token prefixes.
    const sanitized = sanitizeMcpHealthError("Bearer ntok_abc12345 atok_test9876 failed at https://hub.local/mcp /home/testuser/.anet/config.json");
    expect(sanitized).toContain("Bearer [REDACTED]");
    expect(sanitized).toContain("[REDACTED_TOKEN]");
    expect(sanitized).toContain("[REDACTED_URL]");
    expect(sanitized).toContain("[REDACTED_PATH]");
    expect(sanitized).not.toContain("ntok_abc12345");
    expect(sanitized).not.toContain("atok_test9876");
    expect(sanitized).not.toContain("hub.local");
    expect(sanitized).not.toContain("/home/testuser");

    // String-array session mcpServers keeps sibling servers marked healthy (no early return)
    const stringListSummary = await evaluateAgyMcpHealth({
      mcpServers: makeMcpServers({ url: "https://hub.example/mcp", token: "ntok_secret_value" }),
      sessionId: "ses_str_001",
      phase: "session_init",
      reusedWarm: false,
      sessionResponse: { sessionId: "ses_str_001", mcpServers: ["commhub", "commhub_upload"] },
      probeFetch: makeMockMcpFetch({ mode: "json_ok" }),
    });
    expect(stringListSummary.status).toBe("healthy");
    expect(stringListSummary.servers.find((s) => s.name === "commhub_upload")?.status).toBe("healthy");
  });
});
