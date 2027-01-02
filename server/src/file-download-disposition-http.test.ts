// #5916 — Hub /api/files/:id 下载文件名：S3 预签名 response-content-disposition + 本地存储/代理回退统一 RFC 5987 + ASCII 兜底。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const TMP = mkdtempSync(join(tmpdir(), "anet-5916-"));
process.env.COMMHUB_DB = join(TMP, "hub.db");
process.env.COMMHUB_UPLOADS_DIR = join(TMP, "uploads");
process.env.COMMHUB_AUTH_TOKEN ||= "legacy-master-token-5916";
process.env.ANET_HUB_SECRET_VAULT_KEY ||= "cd".repeat(32);
const PREV_ALLOW_LOOPBACK = process.env.ANET_STORAGE_ALLOW_LOOPBACK;
process.env.ANET_STORAGE_ALLOW_LOOPBACK = "1";

import { buildAttachmentContentDisposition } from "./storage-relay.js";
import { buildStoragePath, extFromMime, generateFileId, indexEntryPath, resolveDownloadFilename } from "./uploads.js";

let hub: ReturnType<typeof Bun.serve>;
let mockS3: ReturnType<typeof Bun.serve>;
let hubBase = "";
let mockS3Base = "";
let ownerToken = "";
let ownerUserId = "";
let ownerNetId = "";
const s3Objects = new Map<string, Uint8Array>();

beforeAll(async () => {
  mockS3 = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "PUT") {
        const bytes = new Uint8Array(await req.arrayBuffer());
        s3Objects.set(url.pathname, bytes);
        return new Response(null, { status: 200, headers: { ETag: '"etag-5916"' } });
      }
      if (req.method === "HEAD") {
        const bytes = s3Objects.get(url.pathname);
        if (!bytes) return new Response(null, { status: 404 });
        return new Response(null, { status: 200, headers: { "Content-Length": String(bytes.byteLength) } });
      }
      if (req.method === "GET") {
        const bytes = s3Objects.get(url.pathname);
        if (!bytes) return new Response("not found", { status: 404 });
        const headers: Record<string, string> = { "Content-Length": String(bytes.byteLength) };
        const rcd = url.searchParams.get("response-content-disposition");
        if (rcd) headers["Content-Disposition"] = rcd;
        return new Response(bytes, { status: 200, headers });
      }
      return new Response("method not allowed", { status: 405 });
    },
  });
  mockS3Base = `http://127.0.0.1:${mockS3.port}`;

  const { register } = await import("./auth.js");
  const owner = register(`disp_owner_${Date.now()}`, "Disp-Owner-1!");
  ownerToken = owner.token!;
  ownerUserId = owner.user_id!;
  ownerNetId = owner.network_id!;

  const mod = await import("./server.js");
  hub = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  hubBase = `http://127.0.0.1:${hub.port}`;
}, 60_000);

afterAll(() => {
  if (PREV_ALLOW_LOOPBACK === undefined) delete process.env.ANET_STORAGE_ALLOW_LOOPBACK;
  else process.env.ANET_STORAGE_ALLOW_LOOPBACK = PREV_ALLOW_LOOPBACK;
  try { hub?.stop(true); } catch {}
  try { mockS3?.stop(true); } catch {}
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

function writeLocalIndexedFile(opts: { name: string; ext: string; mime: string; content: string }) {
  const fileId = generateFileId();
  const payload = Buffer.from(opts.content, "utf8");
  const storage = buildStoragePath(fileId, opts.ext, { uploadsRoot: process.env.COMMHUB_UPLOADS_DIR });
  mkdirSync(dirname(storage.absolutePath), { recursive: true });
  writeFileSync(storage.absolutePath, payload);
  const idxPath = indexEntryPath(fileId)!;
  mkdirSync(dirname(idxPath), { recursive: true });
  writeFileSync(idxPath, JSON.stringify({
    file_id: fileId,
    date_bucket: storage.dateBucket,
    ext: opts.ext,
    name: opts.name,
    mime: opts.mime,
    size: payload.byteLength,
    owner: "disp_owner",
    owner_id: ownerUserId,
    network_id: ownerNetId,
    uploaded_at: new Date().toISOString(),
  }));
  return fileId;
}

function writeS3IndexedFile(opts: { name: string; ext: string; mime: string; content: string }) {
  const fileId = generateFileId();
  const payload = new Uint8Array(Buffer.from(opts.content, "utf8"));
  const keyExt = opts.ext || extFromMime(opts.mime);
  const objectKey = `anet-files/2026-12-01/${fileId}${keyExt}`;
  s3Objects.set(`/anet-5916-bucket/${objectKey}`, payload);
  const idxPath = indexEntryPath(fileId)!;
  mkdirSync(dirname(idxPath), { recursive: true });
  writeFileSync(idxPath, JSON.stringify({
    file_id: fileId,
    date_bucket: "2026-12-01",
    ext: opts.ext,
    name: opts.name,
    mime: opts.mime,
    size: payload.byteLength,
    owner: "disp_owner",
    owner_id: ownerUserId,
    network_id: ownerNetId,
    status: "ready",
    storage: {
      provider: "s3",
      object_key: objectKey,
      sha256: createHash("sha256").update(payload).digest("hex"),
      bucket: "anet-5916-bucket",
      region: "us-west-2",
      endpoint: mockS3Base,
    },
    uploaded_at: new Date().toISOString(),
  }));
  return fileId;
}

describe("#5916 file download Content-Disposition unit", () => {
  test("中文名：RFC 5987 filename*=UTF-8'' + ASCII 兜底 <id>.<ext>", () => {
    const fid = "a1b2c3d4e5f67890a1b2c3d4e5f67890";
    const resolved = resolveDownloadFilename({ file_id: fid, name: "测试截图.png", ext: ".png", mime: "image/png" });
    expect(resolved.originalName).toBe("测试截图.png");
    expect(resolved.fallbackName).toBe(`${fid}.png`);
    const cd = buildAttachmentContentDisposition(resolved.originalName, resolved.fallbackName);
    expect(cd).toBe(`attachment; filename="${fid}.png"; filename*=UTF-8''${encodeURIComponent("测试截图.png")}`);
  });

  test("带空格与引号的名：剥离风险字符并保留 RFC 5987 原名 + ASCII 兜底", () => {
    const fid = "b1b2c3d4e5f67890b1b2c3d4e5f67890";
    const original = 'my "Q4" report 2026.pdf';
    const resolved = resolveDownloadFilename({ file_id: fid, name: original, ext: ".pdf", mime: "application/pdf" });
    const cd = buildAttachmentContentDisposition(resolved.originalName, resolved.fallbackName);
    expect(cd).toBe(`attachment; filename="${fid}.pdf"; filename*=UTF-8''my%20%22Q4%22%20report%202026.pdf`);
    expect(cd).not.toMatch(/[\r\n]/);
  });

  test("无原名只有 mime：按 mime 推导后缀生成 ASCII 兜底 <id>.<ext>", () => {
    const fid = "c1b2c3d4e5f67890c1b2c3d4e5f67890";
    expect(extFromMime("image/jpeg; charset=binary")).toBe(".jpg");
    expect(extFromMime("image/png")).toBe(".png");
    expect(extFromMime("application/pdf")).toBe(".pdf");
    expect(extFromMime("application/octet-stream")).toBe("");
    const resolved = resolveDownloadFilename({ file_id: fid, name: "", ext: "", mime: "image/jpeg" });
    expect(resolved.originalName).toBe("");
    expect(resolved.fallbackName).toBe(`${fid}.jpg`);
    expect(resolved.displayName).toBe(`${fid}.jpg`);
    expect(buildAttachmentContentDisposition(resolved.originalName, resolved.fallbackName))
      .toBe(`attachment; filename="${fid}.jpg"`);
  });

  test("原名无后缀但 mime/ext 可得：将扩展名补到 originalName 与 displayName", () => {
    const fid = "d1b2c3d4e5f67890d1b2c3d4e5f67890";
    const zhNoExt = resolveDownloadFilename({ file_id: fid, name: "截图", ext: "", mime: "image/png" });
    expect(zhNoExt.originalName).toBe("截图.png");
    expect(zhNoExt.displayName).toBe("截图.png");
    expect(zhNoExt.fallbackName).toBe(`${fid}.png`);
    expect(buildAttachmentContentDisposition(zhNoExt.originalName, zhNoExt.fallbackName))
      .toBe(`attachment; filename="${fid}.png"; filename*=UTF-8''${encodeURIComponent("截图.png")}`);

    const asciiNoExt = resolveDownloadFilename({ file_id: fid, name: "report", ext: "", mime: "image/png" });
    expect(asciiNoExt.originalName).toBe("report.png");
    expect(asciiNoExt.displayName).toBe("report.png");
    expect(buildAttachmentContentDisposition(asciiNoExt.originalName, asciiNoExt.fallbackName))
      .toBe('attachment; filename="report.png"');
  });

  test("Case D: text/plain 有原名（Makefile/Dockerfile/LICENSE）不补 .txt，无原名仍兜底 <id>.txt", () => {
    const fid = "e1b2c3d4e5f67890e1b2c3d4e5f67890";
    for (const name of ["Makefile", "Dockerfile", "LICENSE"]) {
      const r = resolveDownloadFilename({ file_id: fid, name, ext: "", mime: "text/plain" });
      expect(r.originalName).toBe(name);
      expect(r.displayName).toBe(name);
      expect(buildAttachmentContentDisposition(r.originalName, r.fallbackName)).toBe(`attachment; filename="${name}"`);
    }
    const noName = resolveDownloadFilename({ file_id: fid, name: "", ext: "", mime: "text/plain" });
    expect(noName.originalName).toBe("");
    expect(noName.fallbackName).toBe(`${fid}.txt`);
    expect(buildAttachmentContentDisposition(noName.originalName, noName.fallbackName)).toBe(`attachment; filename="${fid}.txt"`);
  });

  test("Case C (unit): 带空格的纯 ASCII 文件名 filename= 保留原名，不退化成 id", () => {
    const fid = "f1b2c3d4e5f67890f1b2c3d4e5f67890";
    const cd1 = buildAttachmentContentDisposition("my report.pdf", `${fid}.pdf`);
    expect(cd1).toContain('filename="my report.pdf"');
    expect(cd1).not.toContain(fid);
    const cd2 = buildAttachmentContentDisposition("Screenshot 2026-12-01 at 10.00.00.png", `${fid}.png`);
    expect(cd2).toContain('filename="Screenshot 2026-12-01 at 10.00.00.png"');
    expect(cd2).not.toContain(fid);
  });

  test("Case A/B (unit): 孤立 UTF-16 代理项替换成 U+FFFD，绝不抛 URIError", () => {
    const fid = "01b2c3d4e5f6789001b2c3d4e5f67890";
    const broken = `${"a".repeat(254)}\uD83D`;
    const cd = buildAttachmentContentDisposition(broken, `${fid}.png`);
    expect(cd).toContain(`filename="${fid}.png"`);
    expect(cd).toContain("filename*=UTF-8''");
    expect(cd).toContain("%EF%BF%BD");
  });
});

describe("#5916 real local Hub HTTP verification (local fallback + S3 presign 302)", () => {
  test("本地存储回退路径：中文名、空格引号名、无原名只有 mime 均返回正确 Content-Disposition", async () => {
    const zhId = writeLocalIndexedFile({ name: "中文截图.png", ext: ".png", mime: "image/png", content: "png-bytes" });
    const quotedId = writeLocalIndexedFile({ name: 'my "quoted" doc 1.pdf', ext: ".pdf", mime: "application/pdf", content: "pdf-bytes" });
    const mimeOnlyId = writeLocalIndexedFile({ name: "", ext: "", mime: "image/jpeg", content: "jpg-bytes" });

    const rZh = await fetch(`${hubBase}/api/files/${zhId}`, { headers: { Authorization: `Bearer ${ownerToken}` } });
    expect(rZh.status).toBe(200);
    expect(rZh.headers.get("Content-Disposition")).toBe(
      `attachment; filename="${zhId}.png"; filename*=UTF-8''${encodeURIComponent("中文截图.png")}`,
    );
    expect(rZh.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const rQuoted = await fetch(`${hubBase}/api/files/${quotedId}`, { headers: { Authorization: `Bearer ${ownerToken}` } });
    expect(rQuoted.status).toBe(200);
    expect(rQuoted.headers.get("Content-Disposition")).toBe(
      `attachment; filename="${quotedId}.pdf"; filename*=UTF-8''my%20%22quoted%22%20doc%201.pdf`,
    );

    const rMimeOnly = await fetch(`${hubBase}/api/files/${mimeOnlyId}`, { headers: { Authorization: `Bearer ${ownerToken}` } });
    expect(rMimeOnly.status).toBe(200);
    expect(rMimeOnly.headers.get("Content-Disposition")).toBe(`attachment; filename="${mimeOnlyId}.jpg"`);

    const zhNoExtId = writeLocalIndexedFile({ name: "截图", ext: "", mime: "image/png", content: "png-no-ext" });
    const rZhNoExt = await fetch(`${hubBase}/api/files/${zhNoExtId}`, { headers: { Authorization: `Bearer ${ownerToken}` } });
    expect(rZhNoExt.status).toBe(200);
    expect(rZhNoExt.headers.get("Content-Disposition")).toBe(
      `attachment; filename="${zhNoExtId}.png"; filename*=UTF-8''${encodeURIComponent("截图.png")}`,
    );
  });

  test("S3 预签名 302 跳转 + HEAD + ?proxy=1：三类文件名均携带签名 response-content-disposition", async () => {
    const cfgRes = await fetch(`${hubBase}/api/storage/config`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        network_id: ownerNetId,
        provider: "s3",
        bucket: "anet-5916-bucket",
        region: "us-west-2",
        endpoint: mockS3Base,
        access_key_id: "AKIA5916TEST",
        access_key_secret: "SECRET5916TEST",
        enabled: true,
      }),
    });
    expect(cfgRes.status).toBe(200);

    const cases = [
      {
        label: "中文名",
        name: "线上验收截图.jpg",
        ext: ".jpg",
        mime: "image/jpeg",
        expected: (id: string) => `attachment; filename="${id}.jpg"; filename*=UTF-8''${encodeURIComponent("线上验收截图.jpg")}`,
      },
      {
        label: "带空格/引号的名",
        name: 'release "v2" notes.txt',
        ext: ".txt",
        mime: "text/plain",
        expected: (id: string) => `attachment; filename="${id}.txt"; filename*=UTF-8''release%20%22v2%22%20notes.txt`,
      },
      {
        label: "无原名只有 mime",
        name: "",
        ext: "",
        mime: "image/jpeg",
        expected: (id: string) => `attachment; filename="${id}.jpg"`,
      },
      {
        label: "原名无后缀但有 mime",
        name: "截图",
        ext: "",
        mime: "image/png",
        expected: (id: string) => `attachment; filename="${id}.png"; filename*=UTF-8''${encodeURIComponent("截图.png")}`,
      },
    ];

    for (const c of cases) {
      const fileId = writeS3IndexedFile({ name: c.name, ext: c.ext, mime: c.mime, content: `payload-${c.label}` });
      const wantCd = c.expected(fileId);

      // 1. GET /api/files/:id -> 302 Location 带签名 response-content-disposition
      const redir = await fetch(`${hubBase}/api/files/${fileId}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
        redirect: "manual",
      });
      expect(redir.status).toBe(302);
      const loc = new URL(redir.headers.get("Location")!);
      expect(loc.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
      expect(loc.searchParams.get("X-Amz-Signature")).toBeTruthy();
      expect(loc.searchParams.get("response-content-disposition")).toBe(wantCd);

      // 2. 跟随 302 到 mock S3，实际响应带完整 Content-Disposition
      const s3Res = await fetch(loc.toString());
      expect(s3Res.status).toBe(200);
      expect(s3Res.headers.get("Content-Disposition")).toBe(wantCd);
      expect(await s3Res.text()).toBe(`payload-${c.label}`);

      // 3. HEAD /api/files/:id 与 ?proxy=1 回退同样带一致 Content-Disposition
      const headRes = await fetch(`${hubBase}/api/files/${fileId}`, {
        method: "HEAD",
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("Content-Disposition")).toBe(wantCd);

      const proxyRes = await fetch(`${hubBase}/api/files/${fileId}?proxy=1`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      expect(proxyRes.status).toBe(200);
      expect(proxyRes.headers.get("Content-Disposition")).toBe(wantCd);
    }
  });

  test("Case A: 真 Hub POST /api/upload 上传 254×a+😀.png，GET/HEAD/?proxy=1/302 均成功不 500", async () => {
    const emojiName = `${"a".repeat(254)}😀.png`;
    const form = new FormData();
    form.append("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], emojiName, { type: "image/png" }));
    const up = await fetch(`${hubBase}/api/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
      body: form,
    });
    expect(up.status).toBe(200);
    const upJson: any = await up.json();
    expect(upJson.ok).toBe(true);
    const uploadedId = String(upJson.file_id);

    const getRes = await fetch(`${hubBase}/api/files/${uploadedId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(getRes.status).toBe(200);
    const getCd = getRes.headers.get("Content-Disposition") ?? "";
    expect(getCd).toContain(`filename="${uploadedId}.png"`);
    expect(getCd).toContain("filename*=UTF-8''");
    expect(getCd).toContain("%EF%BF%BD");

    const headRes = await fetch(`${hubBase}/api/files/${uploadedId}`, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Disposition")).toBe(getCd);

    // 同一孤立代理项经 S3 预签名 302 + ?proxy=1 也绝不抛错
    const s3BrokenId = writeS3IndexedFile({ name: emojiName.slice(0, 255), ext: ".png", mime: "image/png", content: "emoji-s3" });
    const redir = await fetch(`${hubBase}/api/files/${s3BrokenId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
      redirect: "manual",
    });
    expect(redir.status).toBe(302);
    const loc = new URL(redir.headers.get("Location")!);
    const rcd = loc.searchParams.get("response-content-disposition") ?? "";
    expect(rcd).toContain(`filename="${s3BrokenId}.png"`);
    expect(rcd).toContain("%EF%BF%BD");

    const proxyRes = await fetch(`${hubBase}/api/files/${s3BrokenId}?proxy=1`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(proxyRes.status).toBe(200);
    expect(proxyRes.headers.get("Content-Disposition")).toBe(rcd);
  });

  test("Case B: 历史索引含孤立代理项，GET/HEAD 下载均返回 200 且不抛 URIError", async () => {
    const legacyBrokenId = writeLocalIndexedFile({ name: "legacy-\uD83D-file.png", ext: ".png", mime: "image/png", content: "legacy-bytes" });
    const res = await fetch(`${hubBase}/api/files/${legacyBrokenId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe(
      `attachment; filename="${legacyBrokenId}.png"; filename*=UTF-8''legacy-%EF%BF%BD-file.png`,
    );
    const head = await fetch(`${hubBase}/api/files/${legacyBrokenId}`, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Disposition")).toBe(res.headers.get("Content-Disposition"));
  });

  test("Case C & D (HTTP): my report.pdf 各分支 filename= 用原名；Makefile+text/plain 不补 .txt", async () => {
    // Local fallback
    const spacedLocalId = writeLocalIndexedFile({ name: "my report.pdf", ext: ".pdf", mime: "application/pdf", content: "pdf" });
    const localSpacedRes = await fetch(`${hubBase}/api/files/${spacedLocalId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(localSpacedRes.status).toBe(200);
    const wantSpaced = 'attachment; filename="my report.pdf"; filename*=UTF-8\'\'my%20report.pdf';
    expect(localSpacedRes.headers.get("Content-Disposition")).toBe(wantSpaced);

    // S3 302 + HEAD + ?proxy=1
    const spacedS3Id = writeS3IndexedFile({ name: "my report.pdf", ext: ".pdf", mime: "application/pdf", content: "pdf-s3" });
    const redir = await fetch(`${hubBase}/api/files/${spacedS3Id}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
      redirect: "manual",
    });
    expect(redir.status).toBe(302);
    expect(new URL(redir.headers.get("Location")!).searchParams.get("response-content-disposition")).toBe(wantSpaced);
    const headRes = await fetch(`${hubBase}/api/files/${spacedS3Id}`, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Disposition")).toBe(wantSpaced);
    const proxyRes = await fetch(`${hubBase}/api/files/${spacedS3Id}?proxy=1`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(proxyRes.status).toBe(200);
    expect(proxyRes.headers.get("Content-Disposition")).toBe(wantSpaced);

    // Makefile + text/plain
    const makefileId = writeLocalIndexedFile({ name: "Makefile", ext: "", mime: "text/plain", content: "all:\n\techo ok\n" });
    const mkRes = await fetch(`${hubBase}/api/files/${makefileId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(mkRes.status).toBe(200);
    expect(mkRes.headers.get("Content-Disposition")).toBe('attachment; filename="Makefile"');
  });
});
