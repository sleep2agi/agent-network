/** A narrow control request, never a general prompt or an authorization. */
type Row = {
  task_id?: string; network_id?: string; from_node_id?: string | null; from_name?: string;
  to_node_id?: string; status?: string; meta_json?: string | null; expires_at?: string;
  content?: string; runtime_submitted_at?: string; consumed_at?: string;
  queue?: { version?: number; phase?: string; deadline_at?: string; outcome?: string };
};

export function progressTarget(row: { type?: string; content?: unknown }): string | null {
  if (row.type !== "task" || typeof row.content !== "string" || row.content.length > 225) return null;
  return /^\/(?:anet-status|进度)[ \t]+([a-zA-Z0-9_-]{1,200})$/.exec(row.content.trim())?.[1] ?? null;
}

function origin(row: Row) {
  // The Hub omits metadata on plain send_task requests. The immutable
  // sender node ID is server-resolved. A bare user name alone never suffices.
  if (!row.meta_json) return row.from_node_id ? "node" : undefined;
  try { return JSON.parse(row.meta_json)?.auth_origin; } catch { return undefined; }
}

const unavailable = "无法核实这条任务的进度。请检查任务编号、发送账号和接收节点。";
const active = new Set(["created", "delivered", "acked", "running"]);
function describe(row: Row): string {
  const q = row.queue?.version === 1 ? row.queue : undefined;
  if (row.status === "expired") return "任务已过期。";
  if (row.status === "cancelled") return "任务已取消。";
  if (row.status === "replied" || row.status === "completed") return "任务已有回复，请查看原消息。";
  if (row.status === "failed" && q?.phase !== "not_started") return "任务失败，请检查原任务后再决定是否重试。";
  if (row.status !== "failed" && !active.has(row.status ?? "")) return unavailable;
  if (row.consumed_at) return "模型已开始处理，尚未收到最终结果。";
  if (row.runtime_submitted_at) return "已提交给运行时，正在确认是否开始。";
  if (q?.phase === "not_started") {
    if (q.outcome === "transferred") return "原任务未执行，已转交。请查看新任务。";
    if (q.outcome === "requeued") return "原任务未执行，已重新发送。请查看新任务。";
    return "节点确认未开始，原消息已保留，不会自动重发。";
  }
  if (q && ["waiting", "delayed", "attention"].includes(q.phase ?? "") && Date.parse(q.deadline_at ?? "") > Date.now()) {
    return "节点仍在排队处理这条任务，尚未收到开工回执。";
  }
  return "尚未核实是否开工，请先不要重发。";
}

/** The only data dependency is a scoped Hub lookup. No result, prompt, alias,
 * model output, token or mutable task field is ever copied into a response. */
export async function readProgress(ctx: {
  network: string; node?: string | null; sender: string; queryId: string;
  query: Row | undefined; targetId: string;
  lookup: (taskId: string) => Promise<Row | undefined>;
}): Promise<string> {
  const { network, node, query, sender, queryId, targetId } = ctx;
  if (!node || !network || !sender || !queryId || queryId === targetId || !query ||
      query.task_id !== queryId || query.to_node_id !== node || query.network_id !== network ||
      query.from_name !== sender || !active.has(query.status ?? "") ||
      progressTarget({ type: "task", content: query.content }) !== targetId) return unavailable;
  if (query.expires_at && !(Date.parse(query.expires_at.includes("T") ? query.expires_at : query.expires_at.replace(" ", "T") + "Z") > Date.now())) return unavailable;
  const who = origin(query);
  if (query.from_node_id ? who !== "node" || query.from_node_id === node : who !== "user") return unavailable;
  try {
    const target = await ctx.lookup(targetId);
    if (!target || target.task_id !== targetId || target.network_id !== network ||
        target.to_node_id !== node || target.from_name !== sender ||
        target.from_node_id !== query.from_node_id || who !== origin(target)) return unavailable;
    return describe(target);
  } catch { return unavailable; }
}
