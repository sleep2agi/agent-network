// Explicit human-only speech actions. Store model references and grants, never
// recordings or transcripts. Resolve the credential at the last possible moment.
import { randomUUID } from "node:crypto";
import { isHubAdmin } from "./agent-access.js";
import { getUserNetworkRole } from "./auth.js";
import { db, logAudit } from "./db.js";
import "./member-display-name.js";
import { getHubProviderEndpointsMap, isValidHubProviderModelId } from "./hub-provider-ledger.js";
import { validateHubProviderProbeBaseUrl } from "./probe-validate.js";
import { vaultGet, vaultGetMeta } from "./vault.js";
import { readNetworkVoiceConfig, readNetworkVoiceCredentials, saveNetworkVoiceConfig } from "./voice-asr.js";
import { parseAsrSpeechOptions } from "./voice-denoise.js";
import {
  DEFAULT_DOUBAO_TTS_VOICE, DOUBAO_FLASH, DOUBAO_TTS_RESOURCE_V2, readSpeechInput, runSpeech,
  GROK_BASE, isGrokVoice, mintGrokVoice, SpeechError, type SpeechPost, type SpeechSource,
} from "./voice-upstream.js";

export const voiceModelsPath = "/api/voice/models";
type Channel = "asr" | "tts" | "grok";
type Caller = { networkId: string; userId: string };
type Settings = {
  source: string; source_revision: string; model: string; voice: string;
  enabled: boolean; audience: "admins" | "members" | "selected"; user_ids: string[];
};
type Binding = Settings & { revision: string };
type Source = { id: string; label: string; revision: string; models: string[]; base: string; ref?: string };
type Body = Record<string, unknown>;
const forbidden = () => new SpeechError("permission_denied", 403);
const stale = () => new SpeechError("voice_changed", 409);

function access({ networkId, userId }: Caller) {
  const role = getUserNetworkRole(userId, networkId);
  const admin = role === "owner" || role === "admin" || isHubAdmin(userId);
  return { admin, member: admin || role === "member" };
}

function members(network: string) {
  return db.all<{ user_id: string; username: string; display_name: string | null }>(
    "SELECT u.user_id, u.username, NULLIF(COALESCE(m.display_name_override, u.display_name), '') AS display_name FROM network_members m JOIN users u ON m.user_id=u.user_id " +
    "WHERE m.network_id=?1 AND m.role='member' AND u.role!='admin' ORDER BY u.username", network);
}

function binding(network: string, channel: Channel): Binding | null {
  type Row = { revision: string; settings: string };
  const row = channel === "grok"
    ? db.get<Row>("SELECT revision,settings FROM network_grok_voice WHERE network_id=?1", network)
    : db.get<Row>("SELECT revision,settings FROM network_voice_models WHERE network_id=?1 AND channel=?2", network, channel);
  return row ? { ...JSON.parse(row.settings), revision: row.revision } : null;
}

function safeName(id: unknown): id is string {
  return isValidHubProviderModelId(id) && !/^(sk-|utok_|ntok_|gh[pousr]_|bearer)/i.test(id);
}

// Never treat arbitrary Provider endpoints as audio sinks. Use only approved
// HTTPS origins and a versioned OpenAI-compatible base. No URL in client input.
function sources(network: string, only?: string): Source[] {
  const result: Source[] = [];
  if (!only || only === "doubao") {
    const v = readNetworkVoiceConfig(network, true);
    if (v.enabled && v.configured && (!v.endpoint || v.endpoint === DOUBAO_FLASH)) {
      result.push({
        id: "doubao",
        label: "Doubao",
        revision: String(v.updated_at),
        models: ["bigmodel", DOUBAO_TTS_RESOURCE_V2, "seed-tts-1.0"],
        base: DOUBAO_FLASH,
      });
    }
    if (only) return result;
  }
  const sql = "SELECT provider_id, revision, updated_at, config_json, secret_key_ref FROM hub_provider_configs WHERE network_id=?1";
  const rows = db.all<{ provider_id: string; revision: number; updated_at: number; config_json: string; secret_key_ref: string }>(
    sql + (only ? " AND provider_id=?2" : " ORDER BY provider_id"), network, ...(only ? [only.slice("provider:".length)] : []));
  for (const row of rows) {
    try {
      const config = JSON.parse(row.config_json);
      if (!config.enabled || !Array.isArray(config.models) || config.id !== row.provider_id) continue;
      const endpoints = getHubProviderEndpointsMap(config);
      const raw = endpoints["openai-chat-completions"] ?? endpoints["openai-responses"];
      if (!raw) continue;
      const url = validateHubProviderProbeBaseUrl(raw);
      if (!/^\/(?:[A-Za-z0-9_-]+\/)*v1\/?$/.test(url.pathname)) continue;
      const meta = vaultGetMeta(network, row.secret_key_ref);
      const models = config.models.filter(safeName);
      if (!meta || !models.length) continue;
      result.push({ id: "provider:" + row.provider_id, label: config.label, models, ref: row.secret_key_ref,
        revision: [row.revision, row.updated_at, meta.version, meta.updated_at].join("-"), base: url.href.replace(/\/$/, "") });
    } catch { /* Ignore an unusable Provider without affecting other sources. */ }
  }
  return result;
}

function supports(s: Source, b: Settings, channel: Channel) {
  if (channel === "grok" && (s.base !== GROK_BASE || !isGrokVoice(b.model))) return false;
  if (channel !== "grok" && new URL(s.base).hostname === "api.grok.com") return false;
  return s.id === b.source && s.revision === b.source_revision && s.models.includes(b.model);
}

function match(network: string, b: Settings, channel: Channel) {
  return sources(network, b.source).find(s => supports(s, b, channel));
}

function allowed(caller: Caller, b: Binding) {
  const { admin, member } = access(caller);
  return admin || (member && (b.audience === "members" || (b.audience === "selected" && b.user_ids.includes(caller.userId))));
}

export function speechStatus(caller: Caller) {
  function status(channel: Channel) {
    const b = binding(caller.networkId, channel);
    if (!b) return null;
    if (!b.enabled || !allowed(caller, b)) return { available: false };
    const source = match(caller.networkId, b, channel);
    if (!source) return { available: false };
    return { available: true, revision: b.revision, model: b.model, label: source.label, host: new URL(source.base).hostname };
  }
  return { asr: status("asr"), tts: status("tts"), grok: status("grok") };
}

function panel(caller: Caller) {
  if (!access(caller).admin) throw forbidden();
  const net = caller.networkId;
  const available = sources(net);
  const people = members(net);
  const live = new Set(people.map(p => p.user_id));
  const setting = (channel: Channel) => {
    const b = binding(net, channel);
    if (!b) return null;
    const ready = available.some(s => supports(s, b, channel));
    return { ...b, ready, user_ids: b.user_ids.filter(id => live.has(id)) };
  };
  const legacy = readNetworkVoiceConfig(net, true);
  const describe = ({ id, label, revision, models, base }: Source) =>
    ({ id, label, revision, models, host: new URL(base).hostname });
  return { ok: true, network_id: net, asr: setting("asr"), tts: setting("tts"), members: people,
    grok_voice_v1: true, grok: setting("grok"),
    grok_sources: available.filter(s => s.base === GROK_BASE)
      .map(s => describe({ ...s, models: s.models.filter(isGrokVoice) })).filter(s => s.models.length),
    direct: legacy.enabled && !binding(net, "asr"), doubao_configured: legacy.configured, doubao_revision: String(legacy.updated_at ?? ""),
    sources: available.filter(s => new URL(s.base).hostname !== "api.grok.com").map(describe) };
}

function settings(caller: Caller, channel: Channel, body: Body): Settings {
  const { networkId: net, userId } = caller;
  const { audience, source, model, user_ids: ids, voice } = body;
  if (audience !== "members" && audience !== "selected" && audience !== "admins") throw new SpeechError("invalid_audience");
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") ||
      (audience === "selected" ? !ids.length : ids.length > 0)) throw new SpeechError("invalid_audience");
  if (ids.length) {
    const eligible = new Set(members(net).map(m => m.user_id));
    if (ids.some(id => !eligible.has(id))) throw new SpeechError("invalid_audience");
  }
  if (typeof source !== "string" || !safeName(model)) throw new SpeechError("invalid_model");
  if (channel === "grok" && (source === "doubao" || !isGrokVoice(model))) throw new SpeechError("invalid_model");
  if (source === "doubao" && channel === "asr" && (model === DOUBAO_TTS_RESOURCE_V2 || model === "seed-tts-1.0")) {
    throw new SpeechError("invalid_model");
  }
  const resolvedVoice = channel === "tts"
    ? (voice === undefined && source === "doubao" ? DEFAULT_DOUBAO_TTS_VOICE : voice)
    : "";
  if (channel === "tts" && (!safeName(resolvedVoice) || !/^[\w.-]{1,80}$/.test(resolvedVoice))) throw new SpeechError("invalid_voice");
  let revision = body.source_revision;
  if (body.api_key !== undefined) {
    // Save or rotate atomically so a new key cannot be fetched by an old client.
    const legacy = readNetworkVoiceConfig(net, true);
    if (source !== "doubao" || typeof body.api_key !== "string" || !body.api_key.trim()) throw new SpeechError("credential_required");
    if (legacy.configured && body.replace_doubao_revision !== String(legacy.updated_at)) throw stale();
    const saved = saveNetworkVoiceConfig(net, userId, null, {
      enabled: true, api_key: body.api_key, auth_mode: "api-key", endpoint: "", stream_endpoint: "",
    });
    if (!saved.ok) throw new SpeechError("credential_required");
    revision = String(saved.updated_at);
  }
  if (typeof revision !== "string") throw stale();
  const next: Settings = { source, source_revision: revision, model, voice: channel === "tts" ? String(resolvedVoice) : "",
    enabled: true, audience, user_ids: Array.from(new Set<string>(ids)) };
  if (!match(net, next, channel)) throw stale();
  return next;
}

function save(caller: Caller, channel: Channel, body: Body) {
  db.transaction(() => {
    if (!access(caller).admin) throw forbidden();
    const net = caller.networkId;
    const old = binding(net, channel);
    if ((old?.revision ?? null) !== body.revision) throw stale();
    let next: Settings;
    if (body.action === "pause" && old) {
      const { revision: _, ...rest } = old;
      next = { ...rest, enabled: false };
    } else if (body.action === "enable") next = settings(caller, channel, body);
    else throw new SpeechError("invalid_action");
    if (channel === "grok") {
      db.run("INSERT INTO network_grok_voice (network_id,revision,settings) VALUES (?1,?2,?3) " +
        "ON CONFLICT(network_id) DO UPDATE SET revision=excluded.revision,settings=excluded.settings",
        [net, randomUUID(), JSON.stringify(next)]);
    } else db.run("INSERT INTO network_voice_models (network_id,channel,revision,settings) VALUES (?1,?2,?3,?4) " +
      "ON CONFLICT(network_id,channel) DO UPDATE SET revision=excluded.revision,settings=excluded.settings",
      [net, channel, randomUUID(), JSON.stringify(next)]);
    logAudit(caller.userId, null, "voice_model." + body.action, "network_voice", net,
      JSON.stringify({ channel, audience: next.audience, selected: next.user_ids.length }), undefined, net);
  });
  return panel(caller);
}

function requireBinding(caller: Caller, channel: Channel, revision: unknown) {
  const b = binding(caller.networkId, channel);
  if (!b || !b.enabled || !allowed(caller, b)) throw forbidden();
  if (b.revision !== revision) throw stale();
  const source = match(caller.networkId, b, channel);
  if (!source) throw stale();
  return { b, source };
}

function credentials(network: string, source: Source): SpeechSource {
  if (source.id === "doubao") {
    const issued = readNetworkVoiceCredentials(network, undefined, "recognize");
    if (issued.ok) return { base: DOUBAO_FLASH, key: issued.credentials.access_token, doubao: issued.credentials };
  } else if (source.ref) {
    const key = vaultGet(network, source.ref);
    if (key) return { base: source.base, key };
  }
  throw new SpeechError("provider_unavailable", 503);
}

// #6651 (parent #6649 PR2) — Per-channel concurrency & minute quota buckets:
// - grok keeps strict 1 active / 3 per minute ephemeral token cap.
// - asr (2 active / 45 per min) and tts (4 active / 90 per min) are isolated so
//   streaming sentence prefetch (SentenceTtsQueue) and barge-in ASR never collide
//   or hit a 40s 429 cliff.
// - Expired windows reset count in-place even while activeCount > 0 so an in-flight
//   request straddling the 60s boundary never blocks window rollover.
export const VOICE_CHANNEL_LIMITS: Record<Channel, { maxActive: number; maxPerMin: number }> = {
  grok: { maxActive: 1, maxPerMin: 3 },
  asr: { maxActive: 2, maxPerMin: 45 },
  tts: { maxActive: 4, maxPerMin: 90 },
};
export const VOICE_MAX_GLOBAL_INFLIGHT = 32;

type QuotaState = { count: number; until: number; activeCount: number };
const quotas = new Map<string, QuotaState>();
let inflight = 0;
let quotaNow: () => number = () => Date.now();

export function _resetVoiceModelQuotasForTest(customNow?: () => number): void {
  quotas.clear();
  inflight = 0;
  quotaNow = customNow ?? (() => Date.now());
}

function reserve({ networkId, userId }: Caller, channel: Channel) {
  const now = quotaNow();
  for (const [key, state] of quotas) {
    if (state.until <= now && state.activeCount === 0) quotas.delete(key);
  }
  const limits = VOICE_CHANNEL_LIMITS[channel];
  const key = JSON.stringify([networkId, userId, channel]);
  let entry = quotas.get(key);
  if (!entry) {
    entry = { count: 0, until: now + 60_000, activeCount: 0 };
    quotas.set(key, entry);
  } else if (entry.until <= now) {
    entry.count = 0;
    entry.until = now + 60_000;
  }
  if (entry.activeCount >= limits.maxActive || entry.count >= limits.maxPerMin || inflight >= VOICE_MAX_GLOBAL_INFLIGHT) {
    throw new SpeechError("rate_limited", 429);
  }
  entry.activeCount++;
  entry.count++;
  inflight++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.activeCount = Math.max(0, entry.activeCount - 1);
    inflight = Math.max(0, inflight - 1);
  };
}

const json = (result: unknown, status = 200) =>
  Response.json(result, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache" } });

export async function handleVoiceModels(req: Request, caller: Caller, post?: SpeechPost): Promise<Response> {
  try {
    const perm = access(caller);
    if (!perm.member) throw forbidden();
    if (req.method === "GET") return json(panel(caller));
    const writing = req.method === "PUT";
    if (writing && !perm.admin) throw forbidden();
    if (!writing && req.method !== "POST") throw new SpeechError("method_not_allowed", 405);
    const body = await readSpeechInput(req, writing ? 128 * 1024 : 2_710_000);
    const { channel, revision } = body;
    if (channel !== "asr" && channel !== "tts" && channel !== "grok") throw new SpeechError("invalid_channel");
    if (channel === "grok") {
      const allowedKeys = writing ? ["channel", "revision", "action", "source", "source_revision", "model", "audience", "user_ids"]
        : ["channel", "revision"];
      if (Object.keys(body).some(key => !allowedKeys.includes(key))) throw new SpeechError("invalid_input");
    }
    if (writing) return json(save(caller, channel, body));
    const allowedPostKeys = channel === "asr" ? ["channel", "revision", "audio", "options"] : ["channel", "revision", "text"];
    if (Object.keys(body).some(key => !allowedPostKeys.includes(key))) {
      throw new SpeechError("invalid_input");
    }
    if (channel === "asr" && body.options !== undefined) parseAsrSpeechOptions(body.options);
    const { b, source } = requireBinding(caller, channel, revision);
    const release = reserve(caller, channel);
    try {
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(25_000)]);
      signal.throwIfAborted();
      const credential = credentials(caller.networkId, source);
      const result = channel === "grok" ? await mintGrokVoice(credential, signal, post)
        : await runSpeech(credential, b, channel, body, signal, post);
      signal.throwIfAborted();
      // A grant, key or Provider may have changed while waiting for audio.
      requireBinding(caller, channel, revision);
      return json({ ok: true, channel, revision, network_id: caller.networkId, ...result });
    } finally { release(); }
  } catch (error) {
    if (error instanceof SpeechError) return json({ ok: false, error: error.message }, error.status);
    return json({ ok: false, error: "voice_unavailable" }, 502);
  }
}
