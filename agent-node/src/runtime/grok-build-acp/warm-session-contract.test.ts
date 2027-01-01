import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOrgGoalsContextSyncer, fetchOrgWhoamiFromHub, ORG_GOALS_DEFAULT_TTL_MS,
  ORG_GOALS_HEADER, prependOrgGoalsContext,
} from "../../org-goals-context";
import { createHotSecretController, hotManagedEnvKeys, isHotSecretActivationSupported } from "../hot-secrets";
import { runGrokAcpTurn } from "./runtime";
import { createGrokWarmSessionManager } from "./warm-session";

// Real stdio boundary. Only return observations about our fixtures, never dump the environment.
const peer = `
  const input = require("node:readline").createInterface({ input: process.stdin });
  const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
  let opened, sessionId;
  input.on("line", line => {
    const { id, method, params } = JSON.parse(line);
    let result = {};
    if (method === "initialize") result = { authMethods: [{ id: "cached_token" }] };
    if (method === "session/new" || method === "session/load") {
      opened = method;
      sessionId = params.sessionId || "session-" + process.pid;
      result = { sessionId };
    }
    if (method === "session/prompt") {
      const marker = process.env.ANET_TEST_55_MANAGED;
      const text = JSON.stringify({
        pid: process.pid, opened, sameSession: sessionId === params.sessionId,
        prompt: params.prompt[0].text,
        first: marker === "fixture-one", second: marker === "fixture-two", absent: marker === undefined,
        hostLeak: "ANET_TEST_55_AMBIENT" in process.env,
        spreadLeak: "ANET_TEST_55_SPREAD" in process.env,
      });
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text }
      } } });
      result = { stopReason: "end_turn" };
    }
    if (id !== undefined) send({ id, result });
  });
`;

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "grok-contract-"));
  const warm = createGrokWarmSessionManager({ idleTtlMs: 60_000 });
  async function turn(prompt: string, sessionId?: string) {
    const result = await runGrokAcpTurn({
      cwd, binary: process.execPath, argv: ["--no-env-file", "-e", peer],
      warmSession: warm, sessionId, prompt, drainMs: 0, timeoutMs: 5_000,
      env: { ANET_TEST_55_SPREAD: process.env.ANET_TEST_55_SPREAD },
    });
    const wire = JSON.parse(result.replyText);
    expect(wire.sameSession).toBe(true);
    expect(wire.hostLeak).toBe(false);
    expect(wire.spreadLeak).toBe(false);
    return { ...wire, id: result.sessionId, warm: result.reusedWarmSession === true };
  }
  return { cwd, warm, turn, async close() {
    await warm.close("test");
    rmSync(cwd, { recursive: true, force: true });
  } };
}

test("Grok ACP prompt does not wait for org_whoami and delivers each goal once per session", async () => {
  const f = fixture();
  let now = 0;
  const calls: string[] = [];
  let release!: (response: Response) => void;
  const goals = createOrgGoalsContextSyncer({
    now: () => now, timeoutMs: 20_000,
    fetchWhoami: () => fetchOrgWhoamiFromHub({
      hubUrl: "https://fixture.invalid", authToken: "synthetic",
      fetchImpl: (async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)).params.name);
        return new Promise<Response>(resolve => { release = resolve; });
      }) as typeof fetch,
    }),
  });
  const answer = async (goal: string) => {
    const text = JSON.stringify({ ok: true, org_goals: { root_goal: goal } });
    release(Response.json({ result: { content: [{ type: "text", text }] } }));
    await goals.refreshIfStale();
  };
  const turn = (id?: string) => f.turn(prependOrgGoalsContext("work", goals.nextBlockForTurn(id)), id);
  try {
    // The cold prompt completes while the mock Hub response is still withheld.
    const cold = await turn();
    expect(cold.prompt).toBe("work");
    expect(calls).toEqual(["org_whoami"]);
    await answer("goal-alpha");
    const first = await turn(cold.id);
    expect(first.warm).toBe(true);
    expect(first.prompt).toContain(ORG_GOALS_HEADER);
    expect(first.prompt).toContain("goal-alpha");
    expect((await turn(cold.id)).prompt).toBe("work");
    expect(calls).toHaveLength(1);
    now += ORG_GOALS_DEFAULT_TTL_MS;
    expect((await turn(cold.id)).prompt).toBe("work");
    expect(calls).toEqual(["org_whoami", "org_whoami"]);
    await answer("goal-beta");
    const changed = await turn(cold.id);
    expect(changed.prompt).toContain("goal-beta");
    expect(changed.prompt).not.toContain("goal-alpha");
    expect((await turn(cold.id)).prompt).toBe("work");
    goals.resetSession();
    await f.warm.invalidate("session-reset");
    const rebuilt = await turn();
    expect(rebuilt.opened).toBe("session/new");
    expect(rebuilt.prompt).toBe(changed.prompt);
    expect((await turn(rebuilt.id)).prompt).toBe("work");
    expect(calls).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("managed rotation evicts the warm Grok child, preserves the session and drops revoked values", async () => {
  const key = "ANET_TEST_55_MANAGED";
  const keys = [key, "ANET_TEST_55_AMBIENT", "ANET_TEST_55_SPREAD"];
  for (const name of keys) expect(name in process.env).toBe(false);
  const f = fixture();
  const store: Record<string, string> = { [key]: "fixture-one" };
  let busy = false;
  const controller = createHotSecretController({
    env: process.env, nodeDir: f.cwd, shadowedKeys: new Set(), initialManagedKeys: [],
    configEnv: null, readMergedEnv: () => ({ ...store }), isBusy: () => busy,
    hotCapable: isHotSecretActivationSupported({
      runtime: "grok", grokExecutionMode: "acp", hasNodeIdentity: true, hasNodeSecretsDir: true,
    }),
    onEnvApplied: () => f.warm.invalidate("hot-secret-applied"),
  });
  try {
    process.env.ANET_TEST_55_AMBIENT = "ambient-fixture";
    process.env.ANET_TEST_55_SPREAD = "spread-fixture";
    expect(await controller.applyBeforeRuntimeStart({ action: "reload" })).toBe("hot_applied");
    const first = await f.turn("work");
    expect(first).toMatchObject({ first: true, second: false, warm: false });
    expect(await f.turn("work", first.id)).toMatchObject({ pid: first.pid, warm: true, first: true });
    const generation = f.warm.currentGeneration();
    busy = true;
    store[key] = "fixture-two";
    expect(await controller.applyAfterPersist({ action: "put", key })).toBe("hot_pending_idle");
    expect(f.warm.currentGeneration()).toBe(generation);
    expect(f.warm.currentSessionId()).toBe(first.id);
    expect(process.env[key] === "fixture-one").toBe(true);
    busy = false;
    expect(await controller.flushPendingOnIdle()).toBe(true);
    expect(f.warm.currentGeneration()).toBe(generation + 1);
    expect(f.warm.currentSessionId()).toBeUndefined();
    const rotated = await f.turn("work", first.id);
    expect(rotated).toMatchObject({ opened: "session/load", id: first.id, warm: false, first: false, second: true });
    expect(rotated.pid).not.toBe(first.pid);
    expect(await f.turn("work", first.id)).toMatchObject({ pid: rotated.pid, warm: true, first: false, second: true });
    delete store[key];
    expect(await controller.applyAfterPersist({ action: "delete", key })).toBe("hot_applied");
    expect(hotManagedEnvKeys().has(key)).toBe(false);
    expect(key in process.env).toBe(false);
    expect(await f.turn("work", first.id)).toMatchObject({ warm: false, absent: true, opened: "session/load" });
  } finally {
    controller.dispose();
    for (const name of keys) delete process.env[name];
    await f.close();
  }
});

// Pin the production seams used by the behavioural tests without booting a live node.
test("CLI binds the Grok ACP prompt, clear-session and managed rotation to the same warm runtime", () => {
  const cli = readFileSync(join(import.meta.dir, "../../cli.ts"), "utf8");
  const acp = cli.slice(cli.indexOf("async function processWithGrok("), cli.indexOf("function buildGrokCliCommhubPrompt("));
  expect(acp).toContain("prompt: withOrgGoals(promptPrefix + buildGrokCommhubPrompt(task, from, taskId), sessionId)");
  expect(acp).toContain("warmSession: getDefaultGrokWarmSession()");
  expect(cli).toMatch(/function clearGrokSession\([^)]*\)\s*\{\s*orgGoalsContextSyncer\.resetSession\(\)/);
  const hook = cli.slice(cli.indexOf("onEnvApplied: async"), cli.indexOf("function triggerNodeSecretsReconcile("));
  expect(hook).toContain('RUNTIME === "grok" && GROK_EXECUTION_MODE === "acp"');
  expect(hook).toContain('invalidateGrokWarmSession("hot-secret-applied")');
});
