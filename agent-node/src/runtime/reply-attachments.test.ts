import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ensureFilenameExtension,
  fetchHubFileMetadata,
  prepareBuiltinReplyAttachments,
  readSafeLocalFile,
  resolveBuiltinUploadRoots,
  scanReplyAttachmentRefs,
  sniffMimeFromBytes,
} from "./reply-attachments";
import { enrichSendReplyArgsWithAttachments } from "../commhub-mcp";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PDF_BYTES = Buffer.from("%PDF-1.4 sample content\n", "utf-8");

const sandbox = mkdtempSync(join(tmpdir(), "anet-builtin-att-"));
const workDir = join(sandbox, "work");
const cacheDir = join(sandbox, "cache");
const outsideDir = join(sandbox, "outside");
const fakeHome = join(sandbox, "home");

mkdirSync(workDir, { recursive: true });
mkdirSync(join(workDir, "sub"), { recursive: true });
mkdirSync(cacheDir, { recursive: true });
mkdirSync(outsideDir, { recursive: true });
mkdirSync(fakeHome, { recursive: true });

const workPdf = join(workDir, "report.pdf");
const workPng = join(workDir, "sub", "shot.png");
const workNoExtPng = join(workDir, "capture_01");
const workNoExtJson = join(workDir, "summary_data");
const workEmpty = join(workDir, "empty.txt");
const cacheImg = join(cacheDir, "cached.jpg");
const outsideSecret = join(outsideDir, "secret.txt");
const homeSecret = join(fakeHome, "id_rsa");

writeFileSync(workPdf, PDF_BYTES);
writeFileSync(workPng, PNG_BYTES);
writeFileSync(workNoExtPng, PNG_BYTES);
writeFileSync(workNoExtJson, JSON.stringify({ ok: true }));
writeFileSync(workEmpty, "");
writeFileSync(cacheImg, JPEG_BYTES);
writeFileSync(outsideSecret, "top-secret");
writeFileSync(homeSecret, "private-key");

const symlinkEscape = join(workDir, "escape.txt");
const symlinkInternal = join(workDir, "alias.pdf");
const symlinkDir = join(workDir, "linked_sub");
symlinkSync(outsideSecret, symlinkEscape);
symlinkSync(workPdf, symlinkInternal);
symlinkSync(join(workDir, "sub"), symlinkDir);

afterAll(() => {
  try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("#5916 ensureFilenameExtension + sniffMimeFromBytes", () => {
  test("appends extension from mime when filename has no extension", () => {
    expect(ensureFilenameExtension("1625b2bc", "image/jpeg")).toBe("1625b2bc.jpg");
    expect(ensureFilenameExtension("screenshot", "image/png")).toBe("screenshot.png");
    expect(ensureFilenameExtension("report", "application/pdf; charset=binary")).toBe("report.pdf");
    expect(ensureFilenameExtension("notes", "text/plain; charset=utf-8")).toBe("notes.txt");
  });

  test("preserves existing extension and leaves unknown/octet-stream unchanged", () => {
    expect(ensureFilenameExtension("photo.webp", "image/jpeg")).toBe("photo.webp");
    expect(ensureFilenameExtension("blob", "application/octet-stream")).toBe("blob");
    expect(ensureFilenameExtension("raw", "application/x-unknown")).toBe("raw");
  });

  test("sniffs magic bytes and UTF-8 JSON/text for extensionless files", () => {
    expect(sniffMimeFromBytes(PNG_BYTES, "capture_01")).toBe("image/png");
    expect(sniffMimeFromBytes(JPEG_BYTES, "raw_img")).toBe("image/jpeg");
    expect(sniffMimeFromBytes(PDF_BYTES, "doc")).toBe("application/pdf");
    expect(sniffMimeFromBytes(Buffer.from('{"a":1}'), "data")).toBe("application/json");
    expect(sniffMimeFromBytes(Buffer.from("hello plain text\n"), "readme")).toBe("text/plain");
  });
});

describe("#5916 /api/files/<id> → Hub metadata → attachments", () => {
  test("resolves bare, backticked, markdown, and same-origin Hub /api/files/<id> once each and leaves readable text", async () => {
    const fetchedIds: string[] = [];
    const mockFetch = (async (input: any) => {
      const url = String(input);
      const m = /\/api\/files\/([^/]+)\/direct$/.exec(url);
      expect(m).toBeTruthy();
      const id = m![1];
      fetchedIds.push(id);
      if (id === "1625b2bc12345678") {
        return new Response(JSON.stringify({
          ok: true,
          mode: "direct",
          file_id: id,
          name: "1625b2bc12345678",
          mime: "image/jpeg",
          size: 4321,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (id === "abcdef1234567890") {
        return new Response(JSON.stringify({
          ok: true,
          mode: "hub",
          file_id: id,
          name: "design.pdf",
          mime: "application/pdf",
          size: 9876,
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ ok: false, error: "not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const text = [
      "看截图 `/api/files/1625b2bc12345678`，再次引用 /api/files/1625b2bc12345678。",
      "文档见 [设计稿](https://hub.example.test/api/files/abcdef1234567890?proxy=1)。",
      "外站不管 https://other.example.test/api/files/9999999999999999。",
      "```",
      "/api/files/cccccccccccccccc",
      "```",
    ].join("\n");

    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      fetch: mockFetch,
    });

    expect(res.timedOut).toBe(false);
    expect(res.resolved).toBe(2);
    expect(res.uploaded).toBe(0);
    // Deduplicated: each unique file_id fetched exactly once; foreign host & fenced code never fetched.
    expect(fetchedIds.sort()).toEqual(["1625b2bc12345678", "abcdef1234567890"]);
    expect(res.attachments).toEqual([
      { type: "file", file_id: "1625b2bc12345678", name: "1625b2bc12345678.jpg", mime: "image/jpeg", size: 4321 },
      { type: "file", file_id: "abcdef1234567890", name: "design.pdf", mime: "application/pdf", size: 9876 },
    ]);
    // Raw /api/files/<id> replaced by readable text; foreign URL & fenced code preserved.
    expect(res.text).toContain("看截图 1625b2bc12345678.jpg，再次引用 1625b2bc12345678.jpg。");
    expect(res.text).toContain("文档见 设计稿。");
    expect(res.text).toContain("https://other.example.test/api/files/9999999999999999");
    expect(res.text).toContain("/api/files/cccccccccccccccc");
  });

  test("falls back to HEAD /api/files/:id on legacy Hub without /direct endpoint", async () => {
    const calls: string[] = [];
    const mockFetch = (async (input: any, init?: any) => {
      const url = String(input);
      calls.push(`${init?.method || "GET"} ${url}`);
      if (url.endsWith("/direct")) {
        return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
      }
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": "512",
          "Content-Disposition": 'attachment; filename="legacy_shot"',
        },
      });
    }) as unknown as typeof fetch;

    const meta = await fetchHubFileMetadata("1234567890abcdef", {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      fetch: mockFetch,
    });
    expect(meta).toEqual({
      type: "file",
      file_id: "1234567890abcdef",
      name: "legacy_shot.png",
      mime: "image/png",
      size: 512,
    });
    expect(calls).toEqual([
      "GET https://hub.example.test/api/files/1234567890abcdef/direct",
      "HEAD https://hub.example.test/api/files/1234567890abcdef",
    ]);
  });
});

describe("#5916 local path auto-upload + extension completion + security gates", () => {
  test("uploads bare, backticked, markdown, and file:// paths under cwd & allowed roots with original filenames", async () => {
    const uploadedNames: Array<{ name: string; mime: string; size: number }> = [];
    let seq = 0;

    const text = [
      `报告已生成：${workPdf}，截图见 \`${workPng}\`。`,
      `缓存图：[缓存照片](${pathToFileURL(cacheImg).href})`,
      `重复路径不重复传：${workPdf}`,
    ].join("\n");

    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir, cacheDir],
      uploadBytes: async (file) => {
        uploadedNames.push({ name: file.name, mime: file.mime, size: file.size });
        const id = `up0000000000000${++seq}`;
        return { type: "file", file_id: id, name: file.name, mime: file.mime, size: file.size };
      },
    });

    expect(res.uploaded).toBe(3);
    expect(res.failed).toBe(0);
    expect(uploadedNames).toEqual([
      { name: "report.pdf", mime: "application/pdf", size: PDF_BYTES.byteLength },
      { name: "shot.png", mime: "image/png", size: PNG_BYTES.byteLength },
      { name: "cached.jpg", mime: "image/jpeg", size: JPEG_BYTES.byteLength },
    ]);
    expect(res.attachments.map((a) => a.name)).toEqual(["report.pdf", "shot.png", "cached.jpg"]);
    expect(res.text).toContain("报告已生成：report.pdf，截图见 shot.png。");
    expect(res.text).toContain("缓存图：缓存照片");
    expect(res.text).toContain("重复路径不重复传：report.pdf");
    expect(res.text).not.toContain(workDir);
  });

  test("completes missing extension for extensionless local files using sniffed MIME", async () => {
    const seen: Array<{ name: string; mime: string }> = [];
    const text = `无后缀图 ${workNoExtPng} 和无后缀数据 ${workNoExtJson}`;
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (file) => {
        seen.push({ name: file.name, mime: file.mime });
        return { type: "file", file_id: `noext_${seen.length}abcdef`, name: file.name, mime: file.mime, size: file.size };
      },
    });

    expect(res.uploaded).toBe(2);
    expect(seen).toEqual([
      { name: "capture_01.png", mime: "image/png" },
      { name: "summary_data.json", mime: "application/json" },
    ]);
    expect(res.attachments[0].name).toBe("capture_01.png");
    expect(res.attachments[1].name).toBe("summary_data.json");
    expect(res.text).toBe("无后缀图 capture_01.png 和无后缀数据 summary_data.json");
  });

  test("rejects out-of-root paths, traversal, leaf symlinks, and intermediate symlink dirs without uploading", async () => {
    let uploadCalls = 0;
    const traversal = join(workDir, "..", "outside", "secret.txt");
    const viaSymlinkDir = join(symlinkDir, "shot.png");

    expect(readSafeLocalFile(outsideSecret, [workDir])).toMatchObject({ ok: false, error: "outside_roots" });
    expect(readSafeLocalFile(traversal, [workDir])).toMatchObject({ ok: false, error: "outside_roots" });
    expect(readSafeLocalFile(symlinkEscape, [workDir])).toMatchObject({ ok: false, error: "symlink" });
    expect(readSafeLocalFile(symlinkInternal, [workDir])).toMatchObject({ ok: false, error: "symlink" });
    expect(readSafeLocalFile(viaSymlinkDir, [workDir])).toMatchObject({ ok: false, error: "symlink" });
    expect(readSafeLocalFile(workEmpty, [workDir])).toMatchObject({ ok: false, error: "empty" });
    expect(readSafeLocalFile(`${workPdf}\0.png`, [workDir])).toMatchObject({ ok: false, error: "invalid_path" });

    // Default roots include cwd + controlled upload roots, NOT raw homedir()
    const defaultRoots = resolveBuiltinUploadRoots({ cwd: workDir, home: fakeHome, alias: "pigeon3" });
    expect(readSafeLocalFile(homeSecret, defaultRoots)).toMatchObject({ ok: false, error: "outside_roots" });

    const text = `越界 ${outsideSecret} 软链逃逸 ${symlinkEscape} 内部软链 ${symlinkInternal} 目录软链 ${viaSymlinkDir}`;
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async () => {
        uploadCalls += 1;
        return { type: "file", file_id: "should_not_happen", name: "x", mime: "text/plain", size: 1 };
      },
    });

    expect(uploadCalls).toBe(0);
    expect(res.uploaded).toBe(0);
    expect(res.attachments).toEqual([]);
    // Degrades to original plain text untouched
    expect(res.text).toBe(text);
  });
});

describe("#5916 Hub unavailable / timeout / zero-overhead degradation", () => {
  test("fast path: plain text makes zero network or fs calls", async () => {
    let calls = 0;
    const res = await prepareBuiltinReplyAttachments("已完成任务，共修改 2 个文件，测试全绿。", {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      fetch: (async () => { calls += 1; return new Response(); }) as unknown as typeof fetch,
    });
    expect(calls).toBe(0);
    expect(res).toEqual({
      text: "已完成任务，共修改 2 个文件，测试全绿。",
      attachments: [],
      resolved: 0,
      uploaded: 0,
      failed: 0,
      timedOut: false,
    });
  });

  test("degrades silently to plain text when Hub is unreachable (500 / network error)", async () => {
    const failingFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const text = `引用 /api/files/1625b2bc12345678 以及本地 ${workPdf}`;
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      fetch: failingFetch,
    });

    expect(res.timedOut).toBe(false);
    expect(res.attachments).toEqual([]);
    expect(res.text).toBe(text);
  });

  test("enforces hard latency budget and degrades to plain text when Hub hangs", async () => {
    let aborted = false;
    const hangingFetch = ((_input: any, init?: any) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    })) as unknown as typeof fetch;

    const t0 = Date.now();
    const text = "挂起测试 /api/files/1625b2bc12345678";
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      budgetMs: 120,
      fetch: hangingFetch,
    });
    const elapsed = Date.now() - t0;

    expect(res.timedOut).toBe(true);
    expect(aborted).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
    expect(res.attachments).toEqual([]);
    expect(res.text).toBe(text);
  });

  test("enrichSendReplyArgsWithAttachments merges resolved attachments without duplicating existing file_ids", async () => {
    const enriched: any = await enrichSendReplyArgsWithAttachments(
      {
        alias: "boss",
        text: "旧图 /api/files/existing12345678 和新图 /api/files/newfile123456789",
        attachments: [{ type: "file", file_id: "existing12345678", name: "old.png", mime: "image/png", size: 10 }],
      },
      {
        hubUrl: "https://hub.example.test",
        authToken: "ntok_test",
        allowedRoots: [workDir],
        fetchMeta: async (id) => ({
          type: "file",
          file_id: id,
          name: id === "existing12345678" ? "old.png" : "new_shot",
          mime: "image/png",
          size: 42,
        }),
      },
    );

    expect(enriched.text).toBe("旧图 old.png 和新图 new_shot.png");
    expect(enriched.attachments).toEqual([
      { type: "file", file_id: "existing12345678", name: "old.png", mime: "image/png", size: 10 },
      { type: "file", file_id: "newfile123456789", name: "new_shot.png", mime: "image/png", size: 42 },
    ]);
  });

  test("scanReplyAttachmentRefs ignores slash commands and non-path tokens", () => {
    expect(scanReplyAttachmentRefs("用 /plan 或 /compact 即可，别用 /api/status")).toEqual([]);
  });
});
