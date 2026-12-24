// Only the Anthropic HTTP endpoint is replaced. Observe the last user turn so
// a resumed SDK transcript cannot use an earlier prompt to satisfy the test.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

export async function serveModel() {
  const turns = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url.split("?")[0] !== "/v1/messages") {
      res.writeHead(404).end();
      return;
    }
    try {
      let body = "";
      for await (const chunk of req.setEncoding("utf8")) body += chunk;
      const { model, messages, stream } = JSON.parse(body);
      const last = messages.at(-1);
      if (!stream || last.role !== "user") throw Error();
      const text = typeof last.content === "string" ? last.content :
        last.content.filter(b => b.type === "text").map(b => b.text).join("\n");
      const answer = "receipt-" + randomUUID();
      turns.push({ text, answer });
      res.writeHead(200, { "content-type": "text/event-stream" });
      function event(type, fields = {}) {
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      }
      event("message_start", { message: {
        id: "msg_" + randomUUID(), type: "message", role: "assistant", content: [],
        model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 0 },
      } });
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: answer } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 12 } });
      event("message_stop");
      res.end();
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => server.on("error", reject).listen(0, "127.0.0.1", resolve));
  return {
    turns, url: `http://127.0.0.1:${server.address().port}`,
    close() { server.close(); server.closeAllConnections(); },
  };
}
