// Shared parser for the codex-app-server `ANET_*_TIMEOUT_MS` overrides
// (queue admission deadline, startup thread/resume deadline).

/** setTimeout overflows above 2^31-1 ms and would fire immediately. */
export const MAX_TIMER_MS = 2_147_483_647;

/** True iff `raw` is a valid explicit positive-integer millisecond override. */
export function hasExplicitTimeoutEnvMs(raw: string | undefined): boolean {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return false;
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_TIMER_MS;
}

/**
 * Parse a Hub task timestamp (`expires_at` / `created_at`) into epoch ms.
 * Handles epoch ms numbers, ISO-8601 UTC strings, SQLite `YYYY-MM-DD HH:MM:SS`
 * UTC strings, and PostgreSQL `YYYY-MM-DD HH:MM:SS+00` timestamps.
 */
export function parseTaskTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    normalized = `${trimmed.replace(" ", "T")}Z`;
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(trimmed)) {
    normalized = trimmed.replace(" ", "T");
  }
  if (/[+-]\d{2}$/.test(normalized)) {
    normalized = `${normalized}:00`;
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parsePositiveTtlSeconds(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  return undefined;
}

/**
 * Resolve a task's expiry epoch ms from explicit `expiresAt` or `ttlSeconds`
 * (anchored to `createdAt` when present, else `now`).
 */
export function resolveTaskExpiryMs(
  input: { expiresAt?: unknown; ttlSeconds?: unknown; createdAt?: unknown },
  now = Date.now(),
): number | undefined {
  const explicit = parseTaskTimestampMs(input.expiresAt);
  if (explicit !== undefined) return explicit;
  const ttlSeconds = parsePositiveTtlSeconds(input.ttlSeconds);
  if (ttlSeconds === undefined) return undefined;
  const baseMs = parseTaskTimestampMs(input.createdAt) ?? now;
  const expiryMs = baseMs + ttlSeconds * 1000;
  return Number.isFinite(expiryMs) && expiryMs > 0 ? expiryMs : undefined;
}

/**
 * Extract task expiry epoch ms from inbox delivery metadata and/or Hub
 * `get_task` lookup result without extra network round-trips.
 */
export function extractInboxTaskExpiryMs(
  sources: {
    msg?: Record<string, unknown> | null;
    hubTask?: Record<string, unknown> | null;
    meta?: Record<string, unknown> | null;
  },
  now = Date.now(),
): number | undefined {
  const { msg, hubTask, meta } = sources;
  const createdAt = msg?.created_at ?? hubTask?.created_at ?? meta?.created_at;
  for (const candidate of [
    { expiresAt: msg?.expires_at },
    { expiresAt: hubTask?.expires_at },
    { expiresAt: meta?.expires_at },
    { ttlSeconds: msg?.ttl_seconds, createdAt },
    { ttlSeconds: hubTask?.ttl_seconds, createdAt: hubTask?.created_at ?? createdAt },
    { ttlSeconds: meta?.ttl_seconds, createdAt },
  ]) {
    const resolved = resolveTaskExpiryMs(candidate, now);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

/**
 * Whole milliseconds from an env value. Unset/empty -> `defaultMs`. Anything
 * that is not a positive integer within the timer range is ignored with one
 * warning per distinct value (tracked in `warned`), so a typo never silently
 * shortens or disables a deadline and a restart loop does not spam logs.
 */
export function resolveTimeoutEnvMs(
  name: string,
  raw: string | undefined,
  defaultMs: number,
  warned: Set<string>,
  warn: (m: string) => void = () => {},
): number {
  const value = raw?.trim();
  if (!value) return defaultMs;
  const ms = /^\d+$/.test(value) ? Number(value) : NaN;
  if (Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_TIMER_MS) return ms;
  if (!warned.has(value)) {
    warned.add(value);
    warn(`[codex-app-server] ignoring ${name}=${JSON.stringify(value)} (expected whole milliseconds, 1..${MAX_TIMER_MS}); using default ${defaultMs}ms`);
  }
  return defaultMs;
}
