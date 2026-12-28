// #6928 (parent #6926 / #6925, Track 1 PR1) — Subdomain slug allocation/validation,
// reserved-word protection, and canonical fragment-based QR pairing URI helpers.
import { randomBytes } from "node:crypto";

export const TUNNEL_BASE_DOMAIN = "h.anet.sh";
export const TUNNEL_SHORT_ORIGIN = "https://anet.sh";
export const EPHEMERAL_SLUG_LENGTH = 8;
export const CROCKFORD_BASE32_LOWER = "0123456789abcdefghjkmnpqrstvwxyz";

// Aligned with v1 front/back contract (#6925 comment #95241)
export const TUNNEL_SLUG_COMPAT_RE = /^[a-z0-9][a-z0-9-]{2,31}$/;
export const EPHEMERAL_SLUG_RE = /^[0-9a-hjkmnp-tv-z]{8}$/;
export const PRO_FIXED_SLUG_RE = /^[a-z0-9][a-z0-9-]{2,28}[a-z0-9]$/;
export const PAIR_CODE_RE = /^pair_[A-Za-z0-9_-]{16,96}$/;

export const RESERVED_TUNNEL_SLUGS = new Set<string>([
  "www", "api", "cloud", "plan", "admin", "auth", "relay", "hub", "app",
  "docs", "status", "static", "cdn", "mail", "smtp", "imap", "dns", "ns1", "ns2",
  "anet", "commhub", "support", "help", "billing", "pay", "login", "logout",
  "register", "signup", "signin", "oauth", "callback", "pair", "tunnel",
  "local", "localhost", "internal", "system", "root", "security", "abuse",
  "h", "ws", "wss", "mcp", "events", "files", "uploads", "download", "downloads",
  "beta", "staging", "prod", "production", "dev", "test", "demo",
]);

export function isReservedTunnelSlug(slug: string): boolean {
  return RESERVED_TUNNEL_SLUGS.has(slug.toLowerCase());
}

export function validateTunnelSlug(
  raw: unknown,
  kind: "ephemeral" | "fixed" | "any" = "any",
): { ok: true; slug: string } | { ok: false; error: "invalid_slug" | "reserved_slug" } {
  if (typeof raw !== "string") return { ok: false, error: "invalid_slug" };
  const slug = raw;
  const pattern = kind === "ephemeral"
    ? EPHEMERAL_SLUG_RE
    : kind === "fixed"
      ? PRO_FIXED_SLUG_RE
      : TUNNEL_SLUG_COMPAT_RE;
  if (!pattern.test(slug) || slug.endsWith("-") || slug.includes("--")) {
    return { ok: false, error: "invalid_slug" };
  }
  if (isReservedTunnelSlug(slug)) return { ok: false, error: "reserved_slug" };
  return { ok: true, slug };
}

export function generateEphemeralSlug(entropy?: Uint8Array): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const bytes = entropy && attempt === 0 ? entropy : randomBytes(EPHEMERAL_SLUG_LENGTH);
    if (bytes.byteLength < EPHEMERAL_SLUG_LENGTH) {
      throw new RangeError(`entropy must be at least ${EPHEMERAL_SLUG_LENGTH} bytes`);
    }
    let out = "";
    for (let i = 0; i < EPHEMERAL_SLUG_LENGTH; i++) {
      out += CROCKFORD_BASE32_LOWER[bytes[i]! & 31];
    }
    if (!isReservedTunnelSlug(out)) return out;
  }
  throw new Error("failed to generate non-reserved ephemeral slug");
}

export function buildTunnelPublicUrl(slug: string, baseDomain = TUNNEL_BASE_DOMAIN): string {
  return `https://${slug}.${baseDomain}`;
}

export function buildTunnelShortUrl(slug: string, shortOrigin = TUNNEL_SHORT_ORIGIN): string {
  return `${shortOrigin.replace(/\/+$/, "")}/h/${slug}`;
}

export function buildTunnelQrUri(input: {
  slug: string;
  pairCode: string;
  mode?: "short" | "direct";
  baseDomain?: string;
  shortOrigin?: string;
}): { ok: true; qr_uri: string; public_url: string; short_url: string } | { ok: false; error: string } {
  const checked = validateTunnelSlug(input.slug, "any");
  if (!checked.ok) return checked;
  if (typeof input.pairCode !== "string" || !PAIR_CODE_RE.test(input.pairCode)) {
    return { ok: false, error: "invalid_pair_code" };
  }
  const public_url = buildTunnelPublicUrl(checked.slug, input.baseDomain);
  const short_url = buildTunnelShortUrl(checked.slug, input.shortOrigin);
  const fragment = `#pair=${input.pairCode}&v=1`;
  const qr_uri = input.mode === "direct" ? `${public_url}${fragment}` : `${short_url}${fragment}`;
  return { ok: true, qr_uri, public_url, short_url };
}

export function parseTunnelQrUri(
  rawUri: string,
  opts?: { baseDomain?: string; shortHost?: string },
): { ok: true; slug: string; pairCode: string; publicUrl: string; mode: "short" | "direct" } | { ok: false; error: string } {
  let url: URL;
  try { url = new URL(rawUri); } catch { return { ok: false, error: "invalid_uri" }; }
  if (url.protocol !== "https:" || url.username || url.password || url.search) {
    return { ok: false, error: "unsafe_uri" };
  }
  const baseDomain = (opts?.baseDomain ?? TUNNEL_BASE_DOMAIN).toLowerCase();
  const shortHost = (opts?.shortHost ?? new URL(TUNNEL_SHORT_ORIGIN).host).toLowerCase();
  const host = url.host.toLowerCase();

  let slug = "";
  let mode: "short" | "direct";
  if (host === shortHost) {
    const m = url.pathname.match(/^\/h\/([^/]+)$/);
    if (!m) return { ok: false, error: "invalid_short_path" };
    slug = m[1]!;
    mode = "short";
  } else if (host.endsWith(`.${baseDomain}`) && (url.pathname === "/" || url.pathname === "")) {
    slug = host.slice(0, -(baseDomain.length + 1));
    mode = "direct";
  } else {
    return { ok: false, error: "untrusted_host" };
  }

  const slugCheck = validateTunnelSlug(slug, "any");
  if (!slugCheck.ok) return slugCheck;
  const hash = url.hash.startsWith("#") ? url.hash.slice(1) : "";
  const params = new URLSearchParams(hash);
  if (params.get("v") !== "1") return { ok: false, error: "unsupported_version" };
  const pairCode = params.get("pair") ?? "";
  if (!PAIR_CODE_RE.test(pairCode)) return { ok: false, error: "invalid_pair_code" };
  return { ok: true, slug: slugCheck.slug, pairCode, publicUrl: buildTunnelPublicUrl(slugCheck.slug, baseDomain), mode };
}
