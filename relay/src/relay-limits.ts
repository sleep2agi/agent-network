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

export function normalizePeerIp(ip: string | null | undefined): string {
  const raw = (ip ?? "").trim();
  if (!raw) return "";
  const unbracketed = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const lower = unbracketed.toLowerCase();
  return lower.startsWith("::ffff:") ? lower.slice(7) : lower;
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out = out * 256 + n;
  }
  return out >>> 0;
}

export interface TrustedProxyMatcher { isTrusted(ip: string): boolean; }

export function createTrustedProxyMatcher(entries?: readonly string[] | string): TrustedProxyMatcher {
  const rawList = typeof entries === "string"
    ? entries.split(",")
    : Array.isArray(entries)
      ? entries
      : [];
  const exact = new Set<string>();
  const ipv4Cidrs: Array<{ network: number; mask: number }> = [];
  for (const raw of rawList) {
    const item = raw.trim();
    if (!item) continue;
    const slash = item.indexOf("/");
    if (slash > 0) {
      const addr = normalizePeerIp(item.slice(0, slash));
      const prefix = Number(item.slice(slash + 1));
      const v4 = parseIpv4ToUint32(addr);
      if (v4 !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
        const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
        ipv4Cidrs.push({ network: (v4 & mask) >>> 0, mask });
      }
      continue;
    }
    const norm = normalizePeerIp(item);
    if (norm) exact.add(norm);
  }
  return {
    isTrusted(ip: string): boolean {
      const norm = normalizePeerIp(ip);
      if (!norm) return false;
      if (exact.has(norm)) return true;
      if (ipv4Cidrs.length > 0) {
        const v4 = parseIpv4ToUint32(norm);
        if (v4 !== null) {
          for (const c of ipv4Cidrs) {
            if (((v4 & c.mask) >>> 0) === c.network) return true;
          }
        }
      }
      return false;
    },
  };
}

export function resolveRelayClientIp(
  req: Request,
  peerAddress: string | null | undefined,
  trustedProxies: TrustedProxyMatcher,
): string {
  const peer = normalizePeerIp(peerAddress);
  if (!peer || !trustedProxies.isTrusted(peer)) return peer || "unknown";
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) {
    const hops = fwd.split(",").map((s) => normalizePeerIp(s)).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!trustedProxies.isTrusted(hops[i]!)) return hops[i]!;
    }
    if (hops.length > 0) return hops[0]!;
  }
  const realIp = normalizePeerIp(req.headers.get("x-real-ip"));
  return realIp || peer;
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
  if (parsed.protocol === "https:" && parsed.port === "") {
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
