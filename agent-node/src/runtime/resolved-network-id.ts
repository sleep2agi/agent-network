// #6178 — Authoritative runtime `network_id` convergence for legacy nodes whose
// local `<nodeDir>/config.json` predates the `network_id` field.
//
// Strict precedence:
//   1. `config.network_id` (immutable once present in `<nodeDir>/config.json`)
//   2. `process.env.ANET_NETWORK_ID`
//   3. Global `~/.anet/config.json` `network_id`
//   4. Authoritative `network_id` returned by Hub (`/api/auth/me`, `register` / `report_status`, `org_whoami`)
//
// Security boundaries:
//   - Never overrides an explicit `config.network_id` (zero cross-network drift).
//   - Never prints or logs any token/secret value.
//   - `external_secret_server` nodes still strictly refuse `secret_grants_capable`.

import { atomicWriteJson } from "./config-apply.js";
import { scopedSecretJson } from "../shared/scoped-secret-env.js";

export type NetworkIdSource = "config" | "env" | "global_config" | "hub" | "none";

export function normalizeNetworkId(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || /[\s\0]/.test(trimmed)) return "";
  return trimmed;
}

export interface ResolvedNetworkIdOptions {
  configNetworkId?: unknown;
  envNetworkId?: unknown;
  globalConfigNetworkId?: unknown;
  onHubAdopted?: (info: { networkId: string; from: string }) => void;
}

export interface ResolvedNetworkIdState {
  current(): string;
  source(): NetworkIdSource;
  isConfigPinned(): boolean;
  adoptFromHub(
    candidate: unknown,
    from: string,
  ): { adopted: boolean; networkId: string; source: NetworkIdSource };
}

export function createResolvedNetworkIdState(
  opts: ResolvedNetworkIdOptions,
): ResolvedNetworkIdState {
  const fromConfig = normalizeNetworkId(opts.configNetworkId);
  const fromEnv = normalizeNetworkId(opts.envNetworkId);
  const fromGlobal = normalizeNetworkId(opts.globalConfigNetworkId);

  let value = "";
  let src: NetworkIdSource = "none";
  if (fromConfig) {
    value = fromConfig;
    src = "config";
  } else if (fromEnv) {
    value = fromEnv;
    src = "env";
  } else if (fromGlobal) {
    value = fromGlobal;
    src = "global_config";
  }

  return {
    current(): string {
      return value;
    },
    source(): NetworkIdSource {
      return src;
    },
    isConfigPinned(): boolean {
      return src === "config";
    },
    adoptFromHub(candidate: unknown, from: string) {
      const normalized = normalizeNetworkId(candidate);
      if (!normalized || value) {
        return { adopted: false, networkId: value, source: src };
      }
      value = normalized;
      src = "hub";
      opts.onHubAdopted?.({ networkId: value, from });
      return { adopted: true, networkId: value, source: src };
    },
  };
}

/**
 * Extract an unambiguous Hub-bound `network_id` from `GET /api/auth/me`.
 * Prefers `credential.network_id` (node-scoped `ntok_` tokens) and `current_network`.
 * Never guesses from multi-network user token lists.
 */
export function extractAuthMeNetworkId(payload: unknown): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
  const body = payload as Record<string, unknown>;
  if (body.ok !== true) return "";
  const cred =
    body.credential && typeof body.credential === "object" && !Array.isArray(body.credential)
      ? (body.credential as Record<string, unknown>)
      : null;
  const fromCred = normalizeNetworkId(cred?.network_id);
  if (fromCred) return fromCred;
  return normalizeNetworkId(body.current_network);
}

/**
 * Extract an authoritative `network_id` returned by Hub MCP responses such as
 * `report_status` (`register`) or `org_whoami`.
 */
export function extractHubNetworkId(payload: unknown): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
  const body = payload as Record<string, unknown>;
  if (body.ok === false) return "";
  const direct = normalizeNetworkId(body.network_id);
  if (direct) return direct;
  const current = normalizeNetworkId(body.current_network);
  if (current) return current;
  const cred =
    body.credential && typeof body.credential === "object" && !Array.isArray(body.credential)
      ? (body.credential as Record<string, unknown>)
      : null;
  const fromCred = normalizeNetworkId(cred?.network_id);
  if (fromCred) return fromCred;
  const team =
    body.team && typeof body.team === "object" && !Array.isArray(body.team)
      ? (body.team as Record<string, unknown>)
      : null;
  return normalizeNetworkId(team?.network_id);
}

export interface NodeSecretsGateInput {
  nodeSecretsDir: string;
  configNodeId?: unknown;
  resolvedNetworkId?: unknown;
  externalSecretServer: boolean;
}

export interface NodeSecretsGateResult {
  eligible: boolean;
  nodeSecretsCapable: boolean;
  secretGrantsCapable: boolean;
  externalSecretServer: boolean;
}

/**
 * Single source of truth for whether a node can advertise and operate
 * `node_secrets` / Hub Vault `secret_grants`.
 *
 * Uses durable `config.node_id` + authoritative `resolvedNetworkId`, while
 * strictly preserving the `external_secret_server` refusal boundary.
 */
export function resolveNodeSecretsGate(input: NodeSecretsGateInput): NodeSecretsGateResult {
  const hasDir = typeof input.nodeSecretsDir === "string" && input.nodeSecretsDir.trim().length > 0;
  const hasNodeId = typeof input.configNodeId === "string" && input.configNodeId.trim().length > 0;
  const hasNetId = normalizeNetworkId(input.resolvedNetworkId).length > 0;
  const eligible = hasDir && hasNodeId && hasNetId;
  if (!eligible) {
    return {
      eligible: false,
      nodeSecretsCapable: false,
      secretGrantsCapable: false,
      externalSecretServer: false,
    };
  }
  return {
    eligible: true,
    nodeSecretsCapable: true,
    secretGrantsCapable: !input.externalSecretServer,
    externalSecretServer: input.externalSecretServer,
  };
}

/**
 * Backfill a missing `network_id` into `<nodeDir>/config.json` right before writing
 * disk-bound `vault-grants.json` or `node-secrets.json` on a legacy node so that the
 * shared `scoped-secret-env.ts` contract (identical across `agent-node` and `anet` CLI)
 * validates cleanly both now and on every subsequent restart.
 *
 * Strictly fail-closed:
 * - Re-reads `config.json` through `scopedSecretJson` (regular file, no symlink, owned by uid, 0600).
 * - Verifies `node_id === expectedNodeId`.
 * - NEVER overwrites an existing non-empty `network_id` (throws `invalid_node_identity` on conflict).
 */
export function persistMissingConfigNetworkId(
  configPath: string,
  expectedNodeId: string,
  networkId: string,
): boolean {
  const trimmedNet = normalizeNetworkId(networkId);
  if (!trimmedNet || !expectedNodeId) {
    throw Error("invalid_node_identity");
  }
  const fresh = scopedSecretJson(configPath);
  if (!fresh || typeof fresh !== "object" || Array.isArray(fresh)) {
    throw Error("invalid_node_identity");
  }
  if (fresh.node_id !== expectedNodeId) {
    throw Error("invalid_node_identity");
  }
  const existing = normalizeNetworkId(fresh.network_id);
  if (existing) {
    if (existing !== trimmedNet) {
      throw Error("invalid_node_identity");
    }
    return false;
  }
  atomicWriteJson(configPath, { ...fresh, network_id: trimmedNet });
  return true;
}
