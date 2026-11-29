import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  PENDING_UPLOAD_GC_HOURS_DEFAULT,
  readPendingUploadGcHours,
  sweepStalePendingUploads,
} from "./pending-upload-sweeper.js";

const dirs: string[] = [];

function makeUploadsFixture(): { root: string; indexDir: string } {
  const root = mkdtempSync(join(tmpdir(), "pending-upload-gc-"));
  const indexDir = join(root, ".index");
  mkdirSync(indexDir, { recursive: true });
  dirs.push(root);
  return { root, indexDir };
}

function writeIndex(
  indexDir: string,
  fileId: string,
  overrides: Record<string, unknown> = {},
): string {
  const p = join(indexDir, `${fileId}.json`);
  const base = {
    file_id: fileId,
    date_bucket: "2026-11-28",
    ext: ".png",
    name: "sample.png",
    mime: "image/png",
    size: 1024,
    owner: "admin",
    owner_id: "u_admin",
    network_id: "net_test",
    status: "pending",
    storage: {
      provider: "s3",
      object_key: `anet-files/net_test/2026-11-28/${fileId}.png`,
      sha256: "",
    },
    uploaded_at: "2026-11-28T00:00:00.000Z",
    ...overrides,
  };
  writeFileSync(p, JSON.stringify(base, null, 2));
  return p;
}

afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("pending-upload-sweeper", () => {
  test("readPendingUploadGcHours parses positive, zero/negative disable, and invalid fallback", () => {
    expect(readPendingUploadGcHours(undefined)).toBe(PENDING_UPLOAD_GC_HOURS_DEFAULT);
    expect(readPendingUploadGcHours("")).toBe(PENDING_UPLOAD_GC_HOURS_DEFAULT);
    expect(readPendingUploadGcHours("not-a-number")).toBe(PENDING_UPLOAD_GC_HOURS_DEFAULT);
    expect(readPendingUploadGcHours("48")).toBe(48);
    expect(readPendingUploadGcHours("0")).toBe(0);
    expect(readPendingUploadGcHours("-5")).toBe(-5);
  });

  test("deletes stale pending external uploads while preserving fresh pending, ready, and local entries", async () => {
    const { root, indexDir } = makeUploadsFixture();
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");

    const stalePending = writeIndex(indexDir, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
      uploaded_at: "2026-11-28T11:59:59.000Z",
    });
    const freshPending = writeIndex(indexDir, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", {
      uploaded_at: "2026-11-29T11:00:00.000Z",
    });
    const oldReady = writeIndex(indexDir, "cccccccccccccccccccccccccccccccc", {
      status: "ready",
      uploaded_at: "2026-11-01T00:00:00.000Z",
    });
    const oldLocal = writeIndex(indexDir, "dddddddddddddddddddddddddddddddd", {
      status: undefined,
      storage: undefined,
      uploaded_at: "2026-11-01T00:00:00.000Z",
    });

    const r = await sweepStalePendingUploads({ uploadsRoot: root, nowMs, olderThanHours: 24, chunkSize: 2 });
    expect(r.deleted).toBe(1);
    expect(r.ids).toEqual(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
    expect(r.scanned).toBe(4);
    expect(existsSync(stalePending)).toBe(false);
    expect(existsSync(freshPending)).toBe(true);
    expect(existsSync(oldReady)).toBe(true);
    expect(existsSync(oldLocal)).toBe(true);
  });

  test("fails closed on symlinks, tmp files, corrupt JSON, missing storage, mismatched file_id, and bad timestamps", async () => {
    const { root, indexDir } = makeUploadsFixture();
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");

    const outside = join(root, "outside.json");
    writeFileSync(outside, JSON.stringify({ file_id: "11111111111111111111111111111111", status: "pending" }));
    const linkPath = join(indexDir, "11111111111111111111111111111111.json");
    symlinkSync(outside, linkPath);

    const tmpFile = join(indexDir, "22222222222222222222222222222222.json.tmp");
    writeFileSync(tmpFile, "{}");

    const corrupt = join(indexDir, "33333333333333333333333333333333.json");
    writeFileSync(corrupt, "{bad json");

    const noStorage = writeIndex(indexDir, "44444444444444444444444444444444", {
      storage: undefined,
      uploaded_at: "2026-11-01T00:00:00.000Z",
    });
    const wrongId = writeIndex(indexDir, "55555555555555555555555555555555", {
      file_id: "99999999999999999999999999999999",
      uploaded_at: "2026-11-01T00:00:00.000Z",
    });
    const badTs = writeIndex(indexDir, "66666666666666666666666666666666", {
      uploaded_at: "not-a-date",
    });

    const r = await sweepStalePendingUploads({ uploadsRoot: root, nowMs, olderThanHours: 24 });
    expect(r.deleted).toBe(0);
    expect(r.ids).toEqual([]);
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(linkPath)).toBe(true);
    expect(existsSync(tmpFile)).toBe(true);
    expect(existsSync(corrupt)).toBe(true);
    expect(existsSync(noStorage)).toBe(true);
    expect(existsSync(wrongId)).toBe(true);
    expect(existsSync(badTs)).toBe(true);
  });

  test("honors dryRun, olderThanHours <= 0 kill-switch, maxDeletes cap, and missing index dir", async () => {
    const missing = await sweepStalePendingUploads({
      uploadsRoot: join(tmpdir(), "nonexistent-pending-upload-gc-dir"),
      olderThanHours: 24,
    });
    expect(missing).toEqual({ scanned: 0, deleted: 0, remoteDeleted: 0, remoteFailed: 0, ids: [], ageHours: 24 });

    const { root, indexDir } = makeUploadsFixture();
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");
    const p1 = writeIndex(indexDir, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", { uploaded_at: "2026-11-20T00:00:00.000Z" });
    const p2 = writeIndex(indexDir, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", { uploaded_at: "2026-11-20T00:00:00.000Z" });

    const disabled = await sweepStalePendingUploads({ uploadsRoot: root, nowMs, olderThanHours: 0 });
    expect(disabled).toEqual({ scanned: 0, deleted: 0, remoteDeleted: 0, remoteFailed: 0, ids: [], ageHours: 0 });
    expect(existsSync(p1)).toBe(true);
    expect(existsSync(p2)).toBe(true);

    const dry = await sweepStalePendingUploads({ uploadsRoot: root, nowMs, olderThanHours: 24, dryRun: true });
    expect(dry.deleted).toBe(0);
    expect(dry.ids.length).toBe(2);
    expect(existsSync(p1)).toBe(true);
    expect(existsSync(p2)).toBe(true);

    const capped = await sweepStalePendingUploads({ uploadsRoot: root, nowMs, olderThanHours: 24, maxDeletes: 1 });
    expect(capped.deleted).toBe(1);
    expect(capped.ids.length).toBe(1);
    expect([existsSync(p1), existsSync(p2)].filter(Boolean).length).toBe(1);
  });

  test("deletes remote S3/OSS orphans before unlinking local index, retries transient 5xx, and handles 403/concurrent-ready safely", async () => {
    const { root, indexDir } = makeUploadsFixture();
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");
    const idOk = "10101010101010101010101010101010";
    const id502 = "20202020202020202020202020202020";
    const id403 = "30303030303030303030303030303030";
    const idRace = "40404040404040404040404040404040";
    const pOk = writeIndex(indexDir, idOk, { uploaded_at: "2026-11-20T00:00:00.000Z" });
    const p502 = writeIndex(indexDir, id502, { uploaded_at: "2026-11-20T00:00:00.000Z" });
    const p403 = writeIndex(indexDir, id403, { uploaded_at: "2026-11-20T00:00:00.000Z" });
    const pRace = writeIndex(indexDir, idRace, { uploaded_at: "2026-11-20T00:00:00.000Z" });

    const r = await sweepStalePendingUploads({
      uploadsRoot: root,
      nowMs,
      olderThanHours: 24,
      deleteRemoteObject: async (entry) => {
        if (entry.file_id === idOk) return { ok: true, deleted: true, status: 204 };
        if (entry.file_id === id502) return { ok: false, nonRetryable: false, status: 502, error: "storage_delete_http_502" };
        if (entry.file_id === id403) return { ok: false, nonRetryable: true, status: 403, error: "storage_delete_forbidden" };
        if (entry.file_id === idRace) {
          // Simulate concurrent completion flipping status to ready mid-flight
          writeIndex(indexDir, idRace, { status: "ready", uploaded_at: "2026-11-20T00:00:00.000Z" });
          return { ok: true, deleted: false, skipped: true };
        }
        return { ok: true, deleted: false };
      },
    });

    expect(r.remoteDeleted).toBe(1);
    expect(r.remoteFailed).toBe(2);
    expect(r.deleted).toBe(2); // idOk + id403 (nonRetryable cleans local index)
    expect(existsSync(pOk)).toBe(false);
    expect(existsSync(p403)).toBe(false);
    expect(existsSync(p502)).toBe(true); // transient 502 kept for next sweep retry
    expect(existsSync(pRace)).toBe(true); // concurrently completed entry never unlinked
  });
});
