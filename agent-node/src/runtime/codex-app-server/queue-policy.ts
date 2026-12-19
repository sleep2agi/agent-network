/** Only the waiting lane is bounded. Never reclaim a turn, a previously
 * attempted RPC or an answer that is already owned by an active turn. */
type Row = {
  taskId: string; from?: string; terminalReply?: boolean; followUpAnswer?: boolean;
  interactiveDashboardTask?: boolean; submissionAttempted?: boolean;
};
export type Refusal = "queue_full" | "sender_limit";
export class QueueAdmissionError extends Error {
  constructor(readonly reason: Refusal) { super(reason); }
}

const ordinary = (r: Row) => !r.interactiveDashboardTask && !r.followUpAnswer;
const newPeer = (r: Row) => ordinary(r) && !r.submissionAttempted && !r.terminalReply;
export function checkRoom(rows: Row[], checking: Row | undefined, incoming: Row) {
  if (!newPeer(incoming)) return;
  const held = rows.filter(newPeer);
  if (checking && newPeer(checking)) held.push(checking);
  if (held.length >= 8) throw new QueueAdmissionError("queue_full");
  if (held.filter(t => t.from === incoming.from).length >= 2) throw new QueueAdmissionError("sender_limit");
}

/** Charge service only after a successful start. A cancelled or temporarily
 * unverifiable row does not consume the next opportunity. */
export class QueueTurns {
  private burst = 0;
  take<T extends Row>(rows: T[], deferred?: Set<string>): T | undefined {
    const ready = (r: Row) => !deferred?.has(r.taskId);
    let index = rows.findIndex(r => r.followUpAnswer && ready(r));
    if (index < 0 && this.burst >= 3) index = rows.findIndex(r => ordinary(r) && ready(r));
    if (index < 0) index = rows.findIndex(ready);
    return index < 0 ? undefined : rows.splice(index, 1)[0];
  }
  started<T extends Row>(rows: T[], row: T) {
    if (row.followUpAnswer) return;
    if (!ordinary(row)) {
      this.burst = rows.some(ordinary) ? Math.min(this.burst + 1, 3) : 0;
      return;
    }
    this.burst = 0;
    // Stable partition moves this sender behind the other waiting peers.
    const rotate = (r: T) => newPeer(r) && r.from === row.from;
    rows.sort((a, b) => Number(rotate(a)) - Number(rotate(b)));
  }
  ahead(rows: Row[], target: Row): number | null {
    const planning = new QueueTurns();
    planning.burst = this.burst;
    const remaining = rows.slice();
    while (remaining.length) {
      const row = planning.take(remaining)!;
      if (row === target) return rows.length - remaining.length - 1;
      planning.started(remaining, row);
    }
    return null;
  }
}
