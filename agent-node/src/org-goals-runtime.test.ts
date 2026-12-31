import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createOrgGoalsContextSyncer, ORG_GOALS_HEADER, prependOrgGoalsContext } from "./org-goals-context";

// Exercise the CLI's actual prompt expressions without booting its daemon, connecting
// to a Hub or loading SDKs. Only the surrounding SDK/session objects are fixtures.
const cli = readFileSync(new URL("./cli.ts", import.meta.url), "utf8");
function declaration(name: string) {
  const start = cli.indexOf("function " + name + "(");
  if (start < 0) throw Error("missing " + name);
  return cli.slice(start, cli.indexOf("\n}\n", start) + 2);
}
const builders = new Bun.Transpiler({ loader: "ts" }).transformSync(
  ["withOrgGoals", "buildGrokCommhubPrompt", "buildGrokCliCommhubPrompt"].map(declaration).join("\n"),
);
function renderer(name: string, index: number, sync: ReturnType<typeof createOrgGoalsContextSyncer>) {
  const call = declaration(name).match(/withOrgGoals\([\s\S]*?\)(?=;|,\n)/g)?.[index];
  if (!call) throw Error("missing goal injection in " + name);
  const render = new Function("orgGoalsContextSyncer", "prependOrgGoalsContext", "sessionId", `
    const task = "sample task", taskId = "task", from = "sender", promptText = task, claudePrompt = task, workerPrompt = task;
    const SYSTEM_PROMPT = "", ALIAS = "fixture", RUNTIME = "grok", SESSION_ID = "stale";
    const claudeSessionId = sessionId, codexStdioThreadId = sessionId, opencodeSessionId = sessionId;
    const session = { sessionId, threadId: sessionId, bridge: { getThreadId: () => sessionId } };
    const codexThread = { id: sessionId }, runtime = session, opencodeRuntimeSession = session;
    const currentNodeSecretKeysGuidance = () => "", persistentSecretKeysHint = { nextHint: () => "" };
    const prependConfiguredSecretKeysHint = x => x, promptPrefix = "", input = {prompt: task};
    const opts = { prompt: task, from, taskId };
    ${builders}
    return ${call};
  `);
  return (id: string) => render(sync, prependOrgGoalsContext, id) as string;
}

for (const [label, name, index] of [
  ["Claude Code", "processWithClaude", 0], ["Codex SDK", "processWithCodex", 0],
  ["Codex stdio", "processWithCodexStdio", 0], ["Codex app-server", "processWithCodexAppServer", 0],
  ["OpenCode co-presence", "processWithOpencode", 0], ["OpenCode ACP", "processWithOpencode", 1],
  ["Antigravity ACP", "processWithAntigravity", 0], ["Pi", "processWithPi", 0],
  ["Grok ACP", "processWithGrok", 0], ["Grok CLI", "processWithGrokCli", 0],
  ["Grok co-presence", "processWithGrokCopresence", 0],
] as const) {
  test(label + " sends a header once per native session and once per changed summary", async () => {
    let time = 0, goal = "first goal";
    const sync = createOrgGoalsContextSyncer({
      now: () => time, fetchWhoami: async () => ({ ok: true, org_goals: { root_goal: goal } }),
    });
    const render = renderer(name, index, sync);
    await sync.refreshIfStale();
    const first = render("A"), unchanged = render("A");
    expect(first.startsWith(ORG_GOALS_HEADER)).toBe(true);
    expect(first).toBe(sync.getCachedBlock() + "\n\n" + unchanged);
    expect(unchanged).toContain("sample task");
    expect(unchanged).not.toContain(ORG_GOALS_HEADER);
    expect(render("B")).toBe(first);
    expect(render("A")).toBe(unchanged);
    time += 300000;
    goal = "changed goal";
    await sync.refreshIfStale();
    expect(render("A")).toContain(goal);
    expect(render("A")).toBe(unchanged);
    expect(render("B")).toContain(goal);
  });
}

test("isolated workers consume no primary-session fingerprint", async () => {
  const sync = createOrgGoalsContextSyncer({ fetchWhoami: async () => ({ ok: true, org_goals: { root_goal: "goal" } }) });
  await sync.refreshIfStale();
  for (const render of [renderer("runCodexWorktreeTurn", 0, sync), renderer("runIsolatedStudioShortSession", 0, sync)]) {
    expect(render("A")).toContain(ORG_GOALS_HEADER);
    expect(render("A")).toContain(ORG_GOALS_HEADER);
  }
  expect(sync.nextBlockForTurn("A")).toContain(ORG_GOALS_HEADER);
});
