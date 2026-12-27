// #168 reply-reliability unit tests.
//
// 7-case coverage matrix per RFC-016 + 通信牛 二审 amend:
//
//   1. JSON-RPC error envelope → retryable error
//   2. MCP result.isError → retryable error
//   3. App-level ok:false → appLevel CommHubError (non-retryable)
//   4. Successful payload → kind:"ok" with parsed body
//   5. Non-JSON tool text → passed through verbatim (legacy callers
//      that expect prose still work)
//   6. PendingReplyQueue idempotency: same (to, taskId) only stored
//      once; attempts counter preserved across re-persist
//   7. drain() — successful drain clears, transient failure requeues
//      with attempts++, app-level failure drops loudly
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  classifyCommHubResponse,
  traceFailedReply,
  CommHubError,
  PendingReplyQueue,
  quickHash,
} from "./reply-reliability";
import { createCredentialRedactor } from "./credential-redaction";

describe("failed task receipt diagnostics", () => {
  test("a lost response stays unconfirmed until a retry, including a Hub hold", async () => {
    const events: unknown[] = [];
    const collect = (line: string) => events.push(JSON.parse(line.slice(line.indexOf("{"))));
    const run = (send: () => Promise<{ payload: unknown }>) => traceFailedReply("id_1935", send, collect);
    const lost = new Error("private transport details");
    const rejected = new CommHubError("private reason", { appLevel: true });
    await expect(run(async () => { throw lost; })).rejects.toBe(lost);
    for (const hold of [true, false]) {
      const response = { payload: { held_for_idle_redeliver: hold, text: "private body" } };
      expect(await run(async () => response)).toBe(response);
    }
    await expect(run(async () => { throw rejected; })).rejects.toBe(rejected);
    expect(events).toEqual(["unconfirmed", "held_for_idle", "hub_accepted", "hub_rejected"]
      .map(outcome => ({ taskId: "id_1935", outcome })));
  });

  test("telemetry failure cannot change settlement", async () => {
    const response = { payload: null };
    expect(await traceFailedReply("id", async () => response, () => { throw new Error(); })).toBe(response);
  });
});

describe("classifyCommHubResponse", () => {
  test("returns ok with parsed application payload (the happy path)", () => {
    const data = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify({ ok: true, message_id: "msg_123" }) }],
      },
    };
    const r = classifyCommHubResponse(data);
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") {
      expect(r.payload.ok).toBe(true);
      expect(r.payload.message_id).toBe("msg_123");
    }
  });

  test("JSON-RPC error envelope → retryable CommHubError", () => {
    const data = { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "SQLite WAL busy" } };
    const r = classifyCommHubResponse(data);
    expect(r.kind).toBe("retryable");
    if (r.kind === "retryable") {
      expect(r.error.message).toContain("SQLite WAL busy");
      expect(r.error.code).toBe(-32000);
      expect(r.error.appLevel).toBe(false);
    }
  });

  test("MCP result.isError → retryable CommHubError", () => {
    const data = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        isError: true,
        content: [{ type: "text", text: "tool failed mid-flight" }],
      },
    };
    const r = classifyCommHubResponse(data);
    expect(r.kind).toBe("retryable");
    if (r.kind === "retryable") {
      expect(r.error.message).toContain("tool failed mid-flight");
      expect(r.error.appLevel).toBe(false);
    }
  });

  test("real legacy Hub unknown-tool result preserves the MCP code", () => {
    const data = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        isError: true,
        content: [{ type: "text", text: "MCP error -32602: Tool send_peer_reply not found" }],
      },
    };
    const r = classifyCommHubResponse(data);
    expect(r.kind).toBe("retryable");
    if (r.kind === "retryable") {
      expect(r.error.code).toBe(-32602);
      expect(r.error.message).toContain("send_peer_reply not found");
    }
  });

  test("application-level ok:false → appLevel CommHubError (NON-retryable)", () => {
    // Exactly the shape #212 dedup returns. Treating this as success
    // (the previous silent-lost) is the #168 RC-B2 bug; treating it as
    // retryable would melt down the LLM with the same #212 storm
    // pattern. It must be non-retryable AND surfaced clearly.
    const data = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              error: "duplicate_send",
              message: "同内容任务 5 分钟内已发给 A站负责人, 如确需重发请改写内容或等待。",
            }),
          },
        ],
      },
    };
    const r = classifyCommHubResponse(data);
    expect(r.kind).toBe("appLevel");
    if (r.kind === "appLevel") {
      expect(r.error.appLevel).toBe(true);
      expect(r.error.message).toContain("duplicate_send");
      expect(r.error.payload?.error).toBe("duplicate_send");
    }
  });

  test("non-JSON tool text is passed through verbatim", () => {
    const data = {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "raw prose response with no JSON" }] },
    };
    const r = classifyCommHubResponse(data);
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.payload).toBe("raw prose response with no JSON");
  });

  test("data with neither error nor result returns ok with the raw data", () => {
    // Legacy callers sometimes receive a hub announcement / heartbeat
    // shape without the standard envelope; passing through keeps them
    // working.
    const data = { jsonrpc: "2.0", id: 1, custom: "value" };
    const r = classifyCommHubResponse(data);
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.payload.custom).toBe("value");
  });
});

describe("CommHubError", () => {
  test("instances are distinguishable from generic Error via instanceof", () => {
    const e = new CommHubError("boom");
    expect(e instanceof CommHubError).toBe(true);
    expect(e instanceof Error).toBe(true);
    expect(e.name).toBe("CommHubError");
    expect(e.appLevel).toBe(false);
  });

  test("appLevel flag survives the throw/catch round trip", () => {
    const original = new CommHubError("nope", { appLevel: true, code: "duplicate_send" });
    try {
      throw original;
    } catch (caught: any) {
      expect(caught.appLevel).toBe(true);
      expect(caught.code).toBe("duplicate_send");
    }
  });
});

describe("PendingReplyQueue", () => {
  const OPAQUE_CREDENTIAL = "real-opaque-credential-R7x3-without-known-prefix";

  function freshDir(): string {
    return mkdtempSync(join(tmpdir(), "anet-pending-reply-"));
  }

  test("load() returns empty array when file does not exist", () => {
    const dir = freshDir();
    try {
      const q = new PendingReplyQueue(join(dir, "pending.json"));
      expect(q.load()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persist + load round-trips an entry with attempts=0", () => {
    const dir = freshDir();
    try {
      const q = new PendingReplyQueue(join(dir, "pending.json"));
      q.persist({ to: "alice", text: "ack-1", taskId: "tsk_a", failed: false, queuedAt: 1 });
      const items = q.load();
      expect(items).toHaveLength(1);
      expect(items[0].to).toBe("alice");
      expect(items[0].taskId).toBe("tsk_a");
      expect(items[0].attempts).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("final persistence boundary scrubs known, shaped, assignment and error credentials", () => {
    const dir = freshDir();
    const file = join(dir, "pending.json");
    const rawValues = [
      OPAQUE_CREDENTIAL,
      "ntok_1234567890abcdef",
      "utok_1234567890abcdef",
      "atok_1234567890abcdef",
      "github_pat_1234567890_ABCDEFGHIJKL",
      "aws-secret-material",
      "database-password",
    ];
    try {
      const q = new PendingReplyQueue(file, { knownValues: [OPAQUE_CREDENTIAL] });
      q.persist({
        to: "alice",
        text: [
          `reply=${OPAQUE_CREDENTIAL}`,
          "ntok_1234567890abcdef",
          "utok_1234567890abcdef",
          "atok_1234567890abcdef",
          "github_pat_1234567890_ABCDEFGHIJKL",
          "AWS_SECRET_ACCESS_KEY=aws-secret-material",
          "DATABASE_URL=postgres://user:database-password@db/runtime",
        ].join(" "),
        taskId: "tsk_scrub",
        failed: true,
        queuedAt: 1,
        lastError: `send failed: GITHUB_TOKEN=${OPAQUE_CREDENTIAL}`,
      });

      const raw = readFileSync(file, "utf8");
      for (const value of rawValues) expect(raw).not.toContain(value);
      expect(raw).toContain("[REDACTED_CREDENTIAL]");
      expect(q.load()[0].text).toContain("[REDACTED_CREDENTIAL]");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("direct save cannot bypass scrub and leaves no sibling temp artifact", () => {
    const dir = freshDir();
    const file = join(dir, "pending.json");
    try {
      const q = new PendingReplyQueue(file, { knownValues: [OPAQUE_CREDENTIAL] });
      q.save([{
        to: `recipient-${OPAQUE_CREDENTIAL}`,
        text: `body ${OPAQUE_CREDENTIAL}`,
        taskId: `task-${OPAQUE_CREDENTIAL}`,
        failed: false,
        queuedAt: 1,
        lastError: `failure ${OPAQUE_CREDENTIAL}`,
        attempts: 2,
      }]);

      const raw = readFileSync(file, "utf8");
      expect(raw).not.toContain(OPAQUE_CREDENTIAL);
      expect(raw.match(/\[REDACTED_CREDENTIAL\]/g)?.length).toBeGreaterThanOrEqual(4);
      expect(readdirSync(dir)).toEqual(["pending.json"]);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("load migrates an old broad-mode queue without leaving raw credential bytes", () => {
    const dir = freshDir();
    const file = join(dir, "pending.json");
    try {
      writeFileSync(file, JSON.stringify([{
        to: "alice",
        text: `legacy reply ${OPAQUE_CREDENTIAL}`,
        taskId: "tsk_legacy",
        failed: false,
        queuedAt: 1,
        attempts: 0,
      }]));
      chmodSync(file, 0o644);

      const q = new PendingReplyQueue(file, { knownValues: [OPAQUE_CREDENTIAL] });
      const items = q.load();
      expect(items[0].text).not.toContain(OPAQUE_CREDENTIAL);
      expect(readFileSync(file, "utf8")).not.toContain(OPAQUE_CREDENTIAL);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("load repairs a broad mode even when content needs no rewrite", () => {
    const dir = freshDir();
    const file = join(dir, "pending.json");
    try {
      writeFileSync(file, JSON.stringify([{
        to: "alice",
        text: "ordinary reply",
        taskId: "tsk_mode_only",
        failed: false,
        queuedAt: 1,
        attempts: 0,
      }], null, 2));
      chmodSync(file, 0o644);

      const q = new PendingReplyQueue(file);
      expect(q.load()[0].text).toBe("ordinary reply");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("accepts the same process-wide redactor used by ordinary log call sites", () => {
    const dir = freshDir();
    const file = join(dir, "pending.json");
    try {
      const redactor = createCredentialRedactor({ knownValues: [OPAQUE_CREDENTIAL] });
      const q = new PendingReplyQueue(file, { redactor });
      q.persist({
        to: "alice",
        text: `reply ${OPAQUE_CREDENTIAL}`,
        taskId: "tsk_shared_redactor",
        failed: false,
        queuedAt: 1,
      });
      expect(readFileSync(file, "utf8")).not.toContain(OPAQUE_CREDENTIAL);
      expect(redactor.redactText(`log ${OPAQUE_CREDENTIAL}`).text).not.toContain(OPAQUE_CREDENTIAL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("invalid legacy content is securely replaced with an empty 0600 queue", () => {
    const dir = freshDir();
    const file = join(dir, "pending.json");
    try {
      writeFileSync(file, `[{"text":"${OPAQUE_CREDENTIAL}"`);
      chmodSync(file, 0o644);
      const q = new PendingReplyQueue(file, { knownValues: [OPAQUE_CREDENTIAL] });
      expect(q.load()).toEqual([]);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
      expect(readFileSync(file, "utf8")).not.toContain(OPAQUE_CREDENTIAL);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persist is idempotent on (to, taskId) — attempts counter preserved", () => {
    const dir = freshDir();
    try {
      const q = new PendingReplyQueue(join(dir, "pending.json"));
      q.persist({ to: "alice", text: "v1", taskId: "tsk_a", failed: false, queuedAt: 1 });
      // Simulate one failed attempt; drain() bumps the counter by saving with attempts+1.
      let items = q.load();
      items[0].attempts = 3;
      items[0].lastError = "ECONNRESET";
      q.save(items);
      // Persist again with same (to, taskId) — should overwrite the body but PRESERVE attempts.
      q.persist({ to: "alice", text: "v2-updated", taskId: "tsk_a", failed: false, queuedAt: 2 });
      items = q.load();
      expect(items).toHaveLength(1);
      expect(items[0].text).toBe("v2-updated");
      expect(items[0].queuedAt).toBe(2);
      expect(items[0].attempts).toBe(3); // ← counter preserved across re-persist
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("clear removes only the matching (to, taskId)", () => {
    const dir = freshDir();
    try {
      const q = new PendingReplyQueue(join(dir, "pending.json"));
      q.persist({ to: "alice", text: "x", taskId: "tsk_a", failed: false, queuedAt: 1 });
      q.persist({ to: "bob", text: "x", taskId: "tsk_b", failed: false, queuedAt: 2 });
      q.persist({ to: "alice", text: "y", taskId: "tsk_c", failed: false, queuedAt: 3 });
      q.clear("alice", "tsk_a");
      const items = q.load();
      expect(items).toHaveLength(2);
      expect(items.find((p) => p.taskId === "tsk_a")).toBeUndefined();
      expect(items.find((p) => p.taskId === "tsk_b")).toBeDefined();
      expect(items.find((p) => p.taskId === "tsk_c")).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PendingReplyQueue.drain", () => {
  function freshDir(): string {
    return mkdtempSync(join(tmpdir(), "anet-pending-reply-"));
  }

  test("a pending timeout cannot settle or erase the new result for the same task", async () => {
    const dir = freshDir();
    try {
      const file = join(dir, "pending.json");
      const queue = new PendingReplyQueue(file);
      const old = { to: "peer", taskId: "same", text: "timeout", failed: true, queuedAt: 1, queueInboxId: "row-1" };
      const fresh = { to: "peer", taskId: "same", text: "done", failed: false, queuedAt: 2 };
      queue.persist(old);
      queue.persist(fresh);
      const reopened = new PendingReplyQueue(file);
      expect(reopened.load().map(p => p.queueInboxId)).toEqual(["row-1", undefined]);
      reopened.markSettled(old, "delivered");
      expect(reopened.getRecentSettledOutcome(fresh)).toBeNull();
      expect(reopened.getRecentSettledOutcome({ ...old, queueInboxId: "row-2" })).toBeNull();
      reopened.clear(old.to, old.taskId, old.queueInboxId);
      const sent: string[] = [];
      await reopened.drain(async (p) => { sent.push(p.text); });
      expect(sent).toEqual(["done"]);
      expect(reopened.load()).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#3799 an old delivery cannot overwrite or suppress its replacement after restart", async () => {
    const dir = freshDir();
    try {
      const file = join(dir, "pending.json");
      const queue = new PendingReplyQueue(file);
      const old = { to: "peer", taskId: "same", text: "old", failed: false, queuedAt: 1, ackInboxId: "same" };
      const fresh = { ...old, ackInboxId: "retry", text: "new", queuedAt: 2 };
      queue.persist(old);
      queue.persist(fresh);
      const restarted = new PendingReplyQueue(file);
      expect(restarted.load().map(p => p.ackInboxId)).toEqual(["same", "retry"]);
      restarted.clear(fresh.to, fresh.taskId, undefined, fresh.ackInboxId);
      expect(restarted.load().map(p => p.ackInboxId)).toEqual(["same"]);
      restarted.persist(fresh);
      const sent: string[] = [];
      await restarted.drain(async p => {
        if (p.ackInboxId === old.ackInboxId) {
          throw new CommHubError("stale", { appLevel: true, code: "reply_ack_mismatch" });
        }
        sent.push(p.text);
      });
      expect(restarted.getRecentSettledOutcome(old)).toBe("stale");
      expect(restarted.getRecentSettledOutcome(fresh)).toBe("delivered");
      expect(sent).toEqual(["new"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("delivers every entry on success and persists an empty queue", async () => {
    const dir = freshDir();
    try {
      const q = new PendingReplyQueue(join(dir, "pending.json"));
      q.persist({ to: "alice", text: "a", taskId: "tsk_a", failed: false, queuedAt: 1 });
      q.persist({ to: "bob", text: "b", taskId: "tsk_b", failed: false, queuedAt: 2 });
      const seen: string[] = [];
      const res = await q.drain(async (entry) => {
        seen.push(entry.taskId!);
      });
      expect(res.delivered).toBe(2);
      expect(res.dropped).toBe(0);
      expect(res.requeued).toBe(0);
      expect(seen.sort()).toEqual(["tsk_a", "tsk_b"]);
      expect(q.load()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transient failure requeues with attempts++ and lastError", async () => {
    const dir = freshDir();
    try {
      const q = new PendingReplyQueue(join(dir, "pending.json"));
      q.persist({ to: "alice", text: "a", taskId: "tsk_a", failed: false, queuedAt: 1 });
      const res = await q.drain(async () => {
        throw new Error("ECONNRESET — hub is restarting");
      });
      expect(res.delivered).toBe(0);
      expect(res.dropped).toBe(0);
      expect(res.requeued).toBe(1);
      const items = q.load();
      expect(items).toHaveLength(1);
      expect(items[0].attempts).toBe(1);
      expect(items[0].lastError).toContain("ECONNRESET");
      expect(items[0].lastTryAt).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transient error text is scrubbed before it reaches disk", async () => {
    const dir = freshDir();
    const file = join(dir, "pending.json");
    const marker = "opaque-error-credential-X91Q";
    try {
      const q = new PendingReplyQueue(file, { knownValues: [marker] });
      q.persist({ to: "alice", text: "safe reply", taskId: "tsk_a", failed: false, queuedAt: 1 });
      await q.drain(async () => {
        throw new Error(`transport failed with DATABASE_URL=postgres://u:p@db/runtime and ${marker}`);
      });

      const raw = readFileSync(file, "utf8");
      expect(raw).not.toContain(marker);
      expect(raw).not.toContain("postgres://u:p@db/runtime");
      expect(raw).toContain("[REDACTED_CREDENTIAL]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("app-level CommHubError is dropped loud — not retried, not requeued", async () => {
    // The #168 boundary with 通信牛's server-side fix: when the server
    // says "no, this task is already replied" (ok:false in #212 / #168
    // family), the runtime must NOT keep hammering the same dead key.
    // Drop the entry with a logged warning and move on.
    const dir = freshDir();
    try {
      const q = new PendingReplyQueue(join(dir, "pending.json"));
      q.persist({ to: "alice", text: "a", taskId: "tsk_a", failed: false, queuedAt: 1 });
      q.persist({ to: "alice", text: "b", taskId: "tsk_b", failed: false, queuedAt: 2 });
      let calls = 0;
      const res = await q.drain(async () => {
        calls++;
        if (calls === 1) throw new CommHubError("task already replied", { appLevel: true });
        // second call succeeds
      });
      expect(res.delivered).toBe(1);
      expect(res.dropped).toBe(1);
      expect(res.requeued).toBe(0);
      expect(q.load()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("drain on empty queue is a no-op and does not write the file", async () => {
    const dir = freshDir();
    try {
      const file = join(dir, "pending.json");
      const q = new PendingReplyQueue(file);
      const res = await q.drain(async () => {});
      expect(res).toEqual({ delivered: 0, dropped: 0, requeued: 0 });
      expect(existsSync(file)).toBe(false); // never wrote
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("file format is stable JSON — readable by an operator after a crash", async () => {
    const dir = freshDir();
    try {
      const file = join(dir, "pending.json");
      const q = new PendingReplyQueue(file);
      q.persist({ to: "alice", text: "the actual reply body", taskId: "tsk_a", failed: false, queuedAt: 1700000000000 });
      const raw = readFileSync(file, "utf8");
      const parsed = JSON.parse(raw);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed[0].to).toBe("alice");
      expect(parsed[0].text).toBe("the actual reply body");
      expect(parsed[0].taskId).toBe("tsk_a");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("quickHash", () => {
  test("is deterministic", () => {
    expect(quickHash("hello")).toBe(quickHash("hello"));
  });

  test("differs across inputs", () => {
    expect(quickHash("hello")).not.toBe(quickHash("world"));
  });

  test("returns 32-char hex", () => {
    expect(quickHash("anything")).toMatch(/^[0-9a-f]{32}$/);
  });
});
