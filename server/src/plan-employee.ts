import {upstreams,devices,available} from "./plan-management.js";
// Employee allowances are sublimits of the network wallet. A lease is valid
// only while its named, non-delegated node is still owned by that employee.
import { randomBytes, randomUUID } from "node:crypto";
import { db } from "./db.js";
import { getUserNetworkRole, resolveToken } from "./auth.js";
import { isAgentRestricted } from "./agent-access.js";
import { isValidHubProviderModelId } from "./hub-provider-ledger.js";
import { checkNetworkNotFrozen } from "./tenant-quotas.js";
import { hashPlanSecret, assertPlanTxSupported } from "./plan-tokens.js";
import { holdCredits, type HoldCreditsInput, type HoldCreditsResult } from "./plan-ledger.js";

const json = (body: object, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
const deny = (error: string, status = 403) => json({ ok: false, error }, status);
type Grant = { monthly_limit: number; models_json: string };
type Auth = NonNullable<ReturnType<typeof resolveToken>>;

export function isModelAllowedByTier(allowedModelsJson: string | null | undefined, modelId: string): boolean {
  if (!allowedModelsJson) return false;
  try {
    const list = JSON.parse(allowedModelsJson);
    if (!Array.isArray(list)) return false;
    return list.includes("*") || list.includes(modelId);
  } catch {
    return false;
  }
}

function eligible(net: string, uid: string) {
  const role = getUserNetworkRole(uid, net);
  return (
    role &&
    role !== "viewer" &&
    !isAgentRestricted(uid, net) &&
    checkNetworkNotFrozen(db, net).ok &&
    !!db.get("SELECT 1 FROM users WHERE user_id=?1 AND status='active'", uid)
  );
}

function grant(net: string, uid: string, lock = false) {
  return db.get<Grant>(
    "SELECT monthly_limit,models_json FROM plan_employee_grants WHERE network_id=?1 AND user_id=?2" +
      (lock && db.dialect === "postgres" ? " FOR UPDATE" : ""),
    net,
    uid,
  );
}

// Keep the key row for historical attribution across renewals and revocations.
// Charge in the month of reservation even if settlement crosses midnight.
function summary(net: string, uid: string, g: Grant, now: number) {
  const month = new Date(now).toISOString().slice(0, 7);
  const start = month + "-01T00:00:00.000Z";
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  const totals = db.get<{ held: number; spent: number }>(
    `SELECT
    SUM(CASE WHEN h.status='held' THEN h.held_paid_micro_usd+h.held_promo_micro_usd ELSE 0 END) AS held,
    SUM(CASE WHEN h.status='settled' THEN -l.delta_paid_micro_usd-l.delta_promo_micro_usd ELSE 0 END) AS spent
    FROM plan_employee_keys k JOIN plan_holds h ON h.token_id=k.token_id
    LEFT JOIN plan_ledger l ON l.idempotency_key='usage:'||h.request_id AND l.account_id=h.account_id
    WHERE k.network_id=?1 AND k.user_id=?2 AND h.created_at>=?3 AND h.created_at<?4`,
    net,
    uid,
    start,
    end.toISOString(),
  );
  const held = Number(totals?.held ?? 0),
    spent = Number(totals?.spent ?? 0),
    limit = Number(g.monthly_limit);
  return {
    month,
    network_id: net,
    user_id: uid,
    models: JSON.parse(g.models_json) as string[],
    monthly_limit_micro_usd: limit,
    held_micro_usd: held,
    spent_micro_usd: spent,
    remaining_micro_usd: Math.max(0, limit - spent - held),
  };
}

// Approval snapshots active node credentials. A newly issued credential for the
// same node id does not inherit approval (including after deletion/recreation).
const activeBindings = `SELECT t.token_id FROM api_tokens t JOIN nodes n ON n.node_id=t.bound_node_id
    AND n.network_id=t.network_id AND n.owner_user_id=t.user_id WHERE t.network_id=?1
    AND t.user_id=?2 AND n.node_id=?3 AND t.scope='network' AND t.name LIKE 'node:%'
    AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>datetime('now'))
    AND COALESCE(t.role,'')!='node_child' AND COALESCE(t.delegated_from_node_id,'')=''
    AND COALESCE(n.lifecycle_state,'active')='active'`;

function bound(parent: string, net: string, uid: string, node: string) {
  return (
    eligible(net, uid) &&
    db.get(
      `${activeBindings} AND t.token_id=?4 AND EXISTS (SELECT 1 FROM plan_employee_nodes
         WHERE network_id=?1 AND user_id=?2 AND node_id=?3 AND parent_id=?4)`,
      net,
      uid,
      node,
      parent,
    )
  );
}

export function employeeLease(auth: Auth) {
  const {
    networkId: net,
    tokenId: parent,
    boundNodeId: node,
    user: { user_id: uid },
  } = auth;
  if (!net || !parent || !node || auth.isNodeChild) return deny("bound_node_required");
  assertPlanTxSupported(db);
  return db.transaction(() => {
    const g = grant(net, uid, true);
    if (!g || !bound(parent, net, uid, node)) return deny("employee_access_denied");
    if (!db.get("SELECT 1 FROM plan_accounts WHERE network_id=?1 AND status='active'", net))
      return deny("account_inactive");
    const token = "anet_plan_" + randomBytes(4).toString("hex") + "_" + randomBytes(16).toString("hex");
    const expires = Date.now() + 3600000;
    const saved = db.run(
      `INSERT INTO plan_employee_keys(token_id,network_id,user_id,node_id,parent_id,token_hash,expires_at)
      VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(parent_id) DO UPDATE SET
      token_hash=excluded.token_hash,expires_at=excluded.expires_at
      WHERE plan_employee_keys.network_id=excluded.network_id AND plan_employee_keys.user_id=excluded.user_id
      AND plan_employee_keys.node_id=excluded.node_id`,
      ["pe_" + randomUUID(), net, uid, node, parent, hashPlanSecret(token), expires],
    );
    if (!saved.changes) return deny("employee_access_denied");
    return json({ ok: true, token, expires_at: expires, models: JSON.parse(g.models_json) });
  });
}

function manages(auth: Auth, net: string) {
  const role = getUserNetworkRole(auth.user.user_id, net);
  return auth.user.role === "admin" || role === "admin" || role === "owner";
}

export function employeeNodePolicy(auth: Auth, net: string, method: string, uid: string | null, node: string | null) {
  if (!manages(auth, net)) return deny("employee_access_denied");
  if (!uid || !node || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(node)) return deny("invalid_employee_node", 400);
  if (method !== "PUT" && method !== "DELETE") return deny("method_not_allowed", 405);
  assertPlanTxSupported(db);
  return db.transaction(() => {
    if (!grant(net, uid, true)) return deny("employee_not_enrolled", 404);
    if (method === "PUT") {
      if (!eligible(net, uid)) return deny("employee_ineligible");
      const bindings = db.all<{ token_id: string }>(activeBindings, net, uid, node);
      if (!bindings.length) return deny("employee_node_not_found", 404);
      for (const binding of bindings)
        db.run(
          "INSERT INTO plan_employee_nodes(network_id,user_id,node_id,parent_id) VALUES (?1,?2,?3,?4) ON CONFLICT DO NOTHING",
          [net, uid, node, binding.token_id],
        );
    } else {
      db.run("DELETE FROM plan_employee_nodes WHERE network_id=?1 AND user_id=?2 AND node_id=?3", [net, uid, node]);
      db.run("UPDATE plan_employee_keys SET token_hash=NULL WHERE network_id=?1 AND user_id=?2 AND node_id=?3", [
        net,
        uid,
        node,
      ]);
    }
    db.run(
      `INSERT INTO audit_log(user_id,action,target_type,target_id,network_id,detail)
      VALUES (?1,?2,'plan_employee_node',?3,?4,?5)`,
      [
        auth.user.user_id,
        method === "PUT" ? "plan_node_allow" : "plan_node_revoke",
        node,
        net,
        JSON.stringify({ user_id: uid }),
      ],
    );
    return json({ ok: true });
  });
}

export function employeePolicy(auth: Auth, net: string, method: string, uid: string, data: Record<string, unknown>, env=process.env) {
  const actor = auth.user.user_id;
  if (!manages(auth, net) && (uid !== actor || method !== "GET" || !eligible(net, actor)))
    return deny("employee_access_denied");
  if (method === "GET") {
    const g = grant(net, uid);
    if (!g) return deny("employee_not_enrolled", 404);
    const info = summary(net, uid, g, Date.now());
    const tier = db.get<{ allowed_models_json: string }>(
      `SELECT t.allowed_models_json FROM plan_accounts a
      JOIN plan_tiers t ON t.tier_id=a.tier_id WHERE a.network_id=?1 AND a.status='active'`,
      net,
    );
    const cfg=upstreams(env);
    const usable=db.all<{model_id:string;protocol:string;upstream_id:string}>(
      "SELECT model_id,protocol,upstream_id FROM plan_pricing WHERE enabled=1"
    ).filter(p=> info.models.includes(p.model_id) && isModelAllowedByTier(tier?.allowed_models_json,p.model_id)
      && available(net,cfg[p.upstream_id],p.upstream_id));
    const available_models=info.models.filter(m=>usable.some(p=>p.model_id===m));
    const anthropic_models=available_models.filter(m=>usable.some(p=>p.model_id===m && p.protocol==="anthropic-messages"));
    const approved_devices=devices(net,uid).map(({node_id,name})=>({node_id,name}));
    const approved_node_ids=approved_devices.map(d=>d.node_id).sort();
    return json({ok:true,...info,anthropic_models,available_models,approved_devices,approved_node_ids});
  }
  if (method !== "PUT" && method !== "DELETE") return deny("method_not_allowed", 405);
  const limit = data.monthly_limit_micro_usd,
    models = data.models;
  if (method === "PUT") {
    if (!eligible(net, uid)) return deny("employee_ineligible");
    if (
      typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit < 0 ||
      !Array.isArray(models) ||
      !models.length ||
      models.length > 64 ||
      !models.every(
        (m) => isValidHubProviderModelId(m) && db.get("SELECT 1 FROM plan_pricing WHERE model_id=?1 AND enabled=1", m),
      )
    )
      return deny("invalid_employee_policy", 400);
  }
  assertPlanTxSupported(db);
  return db.transaction(() => {
    if (method === "DELETE") {
      db.run("DELETE FROM plan_employee_grants WHERE network_id=?1 AND user_id=?2", [net, uid]);
      db.run("DELETE FROM plan_employee_nodes WHERE network_id=?1 AND user_id=?2", [net, uid]);
      db.run("UPDATE plan_employee_keys SET token_hash=NULL WHERE network_id=?1 AND user_id=?2", [net, uid]);
    } else {
      db.run(
        `INSERT INTO plan_employee_grants(network_id,user_id,monthly_limit,models_json) VALUES (?1,?2,?3,?4)
        ON CONFLICT(network_id,user_id) DO UPDATE SET monthly_limit=excluded.monthly_limit,models_json=excluded.models_json`,
        [net, uid, limit, JSON.stringify(models)],
      );
    }
    db.run(
      `INSERT INTO audit_log(user_id,action,target_type,target_id,network_id,detail)
      VALUES (?1,?2,'plan_employee',?3,?4,?5)`,
      [
        actor,
        method === "DELETE" ? "plan_employee_revoke" : "plan_employee_set",
        uid,
        net,
        method === "DELETE" ? "{}" : JSON.stringify({ monthly_limit_micro_usd: limit }),
      ],
    );
    return json({ ok: true });
  });
}

export function verifyEmployeeLease(raw: string, now: number, lock = false) {
  if (!/^anet_plan_[a-f0-9]{8}_[a-f0-9]{32}$/.test(raw)) return null;
  const row = db.get<{
    account_id: string;
    network_id: string;
    user_id: string;
    node_id: string;
    token_id: string;
    parent_id: string;
  }>(
    `SELECT k.*,a.account_id FROM plan_employee_keys k JOIN plan_accounts a ON a.network_id=k.network_id
     WHERE k.token_hash=?1 AND k.expires_at>?2`,
    hashPlanSecret(raw),
    now,
  );
  if (!row) return null;
  const g = grant(row.network_id, row.user_id, lock);
  if (!g || !bound(row.parent_id, row.network_id, row.user_id, row.node_id)) return null;
  return { account_id: row.account_id, token_id: row.token_id, ...summary(row.network_id, row.user_id, g, now) };
}

export function reserveEmployee(
  raw: string,
  input: HoldCreditsInput,
): HoldCreditsResult | { ok: false; error: "employee_limit" | "employee_access_denied" } {
  assertPlanTxSupported(db);
  return db.transaction(() => {
    const lease = verifyEmployeeLease(raw, Date.now(), true);
    if (
      !lease ||
      lease.account_id !== input.accountId ||
      lease.token_id !== input.tokenId ||
      !lease.models.includes(input.modelId)
    )
      return { ok: false, error: "employee_access_denied" } as const;
    if (lease.remaining_micro_usd < input.holdMicroUsd) return { ok: false, error: "employee_limit" } as const;
    return holdCredits(input);
  });
}
