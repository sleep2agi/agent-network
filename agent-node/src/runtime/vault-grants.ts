// ANet Hub 密钥授权与分发 Phase 2/3 — 节点侧独立 `vault-grants.json` 原子同步、高敏纯内存态（memory_only）与 X25519 信封解密。
//
// 安全边界：
//   1. 与 `node-secrets.json` / `scoped-secrets.json` 完全物理分文件隔离：Hub 轮换或吊销绝不覆盖或误删本地手配密钥；
//   2. `delivery_mode === 'memory_only'` 密钥绝不落盘，仅驻留进程内存；若此前曾落盘，升级为 memory_only 时立刻从磁盘擦除；
//   3. 进程内生成一次性 X25519 公私钥对（私钥永不落盘），拉取时附带公钥，Hub 端到端信封加密回传，防止中间代理窥探；
//   4. 严格排他锁 (.vault-grants.lock, 0600) + 原子写盘 (atomicWriteJson) + 单调版本防倒退；
//   5. 向上游仅汇报 { grant_id, env_name, version, delivery_mode } 摘要与 activation 状态，绝不回传、不打日志任何密钥明文；
//   6. 连接旧版 Hub 时（不支持 local_grants）静默降级无报错。
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './config-apply.js';
import {
  readMemoryVaultGrantsRecords,
  readVaultGrantsRecords,
  scopedSecretJson,
  setMemoryVaultGrantsRecords,
  type VaultGrantLocalEntry,
} from '../shared/scoped-secret-env.js';
import { validScopedSecretKey } from '../shared/scoped-secret-contract.js';
import { isValidSecretActivation, type SecretActivation } from './hot-secrets.js';
import {
  generateNodeEnvelopeKeypair,
  openSecretEnvelope,
  type NodeEnvelopeKeypair,
  type SealedSecretEnvelope,
} from './secret-envelope.js';
import { normalizeNetworkId, persistMissingConfigNetworkId } from './resolved-network-id.js';

export type SecretDeliveryMode = 'disk_0600' | 'memory_only';

export interface VaultGrantUpsertWire {
  grant_id: string;
  vault_key: string;
  env_name: string;
  version: number;
  fingerprint?: string | null;
  delivery_mode?: SecretDeliveryMode;
  value?: string;
  sealed?: SealedSecretEnvelope;
}

export interface VaultGrantDeleteWire {
  grant_id: string;
  env_name: string;
}

export interface VaultGrantApplySummary {
  applied: Array<{ grant_id: string; env_name: string; version: number; delivery_mode: SecretDeliveryMode }>;
  deleted: Array<{ grant_id: string; env_name: string }>;
  failed: Array<{ grant_id: string; env_name: string; error: string }>;
}

let processEnvelopeKeypair: NodeEnvelopeKeypair | null = null;
export function getProcessEnvelopeKeypair(): NodeEnvelopeKeypair {
  if (!processEnvelopeKeypair) processEnvelopeKeypair = generateNodeEnvelopeKeypair();
  return processEnvelopeKeypair;
}

export function listLocalVaultGrantState(
  nodeDir: string,
): Array<{ grant_id: string; env_name: string; version: number; delivery_mode: SecretDeliveryMode }> {
  const disk = readVaultGrantsRecords(nodeDir);
  const mem = readMemoryVaultGrantsRecords(nodeDir);
  const merged = new Map<string, { grant_id: string; env_name: string; version: number; delivery_mode: SecretDeliveryMode }>();
  for (const [env_name, rec] of Object.entries(disk)) {
    merged.set(env_name, { grant_id: rec.grant_id, env_name, version: rec.version, delivery_mode: 'disk_0600' });
  }
  for (const [env_name, rec] of Object.entries(mem)) {
    merged.set(env_name, { grant_id: rec.grant_id, env_name, version: rec.version, delivery_mode: 'memory_only' });
  }
  return [...merged.values()].sort((a, b) => a.env_name.localeCompare(b.env_name));
}

const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 35_000];
const PROCESS_BOOT_ID: string = randomUUID();
// No 64-key truncation: dropping tail names on authoritative replace would break OpenCode
// restart degradation for keys beyond index 64. Only treat extreme counts as truncated/merge-only.
const REVOKED_KEY_AUTHORITATIVE_CAP = 4096;
export const REVOKED_VAULT_KEYS_FILE = 'revoked-vault-keys.json';
const REVOKED_KEY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Read the 0600 list of env var names previously revoked from this node's vault grants (names only, never values). */
export function readRevokedVaultKeyNames(nodeDir: string): string[] {
  if (!nodeDir) return [];
  const path = join(nodeDir, REVOKED_VAULT_KEYS_FILE);
  try {
    const parsed = scopedSecretJson(path);
    if (!parsed || parsed.schema !== 1 || !Array.isArray(parsed.keys)) return [];
    const filtered: string[] = (parsed.keys as unknown[]).filter(
      (k): k is string => typeof k === 'string' && REVOKED_KEY_NAME_RE.test(k),
    );
    return [...new Set<string>(filtered)].sort();
  } catch {
    return [];
  }
}

function writeRevokedVaultKeyNames(nodeDir: string, keys: ReadonlySet<string>): void {
  const path = join(nodeDir, REVOKED_VAULT_KEYS_FILE);
  const sorted = [...keys].filter((k) => REVOKED_KEY_NAME_RE.test(k)).sort();
  try {
    if (sorted.length === 0) {
      if (existsSync(path)) unlinkSync(path);
      return;
    }
    atomicWriteJson(path, { schema: 1, updated_at: Date.now(), keys: sorted });
  } catch {
    /* best-effort metadata: never fail grant persistence */
  }
}

export interface ReconcileRevokedVaultKeyNamesOptions {
  /** Env names deleted in the same sync response — ALWAYS retained locally even if Hub omitted them. */
  preserveKeys?: Iterable<string>;
  /** Env names actively applied in the same sync response — cleared from local revoked cache. */
  removeKeys?: Iterable<string>;
  /** When true (or when Hub's list hits the safety cap), merge instead of authoritatively replacing local cache. */
  truncated?: boolean;
}

/**
 * Reconcile local `revoked-vault-keys.json` against the Hub's `revoked_env_names` snapshot:
 * - Normal non-truncated response: authoritative replace with `hubRevokedNames`, ALWAYS retaining
 *   any `preserveKeys` deleted in the same sync response (defense-in-depth against incomplete Hub lists),
 *   and clearing any `removeKeys` actively applied in the same response.
 * - Truncated response (`truncated === true` or hitting safety cap): merge with existing disk entries
 *   instead of dropping tail names.
 * - Passing `[]` (with no `preserveKeys` and not truncated) clears the local cache (e.g. after re-grant).
 * - Offline/timeout syncs MUST NOT call this so the local cache remains available as an offline fallback.
 */
export function reconcileRevokedVaultKeyNames(
  nodeDir: string,
  hubRevokedNames: readonly string[],
  opts: ReconcileRevokedVaultKeyNamesOptions = {},
): string[] {
  const validHub = hubRevokedNames.filter(
    (k): k is string => typeof k === 'string' && REVOKED_KEY_NAME_RE.test(k),
  );
  const isTruncated = Boolean(opts.truncated) || validHub.length >= REVOKED_KEY_AUTHORITATIVE_CAP;
  const merged = new Set<string>(isTruncated && nodeDir ? readRevokedVaultKeyNames(nodeDir) : []);
  for (const k of validHub) merged.add(k);
  const activeApplied = new Set<string>();
  if (opts.removeKeys) {
    for (const k of opts.removeKeys) {
      if (typeof k === 'string' && REVOKED_KEY_NAME_RE.test(k)) {
        activeApplied.add(k);
        merged.delete(k);
      }
    }
  }
  if (opts.preserveKeys) {
    for (const k of opts.preserveKeys) {
      if (typeof k === 'string' && REVOKED_KEY_NAME_RE.test(k) && !activeApplied.has(k)) {
        merged.add(k);
      }
    }
  }
  const normalized = [...merged].sort();
  if (nodeDir) {
    writeRevokedVaultKeyNames(nodeDir, new Set(normalized));
  }
  return normalized;
}

export function getProcessBootId(): string {
  return PROCESS_BOOT_ID;
}

function isPidDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e: any) {
    // EPERM means process exists but owned by another user; ESRCH means dead.
    return e?.code === 'ESRCH';
  }
}

function isLockStale(lockPath: string, staleMs: number, currentBootId: string): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { pid?: unknown; boot_id?: unknown; created_at?: unknown };
        if (typeof parsed.pid === 'number' && isPidDead(parsed.pid)) return true;
        // Same PID across container restart carries a different boot_id -> immediately stale.
        if (
          typeof parsed.pid === 'number'
          && parsed.pid === process.pid
          && typeof parsed.boot_id === 'string'
          && parsed.boot_id.length > 0
          && parsed.boot_id !== currentBootId
        ) {
          return true;
        }
        if (typeof parsed.created_at === 'number' && Date.now() - parsed.created_at > staleMs) return true;
        return false;
      } catch {
        // Malformed lock content (e.g. truncated crash write): fall back to mtime check.
      }
    }
    const st = statSync(lockPath);
    return Date.now() - st.mtimeMs > staleMs;
  } catch (e: any) {
    return e?.code === 'ENOENT';
  }
}

function acquireVaultGrantsLock(
  lockPath: string,
  staleMs = DEFAULT_LOCK_STALE_MS,
  bootId: string = PROCESS_BOOT_ID,
): number {
  const payload = JSON.stringify({ pid: process.pid, boot_id: bootId, created_at: Date.now() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, payload, 'utf8');
      } catch { /* best-effort metadata inside lock file */ }
      return fd;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      if (attempt === 0 && isLockStale(lockPath, staleMs, bootId)) {
        try { unlinkSync(lockPath); } catch { /* raced with another cleaner */ }
        continue;
      }
      throw Error('vault_grants_lock_busy');
    }
  }
  throw Error('vault_grants_lock_busy');
}

export function operateVaultGrants(
  nodeDir: string,
  diff: { upserts?: VaultGrantUpsertWire[]; deletes?: VaultGrantDeleteWire[] },
  opts: { lockStaleMs?: number; bootId?: string; networkId?: string } = {},
): VaultGrantApplySummary {
  const configPath = join(nodeDir, 'config.json');
  const config = scopedSecretJson(configPath);
  const configNetId = normalizeNetworkId(config?.network_id);
  const fallbackNetId = normalizeNetworkId(opts.networkId);
  if (!config?.node_id) throw Error('invalid_node_identity');
  // Strict authority: if config.json already pins network_id, refuse any conflicting override.
  if (configNetId && fallbackNetId && configNetId !== fallbackNetId) throw Error('invalid_node_identity');
  const effectiveNetworkId = configNetId || fallbackNetId;
  if (!effectiveNetworkId) throw Error('invalid_node_identity');

  const upserts = Array.isArray(diff.upserts) ? diff.upserts : [];
  const deletes = Array.isArray(diff.deletes) ? diff.deletes : [];
  if (upserts.length === 0 && deletes.length === 0) {
    return { applied: [], deleted: [], failed: [] };
  }

  const lock = join(nodeDir, '.vault-grants.lock');
  const fd = acquireVaultGrantsLock(lock, opts.lockStaleMs ?? DEFAULT_LOCK_STALE_MS, opts.bootId ?? PROCESS_BOOT_ID);
  try {
    const diskGrants: Record<string, VaultGrantLocalEntry> = { ...readVaultGrantsRecords(nodeDir) };
    const memGrants: Record<string, VaultGrantLocalEntry> = { ...readMemoryVaultGrantsRecords(nodeDir) };
    const applied: Array<{ grant_id: string; env_name: string; version: number; delivery_mode: SecretDeliveryMode }> = [];
    const deleted: Array<{ grant_id: string; env_name: string }> = [];
    const failed: Array<{ grant_id: string; env_name: string; error: string }> = [];
    let diskMutated = false;
    let memMutated = false;

    for (const del of deletes) {
      if (!del || typeof del.env_name !== 'string' || !validScopedSecretKey(del.env_name)) continue;
      const existingDisk = diskGrants[del.env_name];
      const existingMem = memGrants[del.env_name];
      if (existingDisk) {
        delete diskGrants[del.env_name];
        diskMutated = true;
      }
      if (existingMem) {
        delete memGrants[del.env_name];
        memMutated = true;
      }
      deleted.push({ grant_id: del.grant_id || existingMem?.grant_id || existingDisk?.grant_id || '', env_name: del.env_name });
    }

    for (const up of upserts) {
      if (!up || typeof up.env_name !== 'string' || !validScopedSecretKey(up.env_name)
        || typeof up.grant_id !== 'string' || !up.grant_id || up.grant_id.length > 120
        || typeof up.vault_key !== 'string' || !validScopedSecretKey(up.vault_key)
        || !Number.isSafeInteger(up.version) || up.version < 1
        || typeof up.value !== 'string' || !up.value || Buffer.byteLength(up.value) > 8192 || up.value.includes('\0')) {
        if (up?.grant_id && up?.env_name) {
          failed.push({ grant_id: String(up.grant_id), env_name: String(up.env_name), error: 'invalid_grant_payload' });
        }
        continue;
      }
      const mode: SecretDeliveryMode = up.delivery_mode === 'memory_only' ? 'memory_only' : 'disk_0600';
      const existing = memGrants[up.env_name] ?? diskGrants[up.env_name];
      // Monotonic version guard: never downgrade an existing grant_id with an older version.
      if (existing && existing.grant_id === up.grant_id && up.version < existing.version) {
        continue;
      }
      const totalKeys = new Set([...Object.keys(diskGrants), ...Object.keys(memGrants)]).size;
      if (!existing && totalKeys >= 128) {
        failed.push({ grant_id: up.grant_id, env_name: up.env_name, error: 'vault_grants_limit' });
        continue;
      }

      const entry: VaultGrantLocalEntry = {
        grant_id: up.grant_id,
        vault_key: up.vault_key,
        version: up.version,
        ...(typeof up.fingerprint === 'string' ? { fingerprint: up.fingerprint } : {}),
        delivery_mode: mode,
        value: up.value,
      };

      if (mode === 'memory_only') {
        // High-sensitivity: NEVER persist to disk; actively evict any prior disk copy!
        memGrants[up.env_name] = entry;
        memMutated = true;
        if (diskGrants[up.env_name]) {
          delete diskGrants[up.env_name];
          diskMutated = true;
        }
      } else {
        diskGrants[up.env_name] = entry;
        diskMutated = true;
        if (memGrants[up.env_name]) {
          delete memGrants[up.env_name];
          memMutated = true;
        }
      }
      applied.push({ grant_id: up.grant_id, env_name: up.env_name, version: up.version, delivery_mode: mode });
    }

    if (memMutated) {
      setMemoryVaultGrantsRecords(nodeDir, memGrants);
    }

    if (diskMutated) {
      const path = join(nodeDir, 'vault-grants.json');
      if (Object.keys(diskGrants).length === 0) {
        if (existsSync(path)) unlinkSync(path);
      } else {
        if (!configNetId) {
          persistMissingConfigNetworkId(configPath, config.node_id, effectiveNetworkId);
        }
        atomicWriteJson(path, {
          schema: 1,
          node_id: config.node_id,
          network_id: effectiveNetworkId,
          updated_at: Date.now(),
          grants: diskGrants,
        });
        readVaultGrantsRecords(nodeDir);
      }
    }

    if (deleted.length > 0 || applied.length > 0) {
      const revokedSet = new Set<string>(readRevokedVaultKeyNames(nodeDir));
      let revokedChanged = false;
      for (const d of deleted) {
        if (REVOKED_KEY_NAME_RE.test(d.env_name) && !revokedSet.has(d.env_name)) {
          revokedSet.add(d.env_name);
          revokedChanged = true;
        }
      }
      for (const a of applied) {
        if (revokedSet.delete(a.env_name)) {
          revokedChanged = true;
        }
      }
      if (revokedChanged) {
        writeRevokedVaultKeyNames(nodeDir, revokedSet);
      }
    }

    return { applied, deleted, failed };
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}

type ReconcileDeps = {
  callCommHub: (name: string, args: Record<string, unknown>) => Promise<any>;
  nodeDir: string;
  nodeId: string;
  networkId: string;
  warn: (text: string) => void;
  envelopeKeypair?: NodeEnvelopeKeypair;
  bootId?: string;
  retryDelaysMs?: readonly number[];
  /** When returning true, Hub must NOT auto-converge prior revoked grants to `revoked_cleaned`. */
  hasLiveOrphanChild?: () => boolean;
  /** Called with Hub's authoritative revoked key list (including `[]`) whenever Hub returns `revoked_env_names`. */
  onRevokedEnvNames?: (names: string[]) => void;
  onSecretChanged?: (info: { action: 'put' | 'delete'; key?: string }) => Promise<SecretActivation> | SecretActivation;
  /**
   * Used by `preStartSyncVaultGrants` when timeout fires AFTER `operateVaultGrants`
   * has already persisted to disk/RAM: remaining (and straddling) callbacks switch to
   * live `applyAfterPersist` instead of aborting or claiming pre-start `hot_applied`.
   */
  onSecretChangedAfterTimeout?: (info: { action: 'put' | 'delete'; key?: string }) => Promise<SecretActivation> | SecretActivation;
};

export type VaultGrantsSyncOutcome = 'synced' | 'unreachable' | 'timeout' | 'skipped';

type PendingFailedCallback =
  | { action: 'put'; grant_id: string; env_name: string; version: number; delivery_mode: SecretDeliveryMode }
  | { action: 'delete'; grant_id: string; env_name: string };

type RunningReconcileState = {
  again: boolean;
  aborted: boolean;
  persisted: boolean;
  timedOutAfterPersist: boolean;
  disableRetry: boolean;
  deps: ReconcileDeps;
  promise: Promise<void>;
};

const running = new Map<string, RunningReconcileState>();
const legacyArraySyncScopes = new Set<string>();
const pendingIdleAcks = new Map<string, {
  applied: Array<{ grant_id: string; env_name: string; version: number; delivery_mode?: SecretDeliveryMode }>;
  deleted: Array<{ grant_id: string; env_name: string }>;
}>();
const pendingFailedCallbacks = new Map<string, PendingFailedCallback[]>();
const retryBackoff = new Map<string, { attempt: number; timer: ReturnType<typeof setTimeout> | null }>();

function clearRetrySchedule(scopeKey: string): void {
  const entry = retryBackoff.get(scopeKey);
  if (entry?.timer) clearTimeout(entry.timer);
  retryBackoff.delete(scopeKey);
}

function scheduleRetryReconcile(scopeKey: string, deps: ReconcileDeps): void {
  const delays = deps.retryDelaysMs && deps.retryDelaysMs.length > 0 ? deps.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
  const cur = retryBackoff.get(scopeKey) ?? { attempt: 0, timer: null };
  if (cur.timer) return; // Already scheduled
  if (cur.attempt >= delays.length) return;
  const delayMs = delays[cur.attempt];
  cur.attempt += 1;
  cur.timer = setTimeout(() => {
    const latest = retryBackoff.get(scopeKey);
    if (latest) latest.timer = null;
    void reconcileVaultGrants(deps);
  }, delayMs);
  cur.timer.unref?.();
  retryBackoff.set(scopeKey, cur);
}

/**
 * Called right after `hotSecretsController.flushPendingOnIdle()` succeeds so previously
 * deferred (`hot_pending_idle`) upserts & deletions upgrade on the Hub to `hot_applied`.
 */
export async function flushPendingVaultGrantAcks(deps: {
  callCommHub: (name: string, args: Record<string, unknown>) => Promise<any>;
  networkId: string;
  nodeId: string;
  warn: (text: string) => void;
  bootId?: string;
}): Promise<boolean> {
  const scopeKey = JSON.stringify([deps.networkId, deps.nodeId]);
  const queued = pendingIdleAcks.get(scopeKey);
  if (!queued || (queued.applied.length === 0 && queued.deleted.length === 0)) return false;
  pendingIdleAcks.delete(scopeKey);
  try {
    await deps.callCommHub('ack_daemon_provider_snapshot', {
      request_id: 'sgr_ack',
      snapshot: {
        boot_id: deps.bootId ?? PROCESS_BOOT_ID,
        applied: queued.applied.map(a => ({ ...a, activation: 'hot_applied' as const })),
        deleted: queued.deleted.map(d => ({ ...d, activation: 'hot_applied' as const })),
      },
    });
    return true;
  } catch {
    // Re-queue on transient failure without clobbering items added while awaiting.
    const current = pendingIdleAcks.get(scopeKey);
    if (current) {
      pendingIdleAcks.set(scopeKey, {
        applied: [...queued.applied, ...current.applied],
        deleted: [...queued.deleted, ...current.deleted],
      });
    } else {
      pendingIdleAcks.set(scopeKey, queued);
    }
    deps.warn('[vault-grants] deferred idle ack unconfirmed');
    return false;
  }
}

function reconcileVaultGrantsInternal(
  deps: ReconcileDeps,
  internalOpts: { disableRetry?: boolean; onState?: (state: RunningReconcileState) => void } = {},
): Promise<void> {
  const scopeKey = JSON.stringify([deps.networkId, deps.nodeId]);
  const existing = running.get(scopeKey);
  if (existing && !existing.aborted) {
    // Always refresh `existing.deps` to the newest live caller so a trailing coalesced
    // pass or retry never inherits stale pre-start callbacks (Repro JB), and re-enable
    // retry scheduling whenever a live (non-disableRetry) caller joins.
    existing.deps = deps;
    if (!internalOpts.disableRetry) existing.disableRetry = false;
    existing.again = true;
    return existing.promise;
  }
  const state: RunningReconcileState = {
    again: false,
    aborted: false,
    persisted: false,
    timedOutAfterPersist: false,
    disableRetry: Boolean(internalOpts.disableRetry),
    deps,
    promise: Promise.resolve(),
  };
  internalOpts.onState?.(state);
  state.promise = (async () => {
    do {
      if (state.aborted) return;
      state.again = false;
      state.persisted = false;
      state.timedOutAfterPersist = false;
      const curDeps = state.deps;
      const bootId = curDeps.bootId ?? PROCESS_BOOT_ID;
      let needsRetry = false;
      let localState: Array<{ grant_id: string; env_name: string; version: number; delivery_mode: SecretDeliveryMode }>;
      try {
        localState = listLocalVaultGrantState(curDeps.nodeDir);
      } catch {
        curDeps.warn('[vault-grants] local store validation failed; skipping sync');
        return;
      }

      const keypair = curDeps.envelopeKeypair ?? getProcessEnvelopeKeypair();
      const liveOrphan = curDeps.hasLiveOrphanChild?.() === true;
      let syncRes: any;
      let usedLegacyArrayFallback = false;
      try {
        if (legacyArraySyncScopes.has(scopeKey)) {
          usedLegacyArrayFallback = true;
          syncRes = await curDeps.callCommHub('pull_daemon_provider_snapshots', {
            local_grants: localState,
          });
        } else {
          syncRes = await curDeps.callCommHub('pull_daemon_provider_snapshots', {
            local_grants: {
              state: localState,
              pubkey: keypair.publicKeyB64,
              boot_id: bootId,
              ...(liveOrphan ? { has_live_orphan_child: true } : {}),
            },
          });
          if (state.aborted) return;
          // Progressive backward compatibility: a Phase 2 Hub only recognizes plain array `local_grants`
          // and falls through to provider snapshot pull (no upserts/deletes) on an object payload.
          if (syncRes?.ok && !Array.isArray(syncRes.upserts) && !Array.isArray(syncRes.deletes)) {
            const fallback = await curDeps.callCommHub('pull_daemon_provider_snapshots', {
              local_grants: localState,
            });
            if (state.aborted) return;
            if (fallback?.ok && (Array.isArray(fallback.upserts) || Array.isArray(fallback.deletes))) {
              legacyArraySyncScopes.add(scopeKey);
              usedLegacyArrayFallback = true;
              syncRes = fallback;
            }
          }
        }
      } catch {
        // Older Hubs do not know local_grants; degrade silently.
        return;
      }
      if (state.aborted) return;
      if (!syncRes?.ok || (!Array.isArray(syncRes.upserts) && !Array.isArray(syncRes.deletes))) return;
      const rawUpserts: VaultGrantUpsertWire[] = Array.isArray(syncRes.upserts) ? syncRes.upserts : [];
      const deletes: VaultGrantDeleteWire[] = Array.isArray(syncRes.deletes) ? syncRes.deletes : [];
      const hubRevokedEnvNames: string[] | null = Array.isArray(syncRes.revoked_env_names)
        ? syncRes.revoked_env_names.filter((x: unknown): x is string => typeof x === 'string' && x.length > 0)
        : null;
      const hubRevokedTruncated = syncRes.revoked_env_names_truncated === true;

      const queuedCallbacks = pendingFailedCallbacks.get(scopeKey) ?? [];
      if (rawUpserts.length === 0 && deletes.length === 0 && queuedCallbacks.length === 0) {
        if (hubRevokedEnvNames !== null) {
          const normalized = reconcileRevokedVaultKeyNames(curDeps.nodeDir, hubRevokedEnvNames, {
            truncated: hubRevokedTruncated,
          });
          state.deps.onRevokedEnvNames?.(normalized);
        }
        clearRetrySchedule(scopeKey);
        return;
      }
      // P2-V: When a brand-new Hub diff arrives after a prior retry cycle exhausted, reset retry budget.
      if (rawUpserts.length > 0 || deletes.length > 0) {
        const prevRetry = retryBackoff.get(scopeKey);
        if (prevRetry && !prevRetry.timer && prevRetry.attempt > 0) {
          prevRetry.attempt = 0;
        }
      }

      // Unseal X25519 envelopes in RAM before applying.
      // P2-9: When Phase 3 Hub advertised `sealed: true` (non-fallback path), refuse unsealed plaintext upserts.
      const requireSealed = !usedLegacyArrayFallback && syncRes.sealed === true;
      const decryptFailed: Array<{ grant_id: string; env_name: string; error: string }> = [];
      const upserts: VaultGrantUpsertWire[] = [];
      for (const up of rawUpserts) {
        if (up?.sealed) {
          try {
            const ctx = `${curDeps.networkId}|${curDeps.nodeId}|${up.grant_id}|${up.version}`;
            const plain = openSecretEnvelope(up.sealed, keypair.privateKey, ctx);
            upserts.push({ ...up, value: plain, sealed: undefined });
          } catch {
            decryptFailed.push({
              grant_id: String(up.grant_id ?? ''),
              env_name: String(up.env_name ?? ''),
              error: 'envelope_decrypt_failed',
            });
          }
        } else if (requireSealed) {
          decryptFailed.push({
            grant_id: String(up?.grant_id ?? ''),
            env_name: String(up?.env_name ?? ''),
            error: 'envelope_required',
          });
        } else {
          upserts.push(up);
        }
      }

      if (state.aborted) return;

      let summary: VaultGrantApplySummary = { applied: [], deleted: [], failed: [] };
      if (upserts.length > 0 || deletes.length > 0) {
        try {
          summary = operateVaultGrants(curDeps.nodeDir, { upserts, deletes }, { bootId, networkId: curDeps.networkId });
        } catch (e: any) {
          if (state.aborted) return;
          const errCode = typeof e?.message === 'string' && e.message.trim() ? e.message.trim().slice(0, 80) : 'vault_grants_persist_failed';
          curDeps.warn(`[vault-grants] failed to persist synced grants: ${errCode}`);
          // P1-4 & P1-3 (Repro D3): Actively report failure to Hub AND schedule backoff retry!
          const persistFailed = [
            ...decryptFailed,
            ...upserts.map(u => ({ grant_id: String(u.grant_id ?? ''), env_name: String(u.env_name ?? ''), error: errCode })),
            ...deletes.map(d => ({ grant_id: String(d.grant_id ?? ''), env_name: String(d.env_name ?? ''), error: errCode })),
          ].filter(x => x.grant_id);
          if (persistFailed.length > 0 && !state.aborted) {
            await curDeps.callCommHub('ack_daemon_provider_snapshot', {
              request_id: 'sgr_ack',
              snapshot: { boot_id: bootId, applied: [], deleted: [], failed: persistFailed },
            }).catch(() => curDeps.warn('[vault-grants] failed-ack unconfirmed'));
          }
          if (!state.disableRetry && !state.aborted) {
            scheduleRetryReconcile(scopeKey, state.deps);
          }
          return;
        }
      }
      if (state.aborted) return;
      // Grants are now persisted to disk/RAM (or already persisted in a prior pass):
      // a subsequent pre-start timeout MUST NOT abort remaining callbacks or drop ACK.
      state.persisted = true;
      if (hubRevokedEnvNames !== null) {
        // Defense-in-depth (Layer 2): ALWAYS retain env names deleted in this same response
        // even if Hub's `revoked_env_names` omitted them, and only clear keys actively applied.
        const preserveKeys = new Set<string>([
          ...deletes.map((d) => d.env_name),
          ...summary.deleted.map((d) => d.env_name),
        ]);
        const removeKeys = new Set<string>(summary.applied.map((a) => a.env_name));
        const normalized = reconcileRevokedVaultKeyNames(curDeps.nodeDir, hubRevokedEnvNames, {
          preserveKeys,
          removeKeys,
          truncated: hubRevokedTruncated,
        });
        state.deps.onRevokedEnvNames?.(normalized);
      }
      const allFailed = [...decryptFailed, ...summary.failed];

      const ackApplied: Array<{ grant_id: string; env_name: string; version: number; delivery_mode?: SecretDeliveryMode; activation: SecretActivation }> = [];
      const ackDeleted: Array<{ grant_id: string; env_name: string; activation: SecretActivation }> = [];
      const idleQueue = pendingIdleAcks.get(scopeKey) ?? { applied: [], deleted: [] };
      let idleQueued = false;

      // Merge any previously failed runtime callbacks (e.g. hot_delete_failed where disk already cleared)
      // with newly persisted items so retries converge even with zero disk diff!
      const newGrantIds = new Set([
        ...summary.applied.map(a => a.grant_id),
        ...summary.deleted.map(d => d.grant_id),
      ]);
      const replayPut = queuedCallbacks.filter((c): c is Extract<PendingFailedCallback, { action: 'put' }> => c.action === 'put' && !newGrantIds.has(c.grant_id));
      const replayDel = queuedCallbacks.filter((c): c is Extract<PendingFailedCallback, { action: 'delete' }> => c.action === 'delete' && !newGrantIds.has(c.grant_id));
      const nextFailedCallbacks: PendingFailedCallback[] = [];

      const invokeSecretCallback = async (
        action: 'put' | 'delete',
        envName: string,
      ): Promise<SecretActivation> => {
        let activation: SecretActivation = 'next_start';
        const startedAfterTimeout = state.timedOutAfterPersist;
        const resolveLiveCb = () =>
          state.deps.onSecretChangedAfterTimeout
            ?? (state.deps !== curDeps ? state.deps.onSecretChanged : undefined);
        const cb = startedAfterTimeout ? resolveLiveCb() : state.deps.onSecretChanged;
        if (!cb) return activation;
        const act = await cb({ action, key: envName });
        if (state.aborted) return activation;
        if (isValidSecretActivation(act)) activation = act;
        // If pre-start timeout fired WHILE this pre-start callback was awaiting,
        // do not trust a stale pre-start `hot_applied` — switch to post-timeout live
        // activation (`applyAfterPersist`) or fail closed to `next_start`.
        if (!startedAfterTimeout && state.timedOutAfterPersist) {
          const liveCb = resolveLiveCb();
          if (liveCb) {
            if (liveCb !== cb) {
              const liveAct = await liveCb({ action, key: envName });
              if (state.aborted) return activation;
              activation = isValidSecretActivation(liveAct) ? liveAct : 'next_start';
            }
          } else if (activation === 'hot_applied') {
            activation = 'next_start';
          }
        }
        return activation;
      };

      for (const item of [...replayPut, ...summary.applied]) {
        if (state.aborted) return;
        let activation: SecretActivation = 'next_start';
        try {
          activation = await invokeSecretCallback('put', item.env_name);
          if (state.aborted) return;
        } catch {
          if (state.aborted) return;
          curDeps.warn('[vault-grants] hot activation failed; reporting failure and scheduling retry');
          allFailed.push({ grant_id: item.grant_id, env_name: item.env_name, error: 'hot_apply_failed' });
          nextFailedCallbacks.push({ action: 'put', grant_id: item.grant_id, env_name: item.env_name, version: item.version, delivery_mode: item.delivery_mode });
          needsRetry = true;
          continue;
        }
        if (activation === 'hot_pending_idle') {
          idleQueue.applied = idleQueue.applied.filter(a => a.grant_id !== item.grant_id);
          idleQueue.deleted = idleQueue.deleted.filter(d => d.grant_id !== item.grant_id);
          idleQueue.applied.push({ grant_id: item.grant_id, env_name: item.env_name, version: item.version, delivery_mode: item.delivery_mode });
          idleQueued = true;
        }
        ackApplied.push({
          grant_id: item.grant_id,
          env_name: item.env_name,
          version: item.version,
          delivery_mode: item.delivery_mode,
          activation,
        });
      }
      for (const item of [...replayDel, ...summary.deleted]) {
        if (state.aborted) return;
        let activation: SecretActivation = 'next_start';
        try {
          activation = await invokeSecretCallback('delete', item.env_name);
          if (state.aborted) return;
        } catch {
          if (state.aborted) return;
          // P1-2 & P1-3: Do NOT falsely ACK deletion when runtime process cleanup threw; queue for retry!
          curDeps.warn('[vault-grants] hot delete failed; reporting failure and scheduling retry');
          allFailed.push({ grant_id: item.grant_id, env_name: item.env_name, error: 'hot_delete_failed' });
          nextFailedCallbacks.push({ action: 'delete', grant_id: item.grant_id, env_name: item.env_name });
          needsRetry = true;
          continue;
        }
        // Fail-closed: if a prior-boot orphan resident child is still alive, never claim hot_applied cleanup.
        if (state.deps.hasLiveOrphanChild?.() === true && activation === 'hot_applied') {
          activation = 'next_start';
        }
        if (activation === 'hot_pending_idle') {
          idleQueue.applied = idleQueue.applied.filter(a => a.grant_id !== item.grant_id);
          idleQueue.deleted = idleQueue.deleted.filter(d => d.grant_id !== item.grant_id);
          idleQueue.deleted.push({ grant_id: item.grant_id, env_name: item.env_name });
          idleQueued = true;
        }
        ackDeleted.push({ grant_id: item.grant_id, env_name: item.env_name, activation });
      }
      if (state.aborted) return;
      if (idleQueued) pendingIdleAcks.set(scopeKey, idleQueue);
      if (nextFailedCallbacks.length > 0) pendingFailedCallbacks.set(scopeKey, nextFailedCallbacks);
      else pendingFailedCallbacks.delete(scopeKey);

      await state.deps.callCommHub('ack_daemon_provider_snapshot', {
        request_id: 'sgr_ack',
        snapshot: {
          boot_id: bootId,
          applied: ackApplied,
          deleted: ackDeleted,
          ...(allFailed.length > 0 ? { failed: allFailed } : {}),
        },
      }).catch(() => curDeps.warn('[vault-grants] ack unconfirmed'));

      if (needsRetry && !state.disableRetry && !state.aborted) {
        scheduleRetryReconcile(scopeKey, state.deps);
      } else if (!needsRetry) {
        clearRetrySchedule(scopeKey);
      }
    } while (state.again && !state.aborted);
  })().catch(() => {
    if (!state.aborted) state.deps.warn('[vault-grants] reconcile unconfirmed');
  }).finally(() => {
    if (running.get(scopeKey) === state) {
      running.delete(scopeKey);
    }
  });

  running.set(scopeKey, state);
  return state.promise;
}

export function reconcileVaultGrants(deps: ReconcileDeps): Promise<void> {
  return reconcileVaultGrantsInternal(deps);
}

const DEFAULT_PRESTART_SYNC_TIMEOUT_MS = 4_000;

/**
 * Time-bounded startup pre-sync (P1 ③): reconcile vault-grants (both `disk_0600`
 * and `memory_only` X25519-sealed secrets) BEFORE spawning any resident runtime
 * subprocess (`opencode serve`, `codex app-server`, etc.).
 * - If Hub is unreachable or exceeds `timeoutMs` BEFORE `operateVaultGrants` persists
 *   to disk/RAM, immediately aborts and detaches the pre-start reconcile run so its
 *   late response can NEVER invoke `applyBeforeRuntimeStart`, falsely ACK `hot_applied`,
 *   or poison a subsequent live SSE `reconcileVaultGrants` (Repro JA/JB).
 * - If `timeoutMs` fires AFTER `operateVaultGrants` has already persisted to disk/RAM,
 *   unblocks startup (still returning `'timeout'`) WITHOUT aborting: remaining callbacks
 *   switch to live `onSecretChangedAfterTimeout` (`applyAfterPersist`) and the ACK
 *   completes normally so hot-capable runtimes update immediately and grants never stick
 *   in `pending_sync`.
 */
export async function preStartSyncVaultGrants(
  deps: ReconcileDeps & { timeoutMs?: number },
): Promise<VaultGrantsSyncOutcome> {
  const timeoutMs = Math.max(200, Math.min(15_000, Number(deps.timeoutMs) || DEFAULT_PRESTART_SYNC_TIMEOUT_MS));
  const scopeKey = JSON.stringify([deps.networkId, deps.nodeId]);
  let pullSucceeded = false;
  let pullFailed = false;
  let timedOut = false;
  const activeStateRef: { current: RunningReconcileState | null } = { current: null };

  const isAbortedForCall = () => Boolean(
    activeStateRef.current?.aborted || (timedOut && !activeStateRef.current?.timedOutAfterPersist),
  );

  const observedCallCommHub: ReconcileDeps['callCommHub'] = async (name, args) => {
    if (isAbortedForCall()) {
      return { ok: false, error: 'prestart_sync_aborted' };
    }
    try {
      const res = await deps.callCommHub(name, args);
      if (isAbortedForCall()) {
        return { ok: false, error: 'prestart_sync_aborted' };
      }
      if (name === 'pull_daemon_provider_snapshots') {
        if (res && typeof res === 'object' && (res as any).ok === false) {
          pullFailed = true;
        } else if (res && typeof res === 'object' && (res as any).ok === true) {
          pullSucceeded = true;
        }
      }
      return res;
    } catch (err) {
      if (name === 'pull_daemon_provider_snapshots') pullFailed = true;
      throw err;
    }
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const prestartDeps: ReconcileDeps = { ...deps, callCommHub: observedCallCommHub };
  try {
    const syncPromise = reconcileVaultGrantsInternal(
      prestartDeps,
      {
        disableRetry: true,
        onState: (st) => {
          activeStateRef.current = st;
        },
      },
    );
    await Promise.race([
      syncPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          const activeState = activeStateRef.current;
          if (activeState) {
            if (activeState.persisted) {
              activeState.timedOutAfterPersist = true;
              activeState.disableRetry = false;
              // Transition state.deps to unwrapped live deps (unless live SSE already replaced it)
              // so subsequent grants, ACKs, and scheduled retries NEVER reuse pre-start callbacks.
              if (activeState.deps === prestartDeps) {
                activeState.deps = {
                  ...deps,
                  callCommHub: deps.callCommHub,
                  onSecretChanged: deps.onSecretChangedAfterTimeout,
                };
              }
            } else {
              activeState.aborted = true;
              activeState.again = false;
              if (running.get(scopeKey) === activeState) {
                running.delete(scopeKey);
              }
            }
          }
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (timedOut) {
    if (activeStateRef.current?.timedOutAfterPersist) {
      deps.warn(`[vault-grants] pre-start sync timed out after ${timeoutMs}ms after persisting grants; continuing live activation and ACK in background`);
    } else {
      deps.warn(`[vault-grants] pre-start sync timed out after ${timeoutMs}ms; aborted pre-start reconcile and booting with existing disk grants`);
    }
    return 'timeout';
  }
  if (pullSucceeded) return 'synced';
  if (pullFailed) {
    deps.warn('[vault-grants] pre-start sync could not reach Hub; booting with existing disk grants');
    return 'unreachable';
  }
  return 'skipped';
}
