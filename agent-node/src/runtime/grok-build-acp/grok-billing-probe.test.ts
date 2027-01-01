// #6182 PR 2 — Unit & fake-ACP child E2E tests for standalone & throttled `_x.ai/billing` probing.

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGrokBillingProber, probeGrokBillingStandalone } from "./grok-billing-probe";
import type { GrokQuotaSnapshot } from "./grok-usage-quota";

function writeFakeBillingAcp(dir: string, mode: "ok" | "unauth" | "unsupported" | "bad_json" | "timeout" | "exit0" | "unknown"): string {
  const scriptPath = join(dir, `fake-grok-${mode}.cjs`);
  const script = `#!/usr/bin/env node
const readline = require("node:readline");
// Verify standalone prober uses the real Grok ACP stdio subcommand ("agent", "stdio").
if (process.argv[2] !== "agent" || process.argv[3] !== "stdio") {
  process.stderr.write("unexpected argv: " + JSON.stringify(process.argv.slice(2)) + "\\n");
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (msg.method === "_x.ai/billing") {
    const mode = ${JSON.stringify(mode)};
    if (mode === "timeout") return;
    if (mode === "exit0" || mode === "unknown") {
      const result = mode === "exit0" ? { message: "You are not authenticated.", used_percent: 0 }
        : { status: "unknown", remaining_pct: 0 };
      return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n", () => process.exit(0));
    }
    if (mode === "ok") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { used_percent: 30, reset_at: "2026-12-20T00:00:00Z" }
      }) + "\\n");
    } else if (mode === "unauth") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "Authentication required" }
      }) + "\\n");
    } else if (mode === "unsupported") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not found" }
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    }
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function fakeQuota(remainingPct: number): GrokQuotaSnapshot {
  return {
    status: remainingPct <= 0 ? "exhausted" : "ok",
    observed_at: "2026-12-13T15:00:00.000Z",
    source: "acp_billing",
    balance_exhausted: remainingPct <= 0,
    remaining_pct: remainingPct,
    used_pct: 100 - remainingPct,
    resets_at: "2026-12-20T00:00:00.000Z",
    remaining_usd: null,
    limit_usd: null,
    detail_code: null,
  };
}

describe("#6182 grok-billing-probe: standalone ACP probe & throttled coordinator", () => {
  test("probeGrokBillingStandalone returns parsed quota on ok and degrades cleanly to null on -32000/-32601/empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grok-billing-probe-"));
    try {
      const ok = await probeGrokBillingStandalone({
        binary: writeFakeBillingAcp(dir, "ok"),
        cwd: dir,
        timeoutMs: 5_000,
      });
      expect(ok?.source).toBe("acp_billing");
      expect(ok?.remaining_pct).toBe(70);
      expect(ok?.used_pct).toBe(30);
      expect(ok?.resets_at).toBe("2026-12-20T00:00:00.000Z");

      const unauth = await probeGrokBillingStandalone({
        binary: writeFakeBillingAcp(dir, "unauth"),
        cwd: dir,
        timeoutMs: 5_000,
      });
      expect(unauth).toBeNull();

      const unsupported = await probeGrokBillingStandalone({
        binary: writeFakeBillingAcp(dir, "unsupported"),
        cwd: dir,
        timeoutMs: 5_000,
      });
      expect(unsupported).toBeNull();

      const empty = await probeGrokBillingStandalone({
        binary: writeFakeBillingAcp(dir, "bad_json"),
        cwd: dir,
        timeoutMs: 5_000,
      });
      expect(empty).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createGrokBillingProber gates on login state, enforces throttle & anti-reentrancy, supports force & markProbed", async () => {
    let clock = 1_000_000;
    let loggedIn = false;
    let calls = 0;
    const delivered: GrokQuotaSnapshot[] = [];

    const prober = createGrokBillingProber({
      minIntervalMs: 30_000,
      now: () => clock,
      shouldProbe: () => loggedIn,
      probe: async () => {
        calls += 1;
        return fakeQuota(100 - calls * 10);
      },
      onQuota: (q) => delivered.push(q),
    });

    // Not logged in -> skipped, zero probes
    expect(prober.canProbePostTurn()).toBe(false);
    expect(await prober.probeIfDue()).toBeNull();
    expect(calls).toBe(0);

    // Logged in -> first probe succeeds
    loggedIn = true;
    expect(prober.canProbePostTurn()).toBe(true);
    const first = await prober.probeIfDue();
    expect(first?.remaining_pct).toBe(90);
    expect(calls).toBe(1);
    expect(delivered).toHaveLength(1);

    // Within 30s throttle -> skipped
    clock += 10_000;
    expect(prober.canProbePostTurn()).toBe(false);
    expect(await prober.probeIfDue()).toBeNull();
    expect(calls).toBe(1);

    // Forced probe (e.g. Device Code login success) bypasses throttle
    const forced = await prober.probeIfDue({ force: true });
    expect(forced?.remaining_pct).toBe(80);
    expect(calls).toBe(2);

    // markProbed resets throttle window after an in-band post-turn probe
    clock += 40_000;
    expect(prober.canProbePostTurn()).toBe(true);
    prober.markProbed();
    expect(prober.canProbePostTurn()).toBe(false);
    expect(await prober.probeIfDue()).toBeNull();
    expect(calls).toBe(2);

    // Past throttle window -> probes again
    clock += 31_000;
    expect(prober.canProbePostTurn()).toBe(true);
    const third = await prober.probeIfDue();
    expect(third?.remaining_pct).toBe(70);
    expect(calls).toBe(3);

    // After close() -> stops probing
    prober.close();
    clock += 60_000;
    expect(prober.canProbePostTurn()).toBe(false);
    expect(await prober.probeIfDue({ force: true })).toBeNull();
    expect(calls).toBe(3);
  });

  test("createGrokBillingProber coalesces concurrent non-forced calls and serializes forced calls", async () => {
    let calls = 0;
    let releaseFirst!: (v: GrokQuotaSnapshot | null) => void;
    const prober = createGrokBillingProber({
      minIntervalMs: 30_000,
      probe: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<GrokQuotaSnapshot | null>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve(fakeQuota(55));
      },
    });

    const p1 = prober.probeIfDue();
    const p2 = prober.probeIfDue();
    const pForced = prober.probeIfDue({ force: true });
    expect(calls).toBe(1);
    expect(prober.canProbePostTurn()).toBe(false);

    releaseFirst(fakeQuota(88));
    const [r1, r2, rForced] = await Promise.all([p1, p2, pForced]);
    expect(r1?.remaining_pct).toBe(88);
    expect(r2?.remaining_pct).toBe(88);
    expect(rForced?.remaining_pct).toBe(55);
    expect(calls).toBe(2);
  });
});

test("#61 timeout, unauthenticated exit 0 and unknown billing never synthesize quota", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "billing-unknown-"));
  try {
    for (const mode of ["timeout", "exit0", "unknown"] as const) {
      expect(await probeGrokBillingStandalone({ cwd, binary: writeFakeBillingAcp(cwd, mode), timeoutMs: 1000 })).toBeNull();
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("#61 a late probe and a queued force cannot publish into the next generation", async () => {
  let gen = 1, calls = 0;
  let finish!: (q: GrokQuotaSnapshot) => void;
  const seen: unknown[] = [];
  const prober = createGrokBillingProber({
    generation: () => gen,
    probe: async () => ++calls === 1 ? new Promise<GrokQuotaSnapshot>(resolve => { finish = resolve; }) : fakeQuota(70),
    onQuota: q => seen.push(q.remaining_pct),
  });
  const old = prober.probeIfDue();
  const waiting = prober.probeIfDue({ force: true });
  gen++;
  expect(prober.canProbePostTurn()).toBe(true);
  expect((await prober.probeIfDue())?.remaining_pct).toBe(70);
  finish(fakeQuota(10));
  expect(await old).toBeNull();
  expect(await waiting).toBeNull();
  expect(seen).toEqual([70]);
  expect(calls).toBe(2);
});
