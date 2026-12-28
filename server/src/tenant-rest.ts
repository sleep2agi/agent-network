// #6952 (parent #6927 / #6925, Track 2 PR3) — Global admin cloud metrics &
// tenant control REST endpoints (/api/admin/cloud/*) + shared rate monitor.
import type { DbAdapter } from "./db-adapter.js";
import { collectTenantMetrics, createTenantRateMonitor } from "./tenant-metrics.js";
import {
  checkNetworkNotFrozen, checkNodeQuota, ensureTenantQuotaSchema, isTenantQuotasEnabled,
  normalizeTenantTier, publicQuotaErrorBody, setTenantControl, type TenantQuotaCheckResult,
} from "./tenant-quotas.js";

const NO_STORE = { "Cache-Control": "private, no-store" } as const;
const MAX_ADMIN_BODY_BYTES = 16 * 1024;
export const cloudTenantRateMonitor = createTenantRateMonitor();

export function recordTenantQuotaDenial(res: Extract<TenantQuotaCheckResult, { ok: false }>): void {
  if (res.error === "quota_exceeded") cloudTenantRateMonitor.recordQuotaHit(res.quota_kind);
}

export class TenantQuotaError extends Error {
  constructor(
    public readonly body: Record<string, unknown>,
    public readonly quotaResult?: Extract<TenantQuotaCheckResult, { ok: false }>,
  ) { super(String(body.error ?? "quota_exceeded")); }
}

export function assertNodeTokenTenantQuota(adapter: DbAdapter, networkId: string, isNewNode: boolean): void {
  if (!isTenantQuotasEnabled()) return;
  const res = isNewNode ? checkNodeQuota(adapter, { networkId }) : checkNetworkNotFrozen(adapter, networkId);
  if (!res.ok) { recordTenantQuotaDenial(res); throw new TenantQuotaError(publicQuotaErrorBody(res), res); }
  if (isNewNode) cloudTenantRateMonitor.recordWrite(networkId);
}

/** #6952 — Resolve owning network_id for legacy /events/:session streams without explicit ?network_id. */
export function resolveLegacySseNetworkId(
  adapter: DbAdapter,
  sessionName: string,
  explicitNetId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; networkId: string | null } | { ok: false; body: Record<string, unknown> } {
  if (explicitNetId) return { ok: true, networkId: explicitNetId };
  if (!isTenantQuotasEnabled(env)) return { ok: true, networkId: null };
  const rows = adapter.all<{ network_id: string }>(
    "SELECT DISTINCT network_id FROM sessions WHERE alias = ?1 AND network_id IS NOT NULL UNION SELECT DISTINCT network_id FROM nodes WHERE alias = ?1 AND network_id IS NOT NULL",
    sessionName,
  );
  for (const r of rows) {
    const frz = checkNetworkNotFrozen(adapter, r.network_id, env);
    if (!frz.ok) return { ok: false, body: publicQuotaErrorBody(frz) };
  }
  return { ok: true, networkId: rows[0]?.network_id ?? null };
}

const jsonResp = (body: Record<string, unknown>, status = 200) => Response.json(body, { status, headers: NO_STORE });

async function readSmallJsonObject(req: Request): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const cl = req.headers.get("content-length");
  if (cl !== null && Number(cl) > MAX_ADMIN_BODY_BYTES) return { ok: false, status: 413, error: "payload_too_large" };
  const text = await req.text();
  if (Buffer.byteLength(text, "utf8") > MAX_ADMIN_BODY_BYTES) return { ok: false, status: 413, error: "payload_too_large" };
  if (!text.trim()) return { ok: true, data: {} };
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ok: true, data: parsed as Record<string, unknown> }
      : { ok: false, status: 400, error: "invalid_json" };
  } catch { return { ok: false, status: 400, error: "invalid_json" }; }
}

export interface AdminCloudRequestDeps {
  req: Request;
  url: URL;
  rawToken: string | null;
  db: DbAdapter;
  resolveToken: (token: string) => { user: { user_id: string; username: string; role: string }; networkId: string | null } | null;
  isHubAdminCredential: (resolved: { user: { role: string }; networkId: string | null } | null | undefined) => boolean;
}

export async function handleAdminCloudRequest(deps: AdminCloudRequestDeps): Promise<Response> {
  const { req, url, rawToken, db, resolveToken, isHubAdminCredential } = deps;
  if (!rawToken) return jsonResp({ ok: false, error: "auth_required" }, 401);
  const resolved = resolveToken(rawToken);
  if (!resolved) return jsonResp({ ok: false, error: "invalid_token" }, 401);
  if (!isHubAdminCredential(resolved)) return jsonResp({ ok: false, error: "admin_required" }, 403);
  ensureTenantQuotaSchema(db);

  if (url.pathname === "/api/admin/cloud/metrics" && req.method === "GET") {
    const parsedTop = Number(url.searchParams.get("top_n") ?? 10);
    const topN = Number.isFinite(parsedTop) && parsedTop >= 1 ? Math.min(50, Math.floor(parsedTop)) : 10;
    return jsonResp({ ok: true, metrics: collectTenantMetrics(db, { rateMonitor: cloudTenantRateMonitor, topN }) });
  }

  const netMatch = url.pathname.match(/^\/api\/admin\/cloud\/networks\/([^/]+)\/(freeze|unfreeze|tier-override)$/);
  if (netMatch && req.method === "POST") {
    let networkId: string;
    try { networkId = decodeURIComponent(netMatch[1]); } catch { return jsonResp({ ok: false, error: "invalid_network_id" }, 400); }
    if (!db.get<{ network_id: string }>("SELECT network_id FROM networks WHERE network_id = ?1 LIMIT 1", networkId)) {
      return jsonResp({ ok: false, error: "network_not_found" }, 404);
    }
    const parsed = await readSmallJsonObject(req);
    if (!parsed.ok) return jsonResp({ ok: false, error: parsed.error }, parsed.status);
    const action = netMatch[2];
    const updatedBy = resolved.user.user_id;
    if (action === "freeze") {
      return jsonResp({ ok: true, control: setTenantControl(db, { networkId, frozen: true, freezeReason: typeof parsed.data.reason === "string" ? parsed.data.reason : undefined, updatedBy }) });
    }
    if (action === "unfreeze") {
      return jsonResp({ ok: true, control: setTenantControl(db, { networkId, frozen: false, freezeReason: null, updatedBy }) });
    }
    const rawTier = parsed.data.tier;
    if (rawTier !== null && normalizeTenantTier(rawTier) === null) return jsonResp({ ok: false, error: "invalid_tier" }, 400);
    return jsonResp({ ok: true, control: setTenantControl(db, { networkId, tierOverride: rawTier === null ? null : normalizeTenantTier(rawTier), updatedBy }) });
  }

  return jsonResp({ ok: false, error: "not_found" }, 404);
}
