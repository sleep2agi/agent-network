// ANet Hub Phase 2 — 节点侧 vault-grants.json 物理隔离、优先级合并、单调版本与优雅降级测试
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readIndependentNodeEnv, readScopedNodeEnv, readVaultGrantsEnv } from '../shared/scoped-secret-env.js';
import { collectSecretKeys } from '../node-secret-keys.js';
import { listLocalVaultGrantState, operateVaultGrants, reconcileVaultGrants } from './vault-grants.js';

const temps: string[] = [];
function makeNodeDir(nodeId = 'n_vg_1', networkId = 'net_vg_1') {
  const dir = mkdtempSync(join(tmpdir(), 'anet-vg-'));
  temps.push(dir);
  const cfgPath = join(dir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ node_id: nodeId, network_id: networkId }), { mode: 0o600 });
  chmodSync(cfgPath, 0o600);
  return { dir, nodeId, networkId };
}

afterEach(() => {
  while (temps.length) {
    try { rmSync(temps.pop()!, { recursive: true, force: true }); } catch {}
  }
});

describe('ANet Hub Phase 2 — vault-grants.json 物理隔离与安全同步', () => {
  test('独立写入 0600 vault-grants.json，与 node-secrets.json 物理隔离且遵循正确优先级', () => {
    const { dir, nodeId, networkId } = makeNodeDir();
    // 预置本地手填的 node-secrets.json（覆盖 GITHUB_TOKEN + 独享 LOCAL_ONLY）
    const ownPath = join(dir, 'node-secrets.json');
    writeFileSync(ownPath, JSON.stringify({
      schema: 1, node_id: nodeId, network_id: networkId, revision: 1,
      values: { GITHUB_TOKEN: 'local-override-pat', LOCAL_ONLY: 'local-only-val' },
    }), { mode: 0o600 });
    chmodSync(ownPath, 0o600);

    // ANet Hub 下发两个 Vault Grant：GITHUB_TOKEN（与本地冲突）+ SHARED_OPENAI_KEY
    const res = operateVaultGrants(dir, {
      upserts: [
        { grant_id: 'sgr_1', vault_key: 'PROD_GH_PAT', env_name: 'GITHUB_TOKEN', version: 1, fingerprint: 'abc123', value: 'vault-gh-v1' },
        { grant_id: 'sgr_2', vault_key: 'OPENAI_API_KEY', env_name: 'SHARED_OPENAI_KEY', version: 1, fingerprint: 'def456', value: 'vault-openai-v1' },
      ],
    });
    expect(res.applied).toHaveLength(2);
    expect(res.failed).toHaveLength(0);

    // 权限 0600 严格落盘
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'vault-grants.json')).mode & 0o077).toBe(0);
    }

    // 合并优先级：node-secrets.json 覆盖 vault-grants.json，未覆盖的使用 vault-grants.json
    const merged = readScopedNodeEnv(dir);
    expect(merged.GITHUB_TOKEN).toBe('local-override-pat');
    expect(merged.LOCAL_ONLY).toBe('local-only-val');
    expect(merged.SHARED_OPENAI_KEY).toBe('vault-openai-v1');

    // #3971 collectSecretKeys 自动识别 vault-grants 里的变量名（不泄明文）
    const keys = collectSecretKeys(dir);
    expect(keys).toContain('SHARED_OPENAI_KEY');
    expect(keys).toContain('GITHUB_TOKEN');
    expect(keys).toContain('LOCAL_ONLY');

    // Hub 吊销 GITHUB_TOKEN 与 SHARED_OPENAI_KEY：只删 vault-grants.json，绝不伤 node-secrets.json！
    const del = operateVaultGrants(dir, {
      deletes: [
        { grant_id: 'sgr_1', env_name: 'GITHUB_TOKEN' },
        { grant_id: 'sgr_2', env_name: 'SHARED_OPENAI_KEY' },
      ],
    });
    expect(del.deleted).toHaveLength(2);
    expect(readVaultGrantsEnv(dir)).toEqual({});
    expect(readIndependentNodeEnv(dir)).toEqual({ GITHUB_TOKEN: 'local-override-pat', LOCAL_ONLY: 'local-only-val' });
  });

  test('单调版本保护：同 grant_id 拒绝旧版本号倒退覆盖新值', () => {
    const { dir } = makeNodeDir();
    operateVaultGrants(dir, {
      upserts: [{ grant_id: 'sgr_v', vault_key: 'K', env_name: 'K', version: 2, value: 'new-v2' }],
    });
    const downgrade = operateVaultGrants(dir, {
      upserts: [{ grant_id: 'sgr_v', vault_key: 'K', env_name: 'K', version: 1, value: 'stale-v1' }],
    });
    expect(downgrade.applied).toHaveLength(0);
    expect(readVaultGrantsEnv(dir).K).toBe('new-v2');
  });

  test('reconcileVaultGrants 端到端对账 + 热生效回执（ACK 绝不含明文）+ 旧 Hub 静默降级', async () => {
    const { dir, nodeId, networkId } = makeNodeDir();
    const calls: Array<{ name: string; args: any }> = [];
    const secretVal = 'super-secret-value-never-in-ack';

    await reconcileVaultGrants({
      nodeDir: dir, nodeId, networkId, warn: () => {},
      onSecretChanged: async () => 'hot_applied',
      callCommHub: async (name, args) => {
        calls.push({ name, args });
        if (name === 'pull_daemon_provider_snapshots' && Array.isArray(args.local_grants)) {
          return {
            ok: true,
            upserts: [{ grant_id: 'sgr_9', vault_key: 'PAT', env_name: 'PAT', version: 3, value: secretVal }],
            deletes: [],
          };
        }
        return { ok: true, acked: 1 };
      },
    });

    expect(calls.map(c => c.name)).toEqual(['pull_daemon_provider_snapshots', 'ack_daemon_provider_snapshot']);
    expect(JSON.stringify(calls[1].args)).not.toContain(secretVal);
    expect(calls[1].args.request_id).toBe('sgr_ack');
    expect(calls[1].args.snapshot.applied[0]).toEqual({ grant_id: 'sgr_9', env_name: 'PAT', version: 3, activation: 'hot_applied' });
    expect(listLocalVaultGrantState(dir)).toEqual([{ grant_id: 'sgr_9', env_name: 'PAT', version: 3 }]);

    // 连接不支持 accept_secret_grants 的老 Hub：静默降级，不抛错、不坏本地状态
    await reconcileVaultGrants({
      nodeDir: dir, nodeId, networkId, warn: () => {},
      callCommHub: async () => ({ ok: true, requests: [] }),
    });
    expect(readVaultGrantsEnv(dir).PAT).toBe(secretVal);
  });
});
