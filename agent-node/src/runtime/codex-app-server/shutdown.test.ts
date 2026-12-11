// #5905 — Isolated tests for explicit owned `codex app-server` child-process
// cleanup on SIGTERM / SIGINT / SIGHUP / planned restart.
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createCodexSessionManager } from "./session-manager";
import { closeCodexAppServerRuntime, type ClosableCodexSession } from "./shutdown";

interface FakeSession extends ClosableCodexSession {
  readonly isRunning: boolean;
  clientClosed: boolean;
}

const spawnedProcs: ChildProcess[] = [];

function spawnHelperChild(script: string): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    spawnedProcs.push(child);
    let settled = false;
    const onData = (chunk: Buffer) => {
      if (!settled && chunk.toString("utf8").includes("READY")) {
        settled = true;
        child.stdout?.off("data", onData);
        resolve(child);
      }
    };
    child.stdout?.on("data", onData);
    child.once("error", (err) => {
      if (!settled) { settled = true; reject(err); }
    });
    child.once("exit", (code, signal) => {
      if (!settled) { settled = true; reject(new Error(`helper exited early code=${code} signal=${signal}`)); }
    });
  });
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeSession(proc: ChildProcess | null, threadId = "thr_test"): FakeSession {
  const s: FakeSession = {
    proc,
    threadId,
    clientClosed: false,
    client: {
      close() {
        s.clientClosed = true;
      },
    },
    get isRunning() {
      if (proc) return proc.exitCode === null && proc.signalCode === null && !proc.killed;
      return !s.clientClosed;
    },
  };
  return s;
}

afterEach(() => {
  while (spawnedProcs.length > 0) {
    const p = spawnedProcs.pop()!;
    if (p.exitCode === null && p.signalCode === null) {
      try { p.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }
});

describe("#5905 codex-app-server explicit SIGTERM child cleanup", () => {
  test("1. gracefully terminates owned child process with SIGTERM, persists threadId, closes WS client, and invalidates manager", async () => {
    const child = await spawnHelperChild(
      `process.on("SIGTERM", () => process.exit(0)); console.log("READY"); setInterval(() => {}, 10000);`,
    );
    const pid = child.pid!;
    expect(isPidAlive(pid)).toBe(true);

    const mgr = createCodexSessionManager<FakeSession>();
    const session = makeSession(child, "thr_graceful_1");
    await mgr.getOrOpen(async () => session);
    expect(mgr.current()).toBe(session);

    const savedThreads: string[] = [];
    const res = await closeCodexAppServerRuntime({
      reason: "signal shutdown",
      sessionManager: mgr,
      onBeforeClose: (s) => { if (s.threadId) savedThreads.push(s.threadId); },
      graceMs: 1_500,
    });

    expect(res).toEqual({ closedSessions: 1, terminatedProcs: 1, skippedSharedKill: false });
    expect(savedThreads).toEqual(["thr_graceful_1"]);
    expect(session.clientClosed).toBe(true);
    expect(mgr.current()).toBeNull();
    expect(child.exitCode === 0 || child.signalCode === "SIGTERM").toBe(true);
    expect(isPidAlive(pid)).toBe(false);
  });

  test("2. escalates to SIGKILL when owned child traps/ignores SIGTERM (zero orphan guarantee)", async () => {
    const child = await spawnHelperChild(
      `process.on("SIGTERM", () => {}); console.log("READY"); setInterval(() => {}, 10000);`,
    );
    const pid = child.pid!;
    expect(isPidAlive(pid)).toBe(true);

    const mgr = createCodexSessionManager<FakeSession>();
    const session = makeSession(child, "thr_stubborn_2");
    await mgr.getOrOpen(async () => session);

    const res = await closeCodexAppServerRuntime({
      reason: "signal shutdown",
      sessionManager: mgr,
      graceMs: 150,
    });

    expect(res).toEqual({ closedSessions: 1, terminatedProcs: 1, skippedSharedKill: false });
    expect(session.clientClosed).toBe(true);
    expect(child.signalCode).toBe("SIGKILL");
    expect(isPidAlive(pid)).toBe(false);
  });

  test("3. shared/external codexAppServerUrl detaches WS client cleanly and NEVER kills external server", async () => {
    const externalChild = await spawnHelperChild(
      `console.log("READY"); setInterval(() => {}, 10000);`,
    );
    const externalPid = externalChild.pid!;
    expect(isPidAlive(externalPid)).toBe(true);

    const mgr = createCodexSessionManager<FakeSession>();
    // Even if proc were non-null or null, sharedServerUrl MUST veto any kill.
    const sharedSession = makeSession(externalChild, "thr_shared_3");
    await mgr.getOrOpen(async () => sharedSession);

    const inFlight = new Set<ChildProcess>([externalChild]);
    const res = await closeCodexAppServerRuntime({
      reason: "signal shutdown",
      sharedServerUrl: "ws://127.0.0.1:25000",
      sessionManager: mgr,
      inFlightOwnedProcs: inFlight,
      graceMs: 150,
    });

    expect(res).toEqual({ closedSessions: 1, terminatedProcs: 0, skippedSharedKill: true });
    expect(sharedSession.clientClosed).toBe(true);
    expect(mgr.current()).toBeNull();
    expect(isPidAlive(externalPid)).toBe(true);
  });

  test("4. closes both main owned session and dedicated side-thread owned session with awaited termination", async () => {
    const mainChild = await spawnHelperChild(
      `process.on("SIGTERM", () => process.exit(0)); console.log("READY"); setInterval(() => {}, 10000);`,
    );
    const sideChild = await spawnHelperChild(
      `process.on("SIGTERM", () => {}); console.log("READY"); setInterval(() => {}, 10000);`,
    );
    const mgr = createCodexSessionManager<FakeSession>();
    const mainSession = makeSession(mainChild, "thr_main_4");
    let sideSession: FakeSession | null = makeSession(sideChild, "thr_side_4");
    await mgr.getOrOpen(async () => mainSession);

    const res = await closeCodexAppServerRuntime({
      reason: "signal shutdown",
      sessionManager: mgr,
      takeSideThreadSession: () => {
        const s = sideSession;
        sideSession = null;
        return s;
      },
      graceMs: 150,
    });

    expect(res).toEqual({ closedSessions: 2, terminatedProcs: 2, skippedSharedKill: false });
    expect(mainSession.clientClosed).toBe(true);
    expect(sideSession).toBeNull();
    expect(isPidAlive(mainChild.pid)).toBe(false);
    expect(isPidAlive(sideChild.pid)).toBe(false);
  });

  test("5. terminates in-flight startup spawn during waitWs/bootstrap race and closes late-resolving pending session", async () => {
    const inFlightChild = await spawnHelperChild(
      `process.on("SIGTERM", () => process.exit(0)); console.log("READY"); setInterval(() => {}, 10000);`,
    );
    const inFlightProcs = new Set<ChildProcess>([inFlightChild]);
    const mgr = createCodexSessionManager<FakeSession>();

    let resolvePending!: (s: FakeSession) => void;
    const openPromise = mgr.getOrOpen(
      () => new Promise<FakeSession>((resolve) => { resolvePending = resolve; }),
    );

    const closePromise = closeCodexAppServerRuntime({
      reason: "signal shutdown",
      sessionManager: mgr,
      inFlightOwnedProcs: inFlightProcs,
      graceMs: 1_000,
      pendingWaitMs: 80,
    });

    const res = await closePromise;
    expect(res.terminatedProcs).toBe(1);
    expect(isPidAlive(inFlightChild.pid)).toBe(false);

    // Simulate getOrOpen finishing AFTER pendingWaitMs expired: late guard still closes client & invalidates!
    const lateSession = makeSession(null, "thr_late_5");
    resolvePending(lateSession);
    await openPromise.catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(lateSession.clientClosed).toBe(true);
    expect(mgr.current()).toBeNull();
  });

  test("6. isolates client.close() errors, is idempotent on repeat calls, and cli.ts wires shutdown/restart paths", async () => {
    const mgr = createCodexSessionManager<FakeSession>();
    const brokenSession: FakeSession = {
      proc: null,
      threadId: "thr_broken_6",
      clientClosed: false,
      client: {
        close() {
          throw new Error("ws already torn down");
        },
      },
      get isRunning() { return true; },
    };
    await mgr.getOrOpen(async () => brokenSession);
    const warnings: string[] = [];

    const first = await closeCodexAppServerRuntime({
      reason: "signal shutdown",
      sessionManager: mgr,
      warn: (m) => warnings.push(m),
    });
    expect(first.closedSessions).toBe(1);
    expect(warnings.some((w) => w.includes("client close failed"))).toBe(true);

    // Second call is a clean no-op.
    const second = await closeCodexAppServerRuntime({
      reason: "signal shutdown",
      sessionManager: mgr,
      warn: (m) => warnings.push(m),
    });
    expect(second).toEqual({ closedSessions: 0, terminatedProcs: 0, skippedSharedKill: false });

    // Source wiring guard: cli.ts invokes closeCodexAppServerOnExit in signal shutdown and config restart paths.
    const cliSrc = readFileSync(join(import.meta.dir, "..", "..", "cli.ts"), "utf8");
    expect(cliSrc).toContain('closeCodexAppServerOnExit("signal shutdown")');
    expect(cliSrc).toContain('closeCodexAppServerOnExit("config restart_only")');
    expect(cliSrc).toContain('closeCodexAppServerOnExit("config restart")');
  });
});
