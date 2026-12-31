// #6174 / #6175 — Pure node-side bridge helpers for Grok ACP & Grok login wiring in `cli.ts`.
//
// Keeps snapshot projection, honest quota merging, auth-error classification, and
// isolated GROK_HOME / reasoning-effort resolution cleanly unit-testable without
// spinning up the full `cli.ts` entrypoint.

import { basename, dirname, join } from "node:path";
import { projectAcpInheritedEnv } from "../acp-runner/child-env.js";
import { isModelReasoningEffort, type ModelReasoningEffort } from "../codex-config-flags.js";
import { grokCatalogContexts, type GrokCatalogProbeResult } from "./grok-catalog.js";
import { isGrokBalanceExhaustedError, type GrokQuotaSnapshot } from "./grok-usage-quota.js";

/**
 * Resolve THIS node's isolated `GROK_HOME` (config `grokHome` > env `GROK_HOME` > `<home>/.grok`).
 * Never inspects or reads another node's directory.
 */
export function resolveGrokHomeForNode(opts: {
  configGrokHome?: unknown;
  envGrokHome?: string;
  homeDir: string;
}): string {
  const fromConfig = typeof opts.configGrokHome === "string" ? opts.configGrokHome.trim() : "";
  if (fromConfig) return fromConfig;
  const fromEnv = typeof opts.envGrokHome === "string" ? opts.envGrokHome.trim() : "";
  if (fromEnv) return fromEnv;
  return join(opts.homeDir, ".grok");
}

/**
 * Build child env pinned to THIS node's `GROK_HOME` / `GROK_AUTH_PATH` (and isolated `HOME`
 * when `grokHome` differs from the host default `~/.grok`, ensuring `grok 1.0.24` and `1.0.112`
 * both resolve the exact same per-node `auth.json`).
 *
 * #1893 — Projects `baseEnv` through `projectAcpInheritedEnv` instead of spreading the whole
 * host `process.env`, so ambient config secrets and proxy vars never bypass the ACP child
 * allowlist when passed to `runGrokAcpTurn`, `probeGrokBillingStandalone`, or `grok models`.
 */
export function buildGrokHomeEnvOverride(
  grokHome: string,
  baseEnv: NodeJS.ProcessEnv,
  hostHomeDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...projectAcpInheritedEnv(baseEnv),
    GROK_HOME: grokHome,
    GROK_AUTH_PATH: join(grokHome, "auth.json"),
  };
  const hostDefault = join(hostHomeDir, ".grok");
  if (grokHome !== hostDefault) {
    env.HOME = basename(grokHome) === ".grok" ? dirname(grokHome) : grokHome;
  }
  return env;
}

/** Validate `flags.modelReasoningEffort` before passing to Grok ACP `session/set_config_option`. */
export function resolveGrokReasoningEffort(
  flags: Record<string, unknown> | null | undefined,
): ModelReasoningEffort | undefined {
  const raw = flags?.modelReasoningEffort;
  return isModelReasoningEffort(raw) ? raw : undefined;
}

/**
 * Merge a newly observed Grok balance/quota signal into the cached node state.
 *
 * Honesty invariants (#6174):
 *   - Never fabricates `0` or an all-null `turn_ok` snapshot when `_x.ai/billing` is unavailable.
 *   - A verified 402 (`acp_error_402`) immediately marks `balance_exhausted: true`.
 *   - A subsequent successful turn (`turn_ok`) clears a stale `balance_exhausted: true`
 *     state honestly (keeping unobserved percentages/USD strictly `null`), while preserving
 *     valid `acp_billing` metrics across warm turns.
 */
export function mergeGrokQuotaSignal(
  prev: GrokQuotaSnapshot | null,
  next: GrokQuotaSnapshot | null,
): GrokQuotaSnapshot | null {
  if (!next) return prev;
  if (next.source === "acp_error_402") return next;
  if (
    next.source === "acp_billing"
    || next.source === "acp_notification"
    || next.source === "cli_usage"
  ) {
    return next;
  }
  // `next.source === "turn_ok"`:
  if (!prev) return null;
  if (prev.balance_exhausted) return next;
  return prev;
}

/** Compare semantic quota fields (ignoring `observed_at` churn) to decide whether to push status. */
export function grokQuotaSnapshotChanged(
  prev: GrokQuotaSnapshot | null,
  next: GrokQuotaSnapshot | null,
): boolean {
  if (prev === next) return false;
  if (!prev || !next) return true;
  return (
    prev.status !== next.status
    || prev.source !== next.source
    || (prev.billing_cycle ?? null) !== (next.billing_cycle ?? null)
    || prev.balance_exhausted !== next.balance_exhausted
    || prev.remaining_pct !== next.remaining_pct
    || prev.used_pct !== next.used_pct
    || prev.resets_at !== next.resets_at
    || prev.remaining_usd !== next.remaining_usd
    || prev.limit_usd !== next.limit_usd
    || prev.detail_code !== next.detail_code
  );
}

const GROK_TOKEN_EXPIRED_RE = /\b(?:token\s+(?:has\s+)?expired|jwt\s+expired|session\s+expired|access[_ ]?token\s+expired|oauth\s+token\s+expired)\b/i;
const GROK_AUTH_REVOKED_RE = /(?:\b401\b|unauthori[sz]ed|you are not authenticated|authentication required|no supported non-interactive auth method|invalid[_ ]?(?:access|refresh|auth)?[_ ]?token|refresh[_ ]?token\b[^.\n]{0,40}\b(?:revoked|invalid|already used)|please (?:log ?in|sign ?in)|run:?\s*grok\s+login)/i;

/**
 * Classify a Grok turn error as an auth failure (`"expired"` | `"revoked"`) for
 * `createGrokLoginStateMonitor`. Explicitly excludes HTTP 402 balance exhaustion.
 */
export function classifyGrokModelAuthError(error: unknown): "revoked" | "expired" | null {
  if (!error || isGrokBalanceExhaustedError(error)) return null;
  const parts: string[] = [];
  if (typeof error === "string") {
    parts.push(error);
  } else if (error instanceof Error) {
    parts.push(error.message);
    const data = (error as Error & { data?: unknown }).data;
    if (typeof data === "string") parts.push(data);
    else if (data && typeof data === "object") {
      const rec = data as Record<string, unknown>;
      if (rec.http_status === 401 || rec.status_code === 401 || rec.status === 401) parts.push("401");
      if (typeof rec.message === "string") parts.push(rec.message);
    }
  } else if (typeof error === "object") {
    const rec = error as Record<string, unknown>;
    if (rec.http_status === 401 || rec.status_code === 401 || rec.status === 401) parts.push("401");
    if (typeof rec.message === "string") parts.push(rec.message);
  }
  const text = parts.join(" ");
  if (!text) return null;
  if (GROK_TOKEN_EXPIRED_RE.test(text)) return "expired";
  if (GROK_AUTH_REVOKED_RE.test(text)) return "revoked";
  return null;
}

import type { GrokSwitchAxis, GrokSwitchReceipt } from "./runtime";

export class GrokSwitchTracker {
  private epoch = 0;
  private receipts: Partial<Record<GrokSwitchAxis, GrokSwitchReceipt>> = {};
  private unsupported = new Set<GrokSwitchAxis>();

  reset() {
    this.epoch++;
    this.receipts = {};
    this.unsupported.clear();
  }

  configure(modelChanged: boolean, effortChanged: boolean) {
    this.epoch++;
    if (modelChanged) delete this.receipts.model;
    if (effortChanged) delete this.receipts.reasoning_effort;
  }

  begin() {
    const epoch = ++this.epoch;
    return {
      current: () => epoch === this.epoch,
      cold: () => {
        if (epoch !== this.epoch) return false;
        this.receipts = {};
        return true;
      },
      record: (axis: GrokSwitchAxis, value: GrokSwitchReceipt) => {
        if (epoch !== this.epoch) return false;
        if (value.status === "unsupported") this.unsupported.add(axis);
        // A cold setup ACK cannot undo an observed warm method failure.
        this.receipts[axis] = { ...value };
        return true;
      },
    };
  }

  fields(model?: string, effort?: string) {
    const read = (axis: GrokSwitchAxis, desired: string) => {
      const value = this.receipts[axis];
      return value?.desired === desired ? { ...value } : { desired, status: "desired", accepted: false };
    };
    return {
      grok_hot_model_capable: !this.unsupported.has("model"),
      grok_hot_config_capable: !this.unsupported.has("reasoning_effort"),
      ...(model ? { grok_model_switch: read("model", model) } : {}),
      ...(effort ? { grok_reasoning_effort_switch: read("reasoning_effort", effort) } : {}),
    };
  }
}

/**
 * Build the `config_snapshot` Grok capability, dynamic model catalog, effort tiers,
 * and honest quota fields. Strictly omits unavailable arrays and null quotas.
 */
export function buildGrokCatalogSnapshotFields(opts: {
  executionMode: "acp" | "cli";
  switches?: ReturnType<GrokSwitchTracker["fields"]>;
  catalog: GrokCatalogProbeResult | null;
  quota: GrokQuotaSnapshot | null;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (opts.executionMode === "acp") {
    Object.assign(out, opts.switches ?? { grok_hot_config_capable: true, grok_hot_model_capable: true });
  }
  if (opts.catalog?.loginState === "logged_in" && opts.catalog.models?.length) {
    out.grok_models = opts.catalog.models;
    const contexts = grokCatalogContexts(opts.catalog.models, opts.catalog.contextLimits);
    if (Object.keys(contexts).length) out.grok_model_contexts = contexts;
    if (opts.catalog.efforts && opts.catalog.efforts.length > 0) {
      out.grok_model_efforts = opts.catalog.efforts;
    }
  }
  if (opts.quota) {
    out.grok_quota = opts.quota;
  }
  return out;
}

/** Detect whether Grok catalog/quota snapshot fields changed materially (ignoring `observed_at`). */
export function grokCatalogFieldsChanged(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): boolean {
  const normalize = (fields: Record<string, unknown>) => {
    const copy: Record<string, unknown> = { ...fields };
    if (copy.grok_model_contexts && typeof copy.grok_model_contexts === "object") {
      const limits = copy.grok_model_contexts as Record<string, number>;
      copy.grok_model_contexts = Object.keys(limits).sort().map(id => [id, limits[id]]);
    }
    if (copy.grok_quota && typeof copy.grok_quota === "object") {
      const q = { ...(copy.grok_quota as Record<string, unknown>) };
      delete q.observed_at;
      copy.grok_quota = q;
    }
    return JSON.stringify(copy);
  };
  return normalize(prev) !== normalize(next);
}
