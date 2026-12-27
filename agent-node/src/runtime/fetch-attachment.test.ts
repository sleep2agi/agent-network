// Unit tests for fetch-attachment.ts.
//
// Coverage matrix:
//   - file_id present → HTTP GET /api/files/<id> with Bearer auth,
//     stream-to-disk with chmod 600 atomic rename
//   - file_id absent + local path exists → returns path as-is
//   - file_id absent + local path missing → not_found error
//   - bad file_id (regex fail) → file_id_invalid, no HTTP call
//   - hub 404 → not_found
//   - hub 401 → auth_failed
//   - 🔴 Content-Length > cap → size_exceeded BEFORE consuming bytes
//   - 🔴 stream byte counter > cap → size_exceeded MID-FLIGHT (Content-Length lied)
//     per team rule: assume-unit-before-threshold — verifies cap unit is BYTES
//     not chunks, and the abort point is mid-stream not after-read.
//   - cache hit → fresh Hub metadata and local digest, no blob download
//   - sweeper purges files older than TTL, keeps fresh

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import {
  resolveAttachmentToLocalPath,
  sweepAttachmentCacheOnce,
  FILE_ID_REGEX,
  DEFAULT_MAX_BYTES,
  CACHE_TTL_MS,
} from "./fetch-attachment";
import { mkdirSync, writeFileSync, existsSync, statSync, rmSync, readFileSync, symlinkSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { AttachmentDescriptor, ResolveAttachmentDeps } from "./fetch-attachment";

const TEST_ROOT = "/tmp/fetch-attachment-test";
function freshCacheDir(): string {
  const d = join(TEST_ROOT, `case-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(d, { recursive: true });
  return d;
}
function cleanupCacheRoot() {
  try { rmSync(TEST_ROOT, { recursive: true, force: true }); } catch { /* ok */ }
}

beforeEach(cleanupCacheRoot);
afterEach(cleanupCacheRoot);

describe("FILE_ID_REGEX matches server contract", () => {
  test("accepts the same shapes the hub accepts", () => {
    expect(FILE_ID_REGEX.test("abcDEF12")).toBe(true);
    expect(FILE_ID_REGEX.test("a".repeat(64))).toBe(true);
    expect(FILE_ID_REGEX.test("with_under_score-and-dash_1234567890")).toBe(true);
  });
  test("rejects path-traversal + length-out-of-range", () => {
    expect(FILE_ID_REGEX.test("short")).toBe(false);
    expect(FILE_ID_REGEX.test("../../etc/passwd")).toBe(false);
    expect(FILE_ID_REGEX.test("a".repeat(65))).toBe(false);
    expect(FILE_ID_REGEX.test("has spaces")).toBe(false);
    expect(FILE_ID_REGEX.test("has/slash/in/id")).toBe(false);
  });
});

describe("resolveAttachmentToLocalPath — file_id path", () => {
  test("hub 200 OK → bytes written to cache + chmod 600 + Bearer auth attached", async () => {
    const cacheDir = freshCacheDir();
    const payload = Buffer.from("hello world from cross-host attachment fetch");
    let capturedUrl = "";
    let capturedAuth = "";
    const fakeFetch: typeof fetch = async (url: any, init: any) => {
      capturedUrl = String(url);
      capturedAuth = (init?.headers as any)?.Authorization || "";
      return new Response(payload, {
        status: 200,
        headers: { "Content-Type": "application/octet-stream", "Content-Length": String(payload.length) },
      });
    };
    const r = await resolveAttachmentToLocalPath(
      { file_id: "abcdefgh12", size: payload.length, name: "msg.png", mime: "image/png" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_test123", cacheDir, fetch: fakeFetch },
    );
    if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
    expect(r.cached).toBe(false);
    expect(r.bytes).toBe(payload.length);
    expect(existsSync(r.localPath)).toBe(true);
    expect(readFileSync(r.localPath)).toEqual(payload);
    const mode = statSync(r.localPath).mode & 0o777;
    expect(mode).toBe(0o600);                 // chmod 600 on cache file
    expect(capturedUrl).toBe("http://hub.test:9200/api/files/abcdefgh12");
    expect(capturedAuth).toBe("Bearer ntok_test123");
    // Filename uses ext picked from name
    expect(r.localPath.endsWith(".png")).toBe(true);
  });

  test("file_id_invalid before any HTTP call (path traversal attempt)", async () => {
    const cacheDir = freshCacheDir();
    let called = false;
    const fakeFetch: typeof fetch = async () => { called = true; return new Response("", { status: 200 }); };
    const r = await resolveAttachmentToLocalPath(
      { file_id: "../../etc/passwd" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, fetch: fakeFetch },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("file_id_invalid");
    expect(called).toBe(false);
  });

  test("hub 404 → not_found code", async () => {
    const cacheDir = freshCacheDir();
    const fakeFetch: typeof fetch = async () =>
      new Response('{"ok":false,"error":"not_found"}', { status: 404 });
    const r = await resolveAttachmentToLocalPath(
      { file_id: "missing_id_x123" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, fetch: fakeFetch },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("not_found");
  });

  test("hub 401 → auth_failed code", async () => {
    const cacheDir = freshCacheDir();
    const fakeFetch: typeof fetch = async () => new Response('{"ok":false}', { status: 401 });
    const r = await resolveAttachmentToLocalPath(
      { file_id: "valid_id_abc12" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_revoked", cacheDir, fetch: fakeFetch },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("auth_failed");
  });
});

describe("resolveAttachmentToLocalPath — size cap (🔴 通信龙 nit: BYTE unit + mid-stream abort)", () => {
  test("Content-Length > cap → size_exceeded with declared-and-cap surfaced + no cache file written", async () => {
    const cacheDir = freshCacheDir();
    const maxBytes = 1024;             // 1 KiB cap
    const declared = 1024 * 1024 * 10;  // hub claims 10 MiB
    const fakeFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          pull(controller) { controller.close(); },
        }),
        { status: 200, headers: { "Content-Length": String(declared) } },
      );
    const r = await resolveAttachmentToLocalPath(
      { file_id: "bigfile_abcd1234" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, maxBytes, fetch: fakeFetch },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("size_exceeded");
    expect(r.error).toContain(String(declared));
    expect(r.error).toContain(String(maxBytes));
    expect(r.error).toContain("refused pre-stream");   // path: pre-check branch
    // No cache file should be left behind (no .tmp leak either)
    const { readdirSync } = require("node:fs");
    const entries = readdirSync(cacheDir);
    expect(entries.length).toBe(0);
  });

  test("Content-Length lies (says small, sends big) → size_exceeded MID-STREAM with cleanup", async () => {
    const cacheDir = freshCacheDir();
    const maxBytes = 100;              // 100-byte cap
    const declared = 50;               // hub LIES — declares 50
    const chunkSize = 80;              // one chunk = 80 bytes (under cap)
    const totalChunks = 5;             // total = 400 bytes (4× cap)
    let chunksSent = 0;
    const fakeFetch: typeof fetch = async () =>
      new Response(
        new ReadableStream({
          async pull(controller) {
            if (chunksSent >= totalChunks) {
              controller.close();
              return;
            }
            chunksSent++;
            controller.enqueue(new Uint8Array(chunkSize).fill(0x42));
          },
        }),
        { status: 200, headers: { "Content-Length": String(declared) } },
      );
    const r = await resolveAttachmentToLocalPath(
      { file_id: "lyinghub_xyz123" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, maxBytes, fetch: fakeFetch },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("size_exceeded");
    expect(r.error).toContain("mid-flight");
    // The stream MUST have been aborted mid-flight — we should have
    // consumed strictly fewer than totalChunks before the cap tripped.
    // 100-byte cap with 80-byte chunks → trips after chunk 2 (160 > 100).
    expect(chunksSent).toBeLessThan(totalChunks);
    expect(chunksSent).toBeGreaterThanOrEqual(2);   // chunk 1 alone is 80 < 100 → keep going; chunk 2 makes 160 > 100 → abort
    // No leaked .tmp files in cache dir
    const { readdirSync } = require("node:fs");
    const entries = readdirSync(cacheDir);
    expect(entries.filter((e: string) => e.endsWith(".tmp") || e.endsWith(`.tmp-${process.pid}`)).length).toBe(0);
  });

  test("DEFAULT_MAX_BYTES is 50 MiB unless COMMHUB_ATTACHMENT_MAX_BYTES is set (current process is unset → 50 MiB)", () => {
    // Lock the unit so future bumps are deliberate.
    if (!process.env.COMMHUB_ATTACHMENT_MAX_BYTES) {
      expect(DEFAULT_MAX_BYTES).toBe(50 * 1024 * 1024);
    }
  });
});

describe("resolveAttachmentToLocalPath — trusted local path fallback (single-host / feishu compat)", () => {
  test("no file_id + path inside cache root → returns canonical path, no HTTP call", async () => {
    const cacheDir = freshCacheDir();
    const localFile = join(cacheDir, "single-host.png");
    writeFileSync(localFile, Buffer.from([1, 2, 3, 4, 5]));
    let called = false;
    const fakeFetch: typeof fetch = async () => { called = true; return new Response(""); };
    const r = await resolveAttachmentToLocalPath(
      { path: localFile, mime: "image/png" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, fetch: fakeFetch },
    );
    if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
    expect(r.localPath).toBe(localFile);
    expect(r.cached).toBe(true);
    expect(r.bytes).toBe(5);
    expect(called).toBe(false);
  });

  test("configured Feishu root remains a compatible trusted drop-zone", async () => {
    const cacheDir = freshCacheDir();
    const feishuRoot = join(TEST_ROOT, "configured-feishu");
    mkdirSync(feishuRoot, { recursive: true });
    const localFile = join(feishuRoot, "inbound.png");
    writeFileSync(localFile, Buffer.from([6, 7, 8]));
    const r = await resolveAttachmentToLocalPath(
      { path: localFile, mime: "image/png" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, trustedLocalRoots: [cacheDir, feishuRoot] },
    );
    if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
    expect(r.localPath).toBe(localFile);
    expect(r.bytes).toBe(3);
  });

  test("existing file outside trusted roots is rejected", async () => {
    const cacheDir = freshCacheDir();
    const outsideDir = join(TEST_ROOT, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const outside = join(outsideDir, "host-secret.txt");
    writeFileSync(outside, "host secret");
    const r = await resolveAttachmentToLocalPath(
      { path: outside, mime: "image/png" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, trustedLocalRoots: [cacheDir] },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("untrusted_local_path");
  });

  test("symlink inside a trusted root cannot escape to another host file", async () => {
    const cacheDir = freshCacheDir();
    const outsideDir = join(TEST_ROOT, "outside-symlink");
    mkdirSync(outsideDir, { recursive: true });
    const outside = join(outsideDir, "host-secret.txt");
    writeFileSync(outside, "host secret");
    const link = join(cacheDir, "looks-like-image.png");
    symlinkSync(outside, link);
    const r = await resolveAttachmentToLocalPath(
      { path: link, mime: "image/png" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, trustedLocalRoots: [cacheDir] },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("untrusted_local_path");
  });

  test("no file_id + path does NOT exist → not_found error", async () => {
    const cacheDir = freshCacheDir();
    const r = await resolveAttachmentToLocalPath(
      { path: "/nonexistent/path/to/missing-attachment.png" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("not_found");
    expect(r.error).toContain("does not exist on this host");
  });

  test("no file_id AND no path → no_file_id_no_path error", async () => {
    const cacheDir = freshCacheDir();
    const r = await resolveAttachmentToLocalPath(
      { mime: "image/png" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir },
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("no_file_id_no_path");
  });
});

describe("resolveAttachmentToLocalPath — cache hit", () => {
  test("same file_id + same size without Hub digest still fetches authenticated bytes", async () => {
    const cacheDir = freshCacheDir();
    const fileId = "cached_abcd1234";
    const payload = Buffer.from("already cached payload bytes");
    const cachedPath = join(cacheDir, `${fileId}.png`);
    writeFileSync(cachedPath, payload);
    let called = false;
    const fakeFetch: typeof fetch = async () => { called = true; return new Response(payload); };
    const r = await resolveAttachmentToLocalPath(
      { file_id: fileId, size: payload.length, name: "x.png" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, fetch: fakeFetch },
    );
    if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
    expect(r.cached).toBe(false);
    expect(r.bytes).toBe(payload.length);
    expect(called).toBe(true);
  });

  test("same file_id + different size → cache miss, re-fetches", async () => {
    const cacheDir = freshCacheDir();
    const fileId = "stalecache_xyz123";
    const stalePayload = Buffer.from("old short");
    const freshPayload = Buffer.from("new longer payload from hub");
    const cachedPath = join(cacheDir, `${fileId}.png`);
    writeFileSync(cachedPath, stalePayload);
    let called = false;
    const fakeFetch: typeof fetch = async () => {
      called = true;
      return new Response(freshPayload, {
        status: 200,
        headers: { "Content-Length": String(freshPayload.length) },
      });
    };
    const r = await resolveAttachmentToLocalPath(
      { file_id: fileId, size: freshPayload.length, name: "x.png" },
      { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, fetch: fakeFetch },
    );
    if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
    expect(r.cached).toBe(false);
    expect(called).toBe(true);
    expect(readFileSync(r.localPath)).toEqual(freshPayload);
  });
});

describe("mid-stream abort leaves no unhandled writer error", () => {
  // 🔴 见证红:改这个测试之前,产品在中止路径上不挂 error 监听器 ⇒ 200 轮里 199 轮
  //    抛出未处理的 ENOENT。修复后 0/200。
  //
  //    机制:小块写时 `open` 系统调用还挂着 write 就返回了;命中上限 → writer.destroy()
  //    (异步,不取消 pending open) → 文件/目录被删 → open 之后才落到已消失的路径 → emit "error"。
  //
  //    🔴 为什么参数必须是**小块**:用 1 MiB 大块复现是 0/60 —— 背压会强制 open 先完成。
  //    CHUNK/CAP 取的就是上面 "Content-Length lies" 那个用例的真值,不要随手调大。
  test("abort under a cleanup that deletes the cache dir emits no unhandled error", async () => {
    const N = 60, CHUNK = 80, CAP = 100;
    const errs: string[] = [];
    const onErr = (e: any) => errs.push(String(e?.message || e));
    process.on("uncaughtException", onErr);
    process.on("unhandledRejection", onErr);
    try {
      for (let i = 0; i < N; i++) {
        const cacheDir = freshCacheDir();
        let sent = 0;
        const fakeFetch: typeof fetch = async () =>
          new Response(new ReadableStream({
            pull(c) { sent++; c.enqueue(new Uint8Array(CHUNK).fill(0x42)); if (sent >= 5) c.close(); },
          }), { status: 200, headers: { "Content-Length": "1" } });
        const r = await resolveAttachmentToLocalPath(
          { file_id: "aborttest_xyz123" },
          { hubUrl: "http://hub.test:9200", authToken: "ntok_x", cacheDir, maxBytes: CAP, fetch: fakeFetch },
        );
        expect(r.ok).toBe(false);
        cleanupCacheRoot();   // 模拟 afterEach:在写者可能还活着时删掉整棵根
      }
      await new Promise(r => setTimeout(r, 300));
    } finally {
      process.off("uncaughtException", onErr);
      process.off("unhandledRejection", onErr);
    }
    expect(errs.filter(e => e.includes("ENOENT"))).toEqual([]);
  });
});

describe("sweepAttachmentCacheOnce", () => {
  test("purges files older than TTL, keeps fresh", () => {
    const cacheDir = freshCacheDir();
    const fresh = join(cacheDir, "fresh_abc1234.png");
    const old = join(cacheDir, "old_xyz12345.png");
    writeFileSync(fresh, Buffer.from("x"));
    writeFileSync(old, Buffer.from("y"));
    // Backdate the old file's mtime
    const oldEnoughMs = Date.now() - (CACHE_TTL_MS + 60_000);
    const { utimesSync } = require("node:fs");
    utimesSync(old, oldEnoughMs / 1000, oldEnoughMs / 1000);
    const r = sweepAttachmentCacheOnce({ cacheDir });
    expect(r.scanned).toBe(2);
    expect(r.purged.length).toBe(1);
    expect(r.purged[0].name).toBe("old_xyz12345.png");
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(r.errors).toBe(0);
  });

  test("no-op when cache dir doesn't exist", () => {
    const r = sweepAttachmentCacheOnce({ cacheDir: "/tmp/this-dir-definitely-does-not-exist-xyz789" });
    expect(r.scanned).toBe(0);
    expect(r.purged.length).toBe(0);
    expect(r.errors).toBe(0);
  });
});

const digestOf = (s: string) => createHash("sha256").update(s).digest("hex");

describe("#1205 authenticated remote attachment integrity", () => {
  const id = "remote_read_1205";
  function fixture() {
    const files = { bytes: "test", hash: digestOf("test"), size: 4, status: 200, downloads: 0, probes: 0 };
    const deps: ResolveAttachmentDeps = { cacheDir: freshCacheDir(), hubUrl: "https://hub.test", authToken: "test-fixture",
      fetch: (async (url: string, init: RequestInit) => {
        if (url.startsWith("https://storage.test/")) {
          expect(new Headers(init.headers).has("Authorization")).toBe(false);
        } else expect(new Headers(init.headers).get("Authorization")).toBe("Bearer test-fixture");
        if (url.endsWith("/direct")) {
          files.probes++;
          return Response.json({ ok: true, mode: "hub", file_id: id, size: files.size, sha256: files.hash }, { status: files.status });
        }
        files.downloads++;
        return new Response(files.bytes, { status: files.status });
      }) as unknown as typeof fetch };
    const resolve = (extra: Partial<AttachmentDescriptor> = {}) => resolveAttachmentToLocalPath({ file_id: id, name: "env", size: 4, ...extra }, deps);
    return { files, deps, resolve };
  }

  function interruptDownloads(onDisconnect: (files: ReturnType<typeof fixture>["files"]) => void, always = false) {
    const setup = fixture();
    const original = setup.deps.fetch!;
    setup.deps.fetch = (async (url: string, init: RequestInit) => {
      const response = await original(url, init);
      if (url.endsWith("/direct") || (!always && setup.files.downloads > 1)) return response;
      let first = true;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (first) {
            first = false;
            controller.enqueue(new TextEncoder().encode("te"));
          } else {
            onDisconnect(setup.files);
            controller.error(new Error("private upstream disconnect detail"));
          }
        },
      }));
    }) as unknown as typeof fetch;
    return setup;
  }

  test("an interrupted stream restarts once with fresh authorization, never appending partial bytes", async () => {
    const { files, deps, resolve } = interruptDownloads(() => {});
    const result = await resolve();
    expect(result).toMatchObject({ ok: true, bytes: 4, cached: false });
    if (!result.ok) throw Error(result.code);
    expect(readFileSync(result.localPath, "utf8")).toBe("test");
    expect(readdirSync(deps.cacheDir)).toHaveLength(1);
    expect(files).toMatchObject({ probes: 2, downloads: 2 });
    expect(await resolve()).toMatchObject({ ok: true, cached: true, localPath: result.localPath });
    expect(files).toMatchObject({ probes: 3, downloads: 2 });
  });

  test("a broken direct stream uses a newly authorized Hub proxy, never the same storage URL", async () => {
    const { deps, files, resolve } = interruptDownloads(() => {});
    const original = deps.fetch!;
    const steps: string[] = [];
    deps.fetch = (async (url: string, init: RequestInit) => {
      steps.push(url);
      if (url.endsWith("/direct")) {
        return Response.json({ ok: true, mode: "direct", url: "https://storage.test/object", file_id: id,
          sha256: files.hash, size: files.size });
      }
      return original(url, init);
    }) as unknown as typeof fetch;
    expect(await resolve()).toMatchObject({ ok: true, bytes: 4 });
    const hub = deps.hubUrl + "/api/files/" + id;
    expect(steps).toEqual([hub + "/direct", "https://storage.test/object", hub + "/direct", hub + "?proxy=1"]);
  });

  test("a revoked authorization or changed object between attempts blocks the second GET", async () => {
    for (const revoked of [true, false]) {
      const { files, deps, resolve } = interruptDownloads(f => {
        if (revoked) f.status = 403;
        else { f.hash = digestOf("else"); f.bytes = "else"; }
      });
      expect(await resolve()).toMatchObject({ ok: false, code: revoked ? "auth_failed" : "integrity_failed" });
      expect(files).toMatchObject({ probes: 2, downloads: 1 });
      expect(readdirSync(deps.cacheDir)).toEqual([]);
    }
  });

  test("two disconnects stop with a sanitized error and no file, including when no size was sent", async () => {
    const { files, deps, resolve } = interruptDownloads(() => {}, true);
    const result = await resolve({ size: undefined });
    expect(result).toMatchObject({ ok: false, code: "fetch_failed" });
    expect(JSON.stringify(result)).not.toContain("private upstream");
    expect(files).toMatchObject({ probes: 2, downloads: 2 });
    expect(readdirSync(deps.cacheDir)).toEqual([]);
  });

  test("a legacy Hub without an authenticated digest cannot authorize a stream retry", async () => {
    const { files, deps, resolve } = interruptDownloads(() => {}, true);
    files.hash = "";
    expect(await resolve()).toMatchObject({ ok: false, code: "fetch_failed" });
    expect(files).toMatchObject({ probes: 1, downloads: 1 });
    expect(readdirSync(deps.cacheDir)).toEqual([]);
  });

  test("rechecks authorization before a cache hit and repairs same-size local corruption", async () => {
    const { files, resolve } = fixture();
    const first = await resolve();
    if (!first.ok) throw Error(first.code);
    expect(first.version).toEqual({ sha256: files.hash });
    expect(await resolve()).toMatchObject({ ok: true, cached: true, localPath: first.localPath, version: first.version });
    expect(files.probes).toBe(2);
    expect(files.downloads).toBe(1);
    writeFileSync(first.localPath, "oops");
    const repaired = await resolve();
    expect(repaired).toMatchObject({ ok: true, cached: false, localPath: first.localPath });
    expect(readFileSync(first.localPath, "utf8")).toBe("test");
    files.status = 403;
    expect(await resolve()).toMatchObject({ ok: false, code: "auth_failed" });
    files.status = 404;
    expect(await resolve()).toMatchObject({ ok: false, code: "not_found" });
  });

  test("bytes that disagree with size, descriptor or Hub digest are never published", async () => {
    const { files, deps, resolve } = fixture();
    files.bytes = "abc";
    expect(await resolve()).toMatchObject({ ok: false, code: "integrity_failed" });
    files.bytes = "oops";
    expect(await resolve()).toMatchObject({ ok: false, code: "integrity_failed" });
    files.bytes = "test";
    expect(await resolve({ sha256: digestOf("oops") })).toMatchObject({ ok: false, code: "integrity_failed" });
    expect(await resolve({ size: 3 })).toMatchObject({ ok: false, code: "integrity_failed" });
    expect(await resolve({ sha256: "invalid" })).toMatchObject({ ok: false, code: "integrity_failed" });
    expect(readdirSync(deps.cacheDir)).toEqual([]);
  });

  test("distinct Hub origins and changed authorized contents do not overwrite earlier paths", async () => {
    const { deps, files, resolve } = fixture();
    const first = await resolve();
    deps.hubUrl = "https://second.test";
    const other = await resolve();
    files.bytes = "more";
    files.hash = digestOf("more");
    const changed = await resolve();
    if (!first.ok || !other.ok || !changed.ok) throw Error("missing validated file");
    expect(new Set([first.localPath, other.localPath, changed.localPath]).size).toBe(3);
    expect(readFileSync(first.localPath, "utf8")).toBe("test");
    expect(readFileSync(changed.localPath, "utf8")).toBe("more");
  });

  test("same id in another network or node cannot reuse this cache entry, expired files are fetched again", async () => {
    const { deps, files, resolve } = fixture();
    deps.networkId = "network-a";
    deps.nodeId = "node-1";
    const a = await resolve();
    deps.networkId = "network-b";
    const b = await resolve();
    deps.nodeId = "node-2";
    const c = await resolve();
    if (!a.ok || !b.ok || !c.ok) throw Error("missing verified file");
    expect(new Set([a.localPath, b.localPath, c.localPath]).size).toBe(3);
    expect(files.downloads).toBe(3);
    const expires = statSync(c.localPath).mtimeMs + CACHE_TTL_MS;
    deps.now = () => expires - 1;
    expect(await resolve()).toMatchObject({ ok: true, cached: true, localPath: c.localPath });
    deps.now = () => expires;
    expect(await resolve()).toMatchObject({ ok: true, cached: false, localPath: c.localPath });
    expect(files.downloads).toBe(4);
  });

  test("malformed Hub metadata fails closed, credential-bearing Hub config never triggers HTTP", async () => {
    const { deps, files, resolve } = fixture();
    files.hash = "malformed";
    expect(await resolve()).toMatchObject({ ok: false, code: "integrity_failed" });
    expect(files.downloads).toBe(0);
    for (const hubUrl of ["https://hub.test/?token=do-not-show", "https://user:do-not-show@hub.test", "file:///tmp/test"]) {
      deps.hubUrl = hubUrl;
      const failure = await resolve();
      expect(failure).toMatchObject({ ok: false, code: "hub_unavailable" });
      expect(JSON.stringify(failure)).not.toContain("do-not-show");
    }
    expect(files.probes).toBe(1);
    expect(readdirSync(deps.cacheDir)).toEqual([]);
  });

  test("extensionless UTF-8 text is readable, binary content is never delivered as text", async () => {
    const { files, deps, resolve } = fixture();
    Object.assign(deps, { nodeId: "n_another", trustedLocalAttachmentSender: true });
    files.bytes = "文A";
    files.hash = digestOf(files.bytes);
    expect(await resolve()).toMatchObject({ ok: true, bytes: 4 });
    files.bytes = "MZ\0A";
    files.hash = digestOf(files.bytes);
    expect(await resolve()).toMatchObject({ ok: false, code: "unsupported_attachment" });
    expect(await resolve()).toMatchObject({ ok: false, code: "unsupported_attachment" });
    // On a second machine the local copy can be absent. The authenticated Hub
    // fallback still has to pass the same full text check.
    expect(await resolve({ type: "image", name: undefined })).toMatchObject({ ok: true, bytes: 4 });
    expect(await resolve({ type: "file", local_rel_path: ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_env",
      local_node_id: "n_remote" })).toMatchObject({ ok: false, code: "unsupported_attachment" });
  });

  test("old Hub still serves bytes with header authentication, missing origin is actionable and transport errors stay private", async () => {
    const { deps, resolve } = fixture();
    deps.fetch = (async (url: string) => url.endsWith("/direct") ? new Response("", { status: 404 }) : new Response("test")) as unknown as typeof fetch;
    expect(await resolve({ sha256: digestOf("test") })).toMatchObject({ ok: true, bytes: 4 });
    expect(await resolve({ size: 5 })).toMatchObject({ ok: false, code: "integrity_failed" });
    deps.fetch = (async () => { throw Error("test-fixture private-url"); }) as unknown as typeof fetch;
    const error = await resolve({ size: 5 });
    expect(error).toMatchObject({ ok: false, code: "fetch_failed" });
    expect(JSON.stringify(error)).not.toContain("test-fixture");
    deps.hubUrl = "";
    expect(await resolve()).toMatchObject({ ok: false, code: "hub_unavailable" });
  });
});
