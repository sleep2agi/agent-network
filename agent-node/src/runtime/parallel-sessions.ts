import type { ThreadEvent } from "@openai/codex-sdk";
import type { TaskRuntimeEvidenceReporter } from "../task-runtime-evidence";
import { summarizeCodexEventForRemoteStage } from "../task-remote-stage";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { MultiSessionStudio, MultiSessionStudioConfig } from "./multi-session-studio";
import { LOCAL_ATTACHMENTS_MAX_COUNT } from "./local-attachment-path";

/** Only these controls are remotely editable. No workdir, policy, or verifier override. */
export const LIVE_RESIZE_MAX = 8;
export type ParallelSettings = { enabled: boolean; maxWriteWorkers: 2 | 3 | 4 | 5 | 6 | 7 | 8 };

export function isParallelSettings(value: unknown): value is ParallelSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && typeof v.enabled === "boolean"
    && typeof v.maxWriteWorkers === "number" && Number.isInteger(v.maxWriteWorkers)
    && v.maxWriteWorkers >= 2 && v.maxWriteWorkers <= LIVE_RESIZE_MAX;
}

/** Only the worktree root is safe: a nested project would expose its parent to workers. */
export function supportsParallelWorkspace(cwd: string): boolean {
  try {
    const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree", "--show-prefix", "--verify", "HEAD"], {
      cwd, encoding: "utf8", timeout: 1500, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    return /^true\r?\n\r?\n[0-9a-f]{40,64}\s*$/i.test(out);
  } catch { return false; }
}

function supportsImageWorkers(runtime?: string): boolean {
  return runtime === "codex" || runtime === "codex-app-server";
}

/** Opt-in for this delivery only. The sender cannot supply any runtime paths. */
export function acceptsParallelImages(input: {
  runtime: string; nodeId?: string | null; text: string;
  meta: Record<string, unknown> | null;
  descriptors: readonly Record<string, unknown>[];
  resolved: readonly string[]; trustedLocal: boolean; failures: readonly unknown[];
}): boolean {
  const { meta, descriptors, resolved } = input;
  const hint = meta?.parallel_images;
  if (!supportsImageWorkers(input.runtime) || !input.nodeId || !meta ||
      !hint || typeof hint !== "object" || Array.isArray(hint)) return false;
  const { node_id, count } = hint as Record<string, unknown>;
  if (node_id !== input.nodeId || count !== descriptors.length || count !== resolved.length ||
      !count || count > LOCAL_ATTACHMENTS_MAX_COUNT || input.failures.length) return false;
  if (meta.target_task_id || meta.parent_task_id || meta.reply_to ||
      /^\s*「[^\n]*」\s*\n/.test(input.text) || sessionTarget(input.text, false).primaryOnly) return false;
  // App-server also resolves PDFs and other documents into the same array.
  return descriptors.every(a => typeof a.mime === "string" && /^image\/(?:png|jpeg|webp)$/i.test(a.mime)
    && ((typeof a.file_id === "string" && a.file_id.length > 0)
      || (input.trustedLocal && typeof a.local_rel_path === "string" && a.local_rel_path.length > 0)));
}

export function parallelSnapshot(
  config: MultiSessionStudioConfig,
  supported: boolean,
  workspaceReady: boolean,
  studio?: Pick<MultiSessionStudio, "getActiveSlots" | "getWaitingCount" | "getWriteLimit">,
  runtime?: string,
) {
  const enabled = supported && workspaceReady && config.enabled && config.maxWriteWorkers >= 2;
  const limit = enabled ? (studio?.getWriteLimit() ?? config.maxWriteWorkers) : 1;
  // Never put the ledger, a sender, a prompt, a path or a runtime session ID on the status wire.
  const slots = enabled ? (studio?.getActiveSlots() ?? [])
    // A decrease limits admission immediately. Running high IDs remain visible.
    .filter(s => s.slot >= 1 && s.slot <= LIVE_RESIZE_MAX)
    .map(s => ({ slot: s.slot, phase: s.subphase,
      // Join only to tasks already accessible to this viewer. Never expose another sender's task ID.
      task_ref: createHash("sha256").update(s.taskId).digest("hex").slice(0, 16) })).sort((a, b) => a.slot - b.slot) : [];
  return {
    version: 1, enabled, primary_slot: 1, max_slots: limit, slots,
    ...(supported && workspaceReady ? { live_resize_max: LIVE_RESIZE_MAX } : {}),
    ...(enabled && supportsImageWorkers(runtime) ? { image_workers: true } : {}),
    waiting: enabled ? (studio?.getWaitingCount() ?? 0) : 0,
    ...(!supported ? { blocked: "runtime" } : !workspaceReady ? { blocked: "workspace" } : {}),
  };
}

/** A deliberate /main or an attachment without a verified independent route stays on the persistent thread. */
export function sessionTarget(text: string, pinnedAttachments: boolean, delivery?: {
  inboxId?: string; receiptExpected: boolean;
}) {
  const main = /^\s*\/(?:main|主会话)\s+(?=\S)/i;
  // Local IPC, goal and IM calls have no Hub delivery for independent staging/ACK.
  const primary = !!delivery && (!delivery.inboxId || !delivery.receiptExpected);
  return { primaryOnly: primary || pinnedAttachments || main.test(text), text: text.replace(main, "") };
}

/** Keep secondary events off the primary stream. A thread handshake alone is not execution. */
export async function collectWorkerTurn(
  events: AsyncIterable<ThreadEvent>,
  evidence?: Pick<TaskRuntimeEvidenceReporter, "submitted" | "consumed" | "reportStage">,
) {
  evidence?.submitted();
  let started = false;
  let finalResponse = "";
  let usage: Extract<ThreadEvent, { type: "turn.completed" }>["usage"] | null = null;
  for await (const event of events) {
    if (event.type === "turn.failed") throw new Error(event.error.message);
    if (event.type === "thread.started" || event.type === "error") continue;
    if (!started) {
      started = true;
      evidence?.consumed();
    }
    if (evidence?.reportStage) {
      const update = summarizeCodexEventForRemoteStage(event);
      if (update) evidence.reportStage(update);
    }
    if (event.type === "item.completed" && event.item.type === "agent_message") finalResponse = event.item.text;
    if (event.type === "turn.completed") usage = event.usage;
  }
  return { finalResponse, usage };
}
