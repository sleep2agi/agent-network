// Sweep abandoned external direct-upload `<uploadsRoot>/.index/<file_id>.json`
// entries stuck in `status: "pending"` past their retention window (default 24h).
//
// When a client calls POST /api/uploads/presign and then cancels or drops before
// POST /api/uploads/complete, Hub already wrote a `status: "pending"` JSON index
// entry (hidden from /api/files/:id with 404). Presigned PUT URLs expire within
// minutes, so any entry still `pending` after 24h is permanently orphaned.
//
// Safety invariants (fail-closed):
//   - Only inspects regular non-symlink `<file_id>.json` files inside `<uploadsRoot>/.index`.
//   - Only unlinks entries that pass `validateIndexEntry`, have `status === "pending"`,
//     have external `storage` metadata, and carry a valid `uploaded_at` timestamp older
//     than `maxAgeHours`.
//   - Never touches `status: "ready"` entries, local-disk entries (absent `status`/`storage`),
//     corrupt JSON, `.tmp` files, symlinks, or remote cloud objects.
//   - Yields to the event loop every `chunkSize` files so large `.index/` directories
//     never introduce event-loop stalls.

import { lstatSync, readdirSync, readFileSync, unlinkSync } from "fs";
import { join } from "path";
import {
  FILE_ID_REGEX,
  getUploadsRoot,
  isPathInsideUploadsRoot,
  validateIndexEntry,
  type RemoteStorageIndexMeta,
} from "./uploads.js";

export const PENDING_UPLOAD_GC_HOURS_ENV = "COMMHUB_PENDING_UPLOAD_GC_HOURS";
export const PENDING_UPLOAD_GC_HOURS_DEFAULT = 24;
export const PENDING_UPLOAD_GC_MAX_DELETES_DEFAULT = 500;
const DEFAULT_CHUNK_SIZE = 200;

export type PendingUploadRemoteDeleteOutcome = {
  ok: boolean;
  deleted?: boolean;
  skipped?: boolean;
  nonRetryable?: boolean;
  status?: number;
  error?: string;
};

export type PendingUploadRemoteDeleter = (entry: {
  file_id: string;
  network_id?: string;
  storage: RemoteStorageIndexMeta;
}) => Promise<PendingUploadRemoteDeleteOutcome>;

export type PendingUploadSweepResult = {
  scanned: number;
  deleted: number;
  remoteDeleted: number;
  remoteFailed: number;
  ids: string[];
  ageHours: number;
};

export function readPendingUploadGcHours(raw = process.env[PENDING_UPLOAD_GC_HOURS_ENV]): number {
  if (raw === undefined || raw === "") return PENDING_UPLOAD_GC_HOURS_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return PENDING_UPLOAD_GC_HOURS_DEFAULT;
  return n;
}

export async function sweepStalePendingUploads(opts: {
  uploadsRoot?: string;
  olderThanHours?: number;
  nowMs?: number;
  maxDeletes?: number;
  dryRun?: boolean;
  chunkSize?: number;
  deleteRemoteObject?: PendingUploadRemoteDeleter;
} = {}): Promise<PendingUploadSweepResult> {
  const ageHours = opts.olderThanHours ?? readPendingUploadGcHours();
  if (!(ageHours > 0)) {
    return { scanned: 0, deleted: 0, remoteDeleted: 0, remoteFailed: 0, ids: [], ageHours: 0 };
  }

  const root = opts.uploadsRoot ?? getUploadsRoot();
  const indexDir = join(root, ".index");
  let names: string[];
  try {
    names = readdirSync(indexDir);
  } catch (e: any) {
    if (e?.code === "ENOENT") return { scanned: 0, deleted: 0, remoteDeleted: 0, remoteFailed: 0, ids: [], ageHours };
    throw e;
  }

  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = ageHours * 60 * 60 * 1000;
  const maxDeletes = opts.maxDeletes ?? PENDING_UPLOAD_GC_MAX_DELETES_DEFAULT;
  const chunkSize = Math.max(1, opts.chunkSize ?? DEFAULT_CHUNK_SIZE);

  let scanned = 0;
  let deleted = 0;
  let remoteDeleted = 0;
  let remoteFailed = 0;
  const ids: string[] = [];

  for (let i = 0; i < names.length; i++) {
    if (i > 0 && i % chunkSize === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    if (ids.length >= maxDeletes) break;

    const name = names[i];
    if (!name.endsWith(".json")) continue;
    const fileId = name.slice(0, -5);
    if (!FILE_ID_REGEX.test(fileId)) continue;

    const fullPath = join(indexDir, name);
    if (!isPathInsideUploadsRoot(fullPath, root)) continue;

    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;

    scanned++;

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(fullPath, "utf8"));
    } catch {
      continue;
    }
    if (!validateIndexEntry(parsed)) continue;
    if (parsed.file_id !== fileId) continue;
    if (parsed.status !== "pending") continue;
    if (!parsed.storage) continue;

    const uploadedAtMs = typeof parsed.uploaded_at === "string" ? Date.parse(parsed.uploaded_at) : NaN;
    if (!Number.isFinite(uploadedAtMs)) continue;
    if (nowMs - uploadedAtMs < maxAgeMs) continue;

    if (opts.dryRun) {
      ids.push(fileId);
      continue;
    }

    if (opts.deleteRemoteObject) {
      let rem: PendingUploadRemoteDeleteOutcome;
      try {
        rem = await opts.deleteRemoteObject({
          file_id: fileId,
          network_id: parsed.network_id,
          storage: parsed.storage,
        });
      } catch (e: any) {
        rem = { ok: false, nonRetryable: false, error: e?.message ? String(e.message) : "remote_delete_threw" };
      }
      if (rem.ok) {
        if (rem.deleted) remoteDeleted++;
      } else {
        remoteFailed++;
        // Transient error (5xx / network timeout): keep `.index/<id>.json` so the next hourly
        // sweep retries remote deletion instead of permanently leaking the S3 orphan object.
        // Non-retryable permission error (e.g. 401/403 IAM without DeleteObject): still unlink
        // the stale local index so local GC never wedges indefinitely.
        if (!rem.nonRetryable) continue;
      }

      // Re-verify still `pending` after async remote call before unlinking local index.
      try {
        const latest = JSON.parse(readFileSync(fullPath, "utf8"));
        if (!validateIndexEntry(latest) || latest.file_id !== fileId || latest.status !== "pending") {
          continue;
        }
      } catch {
        continue;
      }
    }

    try {
      unlinkSync(fullPath);
      deleted++;
      ids.push(fileId);
    } catch {
      // File may have been completed/removed concurrently; skip safely.
    }
  }

  return { scanned, deleted, remoteDeleted, remoteFailed, ids, ageHours };
}
