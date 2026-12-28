// #6930 (parent #6927 / #6925 Track 2 PR 1) — Official Managed Cloud Hub (cloud.anet.sh)
// onboarding discovery, bounded dual-window registration rate limiting, optional Turnstile
// verification, and first-user auto-admin lockdown. Default OFF (`COMMHUB_CLOUD_MODE=0`).

export const CLOUD_REGISTER_DEFAULT_PER_HOUR = 5;
export const CLOUD_REGISTER_DEFAULT_PER_DAY = 15;
export const CLOUD_REGISTER_MAX_ENTRIES = 50_000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMEOUT_MS = 5_000;

export function isCloudMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COMMHUB_CLOUD_MODE === "1";
}

export interface HubCapabilitiesPayload {
  ok: true;
  cloud_mode: boolean;
  self_register: boolean;
  turnstile_required: boolean;
  plan_upsell_url: string | null;
}

export function getHubCapabilities(opts: {
  registrationClosed: boolean;
  env?: NodeJS.ProcessEnv;
}): HubCapabilitiesPayload {
  const env = opts.env ?? process.env;
  const cloudMode = isCloudMode(env);
  const rawUpsell = env.COMMHUB_PLAN_UPSELL_URL?.trim();
  return {
    ok: true,
    cloud_mode: cloudMode,
    self_register: !opts.registrationClosed,
    turnstile_required: cloudMode && Boolean(env.COMMHUB_TURNSTILE_SECRET?.trim()),
    plan_upsell_url: rawUpsell && rawUpsell.length > 0 ? rawUpsell : null,
  };
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export type CloudRateLimitVerdict =
  | { allowed: true }
  | { allowed: false; window: "hour" | "day"; retryAfterMs: number };

export class CloudRegisterRateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly maxEntries = CLOUD_REGISTER_MAX_ENTRIES) {}

  private pruneExpired(nowMs: number): void {
    const dayCutoff = nowMs - DAY_MS;
    for (const [ip, ts] of this.hits) {
      const kept = ts.filter((t) => t > dayCutoff);
      if (kept.length === 0) this.hits.delete(ip);
      else if (kept.length !== ts.length) this.hits.set(ip, kept);
    }
  }

  check(
    rawIp: string,
    opts: { nowMs?: number; perHour?: number; perDay?: number; env?: NodeJS.ProcessEnv } = {},
  ): CloudRateLimitVerdict {
    const nowMs = opts.nowMs ?? Date.now();
    const env = opts.env ?? process.env;
    const perHour = opts.perHour ?? parsePositiveIntEnv(env.COMMHUB_CLOUD_REGISTER_PER_HOUR, CLOUD_REGISTER_DEFAULT_PER_HOUR);
    const perDay = opts.perDay ?? parsePositiveIntEnv(env.COMMHUB_CLOUD_REGISTER_PER_DAY, CLOUD_REGISTER_DEFAULT_PER_DAY);
    const ip = (rawIp || "unknown").trim() || "unknown";

    const dayCutoff = nowMs - DAY_MS;
    const hourCutoff = nowMs - HOUR_MS;
    const existing = this.hits.get(ip);
    const recentDay = existing ? existing.filter((t) => t > dayCutoff) : [];
    const recentHour = recentDay.filter((t) => t > hourCutoff);

    if (recentHour.length >= perHour) {
      this.hits.set(ip, recentDay);
      const retryAfterMs = Math.max(1_000, recentHour[0]! + HOUR_MS - nowMs);
      return { allowed: false, window: "hour", retryAfterMs };
    }
    if (recentDay.length >= perDay) {
      this.hits.set(ip, recentDay);
      const retryAfterMs = Math.max(1_000, recentDay[0]! + DAY_MS - nowMs);
      return { allowed: false, window: "day", retryAfterMs };
    }

    if (!existing && this.hits.size >= this.maxEntries) {
      this.pruneExpired(nowMs);
      while (this.hits.size >= this.maxEntries) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey === undefined) break;
        this.hits.delete(oldestKey);
      }
    }
    recentDay.push(nowMs);
    // Refresh insertion order for bounded FIFO/LRU eviction.
    this.hits.delete(ip);
    this.hits.set(ip, recentDay);
    return { allowed: true };
  }

  get size(): number {
    return this.hits.size;
  }

  clear(): void {
    this.hits.clear();
  }
}

export const sharedCloudRegisterRateLimiter = new CloudRegisterRateLimiter();

export function resetCloudRegisterRateLimiterForTest(): void {
  sharedCloudRegisterRateLimiter.clear();
}

export type TurnstileVerifier = (args: {
  secret: string;
  token: string;
  remoteIp: string;
}) => Promise<boolean>;

let testTurnstileVerifierOverride: TurnstileVerifier | null = null;

export function setCloudTurnstileVerifierForTest(verifier: TurnstileVerifier | null): void {
  testTurnstileVerifierOverride = verifier;
}

async function defaultTurnstileVerifier(args: { secret: string; token: string; remoteIp: string }): Promise<boolean> {
  const form = new URLSearchParams();
  form.set("secret", args.secret);
  form.set("response", args.token);
  if (args.remoteIp && args.remoteIp !== "unknown") form.set("remoteip", args.remoteIp);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TURNSTILE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: ctrl.signal,
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: unknown };
    return data?.success === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyCloudTurnstile(args: {
  body: Record<string, unknown>;
  remoteIp: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ ok: true; skipped: boolean } | { ok: false; error: "turnstile_required" | "turnstile_failed"; status: 400 | 403 }> {
  const env = args.env ?? process.env;
  if (!isCloudMode(env)) return { ok: true, skipped: true };
  const secret = env.COMMHUB_TURNSTILE_SECRET?.trim();
  if (!secret) return { ok: true, skipped: true };

  const rawTok = args.body.turnstile_token ?? args.body["cf-turnstile-response"];
  const token = typeof rawTok === "string" ? rawTok.trim() : "";
  if (!token || token.length > 4096) return { ok: false, error: "turnstile_required", status: 400 };

  const verifier = testTurnstileVerifierOverride ?? defaultTurnstileVerifier;
  const passed = await verifier({ secret, token, remoteIp: args.remoteIp }).catch(() => false);
  return passed ? { ok: true, skipped: false } : { ok: false, error: "turnstile_failed", status: 403 };
}

export function normalizeCloudRegisterFailure(rawError: string | undefined): { ok: false; error: string; message?: string } {
  const msg = String(rawError ?? "registration_failed");
  if (/already taken/i.test(msg)) return { ok: false, error: "username_taken", message: msg };
  if (/password/i.test(msg)) return { ok: false, error: "weak_password", message: msg };
  return { ok: false, error: msg };
}

export function resolveDefaultNetworkId(
  networks: ReadonlyArray<{ network_id?: string | null; member_role?: string | null; role?: string | null }>,
  boundNetworkId: string | null,
): string | null {
  if (boundNetworkId) return boundNetworkId;
  const owned = networks.find((n) => (n.member_role ?? n.role) === "owner" && typeof n.network_id === "string" && n.network_id);
  if (owned?.network_id) return owned.network_id;
  const first = networks.find((n) => typeof n.network_id === "string" && n.network_id);
  return first?.network_id ?? null;
}
