// #3827. Only a node's own authenticated SSE stream carries its create
// doorbell. HTTP heartbeat, dashboard listeners and network observers do
// not prove that it is listening. Keep this ephemeral, like the streams.
type Daemon = { node_id: string; alias: string; network_id: string | null };
type Observation = { alias: string; network: string; missingSince: number | null };
const tracked = new Map<string, Observation>();
const LIMIT = 8192;
export const DAEMON_RECONNECT_GRACE_MS = 120_000;

function same(d: Daemon, previous: Observation | undefined): previous is Observation {
  return previous?.alias === d.alias && previous.network === d.network_id;
}

/** Enrol only after a successful, authenticated daemon report. Heartbeats
 * while disconnected must not keep extending the reconnect grace period. */
export function observeDaemonReport(d: Daemon, connected: boolean, now = performance.now()): void {
  if (!d.network_id || !d.node_id || !d.alias) return;
  const prev = tracked.get(d.node_id);
  const since = same(d, prev) ? prev.missingSince : null;
  tracked.delete(d.node_id);
  if (tracked.size >= LIMIT) tracked.delete(tracked.keys().next().value!);
  tracked.set(d.node_id, {
    alias: d.alias, network: d.network_id, missingSince: connected ? null : since ?? now,
  });
}

export function daemonStreamChanged(d: Daemon, connected: boolean, now = performance.now()): void {
  const prev = tracked.get(d.node_id);
  if (same(d, prev)) prev.missingSince = connected ? null : prev.missingSince ?? now;
}

// Do not overwrite an explicit local block (missing CLI etc.), and do
// not treat pre-capability daemons or unknown observations as disconnected.
export function daemonUnreachable(d: Daemon, canCreate: unknown, now = performance.now()): boolean {
  const row = tracked.get(d.node_id);
  return canCreate === true && same(d, row) && row.missingSince !== null
    && now - row.missingSince >= DAEMON_RECONNECT_GRACE_MS;
}

// MCP list and clone also receive the node's stored snapshot. Return
// only the capability and the Hub's own reason, never raw snapshot data.
export function daemonCreateStatus(d: Daemon, snapshot: unknown): {
  can_create_nodes?: boolean; create_nodes_blocked_reason?: "daemon_unreachable";
} {
  if (typeof snapshot === "string") {
    try { snapshot = JSON.parse(snapshot); } catch { return {}; }
  }
  const s = snapshot as { role?: unknown; daemon_capabilities?: { can_create_nodes?: unknown } } | null;
  const ability = s?.daemon_capabilities?.can_create_nodes;
  if (s?.role !== "host_supervisor" || typeof ability !== "boolean") return {};
  if (daemonUnreachable(d, ability)) return { can_create_nodes: false, create_nodes_blocked_reason: "daemon_unreachable" };
  return { can_create_nodes: ability };
}
