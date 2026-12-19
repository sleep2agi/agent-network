import type { AcpPermissionPolicy } from "../acp-runner/permission-policy";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { GrokAcpClient } from "./client";
import type { GrokCatalogSnapshot } from "./grok-catalog";
import type { AcpMcpServerEntry, GrokModelSource } from "./runtime";

/** Default idle keep-alive TTL for a warm ACP child process (60 minutes). */
export const DEFAULT_ACP_WARM_IDLE_TTL_MS = 60 * 60_000;

/**
 * Per-turn volatile env keys that MUST NOT poison the warm context fingerprint
 * or be baked into a long-lived warm ACP child process (#6005).
 *
 * `cli.ts` sets `process.env.CURRENT_TASK_ID` per task before dispatching into
 * runtimes; hashing it caused a 0% warm hit rate on real devices because every
 * new task mutated the context key and killed the healthy warm child.
 */
export const VOLATILE_ACP_WARM_ENV_KEYS: ReadonlySet<string> = new Set([
  "CURRENT_TASK_ID",
]);

export type AcpWarmMissReason =
  | "no_entry"
  | "session_mismatch"
  | "context_changed"
  | "dead"
  | "closed"
  | "fallback";

export type AcpWarmTakeResult =
  | { entry: AcpWarmSessionEntry; reason: null }
  | { entry: null; reason: Exclude<AcpWarmMissReason, "fallback"> };

/** Return a shallow copy of `env` with per-turn volatile keys stripped. */
export function stripVolatileAcpWarmEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of VOLATILE_ACP_WARM_ENV_KEYS) {
    delete out[key];
  }
  return out;
}

/** Thrown when a turn enters or dequeues on a closed `AcpWarmSessionManager` (shutdown). */
export class AcpWarmSessionClosedError extends Error {
  readonly code = "acp_warm_session_closed";
  constructor(message = "ACP warm session manager is closed") {
    super(message);
    this.name = "AcpWarmSessionClosedError";
  }
}

export interface AcpWarmSessionManagerOptions {
  /**
   * Idle timeout before an unused warm child is gracefully closed to reclaim memory.
   * Set to `0` to disable keep-alive (close immediately after each turn).
   */
  idleTtlMs?: number;
  /** Optional diagnostic callback invoked when an idle warm child is evicted. */
  onIdleEvict?: (reason: string) => void;
}

export interface AcpWarmContextParams {
  permissions?: AcpPermissionPolicy;
  binary: string;
  argv: readonly string[];
  cwd?: string;
  model?: string;
  /**
   * #6174 — When true, omit `model` (and default `grok agent -m <id> stdio`
   * model flag) from the warm fingerprint so model changes can hot-switch
   * in-place via `session/set_model` on the live warm session without restarting
   * the child process. Defaults to false for legacy callers.
   */
  excludeModel?: boolean;
  mcpServers?: readonly AcpMcpServerEntry[];
  protocolVersion?: number | string;
  authMethodPreference?: readonly string[];
  backendToolsHintEnabled: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface AcpWarmSessionEntry {
  readonly client: GrokAcpClient;
  readonly sessionId: string;
  readonly contextKey: string;
  effectiveModel?: string;
  modelSource: GrokModelSource;
  catalog?: GrokCatalogSnapshot | null;
  appliedConfig?: Record<string, string>;
  alive: boolean;
  /** Removes the warm manager's single exit/error listeners from `client`. */
  detachLifecycle: () => void;
  closePromise?: Promise<void>;
}

/**
 * Parse an idle-TTL env override in milliseconds.
 * - `0` explicitly disables keep-alive (immediate close after each turn).
 * - Missing / blank / NaN / negative values fall back to `defaultMs`.
 */
export function resolveAcpWarmIdleTtlMs(
  envValue?: string,
  defaultMs = DEFAULT_ACP_WARM_IDLE_TTL_MS,
): number {
  if (envValue === undefined) return defaultMs;
  const trimmed = envValue.trim();
  if (!trimmed) return defaultMs;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return defaultMs;
  return Math.floor(parsed);
}

/**
 * Build an opaque SHA-256 fingerprint of all launch/session context inputs.
 *
 * Hashing avoids retaining or logging plaintext secrets (env vars, HTTP MCP
 * bearer headers) while guaranteeing that any change to binary, argv, cwd,
 * model, mcpServers, handshake options, or effective env invalidates the warm
 * child and triggers a clean cold rebuild.
 */
export function computeAcpWarmContextKey(params: AcpWarmContextParams): string {
  const hash = createHash("sha256");
  const feed = (tag: string, value: string) => {
    hash.update(tag);
    hash.update("\0");
    hash.update(String(value.length));
    hash.update(":");
    hash.update(value);
    hash.update("\0");
  };

  const effectiveArgv = params.excludeModel === true
    && params.argv.length === 4
    && params.argv[0] === "agent"
    && params.argv[1] === "-m"
    && params.argv[3] === "stdio"
    ? ["agent", "stdio"]
    : params.argv;

  if (params.permissions) feed("permissions", JSON.stringify(params.permissions));
  feed("binary", params.binary);
  feed("argv", JSON.stringify(effectiveArgv));
  feed("cwd", resolve(params.cwd ?? process.cwd()));
  if (params.excludeModel !== true) {
    feed("model", params.model?.trim() ?? "");
  }
  feed("mcp", JSON.stringify(params.mcpServers ?? []));
  const proto = params.protocolVersion ?? "1";
  feed("proto", `${typeof proto}:${String(proto)}`);
  feed("authPref", params.authMethodPreference ? JSON.stringify(params.authMethodPreference) : "");
  feed("hint", params.backendToolsHintEnabled ? "1" : "0");

  if (params.env) {
    const keys = Object.keys(params.env).sort();
    for (const key of keys) {
      if (VOLATILE_ACP_WARM_ENV_KEYS.has(key)) continue;
      const value = params.env[key];
      if (value === undefined) continue;
      feed(`env:${key}`, value);
    }
  }
  return hash.digest("hex");
}

function closeEntryOnce(entry: AcpWarmSessionEntry): Promise<void> {
  if (!entry.closePromise) {
    entry.alive = false;
    entry.detachLifecycle();
    entry.closePromise = entry.client.close().catch(() => undefined);
  }
  return entry.closePromise;
}

/**
 * Single-instance warm ACP child & session manager (#6005).
 *
 * Keeps at most one live ACP child process warm between turns so consecutive
 * messages on the same `(cwd, model, sessionId, mcpServers, env)` skip
 * `spawn` / `initialize` / `authenticate` / `session/load` / `session/set_model`
 * and go straight to `session/prompt`.
 *
 * Guarantees:
 * - Concurrent turns on the same manager are serialized (never share one stdio
 *   client simultaneously).
 * - Context/session changes close the previous child before spawning a new one.
 * - Idle TTL timer automatically closes the child after inactivity and never
 *   fires mid-turn.
 * - `invalidate()` evicts idle state (and prevents an in-flight turn from being
 *   retained after completion); `close()` terminates both idle and in-flight
 *   children on shutdown with zero orphans.
 */
export class AcpWarmSessionManager {
  readonly idleTtlMs: number;
  private readonly onIdleEvict?: (reason: string) => void;
  private entry: AcpWarmSessionEntry | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private activeTurnCount = 0;
  private inFlightClient: GrokAcpClient | null = null;
  private generation = 0;
  private closed = false;

  constructor(opts: AcpWarmSessionManagerOptions = {}) {
    const ttl = opts.idleTtlMs ?? DEFAULT_ACP_WARM_IDLE_TTL_MS;
    this.idleTtlMs = Number.isFinite(ttl) && ttl >= 0 ? Math.floor(ttl) : DEFAULT_ACP_WARM_IDLE_TTL_MS;
    this.onIdleEvict = opts.onIdleEvict;
  }

  isClosed(): boolean {
    return this.closed;
  }

  hasWarmSession(): boolean {
    return Boolean(this.entry && this.entry.alive);
  }

  currentSessionId(): string | undefined {
    return this.entry?.alive ? this.entry.sessionId : undefined;
  }

  currentGeneration(): number {
    return this.generation;
  }

  /** Test inspection helper: listener counts on the currently held warm client. */
  listenerCountsForTest(): { notification: number; stderr: number; exit: number; error: number } | null {
    const client = this.entry?.client;
    if (!client) return null;
    return {
      notification: client.listenerCount("notification"),
      stderr: client.listenerCount("stderr"),
      exit: client.listenerCount("exit"),
      error: client.listenerCount("error"),
    };
  }

  /** Serialize turn execution on this manager so two turns never interleave on one client. */
  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) {
      throw new AcpWarmSessionClosedError();
    }
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolveQueue) => {
      release = resolveQueue;
    });
    await prev;
    if (this.closed) {
      release();
      throw new AcpWarmSessionClosedError();
    }
    this.activeTurnCount += 1;
    this.clearIdleTimer();
    try {
      return await fn();
    } finally {
      this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
      if (this.activeTurnCount === 0 && this.entry && this.entry.alive && !this.closed && this.idleTtlMs > 0) {
        this.armIdleTimer(this.entry);
      }
      release();
    }
  }

  trackInFlight(client: GrokAcpClient): void {
    this.inFlightClient = client;
  }

  clearInFlight(client: GrokAcpClient): void {
    if (this.inFlightClient === client) this.inFlightClient = null;
  }

  /**
   * Look up a healthy warm entry matching `(contextKey, requestedSessionId)`.
   *
   * - If `requestedSessionId` is undefined (caller wants a brand-new `session/new`),
   *   any existing warm entry is closed and `null` is returned.
   * - If an existing warm entry does not match or is dead, it is cleanly closed
   *   before returning `null` so at most one child exists at a time.
   */
  async takeMatching(
    contextKey: string,
    requestedSessionId: string | undefined,
  ): Promise<AcpWarmSessionEntry | null> {
    const outcome = await this.takeMatchingWithReason(contextKey, requestedSessionId);
    return outcome.entry;
  }

  /**
   * Like `takeMatching()`, also returning a structured miss reason for INFO observability (#6005).
   */
  async takeMatchingWithReason(
    contextKey: string,
    requestedSessionId: string | undefined,
  ): Promise<AcpWarmTakeResult> {
    this.clearIdleTimer();
    const current = this.entry;
    if (this.closed) {
      if (current) {
        this.entry = null;
        await closeEntryOnce(current);
      }
      return { entry: null, reason: "closed" };
    }
    if (!current) return { entry: null, reason: "no_entry" };

    if (!current.alive) {
      this.entry = null;
      await closeEntryOnce(current);
      return { entry: null, reason: "dead" };
    }
    if (requestedSessionId === undefined || current.sessionId !== requestedSessionId) {
      this.entry = null;
      await closeEntryOnce(current);
      return { entry: null, reason: "session_mismatch" };
    }
    if (current.contextKey !== contextKey) {
      this.entry = null;
      await closeEntryOnce(current);
      return { entry: null, reason: "context_changed" };
    }
    return { entry: current, reason: null };
  }

  /**
   * Retain a freshly created healthy ACP client/session after a cold turn.
   * Returns `true` if retained (manager now owns closing it), or `false` if the
   * caller's `finally` block should close it instead.
   */
  async storeNew(params: {
    client: GrokAcpClient;
    sessionId: string;
    contextKey: string;
    effectiveModel?: string;
    modelSource: GrokModelSource;
    catalog?: GrokCatalogSnapshot | null;
    appliedConfig?: Record<string, string>;
    turnGeneration: number;
  }): Promise<boolean> {
    if (this.closed || this.idleTtlMs <= 0 || params.turnGeneration !== this.generation) {
      return false;
    }

    if (this.entry && this.entry.client !== params.client) {
      const old = this.entry;
      this.entry = null;
      await closeEntryOnce(old);
    }

    const entry: AcpWarmSessionEntry = {
      client: params.client,
      sessionId: params.sessionId,
      contextKey: params.contextKey,
      effectiveModel: params.effectiveModel,
      modelSource: params.modelSource,
      catalog: params.catalog ?? null,
      appliedConfig: params.appliedConfig ? { ...params.appliedConfig } : undefined,
      alive: true,
      detachLifecycle: () => undefined,
    };

    const onExit = () => {
      entry.alive = false;
      if (this.entry === entry && this.activeTurnCount === 0) {
        this.clearIdleTimer();
        this.entry = null;
        entry.detachLifecycle();
      }
    };
    const onError = () => {
      entry.alive = false;
      if (this.entry === entry && this.activeTurnCount === 0) {
        this.clearIdleTimer();
        this.entry = null;
        entry.detachLifecycle();
      }
    };
    params.client.on("exit", onExit);
    params.client.on("error", onError);
    entry.detachLifecycle = () => {
      params.client.off("exit", onExit);
      params.client.off("error", onError);
    };

    this.entry = entry;
    return true;
  }

  /**
   * Keep an existing reused warm entry alive after a turn.
   * Returns `true` if retained, or `false` if the caller's `finally` block
   * should discard and close it.
   */
  retainExisting(entry: AcpWarmSessionEntry, turnGeneration: number): boolean {
    if (this.closed || this.idleTtlMs <= 0 || !entry.alive || turnGeneration !== this.generation) {
      return false;
    }
    this.entry = entry;
    return true;
  }

  /** Update hot-switched model / catalog / config metadata on an active warm entry. */
  updateEntryState(
    entry: AcpWarmSessionEntry,
    patch: {
      effectiveModel?: string;
      modelSource?: GrokModelSource;
      catalog?: GrokCatalogSnapshot | null;
      appliedConfig?: Record<string, string>;
    },
  ): void {
    if (patch.effectiveModel !== undefined) entry.effectiveModel = patch.effectiveModel;
    if (patch.modelSource !== undefined) entry.modelSource = patch.modelSource;
    if (patch.catalog !== undefined) entry.catalog = patch.catalog;
    if (patch.appliedConfig !== undefined) entry.appliedConfig = { ...patch.appliedConfig };
  }

  /** Evict and cleanly close a specific entry (on error, cancel, or mismatch). */
  async discard(entry: AcpWarmSessionEntry): Promise<void> {
    if (this.entry === entry) {
      this.clearIdleTimer();
      this.entry = null;
    }
    await closeEntryOnce(entry);
  }

  /**
   * Invalidate the warm state without permanently disabling the manager.
   * - If idle: immediately closes the held warm child.
   * - If a turn is in flight: bumps `generation` so that turn's child will be
   *   closed when the turn completes instead of staying warm.
   */
  async invalidate(_reason?: string): Promise<void> {
    this.generation += 1;
    this.clearIdleTimer();
    if (this.entry && this.activeTurnCount === 0) {
      const old = this.entry;
      this.entry = null;
      await closeEntryOnce(old);
    }
  }

  /**
   * Permanently close the manager on shutdown: terminates both any idle warm
   * child and any currently in-flight child so zero orphan processes remain.
   */
  async close(_reason?: string): Promise<void> {
    this.closed = true;
    this.generation += 1;
    this.clearIdleTimer();
    const pending: Promise<void>[] = [];
    const closedClients = new Set<GrokAcpClient>();
    if (this.entry) {
      const old = this.entry;
      this.entry = null;
      closedClients.add(old.client);
      pending.push(closeEntryOnce(old));
    }
    if (this.inFlightClient && !closedClients.has(this.inFlightClient)) {
      const active = this.inFlightClient;
      this.inFlightClient = null;
      pending.push(active.close().catch(() => undefined));
    } else {
      this.inFlightClient = null;
    }
    await Promise.all(pending);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(target: AcpWarmSessionEntry): void {
    this.clearIdleTimer();
    if (this.idleTtlMs <= 0 || this.closed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.evictIfIdle(target);
    }, this.idleTtlMs);
    this.idleTimer.unref?.();
  }

  private async evictIfIdle(target: AcpWarmSessionEntry): Promise<void> {
    if (this.entry !== target || this.activeTurnCount > 0) return;
    this.entry = null;
    await closeEntryOnce(target);
    this.onIdleEvict?.("idle_ttl");
  }
}

export function createAcpWarmSessionManager(
  opts: AcpWarmSessionManagerOptions = {},
): AcpWarmSessionManager {
  return new AcpWarmSessionManager(opts);
}

/** #6174 — Default idle TTL for Grok ACP warm child keep-alive (60 minutes; 0 disables). */
export const DEFAULT_GROK_WARM_IDLE_TTL_MS = DEFAULT_ACP_WARM_IDLE_TTL_MS;

export function resolveGrokWarmIdleTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return resolveAcpWarmIdleTtlMs(env.ANET_GROK_WARM_IDLE_TTL_MS, DEFAULT_GROK_WARM_IDLE_TTL_MS);
}

export function createGrokWarmSessionManager(
  opts: AcpWarmSessionManagerOptions = {},
): AcpWarmSessionManager {
  return createAcpWarmSessionManager({
    ...opts,
    idleTtlMs: opts.idleTtlMs ?? resolveGrokWarmIdleTtlMs(),
  });
}

let defaultGrokWarmSession: AcpWarmSessionManager | null = null;

/** Process-level default Grok ACP warm session manager (wired by `cli.ts` in PR 2). */
export function getDefaultGrokWarmSession(): AcpWarmSessionManager {
  if (!defaultGrokWarmSession || defaultGrokWarmSession.isClosed()) {
    defaultGrokWarmSession = createGrokWarmSessionManager();
  }
  return defaultGrokWarmSession;
}

/** Evict the current idle Grok warm child (e.g. session reset / hot secret update). */
export async function invalidateGrokWarmSession(reason?: string): Promise<void> {
  if (!defaultGrokWarmSession) return;
  await defaultGrokWarmSession.invalidate(reason);
}

/** Permanently close the Grok warm child on node shutdown/restart (zero orphans). */
export async function closeGrokWarmSession(reason?: string): Promise<void> {
  const mgr = defaultGrokWarmSession;
  defaultGrokWarmSession = null;
  if (!mgr) return;
  await mgr.close(reason);
}
