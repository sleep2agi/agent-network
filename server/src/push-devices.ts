import crypto from "node:crypto";
import { db } from "./db.js";

export const DEFAULT_IOS_BUNDLE_ID = "top.vansin.agentnetwork";
const DEVICE_TOKEN_RE = /^[a-fA-F0-9]{64,200}$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export type PushPlatform = "ios";
export type ApnsEnv = "production" | "sandbox";
export type PushConversationKind =
  | "agent_reply"
  | "desktop_message"
  | "human_dm"
  | "group_message";

export type PushQuietHours = {
  enabled: boolean;
  start: string;
  end: string;
  tz_offset_minutes: number;
};

export type PushDevicePrefs = {
  sound_enabled: boolean;
  group_notifications: boolean;
  muted_agents: string[];
  muted_groups: string[];
  muted_dms: string[];
  quiet_hours: PushQuietHours;
};

export const DEFAULT_PUSH_PREFS: PushDevicePrefs = {
  sound_enabled: true,
  group_notifications: true,
  muted_agents: [],
  muted_groups: [],
  muted_dms: [],
  quiet_hours: {
    enabled: false,
    start: "22:00",
    end: "08:00",
    tz_offset_minutes: 480,
  },
};

export type PushDeviceInput = {
  platform: PushPlatform;
  device_token: string;
  bundle_id: string;
  apns_env: ApnsEnv;
  device_id: string;
  network_id: string | null;
  enabled: boolean;
  show_preview: boolean;
  locale: string;
  prefs: PushDevicePrefs;
};

export type PushDeviceRecord = {
  device_key: string;
  user_id: string;
  session_token_id: string | null;
  network_id: string | null;
  platform: PushPlatform;
  device_token: string;
  bundle_id: string;
  apns_env: ApnsEnv;
  device_id: string;
  show_preview: boolean;
  enabled: boolean;
  locale: string;
  prefs: PushDevicePrefs;
  last_seen_at: string;
  created_at: string;
  updated_at: string;
};

function sanitizeStringList(raw: unknown, maxItems = 200): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 120) continue;
    out.add(trimmed);
    if (out.size >= maxItems) break;
  }
  return [...out];
}

function parseQuietHours(raw: unknown): PushQuietHours {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_PUSH_PREFS.quiet_hours };
  }
  const obj = raw as Record<string, unknown>;
  const start = typeof obj.start === "string" && HHMM_RE.test(obj.start) ? obj.start : "22:00";
  const end = typeof obj.end === "string" && HHMM_RE.test(obj.end) ? obj.end : "08:00";
  const tz =
    typeof obj.tz_offset_minutes === "number" &&
    Number.isFinite(obj.tz_offset_minutes) &&
    obj.tz_offset_minutes >= -720 &&
    obj.tz_offset_minutes <= 840
      ? Math.trunc(obj.tz_offset_minutes)
      : 480;
  return {
    enabled: obj.enabled === true,
    start,
    end,
    tz_offset_minutes: tz,
  };
}

export function parsePrefsJson(raw: string | null | undefined): PushDevicePrefs {
  if (!raw) return { ...DEFAULT_PUSH_PREFS, quiet_hours: { ...DEFAULT_PUSH_PREFS.quiet_hours } };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_PUSH_PREFS, quiet_hours: { ...DEFAULT_PUSH_PREFS.quiet_hours } };
    }
    return {
      sound_enabled: parsed.sound_enabled !== false,
      group_notifications: parsed.group_notifications !== false,
      muted_agents: sanitizeStringList(parsed.muted_agents),
      muted_groups: sanitizeStringList(parsed.muted_groups),
      muted_dms: sanitizeStringList(parsed.muted_dms),
      quiet_hours: parseQuietHours(parsed.quiet_hours),
    };
  } catch {
    return { ...DEFAULT_PUSH_PREFS, quiet_hours: { ...DEFAULT_PUSH_PREFS.quiet_hours } };
  }
}

export function validatePushDeviceInput(
  raw: unknown,
): { ok: true; value: PushDeviceInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid JSON body" };
  }
  const obj = raw as Record<string, unknown>;
  const platform = typeof obj.platform === "string" ? obj.platform.trim().toLowerCase() : "";
  if (platform !== "ios") {
    return { ok: false, error: "platform must be 'ios'" };
  }
  const deviceToken = typeof obj.device_token === "string" ? obj.device_token.trim() : "";
  if (!DEVICE_TOKEN_RE.test(deviceToken)) {
    return { ok: false, error: "device_token must be 64-200 hex characters" };
  }
  const bundleId =
    typeof obj.bundle_id === "string" && obj.bundle_id.trim()
      ? obj.bundle_id.trim().slice(0, 128)
      : DEFAULT_IOS_BUNDLE_ID;
  const apnsEnv: ApnsEnv = obj.apns_env === "sandbox" ? "sandbox" : "production";
  if (obj.apns_env !== undefined && obj.apns_env !== "production" && obj.apns_env !== "sandbox") {
    return { ok: false, error: "apns_env must be 'production' or 'sandbox'" };
  }
  const deviceId = typeof obj.device_id === "string" ? obj.device_id.trim().slice(0, 128) : "";
  const networkId =
    typeof obj.network_id === "string" && obj.network_id.trim() ? obj.network_id.trim().slice(0, 128) : null;
  const enabled = obj.enabled !== false;
  const showPreview = obj.show_preview === true; // default false
  const locale =
    typeof obj.locale === "string" && obj.locale.trim() ? obj.locale.trim().slice(0, 32) : "zh-CN";

  const prefs: PushDevicePrefs = {
    sound_enabled: obj.sound_enabled !== false,
    group_notifications: obj.group_notifications !== false,
    muted_agents: sanitizeStringList(obj.muted_agents),
    muted_groups: sanitizeStringList(obj.muted_groups),
    muted_dms: sanitizeStringList(obj.muted_dms),
    quiet_hours: parseQuietHours(obj.quiet_hours),
  };

  return {
    ok: true,
    value: {
      platform: "ios",
      device_token: deviceToken.toLowerCase(),
      bundle_id: bundleId,
      apns_env: apnsEnv,
      device_id: deviceId,
      network_id: networkId,
      enabled,
      show_preview: showPreview,
      locale,
      prefs,
    },
  };
}

function deriveDeviceKey(platform: PushPlatform, deviceToken: string): string {
  const hash = crypto.createHash("sha256").update(`${platform}:${deviceToken}`).digest("hex").slice(0, 20);
  return `pdev_${hash}`;
}

function hydrateRow(row: Record<string, unknown>): PushDeviceRecord {
  return {
    device_key: String(row.device_key),
    user_id: String(row.user_id),
    session_token_id: row.session_token_id ? String(row.session_token_id) : null,
    network_id: row.network_id ? String(row.network_id) : null,
    platform: "ios",
    device_token: String(row.device_token),
    bundle_id: String(row.bundle_id),
    apns_env: row.apns_env === "sandbox" ? "sandbox" : "production",
    device_id: String(row.device_id ?? ""),
    show_preview: Number(row.show_preview ?? 0) === 1,
    enabled: Number(row.enabled ?? 1) === 1,
    locale: String(row.locale ?? "zh-CN"),
    prefs: parsePrefsJson(typeof row.prefs_json === "string" ? row.prefs_json : null),
    last_seen_at: String(row.last_seen_at),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/**
 * Idempotent upsert on UNIQUE(platform, device_token).
 * Switching accounts on the same phone atomically rebinds the token to the new user_id + session_token_id.
 */
export function upsertPushDevice(
  userId: string,
  sessionTokenId: string | null,
  input: PushDeviceInput,
  nowMs = Date.now(),
): { device_key: string; show_preview: boolean; enabled: boolean } {
  const nowIso = new Date(nowMs).toISOString();
  const deviceKey = deriveDeviceKey(input.platform, input.device_token);
  const prefsJson = JSON.stringify(input.prefs);

  db.run(
    `INSERT INTO user_push_devices (
       device_key, user_id, session_token_id, network_id, platform, device_token,
       bundle_id, apns_env, device_id, show_preview, enabled, locale, prefs_json,
       last_seen_at, created_at, updated_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
     ON CONFLICT(platform, device_token) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       session_token_id = EXCLUDED.session_token_id,
       network_id = EXCLUDED.network_id,
       bundle_id = EXCLUDED.bundle_id,
       apns_env = EXCLUDED.apns_env,
       device_id = EXCLUDED.device_id,
       show_preview = EXCLUDED.show_preview,
       enabled = EXCLUDED.enabled,
       locale = EXCLUDED.locale,
       prefs_json = EXCLUDED.prefs_json,
       last_seen_at = EXCLUDED.last_seen_at,
       updated_at = EXCLUDED.updated_at`,
    [
      deviceKey,
      userId,
      sessionTokenId ?? null,
      input.network_id,
      input.platform,
      input.device_token,
      input.bundle_id,
      input.apns_env,
      input.device_id,
      input.show_preview ? 1 : 0,
      input.enabled ? 1 : 0,
      input.locale,
      prefsJson,
      nowIso,
      nowIso,
      nowIso,
    ],
  );

  return {
    device_key: deviceKey,
    show_preview: input.show_preview,
    enabled: input.enabled,
  };
}

/**
 * Unbind a device owned by userId (by device_token or device_id).
 */
export function removePushDevice(
  userId: string,
  params: { platform?: string; device_token?: string; device_id?: string },
): number {
  const platform = (params.platform || "ios").trim().toLowerCase();
  const token = typeof params.device_token === "string" ? params.device_token.trim().toLowerCase() : "";
  const deviceId = typeof params.device_id === "string" ? params.device_id.trim() : "";

  if (token) {
    return db.run(
      "DELETE FROM user_push_devices WHERE user_id = ?1 AND platform = ?2 AND device_token = ?3",
      [userId, platform, token],
    ).changes;
  }
  if (deviceId) {
    return db.run(
      "DELETE FROM user_push_devices WHERE user_id = ?1 AND platform = ?2 AND device_id = ?3",
      [userId, platform, deviceId],
    ).changes;
  }
  return 0;
}

/**
 * Automatically prune an invalid/unregistered APNs token reported by the push relay.
 */
export function deletePushDevicesByToken(platform: PushPlatform, deviceToken: string): number {
  return db.run(
    "DELETE FROM user_push_devices WHERE platform = ?1 AND device_token = ?2",
    [platform, deviceToken.toLowerCase()],
  ).changes;
}

/** Cascade delete when a specific login session is revoked (DELETE /api/auth/sessions/:id). */
export function deletePushDevicesBySessionToken(userId: string, sessionTokenId: string): number {
  return db.run(
    "DELETE FROM user_push_devices WHERE user_id = ?1 AND session_token_id = ?2",
    [userId, sessionTokenId],
  ).changes;
}

/** Cascade delete when revoking other sessions or changing password (keeping current session). */
export function deleteOtherPushDevicesForUser(userId: string, keepSessionTokenId?: string | null): number {
  if (keepSessionTokenId) {
    return db.run(
      "DELETE FROM user_push_devices WHERE user_id = ?1 AND (session_token_id IS NULL OR session_token_id != ?2)",
      [userId, keepSessionTokenId],
    ).changes;
  }
  return db.run("DELETE FROM user_push_devices WHERE user_id = ?1", [userId]).changes;
}

/** Cascade delete all push devices for a user (e.g. admin password reset). */
export function deleteAllPushDevicesForUser(userId: string): number {
  return db.run("DELETE FROM user_push_devices WHERE user_id = ?1", [userId]).changes;
}

/** Background sweeper for stale tokens older than maxAgeDays (default 90 days). */
export function sweepStalePushDevices(maxAgeDays = 90, nowMs = Date.now()): number {
  const cutoffIso = new Date(nowMs - maxAgeDays * 86_400_000).toISOString();
  return db.run("DELETE FROM user_push_devices WHERE last_seen_at < ?1", [cutoffIso]).changes;
}

export function listActivePushDevicesForUser(userId: string, networkId?: string | null): PushDeviceRecord[] {
  const rows = networkId
    ? db.all<Record<string, unknown>>(
        `SELECT * FROM user_push_devices
         WHERE user_id = ?1 AND enabled = 1 AND (network_id IS NULL OR network_id = ?2)
         ORDER BY updated_at DESC`,
        userId,
        networkId,
      )
    : db.all<Record<string, unknown>>(
        `SELECT * FROM user_push_devices
         WHERE user_id = ?1 AND enabled = 1
         ORDER BY updated_at DESC`,
        userId,
      );
  return rows.map(hydrateRow);
}

export function listAllPushDevicesForUser(userId: string): PushDeviceRecord[] {
  return db
    .all<Record<string, unknown>>(
      "SELECT * FROM user_push_devices WHERE user_id = ?1 ORDER BY updated_at DESC",
      userId,
    )
    .map(hydrateRow);
}

function clockToMinutes(hhmm: string): number {
  const m = HHMM_RE.exec(hhmm);
  if (!m) return 0;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isInQuietHours(quiet: PushQuietHours, nowMs = Date.now()): boolean {
  if (!quiet.enabled) return false;
  const localMs = nowMs + quiet.tz_offset_minutes * 60_000;
  const d = new Date(localMs);
  const currentMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  const startMin = clockToMinutes(quiet.start);
  const endMin = clockToMinutes(quiet.end);
  if (startMin === endMin) return false;
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  // Overnight quiet window (e.g. 22:00 -> 08:00)
  return currentMin >= startMin || currentMin < endMin;
}

/**
 * Check device's synced NotifySettings before pushing.
 */
export function shouldPushToDevice(
  device: PushDeviceRecord,
  event: {
    kind: PushConversationKind;
    conversationId: string;
    senderName: string;
    nowMs?: number;
  },
): { allow: true } | { allow: false; reason: string } {
  if (!device.enabled) return { allow: false, reason: "device_disabled" };
  if (isInQuietHours(device.prefs.quiet_hours, event.nowMs)) {
    return { allow: false, reason: "quiet_hours" };
  }
  if (event.kind === "group_message") {
    if (!device.prefs.group_notifications) return { allow: false, reason: "group_notifications_off" };
    if (device.prefs.muted_groups.includes(event.conversationId)) {
      return { allow: false, reason: "group_muted" };
    }
  } else if (event.kind === "human_dm") {
    if (
      device.prefs.muted_dms.includes(event.conversationId) ||
      device.prefs.muted_dms.includes(event.senderName)
    ) {
      return { allow: false, reason: "dm_muted" };
    }
  } else {
    // agent_reply or desktop_message
    if (
      device.prefs.muted_agents.includes(event.conversationId) ||
      device.prefs.muted_agents.includes(event.senderName)
    ) {
      return { allow: false, reason: "agent_muted" };
    }
  }
  return { allow: true };
}

export const UNREAD_BADGE_CAP = 99;

/**
 * Compute capped unread badge (1..99) for a human user in a network.
 * Each query is strictly index-driven and short-circuits with LIMIT (remaining)
 * so even 100k+ group messages across 50 groups stays sub-millisecond (<0.5ms).
 */
export function computeUserUnreadBadge(
  userId: string,
  networkId: string,
  username?: string | null,
  cap = UNREAD_BADGE_CAP,
): number {
  const limit = Math.max(1, Math.min(cap, UNREAD_BADGE_CAP));
  let total = 0;
  try {
    const ui = db.get<{ cnt: number | string }>(
      `SELECT COUNT(*) AS cnt FROM (
         SELECT 1 FROM user_inbox
         WHERE user_id = ?1 AND acked = 0 AND COALESCE(network_id, '') = ?2
         LIMIT ?3
       ) AS ui_cap`,
      userId,
      networkId,
      limit,
    );
    total += Number(ui?.cnt ?? 0);
  } catch {
    // ignore
  }
  if (total < limit && username) {
    try {
      const rep = db.get<{ cnt: number | string }>(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT 1 FROM inbox
           WHERE session_name = ?1 AND acked = 0 AND network_id = ?2 AND type = 'reply'
           LIMIT ?3
         ) AS inbox_cap`,
        username,
        networkId,
        limit - total,
      );
      total += Number(rep?.cnt ?? 0);
    } catch {
      // ignore
    }
  }
  if (total < limit) {
    try {
      // PostgreSQL's planner turns a 3-table join with `g.seq > COALESCE(r.last_read_seq, 0)`
      // + outer LIMIT into a Hash Join + Seq Scan over chat_group_messages (~211 ms on 100k msgs).
      // CROSS JOIN LATERAL with inner LIMIT forces a Nested Loop + Index Scan on
      // idx_chat_group_messages_group(group_id, seq) in a single round-trip (~0.6–1.6 ms).
      // SQLite does not support LATERAL and already chooses SEARCH on idx_chat_group_messages_group.
      const grpSql =
        db.dialect === "postgres"
          ? `SELECT COUNT(*) AS cnt FROM (
               SELECT 1
               FROM chat_group_members m
               LEFT JOIN chat_group_reads r ON r.group_id = m.group_id AND r.user_id = m.user_id
               CROSS JOIN LATERAL (
                 SELECT 1 FROM chat_group_messages g
                 WHERE g.group_id = m.group_id
                   AND g.seq > COALESCE(r.last_read_seq, 0)
                   AND g.sender_user_id != ?1
                   AND g.created_at >= m.joined_at
                 LIMIT ?3
               ) AS g_lat
               WHERE m.network_id = ?2 AND m.user_id = ?1
               LIMIT ?3
             ) AS grp_cap`
          : `SELECT COUNT(*) AS cnt FROM (
               SELECT 1
               FROM chat_group_members m
               LEFT JOIN chat_group_reads r ON r.group_id = m.group_id AND r.user_id = m.user_id
               JOIN chat_group_messages g
                 ON g.group_id = m.group_id
                AND g.seq > COALESCE(r.last_read_seq, 0)
               WHERE m.network_id = ?2
                 AND m.user_id = ?1
                 AND g.sender_user_id != ?1
                 AND g.created_at >= m.joined_at
               LIMIT ?3
             ) AS grp_cap`;
      const grp = db.get<{ cnt: number | string }>(
        grpSql,
        userId,
        networkId,
        limit - total,
      );
      total += Number(grp?.cnt ?? 0);
    } catch {
      // ignore
    }
  }
  return Math.min(limit, Math.max(1, total));
}
