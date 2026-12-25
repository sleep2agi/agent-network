// Only the upstream model is local. Check the history OpenCode actually
// supplies on a second turn, and its absence after an isolated restart.
export function startModel() {
  const prompts = ["first", "next", "restart"].map(label => label + " request " + crypto.randomUUID());
  const answers = ["hello world", "welcome back", "fresh start"].map(label => label + " " + crypto.randomUUID());
  const models = ["first", "second"];
  const turns: { model: string; history: boolean }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/chat/completions") {
        return new Response("not found", { status: 404 });
      }
      const { model, messages, tools, stream } = await req.json() as any;
      if (!stream || !models.includes(model)) return new Response("unexpected request", { status: 400 });
      // OpenCode also requests session titles. Do not count those as prompts.
      let text = "Title";
      if (tools?.length) {
        const history = messages.filter((m: any) => m.role === "user" || m.role === "assistant");
        const index = turns.length;
        const expected = index === 1 ? [prompts[0], answers[0], prompts[1]] : [prompts[index]];
        turns.push({
          model,
          history: history.length === expected.length && expected.every((marker, i) =>
            history[i].role === (i % 2 ? "assistant" : "user") &&
            JSON.stringify(history[i].content).includes(marker)),
        });
        text = answers[index] ?? "Unexpected extra prompt";
      }
      const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({
        id: "chatcmpl-pr4", object: "chat.completion.chunk", model, created: 1,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;
      return new Response(
        chunk({ role: "assistant" }) + chunk({ content: text.slice(0, 3) }) +
        chunk({ content: text.slice(3) }) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const config = {
    model: "pr4/first",
    provider: {
      pr4: {
        npm: "@ai-sdk/openai-compatible", name: "Local fixture",
        options: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "fixture-only" },
        models: Object.fromEntries(models.map(name => [name, { name, tool_call: true }])),
      },
    },
  };
  return { config, prompts, answers, models, turns, stop: () => server.stop(true) };
}
