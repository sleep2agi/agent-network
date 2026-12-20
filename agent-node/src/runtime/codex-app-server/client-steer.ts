// #6162 PR A — Client-initiated `turn/steer` controller for `codex-app-server`.
//
// Pure, standalone state machine that sits alongside `CodexAppServerBridge`
// inside `runtime/codex-app-server/`:
//   1. Tracks whether the active Codex turn is human/Dashboard-owned (or a
//      verified human TUI external turn) vs. a non-human machine/scheduled turn.
//   2. Enforces strict mutual exclusion against `turn/interrupt` so stopping a
//      turn always wins and never races a concurrent `turn/steer` RPC.
//   3. Serializes concurrent steer calls on the same session and maps race
//      outcomes (no active turn, non-human turn, interrupt in progress, ended
//      turn, mismatched turnId) cleanly to the standard `{ ok, delivered, reason }`
//      contract shared with OpenCode V2 and clients (`steer-delivery.ts`).

export type CodexClientSteerDelivered = "steer" | "missed" | "failed";

export interface CodexClientSteerOutcome {
  ok: boolean;
  delivered: CodexClientSteerDelivered;
  reason?: string;
  turnId?: string;
}

export interface CodexClientSteerDeps {
  isSessionRunning: () => boolean;
  getThreadId: () => string;
  getActiveOwnedTurnId: () => string | null;
  getExternalActiveTurnId: () => string | null;
  requestTurnSteer: (params: {
    threadId: string;
    expectedTurnId: string;
    input: Array<{ type: "text"; text: string }>;
  }) => Promise<unknown>;
}

export type SteerGuard = (threadId: string, turnId: string) => boolean;

export interface CodexClientSteerController {
  /** Register an active node-owned turn and whether it belongs to an authenticated human request. */
  noteOwnedTurnActive(turnId: string, humanOwned: boolean): void;
  /** Update the turn id when Codex rebinds an owned turn before completion. */
  rebindOwnedTurn(fromTurnId: string | undefined, toTurnId: string, humanOwned: boolean): void;
  /** Clear a finished/settled owned turn. */
  clearOwnedTurn(turnId: string | undefined): void;
  /** Register an external (shared-server) active turn and whether provenance proved it human-steerable. */
  noteExternalTurnActive(turnId: string, steerable: boolean): void;
  /** Clear any turn state once `turn/completed` arrives. */
  clearTurn(turnId: string | null | undefined): void;
  /** Clear all tracked turn state when the bridge transitions to idle. */
  clearAllTurns(): void;
  /**
   * Enter the interrupt critical section for the current turn (mutual exclusion with steer).
   * Returns a finish callback that takes whether the interrupt actually succeeded (`interrupted`).
   */
  beginInterrupt(turnId?: string | null): (interrupted: boolean) => void;
  /** Inject a human client steer instruction into the currently running human turn via `turn/steer`. */
  steerActiveTurn(instruction: string, guard?: SteerGuard): Promise<CodexClientSteerOutcome>;
}

const TURN_ENDED_ERROR_RE =
  /no active turn|turn.*not active|not active|already completed|already finished|turn.*not found|expectedTurnId|turn.*mismatch|no in-progress turn/i;

const TURN_INTERRUPTED_ERROR_RE = /interrupted|cancelled|canceled|aborted/i;

/** Extract `turnId` from either `{ turnId }` or `{ turn: { id } }` (codex-cli wire variants). */
export function extractCodexSteerTurnId(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as { turnId?: unknown; turn?: { id?: unknown } };
  if (obj.turn && typeof obj.turn === "object" && typeof obj.turn.id === "string" && obj.turn.id) {
    return obj.turn.id;
  }
  if (typeof obj.turnId === "string" && obj.turnId) {
    return obj.turnId;
  }
  return null;
}

export function createCodexClientSteerController(
  deps: CodexClientSteerDeps,
): CodexClientSteerController {
  const ownedHumanByTurnId = new Map<string, boolean>();
  const externalSteerableByTurnId = new Map<string, boolean>();
  const interruptedTurnIds = new Set<string>();
  let activeInterruptCount = 0;
  let steerChain: Promise<void> = Promise.resolve();

  const rememberInterrupted = (turnId: string) => {
    interruptedTurnIds.add(turnId);
    while (interruptedTurnIds.size > 64) {
      const oldest = interruptedTurnIds.values().next().value as string | undefined;
      if (!oldest) break;
      interruptedTurnIds.delete(oldest);
    }
  };

  const resolveSteerTarget = ():
    | { ok: true; threadId: string; turnId: string }
    | { ok: false; outcome: CodexClientSteerOutcome } => {
    if (!deps.isSessionRunning()) {
      return { ok: false, outcome: { ok: false, delivered: "missed", reason: "no-running-turn" } };
    }
    const threadId = deps.getThreadId();
    if (!threadId) {
      return { ok: false, outcome: { ok: false, delivered: "missed", reason: "no-running-turn" } };
    }
    if (activeInterruptCount > 0) {
      return { ok: false, outcome: { ok: false, delivered: "missed", reason: "interrupt-in-progress" } };
    }

    const ownedTurnId = deps.getActiveOwnedTurnId();
    if (ownedTurnId) {
      if (interruptedTurnIds.has(ownedTurnId)) {
        return { ok: false, outcome: { ok: false, delivered: "missed", reason: "turn-interrupted", turnId: ownedTurnId } };
      }
      // Fail-closed: only steer owned turns explicitly proven to belong to a human request.
      if (ownedHumanByTurnId.get(ownedTurnId) !== true) {
        return { ok: false, outcome: { ok: false, delivered: "missed", reason: "non-human-turn", turnId: ownedTurnId } };
      }
      return { ok: true, threadId, turnId: ownedTurnId };
    }

    const externalTurnId = deps.getExternalActiveTurnId();
    if (externalTurnId) {
      if (interruptedTurnIds.has(externalTurnId)) {
        return { ok: false, outcome: { ok: false, delivered: "missed", reason: "turn-interrupted", turnId: externalTurnId } };
      }
      if (externalSteerableByTurnId.get(externalTurnId) !== true) {
        return { ok: false, outcome: { ok: false, delivered: "missed", reason: "non-human-turn", turnId: externalTurnId } };
      }
      return { ok: true, threadId, turnId: externalTurnId };
    }

    return { ok: false, outcome: { ok: false, delivered: "missed", reason: "no-running-turn" } };
  };

  const runSteer = async (instruction: string, guard?: SteerGuard): Promise<CodexClientSteerOutcome> => {
    const trimmed = String(instruction ?? "").trim();
    if (!trimmed) {
      return { ok: false, delivered: "failed", reason: "steer needs a non-empty instruction" };
    }

    const target = resolveSteerTarget();
    if (!target.ok) return target.outcome;

    const { threadId, turnId } = target;
    // Revalidate inside the serialized lane, right before writing to Codex.
    if (guard && !guard(threadId, turnId)) return { ok: false, delivered: "missed", reason: "target-changed" };
    try {
      const response = await deps.requestTurnSteer({
        threadId,
        expectedTurnId: turnId,
        input: [{ type: "text", text: trimmed }],
      });
      const acceptedTurnId = extractCodexSteerTurnId(response);
      if (acceptedTurnId !== turnId) {
        return {
          ok: false,
          delivered: "missed",
          reason: interruptedTurnIds.has(turnId) ? "turn-interrupted" : "no-running-turn",
          turnId,
        };
      }
      if (interruptedTurnIds.has(turnId)) {
        return { ok: false, delivered: "missed", reason: "turn-interrupted", turnId };
      }
      return { ok: true, delivered: "steer", turnId };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (interruptedTurnIds.has(turnId) || activeInterruptCount > 0 || TURN_INTERRUPTED_ERROR_RE.test(message)) {
        return { ok: false, delivered: "missed", reason: "turn-interrupted", turnId };
      }
      if (TURN_ENDED_ERROR_RE.test(message)) {
        return { ok: false, delivered: "missed", reason: "no-running-turn", turnId };
      }
      return { ok: false, delivered: "failed", reason: message, turnId };
    }
  };

  return {
    noteOwnedTurnActive(turnId, humanOwned) {
      if (!turnId) return;
      ownedHumanByTurnId.set(turnId, humanOwned);
    },
    rebindOwnedTurn(fromTurnId, toTurnId, humanOwned) {
      if (fromTurnId && fromTurnId !== toTurnId) {
        ownedHumanByTurnId.delete(fromTurnId);
      }
      if (toTurnId) {
        ownedHumanByTurnId.set(toTurnId, humanOwned);
      }
    },
    clearOwnedTurn(turnId) {
      if (!turnId) return;
      ownedHumanByTurnId.delete(turnId);
    },
    noteExternalTurnActive(turnId, steerable) {
      if (!turnId) return;
      externalSteerableByTurnId.set(turnId, steerable);
    },
    clearTurn(turnId) {
      if (!turnId) return;
      ownedHumanByTurnId.delete(turnId);
      externalSteerableByTurnId.delete(turnId);
    },
    clearAllTurns() {
      ownedHumanByTurnId.clear();
      externalSteerableByTurnId.clear();
    },
    beginInterrupt(turnId) {
      activeInterruptCount += 1;
      const targetTurn = turnId ?? deps.getActiveOwnedTurnId() ?? deps.getExternalActiveTurnId() ?? null;
      let finished = false;
      return (interrupted: boolean) => {
        if (finished) return;
        finished = true;
        activeInterruptCount = Math.max(0, activeInterruptCount - 1);
        if (interrupted && targetTurn) {
          rememberInterrupted(targetTurn);
          ownedHumanByTurnId.delete(targetTurn);
          externalSteerableByTurnId.delete(targetTurn);
        }
      };
    },
    steerActiveTurn(instruction, guard) {
      const next = steerChain.then(() => runSteer(instruction, guard));
      steerChain = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}
