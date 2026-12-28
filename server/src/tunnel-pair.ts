// #6936 (parent #6926 / #6925, Track 1 PR2) — 120s single-use QR pairing code store & redeem.
// Stores ONLY SHA-256 hashes in memory; never persists raw pair codes or puts utok_ in QR URIs.
import { createHash, randomBytes } from "node:crypto";
import { PAIR_CODE_RE, buildTunnelQrUri } from "./tunnel-slug.js";

export const DEFAULT_PAIR_TTL_SECONDS = 120, MAX_PAIR_TTL_SECONDS = 300, MIN_PAIR_TTL_SECONDS = 15;
export const MAX_PAIR_REDEEM_FAILURES = 5, PAIR_LOCKOUT_MS = 60_000;
const CLIENT_KINDS = new Set(["ios", "android", "desktop", "web"]);
interface PairRecord { userId: string; username: string; displayName: string; networkId: string; slug: string; publicUrl: string; expiresAt: number; state: "active" | "used" | "expired" | "revoked"; }
export interface IssuePairCodeInput { userId: string; username: string; displayName: string; networkId: string; slug: string; ttlSeconds?: number; baseDomain?: string; shortOrigin?: string; now?: number; }
export interface RedeemPairCodeInput {
  pairCode: unknown; clientLabel?: unknown; clientKind?: unknown; clientIp?: string | null; userAgent?: string | null;
  tunnelEnabled: boolean; currentSlug: string | null; now?: number;
  issueToken: (userId: string, name: string, opts: { kind: "login"; clientLabel: string | null; userAgent: string | null }) => { token: string; token_id: string };
}
export type RedeemPairCodeResult =
  | { ok: true; status: 200; body: { ok: true; token: string; user: { id: string; username: string; display_name: string }; network_id: string; hub_url: string } }
  | { ok: false; status: 403 | 409 | 410 | 429; body: { ok: false; error: "pair_disabled" | "pair_used" | "pair_expired" | "rate_limited"; retry_after_ms?: number } };

const sha256Hex = (raw: string) => createHash("sha256").update(raw).digest("hex");
const cleanClientField = (raw: unknown, maxLen: number) =>
  typeof raw === "string" ? (raw.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, maxLen) || null) : null;

export function createTunnelPairStore() {
  const records = new Map<string, PairRecord>();
  const ipLocks = new Map<string, { failures: number; lockedUntil: number; windowStart: number }>();

  function prune(now: number): void {
    for (const rec of records.values()) if (rec.state === "active" && rec.expiresAt <= now) rec.state = "expired";
    while (records.size > 256) { const k = records.keys().next().value; if (!k) break; records.delete(k); }
    if (ipLocks.size > 4096) {
      for (const [k, v] of ipLocks) if (now - v.windowStart > PAIR_LOCKOUT_MS && v.lockedUntil <= now) ipLocks.delete(k);
      while (ipLocks.size > 4096) { const k = ipLocks.keys().next().value; if (!k) break; ipLocks.delete(k); }
    }
  }

  function revokeAll(): void {
    for (const rec of records.values()) if (rec.state === "active") rec.state = "revoked";
  }

  function recordFailure(ipKey: string, now: number): RedeemPairCodeResult {
    let bucket = ipLocks.get(ipKey);
    if (!bucket || now - bucket.windowStart > PAIR_LOCKOUT_MS) {
      bucket = { failures: 0, lockedUntil: 0, windowStart: now };
      ipLocks.set(ipKey, bucket);
    }
    bucket.failures += 1;
    // Per-IP lockout prevents external brute-force DoS from wiping legitimate owner's active pair codes.
    if (bucket.failures >= MAX_PAIR_REDEEM_FAILURES) {
      bucket.lockedUntil = now + PAIR_LOCKOUT_MS;
      return { ok: false, status: 429, body: { ok: false, error: "rate_limited", retry_after_ms: PAIR_LOCKOUT_MS } };
    }
    return { ok: false, status: 403, body: { ok: false, error: "pair_disabled" } };
  }

  function issue(input: IssuePairCodeInput) {
    const now = input.now ?? Date.now();
    prune(now);
    const rawTtl = input.ttlSeconds === undefined ? DEFAULT_PAIR_TTL_SECONDS : Math.floor(Number(input.ttlSeconds));
    const ttlSeconds = Number.isFinite(rawTtl) ? Math.max(MIN_PAIR_TTL_SECONDS, Math.min(MAX_PAIR_TTL_SECONDS, rawTtl)) : DEFAULT_PAIR_TTL_SECONDS;
    const pairCode = `pair_${randomBytes(20).toString("hex")}`;
    const qr = buildTunnelQrUri({ slug: input.slug, pairCode, baseDomain: input.baseDomain, shortOrigin: input.shortOrigin });
    if (!qr.ok) return { ok: false as const, error: qr.error };
    const expiresAt = now + ttlSeconds * 1000;
    records.set(sha256Hex(pairCode), {
      userId: input.userId, username: input.username, displayName: input.displayName,
      networkId: input.networkId, slug: input.slug, publicUrl: qr.public_url, expiresAt, state: "active",
    });
    return { ok: true as const, pair_code: pairCode, expires_at: new Date(expiresAt).toISOString(), ttl_seconds: ttlSeconds, public_url: qr.public_url, short_url: qr.short_url, slug: input.slug, qr_uri: qr.qr_uri };
  }

  function redeem(input: RedeemPairCodeInput): RedeemPairCodeResult {
    const now = input.now ?? Date.now();
    prune(now);
    const ipKey = input.clientIp || "unknown";
    const bucket = ipLocks.get(ipKey);
    if (bucket && bucket.lockedUntil > now) {
      return { ok: false, status: 429, body: { ok: false, error: "rate_limited", retry_after_ms: bucket.lockedUntil - now } };
    }
    if (!input.tunnelEnabled || !input.currentSlug) return { ok: false, status: 403, body: { ok: false, error: "pair_disabled" } };
    const rawCode = typeof input.pairCode === "string" ? input.pairCode.trim() : "";
    if (!PAIR_CODE_RE.test(rawCode)) return recordFailure(ipKey, now);

    const rec = records.get(sha256Hex(rawCode));
    if (!rec) return recordFailure(ipKey, now);
    if (rec.state === "used") return { ok: false, status: 409, body: { ok: false, error: "pair_used" } };
    if (rec.state === "revoked" || rec.slug !== input.currentSlug) return { ok: false, status: 403, body: { ok: false, error: "pair_disabled" } };
    if (rec.state === "expired" || rec.expiresAt <= now) { rec.state = "expired"; return { ok: false, status: 410, body: { ok: false, error: "pair_expired" } }; }

    rec.state = "used";
    ipLocks.delete(ipKey);
    const kind = typeof input.clientKind === "string" && CLIENT_KINDS.has(input.clientKind) ? input.clientKind : "mobile";
    const label = cleanClientField(input.clientLabel, 64) ?? `qr-pair-${kind}`;
    const ua = cleanClientField(input.userAgent, 256);
    const issued = input.issueToken(rec.userId, `pair:${kind}`, { kind: "login", clientLabel: label, userAgent: ua });
    return {
      ok: true, status: 200,
      body: { ok: true, token: issued.token, user: { id: rec.userId, username: rec.username, display_name: rec.displayName }, network_id: rec.networkId, hub_url: rec.publicUrl },
    };
  }

  return { issue, redeem, revokeAll, resetAll: () => { records.clear(); ipLocks.clear(); } };
}

export type TunnelPairStore = ReturnType<typeof createTunnelPairStore>;
