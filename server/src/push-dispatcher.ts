import crypto from "node:crypto";
import { db } from "./db.js";
import {
  computeUserUnreadBadge,
  DEFAULT_IOS_BUNDLE_ID,
  deletePushDevicesByToken,
  listActivePushDevicesForUser,
  shouldPushToDevice,
  type PushConversationKind,
  type PushDeviceRecord,
} from "./push-devices.js";

export const MAX_PUSH_QUEUE_SIZE = 2000;
const DEFAULT_RELAY_TIMEOUT_MS = 3000;
const DEFAULT_RETRY_DELAYS_MS = [1000, 4000, 16_000];
const DEFAULT_CIRCUIT_FAIL_THRESHOLD = 10;
const DEFAULT_CIRCUIT_OPEN_MS = 60_000;
const LOG_THROTTLE_MS = 60_000;

export type PushHealthStatus = "disabled" | "ready" | "unconfigured" | "degraded";

export type PushStatusSnapshot = {
  enabled: boolean;
  ios_apns: boolean;
  status: PushHealthStatus;
  message: string;
  data_boundary_notice: string;
  queue_depth: number;
  circuit_open: boolean;
  stats: {
    enqueued: number;
    coalesced: number;
    dropped_overflow: number;
    skipped_desktop_active: number;
    skipped_prefs: number;
    sent: number;
    invalid_pruned: number;
    failed: number;
  };
};

type PushJob = {
  coalesceKey: string;
  userId: string;
  username?: string | null;
  networkId: string;
  kind: PushConversationKind;
  conversationId: string;
  senderName: string;
  messageId: string;
  taskId?: string | null;
  enqueuedAtMs: number;
};

type HubRelayIdentity = {
  hubId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  registeredUrl: string;
};

export type PushDispatcherRuntimeConfig = {
  enabled?: boolean;
  relayUrl?: string;
  relayKey?: string;
  skipIfDesktopActiveSec?: number;
  maxQueueSize?: number;
  timeoutMs?: number;
  retryDelaysMs?: number[];
  circuitFailThreshold?: number;
  circuitOpenMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
  logger?: (level: "info" | "warn", msg: string) => void;
};

let overrideConfig: PushDispatcherRuntimeConfig | null = null;

function readConfig(): Required<
  Pick<
    PushDispatcherRuntimeConfig,
    | "enabled"
    | "relayUrl"
    | "relayKey"
    | "skipIfDesktopActiveSec"
    | "maxQueueSize"
    | "timeoutMs"
    | "retryDelaysMs"
    | "circuitFailThreshold"
    | "circuitOpenMs"
    | "fetchFn"
    | "now"
    | "logger"
  >
> {
  const envUrl = (process.env.ANET_PUSH_RELAY_URL ?? "").trim().replace(/\/+$/, "");
  const envEnabledRaw = (process.env.ANET_PUSH_ENABLED ?? "").trim().toLowerCase();
  const envExplicitOff = envEnabledRaw === "0" || envEnabledRaw === "false" || envEnabledRaw === "off";
  const envKey = (process.env.ANET_PUSH_RELAY_KEY ?? "").trim();
  const envDesktopSkip = Number.parseInt(process.env.ANET_PUSH_SKIP_IF_DESKTOP_ACTIVE_SEC ?? "0", 10);

  const relayUrl = (overrideConfig?.relayUrl ?? envUrl).trim().replace(/\/+$/, "");
  const enabled =
    overrideConfig?.enabled !== undefined
      ? overrideConfig.enabled && relayUrl.length > 0
      : !envExplicitOff && relayUrl.length > 0;

  return {
    enabled,
    relayUrl,
    relayKey: overrideConfig?.relayKey ?? envKey,
    skipIfDesktopActiveSec:
      overrideConfig?.skipIfDesktopActiveSec ??
      (Number.isFinite(envDesktopSkip) && envDesktopSkip > 0 ? envDesktopSkip : 0),
    maxQueueSize: overrideConfig?.maxQueueSize ?? MAX_PUSH_QUEUE_SIZE,
    timeoutMs: overrideConfig?.timeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS,
    retryDelaysMs: overrideConfig?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
    circuitFailThreshold: overrideConfig?.circuitFailThreshold ?? DEFAULT_CIRCUIT_FAIL_THRESHOLD,
    circuitOpenMs: overrideConfig?.circuitOpenMs ?? DEFAULT_CIRCUIT_OPEN_MS,
    fetchFn: overrideConfig?.fetchFn ?? fetch,
    now: overrideConfig?.now ?? (() => Date.now()),
    logger:
      overrideConfig?.logger ??
      ((level, msg) => {
        if (level === "warn") console.warn(`[push] ${msg}`);
        else console.log(`[push] ${msg}`);
      }),
  };
}

// ── State (bounded in-memory queue + circuit breaker + desktop activity hook) ──
const queue: PushJob[] = [];
const queueIndexByKey = new Map<string, PushJob>();
let draining = false;
let drainScheduled = false;

const lastDesktopActivityMs = new Map<string, number>();

let consecutiveFailures = 0;
let circuitOpenUntilMs = 0;
let lastStatus: PushHealthStatus = "ready";
let lastStatusMessage = "";
const lastLoggedAtByKey = new Map<string, number>();

let registerInFlight: Promise<boolean> | null = null;
let cachedIdentity: HubRelayIdentity | null = null;

const stats = {
  enqueued: 0,
  coalesced: 0,
  dropped_overflow: 0,
  skipped_desktop_active: 0,
  skipped_prefs: 0,
  sent: 0,
  invalid_pruned: 0,
  failed: 0,
};

function logThrottled(key: string, level: "info" | "warn", message: string): void {
  const cfg = readConfig();
  const nowMs = cfg.now();
  const prev = lastLoggedAtByKey.get(key) ?? 0;
  if (nowMs - prev < LOG_THROTTLE_MS) return;
  lastLoggedAtByKey.set(key, nowMs);
  cfg.logger(level, message);
}

/**
 * Record recent desktop/web activity for a user (hook for revision #4).
 * Default suppression window is 0 (OFF); enabling ANET_PUSH_SKIP_IF_DESKTOP_ACTIVE_SEC=120
 * skips iOS pushes while the user was active on desktop within 2 minutes.
 */
export function recordDesktopActivity(userId: string, nowMs?: number): void {
  if (!userId) return;
  const ts = nowMs ?? readConfig().now();
  lastDesktopActivityMs.set(userId, ts);
  if (lastDesktopActivityMs.size > 10_000) {
    // Keep map bounded on huge hubs
    const cutoff = ts - 3600_000;
    for (const [uid, t] of lastDesktopActivityMs) {
      if (t < cutoff) lastDesktopActivityMs.delete(uid);
    }
  }
}

export function isDesktopRecentlyActive(userId: string, nowMs?: number): boolean {
  const cfg = readConfig();
  if (cfg.skipIfDesktopActiveSec <= 0) return false;
  const last = lastDesktopActivityMs.get(userId);
  if (last === undefined) return false;
  const ts = nowMs ?? cfg.now();
  return ts - last <= cfg.skipIfDesktopActiveSec * 1000;
}

export function getPushStatus(): PushStatusSnapshot {
  const cfg = readConfig();
  const nowMs = cfg.now();
  const circuitOpen = circuitOpenUntilMs > nowMs;
  const dataBoundaryNotice =
    "仅经官方中转发送发送方展示名、未读数与会话 ID，消息正文绝不出 Hub；管理员可设置 ANET_PUSH_ENABLED=0 一键关闭推送。";

  if (!cfg.enabled) {
    return {
      enabled: false,
      ios_apns: false,
      status: "disabled",
      message:
        "未启用 iOS 后台推送，手机切后台后不会收到系统推送，消息收发不受影响。如需开启请配置 ANET_PUSH_RELAY_URL（或设置 ANET_PUSH_ENABLED=0 保持关闭）。",
      data_boundary_notice: dataBoundaryNotice,
      queue_depth: queue.length,
      circuit_open: false,
      stats: { ...stats },
    };
  }

  let status: PushHealthStatus = lastStatus;
  let message = lastStatusMessage;
  if (circuitOpen && status !== "unconfigured") {
    status = "degraded";
    message =
      "推送中转暂时不可用，手机后台通知不会响，消息收发不受影响。系统将自动重试恢复，或在 Hub 设置 ANET_PUSH_ENABLED=0 关闭推送。";
  } else if (status === "ready" || !message) {
    status = "ready";
    message =
      "iOS 后台推送已就绪。仅向官方中转发送展示名、未读数与会话 ID，消息正文不出 Hub。";
  }

  return {
    enabled: true,
    ios_apns: status === "ready",
    status,
    message,
    data_boundary_notice: dataBoundaryNotice,
    queue_depth: queue.length,
    circuit_open: circuitOpen,
    stats: { ...stats },
  };
}

function getOrCreateHubIdentity(): HubRelayIdentity {
  if (cachedIdentity) return cachedIdentity;
  const existing = db.get<{
    hub_id: string;
    public_key_pem: string;
    private_key_pem: string;
    registered_url: string;
  }>("SELECT hub_id, public_key_pem, private_key_pem, registered_url FROM push_relay_identity WHERE id = 1");

  if (existing) {
    cachedIdentity = {
      hubId: existing.hub_id,
      publicKeyPem: existing.public_key_pem,
      privateKeyPem: existing.private_key_pem,
      registeredUrl: existing.registered_url ?? "",
    };
    return cachedIdentity;
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const hubId = `hub_${crypto.randomBytes(8).toString("hex")}`;
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const nowIso = new Date(readConfig().now()).toISOString();

  db.run(
    `INSERT INTO push_relay_identity (id, hub_id, public_key_pem, private_key_pem, registered_url, created_at, updated_at)
     VALUES (1, ?1, ?2, ?3, '', ?4, ?5)
     ON CONFLICT(id) DO NOTHING`,
    [hubId, publicKeyPem, privateKeyPem, nowIso, nowIso],
  );
  const reread = db.get<{
    hub_id: string;
    public_key_pem: string;
    private_key_pem: string;
    registered_url: string;
  }>("SELECT hub_id, public_key_pem, private_key_pem, registered_url FROM push_relay_identity WHERE id = 1")!;

  cachedIdentity = {
    hubId: reread.hub_id,
    publicKeyPem: reread.public_key_pem,
    privateKeyPem: reread.private_key_pem,
    registeredUrl: reread.registered_url ?? "",
  };
  return cachedIdentity;
}

function setRegisteredUrl(url: string): void {
  const nowIso = new Date(readConfig().now()).toISOString();
  db.run("UPDATE push_relay_identity SET registered_url = ?1, updated_at = ?2 WHERE id = 1", [url, nowIso]);
  if (cachedIdentity) cachedIdentity.registeredUrl = url;
}

async function ensureHubRegistered(cfg: ReturnType<typeof readConfig>): Promise<boolean> {
  const identity = getOrCreateHubIdentity();
  if (identity.registeredUrl === cfg.relayUrl) return true;
  if (registerInFlight) return registerInFlight;

  registerInFlight = (async () => {
    try {
      const res = await cfg.fetchFn(`${cfg.relayUrl}/v1/hubs/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hub_id: identity.hubId,
          public_key_pem: identity.publicKeyPem,
        }),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      if (res.ok) {
        setRegisteredUrl(cfg.relayUrl);
        return true;
      }
      lastStatus = "degraded";
      lastStatusMessage =
        "推送中转注册失败，手机后台通知暂时不会响，消息收发不受影响。系统将自动重试，或在 Hub 设置 ANET_PUSH_ENABLED=0 关闭推送。";
      logThrottled("register_failed", "warn", `${lastStatusMessage} (HTTP ${res.status})`);
      return false;
    } catch {
      lastStatus = "degraded";
      lastStatusMessage =
        "推送中转暂时不可用，手机后台通知不会响，消息收发不受影响。系统将自动重试恢复，或在 Hub 设置 ANET_PUSH_ENABLED=0 关闭推送。";
      logThrottled("register_network_err", "warn", lastStatusMessage);
      return false;
    } finally {
      registerInFlight = null;
    }
  })();

  return registerInFlight;
}

function buildSignatureHeaders(
  identity: HubRelayIdentity,
  path: string,
  rawBody: string,
  nowMs: number,
  idempotencyKey: string,
  relayKey: string,
): Record<string, string> {
  const tsSec = String(Math.floor(nowMs / 1000));
  const bodyHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
  const signingMsg = `POST\n${path}\n${tsSec}\n${bodyHash}`;
  const privateKey = crypto.createPrivateKey(identity.privateKeyPem);
  const sig = crypto.sign(null, Buffer.from(signingMsg, "utf8"), privateKey).toString("base64");
  return {
    "content-type": "application/json",
    "x-anet-hub-id": identity.hubId,
    "x-anet-timestamp": tsSec,
    "x-anet-signature": sig,
    "x-idempotency-key": idempotencyKey,
    ...(relayKey ? { "x-anet-relay-key": relayKey } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jitteredDelay(baseMs: number): number {
  const factor = 0.8 + Math.random() * 0.4; // +/- 20%
  return Math.max(0, Math.round(baseMs * factor));
}

function recordRelaySuccess(): void {
  consecutiveFailures = 0;
  circuitOpenUntilMs = 0;
  lastStatus = "ready";
  lastStatusMessage =
    "iOS 后台推送已就绪。仅向官方中转发送展示名、未读数与会话 ID，消息正文不出 Hub。";
}

function recordRelayFailure(cfg: ReturnType<typeof readConfig>, unconfigured = false): void {
  consecutiveFailures++;
  if (unconfigured) {
    lastStatus = "unconfigured";
    lastStatusMessage =
      "推送中转尚未配置 Apple APNs 密钥，手机后台通知不会响，消息收发不受影响。待中转密钥配置完成后会自动恢复，或在 Hub 设置 ANET_PUSH_ENABLED=0 关闭推送。";
    logThrottled("relay_unconfigured", "warn", lastStatusMessage);
  } else {
    lastStatus = "degraded";
    lastStatusMessage =
      "推送中转暂时不可用，手机后台通知不会响，消息收发不受影响。系统将自动重试恢复，或在 Hub 设置 ANET_PUSH_ENABLED=0 关闭推送。";
    logThrottled("relay_degraded", "warn", lastStatusMessage);
  }

  if (consecutiveFailures >= cfg.circuitFailThreshold) {
    circuitOpenUntilMs = cfg.now() + cfg.circuitOpenMs;
    logThrottled(
      "circuit_open",
      "warn",
      `推送中转连续失败 ${consecutiveFailures} 次，已进入 ${Math.round(cfg.circuitOpenMs / 1000)}s 熔断保护；手机后台通知暂停，消息收发不受影响。`,
    );
  }
}

async function sendBatchToRelay(
  cfg: ReturnType<typeof readConfig>,
  job: PushJob,
  devices: PushDeviceRecord[],
  unread: number,
): Promise<void> {
  const nowMs = cfg.now();
  if (circuitOpenUntilMs > nowMs) {
    stats.failed += devices.length;
    return;
  }

  const registered = await ensureHubRegistered(cfg);
  if (!registered) {
    recordRelayFailure(cfg, false);
    stats.failed += devices.length;
    return;
  }

  const identity = getOrCreateHubIdentity();
  const locale = devices[0]?.locale || "zh-CN";
  const soundEnabled = devices.some((d) => d.prefs.sound_enabled !== false);
  const bundleId = devices[0]?.bundle_id || DEFAULT_IOS_BUNDLE_ID;
  const threadId = `anet:${job.networkId}:${job.kind}:${job.conversationId}`.slice(0, 128);
  const collapseId = threadId.slice(0, 64);

  let pendingTargets = devices.map((d) => ({
    device_token: d.device_token,
    apns_env: d.apns_env,
  }));

  const maxAttempts = cfg.retryDelaysMs.length + 1;
  let retriedRegistration = false;

  for (let attempt = 0; attempt < maxAttempts && pendingTargets.length > 0; attempt++) {
    const payload = {
      hub_id: identity.hubId,
      event_id: job.messageId,
      bundle_id: bundleId,
      collapse_id: collapseId,
      thread_id: threadId,
      notification: {
        kind: job.kind,
        network_id: job.networkId,
        conversation_id: job.conversationId,
        sender_name: job.senderName.trim().slice(0, 40),
        message_id: job.messageId,
        ...(job.taskId ? { task_id: job.taskId } : {}),
        unread,
        locale,
        sound_enabled: soundEnabled,
      },
      targets: pendingTargets.slice(0, 50),
    };

    const rawBody = JSON.stringify(payload);
    const idempotencyKey = `${job.messageId}:${attempt}`;
    const headers = buildSignatureHeaders(
      identity,
      "/v1/apns/send",
      rawBody,
      cfg.now(),
      idempotencyKey,
      cfg.relayKey,
    );

    try {
      const res = await cfg.fetchFn(`${cfg.relayUrl}/v1/apns/send`, {
        method: "POST",
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });

      if (res.status === 503) {
        let errCode = "";
        try {
          const j = (await res.json()) as { error?: string };
          errCode = j.error ?? "";
        } catch {
          // ignore
        }
        recordRelayFailure(cfg, errCode === "push_not_configured");
        if (errCode === "push_not_configured") {
          stats.failed += pendingTargets.length;
          return; // No point retrying 3x synchronously when relay has no .p8 key
        }
        if (attempt < cfg.retryDelaysMs.length) {
          await sleep(jitteredDelay(cfg.retryDelaysMs[attempt]));
          continue;
        }
        stats.failed += pendingTargets.length;
        return;
      }

      if (res.status === 401 && !retriedRegistration) {
        let errCode = "";
        try {
          const j = (await res.json()) as { error?: string };
          errCode = j.error ?? "";
        } catch {
          // ignore
        }
        if (errCode === "unknown_hub_id") {
          retriedRegistration = true;
          setRegisteredUrl("");
          const ok = await ensureHubRegistered(cfg);
          if (ok) continue;
        }
        stats.failed += pendingTargets.length;
        return;
      }

      if (res.status === 429 || res.status >= 500) {
        recordRelayFailure(cfg, false);
        if (attempt < cfg.retryDelaysMs.length) {
          const retryAfterHdr = res.headers.get("retry-after");
          const retryAfterMs = retryAfterHdr ? Number.parseInt(retryAfterHdr, 10) * 1000 : NaN;
          const delayMs =
            Number.isFinite(retryAfterMs) && retryAfterMs > 0
              ? Math.min(retryAfterMs, cfg.retryDelaysMs[attempt] * 2)
              : jitteredDelay(cfg.retryDelaysMs[attempt]);
          await sleep(delayMs);
          continue;
        }
        stats.failed += pendingTargets.length;
        return;
      }

      if (res.status >= 400 && res.status < 500) {
        // Non-retryable client error
        stats.failed += pendingTargets.length;
        return;
      }

      const json = (await res.json()) as {
        ok?: boolean;
        results?: Array<{
          device_token: string;
          status: string;
          reason?: string;
          retry_after_sec?: number;
        }>;
      };
      recordRelaySuccess();

      const nextRetry: typeof pendingTargets = [];
      let maxRetryAfterSec = 0;

      for (const item of json.results ?? []) {
        if (item.status === "sent") {
          stats.sent++;
        } else if (item.status === "invalid_token") {
          const deleted = deletePushDevicesByToken("ios", item.device_token);
          stats.invalid_pruned += deleted;
        } else if (item.status === "retryable") {
          const orig = pendingTargets.find((t) => t.device_token === item.device_token);
          if (orig) nextRetry.push(orig);
          if (typeof item.retry_after_sec === "number" && item.retry_after_sec > maxRetryAfterSec) {
            maxRetryAfterSec = item.retry_after_sec;
          }
        } else {
          stats.failed++;
        }
      }

      pendingTargets = nextRetry;
      if (pendingTargets.length > 0 && attempt < cfg.retryDelaysMs.length) {
        const delayMs =
          maxRetryAfterSec > 0
            ? Math.min(maxRetryAfterSec * 1000, cfg.retryDelaysMs[attempt] * 2)
            : jitteredDelay(cfg.retryDelaysMs[attempt]);
        await sleep(delayMs);
      } else if (pendingTargets.length > 0) {
        stats.failed += pendingTargets.length;
      }
    } catch {
      recordRelayFailure(cfg, false);
      if (attempt < cfg.retryDelaysMs.length) {
        await sleep(jitteredDelay(cfg.retryDelaysMs[attempt]));
        continue;
      }
      stats.failed += pendingTargets.length;
      return;
    }
  }
}

async function processJob(job: PushJob): Promise<void> {
  const cfg = readConfig();
  if (!cfg.enabled) return;

  if (isDesktopRecentlyActive(job.userId, cfg.now())) {
    stats.skipped_desktop_active++;
    return;
  }

  const devices = listActivePushDevicesForUser(job.userId, job.networkId);
  if (devices.length === 0) return;

  const nowMs = cfg.now();
  const eligible: PushDeviceRecord[] = [];
  for (const d of devices) {
    const verdict = shouldPushToDevice(d, {
      kind: job.kind,
      conversationId: job.conversationId,
      senderName: job.senderName,
      nowMs,
    });
    if (verdict.allow) {
      eligible.push(d);
    } else {
      stats.skipped_prefs++;
    }
  }
  if (eligible.length === 0) return;

  const unread = computeUserUnreadBadge(job.userId, job.networkId, job.username);
  // Group by bundle_id + locale so every batch shares consistent APNs headers/copy
  const batches = new Map<string, PushDeviceRecord[]>();
  for (const d of eligible) {
    const k = `${d.bundle_id}|${d.locale}`;
    const arr = batches.get(k) ?? [];
    arr.push(d);
    batches.set(k, arr);
  }
  for (const group of batches.values()) {
    for (let i = 0; i < group.length; i += 50) {
      await sendBatchToRelay(cfg, job, group.slice(i, i + 50), unread);
    }
  }
}

function scheduleDrain(): void {
  if (draining || drainScheduled) return;
  drainScheduled = true;
  setTimeout(() => {
    drainScheduled = false;
    void drainQueue();
  }, 0);
}

async function drainQueue(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      if (queueIndexByKey.get(job.coalesceKey) === job) {
        queueIndexByKey.delete(job.coalesceKey);
      }
      try {
        await processJob(job);
      } catch {
        stats.failed++;
      }
    }
  } finally {
    draining = false;
    if (queue.length > 0) scheduleDrain();
  }
}

/**
 * O(1) non-blocking enqueue called AFTER DB transaction commit.
 * Never awaits network I/O and never throws onto the Hub messaging path.
 */
export function enqueuePushEvent(input: {
  userId: string;
  username?: string | null;
  networkId: string;
  kind: PushConversationKind;
  conversationId: string;
  senderName: string;
  messageId: string;
  taskId?: string | null;
}): boolean {
  try {
    const cfg = readConfig();
    if (!cfg.enabled) return false;
    if (!input.userId || !input.networkId || !input.conversationId || !input.messageId) return false;

    const nowMs = cfg.now();
    if (isDesktopRecentlyActive(input.userId, nowMs)) {
      stats.skipped_desktop_active++;
      return false;
    }

    const coalesceKey = `${input.userId}|${input.networkId}|${input.kind}|${input.conversationId}`;
    const existing = queueIndexByKey.get(coalesceKey);
    if (existing) {
      existing.messageId = input.messageId;
      existing.taskId = input.taskId ?? existing.taskId;
      existing.senderName = input.senderName;
      existing.enqueuedAtMs = nowMs;
      stats.coalesced++;
      scheduleDrain();
      return true;
    }

    if (queue.length >= cfg.maxQueueSize) {
      const evicted = queue.shift();
      if (evicted && queueIndexByKey.get(evicted.coalesceKey) === evicted) {
        queueIndexByKey.delete(evicted.coalesceKey);
      }
      stats.dropped_overflow++;
    }

    const job: PushJob = {
      coalesceKey,
      userId: input.userId,
      username: input.username,
      networkId: input.networkId,
      kind: input.kind,
      conversationId: input.conversationId,
      senderName: input.senderName,
      messageId: input.messageId,
      taskId: input.taskId,
      enqueuedAtMs: nowMs,
    };
    queue.push(job);
    queueIndexByKey.set(coalesceKey, job);
    stats.enqueued++;
    scheduleDrain();
    return true;
  } catch {
    return false;
  }
}

// ── High-level post-commit hooks for the 4 human-facing Hub paths ──

export function notifyHumanDmPush(params: {
  networkId: string;
  targetUserId: string;
  targetUsername?: string | null;
  senderUserId: string;
  senderUsername: string;
  messageId: string;
}): void {
  enqueuePushEvent({
    userId: params.targetUserId,
    username: params.targetUsername,
    networkId: params.networkId,
    kind: "human_dm",
    conversationId: params.senderUserId,
    senderName: params.senderUsername,
    messageId: params.messageId,
  });
}

export function notifyGroupMessagePush(params: {
  networkId: string;
  groupId: string;
  groupName: string;
  senderUserId: string;
  senderUsername: string;
  memberUserIds: Iterable<string>;
  messageId: string;
}): void {
  const cfg = readConfig();
  if (!cfg.enabled) return; // Fast zero-overhead exit when push is off
  const displaySender = params.groupName
    ? `${params.senderUsername}（${params.groupName}）`.slice(0, 40)
    : params.senderUsername;
  for (const uid of params.memberUserIds) {
    if (!uid || uid === params.senderUserId) continue; // Never push sender's own message
    enqueuePushEvent({
      userId: uid,
      networkId: params.networkId,
      kind: "group_message",
      conversationId: params.groupId,
      senderName: displaySender,
      messageId: params.messageId,
    });
  }
}

export function notifyDesktopMessagePush(params: {
  networkId: string;
  targetUserId: string;
  targetUsername?: string | null;
  fromSession: string;
  messageId: string;
}): void {
  enqueuePushEvent({
    userId: params.targetUserId,
    username: params.targetUsername,
    networkId: params.networkId,
    kind: "desktop_message",
    conversationId: params.fromSession,
    senderName: params.fromSession,
    messageId: params.messageId,
  });
}

export function notifyAgentReplyPush(params: {
  networkId: string | null | undefined;
  recipientAlias: string;
  recipientIsAgent: boolean;
  fromAgent: string;
  messageId: string;
  taskId?: string | null;
}): void {
  // Strictly NEVER push agent-to-agent messages
  if (params.recipientIsAgent) return;
  if (!params.networkId || !params.recipientAlias) return;
  if (!readConfig().enabled) return;
  try {
    // Only resolve human users who are members of this network
    const human = db.get<{ user_id: string; username: string }>(
      `SELECT u.user_id, u.username
       FROM users u
       JOIN network_members nm ON nm.user_id = u.user_id AND nm.network_id = ?2
       WHERE u.username = ?1`,
      params.recipientAlias,
      params.networkId,
    );
    if (!human) return;
    enqueuePushEvent({
      userId: human.user_id,
      username: human.username,
      networkId: params.networkId,
      kind: "agent_reply",
      conversationId: params.fromAgent,
      senderName: params.fromAgent,
      messageId: params.messageId,
      taskId: params.taskId ?? null,
    });
  } catch {
    // Never disrupt send_reply
  }
}

// ── Test helpers ──
export const __PUSH_DISPATCHER_INTERNALS_FOR_TEST = {
  configure(cfg: PushDispatcherRuntimeConfig | null) {
    overrideConfig = cfg;
  },
  reset() {
    overrideConfig = null;
    queue.length = 0;
    queueIndexByKey.clear();
    draining = false;
    drainScheduled = false;
    lastDesktopActivityMs.clear();
    consecutiveFailures = 0;
    circuitOpenUntilMs = 0;
    lastStatus = "ready";
    lastStatusMessage = "";
    lastLoggedAtByKey.clear();
    registerInFlight = null;
    cachedIdentity = null;
    stats.enqueued = 0;
    stats.coalesced = 0;
    stats.dropped_overflow = 0;
    stats.skipped_desktop_active = 0;
    stats.skipped_prefs = 0;
    stats.sent = 0;
    stats.invalid_pruned = 0;
    stats.failed = 0;
  },
  async flush(): Promise<void> {
    await drainQueue();
  },
  queueDepth(): number {
    return queue.length;
  },
};
