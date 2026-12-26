// #1893 — Shared environment allowlist boundary for every ACP child process
// spawned by agent-node's headless ACP runtimes (grok-build-acp, agy, ...).
//
// The sibling grok-build-cli lane already builds its child env from an exact
// allowlist (see `../grok-child-env.ts`, "build from an empty object").  The
// ACP lane used to copy `process.env` verbatim into the ACP child and layer
// `opts.env` / `managedChildEnv` on top, leaking every secret from config
// `env` blocks and shell proxy vars into the agent subprocess.
//
// This module re-projects any candidate environment through the same reviewed
// key set, with only the ACP-specific keys the node actually reads or injects
// on the node side added to that allowlist.  Keys not on the final allowlist
// are silently dropped — the boundary is exact, not a blocklist.

import {
  GROK_CHILD_ENV_KEYS,
  GROK_CHILD_INHERITED_ENV_KEYS,
  GROK_CHILD_WINDOWS_INHERITED_ENV_KEYS,
  GROK_CHILD_CONTROLLED_ENV_KEYS,
  type GrokChildInheritedPlatform,
} from "../grok-child-env";
import { hotManagedEnvKeys } from "../hot-secrets";

/**
 * Overlay keys the ACP node-side code reads from, or deliberately injects into,
 * the child environment.  These are the ONLY additions on top of the shared
 * Grok child allowlist; they are not "inherit the whole world" — they are the
 * specific, reviewed keys this lane actually depends on.
 *
 *   - `ANET_GROK_BACKEND_TOOLS_HINT`: read by the ACP runtime from `childEnv`
 *     to decide whether to request x.ai backend tools on `initialize`/
 *     `session/new|load`.  When unset, the runtime defaults to "on".
 *   - `ANET_GROK_TUI_FALLBACK`: read by the ACP runtime from `childEnv` to
 *     surface the historical "TUI exec deferred" warning on stderr.
 *   - `ANET_MANAGED_NODE_ID` / `ANET_MANAGED_BOOT_ID` / `ANET_MANAGED_NODE_DIR`:
 *     injected by the node via `managedChildEnv` so `/proc/<pid>/environ`
 *     proves ownership of a long-lived ACP child.
 *   - `GROK_CODE_XAI_API_KEY`: written to `process.env` by the hot-secret
 *     controller and intentionally forwarded so a rotated key reaches the ACP
 *     child without a node restart.
 *
 * Everything else (proxy vars, config `env` secrets, shell `PATH` beyond the
 * allowlisted `PATH` key, `NO_COLOR`, `COMMHUB_TOKEN`, cloud creds, ...) is
 * not on this list and is dropped.
 */
export const ACP_CHILD_OVERLAY_ENV_KEYS: readonly string[] = [
  "ANET_GROK_BACKEND_TOOLS_HINT",
  "ANET_GROK_TUI_FALLBACK",
  "ANET_MANAGED_NODE_ID",
  "ANET_MANAGED_BOOT_ID",
  "ANET_MANAGED_NODE_DIR",
  "GROK_CODE_XAI_API_KEY",
];

/**
 * Complete allowlist for any ACP child process.
 *
 *   · The shared Grok child key set (inherited + Windows + controlled);
 *   · Plus the ACP-specific overlay keys above.
 *
 * `projectAcpChildEnv` enforces the set-equality invariant: every key in the
 * projected result must be a member of this set.
 */
export const ACP_CHILD_ENV_KEYS: ReadonlySet<string> = new Set<string>([
  ...GROK_CHILD_INHERITED_ENV_KEYS,
  ...GROK_CHILD_WINDOWS_INHERITED_ENV_KEYS,
  ...GROK_CHILD_CONTROLLED_ENV_KEYS,
  ...ACP_CHILD_OVERLAY_ENV_KEYS,
]);

/**
 * Re-project a candidate environment at the ACP spawn boundary.
 *
 * Same shape as `projectGrokChildEnv` but uses the ACP allowlist so the six
 * overlay keys survive.  The `expectedEnv` argument, when provided, enforces
 * that the projected result equals `expectedEnv` projected through the same
 * allowlist — so the caller's reviewed env is the only source of truth.
 */
export function projectAcpChildEnv(
  candidate: NodeJS.ProcessEnv,
  expectedEnv?: NodeJS.ProcessEnv,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidate)) {
    if (!ACP_CHILD_ENV_KEYS.has(key) || value === undefined) continue;
    env[key] = value;
  }
  if (!env.PATH) env.PATH = "/usr/local/bin:/usr/bin:/bin";
  if (expectedEnv) {
    const expected = projectAcpChildEnv(expectedEnv);
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(env)])].sort();
    for (const key of keys) {
      if (env[key] !== expected[key]) {
        throw new Error(`ACP child environment changed at spawn boundary: ${key}`);
      }
    }
  }
  return env;
}

const ACP_INHERITED_HOME_KEYS: readonly string[] = [
  "HOME",
  "GROK_HOME",
  "GROK_AUTH_PATH",
];

const ACP_WINDOWS_INHERITED_HOME_KEYS: readonly string[] = [
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
];

/**
 * Project `parentEnv` (typically `process.env`) through the reviewed ACP
 * inherited allowlist:
 *   1. The shared Grok child inherited system keys (POSIX, plus Windows
 *      system keys on `win32`);
 *   2. Home/Grok path pointers (`HOME`, `GROK_HOME`, `GROK_AUTH_PATH`, plus
 *      `USERPROFILE` / `HOMEDRIVE` / `HOMEPATH` on `win32`) so default-home
 *      ACP runs locate their own auth state unless explicitly overridden;
 *   3. The reviewed `ACP_CHILD_OVERLAY_ENV_KEYS` when present in `parentEnv`
 *      (e.g. `GROK_CODE_XAI_API_KEY`, `ANET_GROK_*`, `ANET_MANAGED_*`);
 *   4. Live hot-secret keys currently registered in `hotManagedEnvKeys()` so
 *      initial and rotated Hub secrets reach ACP children without a restart.
 *
 * Every other key in `parentEnv` (ambient config `env` secrets, `COMMHUB_TOKEN`,
 * `AWS_SECRET_ACCESS_KEY`, `XAI_API_KEY`, shell proxy vars, etc.) is dropped.
 */
export function projectAcpInheritedEnv(
  parentEnv: NodeJS.ProcessEnv,
  platform: GrokChildInheritedPlatform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const inherited: readonly string[] = platform === "win32"
    ? [
        ...GROK_CHILD_INHERITED_ENV_KEYS,
        ...GROK_CHILD_WINDOWS_INHERITED_ENV_KEYS,
        ...ACP_INHERITED_HOME_KEYS,
        ...ACP_WINDOWS_INHERITED_HOME_KEYS,
      ]
    : [...GROK_CHILD_INHERITED_ENV_KEYS, ...ACP_INHERITED_HOME_KEYS];
  for (const key of inherited) {
    const value = parentEnv[key];
    if (value !== undefined && value !== "") env[key] = value;
  }
  // Inherit reviewed ACP overlay keys when present in `parentEnv` (e.g.
  // `GROK_CODE_XAI_API_KEY` written by the hot-secret controller, and
  // `ANET_GROK_BACKEND_TOOLS_HINT` / `ANET_GROK_TUI_FALLBACK` read from
  // `childEnv` by the ACP runtime).
  for (const key of ACP_CHILD_OVERLAY_ENV_KEYS) {
    const value = parentEnv[key];
    if (value !== undefined && value !== "") env[key] = value;
  }
  // Inherit live hot-secret keys managed by any active controller (both
  // `initialManagedKeys` at cold start and keys applied on rotation). The
  // registry holds key names only, never values.
  for (const key of hotManagedEnvKeys()) {
    if (ACP_CHILD_OVERLAY_ENV_KEYS.includes(key)) continue;
    const value = parentEnv[key];
    if (value !== undefined && value !== "") env[key] = value;
  }
  return env;
}

/**
 * Filter caller-supplied `opts.env` before merging onto `projectAcpInheritedEnv`.
 *
 * #1893 defense-in-depth: if a caller spreads `process.env` into `opts.env`
 * (e.g. `{ ...process.env, HOME: ... }`), any unallowlisted key whose value
 * matches `parentEnv` verbatim (not in `ACP_CHILD_ENV_KEYS` and not in
 * `hotManagedEnvKeys()`) is dropped instead of bypassing the allowlist.
 * Explicit caller overrides (allowlisted keys, hot-managed keys, isolated
 * `HOME`/`XDG_CONFIG_HOME`, or test/controlled keys absent from `parentEnv`)
 * survive intact.
 */
export function filterAcpExplicitEnv(
  optsEnv: NodeJS.ProcessEnv | undefined,
  parentEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (!optsEnv) return {};
  const hotKeys = hotManagedEnvKeys();
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(optsEnv)) {
    if (value === undefined) continue;
    if (ACP_CHILD_ENV_KEYS.has(key) || hotKeys.has(key)) {
      filtered[key] = value;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(parentEnv, key) && parentEnv[key] === value) {
      continue;
    }
    filtered[key] = value;
  }
  return filtered;
}

// Re-export for test ergonomics.
export { GROK_CHILD_ENV_KEYS };
