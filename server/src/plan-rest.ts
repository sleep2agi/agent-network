// #6148 (PR 1) — Minimal gated REST control-plane handlers for ANet Token Plan.
//
// Strictly gated on `ANET_PLAN_ENABLED=1` (defaults OFF → HTTP 404 `plan_disabled`,
// zero DB access, zero MCP `tools/list` surface). Human tokens only (`user_token_required`
// for node tokens); header-only auth enforced by `server.ts` (`allowQueryToken: false`).
//
// Scope strictly limited to PR 1 (ledger / trial / vouchers / virtual tokens):
//   - GET    /api/plan/account
//   - POST   /api/plan/trial/claim
//   - POST   /api/plan/redeem
//   - POST   /api/plan/tokens
//   - POST   /api/plan/tokens/rotate
//   - DELETE /api/plan/tokens/:token_id
//   - POST   /api/admin/plan/vouchers
//   - GET    /api/admin/plan/vouchers

import { db, logAudit } from "./db.js";
import { isHumanToken } from "./human-token.js";
import { getUserNetworkIds, singleNetworkId, type RestNetworkScope } from "./network-scope.js";
import {
  claimFreeTrial,
  getOrCreatePlanAccount,
  getPlanAccountByNetwork,
  getPlanTier,
  listPlanLedger,
  listPlanTiers,
} from "./plan-ledger.js";
import { isAnetPlanEnabled, planPublicBaseUrl } from "./plan-schema.js";
import { listPlanTokens, mintPlanToken, revokePlanToken, rotatePlanToken } from "./plan-tokens.js";
import { createPlanVoucher, listPlanVouchers, redeemPlanVoucher } from "./plan-vouchers.js";

export const PLAN_REST_MAX_BODY_BYTES = 16 * 1024;

export interface PlanRestAuthCtx {
  userId: string;
  networkId: string | null;
  username: string;
  tokenName: string | null;
  tokenId: string | null;
  isNodeChild: boolean;
}

export interface PlanRestInput {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  auth: PlanRestAuthCtx | null;
  rawCredential: string;
  isAdmin: boolean;
  scope: RestNetworkScope;
  networkRole: (networkId: string) => string | null;
  rawBody: unknown;
  clientIp?: string | null;
}

export interface PlanRestOutcome {
  httpStatus: number;
  body: Record<string, unknown>;
}

function asObj(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

function resolveHumanTargetNetwork(
  input: PlanRestInput,
  body: Record<string, unknown>,
  requireWriteRole: boolean,
):
  | { ok: true; networkId: string; ownerUserId: string }
  | { ok: false; outcome: PlanRestOutcome } {
  const fromQuery = input.searchParams.get("network_id")?.trim() || "";
  const fromBody = typeof body.network_id === "string" ? body.network_id.trim() : "";
  if (fromQuery && fromBody && fromQuery !== fromBody) {
    return {
      ok: false,
      outcome: { httpStatus: 400, body: { ok: false, error: "conflicting_network_id" } },
    };
  }
  let networkId = fromQuery || fromBody || singleNetworkId(input.scope) || "";
  if (!networkId && input.auth?.userId) {
    const nets = getUserNetworkIds(input.auth.userId);
    if (nets.length === 1) networkId = nets[0]!;
  }
  if (!networkId) {
    return {
      ok: false,
      outcome: {
        httpStatus: 400,
        body: { ok: false, error: "network_id_required", message: "pass network_id when account belongs to multiple networks" },
      },
    };
  }

  const netRow = db.get<{ network_id: string; owner_id: string | null }>(
    "SELECT network_id, owner_id FROM networks WHERE network_id = ?1",
    networkId,
  );
  if (!netRow) {
    return {
      ok: false,
      outcome: { httpStatus: 404, body: { ok: false, error: "network_not_found" } },
    };
  }

  const role = input.networkRole(networkId);
  if (!input.isAdmin && !role) {
    return {
      ok: false,
      outcome: { httpStatus: 403, body: { ok: false, error: "cross_network_forbidden" } },
    };
  }
  if (requireWriteRole && !input.isAdmin && role !== "owner" && role !== "admin") {
    return {
      ok: false,
      outcome: {
        httpStatus: 403,
        body: { ok: false, error: "permission_denied", message: "only network owner or admin can manage ANet Token Plan" },
      },
    };
  }

  return {
    ok: true,
    networkId,
    ownerUserId: netRow.owner_id || input.auth!.userId,
  };
}

/** Dispatch `/api/plan/*` and `/api/admin/plan/*` requests. Returns `null` if pathname does not match. */
export function handlePlanRestRequest(input: PlanRestInput): PlanRestOutcome | null {
  const isUserPlanPath = input.pathname === "/api/plan" || input.pathname.startsWith("/api/plan/");
  const isAdminPlanPath = input.pathname === "/api/admin/plan" || input.pathname.startsWith("/api/admin/plan/");
  if (!isUserPlanPath && !isAdminPlanPath) return null;

  // Fail closed with zero DB side effects when ANET_PLAN_ENABLED is not enabled.
  if (!isAnetPlanEnabled()) {
    return {
      httpStatus: 404,
      body: { ok: false, error: "plan_disabled", message: "ANet Token Plan is disabled on this Hub" },
    };
  }

  // Strictly human credentials only (node tokens can never manage billing/vouchers/tokens).
  if (!input.auth?.userId) {
    return { httpStatus: 401, body: { ok: false, error: "auth_required" } };
  }
  if (
    input.auth.networkId
    || input.rawCredential.startsWith("ntok_")
    || !isHumanToken(input.auth.tokenId)
  ) {
    return {
      httpStatus: 403,
      body: { ok: false, error: "user_token_required", message: "this endpoint requires a human user token" },
    };
  }

  const body = asObj(input.rawBody);

  // ── Hub Admin Voucher Endpoints ──
  if (input.pathname === "/api/admin/plan/vouchers") {
    if (!input.isAdmin) {
      return { httpStatus: 403, body: { ok: false, error: "admin_required" } };
    }
    if (input.method === "GET") {
      const limit = Number(input.searchParams.get("limit") ?? 50);
      return {
        httpStatus: 200,
        body: { ok: true, currency: "USD", vouchers: listPlanVouchers(Number.isFinite(limit) ? limit : 50) },
      };
    }
    if (input.method === "POST") {
      const created = createPlanVoucher({
        creditMicroUsd: Number(body.credit_micro_usd),
        creditBucket: body.credit_bucket === "promo" ? "promo" : "paid",
        grantTierId: typeof body.grant_tier_id === "string" ? body.grant_tier_id : null,
        maxUses: body.max_uses === undefined ? 1 : Number(body.max_uses),
        expiresAt: typeof body.expires_at === "string" ? body.expires_at : null,
        codePrefix: typeof body.code_prefix === "string" ? body.code_prefix : undefined,
        customCode: typeof body.custom_code === "string" ? body.custom_code : null,
        note: typeof body.note === "string" ? body.note : null,
        createdBy: input.auth.username || input.auth.userId,
      });
      if (!created.ok) {
        const status = created.error === "duplicate_voucher_code" ? 409 : 400;
        return { httpStatus: status, body: { ok: false, error: created.error } };
      }
      try {
        logAudit(
          input.auth.userId,
          input.auth.username,
          "plan_voucher_created",
          "plan_voucher",
          created.voucher.voucher_id,
          JSON.stringify({
            code_hint: created.voucher.code_hint,
            credit_micro_usd: created.voucher.credit_micro_usd,
            credit_bucket: created.voucher.credit_bucket,
            grant_tier_id: created.voucher.grant_tier_id,
            max_uses: created.voucher.max_uses,
          }),
          input.clientIp ?? undefined,
          null,
        );
      } catch {}
      return {
        httpStatus: 200,
        body: { ok: true, currency: "USD", code: created.code, voucher: created.voucher },
      };
    }
    return { httpStatus: 405, body: { ok: false, error: "method_not_allowed" } };
  }

  // ── GET /api/plan/account ──
  if (input.pathname === "/api/plan/account" && input.method === "GET") {
    const net = resolveHumanTargetNetwork(input, body, false);
    if (!net.ok) return net.outcome;
    const account = getPlanAccountByNetwork(net.networkId)
      ?? getOrCreatePlanAccount({ networkId: net.networkId, ownerUserId: net.ownerUserId });
    const tier = getPlanTier(account.tier_id);
    const ledgerLimit = Number(input.searchParams.get("ledger_limit") ?? 20);
    return {
      httpStatus: 200,
      body: {
        ok: true,
        enabled: true,
        currency: "USD",
        network_id: net.networkId,
        public_base_url: planPublicBaseUrl(),
        account,
        tier,
        tiers: listPlanTiers(),
        tokens: listPlanTokens(net.networkId),
        ledger: listPlanLedger(account.account_id, Number.isFinite(ledgerLimit) ? ledgerLimit : 20),
      },
    };
  }

  // ── POST /api/plan/trial/claim ──
  if (input.pathname === "/api/plan/trial/claim" && input.method === "POST") {
    const net = resolveHumanTargetNetwork(input, body, true);
    if (!net.ok) return net.outcome;
    const claimed = claimFreeTrial({ networkId: net.networkId, ownerUserId: net.ownerUserId });
    if (!claimed.ok) {
      const status = claimed.error === "account_suspended" ? 403 : 409;
      return { httpStatus: status, body: { ok: false, error: claimed.error } };
    }
    try {
      logAudit(
        input.auth.userId,
        input.auth.username,
        "plan_trial_claimed",
        "plan_account",
        claimed.account.account_id,
        JSON.stringify({ granted_micro_usd: claimed.granted_micro_usd, promo_expires_at: claimed.promo_expires_at }),
        input.clientIp ?? undefined,
        net.networkId,
      );
    } catch {}
    return {
      httpStatus: 200,
      body: {
        ok: true,
        currency: "USD",
        granted_micro_usd: claimed.granted_micro_usd,
        promo_expires_at: claimed.promo_expires_at,
        ledger_id: claimed.ledger_id,
        account: claimed.account,
      },
    };
  }

  // ── POST /api/plan/redeem ──
  if (input.pathname === "/api/plan/redeem" && input.method === "POST") {
    const net = resolveHumanTargetNetwork(input, body, true);
    if (!net.ok) return net.outcome;
    const redeemed = redeemPlanVoucher({
      code: typeof body.code === "string" ? body.code : "",
      networkId: net.networkId,
      ownerUserId: net.ownerUserId,
      redeemedBy: input.auth.username || input.auth.userId,
    });
    if (!redeemed.ok) {
      return { httpStatus: redeemed.httpStatus, body: { ok: false, error: redeemed.error } };
    }
    try {
      logAudit(
        input.auth.userId,
        input.auth.username,
        "plan_voucher_redeemed",
        "plan_account",
        redeemed.account.account_id,
        JSON.stringify({
          voucher_id: redeemed.voucher_id,
          code_hint: redeemed.code_hint,
          credited_micro_usd: redeemed.credited_micro_usd,
          grant_tier_id: redeemed.grant_tier_id,
        }),
        input.clientIp ?? undefined,
        net.networkId,
      );
    } catch {}
    return {
      httpStatus: 200,
      body: {
        ok: true,
        currency: "USD",
        voucher_id: redeemed.voucher_id,
        code_hint: redeemed.code_hint,
        credited_micro_usd: redeemed.credited_micro_usd,
        credit_bucket: redeemed.credit_bucket,
        grant_tier_id: redeemed.grant_tier_id,
        ledger_id: redeemed.ledger_id,
        account: redeemed.account,
      },
    };
  }

  // ── Virtual Token Management (/api/plan/tokens, /rotate, /:token_id) ──
  if (input.pathname === "/api/plan/tokens" && input.method === "POST") {
    const net = resolveHumanTargetNetwork(input, body, true);
    if (!net.ok) return net.outcome;
    const minted = mintPlanToken({
      networkId: net.networkId,
      ownerUserId: net.ownerUserId,
      label: typeof body.label === "string" ? body.label : null,
      createdBy: input.auth.username || input.auth.userId,
    });
    try {
      logAudit(
        input.auth.userId,
        input.auth.username,
        "plan_token_minted",
        "plan_token",
        minted.summary.token_id,
        JSON.stringify({ token_prefix: minted.summary.token_prefix, label: minted.summary.label }),
        input.clientIp ?? undefined,
        net.networkId,
      );
    } catch {}
    return {
      httpStatus: 200,
      body: { ok: true, token: minted.token, token_info: minted.summary },
    };
  }

  if (input.pathname === "/api/plan/tokens/rotate" && input.method === "POST") {
    const net = resolveHumanTargetNetwork(input, body, true);
    if (!net.ok) return net.outcome;
    const rotated = rotatePlanToken({
      networkId: net.networkId,
      ownerUserId: net.ownerUserId,
      revokeTokenId: typeof body.token_id === "string" ? body.token_id : null,
      label: typeof body.label === "string" ? body.label : null,
      actorUserId: input.auth.username || input.auth.userId,
    });
    try {
      logAudit(
        input.auth.userId,
        input.auth.username,
        "plan_token_rotated",
        "plan_token",
        rotated.summary.token_id,
        JSON.stringify({ token_prefix: rotated.summary.token_prefix, revoked_count: rotated.revoked_count }),
        input.clientIp ?? undefined,
        net.networkId,
      );
    } catch {}
    return {
      httpStatus: 200,
      body: {
        ok: true,
        token: rotated.token,
        token_info: rotated.summary,
        revoked_count: rotated.revoked_count,
      },
    };
  }

  const tokenDeleteMatch = input.pathname.match(/^\/api\/plan\/tokens\/([^/]+)$/);
  if (tokenDeleteMatch && input.method === "DELETE") {
    const net = resolveHumanTargetNetwork(input, body, true);
    if (!net.ok) return net.outcome;
    let tokenId = "";
    try {
      tokenId = decodeURIComponent(tokenDeleteMatch[1] ?? "").trim();
    } catch {
      return { httpStatus: 400, body: { ok: false, error: "invalid_token_id" } };
    }
    if (!tokenId || tokenId.length > 120) {
      return { httpStatus: 400, body: { ok: false, error: "invalid_token_id" } };
    }
    const res = revokePlanToken({ networkId: net.networkId, tokenId });
    if (!res.ok) {
      return { httpStatus: 404, body: { ok: false, error: res.error } };
    }
    try {
      logAudit(
        input.auth.userId,
        input.auth.username,
        "plan_token_revoked",
        "plan_token",
        tokenId,
        JSON.stringify({ revoked: res.revoked }),
        input.clientIp ?? undefined,
        net.networkId,
      );
    } catch {}
    return { httpStatus: 200, body: { ok: true, token_id: tokenId, revoked: res.revoked } };
  }

  return { httpStatus: 404, body: { ok: false, error: "plan_route_not_found" } };
}
