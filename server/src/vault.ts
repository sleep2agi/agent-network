// RFC-028 P1 §4.1 — vault layer (AES-GCM at-rest + lazy master key gate).
//
// F2 CRITICAL: master key from ANET_HUB_SECRET_VAULT_KEY env is
// resolved LAZILY — hub boot does NOT require it. Existing prod hubs
// without the env should boot + run normally. The env is only required
// when:
//   (a) vault write hits (upsert_network_secret)
//   (b) vault read hits (probe / create-node env_refs)
//   (c) network_secrets / providers tables are non-empty at boot
//       (banner status only — doesn't throw)
//
// If the env is missing AND a vault op runs → throw `vault_master_key_missing`
// with explicit migration message. Existing hub stays up.

import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";
import { db } from "./db.js";

let _masterKey: Buffer | null = null;
let _bootBannerShown = false;

/** Lazy getter — throws on first vault op if env missing. */
export function getVaultMasterKey(): Buffer {
  if (_masterKey) return _masterKey;
  const hex = process.env.ANET_HUB_SECRET_VAULT_KEY;
  if (!hex) {
    throw new VaultError("vault_master_key_missing",
      "ANET_HUB_SECRET_VAULT_KEY env var not set. Generate one: openssl rand -hex 32. " +
      "Required only when using vault/provider features; this op tried to access vault."
    );
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new VaultError("vault_master_key_invalid",
      "ANET_HUB_SECRET_VAULT_KEY must be 32 bytes hex (64 chars). Generate: openssl rand -hex 32"
    );
  }
  _masterKey = Buffer.from(hex, "hex");
  return _masterKey;
}

/** Banner-only check (does not throw). Call on boot for operator visibility. */
export function vaultStatusForBoot(): { configured: boolean; tablesHaveData: boolean; needsKeyToOp: boolean } {
  const configured = !!process.env.ANET_HUB_SECRET_VAULT_KEY
    && /^[0-9a-fA-F]{64}$/.test(process.env.ANET_HUB_SECRET_VAULT_KEY);
  let tablesHaveData = false;
  try {
    const r1 = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM network_secrets");
    const r2 = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM providers");
    let r3Count = 0;
    try {
      const r3 = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM network_voice_configs WHERE ciphertext_b64 != ''");
      r3Count = r3?.n || 0;
    } catch { /* table may not exist in older fixtures */ }
    let r4Count = 0;
    try {
      const r4 = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM network_storage_configs WHERE ciphertext_b64 != ''");
      r4Count = r4?.n || 0;
    } catch { /* table may not exist in older fixtures */ }
    let decisionKeys = 0;
    try {
      decisionKeys = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM network_decision_plugins WHERE credentials <> '{}'")?.n || 0;
    } catch { /* optional plugin absent */ }
    let userSecretsCount = 0;
    try {
      userSecretsCount = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_secrets")?.n || 0;
    } catch { /* table may not exist in older fixtures */ }
    tablesHaveData = (r1?.n || 0) > 0 || (r2?.n || 0) > 0 || r3Count > 0 || r4Count > 0 || decisionKeys > 0 || userSecretsCount > 0;
  } catch { /* tables may not exist yet */ }
  return {
    configured,
    tablesHaveData,
    needsKeyToOp: tablesHaveData && !configured,
  };
}

/** Reset for unit tests (must be combined with delete process.env.ANET_HUB_SECRET_VAULT_KEY). */
export function _resetVaultKeyForTest(): void { _masterKey = null; _bootBannerShown = false; }

export class VaultError extends Error {
  constructor(public code: string, msg: string, public detail?: Record<string, unknown>) {
    super(`${code}: ${msg}`);
    this.name = "VaultError";
  }
}

// ── AES-GCM encrypt/decrypt ─────────────────────────────────────────
// AES-256-GCM. 12-byte IV per RFC 5116. Auth tag is 16 bytes. We
// store iv + ciphertext + tag separately (DB schema mirrors NIST SP
// 800-38D structure for forward-compatibility).

const ALGO = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface EncryptedSecret {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
}

export function encryptSecret(plaintext: string): EncryptedSecret {
  const key = getVaultMasterKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { ciphertext: ct, iv, tag };
}

export function decryptSecret(enc: EncryptedSecret): string {
  const key = getVaultMasterKey();
  if (enc.tag.length !== TAG_BYTES) {
    throw new VaultError("vault_tag_invalid", `auth tag must be ${TAG_BYTES} bytes, got ${enc.tag.length}`);
  }
  const decipher = createDecipheriv(ALGO, key, enc.iv);
  decipher.setAuthTag(enc.tag);
  try {
    const pt = Buffer.concat([decipher.update(enc.ciphertext), decipher.final()]);
    return pt.toString("utf8");
  } catch (e: any) {
    // GCM auth fail = either wrong key, tampered ciphertext, or
    // tampered iv/tag. All collapse to one error.
    throw new VaultError("vault_decrypt_failed", `AES-GCM auth fail (key/iv/tag/ciphertext mismatch): ${e?.message || e}`);
  }
}

// ── DB ops ───────────────────────────────────────────────────────────

/** Short irreversible fingerprint (first 6 hex chars of SHA-256) for rotation verification; never exposes value. */
export function secretValueFingerprint(plaintext: string): string {
  return createHash("sha256").update(plaintext, "utf8").digest("hex").slice(0, 6);
}

/** Only tolerate legacy test fixtures missing network_secrets.description; all other DB errors fail closed. */
export function isMissingDescriptionColumnError(err: unknown): boolean {
  const code = (err as any)?.code;
  const msg = String((err as any)?.message ?? err ?? "");
  if (code === "42703" && /\bdescription\b/i.test(msg)) return true;
  return /no such column:\s*description\b/i.test(msg)
    || /column\s+"?description"?\s+does not exist/i.test(msg);
}

/** Only tolerate legacy test fixtures missing network_secrets.group_name; all other DB errors fail closed. */
export function isMissingGroupNameColumnError(err: unknown): boolean {
  const code = (err as any)?.code;
  const msg = String((err as any)?.message ?? err ?? "");
  if (code === "42703" && /\bgroup_name\b/i.test(msg)) return true;
  return /no such column:\s*group_name\b/i.test(msg)
    || /column\s+"?group_name"?\s+does not exist/i.test(msg);
}

export function vaultUpsert(networkId: string, key: string, plaintext: string): { version: number; fingerprint: string } {
  // P1-⑤ Repro CC: Reject saving a secret value that matches ANY existing key description in this network
  // (prevents pre-seeding a description with a secret value and then rotating/saving the secret to match it).
  let descColMissing = false;
  try {
    const descRows = db.all<{ key: string; description: string | null }>(
      "SELECT key, description FROM network_secrets WHERE network_id = ?1 AND description IS NOT NULL AND description != ''",
      networkId,
    );
    for (const row of descRows) {
      if (row.description && descriptionMatchesSecretValue(row.description, plaintext)) {
        throw new VaultError(
          "description_contains_secret",
          `An existing key description (${row.key}) in this network matches this secret value; clear or edit the description before saving.`,
          { conflict_key: row.key },
        );
      }
    }
  } catch (e) {
    if (e instanceof VaultError) throw e;
    if (!isMissingDescriptionColumnError(e)) throw e;
    descColMissing = true;
    // Older test fixtures without description column fall through safely.
  }
  // #5924 PR A: Same back-check against existing key group_name values in this network.
  try {
    const groupRows = db.all<{ key: string; group_name: string | null }>(
      "SELECT key, group_name FROM network_secrets WHERE network_id = ?1 AND group_name IS NOT NULL AND group_name != ''",
      networkId,
    );
    for (const row of groupRows) {
      if (row.group_name && descriptionMatchesSecretValue(row.group_name, plaintext)) {
        throw new VaultError(
          "group_name_contains_secret",
          `An existing key group_name (${row.key}) in this network matches this secret value; clear or rename the group before saving.`,
          { conflict_key: row.key },
        );
      }
    }
  } catch (e) {
    if (e instanceof VaultError) throw e;
    if (!isMissingGroupNameColumnError(e) && !(descColMissing && isMissingDescriptionColumnError(e))) throw e;
    // Legacy unit-test fixtures that predate the description/group_name columns fall through safely;
    // unreachable in production where db.ts runs ALTER TABLE migrations + checkVaultSchemaColumns at boot.
  }
  const enc = encryptSecret(plaintext);
  const fingerprint = secretValueFingerprint(plaintext);
  const now = Date.now();
  // Preserve monotonic version AND high-sensitivity delivery_mode across delete + recreate via tombstones (P1-1 & P2-4).
  const tomb = db.get<{ last_version: number; delivery_mode: string | null }>(
    "SELECT last_version, delivery_mode FROM network_secret_tombstones WHERE network_id = ?1 AND key = ?2",
    networkId, key,
  );
  const initialVersion = tomb ? Math.max(1, Number(tomb.last_version) + 1) : 1;
  const initialDeliveryMode: SecretDeliveryMode = tomb?.delivery_mode === "memory_only" ? "memory_only" : "disk_0600";
  db.run(
    `INSERT INTO network_secrets (network_id, key, ciphertext, iv, tag, version, fingerprint, delivery_mode, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
     ON CONFLICT(network_id, key) DO UPDATE SET
       ciphertext = ?3, iv = ?4, tag = ?5,
       version = CASE
         WHEN COALESCE(network_secrets.version, 1) + 1 > ?6 THEN COALESCE(network_secrets.version, 1) + 1
         ELSE ?6
       END,
       fingerprint = ?7,
       updated_at = ?9`,
    [networkId, key, enc.ciphertext, enc.iv, enc.tag, initialVersion, fingerprint, initialDeliveryMode, now],
  );
  const row = db.get<{ version: number; fingerprint: string | null }>(
    "SELECT version, fingerprint FROM network_secrets WHERE network_id = ?1 AND key = ?2",
    networkId, key,
  );
  return { version: Number(row?.version ?? initialVersion), fingerprint: row?.fingerprint ?? fingerprint };
}

export type SecretDeliveryMode = "disk_0600" | "memory_only";

export const MAX_SECRET_DESCRIPTION_LEN = 200;
export const MAX_SECRET_GROUP_NAME_LEN = 40;

export function isValidSecretDeliveryMode(v: unknown): v is SecretDeliveryMode {
  return v === "disk_0600" || v === "memory_only";
}

// #5924 PR A: Reject (never silently strip) Unicode control (Cc), format/invisible/ZWJ/bidi/tag (Cf),
// lone surrogate (Cs), line/paragraph separator (Zl/Zp), and Hangul filler chars in group names.
const FORBIDDEN_GROUP_NAME_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]/u;

const GROUP_NAME_INVALID_TYPE_MSG = "分组名格式不对，请填写文字或留空";
const GROUP_NAME_FORBIDDEN_CHAR_MSG = "分组名不能包含换行、不可见字符或复合表情（如家庭表情），请换用普通文字或单个图标";
const GROUP_NAME_TOO_LONG_MSG = "分组名最多 40 个字，请缩短后再试";

export function normalizeSecretGroupName(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: "invalid_group_name" | "group_name_too_long"; message: string } {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: "invalid_group_name", message: GROUP_NAME_INVALID_TYPE_MSG };
  // Check lone surrogates and forbidden classes BEFORE .normalize("NFC") so ill-formed UTF-16
  // never reaches normalization or PostgreSQL UTF-8 text binding.
  if (!raw.isWellFormed() || FORBIDDEN_GROUP_NAME_CHARS_RE.test(raw)) {
    return { ok: false, error: "invalid_group_name", message: GROUP_NAME_FORBIDDEN_CHAR_MSG };
  }
  const normalized = raw.normalize("NFC").trim();
  if (!normalized) return { ok: true, value: null };
  if (FORBIDDEN_GROUP_NAME_CHARS_RE.test(normalized)) {
    return { ok: false, error: "invalid_group_name", message: GROUP_NAME_FORBIDDEN_CHAR_MSG };
  }
  if ([...normalized].length > MAX_SECRET_GROUP_NAME_LEN) {
    return { ok: false, error: "group_name_too_long", message: GROUP_NAME_TOO_LONG_MSG };
  }
  return { ok: true, value: normalized };
}

// P2-⑦ (Repro CH) + follow-up #1: Strip C0/C1 control characters, soft hyphen (U+00AD),
// zero-width/word-joiner characters (U+200B..U+200D, U+2060), and Unicode bidi override/isolate/BOM chars.
// Note: accidental-paste guard only (does not claim to defeat deliberate obfuscation by an owner).
const UNSAFE_DESCRIPTION_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

export function normalizeSecretDescription(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: "invalid_secret_description" } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false, error: "invalid_secret_description" };
  const cleaned = raw
    .replace(UNSAFE_DESCRIPTION_CHARS_RE, "")
    .replace(/[\r\n\t\u00A0]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  if (!cleaned) return { ok: true, value: null };
  if (cleaned.length > MAX_SECRET_DESCRIPTION_LEN) return { ok: false, error: "invalid_secret_description" };
  return { ok: true, value: cleaned };
}

/** Normalize both description and secret plaintext symmetrically for leak comparison (Repro CD: multiline values). */
export function normalizeForSecretComparison(text: string): string {
  return text
    .replace(UNSAFE_DESCRIPTION_CHARS_RE, "")
    .replace(/[\s\u00A0]+/g, " ")
    .trim();
}

export function descriptionMatchesSecretValue(desc: string, secretValue: string): boolean {
  if (!desc || !secretValue) return false;
  const normDesc = normalizeForSecretComparison(desc);
  const normVal = normalizeForSecretComparison(secretValue);
  if (!normDesc || !normVal) return false;
  if (normDesc === normVal) return true;
  if (normVal.length >= 8 && normDesc.includes(normVal)) return true;
  const compactDesc = normDesc.replace(/ /g, "");
  const compactVal = normVal.replace(/ /g, "");
  if (compactVal.length >= 8 && compactDesc.includes(compactVal)) return true;
  return false;
}

const SECRET_PREFIX_RE = /(?:^|[\s:=("'`])(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|rk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xai-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{16,}|xox[bpoas]-[A-Za-z0-9-]{16,}|(?:utok|ntok|dtok)_[A-Za-z0-9_-]{16,})/i;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i;
const LONG_SECRET_TOKEN_RE = /[A-Za-z0-9_-]{36,}/g;
const LONG_HEX_SECRET_RE = /\b[0-9a-fA-F]{32,}\b/;

/** Heuristic guard to prevent accidentally pasting a secret plaintext into the human-readable description field. */
export function looksLikeSecretPlaintext(text: string): boolean {
  if (!text) return false;
  if (PEM_KEY_RE.test(text) || BEARER_TOKEN_RE.test(text) || SECRET_PREFIX_RE.test(text)) return true;
  // Strip benign http(s) URLs before checking raw high-entropy tokens so console/doc links remain allowed.
  const withoutUrls = text.replace(/https?:\/\/\S+/gi, " ");
  if (LONG_HEX_SECRET_RE.test(withoutUrls)) return true;
  for (const m of withoutUrls.matchAll(LONG_SECRET_TOKEN_RE)) {
    const tok = m[0];
    if (/[a-z]/.test(tok) && /[A-Z]/.test(tok) && /\d/.test(tok)) return true;
  }
  return false;
}

/** Metadata-only lookup for a vault key (NEVER selects ciphertext/iv/tag and never touches master key). */
export function vaultGetMeta(networkId: string, key: string): {
  key: string;
  version: number;
  fingerprint: string | null;
  delivery_mode: SecretDeliveryMode;
  description: string | null;
  description_updated_at: number | null;
  group_name: string | null;
  updated_at: number | null;
} | null {
  const row = db.get<{
    key: string;
    version: number | null;
    fingerprint: string | null;
    delivery_mode: string | null;
    description: string | null;
    description_updated_at: number | null;
    group_name: string | null;
    updated_at: number | null;
  }>(
    "SELECT key, version, fingerprint, delivery_mode, description, description_updated_at, group_name, updated_at FROM network_secrets WHERE network_id = ?1 AND key = ?2",
    networkId, key,
  );
  if (!row) return null;
  return {
    key: row.key,
    version: Number(row.version ?? 1),
    fingerprint: row.fingerprint ?? null,
    delivery_mode: row.delivery_mode === "memory_only" ? "memory_only" : "disk_0600",
    description: typeof row.description === "string" && row.description.trim() ? row.description : null,
    description_updated_at: row.description_updated_at !== null && row.description_updated_at !== undefined ? Number(row.description_updated_at) : null,
    group_name: typeof row.group_name === "string" && row.group_name.trim() ? row.group_name : null,
    updated_at: row.updated_at !== null && row.updated_at !== undefined ? Number(row.updated_at) : null,
  };
}

/** Update human-readable metadata description ONLY (does NOT bump secret version, updated_at, or trigger node re-sync). */
export function vaultSetDescription(
  networkId: string,
  key: string,
  description: string | null,
): { key: string; description: string | null; description_updated_at: number; updated_at: number | null } | null {
  const existing = db.get<{ updated_at: number | null }>(
    "SELECT updated_at FROM network_secrets WHERE network_id = ?1 AND key = ?2",
    networkId, key,
  );
  if (!existing) return null;
  const now = Date.now();
  const r: any = db.run(
    "UPDATE network_secrets SET description = ?1, description_updated_at = ?2 WHERE network_id = ?3 AND key = ?4",
    [description, now, networkId, key],
  );
  if ((r?.changes ?? 0) <= 0) return null;
  return {
    key,
    description,
    description_updated_at: now,
    updated_at: existing.updated_at !== null && existing.updated_at !== undefined ? Number(existing.updated_at) : null,
  };
}

/** Update group_name ONLY (does NOT touch description, description_updated_at, version, updated_at, or trigger node re-sync). */
export function vaultSetGroupName(
  networkId: string,
  key: string,
  groupName: string | null,
): { key: string; group_name: string | null; updated_at: number | null } | null {
  const existing = db.get<{ updated_at: number | null }>(
    "SELECT updated_at FROM network_secrets WHERE network_id = ?1 AND key = ?2",
    networkId, key,
  );
  if (!existing) return null;
  const r: any = db.run(
    "UPDATE network_secrets SET group_name = ?1 WHERE network_id = ?2 AND key = ?3",
    [groupName, networkId, key],
  );
  if ((r?.changes ?? 0) <= 0) return null;
  return {
    key,
    group_name: groupName,
    updated_at: existing.updated_at !== null && existing.updated_at !== undefined ? Number(existing.updated_at) : null,
  };
}

/** Update delivery_mode policy on a vault key and bump version so nodes immediately re-sync (evicting disk cache when upgraded to memory_only). */
export function vaultSetDeliveryMode(networkId: string, key: string, deliveryMode: SecretDeliveryMode): { version: number; delivery_mode: SecretDeliveryMode } | null {
  const existing = vaultGetMeta(networkId, key);
  if (!existing) return null;
  const nextVersion = existing.version + 1;
  db.run(
    "UPDATE network_secrets SET delivery_mode = ?1, version = ?2, updated_at = ?3 WHERE network_id = ?4 AND key = ?5",
    [deliveryMode, nextVersion, Date.now(), networkId, key],
  );
  return { version: nextVersion, delivery_mode: deliveryMode };
}

/** Returns the decrypted plaintext, or null if no row.
 *  Throws VaultError on missing key / decrypt failure. */
export function vaultGet(networkId: string, key: string): string | null {
  const row = db.get<{ ciphertext: Buffer; iv: Buffer; tag: Buffer }>(
    "SELECT ciphertext, iv, tag FROM network_secrets WHERE network_id = ?1 AND key = ?2",
    networkId, key,
  );
  if (!row) return null;
  return decryptSecret({
    ciphertext: Buffer.isBuffer(row.ciphertext) ? row.ciphertext : Buffer.from(row.ciphertext as any),
    iv:         Buffer.isBuffer(row.iv)         ? row.iv         : Buffer.from(row.iv as any),
    tag:        Buffer.isBuffer(row.tag)        ? row.tag        : Buffer.from(row.tag as any),
  });
}

/** List vault key names for a network (NEVER returns values). */
export function vaultListKeys(networkId: string): string[] {
  const rows = db.all<{ key: string }>(
    "SELECT key FROM network_secrets WHERE network_id = ?1 ORDER BY key",
    networkId,
  );
  return rows.map(r => r.key);
}

export function vaultDelete(networkId: string, key: string): boolean {
  const existing = db.get<{ version: number | null; delivery_mode: string | null }>(
    "SELECT version, delivery_mode FROM network_secrets WHERE network_id = ?1 AND key = ?2",
    networkId, key,
  );
  const r: any = db.run("DELETE FROM network_secrets WHERE network_id = ?1 AND key = ?2", [networkId, key]);
  const deleted = (r?.changes ?? 0) > 0;
  if (deleted) {
    const prevVer = Math.max(1, Number(existing?.version ?? 1));
    const prevMode: SecretDeliveryMode = existing?.delivery_mode === "memory_only" ? "memory_only" : "disk_0600";
    db.run(
      `INSERT INTO network_secret_tombstones (network_id, key, last_version, delivery_mode, deleted_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(network_id, key) DO UPDATE SET
         last_version = CASE WHEN excluded.last_version > network_secret_tombstones.last_version THEN excluded.last_version ELSE network_secret_tombstones.last_version END,
         delivery_mode = excluded.delivery_mode,
         deleted_at = excluded.deleted_at`,
      [networkId, key, prevVer, prevMode, Date.now()],
    );
  }
  return deleted;
}

/** Test/diagnostic: fingerprint of master key (sha256 hex first 8) so
 *  ops can verify two hubs share the same vault key without leaking it. */
export function vaultMasterKeyFingerprint(): string {
  const key = getVaultMasterKey();
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}
