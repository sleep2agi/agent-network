// Turn outcome projection, independent of DSH so it can be unit-tested.
// Must stay in sync with the session-event shapes of the DSH build the plugin
// is installed into (0.1.0-rc.6: `session.events`, events carry numeric `seq`).

export const describe = (v) => {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (v instanceof Error) return v.message;
  try { return JSON.stringify(v).slice(0, 400); } catch { return String(v); }
};

/**
 * Aggregate the last assistant text, the turn outcome, and any error events
 * produced after `firstSeq`. Mirrors dsh-headless's summarizer.
 * Supports both the rc.6 `session.events` log and the older
 * `session.eventAt(SessionSeq(n))` accessor.
 */
export function summarizeTurn(session, firstSeq) {
  let started = false; let text = ""; let reason; const errors = [];
  const events = Array.isArray(session.events)
    ? session.events.filter((event) => event.seq >= firstSeq)
    : Array.from({ length: Math.max(0, session.seq - firstSeq) }, (_, i) => session.eventAt?.(firstSeq + i)).filter(Boolean);
  for (const event of events) {
    if (event.type === "turn/start") { started = true; continue; }
    if (!started) continue;
    if (event.type === "assistant/message") {
      const joined = event.data.message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      if (joined !== "") text = joined;
    }
    if (event.type === "turn/end") reason = event.data.reason;
    if (/error/i.test(event.type)) errors.push(describe(event.data));
  }
  return { text, reason, errors };
}

/** The human-readable failure line for a turn that produced no text. */
export function turnFailure(reason, errors) {
  const detail = [describe(reason), ...errors].filter(Boolean).join("; ").slice(0, 600);
  return `turn ended: ${reason.kind}${detail ? ` — ${detail}` : ""}`;
}
