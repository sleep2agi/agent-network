// #6075 (#6072 PR3) — OpenCode V2 custom Provider (`opencode.json` `providers`)
// private 0600 CRUD, fail-closed security validation, and Hub Provider mapper.
//
// Aligns with `@opencode/cli@2.0.22` `Config.ProviderEncoded` and enforces the
// exact same security invariants as `opencode-v2-native-provider.ts`:
//   - Symlink / non-regular-file / non-0600 / cross-owner fail-closed checks
//     on both `.config/opencode/opencode.json` and `.env`.
//   - Atomic 0600 write via temp file + `renameOverExistingSync` (Windows-safe),
//     preserving all non-`providers` keys in `opencode.json` and unrelated lines in `.env`.
//   - Pinned native package allowlist (`OPENCODE_V2_NATIVE_PACKAGES`).
//   - `baseURL` strictly `https://` or loopback `http://`, no embedded credentials.
//   - Env names reject reserved env keys and `ANET_`/`COMMHUB_`/`OPENCODE_` prefixes.
//   - Readback summaries and errors NEVER return API keys, `.env` values, or header values.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isReservedEnvKey } from "../shared/reserved-env";
import { renameOverExistingSync } from "../shared/windows-rename-retry";
import { sanitizeOpenCodeV2ProviderText } from "../shared/opencode-v2-provider-contract";
import { isValidNamespacedModelId } from "./claude-hub-provider";
import { OPENCODE_RESPONSES, OPENCODE_V2_NATIVE_PACKAGES } from "./opencode-v2-native-packages";

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const VARIANT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SENSITIVE_KEY_RE = /(key|secret|token|pass|pwd|auth|cookie|bearer|header|body)/i;
const BLOCKED_ENV_PREFIXES = ["ANET_", "COMMHUB_", "OPENCODE_"] as const;
const VALID_TRANSPORTS = new Set(["http", "sse", "websocket", "auto"]);
const MAX_TIMEOUT_MS = 600_000;
const MAX_MODELS = 200;
const MAX_HEADERS = 32;
const MAX_VARIANTS = 32;

export type OpenCodeV2CustomProviderErrorCode =
  | "invalid_workdir"
  | "invalid_provider_id"
  | "invalid_package"
  | "invalid_base_url"
  | "invalid_settings"
  | "invalid_headers"
  | "invalid_models"
  | "invalid_env_name"
  | "reserved_env_name"
  | "invalid_api_key"
  | "invalid_hub_provider"
  | "unsafe_file"
  | "invalid_config_json"
  | "not_found";

export class OpenCodeV2CustomProviderError extends Error {
  readonly code: OpenCodeV2CustomProviderErrorCode;

  constructor(
    code: OpenCodeV2CustomProviderErrorCode,
    message: string,
    knownSecrets?: readonly (string | undefined | null)[],
  ) {
    const safeMsg =
      sanitizeOpenCodeV2ProviderText(message, { maxChars: 240, knownSecrets }) ||
      `opencode_v2_custom_provider_${code}`;
    super(safeMsg);
    this.name = "OpenCodeV2CustomProviderError";
    this.code = code;
  }
}

export interface OpenCodeV2CustomProviderSettings {
  baseURL?: string;
  timeout?: number | false;
  headerTimeout?: number;
  chunkTimeout?: number;
  transport?: "http" | "sse" | "websocket" | "auto";
}

export interface OpenCodeV2CustomModelIO {
  text?: boolean;
  audio?: boolean;
  image?: boolean;
  video?: boolean;
  pdf?: boolean;
}

export interface OpenCodeV2CustomModelCapabilities {
  temperature?: boolean;
  reasoning?: boolean;
  attachment?: boolean;
  toolcall?: boolean;
  input?: OpenCodeV2CustomModelIO;
  output?: OpenCodeV2CustomModelIO;
}

export interface OpenCodeV2CustomModelLimit {
  context?: number;
  input?: number;
  output?: number;
}

export interface OpenCodeV2CustomModelCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface OpenCodeV2CustomModelSpec {
  name?: string;
  disabled?: boolean;
  capabilities?: OpenCodeV2CustomModelCapabilities;
  variants?: Record<string, Record<string, string | number | boolean>>;
  limit?: OpenCodeV2CustomModelLimit;
  cost?: OpenCodeV2CustomModelCost;
}

// Hub CRUD accepts scalar maps. Only the OpenCode config boundary uses
// Config.ModelEncoded arrays and generated nested request bodies.
type EncodedModel = Omit<OpenCodeV2CustomModelSpec, "variants"> & {
  variants?: Array<{ id: string; settings?: Record<string, string | number | boolean>; body?: MiniMaxBody }>;
  body?: MiniMaxBody;
};

const MINIMAX_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const MINIMAX_MODELS = ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash"];
type MiniMaxBody = {
  thinking: { type: "adaptive" };
  output_config: { effort: typeof MINIMAX_EFFORTS[number] };
};

function effortBody(effort: typeof MINIMAX_EFFORTS[number]): MiniMaxBody {
  return { thinking: { type: "adaptive" }, output_config: { effort } };
}

function effortConfig() {
  // Unselected sessions use "default", which applies no variant at all.
  return {
    body: effortBody("max"),
    variants: MINIMAX_EFFORTS.map(id => ({ id, body: effortBody(id) })),
  };
}

function supportsMiniMaxEffort(providerId: string, pkg: unknown, model: string) {
  return MINIMAX_MODELS.includes(model) &&
    (pkg === "@opencode/ai/providers/anthropic" || (providerId === "minimax" && pkg === undefined));
}

function encodeModels(providerId: string, pkg: string | undefined, models: Record<string, OpenCodeV2CustomModelSpec>) {
  return Object.fromEntries(Object.entries(models).map(([model, { variants, ...spec }]) => {
    const encoded: EncodedModel = { ...spec };
    if (supportsMiniMaxEffort(providerId, pkg, model)) Object.assign(encoded, effortConfig());
    else if (variants) encoded.variants = Object.entries(variants).map(([id, settings]) => ({ id, settings }));
    return [model, encoded];
  }));
}

/** Overlay only model fields, leaving the native models.dev provider and
 * credential resolution intact. Also cover Hub profiles saved before #15. */
export function applyMiniMaxEfforts(inline: Record<string, unknown>, skipped: readonly string[]) {
  const native = typeof inline.model === "string" && MINIMAX_MODELS.some(id => inline.model === "minimax/" + id);
  if (inline.providers !== undefined && !isPlainRecord(inline.providers)) return;
  const providers = inline.providers ?? {};
  if (native && !skipped.includes("minimax") && !Object.hasOwn(providers, "minimax")) {
    providers.minimax = {};
    inline.providers = providers;
  }
  for (const [id, provider] of Object.entries(providers)) {
    if (skipped.includes(id) || !isPlainRecord(provider)) continue;
    if (provider.models !== undefined && !isPlainRecord(provider.models)) continue;
    const models = provider.models ?? {};
    for (const model of MINIMAX_MODELS) {
      if (!supportsMiniMaxEffort(id, provider.package, model)) continue;
      const existing = models[model];
      if (existing === undefined && !(native && id === "minimax" && provider.package === undefined)) continue;
      if (existing !== undefined && (!isPlainRecord(existing) || existing.disabled === true)) continue;
      const body = isPlainRecord(existing?.body) ? existing.body : {};
      const defaults = effortConfig();
      models[model] = {
        ...existing, variants: defaults.variants,
        body: { ...body, thinking: defaults.body.thinking,
          output_config: { ...(isPlainRecord(body.output_config) ? body.output_config : {}), effort: "max" } },
      };
      provider.models = models;
    }
  }
}

/** Disk representation matching OpenCode V2 `Config.ProviderEncoded` in `opencode.json`. */
export interface OpenCodeV2ProviderEncoded {
  name?: string;
  package?: string;
  settings?: OpenCodeV2CustomProviderSettings;
  headers?: Record<string, string>;
  models?: Record<string, EncodedModel>;
  env?: string[];
}

export interface UpsertOpenCodeV2CustomProviderInput {
  id: string;
  name?: string;
  package?: string;
  settings?: OpenCodeV2CustomProviderSettings;
  headers?: Record<string, string>;
  models?:
    | Record<string, OpenCodeV2CustomModelSpec>
    | Array<{ modelID: string } & OpenCodeV2CustomModelSpec>;
  env?: string[];
  /** Plaintext API key to persist privately in node `.env` (0600); never returned. */
  apiKey?: string;
  /** Optional explicit env variable name for `apiKey` (defaults to `env[0]` or `CUSTOM_<ID>_API_KEY`). */
  apiKeyEnvName?: string;
}

export interface OpenCodeV2CustomModelSummary {
  modelID: string;
  name: string;
  disabled?: boolean;
  capabilities?: OpenCodeV2CustomModelCapabilities;
  variants?: string[];
  limit?: OpenCodeV2CustomModelLimit;
  cost?: OpenCodeV2CustomModelCost;
}

/** Secret-free readback projection for a custom provider in `opencode.json`. */
export interface OpenCodeV2CustomProviderSummary {
  id: string;
  name: string;
  package?: string;
  settings?: OpenCodeV2CustomProviderSettings;
  /** Configured header names only (values are NEVER exposed on readback). */
  headerKeys: string[];
  envNames: string[];
  /** True when every declared env var has a non-empty value in `.env` (or optional runtime env). */
  credentialPresent: boolean;
  models: OpenCodeV2CustomModelSummary[];
}

export interface OpenCodeV2CustomProviderApplyHint {
  strategy: "controlled_restart";
  requiresRestart: true;
  reason: "opencode_inline_config_and_env_loaded_at_start";
  refreshAction: "refresh_catalog_after_restart";
}

export type HubProviderProtocol =
  | "openai-responses"
  | "openai-chat-completions"
  | "anthropic-messages";

export interface HubProviderConfigInput {
  id: string;
  label: string;
  enabled?: boolean;
  protocol: HubProviderProtocol;
  baseUrl: string;
  models: readonly string[];
  secretKeyRef?: string;
}

export interface MappedHubProviderResult {
  id: string;
  envName: string;
  provider: OpenCodeV2ProviderEncoded;
  input: UpsertOpenCodeV2CustomProviderInput;
}

const APPLY_HINT: OpenCodeV2CustomProviderApplyHint = Object.freeze({
  strategy: "controlled_restart",
  requiresRestart: true,
  reason: "opencode_inline_config_and_env_loaded_at_start",
  refreshAction: "refresh_catalog_after_restart",
});

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function openCodeV2ConfigPath(workDir: string): string {
  return join(workDir, ".config", "opencode", "opencode.json");
}

export function openCodeV2DotEnvPath(workDir: string): string {
  return join(workDir, ".env");
}

function assertWorkDir(workDir: string): string {
  if (typeof workDir !== "string" || !workDir.trim() || /[\u0000-\u001F\u007F]/.test(workDir)) {
    throw new OpenCodeV2CustomProviderError("invalid_workdir", "workDir must be a valid absolute path");
  }
  const resolved = resolve(workDir);
  if (resolved !== workDir && !workDir.endsWith("/") && !workDir.endsWith("\\")) {
    throw new OpenCodeV2CustomProviderError("invalid_workdir", "workDir must be an absolute normalized path");
  }
  return resolved;
}

function assertNoSymlinkAncestors(workDir: string, targetPath: string): void {
  const dirs: string[] = [];
  let cur = dirname(targetPath);
  while (cur.length > workDir.length) {
    dirs.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  dirs.push(workDir);
  for (const dir of dirs.reverse()) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new OpenCodeV2CustomProviderError("unsafe_file", "config directory path must not traverse a symlink");
      }
    } catch (error) {
      if (error instanceof OpenCodeV2CustomProviderError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new OpenCodeV2CustomProviderError("unsafe_file", "failed to inspect config directory");
    }
  }
}

export function readStrictPrivateFile(
  workDir: string,
  filePath: string,
  label: string,
): string | undefined {
  assertNoSymlinkAncestors(workDir, filePath);
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new OpenCodeV2CustomProviderError("unsafe_file", `cannot stat ${label}`);
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new OpenCodeV2CustomProviderError("unsafe_file", `${label} is not a regular private file`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new OpenCodeV2CustomProviderError("unsafe_file", `${label} is not owned by this user`);
  }
  if (process.platform !== "win32" && (st.mode & 0o777) !== 0o600) {
    throw new OpenCodeV2CustomProviderError("unsafe_file", `${label} must have mode 0600`);
  }
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev || opened.ino !== st.ino) {
      throw new OpenCodeV2CustomProviderError("unsafe_file", `${label} changed before read`);
    }
    if (uid !== undefined && opened.uid !== uid) {
      throw new OpenCodeV2CustomProviderError("unsafe_file", `${label} is not owned by this user`);
    }
    if (process.platform !== "win32" && (opened.mode & 0o777) !== 0o600) {
      throw new OpenCodeV2CustomProviderError("unsafe_file", `${label} must have mode 0600`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function writeStrictPrivateFileAtomic(
  workDir: string,
  filePath: string,
  content: string,
  label: string,
): void {
  // Refuse if an existing target is a symlink, wrong owner, or non-0600.
  readStrictPrivateFile(workDir, filePath, label);
  const parent = dirname(filePath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertNoSymlinkAncestors(workDir, filePath);

  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  writeFileSync(tmpPath, content, { mode: 0o600, flag: "wx" });
  try {
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameOverExistingSync(tmpPath, filePath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

/** Parse simple KEY=VALUE lines from node `.env`. Values are never logged or returned. */
function parseDotEnv(
  raw: string | undefined,
  opts: { strictKeys?: boolean } = {},
): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      if (opts.strictKeys) {
        throw new OpenCodeV2CustomProviderError("invalid_env_name", ".env contains an invalid entry");
      }
      continue;
    }
    let key = trimmed.slice(0, eq).trim();
    if (/^export\s+/.test(key)) key = key.replace(/^export\s+/, "").trim();
    if (opts.strictKeys) {
      assertValidCustomEnvName(key);
    } else if (!ENV_NAME_RE.test(key)) {
      continue;
    }
    let val = trimmed.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      try {
        val = val.startsWith('"') ? JSON.parse(val) : val.slice(1, -1);
      } catch {
        val = val.slice(1, -1);
      }
    }
    if (opts.strictKeys && /[\r\n\u0000]/.test(val)) {
      throw new OpenCodeV2CustomProviderError(
        "invalid_api_key",
        `.env entry ${key} contains disallowed control characters`,
      );
    }
    map.set(key, val);
  }
  return map;
}

/**
 * Strictly read `<workDir>/.config/opencode/opencode.json` using fail-closed
 * 0600 / non-symlink / same-owner validation. Returns `undefined` if missing.
 */
export function readStrictOpenCodeV2Config(workDir: string): string | undefined {
  const dir = assertWorkDir(workDir);
  return readStrictPrivateFile(dir, openCodeV2ConfigPath(dir), "opencode.json");
}

/**
 * Strictly read and validate `<workDir>/.env` using fail-closed 0600 /
 * non-symlink / same-owner validation and strict env key checks (rejecting
 * malformed names, reserved keys, and `ANET_`/`COMMHUB_`/`OPENCODE_` prefixes).
 * Returns an empty map when `<workDir>/.env` does not exist.
 */
export function readStrictOpenCodeV2DotEnv(workDir: string): Map<string, string> {
  const dir = assertWorkDir(workDir);
  const raw = readStrictPrivateFile(dir, openCodeV2DotEnvPath(dir), ".env");
  return parseDotEnv(raw, { strictKeys: true });
}

function formatDotEnvValue(value: string): string {
  if (/^[A-Za-z0-9._:/+-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

function updateDotEnvText(
  existing: string | undefined,
  updates: ReadonlyMap<string, string | null>,
): string {
  const lines = existing ? existing.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const seen = new Set<string>();
  const out: string[] = [];

  for (const line of lines) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]{0,63})\s*=/);
    if (match?.[1] && updates.has(match[1])) {
      const key = match[1];
      const next = updates.get(key);
      if (next === null || next === undefined) continue;
      if (!seen.has(key)) {
        out.push(`${key}=${formatDotEnvValue(next)}`);
        seen.add(key);
      }
      continue;
    }
    out.push(line);
  }

  for (const [key, val] of updates.entries()) {
    if (val === null || seen.has(key)) continue;
    out.push(`${key}=${formatDotEnvValue(val)}`);
  }

  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

export function assertValidProviderId(id: unknown): string {
  if (typeof id !== "string" || !PROVIDER_ID_RE.test(id)) {
    throw new OpenCodeV2CustomProviderError(
      "invalid_provider_id",
      "provider id must match ^[a-z0-9][a-z0-9_-]{0,63}$",
    );
  }
  return id;
}

export function assertValidNativePackage(pkg: unknown): string {
  if (typeof pkg !== "string" || !OPENCODE_V2_NATIVE_PACKAGES.includes(pkg)) {
    throw new OpenCodeV2CustomProviderError(
      "invalid_package",
      `package must be a pinned OpenCode V2 native package (${OPENCODE_V2_NATIVE_PACKAGES.join(", ")})`,
    );
  }
  return pkg;
}

export function assertValidCustomBaseUrl(value: unknown, knownSecrets?: readonly string[]): string {
  if (typeof value !== "string" || !value || value.length > 2_048 || /[\s\u0000-\u001F\u007F]/.test(value)) {
    throw new OpenCodeV2CustomProviderError(
      "invalid_base_url",
      "settings.baseURL must be a single-line URL",
      knownSecrets,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new OpenCodeV2CustomProviderError("invalid_base_url", "settings.baseURL is not a valid URL", knownSecrets);
  }
  if (parsed.username || parsed.password) {
    throw new OpenCodeV2CustomProviderError(
      "invalid_base_url",
      "settings.baseURL must not contain embedded credentials",
      knownSecrets,
    );
  }
  if (parsed.search || parsed.hash) {
    throw new OpenCodeV2CustomProviderError(
      "invalid_base_url",
      "settings.baseURL must not contain query or fragment",
      knownSecrets,
    );
  }
  const isLoopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol === "http:" && !isLoopback) {
    throw new OpenCodeV2CustomProviderError(
      "invalid_base_url",
      "settings.baseURL must use https:// (or http:// only on loopback)",
      knownSecrets,
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new OpenCodeV2CustomProviderError(
      "invalid_base_url",
      "settings.baseURL scheme must be https or loopback http",
      knownSecrets,
    );
  }
  return value;
}

export function assertValidCustomEnvName(name: unknown): string {
  if (typeof name !== "string" || !ENV_NAME_RE.test(name)) {
    throw new OpenCodeV2CustomProviderError(
      "invalid_env_name",
      "env variable name must match ^[A-Z][A-Z0-9_]{0,63}$",
    );
  }
  if (isReservedEnvKey(name) || BLOCKED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    throw new OpenCodeV2CustomProviderError(
      "reserved_env_name",
      `env variable ${name} is reserved and cannot be used for custom providers`,
    );
  }
  return name;
}

export function defaultCustomProviderEnvName(providerId: string): string {
  const id = assertValidProviderId(providerId);
  const normalized = id.toUpperCase().replace(/[^A-Z0-9]/g, "_").replace(/_+/g, "_");
  const candidate = `CUSTOM_${normalized.slice(0, 48)}_API_KEY`;
  return assertValidCustomEnvName(candidate);
}

function validateSettings(
  raw: unknown,
  knownSecrets: readonly string[],
): OpenCodeV2CustomProviderSettings | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new OpenCodeV2CustomProviderError("invalid_settings", "settings must be a plain object", knownSecrets);
  }
  const allowed = new Set(["baseURL", "timeout", "headerTimeout", "chunkTimeout", "transport"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new OpenCodeV2CustomProviderError(
        "invalid_settings",
        `unsupported settings key: ${key}`,
        knownSecrets,
      );
    }
  }
  const out: OpenCodeV2CustomProviderSettings = {};
  if (raw.baseURL !== undefined) {
    out.baseURL = assertValidCustomBaseUrl(raw.baseURL, knownSecrets);
  }
  if (raw.timeout !== undefined) {
    if (raw.timeout === false) {
      out.timeout = false;
    } else if (typeof raw.timeout === "number" && Number.isInteger(raw.timeout) && raw.timeout >= 1 && raw.timeout <= MAX_TIMEOUT_MS) {
      out.timeout = raw.timeout;
    } else {
      throw new OpenCodeV2CustomProviderError("invalid_settings", "settings.timeout must be false or integer 1..600000", knownSecrets);
    }
  }
  for (const field of ["headerTimeout", "chunkTimeout"] as const) {
    const val = raw[field];
    if (val === undefined) continue;
    if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > MAX_TIMEOUT_MS) {
      throw new OpenCodeV2CustomProviderError("invalid_settings", `settings.${field} must be integer 1..600000`, knownSecrets);
    }
    out[field] = val;
  }
  if (raw.transport !== undefined) {
    if (typeof raw.transport !== "string" || !VALID_TRANSPORTS.has(raw.transport)) {
      throw new OpenCodeV2CustomProviderError("invalid_settings", "settings.transport must be http, sse, websocket, or auto", knownSecrets);
    }
    out.transport = raw.transport as OpenCodeV2CustomProviderSettings["transport"];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateHeaders(
  raw: unknown,
  knownSecrets: readonly string[],
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new OpenCodeV2CustomProviderError("invalid_headers", "headers must be a plain object", knownSecrets);
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_HEADERS) {
    throw new OpenCodeV2CustomProviderError("invalid_headers", "headers exceed maximum count", knownSecrets);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!HEADER_NAME_RE.test(k)) {
      throw new OpenCodeV2CustomProviderError("invalid_headers", "invalid HTTP header name", knownSecrets);
    }
    if (typeof v !== "string" || v.length > 4_096 || /[\r\n\u0000]/.test(v)) {
      throw new OpenCodeV2CustomProviderError("invalid_headers", `invalid value for header ${k}`, knownSecrets);
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateModelIO(raw: unknown, knownSecrets: readonly string[]): OpenCodeV2CustomModelIO | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new OpenCodeV2CustomProviderError("invalid_models", "model capabilities I/O must be an object", knownSecrets);
  }
  const out: OpenCodeV2CustomModelIO = {};
  for (const key of ["text", "audio", "image", "video", "pdf"] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== "boolean") {
        throw new OpenCodeV2CustomProviderError("invalid_models", `capabilities I/O ${key} must be boolean`, knownSecrets);
      }
      out[key] = raw[key];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateCapabilities(
  raw: unknown,
  knownSecrets: readonly string[],
): OpenCodeV2CustomModelCapabilities | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new OpenCodeV2CustomProviderError("invalid_models", "model capabilities must be an object", knownSecrets);
  }
  const out: OpenCodeV2CustomModelCapabilities = {};
  for (const key of ["temperature", "reasoning", "attachment", "toolcall"] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== "boolean") {
        throw new OpenCodeV2CustomProviderError("invalid_models", `capabilities.${key} must be boolean`, knownSecrets);
      }
      out[key] = raw[key];
    }
  }
  const input = validateModelIO(raw.input, knownSecrets);
  if (input) out.input = input;
  const output = validateModelIO(raw.output, knownSecrets);
  if (output) out.output = output;
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateLimit(raw: unknown, knownSecrets: readonly string[]): OpenCodeV2CustomModelLimit | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new OpenCodeV2CustomProviderError("invalid_models", "model limit must be an object", knownSecrets);
  }
  const out: OpenCodeV2CustomModelLimit = {};
  for (const key of ["context", "input", "output"] as const) {
    if (raw[key] !== undefined) {
      const val = raw[key];
      if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > 100_000_000) {
        throw new OpenCodeV2CustomProviderError("invalid_models", `limit.${key} must be a positive integer`, knownSecrets);
      }
      out[key] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateCost(raw: unknown, knownSecrets: readonly string[]): OpenCodeV2CustomModelCost | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new OpenCodeV2CustomProviderError("invalid_models", "model cost must be an object", knownSecrets);
  }
  const out: OpenCodeV2CustomModelCost = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    if (raw[key] !== undefined) {
      const val = raw[key];
      if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 100_000) {
        throw new OpenCodeV2CustomProviderError("invalid_models", `cost.${key} must be a non-negative finite number`, knownSecrets);
      }
      out[key] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateVariants(
  raw: unknown,
  knownSecrets: readonly string[],
): Record<string, Record<string, string | number | boolean>> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    throw new OpenCodeV2CustomProviderError("invalid_models", "model variants must be an object", knownSecrets);
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_VARIANTS) {
    throw new OpenCodeV2CustomProviderError("invalid_models", "model variants exceed maximum count", knownSecrets);
  }
  const out: Record<string, Record<string, string | number | boolean>> = {};
  for (const [variantId, body] of entries) {
    if (!VARIANT_KEY_RE.test(variantId) || !isPlainRecord(body)) {
      throw new OpenCodeV2CustomProviderError("invalid_models", "invalid variant entry", knownSecrets);
    }
    const cleanBody: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(body).slice(0, 16)) {
      if (!k || k.length > 64 || /[\s\u0000-\u001F\u007F]/.test(k) || SENSITIVE_KEY_RE.test(k)) {
        throw new OpenCodeV2CustomProviderError("invalid_models", `disallowed variant key: ${k}`, knownSecrets);
      }
      if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
        cleanBody[k] = v;
      } else if (typeof v === "string" && v.length <= 128 && !/[\r\n\u0000-\u001F\u007F]/.test(v)) {
        cleanBody[k] = v;
      } else {
        throw new OpenCodeV2CustomProviderError("invalid_models", `invalid variant value for ${k}`, knownSecrets);
      }
    }
    out[variantId] = cleanBody;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateModels(
  raw: UpsertOpenCodeV2CustomProviderInput["models"],
  knownSecrets: readonly string[],
): Record<string, OpenCodeV2CustomModelSpec> | undefined {
  if (raw === undefined) return undefined;
  const pairs: Array<[string, Record<string, unknown>]> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isPlainRecord(item) || typeof item.modelID !== "string") {
        throw new OpenCodeV2CustomProviderError("invalid_models", "each model item must include modelID", knownSecrets);
      }
      pairs.push([item.modelID, item]);
    }
  } else if (isPlainRecord(raw)) {
    for (const [modelID, spec] of Object.entries(raw)) {
      if (!isPlainRecord(spec)) {
        throw new OpenCodeV2CustomProviderError("invalid_models", "each model entry must be an object", knownSecrets);
      }
      pairs.push([modelID, spec]);
    }
  } else {
    throw new OpenCodeV2CustomProviderError("invalid_models", "models must be a record or array", knownSecrets);
  }
  if (pairs.length > MAX_MODELS) {
    throw new OpenCodeV2CustomProviderError("invalid_models", "models exceed maximum count", knownSecrets);
  }

  const out: Record<string, OpenCodeV2CustomModelSpec> = {};
  for (const [modelID, spec] of pairs) {
    if (!isValidNamespacedModelId(modelID)) {
      throw new OpenCodeV2CustomProviderError("invalid_models", "invalid modelID", knownSecrets);
    }
    const clean: OpenCodeV2CustomModelSpec = {};
    if (spec.name !== undefined) {
      if (typeof spec.name !== "string" || !spec.name.trim() || spec.name.length > 120 || /[\r\n\u0000-\u001F\u007F]/.test(spec.name)) {
        throw new OpenCodeV2CustomProviderError("invalid_models", "model name must be a single-line string <= 120 chars", knownSecrets);
      }
      clean.name = spec.name.trim();
    } else {
      clean.name = modelID;
    }
    if (spec.disabled !== undefined) {
      if (typeof spec.disabled !== "boolean") {
        throw new OpenCodeV2CustomProviderError("invalid_models", "model disabled must be boolean", knownSecrets);
      }
      clean.disabled = spec.disabled;
    }
    const capabilities = validateCapabilities(spec.capabilities, knownSecrets);
    if (capabilities) clean.capabilities = capabilities;
    const variants = validateVariants(spec.variants, knownSecrets);
    if (variants) clean.variants = variants;
    const limit = validateLimit(spec.limit, knownSecrets);
    if (limit) clean.limit = limit;
    const cost = validateCost(spec.cost, knownSecrets);
    if (cost) clean.cost = cost;
    out[modelID] = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readOpenCodeJsonDoc(workDir: string): Record<string, unknown> {
  const raw = readStrictPrivateFile(workDir, openCodeV2ConfigPath(workDir), "opencode.json");
  if (raw === undefined || !raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OpenCodeV2CustomProviderError("invalid_config_json", "opencode.json is not valid JSON");
  }
  if (!isPlainRecord(parsed)) {
    throw new OpenCodeV2CustomProviderError("invalid_config_json", "opencode.json must be a JSON object");
  }
  return parsed;
}

function projectCustomProviderSummary(
  id: string,
  raw: Record<string, unknown>,
  dotEnv: ReadonlyMap<string, string>,
  runtimeEnv?: Readonly<Record<string, string | undefined>>,
): OpenCodeV2CustomProviderSummary {
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? sanitizeOpenCodeV2ProviderText(raw.name, { maxChars: 120 })
      : id;
  const pkg = typeof raw.package === "string" && OPENCODE_V2_NATIVE_PACKAGES.includes(raw.package)
    ? raw.package
    : undefined;

  let settings: OpenCodeV2CustomProviderSettings | undefined;
  if (isPlainRecord(raw.settings)) {
    const s: OpenCodeV2CustomProviderSettings = {};
    if (typeof raw.settings.baseURL === "string") {
      try {
        s.baseURL = assertValidCustomBaseUrl(raw.settings.baseURL);
      } catch {
        // Drop malformed/credential-bearing URL from readback.
      }
    }
    if (raw.settings.timeout === false || (typeof raw.settings.timeout === "number" && Number.isFinite(raw.settings.timeout))) {
      s.timeout = raw.settings.timeout;
    }
    if (typeof raw.settings.headerTimeout === "number" && Number.isFinite(raw.settings.headerTimeout)) {
      s.headerTimeout = raw.settings.headerTimeout;
    }
    if (typeof raw.settings.chunkTimeout === "number" && Number.isFinite(raw.settings.chunkTimeout)) {
      s.chunkTimeout = raw.settings.chunkTimeout;
    }
    if (typeof raw.settings.transport === "string" && VALID_TRANSPORTS.has(raw.settings.transport)) {
      s.transport = raw.settings.transport as OpenCodeV2CustomProviderSettings["transport"];
    }
    if (Object.keys(s).length > 0) settings = s;
  }

  // Strictly expose header KEYS only (never values — prevents Authorization / x-api-key leaks).
  const headerKeys = isPlainRecord(raw.headers)
    ? Object.keys(raw.headers).filter((k) => HEADER_NAME_RE.test(k)).sort()
    : [];

  const envNames = Array.isArray(raw.env)
    ? raw.env.filter((n): n is string => typeof n === "string" && ENV_NAME_RE.test(n))
    : [];

  const credentialPresent =
    envNames.length > 0 &&
    envNames.every((envName) => {
      const fromDotEnv = dotEnv.get(envName);
      const fromRuntime = runtimeEnv?.[envName];
      return Boolean((typeof fromDotEnv === "string" && fromDotEnv.length > 0) || (typeof fromRuntime === "string" && fromRuntime.length > 0));
    });

  const models: OpenCodeV2CustomModelSummary[] = [];
  if (isPlainRecord(raw.models)) {
    for (const [modelID, spec] of Object.entries(raw.models)) {
      if (!isValidNamespacedModelId(modelID) || !isPlainRecord(spec)) continue;
      const modelName =
        typeof spec.name === "string" && spec.name.trim()
          ? sanitizeOpenCodeV2ProviderText(spec.name, { maxChars: 120 })
          : modelID;
      const summary: OpenCodeV2CustomModelSummary = { modelID, name: modelName };
      if (typeof spec.disabled === "boolean") summary.disabled = spec.disabled;
      if (isPlainRecord(spec.capabilities)) {
        try {
          const cap = validateCapabilities(spec.capabilities, []);
          if (cap) summary.capabilities = cap;
        } catch {
          // Ignore malformed optional capabilities on legacy read.
        }
      }
      if (Array.isArray(spec.variants) || isPlainRecord(spec.variants)) {
        const ids = Array.isArray(spec.variants)
          ? spec.variants.map(v => isPlainRecord(v) ? v.id : undefined)
          : Object.keys(spec.variants);
        const variantIds = ids.filter((v): v is string => typeof v === "string" && VARIANT_KEY_RE.test(v)).sort();
        if (variantIds.length > 0) summary.variants = variantIds;
      }
      if (isPlainRecord(spec.limit)) {
        try {
          const lim = validateLimit(spec.limit, []);
          if (lim) summary.limit = lim;
        } catch {}
      }
      if (isPlainRecord(spec.cost)) {
        try {
          const cost = validateCost(spec.cost, []);
          if (cost) summary.cost = cost;
        } catch {}
      }
      models.push(summary);
    }
  }

  return {
    id,
    name,
    ...(pkg ? { package: pkg } : {}),
    ...(settings ? { settings } : {}),
    headerKeys,
    envNames,
    credentialPresent,
    models,
  };
}

/**
 * List all custom providers configured in `<workDir>/.config/opencode/opencode.json`.
 * Strictly redacted: never exposes API keys, `.env` values, or header values.
 */
export function listCustomProviders(
  workDir: string,
  opts: { runtimeEnv?: Readonly<Record<string, string | undefined>> } = {},
): OpenCodeV2CustomProviderSummary[] {
  const dir = assertWorkDir(workDir);
  const doc = readOpenCodeJsonDoc(dir);
  if (doc.providers === undefined) return [];
  if (!isPlainRecord(doc.providers)) {
    throw new OpenCodeV2CustomProviderError("invalid_config_json", "opencode.json providers must be an object");
  }
  const dotEnvRaw = readStrictPrivateFile(dir, openCodeV2DotEnvPath(dir), ".env");
  const dotEnv = parseDotEnv(dotEnvRaw);

  const result: OpenCodeV2CustomProviderSummary[] = [];
  for (const [id, entry] of Object.entries(doc.providers)) {
    if (!PROVIDER_ID_RE.test(id) || !isPlainRecord(entry)) continue;
    result.push(projectCustomProviderSummary(id, entry, dotEnv, opts.runtimeEnv));
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Create or update a custom provider in `<workDir>/.config/opencode/opencode.json`
 * (and privately write `apiKey` to `<workDir>/.env` with mode 0600 when supplied).
 * Preserves all non-`providers` keys in `opencode.json` and all unrelated `.env` entries.
 */
export function upsertCustomProvider(
  workDir: string,
  input: UpsertOpenCodeV2CustomProviderInput,
  opts: { runtimeEnv?: Readonly<Record<string, string | undefined>> } = {},
): {
  provider: OpenCodeV2CustomProviderSummary;
  created: boolean;
  envWritten?: string;
  apply: OpenCodeV2CustomProviderApplyHint;
} {
  const dir = assertWorkDir(workDir);
  const headerSecrets = isPlainRecord(input?.headers)
    ? Object.values(input.headers).filter((v): v is string => typeof v === "string" && v.length >= 4)
    : [];
  const knownSecrets: string[] = [
    ...(typeof input?.apiKey === "string" && input.apiKey.length >= 4 ? [input.apiKey, input.apiKey.trim()] : []),
    ...headerSecrets,
  ];

  const id = assertValidProviderId(input?.id);
  const name =
    input.name !== undefined
      ? (() => {
          if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 120 || /[\r\n\u0000-\u001F\u007F]/.test(input.name)) {
            throw new OpenCodeV2CustomProviderError("invalid_settings", "name must be a single-line string <= 120 chars", knownSecrets);
          }
          return input.name.trim();
        })()
      : undefined;

  const pkg = input.package !== undefined ? assertValidNativePackage(input.package) : undefined;
  const settings = validateSettings(input.settings, knownSecrets);
  const headers = validateHeaders(input.headers, knownSecrets);
  const models = validateModels(input.models, knownSecrets);

  const envList: string[] = [];
  if (input.env !== undefined) {
    if (!Array.isArray(input.env) || input.env.length > 16) {
      throw new OpenCodeV2CustomProviderError("invalid_env_name", "env must be an array of up to 16 variable names", knownSecrets);
    }
    for (const rawName of input.env) {
      const valid = assertValidCustomEnvName(rawName);
      if (!envList.includes(valid)) envList.push(valid);
    }
  }

  let envKeyForApiKey: string | undefined;
  if (input.apiKey !== undefined) {
    if (typeof input.apiKey !== "string" || !input.apiKey.trim() || input.apiKey.length > 8_192 || /[\r\n\u0000]/.test(input.apiKey)) {
      throw new OpenCodeV2CustomProviderError("invalid_api_key", "apiKey must be a non-empty single-line string", knownSecrets);
    }
    if (input.apiKeyEnvName !== undefined) {
      envKeyForApiKey = assertValidCustomEnvName(input.apiKeyEnvName);
    } else if (envList.length > 0) {
      envKeyForApiKey = envList[0]!;
    } else {
      envKeyForApiKey = defaultCustomProviderEnvName(id);
    }
    if (!envList.includes(envKeyForApiKey)) envList.unshift(envKeyForApiKey);
  } else if (input.apiKeyEnvName !== undefined) {
    const valid = assertValidCustomEnvName(input.apiKeyEnvName);
    if (!envList.includes(valid)) envList.unshift(valid);
  }

  const doc = readOpenCodeJsonDoc(dir);
  if (doc.providers !== undefined && !isPlainRecord(doc.providers)) {
    throw new OpenCodeV2CustomProviderError("invalid_config_json", "opencode.json providers must be an object", knownSecrets);
  }
  const existingProviders: Record<string, unknown> = isPlainRecord(doc.providers) ? { ...doc.providers } : {};
  const created = !Object.prototype.hasOwnProperty.call(existingProviders, id);

  // If updating without supplying new `env` or `apiKey`, preserve existing env names when valid.
  const prevEntry = isPlainRecord(existingProviders[id]) ? (existingProviders[id] as Record<string, unknown>) : null;
  if (envList.length === 0 && input.env === undefined && prevEntry && Array.isArray(prevEntry.env)) {
    for (const prevName of prevEntry.env) {
      if (typeof prevName === "string" && ENV_NAME_RE.test(prevName) && !envList.includes(prevName)) {
        envList.push(prevName);
      }
    }
  }

  const encoded: OpenCodeV2ProviderEncoded = {
    ...(name ? { name } : {}),
    ...(pkg ? { package: pkg } : {}),
    ...(settings ? { settings } : {}),
    ...(headers ? { headers } : {}),
    ...(models ? { models: encodeModels(id, pkg, models) } : {}),
    ...(envList.length > 0 ? { env: envList } : {}),
  };

  // Persist `.env` FIRST so a crash never leaves `opencode.json` referencing an unwritten secret.
  // If writing `opencode.json` fails afterward, roll `.env` back atomically to preserve prior state.
  const dotEnvPath = openCodeV2DotEnvPath(dir);
  const existingDotEnv = readStrictPrivateFile(dir, dotEnvPath, ".env");
  let nextDotEnvRaw = existingDotEnv;
  let dotEnvMutated = false;
  if (envKeyForApiKey && input.apiKey !== undefined) {
    nextDotEnvRaw = updateDotEnvText(existingDotEnv, new Map([[envKeyForApiKey, input.apiKey]]));
    writeStrictPrivateFileAtomic(dir, dotEnvPath, nextDotEnvRaw, ".env");
    dotEnvMutated = true;
  }

  existingProviders[id] = encoded;
  const nextDoc: Record<string, unknown> = {
    ...doc,
    ...(typeof doc.$schema === "string" ? {} : { $schema: "https://opencode.ai/config.json" }),
    providers: existingProviders,
  };
  try {
    writeStrictPrivateFileAtomic(
      dir,
      openCodeV2ConfigPath(dir),
      `${JSON.stringify(nextDoc, null, 2)}\n`,
      "opencode.json",
    );
  } catch (error) {
    if (dotEnvMutated) {
      try {
        if (existingDotEnv === undefined) {
          rmSync(dotEnvPath, { force: true });
        } else {
          writeStrictPrivateFileAtomic(dir, dotEnvPath, existingDotEnv, ".env");
        }
      } catch {
        // Best-effort rollback; propagate original error.
      }
    }
    throw error;
  }

  const dotEnvMap = parseDotEnv(nextDotEnvRaw);
  return {
    provider: projectCustomProviderSummary(id, encoded as unknown as Record<string, unknown>, dotEnvMap, opts.runtimeEnv),
    created,
    ...(envKeyForApiKey ? { envWritten: envKeyForApiKey } : {}),
    apply: APPLY_HINT,
  };
}

/**
 * Remove a custom provider from `<workDir>/.config/opencode/opencode.json`.
 * Preserves all other providers and all non-`providers` keys.
 * When `removeOrphanedEnv` is true, also prunes unreferenced `CUSTOM_*` env keys from `.env`.
 */
export function deleteCustomProvider(
  workDir: string,
  providerId: string,
  opts: { removeOrphanedEnv?: boolean } = {},
): {
  id: string;
  deleted: true;
  removedEnvNames: string[];
  apply: OpenCodeV2CustomProviderApplyHint;
} {
  const dir = assertWorkDir(workDir);
  const id = assertValidProviderId(providerId);
  const doc = readOpenCodeJsonDoc(dir);
  if (!isPlainRecord(doc.providers) || !Object.prototype.hasOwnProperty.call(doc.providers, id)) {
    throw new OpenCodeV2CustomProviderError("not_found", `custom provider ${id} not found`);
  }

  const target = doc.providers[id];
  const targetEnvNames =
    isPlainRecord(target) && Array.isArray(target.env)
      ? target.env.filter((n): n is string => typeof n === "string" && ENV_NAME_RE.test(n))
      : [];

  const nextProviders: Record<string, unknown> = { ...doc.providers };
  delete nextProviders[id];

  const nextDoc: Record<string, unknown> = { ...doc };
  if (Object.keys(nextProviders).length > 0) {
    nextDoc.providers = nextProviders;
  } else {
    delete nextDoc.providers;
  }

  writeStrictPrivateFileAtomic(
    dir,
    openCodeV2ConfigPath(dir),
    `${JSON.stringify(nextDoc, null, 2)}\n`,
    "opencode.json",
  );

  const removedEnvNames: string[] = [];
  if (opts.removeOrphanedEnv && targetEnvNames.length > 0) {
    const stillReferenced = new Set<string>();
    for (const entry of Object.values(nextProviders)) {
      if (isPlainRecord(entry) && Array.isArray(entry.env)) {
        for (const n of entry.env) {
          if (typeof n === "string") stillReferenced.add(n);
        }
      }
    }
    const dotEnvPath = openCodeV2DotEnvPath(dir);
    const existingDotEnv = readStrictPrivateFile(dir, dotEnvPath, ".env");
    if (existingDotEnv !== undefined) {
      const parsed = parseDotEnv(existingDotEnv);
      const removals = new Map<string, null>();
      for (const envName of targetEnvNames) {
        if (!stillReferenced.has(envName) && envName.startsWith("CUSTOM_") && parsed.has(envName)) {
          removals.set(envName, null);
          removedEnvNames.push(envName);
        }
      }
      if (removals.size > 0) {
        const updated = updateDotEnvText(existingDotEnv, removals);
        writeStrictPrivateFileAtomic(dir, dotEnvPath, updated, ".env");
      }
    }
  }

  return {
    id,
    deleted: true,
    removedEnvNames,
    apply: APPLY_HINT,
  };
}

const HUB_PROTOCOL_TO_OPENCODE_PACKAGE: Record<HubProviderProtocol, string> = {
  "openai-responses": OPENCODE_RESPONSES,
  "openai-chat-completions": "@opencode/ai/providers/openai-compatible",
  "anthropic-messages": "@opencode/ai/providers/anthropic",
};

/**
 * Map the selected ANet Hub Provider endpoint (`openai-responses` |
 * `openai-chat-completions` | `anthropic-messages`) into OpenCode V2 `Config.ProviderEncoded`.
 */
export function mapHubProviderToOpenCodeV2Custom(
  hub: HubProviderConfigInput,
): MappedHubProviderResult {
  if (!hub || typeof hub !== "object") {
    throw new OpenCodeV2CustomProviderError("invalid_hub_provider", "hub provider config is required");
  }
  if (typeof hub.id !== "string" || !hub.id.trim()) {
    throw new OpenCodeV2CustomProviderError("invalid_hub_provider", "hub provider id is required");
  }
  const id = assertValidProviderId(hub.id.trim().toLowerCase());
  if (typeof hub.label !== "string" || !hub.label.trim() || hub.label.length > 120 || /[\r\n\u0000-\u001F\u007F]/.test(hub.label)) {
    throw new OpenCodeV2CustomProviderError("invalid_hub_provider", "hub provider label must be a single-line string <= 120 chars");
  }
  const pkg = HUB_PROTOCOL_TO_OPENCODE_PACKAGE[hub.protocol];
  if (!pkg) {
    throw new OpenCodeV2CustomProviderError("invalid_hub_provider", `unsupported hub provider protocol: ${String(hub.protocol)}`);
  }
  // Match the Hub probe. OpenCode appends /messages itself, while the
  // Hub accepts an Anthropic root with or without the /v1 suffix. Keep
  // custom-provider URLs outside this mapping unchanged.
  let baseURL = assertValidCustomBaseUrl(hub.baseUrl);
  if (hub.protocol === "anthropic-messages") {
    const root = baseURL.replace(/\/+$/, "");
    baseURL = /\/v1$/i.test(root) ? root : assertValidCustomBaseUrl(root + "/v1");
  }
  if (!Array.isArray(hub.models) || hub.models.length === 0 || hub.models.length > MAX_MODELS) {
    throw new OpenCodeV2CustomProviderError("invalid_hub_provider", "hub provider models must be a non-empty array");
  }

  const models: Record<string, OpenCodeV2CustomModelSpec> = {};
  for (const rawModel of hub.models) {
    if (!isValidNamespacedModelId(rawModel)) {
      throw new OpenCodeV2CustomProviderError("invalid_hub_provider", "hub provider contains an invalid model id");
    }
    models[rawModel] = { name: rawModel };
  }

  const envName =
    hub.secretKeyRef !== undefined && hub.secretKeyRef !== ""
      ? assertValidCustomEnvName(hub.secretKeyRef)
      : defaultCustomProviderEnvName(id);

  const provider: OpenCodeV2ProviderEncoded = {
    name: hub.label.trim(),
    package: pkg,
    settings: { baseURL },
    models: encodeModels(id, pkg, models),
    env: [envName],
  };

  return {
    id,
    envName,
    provider,
    input: {
      id,
      name: provider.name,
      package: provider.package,
      settings: provider.settings,
      models,
      env: provider.env,
    },
  };
}
