// #6188 PR 1 — Multi-encoding zero-plaintext scrubber for deploy broker output,
// logs, and structured error payloads.
//
// Defense-in-depth layers applied BEFORE any byte leaves the deploy broker
// (back to model context, MCP tool results, node logs, or error receipts):
//   1. Exact-value multi-encoding expansion of every leased secret value:
//      raw string, URL-encoded (upper + lower hex), standard Base64, unpadded
//      Base64, Base64URL, JSON-escaped string, and hex-encoded (lower + upper).
//   2. `createCredentialRedactor` (direct token shapes + KEY=value / JSON pairs).
//   3. `maskSecretsInText` (outbound vendor credential literals).
//   4. Sensitive HTTP header line redaction (Authorization, Proxy-Authorization,
//      Cookie, Set-Cookie, X-Vercel-Token, X-Api-Key).
//   5. Tail truncation ONLY AFTER full-buffer scrubbing so a secret straddling
//      the truncation boundary can never leak a partial fragment.

import { CREDENTIAL_REDACTION, createCredentialRedactor } from "../credential-redaction";
import { maskSecretsInText } from "../outbound-secret-mask";

export const DEFAULT_MAX_DEPLOY_OUTPUT_TAIL_BYTES = 8_192;
const MIN_EXACT_SECRET_LEN = 4;

const SENSITIVE_HEADER_RE =
  /^([ \t]*(?:proxy-)?authorization|[ \t]*(?:set-)?cookie|[ \t]*x-vercel-token|[ \t]*x-api-key|[ \t]*x-auth-token)([ \t]*:[ \t]*)([^\r\n]*)$/gim;

const BEARER_INLINE_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi;

const DEPLOYMENT_URL_RE = /\bhttps:\/\/[a-z0-9][a-z0-9.-]*\.vercel\.app(?:\/[^\s"'<>)\]]*)?/gi;

export interface DeployBrokerScrubOptions {
  /** Exact leased secret values for this invocation (never logged or persisted). */
  leasedSecretValues?: Iterable<string | null | undefined>;
  /** Maximum UTF-8 byte length of the returned tail after scrubbing. */
  maxTailBytes?: number;
  /** Replacement placeholder (defaults to CREDENTIAL_REDACTION). */
  placeholder?: string;
}

export interface DeployBrokerScrubResult {
  text: string;
  redactionCount: number;
  truncated: boolean;
}

export interface SanitizedDeploySummary {
  ok: boolean;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  deployment_url: string | null;
  duration_ms: number;
  sanitized_output_tail: string;
  redaction_count: number;
  truncated: boolean;
}

/**
 * Expand exact secret values into common alternate encodings a buggy or hostile
 * subprocess might emit (raw, URL-encoded, Base64, unpadded Base64, Base64URL,
 * JSON-escaped, hex). Sorted longest-first so shorter slices never leave tails.
 */
export function expandLeasedSecretVariants(
  values: Iterable<string | null | undefined>,
): string[] {
  const variants = new Set<string>();
  const add = (candidate: string) => {
    if (candidate.length >= MIN_EXACT_SECRET_LEN) variants.add(candidate);
  };

  for (const raw of values) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    const candidates = raw.trim() && raw.trim() !== raw ? [raw, raw.trim()] : [raw];
    for (const value of candidates) {
      if (value.length < MIN_EXACT_SECRET_LEN) continue;
      add(value);

      const urlEncoded = encodeURIComponent(value);
      add(urlEncoded);
      add(urlEncoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));

      const bytes = Buffer.from(value, "utf8");
      const b64 = bytes.toString("base64");
      add(b64);
      add(b64.replace(/=+$/, ""));
      add(bytes.toString("base64url"));

      const jsonEscaped = JSON.stringify(value).slice(1, -1);
      add(jsonEscaped);

      const hexLower = bytes.toString("hex");
      add(hexLower);
      add(hexLower.toUpperCase());
    }
  }

  return [...variants].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

function truncateUtf8Tail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  // Slice last `maxBytes` bytes and step past any UTF-8 continuation bytes (10xxxxxx)
  // so we never return a broken leading code point.
  let start = buf.length - Math.trunc(maxBytes);
  while (start < buf.length && (buf[start]! & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return { text: buf.subarray(start).toString("utf8"), truncated: true };
}

export function scrubDeployBrokerText(
  input: unknown,
  opts: DeployBrokerScrubOptions = {},
): DeployBrokerScrubResult {
  if (typeof input !== "string" || input.length === 0) {
    return { text: "", redactionCount: 0, truncated: false };
  }
  const placeholder = opts.placeholder || CREDENTIAL_REDACTION;
  const knownValues = expandLeasedSecretVariants(opts.leasedSecretValues ?? []);
  const redactor = createCredentialRedactor({ knownValues, placeholder });

  // Layer 1: exact multi-encoding values + direct patterns + key/value assignments
  const pass1 = redactor.redactText(input);
  let text = pass1.text;
  let redactionCount = pass1.redactions;

  // Layer 2: outbound vendor credential literals
  const pass2 = maskSecretsInText(text);
  if (pass2.hits.length > 0) {
    text = pass2.masked;
    redactionCount += pass2.hits.length;
  }

  // Layer 3: sensitive HTTP header lines & inline Bearer/Basic values
  SENSITIVE_HEADER_RE.lastIndex = 0;
  text = text.replace(SENSITIVE_HEADER_RE, (full, headerName: string, sep: string, val: string) => {
    if (!val.trim() || val.trim() === placeholder) return full;
    redactionCount += 1;
    return `${headerName}${sep}${placeholder}`;
  });

  BEARER_INLINE_RE.lastIndex = 0;
  text = text.replace(BEARER_INLINE_RE, (full, scheme: string, token: string) => {
    if (token.includes(placeholder) || token.startsWith("[REDACTED_")) return full;
    redactionCount += 1;
    return `${scheme} ${placeholder}`;
  });

  // Layer 4: optional UTF-8 byte tail truncation AFTER full scrubbing
  if (opts.maxTailBytes !== undefined) {
    const sliced = truncateUtf8Tail(text, opts.maxTailBytes);
    return { text: sliced.text, redactionCount, truncated: sliced.truncated };
  }
  return { text, redactionCount, truncated: false };
}

export function scrubDeployBrokerValue<T>(
  value: T,
  opts: Omit<DeployBrokerScrubOptions, "maxTailBytes"> = {},
): T {
  const placeholder = opts.placeholder || CREDENTIAL_REDACTION;
  const knownValues = expandLeasedSecretVariants(opts.leasedSecretValues ?? []);
  const redactor = createCredentialRedactor({ knownValues, placeholder });
  const seen = new WeakMap<object, unknown>();

  const visit = (cur: unknown): unknown => {
    if (typeof cur === "string") {
      return scrubDeployBrokerText(cur, {
        leasedSecretValues: opts.leasedSecretValues,
        placeholder,
      }).text;
    }
    if (cur == null || typeof cur !== "object") return cur;
    if (seen.has(cur)) return seen.get(cur);
    if (Array.isArray(cur)) {
      const out: unknown[] = [];
      seen.set(cur, out);
      for (const item of cur) out.push(visit(item));
      return out;
    }
    const baseRedacted = redactor.redactValue(cur as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    seen.set(cur, out);
    for (const [k, v] of Object.entries(baseRedacted)) {
      out[k] = visit(v);
    }
    return out;
  };
  return visit(value) as T;
}

/**
 * Extract the last clean `https://*.vercel.app` deployment URL from ALREADY
 * scrubbed output. Refuses URLs carrying userinfo, query strings, or redacted
 * tokens so credentials can never piggyback on the structured URL field.
 */
export function extractSafeVercelDeploymentUrl(scrubbedText: string): string | null {
  if (!scrubbedText) return null;
  DEPLOYMENT_URL_RE.lastIndex = 0;
  let lastMatch: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = DEPLOYMENT_URL_RE.exec(scrubbedText)) !== null) {
    const candidate = match[0].replace(/[.,;:!?]+$/, "");
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "https:") continue;
      if (parsed.username || parsed.password || parsed.search || parsed.hash) continue;
      if (!parsed.hostname.endsWith(".vercel.app")) continue;
      if (candidate.includes("[REDACTED")) continue;
      lastMatch = `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`;
    } catch {
      continue;
    }
  }
  return lastMatch;
}

export function buildSanitizedDeploySummary(input: {
  ok: boolean;
  exitCode: number | null;
  signal?: string | null;
  timedOut?: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  leasedSecretValues?: Iterable<string | null | undefined>;
  maxTailBytes?: number;
}): SanitizedDeploySummary {
  const combined = [input.stdout, input.stderr].filter((s) => s.length > 0).join("\n");
  const fullScrubbed = scrubDeployBrokerText(combined, {
    leasedSecretValues: input.leasedSecretValues,
  });
  const deploymentUrl = extractSafeVercelDeploymentUrl(fullScrubbed.text);
  const maxTailBytes = input.maxTailBytes ?? DEFAULT_MAX_DEPLOY_OUTPUT_TAIL_BYTES;
  const sliced = truncateUtf8Tail(fullScrubbed.text, maxTailBytes);

  return {
    ok: input.ok,
    exit_code: input.exitCode,
    signal: input.signal ?? null,
    timed_out: input.timedOut === true,
    deployment_url: deploymentUrl,
    duration_ms: Math.max(0, Math.round(input.durationMs)),
    sanitized_output_tail: sliced.text,
    redaction_count: fullScrubbed.redactionCount,
    truncated: sliced.truncated,
  };
}
