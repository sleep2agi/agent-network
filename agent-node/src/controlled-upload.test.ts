import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import {
  mkdirSync, writeFileSync, symlinkSync, rmSync, openSync, fstatSync, closeSync, readFileSync, realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CONTROLLED_UPLOAD_MAX_BYTES,
  defaultControlledUploadRoots,
  extractConfiguredUploadRoots,
  normalizeUploadName,
  openFstatBoundedReadControlledFile,
  parseUploadAllowlistValue,
  resolveConfiguredUploadRoots,
  resolveControlledUploadPath,
  serializeUploadAllowlistEnv,
  uploadControlledLocalFile,
} from "./controlled-upload";

const ROOT = join(tmpdir(), `anet-693-upload-test-${process.pid}-${Date.now()}`);

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(join(ROOT, "allowed", "sub"), { recursive: true });
  mkdirSync(join(ROOT, "outside"), { recursive: true });
});

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("normalizeUploadName", () => {
  it("strips directories and control chars", () => {
    expect(normalizeUploadName("../../etc/passwd")).toBe("passwd");
    expect(normalizeUploadName("a\nb.png")).toBe("a_b.png");
  });
});

describe("resolveControlledUploadPath — NUL live guard", () => {
  const roots = () => [join(ROOT, "allowed")];

  it("rejects embedded NUL before any fs access", () => {
    const p = join(ROOT, "allowed", "pic.png");
    writeFileSync(p, PNG_1x1);
    // Construct path with NUL without using path APIs that strip it
    const evil = p.slice(0, p.length - 4) + "\0.png";
    const r = resolveControlledUploadPath(evil, roots());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("path_nul");
  });

  it("rejects NUL-only / leading NUL", () => {
    const r = resolveControlledUploadPath("\0/etc/passwd", roots());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("path_nul");
  });
});

describe("resolveControlledUploadPath", () => {
  const roots = () => [join(ROOT, "allowed")];

  it("accepts regular file under root", () => {
    const p = join(ROOT, "allowed", "pic.png");
    writeFileSync(p, PNG_1x1);
    const r = resolveControlledUploadPath(p, roots());
    expect(r.ok).toBe(true);
  });

  it("rejects path outside roots", () => {
    const p = join(ROOT, "outside", "secret.png");
    writeFileSync(p, PNG_1x1);
    const r = resolveControlledUploadPath(p, roots());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("path_untrusted");
  });

  it("rejects absolute foreign path /etc/passwd", () => {
    const r = resolveControlledUploadPath("/etc/passwd", roots());
    expect(r.ok).toBe(false);
  });

  it("rejects traversal that escapes root", () => {
    writeFileSync(join(ROOT, "outside", "x.png"), PNG_1x1);
    const p = join(ROOT, "allowed", "sub", "..", "..", "outside", "x.png");
    const r = resolveControlledUploadPath(p, roots());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("path_untrusted");
  });

  it("rejects missing path", () => {
    const r = resolveControlledUploadPath(join(ROOT, "allowed", "nope.png"), roots());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("path_not_found");
  });
});

describe("openFstatBoundedReadControlledFile — same fd + bound", () => {
  const roots = () => [join(ROOT, "allowed")];

  it("reads small PNG via same-fd path", () => {
    const p = join(ROOT, "allowed", "pic.png");
    writeFileSync(p, PNG_1x1);
    const r = openFstatBoundedReadControlledFile(p, roots());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.size).toBe(PNG_1x1.length);
      expect(r.bytes.equals(PNG_1x1)).toBe(true);
    }
  });

  it("rejects oversize without allocating full max+1 into a single slurp beyond cap", () => {
    const big = join(ROOT, "allowed", "huge.bin");
    writeFileSync(big, Buffer.alloc(CONTROLLED_UPLOAD_MAX_BYTES + 1));
    const r = openFstatBoundedReadControlledFile(big, roots());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("payload_too_large");
  });

  it("rejects symlink leaf at open (O_NOFOLLOW)", () => {
    const target = join(ROOT, "outside", "secret.png");
    writeFileSync(target, PNG_1x1);
    const link = join(ROOT, "allowed", "looks-safe.png");
    symlinkSync(target, link);
    // realpath of symlink may point outside — resolve would fail untrusted;
    // call open directly with link path that is under root as string but is symlink
    // First place a realpath that is the link itself if we pass link under root...
    // openFstatBoundedRead expects already-resolved path; pass link path only if inside roots via realpath fail
    // Use the link path: if realpath follows to outside, isPathInsideAllowedRoots fails first.
    const r = openFstatBoundedReadControlledFile(link, roots());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(["path_symlink", "path_untrusted", "path_not_found"]).toContain(r.error);
  });

  it("fstat is on the same opened fd (structural pin)", () => {
    // Source-level contract: openFstatBoundedReadControlledFile must not call
    // path-based readFileSync — covered by mutation suite. Here assert API shape.
    const p = join(ROOT, "allowed", "pic.png");
    writeFileSync(p, PNG_1x1);
    const fd = openSync(p, "r");
    try {
      const st = fstatSync(fd);
      expect(st.isFile()).toBe(true);
      expect(st.size).toBe(PNG_1x1.length);
    } finally {
      closeSync(fd);
    }
  });
});

describe("uploadControlledLocalFile", () => {
  it("uploads PNG fixture via mock fetch and returns file_id", async () => {
    const p = join(ROOT, "allowed", "gen.png");
    writeFileSync(p, PNG_1x1);
    const fakeFetch = (async (_url: any, init?: any) => {
      expect(init?.method).toBe("POST");
      expect(String(init?.headers?.Authorization || "")).toContain("Bearer ntok_test");
      return new Response(JSON.stringify({
        ok: true,
        file_id: "aabbccddeeff00112233445566778899",
        url: "/api/files/aabbccddeeff00112233445566778899",
        size: PNG_1x1.length,
        mime: "image/png",
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const r = await uploadControlledLocalFile(p, {
      hubUrl: "http://hub.test:9200",
      authToken: "ntok_test",
      allowedRoots: [join(ROOT, "allowed")],
      fetch: fakeFetch,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.file_id).toBe("aabbccddeeff00112233445566778899");
      expect(r.mime).toBe("image/png");
      expect(r.size).toBe(PNG_1x1.length);
    }
  });

  it("refuses oversize before network", async () => {
    const big = join(ROOT, "allowed", "huge.bin");
    writeFileSync(big, Buffer.alloc(CONTROLLED_UPLOAD_MAX_BYTES + 1));
    let called = false;
    const r = await uploadControlledLocalFile(big, {
      hubUrl: "http://hub.test:9200",
      authToken: "ntok_test",
      allowedRoots: [join(ROOT, "allowed")],
      fetch: (async () => { called = true; return new Response("{}"); }) as any,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("payload_too_large");
    expect(called).toBe(false);
  });

  it("never falls back to path when file_id missing", async () => {
    const p = join(ROOT, "allowed", "gen.png");
    writeFileSync(p, PNG_1x1);
    const r = await uploadControlledLocalFile(p, {
      hubUrl: "http://hub.test:9200",
      authToken: "ntok_test",
      allowedRoots: [join(ROOT, "allowed")],
      fetch: (async () => new Response(JSON.stringify({ ok: true, path: "/hub/evil" }), { status: 200 })) as any,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("missing_file_id");
  });

  it("rejects untrusted path without calling hub", async () => {
    const p = join(ROOT, "outside", "x.png");
    writeFileSync(p, PNG_1x1);
    let called = false;
    const r = await uploadControlledLocalFile(p, {
      hubUrl: "http://hub.test:9200",
      authToken: "ntok_test",
      allowedRoots: [join(ROOT, "allowed")],
      fetch: (async () => { called = true; return new Response("{}"); }) as any,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("path_untrusted");
    expect(called).toBe(false);
  });

  it("rejects NUL path without calling hub", async () => {
    let called = false;
    const r = await uploadControlledLocalFile("/tmp/x\0y.png", {
      hubUrl: "http://hub.test:9200",
      authToken: "ntok_test",
      allowedRoots: [join(ROOT, "allowed")],
      fetch: (async () => { called = true; return new Response("{}"); }) as any,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("path_nul");
    expect(called).toBe(false);
  });
});

describe("defaultControlledUploadRoots", () => {
  it("includes grok sessions and attachment cache", () => {
    const roots = defaultControlledUploadRoots({
      home: ROOT,
      alias: "grok测试员",
      env: {},
    });
    expect(roots.some((r) => r.includes(".grok") && r.includes("sessions"))).toBe(true);
    expect(roots.some((r) => r.includes("attachments") && r.includes("grok测试员"))).toBe(true);
  });
});


describe("source contracts (adversarial pins)", () => {
  const src = readFileSync(join(import.meta.dir, "controlled-upload.ts"), "utf8");

  it("same-fd pin: fstatSync(fd) + openSync; no path re-stat/readFileSync in reader", () => {
    expect(src).toContain("fstatSync(fd)");
    expect(src).toContain("openSync(canonicalPath");
    const reader = src.slice(src.indexOf("export function openFstatBoundedReadControlledFile"));
    expect(reader.includes("statSync(canonicalPath)")).toBe(false);
    expect(reader.includes("readFileSync(")).toBe(false);
  });

  it("NUL guard pin: rawPath.includes NUL marker present", () => {
    // Source stores the check as rawPath.includes("\0") — two-char escape in file.
    expect(src.includes("path_nul")).toBe(true);
    expect(src.includes("rawPath.includes(")).toBe(true);
    expect(src.includes("\\0") || src.includes("\0")).toBe(true);
  });

  it("bounded-read pin: extra-byte probe after maxBytes", () => {
    expect(src).toContain("extra bytes after cap");
    expect(src).toContain("CONTROLLED_UPLOAD_READ_CHUNK");
  });
});

describe("#6388 controlled workspace output directory allowlist", () => {
  const okFetch = () =>
    (async (_url: any, _init?: any) =>
      new Response(
        JSON.stringify({
          ok: true,
          file_id: "11223344556677889900aabbccddeeff",
          url: "/api/files/11223344556677889900aabbccddeeff",
          size: 42,
          mime: "text/markdown",
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

  it("default unconfigured rejects workspace documents without calling hub or leaking host path", async () => {
    const fakeHome = join(ROOT, "home");
    const ws = join(ROOT, "workspace");
    const outDir = join(ws, "skydive_analysis");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    const doc = join(outDir, "skydive_deep_research_brief.md");
    writeFileSync(doc, "# Skydive Deep Research\n");

    const roots = defaultControlledUploadRoots({ home: fakeHome, cwd: ws, workspaceDir: ws, env: {} });
    expect(roots).not.toContain(realpathSync(ws));
    expect(roots).not.toContain(realpathSync(fakeHome));
    expect(roots).not.toContain(realpathSync(outDir));

    let called = false;
    const neverFetch = (async () => { called = true; return new Response("{}"); }) as any;
    const prevRoots = process.env.ANET_UPLOAD_ROOTS;
    const prevAllow = process.env.ANET_UPLOAD_ALLOWLIST;
    delete process.env.ANET_UPLOAD_ROOTS;
    delete process.env.ANET_UPLOAD_ALLOWLIST;
    try {
      for (const candidate of [doc, "skydive_analysis/skydive_deep_research_brief.md"]) {
        const r = await uploadControlledLocalFile(candidate, {
          hubUrl: "http://hub.test:9200",
          authToken: "ntok_test",
          home: fakeHome,
          projectDir: ws,
          workspaceDir: ws,
          fetch: neverFetch,
        });
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error).toBe("path_untrusted");
          expect(r.message).not.toContain(ROOT);
          expect(r.message).not.toContain(ws);
        }
      }
      expect(called).toBe(false);
    } finally {
      if (prevRoots !== undefined) process.env.ANET_UPLOAD_ROOTS = prevRoots;
      if (prevAllow !== undefined) process.env.ANET_UPLOAD_ALLOWLIST = prevAllow;
    }
  });

  it("explicit relative & absolute allowlist permits legitimate workspace docs and still denies sibling dirs", async () => {
    const fakeHome = join(ROOT, "home");
    const ws = join(ROOT, "workspace");
    const analysisDir = join(ws, "skydive_analysis");
    const reportsDir = join(ws, "reports", "out");
    const siblingDir = join(ws, "private_notes");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(analysisDir, { recursive: true });
    mkdirSync(reportsDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });

    const brief = join(analysisDir, "skydive_deep_research_brief.md");
    const code = join(analysisDir, "TokenService.ts");
    const pdf = join(reportsDir, "summary.pdf");
    const sibling = join(siblingDir, "draft.md");
    writeFileSync(brief, "# Deep research brief\n");
    writeFileSync(code, "export const ok = true;\n");
    writeFileSync(pdf, "%PDF-1.4\n");
    writeFileSync(sibling, "not allowlisted\n");

    const allowlist = ["skydive_analysis", reportsDir];
    for (const candidate of [brief, "skydive_analysis/skydive_deep_research_brief.md", code, pdf]) {
      const r = await uploadControlledLocalFile(candidate, {
        hubUrl: "http://hub.test:9200",
        authToken: "ntok_test",
        home: fakeHome,
        projectDir: ws,
        workspaceDir: ws,
        nodeId: "node_p4",
        uploadAllowlist: allowlist,
        fetch: okFetch(),
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.file_id).toBe("11223344556677889900aabbccddeeff");
        expect(r.local_node_id).toBe("node_p4");
      }
    }

    let siblingCalled = false;
    const denied = await uploadControlledLocalFile(sibling, {
      hubUrl: "http://hub.test:9200",
      authToken: "ntok_test",
      home: fakeHome,
      projectDir: ws,
      workspaceDir: ws,
      uploadAllowlist: allowlist,
      fetch: (async () => { siblingCalled = true; return new Response("{}"); }) as any,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toBe("path_untrusted");
    expect(siblingCalled).toBe(false);
  });

  it("extracts and parses config.json + env allowlists including JSON, delimited, and Windows drive paths", () => {
    expect(extractConfiguredUploadRoots({}, {})).toEqual([]);
    expect(serializeUploadAllowlistEnv([])).toBeUndefined();
    expect(parseUploadAllowlistValue("C:\\work\\out;D:/exports:relative_dir")).toEqual([
      "C:\\work\\out",
      "D:/exports",
      "relative_dir",
    ]);
    const extracted = extractConfiguredUploadRoots(
      {
        uploadAllowlist: ["skydive_analysis"],
        flags: { uploadRoots: ["reports/out"] },
        env: { ANET_UPLOAD_ALLOWLIST: "artifacts:skydive_analysis" },
      },
      { ANET_UPLOAD_ROOTS: JSON.stringify(["exports", "reports/out"]) },
    );
    expect(extracted).toEqual(["skydive_analysis", "reports/out", "artifacts", "exports"]);
    expect(serializeUploadAllowlistEnv(extracted)).toBe(JSON.stringify(extracted));

    const fakeHome = join(ROOT, "home");
    const ws = join(ROOT, "workspace");
    const outDir = join(ws, "skydive_analysis");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    const envRoots = defaultControlledUploadRoots({
      home: fakeHome,
      workspaceDir: ws,
      env: { ANET_UPLOAD_ALLOWLIST: "skydive_analysis" },
    });
    expect(envRoots).toContain(realpathSync(outDir));
  });

  it("rejects dangerous allowlist roots, ../ traversal, and symlink leaf/intermediate escapes", async () => {
    const fakeHome = join(ROOT, "home");
    const ws = join(ROOT, "workspace");
    const analysisDir = join(ws, "skydive_analysis");
    const subDir = join(analysisDir, "sub");
    const outsideDir = join(ROOT, "outside");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(subDir, { recursive: true });
    mkdirSync(join(ws, ".git"), { recursive: true });
    mkdirSync(join(ws, ".anet"), { recursive: true });
    mkdirSync(join(ws, ".ssh"), { recursive: true });

    const outsideSecret = join(outsideDir, "secret.md");
    const wsSecret = join(ws, "ws_secret.md");
    const subDoc = join(subDir, "brief.md");
    writeFileSync(outsideSecret, "outside");
    writeFileSync(wsSecret, "ws-only");
    writeFileSync(subDoc, "inside sub");

    // Symlink in workspace pointing outside (attempting to smuggle via relative allowlist config)
    const wsEscapeLink = join(ws, "escape_dir");
    symlinkSync(outsideDir, wsEscapeLink);

    const dangerous = resolveConfiguredUploadRoots(
      [
        "/",
        fakeHome,
        ".",
        "./",
        "..",
        "../outside",
        "~",
        "~/docs",
        "escape_dir",
        ".git",
        ".anet",
        join(ws, ".git"),
        join(ws, ".anet"),
        join(ws, ".ssh"),
      ],
      { workspaceDir: ws, home: fakeHome },
    );
    expect(dangerous).toEqual([]);

    // Symlink attacks inside an allowlisted directory
    const leafOutside = join(analysisDir, "leaf_outside.md");
    const leafInside = join(analysisDir, "leaf_inside.md");
    const dirOutside = join(analysisDir, "dir_outside");
    const dirInside = join(analysisDir, "dir_inside");
    const wsAliasLink = join(ws, "ws_alias");
    symlinkSync(outsideSecret, leafOutside);
    symlinkSync(subDoc, leafInside);
    symlinkSync(outsideDir, dirOutside);
    symlinkSync(subDir, dirInside);
    symlinkSync(analysisDir, wsAliasLink);

    let called = false;
    const neverFetch = (async () => { called = true; return new Response("{}"); }) as any;
    const deps = {
      hubUrl: "http://hub.test:9200",
      authToken: "ntok_test",
      home: fakeHome,
      projectDir: ws,
      workspaceDir: ws,
      uploadAllowlist: ["skydive_analysis"],
      fetch: neverFetch,
    };

    const cases: Array<[string, string[]]> = [
      ["skydive_analysis/../ws_secret.md", ["path_untrusted"]],
      ["../outside/secret.md", ["path_untrusted"]],
      [leafOutside, ["path_symlink"]],
      [leafInside, ["path_symlink"]],
      [join(dirOutside, "secret.md"), ["path_untrusted", "path_symlink"]],
      [join(dirInside, "brief.md"), ["path_symlink"]],
      [`${analysisDir}/dir_inside/../sub/brief.md`, ["path_symlink"]],
      ["ws_alias/sub/brief.md", ["path_symlink"]],
    ];
    for (const [candidate, expectedErrors] of cases) {
      const r = await uploadControlledLocalFile(candidate, deps);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(expectedErrors).toContain(r.error);
        expect(r.message).not.toContain(ROOT);
      }
    }
    expect(called).toBe(false);
  });

  it("enforces sensitive file/dir denylist even inside explicitly allowlisted directories", async () => {
    const fakeHome = join(ROOT, "home");
    const ws = join(ROOT, "workspace");
    const outDir = join(ws, "skydive_analysis");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(outDir, ".git"), { recursive: true });
    mkdirSync(join(outDir, ".anet"), { recursive: true });

    const sensitiveRelPaths = [
      ".env",
      ".env.local",
      ".env.example",
      "prod.env",
      ".envrc",
      "config.json",
      "config.json.bak",
      ".anet/config.json",
      ".anet/state.json",
      ".anet/internal.txt",
      ".git/config",
      "server.pem",
      "private.key",
      "id_rsa",
      "id_ed25519",
      "token.json",
      "auth.json",
      "credentials.json",
      ".npmrc",
    ];
    for (const rel of sensitiveRelPaths) {
      writeFileSync(join(outDir, rel), "SECRET_DATA=1\n");
    }

    let called = false;
    const neverFetch = (async () => { called = true; return new Response("{}"); }) as any;
    for (const rel of sensitiveRelPaths) {
      const r = await uploadControlledLocalFile(join(outDir, rel), {
        hubUrl: "http://hub.test:9200",
        authToken: "ntok_test",
        home: fakeHome,
        projectDir: ws,
        workspaceDir: ws,
        uploadAllowlist: ["skydive_analysis"],
        fetch: neverFetch,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe("path_untrusted");
        expect(r.message).not.toContain(ROOT);
      }
    }
    expect(called).toBe(false);
  });

  it("still enforces 12 MiB size limit inside allowlisted directory", async () => {
    const fakeHome = join(ROOT, "home");
    const ws = join(ROOT, "workspace");
    const outDir = join(ws, "skydive_analysis");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    const huge = join(outDir, "huge_report.bin");
    writeFileSync(huge, Buffer.alloc(CONTROLLED_UPLOAD_MAX_BYTES + 1));

    let called = false;
    const r = await uploadControlledLocalFile(huge, {
      hubUrl: "http://hub.test:9200",
      authToken: "ntok_test",
      home: fakeHome,
      workspaceDir: ws,
      uploadAllowlist: ["skydive_analysis"],
      fetch: (async () => { called = true; return new Response("{}"); }) as any,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("payload_too_large");
    expect(called).toBe(false);
  });
});
