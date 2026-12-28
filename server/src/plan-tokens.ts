// #6917 (parent #6148 PR 2) — ANet Token Plan virtual tokens (`anet_plan_<8>_<32>`).
// Stores ONLY SHA-256 hash + prefix + optional expiry; plaintext is returned once on creation.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { db } from "./db.js";
import type { DbAdapter } from "./db-adapter.js";
import { ensureDefaultPlanTiers } from "./plan-ledger.js";

export interface PlanTokenView {
  token_id: string; account_id: string; network_id: string; token_prefix: string;
  label: string | null; status: string; expires_at: string | null;
  last_used_at: string | null; created_by: string | null; created_at: string; revoked_at: string | null;
}

export interface IssuePlanTokenInput {
  networkId: string; ownerUserId: string; createdBy: string;
  label?: string | null; expiresAt?: string | null; nowMs?: number;
}

export type IssuePlanTokenResult =
  | { ok: true; token: PlanTokenView; plaintext: string }
  | { ok: false; error: "invalid_label" | "invalid_expires_at" };

export function hashPlanSecret(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function assertPlanTxSupported(adapter: DbAdapter): void {
  if (adapter.transactionalFeaturesRefusal !== null) {
    throw new Error(`plan_tx_refused: ${adapter.transactionalFeaturesRefusal}`);
  }
}

export function ensurePlanAccountRow(
  networkId: string, ownerUserId: string, adapter: DbAdapter = db, nowIso = new Date().toISOString(),
): string {
  ensureDefaultPlanTiers(adapter, nowIso);
  const existing = adapter.get<{ account_id: string }>(
    "SELECT account_id FROM plan_accounts WHERE network_id = ?1", networkId,
  );
  if (existing) return existing.account_id;
  const accountId = `pa_${randomUUID()}`;
  adapter.run(
    `INSERT INTO plan_accounts (account_id, owner_user_id, network_id, tier_id, status, promo_balance_micro_usd, balance_micro_usd, held_micro_usd, daily_spent_micro_usd, created_at, updated_at)
     VALUES (?1, ?2, ?3, 'topup', 'active', 0, 0, 0, 0, ?4, ?4) ON CONFLICT(network_id) DO NOTHING`,
    [accountId, ownerUserId, networkId, nowIso],
  );
  return adapter.get<{ account_id: string }>(
    "SELECT account_id FROM plan_accounts WHERE network_id = ?1", networkId,
  )!.account_id;
}

export function issuePlanToken(input: IssuePlanTokenInput, adapter: DbAdapter = db): IssuePlanTokenResult {
  const label = input.label == null ? null : String(input.label).trim();
  if (label !== null && (label.length > 80 || /[\x00-\x1f\x7f]/.test(label))) return { ok: false, error: "invalid_label" };
  const nowMs = input.nowMs ?? Date.now();
  let expiresAt: string | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== "") {
    const ms = Date.parse(String(input.expiresAt));
    if (!Number.isFinite(ms) || ms <= nowMs) return { ok: false, error: "invalid_expires_at" };
    expiresAt = new Date(ms).toISOString();
  }
  assertPlanTxSupported(adapter);
  const nowIso = new Date(nowMs).toISOString();
  const prefix8 = randomBytes(4).toString("hex");
  const secret32 = randomBytes(16).toString("hex");
  const tokenPrefix = `anet_plan_${prefix8}`;
  const plaintext = `${tokenPrefix}_${secret32}`;
  const tokenHash = hashPlanSecret(plaintext);
  const tokenId = `pt_${randomUUID()}`;

  const token = adapter.transaction((): PlanTokenView => {
    const accountId = ensurePlanAccountRow(input.networkId, input.ownerUserId, adapter, nowIso);
    adapter.run(
      `INSERT INTO plan_tokens (token_id, account_id, network_id, token_prefix, token_hash, label, status, expires_at, created_by, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'active', ?7, ?8, ?9)`,
      [tokenId, accountId, input.networkId, tokenPrefix, tokenHash, label || null, expiresAt, input.createdBy, nowIso],
    );
    return {
      token_id: tokenId, account_id: accountId, network_id: input.networkId, token_prefix: tokenPrefix,
      label: label || null, status: "active", expires_at: expiresAt, last_used_at: null,
      created_by: input.createdBy, created_at: nowIso, revoked_at: null,
    };
  });
  return { ok: true, token, plaintext };
}

export function listPlanTokens(networkId: string, adapter: DbAdapter = db): PlanTokenView[] {
  return adapter.all<PlanTokenView>(
    `SELECT token_id, account_id, network_id, token_prefix, label, status, expires_at, last_used_at, created_by, created_at, revoked_at
       FROM plan_tokens WHERE network_id = ?1 ORDER BY created_at DESC, token_id DESC`,
    networkId,
  );
}

export function revokePlanToken(
  networkId: string, tokenId: string, nowMs = Date.now(), adapter: DbAdapter = db,
): { ok: true; revoked: boolean; alreadyRevoked?: boolean } | { ok: false; error: "token_not_found" } {
  assertPlanTxSupported(adapter);
  const nowIso = new Date(nowMs).toISOString();
  return adapter.transaction(() => {
    const r = adapter.run(
      "UPDATE plan_tokens SET status = 'revoked', revoked_at = ?1 WHERE token_id = ?2 AND network_id = ?3 AND status = 'active'",
      [nowIso, tokenId, networkId],
    );
    if (r.changes === 1) return { ok: true as const, revoked: true };
    const existing = adapter.get<{ status: string }>(
      "SELECT status FROM plan_tokens WHERE token_id = ?1 AND network_id = ?2", tokenId, networkId,
    );
    if (!existing) return { ok: false as const, error: "token_not_found" as const };
    return { ok: true as const, revoked: false, alreadyRevoked: true };
  });
}

const LAST_USED_THROTTLE_MS = 60_000;

export function verifyPlanToken(rawToken: string, nowMs = Date.now(), adapter: DbAdapter = db): { token_id: string; account_id: string; network_id: string } | null {
  if (!rawToken || !rawToken.startsWith("anet_plan_")) return null;
  const row = adapter.get<{ token_id: string; account_id: string; network_id: string; status: string; expires_at: string | null; last_used_at: string | null }>(
    "SELECT token_id, account_id, network_id, status, expires_at, last_used_at FROM plan_tokens WHERE token_hash = ?1",
    hashPlanSecret(rawToken),
  );
  if (!row || row.status !== "active") return null;
  if (row.expires_at && Date.parse(row.expires_at) <= nowMs) return null;
  if (!row.last_used_at || nowMs - Date.parse(row.last_used_at) >= LAST_USED_THROTTLE_MS) {
    try {
      adapter.run("UPDATE plan_tokens SET last_used_at = ?1 WHERE token_id = ?2", [new Date(nowMs).toISOString(), row.token_id]);
    } catch {}
  }
  return { token_id: row.token_id, account_id: row.account_id, network_id: row.network_id };
}
