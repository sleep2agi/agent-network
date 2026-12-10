// #6074 (#6072 PR2) — Node / Daemon SSE doorbell dispatcher for OpenCode V2
// native Provider operations.
//
// Flow:
//   1. Hub pushes metadata-only SSE event `{ type: "opencode_v2_provider_request", request_id }`.
//   2. This dispatcher pulls the one-shot decrypted request payload via authenticated
//      `GET /api/node/opencode-v2-provider-requests/:requestId` (never logs secrets).
//   3. Locates the already-running local OpenCode V2 loopback endpoint via
//      `readOpenCodeV2CatalogEndpoint` (self node workdir or Daemon-owned child dir).
//   4. Executes the op through `executeOpenCodeV2ProviderOp` (strict loopback + redaction).
//   5. Posts redacted result/error to `POST /api/node/opencode-v2-provider-requests/:requestId/ack`.
//   6. On mutating ops returning a fresh `catalog` for this node, triggers `onCatalogRefreshed`
//      so `config_snapshot.opencode_catalog` updates on Hub immediately.

import { findOwnedOpenCodeNodeDir } from "./opencode-catalog-dispatch";
import { readOpenCodeV2CatalogEndpoint, type OpenCodeV2CatalogEndpoint } from "./opencode-v2-catalog-endpoint";
import {
  executeOpenCodeV2ProviderOp,
  toOpenCodeV2ProviderErrorPayload,
  type OpenCodeV2ProviderCallOptions,
} from "./opencode-v2-provider-client";
import {
  sanitizeOpenCodeV2ProviderText,
  type OpenCodeV2ProviderCatalogSnapshot,
  type OpenCodeV2ProviderOp,
  type OpenCodeV2ProviderRequest,
} from "../shared/opencode-v2-provider-contract";

const MUTATING_CATALOG_OPS = new Set<OpenCodeV2ProviderOp>([
  "connect_key",
  "oauth_complete",
  "activate_credential",
  "delete_credential",
]);

const inFlightRequestIds = new Set<string>();

export interface OpenCodeV2ProviderDispatchDeps {
  hubUrl: string;
  authToken: string;
  selfNodeId: string;
  selfAlias: string;
  isHostSupervisor: boolean;
  nodeWorkDir: string;
  cwd: string;
  networkId?: string;
  opTimeoutMs?: number;
  hubTimeoutMs?: number;
  log: (message: string) => void;
  warn: (message: string) => void;
  onCatalogRefreshed?: (catalog: OpenCodeV2ProviderCatalogSnapshot) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  resolveEndpoint?: (targetNodeId: string, targetAlias: string) => OpenCodeV2CatalogEndpoint | null;
  executeOp?: typeof executeOpenCodeV2ProviderOp;
}

function collectRequestSecrets(req: OpenCodeV2ProviderRequest | undefined): string[] {
  if (!req) return [];
  const out: string[] = [];
  if (req.op === "connect_key" && typeof req.key === "string" && req.key) {
    out.push(req.key, req.key.trim());
  }
  if (req.op === "oauth_complete") {
    if (typeof req.code === "string" && req.code) out.push(req.code, req.code.trim());
    if (typeof req.callbackURL === "string" && req.callbackURL) out.push(req.callbackURL, req.callbackURL.trim());
  }
  if ("answer" in req && req.answer && typeof req.answer === "object") {
    for (const [k, v] of Object.entries(req.answer)) {
      if (typeof v === "string" && v.length >= 4 && /(key|secret|token|pass|pwd|auth)/i.test(k)) {
        out.push(v);
      }
    }
  }
  return out;
}

function defaultResolveEndpoint(
  deps: OpenCodeV2ProviderDispatchDeps,
  targetNodeId: string,
  targetAlias: string,
): OpenCodeV2CatalogEndpoint | null {
  if (targetNodeId && targetNodeId === deps.selfNodeId) {
    return readOpenCodeV2CatalogEndpoint(deps.nodeWorkDir) ?? readOpenCodeV2CatalogEndpoint(deps.cwd);
  }
  if (deps.isHostSupervisor && targetNodeId && targetAlias) {
    const childDir = findOwnedOpenCodeNodeDir(deps.cwd, targetAlias, targetNodeId);
    if (childDir) return readOpenCodeV2CatalogEndpoint(childDir);
  }
  return null;
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; body: any }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

export async function handleOpenCodeV2ProviderDoorbell(
  event: { request_id?: string },
  deps: OpenCodeV2ProviderDispatchDeps,
): Promise<void> {
  const requestId = typeof event.request_id === "string" ? event.request_id.trim() : "";
  if (!requestId || !deps.authToken || !deps.hubUrl) return;
  if (inFlightRequestIds.has(requestId)) return;
  inFlightRequestIds.add(requestId);

  const fetchImpl = deps.fetchImpl ?? fetch;
  const hubBase = deps.hubUrl.replace(/\/+$/, "");
  const hubTimeoutMs = deps.hubTimeoutMs ?? 10_000;
  const opTimeoutMs = deps.opTimeoutMs ?? 20_000;
  const authHeaders = {
    Authorization: `Bearer ${deps.authToken}`,
    "Content-Type": "application/json",
  };

  const postAck = async (payload: Record<string, unknown>) => {
    try {
      await fetchJsonWithTimeout(
        fetchImpl,
        `${hubBase}/api/node/opencode-v2-provider-requests/${encodeURIComponent(requestId)}/ack`,
        { method: "POST", headers: authHeaders, body: JSON.stringify(payload) },
        hubTimeoutMs,
      );
    } catch (e) {
      deps.warn(`[opencode-v2-provider] ack failed (${requestId}): ${sanitizeOpenCodeV2ProviderText(e instanceof Error ? e.message : String(e))}`);
    }
  };

  try {
    const pull = await fetchJsonWithTimeout(
      fetchImpl,
      `${hubBase}/api/node/opencode-v2-provider-requests/${encodeURIComponent(requestId)}`,
      { method: "GET", headers: { Authorization: `Bearer ${deps.authToken}` } },
      hubTimeoutMs,
    );
    if (pull.status !== 200 || !pull.body?.ok || !pull.body.payload) {
      deps.warn(`[opencode-v2-provider] pull refused (${requestId}): HTTP ${pull.status} ${sanitizeOpenCodeV2ProviderText(pull.body?.error ?? "unknown")}`);
      return;
    }

    const targetNodeId = String(pull.body.target_node_id ?? "");
    const targetAlias = String(pull.body.target_alias ?? "");
    const networkId = String(pull.body.network_id ?? deps.networkId ?? "local");
    const payload = pull.body.payload as OpenCodeV2ProviderRequest;
    const knownSecrets = collectRequestSecrets(payload);

    const resolveEp = deps.resolveEndpoint
      ? () => deps.resolveEndpoint!(targetNodeId, targetAlias)
      : () => defaultResolveEndpoint(deps, targetNodeId, targetAlias);
    const endpoint = resolveEp();
    if (!endpoint) {
      await postAck({
        ok: false,
        error: {
          code: "unavailable",
          message: "OpenCode V2 loopback endpoint is not running on this node",
        },
      });
      return;
    }

    const runOp = deps.executeOp ?? executeOpenCodeV2ProviderOp;
    const callOpts: OpenCodeV2ProviderCallOptions = { timeoutMs: opTimeoutMs };
    try {
      const response = await runOp(
        {
          url: endpoint.url,
          authorization: endpoint.authorization,
          directory: endpoint.directory,
          scope: {
            networkId,
            daemonId: deps.selfNodeId || "n_self",
            directory: endpoint.directory,
          },
        },
        payload,
        callOpts,
      );
      await postAck({ ok: true, data: response.data });
      deps.log(`[opencode-v2-provider] ${payload.op} (${requestId}) succeeded`);

      if (
        MUTATING_CATALOG_OPS.has(payload.op)
        && targetNodeId === deps.selfNodeId
        && response.data
        && typeof response.data === "object"
        && "catalog" in response.data
        && response.data.catalog
      ) {
        try {
          await deps.onCatalogRefreshed?.(response.data.catalog as OpenCodeV2ProviderCatalogSnapshot);
        } catch (e) {
          deps.warn(`[opencode-v2-provider] catalog refresh heartbeat failed: ${sanitizeOpenCodeV2ProviderText(e instanceof Error ? e.message : String(e))}`);
        }
      }
    } catch (err) {
      const safeErr = toOpenCodeV2ProviderErrorPayload(err, knownSecrets);
      await postAck({ ok: false, error: safeErr });
      deps.warn(`[opencode-v2-provider] ${payload.op} (${requestId}) failed: ${safeErr.code}`);
    }
  } catch (err) {
    deps.warn(`[opencode-v2-provider] pull failed (${requestId}): ${sanitizeOpenCodeV2ProviderText(err instanceof Error ? err.message : String(err))}`);
  } finally {
    inFlightRequestIds.delete(requestId);
  }
}
