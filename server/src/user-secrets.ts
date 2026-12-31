// #7053 — Personal Secrets Vault (`user_secrets`) & Private-Node Grants (`user_secret_grants`).
//
// Strictly isolated from organization secrets (`network_secrets`):
//   - AES-256-GCM at rest reusing `ANET_HUB_SECRET_VAULT_KEY`, with mandatory AAD
//     `user:${userId}:net:${networkId}:key:${key}` so cross-user / cross-network /
//     cross-key ciphertext swaps always fail authentication.
//   - Metadata-only readback (never selects or returns ciphertext/iv/tag/plaintext).
//   - Hard guardrail: personal secrets may ONLY be granted to a node owned by the
//     same user (`nodes.owner_user_id === userId`) whose `inbox_allowlist` is
//     strictly private to that owner (non-null, no `user:*`, no `dept:*`, no other users/nodes).
//   - Auto-revocation helpers called when inbox widens (`node_shared`), node owner
//     changes/clears (`owner_changed`), or member is removed (`member_removed`).
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { db } from "./db.js";
import { INBOX_STRICT_ENTRY, normalizePeerAllowlist } from "./node-permissions.js";
import { validScopedSecretKey } from "./shared/scoped-secret-contract.js";
import {
  VaultError,
  descriptionMatchesSecretValue,
  getVaultMasterKey,
  looksLikeSecretPlaintext,
  normalizeSecretDescription,
  secretValueFingerprint,
  type EncryptedSecret,
} from "./vault.js";

const ALGO = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_SECRET_VALUE_BYTES = 8192;

export type UserSecretGrantStatus = "active" | "revoked" | "suspended";

export interface UserSecretMeta {
  key: string;
  version: number;
  fingerprint: string | null;
  description: string | null;
  created_at: number;
  updated_at: number;
}

export interface UserSecretGrantRow {
  grant_id: string;
  user_id: string;
  network_id: string;
  secret_key: string;
  node_id: string;
  target_env_name: string;
  status: UserSecretGrantStatus;
  revoked_reason: string | null;
  created_at: number;
  updated_at: number;
}

export function userSecretAad(userId: string, networkId: string, key: string): Buffer {
  return Buffer.from(`user:${userId}:net:${networkId}:key:${key}`, "utf8");
}

export function encryptUserSecret(
  userId: string,
  networkId: string,
  key: string,
  plaintext: string,
): EncryptedSecret {
  const masterKey = getVaultMasterKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, masterKey, iv);
  cipher.setAAD(userSecretAad(userId, networkId, key));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { ciphertext, iv, tag };
}

export function decryptUserSecret(
  userId: string,
  networkId: string,
  key: string,
  enc: EncryptedSecret,
): string {
  const masterKey = getVaultMasterKey();
  if (enc.tag.length !== TAG_BYTES) {
    throw new VaultError("vault_tag_invalid", `auth tag must be ${TAG_BYTES} bytes, got ${enc.tag.length}`);
  }
  const decipher = createDecipheriv(ALGO, masterKey, enc.iv);
  decipher.setAAD(userSecretAad(userId, networkId, key));
  decipher.setAuthTag(enc.tag);
  try {
    const pt = Buffer.concat([decipher.update(enc.ciphertext), decipher.final()]);
    return pt.toString("utf8");
  } catch (e: any) {
    throw new VaultError("vault_decrypt_failed", `AES-GCM AAD auth fail: ${e?.message || e}`);
  }
}

export function isValidUserSecretValue(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && Buffer.byteLength(value, "utf8") <= MAX_SECRET_VALUE_BYTES
    && !value.includes("\0");
}

/**
 * Check whether a node's `inbox_allowlist` restricts access strictly to `owner` alone.
 * Rejects:
 *   - `null` / empty (open to everyone)
 *   - `user:*` wildcard
 *   - `dept:*` department entries
 *   - any other user or node alias/id
 * Accepts only non-empty allowlists whose non-`!strict` entries are exclusively
 * `user:<owner.userId>` and/or `user:<owner.username>`.
 */
export function isNodePrivateToOwner(
  inboxAllowlistRaw: string | null | undefined,
  owner: { userId: string; username?: string | null },
): boolean {
  if (!owner.userId) return false;
  const list = normalizePeerAllowlist(inboxAllowlistRaw);
  if (!list || list.length === 0) return false;
  const effective = list.filter((entry) => entry !== INBOX_STRICT_ENTRY);
  if (effective.length === 0) return false;
  const allowedSelf = new Set<string>([`user:${owner.userId}`]);
  if (owner.username && owner.username.trim()) {
    allowedSelf.add(`user:${owner.username.trim()}`);
  }
  return effective.every((entry) => allowedSelf.has(entry));
}

function toMeta(row: {
  key: string;
  version: number | null;
  fingerprint: string | null;
  description: string | null;
  created_at: number | string;
  updated_at: number | string;
}): UserSecretMeta {
  return {
    key: row.key,
    version: Number(row.version ?? 1),
    fingerprint: row.fingerprint ?? null,
    description: typeof row.description === "string" && row.description.trim() ? row.description : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function toGrant(row: {
  grant_id: string;
  user_id: string;
  network_id: string;
  secret_key: string;
  node_id: string;
  target_env_name: string;
  status: string;
  revoked_reason: string | null;
  created_at: number | string;
  updated_at: number | string;
}): UserSecretGrantRow {
  return {
    grant_id: row.grant_id,
    user_id: row.user_id,
    network_id: row.network_id,
    secret_key: row.secret_key,
    node_id: row.node_id,
    target_env_name: row.target_env_name,
    status: row.status as UserSecretGrantStatus,
    revoked_reason: row.revoked_reason ?? null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

/** Metadata-only listing of a user's personal secrets in a network (NEVER returns values). */
export function listUserSecrets(userId: string, networkId: string): UserSecretMeta[] {
  const rows = db.all<{
    key: string;
    version: number | null;
    fingerprint: string | null;
    description: string | null;
    created_at: number | string;
    updated_at: number | string;
  }>(
    `SELECT key, version, fingerprint, description, created_at, updated_at
       FROM user_secrets
      WHERE user_id = ?1 AND network_id = ?2
      ORDER BY key`,
    userId, networkId,
  );
  return rows.map(toMeta);
}

/** List all personal secret grants owned by `userId` in `networkId`. */
export function listUserSecretGrants(userId: string, networkId: string): UserSecretGrantRow[] {
  const rows = db.all<{
    grant_id: string;
    user_id: string;
    network_id: string;
    secret_key: string;
    node_id: string;
    target_env_name: string;
    status: string;
    revoked_reason: string | null;
    created_at: number | string;
    updated_at: number | string;
  }>(
    `SELECT grant_id, user_id, network_id, secret_key, node_id, target_env_name, status, revoked_reason, created_at, updated_at
       FROM user_secret_grants
      WHERE user_id = ?1 AND network_id = ?2
      ORDER BY created_at DESC, grant_id DESC`,
    userId, networkId,
  );
  return rows.map(toGrant);
}

/** Create or rotate a user's personal secret with strict AAD binding. */
export function upsertUserSecret(
  userId: string,
  networkId: string,
  key: string,
  plaintext: string,
  opts: { hasDescription?: boolean; description?: unknown } = {},
): { ok: true; secret: UserSecretMeta } | { ok: false; error: string; message?: string } {
  if (!validScopedSecretKey(key)) {
    return { ok: false, error: "invalid_secret_key", message: "key must be a valid non-reserved uppercase env name" };
  }
  if (!isValidUserSecretValue(plaintext)) {
    return { ok: false, error: "invalid_secret_input", message: "value must be a non-empty string <= 8192 bytes without NUL" };
  }

  let normalizedDesc: string | null | undefined;
  if (opts.hasDescription) {
    const parsedDesc = normalizeSecretDescription(opts.description);
    if (!parsedDesc.ok) return { ok: false, error: parsedDesc.error };
    if (parsedDesc.value && (descriptionMatchesSecretValue(parsedDesc.value, plaintext) || looksLikeSecretPlaintext(parsedDesc.value))) {
      return { ok: false, error: "description_contains_secret", message: "description must not contain a secret value" };
    }
    normalizedDesc = parsedDesc.value;
  }

  const enc = encryptUserSecret(userId, networkId, key, plaintext);
  const fingerprint = secretValueFingerprint(plaintext);
  const now = Date.now();

  if (opts.hasDescription) {
    db.run(
      `INSERT INTO user_secrets (user_id, network_id, key, ciphertext, iv, tag, version, fingerprint, description, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, ?9, ?9)
       ON CONFLICT(user_id, network_id, key) DO UPDATE SET
         ciphertext = ?4, iv = ?5, tag = ?6,
         version = COALESCE(user_secrets.version, 1) + 1,
         fingerprint = ?7,
         description = ?8,
         updated_at = ?9`,
      [userId, networkId, key, enc.ciphertext, enc.iv, enc.tag, fingerprint, normalizedDesc ?? null, now],
    );
  } else {
    db.run(
      `INSERT INTO user_secrets (user_id, network_id, key, ciphertext, iv, tag, version, fingerprint, description, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, NULL, ?8, ?8)
       ON CONFLICT(user_id, network_id, key) DO UPDATE SET
         ciphertext = ?4, iv = ?5, tag = ?6,
         version = COALESCE(user_secrets.version, 1) + 1,
         fingerprint = ?7,
         updated_at = ?8`,
      [userId, networkId, key, enc.ciphertext, enc.iv, enc.tag, fingerprint, now],
    );
  }

  const row = db.get<{
    key: string;
    version: number | null;
    fingerprint: string | null;
    description: string | null;
    created_at: number | string;
    updated_at: number | string;
  }>(
    "SELECT key, version, fingerprint, description, created_at, updated_at FROM user_secrets WHERE user_id = ?1 AND network_id = ?2 AND key = ?3",
    userId, networkId, key,
  )!;
  return { ok: true, secret: toMeta(row) };
}

/** Decrypt a user's personal secret with mandatory AAD verification. Internal delivery use only. */
export function getUserSecretPlaintext(userId: string, networkId: string, key: string): string | null {
  const row = db.get<{ ciphertext: Buffer; iv: Buffer; tag: Buffer }>(
    "SELECT ciphertext, iv, tag FROM user_secrets WHERE user_id = ?1 AND network_id = ?2 AND key = ?3",
    userId, networkId, key,
  );
  if (!row) return null;
  return decryptUserSecret(userId, networkId, key, {
    ciphertext: Buffer.isBuffer(row.ciphertext) ? row.ciphertext : Buffer.from(row.ciphertext as any),
    iv: Buffer.isBuffer(row.iv) ? row.iv : Buffer.from(row.iv as any),
    tag: Buffer.isBuffer(row.tag) ? row.tag : Buffer.from(row.tag as any),
  });
}

/** Delete a personal secret and cascade-revoke all active grants referencing it. */
export function deleteUserSecret(
  userId: string,
  networkId: string,
  key: string,
): { deleted: boolean; revokedGrantIds: string[] } {
  const now = Date.now();
  let deleted = false;
  let revokedGrantIds: string[] = [];
  db.transaction(() => {
    const res: any = db.run(
      "DELETE FROM user_secrets WHERE user_id = ?1 AND network_id = ?2 AND key = ?3",
      [userId, networkId, key],
    );
    deleted = (res?.changes ?? 0) > 0;
    if (!deleted) return;
    const active = db.all<{ grant_id: string }>(
      "SELECT grant_id FROM user_secret_grants WHERE user_id = ?1 AND network_id = ?2 AND secret_key = ?3 AND status = 'active'",
      userId, networkId, key,
    );
    revokedGrantIds = active.map((r) => r.grant_id);
    if (revokedGrantIds.length > 0) {
      db.run(
        `UPDATE user_secret_grants
            SET status = 'revoked', revoked_reason = 'secret_deleted', updated_at = ?1
          WHERE user_id = ?2 AND network_id = ?3 AND secret_key = ?4 AND status = 'active'`,
        [now, userId, networkId, key],
      );
    }
  });
  return { deleted, revokedGrantIds };
}

/** Record an active personal secret grant for a verified private node. */
export function createUserSecretGrant(input: {
  userId: string;
  networkId: string;
  secretKey: string;
  nodeId: string;
  targetEnvName: string;
}): UserSecretGrantRow {
  const now = Date.now();
  const grantId = `usg_${randomUUID()}`;
  db.transaction(() => {
    // Supersede/revoke any existing active grant targeting the same env var on the same node for this user.
    db.run(
      `UPDATE user_secret_grants
          SET status = 'revoked', revoked_reason = 'superseded', updated_at = ?1
        WHERE user_id = ?2 AND network_id = ?3 AND node_id = ?4 AND target_env_name = ?5 AND status = 'active'`,
      [now, input.userId, input.networkId, input.nodeId, input.targetEnvName],
    );
    db.run(
      `INSERT INTO user_secret_grants (grant_id, user_id, network_id, secret_key, node_id, target_env_name, status, revoked_reason, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', NULL, ?7, ?7)`,
      [grantId, input.userId, input.networkId, input.secretKey, input.nodeId, input.targetEnvName, now],
    );
  });
  return {
    grant_id: grantId,
    user_id: input.userId,
    network_id: input.networkId,
    secret_key: input.secretKey,
    node_id: input.nodeId,
    target_env_name: input.targetEnvName,
    status: "active",
    revoked_reason: null,
    created_at: now,
    updated_at: now,
  };
}

/** Owner revokes one of their own personal secret grants. */
export function revokeUserSecretGrantByOwner(
  userId: string,
  networkId: string,
  grantId: string,
  reason = "user_revoked",
): UserSecretGrantRow | null {
  const existing = db.get<{
    grant_id: string;
    user_id: string;
    network_id: string;
    secret_key: string;
    node_id: string;
    target_env_name: string;
    status: string;
    revoked_reason: string | null;
    created_at: number | string;
    updated_at: number | string;
  }>(
    `SELECT grant_id, user_id, network_id, secret_key, node_id, target_env_name, status, revoked_reason, created_at, updated_at
       FROM user_secret_grants
      WHERE grant_id = ?1 AND user_id = ?2 AND network_id = ?3`,
    grantId, userId, networkId,
  );
  if (!existing) return null;
  if (existing.status === "revoked") return toGrant(existing);
  const now = Date.now();
  db.run(
    `UPDATE user_secret_grants
        SET status = 'revoked', revoked_reason = ?1, updated_at = ?2
      WHERE grant_id = ?3 AND user_id = ?4 AND network_id = ?5`,
    [reason, now, grantId, userId, networkId],
  );
  return {
    ...toGrant(existing),
    status: "revoked",
    revoked_reason: reason,
    updated_at: now,
  };
}

/** Auto-revoke hook #1: node inbox widened (no longer strictly private to owner). */
export function revokeActiveUserSecretGrantsForNode(
  networkId: string,
  nodeId: string,
  reason: string,
): UserSecretGrantRow[] {
  const now = Date.now();
  const active = db.all<{
    grant_id: string;
    user_id: string;
    network_id: string;
    secret_key: string;
    node_id: string;
    target_env_name: string;
    status: string;
    revoked_reason: string | null;
    created_at: number | string;
    updated_at: number | string;
  }>(
    `SELECT grant_id, user_id, network_id, secret_key, node_id, target_env_name, status, revoked_reason, created_at, updated_at
       FROM user_secret_grants
      WHERE network_id = ?1 AND node_id = ?2 AND status = 'active'`,
    networkId, nodeId,
  );
  if (active.length === 0) return [];
  db.run(
    `UPDATE user_secret_grants
        SET status = 'revoked', revoked_reason = ?1, updated_at = ?2
      WHERE network_id = ?3 AND node_id = ?4 AND status = 'active'`,
    [reason, now, networkId, nodeId],
  );
  return active.map((r) => ({ ...toGrant(r), status: "revoked", revoked_reason: reason, updated_at: now }));
}

/** Auto-revoke hook #2: node owner changed or cleared (`owner_changed`). */
export function revokeActiveUserSecretGrantsForUserNode(
  networkId: string,
  userId: string,
  nodeId: string,
  reason: string,
): UserSecretGrantRow[] {
  const now = Date.now();
  const active = db.all<{
    grant_id: string;
    user_id: string;
    network_id: string;
    secret_key: string;
    node_id: string;
    target_env_name: string;
    status: string;
    revoked_reason: string | null;
    created_at: number | string;
    updated_at: number | string;
  }>(
    `SELECT grant_id, user_id, network_id, secret_key, node_id, target_env_name, status, revoked_reason, created_at, updated_at
       FROM user_secret_grants
      WHERE network_id = ?1 AND user_id = ?2 AND node_id = ?3 AND status = 'active'`,
    networkId, userId, nodeId,
  );
  if (active.length === 0) return [];
  db.run(
    `UPDATE user_secret_grants
        SET status = 'revoked', revoked_reason = ?1, updated_at = ?2
      WHERE network_id = ?3 AND user_id = ?4 AND node_id = ?5 AND status = 'active'`,
    [reason, now, networkId, userId, nodeId],
  );
  return active.map((r) => ({ ...toGrant(r), status: "revoked", revoked_reason: reason, updated_at: now }));
}

/** Auto-revoke hook #3 & emergency admin revoke-all: revoke all active grants for a user in a network. */
export function revokeActiveUserSecretGrantsForUserInNetwork(
  networkId: string,
  userId: string,
  reason: string,
): UserSecretGrantRow[] {
  const now = Date.now();
  const active = db.all<{
    grant_id: string;
    user_id: string;
    network_id: string;
    secret_key: string;
    node_id: string;
    target_env_name: string;
    status: string;
    revoked_reason: string | null;
    created_at: number | string;
    updated_at: number | string;
  }>(
    `SELECT grant_id, user_id, network_id, secret_key, node_id, target_env_name, status, revoked_reason, created_at, updated_at
       FROM user_secret_grants
      WHERE network_id = ?1 AND user_id = ?2 AND status = 'active'`,
    networkId, userId,
  );
  if (active.length === 0) return [];
  db.run(
    `UPDATE user_secret_grants
        SET status = 'revoked', revoked_reason = ?1, updated_at = ?2
      WHERE network_id = ?3 AND user_id = ?4 AND status = 'active'`,
    [reason, now, networkId, userId],
  );
  return active.map((r) => ({ ...toGrant(r), status: "revoked", revoked_reason: reason, updated_at: now }));
}
