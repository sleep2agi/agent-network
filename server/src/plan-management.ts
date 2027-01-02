import { createHash } from "node:crypto";
import { db } from "./db.js";
import { decryptSecret, encryptSecret, vaultGet, vaultGetMeta } from "./vault.js";
import { assertPlanTxSupported } from "./plan-tokens.js";
import type { PlanUpstreamConfig } from "./plan-gateway.js";

type Config = Partial<PlanUpstreamConfig> & { vaultKey?: string; networkId?: string };
export function upstreams(env: NodeJS.ProcessEnv): Record<string, Config> {
  try {
    return JSON.parse(env.ANET_PLAN_UPSTREAMS_JSON || "{}") ?? {};
  } catch {
    return {};
  }
}

// Never let a changed upstream URL inherit a credential stored for another destination.
function pin(c: Config) {
  return createHash("sha256")
    .update(JSON.stringify([c.baseUrl, c.vaultKey]))
    .digest("hex");
}
function setting(net: string, id: string) {
  return db.get<{ enabled: number; binding: string; sealed: string | null }>(
    "SELECT enabled,binding,sealed FROM plan_provider_settings WHERE network_id=?1 AND upstream_id=?2",
    net,
    id,
  );
}
function active(row: ReturnType<typeof setting>, c: Config) {
  return !row || (Number(row.enabled) === 1 && row.binding === pin(c));
}
export function providerSecret(net: string, id: string, c: Config) {
  const row = setting(net, id);
  if (!active(row, c)) return null;
  if (!row?.sealed) return vaultGet(net, c.vaultKey!);
  const [ciphertext, iv, tag] = JSON.parse(row.sealed).map((v: string) => Buffer.from(v, "base64"));
  return decryptSecret({ ciphertext, iv, tag });
}
function pinned(net: string, c: Config) {
  return (
    c?.networkId === net &&
    typeof c.vaultKey === "string" &&
    !!c.vaultKey &&
    c.apiKey === undefined &&
    typeof c.baseUrl === "string" &&
    c.baseUrl.startsWith("https://")
  );
}
export function available(net: string, c: Config | undefined, id: string) {
  if (!c?.baseUrl) return false;
  if (c.vaultKey === undefined) return !!c.apiKey;
  if (!pinned(net, c)) return false;
  const row = setting(net, id);
  return active(row, c) && (!!row?.sealed || !!vaultGetMeta(net, c.vaultKey!));
}
export function setProvider(net: string, actor: string, data: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  const { provider_id: id, enabled, secret } = data;
  if (
    typeof id !== "string" ||
    typeof enabled !== "boolean" ||
    (secret !== undefined &&
      (typeof secret !== "string" || !secret.trim() || secret.length > 8192 || /[\r\n\0]/.test(secret)))
  )
    return false;
  const c = upstreams(env)[id];
  if (!pinned(net, c)) return false;
  assertPlanTxSupported(db);
  return db.transaction(() => {
    const old = setting(net, id);
    let sealed = old?.binding === pin(c) ? old.sealed : null;
    if (typeof secret === "string") {
      const { ciphertext, iv, tag } = encryptSecret(secret.trim());
      sealed = JSON.stringify([ciphertext, iv, tag].map((b) => b.toString("base64")));
    }
    if (enabled && !sealed && !vaultGetMeta(net, c.vaultKey!)) return false;
    db.run(
      `INSERT INTO plan_provider_settings(network_id,upstream_id,binding,enabled,sealed) VALUES (?1,?2,?3,?4,?5)
      ON CONFLICT(network_id,upstream_id) DO UPDATE SET binding=excluded.binding, enabled=excluded.enabled,sealed=excluded.sealed`,
      [net, id, pin(c), enabled ? 1 : 0, sealed],
    );
    db.run(
      `INSERT INTO audit_log(user_id,action,target_type,target_id,network_id,detail)
      VALUES (?1,'plan_provider_update','plan_provider',?2,?3,?4)`,
      [actor, id, net, JSON.stringify({ enabled, rotated: !!secret })],
    );
    return true;
  });
}
export function devices(net: string, uid?: string) {
  return db.all<{ user_id: string; node_id: string; name: string; approved: number }>(
    `SELECT DISTINCT n.owner_user_id AS user_id,n.node_id,
    COALESCE(n.alias,n.node_name,n.node_id) AS name, CASE WHEN a.parent_id IS NULL THEN 0 ELSE 1 END AS approved
    FROM nodes n JOIN api_tokens t ON t.bound_node_id=n.node_id AND n.owner_user_id=t.user_id AND n.network_id=t.network_id
    LEFT JOIN plan_employee_nodes a ON a.network_id=n.network_id AND a.node_id=n.node_id AND a.user_id=t.user_id AND a.parent_id=t.token_id
    WHERE n.network_id=?1 AND t.scope='network' AND t.name LIKE 'node:%' AND t.revoked_at IS NULL
    AND (t.expires_at IS NULL OR t.expires_at>datetime('now')) AND COALESCE(t.role,'')!='node_child'
    AND COALESCE(t.delegated_from_node_id,'')='' AND COALESCE(n.lifecycle_state,'active')='active'
    ${uid ? "AND n.owner_user_id=?2 AND a.parent_id IS NOT NULL" : ""} ORDER BY name`,
    net,
    ...(uid ? [uid] : []),
  );
}
export function overview(net: string, admin: boolean, env: NodeJS.ProcessEnv) {
  const month = new Date().toISOString().slice(0, 7);
  const start = month + "-01T00:00:00.000Z",
    end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  const usage = db.all<{ user_id: string; spent: number; held: number }>(
    `SELECT k.user_id,
    SUM(CASE WHEN h.status='settled' THEN -l.delta_paid_micro_usd-l.delta_promo_micro_usd ELSE 0 END) AS spent,
    SUM(CASE WHEN h.status='held' THEN h.held_paid_micro_usd+h.held_promo_micro_usd ELSE 0 END) AS held
    FROM plan_employee_keys k JOIN plan_holds h ON h.token_id=k.token_id
    LEFT JOIN plan_ledger l ON l.account_id=h.account_id AND l.idempotency_key='usage:'||h.request_id
    WHERE k.network_id=?1 AND h.created_at>=?2 AND h.created_at<?3 GROUP BY k.user_id`,
    net,
    start,
    end.toISOString(),
  );
  const costs = new Map(usage.map((r) => [r.user_id, r]));
  const rows = db.all<{ user_id: string; username: string; monthly_limit: number | null; models_json: string | null }>(
    `SELECT m.user_id,u.username,g.monthly_limit,g.models_json
    FROM network_members m JOIN users u ON u.user_id=m.user_id LEFT JOIN plan_employee_grants g
    ON g.user_id=m.user_id AND g.network_id=m.network_id WHERE m.network_id=?1 ORDER BY u.username`,
    net,
  );
  const people = rows.map((r) => {
    const cost = costs.get(r.user_id);
    costs.delete(r.user_id);
    return {
      user_id: r.user_id,
      username: r.username,
      limit: r.monthly_limit == null ? null : Number(r.monthly_limit),
      models: JSON.parse(r.models_json || "[]"),
      spent: Number(cost?.spent || 0),
      held: Number(cost?.held || 0),
    };
  });
  const cfg = upstreams(env);
  const prices = db.all<{ model_id: string; upstream_id: string }>(
    "SELECT model_id,upstream_id FROM plan_pricing WHERE enabled=1 ORDER BY model_id",
  );
  const providers = Object.entries(cfg)
    .filter(([, c]) => pinned(net, c))
    .map(([id, c]) => {
      const row = setting(net, id);
      return {
        id,
        enabled: active(row, c),
        configured: !!(row?.binding === pin(c) && row.sealed) || !!vaultGetMeta(net, c.vaultKey!),
        models: prices.filter((p) => p.upstream_id === id).map((p) => p.model_id),
      };
    });
  return {
    ok: true,
    network_id: net,
    month,
    people,
    devices: devices(net),
    providers,
    can_manage_providers: admin,
    models: prices.filter((p) => available(net, cfg[p.upstream_id], p.upstream_id)).map((p) => p.model_id),
    departed: Array.from(costs.values()).map((r) => ({
      user_id: r.user_id,
      spent: Number(r.spent),
      held: Number(r.held),
    })),
  };
}
