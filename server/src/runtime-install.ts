// #6197 PR 2 — Hub-side control plane for one-click host-supervisor runtime CLI
// installation (`POST /api/nodes/:daemonNodeId/runtime-install` &
// `GET /api/nodes/:daemonNodeId/runtime-install/:requestId`).
//
// Zero DB migrations, zero new MCP tools (REST-only control plane), SQLite + PostgreSQL compatible:
//   - Reuses existing `node_rules_requests` doorbell (`runtime_install_start`,
//     `runtime_install_read`, `runtime_readiness_refresh`), SSE push, and long-poll wakeup.
//   - Strictly enforces network `owner` / global `admin` RBAC (rejects node tokens,
//     plain `member`, `viewer`, and cross-network callers with 403 fail-closed).
//   - Validates target node is an online `host_supervisor` and checks
//     `daemon_capabilities.runtime_install_capable === true` up front so legacy
//     daemons fail fast with structured 409 `daemon_runtime_install_unsupported`
//     instead of waiting 60s on a blind doorbell.
//   - Phase 1 strict allowlist: `runtime === "codex"` only.
//   - Double-sanitizes all capability projections and ack payloads, scrubbing tokens,
//     proxy/registry credentials, host paths, and stack traces before persistence & read.

import { db } from "./db.js";
import { parseDbTimestampMs } from "./db-timestamp.js";
import { isHumanToken } from "./human-token.js";
import { noteTerminalResultRead } from "./node-request-retention.js";
import { pushEvent } from "./push.js";
import { isRulesFileNonTerminalStatus, RULES_REQUEST_STALE_MS } from "./rules-file-result.js";
import { expireRulesFileRequest } from "./rules-file-timeout.js";
import { sanitizeRuntimeReadiness, type RuntimeReadinessOut } from "./runtime-readiness.js";
import { canUserManageNode, userManageScope } from "./user-grants.js";

export const INSTALLABLE_RUNTIMES = ["codex"] as const;
export type InstallableRuntime = typeof INSTALLABLE_RUNTIMES[number];

export const RUNTIME_INSTALL_STATES = ["installing", "verifying", "succeeded", "failed"] as const;
export type RuntimeInstallState = typeof RUNTIME_INSTALL_STATES[number];

export type RuntimeInstallOp =
  | "runtime_install_start"
  | "runtime_install_read"
  | "runtime_readiness_refresh";

export const RUNTIME_INSTALL_MAX_BODY_BYTES = 4096;
export const RUNTIME_INSTALL_WAIT_MAX_MS = 25_000;
export const RUNTIME_INSTALL_START_DEFAULT_WAIT_MS = 15_000;
export const RUNTIME_INSTALL_POLL_DEFAULT_WAIT_MS = 8_000;
export const RUNTIME_INSTALL_RECHECK_DEFAULT_WAIT_MS = 15_000;
export const DAEMON_ONLINE_WINDOW_MS = 5 * 60_000;

const INSTALLABLE_RUNTIME_SET: ReadonlySet<string> = new Set(INSTALLABLE_RUNTIMES);
const INSTALL_STATE_SET: ReadonlySet<string> = new Set(RUNTIME_INSTALL_STATES);
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;
const ERROR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ISO_TS_RE = /^[0-9T:.\-+Z ]{8,40}$/;

const SECRET_SCRUB_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "Bearer [REDACTED]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{4,}/gi, "Basic [REDACTED]"],
  [/\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@"],
  [
    /\b(?:sk-[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_-]{8,}|ntok_[A-Za-z0-9_-]{8,}|utok_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9._-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?)/g,
    "[REDACTED]",
  ],
  [
    /\b((?:auth_?token|access_?token|refresh_?token|api_?key|password|passwd|secret|_authToken|_auth)\s*[=:]\s*)([^\s,;'"`]+)/gi,
    "$1[REDACTED]",
  ],
  [/(?:\/Users\/|\/home\/)[^/\s:'"`]+/g, "~"],
  [/[A-Za-z]:\\Users\\[^\\\s:'"`]+/g, "~"],
];

export function isInstallableRuntime(raw: unknown): raw is InstallableRuntime {
  return typeof raw === "string" && INSTALLABLE_RUNTIME_SET.has(raw);
}

export function isRuntimeInstallOp(op: string): op is RuntimeInstallOp {
  return op === "runtime_install_start"
    || op === "runtime_install_read"
    || op === "runtime_readiness_refresh";
}

export interface RuntimeInstallCapabilityProjection {
  runtime_install_capable?: boolean;
  installable_runtimes?: InstallableRuntime[];
}

/** Sanitize `daemon_capabilities.installable_runtimes` to deduped Phase-1 allowlist values. */
export function sanitizeInstallableRuntimes(raw: unknown): InstallableRuntime[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<InstallableRuntime>();
  const out: InstallableRuntime[] = [];
  for (const item of raw) {
    if (out.length >= 16) break;
    if (isInstallableRuntime(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Extract sanitized runtime-install capabilities from a parsed `config_snapshot`.
 * Absent on legacy daemons ⇒ keys stay omitted (never fabricated `false` / `[]`).
 */
export function sanitizeRuntimeInstallCapability(snapshot: unknown): RuntimeInstallCapabilityProjection {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return {};
  const snap = snapshot as Record<string, unknown>;
  const caps = snap.daemon_capabilities;
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) return {};
  const c = caps as Record<string, unknown>;
  const out: RuntimeInstallCapabilityProjection = {};
  if (typeof c.runtime_install_capable === "boolean") {
    out.runtime_install_capable = c.runtime_install_capable;
  }
  if ("installable_runtimes" in c) {
    const cleaned = sanitizeInstallableRuntimes(c.installable_runtimes);
    if (cleaned !== undefined) {
      out.installable_runtimes = cleaned;
    }
  }
  return out;
}

/** Ingest-time sanitizer called by `trustedConfigSnapshotForNode()` on `report_status`. */
export function sanitizeRuntimeInstallSnapshotInPlace(copy: Record<string, unknown>): void {
  const rawCaps = copy.daemon_capabilities;
  if (!rawCaps || typeof rawCaps !== "object" || Array.isArray(rawCaps)) return;
  const caps = { ...(rawCaps as Record<string, unknown>) };
  let touched = false;
  if ("runtime_install_capable" in caps) {
    touched = true;
    if (typeof caps.runtime_install_capable !== "boolean") {
      delete caps.runtime_install_capable;
    }
  }
  if ("installable_runtimes" in caps) {
    touched = true;
    const cleaned = sanitizeInstallableRuntimes(caps.installable_runtimes);
    if (cleaned !== undefined) {
      caps.installable_runtimes = cleaned;
    } else {
      delete caps.installable_runtimes;
    }
  }
  if (touched) {
    copy.daemon_capabilities = caps;
  }
}

export function sanitizeRuntimeInstallErrorCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return ERROR_CODE_RE.test(trimmed) ? trimmed : null;
}

/**
 * Scrub stack traces, bearer/API tokens, proxy credentials, and home paths from any
 * error message before storing in DB or returning over HTTP.
 */
export function sanitizeRuntimeInstallErrorMessage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/\r\n?/g, "\n").replace(/\0/g, "");
  const lines = normalized.split("\n");
  let firstLine = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Drop stack frames / Python tracebacks immediately.
    if (/^at\s+\S/.test(trimmed) || /^Traceback\b/i.test(trimmed) || /^File\s+"/.test(trimmed)) {
      break;
    }
    firstLine = trimmed;
    break;
  }
  if (!firstLine) return null;
  // Also truncate inline stack frames if flattened onto a single line.
  firstLine = firstLine.replace(/\s+at\s+(?:async\s+)?[A-Za-z0-9_$<>.[\]]+\s*\([^)]*\).*$/, "").trim();
  let scrubbed = firstLine;
  for (const [pattern, replacement] of SECRET_SCRUB_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, replacement);
  }
  scrubbed = scrubbed.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  if (!scrubbed) return null;
  return scrubbed.slice(0, 300);
}

export function sanitizeRuntimeInstallStage(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  let s = raw.replace(/[\r\n\0]/g, " ").trim();
  if (!s) return fallback;
  for (const [pattern, replacement] of SECRET_SCRUB_PATTERNS) {
    s = s.replace(pattern, replacement);
  }
  s = s.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 64);
  return s || fallback;
}

export function sanitizeRuntimeInstallVersion(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return VERSION_RE.test(trimmed) ? trimmed : null;
}

export interface RuntimeInstallProgressView {
  request_id: string;
  runtime: InstallableRuntime;
  state: RuntimeInstallState;
  stage: string;
  version: string | null;
  error_code: string | null;
  error_message: string | null;
}

export interface RuntimeReadinessRefreshView {
  refreshed: boolean;
  checked_at?: string;
  runtime_readiness?: Record<string, RuntimeReadinessOut>;
}

/** Whitelist-validate a node's JSON result for `runtime_install_start` / `runtime_install_read`. */
export function sanitizeRuntimeInstallProgressResult(
  rawJson: unknown,
  fallbackRequestId: string,
  expectedRuntime: InstallableRuntime = "codex",
): { ok: true; payload: RuntimeInstallProgressView } | { ok: false; error: "invalid_runtime_install_result" } {
  if (typeof rawJson !== "string" || !rawJson.trim() || rawJson.length > 8192) {
    return { ok: false, error: "invalid_runtime_install_result" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: "invalid_runtime_install_result" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "invalid_runtime_install_result" };
  }
  const obj = parsed as Record<string, unknown>;

  let requestId = fallbackRequestId;
  if (obj.request_id !== undefined && obj.request_id !== null && obj.request_id !== "") {
    if (typeof obj.request_id !== "string" || !REQUEST_ID_RE.test(obj.request_id.trim())) {
      return { ok: false, error: "invalid_runtime_install_result" };
    }
    requestId = obj.request_id.trim();
  }
  if (!REQUEST_ID_RE.test(requestId)) {
    return { ok: false, error: "invalid_runtime_install_result" };
  }

  let runtime: InstallableRuntime = expectedRuntime;
  if (obj.runtime !== undefined && obj.runtime !== null) {
    if (!isInstallableRuntime(obj.runtime)) {
      return { ok: false, error: "invalid_runtime_install_result" };
    }
    runtime = obj.runtime;
  }

  if (typeof obj.state !== "string" || !INSTALL_STATE_SET.has(obj.state)) {
    return { ok: false, error: "invalid_runtime_install_result" };
  }
  const state = obj.state as RuntimeInstallState;
  const stage = sanitizeRuntimeInstallStage(obj.stage, state);
  const version = sanitizeRuntimeInstallVersion(obj.version);
  const errorCode = sanitizeRuntimeInstallErrorCode(obj.error_code);
  const errorMessage = sanitizeRuntimeInstallErrorMessage(obj.error_message);

  return {
    ok: true,
    payload: {
      request_id: requestId,
      runtime,
      state,
      stage,
      version,
      error_code: errorCode,
      error_message: errorMessage,
    },
  };
}

/** Whitelist-validate a node's JSON result for `runtime_readiness_refresh`. */
export function sanitizeRuntimeReadinessRefreshResult(
  rawJson: unknown,
): { ok: true; payload: RuntimeReadinessRefreshView } | { ok: false; error: "invalid_runtime_install_result" } {
  if (rawJson === undefined || rawJson === null || (typeof rawJson === "string" && !rawJson.trim())) {
    return { ok: true, payload: { refreshed: true } };
  }
  if (typeof rawJson !== "string" || rawJson.length > 24_576) {
    return { ok: false, error: "invalid_runtime_install_result" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: "invalid_runtime_install_result" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "invalid_runtime_install_result" };
  }
  const obj = parsed as Record<string, unknown>;
  const refreshed = typeof obj.refreshed === "boolean" ? obj.refreshed : true;
  const checkedAt = typeof obj.checked_at === "string" && ISO_TS_RE.test(obj.checked_at.trim())
    ? obj.checked_at.trim()
    : undefined;
  const readiness = sanitizeRuntimeReadiness(obj.runtime_readiness);
  return {
    ok: true,
    payload: {
      refreshed,
      ...(checkedAt ? { checked_at: checkedAt } : {}),
      ...(readiness ? { runtime_readiness: readiness } : {}),
    },
  };
}

/** Invoked by `ack_rules_file_request` before writing `node_rules_requests` for any runtime-install op. */
export function validateRuntimeInstallAckForStorage(
  op: RuntimeInstallOp,
  status: "done" | "failed",
  content: string | undefined,
  ackError: string | undefined,
  doorbellRequestId: string,
  existingFileName?: string | null,
): { status: "done" | "failed"; content: string | null; error: string | null; fileName: string | null } {
  if (status !== "done") {
    const cleanErr = sanitizeRuntimeInstallErrorMessage(ackError) ?? "runtime_install_failed";
    return {
      status: "failed",
      content: null,
      error: cleanErr,
      fileName: op === "runtime_install_start"
        ? (existingFileName ?? doorbellRequestId)
        : (existingFileName ?? null),
    };
  }
  if (op === "runtime_readiness_refresh") {
    const checked = sanitizeRuntimeReadinessRefreshResult(content);
    if (!checked.ok) {
      return { status: "failed", content: null, error: "invalid_runtime_install_result", fileName: null };
    }
    return { status: "done", content: JSON.stringify(checked.payload), error: null, fileName: null };
  }
  const fallbackId = op === "runtime_install_read" && existingFileName
    ? existingFileName
    : doorbellRequestId;
  const checked = sanitizeRuntimeInstallProgressResult(content, fallbackId, "codex");
  if (!checked.ok) {
    return {
      status: "failed",
      content: null,
      error: "invalid_runtime_install_result",
      fileName: existingFileName ?? doorbellRequestId,
    };
  }
  const canonicalId = op === "runtime_install_start"
    ? checked.payload.request_id
    : (existingFileName ?? checked.payload.request_id);
  return {
    status: "done",
    content: JSON.stringify(checked.payload),
    error: null,
    fileName: canonicalId,
  };
}

export interface RuntimeInstallCaller {
  authCtx: { userId: string; networkId: string | null; tokenId: string | null; isNodeChild?: boolean } | null;
  rawCredential: string;
  isAdmin: boolean;
  requestedNetworkId?: string | null;
  networkRole: (networkId: string) => string | null;
}

interface TargetDaemonRow {
  node_id: string;
  alias: string | null;
  network_id: string | null;
  department_id: string | null;
  lifecycle_state: string | null;
  config_snapshot: string | null;
}

interface AuthorizedDaemon {
  node: TargetDaemonRow;
  networkId: string;
  tokenId: string;
  snapshot: Record<string, unknown>;
  capability: RuntimeInstallCapabilityProjection;
}

type AuthDaemonResult =
  | { ok: true; daemon: AuthorizedDaemon }
  | { ok: false; httpStatus: 400 | 401 | 403 | 404 | 409; body: { ok: false; error: string; message?: string } };

function parseSnapshotObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return {};
}

function authorizeRuntimeInstallTarget(
  caller: RuntimeInstallCaller,
  daemonNodeId: string,
  now = Date.now(),
): AuthDaemonResult {
  if (!caller.authCtx?.userId) {
    return { ok: false, httpStatus: 401, body: { ok: false, error: "auth_required" } };
  }
  if (
    caller.authCtx.networkId
    || caller.rawCredential.startsWith("ntok_")
    || !isHumanToken(caller.authCtx.tokenId)
  ) {
    return {
      ok: false,
      httpStatus: 403,
      body: { ok: false, error: "user_token_required", message: "this endpoint requires a human user token; node tokens cannot install host runtimes" },
    };
  }

  const node = db.get<TargetDaemonRow>(
    `SELECT node_id, alias, network_id, department_id, lifecycle_state, config_snapshot
       FROM nodes WHERE node_id = ?1`,
    daemonNodeId,
  );
  if (!node || node.lifecycle_state === "deleted") {
    return { ok: false, httpStatus: 404, body: { ok: false, error: "node_not_found" } };
  }
  const networkId = node.network_id || "default";
  const reqNet = typeof caller.requestedNetworkId === "string" && caller.requestedNetworkId.trim()
    ? caller.requestedNetworkId.trim()
    : null;
  if (reqNet && reqNet !== networkId) {
    return { ok: false, httpStatus: 403, body: { ok: false, error: "cross_network_node", message: "node belongs to another network" } };
  }

  const role = caller.networkRole(networkId);
  if (!caller.isAdmin && !role) {
    return { ok: false, httpStatus: 403, body: { ok: false, error: "cross_network_node", message: "access denied to node network" } };
  }

  // Strict RBAC: host-level installation requires network owner or in-scope admin (rejects plain member / viewer).
  let allowed = caller.isAdmin || role === "owner";
  if (!allowed && role === "admin") {
    const scope = userManageScope(networkId, caller.authCtx.userId);
    allowed = scope.kind === "global" || scope.deptIds.size === 0 || canUserManageNode(scope, node.department_id ?? null);
  }
  if (!allowed) {
    return {
      ok: false,
      httpStatus: 403,
      body: { ok: false, error: "permission_denied", message: "only network owner or admin can manage host runtime installation" },
    };
  }

  const snapshot = parseSnapshotObject(node.config_snapshot);
  if (snapshot.role !== "host_supervisor") {
    return {
      ok: false,
      httpStatus: 400,
      body: { ok: false, error: "target_not_host_supervisor", message: "target node is not a host_supervisor daemon" },
    };
  }

  const session = db.get<{ last_seen_at: string | null }>(
    `SELECT last_seen_at FROM sessions
       WHERE network_id = ?1
         AND (node_id = ?2 OR (node_id IS NULL AND alias = ?3))
       ORDER BY updated_at DESC LIMIT 1`,
    networkId,
    node.node_id,
    node.alias ?? "",
  );
  const seenMs = session?.last_seen_at ? parseDbTimestampMs(session.last_seen_at) : Number.NaN;
  if (!Number.isFinite(seenMs) || now - seenMs > DAEMON_ONLINE_WINDOW_MS) {
    return {
      ok: false,
      httpStatus: 409,
      body: { ok: false, error: "daemon_offline", message: "target host_supervisor daemon is offline" },
    };
  }

  return {
    ok: true,
    daemon: {
      node,
      networkId,
      tokenId: caller.authCtx.tokenId || `user:${caller.authCtx.userId}`,
      snapshot,
      capability: sanitizeRuntimeInstallCapability(snapshot),
    },
  };
}

export function clampRuntimeInstallWaitMs(raw: string | null, fallbackMs: number): number {
  if (raw === null || raw.trim() === "") return fallbackMs;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallbackMs;
  return Math.min(RUNTIME_INSTALL_WAIT_MAX_MS, Math.max(0, Math.floor(n)));
}

export type RuntimeInstallOutcome =
  | {
      ok: true;
      httpStatus: 200;
      terminal: boolean;
      doorbellRequestId: string;
      installRequestId: string;
      op: RuntimeInstallOp;
      ageMs: number;
      body: Record<string, unknown>;
    }
  | {
      ok: false;
      httpStatus: 400 | 401 | 403 | 404 | 409;
      terminal: true;
      body: Record<string, unknown>;
    };

/** Enqueue `POST /api/nodes/:daemonNodeId/runtime-install` (`action: "start" | "recheck"`). */
export function enqueueRuntimeInstallPost(
  caller: RuntimeInstallCaller,
  daemonNodeId: string,
  rawBody: unknown,
  now = Date.now(),
): RuntimeInstallOutcome {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    // Still enforce auth first so unauthenticated probes never leak validation details.
    const authPre = authorizeRuntimeInstallTarget(caller, daemonNodeId, now);
    if (!authPre.ok) return { ok: false, httpStatus: authPre.httpStatus, terminal: true, body: authPre.body };
    return {
      ok: false,
      httpStatus: 400,
      terminal: true,
      body: { ok: false, error: "invalid_action", message: "expect { action: 'start', runtime: 'codex' } or { action: 'recheck' }" },
    };
  }
  const body = rawBody as Record<string, unknown>;
  const bodyNet = typeof body.network_id === "string" && body.network_id.trim() ? body.network_id.trim() : null;
  const effectiveCaller: RuntimeInstallCaller = bodyNet && !caller.requestedNetworkId
    ? { ...caller, requestedNetworkId: bodyNet }
    : caller;

  const auth = authorizeRuntimeInstallTarget(effectiveCaller, daemonNodeId, now);
  if (!auth.ok) return { ok: false, httpStatus: auth.httpStatus, terminal: true, body: auth.body };

  const action = body.action;
  if (action !== "start" && action !== "recheck") {
    return {
      ok: false,
      httpStatus: 400,
      terminal: true,
      body: { ok: false, error: "invalid_action", message: "action must be 'start' or 'recheck'" },
    };
  }

  const { daemon } = auth;
  const cap = daemon.capability;

  if (action === "start") {
    if (!isInstallableRuntime(body.runtime)) {
      return {
        ok: false,
        httpStatus: 400,
        terminal: true,
        body: {
          ok: false,
          error: "runtime_not_installable",
          message: "only runtime 'codex' is supported for one-click install",
        },
      };
    }
    const runtime: InstallableRuntime = body.runtime;

    // Fail fast on legacy / non-capable daemons — never enqueue a blind 60s doorbell.
    const runtimeAllowedByDaemon = cap.installable_runtimes === undefined || cap.installable_runtimes.includes(runtime);
    if (cap.runtime_install_capable !== true || !runtimeAllowedByDaemon) {
      return {
        ok: false,
        httpStatus: 409,
        terminal: true,
        body: {
          ok: false,
          error: "daemon_runtime_install_unsupported",
          runtime,
          message: "target host_supervisor does not support one-click runtime install; upgrade daemon first",
        },
      };
    }

    const inFlight = db.get<{ request_id: string; created_at: number; pulled_at: number | null }>(
      `SELECT request_id, created_at, pulled_at FROM node_rules_requests
         WHERE node_id = ?1 AND network_id = ?2 AND op = 'runtime_install_start' AND status IN ('pending', 'in_progress')
         ORDER BY created_at DESC LIMIT 1`,
      daemon.node.node_id,
      daemon.networkId,
    );
    if (inFlight) {
      const age = now - (inFlight.pulled_at ?? inFlight.created_at);
      if (age <= RULES_REQUEST_STALE_MS) {
        return {
          ok: false,
          httpStatus: 409,
          terminal: true,
          body: {
            ok: false,
            error: "runtime_install_request_in_progress",
            request_id: inFlight.request_id,
            runtime,
          },
        };
      }
      expireRulesFileRequest(inFlight.request_id, now, `superseded after ${RULES_REQUEST_STALE_MS}ms without ack`);
    }

    const requestId = `ri_${crypto.randomUUID()}`;
    db.run(
      `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, file_name, status, created_at, created_by_token)
         VALUES (?1, ?2, ?3, 'runtime_install_start', ?4, ?5, 'pending', ?6, ?7)`,
      [
        requestId,
        daemon.node.node_id,
        daemon.networkId,
        JSON.stringify({ runtime }),
        requestId,
        now,
        daemon.tokenId,
      ],
    );
    if (daemon.node.alias) {
      pushEvent(daemon.node.alias, {
        type: "rules_file",
        request_id: requestId,
        op: "runtime_install_start",
      }, daemon.networkId);
    }
    return {
      ok: true,
      httpStatus: 200,
      terminal: false,
      doorbellRequestId: requestId,
      installRequestId: requestId,
      op: "runtime_install_start",
      ageMs: 0,
      body: {
        ok: true,
        pending: true,
        request_id: requestId,
        runtime,
        state: "installing",
        stage: "queued",
        version: null,
        error_code: null,
        error_message: null,
        status: "pending",
        age_ms: 0,
      },
    };
  }

  // action === "recheck"
  // Legacy pre-#6197 daemons omit `runtime_install_capable` completely (`undefined`) and do not handle
  // `runtime_readiness_refresh`; fail fast with a structured 409 instead of a blind 60s timeout.
  // A #6197 daemon with `runtime_install_capable: false` (e.g., install disabled on that host) still
  // declares the boolean field and can execute `runtime_readiness_refresh`.
  if (typeof cap.runtime_install_capable !== "boolean") {
    return {
      ok: false,
      httpStatus: 409,
      terminal: true,
      body: {
        ok: false,
        error: "daemon_runtime_install_unsupported",
        action: "recheck",
        message: "target host_supervisor does not support remote runtime readiness refresh; upgrade daemon first",
      },
    };
  }

  const inFlightRefresh = db.get<{ request_id: string; created_at: number; pulled_at: number | null }>(
    `SELECT request_id, created_at, pulled_at FROM node_rules_requests
       WHERE node_id = ?1 AND network_id = ?2 AND op = 'runtime_readiness_refresh' AND status IN ('pending', 'in_progress')
       ORDER BY created_at DESC LIMIT 1`,
    daemon.node.node_id,
    daemon.networkId,
  );
  if (inFlightRefresh) {
    const age = now - (inFlightRefresh.pulled_at ?? inFlightRefresh.created_at);
    if (age <= RULES_REQUEST_STALE_MS) {
      return {
        ok: false,
        httpStatus: 409,
        terminal: true,
        body: {
          ok: false,
          error: "runtime_readiness_refresh_in_progress",
          request_id: inFlightRefresh.request_id,
          action: "recheck",
        },
      };
    }
    expireRulesFileRequest(inFlightRefresh.request_id, now, `superseded after ${RULES_REQUEST_STALE_MS}ms without ack`);
  }

  const requestId = `rr_${crypto.randomUUID()}`;
  db.run(
    `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, status, created_at, created_by_token)
       VALUES (?1, ?2, ?3, 'runtime_readiness_refresh', '{}', 'pending', ?4, ?5)`,
    [requestId, daemon.node.node_id, daemon.networkId, now, daemon.tokenId],
  );
  if (daemon.node.alias) {
    pushEvent(daemon.node.alias, {
      type: "rules_file",
      request_id: requestId,
      op: "runtime_readiness_refresh",
    }, daemon.networkId);
  }
  return {
    ok: true,
    httpStatus: 200,
    terminal: false,
    doorbellRequestId: requestId,
    installRequestId: requestId,
    op: "runtime_readiness_refresh",
    ageMs: 0,
    body: {
      ok: true,
      pending: true,
      action: "recheck",
      request_id: requestId,
      status: "pending",
      age_ms: 0,
    },
  };
}

interface RawDoorbellRow {
  request_id: string;
  node_id: string;
  network_id: string;
  op: string;
  status: string;
  file_name: string | null;
  result_content: string | null;
  error: string | null;
  created_at: number;
  pulled_at: number | null;
}

function formatDoorbellRowOutcome(
  row: RawDoorbellRow,
  installRequestId: string,
  now: number,
): RuntimeInstallOutcome {
  let status = row.status;
  let errorText = row.error;
  const ageMs = now - (row.pulled_at ?? row.created_at);
  if (isRulesFileNonTerminalStatus(status) && ageMs > RULES_REQUEST_STALE_MS) {
    status = "timeout";
    errorText = `node did not answer within ${RULES_REQUEST_STALE_MS}ms`;
    expireRulesFileRequest(row.request_id, now, errorText);
  }

  if (row.op === "runtime_readiness_refresh") {
    if (isRulesFileNonTerminalStatus(status)) {
      return {
        ok: true,
        httpStatus: 200,
        terminal: false,
        doorbellRequestId: row.request_id,
        installRequestId: row.request_id,
        op: "runtime_readiness_refresh",
        ageMs,
        body: { ok: true, pending: true, action: "recheck", request_id: row.request_id, status, age_ms: ageMs },
      };
    }
    const { purged } = noteTerminalResultRead(row.request_id, now);
    if (status !== "done") {
      const errCode = status === "timeout" ? "runtime_readiness_refresh_timeout" : "runtime_readiness_refresh_failed";
      const errMsg = sanitizeRuntimeInstallErrorMessage(errorText) ?? errCode;
      return {
        ok: true,
        httpStatus: 200,
        terminal: true,
        doorbellRequestId: row.request_id,
        installRequestId: row.request_id,
        op: "runtime_readiness_refresh",
        ageMs,
        body: {
          ok: false,
          action: "recheck",
          request_id: row.request_id,
          status,
          error: errCode,
          error_code: errCode,
          error_message: errMsg,
          age_ms: ageMs,
        },
      };
    }
    if (purged) {
      return {
        ok: true,
        httpStatus: 200,
        terminal: true,
        doorbellRequestId: row.request_id,
        installRequestId: row.request_id,
        op: "runtime_readiness_refresh",
        ageMs,
        body: { ok: true, action: "recheck", request_id: row.request_id, refreshed: true, content_purged: true, status: "done", age_ms: ageMs },
      };
    }
    const sanitized = sanitizeRuntimeReadinessRefreshResult(row.result_content);
    if (!sanitized.ok) {
      return {
        ok: true,
        httpStatus: 200,
        terminal: true,
        doorbellRequestId: row.request_id,
        installRequestId: row.request_id,
        op: "runtime_readiness_refresh",
        ageMs,
        body: {
          ok: false,
          action: "recheck",
          request_id: row.request_id,
          status: "failed",
          error: sanitized.error,
          error_code: sanitized.error,
          error_message: "invalid readiness refresh payload from daemon",
          age_ms: ageMs,
        },
      };
    }
    return {
      ok: true,
      httpStatus: 200,
      terminal: true,
      doorbellRequestId: row.request_id,
      installRequestId: row.request_id,
      op: "runtime_readiness_refresh",
      ageMs,
      body: {
        ok: true,
        action: "recheck",
        request_id: row.request_id,
        ...sanitized.payload,
        status: "done",
        age_ms: ageMs,
      },
    };
  }

  // runtime_install_start | runtime_install_read
  const op = row.op as "runtime_install_start" | "runtime_install_read";
  if (isRulesFileNonTerminalStatus(status)) {
    return {
      ok: true,
      httpStatus: 200,
      terminal: false,
      doorbellRequestId: row.request_id,
      installRequestId,
      op,
      ageMs,
      body: {
        ok: true,
        pending: true,
        request_id: installRequestId,
        runtime: "codex",
        state: "installing",
        stage: op === "runtime_install_read" ? "checking" : "queued",
        version: null,
        error_code: null,
        error_message: null,
        status,
        age_ms: ageMs,
      },
    };
  }

  const { purged } = noteTerminalResultRead(row.request_id, now);
  if (status !== "done") {
    const errCode = status === "timeout"
      ? (op === "runtime_install_read" ? "runtime_install_read_timeout" : "runtime_install_timeout")
      : (op === "runtime_install_read" ? "runtime_install_read_failed" : "runtime_install_failed");
    const errMsg = sanitizeRuntimeInstallErrorMessage(errorText) ?? errCode;
    return {
      ok: true,
      httpStatus: 200,
      terminal: true,
      doorbellRequestId: row.request_id,
      installRequestId,
      op,
      ageMs,
      body: {
        ok: false,
        request_id: installRequestId,
        runtime: "codex",
        state: "failed",
        stage: "failed",
        version: null,
        error: errCode,
        error_code: errCode,
        error_message: errMsg,
        status,
        age_ms: ageMs,
      },
    };
  }

  if (purged) {
    return {
      ok: true,
      httpStatus: 200,
      terminal: true,
      doorbellRequestId: row.request_id,
      installRequestId,
      op,
      ageMs,
      body: {
        ok: true,
        request_id: installRequestId,
        runtime: "codex",
        state: "installing",
        stage: "purged",
        version: null,
        error_code: null,
        error_message: null,
        content_purged: true,
        status: "done",
        age_ms: ageMs,
      },
    };
  }

  const sanitized = sanitizeRuntimeInstallProgressResult(row.result_content, installRequestId, "codex");
  if (!sanitized.ok) {
    return {
      ok: true,
      httpStatus: 200,
      terminal: true,
      doorbellRequestId: row.request_id,
      installRequestId,
      op,
      ageMs,
      body: {
        ok: false,
        request_id: installRequestId,
        runtime: "codex",
        state: "failed",
        stage: "failed",
        version: null,
        error: sanitized.error,
        error_code: sanitized.error,
        error_message: "invalid runtime install payload from daemon",
        status: "failed",
        age_ms: ageMs,
      },
    };
  }

  return {
    ok: true,
    httpStatus: 200,
    terminal: true,
    doorbellRequestId: row.request_id,
    installRequestId: sanitized.payload.request_id,
    op,
    ageMs,
    body: {
      ok: true,
      ...sanitized.payload,
      status: "done",
      age_ms: ageMs,
    },
  };
}

/** Read a `POST /runtime-install` doorbell row after enqueue/wait. */
export function readRuntimeInstallDoorbell(
  caller: RuntimeInstallCaller,
  daemonNodeId: string,
  doorbellRequestId: string,
  installRequestId = doorbellRequestId,
  now = Date.now(),
): RuntimeInstallOutcome {
  const auth = authorizeRuntimeInstallTarget(caller, daemonNodeId, now);
  if (!auth.ok) return { ok: false, httpStatus: auth.httpStatus, terminal: true, body: auth.body };

  const row = db.get<RawDoorbellRow>(
    `SELECT request_id, node_id, network_id, op, status, file_name, result_content, error, created_at, pulled_at
       FROM node_rules_requests WHERE request_id = ?1`,
    doorbellRequestId,
  );
  if (
    !row
    || !isRuntimeInstallOp(row.op)
    || row.node_id !== auth.daemon.node.node_id
    || row.network_id !== auth.daemon.networkId
  ) {
    return {
      ok: false,
      httpStatus: 404,
      terminal: true,
      body: { ok: false, error: "request_not_found", request_id: installRequestId },
    };
  }
  return formatDoorbellRowOutcome(row, installRequestId, now);
}

export type RuntimeInstallPollPlan =
  | {
      kind: "respond";
      outcome: RuntimeInstallOutcome;
    }
  | {
      kind: "wait_doorbell";
      doorbellRequestId: string;
      installRequestId: string;
      ageMs: number;
    };

/**
 * Authorize `GET /api/nodes/:daemonNodeId/runtime-install/:requestId` and decide whether to:
 *  - wait on an in-flight `runtime_install_start` / `runtime_readiness_refresh` row;
 *  - return immediately if the start row failed/timed out (or refresh is done); or
 *  - dispatch (or reuse in-flight) a `runtime_install_read` doorbell (`{ request_id }`) to fetch live progress.
 */
export function prepareRuntimeInstallPoll(
  caller: RuntimeInstallCaller,
  daemonNodeId: string,
  rawRequestId: string,
  now = Date.now(),
): RuntimeInstallPollPlan {
  const auth = authorizeRuntimeInstallTarget(caller, daemonNodeId, now);
  if (!auth.ok) {
    return { kind: "respond", outcome: { ok: false, httpStatus: auth.httpStatus, terminal: true, body: auth.body } };
  }

  const requestId = rawRequestId.trim();
  if (!REQUEST_ID_RE.test(requestId)) {
    return {
      kind: "respond",
      outcome: { ok: false, httpStatus: 400, terminal: true, body: { ok: false, error: "invalid_request_id" } },
    };
  }

  const { daemon } = auth;

  // Lookup by primary key first, then fallback to canonical install ID recorded in `file_name` on start ack.
  let ownerRow = db.get<RawDoorbellRow>(
    `SELECT request_id, node_id, network_id, op, status, file_name, result_content, error, created_at, pulled_at
       FROM node_rules_requests WHERE request_id = ?1`,
    requestId,
  );
  if (
    ownerRow
    && (
      (ownerRow.op !== "runtime_install_start" && ownerRow.op !== "runtime_readiness_refresh")
      || ownerRow.node_id !== daemon.node.node_id
      || ownerRow.network_id !== daemon.networkId
    )
  ) {
    ownerRow = undefined;
  }
  if (!ownerRow) {
    ownerRow = db.get<RawDoorbellRow>(
      `SELECT request_id, node_id, network_id, op, status, file_name, result_content, error, created_at, pulled_at
         FROM node_rules_requests
         WHERE node_id = ?1 AND network_id = ?2 AND op = 'runtime_install_start' AND file_name = ?3
         ORDER BY created_at DESC LIMIT 1`,
      daemon.node.node_id,
      daemon.networkId,
      requestId,
    );
  }

  if (!ownerRow) {
    return {
      kind: "respond",
      outcome: { ok: false, httpStatus: 404, terminal: true, body: { ok: false, error: "request_not_found", request_id: requestId } },
    };
  }

  // Recheck doorbell (`runtime_readiness_refresh`): return directly or wait if pending.
  if (ownerRow.op === "runtime_readiness_refresh") {
    const res = formatDoorbellRowOutcome(ownerRow, ownerRow.request_id, now);
    if (!res.ok || res.terminal) return { kind: "respond", outcome: res };
    return { kind: "wait_doorbell", doorbellRequestId: ownerRow.request_id, installRequestId: ownerRow.request_id, ageMs: res.ageMs };
  }

  // Fail fast if daemon lost install capability.
  if (daemon.capability.runtime_install_capable !== true) {
    return {
      kind: "respond",
      outcome: {
        ok: false,
        httpStatus: 409,
        terminal: true,
        body: {
          ok: false,
          error: "daemon_runtime_install_unsupported",
          message: "target host_supervisor does not support one-click runtime install; upgrade daemon first",
        },
      },
    };
  }

  // If the start doorbell is still pending/in_progress or failed/timed out, handle directly without a redundant read.
  const startAgeMs = now - (ownerRow.pulled_at ?? ownerRow.created_at);
  if (isRulesFileNonTerminalStatus(ownerRow.status)) {
    if (startAgeMs > RULES_REQUEST_STALE_MS) {
      return { kind: "respond", outcome: formatDoorbellRowOutcome(ownerRow, requestId, now) };
    }
    return { kind: "wait_doorbell", doorbellRequestId: ownerRow.request_id, installRequestId: requestId, ageMs: startAgeMs };
  }
  if (ownerRow.status !== "done") {
    return { kind: "respond", outcome: formatDoorbellRowOutcome(ownerRow, requestId, now) };
  }

  // Start doorbell completed: query live progress from daemon via `runtime_install_read`.
  const canonicalInstallId = ownerRow.file_name && REQUEST_ID_RE.test(ownerRow.file_name)
    ? ownerRow.file_name
    : requestId;

  // Reuse any active non-stale `runtime_install_read` doorbell for the exact same install request.
  const existingRead = db.get<{ request_id: string; created_at: number; pulled_at: number | null }>(
    `SELECT request_id, created_at, pulled_at FROM node_rules_requests
       WHERE node_id = ?1 AND network_id = ?2 AND op = 'runtime_install_read' AND file_name = ?3
         AND status IN ('pending', 'in_progress')
       ORDER BY created_at DESC LIMIT 1`,
    daemon.node.node_id,
    daemon.networkId,
    canonicalInstallId,
  );
  if (existingRead) {
    const readAge = now - (existingRead.pulled_at ?? existingRead.created_at);
    if (readAge <= RULES_REQUEST_STALE_MS) {
      return {
        kind: "wait_doorbell",
        doorbellRequestId: existingRead.request_id,
        installRequestId: canonicalInstallId,
        ageMs: readAge,
      };
    }
    expireRulesFileRequest(existingRead.request_id, now, `superseded after ${RULES_REQUEST_STALE_MS}ms without ack`);
  }

  const readDoorbellId = `rir_${crypto.randomUUID()}`;
  db.run(
    `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, file_name, status, created_at, created_by_token)
       VALUES (?1, ?2, ?3, 'runtime_install_read', ?4, ?5, 'pending', ?6, ?7)`,
    [
      readDoorbellId,
      daemon.node.node_id,
      daemon.networkId,
      JSON.stringify({ request_id: canonicalInstallId }),
      canonicalInstallId,
      now,
      daemon.tokenId,
    ],
  );
  if (daemon.node.alias) {
    pushEvent(daemon.node.alias, {
      type: "rules_file",
      request_id: readDoorbellId,
      op: "runtime_install_read",
    }, daemon.networkId);
  }
  return {
    kind: "wait_doorbell",
    doorbellRequestId: readDoorbellId,
    installRequestId: canonicalInstallId,
    ageMs: 0,
  };
}
