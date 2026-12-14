// #6074 (#6072 PR2) & #6082 (#6072 PR3b) — Hub encrypted RPC relay, Vault secret
// reference injection, and in-memory long-polling wakeup for OpenCode V2 native,
// custom, and Hub Provider operations.
//
// Security & lifecycle invariants:
//   1. Pure REST surface (0 B MCP `tools/list` delta).
//   2. Human user token (`utok_`/`atok_`) only on client endpoints (`ntok_` refused);
//      read ops require network member with `canRestWriteNetwork`; write ops require
//      network `owner`/`admin` or node owner; `secretKeyRef` requires `owner`/`admin`.
//   3. Credential-carrying payloads are ALWAYS AES-256-GCM encrypted (`vault.ts`) at
//      rest (fail-closed if Vault master key is missing) and physically wiped (`NULL`)
//      on one-shot node pull, terminal ack, and TTL expiry (default 90s).
//   4. Vault `secretKeyRef` values are resolved server-side inside `network_id`,
//      encrypted for the target node, and NEVER returned to clients or logged.
//   5. Node pull/ack strictly validates `ntok_` via `resolveNodeCaller` against
//      `network_id` and `target_node_id` (or its active bound `host_supervisor` Daemon),
//      and Hub re-projects all ack payloads via the byte-identical shared contract.

import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { getEffectiveNetworkRole } from "./auth.js";
import { resolveNodeCaller } from "./create-node.js";
import { isHumanToken } from "./human-token.js";
import { canRestWriteNetwork, getUserNetworkIds, singleNetworkId } from "./network-scope.js";
import { buildControllableMap } from "./node-lifecycle-controllable.js";
import { hasSubscribers, pushEvent } from "./push.js";
import { decryptSecret, encryptSecret, VaultError, vaultGet } from "./vault.js";
import { isReservedEnvKey } from "./shared/reserved-env.js";
import {
  isCodexNodeHubProviderRuntime,
  isHubProviderProtocol,
  isValidHubProviderModelId,
  markHubProviderBindingResult,
  recordHubProviderBinding,
  removeNodeHubProviderBinding,
  resolveHubProviderEndpointForRuntime,
  resolveNodeHubProviderRuntime,
  type HubProviderEndpoints,
} from "./hub-provider-ledger.js";
import { sanitizeCodexModelSource, type CodexModelSourceSnapshot } from "./codex-catalog.js";
import {
  OPENCODE_V2_CUSTOM_NATIVE_PACKAGES,
  OPENCODE_V2_HUB_PROVIDER_PROTOCOLS,
  OPENCODE_V2_PROVIDER_OPS,
  isSafeOpenCodeCustomEnvName,
  isSafeOpenCodeCustomProviderId,
  isSafeOpenCodePathSegment,
  projectOpenCodeV2CommandAttempt,
  projectOpenCodeV2Credential,
  projectOpenCodeV2CustomProviderApplyHint,
  projectOpenCodeV2CustomProviderSummary,
  projectOpenCodeV2Integration,
  projectOpenCodeV2OAuthAttempt,
  sanitizeOpenCodeV2ProviderText,
  type OpenCodeV2AnswerMap,
  type OpenCodeV2CustomModelSpec,
  type OpenCodeV2CustomProviderSettings,
  type OpenCodeV2HubProviderDispatchSpec,
  type OpenCodeV2HubProviderProtocol,
  type OpenCodeV2ProviderCatalogSnapshot,
  type OpenCodeV2ProviderErrorCode,
  type OpenCodeV2ProviderOp,
  type OpenCodeV2ProviderRequest,
} from "./shared/opencode-v2-provider-contract.js";

export const OPENCODE_V2_PROVIDER_REQUEST_TTL_MS = 90_000;
export const OPENCODE_V2_PROVIDER_WAIT_DEFAULT_MS = 10_000;
export const OPENCODE_V2_PROVIDER_WAIT_MAX_MS = 25_000;
export const OPENCODE_V2_PROVIDER_MAX_INFLIGHT_PER_NODE = 16;
export const OPENCODE_V2_PROVIDER_WAITER_MAX_KEYS = 4_000;
export const OPENCODE_V2_PROVIDER_WAITER_MAX_PER_KEY = 32;
export const OPENCODE_V2_PROVIDER_CLIENT_MAX_BODY_BYTES = 64 * 1024;
export const OPENCODE_V2_PROVIDER_ACK_MAX_BODY_BYTES = 4 * 1024 * 1024;

const RETENTION_DELETE_AFTER_MS = 24 * 60 * 60 * 1000;
const VALID_OP_SET = new Set<string>(OPENCODE_V2_PROVIDER_OPS);
const READ_OPS = new Set<OpenCodeV2ProviderOp>([
  "list_integrations",
  "get_integration",
  "list_credentials",
  "list_custom_providers",
]);
const CREDENTIAL_BEARING_OPS = new Set<OpenCodeV2ProviderOp>([
  "connect_key",
  "oauth_start",
  "oauth_complete",
  "command_start",
  "upsert_custom_provider",
  "apply_hub_provider",
]);
const SAFE_SECRET_KEY_REF_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SAFE_HUB_PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_CUSTOM_HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const SAFE_CUSTOM_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SAFE_CUSTOM_VARIANT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SENSITIVE_CUSTOM_VARIANT_KEY_RE = /(key|secret|token|pass|pwd|auth|cookie|bearer|header|body)/i;
const BLOCKED_CUSTOM_ENV_PREFIXES = ["ANET_", "COMMHUB_", "OPENCODE_"] as const;
const VALID_CUSTOM_PACKAGES = new Set<string>(OPENCODE_V2_CUSTOM_NATIVE_PACKAGES);
const VALID_HUB_PROTOCOLS = new Set<string>(OPENCODE_V2_HUB_PROVIDER_PROTOCOLS);
const VALID_CUSTOM_TRANSPORTS = new Set(["http", "sse", "websocket", "auto"]);
const MAX_CUSTOM_TIMEOUT_MS = 600_000;
const SAFE_MODEL_IDENT_RE = /^[^\s\u0000-\u001F\u007F]{1,512}$/;
const SECRET_ID_RE = /^(sk-|ntok_|utok_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA|AIza|ya29\.|glpat-|eyJ)/i;
const VALID_ERROR_CODES = new Set<OpenCodeV2ProviderErrorCode>([
  "invalid_target",
  "invalid_params",
  "directory_not_ascii",
  "unauthorized",
  "not_found",
  "bad_request",
  "conflict",
  "rate_limited",
  "upstream_error",
  "timeout",
  "aborted",
  "unavailable",
  "invalid_response",
  "too_large",
]);

export type OpenCodeV2ProviderWaitOutcome = "notified" | "timeout" | "aborted" | "immediate";

const waiters = new Map<string, Set<() => void>>();
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

function cancelExpiryTimer(requestId: string): void {
  const timer = expiryTimers.get(requestId);
  if (timer !== undefined) {
    clearTimeout(timer);
    expiryTimers.delete(requestId);
  }
}

function scheduleExpiryTimer(requestId: string, delayMs: number): void {
  cancelExpiryTimer(requestId);
  const safeDelay = Math.max(1, Math.min(310_000, Math.floor(delayMs) + 5));
  const timer = setTimeout(() => {
    expiryTimers.delete(requestId);
    try {
      sweepExpiredOpenCodeV2ProviderRequests(Date.now());
    } catch {}
  }, safeDelay);
  (timer as { unref?: () => void }).unref?.();
  expiryTimers.set(requestId, timer);
}

/**
 * Start a lightweight `unref()` periodic sweep timer (plus an immediate startup
 * sweep for any leftover expired rows from prior runs). Called by `startHub`.
 */
export function startOpenCodeV2ProviderSweepTimer(intervalMs = 30_000): ReturnType<typeof setInterval> {
  try {
    sweepExpiredOpenCodeV2ProviderRequests(Date.now());
  } catch {}
  const timer = setInterval(() => {
    try {
      sweepExpiredOpenCodeV2ProviderRequests(Date.now());
    } catch {}
  }, Math.max(1_000, Math.floor(intervalMs)));
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

export function getOpenCodeV2ProviderExpiryTimerCount(): number {
  return expiryTimers.size;
}

/** Clamp `wait_ms` query parameter into `[0, 25000]`; absent/blank returns `defaultMs`. */
export function clampOpenCodeV2ProviderWaitMs(raw: unknown, defaultMs = 0): number {
  if (raw === null || raw === undefined) return Math.max(0, Math.min(OPENCODE_V2_PROVIDER_WAIT_MAX_MS, Math.floor(defaultMs)));
  if (typeof raw === "string" && raw.trim() === "") {
    return Math.max(0, Math.min(OPENCODE_V2_PROVIDER_WAIT_MAX_MS, Math.floor(defaultMs)));
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return Math.max(0, Math.min(OPENCODE_V2_PROVIDER_WAIT_MAX_MS, Math.floor(defaultMs)));
  return Math.max(0, Math.min(OPENCODE_V2_PROVIDER_WAIT_MAX_MS, Math.floor(n)));
}

/** Wake all long-poll waiters for `requestId`. Returns number woken. */
export function notifyOpenCodeV2ProviderResult(requestId: string): number {
  if (!requestId) return 0;
  const set = waiters.get(requestId);
  if (!set) return 0;
  waiters.delete(requestId);
  let woken = 0;
  for (const wake of set) {
    woken += 1;
    try { wake(); } catch {}
  }
  return woken;
}

/** Suspend until `notifyOpenCodeV2ProviderResult(requestId)`, timeout, or `signal` abort. */
export function waitForOpenCodeV2ProviderResult(
  requestId: string,
  waitMs: number,
  signal?: AbortSignal | null,
): Promise<OpenCodeV2ProviderWaitOutcome> {
  const ms = clampOpenCodeV2ProviderWaitMs(waitMs, 0);
  if (!requestId || ms <= 0) return Promise.resolve("immediate");
  if (signal?.aborted) return Promise.resolve("aborted");

  let set = waiters.get(requestId);
  if (!set) {
    if (waiters.size >= OPENCODE_V2_PROVIDER_WAITER_MAX_KEYS) {
      return Promise.resolve("immediate");
    }
    set = new Set<() => void>();
    waiters.set(requestId, set);
  }
  if (set.size >= OPENCODE_V2_PROVIDER_WAITER_MAX_PER_KEY) {
    return Promise.resolve("immediate");
  }

  return new Promise<OpenCodeV2ProviderWaitOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (outcome: OpenCodeV2ProviderWaitOutcome) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        try { signal.removeEventListener("abort", onAbort); } catch {}
      }
      set!.delete(onNotify);
      if (set!.size === 0 && waiters.get(requestId) === set) {
        waiters.delete(requestId);
      }
      resolve(outcome);
    };

    const onNotify = () => finish("notified");
    const onAbort = () => finish("aborted");
    const onTimeout = () => finish("timeout");

    set!.add(onNotify);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(onTimeout, ms);
    (timer as { unref?: () => void }).unref?.();
  });
}

export function getOpenCodeV2ProviderWaiterCount(requestId?: string): number {
  if (requestId !== undefined) return waiters.get(requestId)?.size ?? 0;
  let total = 0;
  for (const set of waiters.values()) total += set.size;
  return total;
}

export function getOpenCodeV2ProviderWaiterKeyCount(): number {
  return waiters.size;
}

export function clearOpenCodeV2ProviderWaitersForTest(): void {
  for (const timer of expiryTimers.values()) {
    clearTimeout(timer);
  }
  expiryTimers.clear();
  const all = [...waiters.values()];
  waiters.clear();
  for (const set of all) {
    for (const wake of set) {
      try { wake(); } catch {}
    }
  }
}

export interface OpenCodeV2ProviderHumanCaller {
  authCtx: {
    userId: string;
    networkId: string | null;
    tokenId: string | null;
    isNodeChild?: boolean;
  } | null;
  rawCredential: string;
  requestedNetworkId?: string | null;
}

export interface OpenCodeV2ProviderNodeCaller {
  tokenId: string | null;
  networkId: string | null;
  rawCredential: string;
}

interface NodeRow {
  node_id: string;
  alias: string;
  network_id: string;
  owner_user_id: string | null;
  runtime: string | null;
  config_snapshot: string | null;
}

interface RelayRow {
  request_id: string;
  network_id: string;
  target_node_id: string;
  executor_node_id: string;
  requested_by: string;
  created_by_token: string;
  op: OpenCodeV2ProviderOp;
  status: string;
  ciphertext: Buffer | Uint8Array | null;
  iv: Buffer | Uint8Array | null;
  tag: Buffer | Uint8Array | null;
  plain_payload_json: string | null;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  error_http_status: number | null;
  created_at: number | string;
  pulled_at: number | string | null;
  completed_at: number | string | null;
  expires_at: number | string;
}

export type RelayHttpOutcome =
  | {
      ok: true;
      httpStatus: 200;
      terminal: boolean;
      requestId: string;
      expiresAt: number;
      body: Record<string, unknown>;
    }
  | {
      ok: false;
      httpStatus: 400 | 401 | 403 | 404 | 409 | 429 | 503;
      terminal: true;
      body: { ok: false; error: string; message?: string; request_id?: string };
    };

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function fail(
  httpStatus: 400 | 401 | 403 | 404 | 409 | 429 | 503,
  error: string,
  extra: { message?: string; request_id?: string } = {},
): Extract<RelayHttpOutcome, { ok: false }> {
  return {
    ok: false,
    httpStatus,
    terminal: true,
    body: { ok: false, error, ...extra },
  };
}

function isSupervisorSnapshot(snapshot: string | null | undefined): boolean {
  if (!snapshot) return false;
  try {
    return (JSON.parse(snapshot) as { role?: unknown }).role === "host_supervisor";
  } catch {
    return false;
  }
}

function resolveBoundDaemonForNode(networkId: string, nodeId: string): NodeRow | null {
  try {
    const creates = db.all<{ request_id: string; daemon_node_id: string }>(
      "SELECT request_id, daemon_node_id FROM node_create_requests WHERE network_id = ?1",
      networkId,
    );
    const bindings = db.all<{ node_id: string; daemon_node_id: string }>(
      "SELECT node_id, daemon_node_id FROM node_daemon_bindings WHERE network_id = ?1 AND status = 'active'",
      networkId,
    );
    const ownership = buildControllableMap(creates, bindings);
    const daemonNodeId = ownership.get(nodeId);
    if (!daemonNodeId || daemonNodeId === nodeId) return null;
    const daemon = db.get<NodeRow>(
      "SELECT node_id, alias, network_id, owner_user_id, runtime, config_snapshot FROM nodes WHERE node_id = ?1 AND network_id = ?2",
      daemonNodeId,
      networkId,
    );
    if (!daemon || !isSupervisorSnapshot(daemon.config_snapshot)) return null;
    return daemon;
  } catch {
    return null;
  }
}

function authorizeHumanClient(
  caller: OpenCodeV2ProviderHumanCaller,
  targetNodeId: string,
):
  | { ok: true; userId: string; tokenId: string; networkId: string; role: string | null; node: NodeRow }
  | { ok: false; outcome: Extract<RelayHttpOutcome, { ok: false }> } {
  const auth = caller.authCtx;
  if (!auth?.userId) {
    return { ok: false, outcome: fail(401, "auth_required") };
  }
  if (
    caller.rawCredential.startsWith("ntok_")
    || !isHumanToken(auth.tokenId)
  ) {
    return {
      ok: false,
      outcome: fail(403, "user_token_required", {
        message: "OpenCode V2 provider endpoints require a user token (utok_/atok_); node tokens are not permitted",
      }),
    };
  }
  const reqNet = typeof caller.requestedNetworkId === "string" && caller.requestedNetworkId.trim()
    ? caller.requestedNetworkId.trim()
    : null;
  // Network-bound human `atok_` tokens remain strictly pinned to their bound network.
  if (auth.networkId && reqNet && reqNet !== auth.networkId) {
    return {
      ok: false,
      outcome: fail(403, "access_denied", {
        message: "token is bound to a different network",
      }),
    };
  }
  const effectiveNetId = auth.networkId
    ?? reqNet
    ?? singleNetworkId({ networkId: null, networkIds: getUserNetworkIds(auth.userId) });
  if (!effectiveNetId) {
    const memberships = getUserNetworkIds(auth.userId);
    return {
      ok: false,
      outcome: fail(400, "network_id_required", {
        message: memberships.length === 0
          ? "user token has no network memberships; join or create a network first"
          : `user token spans ${memberships.length} networks; pass network_id explicitly`,
      }),
    };
  }
  if (!canRestWriteNetwork(auth, effectiveNetId, false)) {
    const role = getEffectiveNetworkRole(auth, effectiveNetId);
    if (!role) {
      return { ok: false, outcome: fail(403, "access_denied", { message: "access denied to requested network" }) };
    }
    return { ok: false, outcome: fail(403, "permission_denied", { message: "network write access required" }) };
  }
  const node = db.get<NodeRow>(
    "SELECT node_id, alias, network_id, owner_user_id, runtime, config_snapshot FROM nodes WHERE node_id = ?1 AND network_id = ?2",
    targetNodeId,
    effectiveNetId,
  );
  if (!node) {
    return { ok: false, outcome: fail(404, "node_not_found") };
  }
  const role = getEffectiveNetworkRole(auth, effectiveNetId);
  return {
    ok: true,
    userId: auth.userId,
    tokenId: auth.tokenId || "unknown",
    networkId: effectiveNetId,
    role,
    node,
  };
}

function canMutateNodeProvider(role: string | null, userId: string, node: NodeRow): boolean {
  if (role === "owner" || role === "admin") return true;
  return Boolean(node.owner_user_id) && node.owner_user_id === userId;
}

function validateOptionalLabel(raw: unknown): { ok: true; value?: string } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 120 || /[\u0000-\u001F\u007F]/.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

function validateOptionalAnswer(raw: unknown): { ok: true; value?: OpenCodeV2AnswerMap } | { ok: false } {
  if (raw === undefined) return { ok: true };
  if (!isPlainRecord(raw)) return { ok: false };
  const entries = Object.entries(raw);
  if (entries.length > 64) return { ok: false };
  const clean: OpenCodeV2AnswerMap = {};
  for (const [k, v] of entries) {
    if (!k || k.length > 128 || /[\u0000-\u001F\u007F]/.test(k)) return { ok: false };
    if (typeof v === "string") {
      if (v.length > 4_096) return { ok: false };
      clean[k] = v;
    } else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      clean[k] = v;
    } else {
      return { ok: false };
    }
  }
  return { ok: true, value: clean };
}

function validateCustomBaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_048 || /[\s\u0000-\u001F\u007F]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const isLoopback =
    parsed.hostname === "localhost"
    || parsed.hostname === "127.0.0.1"
    || parsed.hostname === "::1"
    || parsed.hostname === "[::1]";
  if (parsed.protocol === "https:") return trimmed;
  if (parsed.protocol === "http:" && isLoopback) return trimmed;
  return null;
}

function validateCustomEnvName(raw: unknown): string | null {
  if (!isSafeOpenCodeCustomEnvName(raw)) return null;
  if (isReservedEnvKey(raw) || BLOCKED_CUSTOM_ENV_PREFIXES.some((prefix) => raw.startsWith(prefix))) return null;
  return raw;
}

function validateCustomSettings(raw: unknown): { ok: true; value: OpenCodeV2CustomProviderSettings } | { ok: false; message: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: "settings must be a JSON object" };
  }
  const allowed = new Set(["baseURL", "timeout", "headerTimeout", "chunkTimeout", "transport"]);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) return { ok: false, message: `unsupported settings key: ${k}` };
  }
  const out: OpenCodeV2CustomProviderSettings = {};
  if (raw.baseURL !== undefined) {
    const valid = validateCustomBaseUrl(raw.baseURL);
    if (!valid) return { ok: false, message: "settings.baseURL must be an https:// or loopback http:// URL without credentials/query/hash" };
    out.baseURL = valid;
  }
  if (raw.timeout !== undefined) {
    if (raw.timeout === false) {
      out.timeout = false;
    } else if (typeof raw.timeout === "number" && Number.isInteger(raw.timeout) && raw.timeout >= 1 && raw.timeout <= MAX_CUSTOM_TIMEOUT_MS) {
      out.timeout = raw.timeout;
    } else {
      return { ok: false, message: "settings.timeout must be false or integer 1..600000" };
    }
  }
  if (raw.headerTimeout !== undefined) {
    if (typeof raw.headerTimeout !== "number" || !Number.isInteger(raw.headerTimeout) || raw.headerTimeout < 1 || raw.headerTimeout > MAX_CUSTOM_TIMEOUT_MS) {
      return { ok: false, message: "settings.headerTimeout must be integer 1..600000" };
    }
    out.headerTimeout = raw.headerTimeout;
  }
  if (raw.chunkTimeout !== undefined) {
    if (typeof raw.chunkTimeout !== "number" || !Number.isInteger(raw.chunkTimeout) || raw.chunkTimeout < 1 || raw.chunkTimeout > MAX_CUSTOM_TIMEOUT_MS) {
      return { ok: false, message: "settings.chunkTimeout must be integer 1..600000" };
    }
    out.chunkTimeout = raw.chunkTimeout;
  }
  if (raw.transport !== undefined) {
    if (typeof raw.transport !== "string" || !VALID_CUSTOM_TRANSPORTS.has(raw.transport)) {
      return { ok: false, message: "settings.transport must be one of http, sse, websocket, auto" };
    }
    out.transport = raw.transport as OpenCodeV2CustomProviderSettings["transport"];
  }
  return { ok: true, value: out };
}

function validateCustomHeaders(raw: unknown): { ok: true; value?: Record<string, string> } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true };
  if (!isPlainRecord(raw)) return { ok: false, message: "headers must be a plain object" };
  const entries = Object.entries(raw);
  if (entries.length > 32) return { ok: false, message: "headers may contain at most 32 entries" };
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!SAFE_CUSTOM_HEADER_NAME_RE.test(k)) return { ok: false, message: "invalid header name" };
    if (typeof v !== "string" || v.length > 4_096 || /[\r\n\u0000]/.test(v)) {
      return { ok: false, message: "header values must be single-line strings <= 4096 chars" };
    }
    out[k] = v;
  }
  return { ok: true, value: out };
}

function validateCustomModelSpec(raw: unknown): OpenCodeV2CustomModelSpec | null {
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set(["name", "disabled", "capabilities", "variants", "limit", "cost"]);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) return null;
  }
  const out: OpenCodeV2CustomModelSpec = {};
  if (raw.name !== undefined) {
    const label = validateOptionalLabel(raw.name);
    if (!label.ok || !label.value) return null;
    out.name = label.value;
  }
  if (raw.disabled !== undefined) {
    if (typeof raw.disabled !== "boolean") return null;
    out.disabled = raw.disabled;
  }
  if (raw.capabilities !== undefined) {
    if (!isPlainRecord(raw.capabilities)) return null;
    const capAllowed = new Set(["temperature", "reasoning", "attachment", "toolcall", "input", "output"]);
    for (const k of Object.keys(raw.capabilities)) {
      if (!capAllowed.has(k)) return null;
    }
    const caps: NonNullable<OpenCodeV2CustomModelSpec["capabilities"]> = {};
    for (const k of ["temperature", "reasoning", "attachment", "toolcall"] as const) {
      if (raw.capabilities[k] !== undefined) {
        if (typeof raw.capabilities[k] !== "boolean") return null;
        caps[k] = raw.capabilities[k];
      }
    }
    for (const dir of ["input", "output"] as const) {
      const ioRaw = raw.capabilities[dir];
      if (ioRaw !== undefined) {
        if (!isPlainRecord(ioRaw)) return null;
        const ioAllowed = new Set(["text", "audio", "image", "video", "pdf"]);
        for (const k of Object.keys(ioRaw)) {
          if (!ioAllowed.has(k) || typeof ioRaw[k] !== "boolean") return null;
        }
        caps[dir] = ioRaw as NonNullable<OpenCodeV2CustomModelSpec["capabilities"]>[typeof dir];
      }
    }
    out.capabilities = caps;
  }
  if (raw.variants !== undefined) {
    if (!isPlainRecord(raw.variants)) return null;
    const vEntries = Object.entries(raw.variants);
    if (vEntries.length > 32) return null;
    const variants: Record<string, Record<string, string | number | boolean>> = {};
    for (const [vName, vCfg] of vEntries) {
      if (!SAFE_CUSTOM_VARIANT_KEY_RE.test(vName) || !isPlainRecord(vCfg)) return null;
      const cfgEntries = Object.entries(vCfg);
      if (cfgEntries.length > 16) return null;
      const cleanCfg: Record<string, string | number | boolean> = {};
      for (const [ck, cv] of cfgEntries) {
        if (!SAFE_CUSTOM_VARIANT_KEY_RE.test(ck) || SENSITIVE_CUSTOM_VARIANT_KEY_RE.test(ck)) return null;
        if (typeof cv === "boolean" || (typeof cv === "number" && Number.isFinite(cv))) {
          cleanCfg[ck] = cv;
        } else if (typeof cv === "string" && cv.length <= 128 && !/[\r\n\u0000-\u001F\u007F]/.test(cv)) {
          cleanCfg[ck] = cv;
        } else {
          return null;
        }
      }
      variants[vName] = cleanCfg;
    }
    out.variants = variants;
  }
  if (raw.limit !== undefined) {
    if (!isPlainRecord(raw.limit)) return null;
    const limAllowed = new Set(["context", "input", "output"]);
    for (const [k, v] of Object.entries(raw.limit)) {
      if (!limAllowed.has(k) || typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 100_000_000) return null;
    }
    out.limit = raw.limit as OpenCodeV2CustomModelSpec["limit"];
  }
  if (raw.cost !== undefined) {
    if (!isPlainRecord(raw.cost)) return null;
    const costAllowed = new Set(["input", "output", "cacheRead", "cacheWrite"]);
    for (const [k, v] of Object.entries(raw.cost)) {
      if (!costAllowed.has(k) || typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100_000) return null;
    }
    out.cost = raw.cost as OpenCodeV2CustomModelSpec["cost"];
  }
  return out;
}

function validateCustomModels(
  raw: unknown,
): { ok: true; value?: Record<string, OpenCodeV2CustomModelSpec> } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true };
  const out: Record<string, OpenCodeV2CustomModelSpec> = {};
  if (Array.isArray(raw)) {
    if (raw.length > 200) return { ok: false, message: "models may contain at most 200 entries" };
    for (const item of raw) {
      if (!isPlainRecord(item) || typeof item.modelID !== "string" || !SAFE_CUSTOM_MODEL_ID_RE.test(item.modelID) || SECRET_ID_RE.test(item.modelID)) {
        return { ok: false, message: "invalid modelID in models array" };
      }
      const { modelID, ...rest } = item;
      const spec = validateCustomModelSpec(rest);
      if (!spec) return { ok: false, message: `invalid model spec for ${modelID}` };
      out[modelID] = spec;
    }
    return { ok: true, value: out };
  }
  if (!isPlainRecord(raw)) return { ok: false, message: "models must be an object or array" };
  const entries = Object.entries(raw);
  if (entries.length > 200) return { ok: false, message: "models may contain at most 200 entries" };
  for (const [modelID, specRaw] of entries) {
    if (!SAFE_CUSTOM_MODEL_ID_RE.test(modelID) || SECRET_ID_RE.test(modelID)) {
      return { ok: false, message: "invalid modelID in models map" };
    }
    const spec = validateCustomModelSpec(specRaw);
    if (!spec) return { ok: false, message: `invalid model spec for ${modelID}` };
    out[modelID] = spec;
  }
  return { ok: true, value: out };
}

type RelayProviderWirePayload =
  | Exclude<OpenCodeV2ProviderRequest, { op: "apply_hub_provider" | "delete_custom_provider" }>
  | (Extract<OpenCodeV2ProviderRequest, { op: "apply_hub_provider" }> & { selectedModel?: string })
  | (Extract<OpenCodeV2ProviderRequest, { op: "delete_custom_provider" }> & { model?: string });

type ParsedClientRequest =
  | {
      ok: true;
      op: OpenCodeV2ProviderOp;
      request: RelayProviderWirePayload;
      secretKeyRef?: string;
      hubProviderId?: string;
      selectedModel?: string;
    }
  | {
      ok: false;
      error: string;
      message: string;
    };

function parseClientProviderRequest(raw: unknown): ParsedClientRequest {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "invalid_params", message: "request body must be a JSON object" };
  }
  const rawOp = raw.op;
  if (typeof rawOp !== "string" || !VALID_OP_SET.has(rawOp)) {
    return { ok: false, error: "invalid_op", message: "unsupported opencode v2 provider op" };
  }
  const op = rawOp as OpenCodeV2ProviderOp;
  const integrationIDRaw = raw.integrationID ?? raw.integrationId;
  const attemptIDRaw = raw.attemptID ?? raw.attemptId;
  const credentialIDRaw = raw.credentialID ?? raw.credentialId;
  const methodIDRaw = raw.methodID ?? raw.methodId;

  switch (op) {
    case "list_integrations":
      return { ok: true, op: "list_integrations", request: { op: "list_integrations" } };

    case "list_credentials":
      return { ok: true, op: "list_credentials", request: { op: "list_credentials" } };

    case "get_integration":
      if (!isSafeOpenCodePathSegment(integrationIDRaw)) {
        return { ok: false, error: "invalid_params", message: "invalid integrationID" };
      }
      return { ok: true, op: "get_integration", request: { op: "get_integration", integrationID: integrationIDRaw } };

    case "connect_key": {
      if (!isSafeOpenCodePathSegment(integrationIDRaw)) {
        return { ok: false, error: "invalid_params", message: "invalid integrationID" };
      }
      const label = validateOptionalLabel(raw.label);
      if (!label.ok) return { ok: false, error: "invalid_params", message: "invalid label" };
      const answer = validateOptionalAnswer(raw.answer);
      if (!answer.ok) return { ok: false, error: "invalid_params", message: "invalid answer" };

      const hasKey = raw.key !== undefined;
      const hasRef = raw.secretKeyRef !== undefined;
      if (hasKey && hasRef) {
        return { ok: false, error: "invalid_params", message: "pass either key or secretKeyRef, not both" };
      }
      if (!hasKey && !hasRef) {
        return { ok: false, error: "invalid_params", message: "either key or secretKeyRef is required" };
      }
      if (hasRef) {
        if (
          typeof raw.secretKeyRef !== "string"
          || !SAFE_SECRET_KEY_REF_RE.test(raw.secretKeyRef)
          || raw.secretKeyRef.startsWith("HUB_PROVIDER_")
        ) {
          return { ok: false, error: "invalid_secret_key_ref", message: "invalid secretKeyRef" };
        }
        return {
          ok: true,
          op: "connect_key",
          secretKeyRef: raw.secretKeyRef,
          request: {
            op: "connect_key",
            integrationID: integrationIDRaw,
            key: "", // Filled from Hub Vault after role verification
            ...(answer.value !== undefined ? { answer: answer.value } : {}),
            ...(label.value !== undefined ? { label: label.value } : {}),
          },
        };
      }
      if (typeof raw.key !== "string" || !raw.key.trim() || raw.key.length > 8_192 || /[\r\n\u0000]/.test(raw.key)) {
        return { ok: false, error: "invalid_params", message: "key must be a non-empty single-line string" };
      }
      return {
        ok: true,
        op: "connect_key",
        request: {
          op: "connect_key",
          integrationID: integrationIDRaw,
          key: raw.key,
          ...(answer.value !== undefined ? { answer: answer.value } : {}),
          ...(label.value !== undefined ? { label: label.value } : {}),
        },
      };
    }

    case "oauth_start":
    case "command_start": {
      if (!isSafeOpenCodePathSegment(integrationIDRaw)) {
        return { ok: false, error: "invalid_params", message: "invalid integrationID" };
      }
      if (methodIDRaw !== undefined && !isSafeOpenCodePathSegment(methodIDRaw)) {
        return { ok: false, error: "invalid_params", message: "invalid methodID" };
      }
      if (raw.method !== undefined && !isSafeOpenCodePathSegment(raw.method)) {
        return { ok: false, error: "invalid_params", message: "invalid method" };
      }
      const label = validateOptionalLabel(raw.label);
      if (!label.ok) return { ok: false, error: "invalid_params", message: "invalid label" };
      const answer = validateOptionalAnswer(raw.answer);
      if (!answer.ok) return { ok: false, error: "invalid_params", message: "invalid answer" };
      return {
        ok: true,
        op,
        request: {
          op,
          integrationID: integrationIDRaw,
          ...(methodIDRaw !== undefined ? { methodID: methodIDRaw } : {}),
          ...(raw.method !== undefined ? { method: raw.method } : {}),
          ...(label.value !== undefined ? { label: label.value } : {}),
          ...(answer.value !== undefined ? { answer: answer.value } : {}),
        },
      };
    }

    case "oauth_status":
    case "oauth_cancel":
    case "command_status":
    case "command_cancel":
      if (!isSafeOpenCodePathSegment(integrationIDRaw) || !isSafeOpenCodePathSegment(attemptIDRaw)) {
        return { ok: false, error: "invalid_params", message: "invalid integrationID or attemptID" };
      }
      return {
        ok: true,
        op,
        request: { op, integrationID: integrationIDRaw, attemptID: attemptIDRaw },
      };

    case "oauth_complete": {
      if (!isSafeOpenCodePathSegment(integrationIDRaw) || !isSafeOpenCodePathSegment(attemptIDRaw)) {
        return { ok: false, error: "invalid_params", message: "invalid integrationID or attemptID" };
      }
      const label = validateOptionalLabel(raw.label);
      if (!label.ok) return { ok: false, error: "invalid_params", message: "invalid label" };
      const answer = validateOptionalAnswer(raw.answer);
      if (!answer.ok) return { ok: false, error: "invalid_params", message: "invalid answer" };
      if (raw.code !== undefined && (typeof raw.code !== "string" || !raw.code.trim() || raw.code.length > 4_096 || /[\r\n\u0000]/.test(raw.code))) {
        return { ok: false, error: "invalid_params", message: "invalid code" };
      }
      if (raw.callbackURL !== undefined && (typeof raw.callbackURL !== "string" || !raw.callbackURL.trim() || raw.callbackURL.length > 4_096 || /[\r\n\u0000]/.test(raw.callbackURL))) {
        return { ok: false, error: "invalid_params", message: "invalid callbackURL" };
      }
      return {
        ok: true,
        op: "oauth_complete",
        request: {
          op: "oauth_complete",
          integrationID: integrationIDRaw,
          attemptID: attemptIDRaw,
          ...(raw.code !== undefined ? { code: raw.code } : {}),
          ...(raw.callbackURL !== undefined ? { callbackURL: raw.callbackURL } : {}),
          ...(label.value !== undefined ? { label: label.value } : {}),
          ...(answer.value !== undefined ? { answer: answer.value } : {}),
        },
      };
    }

    case "rename_credential": {
      if (!isSafeOpenCodePathSegment(credentialIDRaw)) {
        return { ok: false, error: "invalid_params", message: "invalid credentialID" };
      }
      const label = validateOptionalLabel(raw.label);
      if (!label.ok || !label.value) {
        return { ok: false, error: "invalid_params", message: "label is required" };
      }
      return {
        ok: true,
        op: "rename_credential",
        request: { op: "rename_credential", credentialID: credentialIDRaw, label: label.value },
      };
    }

    case "activate_credential":
    case "delete_credential":
      if (!isSafeOpenCodePathSegment(credentialIDRaw)) {
        return { ok: false, error: "invalid_params", message: "invalid credentialID" };
      }
      return {
        ok: true,
        op,
        request: { op, credentialID: credentialIDRaw },
      };

    case "list_custom_providers":
      return { ok: true, op: "list_custom_providers", request: { op: "list_custom_providers" } };

    case "upsert_custom_provider": {
      if (!isSafeOpenCodeCustomProviderId(raw.id)) {
        return { ok: false, error: "invalid_params", message: "invalid custom provider id" };
      }
      const name = validateOptionalLabel(raw.name);
      if (!name.ok) return { ok: false, error: "invalid_params", message: "invalid name" };
      if (typeof raw.package !== "string" || !VALID_CUSTOM_PACKAGES.has(raw.package)) {
        return { ok: false, error: "invalid_params", message: "package must be a pinned @opencode/ai/providers/* package" };
      }
      const settings = validateCustomSettings(raw.settings);
      if (!settings.ok) return { ok: false, error: "invalid_params", message: settings.message };
      const headers = validateCustomHeaders(raw.headers);
      if (!headers.ok) return { ok: false, error: "invalid_params", message: headers.message };
      const models = validateCustomModels(raw.models);
      if (!models.ok) return { ok: false, error: "invalid_params", message: models.message };

      let env: string[] | undefined;
      if (raw.env !== undefined) {
        if (!Array.isArray(raw.env) || raw.env.length > 16) {
          return { ok: false, error: "invalid_params", message: "env must be an array of up to 16 variable names" };
        }
        env = [];
        for (const item of raw.env) {
          const valid = validateCustomEnvName(item);
          if (!valid) return { ok: false, error: "invalid_params", message: "invalid or reserved env variable name" };
          if (!env.includes(valid)) env.push(valid);
        }
      }

      let apiKeyEnvName: string | undefined;
      if (raw.apiKeyEnvName !== undefined) {
        const valid = validateCustomEnvName(raw.apiKeyEnvName);
        if (!valid) return { ok: false, error: "invalid_params", message: "invalid or reserved apiKeyEnvName" };
        apiKeyEnvName = valid;
      }

      const hasApiKey = raw.apiKey !== undefined;
      const hasRef = raw.secretKeyRef !== undefined;
      if (hasApiKey && hasRef) {
        return { ok: false, error: "invalid_params", message: "pass either apiKey or secretKeyRef, not both" };
      }

      let secretKeyRef: string | undefined;
      let apiKey: string | undefined;
      if (hasRef) {
        if (
          typeof raw.secretKeyRef !== "string"
          || !SAFE_SECRET_KEY_REF_RE.test(raw.secretKeyRef)
          || raw.secretKeyRef.startsWith("HUB_PROVIDER_")
        ) {
          return { ok: false, error: "invalid_secret_key_ref", message: "invalid secretKeyRef" };
        }
        secretKeyRef = raw.secretKeyRef;
      } else if (hasApiKey) {
        if (typeof raw.apiKey !== "string" || !raw.apiKey.trim() || raw.apiKey.length > 8_192 || /[\r\n\u0000]/.test(raw.apiKey)) {
          return { ok: false, error: "invalid_params", message: "apiKey must be a non-empty single-line string" };
        }
        apiKey = raw.apiKey;
      }

      return {
        ok: true,
        op: "upsert_custom_provider",
        ...(secretKeyRef !== undefined ? { secretKeyRef } : {}),
        request: {
          op: "upsert_custom_provider",
          id: raw.id,
          ...(name.value !== undefined ? { name: name.value } : {}),
          package: raw.package,
          settings: settings.value,
          ...(headers.value !== undefined ? { headers: headers.value } : {}),
          ...(models.value !== undefined ? { models: models.value } : {}),
          ...(env !== undefined ? { env } : {}),
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(apiKeyEnvName !== undefined ? { apiKeyEnvName } : {}),
        },
      };
    }

    case "delete_custom_provider": {
      const providerIDRaw = raw.providerID ?? raw.providerId;
      if (!isSafeOpenCodeCustomProviderId(providerIDRaw)) {
        return { ok: false, error: "invalid_params", message: "invalid providerID" };
      }
      let model: string | undefined;
      if (raw.model !== undefined) {
        if (!isValidHubProviderModelId(raw.model) || SECRET_ID_RE.test(raw.model)) {
          return { ok: false, error: "invalid_params", message: "invalid model" };
        }
        model = raw.model;
      }
      return {
        ok: true,
        op: "delete_custom_provider",
        request: {
          op: "delete_custom_provider",
          providerID: providerIDRaw,
          ...(model !== undefined ? { model } : {}),
        },
      };
    }

    case "apply_hub_provider": {
      if (raw.apiKey !== undefined || raw.hubProvider !== undefined || raw.secretKeyRef !== undefined) {
        return {
          ok: false,
          error: "invalid_params",
          message: "apply_hub_provider only accepts hubProviderId (and optional model); Hub resolves config and Vault credential server-side",
        };
      }
      const hubProviderIdRaw = raw.hubProviderId ?? raw.hubProviderID;
      if (
        typeof hubProviderIdRaw !== "string"
        || !SAFE_HUB_PROVIDER_ID_RE.test(hubProviderIdRaw)
        || SECRET_ID_RE.test(hubProviderIdRaw)
      ) {
        return { ok: false, error: "invalid_params", message: "invalid hubProviderId" };
      }
      let selectedModel: string | undefined;
      if (raw.model !== undefined) {
        if (!isValidHubProviderModelId(raw.model) || SECRET_ID_RE.test(raw.model)) {
          return { ok: false, error: "invalid_params", message: "invalid model" };
        }
        selectedModel = raw.model;
      }
      return {
        ok: true,
        op: "apply_hub_provider",
        hubProviderId: hubProviderIdRaw,
        ...(selectedModel !== undefined ? { selectedModel } : {}),
        request: {
          op: "apply_hub_provider",
          hubProviderId: hubProviderIdRaw,
          hubProvider: {
            id: hubProviderIdRaw,
            label: "",
            protocol: "openai-responses",
            baseUrl: "",
            models: [],
          },
          apiKey: "", // Filled from Hub DB + Vault after owner/admin verification
          ...(selectedModel !== undefined ? { selectedModel } : {}),
        },
      };
    }
  }
}

/**
 * Expire overdue requests, physically wipe all ciphertext/payload columns on
 * non-pending rows, wake any waiting long-pollers, and prune 24h+ old rows.
 */
export function sweepExpiredOpenCodeV2ProviderRequests(now = Date.now()): number {
  const overdue = db.all<{ request_id: string }>(
    `SELECT request_id FROM opencode_v2_provider_requests
      WHERE status IN ('pending', 'in_progress') AND expires_at <= ?1`,
    now,
  );
  if (overdue.length > 0) {
    db.run(
      `UPDATE opencode_v2_provider_requests
          SET status = 'expired',
              error_code = 'timeout',
              error_message = 'request_expired',
              completed_at = ?1,
              ciphertext = NULL,
              iv = NULL,
              tag = NULL,
              plain_payload_json = NULL
        WHERE status IN ('pending', 'in_progress') AND expires_at <= ?1`,
      [now],
    );
    for (const r of overdue) {
      cancelExpiryTimer(r.request_id);
      markHubProviderBindingResult({ requestId: r.request_id, status: "expired", appliedAt: now, lastError: "timeout" });
      notifyOpenCodeV2ProviderResult(r.request_id);
    }
  }
  // Defense-in-depth: ensure terminal rows never retain encrypted or plain payload bytes.
  db.run(
    `UPDATE opencode_v2_provider_requests
        SET ciphertext = NULL, iv = NULL, tag = NULL, plain_payload_json = NULL
      WHERE status IN ('succeeded', 'failed', 'expired')
        AND (ciphertext IS NOT NULL OR iv IS NOT NULL OR tag IS NOT NULL OR plain_payload_json IS NOT NULL)`,
  );
  db.run(
    `DELETE FROM opencode_v2_provider_requests
      WHERE status IN ('succeeded', 'failed', 'expired') AND expires_at < ?1`,
    [now - RETENTION_DELETE_AFTER_MS],
  );
  return overdue.length;
}

function projectCatalogSnapshot(raw: unknown): OpenCodeV2ProviderCatalogSnapshot | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const observedAt = typeof raw.observedAt === "string" && raw.observedAt.trim() && raw.observedAt.length <= 64
    ? raw.observedAt.trim()
    : new Date().toISOString();
  const providers: OpenCodeV2ProviderCatalogSnapshot["providers"] = [];
  if (Array.isArray(raw.providers)) {
    for (const p of raw.providers.slice(0, 1_000)) {
      if (!isPlainRecord(p) || typeof p.id !== "string") continue;
      if (!SAFE_MODEL_IDENT_RE.test(p.id) || SECRET_ID_RE.test(p.id)) continue;
      const act = p.activation === "auto" || p.activation === "enabled" || p.activation === "disabled" ? p.activation : "auto";
      providers.push({ id: p.id, activation: act });
    }
  }
  const models: OpenCodeV2ProviderCatalogSnapshot["models"] = [];
  if (Array.isArray(raw.models)) {
    for (const m of raw.models.slice(0, 20_000)) {
      if (!isPlainRecord(m) || typeof m.providerId !== "string" || typeof m.id !== "string") continue;
      if (!SAFE_MODEL_IDENT_RE.test(m.providerId) || !SAFE_MODEL_IDENT_RE.test(m.id)) continue;
      if (SECRET_ID_RE.test(m.providerId) || SECRET_ID_RE.test(m.id)) continue;
      let variants: string[] | undefined;
      if (Array.isArray(m.variants)) {
        variants = m.variants
          .filter((v): v is string => typeof v === "string" && SAFE_MODEL_IDENT_RE.test(v) && !SECRET_ID_RE.test(v))
          .slice(0, 200);
      }
      models.push({ providerId: m.providerId, id: m.id, ...(variants !== undefined ? { variants } : {}) });
    }
  }
  let defaultModel: OpenCodeV2ProviderCatalogSnapshot["defaultModel"] = null;
  if (
    isPlainRecord(raw.defaultModel)
    && typeof raw.defaultModel.providerId === "string"
    && typeof raw.defaultModel.id === "string"
    && SAFE_MODEL_IDENT_RE.test(raw.defaultModel.providerId)
    && SAFE_MODEL_IDENT_RE.test(raw.defaultModel.id)
    && !SECRET_ID_RE.test(raw.defaultModel.providerId)
    && !SECRET_ID_RE.test(raw.defaultModel.id)
  ) {
    defaultModel = { providerId: raw.defaultModel.providerId, id: raw.defaultModel.id };
  }
  return { observedAt, providers, models, defaultModel };
}

const VALID_PROVIDER_RELOAD_STATES = new Set(["reloaded", "pending_idle", "restart_required"]);

function projectProviderSwitchAckExtras(raw: Record<string, unknown>): {
  reloadState?: "reloaded" | "pending_idle" | "restart_required";
  generation?: number;
  activeSource?: CodexModelSourceSnapshot;
  restoredDefaultOpenAiLogin?: boolean;
} {
  const reloadState = typeof raw.reloadState === "string" && VALID_PROVIDER_RELOAD_STATES.has(raw.reloadState)
    ? (raw.reloadState as "reloaded" | "pending_idle" | "restart_required")
    : undefined;
  const generation = typeof raw.generation === "number" && Number.isSafeInteger(raw.generation) && raw.generation >= 0 && raw.generation <= 1_000_000_000
    ? raw.generation
    : undefined;
  const activeSource = sanitizeCodexModelSource(raw.activeSource) ?? undefined;
  const restoredDefaultOpenAiLogin = typeof raw.restoredDefaultOpenAiLogin === "boolean"
    ? raw.restoredDefaultOpenAiLogin
    : undefined;
  return {
    ...(reloadState !== undefined ? { reloadState } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(activeSource !== undefined ? { activeSource } : {}),
    ...(restoredDefaultOpenAiLogin !== undefined ? { restoredDefaultOpenAiLogin } : {}),
  };
}

/** Hub-side defense-in-depth whitelist re-projection of node ack results. */
export function projectOpenCodeV2ProviderAckResult(op: OpenCodeV2ProviderOp, raw: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) return null;
  switch (op) {
    case "list_integrations": {
      if (!Array.isArray(raw.integrations)) return null;
      const integrations = raw.integrations
        .slice(0, 2_000)
        .map((item) => projectOpenCodeV2Integration(item))
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const degraded = Array.isArray(raw.degraded)
        ? raw.degraded.filter((d): d is "provider" | "credential" | "model" =>
            d === "provider" || d === "credential" || d === "model")
        : [];
      return { integrations, ...(degraded.length > 0 ? { degraded } : {}) };
    }
    case "get_integration": {
      const integration = projectOpenCodeV2Integration(raw.integration);
      return integration ? { integration } : null;
    }
    case "connect_key": {
      if (!isSafeOpenCodePathSegment(raw.integrationID) || raw.connected !== true) return null;
      const credential = raw.credential ? projectOpenCodeV2Credential(raw.credential, { fallbackIntegrationID: raw.integrationID }) ?? undefined : undefined;
      const catalog = projectCatalogSnapshot(raw.catalog);
      return {
        integrationID: raw.integrationID,
        connected: true,
        ...(credential ? { credential } : {}),
        ...(catalog ? { catalog } : {}),
      };
    }
    case "oauth_start":
    case "oauth_status": {
      const rawAttempt = isPlainRecord(raw.attempt) ? raw.attempt : null;
      const intId = rawAttempt && typeof rawAttempt.integrationID === "string" && isSafeOpenCodePathSegment(rawAttempt.integrationID)
        ? rawAttempt.integrationID
        : "";
      if (!rawAttempt || !intId) return null;
      const attempt = projectOpenCodeV2OAuthAttempt(rawAttempt, { integrationID: intId });
      return attempt ? { attempt } : null;
    }
    case "oauth_complete": {
      if (!isSafeOpenCodePathSegment(raw.integrationID) || !isSafeOpenCodePathSegment(raw.attemptID) || typeof raw.completed !== "boolean") {
        return null;
      }
      const attempt = raw.attempt
        ? projectOpenCodeV2OAuthAttempt(raw.attempt, { integrationID: raw.integrationID, fallbackAttemptID: raw.attemptID }) ?? undefined
        : undefined;
      const credential = raw.credential
        ? projectOpenCodeV2Credential(raw.credential, { fallbackIntegrationID: raw.integrationID }) ?? undefined
        : undefined;
      const catalog = projectCatalogSnapshot(raw.catalog);
      return {
        integrationID: raw.integrationID,
        attemptID: raw.attemptID,
        completed: raw.completed,
        ...(attempt ? { attempt } : {}),
        ...(credential ? { credential } : {}),
        ...(catalog ? { catalog } : {}),
      };
    }
    case "oauth_cancel":
    case "command_cancel": {
      if (!isSafeOpenCodePathSegment(raw.integrationID) || !isSafeOpenCodePathSegment(raw.attemptID) || raw.cancelled !== true) {
        return null;
      }
      return { integrationID: raw.integrationID, attemptID: raw.attemptID, cancelled: true };
    }
    case "command_start":
    case "command_status": {
      const rawAttempt = isPlainRecord(raw.attempt) ? raw.attempt : null;
      const intId = rawAttempt && typeof rawAttempt.integrationID === "string" && isSafeOpenCodePathSegment(rawAttempt.integrationID)
        ? rawAttempt.integrationID
        : "";
      if (!rawAttempt || !intId) return null;
      const attempt = projectOpenCodeV2CommandAttempt(rawAttempt, { integrationID: intId });
      return attempt ? { attempt } : null;
    }
    case "list_credentials": {
      if (!Array.isArray(raw.credentials)) return null;
      const credentials = raw.credentials
        .slice(0, 2_000)
        .map((c) => projectOpenCodeV2Credential(c))
        .filter((x): x is NonNullable<typeof x> => x !== null);
      return { credentials };
    }
    case "rename_credential": {
      const credential = projectOpenCodeV2Credential(raw.credential);
      return credential ? { credential } : null;
    }
    case "activate_credential": {
      if (!isSafeOpenCodePathSegment(raw.credentialID) || raw.activated !== true) return null;
      const credential = raw.credential ? projectOpenCodeV2Credential(raw.credential) ?? undefined : undefined;
      const catalog = projectCatalogSnapshot(raw.catalog);
      return {
        credentialID: raw.credentialID,
        activated: true,
        ...(credential ? { credential } : {}),
        ...(catalog ? { catalog } : {}),
      };
    }
    case "delete_credential": {
      if (!isSafeOpenCodePathSegment(raw.credentialID) || raw.deleted !== true) return null;
      const catalog = projectCatalogSnapshot(raw.catalog);
      return {
        credentialID: raw.credentialID,
        deleted: true,
        ...(catalog ? { catalog } : {}),
      };
    }
    case "list_custom_providers": {
      if (!Array.isArray(raw.providers)) return null;
      const providers = raw.providers
        .slice(0, 500)
        .map((p) => projectOpenCodeV2CustomProviderSummary(p))
        .filter((x): x is NonNullable<typeof x> => x !== null);
      return { providers };
    }
    case "upsert_custom_provider": {
      const provider = projectOpenCodeV2CustomProviderSummary(raw.provider);
      const apply = projectOpenCodeV2CustomProviderApplyHint(raw.apply);
      if (!provider || typeof raw.created !== "boolean" || !apply) return null;
      const envWritten =
        raw.envWritten !== undefined && isSafeOpenCodeCustomEnvName(raw.envWritten)
          ? raw.envWritten
          : undefined;
      return {
        provider,
        created: raw.created,
        ...(envWritten ? { envWritten } : {}),
        apply,
      };
    }
    case "delete_custom_provider": {
      const apply = projectOpenCodeV2CustomProviderApplyHint(raw.apply);
      if (!isSafeOpenCodeCustomProviderId(raw.providerID) || raw.deleted !== true || !Array.isArray(raw.removedEnvNames) || !apply) {
        return null;
      }
      const removedEnvNames = raw.removedEnvNames
        .slice(0, 16)
        .filter((n): n is string => isSafeOpenCodeCustomEnvName(n));
      return {
        providerID: raw.providerID,
        deleted: true,
        removedEnvNames,
        apply,
        ...projectProviderSwitchAckExtras(raw),
      };
    }
    case "apply_hub_provider": {
      const provider = projectOpenCodeV2CustomProviderSummary(raw.provider);
      const apply = projectOpenCodeV2CustomProviderApplyHint(raw.apply);
      if (
        typeof raw.hubProviderId !== "string"
        || !SAFE_HUB_PROVIDER_ID_RE.test(raw.hubProviderId)
        || SECRET_ID_RE.test(raw.hubProviderId)
        || !provider
        || typeof raw.created !== "boolean"
        || !apply
      ) {
        return null;
      }
      const envWritten =
        raw.envWritten !== undefined && isSafeOpenCodeCustomEnvName(raw.envWritten)
          ? raw.envWritten
          : undefined;
      return {
        hubProviderId: raw.hubProviderId,
        provider,
        created: raw.created,
        ...(envWritten ? { envWritten } : {}),
        apply,
        ...projectProviderSwitchAckExtras(raw),
      };
    }
  }
}

function formatClientResponse(row: RelayRow): Extract<RelayHttpOutcome, { ok: true }> {
  const status = row.status;
  const terminal = status === "succeeded" || status === "failed" || status === "expired";
  let parsedResult: unknown = undefined;
  if (status === "succeeded" && row.result_json) {
    try { parsedResult = JSON.parse(row.result_json); } catch { parsedResult = undefined; }
  }
  const errObj = (status === "failed" || status === "expired")
    ? {
        code: row.error_code || (status === "expired" ? "timeout" : "unavailable"),
        message: row.error_message || (status === "expired" ? "request_expired" : "provider_operation_failed"),
        ...(typeof row.error_http_status === "number" ? { httpStatus: row.error_http_status } : {}),
      }
    : undefined;
  const expiresAt = Number(row.expires_at);
  return {
    ok: true,
    httpStatus: 200,
    terminal,
    requestId: row.request_id,
    expiresAt,
    body: {
      ok: true,
      request_id: row.request_id,
      node_id: row.target_node_id,
      executor_node_id: row.executor_node_id,
      op: row.op,
      status,
      ...(parsedResult !== undefined ? { result: parsedResult } : {}),
      ...(errObj !== undefined ? { error: errObj } : {}),
      expires_at: expiresAt,
    },
  };
}

/**
 * Create an encrypted OpenCode V2 Provider RPC request and push a metadata-only
 * SSE doorbell to the target node (or its online bound Daemon).
 */
export function createOpenCodeV2ProviderRequest(
  caller: OpenCodeV2ProviderHumanCaller,
  targetNodeId: string,
  rawBody: unknown,
  opts: {
    now?: number;
    ttlMs?: number;
    hasOnlineSubscriber?: (alias: string, networkId: string) => boolean;
    pushDoorbell?: (alias: string, event: Record<string, unknown>, networkId: string) => void;
  } = {},
): RelayHttpOutcome {
  const authz = authorizeHumanClient(caller, targetNodeId);
  if (!authz.ok) return authz.outcome;

  const parsed = parseClientProviderRequest(rawBody);
  if (!parsed.ok) {
    return fail(400, parsed.error, { message: parsed.message });
  }

  const isRead = READ_OPS.has(parsed.op);
  if (!isRead && !canMutateNodeProvider(authz.role, authz.userId, authz.node)) {
    return fail(403, "provider_admin_required", {
      message: "network owner/admin or node owner required for OpenCode V2 provider mutations",
    });
  }

  // Vault secretKeyRef resolution: admin/owner only, strictly network-scoped, never echoed.
  const payloadToStore: RelayProviderWirePayload = { ...parsed.request };
  if (
    parsed.secretKeyRef !== undefined
    && (payloadToStore.op === "connect_key" || payloadToStore.op === "upsert_custom_provider")
  ) {
    if (authz.role !== "owner" && authz.role !== "admin") {
      return fail(403, "vault_admin_required", {
        message: "network owner/admin role required to inject Vault secrets via secretKeyRef",
      });
    }
    try {
      const secretVal = vaultGet(authz.networkId, parsed.secretKeyRef);
      if (typeof secretVal !== "string" || !secretVal.trim() || secretVal.length > 8_192 || /[\r\n\u0000]/.test(secretVal)) {
        return fail(404, "vault_key_missing", { message: "referenced Vault secret was not found in this network" });
      }
      if (payloadToStore.op === "connect_key") {
        payloadToStore.key = secretVal;
      } else {
        payloadToStore.apiKey = secretVal;
      }
    } catch (e) {
      if (e instanceof VaultError) {
        return fail(503, e.code, { message: "Vault unavailable for secretKeyRef resolution" });
      }
      return fail(503, "vault_unavailable", { message: "Vault unavailable for secretKeyRef resolution" });
    }
  }

  // Hub Provider dispatch resolution: owner/admin only, same-network lookup, enabled check,
  // Vault credential resolution (direct key or secretKeyRef), encrypted via AES-GCM for target node.
  let applyHubProviderMeta: { providerId: string; revision: number; runtime: string } | null = null;
  if (payloadToStore.op === "apply_hub_provider") {
    if (authz.role !== "owner" && authz.role !== "admin") {
      return fail(403, "vault_admin_required", {
        message: "network owner/admin role required to dispatch Hub Provider credentials",
      });
    }
    const targetBindingRuntime = resolveNodeHubProviderRuntime(authz.node.runtime, authz.node.config_snapshot);
    const hubProviderId = parsed.hubProviderId ?? payloadToStore.hubProviderId;
    const stored = db.get<{ revision: number; config_json: string; secret_key_ref: string; updated_at: number }>(
      "SELECT revision, config_json, secret_key_ref, updated_at FROM hub_provider_configs WHERE network_id = ?1 AND provider_id = ?2",
      authz.networkId,
      hubProviderId,
    );
    if (!stored) {
      return fail(404, "hub_provider_not_found", { message: "Hub provider not found in this network" });
    }
    let cfg: Record<string, unknown>;
    try {
      const parsedCfg = JSON.parse(stored.config_json);
      if (!isPlainRecord(parsedCfg)) throw new Error("not_object");
      cfg = parsedCfg;
    } catch {
      return fail(409, "invalid_hub_provider", { message: "stored Hub provider configuration is invalid" });
    }
    if (cfg.enabled !== true) {
      return fail(409, "hub_provider_disabled", { message: "Hub provider is disabled" });
    }
    const cfgId = typeof cfg.id === "string" && SAFE_HUB_PROVIDER_ID_RE.test(cfg.id) ? cfg.id : null;
    const cfgLabel = typeof cfg.label === "string" && cfg.label.trim() && cfg.label.length <= 120 && !/[\r\n\u0000-\u001F\u007F]/.test(cfg.label)
      ? cfg.label.trim()
      : null;
    const cfgProtocol = typeof cfg.protocol === "string" && VALID_HUB_PROTOCOLS.has(cfg.protocol)
      ? (cfg.protocol as OpenCodeV2HubProviderProtocol)
      : null;
    const cfgBaseUrl = validateCustomBaseUrl(cfg.baseUrl);
    let cfgEndpoints: HubProviderEndpoints | undefined;
    let endpointsValid = true;
    if (cfg.endpoints !== undefined) {
      if (!isPlainRecord(cfg.endpoints)) {
        endpointsValid = false;
      } else {
        const parsedEndpoints: HubProviderEndpoints = {};
        for (const [protoKey, rawEndpointUrl] of Object.entries(cfg.endpoints)) {
          if (!isHubProviderProtocol(protoKey) || !VALID_HUB_PROTOCOLS.has(protoKey)) {
            endpointsValid = false;
            break;
          }
          const validEndpointUrl = validateCustomBaseUrl(rawEndpointUrl);
          if (!validEndpointUrl) {
            endpointsValid = false;
            break;
          }
          if (cfgProtocol && cfgBaseUrl && protoKey === cfgProtocol && validEndpointUrl !== cfgBaseUrl) {
            endpointsValid = false;
            break;
          }
          parsedEndpoints[protoKey] = validEndpointUrl;
        }
        if (endpointsValid && Object.keys(parsedEndpoints).length > 0) {
          cfgEndpoints = parsedEndpoints;
        }
      }
    }
    const cfgModels =
      Array.isArray(cfg.models) && cfg.models.length > 0 && cfg.models.length <= 200
      && cfg.models.every((m): m is string => isValidHubProviderModelId(m))
        ? [...cfg.models]
        : null;
    if (!cfgId || !cfgLabel || !cfgProtocol || !cfgBaseUrl || !cfgModels || !endpointsValid) {
      return fail(400, "invalid_hub_provider", {
        message: "Hub provider configuration is incompatible with node provider constraints",
      });
    }
    if (parsed.selectedModel !== undefined && !cfgModels.includes(parsed.selectedModel)) {
      return fail(400, "invalid_params", {
        message: "requested model is not configured on this Hub provider",
      });
    }
    const resolvedEndpoint = resolveHubProviderEndpointForRuntime(
      { protocol: cfgProtocol, baseUrl: cfgBaseUrl, endpoints: cfgEndpoints },
      targetBindingRuntime,
    );
    if (!resolvedEndpoint) {
      const message = targetBindingRuntime === "claude-agent-sdk"
        ? "claude-agent-sdk nodes only support Hub Providers with protocol=anthropic-messages"
        : isCodexNodeHubProviderRuntime(targetBindingRuntime)
          ? `${targetBindingRuntime} nodes only support Hub Providers with protocol=openai-responses or openai-chat-completions`
          : `runtime ${targetBindingRuntime} does not support Hub Provider protocol=${cfgProtocol}`;
      return fail(409, "runtime_protocol_not_supported", { message });
    }
    let resolvedKey: string | null = null;
    try {
      resolvedKey = vaultGet(authz.networkId, stored.secret_key_ref);
    } catch (e) {
      if (e instanceof VaultError) {
        return fail(503, e.code, { message: "Vault unavailable for Hub provider credential resolution" });
      }
      return fail(503, "vault_unavailable", { message: "Vault unavailable for Hub provider credential resolution" });
    }
    if (typeof resolvedKey !== "string" || !resolvedKey.trim() || resolvedKey.length > 8_192 || /[\r\n\u0000]/.test(resolvedKey)) {
      return fail(404, "provider_key_missing", { message: "Hub provider credential is missing from Vault" });
    }
    const dispatchSpec: OpenCodeV2HubProviderDispatchSpec = {
      id: cfgId,
      label: cfgLabel,
      protocol: resolvedEndpoint.protocol,
      baseUrl: resolvedEndpoint.baseUrl,
      models: cfgModels,
    };
    payloadToStore.hubProviderId = hubProviderId;
    payloadToStore.hubProvider = dispatchSpec;
    payloadToStore.apiKey = resolvedKey;
    if (parsed.selectedModel !== undefined) {
      payloadToStore.selectedModel = parsed.selectedModel;
    }
    applyHubProviderMeta = {
      providerId: hubProviderId,
      revision: Number(stored.revision),
      runtime: targetBindingRuntime,
    };
  }

  const now = opts.now ?? Date.now();
  const ttlMs = Math.max(10, Math.min(300_000, opts.ttlMs ?? OPENCODE_V2_PROVIDER_REQUEST_TTL_MS));
  sweepExpiredOpenCodeV2ProviderRequests(now);

  const inFlight = db.get<{ cnt: number | string }>(
    `SELECT COUNT(*) AS cnt FROM opencode_v2_provider_requests
      WHERE network_id = ?1 AND target_node_id = ?2 AND status IN ('pending', 'in_progress')`,
    authz.networkId,
    authz.node.node_id,
  );
  if (Number(inFlight?.cnt ?? 0) >= OPENCODE_V2_PROVIDER_MAX_INFLIGHT_PER_NODE) {
    return fail(429, "provider_relay_busy", { message: "too many in-flight provider requests for this node" });
  }

  // Encrypt payload using Vault AES-256-GCM. Credential-bearing ops fail closed if
  // ANET_HUB_SECRET_VAULT_KEY is unset; secret-free ops still encrypt whenever configured.
  const mustEncrypt = CREDENTIAL_BEARING_OPS.has(parsed.op) || parsed.secretKeyRef !== undefined;
  const serialized = JSON.stringify(payloadToStore);
  let ciphertext: Buffer | null = null;
  let iv: Buffer | null = null;
  let tag: Buffer | null = null;
  let plainPayloadJson: string | null = null;
  try {
    const enc = encryptSecret(serialized);
    ciphertext = enc.ciphertext;
    iv = enc.iv;
    tag = enc.tag;
  } catch (e) {
    if (!mustEncrypt && e instanceof VaultError && e.code === "vault_master_key_missing") {
      plainPayloadJson = serialized;
    } else if (e instanceof VaultError) {
      return fail(503, e.code, { message: "Hub Vault master key is required to relay credential payloads" });
    } else {
      return fail(503, "vault_unavailable", { message: "failed to encrypt provider request payload" });
    }
  }

  // Choose executor: direct online node first; otherwise online bound Daemon;
  // if neither is currently on SSE, enqueue targeting the node (and also notify bound daemon if any).
  const checkOnline = opts.hasOnlineSubscriber ?? ((alias: string, netId: string) => hasSubscribers(alias, netId));
  const deliver = opts.pushDoorbell ?? ((alias: string, ev: Record<string, unknown>, netId: string) => pushEvent(alias, ev, netId));

  const nodeOnline = checkOnline(authz.node.alias, authz.networkId);
  const boundDaemon = nodeOnline ? null : resolveBoundDaemonForNode(authz.networkId, authz.node.node_id);
  const daemonOnline = Boolean(boundDaemon && checkOnline(boundDaemon.alias, authz.networkId));

  const executorNode = !nodeOnline && boundDaemon && daemonOnline ? boundDaemon : authz.node;
  const executorMode: "node" | "daemon" = executorNode.node_id === authz.node.node_id ? "node" : "daemon";

  const requestId = `ocp_${randomUUID()}`;
  const expiresAt = now + ttlMs;

  db.run(
    `INSERT INTO opencode_v2_provider_requests (
       request_id, network_id, target_node_id, executor_node_id,
       requested_by, created_by_token, op, status,
       ciphertext, iv, tag, plain_payload_json,
       created_at, expires_at
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?9, ?10, ?11, ?12, ?13)`,
    [
      requestId,
      authz.networkId,
      authz.node.node_id,
      executorNode.node_id,
      authz.userId,
      authz.tokenId,
      parsed.op,
      ciphertext,
      iv,
      tag,
      plainPayloadJson,
      now,
      expiresAt,
    ],
  );
  scheduleExpiryTimer(requestId, ttlMs);
  if (applyHubProviderMeta) {
    recordHubProviderBinding({
      requestId,
      networkId: authz.networkId,
      providerId: applyHubProviderMeta.providerId,
      providerRevision: applyHubProviderMeta.revision,
      targetKind: "node",
      targetNodeId: authz.node.node_id,
      runtime: applyHubProviderMeta.runtime,
      daemonProviderId: applyHubProviderMeta.providerId,
      createdAt: now,
    });
  }

  // Strictly metadata-only doorbell — ZERO secrets in SSE frames.
  const doorbell = {
    type: "opencode_v2_provider_request",
    request_id: requestId,
    target_node_id: authz.node.node_id,
    target_alias: authz.node.alias,
    op: parsed.op,
    executor: executorMode,
  };
  try {
    deliver(executorNode.alias, doorbell, authz.networkId);
  } catch {
    // Non-fatal: request stays persisted until pulled or expired.
  }

  return {
    ok: true,
    httpStatus: 200,
    terminal: false,
    requestId,
    expiresAt,
    body: {
      ok: true,
      request_id: requestId,
      node_id: authz.node.node_id,
      executor_node_id: executorNode.node_id,
      op: parsed.op,
      status: "pending",
      expires_at: expiresAt,
    },
  };
}

/** Read the current state of an OpenCode V2 Provider RPC request for a human client. */
export function readOpenCodeV2ProviderRequest(
  caller: OpenCodeV2ProviderHumanCaller,
  targetNodeId: string,
  requestId: string,
  opts: { now?: number } = {},
): RelayHttpOutcome {
  const authz = authorizeHumanClient(caller, targetNodeId);
  if (!authz.ok) return authz.outcome;

  const now = opts.now ?? Date.now();
  sweepExpiredOpenCodeV2ProviderRequests(now);

  const row = db.get<RelayRow>(
    `SELECT request_id, network_id, target_node_id, executor_node_id, requested_by, created_by_token,
            op, status, result_json, error_code, error_message, error_http_status,
            created_at, pulled_at, completed_at, expires_at
       FROM opencode_v2_provider_requests
      WHERE request_id = ?1 AND network_id = ?2 AND target_node_id = ?3`,
    requestId,
    authz.networkId,
    authz.node.node_id,
  );
  if (!row) {
    return fail(404, "request_not_found", { request_id: requestId });
  }
  if (!READ_OPS.has(row.op) && !canMutateNodeProvider(authz.role, authz.userId, authz.node) && row.requested_by !== authz.userId) {
    return fail(403, "provider_admin_required", {
      message: "network owner/admin or node owner required to read this mutation request",
    });
  }
  return formatClientResponse(row);
}

function authorizeExecutorNode(
  caller: OpenCodeV2ProviderNodeCaller,
  row: RelayRow,
): { ok: true; nodeId: string; alias: string } | { ok: false; status: 403 | 404; error: string } {
  if (!caller.tokenId || !caller.networkId || !caller.rawCredential.startsWith("ntok_")) {
    return { ok: false, status: 403, error: "node_token_required" };
  }
  const resolved = resolveNodeCaller(caller.tokenId);
  if (!resolved.ok || resolved.kind !== "node" || resolved.networkId !== caller.networkId) {
    return { ok: false, status: 403, error: "node_token_required" };
  }
  if (resolved.networkId !== row.network_id) {
    return { ok: false, status: 404, error: "request_not_found" };
  }
  if (resolved.nodeId === row.target_node_id) {
    return { ok: true, nodeId: resolved.nodeId, alias: resolved.alias };
  }
  // Bound Daemon fallback: caller must match executor_node_id AND still hold an active binding.
  if (resolved.nodeId === row.executor_node_id) {
    const bound = resolveBoundDaemonForNode(row.network_id, row.target_node_id);
    if (bound && bound.node_id === resolved.nodeId) {
      return { ok: true, nodeId: resolved.nodeId, alias: resolved.alias };
    }
  }
  return { ok: false, status: 404, error: "request_not_found" };
}

/**
 * One-shot pull by the target node (or its bound Daemon):
 * decrypts payload, transitions `pending -> in_progress`, and immediately wipes
 * all ciphertext/payload bytes from the DB row inside a transaction.
 */
export function pullOpenCodeV2ProviderRequest(
  caller: OpenCodeV2ProviderNodeCaller,
  requestId: string,
  opts: { now?: number } = {},
):
  | {
      ok: true;
      httpStatus: 200;
      body: {
        ok: true;
        request_id: string;
        network_id: string;
        target_node_id: string;
        target_alias: string;
        op: OpenCodeV2ProviderOp;
        payload: OpenCodeV2ProviderRequest;
        expires_at: number;
      };
    }
  | {
      ok: false;
      httpStatus: 403 | 404 | 409 | 503;
      body: { ok: false; error: string; request_id?: string };
    } {
  if (!caller.tokenId || !caller.networkId || !caller.rawCredential.startsWith("ntok_")) {
    return { ok: false, httpStatus: 403, body: { ok: false, error: "node_token_required" } };
  }
  const now = opts.now ?? Date.now();
  sweepExpiredOpenCodeV2ProviderRequests(now);

  const row = db.get<RelayRow>(
    `SELECT * FROM opencode_v2_provider_requests WHERE request_id = ?1`,
    requestId,
  );
  if (!row) {
    return { ok: false, httpStatus: 404, body: { ok: false, error: "request_not_found", request_id: requestId } };
  }
  const auth = authorizeExecutorNode(caller, row);
  if (!auth.ok) {
    return { ok: false, httpStatus: auth.status, body: { ok: false, error: auth.error, request_id: requestId } };
  }
  if (row.status !== "pending") {
    return { ok: false, httpStatus: 409, body: { ok: false, error: "request_not_pending", request_id: requestId } };
  }

  let decryptedJson = "";
  if (row.ciphertext && row.iv && row.tag) {
    try {
      decryptedJson = decryptSecret({
        ciphertext: Buffer.isBuffer(row.ciphertext) ? row.ciphertext : Buffer.from(row.ciphertext as any),
        iv: Buffer.isBuffer(row.iv) ? row.iv : Buffer.from(row.iv as any),
        tag: Buffer.isBuffer(row.tag) ? row.tag : Buffer.from(row.tag as any),
      });
    } catch (e) {
      db.run(
        `UPDATE opencode_v2_provider_requests
            SET status = 'failed', error_code = 'unavailable', error_message = 'vault_decrypt_failed',
                completed_at = ?1, ciphertext = NULL, iv = NULL, tag = NULL, plain_payload_json = NULL
          WHERE request_id = ?2`,
        [now, requestId],
      );
      cancelExpiryTimer(requestId);
      markHubProviderBindingResult({ requestId, status: "failed", appliedAt: now, lastError: "vault_decrypt_failed" });
      notifyOpenCodeV2ProviderResult(requestId);
      const code = e instanceof VaultError ? e.code : "vault_decrypt_failed";
      return { ok: false, httpStatus: 503, body: { ok: false, error: code, request_id: requestId } };
    }
  } else if (typeof row.plain_payload_json === "string" && !CREDENTIAL_BEARING_OPS.has(row.op)) {
    decryptedJson = row.plain_payload_json;
  } else {
    return { ok: false, httpStatus: 409, body: { ok: false, error: "payload_unavailable", request_id: requestId } };
  }

  // Atomically mark in_progress and wipe stored ciphertext/payload so it is strictly one-shot.
  const claimed = db.transaction(() => {
    const r = db.run(
      `UPDATE opencode_v2_provider_requests
          SET status = 'in_progress',
              pulled_at = ?1,
              ciphertext = NULL,
              iv = NULL,
              tag = NULL,
              plain_payload_json = NULL
        WHERE request_id = ?2 AND status = 'pending'`,
      [now, requestId],
    );
    return (r.changes ?? 0) > 0;
  });
  if (!claimed) {
    return { ok: false, httpStatus: 409, body: { ok: false, error: "request_not_pending", request_id: requestId } };
  }

  let payload: OpenCodeV2ProviderRequest;
  try {
    payload = JSON.parse(decryptedJson) as OpenCodeV2ProviderRequest;
  } catch {
    return { ok: false, httpStatus: 503, body: { ok: false, error: "payload_corrupt", request_id: requestId } };
  }

  const targetNode = db.get<{ alias: string }>(
    "SELECT alias FROM nodes WHERE node_id = ?1 AND network_id = ?2",
    row.target_node_id,
    row.network_id,
  );

  return {
    ok: true,
    httpStatus: 200,
    body: {
      ok: true,
      request_id: row.request_id,
      network_id: row.network_id,
      target_node_id: row.target_node_id,
      target_alias: targetNode?.alias ?? auth.alias,
      op: row.op,
      payload,
      expires_at: Number(row.expires_at),
    },
  };
}

/**
 * Node / Daemon ack: re-projects & sanitizes result via shared contract,
 * persists terminal status, physically wipes payload columns, and wakes waiters.
 */
export function ackOpenCodeV2ProviderRequest(
  caller: OpenCodeV2ProviderNodeCaller,
  requestId: string,
  rawBody: unknown,
  opts: { now?: number } = {},
):
  | { ok: true; httpStatus: 200; body: { ok: true; request_id: string; status: string } }
  | { ok: false; httpStatus: 400 | 403 | 404 | 409; body: { ok: false; error: string; request_id?: string } } {
  if (!caller.tokenId || !caller.networkId || !caller.rawCredential.startsWith("ntok_")) {
    return { ok: false, httpStatus: 403, body: { ok: false, error: "node_token_required" } };
  }
  const now = opts.now ?? Date.now();
  sweepExpiredOpenCodeV2ProviderRequests(now);

  const row = db.get<RelayRow>(
    `SELECT * FROM opencode_v2_provider_requests WHERE request_id = ?1`,
    requestId,
  );
  if (!row) {
    return { ok: false, httpStatus: 404, body: { ok: false, error: "request_not_found", request_id: requestId } };
  }
  const auth = authorizeExecutorNode(caller, row);
  if (!auth.ok) {
    return { ok: false, httpStatus: auth.status, body: { ok: false, error: auth.error, request_id: requestId } };
  }
  if (row.status === "succeeded" || row.status === "failed" || row.status === "expired") {
    // First terminal ack wins; ensure ciphertext is wiped and return current status cleanly.
    cancelExpiryTimer(requestId);
    db.run(
      `UPDATE opencode_v2_provider_requests
          SET ciphertext = NULL, iv = NULL, tag = NULL, plain_payload_json = NULL
        WHERE request_id = ?1`,
      [requestId],
    );
    return { ok: true, httpStatus: 200, body: { ok: true, request_id: requestId, status: row.status } };
  }
  if (!isPlainRecord(rawBody) || typeof rawBody.ok !== "boolean") {
    return { ok: false, httpStatus: 400, body: { ok: false, error: "invalid_ack_body", request_id: requestId } };
  }

  let nextStatus: "succeeded" | "failed";
  let resultJson: string | null = null;
  let errorCode: string | null = null;
  let errorMessage: string | null = null;
  let errorHttpStatus: number | null = null;

  if (rawBody.ok) {
    const projected = projectOpenCodeV2ProviderAckResult(row.op, rawBody.data);
    if (!projected) {
      return { ok: false, httpStatus: 400, body: { ok: false, error: "invalid_ack_result", request_id: requestId } };
    }
    nextStatus = "succeeded";
    resultJson = JSON.stringify(projected);
  } else {
    nextStatus = "failed";
    if (isPlainRecord(rawBody.error)) {
      const rawCode = typeof rawBody.error.code === "string" ? rawBody.error.code : "unavailable";
      errorCode = VALID_ERROR_CODES.has(rawCode as OpenCodeV2ProviderErrorCode) ? rawCode : "unavailable";
      errorMessage = sanitizeOpenCodeV2ProviderText(rawBody.error.message ?? rawCode, { maxChars: 240 }) || errorCode;
      if (typeof rawBody.error.httpStatus === "number" && Number.isInteger(rawBody.error.httpStatus) && rawBody.error.httpStatus >= 400 && rawBody.error.httpStatus <= 599) {
        errorHttpStatus = rawBody.error.httpStatus;
      }
    } else if (typeof rawBody.error === "string") {
      errorCode = VALID_ERROR_CODES.has(rawBody.error as OpenCodeV2ProviderErrorCode) ? rawBody.error : "unavailable";
      errorMessage = sanitizeOpenCodeV2ProviderText(rawBody.error, { maxChars: 240 }) || "unavailable";
    } else {
      errorCode = "unavailable";
      errorMessage = "provider_operation_failed";
    }
  }

  const updated = db.run(
    `UPDATE opencode_v2_provider_requests
        SET status = ?1,
            result_json = ?2,
            error_code = ?3,
            error_message = ?4,
            error_http_status = ?5,
            completed_at = ?6,
            ciphertext = NULL,
            iv = NULL,
            tag = NULL,
            plain_payload_json = NULL
      WHERE request_id = ?7 AND status IN ('pending', 'in_progress')`,
    [nextStatus, resultJson, errorCode, errorMessage, errorHttpStatus, now, requestId],
  );
  if ((updated.changes ?? 0) > 0) {
    cancelExpiryTimer(requestId);
    if (row.op === "apply_hub_provider") {
      let appliedProviderId: string | null = null;
      if (nextStatus === "succeeded" && resultJson) {
        try {
          const parsedRes = JSON.parse(resultJson) as { provider?: { id?: unknown } };
          if (typeof parsedRes?.provider?.id === "string" && parsedRes.provider.id.trim()) {
            appliedProviderId = parsedRes.provider.id.trim();
          }
        } catch {}
      }
      markHubProviderBindingResult({
        requestId,
        status: nextStatus,
        appliedAt: now,
        lastError: nextStatus === "failed" ? (errorMessage ?? errorCode ?? "provider_operation_failed") : null,
        daemonProviderId: appliedProviderId,
      });
    } else if (row.op === "delete_custom_provider" && nextStatus === "succeeded" && resultJson) {
      try {
        const parsedRes = JSON.parse(resultJson) as { providerID?: unknown };
        if (typeof parsedRes?.providerID === "string" && parsedRes.providerID.trim()) {
          removeNodeHubProviderBinding({
            networkId: row.network_id,
            targetNodeId: row.target_node_id,
            providerId: parsedRes.providerID.trim(),
          });
        }
      } catch {}
    }
    notifyOpenCodeV2ProviderResult(requestId);
  }

  const current = db.get<{ status: string }>(
    "SELECT status FROM opencode_v2_provider_requests WHERE request_id = ?1",
    requestId,
  );
  return {
    ok: true,
    httpStatus: 200,
    body: { ok: true, request_id: requestId, status: current?.status ?? nextStatus },
  };
}
