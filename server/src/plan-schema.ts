// #6912 (parent #6148 PR 1) — ANet Token Plan dual-stack schema (SQLite + PostgreSQL).
// Leaf module (type-only import of DbAdapter) so db.ts executes PLAN_SCHEMA_DDL at boot
// without circular imports. Creates empty tables idempotently (0 seed rows when disabled) so
// ANET_PLAN_ENABLED=0 has zero impact on open-source self-hosted Hubs and migrate-to-pg.

import type { DbAdapter } from "./db-adapter.js";

export const MICRO_USD_PER_USD = 1_000_000;
export const DEFAULT_PLAN_PUBLIC_BASE_URL = "https://plan.anet.sh/v1";

export const PLAN_TABLE_NAMES = [
  "plan_tiers",
  "plan_accounts",
  "plan_tokens",
  "plan_employee_grants",
  "plan_employee_keys",
  "plan_employee_nodes",
  "plan_provider_settings",
  "plan_holds",
  "plan_ledger",
  "plan_pricing",
  "plan_vouchers",
  "plan_voucher_redemptions",
] as const;

export function isPlanEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ANET_PLAN_ENABLED === "1";
}

export function isEnterpriseModelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isPlanEnabled(env) && env.ANET_ENTERPRISE_MODEL_ENABLED === "1";
}

export function getPlanPublicBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.ANET_PLAN_PUBLIC_BASE_URL?.trim();
  return (raw && raw.length > 0 ? raw : DEFAULT_PLAN_PUBLIC_BASE_URL).replace(/\/+$/, "");
}

// Monetary columns use 64-bit integer micro_usd (INTEGER -> PG BIGINT via db-adapter).
// Timestamps are bound ISO-8601 UTC strings or epoch-ms INTEGER (zero julianday/json_extract).
export const PLAN_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS plan_tiers (
  tier_id TEXT PRIMARY KEY, name TEXT NOT NULL, monthly_price_cents INTEGER NOT NULL DEFAULT 0,
  monthly_credit_micro_usd INTEGER NOT NULL DEFAULT 0, rpm_limit INTEGER NOT NULL DEFAULT 20,
  tpm_limit INTEGER NOT NULL DEFAULT 120000, daily_cap_micro_usd INTEGER NOT NULL DEFAULT 0,
  allowed_models_json TEXT NOT NULL DEFAULT '["*"]', enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plan_accounts (
  account_id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, network_id TEXT NOT NULL UNIQUE,
  tier_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
  promo_balance_micro_usd INTEGER NOT NULL DEFAULT 0, promo_expires_at TEXT,
  balance_micro_usd INTEGER NOT NULL DEFAULT 0, held_micro_usd INTEGER NOT NULL DEFAULT 0,
  daily_spent_date TEXT, daily_spent_micro_usd INTEGER NOT NULL DEFAULT 0,
  trial_claimed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_accounts_owner ON plan_accounts(owner_user_id);

CREATE TABLE IF NOT EXISTS plan_tokens (
  token_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, network_id TEXT NOT NULL,
  token_prefix TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, label TEXT,
  status TEXT NOT NULL DEFAULT 'active', expires_at TEXT, last_used_at TEXT,
  created_by TEXT, created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_plan_tokens_net ON plan_tokens(network_id, status);

CREATE TABLE IF NOT EXISTS plan_employee_grants (
  network_id TEXT NOT NULL, user_id TEXT NOT NULL, monthly_limit INTEGER NOT NULL,
  models_json TEXT NOT NULL, PRIMARY KEY(network_id, user_id)
);
CREATE TABLE IF NOT EXISTS plan_provider_settings (
  network_id TEXT NOT NULL, upstream_id TEXT NOT NULL, binding TEXT NOT NULL, enabled INTEGER NOT NULL,
  sealed TEXT, PRIMARY KEY(network_id,upstream_id)
);
CREATE TABLE IF NOT EXISTS plan_employee_nodes (
  network_id TEXT NOT NULL, user_id TEXT NOT NULL, node_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  PRIMARY KEY(network_id,user_id,node_id,parent_id)
);
CREATE TABLE IF NOT EXISTS plan_employee_keys (
  token_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, user_id TEXT NOT NULL,
  node_id TEXT NOT NULL, parent_id TEXT NOT NULL UNIQUE, token_hash TEXT UNIQUE, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_employee_keys_user ON plan_employee_keys(network_id,user_id);
CREATE TABLE IF NOT EXISTS plan_holds (
  request_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, token_id TEXT NOT NULL, model_id TEXT NOT NULL,
  held_promo_micro_usd INTEGER NOT NULL DEFAULT 0, held_paid_micro_usd INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'held', expires_at INTEGER NOT NULL, created_at TEXT NOT NULL, settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_plan_holds_token_time ON plan_holds(token_id,created_at);
CREATE INDEX IF NOT EXISTS idx_plan_holds_exp ON plan_holds(status, expires_at);

CREATE TABLE IF NOT EXISTS plan_ledger (
  ledger_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, network_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  delta_promo_micro_usd INTEGER NOT NULL DEFAULT 0, delta_paid_micro_usd INTEGER NOT NULL DEFAULT 0,
  balance_after_micro_usd INTEGER NOT NULL, model_id TEXT, input_tokens INTEGER,
  cached_input_tokens INTEGER, output_tokens INTEGER, upstream_cost_micro_usd INTEGER,
  meta_json TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_ledger_acc_time ON plan_ledger(account_id, created_at);

CREATE TABLE IF NOT EXISTS plan_pricing (
  model_id TEXT PRIMARY KEY, upstream_id TEXT NOT NULL, upstream_model TEXT NOT NULL, protocol TEXT NOT NULL,
  input_per_1m_micro_usd INTEGER NOT NULL, cached_input_per_1m_micro_usd INTEGER NOT NULL,
  output_per_1m_micro_usd INTEGER NOT NULL, upstream_in_per_1m_micro_usd INTEGER NOT NULL,
  upstream_out_per_1m_micro_usd INTEGER NOT NULL, max_output_tokens INTEGER NOT NULL DEFAULT 16384,
  enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plan_vouchers (
  voucher_id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_hint TEXT NOT NULL,
  credit_micro_usd INTEGER NOT NULL, credit_bucket TEXT NOT NULL DEFAULT 'paid', grant_tier_id TEXT,
  max_uses INTEGER NOT NULL DEFAULT 1, used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT, note TEXT, created_by TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plan_voucher_redemptions (
  voucher_id TEXT NOT NULL, account_id TEXT NOT NULL, redeemed_by TEXT NOT NULL, redeemed_at TEXT NOT NULL,
  PRIMARY KEY (voucher_id, account_id)
);
`;

export function ensurePlanSchema(adapter: DbAdapter): void {
  adapter.exec(PLAN_SCHEMA_DDL);
}
