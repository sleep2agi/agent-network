// #6949 PR-A — Google OAuth 2.0 + PKCE (S256) primitives with origin allowlist, single-use CSRF state, and verified ID token claims.
import { createHash, randomBytes } from "node:crypto";

export const GOOGLE_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth", GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_OAUTH_TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo", DEFAULT_GOOGLE_STATE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_GOOGLE_ALLOWED_ORIGIN = "https://platform.anet.sh";
const VALID_GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]), CTL_RE = /[\x00-\x1f\x7f]/;

export interface GoogleOAuthConfig { clientId: string; clientSecret: string; redirectUri: string; allowedOrigins: Set<string>; }
export interface GoogleVerifiedIdentity { provider: "google"; providerSub: string; email: string; name: string | null; }
export type GoogleIdTokenClaims = { sub?: unknown; email?: unknown; email_verified?: unknown; aud?: unknown; iss?: unknown; exp?: unknown; name?: unknown; };
export type GoogleIdTokenVerifier = (idToken: string, ctx: { clientId: string }) => Promise<GoogleIdTokenClaims | null> | GoogleIdTokenClaims | null;

const sha256Hex = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");
export const computePkceS256 = (verifier: string) => createHash("sha256").update(verifier, "ascii").digest("base64url");

function parseOrigin(raw: string): string | null {
  try { const u = new URL(raw.trim()); return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password ? u.origin.toLowerCase() : null; }
  catch { return null; }
}

export function loadGoogleOAuthConfig(env: Record<string, string | undefined> = process.env): GoogleOAuthConfig | null {
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim() ?? "", clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() ?? "", redirectUri = env.GOOGLE_OAUTH_REDIRECT_URI?.trim() ?? "";
  if (!clientId || !clientSecret || !redirectUri) return null;
  const allowedOrigins = new Set<string>([DEFAULT_GOOGLE_ALLOWED_ORIGIN]);
  for (const list of [env.GOOGLE_OAUTH_ALLOWED_ORIGINS, env.COMMHUB_CORS_ORIGINS]) {
    for (const item of (list ?? "").split(",")) {
      const t = item.trim();
      if (!t || t === "*") continue;
      const origin = parseOrigin(t);
      if (origin) allowedOrigins.add(origin);
    }
  }
  return { clientId, clientSecret, redirectUri, allowedOrigins };
}

export const isSafeRelativeNextPath = (next: unknown): next is string =>
  typeof next === "string" && next.startsWith("/") && !next.startsWith("//") && !next.includes("\\") && !CTL_RE.test(next) && next.length <= 2048;

function validateAllowedRedirectUri(raw: string, allowedOrigins: Set<string>): string | null {
  if (CTL_RE.test(raw)) return null;
  try {
    const u = new URL(raw.trim());
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && !u.hash && allowedOrigins.has(u.origin.toLowerCase()) ? u.toString() : null;
  } catch { return null; }
}

export function createGoogleOAuthService(opts?: {
  env?: Record<string, string | undefined>; stateTtlMs?: number; maxStates?: number;
  fetcher?: typeof fetch; verifyIdToken?: GoogleIdTokenVerifier;
}) {
  const stateTtlMs = Math.max(5_000, opts?.stateTtlMs ?? DEFAULT_GOOGLE_STATE_TTL_MS), maxStates = Math.max(16, opts?.maxStates ?? 10_000);
  const states = new Map<string, { codeVerifier: string; redirectUri: string; next: string; expiresAt: number }>();

  const pruneStates = (now: number) => {
    for (const [k, v] of states) { if (now >= v.expiresAt) states.delete(k); }
    while (states.size >= maxStates) { const oldest = states.keys().next().value; if (!oldest) break; states.delete(oldest); }
  };

  function startGoogleOAuth(input: { redirectUri?: string; next?: string; now?: number } = {}):
    | { ok: true; authorizeUrl: string; state: string; expiresAt: number }
    | { ok: false; error: "google_oauth_not_configured" | "redirect_uri_not_allowed" | "invalid_next_path" } {
    const cfg = loadGoogleOAuthConfig(opts?.env);
    if (!cfg) return { ok: false, error: "google_oauth_not_configured" };
    const next = input.next === undefined ? "/" : input.next;
    if (!isSafeRelativeNextPath(next)) return { ok: false, error: "invalid_next_path" };
    const validatedRedirect = validateAllowedRedirectUri(input.redirectUri ?? cfg.redirectUri, cfg.allowedOrigins);
    if (!validatedRedirect) return { ok: false, error: "redirect_uri_not_allowed" };
    const now = input.now ?? Date.now();
    pruneStates(now);
    const state = randomBytes(24).toString("base64url"), codeVerifier = randomBytes(32).toString("base64url"), expiresAt = now + stateTtlMs;
    states.set(sha256Hex(state), { codeVerifier, redirectUri: validatedRedirect, next, expiresAt });
    const params = new URLSearchParams({
      client_id: cfg.clientId, redirect_uri: validatedRedirect, response_type: "code", scope: "openid email profile",
      state, code_challenge: computePkceS256(codeVerifier), code_challenge_method: "S256", prompt: "select_account",
    });
    return { ok: true, authorizeUrl: `${GOOGLE_OAUTH_AUTH_URL}?${params.toString()}`, state, expiresAt };
  }

  async function completeGoogleOAuth(input: {
    code: string; state: string; now?: number; fetcher?: typeof fetch; verifyIdToken?: GoogleIdTokenVerifier;
  }): Promise<{ ok: true; identity: GoogleVerifiedIdentity; next: string } | { ok: false; error: string }> {
    const cfg = loadGoogleOAuthConfig(opts?.env);
    if (!cfg) return { ok: false, error: "google_oauth_not_configured" };
    const now = input.now ?? Date.now();
    if (typeof input.state !== "string" || !input.state || typeof input.code !== "string" || !input.code) return { ok: false, error: "invalid_or_expired_state" };
    const stateKey = sha256Hex(input.state), saved = states.get(stateKey);
    states.delete(stateKey);
    if (!saved || now >= saved.expiresAt) return { ok: false, error: "invalid_or_expired_state" };

    const doFetch = input.fetcher ?? opts?.fetcher ?? fetch;
    const tokenRes = await doFetch(GOOGLE_OAUTH_TOKEN_URL, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        code: input.code, client_id: cfg.clientId, client_secret: cfg.clientSecret,
        redirect_uri: saved.redirectUri, grant_type: "authorization_code", code_verifier: saved.codeVerifier,
      }).toString(),
    });
    if (!tokenRes.ok) return { ok: false, error: "google_token_exchange_failed" };
    const tokenBody = await tokenRes.json().catch(() => null) as { id_token?: unknown } | null;
    const idToken = typeof tokenBody?.id_token === "string" ? tokenBody.id_token : "";
    if (!idToken) return { ok: false, error: "missing_id_token" };

    const verifier = input.verifyIdToken ?? opts?.verifyIdToken;
    const claims: GoogleIdTokenClaims | null = verifier
      ? await verifier(idToken, { clientId: cfg.clientId })
      : await (async () => {
          const r = await doFetch(GOOGLE_OAUTH_TOKENINFO_URL, {
            method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
            signal: AbortSignal.timeout(10_000),
            body: new URLSearchParams({ id_token: idToken }).toString(),
          });
          return r.ok ? (await r.json().catch(() => null) as GoogleIdTokenClaims | null) : null;
        })();
    if (!claims || typeof claims !== "object") return { ok: false, error: "invalid_id_token" };
    if (claims.aud !== cfg.clientId) return { ok: false, error: "invalid_id_token_audience" };
    if (!VALID_GOOGLE_ISSUERS.has(String(claims.iss ?? ""))) return { ok: false, error: "invalid_id_token_issuer" };
    const expNum = claims.exp === undefined || claims.exp === null || claims.exp === "" ? NaN : Number(claims.exp);
    if (!Number.isFinite(expNum) || expNum <= 0) return { ok: false, error: "invalid_id_token_exp" };
    if (expNum * 1000 <= now) return { ok: false, error: "id_token_expired" };
    if (claims.email_verified !== true && claims.email_verified !== "true") return { ok: false, error: "email_not_verified" };
    const sub = typeof claims.sub === "string" ? claims.sub.trim() : "", email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
    if (!sub) return { ok: false, error: "invalid_id_token_sub" };
    if (!email || !email.includes("@")) return { ok: false, error: "missing_email" };
    const name = typeof claims.name === "string" && claims.name.trim() ? claims.name.trim() : null;
    return { ok: true, identity: { provider: "google", providerSub: sub, email, name }, next: saved.next };
  }

  return { startGoogleOAuth, completeGoogleOAuth, pendingStates: () => states.size };
}
export type GoogleOAuthService = ReturnType<typeof createGoogleOAuthService>;
