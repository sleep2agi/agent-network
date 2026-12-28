// #6924 (parent #6148 PR 4) — One-click ANet Plan enable/disable bridge into Hub Global Providers
// (#6257 multi-protocol single-Vault-secret) + managed self-check (zero upstream key exposure).

import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import type { DbAdapter } from "./db-adapter.js";
import { isValidHubProviderModelId, type HubProviderEndpoints } from "./hub-provider-ledger.js";
import { ensureDefaultPlanTiers } from "./plan-ledger.js";
import { getPlanPublicBaseUrl, isPlanEnabled, MICRO_USD_PER_USD } from "./plan-schema.js";
import { assertPlanTxSupported, ensurePlanAccountRow, issuePlanToken, verifyPlanToken } from "./plan-tokens.js";
import { VaultError, getVaultMasterKey, vaultGet, vaultUpsert } from "./vault.js";

export const MANAGED_PLAN_PROVIDER_ID = "anet-plan";
export const MANAGED_PLAN_VAULT_KEY = "ANET_PLAN_VIRTUAL_KEY";
export const MANAGED_PLAN_PROVIDER_LABEL = "ANet Token Plan";
export const MANAGED_PLAN_TOKEN_LABEL = "anet-plan-managed";
export const TRIAL_GRANT_MICRO_USD = 1 * MICRO_USD_PER_USD;
export const TRIAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FALLBACK_PLAN_MODELS = ["deepseek-chat", "gpt-5-mini", "claude-haiku-4-5"] as const;

export interface PlanStatusResult {
  ok: true;
  network_id: string;
  plan_enabled: boolean;
  provider_id: string;
  provider_enabled: boolean;
  provider_revision: number | null;
  public_base_url: string;
  account_active: boolean;
  tier_id: string | null;
  available_balance_micro_usd: number;
  held_micro_usd: number;
  token_valid: boolean;
  upstreams_ready: boolean;
  models_endpoint_ready: boolean;
  models: string[];
  healthy: boolean;
}

export type EnablePlanResult =
  | {
      ok: true;
      network_id: string;
      provider_id: string;
      provider_revision: number;
      public_base_url: string;
      models: string[];
      trial_granted: boolean;
      token_rotated: boolean;
      account: { account_id: string; tier_id: string; promo_balance_micro_usd: number; balance_micro_usd: number; held_micro_usd: number };
    }
  | { ok: false; error: "vault_unavailable" | "account_inactive"; status: 503 | 403 };

function tierAllowsModel(allowedModelsJson: string | null | undefined, modelId: string): boolean {
  if (!allowedModelsJson) return false;
  try {
    const arr = JSON.parse(allowedModelsJson);
    return Array.isArray(arr) && (arr.includes("*") || arr.includes(modelId));
  } catch {
    return false;
  }
}

function readConfiguredUpstreamIds(env: NodeJS.ProcessEnv): Set<string> {
  const out = new Set<string>();
  const raw = env.ANET_PLAN_UPSTREAMS_JSON;
  if (!raw) return out;
  try {
    const obj = JSON.parse(raw) as Record<string, { baseUrl?: unknown; apiKey?: unknown }>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
    for (const [id, cfg] of Object.entries(obj)) {
      if (cfg && typeof cfg.baseUrl === "string" && cfg.baseUrl.trim() && typeof cfg.apiKey === "string" && cfg.apiKey.trim()) {
        out.add(id);
      }
    }
  } catch {}
  return out;
}

function resolveManagedModels(tierAllowedJson: string | null | undefined, adapter: DbAdapter): { models: string[]; upstreamIds: string[] } {
  const rows = adapter.all<{ model_id: string; upstream_id: string }>(
    "SELECT model_id, upstream_id FROM plan_pricing WHERE enabled = 1 ORDER BY model_id",
  ).filter((r) => isValidHubProviderModelId(r.model_id) && tierAllowsModel(tierAllowedJson, r.model_id));
  if (rows.length > 0) {
    return { models: rows.map((r) => r.model_id), upstreamIds: [...new Set(rows.map((r) => r.upstream_id))] };
  }
  const fallback = FALLBACK_PLAN_MODELS.filter((m) => tierAllowsModel(tierAllowedJson, m));
  return { models: fallback.length > 0 ? [...fallback] : [...FALLBACK_PLAN_MODELS], upstreamIds: [] };
}

export function enablePlanForNetwork(
  input: { networkId: string; ownerUserId: string; actorUserId: string; rotateToken?: boolean; env?: NodeJS.ProcessEnv; nowMs?: number },
  adapter: DbAdapter = db,
): EnablePlanResult {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  assertPlanTxSupported(adapter);
  try {
    getVaultMasterKey();
  } catch (err) {
    if (err instanceof VaultError) return { ok: false, error: "vault_unavailable", status: 503 };
    return { ok: false, error: "vault_unavailable", status: 503 };
  }

  let trialGranted = false;
  let tokenRotated = false;
  let existingVaultToken: string | null = null;
  try { existingVaultToken = vaultGet(input.networkId, MANAGED_PLAN_VAULT_KEY); } catch {}
  const existingValid = existingVaultToken ? verifyPlanToken(existingVaultToken, nowMs, adapter) : null;
  const needsNewToken = input.rotateToken === true || !existingValid || existingValid.network_id !== input.networkId;

  const baseUrl = getPlanPublicBaseUrl(env);
  const endpoints: HubProviderEndpoints = {
    "openai-responses": baseUrl,
    "openai-chat-completions": baseUrl,
    "anthropic-messages": baseUrl,
  };

  const result = adapter.transaction((): EnablePlanResult => {
    ensureDefaultPlanTiers(adapter, nowIso);
    const accountId = ensurePlanAccountRow(input.networkId, input.ownerUserId, adapter, nowIso);
    const acc = adapter.get<{
      account_id: string; tier_id: string; status: string;
      promo_balance_micro_usd: number | string; balance_micro_usd: number | string;
      held_micro_usd: number | string; trial_claimed_at: string | null;
    }>("SELECT account_id, tier_id, status, promo_balance_micro_usd, balance_micro_usd, held_micro_usd, trial_claimed_at FROM plan_accounts WHERE account_id = ?1", accountId)!;
    if (acc.status !== "active") return { ok: false, error: "account_inactive", status: 403 };

    if (env.ANET_PLAN_TRIAL_ENABLED !== "0" && !acc.trial_claimed_at) {
      const ownerClaimed = adapter.get<{ account_id: string }>(
        "SELECT account_id FROM plan_accounts WHERE owner_user_id = ?1 AND trial_claimed_at IS NOT NULL LIMIT 1",
        input.ownerUserId,
      );
      if (!ownerClaimed) {
        const promoExp = new Date(nowMs + TRIAL_TTL_MS).toISOString();
        const nextTier = acc.tier_id === "topup" && Number(acc.balance_micro_usd) === 0 ? "free" : acc.tier_id;
        adapter.run(
          `UPDATE plan_accounts
              SET promo_balance_micro_usd = promo_balance_micro_usd + ?1,
                  promo_expires_at = ?2, tier_id = ?3, trial_claimed_at = ?4, updated_at = ?4
            WHERE account_id = ?5 AND trial_claimed_at IS NULL`,
          [TRIAL_GRANT_MICRO_USD, promoExp, nextTier, nowIso, accountId],
        );
        const balAfter = Number(acc.promo_balance_micro_usd) + TRIAL_GRANT_MICRO_USD + Number(acc.balance_micro_usd);
        adapter.run(
          `INSERT INTO plan_ledger (ledger_id, account_id, network_id, idempotency_key, kind, delta_promo_micro_usd, delta_paid_micro_usd, balance_after_micro_usd, meta_json, created_at)
           VALUES (?1, ?2, ?3, ?4, 'trial_grant', ?5, 0, ?6, ?7, ?8) ON CONFLICT(idempotency_key) DO NOTHING`,
          [`pl_${randomUUID()}`, accountId, input.networkId, `trial:${input.ownerUserId}`, TRIAL_GRANT_MICRO_USD, balAfter, JSON.stringify({ ttl_days: 7 }), nowIso],
        );
        trialGranted = true;
      }
    }

    if (needsNewToken) {
      adapter.run(
        "UPDATE plan_tokens SET status = 'revoked', revoked_at = ?1 WHERE network_id = ?2 AND label = ?3 AND status = 'active'",
        [nowIso, input.networkId, MANAGED_PLAN_TOKEN_LABEL],
      );
      const issued = issuePlanToken({
        networkId: input.networkId, ownerUserId: input.ownerUserId, createdBy: input.actorUserId,
        label: MANAGED_PLAN_TOKEN_LABEL, nowMs,
      }, adapter);
      if (issued.ok) {
        vaultUpsert(input.networkId, MANAGED_PLAN_VAULT_KEY, issued.plaintext);
        tokenRotated = true;
      }
    }

    const latestAcc = adapter.get<{
      account_id: string; tier_id: string; promo_balance_micro_usd: number | string;
      balance_micro_usd: number | string; held_micro_usd: number | string;
    }>("SELECT account_id, tier_id, promo_balance_micro_usd, balance_micro_usd, held_micro_usd FROM plan_accounts WHERE account_id = ?1", accountId)!;
    const tier = adapter.get<{ allowed_models_json: string }>("SELECT allowed_models_json FROM plan_tiers WHERE tier_id = ?1", latestAcc.tier_id);
    const { models } = resolveManagedModels(tier?.allowed_models_json, adapter);

    const prevProv = adapter.get<{ revision: number | string }>(
      "SELECT revision FROM hub_provider_configs WHERE network_id = ?1 AND provider_id = ?2",
      input.networkId, MANAGED_PLAN_PROVIDER_ID,
    );
    const nextRev = prevProv ? Number(prevProv.revision) + 1 : 1;
    const configJson = JSON.stringify({
      id: MANAGED_PLAN_PROVIDER_ID, label: MANAGED_PLAN_PROVIDER_LABEL, enabled: true,
      protocol: "openai-responses", baseUrl, models, endpoints,
    });
    adapter.run(
      `INSERT INTO hub_provider_configs (
         network_id, provider_id, revision, config_json, secret_key_ref, updated_at,
         verification, verified_at, verification_message, verification_latency_ms
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'verified', ?6, 'ANet Token Plan managed provider enabled', 0)
       ON CONFLICT(network_id, provider_id) DO UPDATE SET
         revision = excluded.revision, config_json = excluded.config_json,
         secret_key_ref = excluded.secret_key_ref, updated_at = excluded.updated_at,
         verification = excluded.verification, verified_at = excluded.verified_at,
         verification_message = excluded.verification_message, verification_latency_ms = excluded.verification_latency_ms`,
      [input.networkId, MANAGED_PLAN_PROVIDER_ID, nextRev, configJson, MANAGED_PLAN_VAULT_KEY, nowMs],
    );

    return {
      ok: true, network_id: input.networkId, provider_id: MANAGED_PLAN_PROVIDER_ID,
      provider_revision: nextRev, public_base_url: baseUrl, models,
      trial_granted: trialGranted, token_rotated: tokenRotated,
      account: {
        account_id: latestAcc.account_id, tier_id: latestAcc.tier_id,
        promo_balance_micro_usd: Number(latestAcc.promo_balance_micro_usd),
        balance_micro_usd: Number(latestAcc.balance_micro_usd),
        held_micro_usd: Number(latestAcc.held_micro_usd),
      },
    };
  });
  return result;
}

export function disablePlanForNetwork(
  input: { networkId: string; nowMs?: number },
  adapter: DbAdapter = db,
): { ok: true; network_id: string; provider_id: string; disabled: true; revoked_tokens: number } {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  assertPlanTxSupported(adapter);
  return adapter.transaction(() => {
    const rev = adapter.run(
      "UPDATE plan_tokens SET status = 'revoked', revoked_at = ?1 WHERE network_id = ?2 AND label = ?3 AND status = 'active'",
      [nowIso, input.networkId, MANAGED_PLAN_TOKEN_LABEL],
    );
    const existing = adapter.get<{ revision: number | string; config_json: string }>(
      "SELECT revision, config_json FROM hub_provider_configs WHERE network_id = ?1 AND provider_id = ?2",
      input.networkId, MANAGED_PLAN_PROVIDER_ID,
    );
    if (existing) {
      let cfg: Record<string, unknown> = {};
      try { cfg = JSON.parse(existing.config_json) as Record<string, unknown>; } catch {}
      cfg.enabled = false;
      adapter.run(
        `UPDATE hub_provider_configs
            SET revision = ?1, config_json = ?2, updated_at = ?3,
                verification = 'not_checked', verified_at = NULL, verification_message = 'ANet Token Plan disabled'
          WHERE network_id = ?4 AND provider_id = ?5`,
        [Number(existing.revision) + 1, JSON.stringify(cfg), nowMs, input.networkId, MANAGED_PLAN_PROVIDER_ID],
      );
    }
    return { ok: true, network_id: input.networkId, provider_id: MANAGED_PLAN_PROVIDER_ID, disabled: true, revoked_tokens: rev.changes };
  });
}

export function checkPlanStatusForNetwork(
  input: { networkId: string; env?: NodeJS.ProcessEnv; nowMs?: number },
  adapter: DbAdapter = db,
): PlanStatusResult {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const planEnabled = isPlanEnabled(env);
  const publicBaseUrl = getPlanPublicBaseUrl(env);

  const prov = adapter.get<{ revision: number | string; config_json: string }>(
    "SELECT revision, config_json FROM hub_provider_configs WHERE network_id = ?1 AND provider_id = ?2",
    input.networkId, MANAGED_PLAN_PROVIDER_ID,
  );
  let providerEnabled = false;
  if (prov) {
    try { providerEnabled = (JSON.parse(prov.config_json) as { enabled?: unknown }).enabled === true; } catch {}
  }

  const acc = adapter.get<{
    tier_id: string; status: string; promo_balance_micro_usd: number | string;
    promo_expires_at: string | null; balance_micro_usd: number | string; held_micro_usd: number | string;
  }>("SELECT tier_id, status, promo_balance_micro_usd, promo_expires_at, balance_micro_usd, held_micro_usd FROM plan_accounts WHERE network_id = ?1", input.networkId);

  const accountActive = acc?.status === "active";
  const validPromo = acc && !(acc.promo_expires_at && Date.parse(acc.promo_expires_at) <= nowMs) ? Number(acc.promo_balance_micro_usd) : 0;
  const availableBalance = acc ? validPromo + Number(acc.balance_micro_usd) : 0;
  const heldMicro = acc ? Number(acc.held_micro_usd) : 0;

  let tokenValid = false;
  try {
    const raw = vaultGet(input.networkId, MANAGED_PLAN_VAULT_KEY);
    const verified = raw ? verifyPlanToken(raw, nowMs, adapter) : null;
    tokenValid = Boolean(verified && verified.network_id === input.networkId);
  } catch {}

  const tier = acc ? adapter.get<{ allowed_models_json: string }>("SELECT allowed_models_json FROM plan_tiers WHERE tier_id = ?1", acc.tier_id) : null;
  const { models, upstreamIds } = resolveManagedModels(tier?.allowed_models_json, adapter);
  const configuredUpstreams = readConfiguredUpstreamIds(env);
  const upstreamsReady = upstreamIds.length > 0
    ? upstreamIds.every((id) => configuredUpstreams.has(id))
    : configuredUpstreams.size > 0;
  const modelsEndpointReady = planEnabled && accountActive && tokenValid && Boolean(tier);

  return {
    ok: true, network_id: input.networkId, plan_enabled: planEnabled,
    provider_id: MANAGED_PLAN_PROVIDER_ID, provider_enabled: providerEnabled,
    provider_revision: prov ? Number(prov.revision) : null, public_base_url: publicBaseUrl,
    account_active: accountActive, tier_id: acc?.tier_id ?? null,
    available_balance_micro_usd: availableBalance, held_micro_usd: heldMicro,
    token_valid: tokenValid, upstreams_ready: upstreamsReady,
    models_endpoint_ready: modelsEndpointReady, models: modelsEndpointReady ? models : [],
    healthy: planEnabled && providerEnabled && accountActive && tokenValid && upstreamsReady && Boolean(tier),
  };
}
