import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { CodexAppServerBridge } from "./codex-app-server-bridge.js";
import { computeApplyMode } from "./config-apply.js";

class FakeRpcClient extends EventEmitter {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  notify(_method: string, _params?: Record<string, unknown>): void {}
  async request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params });
    if (method === "initialize") return {} as T;
    if (method === "thread/start") return { threadId: "thr_test" } as T;
    if (method === "thread/resume") return { threadId: String(params.threadId || "thr_test") } as T;
    if (method === "turn/start") return { turnId: "turn_1" } as T;
    return {} as T;
  }
}

describe("codex-app-server dynamic turn overrides & hot apply", () => {
  test("injects live model and effort into turn/start and reflects updates on next turn", async () => {
    const client = new FakeRpcClient();
    let current = { model: "gpt-6.3-astra", effort: "high" };
    const bridge = new CodexAppServerBridge({
      client: client as any,
      threadId: "thr_1",
      turnOverrides: () => current,
    });
    await bridge.bootstrap();
    await bridge.startTaskTurn({ taskId: "t1", text: "hello" });
    const firstTurn = client.calls.find((c) => c.method === "turn/start");
    expect(firstTurn?.params.model).toBe("gpt-6.3-astra");
    expect(firstTurn?.params.effort).toBe("high");

    // Simulate turn completion and hot update to max effort + different model
    client.emit("turn/completed", { threadId: "thr_1", turn: { id: "turn_1", status: "completed" } });
    current = { model: "gpt-6.2-sol", effort: "max" };
    await bridge.startTaskTurn({ taskId: "t2", text: "second" });
    const turnCalls = client.calls.filter((c) => c.method === "turn/start");
    expect(turnCalls).toHaveLength(2);
    expect(turnCalls[1]?.params.model).toBe("gpt-6.2-sol");
    expect(turnCalls[1]?.params.effort).toBe("max");
  });

  test("agent-node computeApplyMode classifies codex-app-server model/effort as hot only when capable", () => {
    expect(computeApplyMode({ model: "gpt-6.3-astra" }, {
      runtime: "codex-app-server",
      codexHotConfigCapable: true,
    })).toBe("hot");
    expect(computeApplyMode({ flags: { modelReasoningEffort: "max" } }, {
      runtime: "codex-app-server",
      codexHotConfigCapable: true,
    })).toBe("hot");
    expect(computeApplyMode({ flags: { modelReasoningEffort: "high" } }, {
      runtime: "codex-app-server",
      codexHotConfigCapable: false,
    })).toBe("restart");
  });
});
