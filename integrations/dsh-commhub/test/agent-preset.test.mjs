import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { composeAgentSetup } from "../src/agent-preset.mjs";

describe("composeAgentSetup", () => {
  it("resolves and mounts default agent preset when agentPresets service exists (dsh web profile)", async () => {
    const calls = [];
    const ctx = {
      get(name) {
        if (name !== "agentPresets") return undefined;
        return {
          async resolve(id) {
            calls.push(["resolve", id]);
            return { id: id ?? "standard" };
          },
          async mount(agentCtx, id) {
            calls.push(["mount", agentCtx.tag, id]);
          },
        };
      },
    };

    const { agentPreset, setup } = await composeAgentSetup(ctx, (agentCtx) => {
      calls.push(["installModelSelection", agentCtx.tag]);
    });

    assert.equal(agentPreset, "standard");
    await setup({ tag: "agent-1" });
    assert.deepEqual(calls, [
      ["resolve", undefined],
      ["installModelSelection", "agent-1"],
      ["mount", "agent-1", "standard"],
    ]);
  });

  it("falls through cleanly when agentPresets is absent (headless profile)", async () => {
    const calls = [];
    const ctx = { get: () => undefined };
    const { agentPreset, setup } = await composeAgentSetup(ctx, (agentCtx) => {
      calls.push(["installModelSelection", agentCtx.tag]);
    });

    assert.equal(agentPreset, undefined);
    await setup({ tag: "agent-2" });
    assert.deepEqual(calls, [["installModelSelection", "agent-2"]]);
  });
});
