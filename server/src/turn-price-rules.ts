// Network-owned estimates for a specific reporter and exact model ID. Model
// names alone don't identify a vendor, account, or negotiated rate.
import { db } from "./db.js";

export type UnitRates = { input: number; cache: number; output: number };
type Period = UnitRates & { start: number; end: number };
export interface TurnPriceRule {
  currency: "CNY" | "USD";
  billing_mode: "api" | "subscription" | "auto";
  base: UnitRates;
  periods: Period[];
}

db.exec(`CREATE TABLE IF NOT EXISTS turn_price_rules (
  network_id TEXT NOT NULL, node_id TEXT NOT NULL, model TEXT NOT NULL,
  rule_json TEXT, revision INTEGER NOT NULL, updated_by TEXT NOT NULL,
  PRIMARY KEY (network_id, node_id, model)
)`);

function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function rates(v: unknown): UnitRates | null {
  if (!object(v)) return null;
  const valid = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1e9;
  return valid(v.input) && valid(v.cache) && valid(v.output)
    ? { input: v.input, cache: v.cache, output: v.output } : null;
}

// The ledger records full UTC hours. Interpret rate windows in UTC+08:00,
// with inclusive start and exclusive end. No guesswork about sub-hour rates.
function covers(p: Period, hour: number) {
  return p.start < p.end ? hour >= p.start && hour < p.end : hour >= p.start || hour < p.end;
}

export function parseTurnPriceRule(v: unknown): TurnPriceRule | null {
  if (!object(v) || (v.currency !== "USD" && v.currency !== "CNY")
      || (v.billing_mode !== "api" && v.billing_mode !== "subscription" && v.billing_mode !== "auto")
      || !Array.isArray(v.periods) || v.periods.length > 12) return null;
  const base = rates(v.base);
  if (!base) return null;
  const periods: Period[] = [];
  for (const entry of v.periods) {
    const price = rates(entry);
    if (!price || !object(entry)) return null;
    const { start, end } = entry;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isInteger(start) || !Number.isInteger(end)
        || start < 0 || start > 23 || end < 0 || end > 24 || start === end || (start === 0 && end === 24)) return null;
    const period = { start, end, ...price };
    for (let i = 0; i < 24; i++) {
      if (covers(period, i) && periods.some(other => covers(other, i))) return null;
    }
    periods.push(period);
  }
  return { currency: v.currency, billing_mode: v.billing_mode, base, periods };
}

export function rateAt(rule: TurnPriceRule, utcHour: string): UnitRates {
  const hour = (Number(utcHour.slice(-2)) + 8) % 24;
  return rule.periods.find(p => covers(p, hour)) ?? rule.base;
}

export function getTurnPriceRule(net: string, node: string, model: string) {
  const row = db.get<{ revision: number | string; rule_json: string | null }>(
    "SELECT revision, rule_json FROM turn_price_rules WHERE network_id=?1 AND node_id=?2 AND model=?3",
    net, node, model,
  );
  return { revision: Number(row?.revision ?? 0), rule: row?.rule_json ? parseTurnPriceRule(JSON.parse(row.rule_json)) : null };
}

/** The caller enforces human, role, network, and model visibility checks. */
export async function handleTurnPriceRule(req: Request, net: string, user: string, hidden?: ReadonlySet<string> | null) {
  const respond = (data: object, status = 200) => Response.json(data, {
    status, headers: { "Cache-Control": "private, no-store" },
  });
  const error = (reason: string, status = 400) => respond({ ok: false, error: reason }, status);
  const q = new URL(req.url).searchParams;
  const node = q.get("node_id")?.trim(), model = q.get("model")?.trim();
  const invalid = (v: string) => /[\x00-\x1f\x7f]/.test(v);
  const selectable = (v: string | undefined): v is string =>
    !!v && v.length <= 100 && v.toLowerCase() !== "unknown" && !invalid(v);
  if (!node || node.length > 200 || invalid(node)) return error("invalid_price_scope");
  if (hidden?.has(node) || !db.get("SELECT 1 AS ok FROM nodes WHERE network_id=?1 AND node_id=?2", net, node)) {
    return error("node_not_found", 404);
  }
  if (req.method === "GET" && q.get("models") === "1" && !q.has("model")) {
    // One node only. Include active overrides even when the selected window is empty.
    const configured = db.all<{ model: string }>(
      "SELECT model FROM turn_price_rules WHERE network_id=?1 AND node_id=?2 AND rule_json IS NOT NULL ORDER BY model",
      net, node,
    ).map(r => r.model).filter(selectable);
    const seen = db.all<{ model: string }>(
      `SELECT model FROM node_token_usage WHERE network_id=?1 AND node_id=?2
       GROUP BY model ORDER BY MAX(hour) DESC, model LIMIT 200`, net, node,
    ).map(r => r.model).filter(selectable);
    return respond({ ok: true, configured, models: [...new Set([...configured, ...seen])] });
  }
  if (!selectable(model)) return error("invalid_price_scope");
  if (req.method === "GET") return respond({ ok: true, ...getTurnPriceRule(net, node, model) });
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return error("json_required", 415);
  if (Number(req.headers.get("content-length")) > 8192) return error("body_too_large", 413);
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > 8192) return error("body_too_large", 413);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { return error("invalid_request"); }
  if (!object(body) || Object.keys(body).some(k => k !== "revision" && k !== "rule")) return error("invalid_request");
  const revision = body.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return error("invalid_revision");
  const rule = body.rule === null ? null : parseTurnPriceRule(body.rule);
  if (!rule && (body.rule !== null || !revision)) return error("invalid_price_rule");
  // Disabling keeps the revision so a stale editor cannot restore an old price.
  const args = [net, node, model, rule ? JSON.stringify(rule) : null, user];
  const change = revision === 0
    ? db.run(`INSERT INTO turn_price_rules(network_id,node_id,model,rule_json,updated_by,revision)
        VALUES (?1,?2,?3,?4,?5,1) ON CONFLICT(network_id,node_id,model) DO NOTHING`, args)
    : db.run(`UPDATE turn_price_rules SET rule_json=?4, updated_by=?5, revision=revision+1
        WHERE network_id=?1 AND node_id=?2 AND model=?3 AND revision=?6`, [...args, revision]);
  if (change.changes !== 1) return error("price_revision_changed", 409);
  return respond({ ok: true, rule, revision: revision + 1 });
}
