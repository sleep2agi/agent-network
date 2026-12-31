#!/usr/bin/env bun
// Board #543 — a protocol-shaped fake of `opencode serve` (OpenCode 2.0.22),
// for unit tests of the V2 co-presence core. Shapes copied from the Docker
// probe of the real binary: /api/info, POST /api/session, async
// POST /api/session/:id/prompt (+inbox), GET …/message (desc|asc, cursor),
// DELETE …/inbox/:id, Basic auth user "opencode".
//
// Test-only hooks (same auth): POST /test/steer {text} queues a "human"
// steer into the running turn; GET /test/state dumps everything.
// Prompt text drives the fake model: "Reply with exactly X" → X;
// "STUB_FAIL" → provider error; "DELAY_<ms>" → the turn takes that long.

// Bun runtime global, typed loosely so agent-node's tsc ratchet (no bun types)
// stays flat. `export {}` keeps this a module: as a global script the `const`
// would declare `Bun` for every file and hide their real TS2868 errors.
export {};
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
const Bun: any = (globalThis as any).Bun;

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("opencode v2.0.22");
  process.exit(0);
}
const port = Number(args[args.indexOf("--port") + 1]);
const hostname = args[args.indexOf("--hostname") + 1] ?? "127.0.0.1";
const password = process.env.OPENCODE_SERVER_PASSWORD ?? process.env.OPENCODE_PASSWORD ?? "";
const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

type Entry = Record<string, any>;
const sessions = new Map<string, { entries: Entry[]; inbox: Entry[]; running: boolean; steer: string[]; location?: unknown; model?: any }>();
// Recovery tests persist the exact session across a real process death.
const crash = process.env.TEST_V2_CRASH;
const snapshot = join(process.cwd(), "v2-test-session.json");
const restored = crash && existsSync(snapshot);
if (restored) {
  if (crash === "exhaust") process.exit(42);
  const [sid, state] = JSON.parse(readFileSync(snapshot, "utf8"));
  sessions.set(sid, state);
}
let counter = 0;
const id = (prefix: string) => `${prefix}_${Date.now().toString(16)}${(++counter).toString().padStart(6, "0")}Fk`;

async function run(sid: string) {
  const s = sessions.get(sid)!;
  if (s.running) return;
  s.running = true;
  while (s.inbox.length > 0) {
    const next = s.inbox.shift()!;
    s.entries.push({ id: next.id, type: "user", text: next.payload.text, time: { created: Date.now() } });
    const text: string = next.payload.text;
    const delay = Number(/DELAY_(\d+)/.exec(text)?.[1] ?? 30);
    await new Promise((r) => setTimeout(r, delay));
    if (s.steer.length > 0) {
      // A human steered into this unfinished turn: our step ends with
      // tool-calls, the human message lands, the final answer follows it.
      s.entries.push({ id: id("msg"), type: "assistant", content: [{ type: "tool", name: "read" }], finish: "tool-calls" });
      for (const human of s.steer.splice(0)) {
        s.entries.push({ id: id("msg"), type: "user", text: human });
      }
      s.entries.push({ id: id("msg"), type: "assistant", content: [{ type: "text", text: "MERGED_ANSWER" }], finish: "stop" });
      continue;
    }
    if (/STUB_FAIL/.test(text)) {
      s.entries.push({
        id: id("msg"), type: "assistant", content: [], finish: "error",
        error: { type: "provider.invalid-request", message: "stub provider refused: STUB_FAIL requested", status: 400 },
      });
      s.entries.push({ id: id("msg"), type: "idle", outcome: "failed" });
      continue;
    }
    if (/STUB_TOOL_CAPACITY/.test(text)) {
      s.entries.push({
        id: id("msg"), type: "assistant",
        content: [{ type: "tool", name: "bash" }],
        finish: "error",
        error: { type: "APIError", message: "Selected model is at capacity. Please try a different model.", status: 503 },
      });
      s.entries.push({ id: id("msg"), type: "idle", outcome: "failed" });
      continue;
    }
    const reply = /Reply with exactly (\S+)/.exec(text)?.[1] ?? "STUB_OK";
    s.entries.push({ id: id("msg"), type: "assistant", content: [{ type: "reasoning", text: "…" }, { type: "text", text: reply }], finish: "stop" });
    // A queued prompt is delivered at the end of the execution WITHOUT an
    // idle marker in between (measured on 2.0.22).
    if (s.inbox.length === 0) s.entries.push({ id: id("msg"), type: "idle", outcome: "succeeded" });
  }
  s.running = false;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

Bun.serve({
  hostname,
  port,
  async fetch(request: Request) {
    if (request.headers.get("authorization") !== expectedAuth) return new Response("unauthorized", { status: 401 });
    const url = new URL(request.url);
    const path = url.pathname;
    if (process.env.TEST832_TRACE) appendFileSync(process.env.TEST832_TRACE, `${process.pid} ${path}\n`);
    if (path === "/api/info") return json({ version: process.env.TEST_INFO_VERSION ?? "2.0.22", pid: process.pid, urls: [`http://${hostname}:${port}`] });
    const directory = request.headers.get("x-opencode-directory");
    if (path === "/api/model" && process.env.TEST4822_PARTIAL_MODEL === "1") return json({ location: { directory }, data: [
      { providerID: "stub", id: "other", variants: [{ id: "low" }, { id: "high" }] },
    ] });
    if (path === "/api/model" && process.env.TEST7036_CATALOG === "1") return json({ location: { directory }, data: [
      { providerID: "stub", id: "stub-model", name: "Stub Model", variants: [] },
    ] });
    if (path === "/api/provider" && process.env.TEST7036_CATALOG === "1") return json({ location: { directory }, data: [
      { id: "stub", activation: "enabled" },
    ] });
    if (path === "/api/model/default" && process.env.TEST7036_CATALOG === "1") return json({ location: { directory }, data: null });
    if (path === "/api/credential" && process.env.TEST7036_CATALOG === "1") return json({ data: [
      { id: "cred_stub_1", providerID: "stub", label: "Stub Key", kind: "api_key", active: true },
    ] });
    const projectConfig = directory && existsSync(join(directory, "opencode.json"))
      ? JSON.parse(readFileSync(join(directory, "opencode.json"), "utf8")) : {};
    if (path === "/api/config") return json(directory
      ? [{ type: "document", path: join(directory, "opencode.json"), info: projectConfig }] : []);
    if (path === "/api/mcp") return json({ data: [{ name: "commhub", status: { status: "connected" } }],
      ...(directory ? { location: { directory } } : {}) });
    if (path === "/api/rpc/anet.commhub-readiness/ready") {
      if (process.env.TEST_REQUIRE_PROJECT_PLUGIN === "1"
        && !projectConfig.plugins?.some((entry: any) => existsSync(join(entry.package, "index.js")))) {
        return json({ _tag: "RpcError", type: "rpc.unavailable" }, 400);
      }
      return json({ output: { ready: process.env.TEST832_MISSING !== "1" } });
    }
    if (path === "/api/session" && request.method === "POST") {
      const body: any = await request.json();
      const sid = `ses_${Date.now().toString(16)}Fake${++counter}`;
      sessions.set(sid, { entries: [], inbox: [], running: false, steer: [], location: body.location, model: body.model });
      return json({ data: { id: sid, location: process.env.TEST_WRONG_LOCATION === "1" ? { directory: "/wrong-workspace" } : body.location, model: body.model } });
    }
    const sessionLookup = /^\/api\/session\/(ses_[A-Za-z0-9]+)$/.exec(path);
    if (sessionLookup && request.method === "GET") {
      if (sessionLookup[1] === "ses_FixtureNullResume") return json(null);
      if (sessionLookup[1] === "ses_FixtureEmptyResume") return new Response(null, { status: 200 });
      if (sessionLookup[1] === "ses_FixtureNoDataResume") return json({});
      if (sessionLookup[1] === "ses_FixtureErrorResume") return json({ error: "synthetic unavailable" }, 503);
      if (sessionLookup[1] === "ses_FixtureTimeoutResume") return new Promise<Response>(() => {});
      if (sessionLookup[1] === "ses_FixtureWrongResume") return json({ data: { id: "ses_OtherFixture", location: { directory } } });
      const existing = sessions.get(sessionLookup[1]);
      return existing ? json({ data: { id: sessionLookup[1], location: existing.location, model: existing.model } }) : json({ error: "session not found" }, 404);
    }
    const sessionFork = /^\/api\/session\/(ses_[A-Za-z0-9]+)\/fork$/.exec(path);
    if (sessionFork && request.method === "POST") {
      const source = sessions.get(sessionFork[1]);
      if (!source) return json({ error: "session not found" }, 404);
      const sid = `ses_${Date.now().toString(16)}Fork${++counter}`;
      sessions.set(sid, { entries: structuredClone(source.entries), inbox: [], running: false, steer: [], location: source.location, model: source.model });
      return json({ data: { id: sid, location: source.location, model: source.model } });
    }
    const modelSwitch = /^\/api\/session\/(ses_[A-Za-z0-9]+)\/model$/.exec(path);
    if (modelSwitch && request.method === "POST") {
      const existing = sessions.get(modelSwitch[1]);
      if (!existing) return json({ error: "session not found" }, 404);
      const body: any = await request.json();
      existing.model = process.env.TEST4822_PARTIAL_MODEL === "1"
        ? { providerID: body.model.providerID, id: body.model.id, variant: "low" }
        : body.model;
      return new Response(null, { status: 204 });
    }
    if (path === "/test/state") return json(Object.fromEntries(sessions));
    let m = /^\/api\/session\/(ses_[A-Za-z0-9]+)\/(prompt|message|inbox)(?:\/(msg_[A-Za-z0-9]+))?$/.exec(path)
      ?? /^\/test\/(ses_[A-Za-z0-9]+)\/(steer)$/.exec(path);
    if (!m) return json({ error: "not found" }, 404);
    const s = sessions.get(m[1]);
    if (!s) return json({ error: "session not found" }, 404);
    const kind = m[2];
    if (kind === "steer") {
      const body: any = await request.json();
      s.steer.push(body.text);
      return json({ ok: true });
    }
    if (kind === "prompt" && request.method === "POST") {
      const body: any = await request.json();
      if (body.delivery !== "queue") return json({ error: "this fake only models delivery=queue for network prompts" }, 400);
      const entry = { id: id("msg"), type: "user", payload: { text: body.text }, delivery: "queue" };
      if (crash && !existsSync(snapshot)) {
        if (crash === "queued") s.inbox.push(entry);
        else s.entries.push({ id: entry.id, type: "user", text: body.text });
        if (crash === "done") {
          s.entries.push({ id: id("msg"), type: "assistant", content: [{ type: "text", text: "PERSISTED" }], finish: "stop" });
          s.entries.push({ id: id("msg"), type: "idle", outcome: "succeeded" });
        }
        writeFileSync(snapshot, JSON.stringify([m![1], s]));
        for (let i = 1; i <= 21; i++) console.error("diagnostic-" + i);
        console.error("Authorization: Bearer synthetic-sensitive");
        console.error("api_key=synthetic-sensitive");
        console.error("private " + password);
        console.error("last diagnostic");
        setTimeout(() => process.kill(process.pid, "SIGKILL"), 40);
        return json({ data: entry });
      }
      s.inbox.push(entry);
      queueMicrotask(() => { void run(m![1]); });
      return json({ data: entry });
    }
    if (kind === "inbox" && request.method === "GET") return json({ data: s.inbox });
    if (kind === "inbox" && request.method === "DELETE") {
      if (process.env.TEST_REFUSE_WITHDRAWAL === "1") return json({ error: "withdrawal refused" }, 409);
      const index = s.inbox.findIndex((entry) => entry.id === m![3]);
      if (index < 0) return json({ error: "not found" }, 404);
      s.inbox.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    if (kind === "message" && request.method === "GET") {
      if (crash === "unreadable" && restored) return json({}, 503);
      if (crash && !restored) return new Promise<Response>(() => {});
      if (url.searchParams.has("cursor") && url.searchParams.has("order")) {
        return json({ name: "InvalidRequestError", message: "cursor cannot be combined with order" }, 400);
      }
      const limit = Number(url.searchParams.get("limit") ?? 50);
      if (limit > 200) return json({ message: "Expected a value less than or equal to 200" }, 400);
      const cursor = url.searchParams.get("cursor");
      let start = 0;
      const desc = [...s.entries].reverse();
      if (cursor) start = Number(JSON.parse(Buffer.from(cursor, "base64url").toString()).offset);
      const data = desc.slice(start, start + limit);
      const nextOffset = start + data.length;
      return json({
        data,
        cursor: { next: nextOffset < desc.length ? Buffer.from(JSON.stringify({ offset: nextOffset })).toString("base64url") : null },
      });
    }
    return json({ error: "method not allowed" }, 405);
  },
});
