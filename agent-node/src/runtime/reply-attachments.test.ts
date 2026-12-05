import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  canonicalizeRealPath,
  deliverReplyWithAttachments,
  ensureFilenameExtension,
  escapeMarkdownLinkText,
  fetchHubFileMetadata,
  hasUnsafeWindowsPath,
  HUB_MAX_ATTACHMENTS,
  isSensitiveDeniedPath,
  prepareBuiltinReplyAttachments,
  readSafeLocalFile,
  REPLY_ATTACHMENTS_MAX_SCAN,
  REPLY_ATTACHMENTS_MAX_TEXT_BYTES,
  resolveBuiltinUploadRoots,
  scanReplyAttachmentRefs,
  sniffMimeFromBytes,
} from "./reply-attachments";
import {
  createCommhubSdkMcpServer,
  enrichSendReplyArgsWithAttachments,
  forwardSendReplyWithAttachmentFallback,
} from "../commhub-mcp";
import { probeHubStorageUploadLimit } from "./direct-storage";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PDF_BYTES = Buffer.from("%PDF-1.4 sample content\n", "utf-8");

const sandbox = mkdtempSync(join(tmpdir(), "anet-builtin-att-"));
const workDir = join(sandbox, "work");
const fakeHome = join(sandbox, "home");
const desktopDir = join(fakeHome, "Desktop");
const grokImagesDir = join(fakeHome, ".grok", "images");
const grokSessionsDir = join(fakeHome, ".grok", "sessions");
const anetCacheDir = join(fakeHome, ".anet", "cache", "attachments", "pigeon3");
const customNodeDir = join(sandbox, "custom-node-state");
const outsideDir = join(sandbox, "outside");

for (const d of [
  workDir,
  join(workDir, "sub"),
  join(workDir, ".anet", "nodes", "x"),
  join(workDir, ".git"),
  join(workDir, ".ssh"),
  join(workDir, ".gnupg"),
  join(workDir, ".hidden"),
  join(workDir, "secrets"),
  join(workDir, "credentials"),
  join(workDir, "passwords"),
  join(workDir, "apikeys"),
  desktopDir,
  grokImagesDir,
  join(grokImagesDir, ".hidden"),
  grokSessionsDir,
  anetCacheDir,
  customNodeDir,
  outsideDir,
]) {
  mkdirSync(d, { recursive: true });
}

const workPdf = join(workDir, "report.pdf");
const workPng = join(workDir, "sub", "shot.png");
const workSpaceZhPdf = join(workDir, "中文 报告.pdf");
const workNoExtPng = join(workDir, "capture_01");
const workNoExtJson = join(workDir, "summary_data");
const workTokenizerMd = join(workDir, "tokenizer.md");
const workEmpty = join(workDir, "empty.txt");
const desktopPdf = join(desktopDir, "r.pdf");
const grokImgPng = join(grokImagesDir, "poster.png");
const grokImgHiddenPng = join(grokImagesDir, ".hidden", "sneak.png");
const grokImgSecretPng = join(grokImagesDir, "secret_poster.png");
const grokSessionJson = join(grokSessionsDir, "session.json");
const grokSessionPdf = join(grokSessionsDir, "export.pdf");
const anetCacheJpg = join(anetCacheDir, "cached.jpg");
const anetCacheTxt = join(anetCacheDir, "notes.txt");
const customNodeFile = join(customNodeDir, "state.txt");
const customConfigFile = join(workDir, "my-node-settings.json");
const outsideNote = join(outsideDir, "note.txt");

// Sensitive fixtures inside workDir
const anetConfig = join(workDir, ".anet", "nodes", "x", "config.json");
const dotEnv = join(workDir, ".env");
const secretsEnv = join(workDir, "secrets.env");
const nodeSecretsJson = join(workDir, "node-secrets.json");
const scopedSecretsJson = join(workDir, "scoped-secrets.json");
const tokenFile = join(workDir, "api_token.json");
const credFile = join(workDir, "aws_credentials.txt");
const pemFile = join(workDir, "server.pem");
const keyFile = join(workDir, "private.key");
const idRsaFile = join(workDir, "id_rsa");
const idEd25519File = join(workDir, "id_ed25519");
const idEcdsaFile = join(workDir, "id_ecdsa");
const authJsonFile = join(workDir, "auth.json");
const appDbFile = join(workDir, "app.db");
const sqliteFile = join(workDir, "hub.sqlite3");
const walletDatFile = join(workDir, "wallet.dat");
const serviceAccountFile = join(workDir, "service-account-prod.json");
const secretsDirFile = join(workDir, "secrets", "a.txt");
const credentialsDirFile = join(workDir, "credentials", "a.txt");
const gitHead = join(workDir, ".git", "HEAD");
const sshConfig = join(workDir, ".ssh", "config");
const gnupgFile = join(workDir, ".gnupg", "trustdb.gpg");
const hiddenPdf = join(workDir, ".hidden", "report.pdf");

writeFileSync(workPdf, PDF_BYTES);
writeFileSync(workPng, PNG_BYTES);
writeFileSync(workSpaceZhPdf, PDF_BYTES);
writeFileSync(workNoExtPng, PNG_BYTES);
writeFileSync(workNoExtJson, JSON.stringify({ ok: true }));
writeFileSync(workTokenizerMd, "# Tokenizer design notes\n");
writeFileSync(workEmpty, "");
writeFileSync(desktopPdf, PDF_BYTES);
writeFileSync(grokImgPng, PNG_BYTES);
writeFileSync(grokImgHiddenPng, PNG_BYTES);
writeFileSync(grokImgSecretPng, PNG_BYTES);
writeFileSync(grokSessionJson, '{"session":1}');
writeFileSync(grokSessionPdf, PDF_BYTES);
writeFileSync(anetCacheJpg, JPEG_BYTES);
writeFileSync(anetCacheTxt, "plain text");
writeFileSync(customNodeFile, "node-state");
writeFileSync(customConfigFile, '{"token":"ntok_custom"}');
writeFileSync(outsideNote, "outside-content");

writeFileSync(anetConfig, '{"token":"ntok_fake"}');
writeFileSync(dotEnv, "SECRET=1\n");
writeFileSync(secretsEnv, "API_KEY=1\n");
writeFileSync(nodeSecretsJson, '{"k":"v"}');
writeFileSync(scopedSecretsJson, '{"k":"v"}');
writeFileSync(tokenFile, '{"token":"x"}');
writeFileSync(credFile, "cred=1");
writeFileSync(pemFile, "-----BEGIN CERTIFICATE-----");
writeFileSync(keyFile, "-----BEGIN PRIVATE KEY-----");
writeFileSync(idRsaFile, "-----BEGIN OPENSSH PRIVATE KEY-----");
writeFileSync(idEd25519File, "ed25519");
writeFileSync(idEcdsaFile, "ecdsa");
writeFileSync(authJsonFile, '{"auth":"x"}');
writeFileSync(appDbFile, "SQLite format 3");
writeFileSync(sqliteFile, "SQLite format 3");
writeFileSync(walletDatFile, "wallet");
writeFileSync(serviceAccountFile, '{"type":"service_account"}');
writeFileSync(secretsDirFile, "s");
writeFileSync(credentialsDirFile, "c");
writeFileSync(gitHead, "ref: refs/heads/main\n");
writeFileSync(sshConfig, "Host *\n");
writeFileSync(gnupgFile, "gpg");
writeFileSync(hiddenPdf, PDF_BYTES);

// Symlinks and hardlink
const symlinkEscape = join(workDir, "escape.txt");
const symlinkInternal = join(workDir, "alias.pdf");
const symlinkDir = join(workDir, "linked_sub");
const hardlinkSource = join(workDir, "hl-orig.pdf");
const hardlinkCopy = join(workDir, "hl-copy.pdf");
writeFileSync(hardlinkSource, PDF_BYTES);
linkSync(hardlinkSource, hardlinkCopy);
symlinkSync(outsideNote, symlinkEscape);
symlinkSync(workPdf, symlinkInternal);
symlinkSync(join(workDir, "sub"), symlinkDir);

afterAll(() => {
  try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("#5916 Point 1 & 2: Separate budgets (2s meta / 120s upload / 0ms fast path) + dynamic Hub limit probe", () => {
  test("Point 1: 2s budget applies ONLY to /api/files metadata; local upload outlives meta budget", async () => {
    const t0 = Date.now();
    const res = await prepareBuiltinReplyAttachments(
      `慢元数据 /api/files/1625b2bc12345678 以及正常本地 [报告](${workPdf})`,
      {
        hubUrl: "https://hub.example.test",
        authToken: "ntok_test",
        allowedRoots: [workDir],
        metaBudgetMs: 80,
        uploadTimeoutMs: 5_000,
        fetchMeta: (_id, signal) => new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
        uploadBytes: async (file) => {
          await new Promise((r) => setTimeout(r, 140));
          return { type: "file", file_id: "localup123456789", name: file.name, mime: file.mime, size: file.size };
        },
      },
    );
    const elapsed = Date.now() - t0;

    // Metadata timed out at ~80ms and degraded silently; local upload took 140ms and still succeeded!
    expect(res.timedOut).toBe(true);
    expect(res.resolved).toBe(0);
    expect(res.uploaded).toBe(1);
    expect(res.text).toContain("/api/files/1625b2bc12345678");
    expect(res.text).toContain("[报告](/api/files/localup123456789)");
    expect(res.attachments).toEqual([
      { type: "file", file_id: "localup123456789", name: "report.pdf", mime: "application/pdf", size: PDF_BYTES.byteLength },
    ]);
    expect(elapsed).toBeLessThan(2_000);
  });

  test("Point 1 fast path: plain text and metadata-only replies make 0 probeMaxBytes calls", async () => {
    let probes = 0;
    let fetches = 0;
    const plain = await prepareBuiltinReplyAttachments("已完成任务，测试全绿。", {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      probeMaxBytes: async () => { probes += 1; return 100 * 1024 * 1024; },
      fetch: (async () => { fetches += 1; return new Response(); }) as unknown as typeof fetch,
    });
    expect(probes).toBe(0);
    expect(fetches).toBe(0);
    expect(plain.text).toBe("已完成任务，测试全绿。");

    const metaOnly = await prepareBuiltinReplyAttachments("看 /api/files/1625b2bc12345678", {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      probeMaxBytes: async () => { probes += 1; return 100 * 1024 * 1024; },
      fetchMeta: async (id) => ({ type: "file", file_id: id, name: "pic.jpg", mime: "image/jpeg", size: 12 }),
    });
    expect(probes).toBe(0);
    expect(metaOnly.resolved).toBe(1);
  });

  test("Point 2: probeMaxBytes raises upload limit beyond 12 MiB cap", async () => {
    const bigPdf = join(workDir, "big-13mb.pdf");
    const thirteenMb = Buffer.alloc(13 * 1024 * 1024, 0x41);
    PDF_BYTES.copy(thirteenMb, 0);
    writeFileSync(bigPdf, thirteenMb);

    // Without probe (default 12 MiB cap) → rejected as too large
    const rejected = await prepareBuiltinReplyAttachments(`[大文件](${bigPdf})`, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
    });
    expect(rejected.uploaded).toBe(0);
    expect(rejected.text).toContain("大文件(文件未上传:超过 12 MB 上限");

    // With probeMaxBytes returning 20 MiB → uploaded cleanly
    let probeCalled = 0;
    const accepted = await prepareBuiltinReplyAttachments(`[大文件](${bigPdf})`, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      probeMaxBytes: async () => { probeCalled += 1; return 20 * 1024 * 1024; },
      uploadBytes: async (f) => ({ type: "file", file_id: "bigup12345678901", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(probeCalled).toBe(1);
    expect(accepted.uploaded).toBe(1);
    expect(accepted.text).toBe("[大文件](/api/files/bigup12345678901)");
    rmSync(bigPdf, { force: true });
  });
});

describe("#5916 Point 3, 4, 5, 6, 7: Failure reasons, root scoping, scan cap 50, media dot-roots, link preservation", () => {
  test("Point 3: local link failures annotate exact reason; sensitive deny gives generic reason without leaking rule; /api/files degrades silently", async () => {
    const text = [
      `[缺失](/nowhere/miss.pdf)`,
      `[越界](${outsideNote})`,
      `[超限](${workPdf})`,
      `[密钥](${dotEnv})`,
      `[上传挂](${workPng})`,
      `[超时](${workNoExtPng})`,
      `查不到 /api/files/deadbeef12345678`,
    ].join("\n");

    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      maxBytes: 15, // workPdf (24B) > 15B; workPng (12B) <= 15B; workNoExtPng (12B) <= 15B
      uploadTimeoutMs: 60,
      fetchMeta: async () => null,
      uploadBytes: async (file, signal) => {
        if (file.name === "shot.png") throw new Error("HTTP 502");
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    });

    expect(res.text).toContain("缺失(文件未上传:文件不存在;路径 /nowhere/miss.pdf)");
    expect(res.text).toContain(`越界(文件未上传:不在允许的目录内;路径 ${outsideNote})`);
    expect(res.text).toContain(`超限(文件未上传:超过 15 字节上限;路径 ${workPdf})`);
    expect(res.text).toContain(`密钥(文件未上传:出于安全没有上传;路径 ${dotEnv})`);
    expect(res.text).not.toMatch(/deny|规则|dotfile|sensitive/i);
    expect(res.text).toContain(`上传挂(文件未上传:上传失败(HTTP 502);路径 ${workPng})`);
    expect(res.text).toContain(`超时(文件未上传:上传超时;路径 ${workNoExtPng})`);
    // `/api/files` failure degrades silently (no 文件未上传)
    expect(res.text).toContain("查不到 /api/files/deadbeef12345678");
    expect(res.text).not.toContain("deadbeef12345678(文件未上传");
  });

  test("Point 4: sendReply (includeHome: true) allows ~/Desktop/r.pdf while blocking ~/.anet; MCP send_reply (includeHome: false) rejects ~/Desktop/r.pdf", async () => {
    const sendReplyRoots = resolveBuiltinUploadRoots({ cwd: workDir, home: fakeHome, alias: "pigeon3", includeHome: true });
    const mcpRoots = resolveBuiltinUploadRoots({ cwd: workDir, home: fakeHome, alias: "pigeon3", includeHome: false });

    expect(readSafeLocalFile(desktopPdf, sendReplyRoots, 1024 * 1024, { home: fakeHome })).toMatchObject({ ok: true, name: "r.pdf" });
    expect(readSafeLocalFile(desktopPdf, mcpRoots, 1024 * 1024, { home: fakeHome })).toMatchObject({ ok: false, error: "outside_roots" });

    // MCP entry also does NOT include homedir
    const mcpRes: any = await enrichSendReplyArgsWithAttachments(
      { alias: "boss", text: `[桌面](${desktopPdf})` },
      { hubUrl: "https://hub.example.test", authToken: "ntok_test", cwd: workDir, home: fakeHome, alias: "pigeon3" },
    );
    expect(mcpRes.attachments).toBeUndefined();
    expect(mcpRes.text).toContain("桌面(文件未上传:不在允许的目录内");
  });

  test("Point 5 + reply-file-links parity: scan cap 50, failed links don't eat 6-upload quota, >6 annotated, Windows/spaces/Chinese names", async () => {
    expect(REPLY_ATTACHMENTS_MAX_SCAN).toBe(50);
    const thirtyLinks = Array.from({ length: 30 }, (_, i) => `[b${i}](/nowhere/b${i}.pdf)`).join(" ");
    expect(scanReplyAttachmentRefs(thirtyLinks).length).toBe(30);

    // 6 failed links + 2 good links (including %20 + Chinese filename) → both good upload!
    const bad6 = Array.from({ length: 6 }, (_, i) => `[b${i}](/nowhere/b${i}.pdf)`).join(" ");
    const encodedZh = workSpaceZhPdf.replace(/ /g, "%20");
    const mixed = `${bad6} [好一](${workPdf}) [中文](${encodedZh})`;
    let seq = 0;
    const r1 = await prepareBuiltinReplyAttachments(mixed, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: `ok0000000000000${++seq}`, name: f.name, mime: f.mime, size: f.size }),
    });
    expect(r1.uploaded).toBe(2);
    expect(r1.text).toContain("b0(文件未上传:文件不存在;路径 /nowhere/b0.pdf)");
    expect(r1.text).toContain("[好一](/api/files/ok00000000000001)");
    expect(r1.text).toContain("[中文](/api/files/ok00000000000002)");
    expect(r1.attachments[1].name).toBe("中文 报告.pdf");

    // 8 good links → 6 succeed, 7th & 8th annotated with 超过 6 个附件上限
    const eight = Array.from({ length: 8 }, (_, i) => `[g${i}](${workPdf})`).join(" ");
    const r2 = await prepareBuiltinReplyAttachments(eight, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "same000000000001", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(r2.text).toContain("[g5](/api/files/same000000000001)");
    expect(r2.text).toContain(`g6(文件未上传:超过 6 个附件上限;路径 ${workPdf})`);
    expect(r2.text).toContain(`g7(文件未上传:超过 6 个附件上限;路径 ${workPdf})`);

    // Windows drive letters normalized in scan when windows=true
    const winLinks = scanReplyAttachmentRefs(
      `[a](C:/Users/u/r.pdf) [b](/D:/work/a%20b.png) [c](file:///E:/dir/x.txt)`,
      { windows: true },
    );
    expect(winLinks.map((x) => (x.kind === "local_path" ? x.path : ""))).toEqual([
      "C:\\Users\\u\\r.pdf",
      "D:\\work\\a b.png",
      "E:\\dir\\x.txt",
    ]);
  });

  test("Point 6: ~/.grok/images, ~/.grok/sessions, ~/.anet/cache/attachments allow media/PDF only & check dotfiles only below root", () => {
    const roots = resolveBuiltinUploadRoots({ cwd: workDir, home: fakeHome, alias: "pigeon3", includeHome: true });
    const opts = { home: fakeHome };

    // Allowed media/PDF directly under the 3 roots
    expect(readSafeLocalFile(grokImgPng, roots, 1024 * 1024, opts)).toMatchObject({ ok: true, name: "poster.png", mime: "image/png" });
    expect(readSafeLocalFile(grokSessionPdf, roots, 1024 * 1024, opts)).toMatchObject({ ok: true, name: "export.pdf", mime: "application/pdf" });
    expect(readSafeLocalFile(anetCacheJpg, roots, 1024 * 1024, opts)).toMatchObject({ ok: true, name: "cached.jpg", mime: "image/jpeg" });

    // Non-media extensions under those 3 roots are refused
    expect(readSafeLocalFile(grokSessionJson, roots, 1024 * 1024, opts)).toMatchObject({ ok: false, error: "disallowed_ext" });
    expect(readSafeLocalFile(anetCacheTxt, roots, 1024 * 1024, opts)).toMatchObject({ ok: false, error: "disallowed_ext" });

    // Dot-dir below the special root and sensitive names below the special root are STILL denied
    expect(readSafeLocalFile(grokImgHiddenPng, roots, 1024 * 1024, opts)).toMatchObject({ ok: false, error: "sensitive_denied" });
    expect(readSafeLocalFile(grokImgSecretPng, roots, 1024 * 1024, opts)).toMatchObject({ ok: false, error: "sensitive_denied" });
  });

  test("Point 7: replacements always keep [name](/api/files/<id>) link format (bare, backticked, and markdown)", async () => {
    const text = "裸 /api/files/1625b2bc12345678 与反引号 `/api/files/1625b2bc12345678` 与链接 [1625b2bc12345678](/api/files/1625b2bc12345678)";
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      fetchMeta: async (id) => ({ type: "file", file_id: id, name: "1625b2bc12345678", mime: "image/jpeg", size: 42 }),
    });
    expect(res.text).toBe(
      "裸 [1625b2bc12345678.jpg](/api/files/1625b2bc12345678) 与反引号 [1625b2bc12345678.jpg](/api/files/1625b2bc12345678) 与链接 [1625b2bc12345678.jpg](/api/files/1625b2bc12345678)",
    );
    expect(res.attachments).toEqual([
      { type: "file", file_id: "1625b2bc12345678", name: "1625b2bc12345678.jpg", mime: "image/jpeg", size: 42 },
    ]);
  });
});

describe("#5916 Point 8–13: Inline code, bare boundaries, expanded deny list, nodeDir/configFilePath, hardlink, Windows ADS", () => {
  test("Point 8: inline code span reserved first; `[x](/.../r.pdf)` is NEVER uploaded; only exact `/api/files/<id>` is handled", async () => {
    let uploads = 0;
    const text = `示例 \`[报告](${workPdf})\` 与 \`curl -o a https://hub.example.test/api/files/1625b2bc12345678\` 与 \`/api/files/abcdef1234567890\``;
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      fetchMeta: async (id) => ({ type: "file", file_id: id, name: "shot.png", mime: "image/png", size: 10 }),
      uploadBytes: async () => { uploads += 1; return null; },
    });
    expect(uploads).toBe(0);
    expect(res.text).toContain(`\`[报告](${workPdf})\``);
    expect(res.text).toContain("`curl -o a https://hub.example.test/api/files/1625b2bc12345678`");
    expect(res.text).toContain("[shot.png](/api/files/abcdef1234567890)");
    expect(res.attachments.map((a) => a.file_id)).toEqual(["abcdef1234567890"]);
  });

  test("Point 9: bare relative /api/files/<id> requires whitespace/edge/CJK punctuation boundaries; bare full HTTP URL attaches without rewriting", async () => {
    const text = [
      "看/api/files/badleft12345678 应忽略",
      "url=/api/files/badeq1234567890 应忽略",
      "\"/api/files/badquote1234567\" 应忽略",
      "好，/api/files/goodcjk12345678。",
      "curl -o a https://hub.example.test/api/files/fullhttp12345678",
    ].join("\n");

    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      fetchMeta: async (id) => ({ type: "file", file_id: id, name: `${id}.png`, mime: "image/png", size: 10 }),
    });

    expect(res.attachments.map((a) => a.file_id).sort()).toEqual(["fullhttp12345678", "goodcjk12345678"]);
    expect(res.text).toContain("看/api/files/badleft12345678 应忽略");
    expect(res.text).toContain("url=/api/files/badeq1234567890 应忽略");
    expect(res.text).toContain("\"/api/files/badquote1234567\" 应忽略");
    expect(res.text).toContain("好，[goodcjk12345678.png](/api/files/goodcjk12345678)。");
    // Bare full HTTP URL text MUST NOT be modified!
    expect(res.text).toContain("curl -o a https://hub.example.test/api/files/fullhttp12345678");
  });

  test("Point 10: expanded deny list (keys/certs/db/sqlite/wallet/dirs/per-segment secrets) + word-boundary token (tokenizer.md allowed!)", () => {
    const mustDeny = [
      anetConfig, dotEnv, secretsEnv, nodeSecretsJson, scopedSecretsJson, tokenFile, credFile,
      pemFile, keyFile, idRsaFile, idEd25519File, idEcdsaFile, authJsonFile, appDbFile,
      sqliteFile, walletDatFile, serviceAccountFile, secretsDirFile, credentialsDirFile,
      gitHead, sshConfig, gnupgFile, hiddenPdf,
      "/w/password_list.txt", "/w/passwd", "/w/kubeconfig", "/w/a.p12", "/w/a.pfx",
      "/w/a.jks", "/w/a.kdbx", "/w/a.ppk", "/w/apikey_prod.txt", "/w/hub.sqlite-wal",
      "/w/passwords/doc.pdf", "/w/passwd/doc.pdf", "/w/apikeys/doc.pdf",
      "/w/token.txt", "/w/tokens.json", "/w/my-token.txt", "/w/tokens/a.txt",
      "/Users/u/AppData/Local/a.txt", "/Users/u/Library/Keychains/login.keychain",
    ];
    for (const p of mustDeny) {
      expect(isSensitiveDeniedPath(p)).toBe(true);
    }

    // tokenizer.md MUST NOT be falsely blocked!
    expect(isSensitiveDeniedPath(workTokenizerMd)).toBe(false);
    expect(isSensitiveDeniedPath("/w/tokenization.pdf")).toBe(false);
    expect(isSensitiveDeniedPath("/w/bpe-tokenizer.md")).toBe(false);
    expect(readSafeLocalFile(workTokenizerMd, [workDir])).toMatchObject({ ok: true, name: "tokenizer.md" });
  });

  test("Point 11: nodeDir (non-.anet name + realpath) and configFilePath are unconditionally denied", () => {
    const symlinkToNodeDir = join(sandbox, "node-link");
    symlinkSync(customNodeDir, symlinkToNodeDir);
    const viaReal = join(customNodeDir, "state.txt");
    const viaLinkDir = join(symlinkToNodeDir, "state.txt");

    expect(readSafeLocalFile(viaReal, [customNodeDir, sandbox], 1024 * 1024, { nodeDir: customNodeDir }))
      .toMatchObject({ ok: false, error: "sensitive_denied", message: "出于安全没有上传" });
    expect(readSafeLocalFile(viaLinkDir, [symlinkToNodeDir, sandbox], 1024 * 1024, { nodeDir: customNodeDir }))
      .toMatchObject({ ok: false, error: "sensitive_denied", message: "出于安全没有上传" });
    expect(readSafeLocalFile(customConfigFile, [workDir], 1024 * 1024, { configFilePath: customConfigFile }))
      .toMatchObject({ ok: false, error: "sensitive_denied", message: "出于安全没有上传" });
    rmSync(symlinkToNodeDir, { force: true });
  });

  test("Point 12: hardlink (fstat nlink > 1) is rejected with reason", async () => {
    expect(readSafeLocalFile(hardlinkCopy, [workDir])).toMatchObject({
      ok: false,
      error: "hardlink",
      message: "不允许硬链接",
    });
    const res = await prepareBuiltinReplyAttachments(`[硬链](${hardlinkCopy})`, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
    });
    expect(res.uploaded).toBe(0);
    expect(res.text).toContain(`硬链(文件未上传:不允许硬链接;路径 ${hardlinkCopy})`);
  });

  test("Point 13: Windows ADS colon, trailing dot/space rejected; canonicalizeRealPath uses realpathSync.native", () => {
    expect(hasUnsafeWindowsPath("C:\\work\\a.txt:hidden", true)).toBe(true);
    expect(hasUnsafeWindowsPath("C:\\work\\a.txt::$DATA", true)).toBe(true);
    expect(hasUnsafeWindowsPath("C:\\work\\secrets.env.", true)).toBe(true);
    expect(hasUnsafeWindowsPath("C:\\work\\secrets.env ", true)).toBe(true);
    expect(hasUnsafeWindowsPath("C:\\work\\dir \\a.txt", true)).toBe(true);
    expect(hasUnsafeWindowsPath("C:\\work\\dir.\\a.txt", true)).toBe(true);
    expect(hasUnsafeWindowsPath("C:\\work\\report.pdf", true)).toBe(false);
    // canonicalizeRealPath resolves real file cleanly
    expect(canonicalizeRealPath(workPdf)).toBe(canonicalizeRealPath(symlinkInternal));
  });

  test("extensionless local file sniffs magic bytes/JSON and completes extension", async () => {
    expect(ensureFilenameExtension("1625b2bc", "image/jpeg")).toBe("1625b2bc.jpg");
    expect(sniffMimeFromBytes(PNG_BYTES, "capture_01")).toBe("image/png");
    const seen: Array<{ name: string; mime: string }> = [];
    const res = await prepareBuiltinReplyAttachments(
      `![图](${workNoExtPng}) [数](${workNoExtJson})`,
      {
        hubUrl: "https://hub.example.test",
        authToken: "ntok_test",
        allowedRoots: [workDir],
        uploadBytes: async (f) => {
          seen.push({ name: f.name, mime: f.mime });
          return { type: "file", file_id: `noext0000000000${seen.length}`, name: f.name, mime: f.mime, size: f.size };
        },
      },
    );
    expect(seen).toEqual([
      { name: "capture_01.png", mime: "image/png" },
      { name: "summary_data.json", mime: "application/json" },
    ]);
    expect(res.attachments.map((a) => a.name)).toEqual(["capture_01.png", "summary_data.json"]);
  });

  test("symlinks (escape, internal, symlink dir) are rejected without uploading", () => {
    expect(readSafeLocalFile(symlinkEscape, [workDir])).toMatchObject({ ok: false, error: "symlink" });
    expect(readSafeLocalFile(symlinkInternal, [workDir])).toMatchObject({ ok: false, error: "symlink" });
    expect(readSafeLocalFile(join(symlinkDir, "shot.png"), [workDir])).toMatchObject({ ok: false, error: "symlink" });
    expect(readSafeLocalFile(workEmpty, [workDir])).toMatchObject({ ok: false, error: "empty" });
  });
});

describe("#5916 Point 14 & 15: redirect:manual, cap 20, size cap omit, and attachment-rejection retry", () => {
  test("Point 14: fetchHubFileMetadata sends redirect:'manual' on both GET /direct and HEAD fallback and treats 3xx as not found", async () => {
    const redirects: Array<string | undefined> = [];
    const res302 = await fetchHubFileMetadata("1625b2bc12345678", {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_secret",
      fetch: (async (_u: any, init?: any) => {
        redirects.push(init?.redirect);
        return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
      }) as unknown as typeof fetch,
    });
    expect(res302).toBeNull();
    expect(redirects).toEqual(["manual"]);

    // Legacy 404 on /direct → HEAD fallback also sets redirect:'manual' and treats 302 as null
    const headRedirects: Array<string | undefined> = [];
    const resHead302 = await fetchHubFileMetadata("1625b2bc12345678", {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_secret",
      fetch: (async (u: any, init?: any) => {
        headRedirects.push(init?.redirect);
        if (String(u).endsWith("/direct")) return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
        return new Response(null, { status: 302, headers: { Location: "https://s3.example/presigned" } });
      }) as unknown as typeof fetch,
    });
    expect(resHead302).toBeNull();
    expect(headRedirects).toEqual(["manual", "manual"]);
  });

  test("Point 15a: MCP existing + new attachments capped at 20 with existing priority; oversize metadata omits size", async () => {
    const existing = Array.from({ length: 19 }, (_, i) => ({
      type: "file",
      file_id: `ex000000000000${String(i).padStart(2, "0")}`,
      name: `e${i}.png`,
      mime: "image/png",
      size: 10,
    }));

    const enriched: any = await enrichSendReplyArgsWithAttachments(
      {
        alias: "boss",
        text: "/api/files/new000000000001 /api/files/new000000000002 /api/files/new000000000003",
        attachments: existing,
      },
      {
        hubUrl: "https://hub.example.test",
        authToken: "ntok_test",
        cwd: workDir,
        maxAttachmentSizeBytes: 1000,
        fetchMeta: async (id) => ({ type: "file", file_id: id, name: `${id}.png`, mime: "image/png", size: 9999 }),
      },
    );

    expect(enriched.attachments.length).toBe(HUB_MAX_ATTACHMENTS);
    expect(enriched.attachments.slice(0, 19)).toEqual(existing);
    // Oversize metadata (9999 > 1000) omits `size`
    expect(enriched.attachments[19]).toEqual({
      type: "file",
      file_id: "new000000000001",
      name: "new000000000001.png",
      mime: "image/png",
    });
    expect("size" in enriched.attachments[19]).toBe(false);
  });

  test("Point 15b: MCP send_reply retries once with original args when Hub rejects attachments", async () => {
    const forwarded: any[] = [];
    const originalArgs = { alias: "boss", text: "图 /api/files/1625b2bc12345678" };
    const result = await forwardSendReplyWithAttachmentFallback(
      originalArgs,
      {
        hubUrl: "https://hub.example.test",
        authToken: "ntok_test",
        cwd: workDir,
        fetchMeta: async (id) => ({ type: "file", file_id: id, name: "pic.jpg", mime: "image/jpeg", size: 12 }),
      },
      async (payload) => {
        forwarded.push(payload);
        if (forwarded.length === 1) {
          return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "bad_attachments", message: "size invalid" }) }] };
        }
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, message_id: "m_retry_ok" }) }] };
      },
    );

    expect(forwarded.length).toBe(2);
    expect(forwarded[0].attachments?.length).toBe(1);
    expect(forwarded[1]).toEqual(originalArgs);
    expect(JSON.parse(result.content[0].text)).toEqual({ ok: true, message_id: "m_retry_ok" });
  });
});

describe("#5916 cli.ts sendReply real end-to-end flow + wiring contract", () => {
  test("real sendReply flow via deliverReplyWithAttachments against local mock Hub: uploads, resolves metadata, and falls back on bad_attachments", async () => {
    const calls: Array<{ path: string; body?: any }> = [];
    let rejectFirstWithAttachments = false;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        calls.push({ path: `${req.method} ${url.pathname}` });
        if (url.pathname === "/api/storage/config") {
          return Response.json({ ok: true, enabled: false });
        }
        if (url.pathname === "/api/files/1625b2bc12345678/direct") {
          return Response.json({
            ok: true,
            mode: "hub",
            file_id: "1625b2bc12345678",
            name: "1625b2bc12345678",
            mime: "image/jpeg",
            size: 2048,
          });
        }
        if (url.pathname === "/api/uploads/presign") {
          return Response.json({ ok: false, error: "not_configured" }, { status: 404 });
        }
        if (url.pathname === "/api/upload") {
          return Response.json({
            ok: true,
            file_id: "uploaded12345678",
            name: "r.pdf",
            mime: "application/pdf",
            size: PDF_BYTES.byteLength,
          });
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });

    try {
      const hubUrl = `http://127.0.0.1:${server.port}`;
      const sentPayloads: any[] = [];

      const runSendReply = (rawMessage: string) => deliverReplyWithAttachments(
        { target: "boss", message: rawMessage, taskId: "task_1", failed: false, fromAlias: "pigeon3" },
        {
          prepareAttachments: (text) => prepareBuiltinReplyAttachments(text, {
            hubUrl,
            authToken: "ntok_e2e",
            cwd: workDir,
            home: fakeHome,
            alias: "pigeon3",
            nodeDir: customNodeDir,
            configFilePath: customConfigFile,
            includeHome: true,
            probeMaxBytes: () => probeHubStorageUploadLimit({ hubUrl, authToken: "ntok_e2e" }),
          }),
          sendWithAttachments: async (text, attachments) => {
            sentPayloads.push({ kind: "with_att", text, attachments });
            if (rejectFirstWithAttachments) {
              rejectFirstWithAttachments = false;
              throw new Error("bad_attachments: attachments[0].size exceeds cap");
            }
            return { route: "atomic" as const, payload: { ok: true, message_id: "msg_att" } };
          },
          sendWithoutAttachments: async (text) => {
            sentPayloads.push({ kind: "plain", text });
            return { route: "atomic" as const, payload: { ok: true, message_id: "msg_plain" } };
          },
        },
      );

      // 1) Happy path: resolves /api/files/<id> + uploads ~/Desktop/r.pdf + blocks configFilePath
      const msg1 = `看图 /api/files/1625b2bc12345678 以及 [桌面报告](${desktopPdf}) 与 [配置](${customConfigFile})`;
      const res1 = await runSendReply(msg1);
      expect(res1.payload.message_id).toBe("msg_att");
      expect(sentPayloads[0].kind).toBe("with_att");
      expect(sentPayloads[0].text).toContain("[1625b2bc12345678.jpg](/api/files/1625b2bc12345678)");
      expect(sentPayloads[0].text).toContain("[桌面报告](/api/files/uploaded12345678)");
      expect(sentPayloads[0].text).toContain(`配置(文件未上传:出于安全没有上传;路径 ${customConfigFile})`);
      expect(sentPayloads[0].attachments).toEqual([
        { type: "file", file_id: "1625b2bc12345678", name: "1625b2bc12345678.jpg", mime: "image/jpeg", size: 2048 },
        { type: "file", file_id: "uploaded12345678", name: "r.pdf", mime: "application/pdf", size: PDF_BYTES.byteLength },
      ]);

      // 2) Fallback path: Hub rejects attachments → retries once with ORIGINAL message without auto-attachments
      rejectFirstWithAttachments = true;
      const msg2 = "附图 /api/files/1625b2bc12345678";
      const res2 = await runSendReply(msg2);
      expect(res2.payload.message_id).toBe("msg_plain");
      expect(sentPayloads[1].kind).toBe("with_att");
      expect(sentPayloads[2]).toEqual({ kind: "plain", text: msg2 });
    } finally {
      server.stop(true);
    }
  });

  test("cli.ts sendReply & prepareReplyAttachments & createCommhubSdkMcpServer wiring contract", () => {
    const cliSrc = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf-8");
    expect(cliSrc).toContain("deliverReplyWithAttachments(");
    expect(cliSrc).toContain("includeHome: true");
    expect(cliSrc).toContain("nodeDir: NODE_DIR || undefined");
    expect(cliSrc).toContain("configFilePath: configFilePath || undefined");
    expect(cliSrc).toContain("probeHubStorageUploadLimit");
    expect(cliSrc).toContain("metaBudgetMs: REPLY_ATTACHMENTS_META_BUDGET_MS");
    expect(cliSrc).toContain("uploadTimeoutMs: REPLY_ATTACHMENTS_UPLOAD_TIMEOUT_MS");
    expect(cliSrc).toContain("isAttachmentRejectionError");
    expect(cliSrc).toMatch(/createCommhubSdkMcpServer\(commhubUrl,\s*commhubToken,\s*liveAlias,\s*\{\s*nodeDir:\s*NODE_DIR \|\| undefined,\s*configFilePath:\s*configFilePath \|\| undefined,\s*\}\)/);
  });
});

describe("#5916 r29 review fixes (6 items + zero-copy Buffer)", () => {
  test("r29 #1: real createCommhubSdkMcpServer enforces nodeDir & configFilePath without env vars", async () => {
    const prevNodeDir = process.env.ANET_NODE_DIR;
    const prevConfigPath = process.env.ANET_CONFIG_PATH;
    delete process.env.ANET_NODE_DIR;
    delete process.env.ANET_CONFIG_PATH;

    const customNodeConfig = join(customNodeDir, "config.json");
    writeFileSync(customNodeConfig, '{"token":"ntok_leaked_if_uploaded"}');

    const uploadCalls: string[] = [];
    const forwardedReplies: any[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/storage/config") {
          return Response.json({ ok: true, enabled: false });
        }
        if (url.pathname === "/api/uploads/presign") {
          return Response.json({ ok: false }, { status: 404 });
        }
        if (url.pathname === "/api/upload") {
          uploadCalls.push(url.pathname);
          return Response.json({ ok: true, file_id: "mcpup12345678901", name: "report.pdf", mime: "application/pdf", size: PDF_BYTES.byteLength });
        }
        if (url.pathname === "/mcp") {
          const body: any = await req.json();
          if (body?.method === "initialize") {
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "mock" } } });
          }
          if (body?.method === "tools/call" && body?.params?.name === "send_reply") {
            forwardedReplies.push(body.params.arguments);
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, message_id: "m_mcp_ok" }) }] } });
          }
        }
        return Response.json({ ok: false }, { status: 404 });
      },
    });

    try {
      const hubUrl = `http://127.0.0.1:${server.port}`;
      const mcpCfg: any = await createCommhubSdkMcpServer(hubUrl, "ntok_test", "pigeon3", {
        nodeDir: customNodeDir,
        configFilePath: customConfigFile,
        cwd: sandbox,
      });
      const sendReplyTool = mcpCfg.instance._registeredTools.send_reply;
      expect(typeof sendReplyTool?.handler).toBe("function");

      await sendReplyTool.handler({
        alias: "boss",
        text: `[节点配置](${customNodeConfig}) [自定义配置](${customConfigFile}) [报告](${workPdf})`,
      }, {});

      // Only workPdf uploaded; nodeDir/config.json and configFilePath blocked without env vars!
      expect(uploadCalls.length).toBe(1);
      expect(forwardedReplies.length).toBe(1);
      expect(forwardedReplies[0].text).toContain(`节点配置(文件未上传:出于安全没有上传;路径 ${customNodeConfig})`);
      expect(forwardedReplies[0].text).toContain(`自定义配置(文件未上传:出于安全没有上传;路径 ${customConfigFile})`);
      expect(forwardedReplies[0].text).toContain("[报告](/api/files/mcpup12345678901)");
      expect(forwardedReplies[0].attachments).toEqual([
        { type: "file", file_id: "mcpup12345678901", name: "report.pdf", mime: "application/pdf", size: PDF_BYTES.byteLength },
      ]);
    } finally {
      server.stop(true);
      if (prevNodeDir !== undefined) process.env.ANET_NODE_DIR = prevNodeDir;
      if (prevConfigPath !== undefined) process.env.ANET_CONFIG_PATH = prevConfigPath;
    }
  });

  test("r29 #2: ignores double-backtick inline code, blockquote/list/unclosed fences, multiline inline code, and HTML comments", async () => {
    let uploads = 0;
    const text = [
      `双反引号 \`\` \`[双反](${workPdf})\` \`\``,
      `> \`\`\``,
      `> [引用围栏](${workPdf})`,
      `> \`\`\``,
      `- \`\`\`md`,
      `  [列表围栏](${workPdf})`,
      `  \`\`\``,
      `跨行 \`line1`,
      `[跨行代码](${workPdf})\``,
      `<!-- [注释里的](${workPdf}) -->`,
      `未闭合围栏：`,
      `> \`\`\``,
      `> [未闭合](${workPdf})`,
    ].join("\n");

    expect(scanReplyAttachmentRefs(text)).toEqual([]);
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async () => { uploads += 1; return null; },
    });
    expect(uploads).toBe(0);
    expect(res.text).toBe(text);

    // Unclosed backtick does NOT swallow a link after a blank line; single-line exact `/api/files/<id>` still works.
    const afterBlank = `\`unclosed\n\n[正常](${workPdf}) 与 \`/api/files/1625b2bc12345678\``;
    const refs = scanReplyAttachmentRefs(afterBlank);
    expect(refs.map((r) => r.kind)).toEqual(["local_path", "hub_file"]);
  });

  test("r29 #3: escapes \\, [, ] in Markdown link text so filenames like 报告[v2](终).pdf stay valid links", async () => {
    expect(escapeMarkdownLinkText("报告[v2](终).pdf")).toBe("报告\\[v2\\](终).pdf");
    expect(escapeMarkdownLinkText("a\\b[c]")).toBe("a\\\\b\\[c\\]");

    const res = await prepareBuiltinReplyAttachments("看 /api/files/1625b2bc12345678", {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      fetchMeta: async (id) => ({ type: "file", file_id: id, name: "报告[v2](终).pdf", mime: "application/pdf", size: 99 }),
    });
    expect(res.text).toBe("看 [报告\\[v2\\](终).pdf](/api/files/1625b2bc12345678)");
  });

  test("r29 #4: preserves leading ! for Markdown image syntax ![x](path) and ![x](/api/files/...)", async () => {
    let sawBuffer = false;
    const text = `![本地图](${workPng}) 与 ![](${workNoExtPng}) 与 ![远端图](/api/files/1625b2bc12345678)`;
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      fetchMeta: async (id) => ({ type: "file", file_id: id, name: "remote.png", mime: "image/png", size: 20 }),
      uploadBytes: async (file) => {
        if (Buffer.isBuffer(file.bytes)) sawBuffer = true;
        return { type: "file", file_id: `img_${file.name.replace(/\W/g, "")}12345`, name: file.name, mime: file.mime, size: file.size };
      },
    });

    expect(sawBuffer).toBe(true);
    expect(res.text).toBe(
      "![本地图](/api/files/img_shotpng12345) 与 ![capture_01.png](/api/files/img_capture_01png12345) 与 ![远端图](/api/files/1625b2bc12345678)",
    );
  });

  test("r29 #5: word rules only inspect path below matched root (cwd named token-service / password-manager allowed; dot-dirs/AppData/Keychains/nodeDir===cwd still blocked)", () => {
    const tokenServiceCwd = join(fakeHome, "token-service");
    const pwManagerCwd = join(fakeHome, "password-manager");
    mkdirSync(join(tokenServiceCwd, "secrets"), { recursive: true });
    mkdirSync(join(tokenServiceCwd, ".ssh"), { recursive: true });
    mkdirSync(pwManagerCwd, { recursive: true });

    const tsReport = join(tokenServiceCwd, "report.pdf");
    const tsNestedSecret = join(tokenServiceCwd, "secrets", "a.txt");
    const tsSsh = join(tokenServiceCwd, ".ssh", "id_rsa");
    const pmReport = join(pwManagerCwd, "guide.pdf");
    writeFileSync(tsReport, PDF_BYTES);
    writeFileSync(tsNestedSecret, "s");
    writeFileSync(tsSsh, "k");
    writeFileSync(pmReport, PDF_BYTES);

    const rootsTs = resolveBuiltinUploadRoots({ cwd: tokenServiceCwd, home: fakeHome, includeHome: true });
    const rootsPm = resolveBuiltinUploadRoots({ cwd: pwManagerCwd, home: fakeHome, includeHome: true });

    // Normal files inside token-service / password-manager succeed (cwd matched before home!)
    expect(readSafeLocalFile(tsReport, rootsTs, 1024 * 1024, { home: fakeHome })).toMatchObject({ ok: true, name: "report.pdf" });
    expect(readSafeLocalFile(pmReport, rootsPm, 1024 * 1024, { home: fakeHome })).toMatchObject({ ok: true, name: "guide.pdf" });

    // Sensitive segments BELOW cwd still blocked
    expect(readSafeLocalFile(tsNestedSecret, rootsTs, 1024 * 1024, { home: fakeHome })).toMatchObject({ ok: false, error: "sensitive_denied" });
    expect(readSafeLocalFile(tsSsh, rootsTs, 1024 * 1024, { home: fakeHome })).toMatchObject({ ok: false, error: "sensitive_denied" });

    // nodeDir === cwd rejects everything inside cwd
    expect(readSafeLocalFile(tsReport, rootsTs, 1024 * 1024, { home: fakeHome, nodeDir: tokenServiceCwd })).toMatchObject({ ok: false, error: "sensitive_denied" });
  });

  test("r29 #6: post-open viaProc (/proc/self/fd) re-runs deny list, nodeDir, and media-extension checks", () => {
    const roots = resolveBuiltinUploadRoots({ cwd: workDir, home: fakeHome, alias: "pigeon3", includeHome: true });

    // Simulate mid-flight directory swap to .ssh inside root
    const swapToSsh = readSafeLocalFile(workPdf, [workDir], 1024 * 1024, {
      home: fakeHome,
      _readFdPath: () => join(workDir, ".ssh", "id_rsa"),
    });
    expect(swapToSsh).toMatchObject({ ok: false, error: "sensitive_denied", message: "出于安全没有上传" });

    // Simulate mid-flight swap into nodeDir
    const swapToNodeDir = readSafeLocalFile(workPdf, [workDir, sandbox], 1024 * 1024, {
      home: fakeHome,
      nodeDir: customNodeDir,
      _readFdPath: () => join(customNodeDir, "config.json"),
    });
    expect(swapToNodeDir).toMatchObject({ ok: false, error: "sensitive_denied", message: "出于安全没有上传" });

    // Simulate mid-flight swap inside media-only root (~/.grok/sessions) to a non-media .json file
    const swapToNonMedia = readSafeLocalFile(grokSessionPdf, roots, 1024 * 1024, {
      home: fakeHome,
      _readFdPath: () => join(grokSessionsDir, "session.json"),
    });
    expect(swapToNonMedia).toMatchObject({ ok: false, error: "disallowed_ext", message: "文件类型不允许" });
  });
});

describe("#5916 r34 review fixes (fence depth/containers, inline vs HTML comment, O(N) perf + 256KB cap)", () => {
  test("r34 #1: closing fence requires exact quote depth and rejects list-prefixed lines", async () => {
    let uploads = 0;
    const cases = [
      `\`\`\`\n> \`\`\`\n[x](${workPdf})\n\`\`\``,
      `\`\`\`\n- \`\`\`\n[x](${workPdf})\n\`\`\``,
      `> \`\`\`\n> > \`\`\`\n> [x](${workPdf})\n> \`\`\``,
      `\`\`\`\n[未闭合无前缀](${workPdf})`,
    ];
    for (const text of cases) {
      expect(scanReplyAttachmentRefs(text)).toEqual([]);
      const res = await prepareBuiltinReplyAttachments(text, {
        hubUrl: "https://hub.example.test",
        authToken: "ntok_test",
        allowedRoots: [workDir],
        uploadBytes: async () => { uploads += 1; return null; },
      });
      expect(res.uploaded).toBe(0);
      expect(res.text).toBe(text);
    }
    expect(uploads).toBe(0);
  });

  test("r34 #2a: blockquote ending closes an unclosed quoted fence so following links upload", async () => {
    const text = `> \`\`\`\n> code\n\n[报告](${workPdf})`;
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "r34q000000000001", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(res.uploaded).toBe(1);
    expect(res.text).toBe("> ```\n> code\n\n[报告](/api/files/r34q000000000001)");
  });

  test("r34 #2b: under-indented non-blank line terminates a list-item fence so following links upload", async () => {
    const text = `- \`\`\`\n  code\n\nafter\n\n[报告](${workPdf})`;
    const res = await prepareBuiltinReplyAttachments(text, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "r34l000000000001", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(res.uploaded).toBe(1);
    expect(res.text).toBe("- ```\n  code\n\nafter\n\n[报告](/api/files/r34l000000000001)");
  });

  test("r34 #2c: inline code `<!--` does not open an HTML comment; unclosed <!-- stops at blank line", async () => {
    const tInline = `行内代码写了 \`<!--\` 不吞正文，见 [报告](${workPdf})`;
    const r1 = await prepareBuiltinReplyAttachments(tInline, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "r34c000000000001", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(r1.uploaded).toBe(1);
    expect(r1.text).toBe("行内代码写了 `<!--` 不吞正文，见 [报告](/api/files/r34c000000000001)");

    const tUnclosed = `<!-- 未闭合注释 [不传](${workPdf})\n\n下一段 [要传](${workPdf})`;
    const r2 = await prepareBuiltinReplyAttachments(tUnclosed, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "r34c000000000002", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(r2.uploaded).toBe(1);
    expect(r2.text).toBe(`<!-- 未闭合注释 [不传](${workPdf})\n\n下一段 [要传](/api/files/r34c000000000002)`);
  });

  const measureLinear = (makeInput: (size: number) => string, baseSize: number) => {
    // Warm up JIT once before measuring.
    scanReplyAttachmentRefs(makeInput(Math.min(baseSize, 1024)));
    const s1 = makeInput(baseSize);
    const s2 = makeInput(baseSize * 2);
    const reps = 5;
    let t1 = Infinity;
    let t2 = Infinity;
    for (let i = 0; i < reps; i++) {
      const a0 = performance.now();
      scanReplyAttachmentRefs(s1);
      t1 = Math.min(t1, performance.now() - a0);
      const b0 = performance.now();
      scanReplyAttachmentRefs(s2);
      t2 = Math.min(t2, performance.now() - b0);
    }
    return { t1, t2 };
  };

  test("r34 #3a: 64KB repeated `a` inline code scans linearly (<1s, doubling <=3x)", () => {
    const { t1, t2 } = measureLinear((n) => "`a` ".repeat(n), 8_000); // 32KB vs 64KB
    expect(t2).toBeLessThan(1_000);
    // Floor denominator at 1ms so sub-millisecond jitter never flakes a ratio check.
    expect(t2 / Math.max(t1, 1)).toBeLessThanOrEqual(3);
  });

  test("r34 #3b: 60KB repeated `> ` blockquote prefix scans linearly (<1s, doubling <=3x)", () => {
    const { t1, t2 } = measureLinear((n) => "> ".repeat(n) + "x", 15_000); // 30KB vs 60KB
    expect(t2).toBeLessThan(1_000);
    expect(t2 / Math.max(t1, 1)).toBeLessThanOrEqual(3);
  });

  test("r34 #3c: 64KB repeated ``` fence lines scan linearly (<1s, doubling <=3x)", () => {
    const { t1, t2 } = measureLinear((n) => "```\n".repeat(n), 8_000); // 32KB vs 64KB
    expect(t2).toBeLessThan(1_000);
    expect(t2 / Math.max(t1, 1)).toBeLessThanOrEqual(3);
  });

  test("r34 #3d + bonus: >256KB text skips scan & logs without body; escaped links and <pre> ignored", async () => {
    const skippedLogs: Array<{ reason: string; bytes: number; limitBytes: number }> = [];
    let uploads = 0;
    const hugeText = `${"x".repeat(REPLY_ATTACHMENTS_MAX_TEXT_BYTES + 16)} [大文](${workPdf})`;
    const rHuge = await prepareBuiltinReplyAttachments(hugeText, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      onSkip: (info) => skippedLogs.push(info),
      uploadBytes: async () => { uploads += 1; return null; },
    });
    expect(uploads).toBe(0);
    expect(rHuge.skippedTooLarge).toBe(true);
    expect(rHuge.attachments).toEqual([]);
    expect(rHuge.text).toBe(hugeText);
    expect(skippedLogs).toEqual([{
      reason: "text_too_large",
      bytes: Buffer.byteLength(hugeText, "utf8"),
      limitBytes: REPLY_ATTACHMENTS_MAX_TEXT_BYTES,
    }]);

    // Escaped link `\[x](path)` and `<pre>[x](path)</pre>` ignored; double-backslash `\\[x](path)` still uploads.
    const tBonus = `转义 \\[不传](${workPdf}) 与 <pre>[不传2](${workPdf})</pre> 与 \\\\[要传](${workPdf})`;
    const rBonus = await prepareBuiltinReplyAttachments(tBonus, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "r34b000000000001", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(rBonus.uploaded).toBe(1);
    expect(rBonus.text).toBe(`转义 \\[不传](${workPdf}) 与 <pre>[不传2](${workPdf})</pre> 与 \\\\[要传](/api/files/r34b000000000001)`);
  });
});

describe("#5916 r37 review fixes (multi-paragraph HTML comment, list-tab fence, closing-fence indent)", () => {
  test("r37 #1a: closed multi-paragraph HTML comment excludes links across blank lines; unclosed stops at blank line", async () => {
    const tClosed = `<!--\n\n[不传1](${workPdf})\n\n\`code\`\n\n[不传2](${workPdf})\n\n-->\n\n[要传](${workPdf})`;
    const rClosed = await prepareBuiltinReplyAttachments(tClosed, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "r37c000000000001", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(rClosed.uploaded).toBe(1);
    expect(rClosed.text).toBe(`<!--\n\n[不传1](${workPdf})\n\n\`code\`\n\n[不传2](${workPdf})\n\n-->\n\n[要传](/api/files/r37c000000000001)`);

    // Unclosed `<!--` with no later `-->` still stops at the paragraph's blank line.
    const tUnclosed = `<!--\n[不传](${workPdf})\n\n[要传](${workPdf})`;
    const rUnclosed = await prepareBuiltinReplyAttachments(tUnclosed, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "r37c000000000002", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(rUnclosed.uploaded).toBe(1);
    expect(rUnclosed.text).toBe(`<!--\n[不传](${workPdf})\n\n[要传](/api/files/r37c000000000002)`);
  });

  test("r37 #1b: repeated unclosed <!--\\n\\n (120KB vs 240KB) scans linearly (<1s, doubling <=3x)", () => {
    const unit = "<!--\n\n";
    // Warm up JIT once before measuring.
    scanReplyAttachmentRefs(unit.repeat(1_000));
    const s1 = unit.repeat(20_000); // 120KB
    const s2 = unit.repeat(40_000); // 240KB
    const reps = 5;
    let t1 = Infinity;
    let t2 = Infinity;
    for (let i = 0; i < reps; i++) {
      const a0 = performance.now();
      scanReplyAttachmentRefs(s1);
      t1 = Math.min(t1, performance.now() - a0);
      const b0 = performance.now();
      scanReplyAttachmentRefs(s2);
      t2 = Math.min(t2, performance.now() - b0);
    }
    expect(t2).toBeLessThan(1_000);
    expect(t2 / Math.max(t1, 1)).toBeLessThanOrEqual(3);
  });

  test("r37 #2: list-item fence opened after tab (-\\t```) uses 4-column tab stops", async () => {
    let uploads = 0;
    const excludedCases = [
      `-\t\`\`\`\n\t[不传](${workPdf})\n\t\`\`\``,
      `-\t\`\`\`\n    [不传](${workPdf})\n    \`\`\``,
      `1.\t\`\`\`\n    [不传](${workPdf})\n    \`\`\``,
    ];
    for (const text of excludedCases) {
      expect(scanReplyAttachmentRefs(text)).toEqual([]);
      const res = await prepareBuiltinReplyAttachments(text, {
        hubUrl: "https://hub.example.test",
        authToken: "ntok_test",
        allowedRoots: [workDir],
        uploadBytes: async () => { uploads += 1; return null; },
      });
      expect(res.uploaded).toBe(0);
      expect(res.text).toBe(text);
    }
    expect(uploads).toBe(0);

    // After closing fence (or under-indented line), following links still upload.
    const tAfter = `-\t\`\`\`\n\t[不传](${workPdf})\n\t\`\`\`\n\n[要传](${workPdf})`;
    const rAfter = await prepareBuiltinReplyAttachments(tAfter, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "r37t000000000001", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(rAfter.uploaded).toBe(1);
    expect(rAfter.text).toBe(`-\t\`\`\`\n\t[不传](${workPdf})\n\t\`\`\`\n\n[要传](/api/files/r37t000000000001)`);
  });

  test("r37 #3: closing fence indented >3 spaces beyond container content column cannot close fence", async () => {
    let uploads = 0;
    const notClosedCases = [
      `\`\`\`\n    \`\`\`\n[不传](${workPdf})\n\`\`\``,
      `\`\`\`\n\t\`\`\`\n[不传](${workPdf})\n\`\`\``,
      `> \`\`\`\n>     \`\`\`\n> [不传](${workPdf})\n> \`\`\``,
      `- \`\`\`\n      \`\`\`\n  [不传](${workPdf})\n  \`\`\``,
      `-\t\`\`\`\n        \`\`\`\n    [不传](${workPdf})\n    \`\`\``,
    ];
    for (const text of notClosedCases) {
      expect(scanReplyAttachmentRefs(text)).toEqual([]);
      const res = await prepareBuiltinReplyAttachments(text, {
        hubUrl: "https://hub.example.test",
        authToken: "ntok_test",
        allowedRoots: [workDir],
        uploadBytes: async () => { uploads += 1; return null; },
      });
      expect(res.uploaded).toBe(0);
      expect(res.text).toBe(text);
    }
    expect(uploads).toBe(0);

    // A closing fence indented <=3 spaces beyond container content column DOES close it.
    const tClosed3 = `\`\`\`\n   \`\`\`\n[要传](${workPdf})`;
    const rClosed3 = await prepareBuiltinReplyAttachments(tClosed3, {
      hubUrl: "https://hub.example.test",
      authToken: "ntok_test",
      allowedRoots: [workDir],
      uploadBytes: async (f) => ({ type: "file", file_id: "r37i000000000001", name: f.name, mime: f.mime, size: f.size }),
    });
    expect(rClosed3.uploaded).toBe(1);
    expect(rClosed3.text).toBe("```\n   ```\n[要传](/api/files/r37i000000000001)");
  });
});
