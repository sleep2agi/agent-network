// #6131 — Read-only masked Codex login state probe + single-node isolated
// `codex login --device-auth` controller for `codex` / `codex-app-server` nodes.
//
// Security boundaries:
//   1. Reads ONLY this node's own `CODEX_HOME/auth.json` (regular file <= 256 KiB,
//      no symlinks, never copies/reads another node's credentials).
//   2. Extracts account email/id in-memory from JWT payload/metadata and masks
//      immediately via `maskCodexAccount()` before returning or storing anything;
//      never logs, persists, or emits raw JWTs, refresh/access tokens, API keys,
//      or plaintext emails.
//   3. Single-node `codex login --device-auth` spawns with hardcoded argv, no shell,
//      `windowsHide: true`, and an allowlisted isolated env pinned to THIS node's
//      `CODEX_HOME` (stripping `OPENAI_API_KEY`, `CODEX_API_KEY`, `NODE_OPTIONS`).
//   4. Strictly enforces `verificationUrl === "https://auth.openai.com/codex/device"`
//      and uppercase `XXXX-YYYY` userCode allowlist; rejects spoofed URLs/codes and
//      always terminates child processes on cancel, timeout, expiry, or shutdown.

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accessTokenExpiry, fingerprintRefreshToken } from "../codex-auth-fingerprint.js";
import { withWindowsChildPath } from "../shared/windows-child-env.js";
import { maskAgyAccount } from "./agy-quota.js";
import { findPackageDirUpward } from "./codex-bin.js";
import type { ModelAuthState } from "./codex-health.js";

export const CODEX_DEVICE_VERIFICATION_URL = "https://auth.openai.com/codex/device" as const;
export const CODEX_AUTH_JSON_MAX_BYTES = 256 * 1024;
export const CODEX_LOGIN_CHALLENGE_TIMEOUT_MS = 15_000;
export const CODEX_LOGIN_DEFAULT_TTL_MS = 15 * 60_000;

export type CodexLoginState = "logged_in" | "expired" | "needs_login";

export interface CodexAuthProbeResult {
  state: CodexLoginState;
  account: string | null;
}

export interface CodexLoginSnapshot {
  codex_login_capable: true;
  codex_login_state: CodexLoginState;
  codex_account: string | null;
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const URL_TOKEN_RE = /https?:\/\/[^\s"'<>()]+/gi;
const COMPLETED_URL_TOKEN_RE = /(https?:\/\/[^\s"'<>()]+)(?=[\s"'<>()])/gi;
const DEVICE_CODE_LINE_RE = /^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$/;
const DEVICE_CODE_INLINE_RE = /\b(?:code|enter)\b[^A-Z0-9\n]{0,24}\b([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/i;
const VALID_DEVICE_CODE_RE = /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/;
const CODEX_SECRET_PREFIX_RE = /^(?:rt_|sess-|oa_|oat_|org-|proj_)/i;
const ALLOWED_ENV_KEYS = [
  "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR",
  "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ",
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CODEX_CA_CERTIFICATE",
] as const;

/** Mask a Codex account identifier with the same `#6115` rule, rejecting OpenAI/Codex token prefixes. */
export function maskCodexAccount(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (CODEX_SECRET_PREFIX_RE.test(raw.trim())) return null;
  return maskAgyAccount(raw);
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function emailFromJwtPayload(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null;
  const profile = payload["https://api.openai.com/profile"];
  const profileEmail = profile && typeof profile === "object" && !Array.isArray(profile)
    ? (profile as Record<string, unknown>).email
    : undefined;
  for (const candidate of [payload.email, profileEmail]) {
    const masked = maskCodexAccount(candidate);
    if (masked) return masked;
  }
  return null;
}

function extractMaskedAccountFromAuth(root: Record<string, unknown>): string | null {
  const tokens = root.tokens && typeof root.tokens === "object" && !Array.isArray(root.tokens)
    ? (root.tokens as Record<string, unknown>)
    : null;
  for (const jwt of [tokens?.id_token, root.id_token, tokens?.access_token, root.access_token]) {
    const masked = emailFromJwtPayload(decodeJwtPayload(jwt));
    if (masked) return masked;
  }
  for (const candidate of [tokens?.email, root.email, tokens?.account_id, root.account_id]) {
    const masked = maskCodexAccount(candidate);
    if (masked) return masked;
  }
  return null;
}

/** Pure parser: classify a node's `auth.json` into three login states + source-masked account. */
export function extractCodexAuthState(
  authJsonText: string,
  opts: { nowMs?: number; modelAuthState?: ModelAuthState } = {},
): CodexAuthProbeResult {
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
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { state: "needs_login", account: null };
  }
  const root = parsed as Record<string, unknown>;
  const tokens = root.tokens && typeof root.tokens === "object" && !Array.isArray(root.tokens)
    ? (root.tokens as Record<string, unknown>)
    : null;

  const hasRefresh = fingerprintRefreshToken(authJsonText) !== null;
  const hasAccess = [tokens?.access_token, root.access_token].some(
    (v) => typeof v === "string" && v.trim() !== "",
  );
  const hasApiKey = typeof root.OPENAI_API_KEY === "string" && root.OPENAI_API_KEY.trim() !== "";

  if (hasRefresh || hasAccess) {
    const account = extractMaskedAccountFromAuth(root);
    const expiry = accessTokenExpiry(authJsonText);
    const isExpired = opts.modelAuthState === "expired"
      || (expiry !== null && expiry.getTime() <= nowMs);
    return { state: isExpired ? "expired" : "logged_in", account };
  }
  if (hasApiKey) {
    return {
      state: opts.modelAuthState === "expired" ? "expired" : "logged_in",
      account: null,
    };
  }
  return { state: "needs_login", account: null };
}

/** Read-only probe of THIS node's private `CODEX_HOME/auth.json`. Fail-closed on any error. */
export function probeCodexLoginState(
  codexHome: string | undefined,
  opts: { nowMs?: number; modelAuthState?: ModelAuthState } = {},
): CodexAuthProbeResult {
  if (!codexHome || !codexHome.trim()) {
    return { state: "needs_login", account: null };
  }
  const authPath = join(codexHome, "auth.json");
  try {
    const st = lstatSync(authPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > CODEX_AUTH_JSON_MAX_BYTES) {
      return { state: "needs_login", account: null };
    }
    const text = readFileSync(authPath, "utf8");
    return extractCodexAuthState(text, opts);
  } catch {
    return { state: "needs_login", account: null };
  }
}

export interface CodexLoginStateMonitorOptions {
  readonly codexHome: string;
  readonly getModelAuthState?: () => ModelAuthState;
  readonly minIntervalMs?: number;
  readonly now?: () => number;
}

export function createCodexLoginStateMonitor(opts: CodexLoginStateMonitorOptions) {
  const minInterval = opts.minIntervalMs ?? 60_000;
  const now = opts.now ?? Date.now;
  let cached: CodexAuthProbeResult = { state: "needs_login", account: null };
  let computedAt = -Infinity;

  const compute = (): CodexAuthProbeResult => probeCodexLoginState(opts.codexHome, {
    nowMs: now(),
    modelAuthState: opts.getModelAuthState?.(),
  });

  return {
    refresh(): CodexAuthProbeResult {
      try { cached = compute(); } catch { cached = { state: "needs_login", account: null }; }
      computedAt = now();
      return { ...cached };
    },
    current(): CodexAuthProbeResult {
      if (now() - computedAt >= minInterval) return this.refresh();
      return { ...cached };
    },
    tick(): boolean {
      const before = `${cached.state}|${cached.account ?? ""}`;
      const next = this.refresh();
      return `${next.state}|${next.account ?? ""}` !== before;
    },
    snapshot(): CodexLoginSnapshot {
      const cur = this.current();
      return {
        codex_login_capable: true,
        codex_login_state: cur.state,
        codex_account: cur.account,
      };
    },
  };
}

export type CodexLoginStateMonitor = ReturnType<typeof createCodexLoginStateMonitor>;

export interface ParsedCodexDeviceChallenge {
  verificationUrl: typeof CODEX_DEVICE_VERIFICATION_URL;
  userCode: string;
}

/** Strict allowlist parser for `codex login --device-auth` stdout/stderr. */
export function parseCodexDeviceCodeOutput(rawText: string): ParsedCodexDeviceChallenge | null {
  if (typeof rawText !== "string" || !rawText) return null;
  const cleaned = rawText.replace(ANSI_ESCAPE_RE, "");

  const urls = cleaned.match(URL_TOKEN_RE) ?? [];
  let sawExactUrl = false;
  for (const rawUrl of urls) {
    const normalized = rawUrl.replace(/[.,;:]+$/, "");
    if (normalized === CODEX_DEVICE_VERIFICATION_URL) {
      sawExactUrl = true;
    } else if (/device|oauth|auth\.openai\.com/i.test(normalized)) {
      // Reject any spoofed/tampered auth or device URL (e.g. extra query, wrong host, http://).
      return null;
    }
  }
  if (!sawExactUrl) return null;

  let userCode: string | null = null;
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    const ownLine = DEVICE_CODE_LINE_RE.exec(trimmed);
    if (ownLine?.[1] && VALID_DEVICE_CODE_RE.test(ownLine[1])) {
      userCode = ownLine[1];
      break;
    }
    const inline = DEVICE_CODE_INLINE_RE.exec(trimmed);
    if (inline?.[1] && VALID_DEVICE_CODE_RE.test(inline[1])) {
      userCode = inline[1];
      break;
    }
  }
  if (!userCode) return null;
  return { verificationUrl: CODEX_DEVICE_VERIFICATION_URL, userCode };
}

/** Minimal isolated env pinned to THIS node's `CODEX_HOME` (never inherits API keys or NODE_OPTIONS). */
export function buildCodexLoginEnv(
  codexHome: string,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_ENV_KEYS) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return withWindowsChildPath({ ...env, CODEX_HOME: codexHome });
}

/** Resolve the `codex` command + prefix args (supports explicit binary or bundled `@openai/codex`). */
export function resolveCodexLoginCommand(
  explicitBinary?: string,
  fromUrl: string = import.meta.url,
): { command: string; prefixArgs: string[] } {
  if (explicitBinary && explicitBinary.trim()) {
    return { command: explicitBinary.trim(), prefixArgs: [] };
  }
  try {
    const start = dirname(fromUrl.startsWith("file:") ? fileURLToPath(fromUrl) : fromUrl);
    const pkgDir = findPackageDirUpward(start, "@openai/codex");
    const bundledJs = pkgDir ? join(pkgDir, "bin", "codex.js") : null;
    if (bundledJs && existsSync(bundledJs)) {
      return { command: process.execPath, prefixArgs: [bundledJs] };
    }
  } catch { /* fall through to PATH lookup */ }
  return { command: "codex", prefixArgs: [] };
}

export type CodexDeviceLoginStatus =
  | "idle"
  | "starting"
  | "awaiting_user"
  | "authenticated"
  | "cancelled"
  | "failed"
  | "expired";

export type CodexDeviceLoginError =
  | "missing_codex_home"
  | "spawn_failed"
  | "no_challenge"
  | "invalid_challenge"
  | "login_failed"
  | "expired";

export interface CodexDeviceLoginChallenge {
  loginId: string;
  verificationUrl: typeof CODEX_DEVICE_VERIFICATION_URL;
  userCode: string;
  expiresAt: number;
}

export interface CodexDeviceLoginView {
  loginId: string | null;
  status: CodexDeviceLoginStatus;
  challenge?: CodexDeviceLoginChallenge;
  error?: CodexDeviceLoginError;
  account?: string | null;
}

export interface CodexLoginManagerDeps {
  readonly codexHome: string;
  readonly getBinary?: () => string | undefined;
  readonly spawnImpl?: typeof spawn;
  readonly now?: () => number;
  readonly nextId?: () => string;
  readonly challengeTimeoutMs?: number;
  readonly ttlMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly onLoginSuccess?: (probe: CodexAuthProbeResult) => void | Promise<void>;
}

interface ActiveLogin {
  id: string;
  child: ChildProcess;
  expiresAt: number;
  challenge: CodexDeviceLoginChallenge | null;
  status: CodexDeviceLoginStatus;
  error?: CodexDeviceLoginError;
  account?: string | null;
  exited: boolean;
  exitCode: number | null;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Idempotently ensure `codexHome` exists as a private (0700) real directory
 * before spawning `codex login --device-auth`. Refuses symlinks and non-dirs
 * (fail closed) so we never follow a planted symlink or overwrite a file.
 */
export function ensureCodexHomeDir(codexHome: string): boolean {
  try {
    const st = lstatSync(codexHome);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err: any) {
    if (err?.code !== "ENOENT") return false;
  }
  try {
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    const st = lstatSync(codexHome);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    try { chmodSync(codexHome, 0o700); } catch { /* win32 */ }
    return true;
  } catch {
    return false;
  }
}

export function createCodexLoginManager(deps: CodexLoginManagerDeps) {
  const spawnImpl = deps.spawnImpl ?? spawn;
  const now = deps.now ?? Date.now;
  const nextId = deps.nextId ?? randomUUID;
  const challengeTimeoutMs = Math.max(50, deps.challengeTimeoutMs ?? CODEX_LOGIN_CHALLENGE_TIMEOUT_MS);
  const ttlMs = Math.max(50, deps.ttlMs ?? CODEX_LOGIN_DEFAULT_TTL_MS);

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
      }, 1_000);
      (entry.killTimer as any)?.unref?.();
    }
  };

  const toView = (entry: ActiveLogin | null): CodexDeviceLoginView => {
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
    status(loginId?: string): CodexDeviceLoginView {
      if (!active || (loginId && active.id !== loginId)) {
        return { loginId: null, status: "idle" };
      }
      if ((active.status === "starting" || active.status === "awaiting_user") && now() > active.expiresAt) {
        expireEntry(active);
      }
      return toView(active);
    },

    async start(): Promise<
      | { ok: true; challenge: CodexDeviceLoginChallenge; view: CodexDeviceLoginView }
      | { ok: false; reason: CodexDeviceLoginError; view: CodexDeviceLoginView }
    > {
      const codexHome = deps.codexHome?.trim();
      if (!codexHome || !ensureCodexHomeDir(codexHome)) {
        return {
          ok: false,
          reason: "missing_codex_home",
          view: { loginId: null, status: "failed", error: "missing_codex_home" },
        };
      }
      if (active) cancelEntry(active);

      const { command, prefixArgs } = resolveCodexLoginCommand(deps.getBinary?.());
      let child: ChildProcess;
      try {
        child = spawnImpl(command, [...prefixArgs, "login", "--device-auth"], {
          stdio: ["ignore", "pipe", "pipe"],
          env: buildCodexLoginEnv(codexHome, deps.env),
          windowsHide: true,
        });
      } catch {
        const failedView: CodexDeviceLoginView = { loginId: null, status: "failed", error: "spawn_failed" };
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
        handleExitWhileAwaiting?.(entry.exitCode);
      });
      child.once("error", () => {
        entry.exited = true;
        entry.exitCode = -1;
        handleExitWhileAwaiting?.(-1);
      });

      const hasSpoofedAuthUrl = (text: string, requireBoundary: boolean): boolean => {
        const clean = text.replace(ANSI_ESCAPE_RE, "");
        const re = requireBoundary ? COMPLETED_URL_TOKEN_RE : URL_TOKEN_RE;
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(clean)) !== null) {
          const norm = (m[1] ?? m[0]).replace(/[.,;:]+$/, "");
          if (norm !== CODEX_DEVICE_VERIFICATION_URL && /device|oauth|auth\.openai\.com/i.test(norm)) {
            return true;
          }
        }
        return false;
      };

      const parsed = await new Promise<{ challenge: ParsedCodexDeviceChallenge | null; invalidUrl: boolean }>((resolve) => {
        let settled = false;
        let combined = "";
        let sawSuspiciousUrl = false;
        const finish = (challenge: ParsedCodexDeviceChallenge | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!challenge && !sawSuspiciousUrl && hasSpoofedAuthUrl(combined, false)) {
            sawSuspiciousUrl = true;
          }
          resolve({ challenge, invalidUrl: !challenge && sawSuspiciousUrl });
        };
        const timer = setTimeout(() => finish(null), challengeTimeoutMs);
        (timer as any)?.unref?.();

        const onChunk = (buf: Buffer | string) => {
          const chunk = typeof buf === "string" ? buf : buf.toString("utf8");
          combined = (combined + chunk).slice(-16_384);
          if (hasSpoofedAuthUrl(combined, true)) {
            sawSuspiciousUrl = true;
            finish(null);
            return;
          }
          const c = parseCodexDeviceCodeOutput(combined);
          if (c) finish(c);
        };

        child.stdout?.on("data", onChunk);
        child.stderr?.on("data", onChunk);
        child.once("error", () => finish(null));
        child.once("exit", () => finish(null));
      });

      if (active !== entry || entry.status !== "starting") {
        terminateChild(entry);
        return { ok: false, reason: "no_challenge", view: toView(entry) };
      }

      if (!parsed.challenge) {
        const reason: CodexDeviceLoginError = parsed.invalidUrl ? "invalid_challenge" : "no_challenge";
        entry.status = "failed";
        entry.error = reason;
        clearTimers(entry);
        terminateChild(entry);
        return { ok: false, reason, view: toView(entry) };
      }

      const challenge: CodexDeviceLoginChallenge = {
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
          const probe = probeCodexLoginState(codexHome, { nowMs: now() });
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

export type CodexLoginManager = ReturnType<typeof createCodexLoginManager>;
