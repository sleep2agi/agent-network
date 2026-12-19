// #221 — unit tests for the upload primitives. The HTTP wire-up + Bun
// multipart parsing lives in server/src/index.ts; this file pins the
// path / regex / rate-limit / attachment-schema invariants that the
// 6-item security checklist depends on.
//
// Coverage matrix:
//   1. file_id regex accepts server-generated ids + rejects traversal attempts
//   2. sanitizeExt strips client-side filename paths, lowercases ext
//   3. buildStoragePath rejects malformed id / ext, places file under date bucket
//   4. isPathInsideUploadsRoot defends against symlink / traversal escape
//   5. UploadRateLimiter — first call allowed, exhausting bucket blocks, window expiry resets
//   6. validateAttachments accepts MCP-compatible shape, rejects too-many / bad type / bad file_id
//   7. validateIndexEntry refuses tampered shapes
//   8. indexEntryPath rejects malformed file_id
import { describe, expect, test } from "bun:test";
import {
  FILE_ID_REGEX,
  MAX_UPLOAD_BYTES,
  PRESIGN_RATE_MAX_PER_WINDOW,
  PRESIGN_RATE_WINDOW_MS,
  UploadRateLimiter,
  UPLOAD_RATE_MAX_PER_WINDOW,
  UPLOAD_RATE_WINDOW_MS,
  buildStoragePath,
  generateFileId,
  getDateBucket,
  indexEntryPath,
  isPathInsideUploadsRoot,
  sanitizeExt,
  sharedPresignRateLimiter,
  sharedUploadRateLimiter,
  validateAttachments,
  validateIndexEntry,
} from "./uploads";

describe("FILE_ID_REGEX", () => {
  test("accepts the server-generated uuidv4-without-hyphens shape (32 hex chars)", () => {
    for (let i = 0; i < 20; i++) {
      const id = generateFileId();
      expect(FILE_ID_REGEX.test(id)).toBe(true);
      expect(id.length).toBe(32);
    }
  });

  test("rejects every directory-traversal attempt a client might try", () => {
    const traversals = [
      "../foo",
      "..%2Ffoo",
      "foo/bar",
      "foo\\bar",
      "foo.bar",
      ".bashrc",
      "/etc/passwd",
      "foo bar",
      "",
      "abc", // too short
      "x".repeat(65), // too long
    ];
    for (const t of traversals) {
      expect(FILE_ID_REGEX.test(t)).toBe(false);
    }
  });
});

describe("sanitizeExt", () => {
  test("returns a leading-dot lowercase extension for a normal filename", () => {
    expect(sanitizeExt("photo.PNG")).toBe(".png");
    expect(sanitizeExt("report.pdf")).toBe(".pdf");
    expect(sanitizeExt("archive.tar.gz")).toBe(".gz");
  });

  test("strips any client-supplied directory prefix before reading the ext", () => {
    // The handler must NEVER use the client filename for storage paths,
    // but the ext is allowed through for nicer URLs. We still strip any
    // path separator the client tries to sneak in.
    expect(sanitizeExt("../../etc/passwd.jpg")).toBe(".jpg");
    expect(sanitizeExt("..\\..\\windows\\boot.ini")).toBe(".ini");
    expect(sanitizeExt("foo/bar/baz.html")).toBe(".html");
  });

  test("returns empty string for missing / weird inputs", () => {
    expect(sanitizeExt(undefined)).toBe("");
    expect(sanitizeExt(null)).toBe("");
    expect(sanitizeExt("")).toBe("");
    expect(sanitizeExt("noext")).toBe("");
    // ".bashrc" → ".bashrc" is acceptable: storage uses the server-generated
    // file_id, so the file lands as "<file_id>.bashrc". The download handler
    // forces Content-Disposition: attachment + X-Content-Type-Options: nosniff,
    // so the ext can't be leveraged to execute / mis-render the file.
    expect(sanitizeExt(".bashrc")).toBe(".bashrc");
    // ext > 16 chars is rejected; "extensiontoolong1" is 17 chars.
    expect(sanitizeExt("foo.extensiontoolong1")).toBe("");
  });

  test("rejects exts with non-alphanumeric characters", () => {
    expect(sanitizeExt("payload.exe;.png")).toBe(".png");
    expect(sanitizeExt("foo.<script>")).toBe("");
  });
});

describe("buildStoragePath", () => {
  test("places the file under a YYYY-MM-DD bucket with file_id+ext as the name", () => {
    const now = new Date("2026-06-11T03:00:00Z");
    const r = buildStoragePath("abcdef1234567890abcdef1234567890", ".png", {
      uploadsRoot: "/srv/uploads",
      now,
    });
    expect(r.dateBucket).toBe("2026-06-11");
    expect(r.relativePath).toBe("2026-06-11/abcdef1234567890abcdef1234567890.png");
    expect(r.absolutePath).toBe("/srv/uploads/2026-06-11/abcdef1234567890abcdef1234567890.png");
  });

  test("rejects malformed file_id", () => {
    expect(() => buildStoragePath("../etc/passwd", ".png", { uploadsRoot: "/srv" })).toThrow(/invalid/);
    expect(() => buildStoragePath("ok", ".png", { uploadsRoot: "/srv" })).toThrow(/invalid/);
  });

  test("rejects malformed ext", () => {
    expect(() => buildStoragePath(generateFileId(), "../passwd", { uploadsRoot: "/srv" })).toThrow(/invalid/);
    expect(() => buildStoragePath(generateFileId(), ".x".repeat(40), { uploadsRoot: "/srv" })).toThrow(/invalid/);
  });

  test("allows empty ext", () => {
    const r = buildStoragePath(generateFileId(), "", { uploadsRoot: "/srv" });
    expect(r.relativePath.endsWith("/")).toBe(false);
    expect(r.relativePath.includes(".")).toBe(false);
  });
});

describe("getDateBucket", () => {
  test("uses UTC so the bucket is consistent across hub timezones", () => {
    expect(getDateBucket(new Date("2026-06-11T23:59:59Z"))).toBe("2026-06-11");
    expect(getDateBucket(new Date("2026-06-12T00:00:01Z"))).toBe("2026-06-12");
  });
});

describe("isPathInsideUploadsRoot", () => {
  test("true for a normal nested path", () => {
    expect(isPathInsideUploadsRoot("/srv/uploads/2026-06-11/abc.png", "/srv/uploads")).toBe(true);
  });

  test("false for an upward traversal that lands outside the root", () => {
    expect(isPathInsideUploadsRoot("/srv/uploads/../etc/passwd", "/srv/uploads")).toBe(false);
    expect(isPathInsideUploadsRoot("/etc/passwd", "/srv/uploads")).toBe(false);
  });

  test("false for the root itself (must be a file underneath, not the root dir)", () => {
    expect(isPathInsideUploadsRoot("/srv/uploads", "/srv/uploads")).toBe(false);
  });
});

describe("UploadRateLimiter", () => {
  test("first N calls within window are allowed; the (N+1)th is blocked", () => {
    const lim = new UploadRateLimiter(60_000, 3); // 3 per minute
    const t0 = 1_700_000_000_000;
    const a1 = lim.check("token-x", t0);
    const a2 = lim.check("token-x", t0 + 100);
    const a3 = lim.check("token-x", t0 + 200);
    const a4 = lim.check("token-x", t0 + 300);
    expect(a1.allowed).toBe(true);
    expect(a2.allowed).toBe(true);
    expect(a3.allowed).toBe(true);
    expect(a4.allowed).toBe(false);
    if (!a4.allowed) {
      expect(a4.retryAfterMs).toBeGreaterThan(0);
      expect(a4.retryAfterMs).toBeLessThanOrEqual(60_000);
    }
  });

  test("different keys are isolated", () => {
    const lim = new UploadRateLimiter(60_000, 1);
    expect(lim.check("alice", 1).allowed).toBe(true);
    expect(lim.check("alice", 2).allowed).toBe(false);
    expect(lim.check("bob", 3).allowed).toBe(true);
  });

  test("window expiry resets the bucket", () => {
    const lim = new UploadRateLimiter(60_000, 1);
    const t0 = 1_700_000_000_000;
    expect(lim.check("token-x", t0).allowed).toBe(true);
    expect(lim.check("token-x", t0 + 30_000).allowed).toBe(false);
    expect(lim.check("token-x", t0 + 60_001).allowed).toBe(true);
  });

  test("default constructor matches documented public defaults", () => {
    const lim = new UploadRateLimiter();
    expect(UPLOAD_RATE_WINDOW_MS).toBe(60 * 60 * 1000);
    expect(UPLOAD_RATE_MAX_PER_WINDOW).toBe(60);
    for (let i = 0; i < UPLOAD_RATE_MAX_PER_WINDOW; i++) {
      expect(lim.check("token-y", 1 + i).allowed).toBe(true);
    }
    expect(lim.check("token-y", 1000).allowed).toBe(false);
  });

  test("caps in-memory state by evicting oldest entries past maxEntries", () => {
    // A small maxEntries lets us drive the eviction path deterministically.
    // Without this cap the limiter would grow unbounded under an IP-flood
    // (public-facing hub, IPv6 rotation makes each request a "new" key).
    const lim = new UploadRateLimiter(60_000, 5, 4);
    const t0 = 1_700_000_000_000;
    // Fill to cap with non-expired entries — eviction should fire on insert 5.
    for (let i = 0; i < 4; i++) {
      lim.check(`key-${i}`, t0);
    }
    expect(lim.size()).toBe(4);
    lim.check("key-new", t0 + 100);
    expect(lim.size()).toBeLessThanOrEqual(4);
    // Hitting an EXISTING key while at cap must NOT trigger an eviction
    // (an attacker hitting the same key shouldn't push out other callers).
    const beforeSize = lim.size();
    lim.check("key-new", t0 + 200);
    expect(lim.size()).toBe(beforeSize);
  });

  test("peek checks quota without mutating state or inserting entries", () => {
    const lim = new UploadRateLimiter(60_000, 2, 10);
    const t0 = 1_700_000_000_000;
    expect(lim.peek("fresh", t0)).toEqual({ allowed: true, remaining: 2, resetAt: t0 + 60_000 });
    expect(lim.size()).toBe(0);

    expect(lim.check("fresh", t0).allowed).toBe(true);
    expect(lim.peek("fresh", t0 + 1_000)).toEqual({ allowed: true, remaining: 1, resetAt: t0 + 60_000 });
    expect(lim.check("fresh", t0 + 2_000).allowed).toBe(true);
    expect(lim.peek("fresh", t0 + 3_000)).toEqual({ allowed: false, remaining: 0, resetAt: t0 + 60_000, retryAfterMs: 57_000 });
    // After window expiry, peek reports allowed without inserting or rewriting state.
    expect(lim.peek("fresh", t0 + 60_001)).toEqual({ allowed: true, remaining: 2, resetAt: t0 + 120_001 });
  });

  test("presign anti-abuse limiter is distinct from upload quota limiter and preserves 60/hour cap (#6384)", () => {
    expect(PRESIGN_RATE_WINDOW_MS).toBe(UPLOAD_RATE_WINDOW_MS);
    expect(PRESIGN_RATE_MAX_PER_WINDOW).toBe(UPLOAD_RATE_MAX_PER_WINDOW);
    expect(PRESIGN_RATE_MAX_PER_WINDOW).toBe(60);
    expect(sharedPresignRateLimiter).not.toBe(sharedUploadRateLimiter);
  });
});

describe("validateAttachments", () => {
  test("undefined / null input → empty array", () => {
    const a = validateAttachments(undefined);
    expect(a.ok).toBe(true);
    if (a.ok) expect(a.attachments).toEqual([]);
    const b = validateAttachments(null);
    expect(b.ok).toBe(true);
    if (b.ok) expect(b.attachments).toEqual([]);
  });

  test("rejects non-array input", () => {
    expect(validateAttachments("nope").ok).toBe(false);
    expect(validateAttachments({}).ok).toBe(false);
  });

  test("accepts a well-formed attachment matching MCP send_task shape", () => {
    const fileId = generateFileId();
    const res = validateAttachments([
      { type: "file", file_id: fileId, name: "photo.png", mime: "image/png", size: 12345 },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.attachments[0].file_id).toBe(fileId);
      expect(res.attachments[0].mime).toBe("image/png");
    }
  });

  test("rejects too many attachments (>20)", () => {
    const fileId = generateFileId();
    const many = Array.from({ length: 21 }, () => ({ type: "file" as const, file_id: fileId }));
    const res = validateAttachments(many);
    expect(res.ok).toBe(false);
  });

  test("rejects invalid file_id (path traversal)", () => {
    const res = validateAttachments([{ type: "file", file_id: "../etc/passwd" }]);
    expect(res.ok).toBe(false);
  });

  test("rejects size larger than MAX_UPLOAD_BYTES", () => {
    const fileId = generateFileId();
    const res = validateAttachments([{ type: "file", file_id: fileId, size: MAX_UPLOAD_BYTES + 1 }]);
    expect(res.ok).toBe(false);
  });

  test("rejects unexpected type", () => {
    const res = validateAttachments([{ type: "image", file_id: generateFileId() }]);
    expect(res.ok).toBe(false);
  });

  test("#6012 preserves local_rel_path, local_only, local_node_id and allows >12MB local_only without file_id", () => {
    const fileId = generateFileId();
    const dual = validateAttachments([
      {
        type: "file",
        file_id: fileId,
        name: "README.md",
        mime: "text/markdown",
        size: 120,
        local_rel_path: "reports/README.md",
        local_node_id: "n_local1",
      },
    ]);
    expect(dual.ok).toBe(true);
    if (dual.ok) {
      expect(dual.attachments[0]).toEqual({
        type: "file",
        file_id: fileId,
        name: "README.md",
        mime: "text/markdown",
        size: 120,
        local_rel_path: "reports/README.md",
        local_node_id: "n_local1",
      });
    }

    const localOnly = validateAttachments([
      {
        type: "file",
        name: "demo.mp4",
        mime: "video/mp4",
        size: MAX_UPLOAD_BYTES * 5,
        local_rel_path: ".anet/local-attachments/20261208/abc_demo.mp4",
        local_only: true,
        local_node_id: "n_local1",
      },
    ]);
    expect(localOnly.ok).toBe(true);
    if (localOnly.ok) {
      expect(localOnly.attachments[0]).toEqual({
        type: "file",
        name: "demo.mp4",
        mime: "video/mp4",
        size: MAX_UPLOAD_BYTES * 5,
        local_rel_path: ".anet/local-attachments/20261208/abc_demo.mp4",
        local_only: true,
        local_node_id: "n_local1",
      });
    }
  });

  test("#6012 rejects unsafe local_rel_path, control chars, >200MB local_only, or file_id-less non-local_only attachments", () => {
    expect(validateAttachments([{ type: "file", local_rel_path: "reports/a.txt" }]).ok).toBe(false);
    expect(validateAttachments([{ type: "file", local_only: true }]).ok).toBe(false);
    // > 200 MiB hard cap for local_only
    expect(
      validateAttachments([{ type: "file", local_only: true, local_rel_path: "videos/huge.mp4", size: 200 * 1024 * 1024 + 1 }]).ok,
    ).toBe(false);
    expect(
      validateAttachments([{ type: "file", local_only: true, local_rel_path: "videos/max.mp4", size: 200 * 1024 * 1024 }]).ok,
    ).toBe(true);
    for (const badPath of [
      "/etc/passwd",
      "../escape.txt",
      "a/../../b",
      "C:/Windows/win.ini",
      "reports\\a.txt",
      "~/a.txt",
      "a\0b.txt",
      "a\nb.txt",
      "a\rb.txt",
      "a\tb.txt",
      "a\x1fb.txt",
      "a\x7fb.txt",
    ]) {
      expect(
        validateAttachments([{ type: "file", local_only: true, local_rel_path: badPath }]).ok,
      ).toBe(false);
    }
    expect(
      validateAttachments([{ type: "file", local_only: true, local_rel_path: "a.txt", local_node_id: "../bad" }]).ok,
    ).toBe(false);
  });
});

describe("validateIndexEntry", () => {
  test("#1205 accepts old index entries and carries only valid optional attachment digests", () => {
    const meta = { file_id: generateFileId(), date_bucket: "2026-06-11", ext: ".png", size: 1 };
    expect(validateIndexEntry(meta)).toBe(true);
    expect(validateIndexEntry({ ...meta, sha256: "bad" })).toBe(false);
    expect(validateIndexEntry({ ...meta, sha256: "a".repeat(64) })).toBe(true);
    expect(validateAttachments([{ ...meta, type: "file", sha256: "bad" }]).ok).toBe(false);
    const result = validateAttachments([{ ...meta, type: "file", sha256: "A".repeat(64) }]);
    expect(result).toMatchObject({ ok: true, attachments: [{ sha256: "a".repeat(64) }] });
  });

  test("accepts a well-formed entry", () => {
    const id = generateFileId();
    expect(
      validateIndexEntry({
        file_id: id,
        date_bucket: "2026-06-11",
        ext: ".png",
        name: "anything",
        mime: "image/png",
        size: 12345,
        uploaded_at: "2026-06-11T03:00:00Z",
      }),
    ).toBe(true);
  });

  test("rejects bad date_bucket (anti-tamper)", () => {
    expect(
      validateIndexEntry({ file_id: generateFileId(), date_bucket: "../etc", ext: ".png", size: 1 }),
    ).toBe(false);
  });

  test("rejects bad ext", () => {
    expect(
      validateIndexEntry({ file_id: generateFileId(), date_bucket: "2026-06-11", ext: "/etc/passwd", size: 1 }),
    ).toBe(false);
  });

  test("rejects size beyond MAX_UPLOAD_BYTES (anti-tamper)", () => {
    expect(
      validateIndexEntry({
        file_id: generateFileId(),
        date_bucket: "2026-06-11",
        ext: "",
        size: MAX_UPLOAD_BYTES + 1,
      }),
    ).toBe(false);
  });
});

describe("indexEntryPath", () => {
  test("returns null on malformed file_id", () => {
    expect(indexEntryPath("../etc/passwd", { uploadsRoot: "/srv" })).toBeNull();
    expect(indexEntryPath("", { uploadsRoot: "/srv" })).toBeNull();
  });

  test("places the index file under <uploadsRoot>/.index/", () => {
    const id = generateFileId();
    const p = indexEntryPath(id, { uploadsRoot: "/srv/up" });
    expect(p).toBe(`/srv/up/.index/${id}.json`);
  });
});

import { stripHostLocalPathsForCrossHostSafe } from "./uploads";

describe("stripHostLocalPathsForCrossHostSafe (#222 cross-host attachment safety)", () => {
  test("strips path when file_id is present (cross-host safe — agent will fetch via /api/files/<id>)", () => {
    const meta = {
      attachments: [
        { type: "file", file_id: "abc12345", path: "/home/hub/uploads/abc12345.png", mime: "image/png" },
      ],
      otherKey: "preserved",
    };
    const out = stripHostLocalPathsForCrossHostSafe(meta);
    expect(out.attachments[0]).toEqual({ type: "file", file_id: "abc12345", mime: "image/png" });
    expect(out.attachments[0].path).toBeUndefined();
    expect(out.otherKey).toBe("preserved");
  });

  test("PRESERVES path when file_id is absent (feishu single-host fallback)", () => {
    // 🔴 通信龙 PR #222 pre-review nit — feishu-bridge ships path-only
    // attachments (writes /work/feishu-attachments/...). If we strip
    // unconditionally those break too. Lock the conditional contract.
    const meta = {
      attachments: [
        { type: "file", path: "/work/feishu-attachments/feishu-local/oc_xxx/img.jpg", mime: "image/jpeg" },
      ],
    };
    const out = stripHostLocalPathsForCrossHostSafe(meta);
    expect(out.attachments[0].path).toBe("/work/feishu-attachments/feishu-local/oc_xxx/img.jpg");
    expect(out.attachments[0].file_id).toBeUndefined();
  });

  test("mixed array: strips path on entries with file_id, preserves on path-only entries", () => {
    const meta = {
      attachments: [
        { type: "file", file_id: "id1xxxxx", path: "/hub/local/id1.png", mime: "image/png" },
        { type: "file", path: "/work/feishu-attachments/x.jpg", mime: "image/jpeg" },
        { type: "file", file_id: "id2yyyyy", mime: "image/gif" },                            // already path-free
      ],
    };
    const out = stripHostLocalPathsForCrossHostSafe(meta);
    expect(out.attachments[0]).toEqual({ type: "file", file_id: "id1xxxxx", mime: "image/png" });
    expect(out.attachments[1]).toEqual({ type: "file", path: "/work/feishu-attachments/x.jpg", mime: "image/jpeg" });
    expect(out.attachments[2]).toEqual({ type: "file", file_id: "id2yyyyy", mime: "image/gif" });
  });

  test("no-op when meta has no attachments array", () => {
    const meta = { something: "else" };
    expect(stripHostLocalPathsForCrossHostSafe(meta)).toBe(meta);
  });

  test("no-op when nothing to strip (returns SAME object reference, not a copy)", () => {
    const meta = { attachments: [{ type: "file", file_id: "x12345xx", mime: "image/png" }] };
    expect(stripHostLocalPathsForCrossHostSafe(meta)).toBe(meta);
  });

  test("handles null / non-object meta gracefully", () => {
    expect(stripHostLocalPathsForCrossHostSafe(null)).toBe(null);
    expect(stripHostLocalPathsForCrossHostSafe(undefined as any)).toBe(undefined);
    expect(stripHostLocalPathsForCrossHostSafe("string" as any)).toBe("string");
  });

  test("handles non-array attachments field gracefully", () => {
    const meta = { attachments: "not-an-array" };
    expect(stripHostLocalPathsForCrossHostSafe(meta)).toBe(meta);
  });
});
