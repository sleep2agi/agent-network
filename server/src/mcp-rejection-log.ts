// #5401 — structured single-line logs for MCP `tools/call` rejections and
// HTTP 401 auth-layer rejections, modeled after `task-rejection-log.ts`.
//
// Incident context: repeated `tool_rejected` failures left zero lines in the
// Hub log, making it impossible post-hoc to tell whether a caller hit 401
// auth rejection (`tokenRejection`), `from_session_identity_mismatch`,
// missing tool, audience mismatch, or policy denial.
//
// Invariants:
//   - Observe-only: never alters MCP `tools/call` responses, `tools/list`,
//     401 HTTP responses, or `taskRejectionCounters()` (pinned by
//     `health-redaction.test.ts`).
//   - Zero noise on successful requests (hot path avoids JSON.parse unless
//     the payload looks like an error/rejection).
//   - Strict redaction: never logs bearer tokens, `Authorization` headers,
//     query strings (`?token=...`), full `token_id`, or task/message bodies.
//     All logged fields are single-line, control-char stripped, UTF-8 safe
//     (`clipSafe`), and passed through `redactTokens`.

import { clipSafe } from "./clip.js";
import { redactTokens } from "./redact-tokens.js";

export type McpRejectionBranch =
  | "auth"
  | "identity"
  | "tool_missing"
  | "audience"
  | "policy"
  | "validation"
  | "business";

function ts(now = new Date()): string {
  return now.toTimeString().slice(0, 8);
}

function clipField(value: unknown, max = 64): string {
  if (typeof value !== "string" || !value) return "-";
  const clean = redactTokens(value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim());
  if (!clean) return "-";
  return clipSafe(clean, max + 1);
}

function clipCode(value: unknown, max = 64): string {
  if (typeof value !== "string" || !value) return "unknown";
  const redacted = redactTokens(value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim());
  if (!redacted) return "unknown";
  const compact = redacted.replace(/\s+/g, "_");
  return clipSafe(compact, max + 1);
}

/**
 * Strictly mask a DB `token_id` (e.g. `tok_a1b2c3d4e5f6` → `tok_a1b***f6`).
 * If a raw secret/bearer token is ever passed by mistake, `redactTokens`
 * immediately redacts the entire secret tail.
 */
export function maskTokenId(tokenId: string | null | undefined): string {
  if (typeof tokenId !== "string") return "-";
  const clean = tokenId.replace(/[\u0000-\u001f\u007f\s]+/g, "").trim();
  if (!clean) return "-";
  const redacted = redactTokens(clean);
  if (redacted !== clean) return clipSafe(redacted, 64);
  if (clean.startsWith("tok_") && clean.length > 9) {
    const body = clean.slice(4);
    return `tok_${body.slice(0, 3)}***${body.slice(-2)}`;
  }
  if (clean.length > 8) return `${clean.slice(0, 4)}***${clean.slice(-2)}`;
  if (clean.length > 4) return `${clean.slice(0, 2)}***`;
  return "***";
}

/**
 * Coarse non-secret hint for a raw bearer/query token on 401 paths.
 * Never exposes any secret character — only the known prefix class or `present`.
 */
export function maskRawTokenHint(rawToken: string | null | undefined): string {
  if (typeof rawToken !== "string") return "-";
  const trimmed = rawToken.trim();
  if (!trimmed) return "-";
  const m = /^(ntok_|utok_|atok_)/.exec(trimmed);
  return m ? `${m[1]}***` : "present";
}

/**
 * Sanitize a request path for 401 auth logs: pathname only (never query string
 * so `?token=...` can never leak), dynamic/long/non-ASCII segments replaced
 * with `:id`, plus `redactTokens` and single-line clipping.
 */
export function sanitizeAuthPath(url: URL): string {
  const segments = url.pathname.split("/").map((seg, i) => {
    if (i < 2 || !seg) return seg;
    return /[0-9%]/.test(seg) || /[^\x20-\x7e]/.test(seg) || seg.length > 24 ? ":id" : seg;
  });
  const joined = segments.join("/") || "/";
  return clipField(joined, 96);
}

const IDENTITY_ERRORS = new Set([
  "from_session_identity_mismatch",
  "caller_identity_rejected",
  "node_identity_unbound",
  "identity_mismatch",
  "token_node_mismatch",
  "owner_mismatch",
]);

const AUDIENCE_ERRORS = new Set([
  "user_token_required",
  "network_token_required",
  "node_token_required",
  "node_token_cannot_read_logs",
  "node_token_cannot_browse_files",
  "caller_not_a_daemon",
]);

const AUTH_ERRORS = new Set([
  "unauthorized",
  "invalid_token",
  "auth_required",
  "token_required",
  "token_expired",
  "not_network_member",
  "node_owner_restricted",
  "master_token_deprecated",
  "invalid_credentials",
]);

const POLICY_ERRORS = new Set([
  "access_denied",
  "permission_denied",
  "forbidden",
  "admin_required",
  "secret_admin_required",
  "secret_owner_only",
  "agent_not_granted",
  "agent_access_restricted",
  "node_permission_denied",
  "out_of_scope",
  "inbox_sender_denied",
  "attachment_not_accessible",
  "task_not_owned",
  "parent_not_participant",
  "secret_detected",
  "cross_network_parent",
]);

const VALIDATION_ERRORS = new Set([
  "invalid_arguments",
  "task_augmentation_required",
  "steer_conflicts_with_control",
  "content_too_large",
  "idempotency_conflict",
  "duplicate_task_id",
  "duplicate_task_context",
  "runtime_context_requires_consumed",
  "task_context_not_requested",
  "network_id_required",
  "network_required",
]);

export function classifyMcpRejectionBranch(
  errorCode: string,
  opts: { toolHiddenByAudience?: boolean; reason?: string | null } = {},
): McpRejectionBranch {
  const norm = errorCode.trim().toLowerCase().replace(/\s+/g, "_");
  if (norm === "tool_not_found" || norm === "tool_disabled") return "tool_missing";
  if (IDENTITY_ERRORS.has(norm)) return "identity";
  if (AUDIENCE_ERRORS.has(norm)) return "audience";
  if (opts.toolHiddenByAudience && (norm === "node_permission_denied" || norm === "agent_access_restricted")) {
    return "audience";
  }
  if (AUTH_ERRORS.has(norm) || /unauthorized|invalid_token|token_expired|not_network_member|node_owner_restricted/.test(norm)) {
    return "auth";
  }
  if (
    POLICY_ERRORS.has(norm) ||
    norm.startsWith("cross_network_") ||
    norm.startsWith("grant_") ||
    norm.startsWith("secret_") ||
    norm.startsWith("broadcast_") ||
    norm.startsWith("write_") ||
    norm.startsWith("dispatch_") ||
    /not_a_member|admin_required|viewer_role|permission_denied|access_denied/.test(norm)
  ) {
    return "policy";
  }
  if (
    VALIDATION_ERRORS.has(norm) ||
    norm.startsWith("invalid_") ||
    norm.endsWith("_required") ||
    norm.endsWith("_conflict")
  ) {
    return "validation";
  }
  return "business";
}

export interface ExtractedMcpRejection {
  error: string;
  reason?: string | null;
  branchHint?: McpRejectionBranch;
}

function extractTextFromMcpResult(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = content[0];
  if (first && typeof first === "object" && typeof (first as { text?: unknown }).text === "string") {
    return (first as { text: string }).text;
  }
  return null;
}

function classifySdkToolErrorText(text: string): ExtractedMcpRejection {
  const trimmed = text.trim();
  const body = trimmed.replace(/^MCP error -?\d+:\s*/i, "").trim();
  if (/^Tool\s+\S+\s+not found\b/i.test(body)) {
    return { error: "tool_not_found", branchHint: "tool_missing" };
  }
  if (/^Tool\s+\S+\s+disabled\b/i.test(body)) {
    return { error: "tool_disabled", branchHint: "tool_missing" };
  }
  if (/^Input validation error:/i.test(body) || /^Invalid arguments for tool\b/i.test(body)) {
    return { error: "invalid_arguments", branchHint: "validation" };
  }
  if (/requires task augmentation/i.test(body)) {
    return { error: "task_augmentation_required", branchHint: "validation" };
  }
  // Tool returned isError: true with JSON payload.
  if (body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        const err = typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : "tool_error";
        const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : null;
        return { error: err, reason };
      }
    } catch {}
  }
  return { error: clipCode(body || "tool_error", 48) };
}

/**
 * Inspect an MCP `tools/call` result and return rejection metadata if and only
 * if the call failed/was rejected. Returns `null` on successful results with
 * minimal hot-path overhead (no JSON.parse on normal `{ ok: true }` payloads).
 */
export function extractMcpToolRejection(result: unknown): ExtractedMcpRejection | null {
  if (!result || typeof result !== "object") return null;
  const isError = (result as { isError?: unknown }).isError === true;
  const text = extractTextFromMcpResult(result);

  if (isError) {
    return classifySdkToolErrorText(text ?? "tool_error");
  }

  if (typeof text !== "string" || text.length === 0) return null;
  // Fast pre-check so normal high-frequency successful responses never parse JSON.
  const looksRejected =
    text.includes('"ok":false') ||
    text.includes('"ok": false') ||
    text.startsWith('{"error":') ||
    text.startsWith('{ "error":');
  if (!looksRejected) return null;

  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.ok === false) {
      const err = typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : "rejected";
      const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : null;
      return { error: err, reason };
    }
    if (parsed.ok !== true && typeof parsed.error === "string" && parsed.error.trim()) {
      const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : null;
      return { error: parsed.error.trim(), reason };
    }
  } catch {}
  return null;
}

export interface McpToolRejectionContext {
  now?: Date;
  tool: string;
  branch: McpRejectionBranch;
  error: string;
  reason?: string | null;
  tokenId?: string | null;
  alias?: string | null;
  targetAlias?: string | null;
  networkId?: string | null;
}

export function formatMcpToolRejection(ctx: McpToolRejectionContext): string {
  const now = ctx.now ?? new Date();
  const reasonPart = ctx.reason ? ` reason=${clipCode(ctx.reason)}` : "";
  const aliasVal = clipField(ctx.alias);
  const targetVal = ctx.targetAlias ? clipField(ctx.targetAlias) : "";
  const targetPart = targetVal && targetVal !== "-" && targetVal !== aliasVal ? ` target=${targetVal}` : "";
  return (
    `[${ts(now)}] MCP_TOOL_REJECTED` +
    ` time=${now.toISOString()}` +
    ` tool=${clipCode(ctx.tool)}` +
    ` branch=${ctx.branch}` +
    ` error=${clipCode(ctx.error)}` +
    `${reasonPart}` +
    ` token_id=${maskTokenId(ctx.tokenId)}` +
    ` alias=${aliasVal}` +
    `${targetPart}` +
    ` net=${clipField(ctx.networkId)}`
  );
}

export interface McpToolsCallObserverContext {
  callerAlias?: string | null;
  callerTokenId?: string | null;
  callerIdentityRejected?: boolean;
  networkId?: string | null;
  isToolListed?: (toolName: string) => boolean;
}

/**
 * Wrap the SDK's `tools/call` handler on an `McpServer` instance to log a
 * single structured `MCP_TOOL_REJECTED` line whenever a tool call is rejected
 * (unknown tool, identity mismatch, audience mismatch, policy/auth refusal,
 * validation/business error). Never modifies the returned result or rethrown
 * error.
 */
export function observeToolsCallRejections(server: unknown, ctx: McpToolsCallObserverContext): void {
  const handlers = (server as { server?: { _requestHandlers?: Map<string, (req: unknown, extra: unknown) => unknown> } })
    .server?._requestHandlers;
  const inner = handlers?.get("tools/call");
  if (!handlers || !inner) return;

  handlers.set("tools/call", async (req: unknown, extra: unknown) => {
    const params = req && typeof req === "object" ? (req as { params?: Record<string, unknown> }).params : undefined;
    const toolName = typeof params?.name === "string" && params.name ? params.name : "unknown";
    const args = params?.arguments && typeof params.arguments === "object"
      ? (params.arguments as Record<string, unknown>)
      : undefined;
    const targetAlias = typeof args?.alias === "string" && args.alias.trim() ? args.alias.trim() : null;
    const effectiveNetId = ctx.networkId ?? (typeof args?.network_id === "string" && args.network_id.trim() ? args.network_id.trim() : null);

    try {
      const result = await inner(req, extra);
      const rejection = extractMcpToolRejection(result);
      if (rejection) {
        let toolHiddenByAudience = false;
        if (ctx.isToolListed) {
          try { toolHiddenByAudience = !ctx.isToolListed(toolName); } catch {}
        }
        const branch = rejection.branchHint ?? classifyMcpRejectionBranch(rejection.error, {
          toolHiddenByAudience,
          reason: rejection.reason,
        });
        console.log(formatMcpToolRejection({
          tool: toolName,
          branch,
          error: rejection.error,
          reason: rejection.reason,
          tokenId: ctx.callerTokenId,
          alias: ctx.callerAlias,
          targetAlias,
          networkId: effectiveNetId,
        }));
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "internal_error");
      const extracted = classifySdkToolErrorText(msg);
      const branch = extracted.branchHint ?? classifyMcpRejectionBranch(extracted.error, { reason: extracted.reason });
      console.log(formatMcpToolRejection({
        tool: toolName,
        branch,
        error: extracted.error,
        reason: extracted.reason,
        tokenId: ctx.callerTokenId,
        alias: ctx.callerAlias,
        targetAlias,
        networkId: effectiveNetId,
      }));
      throw err;
    }
  });
}

export interface AuthRejectionContext {
  now?: Date;
  method: string;
  path: string;
  reason: string;
  error: string;
  tokenId?: string | null;
  tokenHint?: string | null;
}

export function formatAuthRejection(ctx: AuthRejectionContext): string {
  const now = ctx.now ?? new Date();
  return (
    `[${ts(now)}] AUTH_REJECTED` +
    ` time=${now.toISOString()}` +
    ` status=401` +
    ` branch=auth` +
    ` reason=${clipCode(ctx.reason)}` +
    ` error=${clipCode(ctx.error)}` +
    ` method=${clipCode(ctx.method, 16)}` +
    ` path=${clipField(ctx.path, 96)}` +
    ` token_id=${maskTokenId(ctx.tokenId)}` +
    ` token_hint=${clipField(ctx.tokenHint, 24)}`
  );
}

function normalizeAuthReason(
  bodyError: string | null,
  bodyReason: string | null,
  lookupReason: string | null,
  hasToken: boolean,
): string {
  if (bodyReason) return bodyReason;
  if (lookupReason) return lookupReason;
  const err = (bodyError ?? "").trim().toLowerCase();
  if (err === "token_expired") return "token_expired";
  if (err.includes("master-token")) return "master_token_deprecated";
  if (err === "not_network_member" || err === "node_owner_restricted") return err;
  if (err === "token required" || err === "auth required" || err === "auth_required") {
    return hasToken ? "invalid_token" : "missing_token";
  }
  if (err === "unauthorized" || err === "invalid token" || err === "invalid_token") {
    return hasToken ? "invalid_token" : "missing_token";
  }
  if (err) return err.replace(/\s+/g, "_");
  return hasToken ? "invalid_token" : "missing_token";
}

/**
 * Log one structured redacted `AUTH_REJECTED` line for any HTTP 401 response
 * and return the original response byte-for-byte unchanged.
 * Zero overhead on non-401 responses. Does NOT touch `taskRejectionCounters`.
 */
export async function logAuthRejection(
  req: Request,
  res: Response | undefined,
  deps: {
    requestToken: (req: Request) => string;
    tokenRejectionInfo: (token: string | null | undefined) => { reason: string; tokenId: string | null } | null;
  },
): Promise<Response | undefined> {
  if (!res || res.status !== 401) return res;

  let bodyError: string | null = null;
  let bodyReason: string | null = null;
  try {
    const parsed = await res.clone().json() as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.error === "string" && parsed.error.trim()) bodyError = parsed.error.trim();
      if (typeof parsed.reason === "string" && parsed.reason.trim()) bodyReason = parsed.reason.trim();
    }
  } catch {}

  const rawToken = deps.requestToken(req);
  const info = rawToken ? deps.tokenRejectionInfo(rawToken) : null;
  const reason = normalizeAuthReason(bodyError, bodyReason, info?.reason ?? null, !!rawToken);
  const error = bodyError ?? reason;
  let path = "/";
  try {
    path = sanitizeAuthPath(new URL(req.url, "http://localhost"));
  } catch {}

  console.log(formatAuthRejection({
    method: req.method || "GET",
    path,
    reason,
    error,
    tokenId: info?.tokenId ?? null,
    tokenHint: maskRawTokenHint(rawToken),
  }));
  return res;
}
