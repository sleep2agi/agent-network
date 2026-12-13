const MAX_CLIENT_ERROR_CHARS = 500;

function redactClientErrorText(raw: string): string {
  let safe = raw.replace(/[\r\n\t]+/g, " ");
  safe = safe.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+/gi, "Bearer [redacted]");
  safe = safe.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|ntok_[A-Za-z0-9_-]{8,})\b/g, "[redacted]");
  safe = safe.replace(
    /([?&](?:token|access_token|refresh_token|api_key|key|secret|auth)=)[^&\s)'"<>]+/gi,
    "$1[redacted]",
  );
  return safe.replace(/\s{2,}/g, " ").trim();
}

function summarizeCodexErrorInfo(info: unknown): { label?: string; httpStatus?: number } {
  if (typeof info === "string") {
    const trimmed = info.trim();
    if (!trimmed) return {};
    return {
      label: trimmed,
      ...(/^unauthori[sz]ed$/i.test(trimmed) ? { httpStatus: 401 } : {}),
    };
  }
  if (!info || typeof info !== "object" || Array.isArray(info)) return {};
  const obj = info as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return {};

  // Codex Rust serde enum JSON shape: { "httpConnectionFailed": { "httpStatusCode": 401 } }
  let httpStatus: number | undefined;
  const directStatus = obj.httpStatusCode ?? obj.http_status_code ?? obj.status;
  if (typeof directStatus === "number" && Number.isFinite(directStatus)) {
    httpStatus = directStatus;
  }
  const primaryKey = keys[0];
  const nested = obj[primaryKey];
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const nestedObj = nested as Record<string, unknown>;
    const nestedStatus = nestedObj.httpStatusCode ?? nestedObj.http_status_code ?? nestedObj.status;
    if (typeof nestedStatus === "number" && Number.isFinite(nestedStatus)) {
      httpStatus = nestedStatus;
    }
  }
  return { label: primaryKey, httpStatus };
}

function safeJsonCompact(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(value, (_k, v) => {
      if (v && typeof v === "object") {
        if (seen.has(v)) return "[Circular]";
        seen.add(v);
      }
      return v;
    });
    return typeof serialized === "string" ? serialized : "";
  } catch {
    return "";
  }
}

export function isRetryingCodexClientError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { willRetry?: unknown }).willRetry === true;
}

/**
 * Format any `CodexAppServerClient` `"error"` payload (transport `Error`,
 * string, or `codex app-server` JSON-RPC `method: "error"` notification object)
 * into a concise, readable, credential-redacted diagnostic string.
 *
 * Guarantees:
 * - Never returns `"[object Object]"`.
 * - Preserves 401 / unauthorized / refresh-token auth signals so downstream
 *   `classifyModelAuthError()` never misses an auth failure.
 */
export function formatCodexAppServerClientError(err: unknown): string {
  if (err instanceof Error) {
    const parts: string[] = [];
    const msg = err.message.trim() || err.name.trim();
    if (msg) parts.push(msg);
    const code = (err as Error & { code?: unknown }).code;
    if ((typeof code === "string" || typeof code === "number") && !msg.includes(String(code))) {
      parts.push(`code=${code}`);
    }
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message.trim() && !msg.includes(cause.message.trim())) {
      parts.push(`cause=${cause.message.trim()}`);
    }
    return redactClientErrorText(parts.join(" ") || "unknown error").slice(0, MAX_CLIENT_ERROR_CHARS);
  }

  if (typeof err === "string") {
    return redactClientErrorText(err || "unknown error").slice(0, MAX_CLIENT_ERROR_CHARS);
  }

  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const inner = obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : null;

    const rawMessage = typeof inner?.message === "string" && inner.message.trim()
      ? inner.message.trim()
      : typeof obj.message === "string" && obj.message.trim()
        ? obj.message.trim()
        : typeof obj.error === "string" && obj.error.trim()
          ? obj.error.trim()
          : "";

    const rawDetails = typeof inner?.additionalDetails === "string" && inner.additionalDetails.trim()
      ? inner.additionalDetails.trim()
      : typeof obj.additionalDetails === "string" && obj.additionalDetails.trim()
        ? obj.additionalDetails.trim()
        : "";

    const infoSummary = summarizeCodexErrorInfo(inner?.codexErrorInfo ?? obj.codexErrorInfo);
    const explicitStatus = inner?.httpStatusCode ?? inner?.status ?? obj.httpStatusCode ?? obj.status;
    const httpStatus = typeof explicitStatus === "number" && Number.isFinite(explicitStatus)
      ? explicitStatus
      : infoSummary.httpStatus;
    const code = inner?.code ?? obj.code;

    const parts: string[] = [];
    if (rawMessage) parts.push(rawMessage);
    if (rawDetails && !rawMessage.includes(rawDetails)) {
      parts.push(rawDetails);
    }
    if (httpStatus !== undefined) {
      const hasStatus = /\bstatus(?: code)?[:= ]+\d{3}\b/i.test(parts.join(" ")) || parts.join(" ").includes(String(httpStatus));
      if (!hasStatus) {
        parts.push(httpStatus === 401 ? "status=401 Unauthorized" : `status=${httpStatus}`);
      }
    }
    if (infoSummary.label && !parts.join(" ").toLowerCase().includes(infoSummary.label.toLowerCase())) {
      parts.push(`codexErrorInfo=${infoSummary.label}`);
    }
    if ((typeof code === "string" || typeof code === "number") && !parts.join(" ").includes(String(code))) {
      parts.push(`code=${code}`);
    }
    if (typeof obj.willRetry === "boolean") {
      parts.push(`willRetry=${obj.willRetry}`);
    }

    if (parts.length > 0) {
      return redactClientErrorText(parts.join(" | ")).slice(0, MAX_CLIENT_ERROR_CHARS);
    }

    const fallback = safeJsonCompact(obj);
    if (fallback && fallback !== "{}") {
      return redactClientErrorText(fallback).slice(0, MAX_CLIENT_ERROR_CHARS);
    }
    return "unknown client error object";
  }

  return redactClientErrorText(String(err ?? "unknown error")).slice(0, MAX_CLIENT_ERROR_CHARS);
}

/**
 * Extract readable error text from `turn.error` in `turn/completed` or persisted
 * turn records. Preserves exact `error.message` when no extra detail is needed
 * so existing callers/tests stay byte-for-byte compatible.
 */
export function extractCodexTurnErrorText(error: unknown): string | undefined {
  if (!error) return undefined;
  if (typeof error === "string") {
    const trimmed = error.trim();
    return trimmed || undefined;
  }
  if (typeof error !== "object") return undefined;
  const obj = error as Record<string, unknown>;
  const message = typeof obj.message === "string" ? obj.message.trim() : "";
  const details = typeof obj.additionalDetails === "string" ? obj.additionalDetails.trim() : "";
  const infoSummary = summarizeCodexErrorInfo(obj.codexErrorInfo);
  if (message) {
    const extras: string[] = [];
    if (details && !message.includes(details)) extras.push(details);
    if (infoSummary.httpStatus === 401 && !/\b401\b/.test(message) && !/\b401\b/.test(details)) {
      extras.push("status=401 Unauthorized");
    }
    return extras.length > 0 ? `${message} (${extras.join("; ")})` : message;
  }
  const formatted = formatCodexAppServerClientError(obj);
  return formatted && formatted !== "unknown client error object" ? formatted : undefined;
}
