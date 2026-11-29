// ANet Hub 密钥授权与分发 Phase 2/3 — 节点侧独立 `vault-grants.json` 原子同步、高敏纯内存态（memory_only）与 X25519 信封解密。
//
// 安全边界：
//   1. 与 `node-secrets.json` / `scoped-secrets.json` 完全物理分文件隔离：Hub 轮换或吊销绝不覆盖或误删本地手配密钥；
//   2. `delivery_mode === 'memory_only'` 密钥绝不落盘，仅驻留进程内存；若此前曾落盘，升级为 memory_only 时立刻从磁盘擦除；
//   3. 进程内生成一次性 X25519 公私钥对（私钥永不落盘），拉取时附带公钥，Hub 端到端信封加密回传，防止中间代理窥探；
//   4. 严格排他锁 (.vault-grants.lock, 0600) + 原子写盘 (atomicWriteJson) + 单调版本防倒退；
//   5. 向上游仅汇报 { grant_id, env_name, version, delivery_mode } 摘要与 activation 状态，绝不回传、不打日志任何密钥明文；
//   6. 连接旧版 Hub 时（不支持 local_grants）静默降级无报错。
import { closeSync, existsSync, openSync, unlinkSync } from 'node:fs';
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
  applied: Array<{ grant_id: string; env_name: string; version: number }>;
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

export function operateVaultGrants(
  nodeDir: string,
  diff: { upserts?: VaultGrantUpsertWire[]; deletes?: VaultGrantDeleteWire[] },
): VaultGrantApplySummary {
  const config = scopedSecretJson(join(nodeDir, 'config.json'));
  if (!config?.node_id || !config?.network_id) throw Error('invalid_node_identity');

  const upserts = Array.isArray(diff.upserts) ? diff.upserts : [];
  const deletes = Array.isArray(diff.deletes) ? diff.deletes : [];
  if (upserts.length === 0 && deletes.length === 0) {
    return { applied: [], deleted: [], failed: [] };
  }

  const lock = join(nodeDir, '.vault-grants.lock');
  const fd = openSync(lock, 'wx', 0o600);
  try {
    const diskGrants: Record<string, VaultGrantLocalEntry> = { ...readVaultGrantsRecords(nodeDir) };
    const memGrants: Record<string, VaultGrantLocalEntry> = { ...readMemoryVaultGrantsRecords(nodeDir) };
    const applied: Array<{ grant_id: string; env_name: string; version: number }> = [];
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
      applied.push({ grant_id: up.grant_id, env_name: up.env_name, version: up.version });
    }

    if (memMutated) {
      setMemoryVaultGrantsRecords(nodeDir, memGrants);
    }

    if (diskMutated) {
      const path = join(nodeDir, 'vault-grants.json');
      if (Object.keys(diskGrants).length === 0) {
        if (existsSync(path)) unlinkSync(path);
      } else {
        atomicWriteJson(path, {
          schema: 1,
          node_id: config.node_id,
          network_id: config.network_id,
          updated_at: Date.now(),
          grants: diskGrants,
        });
        readVaultGrantsRecords(nodeDir);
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
  onSecretChanged?: (info: { action: 'put' | 'delete'; key?: string }) => Promise<SecretActivation> | SecretActivation;
};

const running = new Map<string, { again: boolean; promise: Promise<void> }>();
const legacyArraySyncScopes = new Set<string>();

export function reconcileVaultGrants(deps: ReconcileDeps): Promise<void> {
  const scopeKey = JSON.stringify([deps.networkId, deps.nodeId]);
  const existing = running.get(scopeKey);
  if (existing) {
    existing.again = true;
    return existing.promise;
  }
  const state = { again: false, promise: Promise.resolve() };
  state.promise = (async () => {
    do {
      state.again = false;
      let localState: Array<{ grant_id: string; env_name: string; version: number; delivery_mode: SecretDeliveryMode }>;
      try {
        localState = listLocalVaultGrantState(deps.nodeDir);
      } catch {
        deps.warn('[vault-grants] local store validation failed; skipping sync');
        return;
      }

      const keypair = deps.envelopeKeypair ?? getProcessEnvelopeKeypair();
      let syncRes: any;
      try {
        if (legacyArraySyncScopes.has(scopeKey)) {
          syncRes = await deps.callCommHub('pull_daemon_provider_snapshots', {
            local_grants: localState,
          });
        } else {
          syncRes = await deps.callCommHub('pull_daemon_provider_snapshots', {
            local_grants: { state: localState, pubkey: keypair.publicKeyB64 },
          });
          // Progressive backward compatibility: a Phase 2 Hub only recognizes plain array `local_grants`
          // and falls through to provider snapshot pull (no upserts/deletes) on an object payload.
          if (syncRes?.ok && !Array.isArray(syncRes.upserts) && !Array.isArray(syncRes.deletes)) {
            const fallback = await deps.callCommHub('pull_daemon_provider_snapshots', {
              local_grants: localState,
            });
            if (fallback?.ok && (Array.isArray(fallback.upserts) || Array.isArray(fallback.deletes))) {
              legacyArraySyncScopes.add(scopeKey);
              syncRes = fallback;
            }
          }
        }
      } catch {
        // Older Hubs do not know local_grants; degrade silently.
        return;
      }
      if (!syncRes?.ok || (!Array.isArray(syncRes.upserts) && !Array.isArray(syncRes.deletes))) return;
      const rawUpserts: VaultGrantUpsertWire[] = Array.isArray(syncRes.upserts) ? syncRes.upserts : [];
      const deletes: VaultGrantDeleteWire[] = Array.isArray(syncRes.deletes) ? syncRes.deletes : [];
      if (rawUpserts.length === 0 && deletes.length === 0) return;

      // Unseal X25519-encrypted envelopes in RAM before applying.
      const decryptFailed: Array<{ grant_id: string; env_name: string; error: string }> = [];
      const upserts: VaultGrantUpsertWire[] = [];
      for (const up of rawUpserts) {
        if (up?.sealed) {
          try {
            const ctx = `${deps.networkId}|${deps.nodeId}|${up.grant_id}|${up.version}`;
            const plain = openSecretEnvelope(up.sealed, keypair.privateKey, ctx);
            upserts.push({ ...up, value: plain, sealed: undefined });
          } catch {
            decryptFailed.push({
              grant_id: String(up.grant_id ?? ''),
              env_name: String(up.env_name ?? ''),
              error: 'envelope_decrypt_failed',
            });
          }
        } else {
          upserts.push(up);
        }
      }

      let summary: VaultGrantApplySummary;
      try {
        summary = operateVaultGrants(deps.nodeDir, { upserts, deletes });
      } catch {
        deps.warn('[vault-grants] failed to persist synced grants');
        return;
      }
      const allFailed = [...decryptFailed, ...summary.failed];

      const ackApplied: Array<{ grant_id: string; env_name: string; version: number; activation: SecretActivation }> = [];
      for (const item of summary.applied) {
        let activation: SecretActivation = 'next_start';
        if (deps.onSecretChanged) {
          try {
            const act = await deps.onSecretChanged({ action: 'put', key: item.env_name });
            if (isValidSecretActivation(act)) activation = act;
          } catch {
            deps.warn('[vault-grants] hot activation unconfirmed; using next_start');
          }
        }
        ackApplied.push({ ...item, activation });
      }
      for (const item of summary.deleted) {
        if (deps.onSecretChanged) {
          try {
            await deps.onSecretChanged({ action: 'delete', key: item.env_name });
          } catch {
            deps.warn('[vault-grants] hot delete unconfirmed');
          }
        }
      }

      await deps.callCommHub('ack_daemon_provider_snapshot', {
        request_id: 'sgr_ack',
        snapshot: {
          applied: ackApplied,
          deleted: summary.deleted,
          ...(allFailed.length > 0 ? { failed: allFailed } : {}),
        },
      }).catch(() => deps.warn('[vault-grants] ack unconfirmed'));
    } while (state.again);
  })().catch(() => deps.warn('[vault-grants] reconcile unconfirmed'))
    .finally(() => running.delete(scopeKey));

  running.set(scopeKey, state);
  return state.promise;
}
