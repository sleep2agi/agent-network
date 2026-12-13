// #6175 — Hub-side Grok login projection sanitizer + single-node Device Code
// login relay over existing `node_rules_requests` doorbell (1:1 mirror of `codex-login.ts`).
//
// Zero DB migrations, zero new MCP tools (REST-only control plane), SQLite + PostgreSQL compatible:
//   - Double-masks `grok_account` on both ingest (`trustedConfigSnapshotForNode`) and read
//     (`/api/nodes`, `/api/status`, `/api/nodes/:id/config`, `/api/needs-you`), rejecting
//     xAI/Grok/OAuth tokens, JWTs, API keys, and plaintext emails.
//   - Authorizes single-node Device Code `start` / `read` (or `status`) / `cancel` strictly for
//     human users who own the node or are network owner/admin (rejects node tokens 403,
//     cross-network 403, plain members / viewers 403).
//   - Whitelist-validates every node ack/result: strictly enforces
//     `verificationUrl` origin+pathname === `https://accounts.x.ai/oauth2/device`
//     (optional single `user_code` param matching `userCode`), dropping any unexpected fields
//     so plaintext credentials can never persist or leak.

import { maskAgyAccount } from "./agy-quota-sanitize.js";
import { db } from "./db.js";
import { isHumanToken } from "./human-token.js";
import { noteTerminalResultRead } from "./node-request-retention.js";
import { pushEvent } from "./push.js";
import { isRulesFileNonTerminalStatus, RULES_REQUEST_STALE_MS } from "./rules-file-result.js";
import { expireRulesFileRequest } from "./rules-file-timeout.js";
import { canUserManageNode, userManageScope } from "./user-grants.js";

export const GROK_DEVICE_VERIFICATION_BASE_URL = "https://accounts.x.ai/oauth2/device" as const;
export const GROK_LOGIN_MAX_BODY_BYTES = 4096;
export const GROK_LOGIN_WAIT_MAX_MS = 25_000;
export const GROK_LOGIN_START_DEFAULT_WAIT_MS = 15_000;
export const GROK_LOGIN_POLL_DEFAULT_WAIT_MS = 8_000;

export type GrokLoginState = "logged_in" | "needs_login" | "expired" | "unknown";
export type GrokLoginOp = "grok_login_start" | "grok_login_read" | "grok_login_cancel";
export type GrokDeviceLoginStatus =
  | "idle"
  | "starting"
  | "awaiting_user"
  | "authenticated"
  | "cancelled"
  | "failed"
  | "expired";

export interface GrokLoginProjection {
  grok_login_capable: true | null;
  grok_login_state: GrokLoginState | null;
  grok_account: string | null;
}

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
  error?: string;
  account?: string | null;
}

const VALID_LOGIN_STATES = new Set<GrokLoginState>(["logged_in", "needs_login", "expired", "unknown"]);
const VALID_DEVICE_STATUSES = new Set<GrokDeviceLoginStatus>([
  "idle", "starting", "awaiting_user", "authenticated", "cancelled", "failed", "expired",
]);
const VALID_DEVICE_ERRORS = new Set([
  "missing_grok_home", "spawn_failed", "no_challenge", "invalid_challenge", "login_failed", "expired",
]);
// Matches `agent-node/src/runtime/grok-login.ts` VALID_GROK_DEVICE_CODE_RE.
export const VALID_GROK_DEVICE_CODE_RE = /^[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){1,3}$/;
const GROK_SECRET_PREFIX_RE = /^(?:xai-[A-Za-z0-9_-]{8,}|grok_[A-Za-z0-9_-]{8,}|rt_|at_|sess-|oa_|oat_|org-|proj_|sk-|eyJ|ya29\.|gh[pousr]_|github_pat_|Bearer\b|Basic\b)/i;
const LOGIN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function isGrokLoginOp(op: string): op is GrokLoginOp {
  return op === "grok_login_start" || op === "grok_login_read" || op === "grok_login_cancel";
}

/** Hub-side defense-in-depth account masking aligned with `#6115` / `#6131` / `#6175`. */
export function maskGrokAccount(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed) || GROK_SECRET_PREFIX_RE.test(trimmed)) {
    return null;
  }
  return maskAgyAccount(trimmed);
}

/** Validate `grok_login_state` strictly to `'logged_in' | 'needs_login' | 'expired' | 'unknown' | null`. */
export function sanitizeGrokLoginState(raw: unknown): GrokLoginState | null {
  return typeof raw === "string" && VALID_LOGIN_STATES.has(raw as GrokLoginState)
    ? (raw as GrokLoginState)
    : null;
}

/**
 * Strictly validate a Grok Device Code verification URL:
 *   - `protocol === "https:"`, `hostname === "accounts.x.ai"`, `pathname === "/oauth2/device"`
 *   - no port, no username/password, no fragment
 *   - query is EITHER empty OR contains ONLY a single `user_code` param equal to `expectedUserCode`.
 */
export function sanitizeGrokVerificationUrl(rawUrl: unknown, expectedUserCode: string): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 256 || /[\s\r\n\0]/.test(trimmed)) return null;
  if (!VALID_GROK_DEVICE_CODE_RE.test(expectedUserCode)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:"
    || parsed.hostname !== "accounts.x.ai"
    || parsed.port !== ""
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.hash !== ""
    || parsed.pathname !== "/oauth2/device"
  ) {
    return null;
  }
  const entries = [...parsed.searchParams.entries()];
  if (entries.length === 0) {
    return GROK_DEVICE_VERIFICATION_BASE_URL;
  }
  if (entries.length === 1 && entries[0][0] === "user_code" && entries[0][1] === expectedUserCode) {
    return `${GROK_DEVICE_VERIFICATION_BASE_URL}?user_code=${expectedUserCode}`;
  }
  return null;
}

/** Extract sanitized read projection for `/api/nodes`, `/api/status`, and `/api/nodes/:id/config`. */
export function sanitizeGrokLoginProjection(snapshot: unknown): GrokLoginProjection {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return { grok_login_capable: null, grok_login_state: null, grok_account: null };
  }
  const snap = snapshot as Record<string, unknown>;
  const capable = snap.grok_login_capable === true ? true : null;
  const state = sanitizeGrokLoginState(snap.grok_login_state);
  const account = state === "needs_login" ? null : maskGrokAccount(snap.grok_account);
  return { grok_login_capable: capable, grok_login_state: state, grok_account: account };
}

/** Ingest-time sanitizer called by `trustedConfigSnapshotForNode()` on `report_status`. */
export function sanitizeGrokLoginSnapshotInPlace(copy: Record<string, unknown>): void {
  if ("grok_login_capable" in copy) {
    if (copy.grok_login_capable !== true) delete copy.grok_login_capable;
  }
  let cleanState: GrokLoginState | null = null;
  if ("grok_login_state" in copy) {
    cleanState = sanitizeGrokLoginState(copy.grok_login_state);
    if (cleanState) copy.grok_login_state = cleanState;
    else delete copy.grok_login_state;
  }
  if ("grok_account" in copy) {
    if (copy.grok_account === null || cleanState === "needs_login") {
      copy.grok_account = null;
    } else {
      const masked = maskGrokAccount(copy.grok_account);
      copy.grok_account = masked ?? null;
    }
  }
}

/** Whitelist-validate a node's JSON result for `grok_login_*` before persistence and before client read. */
export function sanitizeGrokLoginNodeResult(
  op: GrokLoginOp,
  rawJson: unknown,
): { ok: true; payload: GrokDeviceLoginView | { cancelled: boolean } } | { ok: false; error: "invalid_challenge" } {
  if (typeof rawJson !== "string" || !rawJson.trim() || rawJson.length > 8192) {
    return { ok: false, error: "invalid_challenge" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: "invalid_challenge" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "invalid_challenge" };
  }
  const obj = parsed as Record<string, unknown>;

  if (op === "grok_login_cancel") {
    if (typeof obj.cancelled !== "boolean") return { ok: false, error: "invalid_challenge" };
    return { ok: true, payload: { cancelled: obj.cancelled } };
  }

  const status = typeof obj.status === "string" && VALID_DEVICE_STATUSES.has(obj.status as GrokDeviceLoginStatus)
    ? (obj.status as GrokDeviceLoginStatus)
    : null;
  if (!status) return { ok: false, error: "invalid_challenge" };

  let loginId: string | null = null;
  if (obj.loginId === null || obj.loginId === undefined) {
    loginId = null;
  } else if (typeof obj.loginId === "string" && LOGIN_ID_RE.test(obj.loginId)) {
    loginId = obj.loginId;
  } else {
    return { ok: false, error: "invalid_challenge" };
  }

  let challenge: GrokDeviceLoginChallenge | undefined;
  const hasChallenge = obj.challenge !== undefined && obj.challenge !== null;
  if (status === "awaiting_user" || hasChallenge) {
    if (!obj.challenge || typeof obj.challenge !== "object" || Array.isArray(obj.challenge)) {
      return { ok: false, error: "invalid_challenge" };
    }
    const c = obj.challenge as Record<string, unknown>;
    if (typeof c.userCode !== "string" || !VALID_GROK_DEVICE_CODE_RE.test(c.userCode)) {
      return { ok: false, error: "invalid_challenge" };
    }
    const safeUrl = sanitizeGrokVerificationUrl(c.verificationUrl, c.userCode);
    if (!safeUrl) {
      return { ok: false, error: "invalid_challenge" };
    }
    if (typeof c.loginId !== "string" || !LOGIN_ID_RE.test(c.loginId)) {
      return { ok: false, error: "invalid_challenge" };
    }
    if (typeof c.expiresAt !== "number" || !Number.isFinite(c.expiresAt) || c.expiresAt <= 0) {
      return { ok: false, error: "invalid_challenge" };
    }
    if (loginId === null) loginId = c.loginId;
    challenge = {
      loginId: c.loginId,
      verificationUrl: safeUrl,
      userCode: c.userCode,
      expiresAt: Math.floor(c.expiresAt),
    };
  }

  if (op === "grok_login_start" && status !== "awaiting_user" && status !== "authenticated") {
    return { ok: false, error: "invalid_challenge" };
  }

  const error = typeof obj.error === "string" && VALID_DEVICE_ERRORS.has(obj.error)
    ? obj.error
    : undefined;

  const account = status === "authenticated" ? maskGrokAccount(obj.account) : undefined;

  return {
    ok: true,
    payload: {
      loginId,
      status,
      ...(challenge ? { challenge } : {}),
      ...(error ? { error } : {}),
      ...(status === "authenticated" ? { account: account ?? null } : {}),
    },
  };
}

/** Invoked by `ack_rules_file_request` before writing `node_rules_requests` for any `grok_login_*` op. */
export function validateGrokLoginAckForStorage(
  op: GrokLoginOp,
  status: "done" | "failed",
  content: string | undefined,
  ackError: string | undefined,
): { status: "done" | "failed"; content: string | null; error: string | null } {
  if (status !== "done") {
    return { status: "failed", content: null, error: (ackError || "node reported failure without a reason").slice(0, 500) };
  }
  const checked = sanitizeGrokLoginNodeResult(op, content);
  if (!checked.ok) {
    return { status: "failed", content: null, error: "invalid_challenge" };
  }
  return { status: "done", content: JSON.stringify(checked.payload), error: null };
}

export interface GrokLoginCaller {
  authCtx: { userId: string; networkId: string | null; tokenId: string | null; isNodeChild?: boolean } | null;
  rawCredential: string;
  isAdmin: boolean;
  requestedNetworkId?: string | null;
  networkRole: (networkId: string) => string | null;
}

interface TargetNodeRow {
  node_id: string;
  alias: string | null;
  network_id: string | null;
  owner_user_id: string | null;
  created_by_grant_by: string | null;
  department_id: string | null;
  lifecycle_state: string | null;
}

type AuthTargetResult =
  | { ok: true; node: TargetNodeRow; networkId: string; tokenId: string }
  | { ok: false; httpStatus: 400 | 401 | 403 | 404; body: { ok: false; error: string; message?: string } };

function authorizeGrokLoginTarget(caller: GrokLoginCaller, nodeId: string): AuthTargetResult {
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
      body: { ok: false, error: "user_token_required", message: "this endpoint acts on a user account; node tokens cannot use it" },
    };
  }

  const node = db.get<TargetNodeRow>(
    `SELECT node_id, alias, network_id, owner_user_id, created_by_grant_by, department_id, lifecycle_state
       FROM nodes WHERE node_id = ?1`,
    nodeId,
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

  const isNodeOwner = !!node.owner_user_id && node.owner_user_id === caller.authCtx.userId;
  const isGrantor = !!node.created_by_grant_by && node.created_by_grant_by === caller.authCtx.userId && role !== "viewer";
  let canManage = caller.isAdmin || role === "owner" || isNodeOwner || isGrantor;
  if (!canManage && role === "admin") {
    const scope = userManageScope(networkId, caller.authCtx.userId);
    canManage = scope.kind === "global" || scope.deptIds.size === 0 || canUserManageNode(scope, node.department_id ?? null);
  }
  if (!canManage) {
    return {
      ok: false,
      httpStatus: 403,
      body: { ok: false, error: "permission_denied", message: "only node owner or network owner/admin can manage Grok login" },
    };
  }

  return { ok: true, node, networkId, tokenId: caller.authCtx.tokenId || `user:${caller.authCtx.userId}` };
}

export function clampGrokLoginWaitMs(raw: string | null, fallbackMs: number): number {
  if (raw === null || raw.trim() === "") return fallbackMs;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallbackMs;
  return Math.min(GROK_LOGIN_WAIT_MAX_MS, Math.max(0, Math.floor(n)));
}

export type GrokLoginRequestOutcome =
  | {
      ok: true;
      httpStatus: 200;
      terminal: boolean;
      requestId: string;
      ageMs: number;
      body: Record<string, unknown>;
    }
  | {
      ok: false;
      httpStatus: 400 | 401 | 403 | 404 | 409;
      terminal: true;
      body: Record<string, unknown>;
    };

/** Enqueue a `grok_login_start` / `grok_login_read` / `grok_login_cancel` doorbell request. */
export function enqueueGrokLoginRequest(
  caller: GrokLoginCaller,
  nodeId: string,
  rawBody: unknown,
  now = Date.now(),
): GrokLoginRequestOutcome {
  const auth = authorizeGrokLoginTarget(caller, nodeId);
  if (!auth.ok) return { ok: false, httpStatus: auth.httpStatus, terminal: true, body: auth.body };

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return {
      ok: false,
      httpStatus: 400,
      terminal: true,
      body: { ok: false, error: "invalid_action", message: "expect { action: 'start' | 'read' | 'status' | 'cancel' }" },
    };
  }
  const body = rawBody as Record<string, unknown>;
  const action = body.action;
  if (action !== "start" && action !== "read" && action !== "status" && action !== "cancel") {
    return {
      ok: false,
      httpStatus: 400,
      terminal: true,
      body: { ok: false, error: "invalid_action", message: "action must be 'start', 'read', 'status', or 'cancel'" },
    };
  }

  let loginId: string | undefined;
  if (body.login_id !== undefined && body.login_id !== null && body.login_id !== "") {
    if (typeof body.login_id !== "string" || !LOGIN_ID_RE.test(body.login_id.trim())) {
      return { ok: false, httpStatus: 400, terminal: true, body: { ok: false, error: "invalid_login_id" } };
    }
    loginId = body.login_id.trim();
  }

  const op: GrokLoginOp = action === "start"
    ? "grok_login_start"
    : (action === "read" || action === "status")
      ? "grok_login_read"
      : "grok_login_cancel";

  // Deduplicate active same-op requests (auto-expiring stale ones past RULES_REQUEST_STALE_MS).
  const inFlight = db.get<{ request_id: string; created_at: number; pulled_at: number | null }>(
    `SELECT request_id, created_at, pulled_at FROM node_rules_requests
       WHERE node_id = ?1 AND network_id = ?2 AND op = ?3 AND status IN ('pending', 'in_progress')
       ORDER BY created_at DESC LIMIT 1`,
    auth.node.node_id,
    auth.networkId,
    op,
  );
  if (inFlight) {
    const age = now - (inFlight.pulled_at ?? inFlight.created_at);
    if (age <= RULES_REQUEST_STALE_MS) {
      return {
        ok: false,
        httpStatus: 409,
        terminal: true,
        body: { ok: false, error: "grok_login_request_in_progress", request_id: inFlight.request_id, op },
      };
    }
    expireRulesFileRequest(inFlight.request_id, now, `superseded after ${RULES_REQUEST_STALE_MS}ms without ack`);
  }

  const requestId = `gl_${crypto.randomUUID()}`;
  const content = op === "grok_login_start"
    ? null
    : JSON.stringify(loginId ? { login_id: loginId } : {});
  db.run(
    `INSERT INTO node_rules_requests (request_id, node_id, network_id, op, content, status, created_at, created_by_token)
       VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7)`,
    [requestId, auth.node.node_id, auth.networkId, op, content, now, auth.tokenId],
  );

  if (auth.node.alias) {
    pushEvent(auth.node.alias, {
      type: "rules_file",
      request_id: requestId,
      op,
    }, auth.networkId);
  }

  return {
    ok: true,
    httpStatus: 200,
    terminal: false,
    requestId,
    ageMs: 0,
    body: { ok: true, pending: true, request_id: requestId, node_id: auth.node.node_id, op, status: "pending" },
  };
}

interface RawGrokLoginReqRow {
  request_id: string;
  node_id: string;
  network_id: string;
  op: string;
  status: string;
  result_content: string | null;
  error: string | null;
  created_at: number;
  pulled_at: number | null;
  created_by_token: string;
}

/** Read and re-validate a `grok_login_*` doorbell result (strict creator-token lock). */
export function readGrokLoginRequest(
  caller: GrokLoginCaller,
  nodeId: string,
  requestId: string,
  now = Date.now(),
): GrokLoginRequestOutcome {
  const auth = authorizeGrokLoginTarget(caller, nodeId);
  if (!auth.ok) return { ok: false, httpStatus: auth.httpStatus, terminal: true, body: auth.body };

  const row = db.get<RawGrokLoginReqRow>(
    `SELECT request_id, node_id, network_id, op, status, result_content, error, created_at, pulled_at, created_by_token
       FROM node_rules_requests WHERE request_id = ?1`,
    requestId,
  );
  if (
    !row
    || !isGrokLoginOp(row.op)
    || row.node_id !== auth.node.node_id
    || row.network_id !== auth.networkId
    || row.created_by_token !== auth.tokenId
  ) {
    return { ok: false, httpStatus: 404, terminal: true, body: { ok: false, error: "request_not_found", request_id: requestId } };
  }

  let status = row.status;
  let errorText = row.error;
  const ageMs = now - (row.pulled_at ?? row.created_at);
  if (isRulesFileNonTerminalStatus(status) && ageMs > RULES_REQUEST_STALE_MS) {
    status = "timeout";
    errorText = `node did not answer within ${RULES_REQUEST_STALE_MS}ms`;
    expireRulesFileRequest(requestId, now, errorText);
  }

  if (isRulesFileNonTerminalStatus(status)) {
    return {
      ok: true,
      httpStatus: 200,
      terminal: false,
      requestId,
      ageMs,
      body: { ok: true, pending: true, request_id: requestId, node_id: row.node_id, op: row.op, status, age_ms: ageMs },
    };
  }

  const { purged } = noteTerminalResultRead(requestId, now);
  if (status !== "done") {
    return {
      ok: true,
      httpStatus: 200,
      terminal: true,
      requestId,
      ageMs,
      body: { ok: false, request_id: requestId, node_id: row.node_id, op: row.op, status, error: errorText || "grok_login_failed", age_ms: ageMs },
    };
  }
  if (purged) {
    return {
      ok: true,
      httpStatus: 200,
      terminal: true,
      requestId,
      ageMs,
      body: { ok: true, request_id: requestId, node_id: row.node_id, op: row.op, status: "done", content_purged: true, age_ms: ageMs },
    };
  }

  const sanitized = sanitizeGrokLoginNodeResult(row.op, row.result_content);
  if (!sanitized.ok) {
    return {
      ok: true,
      httpStatus: 200,
      terminal: true,
      requestId,
      ageMs,
      body: { ok: false, request_id: requestId, node_id: row.node_id, op: row.op, status: "failed", error: "invalid_challenge", age_ms: ageMs },
    };
  }

  return {
    ok: true,
    httpStatus: 200,
    terminal: true,
    requestId,
    ageMs,
    body: {
      ok: true,
      request_id: requestId,
      node_id: row.node_id,
      op: row.op,
      status: "done",
      result: sanitized.payload,
      age_ms: ageMs,
    },
  };
}
