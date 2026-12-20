import { postQueueReceipt, type QueueReceipt } from "./queue-receipt";

type Delivery = { taskId: string; inboxId: string; receipt: QueueReceipt };
type Connection = { url: string; token: string; fetchImpl?: typeof fetch };
type Entry = {
  ticket: string; registered: Promise<number>; enrolled: boolean;
  deadline: number; row: Delivery; legacy: boolean;
};
export type QueueDecision = boolean | "defer";

/** Re-delivery of an enrolled inbox row is not a fresh admission. The old
 * process may still hold a grant. Only trust server-side row metadata. */
export function isProtectedRedelivery(row: { type?: string; queue_guarded?: unknown }): boolean {
  return row.type === "task" && row.queue_guarded === true;
}

/**
 * Only opt-in deliveries acquire a start grant. No background poll, secrets in
 * state files or authority from message text. A retry of a lost reply uses the
 * same ticket. The Hub serializes that ticket against cancellation.
 */
export class CodexQueueClaims {
  private readonly byInbox = new Map<string, Entry>();

  async publish(connection: Connection, row: Delivery, enabled: boolean): Promise<number> {
    const prev = this.byInbox.get(row.inboxId);
    if (!enabled || prev?.legacy) return postQueueReceipt({ ...connection, ...row });
    if (row.receipt.phase === "not_started") {
      const status = await postQueueReceipt({ ...connection, ...row, guarded: true });
      return status === 400 && !prev?.enrolled ? postQueueReceipt({ ...connection, ...row }) : status;
    }
    const entry = prev ?? {
      ticket: row.receipt.ticket, enrolled: false, row, legacy: false,
      deadline: Date.now() + row.receipt.budget_ms - row.receipt.elapsed_ms, registered: Promise.resolve(0),
    };
    if (entry.ticket !== row.receipt.ticket || entry.row.taskId !== row.taskId) return 409;
    entry.row = row;
    this.byInbox.set(row.inboxId, entry);
    const result = postQueueReceipt({ ...connection, ...row, guarded: true }).catch(() => 0);
    entry.registered = result;
    const status = await result;
    if (status === 200) entry.enrolled = true;
    if (!entry.enrolled && [400, 404, 405, 501].includes(status)) {
      // A legacy Hub cannot expose conditional actions. Send the v1 snapshot if possible.
      if (!prev) entry.legacy = true;
      if (status === 400) return postQueueReceipt({ ...connection, ...row });
    }
    return status;
  }

  release(inboxId: string) { this.byInbox.delete(inboxId); }

  async beforeStart(connection: Connection, taskId: string, inboxId: string): Promise<QueueDecision> {
    const entry = this.byInbox.get(inboxId);
    if (!entry) return true;
    try {
      const status = await entry.registered;
      if (this.byInbox.get(inboxId) !== entry || entry.row.taskId !== taskId) return "defer";
      if (entry.legacy) return true;
      if (Date.now() >= entry.deadline) return "defer";
      // The first POST may never have reached the Hub. Re-use that delivery's
      // ticket, preserving the original deadline even when reconnecting later.
      if (!entry.enrolled && (status === 0 || status >= 500 || status === 429)) {
        const { receipt } = entry.row;
        await this.publish(connection, { taskId, inboxId, receipt: {
          ...receipt, elapsed_ms: Math.max(0, receipt.budget_ms - (entry.deadline - Date.now())),
        } }, true);
        if (Date.now() >= entry.deadline || this.byInbox.get(inboxId) !== entry) return "defer";
      }
      const response = await (connection.fetchImpl ?? fetch)(
        connection.url.replace(/\/+$/, "") + "/api/tasks/" + encodeURIComponent(taskId) + "/queue/claim",
        {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(2000),
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + connection.token },
          body: JSON.stringify({ inbox_id: inboxId, ticket: entry.ticket }),
        },
      );
      const answer = await response.json() as { start?: boolean; error?: string };
      if (response.status === 409 && answer.error === "delivery_closed") return false;
      if (Date.now() >= entry.deadline || this.byInbox.get(inboxId) !== entry) return "defer";
      return response.status === 200 && answer.start === true ? true : "defer";
    } catch {
      // A missing response is not proof of cancellation or a grant to execute.
      return "defer";
    }
  }
}

/** After restart a protected task can still be in get_inbox. A finish handler
 * immediately schedules another drain: do not turn that into a spin loop.
 * No timer. Recheck on a later ordinary wake, or immediately for a new inbox ID. */
export class ProtectedRedeliveries {
  private until = new Map<string, number>();

  hold(inboxId: string, now = Date.now()) {
    if (inboxId) this.until.set(inboxId, now + 60_000);
  }

  limit(now = Date.now()) {
    for (const [id, deadline] of this.until) if (now >= deadline) this.until.delete(id);
    // Leave the usual 20 places available behind temporarily held rows.
    return Math.min(100, 20 + this.until.size);
  }

  ready<T extends { id: string; type?: string; queue_guarded?: unknown }>(rows: T[], now = Date.now()): T[] {
    if (!this.until.size) return rows;
    return rows.filter(row => !isProtectedRedelivery(row) || (this.until.get(row.id) ?? 0) <= now);
  }
}
