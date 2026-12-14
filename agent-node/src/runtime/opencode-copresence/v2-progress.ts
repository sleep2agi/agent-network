import { inboxDeliveryPolicy } from "../../inbox-message-policy";

export type V2Admission = "idle" | "busy" | "unknown";

/** Leave deferred rows unclaimed. Controls must still reach the running turn. */
export async function dispatchV2Batch<T extends { type?: string }>(
  rows: readonly T[], probe: () => Promise<V2Admission>,
  handle: (row: T) => Promise<void>, blocked: (state: "busy" | "unknown") => void,
  suspended: () => boolean,
) {
  let deferred = false;
  for (const row of rows) {
    if (inboxDeliveryPolicy(row.type).deliverToRuntime) {
      if (deferred) continue;
      const state = await probe().catch(() => "unknown" as const);
      if (suspended()) return;
      if (state !== "idle") {
        deferred = true;
        blocked(state);
        continue;
      }
    }
    if (suspended()) return;
    await handle(row);
  }
  return deferred;
}

/** A static running flag is an admission veto, not evidence of progress. */
export async function v2Admission(sessionId: string, read: (path: string) => Promise<any>) {
  try {
    const inbox = await read(`/api/session/${sessionId}/inbox`);
    if (!Array.isArray(inbox?.data)) return "unknown";
    if (inbox.data.length) return "busy";
    // Read active last: a prompt can move from the native inbox into execution.
    const active = (await read("/api/session/active"))?.data;
    if (!active || typeof active !== "object" || Array.isArray(active)) return "unknown";
    return Object.hasOwn(active, sessionId) ? "busy" : "idle";
  } catch { return "unknown"; }
}

/** One idle window per submission, including all its capacity retries. */
export function v2ProgressWindow(budget: number, now = Date.now) {
  let deadline = budget > 0 ? now() + budget : Infinity;
  let entries = -1;
  return {
    pending: () => now() < deadline,
    progress() { deadline = Math.max(deadline, now() + budget); },
    // Only the segment anchored to our user message, including accepted steers.
    // Native tool/result entries may not have a corresponding stream event.
    history(count: number) {
      if (count <= entries) return;
      entries = count;
      this.progress();
    },
    retry(waitMs: number) { deadline += waitMs; entries = -1; },
  };
}
