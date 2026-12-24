// OpenAI-compatible loopback provider. Only OpenCode can call the separate
// MCP endpoint. Return a tool call only if the real client offered that tool.
const tool = "commhub_send_message";

function stream(model: string, text: string, message?: string) {
  const call = {
    index: 0, id: "call_227", type: "function",
    function: { name: tool, arguments: JSON.stringify({ alias: "test227-target", message }) },
  };
  const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({
    id: "chatcmpl-227", object: "chat.completion.chunk", model, created: 1,
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;
  return new Response(
    chunk({ role: "assistant" }) +
    chunk(message ? { tool_calls: [call] } : { content: text }) +
    chunk({}, message ? "tool_calls" : "stop") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

export function startModel(receipt: string) {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      const { model, messages, tools } = await request.json() as any;
      const content = messages.findLast((m: any) => m.role === "user")?.content;
      const prompt = Array.isArray(content) ? content.map(p => p.text).join(" ") : String(content);
      const outbound = prompt.match(/Call commhub_send_message with alias test227-target and message (OUTBOUND227_\w+)/)?.[1];
      const reply = prompt.match(/Reply with exactly (\w+)/)?.[1];
      if (model !== "loopback") return new Response("unexpected model", { status: 400 });
      if (outbound && tools?.some((t: any) => t.function.name === tool)) {
        const result = messages.find((m: any) => m.role === "tool" && m.tool_call_id === "call_227");
        if (result) {
          seen.push("result");
          return stream(model, JSON.stringify(result).includes(receipt) ? "DELIVERED" : "NO_RECEIPT");
        }
        seen.push("call");
        return stream(model, "", outbound);
      }
      if (reply && tools?.length) {
        seen.push(reply);
        return stream(model, "ANSWER_" + reply);
      }
      // Title generation and other requests without tools are not task turns.
      return stream(model, "Fixture");
    },
  });
  return {
    config: {
      model: "test227/loopback",
      provider: {
        test227: {
          npm: "@ai-sdk/openai-compatible", name: "Fixture",
          options: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "test-only" },
          models: { loopback: { name: "Loopback", tool_call: true } },
        },
      },
    },
    seen,
    stop: () => server.stop(true),
  };
}
