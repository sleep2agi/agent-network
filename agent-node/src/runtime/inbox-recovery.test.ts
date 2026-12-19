import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createInboxRecovery } from "./inbox-recovery";
import { createInboxDrainLane } from "./inbox-drain-lane";
import { dispatchInboxBatch } from "../inbox-dispatch";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function inbox() {
  const errors: unknown[] = [];
  const lane = createInboxDrainLane(e => errors.push(e));
  const state = { ticks: 0, cancellations: 0, blocked: false, reads: 0, active: 0, peak: 0 };
  let tick = () => {};
  const stored: string[] = [];
  const handled: string[] = [];
  const started = deferred();
  const release = deferred();
  const recovery = createInboxRecovery({
    intervalMs: 15_000,
    suspended: () => state.blocked,
    every(cb, ms) {
      expect(ms).toBe(15_000);
      state.ticks++;
      tick = cb;
      return () => { state.cancellations++; };
    },
    wake: () => lane.schedule(drain),
  });
  const drain = async () => {
    state.peak = Math.max(++state.active, state.peak);
    state.reads++;
    const page = stored.splice(0, 20).map(id => ({id, task_id: "retryable"}));
    await dispatchInboxBatch(recovery.pending(page), async row => {
      handled.push(row.id);
      if (row.id === "slow") {
        started.resolve();
        await release.promise;
      }
      recovery.acknowledged(row.id);
    });
    state.active--;
  };
  recovery.start();
  return { state, stored, handled, errors, recovery, started, release,
    fire: () => tick(), sse: () => lane.schedule(drain), idle: () => lane.idle() };
}

describe("#3902 non-Codex inbox recovery", () => {
  test("a missed event while busy gets an immediate drain after ACK, through the normal lane", async () => {
    const q = inbox();
    q.stored.push("slow");
    q.sse();
    await q.started.promise;
    q.stored.push("missed");
    q.release.resolve();
    await q.idle();
    expect(q.handled).toEqual(["slow", "missed"]);
    expect(q.state.reads).toBe(3); // includes the last empty page
    expect(q.errors).toEqual([]);
  });

  test("timer and SSE bursts coalesce and drain past the 20-row limit", async () => {
    const q = inbox();
    q.stored.push("slow");
    q.sse();
    await q.started.promise;
    const batch = Array.from({ length: 43 }, (_, i) => "row-" + i);
    q.stored.push(...batch);
    for (let i = 0; i < 50; i++) { q.fire(); q.sse(); }
    q.release.resolve();
    await q.idle();
    expect(q.handled).toEqual(["slow", ...batch]);
    expect(q.state.reads).toBe(5);
    expect(q.state.peak).toBe(1);
    expect(q.errors).toEqual([]);
  });

  test("idle polls ignore an already ACKed row but accept a retry with a new row ID", async () => {
    const q = inbox();
    q.stored.push("first");
    q.fire();
    await q.idle();
    q.stored.push("first", "retry");
    q.fire();
    await q.idle();
    expect(q.handled).toEqual(["first", "retry"]);
    expect(q.state.reads).toBe(4);
    const pending = [{ id: "not-acked" }];
    expect(q.recovery.pending(pending)).toEqual(pending);
    expect(q.recovery.pending(pending)).toEqual(pending);
    expect(q.errors).toEqual([]);
  });

  test("a displaced or stopped process cannot poll, repeated start and stop are safe", async () => {
    const q = inbox();
    q.recovery.start();
    q.state.blocked = true;
    q.fire();
    q.recovery.acknowledged("old");
    await q.idle();
    expect(q.state.reads).toBe(0);
    q.state.blocked = false;
    q.fire();
    await q.idle();
    expect(q.state.reads).toBe(1);
    q.recovery.stop();
    q.recovery.stop();
    q.fire();
    q.recovery.acknowledged("late");
    await q.idle();
    expect(q.state).toMatchObject({ ticks: 1, cancellations: 1, reads: 1 });
  });

  test("production keeps Codex reconciliation separate and only advances after ACK", () => {
    const cli = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    expect(cli).toContain('const inboxRecovery = RUNTIME === "codex-app-server" ? null : createInboxRecovery(');
    expect(cli).toContain("wake: scheduleWorkInboxDrain");
    expect(cli).toContain("inboxRecovery?.start()");
    expect(cli).toContain("inboxRecovery?.stop()");
    expect(cli).toContain("inboxRecovery.pending(rows)");
    expect(cli).toContain('if (result?.ok === true) inboxRecovery?.acknowledged(id)');
  });

  test("#1179 the real timer wakes copresence messages during work, never on a plain ACK", async () => {
    // Exercise the actual CLI wiring. Only the clock and the two lane bodies
    // are substituted. The work turn cannot finish until we release it.
    const cli = readFileSync(new URL("../cli.ts", import.meta.url), "utf8");
    const start = cli.indexOf("const inboxRecovery =");
    const end = cli.indexOf("const commhubCompensation:", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const connect = new Function(
      "RUNTIME", "opencodeMode", "createInboxRecovery", "inboxIntervalMs",
      "sseSupersede", "workInboxDrain", "scheduleWorkInboxDrain", "scheduleInformationalInboxDrain",
      cli.slice(start, end) + "\nreturn inboxRecovery;",
    );
    const errors: unknown[] = [];
    const work = createInboxDrainLane(e => errors.push(e));
    const info = createInboxDrainLane(e => errors.push(e));
    const session = { inboxSuspended: false };
    const started = deferred(), release = deferred();
    let tick = () => {}, turns = 0, reads = 0;
    let block = false;
    const run = async () => {
      turns++;
      if (block) { started.resolve(); await release.promise; }
    };
    const display = async () => { reads++; };
    const attach = (runtime: string, mode: string) => connect(runtime, mode,
      (opts: Parameters<typeof createInboxRecovery>[0]) => createInboxRecovery({
        ...opts, every(fn, ms) { expect(ms).toBe(2500); tick = fn; return () => {}; },
      }), 2500, session, work, () => work.schedule(run), () => info.schedule(display));
    expect(attach("codex-app-server", "headless")).toBeNull();
    const recovery = attach("opencode", "copresence");
    recovery.start();
    try {
      tick();
      await work.idle();
      await info.idle();
      expect([turns, reads]).toEqual([1, 0]); // one idle read
      block = true;
      work.schedule(run);
      await started.promise;
      recovery.acknowledged("done");
      session.inboxSuspended = true;
      tick();
      await info.idle();
      expect(reads).toBe(0);
      session.inboxSuspended = false;
      tick();
      await info.idle();
      expect([turns, reads]).toEqual([2, 1]); // still awaiting the work turn
      recovery.stop();
      tick();
      const headless = attach("opencode", "headless");
      headless.start();
      tick();
      headless.stop();
      await info.idle();
      expect(reads).toBe(1);
    } finally {
      recovery.stop();
      release.resolve();
      await work.idle();
    }
    expect(turns).toBe(3); // dirty-rerun, not parallel work
    expect(errors).toEqual([]);
  });
});
