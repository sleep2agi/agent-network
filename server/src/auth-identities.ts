// #6949 PR-A — Dual-stack (SQLite + PG) external identity bindings, 60s single-use auth_code store, and capability probe.
import { createHash, randomBytes } from "node:crypto";
import type { DbAdapter } from "./db-adapter.js";

export const USER_IDENTITIES_TABLE_NAME = "user_identities", DEFAULT_AUTH_CODE_TTL_MS = 60_000;
export const DEFAULT_PHONE_OTP_REGIONS = ["+86", "+1", "+852", "+65"] as const;
export type ExternalAuthProvider = "google" | "phone" | "github" | "feishu";
export interface UserIdentityRow { id: string; user_id: string; provider: ExternalAuthProvider; provider_sub: string; email_or_phone_masked: string | null; created_at: string; }
export interface AuthProvidersCapability { password: true; google: { enabled: boolean; authorize_path: "/api/auth/google/start" }; phone_otp: { enabled: boolean; regions: string[] }; }
export interface AuthCodePayload { userId: string; networkId: string; token: string; provider: ExternalAuthProvider; isNewUser?: boolean; }

export const USER_IDENTITIES_SCHEMA_DDL = `CREATE TABLE IF NOT EXISTS user_identities (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, provider TEXT NOT NULL,
  provider_sub TEXT NOT NULL, email_or_phone_masked TEXT, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_identities_provider_sub ON user_identities(provider, provider_sub);
CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id);`;

export const USER_IDENTITIES_SQL = {
  findByProviderSub: "SELECT id, user_id, provider, provider_sub, email_or_phone_masked, created_at FROM user_identities WHERE provider = ?1 AND provider_sub = ?2 LIMIT 1",
  listByUser: "SELECT id, user_id, provider, provider_sub, email_or_phone_masked, created_at FROM user_identities WHERE user_id = ?1 ORDER BY created_at ASC",
  insert: "INSERT INTO user_identities (id, user_id, provider, provider_sub, email_or_phone_masked, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
  deleteByUser: "DELETE FROM user_identities WHERE user_id = ?1",
} as const;

export const ensureUserIdentitiesSchema = (db: DbAdapter): void => { db.exec(USER_IDENTITIES_SCHEMA_DDL); };

export function maskIdentityContact(provider: ExternalAuthProvider, value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  if (provider === "google") {
    const at = v.indexOf("@");
    return at <= 0 ? "***" : `${v.slice(0, Math.min(2, at))}***${v.slice(at)}`;
  }
  const d = v.replace(/[^\d+]/g, "");
  if (d.length <= 4) return "***";
  const prefix = d.startsWith("+86") ? "+86" : d.slice(0, Math.min(3, d.length - 4));
  return `${prefix}***${d.slice(-4)}`;
}

export const findUserIdentity = (db: DbAdapter, provider: ExternalAuthProvider, providerSub: string): UserIdentityRow | null =>
  db.get<UserIdentityRow>(USER_IDENTITIES_SQL.findByProviderSub, provider, providerSub) ?? null;

export const listUserIdentities = (db: DbAdapter, userId: string): UserIdentityRow[] =>
  db.all<UserIdentityRow>(USER_IDENTITIES_SQL.listByUser, userId);

export function bindUserIdentity(
  db: DbAdapter,
  input: { userId: string; provider: ExternalAuthProvider; providerSub: string; contact?: string | null; now?: Date },
): { ok: true; identity: UserIdentityRow } | { ok: false; error: "identity_already_bound" } {
  const existing = findUserIdentity(db, input.provider, input.providerSub);
  if (existing) return existing.user_id === input.userId ? { ok: true, identity: existing } : { ok: false, error: "identity_already_bound" };
  const identity: UserIdentityRow = {
    id: `uid_${randomBytes(12).toString("hex")}`, user_id: input.userId, provider: input.provider, provider_sub: input.providerSub,
    email_or_phone_masked: maskIdentityContact(input.provider, input.contact), created_at: (input.now ?? new Date()).toISOString(),
  };
  db.run(USER_IDENTITIES_SQL.insert, [identity.id, identity.user_id, identity.provider, identity.provider_sub, identity.email_or_phone_masked, identity.created_at]);
  return { ok: true, identity };
}

export const deleteUserIdentities = (db: DbAdapter, userId: string): number => db.run(USER_IDENTITIES_SQL.deleteByUser, [userId]).changes;

const sha256Hex = (input: string) => createHash("sha256").update(input, "utf8").digest("hex");

export function createAuthCodeStore(opts?: { ttlMs?: number; maxEntries?: number }) {
  const ttlMs = Math.max(1_000, opts?.ttlMs ?? DEFAULT_AUTH_CODE_TTL_MS), maxEntries = Math.max(16, opts?.maxEntries ?? 10_000);
  const entries = new Map<string, { payload: AuthCodePayload; expiresAt: number }>();
  const prune = (now: number) => {
    for (const [k, v] of entries) { if (now >= v.expiresAt) entries.delete(k); }
    while (entries.size >= maxEntries) { const oldest = entries.keys().next().value; if (!oldest) break; entries.delete(oldest); }
  };
  return {
    issue(payload: AuthCodePayload, now = Date.now()): { code: string; expiresAt: number } {
      prune(now);
      const code = `ac_${randomBytes(24).toString("base64url")}`, expiresAt = now + ttlMs;
      entries.set(sha256Hex(code), { payload: { ...payload }, expiresAt });
      return { code, expiresAt };
    },
    consume(code: string, now = Date.now()): { ok: true; payload: AuthCodePayload } | { ok: false; error: "invalid_or_expired_auth_code" } {
      if (typeof code !== "string" || !code.startsWith("ac_")) return { ok: false, error: "invalid_or_expired_auth_code" };
      const key = sha256Hex(code), entry = entries.get(key);
      entries.delete(key);
      return !entry || now >= entry.expiresAt ? { ok: false, error: "invalid_or_expired_auth_code" } : { ok: true, payload: entry.payload };
    },
    size: () => entries.size,
  };
}
export type AuthCodeStore = ReturnType<typeof createAuthCodeStore>;

export function resolveAllowedSmsRegions(env: Record<string, string | undefined> = process.env): string[] {
  const custom = (env.SMS_ALLOWED_REGIONS ?? "").split(",").map((s) => s.trim()).filter((s) => /^\+[1-9]\d{0,2}$/.test(s));
  return custom.length > 0 ? custom : [...DEFAULT_PHONE_OTP_REGIONS];
}

export function getAuthProvidersCapability(env: Record<string, string | undefined> = process.env): AuthProvidersCapability {
  const googleEnabled = Boolean(env.GOOGLE_OAUTH_CLIENT_ID?.trim() && env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() && env.GOOGLE_OAUTH_REDIRECT_URI?.trim());
  const phoneEnabled = Boolean(
    env.SMS_WEBHOOK_URL?.trim()
    || (env.ALIYUN_SMS_ACCESS_KEY_ID?.trim() && env.ALIYUN_SMS_ACCESS_KEY_SECRET?.trim() && env.ALIYUN_SMS_SIGN_NAME?.trim() && env.ALIYUN_SMS_TEMPLATE_CODE?.trim()),
  );
  return {
    password: true,
    google: { enabled: googleEnabled, authorize_path: "/api/auth/google/start" },
    phone_otp: { enabled: phoneEnabled, regions: resolveAllowedSmsRegions(env) },
  };
}
