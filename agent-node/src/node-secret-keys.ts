/**
 * #1474 (#909) — report the **names** of the keys a node actually has, never
 * their values.
 *
 * Why this exists: the client has a per-node secrets panel that was a
 * simulation (`simulateSecretSave`) with no transport behind it, and the Hub has
 * no idea which node has which env key. Before building any write channel we
 * need the read side, and the read side must be safe by construction:
 *
 *   * only the key NAMES leave this module — values are parsed and dropped here;
 *   * the file is read exactly like the loader reads it (regular file, no
 *     symlink); a symlink or a non-regular file reports nothing instead of
 *     following it;
 *   * reserved keys (PATH, LD_*, NODE_*, …) are skipped because they are not
 *     secrets and their presence says nothing about the node's configuration;
 *   * the list is sorted and capped so a pathological file cannot grow
 *     `report_status` without bound.
 *
 * A missing file is not an error: many nodes have no `secrets.env`.
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isReservedEnvKey } from "./shared/reserved-env.js";
import { readScopedNodeEnv } from "./shared/scoped-secret-env.js";
import { nodeSecretsPath, parseSecretsEnv } from "./node-secrets.js";

/** Hub's `report_status` accepts at most this many keys; keep the emitter and
 *  the receiver on the same number or the hub will silently drop the tail. */
export const SECRET_KEYS_MAX = 50;
/** Same shape the loader accepts: uppercase env identifiers, max 64 chars. */
export const SECRET_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

function readRegularFileSafe(path: string): string | null {
  try {
    const st = lstatSync(path);
    // lstat (not stat): a symlink could point at a file this node does not own.
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function collectAllSecretKeyNames(nodeDir: string | undefined | null): string[] {
  if (!nodeDir) return [];
  const keys = new Set<string>();
  const addKey = (key: string) => {
    if (!SECRET_KEY_RE.test(key)) return;
    if (isReservedEnvKey(key)) return;
    keys.add(key);
  };

  const envRaw = readRegularFileSafe(nodeSecretsPath(nodeDir));
  if (envRaw !== null) {
    try {
      const parsed = parseSecretsEnv(envRaw);
      for (const key of Object.keys(parsed.values)) addKey(key);
    } catch {
      // Ignore malformed secrets.env; never leak values or break heartbeats.
    }
  }

  // #5505 — also read key NAMES from `<nodeDir>/node-secrets.json` written by
  // Hub's independent node-secrets lane (and ChatSecretCard). Values are never
  // returned or logged.
  const jsonRaw = readRegularFileSafe(join(nodeDir, "node-secrets.json"));
  if (jsonRaw !== null) {
    try {
      const parsed = JSON.parse(jsonRaw) as { values?: unknown };
      if (parsed && typeof parsed === "object" && parsed.values && typeof parsed.values === "object" && !Array.isArray(parsed.values)) {
        for (const [key, val] of Object.entries(parsed.values as Record<string, unknown>)) {
          if (typeof val !== "string" || !val) continue;
          addKey(key);
        }
      }
    } catch {
      // Ignore malformed node-secrets.json.
    }
  }

  // Also collect key NAMES from daemon-scoped inherited secrets (secrets-source.json
  // → daemon scoped-secrets.json defaults + per-node overrides). Values are immediately
  // discarded here; only validated non-reserved key names leave this module.
  try {
    const scoped = readScopedNodeEnv(nodeDir);
    for (const [key, val] of Object.entries(scoped)) {
      if (typeof val !== "string" || !val) continue;
      addKey(key);
    }
  } catch {
    // Ignore missing/unverified daemon scoped-secrets store; never break callers.
  }

  return [...keys].sort();
}

export function collectSecretKeys(nodeDir: string | undefined | null): string[] {
  return collectAllSecretKeyNames(nodeDir).slice(0, SECRET_KEYS_MAX);
}

/**
 * Format a concise, prominent prompt notice listing ONLY the configured secret
 * env var NAMES for this node (never values). Returns "" when no keys exist so
 * nodes without secrets incur zero prompt overhead.
 */
export function formatConfiguredSecretKeysGuidance(keys: readonly string[]): string {
  const safe = [...new Set(keys.filter(k => SECRET_KEY_RE.test(k) && !isReservedEnvKey(k)))].sort().slice(0, SECRET_KEYS_MAX);
  if (safe.length === 0) return "";
  const list = safe.map(k => `\`${k}\``).join("、");
  return `【当前节点已配置的密钥环境变量】${list}（值已自动注入运行环境，需要凭据/Token 时优先核对上述变量名并用 \`$VAR\` / \`process.env.VAR\` 直接引用，严禁打印、回显或写入明文值；仅当确实缺少所需凭据时才调用 \`request_secret\`）。`;
}

export interface SecretKeysHintTracker {
  /** Returns a one-line notice on first non-empty turn or whenever the key set changes; "" otherwise. */
  nextHint(): string;
  /** Reset tracking (e.g. when a new session starts). */
  reset(): void;
}

/**
 * Stateful tracker for persistent-session runtimes (OpenCode, Codex, Codex App-Server):
 * surfaces configured secret key names once per session and again immediately if keys
 * are hot-added/removed, adding 0 bytes on unchanged subsequent turns.
 */
export function createSecretKeysHintTracker(
  getKeys: () => readonly string[],
  initialAnnouncedKeys?: readonly string[],
): SecretKeysHintTracker {
  let lastSig: string | null = initialAnnouncedKeys !== undefined
    ? [...new Set(initialAnnouncedKeys.filter(k => SECRET_KEY_RE.test(k) && !isReservedEnvKey(k)))].sort().slice(0, SECRET_KEYS_MAX).join(",")
    : null;
  let hadNonEmpty = Boolean(lastSig);

  return {
    nextHint(): string {
      const keys = [...new Set(getKeys().filter(k => SECRET_KEY_RE.test(k) && !isReservedEnvKey(k)))].sort().slice(0, SECRET_KEYS_MAX);
      const sig = keys.join(",");
      if (sig === lastSig) return "";
      const prevHad = hadNonEmpty;
      lastSig = sig;
      hadNonEmpty = keys.length > 0;
      if (keys.length === 0) {
        return prevHad ? "【当前节点已配置的密钥环境变量】已清空（当前节点无已注入的自定义密钥环境变量）。" : "";
      }
      return formatConfiguredSecretKeysGuidance(keys);
    },
    reset(): void {
      lastSig = null;
      hadNonEmpty = false;
    },
  };
}

export function prependConfiguredSecretKeysHint(task: string, hint: string): string {
  return hint ? `${hint}\n\n${task}` : task;
}
