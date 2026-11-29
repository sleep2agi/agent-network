// ANet Hub 密钥授权与分发 Phase 2 — 节点侧独立 `vault-grants.json` 原子同步与对账。
//
// 安全边界：
//   1. 与 `node-secrets.json` / `scoped-secrets.json` 完全物理分文件隔离：Hub 轮换或吊销绝不覆盖或误删本地手配密钥；
//   2. 严格排他锁 (.vault-grants.lock, 0600) + 原子写盘 (atomicWriteJson)；
//   3. 单调版本防乱序（同 grant_id 拒绝旧版本号倒退覆盖）；
//   4. 向上游仅汇报 { grant_id, env_name, version } 摘要与 activation 状态，绝不回传、不打日志任何密钥明文；
//   5. 连接旧版 Hub 时（不支持 sync_secret_grants）静默降级无报错。
import { closeSync, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './config-apply.js';
import { readVaultGrantsRecords, scopedSecretJson, type VaultGrantLocalEntry } from '../shared/scoped-secret-env.js';
import { validScopedSecretKey } from '../shared/scoped-secret-contract.js';
import { isValidSecretActivation, type SecretActivation } from './hot-secrets.js';

export interface VaultGrantUpsertWire {
  grant_id: string;
  vault_key: string;
  env_name: string;
  version: number;
  fingerprint?: string | null;
  value: string;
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

export function listLocalVaultGrantState(nodeDir: string): Array<{ grant_id: string; env_name: string; version: number }> {
  const records = readVaultGrantsRecords(nodeDir);
  return Object.entries(records)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([env_name, rec]) => ({ grant_id: rec.grant_id, env_name, version: rec.version }));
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
    const grants: Record<string, VaultGrantLocalEntry> = { ...readVaultGrantsRecords(nodeDir) };
    const applied: Array<{ grant_id: string; env_name: string; version: number }> = [];
    const deleted: Array<{ grant_id: string; env_name: string }> = [];
    const failed: Array<{ grant_id: string; env_name: string; error: string }> = [];
    let mutated = false;

    for (const del of deletes) {
      if (!del || typeof del.env_name !== 'string' || !validScopedSecretKey(del.env_name)) continue;
      const existing = grants[del.env_name];
      if (existing) {
        delete grants[del.env_name];
        mutated = true;
      }
      deleted.push({ grant_id: del.grant_id || existing?.grant_id || '', env_name: del.env_name });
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
      const existing = grants[up.env_name];
      // Monotonic version guard: never downgrade an existing grant_id with an older version.
      if (existing && existing.grant_id === up.grant_id && up.version < existing.version) {
        continue;
      }
      if (!existing && Object.keys(grants).length >= 128) {
        failed.push({ grant_id: up.grant_id, env_name: up.env_name, error: 'vault_grants_limit' });
        continue;
      }
      grants[up.env_name] = {
        grant_id: up.grant_id,
        vault_key: up.vault_key,
        version: up.version,
        ...(typeof up.fingerprint === 'string' ? { fingerprint: up.fingerprint } : {}),
        value: up.value,
      };
      mutated = true;
      applied.push({ grant_id: up.grant_id, env_name: up.env_name, version: up.version });
    }

    if (mutated) {
      const path = join(nodeDir, 'vault-grants.json');
      atomicWriteJson(path, {
        schema: 1,
        node_id: config.node_id,
        network_id: config.network_id,
        updated_at: Date.now(),
        grants,
      });
      // Read back to verify permissions & integrity immediately after write.
      readVaultGrantsRecords(nodeDir);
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
  onSecretChanged?: (info: { action: 'put' | 'delete'; key?: string }) => Promise<SecretActivation> | SecretActivation;
};

const running = new Map<string, { again: boolean; promise: Promise<void> }>();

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
      let localState: Array<{ grant_id: string; env_name: string; version: number }>;
      try {
        localState = listLocalVaultGrantState(deps.nodeDir);
      } catch {
        deps.warn('[vault-grants] local store validation failed; skipping sync');
        return;
      }

      let syncRes: any;
      try {
        syncRes = await deps.callCommHub('pull_daemon_provider_snapshots', {
          local_grants: localState,
        });
      } catch {
        // Older Hubs do not know local_grants; degrade silently.
        return;
      }
      if (!syncRes?.ok || (!Array.isArray(syncRes.upserts) && !Array.isArray(syncRes.deletes))) return;
      const upserts = Array.isArray(syncRes.upserts) ? syncRes.upserts : [];
      const deletes = Array.isArray(syncRes.deletes) ? syncRes.deletes : [];
      if (upserts.length === 0 && deletes.length === 0) return;

      let summary: VaultGrantApplySummary;
      try {
        summary = operateVaultGrants(deps.nodeDir, { upserts, deletes });
      } catch {
        deps.warn('[vault-grants] failed to persist synced grants');
        return;
      }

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
          ...(summary.failed.length > 0 ? { failed: summary.failed } : {}),
        },
      }).catch(() => deps.warn('[vault-grants] ack unconfirmed'));
    } while (state.again);
  })().catch(() => deps.warn('[vault-grants] reconcile unconfirmed'))
    .finally(() => running.delete(scopeKey));

  running.set(scopeKey, state);
  return state.promise;
}
