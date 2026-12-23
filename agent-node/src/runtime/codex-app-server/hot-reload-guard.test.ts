import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createCodexHotReloadGuard } from "./hot-reload-guard";
import { createCodexSessionManager } from "./session-manager";
import { createAppServerWatchdog } from "../codex-appserver-watchdog";
import { createCodexHealthMonitor, ModelAuthTracker, type AppServerHealth, type NodeHealthReport } from "../codex-health";

const settle = () => new Promise((r) => setTimeout(r, 0));

interface FakeSession {
  pid: number;
  url: string;
  threadId: string;
  envSnapshot: string | undefined;
  isRunning: boolean;
  client: EventEmitter & { close: () => void };
  proc: EventEmitter;
}

describe("#5882 codex-app-server hot secret reload vs watchdog crash budget", () => {
  test("5 consecutive hot-reloads/revocations inside 10 min never consume watchdog budget or emit node_degraded, while preserving threadId and real-crash protection", async () => {
    let now = 1_000_000;
    let nextPid = 10_000;
    let nextPort = 41_000;
    let savedThreadId = "thr_initial_5882";
    let envValue: string | undefined = "secret-v0";
    let lastUrl: string | undefined;
    let everOpened = false;
    const liveUrls = new Set<string>();
    const degradedReports: NodeHealthReport[] = [];
    const watchdogRestartCauses: string[] = [];

    const guard = createCodexHotReloadGuard();
    const sessionManager = createCodexSessionManager<FakeSession>();

    const watchdog = createAppServerWatchdog({
      maxRestarts: 3,
      windowMs: 600_000,
      now: () => now,
      restart: async (cause) => {
        watchdogRestartCauses.push(cause);
        sessionManager.invalidate(sessionManager.current());
        await ensureSession();
      },
    });

    const healthMonitor = createCodexHealthMonitor({
      appServerUrl: () => sessionManager.current()?.url || (guard.isParked() ? undefined : lastUrl),
      appServerWasUp: () => everOpened,
      modelAuth: new ModelAuthTracker(() => now),
      probeAppServer: async (url): Promise<AppServerHealth> =>
        liveUrls.has(url)
          ? { ok: true, rtt_ms: 2, last_error: null }
          : { ok: false, rtt_ms: null, last_error: "closed before open (code=1006)" },
      onAppServerProbe: (h) => watchdog.observe(h),
      onChange: (report) => {
        if (report.app_server && report.app_server.ok === false) degradedReports.push(report);
      },
    });

    const wakeWatchdog = () => {
      watchdog.noteExit();
    };

    const ensureSession = () =>
      sessionManager.getOrOpen(async () => {
        const pid = ++nextPid;
        const url = `ws://127.0.0.1:${++nextPort}`;
        const client = Object.assign(new EventEmitter(), {
          close() {
            client.emit("close", { code: 1000 });
          },
        });
        const proc = new EventEmitter();
        liveUrls.add(url);
        const session: FakeSession = {
          pid,
          url,
          threadId: savedThreadId,
          envSnapshot: envValue,
          isRunning: true,
          client,
          proc,
        };
        proc.once("exit", () => {
          session.isRunning = false;
          liveUrls.delete(url);
          sessionManager.invalidate(session);
          if (guard.isIntentionalStop(session)) return;
          wakeWatchdog();
        });
        client.on("close", () => {
          if (guard.isIntentionalStop(session)) return;
          wakeWatchdog();
        });
        lastUrl = url;
        everOpened = true;
        guard.noteSessionOpened();
        return session;
      });

    const runOnEnvApplied = async (nextSecret: string | undefined) => {
      envValue = nextSecret;
      const session = sessionManager.current();
      if (session) {
        guard.beginIntentionalStop(session);
        lastUrl = undefined;
        watchdog.noteIntentionalStop();
        if (session.threadId) savedThreadId = session.threadId;
        sessionManager.invalidate(session);
        session.client.close();
        session.proc.emit("exit", 0, "SIGTERM");
      }
    };

    // Initial session + healthy probe
    const s0 = await ensureSession();
    expect((await healthMonitor.tick()).app_server?.ok).toBe(true);
    const seenPids = new Set<number>([s0.pid]);

    // 5 consecutive hot secret rotations / revocations inside 10 min (> maxRestarts=3)
    const sequence: Array<string | undefined> = ["secret-v1", undefined, "secret-v2", "secret-v3", undefined];
    for (const nextVal of sequence) {
      now += 30_000;
      await runOnEnvApplied(nextVal);
      // Multiple idle health probes while parked must stay healthy and not burn budget
      for (let t = 0; t < 3; t++) {
        const snap = await healthMonitor.tick();
        expect(snap.app_server).toBeUndefined();
      }
      expect(watchdog.state().phase).toBe("watching");
      expect(watchdog.state().restarts).toHaveLength(0);
      expect(watchdog.state().consecutiveFailures).toBe(0);

      // Next turn respawns a fresh PID with updated env and resumes the exact same threadId
      const reopened = await ensureSession();
      expect(seenPids.has(reopened.pid)).toBe(false);
      seenPids.add(reopened.pid);
      expect(reopened.envSnapshot).toBe(nextVal);
      expect(reopened.threadId).toBe("thr_initial_5882");
      expect((await healthMonitor.tick()).app_server?.ok).toBe(true);
    }

    expect(seenPids.size).toBe(6);
    expect(watchdogRestartCauses).toHaveLength(0);
    expect(degradedReports).toHaveLength(0);
    expect(watchdog.state()).toMatchObject({ phase: "watching", restarts: [], consecutiveFailures: 0, gaveUpReason: null });

    // Real unexpected crash AFTER 5 hot-reloads MUST still be caught & counted normally
    const live = sessionManager.current()!;
    live.client.emit("close", { code: 1006 });
    live.proc.emit("exit", 1, "SIGKILL");
    const crashSnap = await healthMonitor.tick();
    expect(crashSnap.app_server?.ok).toBe(false);
    expect(crashSnap.app_server?.last_error).toMatch(/^restarting app-server \(attempt 1\/3\): process exited/);
    await settle();
    await settle();
    expect(watchdogRestartCauses).toHaveLength(1);
    expect(watchdog.state().restarts).toHaveLength(1);
    expect(degradedReports.length).toBeGreaterThanOrEqual(1);
    expect((await healthMonitor.tick()).app_server?.ok).toBe(true);
  });

  test("in-flight health probe failing during intentional hot-reload stop is discarded without degrading or burning budget", async () => {
    const guard = createCodexHotReloadGuard();
    let currentUrl: string | undefined = "ws://127.0.0.1:42001";
    const degraded: NodeHealthReport[] = [];
    const restarts: string[] = [];
    let releaseProbe!: (h: AppServerHealth) => void;

    const watchdog = createAppServerWatchdog({
      maxRestarts: 3,
      failuresBeforeRestart: 1,
      restart: async (cause) => { restarts.push(cause); },
    });

    const mon = createCodexHealthMonitor({
      appServerUrl: () => (guard.isParked() ? undefined : currentUrl),
      appServerWasUp: () => true,
      modelAuth: new ModelAuthTracker(),
      probeAppServer: () => new Promise<AppServerHealth>((resolve) => { releaseProbe = resolve; }),
      onAppServerProbe: (h) => watchdog.observe(h),
      onChange: (r) => {
        if (r.app_server && r.app_server.ok === false) degraded.push(r);
      },
    });

    // Start probe on old URL while running
    const tickPromise = mon.tick();
    // Hot-reload begins before probe settles
    const session = { id: "s1" };
    guard.beginIntentionalStop(session);
    currentUrl = undefined;
    watchdog.noteIntentionalStop();

    // Old URL probe now fails because child was intentionally killed
    releaseProbe({ ok: false, rtt_ms: null, last_error: "closed before open (code=1006)" });
    const report = await tickPromise;

    expect(report.app_server).toBeUndefined();
    expect(degraded).toHaveLength(0);
    expect(restarts).toHaveLength(0);
    expect(watchdog.state()).toMatchObject({ phase: "watching", restarts: [], consecutiveFailures: 0 });
  });

  test("noteIntentionalStop clears transient failures without forgiving prior real crashes or sticky give-up", async () => {
    const down: AppServerHealth = { ok: false, rtt_ms: null, last_error: "down" };
    const wd = createAppServerWatchdog({
      maxRestarts: 1,
      failuresBeforeRestart: 2,
      restart: async () => { throw new Error("still broken"); },
    });
    // 1 transient probe failure cleared by intentional reload
    wd.observe(down);
    expect(wd.state().consecutiveFailures).toBe(1);
    wd.noteIntentionalStop();
    expect(wd.state().consecutiveFailures).toBe(0);

    // Real crashes still exhaust the 1-restart budget and enter sticky gave_up
    wd.observe(down);
    wd.observe(down);
    await settle();
    await settle();
    wd.observe(down);
    wd.observe(down);
    expect(wd.state().phase).toBe("gave_up");
    expect(wd.state().restarts).toHaveLength(1);

    // Intentional stop must NOT erase sticky gave_up or historical crash timestamps
    wd.noteIntentionalStop();
    expect(wd.state().phase).toBe("gave_up");
    expect(wd.state().restarts).toHaveLength(1);
  });

  test("cli.ts wires codexHotReloadGuard across onEnvApplied, onExit, ws close, ensureCodexAppServerSession, and codexHealthMonitor", () => {
    const cli = readFileSync(join(import.meta.dir, "..", "..", "cli.ts"), "utf8");
    const envStart = cli.indexOf("onEnvApplied: async () =>");
    expect(envStart).toBeGreaterThan(-1);
    const envBlock = cli.slice(envStart, envStart + 2500);
    const beginIdx = envBlock.indexOf("codexHotReloadGuard.beginIntentionalStop(session)");
    const closeIdx = envBlock.indexOf("session.client.close()");
    const termIdx = envBlock.indexOf("await terminateOwnedCodexChild(session.proc)");
    expect(beginIdx).toBeGreaterThan(-1);
    expect(closeIdx).toBeGreaterThan(beginIdx);
    expect(termIdx).toBeGreaterThan(closeIdx);
    expect(envBlock).toContain("codexAppServerWatchdog?.noteIntentionalStop()");

    expect(cli).toContain("codexHotReloadGuard.isIntentionalStop(openedRef)");
    expect(cli).toContain("codexHotReloadGuard.isIntentionalStop(opened)");
    expect(cli).toContain("codexHotReloadGuard.noteSessionOpened()");
    expect(cli).toContain("codexHotReloadGuard.isParked() ? undefined : lastCodexAppServerUrl");
  });
});
