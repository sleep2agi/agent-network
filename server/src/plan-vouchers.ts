// #6148 (PR 1) — ANet Token Plan Global USD voucher creation & atomic redemption
// (e.g. `ANET-PRO-XXXX-XXXX`).
//
// Invariants:
//   - Voucher codes are normalized (trimmed + uppercased) and stored strictly as SHA-256
//     digests + masked hint (`ANET-PRO-****-8F2K`); plaintext is returned once at creation.
//   - Redemption is atomic & concurrency-safe inside `db.transaction()` via
//     `UPDATE plan_vouchers SET used_count = used_count + 1 WHERE voucher_id = ?1 AND used_count < max_uses`
//     combined with `PRIMARY KEY (voucher_id, account_id)` in `plan_voucher_redemptions`.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { db } from "./db.js";
import { parseHubTimestamp } from "./hub-timestamp.js";
import {
  creditAccount,
  getOrCreatePlanAccount,
  getPlanTier,
  type PlanAccountRow,
  type PlanCreditBucket,
} from "./plan-ledger.js";
import { ensurePlanSchema, MICRO_USD_PER_USD } from "./plan-schema.js";

const VOUCHER_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // avoids 0/O/1/I confusion
const VOUCHER_CODE_RE = /^[A-Z0-9][A-Z0-9-]{7,63}$/;
const VOUCHER_PREFIX_RE = /^[A-Z0-9]{2,12}$/;
const MAX_VOUCHER_CREDIT_MICRO_USD = 100_000 * MICRO_USD_PER_USD; // $100,000 cap
const MAX_VOUCHER_USES = 10_000;

export interface PlanVoucherSummary {
  voucher_id: string;
  code_hint: string;
  credit_micro_usd: number;
  credit_bucket: PlanCreditBucket;
  grant_tier_id: string | null;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

export type CreatePlanVoucherResult =
  | { ok: true; code: string; voucher: PlanVoucherSummary }
  | {
      ok: false;
      error:
        | "invalid_credit_amount"
        | "invalid_max_uses"
        | "invalid_tier"
        | "invalid_voucher_code"
        | "invalid_expires_at"
        | "duplicate_voucher_code";
    };

export type RedeemPlanVoucherResult =
  | {
      ok: true;
      voucher_id: string;
      code_hint: string;
      credited_micro_usd: number;
      credit_bucket: PlanCreditBucket;
      grant_tier_id: string | null;
      ledger_id: string;
      account: PlanAccountRow;
    }
  | {
      ok: false;
      httpStatus: 400 | 403 | 404 | 409 | 410;
      error:
        | "invalid_voucher_code"
        | "voucher_not_found"
        | "voucher_expired"
        | "voucher_already_redeemed"
        | "voucher_exhausted"
        | "account_suspended";
    };

export function normalizeVoucherCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

export function hashVoucherCode(normalizedCode: string): string {
  return createHash("sha256").update(normalizedCode, "utf8").digest("hex");
}

function maskVoucherCode(code: string): string {
  const parts = code.split("-");
  if (parts.length >= 4) {
    return `${parts[0]}-${parts[1]}-****-${parts[parts.length - 1]}`;
  }
  if (code.length <= 8) return `${code.slice(0, 2)}****`;
  return `${code.slice(0, 4)}****${code.slice(-4)}`;
}

function randomVoucherSegment(length = 4): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += VOUCHER_ALPHABET[bytes[i]! % VOUCHER_ALPHABET.length];
  }
  return out;
}

function generateVoucherCode(prefix = "PRO"): string {
  const cleanPrefix = VOUCHER_PREFIX_RE.test(prefix.toUpperCase()) ? prefix.toUpperCase() : "PRO";
  return `ANET-${cleanPrefix}-${randomVoucherSegment(4)}-${randomVoucherSegment(4)}`;
}

interface RawVoucherRow {
  voucher_id: string;
  code_hint: string;
  credit_micro_usd: number | string;
  credit_bucket: string;
  grant_tier_id: string | null;
  max_uses: number | string;
  used_count: number | string;
  expires_at: string | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

function mapVoucherRow(r: RawVoucherRow): PlanVoucherSummary {
  return {
    voucher_id: r.voucher_id,
    code_hint: r.code_hint,
    credit_micro_usd: Number(r.credit_micro_usd),
    credit_bucket: r.credit_bucket === "promo" ? "promo" : "paid",
    grant_tier_id: r.grant_tier_id ?? null,
    max_uses: Number(r.max_uses),
    used_count: Number(r.used_count),
    expires_at: r.expires_at ?? null,
    note: r.note ?? null,
    created_by: r.created_by ?? null,
    created_at: r.created_at,
  };
}

/** Hub Admin: mint a single-use or limited-use Global USD voucher code. */
export function createPlanVoucher(input: {
  creditMicroUsd: number;
  creditBucket?: PlanCreditBucket;
  grantTierId?: string | null;
  maxUses?: number;
  expiresAt?: string | null;
  codePrefix?: string;
  customCode?: string | null;
  note?: string | null;
  createdBy?: string | null;
  nowMs?: number;
}): CreatePlanVoucherResult {
  if (
    typeof input.creditMicroUsd !== "number"
    || !Number.isSafeInteger(input.creditMicroUsd)
    || input.creditMicroUsd <= 0
    || input.creditMicroUsd > MAX_VOUCHER_CREDIT_MICRO_USD
  ) {
    return { ok: false, error: "invalid_credit_amount" };
  }

  const maxUses = input.maxUses ?? 1;
  if (typeof maxUses !== "number" || !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > MAX_VOUCHER_USES) {
    return { ok: false, error: "invalid_max_uses" };
  }

  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  const grantTierId = typeof input.grantTierId === "string" && input.grantTierId.trim()
    ? input.grantTierId.trim()
    : null;
  if (grantTierId && !getPlanTier(grantTierId)) {
    return { ok: false, error: "invalid_tier" };
  }

  let expiresAt: string | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== "") {
    if (typeof input.expiresAt !== "string" || input.expiresAt.length > 40 || parseHubTimestamp(input.expiresAt) === null) {
      return { ok: false, error: "invalid_expires_at" };
    }
    expiresAt = input.expiresAt.trim();
  }

  let code: string;
  if (input.customCode) {
    code = normalizeVoucherCode(input.customCode);
    if (!VOUCHER_CODE_RE.test(code)) {
      return { ok: false, error: "invalid_voucher_code" };
    }
  } else {
    const prefix = input.codePrefix
      ?? (grantTierId ? grantTierId.toUpperCase().slice(0, 8) : "TOPUP");
    code = generateVoucherCode(prefix);
  }

  const codeHash = hashVoucherCode(code);
  const existing = db.get<{ voucher_id: string }>(
    "SELECT voucher_id FROM plan_vouchers WHERE code_hash = ?1",
    codeHash,
  );
  if (existing) {
    return { ok: false, error: "duplicate_voucher_code" };
  }

  const voucherId = `pv_${randomUUID()}`;
  const codeHint = maskVoucherCode(code);
  const creditBucket: PlanCreditBucket = input.creditBucket === "promo" ? "promo" : "paid";
  const note = typeof input.note === "string"
    ? input.note.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200) || null
    : null;

  db.run(
    `INSERT INTO plan_vouchers (
       voucher_id, code_hash, code_hint, credit_micro_usd, credit_bucket,
       grant_tier_id, max_uses, used_count, expires_at, note, created_by, created_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10, ?11)`,
    [
      voucherId,
      codeHash,
      codeHint,
      input.creditMicroUsd,
      creditBucket,
      grantTierId,
      maxUses,
      expiresAt,
      note,
      input.createdBy ?? null,
      nowIso,
    ],
  );

  return {
    ok: true,
    code,
    voucher: {
      voucher_id: voucherId,
      code_hint: codeHint,
      credit_micro_usd: input.creditMicroUsd,
      credit_bucket: creditBucket,
      grant_tier_id: grantTierId,
      max_uses: maxUses,
      used_count: 0,
      expires_at: expiresAt,
      note,
      created_by: input.createdBy ?? null,
      created_at: nowIso,
    },
  };
}

/**
 * Atomically redeem a Global USD voucher into a network's plan account.
 * Concurrent duplicate redemptions on a single-use voucher succeed AT MOST ONCE.
 */
export function redeemPlanVoucher(input: {
  code: string;
  networkId: string;
  ownerUserId: string;
  redeemedBy: string;
  nowMs?: number;
}): RedeemPlanVoucherResult {
  if (typeof input.code !== "string") {
    return { ok: false, httpStatus: 400, error: "invalid_voucher_code" };
  }
  const normalized = normalizeVoucherCode(input.code);
  if (!VOUCHER_CODE_RE.test(normalized)) {
    return { ok: false, httpStatus: 400, error: "invalid_voucher_code" };
  }

  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  return db.transaction((): RedeemPlanVoucherResult => {
    const acc = getOrCreatePlanAccount({
      networkId: input.networkId,
      ownerUserId: input.ownerUserId,
      nowMs,
    });
    if (acc.status !== "active") {
      return { ok: false, httpStatus: 403, error: "account_suspended" };
    }

    const codeHash = hashVoucherCode(normalized);
    const raw = db.get<RawVoucherRow>(
      `SELECT voucher_id, code_hint, credit_micro_usd, credit_bucket,
              grant_tier_id, max_uses, used_count, expires_at, note, created_by, created_at
         FROM plan_vouchers WHERE code_hash = ?1`,
      codeHash,
    );
    if (!raw) {
      return { ok: false, httpStatus: 404, error: "voucher_not_found" };
    }

    if (raw.expires_at) {
      const expMs = parseHubTimestamp(raw.expires_at);
      if (expMs !== null && expMs <= nowMs) {
        return { ok: false, httpStatus: 410, error: "voucher_expired" };
      }
    }

    const already = db.get<{ voucher_id: string }>(
      "SELECT voucher_id FROM plan_voucher_redemptions WHERE voucher_id = ?1 AND account_id = ?2",
      raw.voucher_id,
      acc.account_id,
    );
    if (already) {
      return { ok: false, httpStatus: 409, error: "voucher_already_redeemed" };
    }

    const claim = db.run(
      `UPDATE plan_vouchers
          SET used_count = used_count + 1
        WHERE voucher_id = ?1 AND used_count < max_uses`,
      [raw.voucher_id],
    );
    if (claim.changes !== 1) {
      return { ok: false, httpStatus: 409, error: "voucher_exhausted" };
    }

    db.run(
      `INSERT INTO plan_voucher_redemptions (voucher_id, account_id, redeemed_by, redeemed_at)
       VALUES (?1, ?2, ?3, ?4)`,
      [raw.voucher_id, acc.account_id, input.redeemedBy, nowIso],
    );

    const creditAmount = Number(raw.credit_micro_usd);
    const creditBucket: PlanCreditBucket = raw.credit_bucket === "promo" ? "promo" : "paid";
    const credited = creditAccount({
      networkId: input.networkId,
      ownerUserId: input.ownerUserId,
      idempotencyKey: `voucher:${raw.voucher_id}:${acc.account_id}`,
      kind: "voucher_redeem",
      creditMicroUsd: creditAmount,
      bucket: creditBucket,
      grantTierId: raw.grant_tier_id ?? undefined,
      meta: { voucher_id: raw.voucher_id, code_hint: raw.code_hint, redeemed_by: input.redeemedBy },
      nowMs,
    });
    if (!credited.ok) {
      throw new Error(`voucher_credit_failed:${credited.error}`);
    }

    return {
      ok: true,
      voucher_id: raw.voucher_id,
      code_hint: raw.code_hint,
      credited_micro_usd: creditAmount,
      credit_bucket: creditBucket,
      grant_tier_id: raw.grant_tier_id ?? null,
      ledger_id: credited.ledger_id,
      account: credited.account,
    };
  });
}

/** Hub Admin: list created vouchers (never exposes hashes or plaintext codes). */
export function listPlanVouchers(limit = 50): PlanVoucherSummary[] {
  ensurePlanSchema();
  const cap = Math.max(1, Math.min(200, Math.floor(limit)));
  return db.all<RawVoucherRow>(
    `SELECT voucher_id, code_hint, credit_micro_usd, credit_bucket,
            grant_tier_id, max_uses, used_count, expires_at, note, created_by, created_at
       FROM plan_vouchers
      ORDER BY created_at DESC, voucher_id DESC
      LIMIT ?1`,
    cap,
  ).map(mapVoucherRow);
}
