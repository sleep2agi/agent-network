// Pre-fix control only. The post-fix cases drive the real node via the Hub.
import { query } from "@anthropic-ai/claude-agent-sdk";
import { classifyRuntimeResult, formatClassificationError } from "./src/runtime/classify-result";

let session = "";
let diagnostic = "";
for await (const m of query({
  prompt: "请查询系统状态。",
  options: { model: "claude-sonnet-4-5-20250929", maxTurns: 3, settingSources: [] },
})) {
  if (m.type === "system" && m.subtype === "init") session = m.session_id;
  if (m.type !== "result") continue;
  if (m.subtype !== "success" || m.is_error || m.result !== "" || !session ||
      m.session_id !== session || m.num_turns < 1 ||
      !(m.usage.input_tokens > 0 && m.usage.output_tokens > 0)) {
    throw new Error("expected a successful thinking-only SDK result with usage");
  }
  const cls = classifyRuntimeResult(
    { result: m.result, usage: m.usage, totalCostUsd: m.total_cost_usd },
    { baseUrl: process.env.ANTHROPIC_BASE_URL },
  );
  if (cls.kind !== "soft-fail-empty" || cls.code !== "empty_result_after_success") {
    throw new Error("unexpected classification");
  }
  diagnostic = formatClassificationError(cls, { runtime: "claude-agent-sdk", usage: m.usage });
}
if (!diagnostic) throw new Error("no legacy diagnostic");
console.log(JSON.stringify(diagnostic));
