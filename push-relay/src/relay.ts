import crypto from "node:crypto";
import { Database } from "bun:sqlite";
import {
  Http2ApnsTransport,
  type ApnsConfig,
  type ApnsDeliveryResult,
  type ApnsEnvironment,
  type ApnsTransport,
} from "./apns-client.js";

export const DEFAULT_BUNDLE_ID = "top.vansin.agentnetwork";
export const MAX_PAYLOAD_BYTES = 4096;
export const MAX_TARGETS_PER_REQUEST = 50;
export const MAX_SENDER_NAME_LEN = 40;
export const SIGNATURE_WINDOW_SEC = 300;
export const APNS_EXPIRATION_TTL_SEC = 3600;

const ALLOWED_TOP_KEYS = new Set([
  "hub_id",
  "event_id",
  "bundle_id",
  "collapse_id",
  "thread_id",
  "notification",
  "targets",
]);

const ALLOWED_NOTIFICATION_KEYS = new Set([
  "kind",
  "network_id",
  "conversation_id",
  "sender_name",
  "message_id",
  "task_id",
  "unread",
  "locale",
  "sound_enabled",
]);

const ALLOWED_KINDS = new Set([
  "agent_reply",
  "desktop_message",
  "human_dm",
  "group_message",
]);

const DEVICE_TOKEN_RE = /^[a-fA-F0-9]{64,200}$/;
const HUB_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

export type RelayRateLimits = {
  registerPerIpPerHour: number;
  sendPerIpPerMin: number;
  hubPerMin: number;
  hubPerDay: number;
  privilegedHubPerMin: number;
  privilegedHubPerDay: number;
  tokenPerMin: number;
  tokenPerDay: number;
  invalidBreakerWindow: number;
  invalidBreakerMinSamples: number;
  invalidBreakerRatio: number;
  invalidBreakerCooldownMs: number;
};

export const DEFAULT_RATE_LIMITS: RelayRateLimits = {
  registerPerIpPerHour: 5,
  sendPerIpPerMin: 120,
  hubPerMin: 60,
  hubPerDay: 5000,
  privilegedHubPerMin: 600,
  privilegedHubPerDay: 100_000,
  tokenPerMin: 20,
  tokenPerDay: 300,
  invalidBreakerWindow: 50,
  invalidBreakerMinSamples: 20,
  invalidBreakerRatio: 0.3,
  invalidBreakerCooldownMs: 15 * 60 * 1000,
};

export type PushRelayLogEvent = {
  event: string;
  hub_id?: string;
  sender_hash?: string;
  conv_hash?: string;
  token_hash?: string;
  status?: string;
  reason?: string;
  count?: number;
};

export type PushRelayOptions = {
  apnsConfig?: ApnsConfig | null;
  transport?: ApnsTransport | null;
  allowedBundleIds?: string[];
  privilegedRelayKeys?: string[];
  dbPath?: string; // optional SQLite path to persist hub public keys across restarts
  rateLimits?: Partial<RelayRateLimits>;
  now?: () => number;
  logger?: (entry: PushRelayLogEvent) => void;
};

export function hashTag(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 8);
}

export function buildSignatureMessage(
  method: string,
  path: string,
  timestampSec: string,
  rawBody: string,
): string {
  const bodyHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
  return `${method.toUpperCase()}\n${path}\n${timestampSec}\n${bodyHash}`;
}

export function formatAlertCopy(senderName: string, locale?: string): { title: string; body: string } {
  const cleanName = senderName.trim().slice(0, MAX_SENDER_NAME_LEN);
  const isEnglish = typeof locale === "string" && locale.toLowerCase().startsWith("en");
  if (isEnglish) {
    return {
      title: "ANet",
      body: cleanName ? `You have 1 new message (from ${cleanName})` : "You have 1 new message",
    };
  }
  return {
    title: "ANet",
    body: cleanName ? `你有 1 条新消息（来自 ${cleanName}）` : "你有 1 条新消息",
  };
}

class SlidingWindowCounter {
  private readonly buckets = new Map<string, number[]>();

  checkAndRecord(key: string, limit: number, windowMs: number, nowMs: number, weight = 1): boolean {
    const cutoff = nowMs - windowMs;
    const prev = this.buckets.get(key) ?? [];
    const kept = prev.filter((t) => t > cutoff);
    if (kept.length + weight > limit) {
      this.buckets.set(key, kept);
      return false;
    }
    for (let i = 0; i < weight; i++) kept.push(nowMs);
    this.buckets.set(key, kept);
    return true;
  }

  /** Periodic cleanup for long-running servers */
  prune(maxAgeMs: number, nowMs: number): void {
    const cutoff = nowMs - maxAgeMs;
    for (const [k, arr] of this.buckets) {
      const kept = arr.filter((t) => t > cutoff);
      if (kept.length === 0) this.buckets.delete(k);
      else this.buckets.set(k, kept);
    }
  }
}

type HubInvalidTracker = {
  outcomes: boolean[]; // true = invalid_token, false = valid/other
  blockedUntilMs: number;
};

type RegisteredHub = {
  hubId: string;
  publicKeyPem: string;
  keyObject: crypto.KeyObject;
  createdAt: string;
};

function clientIpFromRequest(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) {
    const first = fwd.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "127.0.0.1";
}

function jsonResponse(body: Record<string, unknown>, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

export function createPushRelay(options: PushRelayOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const limits: RelayRateLimits = { ...DEFAULT_RATE_LIMITS, ...(options.rateLimits ?? {}) };
  const allowedBundles = new Set(options.allowedBundleIds ?? [options.apnsConfig?.bundleId ?? DEFAULT_BUNDLE_ID]);
  const privilegedKeys = new Set((options.privilegedRelayKeys ?? []).filter((k) => k.trim().length > 0));
  const log =
    options.logger ??
    ((entry: PushRelayLogEvent) => {
      console.log(JSON.stringify({ ts: new Date(now()).toISOString(), ...entry }));
    });

  let transport: ApnsTransport | null = options.transport ?? null;
  if (!transport && options.apnsConfig?.keyP8 && options.apnsConfig?.keyId && options.apnsConfig?.teamId) {
    transport = new Http2ApnsTransport(options.apnsConfig);
  }

  const isConfigured = (): boolean => transport !== null;

  // Hub registry (in-memory + optional SQLite backing)
  const hubs = new Map<string, RegisteredHub>();
  let db: Database | null = null;
  if (options.dbPath) {
    db = new Database(options.dbPath, { create: true });
    db.exec(`
      CREATE TABLE IF NOT EXISTS relay_hubs (
        hub_id TEXT PRIMARY KEY,
        public_key_pem TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    const rows = db.query("SELECT hub_id, public_key_pem, created_at FROM relay_hubs").all() as Array<{
      hub_id: string;
      public_key_pem: string;
      created_at: string;
    }>;
    for (const r of rows) {
      try {
        hubs.set(r.hub_id, {
          hubId: r.hub_id,
          publicKeyPem: r.public_key_pem,
          keyObject: crypto.createPublicKey(r.public_key_pem),
          createdAt: r.created_at,
        });
      } catch {
        // skip corrupted row
      }
    }
  }

  const registerIpLimiter = new SlidingWindowCounter();
  const sendIpLimiter = new SlidingWindowCounter();
  const hubMinLimiter = new SlidingWindowCounter();
  const hubDayLimiter = new SlidingWindowCounter();
  const tokenMinLimiter = new SlidingWindowCounter();
  const tokenDayLimiter = new SlidingWindowCounter();
  const invalidTrackers = new Map<string, HubInvalidTracker>();

  let totalSent = 0;
  let totalInvalid = 0;
  let totalRejected = 0;

  function isPrivilegedRequest(req: Request): boolean {
    if (privilegedKeys.size === 0) return false;
    const hdr = req.headers.get("x-anet-relay-key")?.trim();
    if (hdr && privilegedKeys.has(hdr)) return true;
    const auth = req.headers.get("authorization")?.trim();
    if (auth?.startsWith("Bearer ")) {
      const tok = auth.slice(7).trim();
      if (privilegedKeys.has(tok)) return true;
    }
    return false;
  }

  function recordOutcome(hubId: string, isInvalid: boolean, nowMs: number): void {
    let tracker = invalidTrackers.get(hubId);
    if (!tracker) {
      tracker = { outcomes: [], blockedUntilMs: 0 };
      invalidTrackers.set(hubId, tracker);
    }
    tracker.outcomes.push(isInvalid);
    if (tracker.outcomes.length > limits.invalidBreakerWindow) {
      tracker.outcomes.shift();
    }
    if (tracker.outcomes.length >= limits.invalidBreakerMinSamples) {
      const invalidCount = tracker.outcomes.filter(Boolean).length;
      const ratio = invalidCount / tracker.outcomes.length;
      if (ratio > limits.invalidBreakerRatio) {
        tracker.blockedUntilMs = nowMs + limits.invalidBreakerCooldownMs;
        log({
          event: "hub_invalid_token_breaker_open",
          hub_id: hubId,
          count: invalidCount,
          reason: `ratio=${ratio.toFixed(2)}`,
        });
      }
    }
  }

  async function handleRegister(req: Request): Promise<Response> {
    const nowMs = now();
    const ip = clientIpFromRequest(req);
    if (!registerIpLimiter.checkAndRecord(ip, limits.registerPerIpPerHour, 3600_000, nowMs)) {
      return jsonResponse(
        {
          ok: false,
          error: "rate_limited",
          message: "注册过于频繁，请稍后重试。",
        },
        429,
        { "retry-after": "3600" },
      );
    }

    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody, "utf8") > MAX_PAYLOAD_BYTES) {
      return jsonResponse({ ok: false, error: "payload_too_large" }, 413);
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonResponse({ ok: false, error: "invalid_json" }, 400);
      }
    } catch {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }

    const pubPem = typeof body.public_key_pem === "string" ? body.public_key_pem.trim() : "";
    if (!pubPem) {
      return jsonResponse({ ok: false, error: "public_key_required" }, 400);
    }

    let keyObject: crypto.KeyObject;
    try {
      keyObject = crypto.createPublicKey(pubPem);
      if (keyObject.asymmetricKeyType !== "ed25519") {
        return jsonResponse({ ok: false, error: "ed25519_key_required" }, 400);
      }
    } catch {
      return jsonResponse({ ok: false, error: "invalid_public_key" }, 400);
    }

    const requestedHubId = typeof body.hub_id === "string" ? body.hub_id.trim() : "";
    const hubId = requestedHubId || `hub_${crypto.randomBytes(8).toString("hex")}`;
    if (!HUB_ID_RE.test(hubId)) {
      return jsonResponse({ ok: false, error: "invalid_hub_id" }, 400);
    }

    const existing = hubs.get(hubId);
    if (existing) {
      // Idempotent re-register with the exact same public key succeeds; different key rejected.
      if (existing.publicKeyPem !== pubPem) {
        return jsonResponse({ ok: false, error: "hub_id_conflict" }, 409);
      }
      return jsonResponse({
        ok: true,
        hub_id: hubId,
        configured: isConfigured(),
      });
    }

    const createdAt = new Date(nowMs).toISOString();
    hubs.set(hubId, { hubId, publicKeyPem: pubPem, keyObject, createdAt });
    if (db) {
      db.run(
        "INSERT OR IGNORE INTO relay_hubs (hub_id, public_key_pem, created_at) VALUES (?1, ?2, ?3)",
        [hubId, pubPem, createdAt],
      );
    }

    log({ event: "hub_registered", hub_id: hubId });
    return jsonResponse(
      {
        ok: true,
        hub_id: hubId,
        configured: isConfigured(),
      },
      201,
    );
  }

  async function handleSend(req: Request): Promise<Response> {
    const nowMs = now();
    if (!isConfigured() || !transport) {
      return jsonResponse(
        {
          ok: false,
          error: "push_not_configured",
          message: "推送中转尚未配置 Apple APNs 密钥，手机后台通知暂不生效，消息收发不受影响。",
        },
        503,
      );
    }

    const ip = clientIpFromRequest(req);
    if (!sendIpLimiter.checkAndRecord(ip, limits.sendPerIpPerMin, 60_000, nowMs)) {
      return jsonResponse(
        { ok: false, error: "ip_rate_limited", message: "请求过于频繁，请稍后重试。" },
        429,
        { "retry-after": "60" },
      );
    }

    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody, "utf8") > MAX_PAYLOAD_BYTES) {
      return jsonResponse({ ok: false, error: "payload_too_large" }, 413);
    }

    // 1. Verify Ed25519 signature + timestamp replay window
    const hubIdHdr = req.headers.get("x-anet-hub-id")?.trim() ?? "";
    const tsHdr = req.headers.get("x-anet-timestamp")?.trim() ?? "";
    const sigHdr = req.headers.get("x-anet-signature")?.trim() ?? "";
    if (!hubIdHdr || !tsHdr || !sigHdr) {
      return jsonResponse({ ok: false, error: "missing_signature_headers" }, 401);
    }

    const tsSec = Number(tsHdr);
    if (!Number.isFinite(tsSec) || Math.abs(Math.floor(nowMs / 1000) - tsSec) > SIGNATURE_WINDOW_SEC) {
      return jsonResponse({ ok: false, error: "signature_timestamp_expired" }, 401);
    }

    const hub = hubs.get(hubIdHdr);
    if (!hub) {
      return jsonResponse({ ok: false, error: "unknown_hub_id" }, 401);
    }

    const signingMsg = buildSignatureMessage("POST", "/v1/apns/send", tsHdr, rawBody);
    let sigValid = false;
    try {
      const sigBuf = Buffer.from(sigHdr, "base64");
      sigValid = crypto.verify(null, Buffer.from(signingMsg, "utf8"), hub.keyObject, sigBuf);
    } catch {
      sigValid = false;
    }
    if (!sigValid) {
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    // 2. Check hub invalid-token ratio circuit breaker
    const tracker = invalidTrackers.get(hubIdHdr);
    if (tracker && tracker.blockedUntilMs > nowMs) {
      const retrySec = Math.max(1, Math.ceil((tracker.blockedUntilMs - nowMs) / 1000));
      return jsonResponse(
        {
          ok: false,
          error: "hub_invalid_token_breaker",
          message: "该 Hub 失效设备 Token 比例过高，推送已临时限流，请清理失效设备后重试。",
        },
        429,
        { "retry-after": String(retrySec) },
      );
    }

    // 3. Parse & strict whitelist validate JSON (ZERO message body allowed)
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonResponse({ ok: false, error: "invalid_json" }, 400);
      }
    } catch {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }

    for (const key of Object.keys(body)) {
      if (!ALLOWED_TOP_KEYS.has(key)) {
        totalRejected++;
        return jsonResponse({ ok: false, error: "unexpected_field", field: key }, 400);
      }
    }

    if (body.hub_id !== hubIdHdr) {
      return jsonResponse({ ok: false, error: "hub_id_mismatch" }, 400);
    }

    const bundleId = typeof body.bundle_id === "string" ? body.bundle_id.trim() : "";
    if (!allowedBundles.has(bundleId)) {
      totalRejected++;
      return jsonResponse({ ok: false, error: "bundle_id_not_allowed" }, 400);
    }

    const notif = body.notification;
    if (!notif || typeof notif !== "object" || Array.isArray(notif)) {
      return jsonResponse({ ok: false, error: "notification_required" }, 400);
    }
    const notifObj = notif as Record<string, unknown>;
    for (const key of Object.keys(notifObj)) {
      if (!ALLOWED_NOTIFICATION_KEYS.has(key)) {
        totalRejected++;
        return jsonResponse({ ok: false, error: "unexpected_notification_field", field: key }, 400);
      }
    }

    const kind = typeof notifObj.kind === "string" ? notifObj.kind : "";
    if (!ALLOWED_KINDS.has(kind)) {
      return jsonResponse({ ok: false, error: "invalid_notification_kind" }, 400);
    }
    const networkId = typeof notifObj.network_id === "string" ? notifObj.network_id.trim() : "";
    const conversationId = typeof notifObj.conversation_id === "string" ? notifObj.conversation_id.trim() : "";
    const messageId = typeof notifObj.message_id === "string" ? notifObj.message_id.trim() : "";
    const senderName = typeof notifObj.sender_name === "string" ? notifObj.sender_name.trim() : "";
    const taskId = typeof notifObj.task_id === "string" && notifObj.task_id.trim() ? notifObj.task_id.trim() : undefined;
    const unread = typeof notifObj.unread === "number" && Number.isInteger(notifObj.unread) && notifObj.unread >= 0
      ? notifObj.unread
      : 1;
    const locale = typeof notifObj.locale === "string" ? notifObj.locale : "zh-CN";
    const soundEnabled = notifObj.sound_enabled !== false;

    if (!networkId || !conversationId || !messageId) {
      return jsonResponse({ ok: false, error: "missing_routing_fields" }, 400);
    }
    if (senderName.length > MAX_SENDER_NAME_LEN) {
      return jsonResponse({ ok: false, error: "sender_name_too_long" }, 400);
    }

    const targets = body.targets;
    if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_TARGETS_PER_REQUEST) {
      return jsonResponse({ ok: false, error: "invalid_targets" }, 400);
    }

    const validatedTargets: Array<{ device_token: string; apns_env: ApnsEnvironment }> = [];
    for (const t of targets) {
      if (!t || typeof t !== "object" || Array.isArray(t)) {
        return jsonResponse({ ok: false, error: "invalid_target_item" }, 400);
      }
      const item = t as Record<string, unknown>;
      const tok = typeof item.device_token === "string" ? item.device_token.trim() : "";
      const env = item.apns_env === "sandbox" ? "sandbox" : item.apns_env === "production" ? "production" : null;
      if (!DEVICE_TOKEN_RE.test(tok) || !env) {
        return jsonResponse({ ok: false, error: "invalid_device_token" }, 400);
      }
      validatedTargets.push({ device_token: tok, apns_env: env });
    }

    // 4. Hub-level rate limits
    const privileged = isPrivilegedRequest(req);
    const hubMinCap = privileged ? limits.privilegedHubPerMin : limits.hubPerMin;
    const hubDayCap = privileged ? limits.privilegedHubPerDay : limits.hubPerDay;
    if (
      !hubMinLimiter.checkAndRecord(hubIdHdr, hubMinCap, 60_000, nowMs, validatedTargets.length) ||
      !hubDayLimiter.checkAndRecord(hubIdHdr, hubDayCap, 86_400_000, nowMs, validatedTargets.length)
    ) {
      return jsonResponse(
        { ok: false, error: "hub_rate_limited", message: "Hub 推送频率超限，请稍后重试。" },
        429,
        { "retry-after": "60" },
      );
    }

    // 5. Build zero-content APNs payload
    const alert = formatAlertCopy(senderName, locale);
    const threadId =
      typeof body.thread_id === "string" && body.thread_id.trim()
        ? body.thread_id.trim().slice(0, 128)
        : `anet:${networkId}:${kind}:${conversationId}`.slice(0, 128);
    const collapseId =
      typeof body.collapse_id === "string" && body.collapse_id.trim()
        ? body.collapse_id.trim().slice(0, 64)
        : threadId.slice(0, 64);

    const apnsPayload: Record<string, unknown> = {
      aps: {
        alert,
        badge: unread,
        ...(soundEnabled ? { sound: "default" } : {}),
        "thread-id": threadId,
      },
      v: 1,
      kind,
      network_id: networkId,
      conversation_id: conversationId,
      sender_name: senderName,
      message_id: messageId,
      ...(taskId ? { task_id: taskId } : {}),
      collapse_id: collapseId,
    };

    const expirationUnixSec = Math.floor(nowMs / 1000) + APNS_EXPIRATION_TTL_SEC;
    const senderHash = hashTag(senderName || "-");
    const convHash = hashTag(conversationId);

    // 6. Dispatch per target with per-device_token rate limiting
    const results: ApnsDeliveryResult[] = [];
    for (const target of validatedTargets) {
      const tokenHash = hashTag(target.device_token);
      const tokenAllowed =
        tokenMinLimiter.checkAndRecord(target.device_token, limits.tokenPerMin, 60_000, nowMs) &&
        tokenDayLimiter.checkAndRecord(target.device_token, limits.tokenPerDay, 86_400_000, nowMs);
      if (!tokenAllowed) {
        results.push({
          device_token: target.device_token,
          status: "retryable",
          reason: "token_rate_limited",
          retry_after_sec: 60,
        });
        log({
          event: "apns_token_rate_limited",
          hub_id: hubIdHdr,
          sender_hash: senderHash,
          conv_hash: convHash,
          token_hash: tokenHash,
          status: "retryable",
          reason: "token_rate_limited",
        });
        continue;
      }

      const res = await transport.send({
        deviceToken: target.device_token,
        env: target.apns_env,
        bundleId,
        collapseId,
        expirationUnixSec,
        payload: apnsPayload,
      });
      results.push(res);

      const isInvalid = res.status === "invalid_token";
      if (isInvalid) totalInvalid++;
      else if (res.status === "sent") totalSent++;
      recordOutcome(hubIdHdr, isInvalid, nowMs);

      log({
        event: "apns_delivery",
        hub_id: hubIdHdr,
        sender_hash: senderHash,
        conv_hash: convHash,
        token_hash: tokenHash,
        status: res.status,
        ...(res.reason ? { reason: res.reason } : {}),
      });
    }

    return jsonResponse({ ok: true, results }, 200);
  }

  return {
    isConfigured,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/health" && req.method === "GET") {
        return jsonResponse({
          ok: true,
          configured: isConfigured(),
          status: isConfigured() ? "ready" : "unconfigured",
          registered_hubs: hubs.size,
        });
      }
      if (url.pathname === "/v1/hubs/register" && req.method === "POST") {
        return handleRegister(req);
      }
      if (url.pathname === "/v1/apns/send" && req.method === "POST") {
        return handleSend(req);
      }
      return jsonResponse({ ok: false, error: "not_found" }, 404);
    },
    stats() {
      return {
        configured: isConfigured(),
        registered_hubs: hubs.size,
        total_sent: totalSent,
        total_invalid: totalInvalid,
        total_rejected: totalRejected,
      };
    },
    close() {
      transport?.close();
      db?.close();
    },
  };
}
