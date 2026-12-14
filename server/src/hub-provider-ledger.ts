// #6098 — Shared leaf helpers for Hub Global Provider model-ID validation and
// unified cross-runtime `hub_provider_bindings` ledger mutations.
// Kept as a leaf module (depends only on `./db.js`) to maintain a strict DAG
// across `hub-provider-config.ts`, `opencode-v2-provider-relay.ts`, and
// `daemon-provider-snapshots.ts`.

import { db } from "./db.js";

export type HubProviderTargetKind = "daemon" | "node";
export type HubProviderBindingStatus = "pending" | "succeeded" | "failed" | "expired";
export type HubProviderVerificationState = "verified" | "failed" | "not_checked";
export type HubProviderDriftState = "in_sync" | "outdated" | "disabled_upstream";

const MAX_MODEL_ID_LEN = 128;
const MAX_MODEL_SEGMENTS = 4;
const MODEL_CHARS_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const CLAUDE_RUNTIME_ALIASES = new Set(["claude-agent-sdk", "claude", "claude-sdk", "agent-sdk"]);
const OPENCODE_RUNTIME_ALIASES = new Set(["opencode-v2", "opencode-cli", "opencode"]);
const CODEX_APP_SERVER_ALIASES = new Set(["codex-app-server", "codex-app-server-sdk", "codex", "codex-cli"]);
const CODEX_SDK_ALIASES = new Set(["codex-sdk"]);

export const HUB_PROVIDER_CODEX_NODE_RUNTIMES = new Set(["codex-app-server", "codex-sdk"]);
export const HUB_PROVIDER_CODEX_PROTOCOLS = new Set(["openai-responses", "openai-chat-completions"]);

export function isCodexNodeHubProviderRuntime(runtime: unknown): runtime is "codex-app-server" | "codex-sdk" {
  return typeof runtime === "string" && HUB_PROVIDER_CODEX_NODE_RUNTIMES.has(runtime);
}

export function isHubProviderProtocolSupportedForNodeRuntime(runtime: string, protocol: string): boolean {
  if (runtime === "claude-agent-sdk") return protocol === "anthropic-messages";
  if (isCodexNodeHubProviderRuntime(runtime)) return HUB_PROVIDER_CODEX_PROTOCOLS.has(protocol);
  return true;
}

/**
 * Normalize a raw `nodes.runtime` (or `config_snapshot.runtime`) string into the
 * canonical Hub Provider binding runtime (`"claude-agent-sdk"` | `"opencode-v2"` |
 * `"codex-app-server"` | `"codex-sdk"` | ...).
 */
export function normalizeNodeHubProviderRuntime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (CLAUDE_RUNTIME_ALIASES.has(trimmed)) return "claude-agent-sdk";
  if (OPENCODE_RUNTIME_ALIASES.has(trimmed)) return "opencode-v2";
  if (CODEX_APP_SERVER_ALIASES.has(trimmed)) return "codex-app-server";
  if (CODEX_SDK_ALIASES.has(trimmed)) return "codex-sdk";
  return trimmed;
}

/**
 * Resolve the authoritative binding runtime for a `target_kind = "node"` row.
 * Prefers the live `nodes.runtime` column, falls back to `nodes.config_snapshot.runtime`,
 * then to the stored binding runtime, and finally `"opencode-v2"` only for legacy null rows.
 */
export function resolveNodeHubProviderRuntime(
  nodeRuntime: string | null | undefined,
  configSnapshot?: string | null,
  fallbackRuntime?: string | null,
): string {
  const fromCol = normalizeNodeHubProviderRuntime(nodeRuntime);
  if (fromCol) return fromCol;
  if (typeof configSnapshot === "string" && configSnapshot.trim()) {
    try {
      const parsed = JSON.parse(configSnapshot) as { runtime?: unknown };
      const fromSnap = normalizeNodeHubProviderRuntime(parsed?.runtime);
      if (fromSnap) return fromSnap;
    } catch {}
  }
  return normalizeNodeHubProviderRuntime(fallbackRuntime) ?? "opencode-v2";
}

/**
 * Validate a Global Hub Provider model ID.
 * Permits slash-namespaced IDs such as `anthropic/claude-sonnet-4-5`,
 * `deepseek/deepseek-chat`, `qwen/qwen3-coder`, and
 * `accounts/fireworks/models/deepseek-v3`, while strictly rejecting leading or
 * trailing `/`, consecutive `//`, `..`, whitespace, control characters, and
 * path-like segments that do not start with `[A-Za-z0-9]`.
 */
export function isValidHubProviderModelId(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_MODEL_ID_LEN) return false;
  if (!MODEL_CHARS_RE.test(raw)) return false;
  if (raw.endsWith("/") || raw.includes("//") || raw.includes("..")) return false;
  const segments = raw.split("/");
  if (segments.length > MAX_MODEL_SEGMENTS) return false;
  return segments.every((seg) => seg.length > 0 && /^[A-Za-z0-9]/.test(seg));
}

/**
 * Strip secret-shaped substrings and control characters from short operator
 * diagnostic strings persisted in `hub_provider_configs` / `hub_provider_bindings`.
 */
export function sanitizeHubProviderDiagnostic(
  raw: unknown,
  knownSecrets: ReadonlyArray<string> = [],
  maxChars = 240,
): string {
  let text = typeof raw === "string" ? raw : String(raw ?? "");
  text = text.replace(/[\r\n\t\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim();
  for (const secret of knownSecrets) {
    if (!secret || secret.length < 4) continue;
    text = text.split(secret).join("[REDACTED]");
    try {
      const enc = encodeURIComponent(secret);
      if (enc !== secret) text = text.split(enc).join("[REDACTED]");
    } catch {}
    if (secret.length >= 16) {
      for (let i = 0; i <= secret.length - 12; i += 4) {
        const sub = secret.slice(i, i + 12);
        if (text.includes(sub)) text = text.split(sub).join("[REDACTED]");
      }
      const tail = secret.slice(-12);
      if (text.includes(tail)) text = text.split(tail).join("[REDACTED]");
    }
  }
  text = text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{6,}\b/gi, "$1[REDACTED]")
    .replace(/\b(sk-|ntok_|utok_|atok_|ctok_|dtok_|gh[pousr]_|github_pat_|xox[baprs]-|xai-|AKIA|AIza|ya29\.|glpat-|eyJ)[A-Za-z0-9._~+/=-]{4,}\b/gi, "[REDACTED]")
    .replace(/(x-api-key|api[-_]?key|authorization|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]");
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  return text;
}

export function recordHubProviderBinding(params: {
  requestId: string;
  networkId: string;
  providerId: string;
  providerRevision: number;
  targetKind: HubProviderTargetKind;
  targetNodeId: string;
  runtime: string;
  daemonProviderId: string;
  createdAt?: number;
}): void {
  const createdAt = params.createdAt ?? Date.now();
  db.run(
    `INSERT INTO hub_provider_bindings (
       request_id, network_id, provider_id, provider_revision,
       daemon_node_id, daemon_provider_id, created_at,
       target_kind, target_node_id, runtime, status,
       applied_revision, applied_at, last_error
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'pending', NULL, NULL, NULL)
     ON CONFLICT(request_id) DO NOTHING`,
    [
      params.requestId,
      params.networkId,
      params.providerId,
      params.providerRevision,
      params.targetNodeId,
      params.daemonProviderId,
      createdAt,
      params.targetKind,
      params.targetNodeId,
      params.runtime,
    ],
  );
}

export function markHubProviderBindingResult(params: {
  requestId: string;
  status: Exclude<HubProviderBindingStatus, "pending">;
  appliedAt?: number;
  lastError?: string | null;
  daemonProviderId?: string | null;
}): void {
  const appliedAt = params.appliedAt ?? Date.now();
  if (params.status === "succeeded") {
    if (params.daemonProviderId) {
      db.run(
        `UPDATE hub_provider_bindings
            SET status = 'succeeded',
                applied_revision = provider_revision,
                applied_at = ?1,
                last_error = NULL,
                daemon_provider_id = ?2
          WHERE request_id = ?3 AND status = 'pending'`,
        [appliedAt, params.daemonProviderId, params.requestId],
      );
    } else {
      db.run(
        `UPDATE hub_provider_bindings
            SET status = 'succeeded',
                applied_revision = provider_revision,
                applied_at = ?1,
                last_error = NULL
          WHERE request_id = ?2 AND status = 'pending'`,
        [appliedAt, params.requestId],
      );
    }
    return;
  }
  const cleanErr = sanitizeHubProviderDiagnostic(params.lastError || params.status);
  db.run(
    `UPDATE hub_provider_bindings
        SET status = ?1,
            applied_at = ?2,
            last_error = ?3
      WHERE request_id = ?4 AND status = 'pending'`,
    [params.status, appliedAt, cleanErr || params.status, params.requestId],
  );
}

/**
 * #6198 — Remove stale node-scoped `hub_provider_bindings` rows after a node
 * explicitly removes a Hub Provider (e.g., switching Codex back to official account)
 * so `/bindings` and `/sync` do not retain or re-push removed bindings.
 */
export function removeNodeHubProviderBinding(params: {
  networkId: string;
  targetNodeId: string;
  providerId: string;
}): number {
  const res = db.run(
    `DELETE FROM hub_provider_bindings
       WHERE network_id = ?1
         AND target_kind = 'node'
         AND target_node_id = ?2
         AND (provider_id = ?3 OR daemon_provider_id = ?3)`,
    [params.networkId, params.targetNodeId, params.providerId],
  );
  return res.changes ?? 0;
}
