import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import secretFixtures from "./node-files-secret-fixtures.json";
import {
  computeOutboundLocalRelPath,
  detectLocalImageMagicMime,
  isInboundLocalAttachmentRelPath,
  isPathSecretAgainstRoots,
  isSecretLocalAttachment,
  isTrustedInboundLocalOwnerMessage,
  LOCAL_ATTACHMENT_MAX_BYTES,
  LOCAL_ATTACHMENTS_MAX_COUNT,
  LOCAL_ATTACHMENTS_SUBDIR,
  LOCAL_VISION_FRAME_MAX_BYTES,
  mergeInboundAttachmentDescriptors,
  normalizeLocalRelPath,
  resolveInboundLocalAttachment,
  resolveLocalFileMode,
  resolveLocalIpcVisionFrame,
  sanitizeInboundLocalAttachments,
  toPosixRelPath,
  createHubSenderIsNodeOwnerProber,
  healthBodySupportsSenderIsNodeOwner,
  HUB_CAPABILITY_TASK_SENDER_IS_NODE_OWNER,
} from "./local-attachment-path";
import {
  hasOwnReplyIndexLocalRelPath,
  LOCAL_REPLY_INDEX_FILENAME,
  LOCAL_REPLY_INDEX_MAX_BYTES,
  LOCAL_REPLY_INDEX_MAX_TASKS,
  recordLocalReplyAttachmentsIndex,
} from "./local-reply-index";
import { resolveAttachmentToLocalPath } from "./fetch-attachment";
import {
  attachmentDescriptorsForRuntime,
  extraLocalFileAttachmentsForRuntime,
} from "./readable-attachment-prompt";
import { attachLocalFileLinks, sanitizeUploadErrorReason } from "./reply-file-links";
import { uploadControlledLocalFile } from "../controlled-upload";
import { createLocalStreamBus, sanitizeLocalIpcAttachments } from "./local-ipc-bus";
import { startLocalIpcServer } from "./local-ipc-server";

let workRoot = "";

beforeEach(() => {
  workRoot = mkdtempSync(join(tmpdir(), "anet-6012-"));
});

afterEach(() => {
  if (workRoot) {
    try { rmSync(workRoot, { recursive: true, force: true }); } catch { /* ok */ }
    workRoot = "";
  }
});

describe("#6012 local-attachment-path normalization & denylist", () => {
  test("normalizes POSIX relative paths and converts Windows separators on outbound helper", () => {
    expect(toPosixRelPath("reports\\2026\\README.md")).toBe("reports/2026/README.md");
    expect(normalizeLocalRelPath(".anet/local-attachments/20261208/abc_photo.png"))
      .toBe(".anet/local-attachments/20261208/abc_photo.png");
    expect(isInboundLocalAttachmentRelPath(".anet/local-attachments/20261208/abc_photo.png")).toBe(true);
    expect(isInboundLocalAttachmentRelPath(".anet/local-attachments")).toBe(false);
    expect(isInboundLocalAttachmentRelPath("reports/photo.png")).toBe(false);
  });

  test("rejects absolute, drive-prefixed, traversal, backslash, tilde, and ASCII control chars", () => {
    for (const bad of [
      "",
      "/etc/passwd",
      "~/secret.txt",
      "C:/Users/admin/a.png",
      "F:\\anet_tmwork\\.anet\\local-attachments\\a.png",
      ".anet/local-attachments/../../.env",
      ".anet/local-attachments/20261208\\a.png",
      ".anet/local-attachments/a\0b.png",
      ".anet/local-attachments/a\nb.png",
      ".anet/local-attachments/a\rb.png",
      ".anet/local-attachments/a\tb.png",
      ".anet/local-attachments/a\x7fb.png",
      "../outside.png",
    ]) {
      expect(normalizeLocalRelPath(bad)).toBeNull();
    }
  });

  test("credential denylist 1:1 aligns with shared node-files-secret-fixtures.json (no false positives on normal source files)", () => {
    for (const c of secretFixtures as Array<{ name: string; root_abs: string; rel_posix: string; secret: "secret" | null }>) {
      expect(isSecretLocalAttachment(c.rel_posix, c.root_abs)).toBe(c.secret === "secret");
    }
    // 36-char hyphenated UUID and short hex staging prefixes under .anet/local-attachments/
    for (const secretPath of [
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_.env",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_secrets.env",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_secrets.yaml",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_token.json",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_.pgpass",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_passwd",
      ".anet/local-attachments/20261208/abc12345_config.json",
      ".anet/local-attachments/20261208/abc12345_server.key",
      ".anet/local-attachments/20261208/abc12345_release.jks",
    ]) {
      expect(isSecretLocalAttachment(secretPath)).toBe(true);
    }
    for (const allowedPath of [
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_TokenService.ts",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_password-reset.tsx",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_tokenizer.json",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_.env.example",
      ".anet/local-attachments/20261208/abc12345_photo.png",
    ]) {
      expect(isSecretLocalAttachment(allowedPath)).toBe(false);
    }
    // Display-name defense still catches explicit secrets without false-positiving normal code files.
    expect(isSecretLocalAttachment(".anet/local-attachments/20261208/abc12345_blob.dat", "", "token.json")).toBe(true);
    expect(isSecretLocalAttachment(".anet/local-attachments/20261208/abc12345_blob.dat", "", "secrets.yaml")).toBe(true);
    expect(isSecretLocalAttachment(".anet/local-attachments/20261208/abc12345_blob.dat", "", "passwd")).toBe(true);
    expect(isSecretLocalAttachment(".anet/local-attachments/20261208/abc12345_blob.dat", "", "TokenService.ts")).toBe(false);
    expect(isSecretLocalAttachment(".anet/local-attachments/20261208/abc12345_blob.dat", "", "password-reset.tsx")).toBe(false);
    expect(isSecretLocalAttachment(".anet/local-attachments/20261208/abc12345_blob.dat", "", "tokenizer.json")).toBe(false);
    expect(isSecretLocalAttachment(".anet/local-attachments/20261208/abc12345_blob.dat", "", ".env.example")).toBe(false);
  });

  test("normal code/doc/template files pass both inbound sanitization and outbound local transfer while explicit secrets and editor backups stay blocked", () => {
    const projectDir = join(workRoot, "proj-precision");
    mkdirSync(join(projectDir, "src"), { recursive: true });

    for (const name of [
      "TokenService.ts",
      "password-reset.tsx",
      "tokenizer.json",
      "secret-guide.md",
      "my-tokens-demo.ts",
      "credentials.test.ts",
      "secrets.test.ts",
      "private-key-helper.ts",
      ".env.example",
      ".env.sample",
      ".env.template",
      ".envrc.example",
      ".envrc.sample",
      ".envrc.template",
    ]) {
      const outPath = join(projectDir, "src", name);
      writeFileSync(outPath, `// ${name}\n`);
      expect(computeOutboundLocalRelPath(outPath, projectDir)).toMatchObject({ ok: true, relPath: `src/${name}` });

      const stagedRel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/550e8400-e29b-41d4-a716-446655440000_${name}`;
      const kept = sanitizeInboundLocalAttachments(
        [{ type: "file", name, local_rel_path: stagedRel, local_node_id: "n_prec", size: 64, local_only: true }],
        "n_prec",
      );
      expect(kept).toHaveLength(1);
      expect(kept[0]!.local_rel_path).toBe(stagedRel);
    }

    for (const name of [
      ".env~",
      "#.env#",
      ".env.swp",
      ".env.swo",
      ".env.local~",
      ".envrc.local",
      "private_key.json",
      "token.backup",
      "passwords.txt",
      "api_keys.json",
      "api_token.json",
      "token.txt",
      "db_password.txt",
      "user_passwd.csv",
      "service-api-key.yaml",
      "apikey.toml",
      "secrets.yaml",
      "credentials.json",
      "app.secret",
      "token.json",
      "tokens.json",
      ".pgpass",
      "passwd",
      "id_ed25519",
      "key.jks",
    ]) {
      const outPath = join(projectDir, name);
      writeFileSync(outPath, "sensitive\n");
      expect(computeOutboundLocalRelPath(outPath, projectDir)).toEqual({ ok: false, reason: "secret" });

      const stagedRel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/550e8400-e29b-41d4-a716-446655440000_${name}`;
      const kept = sanitizeInboundLocalAttachments(
        [{ type: "file", name, local_rel_path: stagedRel, local_node_id: "n_prec", size: 64, local_only: true }],
        "n_prec",
      );
      expect(kept).toEqual([]);
    }
  });

  test("Blocker #5 + #3: sanitizeInboundLocalAttachments enforces max 20 cap, mandatory node_id match, <=200MB, and valid rel path", () => {
    const manyValid = Array.from({ length: 25 }, (_, i) => ({
      type: "file",
      name: `img_${i}.png`,
      local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/abc_${i}.png`,
      local_node_id: "n_self",
      size: 1024,
      local_only: true,
    }));
    const capped = sanitizeInboundLocalAttachments(manyValid, "n_self");
    expect(capped).toHaveLength(LOCAL_ATTACHMENTS_MAX_COUNT);
    expect(capped[0]!.local_rel_path).toBe(`${LOCAL_ATTACHMENTS_SUBDIR}/20261208/abc_0.png`);

    // Filters out invalid entries BEFORE touching disk
    const mixed = [
      { local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/ok.png`, local_node_id: "n_self", size: 500 },
      // missing local_node_id → dropped
      { local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/no_node.png`, size: 500 },
      // wrong local_node_id → dropped
      { local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/other_node.png`, local_node_id: "n_other", size: 500 },
      // > 200 MiB → dropped
      { local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/too_big.bin`, local_node_id: "n_self", size: LOCAL_ATTACHMENT_MAX_BYTES + 1 },
      // outside .anet/local-attachments/ → dropped
      { local_rel_path: "reports/README.md", local_node_id: "n_self", size: 100 },
      // credential file → dropped
      { local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/abc12345_token.json`, local_node_id: "n_self", size: 100 },
      // control char → dropped
      { local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/a\nb.png`, local_node_id: "n_self", size: 100 },
    ];
    expect(sanitizeInboundLocalAttachments(mixed, "n_self")).toEqual([mixed[0]]);
    // Missing expectedNodeId → fail closed
    expect(sanitizeInboundLocalAttachments(mixed, "")).toEqual([]);
  });

  test("resolveLocalFileMode prioritizes task meta over env and defaults to dual", () => {
    expect(resolveLocalFileMode({ local_file_mode: "local_only" }, {})).toBe("local_only");
    expect(resolveLocalFileMode({ local_file_mode: "dual" }, { ANET_LOCAL_FILE_MODE: "local_only" })).toBe("dual");
    expect(resolveLocalFileMode(undefined, { ANET_LOCAL_FILE_MODE: "local_only" })).toBe("local_only");
    expect(resolveLocalFileMode(undefined, {})).toBe("dual");
  });
});

describe("#6012 inbound controlled local attachment direct-read", () => {
  test("reads .anet/local-attachments/ directly from disk with zero Hub fetch (with and without file_id)", async () => {
    const projectDir = join(workRoot, "proj");
    const stagedDir = join(projectDir, ".anet", "local-attachments", "20261208");
    mkdirSync(stagedDir, { recursive: true });
    const rel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/a1b2c3d4_photo.png`;
    const filePath = join(projectDir, ".anet", "local-attachments", "20261208", "a1b2c3d4_photo.png");
    const bytes = Buffer.from("PNG-LOCAL-DIRECT-BYTES");
    writeFileSync(filePath, bytes);

    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCalls++;
      return new Response("hub-should-not-be-called", { status: 200 });
    };

    // Case A: local_only without file_id
    const rLocalOnly = await resolveAttachmentToLocalPath(
      { type: "file", name: "photo.png", mime: "image/png", local_rel_path: rel, local_only: true, local_node_id: "n_local1" },
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "cache"), projectDir, nodeId: "n_local1", trustedLocalAttachmentSender: true, fetch: fakeFetch },
    );
    expect(rLocalOnly.ok).toBe(true);
    if (rLocalOnly.ok) {
      expect(rLocalOnly.localPath).toBe(realpathSync(filePath));
      expect(rLocalOnly.bytes).toBe(bytes.length);
      expect(rLocalOnly.source).toBe("local");
    }
    expect(fetchCalls).toBe(0);

    // Case B: both file_id and local_rel_path → prefers local disk (zero Hub fetch)
    const rPreferLocal = await resolveAttachmentToLocalPath(
      { type: "file", file_id: "hubfile12345678", name: "photo.png", mime: "image/png", local_rel_path: rel, local_node_id: "n_local1" },
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "cache"), projectDir, nodeId: "n_local1", trustedLocalAttachmentSender: true, fetch: fakeFetch },
    );
    expect(rPreferLocal.ok).toBe(true);
    if (rPreferLocal.ok) {
      expect(rPreferLocal.localPath).toBe(realpathSync(filePath));
      expect(rPreferLocal.source).toBe("local");
    }
    expect(fetchCalls).toBe(0);
  });

  test("supports >12 MiB local-only inbound file up to maxBytes and rejects files exceeding maxBytes", async () => {
    const projectDir = join(workRoot, "proj-big");
    const stagedDir = join(projectDir, ".anet", "local-attachments", "20261208");
    mkdirSync(stagedDir, { recursive: true });
    const rel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/big_13mb.pdf`;
    const bigSize = 13 * 1024 * 1024;
    writeFileSync(join(stagedDir, "big_13mb.pdf"), Buffer.alloc(bigSize, 0x41));

    let fetchCalls = 0;
    const fakeFetch = (async () => { fetchCalls++; return new Response("", { status: 500 }); }) as any;

    // Default inbound local cap (200 MiB) allows 13 MiB local-only file with zero Hub download
    const r = await resolveAttachmentToLocalPath(
      { type: "file", name: "big.pdf", mime: "application/pdf", size: bigSize, local_rel_path: rel, local_only: true, local_node_id: "n_big" },
      {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "cache"),
        projectDir,
        nodeId: "n_big",
        trustedLocalAttachmentSender: true,
        fetch: fakeFetch,
      },
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.bytes).toBe(bigSize);
      expect(r.source).toBe("local");
    }
    expect(fetchCalls).toBe(0);

    // Explicit maxBytes cap is strictly enforced on inbound local disk read (prevents OOM)
    const rOver = await resolveAttachmentToLocalPath(
      { type: "file", name: "big.pdf", mime: "application/pdf", size: bigSize, local_rel_path: rel, local_only: true, local_node_id: "n_big" },
      {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "cache"),
        projectDir,
        nodeId: "n_big",
        trustedLocalAttachmentSender: true,
        maxBytes: 4 * 1024 * 1024,
        fetch: fakeFetch,
      },
    );
    expect(rOver.ok).toBe(false);
    if (!rOver.ok) expect(rOver.code).toBe("size_exceeded");
    expect(fetchCalls).toBe(0);
  });

  test("Blocker #9: missing local_node_id or missing expectedNodeId fails closed without reading disk or calling Hub", async () => {
    const projectDir = join(workRoot, "proj-node-bind");
    const stagedDir = join(projectDir, ".anet", "local-attachments", "20261208");
    mkdirSync(stagedDir, { recursive: true });
    const rel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/bound.png`;
    writeFileSync(join(stagedDir, "bound.png"), Buffer.from("PNG"));

    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => { fetchCalls++; return new Response("nope", { status: 200 }); };

    // Missing local_node_id on attachment
    const rNoClaim = await resolveAttachmentToLocalPath(
      { type: "file", name: "bound.png", mime: "image/png", local_rel_path: rel, local_only: true },
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "c1"), projectDir, nodeId: "n_self", fetch: fakeFetch },
    );
    expect(rNoClaim.ok).toBe(false);
    if (!rNoClaim.ok) expect(rNoClaim.code).toBe("untrusted_local_path");

    // Missing current nodeId in deps
    const rNoSelf = await resolveAttachmentToLocalPath(
      { type: "file", name: "bound.png", mime: "image/png", local_rel_path: rel, local_only: true, local_node_id: "n_self" },
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "c2"), projectDir, fetch: fakeFetch },
    );
    expect(rNoSelf.ok).toBe(false);
    if (!rNoSelf.ok) expect(rNoSelf.code).toBe("untrusted_local_path");
    expect(fetchCalls).toBe(0);
  });

  test("Blocker #7: rejects hardlink bypass (nlink > 1) on both inbound and outbound local attachments", async () => {
    const projectDir = join(workRoot, "proj-hardlink");
    const stagedDir = join(projectDir, ".anet", "local-attachments", "20261208");
    mkdirSync(stagedDir, { recursive: true });
    const envSecret = join(projectDir, ".env");
    writeFileSync(envSecret, "TOP_SECRET=12345");
    const hardlinkInbound = join(stagedDir, "abc12345_photo.png");
    linkSync(envSecret, hardlinkInbound);

    // Inbound hardlink rejected
    const rIn = await resolveAttachmentToLocalPath(
      {
        type: "file",
        name: "photo.png",
        mime: "image/png",
        local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/abc12345_photo.png`,
        local_only: true,
        local_node_id: "n_hl",
      },
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "c_hl"), projectDir, nodeId: "n_hl", trustedLocalAttachmentSender: true },
    );
    expect(rIn.ok).toBe(false);
    if (!rIn.ok) {
      expect(rIn.code).toBe("untrusted_local_path");
      expect(rIn.error).toContain("hardlink");
      expect(rIn.error).not.toContain(projectDir);
    }

    // Outbound hardlink rejected in computeOutboundLocalRelPath, reply-file-links, and controlled-upload
    const hardlinkOutbound = join(projectDir, "innocent.txt");
    linkSync(envSecret, hardlinkOutbound);
    expect(computeOutboundLocalRelPath(hardlinkOutbound, projectDir)).toEqual({ ok: false, reason: "hardlink" });

    let uploadCalls = 0;
    const rOut = await attachLocalFileLinks(`[报告](${hardlinkOutbound})`, {
      roots: [projectDir],
      projectDir,
      nodeId: "n_hl",
      upload: async () => { uploadCalls++; return { file_id: "bad", name: "innocent.txt", mime: "text/plain", size: 10 }; },
    });
    expect(uploadCalls).toBe(0);
    expect(rOut.attachments).toEqual([]);
    expect(rOut.failed).toBe(1);
    expect(rOut.text).not.toContain(projectDir);

    const rCtrl = await uploadControlledLocalFile(hardlinkOutbound, {
      hubUrl: "http://hub.test",
      authToken: "ntok_1",
      projectDir,
      nodeId: "n_hl",
      allowedRoots: [projectDir],
    });
    expect(rCtrl.ok).toBe(false);
    if (!rCtrl.ok) expect(rCtrl.error).toBe("path_untrusted");
  });

  test("falls back to Hub file_id when local file is missing or belongs to another node_id", async () => {
    const projectDir = join(workRoot, "proj-fallback");
    const stagedDir = join(projectDir, ".anet", "local-attachments", "20261208");
    mkdirSync(stagedDir, { recursive: true });
    const existingRel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/other_node.png`;
    writeFileSync(join(stagedDir, "other_node.png"), Buffer.from("local-from-node-a"));

    const hubBytes = Buffer.from("hub-fallback-bytes");
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async (url: any) => {
      if (String(url).endsWith("/direct")) return new Response("not found", { status: 404 });
      fetchCalls++;
      return new Response(hubBytes, { status: 200, headers: { "Content-Length": String(hubBytes.length) } });
    };

    // Missing locally → fallback to Hub (with valid matching local_node_id)
    const rMissing = await resolveAttachmentToLocalPath(
      { type: "file", file_id: "fallbackid1234", name: "missing.png", mime: "image/png", local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/absent.png`, local_node_id: "n_b" },
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "cache1"), projectDir, nodeId: "n_b", trustedLocalAttachmentSender: true, fetch: fakeFetch },
    );
    expect(rMissing.ok).toBe(true);
    if (rMissing.ok) expect(rMissing.source).toBe("hub");
    expect(fetchCalls).toBe(1);

    // local_node_id mismatch with file_id → fallback to Hub
    const rMismatch = await resolveAttachmentToLocalPath(
      { type: "file", file_id: "fallbackid5678", name: "other.png", mime: "image/png", local_rel_path: existingRel, local_node_id: "n_a" },
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "cache2"), projectDir, nodeId: "n_b", fetch: fakeFetch },
    );
    expect(rMismatch.ok).toBe(true);
    if (rMismatch.ok) expect(rMismatch.source).toBe("hub");
    expect(fetchCalls).toBe(2);

    // local_node_id mismatch WITHOUT file_id → fails closed
    const rMismatchNoHub = await resolveAttachmentToLocalPath(
      { type: "file", name: "other.png", mime: "image/png", local_rel_path: existingRel, local_only: true, local_node_id: "n_a" },
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "cache3"), projectDir, nodeId: "n_b", fetch: fakeFetch },
    );
    expect(rMismatchNoHub.ok).toBe(false);
    if (!rMismatchNoHub.ok) expect(rMismatchNoHub.code).toBe("untrusted_local_path");
  });

  test("hard-rejects traversal, outside subdir, symlink escape, and secrets without leaking host path", async () => {
    const projectDir = join(workRoot, "proj-sec");
    const outsideDir = join(workRoot, "outside-secret-host-path");
    const stagedDir = join(projectDir, ".anet", "local-attachments", "20261208");
    mkdirSync(stagedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "loot.txt"), "secret");
    writeFileSync(join(projectDir, "README.md"), "normal project file");
    writeFileSync(join(stagedDir, "550e8400-e29b-41d4-a716-446655440000_.env"), "KEY=1");
    symlinkSync(join(outsideDir, "loot.txt"), join(stagedDir, "sym_leaf.txt"));
    symlinkSync(outsideDir, join(projectDir, ".anet", "local-attachments", "sym_dir"));

    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => { fetchCalls++; return new Response("nope", { status: 200 }); };

    const attacks = [
      // Outside .anet/local-attachments/
      { local_rel_path: "README.md", file_id: "validfileid1234" },
      // Path traversal
      { local_rel_path: ".anet/local-attachments/../../outside-secret-host-path/loot.txt", file_id: "validfileid1234" },
      // Absolute & Windows drive
      { local_rel_path: "/etc/passwd", file_id: "validfileid1234" },
      { local_rel_path: "C:/Windows/win.ini", file_id: "validfileid1234" },
      // Leaf symlink escape
      { local_rel_path: ".anet/local-attachments/20261208/sym_leaf.txt", file_id: "validfileid1234" },
      // Intermediate dir symlink escape
      { local_rel_path: ".anet/local-attachments/sym_dir/loot.txt", file_id: "validfileid1234" },
      // Staged credential file
      { local_rel_path: ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_.env", file_id: "validfileid1234" },
    ];

    for (const att of attacks) {
      const r = await resolveAttachmentToLocalPath(
        { ...att, local_node_id: "n_sec" },
        {
          hubUrl: "http://hub.test",
          authToken: "ntok_1",
          cacheDir: join(workRoot, "cache"),
          projectDir,
          nodeId: "n_sec",
          trustedLocalAttachmentSender: true,
          fetch: fakeFetch,
        },
      );
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe("untrusted_local_path");
        // Must not leak host directory path in error string
        expect(r.error).not.toContain(workRoot);
        expect(r.error).not.toContain(projectDir);
      }
    }
    // Security rejections must NEVER silently fall through to Hub fetch
    expect(fetchCalls).toBe(0);
  });

  test("readable-attachment-prompt routes local_rel_path for both path-prompt and multimodal runtimes", () => {
    const localImg = { type: "file", name: "shot.png", mime: "image/png", local_rel_path: ".anet/local-attachments/20261208/a_shot.png", local_only: true };
    const localPdf = { type: "file", name: "big.pdf", mime: "application/pdf", local_rel_path: ".anet/local-attachments/20261208/b_big.pdf", local_only: true };
    const localZip = { type: "file", name: "bundle.zip", mime: "application/zip", local_rel_path: ".anet/local-attachments/20261208/c_bundle.zip", local_only: true };
    const badPath = { type: "file", name: "etc.txt", mime: "text/plain", local_rel_path: "../../etc/passwd", local_only: true };

    const all = [localImg, localPdf, localZip, badPath];
    // Path-prompt runtimes receive all valid local-attachments (even without file_id)
    expect(attachmentDescriptorsForRuntime("codex-app-server", all)).toEqual([localImg, localPdf, localZip]);
    expect(attachmentDescriptorsForRuntime("opencode", all)).toEqual([localImg, localPdf, localZip]);
    expect(extraLocalFileAttachmentsForRuntime("codex-app-server", all)).toEqual([]);

    // Multimodal runtimes get local images in images[] and non-image local files in extraLocalFileAttachments
    expect(attachmentDescriptorsForRuntime("claude", all)).toEqual([localImg]);
    expect(extraLocalFileAttachmentsForRuntime("claude", all)).toEqual([localPdf, localZip]);
    expect(attachmentDescriptorsForRuntime("codex", all)).toEqual([localImg]);
    expect(extraLocalFileAttachmentsForRuntime("codex", all)).toEqual([localPdf, localZip]);

    // Text-only ACP runtimes (antigravity/grok) get both local images and files in extraLocalFileAttachments
    expect(extraLocalFileAttachmentsForRuntime("antigravity", all)).toEqual([localImg, localPdf, localZip]);
  });
});

describe("#6012 outbound reply-file-links & controlled-upload", () => {
  test("<=12MB dual mode uploads to Hub AND attaches normalized POSIX local_rel_path + local_node_id", async () => {
    const projectDir = join(workRoot, "proj-out");
    mkdirSync(join(projectDir, "reports"), { recursive: true });
    const file = join(projectDir, "reports", "README.md");
    writeFileSync(file, "# Hello report");

    let uploadCalls = 0;
    const res = await attachLocalFileLinks(`请看 [报告](${file})`, {
      roots: [projectDir],
      projectDir,
      nodeId: "n_pigeon2",
      upload: async (f) => {
        uploadCalls++;
        return { file_id: "hubfile_dual_0001", name: f.name, mime: f.mime, size: f.size };
      },
    });
    expect(uploadCalls).toBe(1);
    expect(res.uploaded).toBe(1);
    expect(res.localOnly).toBe(0);
    expect(res.failed).toBe(0);
    expect(res.text).toContain("[报告](/api/files/hubfile_dual_0001)");
    expect(res.attachments).toEqual([
      {
        type: "file",
        file_id: "hubfile_dual_0001",
        name: "README.md",
        mime: "text/markdown",
        size: 14,
        local_rel_path: "reports/README.md",
        local_node_id: "n_pigeon2",
      },
    ]);
  });

  test(">12MB file inside projectDir delivers as local_only without Hub upload or inline error", async () => {
    const projectDir = join(workRoot, "proj-big-out");
    mkdirSync(join(projectDir, "videos"), { recursive: true });
    const bigFile = join(projectDir, "videos", "demo.mp4");
    writeFileSync(bigFile, Buffer.alloc(1024, 0x55));

    let uploadCalls = 0;
    const res = await attachLocalFileLinks(`录屏在这：[演示视频](${bigFile})`, {
      roots: [projectDir],
      projectDir,
      nodeId: "n_pigeon2",
      maxBytes: 256, // simulate >12 MiB cap
      upload: async () => {
        uploadCalls++;
        return { file_id: "should_not_happen", name: "demo.mp4", mime: "video/mp4", size: 1024 };
      },
    });
    expect(uploadCalls).toBe(0);
    expect(res.uploaded).toBe(0);
    expect(res.localOnly).toBe(1);
    expect(res.failed).toBe(0);
    expect(res.text).not.toContain("文件未上传");
    expect(res.text).not.toContain(projectDir);
    expect(res.text).toContain("videos/demo.mp4");
    expect(res.attachments).toEqual([
      {
        type: "file",
        name: "demo.mp4",
        mime: "video/mp4",
        size: 1024,
        local_rel_path: "videos/demo.mp4",
        local_only: true,
        local_node_id: "n_pigeon2",
      },
    ]);
  });

  test("localFileMode=local_only skips Hub upload even for <=12MB files inside projectDir", async () => {
    const projectDir = join(workRoot, "proj-local-only");
    mkdirSync(join(projectDir, "docs"), { recursive: true });
    const smallFile = join(projectDir, "docs", "note.txt");
    writeFileSync(smallFile, "small local note");

    let uploadCalls = 0;
    const res = await attachLocalFileLinks(`见 [笔记](${smallFile})`, {
      roots: [projectDir],
      projectDir,
      nodeId: "n_pigeon2",
      localFileMode: "local_only",
      upload: async () => {
        uploadCalls++;
        return { file_id: "unexpected", name: "note.txt", mime: "text/plain", size: 16 };
      },
    });
    expect(uploadCalls).toBe(0);
    expect(res.localOnly).toBe(1);
    expect(res.failed).toBe(0);
    expect(res.attachments).toEqual([
      {
        type: "file",
        name: "note.txt",
        mime: "text/plain",
        size: 16,
        local_rel_path: "docs/note.txt",
        local_only: true,
        local_node_id: "n_pigeon2",
      },
    ]);
  });

  test("refuses credential files and symlink escapes on outbound reply links and controlled upload", async () => {
    const projectDir = join(workRoot, "proj-deny");
    const outsideDir = join(workRoot, "outside");
    mkdirSync(join(projectDir, ".anet", "nodes", "pigeon"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const envFile = join(projectDir, ".env");
    const pemFile = join(projectDir, "server.pem");
    const cfgFile = join(projectDir, ".anet", "nodes", "pigeon", "config.json");
    const extFile = join(outsideDir, "ext.txt");
    const symInside = join(projectDir, "link_ext.txt");
    writeFileSync(envFile, "SECRET=1");
    writeFileSync(pemFile, "PRIVATE KEY");
    writeFileSync(cfgFile, "{\"token\":\"ntok_secret\"}");
    writeFileSync(extFile, "external");
    symlinkSync(extFile, symInside);

    let uploadCalls = 0;
    const res = await attachLocalFileLinks(
      `[a](${envFile}) [b](${pemFile}) [c](${cfgFile}) [d](${symInside})`,
      {
        roots: [projectDir],
        projectDir,
        nodeId: "n_pigeon2",
        upload: async () => { uploadCalls++; return { file_id: "x", name: "x", mime: "text/plain", size: 1 }; },
      },
    );
    expect(uploadCalls).toBe(0);
    expect(res.attachments).toEqual([]);
    expect(res.failed).toBe(4);
    // Blocker #6 — Rejected reply links NEVER leak host absolute paths
    expect(res.text).not.toContain(projectDir);
    expect(res.text).not.toContain(workRoot);
    expect(res.text).toContain("文件 .env");
    expect(computeOutboundLocalRelPath(envFile, projectDir)).toEqual({ ok: false, reason: "secret" });
    expect(computeOutboundLocalRelPath(cfgFile, projectDir)).toEqual({ ok: false, reason: "secret" });
    expect(computeOutboundLocalRelPath(symInside, projectDir)).toEqual({ ok: false, reason: "symlink" });

    // Blocker #8 — .grok/sessions is hard-blocked even when explicitly listed in allowedRoots,
    // while ~/.grok/images/<normal.png> stays allowed for generated images.
    const fakeHome = join(workRoot, "home-grok");
    const grokSessions = join(fakeHome, ".grok", "sessions");
    const grokImages = join(fakeHome, ".grok", "images");
    mkdirSync(grokSessions, { recursive: true });
    mkdirSync(grokImages, { recursive: true });
    const sessionFile = join(grokSessions, "session.json");
    const genImg = join(grokImages, "gen.png");
    writeFileSync(sessionFile, "{\"auth\":\"secret\"}");
    writeFileSync(genImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    expect(isPathSecretAgainstRoots(realpathSync(sessionFile), [grokSessions])).toBe(true);
    expect(isPathSecretAgainstRoots(realpathSync(genImg), [grokImages])).toBe(false);

    const grokSessionUpload = await uploadControlledLocalFile(sessionFile, {
      hubUrl: "http://hub.test",
      authToken: "ntok_1",
      allowedRoots: [grokSessions],
      nodeId: "n_pigeon2",
      fetch: (async () => { throw new Error("must not upload .grok/sessions"); }) as any,
    });
    expect(grokSessionUpload.ok).toBe(false);
    if (!grokSessionUpload.ok) expect(grokSessionUpload.error).toBe("path_untrusted");

    // Outbound >200 MiB hard cap rejected on both reply-file-links and controlled-upload (sparse file = 0 disk cost)
    const sparseOver = join(projectDir, "over200m.bin");
    writeFileSync(sparseOver, Buffer.from("x"));
    truncateSync(sparseOver, LOCAL_ATTACHMENT_MAX_BYTES + 1);
    const overReply = await attachLocalFileLinks(`[超大](${sparseOver})`, {
      roots: [projectDir],
      projectDir,
      nodeId: "n_pigeon2",
      upload: async () => { throw new Error("must not upload >200MiB"); },
    });
    expect(overReply.attachments).toEqual([]);
    expect(overReply.failed).toBe(1);
    expect(overReply.text).not.toContain(projectDir);

    const overCtrl = await uploadControlledLocalFile(sparseOver, {
      hubUrl: "http://hub.test",
      authToken: "ntok_1",
      projectDir,
      nodeId: "n_pigeon2",
      allowedRoots: [projectDir],
      localFileMode: "local_only",
    });
    expect(overCtrl.ok).toBe(false);
    if (!overCtrl.ok) expect(overCtrl.error).toBe("payload_too_large");

    // upload-file-mcp-stdio.ts must NOT blindly fall back to process.cwd()
    const stdioSrc = readFileSync(join(import.meta.dir, "..", "upload-file-mcp-stdio.ts"), "utf8");
    expect(stdioSrc).not.toContain("process.env.ANET_PROJECT_DIR || process.cwd()");

    // controlled-upload also blocks credential files and supports >maxBytes local_only inside projectDir
    const denied = await uploadControlledLocalFile(envFile, {
      hubUrl: "http://hub.test",
      authToken: "ntok_1",
      projectDir,
      nodeId: "n_pigeon2",
      allowedRoots: [projectDir],
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toBe("path_untrusted");

    const bigLocal = join(projectDir, "big.bin");
    writeFileSync(bigLocal, Buffer.alloc(512, 0x22));
    const bigOk = await uploadControlledLocalFile(bigLocal, {
      hubUrl: "http://hub.test",
      authToken: "ntok_1",
      projectDir,
      nodeId: "n_pigeon2",
      allowedRoots: [projectDir],
      maxBytes: 128,
      fetch: (async () => { throw new Error("network should not be called"); }) as any,
    });
    expect(bigOk.ok).toBe(true);
    if (bigOk.ok) {
      expect(bigOk.file_id).toBeUndefined();
      expect(bigOk.local_only).toBe(true);
      expect(bigOk.local_rel_path).toBe("big.bin");
      expect(bigOk.local_node_id).toBe("n_pigeon2");
      expect(bigOk.size).toBe(512);
    }
  });
});

describe("#6012 local-ipc-server task_completed attachment passthrough", () => {
  test("sanitizeLocalIpcAttachments preserves local_rel_path, local_only, local_node_id and strips raw path", () => {
    const out = sanitizeLocalIpcAttachments([
      {
        type: "file",
        file_id: "hubid12345678",
        name: "chart.png",
        mime: "image/png",
        size: 2048,
        local_rel_path: "reports/chart.png",
        local_node_id: "n_local2",
        path: "/home/user/host/path/chart.png",
      },
      {
        type: "file",
        name: "huge.mp4",
        mime: "video/mp4",
        size: 50 * 1024 * 1024,
        local_rel_path: "videos/huge.mp4",
        local_only: true,
        local_node_id: "n_local2",
      },
    ]);
    expect(out).toEqual([
      {
        type: "file",
        file_id: "hubid12345678",
        name: "chart.png",
        mime: "image/png",
        size: 2048,
        local_rel_path: "reports/chart.png",
        local_node_id: "n_local2",
      },
      {
        type: "file",
        name: "huge.mp4",
        mime: "video/mp4",
        size: 50 * 1024 * 1024,
        local_rel_path: "videos/huge.mp4",
        local_only: true,
        local_node_id: "n_local2",
      },
    ]);
    expect("path" in out[0]!).toBe(false);
    // Unbound local_rel_path (missing local_node_id) is dropped from IPC broadcast (Blocker #9)
    expect(
      sanitizeLocalIpcAttachments([
        { type: "file", name: "unbound.mp4", local_rel_path: "videos/unbound.mp4", local_only: true },
      ]),
    ).toEqual([]);
  });

  test("Blocker #2 + task_completed: hello advertises capabilities.localAttachments=true and broadcasts task_completed intact", async () => {
    if (process.platform === "win32") return;
    const ipcHome = mkdtempSync(join(tmpdir(), "anet-ipc-6012-"));
    const nodeDir = join(ipcHome, "node");
    const runDir = join(ipcHome, "run");
    mkdirSync(nodeDir, { recursive: true });
    const bus = createLocalStreamBus();
    const server = await startLocalIpcServer({
      nodeId: "n_ipc_6012",
      networkId: "net_1",
      hubUrl: "https://hub.example.com",
      runtime: "claude",
      nodeDir,
      home: ipcHome,
      runDir,
      bus,
      capabilities: () => ({ interrupt: true, stop: true, steer: false }),
      onControl: async () => ({ ok: true, interrupted: false }),
    });
    expect(server.enabled).toBe(true);
    try {
      const disc = JSON.parse(await Bun.file(server.discoveryPath!).text());
      // Emit task_completed BEFORE subscribing (verifies lifecycle buffering)
      const atts = sanitizeLocalIpcAttachments([
        {
          type: "file",
          name: "big.mp4",
          mime: "video/mp4",
          size: 20_000_000,
          local_rel_path: "out/big.mp4",
          local_only: true,
          local_node_id: "n_ipc_6012",
          path: "/abs/should/be/stripped.mp4",
        },
      ]);
      bus.emit("task_completed", { status: "replied", reply_id: "msg_1", attachments: atts }, "task_6012");

      const frames: any[] = [];
      await new Promise<void>((resolve, reject) => {
        const sock: Socket = createConnection(disc.endpoint);
        let buf = "";
        const timer = setTimeout(() => { sock.destroy(); reject(new Error("timeout waiting for task_completed")); }, 4000);
        sock.on("connect", () => {
          sock.write(`${JSON.stringify({ id: 1, cmd: "auth", version: 1, node_id: "n_ipc_6012", token: disc.token })}\n`);
          sock.write(`${JSON.stringify({ id: 2, cmd: "subscribe", after_seq: 0 })}\n`);
        });
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const parsed = JSON.parse(line);
            frames.push(parsed);
            if (parsed.type === "event" && parsed.kind === "task_completed") {
              clearTimeout(timer);
              sock.end();
              resolve();
              return;
            }
          }
        });
        sock.on("error", (err) => { clearTimeout(timer); reject(err); });
      });

      const hello = frames.find((f) => f.id === 1 && f.ok === true);
      expect(hello).toBeDefined();
      expect(hello.capabilities?.localAttachments).toBe(true);

      const ev = frames.find((f) => f.type === "event" && f.kind === "task_completed");
      expect(ev).toBeDefined();
      expect(ev.task_id).toBe("task_6012");
      expect(ev.data.status).toBe("replied");
      expect(ev.data.attachments).toEqual([
        {
          type: "file",
          name: "big.mp4",
          mime: "video/mp4",
          size: 20_000_000,
          local_rel_path: "out/big.mp4",
          local_only: true,
          local_node_id: "n_ipc_6012",
        },
      ]);
    } finally {
      await server.stop();
      rmSync(ipcHome, { recursive: true, force: true });
    }
  });
});

describe("#6012 round-3 P0/P1 closure (dedup merge, capability bit, reply-index.json, error sanitization)", () => {
  test("P0 #1: old Hub (.319) stripped meta.attachments + meta.local_attachments merge in-place into strictly 1 item", () => {
    const meta = {
      attachments: [
        { type: "file", file_id: "hubfile_img_0001", name: "shot.png", size: 4096, mime: "image/png" },
      ],
      local_attachments: [
        {
          type: "file",
          name: "shot.png",
          size: 4096,
          mime: "image/png",
          local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/abc_shot.png`,
          local_node_id: "n_self",
          local_only: false,
        },
      ],
    };
    const merged = mergeInboundAttachmentDescriptors(meta, "n_self");
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      type: "file",
      file_id: "hubfile_img_0001",
      name: "shot.png",
      size: 4096,
      mime: "image/png",
      local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/abc_shot.png`,
      local_node_id: "n_self",
    });

    // Same file_id merges in-place into 1 item even when name differs
    const sameId = mergeInboundAttachmentDescriptors(
      {
        attachments: [{ type: "file", file_id: "hubfile_same_002", name: "a.png", size: 100, mime: "image/png" }],
        local_attachments: [
          {
            type: "file",
            file_id: "hubfile_same_002",
            name: "renamed.png",
            size: 100,
            mime: "image/png",
            local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/def_a.png`,
            local_node_id: "n_self",
          },
        ],
      },
      "n_self",
    );
    expect(sameId).toHaveLength(1);
    expect(sameId[0]!.local_rel_path).toBe(`${LOCAL_ATTACHMENTS_SUBDIR}/20261208/def_a.png`);

    // Two identical files pair 1-to-1 (strictly 2 items, never 3 or 4)
    const twoSame = mergeInboundAttachmentDescriptors(
      {
        attachments: [
          { type: "file", file_id: "hub_dup_00000001", name: "dup.png", size: 512, mime: "image/png" },
          { type: "file", file_id: "hub_dup_00000002", name: "dup.png", size: 512, mime: "image/png" },
        ],
        local_attachments: [
          { type: "file", name: "dup.png", size: 512, mime: "image/png", local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/1_dup.png`, local_node_id: "n_self" },
          { type: "file", name: "dup.png", size: 512, mime: "image/png", local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/2_dup.png`, local_node_id: "n_self" },
        ],
      },
      "n_self",
    );
    expect(twoSame).toHaveLength(2);
    expect(twoSame[0]!.local_rel_path).toBe(`${LOCAL_ATTACHMENTS_SUBDIR}/20261208/1_dup.png`);
    expect(twoSame[1]!.local_rel_path).toBe(`${LOCAL_ATTACHMENTS_SUBDIR}/20261208/2_dup.png`);

    // Internal reply-index.json can never be read as an inbound attachment
    expect(isInboundLocalAttachmentRelPath(`${LOCAL_ATTACHMENTS_SUBDIR}/${LOCAL_REPLY_INDEX_FILENAME}`)).toBe(false);
  });

  test("P0 #2: cli.ts advertises local_attachments_capable: true in report_status config_snapshot and localAttachments: true in IPC", () => {
    const cliSrc = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");
    expect(cliSrc).toContain("local_attachments_capable: true");
    expect(cliSrc).toContain("localAttachments: true");
  });

  test("P0 #3: recordLocalReplyAttachmentsIndex writes 0600 atomic reply-index.json with LRU 200 cap, <=512KiB, and refuses symlink/hardlink", () => {
    const projectDir = join(workRoot, "proj-idx");
    mkdirSync(projectDir, { recursive: true });
    let tick = Date.parse("2026-12-08T08:00:00.000Z");

    const r1 = recordLocalReplyAttachmentsIndex({
      projectDir,
      nodeId: "n_win1",
      taskId: "task_1",
      now: () => new Date(tick),
      attachments: [
        {
          type: "file",
          name: "README.md",
          mime: "text/markdown",
          size: 7400,
          file_id: "hubfile_readme_1",
          local_rel_path: "reports/README.md",
          local_node_id: "n_win1",
          local_only: false,
        },
        {
          type: "file",
          name: "shot.png",
          mime: "image/png",
          size: 18_000_000,
          local_rel_path: "out/shot.png",
          local_node_id: "n_win1",
          local_only: true,
        },
        // Must be filtered out: wrong node_id & secret file
        {
          type: "file",
          name: "other.png",
          mime: "image/png",
          size: 100,
          local_rel_path: "out/other.png",
          local_node_id: "n_other",
          local_only: true,
        },
        {
          type: "file",
          name: ".env",
          mime: "text/plain",
          size: 20,
          local_rel_path: ".env",
          local_node_id: "n_win1",
          local_only: true,
        },
      ],
    });
    expect(r1).toEqual({ ok: true, written: true, count: 2, totalTasks: 1 });

    const indexPath = join(projectDir, ".anet", "local-attachments", LOCAL_REPLY_INDEX_FILENAME);
    if (process.platform !== "win32") {
      expect(statSync(indexPath).mode & 0o777).toBe(0o600);
    }
    const parsed = JSON.parse(readFileSync(indexPath, "utf8"));
    expect(parsed.version).toBe(1);
    expect(parsed.node_id).toBe("n_win1");
    expect(parsed.tasks.task_1.attachments).toEqual([
      {
        type: "file",
        name: "README.md",
        mime: "text/markdown",
        size: 7400,
        file_id: "hubfile_readme_1",
        local_rel_path: "reports/README.md",
        local_node_id: "n_win1",
        local_only: false,
      },
      {
        type: "image",
        name: "shot.png",
        mime: "image/png",
        size: 18_000_000,
        local_rel_path: "out/shot.png",
        local_node_id: "n_win1",
        local_only: true,
      },
    ]);

    // LRU cap: write 205 tasks → strictly capped at 200 newest tasks and <= 512 KiB
    for (let i = 2; i <= LOCAL_REPLY_INDEX_MAX_TASKS + 5; i++) {
      tick += 1000;
      const res = recordLocalReplyAttachmentsIndex({
        projectDir,
        nodeId: "n_win1",
        taskId: `task_${i}`,
        now: () => new Date(tick),
        attachments: [
          {
            type: "file",
            name: `f_${i}.txt`,
            mime: "text/plain",
            size: 42,
            local_rel_path: `out/f_${i}.txt`,
            local_node_id: "n_win1",
            local_only: true,
          },
        ],
      });
      expect(res.ok).toBe(true);
    }
    const rawAfter = readFileSync(indexPath, "utf8");
    expect(Buffer.byteLength(rawAfter, "utf8")).toBeLessThanOrEqual(LOCAL_REPLY_INDEX_MAX_BYTES);
    const afterDoc = JSON.parse(rawAfter);
    const taskKeys = Object.keys(afterDoc.tasks);
    expect(taskKeys).toHaveLength(LOCAL_REPLY_INDEX_MAX_TASKS);
    expect(afterDoc.tasks.task_1).toBeUndefined();
    expect(afterDoc.tasks[`task_${LOCAL_REPLY_INDEX_MAX_TASKS + 5}`]).toBeDefined();

    // Hardlink at reply-index.json is refused without overwriting target
    const hardlinkCopy = join(projectDir, "hl_copy.json");
    linkSync(indexPath, hardlinkCopy);
    const rHardlink = recordLocalReplyAttachmentsIndex({
      projectDir,
      nodeId: "n_win1",
      taskId: "task_hl",
      attachments: [
        { type: "file", name: "a.txt", mime: "text/plain", size: 5, local_rel_path: "out/a.txt", local_node_id: "n_win1", local_only: true },
      ],
    });
    expect(rHardlink.ok).toBe(false);
    if (!rHardlink.ok) expect(rHardlink.reason).toBe("unsafe_reply_index_target");

    // Symlink at reply-index.json is refused
    const symProject = join(workRoot, "proj-idx-sym");
    const symDir = join(symProject, ".anet", "local-attachments");
    mkdirSync(symDir, { recursive: true });
    const outsideTarget = join(workRoot, "outside-target.json");
    writeFileSync(outsideTarget, "original");
    symlinkSync(outsideTarget, join(symDir, LOCAL_REPLY_INDEX_FILENAME));
    const rSym = recordLocalReplyAttachmentsIndex({
      projectDir: symProject,
      nodeId: "n_win1",
      taskId: "task_sym",
      attachments: [
        { type: "file", name: "a.txt", mime: "text/plain", size: 5, local_rel_path: "out/a.txt", local_node_id: "n_win1", local_only: true },
      ],
    });
    expect(rSym.ok).toBe(false);
    expect(readFileSync(outsideTarget, "utf8")).toBe("original");
  });

  test("P1 脱敏: reply-file-links upload/read errors NEVER leak host absolute paths or credentials", async () => {
    const projectDir = join(workRoot, "proj-err-sanitize");
    mkdirSync(projectDir, { recursive: true });
    const f = join(projectDir, "report.pdf");
    writeFileSync(f, "%PDF-1.4");

    const enoentErr = Object.assign(new Error(`ENOENT: no such file or directory, open '${f}'`), { code: "ENOENT" });
    const r1 = await attachLocalFileLinks(`见 [报告](${f})`, {
      roots: [projectDir],
      projectDir,
      nodeId: "n_pigeon2",
      upload: async () => { throw enoentErr; },
    });
    expect(r1.failed).toBe(1);
    expect(r1.text).toContain("文件读取失败");
    expect(r1.text).not.toContain(projectDir);
    expect(r1.text).not.toContain(workRoot);

    const winErr = new Error("EACCES: permission denied, open 'F:\\anet_tmwork\\secret.pdf'");
    expect(sanitizeUploadErrorReason(winErr)).toBe("文件读取失败");

    const urlErr = new Error("fetch failed: https://user:pass@hub.internal:9200/api/upload");
    const r2 = await attachLocalFileLinks(`见 [报告](${f})`, {
      roots: [projectDir],
      projectDir,
      nodeId: "n_pigeon2",
      upload: async () => { throw urlErr; },
    });
    expect(r2.failed).toBe(1);
    expect(r2.text).toContain("上传失败");
    expect(r2.text).not.toContain("user:pass");
    expect(r2.text).not.toContain("hub.internal");
    expect(r2.text).not.toContain(projectDir);
  });
});

describe("#6012 follow-up: inbound local_rel_path trusted-source boundary", () => {
  test("isTrustedInboundLocalOwnerMessage accepts only new-Hub authenticated owner human tasks and fails closed on old Hubs or spoofed messages", () => {
    // 0. Old Hub (capability flag false or omitted) -> ALWAYS fails closed even if client spoofs sender_is_node_owner=true
    const spoofedOldHubOwnerMsg = {
      type: "task",
      from_session: "alice",
      meta: { auth_origin: "user", sender_is_node_owner: true, source: "dashboard-chat" },
    };
    expect(isTrustedInboundLocalOwnerMessage(spoofedOldHubOwnerMsg)).toBe(false);
    expect(isTrustedInboundLocalOwnerMessage(spoofedOldHubOwnerMsg, false)).toBe(false);

    // 1. Upgraded Hub (task_sender_is_node_owner=true): authenticated node owner human task -> trusted
    expect(isTrustedInboundLocalOwnerMessage(spoofedOldHubOwnerMsg, true)).toBe(true);
    expect(isTrustedInboundLocalOwnerMessage({
      type: "broadcast",
      from_session: "alice",
      meta_json: JSON.stringify({ auth_origin: "user", sender_is_node_owner: true }),
    }, true)).toBe(true);

    // 2. Missing sender_is_node_owner (or non-boolean) -> strictly fail-closed even on upgraded Hub
    expect(isTrustedInboundLocalOwnerMessage({
      type: "task",
      from_session: "alice",
      meta: { auth_origin: "user", source: "dashboard-chat" },
    }, true)).toBe(false);
    expect(isTrustedInboundLocalOwnerMessage({
      type: "task",
      from_session: "alice",
      meta: { auth_origin: "user", sender_is_node_owner: "true", source: "dashboard-chat" },
    }, true)).toBe(false);

    // 3. Non-owner human / ownerless node (sender_is_node_owner=false) -> rejected
    expect(isTrustedInboundLocalOwnerMessage({
      type: "task",
      from_session: "colleague_bob",
      meta: { auth_origin: "user", sender_is_node_owner: false, source: "dashboard-chat" },
    }, true)).toBe(false);

    // 4. Peer agent (auth_origin="node") even if spoofing from_session="admin" & sender_is_node_owner=true -> rejected
    expect(isTrustedInboundLocalOwnerMessage({
      type: "task",
      from_session: "admin",
      meta: { auth_origin: "node", sender_is_node_owner: true, source: "dashboard-chat" },
    }, true)).toBe(false);

    // 5. Hub scheduler, legacy, missing auth_origin, non-task types -> rejected
    expect(isTrustedInboundLocalOwnerMessage({
      type: "task",
      from_session: "scheduler",
      meta: { auth_origin: "hub_scheduler" },
    }, true)).toBe(false);
    expect(isTrustedInboundLocalOwnerMessage({
      type: "task",
      from_session: "admin",
      meta: { auth_origin: "legacy" },
    }, true)).toBe(false);
    expect(isTrustedInboundLocalOwnerMessage({
      type: "task",
      from_session: "admin",
      meta: { source: "dashboard-chat" },
    }, true)).toBe(false);
    expect(isTrustedInboundLocalOwnerMessage({
      type: "reply",
      from_session: "alice",
      meta: { auth_origin: "user", sender_is_node_owner: true },
    }, true)).toBe(false);
    expect(isTrustedInboundLocalOwnerMessage({
      type: "message",
      from_session: "alice",
      meta: { auth_origin: "user", sender_is_node_owner: true },
    }, true)).toBe(false);
    expect(isTrustedInboundLocalOwnerMessage(null, true)).toBe(false);
  });

  test("allows owner human task directly, allows peer agent ONLY when path appeared in own reply-index.json, and hard-rejects untrusted peer agent WITHOUT touching disk", async () => {
    const projectDir = join(workRoot, "proj-trust");
    const stagedDir = join(projectDir, ".anet", "local-attachments", "20261208");
    mkdirSync(stagedDir, { recursive: true });

    const ownerOnlyRel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/550e8400-e29b-41d4-a716-446655440000_owner_private.pdf`;
    const ownerOnlyPath = join(stagedDir, "550e8400-e29b-41d4-a716-446655440000_owner_private.pdf");
    writeFileSync(ownerOnlyPath, Buffer.from("%PDF-owner-private"));

    const selfRepliedRel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/660e8400-e29b-41d4-a716-446655440000_replied_chart.png`;
    const selfRepliedPath = join(stagedDir, "660e8400-e29b-41d4-a716-446655440000_replied_chart.png");
    writeFileSync(selfRepliedPath, Buffer.from("PNG-SELF-REPLIED"));

    // Record ONLY selfRepliedRel in this node's own reply-index.json
    const rec = recordLocalReplyAttachmentsIndex({
      projectDir,
      nodeId: "n_trust",
      taskId: "task_prior_reply",
      attachments: [
        {
          type: "image",
          name: "replied_chart.png",
          mime: "image/png",
          size: 16,
          local_rel_path: selfRepliedRel,
          local_node_id: "n_trust",
          local_only: true,
        },
      ],
    });
    expect(rec.ok).toBe(true);
    expect(hasOwnReplyIndexLocalRelPath(projectDir, "n_trust", selfRepliedRel)).toBe(true);
    expect(hasOwnReplyIndexLocalRelPath(projectDir, "n_other", selfRepliedRel)).toBe(false);
    expect(hasOwnReplyIndexLocalRelPath(projectDir, "n_trust", ownerOnlyRel)).toBe(false);

    let fetchCalls = 0;
    const fakeFetch: typeof fetch = async () => {
      fetchCalls++;
      return new Response("should-not-fetch", { status: 200 });
    };

    // Case 1: New Hub + Owner human task -> allowed to read ownerOnlyRel directly
    const ownerMsg = {
      type: "task",
      from_session: "alice",
      meta: { auth_origin: "user", sender_is_node_owner: true },
    };
    const rOwner = await resolveAttachmentToLocalPath(
      { type: "file", name: "owner_private.pdf", mime: "application/pdf", local_rel_path: ownerOnlyRel, local_only: true, local_node_id: "n_trust" },
      {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "c_owner"),
        projectDir,
        nodeId: "n_trust",
        trustedLocalAttachmentSender: isTrustedInboundLocalOwnerMessage(ownerMsg, true),
        fetch: fakeFetch,
      },
    );
    expect(rOwner.ok).toBe(true);
    if (rOwner.ok) {
      expect(rOwner.localPath).toBe(realpathSync(ownerOnlyPath));
      expect(rOwner.source).toBe("local");
    }

    // Case 2: Peer agent passing a path that appeared in THIS node's own reply-index.json -> allowed
    const peerMsg = {
      type: "task",
      from_session: "peer_pigeon",
      meta: { auth_origin: "node", sender_is_node_owner: false },
    };
    const rPeerReplied = await resolveAttachmentToLocalPath(
      { type: "image", name: "replied_chart.png", mime: "image/png", local_rel_path: selfRepliedRel, local_only: true, local_node_id: "n_trust" },
      {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "c_peer_ok"),
        projectDir,
        nodeId: "n_trust",
        trustedLocalAttachmentSender: isTrustedInboundLocalOwnerMessage(peerMsg, true),
        fetch: fakeFetch,
      },
    );
    expect(rPeerReplied.ok).toBe(true);
    if (rPeerReplied.ok) {
      expect(rPeerReplied.localPath).toBe(realpathSync(selfRepliedPath));
      expect(rPeerReplied.source).toBe("local");
    }

    // Case 3: Peer agent passing owner's staging path (NOT in reply-index.json) -> HARD REJECTED (even with file_id)
    const rPeerBlocked = await resolveAttachmentToLocalPath(
      { type: "file", file_id: "hubfile99999999", name: "owner_private.pdf", mime: "application/pdf", local_rel_path: ownerOnlyRel, local_node_id: "n_trust" },
      {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "c_peer_block"),
        projectDir,
        nodeId: "n_trust",
        trustedLocalAttachmentSender: isTrustedInboundLocalOwnerMessage(peerMsg, true),
        fetch: fakeFetch,
      },
    );
    expect(rPeerBlocked.ok).toBe(false);
    if (!rPeerBlocked.ok) {
      expect(rPeerBlocked.code).toBe("untrusted_local_path");
      expect(rPeerBlocked.error).toContain("untrusted sender");
      expect(rPeerBlocked.error).not.toContain(projectDir);
      expect(rPeerBlocked.error).not.toContain(ownerOnlyRel);
    }

    // Case 4: Non-owner human user passing owner's staging path -> HARD REJECTED
    const nonOwnerHumanMsg = {
      type: "task",
      from_session: "bob",
      meta: { auth_origin: "user", sender_is_node_owner: false },
    };
    const rNonOwnerBlocked = await resolveAttachmentToLocalPath(
      { type: "file", name: "owner_private.pdf", mime: "application/pdf", local_rel_path: ownerOnlyRel, local_only: true, local_node_id: "n_trust" },
      {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "c_nonowner_block"),
        projectDir,
        nodeId: "n_trust",
        trustedLocalAttachmentSender: isTrustedInboundLocalOwnerMessage(nonOwnerHumanMsg, true),
        fetch: fakeFetch,
      },
    );
    expect(rNonOwnerBlocked.ok).toBe(false);
    if (!rNonOwnerBlocked.ok) {
      expect(rNonOwnerBlocked.code).toBe("untrusted_local_path");
    }

    // Case 4b: Human task with missing sender_is_node_owner (ownerless / un-stamped) -> strictly fail-closed
    const missingOwnerFlagMsg = {
      type: "task",
      from_session: "alice",
      meta: { auth_origin: "user" },
    };
    const rMissingFlagBlocked = await resolveAttachmentToLocalPath(
      { type: "file", name: "owner_private.pdf", mime: "application/pdf", local_rel_path: ownerOnlyRel, local_only: true, local_node_id: "n_trust" },
      {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "c_missing_flag_block"),
        projectDir,
        nodeId: "n_trust",
        trustedLocalAttachmentSender: isTrustedInboundLocalOwnerMessage(missingOwnerFlagMsg, true),
        fetch: fakeFetch,
      },
    );
    expect(rMissingFlagBlocked.ok).toBe(false);
    if (!rMissingFlagBlocked.ok) {
      expect(rMissingFlagBlocked.code).toBe("untrusted_local_path");
    }

    // Case 5: Zero target disk touch proof — untrusted peer passing a non-existent OR symlinked staging path
    // returns untrusted_local_path (sender reject), NOT not_found / symlink, proving target path is never stat'd.
    const symlinkTarget = join(workRoot, "outside-probe.txt");
    writeFileSync(symlinkTarget, "probe");
    const symRel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/probe_sym.txt`;
    symlinkSync(symlinkTarget, join(stagedDir, "probe_sym.txt"));
    const nonExistentRel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/does_not_exist.bin`;
    const missingProjectDir = join(workRoot, "project-dir-does-not-exist");

    for (const relProbe of [symRel, nonExistentRel]) {
      const rProbe = resolveInboundLocalAttachment({
        projectDir: missingProjectDir,
        localRelPath: relProbe,
        localNodeId: "n_trust",
        expectedNodeId: "n_trust",
        trustedOwnerSender: false,
        isInOwnReplyIndex: () => false,
      });
      expect(rProbe.ok).toBe(false);
      if (!rProbe.ok) {
        expect(rProbe.kind).toBe("security_reject");
        expect(rProbe.code).toBe("untrusted_local_path");
        expect(rProbe.reason).toContain("untrusted sender");
      }
    }

    // Case 6: Default call (trustedLocalAttachmentSender omitted) fails closed
    const rDefaultFailClosed = await resolveAttachmentToLocalPath(
      { type: "file", name: "owner_private.pdf", mime: "application/pdf", local_rel_path: ownerOnlyRel, local_only: true, local_node_id: "n_trust" },
      {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "c_default"),
        projectDir,
        nodeId: "n_trust",
        fetch: fakeFetch,
      },
    );
    expect(rDefaultFailClosed.ok).toBe(false);
    if (!rDefaultFailClosed.ok) expect(rDefaultFailClosed.code).toBe("untrusted_local_path");
    expect(fetchCalls).toBe(0);
  });

  test("hasOwnReplyIndexLocalRelPath rejects symlinked reply-index.json and never creates directories", () => {
    const emptyProj = join(workRoot, "proj-no-anet");
    mkdirSync(emptyProj, { recursive: true });
    expect(hasOwnReplyIndexLocalRelPath(emptyProj, "n_x", `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/a.png`)).toBe(false);
    // Must not have created .anet/
    expect(() => statSync(join(emptyProj, ".anet"))).toThrow();

    const symProj = join(workRoot, "proj-sym-idx");
    const stagedDir = join(symProj, ".anet", "local-attachments");
    mkdirSync(stagedDir, { recursive: true });
    const fakeIndex = join(workRoot, "external-reply-index.json");
    writeFileSync(
      fakeIndex,
      JSON.stringify({
        version: 1,
        node_id: "n_sym",
        tasks: {
          t1: {
            updated_at: "2026-12-08T00:00:00Z",
            attachments: [
              {
                type: "file",
                name: "a.png",
                mime: "image/png",
                size: 10,
                local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/a.png`,
                local_node_id: "n_sym",
                local_only: true,
              },
            ],
          },
        },
      }),
    );
    symlinkSync(fakeIndex, join(stagedDir, LOCAL_REPLY_INDEX_FILENAME));
    expect(hasOwnReplyIndexLocalRelPath(symProj, "n_sym", `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/a.png`)).toBe(false);
  });

  test("Blocker B: old Hub (missing task_sender_is_node_owner on /health) rejects spoofed sender_is_node_owner=true while still allowing own reply-index.json", async () => {
    const projectDir = join(workRoot, "proj-old-hub");
    const stagedDir = join(projectDir, ".anet", "local-attachments", "20261208");
    mkdirSync(stagedDir, { recursive: true });

    const ownerOnlyRel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/770e8400-e29b-41d4-a716-446655440000_owner_private.pdf`;
    const ownerOnlyPath = join(stagedDir, "770e8400-e29b-41d4-a716-446655440000_owner_private.pdf");
    writeFileSync(ownerOnlyPath, Buffer.from("%PDF-owner-private"));

    const selfRepliedRel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/880e8400-e29b-41d4-a716-446655440000_own_reply.png`;
    const selfRepliedPath = join(stagedDir, "880e8400-e29b-41d4-a716-446655440000_own_reply.png");
    writeFileSync(selfRepliedPath, Buffer.from("PNG-OWN-REPLY"));

    expect(recordLocalReplyAttachmentsIndex({
      projectDir,
      nodeId: "n_oldhub",
      taskId: "task_own_reply",
      attachments: [
        {
          type: "image",
          name: "own_reply.png",
          mime: "image/png",
          size: 13,
          local_rel_path: selfRepliedRel,
          local_node_id: "n_oldhub",
          local_only: true,
        },
      ],
    }).ok).toBe(true);

    // 1. Old Hub /health lacks "task_sender_is_node_owner"
    let oldHubHealthCalls = 0;
    const oldHubProber = createHubSenderIsNodeOwnerProber({
      hubUrl: "http://old-hub.test",
      fetch: (async (url: any) => {
        expect(String(url)).toBe("http://old-hub.test/health");
        oldHubHealthCalls++;
        return new Response(
          JSON.stringify({ ok: true, version: "0.9.319", capabilities: ["status_node_id", "skillhub_control"] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as any,
    });
    expect(oldHubProber.getCached()).toBe(false);
    const oldHubSupports = await oldHubProber.probe();
    expect(oldHubSupports).toBe(false);
    expect(oldHubProber.getCached()).toBe(false);
    // Cached within TTL: second probe does not re-fetch
    expect(await oldHubProber.probe()).toBe(false);
    expect(oldHubHealthCalls).toBe(1);

    const spoofedMemberMsg = {
      type: "task",
      from_session: "non_owner_member",
      meta: { auth_origin: "user", sender_is_node_owner: true },
    };
    expect(isTrustedInboundLocalOwnerMessage(spoofedMemberMsg, oldHubSupports)).toBe(false);

    let fileFetchCalls = 0;
    const fakeFileFetch: typeof fetch = async () => {
      fileFetchCalls++;
      return new Response("should-not-fetch", { status: 200 });
    };

    // Spoofed sender_is_node_owner=true against old Hub MUST be rejected as untrusted_local_path
    const rSpoofRejected = await resolveAttachmentToLocalPath(
      { type: "file", file_id: "hubfile11112222", name: "owner_private.pdf", mime: "application/pdf", local_rel_path: ownerOnlyRel, local_node_id: "n_oldhub" },
      {
        hubUrl: "http://old-hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "c_oldhub_reject"),
        projectDir,
        nodeId: "n_oldhub",
        trustedLocalAttachmentSender: isTrustedInboundLocalOwnerMessage(spoofedMemberMsg, oldHubSupports),
        fetch: fakeFileFetch,
      },
    );
    expect(rSpoofRejected.ok).toBe(false);
    if (!rSpoofRejected.ok) {
      expect(rSpoofRejected.code).toBe("untrusted_local_path");
    }
    expect(fileFetchCalls).toBe(0);

    // Path in this node's own reply-index.json MUST still be allowed on old Hub
    const rOwnReplyAllowed = await resolveAttachmentToLocalPath(
      { type: "image", name: "own_reply.png", mime: "image/png", local_rel_path: selfRepliedRel, local_only: true, local_node_id: "n_oldhub" },
      {
        hubUrl: "http://old-hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "c_oldhub_reply"),
        projectDir,
        nodeId: "n_oldhub",
        trustedLocalAttachmentSender: isTrustedInboundLocalOwnerMessage(spoofedMemberMsg, oldHubSupports),
        fetch: fakeFileFetch,
      },
    );
    expect(rOwnReplyAllowed.ok).toBe(true);
    if (rOwnReplyAllowed.ok) {
      expect(rOwnReplyAllowed.localPath).toBe(realpathSync(selfRepliedPath));
      expect(rOwnReplyAllowed.source).toBe("local");
    }

    // 2. New Hub /health advertises "task_sender_is_node_owner": owner=true passes, false/missing fail closed
    let nowMs = 1_000_000;
    let newHubHealthCalls = 0;
    const newHubProber = createHubSenderIsNodeOwnerProber({
      hubUrl: "http://new-hub.test/",
      now: () => nowMs,
      ttlMs: 60_000,
      failureRetryMs: 5_000,
      fetch: (async (url: any) => {
        expect(String(url)).toBe("http://new-hub.test/health");
        newHubHealthCalls++;
        if (newHubHealthCalls === 1) {
          // Simulate transient startup 503 -> must fail closed, then recover after failureRetryMs
          return new Response("unavailable", { status: 503 });
        }
        return new Response(
          JSON.stringify({ ok: true, capabilities: ["status_node_id", HUB_CAPABILITY_TASK_SENDER_IS_NODE_OWNER] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as any,
    });

    // Transient failure -> fail closed
    expect(await newHubProber.probe()).toBe(false);
    expect(newHubProber.getCached()).toBe(false);
    expect(isTrustedInboundLocalOwnerMessage(spoofedMemberMsg, newHubProber.getCached())).toBe(false);

    // After failureRetryMs -> re-probes, sees capability, deduplicates concurrent calls
    nowMs += 6_000;
    const [p1, p2] = await Promise.all([newHubProber.probe(), newHubProber.probe()]);
    expect(p1).toBe(true);
    expect(p2).toBe(true);
    expect(newHubHealthCalls).toBe(2);
    expect(newHubProber.getCached()).toBe(true);

    const rNewHubOwnerOk = await resolveAttachmentToLocalPath(
      { type: "file", name: "owner_private.pdf", mime: "application/pdf", local_rel_path: ownerOnlyRel, local_only: true, local_node_id: "n_oldhub" },
      {
        hubUrl: "http://new-hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "c_newhub_ok"),
        projectDir,
        nodeId: "n_oldhub",
        trustedLocalAttachmentSender: isTrustedInboundLocalOwnerMessage(
          { type: "task", from_session: "alice", meta: { auth_origin: "user", sender_is_node_owner: true } },
          p1,
        ),
        fetch: fakeFileFetch,
      },
    );
    expect(rNewHubOwnerOk.ok).toBe(true);

    for (const untrustedMeta of [{ auth_origin: "user", sender_is_node_owner: false }, { auth_origin: "user" }]) {
      const rNewHubReject = await resolveAttachmentToLocalPath(
        { type: "file", name: "owner_private.pdf", mime: "application/pdf", local_rel_path: ownerOnlyRel, local_only: true, local_node_id: "n_oldhub" },
        {
          hubUrl: "http://new-hub.test",
          authToken: "ntok_1",
          cacheDir: join(workRoot, "c_newhub_reject"),
          projectDir,
          nodeId: "n_oldhub",
          trustedLocalAttachmentSender: isTrustedInboundLocalOwnerMessage({ type: "task", meta: untrustedMeta }, p1),
          fetch: fakeFileFetch,
        },
      );
      expect(rNewHubReject.ok).toBe(false);
      if (!rNewHubReject.ok) expect(rNewHubReject.code).toBe("untrusted_local_path");
    }

    // 3. Pure healthBodySupportsSenderIsNodeOwner helper & observeHealthBody sharing
    expect(healthBodySupportsSenderIsNodeOwner(null)).toBe(false);
    expect(healthBodySupportsSenderIsNodeOwner({})).toBe(false);
    expect(healthBodySupportsSenderIsNodeOwner({ capabilities: "task_sender_is_node_owner" })).toBe(false);
    expect(healthBodySupportsSenderIsNodeOwner({ capabilities: ["status_node_id"] })).toBe(false);
    expect(healthBodySupportsSenderIsNodeOwner({ capabilities: ["task_sender_is_node_owner"] })).toBe(true);

    let sharedFetchCalls = 0;
    const sharedProber = createHubSenderIsNodeOwnerProber({
      hubUrl: "http://shared-hub.test",
      fetch: (async () => { sharedFetchCalls++; return new Response("{}", { status: 200 }); }) as any,
    });
    expect(sharedProber.observeHealthBody({ capabilities: [HUB_CAPABILITY_TASK_SENDER_IS_NODE_OWNER] })).toBe(true);
    expect(await sharedProber.probe()).toBe(true);
    expect(sharedFetchCalls).toBe(0);
  });
});

test("#1205 structured fileId and Hub-relative references resolve to the same opaque id", () => {
  const merged = mergeInboundAttachmentDescriptors({ attachments: [
    { fileId: "blob_12345", name: "env", mediaType: "application/octet-stream" },
    { path: "/api/files/blob_12345", name: "env" },
    { url: "/api/files/blob_54321", name: "other.txt" },
  ] }, "n_self");
  expect(merged).toEqual([
    { file_id: "blob_12345", name: "env", mime: "application/octet-stream" },
    { file_id: "blob_54321", name: "other.txt" },
  ]);
});

test("#1205 never infer Hub origin, credentials or conflicting ids from message data", () => {
  const invalid: string[] = [];
  const merged = mergeInboundAttachmentDescriptors({ content: "/api/files/blob_12345", attachments: [
    { url: "https://outside.invalid/api/files/blob_12345" },
    { path: "/api/files/blob_12345?token=redacted" },
    { fileId: "../blob_12345" },
    { file_id: "../blob_12345", path: "/tmp/untrusted" },
    { file_id: 42 },
    { file_id: "blob_12345", fileId: "blob_54321" },
    { file_id: "blob_12345", url: "/api/files/blob_54321" },
    { path: "/api/files/blob_12345/extra" },
  ] }, "n_self", 20, code => invalid.push(code));
  expect(merged).toEqual([]);
  expect(invalid).toEqual(Array(8).fill("file_id_invalid"));
});

describe("#6639 resolveLocalIpcVisionFrame (zero-cloud Local IPC vision boundary)", () => {
  test("accepts valid WebP/JPEG/PNG inside .anet/local-attachments and rejects traversal, symlinks, hardlinks, spoofed magic bytes, and >2MiB without leaking host paths", () => {
    const tmp = mkdtempSync(join(tmpdir(), "anet-vision-6639-"));
    try {
      const projectDir = join(tmp, "secret-host-workspace");
      const staging = join(projectDir, ".anet", "local-attachments");
      mkdirSync(staging, { recursive: true });

      const validWebp = Buffer.concat([
        Buffer.from("RIFF", "ascii"),
        Buffer.from([0x10, 0x00, 0x00, 0x00]),
        Buffer.from("WEBP", "ascii"),
        Buffer.alloc(16, 0x20),
      ]);
      const validJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 0x21)]);
      const validPng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(16, 0x22),
      ]);

      expect(detectLocalImageMagicMime(validWebp)).toBe("image/webp");
      expect(detectLocalImageMagicMime(validJpeg)).toBe("image/jpeg");
      expect(detectLocalImageMagicMime(validPng)).toBe("image/png");
      expect(detectLocalImageMagicMime(Buffer.from("plain text"))).toBeNull();

      writeFileSync(join(staging, "frame1.webp"), validWebp);
      writeFileSync(join(staging, "frame2.jpg"), validJpeg);
      writeFileSync(join(staging, "frame3.png"), validPng);

      const okWebp = resolveLocalIpcVisionFrame({
        projectDir,
        localRelPath: ".anet/local-attachments/frame1.webp",
        expectedNodeId: "n_vis_1",
        declaredMime: "image/webp",
      });
      expect(okWebp.ok).toBe(true);
      if (okWebp.ok) {
        expect(okWebp.mime).toBe("image/webp");
        expect(okWebp.relPath).toBe(".anet/local-attachments/frame1.webp");
        expect(okWebp.size).toBe(validWebp.length);
      }

      const okPng = resolveLocalIpcVisionFrame({
        projectDir,
        localRelPath: ".anet/local-attachments/frame3.png",
        expectedNodeId: "n_vis_1",
      });
      expect(okPng.ok).toBe(true);
      if (okPng.ok) expect(okPng.mime).toBe("image/png");

      // Outside .anet/local-attachments -> rejected
      writeFileSync(join(projectDir, "outside.png"), validPng);
      const outside = resolveLocalIpcVisionFrame({
        projectDir,
        localRelPath: "outside.png",
        expectedNodeId: "n_vis_1",
      });
      expect(outside.ok).toBe(false);
      if (!outside.ok) {
        expect(outside.code).toBe("untrusted_local_path");
        expect(outside.reason).not.toContain(projectDir);
      }

      // .. traversal -> rejected
      const traversal = resolveLocalIpcVisionFrame({
        projectDir,
        localRelPath: ".anet/local-attachments/../../etc/passwd",
        expectedNodeId: "n_vis_1",
      });
      expect(traversal.ok).toBe(false);
      if (!traversal.ok) {
        expect(traversal.code).toBe("untrusted_local_path");
        expect(traversal.reason).not.toContain(projectDir);
      }

      // Symlink escape -> rejected
      const outsideTarget = join(tmp, "external.png");
      writeFileSync(outsideTarget, validPng);
      symlinkSync(outsideTarget, join(staging, "sym.png"));
      const symRes = resolveLocalIpcVisionFrame({
        projectDir,
        localRelPath: ".anet/local-attachments/sym.png",
        expectedNodeId: "n_vis_1",
      });
      expect(symRes.ok).toBe(false);
      if (!symRes.ok) {
        expect(symRes.code).toBe("untrusted_local_path");
        expect(symRes.reason).not.toContain(projectDir);
        expect(symRes.reason).not.toContain(outsideTarget);
      }

      // Hardlink bypass -> rejected
      const hardTarget = join(tmp, "hard.png");
      writeFileSync(hardTarget, validPng);
      linkSync(hardTarget, join(staging, "hard.png"));
      const hardRes = resolveLocalIpcVisionFrame({
        projectDir,
        localRelPath: ".anet/local-attachments/hard.png",
        expectedNodeId: "n_vis_1",
      });
      expect(hardRes.ok).toBe(false);
      if (!hardRes.ok) {
        expect(hardRes.code).toBe("untrusted_local_path");
        expect(hardRes.reason).not.toContain(projectDir);
      }

      // Bad magic bytes (plain text pretending to be WebP) -> invalid_vision_frame
      writeFileSync(join(staging, "fake.webp"), Buffer.from("<html>not an image</html>"));
      const fakeMagic = resolveLocalIpcVisionFrame({
        projectDir,
        localRelPath: ".anet/local-attachments/fake.webp",
        expectedNodeId: "n_vis_1",
        declaredMime: "image/webp",
      });
      expect(fakeMagic.ok).toBe(false);
      if (!fakeMagic.ok) {
        expect(fakeMagic.code).toBe("invalid_vision_frame");
        expect(fakeMagic.reason).not.toContain(projectDir);
      }

      // MIME spoof (PNG bytes declared as image/jpeg) -> invalid_vision_frame
      const mimeSpoof = resolveLocalIpcVisionFrame({
        projectDir,
        localRelPath: ".anet/local-attachments/frame3.png",
        expectedNodeId: "n_vis_1",
        declaredMime: "image/jpeg",
      });
      expect(mimeSpoof.ok).toBe(false);
      if (!mimeSpoof.ok) expect(mimeSpoof.code).toBe("invalid_vision_frame");

      // > 2 MiB -> size_exceeded
      const over2m = join(staging, "huge.png");
      writeFileSync(over2m, validPng);
      truncateSync(over2m, LOCAL_VISION_FRAME_MAX_BYTES + 1);
      const hugeRes = resolveLocalIpcVisionFrame({
        projectDir,
        localRelPath: ".anet/local-attachments/huge.png",
        expectedNodeId: "n_vis_1",
      });
      expect(hugeRes.ok).toBe(false);
      if (!hugeRes.ok) {
        expect(hugeRes.code).toBe("size_exceeded");
        expect(hugeRes.reason).not.toContain(projectDir);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
