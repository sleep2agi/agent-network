// Read-only reachability from a host supervisor. In-flight requests are local to the
// Hub serving the SSE connection. No Vault access, model name, route path or DB writes.
import { randomUUID } from 'node:crypto';
import { hostSupervisorIdentityRows } from './host-supervisor-identity.js';
import { parseDbTimestampMs } from './db-timestamp.js';
import { hasNodeSubscriber, pushEvent } from './push.js';
import { ProbeAckPayloadSchema, type ProbeAckPayload } from './probe-validate.js';

export const PROVIDER_REACHABILITY = 'provider_reachability_v1';
type Identity = { networkId: string; daemonNodeId: string };
type Result = { ok: false; error: string } | {
  ok: true;
  source: 'daemon';
  daemon_node_id: string;
  status: string;
  latency_ms: number;
  http_status: number | null;
};
type Pending = Identity & {
  origin: string;
  claimed: boolean;
  finish: (result: Result) => void;
};
const pending = new Map<string, Pending>();
const MAX_OUTSTANDING = 64;
const belongs = (a: Identity, b: Identity) => a.networkId === b.networkId && a.daemonNodeId === b.daemonNodeId;
const error = (code: string) => ({ ok: false as const, error: code });

export function claimReachability(id: string, caller: Identity) {
  const task = pending.get(id);
  if (!task || task.claimed || !belongs(task, caller)) return error('probe_request_unavailable');
  task.claimed = true;
  return { ok: true, kind: PROVIDER_REACHABILITY, probe_id: id, origin: task.origin };
}

export function completeReachability(ack: ProbeAckPayload, caller: Identity) {
  if (!ProbeAckPayloadSchema.safeParse(ack).success) return error('invalid_probe_ack');
  const task = pending.get(ack.probe_id);
  if (!task?.claimed || !belongs(task, caller)) return error('probe_request_unavailable');
  if (ack.raw_status_code === undefined && !['timeout', 'network_error', 'tls_error',
    'probe_resolve_unsafe_ip', 'probe_target_forbidden'].includes(ack.status)) {
    return error('invalid_probe_ack');
  }
  // An HTTP response confirms transport only. A 401 on this keyless request says
  // nothing about the saved credential. Never update Hub verification or bindings.
  task.finish({
    ok: true, source: 'daemon', daemon_node_id: caller.daemonNodeId,
    status: ack.raw_status_code !== undefined ? 'http' : ack.status,
    latency_ms: ack.latency_ms, http_status: ack.raw_status_code ?? null,
  });
  return { ok: true };
}

export async function checkDaemonRoute(
  target: Identity, origin: string, signal: AbortSignal,
): Promise<Result> {
  const { networkId, daemonNodeId } = target;
  const rows = hostSupervisorIdentityRows(
    'SELECT node_id, alias, network_id, owner_user_id, config_snapshot FROM nodes WHERE network_id = ?1',
    [networkId],
  );
  const node = rows.find(n => n.node_id === daemonNodeId);
  if (!node) return error('daemon_not_found');
  let snapshot;
  try { snapshot = JSON.parse(node.config_snapshot); }
  catch { return error('daemon_not_found'); }
  if (snapshot?.role !== 'host_supervisor') return error('daemon_not_found');
  const seen = node.session_last_seen ? parseDbTimestampMs(node.session_last_seen) : NaN;
  if (!Number.isFinite(seen) || Date.now() - seen > 300_000 || !hasNodeSubscriber(node.alias, networkId)) {
    return error('daemon_offline');
  }
  if (snapshot.daemon_capabilities?.provider_reachability !== PROVIDER_REACHABILITY) {
    return error('daemon_probe_unsupported');
  }
  if (pending.size >= MAX_OUTSTANDING || [...pending.values()].some(item => belongs(item, target))) {
    return error('daemon_probe_busy');
  }
  if (signal.aborted) return error('daemon_probe_cancelled');
  const id = 'reach_' + randomUUID();
  return new Promise<Result>((resolve) => {
    const finish = (result: Result) => {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      resolve(result);
    };
    const cancel = () => finish(error('daemon_probe_cancelled'));
    const timer = setTimeout(() => finish(error('daemon_probe_no_reply')), 12_000);
    pending.set(id, { ...target, origin, claimed: false, finish });
    signal.addEventListener('abort', cancel, { once: true });
    try { pushEvent(node.alias, { type: 'probe_provider', probe_id: id }, networkId); }
    catch { finish(error('daemon_offline')); }
  });
}
