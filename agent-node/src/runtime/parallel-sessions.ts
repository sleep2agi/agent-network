import type { ThreadEvent } from "@openai/codex-sdk";
import type { TaskRuntimeEvidenceReporter } from "../task-runtime-evidence";
import { summarizeCodexEventForRemoteStage } from "../task-remote-stage";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { MultiSessionStudio, MultiSessionStudioConfig } from "./multi-session-studio";
import { LOCAL_ATTACHMENTS_MAX_COUNT } from "./local-attachment-path";
import type { AttachmentVersion, ResolveResult } from "./fetch-attachment";
import { isAllowlistedReadableAttachment } from "./readable-attachment-prompt";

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

function supportsAttachmentWorkers(runtime?: string): boolean {
  return supportsImageWorkers(runtime) || runtime === "grok" || runtime === "antigravity";
}

export type ParallelInputs = {
  imagePaths: string[];
  files: { path: string; bytes: number; position: number; version: AttachmentVersion }[];
};

/** Only resolved inputs can cross the slot boundary. Old image-only requests
 * remain image-only, even when received by a newer node. */
export function parallelAttachmentInputs(input: {
  runtime: string; nodeId?: string | null; text: string;
  meta: Record<string, unknown> | null;
  descriptors: readonly Record<string, unknown>[];
  resolved: readonly Extract<ResolveResult, { ok: true }>[]; trustedLocal: boolean; failures: readonly unknown[];
}): ParallelInputs | undefined {
  const { meta, descriptors, resolved } = input;
  if (!supportsAttachmentWorkers(input.runtime) || !input.nodeId || !meta) return;
  const legacy = meta.parallel_attachments === undefined;
  if (legacy && !supportsImageWorkers(input.runtime)) return;
  if (!legacy && meta.parallel_images !== undefined) return;
  const hint = legacy ? meta.parallel_images : meta.parallel_attachments;
  if (!hint || typeof hint !== "object" || Array.isArray(hint)) return;
  const { node_id, count } = hint as Record<string, unknown>;
  if (node_id !== input.nodeId || count !== descriptors.length || count !== resolved.length ||
      !count || count > LOCAL_ATTACHMENTS_MAX_COUNT || input.failures.length) return;
  // Merging may have discarded malformed, duplicate or over-limit entries.
  if ([meta.attachments, meta.local_attachments].some(list => Array.isArray(list) && list.length > count)) return;
  if (meta.target_task_id || meta.parent_task_id || meta.reply_to || meta.steer ||
      /^\s*「[^\n]*」\s*\n/.test(input.text) || sessionTarget(input.text, false).primaryOnly) return;
  const inputs: ParallelInputs = { imagePaths: [], files: [] };
  for (const [i, descriptor] of descriptors.entries()) {
    const result = resolved[i];
    const hub = result.source === "hub" && typeof descriptor.file_id === "string" && !!descriptor.file_id;
    const local = result.source === "local" && input.trustedLocal && !!descriptor.local_rel_path;
    if (!hub && !local) return;
    const image = typeof descriptor.mime === "string" && /^image\/(?:png|jpeg|webp)$/i.test(descriptor.mime);
    if (image && supportsImageWorkers(input.runtime)) {
      inputs.imagePaths.push(result.localPath);
    } else {
      if (legacy || !result.version || (!local && !isAllowlistedReadableAttachment(descriptor))) return;
      inputs.files.push({ path: result.localPath, bytes: result.bytes, position: i + 1, version: result.version });
    }
  }
  return inputs;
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
    ...(enabled && supportsAttachmentWorkers(runtime) ? { attachment_workers: true } : {}),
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
