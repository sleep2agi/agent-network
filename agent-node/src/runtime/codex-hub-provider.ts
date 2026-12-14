// #6162 (PR B) — Global Hub Provider mapping, isolated CODEX_HOME/config.toml merge,
// private 0600 atomic write, Vault secretKeyRef wiring, key rotation, rollback
// protection, and clean switch-back to default OpenAI login for Codex runtimes
// (`codex-app-server` / `codex-sdk`).
//
// Security & operational invariants (aligned with `claude-hub-provider.ts`,
// `codex-home-enforce.ts`, `node-secrets.ts`, and `hot-secrets.ts`):
//   1. Strictly accepts OpenAI-compatible protocols (`openai-responses` -> wire_api="responses",
//      `openai-chat-completions` -> wire_api="chat"). Rejects `anthropic-messages` and any
//      other protocol with `unsupported_protocol_for_runtime`.
//   2. Strictly isolates Codex config inside `<nodeDir>/codex-home/config.toml` (0600,
//      parent dir 0700). NEVER reads, writes, or mutates user global `~/.codex/` or any
//      external/neighbor CODEX_HOME path (fails closed with `unsafe_codex_home`).
//   3. NEVER writes plaintext API keys into `config.toml`, `config.json`, return payloads,
//      or logs:
//      - `codex-home/config.toml` writes `model`, `model_provider = "hub_<id>"`, and
//        `[model_providers.hub_<id>]` with `name`, `base_url`, `env_key = "HUB_CODEX_PROVIDER_API_KEY"`,
//        and `wire_api`.
//      - `config.json` sets `model`, `codexHome`, `codexModelProvider`,
//        `env.HUB_CODEX_PROVIDER_API_KEY = { _envRef: <secretEnvKey> }`, and redacted
//        `hubProvider` metadata.
//      - When a Vault grant (`vault-grants.json` / `memory_only`) or `runtimeEnv` already
//        provides `<secretEnvKey>`, zero plaintext touches disk; missing Vault secrets fail
//        closed with `vault_secret_missing`.
//      - When a direct `apiKey` is supplied (first apply or rotation), it is persisted
//        exclusively into `<nodeDir>/secrets.env` (mode 0600, atomic O_NOFOLLOW write),
//        preserving all unrelated keys and comments.
//   4. Symlink / non-regular-file / non-0600 / cross-owner fail-closed checks on
//      `config.json`, `secrets.env`, and `codex-home/config.toml`, plus transactional
//      rollback across all touched files if any write fails.
//   5. Clean removal (`removeCodexHubProvider`) strips only the Hub-managed provider table
//      and env ref, preserves unrelated `[mcp_servers.*]` / `[projects.*]` tables and
//      `codex-home/auth.json`, and restores default OpenAI login state cleanly.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { NODE_SECRETS_FILE_NAME, parseSecretsEnv } from "../node-secrets";
import {
  sanitizeOpenCodeV2ProviderText,
  type OpenCodeV2CustomProviderSummary,
} from "../shared/opencode-v2-provider-contract";
import { isReservedEnvKey } from "../shared/reserved-env";
import { readScopedNodeEnv } from "../shared/scoped-secret-env";
import { renameOverExistingSync } from "../shared/windows-rename-retry";

export const CODEX_APP_SERVER_RUNTIME = "codex-app-server" as const;
export const CODEX_SDK_RUNTIME = "codex-sdk" as const;
export type CodexNodeRuntime = typeof CODEX_APP_SERVER_RUNTIME | typeof CODEX_SDK_RUNTIME;

export const CODEX_HUB_PROVIDER_PROTOCOLS = [
  "openai-responses",
  "openai-chat-completions",
] as const;
export type CodexHubProviderProtocol = (typeof CODEX_HUB_PROVIDER_PROTOCOLS)[number];
export type CodexWireApi = "responses" | "chat";

/**
 * Env variable name referenced by `[model_providers.<id>].env_key` in
 * `<nodeDir>/codex-home/config.toml` and mapped via `config.json` `env._envRef`.
 * Kept distinct from `HUB_CODEX_<ID>_API_KEY` in `secrets.env` so `loadNodeSecrets`
 * (`explicitConfigKeys`) and `hot-secrets.ts` (`collectDerivedEnvRefTargets`) wire seamlessly.
 */
export const CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY = "HUB_CODEX_PROVIDER_API_KEY" as const;

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CODEX_TABLE_KEY_RE = /^hub_[a-z0-9][a-z0-9_-]{0,59}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SECRET_SHAPED_RE = /^(sk-|ntok_|utok_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA|AIza|ya29\.|glpat-|eyJ)/i;
const BLOCKED_ENV_PREFIXES = ["ANET_", "COMMHUB_", "OPENCODE_"] as const;
const MAX_MODELS = 200;

const CODEX_APP_SERVER_ALIASES = new Set<string>([
  "codex-app-server",
  "codex-app-server-sdk",
  "codex",
  "codex-cli",
]);
const CODEX_SDK_ALIASES = new Set<string>(["codex-sdk"]);

const CODEX_MANAGED_TOML_KEYS = ["name", "base_url", "env_key", "wire_api"] as const;
const CODEX_CONFLICTING_AUTH_KEYS = new Set<string>([
  "requires_openai_auth",
  "experimental_bearer_token",
  "auth",
  "http_headers",
  "env_http_headers",
]);

export type CodexHubProviderErrorCode =
  | "invalid_node_dir"
  | "unsafe_codex_home"
  | "unsupported_protocol_for_runtime"
  | "hub_provider_disabled"
  | "invalid_hub_provider"
  | "invalid_base_url"
  | "invalid_model_id"
  | "invalid_env_name"
  | "reserved_env_name"
  | "invalid_api_key"
  | "vault_secret_missing"
  | "unsafe_file"
  | "invalid_config_json"
  | "invalid_config_toml"
  | "invalid_secrets_env"
  | "write_failed"
  | "not_found";

export class CodexHubProviderError extends Error {
  readonly code: CodexHubProviderErrorCode;

  constructor(
    code: CodexHubProviderErrorCode,
    message: string,
    knownSecrets?: readonly (string | undefined | null)[],
  ) {
    const safeMsg =
      sanitizeOpenCodeV2ProviderText(message, { maxChars: 240, knownSecrets }) ||
      `codex_hub_provider_${code}`;
    super(safeMsg);
    this.name = "CodexHubProviderError";
    this.code = code;
  }
}

export interface CodexHubProviderInput {
  id: string;
  label: string;
  enabled?: boolean;
  protocol: string;
  baseUrl: string;
  models: readonly string[];
  /** Optional Vault / env secret reference name (e.g. `OPENAI_CORP_KEY`). */
  secretKeyRef?: string;
  /** Optional Hub Provider revision number tracked for drift detection. */
  revision?: number;
}

export interface CodexHubProviderMetadata {
  id: string;
  label: string;
  protocol: CodexHubProviderProtocol;
  wireApi: CodexWireApi;
  codexProviderId: string;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  secretKeyRef: string;
  envKey: typeof CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY;
  revision?: number;
  appliedAt?: string;
  /** Optional prior `model` recorded before Hub Provider took over, restored on clean removal. */
  previousModel?: string;
  /** #6198 — Last active official OpenAI account model captured before switching to Hub Provider(s). */
  lastOfficialModel?: string;
  /** Optional prior top-level `forced_login_method` in `config.toml`, restored on clean removal. */
  previousForcedLoginMethod?: string;
}

export type CodexModelSourceKind = "official_account" | "hub_provider";

/** #6198 — Authoritative Codex active model source snapshot projected to Hub & clients. */
export interface CodexModelSourceSnapshot {
  kind: CodexModelSourceKind;
  provider_id?: string | null;
  provider_label?: string | null;
  protocol?: CodexHubProviderProtocol | null;
  model?: string | null;
  revision?: number | null;
  generation?: number | null;
  pending?: boolean;
  updated_at?: number | null;
}

export type CodexHubCredentialSource = "vault_grant" | "secrets_env" | "runtime_env" | "missing";

/** Secret-free readback summary of the Hub Provider currently bound to a Codex node. */
export interface CodexHubProviderSummary extends CodexHubProviderMetadata {
  credentialPresent: boolean;
  credentialSource: CodexHubCredentialSource;
}

export interface MappedCodexHubProvider {
  id: string;
  label: string;
  protocol: CodexHubProviderProtocol;
  wireApi: CodexWireApi;
  codexProviderId: string;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  secretEnvKey: string;
  codexEnvKey: typeof CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY;
  revision?: number;
  configPatch: {
    model: string;
    codexModelProvider: string;
    env: {
      [CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]: { _envRef: string };
    };
    hubProvider: CodexHubProviderMetadata;
  };
}

export interface CodexHubProviderApplyHint {
  strategy: "controlled_restart";
  requiresRestart: true;
  reason: "codex_config_toml_loaded_at_start";
}

export type CodexAtomicFileWriter = (nodeDir: string, filePath: string, content: string, label: string) => void;

export interface ApplyCodexHubProviderOptions {
  /** #6198 — Optional explicit model to activate atomically (must belong to `hub.models`). Takes precedence over `defaultModel`. */
  selectedModel?: string;
  /** Override default model (must be present in `hub.models`). Defaults to `hub.models[0]`. */
  defaultModel?: string;
  /**
   * Optional plaintext API key to write privately into `<nodeDir>/secrets.env` (0600)
   * when not relying solely on an existing Vault grant. NEVER written to `config.toml`,
   * `config.json`, or logs.
   */
  apiKey?: string;
  /**
   * When true, allows pre-provisioning `config.json` and `codex-home/config.toml` with a
   * Vault `secretKeyRef` before Vault sync populates `vault-grants.json`.
   * Default `false` (fail-closed with `vault_secret_missing`).
   */
  allowUnresolvedVaultRef?: boolean;
  /** Optional read-only runtime environment inspected when checking credential availability. */
  runtimeEnv?: Readonly<Record<string, string | undefined>>;
  /**
   * Optional live `process.env` reference updated ONLY after all atomic disk writes succeed
   * (so subsequent controlled restarts / child launches observe the updated env cleanly).
   */
  liveEnv?: NodeJS.ProcessEnv;
  /** Optional sanitized logger (receives provider IDs and env key names only — never secret values). */
  log?: (line: string) => void;
  /** Optional timestamp override for deterministic tests. */
  nowIso?: string;
  /** Optional override for global `~/.codex` path (primarily for deterministic unit tests). */
  userGlobalCodexDir?: string;
  /** Internal/test hook for deterministic atomic-write failure & rollback verification. */
  writeFileAtomic?: CodexAtomicFileWriter;
}

export interface ApplyCodexHubProviderResult {
  created: boolean;
  rotated: boolean;
  changedFields: string[];
  codexHome: string;
  provider: CodexHubProviderSummary;
  /** Env key written to `<nodeDir>/secrets.env` when `apiKey` was supplied. */
  envWritten?: string;
  apply: CodexHubProviderApplyHint;
}

export interface RemoveCodexHubProviderOptions {
  /** When set, fail with `not_found` unless the currently bound provider ID matches. */
  expectedProviderId?: string;
  /** #6198 — Optional explicit official model to activate when switching back from Hub Provider. */
  restoreModel?: string;
  /** When true, prunes an orphaned `HUB_CODEX_*` entry from `<nodeDir>/secrets.env`. */
  removeOrphanedSecretEnv?: boolean;
  /**
   * When true (default), restores `lastOfficialModel` / `previousModel` recorded before applying
   * the Hub Provider; otherwise clears Hub-managed model in `config.toml` so Codex uses its default
   * OpenAI login model.
   */
  restorePreviousModel?: boolean;
  /** Optional live `process.env` to clean Hub-managed Codex provider keys on removal. */
  liveEnv?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  userGlobalCodexDir?: string;
  writeFileAtomic?: CodexAtomicFileWriter;
}

export interface RemoveCodexHubProviderResult {
  id: string;
  codexProviderId: string;
  removed: true;
  removedEnvNames: string[];
  restoredDefaultOpenAiLogin: true;
  /** Official model restored (from explicit `restoreModel` or saved `lastOfficialModel`), if any. */
  restoredModel?: string;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function codexNodeConfigPath(nodeDir: string): string {
  return join(nodeDir, "config.json");
}

export function codexNodeSecretsPath(nodeDir: string): string {
  return join(nodeDir, NODE_SECRETS_FILE_NAME);
}

export function codexNodeHomeDir(nodeDir: string): string {
  return join(nodeDir, "codex-home");
}

export function codexNodeConfigTomlPath(nodeDir: string): string {
  return join(codexNodeHomeDir(nodeDir), "config.toml");
}

export function isSupportedCodexHubProviderProtocol(
  protocol: unknown,
): protocol is CodexHubProviderProtocol {
  return protocol === "openai-responses" || protocol === "openai-chat-completions";
}

export function codexWireApiForProtocol(protocol: CodexHubProviderProtocol): CodexWireApi {
  return protocol === "openai-chat-completions" ? "chat" : "responses";
}

/** Normalize raw runtime string to canonical Codex node runtime, or `null` if non-Codex. */
export function normalizeCodexRuntime(runtime: unknown): CodexNodeRuntime | null {
  if (typeof runtime !== "string") return null;
  const trimmed = runtime.trim().toLowerCase();
  if (CODEX_APP_SERVER_ALIASES.has(trimmed)) return CODEX_APP_SERVER_RUNTIME;
  if (CODEX_SDK_ALIASES.has(trimmed)) return CODEX_SDK_RUNTIME;
  return null;
}

/** Returns true when a raw or normalized runtime identifier refers to a Codex runtime. */
export function isCodexRuntime(runtime: unknown): boolean {
  return normalizeCodexRuntime(runtime) !== null;
}

/**
 * Safely inspect `<nodeDir>/config.json` (O_NOFOLLOW, regular single-link file)
 * and return its declared `runtime` string, or `null` when unavailable/untrusted.
 */
export function readCodexNodeRuntime(nodeDir: string): string | null {
  let dir: string;
  try {
    dir = assertNodeDir(nodeDir);
  } catch {
    return null;
  }
  const configPath = codexNodeConfigPath(dir);
  let st;
  try {
    st = lstatSync(configPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return null;
  let fd: number;
  try {
    fd = openSync(configPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  } catch {
    return null;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(fd, "utf8"));
    return isPlainRecord(parsed) && typeof parsed.runtime === "string" && parsed.runtime.trim()
      ? parsed.runtime.trim()
      : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Project a redacted `CodexHubProviderSummary` into the Hub-compatible
 * `OpenCodeV2CustomProviderSummary` shape used by the encrypted provider relay ack.
 * Strictly secret-free (never includes API keys or header values).
 */
export function toCodexHubProviderCustomSummary(
  summary: CodexHubProviderSummary,
): OpenCodeV2CustomProviderSummary {
  return {
    id: summary.id,
    name: summary.label,
    settings: { baseURL: summary.baseUrl },
    headerKeys: [],
    envNames: [summary.secretKeyRef],
    credentialPresent: summary.credentialPresent,
    models: summary.models.map((modelID) => ({
      modelID,
      name: modelID,
    })),
  };
}

export function isValidCodexModelId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!MODEL_ID_RE.test(value)) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//") || value.includes("..")) return false;
  if (/[\s\u0000-\u001F\u007F]/.test(value)) return false;
  if (value.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  if (SECRET_SHAPED_RE.test(value)) return false;
  return true;
}

export function assertValidCodexHubProviderId(id: unknown): string {
  if (typeof id !== "string" || !PROVIDER_ID_RE.test(id) || SECRET_SHAPED_RE.test(id)) {
    throw new CodexHubProviderError(
      "invalid_hub_provider",
      "hub provider id must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
    );
  }
  return id;
}

/**
 * Derive a deterministic, safe bare TOML table key under `[model_providers.<key>]`.
 * Always prefixed with `hub_` so it can never shadow Codex's built-in `openai` provider.
 */
export function codexHubProviderTableKey(providerId: string): string {
  const id = assertValidCodexHubProviderId(providerId);
  const slug = id
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_")
    .replace(/^_+/, "")
    .slice(0, 56);
  const candidate = `hub_${slug || "provider"}`;
  if (!CODEX_TABLE_KEY_RE.test(candidate)) {
    throw new CodexHubProviderError(
      "invalid_hub_provider",
      "derived codex provider table key is invalid",
    );
  }
  return candidate;
}

export function assertValidCodexHubBaseUrl(
  value: unknown,
  knownSecrets?: readonly (string | undefined | null)[],
): string {
  if (typeof value !== "string" || !value || value.length > 2_048 || /[\s\u0000-\u001F\u007F]/.test(value)) {
    throw new CodexHubProviderError("invalid_base_url", "baseUrl must be a single-line URL", knownSecrets);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new CodexHubProviderError("invalid_base_url", "baseUrl is not a valid URL", knownSecrets);
  }
  if (parsed.username || parsed.password) {
    throw new CodexHubProviderError(
      "invalid_base_url",
      "baseUrl must not contain embedded credentials",
      knownSecrets,
    );
  }
  if (parsed.search || parsed.hash) {
    throw new CodexHubProviderError(
      "invalid_base_url",
      "baseUrl must not contain query or fragment",
      knownSecrets,
    );
  }
  const isLoopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol === "http:" && !isLoopback) {
    throw new CodexHubProviderError(
      "invalid_base_url",
      "baseUrl must use https:// (or http:// only on loopback)",
      knownSecrets,
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CodexHubProviderError(
      "invalid_base_url",
      "baseUrl scheme must be https or loopback http",
      knownSecrets,
    );
  }
  return value;
}

export function assertValidCodexHubEnvName(name: unknown): string {
  if (typeof name !== "string" || !ENV_NAME_RE.test(name)) {
    throw new CodexHubProviderError(
      "invalid_env_name",
      "secretKeyRef must match ^[A-Z][A-Z0-9_]{0,63}$",
    );
  }
  if (isReservedEnvKey(name) || BLOCKED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    throw new CodexHubProviderError(
      "reserved_env_name",
      `env variable ${name} is reserved and cannot be used for Hub providers`,
    );
  }
  return name;
}

export function defaultCodexHubProviderEnvName(providerId: string): string {
  const id = assertValidCodexHubProviderId(providerId);
  const normalized = id.toUpperCase().replace(/[^A-Z0-9]/g, "_").replace(/_+/g, "_");
  const candidate = `HUB_CODEX_${normalized.slice(0, 44)}_API_KEY`;
  return assertValidCodexHubEnvName(candidate);
}

function assertNodeDir(nodeDir: string): string {
  if (typeof nodeDir !== "string" || !nodeDir.trim() || /[\u0000-\u001F\u007F]/.test(nodeDir)) {
    throw new CodexHubProviderError("invalid_node_dir", "nodeDir must be a valid absolute path");
  }
  if (!isAbsolute(nodeDir)) {
    throw new CodexHubProviderError("invalid_node_dir", "nodeDir must be an absolute normalized path");
  }
  const resolved = resolve(nodeDir);
  if (resolved !== nodeDir && !nodeDir.endsWith("/") && !nodeDir.endsWith("\\")) {
    throw new CodexHubProviderError("invalid_node_dir", "nodeDir must be an absolute normalized path");
  }
  return resolved;
}

function isSameOrInsidePath(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function assertNoSymlinkAncestors(nodeDir: string, targetPath: string): void {
  const dirs: string[] = [];
  let cur = dirname(targetPath);
  while (cur.length > nodeDir.length) {
    dirs.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  dirs.push(nodeDir);
  for (const dir of dirs.reverse()) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new CodexHubProviderError("unsafe_file", "node config directory path must not traverse a symlink");
      }
    } catch (error) {
      if (error instanceof CodexHubProviderError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new CodexHubProviderError("unsafe_file", "failed to inspect node config directory");
    }
  }
}

/**
 * Enforce strict `CODEX_HOME` isolation:
 *  - Target CODEX_HOME is ALWAYS `<nodeDir>/codex-home`.
 *  - Must NEVER equal or sit inside user global `~/.codex`.
 *  - If `config.json` declares an explicit `codexHome` or `env.CODEX_HOME` pointing
 *    outside `<nodeDir>/codex-home` (e.g. `~/.codex` or another node's directory),
 *    fail closed with `unsafe_codex_home` instead of mutating shared/external state.
 *  - If `<nodeDir>/codex-home` already exists, verify via `lstatSync` + `realpathSync`
 *    that it is a real directory owned by the current user and contained inside `nodeDir`.
 */
export function resolveIsolatedCodexHome(
  nodeDir: string,
  configDoc: Record<string, unknown>,
  opts: { userGlobalCodexDir?: string } = {},
): string {
  const dir = assertNodeDir(nodeDir);
  const expected = resolve(codexNodeHomeDir(dir));
  const globalCodex = resolve(opts.userGlobalCodexDir ?? join(homedir(), ".codex"));

  if (isSameOrInsidePath(expected, globalCodex) || isSameOrInsidePath(dir, globalCodex)) {
    throw new CodexHubProviderError(
      "unsafe_codex_home",
      "refusing to write Codex Hub Provider inside user global ~/.codex directory",
    );
  }

  const configuredHome = configDoc.codexHome;
  if (typeof configuredHome === "string" && configuredHome.trim()) {
    const trimmed = configuredHome.trim();
    if (!isAbsolute(trimmed) || resolve(trimmed) !== expected) {
      throw new CodexHubProviderError(
        "unsafe_codex_home",
        "node config.codexHome points outside this node's isolated codex-home directory",
      );
    }
  }

  if (isPlainRecord(configDoc.env)) {
    const envCodexHome = configDoc.env.CODEX_HOME;
    if (typeof envCodexHome === "string" && envCodexHome.trim()) {
      const trimmed = envCodexHome.trim();
      if (!isAbsolute(trimmed) || resolve(trimmed) !== expected) {
        throw new CodexHubProviderError(
          "unsafe_codex_home",
          "node config.env.CODEX_HOME points outside this node's isolated codex-home directory",
        );
      }
    }
  }

  let dirReal: string;
  try {
    const nodeStat = lstatSync(dir);
    if (nodeStat.isSymbolicLink() || !nodeStat.isDirectory()) {
      throw new CodexHubProviderError("unsafe_file", "nodeDir must be a real directory");
    }
    dirReal = realpathSync(dir);
  } catch (error) {
    if (error instanceof CodexHubProviderError) throw error;
    throw new CodexHubProviderError("invalid_node_dir", "nodeDir does not exist or is unreadable");
  }

  if (isSameOrInsidePath(dirReal, globalCodex)) {
    throw new CodexHubProviderError(
      "unsafe_codex_home",
      "refusing to write Codex Hub Provider inside user global ~/.codex directory",
    );
  }

  try {
    const homeStat = lstatSync(expected);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
      throw new CodexHubProviderError(
        "unsafe_codex_home",
        "isolated codex-home must be a real directory, not a symlink",
      );
    }
    const uid = process.getuid?.();
    if (uid !== undefined && homeStat.uid !== uid) {
      throw new CodexHubProviderError("unsafe_codex_home", "isolated codex-home is not owned by this user");
    }
    const homeReal = realpathSync(expected);
    if (!isSameOrInsidePath(homeReal, dirReal) || isSameOrInsidePath(homeReal, globalCodex)) {
      throw new CodexHubProviderError(
        "unsafe_codex_home",
        "isolated codex-home resolves outside this node's directory",
      );
    }
  } catch (error) {
    if (error instanceof CodexHubProviderError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CodexHubProviderError("unsafe_codex_home", "failed to inspect isolated codex-home");
    }
  }

  return expected;
}

function readStrictPrivateFile(
  nodeDir: string,
  filePath: string,
  label: string,
): string | undefined {
  assertNoSymlinkAncestors(nodeDir, filePath);
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CodexHubProviderError("unsafe_file", `cannot stat ${label}`);
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new CodexHubProviderError("unsafe_file", `${label} is not a regular private file`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new CodexHubProviderError("unsafe_file", `${label} is not owned by this user`);
  }
  if (process.platform !== "win32" && (st.mode & 0o777) !== 0o600) {
    throw new CodexHubProviderError("unsafe_file", `${label} must have mode 0600`);
  }
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino) {
      throw new CodexHubProviderError("unsafe_file", `${label} changed before read`);
    }
    if (uid !== undefined && opened.uid !== uid) {
      throw new CodexHubProviderError("unsafe_file", `${label} is not owned by this user`);
    }
    if (process.platform !== "win32" && (opened.mode & 0o777) !== 0o600) {
      throw new CodexHubProviderError("unsafe_file", `${label} must have mode 0600`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function writeStrictCodexPrivateFileAtomic(
  nodeDir: string,
  filePath: string,
  content: string,
  label: string,
): void {
  // Refuse if an existing target is a symlink, wrong owner, or non-0600.
  readStrictPrivateFile(nodeDir, filePath, label);
  const parent = dirname(filePath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32" && parent !== nodeDir) {
    try {
      chmodSync(parent, 0o700);
    } catch {}
  }
  assertNoSymlinkAncestors(nodeDir, filePath);

  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  let fd: number | undefined;
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0),
      0o600,
    );
    writeFileSync(fd, content, "utf8");
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameOverExistingSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

function formatSecretsEnvValue(value: string): string {
  const esc = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
  return `"${esc}"`;
}

function updateSecretsEnvText(
  existing: string | undefined,
  updates: ReadonlyMap<string, string | null>,
): string {
  const lines = existing ? existing.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const seen = new Set<string>();
  const out: string[] = [];

  for (const line of lines) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]{0,127})\s*=/);
    if (match?.[1] && updates.has(match[1])) {
      const key = match[1];
      const next = updates.get(key);
      if (next === null || next === undefined) continue;
      if (!seen.has(key)) {
        out.push(`${key}=${formatSecretsEnvValue(next)}`);
        seen.add(key);
      }
      continue;
    }
    out.push(line);
  }

  for (const [key, val] of updates.entries()) {
    if (val === null || seen.has(key)) continue;
    out.push(`${key}=${formatSecretsEnvValue(val)}`);
  }

  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

function parseTomlStringValue(rhs: string): string | undefined {
  const trimmed = rhs.trim();
  if (trimmed.startsWith('"')) {
    let i = 1;
    let escaped = false;
    for (; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        try {
          return JSON.parse(trimmed.slice(0, i + 1)) as string;
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    if (end > 0) return trimmed.slice(1, end);
  }
  return undefined;
}

function parseTomlTableHeader(line: string): { name: string; isArray: boolean } | null {
  const m = /^\s*(\[\[?)\s*([^\[\]\r\n]+?)\s*(\]\]?)\s*(?:#.*)?$/.exec(line);
  if (!m) return null;
  if (m[1]!.length !== m[3]!.length) return null;
  return { name: m[2]!.trim(), isArray: m[1]!.length === 2 };
}

function validateAndInspectCodexToml(existing: string): {
  forcedLoginMethod?: string;
  topLevelModel?: string;
} {
  const lines = existing.split(/\r?\n/);
  let section: string | null = null;
  let forcedLoginMethod: string | undefined;
  let topLevelModel: string | undefined;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) continue;

    if (stripped.startsWith("[")) {
      const header = parseTomlTableHeader(line);
      if (!header) {
        throw new CodexHubProviderError(
          "invalid_config_toml",
          `codex-home/config.toml line ${idx + 1}: malformed table header`,
        );
      }
      section = header.name;
      continue;
    }

    if (section === null) {
      const kv = /^\s*([A-Za-z0-9_-]+)\s*=(.*)$/.exec(line);
      if (kv) {
        const key = kv[1]!;
        if (key === "profile") {
          throw new CodexHubProviderError(
            "invalid_config_toml",
            "codex-home/config.toml sets a top-level profile override that conflicts with Hub Provider selection",
          );
        }
        if (key === "forced_login_method") {
          const parsed = parseTomlStringValue(kv[2] ?? "");
          if (parsed) forcedLoginMethod = parsed;
        }
        if (key === "model") {
          const parsed = parseTomlStringValue(kv[2] ?? "");
          if (parsed && isValidCodexModelId(parsed)) topLevelModel = parsed;
        }
      }
    }
  }

  return { forcedLoginMethod, topLevelModel };
}

export interface MergeCodexHubProviderTomlSpec {
  codexProviderId: string;
  label: string;
  model: string;
  baseUrl: string;
  envKey: string;
  wireApi: CodexWireApi;
  /** Optional previous Hub-managed provider table key to prune when switching providers. */
  previousCodexProviderId?: string;
}

/**
 * Idempotent line-preserving TOML merger for `<nodeDir>/codex-home/config.toml`.
 * - Updates/inserts top-level `model` and `model_provider`.
 * - Strips top-level `forced_login_method` (which blocks custom API-key providers in Codex).
 * - Upserts `[model_providers.<codexProviderId>]` with `name`, `base_url`, `env_key`, `wire_api`,
 *   removing any conflicting auth keys (`requires_openai_auth`, `experimental_bearer_token`, etc.).
 * - Removes an obsolete `[model_providers.<previousCodexProviderId>]` section when switching Hub providers.
 * - Preserves all unrelated tables (`[mcp_servers.*]`, `[projects.*]`, `[features]`, user providers)
 *   and comments byte-for-byte. NEVER writes any API key value.
 */
export function mergeCodexHubProviderToml(
  existing: string,
  spec: MergeCodexHubProviderTomlSpec,
): { content: string; previousForcedLoginMethod?: string; previousTopLevelModel?: string } {
  const { forcedLoginMethod, topLevelModel } = validateAndInspectCodexToml(existing);
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const trimmed = existing.endsWith("\n") ? existing.slice(0, -1) : existing;
  const lines = trimmed.length ? trimmed.split(/\r?\n/) : [];
  const managedHeader = `model_providers.${spec.codexProviderId}`;
  const pruneHeader =
    spec.previousCodexProviderId && spec.previousCodexProviderId !== spec.codexProviderId
      ? `model_providers.${spec.previousCodexProviderId}`
      : null;

  const managedValue = (key: (typeof CODEX_MANAGED_TOML_KEYS)[number]): string => {
    if (key === "name") return spec.label;
    if (key === "base_url") return spec.baseUrl;
    if (key === "env_key") return spec.envKey;
    return spec.wireApi;
  };

  let section: string | null = null;
  let sectionIsArray = false;
  let sawModel = false;
  let sawProvider = false;
  let sawTable = false;
  let pruning = false;
  const managedSeen = new Set<string>();
  const out: string[] = [];

  const flushMissing = () => {
    if (!sawTable) return;
    for (const key of CODEX_MANAGED_TOML_KEYS) {
      if (!managedSeen.has(key)) {
        out.push(`${key} = ${JSON.stringify(managedValue(key))}`);
      }
    }
  };

  for (const line of lines) {
    const header = parseTomlTableHeader(line);
    if (header) {
      if (!sectionIsArray && section === managedHeader) flushMissing();
      section = header.name;
      sectionIsArray = header.isArray;
      pruning = Boolean(
        !header.isArray
          && pruneHeader
          && (section === pruneHeader || section.startsWith(`${pruneHeader}.`)),
      );
      if (pruning) {
        // Also collapse a trailing blank line immediately preceding the pruned table.
        if (out.length > 0 && out[out.length - 1] === "") out.pop();
        continue;
      }
      if (!header.isArray && section === managedHeader) {
        sawTable = true;
        managedSeen.clear();
      }
      out.push(line);
      continue;
    }

    if (pruning) continue;

    if (section === null && /^\s*model\s*=/.test(line)) {
      out.push(`model = ${JSON.stringify(spec.model)}`);
      sawModel = true;
      continue;
    }
    if (section === null && /^\s*model_provider\s*=/.test(line)) {
      out.push(`model_provider = ${JSON.stringify(spec.codexProviderId)}`);
      sawProvider = true;
      continue;
    }
    if (section === null && /^\s*forced_login_method\s*=/.test(line)) {
      continue;
    }
    if (!sectionIsArray && section === managedHeader) {
      const key = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1];
      if (key && CODEX_CONFLICTING_AUTH_KEYS.has(key)) {
        continue;
      }
      if (key && (CODEX_MANAGED_TOML_KEYS as readonly string[]).includes(key)) {
        managedSeen.add(key);
        out.push(`${key} = ${JSON.stringify(managedValue(key as (typeof CODEX_MANAGED_TOML_KEYS)[number]))}`);
        continue;
      }
    }
    out.push(line);
  }
  if (!sectionIsArray && section === managedHeader) flushMissing();

  const head: string[] = [];
  if (!sawModel) head.push(`model = ${JSON.stringify(spec.model)}`);
  if (!sawProvider) head.push(`model_provider = ${JSON.stringify(spec.codexProviderId)}`);
  if (head.length) out.unshift(...head);

  if (!sawTable) {
    if (out.length && out[out.length - 1] !== "") out.push("");
    out.push(`[${managedHeader}]`);
    for (const key of CODEX_MANAGED_TOML_KEYS) {
      out.push(`${key} = ${JSON.stringify(managedValue(key))}`);
    }
  }

  return {
    content: `${out.join(eol)}${eol}`,
    ...(forcedLoginMethod ? { previousForcedLoginMethod: forcedLoginMethod } : {}),
    ...(topLevelModel ? { previousTopLevelModel: topLevelModel } : {}),
  };
}

/**
 * Remove a Hub-managed provider table and top-level `model_provider` from
 * `<nodeDir>/codex-home/config.toml` so Codex cleanly falls back to default OpenAI login
 * (`auth.json` untouched), while keeping unrelated tables (`[mcp_servers.*]`, `[projects.*]`,
 * user custom providers) and comments intact.
 */
export function removeCodexHubProviderToml(
  existing: string,
  opts: {
    codexProviderId: string;
    hubDefaultModel?: string;
    hubModels?: readonly string[];
    restoreModel?: string;
    forceRestoreModel?: boolean;
    restoreForcedLoginMethod?: string;
  },
): string {
  validateAndInspectCodexToml(existing);
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const trimmed = existing.endsWith("\n") ? existing.slice(0, -1) : existing;
  const lines = trimmed.length ? trimmed.split(/\r?\n/) : [];
  const targetHeader = `model_providers.${opts.codexProviderId}`;
  const hubModelSet = new Set<string>(opts.hubModels ?? []);
  if (opts.hubDefaultModel) hubModelSet.add(opts.hubDefaultModel);

  let section: string | null = null;
  let skipping = false;
  let sawModel = false;
  let sawForcedLogin = false;
  const out: string[] = [];

  for (const line of lines) {
    const header = parseTomlTableHeader(line);
    if (header) {
      section = header.name;
      skipping = !header.isArray && (section === targetHeader || section.startsWith(`${targetHeader}.`));
      if (skipping) {
        if (out.length > 0 && out[out.length - 1] === "") out.pop();
        continue;
      }
      out.push(line);
      continue;
    }

    if (skipping) continue;

    if (section === null) {
      const mpMatch = /^\s*model_provider\s*=(.*)$/.exec(line);
      if (mpMatch) {
        const val = parseTomlStringValue(mpMatch[1] ?? "");
        if (val === opts.codexProviderId) {
          continue;
        }
      }
      const modelMatch = /^\s*model\s*=(.*)$/.exec(line);
      if (modelMatch) {
        const val = parseTomlStringValue(modelMatch[1] ?? "");
        const shouldReplace =
          Boolean(opts.forceRestoreModel && opts.restoreModel)
          || (val !== undefined && hubModelSet.has(val));
        if (shouldReplace) {
          if (opts.restoreModel) {
            out.push(`model = ${JSON.stringify(opts.restoreModel)}`);
            sawModel = true;
          }
          continue;
        }
        sawModel = true;
      }
      if (/^\s*forced_login_method\s*=/.test(line)) {
        sawForcedLogin = true;
      }
    }

    out.push(line);
  }

  const head: string[] = [];
  if (!sawModel && opts.restoreModel) {
    head.push(`model = ${JSON.stringify(opts.restoreModel)}`);
  }
  if (!sawForcedLogin && opts.restoreForcedLoginMethod) {
    head.push(`forced_login_method = ${JSON.stringify(opts.restoreForcedLoginMethod)}`);
  }
  if (head.length) out.unshift(...head);

  while (out.length > 0 && out[0] === "") out.shift();
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.length > 0 ? `${out.join(eol)}${eol}` : "";
}

function readNodeConfigDoc(nodeDir: string): { raw: string | undefined; doc: Record<string, unknown> } {
  const raw = readStrictPrivateFile(nodeDir, codexNodeConfigPath(nodeDir), "config.json");
  if (raw === undefined || !raw.trim()) return { raw, doc: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CodexHubProviderError("invalid_config_json", "config.json is not valid JSON");
  }
  if (!isPlainRecord(parsed)) {
    throw new CodexHubProviderError("invalid_config_json", "config.json must be a JSON object");
  }
  return { raw, doc: parsed };
}

function readSecretsEnvStrict(nodeDir: string): { raw: string | undefined; values: Record<string, string> } {
  const raw = readStrictPrivateFile(nodeDir, codexNodeSecretsPath(nodeDir), NODE_SECRETS_FILE_NAME);
  if (raw === undefined || !raw.trim()) return { raw, values: {} };
  const parsed = parseSecretsEnv(raw);
  if (parsed.problems.length > 0) {
    const first = parsed.problems[0]!;
    throw new CodexHubProviderError(
      "invalid_secrets_env",
      `${NODE_SECRETS_FILE_NAME} line ${first.line}: ${first.reason}`,
    );
  }
  return { raw, values: parsed.values };
}

function readVaultScopedEnvSafe(nodeDir: string): Record<string, string> {
  try {
    return readScopedNodeEnv(nodeDir);
  } catch {
    return {};
  }
}

function resolveCredentialPresence(params: {
  secretEnvKey: string;
  vaultEnv: Readonly<Record<string, string>>;
  secretsEnv: Readonly<Record<string, string>>;
  runtimeEnv?: Readonly<Record<string, string | undefined>>;
}): { present: boolean; source: CodexHubCredentialSource; value?: string } {
  const { secretEnvKey, vaultEnv, secretsEnv, runtimeEnv } = params;
  const fromVault = vaultEnv[secretEnvKey];
  if (typeof fromVault === "string" && fromVault.length > 0) {
    return { present: true, source: "vault_grant", value: fromVault };
  }
  const fromSecretsFile = secretsEnv[secretEnvKey];
  if (typeof fromSecretsFile === "string" && fromSecretsFile.length > 0) {
    return { present: true, source: "secrets_env", value: fromSecretsFile };
  }
  const fromRuntime = runtimeEnv?.[secretEnvKey];
  if (typeof fromRuntime === "string" && fromRuntime.length > 0) {
    return { present: true, source: "runtime_env", value: fromRuntime };
  }
  return { present: false, source: "missing" };
}

/**
 * Pure lossless mapper from an ANet Hub Provider config (`openai-responses` or
 * `openai-chat-completions`) into Codex node config + isolated `config.toml` metadata.
 * Refuses `anthropic-messages` and any other unsupported protocol with structured
 * error code `unsupported_protocol_for_runtime`.
 */
export function mapHubProviderToCodex(
  hub: CodexHubProviderInput,
  opts: { defaultModel?: string; hasDirectApiKey?: boolean } = {},
): MappedCodexHubProvider {
  if (!hub || typeof hub !== "object") {
    throw new CodexHubProviderError("invalid_hub_provider", "hub provider config is required");
  }
  if (!isSupportedCodexHubProviderProtocol(hub.protocol)) {
    const shown = typeof hub.protocol === "string" ? hub.protocol : String(hub.protocol);
    throw new CodexHubProviderError(
      "unsupported_protocol_for_runtime",
      `codex runtimes require protocol openai-responses or openai-chat-completions, got ${shown}`,
    );
  }
  if (hub.enabled === false) {
    throw new CodexHubProviderError("hub_provider_disabled", "hub provider is disabled");
  }
  const id = assertValidCodexHubProviderId(hub.id);
  const codexProviderId = codexHubProviderTableKey(id);
  const wireApi = codexWireApiForProtocol(hub.protocol);

  if (
    typeof hub.label !== "string" ||
    !hub.label.trim() ||
    hub.label.length > 120 ||
    /[\r\n\u0000-\u001F\u007F]/.test(hub.label)
  ) {
    throw new CodexHubProviderError(
      "invalid_hub_provider",
      "hub provider label must be a single-line string <= 120 chars",
    );
  }
  const label = hub.label.trim();
  const baseUrl = assertValidCodexHubBaseUrl(hub.baseUrl);

  if (!Array.isArray(hub.models) || hub.models.length === 0 || hub.models.length > MAX_MODELS) {
    throw new CodexHubProviderError("invalid_model_id", "hub provider models must be a non-empty array (<= 200)");
  }
  const models: string[] = [];
  const seenModels = new Set<string>();
  for (const rawModel of hub.models) {
    if (!isValidCodexModelId(rawModel)) {
      throw new CodexHubProviderError("invalid_model_id", "hub provider contains an invalid model id");
    }
    if (!seenModels.has(rawModel)) {
      seenModels.add(rawModel);
      models.push(rawModel);
    }
  }

  let defaultModel = models[0]!;
  if (opts.defaultModel !== undefined) {
    if (!isValidCodexModelId(opts.defaultModel)) {
      throw new CodexHubProviderError("invalid_model_id", "defaultModel is not a valid model id");
    }
    if (!seenModels.has(opts.defaultModel)) {
      throw new CodexHubProviderError(
        "invalid_model_id",
        "defaultModel must be listed in hub provider models",
      );
    }
    defaultModel = opts.defaultModel;
  }

  let revision: number | undefined;
  if (hub.revision !== undefined) {
    if (!Number.isSafeInteger(hub.revision) || hub.revision < 0) {
      throw new CodexHubProviderError("invalid_hub_provider", "hub provider revision must be a non-negative integer");
    }
    revision = hub.revision;
  }

  let secretEnvKey =
    hub.secretKeyRef !== undefined && hub.secretKeyRef !== ""
      ? assertValidCodexHubEnvName(hub.secretKeyRef)
      : defaultCodexHubProviderEnvName(id);

  // Avoid collision between `secrets.env` key and `config.json` `env` explicitConfigKeys.
  if (opts.hasDirectApiKey && secretEnvKey === CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY) {
    secretEnvKey = defaultCodexHubProviderEnvName(id);
  }

  const metadata: CodexHubProviderMetadata = {
    id,
    label,
    protocol: hub.protocol,
    wireApi,
    codexProviderId,
    baseUrl,
    models,
    defaultModel,
    secretKeyRef: secretEnvKey,
    envKey: CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
    ...(revision !== undefined ? { revision } : {}),
  };

  return {
    id,
    label,
    protocol: hub.protocol,
    wireApi,
    codexProviderId,
    baseUrl,
    models,
    defaultModel,
    secretEnvKey,
    codexEnvKey: CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
    ...(revision !== undefined ? { revision } : {}),
    configPatch: {
      model: defaultModel,
      codexModelProvider: codexProviderId,
      env: {
        [CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]: { _envRef: secretEnvKey },
      },
      hubProvider: metadata,
    },
  };
}

/**
 * Secret-free readback of the Hub Provider currently configured on a Codex node.
 * Never returns API keys, `.env` values, or Vault secret values.
 */
export function readCodexHubProviderState(
  nodeDir: string,
  opts: { runtimeEnv?: Readonly<Record<string, string | undefined>> } = {},
): CodexHubProviderSummary | null {
  const dir = assertNodeDir(nodeDir);
  const { doc } = readNodeConfigDoc(dir);
  if (!isPlainRecord(doc.hubProvider)) return null;
  const raw = doc.hubProvider;
  if (
    typeof raw.id !== "string" ||
    !PROVIDER_ID_RE.test(raw.id) ||
    SECRET_SHAPED_RE.test(raw.id) ||
    !isSupportedCodexHubProviderProtocol(raw.protocol)
  ) {
    return null;
  }
  const codexProviderId =
    typeof raw.codexProviderId === "string" && CODEX_TABLE_KEY_RE.test(raw.codexProviderId)
      ? raw.codexProviderId
      : codexHubProviderTableKey(raw.id);
  const wireApi: CodexWireApi =
    raw.wireApi === "chat" || raw.wireApi === "responses"
      ? raw.wireApi
      : codexWireApiForProtocol(raw.protocol);
  const label =
    typeof raw.label === "string" && raw.label.trim()
      ? sanitizeOpenCodeV2ProviderText(raw.label, { maxChars: 120 })
      : raw.id;
  let baseUrl: string;
  try {
    baseUrl = assertValidCodexHubBaseUrl(raw.baseUrl);
  } catch {
    return null;
  }
  const models = Array.isArray(raw.models)
    ? raw.models.filter((m): m is string => isValidCodexModelId(m))
    : [];
  if (models.length === 0) return null;
  const defaultModel =
    typeof raw.defaultModel === "string" && isValidCodexModelId(raw.defaultModel)
      ? raw.defaultModel
      : typeof doc.model === "string" && isValidCodexModelId(doc.model)
        ? doc.model
        : models[0]!;

  const envObj = isPlainRecord(doc.env) ? doc.env : null;
  const authRefFromEnv =
    envObj &&
    isPlainRecord(envObj[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]) &&
    typeof (envObj[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY] as Record<string, unknown>)._envRef === "string"
      ? ((envObj[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY] as Record<string, unknown>)._envRef as string)
      : undefined;
  const rawSecretRef = typeof raw.secretKeyRef === "string" ? raw.secretKeyRef : authRefFromEnv;
  if (!rawSecretRef || !ENV_NAME_RE.test(rawSecretRef)) return null;

  const { values: secretsEnv } = readSecretsEnvStrict(dir);
  const vaultEnv = readVaultScopedEnvSafe(dir);
  const cred = resolveCredentialPresence({
    secretEnvKey: rawSecretRef,
    vaultEnv,
    secretsEnv,
    runtimeEnv: opts.runtimeEnv,
  });

  const revision =
    typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
      ? raw.revision
      : undefined;
  const appliedAt =
    typeof raw.appliedAt === "string" && raw.appliedAt.trim() && raw.appliedAt.length <= 64
      ? raw.appliedAt.trim()
      : undefined;
  const previousModel =
    typeof raw.previousModel === "string" && isValidCodexModelId(raw.previousModel)
      ? raw.previousModel
      : undefined;
  const lastOfficialModel =
    typeof raw.lastOfficialModel === "string" && isValidCodexModelId(raw.lastOfficialModel)
      ? raw.lastOfficialModel
      : previousModel;
  const previousForcedLoginMethod =
    typeof raw.previousForcedLoginMethod === "string" &&
    /^[A-Za-z0-9_-]{1,32}$/.test(raw.previousForcedLoginMethod)
      ? raw.previousForcedLoginMethod
      : undefined;

  return {
    id: raw.id,
    label,
    protocol: raw.protocol,
    wireApi,
    codexProviderId,
    baseUrl,
    models,
    defaultModel,
    secretKeyRef: rawSecretRef,
    envKey: CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY,
    ...(revision !== undefined ? { revision } : {}),
    ...(appliedAt ? { appliedAt } : {}),
    ...(previousModel ? { previousModel } : {}),
    ...(lastOfficialModel ? { lastOfficialModel } : {}),
    ...(previousForcedLoginMethod ? { previousForcedLoginMethod } : {}),
    credentialPresent: cred.present,
    credentialSource: cred.source,
  };
}

/**
 * #6198 — Pure builder for the authoritative `codex_model_source` snapshot projected
 * into `report_status.config_snapshot` and provider doorbell ACKs (strictly secret-free).
 */
export function buildCodexModelSourceSnapshot(params: {
  hubProvider: CodexHubProviderSummary | null;
  effectiveModel?: string | null;
  generation?: number | null;
  pending?: boolean;
  updatedAt?: number | null;
}): CodexModelSourceSnapshot {
  const effectiveModel =
    typeof params.effectiveModel === "string" && isValidCodexModelId(params.effectiveModel.trim())
      ? params.effectiveModel.trim()
      : null;
  const generation =
    typeof params.generation === "number" && Number.isSafeInteger(params.generation) && params.generation >= 0
      ? params.generation
      : null;
  const updatedAt =
    typeof params.updatedAt === "number" && Number.isFinite(params.updatedAt) && params.updatedAt > 0
      ? Math.floor(params.updatedAt)
      : null;
  const pending = params.pending === true;

  if (params.hubProvider) {
    const model = effectiveModel && params.hubProvider.models.includes(effectiveModel)
      ? effectiveModel
      : params.hubProvider.defaultModel;
    return {
      kind: "hub_provider",
      provider_id: params.hubProvider.id,
      provider_label: params.hubProvider.label,
      protocol: params.hubProvider.protocol,
      model,
      revision: params.hubProvider.revision ?? null,
      generation,
      pending,
      updated_at: updatedAt,
    };
  }

  return {
    kind: "official_account",
    provider_id: null,
    provider_label: null,
    protocol: null,
    model: effectiveModel,
    revision: null,
    generation,
    pending,
    updated_at: updatedAt,
  };
}

/**
 * #6198 — Secret-free read-only resolver for a Codex node's currently active model source
 * (`official_account` vs `hub_provider`) derived from `<nodeDir>/config.json`.
 */
export function readCodexModelSource(
  nodeDir: string,
  opts: {
    runtimeEnv?: Readonly<Record<string, string | undefined>>;
    generation?: number | null;
    pending?: boolean;
    updatedAt?: number | null;
  } = {},
): CodexModelSourceSnapshot {
  const dir = assertNodeDir(nodeDir);
  const { doc } = readNodeConfigDoc(dir);
  const hubProvider = readCodexHubProviderState(dir, { runtimeEnv: opts.runtimeEnv });
  const configuredModel = typeof doc.model === "string" && isValidCodexModelId(doc.model.trim())
    ? doc.model.trim()
    : null;
  return buildCodexModelSourceSnapshot({
    hubProvider,
    effectiveModel: configuredModel,
    generation: opts.generation,
    pending: opts.pending,
    updatedAt: opts.updatedAt,
  });
}

function rollbackPrivateFile(
  nodeDir: string,
  filePath: string,
  previousRaw: string | undefined,
  label: string,
): void {
  try {
    if (previousRaw === undefined) {
      rmSync(filePath, { force: true });
    } else {
      writeStrictCodexPrivateFileAtomic(nodeDir, filePath, previousRaw, label);
    }
  } catch {
    // Best-effort rollback; original error will still propagate sanitized.
  }
}

/**
 * Apply or update a global Hub Provider (`openai-responses` or `openai-chat-completions`)
 * on a Codex (`codex-app-server` / `codex-sdk`) node.
 *
 * - Strictly isolates TOML writes inside `<nodeDir>/codex-home/config.toml` (0600);
 *   never touches user global `~/.codex/`.
 * - Writes `model`, `codexHome`, `codexModelProvider`, `env.HUB_CODEX_PROVIDER_API_KEY._envRef`,
 *   and redacted `hubProvider` metadata atomically into `<nodeDir>/config.json` (0600).
 * - Never writes plaintext secrets into `config.toml`, `config.json`, or logs.
 * - Rolls back `codex-home/config.toml` and `secrets.env` atomically if any later write fails.
 */
export function applyCodexHubProvider(
  nodeDir: string,
  hub: CodexHubProviderInput,
  opts: ApplyCodexHubProviderOptions = {},
): ApplyCodexHubProviderResult {
  const dir = assertNodeDir(nodeDir);
  const knownSecrets: string[] = [];
  if (typeof opts.apiKey === "string" && opts.apiKey.length >= 4) {
    knownSecrets.push(opts.apiKey, opts.apiKey.trim());
  }

  const hasDirectApiKey = opts.apiKey !== undefined;
  if (hasDirectApiKey) {
    if (
      typeof opts.apiKey !== "string" ||
      !opts.apiKey.trim() ||
      opts.apiKey.length > 8_192 ||
      /[\r\n\u0000]/.test(opts.apiKey)
    ) {
      throw new CodexHubProviderError(
        "invalid_api_key",
        "apiKey must be a non-empty single-line string (<= 8192 chars)",
        knownSecrets,
      );
    }
  }

  const requestedModel = opts.selectedModel !== undefined ? opts.selectedModel : opts.defaultModel;
  const mapped = mapHubProviderToCodex(hub, {
    defaultModel: requestedModel,
    hasDirectApiKey,
  });

  // Read and strictly validate existing private files and isolated CODEX_HOME BEFORE writing anything.
  const configPath = codexNodeConfigPath(dir);
  const secretsPath = codexNodeSecretsPath(dir);
  const { doc: prevDoc } = readNodeConfigDoc(dir);
  const codexHome = resolveIsolatedCodexHome(dir, prevDoc, {
    userGlobalCodexDir: opts.userGlobalCodexDir,
  });
  const tomlPath = join(codexHome, "config.toml");

  const { raw: prevSecretsRaw, values: prevSecretsValues } = readSecretsEnvStrict(dir);
  const prevTomlRaw = readStrictPrivateFile(dir, tomlPath, "codex-home/config.toml");
  const vaultEnv = readVaultScopedEnvSafe(dir);

  for (const val of Object.values(prevSecretsValues)) {
    if (val.length >= 4) knownSecrets.push(val);
  }
  for (const val of Object.values(vaultEnv)) {
    if (val.length >= 4) knownSecrets.push(val);
  }

  // Verify credential availability before any mutation when relying on Vault / existing secret store.
  const preCred = resolveCredentialPresence({
    secretEnvKey: mapped.secretEnvKey,
    vaultEnv,
    secretsEnv: prevSecretsValues,
    runtimeEnv: opts.runtimeEnv,
  });
  if (!hasDirectApiKey && !preCred.present && !opts.allowUnresolvedVaultRef) {
    throw new CodexHubProviderError(
      "vault_secret_missing",
      `Vault secret ${mapped.secretEnvKey} is not available for this node`,
      knownSecrets,
    );
  }

  const prevMeta = isPlainRecord(prevDoc.hubProvider) ? prevDoc.hubProvider : null;
  const created = !prevMeta;
  const prevCodexProviderId =
    prevMeta && typeof prevMeta.codexProviderId === "string" && CODEX_TABLE_KEY_RE.test(prevMeta.codexProviderId)
      ? prevMeta.codexProviderId
      : undefined;

  const mergedToml = mergeCodexHubProviderToml(prevTomlRaw ?? "", {
    codexProviderId: mapped.codexProviderId,
    label: mapped.label,
    model: mapped.defaultModel,
    baseUrl: mapped.baseUrl,
    envKey: mapped.codexEnvKey,
    wireApi: mapped.wireApi,
    previousCodexProviderId: prevCodexProviderId,
  });

  const changedFields: string[] = [];
  if (prevDoc.model !== mapped.defaultModel) changedFields.push("model");
  if (prevDoc.codexModelProvider !== mapped.codexProviderId) changedFields.push("codexModelProvider");
  if (prevMeta?.baseUrl !== mapped.baseUrl) changedFields.push("base_url");
  if (prevMeta?.wireApi !== mapped.wireApi) changedFields.push("wire_api");
  const prevEnv: Record<string, unknown> = isPlainRecord(prevDoc.env) ? { ...prevDoc.env } : {};
  const prevAuthRef =
    isPlainRecord(prevEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]) &&
    typeof (prevEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY] as Record<string, unknown>)._envRef === "string"
      ? ((prevEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY] as Record<string, unknown>)._envRef as string)
      : null;
  if (prevAuthRef !== mapped.secretEnvKey) changedFields.push(CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY);

  const prevSecretVal = prevSecretsValues[mapped.secretEnvKey];
  const rotated = Boolean(
    hasDirectApiKey &&
      prevSecretVal !== undefined &&
      prevSecretVal !== opts.apiKey,
  );
  if (hasDirectApiKey && (!prevSecretVal || rotated)) {
    changedFields.push("credential");
  }

  // Preserve original pre-Hub official model and forced_login_method across Hub->Hub switches
  // so one-click return to official_account restores the last valid official model seamlessly.
  const preservedOfficialModel =
    prevMeta && typeof prevMeta.lastOfficialModel === "string" && isValidCodexModelId(prevMeta.lastOfficialModel)
      ? prevMeta.lastOfficialModel
      : prevMeta && typeof prevMeta.previousModel === "string" && isValidCodexModelId(prevMeta.previousModel)
        ? prevMeta.previousModel
        : !prevMeta && typeof prevDoc.model === "string" && isValidCodexModelId(prevDoc.model)
          ? prevDoc.model
          : !prevMeta && mergedToml.previousTopLevelModel
            ? mergedToml.previousTopLevelModel
            : undefined;
  const preservedForcedLoginMethod =
    prevMeta && typeof prevMeta.previousForcedLoginMethod === "string"
      ? prevMeta.previousForcedLoginMethod
      : mergedToml.previousForcedLoginMethod;

  const nextEnv: Record<string, unknown> = {
    ...prevEnv,
    [CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY]: { _envRef: mapped.secretEnvKey },
  };
  const appliedAt = opts.nowIso ?? new Date().toISOString();
  const nextMeta: CodexHubProviderMetadata = {
    ...mapped.configPatch.hubProvider,
    appliedAt,
    ...(preservedOfficialModel ? { previousModel: preservedOfficialModel, lastOfficialModel: preservedOfficialModel } : {}),
    ...(preservedForcedLoginMethod ? { previousForcedLoginMethod: preservedForcedLoginMethod } : {}),
  };
  const nextDoc: Record<string, unknown> = {
    ...prevDoc,
    model: mapped.defaultModel,
    codexHome,
    codexModelProvider: mapped.codexProviderId,
    env: nextEnv,
    hubProvider: nextMeta,
  };
  const nextConfigContent = `${JSON.stringify(nextDoc, null, 2)}\n`;

  const writer: CodexAtomicFileWriter = opts.writeFileAtomic ?? writeStrictCodexPrivateFileAtomic;
  let secretsWritten = false;
  let tomlWritten = false;
  let nextSecretsValues = prevSecretsValues;

  try {
    if (hasDirectApiKey && opts.apiKey !== undefined) {
      const nextSecretsText = updateSecretsEnvText(
        prevSecretsRaw,
        new Map([[mapped.secretEnvKey, opts.apiKey]]),
      );
      writer(dir, secretsPath, nextSecretsText, NODE_SECRETS_FILE_NAME);
      secretsWritten = true;
      nextSecretsValues = { ...prevSecretsValues, [mapped.secretEnvKey]: opts.apiKey };
    }

    writer(dir, tomlPath, mergedToml.content, "codex-home/config.toml");
    tomlWritten = true;

    writer(dir, configPath, nextConfigContent, "config.json");
  } catch (err) {
    if (tomlWritten) {
      rollbackPrivateFile(dir, tomlPath, prevTomlRaw, "codex-home/config.toml");
    }
    if (secretsWritten) {
      rollbackPrivateFile(dir, secretsPath, prevSecretsRaw, NODE_SECRETS_FILE_NAME);
    }
    if (err instanceof CodexHubProviderError) throw err;
    const rawMsg = err instanceof Error ? err.message : String(err ?? "write_failed");
    throw new CodexHubProviderError("write_failed", `failed to persist codex hub provider: ${rawMsg}`, knownSecrets);
  }

  const finalCred = resolveCredentialPresence({
    secretEnvKey: mapped.secretEnvKey,
    vaultEnv,
    secretsEnv: nextSecretsValues,
    runtimeEnv: opts.runtimeEnv,
  });

  // Update liveEnv ONLY after all disk commits succeeded.
  if (opts.liveEnv) {
    opts.liveEnv.CODEX_HOME = codexHome;
    if (finalCred.present && finalCred.value !== undefined) {
      opts.liveEnv[mapped.secretEnvKey] = finalCred.value;
      opts.liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY] = finalCred.value;
    }
  }

  const action = created ? "created" : rotated ? "rotated" : "updated";
  opts.log?.(
    `[codex-hub-provider] ${action} provider=${mapped.id} table=${mapped.codexProviderId} wire=${mapped.wireApi} model=${mapped.defaultModel} secretRef=${mapped.secretEnvKey} source=${finalCred.source}`,
  );

  return {
    created,
    rotated,
    changedFields,
    codexHome,
    provider: {
      ...nextMeta,
      credentialPresent: finalCred.present,
      credentialSource: finalCred.source,
    },
    ...(secretsWritten ? { envWritten: mapped.secretEnvKey } : {}),
    apply: {
      strategy: "controlled_restart",
      requiresRestart: true,
      reason: "codex_config_toml_loaded_at_start",
    },
  };
}

/**
 * Remove a Hub Provider binding from a Codex node atomically and restore default
 * built-in OpenAI login state (preserving `codex-home/auth.json`, unrelated
 * `config.toml` tables, unrelated `config.json` fields, and unrelated `secrets.env` entries).
 */
export function removeCodexHubProvider(
  nodeDir: string,
  opts: RemoveCodexHubProviderOptions = {},
): RemoveCodexHubProviderResult {
  const dir = assertNodeDir(nodeDir);
  const configPath = codexNodeConfigPath(dir);
  const secretsPath = codexNodeSecretsPath(dir);
  const { raw: prevConfigRaw, doc: prevDoc } = readNodeConfigDoc(dir);
  if (!isPlainRecord(prevDoc.hubProvider) || typeof prevDoc.hubProvider.id !== "string") {
    throw new CodexHubProviderError("not_found", "no Hub provider is currently applied to this node");
  }
  const meta = prevDoc.hubProvider;
  const id = meta.id as string;
  if (opts.expectedProviderId !== undefined && id !== opts.expectedProviderId) {
    throw new CodexHubProviderError(
      "not_found",
      `Hub provider "${opts.expectedProviderId}" is not currently bound to this node`,
    );
  }
  const codexProviderId =
    typeof meta.codexProviderId === "string" && CODEX_TABLE_KEY_RE.test(meta.codexProviderId)
      ? meta.codexProviderId
      : codexHubProviderTableKey(id);
  const secretRef =
    typeof meta.secretKeyRef === "string" && ENV_NAME_RE.test(meta.secretKeyRef)
      ? meta.secretKeyRef
      : undefined;
  const hubDefaultModel =
    typeof meta.defaultModel === "string" && isValidCodexModelId(meta.defaultModel)
      ? meta.defaultModel
      : undefined;
  const hubModels = Array.isArray(meta.models)
    ? meta.models.filter((m): m is string => isValidCodexModelId(m))
    : [];
  let explicitRestoreModel: string | undefined;
  if (opts.restoreModel !== undefined) {
    const trimmed = typeof opts.restoreModel === "string" ? opts.restoreModel.trim() : "";
    if (!isValidCodexModelId(trimmed)) {
      throw new CodexHubProviderError("invalid_model_id", "restoreModel is not a valid model id");
    }
    explicitRestoreModel = trimmed;
  }
  const savedOfficialModel =
    typeof meta.lastOfficialModel === "string" && isValidCodexModelId(meta.lastOfficialModel)
      ? meta.lastOfficialModel
      : typeof meta.previousModel === "string" && isValidCodexModelId(meta.previousModel)
        ? meta.previousModel
        : undefined;
  const restoreModel = explicitRestoreModel
    ?? (opts.restorePreviousModel !== false ? savedOfficialModel : undefined);
  const restoreForcedLoginMethod =
    typeof meta.previousForcedLoginMethod === "string" &&
    /^[A-Za-z0-9_-]{1,32}$/.test(meta.previousForcedLoginMethod)
      ? meta.previousForcedLoginMethod
      : undefined;

  const codexHome = resolveIsolatedCodexHome(dir, prevDoc, {
    userGlobalCodexDir: opts.userGlobalCodexDir,
  });
  const tomlPath = join(codexHome, "config.toml");
  const prevTomlRaw = readStrictPrivateFile(dir, tomlPath, "codex-home/config.toml");
  const { raw: prevSecretsRaw, values: prevSecretsValues } = readSecretsEnvStrict(dir);
  const knownSecrets = Object.values(prevSecretsValues).filter((v) => v.length >= 4);

  const nextToml =
    prevTomlRaw !== undefined
      ? removeCodexHubProviderToml(prevTomlRaw, {
          codexProviderId,
          hubDefaultModel,
          hubModels,
          restoreModel,
          forceRestoreModel: explicitRestoreModel !== undefined,
          restoreForcedLoginMethod,
        })
      : undefined;

  const nextDoc: Record<string, unknown> = { ...prevDoc };
  delete nextDoc.hubProvider;
  if (nextDoc.codexModelProvider === codexProviderId) {
    delete nextDoc.codexModelProvider;
  }
  const hubModelSet = new Set<string>(hubModels);
  if (hubDefaultModel) hubModelSet.add(hubDefaultModel);
  const currentDocModel = typeof nextDoc.model === "string" ? nextDoc.model : undefined;
  if (explicitRestoreModel !== undefined) {
    nextDoc.model = explicitRestoreModel;
  } else if (currentDocModel && hubModelSet.has(currentDocModel)) {
    if (restoreModel) {
      nextDoc.model = restoreModel;
    } else {
      delete nextDoc.model;
    }
  }
  if (isPlainRecord(prevDoc.env)) {
    const nextEnv: Record<string, unknown> = { ...prevDoc.env };
    const existingRef = nextEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY];
    if (
      isPlainRecord(existingRef) &&
      secretRef &&
      existingRef._envRef === secretRef
    ) {
      delete nextEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY];
    }
    if (Object.keys(nextEnv).length > 0) {
      nextDoc.env = nextEnv;
    } else {
      delete nextDoc.env;
    }
  }

  const writer: CodexAtomicFileWriter = opts.writeFileAtomic ?? writeStrictCodexPrivateFileAtomic;
  const removedEnvNames: string[] = [];
  let configWritten = false;
  let tomlWritten = false;

  try {
    writer(dir, configPath, `${JSON.stringify(nextDoc, null, 2)}\n`, "config.json");
    configWritten = true;

    if (nextToml !== undefined) {
      writer(dir, tomlPath, nextToml, "codex-home/config.toml");
      tomlWritten = true;
    }

    if (
      opts.removeOrphanedSecretEnv &&
      secretRef &&
      secretRef.startsWith("HUB_CODEX_") &&
      Object.prototype.hasOwnProperty.call(prevSecretsValues, secretRef)
    ) {
      const updatedSecrets = updateSecretsEnvText(prevSecretsRaw, new Map([[secretRef, null]]));
      writer(dir, secretsPath, updatedSecrets, NODE_SECRETS_FILE_NAME);
      removedEnvNames.push(secretRef);
    }
  } catch (err) {
    if (tomlWritten) {
      rollbackPrivateFile(dir, tomlPath, prevTomlRaw, "codex-home/config.toml");
    }
    if (configWritten) {
      rollbackPrivateFile(dir, configPath, prevConfigRaw, "config.json");
    }
    if (err instanceof CodexHubProviderError) throw err;
    const rawMsg = err instanceof Error ? err.message : String(err ?? "write_failed");
    throw new CodexHubProviderError("write_failed", `failed to remove codex hub provider: ${rawMsg}`, knownSecrets);
  }

  if (opts.liveEnv) {
    delete opts.liveEnv[CODEX_HUB_PROVIDER_RUNTIME_ENV_KEY];
    if (secretRef && secretRef.startsWith("HUB_CODEX_")) {
      delete opts.liveEnv[secretRef];
    }
  }

  opts.log?.(
    `[codex-hub-provider] removed provider=${id} table=${codexProviderId} removedEnv=${removedEnvNames.join(",") || "none"}`,
  );

  return {
    id,
    codexProviderId,
    removed: true,
    removedEnvNames,
    restoredDefaultOpenAiLogin: true,
    ...(restoreModel ? { restoredModel: restoreModel } : {}),
  };
}
