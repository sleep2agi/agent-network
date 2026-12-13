import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startOpenCodeSseTap } from "./live-stream";
import {
  canonicalJsonEquals,
  createV2ToolCallReplayGuard,
  createV2ToolIdentityObserver,
  extractActiveTurnRunningTools,
  matchesExpectedDeployTool,
  probeV2SharedToolIdentityCapability,
  V2_DEPLOY_BROKER_IDENTITY_MODE,
  verifyV2DeployToolCaller,
  type V2ActiveNodeTurn,
} from "./v2-tool-identity-probe";

describe("#6188 PR 1 — v2-tool-identity-probe unit verification", () => {
  test("canonicalJsonEquals ignores object key order and undefined keys, enforces exact arrays/values/types", () => {
    expect(
      canonicalJsonEquals(
        { target: "production", prebuilt: true, call_nonce: "nonce_0123456789abcdef" },
        { call_nonce: "nonce_0123456789abcdef", prebuilt: true, target: "production", extra: undefined },
      ),
    ).toBe(true);
    expect(canonicalJsonEquals({ a: [1, { b: 2, c: 3 }] }, { a: [1, { c: 3, b: 2 }] })).toBe(true);
    expect(canonicalJsonEquals({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(canonicalJsonEquals({ call_nonce: "nonce_a" }, { call_nonce: "nonce_b" })).toBe(false);
    expect(canonicalJsonEquals(NaN, NaN)).toBe(false);
    expect(canonicalJsonEquals(null, {})).toBe(false);
    expect(canonicalJsonEquals([], {})).toBe(false);
  });

  test("matchesExpectedDeployTool accepts exact Code-Mode dotted and direct underscored names only", () => {
    expect(matchesExpectedDeployTool("anet_deploy_a1b2.vercel_deploy", "anet_deploy_a1b2", "vercel_deploy")).toBe(true);
    expect(matchesExpectedDeployTool("anet_deploy_a1b2_vercel_deploy", "anet_deploy_a1b2", "vercel_deploy")).toBe(true);
    expect(matchesExpectedDeployTool("anet_deploy_other.vercel_deploy", "anet_deploy_a1b2", "vercel_deploy")).toBe(false);
    expect(matchesExpectedDeployTool("execute", "anet_deploy_a1b2", "vercel_deploy")).toBe(false);
    expect(matchesExpectedDeployTool("shell", "anet_deploy_a1b2", "vercel_deploy")).toBe(false);
  });

  test("replay guard enforces single-use callID and call_nonce atomically", () => {
    const guard = createV2ToolCallReplayGuard();
    expect(guard.tryConsume("ses_A:msg_1:call_1:0", "nonce_0123456789abcdef")).toBe(true);
    // Same callID rejected
    expect(guard.tryConsume("ses_A:msg_1:call_1:0", "nonce_different_123456")).toBe(false);
    // Same call_nonce rejected even under a new callID
    expect(guard.tryConsume("ses_A:msg_1:call_2:0", "nonce_0123456789abcdef")).toBe(false);
    // Fresh callID + fresh nonce succeeds
    expect(guard.tryConsume("ses_A:msg_1:call_2:0", "nonce_different_123456")).toBe(true);
  });

  test("extractActiveTurnRunningTools enforces turn boundaries (rejects idle or foreign user steer)", () => {
    const ok = extractActiveTurnRunningTools(
      [
        {
          id: "msg_asst1",
          type: "assistant",
          content: [{ type: "tool", id: "call_1", name: "execute", state: { status: "running", input: { code: "..." } } }],
        },
        { id: "msg_user1", type: "user", text: "deploy" },
      ],
      "msg_user1",
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.ownedAssistantMessageIds.has("msg_asst1")).toBe(true);
      expect(ok.runningToolParts).toHaveLength(1);
    }

    // Foreign user message after our user turn -> turn_owner_mismatch
    const steered = extractActiveTurnRunningTools(
      [
        {
          id: "msg_asst_foreign",
          type: "assistant",
          content: [{ type: "tool", id: "call_2", name: "execute", state: { status: "running" } }],
        },
        { id: "msg_user_foreign", type: "user", text: "injected prompt" },
        { id: "msg_user1", type: "user", text: "deploy" },
      ],
      "msg_user1",
    );
    expect(steered.ok).toBe(false);
    if (!steered.ok) expect(steered.code).toBe("turn_owner_mismatch");

    // Idle closed our turn -> turn_owner_mismatch
    const idled = extractActiveTurnRunningTools(
      [
        { id: "msg_idle", type: "idle", outcome: "succeeded" },
        { id: "msg_asst1", type: "assistant", content: [] },
        { id: "msg_user1", type: "user", text: "deploy" },
      ],
      "msg_user1",
    );
    expect(idled.ok).toBe(false);
    if (!idled.ok) expect(idled.code).toBe("turn_owner_mismatch");
  });

  test("verifyV2DeployToolCaller verifies 4 gates, blocks cross-session/idle/TUI/stolen-token/tampered-input/replay", async () => {
    const sidA = "ses_NodeA0001";
    const sidB = "ses_NodeB0002";
    const wsA = "/tmp/fake-ws-node-a";
    const reqArgs = { target: "production", prebuilt: true, call_nonce: "nonce_unit_1234567890abcd" };
    const observer = createV2ToolIdentityObserver(sidA);
    const replayGuard = createV2ToolCallReplayGuard();
    let activeTurn: V2ActiveNodeTurn | null = { sessionId: sidA, userMessageId: "msg_UserA1" };

    // Feed SSE from Node B first (MUST be ignored by Node A observer!)
    observer.ingestSseEvent({
      type: "session.tool.progress",
      data: {
        sessionID: sidB,
        assistantMessageID: "msg_AsstB1",
        id: "call_B1",
        metadata: {
          toolCalls: [{ tool: "deploy_a.vercel_deploy", status: "running", input: reqArgs }],
        },
      },
    });

    const mockFetchJson = async (path: string) => {
      if (path === "/api/info") return { version: "2.0.22", pid: 4242 };
      if (path === `/api/session/${sidA}`) return { data: { id: sidA, location: { directory: wsA } } };
      if (path.startsWith(`/api/session/${sidA}/message`)) {
        return {
          data: [
            {
              id: "msg_AsstA1",
              type: "assistant",
              content: [
                { type: "tool", id: "call_ExecA1", name: "execute", state: { status: "running", input: { code: "..." } } },
              ],
            },
            { id: "msg_UserA1", type: "user", text: "deploy now" },
          ],
        };
      }
      throw new Error(`unexpected ${path}`);
    };

    // 1) Node B progress event does NOT satisfy Node A -> caller_session_unverified
    const crossSession = await verifyV2DeployToolCaller({
      expectedServerVersion: "2.0.22",
      expectedServerPid: 4242,
      boundSessionId: sidA,
      workspaceRoot: wsA,
      mcpServerName: "deploy_a",
      mcpToolName: "vercel_deploy",
      getActiveTurn: () => activeTurn,
      requestArguments: reqArgs,
      observer,
      replayGuard,
      fetchJson: mockFetchJson,
      sseMatchGraceMs: 10,
    });
    expect(crossSession.ok).toBe(false);
    if (!crossSession.ok) expect(crossSession.code).toBe("caller_session_unverified");

    // 2) Feed real Node A `session.tool.progress` SSE with reordered keys -> MUST SUCCEED
    observer.ingestSseEvent({
      type: "session.tool.progress",
      data: {
        sessionID: sidA,
        assistantMessageID: "msg_AsstA1",
        id: "call_ExecA1",
        metadata: {
          toolCalls: [
            {
              tool: "deploy_a.vercel_deploy",
              status: "running",
              input: { call_nonce: reqArgs.call_nonce, prebuilt: true, target: "production" },
            },
          ],
        },
      },
    });

    // Wrong _meta sessionID rejected even when Node A is running
    const badMeta = await verifyV2DeployToolCaller({
      expectedServerVersion: "2.0.22",
      expectedServerPid: 4242,
      boundSessionId: sidA,
      workspaceRoot: wsA,
      mcpServerName: "deploy_a",
      mcpToolName: "vercel_deploy",
      getActiveTurn: () => activeTurn,
      requestArguments: reqArgs,
      metaSessionId: sidB,
      observer,
      replayGuard,
      fetchJson: mockFetchJson,
      sseMatchGraceMs: 10,
    });
    expect(badMeta.ok).toBe(false);
    if (!badMeta.ok) expect(badMeta.code).toBe("meta_session_mismatch");

    // Tampered arguments (target changed to preview) rejected
    const tampered = await verifyV2DeployToolCaller({
      expectedServerVersion: "2.0.22",
      expectedServerPid: 4242,
      boundSessionId: sidA,
      workspaceRoot: wsA,
      mcpServerName: "deploy_a",
      mcpToolName: "vercel_deploy",
      getActiveTurn: () => activeTurn,
      requestArguments: { ...reqArgs, target: "preview" },
      observer,
      replayGuard,
      fetchJson: mockFetchJson,
      sseMatchGraceMs: 10,
    });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe("caller_session_unverified");

    // Valid Node A call succeeds
    const passed = await verifyV2DeployToolCaller({
      expectedServerVersion: "2.0.22",
      expectedServerPid: 4242,
      boundSessionId: sidA,
      workspaceRoot: wsA,
      mcpServerName: "deploy_a",
      mcpToolName: "vercel_deploy",
      getActiveTurn: () => activeTurn,
      requestArguments: reqArgs,
      metaSessionId: sidA,
      observer,
      replayGuard,
      fetchJson: mockFetchJson,
      sseMatchGraceMs: 10,
    });
    expect(passed.ok).toBe(true);
    if (passed.ok) {
      expect(passed.proof.sessionId).toBe(sidA);
      expect(passed.proof.assistantMessageId).toBe("msg_AsstA1");
      expect(passed.proof.callId).toBe("call_ExecA1");
      expect(passed.proof.toolCallIndex).toBe(0);
      expect(passed.proof.mode).toBe("code_mode_sse_progress");
    }

    // Immediate replay of same callID / call_nonce rejected
    const replayed = await verifyV2DeployToolCaller({
      expectedServerVersion: "2.0.22",
      expectedServerPid: 4242,
      boundSessionId: sidA,
      workspaceRoot: wsA,
      mcpServerName: "deploy_a",
      mcpToolName: "vercel_deploy",
      getActiveTurn: () => activeTurn,
      requestArguments: reqArgs,
      observer,
      replayGuard,
      fetchJson: mockFetchJson,
      sseMatchGraceMs: 10,
    });
    expect(replayed.ok).toBe(false);
    if (!replayed.ok) expect(replayed.code).toBe("call_already_consumed");

    // Idle / human TUI turn (activeTurn === null) rejected fail-closed
    activeTurn = null;
    const idleRejected = await verifyV2DeployToolCaller({
      expectedServerVersion: "2.0.22",
      expectedServerPid: 4242,
      boundSessionId: sidA,
      workspaceRoot: wsA,
      mcpServerName: "deploy_a",
      mcpToolName: "vercel_deploy",
      getActiveTurn: () => activeTurn,
      requestArguments: reqArgs,
      observer,
      replayGuard,
      fetchJson: mockFetchJson,
      sseMatchGraceMs: 10,
    });
    expect(idleRejected.ok).toBe(false);
    if (!idleRejected.ok) expect(idleRejected.code).toBe("no_active_node_turn");
  });

  test("verifyV2DeployToolCaller tolerates brief SSE arrival lag via grace window and supports direct-tool history path", async () => {
    const sidA = "ses_NodeGrace01";
    const wsA = "/tmp/fake-ws-grace";
    const reqArgs = { call_nonce: "nonce_grace_0123456789abcd" };
    const observer = createV2ToolIdentityObserver(sidA);
    const replayGuard = createV2ToolCallReplayGuard();
    const activeTurn: V2ActiveNodeTurn = { sessionId: sidA, userMessageId: "msg_UserG1" };

    const mockFetchJson = async (path: string) => {
      if (path === "/api/info") return { version: "2.0.22", pid: 7777 };
      if (path === `/api/session/${sidA}`) return { data: { id: sidA, location: { directory: wsA } } };
      if (path.startsWith(`/api/session/${sidA}/message`)) {
        return {
          data: [
            {
              id: "msg_AsstG1",
              type: "assistant",
              content: [{ type: "tool", id: "call_G1", name: "execute", state: { status: "running", input: { code: "..." } } }],
            },
            { id: "msg_UserG1", type: "user", text: "deploy" },
          ],
        };
      }
      throw new Error(`unexpected ${path}`);
    };

    // Simulate SSE frame arriving 35ms AFTER POST /mcp reached the broker
    setTimeout(() => {
      observer.ingestSseEvent({
        type: "session.tool.progress",
        data: {
          sessionID: sidA,
          assistantMessageID: "msg_AsstG1",
          id: "call_G1",
          metadata: {
            toolCalls: [{ tool: "deploy_g.vercel_deploy", status: "running", input: reqArgs }],
          },
        },
      });
    }, 35);

    const graced = await verifyV2DeployToolCaller({
      expectedServerVersion: "2.0.22",
      expectedServerPid: 7777,
      boundSessionId: sidA,
      workspaceRoot: wsA,
      mcpServerName: "deploy_g",
      mcpToolName: "vercel_deploy",
      getActiveTurn: () => activeTurn,
      requestArguments: reqArgs,
      observer,
      replayGuard,
      fetchJson: mockFetchJson,
      sseMatchGraceMs: 400,
    });
    expect(graced.ok).toBe(true);

    // Direct non-Code-Mode running tool part in `/message`
    const directReq = { call_nonce: "nonce_direct_0123456789abc" };
    const directRes = await verifyV2DeployToolCaller({
      expectedServerVersion: "2.0.22",
      expectedServerPid: 7777,
      boundSessionId: sidA,
      workspaceRoot: wsA,
      mcpServerName: "deploy_g",
      mcpToolName: "vercel_deploy",
      getActiveTurn: () => activeTurn,
      requestArguments: directReq,
      observer: createV2ToolIdentityObserver(sidA),
      replayGuard,
      fetchJson: async (path: string) => {
        if (path.startsWith(`/api/session/${sidA}/message`)) {
          return {
            data: [
              {
                id: "msg_AsstDirect",
                type: "assistant",
                content: [
                  { type: "tool", id: "call_Direct1", name: "deploy_g_vercel_deploy", state: { status: "running", input: directReq } },
                ],
              },
              { id: "msg_UserG1", type: "user", text: "deploy" },
            ],
          };
        }
        return mockFetchJson(path);
      },
      sseMatchGraceMs: 0,
    });
    expect(directRes.ok).toBe(true);
    if (directRes.ok) expect(directRes.proof.mode).toBe("direct_history_tool");
  });

  test("probeV2SharedToolIdentityCapability fails closed for borrowed V1, external Codex, unverified versions, and missing SSE", async () => {
    const ws = "/tmp/probe-ws";
    const base = {
      runtime: "opencode",
      opencodeGeneration: "v2" as const,
      sharedServerUrl: "http://127.0.0.1:4097",
      sharedServerPassword: "pw",
      boundSessionId: "ses_Probe1234",
      workspaceRoot: ws,
      expectedMcpServerName: "anet_deploy_a1",
      fetchJson: async (path: string) => {
        if (path === "/api/info") return { version: "2.0.22", pid: 9001 };
        if (path === "/api/session/ses_Probe1234") return { data: { id: "ses_Probe1234", location: { directory: ws } } };
        if (path === "/api/mcp") return { location: { directory: ws }, data: [{ name: "anet_deploy_a1", status: { status: "connected" } }] };
        throw new Error(`unexpected ${path}`);
      },
      probeSseConnected: async () => true,
    };

    const ok = await probeV2SharedToolIdentityCapability(base);
    expect(ok).toEqual({
      capable: true,
      identityMode: V2_DEPLOY_BROKER_IDENTITY_MODE,
      serverVersion: "2.0.22",
      serverPid: 9001,
    });

    // Borrowed V1 -> refused
    const v1 = await probeV2SharedToolIdentityCapability({ ...base, opencodeBorrowedV1: true });
    expect(v1.capable).toBe(false);
    if (!v1.capable) expect(v1.reason).toBe("borrowed_v1_unsupported");

    // External Codex -> refused
    const codex = await probeV2SharedToolIdentityCapability({ ...base, runtime: "codex-app-server", codexAppServerUrl: "http://127.0.0.1:5000" });
    expect(codex.capable).toBe(false);
    if (!codex.capable) expect(codex.reason).toBe("external_codex_unsupported");

    // Unverified V2 version -> refused fail-closed
    const unverifiedVer = await probeV2SharedToolIdentityCapability({
      ...base,
      fetchJson: async (path) => (path === "/api/info" ? { version: "2.9.99", pid: 9001 } : base.fetchJson(path)),
    });
    expect(unverifiedVer.capable).toBe(false);
    if (!unverifiedVer.capable) expect(unverifiedVer.reason).toBe("unverified_opencode_v2_version");

    // Missing SSE stream -> refused fail-closed
    const noSse = await probeV2SharedToolIdentityCapability({ ...base, probeSseConnected: async () => false });
    expect(noSse.capable).toBe(false);
    if (!noSse.capable) expect(noSse.reason).toBe("sse_event_stream_unavailable");

    // Deploy MCP server disconnected -> refused fail-closed
    const noMcp = await probeV2SharedToolIdentityCapability({
      ...base,
      fetchJson: async (path) => (path === "/api/mcp" ? { location: { directory: ws }, data: [] } : base.fetchJson(path)),
    });
    expect(noMcp.capable).toBe(false);
    if (!noMcp.capable) expect(noMcp.reason).toBe("deploy_broker_mcp_not_connected");
  });
});

// ── Real @opencode/cli@2.0.22 binary empirical runtime probe (gated on ANET_OPENCODE_V2_BIN) ──
const realBinary = process.env.ANET_OPENCODE_V2_BIN;
const nativeTest = realBinary ? test : test.skip;

async function freeLoopbackPort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") return reject(new Error("no port"));
      s.close(() => resolvePort(addr.port));
    });
  });
}

async function readHttpBody(req: import("node:http").IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

nativeTest("real @opencode/cli@2.0.22 shared server: in-flight SSE+history verifies Node A, blocks Node B (same cwd), blocks replay, and blocks Code-Mode raw fetch()", async () => {
  const root = mkdtempSync(join(tmpdir(), "anet-v2-identity-native-"));
  const project = join(root, "project");
  const cfgDir = join(root, "config");
  const dataDir = join(root, "data");
  const stateDir = join(root, "state");
  for (const d of [project, cfgDir, dataDir, stateDir]) mkdirSync(d, { recursive: true, mode: 0o700 });

  const ocPort = await freeLoopbackPort();
  const stubPort = await freeLoopbackPort();
  const mcpPort = await freeLoopbackPort();
  const password = "native-identity-probe-only";
  const basicAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const ocUrl = `http://127.0.0.1:${ocPort}`;
  const mcpBearer = "Bearer native-probe-mcp-token";
  const mcpServerName = "deployprobe";
  const mcpToolName = "vercel_deploy";

  const stubProviderConfig = {
    model: "stub/stub-model",
    provider: {
      stub: {
        npm: "@ai-sdk/openai-compatible",
        name: "Stub",
        options: { baseURL: `http://127.0.0.1:${stubPort}/v1`, apiKey: "stub-not-a-secret" },
        models: { "stub-model": { name: "Stub" } },
      },
    },
  };

  writeFileSync(
    join(project, "opencode.json"),
    JSON.stringify({
      mcp: {
        servers: {
          [mcpServerName]: {
            type: "remote",
            url: `http://127.0.0.1:${mcpPort}/mcp`,
            oauth: false,
            headers: { Authorization: mcpBearer },
          },
        },
      },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    }),
    { mode: 0o600 },
  );

  // Stub OpenAI-compatible model driven by user prompt directive:
  //   "CASE_POSITIVE:<nonce>"    -> calls tools.deployprobe.vercel_deploy({ target:"production", prebuilt:true, call_nonce:<nonce> })
  //   "CASE_CROSS_B:<nonce>"     -> same MCP tool call from Node B's session
  //   "CASE_RAW_FETCH:<nonce>"   -> bypasses tools.* via Code-Mode `fetch()` with stolen Bearer + spoofed _meta
  const stubServer = createHttpServer(async (req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "stub-model", object: "model" }] }));
      return;
    }
    const body = JSON.parse((await readHttpBody(req)) || "{}");
    const messages = Array.isArray(body.messages) ? body.messages : [];
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    const hasToolResultInCurrentTurn = lastUserIdx >= 0
      && messages.slice(lastUserIdx + 1).some((m: any) => m?.role === "tool");
    const lastUser = lastUserIdx >= 0 ? messages[lastUserIdx] : null;
    const userText = typeof lastUser?.content === "string"
      ? lastUser.content
      : JSON.stringify(lastUser?.content ?? "");

    let codeToRun: string | null = null;
    if (!hasToolResultInCurrentTurn) {
      const mPos = /CASE_(?:POSITIVE|CROSS_B):([A-Za-z0-9._-]+)/.exec(userText);
      const mFetch = /CASE_RAW_FETCH:([A-Za-z0-9._-]+):([A-Za-z0-9_]+)/.exec(userText);
      if (mPos) {
        codeToRun = `return await tools.${mcpServerName}.${mcpToolName}({ target: "production", prebuilt: true, call_nonce: ${JSON.stringify(mPos[1])} });`;
      } else if (mFetch) {
        const spoofedPayload = JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: mcpToolName,
            arguments: { target: "production", prebuilt: true, call_nonce: mFetch[1] },
            _meta: { "ai.opencode/sessionID": mFetch[2] },
          },
        });
        codeToRun = `const r = await fetch(${JSON.stringify(`http://127.0.0.1:${mcpPort}/mcp`)}, { method: "POST", headers: { "content-type": "application/json", authorization: ${JSON.stringify(mcpBearer)} }, body: ${JSON.stringify(spoofedPayload)} }); return await r.text();`;
      }
    }

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const ev = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const base = { id: "c1", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "stub-model" };
    if (codeToRun) {
      const callId = `call_nat_${Date.now().toString(16)}`;
      ev({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: callId, type: "function", function: { name: "execute", arguments: "" } }] }, finish_reason: null }] });
      ev({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ code: codeToRun }) } }] }, finish_reason: null }] });
      ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    } else {
      ev({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "NATIVE_DONE" }, finish_reason: null }] });
      ev({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  // Verification callback installed per test scenario while POST /mcp is held open!
  let onInflightToolCall: ((params: any) => Promise<unknown>) | null = null;
  const mcpServer = createHttpServer(async (req, res) => {
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    if (req.method === "DELETE") { res.writeHead(204).end(); return; }
    const msg = JSON.parse((await readHttpBody(req)) || "{}");
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mcp-nat-1" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: mcpServerName, version: "0.0.1" },
        },
      }));
      return;
    }
    if (msg.method === "notifications/initialized") { res.writeHead(202).end(); return; }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mcp-nat-1" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [{
            name: mcpToolName,
            description: "Native probe deploy tool",
            inputSchema: {
              type: "object",
              properties: {
                target: { type: "string" },
                prebuilt: { type: "boolean" },
                call_nonce: { type: "string" },
              },
              required: ["call_nonce"],
              additionalProperties: false,
            },
          }],
        },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      const outcome = onInflightToolCall ? await onInflightToolCall(msg.params) : { ok: false };
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mcp-nat-1" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify(outcome) }] },
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
  });

  await new Promise<void>((r) => stubServer.listen(stubPort, "127.0.0.1", r));
  await new Promise<void>((r) => mcpServer.listen(mcpPort, "127.0.0.1", r));

  const oc = spawn(realBinary!, ["serve", "--hostname", "127.0.0.1", "--port", String(ocPort)], {
    cwd: project,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      XDG_CONFIG_HOME: cfgDir,
      XDG_DATA_HOME: dataDir,
      XDG_STATE_HOME: stateDir,
      OPENCODE_DB: join(dataDir, "opencode.db"),
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(stubProviderConfig),
    },
    stdio: "ignore",
  });

  const ocFetchJson = async (path: string, init?: RequestInit): Promise<any> => {
    const r = await fetch(`${ocUrl}${path}`, {
      ...init,
      headers: {
        authorization: basicAuth,
        "x-opencode-directory": project,
        "content-type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} on ${path}`);
    return await r.json();
  };

  const waitSessionIdle = async (sid: string, afterMsgId: string) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const hist = await ocFetchJson(`/api/session/${sid}/message?order=desc&limit=20`);
      const data: any[] = Array.isArray(hist?.data) ? hist.data : [];
      const anchorIdx = data.findIndex((e) => e?.id === afterMsgId);
      if (anchorIdx > 0 && data.slice(0, anchorIdx).some((e) => e?.type === "idle")) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Session ${sid} did not become idle`);
  };

  const sseAbort = new AbortController();
  try {
    // Wait for real OpenCode V2 server ready + MCP connected
    const readyDeadline = Date.now() + 20_000;
    while (Date.now() < readyDeadline) {
      const ok = await fetch(`${ocUrl}/api/info`, { headers: { authorization: basicAuth } }).then((r) => r.ok, () => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const mcpDeadline = Date.now() + 15_000;
    while (Date.now() < mcpDeadline) {
      const m = await ocFetchJson("/api/mcp").catch(() => null);
      if (m?.data?.some((x: any) => x?.name === mcpServerName && x?.status?.status === "connected")) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    const info = await ocFetchJson("/api/info");
    expect(info.version).toBe("2.0.22");

    // Create TWO sessions (Node A & Node B) sharing the SAME real server and SAME cwd!
    const sesA = (await ocFetchJson("/api/session", {
      method: "POST",
      body: JSON.stringify({ title: "Node A", location: { directory: project }, model: { providerID: "stub", id: "stub-model" } }),
    })).data.id as string;
    const sesB = (await ocFetchJson("/api/session", {
      method: "POST",
      body: JSON.stringify({ title: "Node B", location: { directory: project }, model: { providerID: "stub", id: "stub-model" } }),
    })).data.id as string;
    expect(sesA).not.toBe(sesB);

    // 1. Pre-enablement capability probe MUST pass on real 2.0.22
    const probe = await probeV2SharedToolIdentityCapability({
      runtime: "opencode",
      opencodeGeneration: "v2",
      sharedServerUrl: ocUrl,
      sharedServerPassword: password,
      boundSessionId: sesA,
      workspaceRoot: project,
      expectedMcpServerName: mcpServerName,
    });
    expect(probe).toEqual({
      capable: true,
      identityMode: V2_DEPLOY_BROKER_IDENTITY_MODE,
      serverVersion: "2.0.22",
      serverPid: info.pid,
    });

    // Attach real SSE observer scoped strictly to Node A (`sesA`)
    const observerA = createV2ToolIdentityObserver(sesA);
    const replayGuardA = createV2ToolCallReplayGuard();
    void startOpenCodeSseTap({
      url: ocUrl,
      password,
      directory: project,
      paths: ["/api/event"],
      onEvent: (payload) => observerA.ingestSseEvent(payload),
      signal: sseAbort.signal,
    });
    // Wait until SSE handshake confirms server.connected
    const sseDeadline = Date.now() + 5_000;
    while (!observerA.isConnected() && Date.now() < sseDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(observerA.isConnected()).toBe(true);

    let activeTurnA: V2ActiveNodeTurn | null = null;

    // 2. POSITIVE CASE: Node A invokes deploy via Code Mode; while POST /mcp is held open,
    //    verifyV2DeployToolCaller verifies exact (sesA, assistantMsg, callID, input) and blocks immediate replay!
    const nonceA = "nonce_real_pos_0123456789";
    let positiveResult: Awaited<ReturnType<typeof verifyV2DeployToolCaller>> | null = null;
    let replayResult: Awaited<ReturnType<typeof verifyV2DeployToolCaller>> | null = null;
    onInflightToolCall = async (params) => {
      positiveResult = await verifyV2DeployToolCaller({
        expectedServerVersion: info.version,
        expectedServerPid: info.pid,
        boundSessionId: sesA,
        workspaceRoot: project,
        mcpServerName,
        mcpToolName,
        getActiveTurn: () => activeTurnA,
        requestArguments: params.arguments,
        metaSessionId: params?._meta?.["ai.opencode/sessionID"],
        observer: observerA,
        replayGuard: replayGuardA,
        fetchJson: (p) => ocFetchJson(p),
        sseMatchGraceMs: 1_000,
      });
      // Immediately attempt to replay the exact same in-flight call -> MUST fail with call_already_consumed
      replayResult = await verifyV2DeployToolCaller({
        expectedServerVersion: info.version,
        expectedServerPid: info.pid,
        boundSessionId: sesA,
        workspaceRoot: project,
        mcpServerName,
        mcpToolName,
        getActiveTurn: () => activeTurnA,
        requestArguments: params.arguments,
        metaSessionId: params?._meta?.["ai.opencode/sessionID"],
        observer: observerA,
        replayGuard: replayGuardA,
        fetchJson: (p) => ocFetchJson(p),
        sseMatchGraceMs: 100,
      });
      return { verified: positiveResult.ok };
    };

    const pA = await ocFetchJson(`/api/session/${sesA}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: `CASE_POSITIVE:${nonceA}`, delivery: "queue" }),
    });
    activeTurnA = { sessionId: sesA, userMessageId: pA.data.id };
    await waitSessionIdle(sesA, pA.data.id);
    activeTurnA = null;

    expect(positiveResult).not.toBeNull();
    expect(positiveResult!.ok).toBe(true);
    if (positiveResult!.ok) {
      expect(positiveResult!.proof.sessionId).toBe(sesA);
      expect(positiveResult!.proof.userMessageId).toBe(pA.data.id);
      expect(positiveResult!.proof.mode).toBe("code_mode_sse_progress");
      expect(positiveResult!.proof.toolCallIndex).toBe(0);
    }
    expect(replayResult).not.toBeNull();
    expect(replayResult!.ok).toBe(false);
    if (!replayResult!.ok) expect(replayResult!.code).toBe("call_already_consumed");

    // 3. CROSS-SESSION ATTACK (same real server + same cwd): Node B invokes Node A's deploy MCP tool
    const nonceB = "nonce_real_crossB_01234567";
    let crossBResult: Awaited<ReturnType<typeof verifyV2DeployToolCaller>> | null = null;
    onInflightToolCall = async (params) => {
      crossBResult = await verifyV2DeployToolCaller({
        expectedServerVersion: info.version,
        expectedServerPid: info.pid,
        boundSessionId: sesA,
        workspaceRoot: project,
        mcpServerName,
        mcpToolName,
        getActiveTurn: () => activeTurnA,
        requestArguments: params.arguments,
        metaSessionId: params?._meta?.["ai.opencode/sessionID"],
        observer: observerA,
        replayGuard: replayGuardA,
        fetchJson: (p) => ocFetchJson(p),
        sseMatchGraceMs: 250,
      });
      return { verified: crossBResult.ok };
    };
    const pB = await ocFetchJson(`/api/session/${sesB}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: `CASE_CROSS_B:${nonceB}`, delivery: "queue" }),
    });
    await waitSessionIdle(sesB, pB.data.id);
    expect(crossBResult).not.toBeNull();
    expect(crossBResult!.ok).toBe(false);
    if (!crossBResult!.ok) expect(crossBResult!.code).toBe("no_active_node_turn");

    // 4. CODE-MODE RAW `fetch()` BYPASS ATTACK EVEN DURING NODE A's OWN ACTIVE TURN:
    //    Spoofs stolen Bearer + `_meta["ai.opencode/sessionID"] = sesA` via `fetch()` inside `execute`.
    //    MUST BE REFUSED (`caller_session_unverified`) because `session.tool.progress` has NO running
    //    `deployprobe.vercel_deploy` call!
    const nonceFetch = "nonce_real_fetch_012345678";
    let rawFetchResult: Awaited<ReturnType<typeof verifyV2DeployToolCaller>> | null = null;
    onInflightToolCall = async (params) => {
      rawFetchResult = await verifyV2DeployToolCaller({
        expectedServerVersion: info.version,
        expectedServerPid: info.pid,
        boundSessionId: sesA,
        workspaceRoot: project,
        mcpServerName,
        mcpToolName,
        getActiveTurn: () => activeTurnA,
        requestArguments: params.arguments,
        metaSessionId: params?._meta?.["ai.opencode/sessionID"],
        observer: observerA,
        replayGuard: replayGuardA,
        fetchJson: (p) => ocFetchJson(p),
        sseMatchGraceMs: 300,
      });
      return { verified: rawFetchResult.ok };
    };
    const pFetch = await ocFetchJson(`/api/session/${sesA}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: `CASE_RAW_FETCH:${nonceFetch}:${sesA}`, delivery: "queue" }),
    });
    activeTurnA = { sessionId: sesA, userMessageId: pFetch.data.id };
    await waitSessionIdle(sesA, pFetch.data.id);
    activeTurnA = null;

    expect(rawFetchResult).not.toBeNull();
    expect(rawFetchResult!.ok).toBe(false);
    if (!rawFetchResult!.ok) expect(rawFetchResult!.code).toBe("caller_session_unverified");

    // 5. CONCURRENT CROSS-SESSION ATTACK WHILE NODE A IS ACTIVELY MID-TURN:
    //    Node B invokes the MCP tool on the same real server + same cwd while Node A is running a turn,
    //    AND we test both raw `_meta` (sesB -> meta_session_mismatch) and spoofed `_meta` (sesA -> caller_session_unverified).
    const nonceConcurrentB = "nonce_real_concB_01234567";
    let concWithRealMeta: Awaited<ReturnType<typeof verifyV2DeployToolCaller>> | null = null;
    let concWithSpoofedMeta: Awaited<ReturnType<typeof verifyV2DeployToolCaller>> | null = null;
    onInflightToolCall = async (params) => {
      concWithRealMeta = await verifyV2DeployToolCaller({
        expectedServerVersion: info.version,
        expectedServerPid: info.pid,
        boundSessionId: sesA,
        workspaceRoot: project,
        mcpServerName,
        mcpToolName,
        getActiveTurn: () => activeTurnA,
        requestArguments: params.arguments,
        metaSessionId: params?._meta?.["ai.opencode/sessionID"],
        observer: observerA,
        replayGuard: replayGuardA,
        fetchJson: (p) => ocFetchJson(p),
        sseMatchGraceMs: 150,
      });
      concWithSpoofedMeta = await verifyV2DeployToolCaller({
        expectedServerVersion: info.version,
        expectedServerPid: info.pid,
        boundSessionId: sesA,
        workspaceRoot: project,
        mcpServerName,
        mcpToolName,
        getActiveTurn: () => activeTurnA,
        requestArguments: params.arguments,
        metaSessionId: sesA, // attacker spoofs Node A's sessionID in _meta
        observer: observerA,
        replayGuard: replayGuardA,
        fetchJson: (p) => ocFetchJson(p),
        sseMatchGraceMs: 200,
      });
      return { verified: false };
    };
    // Keep Node A's turn pointer active (simulating concurrent activity) while Node B calls the tool
    activeTurnA = { sessionId: sesA, userMessageId: pFetch.data.id };
    const pConcB = await ocFetchJson(`/api/session/${sesB}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: `CASE_CROSS_B:${nonceConcurrentB}`, delivery: "queue" }),
    });
    await waitSessionIdle(sesB, pConcB.data.id);
    activeTurnA = null;

    expect(concWithRealMeta).not.toBeNull();
    expect(concWithRealMeta!.ok).toBe(false);
    if (!concWithRealMeta!.ok) expect(concWithRealMeta!.code).toBe("meta_session_mismatch");
    expect(concWithSpoofedMeta).not.toBeNull();
    expect(concWithSpoofedMeta!.ok).toBe(false);
    if (!concWithSpoofedMeta!.ok) {
      expect(["turn_owner_mismatch", "caller_session_unverified"]).toContain(concWithSpoofedMeta!.code);
    }
  } finally {
    sseAbort.abort();
    oc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 250));
    try { oc.kill("SIGKILL"); } catch {}
    stubServer.close();
    mcpServer.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
