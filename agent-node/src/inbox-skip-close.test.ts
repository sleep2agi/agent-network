import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  classifyInboundSkip,
  closeLowValueTask,
  closeSelfTaskWithoutWakeup,
  closeSkippedTask,
  createSelfTaskCircuitBreaker,
  formatCloseOutcome,
  isIMBridgeMessage,
  isTrustedSelfTrigger,
  OWN_PREFIX_CLOSE_REASON,
  SELF_CHAIN_CLOSE_REASON,
  SELF_DUPLICATE_CLOSE_REASON,
  SELF_RATE_LIMIT_CLOSE_REASON,
  SELF_TASK_CLOSE_REASON,
  type HubToolCall,
  type InboundSkipInput,
} from "./inbox-skip-close";

const ALIAS = "node-a";

function verdict(over: Partial<InboundSkipInput>): string | null {
  return classifyInboundSkip({
    alias: ALIAS,
    from: "peer-b",
    content: "please do the thing",
    msgType: "task",
    imBridge: false,
    now: 100_000,
    cooldownMs: 5000,
    isLowValue: (t) => t.trim().toLowerCase() === "ok",
    ...over,
  });
}

/** Fake Hub: records every tool call and models the task rows + inbox it touches. */
function fakeHub(
  seed: Array<{ task_id: string; from: string; to: string; content: string; meta?: Record<string, unknown> | null }> = [],
) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const tasks = new Map<string, { status: string; result?: string; from: string; to: string; content: string }>();
  const inbox: Array<{
    id: string;
    task_id: string;
    type: string;
    from: string;
    to: string;
    content: string;
    meta?: Record<string, unknown> | null;
  }> = [];
  let seq = 0;
  for (const t of seed) {
    tasks.set(t.task_id, { status: "delivered", from: t.from, to: t.to, content: t.content });
    inbox.push({
      id: `in-${++seq}`,
      task_id: t.task_id,
      type: "task",
      from: t.from,
      to: t.to,
      content: t.content,
      meta: t.meta ?? null,
    });
  }
  const call: HubToolCall = async (tool, args) => {
    calls.push({ tool, args });
    const id = String(args.task_id ?? args.task ?? "");
    const row = tasks.get(id);
    const open = row && ["created", "delivered", "acked", "running"].includes(row.status);
    switch (tool) {
      case "cancel_task":
        if (!open) return { ok: false, task_id: id, cancelled: false };
        row!.status = "cancelled";
        row!.result = String(args.reason);
        return { ok: true, task_id: id, cancelled: true };
      case "report_completion":
        // Hub: replied by task_id, no inbox row for the sender.
        if (open) { row!.status = "replied"; row!.result = String(args.result); }
        return { ok: true, completion_id: "c1" };
      case "send_task": {
        const tid = `t-${++seq}`;
        tasks.set(tid, { status: "delivered", from: ALIAS, to: String(args.alias), content: String(args.task) });
        inbox.push({
          id: `in-${seq}`,
          task_id: tid,
          type: "task",
          from: ALIAS,
          to: String(args.alias),
          content: String(args.task),
          meta: (args.meta as Record<string, unknown> | undefined) ?? null,
        });
        return { ok: true, task_id: tid };
      }
      case "send_reply":
        if (open) { row!.status = "replied"; row!.result = String(args.text); }
        inbox.push({ id: `in-${++seq}`, task_id: `r-${seq}`, type: "reply", from: ALIAS, to: row?.from ?? "", content: String(args.text) });
        return { ok: true };
      default:
        throw new Error(`unexpected tool ${tool}`);
    }
  };
  return { call, calls, tasks, inbox };
}

describe("classifyInboundSkip (#519 / #6264)", () => {
  test("0-tolerance echo guards: self reply and own-prefix are ALWAYS blocked", () => {
    expect(verdict({ from: ALIAS, msgType: "reply" })).toBe("self");
    expect(verdict({ from: ALIAS, msgType: "reply", imBridge: true, trustedSelfTrigger: true })).toBe("self");
    expect(verdict({ from: ALIAS, msgType: "message" })).toBe("self");
    expect(verdict({ content: `[${ALIAS}] done` })).toBe("own-prefix");
    expect(verdict({ from: ALIAS, content: `[${ALIAS}] done`, trustedSelfTrigger: true })).toBe("own-prefix");
  });

  test("#6264 standalone bare self-sent task runs when circuit breaker admits it, and trips when breaker rejects", () => {
    expect(verdict({ from: ALIAS, content: "DeepSeek V4.1 Flash published", selfLoopReason: null })).toBeNull();
    expect(verdict({ from: ALIAS, content: "keep going", selfLoopReason: "self-chain" })).toBe("self-chain");
    expect(verdict({ from: ALIAS, content: "keep going", selfLoopReason: "self-rate-limit" })).toBe("self-rate-limit");
    expect(verdict({ from: ALIAS, content: "keep going", selfLoopReason: "self-duplicate" })).toBe("self-duplicate");
  });

  test("#6264 trusted external self-triggers (meta.im.bridge / allow_self / external_trigger / trigger / source) bypass bare self-task breaker", () => {
    expect(verdict({ from: ALIAS, imBridge: true, selfLoopReason: "self-chain" })).toBeNull();
    expect(verdict({ from: ALIAS, trustedSelfTrigger: true, selfLoopReason: "self-chain" })).toBeNull();

    expect(isIMBridgeMessage({ meta: { im: { bridge: "feishu" } } })).toBe(true);
    expect(isIMBridgeMessage({ meta_json: JSON.stringify({ im: { bridge: "telegram" } }) })).toBe(true);
    expect(isIMBridgeMessage({ meta: { allow_self: true } })).toBe(false);

    for (const msg of [
      { meta: { im: { bridge: "feishu" } } },
      { meta: { im: { bridge: "slack" } } },
      { meta: { allow_self: true } },
      { meta_json: JSON.stringify({ external_trigger: true }) },
      { meta: { trigger: "vip_sentinel" } },
      { meta: { source: "deepseek_watcher" } },
    ]) {
      expect(isTrustedSelfTrigger(msg)).toBe(true);
    }
    for (const msg of [null, {}, { meta: null }, { meta_json: "" }, { meta: { auth_origin: "node" } }, { meta: { allow_self: false } }]) {
      expect(isTrustedSelfTrigger(msg)).toBe(false);
    }
  });

  test("ordinary peer tasks, even short or rapid, run", () => {
    expect(verdict({})).toBeNull();
    expect(verdict({ content: "ok" })).toBeNull();
    expect(verdict({ lastReplyAt: 99_000 })).toBeNull();
  });

  test("non-actionable chatter keeps cooldown and low-value filters", () => {
    expect(verdict({ msgType: "message", lastReplyAt: 99_000 })).toBe("cooldown");
    expect(verdict({ msgType: "message", content: "ok" })).toBe("low-value-inbound");
    expect(verdict({ msgType: "message", from: "hub", lastReplyAt: 99_000 })).toBeNull();
  });
});

describe("createSelfTaskCircuitBreaker (#6264)", () => {
  test("admits standalone sentinel alerts, blocks nested/consecutive self-chain, short-window duplicate, and burst >3/60s", () => {
    const breaker = createSelfTaskCircuitBreaker({
      windowMs: 60_000,
      maxPerWindow: 3,
      duplicateWindowMs: 30_000,
      selfChainGraceMs: 3_000,
    });

    // 1st alert at t=10s -> admitted
    expect(breaker.evaluateAndAdmit({ content: "DeepSeek API page updated", now: 10_000 })).toBeNull();
    breaker.beginSelfTurn("t-alert-1");
    // While 1st self-task is active, another bare self-task trips self-chain
    expect(breaker.evaluateAndAdmit({ content: "nested self task", now: 12_000 })).toBe("self-chain");
    breaker.endSelfTurn("t-alert-1", 15_000);

    // Immediately after self-turn ends (within 3s grace), self-chain trips
    expect(breaker.evaluateAndAdmit({ content: "immediate followup", now: 16_000 })).toBe("self-chain");

    // Same content within 30s dedup window -> self-duplicate
    expect(breaker.evaluateAndAdmit({ content: "DeepSeek API page updated", now: 25_000 })).toBe("self-duplicate");

    // Different content after grace window -> admitted (2nd & 3rd in 60s)
    expect(breaker.evaluateAndAdmit({ content: "DeepSeek HF model uploaded", now: 25_000 })).toBeNull();
    expect(breaker.evaluateAndAdmit({ content: "DeepSeek blog announcement", now: 45_000 })).toBeNull();

    // 4th bare self-task within 60s -> self-rate-limit
    expect(breaker.evaluateAndAdmit({ content: "DeepSeek 4th burst alert", now: 55_000 })).toBe("self-rate-limit");

    // Once 1st entry slides out of 60s window (>70s), new alert is admitted again
    expect(breaker.evaluateAndAdmit({ content: "DeepSeek later alert", now: 75_000 })).toBeNull();

    // Reply-linked or child of recent self-task -> self-chain
    expect(breaker.evaluateAndAdmit({ content: "reply chain", now: 90_000, inReplyTo: "t-prev" })).toBe("self-chain");
    expect(breaker.evaluateAndAdmit({ content: "child chain", now: 90_000, parentTaskId: "t-alert-1" })).toBe("self-chain");
  });
});

describe("closeSkippedTask (#519 / #6264)", () => {
  test("a skipped self-sent task (self / self-chain / self-rate-limit / self-duplicate) is cancelled with an explicit reason", async () => {
    const cases = [
      ["t-self", "self", SELF_TASK_CLOSE_REASON],
      ["t-chain", "self-chain", SELF_CHAIN_CLOSE_REASON],
      ["t-rate", "self-rate-limit", SELF_RATE_LIMIT_CLOSE_REASON],
      ["t-dup", "self-duplicate", SELF_DUPLICATE_CLOSE_REASON],
    ] as const;
    for (const [tid, reason, expected] of cases) {
      const hub = fakeHub([{ task_id: tid, from: ALIAS, to: ALIAS, content: "wake up" }]);
      const out = await closeSkippedTask(hub.call, { taskId: tid, msgType: "task", reason });
      expect(out).toEqual({ kind: "closed", tool: "cancel_task" });
      expect(hub.calls).toEqual([{ tool: "cancel_task", args: { task_id: tid, reason: expected } }]);
      expect(hub.tasks.get(tid)!.status).toBe("cancelled");
      expect(hub.tasks.get(tid)!.result).toContain("reply-loop guard");
    }
  });

  test("own-prefix echoes are cancelled with their own reason", async () => {
    const hub = fakeHub([{ task_id: "t-echo", from: "peer-b", to: ALIAS, content: `[${ALIAS}] done` }]);
    const out = await closeSkippedTask(hub.call, { taskId: "t-echo", msgType: "task", reason: "own-prefix" });
    expect(out.kind).toBe("closed");
    expect(hub.tasks.get("t-echo")!.result).toBe(OWN_PREFIX_CLOSE_REASON);
  });

  test("closing writes nothing to any inbox — it cannot wake the sender", async () => {
    const hub = fakeHub([{ task_id: "t-self", from: ALIAS, to: ALIAS, content: "wake up" }]);
    const before = hub.inbox.length;
    await closeSkippedTask(hub.call, { taskId: "t-self", msgType: "task", reason: "self-chain" });
    expect(hub.inbox.length).toBe(before);
    expect(hub.calls.map((c) => c.tool)).not.toContain("send_reply");
    expect(hub.calls.map((c) => c.tool)).not.toContain("send_task");
  });

  test("rows without a task, and filter reasons that are not loop guards, make no Hub call", async () => {
    const hub = fakeHub();
    for (const [msgType, reason] of [["message", "self"], ["reply", "self"], ["task", "cooldown"], ["task", "low-value-inbound"]]) {
      expect((await closeSkippedTask(hub.call, { taskId: "t1", msgType, reason })).kind).toBe("not-applicable");
    }
    expect((await closeSkippedTask(hub.call, { taskId: "", msgType: "task", reason: "self" })).kind).toBe("not-applicable");
    expect(hub.calls).toEqual([]);
  });

  test("an already-terminal task reports not-closed; a Hub error never throws", async () => {
    const hub = fakeHub([{ task_id: "t-done", from: ALIAS, to: ALIAS, content: "x" }]);
    hub.tasks.get("t-done")!.status = "replied";
    expect((await closeSkippedTask(hub.call, { taskId: "t-done", msgType: "task", reason: "self" })).kind).toBe("not-closed");
    const boom: HubToolCall = async () => { throw new Error("hub down"); };
    const out = await closeSkippedTask(boom, { taskId: "t1", msgType: "task", reason: "self" });
    expect(out.kind).toBe("error");
    expect(formatCloseOutcome("t1", out)).toContain("hub down");
  });
});

describe("closeLowValueTask & closeSelfTaskWithoutWakeup (#519 / #6264)", () => {
  test("a low-value result closes the task as replied via report_completion, without an inbox reply", async () => {
    const hub = fakeHub([{ task_id: "t-lv", from: "peer-b", to: ALIAS, content: "ping" }]);
    const before = hub.inbox.length;
    const out = await closeLowValueTask(hub.call, { alias: ALIAS, taskId: "t-lv", msgType: "task", result: "done." });
    expect(out).toEqual({ kind: "closed", tool: "report_completion" });
    expect(hub.calls.length).toBe(1);
    expect(hub.calls[0].tool).toBe("report_completion");
    expect(hub.calls[0].args.alias).toBe(ALIAS);
    expect(hub.calls[0].args.task).toBe("t-lv");
    expect(hub.tasks.get("t-lv")!.status).toBe("replied");
    expect(hub.tasks.get("t-lv")!.result).toContain("done.");
    expect(hub.tasks.get("t-lv")!.result).toContain("low-value reply withheld");
    expect(hub.inbox.length).toBe(before);
  });

  test("an empty result still satisfies report_completion's non-empty result", async () => {
    const hub = fakeHub([{ task_id: "t-empty", from: "peer-b", to: ALIAS, content: "ping" }]);
    await closeLowValueTask(hub.call, { alias: ALIAS, taskId: "t-empty", msgType: "task", result: "  " });
    expect(String(hub.calls[0].args.result)).toStartWith("(empty reply)");
  });

  test("reply rows carry no task and are left alone", async () => {
    const hub = fakeHub();
    expect((await closeLowValueTask(hub.call, { alias: ALIAS, taskId: "t1", msgType: "reply", result: "ok" })).kind).toBe("not-applicable");
    expect(hub.calls).toEqual([]);
  });

  test("#6264 closeSelfTaskWithoutWakeup closes a completed self-sent task via report_completion without writing any inbox reply row", async () => {
    const hub = fakeHub([{ task_id: "t-sentinel", from: ALIAS, to: ALIAS, content: "DeepSeek V4.1 Flash published" }]);
    const before = hub.inbox.length;
    const out = await closeSelfTaskWithoutWakeup(hub.call, {
      alias: ALIAS,
      taskId: "t-sentinel",
      msgType: "task",
      result: "[node-a] 已抓取并生成首发快讯草稿",
      failed: false,
    });
    expect(out).toEqual({ kind: "closed", tool: "report_completion" });
    expect(hub.tasks.get("t-sentinel")!.status).toBe("replied");
    expect(hub.tasks.get("t-sentinel")!.result).toContain("已抓取并生成首发快讯草稿");
    expect(hub.inbox.length).toBe(before);
    expect(hub.calls.map((c) => c.tool)).toEqual(["report_completion"]);
  });
});

describe("self-loop & sentinel end-to-end scenarios (#519 / #6264)", () => {
  // Drive the inbox the exact way processInbox does: circuit breaker + filter,
  // then either close (skip) or run the turn + non-wakeup completion for self tasks.
  async function drain(
    hub: ReturnType<typeof fakeHub>,
    maxSteps: number,
    onTurn: (msg: { task_id: string; from: string; content: string; meta?: Record<string, unknown> | null }, step: number) => Promise<void>,
  ): Promise<{ steps: number; executed: string[] }> {
    const breaker = createSelfTaskCircuitBreaker();
    let clock = 100_000;
    let steps = 0;
    const executed: string[] = [];
    while (steps < maxSteps) {
      const msg = hub.inbox.shift();
      if (!msg) return { steps, executed };
      steps++;
      clock += 100;
      if (msg.to !== ALIAS) continue;
      if (msg.type === "reply" && msg.from === ALIAS) continue;
      const imBridge = isIMBridgeMessage(msg);
      const trustedSelfTrigger = isTrustedSelfTrigger(msg);
      const selfLoopReason =
        msg.from === ALIAS && !imBridge && !trustedSelfTrigger && msg.type !== "reply" && !msg.content.startsWith(`[${ALIAS}]`)
          ? breaker.evaluateAndAdmit({ content: msg.content, now: clock })
          : null;
      const skip = verdict({
        from: msg.from,
        content: msg.content,
        msgType: msg.type,
        imBridge,
        trustedSelfTrigger,
        selfLoopReason,
        now: clock,
      });
      if (skip) {
        await closeSkippedTask(hub.call, { taskId: msg.task_id, msgType: msg.type, reason: skip });
        continue;
      }
      const isSelfNonBridge = msg.from === ALIAS && !imBridge;
      if (isSelfNonBridge) breaker.beginSelfTurn(msg.task_id);
      try {
        executed.push(msg.task_id);
        await onTurn(msg, steps);
      } finally {
        if (isSelfNonBridge) breaker.endSelfTurn(msg.task_id, clock);
      }
    }
    return { steps, executed };
  }

  test("a self-chaining model stops after one self task, and that chained task is closed", async () => {
    const hub = fakeHub([{ task_id: "t-root", from: "peer-b", to: ALIAS, content: "start" }]);
    let seq = 0;
    const { steps } = await drain(hub, 50, async (msg) => {
      if (msg.from === ALIAS) {
        await closeSelfTaskWithoutWakeup(hub.call, { alias: ALIAS, taskId: msg.task_id, msgType: "task", result: `[${ALIAS}] working` });
      } else {
        await hub.call("send_reply", { task_id: msg.task_id, text: `[${ALIAS}] working` });
      }
      // Runaway model sends itself a fresh unique self-task on every turn
      await hub.call("send_task", { alias: ALIAS, task: `keep going #${++seq}` });
    });
    expect(steps).toBeLessThan(50);
    const selfTasks = [...hub.tasks.entries()].filter(([, t]) => t.from === ALIAS && t.to === ALIAS);
    expect(selfTasks.length).toBe(2);
    expect(selfTasks[0][1].status).toBe("replied");
    expect(selfTasks[1][1].status).toBe("cancelled");
    expect(selfTasks[1][1].result).toBe(SELF_CHAIN_CLOSE_REASON);
    // Zero self-reply rows leaked into inbox
    expect(hub.inbox.filter((m) => m.type === "reply" && m.to === ALIAS)).toEqual([]);
    // Nothing sent to this node is left open
    const open = [...hub.tasks.values()].filter((t) => t.to === ALIAS && ["delivered", "acked"].includes(t.status));
    expect(open).toEqual([]);
  });

  test("#6264 regression: bare local sentinel arriving while a normal human task is running executes cleanly without being killed", async () => {
    // Reproduces the 2026-12-14 20:06 (97f78933) incident:
    // 1. Node is running a normal human task from "admin".
    // 2. Local VIP sentinel script dispatches a bare (meta=null) high-priority task using node token.
    // 3. After the human task finishes, the sentinel task MUST execute and close via report_completion.
    const hub = fakeHub([{ task_id: "t-human", from: "admin", to: ALIAS, content: "帮我看下今天的数据" }]);
    const { executed } = await drain(hub, 20, async (msg) => {
      if (msg.task_id === "t-human") {
        // Local sentinel fires while the human task is executing
        await hub.call("send_task", { alias: ALIAS, task: "【VIP首发告警】DeepSeek V4.1 Flash HuggingFace 上线" });
        await hub.call("send_reply", { task_id: msg.task_id, text: `[${ALIAS}] 数据已看完` });
      } else {
        await closeSelfTaskWithoutWakeup(hub.call, {
          alias: ALIAS,
          taskId: msg.task_id,
          msgType: "task",
          result: `[${ALIAS}] 已处理 DeepSeek 首发告警`,
        });
      }
    });
    expect(executed).toEqual(["t-human", "t-2"]);
    expect(hub.tasks.get("t-human")!.status).toBe("replied");
    expect(hub.tasks.get("t-2")!.status).toBe("replied");
    expect(hub.tasks.get("t-2")!.result).toContain("已处理 DeepSeek 首发告警");
    // No self-wakeup reply inserted into node's own inbox
    expect(hub.inbox.filter((m) => m.type === "reply" && m.to === ALIAS)).toEqual([]);
  });

  test("#6264 explicit meta.allow_self / meta.trigger self-tasks run even back-to-back", async () => {
    const hub = fakeHub([
      { task_id: "t-ext-1", from: ALIAS, to: ALIAS, content: "alert 1", meta: { allow_self: true } },
      { task_id: "t-ext-2", from: ALIAS, to: ALIAS, content: "alert 2", meta: { trigger: "vip_sentinel" } },
    ]);
    const { executed } = await drain(hub, 20, async (msg) => {
      await closeSelfTaskWithoutWakeup(hub.call, {
        alias: ALIAS,
        taskId: msg.task_id,
        msgType: "task",
        result: `[${ALIAS}] handled ${msg.content}`,
      });
    });
    expect(executed).toEqual(["t-ext-1", "t-ext-2"]);
    expect(hub.tasks.get("t-ext-1")!.status).toBe("replied");
    expect(hub.tasks.get("t-ext-2")!.status).toBe("replied");
  });
});

describe("cli.ts wiring (#519 / #6264)", () => {
  const src = readFileSync(join(import.meta.dir, "cli.ts"), "utf8");

  test("the inbound filter delegates to classifyInboundSkip with trustedSelfTrigger & selfTaskCircuitBreaker", () => {
    const fn = src.slice(src.indexOf("function shouldSkipMessage("), src.indexOf("// ── Inbox + SSE ──"));
    expect(fn).toContain("classifyInboundSkip({");
    expect(fn).toContain("imBridge: isIMBridgeMessage(msg)");
    expect(fn).toContain("trustedSelfTrigger");
    expect(fn).toContain("selfTaskCircuitBreaker.evaluateAndAdmit");
  });

  test("the skipped path closes the task after acking it", () => {
    const at = src.indexOf('await ackAndRecordConsumed(msg, "skipped");');
    const close = src.indexOf("closeSkippedTask(hubToolCall, { taskId: logicalTaskId, msgType, reason: skip })", at);
    expect(at).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(at);
    expect(src.slice(at, close)).not.toContain("return;");
  });

  test("the low-value path closes the task after acking it", () => {
    const at = src.indexOf('await ackAndRecordConsumed(msg, "low-value");');
    const close = src.indexOf("closeLowValueTask(hubToolCall, { alias: ALIAS, taskId: logicalTaskId, msgType, result })", at);
    expect(at).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(at);
    expect(src.slice(at, close)).not.toContain("return;");
  });

  test("#6264 non-IM self-sent tasks bracket the turn with beginSelfTurn/endSelfTurn and close via closeSelfTaskWithoutWakeup", () => {
    expect(src).toContain("selfTaskCircuitBreaker.beginSelfTurn(logicalTaskId)");
    expect(src).toContain("selfTaskCircuitBreaker.endSelfTurn(settledTaskId)");
    expect(src).toContain("closeSelfTaskWithoutWakeup(hubToolCall,");
  });
});
