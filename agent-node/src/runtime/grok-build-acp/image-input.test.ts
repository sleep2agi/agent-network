import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGrokAcpTurn } from "./runtime";
import { createGrokWarmSessionManager } from "./warm-session";
import { resolveAttachmentToLocalPath } from "../fetch-attachment";
import { appendReadableAttachmentPaths, type GrokImageInput } from "../readable-attachment-prompt";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFgAI/ScLxtQAAAABJRU5ErkJggg==", "base64");
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const MiB = 1024 * 1024;

describe("#57 negotiated Grok image blocks", () => {
  let cwd: string, root: string, binary: string;
  beforeEach(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), "grok-image-")));
    root = join(cwd, ".anet", "local-attachments");
    mkdirSync(root, { recursive: true });
    binary = join(cwd, "fake-grok");
    writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const record = __dirname + "/wire";
const caps = image => ({agentCapabilities:{promptCapabilities:{image}}});
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line);
  let result = {};
  if (method === "initialize") {
    const flag = JSON.parse(fs.readFileSync(__dirname + "/flag", "utf8"));
    result = {...caps(flag === null ? undefined : flag), authMethods:[{id:"cached_token"}]};
  }
  if (method === "session/new") result = {sessionId:"s", ...caps(true), availableModels:["grok"]};
  if (method === "session/prompt") {
    const blocks = params.prompt.map(b => b.type === "text" ? b : {
      type:b.type, mimeType:b.mimeType,
      sha:require("node:crypto").createHash("sha256").update(Buffer.from(b.data,"base64")).digest("hex")
    });
    fs.writeFileSync(record, JSON.stringify(blocks));
    result = {stopReason:"end_turn"};
  }
  if (id != null) console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
});
`, { mode: 0o755 });
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  function image(name: string, bytes = png, mime = "image/png"): GrokImageInput {
    const localPath = join(root, name);
    writeFileSync(localPath, bytes);
    return { root, mime, file: { ok: true, source: "local", cached: true, localPath, bytes: bytes.length } };
  }

  async function wire(images: GrokImageInput[], flag: unknown = true, prompt = "inspect", warm = false) {
    const warmSession = warm ? createGrokWarmSessionManager({ idleTtlMs: 60000 }) : undefined;
    const opts = { binary, cwd, warmSession, drainMs: 0, timeoutMs: 5000 };
    writeFileSync(join(cwd, "flag"), JSON.stringify(flag));
    try {
      if (warm) await runGrokAcpTurn({ ...opts, prompt: "prime" });
      const turn = await runGrokAcpTurn({ ...opts, images, prompt, sessionId: warm ? "s" : undefined });
      if (warm) expect(turn.reusedWarmSession).toBe(true);
      return JSON.parse(readFileSync(join(cwd, "wire"), "utf8"));
    } finally {
      await warmSession?.close("test");
    }
  }

  for (const warm of [false, true]) {
    test("authorized local resolver, no repeated paths or bytes, warm=" + warm, async () => {
      const a = image("pic.png");
      const file = await resolveAttachmentToLocalPath({
        type: "image", local_rel_path: ".anet/local-attachments/pic.png", local_node_id: "n", local_only: true,
      }, { hubUrl: "", authToken: "", cacheDir: cwd, projectDir: cwd, nodeId: "n", trustedLocalAttachmentSender: true });
      if (!file.ok) throw new Error(file.code);
      const text = appendReadableAttachmentPaths("inspect", [join(root, "doc.pdf")]);
      expect(await wire([{ ...a, file }, a, image("copy.png")], true, text, warm)).toEqual([
        { type: "text", text }, { type: "image", mimeType: "image/png", sha: hash(png) },
      ]);
    });
    for (const flag of [false, null, "true"]) {
      test("initialize " + flag + " cannot be overridden by session metadata, warm=" + warm, async () => {
        const blocks = await wire([image("a.png")], flag, "inspect", warm);
        expect(blocks).toHaveLength(1);
        expect(blocks[0].text).toContain("ACP image capability unavailable");
        expect(blocks[0].text).not.toContain(root);
      });
    }
  }

  test("allows JPEG, WebP and GIF signatures and checks the content digest", async () => {
    const inputs = [image("a.jpg", Buffer.from([255,216,255,217]), "image/jpeg"),
      image("b.webp", Buffer.from("RIFF0000WEBP"), "image/webp"),
      image("c.gif", Buffer.from("GIF89a"), "image/gif")];
    const blocks = await wire(inputs);
    expect(blocks.slice(1).map((b: any) => b.mimeType)).toEqual(inputs.map(i => i.mime));
  });

  test("bad MIME, wrong signature and stale authorized digest are omitted", async () => {
    const changed = image("changed.png");
    changed.file.version = { sha256: hash(Buffer.from("original")) };
    const blocks = await wire([image("a.svg", png, "image/svg+xml"), image("fake.png", Buffer.from("not png")), changed]);
    expect(blocks).toHaveLength(1);
    for (const reason of ["unsupported MIME", "MIME/signature mismatch", "file changed"]) {
      expect(blocks[0].text).toContain(reason);
    }
  });

  test("outside, traversal, symlink and hardlink paths fail closed", async () => {
    const base = image("a.png");
    const outside = join(cwd, "secret.png");
    writeFileSync(outside, png);
    symlinkSync(outside, join(root, "link"));
    linkSync(outside, join(root, "hard"));
    const paths = [outside, root + "/../../secret.png", join(root, "link"), join(root, "hard")];
    const blocks = await wire(paths.map(localPath => ({ ...base, file: { ...base.file, localPath } })));
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).toContain("untrusted");
    expect(blocks[0].text).not.toContain(cwd);
  });

  test("rejects parent symlink and unreadable image", async () => {
    const a = image("denied.png");
    chmodSync(a.file.localPath, 0);
    symlinkSync(cwd, join(root, "sub"), "dir");
    writeFileSync(join(cwd, "outside.png"), png);
    const blocks = await wire([a, { ...a, file: { ...a.file, localPath: join(root, "sub/outside.png") } }]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).toContain("untrusted");
    expect(blocks[0].text).toContain("unreadable");
  });

  test("count and single-image limits", async () => {
    const blocks = await wire(Array.from({ length: 5 }, (_, i) => image(i + ".png", Buffer.concat([png, Buffer.from([i])]))));
    expect(blocks).toHaveLength(5);
    expect(blocks[0].text).toContain("over 4 images");
    const huge = await wire([image("big.png", Buffer.alloc(4 * MiB + 1))]);
    expect(huge).toHaveLength(1);
    expect(huge[0].text).toContain("4 MiB per image");
  });

  test("total cap admits exactly 8 MiB, rejects next image", async () => {
    const large = (i: number) => image(i + ".png", Buffer.concat([png, Buffer.alloc(4 * MiB - png.length, i)]));
    const blocks = await wire([large(1), large(2), image("extra.png")]);
    expect(blocks).toHaveLength(3);
    expect(blocks[0].text).toContain("8 MiB total");
  });
});
