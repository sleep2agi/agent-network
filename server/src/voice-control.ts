// Live, human-originated voice commands. A request is never placed in the general
// inbox: an old client, a restart or an offline worker cannot replay it on a new turn.
import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { isAgentRestricted } from "./agent-access.js";
import { getUserNetworkRole } from "./auth.js";
import { readSessionControlBody, readSessionControlCredential, isHumanCredential, resolveSessionControlNodeCaller } from "./node-session-control.js";
import { pushEvent } from "./push.js";

// #6563 — Zero-node-upgrade live voice-call oral-confirmation protocol.
// Projected only into `get_inbox` delivery for authenticated voice-call tasks
// (`auth_origin === "user" && voice_call === true`), while `tasks.content` and
// `inbox.content` in DB stay 100% pure user speech for `/api/tasks` & chat UI.
export const VOICE_CALL_PROTOCOL_HEADER = "[实时语音通话模式]";
export const VOICE_CALL_PROTOCOL_END = "[/实时语音通话模式]";
export const VOICE_CALL_PROTOCOL_BLOCK =
  `${VOICE_CALL_PROTOCOL_HEADER}\n` +
  `用户正在实时语音通话中等待口语播报：\n` +
  `1. 请在 1-3 秒内优先用自然口语直接回复（前 1-3 句 ≤120 字），不要使用 Markdown、代码块、列表符号或链接。\n` +
  `2. 涉及耗时命令、改代码、发版、删除或派单前，先用 1 句简短口语向用户确认（如“需要我先查一下再改吗？”），未确认前不要直接跑长命令。\n` +
  `3. 用户口头确认后，先给一句简短口语应答（如“好的，我马上查”），再执行操作。\n` +
  `${VOICE_CALL_PROTOCOL_END}`;
const VOICE_CALL_PROTOCOL_PREFIX = `${VOICE_CALL_PROTOCOL_BLOCK}\n\n`;

export function isAuthenticatedVoiceCallMeta(meta: unknown): boolean {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const record = meta as Record<string, unknown>;
  return record.auth_origin === "user" && record.voice_call === true;
}

export function formatVoiceCallInboxContent(content: string, meta: unknown): string {
  if (!isAuthenticatedVoiceCallMeta(meta)) return content;
  if (content.startsWith(VOICE_CALL_PROTOCOL_PREFIX)) return content;
  return `${VOICE_CALL_PROTOCOL_PREFIX}${content}`;
}

export function stripVoiceCallProtocol(text: string): string {
  return text.startsWith(VOICE_CALL_PROTOCOL_PREFIX)
    ? text.slice(VOICE_CALL_PROTOCOL_PREFIX.length)
    : text;
}

const ID = /^[\w.:-]{1,200}$/;
const valid = (v: unknown): v is string => typeof v === "string" && ID.test(v);
const response = (status: number, result: string) =>
  Response.json({ ok: result === "applied", result }, { status, headers: { "cache-control": "no-store" } });
export type VoiceControlBinding = { taskId: string; net: string; node: string; alias: string; token: string; user: string };
export type VoiceControlBinder = (binding: VoiceControlBinding) => boolean;
type Binding = VoiceControlBinding;
type Call = Binding & { expires: number; used: Set<string>; pending?: string };
type Pending = {
  call: Call; expires: number; thread: string; turn: string; operation: "steer" | "interrupt";
  text: string; claimant?: string; finish(result: "applied" | "changed" | "unknown"): void;
};

function allowed(c: Binding, turn?: { thread: string; turn: string }): boolean {
  const human = readSessionControlCredential(c.token);
  if (!isHumanCredential(human) || human.user_id !== c.user || isAgentRestricted(c.user, c.net)) return false;
  const role = getUserNetworkRole(c.user, c.net);
  if (role !== "owner" && role !== "admin" && role !== "member") return false;
  const row = db.get<{ consumed_at: string | null; thread_id: string | null; turn_id: string | null; config_snapshot: string | null }>(
    `SELECT t.consumed_at,t.thread_id,t.turn_id,n.config_snapshot FROM tasks t JOIN nodes n
      ON n.network_id=t.network_id AND n.node_id=t.to_node_id
      WHERE t.task_id=?1 AND t.network_id=?2 AND t.to_node_id=?3 AND t.to_name=?4 AND n.owner_user_id=?5
        AND t.from_node_id IS NULL AND t.status IN ('created','delivered','acked','running')
        AND (t.expires_at IS NULL OR t.expires_at>datetime('now'))`, c.taskId, c.net, c.node, c.alias, c.user);
  if (!row || (turn && (!row.consumed_at || row.thread_id !== turn.thread || row.turn_id !== turn.turn))) return false;
  try { return JSON.parse(row.config_snapshot ?? "{}")?.voice_control_v1 === true; }
  catch { return false; }
}

export function createVoiceControlRelay(notify: typeof pushEvent = pushEvent, windowMs = 8000) {
  const calls = new Map<string, Call>();
  const pending = new Map<string, Pending>();

  // Called only after the authenticated voice dispatch committed. Never infer
  // ownership from arbitrary task metadata, a username or an alias.
  function bind(b: Binding): boolean {
    const now = Date.now();
    for (const [id, c] of calls) if (c.expires <= now && !c.pending) calls.delete(id);
    if (calls.has(b.taskId) || calls.size >= 4096) return false;
    // The task has already been dispatched. A capability lookup failure
    // disables only live control and must not invalidate the send receipt.
    try { if (!allowed(b)) return false; } catch { return false; }
    calls.set(b.taskId, { ...b, used: new Set(), expires: now + 30 * 60_000 });
    return true;
  }

  async function handle(req: Request, path: string, token: string): Promise<Response> {
    const body = await readSessionControlBody(req);
    if (!body) return response(400, "invalid");
    if (path === "/api/voice/control") {
      const { task_id, node_id, network_id, thread_id, turn_id, operation, text = "", request_id } = body;
      if (!valid(task_id) || !valid(request_id) || !valid(thread_id) || !valid(turn_id) ||
          (operation !== "steer" && operation !== "interrupt") || typeof text !== "string" ||
          (operation === "steer" ? !text.trim() || text.length > 1200 : text !== "")) return response(400, "invalid");
      const call = calls.get(task_id);
      if (!call || call.node !== node_id || call.net !== network_id || call.token !== token ||
          call.expires <= Date.now() || !allowed(call, { thread: thread_id, turn: turn_id })) return response(409, "changed");
      if (call.used.has(request_id)) return response(409, "duplicate");
      if (call.pending || call.used.size >= 32 || pending.size >= 256) return response(409, "busy");
      const id = randomUUID();
      call.used.add(request_id);
      call.pending = id;
      return new Promise<Response>(resolve => {
        const finish: Pending["finish"] = result => {
          if (call.pending !== id) return;
          pending.delete(id);
          delete call.pending;
          clearTimeout(timer);
          req.signal.removeEventListener("abort", abandon);
          resolve(response(result === "applied" ? 200 : result === "unknown" ? 202 : 409, result));
        };
        const abandon = () => finish(pending.get(id)?.claimant ? "unknown" : "changed");
        const timer = setTimeout(abandon, windowMs);
        pending.set(id, { call, operation, text: text.trim(), thread: thread_id, turn: turn_id,
          expires: Date.now() + windowMs, finish });
        if (req.signal.aborted) { abandon(); return; }
        req.signal.addEventListener("abort", abandon, { once: true });
        try { notify(call.alias, { type: "voice_control", request_id: id }, call.net); }
        catch { abandon(); }
      });
    }
    const id = body.request_id;
    const entry = valid(id) ? pending.get(id) : undefined;
    const worker = resolveSessionControlNodeCaller(token);
    if (!worker || !entry || entry.expires <= Date.now() || worker.node_id !== entry.call.node ||
        worker.network_id !== entry.call.net || worker.owner_user_id !== entry.call.user) return response(403, "unavailable");

    if (path === "/api/voice/control/claim") {
      if (entry.claimant) return response(409, "claimed");
      if (entry.call.expires <= Date.now() || !allowed(entry.call, entry)) { entry.finish("changed"); return response(409, "changed"); }
      entry.claimant = token;
      const payload = { ok: true, request_id: id, task_id: entry.call.taskId, thread_id: entry.thread,
        turn_id: entry.turn, text: entry.text, operation: entry.operation, valid_ms: entry.expires - Date.now() };
      entry.text = "";
      return Response.json(payload, { headers: { "cache-control": "no-store" } });
    }
    // An interrupted task may already have ended. Accept only the exact worker
    // that claimed it, and never infer an acknowledgement from an SSE delivery.
    if (path !== "/api/voice/control/ack" || entry.claimant !== token ||
        !["applied", "changed", "unknown"].includes(String(body.result))) return response(403, "unavailable");
    entry.finish(body.result === "applied" ? "applied" : body.result === "changed" ? "changed" : "unknown");
    return Response.json({ ok: true });
  }
  return { bind, handle };
}
