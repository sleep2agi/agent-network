// #6944 (parent #6926 / #6925, Track 1 PR4) — Free/Pro tiered concurrency, IP rate limiting,
// bandwidth budget hook, and safe CORS headers for relay-generated error responses.
import { validateTunnelSlug } from "../../server/src/tunnel-slug.js";
import type { RelayTier } from "./relay-registry.js";

export interface RelayTierLimits { tier: RelayTier; maxConcurrentStreams: number; maxRequestBodyBytes: number; maxRequestsPerMinPerIp: number; maxBandwidthBytesPerSec: number; }
const MIB = 1024 * 1024;
export const DEFAULT_MAX_TOTAL_TUNNELS = 5_000;
export const FREE_RELAY_LIMITS: RelayTierLimits = { tier: "free", maxConcurrentStreams: 20, maxRequestBodyBytes: 12 * MIB, maxRequestsPerMinPerIp: 100, maxBandwidthBytesPerSec: Math.floor((2 * MIB) / 8) };
export const PRO_RELAY_LIMITS: RelayTierLimits = { tier: "pro", maxConcurrentStreams: 100, maxRequestBodyBytes: 12 * MIB, maxRequestsPerMinPerIp: 600, maxBandwidthBytesPerSec: Math.floor((20 * MIB) / 8) };

export function getRelayTierLimits(
  tier: RelayTier,
  overrides?: Partial<Omit<RelayTierLimits, "tier">>,
): RelayTierLimits {
  const base = tier === "pro" ? PRO_RELAY_LIMITS : FREE_RELAY_LIMITS;
  return { ...base, ...(overrides ?? {}) };
}

export type RateLimitVerdict =
  | { ok: true; remaining: number }
  | { ok: false; status: 429; error: "rate_limited"; retry_after_ms: number };

export function createRelayRateLimiter(opts?: { windowMs?: number; maxEntries?: number }) {
  const windowMs = opts?.windowMs ?? 60_000;
  const maxEntries = opts?.maxEntries ?? 50_000;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  function check(slug: string, clientIp: string, limitPerWindow: number, now = Date.now()): RateLimitVerdict {
    if (limitPerWindow <= 0) return { ok: true, remaining: 0 };
    const key = `${slug}:${clientIp || "unknown"}`;
    const entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      if (buckets.size >= maxEntries) {
        for (const [k, v] of buckets) { if (now >= v.resetAt) buckets.delete(k); }
        while (buckets.size >= maxEntries) { const oldest = buckets.keys().next().value; if (!oldest) break; buckets.delete(oldest); }
      }
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { ok: true, remaining: Math.max(0, limitPerWindow - 1) };
    }
    if (entry.count >= limitPerWindow) {
      return { ok: false, status: 429, error: "rate_limited", retry_after_ms: Math.max(1, entry.resetAt - now) };
    }
    entry.count += 1;
    return { ok: true, remaining: Math.max(0, limitPerWindow - entry.count) };
  }

  return { check, size: () => buckets.size, clear: () => buckets.clear() };
}

export type RelayRateLimiter = ReturnType<typeof createRelayRateLimiter>;

export function createBandwidthBudget(maxBytesPerSec: number) {
  let tokens = maxBytesPerSec;
  let lastRefillAt = 0;
  return {
    consume(bytes: number, now = Date.now()): { ok: true } | { ok: false; retry_after_ms: number } {
      if (maxBytesPerSec <= 0 || bytes <= 0) return { ok: true };
      if (lastRefillAt === 0) lastRefillAt = now;
      const elapsedSec = Math.max(0, (now - lastRefillAt) / 1000);
      tokens = Math.min(maxBytesPerSec, tokens + elapsedSec * maxBytesPerSec);
      lastRefillAt = now;
      if (bytes <= tokens) { tokens -= bytes; return { ok: true }; }
      const deficit = bytes - tokens;
      return { ok: false, retry_after_ms: Math.max(1, Math.ceil((deficit / maxBytesPerSec) * 1000)) };
    },
  };
}

export function safeRelayErrorCorsHeaders(
  req: Request,
  baseDomain: string,
  expectedSlug?: string,
): Record<string, string> {
  const rawOrigin = req.headers.get("origin");
  if (!rawOrigin) return {};
  let parsed: URL;
  try { parsed = new URL(rawOrigin); } catch { return {}; }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return {};
  const origin = parsed.origin;
  const host = parsed.hostname.toLowerCase();
  const base = baseDomain.toLowerCase();

  let allowed = false;
  if (parsed.protocol === "https:") {
    if (host === "anet.sh") {
      allowed = true;
    } else if (host.endsWith(`.${base}`)) {
      const slug = host.slice(0, -(base.length + 1));
      if (!slug.includes(".") && validateTunnelSlug(slug, "any").ok) {
        allowed = expectedSlug ? slug === expectedSlug.toLowerCase() : true;
      }
    }
  } else if (parsed.protocol === "http:" && (host === "localhost" || host === "127.0.0.1")) {
    allowed = true;
  }
  if (!allowed) return {};
  return {
    "access-control-allow-origin": origin,
    "vary": "Origin",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization, X-ANet-Caller-Cloud, X-ANet-Storage-Route, X-ANet-Accept-Columns, If-None-Match, Cache-Control",
  };
}
