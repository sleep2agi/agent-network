/**
 * `ack_inbox` tolerance.
 *
 * The Hub rejects an ack with `app-level rejection: message not found or
 * already acknowledged` once the row is no longer pending. That is the state
 * we were trying to reach, not a failure: another consumer got there first —
 * typically the model itself calling the Hub's `ack_inbox` MCP tool inside
 * its turn, or a second drain pass that lost the response of a successful
 * ack.
 *
 * Treating it as a transport error is expensive: `drainInboxBatch()` throws
 * on the first error, the lane retries the whole batch forever, and every
 * later message shares that retry loop. On 2026-11-23 a node stayed silent
 * for eight hours after one such rejection.
 */
export function isBenignAckRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /already acknowledged/i.test(message) || /message not found/i.test(message);
}

// A failed ACK can leave an already delivered row on the next inbox page.
// This process owns only its own receipt. In particular an outgoing reply
// must never acknowledge the result row in the recipient's inbox.
export function deliveryAckKey(
  network: string, receiver: string,
  row: { id: string; type?: string; from_session?: string; in_reply_to?: string },
  taskId: string,
): string {
  return JSON.stringify([network, receiver, row.type || "task", row.id, taskId, row.from_session, row.in_reply_to]);
}

export function createDeliveryAckTracker() {
  // In-memory retry hints only. The Hub remains authoritative after restart.
  const pending = new Set<string>();
  return {
    needsAck(key: string): boolean { return pending.has(key); },
    async acknowledge(deliveredKey: string | undefined, send: () => Promise<void>): Promise<void> {
      try {
        await send();
      } catch (error) {
        if (deliveredKey) {
          pending.add(deliveredKey);
          if (pending.size > 256) pending.delete(pending.values().next().value!);
        }
        throw error;
      }
      if (deliveredKey) pending.delete(deliveredKey);
    },
  };
}
