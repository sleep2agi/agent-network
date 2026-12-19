// #5986 — Low-CPU, sub-second-to-few-second SSE self-healing after network loss,
// Wi-Fi switching, or laptop lid-close sleep/wake.
//
// Design invariants:
//   1. Per-attempt AbortController with 15s connect timeout and a single-shot
//      90s (3 × Hub's 30s `: keepalive\n\n`) read idle watchdog reset on every
//      chunk — zero polling, microsecond reset cost.
//   2. Single low-frequency unref()'d monitor timer (default 15s) performing
//      two O(interfaces) in-memory checks (no child processes, no network I/O):
//      (a) wall-clock jump (`elapsed > interval + 15s`) => sleep/wake detected:
//          actively tear down any stale SSE stream and interrupt backoff sleep.
//      (b) non-loopback routable IPv4/IPv6 interface fingerprint change =>
//          offline->online or IP switch interrupts backoff immediately; full IP
//          replacement (zero address overlap) or total loss tears down the dead
//          stream without waiting 90s.
//   3. Offline silent wait: when no valid non-loopback interface exists (and the
//      Hub URL is not loopback, and no recent heartbeat succeeded), skip futile
//      `fetch()` calls and wait silently at low frequency until network recovery
//      or a successful heartbeat wakes the supervisor.
//   4. Heartbeat reverse-trigger: when `reportStatus` succeeds while SSE is
//      disconnected and sleeping in backoff (and not superseded by another copy),
//      immediately wake SSE reconnect with small anti-storm jitter.

import { networkInterfaces as defaultNetworkInterfaces } from "node:os";
import {
  createSupervisorWakeController,
  type SupervisorWakeController,
} from "./supervise-child";

export const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_SSE_READ_IDLE_TIMEOUT_MS = 90_000;
export const SSE_READ_IDLE_TIMEOUT_ENV = "ANET_SSE_READ_IDLE_TIMEOUT_MS";
export const MIN_SSE_READ_IDLE_TIMEOUT_MS = 5_000;
export const MAX_SSE_READ_IDLE_TIMEOUT_MS = 24 * 60 * 60_000;
export const MIN_ADAPTIVE_SSE_READ_IDLE_TIMEOUT_MS = 15_000;
export const ADAPTIVE_SSE_KEEPALIVE_MULTIPLIER = 3;
export const DEFAULT_SSE_MONITOR_INTERVAL_MS = 15_000;
export const DEFAULT_SLEEP_JUMP_THRESHOLD_MS = 15_000;
export const DEFAULT_SSE_WAKE_JITTER_MS = 3_000;
export const DEFAULT_SSE_OFFLINE_FALLBACK_WAIT_MS = 5 * 60_000;
export const DEFAULT_HEARTBEAT_NETWORK_GRACE_MS = 30_000;

/**
 * Parse `ANET_SSE_READ_IDLE_TIMEOUT_MS` into a safe positive timeout (ms).
 * Returns `undefined` when unset or invalid (non-numeric, <= 0, < 5s, or > 24h
 * to avoid 32-bit `setTimeout` overflow and hot reconnect loops).
 */
export function parseSseReadIdleTimeoutEnv(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (
    !Number.isFinite(parsed)
    || parsed < MIN_SSE_READ_IDLE_TIMEOUT_MS
    || parsed > MAX_SSE_READ_IDLE_TIMEOUT_MS
  ) {
    return undefined;
  }
  return Math.round(parsed);
}

/**
 * Derive an adaptive read-idle watchdog timeout from the Hub's `connected`
 * frame `keepalive_ms` (`3 × keepalive_ms`, clamped to `[15s, 24h]`).
 * Falls back cleanly to `fallbackMs` (default 90s) for older Hubs that omit
 * `keepalive_ms` or send a non-positive/non-finite value.
 */
export function resolveAdaptiveReadIdleTimeoutMs(
  keepaliveMs: unknown,
  fallbackMs: number = DEFAULT_SSE_READ_IDLE_TIMEOUT_MS,
): number {
  if (typeof keepaliveMs !== "number" || !Number.isFinite(keepaliveMs) || keepaliveMs <= 0) {
    return fallbackMs;
  }
  const scaled = Math.round(keepaliveMs * ADAPTIVE_SSE_KEEPALIVE_MULTIPLIER);
  return Math.min(MAX_SSE_READ_IDLE_TIMEOUT_MS, Math.max(MIN_ADAPTIVE_SSE_READ_IDLE_TIMEOUT_MS, scaled));
}

export type SseWatchdogReason =
  | "connect_timeout"
  | "read_idle_timeout"
  | "wall_clock_jump"
  | "network_lost"
  | "network_switched"
  | "shutdown";

export class SseWatchdogError extends Error {
  readonly reason: SseWatchdogReason;

  constructor(reason: SseWatchdogReason, message: string) {
    super(message);
    this.name = "SseWatchdogError";
    this.reason = reason;
  }
}

export type TimerHandle = unknown;
export type SetTimeoutLike = (fn: () => void, ms: number) => TimerHandle;
export type ClearTimeoutLike = (handle: TimerHandle) => void;
export type SetIntervalLike = (fn: () => void, ms: number) => TimerHandle;
export type ClearIntervalLike = (handle: TimerHandle) => void;

const defaultSetTimeout: SetTimeoutLike = (fn, ms) => setTimeout(fn, ms);
const defaultClearTimeout: ClearTimeoutLike = (h) =>
  clearTimeout(h as ReturnType<typeof setTimeout>);
const defaultSetInterval: SetIntervalLike = (fn, ms) => setInterval(fn, ms);
const defaultClearInterval: ClearIntervalLike = (h) =>
  clearInterval(h as ReturnType<typeof setInterval>);

export interface NetworkInterfaceEntry {
  address?: string;
  family?: string | number;
  internal?: boolean;
}

export type NetworkInterfacesMap = Record<string, NetworkInterfaceEntry[] | undefined>;

export interface NetworkSnapshot {
  /** Deterministic sorted fingerprint of valid non-loopback routable addresses ("" when offline). */
  fingerprint: string;
  /** Sorted unique `family:address` entries for overlap comparison across transitions. */
  addresses: string[];
  /** True when at least one valid non-loopback routable IPv4/IPv6 address exists. */
  online: boolean;
}

/**
 * True when `hubUrl` targets the local loopback interface (`localhost`, `127.x`,
 * `[::1]`, `0.0.0.0`). In that case having zero external NICs must NOT skip SSE
 * `fetch()` calls.
 */
export function isLoopbackHubUrl(hubUrl: string): boolean {
  try {
    const parsed = new URL(hubUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost"
      || host === "::1"
      || host === "[::1]"
      || host === "0.0.0.0"
      || host.startsWith("127.")
    );
  } catch {
    return false;
  }
}

function normalizeFamily(family: string | number | undefined, address: string): "IPv4" | "IPv6" {
  if (family === "IPv4" || family === 4) return "IPv4";
  if (family === "IPv6" || family === 6) return "IPv6";
  return address.includes(":") ? "IPv6" : "IPv4";
}

function isNonRoutableAddress(family: "IPv4" | "IPv6", rawAddress: string): boolean {
  const addr = rawAddress.split("%")[0].trim().toLowerCase();
  if (!addr) return true;
  if (family === "IPv4") {
    return addr === "0.0.0.0" || addr.startsWith("127.") || addr.startsWith("169.254.");
  }
  // IPv6: unspecified (::), loopback (::1), IPv4-mapped loopback/link-local,
  // and link-local fe80::/10 (always present on macOS awdl0/llw0 even offline).
  if (addr === "::" || addr === "::1") return true;
  if (addr.startsWith("::ffff:")) {
    const v4 = addr.slice(7);
    return v4 === "0.0.0.0" || v4.startsWith("127.") || v4.startsWith("169.254.");
  }
  return /^fe[89ab][0-9a-f]:/.test(addr);
}

/**
 * Compute a deterministic fingerprint of active, non-loopback, non-link-local
 * IPv4/IPv6 interface addresses. Single in-memory pass over `os.networkInterfaces()`.
 */
export function computeNetworkSnapshot(interfaces: NetworkInterfacesMap): NetworkSnapshot {
  const entries = new Set<string>();
  const addresses = new Set<string>();

  for (const [ifaceName, list] of Object.entries(interfaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (!info || info.internal || !info.address) continue;
      const addr = info.address.split("%")[0].trim();
      if (!addr) continue;
      const family = normalizeFamily(info.family, addr);
      if (isNonRoutableAddress(family, addr)) continue;
      entries.add(`${ifaceName}:${family}:${addr}`);
      addresses.add(`${family}:${addr}`);
    }
  }

  const sortedEntries = [...entries].sort();
  const sortedAddresses = [...addresses].sort();
  return {
    fingerprint: sortedEntries.join(","),
    addresses: sortedAddresses,
    online: sortedAddresses.length > 0,
  };
}

/** True when at least one valid address survived across an interface transition. */
export function hasAddressOverlap(prev: readonly string[], next: readonly string[]): boolean {
  if (prev.length === 0 || next.length === 0) return false;
  const set = new Set(prev);
  for (const addr of next) {
    if (set.has(addr)) return true;
  }
  return false;
}

export interface WatchedSseAttempt {
  /** Fresh AbortSignal dedicated to this `fetch(sseUrl)` attempt. */
  readonly signal: AbortSignal;
  /** Execute the SSE `fetch()` guarded by the connect timeout and external aborts. */
  fetchWithTimeout<T>(doFetch: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /**
   * Read the next chunk from the SSE stream reader while maintaining a single-shot
   * keepalive/idle watchdog timer reset on every received chunk (including
   * `: keepalive\n\n` comment frames).
   */
  readChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ReadableStreamReadResult<Uint8Array>>;
  /**
   * Update this attempt's read-idle watchdog timeout (e.g. after receiving Hub's
   * `connected.keepalive_ms`). Immediately re-arms the single-shot timer if active.
   */
  updateReadIdleTimeout(timeoutMs: number): void;
  /** Current effective read-idle timeout (ms) for this attempt. */
  getReadIdleTimeoutMs(): number;
  /** Abort this attempt immediately (tears down hung connect or half-open reader). */
  abort(reason: SseWatchdogReason, detail?: string): void;
  /** Clear all timers and detach this attempt from the controller. Always call in `finally`. */
  dispose(): void;
}

export type MonitorTickResult =
  | { kind: "noop" }
  | { kind: "wall_clock_jump"; elapsedMs: number; online: boolean }
  | { kind: "network_restored" }
  | { kind: "network_lost" }
  | { kind: "network_changed"; overlap: boolean };

export interface SseSelfHealOpts {
  hubUrl: string;
  connectTimeoutMs?: number;
  /** Explicit numeric override (locks read-idle timeout; Hub `keepalive_ms` will not override). */
  readIdleTimeoutMs?: number;
  /**
   * Raw value of `ANET_SSE_READ_IDLE_TIMEOUT_MS` (parsed with validation).
   * When valid, locks the read-idle timeout and takes precedence over Hub
   * `connected.keepalive_ms`. Invalid non-empty values log a warning and fall back.
   */
  readIdleTimeoutEnv?: string;
  monitorIntervalMs?: number;
  sleepJumpThresholdMs?: number;
  offlineFallbackWaitMs?: number;
  wakeJitterMs?: number;
  heartbeatNetworkGraceMs?: number;
  /** Return true when `#507` superseded backoff is active (external wakes must not flap). */
  isSuperseded?: () => boolean;
  networkInterfaces?: () => NetworkInterfacesMap;
  now?: () => number;
  setTimeoutFn?: SetTimeoutLike;
  clearTimeoutFn?: ClearTimeoutLike;
  setIntervalFn?: SetIntervalLike;
  clearIntervalFn?: ClearIntervalLike;
  log?: (msg: string) => void;
  debug?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface SseConnectedInfo {
  /** Hub-advertised SSE keepalive cadence in ms (from `connected` frame), if present. */
  keepaliveMs?: unknown;
}

export interface SseSelfHealController {
  readonly wakeController: SupervisorWakeController;
  readonly wakeJitterMs: number;
  readonly offlineFallbackWaitMs: number;
  readonly isLoopbackHub: boolean;
  /** Mark the SSE supervisor loop as started and start the unref()'d low-frequency monitor. */
  startMonitor(): void;
  /** Stop the monitor timer, abort any active SSE attempt, and mark shutdown. */
  stop(): void;
  /** True when `stop()` has been called. */
  isStopped(): boolean;
  /** Record whether `superviseChild` is currently sleeping between reconnect attempts. */
  setSleeping(sleeping: boolean): void;
  /**
   * Mark the current SSE attempt as connected (called on the SSE `connected` frame).
   * If `info.keepaliveMs` is present and no explicit env/option override locked the
   * watchdog, adapts the active stream's read-idle timeout to `3 × keepaliveMs`.
   */
  markConnected(info?: SseConnectedInfo): void;
  /** True when an SSE attempt has received `connected` and has not ended yet. */
  isConnected(): boolean;
  /** Report on existing heartbeats only, after two uninterrupted minutes without a task stream. */
  shouldReportRetry(): boolean;
  /** Effective read-idle watchdog timeout (ms) for the active attempt (or configured base). */
  getEffectiveReadIdleTimeoutMs(): number;
  /** Create a fresh AbortController + connect/read watchdog scoped to one `runOnce` attempt. */
  beginAttempt(): WatchedSseAttempt;
  /**
   * True when no valid non-loopback network interface exists (for non-loopback Hubs,
   * and no recent heartbeat succeeded). Callers skip `fetch()` and sleep silently.
   */
  shouldSkipFetchForOffline(): boolean;
  /**
   * Heartbeat reverse-trigger: call when `reportStatus` succeeds (excluding `"offline"`).
   * Wakes SSE immediately if SSE has started, is not connected, is sleeping in backoff,
   * and is not superseded. Returns true if a wake was triggered.
   */
  onHeartbeatSuccess(): boolean;
  /** Run one monitor check tick synchronously (used by the interval timer and unit tests). */
  runMonitorTick(): MonitorTickResult;
}

function defaultAbortMessage(reason: SseWatchdogReason, timeoutMs?: number): string {
  switch (reason) {
    case "connect_timeout":
      return `SSE connect timeout (${timeoutMs ?? DEFAULT_SSE_CONNECT_TIMEOUT_MS}ms)`;
    case "read_idle_timeout":
      return `SSE keepalive/read idle timeout (${timeoutMs ?? DEFAULT_SSE_READ_IDLE_TIMEOUT_MS}ms without data); tearing down half-open stream`;
    case "wall_clock_jump":
      return "SSE aborted after system sleep/wake clock jump; reconnecting";
    case "network_lost":
      return "SSE aborted after all non-loopback network interfaces went down";
    case "network_switched":
      return "SSE aborted after host IP switched with no address overlap; reconnecting";
    case "shutdown":
      return "SSE aborted on shutdown";
  }
}

export function createSseSelfHealController(opts: SseSelfHealOpts): SseSelfHealController {
  const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_SSE_CONNECT_TIMEOUT_MS;
  const log = opts.log ?? (() => {});
  const debug = opts.debug ?? (() => {});
  const warn = opts.warn ?? (() => {});

  const envReadIdleTimeoutMs = parseSseReadIdleTimeoutEnv(opts.readIdleTimeoutEnv);
  if (opts.readIdleTimeoutEnv !== undefined && opts.readIdleTimeoutEnv.trim() !== "" && envReadIdleTimeoutMs === undefined) {
    warn(
      `Invalid ${SSE_READ_IDLE_TIMEOUT_ENV}=${JSON.stringify(opts.readIdleTimeoutEnv)} `
      + `(expected ${MIN_SSE_READ_IDLE_TIMEOUT_MS}..${MAX_SSE_READ_IDLE_TIMEOUT_MS}ms); falling back to adaptive/default (${DEFAULT_SSE_READ_IDLE_TIMEOUT_MS}ms)`,
    );
  }
  const hasExplicitReadIdleTimeout = opts.readIdleTimeoutMs !== undefined || envReadIdleTimeoutMs !== undefined;
  const baseReadIdleTimeoutMs = opts.readIdleTimeoutMs ?? envReadIdleTimeoutMs ?? DEFAULT_SSE_READ_IDLE_TIMEOUT_MS;

  const monitorIntervalMs = opts.monitorIntervalMs ?? DEFAULT_SSE_MONITOR_INTERVAL_MS;
  const sleepJumpThresholdMs = opts.sleepJumpThresholdMs ?? DEFAULT_SLEEP_JUMP_THRESHOLD_MS;
  const offlineFallbackWaitMs = opts.offlineFallbackWaitMs ?? DEFAULT_SSE_OFFLINE_FALLBACK_WAIT_MS;
  const wakeJitterMs = opts.wakeJitterMs ?? DEFAULT_SSE_WAKE_JITTER_MS;
  const heartbeatNetworkGraceMs = opts.heartbeatNetworkGraceMs ?? DEFAULT_HEARTBEAT_NETWORK_GRACE_MS;
  const isSuperseded = opts.isSuperseded ?? (() => false);
  const getNetworkInterfaces = opts.networkInterfaces ?? (() => defaultNetworkInterfaces() as NetworkInterfacesMap);
  const now = opts.now ?? Date.now;
  const setTimeoutFn = opts.setTimeoutFn ?? defaultSetTimeout;
  const clearTimeoutFn = opts.clearTimeoutFn ?? defaultClearTimeout;
  const setIntervalFn = opts.setIntervalFn ?? defaultSetInterval;
  const clearIntervalFn = opts.clearIntervalFn ?? defaultClearInterval;

  const isLoopbackHub = isLoopbackHubUrl(opts.hubUrl);
  const wakeController = createSupervisorWakeController();

  let sseStarted = false;
  let sseConnected = false;
  let disconnectedSince: number | null = null;
  let sseSleeping = false;
  let stopped = false;
  let offlineLogged = false;
  let lastHeartbeatOkAt: number | null = null;
  let activeAttempt: WatchedSseAttempt | null = null;
  let monitorHandle: TimerHandle | null = null;
  let lastTickMs = now();

  const safeNetworkSnapshot = (): NetworkSnapshot | null => {
    try {
      return computeNetworkSnapshot(getNetworkInterfaces());
    } catch {
      return null;
    }
  };

  let lastNet: NetworkSnapshot | null = safeNetworkSnapshot();

  const runMonitorTick = (): MonitorTickResult => {
    if (stopped) return { kind: "noop" };

    const currentMs = now();
    const elapsed = currentMs - lastTickMs;
    lastTickMs = currentMs;

    const nextNet = safeNetworkSnapshot();

    // 1. Wall-clock jump (lid-close / OS sleep -> wake, or severe event-loop stall):
    //    elapsed exceeds interval + threshold (default > 30s on a 15s tick).
    //    Logged at INFO level so field debugging distinguishes sleep/wake & stalls
    //    from ordinary network disconnects. Ignore negative elapsed (NTP step back).
    if (elapsed > monitorIntervalMs + sleepJumpThresholdMs) {
      if (nextNet) lastNet = nextNet;
      offlineLogged = false;
      log(
        `SSE wall-clock jump (sleep/wake or event-loop stall: +${Math.round(elapsed / 1000)}s over ${Math.round(monitorIntervalMs / 1000)}s tick); aborting stale stream and waking reconnect`,
      );
      activeAttempt?.abort("wall_clock_jump");
      if (!isSuperseded()) {
        wakeController.wake("wall_clock_jump");
      }
      return {
        kind: "wall_clock_jump",
        elapsedMs: elapsed,
        online: nextNet ? nextNet.online : true,
      };
    }

    // 2. Non-loopback interface fingerprint change (skip for loopback Hubs).
    if (!isLoopbackHub && nextNet && lastNet && nextNet.fingerprint !== lastNet.fingerprint) {
      const prevNet = lastNet;
      lastNet = nextNet;

      if (!prevNet.online && nextNet.online) {
        offlineLogged = false;
        log("SSE network interface restored; waking reconnect");
        if (!isSuperseded()) {
          wakeController.wake("network_restored");
        }
        return { kind: "network_restored" };
      }

      if (prevNet.online && !nextNet.online) {
        debug("SSE all non-loopback network interfaces down; tearing down stale stream");
        activeAttempt?.abort("network_lost");
        return { kind: "network_lost" };
      }

      if (prevNet.online && nextNet.online) {
        offlineLogged = false;
        const overlap = hasAddressOverlap(prevNet.addresses, nextNet.addresses);
        if (!overlap && activeAttempt) {
          log("SSE network IP switched (no address overlap); tearing down stale stream and reconnecting");
          activeAttempt.abort("network_switched");
          if (!isSuperseded()) {
            wakeController.wake("network_switched");
          }
        } else if (sseSleeping && !isSuperseded()) {
          log("SSE network interface changed while disconnected; waking reconnect");
          wakeController.wake("network_changed");
        }
        return { kind: "network_changed", overlap };
      }
    }

    if (nextNet) lastNet = nextNet;
    return { kind: "noop" };
  };

  const startMonitor = () => {
    sseStarted = true;
    if (stopped || monitorHandle !== null) return;
    lastTickMs = now();
    if (!sseConnected) disconnectedSince ??= lastTickMs;
    lastNet = safeNetworkSnapshot();
    const handle = setIntervalFn(() => {
      runMonitorTick();
    }, monitorIntervalMs);
    (handle as { unref?: () => unknown } | null)?.unref?.();
    monitorHandle = handle;
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (monitorHandle !== null) {
      clearIntervalFn(monitorHandle);
      monitorHandle = null;
    }
    activeAttempt?.abort("shutdown");
    wakeController.wake("shutdown");
  };

  const beginAttempt = (): WatchedSseAttempt => {
    sseStarted = true;
    sseConnected = false;
    disconnectedSince ??= now();

    const abortController = new AbortController();
    let attemptReadIdleTimeoutMs = baseReadIdleTimeoutMs;
    let connectTimer: TimerHandle | null = null;
    let readTimer: TimerHandle | null = null;
    let readTimerArmed = false;
    let attachedReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let abortError: SseWatchdogError | null = null;
    let disposed = false;

    const clearConnectTimer = () => {
      if (connectTimer !== null) {
        clearTimeoutFn(connectTimer);
        connectTimer = null;
      }
    };

    const clearReadTimer = () => {
      if (readTimer !== null) {
        clearTimeoutFn(readTimer);
        readTimer = null;
      }
      readTimerArmed = false;
    };

    const abort = (reason: SseWatchdogReason, detail?: string) => {
      if (abortError) return;
      const timeoutHint = reason === "connect_timeout"
        ? connectTimeoutMs
        : reason === "read_idle_timeout"
          ? attemptReadIdleTimeoutMs
          : undefined;
      abortError = new SseWatchdogError(reason, detail ?? defaultAbortMessage(reason, timeoutHint));
      clearConnectTimer();
      clearReadTimer();
      if (!abortController.signal.aborted) {
        abortController.abort(abortError);
      }
      if (attachedReader) {
        const reader = attachedReader;
        attachedReader = null;
        void Promise.resolve(reader.cancel(abortError)).catch(() => {});
      }
    };

    const armReadTimer = () => {
      if (disposed || abortController.signal.aborted || attemptReadIdleTimeoutMs <= 0) return;
      if (readTimer !== null) {
        clearTimeoutFn(readTimer);
      }
      readTimerArmed = true;
      readTimer = setTimeoutFn(() => {
        readTimer = null;
        readTimerArmed = false;
        abort("read_idle_timeout");
      }, attemptReadIdleTimeoutMs);
    };

    const updateReadIdleTimeout = (nextMs: number) => {
      if (!Number.isFinite(nextMs) || nextMs <= 0) return;
      const rounded = Math.round(nextMs);
      if (rounded === attemptReadIdleTimeoutMs) return;
      attemptReadIdleTimeoutMs = rounded;
      if (readTimerArmed) {
        armReadTimer();
      }
    };

    const fetchWithTimeout = <T>(doFetch: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      if (disposed || abortController.signal.aborted) {
        return Promise.reject(abortError ?? new SseWatchdogError("shutdown", "SSE fetch aborted"));
      }
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearConnectTimer();
          abortController.signal.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () => {
          finish(() => reject(abortError ?? new SseWatchdogError("shutdown", "SSE fetch aborted")));
        };
        abortController.signal.addEventListener("abort", onAbort, { once: true });
        if (connectTimeoutMs > 0) {
          connectTimer = setTimeoutFn(() => {
            connectTimer = null;
            abort("connect_timeout");
          }, connectTimeoutMs);
        }
        Promise.resolve()
          .then(() => doFetch(abortController.signal))
          .then(
            (res) => finish(() => resolve(res)),
            (err) => finish(() => reject(abortError ?? err)),
          );
      });
    };

    const readChunk = (
      reader: ReadableStreamDefaultReader<Uint8Array>,
    ): Promise<ReadableStreamReadResult<Uint8Array>> => {
      attachedReader = reader;
      if (disposed || abortController.signal.aborted) {
        const err = abortError ?? new SseWatchdogError("shutdown", "SSE stream aborted");
        attachedReader = null;
        void Promise.resolve(reader.cancel(err)).catch(() => {});
        return Promise.reject(err);
      }
      if (!readTimerArmed) {
        armReadTimer();
      }
      return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          abortController.signal.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () => {
          clearReadTimer();
          finish(() => reject(abortError ?? new SseWatchdogError("shutdown", "SSE stream aborted")));
        };
        abortController.signal.addEventListener("abort", onAbort, { once: true });
        reader.read().then(
          (result) => {
            if (settled) return;
            if (result.done) {
              clearReadTimer();
            } else {
              // Reset the single-shot keepalive watchdog on every chunk (including `: keepalive\n\n`).
              armReadTimer();
            }
            finish(() => resolve(result));
          },
          (err) => {
            clearReadTimer();
            finish(() => reject(abortError ?? err));
          },
        );
      });
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      clearConnectTimer();
      clearReadTimer();
      attachedReader = null;
      if (activeAttempt === attempt) {
        sseConnected = false;
        disconnectedSince ??= now();
        activeAttempt = null;
      }
    };

    const attempt: WatchedSseAttempt = {
      get signal() {
        return abortController.signal;
      },
      fetchWithTimeout,
      readChunk,
      updateReadIdleTimeout,
      getReadIdleTimeoutMs: () => attemptReadIdleTimeoutMs,
      abort,
      dispose,
    };

    activeAttempt = attempt;
    if (stopped) {
      attempt.abort("shutdown");
    }
    return attempt;
  };

  const shouldSkipFetchForOffline = (): boolean => {
    if (isLoopbackHub) return false;
    if (lastHeartbeatOkAt !== null && now() - lastHeartbeatOkAt <= heartbeatNetworkGraceMs) {
      return false;
    }
    const snap = safeNetworkSnapshot();
    if (!snap) return false; // fail open if os.networkInterfaces() throws
    lastNet = snap;
    if (!snap.online) {
      if (!offlineLogged) {
        offlineLogged = true;
        debug("SSE offline (no active non-loopback network interface); skipping fetch and waiting silently");
      }
      return true;
    }
    offlineLogged = false;
    return false;
  };

  const onHeartbeatSuccess = (): boolean => {
    if (stopped) return false;
    lastHeartbeatOkAt = now();
    if (!sseStarted || sseConnected || !sseSleeping || isSuperseded()) {
      return false;
    }
    offlineLogged = false;
    log("SSE woken by successful heartbeat (report_status ok while disconnected)");
    wakeController.wake("heartbeat_ok");
    return true;
  };

  return {
    wakeController,
    wakeJitterMs,
    offlineFallbackWaitMs,
    isLoopbackHub,
    startMonitor,
    stop,
    isStopped: () => stopped,
    setSleeping: (sleeping: boolean) => {
      sseStarted = true;
      sseSleeping = sleeping;
    },
    markConnected: (info?: SseConnectedInfo) => {
      sseConnected = true;
      disconnectedSince = null;
      offlineLogged = false;
      if (!hasExplicitReadIdleTimeout && activeAttempt && info?.keepaliveMs !== undefined) {
        const adapted = resolveAdaptiveReadIdleTimeoutMs(info.keepaliveMs, baseReadIdleTimeoutMs);
        if (adapted !== activeAttempt.getReadIdleTimeoutMs()) {
          activeAttempt.updateReadIdleTimeout(adapted);
          debug(`SSE read-idle watchdog adapted to ${adapted}ms (hub keepalive_ms=${info.keepaliveMs})`);
        }
      }
    },
    isConnected: () => sseConnected,
    shouldReportRetry: () => !stopped && !isSuperseded() && disconnectedSince !== null
      && now() - disconnectedSince >= 120_000,
    getEffectiveReadIdleTimeoutMs: () => activeAttempt?.getReadIdleTimeoutMs() ?? baseReadIdleTimeoutMs,
    beginAttempt,
    shouldSkipFetchForOffline,
    onHeartbeatSuccess,
    runMonitorTick,
  };
}
