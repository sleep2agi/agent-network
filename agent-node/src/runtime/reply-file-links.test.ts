import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  attachLocalFileLinks,
  checkLocalFile,
  containsPlaintextSecret,
  decodeLinkPath,
  findLocalFileLinks,
  isProtectedReplyAttachmentPath,
  mimeFor,
  normalizeWin32Path,
  PROTECTED_REPLY_FILE_REASON,
  rewriteReplyLinks,
  SECRET_CONTENT_REPLY_FILE_REASON,
  UNREADABLE_CONTENT_REPLY_FILE_REASON,
} from "./reply-file-links";

describe("reply-file-links: finding local links", () => {
  test("absolute paths and file:// count; http, /api/files, relative do not", () => {
    const t = "看 [报告](/data/w/r.pdf) 和 [图](file:///tmp/a%20b.png);不算的:[站](https://x.y/z.pdf) [已传](/api/files/abc12345) [rel](./x.pdf) [proto](//cdn/x)";
    const l = findLocalFileLinks(t, undefined, false);
    expect(l.map((x) => x.path)).toEqual(["/data/w/r.pdf", "/tmp/a b.png"]);
    expect(l[0].label).toBe("报告");
  });
  test("caps at 6 links", () => {
    const t = Array.from({ length: 9 }, (_, i) => `[f${i}](/w/f${i}.pdf)`).join(" ");
    expect(findLocalFileLinks(t, undefined, false).length).toBe(6);
  });
  test("Windows 盘符写法归一成 C:\\…(只在 win32 生效)", () => {
    expect(normalizeWin32Path("C:\\Users\\a\\f.txt", "win32")).toBe("C:\\Users\\a\\f.txt");
    expect(normalizeWin32Path("C:/Users/a/f.txt", "win32")).toBe("C:\\Users\\a\\f.txt");
    expect(normalizeWin32Path("/C:/Users/a/f.txt", "win32")).toBe("C:\\Users\\a\\f.txt");
    expect(normalizeWin32Path("https://x/y", "win32")).toBeNull();
    expect(normalizeWin32Path("/C:/Users/a/f.txt", "darwin")).toBeNull();
    expect(normalizeWin32Path("/C:/Users/a/f.txt", "linux")).toBeNull();
  });
  test("Unix 上 /C:/… 仍按普通绝对路径处理,不被改写", () => {
    expect(findLocalFileLinks("[x](/C:/Users/a/f.txt)").map((x) => x.path)).toEqual(["/C:/Users/a/f.txt"]);
  });
  test("裸路径里的 %20 也会 decode(带空格的文件名),解不开就原样保留", () => {
    expect(findLocalFileLinks("[x](/tmp/a%20b.txt)").map((x) => x.path)).toEqual(["/tmp/a b.txt"]);
    expect(decodeLinkPath("/tmp/100%.txt")).toBe("/tmp/100%.txt");
  });
});

describe("reply-file-links: local file policy", () => {
  const root = mkdtempSync(join(tmpdir(), "anet-rfl-"));
  const other = mkdtempSync(join(tmpdir(), "anet-rfl-other-"));
  writeFileSync(join(root, "r.pdf"), "%PDF-1.4 x");
  writeFileSync(join(root, "empty.txt"), "");
  writeFileSync(join(other, "secret.txt"), "s");
  mkdirSync(join(root, "d"));
  symlinkSync(join(other, "secret.txt"), join(root, "escape.txt"));
  test("inside root, regular, non-empty, small → ok with mime", () => {
    const c = checkLocalFile(join(root, "r.pdf"), [root]);
    expect(c.ok).toBe(true);
    if (c.ok) { expect(c.mime).toBe("application/pdf"); expect(c.name).toBe("r.pdf"); expect(c.size).toBe(10); }
  });
  test("outside root / symlink escape / directory / empty / missing / too big are refused with a reason", () => {
    expect(checkLocalFile(join(other, "secret.txt"), [root])).toMatchObject({ ok: false, reason: "不在节点的工作目录或家目录内" });
    expect(checkLocalFile(join(root, "escape.txt"), [root])).toMatchObject({ ok: false, reason: "不在节点的工作目录或家目录内" });
    expect(checkLocalFile(join(root, "d"), [root])).toMatchObject({ ok: false, reason: "不是普通文件" });
    expect(checkLocalFile(join(root, "empty.txt"), [root])).toMatchObject({ ok: false, reason: "空文件" });
    expect(checkLocalFile(join(root, "nope.pdf"), [root])).toMatchObject({ ok: false, reason: "文件不存在" });
    expect(checkLocalFile(join(root, "r.pdf"), [root], 4)).toMatchObject({ ok: false });
  });
  test("mime table falls back to octet-stream", () => {
    expect(mimeFor("a.PNG")).toBe("image/png"); expect(mimeFor("a.bin")).toBe("application/octet-stream");
  });
});

describe("reply-file-links: rewrite + end-to-end", () => {
  const root = mkdtempSync(join(tmpdir(), "anet-rfl-e2e-"));
  writeFileSync(join(root, "report.pdf"), "%PDF ok");
  test("uploaded links become /api/files/<id> with attachments; failed ones keep the label and say why", async () => {
    const text = `报告好了:[下载报告](${root}/report.pdf),还有 [旧的](/nowhere/old.pdf)。`;
    const r = await attachLocalFileLinks(text, { roots: [root], upload: async (f) => ({ file_id: "f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1", name: f.name, mime: f.mime, size: f.size }) });
    expect(r.uploaded).toBe(1); expect(r.failed).toBe(1);
    expect(r.text).toContain("[下载报告](/api/files/f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1)");
    expect(r.text).toContain("旧的(文件未上传:文件不存在;文件 old.pdf)");
    expect(r.text).not.toContain("/nowhere/");
    expect(r.attachments).toEqual([{ type: "file", file_id: "f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1", name: "report.pdf", mime: "application/pdf", size: 7 }]);
  });
  test("upload throwing is reported inline, not thrown", async () => {
    const r = await attachLocalFileLinks(`[x](${pathToFileURL(join(root, "report.pdf")).href})`, { roots: [root], upload: async () => { throw new Error("HTTP 413"); } });
    expect(r.failed).toBe(1); expect(r.text).toContain("上传失败(HTTP 413)");
  });
  test("no local links → untouched, no upload calls", async () => {
    let calls = 0;
    const r = await attachLocalFileLinks("纯文字 [站](https://a.b/c)", { roots: [root], upload: async () => { calls++; return { file_id: "x", name: "", mime: "", size: 0 }; } });
    expect(r.text).toBe("纯文字 [站](https://a.b/c)"); expect(calls).toBe(0); expect(r.attachments).toEqual([]);
  });
  test("前面失败的不吃配额：6 个坏链接 + 2 个好链接 → 好的仍然上传", async () => {
    const bad = Array.from({ length: 6 }, (_, i) => `[b${i}](/nowhere/b${i}.pdf)`).join(" ");
    const text = `${bad} [good1](${root}/report.pdf) [good2](${root}/report.pdf)`;
    const r = await attachLocalFileLinks(text, { roots: [root], upload: async (f) => ({ file_id: "f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1", name: f.name, mime: f.mime, size: f.size }) });
    expect(r.uploaded).toBe(2);
    expect(r.text).toContain("[good1](/api/files/f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1)");
  });
  test("超过 6 个成功上限的链接被标注，不静默留在正文里", async () => {
    const text = Array.from({ length: 8 }, (_, i) => `[g${i}](${root}/report.pdf)`).join(" ");
    const r = await attachLocalFileLinks(text, { roots: [root], upload: async (f) => ({ file_id: "f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1", name: f.name, mime: f.mime, size: f.size }) });
    expect(r.uploaded).toBe(6);
    expect(r.text).toContain("g6(文件未上传:超过 6 个附件上限");
    expect(r.text).toContain("g7(文件未上传:超过 6 个附件上限");
  });
  test("rewriteReplyLinks leaves unrelated text alone", () => {
    expect(rewriteReplyLinks("abc", []).text).toBe("abc");
  });
});

describe("reply-file-links: protected filename/path blocklist", () => {
  const root = mkdtempSync(join(tmpdir(), "anet-rfl-sec-"));
  const mkFile = (rel: string, content = '{"safe":"placeholder"}') => {
    const full = join(root, rel);
    const parent = full.slice(0, full.lastIndexOf("/"));
    if (parent && parent !== root) mkdirSync(parent, { recursive: true });
    writeFileSync(full, content);
    return full;
  };

  const blockedPaths = [
    "opencode.json",
    "opencode.jsonc",
    "sub/OPENCODE.JSON",
    "sub/opencode.json.bak",
    "config.json",
    "config.toml",
    ".env",
    ".env.local",
    ".env.production",
    "deploy/prod.env",
    "credentials.json",
    "credentials-prod.json",
    "secrets.json",
    "secrets_local.json",
    "certs/server.pem",
    "certs/private.key",
    "certs/client.p12",
    "certs/export.pfx",
    "ssh/id_rsa",
    "ssh/id_rsa.pub",
    "ssh/id_ed25519",
    "ssh/id_ed25519_work",
    "data/opencode.db",
    "data/opencode.db-wal",
    "data/opencode.db-shm",
    "data/commhub.db",
    "data/commhub.db-wal",
    ".anet/nodes/pigeon/config.json",
    ".claude/settings.json",
    ".codex/auth.json",
    "auth.json",
  ];

  test("blocks every protected filename/path even when content has no secrets", () => {
    for (const rel of blockedPaths) {
      const full = mkFile(rel);
      expect(isProtectedReplyAttachmentPath(full, [root])).toBe(true);
      expect(checkLocalFile(full, [root])).toEqual({
        ok: false,
        reason: PROTECTED_REPLY_FILE_REASON,
      });
    }
  });

  test("attachLocalFileLinks blocks opencode.json without calling upload or leaking contents/paths", async () => {
    const secretVal = ["sk", "opencode", "leak", "guard", "9876543210abcdef"].join("-");
    const full = mkFile("diag/opencode.json", JSON.stringify({ provider: { deepseek: { options: { apiKey: secretVal } } } }));
    let uploadCalls = 0;
    const res = await attachLocalFileLinks(`请查看 [配置](${full})`, {
      roots: [root],
      upload: async () => {
        uploadCalls += 1;
        return { file_id: "should-never-happen", name: "opencode.json", mime: "application/json", size: 1 };
      },
    });
    expect(uploadCalls).toBe(0);
    expect(res.uploaded).toBe(0);
    expect(res.failed).toBe(1);
    expect(res.attachments).toEqual([]);
    expect(res.text).toContain(PROTECTED_REPLY_FILE_REASON);
    expect(res.text).toContain("文件 opencode.json");
    expect(res.text).not.toContain(secretVal);
    expect(res.text).not.toContain(root);
  });
});

describe("reply-file-links: fail-closed content-level secret sniffing", () => {
  const root = mkdtempSync(join(tmpdir(), "anet-rfl-sniff-"));
  const write = (name: string, content: string | Uint8Array) => {
    const full = join(root, name);
    writeFileSync(full, content);
    return full;
  };

  test("detects plaintext API keys, CommHub tokens, Bearer tokens, structured key-values, and PEM private keys", () => {
    const fakeSk = ["sk", "proj", "abc123def456ghi789jkl012"].join("-");
    const fakeNtok = ["ntok", "a1b2c3d4e5f6g7h8i9j0"].join("_");
    const fakePemRsa = ["-----BEGIN ", "RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END ", "RSA PRIVATE KEY-----"].join("");
    const fakePem = ["-----BEGIN ", "PRIVATE KEY-----\nMIGHAgEAMBMG\n-----END ", "PRIVATE KEY-----"].join("");
    expect(containsPlaintextSecret(`{"k":"${fakeSk}"}`)).toBe(true);
    expect(containsPlaintextSecret(`token = "${fakeNtok}"`)).toBe(true);
    expect(containsPlaintextSecret('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123456.sig789')).toBe(true);
    expect(containsPlaintextSecret('{"provider":{"options":{"apiKey":"9f86d081884c7d659a2feaa0c55ad015"}}}')).toBe(true);
    expect(containsPlaintextSecret('api_key = "7c4a8d09ca3762af61e59520943dc264"')).toBe(true);
    expect(containsPlaintextSecret('{"headers":{"Authorization":"Token a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4"}}')).toBe(true);
    expect(containsPlaintextSecret(fakePemRsa)).toBe(true);
    expect(containsPlaintextSecret(fakePem)).toBe(true);
  });

  test("allows {env:VAR} placeholders and ordinary secret-free JSON/TOML/Markdown", () => {
    expect(containsPlaintextSecret(JSON.stringify({
      provider: { deepseek: { options: { apiKey: "{env:DEEPSEEK_API_KEY}" } } },
      mcp: { commhub: { headers: { Authorization: "Bearer {env:COMMHUB_TOKEN}" } } },
    }))).toBe(false);
    expect(containsPlaintextSecret('api_key = "${OPENAI_API_KEY}"\nauthorization = "Bearer $HUB_TOKEN"')).toBe(false);
    expect(containsPlaintextSecret('{"apiKey":"<your-api-key>","api_key":"REDACTED_***"}')).toBe(false);
    expect(containsPlaintextSecret('{"report":"ok","count":42,"url":"https://api.example.com/v1/items"}')).toBe(false);
    expect(containsPlaintextSecret("# 排查报告\n已完成检查，所有节点正常。")).toBe(false);
  });

  test("rejects arbitrary .json/.toml/.md files containing plaintext secrets without uploading or leaking content", async () => {
    const rawSecret = "a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4";
    const fakeBearer = ["ntok", "deadbeef0123456789abcdef"].join("_");
    const fakeTomlSk = ["sk", "live", "0123456789abcdef012345"].join("-");
    const fakePemBody = ["-----BEGIN ", "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END ", "PRIVATE KEY-----\n"].join("");
    const copiedOpenCode = write("exported-provider-dump.json", JSON.stringify({
      provider: { custom: { options: { apiKey: rawSecret } } },
    }));
    const bearerFile = write("mcp-headers.json", JSON.stringify({
      headers: { Authorization: `Bearer ${fakeBearer}` },
    }));
    const tomlFile = write("runtime-dump.toml", `api_key = "${fakeTomlSk}"\n`);
    const pemInTxt = write("debug-cert.txt", fakePemBody);

    let uploadCalls = 0;
    const text = `[a](${copiedOpenCode}) [b](${bearerFile}) [c](${tomlFile}) [d](${pemInTxt})`;
    const res = await attachLocalFileLinks(text, {
      roots: [root],
      upload: async () => {
        uploadCalls += 1;
        return { file_id: "never", name: "x", mime: "text/plain", size: 1 };
      },
    });
    expect(uploadCalls).toBe(0);
    expect(res.uploaded).toBe(0);
    expect(res.failed).toBe(4);
    expect(res.text).toContain(SECRET_CONTENT_REPLY_FILE_REASON);
    expect(res.text).not.toContain(rawSecret);
    expect(res.text).not.toContain("ntok_deadbeef");
    expect(res.text).not.toContain("sk-live-0123456789");
  });

  test("allows secret-free .json, {env:FOO} template, .md, .txt, .png, .pdf, and .pptx attachments", async () => {
    const cleanJson = write("metrics-summary.json", JSON.stringify({ status: "ok", passed: 12, items: ["a", "b"] }));
    const templateJson = write("provider-template.json", JSON.stringify({
      provider: { deepseek: { options: { apiKey: "{env:FOO}" } } },
      mcp: { commhub: { headers: { Authorization: "Bearer {env:BAR_TOKEN}" } } },
    }));
    const reportMd = write("summary.md", "# 报告\n- 全部通过\n");
    const notesTxt = write("notes.txt", "plain diagnostic text without keys\n");
    const pngFile = write("chart.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
    const pptxFile = write("deck.pptx", new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));

    const uploadedNames: string[] = [];
    const text = `[j](${cleanJson}) [t](${templateJson}) [m](${reportMd}) [n](${notesTxt}) [p](${pngFile}) [d](${pptxFile})`;
    const res = await attachLocalFileLinks(text, {
      roots: [root],
      upload: async (f) => {
        uploadedNames.push(f.name);
        return { file_id: `f_${uploadedNames.length}_1234567890abcdef`, name: f.name, mime: f.mime, size: f.size };
      },
    });
    expect(res.failed).toBe(0);
    expect(res.uploaded).toBe(6);
    expect(uploadedNames).toEqual([
      "metrics-summary.json",
      "provider-template.json",
      "summary.md",
      "notes.txt",
      "chart.png",
      "deck.pptx",
    ]);
  });

  test("fails closed when a sniffable text/json file cannot be read", () => {
    if (process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0)) {
      return;
    }
    const unreadable = write("unreadable-report.json", '{"status":"ok"}');
    chmodSync(unreadable, 0o000);
    try {
      expect(checkLocalFile(unreadable, [root])).toEqual({
        ok: false,
        reason: UNREADABLE_CONTENT_REPLY_FILE_REASON,
      });
    } finally {
      chmodSync(unreadable, 0o600);
    }
  });
});
