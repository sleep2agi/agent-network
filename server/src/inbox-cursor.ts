// #6111 —— get_inbox keyset pagination cursor & type filter helpers.
//
// Opaque base64url-encoded tuples:
//   - v1 (plain mode):       [1, priorityRank, createdAt, fifoId]
//   - v2 (human_first mode): [2, bucket, priorityRank, createdAt, fifoId]
//     where bucket = 0 (authenticated human rows) | 1 (ordinary rows).
//
// Both match get_inbox's canonical ordering on SQLite (implicit rowid) and
// PostgreSQL (inbox.rowid BIGSERIAL in db.ts), giving a strict total order
// with zero duplicates and zero missed rows across arbitrary page boundaries.

export const INBOX_MESSAGE_TYPES = ["task", "message", "reply", "broadcast"] as const;
export type InboxMessageType = (typeof INBOX_MESSAGE_TYPES)[number];

export const INBOX_CURSOR_VERSION = 1;
export const INBOX_HUMAN_CURSOR_VERSION = 2;
export const INBOX_CURSOR_MAX_LENGTH = 512;

export type PlainInboxCursor = {
  kind: "plain";
  priorityRank: 0 | 1 | 2;
  createdAt: string;
  fifoId: number;
};

export type HumanFirstInboxCursor = {
  kind: "human_first";
  bucket: 0 | 1;
  priorityRank: 0 | 1 | 2;
  createdAt: string;
  fifoId: number;
};

export type InboxCursor = PlainInboxCursor | HumanFirstInboxCursor;

export function encodeInboxCursor(
  cursor:
    | Omit<PlainInboxCursor, "kind">
    | PlainInboxCursor
    | HumanFirstInboxCursor,
): string {
  if ("kind" in cursor && cursor.kind === "human_first") {
    return Buffer.from(
      JSON.stringify([INBOX_HUMAN_CURSOR_VERSION, cursor.bucket, cursor.priorityRank, cursor.createdAt, cursor.fifoId]),
      "utf8",
    ).toString("base64url");
  }
  return Buffer.from(
    JSON.stringify([INBOX_CURSOR_VERSION, cursor.priorityRank, cursor.createdAt, cursor.fifoId]),
    "utf8",
  ).toString("base64url");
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
    if (parsed.length === 4 && parsed[0] === INBOX_CURSOR_VERSION) {
      const [, priorityRank, createdAt, fifoId] = parsed;
      if (!isValidKeysetTail(priorityRank, createdAt, fifoId)) return null;
      const candidate: PlainInboxCursor = { kind: "plain", priorityRank, createdAt, fifoId };
      return encodeInboxCursor(candidate) === raw ? candidate : null;
    }
    if (parsed.length === 5 && parsed[0] === INBOX_HUMAN_CURSOR_VERSION) {
      const [, bucket, priorityRank, createdAt, fifoId] = parsed;
      if (bucket !== 0 && bucket !== 1) return null;
      if (!isValidKeysetTail(priorityRank, createdAt, fifoId)) return null;
      const candidate: HumanFirstInboxCursor = { kind: "human_first", bucket, priorityRank, createdAt, fifoId };
      return encodeInboxCursor(candidate) === raw ? candidate : null;
    }
    return null;
  } catch {
    return null;
  }
}
