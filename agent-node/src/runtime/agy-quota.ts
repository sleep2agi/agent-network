// #6022 — Antigravity (`agy`) weekly & 5-hour quota collector, parser, and background cache.
//
// Uses the official `agy usage --json` CLI command (zero tokens, zero screen-scraping,
// zero credential file access) to capture per-model-group `weekly` and `5h` remaining
// quota fractions and reset timestamps for `RUNTIME === "antigravity"` nodes.
//
// Invariants:
//   1. Non-blocking async child spawn with hard timeout <= 10s (`windowsHide: true`,
//      no shell, hardcoded argv `["usage", "--json"]`, `withWindowsChildPath`).
//   2. Single-flight lock prevents concurrent `agy usage --json` pile-up.
//   3. Zero raw stderr / stdout / credential leakage into returned snapshots or logs.
//   4. Transient failures/timeouts preserve the most recent valid `"ok"` snapshot for
//      up to 30 minutes (`staleCacheMaxAgeMs`); explicit `needs_login` updates immediately.
//   5. `active_group` and top-level weekly/5h summary fields dynamically track the node's
//      active model (`claude`/`gpt` → Claude and GPT group, else Gemini Models, fallback first).

import { spawn, type ChildProcess } from "node:child_process";
import { withWindowsChildPath } from "../shared/windows-child-env.js";
import { agyBinary } from "./antigravity-acp/readiness";

export type AgyQuotaWindow = "weekly" | "5h";
export type AgyQuotaStatus = "ok" | "needs_login" | "unavailable";

export interface AgyQuotaBucket {
  id: string;
  window: AgyQuotaWindow;
  remaining_pct: number;
  remaining_fraction: number;
  reset_at: string | null;
}

export interface AgyQuotaGroup {
  name: string;
  buckets: AgyQuotaBucket[];
}

export interface AgyQuotaSnapshot {
  status: AgyQuotaStatus;
  observed_at: string;
  groups: AgyQuotaGroup[];
  active_group: string | null;
  weekly_remaining_pct: number | null;
  weekly_reset_at: string | null;
  five_hour_remaining_pct: number | null;
  five_hour_reset_at: string | null;
}

export interface AgyUsageRunOutput {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface AgyQuotaProbeDeps {
  binary?: string;
  currentModel?: string;
  run?: (bin: string, args: readonly string[], timeoutMs: number) => Promise<AgyUsageRunOutput>;
  timeoutMs?: number;
  now?: () => number;
}

export const AGY_QUOTA_DEFAULT_TIMEOUT_MS = 10_000;
export const AGY_QUOTA_MAX_TIMEOUT_MS = 10_000;
export const AGY_QUOTA_REFRESH_INTERVAL_MS = 5 * 60_000;
export const AGY_QUOTA_TURN_DEBOUNCE_MS = 30_000;
export const AGY_QUOTA_STALE_CACHE_MAX_AGE_MS = 30 * 60_000;

const MAX_GROUPS = 8;
const MAX_BUCKETS_PER_GROUP = 8;
const MAX_GROUP_NAME_LEN = 120;
const MAX_BUCKET_ID_LEN = 80;
const MAX_STDOUT_BYTES = 128 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]+/g;

const NEEDS_LOGIN_RE =
  /(please (log ?in|sign ?in)|run:? ?`?agy (acp )?--?login`?|no supported non-interactive auth method|not (logged|signed) in|unauthori[sz]ed|unauthenticated|login required|auth(?:entication)? required|token expired|invalid_grant)/i;

const CLAUDE_OR_GPT_MODEL_RE = /(?:claude|gpt|openai|anthropic)/i;
const CLAUDE_OR_GPT_GROUP_RE = /(?:claude|gpt|3p|openai|anthropic)/i;
const GEMINI_GROUP_RE = /gemini/i;

function sanitizeLabel(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(ASCII_CONTROL_RE, "").trim().slice(0, maxLen).trim();
  return cleaned ? cleaned : null;
}

function normalizeResetAt(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const ms = Date.parse(trimmed);
  // Epoch <= 0 (e.g. "1970-01-01T00:00:00Z" for untouched 3p buckets) means no active window reset.
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function normalizeWindow(raw: unknown): AgyQuotaWindow | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "weekly" || norm === "5h") return norm;
  return null;
}

function emptyQuotaSnapshot(status: Exclude<AgyQuotaStatus, "ok">, observedAtIso: string): AgyQuotaSnapshot {
  return {
    status,
    observed_at: observedAtIso,
    groups: [],
    active_group: null,
    weekly_remaining_pct: null,
    weekly_reset_at: null,
    five_hour_remaining_pct: null,
    five_hour_reset_at: null,
  };
}

/**
 * Select the quota group matching the node's current model:
 *   - claude / gpt models → prefer "Claude and GPT models" (or `3p-*` buckets), fallback first group
 *   - otherwise           → prefer "Gemini Models" (or `gemini-*` buckets), fallback first group
 */
export function selectActiveAgyQuotaGroup(
  groups: readonly AgyQuotaGroup[],
  currentModel?: string,
): AgyQuotaGroup | null {
  if (!groups.length) return null;
  const model = (currentModel ?? "").trim();
  if (model && CLAUDE_OR_GPT_MODEL_RE.test(model)) {
    const thirdParty = groups.find(
      (g) => CLAUDE_OR_GPT_GROUP_RE.test(g.name) || g.buckets.some((b) => b.id.toLowerCase().startsWith("3p-")),
    );
    return thirdParty ?? groups[0]!;
  }
  const gemini = groups.find(
    (g) => GEMINI_GROUP_RE.test(g.name) || g.buckets.some((b) => b.id.toLowerCase().startsWith("gemini-")),
  );
  return gemini ?? groups[0]!;
}

/** Project a quota snapshot's `active_group` and top-level weekly/5h fields for a live model name. */
export function projectAgyQuotaForModel(
  snapshot: AgyQuotaSnapshot,
  currentModel?: string,
): AgyQuotaSnapshot {
  if (snapshot.status !== "ok" || snapshot.groups.length === 0) {
    return {
      status: snapshot.status,
      observed_at: snapshot.observed_at,
      groups: [],
      active_group: null,
      weekly_remaining_pct: null,
      weekly_reset_at: null,
      five_hour_remaining_pct: null,
      five_hour_reset_at: null,
    };
  }
  const active = selectActiveAgyQuotaGroup(snapshot.groups, currentModel);
  const weekly = active?.buckets.find((b) => b.window === "weekly") ?? null;
  const fiveHour = active?.buckets.find((b) => b.window === "5h") ?? null;
  return {
    status: "ok",
    observed_at: snapshot.observed_at,
    groups: snapshot.groups.map((g) => ({
      name: g.name,
      buckets: g.buckets.map((b) => ({ ...b })),
    })),
    active_group: active ? active.name : null,
    weekly_remaining_pct: weekly ? weekly.remaining_pct : null,
    weekly_reset_at: weekly ? weekly.reset_at : null,
    five_hour_remaining_pct: fiveHour ? fiveHour.remaining_pct : null,
    five_hour_reset_at: fiveHour ? fiveHour.reset_at : null,
  };
}

function tryParseJsonPayload(stdout: string): any | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Tolerate leading non-JSON warning/banner lines before the JSON object.
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function collectJsonErrorStrings(parsed: any): string {
  if (!parsed || typeof parsed !== "object") return "";
  const parts: string[] = [];
  for (const candidate of [
    parsed.error,
    parsed.message,
    parsed.error?.message,
    parsed.command?.error,
    parsed.command?.message,
    parsed.command?.error?.message,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) parts.push(candidate.trim());
  }
  return parts.join(" ");
}

/**
 * Pure parser: classify raw `agy usage --json` exit status + stdout/stderr into
 * the canonical `AgyQuotaSnapshot` contract. Never leaks stderr or credentials.
 */
export function parseAgyUsageOutput(
  out: AgyUsageRunOutput,
  opts: { currentModel?: string; nowMs?: number } = {},
): AgyQuotaSnapshot {
  const observedAtIso = new Date(opts.nowMs ?? Date.now()).toISOString();
  if (out.timedOut) {
    return emptyQuotaSnapshot("unavailable", observedAtIso);
  }

  const parsed = tryParseJsonPayload(out.stdout ?? "");
  const jsonErrText = collectJsonErrorStrings(parsed);
  const combinedSignal = `${jsonErrText}\n${out.stderr ?? ""}\n${parsed ? "" : (out.stdout ?? "")}`;

  if (out.status !== 0) {
    if (NEEDS_LOGIN_RE.test(combinedSignal)) {
      return emptyQuotaSnapshot("needs_login", observedAtIso);
    }
    return emptyQuotaSnapshot("unavailable", observedAtIso);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (NEEDS_LOGIN_RE.test(combinedSignal)) {
      return emptyQuotaSnapshot("needs_login", observedAtIso);
    }
    return emptyQuotaSnapshot("unavailable", observedAtIso);
  }

  const topStatus = typeof parsed.status === "string" ? parsed.status.trim().toUpperCase() : "";
  if (topStatus && topStatus !== "SUCCESS" && topStatus !== "OK") {
    if (NEEDS_LOGIN_RE.test(combinedSignal)) {
      return emptyQuotaSnapshot("needs_login", observedAtIso);
    }
    return emptyQuotaSnapshot("unavailable", observedAtIso);
  }

  const rawGroups = Array.isArray(parsed.command?.data?.groups)
    ? parsed.command.data.groups
    : Array.isArray(parsed.data?.groups)
      ? parsed.data.groups
      : Array.isArray(parsed.groups)
        ? parsed.groups
        : null;

  if (!rawGroups) {
    if (NEEDS_LOGIN_RE.test(combinedSignal)) {
      return emptyQuotaSnapshot("needs_login", observedAtIso);
    }
    return emptyQuotaSnapshot("unavailable", observedAtIso);
  }

  const groups: AgyQuotaGroup[] = [];
  for (const rawGroup of rawGroups) {
    if (groups.length >= MAX_GROUPS) break;
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
    const name = sanitizeLabel((rawGroup as any).name, MAX_GROUP_NAME_LEN);
    const rawBuckets = Array.isArray((rawGroup as any).buckets) ? (rawGroup as any).buckets : null;
    if (!name || !rawBuckets) continue;

    const buckets: AgyQuotaBucket[] = [];
    const seenIds = new Set<string>();
    for (const rawBucket of rawBuckets) {
      if (buckets.length >= MAX_BUCKETS_PER_GROUP) break;
      if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
      const id = sanitizeLabel((rawBucket as any).id, MAX_BUCKET_ID_LEN);
      const win = normalizeWindow((rawBucket as any).window);
      const rawFrac = (rawBucket as any).remaining_fraction;
      if (!id || !win || seenIds.has(id) || typeof rawFrac !== "number" || !Number.isFinite(rawFrac)) {
        continue;
      }
      seenIds.add(id);
      const clamped = Math.max(0, Math.min(1, rawFrac));
      const remainingFraction = Math.round(clamped * 10_000) / 10_000;
      const remainingPct = Math.max(0, Math.min(100, Math.round(clamped * 100)));
      const resetAt = normalizeResetAt((rawBucket as any).reset_time ?? (rawBucket as any).reset_at);
      buckets.push({
        id,
        window: win,
        remaining_pct: remainingPct,
        remaining_fraction: remainingFraction,
        reset_at: resetAt,
      });
    }

    if (buckets.length > 0) {
      groups.push({ name, buckets });
    }
  }

  if (groups.length === 0) {
    return emptyQuotaSnapshot("unavailable", observedAtIso);
  }

  return projectAgyQuotaForModel(
    {
      status: "ok",
      observed_at: observedAtIso,
      groups,
      active_group: null,
      weekly_remaining_pct: null,
      weekly_reset_at: null,
      five_hour_remaining_pct: null,
      five_hour_reset_at: null,
    },
    opts.currentModel,
  );
}

/** Run `agy usage --json` asynchronously with bounded capture and hard timeout (<= 10s). */
export function runAgyUsageCommand(
  binary: string,
  args: readonly string[],
  timeoutMs = AGY_QUOTA_DEFAULT_TIMEOUT_MS,
): Promise<AgyUsageRunOutput> {
  const effectiveTimeout = Math.max(500, Math.min(AGY_QUOTA_MAX_TIMEOUT_MS, Math.trunc(timeoutMs)));
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(binary, [...args], {
        stdio: ["ignore", "pipe", "pipe"],
        env: withWindowsChildPath({ ...process.env }),
        windowsHide: true,
      });
    } catch {
      resolve({ status: null, stdout: "", stderr: "" });
      return;
    }

    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let killFallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killFallbackTimer) clearTimeout(killFallbackTimer);
      resolve({ status, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
      killFallbackTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 1_000);
      (killFallbackTimer as any).unref?.();
      finish(null);
    }, effectiveTimeout);
    (timer as any).unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length >= MAX_STDOUT_BYTES) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdout += text.slice(0, MAX_STDOUT_BYTES - stdout.length);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= MAX_STDERR_BYTES) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderr += text.slice(0, MAX_STDERR_BYTES - stderr.length);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(typeof code === "number" ? code : null));
  });
}

/** Single async quota probe. Never throws; any unexpected failure degrades to `unavailable`. */
export async function probeAgyQuota(deps: AgyQuotaProbeDeps = {}): Promise<AgyQuotaSnapshot> {
  const nowMs = (deps.now ?? Date.now)();
  const bin = deps.binary ?? agyBinary();
  const timeoutMs = Math.max(500, Math.min(AGY_QUOTA_MAX_TIMEOUT_MS, deps.timeoutMs ?? AGY_QUOTA_DEFAULT_TIMEOUT_MS));
  const run = deps.run ?? runAgyUsageCommand;
  let out: AgyUsageRunOutput;
  try {
    out = await run(bin, ["usage", "--json"], timeoutMs);
  } catch {
    return emptyQuotaSnapshot("unavailable", new Date(nowMs).toISOString());
  }
  return parseAgyUsageOutput(out, { currentModel: deps.currentModel, nowMs });
}

export interface AgyQuotaMonitorOptions {
  binary?: string;
  getModel?: () => string | undefined;
  probe?: (deps: AgyQuotaProbeDeps) => Promise<AgyQuotaSnapshot>;
  run?: (bin: string, args: readonly string[], timeoutMs: number) => Promise<AgyUsageRunOutput>;
  timeoutMs?: number;
  intervalMs?: number;
  turnDebounceMs?: number;
  staleCacheMaxAgeMs?: number;
  onUpdated?: (snapshot: AgyQuotaSnapshot) => void;
  now?: () => number;
}

export interface AgyQuotaMonitor {
  /** Synchronous read of cached quota projected for the current model. Never blocks heartbeats. */
  current(): AgyQuotaSnapshot | null;
  /** Single-flight async refresh; preserves recent valid `"ok"` cache across transient errors. */
  refresh(opts?: { notifyOnChange?: boolean }): Promise<AgyQuotaSnapshot>;
  /** Post-turn async refresh throttled by `turnDebounceMs` (default 30s). */
  refreshAfterTurn(): Promise<AgyQuotaSnapshot | null>;
  /** Immediate unthrottled refresh after `agy acp --login` succeeds. */
  refreshAfterLogin(): Promise<AgyQuotaSnapshot>;
  /** Start initial non-blocking probe and 5-minute `unref()` background polling timer. */
  start(): void;
  /** Stop background polling timer. */
  stop(): void;
}

function quotaSemanticSignature(s: AgyQuotaSnapshot | null): string {
  if (!s) return "";
  return JSON.stringify({
    status: s.status,
    active_group: s.active_group,
    weekly_remaining_pct: s.weekly_remaining_pct,
    weekly_reset_at: s.weekly_reset_at,
    five_hour_remaining_pct: s.five_hour_remaining_pct,
    five_hour_reset_at: s.five_hour_reset_at,
    groups: s.groups,
  });
}

export function createAgyQuotaMonitor(opts: AgyQuotaMonitorOptions = {}): AgyQuotaMonitor {
  const now = opts.now ?? Date.now;
  const intervalMs = Math.max(10_000, opts.intervalMs ?? AGY_QUOTA_REFRESH_INTERVAL_MS);
  const turnDebounceMs = Math.max(0, opts.turnDebounceMs ?? AGY_QUOTA_TURN_DEBOUNCE_MS);
  const staleCacheMaxAgeMs = Math.max(0, opts.staleCacheMaxAgeMs ?? AGY_QUOTA_STALE_CACHE_MAX_AGE_MS);
  const probeImpl = opts.probe ?? probeAgyQuota;

  let cached: AgyQuotaSnapshot | null = null;
  let lastOkAt = 0;
  let lastRefreshCompletedAt = 0;
  let lastReportedSig = "";
  let inflight: Promise<AgyQuotaSnapshot> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const projectCurrent = (): AgyQuotaSnapshot | null => {
    if (!cached) return null;
    return projectAgyQuotaForModel(cached, opts.getModel?.());
  };

  const refresh = (refreshOpts?: { notifyOnChange?: boolean }): Promise<AgyQuotaSnapshot> => {
    if (inflight) return inflight;
    const job = (async () => {
      const probeAt = now();
      let fresh: AgyQuotaSnapshot;
      try {
        fresh = await probeImpl({
          binary: opts.binary,
          currentModel: opts.getModel?.(),
          run: opts.run,
          timeoutMs: opts.timeoutMs,
          now: () => probeAt,
        });
      } catch {
        fresh = emptyQuotaSnapshot("unavailable", new Date(probeAt).toISOString());
      }
      lastRefreshCompletedAt = now();

      if (fresh.status === "ok") {
        cached = fresh;
        lastOkAt = lastRefreshCompletedAt;
      } else if (fresh.status === "needs_login") {
        // Explicit logout/auth revocation always overrides cached quota immediately.
        cached = fresh;
        lastOkAt = 0;
      } else {
        // Transient timeout/error: retain recent valid "ok" cache within staleCacheMaxAgeMs (30m).
        const hasFreshOkCache =
          cached?.status === "ok"
          && lastOkAt > 0
          && lastRefreshCompletedAt - lastOkAt <= staleCacheMaxAgeMs;
        if (!hasFreshOkCache) {
          cached = fresh;
        }
      }

      const projected = projectCurrent()!;
      const nextSig = quotaSemanticSignature(projected);
      if (refreshOpts?.notifyOnChange && nextSig !== lastReportedSig) {
        lastReportedSig = nextSig;
        try {
          opts.onUpdated?.(projected);
        } catch {
          // Callback error must never break background refresh.
        }
      }
      return projected;
    })();
    inflight = job;
    void job.finally(() => {
      if (inflight === job) inflight = null;
    });
    return job;
  };

  return {
    current: projectCurrent,
    refresh,
    async refreshAfterTurn() {
      if (inflight) return inflight;
      const elapsed = now() - lastRefreshCompletedAt;
      if (lastRefreshCompletedAt > 0 && elapsed < turnDebounceMs) {
        return projectCurrent();
      }
      return refresh({ notifyOnChange: true });
    },
    async refreshAfterLogin() {
      // Wait for any pre-login in-flight probe to settle, then probe the newly logged-in account.
      if (inflight) {
        try { await inflight; } catch {}
      }
      lastRefreshCompletedAt = 0;
      lastReportedSig = "";
      return refresh({ notifyOnChange: true });
    },
    start() {
      if (timer) return;
      void refresh({ notifyOnChange: true });
      timer = setInterval(() => {
        void refresh({ notifyOnChange: true });
      }, intervalMs);
      (timer as any).unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
