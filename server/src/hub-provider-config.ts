// #907 / #6098: real network-scoped catalog + connectivity probe + cross-runtime binding/sync ledger; not a Provider proxy.
import { guideBody, guideText, readGuideRequest } from './guided-setup';
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { db } from './db';
import { getUserNetworkRole } from './auth';
import { vaultUpsert, vaultGet, vaultListKeys, VaultError } from './vault';
import { checkDaemonRoute } from './provider-reachability.js';
import { requestProviderWrite } from './daemon-provider-snapshots';
import { hasSubscribers } from './push';
import {
  assertSecureTlsEnv,
  isForbiddenIp,
  isLoopbackHost,
  ProbeValidationError,
  rejectIfSecretLeaked,
  validateHubProviderProbeBaseUrl,
} from './probe-validate';
import {
  getHubProviderEndpointsMap,
  HUB_PROVIDER_PROTOCOLS,
  isCodexNodeHubProviderRuntime,
  isHubProviderProtocol,
  isValidHubProviderModelId,
  listHubProviderSupportedProtocols,
  recordHubProviderBinding,
  resolveHubProviderEndpointForRuntime,
  resolveNodeHubProviderRuntime,
  sanitizeHubProviderDiagnostic,
  type HubProviderBindingStatus,
  type HubProviderDriftState,
  type HubProviderEndpoints,
  type HubProviderProtocol,
  type HubProviderTargetKind,
  type HubProviderVerificationState,
  type ResolvedHubProviderEndpoint,
} from './hub-provider-ledger';
import {
  clampOpenCodeV2ProviderWaitMs,
  createOpenCodeV2ProviderRequest,
  readOpenCodeV2ProviderRequest,
  waitForOpenCodeV2ProviderResult,
  type OpenCodeV2ProviderHumanCaller,
} from './opencode-v2-provider-relay';
import { getPlanPublicBaseUrl, isPlanEnabled } from './plan-schema';
import { checkPlanStatusForNetwork, MANAGED_PLAN_PROVIDER_ID } from './plan-provider-bridge';

export {
  getHubProviderEndpointsMap,
  HUB_PROVIDER_PROTOCOLS,
  isHubProviderProtocol,
  isValidHubProviderModelId,
  listHubProviderSupportedProtocols,
  resolveHubProviderEndpointForRuntime,
  resolveHubProviderProtocolForRuntime,
  sanitizeHubProviderDiagnostic,
} from './hub-provider-ledger';
export type {
  HubProviderBindingStatus,
  HubProviderDriftState,
  HubProviderEndpoints,
  HubProviderProtocol,
  HubProviderTargetKind,
  HubProviderVerificationState,
  ResolvedHubProviderEndpoint,
} from './hub-provider-ledger';

type Human = {
  userId?: string | null;
  isNode: boolean;
  networkId: string | null;
  tokenId?: string | null;
  rawCredential?: string;
  isGlobalAdmin?: boolean;
};
type Protocol = HubProviderProtocol;
type Config = {
  id: string;
  label: string;
  enabled: boolean;
  protocol: Protocol;
  baseUrl: string;
  models: string[];
  endpoints?: HubProviderEndpoints;
};

const denied = <E extends ProviderWriteErrorCode>(error: E) => ({ ok: false as const, error });

/**
 * 2026-10-31 —— **写侧错误的 HTTP 状态必须是穷尽表**（外部复核：三元式默认分支
 * = 未映射与某个真实含义同值 ⇒ 口令字段；应改成 `Record<Code, number>`）。
 *
 * 这里的码集合来自本文件里所有 `denied('...')` 与 VaultError 的 code；
 * 测试会断言「映射键 == 码清单」，并且**码清单必须能在源码里逐个找到**（跨源，不是自说自话）。
 */
export const PROVIDER_WRITE_ERROR_CODES = [
  "user_token_required",
  "provider_owner_required",
  "provider_access_denied",
  "invalid_revision",
  "invalid_hub_provider",
  "invalid_provider_key",
  "invalid_provider_secret_reference",
  "provider_secret_reference_missing",
  "provider_key_required",
  "provider_key_missing",
  "hub_provider_not_found",
  "hub_provider_revision_conflict",
  "hub_provider_disabled",
  "hub_provider_save_failed",
  "invalid_hub_provider_binding",
  "runtime_protocol_not_supported",
  "hub_provider_binding_failed",
  "invalid_sync_targets",
  "vault_unavailable",
] as const;
export type ProviderWriteErrorCode = (typeof PROVIDER_WRITE_ERROR_CODES)[number];
export const PROVIDER_WRITE_STATUS: Record<ProviderWriteErrorCode, number> = {
  user_token_required: 401,
  provider_owner_required: 403,
  provider_access_denied: 403,
  invalid_revision: 400,
  invalid_hub_provider: 400,
  invalid_provider_key: 400,
  invalid_provider_secret_reference: 400,
  provider_secret_reference_missing: 400,
  provider_key_required: 400,
  provider_key_missing: 400,
  hub_provider_not_found: 404,
  hub_provider_revision_conflict: 409,
  hub_provider_disabled: 409,
  hub_provider_save_failed: 500,
  invalid_hub_provider_binding: 400,
  runtime_protocol_not_supported: 409,
  hub_provider_binding_failed: 500,
  invalid_sync_targets: 400,
  vault_unavailable: 503,
};

/**
 * 码 → HTTP 状态（穷尽表；兜底 500 而非 400，避免把服务端缺漏归因给客户端）。
 */
export function providerWriteStatus(code: ProviderWriteErrorCode): number {
  return PROVIDER_WRITE_STATUS[code] ?? 500;
}

const idValid = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);

function auth(h: Human, write: boolean, owner = false) {
  if (h.isNode || !h.userId || !h.networkId) return denied('user_token_required');
  if (h.isGlobalAdmin) return null;
  const role = getUserNetworkRole(h.userId, h.networkId);
  if (!role || (owner && role !== 'owner') || (write && !['owner', 'admin'].includes(role))) {
    return denied(owner ? 'provider_owner_required' : 'provider_access_denied');
  }
  return null;
}

function isValidSecondaryEndpointUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 2048 || /[\s\x00-\x1f\x7f]/.test(rawUrl)) {
    return false;
  }
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return false;
  if (u.port && u.port !== '443') return false;
  const host = stripBrackets(u.hostname);
  if (isBlockedPrivateHostname(host) || isIP(host) !== 0) return false;
  return true;
}

function normalizeValidatedEndpoints(
  primaryProtocol: Protocol,
  primaryBaseUrl: string,
  rawEndpoints: unknown,
): { ok: true; endpoints?: HubProviderEndpoints } | { ok: false } {
  if (rawEndpoints === undefined) return { ok: true, endpoints: undefined };
  if (!rawEndpoints || typeof rawEndpoints !== 'object' || Array.isArray(rawEndpoints)) return { ok: false };
  const record = rawEndpoints as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return { ok: true, endpoints: undefined };

  const secondary: HubProviderEndpoints = {};
  let hasSecondary = false;
  for (const key of keys) {
    if (!isHubProviderProtocol(key)) return { ok: false };
    const val = record[key];
    if (typeof val !== 'string' || !val || val.length > 2048 || /[\s\x00-\x1f\x7f]/.test(val)) return { ok: false };
    if (key === primaryProtocol) {
      if (val !== primaryBaseUrl) return { ok: false };
      continue;
    }
    if (!isValidSecondaryEndpointUrl(val)) return { ok: false };
    secondary[key] = val;
    hasSecondary = true;
  }

  if (!hasSecondary) return { ok: true, endpoints: undefined };
  // Canonical map always includes the primary endpoint alongside validated secondary endpoints.
  const normalized: HubProviderEndpoints = {};
  for (const proto of HUB_PROVIDER_PROTOCOLS) {
    if (proto === primaryProtocol) {
      normalized[proto] = primaryBaseUrl;
    } else if (secondary[proto]) {
      normalized[proto] = secondary[proto];
    }
  }
  return { ok: true, endpoints: normalized };
}

function endpointsEqual(a: HubProviderEndpoints | undefined, b: HubProviderEndpoints | undefined): boolean {
  for (const proto of HUB_PROVIDER_PROTOCOLS) {
    if ((a?.[proto] ?? undefined) !== (b?.[proto] ?? undefined)) return false;
  }
  return true;
}

function hasNewCrossOriginEndpoint(
  previous: Config,
  nextEndpoints: HubProviderEndpoints | undefined,
): boolean {
  if (!nextEndpoints) return false;
  const allowedOrigins = new Set<string>();
  const prevMap = getHubProviderEndpointsMap(previous);
  for (const proto of HUB_PROVIDER_PROTOCOLS) {
    const prevUrl = prevMap[proto];
    if (!prevUrl) continue;
    try {
      allowedOrigins.add(new URL(prevUrl).origin);
    } catch {}
  }
  for (const proto of HUB_PROVIDER_PROTOCOLS) {
    const nextUrl = nextEndpoints[proto];
    if (!nextUrl || nextUrl === prevMap[proto]) continue;
    try {
      if (!allowedOrigins.has(new URL(nextUrl).origin)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function validConfig(value: any): value is Config {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(k => !['id', 'label', 'enabled', 'protocol', 'baseUrl', 'models', 'endpoints', 'key', 'secretKeyRef'].includes(k))
    || !idValid(value.id) || typeof value.label !== 'string' || !value.label.trim() || value.label.length > 100
    || /[\x00-\x1f\x7f]/.test(value.label) || typeof value.enabled !== 'boolean'
    || !isHubProviderProtocol(value.protocol)
    || typeof value.baseUrl !== 'string' || value.baseUrl.length > 2048
    || !Array.isArray(value.models) || !value.models.length || value.models.length > 200
    || new Set(value.models).size !== value.models.length
    || value.models.some((m: unknown) => !isValidHubProviderModelId(m))) return false;
  try {
    const u = new URL(value.baseUrl);
    if (!(['https:', 'http:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash)) {
      return false;
    }
  } catch {
    return false;
  }
  return normalizeValidatedEndpoints(value.protocol, value.baseUrl, value.endpoints).ok;
}

type Row = {
  revision: number | string;
  config_json: string;
  secret_key_ref: string;
  updated_at: number | string;
  verification?: string | null;
  verified_at?: number | string | null;
  verification_message?: string | null;
  verification_latency_ms?: number | string | null;
};

function row(networkId: string, id: string): Row | null {
  return db.get<Row>(
    `SELECT revision, config_json, secret_key_ref, updated_at,
            verification, verified_at, verification_message, verification_latency_ms
       FROM hub_provider_configs
      WHERE network_id = ?1 AND provider_id = ?2`,
    networkId,
    id,
  );
}

function normalizeVerification(raw: unknown): HubProviderVerificationState {
  return raw === 'verified' || raw === 'failed' ? raw : 'not_checked';
}

function publicRow(networkId: string, stored: Row, exposeRef = false) {
  const config = JSON.parse(stored.config_json) as Config;
  const verification = normalizeVerification(stored.verification);
  const verifiedAt = stored.verified_at == null ? null : Number(stored.verified_at);
  const verificationMessage = typeof stored.verification_message === 'string' && stored.verification_message.length > 0
    ? stored.verification_message
    : null;
  const verificationLatencyMs = stored.verification_latency_ms == null ? null : Number(stored.verification_latency_ms);
  return {
    ...config,
    ...(exposeRef ? { secret_key_ref: stored.secret_key_ref } : {}),
    revision: Number(stored.revision),
    updated_at: Number(stored.updated_at),
    source: 'hub',
    credential_present: vaultListKeys(networkId).includes(stored.secret_key_ref),
    verification,
    ...(verifiedAt !== null && Number.isFinite(verifiedAt) ? { verified_at: verifiedAt } : {}),
    ...(verificationMessage !== null ? { verification_message: verificationMessage } : {}),
    ...(verificationLatencyMs !== null && Number.isFinite(verificationLatencyMs) ? { verification_latency_ms: verificationLatencyMs } : {}),
    // Strictly preserve legacy compatible_runtimes semantics for older clients;
    // multi-protocol providers that also configure `openai-responses` likewise support `codex-tui`.
    compatible_runtimes: resolveHubProviderEndpointForRuntime(config, 'codex-tui') ? ['codex-tui'] : [],
  };
}

function guidedEndpoint(config: Config): URL | null {
  try {
    if (!config.enabled || !config.models.length) return null;
    const base = validateHubProviderProbeBaseUrl(config.baseUrl);
    const target = new URL(buildProbeEndpoints(config.protocol, config.baseUrl).fallbackUrl);
    return target.origin === base.origin ? target : null;
  } catch { return null; }
}

export function readHubProviders(h: Human, exposeRefs = false, includeGuidedSetup = false) {
  const refusal = auth(h, false); if (refusal) return refusal;
  const rows = db.all<Row>(
    `SELECT revision, config_json, secret_key_ref, updated_at,
            verification, verified_at, verification_message, verification_latency_ms
       FROM hub_provider_configs
      WHERE network_id = ?1
      ORDER BY provider_id`,
    h.networkId!,
  );
  const otherSource = db.get<{ cnt: number }>(
    'SELECT COUNT(*) AS cnt FROM providers WHERE network_id=?1 AND enabled=1', h.networkId!);
  const otherCount = Number(otherSource?.cnt ?? 0);
  const parsed = rows.map(r => JSON.parse(r.config_json) as Config);
  const canGuide = includeGuidedSetup && !auth(h, true, true);
  const enabledRows = parsed.filter(c => c.enabled === true);
  const state = rows.length === 0 ? 'unconfigured' as const
    : enabledRows.length === 0 ? 'all_disabled' as const
    : 'configured' as const;
  return {
    ok: true as const,
    network_id: h.networkId!,
    source: 'hub' as const,
    source_table: 'hub_provider_configs' as const,
    state,
    counts: {
      providers: rows.length,
      providers_enabled: enabledRows.length,
      providers_disabled: rows.length - enabledRows.length,
      models_enabled: enabledRows.reduce((n, c) => n + (Array.isArray(c.models) ? c.models.length : 0), 0),
      providers_without_models: enabledRows.filter(c => !Array.isArray(c.models) || c.models.length === 0).length,
      providers_in_cli_registry: otherCount,
    },
    ...(state === 'all_disabled' ? {
      hint: '这个网络里配置了 ' + rows.length + ' 个 provider，但**全部被禁用** ⇒ 客户端仍然没有可选模型。'
        + '这不是「还没配置」，要做的是启用其中一个（或在确认无用后删除）。',
    } : {}),
    ...(state === 'unconfigured' ? {
      hint: otherCount > 0
        ? '本端点读 hub_provider_configs（网络自有 provider 配置），此处为空；但要给客户端选模型，还需要这里至少一行 —— CLI 注册表里的 ' + otherCount + ' 条不会自动出现在本端点。'
        : '本端点读 hub_provider_configs，此处为空，且 CLI 注册表（providers）也是 0 条 ⇒ 客户端没有任何可选模型；需要管理员先录入第一行。',
    } : {}),
    ...(exposeRefs ? { secret_reference_supported: true } : {}),
    ...(canGuide ? { guided_setup_provider_ids: parsed.filter(c => guidedEndpoint(c)).map(c => c.id) } : {}),
    providers: rows.map(r => publicRow(h.networkId!, r, exposeRefs)),
  };
}

export function putHubProvider(h: Human, revision: number, input: unknown) {
  // This operation stores/rotates a shared secret: same OWNER boundary as vault writes.
  const refusal = auth(h, true, true); if (refusal) return refusal;
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) return denied('invalid_revision');
  if (!validConfig(input)) return denied('invalid_hub_provider');
  const value = input as Config & { key?: string; secretKeyRef?: string };
  if (value.key !== undefined && (typeof value.key !== 'string' || !value.key || value.key.length > 8192 || /[\s\x00-\x1f\x7f]/.test(value.key))) return denied('invalid_provider_key');
  if (value.secretKeyRef !== undefined && (typeof value.secretKeyRef !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(value.secretKeyRef)
    || value.key !== undefined)) return denied('invalid_provider_secret_reference');
  if (value.secretKeyRef && !vaultListKeys(h.networkId!).includes(value.secretKeyRef)) return denied('provider_secret_reference_missing');
  const old = row(h.networkId!, value.id);
  if ((old ? Number(old.revision) : 0) !== revision) return denied('hub_provider_revision_conflict');
  const previous = old ? JSON.parse(old.config_json) as Config : null;
  const normalizedEndpointsRes = normalizeValidatedEndpoints(value.protocol, value.baseUrl, value.endpoints);
  if (!normalizedEndpointsRes.ok) return denied('invalid_hub_provider');
  const normalizedEndpoints = normalizedEndpointsRes.endpoints;
  if (
    !value.key
    && !value.secretKeyRef
    && (
      !old
      || !previous
      || previous.baseUrl !== value.baseUrl
      || previous.protocol !== value.protocol
      || hasNewCrossOriginEndpoint(previous, normalizedEndpoints)
    )
  ) {
    return denied('provider_key_required');
  }
  // A new plaintext key belongs to this Provider. Never overwrite a separately
  // named shared key merely because the previous config referenced it.
  const privateRef = `HUB_PROVIDER_${createHash('sha256').update(JSON.stringify([h.networkId, value.id])).digest('hex').slice(0, 32).toUpperCase()}`;
  const ref = value.secretKeyRef ?? (value.key ? privateRef : old!.secret_key_ref);
  const { key, secretKeyRef, endpoints: _rawEndpoints, ...baseConfig } = value;
  const config: Config = {
    ...baseConfig,
    ...(normalizedEndpoints ? { endpoints: normalizedEndpoints } : {}),
  };

  // Reset verification to 'not_checked' whenever endpoint, protocol, secondary endpoints, key/ref, or models change.
  const modelsChanged = !previous
    || previous.models.length !== config.models.length
    || previous.models.some((m, idx) => m !== config.models[idx]);
  const prevNormalizedEndpoints = previous
    ? (() => {
        const res = normalizeValidatedEndpoints(previous.protocol, previous.baseUrl, previous.endpoints);
        return res.ok ? res.endpoints : previous.endpoints;
      })()
    : undefined;
  const endpointsChanged = !endpointsEqual(prevNormalizedEndpoints, config.endpoints);
  const resetVerification = !old
    || !previous
    || previous.baseUrl !== config.baseUrl
    || previous.protocol !== config.protocol
    || endpointsChanged
    || old.secret_key_ref !== ref
    || Boolean(key)
    || modelsChanged;

  const nextVerification: HubProviderVerificationState = resetVerification
    ? 'not_checked'
    : normalizeVerification(old?.verification);
  const nextVerifiedAt = resetVerification ? null : (old?.verified_at == null ? null : Number(old.verified_at));
  const nextVerificationMsg = resetVerification ? null : (old?.verification_message ?? null);
  const nextVerificationLatency = resetVerification ? null : (old?.verification_latency_ms == null ? null : Number(old.verification_latency_ms));

  try {
    db.transaction(() => {
      const fresh = row(h.networkId!, value.id);
      if ((fresh ? Number(fresh.revision) : 0) !== revision) throw new Error('hub_provider_revision_conflict');
      if (key) vaultUpsert(h.networkId!, ref, key);
      db.run(
        `INSERT INTO hub_provider_configs (
           network_id, provider_id, revision, config_json, secret_key_ref, updated_at,
           verification, verified_at, verification_message, verification_latency_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(network_id, provider_id) DO UPDATE SET
           revision = excluded.revision,
           config_json = excluded.config_json,
           secret_key_ref = excluded.secret_key_ref,
           updated_at = excluded.updated_at,
           verification = excluded.verification,
           verified_at = excluded.verified_at,
           verification_message = excluded.verification_message,
           verification_latency_ms = excluded.verification_latency_ms`,
        [
          h.networkId!,
          value.id,
          revision + 1,
          JSON.stringify(config),
          ref,
          Date.now(),
          nextVerification,
          nextVerifiedAt,
          nextVerificationMsg,
          nextVerificationLatency,
        ],
      );
      // Cancel still-pending daemon dispatches when the source is edited/rotated/disabled.
      // Already installed copies are NOT remotely revoked by this change.
      db.run(
        `UPDATE daemon_provider_snapshots SET status='failed', error='hub_provider_source_changed'
          WHERE status='pending' AND request_id IN (
            SELECT request_id FROM hub_provider_bindings
             WHERE network_id=?1 AND provider_id=?2 AND target_kind='daemon'
          )`,
        [h.networkId!, value.id],
      );
      db.run(
        `UPDATE hub_provider_bindings SET status='failed', last_error='hub_provider_source_changed', applied_at=?3
          WHERE network_id=?1 AND provider_id=?2 AND target_kind='daemon' AND status='pending'`,
        [h.networkId!, value.id, Date.now()],
      );
      db.run(
        `DELETE FROM daemon_provider_writes WHERE request_id IN (
           SELECT b.request_id FROM hub_provider_bindings b
             JOIN daemon_provider_snapshots s ON s.request_id=b.request_id
            WHERE b.network_id=?1 AND b.provider_id=?2 AND s.status!='pending'
         )`,
        [h.networkId!, value.id],
      );
    });
    return {
      ok: true as const,
      network_id: h.networkId!,
      provider: publicRow(h.networkId!, row(h.networkId!, value.id)!, secretKeyRef !== undefined),
    };
  } catch (error) {
    if (error instanceof VaultError) {
      return denied((error.code in PROVIDER_WRITE_STATUS ? error.code : 'vault_unavailable') as ProviderWriteErrorCode);
    }
    if (error instanceof Error && error.message === 'hub_provider_revision_conflict') {
      return denied('hub_provider_revision_conflict');
    }
    return denied('hub_provider_save_failed');
  }
}

export function bindHubProvider(h: Human, input: { id: string; revision: number; daemon_node_id: string; daemon_revision: number; confirm: boolean }) {
  const refusal = auth(h, true); if (refusal) return refusal;
  if (!input || !idValid(input.id) || input.confirm !== true || !Number.isSafeInteger(input.revision)
    || !Number.isSafeInteger(input.daemon_revision) || input.daemon_revision < 0) return denied('invalid_hub_provider_binding');
  const stored = row(h.networkId!, input.id);
  if (!stored || Number(stored.revision) !== input.revision) return denied('hub_provider_revision_conflict');
  const config = JSON.parse(stored.config_json) as Config;
  if (!config.enabled) return denied('hub_provider_disabled');
  // Never silently treat Chat Completions/Anthropic as Codex Responses.
  // Multi-protocol providers that explicitly configure an `openai-responses` endpoint resolve cleanly.
  const resolvedEndpoint = resolveHubProviderEndpointForRuntime(config, 'codex-tui');
  if (!resolvedEndpoint) return denied('runtime_protocol_not_supported');
  const targetId = `hub_${createHash('sha256').update(JSON.stringify([h.networkId, input.id])).digest('hex').slice(0, 24)}`;
  try {
    const key = vaultGet(h.networkId!, stored.secret_key_ref);
    if (!key) return denied('provider_key_missing');
    const queued = requestProviderWrite(h, input.daemon_node_id, input.daemon_revision, {
      id: targetId,
      label: `Hub · ${config.label}`.slice(0, 100),
      enabled: true,
      runtimes: [{
        runtime: 'codex-tui',
        auth: [{ id: 'hub_key', kind: 'api_key', models: config.models, baseUrl: resolvedEndpoint.baseUrl, key }],
      }],
    });
    if (!queued.ok) return queued;
    recordHubProviderBinding({
      requestId: queued.request_id,
      networkId: h.networkId!,
      providerId: input.id,
      providerRevision: input.revision,
      targetKind: 'daemon',
      targetNodeId: input.daemon_node_id,
      runtime: 'codex-tui',
      daemonProviderId: targetId,
      createdAt: Date.now(),
    });
    return {
      ...queued,
      daemon_node_id: input.daemon_node_id,
      provider_reference: { network_id: h.networkId!, id: input.id, revision: input.revision, daemon_provider_id: targetId },
    };
  } catch (error) {
    if (error instanceof VaultError) {
      return denied((error.code in PROVIDER_WRITE_STATUS ? error.code : 'vault_unavailable') as ProviderWriteErrorCode);
    }
    return denied('hub_provider_binding_failed');
  }
}

// ════════════════════════════════════════════════════════════════════════════
//  #6098 Part 2: Real Connectivity Probe (`POST /api/providers/:id/test`)
// ════════════════════════════════════════════════════════════════════════════

export type HubProviderProbeReason =
  | 'ok'
  | 'ok_fallback'
  | 'auth_fail'
  | 'rate_limit'
  | 'endpoint_not_found'
  | 'endpoint_rejected_payload'
  | 'redirect_forbidden'
  | 'upstream_5xx'
  | 'other_4xx'
  | 'timeout'
  | 'tls_error'
  | 'network_error'
  | 'host_not_allowlisted'
  | 'ssrf_blocked'
  | 'provider_key_missing';

export interface ProbeResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface HubProviderProbeRequestArgs {
  url: URL;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxResponseBytes?: number;
  pinnedAddress: ProbeResolvedAddress;
  lookup: LookupFunction;
  servername: string;
  rejectUnauthorized: true;
  minVersion: 'TLSv1.2';
}

export interface HubProviderProbeResponse {
  status: number;
  bodyText: string;
}

export interface HubProviderProbeTransport {
  /** Test-only DI request hook receiving pinned IP, custom lookup callback, and TLS SNI servername. */
  request?: (args: HubProviderProbeRequestArgs) => Promise<HubProviderProbeResponse>;
  /** Test-only DI DNS resolver hook. */
  lookup?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
  timeoutMs?: number;
}

let testProbeTransportOverride: HubProviderProbeTransport | null = null;

/** Test-only injection hook for deterministic HTTP connectivity probe tests. */
export function setHubProviderProbeTransportForTest(transport: HubProviderProbeTransport | null): void {
  testProbeTransportOverride = transport;
}

const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const MIN_PROBE_TIMEOUT_MS = 500;
const MAX_PROBE_TIMEOUT_MS = 15_000;
const MAX_PROBE_FALLBACK_RESPONSE_BYTES = 4096;
const MAX_PROBE_MODELS_RESPONSE_BYTES = 512 * 1024;
const MAX_DISCOVERED_MODELS = 200;
const SECRET_MODEL_PREFIX_RE = /^(sk-|ntok_|utok_|atok_|ctok_|dtok_|anet_plan_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA|AIza|ya29\.|glpat-|eyJ)/i;

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function isBlockedPrivateHostname(rawHost: string): boolean {
  const host = stripBrackets(rawHost).toLowerCase();
  if (!host) return true;
  if (isLoopbackHost(host)) return true;
  if (host === 'metadata.google.internal' || host === 'metadata' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (isIP(host) !== 0 && isForbiddenIp(host)) return true;
  return false;
}

/**
 * Build a node:net LookupFunction pinned strictly to a single validated public IP.
 * Never falls back to system DNS and rejects any mismatched hostname or address family,
 * closing the DNS-rebinding TOCTOU window between validation and TLS connection.
 */
export function createPinnedProbeLookup(
  expectedHostname: string,
  pinned: ProbeResolvedAddress,
): LookupFunction {
  const expected = expectedHostname.trim().toLowerCase();
  return ((
    hostname: string,
    optionsOrCb: unknown,
    maybeCb?: (...args: unknown[]) => void,
  ) => {
    const callback = typeof optionsOrCb === 'function'
      ? (optionsOrCb as (...args: unknown[]) => void)
      : maybeCb!;
    const options = typeof optionsOrCb === 'function' ? undefined : optionsOrCb;
    const requested = hostname.trim().toLowerCase();
    const family = typeof options === 'number'
      ? options
      : Number((options as { family?: number } | undefined)?.family || 0);
    const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true;

    const matches = requested === expected && (family === 0 || family === pinned.family);
    queueMicrotask(() => {
      if (!matches) {
        const err = Object.assign(new Error('probe_pinned_lookup_no_match'), {
          code: 'ENOTFOUND',
          hostname,
        });
        callback(err);
        return;
      }
      if (all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
        return;
      }
      callback(null, pinned.address, pinned.family);
    });
  }) as LookupFunction;
}

/**
 * Issue a single non-redirecting HTTPS request over node:https with:
 * - custom lookup pinned to the validated public IP (anti DNS rebinding)
 * - explicit TLS SNI `servername` + `rejectUnauthorized: true` + `minVersion: 'TLSv1.2'`
 * - explicit `Host` header + `agent: false` (no pooled socket reuse)
 * - bounded response reading (4 KiB max) and explicit timeout classification.
 */
export async function sendPinnedHttpsRequest(
  args: HubProviderProbeRequestArgs,
  requestImpl: typeof httpsRequest = httpsRequest,
): Promise<HubProviderProbeResponse> {
  if (args.url.protocol !== 'https:') {
    throw new ProbeValidationError('probe_base_url_invalid', { reason: 'HTTPS is required' });
  }
  const hostHeader = args.url.port ? `${args.url.hostname}:${args.url.port}` : args.url.hostname;
  const headers: Record<string, string> = {
    ...args.headers,
    Host: hostHeader,
  };
  if (args.body !== undefined) {
    headers['Content-Length'] = String(Buffer.byteLength(args.body, 'utf8'));
  }

  const maxBytes = Math.max(
    1024,
    Math.min(MAX_PROBE_MODELS_RESPONSE_BYTES, Math.floor(args.maxResponseBytes ?? MAX_PROBE_MODELS_RESPONSE_BYTES)),
  );

  return await new Promise<HubProviderProbeResponse>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (err: unknown, res?: HubProviderProbeResponse) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (err) {
        if (timedOut) {
          reject(Object.assign(new Error('Connectivity probe timed out'), { name: 'TimeoutError', code: 'ETIMEDOUT' }));
          return;
        }
        reject(err);
      } else {
        resolve(res!);
      }
    };

    const req = requestImpl(
      {
        protocol: 'https:',
        hostname: args.url.hostname,
        port: args.url.port ? Number(args.url.port) : 443,
        path: `${args.url.pathname}${args.url.search}`,
        method: args.method,
        headers,
        lookup: args.lookup,
        family: args.pinnedAddress.family,
        servername: args.servername,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let received = 0;
        let capped = false;

        res.on('data', (chunk: Buffer | string) => {
          if (capped) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remaining = maxBytes - received;
          if (remaining <= 0) {
            capped = true;
            finish(null, { status, bodyText: Buffer.concat(chunks).toString('utf8') });
            res.destroy();
            return;
          }
          chunks.push(buf.byteLength > remaining ? buf.subarray(0, remaining) : buf);
          received += Math.min(buf.byteLength, remaining);
          if (received >= maxBytes) {
            capped = true;
            finish(null, { status, bodyText: Buffer.concat(chunks).toString('utf8') });
            res.destroy();
          }
        });
        res.once('end', () => {
          finish(null, { status, bodyText: Buffer.concat(chunks).toString('utf8') });
        });
        res.once('close', () => {
          if (!settled && status > 0) {
            finish(null, { status, bodyText: Buffer.concat(chunks).toString('utf8') });
          }
        });
        res.on('error', (err) => finish(err));
      },
    );

    timer = setTimeout(() => {
      timedOut = true;
      req.destroy(Object.assign(new Error('Connectivity probe timed out'), { name: 'TimeoutError', code: 'ETIMEDOUT' }));
    }, args.timeoutMs);
    timer.unref?.();

    req.on('error', (err) => finish(err));
    if (args.body !== undefined) req.write(args.body);
    req.end();
  });
}

async function validateProbeTargetUrl(
  rawUrl: string,
  lookup: (hostname: string) => Promise<Array<{ address: string; family?: number }>>,
): Promise<
  | { ok: true; url: URL; pinnedAddress: ProbeResolvedAddress }
  | { ok: false; reason: HubProviderProbeReason; message: string; verificationOverride?: HubProviderVerificationState }
> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'ssrf_blocked', message: 'Invalid provider baseUrl' };
  }
  if (u.username || u.password || u.search || u.hash) {
    return { ok: false, reason: 'ssrf_blocked', message: 'baseUrl must not include credentials, query, or hash' };
  }
  if (u.protocol !== 'https:') {
    return { ok: false, reason: 'ssrf_blocked', message: 'HTTPS is required for provider connectivity tests' };
  }
  if (u.port && u.port !== '443') {
    return { ok: false, reason: 'ssrf_blocked', message: 'Only standard HTTPS port 443 is permitted for Hub connectivity probes' };
  }

  const host = stripBrackets(u.hostname);
  if (isBlockedPrivateHostname(host)) {
    return { ok: false, reason: 'ssrf_blocked', message: 'Blocked unsafe target host (private/loopback/metadata)' };
  }

  // Layer 1: curated vendor host allowlist (fail-closed; never send Vault API key to arbitrary public hosts).
  try {
    validateHubProviderProbeBaseUrl(rawUrl);
  } catch (err) {
    if (err instanceof ProbeValidationError && err.code === 'probe_host_not_allowlisted') {
      return {
        ok: false,
        reason: 'host_not_allowlisted',
        message: 'Custom host is not in the Hub probe allowlist; save succeeds, verify on target node instead',
        verificationOverride: 'not_checked',
      };
    }
    return { ok: false, reason: 'ssrf_blocked', message: 'Provider baseUrl rejected by Hub probe policy' };
  }

  // Layer 2: resolve ALL A/AAAA records and verify every IP is public before pinning one address.
  let addrs: Array<{ address: string; family?: number }>;
  try {
    addrs = await lookup(host);
  } catch {
    return { ok: false, reason: 'network_error', message: 'DNS resolution failed for provider host' };
  }
  if (!Array.isArray(addrs) || addrs.length === 0) {
    return { ok: false, reason: 'network_error', message: 'DNS lookup returned no addresses' };
  }
  const validated: ProbeResolvedAddress[] = [];
  for (const entry of addrs) {
    const ip = String(entry?.address ?? '').trim();
    const ipFamily = isIP(ip);
    if ((ipFamily !== 4 && ipFamily !== 6) || isForbiddenIp(ip)) {
      return { ok: false, reason: 'ssrf_blocked', message: 'Blocked unsafe resolved IP (private/loopback/metadata)' };
    }
    validated.push({ address: ip, family: ipFamily });
  }

  return { ok: true, url: u, pinnedAddress: validated[0] };
}

function classifyHttpFailure(status: number, endpoint: string): { reason: HubProviderProbeReason; message: string } {
  if (status >= 300 && status < 400) {
    return { reason: 'redirect_forbidden', message: `Upstream returned redirect (HTTP ${status}) on ${endpoint}; blocked by SSRF policy` };
  }
  if (status === 401 || status === 403) {
    return { reason: 'auth_fail', message: `Authentication failed on ${endpoint} (HTTP ${status})` };
  }
  if (status === 429) {
    return { reason: 'rate_limit', message: `Rate limited or quota exceeded on ${endpoint} (HTTP 429)` };
  }
  if (status >= 500 && status <= 599) {
    return { reason: 'upstream_5xx', message: `Upstream server error on ${endpoint} (HTTP ${status})` };
  }
  return { reason: 'other_4xx', message: `Upstream rejected ${endpoint} (HTTP ${status})` };
}

function classifyFetchError(err: unknown): { reason: HubProviderProbeReason; message: string } {
  const name = (err as { name?: string })?.name ?? '';
  const code = String((err as { code?: unknown; cause?: { code?: unknown } })?.code ?? (err as { cause?: { code?: unknown } })?.cause?.code ?? '');
  const msg = String((err as { message?: unknown })?.message ?? err ?? '');
  const combined = `${name} ${code} ${msg}`;
  if (name === 'TimeoutError' || name === 'AbortError' || /\b(timeout|timed out|aborted)\b/i.test(combined)) {
    return { reason: 'timeout', message: 'Connectivity probe timed out' };
  }
  if (/(CERT_|CERTIFICATE|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|DEPTH_ZERO_SELF_SIGNED|TLS|SSL)/i.test(combined)) {
    return { reason: 'tls_error', message: 'TLS certificate validation failed' };
  }
  return { reason: 'network_error', message: 'Network connection failed' };
}

/**
 * Extract, validate, deduplicate, and cap (<= 200) model IDs from a 200 JSON
 * `/models` or `/v1/models` probe response (`{ data: [{ id }] }` or `{ models: [...] }`).
 * Reuses the exact Hub Provider slash-model allowlist (`isValidHubProviderModelId`)
 * and strips any secret-shaped or known-secret values.
 */
export function extractDiscoveredModelsFromJson(
  bodyText: string,
  knownSecrets: ReadonlyArray<string> = [],
): { parsed: boolean; totalRaw: number | null; models: string[] } {
  if (!bodyText) return { parsed: false, totalRaw: null, models: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { parsed: false, totalRaw: null, models: [] };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { parsed: false, totalRaw: null, models: [] };
  }
  const obj = parsed as { data?: unknown; models?: unknown };
  const rawList = Array.isArray(obj.data)
    ? obj.data
    : (Array.isArray(obj.models) ? obj.models : null);
  if (!rawList) return { parsed: false, totalRaw: null, models: [] };

  const activeSecrets = knownSecrets.filter((s) => typeof s === 'string' && s.length >= 4);
  const seen = new Set<string>();
  const models: string[] = [];

  for (const item of rawList) {
    if (models.length >= MAX_DISCOVERED_MODELS) break;
    let candidate: unknown = null;
    if (typeof item === 'string') {
      candidate = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as { id?: unknown; model?: unknown; name?: unknown };
      candidate = typeof rec.id === 'string'
        ? rec.id
        : (typeof rec.model === 'string' ? rec.model : (typeof rec.name === 'string' ? rec.name : null));
    }
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!isValidHubProviderModelId(trimmed)) continue;
    if (SECRET_MODEL_PREFIX_RE.test(trimmed)) continue;
    if (activeSecrets.some((s) => trimmed.includes(s))) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    models.push(trimmed);
  }

  return { parsed: true, totalRaw: rawList.length, models };
}

function buildProbeEndpoints(protocol: Protocol, baseUrl: string): {
  primaryUrl: string;
  primaryPath: string;
  fallbackUrl: string;
  fallbackPath: string;
  headers: (apiKey: string) => Record<string, string>;
  fallbackBody: (model: string) => Record<string, unknown>;
} {
  const base = baseUrl.replace(/\/+$/, '');
  if (protocol === 'anthropic-messages') {
    const hasV1 = /\/v1$/i.test(base);
    const primaryPath = hasV1 ? '/models' : '/v1/models';
    const fallbackPath = hasV1 ? '/messages' : '/v1/messages';
    return {
      primaryUrl: `${base}${primaryPath}`,
      primaryPath: '/v1/models',
      fallbackUrl: `${base}${fallbackPath}`,
      fallbackPath: '/v1/messages',
      headers: (apiKey) => ({
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        Accept: 'application/json',
      }),
      fallbackBody: (model) => ({
        model,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    };
  }
  if (protocol === 'openai-responses') {
    return {
      primaryUrl: `${base}/models`,
      primaryPath: '/models',
      fallbackUrl: `${base}/responses`,
      fallbackPath: '/responses',
      headers: (apiKey) => ({
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      }),
      fallbackBody: (model) => ({
        model,
        input: 'ping',
        max_output_tokens: 1,
        stream: false,
      }),
    };
  }
  return {
    primaryUrl: `${base}/models`,
    primaryPath: '/models',
    fallbackUrl: `${base}/chat/completions`,
    fallbackPath: '/chat/completions',
    headers: (apiKey) => ({
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    }),
    fallbackBody: (model) => ({
      model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: false,
    }),
  };
}

const activeGuides = new Set<string>();

// A guided plan/draft only. Use the same pinned HTTPS path and primary protocol
// as the provider test, without touching its verification state or bindings.
export async function generateGuide(h: Human, providerId: string, request: Request) {
  const error = (status: number, code: string) => Response.json({ ok: false, error: code },
    { status, headers: { 'Cache-Control': 'no-store' } });
  const deniedAccess = () => error(403, 'provider_access_denied');
  if (auth(h, true, true)) return deniedAccess();
  if (!idValid(providerId)) return error(400, 'invalid_hub_provider');
  const network = h.networkId!;
  const data = await readGuideRequest(request);
  if (!data) return error(400, 'invalid_guided_setup');
  const changed = () => error(409, 'guided_setup_unavailable');
  const failed = () => error(502, 'guided_setup_failed');
  const scope = JSON.stringify([network, h.userId]);
  if (activeGuides.has(scope)) return error(429, 'guided_setup_busy');
  activeGuides.add(scope);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const saved = row(network, providerId);
    if (!saved || Number(saved.revision) !== data.revision) return changed();
    const config = JSON.parse(saved.config_json) as Config;
    const target = guidedEndpoint(config);
    if (!target || !config.models.includes(data.model)) return changed();
    assertSecureTlsEnv();
    const transport = testProbeTransportOverride;
    const lookup = transport?.lookup ?? (host => dnsLookup(host, { all: true, verbatim: true }));
    const checked = await Promise.race([
      validateProbeTargetUrl(config.baseUrl, lookup),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5000); }),
    ]);
    if (!checked?.ok || request.signal.aborted) return failed();
    // Access and the selected revision can change while resolving the address.
    if (auth(h, true, true)) return deniedAccess();
    if (Number(row(network, providerId)?.revision) !== data.revision) return changed();
    const key = vaultGet(network, saved.secret_key_ref);
    if (!key) return changed();
    const body = guideBody(config.protocol, data);
    rejectIfSecretLeaked(body, [key, h.rawCredential ?? '']);
    const upstream = await (transport?.request ?? sendPinnedHttpsRequest)({
      url: target, method: 'POST', timeoutMs: 32_000, maxResponseBytes: 512 * 1024,
      headers: { ...buildProbeEndpoints(config.protocol, config.baseUrl).headers(key), 'Content-Type': 'application/json' },
      body, pinnedAddress: checked.pinnedAddress, lookup: createPinnedProbeLookup(target.hostname, checked.pinnedAddress),
      servername: target.hostname, rejectUnauthorized: true, minVersion: 'TLSv1.2',
    });
    if (upstream.status !== 200 || request.signal.aborted) return failed();
    const text = guideText(config.protocol, upstream.bodyText, key);
    if (!text) return failed();
    return Response.json({ ok: true, network_id: network, provider_id: providerId, revision: data.revision,
      model: data.model, text }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    // No upstream messages, URLs, diagnostics, credential references or prompts in errors/logs.
    return failed();
  } finally {
    if (timer) clearTimeout(timer);
    activeGuides.delete(scope);
  }
}

// Unlike the Hub credential test, this does not resolve the provider on the Hub.
// Only an approved HTTPS origin can cross the wire. The daemon resolves it locally.
export async function testProviderFromDaemon(
  h: Human, providerId: string, daemonNodeId: string, protocol: unknown,
  revision: number, signal: AbortSignal,
) {
  const refusal = auth(h, true);
  if (refusal) return refusal;
  if (!idValid(providerId) || !isHubProviderProtocol(protocol)) return denied('invalid_hub_provider');
  const networkId = h.networkId!;
  const stored = row(networkId, providerId);
  if (!stored) return denied('hub_provider_not_found');
  if (Number(stored.revision) !== revision) return denied('hub_provider_revision_conflict');
  let origin: string;
  try {
    const config = JSON.parse(stored.config_json) as Config;
    if (config.enabled !== true) return denied('hub_provider_disabled');
    const baseUrl = getHubProviderEndpointsMap(config)[protocol];
    if (!baseUrl) return denied('runtime_protocol_not_supported');
    origin = validateHubProviderProbeBaseUrl(baseUrl).origin;
  } catch {
    return { ok: false as const, error: 'daemon_probe_target_unsupported' };
  }
  const result = await checkDaemonRoute({ networkId, daemonNodeId }, origin, signal);
  if (!result.ok) return result;
  if (auth(h, true)) return denied('provider_access_denied');
  const current = row(networkId, providerId);
  if (!current || Number(current.revision) !== revision || current.config_json !== stored.config_json) {
    return denied('hub_provider_revision_conflict');
  }
  return { ...result, network_id: networkId, provider_id: providerId, protocol, revision };
}

export async function testHubProvider(
  h: Human,
  providerId: string,
  opts: HubProviderProbeTransport & { now?: number; protocol?: Protocol | string } = {},
) {
  const refusal = auth(h, true);
  if (refusal) return refusal;
  if (!idValid(providerId)) return denied('invalid_hub_provider');

  const stored = row(h.networkId!, providerId);
  if (!stored) return denied('hub_provider_not_found');
  const expectedRevision = Number(stored.revision);

  let config: Config;
  try {
    config = JSON.parse(stored.config_json) as Config;
  } catch {
    return denied('invalid_hub_provider');
  }

  const endpointMap = getHubProviderEndpointsMap(config);
  const supportedProtocols = listHubProviderSupportedProtocols(config);
  let targetProtocol: Protocol = config.protocol;
  if (opts.protocol !== undefined) {
    if (!isHubProviderProtocol(opts.protocol)) return denied('invalid_hub_provider');
    if (!endpointMap[opts.protocol]) return denied('runtime_protocol_not_supported');
    targetProtocol = opts.protocol;
  }
  const targetBaseUrl = endpointMap[targetProtocol] ?? config.baseUrl;

  let apiKey: string | null = null;
  try {
    apiKey = vaultGet(h.networkId!, stored.secret_key_ref);
  } catch (e) {
    if (e instanceof VaultError) return denied('vault_unavailable');
    return denied('vault_unavailable');
  }

  const now = opts.now ?? Date.now();
  const persistAndBuild = (result: {
    verified: boolean;
    reason: HubProviderProbeReason;
    message: string;
    endpoint: string;
    httpStatus: number | null;
    latencyMs: number;
    verificationOverride?: HubProviderVerificationState;
    discoveredModels?: string[];
  }) => {
    const verification: HubProviderVerificationState = result.verified
      ? 'verified'
      : (result.verificationOverride ?? 'failed');
    const knownSecrets = apiKey ? [apiKey] : [];
    let safeMessage = sanitizeHubProviderDiagnostic(result.message, knownSecrets, 240);
    if (knownSecrets.length > 0) {
      try {
        rejectIfSecretLeaked(safeMessage, knownSecrets);
      } catch {
        safeMessage = result.verified ? 'Connectivity verified' : 'Connectivity probe failed (details redacted)';
      }
    }
    const latency = Math.max(0, Math.round(result.latencyMs));
    db.run(
      `UPDATE hub_provider_configs
          SET verification = ?1,
              verified_at = ?2,
              verification_message = ?3,
              verification_latency_ms = ?4
        WHERE network_id = ?5 AND provider_id = ?6 AND revision = ?7`,
      [verification, now, safeMessage, latency, h.networkId!, providerId, expectedRevision],
    );
    const updatedRow = row(h.networkId!, providerId);
    const payload = {
      ok: result.verified,
      network_id: h.networkId!,
      provider_id: providerId,
      verification,
      verified_at: now,
      verification_message: safeMessage,
      verification_latency_ms: latency,
      supported_protocols: supportedProtocols,
      probe: {
        reachable: result.verified,
        protocol: targetProtocol,
        endpoint: result.endpoint,
        http_status: result.httpStatus,
        reason: result.reason,
      },
      ...(result.discoveredModels !== undefined ? { discovered_models: result.discoveredModels } : {}),
      provider: updatedRow ? publicRow(h.networkId!, updatedRow, false) : null,
    };
    if (knownSecrets.length > 0) {
      rejectIfSecretLeaked(JSON.stringify(payload), knownSecrets);
    }
    return payload;
  };

  if (!apiKey || !apiKey.trim()) {
    return persistAndBuild({
      verified: false,
      reason: 'provider_key_missing',
      message: 'Provider API key is missing from Hub Vault',
      endpoint: '/models',
      httpStatus: null,
      latencyMs: 0,
    });
  }

  try {
    assertSecureTlsEnv();
  } catch (e) {
    const msg = e instanceof ProbeValidationError
      ? 'TLS certificate validation is disabled (NODE_TLS_REJECT_UNAUTHORIZED=0); probe refused'
      : 'TLS policy check failed';
    return persistAndBuild({
      verified: false,
      reason: 'tls_error',
      message: msg,
      endpoint: '/models',
      httpStatus: null,
      latencyMs: 0,
    });
  }

  const effectiveTransport: HubProviderProbeTransport = {
    ...(testProbeTransportOverride ?? {}),
    ...opts,
  };
  const requestFn = effectiveTransport.request ?? sendPinnedHttpsRequest;
  const lookupFn = effectiveTransport.lookup
    ?? (async (hostname: string) => {
      const results = await dnsLookup(hostname, { all: true, verbatim: true });
      return results.map((r) => ({ address: r.address, family: r.family }));
    });
  const rawTimeout = effectiveTransport.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const timeoutMs = Math.max(MIN_PROBE_TIMEOUT_MS, Math.min(MAX_PROBE_TIMEOUT_MS, Math.floor(rawTimeout)));

  const endpoints = buildProbeEndpoints(targetProtocol, targetBaseUrl);
  const t0 = performance.now();

  if (
    providerId === MANAGED_PLAN_PROVIDER_ID
    && isPlanEnabled()
    && targetBaseUrl.replace(/\/+$/, '') === getPlanPublicBaseUrl()
  ) {
    const st = checkPlanStatusForNetwork({ networkId: h.networkId!, nowMs: now });
    const reason: HubProviderProbeReason = st.healthy ? 'ok' : (!st.token_valid ? 'auth_fail' : 'upstream_5xx');
    const msg = st.healthy
      ? `ANet Token Plan ready (${st.models.length} models, tier=${st.tier_id ?? 'none'})`
      : (!st.token_valid
          ? 'ANet Token Plan managed virtual token is invalid or revoked'
          : (!st.upstreams_ready ? 'ANet Token Plan upstream provider not configured' : 'ANet Token Plan account or provider inactive'));
    return persistAndBuild({
      verified: st.healthy,
      reason,
      message: msg,
      endpoint: endpoints.primaryPath,
      httpStatus: st.healthy ? 200 : (!st.token_valid ? 401 : 503),
      latencyMs: performance.now() - t0,
      ...(st.models_endpoint_ready ? { discoveredModels: st.models } : {}),
    });
  }

  const targetCheck = await validateProbeTargetUrl(targetBaseUrl, lookupFn);
  if (!targetCheck.ok) {
    return persistAndBuild({
      verified: false,
      reason: targetCheck.reason,
      message: targetCheck.message,
      endpoint: endpoints.primaryPath,
      httpStatus: null,
      latencyMs: performance.now() - t0,
      verificationOverride: targetCheck.verificationOverride,
    });
  }

  const pinnedAddress = targetCheck.pinnedAddress;
  const pinnedLookup = createPinnedProbeLookup(targetCheck.url.hostname, pinnedAddress);
  const primaryUrl = new URL(endpoints.primaryUrl);
  const fallbackUrl = new URL(endpoints.fallbackUrl);
  if (primaryUrl.hostname !== targetCheck.url.hostname || fallbackUrl.hostname !== targetCheck.url.hostname) {
    return persistAndBuild({
      verified: false,
      reason: 'ssrf_blocked',
      message: 'Probe endpoint host diverged from validated baseUrl',
      endpoint: endpoints.primaryPath,
      httpStatus: null,
      latencyMs: performance.now() - t0,
    });
  }

  const headers = endpoints.headers(apiKey);
  let primaryResp: HubProviderProbeResponse;
  try {
    primaryResp = await requestFn({
      url: primaryUrl,
      method: 'GET',
      headers,
      timeoutMs,
      maxResponseBytes: MAX_PROBE_MODELS_RESPONSE_BYTES,
      pinnedAddress,
      lookup: pinnedLookup,
      servername: targetCheck.url.hostname,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });
  } catch (err) {
    const classified = classifyFetchError(err);
    return persistAndBuild({
      verified: false,
      reason: classified.reason,
      message: classified.message,
      endpoint: endpoints.primaryPath,
      httpStatus: null,
      latencyMs: performance.now() - t0,
    });
  }

  if (primaryResp.status >= 200 && primaryResp.status < 300) {
    const extracted = extractDiscoveredModelsFromJson(primaryResp.bodyText, apiKey ? [apiKey] : []);
    const suffix = extracted.totalRaw !== null ? `, ${extracted.totalRaw} models` : '';
    return persistAndBuild({
      verified: true,
      reason: 'ok',
      message: `Verified via GET ${endpoints.primaryPath} (HTTP ${primaryResp.status}${suffix})`,
      endpoint: endpoints.primaryPath,
      httpStatus: primaryResp.status,
      latencyMs: performance.now() - t0,
      ...(extracted.parsed ? { discoveredModels: extracted.models } : {}),
    });
  }

  // Some compatible gateways omit /models or /v1/models (returning 404/405) while
  // implementing chat/responses/messages. Probe the protocol inference endpoint once
  // using the EXACT same pinned IP and lookup callback (no second DNS resolution).
  if (primaryResp.status === 404 || primaryResp.status === 405) {
    const elapsed = performance.now() - t0;
    const remainingMs = Math.max(500, Math.floor(timeoutMs - elapsed));
    const firstModel = config.models[0] ?? 'ping';
    let fallbackResp: HubProviderProbeResponse;
    try {
      fallbackResp = await requestFn({
        url: fallbackUrl,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(endpoints.fallbackBody(firstModel)),
        timeoutMs: remainingMs,
        maxResponseBytes: MAX_PROBE_FALLBACK_RESPONSE_BYTES,
        pinnedAddress,
        lookup: pinnedLookup,
        servername: targetCheck.url.hostname,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
      });
    } catch (err) {
      const classified = classifyFetchError(err);
      return persistAndBuild({
        verified: false,
        reason: classified.reason,
        message: `GET ${endpoints.primaryPath} returned HTTP ${primaryResp.status}; fallback POST ${endpoints.fallbackPath}: ${classified.message}`,
        endpoint: endpoints.fallbackPath,
        httpStatus: null,
        latencyMs: performance.now() - t0,
      });
    }

    if (fallbackResp.status >= 200 && fallbackResp.status < 300) {
      return persistAndBuild({
        verified: true,
        reason: 'ok_fallback',
        message: `Verified via POST ${endpoints.fallbackPath} (GET ${endpoints.primaryPath} returned HTTP ${primaryResp.status})`,
        endpoint: endpoints.fallbackPath,
        httpStatus: fallbackResp.status,
        latencyMs: performance.now() - t0,
      });
    }
    if (fallbackResp.status === 404 || fallbackResp.status === 405) {
      return persistAndBuild({
        verified: false,
        reason: 'endpoint_not_found',
        message: `Neither ${endpoints.primaryPath} (HTTP ${primaryResp.status}) nor ${endpoints.fallbackPath} (HTTP ${fallbackResp.status}) found; check baseUrl`,
        endpoint: endpoints.fallbackPath,
        httpStatus: fallbackResp.status,
        latencyMs: performance.now() - t0,
      });
    }
    if (fallbackResp.status === 400 || fallbackResp.status === 422) {
      return persistAndBuild({
        verified: false,
        reason: 'endpoint_rejected_payload',
        message: `GET ${endpoints.primaryPath} unsupported (HTTP ${primaryResp.status}); POST ${endpoints.fallbackPath} returned HTTP ${fallbackResp.status} (check model id or protocol)`,
        endpoint: endpoints.fallbackPath,
        httpStatus: fallbackResp.status,
        latencyMs: performance.now() - t0,
      });
    }
    const fbFail = classifyHttpFailure(fallbackResp.status, endpoints.fallbackPath);
    return persistAndBuild({
      verified: false,
      reason: fbFail.reason,
      message: fbFail.message,
      endpoint: endpoints.fallbackPath,
      httpStatus: fallbackResp.status,
      latencyMs: performance.now() - t0,
    });
  }

  const failed = classifyHttpFailure(primaryResp.status, endpoints.primaryPath);
  return persistAndBuild({
    verified: false,
    reason: failed.reason,
    message: failed.message,
    endpoint: endpoints.primaryPath,
    httpStatus: primaryResp.status,
    latencyMs: performance.now() - t0,
  });
}

// ════════════════════════════════════════════════════════════════════════════
//  #6098 Part 3: Cross-Runtime Bindings, Drift Detection & Batch Sync
// ════════════════════════════════════════════════════════════════════════════

interface BindingJoinRow {
  request_id: string;
  provider_revision: number | string;
  daemon_node_id: string;
  daemon_provider_id: string;
  created_at: number | string;
  target_kind: string | null;
  target_node_id: string | null;
  runtime: string | null;
  status: string | null;
  applied_revision: number | string | null;
  applied_at: number | string | null;
  last_error: string | null;
  snap_status: string | null;
  snap_observed_at: number | string | null;
  snap_error: string | null;
  node_alias: string | null;
  node_runtime: string | null;
  node_config_snapshot: string | null;
}

export interface HubProviderBindingView {
  target_id: string;
  target_kind: HubProviderTargetKind;
  runtime: string;
  alias: string | null;
  online: boolean;
  provider_revision: number;
  applied_revision: number | null;
  applied_at: number | null;
  status: HubProviderBindingStatus;
  last_error: string | null;
  last_request_id: string;
  last_attempted_at: number;
  drift: HubProviderDriftState;
}

function normalizeBindingStatus(raw: string | null | undefined): HubProviderBindingStatus {
  if (raw === 'succeeded' || raw === 'failed' || raw === 'expired') return raw;
  return 'pending';
}

function computeProviderBindings(
  networkId: string,
  providerId: string,
  currentRevision: number,
  enabled: boolean,
  isOnlineFn: (alias: string, netId: string) => boolean = hasSubscribers,
): HubProviderBindingView[] {
  const rows = db.all<BindingJoinRow>(
    `SELECT b.request_id, b.provider_revision, b.daemon_node_id, b.daemon_provider_id, b.created_at,
            b.target_kind, b.target_node_id, b.runtime, b.status, b.applied_revision, b.applied_at, b.last_error,
            s.status AS snap_status, s.observed_at AS snap_observed_at, s.error AS snap_error,
            n.alias AS node_alias, n.runtime AS node_runtime, n.config_snapshot AS node_config_snapshot
       FROM hub_provider_bindings b
       LEFT JOIN daemon_provider_snapshots s ON s.request_id = b.request_id
       LEFT JOIN nodes n ON n.network_id = b.network_id AND n.node_id = COALESCE(b.target_node_id, b.daemon_node_id)
      WHERE b.network_id = ?1 AND b.provider_id = ?2
      ORDER BY b.created_at ASC, b.request_id ASC`,
    networkId,
    providerId,
  );

  type NormalizedEntry = {
    requestId: string;
    targetId: string;
    targetKind: HubProviderTargetKind;
    runtime: string;
    alias: string | null;
    providerRevision: number;
    createdAt: number;
    status: HubProviderBindingStatus;
    appliedRevision: number | null;
    appliedAt: number | null;
    lastError: string | null;
  };

  const groups = new Map<string, NormalizedEntry[]>();
  for (const r of rows) {
    const targetKind: HubProviderTargetKind = r.target_kind === 'node' ? 'node' : 'daemon';
    const targetId = r.target_node_id || r.daemon_node_id;
    const runtime = targetKind === 'node'
      ? resolveNodeHubProviderRuntime(r.node_runtime, r.node_config_snapshot, r.runtime)
      : (r.runtime || 'codex-tui');
    const providerRevision = Number(r.provider_revision);
    const createdAt = Number(r.created_at);

    // For legacy Codex daemon rows whose binding columns were not yet updated,
    // reflect authoritative status from daemon_provider_snapshots.
    let effStatus = normalizeBindingStatus(r.status);
    let effAppliedAt = r.applied_at == null ? null : Number(r.applied_at);
    let effLastError = r.last_error ?? null;
    if (targetKind === 'daemon' && r.snap_status && effStatus === 'pending' && r.snap_status !== 'pending') {
      effStatus = normalizeBindingStatus(r.snap_status);
      if (effAppliedAt === null && r.snap_observed_at != null) effAppliedAt = Number(r.snap_observed_at);
      if (!effLastError && r.snap_error) effLastError = r.snap_error;
    }

    const effAppliedRev = effStatus === 'succeeded'
      ? Number(r.applied_revision ?? providerRevision)
      : (r.applied_revision == null ? null : Number(r.applied_revision));

    const key = `${targetKind}:${targetId}:${runtime}`;
    const list = groups.get(key) ?? [];
    list.push({
      requestId: r.request_id,
      targetId,
      targetKind,
      runtime,
      alias: r.node_alias ?? null,
      providerRevision,
      createdAt,
      status: effStatus,
      appliedRevision: effAppliedRev,
      appliedAt: effAppliedAt,
      lastError: effStatus === 'succeeded' ? null : effLastError,
    });
    groups.set(key, list);
  }

  const out: HubProviderBindingView[] = [];
  for (const entries of groups.values()) {
    const latest = entries[entries.length - 1]!;
    let latestSuccess: NormalizedEntry | null = null;
    for (const e of entries) {
      if (e.status === 'succeeded' && e.appliedRevision !== null) {
        if (
          !latestSuccess
          || e.appliedRevision > (latestSuccess.appliedRevision ?? -1)
          || (e.appliedRevision === latestSuccess.appliedRevision && (e.appliedAt ?? e.createdAt) >= (latestSuccess.appliedAt ?? latestSuccess.createdAt))
        ) {
          latestSuccess = e;
        }
      }
    }

    const appliedRevision = latestSuccess ? latestSuccess.appliedRevision : null;
    const appliedAt = latestSuccess ? (latestSuccess.appliedAt ?? latestSuccess.createdAt) : null;
    const drift: HubProviderDriftState = !enabled
      ? 'disabled_upstream'
      : (appliedRevision !== null && appliedRevision === currentRevision ? 'in_sync' : 'outdated');

    out.push({
      target_id: latest.targetId,
      target_kind: latest.targetKind,
      runtime: latest.runtime,
      alias: latest.alias,
      online: Boolean(latest.alias && isOnlineFn(latest.alias, networkId)),
      provider_revision: currentRevision,
      applied_revision: appliedRevision,
      applied_at: appliedAt,
      status: latest.status,
      last_error: latest.status === 'succeeded' ? null : latest.lastError,
      last_request_id: latest.requestId,
      last_attempted_at: latest.createdAt,
      drift,
    });
  }

  out.sort((a, b) =>
    a.target_kind.localeCompare(b.target_kind)
    || a.runtime.localeCompare(b.runtime)
    || a.target_id.localeCompare(b.target_id),
  );
  return out;
}

export function readHubProviderBindings(
  h: Human,
  providerId: string,
  opts: { hasOnlineSubscriber?: (alias: string, netId: string) => boolean } = {},
) {
  const refusal = auth(h, false);
  if (refusal) return refusal;
  if (!idValid(providerId)) return denied('invalid_hub_provider');
  const stored = row(h.networkId!, providerId);
  if (!stored) return denied('hub_provider_not_found');

  const config = JSON.parse(stored.config_json) as Config;
  const currentRevision = Number(stored.revision);
  const bindings = computeProviderBindings(
    h.networkId!,
    providerId,
    currentRevision,
    config.enabled,
    opts.hasOnlineSubscriber ?? hasSubscribers,
  );
  let inSync = 0;
  let outdated = 0;
  let disabledUpstream = 0;
  for (const b of bindings) {
    if (b.drift === 'in_sync') inSync++;
    else if (b.drift === 'disabled_upstream') disabledUpstream++;
    else outdated++;
  }
  return {
    ok: true as const,
    network_id: h.networkId!,
    provider_id: providerId,
    provider_revision: currentRevision,
    provider_enabled: config.enabled,
    summary: {
      total: bindings.length,
      in_sync: inSync,
      outdated,
      disabled_upstream: disabledUpstream,
    },
    bindings,
  };
}

export interface HubProviderSyncTargetReceipt {
  ok: boolean;
  targetId: string;
  targetKind: HubProviderTargetKind | 'unknown';
  runtime: string;
  status?: HubProviderBindingStatus;
  requestId?: string;
  appliedRevision?: number;
  error?: string;
}

function latestDaemonSnapshotRevision(networkId: string, daemonNodeId: string): number {
  const snap = db.get<{ snapshot_json: string | null }>(
    `SELECT snapshot_json FROM daemon_provider_snapshots
      WHERE network_id = ?1 AND daemon_node_id = ?2
        AND status = 'succeeded' AND request_id LIKE 'dps_%' AND snapshot_json IS NOT NULL
      ORDER BY observed_at DESC, created_at DESC LIMIT 1`,
    networkId,
    daemonNodeId,
  );
  if (!snap?.snapshot_json) return 0;
  try {
    const parsed = JSON.parse(snap.snapshot_json) as { revision?: unknown };
    if (typeof parsed.revision === 'number' && Number.isSafeInteger(parsed.revision) && parsed.revision >= 0) {
      return parsed.revision;
    }
  } catch {}
  return 0;
}

async function runWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

export async function syncHubProvider(
  h: Human,
  providerId: string,
  rawBody: unknown,
  opts: {
    signal?: AbortSignal | null;
    concurrency?: number;
    hasOnlineSubscriber?: (alias: string, netId: string) => boolean;
    pushDoorbell?: (alias: string, event: Record<string, unknown>, netId: string) => void;
    ttlMs?: number;
  } = {},
) {
  const refusal = auth(h, true);
  if (refusal) return refusal;
  if (!idValid(providerId)) return denied('invalid_hub_provider');

  const stored = row(h.networkId!, providerId);
  if (!stored) return denied('hub_provider_not_found');

  const config = JSON.parse(stored.config_json) as Config;
  if (!config.enabled) return denied('hub_provider_disabled');

  const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody))
    ? (rawBody as Record<string, unknown>)
    : {};

  let requestedTargetIds: string[] | null = null;
  if (body.targetIds !== undefined) {
    if (!Array.isArray(body.targetIds) || body.targetIds.length === 0 || body.targetIds.length > 100) {
      return denied('invalid_sync_targets');
    }
    const dedup = new Set<string>();
    for (const raw of body.targetIds) {
      if (typeof raw !== 'string' || !raw.trim() || raw.length > 200 || /[\s\x00-\x1f\x7f]/.test(raw)) {
        return denied('invalid_sync_targets');
      }
      dedup.add(raw.trim());
    }
    requestedTargetIds = [...dedup];
  }
  const force = body.force === true;
  const waitMs = clampOpenCodeV2ProviderWaitMs(body.waitMs, 10_000);

  let resolvedKey: string | null = null;
  try {
    resolvedKey = vaultGet(h.networkId!, stored.secret_key_ref);
  } catch (e) {
    if (e instanceof VaultError) return denied('vault_unavailable');
    return denied('vault_unavailable');
  }
  if (!resolvedKey || !resolvedKey.trim()) return denied('provider_key_missing');

  const currentRevision = Number(stored.revision);
  const allBindings = computeProviderBindings(
    h.networkId!,
    providerId,
    currentRevision,
    config.enabled,
    opts.hasOnlineSubscriber ?? hasSubscribers,
  );

  type SyncJob =
    | { kind: 'bound'; target: HubProviderBindingView }
    | { kind: 'missing'; targetId: string };

  const jobs: SyncJob[] = [];
  if (requestedTargetIds) {
    for (const tid of requestedTargetIds) {
      const matched = allBindings.filter((b) => b.target_id === tid);
      if (matched.length === 0) {
        jobs.push({ kind: 'missing', targetId: tid });
      } else {
        for (const m of matched) jobs.push({ kind: 'bound', target: m });
      }
    }
  } else {
    for (const b of allBindings) {
      if (force || b.drift === 'outdated') {
        jobs.push({ kind: 'bound', target: b });
      }
    }
  }

  const concurrency = Math.max(1, Math.min(8, Math.floor(opts.concurrency ?? 4)));
  const relayCaller: OpenCodeV2ProviderHumanCaller = {
    authCtx: {
      userId: h.userId!,
      networkId: null,
      tokenId: h.tokenId ?? null,
    },
    rawCredential: h.rawCredential ?? '',
    requestedNetworkId: h.networkId!,
  };

  const results = await runWithConcurrency(jobs, concurrency, async (job): Promise<HubProviderSyncTargetReceipt> => {
    if (job.kind === 'missing') {
      return {
        ok: false,
        targetId: job.targetId,
        targetKind: 'unknown',
        runtime: 'unknown',
        error: 'binding_not_found',
      };
    }
    const { target } = job;
    if (
      target.target_kind === 'node'
      && (
        target.runtime === 'opencode-v2'
        || target.runtime === 'claude-agent-sdk'
        || isCodexNodeHubProviderRuntime(target.runtime)
      )
    ) {
      const resolvedEndpoint = resolveHubProviderEndpointForRuntime(config, target.runtime);
      if (!resolvedEndpoint) {
        return {
          ok: false,
          targetId: target.target_id,
          targetKind: 'node',
          runtime: target.runtime,
          error: 'runtime_protocol_not_supported',
        };
      }
      const created = createOpenCodeV2ProviderRequest(
        relayCaller,
        target.target_id,
        { op: 'apply_hub_provider', hubProviderId: providerId },
        {
          ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
          ...(opts.hasOnlineSubscriber ? { hasOnlineSubscriber: opts.hasOnlineSubscriber } : {}),
          ...(opts.pushDoorbell ? { pushDoorbell: opts.pushDoorbell } : {}),
        },
      );
      if (!created.ok) {
        return {
          ok: false,
          targetId: target.target_id,
          targetKind: 'node',
          runtime: target.runtime,
          error: created.body.error,
        };
      }
      if (!created.terminal && waitMs > 0) {
        const remainingMs = Math.max(1, created.expiresAt - Date.now() + 25);
        await waitForOpenCodeV2ProviderResult(created.requestId, Math.min(waitMs, remainingMs), opts.signal);
      }
      const finalRead = readOpenCodeV2ProviderRequest(relayCaller, target.target_id, created.requestId);
      if (!finalRead.ok) {
        return {
          ok: false,
          targetId: target.target_id,
          targetKind: 'node',
          runtime: target.runtime,
          requestId: created.requestId,
          error: finalRead.body.error,
        };
      }
      const st = String(finalRead.body.status ?? 'pending') as HubProviderBindingStatus;
      if (st === 'succeeded') {
        return {
          ok: true,
          targetId: target.target_id,
          targetKind: 'node',
          runtime: target.runtime,
          status: 'succeeded',
          requestId: created.requestId,
          appliedRevision: currentRevision,
        };
      }
      if (st === 'pending' || st === 'in_progress' as any) {
        return {
          ok: true,
          targetId: target.target_id,
          targetKind: 'node',
          runtime: target.runtime,
          status: 'pending',
          requestId: created.requestId,
        };
      }
      const errObj = finalRead.body.error as { code?: string; message?: string } | undefined;
      return {
        ok: false,
        targetId: target.target_id,
        targetKind: 'node',
        runtime: target.runtime,
        status: st === 'expired' ? 'expired' : 'failed',
        requestId: created.requestId,
        error: errObj?.code ?? 'sync_failed',
      };
    }

    if (target.target_kind === 'daemon') {
      const daemonRev = latestDaemonSnapshotRevision(h.networkId!, target.target_id);
      const bound = bindHubProvider(h, {
        id: providerId,
        revision: currentRevision,
        daemon_node_id: target.target_id,
        daemon_revision: daemonRev,
        confirm: true,
      });
      if (!bound.ok) {
        return {
          ok: false,
          targetId: target.target_id,
          targetKind: 'daemon',
          runtime: target.runtime,
          error: bound.error,
        };
      }
      return {
        ok: true,
        targetId: target.target_id,
        targetKind: 'daemon',
        runtime: target.runtime,
        status: 'pending',
        requestId: bound.request_id,
      };
    }

    return {
      ok: false,
      targetId: target.target_id,
      targetKind: target.target_kind,
      runtime: target.runtime,
      error: 'runtime_sync_not_supported',
    };
  });

  let succeeded = 0;
  let queued = 0;
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    else if (r.status === 'succeeded') succeeded++;
    else queued++;
  }

  const response = {
    ok: failed === 0,
    network_id: h.networkId!,
    provider_id: providerId,
    provider_revision: currentRevision,
    summary: {
      requested: results.length,
      succeeded,
      queued,
      failed,
    },
    results,
  };
  rejectIfSecretLeaked(JSON.stringify(response), [resolvedKey]);
  return response;
}
