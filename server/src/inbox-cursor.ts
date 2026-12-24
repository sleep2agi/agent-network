// #6111 —— get_inbox keyset pagination cursor & type filter helpers.
// #5379 —— optional trailing frontRank when cursor lands on a bumped (front_rank IS NOT NULL) row.
// #6773 —— executable work types (control / task / broadcast) always sort ahead of
//          notification/receipt types (reply / message / ack) so historical replies/messages
//          never starve tasks out of a 20-row page.
//
// Opaque base64url-encoded tuples:
//   - v3 (plain mode):       [3, typeRank, priorityRank, createdAt, fifoId] (or [..., frontRank] when bumped)
//     where typeRank = 0 (control / task / broadcast) | 1 (reply / message / ack / other).
//   - v4 (human_first mode): [4, bucket, priorityRank, createdAt, fifoId] (or [..., frontRank] when bumped)
//     where bucket = 0 (authenticated human rows) | 1 (ordinary work rows) | 2 (ordinary reply/message/ack rows).
//
// Legacy v1/v2 cursors from pre-#6773 ordering are intentionally rejected as invalid_cursor
// so callers restart cleanly instead of skipping or duplicating rows across the ordering change.
// Both dialects (SQLite implicit rowid & PostgreSQL inbox.rowid BIGSERIAL) support this scalar
// keyset tuple natively for a strict total order with zero duplicates and zero omissions.

export const INBOX_MESSAGE_TYPES = ["task", "message", "reply", "broadcast"] as const;
export type InboxMessageType = (typeof INBOX_MESSAGE_TYPES)[number];

export const INBOX_WORK_TYPE_RANK_SQL = "CASE WHEN type IN ('control', 'task', 'broadcast') THEN 0 ELSE 1 END";

export const INBOX_CURSOR_VERSION = 3;
export const INBOX_HUMAN_CURSOR_VERSION = 4;
export const INBOX_CURSOR_MAX_LENGTH = 512;

export type PlainInboxCursor = {
  kind: "plain";
  typeRank: 0 | 1;
  priorityRank: 0 | 1 | 2;
  createdAt: string;
  fifoId: number;
  frontRank?: number;
};

export type HumanFirstInboxCursor = {
  kind: "human_first";
  bucket: 0 | 1 | 2;
  priorityRank: 0 | 1 | 2;
  createdAt: string;
  fifoId: number;
  frontRank?: number;
};

export type InboxCursor = PlainInboxCursor | HumanFirstInboxCursor;

function isValidFrontRank(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function encodeInboxCursor(
  cursor:
    | Omit<PlainInboxCursor, "kind">
    | PlainInboxCursor
    | HumanFirstInboxCursor,
): string {
  const hasFront = cursor.frontRank !== undefined && isValidFrontRank(cursor.frontRank);
  if ("kind" in cursor && cursor.kind === "human_first") {
    const tuple = hasFront
      ? [INBOX_HUMAN_CURSOR_VERSION, cursor.bucket, cursor.priorityRank, cursor.createdAt, cursor.fifoId, cursor.frontRank]
      : [INBOX_HUMAN_CURSOR_VERSION, cursor.bucket, cursor.priorityRank, cursor.createdAt, cursor.fifoId];
    return Buffer.from(JSON.stringify(tuple), "utf8").toString("base64url");
  }
  const tuple = hasFront
    ? [INBOX_CURSOR_VERSION, cursor.typeRank, cursor.priorityRank, cursor.createdAt, cursor.fifoId, cursor.frontRank]
    : [INBOX_CURSOR_VERSION, cursor.typeRank, cursor.priorityRank, cursor.createdAt, cursor.fifoId];
  return Buffer.from(JSON.stringify(tuple), "utf8").toString("base64url");
}

function isValidKeysetTail(priorityRank: unknown, createdAt: unknown, fifoId: unknown): boolean {
  if (priorityRank !== 0 && priorityRank !== 1 && priorityRank !== 2) return false;
  if (typeof createdAt !== "string" || createdAt.length === 0 || createdAt.length > 128) return false;
  if (typeof fifoId !== "number" || !Number.isSafeInteger(fifoId) || fifoId < 1) return false;
  return true;
}

export function decodeInboxCursor(raw: string): InboxCursor | null {
  if (typeof raw !== "string" || !raw || raw.length > INBOX_CURSOR_MAX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(parsed)) return null;
    if ((parsed.length === 5 || parsed.length === 6) && parsed[0] === INBOX_CURSOR_VERSION) {
      const [, typeRank, priorityRank, createdAt, fifoId, frontRank] = parsed;
      if (typeRank !== 0 && typeRank !== 1) return null;
      if (!isValidKeysetTail(priorityRank, createdAt, fifoId)) return null;
      if (parsed.length === 6 && !isValidFrontRank(frontRank)) return null;
      const candidate: PlainInboxCursor = parsed.length === 6
        ? { kind: "plain", typeRank, priorityRank, createdAt, fifoId, frontRank }
        : { kind: "plain", typeRank, priorityRank, createdAt, fifoId };
      return encodeInboxCursor(candidate) === raw ? candidate : null;
    }
    if ((parsed.length === 5 || parsed.length === 6) && parsed[0] === INBOX_HUMAN_CURSOR_VERSION) {
      const [, bucket, priorityRank, createdAt, fifoId, frontRank] = parsed;
      if (bucket !== 0 && bucket !== 1 && bucket !== 2) return null;
      if (!isValidKeysetTail(priorityRank, createdAt, fifoId)) return null;
      if (parsed.length === 6 && !isValidFrontRank(frontRank)) return null;
      const candidate: HumanFirstInboxCursor = parsed.length === 6
        ? { kind: "human_first", bucket, priorityRank, createdAt, fifoId, frontRank }
        : { kind: "human_first", bucket, priorityRank, createdAt, fifoId };
      return encodeInboxCursor(candidate) === raw ? candidate : null;
    }
    return null;
  } catch {
    return null;
  }
}
