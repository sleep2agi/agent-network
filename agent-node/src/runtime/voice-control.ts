import type { SessionControlPin } from "./session-control-bridge.js";
import type { CodexAppServerRuntimeSession } from "./codex-app-server/runtime.js";

type Session = Pick<CodexAppServerRuntimeSession, "isRunning" | "steerActiveTurn"> & {
  bridge: {
    ownsLiveTask(task: string, thread: string, turn: string): boolean;
    hasTimedOutActiveTurn?: () => boolean;
  };
};
type Deps = {
  pin: SessionControlPin;
  session(): Session | null | undefined;
  interrupt(): Promise<{ ok: boolean; interrupted?: boolean }>;
  now?: () => number;
};

const id = (v: unknown): v is string => typeof v === "string" && /^[\w.:-]{1,200}$/.test(v);
const ROOT = "/api/voice/control";

// SSE contains an opaque, single-use doorbell only. All parameters come back
// on the node's authenticated channel, never from an event or chat content.
export async function receiveVoiceControl(requestId: unknown, deps: Deps): Promise<void> {
  if (!id(requestId)) return;
  const { pin } = deps;
  const now = deps.now ?? Date.now;
  const start = now();
  const command = await pin.post(ROOT + "/claim", { request_id: requestId });
  if (!command?.ok || command.request_id !== requestId) return;
  const { operation, text, task_id, thread_id, turn_id, valid_ms } = command;
  const session = deps.session();
  const matches = () => {
    pin.checkpoint();
    return Number.isFinite(valid_ms) && now() < start + Math.min(valid_ms, 8000) &&
      id(task_id) && id(thread_id) && id(turn_id) && session?.isRunning === true &&
      session === deps.session() && session.bridge.ownsLiveTask(task_id, thread_id, turn_id);
  };
  let result: "changed" | "applied" | "unknown" = "changed";
  try {
    if (session && matches()) {
      if (operation === "interrupt" && text === "") {
        const out = await deps.interrupt();
        if (out.ok && out.interrupted === true) result = "applied";
        else if (!out.ok) result = "unknown";
      } else if (operation === "steer" && session.steerActiveTurn && !session.bridge.hasTimedOutActiveTurn?.() && typeof text === "string" && text.trim() && text.length <= 1200) {
        const out = await session.steerActiveTurn(text, (thread, turn) =>
          thread === thread_id && turn === turn_id && matches());
        if (out.ok && out.delivered === "steer" && out.turnId === turn_id) result = "applied";
        else if (out.delivered === "failed") result = "unknown";
      }
    }
  } catch { result = "unknown"; }
  await pin.post(ROOT + "/ack", { request_id: requestId, result });
}
