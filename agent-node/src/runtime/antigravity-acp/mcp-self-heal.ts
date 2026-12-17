// #6386 (parent #6378, PR2) — Controlled automatic ACP session self-heal for
// `antigravity-acp` when remote `commhub` MCP is missing or degraded.
// Scope: warm-session eviction + rebuild with exponential cooldown backoff,
// rolling-window cap, and circuit breaker. Never kills healthy sessions,
// never alters binary/argv, and never leaks tokens, URLs, or local paths.

import type { AcpMcpServerEntry } from "../grok-build-acp/runtime";
import type { AcpWarmSessionManager } from "../grok-build-acp/warm-session";
import {
  AGY_COMMHUB_MCP_NAME,
  clearAgySessionMcpHealth,
  getAgySessionMcpHealth,
  probeRemoteCommhubMcp,
  sanitizeMcpHealthError,
  type AgyMcpFailureReason,
  type AgyMcpHealthSummary,
} from "./mcp-health";

export const DEFAULT_AGY_MCP_SELF_HEAL_BASE_COOLDOWN_MS = 30_000;
export const DEFAULT_AGY_MCP_SELF_HEAL_MAX_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_AGY_MCP_SELF_HEAL_MAX_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_AGY_MCP_SELF_HEAL_WINDOW_MS = 10 * 60_000;
export const DEFAULT_AGY_MCP_SELF_HEAL_MAX_REBUILDS_IN_WINDOW = 3;
export const DEFAULT_AGY_MCP_SELF_HEAL_CIRCUIT_OPEN_MS = 5 * 60_000;

/** Reasons that cannot be fixed by respawning the same ACP binary with the same config. */
const NON_RECOVERABLE_REASONS: ReadonlySet<AgyMcpFailureReason> = new Set([
  "commhub_mcp_not_configured",
  "acp_http_mcp_unsupported",
]);

/** Remote Hub probe failures where we pre-probe Hub before evicting a live warm child. */
const REMOTE_HUB_PROBE_REASONS: ReadonlySet<AgyMcpFailureReason> = new Set([
  "commhub_mcp_unreachable",
  "commhub_mcp_http_error",
  "commhub_mcp_rpc_error",
  "commhub_mcp_timeout",
  "commhub_mcp_missing_send_task",
]);

export interface AgyMcpSelfHealConfig {
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  maxConsecutiveFailures?: number;
  windowMs?: number;
  maxRebuildsInWindow?: number;
  circuitOpenMs?: number;
}

export interface AgyMcpSelfHealOptions extends AgyMcpSelfHealConfig {
  /** Explicit kill-switch; defaults to enabled unless ANET_AGY_MCP_SELF_HEAL=0. */
  enabled?: boolean;
  /** Optional injected controller (for deterministic unit/integration testing). */
  controller?: AgyMcpSelfHealController;
  /** Optional clock override (for deterministic backoff/circuit-breaker testing). */
  now?: () => number;
}

export type AgyMcpSelfHealSkipReason = "cooldown" | "circuit_open" | "window_limit" | "hub_still_unhealthy";

export interface AgyMcpSelfHealOutcome {
  attempted: boolean;
  rebuilt: boolean;
  recovered: boolean;
  triggerReason: AgyMcpFailureReason;
  skippedReason?: AgyMcpSelfHealSkipReason;
  remainingMs?: number;
  consecutiveFailures: number;
  windowRebuilds: number;
  circuitOpen: boolean;
  error?: string;
}

export type AgyMcpSelfHealDecision =
  | { allow: true; consecutiveFailures: number; windowRebuilds: number }
  | {
      allow: false;
      reason: Exclude<AgyMcpSelfHealSkipReason, "hub_still_unhealthy">;
      remainingMs: number;
      consecutiveFailures: number;
      windowRebuilds: number;
      circuitOpen: boolean;
    };

export interface AgyMcpSelfHealFailureSnapshot {
  consecutiveFailures: number;
  windowRebuilds: number;
  backoffMs: number;
  circuitOpen: boolean;
}

export function resolveAgyMcpSelfHealEnabled(envValue?: string, explicit?: boolean): boolean {
  if (typeof explicit === "boolean") return explicit;
  if (envValue === undefined) return true;
  const norm = envValue.trim().toLowerCase();
  return norm !== "0" && norm !== "false" && norm !== "off" && norm !== "no";
}

export function findConfiguredCommhubHttpMcp(
  mcpServers?: readonly AcpMcpServerEntry[],
): Extract<AcpMcpServerEntry, { type: "http" }> | null {
  for (const entry of mcpServers ?? []) {
    if (entry && entry.name === AGY_COMMHUB_MCP_NAME && "type" in entry && entry.type === "http") return entry;
  }
  return null;
}

export function isSelfHealEligibleMcpHealth(
  summary: AgyMcpHealthSummary | null | undefined,
  mcpServers?: readonly AcpMcpServerEntry[],
): boolean {
  if (!summary || (summary.status !== "degraded" && summary.status !== "missing")) return false;
  if (!(mcpServers ?? []).some((s) => s?.name === AGY_COMMHUB_MCP_NAME)) return false;
  const reason = summary.commhub.reason;
  return !reason || !NON_RECOVERABLE_REASONS.has(reason);
}

export function shouldPreProbeRemoteHubBeforeRebuild(reason: AgyMcpFailureReason | undefined): boolean {
  return Boolean(reason && REMOTE_HUB_PROBE_REASONS.has(reason));
}

const clampNonNegInt = (v: number | undefined, fallback: number, min = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.floor(v)) : fallback;

export class AgyMcpSelfHealController {
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly windowMs: number;
  private readonly maxRebuildsInWindow: number;
  private readonly circuitOpenMs: number;

  private consecutiveFailures = 0;
  private cooldownUntilMs = 0;
  private circuitOpenUntilMs = 0;
  private rebuildTimestampsMs: number[] = [];

  constructor(cfg: AgyMcpSelfHealConfig = {}) {
    this.baseCooldownMs = clampNonNegInt(cfg.baseCooldownMs, DEFAULT_AGY_MCP_SELF_HEAL_BASE_COOLDOWN_MS);
    this.maxCooldownMs = Math.max(this.baseCooldownMs, clampNonNegInt(cfg.maxCooldownMs, DEFAULT_AGY_MCP_SELF_HEAL_MAX_COOLDOWN_MS));
    this.maxConsecutiveFailures = clampNonNegInt(cfg.maxConsecutiveFailures, DEFAULT_AGY_MCP_SELF_HEAL_MAX_CONSECUTIVE_FAILURES, 1);
    this.windowMs = clampNonNegInt(cfg.windowMs, DEFAULT_AGY_MCP_SELF_HEAL_WINDOW_MS);
    this.maxRebuildsInWindow = clampNonNegInt(cfg.maxRebuildsInWindow, DEFAULT_AGY_MCP_SELF_HEAL_MAX_REBUILDS_IN_WINDOW, 1);
    this.circuitOpenMs = clampNonNegInt(cfg.circuitOpenMs, DEFAULT_AGY_MCP_SELF_HEAL_CIRCUIT_OPEN_MS);
  }

  private pruneWindow(nowMs: number): void {
    if (this.windowMs <= 0) { this.rebuildTimestampsMs = []; return; }
    const cutoff = nowMs - this.windowMs;
    while (this.rebuildTimestampsMs.length > 0 && this.rebuildTimestampsMs[0]! <= cutoff) this.rebuildTimestampsMs.shift();
  }

  canAttempt(nowMs: number): AgyMcpSelfHealDecision {
    this.pruneWindow(nowMs);
    if (this.circuitOpenUntilMs > nowMs) {
      return { allow: false, reason: "circuit_open", remainingMs: this.circuitOpenUntilMs - nowMs, consecutiveFailures: this.consecutiveFailures, windowRebuilds: this.rebuildTimestampsMs.length, circuitOpen: true };
    }
    if (this.cooldownUntilMs > nowMs) {
      return { allow: false, reason: "cooldown", remainingMs: this.cooldownUntilMs - nowMs, consecutiveFailures: this.consecutiveFailures, windowRebuilds: this.rebuildTimestampsMs.length, circuitOpen: false };
    }
    if (this.windowMs > 0 && this.rebuildTimestampsMs.length >= this.maxRebuildsInWindow) {
      return { allow: false, reason: "window_limit", remainingMs: Math.max(1, this.rebuildTimestampsMs[0]! + this.windowMs - nowMs), consecutiveFailures: this.consecutiveFailures, windowRebuilds: this.rebuildTimestampsMs.length, circuitOpen: false };
    }
    return { allow: true, consecutiveFailures: this.consecutiveFailures, windowRebuilds: this.rebuildTimestampsMs.length };
  }

  recordRebuild(nowMs: number): void {
    this.pruneWindow(nowMs);
    this.rebuildTimestampsMs.push(nowMs);
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.cooldownUntilMs = 0;
    this.circuitOpenUntilMs = 0;
  }

  recordFailure(nowMs: number): AgyMcpSelfHealFailureSnapshot {
    this.pruneWindow(nowMs);
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.maxConsecutiveFailures && this.circuitOpenMs > 0) {
      this.circuitOpenUntilMs = nowMs + this.circuitOpenMs;
      this.cooldownUntilMs = this.circuitOpenUntilMs;
      return { consecutiveFailures: this.consecutiveFailures, windowRebuilds: this.rebuildTimestampsMs.length, backoffMs: this.circuitOpenMs, circuitOpen: true };
    }
    const backoffMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * 2 ** Math.min(this.consecutiveFailures - 1, 10));
    this.cooldownUntilMs = nowMs + backoffMs;
    return { consecutiveFailures: this.consecutiveFailures, windowRebuilds: this.rebuildTimestampsMs.length, backoffMs, circuitOpen: false };
  }

  snapshot(nowMs: number): { consecutiveFailures: number; windowRebuilds: number; circuitOpen: boolean } {
    this.pruneWindow(nowMs);
    return { consecutiveFailures: this.consecutiveFailures, windowRebuilds: this.rebuildTimestampsMs.length, circuitOpen: this.circuitOpenUntilMs > nowMs };
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.cooldownUntilMs = 0;
    this.circuitOpenUntilMs = 0;
    this.rebuildTimestampsMs = [];
  }
}

const warmManagerControllers = new WeakMap<AcpWarmSessionManager, AgyMcpSelfHealController>();

export function getWarmSessionMcpSelfHealController(
  warmSession: AcpWarmSessionManager,
  cfg?: AgyMcpSelfHealConfig,
): AgyMcpSelfHealController {
  let ctrl = warmManagerControllers.get(warmSession);
  if (!ctrl) {
    ctrl = new AgyMcpSelfHealController(cfg);
    warmManagerControllers.set(warmSession, ctrl);
  }
  return ctrl;
}

export function resetWarmSessionMcpSelfHealController(warmSession: AcpWarmSessionManager): void {
  warmManagerControllers.delete(warmSession);
}

export function formatAgyMcpSelfHealLog(params: {
  event: "rebuilding" | "recovered" | "still_unhealthy" | "deferred" | "skipped";
  sessionId?: string;
  triggerReason: AgyMcpFailureReason;
  detailReason?: string;
  consecutiveFailures?: number;
  windowRebuilds?: number;
  backoffMs?: number;
  remainingMs?: number;
  circuitOpen?: boolean;
  toolCount?: number | null;
  error?: string;
}): string {
  const parts: string[] = [`event=${params.event}`, `trigger=${params.triggerReason}`];
  if (params.sessionId) parts.push(`session=${String(params.sessionId).slice(0, 8)}`);
  if (params.detailReason) parts.push(`reason=${params.detailReason}`);
  if (typeof params.consecutiveFailures === "number") parts.push(`failures=${params.consecutiveFailures}`);
  if (typeof params.windowRebuilds === "number") parts.push(`window_rebuilds=${params.windowRebuilds}`);
  if (typeof params.backoffMs === "number") parts.push(`backoff_ms=${params.backoffMs}`);
  if (typeof params.remainingMs === "number") parts.push(`remaining_ms=${params.remainingMs}`);
  if (typeof params.circuitOpen === "boolean") parts.push(`circuit_open=${params.circuitOpen}`);
  if (params.toolCount !== undefined && params.toolCount !== null) parts.push(`tools=${params.toolCount}`);
  return `[antigravity][mcp-self-heal] (${parts.join(", ")})${params.error ? `: ${sanitizeMcpHealthError(params.error)}` : ""}`;
}

export interface PreparedAgyMcpSelfHeal {
  controller?: AgyMcpSelfHealController;
  rebuilt: boolean;
  triggerReason?: AgyMcpFailureReason;
  outcome?: AgyMcpSelfHealOutcome;
}

/** Pre-turn controlled self-heal: at most 1 warm-session rebuild per turn. */
export async function prepareAgyMcpSelfHeal(params: {
  warmSession?: AcpWarmSessionManager;
  sessionId?: string;
  mcpServers?: readonly AcpMcpServerEntry[];
  mcpSelfHeal?: false | AgyMcpSelfHealOptions;
  env?: NodeJS.ProcessEnv;
  mcpProbeFetch?: typeof fetch;
  mcpProbeTimeoutMs?: number;
  warn?: (msg: string) => void;
  now: () => number;
}): Promise<PreparedAgyMcpSelfHeal> {
  const cfg = params.mcpSelfHeal === false ? null : (params.mcpSelfHeal ?? {});
  const controller = cfg?.controller ?? (params.warmSession ? getWarmSessionMcpSelfHealController(params.warmSession, cfg ?? undefined) : undefined);
  const enabled = params.mcpSelfHeal !== false && resolveAgyMcpSelfHealEnabled(params.env?.ANET_AGY_MCP_SELF_HEAL ?? process.env.ANET_AGY_MCP_SELF_HEAL, cfg?.enabled);
  if (!enabled || !params.warmSession || !controller) return { controller, rebuilt: false };

  const warmSid = params.warmSession.currentSessionId();
  if (!warmSid || !params.sessionId || params.sessionId !== warmSid) return { controller, rebuilt: false };
  const prior = getAgySessionMcpHealth(warmSid);
  if (!prior || !isSelfHealEligibleMcpHealth(prior.summary, params.mcpServers)) return { controller, rebuilt: false };

  const triggerReason: AgyMcpFailureReason = prior.summary.commhub.reason ?? "warm_session_unhealthy_mcp";
  const nowMs = params.now();
  const decision = controller.canAttempt(nowMs);
  if (!decision.allow) {
    params.warn?.(formatAgyMcpSelfHealLog({ event: "skipped", sessionId: warmSid, triggerReason, detailReason: decision.reason, remainingMs: decision.remainingMs, consecutiveFailures: decision.consecutiveFailures, windowRebuilds: decision.windowRebuilds, circuitOpen: decision.circuitOpen }));
    return {
      controller, rebuilt: false, triggerReason,
      outcome: { attempted: false, rebuilt: false, recovered: false, triggerReason, skippedReason: decision.reason, remainingMs: decision.remainingMs, consecutiveFailures: decision.consecutiveFailures, windowRebuilds: decision.windowRebuilds, circuitOpen: decision.circuitOpen },
    };
  }

  const commhubHttp = findConfiguredCommhubHttpMcp(params.mcpServers);
  if (commhubHttp && shouldPreProbeRemoteHubBeforeRebuild(triggerReason)) {
    const preProbe = await probeRemoteCommhubMcp(commhubHttp, { fetch: params.mcpProbeFetch, timeoutMs: params.mcpProbeTimeoutMs });
    if (!preProbe.ok) {
      const fail = controller.recordFailure(nowMs);
      params.warn?.(formatAgyMcpSelfHealLog({ event: "deferred", sessionId: warmSid, triggerReason, detailReason: preProbe.reason ?? "hub_still_unhealthy", consecutiveFailures: fail.consecutiveFailures, windowRebuilds: fail.windowRebuilds, backoffMs: fail.backoffMs, circuitOpen: fail.circuitOpen, error: preProbe.error }));
      return {
        controller, rebuilt: false, triggerReason,
        outcome: { attempted: true, rebuilt: false, recovered: false, triggerReason, skippedReason: "hub_still_unhealthy", remainingMs: fail.backoffMs, consecutiveFailures: fail.consecutiveFailures, windowRebuilds: fail.windowRebuilds, circuitOpen: fail.circuitOpen, error: preProbe.error },
      };
    }
  }

  controller.recordRebuild(nowMs);
  clearAgySessionMcpHealth(warmSid);
  await params.warmSession.invalidate("mcp_commhub_self_heal");
  params.warn?.(formatAgyMcpSelfHealLog({ event: "rebuilding", sessionId: warmSid, triggerReason, consecutiveFailures: decision.consecutiveFailures, windowRebuilds: decision.windowRebuilds + 1 }));
  return { controller, rebuilt: true, triggerReason };
}

/** Post-turn finalizer: updates breaker state and emits sanitized outcome log. */
export function finalizeAgyMcpSelfHeal(params: {
  prepared: PreparedAgyMcpSelfHeal;
  sessionId?: string;
  observedMcpHealth?: AgyMcpHealthSummary;
  turnError?: unknown;
  nowMs: number;
  warn?: (msg: string) => void;
}): AgyMcpSelfHealOutcome | undefined {
  const { controller, rebuilt, triggerReason, outcome } = params.prepared;
  if (!controller) return outcome;
  if (!rebuilt || !triggerReason) {
    if (!params.turnError && params.observedMcpHealth?.status === "healthy") controller.recordSuccess();
    return outcome;
  }
  if (!params.turnError && params.observedMcpHealth?.status === "healthy") {
    controller.recordSuccess();
    const snap = controller.snapshot(params.nowMs);
    params.warn?.(formatAgyMcpSelfHealLog({ event: "recovered", sessionId: params.sessionId, triggerReason, toolCount: params.observedMcpHealth.commhub.tool_count }));
    return { attempted: true, rebuilt: true, recovered: true, triggerReason, consecutiveFailures: 0, windowRebuilds: snap.windowRebuilds, circuitOpen: false };
  }
  const fail = controller.recordFailure(params.nowMs);
  const errText = params.turnError ? (params.turnError instanceof Error ? params.turnError.message : String(params.turnError)) : params.observedMcpHealth?.commhub.error;
  const detailReason = params.turnError ? "rebuild_turn_error" : (params.observedMcpHealth?.commhub.reason ?? params.observedMcpHealth?.status ?? "unknown");
  params.warn?.(formatAgyMcpSelfHealLog({ event: "still_unhealthy", sessionId: params.sessionId, triggerReason, detailReason, consecutiveFailures: fail.consecutiveFailures, windowRebuilds: fail.windowRebuilds, backoffMs: fail.backoffMs, circuitOpen: fail.circuitOpen, error: errText }));
  return { attempted: true, rebuilt: true, recovered: false, triggerReason, remainingMs: fail.backoffMs, consecutiveFailures: fail.consecutiveFailures, windowRebuilds: fail.windowRebuilds, circuitOpen: fail.circuitOpen, ...(errText ? { error: sanitizeMcpHealthError(errText) } : {}) };
}
