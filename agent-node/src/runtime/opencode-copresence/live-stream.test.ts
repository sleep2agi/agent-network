import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalStreamBus, emitLiveStreamEventToBus } from "../local-ipc-bus";
import { OPENCODE_V2_BACKEND } from "../opencode-backend";
import {
  computeIncrementalDelta,
  createOpenCodeLiveStreamTracker,
  createSseJsonParser,
  startOpenCodeSseTap,
  type OpenCodeLiveStreamEvent,
} from "./live-stream";
import { openVettedOpenCodeV2Copresence } from "./v2-session";

describe("OpenCode copresence live stream (#6004)", () => {
  test("computeIncrementalDelta extracts strictly incremental suffixes and ignores stale snapshots", () => {
    expect(computeIncrementalDelta("", "Hello")).toBe("Hello");
    expect(computeIncrementalDelta("Hello", "Hello")).toBe("");
    expect(computeIncrementalDelta("Hello", "Hello world")).toBe(" world");
    expect(computeIncrementalDelta("Hello world", "Hello")).toBe("");
    expect(computeIncrementalDelta("abc", "abXYZ")).toBe("YZ");
  });

  test("deduplicates cumulative message.part.updated, incremental message.part.delta, and V2 history polls without double text", () => {
    const events: OpenCodeLiveStreamEvent[] = [];
    let clock = 1_000;
    const tracker = createOpenCodeLiveStreamTracker({
      sessionId: "ses_live1",
      onEvent: (ev) => events.push(ev),
      now: () => clock,
    });

    tracker.beginTurn("msg_user_1");
    // Assistant message parented to our submitted message activates the turn
    tracker.ingestSseEvent({
      type: "message.updated",
      properties: { info: { id: "msg_asst_1", sessionID: "ses_live1", role: "assistant", parentID: "msg_user_1" } },
    });
    expect(tracker.isTurnActive()).toBe(true);

    // 1. Cumulative reasoning snapshots + incremental delta
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "prt_r1", sessionID: "ses_live1", messageID: "msg_asst_1", type: "reasoning", text: "Step 1" } },
    });
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "prt_r1", sessionID: "ses_live1", messageID: "msg_asst_1", type: "reasoning", text: "Step 1: check logs" } },
    });
    tracker.ingestSseEvent({
      type: "message.part.delta",
      properties: { sessionID: "ses_live1", messageID: "msg_asst_1", partID: "prt_r1", field: "text", delta: " first." },
    });
    // Re-arriving cumulative snapshot after delta must NOT duplicate
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "prt_r1", sessionID: "ses_live1", messageID: "msg_asst_1", type: "reasoning", text: "Step 1: check logs first." } },
    });

    // 2. Tool call running → completed with duration
    clock = 1_500;
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_t1",
          callID: "call_bash_1",
          sessionID: "ses_live1",
          messageID: "msg_asst_1",
          type: "tool",
          tool: "bash",
          state: { status: "running", title: "git status", time: { start: 1_500 } },
        },
      },
    });
    // Repeated running update must NOT emit duplicate tool_start
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_t1",
          callID: "call_bash_1",
          sessionID: "ses_live1",
          messageID: "msg_asst_1",
          type: "tool",
          tool: "bash",
          state: { status: "running", title: "git status", time: { start: 1_500 } },
        },
      },
    });
    clock = 1_850;
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_t1",
          callID: "call_bash_1",
          sessionID: "ses_live1",
          messageID: "msg_asst_1",
          type: "tool",
          tool: "bash",
          state: { status: "completed", output: "clean", time: { start: 1_500, end: 1_850 } },
        },
      },
    });

    // 3. Text output via part creation + delta + cumulative update
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "prt_txt1", sessionID: "ses_live1", messageID: "msg_asst_1", type: "text", text: "" } },
    });
    tracker.ingestSseEvent({
      type: "message.part.delta",
      properties: { sessionID: "ses_live1", messageID: "msg_asst_1", partID: "prt_txt1", field: "text", delta: "你好" },
    });
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "prt_txt1", sessionID: "ses_live1", messageID: "msg_asst_1", type: "text", text: "你好，已完成。" } },
    });

    // 4. Subsequent V2 history poll returning anonymous content parts (without part.id)
    // must NOT duplicate already-streamed reasoning/text/tool, and only emit new suffix!
    tracker.ingestV2EntriesAfter([
      {
        id: "msg_asst_1",
        type: "assistant",
        content: [
          { type: "reasoning", text: "Step 1: check logs first." },
          { type: "tool", name: "bash" } as any,
          { type: "text", text: "你好，已完成。再见！" },
        ],
        finish: "stop",
      },
      { id: "msg_idle_1", type: "idle", outcome: "succeeded" },
      // Anything after idle/user belongs to a later turn and must be ignored
      { id: "msg_next_asst", type: "assistant", content: [{ type: "text", text: "NEXT_TURN_LEAK" }] },
    ]);

    expect(events).toEqual([
      { kind: "thinking", text: "Step 1" },
      { kind: "thinking", text: ": check logs" },
      { kind: "thinking", text: " first." },
      { kind: "tool_start", callId: "call_bash_1", name: "bash", summary: "git status" },
      { kind: "tool_end", callId: "call_bash_1", name: "bash", status: "completed", durationMs: 350, summary: "clean" },
      { kind: "text_delta", text: "你好" },
      { kind: "text_delta", text: "，已完成。" },
      { kind: "text_delta", text: "再见！" },
    ]);

    // Concatenated text deltas equal the exact final text once (zero duplicated characters)
    const fullText = events.filter((e) => e.kind === "text_delta").map((e) => e.text).join("");
    expect(fullText).toBe("你好，已完成。再见！");
  });

  test("ignores foreign sessions, queued human turns, user message echoes, and resets cleanly between turns", () => {
    const events: OpenCodeLiveStreamEvent[] = [];
    const tracker = createOpenCodeLiveStreamTracker({
      sessionId: "ses_ours",
      onEvent: (ev) => events.push(ev),
    });

    // Queued turn (not yet active): preceding human turn events must NOT leak
    tracker.beginTurn("msg_u_ours");
    tracker.ingestSseEvent({
      type: "message.updated",
      properties: { info: { id: "msg_a_human", sessionID: "ses_ours", role: "assistant", parentID: "msg_u_human" } },
    });
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "p_h1", sessionID: "ses_ours", messageID: "msg_a_human", type: "text", text: "HUMAN_SECRET" } },
    });

    // Now our turn becomes active
    tracker.markTurnActive();
    // Foreign session event dropped
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "p_other", sessionID: "ses_other", messageID: "msg_a_other", type: "text", text: "OTHER_SESSION" } },
    });
    // User prompt echo dropped
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "p_u", sessionID: "ses_ours", messageID: "msg_u_ours", type: "text", text: "USER_PROMPT_ECHO" } },
    });
    // Previous human assistant message still ignored even after turnActive=true
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "p_h2", sessionID: "ses_ours", messageID: "msg_a_human", type: "text", text: "HUMAN_LATE_FRAME" } },
    });

    // Our assistant message arrives
    tracker.ingestSseEvent({
      type: "message.updated",
      properties: { info: { id: "msg_a_ours", sessionID: "ses_ours", role: "assistant", parentID: "msg_u_ours" } },
    });
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "p_1", sessionID: "ses_ours", messageID: "msg_a_ours", type: "text", text: "OK" } },
    });
    expect(events).toEqual([{ kind: "text_delta", text: "OK" }]);

    // After reset (turn end / interrupt / error), same part id / text on next turn emits cleanly
    tracker.reset();
    expect(tracker.isTurnActive()).toBe(false);
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "p_1", sessionID: "ses_ours", messageID: "msg_a_ours", type: "text", text: "AFTER_RESET" } },
    });
    expect(events).toHaveLength(1);

    tracker.beginTurn("msg_u_2", { activeImmediately: true });
    tracker.ingestSseEvent({
      type: "message.part.updated",
      properties: { part: { id: "p_1", sessionID: "ses_ours", messageID: "msg_a_2", type: "text", text: "OK" } },
    });
    expect(events).toEqual([
      { kind: "text_delta", text: "OK" },
      { kind: "text_delta", text: "OK" },
    ]);
  });

  test("startOpenCodeSseTap falls back /api/event -> /event, streams into localStreamBus with redaction, and aborts cleanly", async () => {
    const requestedPaths: string[] = [];
    const server = createServer((req, res) => {
      requestedPaths.push(req.url ?? "");
      if (req.url === "/api/event") {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      if (req.url === "/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "message.updated", properties: { info: { id: "msg_a1", sessionID: "ses_sse", role: "assistant", parentID: "msg_u1" } } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "message.part.updated", properties: { part: { id: "p_r", sessionID: "ses_sse", messageID: "msg_a1", type: "reasoning", text: "using ntok_secret999 and /srv/demo/.codex/auth.json" } } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "message.part.updated", properties: { part: { id: "p_t", sessionID: "ses_sse", messageID: "msg_a1", type: "text", text: "reply ok" } } })}\n\n`);
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };

    const bus = createLocalStreamBus();
    const frames: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const unsub = bus.subscribe((f) => {
      frames.push({ kind: f.kind, data: f.data });
      if (f.kind === "text_delta" && f.data.text === "吐字") {
        sseEventsDeliveredResolve();
      }
    });

    const tracker = createOpenCodeLiveStreamTracker({
      sessionId: "ses_sse",
      onEvent: (ev) => emitLiveStreamEventToBus(bus, ev, "task-oc-1"),
    });
    tracker.beginTurn("msg_u1");

    const ac = new AbortController();
    try {
      await startOpenCodeSseTap({
        url: `http://127.0.0.1:${port}`,
        password: "pw",
        paths: ["/api/event", "/event"],
        onEvent: (raw) => tracker.ingestSseEvent(raw),
        signal: ac.signal,
      });
    } finally {
      ac.abort();
      unsub();
      server.close();
    }

    expect(requestedPaths).toEqual(["/api/event", "/event"]);
    expect(frames.map((f) => f.kind)).toEqual(["thinking", "text_delta"]);
    const thought = String(frames[0]!.data.text);
    expect(thought).not.toContain("secret999");
    expect(thought).not.toContain(".codex/auth.json");
    expect(thought).toContain("[REDACTED]");
    expect(thought).toContain("[REDACTED_PATH]");
    expect(frames[1]!.data.text).toBe("reply ok");
  });

  test("createSseJsonParser handles split chunks, CRLF, comments, and multi-line JSON", () => {
    const out: unknown[] = [];
    const parser = createSseJsonParser((ev) => out.push(ev));
    parser.push(": keepalive\r\n");
    parser.push('data: {"type":"a"');
    parser.push(',"n":1}\r\n\r\n');
    parser.push('data: {\n');
    parser.push('data: "type":"b"\n');
    parser.push('data: }\n\n');
    parser.flush();
    expect(out).toEqual([{ type: "a", n: 1 }, { type: "b" }]);
  });

  test("cli.ts wires OpenCode copresence submit() onLiveEvent into localStreamBus", () => {
    const cli = readFileSync(join(import.meta.dir, "..", "..", "cli.ts"), "utf8");
    const start = cli.indexOf("async function processWithOpencode(");
    const end = cli.indexOf("async function ensureOpencodeCopresenceRuntime()", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const branch = cli.slice(start, end);
    expect(branch).toContain("onLiveEvent: (ev) => emitLiveStreamEventToBus(localStreamBus, ev, taskId)");
  });

  test("end-to-end openVettedOpenCodeV2Copresence submit() streams SSE + history poll into localStreamBus without duplicates and aborts SSE on finish", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "anet-6004-v2live-"));
    const password = "pw-e2e-live";
    const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    const sid = "ses_LiveE2e01";
    let entries: any[] = [];
    let sseRes: import("node:http").ServerResponse | null = null;
    let sseClosed = false;
    let sseClosedResolve!: () => void;
    const sseClosedPromise = new Promise<void>((r) => { sseClosedResolve = r; });
    let sseReadyResolve!: () => void;
    const sseReady = new Promise<void>((r) => { sseReadyResolve = r; });
    let sseEventsDeliveredResolve!: () => void;
    const sseEventsDelivered = new Promise<void>((r) => { sseEventsDeliveredResolve = r; });

    const markSseClosed = () => {
      if (!sseClosed) {
        sseClosed = true;
        sseClosedResolve();
      }
    };

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.headers.authorization !== expectedAuth) {
        res.statusCode = 401;
        res.end("unauthorized");
        return;
      }
      if (url.pathname === "/api/info") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ version: "2.0.22", pid: process.pid }));
        return;
      }
      if (url.pathname === "/api/session" && req.method === "POST") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: { id: sid, location: { directory: workDir }, model: { providerID: "stub", id: "m1" } } }));
        return;
      }
      if (url.pathname === "/api/event" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
        sseRes = res;
        req.on("close", markSseClosed);
        res.on("close", markSseClosed);
        req.socket?.on("close", markSseClosed);
        sseReadyResolve();
        return;
      }
      if (url.pathname === `/api/session/${sid}/prompt` && req.method === "POST") {
        const msgId = "msg_UserE2e1";
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: { id: msgId } }));
        void (async () => {
          await sseReady;
          const send = (ev: unknown) => sseRes?.write(`data: ${JSON.stringify(ev)}\n\n`);
          send({ type: "message.updated", properties: { info: { id: "msg_AsstE2e1", sessionID: sid, role: "assistant", parentID: msgId } } });
          send({ type: "message.part.updated", properties: { part: { id: "prt_r", sessionID: sid, messageID: "msg_AsstE2e1", type: "reasoning", text: "思考中" } } });
          send({ type: "message.part.delta", properties: { sessionID: sid, messageID: "msg_AsstE2e1", partID: "prt_r", field: "text", delta: "…" } });
          send({ type: "message.part.updated", properties: { part: { id: "prt_t", callID: "call_ls", sessionID: sid, messageID: "msg_AsstE2e1", type: "tool", tool: "bash", state: { status: "running", title: "ls", time: { start: 100 } } } } });
          send({ type: "message.part.updated", properties: { part: { id: "prt_t", callID: "call_ls", sessionID: sid, messageID: "msg_AsstE2e1", type: "tool", tool: "bash", state: { status: "completed", output: "ok", time: { start: 100, end: 180 } } } } });
          send({ type: "message.part.updated", properties: { part: { id: "prt_txt", sessionID: sid, messageID: "msg_AsstE2e1", type: "text", text: "实时" } } });
          send({ type: "message.part.delta", properties: { sessionID: sid, messageID: "msg_AsstE2e1", partID: "prt_txt", field: "text", delta: "吐字" } });
          await Promise.race([sseEventsDelivered, new Promise((r) => setTimeout(r, 2_000))]);
          // Populate V2 history with the completed turn (anonymous parts without part.id)
          entries = [
            { id: msgId, type: "user", text: "hi" },
            {
              id: "msg_AsstE2e1",
              type: "assistant",
              content: [
                { type: "reasoning", text: "思考中…" },
                { type: "tool", name: "bash" },
                { type: "text", text: "实时吐字完成" },
              ],
              finish: "stop",
            },
            { id: "msg_IdleE2e1", type: "idle", outcome: "succeeded" },
          ];
        })();
        return;
      }
      if (url.pathname === `/api/session/${sid}/message` && req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [...entries].reverse(), cursor: { next: null } }));
        return;
      }
      if (url.pathname === `/api/session/${sid}/inbox` && req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "msg_UserE2e1" }] }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };

    const bus = createLocalStreamBus();
    const frames: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const unsub = bus.subscribe((f) => {
      frames.push({ kind: f.kind, data: f.data });
      if (f.kind === "text_delta" && f.data.text === "吐字") {
        sseEventsDeliveredResolve();
      }
    });

    const session = await openVettedOpenCodeV2Copresence({
      backend: OPENCODE_V2_BACKEND,
      binary: "",
      env: {},
      cwd: workDir,
      workDir,
      model: "stub/m1",
      sharedServer: { url: `http://127.0.0.1:${port}`, password },
      tmuxRunner: () => "",
      tmuxRespawn: () => {},
    });

    try {
      const outcome = await session.submit("hi", 10_000, "admin", {
        onLiveEvent: (ev) => emitLiveStreamEventToBus(bus, ev, "task-v2-e2e"),
      });
      expect(outcome.replyText).toBe("实时吐字完成");
      // Wait for server to observe aborted SSE socket close (before finally ends sseRes)
      await Promise.race([sseClosedPromise, new Promise((r) => setTimeout(r, 2_000))]);
      expect(sseClosed).toBe(true);
    } finally {
      unsub();
      await session.close();
      sseRes?.end();
      server.close();
      rmSync(workDir, { recursive: true, force: true });
    }

    expect(frames.filter((f) => f.kind === "thinking").map((f) => f.data.text).join("")).toBe("思考中…");
    expect(frames.filter((f) => f.kind === "text_delta").map((f) => f.data.text).join("")).toBe("实时吐字完成");
    expect(frames.filter((f) => f.kind === "tool_start")).toHaveLength(1);
    expect(frames.filter((f) => f.kind === "tool_end")).toHaveLength(1);
    expect(frames.find((f) => f.kind === "tool_end")!.data).toMatchObject({
      call_id: "call_ls",
      name: "bash",
      status: "completed",
      duration_ms: 80,
    });
  }, 15_000);

  test("startOpenCodeSseTap tears down an idle open SSE socket promptly on AbortSignal", async () => {
    let openRes: import("node:http").ServerResponse | null = null;
    let connectedResolve!: () => void;
    const connected = new Promise<void>((r) => { connectedResolve = r; });
    let closed = false;
    let closedResolve!: () => void;
    const closedPromise = new Promise<void>((r) => { closedResolve = r; });
    const markClosed = () => {
      if (!closed) {
        closed = true;
        closedResolve();
      }
    };

    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ type: "server.connected" })}\n\n`);
      openRes = res;
      req.on("close", markClosed);
      res.on("close", markClosed);
      req.socket?.on("close", markClosed);
      connectedResolve();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };

    const ac = new AbortController();
    const received: unknown[] = [];
    let receivedFirstResolve!: () => void;
    const receivedFirst = new Promise<void>((r) => { receivedFirstResolve = r; });

    const tapPromise = startOpenCodeSseTap({
      url: `http://127.0.0.1:${port}`,
      password: "pw",
      paths: ["/api/event"],
      onEvent: (ev) => {
        received.push(ev);
        receivedFirstResolve();
      },
      signal: ac.signal,
    });

    try {
      await connected;
      await receivedFirst;
      expect(received).toEqual([{ type: "server.connected" }]);
      ac.abort();
      await Promise.race([
        Promise.all([tapPromise, closedPromise]),
        new Promise((_, rej) => setTimeout(() => rej(new Error("SSE tap did not close on abort")), 2_000)),
      ]);
      expect(closed).toBe(true);
    } finally {
      ac.abort();
      openRes?.end();
      server.close();
    }
  });
});
