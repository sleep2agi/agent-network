// #6564 (parent #6560) — Low-latency streaming voice phone responder (/api/voice/realtime)
// + dual-gated oral confirmation background task dispatch
// + #6639 lightweight vision keyframe multimodal fast-reply & direct_async visual attachment.
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:https";
import path from "node:path";
import { canMessageAgent, isAgentRestricted, isHubAdmin } from "./agent-access.js";
import { getUserNetworkRole } from "./auth.js";
import { db, logAudit } from "./db.js";
import { neverConsumeGate, neverConsumedExpiryCounters, persistentNeverConsumedExpiries } from "./expiry-counters.js";
import { groupMemberSeesFile } from "./group-messages.js";
import { createPinnedProbeLookup } from "./hub-provider-config.js";
import { getHubProviderEndpointsMap, isValidHubProviderModelId } from "./hub-provider-ledger.js";
import { dmParticipantSeesFile } from "./human-dm.js";
import { assertNodeActive } from "./lifecycle-guard.js";
import { assertNodeHealthy } from "./node-health-guard.js";
import { assertSecureTlsEnv, isForbiddenIp, rejectIfSecretLeaked, validateHubProviderProbeBaseUrl } from "./probe-validate.js";
import { pushEvent, pushNetworkObserverEvent } from "./push.js";
import { restrictedMemberSeesFile } from "./restricted-files.js";
import { sessionTaskPreview } from "./shared/task-content-limit.js";
import { resolveStorageDownload, safeStorageFetch } from "./storage-relay.js";
import { stampTaskAuthOrigin } from "./task-auth-origin.js";
import { idempotentTaskId, idempotentTaskMatches, type StoredIdempotentTask } from "./task-idempotency.js";
import {
  buildStoragePath,
  DM_FILE_SCOPE,
  FILE_ID_REGEX,
  generateFileId,
  getUploadsRoot,
  indexEntryPath,
  isPathInsideUploadsRoot,
  isValidCalendarBucket,
  pathForExistingBlob,
  validateIndexEntry,
  type TaskAttachment,
  type UploadIndexEntry,
} from "./uploads.js";
import { vaultGet, vaultGetMeta } from "./vault.js";
import type { VoiceControlBinder } from "./voice-control.js";
import { readSpeechInput, SpeechError } from "./voice-upstream.js";

export const voiceRealtimePath = "/api/voice/realtime";

export type VoiceRealtimeDispatchMode = "direct_async" | "confirm_only";
export type VoiceRealtimeProtocol = "openai-chat-completions" | "anthropic-messages";
export type VisionFrameMime = "image/webp" | "image/jpeg" | "image/png";
export type VisionFrameSource = "screen" | "window" | "camera";

export const MAX_INLINE_VISION_BYTES = 120 * 1024;
export const MAX_FILE_VISION_BYTES = 2 * 1024 * 1024;
export const MAX_VOICE_REALTIME_BODY_BYTES = 384 * 1024;

export interface VoiceVisionFrameInput {
  mime: VisionFrameMime;
  data_base64?: string;
  file_id?: string;
  source?: VisionFrameSource;
  width?: number;
  height?: number;
}

interface ResolvedVisionFrame {
  mime: VisionFrameMime;
  bytes: Buffer;
  base64: string;
  source: VisionFrameSource | null;
  width: number | null;
  height: number | null;
  existingAttachment: TaskAttachment | null;
}

export interface VoiceRealtimeCaller {
  userId: string; username: string; tokenId: string; isAdmin?: boolean; defaultNetworkId?: string | null;
}
export interface VoiceRealtimeModelChoice {
  providerId: string; label: string; model: string; baseUrl: string; secretKeyRef: string; priority: number;
  protocol?: VoiceRealtimeProtocol; supportsVision?: boolean;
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
  bindVoiceControl?: VoiceControlBinder;
  connectTimeoutMs?: number;
  uploadsRoot?: string;
  readFileBytes?: (entry: UploadIndexEntry, signal: AbortSignal) => Promise<Buffer>;
}
interface ResolvedTarget {
  networkId: string; alias: string; nodeId: string; displayName: string | null; description: string | null;
  team: string | null; runtime: string | null; model: string | null; status: string; currentTask: string | null;
  ownerUserId: string | null;
}

const EXCLUDED_MODEL_RE = /(?:^|[-_/:])(reasoner|thinking|r1|o1|o3|o4|qwq|tts|asr|whisper|embedding|rerank|image|video|audio|speech|flux|dall-e|sora)(?:$|[-_/:.0-9])/i;
const SECRET_LIKE_MODEL_RE = /^(sk-|utok_|ntok_|gh[pousr]_|bearer)/i;
const VISION_CAPABLE_MODEL_RE = /(?:^|[-_/:])(?:vl|vision|omni)(?:$|[-_/:.0-9])|(?:^|\/)(?:qwen(?:\d+(?:\.\d+)?)?-(?:vl|omni)|gpt-4o|gpt-4\.1|gpt-5|chatgpt-4o|gemini-(?:1\.5|2|3|flash|pro)|claude-(?:3|4|sonnet-4|opus-4|haiku-4)|grok-(?:2-vision|3|4)|glm-4(?:\.\d+)?v|pixtral|llava|minicpm-v|internvl|step-1v|kimi-latest|llama-4)/i;
const ALLOWED_VISION_MIMES = new Set<VisionFrameMime>(["image/webp", "image/jpeg", "image/png"]);
const ALLOWED_VISION_SOURCES = new Set<VisionFrameSource>(["screen", "window", "camera"]);
const VISION_MIME_EXT: Record<VisionFrameMime, string> = {
  "image/webp": ".webp",
  "image/jpeg": ".jpg",
  "image/png": ".png",
};
const BASE64_BODY_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export function matchesImageMagicBytes(bytes: Uint8Array, mime: VisionFrameMime): boolean {
  if (mime === "image/webp") {
    return bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  }
  if (mime === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === "image/png") {
    return bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  return false;
}

export function isVisionCapableModelId(modelId: string, protocol: VoiceRealtimeProtocol = "openai-chat-completions"): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized || SECRET_LIKE_MODEL_RE.test(normalized) || EXCLUDED_MODEL_RE.test(normalized)) return false;
  if (VISION_CAPABLE_MODEL_RE.test(normalized)) return true;
  if (protocol === "anthropic-messages" && /(?:^|\/)claude-(?!2\b|instant)/i.test(normalized)) return true;
  return false;
}

function visionModelPriority(modelId: string): number {
  const lower = modelId.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (/^qwen(?:\d+(?:\.\d+)?)?-(?:vl-plus|vl-flash|omni)/.test(base)) return 0;
  if (/^gemini-.*flash/.test(base)) return 1;
  if (/^gpt-(?:4o|4\.1|5)-mini/.test(base) || /^claude-(?:3-5-haiku|haiku-4)/.test(base)) return 2;
  if (/^qwen(?:\d+(?:\.\d+)?)?-vl/.test(base)) return 3;
  if (/^(?:gpt-4o|gpt-4\.1|gpt-5|claude-3-5-sonnet|claude-sonnet-4|gemini-)/.test(base)) return 5;
  return /(?:^|[-_])(flash|mini|lite|turbo|plus)(?:$|[-_0-9])/.test(base) ? 8 : 12;
}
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

export function selectVoiceRealtimeModels(
  networkId: string,
  opts?: { requireVision?: boolean },
): VoiceRealtimeModelChoice[] {
  const requireVision = opts?.requireVision === true;
  const rows = db.all<{
    provider_id: string; config_json: string; secret_key_ref: string;
    verification: string | null; verification_latency_ms: number | null;
  }>(
    "SELECT provider_id, config_json, secret_key_ref, verification, verification_latency_ms FROM hub_provider_configs WHERE network_id=?1 ORDER BY provider_id",
    networkId,
  );
  const now = Date.now();
  const ranked: Array<{ choice: VoiceRealtimeModelChoice; tier: number; latencySort: number }> = [];
  const protocolsToCheck: VoiceRealtimeProtocol[] = requireVision
    ? ["openai-chat-completions", "anthropic-messages"]
    : ["openai-chat-completions"];
  for (const row of rows) {
    try {
      const cfg = JSON.parse(row.config_json);
      if (!cfg?.enabled || cfg.id !== row.provider_id || !Array.isArray(cfg.models)) continue;
      if (!vaultGetMeta(networkId, row.secret_key_ref)) continue;
      const endpoints = getHubProviderEndpointsMap(cfg);
      const label = typeof cfg.label === "string" && cfg.label.trim() ? cfg.label.trim() : row.provider_id;
      const verification = typeof row.verification === "string" ? row.verification.trim() : "";
      const tier = isProviderDegraded(networkId, row.provider_id, now)
        ? 3
        : verification === "verified" ? 0
        : verification === "failed" ? 2 : 1;
      const latencyMs = typeof row.verification_latency_ms === "number" && Number.isFinite(row.verification_latency_ms) && row.verification_latency_ms > 0
        ? row.verification_latency_ms : null;

      for (const protocol of protocolsToCheck) {
        const rawBase = endpoints[protocol];
        if (!rawBase) continue;
        let baseUrl: string;
        try { baseUrl = validateHubProviderProbeBaseUrl(rawBase).href.replace(/\/+$/, ""); } catch { continue; }
        let bestModel: { model: string; priority: number; supportsVision: boolean } | null = null;
        for (const m of cfg.models) {
          if (!isValidHubProviderModelId(m) || SECRET_LIKE_MODEL_RE.test(m) || EXCLUDED_MODEL_RE.test(m)) continue;
          const supportsVision = isVisionCapableModelId(m, protocol);
          if (requireVision && !supportsVision) continue;
          const priority = requireVision ? visionModelPriority(m) : modelPriority(m);
          if (!bestModel || priority < bestModel.priority || (priority === bestModel.priority && m < bestModel.model)) {
            bestModel = { model: m, priority, supportsVision };
          }
        }
        if (!bestModel) continue;
        ranked.push({
          tier,
          latencySort: latencyMs ?? Number.POSITIVE_INFINITY,
          choice: {
            providerId: row.provider_id, label, model: bestModel.model, baseUrl,
            secretKeyRef: row.secret_key_ref, priority: bestModel.priority,
            protocol, supportsVision: bestModel.supportsVision,
            verification: verification || undefined, latencyMs,
          },
        });
      }
    } catch { /* ignore unusable provider rows */ }
  }
  ranked.sort((a, b) =>
    a.tier - b.tier ||
    a.choice.priority - b.choice.priority ||
    a.latencySort - b.latencySort ||
    (a.choice.providerId < b.choice.providerId ? -1 : a.choice.providerId > b.choice.providerId ? 1 : 0) ||
    ((a.choice.protocol ?? "") < (b.choice.protocol ?? "") ? -1 : (a.choice.protocol ?? "") > (b.choice.protocol ?? "") ? 1 : 0),
  );
  return ranked.map(r => r.choice);
}

export function selectVoiceRealtimeModel(networkId: string, opts?: { requireVision?: boolean }): VoiceRealtimeModelChoice | null {
  return selectVoiceRealtimeModels(networkId, opts)[0] ?? null;
}

export function getVoiceRealtimeConfig(networkId: string): {
  voice_realtime_v1: boolean;
  realtime_model?: string;
  realtime_provider?: string;
  voice_vision_v1: boolean;
  realtime_vision_model?: string;
  realtime_vision_provider?: string;
} {
  const picked = selectVoiceRealtimeModel(networkId);
  const visionPicked = selectVoiceRealtimeModel(networkId, { requireVision: true });
  return {
    voice_realtime_v1: Boolean(picked),
    ...(picked ? { realtime_model: picked.model, realtime_provider: picked.label } : {}),
    voice_vision_v1: Boolean(visionPicked),
    ...(visionPicked ? { realtime_vision_model: visionPicked.model, realtime_vision_provider: visionPicked.label } : {}),
  };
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

function buildSystemPrompt(
  username: string,
  target: ResolvedTarget,
  snapshot: string,
  dispatchMode: VoiceRealtimeDispatchMode,
  visionCtx?: { hasVisionFrame: boolean; visionDegraded?: boolean; source?: VisionFrameSource | null },
): string {
  const dispatchRules = dispatchMode === "confirm_only"
    ? [
        "4. 授权门禁：在用户没有明确口头说「确认/可以/去办吧/执行吧/发吧/切吧」等授权词前，只做口语汇报与方案复述请示确认，严禁调用 confirm_and_dispatch 工具，也严禁输出 <DISPATCH_CONFIRMED> 标签。",
        "5. 仅当用户本句明确口头确认授权执行具体操作时，先用一句口语确认（如「好的，马上安排后台执行。」），同时调用 confirm_and_dispatch 工具提交精确的后台任务内容。",
      ]
    : [
        "4. 常规任务一步异步派发：只要用户口述了明确要节点去做的常规任务/指令（如排查、查询、写代码、发消息协调、整理文档等），无需再追问「请说确认」，先用 1 句 ≤20 字极短口语回复（如「好的，后台去查了，你可以继续说。」），同时调用 confirm_and_dispatch 提交精准后台任务；普通闲聊或可直接凭快照回答的现状询问不要调用工具。",
        "5. 高危操作安全门禁：仅当涉及删库、清空数据、切生产、重启生产、撤包、删除节点、全量升级等高危破坏性动作时，在用户未明确口头确认前严禁调用 confirm_and_dispatch 或输出 <DISPATCH_CONFIRMED>，必须先口语复述影响请示用户明确确认。",
      ];
  const visionRules: string[] = [];
  if (visionCtx?.hasVisionFrame && !visionCtx.visionDegraded) {
    const srcLabel = visionCtx.source === "camera" ? "摄像头" : visionCtx.source === "window" ? "应用窗口" : "屏幕画面";
    visionRules.push(
      `6. 实时视觉画面：用户本轮附带了一张实时${srcLabel}关键帧，请直接结合画面内容用极简自然中文口语回答（1到3句）；若用户要求在后台修改/深度排查当前画面中的问题，可在 direct_async 模式下直接调用 confirm_and_dispatch，系统会自动把该画面作为结构化附件附给后台节点，不要编造或输出任何 /api/files/ 链接。`,
    );
  } else if (visionCtx?.hasVisionFrame && visionCtx.visionDegraded) {
    visionRules.push(
      "6. 视觉降级提示：用户本轮附带了画面，但当前网络暂无可用视觉模型。请先用半句简短口语说明暂时看不到画面，再正常回应用户语音内容；如用户要求后台处理，仍可按规则调用 confirm_and_dispatch（系统会自动附带画面附件）。",
    );
  }
  return [
    `你正在以「${target.alias}」的身份与用户「${username}」实时通电话。`,
    "硬性口语规则：",
    "1. 每次只回复 1 到 3 句极简自然中文口语，总长度不超过 120 字，像真人接电话一样直接回答。",
    "2. 严禁任何 Markdown、代码块、列表符号、路径链接或长篇铺垫。",
    "3. 严格依据下方实时现场快照回答「正在做什么、刚聊到哪、需求卡进度」，不得编造事实。",
    ...dispatchRules,
    ...visionRules,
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

function canCallerReadUploadEntry(caller: VoiceRealtimeCaller, networkId: string, entry: UploadIndexEntry): boolean {
  // Strict tenant isolation: voice_realtime vision_frame file_id MUST belong to the active call's network_id.
  if (!entry.network_id || entry.network_id !== networkId) return false;
  if (caller.isAdmin || isHubAdmin(caller.userId)) return true;
  if (!getUserNetworkRole(caller.userId, networkId)) return false;
  if (entry.scope === DM_FILE_SCOPE) {
    if (entry.owner_id !== null && entry.owner_id === caller.userId) return true;
    return dmParticipantSeesFile(caller.userId, networkId, entry.file_id) ||
      groupMemberSeesFile(caller.userId, networkId, entry.file_id);
  }
  if (!isAgentRestricted(caller.userId, networkId)) return true;
  if (entry.owner_id !== null && entry.owner_id === caller.userId) return true;
  return groupMemberSeesFile(caller.userId, networkId, entry.file_id) ||
    restrictedMemberSeesFile(caller.userId, caller.username, networkId, entry.file_id);
}

async function readStreamCapped(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new SpeechError("vision_frame_too_large", 413);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total);
}

async function readAuthorizedUploadBytes(
  networkId: string,
  entry: UploadIndexEntry,
  uploadsRoot: string,
  signal: AbortSignal,
  customReader?: VoiceRealtimeOptions["readFileBytes"],
): Promise<Buffer> {
  if (customReader) {
    const buf = await customReader(entry, signal);
    if (buf.length > MAX_FILE_VISION_BYTES) throw new SpeechError("vision_frame_too_large", 413);
    return buf;
  }
  if (entry.storage) {
    const resolved = resolveStorageDownload(networkId, entry.storage, {}, { filename: entry.name });
    if (!resolved.ok) throw new SpeechError("vision_file_unavailable", 502);
    const res = await safeStorageFetch(resolved.url, { method: "GET", headers: resolved.headers, signal });
    if (!res.ok || !res.body) throw new SpeechError("vision_file_unavailable", 502);
    const lenHeader = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(lenHeader) && lenHeader > MAX_FILE_VISION_BYTES) {
      try { await res.body.cancel(); } catch {}
      throw new SpeechError("vision_frame_too_large", 413);
    }
    return readStreamCapped(res.body, MAX_FILE_VISION_BYTES);
  }
  if (!isValidCalendarBucket(entry.date_bucket)) throw new SpeechError("file_not_found", 404);
  const blob = pathForExistingBlob(entry.date_bucket, entry.file_id, entry.ext, { uploadsRoot });
  if (!isPathInsideUploadsRoot(blob.absolutePath, uploadsRoot)) throw new SpeechError("file_access_denied", 403);
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(blob.absolutePath); } catch { throw new SpeechError("file_not_found", 404); }
  if (st.isSymbolicLink() || !st.isFile()) throw new SpeechError("file_access_denied", 403);
  if (st.size > MAX_FILE_VISION_BYTES) throw new SpeechError("vision_frame_too_large", 413);
  return readFileSync(blob.absolutePath);
}

function decodeInlineVisionBase64(rawBase64: string, mime: VisionFrameMime): Buffer {
  const cleaned = rawBase64.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 !== 0 || !BASE64_BODY_RE.test(cleaned)) {
    throw new SpeechError("invalid_vision_frame", 400);
  }
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - padding;
  if (estimatedBytes <= 0) throw new SpeechError("invalid_vision_frame", 400);
  if (estimatedBytes > MAX_INLINE_VISION_BYTES) throw new SpeechError("vision_frame_too_large", 413);
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.length === 0) throw new SpeechError("invalid_vision_frame", 400);
  if (bytes.length > MAX_INLINE_VISION_BYTES) throw new SpeechError("vision_frame_too_large", 413);
  if (!matchesImageMagicBytes(bytes, mime)) throw new SpeechError("invalid_vision_frame", 400);
  return bytes;
}

async function resolveVisionFrameInput(
  caller: VoiceRealtimeCaller,
  networkId: string,
  raw: unknown,
  opts: VoiceRealtimeOptions,
  signal: AbortSignal,
): Promise<ResolvedVisionFrame | null> {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new SpeechError("invalid_vision_frame", 400);
  const rec = raw as Record<string, unknown>;
  const mimeRaw = typeof rec.mime === "string" ? rec.mime.trim().toLowerCase() : "";
  if (!ALLOWED_VISION_MIMES.has(mimeRaw as VisionFrameMime)) throw new SpeechError("invalid_vision_frame", 400);
  const mime = mimeRaw as VisionFrameMime;

  let source: VisionFrameSource | null = null;
  if (rec.source !== undefined && rec.source !== null) {
    if (typeof rec.source !== "string" || !ALLOWED_VISION_SOURCES.has(rec.source as VisionFrameSource)) {
      throw new SpeechError("invalid_vision_frame", 400);
    }
    source = rec.source as VisionFrameSource;
  }

  let width: number | null = null;
  if (rec.width !== undefined && rec.width !== null) {
    if (typeof rec.width !== "number" || !Number.isInteger(rec.width) || rec.width <= 0 || rec.width > 16384) {
      throw new SpeechError("invalid_vision_frame", 400);
    }
    width = rec.width;
  }
  let height: number | null = null;
  if (rec.height !== undefined && rec.height !== null) {
    if (typeof rec.height !== "number" || !Number.isInteger(rec.height) || rec.height <= 0 || rec.height > 16384) {
      throw new SpeechError("invalid_vision_frame", 400);
    }
    height = rec.height;
  }

  const hasBase64 = rec.data_base64 !== undefined && rec.data_base64 !== null && rec.data_base64 !== "";
  const hasFileId = rec.file_id !== undefined && rec.file_id !== null && rec.file_id !== "";
  if (!hasBase64 && !hasFileId) throw new SpeechError("invalid_vision_frame", 400);
  if (hasBase64 && typeof rec.data_base64 !== "string") throw new SpeechError("invalid_vision_frame", 400);
  if (hasFileId && typeof rec.file_id !== "string") throw new SpeechError("invalid_vision_frame", 400);

  let inlineBytes: Buffer | null = null;
  if (hasBase64) {
    inlineBytes = decodeInlineVisionBase64(rec.data_base64 as string, mime);
  }

  let existingAttachment: TaskAttachment | null = null;
  let fileBytes: Buffer | null = null;
  if (hasFileId) {
    const fileId = (rec.file_id as string).trim();
    if (!FILE_ID_REGEX.test(fileId)) throw new SpeechError("invalid_vision_frame", 400);
    const uploadsRoot = opts.uploadsRoot ?? getUploadsRoot();
    const idxPath = indexEntryPath(fileId, { uploadsRoot });
    if (!idxPath) throw new SpeechError("invalid_vision_frame", 400);
    let parsedIdx: unknown;
    try { parsedIdx = JSON.parse(readFileSync(idxPath, "utf8")); } catch { throw new SpeechError("file_not_found", 404); }
    if (!validateIndexEntry(parsedIdx) || parsedIdx.file_id !== fileId || parsedIdx.status === "pending") {
      throw new SpeechError("file_not_found", 404);
    }
    if (!canCallerReadUploadEntry(caller, networkId, parsedIdx)) {
      throw new SpeechError("file_access_denied", 403);
    }
    const entryMime = parsedIdx.mime.trim().toLowerCase();
    if (!ALLOWED_VISION_MIMES.has(entryMime as VisionFrameMime) || entryMime !== mime) {
      throw new SpeechError("vision_frame_mime_mismatch", 400);
    }
    if (parsedIdx.size <= 0 || parsedIdx.size > MAX_FILE_VISION_BYTES) {
      throw new SpeechError("vision_frame_too_large", 413);
    }
    if (!inlineBytes) {
      fileBytes = await readAuthorizedUploadBytes(networkId, parsedIdx, uploadsRoot, signal, opts.readFileBytes);
      if (fileBytes.length === 0) throw new SpeechError("invalid_vision_frame", 400);
      if (fileBytes.length > MAX_FILE_VISION_BYTES) throw new SpeechError("vision_frame_too_large", 413);
      if (!matchesImageMagicBytes(fileBytes, mime)) throw new SpeechError("invalid_vision_frame", 400);
    }
    existingAttachment = {
      type: "file",
      file_id: parsedIdx.file_id,
      name: parsedIdx.name || `${parsedIdx.file_id}${parsedIdx.ext}`,
      mime: parsedIdx.mime,
      size: parsedIdx.size,
      ...(parsedIdx.sha256 ? { sha256: parsedIdx.sha256 } : {}),
    };
  }

  const chosenBytes = inlineBytes ?? fileBytes!;
  return {
    mime,
    bytes: chosenBytes,
    base64: chosenBytes.toString("base64"),
    source,
    width,
    height,
    existingAttachment,
  };
}

function persistVisionFrameUpload(
  caller: VoiceRealtimeCaller,
  networkId: string,
  frame: ResolvedVisionFrame,
  uploadsRootOverride?: string,
): TaskAttachment {
  if (frame.existingAttachment) return frame.existingAttachment;
  const uploadsRoot = uploadsRootOverride ?? getUploadsRoot();
  const fileId = generateFileId();
  const ext = VISION_MIME_EXT[frame.mime];
  const stored = buildStoragePath(fileId, ext, { uploadsRoot });
  const idxPath = indexEntryPath(fileId, { uploadsRoot });
  if (!idxPath || !isPathInsideUploadsRoot(stored.absolutePath, uploadsRoot)) {
    throw new SpeechError("vision_attachment_persist_failed", 500);
  }
  const sha256 = createHash("sha256").update(frame.bytes).digest("hex");
  const originalName = `voice-vision-${frame.source ?? "frame"}${ext}`;
  const blobTmp = `${stored.absolutePath}.${randomUUID()}.tmp`;
  const idxTmp = `${idxPath}.${randomUUID()}.tmp`;
  mkdirSync(path.dirname(stored.absolutePath), { recursive: true });
  mkdirSync(path.dirname(idxPath), { recursive: true });
  try {
    writeFileSync(blobTmp, frame.bytes, { mode: 0o600 });
    renameSync(blobTmp, stored.absolutePath);
    const entry: UploadIndexEntry = {
      file_id: fileId,
      date_bucket: stored.dateBucket,
      ext,
      name: originalName,
      mime: frame.mime,
      size: frame.bytes.length,
      sha256,
      owner: caller.username,
      owner_id: caller.userId,
      network_id: networkId,
      uploaded_at: new Date().toISOString(),
    };
    writeFileSync(idxTmp, JSON.stringify(entry), { mode: 0o600 });
    renameSync(idxTmp, idxPath);
  } catch (err) {
    try { unlinkSync(blobTmp); } catch {}
    try { unlinkSync(idxTmp); } catch {}
    throw err;
  }
  return {
    type: "file",
    file_id: fileId,
    name: originalName,
    mime: frame.mime,
    size: frame.bytes.length,
    sha256,
  };
}

function buildUpstreamRequest(
  choice: VoiceRealtimeModelChoice,
  apiKey: string,
  systemPrompt: string,
  turns: Array<{ role: "user" | "assistant"; text: string }>,
  userText: string,
  confirmTool: ReturnType<typeof buildConfirmTool>,
  visionFrame: ResolvedVisionFrame | null,
): { url: URL; headers: Record<string, string>; body: Buffer; protocol: VoiceRealtimeProtocol } {
  const protocol: VoiceRealtimeProtocol = choice.protocol ?? "openai-chat-completions";
  if (protocol === "anthropic-messages") {
    const hasV1 = /\/v1$/i.test(choice.baseUrl);
    const url = new URL(`${choice.baseUrl}${hasV1 ? "/messages" : "/v1/messages"}`);
    const userContent = visionFrame
      ? [
          { type: "image", source: { type: "base64", media_type: visionFrame.mime, data: visionFrame.base64 } },
          { type: "text", text: userText },
        ]
      : userText;
    const body = Buffer.from(JSON.stringify({
      model: choice.model,
      stream: true,
      temperature: 0.3,
      max_tokens: visionFrame ? 240 : 180,
      system: systemPrompt,
      messages: [
        ...turns.map(t => ({ role: t.role, content: t.text })),
        { role: "user", content: userContent },
      ],
      tools: [{
        name: confirmTool.function.name,
        description: confirmTool.function.description,
        input_schema: confirmTool.function.parameters,
      }],
    }), "utf8");
    const headers = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    };
    return { url, headers, body, protocol };
  }

  const url = new URL(`${choice.baseUrl}/chat/completions`);
  const userMessage = visionFrame
    ? {
        role: "user",
        content: [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: `data:${visionFrame.mime};base64,${visionFrame.base64}`, detail: "low" } },
        ],
      }
    : { role: "user", content: userText };
  const body = Buffer.from(JSON.stringify({
    model: choice.model,
    stream: true,
    temperature: 0.3,
    max_tokens: visionFrame ? 240 : 180,
    messages: [
      { role: "system", content: systemPrompt },
      ...turns.map(t => ({ role: t.role, content: t.text })),
      userMessage,
    ],
    tools: [confirmTool],
    tool_choice: "auto",
  }), "utf8");
  const headers = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    Authorization: `Bearer ${apiKey}`,
  };
  return { url, headers, body, protocol };
}

function dispatchConfirmedTask(
  caller: VoiceRealtimeCaller, target: ResolvedTarget, taskContent: string, summary: string | undefined,
  clientRequestId: string | null, notify: typeof pushEvent, notifyObserver: typeof pushNetworkObserverEvent,
  attachments: TaskAttachment[] = [],
) {
  // #5916 — never embed bare /api/files/<id> URLs into task text; carry structured attachments in meta_json.
  const cleanTask = taskContent.replace(/\/api\/files\/[A-Za-z0-9._-]+/g, "").replace(/\s{2,}/g, " ").trim().slice(0, 4000);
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
    ...(attachments.length ? { attachments } : {}),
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
        attachments,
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
      JSON.stringify({
        alias: target.alias, node_id: target.nodeId, priority, client_request_id: clientRequestId,
        attachment_count: attachments.length,
      }), undefined, target.networkId);
  });

  const online = target.status !== "offline";
  const pending = db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM inbox WHERE session_name=?1 AND network_id=?2 AND acked=0", target.alias, target.networkId);
  if (online) {
    try { notify(target.alias, { type: "new_task", inbox_count: pending?.cnt ?? 1, priority, from: caller.username }, target.networkId); } catch {}
  }
  try {
    notifyObserver(target.networkId, {
      type: "new_task", task_id: taskId, from: caller.username, to: target.alias,
      status: online ? "delivered" : "queued", priority, request_attachment_count: attachments.length,
    });
  } catch {}
  return {
    ok: true as const, task_id: taskId, task: cleanTask, summary: summary || cleanTask.slice(0, 60),
    status: (online ? "delivered" : "queued") as "delivered" | "queued", idempotent_replay: false,
    attachments,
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
  try { body = await readSpeechInput(req, MAX_VOICE_REALTIME_BODY_BYTES); } catch (e) { return e instanceof SpeechError ? jsonErr(e.message, e.status) : jsonErr("invalid_input", 400); }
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

  const visionResolveSignal = AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]);
  let visionFrame: ResolvedVisionFrame | null = null;
  try {
    visionFrame = await resolveVisionFrameInput(caller, networkId, body.vision_frame, opts, visionResolveSignal);
  } catch (e) {
    return e instanceof SpeechError ? jsonErr(e.message, e.status) : jsonErr("invalid_vision_frame", 400);
  }

  const loadReadyCandidates = (requireVision: boolean) =>
    selectVoiceRealtimeModels(networkId, { requireVision })
      .map(cand => ({ choice: cand, apiKey: vaultGet(networkId, cand.secretKeyRef) }))
      .filter((entry): entry is { choice: VoiceRealtimeModelChoice; apiKey: string } => Boolean(entry.apiKey));

  const readyVisionCandidates = visionFrame ? loadReadyCandidates(true) : [];
  const readyTextCandidates = loadReadyCandidates(false);
  if (!visionFrame && !readyTextCandidates.length) return jsonErr("realtime_model_unconfigured", 503);

  let release: () => void;
  try { release = reserveRealtimeSlot(networkId, caller.userId); } catch (e) { return e instanceof SpeechError ? jsonErr(e.message, e.status) : jsonErr("rate_limited", 429); }

  const snapshot = buildVoiceRealtimeSnapshot(networkId, caller.username, target);
  const confirmTool = buildConfirmTool(dispatchMode);
  const controller = new AbortController();
  const signal = AbortSignal.any([req.signal, controller.signal, AbortSignal.timeout(25_000)]);
  const streamPost = opts.streamPost ?? defaultStreamPost;
  const connectTimeoutMs = typeof opts.connectTimeoutMs === "number" && opts.connectTimeoutMs > 0 ? opts.connectTimeoutMs : CONNECT_TIMEOUT_MS;

  const tryConnectCandidates = async (
    entries: Array<{ choice: VoiceRealtimeModelChoice; apiKey: string }>,
    attachVision: ResolvedVisionFrame | null,
    visionDegraded: boolean,
  ): Promise<{
    choice: VoiceRealtimeModelChoice;
    upstreamRes: RealtimeStreamResponse;
    protocol: VoiceRealtimeProtocol;
  } | { aborted: true } | { err: { code: string; status: number } }> => {
    let lastErr: { code: string; status: number } = { code: "provider_unavailable", status: 503 };
    const systemPrompt = buildSystemPrompt(caller.username, target, snapshot, dispatchMode, {
      hasVisionFrame: Boolean(visionFrame),
      visionDegraded,
      source: visionFrame?.source ?? null,
    });
    for (const entry of entries) {
      if (req.signal.aborted || controller.signal.aborted) return { aborted: true };
      if (signal.aborted) return { err: { code: "provider_unavailable", status: 503 } };

      const reqSpec = buildUpstreamRequest(
        entry.choice, entry.apiKey, systemPrompt, turns, userText, confirmTool, attachVision,
      );
      const connectAbort = new AbortController();
      const connectTimer = setTimeout(() => connectAbort.abort(new SpeechError("connect_timeout", 504)), connectTimeoutMs);
      const attemptSignal = AbortSignal.any([signal, connectAbort.signal]);
      try {
        const res = await awaitWithAbort(streamPost(reqSpec.url, reqSpec.headers, reqSpec.body, attemptSignal), attemptSignal);
        clearTimeout(connectTimer);
        if (res.status === 200) {
          return { choice: entry.choice, upstreamRes: res, protocol: reqSpec.protocol };
        }
        if (res.status === 429) lastErr = { code: "rate_limited", status: 429 };
        else if (res.status === 401 || res.status === 403) lastErr = { code: "provider_auth", status: 502 };
        else lastErr = { code: "provider_failed", status: 502 };
        markProviderDegraded(networkId, entry.choice.providerId);
      } catch (e) {
        clearTimeout(connectTimer);
        if (req.signal.aborted || controller.signal.aborted) return { aborted: true };
        markProviderDegraded(networkId, entry.choice.providerId);
        if (e instanceof SpeechError && !connectAbort.signal.aborted) lastErr = { code: e.message, status: e.status };
        else lastErr = { code: "provider_unavailable", status: 503 };
      }
    }
    return { err: lastErr };
  };

  let choice: VoiceRealtimeModelChoice | null = null;
  let upstreamRes: RealtimeStreamResponse | null = null;
  let activeProtocol: VoiceRealtimeProtocol = "openai-chat-completions";
  let visionUsed = false;
  let visionFallbackReason: "no_vision_model" | "vision_provider_unavailable" | null = null;

  if (visionFrame) {
    if (readyVisionCandidates.length > 0) {
      const attempt = await tryConnectCandidates(readyVisionCandidates, visionFrame, false);
      if ("aborted" in attempt) { release(); return jsonErr("aborted", 499); }
      if ("upstreamRes" in attempt) {
        choice = attempt.choice;
        upstreamRes = attempt.upstreamRes;
        activeProtocol = attempt.protocol;
        visionUsed = true;
      } else {
        visionFallbackReason = "vision_provider_unavailable";
      }
    } else {
      visionFallbackReason = "no_vision_model";
    }

    // Graceful degradation: NEVER 500 or drop an active call when no vision model is available.
    if (!upstreamRes && readyTextCandidates.length > 0) {
      const fallbackAttempt = await tryConnectCandidates(readyTextCandidates, null, true);
      if ("aborted" in fallbackAttempt) { release(); return jsonErr("aborted", 499); }
      if ("upstreamRes" in fallbackAttempt) {
        choice = fallbackAttempt.choice;
        upstreamRes = fallbackAttempt.upstreamRes;
        activeProtocol = fallbackAttempt.protocol;
      }
    }

    if (!upstreamRes || !choice) {
      // Zero usable vision or text realtime models -> graceful spoken SSE fallback (200 OK).
      const reason = visionFallbackReason ?? "no_vision_model";
      const fallbackNotice = reason === "no_vision_model"
        ? "当前网络暂未配置可用视觉模型，我暂时看不到你的画面，你可以直接语音描述问题或让我后台处理。"
        : "当前视觉模型暂时不可用，我先没看到你的画面，你可以语音告诉我需要做什么。";
      const fallbackSse = new ReadableStream<Uint8Array>({
        start(ctrl) {
          try {
            ctrl.enqueue(sseFrame("vision_fallback", { reason, degraded_to_text: true }));
            ctrl.enqueue(sseFrame("sentence", { index: 0, text: fallbackNotice }));
            ctrl.enqueue(sseFrame("done", {
              model: null, provider: null, sentences: 1, dispatched: false,
              vision_used: false, vision_degraded: true,
            }));
          } finally {
            release();
            try { ctrl.close(); } catch {}
          }
        },
        cancel() { release(); },
      });
      return new Response(fallbackSse, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store, no-cache, no-transform", Pragma: "no-cache",
          Connection: "keep-alive", "X-Accel-Buffering": "no",
        },
      });
    }
  } else {
    const attempt = await tryConnectCandidates(readyTextCandidates, null, false);
    if ("aborted" in attempt) { release(); return jsonErr("aborted", 499); }
    if (!("upstreamRes" in attempt)) {
      release();
      return jsonErr(attempt.err.code, attempt.err.status);
    }
    choice = attempt.choice;
    upstreamRes = attempt.upstreamRes;
    activeProtocol = attempt.protocol;
  }

  const activeChoice = choice;
  const activeStream = upstreamRes.stream;
  const secretValues = [...new Set([...readyVisionCandidates, ...readyTextCandidates].map(e => e.apiKey))];

  const notify = opts.notify ?? pushEvent;
  const notifyObserver = opts.notifyObserver ?? pushNetworkObserverEvent;

  const sseStream = new ReadableStream<Uint8Array>({
    async start(streamCtrl) {
      let emitted = 0, textBuf = "", fullText = "", sseLineBuf = "", toolName = "", toolArgs = "", closed = false;
      let anthropicToolInitialInput: Record<string, unknown> | null = null;
      let dispatchedTaskId: string | null = null;
      const closeStream = () => { if (!closed) { closed = true; try { streamCtrl.close(); } catch {} } };
      const onAbortClose = () => { release(); closeStream(); };
      signal.addEventListener("abort", onAbortClose, { once: true });
      const emitSentence = (text: string) => {
        if (!text || closed) return;
        rejectIfSecretLeaked(text, secretValues);
        streamCtrl.enqueue(sseFrame("sentence", { index: emitted++, text }));
      };
      const pushTextDelta = (deltaText: string) => {
        if (!deltaText) return;
        fullText += deltaText;
        textBuf += deltaText;
        const { sentences, remainder } = extractSpokenSentences(textBuf, emitted, false);
        textBuf = remainder;
        for (const s of sentences) emitSentence(s);
      };
      try {
        if (visionFallbackReason) {
          streamCtrl.enqueue(sseFrame("vision_fallback", { reason: visionFallbackReason, degraded_to_text: true }));
        }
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
            if (activeProtocol === "anthropic-messages") {
              if (frame?.type === "content_block_start" && frame?.content_block?.type === "tool_use") {
                if (typeof frame.content_block.name === "string") toolName = frame.content_block.name;
                if (frame.content_block.input && typeof frame.content_block.input === "object" && Object.keys(frame.content_block.input).length > 0) {
                  anthropicToolInitialInput = frame.content_block.input;
                }
              } else if (frame?.type === "content_block_delta") {
                if (frame?.delta?.type === "text_delta" && typeof frame.delta.text === "string") {
                  pushTextDelta(frame.delta.text);
                } else if (frame?.delta?.type === "input_json_delta" && typeof frame.delta.partial_json === "string") {
                  toolArgs += frame.delta.partial_json;
                }
              }
            } else {
              const delta = frame?.choices?.[0]?.delta;
              if (!delta || typeof delta !== "object") continue;
              if (typeof delta.content === "string" && delta.content) {
                pushTextDelta(delta.content);
              }
              if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  if (typeof tc?.function?.name === "string" && tc.function.name) toolName = tc.function.name;
                  if (typeof tc?.function?.arguments === "string") toolArgs += tc.function.arguments;
                }
              }
            }
          }
        }
        if (!signal.aborted) {
          for (const s of extractSpokenSentences(textBuf, emitted, true).sentences) emitSentence(s);
          let candidate: { task: string; summary?: string } | null = null;
          if (toolName === "confirm_and_dispatch") {
            let parsed: any = null;
            if (toolArgs.trim()) {
              try { parsed = JSON.parse(toolArgs); } catch {}
            } else if (anthropicToolInitialInput) {
              parsed = anthropicToolInitialInput;
            }
            if (typeof parsed?.task === "string" && parsed.task.trim()) {
              candidate = {
                task: parsed.task.trim(),
                summary: typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : undefined,
              };
            }
          }
          if (!candidate) candidate = parseDispatchTag(fullText);
          if (candidate && canDispatchVoiceRealtimeTask(userText, candidate, dispatchMode)) {
            rejectIfSecretLeaked(candidate.task, secretValues);
            if (candidate.summary) rejectIfSecretLeaked(candidate.summary, secretValues);
            if (emitted === 0) emitSentence("好的，后台去办了，你可以继续说。");
            // Yield so already-enqueued spoken `sentence` frames flush before async DB dispatch.
            await new Promise<void>(resolve => setImmediate(resolve));
            if (!signal.aborted) {
              const taskAttachments: TaskAttachment[] = [];
              if (visionFrame) {
                try {
                  taskAttachments.push(persistVisionFrameUpload(caller, networkId, visionFrame, opts.uploadsRoot));
                } catch {
                  // Do not fail background dispatch if inline snapshot persistence fails unexpectedly.
                }
              }
              const dispatched = dispatchConfirmedTask(
                caller, target, candidate.task, candidate.summary, clientRequestId, notify, notifyObserver, taskAttachments,
              );
              if (dispatched.ok) {
                dispatchedTaskId = dispatched.task_id;
                const senderIsNodeOwner = Boolean(caller.userId && target.ownerUserId && caller.userId === target.ownerUserId);
                let canControl = false;
                if (!dispatched.idempotent_replay && senderIsNodeOwner && caller.tokenId && target.nodeId && target.networkId && opts.bindVoiceControl) {
                  try {
                    canControl = opts.bindVoiceControl({
                      taskId: dispatched.task_id,
                      net: target.networkId,
                      node: target.nodeId,
                      alias: target.alias,
                      token: caller.tokenId,
                      user: caller.userId,
                    }) === true;
                  } catch {
                    canControl = false;
                  }
                }
                streamCtrl.enqueue(sseFrame("task_dispatched", {
                  task_id: dispatched.task_id, task: dispatched.task, summary: dispatched.summary,
                  alias: target.alias, node_id: target.nodeId, status: dispatched.status,
                  idempotent_replay: dispatched.idempotent_replay, async: true,
                  ...(canControl ? { voice_control_v1: true } : {}),
                  ...(dispatched.attachments.length ? { attachments: dispatched.attachments } : {}),
                }));
              } else {
                streamCtrl.enqueue(sseFrame("dispatch_blocked", { error: dispatched.error }));
              }
            }
          }
          streamCtrl.enqueue(sseFrame("done", {
            model: activeChoice.model, provider: activeChoice.label, sentences: emitted,
            dispatched: Boolean(dispatchedTaskId), ...(dispatchedTaskId ? { task_id: dispatchedTaskId } : {}),
            ...(visionFrame ? { vision_used: visionUsed, vision_degraded: Boolean(visionFallbackReason) } : {}),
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
