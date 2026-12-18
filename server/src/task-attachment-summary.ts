// #6418 (parent #6412 PR 2/2) — Distinguish request attachments (`meta_json.attachments`)
// from reply delivery attachments (`meta_json.reply_attachments`) across Hub read/observer
// surfaces without changing DB schema or executing extra SQL.
//
// Legacy / undirected attachment markers (e.g. `{"attachment":true}`, positive
// `attachment_count`, or undirected `files[]` without `attachments` / `reply_attachments`)
// are reported honestly as `attachment_direction: "unknown"` with `reply_attachment_count: 0`
// so Studio / clients never misclassify request or legacy attachments as reply deliverables.

export type TaskAttachmentSource = "request" | "reply" | "unknown";

export type TaskAttachmentDirection = "none" | "request" | "reply" | "both" | "unknown";

export interface TaskAttachmentSummary {
  request_attachment_count: number;
  reply_attachment_count: number;
  attachment_direction: TaskAttachmentDirection;
}

const ZERO_ATTACHMENT_SUMMARY: TaskAttachmentSummary = {
  request_attachment_count: 0,
  reply_attachment_count: 0,
  attachment_direction: "none",
};

/** Safely parse `tasks.meta_json` (or accept an already-parsed object) into a plain record. */
export function parseTaskMetaObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

function countAttachmentEntries(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  let count = 0;
  for (const item of raw) {
    if (item && typeof item === "object" && !Array.isArray(item)) count += 1;
  }
  return count;
}

function hasLegacyUndirectedAttachment(meta: Record<string, unknown>): boolean {
  if (meta.attachment === true || meta.has_attachment === true || meta.has_attachments === true) {
    return true;
  }
  if (typeof meta.attachment_count === "number" && Number.isFinite(meta.attachment_count) && meta.attachment_count > 0) {
    return true;
  }
  if (Array.isArray(meta.files) && meta.files.some((item) => Boolean(item))) {
    return true;
  }
  return false;
}

/**
 * Derive directional attachment counts and summary from `tasks.meta_json` (string or parsed object).
 * Pure in-memory projection; zero extra SQL.
 */
export function summarizeTaskAttachments(rawMeta: unknown): TaskAttachmentSummary {
  const parsed = parseTaskMetaObject(rawMeta);
  if (!parsed) return { ...ZERO_ATTACHMENT_SUMMARY };

  const requestCount = countAttachmentEntries(parsed.attachments);
  const replyCount = countAttachmentEntries(parsed.reply_attachments);

  let direction: TaskAttachmentDirection;
  if (requestCount > 0 && replyCount > 0) {
    direction = "both";
  } else if (replyCount > 0) {
    direction = "reply";
  } else if (requestCount > 0) {
    direction = "request";
  } else if (hasLegacyUndirectedAttachment(parsed)) {
    direction = "unknown";
  } else {
    direction = "none";
  }

  return {
    request_attachment_count: requestCount,
    reply_attachment_count: replyCount,
    attachment_direction: direction,
  };
}

/** Attach `request_attachment_count`, `reply_attachment_count`, and `attachment_direction` onto a task row. */
export function withTaskAttachmentSummary<T extends { meta_json?: string | null }>(
  row: T,
): T & TaskAttachmentSummary {
  return {
    ...row,
    ...summarizeTaskAttachments(row.meta_json),
  };
}
