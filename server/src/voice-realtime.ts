// #6564 (parent #6560) — Low-latency streaming voice phone responder (/api/voice/realtime)
// + dual-gated oral confirmation background task dispatch.
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { canMessageAgent, isAgentRestricted, isHubAdmin } from "./agent-access.js";
import { getUserNetworkRole } from "./auth.js";
import { db, logAudit } from "./db.js";
import { neverConsumeGate, neverConsumedExpiryCounters, persistentNeverConsumedExpiries } from "./expiry-counters.js";
import { createPinnedProbeLookup } from "./hub-provider-config.js";
import { getHubProviderEndpointsMap, isValidHubProviderModelId } from "./hub-provider-ledger.js";
import { assertNodeActive } from "./lifecycle-guard.js";
import { assertNodeHealthy } from "./node-health-guard.js";
import { assertSecureTlsEnv, isForbiddenIp, rejectIfSecretLeaked, validateHubProviderProbeBaseUrl } from "./probe-validate.js";
import { pushEvent, pushNetworkObserverEvent } from "./push.js";
import { sessionTaskPreview } from "./shared/task-content-limit.js";
import { stampTaskAuthOrigin } from "./task-auth-origin.js";
import { idempotentTaskId, idempotentTaskMatches, type StoredIdempotentTask } from "./task-idempotency.js";
import { vaultGet, vaultGetMeta } from "./vault.js";
import { readSpeechInput, SpeechError } from "./voice-upstream.js";

export const voiceRealtimePath = "/api/voice/realtime";

export interface VoiceRealtimeCaller {
  userId: string; username: string; tokenId: string; isAdmin?: boolean; defaultNetworkId?: string | null;
}
export interface VoiceRealtimeModelChoice {
  providerId: string; label: string; model: string; baseUrl: string; secretKeyRef: string; priority: number;
}
export interface RealtimeStreamResponse {
  status: number; contentType: string; stream: AsyncIterable<Buffer>;
}
export type RealtimeStreamPost = (
  url: URL, headers: Record<string, string>, body: Buffer, signal: AbortSignal,
) => Promise<RealtimeStreamResponse>;
export interface VoiceRealtimeOptions {
  streamPost?: RealtimeStreamPost; notify?: typeof pushEvent; notifyObserver?: typeof pushNetworkObserverEvent;
}
interface ResolvedTarget {
  networkId: string; alias: string; nodeId: string; displayName: string | null; description: string | null;
  team: string | null; runtime: string | null; model: string | null; status: string; currentTask: string | null;
  ownerUserId: string | null;
}

const EXCLUDED_MODEL_RE = /(?:^|[-_/:])(reasoner|thinking|r1|o1|o3|o4|qwq|tts|asr|whisper|embedding|rerank|image|video|audio|speech|flux|dall-e|sora)(?:$|[-_/:.0-9])/i;
const SECRET_LIKE_MODEL_RE = /^(sk-|utok_|ntok_|gh[pousr]_|bearer)/i;
const SAFE_ID_RE = /^[\w.:-]{1,128}$/;
const SAFE_CLIENT_REQ_RE = /^(?:dreq_[a-f0-9]{32}|[\w.:-]{8,80})$/;
const REDACT_SECRET_RE = /(?:Bearer\s+[A-Za-z0-9._~+/-]{8,}|(?:sk|utok|ntok|gh[pousr]|xox[baprs])[-_][A-Za-z0-9._-]{8,}|-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----)/gi;
const NEGATION_OR_QUESTION_RE = /(?:先别|别发|别切|别执行|别派|别动|别办|别改|别合并|不要|不用|不必|先不|暂不|暂时不|先等等|先等一下|等一下|等等再|稍等|先暂停|取消|算了|停一下|停止|别急|先看看|先查|先确认一下|还没确认|不行|不可以|不同意|驳回|否决|能不能|要不要|行不行|可不可以|是否)|\b(?:don'?t|do\s+not|cancel|stop|wait|hold\s+on|not\s+yet|no\s+thanks|never\s+mind|abort|reject)\b|(?:吗|么|[?？])\s*$/i;
const EXPLICIT_CONFIRM_RE = /(?:^|[\s，,。！!、；;])(?:确认|可以|好的|好吧|行|没问题|同意|批准|拍板|通过|准了|就这么办|就按这个办|按这个办|按你说的办|去办吧|去办|执行吧|去执行|马上执行|立刻执行|开始执行|发吧|发送吧|派吧|派单吧|切吧|切换吧|合吧|合并吧|提吧|提交吧|改吧|干吧|动手吧|上吧|安排吧|安排执行|落单)|\b(?:confirm(?:ed)?|approve(?:d)?|go\s+ahead|proceed|do\s+it|execute|ship\s+it|dispatch)\b/i;

const CONFIRM_TOOL = {
  type: "function",
  function: {
    name: "confirm_and_dispatch",
    description: "仅当用户在当前这句中明确口头确认授权执行后台任务时调用，向目标节点投递精确后台执行单。",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "给目标节点执行的精准后台任务描述（不含多余客套，≤500字）" },
        summary: { type: "string", description: "简短一句话摘要（≤60字）" },
      },
      required: ["task"],
    },
  },
};

const jsonErr = (error: string, status = 400) =>
  Response.json({ ok: false, error }, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache" } });
const sseFrame = (event: string, data: Record<string, unknown>) =>
  new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function sanitizeSnippet(raw: string | null | undefined, maxLen: number): string {
  if (!raw) return "";
  const cleaned = raw.replace(REDACT_SECRET_RE, "[REDACTED]").replace(/```[\s\S]*?```/g, " [代码片段] ")
    .replace(/\/api\/files\/[A-Za-z0-9._-]+/g, "[附件]").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export function cleanSpokenText(raw: string): string {
  return raw.replace(/<DISPATCH_CONFIRMED>[\s\S]*?(?:<\/DISPATCH_CONFIRMED>|$)/gi, "")
    .replace(/```[\s\S]*?```/g, "").replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\/api\/files\/[A-Za-z0-9._-]+/g, "").replace(/[*#_~>]+/g, "")
    .replace(/^\s*[-•·]\s+/gm, "").replace(/\s+/g, " ").trim();
}

export function isExplicitVoiceConfirmation(text: string): boolean {
  const normalized = text.trim();
  return Boolean(normalized) && !NEGATION_OR_QUESTION_RE.test(normalized) && EXPLICIT_CONFIRM_RE.test(normalized);
}

function modelPriority(modelId: string): number {
  const lower = modelId.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (base === "qwen-plus") return 0;
  if (base.startsWith("qwen-plus-")) return 1;
  if (base === "deepseek-chat") return 2;
  if (base.startsWith("deepseek-chat-")) return 3;
  if (base === "qwen-max") return 4;
  if (base.startsWith("qwen-max-")) return 5;
  return /(?:^|[-_])(turbo|flash|mini|lite)(?:$|[-_0-9])/.test(base) ? 10 : 20;
}

export function selectVoiceRealtimeModel(networkId: string): VoiceRealtimeModelChoice | null {
  const rows = db.all<{ provider_id: string; config_json: string; secret_key_ref: string }>(
    "SELECT provider_id, config_json, secret_key_ref FROM hub_provider_configs WHERE network_id=?1 ORDER BY provider_id",
    networkId,
  );
  let best: VoiceRealtimeModelChoice | null = null;
  for (const row of rows) {
    try {
      const cfg = JSON.parse(row.config_json);
      if (!cfg?.enabled || cfg.id !== row.provider_id || !Array.isArray(cfg.models)) continue;
      const rawBase = getHubProviderEndpointsMap(cfg)["openai-chat-completions"];
      if (!rawBase || !vaultGetMeta(networkId, row.secret_key_ref)) continue;
      const baseUrl = validateHubProviderProbeBaseUrl(rawBase).href.replace(/\/+$/, "");
      const label = typeof cfg.label === "string" && cfg.label.trim() ? cfg.label.trim() : row.provider_id;
      for (const m of cfg.models) {
        if (!isValidHubProviderModelId(m) || SECRET_LIKE_MODEL_RE.test(m) || EXCLUDED_MODEL_RE.test(m)) continue;
        const priority = modelPriority(m);
        if (!best || priority < best.priority ||
            (priority === best.priority && (row.provider_id < best.providerId || (row.provider_id === best.providerId && m < best.model)))) {
          best = { providerId: row.provider_id, label, model: m, baseUrl, secretKeyRef: row.secret_key_ref, priority };
        }
      }
    } catch { /* ignore unusable provider rows */ }
  }
  return best;
}

export function getVoiceRealtimeConfig(networkId: string): { voice_realtime_v1: boolean; realtime_model?: string; realtime_provider?: string } {
  const picked = selectVoiceRealtimeModel(networkId);
  return picked ? { voice_realtime_v1: true, realtime_model: picked.model, realtime_provider: picked.label } : { voice_realtime_v1: false };
}

function resolveTarget(caller: VoiceRealtimeCaller, networkId: string, alias: string, nodeId: string): ResolvedTarget {
  const role = getUserNetworkRole(caller.userId, networkId);
  if (!caller.isAdmin && !isHubAdmin(caller.userId) && role !== "owner" && role !== "admin" && role !== "member") {
    throw new SpeechError("permission_denied", 403);
  }
  const session = db.get<{ node_id: string | null; alias: string; status: string | null; task: string | null }>(
    "SELECT node_id, alias, status, task FROM sessions WHERE network_id=?1 AND alias=?2", networkId, alias,
  );
  const nodes = db.all<{
    node_id: string; alias: string | null; display_name: string | null; description: string | null;
    team: string | null; runtime: string | null; model: string | null; owner_user_id: string | null; lifecycle_state: string | null;
  }>(
    "SELECT node_id, alias, display_name, description, team, runtime, model, owner_user_id, lifecycle_state " +
    "FROM nodes WHERE network_id=?1 AND (node_id=?2 OR alias=?3)",
    networkId, nodeId, alias,
  );
  if (nodes.filter(r => r.alias === alias && r.lifecycle_state !== "deleted").length > 1) {
    throw new SpeechError("ambiguous_target", 409);
  }
  const exact = nodes.find(r => r.node_id === nodeId && r.lifecycle_state !== "deleted") ?? null;
  if (!session && !exact) throw new SpeechError("alias_not_found", 404);
  if (session && session.node_id && session.node_id !== nodeId) throw new SpeechError("voice_target_changed", 409);
  if (session && !session.node_id && !exact) throw new SpeechError("voice_target_changed", 409);
  if ((!session && (!exact || exact.alias !== alias)) || (exact && exact.alias && exact.alias !== alias)) {
    throw new SpeechError("voice_target_changed", 409);
  }
  if (!caller.isAdmin && !isHubAdmin(caller.userId) && isAgentRestricted(caller.userId, networkId) &&
      !canMessageAgent(caller.userId, networkId, { alias, nodeId })) {
    throw new SpeechError("agent_not_granted", 403);
  }
  return {
    networkId, alias, nodeId,
    displayName: exact?.display_name ?? null, description: exact?.description ?? null,
    team: exact?.team ?? null, runtime: exact?.runtime ?? null, model: exact?.model ?? null,
    status: session?.status ?? "offline", currentTask: session?.task ?? null, ownerUserId: exact?.owner_user_id ?? null,
  };
}

export function buildVoiceRealtimeSnapshot(networkId: string, username: string, target: ResolvedTarget): string {
  const inflight = db.all<{ from_name: string; priority: string; status: string; content: string }>(
    "SELECT from_name, priority, status, content FROM tasks " +
    "WHERE to_name=?1 AND network_id=?2 AND status IN ('running','acked','delivered','created') ORDER BY created_at DESC LIMIT 5",
    target.alias, networkId,
  );
  const inbound = db.all<{ from_name: string; to_name: string; status: string; content: string; result: string | null; created_at: string }>(
    "SELECT from_name, to_name, status, content, result, created_at FROM tasks " +
    "WHERE to_name=?1 AND from_name=?2 AND network_id=?3 ORDER BY created_at DESC LIMIT 12",
    target.alias, username, networkId,
  );
  const outbound = db.all<{ from_name: string; to_name: string; status: string; content: string; result: string | null; created_at: string }>(
    "SELECT from_name, to_name, status, content, result, created_at FROM tasks " +
    "WHERE from_name=?1 AND to_name=?2 AND network_id=?3 ORDER BY created_at DESC LIMIT 6",
    target.alias, username, networkId,
  );
  const recent = [...inbound, ...outbound].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 12).reverse();
  const doingReqs = db.all<{ title: string; priority: string; assignee: string | null }>(
    "SELECT title, priority, assignee FROM requirements WHERE network_id=?1 AND column_name='doing' AND COALESCE(archived,0)=0 " +
    "ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 WHEN 'low' THEN 2 ELSE 3 END, updated_at DESC LIMIT 10",
    networkId,
  );

  const lines = [
    `[节点身份] 名称=${target.alias}${target.displayName ? `(${target.displayName})` : ""} 状态=${target.status}` +
      `${target.team ? ` 团队=${target.team}` : ""}${target.model ? ` 模型=${target.model}` : ""}`,
  ];
  if (target.description) lines.push(`[岗位职责] ${sanitizeSnippet(target.description, 220)}`);
  if (target.currentTask) lines.push(`[当前正在处理] ${sanitizeSnippet(target.currentTask, 180)}`);
  if (inflight.length) {
    lines.push("[在途任务]", ...inflight.map(t => `- (${t.status}/${t.priority}) 来自${t.from_name}: ${sanitizeSnippet(t.content, 120)}`));
  }
  if (recent.length) {
    lines.push(`[与${username}最近${recent.length}条往来]`, ...recent.map(r =>
      `- ${r.from_name}→${r.to_name}: ${sanitizeSnippet(r.content, 140)}${r.result ? ` => 回复: ${sanitizeSnippet(r.result, 180)}` : ` (状态:${r.status})`}`,
    ));
  }
  if (doingReqs.length) {
    lines.push("[网络高优在制需求]", ...doingReqs.map(q =>
      `- [${q.priority}] ${sanitizeSnippet(q.title, 90)}${q.assignee ? ` (${q.assignee})` : ""}`,
    ));
  }
  return lines.join("\n");
}

function buildSystemPrompt(username: string, target: ResolvedTarget, snapshot: string): string {
  return [
    `你正在以「${target.alias}」的身份与用户「${username}」实时通电话。`,
    "硬性口语规则：",
    "1. 每次只回复 1 到 3 句极简自然中文口语，总长度不超过 120 字，像真人接电话一样直接回答。",
    "2. 严禁任何 Markdown、代码块、列表符号、路径链接或长篇铺垫。",
    "3. 严格依据下方实时现场快照回答「正在做什么、刚聊到哪、需求卡进度」，不得编造事实。",
    "4. 授权门禁：在用户没有明确口头说「确认/可以/去办吧/执行吧/发吧/切吧」等授权词前，只做口语汇报与方案复述请示确认，严禁调用 confirm_and_dispatch 工具，也严禁输出 <DISPATCH_CONFIRMED> 标签。",
    "5. 仅当用户本句明确口头确认授权执行具体操作时，先用一句口语确认（如「好的，马上安排后台执行。」），同时调用 confirm_and_dispatch 工具提交精确的后台任务内容。",
    "", "--- 实时现场快照 ---", snapshot,
  ].join("\n");
}

export function extractSpokenSentences(buffer: string, emittedCount: number, flush: boolean): { sentences: string[]; remainder: string } {
  const sentences: string[] = [];
  let work = buffer;
  const tagStart = work.indexOf("<DISPATCH_CONFIRMED");
  if (!flush && tagStart >= 0) {
    const closeIdx = work.indexOf("</DISPATCH_CONFIRMED>", tagStart);
    if (closeIdx < 0) {
      const res = extractSpokenSentences(work.slice(0, tagStart), emittedCount, false);
      return { sentences: res.sentences, remainder: res.remainder + work.slice(tagStart) };
    }
    work = work.slice(0, tagStart) + work.slice(closeIdx + "</DISPATCH_CONFIRMED>".length);
  } else if (!flush) {
    const lt = work.lastIndexOf("<");
    if (lt >= 0 && "<DISPATCH_CONFIRMED>".startsWith(work.slice(lt))) {
      const res = extractSpokenSentences(work.slice(0, lt), emittedCount, false);
      return { sentences: res.sentences, remainder: res.remainder + work.slice(lt) };
    }
  }
  let count = emittedCount;
  const boundaryRe = /[。！？!?；\n]/;
  for (;;) {
    const m = boundaryRe.exec(work);
    if (!m) break;
    const end = m.index + 1;
    const cleaned = cleanSpokenText(work.slice(0, end));
    if (cleaned.length < (count === 0 ? 6 : 2) && !flush) {
      const next = boundaryRe.exec(work.slice(end));
      if (!next) break;
      const merged = cleanSpokenText(work.slice(0, end + next.index + 1));
      work = work.slice(end + next.index + 1);
      if (merged) { sentences.push(merged); count++; }
      continue;
    }
    work = work.slice(end);
    if (cleaned) { sentences.push(cleaned); count++; }
  }
  if (flush) {
    const tail = cleanSpokenText(work);
    if (tail) sentences.push(tail);
    work = "";
  }
  return { sentences, remainder: work };
}

function parseDispatchTag(fullText: string): { task: string; summary?: string } | null {
  const m = fullText.match(/<DISPATCH_CONFIRMED>([\s\S]*?)<\/DISPATCH_CONFIRMED>/i);
  const inner = m?.[1]?.trim();
  if (!inner) return null;
  try {
    const parsed = JSON.parse(inner);
    if (typeof parsed?.task === "string" && parsed.task.trim()) {
      return { task: parsed.task.trim(), summary: typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : undefined };
    }
  } catch { return { task: inner }; }
  return null;
}

const defaultStreamPost: RealtimeStreamPost = async (url, headers, body, signal) => {
  assertSecureTlsEnv();
  validateHubProviderProbeBaseUrl(url.href);
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(x => isForbiddenIp(x.address))) throw new SpeechError("provider_unavailable", 503);
  const addr = addresses.find(x => x.family === 4) ?? addresses[0];
  if (addr.family !== 4 && addr.family !== 6) throw new SpeechError("provider_unavailable", 503);
  signal.throwIfAborted();
  return new Promise<RealtimeStreamResponse>((resolve, reject) => {
    const upstream = request(url, {
      method: "POST", agent: false, signal, servername: url.hostname, rejectUnauthorized: true, minVersion: "TLSv1.2",
      lookup: createPinnedProbeLookup(url.hostname, { address: addr.address, family: addr.family as 4 | 6 }),
      headers: { ...headers, "Content-Length": String(body.length) },
    }, res => {
      const status = res.statusCode ?? 0;
      const contentType = String(res.headers["content-type"] ?? "");
      if (status !== 200) { res.destroy(); resolve({ status, contentType, stream: (async function* () {})() }); return; }
      const onAbort = () => res.destroy();
      signal.addEventListener("abort", onAbort, { once: true });
      res.on("close", () => signal.removeEventListener("abort", onAbort));
      resolve({ status, contentType, stream: res as AsyncIterable<Buffer> });
    });
    upstream.on("error", reject);
    upstream.end(body);
  });
};

function dispatchConfirmedTask(
  caller: VoiceRealtimeCaller, target: ResolvedTarget, taskContent: string, summary: string | undefined,
  clientRequestId: string | null, notify: typeof pushEvent, notifyObserver: typeof pushNetworkObserverEvent,
) {
  const cleanTask = taskContent.trim().slice(0, 4000);
  if (!cleanTask) return { ok: false as const, error: "empty_task" };
  if (!assertNodeActive(target.alias, target.networkId).ok) return { ok: false as const, error: "node_inactive" };
  if (!assertNodeHealthy(target.alias, target.networkId, { force: false, forceAllowed: true }).ok) return { ok: false as const, error: "node_unhealthy" };
  if (!neverConsumeGate({
    alias: target.alias, counters: neverConsumedExpiryCounters(), force: false, forceAllowed: true,
    persistent: persistentNeverConsumedExpiries(db, target.alias, target.networkId),
  }).ok) return { ok: false as const, error: "node_queue_blocked" };

  const senderIsNodeOwner = Boolean(caller.userId && target.ownerUserId && caller.userId === target.ownerUserId);
  const rawMeta: Record<string, unknown> = {
    source: "voice-realtime", voice_target_id: target.nodeId,
    ...(clientRequestId ? { client_request_id: clientRequestId } : {}),
  };
  const metaJson = JSON.stringify(stampTaskAuthOrigin(rawMeta, "user", { senderIsNodeOwner }));
  const priority = "high";
  const taskId = clientRequestId ? idempotentTaskId(target.networkId, caller.username, clientRequestId) : randomUUID();

  if (clientRequestId) {
    const existing = db.get<StoredIdempotentTask>(
      "SELECT task_id, from_name, to_name, priority, content, network_id, meta_json, status FROM tasks WHERE task_id=?1", taskId,
    );
    if (existing) {
      if (!idempotentTaskMatches(existing, {
        fromName: caller.username, toName: target.alias, priority, content: cleanTask, networkId: target.networkId, metaJson,
      })) return { ok: false as const, error: "idempotency_conflict" };
      return {
        ok: true as const, task_id: existing.task_id, task: cleanTask, summary: summary || cleanTask.slice(0, 60),
        status: (existing.status === "delivered" ? "delivered" : "queued") as "delivered" | "queued", idempotent_replay: true,
      };
    }
  }

  db.transaction(() => {
    db.run(
      `INSERT INTO inbox (id, task_id, session_name, node_id, type, priority, content, from_session, requires_response, network_id, meta_json)
       VALUES (?1, ?1, ?2, ?3, 'task', ?4, ?5, ?6, 'reply', ?7, ?8)`,
      [taskId, target.alias, target.nodeId, priority, cleanTask, caller.username, target.networkId, metaJson],
    );
    db.run(
      `INSERT INTO tasks (task_id, from_node_id, from_name, to_node_id, to_name, priority, status, content, requires_response, created_at, delivered_at, expires_at, network_id, meta_json)
       VALUES (?1, NULL, ?2, ?3, ?4, ?5, 'delivered', ?6, 'reply', datetime('now'), datetime('now'), datetime('now', '+3600 seconds'), ?7, ?8)`,
      [taskId, caller.username, target.nodeId, target.alias, priority, cleanTask, target.networkId, metaJson],
    );
    db.run("UPDATE sessions SET task=?1, updated_at=datetime('now') WHERE alias=?2 AND network_id=?3",
      [sessionTaskPreview(cleanTask), target.alias, target.networkId]);
    logAudit(caller.userId, caller.username, "voice_realtime.dispatch", "task", taskId,
      JSON.stringify({ alias: target.alias, node_id: target.nodeId, priority, client_request_id: clientRequestId }), undefined, target.networkId);
  });

  const online = target.status !== "offline";
  const pending = db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM inbox WHERE session_name=?1 AND network_id=?2 AND acked=0", target.alias, target.networkId);
  if (online) {
    try { notify(target.alias, { type: "new_task", inbox_count: pending?.cnt ?? 1, priority, from: caller.username }, target.networkId); } catch {}
  }
  try {
    notifyObserver(target.networkId, {
      type: "new_task", task_id: taskId, from: caller.username, to: target.alias,
      status: online ? "delivered" : "queued", priority, request_attachment_count: 0,
    });
  } catch {}
  return {
    ok: true as const, task_id: taskId, task: cleanTask, summary: summary || cleanTask.slice(0, 60),
    status: (online ? "delivered" : "queued") as "delivered" | "queued", idempotent_replay: false,
  };
}

const quotas = new Map<string, { count: number; until: number; active: number }>();
let globalInflight = 0;

function reserveRealtimeSlot(networkId: string, userId: string): () => void {
  const now = Date.now();
  for (const [k, s] of quotas) if (s.until <= now && s.active === 0) quotas.delete(k);
  const key = JSON.stringify([networkId, userId]);
  const entry = quotas.get(key) ?? { count: 0, until: now + 60_000, active: 0 };
  if (entry.until <= now) { entry.count = 0; entry.until = now + 60_000; }
  if (entry.active >= 2 || entry.count >= 30 || globalInflight >= 24) throw new SpeechError("rate_limited", 429);
  quotas.set(key, entry);
  entry.active++; entry.count++; globalInflight++;
  let released = false;
  return () => { if (!released) { released = true; entry.active = Math.max(0, entry.active - 1); globalInflight = Math.max(0, globalInflight - 1); } };
}

export async function handleVoiceRealtime(req: Request, caller: VoiceRealtimeCaller, opts: VoiceRealtimeOptions = {}): Promise<Response> {
  if (req.method !== "POST") return jsonErr("method_not_allowed", 405);
  if (!caller.userId || !caller.username || !caller.tokenId) return jsonErr("user_token_required", 403);
  let body: Record<string, unknown>;
  try { body = await readSpeechInput(req, 64 * 1024); } catch (e) { return e instanceof SpeechError ? jsonErr(e.message, e.status) : jsonErr("invalid_input", 400); }
  if (typeof body.from === "string" && body.from.trim() && body.from.trim() !== caller.username) return jsonErr("permission_denied", 403);
  const networkId = (typeof body.network_id === "string" && body.network_id.trim()) ? body.network_id.trim() : (caller.defaultNetworkId ?? "");
  if (!networkId) return jsonErr("network_id_required", 400);
  const alias = typeof body.alias === "string" ? body.alias.trim() : "";
  const nodeId = typeof body.node_id === "string" ? body.node_id.trim() : "";
  const userText = typeof body.text === "string" ? body.text.trim() : "";
  if (!alias || alias.length > 128 || !SAFE_ID_RE.test(nodeId) || !userText || userText.length > 1200) return jsonErr("invalid_input", 400);
  let clientRequestId: string | null = null;
  if (body.client_request_id !== undefined) {
    if (typeof body.client_request_id !== "string" || !SAFE_CLIENT_REQ_RE.test(body.client_request_id)) return jsonErr("invalid_input", 400);
    clientRequestId = body.client_request_id;
  }
  const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
  if (body.turns !== undefined) {
    if (!Array.isArray(body.turns) || body.turns.length > 12) return jsonErr("invalid_input", 400);
    for (const t of body.turns) {
      if (!t || typeof t !== "object" || Array.isArray(t)) return jsonErr("invalid_input", 400);
      const rec = t as Record<string, unknown>;
      if ((rec.role !== "user" && rec.role !== "assistant") || typeof rec.text !== "string" || rec.text.length > 600) return jsonErr("invalid_input", 400);
      if (rec.text.trim()) turns.push({ role: rec.role, text: rec.text.trim() });
    }
  }

  let target: ResolvedTarget;
  try { target = resolveTarget(caller, networkId, alias, nodeId); } catch (e) { return e instanceof SpeechError ? jsonErr(e.message, e.status) : jsonErr("permission_denied", 403); }
  const choice = selectVoiceRealtimeModel(networkId);
  const apiKey = choice ? vaultGet(networkId, choice.secretKeyRef) : null;
  if (!choice || !apiKey) return jsonErr("realtime_model_unconfigured", 503);

  let release: () => void;
  try { release = reserveRealtimeSlot(networkId, caller.userId); } catch (e) { return e instanceof SpeechError ? jsonErr(e.message, e.status) : jsonErr("rate_limited", 429); }

  const snapshot = buildVoiceRealtimeSnapshot(networkId, caller.username, target);
  const upstreamUrl = new URL(`${choice.baseUrl}/chat/completions`);
  const upstreamBody = Buffer.from(JSON.stringify({
    model: choice.model, stream: true, temperature: 0.3, max_tokens: 260,
    messages: [{ role: "system", content: buildSystemPrompt(caller.username, target, snapshot) }, ...turns.map(t => ({ role: t.role, content: t.text })), { role: "user", content: userText }],
    tools: [CONFIRM_TOOL], tool_choice: "auto",
  }), "utf8");
  const upstreamHeaders = { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${apiKey}` };
  const controller = new AbortController();
  const signal = AbortSignal.any([req.signal, controller.signal, AbortSignal.timeout(25_000)]);
  let upstreamRes: RealtimeStreamResponse;
  try {
    upstreamRes = await (opts.streamPost ?? defaultStreamPost)(upstreamUrl, upstreamHeaders, upstreamBody, signal);
    if (upstreamRes.status === 429) { release(); return jsonErr("rate_limited", 429); }
    if (upstreamRes.status === 401 || upstreamRes.status === 403) { release(); return jsonErr("provider_auth", 502); }
    if (upstreamRes.status !== 200) { release(); return jsonErr("provider_failed", 502); }
  } catch (e) {
    release();
    if (signal.aborted) return jsonErr("aborted", 499);
    return e instanceof SpeechError ? jsonErr(e.message, e.status) : jsonErr("provider_unavailable", 503);
  }

  const userConfirmed = isExplicitVoiceConfirmation(userText);
  const notify = opts.notify ?? pushEvent;
  const notifyObserver = opts.notifyObserver ?? pushNetworkObserverEvent;

  const sseStream = new ReadableStream<Uint8Array>({
    async start(streamCtrl) {
      let emitted = 0, textBuf = "", fullText = "", sseLineBuf = "", toolName = "", toolArgs = "", closed = false;
      let dispatchedTaskId: string | null = null;
      const closeStream = () => { if (!closed) { closed = true; try { streamCtrl.close(); } catch {} } };
      const onAbortClose = () => { release(); closeStream(); };
      signal.addEventListener("abort", onAbortClose, { once: true });
      const emitSentence = (text: string) => {
        if (!text || closed) return;
        rejectIfSecretLeaked(text, [apiKey]);
        streamCtrl.enqueue(sseFrame("sentence", { index: emitted++, text }));
      };
      try {
        const decoder = new TextDecoder();
        for await (const chunk of upstreamRes.stream) {
          if (signal.aborted) break;
          sseLineBuf += decoder.decode(chunk, { stream: true });
          const lines = sseLineBuf.split(/\r?\n/);
          sseLineBuf = lines.pop() ?? "";
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            let frame: any;
            try { frame = JSON.parse(payload); } catch { continue; }
            const delta = frame?.choices?.[0]?.delta;
            if (!delta || typeof delta !== "object") continue;
            if (typeof delta.content === "string" && delta.content) {
              fullText += delta.content; textBuf += delta.content;
              const { sentences, remainder } = extractSpokenSentences(textBuf, emitted, false);
              textBuf = remainder;
              for (const s of sentences) emitSentence(s);
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                if (typeof tc?.function?.name === "string" && tc.function.name) toolName = tc.function.name;
                if (typeof tc?.function?.arguments === "string") toolArgs += tc.function.arguments;
              }
            }
          }
        }
        if (!signal.aborted) {
          for (const s of extractSpokenSentences(textBuf, emitted, true).sentences) emitSentence(s);
          let candidate: { task: string; summary?: string } | null = null;
          if (toolName === "confirm_and_dispatch" && toolArgs.trim()) {
            try {
              const parsed = JSON.parse(toolArgs);
              if (typeof parsed?.task === "string" && parsed.task.trim()) {
                candidate = { task: parsed.task.trim(), summary: typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : undefined };
              }
            } catch {}
          }
          if (!candidate) candidate = parseDispatchTag(fullText);
          if (candidate && userConfirmed) {
            rejectIfSecretLeaked(candidate.task, [apiKey]);
            if (candidate.summary) rejectIfSecretLeaked(candidate.summary, [apiKey]);
            const dispatched = dispatchConfirmedTask(caller, target, candidate.task, candidate.summary, clientRequestId, notify, notifyObserver);
            if (dispatched.ok) {
              dispatchedTaskId = dispatched.task_id;
              if (emitted === 0) emitSentence("好的，已经安排后台执行了。");
              streamCtrl.enqueue(sseFrame("task_dispatched", {
                task_id: dispatched.task_id, task: dispatched.task, summary: dispatched.summary,
                alias: target.alias, node_id: target.nodeId, status: dispatched.status, idempotent_replay: dispatched.idempotent_replay,
              }));
            } else {
              streamCtrl.enqueue(sseFrame("dispatch_blocked", { error: dispatched.error }));
            }
          }
          streamCtrl.enqueue(sseFrame("done", {
            model: choice.model, provider: choice.label, sentences: emitted,
            dispatched: Boolean(dispatchedTaskId), ...(dispatchedTaskId ? { task_id: dispatchedTaskId } : {}),
          }));
        }
      } catch {
        if (!signal.aborted && !closed) try { streamCtrl.enqueue(sseFrame("error", { error: "stream_failed" })); } catch {}
      } finally {
        signal.removeEventListener("abort", onAbortClose);
        release();
        closeStream();
      }
    },
    cancel() { controller.abort(); release(); },
  });
  return new Response(sseStream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-cache, no-transform", Pragma: "no-cache",
      Connection: "keep-alive", "X-Accel-Buffering": "no",
    },
  });
}
