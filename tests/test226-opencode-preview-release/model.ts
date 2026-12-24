// Stand in only for the remote LLM. Title generation is not a prompt turn.
export function startModel() {
  const nonce = crypto.randomUUID();
  const prompt = `Return the marker for this request: ${nonce}`;
  const answer = "hello world " + crypto.randomUUID();
  let turns = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      const { model, stream, messages, tools } = await req.json() as any;
      if (model !== "local" || !stream) return new Response("unexpected request", { status: 400 });
      const user = messages.findLast((m: any) => m.role === "user")?.content;
      const turn = tools?.length && JSON.stringify(user)?.includes(prompt);
      if (turn) turns++;
      const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({
        id: "chatcmpl-226", object: "chat.completion.chunk", model, created: 1,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;
      return new Response(
        chunk({ role: "assistant" }) + chunk({ content: turn ? answer : "Title" }) +
        chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const config = {
    model: "test226/local",
    provider: {
      test226: {
        npm: "@ai-sdk/openai-compatible", name: "Fixture",
        options: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "fixture" },
        models: { local: { name: "Local", tool_call: true } },
      },
    },
  };
  return { config, prompt, answer, turns: () => turns, stop: () => server.stop(true) };
}
