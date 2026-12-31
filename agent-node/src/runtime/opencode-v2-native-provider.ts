// Pass OpenCode V2's own `providers` document into the inline config V2
// actually reads (OPENCODE_CONFIG_CONTENT), and copy only the credential
// env vars that document names.
//
// This is not a second provider schema. A planted opencode.json cannot pull
// arbitrary parent environment: each `providers.*.env` name must be either a
// config.json env key (read from `parentEnv`) or present in the strictly
// validated 0600 `<workDir>/.env` (written by custom/Hub provider CRUD), must
// not be reserved, and must not use the ANET_ / COMMHUB_ / OPENCODE_ prefixes.
// A missing value fails closed and the error does not include the value. Safe
// mode and the credential-free probe never call this.

import { isReservedEnvKey } from "../shared/reserved-env";
import {
  applyMiniMaxEfforts,
  readStrictOpenCodeV2Config,
  readStrictOpenCodeV2DotEnv,
} from "./opencode-v2-custom-provider";
import { LEGACY_COMPAT_RESPONSES, OPENCODE_RESPONSES, OPENCODE_V2_NATIVE_PACKAGES } from "./opencode-v2-native-packages";

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BLOCKED_PREFIXES = ["ANET_", "COMMHUB_", "OPENCODE_"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertBaseUrl(value: unknown): void {
  if (typeof value !== "string" || /[\s\u0000]/.test(value)) {
    throw new Error("OpenCode V2 provider settings.baseURL must be a single-line URL");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("OpenCode V2 provider settings.baseURL is not a URL");
  }
  if (url.username || url.password) throw new Error("OpenCode V2 provider settings.baseURL must not contain credentials");
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
  if (url.protocol === "http:" && !loopback) {
    throw new Error("OpenCode V2 provider settings.baseURL must be https, or http on loopback");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("OpenCode V2 provider settings.baseURL scheme is not http(s)");
  }
}

function credentialNames(entry: Record<string, unknown>, providerId: string): string[] {
  if (entry.env === undefined) return [];
  if (!Array.isArray(entry.env) || entry.env.length === 0) {
    throw new Error(`OpenCode V2 provider ${providerId} env must be a non-empty array of variable names`);
  }
  const names: string[] = [];
  for (const name of entry.env) {
    if (typeof name !== "string" || !ENV_NAME.test(name)) {
      throw new Error(`OpenCode V2 provider ${providerId} has an invalid env name`);
    }
    if (isReservedEnvKey(name) || BLOCKED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      throw new Error(`OpenCode V2 provider ${providerId} env ${name} is reserved`);
    }
    names.push(name);
  }
  return names;
}

export interface WireOpenCodeV2NativeProvidersOptions {
  workDir: string;
  parentEnv: NodeJS.ProcessEnv;
  /** Keys present in the node config.json `env` object. */
  configEnvKeys: readonly string[];
  /**
   * When true (exit-75 restart after a secret was revoked), providers whose declared
   * credentials are missing from `parentEnv` are skipped instead of throwing so the
   * node stays online and other healthy providers keep working. Security/config
   * invariants (0600 file, pinned package, baseURL, configEnvKeys allowlist, reserved
   * env names) ALWAYS remain fail-closed.
   */
  allowMissingCredentials?: boolean;
  /**
   * Optional per-key allowlist of revoked/expired credential env names that may be
   * skipped even on a cold boot (e.g. cold `stop && start` after revoking a provider key),
   * while any never-granted missing key still fails closed (`exit 1`).
   */
  allowedMissingCredentialKeys?: ReadonlySet<string>;
}

export interface SkippedOpenCodeV2Provider {
  providerId: string;
  missingEnvKeys: string[];
  modelIds: string[];
}

export interface WireOpenCodeV2NativeProvidersResult {
  wiredProviders: string[];
  skippedProviders: SkippedOpenCodeV2Provider[];
  /** All credential env var names declared across `providers.*.env` (wired or skipped; never values). */
  declaredCredentialEnvNames: string[];
}

function declaredModelIds(raw: Record<string, unknown>): string[] {
  if (!isPlainRecord(raw.models)) return [];
  return Object.keys(raw.models)
    .filter((id) => typeof id === "string" && id.trim().length > 0 && id.length <= 128)
    .sort();
}

/** Format the unavailable model identifiers (`provider/model` or `provider/*`) for reporting. */
export function unavailableModelsForSkippedProviders(
  skipped: readonly SkippedOpenCodeV2Provider[],
  configuredModel?: string,
): string[] {
  if (skipped.length === 0) return [];
  const configuredParts = typeof configuredModel === "string" && configuredModel.includes("/")
    ? [configuredModel.slice(0, configuredModel.indexOf("/")), configuredModel.slice(configuredModel.indexOf("/") + 1)]
    : null;
  const out = new Set<string>();
  for (const entry of skipped) {
    if (entry.modelIds.length > 0) {
      for (const m of entry.modelIds) out.add(`${entry.providerId}/${m}`);
    } else if (configuredParts && configuredParts[0] === entry.providerId && configuredParts[1]) {
      out.add(`${entry.providerId}/${configuredParts[1]}`);
    } else {
      out.add(`${entry.providerId}/*`);
    }
  }
  return [...out].sort();
}

/** Return a plain-language user error when `activeModel` belongs to a skipped provider, else null. */
export function formatSkippedProviderTurnError(
  activeModel: string | undefined,
  skipped: readonly SkippedOpenCodeV2Provider[],
): { providerId: string; userReplyText: string } | null {
  if (!activeModel || skipped.length === 0) return null;
  const slash = activeModel.indexOf("/");
  if (slash <= 0) return null;
  const providerId = activeModel.slice(0, slash);
  const hit = skipped.find((s) => s.providerId === providerId);
  if (!hit) return null;
  return {
    providerId,
    userReplyText: `当前模型（${activeModel}）缺少所需密钥，暂时不可用；请联系管理员重新授权该密钥并重启节点，或切换其他可用模型。`,
  };
}

/** Merge native `providers` into the V2 inline config and copy the named
 * credentials onto the child env. Native MiniMax may need only a model overlay. */
export function wireOpenCodeV2NativeProviders(
  childEnv: NodeJS.ProcessEnv,
  opts: WireOpenCodeV2NativeProvidersOptions,
): WireOpenCodeV2NativeProvidersResult {
  const empty: WireOpenCodeV2NativeProvidersResult = {
    wiredProviders: [],
    skippedProviders: [],
    declaredCredentialEnvNames: [],
  };
  const finish = (result: WireOpenCodeV2NativeProvidersResult, wired: Record<string, unknown>) => {
    const inline = JSON.parse(childEnv.OPENCODE_CONFIG_CONTENT ?? "{}");
    if (!isPlainRecord(inline)) throw new Error("OpenCode V2 inline config is not an object");
    if (result.wiredProviders.length) {
      inline.providers = { ...(isPlainRecord(inline.providers) ? inline.providers : {}), ...wired };
    }
    applyMiniMaxEfforts(inline, result.skippedProviders.map(p => p.providerId));
    if (inline.providers !== undefined || result.skippedProviders.length) {
      childEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(inline);
    }
    return result;
  };
  const text = readStrictOpenCodeV2Config(opts.workDir);
  if (text === undefined) return finish(empty, {});
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("OpenCode V2 provider config is not JSON");
  }
  if (!isPlainRecord(parsed) || parsed.providers === undefined) return finish(empty, {});
  if (!isPlainRecord(parsed.providers)) throw new Error("OpenCode V2 providers must be an object");

  // Strictly read `<workDir>/.env` (0600 / non-symlink / same-owner / non-reserved keys).
  // When absent, returns an empty map; when present and unsafe, fails closed immediately.
  const dotEnv = readStrictOpenCodeV2DotEnv(opts.workDir);
  const allowed = new Set(opts.configEnvKeys);
  const wiredProvidersObj: Record<string, unknown> = {};
  const wiredProviders: string[] = [];
  const skippedProviders: SkippedOpenCodeV2Provider[] = [];
  const declaredCredentialEnvNameSet = new Set<string>();

  for (const [providerId, raw] of Object.entries(parsed.providers)) {
    if (!PROVIDER_ID.test(providerId)) throw new Error("OpenCode V2 provider id is not a native id");
    if (!isPlainRecord(raw)) throw new Error(`OpenCode V2 provider ${providerId} must be an object`);
    if (raw.package !== undefined) {
      if (typeof raw.package !== "string" || !OPENCODE_V2_NATIVE_PACKAGES.includes(raw.package)) {
        throw new Error(
          `OpenCode V2 provider ${providerId} package is not a pinned native package. Catalog providers omit package; custom OpenAI-compatible providers use @opencode/ai/providers/openai-compatible.`,
        );
      }
    }
    if (raw.settings !== undefined) {
      if (!isPlainRecord(raw.settings)) throw new Error(`OpenCode V2 provider ${providerId} settings must be an object`);
      if (raw.settings.baseURL !== undefined) assertBaseUrl(raw.settings.baseURL);
    }
    const envNames = credentialNames(raw, providerId);
    for (const name of envNames) declaredCredentialEnvNameSet.add(name);
    const resolvedCredentials: Array<[string, string]> = [];
    const missingEnvKeys: string[] = [];
    for (const name of envNames) {
      const inConfigEnv = allowed.has(name);
      const inDotEnv = dotEnv.has(name);
      if (!inConfigEnv && !inDotEnv) {
        throw new Error(
          `OpenCode V2 provider ${providerId} references ${name}, which is not a config.json env key or workDir .env key. Refusing to forward it.`,
        );
      }
      // When a key is present in both `<workDir>/.env` and `config.json env`,
      // prefer the latest non-empty value written to `<workDir>/.env` (e.g. rotated
      // via custom/Hub provider CRUD), falling back to `parentEnv[name]` only when
      // explicitly allowlisted in `configEnvKeys`.
      const dotEnvValue = inDotEnv ? dotEnv.get(name) : undefined;
      const value =
        typeof dotEnvValue === "string" && dotEnvValue.length > 0
          ? dotEnvValue
          : inConfigEnv
            ? opts.parentEnv[name]
            : undefined;
      if (typeof value !== "string" || value.length === 0) {
        if (!opts.allowMissingCredentials && !opts.allowedMissingCredentialKeys?.has(name)) {
          throw new Error(
            `OpenCode V2 provider ${providerId} references ${name}, but that variable is not set for this process.`,
          );
        }
        missingEnvKeys.push(name);
      } else {
        resolvedCredentials.push([name, value]);
      }
    }
    if (missingEnvKeys.length > 0) {
      skippedProviders.push({
        providerId,
        missingEnvKeys: [...new Set(missingEnvKeys)].sort(),
        modelIds: declaredModelIds(raw),
      });
      continue;
    }
    for (const [name, value] of resolvedCredentials) {
      childEnv[name] = value;
    }
    // Only translate the legacy adapter at launch. Keep the original
    // document, custom endpoints, model IDs and credential references intact.
    wiredProvidersObj[providerId] = raw.package === LEGACY_COMPAT_RESPONSES
      ? { ...raw, package: OPENCODE_RESPONSES }
      : raw;
    wiredProviders.push(providerId);
  }

  return finish({
    wiredProviders,
    skippedProviders,
    declaredCredentialEnvNames: [...declaredCredentialEnvNameSet].sort(),
  }, wiredProvidersObj);
}
