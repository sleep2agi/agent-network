// #6111 —— get_inbox keyset pagination cursor & type filter helpers.
//
// Opaque base64url-encoded tuple `[version, priorityRank, createdAt, fifoId]`
// matching get_inbox's canonical ordering:
//   (CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at, fifo_id)
// Works identically on SQLite (implicit rowid) and PostgreSQL (inbox.rowid BIGSERIAL in db.ts).

export const INBOX_MESSAGE_TYPES = ["task", "message", "reply", "broadcast"] as const;
export type InboxMessageType = (typeof INBOX_MESSAGE_TYPES)[number];

export const INBOX_CURSOR_VERSION = 1;
export const INBOX_CURSOR_MAX_LENGTH = 512;

export type InboxCursor = {
  priorityRank: 0 | 1 | 2;
  createdAt: string;
  fifoId: number;
};

export function encodeInboxCursor(cursor: InboxCursor): string {
  return Buffer.from(
    JSON.stringify([INBOX_CURSOR_VERSION, cursor.priorityRank, cursor.createdAt, cursor.fifoId]),
    "utf8",
  ).toString("base64url");
}

export function decodeInboxCursor(raw: string): InboxCursor | null {
  if (typeof raw !== "string" || !raw || raw.length > INBOX_CURSOR_MAX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [version, priorityRank, createdAt, fifoId] = parsed;
    if (version !== INBOX_CURSOR_VERSION) return null;
    if (priorityRank !== 0 && priorityRank !== 1 && priorityRank !== 2) return null;
    if (typeof createdAt !== "string" || createdAt.length === 0 || createdAt.length > 128) return null;
    if (typeof fifoId !== "number" || !Number.isSafeInteger(fifoId) || fifoId < 1) return null;
    const candidate: InboxCursor = { priorityRank, createdAt, fifoId };
    if (encodeInboxCursor(candidate) !== raw) return null;
    return candidate;
  } catch {
    return null;
  }
}
