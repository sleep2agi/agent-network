import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTaskRuntimeEvidenceReporter,
  logicalTaskIdFromInbox,
} from "./task-runtime-evidence";

const sourceDir = dirname(fileURLToPath(import.meta.url));

describe("logicalTaskIdFromInbox", () => {
  test("retry/reassign task rows use stable task_id, not fresh inbox.id", () => {
    expect(logicalTaskIdFromInbox({
      id: "fresh-redelivery-row",
      task_id: "stable-logical-task",
      type: "task",
    })).toBe("stable-logical-task");
  });

  test("legacy task rows and non-task rows retain transport identity", () => {
    expect(logicalTaskIdFromInbox({ id: "legacy-row", type: "task" })).toBe("legacy-row");
    expect(logicalTaskIdFromInbox({
      id: "message-row",
      task_id: "must-not-bind-message",
      type: "message",
    })).toBe("message-row");
  });
});

describe("createTaskRuntimeEvidenceReporter", () => {
  test("construction and process admission report no evidence", async () => {
    const reported: string[] = [];
    createTaskRuntimeEvidenceReporter({
      taskId: "task_exact_520",
      report: async (level, taskId) => { reported.push(`${level}:${taskId}`); },
    });
    await Promise.resolve();
    expect(reported).toEqual([]);
  });

  test("submission and many runtime events produce one exact report per level", async () => {
    const reported: string[] = [];
    const reporter = createTaskRuntimeEvidenceReporter({
      taskId: "task_once_520",
      report: async (level, taskId) => { reported.push(`${level}:${taskId}`); },
    });
    reporter.submitted();
    reporter.submitted();
    reporter.consumed();
    reporter.consumed();
    await Promise.resolve();
    expect(reported).toEqual([
      "submitted:task_once_520",
      "consumed:task_once_520",
    ]);
  });

  test("a consumed-only runtime remains honest and lets the Hub imply submission", async () => {
    const reported: string[] = [];
    const reporter = createTaskRuntimeEvidenceReporter({
      taskId: "task_late_proof_520",
      report: async (level, taskId) => { reported.push(`${level}:${taskId}`); },
    });
    reporter.consumed();
    await Promise.resolve();
    expect(reported).toEqual(["consumed:task_late_proof_520"]);
  });

  test("forwards one exact runtime context with the consumed boundary", async () => {
    const reported: unknown[] = [];
    const reporter = createTaskRuntimeEvidenceReporter({
      taskId: "task_context_520",
      report: async (level, taskId, context) => { reported.push({ level, taskId, context }); },
    });
    reporter.consumed({ threadId: "thread_exact", turnId: "turn_exact" });
    reporter.consumed({ threadId: "thread_wrong", turnId: "turn_wrong" });
    await Promise.resolve();
    expect(reported).toEqual([{
      level: "consumed",
      taskId: "task_context_520",
      context: { threadId: "thread_exact", turnId: "turn_exact" },
    }]);
  });

  test("missing logical task identity is a fail-closed no-op", async () => {
    let calls = 0;
    const reporter = createTaskRuntimeEvidenceReporter({
      taskId: null,
      report: async () => { calls++; },
    });
    reporter.submitted();
    reporter.consumed();
    await Promise.resolve();
    expect(calls).toBe(0);
  });

  test("an old-Hub failure is visible but never breaks the model turn", async () => {
    const logs: string[] = [];
    const reporter = createTaskRuntimeEvidenceReporter({
      taskId: "task_old_hub_520",
      report: async () => { throw new Error("unknown tool"); },
      debug: (message) => logs.push(message),
    });
    expect(() => reporter.submitted()).not.toThrow();
    await Bun.sleep(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("unknown tool");
  });
});

describe("agent-node inbox wiring", () => {
  test("keeps transport ACK separate from stable task evidence and replies", () => {
    const cli = readFileSync(resolve(sourceDir, "cli.ts"), "utf8");
    const start = cli.indexOf("async function processInbox()");
    const end = cli.indexOf("async function processOpencodeCopresenceMessages", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const branch = cli.slice(start, end);

    // The invariant is the argument ORDER — the transport id (msg.id) must not
    // reach processTask, which takes the stable logicalTaskId. Match on
    // whitespace-normalised source so that reindenting or wrapping the call
    // cannot fail this: #698 moved it inside runInboxTurnByReplyPolicy's
    // deliverToRuntime closure, which changed nothing but the indentation and
    // broke the old literal that pinned eight spaces per line.
    const norm = (s: string) => s.replace(/\s+/g, " ");
    const branchN = norm(branch);

    expect(branch).toContain("const logicalTaskId = logicalTaskIdFromInbox(msg)");
    expect(branchN).toContain(norm("processTask( runtimeContent, from, logicalTaskId,"));
    expect(branch).toContain("deliverReplyReliably(from, replyBody, logicalTaskId, failed, queueInboxId, replyAckInboxId(msg, failed))");
    expect(branch).toContain('if (delivery === "stale") return;');
    expect(branch).toContain("ackMessage(msg.id)");
    expect(branchN).not.toContain(norm("processTask( runtimeContent, from, msg.id,"));
  });

  test("all runtime dispatch families receive the same task-lifetime reporter", () => {
    const cli = readFileSync(resolve(sourceDir, "cli.ts"), "utf8");
    const start = cli.indexOf("function think(");
    const end = cli.indexOf("async function processTask(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const branch = cli.slice(start, end);

    for (const call of [
      "processWithCodexStdio(task, from, images, evidence)",
      "processWithCodex(task, from, images, evidence)",
      "processWithGrokCopresence(task, from, taskId, images, evidence)",
      "processWithGrokCli(task, from, images, evidence)",
      "processWithGrok(task, from, images, evidence, taskId)",
      // #1879 ③ —— opencode 这条多带一个 taskId：排队项要绑定到具体的任务与
      // 提交者（负责人离开时终止要能点名是谁的那条任务）。reporter 仍然照传。
      "processWithOpencode(task, from, images, evidence, taskId)",
      "processWithCodexAppServer(task, from, taskId, steerIfExternalTurn, evidence, trackReceipt)",
      "processWithClaude(task, from, images, evidence)",
    ]) {
      expect(branch).toContain(call);
    }
  });

  test("codex app-server reports its exact thread and attributable turn", () => {
    const cli = readFileSync(resolve(sourceDir, "cli.ts"), "utf8");
    const start = cli.indexOf("async function processWithCodexAppServer(");
    const end = cli.indexOf("async function processWithGrok(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const branch = cli.slice(start, end);
    expect(branch).toContain("const threadId = session.bridge.getThreadId()");
    expect(branch).toContain("turnId: event.turnId");
    expect(branch).toContain("evidence?.consumed({ threadId, turnId: event.turnId })");
    expect(branch).not.toContain("threadId: task");
  });

  test("SDK and direct-stdio boundaries preserve their distinct evidence semantics", () => {
    const cli = readFileSync(resolve(sourceDir, "cli.ts"), "utf8");
    const section = (from: string, to: string) => {
      const start = cli.indexOf(from);
      const end = cli.indexOf(to, start + from.length);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return cli.slice(start, end);
    };

    const claude = section("async function processWithClaude(", "const CODEX_CONFIG");
    expect(claude.indexOf("const messages = query({ prompt, options })"))
      .toBeLessThan(claude.indexOf("evidence?.submitted()"));
    expect(claude.indexOf("evidence?.submitted()"))
      .toBeLessThan(claude.indexOf("for await (const message of messages)"));
    expect(claude.indexOf("for await (const message of messages)"))
      .toBeLessThan(claude.indexOf("evidence?.consumed()"));

    const codexSdk = section("async function processWithCodex(", "async function ensureCodexStdio(");
    expect(codexSdk.indexOf("await codexThread.runStreamed(input, { signal })"))
      .toBeLessThan(codexSdk.indexOf("evidence?.submitted()"));
    expect(codexSdk.indexOf("for await (const ev of events)"))
      .toBeLessThan(codexSdk.indexOf("evidence?.consumed()"));

    const codexStdio = section("async function processWithCodexStdio(", "function sanitizeGrokCommhubLeak(");
    expect(codexStdio).toContain("evidence?.submitted()");
    expect(codexStdio).not.toContain("evidence?.consumed()");
    expect(codexStdio).toContain("is not authoritative ownership");
  });
});


describe("exact task activity lease reporter",()=>{
 const context={taskId:"own",threadId:"owned_thread",turnId:"owned_turn"};
 const flush=()=>new Promise<void>(resolve=>setTimeout(resolve,0));
 test("activity requires consumption/context and is throttled across event floods",async()=>{
  let clock=0;const events:string[]=[];
  const r=createTaskRuntimeEvidenceReporter({taskId:"own",now:()=>clock,report:async()=>{},reportActivity:async(id)=>{events.push(id)}});
  clock=31_000;r.activity(context);await flush();expect(events).toEqual([]);
  r.consumed(context);clock+=29_999;r.activity(context);await flush();expect(events).toEqual([]);
  clock++;for(let i=0;i<100;i++)r.activity(context);await flush();expect(events).toEqual(["own"]);
  clock+=30_000;r.activity({...context,taskId:"other_task"});r.activity({...context,turnId:"old_turn"});r.activity({...context,threadId:"other_thread"});await flush();expect(events).toHaveLength(1);
  r.activity(context);await flush();expect(events).toEqual(["own","own"]);
 });
 test("pending consumption is ordered before activity; pending activity does not pile up",async()=>{
  let clock=0;let consumeDone!:()=>void,activityDone!:()=>void;const events:string[]=[];
  const r=createTaskRuntimeEvidenceReporter({taskId:"own",now:()=>clock,report:()=>new Promise<void>(resolve=>{consumeDone=resolve}),reportActivity:()=>{events.push("activity");return new Promise<void>(resolve=>{activityDone=resolve})}});
  r.consumed(context);clock=30_000;r.activity(context);await flush();expect(events).toEqual([]);
  consumeDone();await flush();expect(events).toEqual(["activity"]);
  clock+=60_000;r.activity(context);await flush();expect(events).toHaveLength(1);activityDone();await flush();
  r.activity(context);await flush();expect(events).toHaveLength(2);activityDone();
 });
 test("failed activity is bounded and never replays the model or consumption",async()=>{
  let clock=0,consumed=0,activity=0;const logs:string[]=[];
  const r=createTaskRuntimeEvidenceReporter({taskId:"own",now:()=>clock,report:async()=>{consumed++},reportActivity:async()=>{activity++;throw new Error("old Hub")},debug:s=>logs.push(s)});
  r.consumed(context);clock=30_000;r.activity(context);await flush();expect(activity).toBe(1);expect(logs).toHaveLength(1);expect(consumed).toBe(1);
  clock=59_999;r.activity(context);await flush();expect(activity).toBe(1);
  clock=60_000;r.activity(context);await flush();expect(activity).toBe(2);expect(consumed).toBe(1);
 });
});
