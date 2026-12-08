// #6012 (P0 #3) — Controlled local reply attachment index (`reply-index.json`).
//
// Why this exists:
//   Old Hub (.319) `send_reply` strips `local_rel_path` / `local_only` / `local_node_id`
//   from `reply_attachments` and drops custom `meta` keys, while Windows does not run
//   local IPC and macOS loses in-memory IPC events across refreshes/restarts.
//   Persisting a bounded, atomic, 0600 index at:
//     `<project_dir>/.anet/local-attachments/reply-index.json`
//   lets the desktop Tauri Rust layer verify `node_id` and immediately render/open/reveal
//   local reply files across Windows, macOS, and Linux even on Hub .319 and after reload.
//
// Security & bounds invariants:
//   - Never follows symlinks along `.anet`, `.anet/local-attachments`, or `reply-index.json`
//   - Rejects hardlinks (`nlink > 1`) on existing `reply-index.json`
//   - Atomic temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`, mode 0600) + rename
//   - Only records validated POSIX `local_rel_path` bound to current `node_id` (zero absolute paths)
//   - Hard caps: max 20 attachments/task, max 200 tasks (LRU by `updated_at`), serialized JSON <= 512 KiB
//   - Write failure never throws or blocks `sendReply`

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { renameOverExistingSync } from "../shared/windows-rename-retry";
import {
  isSecretLocalAttachment,
  LOCAL_ATTACHMENT_MAX_BYTES,
  LOCAL_ATTACHMENTS_MAX_COUNT,
  normalizeLocalRelPath,
  toPosixRelPath,
} from "./local-attachment-path";

export const LOCAL_REPLY_INDEX_FILENAME = "reply-index.json";
export const LOCAL_REPLY_INDEX_MAX_TASKS = 200;
export const LOCAL_REPLY_INDEX_MAX_ATTACHMENTS_PER_TASK = LOCAL_ATTACHMENTS_MAX_COUNT;
export const LOCAL_REPLY_INDEX_MAX_BYTES = 512 * 1024;

export interface LocalReplyIndexAttachment {
  type: "image" | "file";
  name: string;
  mime: string;
  size: number;
  file_id?: string;
  local_rel_path: string;
  local_node_id: string;
  local_only: boolean;
}

export interface LocalReplyIndexTaskEntry {
  updated_at: string;
  attachments: LocalReplyIndexAttachment[];
}

export interface LocalReplyIndexFile {
  version: 1;
  node_id: string;
  tasks: Record<string, LocalReplyIndexTaskEntry>;
}

export interface RecordLocalReplyIndexInput {
  projectDir: string;
  nodeId: string;
  taskId: string;
  attachments: ReadonlyArray<{
    type?: string;
    name?: string;
    mime?: string;
    size?: number;
    file_id?: string;
    local_rel_path?: string;
    local_node_id?: string;
    local_only?: boolean;
  }>;
  now?: () => Date;
}

export type RecordLocalReplyIndexResult =
  | { ok: true; written: boolean; count: number; totalTasks: number }
  | { ok: false; reason: string };

function isImageMimeOrName(mime: string, name: string): boolean {
  if (mime.toLowerCase().startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
}

/** Ensure `<projectReal>/.anet/local-attachments` exists with zero symlinks along the path. */
function ensureControlledAttachmentDir(projectDir: string): { ok: true; dir: string; projectRealPosix: string } | { ok: false; reason: string } {
  let projectReal: string;
  try {
    projectReal = realpathSync(path.resolve(projectDir));
  } catch {
    return { ok: false, reason: "project_dir_unavailable" };
  }
  let cur = projectReal;
  for (const seg of [".anet", "local-attachments"]) {
    cur = path.join(cur, seg);
    let exists = true;
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return { ok: false, reason: "symlink_dir_rejected" };
      if (!st.isDirectory()) return { ok: false, reason: "non_directory_segment" };
    } catch (err: any) {
      if (err?.code === "ENOENT") exists = false;
      else return { ok: false, reason: "dir_inspect_failed" };
    }
    if (!exists) {
      try {
        mkdirSync(cur, { mode: 0o700 });
        try { chmodSync(cur, 0o700); } catch { /* best-effort on Windows */ }
      } catch {
        return { ok: false, reason: "dir_create_failed" };
      }
    }
  }
  return { ok: true, dir: cur, projectRealPosix: toPosixRelPath(projectReal) };
}

function readExistingReplyIndex(indexPath: string, nodeId: string): Record<string, LocalReplyIndexTaskEntry> {
  let st;
  try {
    st = lstatSync(indexPath);
  } catch {
    return {};
  }
  if (st.isSymbolicLink() || !st.isFile() || (typeof st.nlink === "number" && st.nlink > 1)) {
    throw new Error("refused_unsafe_reply_index_target");
  }
  if (st.size > LOCAL_REPLY_INDEX_MAX_BYTES) {
    return {};
  }
  try {
    const parsed = JSON.parse(readFileSync(indexPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    if (parsed.version !== 1 || parsed.node_id !== nodeId) return {};
    if (!parsed.tasks || typeof parsed.tasks !== "object" || Array.isArray(parsed.tasks)) return {};
    const clean: Record<string, LocalReplyIndexTaskEntry> = {};
    for (const [tid, entry] of Object.entries(parsed.tasks as Record<string, unknown>)) {
      if (!tid || typeof tid !== "string" || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const updatedAt = typeof rec.updated_at === "string" && rec.updated_at ? rec.updated_at : "";
      if (!updatedAt || !Array.isArray(rec.attachments)) continue;
      const atts: LocalReplyIndexAttachment[] = [];
      for (const a of rec.attachments.slice(0, LOCAL_REPLY_INDEX_MAX_ATTACHMENTS_PER_TASK)) {
        if (!a || typeof a !== "object" || Array.isArray(a)) continue;
        const item = a as Record<string, unknown>;
        const rel = normalizeLocalRelPath(item.local_rel_path);
        if (!rel || isSecretLocalAttachment(rel)) continue;
        if (item.local_node_id !== nodeId) continue;
        const size = typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0 && item.size <= LOCAL_ATTACHMENT_MAX_BYTES
          ? item.size
          : 0;
        const name = typeof item.name === "string" && item.name.length > 0 ? item.name.slice(0, 255) : (rel.split("/").pop() ?? "file");
        const mime = typeof item.mime === "string" && item.mime.length > 0 ? item.mime.slice(0, 100) : "application/octet-stream";
        const type = item.type === "image" ? "image" : "file";
        atts.push({
          type,
          name,
          mime,
          size,
          ...(typeof item.file_id === "string" && item.file_id.length > 0 ? { file_id: item.file_id } : {}),
          local_rel_path: rel,
          local_node_id: nodeId,
          local_only: item.local_only === true,
        });
      }
      if (atts.length > 0) clean[tid] = { updated_at: updatedAt, attachments: atts };
    }
    return clean;
  } catch {
    return {};
  }
}

function serializeBoundedReplyIndex(nodeId: string, tasks: Record<string, LocalReplyIndexTaskEntry>): { json: string; count: number } {
  // Sort newest-first by updated_at; evict oldest beyond MAX_TASKS and MAX_BYTES.
  const entries = Object.entries(tasks).sort((a, b) => {
    const ta = Date.parse(a[1].updated_at);
    const tb = Date.parse(b[1].updated_at);
    const na = Number.isFinite(ta) ? ta : 0;
    const nb = Number.isFinite(tb) ? tb : 0;
    if (nb !== na) return nb - na;
    return a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0;
  });

  let kept = entries.slice(0, LOCAL_REPLY_INDEX_MAX_TASKS);
  while (kept.length > 0) {
    const doc: LocalReplyIndexFile = {
      version: 1,
      node_id: nodeId,
      tasks: Object.fromEntries(kept),
    };
    const json = `${JSON.stringify(doc, null, 2)}\n`;
    if (Buffer.byteLength(json, "utf8") <= LOCAL_REPLY_INDEX_MAX_BYTES) {
      return { json, count: kept.length };
    }
    kept = kept.slice(0, kept.length - 1);
  }
  const emptyDoc: LocalReplyIndexFile = { version: 1, node_id: nodeId, tasks: {} };
  return { json: `${JSON.stringify(emptyDoc, null, 2)}\n`, count: 0 };
}

/**
 * Atomically persist validated outbound local reply attachments for `taskId` into
 * `<projectDir>/.anet/local-attachments/reply-index.json` (0600, O_NOFOLLOW, LRU 200 tasks, <= 512 KiB).
 */
export function recordLocalReplyAttachmentsIndex(
  input: RecordLocalReplyIndexInput,
): RecordLocalReplyIndexResult {
  const nodeId = typeof input.nodeId === "string" ? input.nodeId.trim() : "";
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  if (!nodeId || !taskId || !input.projectDir?.trim()) {
    return { ok: true, written: false, count: 0, totalTasks: 0 };
  }

  const ensured = ensureControlledAttachmentDir(input.projectDir);
  if (!ensured.ok) return ensured;

  const validAttachments: LocalReplyIndexAttachment[] = [];
  for (const raw of input.attachments) {
    if (validAttachments.length >= LOCAL_REPLY_INDEX_MAX_ATTACHMENTS_PER_TASK) break;
    if (!raw || typeof raw !== "object") continue;
    const rel = normalizeLocalRelPath(raw.local_rel_path);
    if (!rel) continue;
    if (isSecretLocalAttachment(rel, ensured.projectRealPosix, raw.name)) continue;
    const claimedNode = typeof raw.local_node_id === "string" ? raw.local_node_id.trim() : "";
    if (!claimedNode || claimedNode !== nodeId) continue;
    const size = typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0 && raw.size <= LOCAL_ATTACHMENT_MAX_BYTES
      ? raw.size
      : -1;
    if (size < 0) continue;
    const name = typeof raw.name === "string" && raw.name.trim().length > 0
      ? raw.name.trim().slice(0, 255)
      : (rel.split("/").pop() ?? "file");
    const mime = typeof raw.mime === "string" && raw.mime.trim().length > 0
      ? raw.mime.trim().slice(0, 100)
      : "application/octet-stream";
    const type: "image" | "file" = raw.type === "image" || isImageMimeOrName(mime, name) ? "image" : "file";
    validAttachments.push({
      type,
      name,
      mime,
      size,
      ...(typeof raw.file_id === "string" && raw.file_id.length > 0 ? { file_id: raw.file_id } : {}),
      local_rel_path: rel,
      local_node_id: nodeId,
      local_only: raw.local_only === true,
    });
  }

  if (validAttachments.length === 0) {
    return { ok: true, written: false, count: 0, totalTasks: 0 };
  }

  const indexPath = path.join(ensured.dir, LOCAL_REPLY_INDEX_FILENAME);
  let tasks: Record<string, LocalReplyIndexTaskEntry>;
  try {
    tasks = readExistingReplyIndex(indexPath, nodeId);
  } catch (err: any) {
    return { ok: false, reason: err?.message === "refused_unsafe_reply_index_target" ? "unsafe_reply_index_target" : "read_failed" };
  }

  const nowIso = (input.now ? input.now() : new Date()).toISOString();
  tasks[taskId] = {
    updated_at: nowIso,
    attachments: validAttachments,
  };

  const { json, count: totalTasks } = serializeBoundedReplyIndex(nodeId, tasks);
  const tmpName = `.${LOCAL_REPLY_INDEX_FILENAME}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(ensured.dir, tmpName);
  const flags =
    fsConstants.O_WRONLY
    | fsConstants.O_CREAT
    | fsConstants.O_EXCL
    | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

  let fd: number;
  try {
    fd = openSync(tmpPath, flags, 0o600);
  } catch {
    return { ok: false, reason: "tmp_open_failed" };
  }
  try {
    try { fchmodSync(fd, 0o600); } catch { /* best-effort on Windows */ }
    writeSync(fd, json, null, "utf8");
  } catch {
    try { closeSync(fd); } catch {}
    try { unlinkSync(tmpPath); } catch {}
    return { ok: false, reason: "tmp_write_failed" };
  }
  try { closeSync(fd); } catch {}

  try {
    // Re-check target right before atomic rename: never replace a symlink or hardlink.
    try {
      const existingSt = lstatSync(indexPath);
      if (existingSt.isSymbolicLink() || !existingSt.isFile() || (typeof existingSt.nlink === "number" && existingSt.nlink > 1)) {
        try { unlinkSync(tmpPath); } catch {}
        return { ok: false, reason: "unsafe_reply_index_target" };
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        try { unlinkSync(tmpPath); } catch {}
        return { ok: false, reason: "target_inspect_failed" };
      }
    }
    try { chmodSync(tmpPath, 0o600); } catch { /* best-effort on Windows */ }
    renameOverExistingSync(tmpPath, indexPath);
  } catch {
    try { unlinkSync(tmpPath); } catch {}
    return { ok: false, reason: "atomic_rename_failed" };
  }

  return { ok: true, written: true, count: validAttachments.length, totalTasks };
}

/**
 * #6012 follow-up — Read-only lookup checking whether `localRelPath` was
 * previously emitted by this node (`nodeId`) in its own
 * `<projectDir>/.anet/local-attachments/reply-index.json`.
 *
 * Security invariants:
 *  - Never creates directories or writes anything on disk.
 *  - Never follows symlinks along `.anet`, `.anet/local-attachments`, or `reply-index.json`.
 *  - Rejects hardlinks (`nlink > 1`) and oversized index files (`> LOCAL_REPLY_INDEX_MAX_BYTES`).
 *  - Requires exact `version === 1`, `doc.node_id === nodeId`, and `entry.local_node_id === nodeId`.
 *  - Fail-closed: any missing/corrupt/unsafe index returns `false` without throwing.
 */
export function hasOwnReplyIndexLocalRelPath(
  projectDir: string,
  nodeId: string,
  localRelPath: string,
): boolean {
  const cleanNodeId = typeof nodeId === "string" ? nodeId.trim() : "";
  const targetRel = normalizeLocalRelPath(localRelPath);
  if (!cleanNodeId || !targetRel || !projectDir?.trim()) return false;

  let projectReal: string;
  try {
    projectReal = realpathSync(path.resolve(projectDir));
  } catch {
    return false;
  }
  const projectRealPosix = toPosixRelPath(projectReal);
  if (isSecretLocalAttachment(targetRel, projectRealPosix)) return false;

  let cur = projectReal;
  for (const seg of [".anet", "local-attachments"]) {
    cur = path.join(cur, seg);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch {
      return false;
    }
  }

  const indexPath = path.join(cur, LOCAL_REPLY_INDEX_FILENAME);
  let tasks: Record<string, LocalReplyIndexTaskEntry>;
  try {
    tasks = readExistingReplyIndex(indexPath, cleanNodeId);
  } catch {
    return false;
  }
  for (const entry of Object.values(tasks)) {
    for (const att of entry.attachments) {
      if (att.local_node_id === cleanNodeId && att.local_rel_path === targetRel) {
        return true;
      }
    }
  }
  return false;
}
