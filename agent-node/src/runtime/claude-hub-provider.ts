// #6099 (#6097 W1-C) — Global Hub Provider mapping, private 0600 atomic write,
// Vault secretKeyRef wiring, hot-update / key-rotation, and rollback protection
// for `claude-agent-sdk` nodes (`protocol === "anthropic-messages"`).
//
// Security & operational invariants (aligned with `opencode-v2-custom-provider.ts`,
// `node-secrets.ts`, and `hot-secrets.ts`):
//   1. Strictly accepts `protocol === "anthropic-messages"` (covers Anthropic official
//      plus Anthropic-compatible endpoints such as DeepSeek, MiniMax, GLM, Kimi, and
//      relays). Rejects any other protocol with `unsupported_protocol_for_runtime`.
//   2. NEVER writes plaintext API keys into `config.json` or logs:
//      - `config.json` sets `model`, `env.ANTHROPIC_BASE_URL`, and
//        `env.ANTHROPIC_AUTH_TOKEN = { _envRef: <secretEnvKey> }` plus redacted
//        `hubProvider` metadata.
//      - When a Vault grant (`vault-grants.json` / `memory_only` / `node-secrets.json`)
//        or `runtimeEnv` already provides `<secretEnvKey>`, zero plaintext touches disk;
//        missing Vault secrets fail closed with `vault_secret_missing`.
//      - When a direct `apiKey` is supplied (first apply or rotation), it is persisted
//        exclusively into `<nodeDir>/secrets.env` (mode 0600, atomic O_NOFOLLOW write),
//        preserving all unrelated keys and comments.
//   3. Symlink / non-regular-file / non-0600 / cross-owner fail-closed checks on both
//      `config.json` and `secrets.env`.
//   4. Transactional rollback: if writing `config.json` fails after `secrets.env` was
//      updated (or vice versa on removal), the earlier file is atomically restored to its
//      exact pre-operation contents and `liveEnv` is left completely untouched.
//   5. Full `/` namespaced model ID support (e.g. `anthropic/claude-sonnet-4-5`,
//      `deepseek/deepseek-chat`, `qwen/qwen3-coder`) while rejecting leading/trailing `/`,
//      consecutive `//`, `..`, `.` segments, whitespace, control chars, and secret shapes.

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
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { NODE_SECRETS_FILE_NAME, parseSecretsEnv } from "../node-secrets";
import {
  sanitizeOpenCodeV2ProviderText,
  type OpenCodeV2CustomProviderSummary,
} from "../shared/opencode-v2-provider-contract";
import { isReservedEnvKey } from "../shared/reserved-env";
import { readScopedNodeEnv } from "../shared/scoped-secret-env";
import { renameOverExistingSync } from "../shared/windows-rename-retry";

export const CLAUDE_AGENT_SDK_RUNTIME = "claude-agent-sdk" as const;
export const CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL = "anthropic-messages" as const;

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SECRET_SHAPED_RE = /^(sk-|ntok_|utok_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA|AIza|ya29\.|glpat-|eyJ)/i;
const BLOCKED_ENV_PREFIXES = ["ANET_", "COMMHUB_", "OPENCODE_"] as const;
const MAX_MODELS = 200;

export type ClaudeHubProviderErrorCode =
  | "invalid_node_dir"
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
  | "invalid_secrets_env"
  | "write_failed"
  | "not_found";

export class ClaudeHubProviderError extends Error {
  readonly code: ClaudeHubProviderErrorCode;

  constructor(
    code: ClaudeHubProviderErrorCode,
    message: string,
    knownSecrets?: readonly (string | undefined | null)[],
  ) {
    const safeMsg =
      sanitizeOpenCodeV2ProviderText(message, { maxChars: 240, knownSecrets }) ||
      `claude_hub_provider_${code}`;
    super(safeMsg);
    this.name = "ClaudeHubProviderError";
    this.code = code;
  }
}

export interface ClaudeHubProviderInput {
  id: string;
  label: string;
  enabled?: boolean;
  protocol: string;
  baseUrl: string;
  models: readonly string[];
  /** Optional Vault / env secret reference name (e.g. `DEEPSEEK_ANTHROPIC_KEY`). */
  secretKeyRef?: string;
  /** Optional Hub Provider revision number tracked for drift detection. */
  revision?: number;
}

export interface ClaudeHubProviderMetadata {
  id: string;
  label: string;
  protocol: typeof CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  secretKeyRef: string;
  revision?: number;
  appliedAt?: string;
}

export type ClaudeHubCredentialSource = "vault_grant" | "secrets_env" | "runtime_env" | "missing";

/** Secret-free readback summary of the Hub Provider currently bound to a Claude node. */
export interface ClaudeHubProviderSummary extends ClaudeHubProviderMetadata {
  credentialPresent: boolean;
  credentialSource: ClaudeHubCredentialSource;
}

export interface MappedClaudeHubProvider {
  id: string;
  label: string;
  protocol: typeof CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  secretEnvKey: string;
  revision?: number;
  configPatch: {
    model: string;
    env: {
      ANTHROPIC_BASE_URL: string;
      ANTHROPIC_AUTH_TOKEN: { _envRef: string };
    };
    hubProvider: ClaudeHubProviderMetadata;
  };
}

export interface ClaudeHubProviderApplyHint {
  strategy: "hot_env_and_next_turn" | "controlled_restart";
  requiresRestart: boolean;
  reason: "claude_agent_sdk_env_hot_applied" | "claude_agent_sdk_config_written_to_disk";
}

export type AtomicFileWriter = (nodeDir: string, filePath: string, content: string, label: string) => void;

export interface ApplyClaudeHubProviderOptions {
  /** Override default model (must be present in `hub.models`). Defaults to `hub.models[0]`. */
  defaultModel?: string;
  /**
   * Optional plaintext API key to write privately into `<nodeDir>/secrets.env` (0600)
   * when not relying solely on an existing Vault grant. NEVER written to `config.json` or logs.
   */
  apiKey?: string;
  /**
   * When true, allows pre-provisioning `config.json` with a Vault `secretKeyRef` before
   * Vault sync populates `vault-grants.json` (e.g. during initial `create_node`).
   * Default `false` (fail-closed with `vault_secret_missing`).
   */
  allowUnresolvedVaultRef?: boolean;
  /** Optional read-only runtime environment inspected when checking credential availability. */
  runtimeEnv?: Readonly<Record<string, string | undefined>>;
  /**
   * Optional live `process.env` reference for in-process hot-update on an already-running
   * `claude-agent-sdk` node. Mutated ONLY after all atomic disk writes succeed.
   */
  liveEnv?: NodeJS.ProcessEnv;
  /** Optional sanitized logger (receives key names & provider IDs only — never secret values). */
  log?: (line: string) => void;
  /** Optional timestamp override for deterministic tests. */
  nowIso?: string;
  /** Internal/test hook for deterministic atomic-write failure & rollback verification. */
  writeFileAtomic?: AtomicFileWriter;
}

export interface ApplyClaudeHubProviderResult {
  created: boolean;
  rotated: boolean;
  changedFields: string[];
  provider: ClaudeHubProviderSummary;
  /** Env key written to `<nodeDir>/secrets.env` when `apiKey` was supplied. */
  envWritten?: string;
  hotApplied: boolean;
  apply: ClaudeHubProviderApplyHint;
}

export interface RemoveClaudeHubProviderOptions {
  /** When set, fail with `not_found` unless the currently bound provider ID matches. */
  expectedProviderId?: string;
  /** When true, prunes an orphaned `HUB_CLAUDE_*` entry from `secrets.env`. */
  removeOrphanedSecretEnv?: boolean;
  /** Optional live `process.env` to clean Hub-managed Anthropic keys on hot removal. */
  liveEnv?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  writeFileAtomic?: AtomicFileWriter;
}

export interface RemoveClaudeHubProviderResult {
  id: string;
  removed: true;
  removedEnvNames: string[];
  hotApplied: boolean;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function claudeNodeConfigPath(nodeDir: string): string {
  return join(nodeDir, "config.json");
}

export function claudeNodeSecretsPath(nodeDir: string): string {
  return join(nodeDir, NODE_SECRETS_FILE_NAME);
}

export function isSupportedClaudeHubProviderProtocol(
  protocol: unknown,
): protocol is typeof CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL {
  return protocol === CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL;
}

const CLAUDE_AGENT_SDK_RUNTIME_ALIASES = new Set<string>([
  "claude-agent-sdk",
  "claude-sdk",
  "agent-sdk",
  "claude",
]);

/** Returns true when a raw or normalized runtime identifier refers to `claude-agent-sdk`. */
export function isClaudeAgentSdkRuntime(runtime: unknown): boolean {
  if (typeof runtime !== "string") return false;
  return CLAUDE_AGENT_SDK_RUNTIME_ALIASES.has(runtime.trim().toLowerCase());
}

/**
 * Safely inspect `<nodeDir>/config.json` (O_NOFOLLOW, regular single-link file)
 * and return its declared `runtime` string, or `null` when unavailable/untrusted.
 */
export function readClaudeNodeRuntime(nodeDir: string): string | null {
  let dir: string;
  try {
    dir = assertNodeDir(nodeDir);
  } catch {
    return null;
  }
  const configPath = claudeNodeConfigPath(dir);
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
 * Project a redacted `ClaudeHubProviderSummary` into the Hub-compatible
 * `OpenCodeV2CustomProviderSummary` shape used by the encrypted provider relay ack.
 * Strictly secret-free (never includes API keys or header values).
 */
export function toClaudeHubProviderCustomSummary(
  summary: ClaudeHubProviderSummary,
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

/**
 * Validate a model ID for global Hub Provider / runtime usage.
 * Supports `/` namespaced models (e.g. `anthropic/claude-sonnet-4-5`,
 * `deepseek/deepseek-chat`, `qwen/qwen3-coder`) while strictly rejecting
 * leading/trailing `/`, consecutive `//`, `..`, standalone `.` segments,
 * whitespace, control chars, and secret-shaped strings.
 */
export function isValidNamespacedModelId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!MODEL_ID_RE.test(value)) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//") || value.includes("..")) return false;
  if (/[\s\u0000-\u001F\u007F]/.test(value)) return false;
  if (value.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return false;
  if (SECRET_SHAPED_RE.test(value)) return false;
  return true;
}

export function assertValidClaudeHubProviderId(id: unknown): string {
  if (typeof id !== "string" || !PROVIDER_ID_RE.test(id) || SECRET_SHAPED_RE.test(id)) {
    throw new ClaudeHubProviderError(
      "invalid_hub_provider",
      "hub provider id must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
    );
  }
  return id;
}

export function assertValidClaudeHubBaseUrl(
  value: unknown,
  knownSecrets?: readonly (string | undefined | null)[],
): string {
  if (typeof value !== "string" || !value || value.length > 2_048 || /[\s\u0000-\u001F\u007F]/.test(value)) {
    throw new ClaudeHubProviderError("invalid_base_url", "baseUrl must be a single-line URL", knownSecrets);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ClaudeHubProviderError("invalid_base_url", "baseUrl is not a valid URL", knownSecrets);
  }
  if (parsed.username || parsed.password) {
    throw new ClaudeHubProviderError(
      "invalid_base_url",
      "baseUrl must not contain embedded credentials",
      knownSecrets,
    );
  }
  if (parsed.search || parsed.hash) {
    throw new ClaudeHubProviderError(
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
    throw new ClaudeHubProviderError(
      "invalid_base_url",
      "baseUrl must use https:// (or http:// only on loopback)",
      knownSecrets,
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ClaudeHubProviderError(
      "invalid_base_url",
      "baseUrl scheme must be https or loopback http",
      knownSecrets,
    );
  }
  return value;
}

export function assertValidClaudeHubEnvName(name: unknown): string {
  if (typeof name !== "string" || !ENV_NAME_RE.test(name)) {
    throw new ClaudeHubProviderError(
      "invalid_env_name",
      "secretKeyRef must match ^[A-Z][A-Z0-9_]{0,63}$",
    );
  }
  if (isReservedEnvKey(name) || BLOCKED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    throw new ClaudeHubProviderError(
      "reserved_env_name",
      `env variable ${name} is reserved and cannot be used for Hub providers`,
    );
  }
  return name;
}

export function defaultClaudeHubProviderEnvName(providerId: string): string {
  const id = assertValidClaudeHubProviderId(providerId);
  const normalized = id.toUpperCase().replace(/[^A-Z0-9]/g, "_").replace(/_+/g, "_");
  const candidate = `HUB_CLAUDE_${normalized.slice(0, 44)}_API_KEY`;
  return assertValidClaudeHubEnvName(candidate);
}

function assertNodeDir(nodeDir: string): string {
  if (typeof nodeDir !== "string" || !nodeDir.trim() || /[\u0000-\u001F\u007F]/.test(nodeDir)) {
    throw new ClaudeHubProviderError("invalid_node_dir", "nodeDir must be a valid absolute path");
  }
  const resolved = resolve(nodeDir);
  if (resolved !== nodeDir && !nodeDir.endsWith("/") && !nodeDir.endsWith("\\")) {
    throw new ClaudeHubProviderError("invalid_node_dir", "nodeDir must be an absolute normalized path");
  }
  return resolved;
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
        throw new ClaudeHubProviderError("unsafe_file", "node config directory path must not traverse a symlink");
      }
    } catch (error) {
      if (error instanceof ClaudeHubProviderError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new ClaudeHubProviderError("unsafe_file", "failed to inspect node config directory");
    }
  }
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
    throw new ClaudeHubProviderError("unsafe_file", `cannot stat ${label}`);
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new ClaudeHubProviderError("unsafe_file", `${label} is not a regular private file`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new ClaudeHubProviderError("unsafe_file", `${label} is not owned by this user`);
  }
  if (process.platform !== "win32" && (st.mode & 0o777) !== 0o600) {
    throw new ClaudeHubProviderError("unsafe_file", `${label} must have mode 0600`);
  }
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino) {
      throw new ClaudeHubProviderError("unsafe_file", `${label} changed before read`);
    }
    if (uid !== undefined && opened.uid !== uid) {
      throw new ClaudeHubProviderError("unsafe_file", `${label} is not owned by this user`);
    }
    if (process.platform !== "win32" && (opened.mode & 0o777) !== 0o600) {
      throw new ClaudeHubProviderError("unsafe_file", `${label} must have mode 0600`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function writeStrictPrivateFileAtomic(
  nodeDir: string,
  filePath: string,
  content: string,
  label: string,
): void {
  // Refuse if an existing target is a symlink, wrong owner, or non-0600.
  readStrictPrivateFile(nodeDir, filePath, label);
  const parent = dirname(filePath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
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

function readNodeConfigDoc(nodeDir: string): { raw: string | undefined; doc: Record<string, unknown> } {
  const raw = readStrictPrivateFile(nodeDir, claudeNodeConfigPath(nodeDir), "config.json");
  if (raw === undefined || !raw.trim()) return { raw, doc: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ClaudeHubProviderError("invalid_config_json", "config.json is not valid JSON");
  }
  if (!isPlainRecord(parsed)) {
    throw new ClaudeHubProviderError("invalid_config_json", "config.json must be a JSON object");
  }
  return { raw, doc: parsed };
}

function readSecretsEnvStrict(nodeDir: string): { raw: string | undefined; values: Record<string, string> } {
  const raw = readStrictPrivateFile(nodeDir, claudeNodeSecretsPath(nodeDir), NODE_SECRETS_FILE_NAME);
  if (raw === undefined || !raw.trim()) return { raw, values: {} };
  const parsed = parseSecretsEnv(raw);
  if (parsed.problems.length > 0) {
    const first = parsed.problems[0]!;
    throw new ClaudeHubProviderError(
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
}): { present: boolean; source: ClaudeHubCredentialSource; value?: string } {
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
 * Pure lossless mapper from an ANet Hub Provider config (`protocol === "anthropic-messages"`)
 * into `claude-agent-sdk` node config patch (`model`, `env.ANTHROPIC_BASE_URL`,
 * `env.ANTHROPIC_AUTH_TOKEN: { _envRef }`, and redacted `hubProvider` metadata).
 *
 * Refuses non-`anthropic-messages` protocols with structured error code
 * `unsupported_protocol_for_runtime` (never silently swallows).
 */
export function mapHubProviderToClaudeAgentSdk(
  hub: ClaudeHubProviderInput,
  opts: { defaultModel?: string; hasDirectApiKey?: boolean } = {},
): MappedClaudeHubProvider {
  if (!hub || typeof hub !== "object") {
    throw new ClaudeHubProviderError("invalid_hub_provider", "hub provider config is required");
  }
  if (!isSupportedClaudeHubProviderProtocol(hub.protocol)) {
    const shown = typeof hub.protocol === "string" ? hub.protocol : String(hub.protocol);
    throw new ClaudeHubProviderError(
      "unsupported_protocol_for_runtime",
      `runtime ${CLAUDE_AGENT_SDK_RUNTIME} requires protocol ${CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL}, got ${shown}`,
    );
  }
  if (hub.enabled === false) {
    throw new ClaudeHubProviderError("hub_provider_disabled", "hub provider is disabled");
  }
  const id = assertValidClaudeHubProviderId(hub.id);
  if (
    typeof hub.label !== "string" ||
    !hub.label.trim() ||
    hub.label.length > 120 ||
    /[\r\n\u0000-\u001F\u007F]/.test(hub.label)
  ) {
    throw new ClaudeHubProviderError(
      "invalid_hub_provider",
      "hub provider label must be a single-line string <= 120 chars",
    );
  }
  const label = hub.label.trim();
  const baseUrl = assertValidClaudeHubBaseUrl(hub.baseUrl);

  if (!Array.isArray(hub.models) || hub.models.length === 0 || hub.models.length > MAX_MODELS) {
    throw new ClaudeHubProviderError("invalid_model_id", "hub provider models must be a non-empty array (<= 200)");
  }
  const models: string[] = [];
  const seenModels = new Set<string>();
  for (const rawModel of hub.models) {
    if (!isValidNamespacedModelId(rawModel)) {
      throw new ClaudeHubProviderError("invalid_model_id", "hub provider contains an invalid model id");
    }
    if (!seenModels.has(rawModel)) {
      seenModels.add(rawModel);
      models.push(rawModel);
    }
  }

  let defaultModel = models[0]!;
  if (opts.defaultModel !== undefined) {
    if (!isValidNamespacedModelId(opts.defaultModel)) {
      throw new ClaudeHubProviderError("invalid_model_id", "defaultModel is not a valid model id");
    }
    if (!seenModels.has(opts.defaultModel)) {
      throw new ClaudeHubProviderError(
        "invalid_model_id",
        "defaultModel must be listed in hub provider models",
      );
    }
    defaultModel = opts.defaultModel;
  }

  let revision: number | undefined;
  if (hub.revision !== undefined) {
    if (!Number.isSafeInteger(hub.revision) || hub.revision < 0) {
      throw new ClaudeHubProviderError("invalid_hub_provider", "hub provider revision must be a non-negative integer");
    }
    revision = hub.revision;
  }

  let secretEnvKey =
    hub.secretKeyRef !== undefined && hub.secretKeyRef !== ""
      ? assertValidClaudeHubEnvName(hub.secretKeyRef)
      : defaultClaudeHubProviderEnvName(id);

  // When persisting a direct `apiKey` into `<nodeDir>/secrets.env`, `loadNodeSecrets`
  // intentionally skips keys named in `config.json` `env` (`explicitConfigKeys`).
  // Using a distinct env var name (`HUB_CLAUDE_<ID>_API_KEY`) ensures `secrets.env`
  // loads the secret cleanly and `config.json` resolves `ANTHROPIC_AUTH_TOKEN` via `_envRef`.
  if (opts.hasDirectApiKey && secretEnvKey === "ANTHROPIC_AUTH_TOKEN") {
    secretEnvKey = defaultClaudeHubProviderEnvName(id);
  }

  const metadata: ClaudeHubProviderMetadata = {
    id,
    label,
    protocol: CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL,
    baseUrl,
    models,
    defaultModel,
    secretKeyRef: secretEnvKey,
    ...(revision !== undefined ? { revision } : {}),
  };

  return {
    id,
    label,
    protocol: CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL,
    baseUrl,
    models,
    defaultModel,
    secretEnvKey,
    ...(revision !== undefined ? { revision } : {}),
    configPatch: {
      model: defaultModel,
      env: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: { _envRef: secretEnvKey },
      },
      hubProvider: metadata,
    },
  };
}

/**
 * Secret-free readback of the Hub Provider currently configured in `<nodeDir>/config.json`.
 * Never returns API keys, `.env` values, or Vault secret values.
 */
export function readClaudeHubProviderState(
  nodeDir: string,
  opts: { runtimeEnv?: Readonly<Record<string, string | undefined>> } = {},
): ClaudeHubProviderSummary | null {
  const dir = assertNodeDir(nodeDir);
  const { doc } = readNodeConfigDoc(dir);
  if (!isPlainRecord(doc.hubProvider)) return null;
  const raw = doc.hubProvider;
  if (
    typeof raw.id !== "string" ||
    !PROVIDER_ID_RE.test(raw.id) ||
    SECRET_SHAPED_RE.test(raw.id) ||
    raw.protocol !== CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL
  ) {
    return null;
  }
  const label =
    typeof raw.label === "string" && raw.label.trim()
      ? sanitizeOpenCodeV2ProviderText(raw.label, { maxChars: 120 })
      : raw.id;
  let baseUrl: string;
  try {
    baseUrl = assertValidClaudeHubBaseUrl(raw.baseUrl);
  } catch {
    return null;
  }
  const models = Array.isArray(raw.models)
    ? raw.models.filter((m): m is string => isValidNamespacedModelId(m))
    : [];
  if (models.length === 0) return null;
  const defaultModel =
    typeof raw.defaultModel === "string" && isValidNamespacedModelId(raw.defaultModel)
      ? raw.defaultModel
      : typeof doc.model === "string" && isValidNamespacedModelId(doc.model)
        ? doc.model
        : models[0]!;

  const envObj = isPlainRecord(doc.env) ? doc.env : null;
  const authRefFromEnv =
    envObj && isPlainRecord(envObj.ANTHROPIC_AUTH_TOKEN) && typeof envObj.ANTHROPIC_AUTH_TOKEN._envRef === "string"
      ? envObj.ANTHROPIC_AUTH_TOKEN._envRef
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

  return {
    id: raw.id,
    label,
    protocol: CLAUDE_AGENT_SDK_HUB_PROVIDER_PROTOCOL,
    baseUrl,
    models,
    defaultModel,
    secretKeyRef: rawSecretRef,
    ...(revision !== undefined ? { revision } : {}),
    ...(appliedAt ? { appliedAt } : {}),
    credentialPresent: cred.present,
    credentialSource: cred.source,
  };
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
      writeStrictPrivateFileAtomic(nodeDir, filePath, previousRaw, label);
    }
  } catch {
    // Best-effort rollback; original error will still propagate sanitized.
  }
}

/**
 * Apply or hot-update a global Hub Provider (`anthropic-messages`) on a `claude-agent-sdk` node.
 *
 * - Writes `ANTHROPIC_BASE_URL`, default `model`, `ANTHROPIC_AUTH_TOKEN: { _envRef }`, and
 *   redacted `hubProvider` metadata atomically into `<nodeDir>/config.json` (0600).
 * - Never writes plaintext secrets into `config.json` or logs.
 * - In Vault reference mode (no `apiKey`), fails closed with `vault_secret_missing` if the
 *   referenced Vault secret is absent (unless `allowUnresolvedVaultRef: true`).
 * - In direct `apiKey` mode (initial apply or key rotation), writes `<secretEnvKey>` atomically
 *   into `<nodeDir>/secrets.env` (0600) first; if writing `config.json` subsequently fails,
 *   `secrets.env` is atomically rolled back to its exact prior content and `liveEnv` is untouched.
 */
export function applyClaudeHubProvider(
  nodeDir: string,
  hub: ClaudeHubProviderInput,
  opts: ApplyClaudeHubProviderOptions = {},
): ApplyClaudeHubProviderResult {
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
      throw new ClaudeHubProviderError(
        "invalid_api_key",
        "apiKey must be a non-empty single-line string (<= 8192 chars)",
        knownSecrets,
      );
    }
  }

  const mapped = mapHubProviderToClaudeAgentSdk(hub, {
    defaultModel: opts.defaultModel,
    hasDirectApiKey,
  });

  // Read and strictly validate existing private files BEFORE writing anything.
  const configPath = claudeNodeConfigPath(dir);
  const secretsPath = claudeNodeSecretsPath(dir);
  const { raw: prevConfigRaw, doc: prevDoc } = readNodeConfigDoc(dir);
  const { raw: prevSecretsRaw, values: prevSecretsValues } = readSecretsEnvStrict(dir);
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
    throw new ClaudeHubProviderError(
      "vault_secret_missing",
      `Vault secret ${mapped.secretEnvKey} is not available for this node`,
      knownSecrets,
    );
  }

  const prevMeta = isPlainRecord(prevDoc.hubProvider) ? prevDoc.hubProvider : null;
  const created = !prevMeta;

  const changedFields: string[] = [];
  if (prevDoc.model !== mapped.defaultModel) changedFields.push("model");
  const prevEnv: Record<string, unknown> = isPlainRecord(prevDoc.env) ? { ...prevDoc.env } : {};
  if (prevEnv.ANTHROPIC_BASE_URL !== mapped.baseUrl) changedFields.push("ANTHROPIC_BASE_URL");
  const prevAuthRef =
    isPlainRecord(prevEnv.ANTHROPIC_AUTH_TOKEN) && typeof prevEnv.ANTHROPIC_AUTH_TOKEN._envRef === "string"
      ? prevEnv.ANTHROPIC_AUTH_TOKEN._envRef
      : null;
  if (prevAuthRef !== mapped.secretEnvKey) changedFields.push("ANTHROPIC_AUTH_TOKEN");

  const prevSecretVal = prevSecretsValues[mapped.secretEnvKey];
  const rotated = Boolean(
    hasDirectApiKey &&
      prevSecretVal !== undefined &&
      prevSecretVal !== opts.apiKey,
  );
  if (hasDirectApiKey && (!prevSecretVal || rotated)) {
    changedFields.push("credential");
  }

  // Replace only Hub-managed Anthropic keys; preserve all other user/channel env entries.
  const nextEnv: Record<string, unknown> = {
    ...prevEnv,
    ANTHROPIC_BASE_URL: mapped.baseUrl,
    ANTHROPIC_AUTH_TOKEN: { _envRef: mapped.secretEnvKey },
  };
  const appliedAt = opts.nowIso ?? new Date().toISOString();
  const nextMeta: ClaudeHubProviderMetadata = {
    ...mapped.configPatch.hubProvider,
    appliedAt,
  };
  const nextDoc: Record<string, unknown> = {
    ...prevDoc,
    model: mapped.defaultModel,
    env: nextEnv,
    hubProvider: nextMeta,
  };
  const nextConfigContent = `${JSON.stringify(nextDoc, null, 2)}\n`;

  const writer: AtomicFileWriter = opts.writeFileAtomic ?? writeStrictPrivateFileAtomic;
  let secretsWritten = false;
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

    writer(dir, configPath, nextConfigContent, "config.json");
  } catch (err) {
    if (secretsWritten) {
      rollbackPrivateFile(dir, secretsPath, prevSecretsRaw, NODE_SECRETS_FILE_NAME);
    }
    if (err instanceof ClaudeHubProviderError) throw err;
    const rawMsg = err instanceof Error ? err.message : String(err ?? "write_failed");
    throw new ClaudeHubProviderError("write_failed", `failed to persist claude hub provider: ${rawMsg}`, knownSecrets);
  }

  const finalCred = resolveCredentialPresence({
    secretEnvKey: mapped.secretEnvKey,
    vaultEnv,
    secretsEnv: nextSecretsValues,
    runtimeEnv: opts.runtimeEnv,
  });

  // Apply in-memory hot-update ONLY after all disk commits succeeded.
  let hotApplied = false;
  if (opts.liveEnv) {
    opts.liveEnv.ANTHROPIC_BASE_URL = mapped.baseUrl;
    if (finalCred.present && finalCred.value !== undefined) {
      opts.liveEnv[mapped.secretEnvKey] = finalCred.value;
      opts.liveEnv.ANTHROPIC_AUTH_TOKEN = finalCred.value;
    }
    hotApplied = true;
  }

  const action = created ? "created" : rotated ? "rotated" : "updated";
  opts.log?.(
    `[claude-hub-provider] ${action} provider=${mapped.id} model=${mapped.defaultModel} secretRef=${mapped.secretEnvKey} source=${finalCred.source} hot=${hotApplied}`,
  );

  return {
    created,
    rotated,
    changedFields,
    provider: {
      ...nextMeta,
      credentialPresent: finalCred.present,
      credentialSource: finalCred.source,
    },
    ...(secretsWritten ? { envWritten: mapped.secretEnvKey } : {}),
    hotApplied,
    apply: hotApplied
      ? {
          strategy: "hot_env_and_next_turn",
          requiresRestart: false,
          reason: "claude_agent_sdk_env_hot_applied",
        }
      : {
          strategy: "controlled_restart",
          requiresRestart: true,
          reason: "claude_agent_sdk_config_written_to_disk",
        },
  };
}

/**
 * Remove a Hub Provider binding from a `claude-agent-sdk` node atomically,
 * preserving all unrelated `config.json` fields and `secrets.env` entries.
 */
export function removeClaudeHubProvider(
  nodeDir: string,
  opts: RemoveClaudeHubProviderOptions = {},
): RemoveClaudeHubProviderResult {
  const dir = assertNodeDir(nodeDir);
  const configPath = claudeNodeConfigPath(dir);
  const secretsPath = claudeNodeSecretsPath(dir);
  const { raw: prevConfigRaw, doc: prevDoc } = readNodeConfigDoc(dir);
  if (!isPlainRecord(prevDoc.hubProvider) || typeof prevDoc.hubProvider.id !== "string") {
    throw new ClaudeHubProviderError("not_found", "no Hub provider is currently applied to this node");
  }
  const id = prevDoc.hubProvider.id;
  if (opts.expectedProviderId !== undefined && id !== opts.expectedProviderId) {
    throw new ClaudeHubProviderError(
      "not_found",
      `Hub provider "${opts.expectedProviderId}" is not currently bound to this node`,
    );
  }
  const secretRef =
    typeof prevDoc.hubProvider.secretKeyRef === "string" && ENV_NAME_RE.test(prevDoc.hubProvider.secretKeyRef)
      ? prevDoc.hubProvider.secretKeyRef
      : undefined;

  const { raw: prevSecretsRaw, values: prevSecretsValues } = readSecretsEnvStrict(dir);
  const knownSecrets = Object.values(prevSecretsValues).filter((v) => v.length >= 4);

  const nextDoc: Record<string, unknown> = { ...prevDoc };
  delete nextDoc.hubProvider;
  if (isPlainRecord(prevDoc.env)) {
    const nextEnv: Record<string, unknown> = { ...prevDoc.env };
    if (nextEnv.ANTHROPIC_BASE_URL === prevDoc.hubProvider.baseUrl) {
      delete nextEnv.ANTHROPIC_BASE_URL;
    }
    if (
      isPlainRecord(nextEnv.ANTHROPIC_AUTH_TOKEN) &&
      secretRef &&
      nextEnv.ANTHROPIC_AUTH_TOKEN._envRef === secretRef
    ) {
      delete nextEnv.ANTHROPIC_AUTH_TOKEN;
    }
    if (Object.keys(nextEnv).length > 0) {
      nextDoc.env = nextEnv;
    } else {
      delete nextDoc.env;
    }
  }

  const writer: AtomicFileWriter = opts.writeFileAtomic ?? writeStrictPrivateFileAtomic;
  const removedEnvNames: string[] = [];
  let configWritten = false;

  try {
    writer(dir, configPath, `${JSON.stringify(nextDoc, null, 2)}\n`, "config.json");
    configWritten = true;

    if (
      opts.removeOrphanedSecretEnv &&
      secretRef &&
      secretRef.startsWith("HUB_CLAUDE_") &&
      Object.prototype.hasOwnProperty.call(prevSecretsValues, secretRef)
    ) {
      const updatedSecrets = updateSecretsEnvText(prevSecretsRaw, new Map([[secretRef, null]]));
      writer(dir, secretsPath, updatedSecrets, NODE_SECRETS_FILE_NAME);
      removedEnvNames.push(secretRef);
    }
  } catch (err) {
    if (configWritten) {
      rollbackPrivateFile(dir, configPath, prevConfigRaw, "config.json");
    }
    if (err instanceof ClaudeHubProviderError) throw err;
    const rawMsg = err instanceof Error ? err.message : String(err ?? "write_failed");
    throw new ClaudeHubProviderError("write_failed", `failed to remove claude hub provider: ${rawMsg}`, knownSecrets);
  }

  let hotApplied = false;
  if (opts.liveEnv) {
    if (opts.liveEnv.ANTHROPIC_BASE_URL === prevDoc.hubProvider.baseUrl) {
      delete opts.liveEnv.ANTHROPIC_BASE_URL;
    }
    delete opts.liveEnv.ANTHROPIC_AUTH_TOKEN;
    if (secretRef && secretRef.startsWith("HUB_CLAUDE_")) {
      delete opts.liveEnv[secretRef];
    }
    hotApplied = true;
  }

  opts.log?.(`[claude-hub-provider] removed provider=${id} removedEnv=${removedEnvNames.join(",") || "none"}`);

  return {
    id,
    removed: true,
    removedEnvNames,
    hotApplied,
  };
}
