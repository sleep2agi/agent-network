/** V1 carries capacity and phase only. Never forward ledger entries, ids or prompts. */
export const LIVE_RESIZE_MAX = 8;
export interface SessionControl {
  enabled: boolean;
  maxWriteWorkers: 2 | 3 | 4 | 5 | 6 | 7 | 8;
}
export function validSessionControl(input: unknown): input is SessionControl {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const v = input as Record<string, unknown>;
  return Object.keys(v).length === 2 && typeof v.enabled === "boolean"
    && Number.isInteger(v.maxWriteWorkers) && typeof v.maxWriteWorkers === "number"
    && v.maxWriteWorkers >= 2 && v.maxWriteWorkers <= LIVE_RESIZE_MAX;
}

export function projectParallelSessions(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const v = raw as Record<string, unknown>;
  const limit = v.max_slots;
  const waiting = v.waiting;
  // Legacy V1 reports have at most four slots and cannot change a busy pool.
  // A live decrease keeps the original slot IDs until their tasks finish.
  const live = v.live_resize_max === LIVE_RESIZE_MAX;
  const capacity = live ? LIVE_RESIZE_MAX : 4;
  if (v.version !== 1 || v.primary_slot !== 1 || typeof v.enabled !== "boolean"
    || typeof limit !== "number" || !Number.isInteger(limit) || (v.enabled ? limit < 2 || limit > capacity : limit !== 1)
    || typeof waiting !== "number" || !Number.isInteger(waiting) || waiting < 0 || waiting > 1000
    || !Array.isArray(v.slots) || v.slots.length > (live ? capacity : limit)
    || (!v.enabled && (waiting || v.slots.length))
    || (v.blocked !== undefined && (v.enabled || (v.blocked !== "runtime" && v.blocked !== "workspace")))) return;
  const slots: { slot: number; task_ref?: string; phase: "running" | "verifying" | "repairing" }[] = [];
  for (const row of v.slots) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    const { slot, phase } = row;
    if (!Number.isInteger(slot) || slot < 1 || slot > (live ? capacity : limit) || slots.some(s => s.slot === slot)
      || (phase !== "running" && phase !== "verifying" && phase !== "repairing")) return;
    const ref = row.task_ref;
    slots.push({ slot, phase, ...(typeof ref === "string" && /^[a-f0-9]{16}$/.test(ref) ? { task_ref: ref } : {}) });
  }
  return { version: 1, enabled: v.enabled, primary_slot: 1, max_slots: limit, slots, waiting,
    ...(live ? { live_resize_max: LIVE_RESIZE_MAX } : {}),
    ...(live && v.enabled && v.image_workers === true ? { image_workers: true } : {}),
    ...(live && v.enabled && v.attachment_workers === true ? { attachment_workers: true } : {}),
    ...(v.blocked ? { blocked: v.blocked } : {}) };
}

export function sessionControlApplied(input: unknown, report: unknown) {
  const state = projectParallelSessions(report);
  return validSessionControl(input) && !!state && state.enabled === input.enabled
    && (!input.enabled || state.max_slots === input.maxWriteWorkers);
}

export function parallelSupervisorReady(snapshot: Record<string, unknown>): boolean {
  return snapshot.config_update_capable === true && snapshot.restart_supervised === true
    && snapshot.systemd_supervision !== "not_supervised";
}
