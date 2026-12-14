// #6238 — Native Windows host_supervisor platform & structured runtime boundaries
// (`config_snapshot.daemon_capabilities.host_platform` and
// `config_snapshot.daemon_capabilities.windows_runtime_boundaries`).
//
// Producer: agent-node/src/runtime/config-apply.ts (`attachWindowsRuntimeBoundaries`)
//           agent-node/src/shared/windows-runtime.ts (`windowsRuntimeBoundariesSummary`)
// Consumer: agent-network-app/src/windows-runtime-boundaries.ts (`daemonHostPlatform`,
//           `daemonWindowsRuntimeBoundaries`)
//
// Invariants:
//   1. `report_status` Zod schema keeps compact `z.unknown().optional()` to protect
//      the #476 `tools/list` byte budget and ensure bad payloads NEVER reject a heartbeat.
//   2. Double-layer strict whitelist sanitization on BOTH ingest (`trustedConfigSnapshotForNode`)
//      and read projection (`GET /api/host-supervisors` and MCP `list_host_supervisors`).
//   3. Forward-compatible & zero regression: legacy / non-Windows daemons that omit these
//      fields produce NO `host_platform` / `windows_runtime_boundaries` keys (never `null` / `{}`).

export const WINDOWS_RUNTIME_BOUNDARY_KINDS = [
  "daemon_supported",
  "cli_only",
  "cli_shared_v2_only",
  "opt_in_disabled",
  "unsupported",
] as const;

export type WindowsRuntimeBoundaryKind = typeof WINDOWS_RUNTIME_BOUNDARY_KINDS[number];

const VALID_BOUNDARY_KIND_SET = new Set<string>(WINDOWS_RUNTIME_BOUNDARY_KINDS);

/** Official NodeJS.Platform allowlist — blocks paths, tokens, and arbitrary noise. */
export const VALID_HOST_PLATFORMS = [
  "aix",
  "android",
  "cygwin",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "netbsd",
  "openbsd",
  "sunos",
  "win32",
] as const;

const VALID_HOST_PLATFORM_SET = new Set<string>(VALID_HOST_PLATFORMS);

const MAX_RUNTIMES = 16;
const MAX_RAW_KEYS_INSPECTED = 64;
const MAX_RUNTIME_KEY_LEN = 64;
const MAX_REASON_LEN = 600;
const MAX_ENTRY_HINT_LEN = 240;
const MAX_JSON_BYTES = 16 * 1024;

const SAFE_RUNTIME_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface WindowsRuntimeBoundaryOut {
  runtime: string;
  kind: WindowsRuntimeBoundaryKind;
  daemon_create_supported: boolean;
  cli_path_available: boolean;
  reason: string;
  entry_hint?: string;
}

export interface WindowsRuntimeBoundaryProjection {
  host_platform?: string;
  windows_runtime_boundaries?: Record<string, WindowsRuntimeBoundaryOut>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function sanitizeRuntimeKey(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RUNTIME_KEY_LEN) return undefined;
  if (FORBIDDEN_KEYS.has(trimmed)) return undefined;
  if (!SAFE_RUNTIME_KEY_RE.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Scrub accidental credentials, tokens, or real host home paths while keeping
 * generic placeholders like `%USERPROFILE%\.anet\opencode-shared-server.json` intact.
 */
function sanitizeBoundaryText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  let text = raw
    .replace(/\0/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!text) return "";
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer [REDACTED]")
    .replace(/\bAuthorization\s*:\s*[^\s,;]+(?:\s+[^\s,;]+)?/gi, "Authorization: [REDACTED]")
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, "https://[REDACTED]@")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|(?:utok|ntok)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16})\b/g,
      "[REDACTED]",
    )
    .replace(/(?<![A-Za-z0-9._-])\/(?:home|Users)\/[^\s"'`,;)\]]+/g, "<home-path>")
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\s"'`,;)\]]+/gi, "<windows-home-path>");
  if (text.length > maxLen) {
    text = text.slice(0, maxLen).trimEnd();
  }
  return text;
}

/** Sanitize `daemon_capabilities.host_platform`. Invalid/absent ⇒ `undefined` (omitted). */
export function sanitizeHostPlatform(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (!norm || norm.length > 32) return undefined;
  return VALID_HOST_PLATFORM_SET.has(norm) ? norm : undefined;
}

/**
 * Strictly whitelist-sanitize `daemon_capabilities.windows_runtime_boundaries`.
 * Rejects oversized (>16 KB) or non-object payloads, drops extra/sensitive fields,
 * and returns `undefined` when empty so callers omit the key completely.
 */
export function sanitizeWindowsRuntimeBoundaries(
  raw: unknown,
): Record<string, WindowsRuntimeBoundaryOut> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.length > MAX_RAW_KEYS_INSPECTED) return undefined;
  try {
    const encoded = JSON.stringify(raw);
    if (typeof encoded !== "string" || Buffer.byteLength(encoded, "utf8") > MAX_JSON_BYTES) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const out: Record<string, WindowsRuntimeBoundaryOut> = {};
  let count = 0;
  for (const rawKey of keys) {
    if (count >= MAX_RUNTIMES) break;
    const keySafe = sanitizeRuntimeKey(rawKey);
    if (!keySafe) continue;
    const rawVal = raw[rawKey];
    if (!isPlainObject(rawVal)) continue;

    // `daemon_create_supported` is the safety gate — require an explicit boolean.
    if (typeof rawVal.daemon_create_supported !== "boolean") continue;
    const daemonCreateSupported = rawVal.daemon_create_supported;

    const runtime = sanitizeRuntimeKey(rawVal.runtime) ?? keySafe;
    const rawKind = typeof rawVal.kind === "string" ? rawVal.kind.trim() : "";
    let kind: WindowsRuntimeBoundaryKind;
    if (daemonCreateSupported) {
      // Never allow a self-contradictory `daemon_create_supported: true` + `unsupported` pair.
      kind = "daemon_supported";
    } else if (VALID_BOUNDARY_KIND_SET.has(rawKind) && rawKind !== "daemon_supported") {
      kind = rawKind as WindowsRuntimeBoundaryKind;
    } else {
      kind = "unsupported";
    }

    const cliPathAvailable = rawVal.cli_path_available === true;
    const reason = sanitizeBoundaryText(rawVal.reason, MAX_REASON_LEN);
    const entryHint = sanitizeBoundaryText(rawVal.entry_hint, MAX_ENTRY_HINT_LEN);

    const entry: WindowsRuntimeBoundaryOut = {
      runtime,
      kind,
      daemon_create_supported: daemonCreateSupported,
      cli_path_available: cliPathAvailable,
      reason,
      ...(entryHint ? { entry_hint: entryHint } : {}),
    };
    out[runtime] = entry;
    count += 1;
  }

  return count > 0 ? out : undefined;
}

/**
 * Read-side extractor for `GET /api/host-supervisors` and MCP `list_host_supervisors`.
 * Absent on legacy / non-Windows daemons ⇒ returns `{}` (keys completely omitted).
 */
export function sanitizeWindowsRuntimeBoundaryCapabilities(
  snapshot: unknown,
): WindowsRuntimeBoundaryProjection {
  if (!isPlainObject(snapshot)) return {};
  const caps = snapshot.daemon_capabilities;
  if (!isPlainObject(caps)) return {};
  const out: WindowsRuntimeBoundaryProjection = {};
  const hostPlatform = sanitizeHostPlatform(caps.host_platform);
  if (hostPlatform !== undefined) {
    out.host_platform = hostPlatform;
  }
  const boundaries = sanitizeWindowsRuntimeBoundaries(caps.windows_runtime_boundaries);
  if (boundaries !== undefined) {
    out.windows_runtime_boundaries = boundaries;
  }
  return out;
}

/** Ingest-time sanitizer called by `trustedConfigSnapshotForNode()` on `report_status`. */
export function sanitizeWindowsRuntimeBoundariesSnapshotInPlace(copy: Record<string, unknown>): void {
  const rawCaps = copy.daemon_capabilities;
  if (!isPlainObject(rawCaps)) return;
  if (!("host_platform" in rawCaps) && !("windows_runtime_boundaries" in rawCaps)) return;

  const caps: Record<string, unknown> = { ...rawCaps };
  if ("host_platform" in caps) {
    const cleaned = sanitizeHostPlatform(caps.host_platform);
    if (cleaned !== undefined) {
      caps.host_platform = cleaned;
    } else {
      delete caps.host_platform;
    }
  }
  if ("windows_runtime_boundaries" in caps) {
    const cleaned = sanitizeWindowsRuntimeBoundaries(caps.windows_runtime_boundaries);
    if (cleaned !== undefined) {
      caps.windows_runtime_boundaries = cleaned;
    } else {
      delete caps.windows_runtime_boundaries;
    }
  }
  copy.daemon_capabilities = caps;
}
