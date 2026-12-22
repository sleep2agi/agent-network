// #6564 (parent #6560) — Low-latency streaming voice phone responder (/api/voice/realtime)
// + dual-gated oral confirmation background task dispatch.
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { Agent, request } from "node:https";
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

export type VoiceRealtimeDispatchMode = "direct_async" | "confirm_only";

export interface VoiceRealtimeCaller {
  userId: string; username: string; tokenId: string; isAdmin?: boolean; defaultNetworkId?: string | null;
}
export interface VoiceRealtimeModelChoice {
  providerId: string; label: string; model: string; baseUrl: string; secretKeyRef: string; priority: number;
  verification?: string; latencyMs?: number | null;
}
export interface RealtimeStreamResponse {
  status: number; contentType: string; stream: AsyncIterable<Buffer>;
}
export type RealtimeStreamPost = (
  url: URL, headers: Record<string, string>, body: Buffer, signal: AbortSignal,
) => Promise<RealtimeStreamResponse>;
export interface VoiceRealtimeOptions {
  streamPost?: RealtimeStreamPost; notify?: typeof pushEvent; notifyObserver?: typeof pushNetworkObserverEvent;
  connectTimeoutMs?: number;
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
const CANCEL_OR_DEFER_RE = /(?:先别|别发|别切|别执行|别派|别动|别办|别改|别合并|别删|别重启|别升级|不要发|不要派|不要执行|不要动|不要改|不用发|不用派|不用办|不必发|先不|暂不|暂时不|先等等|先等一下|等一下|等等再|稍等|先暂停|取消|算了|停一下|停止|别急|还没确认|不行|不可以|不同意|驳回|否决)|\b(?:don'?t\s+(?:send|dispatch|run|do|execute)|cancel|stop|wait|hold\s+on|not\s+yet|no\s+thanks|never\s+mind|abort|reject)\b/i;
const HIGH_RISK_DISPATCH_RE = /(?:删库|清空数据库|清空数据|删除数据表|删表|切生产|切换生产|上线生产|重启生产|重启线上|停服|停掉生产|撤包|下架包|全量升级|升级全部节点|升级所有节点|删除节点|销毁节点|清理线上|覆盖生产|强制推送|强推\s*main|直接推\s*main)|\b(?:drop\s+(?:table|database)|truncate\s+table|rm\s+-rf|unpublish|force[\s-]?push|delete\s+node)\b/i;
const EXPLICIT_CONFIRM_RE = /(?:^|[\s，,。！!、；;])(?:确认|可以|好的|好吧|行|没问题|同意|批准|拍板|通过|准了|就这么办|就按这个办|按这个办|按你说的办|去办吧|去办|执行吧|去执行|马上执行|立刻执行|开始执行|发吧|发送吧|派吧|派单吧|切吧|切换吧|合吧|合并吧|提吧|提交吧|改吧|干吧|动手吧|上吧|安排吧|安排执行|落单)|\b(?:confirm(?:ed)?|approve(?:d)?|go\s+ahead|proceed|do\s+it|execute|ship\s+it|dispatch)\b/i;

function buildConfirmTool(dispatchMode: VoiceRealtimeDispatchMode) {
  return {
    type: "function",
    function: {
      name: "confirm_and_dispatch",
      description: dispatchMode === "confirm_only"
        ? "仅当用户在当前这句中明确口头确认授权执行后台任务时调用，向目标节点投递精确后台执行单。"
        : "在默认 direct_async 模式下，只要用户在当前这句口述了明确要节点后台执行的常规任务/指令（排查、查询、写代码、发消息协调、整理文档等），无需二次确认即可直接调用向目标节点投递精准后台任务；仅涉及删库/切生产/重启生产/撤包/删除节点/全量升级等高危破坏性动作时，必须等用户明确口头确认后才可调用。",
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
}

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

export function isHighRiskVoiceDispatch(text: string): boolean {
  return HIGH_RISK_DISPATCH_RE.test(text);
}

export function canDispatchVoiceRealtimeTask(
  userText: string,
  candidate: { task: string; summary?: string },
  dispatchMode: VoiceRealtimeDispatchMode,
): boolean {
  const combined = `${userText} ${candidate.task} ${candidate.summary ?? ""}`;
  if (dispatchMode === "confirm_only" || isHighRiskVoiceDispatch(combined)) {
    return isExplicitVoiceConfirmation(userText);
  }
  return !CANCEL_OR_DEFER_RE.test(userText.trim());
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

const CONNECT_TIMEOUT_MS = 3_000;
const PROVIDER_DEGRADE_TTL_MS = 5 * 60_000;
const degradedProviders = new Map<string, number>();

function degradedKey(networkId: string, providerId: string): string {
  return JSON.stringify([networkId, providerId]);
}
function isProviderDegraded(networkId: string, providerId: string, now = Date.now()): boolean {
  const key = degradedKey(networkId, providerId);
  const until = degradedProviders.get(key);
  if (!until) return false;
  if (until <= now) { degradedProviders.delete(key); return false; }
  return true;
}
function markProviderDegraded(networkId: string, providerId: string, ttlMs = PROVIDER_DEGRADE_TTL_MS): void {
  const now = Date.now();
  for (const [k, u] of degradedProviders) if (u <= now) degradedProviders.delete(k);
  degradedProviders.set(degradedKey(networkId, providerId), now + ttlMs);
}
export function _resetVoiceRealtimeDegradedForTest(): void {
  degradedProviders.clear();
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new SpeechError("aborted", 499));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(signal.reason ?? new SpeechError("aborted", 499));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      val => { signal.removeEventListener("abort", onAbort); resolve(val); },
      err => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

export function selectVoiceRealtimeModels(networkId: string): VoiceRealtimeModelChoice[] {
  const rows = db.all<{
    provider_id: string; config_json: string; secret_key_ref: string;
    verification: string | null; verification_latency_ms: number | null;
  }>(
    "SELECT provider_id, config_json, secret_key_ref, verification, verification_latency_ms FROM hub_provider_configs WHERE network_id=?1 ORDER BY provider_id",
    networkId,
  );
  const now = Date.now();
  const ranked: Array<{ choice: VoiceRealtimeModelChoice; tier: number; latencySort: number }> = [];
  for (const row of rows) {
    try {
      const cfg = JSON.parse(row.config_json);
      if (!cfg?.enabled || cfg.id !== row.provider_id || !Array.isArray(cfg.models)) continue;
      const rawBase = getHubProviderEndpointsMap(cfg)["openai-chat-completions"];
      if (!rawBase || !vaultGetMeta(networkId, row.secret_key_ref)) continue;
      const baseUrl = validateHubProviderProbeBaseUrl(rawBase).href.replace(/\/+$/, "");
      const label = typeof cfg.label === "string" && cfg.label.trim() ? cfg.label.trim() : row.provider_id;
      let bestModel: { model: string; priority: number } | null = null;
      for (const m of cfg.models) {
        if (!isValidHubProviderModelId(m) || SECRET_LIKE_MODEL_RE.test(m) || EXCLUDED_MODEL_RE.test(m)) continue;
        const priority = modelPriority(m);
        if (!bestModel || priority < bestModel.priority || (priority === bestModel.priority && m < bestModel.model)) {
          bestModel = { model: m, priority };
        }
      }
      if (!bestModel) continue;
      const verification = typeof row.verification === "string" ? row.verification.trim() : "";
      const tier = isProviderDegraded(networkId, row.provider_id, now)
        ? 3
        : verification === "verified" ? 0
        : verification === "failed" ? 2 : 1;
      const latencyMs = typeof row.verification_latency_ms === "number" && Number.isFinite(row.verification_latency_ms) && row.verification_latency_ms > 0
        ? row.verification_latency_ms : null;
      ranked.push({
        tier,
        latencySort: latencyMs ?? Number.POSITIVE_INFINITY,
        choice: {
          providerId: row.provider_id, label, model: bestModel.model, baseUrl,
          secretKeyRef: row.secret_key_ref, priority: bestModel.priority, verification: verification || undefined, latencyMs,
        },
      });
    } catch { /* ignore unusable provider rows */ }
  }
  ranked.sort((a, b) =>
    a.tier - b.tier ||
    a.choice.priority - b.choice.priority ||
    a.latencySort - b.latencySort ||
    (a.choice.providerId < b.choice.providerId ? -1 : a.choice.providerId > b.choice.providerId ? 1 : 0),
  );
  return ranked.map(r => r.choice);
}

export function selectVoiceRealtimeModel(networkId: string): VoiceRealtimeModelChoice | null {
  return selectVoiceRealtimeModels(networkId)[0] ?? null;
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
    "WHERE to_name=?1 AND network_id=?2 AND status IN ('running','acked','delivered','created') ORDER BY created_at DESC LIMIT 3",
    target.alias, networkId,
  );
  const inbound = db.all<{ from_name: string; to_name: string; status: string; content: string; result: string | null; created_at: string }>(
    "SELECT from_name, to_name, status, content, result, created_at FROM tasks " +
    "WHERE to_name=?1 AND from_name=?2 AND network_id=?3 ORDER BY created_at DESC LIMIT 6",
    target.alias, username, networkId,
  );
  const outbound = db.all<{ from_name: string; to_name: string; status: string; content: string; result: string | null; created_at: string }>(
    "SELECT from_name, to_name, status, content, result, created_at FROM tasks " +
    "WHERE from_name=?1 AND to_name=?2 AND network_id=?3 ORDER BY created_at DESC LIMIT 4",
    target.alias, username, networkId,
  );
  const recent = [...inbound, ...outbound].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 6).reverse();
  const doingReqs = db.all<{ title: string; priority: string; assignee: string | null }>(
    "SELECT title, priority, assignee FROM requirements WHERE network_id=?1 AND column_name='doing' AND COALESCE(archived,0)=0 " +
    "ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 WHEN 'low' THEN 2 ELSE 3 END, updated_at DESC LIMIT 5",
    networkId,
  );

  const lines = [
    `[节点身份] 名称=${target.alias}${target.displayName ? `(${target.displayName})` : ""} 状态=${target.status}` +
      `${target.team ? ` 团队=${target.team}` : ""}${target.model ? ` 模型=${target.model}` : ""}`,
  ];
  if (target.description) lines.push(`[岗位职责] ${sanitizeSnippet(target.description, 160)}`);
  if (target.currentTask) lines.push(`[当前正在处理] ${sanitizeSnippet(target.currentTask, 120)}`);
  if (inflight.length) {
    lines.push("[在途任务]", ...inflight.map(t => `- (${t.status}/${t.priority}) 来自${t.from_name}: ${sanitizeSnippet(t.content, 100)}`));
  }
  if (recent.length) {
    lines.push(`[与${username}最近${recent.length}条往来]`, ...recent.map(r =>
      `- ${r.from_name}→${r.to_name}: ${sanitizeSnippet(r.content, 100)}${r.result ? ` => 回复: ${sanitizeSnippet(r.result, 100)}` : ` (状态:${r.status})`}`,
    ));
  }
  if (doingReqs.length) {
    lines.push("[网络高优在制需求]", ...doingReqs.map(q =>
      `- [${q.priority}] ${sanitizeSnippet(q.title, 80)}${q.assignee ? ` (${q.assignee})` : ""}`,
    ));
  }
  return lines.join("\n");
}

function buildSystemPrompt(username: string, target: ResolvedTarget, snapshot: string, dispatchMode: VoiceRealtimeDispatchMode): string {
  const dispatchRules = dispatchMode === "confirm_only"
    ? [
        "4. 授权门禁：在用户没有明确口头说「确认/可以/去办吧/执行吧/发吧/切吧」等授权词前，只做口语汇报与方案复述请示确认，严禁调用 confirm_and_dispatch 工具，也严禁输出 <DISPATCH_CONFIRMED> 标签。",
        "5. 仅当用户本句明确口头确认授权执行具体操作时，先用一句口语确认（如「好的，马上安排后台执行。」），同时调用 confirm_and_dispatch 工具提交精确的后台任务内容。",
      ]
    : [
        "4. 常规任务一步异步派发：只要用户口述了明确要节点去做的常规任务/指令（如排查、查询、写代码、发消息协调、整理文档等），无需再追问「请说确认」，先用 1 句 ≤20 字极短口语回复（如「好的，后台去查了，你可以继续说。」），同时调用 confirm_and_dispatch 提交精准后台任务；普通闲聊或可直接凭快照回答的现状询问不要调用工具。",
        "5. 高危操作安全门禁：仅当涉及删库、清空数据、切生产、重启生产、撤包、删除节点、全量升级等高危破坏性动作时，在用户未明确口头确认前严禁调用 confirm_and_dispatch 或输出 <DISPATCH_CONFIRMED>，必须先口语复述影响请示用户明确确认。",
      ];
  return [
    `你正在以「${target.alias}」的身份与用户「${username}」实时通电话。`,
    "硬性口语规则：",
    "1. 每次只回复 1 到 3 句极简自然中文口语，总长度不超过 120 字，像真人接电话一样直接回答。",
    "2. 严禁任何 Markdown、代码块、列表符号、路径链接或长篇铺垫。",
    "3. 严格依据下方实时现场快照回答「正在做什么、刚聊到哪、需求卡进度」，不得编造事实。",
    ...dispatchRules,
    "", "--- 实时现场快照 ---", snapshot,
  ].join("\n");
}

const FIRST_CLAUSE_BOUNDARY_RE = /[。！？!?；，、：:\n]/;
const SENTENCE_BOUNDARY_RE = /[。！？!?；\n]/;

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
  for (;;) {
    // #6630 — First-clause early flush for index 0 so client TTS begins speaking in ~300ms.
    if (count === 0) {
      let scanFrom = 0;
      let emittedFirst = false;
      for (;;) {
        const m = FIRST_CLAUSE_BOUNDARY_RE.exec(work.slice(scanFrom));
        if (!m) break;
        const end = scanFrom + m.index + 1;
        const cleaned = cleanSpokenText(work.slice(0, end));
        if (cleaned.length >= 6 || flush) {
          work = work.slice(end);
          if (cleaned) { sentences.push(cleaned); count++; emittedFirst = true; }
          break;
        }
        scanFrom = end;
      }
      if (!emittedFirst && !flush && !work.includes("```")) {
        const cleanedAll = cleanSpokenText(work);
        if (cleanedAll.length >= 18) {
          sentences.push(cleanedAll);
          work = "";
          count++;
          emittedFirst = true;
        }
      }
      if (!emittedFirst) break;
      continue;
    }
    const m = SENTENCE_BOUNDARY_RE.exec(work);
    if (!m) break;
    const end = m.index + 1;
    const cleaned = cleanSpokenText(work.slice(0, end));
    if (cleaned.length < 2 && !flush) {
      const next = SENTENCE_BOUNDARY_RE.exec(work.slice(end));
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

// #6630 — Per-origin persistent TLS Keep-Alive agent pool (bounded + destroyed on eviction)
// paired with per-request DNS SSRF check & pinned lookup to eliminate ~250ms TLS handshakes.
const MAX_KEEPALIVE_AGENTS = 32;
const keepAliveAgents = new Map<string, Agent>();

export function getVoiceRealtimeKeepAliveAgent(origin: string): Agent {
  const existing = keepAliveAgents.get(origin);
  if (existing) return existing;
  if (keepAliveAgents.size >= MAX_KEEPALIVE_AGENTS) {
    const oldestKey = keepAliveAgents.keys().next().value;
    if (oldestKey !== undefined) {
      const evicted = keepAliveAgents.get(oldestKey);
      keepAliveAgents.delete(oldestKey);
      try { evicted?.destroy(); } catch {}
    }
  }
  const agent = new Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 30_000 });
  keepAliveAgents.set(origin, agent);
  return agent;
}

export function _resetVoiceRealtimeAgentsForTest(): void {
  for (const agent of keepAliveAgents.values()) {
    try { agent.destroy(); } catch {}
  }
  keepAliveAgents.clear();
}

const defaultStreamPost: RealtimeStreamPost = async (url, headers, body, signal) => {
  assertSecureTlsEnv();
  validateHubProviderProbeBaseUrl(url.href);
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(x => isForbiddenIp(x.address))) throw new SpeechError("provider_unavailable", 503);
  const addr = addresses.find(x => x.family === 4) ?? addresses[0];
  if (addr.family !== 4 && addr.family !== 6) throw new SpeechError("provider_unavailable", 503);
  signal.throwIfAborted();
  const agent = getVoiceRealtimeKeepAliveAgent(url.origin);
  return new Promise<RealtimeStreamResponse>((resolve, reject) => {
    const upstream = request(url, {
      method: "POST", agent, signal, servername: url.hostname, rejectUnauthorized: true, minVersion: "TLSv1.2",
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

export function _resetVoiceRealtimeQuotasForTest(): void {
  quotas.clear();
  globalInflight = 0;
}

function reserveRealtimeSlot(networkId: string, userId: string): () => void {
  const now = Date.now();
  for (const [k, s] of quotas) if (s.until <= now && s.active === 0) quotas.delete(k);
  const key = JSON.stringify([networkId, userId]);
  const entry = quotas.get(key) ?? { count: 0, until: now + 60_000, active: 0 };
  if (entry.until <= now) { entry.count = 0; entry.until = now + 60_000; }
  if (entry.active >= 4 || entry.count >= 45 || globalInflight >= 24) throw new SpeechError("rate_limited", 429);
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
  let dispatchMode: VoiceRealtimeDispatchMode = "direct_async";
  if (body.dispatch_mode !== undefined) {
    if (body.dispatch_mode !== "direct_async" && body.dispatch_mode !== "confirm_only") return jsonErr("invalid_input", 400);
    dispatchMode = body.dispatch_mode;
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
  const candidates = selectVoiceRealtimeModels(networkId);
  const readyCandidates = candidates
    .map(cand => ({ choice: cand, apiKey: vaultGet(networkId, cand.secretKeyRef) }))
    .filter((entry): entry is { choice: VoiceRealtimeModelChoice; apiKey: string } => Boolean(entry.apiKey));
  if (!readyCandidates.length) return jsonErr("realtime_model_unconfigured", 503);

  let release: () => void;
  try { release = reserveRealtimeSlot(networkId, caller.userId); } catch (e) { return e instanceof SpeechError ? jsonErr(e.message, e.status) : jsonErr("rate_limited", 429); }

  const snapshot = buildVoiceRealtimeSnapshot(networkId, caller.username, target);
  const confirmTool = buildConfirmTool(dispatchMode);
  const baseMessages = [
    { role: "system", content: buildSystemPrompt(caller.username, target, snapshot, dispatchMode) },
    ...turns.map(t => ({ role: t.role, content: t.text })),
    { role: "user", content: userText },
  ];
  const controller = new AbortController();
  const signal = AbortSignal.any([req.signal, controller.signal, AbortSignal.timeout(25_000)]);
  const streamPost = opts.streamPost ?? defaultStreamPost;
  const connectTimeoutMs = typeof opts.connectTimeoutMs === "number" && opts.connectTimeoutMs > 0 ? opts.connectTimeoutMs : CONNECT_TIMEOUT_MS;

  let choice: VoiceRealtimeModelChoice | null = null;
  let upstreamRes: RealtimeStreamResponse | null = null;
  let lastErr: { code: string; status: number } = { code: "provider_unavailable", status: 503 };

  for (const entry of readyCandidates) {
    if (req.signal.aborted || controller.signal.aborted) { release(); return jsonErr("aborted", 499); }
    if (signal.aborted) { lastErr = { code: "provider_unavailable", status: 503 }; break; }

    const upstreamUrl = new URL(`${entry.choice.baseUrl}/chat/completions`);
    const upstreamBody = Buffer.from(JSON.stringify({
      model: entry.choice.model, stream: true, temperature: 0.3, max_tokens: 180,
      messages: baseMessages, tools: [confirmTool], tool_choice: "auto",
    }), "utf8");
    const upstreamHeaders = { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${entry.apiKey}` };
    const connectAbort = new AbortController();
    const connectTimer = setTimeout(() => connectAbort.abort(new SpeechError("connect_timeout", 504)), connectTimeoutMs);
    const attemptSignal = AbortSignal.any([signal, connectAbort.signal]);
    try {
      const res = await awaitWithAbort(streamPost(upstreamUrl, upstreamHeaders, upstreamBody, attemptSignal), attemptSignal);
      clearTimeout(connectTimer);
      if (res.status === 200) {
        choice = entry.choice;
        upstreamRes = res;
        break;
      }
      if (res.status === 429) lastErr = { code: "rate_limited", status: 429 };
      else if (res.status === 401 || res.status === 403) lastErr = { code: "provider_auth", status: 502 };
      else lastErr = { code: "provider_failed", status: 502 };
      markProviderDegraded(networkId, entry.choice.providerId);
    } catch (e) {
      clearTimeout(connectTimer);
      if (req.signal.aborted || controller.signal.aborted) { release(); return jsonErr("aborted", 499); }
      markProviderDegraded(networkId, entry.choice.providerId);
      if (e instanceof SpeechError && !connectAbort.signal.aborted) lastErr = { code: e.message, status: e.status };
      else lastErr = { code: "provider_unavailable", status: 503 };
    }
  }
  if (!upstreamRes || !choice) {
    release();
    return jsonErr(lastErr.code, lastErr.status);
  }
  const activeChoice = choice;
  const activeStream = upstreamRes.stream;
  const secretValues = [...new Set(readyCandidates.map(e => e.apiKey))];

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
        rejectIfSecretLeaked(text, secretValues);
        streamCtrl.enqueue(sseFrame("sentence", { index: emitted++, text }));
      };
      try {
        const decoder = new TextDecoder();
        for await (const chunk of activeStream) {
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
          if (candidate && canDispatchVoiceRealtimeTask(userText, candidate, dispatchMode)) {
            rejectIfSecretLeaked(candidate.task, secretValues);
            if (candidate.summary) rejectIfSecretLeaked(candidate.summary, secretValues);
            if (emitted === 0) emitSentence("好的，后台去办了，你可以继续说。");
            // Yield so already-enqueued spoken `sentence` frames flush before async DB dispatch.
            await new Promise<void>(resolve => setImmediate(resolve));
            if (!signal.aborted) {
              const dispatched = dispatchConfirmedTask(caller, target, candidate.task, candidate.summary, clientRequestId, notify, notifyObserver);
              if (dispatched.ok) {
                dispatchedTaskId = dispatched.task_id;
                streamCtrl.enqueue(sseFrame("task_dispatched", {
                  task_id: dispatched.task_id, task: dispatched.task, summary: dispatched.summary,
                  alias: target.alias, node_id: target.nodeId, status: dispatched.status,
                  idempotent_replay: dispatched.idempotent_replay, async: true,
                }));
              } else {
                streamCtrl.enqueue(sseFrame("dispatch_blocked", { error: dispatched.error }));
              }
            }
          }
          streamCtrl.enqueue(sseFrame("done", {
            model: activeChoice.model, provider: activeChoice.label, sentences: emitted,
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
