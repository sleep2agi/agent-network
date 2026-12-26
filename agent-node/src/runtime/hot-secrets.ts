// #5675 PR-3 — In-memory hot secret activation for agent-node.
//
// Design invariants (per ANet负责人 review):
// 1. Four explicit activation states:
//      - 'hot_applied'       : env updated in memory right now; any owned resident child
//                              exited cleanly so the next turn uses the new value immediately.
//      - 'hot_pending_idle'  : node is currently executing a turn; update queued and applied
//                              automatically as soon as the active turn finishes (without
//                              killing or interrupting the in-flight turn).
//      - 'shadowed'          : key is overridden by startup outer process.env, legacy
//                              secrets.env, or config.json `env` (plain string or different-name
//                              _envRef). Editing the secrets store cannot take effect even
//                              after restart, so surface 'shadowed' instead of 'next_start'.
//      - 'next_start'        : runtime does not support hot secret activation (e.g. OpenCode V2
//                              copresence/shared serve, claude-code-cli, shared codex-app-server,
//                              grok-build-cli, or host_supervisor daemon).
// 2. Phase-1 hot-activation capability (`secrets_hot_capable`) is advertised ONLY for the 5
//    agent-node-spawned runtimes:
//      claude-agent-sdk, codex-sdk, codex-app-server (owned subprocess only),
//      grok-acp (not grok-build-cli), antigravity-acp.
// 3. Daemon (host_supervisor) NEVER mutates its own process.env (zero cross-child key leakage).
// 4. Deletion ONLY removes keys tracked in `managedSecretKeys` — never deletes outer/system env.
// 5. Secret values NEVER enter logs, warnings, errors, or Hub reports (key names only).

import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readScopedNodeEnv } from '../shared/scoped-secret-env.js';

const COMPUTED_OUTER_KEYS = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();

/**
 * Process-wide ref-counted registry of env keys currently managed by live
 * hot-secret controllers (initialized from non-shadowed `initialManagedKeys`
 * and updated by `syncEnvNow` / `applyAfterPersist` / `dispose`).
 *
 * #1893 — the ACP child no longer inherits the whole `process.env`; it
 * projects through an exact allowlist.  Hot-secret keys are not on that
 * allowlist (they are arbitrary, node-specific names), so the ACP spawn
 * boundary inherits them from this registry instead of from `process.env`
 * wholesale.  A key is registered when a controller initializes with
 * non-shadowed `initialManagedKeys` or applies a key via `syncEnvNow`, and
 * unregistered when deleted from the merged store or when the controller is
 * disposed.
 */
const HOT_MANAGED_KEY_REFS = new Map<string, number>();

function retainHotManagedKey(key: string): void {
  HOT_MANAGED_KEY_REFS.set(key, (HOT_MANAGED_KEY_REFS.get(key) ?? 0) + 1);
}

function releaseHotManagedKey(key: string): void {
  const next = (HOT_MANAGED_KEY_REFS.get(key) ?? 0) - 1;
  if (next <= 0) HOT_MANAGED_KEY_REFS.delete(key);
  else HOT_MANAGED_KEY_REFS.set(key, next);
}

/** Snapshot of the env keys currently managed by any hot-secret controller. */
export function hotManagedEnvKeys(): ReadonlySet<string> {
  return new Set<string>(HOT_MANAGED_KEY_REFS.keys());
}
const COMPUTED_CONFIG_ENV = new WeakMap<ReadonlySet<string>, Record<string, unknown>>();

export interface RawLauncherSecretHandshake {
  delegatedNodeId: string;
  respawnGeneration: string;
  respawnMissingSecrets: string;
  respawnScopedError: string;
}

export interface ResolvedLauncherSecretHandshake {
  launcherSecretsDelegated: boolean;
  isRespawnedGeneration: boolean;
  missingRespawnSecretKeys: string[];
  respawnScopedReadError: string | null;
}

/**
 * Read launcher-to-child secret handshake env vars ONCE at agent-node boot and immediately
 * scrub them from `env` (`process.env`) so nested child processes (daemons, scripts, tmux,
 * nested `anet node start` using an older CLI) NEVER inherit them.
 */
export function captureAndScrubLauncherSecretHandshake(env: NodeJS.ProcessEnv): RawLauncherSecretHandshake {
  const raw: RawLauncherSecretHandshake = {
    delegatedNodeId: typeof env.ANET_SCOPED_SECRETS_DELEGATED === 'string' ? env.ANET_SCOPED_SECRETS_DELEGATED.trim() : '',
    respawnGeneration: typeof env.ANET_RESPAWN_GENERATION === 'string' ? env.ANET_RESPAWN_GENERATION.trim() : '',
    respawnMissingSecrets: typeof env.ANET_RESPAWN_MISSING_SECRETS === 'string' ? env.ANET_RESPAWN_MISSING_SECRETS : '',
    respawnScopedError: typeof env.ANET_RESPAWN_SCOPED_ERROR === 'string' ? env.ANET_RESPAWN_SCOPED_ERROR.trim() : '',
  };
  delete env.ANET_SCOPED_SECRETS_DELEGATED;
  delete env.ANET_RESPAWN_GENERATION;
  delete env.ANET_RESPAWN_MISSING_SECRETS;
  delete env.ANET_RESPAWN_SCOPED_ERROR;
  return raw;
}

/**
 * Bind launcher handshake strictly to THIS node's Hub `node_id`:
 * - Missing `node_id` -> never delegated (fail-closed).
 * - Polluted `ANET_SCOPED_SECRETS_DELEGATED=1` or another node's `node_id` -> never delegated.
 * - Polluted `ANET_RESPAWN_GENERATION=1` or another node's `<other_id>:1` -> never suppresses first-start FATAL.
 */
export function resolveLauncherSecretHandshake(
  raw: RawLauncherSecretHandshake,
  nodeId: string | null | undefined,
): ResolvedLauncherSecretHandshake {
  const boundId = typeof nodeId === 'string' ? nodeId.trim() : '';
  const launcherSecretsDelegated = Boolean(boundId && raw.delegatedNodeId === boundId);

  let isRespawnedGeneration = false;
  if (raw.respawnGeneration) {
    const colonIdx = raw.respawnGeneration.lastIndexOf(':');
    if (colonIdx > 0) {
      const genNodeId = raw.respawnGeneration.slice(0, colonIdx).trim();
      const genNum = Number(raw.respawnGeneration.slice(colonIdx + 1));
      isRespawnedGeneration = Boolean(boundId && genNodeId === boundId && Number.isFinite(genNum) && genNum > 0);
    } else if (!boundId) {
      const genNum = Number(raw.respawnGeneration);
      isRespawnedGeneration = Number.isFinite(genNum) && genNum > 0;
    }
  }

  const missingRespawnSecretKeys = isRespawnedGeneration
    ? raw.respawnMissingSecrets
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s))
    : [];
  const respawnScopedReadError = isRespawnedGeneration && raw.respawnScopedError
    ? raw.respawnScopedError
    : null;

  return {
    launcherSecretsDelegated,
    isRespawnedGeneration,
    missingRespawnSecretKeys,
    respawnScopedReadError,
  };
}

export const SECRET_ACTIVATION_STATES = [
  'next_start',
  'hot_applied',
  'hot_pending_idle',
  'shadowed',
] as const;

export type SecretActivation = (typeof SECRET_ACTIVATION_STATES)[number];

export function isValidSecretActivation(v: unknown): v is SecretActivation {
  return typeof v === 'string' && (SECRET_ACTIVATION_STATES as readonly string[]).includes(v);
}

export interface HotSecretCapabilityInput {
  role?: string | null;
  runtime: string;
  grokExecutionMode?: 'acp' | 'cli';
  /** Non-empty when codex-app-server attaches to an external/shared server rather than owning a child. */
  codexAppServerUrl?: string | null;
  hasNodeSecretsDir: boolean;
  hasNodeIdentity: boolean;
}

/**
 * Determine whether this node advertises `secrets_hot_capable: true`.
 * Explicitly excludes:
 * - host_supervisor daemon (must never modify its own process.env)
 * - opencode (V2 copresence / shared serve holds model credentials outside agent-node)
 * - claude-code-cli (TUI copresence runs outside agent-node; never reaches here, also false)
 * - shared/external codex-app-server (`codexAppServerUrl` set)
 * - grok-build-cli (CLI / PTY copresence)
 */
export function isHotSecretActivationSupported(input: HotSecretCapabilityInput): boolean {
  if (!input.hasNodeSecretsDir || !input.hasNodeIdentity) return false;
  if (input.role === 'host_supervisor') return false;
  switch (input.runtime) {
    case 'claude': // claude-agent-sdk
      return true;
    case 'codex': // codex-sdk (and owned codex-stdio)
      return true;
    case 'codex-app-server': // owned subprocess only
      return !input.codexAppServerUrl;
    case 'grok': // grok-acp only (exclude grok-build-cli / TUI copresence)
      return input.grokExecutionMode !== 'cli';
    case 'antigravity': // antigravity-acp
      return true;
    case 'opencode':
    default:
      return false;
  }
}

/**
 * Compute the immutable set of keys that shadow the node/daemon secret store at startup:
 * - Any key already present in `initialEnvKeys` (outer shell / systemd / legacy secrets.env)
 * - Any key explicitly set in `config.json` `env` as a plain string, OR as `{ _envRef: OTHER }`
 *   where `OTHER !== key`.
 *   Note: same-name `{ _envRef: key }` intentionally consumes the scoped/node secret store
 *   (covered by test1053 / test1075), so it is NOT shadowed.
 */
export function computeBootShadowedKeys(opts: {
  initialEnvKeys: Iterable<string>;
  configEnv?: Record<string, unknown> | null;
}): Set<string> {
  const outer = new Set<string>(opts.initialEnvKeys);
  const shadowed = new Set<string>(outer);
  if (opts.configEnv && typeof opts.configEnv === 'object' && !Array.isArray(opts.configEnv)) {
    for (const [k, v] of Object.entries(opts.configEnv)) {
      if (typeof v === 'string') {
        shadowed.add(k);
      } else if (v && typeof v === 'object' && typeof (v as any)._envRef === 'string') {
        if ((v as any)._envRef !== k) shadowed.add(k);
      }
    }
    COMPUTED_CONFIG_ENV.set(shadowed, opts.configEnv);
  }
  COMPUTED_OUTER_KEYS.set(shadowed, outer);
  return shadowed;
}

function readConfigEnvFallback(nodeDir: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(readFileSync(join(nodeDir, 'config.json'), 'utf8'));
    if (raw && typeof raw.env === 'object' && !Array.isArray(raw.env)) return raw.env as Record<string, unknown>;
  } catch { /* ignore unreadable/absent config.json */ }
  return null;
}

/**
 * Given config.env, return all cross-name `_envRef` target keys transitively derived from `sourceKey`.
 * Example: `{ ZZ_FOO: { _envRef: "ZZ_K" }, ZZ_BAR: { _envRef: "ZZ_FOO" } }` -> `["ZZ_FOO", "ZZ_BAR"]`.
 */
export function collectDerivedEnvRefTargets(
  configEnv: Record<string, unknown> | null | undefined,
  sourceKey: string,
): string[] {
  if (!configEnv || typeof configEnv !== 'object' || Array.isArray(configEnv)) return [];
  const edges = new Map<string, string[]>();
  for (const [targetKey, val] of Object.entries(configEnv)) {
    if (val && typeof val === 'object' && typeof (val as any)._envRef === 'string') {
      const refName = (val as any)._envRef;
      if (refName && refName !== targetKey) {
        let list = edges.get(refName);
        if (!list) { list = []; edges.set(refName, list); }
        list.push(targetKey);
      }
    }
  }
  const out: string[] = [];
  const visited = new Set<string>([sourceKey]);
  const queue: string[] = [sourceKey];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of edges.get(cur) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      out.push(next);
      queue.push(next);
    }
  }
  return out;
}

function resolveRootEnvRefSource(
  configEnv: Record<string, unknown> | null | undefined,
  targetKey: string,
): string | null {
  if (!configEnv || typeof configEnv !== 'object' || Array.isArray(configEnv)) return null;
  let cur = targetKey;
  const visited = new Set<string>([targetKey]);
  let foundRef = false;
  while (true) {
    const val = configEnv[cur];
    if (val && typeof val === 'object' && typeof (val as any)._envRef === 'string') {
      const refName = (val as any)._envRef;
      if (!refName || refName === cur) return foundRef ? cur : null;
      if (visited.has(refName)) return null; // cycle
      visited.add(refName);
      foundRef = true;
      cur = refName;
      continue;
    }
    return foundRef ? cur : null;
  }
}

/**
 * Gracefully stop an owned resident child process and wait for it to actually exit,
 * so the old process cannot serve future turns with stale credentials.
 */
export async function terminateOwnedChildProcess(
  proc: ChildProcess | null | undefined,
  graceMs = 2000,
): Promise<void> {
  if (!proc) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      proc.removeListener('exit', finish);
      proc.removeListener('close', finish);
      resolve();
    };
    proc.once('exit', finish);
    proc.once('close', finish);
    try {
      proc.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
      hardTimer = setTimeout(finish, 500);
      hardTimer.unref?.();
    }, graceMs);
    killTimer.unref?.();
  });
}

export interface HotSecretApplyRequest {
  action: 'put' | 'delete' | 'reload';
  key?: string;
}

export interface HotSecretControllerDeps {
  nodeDir: string;
  env: NodeJS.ProcessEnv;
  shadowedKeys: ReadonlySet<string>;
  initialManagedKeys: Iterable<string>;
  hotCapable: boolean;
  isBusy: () => boolean;
  /** Optional config.json `env` block; falls back to computeBootShadowedKeys metadata or `<nodeDir>/config.json`. */
  configEnv?: Record<string, unknown> | null;
  /** Optional startup outer env keys (before config.env cross-name _envRef expansion). */
  outerEnvKeys?: ReadonlySet<string>;
  /** Defaults to readScopedNodeEnv(nodeDir) — reads real persisted 0600 store from disk. */
  readMergedEnv?: (nodeDir: string) => Record<string, string>;
  /**
   * Invoked after managed env keys changed while idle (or when flushing pending updates on idle):
   * - Reset cached SDK clients / close owned resident subprocesses while preserving session/thread IDs.
   * Receives changed key NAMES only (never values).
   */
  onEnvApplied?: (changedKeys: readonly string[]) => Promise<void> | void;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface HotSecretController {
  applyAfterPersist(req: HotSecretApplyRequest): Promise<SecretActivation>;
  /**
   * Apply a secret change during startup pre-sync BEFORE any resident runtime child
   * (e.g. `opencode serve`, `codex app-server`) has spawned. Keeps `managedKeys` and
   * derived `_envRef` aliases in sync even for non-hot-capable runtimes.
   * When `opts.liveOrphanChildren` is true, deletions still update `process.env` but
   * return `'next_start'` so Hub never falsely converges to `revoked_cleaned`.
   */
  applyBeforeRuntimeStart(
    req: HotSecretApplyRequest,
    opts?: { liveOrphanChildren?: boolean },
  ): Promise<SecretActivation>;
  flushPendingOnIdle(): Promise<boolean>;
  hasPending(): boolean;
  isShadowed(key: string): boolean;
  managedKeysSnapshot(): string[];
  /** Refresh tracked cross-name `_envRef` aliases after a live `config.json` update (e.g. Hub Provider bind/remove). */
  refreshConfigEnv(nextConfigEnv: Record<string, unknown> | null): void;
  /** Unregister this controller's tracked keys from the process-wide hot-secret registry. */
  dispose(): void;
}

export function createHotSecretController(deps: HotSecretControllerDeps): HotSecretController {
  const managedKeys = new Set<string>(deps.initialManagedKeys);
  const registeredHotKeys = new Set<string>();
  const registerHotKey = (k: string) => {
    if (deps.shadowedKeys.has(k) || registeredHotKeys.has(k)) return;
    registeredHotKeys.add(k);
    retainHotManagedKey(k);
  };
  const unregisterHotKey = (k: string) => {
    if (!registeredHotKeys.delete(k)) return;
    releaseHotManagedKey(k);
  };
  for (const k of managedKeys) {
    registerHotKey(k);
  }
  const readMerged = deps.readMergedEnv ?? readScopedNodeEnv;
  const log = deps.log ?? (() => {});
  const warn = deps.warn ?? (() => {});
  let currentConfigEnv: Record<string, unknown> | null = deps.configEnv !== undefined
    ? deps.configEnv
    : (COMPUTED_CONFIG_ENV.get(deps.shadowedKeys) ?? readConfigEnvFallback(deps.nodeDir));
  const outerKeys: ReadonlySet<string> = deps.outerEnvKeys
    ?? COMPUTED_OUTER_KEYS.get(deps.shadowedKeys)
    ?? deps.shadowedKeys;

  // Build map of controllable derived `_envRef` aliases: targetKey -> rootSourceKey.
  const derivedTargets = new Map<string, string>();
  const managedDerivedKeys = new Set<string>();
  const rebuildDerivedTargets = (cfgEnv: Record<string, unknown> | null) => {
    derivedTargets.clear();
    if (cfgEnv && typeof cfgEnv === 'object' && !Array.isArray(cfgEnv)) {
      for (const targetKey of Object.keys(cfgEnv)) {
        const rootSource = resolveRootEnvRefSource(cfgEnv, targetKey);
        if (!rootSource || rootSource === targetKey) continue;
        derivedTargets.set(targetKey, rootSource);
        if (!outerKeys.has(targetKey) && (managedKeys.has(rootSource) || (!outerKeys.has(rootSource) && Object.prototype.hasOwnProperty.call(deps.env, targetKey)))) {
          managedDerivedKeys.add(targetKey);
        }
      }
    }
    for (const k of [...managedDerivedKeys]) {
      if (!derivedTargets.has(k)) managedDerivedKeys.delete(k);
    }
  };
  rebuildDerivedTargets(currentConfigEnv);

  const hasBlockedDerivedAlias = (sourceKey: string): boolean => {
    for (const aliasKey of collectDerivedEnvRefTargets(currentConfigEnv, sourceKey)) {
      if (outerKeys.has(aliasKey)) return true;
    }
    return false;
  };

  let pendingApply = false;
  const pendingDeletedKeys = new Set<string>();
  let syncChain: Promise<void> = Promise.resolve();

  const syncEnvNow = (explicitDeletedKeys?: ReadonlySet<string>): Promise<void> => {
    const run = syncChain.then(async () => {
      const merged = readMerged(deps.nodeDir);
      const changed: string[] = [];
      const removedSources = new Set<string>(explicitDeletedKeys ?? []);
      for (const k of pendingDeletedKeys) removedSources.add(k);

      // 1. Apply added/updated keys that are NOT shadowed by startup env/config.
      for (const [k, v] of Object.entries(merged)) {
        if (deps.shadowedKeys.has(k)) continue;
        if (deps.env[k] !== v) {
          deps.env[k] = v;
          changed.push(k);
        }
        managedKeys.add(k);
        registerHotKey(k);
      }

      // 2. Delete ONLY keys that belong to `managedKeys` and are no longer in the merged store.
      //    Outer / system / config.json env keys are NEVER touched.
      for (const k of [...managedKeys]) {
        if (!Object.prototype.hasOwnProperty.call(merged, k)) {
          removedSources.add(k);
          if (!deps.shadowedKeys.has(k) && Object.prototype.hasOwnProperty.call(deps.env, k)) {
            delete deps.env[k];
            changed.push(k);
          }
          managedKeys.delete(k);
          unregisterHotKey(k);
        }
      }

      // 3. Repro AD (P1-②): Propagate rotations & revocations to controllable derived `_envRef` aliases
      //    (e.g. `{ ZZ_FOO: { _envRef: "ZZ_K" } }`) whose target is NOT shadowed by outer startup env.
      for (const [targetKey, rootSource] of derivedTargets) {
        if (outerKeys.has(targetKey)) continue;
        if (deps.shadowedKeys.has(rootSource)) continue;
        if (Object.prototype.hasOwnProperty.call(merged, rootSource)) {
          const nextVal = merged[rootSource];
          if (deps.env[targetKey] !== nextVal) {
            deps.env[targetKey] = nextVal;
            changed.push(targetKey);
          }
          managedDerivedKeys.add(targetKey);
        } else if (managedDerivedKeys.has(targetKey) || removedSources.has(rootSource)) {
          if (Object.prototype.hasOwnProperty.call(deps.env, targetKey)) {
            delete deps.env[targetKey];
            changed.push(targetKey);
          }
          managedDerivedKeys.delete(targetKey);
        }
      }

      pendingApply = false;
      pendingDeletedKeys.clear();

      if (changed.length > 0 && deps.onEnvApplied) {
        await deps.onEnvApplied(changed);
      }
      if (changed.length > 0) {
        log(`[hot-secrets] applied keys=[${changed.sort().join(',')}]`);
      }
    });
    // Never let a rejected sync poison subsequent syncs, and never leak secret values in warnings.
    syncChain = run.catch(() => {
      warn('[hot-secrets] sync failed; falling back to next_start');
    });
    return run;
  };

  return {
    async applyAfterPersist(req: HotSecretApplyRequest): Promise<SecretActivation> {
      // 1. Shadowed check FIRST: even after a full restart, startup env/config (or an outer-shadowed
      //    derived `_envRef` alias) would still hold the stale value.
      if (req.key && (deps.shadowedKeys.has(req.key) || hasBlockedDerivedAlias(req.key))) {
        log(`[hot-secrets] key=${req.key} shadowed by startup env/config or derived alias`);
        return 'shadowed';
      }
      // 2. Runtime capability gate.
      if (!deps.hotCapable) {
        return 'next_start';
      }
      // 3. Busy gate: defer without disturbing the in-flight turn.
      if (deps.isBusy()) {
        pendingApply = true;
        if (req.action === 'delete' && req.key) pendingDeletedKeys.add(req.key);
        log(`[hot-secrets] deferred until idle${req.key ? ` key=${req.key}` : ''}`);
        return 'hot_pending_idle';
      }
      // 4. Idle: apply immediately in-process + cycle any owned resident child.
      try {
        const deleted = req.action === 'delete' && req.key ? new Set<string>([req.key]) : undefined;
        await syncEnvNow(deleted);
        return 'hot_applied';
      } catch {
        warn('[hot-secrets] hot apply failed; fallback to next_start');
        return 'next_start';
      }
    },

    async applyBeforeRuntimeStart(
      req: HotSecretApplyRequest,
      opts?: { liveOrphanChildren?: boolean },
    ): Promise<SecretActivation> {
      if (req.key && (deps.shadowedKeys.has(req.key) || hasBlockedDerivedAlias(req.key))) {
        log(`[hot-secrets] pre-start key=${req.key} shadowed by startup env/config or derived alias`);
        return 'shadowed';
      }
      try {
        const deleted = req.action === 'delete' && req.key ? new Set<string>([req.key]) : undefined;
        await syncEnvNow(deleted);
        if (req.action === 'delete' && opts?.liveOrphanChildren) {
          return 'next_start';
        }
        return 'hot_applied';
      } catch {
        warn('[hot-secrets] pre-start env sync failed; fallback to next_start');
        return 'next_start';
      }
    },

    async flushPendingOnIdle(): Promise<boolean> {
      if (!pendingApply || !deps.hotCapable || deps.isBusy()) return false;
      try {
        await syncEnvNow();
        return true;
      } catch {
        warn('[hot-secrets] deferred hot apply failed; fallback to next_start');
        return false;
      }
    },

    hasPending(): boolean {
      return pendingApply;
    },

    isShadowed(key: string): boolean {
      return deps.shadowedKeys.has(key) || hasBlockedDerivedAlias(key);
    },

    managedKeysSnapshot(): string[] {
      return [...managedKeys].sort();
    },

    refreshConfigEnv(nextConfigEnv: Record<string, unknown> | null): void {
      currentConfigEnv = nextConfigEnv && typeof nextConfigEnv === 'object' && !Array.isArray(nextConfigEnv)
        ? nextConfigEnv
        : null;
      rebuildDerivedTargets(currentConfigEnv);
    },

    dispose(): void {
      for (const k of [...registeredHotKeys]) {
        unregisterHotKey(k);
      }
    },
  };
}
