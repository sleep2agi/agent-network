// #6070 — Shared `node_rules_requests` result reader used by BOTH MCP
// `get_rules_file_result` and REST `GET /api/rules-file-results/:requestId`.
//
// Extracting one implementation guarantees zero drift in:
//   - network resolution & write-permission checks (SEC-1 / viewer / restricted member)
//   - `created_by_token` creator-only lock on files / logs_tail / agy_login / skill_manage
//   - stale request timeout transition (`RULES_REQUEST_STALE_MS`)
//   - privacy retention stamping (`noteTerminalResultRead`) and `logs_tail` single-read purge

import { db } from "./db.js";
import { isAgentRestricted, restrictedNetworkIds } from "./agent-access.js";
import { getEffectiveNetworkRole } from "./auth.js";
import { canRestWriteNetwork, canRestWriteNetworkAsHuman, getUserNetworkIds, singleNetworkId } from "./network-scope.js";
import { noteTerminalResultRead, purgeLogsResultNow } from "./node-request-retention.js";
import { expireRulesFileRequest } from "./rules-file-timeout.js";

export const RULES_REQUEST_STALE_MS = 60_000;

const NON_TERMINAL_STATUSES = new Set(["pending", "in_progress", "pulled"]);

export function isRulesFileNonTerminalStatus(status: string): boolean {
  return NON_TERMINAL_STATUSES.has(status);
}

export function isRulesFileTerminalStatus(status: string): boolean {
  return !NON_TERMINAL_STATUSES.has(status);
}

function requiresCreatorToken(op: string): boolean {
  return op === "files_list"
    || op === "file_read"
    || op === "logs_tail"
    || op === "agy_login_start"
    || op === "agy_login_submit"
    || op === "codex_login_start"
    || op === "codex_login_read"
    || op === "codex_login_cancel"
    || op === "grok_login_start"
    || op === "grok_login_read"
    || op === "grok_login_cancel"
    || op === "runtime_install_start"
    || op === "runtime_install_read"
    || op === "runtime_readiness_refresh"
    || op === "skill_install"
    || op === "skill_uninstall";
}

export interface RulesFileResultAuthCtx {
  userId: string;
  networkId: string | null;
  isNodeChild?: boolean;
}

export interface ReadRulesFileResultCaller {
  authCtx: RulesFileResultAuthCtx | null;
  requestedNetworkId?: string | null;
  callerTokenIsNetwork: boolean;
  callerTokenId?: string | null;
}

export type RulesFileResultResponseBody =
  | {
      ok: true;
      request_id: string;
      node_id: string;
      op: string;
      status: string;
      timeout_reason?: string;
      file_name: string | null;
      exists: boolean | null;
      content?: string;
      content_purged?: true;
      error: string | null;
      age_ms: number;
    }
  | {
      ok: false;
      error: string;
      message?: string;
      request_id?: string;
    };

export type ReadRulesFileResultOutcome =
  | {
      ok: true;
      httpStatus: 200;
      terminal: boolean;
      ageMs: number;
      body: Extract<RulesFileResultResponseBody, { ok: true }>;
    }
  | {
      ok: false;
      httpStatus: 400 | 403 | 404;
      terminal: true;
      body: Extract<RulesFileResultResponseBody, { ok: false }>;
    };

export function resolveRulesFileEffectiveNetworkId(
  authCtx: RulesFileResultAuthCtx | null,
  requestedNetworkId?: string | null,
): string | null {
  const reqNet = typeof requestedNetworkId === "string" && requestedNetworkId.trim()
    ? requestedNetworkId.trim()
    : null;
  const explicit = authCtx?.networkId ?? reqNet ?? null;
  if (explicit !== null || !authCtx?.userId) return explicit;
  return singleNetworkId({ networkId: null, networkIds: getUserNetworkIds(authCtx.userId) });
}

interface RulesFileRequestRow {
  request_id: string;
  node_id: string;
  network_id: string;
  op: string;
  status: string;
  file_name: string | null;
  file_exists: number | null;
  result_content: string | null;
  error: string | null;
  created_at: number;
  pulled_at: number | null;
  acked_at: number | null;
  created_by_token: string | null;
  timeout_reason: string | null;
}

/**
 * Authorize and read a single `node_rules_requests` row, applying identical
 * SEC-1 / creator-token / stale-timeout / privacy-purge rules for both MCP and REST.
 */
export function readRulesFileResult(
  requestId: string,
  caller: ReadRulesFileResultCaller,
  opts: { now?: number; staleMs?: number } = {},
): ReadRulesFileResultOutcome {
  const effectiveNetId = resolveRulesFileEffectiveNetworkId(caller.authCtx, caller.requestedNetworkId);
  const restrictedCaller = !caller.callerTokenIsNetwork && !!caller.authCtx?.userId && (
    effectiveNetId
      ? isAgentRestricted(caller.authCtx.userId, effectiveNetId)
      : restrictedNetworkIds(caller.authCtx.userId).length > 0
  );
  const restrictedDenied: ReadRulesFileResultOutcome = {
    ok: false,
    httpStatus: 403,
    terminal: true,
    body: {
      ok: false,
      error: "agent_access_restricted",
      message: "get_rules_file_result is only available to restricted members for project file requests on nodes they own",
    },
  };
  if (restrictedCaller && !effectiveNetId) {
    return restrictedDenied;
  }

  const canPollNetwork = restrictedCaller
    ? canRestWriteNetworkAsHuman(caller.authCtx, effectiveNetId, false)
    : canRestWriteNetwork(caller.authCtx, effectiveNetId, false);
  if (!canPollNetwork) {
    if (!effectiveNetId) {
      const memberships = caller.authCtx?.userId ? getUserNetworkIds(caller.authCtx.userId) : [];
      return {
        ok: false,
        httpStatus: 400,
        terminal: true,
        body: {
          ok: false,
          error: "network_id_required",
          message: memberships.length === 0
            ? "user token has no network memberships; join or create a network first"
            : `user token spans ${memberships.length} networks; pass network_id explicitly (see /api/auth/me networks[].network_id)`,
        },
      };
    }
    if (caller.authCtx?.userId && !getEffectiveNetworkRole(caller.authCtx, effectiveNetId)) {
      return {
        ok: false,
        httpStatus: 403,
        terminal: true,
        body: {
          ok: false,
          error: "access_denied",
          message: "access denied to requested network (not a member)",
        },
      };
    }
    return {
      ok: false,
      httpStatus: 403,
      terminal: true,
      body: {
        ok: false,
        error: "permission_denied",
        message: "Viewer role cannot write to this network",
      },
    };
  }

  const row = db.get<RulesFileRequestRow>(
    "SELECT request_id, node_id, network_id, op, status, file_name, file_exists, result_content, error, created_at, pulled_at, acked_at, created_by_token, timeout_reason FROM node_rules_requests WHERE request_id = ?1",
    requestId,
  );
  // #111 (#109 PR2) — 受限成员仅可轮询本人发起且目标节点当前仍归其所有的 files_list / file_read 请求；
  // 其他 op / 他人请求 / 不存在的 request_id / 节点改主后一律返回同一 agent_access_restricted（无存在性探测，不触发超时写或 logs_tail 消费）。
  if (restrictedCaller) {
    const isOwnProjectFileReq = !!row
      && row.network_id === effectiveNetId
      && (row.op === "files_list" || row.op === "file_read")
      && row.created_by_token === (caller.callerTokenId || "unknown")
      && !row.node_id.startsWith("session:");
    if (!isOwnProjectFileReq) return restrictedDenied;
    const owned = db.get<{ owner_user_id: string | null; network_id: string | null }>(
      "SELECT owner_user_id, network_id FROM nodes WHERE node_id = ?1",
      row.node_id,
    );
    if (!owned || owned.network_id !== effectiveNetId || !owned.owner_user_id || owned.owner_user_id !== caller.authCtx!.userId) {
      return restrictedDenied;
    }
  }
  // SEC-1: network must match caller scope; files / logs_tail / agy_login / skill_manage
  // are additionally locked to the exact user token that enqueued the request.
  const foreignRow = !!row
    && requiresCreatorToken(row.op)
    && (caller.callerTokenIsNetwork || row.created_by_token !== (caller.callerTokenId || "unknown"));
  if (!row || row.network_id !== (effectiveNetId || "default") || foreignRow) {
    return {
      ok: false,
      httpStatus: 404,
      terminal: true,
      body: { ok: false, error: "request_not_found", request_id: requestId },
    };
  }

  const now = opts.now ?? Date.now();
  const staleMs = opts.staleMs ?? RULES_REQUEST_STALE_MS;
  let status: string = row.status;
  let timeoutReason: string | null = row.timeout_reason ?? null;
  let errorText: string | null = row.error ?? null;
  const ageMs = now - (row.pulled_at ?? row.created_at);

  if (isRulesFileNonTerminalStatus(status) && ageMs > staleMs) {
    status = "timeout";
    const timeoutErr = `node did not answer within ${staleMs}ms (offline, or running an agent-node without app#225 support)`;
    expireRulesFileRequest(requestId, now, timeoutErr);
    timeoutReason = db.get<{ timeout_reason: string | null }>(
      "SELECT timeout_reason FROM node_rules_requests WHERE request_id = ?1",
      requestId,
    )?.timeout_reason ?? null;
    errorText = timeoutErr;
  }

  // Privacy: only reached after SEC-1 + creator-token auth checks pass.
  const terminal = isRulesFileTerminalStatus(status);
  const purged = terminal ? noteTerminalResultRead(requestId, now).purged : false;
  // Run-log results are strictly read-once: purge in the same call that hands them out.
  if (terminal && row.op === "logs_tail" && !purged) {
    purgeLogsResultNow(requestId, now);
  }

  return {
    ok: true,
    httpStatus: 200,
    terminal,
    ageMs,
    body: {
      ok: true,
      request_id: row.request_id,
      node_id: row.node_id,
      op: row.op,
      status,
      ...(status === "timeout" && timeoutReason ? { timeout_reason: timeoutReason } : {}),
      file_name: row.file_name ?? null,
      exists: row.file_exists === null || row.file_exists === undefined ? null : row.file_exists === 1,
      ...(status === "done" && row.op !== "write" && !purged ? { content: row.result_content ?? "" } : {}),
      ...(purged ? { content_purged: true } : {}),
      error: errorText,
      age_ms: ageMs,
    },
  };
}
