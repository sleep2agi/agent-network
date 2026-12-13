// #6188 PR 3 — Shared OpenCode V2 per-node Deploy Broker MCP server,
// live X25519 Hub secret lease, four-point fail-closed self-check & verify-ack.
//
// Security invariants:
//   - Exposed strictly on loopback (127.0.0.1:<ephemeral>/mcp) with a random
//     256-bit Bearer nonce verified via timingSafeEqual.
//   - Even with a stolen Bearer nonce from `opencode.json`, every `tools/call`
//     MUST pass the 5-stage fail-closed pipeline:
//       1) Local self-check + bound V2 session active;
//       2) Strict request schema validation (`parseVercelDeployRequest`);
//       3) Dual-source V2 caller identity & turn-ownership verification
//          (`verifyV2DeployBrokerCaller`: active node turn + `/api/info` +
//          `/api/session/:id` + `/api/session/:id/message` + SSE `session.tool.progress`
//          + atomic single-use `callID`/`call_nonce` anti-replay guard);
//       4) Real-time Hub `POST /api/node/secret-broker/lease` using a fresh
//          ephemeral X25519 keypair (zero caching, zero disk writes, zero
//          `process.env` mutation, fail-closed on revoke/expire/Hub error);
//       5) Least-privilege child execution (`executeVercelDeploy`) +
//          multi-encoding zero-plaintext scrubbing (`scrubDeployBrokerValue`).
//   - Preserves `#5867` (`external_secret_server: true`, `secret_grants_capable: false`).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { generateNodeEnvelopeKeypair, openSecretEnvelope, type SealedSecretEnvelope } from "../secret-envelope";
import { scrubDeployBrokerText, scrubDeployBrokerValue } from "../deploy-broker-scrub";
import {
  DEPLOY_VERCEL_ALLOWED_SECRET_KEYS,
  DEPLOY_VERCEL_USAGE_SCOPE,
  DeployBrokerError,
  executeVercelDeploy,
  isAllowedVercelBrokerSecretKey,
  parseVercelDeployRequest,
  resolveTrustedVercelBinary,
  type DeployVercelAllowedSecretKey,
} from "../deploy-broker-vercel";
import { opencodeDirectoryHeader } from "./workspace-path";
import {
  createV2ToolCallReplayGuard,
  createV2ToolIdentityObserver,
  probeV2SharedToolIdentityCapability,
  verifyV2DeployToolCaller,
  type V2ActiveNodeTurn,
  type V2ToolCallReplayGuard,
  type V2ToolIdentityObserver,
} from "./v2-tool-identity-probe";

export const DEPLOY_BROKER_VERCEL_TOOL_NAME = "deploy_vercel" as const;
export const DEPLOY_BROKER_MCP_SERVER_PREFIX = "anet_deploy_" as const;
export const DEPLOY_BROKER_MCP_SERVER_NAME_RE = /^anet_deploy_[a-f0-9]{12}$/;

const MAX_MCP_BODY_BYTES = 64 * 1024;
const DEFAULT_HUB_LEASE_TIMEOUT_MS = 10_000;
const DEFAULT_VERIFY_ACK_TIMEOUT_MS = 8_000;
const DEFAULT_OPENCODE_FETCH_TIMEOUT_MS = 3_000;

/**
 * Deterministic node-hash-isolated MCP server key in `<cwd>/opencode.json`.
 * Prevents sibling nodes sharing the same workspace directory from overwriting
 * each other's Deploy Broker MCP entry.
 */
export function deployBrokerMcpServerName(nodeKey: string): string {
  const normalized = typeof nodeKey === "string" ? nodeKey.trim() : "";
  if (!normalized) {
    throw new Error("deployBrokerMcpServerName requires a non-empty node key");
  }
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  return `${DEPLOY_BROKER_MCP_SERVER_PREFIX}${digest}`;
}

export interface SecretBrokerSnapshot {
  capable: boolean;
  scopes?: string[];
  keys?: string[];
  unsupported_reason?: string;
}

export interface SharedV2DeployBrokerTurnHook {
  onTurnStart(turn: V2ActiveNodeTurn): void;
  onTurnEnd(turn: V2ActiveNodeTurn): void;
  onSseEvent(raw: unknown): void;
  waitForSseReady(timeoutMs: number): Promise<boolean>;
}

export interface SharedV2DeployBrokerMcpRegistration {
  serverName: string;
  url: string;
  authorization: string;
}

export interface AttachedSharedV2Session {
  sessionId: string;
  serverUrl: string;
  serverPassword: string;
  serverVersion: string;
  serverPid: number;
}

export interface LeaseBrokerSecretsInput {
  hubUrl: string;
  hubToken: string;
  networkId: string;
  nodeId: string;
  bootId?: string;
  usageScope?: typeof DEPLOY_VERCEL_USAGE_SCOPE;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface LeasedBrokerSecretSummary {
  grantId: string;
  vaultKey: string;
  envName: DeployVercelAllowedSecretKey;
  version: number;
}

export type LeaseBrokerSecretsResult =
  | {
      ok: true;
      secrets: Record<string, string>;
      items: LeasedBrokerSecretSummary[];
      leasedAt: number;
    }
  | {
      ok: false;
      error: string;
      status?: number;
      detail: string;
    };

function normalizeHubBaseUrl(hubUrl: string): string {
  const trimmed = hubUrl.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/mcp") ? trimmed.slice(0, -4) : trimmed;
}

/**
 * Real-time X25519 secret lease against Hub `POST /api/node/secret-broker/lease`.
 * Uses a fresh ephemeral X25519 keypair per call; never caches, never writes to
 * disk, never touches `process.env`, and fails closed on any error.
 */
export async function leaseBrokerSecretsFromHub(
  input: LeaseBrokerSecretsInput,
): Promise<LeaseBrokerSecretsResult> {
  const usageScope = input.usageScope ?? DEPLOY_VERCEL_USAGE_SCOPE;
  const baseUrl = normalizeHubBaseUrl(input.hubUrl);
  if (!baseUrl || !input.hubToken || !input.networkId || !input.nodeId) {
    return {
      ok: false,
      error: "broker_identity_incomplete",
      detail: "Hub URL, node token, network_id, and node_id are required to lease deploy secrets",
    };
  }

  const kp = generateNodeEnvelopeKeypair();
  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = Math.max(500, Math.min(30_000, input.timeoutMs ?? DEFAULT_HUB_LEASE_TIMEOUT_MS));

  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}/api/node/secret-broker/lease`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${input.hubToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        usage_scope: usageScope,
        grant_pubkey: kp.publicKeyB64,
        node_id: input.nodeId,
        ...(input.bootId ? { boot_id: input.bootId } : {}),
      }),
    });
  } catch {
    return {
      ok: false,
      error: "hub_unreachable",
      detail: "Failed to reach Hub secret broker lease endpoint",
    };
  }

  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok || !body || body.ok !== true) {
    const code = typeof body?.error === "string" && body.error ? body.error : `hub_lease_http_${res.status}`;
    return {
      ok: false,
      error: code,
      status: res.status,
      detail: `Hub refused deploy secret lease (${code})`,
    };
  }

  if (
    body.sealed !== true
    || body.node_id !== input.nodeId
    || body.usage_scope !== usageScope
    || !Array.isArray(body.secrets)
  ) {
    return {
      ok: false,
      error: "invalid_lease_response",
      status: res.status,
      detail: "Hub lease response failed envelope or identity binding validation",
    };
  }

  const secrets: Record<string, string> = {};
  const items: LeasedBrokerSecretSummary[] = [];

  for (const rawItem of body.secrets) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const envName = typeof rawItem.env_name === "string" ? rawItem.env_name : "";
    if (!isAllowedVercelBrokerSecretKey(envName)) continue;
    const grantId = typeof rawItem.grant_id === "string" ? rawItem.grant_id : "";
    const vaultKey = typeof rawItem.vault_key === "string" ? rawItem.vault_key : envName;
    const version = Number(rawItem.version);
    const sealed = rawItem.sealed as SealedSecretEnvelope | undefined;
    if (!grantId || !Number.isSafeInteger(version) || version < 1 || !sealed || typeof sealed !== "object") {
      return {
        ok: false,
        error: "invalid_sealed_item",
        detail: "Hub lease item missing required X25519 envelope fields",
      };
    }
    const aadContext = `${input.networkId}|${input.nodeId}|${grantId}|${version}|${usageScope}`;
    let plaintext: string;
    try {
      plaintext = openSecretEnvelope(sealed, kp.privateKey, aadContext);
    } catch {
      return {
        ok: false,
        error: "envelope_decrypt_failed",
        detail: "Failed to decrypt X25519 secret envelope with node AAD binding",
      };
    }
    if (!plaintext) continue;
    secrets[envName] = plaintext;
    items.push({ grantId, vaultKey, envName, version });
  }

  if (!secrets.VERCEL_TOKEN) {
    return {
      ok: false,
      error: "missing_required_vercel_token",
      detail: "Hub lease did not provide an active VERCEL_TOKEN",
    };
  }

  return {
    ok: true,
    secrets,
    items,
    leasedAt: typeof body.leased_at === "number" ? body.leased_at : Date.now(),
  };
}

export interface SendBrokerVerifyAckInput {
  hubUrl: string;
  hubToken: string;
  nodeId: string;
  status: "ready" | "degraded";
  reason?: string;
  bootId?: string;
  grants?: Array<{ grant_id: string; version?: number }>;
  usageScope?: typeof DEPLOY_VERCEL_USAGE_SCOPE;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function sendBrokerVerifyAck(
  input: SendBrokerVerifyAckInput,
): Promise<{ ok: boolean; status?: number; updatedCount?: number; error?: string }> {
  const baseUrl = normalizeHubBaseUrl(input.hubUrl);
  if (!baseUrl || !input.hubToken || !input.nodeId) {
    return { ok: false, error: "broker_identity_incomplete" };
  }
  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = Math.max(500, Math.min(20_000, input.timeoutMs ?? DEFAULT_VERIFY_ACK_TIMEOUT_MS));
  try {
    const res = await fetchFn(`${baseUrl}/api/node/secret-broker/verify-ack`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${input.hubToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        usage_scope: input.usageScope ?? DEPLOY_VERCEL_USAGE_SCOPE,
        status: input.status,
        node_id: input.nodeId,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.bootId ? { boot_id: input.bootId } : {}),
        ...(input.grants ? { grants: input.grants } : {}),
      }),
    });
    const body: any = await res.json().catch(() => null);
    if (!res.ok || !body || body.ok !== true) {
      return {
        ok: false,
        status: res.status,
        error: typeof body?.error === "string" ? body.error : `http_${res.status}`,
      };
    }
    return {
      ok: true,
      status: res.status,
      updatedCount: Array.isArray(body.updated) ? body.updated.length : 0,
    };
  } catch {
    return { ok: false, error: "hub_unreachable" };
  }
}

export type DeployBrokerSelfCheckResult =
  | {
      capable: true;
      snapshot: SecretBrokerSnapshot;
      serverVersion: string;
      serverPid: number;
      vercelBinary: string;
    }
  | {
      capable: false;
      reason: string;
      detail: string;
      snapshot: SecretBrokerSnapshot;
    };

export interface CreateSharedV2DeployBrokerOptions {
  /** Stable unique node key for MCP server name hashing (e.g. `${networkId}:${nodeId}` or `nodeId`). */
  nodeKey: string;
  workspaceRoot: string;
  hubUrl: string;
  hubToken: string;
  getNodeId: () => string;
  getNetworkId: () => string;
  getBootId?: () => string;
  /** Optional explicit vercel binary path (e.g. vetted binary or test fixture outside workspace). */
  vercelBinary?: string;
  /** Optional PATH override for resolving trusted vercel binary. */
  searchPath?: string;
  /** Optional override for allowed OpenCode V2 versions (defaults to VERIFIED_INFLIGHT_TOOL_IDENTITY_V2_VERSIONS). */
  verifiedVersions?: ReadonlySet<string>;
  /** Optional custom timeout for deploy subprocess execution. */
  deployTimeoutMs?: number;
  /** Optional grace ms to wait for SSE tool progress frame during caller verification. */
  sseMatchGraceMs?: number;
  /** Optional parent env override for deploy subprocess execution. */
  parentEnv?: NodeJS.ProcessEnv;
  /** Optional platform override for testing. */
  platform?: NodeJS.Platform;
  /** Optional uid override for testing. */
  currentUid?: number;
  /** Optional fetch implementation for Hub lease/verify-ack calls. */
  hubFetch?: typeof fetch;
  /** Optional test seam overriding OpenCode V2 JSON GET requests. */
  opencodeFetchJson?: (path: string) => Promise<any>;
  /** Optional test seam overriding OpenCode V2 SSE readiness probe. */
  opencodeProbeSse?: (timeoutMs: number) => Promise<boolean>;
  /** Invoked whenever self-check updates the broker snapshot (so cli.ts can trigger report_status). */
  onSnapshotChange?: (snapshot: SecretBrokerSnapshot) => Promise<void> | void;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface SharedV2DeployBrokerHandle {
  readonly serverName: string;
  readonly url: string;
  readonly authorization: string;
  readonly registration: SharedV2DeployBrokerMcpRegistration;
  readonly turnHook: SharedV2DeployBrokerTurnHook;
  attachSession(session: AttachedSharedV2Session): void;
  detachSession(): void;
  snapshot(): SecretBrokerSnapshot;
  runSelfCheck(): Promise<DeployBrokerSelfCheckResult>;
  reconcileReadiness(trigger?: string): Promise<DeployBrokerSelfCheckResult>;
  close(): Promise<void>;
}

const DEPLOY_VERCEL_TOOL_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["call_nonce", "target"],
  properties: {
    call_nonce: {
      type: "string",
      minLength: 16,
      maxLength: 128,
      description: "Unique single-use nonce for this deployment invocation (16-128 chars: alphanumeric / _ / - / .).",
    },
    target: {
      type: "string",
      enum: ["preview", "production"],
      description: "Deployment target environment: preview or production.",
    },
    project_dir: {
      type: "string",
      minLength: 1,
      maxLength: 512,
      description: "Optional project directory relative to this node's workspace root (default '.').",
    },
    prebuilt: {
      type: "boolean",
      description: "Optional: pass --prebuilt to vercel deploy.",
    },
    archive: {
      type: "string",
      enum: ["tgz"],
      description: "Optional: pass --archive=tgz to vercel deploy.",
    },
  },
} as const;

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return await new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        rejectBody(Object.assign(new Error("payload_too_large"), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    });
  });
}

function writeJsonRpc(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(body);
}

function defaultOpenCodeJsonGetter(
  attached: AttachedSharedV2Session,
  workspaceRoot: string,
): (path: string) => Promise<any> {
  const baseUrl = attached.serverUrl.replace(/\/+$/, "");
  const auth = `Basic ${Buffer.from(`opencode:${attached.serverPassword}`).toString("base64")}`;
  const dirHeader = opencodeDirectoryHeader(resolve(workspaceRoot));
  return async (path: string) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_OPENCODE_FETCH_TIMEOUT_MS),
      headers: {
        authorization: auth,
        "x-opencode-directory": dirHeader,
        accept: "application/json",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  };
}

function mapVercelBinaryErrorReason(err: unknown): string {
  if (err instanceof DeployBrokerError) {
    return err.code === "vercel_binary_not_found" ? "vercel_binary_not_found" : "untrusted_vercel_binary";
  }
  return "untrusted_vercel_binary";
}

/**
 * Create and start a node-isolated loopback Deploy Broker MCP server for a
 * shared OpenCode V2 node. Starts in fail-closed (`session_not_bound`) state
 * until `attachSession()` + passing `runSelfCheck()` / `reconcileReadiness()`.
 */
export async function createSharedV2DeployBroker(
  opts: CreateSharedV2DeployBrokerOptions,
): Promise<SharedV2DeployBrokerHandle> {
  const serverName = deployBrokerMcpServerName(opts.nodeKey);
  const workspaceRoot = resolve(opts.workspaceRoot);
  const nonce = randomBytes(32).toString("base64url");
  const authorization = `Bearer ${nonce}`;
  const authBuf = Buffer.from(authorization, "utf8");
  const replayGuard: V2ToolCallReplayGuard = createV2ToolCallReplayGuard();

  let closed = false;
  let listening = false;
  let attached: AttachedSharedV2Session | null = null;
  let observer: V2ToolIdentityObserver | null = null;
  let activeTurn: V2ActiveNodeTurn | null = null;
  let sseConnected = false;
  const sseReadyWaiters = new Set<() => void>();

  let currentSnapshot: SecretBrokerSnapshot = {
    capable: false,
    unsupported_reason: "session_not_bound",
  };
  let lastVerifiedCapable = false;
  let lastSnapshotJson = JSON.stringify(currentSnapshot);
  let reconcileInFlight: Promise<DeployBrokerSelfCheckResult> | null = null;

  const notifySseReady = () => {
    for (const resolveWaiter of [...sseReadyWaiters]) {
      sseReadyWaiters.delete(resolveWaiter);
      resolveWaiter();
    }
  };

  const turnHook: SharedV2DeployBrokerTurnHook = {
    onTurnStart(turn) {
      if (!attached || turn.sessionId !== attached.sessionId) return;
      activeTurn = { sessionId: turn.sessionId, userMessageId: turn.userMessageId };
    },
    onTurnEnd(turn) {
      if (activeTurn && activeTurn.sessionId === turn.sessionId && activeTurn.userMessageId === turn.userMessageId) {
        activeTurn = null;
      }
      observer?.clearTurn();
      sseConnected = false;
    },
    onSseEvent(raw) {
      if (raw && typeof raw === "object" && (raw as any).type === "server.connected") {
        sseConnected = true;
        notifySseReady();
      }
      observer?.ingestSseEvent(raw);
    },
    async waitForSseReady(timeoutMs: number): Promise<boolean> {
      if (sseConnected) return true;
      const ms = Math.max(0, Math.min(2_000, timeoutMs));
      if (ms === 0) return sseConnected;
      await new Promise<void>((resolveWait) => {
        const done = () => {
          clearTimeout(timer);
          sseReadyWaiters.delete(done);
          resolveWait();
        };
        const timer = setTimeout(done, ms);
        timer.unref?.();
        sseReadyWaiters.add(done);
      });
      return sseConnected;
    },
  };

  const runSelfCheck = async (): Promise<DeployBrokerSelfCheckResult> => {
    const fail = (reason: string, detail: string): DeployBrokerSelfCheckResult => {
      const snap: SecretBrokerSnapshot = { capable: false, unsupported_reason: reason };
      currentSnapshot = snap;
      return { capable: false, reason, detail, snapshot: snap };
    };

    if (closed || !listening) {
      return fail("deploy_broker_server_stopped", "Local deploy broker MCP server is not listening");
    }

    // Check 1: Node identity & Hub credentials present
    const nodeId = opts.getNodeId().trim();
    const networkId = opts.getNetworkId().trim();
    if (!nodeId || !networkId || !opts.hubUrl.trim() || !opts.hubToken.trim()) {
      return fail("broker_identity_incomplete", "Node identity or Hub credentials are incomplete");
    }

    // Check 2: Attached shared OpenCode V2 session + observer
    const session = attached;
    if (!session || !observer) {
      return fail("session_not_bound", "Shared OpenCode V2 session is not yet bound");
    }

    // Check 3: Trusted vercel binary outside workspace
    let vercelBinary: string;
    try {
      vercelBinary = resolveTrustedVercelBinary({
        configuredBin: opts.vercelBinary,
        searchPath: opts.searchPath,
        workspaceRoot,
        platform: opts.platform,
        currentUid: opts.currentUid,
      });
    } catch (err) {
      const reason = mapVercelBinaryErrorReason(err);
      const detail = err instanceof Error ? err.message : "Trusted vercel binary unavailable";
      return fail(reason, detail);
    }

    // Check 4: Live 4-part OpenCode V2 tool-identity probe (version/pid, session scope, SSE, /api/mcp connected)
    const probe = await probeV2SharedToolIdentityCapability({
      runtime: "opencode",
      opencodeGeneration: "v2",
      sharedServerUrl: session.serverUrl,
      sharedServerPassword: session.serverPassword,
      boundSessionId: session.sessionId,
      workspaceRoot,
      expectedMcpServerName: serverName,
      verifiedVersions: opts.verifiedVersions,
      platform: opts.platform,
      fetchJson: opts.opencodeFetchJson,
      probeSseConnected: opts.opencodeProbeSse,
    });
    if (!probe.capable) {
      return fail(probe.reason, probe.detail);
    }

    const snap: SecretBrokerSnapshot = {
      capable: true,
      scopes: [DEPLOY_VERCEL_USAGE_SCOPE],
      keys: [...DEPLOY_VERCEL_ALLOWED_SECRET_KEYS],
    };
    currentSnapshot = snap;
    return {
      capable: true,
      snapshot: snap,
      serverVersion: probe.serverVersion,
      serverPid: probe.serverPid,
      vercelBinary,
    };
  };

  const reconcileReadiness = async (trigger = "startup"): Promise<DeployBrokerSelfCheckResult> => {
    if (reconcileInFlight) return await reconcileInFlight;
    reconcileInFlight = (async () => {
      const result = await runSelfCheck();
      const nextJson = JSON.stringify(result.snapshot);
      const changed = nextJson !== lastSnapshotJson;
      if (changed) {
        lastSnapshotJson = nextJson;
        try {
          await opts.onSnapshotChange?.(result.snapshot);
        } catch (err: any) {
          opts.warn?.(`[deploy-broker] snapshot publish failed (${trigger}): ${err?.message ?? err}`);
        }
      }

      const nodeId = opts.getNodeId().trim();
      const bootId = opts.getBootId?.();
      if (nodeId && opts.hubUrl && opts.hubToken) {
        if (result.capable) {
          const ack = await sendBrokerVerifyAck({
            hubUrl: opts.hubUrl,
            hubToken: opts.hubToken,
            nodeId,
            status: "ready",
            bootId,
            fetchImpl: opts.hubFetch,
          });
          if (ack.ok) {
            lastVerifiedCapable = true;
            opts.log?.(`[deploy-broker] ready (${trigger}) server=${serverName} updated=${ack.updatedCount ?? 0}`);
          } else {
            opts.warn?.(`[deploy-broker] verify-ack ready failed (${trigger}): ${ack.error ?? "unknown"}`);
          }
        } else if (lastVerifiedCapable || trigger === "sse_secret_grants_sync" || changed) {
          lastVerifiedCapable = false;
          await sendBrokerVerifyAck({
            hubUrl: opts.hubUrl,
            hubToken: opts.hubToken,
            nodeId,
            status: "degraded",
            reason: result.reason,
            bootId,
            fetchImpl: opts.hubFetch,
          }).catch(() => {});
          opts.warn?.(`[deploy-broker] fail-closed (${trigger}): ${result.reason}`);
        }
      }
      return result;
    })();
    try {
      return await reconcileInFlight;
    } finally {
      reconcileInFlight = null;
    }
  };

  const handleDeployVercelCall = async (
    rawArguments: unknown,
    requestMeta: Record<string, unknown> | undefined,
  ): Promise<{ isError: boolean; payload: Record<string, unknown> }> => {
    // Stage 1: Check broker readiness & bound session
    const session = attached;
    if (!currentSnapshot.capable || !session || !observer) {
      return {
        isError: true,
        payload: {
          ok: false,
          error: "broker_not_ready",
          reason: currentSnapshot.unsupported_reason ?? "session_not_bound",
          message: "Shared OpenCode V2 deploy broker is not verified ready; refusing deployment",
        },
      };
    }

    // Stage 2: Strict request schema validation (before touching OpenCode or Hub)
    let parsedReq;
    try {
      parsedReq = parseVercelDeployRequest(rawArguments);
    } catch (err) {
      const code = err instanceof DeployBrokerError ? err.code : "invalid_request";
      return {
        isError: true,
        payload: {
          ok: false,
          error: code,
          message: err instanceof Error ? err.message : "Invalid deploy_vercel request",
        },
      };
    }

    // Stage 3: Authoritative dual-source OpenCode V2 caller identity & anti-replay verification
    const fetchOpenCodeJson = opts.opencodeFetchJson ?? defaultOpenCodeJsonGetter(session, workspaceRoot);
    const metaSessionId = requestMeta
      ? (requestMeta["ai.opencode/sessionID"]
        ?? requestMeta.sessionID
        ?? requestMeta.sessionId
        ?? requestMeta.session_id)
      : undefined;
    const verified = await verifyV2DeployToolCaller({
      boundSessionId: session.sessionId,
      workspaceRoot,
      expectedServerVersion: session.serverVersion,
      expectedServerPid: session.serverPid,
      mcpServerName: serverName,
      mcpToolName: DEPLOY_BROKER_VERCEL_TOOL_NAME,
      requestArguments: rawArguments as Record<string, unknown> & { call_nonce: string },
      metaSessionId,
      getActiveTurn: () => activeTurn,
      observer,
      replayGuard,
      fetchJson: fetchOpenCodeJson,
      sseMatchGraceMs: opts.sseMatchGraceMs,
      platform: opts.platform,
    });
    if (!verified.ok) {
      opts.warn?.(`[deploy-broker] caller rejected code=${verified.code}`);
      return {
        isError: true,
        payload: {
          ok: false,
          error: verified.code,
          message: verified.detail,
        },
      };
    }

    // Stage 4: Real-time Hub X25519 secret lease (zero cache, zero disk, zero process.env)
    const nodeId = opts.getNodeId().trim();
    const networkId = opts.getNetworkId().trim();
    const leased = await leaseBrokerSecretsFromHub({
      hubUrl: opts.hubUrl,
      hubToken: opts.hubToken,
      networkId,
      nodeId,
      bootId: opts.getBootId?.(),
      fetchImpl: opts.hubFetch,
    });
    if (!leased.ok) {
      opts.warn?.(`[deploy-broker] hub lease denied error=${leased.error}`);
      return {
        isError: true,
        payload: {
          ok: false,
          error: leased.error,
          message: leased.detail,
        },
      };
    }

    // Stage 5: Sandboxed least-privilege execution + multi-encoding zero-plaintext scrubbing
    const leasedValues = Object.values(leased.secrets);
    try {
      const outcome = await executeVercelDeploy({
        request: parsedReq,
        workspaceRoot,
        leasedSecrets: leased.secrets,
        configuredBin: opts.vercelBinary,
        searchPath: opts.searchPath,
        timeoutMs: opts.deployTimeoutMs,
        trustedOuterEnv: opts.parentEnv ?? process.env,
      });
      const safePayload = scrubDeployBrokerValue(
        {
          ok: outcome.ok,
          target: parsedReq.target,
          project_dir: parsedReq.project_dir ?? ".",
          deployment_url: outcome.deployment_url,
          exit_code: outcome.exit_code,
          signal: outcome.signal,
          timed_out: outcome.timed_out,
          duration_ms: outcome.duration_ms,
          sanitized_output_tail: outcome.sanitized_output_tail,
          redaction_count: outcome.redaction_count,
          truncated: outcome.truncated,
          leased_versions: leased.items.map((item) => ({ key: item.envName, version: item.version })),
          verified_mode: verified.proof.mode,
        },
        { leasedSecretValues: leasedValues },
      );
      return { isError: !outcome.ok, payload: safePayload };
    } catch (err) {
      const code = err instanceof DeployBrokerError ? err.code : "deploy_execution_failed";
      const safeMsg = scrubDeployBrokerText(
        err instanceof Error ? err.message : "Deployment execution failed",
        { leasedSecretValues: leasedValues },
      ).text;
      return {
        isError: true,
        payload: {
          ok: false,
          error: code,
          message: safeMsg,
        },
      };
    } finally {
      // Drop references to plaintext secret strings immediately after child exit.
      for (const key of Object.keys(leased.secrets)) {
        delete leased.secrets[key];
      }
    }
  };

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    const supplied = Buffer.from(req.headers.authorization ?? "", "utf8");
    if (supplied.length !== authBuf.length || !timingSafeEqual(supplied, authBuf)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET" || req.method === "DELETE") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBoundedBody(req, MAX_MCP_BODY_BYTES);
    } catch (err: any) {
      res.writeHead(err?.statusCode === 413 ? 413 : 400).end();
      return;
    }

    let rpc: any;
    try {
      rpc = JSON.parse(rawBody);
    } catch {
      writeJsonRpc(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    if (!rpc || typeof rpc !== "object" || Array.isArray(rpc) || typeof rpc.method !== "string") {
      writeJsonRpc(res, 400, {
        jsonrpc: "2.0",
        id: rpc?.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      });
      return;
    }

    const id = rpc.id;
    const isNotification = id === undefined;

    if (rpc.method === "notifications/initialized" || rpc.method.startsWith("notifications/")) {
      res.writeHead(202).end();
      return;
    }

    if (rpc.method === "initialize") {
      const protocolVersion = typeof rpc.params?.protocolVersion === "string"
        ? rpc.params.protocolVersion
        : "2025-03-26";
      writeJsonRpc(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: serverName, version: "1.0.0" },
        },
      });
      return;
    }

    if (rpc.method === "ping") {
      writeJsonRpc(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (rpc.method === "tools/list") {
      writeJsonRpc(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: DEPLOY_BROKER_VERCEL_TOOL_NAME,
              description:
                "Deploy a project inside this node's workspace to Vercel using a node-authorized Hub Vault secret lease. Credentials are injected strictly into the short-lived vercel subprocess environment and never exposed.",
              inputSchema: DEPLOY_VERCEL_TOOL_INPUT_SCHEMA,
            },
          ],
        },
      });
      return;
    }

    if (rpc.method === "tools/call") {
      const params = rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
        ? (rpc.params as Record<string, unknown>)
        : null;
      const toolName = typeof params?.name === "string" ? params.name : "";
      if (toolName !== DEPLOY_BROKER_VERCEL_TOOL_NAME) {
        writeJsonRpc(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: "unknown_tool",
                  message: `Unsupported deploy broker tool: ${toolName}`,
                }),
              },
            ],
          },
        });
        return;
      }
      const rawArgs = params?.arguments;
      const meta = params?._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
        ? (params._meta as Record<string, unknown>)
        : undefined;
      const outcome = await handleDeployVercelCall(rawArgs, meta);
      if (isNotification) {
        res.writeHead(202).end();
        return;
      }
      writeJsonRpc(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          ...(outcome.isError ? { isError: true } : {}),
          content: [{ type: "text", text: JSON.stringify(outcome.payload) }],
        },
      });
      return;
    }

    if (isNotification) {
      res.writeHead(202).end();
      return;
    }
    writeJsonRpc(res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${rpc.method}` },
    });
  };

  const server: Server = createServer((req, res) => {
    void handleHttpRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      listening = true;
      resolveListen();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Shared V2 deploy broker MCP server did not bind a TCP port");
  }
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const registration: SharedV2DeployBrokerMcpRegistration = {
    serverName,
    url,
    authorization,
  };

  return {
    serverName,
    url,
    authorization,
    registration,
    turnHook,
    attachSession(session: AttachedSharedV2Session) {
      attached = { ...session };
      observer = createV2ToolIdentityObserver(session.sessionId);
      activeTurn = null;
      sseConnected = false;
    },
    detachSession() {
      attached = null;
      observer = null;
      activeTurn = null;
      sseConnected = false;
      currentSnapshot = { capable: false, unsupported_reason: "session_not_bound" };
    },
    snapshot() {
      return { ...currentSnapshot };
    },
    runSelfCheck,
    reconcileReadiness,
    async close() {
      closed = true;
      listening = false;
      attached = null;
      observer = null;
      activeTurn = null;
      sseConnected = false;
      notifySseReady();
      currentSnapshot = { capable: false, unsupported_reason: "deploy_broker_server_stopped" };
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      });
    },
  };
}
