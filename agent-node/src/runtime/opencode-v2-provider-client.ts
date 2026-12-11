// #6073 (#6072 PR1) — Node loopback HTTP adapter for OpenCode V2 native Provider APIs.
//
// Talks exclusively to an already-running local loopback OpenCode V2 server
// (`http://127.0.0.1` / `http://[::1]`) authenticated via Basic auth from
// `opencode-v2-catalog-endpoint.ts`. Never spawns servers, never writes disk,
// and never returns or logs raw API keys, OAuth tokens, or Basic credentials.

import { assertLoopbackUrl } from "./opencode-v2-catalog-endpoint";
import { readOpenCodeCatalog, type OpenCodeCatalogScope } from "./opencode-v2-catalog";
import {
  isSafeOpenCodePathSegment,
  projectOpenCodeV2CommandAttempt,
  projectOpenCodeV2Credential,
  projectOpenCodeV2Integration,
  projectOpenCodeV2OAuthAttempt,
  sanitizeOpenCodeV2ProviderText,
  type OpenCodeV2AnswerMap,
  type OpenCodeV2CredentialSummary,
  type OpenCodeV2ProviderCatalogSnapshot,
  type OpenCodeV2ProviderErrorCode,
  type OpenCodeV2ProviderOp,
  type OpenCodeV2ProviderRequest,
  type OpenCodeV2ProviderResponse,
  type OpenCodeV2ProviderResultMap,
} from "../shared/opencode-v2-provider-contract";

export const DEFAULT_OPENCODE_V2_PROVIDER_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_ROWS = 20_000;
const SAFE_MODEL_IDENT_RE = /^[^\s\u0000-\u001F\u007F]{1,512}$/;
const SECRET_ID_RE = /^(sk-|ntok_|utok_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA|AIza|ya29\.|glpat-|eyJ)/i;

function isSafeCatalogModelIdent(value: string): boolean {
  if (!SAFE_MODEL_IDENT_RE.test(value)) return false;
  if (SECRET_ID_RE.test(value)) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//") || value.includes("..")) return false;
  if (value.split("/").some((seg) => seg === "." || seg === "..")) return false;
  return true;
}

export interface OpenCodeV2ProviderTarget {
  url: string;
  authorization: string;
  /** Optional project directory (`x-opencode-directory`). Must be printable ASCII when set. */
  directory?: string;
  /** Optional catalog scope forwarded to `readOpenCodeCatalog` on post-mutation refresh. */
  scope?: OpenCodeCatalogScope;
}

export interface OpenCodeV2ProviderCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional custom catalog refresh hook (defaults to `readOpenCodeCatalog` / `/api/model`). */
  refreshCatalog?: () => Promise<OpenCodeV2ProviderCatalogSnapshot | undefined>;
}

export class OpenCodeV2ProviderError extends Error {
  readonly code: OpenCodeV2ProviderErrorCode;
  readonly httpStatus?: number;

  constructor(
    code: OpenCodeV2ProviderErrorCode,
    message: string,
    opts: { httpStatus?: number; knownSecrets?: readonly (string | undefined | null)[] } = {},
  ) {
    const safeMsg = sanitizeOpenCodeV2ProviderText(message, {
      maxChars: 240,
      knownSecrets: opts.knownSecrets,
    }) || `opencode_v2_provider_${code}`;
    super(safeMsg);
    this.name = "OpenCodeV2ProviderError";
    this.code = code;
    if (opts.httpStatus !== undefined) this.httpStatus = opts.httpStatus;
  }
}

export function toOpenCodeV2ProviderErrorPayload(
  err: unknown,
  knownSecrets?: readonly (string | undefined | null)[],
): { code: OpenCodeV2ProviderErrorCode; message: string; httpStatus?: number } {
  if (err instanceof OpenCodeV2ProviderError) {
    return {
      code: err.code,
      message: sanitizeOpenCodeV2ProviderText(err.message, { maxChars: 240, knownSecrets }) || err.code,
      ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
    };
  }
  return {
    code: "unavailable",
    message: sanitizeOpenCodeV2ProviderText(
      err instanceof Error ? err.message : String(err ?? "unavailable"),
      { maxChars: 240, knownSecrets },
    ) || "unavailable",
  };
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function extractAuthSecrets(authorization: string): string[] {
  const secrets: string[] = [];
  if (authorization) secrets.push(authorization);
  const match = authorization.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (match?.[1]) {
    secrets.push(match[1]);
    try {
      const decoded = Buffer.from(match[1], "base64").toString("utf8");
      if (decoded) secrets.push(decoded);
      const colon = decoded.indexOf(":");
      if (colon >= 0) {
        const pass = decoded.slice(colon + 1);
        if (pass) secrets.push(pass);
      }
    } catch {
      // Ignore malformed base64; header itself is still in secrets list.
    }
  }
  return secrets;
}

function validateTarget(target: OpenCodeV2ProviderTarget): {
  baseUrl: URL;
  authorization: string;
  directory?: string;
  authSecrets: string[];
} {
  if (!target || typeof target.url !== "string" || typeof target.authorization !== "string") {
    throw new OpenCodeV2ProviderError("invalid_target", "invalid opencode provider target");
  }
  const authSecrets = extractAuthSecrets(target.authorization);
  try {
    assertLoopbackUrl(target.url);
  } catch {
    throw new OpenCodeV2ProviderError("invalid_target", "opencode provider target url must be an http loopback origin", {
      knownSecrets: authSecrets,
    });
  }
  if (!target.authorization || /[\r\n]/.test(target.authorization)) {
    throw new OpenCodeV2ProviderError("invalid_target", "opencode provider authorization header is invalid", {
      knownSecrets: authSecrets,
    });
  }
  const directory = target.directory ?? target.scope?.directory;
  if (directory !== undefined) {
    if (typeof directory !== "string" || !directory) {
      throw new OpenCodeV2ProviderError("invalid_target", "opencode provider directory is invalid", {
        knownSecrets: authSecrets,
      });
    }
    if (!/^[\x20-\x7e]*$/.test(directory)) {
      throw new OpenCodeV2ProviderError("directory_not_ascii", "opencode provider directory header requires ASCII", {
        knownSecrets: authSecrets,
      });
    }
  }
  return {
    baseUrl: new URL(target.url),
    authorization: target.authorization,
    ...(directory !== undefined ? { directory } : {}),
    authSecrets,
  };
}

function validateTimeoutMs(timeoutMs: number | undefined): number {
  const value = timeoutMs ?? DEFAULT_OPENCODE_V2_PROVIDER_TIMEOUT_MS;
  if (!Number.isFinite(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new OpenCodeV2ProviderError("invalid_target", "timeoutMs must be between 1 and 60000");
  }
  return value;
}

function requirePathSegment(value: unknown, fieldName: string): string {
  if (!isSafeOpenCodePathSegment(value)) {
    throw new OpenCodeV2ProviderError("invalid_params", `invalid ${fieldName}`);
  }
  return value;
}

function validateOptionalLabel(label: unknown): string | undefined {
  if (label === undefined) return undefined;
  if (typeof label !== "string") {
    throw new OpenCodeV2ProviderError("invalid_params", "label must be a string");
  }
  const trimmed = label.trim();
  if (!trimmed || trimmed.length > 120 || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new OpenCodeV2ProviderError("invalid_params", "label must be a non-empty single-line string (<= 120 chars)");
  }
  return trimmed;
}

function validateOptionalAnswer(answer: unknown): OpenCodeV2AnswerMap | undefined {
  if (answer === undefined) return undefined;
  if (!isPlainRecord(answer)) {
    throw new OpenCodeV2ProviderError("invalid_params", "answer must be a plain object");
  }
  const entries = Object.entries(answer);
  if (entries.length > 64) {
    throw new OpenCodeV2ProviderError("invalid_params", "answer has too many entries");
  }
  const clean: OpenCodeV2AnswerMap = {};
  for (const [k, v] of entries) {
    if (!k || k.length > 128 || /[\u0000-\u001F\u007F]/.test(k)) {
      throw new OpenCodeV2ProviderError("invalid_params", "invalid answer key");
    }
    if (typeof v === "string") {
      if (v.length > 4_096) throw new OpenCodeV2ProviderError("invalid_params", "answer value too long");
      clean[k] = v;
    } else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      clean[k] = v;
    } else {
      throw new OpenCodeV2ProviderError("invalid_params", "answer values must be string, number, or boolean");
    }
  }
  return clean;
}

function extractAnswerSecrets(answer: OpenCodeV2AnswerMap | undefined): string[] {
  if (!answer) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(answer)) {
    if (typeof v === "string" && v.length >= 4 && /(key|secret|token|pass|pwd|auth)/i.test(k)) {
      out.push(v);
    }
  }
  return out;
}

function mapHttpErrorCode(status: number): OpenCodeV2ProviderErrorCode {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "upstream_error";
  return "bad_request";
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  knownSecrets: readonly string[],
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        throw new OpenCodeV2ProviderError("too_large", "opencode provider response exceeded size limit", {
          knownSecrets,
        });
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function extractUpstreamErrorText(rawBody: string, status: number): string {
  if (!rawBody.trim()) return `upstream HTTP ${status}`;
  try {
    const parsed = JSON.parse(rawBody);
    if (isPlainRecord(parsed)) {
      const msg =
        typeof parsed.message === "string"
          ? parsed.message
          : typeof parsed.error === "string"
            ? parsed.error
            : isPlainRecord(parsed.error) && typeof parsed.error.message === "string"
              ? parsed.error.message
              : "";
      if (msg.trim()) return `upstream HTTP ${status}: ${msg.trim()}`;
    }
  } catch {
    // Plain-text error body
  }
  return `upstream HTTP ${status}: ${rawBody.trim()}`;
}

function unwrapEnvelope(
  payload: unknown,
  expectedDirectory: string | undefined,
  knownSecrets: readonly string[],
): unknown {
  if (isPlainRecord(payload) && "data" in payload) {
    if (
      expectedDirectory !== undefined &&
      isPlainRecord(payload.location) &&
      typeof payload.location.directory === "string" &&
      payload.location.directory !== expectedDirectory
    ) {
      throw new OpenCodeV2ProviderError("invalid_response", "opencode provider response directory mismatch", {
        knownSecrets,
      });
    }
    return payload.data;
  }
  return payload;
}

async function requestJson(params: {
  target: ReturnType<typeof validateTarget>;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
  knownSecrets: readonly string[];
}): Promise<unknown> {
  if (params.signal?.aborted) {
    throw new OpenCodeV2ProviderError("aborted", "opencode provider request aborted", {
      knownSecrets: params.knownSecrets,
    });
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  params.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, params.timeoutMs);
  timer.unref?.();

  try {
    const headers: Record<string, string> = {
      authorization: params.target.authorization,
    };
    if (params.target.directory !== undefined) {
      headers["x-opencode-directory"] = params.target.directory;
    }
    if (params.body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const url = new URL(params.path, params.target.baseUrl);
    const response = await fetch(url, {
      method: params.method,
      headers,
      ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
      redirect: "error",
      signal: controller.signal,
    });

    if (!response.ok) {
      let errBody = "";
      try {
        errBody = await readBoundedText(response, MAX_ERROR_BODY_BYTES, params.knownSecrets);
      } catch {
        // Ignore body truncation/read issues on error status.
      }
      throw new OpenCodeV2ProviderError(
        mapHttpErrorCode(response.status),
        extractUpstreamErrorText(errBody, response.status),
        { httpStatus: response.status, knownSecrets: params.knownSecrets },
      );
    }

    if (response.status === 204) return null;
    const text = await readBoundedText(response, MAX_BODY_BYTES, params.knownSecrets);
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new OpenCodeV2ProviderError("invalid_response", "opencode provider returned malformed JSON", {
        knownSecrets: params.knownSecrets,
      });
    }
  } catch (error) {
    if (error instanceof OpenCodeV2ProviderError) throw error;
    if (timedOut) {
      throw new OpenCodeV2ProviderError("timeout", `opencode provider request timed out after ${params.timeoutMs}ms`, {
        knownSecrets: params.knownSecrets,
      });
    }
    if (params.signal?.aborted) {
      throw new OpenCodeV2ProviderError("aborted", "opencode provider request aborted", {
        knownSecrets: params.knownSecrets,
      });
    }
    throw new OpenCodeV2ProviderError(
      "unavailable",
      error instanceof Error ? error.message : String(error ?? "unavailable"),
      { knownSecrets: params.knownSecrets },
    );
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onExternalAbort);
  }
}

async function tryRefreshCatalogAfterMutation(
  rawTarget: OpenCodeV2ProviderTarget,
  validated: ReturnType<typeof validateTarget>,
  opts: OpenCodeV2ProviderCallOptions,
  timeoutMs: number,
  knownSecrets: readonly string[],
): Promise<OpenCodeV2ProviderCatalogSnapshot | undefined> {
  if (opts.signal?.aborted) return undefined;
  if (opts.refreshCatalog) {
    try {
      return await opts.refreshCatalog();
    } catch {
      return undefined;
    }
  }

  const refreshTimeout = Math.min(timeoutMs, 5_000);
  if (validated.directory !== undefined) {
    try {
      const scope: OpenCodeCatalogScope = rawTarget.scope ?? {
        networkId: "local",
        daemonId: "local",
        directory: validated.directory,
      };
      const snapshot = await readOpenCodeCatalog({
        scope,
        url: rawTarget.url,
        authorization: validated.authorization,
        timeoutMs: refreshTimeout,
      });
      return {
        observedAt: snapshot.observedAt,
        providers: snapshot.providers,
        models: snapshot.models,
        defaultModel: snapshot.defaultModel,
      };
    } catch {
      // Cold start or partial `/api/model/default` absence: fall through to lightweight `/api/model` read.
    }
  }

  try {
    const raw = await requestJson({
      target: validated,
      method: "GET",
      path: "/api/model",
      timeoutMs: refreshTimeout,
      signal: opts.signal,
      knownSecrets,
    });
    const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
    if (!Array.isArray(unwrapped) || unwrapped.length > MAX_ROWS) return undefined;
    const models: OpenCodeV2ProviderCatalogSnapshot["models"] = [];
    const seen = new Set<string>();
    for (const row of unwrapped) {
      if (!isPlainRecord(row)) continue;
      const providerId = typeof row.providerID === "string" ? row.providerID : "";
      const id = typeof row.id === "string" ? row.id : "";
      if (!isSafeCatalogModelIdent(providerId) || !isSafeCatalogModelIdent(id)) continue;
      const k = `${providerId}\0${id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      let variants: string[] | undefined;
      if (Array.isArray(row.variants)) {
        variants = row.variants
          .map((v) => (isPlainRecord(v) && typeof v.id === "string" ? v.id : typeof v === "string" ? v : ""))
          .filter((v) => isSafeCatalogModelIdent(v))
          .slice(0, 200);
      }
      models.push({ providerId, id, ...(variants !== undefined ? { variants } : {}) });
    }
    return {
      observedAt: new Date().toISOString(),
      providers: [],
      models,
      defaultModel: null,
    };
  } catch {
    return undefined;
  }
}

/**
 * Execute one strongly-typed OpenCode V2 native Provider operation against a local
 * loopback server with strict URL/path guards, response redaction, and post-mutation
 * catalog refresh.
 */
export async function executeOpenCodeV2ProviderOp<Req extends OpenCodeV2ProviderRequest>(
  target: OpenCodeV2ProviderTarget,
  request: Req,
  opts: OpenCodeV2ProviderCallOptions = {},
): Promise<OpenCodeV2ProviderResponse<Req["op"]>> {
  const validated = validateTarget(target);
  const timeoutMs = validateTimeoutMs(opts.timeoutMs);

  const run = async <Op extends OpenCodeV2ProviderOp>(
    op: Op,
    fn: () => Promise<OpenCodeV2ProviderResultMap[Op]>,
  ): Promise<OpenCodeV2ProviderResponse<Req["op"]>> => {
    const data = await fn();
    return { op, data } as OpenCodeV2ProviderResponse<Req["op"]>;
  };

  switch (request.op) {
    case "list_integrations":
      return run("list_integrations", async () => {
        const knownSecrets = validated.authSecrets;
        const [intRes, provRes, credRes, modelRes] = await Promise.allSettled([
          requestJson({ target: validated, method: "GET", path: "/api/integration", timeoutMs, signal: opts.signal, knownSecrets }),
          requestJson({ target: validated, method: "GET", path: "/api/provider", timeoutMs, signal: opts.signal, knownSecrets }),
          requestJson({ target: validated, method: "GET", path: "/api/credential", timeoutMs, signal: opts.signal, knownSecrets }),
          requestJson({ target: validated, method: "GET", path: "/api/model", timeoutMs, signal: opts.signal, knownSecrets }),
        ]);

        if (intRes.status === "rejected") throw intRes.reason;
        const rawIntegrations = unwrapEnvelope(intRes.value, validated.directory, knownSecrets);
        if (!Array.isArray(rawIntegrations)) {
          throw new OpenCodeV2ProviderError("invalid_response", "integrations payload is not an array", { knownSecrets });
        }
        if (rawIntegrations.length > MAX_ROWS) {
          throw new OpenCodeV2ProviderError("too_large", "integrations list exceeds row limit", { knownSecrets });
        }

        const degraded: Array<"provider" | "credential" | "model"> = [];
        const activationById = new Map<string, "auto" | "enabled" | "disabled">();
        const providerModelCountById = new Map<string, number>();

        if (provRes.status === "fulfilled") {
          try {
            const rawProviders = unwrapEnvelope(provRes.value, validated.directory, knownSecrets);
            if (Array.isArray(rawProviders)) {
              for (const p of rawProviders.slice(0, MAX_ROWS)) {
                if (!isPlainRecord(p) || typeof p.id !== "string") continue;
                if (p.activation === "auto" || p.activation === "enabled" || p.activation === "disabled") {
                  activationById.set(p.id, p.activation);
                }
                if (Array.isArray(p.models)) {
                  providerModelCountById.set(p.id, p.models.length);
                } else if (isPlainRecord(p.models)) {
                  providerModelCountById.set(p.id, Object.keys(p.models).length);
                }
              }
            } else {
              degraded.push("provider");
            }
          } catch {
            degraded.push("provider");
          }
        } else {
          degraded.push("provider");
        }

        const credentials: OpenCodeV2CredentialSummary[] = [];
        if (credRes.status === "fulfilled") {
          try {
            const rawCreds = unwrapEnvelope(credRes.value, validated.directory, knownSecrets);
            if (Array.isArray(rawCreds)) {
              for (const c of rawCreds.slice(0, MAX_ROWS)) {
                const projected = projectOpenCodeV2Credential(c, { knownSecrets });
                if (projected) credentials.push(projected);
              }
            } else {
              degraded.push("credential");
            }
          } catch {
            degraded.push("credential");
          }
        } else {
          degraded.push("credential");
        }

        const modelCountById = new Map<string, number>();
        if (modelRes.status === "fulfilled") {
          try {
            const rawModels = unwrapEnvelope(modelRes.value, validated.directory, knownSecrets);
            if (Array.isArray(rawModels)) {
              for (const m of rawModels.slice(0, MAX_ROWS)) {
                if (!isPlainRecord(m) || typeof m.providerID !== "string") continue;
                modelCountById.set(m.providerID, (modelCountById.get(m.providerID) ?? 0) + 1);
              }
            } else {
              degraded.push("model");
            }
          } catch {
            degraded.push("model");
          }
        } else {
          degraded.push("model");
        }

        const integrations = [];
        for (const item of rawIntegrations) {
          const itemId = isPlainRecord(item) && typeof (item.id ?? item.integrationID ?? item.providerID) === "string"
            ? String(item.id ?? item.integrationID ?? item.providerID).trim()
            : "";
          const modelCount =
            modelCountById.get(itemId) ??
            providerModelCountById.get(itemId);
          const projected = projectOpenCodeV2Integration(item, {
            activation: activationById.get(itemId),
            extraCredentials: credentials,
            modelCount,
            knownSecrets,
          });
          if (projected) integrations.push(projected);
        }

        return {
          integrations,
          ...(degraded.length > 0 ? { degraded } : {}),
        };
      });

    case "get_integration":
      return run("get_integration", async () => {
        const integrationID = requirePathSegment(request.integrationID, "integrationID");
        const knownSecrets = validated.authSecrets;
        const raw = await requestJson({
          target: validated,
          method: "GET",
          path: `/api/integration/${encodeURIComponent(integrationID)}`,
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        const integration = projectOpenCodeV2Integration(unwrapped, { knownSecrets });
        if (!integration) {
          throw new OpenCodeV2ProviderError("invalid_response", "invalid integration payload", { knownSecrets });
        }
        return { integration };
      });

    case "connect_key":
      return run("connect_key", async () => {
        const integrationID = requirePathSegment(request.integrationID, "integrationID");
        if (typeof request.key !== "string" || !request.key.trim() || request.key.length > 8_192 || /[\r\n\u0000]/.test(request.key)) {
          throw new OpenCodeV2ProviderError("invalid_params", "key must be a non-empty single-line string");
        }
        const label = validateOptionalLabel(request.label);
        const answer = validateOptionalAnswer(request.answer);
        const knownSecrets = [
          ...validated.authSecrets,
          request.key,
          request.key.trim(),
          ...extractAnswerSecrets(answer),
        ];

        const raw = await requestJson({
          target: validated,
          method: "POST",
          path: `/api/integration/${encodeURIComponent(integrationID)}/connect/key`,
          body: {
            key: request.key,
            ...(answer !== undefined ? { answer } : {}),
            ...(label !== undefined ? { label } : {}),
          },
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        const credSource = isPlainRecord(unwrapped) && unwrapped.credential ? unwrapped.credential : unwrapped;
        const credential = projectOpenCodeV2Credential(credSource, {
          fallbackIntegrationID: integrationID,
          knownSecrets,
        }) ?? undefined;

        const catalog = await tryRefreshCatalogAfterMutation(target, validated, opts, timeoutMs, knownSecrets);
        return {
          integrationID,
          connected: true as const,
          ...(credential ? { credential } : {}),
          ...(catalog ? { catalog } : {}),
        };
      });

    case "oauth_start":
      return run("oauth_start", async () => {
        const integrationID = requirePathSegment(request.integrationID, "integrationID");
        const label = validateOptionalLabel(request.label);
        const answer = validateOptionalAnswer(request.answer);
        const methodID = request.methodID !== undefined ? requirePathSegment(request.methodID, "methodID") : undefined;
        const method = request.method !== undefined ? requirePathSegment(request.method, "method") : undefined;
        const knownSecrets = [...validated.authSecrets, ...extractAnswerSecrets(answer)];

        const body: Record<string, unknown> = {
          ...(methodID !== undefined ? { methodID } : {}),
          ...(method !== undefined ? { method } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(answer !== undefined ? { answer } : {}),
        };
        const raw = await requestJson({
          target: validated,
          method: "POST",
          path: `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth`,
          ...(Object.keys(body).length > 0 ? { body } : { body: {} }),
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        const attemptSource = isPlainRecord(unwrapped) && isPlainRecord(unwrapped.attempt)
          ? unwrapped.attempt
          : unwrapped;
        const attempt = projectOpenCodeV2OAuthAttempt(attemptSource, { integrationID, knownSecrets });
        if (!attempt) {
          throw new OpenCodeV2ProviderError("invalid_response", "invalid oauth start response", { knownSecrets });
        }
        return { attempt };
      });

    case "oauth_status":
      return run("oauth_status", async () => {
        const integrationID = requirePathSegment(request.integrationID, "integrationID");
        const attemptID = requirePathSegment(request.attemptID, "attemptID");
        const knownSecrets = validated.authSecrets;

        const raw = await requestJson({
          target: validated,
          method: "GET",
          path: `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}`,
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        const attemptSource = isPlainRecord(unwrapped) && isPlainRecord(unwrapped.attempt)
          ? unwrapped.attempt
          : unwrapped;
        const attempt = projectOpenCodeV2OAuthAttempt(attemptSource, {
          integrationID,
          fallbackAttemptID: attemptID,
          knownSecrets,
        });
        if (!attempt) {
          throw new OpenCodeV2ProviderError("invalid_response", "invalid oauth status response", { knownSecrets });
        }
        return { attempt };
      });

    case "oauth_complete":
      return run("oauth_complete", async () => {
        const integrationID = requirePathSegment(request.integrationID, "integrationID");
        const attemptID = requirePathSegment(request.attemptID, "attemptID");
        const label = validateOptionalLabel(request.label);
        const answer = validateOptionalAnswer(request.answer);
        if (request.code !== undefined && (typeof request.code !== "string" || !request.code.trim() || request.code.length > 4_096 || /[\r\n\u0000]/.test(request.code))) {
          throw new OpenCodeV2ProviderError("invalid_params", "code must be a non-empty single-line string");
        }
        if (request.callbackURL !== undefined && (typeof request.callbackURL !== "string" || !request.callbackURL.trim() || request.callbackURL.length > 4_096 || /[\r\n\u0000]/.test(request.callbackURL))) {
          throw new OpenCodeV2ProviderError("invalid_params", "callbackURL must be a non-empty single-line string");
        }
        const knownSecrets = [
          ...validated.authSecrets,
          ...(request.code ? [request.code, request.code.trim()] : []),
          ...(request.callbackURL ? [request.callbackURL, request.callbackURL.trim()] : []),
          ...extractAnswerSecrets(answer),
        ];

        const raw = await requestJson({
          target: validated,
          method: "POST",
          path: `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}/complete`,
          body: {
            ...(request.code !== undefined ? { code: request.code } : {}),
            ...(request.callbackURL !== undefined ? { callbackURL: request.callbackURL } : {}),
            ...(label !== undefined ? { label } : {}),
            ...(answer !== undefined ? { answer } : {}),
          },
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        const isAttemptShape =
          isPlainRecord(unwrapped) &&
          (unwrapped.attemptID !== undefined ||
            unwrapped.attemptId !== undefined ||
            unwrapped.status !== undefined ||
            unwrapped.state !== undefined);
        const attempt = isPlainRecord(unwrapped) && (unwrapped.attempt || isAttemptShape)
          ? projectOpenCodeV2OAuthAttempt(unwrapped.attempt ?? unwrapped, {
              integrationID,
              fallbackAttemptID: attemptID,
              knownSecrets,
            }) ?? undefined
          : undefined;
        const credSource =
          isPlainRecord(unwrapped) && unwrapped.credential
            ? unwrapped.credential
            : !isAttemptShape
              ? unwrapped
              : null;
        const credential =
          attempt?.credential ??
          (credSource
            ? projectOpenCodeV2Credential(credSource, { fallbackIntegrationID: integrationID, knownSecrets }) ?? undefined
            : undefined);
        const rawStatus = attempt?.status?.toLowerCase() ?? "";
        const completed =
          (isPlainRecord(unwrapped) && unwrapped.completed === true) ||
          Boolean(credential) ||
          rawStatus === "completed" ||
          rawStatus === "succeeded" ||
          rawStatus === "connected" ||
          (!rawStatus && (!isPlainRecord(unwrapped) || unwrapped.completed !== false));

        const catalog = completed
          ? await tryRefreshCatalogAfterMutation(target, validated, opts, timeoutMs, knownSecrets)
          : undefined;

        return {
          integrationID,
          attemptID,
          completed,
          ...(attempt ? { attempt } : {}),
          ...(credential ? { credential } : {}),
          ...(catalog ? { catalog } : {}),
        };
      });

    case "oauth_cancel":
      return run("oauth_cancel", async () => {
        const integrationID = requirePathSegment(request.integrationID, "integrationID");
        const attemptID = requirePathSegment(request.attemptID, "attemptID");
        const knownSecrets = validated.authSecrets;

        await requestJson({
          target: validated,
          method: "DELETE",
          path: `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}`,
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        return { integrationID, attemptID, cancelled: true as const };
      });

    case "command_start":
      return run("command_start", async () => {
        const integrationID = requirePathSegment(request.integrationID, "integrationID");
        const label = validateOptionalLabel(request.label);
        const answer = validateOptionalAnswer(request.answer);
        const methodID = request.methodID !== undefined ? requirePathSegment(request.methodID, "methodID") : undefined;
        const method = request.method !== undefined ? requirePathSegment(request.method, "method") : undefined;
        const knownSecrets = [...validated.authSecrets, ...extractAnswerSecrets(answer)];

        const raw = await requestJson({
          target: validated,
          method: "POST",
          path: `/api/integration/${encodeURIComponent(integrationID)}/connect/command`,
          body: {
            ...(methodID !== undefined ? { methodID } : {}),
            ...(method !== undefined ? { method } : {}),
            ...(label !== undefined ? { label } : {}),
            ...(answer !== undefined ? { answer } : {}),
          },
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        const attemptSource = isPlainRecord(unwrapped) && isPlainRecord(unwrapped.attempt)
          ? unwrapped.attempt
          : unwrapped;
        const attempt = projectOpenCodeV2CommandAttempt(attemptSource, { integrationID, knownSecrets });
        if (!attempt) {
          throw new OpenCodeV2ProviderError("invalid_response", "invalid command start response", { knownSecrets });
        }
        return { attempt };
      });

    case "command_status":
      return run("command_status", async () => {
        const integrationID = requirePathSegment(request.integrationID, "integrationID");
        const attemptID = requirePathSegment(request.attemptID, "attemptID");
        const knownSecrets = validated.authSecrets;

        const raw = await requestJson({
          target: validated,
          method: "GET",
          path: `/api/integration/${encodeURIComponent(integrationID)}/connect/command/${encodeURIComponent(attemptID)}`,
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        const attemptSource = isPlainRecord(unwrapped) && isPlainRecord(unwrapped.attempt)
          ? unwrapped.attempt
          : unwrapped;
        const attempt = projectOpenCodeV2CommandAttempt(attemptSource, {
          integrationID,
          fallbackAttemptID: attemptID,
          knownSecrets,
        });
        if (!attempt) {
          throw new OpenCodeV2ProviderError("invalid_response", "invalid command status response", { knownSecrets });
        }
        return { attempt };
      });

    case "command_cancel":
      return run("command_cancel", async () => {
        const integrationID = requirePathSegment(request.integrationID, "integrationID");
        const attemptID = requirePathSegment(request.attemptID, "attemptID");
        const knownSecrets = validated.authSecrets;

        await requestJson({
          target: validated,
          method: "DELETE",
          path: `/api/integration/${encodeURIComponent(integrationID)}/connect/command/${encodeURIComponent(attemptID)}`,
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        return { integrationID, attemptID, cancelled: true as const };
      });

    case "list_credentials":
      return run("list_credentials", async () => {
        const knownSecrets = validated.authSecrets;
        const raw = await requestJson({
          target: validated,
          method: "GET",
          path: "/api/credential",
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        if (!Array.isArray(unwrapped)) {
          throw new OpenCodeV2ProviderError("invalid_response", "credentials payload is not an array", { knownSecrets });
        }
        if (unwrapped.length > MAX_ROWS) {
          throw new OpenCodeV2ProviderError("too_large", "credentials list exceeds row limit", { knownSecrets });
        }
        const credentials: OpenCodeV2CredentialSummary[] = [];
        for (const row of unwrapped) {
          const projected = projectOpenCodeV2Credential(row, { knownSecrets });
          if (projected) credentials.push(projected);
        }
        return { credentials };
      });

    case "rename_credential":
      return run("rename_credential", async () => {
        const credentialID = requirePathSegment(request.credentialID, "credentialID");
        const label = validateOptionalLabel(request.label);
        if (!label) {
          throw new OpenCodeV2ProviderError("invalid_params", "label is required");
        }
        const knownSecrets = validated.authSecrets;

        const raw = await requestJson({
          target: validated,
          method: "PATCH",
          path: `/api/credential/${encodeURIComponent(credentialID)}`,
          body: { label },
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        const credSource = isPlainRecord(unwrapped) && unwrapped.credential ? unwrapped.credential : unwrapped;
        const credential = projectOpenCodeV2Credential(credSource, { knownSecrets });
        if (!credential) {
          throw new OpenCodeV2ProviderError("invalid_response", "invalid rename credential response", { knownSecrets });
        }
        return { credential };
      });

    case "activate_credential":
      return run("activate_credential", async () => {
        const credentialID = requirePathSegment(request.credentialID, "credentialID");
        const knownSecrets = validated.authSecrets;

        const raw = await requestJson({
          target: validated,
          method: "POST",
          path: `/api/credential/${encodeURIComponent(credentialID)}/activate`,
          body: {},
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const unwrapped = unwrapEnvelope(raw, validated.directory, knownSecrets);
        const credSource = isPlainRecord(unwrapped) && unwrapped.credential ? unwrapped.credential : unwrapped;
        const credential = projectOpenCodeV2Credential(credSource, { knownSecrets }) ?? undefined;
        const catalog = await tryRefreshCatalogAfterMutation(target, validated, opts, timeoutMs, knownSecrets);
        return {
          credentialID,
          activated: true as const,
          ...(credential ? { credential } : {}),
          ...(catalog ? { catalog } : {}),
        };
      });

    case "delete_credential":
      return run("delete_credential", async () => {
        const credentialID = requirePathSegment(request.credentialID, "credentialID");
        const knownSecrets = validated.authSecrets;

        await requestJson({
          target: validated,
          method: "DELETE",
          path: `/api/credential/${encodeURIComponent(credentialID)}`,
          timeoutMs,
          signal: opts.signal,
          knownSecrets,
        });
        const catalog = await tryRefreshCatalogAfterMutation(target, validated, opts, timeoutMs, knownSecrets);
        return {
          credentialID,
          deleted: true as const,
          ...(catalog ? { catalog } : {}),
        };
      });

    default:
      throw new OpenCodeV2ProviderError(
        "invalid_params",
        `op ${(request as { op?: string }).op ?? "unknown"} is not a loopback native provider op`,
      );
  }
}

/** Ergonomic bound client wrapper over `executeOpenCodeV2ProviderOp`. */
export function createOpenCodeV2ProviderClient(
  target: OpenCodeV2ProviderTarget,
  defaultOpts: OpenCodeV2ProviderCallOptions = {},
) {
  const merge = (opts?: OpenCodeV2ProviderCallOptions): OpenCodeV2ProviderCallOptions => ({
    ...defaultOpts,
    ...opts,
  });
  return {
    execute: <Req extends OpenCodeV2ProviderRequest>(req: Req, opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, req, merge(opts)),
    listIntegrations: (opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "list_integrations" }, merge(opts)).then((r) => r.data),
    getIntegration: (integrationID: string, opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "get_integration", integrationID }, merge(opts)).then((r) => r.data),
    connectKey: (
      params: { integrationID: string; key: string; answer?: OpenCodeV2AnswerMap; label?: string },
      opts?: OpenCodeV2ProviderCallOptions,
    ) => executeOpenCodeV2ProviderOp(target, { op: "connect_key", ...params }, merge(opts)).then((r) => r.data),
    oauthStart: (
      params: { integrationID: string; methodID?: string; method?: string; label?: string; answer?: OpenCodeV2AnswerMap },
      opts?: OpenCodeV2ProviderCallOptions,
    ) => executeOpenCodeV2ProviderOp(target, { op: "oauth_start", ...params }, merge(opts)).then((r) => r.data),
    oauthStatus: (integrationID: string, attemptID: string, opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "oauth_status", integrationID, attemptID }, merge(opts)).then((r) => r.data),
    oauthComplete: (
      params: {
        integrationID: string;
        attemptID: string;
        code?: string;
        callbackURL?: string;
        label?: string;
        answer?: OpenCodeV2AnswerMap;
      },
      opts?: OpenCodeV2ProviderCallOptions,
    ) => executeOpenCodeV2ProviderOp(target, { op: "oauth_complete", ...params }, merge(opts)).then((r) => r.data),
    oauthCancel: (integrationID: string, attemptID: string, opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "oauth_cancel", integrationID, attemptID }, merge(opts)).then((r) => r.data),
    commandStart: (
      params: { integrationID: string; methodID?: string; method?: string; label?: string; answer?: OpenCodeV2AnswerMap },
      opts?: OpenCodeV2ProviderCallOptions,
    ) => executeOpenCodeV2ProviderOp(target, { op: "command_start", ...params }, merge(opts)).then((r) => r.data),
    commandStatus: (integrationID: string, attemptID: string, opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "command_status", integrationID, attemptID }, merge(opts)).then((r) => r.data),
    commandCancel: (integrationID: string, attemptID: string, opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "command_cancel", integrationID, attemptID }, merge(opts)).then((r) => r.data),
    listCredentials: (opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "list_credentials" }, merge(opts)).then((r) => r.data),
    renameCredential: (credentialID: string, label: string, opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "rename_credential", credentialID, label }, merge(opts)).then((r) => r.data),
    activateCredential: (credentialID: string, opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "activate_credential", credentialID }, merge(opts)).then((r) => r.data),
    deleteCredential: (credentialID: string, opts?: OpenCodeV2ProviderCallOptions) =>
      executeOpenCodeV2ProviderOp(target, { op: "delete_credential", credentialID }, merge(opts)).then((r) => r.data),
  };
}
