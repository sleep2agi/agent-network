// #6917 (parent #6148 PR 2) — ANet Token Plan Day 1 vouchers (admin issue + atomic owner redeem).
// Stores ONLY SHA-256 hash + masked hint; conditional UPDATE prevents concurrent double-spend.

import { randomBytes, randomUUID } from "node:crypto";
import { db } from "./db.js";
import type { DbAdapter } from "./db-adapter.js";
import { ensureDefaultPlanTiers } from "./plan-ledger.js";
import { assertPlanTxSupported, ensurePlanAccountRow, hashPlanSecret } from "./plan-tokens.js";

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
class VoucherExhaustedRollback extends Error {}

function randomCodePart(len: number): string {
  const buf = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[buf[i]! % CODE_ALPHABET.length];
  return out;
}

export const normalizeVoucherCode = (raw: string): string => raw.trim().toUpperCase();

export interface PlanVoucherView {
  voucher_id: string; code_hint: string; credit_micro_usd: number; credit_bucket: string;
  grant_tier_id: string | null; max_uses: number; used_count: number;
  expires_at: string | null; note: string | null; created_by: string | null; created_at: string;
}

export interface CreateVoucherInput {
  creditMicroUsd: number; creditBucket?: "paid" | "promo"; grantTierId?: string | null;
  maxUses?: number; expiresAt?: string | null; note?: string | null; createdBy: string; nowMs?: number;
}

export type CreateVoucherResult =
  | { ok: true; voucher: PlanVoucherView; code: string }
  | { ok: false; error: "invalid_credit" | "invalid_bucket" | "invalid_tier" | "invalid_max_uses" | "invalid_expires_at" | "invalid_note" };

export type RedeemVoucherResult =
  | { ok: true; redemptionId: string; ledgerId: string; voucherId: string; creditMicroUsd: number; creditBucket: string; tierId: string; balanceAfterMicroUsd: number }
  | { ok: false; error: "invalid_code" | "voucher_not_found" | "voucher_expired" | "voucher_exhausted" | "voucher_already_redeemed" };

export function createPlanVoucher(input: CreateVoucherInput, adapter: DbAdapter = db): CreateVoucherResult {
  if (!Number.isSafeInteger(input.creditMicroUsd) || input.creditMicroUsd <= 0) return { ok: false, error: "invalid_credit" };
  const bucket = input.creditBucket ?? "paid";
  if (bucket !== "paid" && bucket !== "promo") return { ok: false, error: "invalid_bucket" };
  const maxUses = input.maxUses ?? 1;
  if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 10_000) return { ok: false, error: "invalid_max_uses" };
  const note = input.note == null ? null : String(input.note).trim();
  if (note !== null && (note.length > 200 || /[\x00-\x1f\x7f]/.test(note))) return { ok: false, error: "invalid_note" };
  const nowMs = input.nowMs ?? Date.now();
  let expiresAt: string | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== "") {
    const ms = Date.parse(String(input.expiresAt));
    if (!Number.isFinite(ms) || ms <= nowMs) return { ok: false, error: "invalid_expires_at" };
    expiresAt = new Date(ms).toISOString();
  }
  assertPlanTxSupported(adapter);
  const nowIso = new Date(nowMs).toISOString();
  const grantTierId = input.grantTierId ? String(input.grantTierId).trim() : null;
  const tag = (grantTierId || "PRO").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) || "PRO";
  const part1 = randomCodePart(4), part2 = randomCodePart(4);
  const code = `ANET-${tag}-${part1}-${part2}`, codeHint = `ANET-${tag}-****-**${part2.slice(-2)}`, voucherId = `pv_${randomUUID()}`;

  return adapter.transaction((): CreateVoucherResult => {
    ensureDefaultPlanTiers(adapter, nowIso);
    if (grantTierId && !adapter.get("SELECT tier_id FROM plan_tiers WHERE tier_id = ?1", grantTierId)) {
      return { ok: false, error: "invalid_tier" };
    }
    adapter.run(
      `INSERT INTO plan_vouchers (voucher_id, code_hash, code_hint, credit_micro_usd, credit_bucket, grant_tier_id, max_uses, used_count, expires_at, note, created_by, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10, ?11)`,
      [voucherId, hashPlanSecret(code), codeHint, input.creditMicroUsd, bucket, grantTierId, maxUses, expiresAt, note || null, input.createdBy, nowIso],
    );
    return {
      ok: true, code,
      voucher: {
        voucher_id: voucherId, code_hint: codeHint, credit_micro_usd: input.creditMicroUsd, credit_bucket: bucket,
        grant_tier_id: grantTierId, max_uses: maxUses, used_count: 0, expires_at: expiresAt,
        note: note || null, created_by: input.createdBy, created_at: nowIso,
      },
    };
  });
}

export function listPlanVouchers(adapter: DbAdapter = db): PlanVoucherView[] {
  return adapter.all<PlanVoucherView>(
    `SELECT voucher_id, code_hint, credit_micro_usd, credit_bucket, grant_tier_id, max_uses, used_count, expires_at, note, created_by, created_at
       FROM plan_vouchers ORDER BY created_at DESC, voucher_id DESC LIMIT 200`,
  ).map((v) => ({
    ...v,
    credit_micro_usd: Number(v.credit_micro_usd),
    max_uses: Number(v.max_uses),
    used_count: Number(v.used_count),
  }));
}

export function redeemPlanVoucher(
  input: { code: string; networkId: string; ownerUserId: string; redeemedBy: string; nowMs?: number },
  adapter: DbAdapter = db,
): RedeemVoucherResult {
  const normalized = typeof input.code === "string" ? normalizeVoucherCode(input.code) : "";
  if (!normalized || normalized.length > 64) return { ok: false, error: "invalid_code" };
  assertPlanTxSupported(adapter);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  try {
    return adapter.transaction((): RedeemVoucherResult => {
      const voucher = adapter.get<{
        voucher_id: string; credit_micro_usd: number | string; credit_bucket: string;
        grant_tier_id: string | null; expires_at: string | null;
      }>("SELECT voucher_id, credit_micro_usd, credit_bucket, grant_tier_id, expires_at FROM plan_vouchers WHERE code_hash = ?1", hashPlanSecret(normalized));
      if (!voucher) return { ok: false, error: "voucher_not_found" };
      if (voucher.expires_at && Date.parse(voucher.expires_at) <= nowMs) return { ok: false, error: "voucher_expired" };

      const accountId = ensurePlanAccountRow(input.networkId, input.ownerUserId, adapter, nowIso);
      const rec = adapter.run(
        "INSERT INTO plan_voucher_redemptions (voucher_id, account_id, redeemed_by, redeemed_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(voucher_id, account_id) DO NOTHING",
        [voucher.voucher_id, accountId, input.redeemedBy, nowIso],
      );
      if (rec.changes !== 1) return { ok: false, error: "voucher_already_redeemed" };

      const claim = adapter.run(
        "UPDATE plan_vouchers SET used_count = used_count + 1 WHERE voucher_id = ?1 AND used_count < max_uses",
        [voucher.voucher_id],
      );
      if (claim.changes !== 1) throw new VoucherExhaustedRollback();

      const credit = Number(voucher.credit_micro_usd);
      const deltaPromo = voucher.credit_bucket === "promo" ? credit : 0;
      const deltaPaid = voucher.credit_bucket === "promo" ? 0 : credit;
      adapter.run(
        `UPDATE plan_accounts
            SET promo_balance_micro_usd = promo_balance_micro_usd + ?1,
                balance_micro_usd = balance_micro_usd + ?2,
                tier_id = COALESCE(?3, tier_id), updated_at = ?4
          WHERE account_id = ?5`,
        [deltaPromo, deltaPaid, voucher.grant_tier_id, nowIso, accountId],
      );
      const after = adapter.get<{ tier_id: string; promo_balance_micro_usd: number | string; balance_micro_usd: number | string }>(
        "SELECT tier_id, promo_balance_micro_usd, balance_micro_usd FROM plan_accounts WHERE account_id = ?1", accountId,
      )!;
      const balanceAfter = Number(after.promo_balance_micro_usd) + Number(after.balance_micro_usd);
      const redemptionId = `${voucher.voucher_id}:${accountId}`;
      const ledgerId = `pl_${randomUUID()}`;
      adapter.run(
        `INSERT INTO plan_ledger (ledger_id, account_id, network_id, idempotency_key, kind, delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd, meta_json, created_at)
         VALUES (?1, ?2, ?3, ?4, 'voucher_redeem', ?5, ?6, ?7, ?8, ?9) ON CONFLICT(idempotency_key) DO NOTHING`,
        [ledgerId, accountId, input.networkId, `voucher:${redemptionId}`, deltaPromo, deltaPaid, balanceAfter, JSON.stringify({ voucher_id: voucher.voucher_id, redeemed_by: input.redeemedBy }), nowIso],
      );
      return { ok: true, redemptionId, ledgerId, voucherId: voucher.voucher_id, creditMicroUsd: credit, creditBucket: voucher.credit_bucket, tierId: after.tier_id, balanceAfterMicroUsd: balanceAfter };
    });
  } catch (err) {
    if (err instanceof VoucherExhaustedRollback) return { ok: false, error: "voucher_exhausted" };
    throw err;
  }
}
