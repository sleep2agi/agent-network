// #6148 (PR 1) — ANet Token Plan feature flag, Global USD constants,
// and SQLite + PostgreSQL dual-stack schema initialization + default tier seeds.
//
// Invariants:
//   - Strictly Global USD (64-bit integer micro-USD: 1 USD = 1,000,000 micro_usd).
//   - Feature gate `ANET_PLAN_ENABLED` defaults to OFF (`0`), keeping pure open-source
//     self-hosted Hubs completely untouched (0 tables seeded, 0 overhead, 0 B tools/list).
//   - Pure SQL-92 + standard `ON CONFLICT(...) DO NOTHING` with explicit bound ISO UTC
//     timestamps (zero `datetime('now')` / `julianday` / `json_extract` dialect warnings).

import { db } from "./db.js";

export const MICRO_USD_PER_USD = 1_000_000;
export const PLAN_FREE_TRIAL_CREDIT_MICRO_USD = 1 * MICRO_USD_PER_USD;      // $1.00
export const PLAN_FREE_TRIAL_DAILY_CAP_MICRO_USD = 500_000;                 // $0.50/day
export const PLAN_FREE_TRIAL_DAYS = 7;
export const PLAN_DEFAULT_HOLD_TTL_MS = 10 * 60 * 1000;                     // 10 min
export const PLAN_MAX_HOLD_TTL_MS = 60 * 60 * 1000;                         // 60 min
export const PLAN_TOKEN_PREFIX = "anet_plan_";
export const PLAN_DEFAULT_PUBLIC_BASE_URL = "https://plan.anet.sh/v1";

export type PlanTierId = "free" | "pro" | "team" | "topup";

export interface PlanTierSeed {
  tier_id: PlanTierId;
  name: string;
  monthly_price_cents: number;
  monthly_credit_micro_usd: number;
  rpm_limit: number;
  tpm_limit: number;
  daily_cap_micro_usd: number;
  allowed_models: readonly string[];
}

export const DEFAULT_PLAN_TIERS: readonly PlanTierSeed[] = [
  {
    tier_id: "free",
    name: "Free Trial",
    monthly_price_cents: 0,
    monthly_credit_micro_usd: PLAN_FREE_TRIAL_CREDIT_MICRO_USD,
    rpm_limit: 20,
    tpm_limit: 120_000,
    daily_cap_micro_usd: PLAN_FREE_TRIAL_DAILY_CAP_MICRO_USD,
    allowed_models: [
      "deepseek/deepseek-chat",
      "qwen/qwen3-coder-plus",
      "openai/gpt-5.4-mini",
      "anthropic/claude-haiku-4-5",
    ],
  },
  {
    tier_id: "pro",
    name: "Pro",
    monthly_price_cents: 990,              // $9.90/mo
    monthly_credit_micro_usd: 9_900_000,   // $9.90
    rpm_limit: 120,
    tpm_limit: 600_000,
    daily_cap_micro_usd: 0,                // unlimited
    allowed_models: ["*"],
  },
  {
    tier_id: "team",
    name: "Team",
    monthly_price_cents: 3900,             // $39.00/mo
    monthly_credit_micro_usd: 39_000_000,  // $39.00
    rpm_limit: 300,
    tpm_limit: 1_500_000,
    daily_cap_micro_usd: 0,
    allowed_models: ["*"],
  },
  {
    tier_id: "topup",
    name: "Pay-As-You-Go",
    monthly_price_cents: 0,
    monthly_credit_micro_usd: 0,
    rpm_limit: 120,
    tpm_limit: 600_000,
    daily_cap_micro_usd: 0,
    allowed_models: ["*"],
  },
] as const;

export const PLAN_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS plan_tiers (
    tier_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    monthly_price_cents INTEGER NOT NULL DEFAULT 0,
    monthly_credit_micro_usd INTEGER NOT NULL DEFAULT 0,
    rpm_limit INTEGER NOT NULL DEFAULT 20,
    tpm_limit INTEGER NOT NULL DEFAULT 120000,
    daily_cap_micro_usd INTEGER NOT NULL DEFAULT 0,
    allowed_models_json TEXT NOT NULL DEFAULT '["*"]',
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS plan_accounts (
    account_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    network_id TEXT NOT NULL UNIQUE,
    tier_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    promo_balance_micro_usd INTEGER NOT NULL DEFAULT 0,
    balance_micro_usd INTEGER NOT NULL DEFAULT 0,
    held_micro_usd INTEGER NOT NULL DEFAULT 0,
    daily_spent_day TEXT,
    daily_spent_micro_usd INTEGER NOT NULL DEFAULT 0,
    promo_expires_at TEXT,
    cycle_reset_at TEXT,
    trial_claimed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_plan_accounts_owner ON plan_accounts(owner_user_id);

  CREATE TABLE IF NOT EXISTS plan_tokens (
    token_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    network_id TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    label TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    last_used_at TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_plan_tokens_net ON plan_tokens(network_id, status);

  CREATE TABLE IF NOT EXISTS plan_holds (
    request_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    token_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    held_promo_micro_usd INTEGER NOT NULL DEFAULT 0,
    held_paid_micro_usd INTEGER NOT NULL DEFAULT 0,
    hold_day TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'held',
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    settled_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_plan_holds_exp ON plan_holds(status, expires_at);

  CREATE TABLE IF NOT EXISTS plan_ledger (
    ledger_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    network_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    delta_promo_micro_usd INTEGER NOT NULL DEFAULT 0,
    delta_paid_micro_usd INTEGER NOT NULL DEFAULT 0,
    balance_after_micro_usd INTEGER NOT NULL,
    model_id TEXT,
    input_tokens INTEGER,
    cached_input_tokens INTEGER,
    output_tokens INTEGER,
    upstream_cost_micro_usd INTEGER,
    meta_json TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_plan_ledger_acc_time ON plan_ledger(account_id, created_at);

  CREATE TABLE IF NOT EXISTS plan_vouchers (
    voucher_id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    code_hint TEXT NOT NULL,
    credit_micro_usd INTEGER NOT NULL,
    credit_bucket TEXT NOT NULL DEFAULT 'paid',
    grant_tier_id TEXT,
    max_uses INTEGER NOT NULL DEFAULT 1,
    used_count INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT,
    note TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS plan_voucher_redemptions (
    voucher_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    redeemed_by TEXT NOT NULL,
    redeemed_at TEXT NOT NULL,
    PRIMARY KEY (voucher_id, account_id)
  );

  CREATE TABLE IF NOT EXISTS plan_model_pricing (
    model_id TEXT PRIMARY KEY,
    upstream_id TEXT NOT NULL,
    upstream_model TEXT NOT NULL,
    protocol TEXT NOT NULL,
    input_per_1m_micro_usd INTEGER NOT NULL,
    cached_input_per_1m_micro_usd INTEGER NOT NULL,
    output_per_1m_micro_usd INTEGER NOT NULL,
    upstream_in_per_1m_micro_usd INTEGER NOT NULL,
    upstream_out_per_1m_micro_usd INTEGER NOT NULL,
    markup_bps INTEGER NOT NULL DEFAULT 12500,
    max_output_tokens INTEGER NOT NULL DEFAULT 16384,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
`;

let schemaInitialized = false;

/**
 * Strictly opt-in environment switch (`ANET_PLAN_ENABLED=1` or `true`).
 * Default is OFF (`false`) so open-source self-hosted Hubs incur zero side effects.
 */
export function isAnetPlanEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.ANET_PLAN_ENABLED ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** Public base URL for ANet Token Plan gateway (Global default: https://plan.anet.sh/v1). */
export function planPublicBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = String(env.ANET_PLAN_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  return raw || PLAN_DEFAULT_PUBLIC_BASE_URL;
}

/**
 * Lazily and idempotently create all `plan_*` tables and seed default Global USD tiers.
 * Never called at Hub boot when `ANET_PLAN_ENABLED` is OFF.
 */
export function ensurePlanSchema(nowIso: string = new Date().toISOString()): void {
  if (schemaInitialized) return;
  db.exec(PLAN_SCHEMA_DDL);
  seedDefaultPlanTiers(nowIso);
  schemaInitialized = true;
}

/** Seed default Global USD plan tiers idempotently (`ON CONFLICT(tier_id) DO NOTHING`). */
export function seedDefaultPlanTiers(nowIso: string = new Date().toISOString()): void {
  for (const tier of DEFAULT_PLAN_TIERS) {
    db.run(
      `INSERT INTO plan_tiers (
         tier_id, name, monthly_price_cents, monthly_credit_micro_usd,
         rpm_limit, tpm_limit, daily_cap_micro_usd, allowed_models_json, enabled, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)
       ON CONFLICT(tier_id) DO NOTHING`,
      [
        tier.tier_id,
        tier.name,
        tier.monthly_price_cents,
        tier.monthly_credit_micro_usd,
        tier.rpm_limit,
        tier.tpm_limit,
        tier.daily_cap_micro_usd,
        JSON.stringify(tier.allowed_models),
        nowIso,
      ],
    );
  }
}

/** Test-only helper to reset the lazy schema initialization flag. */
export function _resetPlanSchemaInitForTest(): void {
  schemaInitialized = false;
}
