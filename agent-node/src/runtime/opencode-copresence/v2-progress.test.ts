import { expect, test } from "bun:test";
import { createOpenCodeLiveStreamTracker } from "./live-stream";
import { dispatchV2Batch, v2Admission, v2ProgressWindow } from "./v2-progress";

test("#6247: after a timeout the next task stays unclaimed, controls pass and idle resumes FIFO", async () => {
  const rows = ["task", "task", "control", "broadcast"].map((type, id) => ({ type, id }));
  const handled: number[] = [];
  const blocked: string[] = [];
  let busy = false;
  const drain = () => dispatchV2Batch(rows.filter(r => !handled.includes(r.id)), async () => busy ? "busy" : "idle",
    async row => { handled.push(row.id); if (row.id === 0) busy = true; }, state => blocked.push(state), () => false);
  await drain();
  expect(handled).toEqual([0, 2]);
  expect(blocked).toEqual(["busy"]);
  busy = false;
  await drain();
  expect(handled).toEqual([0, 2, 1, 3]);
});

test("#6247: a 72 minute V2 turn stays live across multiple 30 minute windows", () => {
  let minute = 0;
  const lease = v2ProgressWindow(30 * 60000, () => minute * 60000);
  const tracker = createOpenCodeLiveStreamTracker({ sessionId: "ses_a", onEvent: () => lease.progress() });
  tracker.beginTurn("msg_me");
  const stream = (text: string) => tracker.ingestV2EntriesAfter([
    { id: "msg_me", type: "user" },
    { id: "msg_answer", type: "assistant", content: [{ type: "text", text }] },
  ]);
  minute = 20;
  stream("one");
  minute = 40;
  expect(lease.pending()).toBe(true);
  stream("one two");
  minute = 60;
  expect(lease.pending()).toBe(true);
  lease.history(3);
  minute = 72;
  expect(lease.pending()).toBe(true);
  stream("one two");
  lease.history(3);
  minute = 90;
  expect(lease.pending()).toBe(false);
});

test("#6247: stalled or queued turns expire; retry backoff and timeout=0 are preserved", () => {
  let now = 0;
  const lease = v2ProgressWindow(100, () => now);
  const unlimited = v2ProgressWindow(0, () => now);
  const queued = v2ProgressWindow(100, () => now);
  lease.history(0);
  lease.retry(50);
  now = 100;
  expect(queued.pending()).toBe(false);
  expect(lease.pending()).toBe(true);
  lease.history(1);
  now = 199;
  lease.history(1);
  now = 200;
  expect(lease.pending()).toBe(false);
  expect(unlimited.pending()).toBe(true);
});

test("#6247: native queue and active session each block admission; peer activity does not", async () => {
  const active: Record<string, unknown> = { ses_peer: { type: "running" }, ses_a: { type: "running" } };
  const queue = [{ id: "msg_queued" }];
  const probe = () => v2Admission("ses_a", async path => {
    if (path === "/api/session/ses_a/inbox") return { data: queue };
    if (path === "/api/session/active") return { data: active };
    throw Error("unexpected path");
  });
  expect(await probe()).toBe("busy");
  queue.pop();
  expect(await probe()).toBe("busy");
  delete active.ses_a;
  expect(await probe()).toBe("idle");
  expect(await v2Admission("ses_a", async () => ({ data: [] }))).toBe("unknown");
  expect(await v2Admission("ses_a", async () => { throw Error("offline"); })).toBe("unknown");
});
