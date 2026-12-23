// #6111 —— get_inbox keyset pagination cursor & type filter helpers.
// #5379 —— optional trailing frontRank when cursor lands on a bumped (front_rank IS NOT NULL) row.
//
// Opaque base64url-encoded tuples:
//   - v1 (plain mode):       [1, priorityRank, createdAt, fifoId] (or [..., frontRank] when bumped)
//   - v2 (human_first mode): [2, bucket, priorityRank, createdAt, fifoId] (or [..., frontRank] when bumped)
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
  frontRank?: number;
};

export type HumanFirstInboxCursor = {
  kind: "human_first";
  bucket: 0 | 1;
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
    ? [INBOX_CURSOR_VERSION, cursor.priorityRank, cursor.createdAt, cursor.fifoId, cursor.frontRank]
    : [INBOX_CURSOR_VERSION, cursor.priorityRank, cursor.createdAt, cursor.fifoId];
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
    if ((parsed.length === 4 || parsed.length === 5) && parsed[0] === INBOX_CURSOR_VERSION) {
      const [, priorityRank, createdAt, fifoId, frontRank] = parsed;
      if (!isValidKeysetTail(priorityRank, createdAt, fifoId)) return null;
      if (parsed.length === 5 && !isValidFrontRank(frontRank)) return null;
      const candidate: PlainInboxCursor = parsed.length === 5
        ? { kind: "plain", priorityRank, createdAt, fifoId, frontRank }
        : { kind: "plain", priorityRank, createdAt, fifoId };
      return encodeInboxCursor(candidate) === raw ? candidate : null;
    }
    if ((parsed.length === 5 || parsed.length === 6) && parsed[0] === INBOX_HUMAN_CURSOR_VERSION) {
      const [, bucket, priorityRank, createdAt, fifoId, frontRank] = parsed;
      if (bucket !== 0 && bucket !== 1) return null;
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
