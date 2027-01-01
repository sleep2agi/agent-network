// ── SSE Push: 实时推送事件给 Agent ──────────────────
// Agent 连 GET /events/:session → 保持 SSE 长连接
// send_task 写 inbox 后 → pushEvent() → 秒达
//
// Backpressure & half-open contract (Round-2/4 fix per 通信龙):
//
// 0. **CRITICAL**: `desiredSize` units are determined by the stream's
//    queuing strategy. The web-streams default strategy is COUNT-based
//    (each chunk = 1 unit), so a 1 MB chunk only nudges desiredSize by
//    -1. That defeats the byte-cap entirely — pushing a million 1-byte
//    chunks is what trips the threshold, not 1 MB of real bytes.
//    Bun probe verified by 通信牛: default stream after 1 MiB chunk →
//    desiredSize 0, after 2 MiB → -1; byte strategy after 1 MiB → 0,
//    after 2 MiB → -1048576. We MUST construct the stream with an
//    explicit byte-counting strategy:
//       new ReadableStream(src, { highWaterMark: 0, size: c => c.byteLength })
//    With highWaterMark=0, every enqueued byte counts against the cap
//    directly. The HARD CEILING below then closes the stream at
//    -MAX_QUEUE_BACKPRESSURE_BYTES bytes of queued data, which is what
//    we actually want.
//
// 1. `ReadableStreamDefaultController.desiredSize` is the SSE queue
//    headroom in BYTES (given the strategy above). Positive = room,
//    0 = at high-water-mark, negative = over by that many bytes.
//    Without a bound, half-open TCP consumers (network drop, client
//    crash without FIN) silently accumulate bytes in the queue forever
//    — a public-hub OOM vector.
//
// 2. We bound it two ways:
//
//      a. HARD CEILING — `desiredSize < -MAX_QUEUE_BACKPRESSURE_BYTES`
//         → close the stream immediately. Single huge event can't blow
//         up a stuck client.
//
//      b. STUCK TIMEOUT — `desiredSize < 0` continuously for
//         `STUCK_CLOSE_MS` → close. Catches slow-trickle leaks where
//         the consumer accepts a byte every few seconds but can't keep
//         up.
//
// 3. Liveness: every `LIVENESS_SWEEP_MS` we re-check every registered
//    client even when nobody calls `pushEvent`, so a session that goes
//    half-open during a quiet period still gets reaped — not waiting
//    for the next inbox push.

import { daemonStreamChanged } from "./daemon-reachability.js";
import { timedJob } from "./route-timing.js";
import { eventBus, type RenameCommittedEvent } from "./event_bus";

// ─────────────────────────────────────────────────────────────────────
// Tunables (env-overridable for tests and ops)
// ─────────────────────────────────────────────────────────────────────
function envNum(k: string, fallback: number): number {
  const v = process.env[k];
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Hard ceiling on per-client SSE queue backpressure before we drop the
 *  client. 1 MB by default — generous for normal bursts, lethal for the
 *  half-open consumer that has stopped reading entirely. */
const MAX_QUEUE_BACKPRESSURE_BYTES = envNum("ANET_SSE_MAX_QUEUE_BYTES", 1_000_000);

/** #2363 —— 订阅者“已经落后多少字节”就不再给它非关键事件。
 *
 *  背景（2026-10-26 实测）：150 条慢订阅者 + 30 msg/s 广播，RSS 峰值可到 2 GB；
 *  每条连接的上限只是 1 MB，但 300 条 × 1 MB 就是 GB 级。与其把上限一路压到底，
 *  更合理的是：**明显落后的连接直接跳过非关键事件**（keepalive 与 connected 必须保留，
 *  否则 liveness 探测和重连握手会失效），并计数 `sse_dropped_degraded`。
 *
 *  这不是“丢消息”的新语义：SSE 本来就是 best-effort，客户端重连后会拉一次快照；
 *  真正的问题是把“慢消费者”变成“Hub 的内存账”。 */
const COALESCE_AT_BYTES = envNum("ANET_SSE_COALESCE_AT_BYTES", 65_536);

/** #2363 —— 所有广播共用同一个 TextEncoder：编码结果只读、不跨事件复用同一 Uint8Array。 */
const SHARED_ENCODER = new TextEncoder();

/** 被跳过的事件计数（进程内累计，供 /health 与测试读取）。 */
let droppedDegraded = 0;
export function sseDegradedDropCount(): number { return droppedDegraded; }

/** How long `desiredSize` can stay negative (i.e. consumer behind HWM)
 *  before we declare the client dead. 60s by default — past 2× the
 *  keepalive interval, so a live-but-slow consumer wouldn't trip it. */
const STUCK_CLOSE_MS = envNum("ANET_SSE_STUCK_CLOSE_MS", 60_000);

/** Keepalive cadence. Doubles as half-open liveness probe — if enqueue
 *  silently piles up bytes here, the stuck-timeout kicks in. */
const KEEPALIVE_MS = envNum("ANET_SSE_KEEPALIVE_MS", 30_000);

/** Liveness sweep cadence — proactive scan even when no events flow. */
const LIVENESS_SWEEP_MS = envNum("ANET_SSE_LIVENESS_SWEEP_MS", 15_000);

type SSEClient = {
  controller: ReadableStreamDefaultController;
  encoder: TextEncoder;
  /** When desiredSize first went negative; cleared on successful drain. */
  stuckSince: number | null;
  /** Once true, the stream has been closed and the client should be
   *  evicted from the map on the next sweep / push. Guards against
   *  double-close. */
  closed: boolean;
  /** keepalive timer handle so it can be cleared on close. */
  keepaliveTimer?: ReturnType<typeof setInterval>;
  /** Stable key for log/diagnostic context. */
  key: string;
  /** 多用户 Agent 权限:订阅者的 user_id(有的话),权限变化时据此断开重连重新鉴权。 */
  subscriberUserId?: string;
  /** 只推满足条件的事件(受限成员的网络观察流用)。缺省 = 全推。 */
  eventFilter?: (event: Record<string, unknown>) => boolean;
  /** #6655 — 按订阅者裁剪事件（如跨用户隐藏模型名）；返回原引用时复用共享编码缓冲。 */
  eventTransform?: (event: Record<string, unknown>) => Record<string, unknown>;
  /** #507 — set only on a node's OWN task stream (/events/<alias> opened with the
   *  node token bound to that alias). Dashboard monitors / master-token streams on
   *  the same key leave it unset and are never superseded or counted here. */
  node?: NodeSubscriberInfo;
  /** #6952 — optional lifecycle callback (e.g., release per-network SSE quota slot). */
  onClose?: () => void;
  abortCleanup?: () => void;
};

/** #507 — what the Hub knows about one node-scoped SSE connection. No tokens. */
export type NodeSubscriberInfo = {
  nodeId: string | null;
  /** Optional, client-supplied (`X-Anet-Instance-Id` header or `?instance_id=`).
   *  null = the client did not say (every agent-node released so far). */
  instanceId: string | null;
  remote: string | null;
  userAgent: string | null;
  connectedAt: number;
};

/** #507 — one supersede of a node-scoped connection by a newer one. */
export type NodeIdentityConflict = {
  key: string;
  alias: string;
  networkId: string | null;
  nodeId: string | null;
  /** "same" = both connections carried the same instance id (a reconnect of the
   *  same process; not reported as a conflict). "different" = both carried ids and
   *  they differ (two live copies). "unknown" = at least one carried none. */
  instanceMatch: "same" | "different" | "unknown";
  superseded: NodeSubscriberInfo;
  current: NodeSubscriberInfo;
  at: number;
};

// 一个 session 可能有多个 SSE 连接（重连时短暂并存）
const clients = new Map<string, SSEClient[]>();
const networkSseSlots = new Map<string, number>();

/** #6952 — Atomic per-network SSE slot reservation to prevent concurrent oversell. */
export function tryReserveNetworkSseSlot(networkId: string, limit: number): { ok: true; active: number; release: () => void } | { ok: false; active: number } {
  const active = networkSseSlots.get(networkId) ?? 0;
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (active + 1 > cap) return { ok: false, active };
  networkSseSlots.set(networkId, active + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const next = (networkSseSlots.get(networkId) ?? 1) - 1;
    if (next <= 0) networkSseSlots.delete(networkId);
    else networkSseSlots.set(networkId, next);
  };
  return { ok: true, active: active + 1, release };
}
export function getActiveNetworkSseCount(networkId: string): number { return networkSseSlots.get(networkId) ?? 0; }

function ts(): string {
  return new Date().toTimeString().slice(0, 8);
}

function clientKey(sessionName: string, networkId?: string | null): string {
  return `${networkId || "global"}:${sessionName}`;
}

// #3798. Live connections stay in clients. Only keep two timestamps per
// drained task stream, never its credentials, endpoint or socket. An alias
// alone is not an identity, even within one network.
type TaskObservation = { connectedAt: number; disconnectedAt: number } | { retryUntil: number };
const streamObservations = new Map<string, TaskObservation>();
let streamRevision = 0;
export function taskStreamVersion(): number { return streamRevision; }

function rememberStream(id: string, observation: TaskObservation) {
  streamObservations.delete(id);
  if (streamObservations.size >= 8192) streamObservations.delete(streamObservations.keys().next().value!);
  streamObservations.set(id, observation);
}

// Only a fallback before the Hub has witnessed a connection. A stale heartbeat
// must never replace a live stream or overwrite an actual disconnect time.
export function reportTaskRetry(alias: string, networkId: string, nodeId: string, retryUntil: number) {
  const id = JSON.stringify([clientKey(alias, networkId), nodeId]);
  const last = streamObservations.get(id);
  if (hasNodeSubscriber(alias, networkId, nodeId) || (last && "connectedAt" in last)) return;
  rememberStream(id, { retryUntil });
  streamRevision++;
}

export function taskStreamTimes(alias: string, networkId: string, nodeId: string) {
  const key = clientKey(alias, networkId);
  const live = clients.get(key)?.find(c => !c.closed && c.node?.nodeId === nodeId)?.node;
  const observation = streamObservations.get(JSON.stringify([key, nodeId]));
  if (!live && observation && "retryUntil" in observation) return observation;
  const last = observation && "connectedAt" in observation ? observation : undefined;
  if (!live && !last) return null; // Unknown, including after a Hub restart.
  return {
    connected: !!live,
    connectedAt: live?.connectedAt ?? last!.connectedAt,
    disconnectedAt: last?.disconnectedAt ?? null,
  };
}

// ── #461 network observer channels ───────────────────────────────────
// Dashboard (or any network member) subscribes GET /events/network/:id
// and receives SUMMARY events for ALL new_task / new_reply traffic in
// that network — not just tasks it sent/received. Summary events carry
// ids + routing metadata only, never task/reply content.
//
// Key scheme: leading NUL byte makes an observer key impossible to
// forge from the session scheme above (`${networkId}:${sessionName}`)
// for any networkId the hub itself issues (net_* / "global"). Only a
// master-token caller could even inject a NUL into network_id via the
// legacy ?network_id= path, and master token is root already.
const OBSERVER_KEY_PREFIX = "\u0000netobs:";
const USER_KEY_PREFIX = "\u0000user:";

/** Printable form of `OBSERVER_KEY_PREFIX` — the shape emitted by
 *  `printableKey()` (below) and therefore the shape callers see via
 *  `getSSEStats().sessions`. Exported so downstream consumers (e.g.
 *  `/health` filter in server.ts) key off the same literal instead of
 *  each side re-writing the escape sequence — CR3 audit 4703b0e7
 *  found server.ts had `"netobs:"` (no `\\0`) which never matched and
 *  silently over-filtered observer keys. */
export const PRINTABLE_OBSERVER_KEY_PREFIX = "\\0netobs:";

function observerKey(networkId: string): string {
  return `${OBSERVER_KEY_PREFIX}${networkId}`;
}

function userKey(networkId: string, userId: string): string {
  return `${USER_KEY_PREFIX}${networkId}:${userId}`;
}

/** Render a client key for logs / stats. Observer keys embed a raw NUL
 *  byte (collision guard above); printing that verbatim makes grep treat
 *  hub logs as binary and breaks log shippers, and getSSEStats feeds
 *  /health. Display as a visible "\\0" escape instead. */
function printableKey(key: string): string {
  return key.split("\u0000").join("\\0");
}

// ─────────────────────────────────────────────────────────────────────
// Close + dispatch helpers
// ─────────────────────────────────────────────────────────────────────

/** Close a client's stream (idempotent) and clear its keepalive timer.
 *  Does NOT remove from the map — leave that to the caller so it can
 *  prune the right index without re-finding it. */
function closeClient(client: SSEClient, reason: string): void {
  if (client.closed) return;
  client.closed = true;
  if (client.abortCleanup) { client.abortCleanup(); client.abortCleanup = undefined; }
  if (client.onClose) { const fn = client.onClose; client.onClose = undefined; try { fn(); } catch {} }
  if (client.keepaliveTimer) clearInterval(client.keepaliveTimer);
  try {
    client.controller.close();
  } catch {
    // Already closed by the runtime, or controller errored. Either way
    // we're done with it.
  }
  console.log(`[${ts()}] SSE ✕ ${printableKey(client.key)} closed (reason=${reason})`);
  if (client.node && reason !== SUPERSEDED_REASON && !hasLiveNodeClient(client.key)) {
    noteTaskStream(client, false);
    notifyNodeDrained(client.key);
  }
  if (isUserStreamClient(client)) {
    touchUserSeen(client.subscriberUserId!);
    if (!isUserOnline(client.subscriberUserId!)) notifyPresence(client.subscriberUserId!, false);
  }
}

/** Best-effort enqueue with backpressure guard. Returns:
 *    - "ok"    → bytes accepted, queue healthy
 *    - "dead"  → client closed; caller must remove from map */
function tryEnqueueBytes(client: SSEClient, bytes: Uint8Array, opts: { critical?: boolean } = {}): "ok" | "dead" {
  if (client.closed) return "dead";

  const ctrl = client.controller;
  // desiredSize may be null on a closed/errored stream — defensive
  // null-check, then treat null as "no headroom" since we can't enqueue
  // safely anyway.
  const desired = ctrl.desiredSize;
  if (desired === null) {
    closeClient(client, "controller-null-desired");
    return "dead";
  }

  // Hard ceiling: too far behind HWM, single push could OOM us. Close.
  if (desired < -MAX_QUEUE_BACKPRESSURE_BYTES) {
    closeClient(client, `queue-overflow-${Math.abs(desired)}b`);
    return "dead";
  }

  // #2363 —— 落后超过 COALESCE_AT_BYTES 且不是关键帧：跳过，不排队、也不关连接
  // （上限之上的仍然按硬顶关闭，见上一段）。这样“慢消费者”不再把内存账单放大到
  // 连接数 × 单连接上限，同时保留原有“彻底读不动就断开回收”的语义。
  if (!opts.critical && desired < -COALESCE_AT_BYTES) {
    droppedDegraded += 1;
    return "ok";
  }

  // Track stuck-since-when for the soft timeout below.
  if (desired < 0) {
    if (client.stuckSince === null) {
      client.stuckSince = Date.now();
    } else if (Date.now() - client.stuckSince > STUCK_CLOSE_MS) {
      closeClient(client, `stuck-${Date.now() - client.stuckSince}ms`);
      return "dead";
    }
  } else {
    client.stuckSince = null;
  }

  try {
    ctrl.enqueue(bytes);
    return "ok";
  } catch (e: any) {
    closeClient(client, `enqueue-throw:${e?.message || e}`);
    return "dead";
  }
}

/** Walk every client and close any that are stuck/half-open. Run on a
 *  timer so half-open detection doesn't depend on event traffic. */
function sweepLiveness(): void {
  const now = Date.now();
  for (const [key, arr] of clients) {
    const alive: SSEClient[] = [];
    for (const c of arr) {
      if (c.closed) continue;
      const desired = c.controller.desiredSize;
      if (desired === null) {
        closeClient(c, "sweep-null-desired");
        continue;
      }
      if (desired < -MAX_QUEUE_BACKPRESSURE_BYTES) {
        closeClient(c, `sweep-overflow-${Math.abs(desired)}b`);
        continue;
      }
      if (desired < 0) {
        if (c.stuckSince === null) c.stuckSince = now;
        else if (now - c.stuckSince > STUCK_CLOSE_MS) {
          closeClient(c, `sweep-stuck-${now - c.stuckSince}ms`);
          continue;
        }
      } else {
        c.stuckSince = null;
      }
      alive.push(c);
    }
    if (alive.length === 0) clients.delete(key);
    else if (alive.length !== arr.length) clients.set(key, alive);
  }
}

// Liveness sweep timer. Started lazily on first stream creation; never
// stopped in production (one timer for the lifetime of the process).
let livenessSweepTimer: ReturnType<typeof setInterval> | null = null;
function ensureLivenessSweep(): void {
  if (livenessSweepTimer) return;
  livenessSweepTimer = setInterval(timedJob("sse-liveness-sweep", () => {
    try {
      sweepLiveness();
    } catch (e: any) {
      console.log(`[${ts()}] SSE sweep failed: ${e?.message || e}`);
    }
  }), LIVENESS_SWEEP_MS);
  // Don't keep the event loop alive just for the sweep.
  (livenessSweepTimer as any)?.unref?.();
}

// ─────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────

/** 创建 SSE Response 并注册到 clients map。
 *  #507 — pass `opts.node` only for a node's own stream (node token bound to this
 *  alias); such a stream supersedes any older node-scoped stream on the same key. */
export function createSSEStream(
  sessionName: string,
  networkId?: string | null,
  opts: { subscriberUserId?: string; node?: Omit<NodeSubscriberInfo, "connectedAt">; onClose?: () => void; signal?: AbortSignal } = {},
): Response {
  return createStreamForKey(
    clientKey(sessionName, networkId),
    { type: "connected", session: sessionName, network_id: networkId ?? null },
    {
      subscriberUserId: opts.subscriberUserId,
      ...(opts.node ? { node: { ...opts.node, connectedAt: Date.now() } } : {}),
      ...(opts.onClose ? { onClose: opts.onClose } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
  );
}

// ── #507 node identity conflict: at most ONE node-scoped subscriber per key ──
//
// Before #507 every connection on `${networkId}:${alias}` received every push. A
// node directory copied verbatim (same node token, same alias) and started
// elsewhere therefore got every new_task twice — both copies ran it — and either
// copy's shutdown report_status(offline) marked the node offline while the other
// was still connected.
//
// Policy: NEWEST CONNECTION WINS. Measured reconnect path (agent-node connectSSE →
// superviseChild): a restarted process's old socket is closed by the OS, so a
// legit restart never overlaps its own previous stream; an overlap only happens
// with (a) a half-open ghost the Hub has not reaped yet (up to STUCK_CLOSE_MS) or
// (b) a second live copy. In (a) the new connection is the real one — keeping the
// old would park tasks on a dead socket — so the newest must win. In (b) the
// loser reconnects ~1 s later and wins back: the copies flap, which is loud
// (log + node_identity_conflict event + /api/stats/sse) instead of silently
// double-executing. An "only if both alive > N s" rule cannot tell (a) from (b):
// a ghost looks alive to the Hub until it is reaped.
export const SUPERSEDED_REASON = "superseded_by_new_connection";
const REPLACED_REASON = "replaced_by_reconnect";

let nodeConflictListener: ((c: NodeIdentityConflict) => void) | null = null;
let nodeDrainedListener: ((alias: string, networkId: string | null) => void) | null = null;

/** Called for every supersede whose instances are not provably the same process. */
export function onNodeIdentityConflict(cb: ((c: NodeIdentityConflict) => void) | null): void {
  nodeConflictListener = cb;
}

/** Called when the LAST node-scoped subscriber of a key goes away (not when it is
 *  superseded — the newer connection is still there). */
export function onNodeSubscribersDrained(cb: ((alias: string, networkId: string | null) => void) | null): void {
  nodeDrainedListener = cb;
}

function splitClientKey(key: string): { alias: string; networkId: string | null } {
  const i = key.indexOf(":");
  const net = key.slice(0, i);
  return { alias: key.slice(i + 1), networkId: net === "global" ? null : net };
}

function hasLiveNodeClient(key: string): boolean {
  return (clients.get(key) ?? []).some((c) => !c.closed && !!c.node);
}

function notifyNodeDrained(key: string): void {
  if (!nodeDrainedListener) return;
  const { alias, networkId } = splitClientKey(key);
  try { nodeDrainedListener(alias, networkId); } catch (e: any) {
    console.log(`[${ts()}] node drained listener failed: ${e?.message || e}`);
  }
}

/** Is a node-scoped (node-token) subscriber connected on this alias right now? */
export function hasNodeSubscriber(sessionName: string, networkId?: string | null, nodeId?: string): boolean {
  const key = clientKey(sessionName, networkId);
  if (nodeId === undefined) return hasLiveNodeClient(key);
  return (clients.get(key) ?? []).some(c => !c.closed && c.node?.nodeId === nodeId);
}

function noteTaskStream(client: SSEClient, connected: boolean) {
  if (!client.node?.nodeId) return;
  const { alias, networkId } = splitClientKey(client.key);
  streamRevision++;
  if (networkId) {
    const key = JSON.stringify([client.key, client.node.nodeId]);
    const prev = streamObservations.get(key);
    if (!connected) rememberStream(key, { connectedAt: client.node.connectedAt, disconnectedAt: Date.now() });
    else if (prev && "retryUntil" in prev) streamObservations.delete(key);
  }
  daemonStreamChanged({ alias, network_id: networkId, node_id: client.node.nodeId }, connected);
}

/** Keep only `keep` among the node-scoped clients of `key`; close the others with
 *  a final `node_connection_superseded` frame. Dashboard monitors are untouched. */
function enforceSingleNodeSubscriber(key: string, keep: SSEClient): void {
  const arr = clients.get(key);
  if (!arr || !keep.node) return;
  for (const old of arr) {
    if (old === keep || old.closed || !old.node) continue;
    const a = old.node.instanceId, b = keep.node.instanceId;
    const instanceMatch: NodeIdentityConflict["instanceMatch"] = a && b ? (a === b ? "same" : "different") : "unknown";
    const reason = instanceMatch === "same" ? REPLACED_REASON : SUPERSEDED_REASON;
    tryEnqueueBytes(old, old.encoder.encode(`data: ${JSON.stringify({
      type: "node_connection_superseded",
      reason,
      instance_match: instanceMatch,
      // The newer connection's network origin, so the loser's log says WHERE the
      // other copy runs. Never a token.
      by: { instance_id: keep.node.instanceId, remote: keep.node.remote },
    })}\n\n`));
    closeClient(old, reason);
    if (instanceMatch !== "same" && nodeConflictListener) {
      const { alias, networkId } = splitClientKey(key);
      try {
        nodeConflictListener({
          key: printableKey(key), alias, networkId,
          nodeId: keep.node.nodeId ?? old.node.nodeId,
          instanceMatch, superseded: old.node, current: keep.node, at: Date.now(),
        });
      } catch (e: any) {
        console.log(`[${ts()}] node conflict listener failed: ${e?.message || e}`);
      }
    }
  }
  pruneClosed(key);
}

/** #461 — 创建网络级观察者 SSE Response（dashboard 观察第三方流量）。
 *  Shares the exact same registration / backpressure / liveness
 *  machinery as session streams; only the key scheme differs. */
export function createNetworkObserverStream(
  networkId: string,
  opts: {
    subscriberUserId?: string;
    eventFilter?: (event: Record<string, unknown>) => boolean;
    eventTransform?: (event: Record<string, unknown>) => Record<string, unknown>;
    onClose?: () => void;
    signal?: AbortSignal;
  } = {},
): Response {
  return createStreamForKey(
    observerKey(networkId),
    { type: "connected", observer: true, network_id: networkId },
    opts,
  );
}

/** Desktop/user client SSE stream. Keyed by authenticated user_id, not
 *  alias/session, so Desktop does not need to mint a pseudo node token. */
export function createUserEventStream(
  networkId: string,
  userId: string,
  plugins: Record<string, unknown> = {},
  opts: {
    eventTransform?: (event: Record<string, unknown>) => Record<string, unknown>;
    onClose?: () => void;
    signal?: AbortSignal;
  } = {},
): Response {
  return createStreamForKey(
    userKey(networkId, userId),
    { ...plugins, type: "connected", user: true, network_id: networkId, user_id: userId },
    {
      subscriberUserId: userId,
      ...(opts.eventTransform ? { eventTransform: opts.eventTransform } : {}),
      ...(opts.onClose ? { onClose: opts.onClose } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
  );
}

function createStreamForKey(
  key: string,
  initialEvent: Record<string, unknown>,
  opts: {
    subscriberUserId?: string;
    eventFilter?: (event: Record<string, unknown>) => boolean;
    eventTransform?: (event: Record<string, unknown>) => Record<string, unknown>;
    node?: NodeSubscriberInfo;
    onClose?: () => void;
    signal?: AbortSignal;
  } = {},
): Response {
  const encoder = new TextEncoder();
  let client: SSEClient;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      client = {
        controller,
        encoder,
        stuckSince: null,
        closed: false,
        key,
        ...(opts.subscriberUserId ? { subscriberUserId: opts.subscriberUserId } : {}),
        ...(opts.eventFilter ? { eventFilter: opts.eventFilter } : {}),
        ...(opts.eventTransform ? { eventTransform: opts.eventTransform } : {}),
        ...(opts.node ? { node: opts.node } : {}),
        ...(opts.onClose ? { onClose: opts.onClose } : {}),
      };
      if (opts.signal) {
        if (opts.signal.aborted) {
          closeClient(client, "req-aborted-prestart");
          return;
        }
        const onAbort = () => {
          closeClient(client, "req-abort");
          pruneClosed(key);
        };
        opts.signal.addEventListener("abort", onAbort, { once: true });
        client.abortCleanup = () => opts.signal?.removeEventListener("abort", onAbort);
      }

      const presenceUser = isUserStreamClient(client) ? client.subscriberUserId! : null;
      const wasOnline = presenceUser ? isUserOnline(presenceUser) : true;
      if (!clients.has(key)) clients.set(key, []);
      clients.get(key)!.push(client);
      if (presenceUser) touchUserSeen(presenceUser);
      console.log(`[${ts()}] SSE ← ${printableKey(key)} connected (${clients.get(key)!.length} clients)`);
      if (client.node) {
        enforceSingleNodeSubscriber(key, client);
        noteTaskStream(client, true);
      }

      // Send initial connected frame through the backpressure guard so
      // even the first byte respects the contract. Advertise KEEPALIVE_MS
      // (#5986) so clients can adapt their read-idle watchdog when a
      // self-hosted Hub overrides ANET_SSE_KEEPALIVE_MS.
      const connectedPayload = { ...initialEvent, keepalive_ms: KEEPALIVE_MS };
      tryEnqueueBytes(
        client,
        encoder.encode(`data: ${JSON.stringify(connectedPayload)}\n\n`),
        { critical: true },
      );

      // Periodic keepalive doubles as a half-open probe — if the
      // consumer is gone, this enqueue piles bytes in the queue until
      // tryEnqueueBytes catches the ceiling / stuck timeout.
      client.keepaliveTimer = setInterval(() => {
        if (client.closed) {
          if (client.keepaliveTimer) clearInterval(client.keepaliveTimer);
          return;
        }
        const result = tryEnqueueBytes(client, encoder.encode(`: keepalive\n\n`), { critical: true });
        if (result === "ok" && isUserStreamClient(client)) touchUserSeen(client.subscriberUserId!);
        if (result === "dead") {
          // closeClient already cleared the timer; just make sure we
          // also prune from the map.
          pruneClosed(key);
        }
      }, KEEPALIVE_MS);
      (client.keepaliveTimer as any)?.unref?.();

      ensureLivenessSweep();
      // 在线状态的广播放在 connected 帧之后:订阅方先拿到自己的 connected,再看到别人的变化。
      if (presenceUser && !wasOnline) notifyPresence(presenceUser, true);
    },
    cancel() {
      // Consumer side hangup — straightforward path, mark closed and
      // prune. The half-open path goes through closeClient instead.
      if (client) {
        closeClient(client, "cancel");
        pruneClosed(key);
      }
    },
  }, {
    // BYTE-COUNTING strategy. Without this, desiredSize is a chunk
    // counter and the byte-cap below is meaningless (see file header
    // comment #0). highWaterMark=0 means: after enqueuing N bytes, the
    // queue is N bytes over the mark, so `desiredSize === -N`. Pair
    // this with the hard ceiling in tryEnqueueBytes to actually close
    // a half-open consumer at MAX_QUEUE_BACKPRESSURE_BYTES.
    highWaterMark: 0,
    size: (chunk: Uint8Array) => chunk.byteLength,
  });

  return new Response(stream, {
    headers: {
      // #426: explicit charset so legacy Windows clients (PowerShell 5.1's
      // Invoke-RestMethod / Invoke-WebRequest default to ISO-8859-1 when
      // Content-Type omits the charset) decode UTF-8 payloads correctly.
      // Hub itself was already writing clean UTF-8 bytes; the client-side
      // 双重编码样式 mojibake was the header telling the client to guess.
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
    },
  });
}

/** Remove closed entries for one key, drop the map slot if empty. */
function pruneClosed(key: string): void {
  const arr = clients.get(key);
  if (!arr) return;
  const alive = arr.filter((c) => !c.closed);
  if (alive.length === 0) {
    clients.delete(key);
    console.log(`[${ts()}] SSE ✕ ${printableKey(key)} disconnected (0 remaining)`);
  } else if (alive.length !== arr.length) {
    clients.set(key, alive);
  }
}

function rekeyClient(oldSessionName: string, newSessionName: string, networkId?: string | null): number {
  if (!oldSessionName || !newSessionName || oldSessionName === newSessionName) return 0;
  const oldKey = clientKey(oldSessionName, networkId);
  const newKey = clientKey(newSessionName, networkId);
  const oldClients = clients.get(oldKey);
  if (!oldClients || oldClients.length === 0) return 0;

  // Update the cached key on each moved client so later closeClient
  // logs report the right session.
  for (const c of oldClients) c.key = newKey;

  const existing = clients.get(newKey) || [];
  const merged = existing.concat(oldClients);
  clients.set(newKey, merged);
  clients.delete(oldKey);
  console.log(`[${ts()}] SSE ↔ rekey ${oldKey} → ${newKey} (${oldClients.length} clients)`);
  // #507 — a rename can merge two node-scoped streams onto one key; newest wins.
  const nodeClients = merged.filter((c) => !c.closed && c.node);
  if (nodeClients.length) streamRevision++;
  if (nodeClients.length > 1) {
    const newest = nodeClients.reduce((a, b) => (b.node!.connectedAt >= a.node!.connectedAt ? b : a));
    enforceSingleNodeSubscriber(newKey, newest);
  }
  return oldClients.length;
}

eventBus.on("rename-committed", (event: RenameCommittedEvent) => {
  try {
    rekeyClient(event.old_alias, event.new_alias, event.networkId);
  } catch (e: any) {
    console.log(`[${ts()}] SSE rekey failed: ${e?.message || e}`);
  }
});

/** 推送事件给指定 session 的所有 SSE 连接 */
/** 这个 alias 上此刻是否真的有活着的 SSE 订阅者。
 *
 *  这是投递可达性的**实测**，区别于 resolveDeliveryTarget 里那个基于
 *  last_seen_at 的**猜测**。一个安静但连着的会话（例如遵守「停发心跳」
 *  规则的 MCP 会话）在时间戳判据下是 offline，在这里是 true。 */
export function hasSubscribers(sessionName: string, networkId?: string | null): boolean {
  const arr = clients.get(clientKey(sessionName, networkId));
  if (!arr) return false;
  return arr.some((c) => !c.closed);
}

export function pushEvent(sessionName: string, event: Record<string, unknown>, networkId?: string | null): void {
  const key = clientKey(sessionName, networkId ?? (event.network_id as string | null | undefined));
  const arr = clients.get(key);
  if (!arr || arr.length === 0) return;

  const data = `data: ${JSON.stringify(event)}\n\n`;
  // #2363 —— 一次编码，所有订阅者共用同一份字节：150 条连接 × 每秒几十条事件时，
  // 每连接重新 encode 一次会产生大量短命 Uint8Array（实测 150×30/s 时 RSS 峰值 2 GB）。
  const bytes = SHARED_ENCODER.encode(data);
  let needPrune = false;

  for (const c of arr) {
    if (c.closed) {
      needPrune = true;
      continue;
    }
    const result = tryEnqueueBytes(c, bytes);
    if (result === "dead") needPrune = true;
  }

  if (needPrune) pruneClosed(key);
}

/** #5990 — 推轻量门铃事件给某网络里所有在线节点会话 SSE 连接（排除 observer/user 通道）。
 *  一次 UTF-8 编码共用所有连接（同 #2363），返回实际触达的会话数。 */
export function pushEventToNetworkSessions(
  networkId: string | null | undefined,
  event: Record<string, unknown>,
): number {
  if (!networkId) return 0;
  const prefix = `${networkId}:`;
  const data = `data: ${JSON.stringify({ ...event, network_id: networkId })}\n\n`;
  const bytes = SHARED_ENCODER.encode(data);
  let deliveredSessions = 0;
  const keysToPrune: string[] = [];

  for (const [key, arr] of clients) {
    if (!key.startsWith(prefix)) continue;
    let sessionDelivered = false;
    let needPrune = false;
    for (const c of arr) {
      if (c.closed) {
        needPrune = true;
        continue;
      }
      const result = tryEnqueueBytes(c, bytes);
      if (result === "dead") {
        needPrune = true;
      } else if (result === "ok") {
        sessionDelivered = true;
      }
    }
    if (sessionDelivered) deliveredSessions++;
    if (needPrune) keysToPrune.push(key);
  }

  for (const key of keysToPrune) pruneClosed(key);
  return deliveredSessions;
}

/** #5990 — 统计某网络当前在线的节点会话数（至少有一条未关闭 SSE 连接的会话键，排除 observer/user 通道）。 */
export function countNetworkSessionSubscribers(networkId: string | null | undefined): number {
  if (!networkId) return 0;
  const prefix = `${networkId}:`;
  let count = 0;
  for (const [key, arr] of clients) {
    if (!key.startsWith(prefix)) continue;
    if (arr.some((c) => !c.closed)) count++;
  }
  return count;
}

/** #461 — 推送网络级摘要事件给该网络的所有观察者连接。
 *
 *  Callers pass ROUTING METADATA ONLY (task_id / from / to / status /
 *  priority / message_id) — never task or reply content. The event is
 *  stamped with `network_id` + `scope: "network"` here so observers can
 *  always tell which network the event belongs to and that it came from
 *  the observer stream rather than their personal channel.
 *
 *  No-op when networkId is falsy: legacy null-network traffic has no
 *  observer stream (the route requires an explicit network id). */
export function pushNetworkObserverEvent(
  networkId: string | null | undefined,
  event: Record<string, unknown>,
): void {
  if (!networkId) return;
  const key = observerKey(networkId);
  const arr = clients.get(key);
  if (!arr || arr.length === 0) return;

  const data = `data: ${JSON.stringify({ ...event, network_id: networkId, scope: "network" })}\n\n`;
  const bytes = SHARED_ENCODER.encode(data); // #2363：一次编码，所有 observer 共用
  let needPrune = false;

  for (const c of arr) {
    if (c.closed) {
      needPrune = true;
      continue;
    }
    if (c.eventFilter) {
      let pass = false;
      try { pass = c.eventFilter(event); } catch { pass = false; }
      if (!pass) continue;
    }
    let payloadBytes = bytes;
    if (c.eventTransform) {
      try {
        const transformed = c.eventTransform(event);
        if (transformed !== event) {
          payloadBytes = SHARED_ENCODER.encode(`data: ${JSON.stringify({ ...transformed, network_id: networkId, scope: "network" })}\n\n`);
        }
      } catch { /* keep default payload on transform error */ }
    }
    const result = tryEnqueueBytes(c, payloadBytes);
    if (result === "dead") needPrune = true;
  }

  if (needPrune) pruneClosed(key);
}

/** Push an event to every active Desktop/web client for one user in one
 *  network. No-op for falsy network/user ids; auth must be enforced by
 *  the caller before invoking this helper. */
/** 这个用户此刻是否真的有活着的 SSE 订阅者。
 *
 *  与 alias 版 `hasSubscribers` 同形状：投递可达性的**实测**，
 *  调用方据此把「送到了」和「没人听」区分开，而不是一律报成功。 */
export function hasUserSubscribers(
  networkId: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  if (!networkId || !userId) return false;
  const arr = clients.get(userKey(networkId, userId));
  if (!arr) return false;
  return arr.some((c) => !c.closed);
}

export function pushUserEvent(
  networkId: string | null | undefined,
  userId: string | null | undefined,
  event: Record<string, unknown>,
): void {
  if (!networkId || !userId) return;
  const key = userKey(networkId, userId);
  const arr = clients.get(key);
  if (!arr || arr.length === 0) return;

  const data = `data: ${JSON.stringify({ ...event, network_id: networkId, user_id: userId, scope: "user" })}\n\n`;
  const bytes = SHARED_ENCODER.encode(data); // #2363 同 pushEvent：一次编码共用
  let needPrune = false;

  for (const c of arr) {
    if (c.closed) {
      needPrune = true;
      continue;
    }
    let payloadBytes = bytes;
    if (c.eventTransform) {
      try {
        const transformed = c.eventTransform(event);
        if (transformed !== event) {
          payloadBytes = SHARED_ENCODER.encode(`data: ${JSON.stringify({ ...transformed, network_id: networkId, user_id: userId, scope: "user" })}\n\n`);
        }
      } catch { /* keep default payload on transform error */ }
    }
    const result = tryEnqueueBytes(c, payloadBytes);
    if (result === "dead") needPrune = true;
  }

  if (needPrune) pruneClosed(key);
}

// ── 人类成员在线状态(人员列表的在线点)──────────────────────────────────
// 判据就是上面这张用户流(/events/users/me)注册表:此刻有活着的用户流 = 在线。按**用户**算,
// 不按网络 —— 桌面端同一时刻只连当前网络的用户流,按网络算会把正在别的网络里的人画成离线。
// last_seen 只在内存:连上、每次 keepalive 成功、断开时刷新。Hub 重启后清空(未知 = null,
// 调用方不要把 null 画成「很久以前」)。

const userLastSeen = new Map<string, number>();
let presenceListener: ((userId: string, online: boolean, lastSeenAt: string | null) => void) | null = null;

function isUserStreamClient(client: SSEClient): boolean {
  return !!client.subscriberUserId && client.key.startsWith(USER_KEY_PREFIX);
}

function touchUserSeen(userId: string): void {
  userLastSeen.set(userId, Date.now());
}

function isUserOnline(userId: string): boolean {
  for (const [key, arr] of clients) {
    if (!key.startsWith(USER_KEY_PREFIX)) continue;
    if (arr.some((c) => !c.closed && c.subscriberUserId === userId)) return true;
  }
  return false;
}

function lastSeenIso(userId: string): string | null {
  const ms = userLastSeen.get(userId);
  return ms === undefined ? null : new Date(ms).toISOString();
}

function notifyPresence(userId: string, online: boolean): void {
  if (!presenceListener) return;
  try {
    presenceListener(userId, online, lastSeenIso(userId));
  } catch (e: any) {
    console.log(`[${ts()}] presence listener failed: ${e?.message || e}`);
  }
}

/** 用户的第一条用户流连上 / 最后一条断开时回调(server.ts 用它向同网络成员推 member_presence)。 */
export function onUserPresenceChange(cb: ((userId: string, online: boolean, lastSeenAt: string | null) => void) | null): void {
  presenceListener = cb;
}

/** 一批用户此刻的在线状态。鉴权由调用方负责。 */
export function getUserPresence(userIds: readonly string[]): Map<string, { online: boolean; last_seen_at: string | null }> {
  const online = new Set<string>();
  for (const [key, arr] of clients) {
    if (!key.startsWith(USER_KEY_PREFIX)) continue;
    for (const c of arr) if (!c.closed && c.subscriberUserId) online.add(c.subscriberUserId);
  }
  const out = new Map<string, { online: boolean; last_seen_at: string | null }>();
  for (const uid of userIds) out.set(uid, { online: online.has(uid), last_seen_at: lastSeenIso(uid) });
  return out;
}

/** 推给某网络里所有连着用户流的人(可排除一个)。鉴权由调用方负责。 */
export function pushUserEventToNetwork(networkId: string, event: Record<string, unknown>, exceptUserId?: string): number {
  const prefix = `${USER_KEY_PREFIX}${networkId}:`;
  const recipients: string[] = [];
  for (const key of clients.keys()) {
    if (!key.startsWith(prefix)) continue;
    const uid = key.slice(prefix.length);
    if (uid && uid !== exceptUserId) recipients.push(uid);
  }
  for (const uid of recipients) pushUserEvent(networkId, uid, event);
  return recipients.length;
}

/**
 * 多用户 Agent 权限:某用户在某网络的授权 / 成员资格变了,断开他在这个网络里**订阅时带了身份**
 * 的流(网络观察流、用户流),客户端重连时按新权限重新鉴权。返回断开的条数。
 * Agent 频道(/events/<alias>)受限成员本来就订阅不了,不需要这里处理。
 */
export function closeUserStreamsInNetwork(networkId: string, userId: string): number {
  let closed = 0;
  for (const key of [observerKey(networkId), userKey(networkId, userId)]) {
    const arr = clients.get(key);
    if (!arr) continue;
    for (const c of arr) {
      if (!c.closed && c.subscriberUserId === userId) {
        closeClient(c, "access-changed");
        closed++;
      }
    }
    pruneClosed(key);
  }
  return closed;
}

/** Revocation follows the subscriber, including observers outside their memberships. */
export function closeAllUserStreams(userId: string): number {
  let closed = 0;
  for (const [key, group] of clients) {
    let changed = false;
    for (const c of group) {
      if (!c.closed && c.subscriberUserId === userId) {
        closeClient(c, "session-revoked");
        changed = true;
        closed++;
      }
    }
    if (changed) pruneClosed(key);
  }
  return closed;
}

export function __resetSSEClientsForTest(): void {
  for (const arr of clients.values()) {
    for (const c of arr) closeClient(c, "reset-for-test");
  }
  clients.clear();
  streamObservations.clear();
  streamRevision++;
  userLastSeen.clear();
  if (livenessSweepTimer) {
    clearInterval(livenessSweepTimer);
    livenessSweepTimer = null;
  }
}

/** 获取当前 SSE 连接统计 */
export function getSSEStats(): { total: number; sessions: Record<string, number> } {
  let total = 0;
  const sessions: Record<string, number> = {};
  for (const [name, arr] of clients) {
    const alive = arr.filter((c) => !c.closed);
    if (alive.length === 0) continue;
    sessions[printableKey(name)] = alive.length;
    total += alive.length;
  }
  return { total, sessions };
}

// Test hooks — exported so the test file can simulate half-open / stuck
// consumers without spinning up a real TCP socket.
export const __SSE_INTERNALS_FOR_TEST = {
  tryEnqueueBytes,
  sweepLiveness,
  closeClient,
  MAX_QUEUE_BACKPRESSURE_BYTES,
  COALESCE_AT_BYTES,
  degradedDropCount: sseDegradedDropCount,
  STUCK_CLOSE_MS,
  KEEPALIVE_MS,
  LIVENESS_SWEEP_MS,
  clientsMap: clients,
};
