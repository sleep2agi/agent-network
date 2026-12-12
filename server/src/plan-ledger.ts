// #6148 (PR 1) — ANet Token Plan core ledger, Global USD integer pricing,
// free-trial anti-abuse, atomic hold/settle/release concurrency guards,
// and model pricing CRUD (SQLite + PostgreSQL dual-stack).

import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { parseHubTimestamp } from "./hub-timestamp.js";
import {
  ensurePlanSchema,
  MICRO_USD_PER_USD,
  PLAN_DEFAULT_HOLD_TTL_MS,
  PLAN_FREE_TRIAL_CREDIT_MICRO_USD,
  PLAN_FREE_TRIAL_DAYS,
  PLAN_MAX_HOLD_TTL_MS,
} from "./plan-schema.js";

// ── Types ──

export type PlanAccountStatus = "active" | "suspended";
export type PlanCreditBucket = "promo" | "paid";
export type PlanLedgerKind =
  | "trial_grant"
  | "promo_expired"
  | "voucher_redeem"
  | "payment_topup"
  | "subscription_reset"
  | "usage_debit"
  | "refund"
  | "admin_adjust";
export type PlanModelProtocol =
  | "openai-chat-completions"
  | "openai-responses"
  | "anthropic-messages";

export interface PlanTierRow {
  tier_id: string;
  name: string;
  monthly_price_cents: number;
  monthly_credit_micro_usd: number;
  rpm_limit: number;
  tpm_limit: number;
  daily_cap_micro_usd: number;
  allowed_models: string[];
  enabled: boolean;
  updated_at: string;
}

export interface PlanAccountRow {
  account_id: string;
  owner_user_id: string;
  network_id: string;
  tier_id: string;
  status: PlanAccountStatus;
  promo_balance_micro_usd: number;
  balance_micro_usd: number;
  held_micro_usd: number;
  total_available_micro_usd: number;
  daily_spent_day: string | null;
  daily_spent_micro_usd: number;
  promo_expires_at: string | null;
  cycle_reset_at: string | null;
  trial_claimed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlanLedgerRow {
  ledger_id: string;
  account_id: string;
  network_id: string;
  idempotency_key: string;
  kind: PlanLedgerKind;
  delta_promo_micro_usd: number;
  delta_paid_micro_usd: number;
  balance_after_micro_usd: number;
  model_id: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  upstream_cost_micro_usd: number | null;
  meta_json: string | null;
  created_at: string;
}

export interface PlanModelPricingRow {
  model_id: string;
  upstream_id: string;
  upstream_model: string;
  protocol: PlanModelProtocol;
  input_per_1m_micro_usd: number;
  cached_input_per_1m_micro_usd: number;
  output_per_1m_micro_usd: number;
  upstream_in_per_1m_micro_usd: number;
  upstream_out_per_1m_micro_usd: number;
  markup_bps: number;
  max_output_tokens: number;
  enabled: boolean;
  updated_at: string;
}

// ── Integer micro-USD pricing math (zero floating-point drift) ──

function requireNonNegativeInt(value: number, name: string): bigint {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value))) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
  return BigInt(Math.round(value));
}

/**
 * Compute exact ceiling token cost in integer `micro_usd` (1 USD = 1,000,000 micro_usd).
 * Uses BigInt intermediate arithmetic to guarantee zero IEEE-754 rounding or overflow.
 */
export function calculateTokenCostMicroUsd(input: {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  inputPer1mMicroUsd: number;
  cachedInputPer1mMicroUsd?: number;
  outputPer1mMicroUsd: number;
}): number {
  const inTok = requireNonNegativeInt(input.inputTokens, "inputTokens");
  const cacheTok = requireNonNegativeInt(input.cachedInputTokens ?? 0, "cachedInputTokens");
  const outTok = requireNonNegativeInt(input.outputTokens, "outputTokens");
  const inRate = requireNonNegativeInt(input.inputPer1mMicroUsd, "inputPer1mMicroUsd");
  const cacheRate = requireNonNegativeInt(input.cachedInputPer1mMicroUsd ?? 0, "cachedInputPer1mMicroUsd");
  const outRate = requireNonNegativeInt(input.outputPer1mMicroUsd, "outputPer1mMicroUsd");

  const numerator = inTok * inRate + cacheTok * cacheRate + outTok * outRate;
  if (numerator === 0n) return 0;
  const divisor = BigInt(MICRO_USD_PER_USD);
  const ceilVal = (numerator + divisor - 1n) / divisor;
  if (ceilVal > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("calculated cost exceeds MAX_SAFE_INTEGER");
  }
  return Number(ceilVal);
}

/** Apply retail markup in basis points (e.g., 12500 bps = 1.25x) with ceiling integer rounding. */
export function applyRetailMarkupMicroUsd(upstreamMicroUsd: number, markupBps: number): number {
  const base = requireNonNegativeInt(upstreamMicroUsd, "upstreamMicroUsd");
  const bps = requireNonNegativeInt(markupBps, "markupBps");
  if (base === 0n || bps === 0n) return 0;
  const ceilVal = (base * bps + 9_999n) / 10_000n;
  if (ceilVal > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("marked-up cost exceeds MAX_SAFE_INTEGER");
  }
  return Number(ceilVal);
}

export function utcDayOf(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

// ── Internal DB row mappers ──

interface RawAccountRow {
  account_id: string;
  owner_user_id: string;
  network_id: string;
  tier_id: string;
  status: string;
  promo_balance_micro_usd: number | string;
  balance_micro_usd: number | string;
  held_micro_usd: number | string;
  daily_spent_day: string | null;
  daily_spent_micro_usd: number | string;
  promo_expires_at: string | null;
  cycle_reset_at: string | null;
  trial_claimed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RawTierRow {
  tier_id: string;
  name: string;
  monthly_price_cents: number | string;
  monthly_credit_micro_usd: number | string;
  rpm_limit: number | string;
  tpm_limit: number | string;
  daily_cap_micro_usd: number | string;
  allowed_models_json: string;
  enabled: number | string;
  updated_at: string;
}

function mapAccountRow(r: RawAccountRow): PlanAccountRow {
  const promo = Number(r.promo_balance_micro_usd);
  const paid = Number(r.balance_micro_usd);
  return {
    account_id: r.account_id,
    owner_user_id: r.owner_user_id,
    network_id: r.network_id,
    tier_id: r.tier_id,
    status: r.status === "suspended" ? "suspended" : "active",
    promo_balance_micro_usd: promo,
    balance_micro_usd: paid,
    held_micro_usd: Number(r.held_micro_usd),
    total_available_micro_usd: promo + paid,
    daily_spent_day: r.daily_spent_day ?? null,
    daily_spent_micro_usd: Number(r.daily_spent_micro_usd),
    promo_expires_at: r.promo_expires_at ?? null,
    cycle_reset_at: r.cycle_reset_at ?? null,
    trial_claimed_at: r.trial_claimed_at ?? null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function mapTierRow(r: RawTierRow): PlanTierRow {
  let allowedModels: string[] = ["*"];
  try {
    const parsed = JSON.parse(r.allowed_models_json);
    if (Array.isArray(parsed)) {
      allowedModels = parsed.filter((m): m is string => typeof m === "string" && m.length > 0);
    }
  } catch {}
  return {
    tier_id: r.tier_id,
    name: r.name,
    monthly_price_cents: Number(r.monthly_price_cents),
    monthly_credit_micro_usd: Number(r.monthly_credit_micro_usd),
    rpm_limit: Number(r.rpm_limit),
    tpm_limit: Number(r.tpm_limit),
    daily_cap_micro_usd: Number(r.daily_cap_micro_usd),
    allowed_models: allowedModels,
    enabled: Number(r.enabled) === 1,
    updated_at: r.updated_at,
  };
}

function loadRawAccountById(accountId: string): RawAccountRow | null {
  return db.get<RawAccountRow>(
    `SELECT account_id, owner_user_id, network_id, tier_id, status,
            promo_balance_micro_usd, balance_micro_usd, held_micro_usd,
            daily_spent_day, daily_spent_micro_usd, promo_expires_at,
            cycle_reset_at, trial_claimed_at, created_at, updated_at
       FROM plan_accounts WHERE account_id = ?1`,
    accountId,
  );
}

function loadRawAccountByNetwork(networkId: string): RawAccountRow | null {
  return db.get<RawAccountRow>(
    `SELECT account_id, owner_user_id, network_id, tier_id, status,
            promo_balance_micro_usd, balance_micro_usd, held_micro_usd,
            daily_spent_day, daily_spent_micro_usd, promo_expires_at,
            cycle_reset_at, trial_claimed_at, created_at, updated_at
       FROM plan_accounts WHERE network_id = ?1`,
    networkId,
  );
}

export function getPlanTier(tierId: string): PlanTierRow | null {
  ensurePlanSchema();
  const row = db.get<RawTierRow>(
    `SELECT tier_id, name, monthly_price_cents, monthly_credit_micro_usd,
            rpm_limit, tpm_limit, daily_cap_micro_usd, allowed_models_json, enabled, updated_at
       FROM plan_tiers WHERE tier_id = ?1`,
    tierId,
  );
  return row ? mapTierRow(row) : null;
}

export function listPlanTiers(): PlanTierRow[] {
  ensurePlanSchema();
  return db.all<RawTierRow>(
    `SELECT tier_id, name, monthly_price_cents, monthly_credit_micro_usd,
            rpm_limit, tpm_limit, daily_cap_micro_usd, allowed_models_json, enabled, updated_at
       FROM plan_tiers WHERE enabled = 1 ORDER BY monthly_price_cents ASC, tier_id ASC`,
  ).map(mapTierRow);
}

/**
 * Lazily zero out expired promo balance inside the caller's active transaction and
 * record an auditable `promo_expired` ledger row. Returns the refreshed RawAccountRow.
 */
function expirePromoBalanceIfNeededTx(raw: RawAccountRow, nowMs: number): RawAccountRow {
  if (!raw.promo_expires_at) return raw;
  const promoBal = Number(raw.promo_balance_micro_usd);
  if (promoBal <= 0) return raw;
  const expMs = parseHubTimestamp(raw.promo_expires_at);
  if (expMs === null || expMs > nowMs) return raw;

  const nowIso = new Date(nowMs).toISOString();
  const upd = db.run(
    `UPDATE plan_accounts
        SET promo_balance_micro_usd = 0, updated_at = ?1
      WHERE account_id = ?2 AND promo_balance_micro_usd = ?3`,
    [nowIso, raw.account_id, promoBal],
  );
  if (upd.changes > 0) {
    const paidBal = Number(raw.balance_micro_usd);
    db.run(
      `INSERT INTO plan_ledger (
         ledger_id, account_id, network_id, idempotency_key, kind,
         delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd,
         model_id, input_tokens, cached_input_tokens, output_tokens,
         upstream_cost_micro_usd, meta_json, created_at
       ) VALUES (?1, ?2, ?3, ?4, 'promo_expired', ?5, 0, ?6, NULL, NULL, NULL, NULL, NULL, ?7, ?8)
       ON CONFLICT(idempotency_key) DO NOTHING`,
      [
        `pl_${randomUUID()}`,
        raw.account_id,
        raw.network_id,
        `promo_exp:${raw.account_id}:${raw.promo_expires_at}`,
        -promoBal,
        paidBal,
        JSON.stringify({ expired_at: raw.promo_expires_at }),
        nowIso,
      ],
    );
  }
  return loadRawAccountById(raw.account_id) ?? raw;
}

// ── Account creation, free trial claim, and credits ──

/** Idempotently get or create the Global USD billing account for a network. */
export function getOrCreatePlanAccount(input: {
  networkId: string;
  ownerUserId: string;
  nowMs?: number;
}): PlanAccountRow {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  return db.transaction(() => {
    const existing = loadRawAccountByNetwork(input.networkId);
    if (existing) {
      return mapAccountRow(expirePromoBalanceIfNeededTx(existing, nowMs));
    }
    const accountId = `pa_${randomUUID()}`;
    db.run(
      `INSERT INTO plan_accounts (
         account_id, owner_user_id, network_id, tier_id, status,
         promo_balance_micro_usd, balance_micro_usd, held_micro_usd,
         daily_spent_day, daily_spent_micro_usd, promo_expires_at,
         cycle_reset_at, trial_claimed_at, created_at, updated_at
       ) VALUES (?1, ?2, ?3, 'free', 'active', 0, 0, 0, NULL, 0, NULL, NULL, NULL, ?4, ?5)
       ON CONFLICT(network_id) DO NOTHING`,
      [accountId, input.ownerUserId, input.networkId, nowIso, nowIso],
    );
    const created = loadRawAccountByNetwork(input.networkId)!;
    return mapAccountRow(expirePromoBalanceIfNeededTx(created, nowMs));
  });
}

export function getPlanAccountByNetwork(networkId: string, nowMs: number = Date.now()): PlanAccountRow | null {
  ensurePlanSchema(new Date(nowMs).toISOString());
  return db.transaction(() => {
    const existing = loadRawAccountByNetwork(networkId);
    if (!existing) return null;
    return mapAccountRow(expirePromoBalanceIfNeededTx(existing, nowMs));
  });
}

export type ClaimFreeTrialResult =
  | { ok: true; account: PlanAccountRow; granted_micro_usd: number; promo_expires_at: string; ledger_id: string }
  | { ok: false; error: "trial_already_claimed" | "trial_already_claimed_by_user" | "account_suspended" };

/**
 * Claim the one-time Global USD Free Trial ($1.00 promo credit, 7-day expiry, $0.50/day cap).
 * Enforces strict lifetime idempotency per `network_id` AND per `ownerUserId` to block
 * multi-network free-trial farming under the same user account.
 */
export function claimFreeTrial(input: {
  networkId: string;
  ownerUserId: string;
  nowMs?: number;
}): ClaimFreeTrialResult {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  return db.transaction((): ClaimFreeTrialResult => {
    const acc = getOrCreatePlanAccount({
      networkId: input.networkId,
      ownerUserId: input.ownerUserId,
      nowMs,
    });
    if (acc.status !== "active") {
      return { ok: false, error: "account_suspended" };
    }
    if (acc.trial_claimed_at) {
      return { ok: false, error: "trial_already_claimed" };
    }

    const userIdemKey = `trial:user:${input.ownerUserId}`;
    const priorLedger = db.get<{ ledger_id: string }>(
      "SELECT ledger_id FROM plan_ledger WHERE idempotency_key = ?1",
      userIdemKey,
    );
    const priorAccount = db.get<{ account_id: string }>(
      "SELECT account_id FROM plan_accounts WHERE owner_user_id = ?1 AND trial_claimed_at IS NOT NULL LIMIT 1",
      input.ownerUserId,
    );
    if (priorLedger || priorAccount) {
      return { ok: false, error: "trial_already_claimed_by_user" };
    }

    const grantAmount = PLAN_FREE_TRIAL_CREDIT_MICRO_USD;
    const expiresIso = new Date(nowMs + PLAN_FREE_TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const upd = db.run(
      `UPDATE plan_accounts
          SET promo_balance_micro_usd = promo_balance_micro_usd + ?1,
              promo_expires_at = ?2,
              trial_claimed_at = ?3,
              updated_at = ?4
        WHERE account_id = ?5 AND trial_claimed_at IS NULL AND status = 'active'`,
      [grantAmount, expiresIso, nowIso, nowIso, acc.account_id],
    );
    if (upd.changes !== 1) {
      return { ok: false, error: "trial_already_claimed" };
    }

    const updated = mapAccountRow(loadRawAccountById(acc.account_id)!);
    const ledgerId = `pl_${randomUUID()}`;
    db.run(
      `INSERT INTO plan_ledger (
         ledger_id, account_id, network_id, idempotency_key, kind,
         delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd,
         model_id, input_tokens, cached_input_tokens, output_tokens,
         upstream_cost_micro_usd, meta_json, created_at
       ) VALUES (?1, ?2, ?3, ?4, 'trial_grant', ?5, 0, ?6, NULL, NULL, NULL, NULL, NULL, ?7, ?8)`,
      [
        ledgerId,
        acc.account_id,
        acc.network_id,
        userIdemKey,
        grantAmount,
        updated.total_available_micro_usd,
        JSON.stringify({ trial_days: PLAN_FREE_TRIAL_DAYS, promo_expires_at: expiresIso }),
        nowIso,
      ],
    );
    return {
      ok: true,
      account: updated,
      granted_micro_usd: grantAmount,
      promo_expires_at: expiresIso,
      ledger_id: ledgerId,
    };
  });
}

export type CreditAccountResult =
  | { ok: true; idempotent: boolean; account: PlanAccountRow; ledger_id: string }
  | { ok: false; error: "invalid_credit_amount" | "invalid_tier" | "account_suspended" };

/**
 * Idempotently credit a network's Global USD plan account (`promo` or `paid` bucket),
 * optionally upgrading `tier_id` and recording a `plan_ledger` entry.
 */
export function creditAccount(input: {
  networkId: string;
  ownerUserId: string;
  idempotencyKey: string;
  kind: Exclude<PlanLedgerKind, "usage_debit" | "promo_expired">;
  creditMicroUsd: number;
  bucket?: PlanCreditBucket;
  grantTierId?: string | null;
  promoExpiresAt?: string | null;
  meta?: Record<string, unknown> | null;
  nowMs?: number;
}): CreditAccountResult {
  if (
    typeof input.creditMicroUsd !== "number"
    || !Number.isSafeInteger(input.creditMicroUsd)
    || input.creditMicroUsd <= 0
  ) {
    return { ok: false, error: "invalid_credit_amount" };
  }
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  const bucket: PlanCreditBucket = input.bucket === "promo" ? "promo" : "paid";
  if (input.grantTierId && !getPlanTier(input.grantTierId)) {
    return { ok: false, error: "invalid_tier" };
  }

  return db.transaction((): CreditAccountResult => {
    const acc = getOrCreatePlanAccount({
      networkId: input.networkId,
      ownerUserId: input.ownerUserId,
      nowMs,
    });
    if (acc.status !== "active") {
      return { ok: false, error: "account_suspended" };
    }

    const existingLedger = db.get<{ ledger_id: string }>(
      "SELECT ledger_id FROM plan_ledger WHERE idempotency_key = ?1",
      input.idempotencyKey,
    );
    if (existingLedger) {
      return {
        ok: true,
        idempotent: true,
        account: mapAccountRow(loadRawAccountById(acc.account_id)!),
        ledger_id: existingLedger.ledger_id,
      };
    }

    const deltaPromo = bucket === "promo" ? input.creditMicroUsd : 0;
    const deltaPaid = bucket === "paid" ? input.creditMicroUsd : 0;
    const nextTier = input.grantTierId ?? acc.tier_id;
    const nextPromoExp = bucket === "promo" && input.promoExpiresAt !== undefined
      ? input.promoExpiresAt
      : acc.promo_expires_at;

    db.run(
      `UPDATE plan_accounts
          SET promo_balance_micro_usd = promo_balance_micro_usd + ?1,
              balance_micro_usd = balance_micro_usd + ?2,
              tier_id = ?3,
              promo_expires_at = ?4,
              updated_at = ?5
        WHERE account_id = ?6`,
      [deltaPromo, deltaPaid, nextTier, nextPromoExp, nowIso, acc.account_id],
    );

    const updated = mapAccountRow(loadRawAccountById(acc.account_id)!);
    const ledgerId = `pl_${randomUUID()}`;
    db.run(
      `INSERT INTO plan_ledger (
         ledger_id, account_id, network_id, idempotency_key, kind,
         delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd,
         model_id, input_tokens, cached_input_tokens, output_tokens,
         upstream_cost_micro_usd, meta_json, created_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL, NULL, NULL, NULL, ?9, ?10)`,
      [
        ledgerId,
        acc.account_id,
        acc.network_id,
        input.idempotencyKey,
        input.kind,
        deltaPromo,
        deltaPaid,
        updated.total_available_micro_usd,
        input.meta ? JSON.stringify(input.meta) : null,
        nowIso,
      ],
    );

    return { ok: true, idempotent: false, account: updated, ledger_id: ledgerId };
  });
}

// ── Atomic Concurrency-Safe Hold → Idempotent Settle → Timeout Release ──

export type HoldCreditsResult =
  | {
      ok: true;
      request_id: string;
      account_id: string;
      held_promo_micro_usd: number;
      held_paid_micro_usd: number;
      held_total_micro_usd: number;
      balance_remaining_micro_usd: number;
      expires_at: number;
    }
  | {
      ok: false;
      httpStatus: 400 | 402 | 403 | 404 | 409;
      error:
        | "invalid_hold_amount"
        | "account_not_found"
        | "account_suspended"
        | "duplicate_hold_request"
        | "model_not_allowed_for_tier"
        | "daily_cap_exceeded"
        | "insufficient_balance";
      balance_micro_usd?: number;
      required_micro_usd?: number;
      daily_cap_micro_usd?: number;
      daily_spent_micro_usd?: number;
    };

/**
 * Atomically pre-authorize (hold) credits for an in-flight inference request.
 * Spends `promo_balance_micro_usd` before `balance_micro_usd`, enforces per-tier model
 * allowlist & UTC daily cap, and uses a conditional SQL UPDATE to prevent concurrent
 * overdrafts into negative balances on both SQLite and PostgreSQL.
 */
export function holdCredits(input: {
  requestId: string;
  accountId: string;
  tokenId: string;
  modelId: string;
  estimatedMicroUsd: number;
  ttlMs?: number;
  nowMs?: number;
}): HoldCreditsResult {
  if (
    !input.requestId
    || typeof input.estimatedMicroUsd !== "number"
    || !Number.isSafeInteger(input.estimatedMicroUsd)
    || input.estimatedMicroUsd <= 0
  ) {
    return { ok: false, httpStatus: 400, error: "invalid_hold_amount" };
  }
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ttlMs = Math.max(
    1_000,
    Math.min(PLAN_MAX_HOLD_TTL_MS, Math.floor(input.ttlMs ?? PLAN_DEFAULT_HOLD_TTL_MS)),
  );
  ensurePlanSchema(nowIso);

  return db.transaction((): HoldCreditsResult => {
    const dup = db.get<{ request_id: string }>(
      "SELECT request_id FROM plan_holds WHERE request_id = ?1",
      input.requestId,
    );
    if (dup) {
      return { ok: false, httpStatus: 409, error: "duplicate_hold_request" };
    }

    const raw0 = loadRawAccountById(input.accountId);
    if (!raw0) {
      return { ok: false, httpStatus: 404, error: "account_not_found" };
    }
    const raw = expirePromoBalanceIfNeededTx(raw0, nowMs);
    if (raw.status !== "active") {
      return { ok: false, httpStatus: 403, error: "account_suspended" };
    }

    const tier = getPlanTier(raw.tier_id);
    if (tier && !tier.allowed_models.includes("*") && !tier.allowed_models.includes(input.modelId)) {
      return { ok: false, httpStatus: 403, error: "model_not_allowed_for_tier" };
    }

    const today = utcDayOf(nowMs);
    const curDailySpent = raw.daily_spent_day === today ? Number(raw.daily_spent_micro_usd) : 0;
    const dailyCap = tier ? tier.daily_cap_micro_usd : 0;
    if (dailyCap > 0 && curDailySpent + input.estimatedMicroUsd > dailyCap) {
      return {
        ok: false,
        httpStatus: 402,
        error: "daily_cap_exceeded",
        daily_cap_micro_usd: dailyCap,
        daily_spent_micro_usd: curDailySpent,
        required_micro_usd: input.estimatedMicroUsd,
      };
    }

    const availPromo = Number(raw.promo_balance_micro_usd);
    const availPaid = Number(raw.balance_micro_usd);
    const availTotal = availPromo + availPaid;
    if (availTotal < input.estimatedMicroUsd) {
      return {
        ok: false,
        httpStatus: 402,
        error: "insufficient_balance",
        balance_micro_usd: availTotal,
        required_micro_usd: input.estimatedMicroUsd,
      };
    }

    const holdPromo = Math.min(availPromo, input.estimatedMicroUsd);
    const holdPaid = input.estimatedMicroUsd - holdPromo;
    const nextDailySpent = curDailySpent + input.estimatedMicroUsd;

    const upd = db.run(
      `UPDATE plan_accounts
          SET promo_balance_micro_usd = promo_balance_micro_usd - ?1,
              balance_micro_usd = balance_micro_usd - ?2,
              held_micro_usd = held_micro_usd + ?3,
              daily_spent_day = ?4,
              daily_spent_micro_usd = ?5,
              updated_at = ?6
        WHERE account_id = ?7
          AND status = 'active'
          AND promo_balance_micro_usd >= ?8
          AND balance_micro_usd >= ?9`,
      [
        holdPromo,
        holdPaid,
        input.estimatedMicroUsd,
        today,
        nextDailySpent,
        nowIso,
        input.accountId,
        holdPromo,
        holdPaid,
      ],
    );

    if (upd.changes !== 1) {
      const fresh = loadRawAccountById(input.accountId);
      const freshAvail = fresh
        ? Number(fresh.promo_balance_micro_usd) + Number(fresh.balance_micro_usd)
        : 0;
      return {
        ok: false,
        httpStatus: 402,
        error: "insufficient_balance",
        balance_micro_usd: freshAvail,
        required_micro_usd: input.estimatedMicroUsd,
      };
    }

    const expiresAt = nowMs + ttlMs;
    db.run(
      `INSERT INTO plan_holds (
         request_id, account_id, token_id, model_id,
         held_promo_micro_usd, held_paid_micro_usd, hold_day,
         status, expires_at, created_at, settled_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'held', ?8, ?9, NULL)`,
      [
        input.requestId,
        input.accountId,
        input.tokenId,
        input.modelId,
        holdPromo,
        holdPaid,
        today,
        expiresAt,
        nowIso,
      ],
    );

    return {
      ok: true,
      request_id: input.requestId,
      account_id: input.accountId,
      held_promo_micro_usd: holdPromo,
      held_paid_micro_usd: holdPaid,
      held_total_micro_usd: input.estimatedMicroUsd,
      balance_remaining_micro_usd: availTotal - input.estimatedMicroUsd,
      expires_at: expiresAt,
    };
  });
}

interface RawHoldRow {
  request_id: string;
  account_id: string;
  token_id: string;
  model_id: string;
  held_promo_micro_usd: number | string;
  held_paid_micro_usd: number | string;
  hold_day: string;
  status: string;
  expires_at: number | string;
  created_at: string;
  settled_at: string | null;
}

export type SettleHoldResult =
  | {
      ok: true;
      idempotent: boolean;
      request_id: string;
      ledger_id: string | null;
      charged_promo_micro_usd: number;
      charged_paid_micro_usd: number;
      charged_total_micro_usd: number;
      refunded_micro_usd: number;
      balance_after_micro_usd: number;
    }
  | {
      ok: false;
      error: "invalid_actual_amount" | "hold_not_found" | "hold_already_released";
    };

/**
 * Idempotently settle an active hold against exact post-response usage.
 * - Under-use (`actual <= held`): refunds excess back to `paid` bucket first, then `promo`.
 * - Over-use (`actual > held`): debits shortfall from remaining `promo` then `paid`,
 *   clamping account balances at `>= 0` (never goes negative).
 * - Duplicate calls for the same `requestId` return `{ ok: true, idempotent: true }` without
 *   double-charging or double-refunding.
 */
export function settleHold(input: {
  requestId: string;
  actualMicroUsd: number;
  upstreamCostMicroUsd?: number | null;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  meta?: Record<string, unknown> | null;
  nowMs?: number;
}): SettleHoldResult {
  if (
    typeof input.actualMicroUsd !== "number"
    || !Number.isSafeInteger(input.actualMicroUsd)
    || input.actualMicroUsd < 0
  ) {
    return { ok: false, error: "invalid_actual_amount" };
  }
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  return db.transaction((): SettleHoldResult => {
    const hold = db.get<RawHoldRow>(
      `SELECT request_id, account_id, token_id, model_id,
              held_promo_micro_usd, held_paid_micro_usd, hold_day,
              status, expires_at, created_at, settled_at
         FROM plan_holds WHERE request_id = ?1`,
      input.requestId,
    );
    if (!hold) return { ok: false, error: "hold_not_found" };

    const idemKey = `usage:${input.requestId}`;
    if (hold.status === "settled") {
      const existing = db.get<{
        ledger_id: string;
        delta_promo_micro_usd: number | string;
        delta_paid_micro_usd: number | string;
        balance_after_micro_usd: number | string;
      }>(
        "SELECT ledger_id, delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd FROM plan_ledger WHERE idempotency_key = ?1",
        idemKey,
      );
      const chargedPromo = existing ? Math.abs(Number(existing.delta_promo_micro_usd)) : 0;
      const chargedPaid = existing ? Math.abs(Number(existing.delta_paid_micro_usd)) : 0;
      const heldTotal = Number(hold.held_promo_micro_usd) + Number(hold.held_paid_micro_usd);
      return {
        ok: true,
        idempotent: true,
        request_id: input.requestId,
        ledger_id: existing?.ledger_id ?? null,
        charged_promo_micro_usd: chargedPromo,
        charged_paid_micro_usd: chargedPaid,
        charged_total_micro_usd: chargedPromo + chargedPaid,
        refunded_micro_usd: Math.max(0, heldTotal - (chargedPromo + chargedPaid)),
        balance_after_micro_usd: existing ? Number(existing.balance_after_micro_usd) : 0,
      };
    }
    if (hold.status === "released") {
      return { ok: false, error: "hold_already_released" };
    }

    const flip = db.run(
      `UPDATE plan_holds
          SET status = 'settled', settled_at = ?1
        WHERE request_id = ?2 AND status = 'held'`,
      [nowIso, input.requestId],
    );
    if (flip.changes !== 1) {
      return { ok: false, error: "hold_not_found" };
    }

    const acc = loadRawAccountById(hold.account_id)!;
    const heldPromo = Number(hold.held_promo_micro_usd);
    const heldPaid = Number(hold.held_paid_micro_usd);
    const heldTotal = heldPromo + heldPaid;
    const curPromo = Number(acc.promo_balance_micro_usd);
    const curPaid = Number(acc.balance_micro_usd);
    const curHeld = Number(acc.held_micro_usd);

    let nextPromo = curPromo;
    let nextPaid = curPaid;
    let chargedPromo = heldPromo;
    let chargedPaid = heldPaid;
    let refunded = 0;

    if (input.actualMicroUsd <= heldTotal) {
      refunded = heldTotal - input.actualMicroUsd;
      // Fair refund order: restore permanent paid credits first, then promo credits.
      const refundPaid = Math.min(heldPaid, refunded);
      const refundPromo = refunded - refundPaid;
      nextPaid = curPaid + refundPaid;
      nextPromo = curPromo + refundPromo;
      chargedPaid = heldPaid - refundPaid;
      chargedPromo = heldPromo - refundPromo;
    } else {
      // Actual cost exceeded hold: collect extra from promo first, then paid (clamped >= 0).
      const extraNeeded = input.actualMicroUsd - heldTotal;
      const extraFromPromo = Math.min(curPromo, extraNeeded);
      const remainingAfterPromo = extraNeeded - extraFromPromo;
      const extraFromPaid = Math.min(curPaid, remainingAfterPromo);
      nextPromo = curPromo - extraFromPromo;
      nextPaid = curPaid - extraFromPaid;
      chargedPromo = heldPromo + extraFromPromo;
      chargedPaid = heldPaid + extraFromPaid;
    }

    const chargedTotal = chargedPromo + chargedPaid;
    const nextHeld = Math.max(0, curHeld - heldTotal);
    const nextDailySpent = acc.daily_spent_day === hold.hold_day
      ? Math.max(0, Number(acc.daily_spent_micro_usd) - heldTotal + chargedTotal)
      : Number(acc.daily_spent_micro_usd);

    db.run(
      `UPDATE plan_accounts
          SET promo_balance_micro_usd = ?1,
              balance_micro_usd = ?2,
              held_micro_usd = ?3,
              daily_spent_micro_usd = ?4,
              updated_at = ?5
        WHERE account_id = ?6`,
      [nextPromo, nextPaid, nextHeld, nextDailySpent, nowIso, hold.account_id],
    );

    const balanceAfter = nextPromo + nextPaid;
    const ledgerId = `pl_${randomUUID()}`;
    db.run(
      `INSERT INTO plan_ledger (
         ledger_id, account_id, network_id, idempotency_key, kind,
         delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd,
         model_id, input_tokens, cached_input_tokens, output_tokens,
         upstream_cost_micro_usd, meta_json, created_at
       ) VALUES (?1, ?2, ?3, ?4, 'usage_debit', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
       ON CONFLICT(idempotency_key) DO NOTHING`,
      [
        ledgerId,
        hold.account_id,
        acc.network_id,
        idemKey,
        -chargedPromo,
        -chargedPaid,
        balanceAfter,
        hold.model_id,
        input.inputTokens ?? null,
        input.cachedInputTokens ?? null,
        input.outputTokens ?? null,
        input.upstreamCostMicroUsd ?? null,
        input.meta ? JSON.stringify(input.meta) : null,
        nowIso,
      ],
    );

    return {
      ok: true,
      idempotent: false,
      request_id: input.requestId,
      ledger_id: ledgerId,
      charged_promo_micro_usd: chargedPromo,
      charged_paid_micro_usd: chargedPaid,
      charged_total_micro_usd: chargedTotal,
      refunded_micro_usd: refunded,
      balance_after_micro_usd: balanceAfter,
    };
  });
}

export type ReleaseHoldResult =
  | { ok: true; released: boolean; refunded_micro_usd: number }
  | { ok: false; error: "hold_not_found" };

/** Release a single active hold (e.g., upstream refused before streaming) and refund full hold. */
export function releaseHold(requestId: string, nowMs: number = Date.now()): ReleaseHoldResult {
  const nowIso = new Date(nowMs).toISOString();
  ensurePlanSchema(nowIso);

  return db.transaction((): ReleaseHoldResult => {
    const hold = db.get<RawHoldRow>(
      `SELECT request_id, account_id, token_id, model_id,
              held_promo_micro_usd, held_paid_micro_usd, hold_day,
              status, expires_at, created_at, settled_at
         FROM plan_holds WHERE request_id = ?1`,
      requestId,
    );
    if (!hold) return { ok: false, error: "hold_not_found" };
    if (hold.status !== "held") {
      return { ok: true, released: false, refunded_micro_usd: 0 };
    }

    const flip = db.run(
      `UPDATE plan_holds
          SET status = 'released', settled_at = ?1
        WHERE request_id = ?2 AND status = 'held'`,
      [nowIso, requestId],
    );
    if (flip.changes !== 1) {
      return { ok: true, released: false, refunded_micro_usd: 0 };
    }

    const heldPromo = Number(hold.held_promo_micro_usd);
    const heldPaid = Number(hold.held_paid_micro_usd);
    const heldTotal = heldPromo + heldPaid;
    const acc = loadRawAccountById(hold.account_id);
    if (acc) {
      const nextHeld = Math.max(0, Number(acc.held_micro_usd) - heldTotal);
      const nextDaily = acc.daily_spent_day === hold.hold_day
        ? Math.max(0, Number(acc.daily_spent_micro_usd) - heldTotal)
        : Number(acc.daily_spent_micro_usd);
      db.run(
        `UPDATE plan_accounts
            SET promo_balance_micro_usd = promo_balance_micro_usd + ?1,
                balance_micro_usd = balance_micro_usd + ?2,
                held_micro_usd = ?3,
                daily_spent_micro_usd = ?4,
                updated_at = ?5
          WHERE account_id = ?6`,
        [heldPromo, heldPaid, nextHeld, nextDaily, nowIso, hold.account_id],
      );
    }

    return { ok: true, released: true, refunded_micro_usd: heldTotal };
  });
}

/** Sweep expired zombie holds (`status='held' AND expires_at <= nowMs`) and restore balances. */
export function releaseExpiredHolds(nowMs: number = Date.now(), limit = 200): {
  released_count: number;
  refunded_micro_usd: number;
} {
  ensurePlanSchema(new Date(nowMs).toISOString());
  const cap = Math.max(1, Math.min(1000, Math.floor(limit)));
  const expired = db.all<{ request_id: string }>(
    `SELECT request_id FROM plan_holds
      WHERE status = 'held' AND expires_at <= ?1
      ORDER BY expires_at ASC LIMIT ?2`,
    nowMs,
    cap,
  );
  let releasedCount = 0;
  let refundedTotal = 0;
  for (const row of expired) {
    const res = releaseHold(row.request_id, nowMs);
    if (res.ok && res.released) {
      releasedCount++;
      refundedTotal += res.refunded_micro_usd;
    }
  }
  return { released_count: releasedCount, refunded_micro_usd: refundedTotal };
}

// ── Ledger & Model Pricing queries ──

export function listPlanLedger(accountId: string, limit = 50): PlanLedgerRow[] {
  ensurePlanSchema();
  const cap = Math.max(1, Math.min(200, Math.floor(limit)));
  const rows = db.all<Record<string, unknown>>(
    `SELECT ledger_id, account_id, network_id, idempotency_key, kind,
            delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd,
            model_id, input_tokens, cached_input_tokens, output_tokens,
            upstream_cost_micro_usd, meta_json, created_at
       FROM plan_ledger
      WHERE account_id = ?1
      ORDER BY created_at DESC, ledger_id DESC
      LIMIT ?2`,
    accountId,
    cap,
  );
  return rows.map((r) => ({
    ledger_id: String(r.ledger_id),
    account_id: String(r.account_id),
    network_id: String(r.network_id),
    idempotency_key: String(r.idempotency_key),
    kind: r.kind as PlanLedgerKind,
    delta_promo_micro_usd: Number(r.delta_promo_micro_usd),
    delta_paid_micro_usd: Number(r.delta_paid_micro_usd),
    balance_after_micro_usd: Number(r.balance_after_micro_usd),
    model_id: r.model_id == null ? null : String(r.model_id),
    input_tokens: r.input_tokens == null ? null : Number(r.input_tokens),
    cached_input_tokens: r.cached_input_tokens == null ? null : Number(r.cached_input_tokens),
    output_tokens: r.output_tokens == null ? null : Number(r.output_tokens),
    upstream_cost_micro_usd: r.upstream_cost_micro_usd == null ? null : Number(r.upstream_cost_micro_usd),
    meta_json: r.meta_json == null ? null : String(r.meta_json),
    created_at: String(r.created_at),
  }));
}

export function upsertPlanModelPricing(input: {
  modelId: string;
  upstreamId: string;
  upstreamModel: string;
  protocol: PlanModelProtocol;
  inputPer1mMicroUsd: number;
  cachedInputPer1mMicroUsd?: number;
  outputPer1mMicroUsd: number;
  upstreamInPer1mMicroUsd: number;
  upstreamOutPer1mMicroUsd: number;
  markupBps?: number;
  maxOutputTokens?: number;
  enabled?: boolean;
  nowMs?: number;
}): PlanModelPricingRow {
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  ensurePlanSchema(nowIso);
  const markupBps = Math.max(10_000, Math.floor(input.markupBps ?? 12_500));
  const maxOut = Math.max(256, Math.min(200_000, Math.floor(input.maxOutputTokens ?? 16_384)));
  const enabledInt = input.enabled === false ? 0 : 1;
  const cachedIn = Math.max(0, Math.round(input.cachedInputPer1mMicroUsd ?? 0));

  db.run(
    `INSERT INTO plan_model_pricing (
       model_id, upstream_id, upstream_model, protocol,
       input_per_1m_micro_usd, cached_input_per_1m_micro_usd, output_per_1m_micro_usd,
       upstream_in_per_1m_micro_usd, upstream_out_per_1m_micro_usd,
       markup_bps, max_output_tokens, enabled, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
     ON CONFLICT(model_id) DO UPDATE SET
       upstream_id = excluded.upstream_id,
       upstream_model = excluded.upstream_model,
       protocol = excluded.protocol,
       input_per_1m_micro_usd = excluded.input_per_1m_micro_usd,
       cached_input_per_1m_micro_usd = excluded.cached_input_per_1m_micro_usd,
       output_per_1m_micro_usd = excluded.output_per_1m_micro_usd,
       upstream_in_per_1m_micro_usd = excluded.upstream_in_per_1m_micro_usd,
       upstream_out_per_1m_micro_usd = excluded.upstream_out_per_1m_micro_usd,
       markup_bps = excluded.markup_bps,
       max_output_tokens = excluded.max_output_tokens,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`,
    [
      input.modelId,
      input.upstreamId,
      input.upstreamModel,
      input.protocol,
      Math.round(input.inputPer1mMicroUsd),
      cachedIn,
      Math.round(input.outputPer1mMicroUsd),
      Math.round(input.upstreamInPer1mMicroUsd),
      Math.round(input.upstreamOutPer1mMicroUsd),
      markupBps,
      maxOut,
      enabledInt,
      nowIso,
    ],
  );
  return getPlanModelPricing(input.modelId)!;
}

export function getPlanModelPricing(modelId: string): PlanModelPricingRow | null {
  ensurePlanSchema();
  const r = db.get<Record<string, unknown>>(
    `SELECT model_id, upstream_id, upstream_model, protocol,
            input_per_1m_micro_usd, cached_input_per_1m_micro_usd, output_per_1m_micro_usd,
            upstream_in_per_1m_micro_usd, upstream_out_per_1m_micro_usd,
            markup_bps, max_output_tokens, enabled, updated_at
       FROM plan_model_pricing WHERE model_id = ?1`,
    modelId,
  );
  if (!r) return null;
  return {
    model_id: String(r.model_id),
    upstream_id: String(r.upstream_id),
    upstream_model: String(r.upstream_model),
    protocol: r.protocol as PlanModelProtocol,
    input_per_1m_micro_usd: Number(r.input_per_1m_micro_usd),
    cached_input_per_1m_micro_usd: Number(r.cached_input_per_1m_micro_usd),
    output_per_1m_micro_usd: Number(r.output_per_1m_micro_usd),
    upstream_in_per_1m_micro_usd: Number(r.upstream_in_per_1m_micro_usd),
    upstream_out_per_1m_micro_usd: Number(r.upstream_out_per_1m_micro_usd),
    markup_bps: Number(r.markup_bps),
    max_output_tokens: Number(r.max_output_tokens),
    enabled: Number(r.enabled) === 1,
    updated_at: String(r.updated_at),
  };
}
