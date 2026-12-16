import { isHubAdmin } from "../agent-access.js";
import { getUserNetworkRole } from "../auth.js";
import { isHumanToken } from "../human-token.js";
import { canUseProject } from "../task-access.js";
import { memberGroup } from "../group-messages.js";
import { pushUserEventToNetwork } from "../push.js";
import { adminState, credential, publicState, readInstance, saveInstance } from "./config.js";
import { candidates } from "./candidates.js";
import { DecisionError, decide, safeText, scenes, type Scene } from "./engines.js";

export const decisionPluginPath = "/api/plugins/decisions";
function accessFor(userId: string, networkId: string) {
  const role = getUserNetworkRole(userId, networkId);
  if (isHubAdmin(userId) || role === "owner" || role === "admin") return "admin";
  return role === "member" ? "member" : null;
}

// Announce access on the authenticated user stream. Older Hubs and read-only
// users get no entry points. Config changes never grant management access.
export function decisionHandshake(networkId: string, userId: string) {
  try {
    const access = accessFor(userId, networkId);
    if (!access) return {};
    const instance = readInstance(networkId);
    const active = publicState(instance);
    return { decision_access: access, decision_revision: instance.revision, ...(active ? { decisions: active } : {}) };
  } catch { return {}; } // Optional extension must never break the user stream.
}

type Principal = { networkId: string; userId: string; tokenId: string | null };
type Dependencies = { send?: typeof fetch; online?: (alias: string, networkId?: string | null) => boolean };
const pending = new Map<string, Set<AbortController>>();
const budgets = new Map<string, { until: number; count: number }>();
function reserve(networkId: string) {
  const now = Date.now();
  let budget = budgets.get(networkId);
  if (!budget || budget.until <= now) {
    for (const [key, entry] of budgets) if (entry.until <= now) budgets.delete(key);
    budget = { until: now + 60_000, count: 0 };
    budgets.set(networkId, budget);
  }
  if (++budget.count > 30) throw new DecisionError("rate_limit", 429);
}

function checkAccess(p: Principal, body: Record<string, unknown>, scene: Scene) {
  const { networkId, userId } = p;
  const projectId = body.project_id;
  if (!accessFor(userId, networkId) ||
      !isHumanToken(p.tokenId) ||
      (scene === "assignment" && projectId != null && (typeof projectId !== "string" || !canUseProject({ userId }, networkId, projectId))) ||
      (scene === "group" && (typeof body.group_id !== "string" || !memberGroup(networkId, body.group_id, userId)))) {
    throw new DecisionError("permission_denied", 403);
  }
}

function excerpt(raw: unknown) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 1200) throw new DecisionError("invalid_input");
  const text = safeText(raw);
  if (!text) throw new DecisionError("sensitive_input");
  return text;
}

async function suggest(p: Principal, body: Record<string, unknown>, deps: Dependencies, signal: AbortSignal) {
  const { networkId, userId } = p;
  const scene = body.scene as Scene;
  if (!scenes.includes(scene)) throw new DecisionError("invalid_input");
  checkAccess(p, body, scene);
  const current = readInstance(networkId);
  const state = publicState(current);
  if (!state || !state.features[scene] || body.revision !== state.revision) throw new DecisionError("plugin_changed", 409);
  const remote = state.engine !== "local";
  if (remote && body.confirm_engine !== state.engine) throw new DecisionError("confirm_provider");
  const text = excerpt(body.text);
  const evidence = scene === "review" ? excerpt(body.evidence) : "";
  const selection = () => candidates(networkId, userId, scene, text, typeof body.exclude === "string" ? body.exclude : "", remote, deps.online);
  const options = selection();
  if (remote && (scene === "review" || options.length > 1)) reserve(networkId);
  const controller = new AbortController();
  const running = pending.get(networkId) ?? new Set<AbortController>();
  running.add(controller);
  pending.set(networkId, running);
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, 1500);
  try {
    const valid = () => {
      if (readInstance(networkId).revision !== state.revision) throw new DecisionError("plugin_changed", 409);
      checkAccess(p, body, scene);
    };
    if (signal.aborted) throw new DecisionError("timed_out", 504);
    const provider = { engine: state.engine, project: current.settings.project, credential: credential(networkId, current) };
    const advice = await decide(provider, { scene, text, evidence, options }, controller.signal, deps.send)
      .catch(error => {
        // A real fetch rejects on abort. Recheck revision and access on that
        // path too, so a deliberate switch-off is not reported as an outage.
        valid();
        throw error;
      });
    valid();
    if (controller.signal.aborted) throw new DecisionError("timed_out", 504);
    const chosen = advice.pick === undefined ? null : options[advice.pick];
    // Never render a stale grant, renamed alias or withdrawn skill.
    const candidate = chosen && selection().some(o => o.id === chosen.id && o.label === chosen.label && o.detail === chosen.detail) ? chosen : null;
    return { revision: state.revision, scene, candidate, verdict: advice.verdict, count: options.length };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
    running.delete(controller);
    if (!running.size) pending.delete(networkId);
  }
}

export async function handleDecisions(req: Request, p: Principal, deps: Dependencies = {}) {
  const { networkId, userId } = p;
  const reply = (payload: Record<string, unknown>, status = 200) =>
    Response.json({ ok: status === 200, network_id: networkId, ...payload }, { status, headers: { "Cache-Control": "no-store" } });
  try {
    if (!isHumanToken(p.tokenId)) throw new DecisionError("user_token_required", 403);
    const access = accessFor(userId, networkId);
    if (!access) throw new DecisionError("permission_denied", 403);
    const admin = access === "admin";
    if (req.method === "GET") {
      const instance = readInstance(networkId);
      return reply({ admin, active: publicState(instance), ...(admin ? { settings: adminState(instance) } : {}) });
    }
    if (req.method !== "PUT" && req.method !== "POST") throw new DecisionError("method_not_allowed", 405);
    if (req.method === "PUT" && !admin) throw new DecisionError("permission_denied", 403);
    const raw = await req.text();
    if (raw.length > 16384) throw new DecisionError("invalid_input", 413);
    let body;
    try { body = JSON.parse(raw); } catch { throw new DecisionError("invalid_input"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new DecisionError("invalid_input");
    if (req.method === "POST") return reply(await suggest(p, body, deps, req.signal));
    if (accessFor(userId, networkId) !== "admin" || !isHumanToken(p.tokenId)) throw new DecisionError("permission_denied", 403);
    const instance = saveInstance(networkId, body);
    for (const ctrl of pending.get(networkId) ?? []) ctrl.abort();
    const active = publicState(instance);
    pushUserEventToNetwork(networkId, { type: "decision_plugin_changed", network_id: networkId, decision_revision: instance.revision, decisions: active });
    return reply({ admin: true, active, settings: adminState(instance) });
  } catch (error) {
    if (error instanceof DecisionError) return reply({ error: error.code }, error.status);
    return reply({ error: "decisions_unavailable" }, 503);
  }
}
