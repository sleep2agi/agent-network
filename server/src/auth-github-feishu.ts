import { createHash, randomBytes } from "node:crypto";
import { oauthSettings } from "./admin-auth-settings.js";
import { isSafeRelativeNextPath } from "./auth-google.js";
import { decryptSecret } from "./vault.js";

type Provider = "github" | "feishu";
type Config = NonNullable<ReturnType<typeof oauthSettings>>;
type Pending = {
  provider: Provider; configHash: string; redirect: string; next: string;
  verifier: string; browserHash: string; expires: number;
};
type Verified = { providerSub: string; redirect: string; next: string };
const hash = (s: string) => createHash("sha256").update(s);
const random = () => randomBytes(32).toString("base64url");
const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
const fail = (error: string, status = 400) => Response.json({ ok: false, error }, { status, headers });
const unavailable = () => fail("oauth_not_configured", 503);

function endpoints(provider: Provider, cfg: Config) {
  if (provider === "github") return {
    authorize: "https://github.com/login/oauth/authorize",
    token: "https://github.com/login/oauth/access_token",
    profile: "https://api.github.com/user",
  };
  const host = cfg.domain === "lark" ? "larksuite.com" : "feishu.cn";
  return {
    authorize: `https://accounts.${host}/open-apis/authen/v1/authorize`,
    token: `https://open.${host}/open-apis/authen/v2/oauth/token`,
    profile: `https://open.${host}/open-apis/authen/v1/user_info`,
  };
}

async function identity(fetcher: typeof fetch, provider: Provider, cfg: Config,
    secret: string, code: string, verifier: string): Promise<string> {
  const urls = endpoints(provider, cfg);
  const github = provider === "github";
  const credentials = { client_id: cfg.id, client_secret: secret, code, redirect_uri: cfg.callback,
    grant_type: "authorization_code", code_verifier: verifier };
  async function request(url: string, init: RequestInit) {
    const res = await fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!res.ok || res.redirected) throw new Error("oauth_http_error");
    const value = await res.json() as Record<string, unknown>;
    if (!value || value.error || (!github && value.code !== 0)) throw new Error("oauth_provider_error");
    return value;
  }
  const token = await request(urls.token, {
    method: "POST", headers: { Accept: "application/json",
      "Content-Type": github ? "application/x-www-form-urlencoded" : "application/json" },
    body: github ? new URLSearchParams(credentials).toString() : JSON.stringify(credentials),
  });
  if (typeof token.access_token !== "string" || !/^[!-~]{1,8192}$/.test(token.access_token)) throw new Error("invalid_token");
  const profile = await request(urls.profile, { headers: {
    Accept: "application/json", Authorization: "Bearer " + token.access_token, "User-Agent": "ANet-Hub",
  } });
  if (github) {
    if (typeof profile.id !== "number" || !Number.isSafeInteger(profile.id) || profile.id <= 0) throw new Error("invalid_id");
    return String(profile.id);
  }
  const openId = (profile.data as Record<string, unknown>)?.open_id;
  if (typeof openId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(openId)) throw new Error("invalid_id");
  return `${cfg.domain}:${cfg.id}:${openId}`;
}

export function createSocialOAuth(fetcher: typeof fetch = fetch) {
  const states = new Map<string, Pending>();
  const stamp = (cfg: Config) => hash(JSON.stringify(cfg)).digest("hex");

  function start(provider: Provider, url: URL, clientRedirect: (origin: string) => string | null) {
    const cfg = oauthSettings(provider);
    if (!cfg) return unavailable();
    const redirect = clientRedirect(new URL(cfg.callback).origin);
    if (!redirect) return fail("redirect_uri_not_allowed");
    const next = url.searchParams.get("next") ?? "/";
    if (!isSafeRelativeNextPath(next) || /%(?:2f|5c|0a|0d)/i.test(next)) return fail("invalid_next_path");
    const browser = random(), state = random(), verifier = random(), key = hash(state).digest("hex");
    const challenge = hash(verifier).digest("base64url");
    const now = Date.now();
    for (const [k, entry] of states) {
      if (entry.expires > now && states.size < 10_000) break;
      states.delete(k);
    }
    states.set(key, { provider, configHash: stamp(cfg), redirect, next, verifier, browserHash: hash(browser).digest("hex"), expires: now + 600_000 });
    const location = new URL(endpoints(provider, cfg).authorize);
    location.search = new URLSearchParams({ client_id: cfg.id, redirect_uri: cfg.callback,
      response_type: "code", state, code_challenge: challenge, code_challenge_method: "S256" }).toString();
    if (provider === "github") location.searchParams.set("scope", "read:user");
    // Bind each flow to its initiating browser. The verifier stays on the Hub.
    const secure = new URL(cfg.callback).protocol === "https:" ? "; Secure" : "";
    const cookie = `anet_pkce_${key}=${browser}; Path=/api/auth/${provider}/callback; HttpOnly; SameSite=Lax; Max-Age=600${secure}`;
    return new Response(null, { status: 302, headers: { ...headers, Location: location.href, "Set-Cookie": cookie } });
  }

  async function callback(provider: Provider, req: Request, url: URL): Promise<Response | Verified> {
    const q = url.searchParams;
    const key = hash(q.get("state") ?? "").digest("hex");
    const entry = states.get(key);
    states.delete(key);
    const cfg = oauthSettings(provider);
    if (!cfg) return unavailable();
    const prefix = "anet_pkce_" + key + "=";
    const browser = req.headers.get("cookie")?.split(/;\s*/).find(v => v.startsWith(prefix))?.slice(prefix.length);
    if (!entry || q.getAll("state").length !== 1 || entry.provider !== provider || entry.expires <= Date.now() ||
        entry.configHash !== stamp(cfg) || !entry.verifier || !browser || hash(browser).digest("hex") !== entry.browserHash)
      return fail("invalid_or_expired_state");
    if (q.has("redirect_uri") || q.has("origin") || q.has("next")) return fail("redirect_uri_not_allowed");
    const code = q.get("code");
    if (q.has("error") || !code || q.getAll("code").length !== 1 || !/^[!-~]{1,4096}$/.test(code)) return fail("invalid_oauth_code");
    let secret: string;
    try {
      const { ciphertext, iv, tag } = cfg.sealed;
      secret = decryptSecret({ ciphertext: Buffer.from(ciphertext, "base64"), iv: Buffer.from(iv, "base64"), tag: Buffer.from(tag, "base64") });
      if (!secret) return unavailable();
    } catch { return fail("oauth_reconfiguration_required", 503); }
    try {
      const providerSub = await identity(fetcher, provider, cfg, secret, code, entry.verifier);
      const current = oauthSettings(provider);
      if (!current || stamp(current) !== entry.configHash) return unavailable();
      return { providerSub, redirect: entry.redirect, next: entry.next };
    } catch { return fail("oauth_upstream_failed", 502); }
  }
  return { start, callback };
}
