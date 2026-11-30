import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_BODY_IDLE_TIMEOUT_MS,
  appendChannelAttachmentPaths,
  channelAttachmentCacheDir,
  downloadChannelAttachments,
  downloadChannelImageAttachments,
  readableAttachmentsFromInbox,
} from "./channel-attachments";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Claude channel attachments", () => {
  test("pins the readable extension allowlist as an exact value set", () => {
    const allowed = [
      ".bmp", ".csv", ".docx", ".gif", ".jpeg", ".jpg", ".json",
      ".md", ".pdf", ".png", ".txt", ".webp",
    ];
    const attachments = [
      ...allowed.map((extension, index) => ({
        type: "file",
        file_id: `file_allowed_${index}`,
        name: `attachment${extension}`,
        mime: "application/octet-stream",
      })),
      { type: "file", file_id: "file_near_pdfx", name: "attachment.pdfx", mime: "application/octet-stream" },
      { type: "file", file_id: "file_near_exe", name: "attachment.txt.exe", mime: "application/octet-stream" },
    ];
    expect(readableAttachmentsFromInbox({ meta: { attachments } }))
      .toEqual(attachments.slice(0, allowed.length));
  });

  test("cache roots are alias-isolated even for path-shaped aliases", () => {
    const root = "/tmp/channel-cache-root";
    const first = channelAttachmentCacheDir(root, "owner-a");
    const second = channelAttachmentCacheDir(root, "owner-b");
    const hostile = channelAttachmentCacheDir(root, "../../escape");
    expect(first).not.toBe(second);
    expect(first.startsWith(`${root}/.anet/cache/attachments/channel/`)).toBe(true);
    expect(hostile.startsWith(`${root}/.anet/cache/attachments/channel/`)).toBe(true);
    expect(hostile).not.toContain("../");
  });

  test("downloads an authenticated Dashboard PNG and surfaces an owner-local Read path", async () => {
    const root = mkdtempSync(join(tmpdir(), "channel-attachment-"));
    roots.push(root);
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const requests: Array<{ url: string; auth: string | null }> = [];
    const result = await downloadChannelImageAttachments({
      meta: { attachments: [{ type: "image", file_id: "file_png_520", name: "screen.png", mime: "image/png", size: png.length }] },
    }, {
      hubUrl: "http://hub.invalid/",
      authToken: "ntok_test_secret",
      cacheDir: channelAttachmentCacheDir(root, "node-b"),
      fetch: (async (input, init) => {
        requests.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
        return new Response(png, { headers: { "content-length": String(png.length), "content-type": "image/png" } });
      }) as typeof fetch,
    });

    expect(result.failures).toEqual([]);
    expect(result.paths).toHaveLength(1);
    expect(requests).toEqual([
      { url: "http://hub.invalid/api/files/file_png_520/direct", auth: "Bearer ntok_test_secret" },
      { url: "http://hub.invalid/api/files/file_png_520", auth: "Bearer ntok_test_secret" },
    ]);
    expect(existsSync(result.paths[0]!)).toBe(true);
    expect([...readFileSync(result.paths[0]!)]).toEqual([...png]);
    expect(statSync(result.paths[0]!).mode & 0o777).toBe(0o600);
    const content = appendChannelAttachmentPaths("[Dashboard 附件] image.png", result.paths);
    expect(content).toContain("[Dashboard 附件] image.png");
    expect(content).toContain(JSON.stringify(result.paths[0]));
    expect(content).toContain("Use the Read tool");
    expect(content).not.toContain("ntok_test_secret");
  });

  test("downloads an authenticated non-image file for the Read-capable channel", async () => {
    const root = mkdtempSync(join(tmpdir(), "channel-file-attachment-"));
    roots.push(root);
    const pdf = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    const result = await downloadChannelImageAttachments({
      meta: { attachments: [{ type: "file", file_id: "file_pdf_365", name: "brief.pdf", mime: "application/pdf", size: pdf.length }] },
    }, {
      hubUrl: "http://hub.invalid",
      authToken: "ntok_test",
      cacheDir: channelAttachmentCacheDir(root, "reader"),
      fetch: (async () => new Response(pdf, {
        headers: { "content-length": String(pdf.length), "content-type": "application/pdf" },
      })) as typeof fetch,
    });

    expect(result.failures).toEqual([]);
    expect(result.paths).toHaveLength(1);
    expect(result.paths[0]).toEndWith(".pdf");
    expect([...readFileSync(result.paths[0]!)]).toEqual([...pdf]);
    expect(statSync(result.paths[0]!).mode & 0o777).toBe(0o600);
  });

  test("does not fetch or inject a non-allowlisted file type", async () => {
    let fetches = 0;
    const result = await downloadChannelImageAttachments({
      meta: { attachments: [{ type: "file", file_id: "file_exe_365", name: "payload.exe", mime: "application/octet-stream" }] },
    }, {
      hubUrl: "http://hub.invalid",
      authToken: "ntok_test",
      cacheDir: "/tmp/test365-unsupported",
      fetch: (async () => { fetches++; return new Response("bad"); }) as typeof fetch,
    });
    expect(fetches).toBe(0);
    expect(result.paths).toEqual([]);
  });

  test("download failure preserves the original text and exposes no token", async () => {
    const root = mkdtempSync(join(tmpdir(), "channel-attachment-fail-"));
    roots.push(root);
    const result = await downloadChannelImageAttachments({
      meta_json: JSON.stringify({ attachments: [{ type: "image", file_id: "file_missing_520", mime: "image/png" }] }),
    }, {
      hubUrl: "http://hub.invalid",
      authToken: "ntok_must_not_leak",
      cacheDir: channelAttachmentCacheDir(root, "owner"),
      fetch: (async () => new Response("missing", { status: 404 })) as typeof fetch,
    });
    expect(result.paths).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.message).not.toContain("ntok_must_not_leak");
    expect(appendChannelAttachmentPaths("original dashboard text", result.paths)).toBe("original dashboard text");
  });

  // 2026-10-31 —— 401 与 403 必须给出**不同的可执行下一步**（外部复核 (a)：
  // 「把 403 统一映射成登录跳转」是真实风险；本仓旧代码两个都报 auth_failed）。
  for (const [status, wantCode, wantHint] of [
    [401, "auth_failed", "sign in again"],
    [403, "forbidden", "will not help"],
  ] as const) {
    test(`HTTP ${status} attachment refusal carries its own code and next step`, async () => {
      const root = mkdtempSync(join(tmpdir(), `channel-attachment-${status}-`));
      roots.push(root);
      const result = await downloadChannelImageAttachments({
        meta_json: JSON.stringify({ attachments: [{ type: "image", file_id: `file_denied_${status}`, mime: "image/png" }] }),
      }, {
        hubUrl: "http://hub.invalid",
        authToken: "ntok_must_not_leak",
        cacheDir: channelAttachmentCacheDir(root, "owner"),
        fetch: (async () => new Response("denied", { status })) as typeof fetch,
      });
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]?.code).toBe(wantCode);
      expect(String(result.failures[0]?.message)).toContain(wantHint);
      // 两种状态**不能**共用一个 code —— 这正是「403 被当成鉴权」的形态
      expect(result.failures[0]?.code).not.toBe(status === 401 ? "forbidden" : "auth_failed");
    });
  }

  test("rejects traversal-shaped file ids before any fetch", async () => {
    let fetches = 0;
    const result = await downloadChannelImageAttachments({
      meta: { attachments: [{ type: "image", file_id: "../../etc/passwd", mime: "image/png" }] },
    }, {
      hubUrl: "http://hub.invalid",
      authToken: "ntok_test",
      cacheDir: "/tmp/unused-channel-attachment-test",
      fetch: (async () => { fetches++; return new Response(); }) as typeof fetch,
    });
    expect(fetches).toBe(0);
    expect(result.failures[0]?.code).toBe("invalid_file_id");
  });

  test("does not trust a sender-provided local path", async () => {
    const root = mkdtempSync(join(tmpdir(), "channel-attachment-untrusted-path-"));
    roots.push(root);
    const local = join(root, "sender-controlled.png");
    Bun.write(local, "not trusted");
    let fetches = 0;
    const result = await downloadChannelImageAttachments({
      meta: { attachments: [{ type: "image", path: local, mime: "image/png" }] },
    }, {
      hubUrl: "http://hub.invalid",
      authToken: "ntok_test",
      cacheDir: join(root, "cache"),
      fetch: (async () => { fetches++; return new Response(); }) as typeof fetch,
    });
    expect(fetches).toBe(0);
    expect(result.paths).toEqual([]);
    expect(result.failures[0]?.code).toBe("no_download_identity");
  });

  // #5783: per-chunk body idle timeout prevents mid-stream hangs after response headers arrive.
  test("aborts, cancels reader, cleans temp file, and fails clearly when Hub body stalls mid-stream (#5783)", async () => {
    expect(DEFAULT_BODY_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
    const root = mkdtempSync(join(tmpdir(), "channel-attachment-idle-stall-"));
    roots.push(root);
    const cacheDir = channelAttachmentCacheDir(root, "stall-node");
    let cancelledReason: unknown = null;
    let signalAborted = false;

    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]));
        // Never enqueue another chunk and never close.
      },
      cancel(reason) {
        cancelledReason = reason ?? "cancelled";
      },
    });

    const startedAt = Date.now();
    const result = await downloadChannelAttachments({
      meta: { attachments: [{ type: "image", file_id: "file_stall_5783", name: "stall.png", mime: "image/png" }] },
    }, {
      hubUrl: "http://hub.invalid",
      authToken: "ntok_test",
      cacheDir,
      fetchTimeoutMs: 2_000,
      bodyIdleTimeoutMs: 40,
      fetch: (async (input, init) => {
        const url = String(input);
        if (url.endsWith("/direct")) return new Response("not found", { status: 404 });
        init?.signal?.addEventListener("abort", () => { signalAborted = true; });
        return new Response(stalledStream, { status: 200, headers: { "content-type": "image/png" } });
      }) as typeof fetch,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.paths).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.code).toBe("fetch_failed");
    expect(result.failures[0]?.message).toContain("timed out");
    expect(elapsedMs).toBeLessThan(1_000);
    expect(signalAborted).toBe(true);
    expect(cancelledReason).toBe("body_idle_timeout");
    expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([]);
  });

  test("falls back from stalled direct primary and regional fallback to Hub ?proxy=1 with zero temp residue (#5783)", async () => {
    const root = mkdtempSync(join(tmpdir(), "channel-attachment-idle-fallback-"));
    roots.push(root);
    const cacheDir = channelAttachmentCacheDir(root, "fallback-node");
    const payload = new TextEncoder().encode("recovered-from-hub-proxy-body");
    const attempts: string[] = [];
    const cancelled: string[] = [];
    const aborted: string[] = [];

    const makeStalledStream = (label: string, withFirstChunk: boolean) => new ReadableStream<Uint8Array>({
      start(controller) {
        if (withFirstChunk) controller.enqueue(new TextEncoder().encode("partial-"));
      },
      cancel() {
        cancelled.push(label);
      },
    });

    const result = await downloadChannelAttachments({
      meta: { attachments: [{ type: "file", file_id: "file_fb_5783", name: "report.txt", mime: "text/plain" }] },
    }, {
      hubUrl: "http://hub.invalid",
      authToken: "ntok_test",
      cacheDir,
      fetchTimeoutMs: 2_000,
      bodyIdleTimeoutMs: 35,
      fetch: (async (input, init) => {
        const url = String(input);
        attempts.push(url);
        if (url === "http://hub.invalid/api/files/file_fb_5783/direct") {
          return new Response(JSON.stringify({
            ok: true,
            mode: "direct",
            url: "https://primary.storage.invalid/object",
            fallback_url: "https://regional.storage.invalid/object",
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === "https://primary.storage.invalid/object") {
          init?.signal?.addEventListener("abort", () => { aborted.push("primary"); });
          return new Response(makeStalledStream("primary", true), { status: 200 });
        }
        if (url === "https://regional.storage.invalid/object") {
          init?.signal?.addEventListener("abort", () => { aborted.push("regional"); });
          return new Response(makeStalledStream("regional", false), { status: 200 });
        }
        if (url === "http://hub.invalid/api/files/file_fb_5783?proxy=1") {
          return new Response(payload, { status: 200, headers: { "content-type": "text/plain" } });
        }
        return new Response("unexpected", { status: 500 });
      }) as typeof fetch,
    });

    expect(result.failures).toEqual([]);
    expect(result.paths).toHaveLength(1);
    expect(readFileSync(result.paths[0]!, "utf8")).toBe("recovered-from-hub-proxy-body");
    expect(attempts).toEqual([
      "http://hub.invalid/api/files/file_fb_5783/direct",
      "https://primary.storage.invalid/object",
      "https://regional.storage.invalid/object",
      "http://hub.invalid/api/files/file_fb_5783?proxy=1",
    ]);
    expect(cancelled).toEqual(["primary", "regional"]);
    expect(aborted).toEqual(["primary", "regional"]);
    expect(readdirSync(cacheDir)).toEqual(["file_fb_5783.txt"]);
  });

  test("resets per-chunk idle timer on continuous slow streams whose total duration exceeds bodyIdleTimeoutMs (#5783)", async () => {
    const root = mkdtempSync(join(tmpdir(), "channel-attachment-slow-stream-"));
    roots.push(root);
    const cacheDir = channelAttachmentCacheDir(root, "slow-node");
    const parts = ["chunk-1|", "chunk-2|", "chunk-3|", "chunk-4|", "chunk-5"];

    // 5 chunks spaced 25ms apart (~125ms total) > bodyIdleTimeoutMs (70ms), but each inter-chunk gap < 70ms.
    const slowStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const part of parts) {
          await new Promise((r) => setTimeout(r, 25));
          controller.enqueue(new TextEncoder().encode(part));
        }
        controller.close();
      },
    });

    const result = await downloadChannelAttachments({
      meta: { attachments: [{ type: "file", file_id: "file_slow_5783", name: "notes.md", mime: "text/markdown" }] },
    }, {
      hubUrl: "http://hub.invalid",
      authToken: "ntok_test",
      cacheDir,
      fetchTimeoutMs: 2_000,
      bodyIdleTimeoutMs: 70,
      fetch: (async (input) => {
        if (String(input).endsWith("/direct")) return new Response("not found", { status: 404 });
        return new Response(slowStream, { status: 200, headers: { "content-type": "text/markdown" } });
      }) as typeof fetch,
    });

    expect(result.failures).toEqual([]);
    expect(result.paths).toHaveLength(1);
    expect(readFileSync(result.paths[0]!, "utf8")).toBe(parts.join(""));
    expect(readdirSync(cacheDir)).toEqual(["file_slow_5783.md"]);
  });

  test("clears all scheduled timers with zero dangling handles after both success and idle timeout (#5783)", async () => {
    const root = mkdtempSync(join(tmpdir(), "channel-attachment-timers-"));
    roots.push(root);
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      const handle = origSetTimeout((...cbArgs: any[]) => {
        activeTimers.delete(handle);
        fn(...cbArgs);
      }, ms, ...args);
      activeTimers.add(handle);
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) activeTimers.delete(handle);
      return origClearTimeout(handle);
    }) as typeof clearTimeout;

    try {
      // 1) Normal multi-chunk download leaves zero active timers.
      const okStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("part-a"));
          controller.enqueue(new TextEncoder().encode("part-b"));
          controller.close();
        },
      });
      const okRes = await downloadChannelAttachments({
        meta: { attachments: [{ type: "file", file_id: "file_tmr_ok_5783", name: "ok.txt", mime: "text/plain" }] },
      }, {
        hubUrl: "http://hub.invalid",
        authToken: "ntok_test",
        cacheDir: channelAttachmentCacheDir(root, "timer-ok"),
        fetchTimeoutMs: 5_000,
        bodyIdleTimeoutMs: 5_000,
        fetch: (async (input) => {
          if (String(input).endsWith("/direct")) return new Response("not found", { status: 404 });
          return new Response(okStream, { status: 200 });
        }) as typeof fetch,
      });
      expect(okRes.failures).toEqual([]);
      expect(okRes.paths).toHaveLength(1);
      expect(activeTimers.size).toBe(0);

      // 2) Stalled stream timeout also leaves zero active timers.
      const stallStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial"));
        },
      });
      const failRes = await downloadChannelAttachments({
        meta: { attachments: [{ type: "file", file_id: "file_tmr_fail_5783", name: "fail.txt", mime: "text/plain" }] },
      }, {
        hubUrl: "http://hub.invalid",
        authToken: "ntok_test",
        cacheDir: channelAttachmentCacheDir(root, "timer-fail"),
        fetchTimeoutMs: 5_000,
        bodyIdleTimeoutMs: 30,
        fetch: (async (input) => {
          if (String(input).endsWith("/direct")) return new Response("not found", { status: 404 });
          return new Response(stallStream, { status: 200 });
        }) as typeof fetch,
      });
      expect(failRes.paths).toEqual([]);
      expect(failRes.failures[0]?.code).toBe("fetch_failed");
      expect(activeTimers.size).toBe(0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});
