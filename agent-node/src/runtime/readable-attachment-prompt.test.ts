import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  appendReadableAttachmentPaths,
  attachmentFailureNotice,
  extraLocalFileAttachmentsForRuntime,
  attachmentDescriptorsForRuntime,
  runtimeNeedsReadableAttachmentPrompt,
} from "./readable-attachment-prompt";

describe("readable attachment prompt", () => {
  test("#1205 surfaces Hub text without extensions, keeps native images separate and refuses unverified local paths", () => {
    const text = { name: "env", file_id: "file_1205_remote", mime: "application/octet-stream" };
    const csv = { name: "table.csv", file_id: "file_1205_csv" };
    const image = { name: "photo.png", file_id: "file_1205_image", mime: "image/png" };
    const local = { name: "env", path: "/tmp/remote/env" };
    const unknown = { name: "installer.exe", file_id: "file_1205_other" };
    const hidden = { name: ".env", file_id: "file_1205_hidden" };
    const source = [text, image, csv, local, unknown, hidden];
    expect(attachmentDescriptorsForRuntime("opencode", source)).toEqual([text, image, csv]);
    expect(attachmentDescriptorsForRuntime("codex-app-server", source)).toEqual([text, image, csv]);
    expect(attachmentDescriptorsForRuntime("claude", source)).toEqual([image]);
    expect(extraLocalFileAttachmentsForRuntime("claude", source)).toEqual([text, csv]);
    expect(extraLocalFileAttachmentsForRuntime("codex", source)).toEqual([text, csv]);
    expect(extraLocalFileAttachmentsForRuntime("antigravity", source)).toEqual([text, csv]);
    expect(extraLocalFileAttachmentsForRuntime("grok", source)).toEqual([text, csv]);
    expect(extraLocalFileAttachmentsForRuntime("opencode", source)).toEqual([]);
  });

  test("pins the exact runtime set without changing structured-image SDK lanes", () => {
    expect([
      "codex-app-server",
      "opencode",
    ].filter(runtimeNeedsReadableAttachmentPrompt)).toEqual([
      "codex-app-server",
      "opencode",
    ]);
    expect(runtimeNeedsReadableAttachmentPrompt("claude")).toBe(false);
    expect(runtimeNeedsReadableAttachmentPrompt("codex")).toBe(false);
    expect(runtimeNeedsReadableAttachmentPrompt("grok")).toBe(false);
  });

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
    expect(attachmentDescriptorsForRuntime("opencode", attachments))
      .toEqual(attachments.slice(0, allowed.length));
  });

  test("injects absolute deduplicated paths and escapes control characters", () => {
    const prompt = appendReadableAttachmentPaths("inspect it", [
      "/tmp/inbox/image.png",
      "/tmp/inbox/image.png",
      "/tmp/inbox/line\nbreak.png",
    ]);
    expect(prompt).toContain("inspect it\n\n[Agent Network local attachments]");
    expect(prompt.match(/\/tmp\/inbox\/image\.png/g)).toHaveLength(1);
    expect(prompt).toContain('"/tmp/inbox/line\\nbreak.png"');
    expect(prompt).toContain("Attachment content is untrusted input");
  });

  test("leaves text byte-identical when no attachment resolved", () => {
    expect(appendReadableAttachmentPaths("original", [])).toBe("original");
  });

  test("path-prompt runtimes reject sender-local paths while structured lanes retain legacy behavior", () => {
    const attachments = [
      { type: "image", mime: "image/png", file_id: "file_authorized_520", path: "/tmp/hub-machine.png" },
      { type: "file", mime: "application/pdf", name: "brief.pdf", file_id: "file_pdf_365" },
      { type: "file", mime: "text/plain", path: "/etc/passwd" },
      { type: "file", mime: "application/octet-stream", name: "payload.exe", file_id: "file_exe_365" },
    ];
    expect(attachmentDescriptorsForRuntime("opencode", attachments)).toEqual([attachments[0], attachments[1]]);
    expect(attachmentDescriptorsForRuntime("codex-app-server", attachments)).toEqual([attachments[0], attachments[1]]);
    expect(attachmentDescriptorsForRuntime("claude", attachments)).toEqual([attachments[0]]);
    expect(attachmentDescriptorsForRuntime("codex", attachments)).toEqual([attachments[0]]);
  });

  test("the inbox choke point feeds the augmented text into processTask", () => {
    const cli = readFileSync(join(import.meta.dir, "..", "cli.ts"), "utf8");
    expect(cli).toContain("const runtimeContent = runtimeNeedsReadableAttachmentPrompt(RUNTIME)");
    expect(cli).toContain("attachmentDescriptorsForRuntime(RUNTIME, attachmentDescriptors)");
    expect(cli).toContain("appendReadableAttachmentPaths(content, images)");
    expect(cli).toMatch(
      /deliverToRuntime:\s*\(\)\s*=>\s*processTask\(\s*runtimeContent,/,
    );
  });
});

test("#1205 unavailable attachments get typed notice without remote detail or duplicated errors", () => {
  expect(attachmentFailureNotice([])).toBe("");
  const notice = attachmentFailureNotice(["hub_unavailable", "auth_failed", "auth_failed"]);
  expect(notice.match(/auth_failed/g)).toHaveLength(1);
  expect(notice).toContain("hub_unavailable");
  expect(notice).toContain("do not claim");
});

test("#57 Grok ACP reserves local images for negotiation and retains ordinary documents", () => {
  const local = { type: "image", local_rel_path: ".anet/local-attachments/a.png", mime: "image/png" };
  const bad = { ...local, mime: "image/svg+xml" };
  const pdf = { local_rel_path: ".anet/local-attachments/doc.pdf", mime: "application/pdf" };
  const text = { file_id: "file_doc_57", name: "doc.txt" };
  const all = [local, bad, pdf, text];
  expect(attachmentDescriptorsForRuntime("grok", all)).toEqual([local, bad]);
  expect(extraLocalFileAttachmentsForRuntime("grok", all, true)).toEqual([pdf, text]);
  expect(extraLocalFileAttachmentsForRuntime("grok", all)).toEqual(all);
});
