// #6912 (parent #6148 PR 1) — ANet Token Plan atomic credit ledger (SQLite + PostgreSQL).
// Enforces zero double-spend, zero negative penetration, at-most-once settlement,
// paid-wallet-first refunds, and lazy Global USD tier seeding.

import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import type { DbAdapter } from "./db-adapter.js";
import { MICRO_USD_PER_USD } from "./plan-schema.js";

export const DEFAULT_HOLD_TTL_MS = 10 * 60 * 1000;

export interface PlanTierSeed {
  tier_id: string; name: string; monthly_price_cents: number; monthly_credit_micro_usd: number;
  rpm_limit: number; tpm_limit: number; daily_cap_micro_usd: number; allowed_models_json: string;
}

export const DEFAULT_PLAN_TIERS: ReadonlyArray<PlanTierSeed> = [
  { tier_id: "free", name: "Free Trial", monthly_price_cents: 0, monthly_credit_micro_usd: MICRO_USD_PER_USD, rpm_limit: 20, tpm_limit: 120_000, daily_cap_micro_usd: 500_000, allowed_models_json: '["deepseek-chat","gpt-5-mini","claude-haiku-4-5"]' },
  { tier_id: "pro", name: "Pro", monthly_price_cents: 990, monthly_credit_micro_usd: 9_900_000, rpm_limit: 120, tpm_limit: 600_000, daily_cap_micro_usd: 0, allowed_models_json: '["*"]' },
  { tier_id: "team", name: "Team", monthly_price_cents: 3900, monthly_credit_micro_usd: 39 * MICRO_USD_PER_USD, rpm_limit: 300, tpm_limit: 1_500_000, daily_cap_micro_usd: 0, allowed_models_json: '["*"]' },
  { tier_id: "topup", name: "Pay-as-you-go", monthly_price_cents: 0, monthly_credit_micro_usd: 0, rpm_limit: 120, tpm_limit: 600_000, daily_cap_micro_usd: 0, allowed_models_json: '["*"]' },
];

export interface UsageCostInput {
  uncachedInputTokens: number; cachedInputTokens: number; outputTokens: number;
  inputPer1MMicroUsd: number; cachedInputPer1MMicroUsd: number; outputPer1MMicroUsd: number;
}
export interface HoldCreditsInput {
  requestId: string; accountId: string; tokenId: string; modelId: string;
  holdMicroUsd: number; ttlMs?: number; nowMs?: number;
}
export type HoldCreditsResult =
  | { ok: true; requestId: string; heldPromoMicroUsd: number; heldPaidMicroUsd: number; heldTotalMicroUsd: number; expiresAt: number }
  | { ok: false; error: "invalid_input" | "duplicate_request_id" | "account_not_found" | "account_inactive" | "daily_cap_exceeded" | "insufficient_balance"; balanceMicroUsd?: number; requiredMicroUsd?: number; dailyCapMicroUsd?: number; dailySpentMicroUsd?: number };
export interface SettleHoldInput {
  requestId: string; actualCostMicroUsd: number; upstreamCostMicroUsd?: number | null;
  inputTokens?: number | null; cachedInputTokens?: number | null; outputTokens?: number | null;
  metaJson?: string | null; nowMs?: number;
}
export type SettleHoldResult =
  | { ok: true; alreadySettled: boolean; ledgerId: string | null; chargedPromoMicroUsd: number; chargedPaidMicroUsd: number; refundedPromoMicroUsd: number; refundedPaidMicroUsd: number; balanceAfterMicroUsd: number }
  | { ok: false; error: "invalid_input" | "hold_not_found" | "hold_already_released" };
export interface ReleaseExpiredHoldsResult { releasedCount: number; releasedMicroUsd: number }

const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function assertAtomicTx(adapter: DbAdapter): void {
  if (adapter.transactionalFeaturesRefusal !== null) {
    throw new Error(`plan_ledger_tx_refused: ${adapter.transactionalFeaturesRefusal}`);
  }
}

export function computeUsageCostMicroUsd(i: UsageCostInput): number {
  if (![i.uncachedInputTokens, i.cachedInputTokens, i.outputTokens, i.inputPer1MMicroUsd, i.cachedInputPer1MMicroUsd, i.outputPer1MMicroUsd].every(isNonNegInt)) {
    throw new RangeError("invalid_usage_cost_input");
  }
  const num = BigInt(i.uncachedInputTokens) * BigInt(i.inputPer1MMicroUsd)
    + BigInt(i.cachedInputTokens) * BigInt(i.cachedInputPer1MMicroUsd)
    + BigInt(i.outputTokens) * BigInt(i.outputPer1MMicroUsd);
  const cost = Number((num + 999_999n) / 1_000_000n);
  if (!Number.isSafeInteger(cost)) throw new RangeError("usage_cost_overflow");
  return cost;
}

export function ensureDefaultPlanTiers(adapter: DbAdapter = db, nowIso = new Date().toISOString()): number {
  assertAtomicTx(adapter);
  return adapter.transaction(() => DEFAULT_PLAN_TIERS.reduce((n, t) => n + adapter.run(
    `INSERT INTO plan_tiers (tier_id, name, monthly_price_cents, monthly_credit_micro_usd, rpm_limit, tpm_limit, daily_cap_micro_usd, allowed_models_json, enabled, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9) ON CONFLICT(tier_id) DO NOTHING`,
    [t.tier_id, t.name, t.monthly_price_cents, t.monthly_credit_micro_usd, t.rpm_limit, t.tpm_limit, t.daily_cap_micro_usd, t.allowed_models_json, nowIso],
  ).changes, 0));
}

export function holdCredits(input: HoldCreditsInput, adapter: DbAdapter = db): HoldCreditsResult {
  if (!input.requestId?.trim() || !input.accountId?.trim() || !input.tokenId?.trim() || !input.modelId?.trim() || !isNonNegInt(input.holdMicroUsd) || input.holdMicroUsd <= 0) {
    return { ok: false, error: "invalid_input" };
  }
  assertAtomicTx(adapter);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const todayUtc = nowIso.slice(0, 10);
  const expiresAt = nowMs + (isNonNegInt(input.ttlMs) && input.ttlMs > 0 ? input.ttlMs : DEFAULT_HOLD_TTL_MS);

  return adapter.transaction((): HoldCreditsResult => {
    if (adapter.get("SELECT request_id FROM plan_holds WHERE request_id = ?1", input.requestId)) {
      return { ok: false, error: "duplicate_request_id" };
    }
    const acc = adapter.get<{
      status: string; tier_id: string; promo_balance_micro_usd: number | string; promo_expires_at: string | null;
      balance_micro_usd: number | string; daily_spent_date: string | null; daily_spent_micro_usd: number | string;
    }>("SELECT status, tier_id, promo_balance_micro_usd, promo_expires_at, balance_micro_usd, daily_spent_date, daily_spent_micro_usd FROM plan_accounts WHERE account_id = ?1", input.accountId);
    if (!acc) return { ok: false, error: "account_not_found" };
    if (acc.status !== "active") return { ok: false, error: "account_inactive" };

    let promo = Number(acc.promo_balance_micro_usd);
    if (promo > 0 && acc.promo_expires_at && Date.parse(acc.promo_expires_at) <= nowMs) {
      adapter.run("UPDATE plan_accounts SET promo_balance_micro_usd = 0, updated_at = ?1 WHERE account_id = ?2 AND promo_expires_at = ?3", [nowIso, input.accountId, acc.promo_expires_at]);
      promo = 0;
    }
    const dailyCap = Number(adapter.get<{ daily_cap_micro_usd: number | string }>("SELECT daily_cap_micro_usd FROM plan_tiers WHERE tier_id = ?1", acc.tier_id)?.daily_cap_micro_usd ?? 0);
    const dailySpent = acc.daily_spent_date === todayUtc ? Number(acc.daily_spent_micro_usd) : 0;
    if (dailyCap > 0 && dailySpent + input.holdMicroUsd > dailyCap) {
      return { ok: false, error: "daily_cap_exceeded", dailyCapMicroUsd: dailyCap, dailySpentMicroUsd: dailySpent, requiredMicroUsd: input.holdMicroUsd };
    }
    const paid = Number(acc.balance_micro_usd);
    if (promo + paid < input.holdMicroUsd) {
      return { ok: false, error: "insufficient_balance", balanceMicroUsd: promo + paid, requiredMicroUsd: input.holdMicroUsd };
    }
    const needPromo = Math.min(promo, input.holdMicroUsd);
    const needPaid = input.holdMicroUsd - needPromo;
    const upd = adapter.run(
      `UPDATE plan_accounts
          SET promo_balance_micro_usd = promo_balance_micro_usd - ?1, balance_micro_usd = balance_micro_usd - ?2,
              held_micro_usd = held_micro_usd + ?3,
              daily_spent_micro_usd = CASE WHEN daily_spent_date = ?4 THEN daily_spent_micro_usd + ?3 ELSE ?3 END,
              daily_spent_date = ?4, updated_at = ?5
        WHERE account_id = ?6 AND status = 'active' AND promo_balance_micro_usd >= ?1 AND balance_micro_usd >= ?2
          AND (CAST(?7 AS INTEGER) = 0 OR (CASE WHEN daily_spent_date = ?4 THEN daily_spent_micro_usd ELSE 0 END) + ?3 <= CAST(?7 AS INTEGER))`,
      [needPromo, needPaid, input.holdMicroUsd, todayUtc, nowIso, input.accountId, dailyCap],
    );
    if (upd.changes !== 1) return { ok: false, error: "insufficient_balance", balanceMicroUsd: promo + paid, requiredMicroUsd: input.holdMicroUsd };
    adapter.run(
      `INSERT INTO plan_holds (request_id, account_id, token_id, model_id, held_promo_micro_usd, held_paid_micro_usd, status, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'held', ?7, ?8)`,
      [input.requestId, input.accountId, input.tokenId, input.modelId, needPromo, needPaid, expiresAt, nowIso],
    );
    return { ok: true, requestId: input.requestId, heldPromoMicroUsd: needPromo, heldPaidMicroUsd: needPaid, heldTotalMicroUsd: input.holdMicroUsd, expiresAt };
  });
}

export function settleHold(input: SettleHoldInput, adapter: DbAdapter = db): SettleHoldResult {
  if (!input.requestId?.trim() || !isNonNegInt(input.actualCostMicroUsd)) return { ok: false, error: "invalid_input" };
  if (input.upstreamCostMicroUsd != null && !isNonNegInt(input.upstreamCostMicroUsd)) return { ok: false, error: "invalid_input" };
  assertAtomicTx(adapter);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return adapter.transaction((): SettleHoldResult => {
    const claim = adapter.run("UPDATE plan_holds SET status = 'settled', settled_at = ?1 WHERE request_id = ?2 AND status = 'held'", [nowIso, input.requestId]);
    const hold = adapter.get<{ account_id: string; model_id: string; held_promo_micro_usd: number | string; held_paid_micro_usd: number | string; status: string; created_at: string }>(
      "SELECT account_id, model_id, held_promo_micro_usd, held_paid_micro_usd, status, created_at FROM plan_holds WHERE request_id = ?1", input.requestId,
    );
    if (!hold) return { ok: false, error: "hold_not_found" };
    if (claim.changes === 0) {
      if (hold.status === "released") return { ok: false, error: "hold_already_released" };
      const existing = adapter.get<{ ledger_id: string; delta_promo_micro_usd: number | string; delta_paid_micro_usd: number | string; balance_after_micro_usd: number | string }>(
        "SELECT ledger_id, delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd FROM plan_ledger WHERE idempotency_key = ?1", `usage:${input.requestId}`,
      );
      return {
        ok: true, alreadySettled: true, ledgerId: existing?.ledger_id ?? null,
        chargedPromoMicroUsd: Math.abs(Number(existing?.delta_promo_micro_usd ?? 0)), chargedPaidMicroUsd: Math.abs(Number(existing?.delta_paid_micro_usd ?? 0)),
        refundedPromoMicroUsd: 0, refundedPaidMicroUsd: 0, balanceAfterMicroUsd: Number(existing?.balance_after_micro_usd ?? 0),
      };
    }

    const heldPromo = Number(hold.held_promo_micro_usd), heldPaid = Number(hold.held_paid_micro_usd), heldTotal = heldPromo + heldPaid;
    const acc = adapter.get<{ network_id: string; promo_balance_micro_usd: number | string; promo_expires_at: string | null; balance_micro_usd: number | string; daily_spent_date: string | null }>(
      "SELECT network_id, promo_balance_micro_usd, promo_expires_at, balance_micro_usd, daily_spent_date FROM plan_accounts WHERE account_id = ?1", hold.account_id,
    )!;
    let refundPaid = 0, refundPromo = 0, extraPaid = 0, extraPromo = 0;
    if (input.actualCostMicroUsd <= heldTotal) {
      const refund = heldTotal - input.actualCostMicroUsd;
      refundPaid = Math.min(heldPaid, refund);
      refundPromo = refund - refundPaid;
    } else {
      const extra = input.actualCostMicroUsd - heldTotal;
      extraPaid = Math.min(Number(acc.balance_micro_usd), extra);
      const validPromo = acc.promo_expires_at && Date.parse(acc.promo_expires_at) <= nowMs ? 0 : Number(acc.promo_balance_micro_usd);
      extraPromo = Math.min(validPromo, extra - extraPaid);
    }
    const dailyDelta = hold.created_at.slice(0, 10) === acc.daily_spent_date ? (extraPaid + extraPromo) - (refundPaid + refundPromo) : 0;
    adapter.run(
      `UPDATE plan_accounts
          SET promo_balance_micro_usd = CASE WHEN promo_balance_micro_usd + ?1 >= 0 THEN promo_balance_micro_usd + ?1 ELSE 0 END,
              balance_micro_usd = CASE WHEN balance_micro_usd + ?2 >= 0 THEN balance_micro_usd + ?2 ELSE 0 END,
              held_micro_usd = CASE WHEN held_micro_usd >= ?3 THEN held_micro_usd - ?3 ELSE 0 END,
              daily_spent_micro_usd = CASE WHEN daily_spent_micro_usd + ?4 >= 0 THEN daily_spent_micro_usd + ?4 ELSE 0 END,
              updated_at = ?5
        WHERE account_id = ?6`,
      [refundPromo - extraPromo, refundPaid - extraPaid, heldTotal, dailyDelta, nowIso, hold.account_id],
    );
    const after = adapter.get<{ promo_balance_micro_usd: number | string; balance_micro_usd: number | string }>(
      "SELECT promo_balance_micro_usd, balance_micro_usd FROM plan_accounts WHERE account_id = ?1", hold.account_id,
    )!;
    const balanceAfter = Number(after.promo_balance_micro_usd) + Number(after.balance_micro_usd);
    const chargedPromo = heldPromo - refundPromo + extraPromo, chargedPaid = heldPaid - refundPaid + extraPaid;
    const ledgerId = `pl_${randomUUID()}`;
    adapter.run(
      `INSERT INTO plan_ledger (ledger_id, account_id, network_id, idempotency_key, kind, delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd, model_id, input_tokens, cached_input_tokens, output_tokens, upstream_cost_micro_usd, meta_json, created_at)
       VALUES (?1, ?2, ?3, ?4, 'usage_debit', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) ON CONFLICT(idempotency_key) DO NOTHING`,
      [ledgerId, hold.account_id, acc.network_id, `usage:${input.requestId}`, -chargedPromo, -chargedPaid, balanceAfter, hold.model_id, input.inputTokens ?? null, input.cachedInputTokens ?? null, input.outputTokens ?? null, input.upstreamCostMicroUsd ?? null, input.metaJson ?? null, nowIso],
    );
    return { ok: true, alreadySettled: false, ledgerId, chargedPromoMicroUsd: chargedPromo, chargedPaidMicroUsd: chargedPaid, refundedPromoMicroUsd: refundPromo, refundedPaidMicroUsd: refundPaid, balanceAfterMicroUsd: balanceAfter };
  });
}

export function releaseExpiredHolds(nowMs = Date.now(), adapter: DbAdapter = db): ReleaseExpiredHoldsResult {
  assertAtomicTx(adapter);
  const nowIso = new Date(nowMs).toISOString();
  return adapter.transaction(() => {
    const expired = adapter.all<{ request_id: string; account_id: string; held_promo_micro_usd: number | string; held_paid_micro_usd: number | string; created_at: string }>(
      "SELECT request_id, account_id, held_promo_micro_usd, held_paid_micro_usd, created_at FROM plan_holds WHERE status = 'held' AND expires_at <= ?1 ORDER BY expires_at ASC LIMIT 200", nowMs,
    );
    let releasedCount = 0, releasedMicroUsd = 0;
    for (const h of expired) {
      if (adapter.run("UPDATE plan_holds SET status = 'released', settled_at = ?1 WHERE request_id = ?2 AND status = 'held'", [nowIso, h.request_id]).changes !== 1) continue;
      const promo = Number(h.held_promo_micro_usd), paid = Number(h.held_paid_micro_usd), total = promo + paid;
      adapter.run(
        `UPDATE plan_accounts
            SET promo_balance_micro_usd = promo_balance_micro_usd + ?1, balance_micro_usd = balance_micro_usd + ?2,
                held_micro_usd = CASE WHEN held_micro_usd >= ?3 THEN held_micro_usd - ?3 ELSE 0 END,
                daily_spent_micro_usd = CASE WHEN daily_spent_date = ?4 THEN (CASE WHEN daily_spent_micro_usd >= ?3 THEN daily_spent_micro_usd - ?3 ELSE 0 END) ELSE daily_spent_micro_usd END,
                updated_at = ?5 WHERE account_id = ?6`,
        [promo, paid, total, h.created_at.slice(0, 10), nowIso, h.account_id],
      );
      releasedCount++;
      releasedMicroUsd += total;
    }
    return { releasedCount, releasedMicroUsd };
  });
}
