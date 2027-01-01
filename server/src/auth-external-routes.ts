// #6949 PR-B (parent #6931) — HTTP routes for Google OAuth 2.0 (PKCE) & Phone SMS OTP
// login with dual-stack user_identities, #6952 quota/freeze guards, right-to-left
// COMMHUB_TRUSTED_PROXY_IPS IP extraction, and single-use auth_code exchange.
import { createHash, randomBytes } from "node:crypto";
import type { DbAdapter } from "./db-adapter.js";
import { generateId, hashPassword, hashToken } from "./db.js";
import { normalizePeerIp, getLoginClientIp, trustedProxyIps, LoginIpRateLimiter } from "./auth_login_guard.js";
import { createSocialOAuth } from "./auth-github-feishu.js";
import { oauthSettings, registrationMode } from "./admin-auth-settings.js";
import { resolveToken, createPersonalNetwork, preferredNetworkId, isAnetClientLabel, issueUserToken, type UserTokenKind } from "./auth.js";
import { isCloudMode, verifyCloudTurnstile } from "./cloud-onboarding.js";
import {
  bindUserIdentity, createAuthCodeStore, findUserIdentity, getAuthProvidersCapability,
  maskIdentityContact, type ExternalAuthProvider,
} from "./auth-identities.js";
import {
  createGoogleOAuthService, DEFAULT_GOOGLE_ALLOWED_ORIGIN, isSafeRelativeNextPath,
  loadGoogleOAuthConfig, type GoogleIdTokenVerifier,
} from "./auth-google.js";
import { createPhoneOtpService, type SmsSender } from "./auth-phone-otp.js";
import { checkNetworkCreationQuota, checkNetworkNotFrozen, isTenantQuotasEnabled, publicQuotaErrorBody } from "./tenant-quotas.js";
import { recordTenantQuotaDenial, TenantQuotaError } from "./tenant-rest.js";

export { ensureUserIdentitiesSchema as ensureAuthIdentitiesSchema } from "./auth-identities.js";

const NO_STORE_PRIVATE = { "Cache-Control": "private, no-store", Pragma: "no-cache" } as const;
const NO_STORE_PUBLIC = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;
const MAX_AUTH_BODY_BYTES = 16 * 1024;
const STATE_ORIGIN_TTL_MS = 10 * 60 * 1000;
const STATE_ORIGIN_MAX = 10_000;
const CTL_RE = /[\x00-\x1f\x7f]/;

const sha256Hex = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");
const jsonNoStore = (body: Record<string, unknown>, status = 200, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...NO_STORE_PRIVATE, ...extra } });

function cleanStr(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  return raw.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, maxLen) || null;
}

function tokenKindFor(kind: unknown, label: string | null): UserTokenKind {
  return kind === "cli" || (label && isAnetClientLabel(label)) ? "cli" : "login";
}

function formatPhoneDisplayName(e164: string): string {
  if (e164.startsWith("+86") && e164.length === 14) {
    const local = e164.slice(3);
    return `${local.slice(0, 3)}****${local.slice(-4)}`;
  }
  return maskIdentityContact("phone", e164) ?? "***";
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

function parseStrictOrigin(raw: string): string | null {
  const t = raw.trim();
  if (!t || CTL_RE.test(t)) return null;
  try {
    const u = new URL(t);
    if ((u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) || u.username || u.password) return null;
    if ((u.pathname && u.pathname !== "/") || u.search || u.hash) return null;
    return u.origin.toLowerCase();
  } catch { return null; }
}

function parseAllowedClientRedirectUri(raw: string, allowedOrigins: Set<string>): { origin: string; redirectUri: string } | null {
  const t = raw.trim();
  if (!t || CTL_RE.test(t)) return null;
  try {
    const u = new URL(t);
    if ((u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) || u.username || u.password || u.hash) return null;
    const origin = u.origin.toLowerCase();
    if (!allowedOrigins.has(origin)) return null;
    if (u.pathname !== "/login") return null;
    return { origin, redirectUri: `${u.origin}/login` };
  } catch { return null; }
}

function parseIpv4Uint32(raw: string): number | null {
  const parts = normalizePeerIp(raw).split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

function createTrustedProxyMatcher(raw: string | undefined): ((ip: string) => boolean) | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const exact = new Set<string>();
  const cidrs: Array<{ network: number; mask: number }> = [];
  for (const entry of trimmed.split(",")) {
    const item = entry.trim();
    if (!item) continue;
    if (item.includes("/")) {
      const slashParts = item.split("/");
      if (slashParts.length !== 2) continue;
      const [addrPart, bitsPart] = slashParts;
      if (!/^(?:0|[1-9]\d?)$/.test(bitsPart!)) continue;
      const bits = Number(bitsPart);
      if (bits < 0 || bits > 32) continue;
      const ipNum = parseIpv4Uint32(addrPart!);
      if (ipNum === null) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      cidrs.push({ network: (ipNum & mask) >>> 0, mask });
    } else {
      const norm = normalizePeerIp(item).toLowerCase();
      if (norm) exact.add(norm);
    }
  }
  if (exact.size === 0 && cidrs.length === 0) return null;
  return (rawIp: string): boolean => {
    const norm = normalizePeerIp(rawIp).toLowerCase();
    if (!norm) return false;
    if (exact.has(norm)) return true;
    const ipNum = parseIpv4Uint32(norm);
    return ipNum !== null && cidrs.some((c) => ((ipNum & c.mask) >>> 0) === c.network);
  };
}

/** Right-to-left XFF extraction aligned with COMMHUB_TRUSTED_PROXY_IPS (exact IP + IPv4 CIDR).
 *  Never trusts X-Forwarded-For / X-Real-IP unless direct peer matches a valid trusted entry. */
export function resolveExternalAuthClientIp(
  req: Request, peer: string | null | undefined, env: Record<string, string | undefined> = process.env,
): string {
  const direct = normalizePeerIp(peer);
  const isTrusted = createTrustedProxyMatcher(env.COMMHUB_TRUSTED_PROXY_IPS);
  if (!isTrusted || !direct || !isTrusted(direct)) return direct || "unknown";
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) {
    const hops = fwd.split(",").map((s) => normalizePeerIp(s)).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!isTrusted(hops[i]!)) return hops[i]!;
    }
    if (hops.length > 0) return hops[0]!;
  }
  return normalizePeerIp(req.headers.get("x-real-ip")) || direct || "unknown";
}

async function readSmallJsonBody(req: Request): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const cl = req.headers.get("content-length");
  if (cl !== null && Number(cl) > MAX_AUTH_BODY_BYTES) return { ok: false, status: 413, error: "payload_too_large" };
  const text = await req.text();
  if (Buffer.byteLength(text, "utf8") > MAX_AUTH_BODY_BYTES) return { ok: false, status: 413, error: "payload_too_large" };
  if (!text.trim()) return { ok: true, data: {} };
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ok: true, data: parsed as Record<string, unknown> }
      : { ok: false, status: 400, error: "invalid_json" };
  } catch { return { ok: false, status: 400, error: "invalid_json" }; }
}

export interface ExternalAuthUserView { user_id: string; username: string; display_name: string; email: string | null; role: string; }

function loadUserAndDefaultNetwork(db: DbAdapter, userId: string): { user: ExternalAuthUserView; networkId: string } | null {
  const user = db.get<ExternalAuthUserView>("SELECT user_id, username, display_name, email, role FROM users WHERE user_id = ?1 LIMIT 1", userId);
  if (!user) return null;
  const networkId = preferredNetworkId(db, userId);
  return networkId ? { user, networkId } : null;
}

function issueSessionToken(userId: string, tokenName: string, client: { label?: unknown; userAgent?: string | null; kind?: unknown }): string {
  const clientLabel = cleanStr(client.label, 64), userAgent = cleanStr(client.userAgent, 256);
  return issueUserToken(userId, tokenName, { kind: tokenKindFor(client.kind, clientLabel), clientLabel, userAgent }).token;
}

function isUniqueConstraintError(err: unknown): boolean {
  const code = (err as any)?.code, msg = String((err as any)?.message ?? err ?? "");
  return code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE" || /UNIQUE constraint failed|duplicate key value/i.test(msg);
}

function makeUsername(provider: ExternalAuthProvider, seed: string): string {
  if (provider === "github" || provider === "feishu") return provider + "_" + randomBytes(10).toString("hex");
  const base = provider === "google"
    ? seed.split("@")[0]!.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 14) || "user"
    : seed.replace(/\D/g, "").slice(-4) || "user";
  return `${provider === "google" ? "g" : "p"}_${base}_${randomBytes(4).toString("hex")}`;
}

type ProvisionResult =
  | { ok: true; user: ExternalAuthUserView; networkId: string; token: string; isNewUser: boolean }
  | { ok: false; status: number; body: Record<string, unknown> };

function findOrProvisionExternalUser(input: {
  db: DbAdapter; provider: ExternalAuthProvider; providerSub: string; contact: string;
  email: string | null; displayName: string; registrationClosed: () => boolean;
  client: { label?: unknown; userAgent?: string | null; kind?: unknown }; env?: NodeJS.ProcessEnv;
}): ProvisionResult {
  const { db, provider, providerSub, contact, email, displayName, client } = input;
  const env = input.env ?? process.env;
  const tokenName = provider + "-login";

  const loginExisting = (userId: string): ProvisionResult => {
    const account = db.get<{ status: string }>("SELECT status FROM users WHERE user_id = ?1", userId);
    if (account && account.status !== "active") return { ok: false, status: 403,
      body: { ok: false, error: account.status === "pending" ? "account_pending_approval" : "account_disabled" } };
    const loaded = loadUserAndDefaultNetwork(db, userId);
    if (!loaded) return { ok: false, status: 500, body: { ok: false, error: "identity_user_missing" } };
    if (isTenantQuotasEnabled(env)) {
      const frz = checkNetworkNotFrozen(db, loaded.networkId, env);
      if (!frz.ok) return { ok: false, status: 403, body: publicQuotaErrorBody(frz) };
    }
    return { ok: true, user: loaded.user, networkId: loaded.networkId, token: issueSessionToken(loaded.user.user_id, tokenName, client), isNewUser: false };
  };

  const preExisting = findUserIdentity(db, provider, providerSub);
  if (preExisting) return loginExisting(preExisting.user_id);
  if (input.registrationClosed()) return { ok: false, status: 403, body: { ok: false, error: "registration_closed" } };

  try {
    return db.transaction<ProvisionResult>(() => {
      const raced = findUserIdentity(db, provider, providerSub);
      if (raced) return loginExisting(raced.user_id);
      const userCount = db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM users");
      const role = (!userCount || Number(userCount.cnt) === 0) && !isCloudMode(env) ? "admin" : "user";
      const pending = role !== "admin" && registrationMode() === "approval";
      const userId = generateId("u"), username = makeUsername(provider, contact);
      const safeDisplay = cleanStr(displayName, 80) || username;
      db.run(
        "INSERT INTO users (user_id, username, password_hash, email, display_name, role, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        [userId, username, hashPassword(randomBytes(32).toString("hex")), email, safeDisplay, role, pending ? "pending" : "active"],
      );
      if (isTenantQuotasEnabled(env) && role !== "admin") {
        const netQuota = checkNetworkCreationQuota(db, { userId, env });
        if (!netQuota.ok) throw new TenantQuotaError(publicQuotaErrorBody(netQuota), netQuota);
      }
      const networkId = createPersonalNetwork(db, userId, username);
      if ((provider === "github" || provider === "feishu") && role !== "admin") {
        db.run("UPDATE network_members SET role = 'member', agent_access = 'granted', task_access = 'scoped' WHERE user_id = ?1 AND network_id = ?2", [userId, networkId]);
      }
      const bound = bindUserIdentity(db, { userId, provider, providerSub, contact });
      if (!bound.ok) throw new Error("identity_already_bound");
      if (pending) return { ok: false, status: 403, body: { ok: false, error: "account_pending_approval" } };
      return {
        ok: true,
        user: { user_id: userId, username, display_name: safeDisplay, email, role },
        networkId,
        token: issueSessionToken(userId, tokenName, client),
        isNewUser: true,
      };
    });
  } catch (err) {
    if (err instanceof TenantQuotaError) {
      if (err.quotaResult) recordTenantQuotaDenial(err.quotaResult);
      return { ok: false, status: 403, body: err.body };
    }
    if (isUniqueConstraintError(err) || String((err as any)?.message) === "identity_already_bound") {
      const winner = findUserIdentity(db, provider, providerSub);
      if (winner) return loginExisting(winner.user_id);
    }
    throw err;
  }
}

export interface ExternalAuthRouterDeps {
  db: DbAdapter;
  registrationClosed: () => boolean;
  logAudit?: (userId: string | null, username: string | null, action: string, targetType: string, targetId?: string, detail?: string, ip?: string) => void;
  env?: NodeJS.ProcessEnv;
  socialFetcher?: typeof fetch;
  googleFetcher?: typeof fetch;
  verifyGoogleIdToken?: GoogleIdTokenVerifier;
  smsSender?: SmsSender;
}

export function createExternalAuthRouter(deps: ExternalAuthRouterDeps) {
  const envOf = () => deps.env ?? process.env;
  const authCodeStore = createAuthCodeStore();
  // Separate budgets let a login finish even when new starts are throttled.
  const socialLimit = new LoginIpRateLimiter(60_000, 30);
  const social = createSocialOAuth(deps.socialFetcher);
  const stateRedirects = new Map<string, { origin: string; redirectUri: string; expiresAt: number }>();

  const envWithRedirectOrigin = (): Record<string, string | undefined> => {
    const rawEnv = envOf(), uri = rawEnv.GOOGLE_OAUTH_REDIRECT_URI?.trim();
    if (!uri) return rawEnv;
    try {
      const cbOrigin = new URL(uri).origin, existing = rawEnv.GOOGLE_OAUTH_ALLOWED_ORIGINS?.trim();
      return { ...rawEnv, GOOGLE_OAUTH_ALLOWED_ORIGINS: existing ? `${existing},${cbOrigin}` : cbOrigin };
    } catch { return rawEnv; }
  };

  const googleSvc = createGoogleOAuthService({
    env: new Proxy({} as Record<string, string | undefined>, { get: (_t, p: string) => envWithRedirectOrigin()[p] }),
    fetcher: deps.googleFetcher,
    verifyIdToken: deps.verifyGoogleIdToken,
  });
  const phoneSvc = createPhoneOtpService({
    sender: deps.smsSender,
    env: new Proxy({} as Record<string, string | undefined>, { get: (_t, p: string) => envOf()[p] }),
  });

  const pruneOrigins = (now: number) => {
    for (const [k, v] of stateRedirects) { if (now >= v.expiresAt) stateRedirects.delete(k); }
    while (stateRedirects.size >= STATE_ORIGIN_MAX) { const k = stateRedirects.keys().next().value; if (!k) break; stateRedirects.delete(k); }
  };

  async function handle(req: Request, url: URL, peerIp: string | null): Promise<Response | null> {
    const env = envOf();

    if (url.pathname === "/api/auth/providers" && req.method === "GET") {
      const cap = getAuthProvidersCapability(env);
      const github = { enabled: !!oauthSettings("github"), authorize_path: "/api/auth/github/start" };
      const config = oauthSettings("feishu");
      const feishu = { enabled: !!config, authorize_path: "/api/auth/feishu/start", domain: config?.domain ?? "feishu" };
      return Response.json({
        ok: true,
        registration_mode: registrationMode(),
        github, feishu,
        providers: [
          { id: "password", enabled: cap.password },
          { id: "google", enabled: cap.google.enabled, auth_url: cap.google.authorize_path },
          { id: "phone_otp", enabled: cap.phone_otp.enabled },
          { id: "github", enabled: github.enabled, auth_url: github.authorize_path },
          { id: "feishu", enabled: feishu.enabled, auth_url: feishu.authorize_path },
        ],
        password: cap.password,
        google: cap.google.enabled,
        phone_otp: cap.phone_otp.enabled,
        allowed_regions: cap.phone_otp.regions,
      }, { status: 200, headers: NO_STORE_PUBLIC });
    }

    const route = url.pathname.match(/^\/api\/auth\/(github|feishu)\/(start|callback)$/);
    if (route && req.method === "GET") {
      const provider = route[1] as "github" | "feishu";
      const callback = route[2] === "callback";
      // Do not opt into legacy trust-all forwarded headers on an unconfigured Hub.
      const ip = peerIp ? getLoginClientIp(req, peerIp, trustedProxyIps(env) ?? new Set()) : "unknown";
      const failure = (response: Response, reason: string) => {
        if (callback) deps.logAudit?.(null, null, provider + "_callback_failed", "auth", undefined,
          JSON.stringify({ status: response.status, reason }));
        return response;
      };
      const budget = socialLimit.check(route[2] + ":" + ip);
      if (!budget.allowed) return failure(jsonNoStore({ ok: false, error: "rate_limited" }, 429,
        { "Retry-After": String(Math.ceil((budget.retryAfterMs ?? 1000) / 1000)) }), "rate_limited");
      if (!callback) return social.start(provider, url, hubOrigin => {
        // Anchor same-origin to the configured public callback, never a client-supplied Host.
        const allowed = new Set([hubOrigin, DEFAULT_GOOGLE_ALLOWED_ORIGIN]);
        for (const list of [env.GOOGLE_OAUTH_ALLOWED_ORIGINS, env.COMMHUB_CORS_ORIGINS]) {
          for (const raw of (list ?? "").split(",")) {
            const origin = parseStrictOrigin(raw);
            if (origin && !origin.includes("*")) allowed.add(origin);
          }
        }
        const q = url.searchParams;
        if (q.getAll("redirect_uri").length + q.getAll("origin").length > 1 || q.getAll("next").length > 1) return null;
        const raw = q.get("redirect_uri") ?? (q.has("origin") ? q.get("origin") + "/login" : hubOrigin + "/login");
        const parsed = parseAllowedClientRedirectUri(raw, allowed);
        return parsed?.redirectUri === raw ? raw : null;
      });
      try {
        const verified = await social.callback(provider, req, url);
        if (verified instanceof Response) {
          const { error } = await verified.clone().json() as { error: string };
          const safe = ["invalid_or_expired_state", "invalid_oauth_code", "redirect_uri_not_allowed",
            "oauth_not_configured", "oauth_reconfiguration_required", "oauth_upstream_failed"];
          return failure(verified, safe.includes(error) ? error : "verification_failed");
        }
        // Provider emails, names and login handles are neither principals nor trusted profile data.
        const result = findOrProvisionExternalUser({
          db: deps.db, provider, providerSub: verified.providerSub, contact: "", email: null, displayName: "",
          registrationClosed: deps.registrationClosed, client: { userAgent: req.headers.get("user-agent") }, env,
        });
        if (!result.ok) return failure(jsonNoStore(result.body, result.status), "provision_denied");
        const userId = result.user.user_id;
        deps.logAudit?.(userId, null, provider + (result.isNewUser ? "_register" : "_login"), "user", userId);
        const issued = authCodeStore.issue({ userId, networkId: result.networkId, token: result.token, provider, isNewUser: result.isNewUser });
        const target = new URL(verified.redirect);
        target.searchParams.set("auth_code", issued.code);
        target.searchParams.set("next", verified.next);
        return new Response(null, { status: 302, headers: { ...NO_STORE_PRIVATE, "Referrer-Policy": "no-referrer", Location: target.href } });
      } catch { return failure(jsonNoStore({ ok: false, error: "oauth_login_failed" }, 500), "login_failed"); }
    }

    if (url.pathname === "/api/auth/google/start" && req.method === "GET") {
      const cfg = loadGoogleOAuthConfig(env);
      if (!cfg) return jsonNoStore({ ok: false, error: "google_oauth_not_configured" }, 503);
      const next = url.searchParams.get("next") ?? "/";
      if (!isSafeRelativeNextPath(next)) return jsonNoStore({ ok: false, error: "invalid_next_path" }, 400);
      const allowedFrontend = new Set(cfg.allowedOrigins);
      const reqOrigin = parseStrictOrigin(url.origin);
      if (reqOrigin) allowedFrontend.add(reqOrigin);

      const rawRedirectParam = url.searchParams.get("redirect_uri");
      const rawOriginParam = url.searchParams.get("origin");
      let clientRedirect: { origin: string; redirectUri: string };
      if (rawRedirectParam !== null && rawRedirectParam.trim() !== "") {
        const parsed = parseAllowedClientRedirectUri(rawRedirectParam, allowedFrontend);
        if (!parsed) return jsonNoStore({ ok: false, error: "redirect_uri_not_allowed" }, 400);
        clientRedirect = parsed;
      } else if (rawOriginParam !== null && rawOriginParam.trim() !== "") {
        const parsed = parseStrictOrigin(rawOriginParam);
        if (!parsed || !allowedFrontend.has(parsed)) return jsonNoStore({ ok: false, error: "origin_not_allowed" }, 400);
        clientRedirect = { origin: parsed, redirectUri: `${parsed}/login` };
      } else {
        const firstConfigured = (env.GOOGLE_OAUTH_ALLOWED_ORIGINS ?? "").split(",").map(parseStrictOrigin).find(Boolean);
        const origin = firstConfigured ?? DEFAULT_GOOGLE_ALLOWED_ORIGIN;
        clientRedirect = { origin, redirectUri: `${origin}/login` };
      }
      const started = googleSvc.startGoogleOAuth({ next });
      if (!started.ok) return jsonNoStore({ ok: false, error: started.error }, started.error === "google_oauth_not_configured" ? 503 : 400);
      const now = Date.now();
      pruneOrigins(now);
      stateRedirects.set(sha256Hex(started.state), { ...clientRedirect, expiresAt: now + STATE_ORIGIN_TTL_MS });
      return new Response(null, { status: 302, headers: { Location: started.authorizeUrl, ...NO_STORE_PUBLIC } });
    }

    if (url.pathname === "/api/auth/google/callback" && req.method === "GET") {
      if (url.searchParams.get("error")) return jsonNoStore({ ok: false, error: "google_oauth_denied" }, 400);
      const code = url.searchParams.get("code") ?? "", state = url.searchParams.get("state") ?? "";
      const stateKey = state ? sha256Hex(state) : "", savedRedirect = stateKey ? stateRedirects.get(stateKey) : undefined;
      if (stateKey) stateRedirects.delete(stateKey);
      const completed = await googleSvc.completeGoogleOAuth({ code, state });
      if (!completed.ok) {
        const status = completed.error === "google_oauth_not_configured" ? 503 : completed.error === "google_token_exchange_failed" ? 502 : 400;
        return jsonNoStore({ ok: false, error: completed.error }, status);
      }
      const target = savedRedirect && Date.now() < savedRedirect.expiresAt
        ? savedRedirect
        : { origin: DEFAULT_GOOGLE_ALLOWED_ORIGIN, redirectUri: `${DEFAULT_GOOGLE_ALLOWED_ORIGIN}/login` };
      const provisioned = findOrProvisionExternalUser({
        db: deps.db, provider: "google", providerSub: completed.identity.providerSub, contact: completed.identity.email,
        email: completed.identity.email, displayName: completed.identity.name || completed.identity.email.split("@")[0] || "Google User",
        registrationClosed: deps.registrationClosed, client: { userAgent: req.headers.get("user-agent") }, env,
      });
      if (!provisioned.ok) return jsonNoStore(provisioned.body, provisioned.status);
      deps.logAudit?.(provisioned.user.user_id, provisioned.user.username, provisioned.isNewUser ? "google_register" : "google_login", "user", provisioned.user.user_id);
      const issued = authCodeStore.issue({ userId: provisioned.user.user_id, networkId: provisioned.networkId, token: provisioned.token, provider: "google", isNewUser: provisioned.isNewUser });
      const redirectUrl = new URL(target.redirectUri);
      if (redirectUrl.origin.toLowerCase() !== target.origin.toLowerCase()) return jsonNoStore({ ok: false, error: "origin_not_allowed" }, 400);
      redirectUrl.searchParams.set("auth_code", issued.code);
      redirectUrl.searchParams.set("next", completed.next);
      return new Response(null, { status: 302, headers: { Location: redirectUrl.toString(), ...NO_STORE_PRIVATE } });
    }

    if (url.pathname === "/api/auth/exchange" && req.method === "POST") {
      const parsed = await readSmallJsonBody(req);
      if (!parsed.ok) return jsonNoStore({ ok: false, error: parsed.error }, parsed.status);
      const rawCode = typeof parsed.data.auth_code === "string" ? parsed.data.auth_code.trim() : (typeof parsed.data.code === "string" ? parsed.data.code.trim() : "");
      const consumed = authCodeStore.consume(rawCode);
      if (!consumed.ok) return jsonNoStore({ ok: false, error: consumed.error }, 401);
      const loaded = loadUserAndDefaultNetwork(deps.db, consumed.payload.userId);
      if (!loaded || !resolveToken(consumed.payload.token)) return jsonNoStore({ ok: false, error: "invalid_or_expired_auth_code" }, 401);
      if (consumed.payload.provider === "github" || consumed.payload.provider === "feishu") {
        if (consumed.payload.isNewUser && loaded.user.role !== "admin" && registrationMode() !== "open") {
          deps.db.run("DELETE FROM api_tokens WHERE token_hash = ?1", [hashToken(consumed.payload.token)]);
          return jsonNoStore({ ok: false, error: "registration_policy_changed" }, 403);
        }
        loaded.user.email = null;
      }
      if (isTenantQuotasEnabled(env)) {
        const frz = checkNetworkNotFrozen(deps.db, consumed.payload.networkId, env);
        if (!frz.ok) {
          try { deps.db.run("DELETE FROM api_tokens WHERE token_hash = ?1", [hashToken(consumed.payload.token)]); } catch {}
          return jsonNoStore(publicQuotaErrorBody(frz), 403);
        }
      }
      return jsonNoStore({
        ok: true, token: consumed.payload.token, user: loaded.user, network_id: consumed.payload.networkId,
        provider: consumed.payload.provider, is_new_user: Boolean(consumed.payload.isNewUser),
      });
    }

    if (url.pathname === "/api/auth/phone/send-code" && req.method === "POST") {
      const parsed = await readSmallJsonBody(req);
      if (!parsed.ok) return jsonNoStore({ ok: false, error: parsed.error }, parsed.status);
      const clientIp = resolveExternalAuthClientIp(req, peerIp, env);
      if (env.COMMHUB_PHONE_OTP_TURNSTILE_ENABLED?.trim() === "1") {
        if (!env.COMMHUB_TURNSTILE_SECRET?.trim()) return jsonNoStore({ ok: false, error: "turnstile_not_configured" }, 503);
        const turnstile = await verifyCloudTurnstile({ body: parsed.data, remoteIp: clientIp, env: { ...env, COMMHUB_CLOUD_MODE: "1" } });
        if (!turnstile.ok) return jsonNoStore({ ok: false, error: turnstile.error }, turnstile.status);
      }
      const phone = typeof parsed.data.phone === "string" ? parsed.data.phone : "";
      const countryCode = typeof parsed.data.country_code === "string" ? parsed.data.country_code : undefined;
      const sent = await phoneSvc.sendCode({ phone, countryCode, clientIp });
      if (!sent.ok) {
        const extra: Record<string, string> = sent.status === 429 && sent.retry_after_ms
          ? { "Retry-After": String(Math.ceil(sent.retry_after_ms / 1000)) } : {};
        return jsonNoStore({ ok: false, error: sent.error, ...(sent.retry_after_ms !== undefined ? { retry_after_ms: sent.retry_after_ms } : {}) }, sent.status, extra);
      }
      return jsonNoStore(sent);
    }

    if (url.pathname === "/api/auth/phone/verify" && req.method === "POST") {
      const parsed = await readSmallJsonBody(req);
      if (!parsed.ok) return jsonNoStore({ ok: false, error: parsed.error }, parsed.status);
      const phone = typeof parsed.data.phone === "string" ? parsed.data.phone : "";
      const countryCode = typeof parsed.data.country_code === "string" ? parsed.data.country_code : undefined;
      const code = typeof parsed.data.code === "string" ? parsed.data.code.trim() : "";
      const verified = phoneSvc.verifyCode({ phone, countryCode, code });
      if (!verified.ok) {
        return jsonNoStore({ ok: false, error: verified.error, ...(verified.remaining_attempts !== undefined ? { remaining_attempts: verified.remaining_attempts } : {}) }, verified.status);
      }
      const provisioned = findOrProvisionExternalUser({
        db: deps.db, provider: "phone", providerSub: verified.identity.providerSub, contact: verified.identity.phoneE164,
        email: null, displayName: formatPhoneDisplayName(verified.identity.phoneE164), registrationClosed: deps.registrationClosed,
        client: { label: parsed.data.client_label, userAgent: req.headers.get("user-agent"), kind: parsed.data.client_kind }, env,
      });
      if (!provisioned.ok) return jsonNoStore(provisioned.body, provisioned.status);
      deps.logAudit?.(provisioned.user.user_id, provisioned.user.username, provisioned.isNewUser ? "phone_register" : "phone_login", "user", provisioned.user.user_id);
      return jsonNoStore({ ok: true, token: provisioned.token, user: provisioned.user, network_id: provisioned.networkId, is_new_user: provisioned.isNewUser });
    }

    return null;
  }

  return { handle };
}
