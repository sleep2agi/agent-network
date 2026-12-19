import { describe, expect, it } from "bun:test";
import { forwardToCommhub, injectAgentFromSession } from "./commhub-mcp";

describe("injectAgentFromSession", () => {
  it("adds current alias to outbound task calls", () => {
    expect(injectAgentFromSession("send_task", { alias: "worker", task: "hello" }, "grok测试4"))
      .toEqual({ alias: "worker", task: "hello", from_session: "grok测试4" });
  });

  it("adds current alias to outbound message calls", () => {
    expect(injectAgentFromSession("send_message", { alias: "总指挥", message: "上线了" }, "grok测试4"))
      .toEqual({ alias: "总指挥", message: "上线了", from_session: "grok测试4" });
  });

  it("overrides stale or model-supplied from_session on ntok outbound calls", () => {
    expect(injectAgentFromSession("send_task", { alias: "worker", task: "hello", from_session: "grok测试员" }, "grok测试4"))
      .toEqual({ alias: "worker", task: "hello", from_session: "grok测试4" });
  });

  it("does not add from_session to read-only calls", () => {
    expect(injectAgentFromSession("get_all_status", {}, "grok测试4")).toEqual({});
  });
});

describe("#824 status bridge", () => {
  it("forwards the filter and refuses legacy full payloads for compact reads only", async () => {
    const received: unknown[] = [];
    const hub = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
      const rpc = await req.json() as { method: string; params: { arguments: Record<string, unknown> } };
      if (rpc.method === "initialize") return Response.json({ result: {} });
      const args = rpc.params.arguments;
      received.push(args);
      const data = args.filter_alias === "甲,乙,丙"
        ? { ok: true, compact: true, sessions: [], missing_aliases: ["甲", "乙", "丙"] }
        : { ok: true, sessions: [{ alias: "unfiltered" }] };
      return Response.json({ result: { content: [{ type: "text", text: JSON.stringify(data) }] } });
    } });
    try {
      const call = async (args: Record<string, unknown>) => {
        const r = await forwardToCommhub(`http://127.0.0.1:${hub.port}`, undefined, "get_all_status", args);
        return JSON.parse(r.content[0].text);
      };
      const args = { filter_alias: "甲,乙,丙", compact: true, network_id: "net-test" };
      expect((await call(args)).missing_aliases).toEqual(["甲", "乙", "丙"]);
      expect(received).toEqual([args]);
      expect(await call({ filter_alias: "old", compact: true })).toEqual({ ok: false, error: "compact_status_unsupported" });
      expect((await call({})).sessions[0].alias).toBe("unfiltered");
      expect((await call({ compact: true })).ok).toBe(false);
      expect(received).toHaveLength(3);
    } finally {
      hub.stop(true);
    }
  });
});
