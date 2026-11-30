// ANet Hub Phase 2 — 节点侧 vault-grants.json 物理隔离、优先级合并、单调版本与优雅降级测试
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readIndependentNodeEnv, readMemoryVaultGrantsEnv, readScopedNodeEnv, readVaultGrantsEnv, setMemoryVaultGrantsRecords } from '../shared/scoped-secret-env.js';
import { collectSecretKeys } from '../node-secret-keys.js';
import { generateNodeEnvelopeKeypair, sealSecretForNode } from './secret-envelope.js';
import { flushPendingVaultGrantAcks, listLocalVaultGrantState, operateVaultGrants, reconcileVaultGrants } from './vault-grants.js';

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
    const d = temps.pop()!;
    setMemoryVaultGrantsRecords(d, {});
    try { rmSync(d, { recursive: true, force: true }); } catch {}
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
        if (name === 'pull_daemon_provider_snapshots' && args.local_grants && typeof args.local_grants === 'object') {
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
    expect(calls[1].args.snapshot.applied[0]).toEqual({ grant_id: 'sgr_9', env_name: 'PAT', version: 3, delivery_mode: 'disk_0600', activation: 'hot_applied' });
    expect(listLocalVaultGrantState(dir)).toEqual([{ grant_id: 'sgr_9', env_name: 'PAT', version: 3, delivery_mode: 'disk_0600' }]);

    // 连接不支持 local_grants 的老 Hub：静默降级，不抛错、不坏本地状态
    await reconcileVaultGrants({
      nodeDir: dir, nodeId, networkId, warn: () => {},
      callCommHub: async () => ({ ok: true, requests: [] }),
    });
    expect(readVaultGrantsEnv(dir).PAT).toBe(secretVal);
  });

  test('Phase 3: memory_only 纯内存态绝不写盘 + 从 disk_0600 升级时自动擦除磁盘副本 + X25519 信封端到端解密', async () => {
    const { dir, nodeId, networkId } = makeNodeDir('n_mem_1', 'net_mem_1');
    const kp = generateNodeEnvelopeKeypair();
    const ramSecret = 'ultra-ram-only-secret-never-on-disk-xyz';

    // 先放一条旧 disk_0600 记录
    operateVaultGrants(dir, {
      upserts: [{ grant_id: 'sgr_m1', vault_key: 'ROOT_PAT', env_name: 'ROOT_PAT', version: 1, delivery_mode: 'disk_0600', value: 'old-disk-val' }],
    });
    expect(existsSync(join(dir, 'vault-grants.json'))).toBe(true);

    // Hub 升级为 memory_only 并用节点 X25519 公钥信封加密下发 v2
    await reconcileVaultGrants({
      nodeDir: dir, nodeId, networkId, warn: () => {},
      envelopeKeypair: kp,
      onSecretChanged: async () => 'hot_applied',
      callCommHub: async (name, args) => {
        if (name === 'pull_daemon_provider_snapshots') {
          const pubkey = (args.local_grants as any)?.pubkey;
          expect(typeof pubkey).toBe('string');
          const sealed = sealSecretForNode(ramSecret, pubkey, `${networkId}|${nodeId}|sgr_m1|2`);
          return {
            ok: true,
            sealed: true,
            upserts: [{ grant_id: 'sgr_m1', vault_key: 'ROOT_PAT', env_name: 'ROOT_PAT', version: 2, delivery_mode: 'memory_only', sealed }],
            deletes: [],
          };
        }
        return { ok: true, acked: 1 };
      },
    });

    // 运行时可读 + collectSecretKeys 可见键名，但磁盘文件已彻底清除（0 残留）
    expect(readMemoryVaultGrantsEnv(dir).ROOT_PAT).toBe(ramSecret);
    expect(readScopedNodeEnv(dir).ROOT_PAT).toBe(ramSecret);
    expect(collectSecretKeys(dir)).toContain('ROOT_PAT');
    expect(existsSync(join(dir, 'vault-grants.json'))).toBe(false);
    // 即使写入一条其他 disk 键，vault-grants.json 里也绝不含 ramSecret
    operateVaultGrants(dir, {
      upserts: [{ grant_id: 'sgr_d1', vault_key: 'NORMAL_KEY', env_name: 'NORMAL_KEY', version: 1, delivery_mode: 'disk_0600', value: 'normal-val' }],
    });
    expect(readFileSync(join(dir, 'vault-grants.json'), 'utf8')).not.toContain(ramSecret);
  });

  test('Phase 3 节点连接 Phase 2 旧版 Hub 时，对象载荷自动回退为数组载荷并正常完成同步', async () => {
    const { dir, nodeId, networkId } = makeNodeDir('n_p2_fallback', 'net_p2_fallback');
    const seenPayloads: unknown[] = [];
    await reconcileVaultGrants({
      nodeDir: dir, nodeId, networkId, warn: () => {},
      onSecretChanged: async () => 'hot_applied',
      callCommHub: async (name, args) => {
        if (name === 'pull_daemon_provider_snapshots') {
          seenPayloads.push(args.local_grants);
          // 模拟 Phase 2 Hub：只识别数组 local_grants，遇到对象时退回普通 provider snapshot 列表
          if (!Array.isArray(args.local_grants)) {
            return { ok: true, requests: [] };
          }
          return {
            ok: true,
            upserts: [{ grant_id: 'sgr_p2', vault_key: 'API_TOKEN', env_name: 'API_TOKEN', version: 1, value: 'p2-compat-val' }],
            deletes: [],
          };
        }
        return { ok: true, acked: 1 };
      },
    });
    expect(seenPayloads.length).toBe(2);
    expect(Array.isArray(seenPayloads[0])).toBe(false);
    expect(Array.isArray(seenPayloads[1])).toBe(true);
    expect(readVaultGrantsEnv(dir).API_TOKEN).toBe('p2-compat-val');
  });

  test('Repro D（P1-4）：崩溃遗留死锁（死亡 PID 或超时）可自动回收，活锁冲突则向 Hub 明确回报 failed ACK', async () => {
    const { dir, nodeId, networkId } = makeNodeDir('n_lock_repro', 'net_lock_repro');
    const lockPath = join(dir, '.vault-grants.lock');

    // 1. 写入死亡 PID 的遗留锁 -> 自动回收并完成写入
    writeFileSync(lockPath, JSON.stringify({ pid: 99999999, created_at: Date.now() }), { mode: 0o600 });
    const ok = operateVaultGrants(dir, {
      upserts: [{ grant_id: 'sgr_l1', vault_key: 'K1', env_name: 'K1', version: 1, value: 'recovered-after-crash' }],
    });
    expect(ok.applied.length).toBe(1);
    expect(readVaultGrantsEnv(dir).K1).toBe('recovered-after-crash');
    expect(existsSync(lockPath)).toBe(false);

    // 2. 写入当前活进程 PID 的新鲜锁 -> 拒绝覆盖且 reconcileVaultGrants 主动回报 failed 给 Hub
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, created_at: Date.now() }), { mode: 0o600 });
    let ackPayload: any = null;
    await reconcileVaultGrants({
      nodeDir: dir, nodeId, networkId, warn: () => {},
      callCommHub: async (name, args) => {
        if (name === 'pull_daemon_provider_snapshots') {
          return { ok: true, deletes: [{ grant_id: 'sgr_l1', env_name: 'K1' }], upserts: [] };
        }
        if (name === 'ack_daemon_provider_snapshot') {
          ackPayload = args.snapshot;
          return { ok: true, acked: 1 };
        }
        return { ok: true };
      },
    });
    expect(ackPayload?.failed?.length).toBe(1);
    expect(ackPayload.failed[0].error).toBe('vault_grants_lock_busy');
  });

  test('Repro E（P1-2）+ P2-9：删除携带真实 activation、忙碌延迟空闲后补发 hot_applied、onSecretChanged 抛错不虚假 ACK、sealed 通道拒收明文', async () => {
    const { dir, nodeId, networkId } = makeNodeDir('n_repro_e', 'net_repro_e');
    operateVaultGrants(dir, {
      upserts: [
        { grant_id: 'sgr_e1', vault_key: 'K1', env_name: 'K1', version: 1, value: 'v1' },
        { grant_id: 'sgr_e2', vault_key: 'K2', env_name: 'K2', version: 1, value: 'v2' },
      ],
    });

    const acks: any[] = [];
    await reconcileVaultGrants({
      nodeDir: dir, nodeId, networkId, warn: () => {},
      onSecretChanged: async ({ key }) => {
        if (key === 'K1') return 'hot_pending_idle';
        throw new Error('child_kill_failed');
      },
      callCommHub: async (name, args) => {
        if (name === 'pull_daemon_provider_snapshots') {
          return {
            ok: true,
            sealed: true,
            upserts: [
              // P2-9: sealed=true 响应里混入未加密明文 -> 必须拒收 envelope_required
              { grant_id: 'sgr_plain_bad', vault_key: 'BAD', env_name: 'BAD', version: 1, value: 'unsealed-downgrade' },
            ],
            deletes: [
              { grant_id: 'sgr_e1', env_name: 'K1' },
              { grant_id: 'sgr_e2', env_name: 'K2' },
            ],
          };
        }
        if (name === 'ack_daemon_provider_snapshot') {
          acks.push(args.snapshot);
          return { ok: true, acked: 1 };
        }
        return { ok: true };
      },
    });

    expect(acks.length).toBe(1);
    expect(acks[0].deleted).toEqual([{ grant_id: 'sgr_e1', env_name: 'K1', activation: 'hot_pending_idle' }]);
    expect(acks[0].failed.some((f: any) => f.grant_id === 'sgr_e2' && f.error === 'hot_delete_failed')).toBe(true);
    expect(acks[0].failed.some((f: any) => f.grant_id === 'sgr_plain_bad' && f.error === 'envelope_required')).toBe(true);
    expect(readVaultGrantsEnv(dir).BAD).toBeUndefined();

    // 空闲刷完后自动补发 hot_applied 确认
    const flushed = await flushPendingVaultGrantAcks({
      networkId, nodeId, warn: () => {},
      callCommHub: async (name, args) => {
        if (name === 'ack_daemon_provider_snapshot') acks.push(args.snapshot);
        return { ok: true };
      },
    });
    expect(flushed).toBe(true);
    expect(acks[1].deleted).toEqual([{ grant_id: 'sgr_e1', env_name: 'K1', activation: 'hot_applied' }]);
  });

  test('Repro D3（P1-③）：同 PID 容器重启不同 boot_id 直接判死锁；活锁冲突与 hot_delete_failed 均带退避重试直至收敛', async () => {
    // 1) 同 PID + 不同 boot_id 锁（容器重启 PID 复用）立即回收，无需等 30s
    const { dir: dir1 } = makeNodeDir('node_d3_boot', 'net_d3');
    operateVaultGrants(dir1, {
      upserts: [{ grant_id: 'sgr_d3_1', vault_key: 'K', env_name: 'K', version: 1, value: 'v1' }],
    }, { bootId: 'boot_old' });
    writeFileSync(join(dir1, '.vault-grants.lock'), JSON.stringify({ pid: process.pid, boot_id: 'boot_old', created_at: Date.now() }), { mode: 0o600 });
    const res1 = operateVaultGrants(dir1, { deletes: [{ grant_id: 'sgr_d3_1', env_name: 'K' }] }, { bootId: 'boot_new' });
    expect(res1.deleted.length).toBe(1);
    expect(existsSync(join(dir1, 'vault-grants.json'))).toBe(false);

    // 2) 无 boot_id 的短期锁冲突 -> 先报 failed ACK，随后退避重试在锁解锁后自动清掉磁盘文件
    const { dir: dir2 } = makeNodeDir('node_d3_retry', 'net_d3');
    operateVaultGrants(dir2, {
      upserts: [{ grant_id: 'sgr_d3_2', vault_key: 'K2', env_name: 'K2', version: 1, value: 'v2' }],
    });
    const lock2 = join(dir2, '.vault-grants.lock');
    writeFileSync(lock2, JSON.stringify({ pid: process.pid, created_at: Date.now() }), { mode: 0o600 });
    const acks2: any[] = [];
    const pulls2: any[] = [];
    await reconcileVaultGrants({
      nodeDir: dir2,
      nodeId: 'node_d3_retry',
      networkId: 'net_d3',
      bootId: 'boot_retry_1',
      retryDelaysMs: [40, 80],
      warn: () => {},
      callCommHub: async (name, args) => {
        if (name === 'pull_daemon_provider_snapshots') {
          pulls2.push(args.local_grants);
          const local = (args.local_grants as any).state as any[];
          return { ok: true, upserts: [], deletes: local.map(x => ({ grant_id: x.grant_id, env_name: x.env_name })) };
        }
        if (name === 'ack_daemon_provider_snapshot') {
          acks2.push(args.snapshot);
          return { ok: true, acked: 1 };
        }
        return { ok: true };
      },
    });
    expect(acks2.length).toBe(1);
    expect(acks2[0].failed[0].error).toBe('vault_grants_lock_busy');
    expect(acks2[0].boot_id).toBe('boot_retry_1');
    expect(pulls2[0].boot_id).toBe('boot_retry_1');
    // 模拟持锁者释放锁，等待退避重试触发
    unlinkSync(lock2);
    await new Promise(r => setTimeout(r, 120));
    expect(existsSync(join(dir2, 'vault-grants.json'))).toBe(false);
    expect(acks2.length).toBeGreaterThanOrEqual(2);
    expect(acks2[acks2.length - 1].deleted[0].grant_id).toBe('sgr_d3_2');

    // 3) hot_delete_failed：磁盘已删无差异，但退避重试会重放失败回调直至 hot_applied 收敛
    const { dir: dir3 } = makeNodeDir('node_d3_hot', 'net_d3');
    operateVaultGrants(dir3, {
      upserts: [{ grant_id: 'sgr_d3_3', vault_key: 'K3', env_name: 'K3', version: 1, value: 'v3' }],
    });
    let cbAttempts = 0;
    const acks3: any[] = [];
    await reconcileVaultGrants({
      nodeDir: dir3,
      nodeId: 'node_d3_hot',
      networkId: 'net_d3',
      bootId: 'boot_hot_1',
      retryDelaysMs: [40, 80],
      warn: () => {},
      onSecretChanged: async () => {
        cbAttempts += 1;
        if (cbAttempts === 1) throw new Error('transient_recycle_error');
        return 'hot_applied';
      },
      callCommHub: async (name, args) => {
        if (name === 'pull_daemon_provider_snapshots') {
          const local = (args.local_grants as any).state as any[];
          return { ok: true, upserts: [], deletes: local.map(x => ({ grant_id: x.grant_id, env_name: x.env_name })) };
        }
        if (name === 'ack_daemon_provider_snapshot') {
          acks3.push(args.snapshot);
          return { ok: true, acked: 1 };
        }
        return { ok: true };
      },
    });
    expect(acks3[0].failed[0].error).toBe('hot_delete_failed');
    expect(existsSync(join(dir3, 'vault-grants.json'))).toBe(false);
    await new Promise(r => setTimeout(r, 120));
    expect(cbAttempts).toBe(2);
    expect(acks3[acks3.length - 1].deleted).toEqual([{ grant_id: 'sgr_d3_3', env_name: 'K3', activation: 'hot_applied' }]);
  });

  test('Repro V（P2）：重试耗尽后停止高频重试；新事件触发重放并在新 Hub 差异到达时重置退避预算', async () => {
    const { dir } = makeNodeDir('node_v', 'net_v');
    operateVaultGrants(dir, {
      upserts: [{ grant_id: 'sgr_v1', vault_key: 'KV', env_name: 'KV', version: 1, value: 'v1' }],
    });
    let calls = 0;
    let shouldFail = true;
    const acks: any[] = [];
    let hubPhase: 'delete_v1' | 'idle' | 'upsert_v2' = 'delete_v1';
    const deps = {
      nodeDir: dir,
      nodeId: 'node_v',
      networkId: 'net_v',
      bootId: 'boot_v1',
      retryDelaysMs: [15, 15, 15],
      warn: () => {},
      onSecretChanged: async () => {
        calls += 1;
        if (shouldFail) throw new Error('transient_err');
        return 'hot_applied' as const;
      },
      callCommHub: async (name: string, args: any) => {
        if (name === 'pull_daemon_provider_snapshots') {
          if (hubPhase === 'delete_v1') {
            hubPhase = 'idle';
            return { ok: true, upserts: [], deletes: [{ grant_id: 'sgr_v1', env_name: 'KV' }] };
          }
          if (hubPhase === 'upsert_v2') {
            hubPhase = 'idle';
            return { ok: true, upserts: [{ grant_id: 'sgr_v2', vault_key: 'KV2', env_name: 'KV2', version: 1, value: 'v2' }], deletes: [] };
          }
          return { ok: true, upserts: [], deletes: [] };
        }
        if (name === 'ack_daemon_provider_snapshot') {
          acks.push(args.snapshot);
          return { ok: true, acked: 1 };
        }
        return { ok: true };
      },
    };
    await reconcileVaultGrants(deps);
    await new Promise(r => setTimeout(r, 180));
    expect(calls).toBe(4); // 首次 + 3 次退避重试后停止

    // 新 Hub 差异到达后重置重试预算，并在恢复后收敛
    hubPhase = 'upsert_v2';
    await reconcileVaultGrants(deps);
    shouldFail = false;
    await new Promise(r => setTimeout(r, 120));
    expect(calls).toBeGreaterThan(5);
    expect(acks[acks.length - 1].deleted).toEqual([{ grant_id: 'sgr_v1', env_name: 'KV', activation: 'hot_applied' }]);
  });
});
