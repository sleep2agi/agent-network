// #6073 (#6072 PR1) — Shared OpenCode V2 native Provider contract & strict redaction projections.
//
// Pure TypeScript (zero Node/Bun/DOM imports) so PR2 (server/src/shared/) and
// PR4 (agent-network-app) can mirror this file byte-identically without drift.
//
// Security invariants:
//   - Whitelist-only projections for Integrations, Credentials, OAuth & Command attempts.
//   - Never echo API keys, OAuth access/refresh tokens, Basic auth headers, passwords, or
//     arbitrary upstream headers/env blobs in any DTO or error summary.
//   - Path parameters (integrationID, attemptID, credentialID) are strictly validated against
//     path traversal, slashes, percent-encoding tricks, control chars, and secret-shaped strings.

export const OPENCODE_V2_PROVIDER_OPS = [
  "list_integrations",
  "get_integration",
  "connect_key",
  "oauth_start",
  "oauth_status",
  "oauth_complete",
  "oauth_cancel",
  "command_start",
  "command_status",
  "command_cancel",
  "list_credentials",
  "rename_credential",
  "activate_credential",
  "delete_credential",
] as const;

export type OpenCodeV2ProviderOp = (typeof OPENCODE_V2_PROVIDER_OPS)[number];

export type OpenCodeV2ProviderErrorCode =
  | "invalid_target"
  | "invalid_params"
  | "directory_not_ascii"
  | "unauthorized"
  | "not_found"
  | "bad_request"
  | "conflict"
  | "rate_limited"
  | "upstream_error"
  | "timeout"
  | "aborted"
  | "unavailable"
  | "invalid_response"
  | "too_large";

export interface OpenCodeV2FormFieldOption {
  value: string;
  label?: string;
}

export interface OpenCodeV2FormField {
  name: string;
  label?: string;
  description?: string;
  placeholder?: string;
  type?: string;
  required?: boolean;
  secret?: boolean;
  defaultValue?: string | number | boolean;
  options?: OpenCodeV2FormFieldOption[];
}

export interface OpenCodeV2FormSpec {
  fields: OpenCodeV2FormField[];
}

export type OpenCodeV2IntegrationMethod =
  | {
      type: "key";
      id?: string;
      label?: string;
      form?: OpenCodeV2FormSpec;
    }
  | {
      type: "oauth";
      id?: string;
      label?: string;
      form?: OpenCodeV2FormSpec;
    }
  | {
      type: "command";
      id?: string;
      label?: string;
      form?: OpenCodeV2FormSpec;
    }
  | {
      type: "env";
      id?: string;
      label?: string;
      names: string[];
    };

export interface OpenCodeV2ConnectionSummary {
  id: string;
  label?: string;
  method?: string;
  methodType?: string;
  methodID?: string;
  active: boolean;
}

export interface OpenCodeV2IntegrationSummary {
  id: string;
  name: string;
  activation?: "auto" | "enabled" | "disabled";
  methods: OpenCodeV2IntegrationMethod[];
  connections: OpenCodeV2ConnectionSummary[];
  modelCount: number;
}

export interface OpenCodeV2CredentialSummary {
  id: string;
  integrationID: string;
  label?: string;
  active: boolean;
  methodType?: string;
  methodID?: string;
  /** Non-sensitive primitive metadata fields from upstream `configuration` (strictly filtered). */
  configuration?: Record<string, string | number | boolean>;
  /** Non-sensitive key names present in upstream `configuration`. */
  configKeys?: string[];
  createdAt?: string | number;
  updatedAt?: string | number;
}

export interface OpenCodeV2OAuthAttempt {
  attemptID: string;
  integrationID: string;
  status: string;
  method?: string;
  methodID?: string;
  mode?: string;
  url?: string;
  userCode?: string;
  instructions?: string;
  expiresAt?: string | number;
  credential?: OpenCodeV2CredentialSummary;
  error?: string;
}

export interface OpenCodeV2CommandAttempt {
  attemptID: string;
  integrationID: string;
  status: string;
  method?: string;
  methodID?: string;
  command?: string;
  url?: string;
  userCode?: string;
  instructions?: string;
  output?: string;
  expiresAt?: string | number;
  credential?: OpenCodeV2CredentialSummary;
  error?: string;
}

export interface OpenCodeV2ProviderCatalogSnapshot {
  observedAt: string;
  providers: Array<{ id: string; activation: "auto" | "enabled" | "disabled" }>;
  models: Array<{ providerId: string; id: string; variants?: string[] }>;
  defaultModel: { providerId: string; id: string } | null;
}

export type OpenCodeV2AnswerMap = Record<string, string | number | boolean>;

export type OpenCodeV2ProviderRequest =
  | { op: "list_integrations" }
  | { op: "get_integration"; integrationID: string }
  | {
      op: "connect_key";
      integrationID: string;
      key: string;
      answer?: OpenCodeV2AnswerMap;
      label?: string;
    }
  | {
      op: "oauth_start";
      integrationID: string;
      methodID?: string;
      method?: string;
      label?: string;
      answer?: OpenCodeV2AnswerMap;
    }
  | { op: "oauth_status"; integrationID: string; attemptID: string }
  | {
      op: "oauth_complete";
      integrationID: string;
      attemptID: string;
      code?: string;
      callbackURL?: string;
      label?: string;
      answer?: OpenCodeV2AnswerMap;
    }
  | { op: "oauth_cancel"; integrationID: string; attemptID: string }
  | {
      op: "command_start";
      integrationID: string;
      methodID?: string;
      method?: string;
      label?: string;
      answer?: OpenCodeV2AnswerMap;
    }
  | { op: "command_status"; integrationID: string; attemptID: string }
  | { op: "command_cancel"; integrationID: string; attemptID: string }
  | { op: "list_credentials" }
  | { op: "rename_credential"; credentialID: string; label: string }
  | { op: "activate_credential"; credentialID: string }
  | { op: "delete_credential"; credentialID: string };

export interface OpenCodeV2ProviderResultMap {
  list_integrations: {
    integrations: OpenCodeV2IntegrationSummary[];
    degraded?: Array<"provider" | "credential" | "model">;
  };
  get_integration: {
    integration: OpenCodeV2IntegrationSummary;
  };
  connect_key: {
    integrationID: string;
    connected: true;
    credential?: OpenCodeV2CredentialSummary;
    catalog?: OpenCodeV2ProviderCatalogSnapshot;
  };
  oauth_start: {
    attempt: OpenCodeV2OAuthAttempt;
  };
  oauth_status: {
    attempt: OpenCodeV2OAuthAttempt;
  };
  oauth_complete: {
    integrationID: string;
    attemptID: string;
    completed: boolean;
    attempt?: OpenCodeV2OAuthAttempt;
    credential?: OpenCodeV2CredentialSummary;
    catalog?: OpenCodeV2ProviderCatalogSnapshot;
  };
  oauth_cancel: {
    integrationID: string;
    attemptID: string;
    cancelled: true;
  };
  command_start: {
    attempt: OpenCodeV2CommandAttempt;
  };
  command_status: {
    attempt: OpenCodeV2CommandAttempt;
  };
  command_cancel: {
    integrationID: string;
    attemptID: string;
    cancelled: true;
  };
  list_credentials: {
    credentials: OpenCodeV2CredentialSummary[];
  };
  rename_credential: {
    credential: OpenCodeV2CredentialSummary;
  };
  activate_credential: {
    credentialID: string;
    activated: true;
    credential?: OpenCodeV2CredentialSummary;
    catalog?: OpenCodeV2ProviderCatalogSnapshot;
  };
  delete_credential: {
    credentialID: string;
    deleted: true;
    catalog?: OpenCodeV2ProviderCatalogSnapshot;
  };
}

export type OpenCodeV2ProviderResponse<Op extends OpenCodeV2ProviderOp = OpenCodeV2ProviderOp> = {
  op: Op;
  data: OpenCodeV2ProviderResultMap[Op];
};

const SECRET_PREFIX_RE = /(sk-|ntok_|utok_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA[0-9A-Z]{8,}|AIza[0-9A-Za-z_-]{12,}|ya29\.|glpat-)[A-Za-z0-9._~+/-]{4,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{6,}=*/gi;
const KV_SECRET_RE = /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|authorization|password|passwd|secret|token|key)\s*([:=])\s*["']?([^\s"',;}{]+)["']?/gi;
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"']+@/gi;
const URL_SECRET_QUERY_RE = /([?&](?:access_token|refresh_token|id_token|api_key|apikey|key|secret|password|passwd|client_secret|sig|signature)=)[^&\s"'<>]+/gi;

const SENSITIVE_CONFIG_KEY_RE = /(key|secret|token|pass|pwd|auth|cred|cookie|bearer|private|cert|signature|sig|hash)/i;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SECRET_SHAPED_ID_RE = /^(sk-|ntok_|utok_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA|AIza|ya29\.|glpat-|eyJ)/i;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** Validate a single URL path segment (integrationID / attemptID / credentialID). */
export function isSafeOpenCodePathSegment(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!SAFE_PATH_SEGMENT_RE.test(value)) return false;
  if (value === "." || value === ".." || value.includes("..")) return false;
  if (SECRET_SHAPED_ID_RE.test(value)) return false;
  return true;
}

/**
 * Redact known secrets + common credential shapes BEFORE truncating.
 * Single-line output, bounded to `maxChars` Unicode code points.
 */
export function sanitizeOpenCodeV2ProviderText(
  raw: unknown,
  opts: { maxChars?: number; knownSecrets?: readonly (string | undefined | null)[] } = {},
): string {
  const maxChars = opts.maxChars ?? 240;
  let text = typeof raw === "string" ? raw : String(raw ?? "");

  if (opts.knownSecrets?.length) {
    for (const secret of opts.knownSecrets) {
      if (typeof secret === "string" && secret.length >= 4 && text.includes(secret)) {
        text = text.split(secret).join("[REDACTED]");
      }
    }
  }

  text = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(AUTH_HEADER_RE, "$1 [REDACTED]")
    .replace(JWT_RE, "[REDACTED]")
    .replace(SECRET_PREFIX_RE, "[REDACTED]")
    .replace(KV_SECRET_RE, "$1$2[REDACTED]")
    .replace(URL_CRED_RE, "$1[REDACTED]@")
    .replace(URL_SECRET_QUERY_RE, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  let cut = Math.max(1, maxChars - 1);
  // Never bisect a `[REDACTED]` marker at the truncation boundary.
  const marker = "[REDACTED]";
  for (let i = text.indexOf(marker); i >= 0; i = text.indexOf(marker, i + 1)) {
    const startCp = Array.from(text.slice(0, i)).length;
    const endCp = startCp + marker.length;
    if (startCp < cut && cut < endCp) {
      cut = startCp;
      break;
    }
  }
  return `${chars.slice(0, Math.max(1, cut)).join("")}…`;
}

function sanitizeSafeUrl(
  raw: unknown,
  knownSecrets?: readonly (string | undefined | null)[],
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_048 || /[\s\u0000-\u001F\u007F]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  // Strip any secret-bearing query params (never strip standard OAuth authorize params like client_id/state/redirect_uri).
  for (const [k] of [...parsed.searchParams.entries()]) {
    if (/^(access_token|refresh_token|id_token|api_key|apikey|client_secret|password|passwd|secret|token)$/i.test(k)) {
      parsed.searchParams.delete(k);
    }
  }
  if (parsed.hash && /(access_token|refresh_token|id_token|token|secret|key)/i.test(parsed.hash)) {
    parsed.hash = "";
  }
  const out = parsed.toString();
  if (knownSecrets?.length) {
    for (const s of knownSecrets) {
      if (typeof s === "string" && s.length >= 4 && out.includes(s)) {
        return undefined;
      }
    }
  }
  return out;
}

function projectSafeString(
  raw: unknown,
  maxChars: number,
  knownSecrets?: readonly (string | undefined | null)[],
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = sanitizeOpenCodeV2ProviderText(raw, { maxChars, knownSecrets });
  return clean || undefined;
}

function projectTimestamp(raw: unknown): string | number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed && trimmed.length <= 64 && !/[\r\n\u0000-\u001F\u007F]/.test(trimmed)) return trimmed;
  }
  return undefined;
}

export function projectOpenCodeV2FormSpec(
  rawForm: unknown,
  rawFieldsFallback?: unknown,
  knownSecrets?: readonly (string | undefined | null)[],
): OpenCodeV2FormSpec | undefined {
  const sourceFields =
    isPlainRecord(rawForm) && Array.isArray(rawForm.fields)
      ? rawForm.fields
      : Array.isArray(rawForm)
        ? rawForm
        : Array.isArray(rawFieldsFallback)
          ? rawFieldsFallback
          : null;
  if (!sourceFields) return undefined;

  const fields: OpenCodeV2FormField[] = [];
  for (const entry of sourceFields.slice(0, 64)) {
    if (!isPlainRecord(entry)) continue;
    const rawName = entry.name ?? entry.id ?? entry.key;
    if (typeof rawName !== "string" || !rawName.trim() || rawName.length > 128) continue;
    const name = sanitizeOpenCodeV2ProviderText(rawName, { maxChars: 128, knownSecrets });
    if (!name) continue;
    const isSecretField =
      entry.secret === true ||
      entry.sensitive === true ||
      entry.type === "password" ||
      SENSITIVE_CONFIG_KEY_RE.test(name);
    const field: OpenCodeV2FormField = { name };
    const label = projectSafeString(entry.label ?? entry.title, 120, knownSecrets);
    if (label) field.label = label;
    const description = projectSafeString(entry.description ?? entry.help, 240, knownSecrets);
    if (description) field.description = description;
    const placeholder = projectSafeString(entry.placeholder, 120, knownSecrets);
    if (placeholder) field.placeholder = placeholder;
    const type = projectSafeString(entry.type, 40, knownSecrets);
    if (type) field.type = type;
    if (typeof entry.required === "boolean") field.required = entry.required;
    if (isSecretField) field.secret = true;
    const rawDefault = entry.default ?? entry.defaultValue;
    if (!isSecretField) {
      if (typeof rawDefault === "boolean" || (typeof rawDefault === "number" && Number.isFinite(rawDefault))) {
        field.defaultValue = rawDefault;
      } else if (typeof rawDefault === "string") {
        const safeDefault = projectSafeString(rawDefault, 160, knownSecrets);
        if (safeDefault && !safeDefault.includes("[REDACTED]")) field.defaultValue = safeDefault;
      }
    }
    if (Array.isArray(entry.options)) {
      const opts: OpenCodeV2FormFieldOption[] = [];
      for (const opt of entry.options.slice(0, 100)) {
        if (typeof opt === "string") {
          const v = projectSafeString(opt, 120, knownSecrets);
          if (v) opts.push({ value: v });
        } else if (isPlainRecord(opt)) {
          const v = projectSafeString(opt.value ?? opt.id, 120, knownSecrets);
          if (!v) continue;
          const lbl = projectSafeString(opt.label ?? opt.name, 120, knownSecrets);
          opts.push(lbl ? { value: v, label: lbl } : { value: v });
        }
      }
      if (opts.length > 0) field.options = opts;
    }
    fields.push(field);
  }
  return { fields };
}

export function projectOpenCodeV2Method(
  raw: unknown,
  knownSecrets?: readonly (string | undefined | null)[],
): OpenCodeV2IntegrationMethod | null {
  if (!isPlainRecord(raw)) return null;
  const rawType = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
  const id = projectSafeString(raw.id, 128, knownSecrets);
  const label = projectSafeString(raw.label ?? raw.name, 120, knownSecrets);

  if (rawType === "key" || rawType === "api" || rawType === "apikey") {
    const form = projectOpenCodeV2FormSpec(raw.form, raw.fields, knownSecrets);
    return {
      type: "key",
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      ...(form ? { form } : {}),
    };
  }
  if (rawType === "oauth") {
    const form = projectOpenCodeV2FormSpec(raw.form, raw.fields, knownSecrets);
    return {
      type: "oauth",
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      ...(form ? { form } : {}),
    };
  }
  if (rawType === "command") {
    const form = projectOpenCodeV2FormSpec(raw.form, raw.fields, knownSecrets);
    return {
      type: "command",
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      ...(form ? { form } : {}),
    };
  }
  if (rawType === "env") {
    const rawNames = Array.isArray(raw.names) ? raw.names : Array.isArray(raw.env) ? raw.env : [];
    const names: string[] = [];
    for (const n of rawNames.slice(0, 32)) {
      if (typeof n === "string" && SAFE_ENV_NAME_RE.test(n.trim())) {
        names.push(n.trim());
      }
    }
    return {
      type: "env",
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      names,
    };
  }
  return null;
}

function projectSafeConfiguration(
  raw: unknown,
  knownSecrets?: readonly (string | undefined | null)[],
): { configuration?: Record<string, string | number | boolean>; configKeys?: string[] } {
  if (!isPlainRecord(raw)) return {};
  const configuration: Record<string, string | number | boolean> = {};
  const configKeys: string[] = [];
  for (const [k, v] of Object.entries(raw).slice(0, 64)) {
    if (!k || k.length > 64 || /[\s\u0000-\u001F\u007F]/.test(k)) continue;
    if (SENSITIVE_CONFIG_KEY_RE.test(k)) continue;
    configKeys.push(k);
    if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      configuration[k] = v;
    } else if (typeof v === "string") {
      const cleaned = sanitizeOpenCodeV2ProviderText(v, { maxChars: 160, knownSecrets });
      if (cleaned && !cleaned.includes("[REDACTED]")) {
        configuration[k] = cleaned;
      }
    }
  }
  return {
    ...(Object.keys(configuration).length > 0 ? { configuration } : {}),
    ...(configKeys.length > 0 ? { configKeys } : {}),
  };
}

/** Strict whitelist projection for a single credential record — never exposes secrets. */
export function projectOpenCodeV2Credential(
  raw: unknown,
  opts: {
    fallbackIntegrationID?: string;
    knownSecrets?: readonly (string | undefined | null)[];
  } = {},
): OpenCodeV2CredentialSummary | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = raw.id ?? raw.credentialID ?? raw.credentialId;
  if (typeof rawId !== "string" || !rawId.trim() || rawId.length > 160 || SECRET_SHAPED_ID_RE.test(rawId.trim())) {
    return null;
  }
  const id = sanitizeOpenCodeV2ProviderText(rawId, { maxChars: 160, knownSecrets: opts.knownSecrets });
  if (!id || id.includes("[REDACTED]")) return null;

  const rawIntegrationID = raw.integrationID ?? raw.integrationId ?? raw.providerID ?? raw.providerId ?? opts.fallbackIntegrationID;
  const integrationID =
    typeof rawIntegrationID === "string" && rawIntegrationID.trim()
      ? sanitizeOpenCodeV2ProviderText(rawIntegrationID, { maxChars: 128, knownSecrets: opts.knownSecrets })
      : "";
  if (!integrationID || integrationID.includes("[REDACTED]")) return null;

  const label = projectSafeString(raw.label ?? raw.name, 120, opts.knownSecrets);
  const methodObj = isPlainRecord(raw.method) ? raw.method : null;
  const methodType = projectSafeString(
    raw.methodType ?? raw.method_type ?? methodObj?.type ?? (typeof raw.method === "string" ? raw.method : undefined) ?? raw.type,
    40,
    opts.knownSecrets,
  );
  const methodID = projectSafeString(
    raw.methodID ?? raw.methodId ?? raw.method_id ?? methodObj?.id,
    128,
    opts.knownSecrets,
  );
  const active = raw.active === true || raw.isActive === true;
  const { configuration, configKeys } = projectSafeConfiguration(raw.configuration ?? raw.config, opts.knownSecrets);
  const createdAt = projectTimestamp(raw.createdAt ?? raw.created_at);
  const updatedAt = projectTimestamp(raw.updatedAt ?? raw.updated_at);

  return {
    id,
    integrationID,
    ...(label ? { label } : {}),
    active,
    ...(methodType ? { methodType } : {}),
    ...(methodID ? { methodID } : {}),
    ...(configuration ? { configuration } : {}),
    ...(configKeys ? { configKeys } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function projectOpenCodeV2Connection(
  raw: unknown,
  knownSecrets?: readonly (string | undefined | null)[],
): OpenCodeV2ConnectionSummary | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = raw.id ?? raw.credentialID ?? raw.credentialId;
  if (typeof rawId !== "string" || !rawId.trim() || rawId.length > 160 || SECRET_SHAPED_ID_RE.test(rawId.trim())) {
    return null;
  }
  const id = sanitizeOpenCodeV2ProviderText(rawId, { maxChars: 160, knownSecrets });
  if (!id || id.includes("[REDACTED]")) return null;
  const label = projectSafeString(raw.label ?? raw.name, 120, knownSecrets);
  const methodObj = isPlainRecord(raw.method) ? raw.method : null;
  const methodType = projectSafeString(raw.methodType ?? raw.method_type ?? methodObj?.type ?? raw.type, 40, knownSecrets);
  const methodID = projectSafeString(raw.methodID ?? raw.methodId ?? raw.method_id ?? methodObj?.id, 128, knownSecrets);
  const method = projectSafeString(
    typeof raw.method === "string" ? raw.method : methodType ?? methodID,
    64,
    knownSecrets,
  );
  const active = raw.active === true || raw.isActive === true;
  return {
    id,
    ...(label ? { label } : {}),
    ...(method ? { method } : {}),
    ...(methodType ? { methodType } : {}),
    ...(methodID ? { methodID } : {}),
    active,
  };
}

export function projectOpenCodeV2Integration(
  raw: unknown,
  opts: {
    activation?: "auto" | "enabled" | "disabled";
    extraCredentials?: readonly OpenCodeV2CredentialSummary[];
    modelCount?: number;
    knownSecrets?: readonly (string | undefined | null)[];
  } = {},
): OpenCodeV2IntegrationSummary | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = raw.id ?? raw.integrationID ?? raw.providerID;
  if (typeof rawId !== "string" || !rawId.trim() || rawId.length > 128 || SECRET_SHAPED_ID_RE.test(rawId.trim())) {
    return null;
  }
  const id = sanitizeOpenCodeV2ProviderText(rawId, { maxChars: 128, knownSecrets: opts.knownSecrets });
  if (!id || id.includes("[REDACTED]")) return null;
  const name = projectSafeString(raw.name ?? raw.title, 120, opts.knownSecrets) ?? id;

  const methods: OpenCodeV2IntegrationMethod[] = [];
  if (Array.isArray(raw.methods)) {
    for (const m of raw.methods.slice(0, 32)) {
      const projected = projectOpenCodeV2Method(m, opts.knownSecrets);
      if (projected) methods.push(projected);
    }
  }

  const connById = new Map<string, OpenCodeV2ConnectionSummary>();
  if (Array.isArray(raw.connections)) {
    for (const c of raw.connections.slice(0, 64)) {
      const projected = projectOpenCodeV2Connection(c, opts.knownSecrets);
      if (projected) connById.set(projected.id, projected);
    }
  }
  if (opts.extraCredentials?.length) {
    for (const cred of opts.extraCredentials) {
      if (cred.integrationID !== id) continue;
      const existing = connById.get(cred.id);
      connById.set(cred.id, {
        id: cred.id,
        ...(cred.label ?? existing?.label ? { label: cred.label ?? existing?.label } : {}),
        ...(existing?.method ?? cred.methodType ?? cred.methodID
          ? { method: existing?.method ?? cred.methodType ?? cred.methodID }
          : {}),
        ...(cred.methodType ?? existing?.methodType ? { methodType: cred.methodType ?? existing?.methodType } : {}),
        ...(cred.methodID ?? existing?.methodID ? { methodID: cred.methodID ?? existing?.methodID } : {}),
        active: cred.active || Boolean(existing?.active),
      });
    }
  }

  const rawActivation = raw.activation;
  const activation =
    opts.activation ??
    (rawActivation === "auto" || rawActivation === "enabled" || rawActivation === "disabled"
      ? rawActivation
      : undefined);

  const rawModelCount =
    opts.modelCount !== undefined
      ? opts.modelCount
      : typeof raw.modelCount === "number" && Number.isFinite(raw.modelCount) && raw.modelCount >= 0
        ? Math.floor(raw.modelCount)
        : Array.isArray(raw.models)
          ? raw.models.length
          : isPlainRecord(raw.models)
            ? Object.keys(raw.models).length
            : 0;

  return {
    id,
    name,
    ...(activation ? { activation } : {}),
    methods,
    connections: [...connById.values()],
    modelCount: rawModelCount,
  };
}

export function projectOpenCodeV2OAuthAttempt(
  raw: unknown,
  opts: {
    integrationID: string;
    fallbackAttemptID?: string;
    knownSecrets?: readonly (string | undefined | null)[];
  },
): OpenCodeV2OAuthAttempt | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = raw.attemptID ?? raw.attemptId ?? raw.id ?? opts.fallbackAttemptID;
  const attemptID = projectSafeString(rawId, 160, opts.knownSecrets);
  if (!attemptID || attemptID.includes("[REDACTED]")) return null;
  const status = projectSafeString(raw.status ?? raw.state, 64, opts.knownSecrets) ?? "pending";
  const method = projectSafeString(raw.method, 64, opts.knownSecrets);
  const methodID = projectSafeString(raw.methodID ?? raw.methodId, 128, opts.knownSecrets);
  const mode = projectSafeString(raw.mode ?? raw.flow, 40, opts.knownSecrets);
  const url = sanitizeSafeUrl(
    raw.url ?? raw.authorizeURL ?? raw.authorizeUrl ?? raw.verificationURL ?? raw.verificationUrl ?? raw.verificationUri,
    opts.knownSecrets,
  );
  const userCode = projectSafeString(raw.userCode ?? raw.user_code, 64, opts.knownSecrets);
  const instructions = projectSafeString(raw.instructions ?? raw.message, 320, opts.knownSecrets);
  const expiresAt = projectTimestamp(raw.expiresAt ?? raw.expires_at);
  const credential = raw.credential
    ? projectOpenCodeV2Credential(raw.credential, {
        fallbackIntegrationID: opts.integrationID,
        knownSecrets: opts.knownSecrets,
      }) ?? undefined
    : undefined;
  const rawErr = isPlainRecord(raw.error) ? raw.error.message ?? raw.error.error : raw.error;
  const error = projectSafeString(rawErr, 240, opts.knownSecrets);

  return {
    attemptID,
    integrationID: opts.integrationID,
    status,
    ...(method ? { method } : {}),
    ...(methodID ? { methodID } : {}),
    ...(mode ? { mode } : {}),
    ...(url ? { url } : {}),
    ...(userCode ? { userCode } : {}),
    ...(instructions ? { instructions } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(credential ? { credential } : {}),
    ...(error ? { error } : {}),
  };
}

export function projectOpenCodeV2CommandAttempt(
  raw: unknown,
  opts: {
    integrationID: string;
    fallbackAttemptID?: string;
    knownSecrets?: readonly (string | undefined | null)[];
  },
): OpenCodeV2CommandAttempt | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = raw.attemptID ?? raw.attemptId ?? raw.id ?? opts.fallbackAttemptID;
  const attemptID = projectSafeString(rawId, 160, opts.knownSecrets);
  if (!attemptID || attemptID.includes("[REDACTED]")) return null;
  const status = projectSafeString(raw.status ?? raw.state, 64, opts.knownSecrets) ?? "pending";
  const method = projectSafeString(raw.method, 64, opts.knownSecrets);
  const methodID = projectSafeString(raw.methodID ?? raw.methodId, 128, opts.knownSecrets);
  const command = projectSafeString(raw.command, 200, opts.knownSecrets);
  const url = sanitizeSafeUrl(
    raw.url ?? raw.verificationURL ?? raw.verificationUrl ?? raw.verificationUri,
    opts.knownSecrets,
  );
  const userCode = projectSafeString(raw.userCode ?? raw.user_code, 64, opts.knownSecrets);
  const instructions = projectSafeString(raw.instructions ?? raw.message, 320, opts.knownSecrets);
  const output = projectSafeString(raw.output ?? raw.stdout, 500, opts.knownSecrets);
  const expiresAt = projectTimestamp(raw.expiresAt ?? raw.expires_at);
  const credential = raw.credential
    ? projectOpenCodeV2Credential(raw.credential, {
        fallbackIntegrationID: opts.integrationID,
        knownSecrets: opts.knownSecrets,
      }) ?? undefined
    : undefined;
  const rawErr = isPlainRecord(raw.error) ? raw.error.message ?? raw.error.error : raw.error;
  const error = projectSafeString(rawErr, 240, opts.knownSecrets);

  return {
    attemptID,
    integrationID: opts.integrationID,
    status,
    ...(method ? { method } : {}),
    ...(methodID ? { methodID } : {}),
    ...(command ? { command } : {}),
    ...(url ? { url } : {}),
    ...(userCode ? { userCode } : {}),
    ...(instructions ? { instructions } : {}),
    ...(output ? { output } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(credential ? { credential } : {}),
    ...(error ? { error } : {}),
  };
}
