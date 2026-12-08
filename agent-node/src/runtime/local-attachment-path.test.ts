import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeOutboundLocalRelPath,
  isInboundLocalAttachmentRelPath,
  isSecretLocalAttachment,
  LOCAL_ATTACHMENTS_SUBDIR,
  normalizeLocalRelPath,
  resolveInboundLocalAttachment,
  resolveLocalFileMode,
  toPosixRelPath,
} from "./local-attachment-path";
import { resolveAttachmentToLocalPath } from "./fetch-attachment";
import {
  attachmentDescriptorsForRuntime,
  extraLocalFileAttachmentsForRuntime,
} from "./readable-attachment-prompt";
import { attachLocalFileLinks } from "./reply-file-links";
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

  test("rejects absolute, drive-prefixed, traversal, backslash, tilde, and NUL paths", () => {
    for (const bad of [
      "",
      "/etc/passwd",
      "~/secret.txt",
      "C:/Users/admin/a.png",
      "F:\\anet_tmwork\\.anet\\local-attachments\\a.png",
      ".anet/local-attachments/../../.env",
      ".anet/local-attachments/20261208\\a.png",
      ".anet/local-attachments/a\0b.png",
      "../outside.png",
    ]) {
      expect(normalizeLocalRelPath(bad)).toBeNull();
    }
  });

  test("credential denylist blocks .env*, secrets.env, *.pem, *.key, .anet config.json, and staged copies", () => {
    for (const secretPath of [
      ".env",
      ".env.production",
      "sub/.env.local",
      "secrets.env",
      "tls/server.pem",
      "tls/private.key",
      ".anet/nodes/pigeon/config.json",
      ".anet/nodes/pigeon/secrets.env",
      ".anet/nodes/pigeon/local-ipc.json",
      ".anet/nodes/pigeon/vault-grants.json",
      ".ssh/id_rsa",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_.env",
      ".anet/local-attachments/20261208/550e8400-e29b-41d4-a716-446655440000_secrets.env",
      ".anet/local-attachments/20261208/abc12345_config.json",
      ".anet/local-attachments/20261208/abc12345_server.key",
    ]) {
      expect(isSecretLocalAttachment(secretPath)).toBe(true);
    }
    expect(isSecretLocalAttachment(".anet/local-attachments/20261208/abc12345_photo.png")).toBe(false);
    expect(isSecretLocalAttachment("reports/README.md")).toBe(false);
    expect(isSecretLocalAttachment("docs/config-guide.md")).toBe(false);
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
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "cache"), projectDir, nodeId: "n_local1", fetch: fakeFetch },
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
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "cache"), projectDir, nodeId: "n_local1", fetch: fakeFetch },
    );
    expect(rPreferLocal.ok).toBe(true);
    if (rPreferLocal.ok) {
      expect(rPreferLocal.localPath).toBe(realpathSync(filePath));
      expect(rPreferLocal.source).toBe("local");
    }
    expect(fetchCalls).toBe(0);
  });

  test("supports >12 MiB local-only inbound file without Hub download", async () => {
    const projectDir = join(workRoot, "proj-big");
    const stagedDir = join(projectDir, ".anet", "local-attachments", "20261208");
    mkdirSync(stagedDir, { recursive: true });
    const rel = `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/big_13mb.pdf`;
    const bigSize = 13 * 1024 * 1024;
    writeFileSync(join(stagedDir, "big_13mb.pdf"), Buffer.alloc(bigSize, 0x41));

    let fetchCalls = 0;
    const r = await resolveAttachmentToLocalPath(
      { type: "file", name: "big.pdf", mime: "application/pdf", size: bigSize, local_rel_path: rel, local_only: true },
      {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "cache"),
        projectDir,
        maxBytes: 12 * 1024 * 1024,
        fetch: (async () => { fetchCalls++; return new Response("", { status: 500 }); }) as any,
      },
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.bytes).toBe(bigSize);
      expect(r.source).toBe("local");
    }
    expect(fetchCalls).toBe(0);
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

    // Missing locally → fallback to Hub
    const rMissing = await resolveAttachmentToLocalPath(
      { type: "file", file_id: "fallbackid1234", name: "missing.png", mime: "image/png", local_rel_path: `${LOCAL_ATTACHMENTS_SUBDIR}/20261208/absent.png` },
      { hubUrl: "http://hub.test", authToken: "ntok_1", cacheDir: join(workRoot, "cache1"), projectDir, nodeId: "n_b", fetch: fakeFetch },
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
      const r = await resolveAttachmentToLocalPath(att, {
        hubUrl: "http://hub.test",
        authToken: "ntok_1",
        cacheDir: join(workRoot, "cache"),
        projectDir,
        fetch: fakeFetch,
      });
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
    expect(computeOutboundLocalRelPath(envFile, projectDir)).toEqual({ ok: false, reason: "secret" });
    expect(computeOutboundLocalRelPath(cfgFile, projectDir)).toEqual({ ok: false, reason: "secret" });
    expect(computeOutboundLocalRelPath(symInside, projectDir)).toEqual({ ok: false, reason: "symlink" });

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
        path: "/home/secret/host/path/chart.png",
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
  });

  test("broadcasts task_completed with local_rel_path / local_only / local_node_id intact over Unix socket", async () => {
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
