import { describe, expect, test } from "bun:test";
import { CodexQueueClaims, ProtectedRedeliveries, isProtectedRedelivery } from "./queue-claim";

const delivery = {
  taskId: "t/a", inboxId: "rowA",
  receipt: { version: 1, ticket: "607ccbd7-302c-413a-a1ca-27ca8a937cff", phase: "waiting",
    budget_ms: 30000, elapsed_ms: 3, waiting_ahead: 1 },
} as const;
function run(...replies: Array<number | Response>) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const api = new CodexQueueClaims();
  const connection = {
    url: "https://hub.invalid/", token: "fixture",
    fetchImpl: (async (url: string, options: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(options.body)) });
      const result = replies.shift();
      if (!result) throw new Error("lost reply");
      return typeof result === "number" ? Response.json({}, { status: result }) : result;
    }) as unknown as typeof fetch,
  };
  return {
    calls, api,
    enroll: (enabled = true) => api.publish(connection, delivery, enabled),
    start: () => api.beforeStart(connection, delivery.taskId, delivery.inboxId),
    connection,
  };
}

describe("queue start grants", () => {
  test("the inbox replay marker is a Hub field, not user meta, and protects even after policy rollback", () => {
    expect(isProtectedRedelivery({ type: "task", queue_guarded: true })).toBe(true);
    const legacy = { type: "task", meta: { queue_guarded: true } };
    expect(isProtectedRedelivery(legacy)).toBe(false);
    expect(isProtectedRedelivery({ type: "reply", queue_guarded: true })).toBe(false);
    expect(isProtectedRedelivery({ type: "task", queue_guarded: "true" })).toBe(false);
  });

  test("off and legacy responses preserve the original inbox check", async () => {
    for (const status of [200, 400, 404, 405, 501]) {
      const h = run(status, 200);
      await h.enroll(status !== 200);
      expect(await h.start()).toBe(true);
      expect(h.calls).toHaveLength(status === 400 ? 2 : 1);
      if (status <= 400) expect(h.calls.at(-1)?.body).not.toHaveProperty("guarded");
    }
  });
  test("only explicit live grant starts, retries of a lost reply bind the same delivery", async () => {
    const h = run(200, 0, 503, 200, Response.json({ start: true }));
    await h.enroll();
    expect(h.calls[0]?.body.guarded).toBe(true);
    for (let i = 0; i < 3; i++) expect(await h.start()).toBe("defer");
    expect(await h.start()).toBe(true);
    for (const call of h.calls.slice(1)) {
      expect(call.url).toBe("https://hub.invalid/api/tasks/t%2Fa/queue/claim");
      expect(call.body).toEqual({ inbox_id: "rowA", ticket: delivery.receipt.ticket });
    }
  });
  test("explicitly closed and a lost race are distinct", async () => {
    const h = run(200, Response.json({ error: "uncertain" }, { status: 409 }),
      Response.json({ error: "delivery_closed" }, { status: 409 }));
    await h.enroll();
    expect(await h.start()).toBe("defer");
    expect(await h.start()).toBe(false);
  });
  test("first receipt lost, re-registers before claiming without switching tickets", async () => {
    const h = run(0, 200, Response.json({ start: true }));
    await h.enroll();
    expect(await h.start()).toBe(true);
    expect(h.calls[1]?.body.ticket).toBe(delivery.receipt.ticket);
    expect(h.calls[1]?.body.guarded).toBe(true);
    expect(h.calls[1]?.body.elapsed_ms).toBeGreaterThanOrEqual(3);
  });
  test("404 after enrollment, expired budgets and a concurrent release cannot grant execution", async () => {
    const h = run(200, 404, Response.json({ start: true }));
    await h.enroll();
    expect(await h.start()).toBe("defer");
    const inFlight = h.start();
    h.api.release(delivery.inboxId);
    expect(await inFlight).toBe("defer");
    const e = run(200);
    await e.api.publish(e.connection, { ...delivery, receipt: { ...delivery.receipt, elapsed_ms: 30000 } }, true);
    expect(await e.start()).toBe("defer");
    expect(e.calls).toHaveLength(1);
  });
});

test("a protected restart replay cannot repeatedly wake its own drain or hide a new delivery", () => {
  const held = new ProtectedRedeliveries();
  const stale = Array.from({ length: 20 }, (_, i) => ({ id: "held-" + i, type: "task", queue_guarded: true }));
  const fresh = { id: "fresh", type: "task" };
  const rows = [...stale, fresh];
  const read = (time: number) => held.ready(rows.slice(0, held.limit(time)), time);
  expect(read(100)).toEqual(stale);
  for (const row of stale) held.hold(row.id, 100);
  expect(read(101)).toEqual([fresh]);
  expect(held.ready(stale, 102)).toHaveLength(0);
  expect(held.ready([{ ...stale[0], queue_guarded: false }], 103)).toHaveLength(1);
  expect(held.ready([{ ...stale[0], id: "new-attempt" }], 103)).toHaveLength(1);
  expect(read(60100)).toEqual(stale);
  expect(held.limit(60100)).toBe(20);
  for (let i=0; i<110; i++) held.hold(String(i), 60200);
  expect(held.limit(60201)).toBe(100);
});
