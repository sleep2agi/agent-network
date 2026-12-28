// #6954 (parent #6931) — Dual-stack (SQLite + PG) dedicated per-network subdomains
// (*.hub.anet.sh), 57-slug reservation filter, Host-level tenant isolation, and custom rename.
import { randomInt } from "node:crypto";
import type { DbAdapter } from "./db-adapter.js";
import {
  checkNetworkNotFrozen,
  isTenantQuotasEnabled,
  publicQuotaErrorBody,
  resolveNetworkTier,
} from "./tenant-quotas.js";

export const NETWORK_SUBDOMAINS_TABLE_NAME = "network_subdomains";
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{2,28})[a-z0-9]$/;
const BASE_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const RAND_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const NO_STORE_PRIVATE = { "Cache-Control": "private, no-store", Pragma: "no-cache" } as const;

// Complete 57 reserved subdomain slugs (infrastructure, auth, billing, brand, test).
export const RESERVED_TENANT_SLUGS = new Set<string>([
  "www", "api", "app", "hub", "cloud", "relay", "platform", "dash", "dashboard", "admin",
  "root", "system", "auth", "login", "oauth", "sso", "mail", "smtp", "imap", "pop",
  "ftp", "ssh", "cdn", "static", "assets", "files", "media", "img", "images", "docs",
  "doc", "help", "support", "status", "health", "metrics", "billing", "pay", "plan", "plans",
  "pricing", "store", "shop", "blog", "news", "dev", "staging", "stage", "test", "beta",
  "alpha", "demo", "sandbox", "local", "localhost", "anet", "commhub",
]);

export interface NetworkSubdomainRow {
  network_id: string;
  slug: string;
  customized: number | boolean;
  created_at: string;
  updated_at: string;
}

export interface NetworkSubdomainInfo {
  network_id: string;
  slug: string;
  customized: boolean;
  hub_url: string | null;
}

export const NETWORK_SUBDOMAINS_SCHEMA_DDL = `CREATE TABLE IF NOT EXISTS network_subdomains (
  network_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  customized INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;

export const NETWORK_SUBDOMAINS_SQL = {
  findByNetworkId: "SELECT network_id, slug, customized, created_at, updated_at FROM network_subdomains WHERE network_id = ?1 LIMIT 1",
  findBySlug: "SELECT network_id, slug, customized, created_at, updated_at FROM network_subdomains WHERE slug = ?1 LIMIT 1",
  insert: "INSERT INTO network_subdomains (network_id, slug, customized, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
  upsertCustom: `INSERT INTO network_subdomains (network_id, slug, customized, created_at, updated_at)
    VALUES (?1, ?2, 1, ?3, ?3)
    ON CONFLICT(network_id) DO UPDATE SET slug = excluded.slug, customized = 1, updated_at = excluded.updated_at`,
} as const;

export function ensureNetworkSubdomainsSchema(db: DbAdapter): void {
  db.exec(NETWORK_SUBDOMAINS_SCHEMA_DDL);
}

export function getTenantSubdomainBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.COMMHUB_TENANT_SUBDOMAIN_BASE?.trim().toLowerCase().replace(/^\.+|\.+$/g, "") ?? "";
  return raw && BASE_DOMAIN_RE.test(raw) ? raw : null;
}

export function isTenantSubdomainsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return getTenantSubdomainBase(env) !== null;
}

export function buildTenantHubUrl(slug: string, base: string): string {
  return `https://${slug}.${base}`;
}

export function validateTenantSlug(raw: unknown): { ok: true; slug: string } | { ok: false; error: "invalid_slug"; reason: string } {
  if (typeof raw !== "string") return { ok: false, error: "invalid_slug", reason: "must_be_string" };
  const slug = raw.trim().toLowerCase();
  if (!SLUG_RE.test(slug) || slug.includes("--")) return { ok: false, error: "invalid_slug", reason: "format" };
  if (RESERVED_TENANT_SLUGS.has(slug)) return { ok: false, error: "invalid_slug", reason: "reserved" };
  return { ok: true, slug };
}

function isUniqueErr(err: unknown): boolean {
  const code = (err as any)?.code, msg = String((err as any)?.message ?? err ?? "");
  return code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE" || /UNIQUE constraint failed|duplicate key value/i.test(msg);
}

function randomSlugSuffix(len = 6): string {
  let out = "";
  for (let i = 0; i < len; i++) out += RAND_ALPHABET[randomInt(0, RAND_ALPHABET.length)];
  return out;
}

function sanitizePrefix(hint: string | null | undefined): string {
  const clean = (hint ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 16).replace(/-+$/g, "");
  return clean.length >= 2 && !clean.includes("--") && !RESERVED_TENANT_SLUGS.has(clean) ? clean : "net";
}

function toInfo(row: NetworkSubdomainRow, base: string | null): NetworkSubdomainInfo {
  return {
    network_id: row.network_id,
    slug: row.slug,
    customized: row.customized === 1 || row.customized === true,
    hub_url: base ? buildTenantHubUrl(row.slug, base) : null,
  };
}

export function findNetworkSubdomainBySlug(db: DbAdapter, slug: string): NetworkSubdomainRow | null {
  return db.get<NetworkSubdomainRow>(NETWORK_SUBDOMAINS_SQL.findBySlug, slug.trim().toLowerCase()) ?? null;
}

export function ensureNetworkSubdomain(
  db: DbAdapter,
  networkId: string,
  hint?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): NetworkSubdomainInfo {
  const base = getTenantSubdomainBase(env);
  const existing = db.get<NetworkSubdomainRow>(NETWORK_SUBDOMAINS_SQL.findByNetworkId, networkId);
  if (existing) return toInfo(existing, base);

  const prefix = sanitizePrefix(hint);
  const nowIso = new Date().toISOString();
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = `${prefix}-${randomSlugSuffix(6)}`;
    if (!validateTenantSlug(candidate).ok) continue;
    try {
      db.run(NETWORK_SUBDOMAINS_SQL.insert, [networkId, candidate, 0, nowIso, nowIso]);
      return { network_id: networkId, slug: candidate, customized: false, hub_url: base ? buildTenantHubUrl(candidate, base) : null };
    } catch (err) {
      if (!isUniqueErr(err)) throw err;
      const raced = db.get<NetworkSubdomainRow>(NETWORK_SUBDOMAINS_SQL.findByNetworkId, networkId);
      if (raced) return toInfo(raced, base);
    }
  }
  throw new Error("subdomain_allocation_failed");
}

export function updateNetworkSubdomain(
  db: DbAdapter,
  networkId: string,
  newSlug: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ({ ok: true } & NetworkSubdomainInfo) | { ok: false; status: 400 | 409; error: "invalid_slug" | "slug_taken" } {
  const checked = validateTenantSlug(newSlug);
  if (!checked.ok) return { ok: false, status: 400, error: "invalid_slug" };
  const base = getTenantSubdomainBase(env);
  const nowIso = new Date().toISOString();
  try {
    return db.transaction(() => {
      const taken = db.get<NetworkSubdomainRow>(NETWORK_SUBDOMAINS_SQL.findBySlug, checked.slug);
      if (taken && taken.network_id !== networkId) return { ok: false as const, status: 409 as const, error: "slug_taken" as const };
      db.run(NETWORK_SUBDOMAINS_SQL.upsertCustom, [networkId, checked.slug, nowIso]);
      return { ok: true as const, network_id: networkId, slug: checked.slug, customized: true, hub_url: base ? buildTenantHubUrl(checked.slug, base) : null };
    });
  } catch (err) {
    if (isUniqueErr(err)) return { ok: false, status: 409, error: "slug_taken" };
    throw err;
  }
}

export function stripHostPort(hostHeader: string | null | undefined): string | null {
  const raw = (hostHeader ?? "").trim().toLowerCase();
  if (!raw || raw.startsWith("[")) return null;
  const host = raw.split(":")[0]!.replace(/\.+$/, "");
  return host || null;
}

/** Returns extracted `<slug>` when Host matches `<slug>.<base>`; null when not under `<base>`. */
export function extractTenantSlugFromHost(hostHeader: string | null | undefined, base: string | null): string | null {
  if (!base) return null;
  const host = stripHostPort(hostHeader);
  if (!host) return null;
  const suffix = `.${base}`;
  if (!host.endsWith(suffix) || host.length <= suffix.length) return null;
  return host.slice(0, -suffix.length);
}

/** Allows exact same-origin `https://<reqHost>` when `<reqHost>` is a valid `<slug>.<base>`. */
export function isSameTenantSubdomainOrigin(
  normalizedOrigin: string | null,
  reqHostHeader: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!normalizedOrigin) return false;
  const base = getTenantSubdomainBase(env);
  if (!base) return false;
  const reqHost = stripHostPort(reqHostHeader);
  const slug = extractTenantSlugFromHost(reqHost, base);
  if (!slug || !reqHost || slug.includes(".")) return false;
  return normalizedOrigin === `https://${reqHost}`;
}

export function isTenantHostPublicPath(pathname: string): boolean {
  return pathname === "/health"
    || pathname === "/api/hub/capabilities"
    || pathname === "/api/auth/providers"
    || pathname === "/api/auth/login"
    || pathname === "/api/auth/register"
    || pathname === "/api/auth/exchange"
    || pathname === "/api/auth/pair/redeem"
    || pathname.startsWith("/api/auth/google/")
    || pathname.startsWith("/api/auth/phone/");
}

export async function extractExplicitNetworkId(req: Request, url: URL): Promise<string | null> {
  const qNet = url.searchParams.get("network_id")?.trim();
  if (qNet) return qNet;
  const hNet = (req.headers.get("x-anet-network-id") ?? req.headers.get("x-network-id"))?.trim();
  if (hNet) return hNet;
  const obsMatch = url.pathname.match(/^\/events\/network\/([^/]+)$/);
  if (obsMatch) { try { return decodeURIComponent(obsMatch[1]!); } catch { return obsMatch[1]!; } }
  const netPathMatch = url.pathname.match(/^\/api\/networks\/([^/]+)(?:\/|$)/);
  if (netPathMatch && netPathMatch[1] !== "join") {
    try { return decodeURIComponent(netPathMatch[1]!); } catch { return netPathMatch[1]!; }
  }
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  if ((req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE") && ct.includes("application/json")) {
    try {
      const parsed = await req.clone().json() as any;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (typeof parsed.network_id === "string" && parsed.network_id.trim()) return parsed.network_id.trim();
        const mcpNet = parsed?.params?.arguments?.network_id;
        if (typeof mcpNet === "string" && mcpNet.trim()) return mcpNet.trim();
      }
    } catch { /* let downstream handler report invalid JSON */ }
  }
  return null;
}

export async function handlePatchNetworkSubdomain(deps: {
  req: Request;
  networkId: string;
  rawToken: string | null;
  db: DbAdapter;
  resolveToken: (token: string) => { user: { user_id: string; role: string }; networkId: string | null } | null;
  getUserNetworkRole: (userId: string, networkId: string) => string | null;
  env?: NodeJS.ProcessEnv;
}): Promise<Response> {
  const env = deps.env ?? process.env;
  if (!isTenantSubdomainsEnabled(env)) {
    return Response.json({ ok: false, error: "subdomains_disabled" }, { status: 404, headers: NO_STORE_PRIVATE });
  }
  if (!deps.rawToken) return Response.json({ ok: false, error: "auth_required" }, { status: 401, headers: NO_STORE_PRIVATE });
  const resolved = deps.resolveToken(deps.rawToken);
  if (!resolved) return Response.json({ ok: false, error: "invalid_token" }, { status: 401, headers: NO_STORE_PRIVATE });
  if (resolved.networkId) return Response.json({ ok: false, error: "user_token_required" }, { status: 403, headers: NO_STORE_PRIVATE });

  const netRow = deps.db.get<{ owner_id: string }>("SELECT owner_id FROM networks WHERE network_id = ?1 LIMIT 1", deps.networkId);
  if (!netRow) return Response.json({ ok: false, error: "network_not_found" }, { status: 404, headers: NO_STORE_PRIVATE });
  const role = deps.getUserNetworkRole(resolved.user.user_id, deps.networkId);
  if (netRow.owner_id !== resolved.user.user_id && role !== "owner") {
    return Response.json({ ok: false, error: "owner_required" }, { status: 403, headers: NO_STORE_PRIVATE });
  }
  if (isTenantQuotasEnabled(env)) {
    const freeze = checkNetworkNotFrozen(deps.db, deps.networkId, env);
    if (!freeze.ok) return Response.json(publicQuotaErrorBody(freeze), { status: 403, headers: NO_STORE_PRIVATE });
    if (resolveNetworkTier(deps.db, deps.networkId) === "free") {
      return Response.json({ ok: false, error: "pro_required" }, { status: 403, headers: NO_STORE_PRIVATE });
    }
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await deps.req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: NO_STORE_PRIVATE });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return Response.json({ ok: false, error: "invalid_json" }, { status: 400, headers: NO_STORE_PRIVATE });
  }

  const res = updateNetworkSubdomain(deps.db, deps.networkId, body.slug, env);
  if (!res.ok) return Response.json({ ok: false, error: res.error }, { status: res.status, headers: NO_STORE_PRIVATE });
  return Response.json(res, { status: 200, headers: NO_STORE_PRIVATE });
}
