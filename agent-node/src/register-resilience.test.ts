import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommHubError } from "./reply-reliability";
import {
  RECONNECT_REGISTER_BASE_DELAY_MS,
  RECONNECT_REGISTER_MAX_DELAY_MS,
  STARTUP_REGISTER_BASE_DELAY_MS,
  STARTUP_REGISTER_MAX_DELAY_MS,
  computeBackoffDelayMs,
  createHeartbeatMonitor,
  createReconnectRegisterController,
  formatSafeErrorSummary,
  isPermanentHttpStatus,
  isTransientRegisterError,
  registerWithStartupRetry,
} from "./register-resilience";

function withCode(message: string, code: string, name = "Error"): Error {
  const err = new Error(message);
  err.name = name;
  (err as any).code = code;
  return err;
}

describe("isTransientRegisterError", () => {
  test("classifies transient network, proxy, DNS, timeout, 5xx, 429, 408, and server RPC failures as transient", () => {
    expect(isTransientRegisterError(new TypeError("fetch failed"))).toBe(true);
    expect(
      isTransientRegisterError(
        new TypeError("fetch failed", { cause: withCode("read ECONNRESET", "ECONNRESET") }),
      ),
    ).toBe(true);
    expect(
      isTransientRegisterError(
        new TypeError("fetch failed", {
          cause: new AggregateError(
            [withCode("connect ECONNREFUSED", "ECONNREFUSED"), withCode("connect ENETUNREACH", "ENETUNREACH")],
            "",
          ),
        }),
      ),
    ).toBe(true);
    for (const code of [
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "ENOTFOUND",
      "EAI_AGAIN",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "EPIPE",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_SOCKET",
    ]) {
      expect(isTransientRegisterError(withCode("transport error", code))).toBe(true);
    }
    expect(isTransientRegisterError(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(true);
    expect(isTransientRegisterError(new DOMException("The operation was aborted", "AbortError"))).toBe(true);
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(
        isTransientRegisterError(new CommHubError(`callCommHub(report_status) HTTP ${status} after 3 retries`, { code: status })),
      ).toBe(true);
    }
    expect(isTransientRegisterError(new CommHubError("JSON-RPC error: -32603: SQLITE_BUSY", { code: -32603 }))).toBe(true);
    expect(isTransientRegisterError(new CommHubError("JSON-RPC error: -32001: overloaded", { code: -32001 }))).toBe(true);
  });

  test("preserves fast-fail for permanent auth (401/403), required-field -32602, appLevel rejections, and JS bugs", () => {
    for (const status of [400, 401, 403, 404, 407, 422]) {
      expect(
        isTransientRegisterError(new CommHubError(`callCommHub(report_status) HTTP ${status} after 3 retries`, { code: status })),
      ).toBe(false);
    }
    expect(isTransientRegisterError(new Error("HTTP 401 Unauthorized"))).toBe(false);
    expect(isTransientRegisterError(new Error("HTTP 403 Forbidden"))).toBe(false);
    expect(
      isTransientRegisterError(
        new CommHubError("JSON-RPC error: -32602: Invalid arguments for tool report_status: alias required", { code: -32602 }),
      ),
    ).toBe(false);
    expect(
      isTransientRegisterError(
        new CommHubError("tool isError: MCP error -32602: invalid params", { code: -32602 }),
      ),
    ).toBe(false);
    expect(isTransientRegisterError(new CommHubError("JSON-RPC error: -32601: Method not found", { code: -32601 }))).toBe(false);
    expect(
      isTransientRegisterError(new CommHubError("app-level rejection: alias_revoked", { code: "alias_revoked", appLevel: true })),
    ).toBe(false);
    expect(isTransientRegisterError(new ReferenceError("x is not defined"))).toBe(false);
    expect(isTransientRegisterError(new SyntaxError("Unexpected token < in JSON"))).toBe(false);
    expect(isTransientRegisterError(new RangeError("Maximum call stack size exceeded"))).toBe(false);
    expect(isTransientRegisterError(new TypeError("Cannot read properties of undefined (reading 'alias')"))).toBe(false);
  });
});

describe("formatSafeErrorSummary", () => {
  test("surfaces nested cause codes and scrubs tokens, Authorization headers, and proxy credentials", () => {
    const fetchErr = new TypeError("fetch failed", {
      cause: withCode("connect ETIMEDOUT 10.0.0.1:443", "ETIMEDOUT"),
    });
    expect(formatSafeErrorSummary(fetchErr)).toBe("TypeError: fetch failed (ETIMEDOUT)");

    const leaky = new Error(
      "proxy http://alice:super_secret_pw@10.0.0.2:8080 rejected Authorization: Bearer eyJsecretToken123 with ntok_abcdef123456 and ?api_key=my_key_999\nline2",
    );
    const safe = formatSafeErrorSummary(leaky, {
      redact: (t) => t.replace(/custom_secret_val/g, "[CUSTOM]"),
    });
    expect(safe).not.toContain("super_secret_pw");
    expect(safe).not.toContain("eyJsecretToken123");
    expect(safe).not.toContain("ntok_abcdef123456");
    expect(safe).not.toContain("my_key_999");
    expect(safe).not.toContain("\n");
    expect(safe).toContain("http://[REDACTED]@10.0.0.2:8080");
  });

  test("strips absolute Unix and Windows filesystem paths while keeping HTTP URLs readable", () => {
    const err = new Error(
      "failed reading /private/secret/node.json and F:\\anet_tmwork\\nodes\\n1\\config.json or C:/Users/alice/.anet/token.env calling https://hub.example.com/api/v1/mcp",
    );
    const safe = formatSafeErrorSummary(err, { maxLen: 260 });
    expect(safe).not.toContain("/private/secret/node.json");
    expect(safe).not.toContain("anet_tmwork");
    expect(safe).not.toContain("Users/alice");
    expect(safe).toContain("[REDACTED_PATH]");
    expect(safe).toContain("https://hub.example.com/api/v1/mcp");
  });
});

describe("isPermanentHttpStatus", () => {
  test("marks non-408/429 4xx as permanent and keeps 408/429/5xx retryable", () => {
    for (const s of [400, 401, 403, 404, 407, 422]) {
      expect(isPermanentHttpStatus(s)).toBe(true);
    }
    for (const s of [200, 408, 429, 500, 502, 503, 504]) {
      expect(isPermanentHttpStatus(s)).toBe(false);
    }
  });
});

describe("computeBackoffDelayMs", () => {
  test("doubles exponentially up to cap and respects symmetric jitter bounds", () => {
    const seq = [1, 2, 3, 4, 5, 6, 7].map((a) =>
      computeBackoffDelayMs(a, {
        baseDelayMs: STARTUP_REGISTER_BASE_DELAY_MS,
        maxDelayMs: STARTUP_REGISTER_MAX_DELAY_MS,
        jitterRatio: 0,
      }),
    );
    expect(seq).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);

    const low = computeBackoffDelayMs(3, { baseDelayMs: 1000, maxDelayMs: 30000, jitterRatio: 0.25, random: () => 0 });
    const high = computeBackoffDelayMs(3, { baseDelayMs: 1000, maxDelayMs: 30000, jitterRatio: 0.25, random: () => 1 });
    expect(low).toBe(3000);
    expect(high).toBe(5000);

    // At cap, jitter never exceeds maxDelayMs
    const capHigh = computeBackoffDelayMs(10, { baseDelayMs: 1000, maxDelayMs: 30000, jitterRatio: 0.25, random: () => 1 });
    expect(capHigh).toBe(30000);
  });
});

describe("registerWithStartupRetry", () => {
  test("retries transient fetch failed errors with capped exponential backoff until registration succeeds", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const warns: string[] = [];
    const logs: string[] = [];

    const outcome = await registerWithStartupRetry({
      register: async () => {
        calls += 1;
        if (calls <= 3) {
          throw new TypeError("fetch failed", {
            cause: withCode("read ECONNRESET ntok_secret_value_1234", "ECONNRESET"),
          });
        }
        return { ok: true, alias: "node-a" };
      },
      jitterRatio: 0,
      sleep: async (ms) => { sleeps.push(ms); },
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });

    expect(outcome).toEqual({ ok: true, result: { ok: true, alias: "node-a" }, attempts: 4 });
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(warns).toHaveLength(3);
    expect(warns[0]).toContain("fetch failed");
    expect(warns[0]).toContain("ECONNRESET");
    expect(warns.join("\n")).not.toContain("ntok_secret_value_1234");
    expect(logs.some((l) => l.includes("recovered on attempt 4"))).toBe(true);
  });

  test("fast-fails immediately without sleeping on 401, 403, required-field -32602, and appLevel errors", async () => {
    const permanentErrors = [
      new CommHubError("callCommHub(report_status) HTTP 401 after 3 retries", { code: 401 }),
      new CommHubError("callCommHub(report_status) HTTP 403 after 3 retries", { code: 403 }),
      new CommHubError("JSON-RPC error: -32602: missing required alias", { code: -32602 }),
      new CommHubError("app-level rejection: token_revoked", { code: "token_revoked", appLevel: true }),
    ];

    for (const permErr of permanentErrors) {
      let calls = 0;
      const sleeps: number[] = [];
      await expect(
        registerWithStartupRetry({
          register: async () => {
            calls += 1;
            throw permErr;
          },
          sleep: async (ms) => { sleeps.push(ms); },
        }),
      ).rejects.toBe(permErr);
      expect(calls).toBe(1);
      expect(sleeps).toEqual([]);
    }
  });

  test("aborts cleanly and immediately when shutdown signal fires during backoff sleep", async () => {
    const ac = new AbortController();
    let calls = 0;
    const outcomePromise = registerWithStartupRetry({
      register: async () => {
        calls += 1;
        throw new TypeError("fetch failed");
      },
      baseDelayMs: 60_000,
      maxDelayMs: 60_000,
      jitterRatio: 0,
      signal: ac.signal,
    });

    await Bun.sleep(10);
    expect(calls).toBe(1);
    const t0 = Date.now();
    ac.abort();
    const outcome = await outcomePromise;
    expect(Date.now() - t0).toBeLessThan(200);
    expect(outcome).toEqual({ ok: false, aborted: true, attempts: 1 });
  });
});

describe("createReconnectRegisterController", () => {
  function fakeTimers() {
    let nextId = 1;
    const scheduled = new Map<number, { fn: () => void; delayMs: number }>();
    const delays: number[] = [];
    const setTimeoutFn = ((fn: () => void, ms: number) => {
      const id = nextId++;
      delays.push(ms);
      scheduled.set(id, { fn, delayMs: ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    const clearTimeoutFn = ((id: ReturnType<typeof setTimeout>) => {
      scheduled.delete(id as unknown as number);
    }) as typeof clearTimeout;
    const flushNext = async () => {
      const first = scheduled.entries().next().value as [number, { fn: () => void; delayMs: number }] | undefined;
      if (!first) return false;
      scheduled.delete(first[0]);
      first[1].fn();
      await Promise.resolve();
      await Promise.resolve();
      return true;
    };
    return { setTimeoutFn, clearTimeoutFn, scheduled, delays, flushNext };
  }

  test("retries transient reconnect failures with capped 2s→4s→8s→16s→30s backoff until success", async () => {
    const timers = fakeTimers();
    let calls = 0;
    const logs: string[] = [];
    const warns: string[] = [];

    const ctrl = createReconnectRegisterController({
      register: async () => {
        calls += 1;
        if (calls <= 6) throw new TypeError("fetch failed", { cause: withCode("connect ETIMEDOUT", "ETIMEDOUT") });
        return { ok: true };
      },
      jitterRatio: 0,
      setTimeout: timers.setTimeoutFn,
      clearTimeout: timers.clearTimeoutFn,
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });

    ctrl.trigger();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(ctrl.isActive()).toBe(true);
    expect(ctrl.consecutiveFailures()).toBe(1);

    for (let i = 0; i < 6; i++) {
      expect(await timers.flushNext()).toBe(true);
    }

    expect(calls).toBe(7);
    expect(timers.delays).toEqual([
      RECONNECT_REGISTER_BASE_DELAY_MS,
      4000,
      8000,
      16000,
      RECONNECT_REGISTER_MAX_DELAY_MS,
      RECONNECT_REGISTER_MAX_DELAY_MS,
    ]);
    expect(ctrl.isActive()).toBe(false);
    expect(ctrl.consecutiveFailures()).toBe(0);
    expect(timers.scheduled.size).toBe(0);
    expect(warns).toHaveLength(6);
    expect(logs.some((l) => l.includes("succeeded after 6 failed attempt(s)"))).toBe(true);
  });

  test("deduplicates concurrent triggers, replaces stale timers on fresh reconnect, and cancels on disconnect/success", async () => {
    const timers = fakeTimers();
    let resolveInFlight!: () => void;
    let rejectInFlight!: (e: Error) => void;
    let mode: "hang-resolve" | "hang-reject" | "fail" = "hang-resolve";
    let calls = 0;

    const ctrl = createReconnectRegisterController({
      register: () => {
        calls += 1;
        if (mode === "fail") return Promise.reject(new TypeError("fetch failed"));
        return new Promise((resolve, reject) => {
          resolveInFlight = () => resolve({ ok: true });
          rejectInFlight = reject;
        });
      },
      jitterRatio: 0,
      setTimeout: timers.setTimeoutFn,
      clearTimeout: timers.clearTimeoutFn,
    });

    // Duplicate trigger while in-flight is ignored.
    ctrl.trigger();
    ctrl.trigger();
    expect(calls).toBe(1);
    resolveInFlight();
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.isActive()).toBe(false);

    // Failure schedules backoff; external noteRegisterSucceeded() cancels timer.
    mode = "fail";
    ctrl.trigger();
    await Promise.resolve();
    await Promise.resolve();
    expect(timers.scheduled.size).toBe(1);
    ctrl.noteRegisterSucceeded();
    expect(timers.scheduled.size).toBe(0);
    expect(ctrl.isActive()).toBe(false);

    // Newer SSE reconnect replaces pending backoff timer with immediate fresh attempt (resetting backoff to 2s).
    ctrl.trigger();
    await Promise.resolve();
    await Promise.resolve();
    expect(timers.delays.at(-1)).toBe(2000);
    expect(await timers.flushNext()).toBe(true);
    expect(timers.delays.at(-1)).toBe(4000);
    ctrl.trigger(); // fresh SSE connected
    await Promise.resolve();
    await Promise.resolve();
    expect(timers.delays.at(-1)).toBe(2000);
    expect(timers.scheduled.size).toBe(1);

    // cancel() on SSE disconnect/shutdown cancels pending timer AND suppresses late in-flight rejections.
    ctrl.cancel();
    expect(timers.scheduled.size).toBe(0);
    mode = "hang-reject";
    ctrl.trigger();
    ctrl.cancel();
    rejectInFlight(new TypeError("fetch failed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(timers.scheduled.size).toBe(0);
    expect(ctrl.isActive()).toBe(false);
  });

  test("stops retrying immediately on permanent 401/403 errors", async () => {
    const timers = fakeTimers();
    const warns: string[] = [];
    const ctrl = createReconnectRegisterController({
      register: async () => {
        throw new CommHubError("callCommHub(report_status) HTTP 401 after 3 retries", { code: 401 });
      },
      setTimeout: timers.setTimeoutFn,
      clearTimeout: timers.clearTimeoutFn,
      warn: (m) => warns.push(m),
    });

    ctrl.trigger();
    await Promise.resolve();
    await Promise.resolve();
    expect(timers.scheduled.size).toBe(0);
    expect(ctrl.isActive()).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("permanent");
  });
});

describe("cli.ts #6000 resilience wiring", () => {
  const cli = readFileSync(join(import.meta.dir, "cli.ts"), "utf8");

  test("wraps startup register() with registerWithStartupRetry and temporary shutdown signal listeners", () => {
    expect(cli).toContain("startupRegisterResult = await registerWithStartupRetry({");
    expect(cli).toContain('process.on("SIGINT", onStartupRegisterSignal)');
    expect(cli).toContain('process.on("SIGTERM", onStartupRegisterSignal)');
    expect(cli).toContain('process.off("SIGINT", onStartupRegisterSignal)');
    expect(cli).toContain('process.off("SIGTERM", onStartupRegisterSignal)');
  });

  test("wires SSE reconnect re-register controller with trigger, noteRegisterSucceeded, and disconnect/shutdown cancel", () => {
    expect(cli).toContain("const reconnectRegister = createReconnectRegisterController({");
    expect(cli).toContain("reconnectRegister.noteRegisterSucceeded();");
    expect(cli).toContain("reconnectRegister.trigger();");
    const cancelMatches = cli.match(/reconnectRegister\.cancel\(\);/g) ?? [];
    expect(cancelMatches.length).toBeGreaterThanOrEqual(2);
  });

  test("wires OpenCode copresence sourceDelivery startup registration through registerWithStartupRetry with shutdown abort", () => {
    const start = cli.indexOf('if (RUNTIME === "opencode" && opencodeMode === "copresence")');
    expect(start).toBeGreaterThan(-1);
    const end = cli.indexOf("connectSSE();", start);
    expect(end).toBeGreaterThan(start);
    const block = cli.slice(start, end);
    expect(block).toContain("if (fileConfig.sourceDelivery)");
    expect(block).toContain("copresenceRegisterResult = await registerWithStartupRetry({");
    expect(block).toContain("signal: shutdownAbort.signal");
    expect(block).toContain("isShuttingDown: () => shuttingDown");
    expect(block).toContain("if (copresenceRegisterResult.ok)");
    expect(block).toContain("publishSourceResumeHealth(");
    expect(cli).toContain("shutdownAbort.abort();");
  });

  test("callCommHub fails fast on permanent HTTP 4xx (excluding 408/429) without burning internal retries", () => {
    const fnStart = cli.indexOf("async function callCommHub(");
    const fnEnd = cli.indexOf("\n}", fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = cli.slice(fnStart, fnEnd);
    expect(body).toContain("if (isPermanentHttpStatus(res.status))");
    expect(body).toContain("isPermanentHttpStatus(e.code)");
  });

  test("real cli.ts fast-fails on HTTP 401/403 with zero extra retries (not waiting ~7s)", async () => {
    for (const status of [401, 403] as const) {
      let mcpRequests = 0;
      const server = createServer((req, res) => {
        if (req.url === "/mcp") mcpRequests += 1;
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: `http_${status}` }));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as { port: number };
      const sandbox = mkdtempSync(join(tmpdir(), `anet-6000-http${status}-`));
      const fakeHome = mkdtempSync(join(tmpdir(), `anet-6000-home${status}-`));
      try {
        const t0 = Date.now();
        const child = spawn(
          process.execPath,
          [join(import.meta.dir, "cli.ts"), "--alias", `t6000-http-${status}`, "--runtime", "claude-agent-sdk"],
          {
            cwd: sandbox,
            env: {
              PATH: process.env.PATH ?? "",
              HOME: fakeHome,
              COMMHUB_URL: `http://127.0.0.1:${port}`,
              RUNTIME: "",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          const timer = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch {}
            reject(new Error(`cli.ts timed out on HTTP ${status}`));
          }, 10_000);
          child.once("error", (err) => { clearTimeout(timer); reject(err); });
          child.once("exit", (code) => { clearTimeout(timer); resolve(code); });
        });
        const elapsedMs = Date.now() - t0;
        expect(exitCode).not.toBe(0);
        // Zero internal callCommHub retries and zero startup retries → exactly 1 POST to /mcp!
        expect(mcpRequests).toBe(1);
        expect(elapsedMs).toBeLessThan(5_000);
      } finally {
        server.close();
        rmSync(sandbox, { recursive: true, force: true });
        rmSync(fakeHome, { recursive: true, force: true });
      }
    }
  }, 20_000);
});

describe("#3849 Hub heartbeat availability", () => {
  function harness() {
    const warnings: string[] = [], lines: string[] = [];
    const state = { time: Date.UTC(2026, 11, 1), attempts: 0, stopped: false, idle: true };
    const monitor = createHeartbeatMonitor({
      log: line => lines.push(line), warn: line => warnings.push(line),
      now: () => state.time, stopped: () => state.stopped,
      requestRecovery: () => { if (!state.idle) return false; state.attempts++; return true; },
    });
    const fail = (code = 503) => monitor.run(async () => {
      throw new CommHubError("private transport detail", { code, payload: { url: "private query" } });
    });
    return { monitor, state, warnings, lines, fail };
  }

  test("back-to-back misses request one recovery, include the last confirmed timestamp and avoid exception text", async () => {
    const h = harness();
    h.monitor.acknowledged();
    await h.fail();
    expect(h.state.attempts).toBe(0);
    await h.fail();
    await h.fail();
    expect(h.state.attempts).toBe(1);
    expect(h.warnings).toHaveLength(2);
    expect(h.warnings[1]).toContain("2026-12-01T00:00:00.000Z");
    expect(h.warnings[1]).toContain("重新注册");
    expect(h.warnings.join()).not.toContain("private");
    h.state.time += 30 * 60_000;
    await h.fail();
    expect(h.warnings).toHaveLength(3);
    h.monitor.acknowledged();
    expect(h.lines.at(-1)).toContain("连续 4 次");
    await h.fail();
    expect(h.warnings.at(-1)).toContain("00:30:00.000Z");
    expect(h.state.attempts).toBe(1);
  });

  test("auth failures are actionable without automatic re-registration, idle repair waits for busy work", async () => {
    const h = harness();
    await h.fail(401);
    await h.fail(403);
    expect(h.warnings[0]).toContain("尚无成功回执");
    expect(h.warnings[1]).toContain("HTTP 403");
    expect(h.state.attempts).toBe(0);
    h.monitor.acknowledged();
    h.state.idle = false;
    await h.fail();
    await h.fail();
    expect(h.state.attempts).toBe(0);
    h.state.idle = true;
    await h.fail();
    expect(h.state.attempts).toBe(1);
  });

  test("a resolved request without a Hub acknowledgement does not reset failures", async () => {
    const h = harness();
    await h.fail();
    await h.monitor.run(async () => ({}));
    expect(h.warnings.at(-1)).toContain("连续 2 次");
    expect(h.state.attempts).toBe(0);
    await h.monitor.run(async () => h.monitor.acknowledged());
    expect(h.lines).toHaveLength(1);
  });

  test("never overlap ticks, and ignore stale errors after an intervening ack or shutdown", async () => {
    const h = harness();
    let reject!: (error: Error) => void;
    let sent = 0;
    const pending = h.monitor.run(() => new Promise((_, bad) => { reject = bad; }));
    await h.monitor.run(async () => { sent++; });
    h.monitor.acknowledged();
    reject(new Error("old"));
    await pending;
    h.state.stopped = true;
    await h.monitor.run(async () => { sent++; });
    expect(sent).toBe(0);
    expect(h.warnings).toEqual([]);
  });
});
