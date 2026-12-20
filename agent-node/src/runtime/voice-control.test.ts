import { expect, test } from "bun:test";
import { createSessionControlPin } from "./session-control-bridge.js";
import { createCodexClientSteerController } from "./codex-app-server/client-steer.js";
import { receiveVoiceControl } from "./voice-control.js";

async function attempt(change: Record<string, unknown>, elapsed = 120, owned = true, interrupt = true) {
  let now = 1;
  let result: string | undefined;
  let stops = 0;
  const steers: string[] = [];
  const ctrl = createCodexClientSteerController({
    isSessionRunning: () => true, getThreadId: () => "thread-A", getActiveOwnedTurnId: () => "A", getExternalActiveTurnId: () => null,
    requestTurnSteer: async p => { steers.push(p.input[0].text); return { turnId: p.expectedTurnId }; },
  });
  ctrl.noteOwnedTurnActive("A", owned);
  const session = {
    isRunning: true, steerActiveTurn: ctrl.steerActiveTurn,
    bridge: { ownsLiveTask: (task: string, thread: string, turn: string) => task === "1" && thread === "thread-A" && turn === "A" },
  };
  const pin = createSessionControlPin({
    hubUrl: "https://hub.invalid", token: "ntok_test", nodeId: "n1", networkId: "net", epoch: 4,
    currentToken: () => "ntok_test", currentEpoch: () => 4, signal: new AbortController().signal,
    fetch: (async (url: string, opts: RequestInit) => {
      const payload = JSON.parse(String(opts.body));
      expect(payload.request_id).toBe("request-A");
      expect(opts.redirect).toBe("error");
      if (url.endsWith("/claim")) {
        now += elapsed;
        return Response.json({ ok: true, operation: "steer", task_id: "1", thread_id: "thread-A", turn_id: "A",
          request_id: payload.request_id, valid_ms: 5000, text: "last run only", ...change });
      }
      expect(url).toBe("https://hub.invalid/api/voice/control/ack");
      result = payload.result;
      return Response.json({ ok: true });
    }) as unknown as typeof fetch,
  });
  await receiveVoiceControl("request-A", { pin, session: () => session, now: () => now,
    interrupt: async () => { stops++; return { ok: interrupt, interrupted: interrupt }; } });
  return { steers, stops, result };
}

test("a live voice instruction reaches exactly one owned human turn", async () => {
  expect(await attempt({})).toEqual({ steers: ["last run only"], stops: 0, result: "applied" });
  for (const mismatch of [{ turn_id: "B" }, { thread_id: "other" }, { task_id: "2" }, { text: "" }]) {
    expect(await attempt(mismatch)).toEqual({ steers: [], stops: 0, result: "changed" });
  }
  expect((await attempt({}, 5100)).steers).toHaveLength(0);
  expect((await attempt({}, 20, false)).steers).toHaveLength(0);
});

test("a stop must target the same delivery, expire promptly and require affirmative runtime receipt", async () => {
  const cmd = { operation: "interrupt", text: "" };
  expect(await attempt(cmd)).toEqual({ steers: [], stops: 1, result: "applied" });
  expect((await attempt({ ...cmd, task_id: "B" })).stops).toBe(0);
  expect((await attempt(cmd, 5000)).stops).toBe(0);
  expect((await attempt(cmd, 50, true, false)).result).toBe("unknown");
});
