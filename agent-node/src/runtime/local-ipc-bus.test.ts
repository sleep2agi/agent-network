import { describe, expect, test } from "bun:test";
import {
  LOCAL_IPC_EVENT_TEXT_MAX_BYTES,
  createLocalStreamBus,
  emitAcpUpdateToBus,
  emitClaudeMessageToBus,
  emitCodexEventToBus,
  emitLiveStreamEventToBus,
  redactAndTruncateText,
  truncateUtf8Bytes,
} from "./local-ipc-bus";

// 与 #5987 agent-network-app/src/log-redaction-fixtures.json 逐条对齐的回归样本
const SHARED_REDACTION_FIXTURES = [
  {
    name: "commhub_tokens",
    input: "[12:00:01] [INFO ] [n] tok=ntok_abc123XYZ and utok_xyz789 and atok_demo001",
    expected: "[12:00:01] [INFO ] [n] tok=ntok_[REDACTED] and utok_[REDACTED] and atok_[REDACTED]",
  },
  {
    name: "commhub_tokens_in_secret_assignments",
    input: "[12:00:01] [ERROR] [n] token=ntok_abc123XYZ node_token=\"utok_xyz789\" auth_token='atok_demo001'",
    expected: "[12:00:01] [ERROR] [n] token=ntok_[REDACTED] node_token=\"utok_[REDACTED]\" auth_token='atok_[REDACTED]'",
  },
  {
    name: "authorization_bearer_bare",
    input: "[12:00:02] [INFO ] [n] Authorization: Bearer superSecretBearer999",
    expected: "[12:00:02] [INFO ] [n] Authorization: [REDACTED]",
  },
  {
    name: "authorization_json_quoted",
    input: "[12:00:03] [INFO ] [n] {\"authorization\": \"Basic dXNlcjpwYXNz\"}",
    expected: "[12:00:03] [INFO ] [n] {\"authorization\": \"[REDACTED]\"}",
  },
  {
    name: "bearer_standalone",
    input: "[12:00:04] [INFO ] [n] header Bearer tok_part.123_abc-def",
    expected: "[12:00:04] [INFO ] [n] header Bearer [REDACTED]",
  },
  {
    name: "jwt",
    input: "[12:00:05] [INFO ] [n] jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    expected: "[12:00:05] [INFO ] [n] jwt=[REDACTED]",
  },
  {
    name: "vendor_keys",
    input: "[12:00:06] [INFO ] [n] sk-abcdef1234567890abcd xai-abcdef1234567890abcd gsk_abcdef1234567890abcd AIzaSyD123456789012345678901234567890",
    expected: "[12:00:06] [INFO ] [n] [REDACTED] [REDACTED] [REDACTED] [REDACTED]",
  },
  {
    name: "github_aws_db_url",
    input: "[12:00:07] [INFO ] [n] ghp_1234567890abcdef1234567890abcdef1234 AKIAIOSFODNN7EXAMPLE postgres://admin:superpass@db.local:5432/app",
    expected: "[12:00:07] [INFO ] [n] [REDACTED] [REDACTED] [REDACTED]",
  },
  {
    name: "secret_key_assignments",
    input: "[12:00:08] [ERROR] [n] api_key=myRawApiKey123 password=\"myRawPass\" accessToken='mySinglePass'",
    expected: "[12:00:08] [ERROR] [n] api_key=[REDACTED] password=\"[REDACTED]\" accessToken='[REDACTED]'",
  },
  {
    name: "ordinary_log_unchanged",
    input: "[12:00:09] [INFO ] [n] heartbeat ok seq=42 latency=12ms",
    expected: "[12:00:09] [INFO ] [n] heartbeat ok seq=42 latency=12ms",
  },
] as const;

describe("local-ipc-bus redaction, truncation, ring buffer, and runtime mappers (#5995)", () => {
  test("matches all #5987 shared log-redaction fixtures with zero secret survival", () => {
    const bus = createLocalStreamBus();
    const sentinels: Record<string, string[]> = {
      commhub_tokens: ["abc123XYZ", "xyz789", "demo001"],
      commhub_tokens_in_secret_assignments: ["abc123XYZ", "xyz789", "demo001"],
      authorization_bearer_bare: ["superSecretBearer999"],
      authorization_json_quoted: ["dXNlcjpwYXNz"],
      bearer_standalone: ["tok_part.123_abc-def"],
      jwt: ["eyJhbGciOiJIUzI1NiJ9", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"],
      vendor_keys: ["sk-abcdef1234567890abcd", "xai-abcdef1234567890abcd", "gsk_abcdef1234567890abcd", "AIzaSyD123456789012345678901234567890"],
      github_aws_db_url: ["ghp_1234567890abcdef1234567890abcdef1234", "AKIAIOSFODNN7EXAMPLE", "superpass"],
      secret_key_assignments: ["myRawApiKey123", "myRawPass", "mySinglePass"],
      ordinary_log_unchanged: [],
    };
    for (const fx of SHARED_REDACTION_FIXTURES) {
      const out = bus.redactText(fx.input);
      const leaked = sentinels[fx.name] ?? [];
      if (leaked.length === 0) {
        expect(out).toBe(fx.expected);
      } else {
        expect(out).toContain("[REDACTED]");
        for (const s of leaked) {
          expect(out.includes(s)).toBe(false);
        }
      }
    }
  });

  test("redacts full payload FIRST and truncates to <= 4 KiB AFTER (no split-token bypass)", () => {
    const ipcToken = "a".repeat(32) + "b".repeat(32);
    const bus = createLocalStreamBus({
      getKnownSecrets: () => ["super-secret-known-val-9999"],
    });
    bus.addKnownSecret(ipcToken);
    const unsub = bus.subscribe(() => {});

    // Put credentials right across the 4 KiB boundary so truncate-first would leak a prefix!
    const prefix = "x".repeat(LOCAL_IPC_EVENT_TEXT_MAX_BYTES - 25);
    const raw = `${prefix} ghp_1234567890abcdef1234567890abcdef1234 ${ipcToken} super-secret-known-val-9999 ${"y".repeat(2000)}`;
    const frame = bus.emit("stdout", { stream: "stderr", text: raw }, "task-1");
    unsub();
    expect(frame).not.toBeNull();
    const out = String(frame!.data.text);
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(LOCAL_IPC_EVENT_TEXT_MAX_BYTES);
    expect(out.includes("ghp_123456")).toBe(false);
    expect(out.includes("aaaaaaaa")).toBe(false);
    expect(out.includes("super-secret-known-val")).toBe(false);
    expect(out.includes("[REDACTED]")).toBe(true);
    expect(out.endsWith("…[truncated]")).toBe(true);
  });

  test("UTF-8 truncation preserves valid characters without U+FFFD", () => {
    const cjk = "你好世界🚀".repeat(1000);
    const truncated = truncateUtf8Bytes(cjk, LOCAL_IPC_EVENT_TEXT_MAX_BYTES);
    expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(LOCAL_IPC_EVENT_TEXT_MAX_BYTES);
    expect(truncated.includes("\uFFFD")).toBe(false);
    expect(truncated.endsWith("…[truncated]")).toBe(true);
  });

  test("ring buffer enforces both maxEvents (200) and maxBytes caps", () => {
    const bus = createLocalStreamBus({ maxEvents: 200, maxBytes: 512 * 1024 });
    const unsub1 = bus.subscribe(() => {});
    for (let i = 1; i <= 250; i++) {
      bus.emit("text_delta", { text: `chunk-${i}` }, "t1");
    }
    unsub1();
    const replay = bus.replayAfter(0);
    expect(replay.events.length).toBe(200);
    expect(replay.replayFromSeq).toBe(51);
    expect(replay.latestSeq).toBe(250);
    expect(bus.replayAfter(245).events.map((e) => e.seq)).toEqual([246, 247, 248, 249, 250]);

    // Byte cap test
    const smallBus = createLocalStreamBus({ maxEvents: 200, maxBytes: 8 * 1024 });
    const unsub2 = smallBus.subscribe(() => {});
    for (let i = 0; i < 20; i++) {
      smallBus.emit("stdout", { stream: "stdout", text: "z".repeat(2000) });
    }
    unsub2();
    expect(smallBus.replayAfter(0).events.length).toBeLessThan(10);
  });

  test("zero-subscriber fast path skips redaction and buffering for high-frequency events while keeping phase/turn_state", () => {
    const bus = createLocalStreamBus();
    expect(bus.hasSubscribers()).toBe(false);

    // Lifecycle events (turn_state + phase) stay buffered & update snapshot even with 0 subscribers
    const started = bus.emit("turn_state", { state: "started" }, "t-hot");
    expect(started).not.toBeNull();
    const p1 = bus.emitPhase("spawning", "t-hot");
    expect(p1).not.toBeNull();
    // Duplicate phase with no detail is deduplicated
    expect(bus.emitPhase("spawning", "t-hot")).toBeNull();
    const seqAfterLifecycle = bus.snapshot().last_seq;

    // High-frequency streaming events with 0 subscribers return null, never advance seq, never buffer
    expect(bus.emit("thinking", { text: "deep thought" }, "t-hot")).toBeNull();
    expect(bus.snapshot().phase).toBe("thinking");
    expect(bus.emit("tool_start", { call_id: "c1", name: "Bash", summary: "ls" }, "t-hot")).toBeNull();
    expect(bus.snapshot().phase).toBe("running_tool");
    expect(bus.emit("tool_end", { call_id: "c1", name: "Bash", status: "completed" }, "t-hot")).toBeNull();
    expect(bus.emit("text_delta", { text: "token ghp_1234567890abcdef1234567890abcdef1234" }, "t-hot")).toBeNull();
    expect(bus.snapshot().phase).toBe("streaming");
    expect(bus.emit("stdout", { stream: "stderr", text: "noisy stderr" }, "t-hot")).toBeNull();

    // Runtime mappers also stay on zero-alloc fast path with 0 subscribers
    emitAcpUpdateToBus(bus, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "acp-delta" } }, "t-hot");
    emitClaudeMessageToBus(bus, { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "claude-delta" } } }, "t-hot");
    emitCodexEventToBus(bus, { type: "item.completed", item: { id: "x", type: "agent_message", text: "codex-delta" } }, "t-hot");
    emitLiveStreamEventToBus(bus, { kind: "thinking", text: "oc-think" }, "t-hot");
    emitLiveStreamEventToBus(bus, { kind: "tool_start", callId: "t1", name: "bash", summary: "ls" }, "t-hot");
    emitLiveStreamEventToBus(bus, { kind: "tool_end", callId: "t1", name: "bash", status: "completed", durationMs: 12 }, "t-hot");
    emitLiveStreamEventToBus(bus, { kind: "text_delta", text: "oc-delta" }, "t-hot");

    expect(bus.snapshot().last_seq).toBe(seqAfterLifecycle);
    const kindsBeforeSub = bus.replayAfter(0).events.map((e) => e.kind);
    expect(kindsBeforeSub).toEqual(["turn_state", "phase"]);

    // Once a subscriber attaches, high-frequency events flow with full redaction + buffering
    const seen: string[] = [];
    const unsub = bus.subscribe((f) => seen.push(`${f.kind}:${String(f.data.text ?? "")}`));
    expect(bus.hasSubscribers()).toBe(true);
    const liveFrame = bus.emit("text_delta", { text: "secret ghp_1234567890abcdef1234567890abcdef1234" }, "t-hot");
    expect(liveFrame).not.toBeNull();
    expect(String(liveFrame!.data.text)).toContain("[REDACTED]");
    expect(String(liveFrame!.data.text)).not.toContain("ghp_1234567890");
    expect(seen).toEqual(["text_delta:secret [REDACTED]"]);

    // Unsubscribing re-engages the zero-subscriber fast path immediately
    unsub();
    expect(bus.hasSubscribers()).toBe(false);
    expect(bus.emit("text_delta", { text: "after-unsub" }, "t-hot")).toBeNull();
  });

  test("maps ACP, Claude, and Codex events and tracks live status snapshot", () => {
    const bus = createLocalStreamBus();
    const unsub = bus.subscribe(() => {});
    expect(bus.snapshot()).toEqual({ state: "idle", phase: "idle", active_task_id: null, last_seq: 0 });

    bus.emit("turn_state", { state: "started" }, "t-acp");
    bus.emitPhase("spawning", "t-acp");
    bus.emitPhase("connecting", "t-acp");
    bus.emitPhase("loading_session", "t-acp");
    bus.emitPhase("setting_model", "t-acp");
    bus.emitPhase("prompting", "t-acp");
    expect(bus.snapshot()).toMatchObject({ state: "working", phase: "prompting", active_task_id: "t-acp" });

    emitAcpUpdateToBus(bus, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "pondering" } }, "t-acp");
    expect(bus.snapshot().phase).toBe("thinking");
    emitAcpUpdateToBus(bus, { sessionUpdate: "tool_call", toolCallId: "c1", title: "read_file", kind: "read" }, "t-acp");
    expect(bus.snapshot().phase).toBe("running_tool");
    emitAcpUpdateToBus(bus, { sessionUpdate: "tool_call_update", toolCallId: "c1", title: "read_file", status: "completed", rawOutput: "ok" }, "t-acp");
    emitAcpUpdateToBus(bus, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } }, "t-acp");
    expect(bus.snapshot().phase).toBe("streaming");

    emitClaudeMessageToBus(bus, { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "c-think" } } }, "t-c");
    emitClaudeMessageToBus(bus, { type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] } }, "t-c");
    emitClaudeMessageToBus(bus, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "done" }] } }, "t-c");

    emitCodexEventToBus(bus, { type: "item.started", item: { id: "cx1", type: "command_execution", command: "pwd" } }, "t-x");
    emitCodexEventToBus(bus, { type: "item.completed", item: { id: "cx1", type: "command_execution", exit_code: 0, aggregated_output: "/tmp" } }, "t-x");
    emitCodexEventToBus(bus, { type: "item.completed", item: { id: "cx2", type: "reasoning", text: "codex thought" } }, "t-x");
    emitCodexEventToBus(bus, { type: "item.completed", item: { id: "cx3", type: "agent_message", text: "codex reply" } }, "t-x");

    bus.emit("turn_state", { state: "completed", duration_ms: 1200 }, "t-acp");
    expect(bus.snapshot()).toMatchObject({ state: "idle", phase: "idle", active_task_id: null });

    const kinds = bus.replayAfter(0).events.map((e) => e.kind);
    expect(kinds).toContain("phase");
    expect(kinds).toContain("thinking");
    expect(kinds).toContain("tool_start");
    expect(kinds).toContain("tool_end");
    expect(kinds).toContain("text_delta");
    expect(kinds).toContain("turn_state");
    unsub();
  });

  test("emitLiveStreamEventToBus maps normalized events and redacts proxy userinfo and sensitive credential paths (#6004)", () => {
    const bus = createLocalStreamBus();
    const frames: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const unsub = bus.subscribe((f) => frames.push({ kind: f.kind, data: f.data }));

    emitLiveStreamEventToBus(bus, { kind: "thinking", text: "checking http://alice:s3cr3t@10.0.0.1:8080" }, "t-live");
    emitLiveStreamEventToBus(bus, {
      kind: "tool_start",
      callId: "c-live",
      name: "read",
      summary: "cat /srv/.anet/nodes/n1/secrets.env and /srv/demo/.ssh/id_ed25519",
    }, "t-live");
    emitLiveStreamEventToBus(bus, {
      kind: "tool_end",
      callId: "c-live",
      name: "read",
      status: "completed",
      durationMs: 42.6,
      summary: "loaded src/cli.ts",
    }, "t-live");
    emitLiveStreamEventToBus(bus, { kind: "text_delta", text: "ok" }, "t-live");
    unsub();

    expect(frames.map((f) => f.kind)).toEqual(["thinking", "tool_start", "tool_end", "text_delta"]);
    expect(String(frames[0]!.data.text)).toBe("checking http://[REDACTED]@10.0.0.1:8080");
    expect(String(frames[1]!.data.summary)).not.toContain("secrets.env");
    expect(String(frames[1]!.data.summary)).not.toContain("id_ed25519");
    expect(String(frames[1]!.data.summary)).toContain("[REDACTED_PATH]");
    expect(frames[2]!.data).toMatchObject({ call_id: "c-live", name: "read", status: "completed", duration_ms: 43, summary: "loaded src/cli.ts" });
    expect(frames[3]!.data).toEqual({ text: "ok" });
  });

  test("sensitive path and URL userinfo redaction runs in linear time on 100KB slash/char payloads without backtracking (#6004)", () => {
    const bus = createLocalStreamBus();
    const passthroughRedactor = { redact: (s: string) => s };
    const slashPayload = `${"/".repeat(100_000)} ${"/a".repeat(50_000)} AUTH=/srv/demo/.codex/auth.json win=C:\\srv\\demo\\.anet\\nodes\\n2\\vault-grants.json rel=.ssh/id_rsa`;
    const alphaPayload = `${"a".repeat(100_000)} socks5://bob:topSecret99@10.0.0.2:1080`;

    const t0 = performance.now();
    const outSlash = bus.redactText(slashPayload, 256 * 1024);
    const outAlpha = redactAndTruncateText(alphaPayload, passthroughRedactor, 256 * 1024);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(500);
    expect(outSlash).not.toContain(".codex/auth.json");
    expect(outSlash).not.toContain("vault-grants.json");
    expect(outSlash).not.toContain("id_rsa");
    expect(outSlash).toContain("AUTH=[REDACTED_PATH]");
    expect(outSlash).toContain("win=[REDACTED_PATH]");
    expect(outSlash).toContain("rel=[REDACTED_PATH]");
    expect(outAlpha).not.toContain("topSecret99");
    expect(outAlpha).toContain("socks5://[REDACTED]@10.0.0.2:1080");
  });
});
