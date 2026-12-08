import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGY_QUOTA_STALE_CACHE_MAX_AGE_MS,
  AGY_QUOTA_TURN_DEBOUNCE_MS,
  createAgyQuotaMonitor,
  parseAgyUsageOutput,
  probeAgyQuota,
  projectAgyQuotaForModel,
  selectActiveAgyQuotaGroup,
  type AgyUsageRunOutput,
} from "./agy-quota";

// Official `agy usage --json` output structure measured on agy 1.5.26.
const REAL_AGY_USAGE_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.636262,
              reset_time: "2026-12-12T21:58:10Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.903739,
              reset_time: "2026-12-08T14:58:10Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

const FIXED_NOW_MS = Date.parse("2026-12-08T12:00:00.000Z");

describe("#6022 agy-quota parser and monitor", () => {
  test("parses official agy usage --json output, normalizes 1970 epoch to null, and matches Gemini by default", () => {
    const snap = parseAgyUsageOutput(
      { status: 0, stdout: REAL_AGY_USAGE_JSON, stderr: "" },
      { currentModel: "gemini-4-neon-high", nowMs: FIXED_NOW_MS },
    );

    expect(snap).toEqual({
      status: "ok",
      observed_at: "2026-12-08T12:00:00.000Z",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_pct: 64,
              remaining_fraction: 0.6363,
              reset_at: "2026-12-12T21:58:10.000Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_pct: 90,
              remaining_fraction: 0.9037,
              reset_at: "2026-12-08T14:58:10.000Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_pct: 100,
              remaining_fraction: 1,
              reset_at: null,
            },
            {
              id: "3p-5h",
              window: "5h",
              remaining_pct: 100,
              remaining_fraction: 1,
              reset_at: null,
            },
          ],
        },
      ],
      active_group: "Gemini Models",
      weekly_remaining_pct: 64,
      weekly_reset_at: "2026-12-12T21:58:10.000Z",
      five_hour_remaining_pct: 90,
      five_hour_reset_at: "2026-12-08T14:58:10.000Z",
    });
  });

  test("switches active_group dynamically between Gemini and Claude/GPT models and falls back cleanly", () => {
    const base = parseAgyUsageOutput(
      { status: 0, stdout: REAL_AGY_USAGE_JSON, stderr: "" },
      { nowMs: FIXED_NOW_MS },
    );
    expect(base.active_group).toBe("Gemini Models");
    expect(base.weekly_remaining_pct).toBe(64);

    const claudeProj = projectAgyQuotaForModel(base, "claude-opus-5-5-high");
    expect(claudeProj.active_group).toBe("Claude and GPT models");
    expect(claudeProj.weekly_remaining_pct).toBe(100);
    expect(claudeProj.weekly_reset_at).toBeNull();
    expect(claudeProj.five_hour_remaining_pct).toBe(100);
    expect(claudeProj.five_hour_reset_at).toBeNull();

    const gptProj = projectAgyQuotaForModel(base, "openai/gpt-5.2");
    expect(gptProj.active_group).toBe("Claude and GPT models");
    expect(gptProj.weekly_remaining_pct).toBe(100);

    // Fallback to first group when custom group name does not match Gemini/Claude
    const fallback = selectActiveAgyQuotaGroup(
      [{ name: "Custom Tier", buckets: [{ id: "c-w", window: "weekly", remaining_pct: 42, remaining_fraction: 0.42, reset_at: null }] }],
      "claude-sonnet",
    );
    expect(fallback?.name).toBe("Custom Tier");
  });

  test("classifies needs_login and unsupported/old agy errors without leaking stderr or tokens", () => {
    const secretStderr = "Error: Please sign in first; run `agy acp --login`. token=ya29.superSecretRawValue";
    const needsLogin = parseAgyUsageOutput(
      { status: 1, stdout: "", stderr: secretStderr },
      { nowMs: FIXED_NOW_MS },
    );
    expect(needsLogin).toEqual({
      status: "needs_login",
      observed_at: "2026-12-08T12:00:00.000Z",
      groups: [],
      active_group: null,
      weekly_remaining_pct: null,
      weekly_reset_at: null,
      five_hour_remaining_pct: null,
      five_hour_reset_at: null,
    });
    expect(JSON.stringify(needsLogin)).not.toContain("superSecretRawValue");

    const jsonErrNeedsLogin = parseAgyUsageOutput(
      { status: 0, stdout: JSON.stringify({ status: "ERROR", error: { message: "Unauthorized: login required" } }), stderr: "" },
      { nowMs: FIXED_NOW_MS },
    );
    expect(jsonErrNeedsLogin.status).toBe("needs_login");

    const oldVersion = parseAgyUsageOutput(
      { status: 2, stdout: "", stderr: "error: unknown command 'usage' Bearer secret123" },
      { nowMs: FIXED_NOW_MS },
    );
    expect(oldVersion.status).toBe("unavailable");
    expect(oldVersion.groups).toEqual([]);
    expect(JSON.stringify(oldVersion)).not.toContain("secret123");

    const timedOut = parseAgyUsageOutput(
      { status: null, stdout: "", stderr: "", timedOut: true },
      { nowMs: FIXED_NOW_MS },
    );
    expect(timedOut.status).toBe("unavailable");
  });

  test("caps groups/buckets to 8x8, strips control chars, tolerates leading banner, and ignores unknown windows", () => {
    const groups = Array.from({ length: 12 }, (_, gi) => ({
      name: `Group\u0007 ${gi}`,
      buckets: Array.from({ length: 12 }, (_, bi) => ({
        id: `b-${gi}-${bi}\u0000`,
        window: bi === 0 ? "weekly" : bi === 1 ? "5h" : bi === 2 ? "monthly" : "5h",
        remaining_fraction: bi === 0 ? 1.5 : bi === 1 ? -0.2 : 0.5,
        reset_time: bi === 0 ? "1969-12-31T23:59:59Z" : "2026-12-10T00:00:00Z",
      })),
    }));
    const snap = parseAgyUsageOutput(
      { status: 0, stdout: `warning: experimental\n${JSON.stringify({ status: "SUCCESS", command: { data: { groups } } })}`, stderr: "" },
      { nowMs: FIXED_NOW_MS },
    );
    expect(snap.status).toBe("ok");
    expect(snap.groups).toHaveLength(8);
    expect(snap.groups[0]!.name).toBe("Group 0");
    expect(snap.groups[0]!.buckets).toHaveLength(8);
    expect(snap.groups[0]!.buckets[0]).toEqual({
      id: "b-0-0",
      window: "weekly",
      remaining_pct: 100,
      remaining_fraction: 1,
      reset_at: null,
    });
    expect(snap.groups[0]!.buckets[1]).toEqual({
      id: "b-0-1",
      window: "5h",
      remaining_pct: 0,
      remaining_fraction: 0,
      reset_at: "2026-12-10T00:00:00.000Z",
    });
    // monthly bucket at index 2 was skipped
    expect(snap.groups[0]!.buckets.every((b) => b.window === "weekly" || b.window === "5h")).toBe(true);
  });

  test("monitor preserves cached ok snapshot across transient failures within 30m, expires after 30m, and overrides immediately on needs_login", async () => {
    let clock = FIXED_NOW_MS;
    let currentModel = "gemini-4-neon-high";
    let nextOut: AgyUsageRunOutput = { status: 0, stdout: REAL_AGY_USAGE_JSON, stderr: "" };
    const updated: string[] = [];

    const monitor = createAgyQuotaMonitor({
      binary: "agy",
      getModel: () => currentModel,
      now: () => clock,
      run: async () => nextOut,
      onUpdated: (s) => updated.push(`${s.status}:${s.active_group}:${s.weekly_remaining_pct}`),
    });

    expect(monitor.current()).toBeNull();

    // 1. Initial ok probe
    const first = await monitor.refresh({ notifyOnChange: true });
    expect(first.status).toBe("ok");
    expect(first.active_group).toBe("Gemini Models");
    expect(first.weekly_remaining_pct).toBe(64);
    expect(updated).toEqual(["ok:Gemini Models:64"]);

    // Model switch dynamically re-projects cached groups without re-probing
    currentModel = "claude-opus-5-5-high";
    expect(monitor.current()?.active_group).toBe("Claude and GPT models");
    expect(monitor.current()?.weekly_remaining_pct).toBe(100);
    currentModel = "gemini-4-neon-high";

    // 2. Transient timeout 10 minutes later retains cached ok snapshot
    clock += 10 * 60_000;
    nextOut = { status: null, stdout: "", stderr: "", timedOut: true };
    const retained = await monitor.refresh({ notifyOnChange: true });
    expect(retained.status).toBe("ok");
    expect(retained.weekly_remaining_pct).toBe(64);
    expect(updated).toHaveLength(1);

    // 3. Past 30-minute stale window, unavailable replaces stale cache
    clock += AGY_QUOTA_STALE_CACHE_MAX_AGE_MS + 1_000;
    const expired = await monitor.refresh({ notifyOnChange: true });
    expect(expired.status).toBe("unavailable");
    expect(expired.groups).toEqual([]);
    expect(updated).toEqual(["ok:Gemini Models:64", "unavailable:null:null"]);

    // 4. Recover to ok, then immediate needs_login overrides even within 1 minute
    clock += 60_000;
    nextOut = { status: 0, stdout: REAL_AGY_USAGE_JSON, stderr: "" };
    await monitor.refresh({ notifyOnChange: true });
    expect(monitor.current()?.status).toBe("ok");

    clock += 60_000;
    nextOut = { status: 1, stdout: "", stderr: "Please log in via agy acp --login" };
    const loggedOut = await monitor.refresh({ notifyOnChange: true });
    expect(loggedOut.status).toBe("needs_login");
    expect(monitor.current()?.status).toBe("needs_login");
  });

  test("enforces single-flight lock, 30s post-turn debounce, and unthrottled post-login refresh", async () => {
    let clock = FIXED_NOW_MS;
    let calls = 0;
    let releaseProbe: (() => void) | null = null;
    let fraction = 0.64;
    let updateCount = 0;

    const monitor = createAgyQuotaMonitor({
      binary: "agy",
      getModel: () => "gemini-4-neon-high",
      now: () => clock,
      turnDebounceMs: AGY_QUOTA_TURN_DEBOUNCE_MS,
      onUpdated: () => { updateCount += 1; },
      run: async (_bin, args) => {
        expect(args).toEqual(["usage", "--json"]);
        calls += 1;
        if (releaseProbe === null && calls === 1) {
          await new Promise<void>((r) => { releaseProbe = r; });
        }
        return {
          status: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [{
                  name: "Gemini Models",
                  buckets: [
                    { id: "gemini-weekly", window: "weekly", remaining_fraction: fraction, reset_time: "2026-12-12T21:58:10Z" },
                    { id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-08T14:58:10Z" },
                  ],
                }],
              },
            },
          }),
          stderr: "",
        };
      },
    });

    // Single-flight: 4 concurrent refresh calls invoke subprocess only once
    const p1 = monitor.refresh({ notifyOnChange: true });
    const p2 = monitor.refresh({ notifyOnChange: true });
    const p3 = monitor.refresh({ notifyOnChange: true });
    const p4 = monitor.refreshAfterTurn();
    expect(calls).toBe(1);
    releaseProbe!();
    const results = await Promise.all([p1, p2, p3, p4]);
    expect(results.every((r) => r?.weekly_remaining_pct === 64)).toBe(true);
    expect(updateCount).toBe(1);

    // Within 30s debounce window: refreshAfterTurn does NOT spawn subprocess
    clock += 15_000;
    fraction = 0.55;
    await monitor.refreshAfterTurn();
    expect(calls).toBe(1);
    expect(monitor.current()?.weekly_remaining_pct).toBe(64);

    // Past 30s debounce window: refreshAfterTurn runs fresh probe and fires onUpdated
    clock += 20_000;
    await monitor.refreshAfterTurn();
    expect(calls).toBe(2);
    expect(monitor.current()?.weekly_remaining_pct).toBe(55);
    expect(updateCount).toBe(2);

    // Immediately after (within 1s): refreshAfterLogin bypasses 30s debounce and notifies
    clock += 1_000;
    fraction = 0.98;
    await monitor.refreshAfterLogin();
    expect(calls).toBe(3);
    expect(monitor.current()?.weekly_remaining_pct).toBe(98);
    expect(updateCount).toBe(3);
  });

  test("probeAgyQuota clamps timeout to <= 10s and swallows runner exceptions", async () => {
    let seenTimeout = 0;
    const snap = await probeAgyQuota({
      binary: "agy",
      timeoutMs: 60_000,
      now: () => FIXED_NOW_MS,
      run: async (_bin, _args, timeoutMs) => {
        seenTimeout = timeoutMs;
        throw new Error("spawn EACCES");
      },
    });
    expect(seenTimeout).toBe(10_000);
    expect(snap.status).toBe("unavailable");
  });

  test("cli.ts wires agyQuotaMonitor into agyCatalogSnapshotFields, turn completion, and agy login submit", () => {
    const cli = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");
    expect(cli).toContain("createAgyQuotaMonitor");
    expect(cli).toContain("out.agy_quota = quota");
    expect(cli).toContain("agyQuotaMonitor?.refreshAfterTurn()");
    expect(cli).toContain("agyQuotaMonitor?.refreshAfterLogin()");
  });

  test("cli.ts declares all agyQuotaMonitor callback bindings before monitor creation and starts monitor only after reportStatus (no startup TDZ)", () => {
    const cli = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");
    const pos = (pattern: RegExp, label: string): number => {
      const m = pattern.exec(cli);
      expect(m, `missing declaration/call: ${label}`).not.toBeNull();
      return m!.index;
    };

    const runtimeDecl = pos(/\bconst RUNTIME\s*=/, "const RUNTIME");
    const modelDecl = pos(/\blet MODEL\s*=/, "let MODEL");
    const lastReportedDecl = pos(/\blet lastReportedStatus\b/, "let lastReportedStatus");
    const agyEffectiveModelDecl = pos(/\blet agyEffectiveModel\s*:/, "let agyEffectiveModel");
    const agyModelSourceDecl = pos(/\blet agyModelSource\s*:/, "let agyModelSource");
    const initialReadyDecl = pos(/\blet agyQuotaInitialReportReady\s*=/, "let agyQuotaInitialReportReady");
    const pendingPushDecl = pos(/\blet agyQuotaPendingInitialPush\s*=/, "let agyQuotaPendingInitialPush");
    const monitorDecl = pos(/\bconst agyQuotaMonitor\s*=/, "const agyQuotaMonitor");
    const reportStatusDecl = pos(/\bconst reportStatus\s*=\s*async\b/, "const reportStatus");
    const monitorStartCall = pos(/^agyQuotaMonitor\?\.start\(\);$/m, "top-level agyQuotaMonitor?.start()");
    const initialReadyFlip = pos(/\bagyQuotaInitialReportReady\s*=\s*true;/, "agyQuotaInitialReportReady = true");

    // Every binding read by getModel() / onUpdated() is declared before agyQuotaMonitor creation.
    expect(runtimeDecl).toBeLessThan(monitorDecl);
    expect(modelDecl).toBeLessThan(monitorDecl);
    expect(lastReportedDecl).toBeLessThan(monitorDecl);
    expect(agyEffectiveModelDecl).toBeLessThan(monitorDecl);
    expect(agyModelSourceDecl).toBeLessThan(monitorDecl);
    expect(initialReadyDecl).toBeLessThan(monitorDecl);
    expect(pendingPushDecl).toBeLessThan(monitorDecl);

    // The monitor IIFE itself must NOT synchronously call `.start()` before `reportStatus` is initialized.
    const monitorEnd = cli.indexOf(": null;", monitorDecl);
    expect(monitorEnd).toBeGreaterThan(monitorDecl);
    const monitorBlock = cli.slice(monitorDecl, monitorEnd + 7);
    expect(monitorBlock).not.toContain(".start()");

    // Top-level `.start()` runs right after `reportStatus` completes its initializer and before initial report finishes.
    expect(reportStatusDecl).toBeLessThan(monitorStartCall);
    expect(monitorStartCall).toBeLessThan(initialReadyFlip);
  });

  test("monitor.start() startup probe succeeds without TDZ fallback to unavailable and respects initial report handshake", async () => {
    let agyEffectiveModel: string | undefined;
    const MODEL = "claude-opus-5-5-high";
    let agyQuotaInitialReportReady = false;
    let agyQuotaPendingInitialPush = false;
    let reportCalls = 0;
    let probeCalls = 0;
    let firstUpdateResolve: (() => void) | null = null;
    const firstUpdateDone = new Promise<void>((r) => { firstUpdateResolve = r; });

    const monitor = createAgyQuotaMonitor({
      binary: "agy",
      intervalMs: 300_000,
      now: () => FIXED_NOW_MS,
      getModel: () => agyEffectiveModel || MODEL || undefined,
      onUpdated: () => {
        if (agyQuotaInitialReportReady) {
          reportCalls += 1;
        } else {
          agyQuotaPendingInitialPush = true;
        }
        firstUpdateResolve?.();
        firstUpdateResolve = null;
      },
      run: async (_bin, args) => {
        expect(args).toEqual(["usage", "--json"]);
        probeCalls += 1;
        return { status: 0, stdout: REAL_AGY_USAGE_JSON, stderr: "" };
      },
    });

    try {
      monitor.start();
      await firstUpdateDone;

      // Startup probe must resolve to "ok" (never degraded to "unavailable" via TDZ ReferenceError).
      expect(probeCalls).toBe(1);
      const initial = monitor.current();
      expect(initial).not.toBeNull();
      expect(initial!.status).toBe("ok");
      expect(initial!.active_group).toBe("Claude and GPT models");
      expect(initial!.weekly_remaining_pct).toBe(100);
      expect(initial!.weekly_reset_at).toBeNull();
      // Callback happened before initial report_status finished: queued, not fired prematurely.
      expect(agyQuotaPendingInitialPush).toBe(true);
      expect(reportCalls).toBe(0);

      // Once effective model switches to Gemini, current() dynamically re-projects from cached groups.
      agyEffectiveModel = "gemini-4-neon-high";
      const switched = monitor.current()!;
      expect(switched.active_group).toBe("Gemini Models");
      expect(switched.weekly_remaining_pct).toBe(64);
      expect(switched.five_hour_remaining_pct).toBe(90);

      // After initial report completes, subsequent quota refreshes push immediately via reportStatus.
      agyQuotaInitialReportReady = true;
      agyQuotaPendingInitialPush = false;
      await monitor.refreshAfterLogin();
      expect(probeCalls).toBe(2);
      expect(reportCalls).toBe(1);
    } finally {
      monitor.stop();
    }
  });
});
