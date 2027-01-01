import { db, hashPassword, logAudit } from "./db.js";
import { resolveToken, validatePasswordStrength } from "./auth.js";
import { closeAllUserStreams } from "./push.js";
import { encryptSecret, getVaultMasterKey, VaultError } from "./vault.js";

type Mode = "open" | "approval" | "closed";
type Provider = {
  enabled: boolean;
  id: string;
  callback_url: string;
  domain?: "feishu" | "lark";
  sealed?: { ciphertext: string; iv: string; tag: string };
};
type Settings = { registration_mode: Mode; github: Provider; feishu: Provider };

function readSettings(): Settings {
  const row = db.get<{ config: string }>("SELECT config FROM hub_auth_settings WHERE id = 1");
  if (!row) throw new Error("auth settings unavailable");
  return JSON.parse(row.config);
}

export function registrationMode(mode?: Mode): Mode {
  if (process.env.COMMHUB_REGISTRATION?.trim().toLowerCase() === "closed") return "closed";
  try { mode ??= readSettings().registration_mode; } catch { return "closed"; }
  return mode === "open" || mode === "approval" ? mode : "closed";
}

function summary({ registration_mode, github, feishu }: Settings) {
  return {
    ok: true, registration_mode: registrationMode(registration_mode),
    github: { enabled: github.enabled, client_id: github.id, callback_url: github.callback_url,
      has_client_secret: !!github.sealed },
    feishu: { enabled: feishu.enabled, app_id: feishu.id, callback_url: feishu.callback_url,
      domain: feishu.domain, has_app_secret: !!feishu.sealed },
  };
}

type Body = Record<string, unknown>;
function object(value: unknown): value is Body {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function clean(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}
function validCallback(value: string) {
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s\\#]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === "https:" || url.hostname === "localhost");
  } catch { return false; }
}

function updateProvider(name: "github" | "feishu", patch: unknown, config: Provider) {
  if (!object(patch)) return false;
  const id = patch[name === "github" ? "client_id" : "app_id"];
  const secret = patch[name === "github" ? "client_secret" : "app_secret"];
  if (id !== undefined) {
    if (!clean(id, 256)) return false;
    config.id = id.trim();
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") return false;
    config.enabled = patch.enabled;
  }
  if (patch.domain !== undefined) {
    if (name !== "feishu" || (patch.domain !== "feishu" && patch.domain !== "lark")) return false;
    config.domain = patch.domain;
  }
  if (patch.callback_url !== undefined) {
    if (!clean(patch.callback_url, 2048) || (patch.callback_url && !validCallback(patch.callback_url))) return false;
    config.callback_url = patch.callback_url;
  }
  if (patch.clear_secret !== undefined && typeof patch.clear_secret !== "boolean") return false;
  if (secret !== undefined && !clean(secret, 8192)) return false;
  if (patch.clear_secret) {
    if (secret) return false;
    delete config.sealed;
  } else if (typeof secret === "string" && secret) {
    if (!secret.trim()) return false;
    const { ciphertext, iv, tag } = encryptSecret(secret);
    config.sealed = { ciphertext: ciphertext.toString("base64"), iv: iv.toString("base64"), tag: tag.toString("base64") };
  }
  return !config.enabled || (!!config.id && !!config.sealed);
}

function failure(error: string, status = 400) {
  return { status, data: { ok: false, error } };
}

function saveSettings(body: Body) {
  const settings = readSettings();
  const mode = body.registration_mode;
  if (mode !== undefined) {
    if (mode !== "open" && mode !== "approval" && mode !== "closed") return failure("invalid_registration_mode");
    settings.registration_mode = mode;
  }
  for (const name of ["github", "feishu"] as const) {
    if (body[name] !== undefined && !updateProvider(name, body[name], settings[name])) return failure("invalid_" + name);
  }
  db.run("UPDATE hub_auth_settings SET config = ?1 WHERE id = 1", [JSON.stringify(settings)]);
  return { status: 200, data: summary(settings) };
}

function govern(actor: string, id: string, action: string, body: Body) {
  const user = db.get<{ role: string; status: string }>("SELECT role, status FROM users WHERE user_id = ?1", id);
  if (!user) return failure("user_not_found", 404);
  if (action === "status") {
    if (body.status !== "active" && body.status !== "disabled") return failure("invalid_status");
    if (body.status === "disabled") {
      if (user.role === "admin" && user.status === "active" &&
          !db.get("SELECT 1 FROM users WHERE role = 'admin' AND status = 'active' AND user_id <> ?1 LIMIT 1", id))
        return failure("last_active_admin", 409);
      if (actor === id) return failure("cannot_disable_self", 409);
    }
    db.run("UPDATE users SET status = ?1, updated_at = datetime('now') WHERE user_id = ?2", [body.status, id]);
    if (body.status === "active" && user.status === "active") return { status: 200, data: { ok: true, status: "active" } };
  } else if (action === "reset-password") {
    const password = body.new_password ?? body.password;
    if (typeof password !== "string" || password.length > 4096 || validatePasswordStrength(password))
      return failure("invalid_password");
    db.run("UPDATE users SET password_hash = ?1, must_change_password = 0, updated_at = datetime('now') WHERE user_id = ?2",
      [hashPassword(password), id]);
  }
  // Never revive credentials minted before approval or during a suspension.
  const filter = action === "status" ? "" : " AND scope = 'user' AND network_id IS NULL";
  const revoked = db.run("UPDATE api_tokens SET revoked_at = datetime('now') WHERE user_id = ?1 AND revoked_at IS NULL" + filter, [id]).changes;
  return { status: 200, data: { ok: true, revoked, ...(action === "status" ? { status: body.status } : {}) } };
}

export async function adminAuth(req: Request, token: string, match: RegExpMatchArray | null, ip: string) {
  const id = match?.[1], action = match?.[2] ?? "auth-settings";
  const respond = (result: { status: number; data: { ok: boolean } }) => {
    const detail = { method: req.method, result: result.status, status: "status" in result.data ? result.data.status : undefined };
    logAudit(actor?.user.user_id ?? null, actor?.user.username ?? null, "admin_" + action.replaceAll("-", "_"),
      id ? "user" : "settings", id, JSON.stringify(detail), ip);
    return Response.json(result.data, { status: result.status, headers: { "Cache-Control": "no-store" } });
  };
  const actor = resolveToken(token);
  if (!actor) return respond(failure("auth_required", 401));
  if (actor.networkId !== null || actor.user.role !== "admin" || token.startsWith("ntok_"))
    return respond(failure("admin_required", 403));
  try {
    if (!id && req.method === "GET") return respond({ status: 200, data: summary(readSettings()) });
    if (id ? req.method !== "POST" : req.method !== "PUT") return respond(failure("method_not_allowed", 405));
    const raw = await req.text();
    if (Buffer.byteLength(raw) > 32768) return respond(failure("payload_too_large", 413));
    let body: unknown;
    try { body = JSON.parse(raw || "{}"); } catch { return respond(failure("invalid_json")); }
    if (!object(body)) return respond(failure("invalid_json"));
    const result = db.transaction(() => {
      // Serialize policy changes and last-admin checks even with multiple PG workers.
      if (db.dialect === "postgres") db.get("SELECT id FROM hub_auth_settings WHERE id = 1 FOR UPDATE");
      const current = resolveToken(token, { touchLastUsed: false });
      if (current?.user.role !== "admin") return failure("auth_required", 401);
      return id ? govern(current.user.user_id, id, action, body) : saveSettings(body);
    });
    // Only committed revocations carry a count (including zero pre-issued tokens).
    if (id && result.data.ok && "revoked" in result.data) closeAllUserStreams(id);
    return respond(result);
  } catch (error) {
    return respond(error instanceof VaultError ? failure("vault_unavailable", 503) : failure("admin_auth_failed", 500));
  }
}

// Server-only snapshot. Never return this object through a public endpoint.
export function oauthSettings(name: "github" | "feishu") {
  try {
    const config = readSettings()[name];
    const callback = config.callback_url;
    if (config.enabled !== true || typeof config.id !== "string" || !/^[A-Za-z0-9_.-]{1,256}$/.test(config.id) ||
        !config.sealed || !clean(callback, 2048) || !validCallback(callback) || /[*?]/.test(callback) ||
        !callback.endsWith(`/api/auth/${name}/callback`) ||
        new URL(callback).pathname !== `/api/auth/${name}/callback` ||
        (name === "feishu" && config.domain !== "feishu" && config.domain !== "lark")) return null;
    const { ciphertext, iv, tag } = config.sealed;
    if (![ciphertext, iv, tag].every(v => typeof v === "string" && v && Buffer.from(v, "base64").toString("base64") === v)
        || Buffer.from(iv, "base64").length !== 12 || Buffer.from(tag, "base64").length !== 16) return null;
    const key = process.env.ANET_HUB_SECRET_VAULT_KEY;
    if (!key || !/^[a-f0-9]{64}$/i.test(key) || !getVaultMasterKey().equals(Buffer.from(key, "hex"))) return null;
    return { id: config.id, callback, domain: config.domain, sealed: config.sealed };
  } catch { return null; }
}

export function configuredFeishuDomain() {
  try { return readSettings().feishu.domain === "lark" ? "lark" : "feishu"; }
  catch { return "feishu"; }
}
