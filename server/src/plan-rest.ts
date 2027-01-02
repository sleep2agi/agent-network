import {overview,setProvider} from "./plan-management.js";
// #6917 (parent #6148 PR 2) — Controlled REST handler for `/api/plan/*` and `/api/admin/plan/*`.
// Default-off (`ANET_PLAN_ENABLED !== '1'` -> 404 plan_disabled), `allowQueryToken: false`
// enforced at caller, `Cache-Control: private, no-store`, strict role & cross-network isolation.

import { employeeLease, employeeNodePolicy, employeePolicy } from "./plan-employee.js";
import { db } from "./db.js";
import { getUserNetworkRole, resolveToken } from "./auth.js";
import { getPlanPublicBaseUrl, isEnterpriseModelEnabled, isPlanEnabled } from "./plan-schema.js";
import { issuePlanToken, listPlanTokens, revokePlanToken } from "./plan-tokens.js";
import { createPlanVoucher, listPlanVouchers, redeemPlanVoucher } from "./plan-vouchers.js";
import { checkPlanStatusForNetwork, disablePlanForNetwork, enablePlanForNetwork } from "./plan-provider-bridge.js";

const NO_STORE = { "Cache-Control": "private, no-store" } as const;
const MAX_BODY_BYTES = 16 * 1024;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });

export async function readBoundedJsonBody(
  req: Request, maxBytes: number,
): Promise<{ ok: true; data: Record<string, unknown>; bytes: number } | { ok: false; error: "payload_too_large" | "invalid_json"; status: 413 | 400 }> {
  const len = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(len) && len > maxBytes) return { ok: false, error: "payload_too_large", status: 413 };
  try {
    let raw = "";
    let total = 0;
    if (req.body) {
      const reader = req.body.getReader();
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false, error: "payload_too_large", status: 413 };
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      raw = Buffer.concat(chunks).toString("utf8");
    } else {
      raw = await req.text();
      total = Buffer.byteLength(raw, "utf8");
      if (total > maxBytes) return { ok: false, error: "payload_too_large", status: 413 };
    }
    if (!raw.trim()) return { ok: true, data: {}, bytes: total };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, error: "invalid_json", status: 400 };
    return { ok: true, data: parsed as Record<string, unknown>, bytes: total };
  } catch {
    return { ok: false, error: "invalid_json", status: 400 };
  }
}

async function readJsonBody(req: Request): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; res: Response }> {
  const r = await readBoundedJsonBody(req, MAX_BODY_BYTES);
  return r.ok ? { ok: true, data: r.data } : { ok: false, res: json({ ok: false, error: r.error }, r.status) };
}

export async function handlePlanRestRequest(args: {
  req: Request; url: URL; rawToken: string; env?: NodeJS.ProcessEnv;
}): Promise<Response> {
  const { req, url, rawToken, env = process.env } = args;
  if (!isPlanEnabled(env)) return json({ ok: false, error: "plan_disabled" }, 404);

  if ((url.pathname === "/api/plan/employee" || url.pathname.startsWith("/api/plan/employee/")) &&
      !isEnterpriseModelEnabled(env)) return json({ ok: false, error: "enterprise_disabled" }, 404);

  const resolved = rawToken ? resolveToken(rawToken) : null;
  if (!resolved) return json({ ok: false, error: rawToken ? "invalid_token" : "auth_required" }, 401);
  if (url.pathname === "/api/plan/employee/lease" && req.method === "POST") {
    return rawToken?.startsWith("ntok_") ? employeeLease(resolved) : json({ok:false,error:"bound_node_required"},403);
  }
  if (resolved.networkId || resolved.isNodeChild) return json({ ok: false, error: "user_token_required" }, 403);

  const isHubAdmin = resolved.user.role === "admin";
  const path = url.pathname;

  if (path === "/api/admin/plan/vouchers") {
    if (!isHubAdmin) return json({ ok: false, error: "admin_required" }, 403);
    if (req.method === "GET") return json({ ok: true, vouchers: listPlanVouchers() });
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.ok) return body.res;
      const r = createPlanVoucher({
        creditMicroUsd: Number(body.data.credit_micro_usd),
        creditBucket: body.data.credit_bucket as "paid" | "promo" | undefined,
        grantTierId: body.data.grant_tier_id == null ? null : String(body.data.grant_tier_id),
        maxUses: body.data.max_uses === undefined ? undefined : Number(body.data.max_uses),
        expiresAt: body.data.expires_at == null ? null : String(body.data.expires_at),
        note: body.data.note == null ? null : String(body.data.note),
        createdBy: resolved.user.user_id,
      });
      return r.ok ? json(r, 201) : json(r, 400);
    }
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (path.startsWith("/api/admin/plan")) return json({ ok: false, error: "not_found" }, 404);

  const needsBody = req.method === "POST" || req.method === "PUT" || req.method === "PATCH";
  const parsedBody = needsBody ? await readJsonBody(req) : null;
  if (parsedBody && !parsedBody.ok) return parsedBody.res;
  const data = parsedBody?.data ?? {};

  const netId = String(url.searchParams.get("network_id") || data.network_id || "").trim();
  if (!netId) return json({ ok: false, error: "network_id_required" }, 400);
  const role = getUserNetworkRole(resolved.user.user_id, netId);
  if (!role && !isHubAdmin) return json({ ok: false, error: "network_access_denied" }, 403);

  const net = db.get<{ owner_id: string }>("SELECT owner_id FROM networks WHERE network_id = ?1", netId);
  if (!net) return json({ ok: false, error: "network_not_found" }, 404);

  if (path === "/api/plan/employee/manage") {
    if (!rawToken.startsWith("utok_") || (!isHubAdmin && role !== "owner" && role !== "admin"))
      return json({ok:false,error:"admin_required"},403);
    if (req.method === "GET") return json(overview(netId,isHubAdmin,env));
    if (!isHubAdmin) return json({ok:false,error:"hub_admin_required"},403);
    if (req.method !== "PUT") return json({ok:false,error:"method_not_allowed"},405);
    try {
      return setProvider(netId,resolved.user.user_id,data,env) ? json({ok:true}) : json({ok:false,error:"invalid_provider"},400);
    } catch { return json({ok:false,error:"provider_unavailable"},503); }
  }

  if (path === "/api/plan/employee" || path === "/api/plan/employee/nodes") {
    if (!rawToken?.startsWith("utok_")) return json({ok:false,error:"user_token_required"},403);
    const uid = url.searchParams.get("user_id") ?? resolved.user.user_id;
    if (path.endsWith("/nodes")) {
      return employeeNodePolicy(resolved, netId, req.method, url.searchParams.get("user_id"), url.searchParams.get("node_id"));
    }
    return employeePolicy(resolved,netId,req.method,uid,data,env);
  }

  if (path === "/api/plan/account" && req.method === "GET") {
    const rawAcc = db.get<Record<string, unknown>>(
      `SELECT account_id, owner_user_id, network_id, tier_id, status, promo_balance_micro_usd, promo_expires_at,
              balance_micro_usd, held_micro_usd, daily_spent_date, daily_spent_micro_usd, trial_claimed_at, created_at, updated_at
         FROM plan_accounts WHERE network_id = ?1`, netId,
    );
    const acc = rawAcc ? {
      ...rawAcc,
      promo_balance_micro_usd: Number(rawAcc.promo_balance_micro_usd),
      balance_micro_usd: Number(rawAcc.balance_micro_usd),
      held_micro_usd: Number(rawAcc.held_micro_usd),
      daily_spent_micro_usd: Number(rawAcc.daily_spent_micro_usd),
    } : null;
    const rawTier = rawAcc ? db.get<Record<string, unknown>>("SELECT tier_id, name, monthly_price_cents, monthly_credit_micro_usd, rpm_limit, tpm_limit, daily_cap_micro_usd FROM plan_tiers WHERE tier_id = ?1", rawAcc.tier_id) : null;
    const tier = rawTier ? {
      ...rawTier,
      monthly_price_cents: Number(rawTier.monthly_price_cents),
      monthly_credit_micro_usd: Number(rawTier.monthly_credit_micro_usd),
      rpm_limit: Number(rawTier.rpm_limit),
      tpm_limit: Number(rawTier.tpm_limit),
      daily_cap_micro_usd: Number(rawTier.daily_cap_micro_usd),
    } : null;
    return json({ ok: true, network_id: netId, public_base_url: getPlanPublicBaseUrl(env), account: acc, tier });
  }

  if (path === "/api/plan/tokens") {
    if (!isHubAdmin && role !== "owner" && role !== "admin") return json({ ok: false, error: "owner_or_admin_required" }, 403);
    if (req.method === "GET") return json({ ok: true, network_id: netId, tokens: listPlanTokens(netId) });
    if (req.method === "POST") {
      const r = issuePlanToken({
        networkId: netId, ownerUserId: net.owner_id, createdBy: resolved.user.user_id,
        label: data.label == null ? null : String(data.label),
        expiresAt: data.expires_at == null ? null : String(data.expires_at),
      });
      return r.ok ? json(r, 201) : json(r, 400);
    }
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }

  const delTok = path.match(/^\/api\/plan\/tokens\/([^/]+)$/);
  if (delTok && req.method === "DELETE") {
    if (!isHubAdmin && role !== "owner" && role !== "admin") return json({ ok: false, error: "owner_or_admin_required" }, 403);
    let tokenId = "";
    try { tokenId = decodeURIComponent(delTok[1]!); } catch { return json({ ok: false, error: "invalid_token_id" }, 400); }
    const r = revokePlanToken(netId, tokenId);
    return r.ok ? json(r, 200) : json(r, 404);
  }

  if (path === "/api/plan/redeem" && req.method === "POST") {
    if (!isHubAdmin && role !== "owner") return json({ ok: false, error: "owner_required" }, 403);
    const r = redeemPlanVoucher({ code: String(data.code ?? ""), networkId: netId, ownerUserId: net.owner_id, redeemedBy: resolved.user.user_id });
    if (r.ok) return json(r, 200);
    const status = r.error === "voucher_not_found" ? 404 : r.error === "invalid_code" ? 400 : 409;
    return json(r, status);
  }

  if (path === "/api/plan/enable" && req.method === "POST") {
    if (!isHubAdmin && role !== "owner" && role !== "admin") return json({ ok: false, error: "owner_or_admin_required" }, 403);
    const r = enablePlanForNetwork({
      networkId: netId, ownerUserId: net.owner_id, actorUserId: resolved.user.user_id,
      rotateToken: data.rotate_token === true, env,
    });
    return r.ok ? json(r, 200) : json({ ok: false, error: r.error }, r.status);
  }

  if (path === "/api/plan/disable" && req.method === "POST") {
    if (!isHubAdmin && role !== "owner" && role !== "admin") return json({ ok: false, error: "owner_or_admin_required" }, 403);
    return json(disablePlanForNetwork({ networkId: netId }), 200);
  }

  if (path === "/api/plan/status" && req.method === "GET") {
    return json(checkPlanStatusForNetwork({ networkId: netId, env }), 200);
  }

  return json({ ok: false, error: "not_found" }, 404);
}
