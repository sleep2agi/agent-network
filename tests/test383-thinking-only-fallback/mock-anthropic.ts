// Only the vendor is simulated. The SDK can issue several HTTP requests
// for one query, including after an end_turn containing only thinking.
// Answer only the explicit follow-up, never a retry of the original ask.
const mode = process.env.SCENE;
const ask = "请查询系统状态。";
const followUp = "请用一句面向用户的纯文本给出最终答复（不要用工具，不要 thinking，直接写答案）。";
const stats = { initial: 0, followUps: 0, answers: 0, resumed: true, unexpected: 0 };
let session = "";

function text(message: { role: string; content: string | { type: string; text?: string }[] }) {
  if (message?.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.filter(c => c.type === "text").map(c => c.text).join("\n");
}

function anthropicSseStream(phase: "thinking-only" | "text-final") {
  const encoder = new TextEncoder();
  const messageId = `msg_${Date.now().toString(36)}_${phase}`;
  const model = "claude-sonnet-4-5-20250929";

  const events: Array<[string, unknown]> = [];

  events.push(["message_start", {
    type: "message_start",
    message: {
      id: messageId,
      type: "message",
      role: "assistant",
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 42, output_tokens: 0 },
    },
  }]);

  if (phase === "thinking-only") {
    events.push(["content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    }]);
    events.push(["content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "thinking_delta",
        thinking: "工具查询被 channel 拒绝, 我需要考虑其他方式回答, 但看起来我还没写出面向用户的答复...",
      },
    }]);
    events.push(["content_block_stop", { type: "content_block_stop", index: 0 }]);
  } else {
    events.push(["content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }]);
    events.push(["content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "text_delta",
        text: "抱歉，本轮工具不可用；不过你可以告诉我具体想查什么，我尽量用其他方式回答。",
      },
    }]);
    events.push(["content_block_stop", { type: "content_block_stop", index: 0 }]);
  }

  events.push(["message_delta", {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: phase === "thinking-only" ? 33 : 25 },
  }]);
  events.push(["message_stop", { type: "message_stop" }]);

  const body = events
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");

  return encoder.encode(body);
}

Bun.serve({
  hostname: "127.0.0.1",
  port: 9400,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/_stats") return Response.json(stats);
    if (path !== "/anthropic/v1/messages" || req.method !== "POST") {
      return new Response("not found", { status: 404 });
    }

    const data = await req.json();
    const last = text(data.messages.at(-1));
    const rescue = last.includes(followUp);
    const id = JSON.parse(data.metadata.user_id).session_id;
    if (data.stream !== true || !id || (!rescue && (!last.includes(ask) || stats.followUps))) {
      stats.unexpected++;
      return new Response("unexpected request", { status: 400 });
    }
    if (rescue) {
      stats.followUps++;
      stats.resumed &&= id === session && data.messages.length > 1 && text(data.messages[0]).includes(ask);
    } else {
      session ||= id;
      stats.initial++;
    }

    const answer = mode === "direct" || (rescue && mode !== "repeat");
    if (answer) stats.answers++;
    return new Response(anthropicSseStream(answer ? "text-final" : "thinking-only"), {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  },
});
