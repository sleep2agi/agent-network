// Compute the exact set of env var names that an OpenCode node can actually
// deliver into its `opencode serve` subprocess.
//
// Why this exists (P1 ②):
// - OpenCode V1 (`opencode-ai`) forwards NO custom/provider secrets into `serve`
//   (`PASSTHROUGH_ENV_KEYS` only) -> deliverable set is ALWAYS empty `[]`.
// - OpenCode V2 (`@opencode/cli`) forwards ONLY credentials declared in private
//   0600 `.config/opencode/opencode.json` `providers.*.env` that ALSO appear in
//   `config.json` `env` (resolving `_envRef` chains to their root source key).
// - Advertising `secret_grants_deliverable_keys` lets Hub refuse non-deliverable
//   grants (e.g. GitHub tokens on an OpenCode node) with a clear message instead
//   of falsely reporting `synced`.

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isReservedEnvKey } from "../shared/reserved-env";

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BLOCKED_PREFIXES = ["ANET_", "COMMHUB_", "OPENCODE_"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readPrivateOpencodeJson(path: string): string | undefined {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return undefined;
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return undefined;
  if ((st.mode & 0o777) !== 0o600) return undefined;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  } catch {
    return undefined;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino) {
      return undefined;
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function isAllowedProviderEnvName(name: unknown): name is string {
  return typeof name === "string"
    && ENV_NAME.test(name)
    && !isReservedEnvKey(name)
    && !BLOCKED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function resolveDeliverableSourceKey(
  configEnv: Record<string, unknown>,
  providerEnvName: string,
): string | null {
  if (!Object.prototype.hasOwnProperty.call(configEnv, providerEnvName)) return null;
  let cur = providerEnvName;
  const visited = new Set<string>([providerEnvName]);
  for (let depth = 0; depth < 8; depth++) {
    const entry = configEnv[cur];
    if (typeof entry === "string") {
      // Plain string in config.json shadows vault grants; vault delivery cannot override it.
      return null;
    }
    if (isPlainRecord(entry) && typeof entry._envRef === "string") {
      const ref = entry._envRef.trim();
      if (!isAllowedProviderEnvName(ref)) return null;
      if (ref === cur) return ref;
      if (visited.has(ref)) return null;
      visited.add(ref);
      if (Object.prototype.hasOwnProperty.call(configEnv, ref)) {
        cur = ref;
        continue;
      }
      return ref;
    }
    // Non-string, non-_envRef placeholder entry -> directly backed by `cur`.
    return isAllowedProviderEnvName(cur) ? cur : null;
  }
  return null;
}

export interface CollectOpenCodeDeliverableSecretKeysOptions {
  generation: "v1" | "v2";
  workDir: string;
  configEnv?: Record<string, unknown> | null;
}

/**
 * Returns the sorted unique list of env var names that a vault grant can
 * actually deliver into this OpenCode node's `opencode serve` subprocess,
 * or `undefined` when OpenCode V2's `opencode.json` is transiently missing,
 * half-written/unparseable, a symlink, or has unsafe permissions (Repro KA:
 * distinguish "cannot read right now -> omit field" from explicit `[]`).
 * OpenCode V1 always returns `[]` because V1 forwards no provider/custom secrets.
 */
export function collectOpenCodeDeliverableSecretKeys(
  opts: CollectOpenCodeDeliverableSecretKeysOptions,
): string[] | undefined {
  if (opts.generation !== "v2") return [];

  const text = readPrivateOpencodeJson(join(opts.workDir, ".config", "opencode", "opencode.json"));
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) return undefined;
  if (parsed.providers !== undefined && !isPlainRecord(parsed.providers)) return undefined;

  const configEnv = isPlainRecord(opts.configEnv) ? opts.configEnv : null;
  if (!configEnv || !isPlainRecord(parsed.providers)) return [];

  const out = new Set<string>();
  for (const [providerId, raw] of Object.entries(parsed.providers)) {
    if (!PROVIDER_ID.test(providerId) || !isPlainRecord(raw)) continue;
    if (!Array.isArray(raw.env)) continue;
    for (const name of raw.env) {
      if (!isAllowedProviderEnvName(name)) continue;
      const sourceKey = resolveDeliverableSourceKey(configEnv, name);
      if (sourceKey) out.add(sourceKey);
    }
  }
  return [...out].sort();
}
