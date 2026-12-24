import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// Route only the exact Telegram API origin to a loopback TLS listener.
// Keep the node's path, request, abort signal, TLS checks and response handling.
globalThis.fetch = new Proxy(fetch, {
  apply(send, receiver, args) {
    if (typeof args[0] === "string" && args[0].startsWith("https://api.telegram.org/")) {
      args[0] = args[0].replace("https://api.telegram.org/", "https://127.0.0.1:9443/");
    }
    return Reflect.apply(send, receiver, args);
  },
});

// Record every provider turn, including unexpected ones. No network model needed.
async function* query({ prompt }: { prompt: string }) {
  // The node wraps the message in context. Keep only exact fixture lines.
  const lines = typeof prompt === "string" ? prompt.split("\n") : [];
  const message = ["telegram task from mock", "allowed group task"].find(value => lines.includes(value));
  appendFileSync("turns.jsonl", JSON.stringify(message ?? "unexpected") + "\n");
  const failed = message === "telegram task from mock";
  const session_id = crypto.randomUUID();
  yield { type: "system", subtype: "init", session_id };
  yield {
    type: "result", session_id, is_error: failed,
    subtype: failed ? "error_during_execution" : "success",
    result: failed ? "需要设置 ANTHROPIC_API_KEY" : "group reply",
    usage: { input_tokens: 2, output_tokens: 2 }, num_turns: 1, total_cost_usd: 0,
  };
}

const sdk = () => ({ query, createSdkMcpServer: () => ({}), tool: () => ({}) });
const name = "@anthropic-ai/claude-agent-sdk";
const resolved = createRequire("/workspace/agent-node/package.json").resolve(name);
for (const key of [name, resolved, pathToFileURL(resolved).href]) mock.module(key, sdk);
