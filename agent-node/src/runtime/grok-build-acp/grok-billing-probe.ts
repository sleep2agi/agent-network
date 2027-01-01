// #6182 — Lightweight standalone & throttled `_x.ai/billing` prober for `grok-build-acp` nodes.
//
// Responsibilities:
//   1. `probeGrokBillingStandalone`: spawns a short-lived `grok agent stdio` child pinned to THIS
//      node's isolated `GROK_HOME` / `HOME`, sends `initialize` + `_x.ai/billing`, parses the
//      quota snapshot via `probeGrokAcpBilling`, and ALWAYS closes the child cleanly in `finally`
//      (zero orphan children, zero blocking of heartbeats/SSE, never throws).
//   2. `createGrokBillingProber`: single-flight (anti-reentrancy), throttled coordinator for
//      startup, Device Code login completion (`force: true`), and post-turn billing probes.
//      Skips probing whenever `shouldProbe()` is false (e.g. `needs_login` / `expired`) and
//      honestly degrades to `null` on `-32000` / `-32601` / timeout without ever fabricating `0%`.

import { GrokAcpClient } from "./client.js";
import { parseGrokQuotaPayload, type GrokQuotaSnapshot } from "./grok-usage-quota.js";

export const DEFAULT_GROK_BILLING_PROBE_INTERVAL_MS = 30_000;
export const DEFAULT_GROK_BILLING_STANDALONE_TIMEOUT_MS = 10_000;

export interface ProbeGrokBillingStandaloneOptions {
  binary?: string;
  argv?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  nodeDir?: string;
  timeoutMs?: number;
}

/**
 * Best-effort standalone `_x.ai/billing` probe over a short-lived `grok agent stdio` process.
 * Unauthenticated (`-32000`), unsupported (`-32601`), spawn failure, or timeout silently
 * return `null`; never throws and never leaks child processes.
 */
export async function probeGrokBillingStandalone(
  opts: ProbeGrokBillingStandaloneOptions,
): Promise<GrokQuotaSnapshot | null> {
  const timeoutMs = Math.max(1_000, Math.min(30_000, Math.floor(opts.timeoutMs ?? DEFAULT_GROK_BILLING_STANDALONE_TIMEOUT_MS)));
  const rpcTimeoutMs = Math.min(5_000, timeoutMs);
  const client = new GrokAcpClient("grok");
  try {
    client.start({
      binary: opts.binary ?? "grok",
      argv: opts.argv,
      cwd: opts.cwd,
      env: opts.env,
      nodeDir: opts.nodeDir,
    });
    await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "anet-billing-probe", version: "1.0.0" },
      },
      rpcTimeoutMs,
    );
    const result = await client.request<Record<string, unknown>>("_x.ai/billing", {}, rpcTimeoutMs);
    if (!result || result.authenticated === false || result.error || result.ok === false
      || /unauthenticated|not authenticated|authentication required|needs_login|unknown/i.test(
        String(result.message ?? "") + " " + String(result.status ?? ""))) return null;
    return parseGrokQuotaPayload(result, "acp_billing");
  } catch {
    return null;
  } finally {
    await client.close().catch(() => {});
  }
}

export interface GrokBillingProberOptions {
  probe: () => Promise<GrokQuotaSnapshot | null>;
  /** Returns true when probing is eligible (e.g. login state is not `needs_login` / `expired`). */
  shouldProbe?: () => boolean;
  generation?: () => number;
  /** Minimum interval between routine (non-forced) probes in ms (default 30s). */
  minIntervalMs?: number;
  now?: () => number;
  onQuota?: (quota: GrokQuotaSnapshot) => void;
}

export interface GrokBillingProber {
  /** Trigger a standalone probe if eligible and due (or `force: true` after login switch). */
  probeIfDue(opts?: { force?: boolean }): Promise<GrokQuotaSnapshot | null>;
  /** True when an in-band post-turn probe on an active ACP client is eligible and not throttled. */
  canProbePostTurn(): boolean;
  /** Record that an in-band post-turn probe just ran so standalone probes respect the throttle window. */
  markProbed(at?: number): void;
  /** Stop future probes cleanly on shutdown. */
  close(): void;
}

export function createGrokBillingProber(opts: GrokBillingProberOptions): GrokBillingProber {
  const minIntervalMs = Math.max(0, Math.floor(opts.minIntervalMs ?? DEFAULT_GROK_BILLING_PROBE_INTERVAL_MS));
  const now = opts.now ?? (() => Date.now());
  const shouldProbe = opts.shouldProbe ?? (() => true);

  let closed = false;
  const generation = opts.generation ?? (() => 0);
  let owner = generation();
  let lastAttemptAt: number | null = null;
  let inFlight: Promise<GrokQuotaSnapshot | null> | null = null;

  const isEligible = (): boolean => {
    if (closed) return false;
    try {
      const eligible = shouldProbe();
      if (owner !== generation()) {
        owner = generation();
        lastAttemptAt = null;
        inFlight = null;
      }
      return eligible;
    } catch {
      return false;
    }
  };

  const runOnce = (): Promise<GrokQuotaSnapshot | null> => {
    const started = owner;
    lastAttemptAt = now();
    let p: Promise<GrokQuotaSnapshot | null> | null = null;
    p = (async () => {
      try {
        const quota = await opts.probe();
        if (closed || !quota || !isEligible() || started !== generation()) return null;
        try {
          opts.onQuota?.(quota);
        } catch {
          /* observer error must never break prober */
        }
        return quota;
      } catch {
        return null;
      } finally {
        if (inFlight === p) inFlight = null;
      }
    })();
    inFlight = p;
    return p;
  };

  return {
    async probeIfDue(callOpts?: { force?: boolean }): Promise<GrokQuotaSnapshot | null> {
      const force = callOpts?.force === true;
      if (!isEligible()) return null;
      if (inFlight) {
        if (!force) return inFlight;
        // A forced post-login probe waits for any stale in-flight probe to finish, then runs fresh.
        const requested = owner;
        await inFlight.catch(() => null);
        if (!isEligible() || requested !== generation()) return null;
        if (inFlight) return inFlight;
        return runOnce();
      }
      if (!force && lastAttemptAt !== null && now() - lastAttemptAt < minIntervalMs) {
        return null;
      }
      return runOnce();
    },

    canProbePostTurn(): boolean {
      if (!isEligible() || inFlight !== null) return false;
      return lastAttemptAt === null || now() - lastAttemptAt >= minIntervalMs;
    },

    markProbed(at?: number): void {
      if (closed) return;
      lastAttemptAt = at ?? now();
    },

    close(): void {
      closed = true;
    },
  };
}
