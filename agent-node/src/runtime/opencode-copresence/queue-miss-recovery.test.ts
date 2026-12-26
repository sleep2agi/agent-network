import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPENCODE_V2_BACKEND } from "../opencode-backend";
import { openVettedOpenCodeV2Copresence, watchLateReply, type LateReplyPayload } from "./v2-session";

const SID = "ses_QueueMiss3806";
const MSG_ID = "msg_NetTurn3806";
const doneEntries = (reply: string) => [
  { id: "msg_Idle3806", type: "idle", outcome: "succeeded" },
  { id: "msg_Asst3806", type: "assistant", parentID: MSG_ID, finish: "stop", content: [{ type: "text", text: reply }] },
  { id: MSG_ID, type: "user", text: "prompt" },
];

async function withFakeV2(
  handlers: { onInbox: (poll: number) => Array<{ id: string }>; onMessage: (poll: number, res: ServerResponse) => void },
  env: NodeJS.ProcessEnv,
  fn: (ctx: {
    session: Awaited<ReturnType<typeof openVettedOpenCodeV2Copresence>>;
    interruptCalls: () => number;
    messageCalls: () => number;
  }) => Promise<void>,
) {
  const workDir = mkdtempSync(join(tmpdir(), "opencode-v2-qmiss-"));
  const password = "pw-test-3806";
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  let inboxPolls = 0, messagePolls = 0, interrupts = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.headers.authorization !== auth) { res.statusCode = 401; return res.end("unauth"); }
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.0.22", pid: process.pid }));
    if (url.pathname === "/api/session" && req.method === "POST") {
      return res.end(JSON.stringify({ data: { id: SID, location: { directory: workDir }, model: { providerID: "stub", id: "m1" } } }));
    }
    if (url.pathname === `/api/session/${SID}/prompt` && req.method === "POST") return res.end(JSON.stringify({ data: { id: MSG_ID } }));
    if (url.pathname === `/api/session/${SID}/inbox` && req.method === "GET") {
      return res.end(JSON.stringify({ data: handlers.onInbox(++inboxPolls) }));
    }
    if (url.pathname === `/api/session/${SID}/message` && req.method === "GET") return handlers.onMessage(++messagePolls, res);
    if (url.pathname === `/api/session/${SID}/interrupt` && req.method === "POST") {
      interrupts += 1;
      return res.end(JSON.stringify({ interrupted: true }));
    }
    res.statusCode = 404;
    res.end("not found");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const session = await openVettedOpenCodeV2Copresence({
    backend: OPENCODE_V2_BACKEND, binary: "", env, cwd: workDir, workDir, model: "stub/m1",
    sharedServer: { url: `http://127.0.0.1:${port}`, password }, tmuxRunner: () => "", tmuxRespawn: () => {},
  });
  try {
    await fn({ session, interruptCalls: () => interrupts, messageCalls: () => messagePolls });
  } finally {
    await session.close();
    server.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

describe("#3806 OpenCode V2 queue-miss guardrails & late-reply recovery", () => {
  test("1) busy /message read failures never count as queue misses when /inbox is empty", async () => {
    await withFakeV2({
      onInbox: () => [],
      onMessage: (n, res) => n <= 2
        ? (res.statusCode = 500, res.end("serve busy"))
        : res.end(JSON.stringify({ data: doneEntries("产物已落地"), cursor: { next: null } })),
    }, {}, async ({ session }) => {
      const out = await session.submit("build", 10_000, "admin");
      expect(out.replyText).toBe("产物已落地");
    });
  });

  test("2) final confirmation check absorbs dequeue-to-history race without throwing", async () => {
    let consumed = 0;
    await withFakeV2({
      onInbox: () => [],
      onMessage: (n, res) => res.end(JSON.stringify({ data: n <= 2 ? [] : doneEntries("终检命中结果"), cursor: { next: null } })),
    }, {}, async ({ session }) => {
      const out = await session.submit("race", 10_000, "admin", { onConsumed: () => { consumed += 1; } });
      expect(out.replyText).toBe("终检命中结果");
      expect(consumed).toBe(1);
    });
  });

  test("3) confirmed left_queue_unrun preserves #4481 error, skips onArmed, and recovers late reply", async () => {
    let lateReady = false, armedCalls = 0;
    let resolveLate!: (p: LateReplyPayload) => void;
    const latePromise = new Promise<LateReplyPayload>((r) => { resolveLate = r; });
    await withFakeV2({
      onInbox: (n) => (n === 1 ? [{ id: MSG_ID }] : []),
      onMessage: (_n, res) => res.end(JSON.stringify({ data: lateReady ? doneEntries("晚到产物已补发") : [], cursor: { next: null } })),
    }, { ANET_OPENCODE_QUEUE_MISS_LATE_REPLY_CAP_MS: "3000" }, async ({ session }) => {
      await expect(session.submit("late", 10_000, "admin", {
        onLateReplyArmed: () => { armedCalls += 1; },
        onLateReply: (p) => { resolveLate(p); },
      })).rejects.toThrow(/OpenCode v2 network turn left the queue without running \(cause=left_queue_unrun/);
      expect(armedCalls).toBe(0);
      lateReady = true;
      const late = await Promise.race([latePromise, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("no late reply")), 2_000))]);
      expect(late).toEqual({ threadId: SID, turnId: MSG_ID, replyText: "晚到产物已补发", status: "replied" });
    });
  });

  test("4) bounded cap expiry never interrupts unrelated TUI turn and stops polling cleanly", async () => {
    const lateCalls: LateReplyPayload[] = [];
    await withFakeV2({
      onInbox: (n) => (n === 1 ? [{ id: MSG_ID }] : []),
      onMessage: (_n, res) => res.end(JSON.stringify({ data: [], cursor: { next: null } })),
    }, { ANET_OPENCODE_QUEUE_MISS_LATE_REPLY_CAP_MS: "180" }, async ({ session, interruptCalls, messageCalls }) => {
      await expect(session.submit("removed", 10_000, "admin", {
        onLateReply: (p) => { lateCalls.push(p); },
      })).rejects.toThrow(/cause=left_queue_unrun/);
      await new Promise((r) => setTimeout(r, 320));
      const countAtCap = messageCalls();
      await new Promise((r) => setTimeout(r, 320));
      expect(messageCalls()).toBe(countAtCap);
      expect(interruptCalls()).toBe(0);
      expect(lateCalls).toHaveLength(0);
    });
  });

  test("5) watchLateReply aborts immediately on AbortSignal and session.close() leaves zero lingering polls", async () => {
    const ac = new AbortController();
    let interrupts = 0, replies = 0;
    const t0 = Date.now();
    const p = watchLateReply({
      threadId: SID, turnId: MSG_ID, capMs: 60_000, signal: ac.signal,
      readEntries: async () => [], isRunning: () => true,
      interruptStalled: async () => { interrupts += 1; return true; },
      onLateReply: () => { replies += 1; },
    });
    setTimeout(() => ac.abort(), 20);
    await p;
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(interrupts).toBe(0);
    expect(replies).toBe(0);

    await withFakeV2({
      onInbox: (n) => (n === 1 ? [{ id: MSG_ID }] : []),
      onMessage: (_n, res) => res.end(JSON.stringify({ data: [], cursor: { next: null } })),
    }, { ANET_OPENCODE_QUEUE_MISS_LATE_REPLY_CAP_MS: "60000" }, async ({ session, messageCalls }) => {
      await expect(session.submit("close-abort", 10_000, "admin", { onLateReply: () => {} })).rejects.toThrow(/cause=left_queue_unrun/);
      await session.close();
      const afterClose = messageCalls();
      await new Promise((r) => setTimeout(r, 320));
      expect(messageCalls()).toBe(afterClose);
    });
  });
});
