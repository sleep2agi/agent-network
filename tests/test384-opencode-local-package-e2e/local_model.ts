// Loopback OpenAI-compatible SSE model server for offline L6 real opencode-acp turns.
import { appendFileSync, writeFileSync } from "node:fs";

const portFile = process.argv[2];
const hitsFile = process.argv[3];
if (!portFile || !hitsFile) {
  console.error("usage: local_model.ts <portFile> <hitsFile>");
  process.exit(2);
}

const REPLY = "OpenCode offline preview end-to-end reply OK.";

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true });
    }
    if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      return new Response("not found", { status: 404 });
    }
    const body = (await req.json().catch(() => ({}))) as any;
    const model = typeof body?.model === "string" ? body.model : "fixture";
    appendFileSync(hitsFile, `${model}\n`, "utf8");

    if (body?.stream === false) {
      return Response.json({
        id: "chatcmpl-test384",
        object: "chat.completion",
        created: 1,
        model,
        choices: [{ index: 0, message: { role: "assistant", content: REPLY }, finish_reason: "stop" }],
      });
    }

    const chunk = (delta: object, finish_reason: string | null = null) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-test384",
        object: "chat.completion.chunk",
        model,
        created: 1,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;

    const payload =
      chunk({ role: "assistant" }) +
      chunk({ content: REPLY.slice(0, 16) }) +
      chunk({ content: REPLY.slice(16) }) +
      chunk({}, "stop") +
      "data: [DONE]\n\n";

    return new Response(payload, {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    });
  },
});

writeFileSync(portFile, `${server.port}\n`, "utf8");
process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
process.on("SIGINT", () => { server.stop(true); process.exit(0); });
