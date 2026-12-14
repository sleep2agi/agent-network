// #6074 (#6072 PR2) & #6082 (#6072 PR3b) — Node / Daemon SSE doorbell dispatcher
// for OpenCode V2 native Provider & custom/Hub Provider operations.
//
// Flow:
//   1. Hub pushes metadata-only SSE event `{ type: "opencode_v2_provider_request", request_id }`.
//   2. This dispatcher pulls the one-shot decrypted request payload via authenticated
//      `GET /api/node/opencode-v2-provider-requests/:requestId` (never logs secrets).
//   3. For custom/Hub Provider ops (`list_custom_providers`, `upsert_custom_provider`,
//      `delete_custom_provider`, `apply_hub_provider`): resolves the target node's safe
//      managed work directory (no running loopback server required) and executes atomic
//      0600 `opencode.json` / `.env` operations via `opencode-v2-custom-provider.ts`.
//   4. For native loopback ops: locates the already-running local OpenCode V2 loopback
//      endpoint via `readOpenCodeV2CatalogEndpoint` and executes through
//      `executeOpenCodeV2ProviderOp`.
//   5. Posts redacted result/error to `POST /api/node/opencode-v2-provider-requests/:requestId/ack`.
//   6. On mutating native ops returning a fresh `catalog` for this node, triggers
//      `onCatalogRefreshed` so `config_snapshot.opencode_catalog` updates on Hub immediately.

import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { findOwnedOpenCodeNodeDir } from "./opencode-catalog-dispatch";
import { readOpenCodeV2CatalogEndpoint, type OpenCodeV2CatalogEndpoint } from "./opencode-v2-catalog-endpoint";
import {
  OpenCodeV2CustomProviderError,
  deleteCustomProvider,
  listCustomProviders,
  mapHubProviderToOpenCodeV2Custom,
  upsertCustomProvider,
  type OpenCodeV2CustomProviderErrorCode,
} from "./opencode-v2-custom-provider";
import {
  ClaudeHubProviderError,
  applyClaudeHubProvider,
  isClaudeAgentSdkRuntime,
  readClaudeHubProviderState,
  readClaudeNodeRuntime,
  removeClaudeHubProvider,
  toClaudeHubProviderCustomSummary,
  type AtomicFileWriter,
  type ClaudeHubProviderErrorCode,
  type ClaudeHubProviderSummary,
} from "./claude-hub-provider";
import {
  CODEX_APP_SERVER_RUNTIME,
  CODEX_SDK_RUNTIME,
  CodexHubProviderError,
  applyCodexHubProvider,
  normalizeCodexRuntime,
  readCodexHubProviderState,
  readCodexModelSource,
  readCodexNodeRuntime,
  removeCodexHubProvider,
  toCodexHubProviderCustomSummary,
  type CodexHubProviderApplyHint,
  type CodexHubProviderErrorCode,
  type CodexHubProviderSummary,
  type CodexNodeRuntime,
} from "./codex-hub-provider";
import type { CodexProviderReloadOutcome } from "./codex-provider-reload";
import {
  executeOpenCodeV2ProviderOp,
  toOpenCodeV2ProviderErrorPayload,
  type OpenCodeV2ProviderCallOptions,
} from "./opencode-v2-provider-client";
import {
  isOpenCodeV2CustomProviderOp,
  sanitizeOpenCodeV2ProviderText,
  type OpenCodeV2CustomProviderRequest,
  type OpenCodeV2ProviderCatalogSnapshot,
  type OpenCodeV2ProviderErrorCode,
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
  /** Optional normalized/raw runtime of the current process (e.g. `"claude"` / `"claude-agent-sdk"`). */
  selfRuntime?: string;
  isHostSupervisor: boolean;
  nodeWorkDir: string;
  cwd: string;
  networkId?: string;
  opTimeoutMs?: number;
  hubTimeoutMs?: number;
  log: (message: string) => void;
  warn: (message: string) => void;
  onCatalogRefreshed?: (catalog: OpenCodeV2ProviderCatalogSnapshot) => Promise<void> | void;
  /**
   * Optional live `process.env` of the current node process. Only passed to
   * `applyClaudeHubProvider` / `removeClaudeHubProvider` and
   * `applyCodexHubProvider` / `removeCodexHubProvider` when targeting self-node
   * (NEVER mutated on a `host_supervisor` daemon acting on a child node).
   */
  liveEnv?: NodeJS.ProcessEnv;
  /** Invoked on self-node after `claude-agent-sdk` Hub Provider apply/delete succeeds. */
  onClaudeHubProviderChanged?: (state: ClaudeHubProviderSummary | null) => Promise<void> | void;
  /**
   * #6198 — Invoked on self-node after Codex Hub Provider disk commit succeeds, BEFORE ACK,
   * so embedded `codex app-server` can reload gracefully (or queue `pending_idle`) without
   * killing `agent-node`, and return `{ reloadState, generation, activeSource }` in the ACK.
   */
  onCodexHubProviderReload?: (
    state: CodexHubProviderSummary | null,
    meta: {
      op: "apply_hub_provider" | "delete_custom_provider";
      requestId: string;
      runtime: CodexNodeRuntime;
      apply: CodexHubProviderApplyHint;
      codexHome?: string;
      restoredDefaultOpenAiLogin?: boolean;
      restoredModel?: string;
    },
  ) => Promise<CodexProviderReloadOutcome> | CodexProviderReloadOutcome;
  /** Invoked on self-node after Codex (`codex-app-server` / `codex-sdk`) Hub Provider apply/delete succeeds. */
  onCodexHubProviderChanged?: (
    state: CodexHubProviderSummary | null,
    meta: {
      op: "apply_hub_provider" | "delete_custom_provider";
      requestId: string;
      runtime: CodexNodeRuntime;
      apply: CodexHubProviderApplyHint;
      codexHome?: string;
    },
  ) => Promise<void> | void;
  /** Optional atomic file writer hook (primarily for rollback tests). */
  writeFileAtomic?: AtomicFileWriter;
  fetchImpl?: typeof fetch;
  resolveEndpoint?: (targetNodeId: string, targetAlias: string) => OpenCodeV2CatalogEndpoint | null;
  resolveWorkDir?: (targetNodeId: string, targetAlias: string) => string | null;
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
  if (req.op === "upsert_custom_provider") {
    if (typeof req.apiKey === "string" && req.apiKey) {
      out.push(req.apiKey, req.apiKey.trim());
    }
    if (req.headers && typeof req.headers === "object") {
      for (const v of Object.values(req.headers)) {
        if (typeof v === "string" && v.length >= 4) out.push(v, v.trim());
      }
    }
  }
  if (req.op === "apply_hub_provider" && typeof req.apiKey === "string" && req.apiKey) {
    out.push(req.apiKey, req.apiKey.trim());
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

function isSafeExistingWorkDir(candidate: unknown): string | null {
  if (typeof candidate !== "string" || !candidate.trim() || /[\u0000-\u001F\u007F]/.test(candidate)) {
    return null;
  }
  const normalized = resolve(candidate);
  if (normalized !== candidate && !candidate.endsWith("/") && !candidate.endsWith("\\")) {
    return null;
  }
  try {
    const st = lstatSync(normalized);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return normalized;
  } catch {
    return null;
  }
}

function defaultResolveWorkDir(
  deps: OpenCodeV2ProviderDispatchDeps,
  targetNodeId: string,
  targetAlias: string,
): string | null {
  if (targetNodeId && targetNodeId === deps.selfNodeId) {
    return isSafeExistingWorkDir(deps.nodeWorkDir) ?? isSafeExistingWorkDir(deps.cwd);
  }
  if (deps.isHostSupervisor && targetNodeId && targetAlias) {
    const childDir = findOwnedOpenCodeNodeDir(deps.cwd, targetAlias, targetNodeId);
    if (childDir) return isSafeExistingWorkDir(childDir);
  }
  return null;
}

function mapCustomErrorCode(code: OpenCodeV2CustomProviderErrorCode): OpenCodeV2ProviderErrorCode {
  switch (code) {
    case "not_found":
      return "not_found";
    case "invalid_workdir":
      return "invalid_target";
    case "unsafe_file":
    case "invalid_config_json":
      return "conflict";
    default:
      return "invalid_params";
  }
}

function mapClaudeErrorCode(code: ClaudeHubProviderErrorCode): OpenCodeV2ProviderErrorCode {
  switch (code) {
    case "not_found":
      return "not_found";
    case "invalid_node_dir":
      return "invalid_target";
    case "unsafe_file":
    case "invalid_config_json":
    case "invalid_secrets_env":
    case "vault_secret_missing":
    case "hub_provider_disabled":
      return "conflict";
    case "write_failed":
      return "unavailable";
    default:
      return "invalid_params";
  }
}

function mapCodexErrorCode(code: CodexHubProviderErrorCode): OpenCodeV2ProviderErrorCode {
  switch (code) {
    case "not_found":
      return "not_found";
    case "invalid_node_dir":
      return "invalid_target";
    case "unsafe_codex_home":
    case "unsafe_file":
    case "invalid_config_json":
    case "invalid_config_toml":
    case "invalid_secrets_env":
    case "vault_secret_missing":
    case "hub_provider_disabled":
      return "conflict";
    case "write_failed":
      return "unavailable";
    default:
      return "invalid_params";
  }
}

function resolveCodexDispatchRuntime(
  configRuntime: string | null,
  selfRuntime?: string,
): CodexNodeRuntime | null {
  if (
    typeof configRuntime === "string"
    && configRuntime.trim().toLowerCase() === "codex"
    && normalizeCodexRuntime(selfRuntime) === CODEX_SDK_RUNTIME
  ) {
    return CODEX_SDK_RUNTIME;
  }
  for (const candidate of [configRuntime, selfRuntime]) {
    const normalized = normalizeCodexRuntime(candidate);
    if (normalized) return normalized;
    if (typeof candidate === "string") {
      const lower = candidate.trim().toLowerCase();
      if (lower === "codex-tui" || lower === "codex-appserver") {
        return CODEX_APP_SERVER_RUNTIME;
      }
    }
  }
  return null;
}

function toCustomProviderErrorPayload(
  err: unknown,
  knownSecrets: readonly string[],
): { code: OpenCodeV2ProviderErrorCode; message: string } {
  if (err instanceof OpenCodeV2CustomProviderError) {
    const code = mapCustomErrorCode(err.code);
    return {
      code,
      message: sanitizeOpenCodeV2ProviderText(err.message, { maxChars: 240, knownSecrets }) || code,
    };
  }
  if (err instanceof ClaudeHubProviderError) {
    const code = mapClaudeErrorCode(err.code);
    return {
      code,
      message: sanitizeOpenCodeV2ProviderText(err.message, { maxChars: 240, knownSecrets }) || code,
    };
  }
  if (err instanceof CodexHubProviderError) {
    const code = mapCodexErrorCode(err.code);
    return {
      code,
      message: sanitizeOpenCodeV2ProviderText(err.message, { maxChars: 240, knownSecrets }) || code,
    };
  }
  return toOpenCodeV2ProviderErrorPayload(err, knownSecrets);
}

const HUB_COMPAT_APPLY_HINT = {
  strategy: "controlled_restart",
  requiresRestart: true,
  reason: "opencode_inline_config_and_env_loaded_at_start",
  refreshAction: "refresh_catalog_after_restart",
} as const;

const CODEX_CONTROLLED_RESTART_HINT: CodexHubProviderApplyHint = {
  strategy: "controlled_restart",
  requiresRestart: true,
  reason: "codex_config_toml_loaded_at_start",
};

function executeClaudeCustomProviderRequest(
  workDir: string,
  payload: OpenCodeV2CustomProviderRequest,
  opts: {
    liveEnv?: NodeJS.ProcessEnv;
    log: (message: string) => void;
    writeFileAtomic?: AtomicFileWriter;
  },
): {
  data: Record<string, unknown>;
  notifyChanged: boolean;
  nextState?: ClaudeHubProviderSummary | null;
} {
  switch (payload.op) {
    case "list_custom_providers": {
      const state = readClaudeHubProviderState(workDir, {
        ...(opts.liveEnv ? { runtimeEnv: opts.liveEnv } : {}),
      });
      return {
        data: {
          providers: state ? [toClaudeHubProviderCustomSummary(state)] : [],
          runtime: "claude-agent-sdk",
          ...(state ? { claudeProvider: state } : {}),
        },
        notifyChanged: false,
      };
    }
    case "apply_hub_provider": {
      const rawHub = payload.hubProvider as unknown as Record<string, unknown>;
      const secretKeyRef =
        typeof rawHub.secretKeyRef === "string" && rawHub.secretKeyRef.trim()
          ? rawHub.secretKeyRef.trim()
          : undefined;
      const revision =
        typeof rawHub.revision === "number" && Number.isSafeInteger(rawHub.revision) && rawHub.revision >= 0
          ? rawHub.revision
          : undefined;
      const hasDirectApiKey = typeof payload.apiKey === "string" && payload.apiKey.length > 0;
      const passApiKey = hasDirectApiKey || !secretKeyRef;
      const res = applyClaudeHubProvider(
        workDir,
        {
          id: payload.hubProvider.id,
          label: payload.hubProvider.label,
          protocol: payload.hubProvider.protocol,
          baseUrl: payload.hubProvider.baseUrl,
          models: payload.hubProvider.models,
          ...(secretKeyRef ? { secretKeyRef } : {}),
          ...(revision !== undefined ? { revision } : {}),
        },
        {
          ...(passApiKey ? { apiKey: payload.apiKey } : {}),
          ...(opts.liveEnv ? { liveEnv: opts.liveEnv, runtimeEnv: opts.liveEnv } : {}),
          log: opts.log,
          ...(opts.writeFileAtomic ? { writeFileAtomic: opts.writeFileAtomic } : {}),
        },
      );
      return {
        data: {
          hubProviderId: payload.hubProviderId,
          provider: toClaudeHubProviderCustomSummary(res.provider),
          created: res.created,
          ...(res.envWritten ? { envWritten: res.envWritten } : {}),
          apply: HUB_COMPAT_APPLY_HINT,
          runtime: "claude-agent-sdk",
          claudeProvider: res.provider,
          runtimeApply: res.apply,
          rotated: res.rotated,
          hotApplied: res.hotApplied,
        },
        notifyChanged: true,
        nextState: res.provider,
      };
    }
    case "delete_custom_provider": {
      const res = removeClaudeHubProvider(workDir, {
        expectedProviderId: payload.providerID,
        removeOrphanedSecretEnv: true,
        ...(opts.liveEnv ? { liveEnv: opts.liveEnv } : {}),
        log: opts.log,
        ...(opts.writeFileAtomic ? { writeFileAtomic: opts.writeFileAtomic } : {}),
      });
      return {
        data: {
          providerID: res.id,
          deleted: true,
          removedEnvNames: res.removedEnvNames,
          apply: HUB_COMPAT_APPLY_HINT,
          runtime: "claude-agent-sdk",
          hotApplied: res.hotApplied,
        },
        notifyChanged: true,
        nextState: null,
      };
    }
    case "upsert_custom_provider": {
      throw new ClaudeHubProviderError(
        "unsupported_protocol_for_runtime",
        "claude-agent-sdk nodes only support apply_hub_provider with protocol=anthropic-messages",
      );
    }
  }
}

function executeCodexCustomProviderRequest(
  workDir: string,
  runtime: CodexNodeRuntime,
  payload: OpenCodeV2CustomProviderRequest,
  opts: {
    liveEnv?: NodeJS.ProcessEnv;
    log: (message: string) => void;
    writeFileAtomic?: AtomicFileWriter;
  },
): {
  data: Record<string, unknown>;
  notifyChanged: boolean;
  nextState?: CodexHubProviderSummary | null;
  applyHint?: CodexHubProviderApplyHint;
  codexHome?: string;
  restoredDefaultOpenAiLogin?: boolean;
  restoredModel?: string;
} {
  switch (payload.op) {
    case "list_custom_providers": {
      const state = readCodexHubProviderState(workDir, {
        ...(opts.liveEnv ? { runtimeEnv: opts.liveEnv } : {}),
      });
      const activeSource = readCodexModelSource(workDir, {
        ...(opts.liveEnv ? { runtimeEnv: opts.liveEnv } : {}),
      });
      return {
        data: {
          providers: state ? [toCodexHubProviderCustomSummary(state)] : [],
          runtime,
          activeSource,
          ...(state ? { codexProvider: state } : {}),
        },
        notifyChanged: false,
      };
    }
    case "apply_hub_provider": {
      const rawPayload = payload as unknown as Record<string, unknown>;
      const rawHub = payload.hubProvider as unknown as Record<string, unknown>;
      const secretKeyRef =
        typeof rawHub.secretKeyRef === "string" && rawHub.secretKeyRef.trim()
          ? rawHub.secretKeyRef.trim()
          : undefined;
      const revision =
        typeof rawHub.revision === "number" && Number.isSafeInteger(rawHub.revision) && rawHub.revision >= 0
          ? rawHub.revision
          : undefined;
      const rawSelectedModel = rawPayload.selectedModel ?? rawPayload.model ?? rawHub.selectedModel;
      const selectedModel =
        typeof rawSelectedModel === "string" && rawSelectedModel.trim()
          ? rawSelectedModel.trim()
          : undefined;
      const hasDirectApiKey = typeof payload.apiKey === "string" && payload.apiKey.length > 0;
      const passApiKey = hasDirectApiKey || !secretKeyRef;
      const res = applyCodexHubProvider(
        workDir,
        {
          id: payload.hubProvider.id,
          label: payload.hubProvider.label,
          protocol: payload.hubProvider.protocol,
          baseUrl: payload.hubProvider.baseUrl,
          models: payload.hubProvider.models,
          ...(secretKeyRef ? { secretKeyRef } : {}),
          ...(revision !== undefined ? { revision } : {}),
        },
        {
          ...(selectedModel ? { selectedModel } : {}),
          ...(passApiKey ? { apiKey: payload.apiKey } : {}),
          ...(opts.liveEnv ? { liveEnv: opts.liveEnv, runtimeEnv: opts.liveEnv } : {}),
          log: opts.log,
          ...(opts.writeFileAtomic ? { writeFileAtomic: opts.writeFileAtomic } : {}),
        },
      );
      return {
        data: {
          hubProviderId: payload.hubProviderId,
          provider: toCodexHubProviderCustomSummary(res.provider),
          created: res.created,
          ...(res.envWritten ? { envWritten: res.envWritten } : {}),
          apply: HUB_COMPAT_APPLY_HINT,
          runtime,
          codexProvider: res.provider,
          runtimeApply: res.apply,
          rotated: res.rotated,
        },
        notifyChanged: true,
        nextState: res.provider,
        applyHint: res.apply,
        codexHome: res.codexHome,
      };
    }
    case "delete_custom_provider": {
      const rawPayload = payload as unknown as Record<string, unknown>;
      const rawRestoreModel = rawPayload.model ?? rawPayload.restoreModel;
      const restoreModel =
        typeof rawRestoreModel === "string" && rawRestoreModel.trim()
          ? rawRestoreModel.trim()
          : undefined;
      const res = removeCodexHubProvider(workDir, {
        expectedProviderId: payload.providerID,
        ...(restoreModel ? { restoreModel } : {}),
        removeOrphanedSecretEnv: true,
        ...(opts.liveEnv ? { liveEnv: opts.liveEnv } : {}),
        log: opts.log,
        ...(opts.writeFileAtomic ? { writeFileAtomic: opts.writeFileAtomic } : {}),
      });
      return {
        data: {
          providerID: res.id,
          deleted: true,
          removedEnvNames: res.removedEnvNames,
          apply: HUB_COMPAT_APPLY_HINT,
          runtime,
          runtimeApply: CODEX_CONTROLLED_RESTART_HINT,
          restoredDefaultOpenAiLogin: res.restoredDefaultOpenAiLogin,
          ...(res.restoredModel ? { restoredModel: res.restoredModel } : {}),
        },
        notifyChanged: true,
        nextState: null,
        applyHint: CODEX_CONTROLLED_RESTART_HINT,
        restoredDefaultOpenAiLogin: res.restoredDefaultOpenAiLogin,
        restoredModel: res.restoredModel,
      };
    }
    case "upsert_custom_provider": {
      throw new CodexHubProviderError(
        "unsupported_protocol_for_runtime",
        `${runtime} nodes only support apply_hub_provider with protocol=openai-responses or openai-chat-completions`,
      );
    }
  }
}

function executeCustomProviderRequest(
  workDir: string,
  payload: OpenCodeV2CustomProviderRequest,
): Record<string, unknown> {
  switch (payload.op) {
    case "list_custom_providers": {
      const providers = listCustomProviders(workDir);
      return { providers };
    }
    case "upsert_custom_provider": {
      const res = upsertCustomProvider(workDir, {
        id: payload.id,
        ...(payload.name !== undefined ? { name: payload.name } : {}),
        package: payload.package,
        settings: payload.settings,
        ...(payload.headers !== undefined ? { headers: payload.headers } : {}),
        ...(payload.models !== undefined ? { models: payload.models } : {}),
        ...(payload.env !== undefined ? { env: payload.env } : {}),
        ...(payload.apiKey !== undefined ? { apiKey: payload.apiKey } : {}),
        ...(payload.apiKeyEnvName !== undefined ? { apiKeyEnvName: payload.apiKeyEnvName } : {}),
      });
      return {
        provider: res.provider,
        created: res.created,
        ...(res.envWritten ? { envWritten: res.envWritten } : {}),
        apply: res.apply,
      };
    }
    case "delete_custom_provider": {
      const res = deleteCustomProvider(workDir, payload.providerID, { removeOrphanedEnv: true });
      return {
        providerID: res.id,
        deleted: res.deleted,
        removedEnvNames: res.removedEnvNames,
        apply: res.apply,
      };
    }
    case "apply_hub_provider": {
      const mapped = mapHubProviderToOpenCodeV2Custom(payload.hubProvider);
      const res = upsertCustomProvider(workDir, {
        ...mapped.input,
        apiKey: payload.apiKey,
      });
      return {
        hubProviderId: payload.hubProviderId,
        provider: res.provider,
        created: res.created,
        ...(res.envWritten ? { envWritten: res.envWritten } : {}),
        apply: res.apply,
      };
    }
  }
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

    // Custom & Hub Provider ops operate directly on the node's private 0600 workdir
    // and do NOT require a running OpenCode V2 loopback server.
    if (isOpenCodeV2CustomProviderOp(payload.op)) {
      const resolveDir = deps.resolveWorkDir
        ? () => deps.resolveWorkDir!(targetNodeId, targetAlias)
        : () => defaultResolveWorkDir(deps, targetNodeId, targetAlias);
      const rawWorkDir = resolveDir();
      const workDir = rawWorkDir ? isSafeExistingWorkDir(rawWorkDir) : null;
      if (!workDir) {
        await postAck({
          ok: false,
          error: {
            code: "unavailable",
            message: "Target node work directory is unavailable",
          },
        });
        return;
      }
      const isSelfTarget = Boolean(targetNodeId && targetNodeId === deps.selfNodeId);
      const configRuntime = readClaudeNodeRuntime(workDir) ?? readCodexNodeRuntime(workDir);
      const targetRuntime = configRuntime ?? (isSelfTarget ? (deps.selfRuntime ?? null) : null);
      const codexRuntime = isClaudeAgentSdkRuntime(targetRuntime)
        ? null
        : resolveCodexDispatchRuntime(configRuntime, isSelfTarget ? deps.selfRuntime : undefined);
      try {
        if (isClaudeAgentSdkRuntime(targetRuntime)) {
          const claudeRes = executeClaudeCustomProviderRequest(
            workDir,
            payload as OpenCodeV2CustomProviderRequest,
            {
              liveEnv: isSelfTarget ? deps.liveEnv : undefined,
              log: deps.log,
              writeFileAtomic: deps.writeFileAtomic,
            },
          );
          await postAck({ ok: true, data: claudeRes.data });
          deps.log(`[claude-hub-provider] ${payload.op} (${requestId}) succeeded`);
          if (claudeRes.notifyChanged && isSelfTarget && deps.onClaudeHubProviderChanged) {
            try {
              await deps.onClaudeHubProviderChanged(claudeRes.nextState ?? null);
            } catch (e) {
              deps.warn(`[claude-hub-provider] post-change hook failed: ${sanitizeOpenCodeV2ProviderText(e instanceof Error ? e.message : String(e), { knownSecrets })}`);
            }
          }
        } else if (codexRuntime) {
          const codexRes = executeCodexCustomProviderRequest(
            workDir,
            codexRuntime,
            payload as OpenCodeV2CustomProviderRequest,
            {
              liveEnv: isSelfTarget ? deps.liveEnv : undefined,
              log: deps.log,
              writeFileAtomic: deps.writeFileAtomic,
            },
          );
          let shouldRunPostAckChanged = true;
          if (codexRes.notifyChanged && isSelfTarget && deps.onCodexHubProviderReload) {
            try {
              const reloadOutcome = await deps.onCodexHubProviderReload(codexRes.nextState ?? null, {
                op: payload.op as "apply_hub_provider" | "delete_custom_provider",
                requestId,
                runtime: codexRuntime,
                apply: codexRes.applyHint ?? CODEX_CONTROLLED_RESTART_HINT,
                ...(codexRes.codexHome ? { codexHome: codexRes.codexHome } : {}),
                ...(codexRes.restoredDefaultOpenAiLogin ? { restoredDefaultOpenAiLogin: true } : {}),
                ...(codexRes.restoredModel ? { restoredModel: codexRes.restoredModel } : {}),
              });
              codexRes.data.reloadState = reloadOutcome.reloadState;
              codexRes.data.generation = reloadOutcome.generation;
              codexRes.data.activeSource = reloadOutcome.activeSource;
              if (reloadOutcome.restoredDefaultOpenAiLogin) {
                codexRes.data.restoredDefaultOpenAiLogin = true;
              }
              if (reloadOutcome.reloadState !== "restart_required") {
                codexRes.data.runtimeApply = {
                  strategy: "in_process_reload",
                  requiresRestart: false,
                  reason: reloadOutcome.reloadState === "reloaded"
                    ? "codex_app_server_reloaded"
                    : "codex_app_server_reload_pending_idle",
                };
                shouldRunPostAckChanged = false;
              }
            } catch (e) {
              deps.warn(`[codex-hub-provider] graceful reload hook failed: ${sanitizeOpenCodeV2ProviderText(e instanceof Error ? e.message : String(e), { knownSecrets })}`);
              codexRes.data.reloadState = "restart_required";
              codexRes.data.activeSource = readCodexModelSource(workDir, { runtimeEnv: deps.liveEnv });
            }
          } else if (codexRes.notifyChanged) {
            codexRes.data.reloadState = "restart_required";
            codexRes.data.activeSource = readCodexModelSource(workDir, {
              ...(isSelfTarget && deps.liveEnv ? { runtimeEnv: deps.liveEnv } : {}),
            });
          }
          await postAck({ ok: true, data: codexRes.data });
          deps.log(`[codex-hub-provider] ${payload.op} (${requestId}) succeeded`);
          if (shouldRunPostAckChanged && codexRes.notifyChanged && isSelfTarget && deps.onCodexHubProviderChanged) {
            try {
              await deps.onCodexHubProviderChanged(codexRes.nextState ?? null, {
                op: payload.op as "apply_hub_provider" | "delete_custom_provider",
                requestId,
                runtime: codexRuntime,
                apply: codexRes.applyHint ?? CODEX_CONTROLLED_RESTART_HINT,
                ...(codexRes.codexHome ? { codexHome: codexRes.codexHome } : {}),
              });
            } catch (e) {
              deps.warn(`[codex-hub-provider] post-change hook failed: ${sanitizeOpenCodeV2ProviderText(e instanceof Error ? e.message : String(e), { knownSecrets })}`);
            }
          }
        } else {
          const data = executeCustomProviderRequest(workDir, payload as OpenCodeV2CustomProviderRequest);
          await postAck({ ok: true, data });
          deps.log(`[opencode-v2-provider] ${payload.op} (${requestId}) succeeded`);
        }
      } catch (err) {
        const safeErr = toCustomProviderErrorPayload(err, knownSecrets);
        await postAck({ ok: false, error: safeErr });
        deps.warn(`[opencode-v2-provider] ${payload.op} (${requestId}) failed: ${safeErr.code}`);
      }
      return;
    }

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
