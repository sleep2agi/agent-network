// Private environment source consumed at process startup, never a public API.
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { validScopedSecretKey } from './scoped-secret-contract';
export function scopedSecretJson(path: string): any {
  const before = lstatSync(path), fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || before.isSymbolicLink() || s.nlink !== 1 || s.dev !== before.dev || s.ino !== before.ino
      || s.size > 4 * 1024 * 1024 || (process.getuid && s.uid !== process.getuid())
      || (process.platform !== 'win32' && (s.mode & 0o077))) throw Error('unsafe_secret_file');
    try { return JSON.parse(readFileSync(fd, 'utf8')); } catch { throw Error('invalid_secret_state'); }
  } finally { closeSync(fd); }
}
export function readIndependentNodeEnv(nodeDir: string): Record<string, string> {
  const path = join(nodeDir, 'node-secrets.json');
  if (!existsSync(path)) return {};
  const s = scopedSecretJson(path), config = scopedSecretJson(join(nodeDir, 'config.json'));
  if (s.schema !== 1 || !s.node_id || !s.network_id || config.node_id !== s.node_id || config.network_id !== s.network_id
    || !Number.isSafeInteger(s.revision) || s.revision < 0 || !s.values || typeof s.values !== 'object' || Array.isArray(s.values)
    || Object.keys(s.values).length > 128 || Object.entries(s.values).some(([k,v]) => !validScopedSecretKey(k)
      || typeof v !== 'string' || !v || Buffer.byteLength(v) > 8192 || v.includes('\\0'))) throw Error('invalid_node_secret_state');
  return { ...s.values };
}
export interface VaultGrantLocalEntry {
  grant_id: string;
  vault_key: string;
  version: number;
  fingerprint?: string | null;
  delivery_mode?: 'disk_0600' | 'memory_only';
  value: string;
}

// ANet Hub Phase 3 — pure-RAM in-process store for `memory_only` high-sensitivity grants.
// Values here NEVER touch disk (even if the host disk is snapshotted or leaked).
const memoryVaultGrantsByDir = new Map<string, Record<string, VaultGrantLocalEntry>>();

export function readMemoryVaultGrantsRecords(nodeDir: string): Record<string, VaultGrantLocalEntry> {
  const rec = memoryVaultGrantsByDir.get(resolve(nodeDir));
  return rec ? { ...rec } : {};
}

export function setMemoryVaultGrantsRecords(nodeDir: string, records: Record<string, VaultGrantLocalEntry>): void {
  const key = resolve(nodeDir);
  if (Object.keys(records).length === 0) memoryVaultGrantsByDir.delete(key);
  else memoryVaultGrantsByDir.set(key, { ...records });
}

export function readMemoryVaultGrantsEnv(nodeDir: string): Record<string, string> {
  const records = readMemoryVaultGrantsRecords(nodeDir);
  const env: Record<string, string> = {};
  for (const [k, rec] of Object.entries(records)) env[k] = rec.value;
  return env;
}

/**
 * ANet Hub Phase 2 — physically isolated vault grant cache (`vault-grants.json`).
 * Hub rotation / revocation ONLY mutates this file and NEVER touches `node-secrets.json`
 * or `scoped-secrets.json`.
 */
export function readVaultGrantsRecords(nodeDir: string): Record<string, VaultGrantLocalEntry> {
  const path = join(nodeDir, 'vault-grants.json');
  if (!existsSync(path)) return {};
  const s = scopedSecretJson(path), config = scopedSecretJson(join(nodeDir, 'config.json'));
  if (s.schema !== 1 || !s.node_id || !s.network_id || config.node_id !== s.node_id || config.network_id !== s.network_id
    || !s.grants || typeof s.grants !== 'object' || Array.isArray(s.grants)
    || Object.keys(s.grants).length > 128) throw Error('invalid_vault_grants_state');
  const out: Record<string, VaultGrantLocalEntry> = {};
  for (const [envName, raw] of Object.entries(s.grants as Record<string, any>)) {
    if (!validScopedSecretKey(envName) || !raw || typeof raw !== 'object' || Array.isArray(raw)
      || typeof raw.grant_id !== 'string' || !raw.grant_id || raw.grant_id.length > 120
      || typeof raw.vault_key !== 'string' || !validScopedSecretKey(raw.vault_key)
      || !Number.isSafeInteger(raw.version) || raw.version < 1
      || typeof raw.value !== 'string' || !raw.value || Buffer.byteLength(raw.value) > 8192 || raw.value.includes('\0')) {
      throw Error('invalid_vault_grants_state');
    }
    out[envName] = {
      grant_id: raw.grant_id,
      vault_key: raw.vault_key,
      version: raw.version,
      ...(typeof raw.fingerprint === 'string' ? { fingerprint: raw.fingerprint } : {}),
      delivery_mode: 'disk_0600',
      value: raw.value,
    };
  }
  return out;
}

export function readVaultGrantsEnv(nodeDir: string): Record<string, string> {
  const disk = readVaultGrantsRecords(nodeDir);
  const mem = readMemoryVaultGrantsRecords(nodeDir);
  const env: Record<string, string> = {};
  for (const [k, rec] of Object.entries(disk)) env[k] = rec.value;
  for (const [k, rec] of Object.entries(mem)) env[k] = rec.value;
  return env;
}

export function readScopedNodeEnv(
  nodeDir: string,
  opts: { excludeVaultGrants?: boolean } = {},
): Record<string, string> {
  const grants = opts.excludeVaultGrants ? {} : readVaultGrantsEnv(nodeDir);
  const own = readIndependentNodeEnv(nodeDir);
  const baseOwn = { ...grants, ...own };
  const marker = join(nodeDir, 'secrets-source.json');
  if (!existsSync(marker)) return baseOwn;
  const ref = scopedSecretJson(marker), config = scopedSecretJson(join(nodeDir, 'config.json'));
  if (ref.schema !== 1 || typeof ref.daemon_dir !== 'string' || !ref.node_id || !ref.network_id
    || config.node_id !== ref.node_id || config.network_id !== ref.network_id) throw Error('secret_scope_mismatch');
  // A source marker prepares future inheritance; it does not mean any secrets
  // exist. Legacy Daemons without a private store must not block plain startup.
  // Once a store exists, every directory/identity/permission guard below applies.
  const path = join(ref.daemon_dir, 'scoped-secrets.json');
  if (!existsSync(path)) return baseOwn;
  const dir = lstatSync(ref.daemon_dir);
  if (!dir.isDirectory() || realpathSync(ref.daemon_dir) !== resolve(ref.daemon_dir)
    || (process.getuid && dir.uid !== process.getuid()) || (process.platform !== 'win32' && (dir.mode & 0o022))) throw Error('unsafe_secret_directory');
  const daemon = scopedSecretJson(join(ref.daemon_dir, 'config.json'));
  if (daemon.role !== 'host_supervisor' || daemon.network_id !== ref.network_id
    || daemon.node_id !== ref.daemon_node_id) throw Error('secret_scope_mismatch');
  if (ref.adopted_request_id) {
    const registry = scopedSecretJson(join(dirname(dirname(ref.daemon_dir)), 'child-workdirs.json'));
    const entry = Object.hasOwn(registry, ref.alias) ? registry[ref.alias] : null;
    if (entry?.adopted !== true || entry.node_id !== ref.node_id || entry.request_id !== ref.adopted_request_id
      || resolve(entry.nodeDir) !== resolve(nodeDir)) throw Error('secret_binding_revoked');
  }
  const s = scopedSecretJson(path);
  if (s.schema !== 1 || s.network_id !== ref.network_id || s.daemon_node_id !== ref.daemon_node_id
    || !Number.isSafeInteger(s.revision) || s.revision < 0
    || !s.defaults || !s.nodes || Array.isArray(s.defaults) || Array.isArray(s.nodes)) throw Error('invalid_secret_state');
  const env = { ...s.defaults, ...(s.nodes[ref.node_id] ?? {}) };
  if (Object.entries(env).some(([k,v]) => !validScopedSecretKey(k)
    || typeof v !== 'string' || !v || Buffer.byteLength(v) > 8192 || v.includes('\0'))) throw Error('invalid_secret_state');
  // Precedence: Daemon defaults < Daemon child override < ANet Hub Vault Grants < Node local manual override.
  return { ...env, ...grants, ...own };
}
