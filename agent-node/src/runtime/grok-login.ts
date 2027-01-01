// #6175 — Read-only masked Grok login state probe + single-node isolated
// `grok login --device-auth` controller for `grok-build-acp` / `grok-build-cli` nodes
// (verified on both `grok 1.0.24` and latest `grok 1.0.112 (87734434fd21)`).
//
// Security boundaries (aligned with #6131 `codex-login.ts` and `grok-child-env.ts`):
//   1. Reads ONLY this node's own private `GROK_HOME/auth.json` (regular non-symlink
//      file <= 256 KiB opened with `O_NOFOLLOW`, fail-closed on symlink/corrupt/oversized,
//      never reads or copies another node's credentials, zero disk writes).
//   2. Extracts account identifier in-memory from OIDC JWT payload / metadata and masks
//      immediately via `maskGrokAccount()` before returning or storing anything;
//      never logs, persists, or emits raw JWTs, access/refresh tokens, xAI API keys,
//      or plaintext emails.
//   3. Single-node `grok login --device-auth` spawns with hardcoded argv, no shell,
//      `windowsHide: true`, and an exact allowlisted isolated env pinned to THIS node's
//      `GROK_HOME` / `GROK_AUTH_PATH` / `HOME` (stripping `XAI_API_KEY`, `GROK_API_KEY`,
//      `OPENAI_API_KEY`, `NODE_OPTIONS`, and all CommHub / unrelated parent secrets).
//   4. Strictly enforces verification URL allowlist:
//        - `origin + pathname === "https://accounts.x.ai/oauth2/device"` (HTTPS, no port,
//          no userinfo, no fragment)
//        - query is EITHER empty OR contains ONLY a single `user_code` param whose value
//          matches `VALID_GROK_DEVICE_CODE_RE` and equals the extracted `userCode`.
//      Rejects spoofed hosts, HTTP, extra/duplicate query params, mismatched codes, and
//      always terminates child processes (SIGTERM -> SIGKILL) on cancel, timeout, expiry,
//      or shutdown.

import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { withWindowsChildPath } from "../shared/windows-child-env.js";
import { maskAgyAccount } from "./agy-quota.js";
import type { ModelAuthState } from "./codex-health.js";

export const GROK_DEVICE_VERIFICATION_BASE_URL = "https://accounts.x.ai/oauth2/device" as const;
export const GROK_AUTH_JSON_MAX_BYTES = 256 * 1024;
export const GROK_LOGIN_CHALLENGE_TIMEOUT_MS = 15_000;
export const GROK_LOGIN_DEFAULT_TTL_MS = 15 * 60_000;
export const GROK_LOGIN_KILL_ESCALATION_MS = 1_000;

export type GrokLoginState = "logged_in" | "expired" | "needs_login";

export interface GrokAuthProbeResult {
  state: GrokLoginState;
  account: string | null;
}

export interface GrokLoginSnapshot {
  grok_login_capable: true;
  grok_login_state: GrokLoginState;
  grok_account: string | null;
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const URL_TOKEN_RE = /https?:\/\/[^\s"'<>()]+/gi;
const COMPLETED_URL_TOKEN_RE = /(https?:\/\/[^\s"'<>()]+)(?=[\s"'<>()])/gi;
// Uppercase alphanumeric device code with 1–3 hyphen separators (e.g. XXXX-YYYY, XXXX-YYYY-ZZZZ).
export const VALID_GROK_DEVICE_CODE_RE = /^[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){1,3}$/;
const DEVICE_CODE_LINE_RE = /^\s*([A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){1,3})\s*$/;
const DEVICE_CODE_INLINE_RE = /\b(?:code|enter)\b[^A-Z0-9\n]{0,24}\b([A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){1,3})\b/gi;

const GROK_SECRET_PREFIX_RE = /^(?:xai-[A-Za-z0-9_-]{8,}|grok_[A-Za-z0-9_-]{8,}|rt_|at_|sess-|oa_|oat_|org-|proj_|sk-|eyJ|ya29\.|gh[pousr]_|github_pat_|Bearer\b|Basic\b)/i;
const MIN_EPOCH_SEC = 946_684_800; // 2000-01-01T00:00:00Z
const MIN_EPOCH_MS = 946_684_800_000;
const MAX_EPOCH_MS = 4_102_444_800_000; // 2100-01-01T00:00:00Z
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const ALLOWED_ENV_KEYS = [
  "PATH", "Path", "TMPDIR", "TMP", "TEMP",
  "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;

const WINDOWS_ALLOWED_ENV_KEYS = [
  "PATHEXT", "SystemRoot", "SYSTEMROOT", "SystemDrive", "WINDIR", "windir",
  "ComSpec", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Mask a Grok account identifier with the `#6115`/`#6131` rule, rejecting xAI/Grok/OAuth tokens. */
export function maskGrokAccount(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || GROK_SECRET_PREFIX_RE.test(trimmed)) return null;
  return maskAgyAccount(trimmed);
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function accountFromJwtPayload(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null;
  const xaiProfile = payload["https://x.ai/profile"];
  const accountsProfile = payload["https://accounts.x.ai/profile"];
  const xaiEmail = isPlainObject(xaiProfile) ? xaiProfile.email : undefined;
  const accountsEmail = isPlainObject(accountsProfile) ? accountsProfile.email : undefined;
  for (const candidate of [payload.email, xaiEmail, accountsEmail, payload.preferred_username]) {
    const masked = maskGrokAccount(candidate);
    if (masked) return masked;
  }
  return null;
}

function parseExpiryMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw >= MIN_EPOCH_MS && raw <= MAX_EPOCH_MS) return Math.floor(raw);
    if (raw >= MIN_EPOCH_SEC && raw <= MAX_EPOCH_MS / 1000) return Math.floor(raw * 1000);
    return null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64 || !ISO_DATETIME_RE.test(trimmed)) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms >= MIN_EPOCH_MS && ms <= MAX_EPOCH_MS ? ms : null;
  }
  return null;
}

function hasNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

function isLegacyWebLoginEntry(scopeKey: string, obj: Record<string, unknown>): boolean {
  if (scopeKey.trim().toLowerCase() === "web_login") return true;
  return typeof obj.auth_mode === "string" && obj.auth_mode.trim().toLowerCase() === "web_login";
}

function isApiKeyScopeEntry(scopeKey: string, obj: Record<string, unknown>): boolean {
  if (scopeKey.trim().toLowerCase() === "xai::api_key") return true;
  return typeof obj.auth_mode === "string" && obj.auth_mode.trim().toLowerCase() === "api_key";
}

function extractEntryTokens(obj: Record<string, unknown>, opts: { allowKeyField?: boolean } = {}): {
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
  explicitExpiryMs: number | null;
} {
  const accessToken = hasNonEmptyString(obj.access_token)
    ? obj.access_token
    : hasNonEmptyString(obj.accessToken)
      ? obj.accessToken
      : opts.allowKeyField && hasNonEmptyString(obj.key)
        ? obj.key
        : null;
  const refreshToken = hasNonEmptyString(obj.refresh_token)
    ? obj.refresh_token
    : hasNonEmptyString(obj.refreshToken)
      ? obj.refreshToken
      : null;
  const idToken = hasNonEmptyString(obj.id_token)
    ? obj.id_token
    : hasNonEmptyString(obj.idToken)
      ? obj.idToken
      : null;
  const explicitExpiryMs = parseExpiryMs(obj.expires_at)
    ?? parseExpiryMs(obj.expiresAt)
    ?? parseExpiryMs(obj.expiry)
    ?? parseExpiryMs(obj.expiration);
  return { accessToken, refreshToken, idToken, explicitExpiryMs };
}

function extractMaskedAccountFromContainer(
  entry: Record<string, unknown>,
  root: Record<string, unknown>,
  tokens: { accessToken: string | null; idToken: string | null },
): string | null {
  for (const jwt of [tokens.idToken, tokens.accessToken]) {
    const masked = accountFromJwtPayload(decodeJwtPayload(jwt));
    if (masked) return masked;
  }
  const entryUser = isPlainObject(entry.user) ? entry.user : null;
  const rootUser = isPlainObject(root.user) ? root.user : null;
  for (const candidate of [
    entry.email,
    entryUser?.email,
    entry.account_email,
    entry.username,
    entryUser?.username,
    entry.account,
    root.email,
    rootUser?.email,
    root.account_email,
    root.username,
    rootUser?.username,
    root.account,
  ]) {
    const masked = maskGrokAccount(candidate);
    if (masked) return masked;
  }
  return null;
}

function selectActiveOAuthContainer(root: Record<string, unknown>): {
  entry: Record<string, unknown>;
  allowKeyField: boolean;
} | null {
  // 1. Grok Build CLI OIDC/OAuth2 scope map (`grok 1.0.24` & `1.0.112`):
  //    `{ "https://accounts.x.ai::<client_id>": { key, refresh_token, email, expires_at, auth_mode } }`
  //    Explicitly ignores deprecated `web_login` entries (rejected by `grok 1.0.112`) and `xai::api_key`.
  const oidcEntries = Object.entries(root)
    .filter(([k, v]) =>
      k.startsWith("http")
      && k.includes("::")
      && isPlainObject(v)
      && !isLegacyWebLoginEntry(k, v)
      && !isApiKeyScopeEntry(k, v),
    )
    .map(([k, v]) => [k, v as Record<string, unknown>] as const);
  if (oidcEntries.length > 0) {
    const scored = oidcEntries
      .map(([k, v]) => {
        const t = extractEntryTokens(v, { allowKeyField: true });
        const hasCred = Boolean(t.accessToken || t.refreshToken || t.idToken);
        const isXai = /^https:\/\/(?:accounts|auth)\.x\.ai\b/i.test(k);
        return { v, hasCred, isXai };
      })
      .filter((x) => x.hasCred);
    if (scored.length > 0) {
      const preferred = scored.find((x) => x.isXai) ?? scored[0]!;
      return { entry: preferred.v, allowKeyField: true };
    }
  }

  // 2. Nested `tokens` object: { tokens: { access_token, refresh_token, id_token, ... } }
  if (isPlainObject(root.tokens) && !isLegacyWebLoginEntry("tokens", root.tokens) && !isApiKeyScopeEntry("tokens", root.tokens)) {
    const t = extractEntryTokens(root.tokens);
    if (t.accessToken || t.refreshToken || t.idToken) return { entry: root.tokens, allowKeyField: false };
  }

  // 3. Flat top-level OAuth fields: { access_token, refresh_token, id_token, ... }
  if (!isLegacyWebLoginEntry("", root) && !isApiKeyScopeEntry("", root)) {
    const flat = extractEntryTokens(root);
    if (flat.accessToken || flat.refreshToken || flat.idToken) return { entry: root, allowKeyField: false };
  }

  return null;
}

function hasScopedApiKeyCredential(root: Record<string, unknown>): boolean {
  // Top-level API key fields
  if ([root.XAI_API_KEY, root.GROK_API_KEY, root.api_key, root.apiKey].some(hasNonEmptyString)) {
    return true;
  }
  // `grok 1.0.112` `auth.json` `"xai::api_key"` scope (or any `auth_mode: "api_key"` scope with a non-empty `key`)
  for (const [k, v] of Object.entries(root)) {
    if (!isPlainObject(v) || !isApiKeyScopeEntry(k, v)) continue;
    if ([v.key, v.api_key, v.apiKey, v.XAI_API_KEY, v.GROK_API_KEY].some(hasNonEmptyString)) {
      return true;
    }
  }
  return false;
}

// Process-private equality only. Never expose fingerprints on login snapshots.
const fingerprintKey = randomUUID();
type ProbeOptions = { nowMs?: number; modelAuthState?: ModelAuthState; onFingerprint?: (id: string, credential?: string) => void };
function fingerprint(value: unknown): string {
  return createHmac("sha256", fingerprintKey).update(JSON.stringify(value)).digest("hex");
}

/** Pure parser: classify a node's Grok `auth.json` into three login states + source-masked account. */
export function extractGrokAuthState(
  authJsonText: string,
  opts: ProbeOptions = {},
): GrokAuthProbeResult {
  const nowMs = opts.nowMs ?? Date.now();
  if (opts.modelAuthState === "revoked") {
    return { state: "needs_login", account: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(authJsonText);
  } catch {
    return { state: "needs_login", account: null };
  }
  if (!isPlainObject(parsed)) {
    return { state: "needs_login", account: null };
  }

  const selected = selectActiveOAuthContainer(parsed);
  if (selected) {
    const tokens = extractEntryTokens(selected.entry, { allowKeyField: selected.allowKeyField });
    const account = extractMaskedAccountFromContainer(selected.entry, parsed, tokens);
    const accessPayload = decodeJwtPayload(tokens.accessToken);
    const id = decodeJwtPayload(tokens.idToken) ?? accessPayload;
    const profile = id?.["https://x.ai/profile"] ?? id?.["https://accounts.x.ai/profile"];
    const user = selected.entry.user ?? parsed.user;
    const name = id?.email ?? (isPlainObject(profile) ? profile.email : null) ?? id?.preferred_username ?? selected.entry.email ?? selected.entry.account_email
      ?? (isPlainObject(user) ? user.email : null) ?? selected.entry.username ?? parsed.email;
    const credential = fingerprint([tokens.accessToken, tokens.idToken, tokens.refreshToken]);
    opts.onFingerprint?.(id?.sub || name ? fingerprint([id?.iss, id?.sub, name]) : credential, credential);
    const jwtExpMs = parseExpiryMs(accessPayload?.exp);
    const expiryMs = tokens.explicitExpiryMs ?? jwtExpMs;
    const isExpired = opts.modelAuthState === "expired"
      || (expiryMs !== null && expiryMs <= nowMs);
    return { state: isExpired ? "expired" : "logged_in", account };
  }

  // API-key fallback inside auth.json (`xai::api_key` scope or top-level key) ->
  // logged_in with null account (never exposes/masks API key).
  if (hasScopedApiKeyCredential(parsed)) {
    opts.onFingerprint?.(fingerprint(parsed));
    return {
      state: opts.modelAuthState === "expired" ? "expired" : "logged_in",
      account: null,
    };
  }

  return { state: "needs_login", account: null };
}

function readRegularBoundedFileNoFollow(filePath: string): { status: "ok"; text: string } | { status: "missing" } | { status: "rejected" } {
  let before;
  try {
    before = lstatSync(filePath);
  } catch (err: any) {
    return err?.code === "ENOENT" ? { status: "missing" } : { status: "rejected" };
  }
  if (before.isSymbolicLink() || !before.isFile() || before.size <= 0 || before.size > GROK_AUTH_JSON_MAX_BYTES) {
    return { status: "rejected" };
  }

  let fd: number | undefined;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const opened = fstatSync(fd);
    if (
      !opened.isFile()
      || opened.dev !== before.dev
      || opened.ino !== before.ino
      || opened.size <= 0
      || opened.size > GROK_AUTH_JSON_MAX_BYTES
    ) {
      return { status: "rejected" };
    }
    return { status: "ok", text: readFileSync(fd, "utf8") };
  } catch {
    return { status: "rejected" };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Read-only probe of THIS node's private Grok `auth.json` (`<grokHome>/auth.json`, or if
 * absent and `<grokHome>` is an isolated home root rather than a `.grok` dir,
 * `<grokHome>/.grok/auth.json`). Strictly rejects symlinks, non-regular files, and files
 * exceeding 256 KiB; fails closed on any error.
 */
export function probeGrokLoginState(
  grokHome: string | undefined,
  opts: ProbeOptions = {},
): GrokAuthProbeResult {
  const trimmedHome = grokHome?.trim();
  if (!trimmedHome) {
    return { state: "needs_login", account: null };
  }
  try {
    const homeStat = lstatSync(trimmedHome);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
      return { state: "needs_login", account: null };
    }
  } catch {
    return { state: "needs_login", account: null };
  }

  const direct = readRegularBoundedFileNoFollow(join(trimmedHome, "auth.json"));
  if (direct.status === "ok") {
    return extractGrokAuthState(direct.text, opts);
  }
  if (direct.status === "rejected") {
    // Direct auth.json exists but is a symlink / oversized / unreadable -> fail closed immediately.
    return { state: "needs_login", account: null };
  }

  // Fallback inside this same isolated home if `grok` stored credentials at `$HOME/.grok/auth.json`.
  if (basename(trimmedHome) !== ".grok") {
    const dotGrokDir = join(trimmedHome, ".grok");
    try {
      const dirStat = lstatSync(dotGrokDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { state: "needs_login", account: null };
      }
    } catch {
      return { state: "needs_login", account: null };
    }
    const nested = readRegularBoundedFileNoFollow(join(dotGrokDir, "auth.json"));
    if (nested.status === "ok") {
      return extractGrokAuthState(nested.text, opts);
    }
  }

  return { state: "needs_login", account: null };
}

export interface GrokLoginStateMonitorOptions {
  readonly grokHome: string;
  readonly getModelAuthState?: () => ModelAuthState;
  readonly onChange?: (state: GrokAuthProbeResult["state"]) => void;
  readonly minIntervalMs?: number;
  readonly now?: () => number;
}

export function createGrokLoginStateMonitor(opts: GrokLoginStateMonitorOptions) {
  const minInterval = opts.minIntervalMs ?? 60_000;
  const now = opts.now ?? Date.now;
  let cached: GrokAuthProbeResult = { state: "needs_login", account: null };
  let computedAt = -Infinity;

  let identity = "", credential = "";
  let revision = 0;
  return {
    refresh(force = false): GrokAuthProbeResult {
      let nextId = "", nextCredential = "";
      let next: GrokAuthProbeResult;
      try {
        next = probeGrokLoginState(opts.grokHome, {
          nowMs: now(), onFingerprint: (id, key) => { nextId = id; nextCredential = key ?? id; },
        });
        // A stale model rejection belongs to the previous identity.
        const auth = opts.getModelAuthState?.();
        if (!force && (!nextId || nextCredential === credential || computedAt === -Infinity)) {
          if (auth === "revoked") next = { state: "needs_login", account: null };
          if (auth === "expired" && nextId) next.state = "expired";
        }
      } catch { next = { state: "needs_login", account: null }; }
      const changed = force || (computedAt !== -Infinity &&
        (cached.state !== next.state || identity !== nextId || cached.account !== next.account));
      cached = next;
      identity = nextId;
      credential = nextCredential;
      computedAt = now();
      if (changed) {
        revision++;
        opts.onChange?.(next.state);
      }
      return { ...cached };
    },
    current(): GrokAuthProbeResult {
      if (now() - computedAt >= minInterval) return this.refresh();
      return { ...cached };
    },
    tick(): boolean {
      const before = revision;
      this.refresh();
      return revision !== before;
    },
    snapshot(): GrokLoginSnapshot {
      const cur = this.current();
      return {
        grok_login_capable: true,
        grok_login_state: cur.state,
        grok_account: cur.account,
      };
    },
  };
}

export type GrokLoginStateMonitor = ReturnType<typeof createGrokLoginStateMonitor>;

export interface ParsedGrokDeviceChallenge {
  verificationUrl: string;
  userCode: string;
}

export interface ValidatedGrokDeviceUrl {
  verificationUrl: string;
  queryUserCode: string | null;
}

/**
 * Strictly validate a candidate Grok device verification URL:
 *   - HTTPS only, exact origin + pathname `"https://accounts.x.ai/oauth2/device"`
 *   - No userinfo, no explicit port, no hash fragment
 *   - Query is EITHER empty OR contains strictly one parameter `user_code=<VALID_GROK_DEVICE_CODE_RE>`
 */
export function validateGrokDeviceVerificationUrl(rawUrl: string): ValidatedGrokDeviceUrl | null {
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > 256) return null;
  const trimmed = rawUrl.trim().replace(/[.,;:]+$/, "");
  if (!trimmed.startsWith("https://")) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.port || parsed.hash) return null;
  if (`${parsed.origin}${parsed.pathname}` !== GROK_DEVICE_VERIFICATION_BASE_URL) return null;

  if (!parsed.search) {
    // Reject trailing bare `?` (e.g. "https://accounts.x.ai/oauth2/device?")
    if (trimmed !== GROK_DEVICE_VERIFICATION_BASE_URL) return null;
    return { verificationUrl: GROK_DEVICE_VERIFICATION_BASE_URL, queryUserCode: null };
  }

  // Strictly enforce a single `user_code=<CODE>` param with exact raw key and no extra/duplicate keys.
  const rawQuery = parsed.search.slice(1);
  if (!rawQuery || rawQuery.includes("&") || rawQuery.includes(";")) return null;
  const entries = [...parsed.searchParams.entries()];
  if (entries.length !== 1) return null;
  const [key, val] = entries[0]!;
  if (key !== "user_code" || !VALID_GROK_DEVICE_CODE_RE.test(val)) return null;
  const canonical = `${GROK_DEVICE_VERIFICATION_BASE_URL}?user_code=${val}`;
  if (trimmed !== canonical) return null;
  return { verificationUrl: canonical, queryUserCode: val };
}

function isSuspiciousGrokAuthUrl(rawUrl: string): boolean {
  const normalized = rawUrl.replace(/[.,;:]+$/, "");
  if (validateGrokDeviceVerificationUrl(normalized) !== null) return false;
  return /device|oauth|login|auth|x\.ai/i.test(normalized);
}

function extractDeviceCodeFromText(cleaned: string): string | null {
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    const ownLine = DEVICE_CODE_LINE_RE.exec(trimmed);
    if (ownLine?.[1] && VALID_GROK_DEVICE_CODE_RE.test(ownLine[1])) {
      return ownLine[1];
    }
    DEVICE_CODE_INLINE_RE.lastIndex = 0;
    let inline: RegExpExecArray | null;
    while ((inline = DEVICE_CODE_INLINE_RE.exec(trimmed)) !== null) {
      if (inline[1] && VALID_GROK_DEVICE_CODE_RE.test(inline[1])) {
        return inline[1];
      }
    }
  }
  return null;
}

function inspectGrokDeviceCodeOutput(
  rawText: string,
  opts: { requireUrlBoundary?: boolean } = {},
): { challenge: ParsedGrokDeviceChallenge | null; invalid: boolean } {
  if (typeof rawText !== "string" || !rawText) return { challenge: null, invalid: false };
  const cleaned = rawText.replace(ANSI_ESCAPE_RE, "");

  const urlMatches: string[] = [];
  if (opts.requireUrlBoundary) {
    COMPLETED_URL_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = COMPLETED_URL_TOKEN_RE.exec(cleaned)) !== null) {
      urlMatches.push(m[1] ?? m[0]);
    }
  } else {
    urlMatches.push(...(cleaned.match(URL_TOKEN_RE) ?? []));
  }

  let matchedUrl: ValidatedGrokDeviceUrl | null = null;
  for (const rawUrl of urlMatches) {
    const validated = validateGrokDeviceVerificationUrl(rawUrl);
    if (validated) {
      if (
        matchedUrl
        && matchedUrl.queryUserCode
        && validated.queryUserCode
        && matchedUrl.queryUserCode !== validated.queryUserCode
      ) {
        return { challenge: null, invalid: true };
      }
      // Prefer the URL carrying `user_code` if both bare and parameterized appear.
      if (!matchedUrl || (!matchedUrl.queryUserCode && validated.queryUserCode)) {
        matchedUrl = validated;
      }
    } else if (isSuspiciousGrokAuthUrl(rawUrl)) {
      return { challenge: null, invalid: true };
    }
  }
  if (!matchedUrl) return { challenge: null, invalid: false };

  const textUserCode = extractDeviceCodeFromText(cleaned);

  // If URL carried `user_code` AND text also carried a code, they MUST match exactly.
  if (matchedUrl.queryUserCode && textUserCode && matchedUrl.queryUserCode !== textUserCode) {
    return { challenge: null, invalid: true };
  }

  const userCode = matchedUrl.queryUserCode ?? textUserCode;
  if (!userCode || !VALID_GROK_DEVICE_CODE_RE.test(userCode)) {
    return { challenge: null, invalid: false };
  }

  return {
    challenge: {
      verificationUrl: matchedUrl.verificationUrl,
      userCode,
    },
    invalid: false,
  };
}

/**
 * Strict allowlist parser for `grok login --device-auth` stdout/stderr.
 * Accepts either:
 *   - `https://accounts.x.ai/oauth2/device?user_code=<XXXX-YYYY>` (with optional matching text code)
 *   - bare `https://accounts.x.ai/oauth2/device` + standalone/inline `<XXXX-YYYY>`
 * Rejects any spoofed/tampered URL, extra/duplicate query param, or URL-vs-text code mismatch.
 */
export function parseGrokDeviceCodeOutput(
  rawText: string,
  opts: { requireUrlBoundary?: boolean } = {},
): ParsedGrokDeviceChallenge | null {
  return inspectGrokDeviceCodeOutput(rawText, opts).challenge;
}

/**
 * Minimal isolated env pinned to THIS node's `GROK_HOME` / `GROK_AUTH_PATH` / `HOME`.
 * Built from an empty allowlist — never inherits `XAI_API_KEY`, `GROK_API_KEY`,
 * `OPENAI_API_KEY`, `NODE_OPTIONS`, or CommHub secrets.
 */
export function buildGrokLoginEnv(
  grokHome: string,
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const inherited = platform === "win32"
    ? [...ALLOWED_ENV_KEYS, ...WINDOWS_ALLOWED_ENV_KEYS]
    : [...ALLOWED_ENV_KEYS];
  for (const key of inherited) {
    if (source[key] !== undefined && source[key] !== "") {
      env[key] = source[key];
    }
  }

  const isolatedHome = basename(grokHome) === ".grok" ? dirname(grokHome) : grokHome;
  env.HOME = isolatedHome;
  if (platform === "win32") {
    env.USERPROFILE = isolatedHome;
    const drive = isolatedHome.length >= 2 && isolatedHome[1] === ":" ? isolatedHome.slice(0, 2) : "";
    if (drive) {
      env.HOMEDRIVE = drive;
      env.HOMEPATH = isolatedHome.slice(2) || "\\";
    }
  }
  env.GROK_HOME = grokHome;
  env.GROK_AUTH_PATH = join(grokHome, "auth.json");
  env.GROK_DISABLE_AUTOUPDATER = "1";
  env.GROK_CHANGELOG_OFFLINE = "1";
  env.GROK_LEADER_LOG = "off";
  env.NO_COLOR = "1";
  return withWindowsChildPath(env);
}

/** Resolve the `grok` binary for Device Code login (explicit binary > GROK_BINARY env > PATH `grok`). */
export function resolveGrokLoginCommand(
  explicitBinary?: string,
  env: { GROK_BINARY?: string } = process.env,
): { command: string; prefixArgs: string[] } {
  if (explicitBinary && explicitBinary.trim()) {
    return { command: explicitBinary.trim(), prefixArgs: [] };
  }
  if (env.GROK_BINARY && env.GROK_BINARY.trim()) {
    return { command: env.GROK_BINARY.trim(), prefixArgs: [] };
  }
  return { command: "grok", prefixArgs: [] };
}

export type GrokDeviceLoginStatus =
  | "idle"
  | "starting"
  | "awaiting_user"
  | "authenticated"
  | "cancelled"
  | "failed"
  | "expired";

export type GrokDeviceLoginError =
  | "missing_grok_home"
  | "spawn_failed"
  | "no_challenge"
  | "invalid_challenge"
  | "login_failed"
  | "expired";

export interface GrokDeviceLoginChallenge {
  loginId: string;
  verificationUrl: string;
  userCode: string;
  expiresAt: number;
}

export interface GrokDeviceLoginView {
  loginId: string | null;
  status: GrokDeviceLoginStatus;
  challenge?: GrokDeviceLoginChallenge;
  error?: GrokDeviceLoginError;
  account?: string | null;
}

export interface GrokLoginManagerDeps {
  readonly grokHome: string;
  readonly getBinary?: () => string | undefined;
  readonly spawnImpl?: typeof spawn;
  readonly now?: () => number;
  readonly nextId?: () => string;
  readonly challengeTimeoutMs?: number;
  readonly ttlMs?: number;
  readonly killEscalationMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly onLoginSuccess?: (probe: GrokAuthProbeResult) => void | Promise<void>;
}

interface ActiveLogin {
  id: string;
  child: ChildProcess;
  expiresAt: number;
  challenge: GrokDeviceLoginChallenge | null;
  status: GrokDeviceLoginStatus;
  error?: GrokDeviceLoginError;
  account?: string | null;
  exited: boolean;
  exitCode: number | null;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
}

export function createGrokLoginManager(deps: GrokLoginManagerDeps) {
  const spawnImpl = deps.spawnImpl ?? spawn;
  const now = deps.now ?? Date.now;
  const nextId = deps.nextId ?? randomUUID;
  const challengeTimeoutMs = Math.max(25, deps.challengeTimeoutMs ?? GROK_LOGIN_CHALLENGE_TIMEOUT_MS);
  const ttlMs = Math.max(25, deps.ttlMs ?? GROK_LOGIN_DEFAULT_TTL_MS);
  const killEscalationMs = Math.max(10, deps.killEscalationMs ?? GROK_LOGIN_KILL_ESCALATION_MS);

  let active: ActiveLogin | null = null;

  const clearTimers = (entry: ActiveLogin) => {
    if (entry.ttlTimer) { clearTimeout(entry.ttlTimer); entry.ttlTimer = null; }
    if (entry.killTimer) { clearTimeout(entry.killTimer); entry.killTimer = null; }
  };

  const terminateChild = (entry: ActiveLogin) => {
    if (entry.exited) return;
    try { entry.child.kill("SIGTERM"); } catch { /* already gone */ }
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => {
        entry.killTimer = null;
        if (!entry.exited) {
          try { entry.child.kill("SIGKILL"); } catch { /* already gone */ }
        }
      }, killEscalationMs);
      (entry.killTimer as any)?.unref?.();
    }
  };

  const toView = (entry: ActiveLogin | null): GrokDeviceLoginView => {
    if (!entry) return { loginId: null, status: "idle" };
    return {
      loginId: entry.id,
      status: entry.status,
      ...(entry.status === "awaiting_user" && entry.challenge ? { challenge: { ...entry.challenge } } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.status === "authenticated" ? { account: entry.account ?? null } : {}),
    };
  };

  const expireEntry = (entry: ActiveLogin) => {
    if (entry.status !== "starting" && entry.status !== "awaiting_user") return;
    entry.status = "expired";
    entry.error = "expired";
    entry.challenge = null;
    clearTimers(entry);
    terminateChild(entry);
  };

  const cancelEntry = (entry: ActiveLogin) => {
    if (entry.status === "starting" || entry.status === "awaiting_user") {
      entry.status = "cancelled";
      entry.challenge = null;
    }
    clearTimers(entry);
    terminateChild(entry);
  };

  return {
    status(loginId?: string): GrokDeviceLoginView {
      if (!active || (loginId && active.id !== loginId)) {
        return { loginId: null, status: "idle" };
      }
      if ((active.status === "starting" || active.status === "awaiting_user") && now() > active.expiresAt) {
        expireEntry(active);
      }
      return toView(active);
    },

    async start(): Promise<
      | { ok: true; challenge: GrokDeviceLoginChallenge; view: GrokDeviceLoginView }
      | { ok: false; reason: GrokDeviceLoginError; view: GrokDeviceLoginView }
    > {
      const grokHome = deps.grokHome?.trim();
      if (!grokHome) {
        return {
          ok: false,
          reason: "missing_grok_home",
          view: { loginId: null, status: "failed", error: "missing_grok_home" },
        };
      }
      if (active) cancelEntry(active);

      const { command, prefixArgs } = resolveGrokLoginCommand(deps.getBinary?.(), deps.env);
      let child: ChildProcess;
      try {
        child = spawnImpl(command, [...prefixArgs, "login", "--device-auth"], {
          stdio: ["ignore", "pipe", "pipe"],
          env: buildGrokLoginEnv(grokHome, deps.env, deps.platform),
          windowsHide: true,
        });
      } catch {
        const failedView: GrokDeviceLoginView = { loginId: null, status: "failed", error: "spawn_failed" };
        return { ok: false, reason: "spawn_failed", view: failedView };
      }

      const id = nextId();
      const entry: ActiveLogin = {
        id,
        child,
        expiresAt: now() + ttlMs,
        challenge: null,
        status: "starting",
        exited: false,
        exitCode: null,
        ttlTimer: null,
        killTimer: null,
      };
      active = entry;

      let handleExitWhileAwaiting: ((code: number | null) => void) | null = null;
      child.once("exit", (code) => {
        entry.exited = true;
        entry.exitCode = typeof code === "number" ? code : null;
        if (entry.killTimer) { clearTimeout(entry.killTimer); entry.killTimer = null; }
        handleExitWhileAwaiting?.(entry.exitCode);
      });
      child.once("error", () => {
        entry.exited = true;
        entry.exitCode = -1;
        if (entry.killTimer) { clearTimeout(entry.killTimer); entry.killTimer = null; }
        handleExitWhileAwaiting?.(-1);
      });

      const hasSpoofedAuthUrl = (text: string, requireBoundary: boolean): boolean => {
        const clean = text.replace(ANSI_ESCAPE_RE, "");
        const re = requireBoundary ? COMPLETED_URL_TOKEN_RE : URL_TOKEN_RE;
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(clean)) !== null) {
          if (isSuspiciousGrokAuthUrl(m[1] ?? m[0])) {
            return true;
          }
        }
        return false;
      };

      const parsed = await new Promise<{ challenge: ParsedGrokDeviceChallenge | null; invalidUrl: boolean }>((resolve) => {
        let settled = false;
        let combined = "";
        let sawSuspiciousUrl = false;
        const finish = (challenge: ParsedGrokDeviceChallenge | null, allowUnboundedFallback = false) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          let resolvedChallenge = challenge;
          if (!resolvedChallenge && allowUnboundedFallback && !sawSuspiciousUrl) {
            const inspected = inspectGrokDeviceCodeOutput(combined, { requireUrlBoundary: false });
            if (inspected.invalid) {
              sawSuspiciousUrl = true;
            } else {
              resolvedChallenge = inspected.challenge;
            }
          }
          if (!resolvedChallenge && !sawSuspiciousUrl && hasSpoofedAuthUrl(combined, false)) {
            sawSuspiciousUrl = true;
          }
          resolve({ challenge: resolvedChallenge, invalidUrl: !resolvedChallenge && sawSuspiciousUrl });
        };
        const timer = setTimeout(() => finish(null, false), challengeTimeoutMs);
        (timer as any)?.unref?.();

        const onChunk = (buf: Buffer | string) => {
          const chunk = typeof buf === "string" ? buf : buf.toString("utf8");
          combined = (combined + chunk).slice(-16_384);
          if (hasSpoofedAuthUrl(combined, true)) {
            sawSuspiciousUrl = true;
            finish(null, false);
            return;
          }
          const inspected = inspectGrokDeviceCodeOutput(combined, { requireUrlBoundary: true });
          if (inspected.invalid) {
            sawSuspiciousUrl = true;
            finish(null, false);
            return;
          }
          if (inspected.challenge) finish(inspected.challenge, false);
        };

        child.stdout?.on("data", onChunk);
        child.stderr?.on("data", onChunk);
        child.once("error", () => finish(null, false));
        child.once("exit", () => finish(null, true));
      });

      if (active !== entry || entry.status !== "starting") {
        terminateChild(entry);
        return { ok: false, reason: "no_challenge", view: toView(entry) };
      }

      if (!parsed.challenge) {
        const reason: GrokDeviceLoginError = parsed.invalidUrl ? "invalid_challenge" : "no_challenge";
        entry.status = "failed";
        entry.error = reason;
        clearTimers(entry);
        terminateChild(entry);
        return { ok: false, reason, view: toView(entry) };
      }

      const challenge: GrokDeviceLoginChallenge = {
        loginId: entry.id,
        verificationUrl: parsed.challenge.verificationUrl,
        userCode: parsed.challenge.userCode,
        expiresAt: entry.expiresAt,
      };
      entry.challenge = challenge;
      entry.status = "awaiting_user";

      const onChildDone = (code: number | null) => {
        clearTimers(entry);
        if (entry.status !== "awaiting_user") return;
        if (code === 0) {
          const probe = probeGrokLoginState(grokHome, { nowMs: now() });
          entry.status = "authenticated";
          entry.account = probe.account;
          entry.challenge = null;
          if (deps.onLoginSuccess) {
            void Promise.resolve().then(() => deps.onLoginSuccess?.(probe)).catch(() => {});
          }
        } else {
          entry.status = "failed";
          entry.error = "login_failed";
          entry.challenge = null;
        }
      };

      if (entry.exited) {
        onChildDone(entry.exitCode);
      } else {
        handleExitWhileAwaiting = onChildDone;
        entry.ttlTimer = setTimeout(() => expireEntry(entry), Math.max(1, entry.expiresAt - now()));
        (entry.ttlTimer as any)?.unref?.();
      }

      return { ok: true, challenge, view: toView(entry) };
    },

    cancel(loginId?: string): boolean {
      if (!active) return false;
      if (loginId && active.id !== loginId) return false;
      if (active.status !== "starting" && active.status !== "awaiting_user") return false;
      cancelEntry(active);
      return true;
    },

    close(): void {
      if (!active) return;
      cancelEntry(active);
      active = null;
    },
  };
}

export type GrokLoginManager = ReturnType<typeof createGrokLoginManager>;
