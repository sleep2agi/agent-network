#!/usr/bin/env node
// RFC-029 PR② — deterministic mock-opencode ACP for the CI gate.
//
// Behaves like `opencode acp`: stdin/stdout newline-delimited JSON-
// RPC 2.0. The Phase 0b probe (u8-acp.txt) pins the frame shape we
// emit; this mock replays exactly that shape so runtime.ts + events.ts
// wiring is exercised end-to-end without any external dependency.
//
// State machine:
//   initialize       → agent-info response
//   session/new      → { sessionId, configOptions[] }
//   session/load     → recover an existing session, reject a stale one
//   session/prompt   → stream updates, or return a terminal error
//
// Choose scenarios from wire inputs. No writable fixture directory, shared
// markers or test-only environment variables in the production child.
const stale = "ses_stale_from_prior_boot";
const rescuePrompt = "请用一句面向用户的纯文本给出最终答复（不要用工具，不要 thinking，直接写答案）。";
let activeSession;
let awaitingRescue = false;
let buf = "";
let promptCount = 0;

const write = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};

const stream = (sessionId, msgId, chunks) => {
  for (const c of chunks) {
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: c.kind, messageId: msgId, content: { type: "text", text: c.text }},
      },
    });
  }
};

process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  while (buf.includes("\n")) {
    const idx = buf.indexOf("\n");
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    handleRequest(req);
  }
});

function handleRequest(req) {
  switch (req.method) {
    case "initialize":
      write({
        jsonrpc: "2.0", id: req.id, result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { close: {}, fork: {}, list: {}, resume: {} },
            promptCapabilities: { embeddedContext: true, image: true },
          },
          agentInfo: { name: "MockOpenCode", version: "0.0.0-mock" },
        },
      });
      break;
    case "session/new":
      activeSession = "ses_mock_new";
      write({ jsonrpc: "2.0", id: req.id, result: { sessionId: activeSession, configOptions: [] } });
      break;
    case "session/load":
      if (req.params?.sessionId === stale) {
        write({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "session not found (mock)" }});
      } else {
        activeSession = req.params?.sessionId;
        write({ jsonrpc: "2.0", id: req.id, result: { sessionId: activeSession } });
      }
      break;
    case "session/prompt": {
      promptCount++;
      const { sessionId, prompt } = req.params;
      const text = prompt?.[0]?.text;
      if (!activeSession || sessionId !== activeSession || prompt?.length !== 1 ||
          prompt[0].type !== "text" || (promptCount > 1 && (!awaitingRescue || text !== rescuePrompt))) {
        write({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "unexpected prompt" } });
        return;
      }
      if (text === "fail prompt") {
        write({ jsonrpc: "2.0", id: req.id, error: { code: -32001, message: "mock terminal failure" } });
        return;
      }
      const msgId = "msg_mock_" + promptCount;
      const thinkingOnly = text === "think only";
      awaitingRescue = thinkingOnly;

      // Emit an initial available_commands_update (matches U8 fixture).
      write({
        jsonrpc: "2.0", method: "session/update",
        params: { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [] }},
      });

      // Thinking chunks — always present so the test can assert the
      // thoughtText accumulator works.
      stream(sessionId, msgId, [
        { kind: "agent_thought_chunk", text: "Analyzing " },
        { kind: "agent_thought_chunk", text: "request." },
      ]);

      if (!thinkingOnly) {
        stream(sessionId, msgId, [
          { kind: "agent_message_chunk", text: "hello " },
          { kind: "agent_message_chunk", text: "world" },
        ]);
      }
      // Usage notification.
      write({
        jsonrpc: "2.0", method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 100 + promptCount, size: 100000, cost: { amount: 0, currency: "USD" }}},
      });
      // Terminal response with stopReason + usage.
      write({
        jsonrpc: "2.0", id: req.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: thinkingOnly ? 0 : 2, totalTokens: 12, thoughtTokens: 2 },
          _meta: {},
        },
      });
      break;
    }
    default:
      write({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `method not found: ${req.method}` }});
  }
}
