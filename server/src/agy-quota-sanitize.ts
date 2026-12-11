// #6022 / #6115 — Strict whitelist sanitizer for Antigravity (`agy`) quota snapshots
// reported via `report_status.config_snapshot.agy_quota` and projected on
// Hub REST (`/api/nodes`, `/api/status`) and MCP (`get_all_status`, `get_session_status`).
//
// Zero DB DDL migration: stored inside `nodes.config_snapshot` JSON and strictly
// sanitized both on ingest and on read projection so malformed, oversized, or
// untrusted fields are silently dropped or rejected to `null`. Any `account` value is
// verified/re-masked via `maskAgyAccount()` so plaintext emails never persist or leak.

export type AgyQuotaWindow = "weekly" | "5h";
export type AgyQuotaStatus = "ok" | "needs_login" | "unavailable";

export interface AgyQuotaBucket {
  id: string;
  window: AgyQuotaWindow;
  remaining_pct: number;
  remaining_fraction: number;
  reset_at: string | null;
}

export interface AgyQuotaGroup {
  name: string;
  buckets: AgyQuotaBucket[];
}

export interface AgyQuotaSnapshot {
  status: AgyQuotaStatus;
  observed_at: string;
  account?: string | null;
  groups: AgyQuotaGroup[];
  active_group: string | null;
  weekly_remaining_pct: number | null;
  weekly_reset_at: string | null;
  five_hour_remaining_pct: number | null;
  five_hour_reset_at: string | null;
}

const VALID_STATUSES = new Set<AgyQuotaStatus>(["ok", "needs_login", "unavailable"]);
const VALID_WINDOWS = new Set<AgyQuotaWindow>(["weekly", "5h"]);
const MAX_GROUPS = 8;
const MAX_BUCKETS_PER_GROUP = 8;
const MAX_GROUP_NAME_LEN = 120;
const MAX_BUCKET_ID_LEN = 80;
const MAX_ISO_LEN = 64;
const MAX_ACCOUNT_LEN = 64;
const MAX_RAW_EMAIL_LEN = 128;
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]+/g;
const HAS_ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
// Strict ISO-8601 date-time with explicit UTC/offset suffix (rejects loose Date.parse strings like "12345" or "May 1").
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const LIKELY_TOKEN_RE =
  /(?:^ya29\.|^1\/\/|^eyJ[A-Za-z0-9_-]*\.|^gh[pousr]_|^github_pat_|^AIza[0-9A-Za-z_-]|^sk-[A-Za-z0-9_-]{8,}|^xox[baprs]-|^AKIA[0-9A-Z]{16}|^npm_|^Bearer\b|^Basic\b|:\/\/|(?:access_token|refresh_token|id_token|api_key|secret|password)=)/i;
const LONG_OPAQUE_TOKEN_RE = /^[A-Za-z0-9+/=_-]{32,}$/;
const PLAIN_EMAIL_LOCAL_RE = /^[A-Za-z0-9._%+-]{1,64}$/;
const MASKED_EMAIL_LOCAL_RE = /^[A-Za-z0-9._%+-]{1,3}\*{3}[A-Za-z0-9._%+-]{0,2}$/;
const EMAIL_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
const PLAIN_NON_EMAIL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MASKED_NON_EMAIL_RE = /^[A-Za-z0-9._-]{1,3}\*{3}[A-Za-z0-9._-]{0,2}$/;

function maskSegment(segment: string): string {
  if (segment.length <= 2) return `${segment.slice(0, 1)}***`;
  if (segment.length <= 5) return `${segment.slice(0, 2)}***`;
  return `${segment.slice(0, 3)}***${segment.slice(-2)}`;
}

/**
 * #6115 — Hub-side defense-in-depth account masking (same rule as agent-node, strictly idempotent).
 * Keeps valid already-masked values unchanged, force-masks accidental plaintext emails/accounts,
 * and rejects control chars, oversized inputs, or token-like strings to `null`.
 */
export function maskAgyAccount(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (HAS_ASCII_CONTROL_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (LIKELY_TOKEN_RE.test(trimmed)) return null;

  const at = trimmed.indexOf("@");
  if (at >= 0) {
    if (trimmed.length > MAX_RAW_EMAIL_LEN) return null;
    if (at === 0 || at !== trimmed.lastIndexOf("@")) return null;
    const local = trimmed.slice(0, at);
    const domain = trimmed.slice(at + 1).toLowerCase();
    if (!EMAIL_DOMAIN_RE.test(domain)) return null;

    if (local.includes("*")) {
      if (!MASKED_EMAIL_LOCAL_RE.test(local)) return null;
      const alreadyMasked = `${local}@${domain}`;
      return alreadyMasked.length <= MAX_ACCOUNT_LEN ? alreadyMasked : null;
    }

    if (!PLAIN_EMAIL_LOCAL_RE.test(local)) return null;
    const masked = `${maskSegment(local)}@${domain}`;
    return masked.length <= MAX_ACCOUNT_LEN ? masked : null;
  }

  if (trimmed.length > MAX_ACCOUNT_LEN) return null;
  if (LONG_OPAQUE_TOKEN_RE.test(trimmed)) return null;

  if (trimmed.includes("*")) {
    return MASKED_NON_EMAIL_RE.test(trimmed) ? trimmed : null;
  }
  if (!PLAIN_NON_EMAIL_RE.test(trimmed)) return null;
  const masked = maskSegment(trimmed);
  return masked.length <= MAX_ACCOUNT_LEN ? masked : null;
}

function cleanString(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(ASCII_CONTROL_RE, "").trim().slice(0, maxLen).trim();
  return cleaned ? cleaned : null;
}

function cleanIsoTimestamp(raw: unknown, allowNull: boolean): string | null | undefined {
  if (raw === null || raw === undefined) return allowNull ? null : undefined;
  if (typeof raw !== "string") return allowNull ? null : undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ISO_LEN || !ISO_DATETIME_RE.test(trimmed)) {
    return allowNull ? null : undefined;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) {
    return allowNull ? null : undefined;
  }
  return new Date(ms).toISOString();
}

function cleanPercent(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw < 0 || raw > 100) return null;
  return Math.round(raw);
}

function cleanFraction(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw < 0 || raw > 1) return null;
  return Math.round(raw * 10_000) / 10_000;
}

/**
 * Strictly validate and whitelist-project an untrusted `agy_quota` payload.
 * Returns a freshly constructed `AgyQuotaSnapshot` containing ONLY whitelisted
 * keys, or `null` if the payload is missing or structurally invalid.
 */
export function sanitizeAgyQuota(raw: unknown): AgyQuotaSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  if (typeof obj.status !== "string" || !VALID_STATUSES.has(obj.status as AgyQuotaStatus)) {
    return null;
  }
  const status = obj.status as AgyQuotaStatus;

  const observedAt = cleanIsoTimestamp(obj.observed_at, false);
  if (!observedAt) return null;

  const hasAccount = Object.prototype.hasOwnProperty.call(obj, "account") && obj.account !== undefined;

  if (status !== "ok") {
    const accountField = hasAccount
      ? { account: status === "needs_login" ? null : maskAgyAccount(obj.account) }
      : {};
    return {
      status,
      observed_at: observedAt,
      ...accountField,
      groups: [],
      active_group: null,
      weekly_remaining_pct: null,
      weekly_reset_at: null,
      five_hour_remaining_pct: null,
      five_hour_reset_at: null,
    };
  }

  if (!Array.isArray(obj.groups)) return null;

  const groups: AgyQuotaGroup[] = [];
  for (const rawGroup of obj.groups) {
    if (groups.length >= MAX_GROUPS) break;
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
    const g = rawGroup as Record<string, unknown>;
    const name = cleanString(g.name, MAX_GROUP_NAME_LEN);
    if (!name || !Array.isArray(g.buckets)) continue;

    const buckets: AgyQuotaBucket[] = [];
    const seenBucketIds = new Set<string>();
    for (const rawBucket of g.buckets) {
      if (buckets.length >= MAX_BUCKETS_PER_GROUP) break;
      if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
      const b = rawBucket as Record<string, unknown>;
      const id = cleanString(b.id, MAX_BUCKET_ID_LEN);
      if (!id || seenBucketIds.has(id)) continue;
      if (typeof b.window !== "string" || !VALID_WINDOWS.has(b.window as AgyQuotaWindow)) continue;
      const remainingPct = cleanPercent(b.remaining_pct);
      const remainingFraction = cleanFraction(b.remaining_fraction);
      if (remainingPct === null || remainingFraction === null) continue;
      const resetAt = cleanIsoTimestamp(b.reset_at, true) ?? null;
      seenBucketIds.add(id);
      buckets.push({
        id,
        window: b.window as AgyQuotaWindow,
        remaining_pct: remainingPct,
        remaining_fraction: remainingFraction,
        reset_at: resetAt,
      });
    }

    if (buckets.length > 0) {
      groups.push({ name, buckets });
    }
  }

  if (groups.length === 0) return null;

  const requestedActive = cleanString(obj.active_group, MAX_GROUP_NAME_LEN);
  const activeGroup = (requestedActive
    ? groups.find((g) => g.name === requestedActive)
    : null) ?? groups[0]!;
  const weeklyBucket = activeGroup.buckets.find((b) => b.window === "weekly") ?? null;
  const fiveHourBucket = activeGroup.buckets.find((b) => b.window === "5h") ?? null;

  const accountField = hasAccount ? { account: maskAgyAccount(obj.account) } : {};

  return {
    status: "ok",
    observed_at: observedAt,
    ...accountField,
    groups,
    active_group: activeGroup.name,
    weekly_remaining_pct: weeklyBucket ? weeklyBucket.remaining_pct : null,
    weekly_reset_at: weeklyBucket ? weeklyBucket.reset_at : null,
    five_hour_remaining_pct: fiveHourBucket ? fiveHourBucket.remaining_pct : null,
    five_hour_reset_at: fiveHourBucket ? fiveHourBucket.reset_at : null,
  };
}
