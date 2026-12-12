import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { startFakeHub } from "./fake-hub.mjs";
import { createHubClient } from "../src/hub-client.mjs";
import { resolveControlledFile } from "../src/file-delivery.mjs";
import { commhubToolSpecs } from "../src/tools.mjs";

const specsFor = (client, roots) => Object.fromEntries(
  commhubToolSpecs(client, "dsh-a", { uploadRoots: roots }).map((spec) => [spec.name, spec]),
);

test("controlled files allow the configured root and reject traversal / outside paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-commhub-upload-"));
  const outside = mkdtempSync(join(tmpdir(), "dsh-commhub-outside-"));
  try {
    const file = join(dir, "report.html");
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(file, "<h1>ok</h1>");
    writeFileSync(outsideFile, "secret");
    assert.equal(resolveControlledFile(file, [dir]).path, realpathSync(file));
    assert.equal(resolveControlledFile("report.html", [dir], dir).path, realpathSync(file));
    assert.throws(() => resolveControlledFile(outsideFile, [dir]), /outside the configured upload roots/);
    assert.throws(() => resolveControlledFile(relative(dir, outsideFile), [dir], dir), /outside the configured upload roots/);
    assert.throws(() => resolveControlledFile(join(dir, "missing.html"), [dir]), /file not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a symlink that escapes the upload root is refused", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-commhub-link-"));
  const outside = mkdtempSync(join(tmpdir(), "dsh-commhub-link-out-"));
  try {
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "secret");
    const link = join(dir, "report.txt");
    try { symlinkSync(secret, link); } catch (error) {
      if (process.platform === "win32" && /EPERM|EACCES/.test(String(error))) { t.skip("symlink creation needs privileges on Windows"); return; }
      throw error;
    }
    assert.throws(() => resolveControlledFile(link, [dir]), /outside the configured upload roots/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("commhub_upload_file sends bytes through /api/upload with DM scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-commhub-tool-"));
  const hub = await startFakeHub();
  try {
    const file = join(dir, "report.html");
    writeFileSync(file, "<h1>hello</h1>");
    const client = createHubClient({ hub: hub.url, token: hub.token, networkId: "net_test" });
    const specs = specsFor(client, [dir]);
    const out = await specs.commhub_upload_file.handler({ path: file, name: "报告.html" });
    assert.equal(out.ok, true);
    assert.match(out.file_id, /^f/);
    assert.equal(out.name, "报告.html");
    assert.equal(out.mime, "text/html; charset=utf-8");
    assert.equal(hub.uploads.length, 1);
    assert.equal(hub.uploads[0].purpose, "dm");
    assert.equal(hub.uploads[0].network_id, "net_test");
    assert.equal(hub.uploads[0].data.toString("utf8"), "<h1>hello</h1>");
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("commhub_send_file uploads once and sends a desktop attachment to the user", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-commhub-send-file-"));
  const hub = await startFakeHub();
  try {
    const file = join(dir, "report.html");
    writeFileSync(file, "<p>report</p>");
    const client = createHubClient({ hub: hub.url, token: hub.token });
    const specs = specsFor(client, [dir]);
    const out = await specs.commhub_send_file.handler({
      path: file,
      to_username: "admin",
      title: "HTML 报告",
      message: "这是转换后的 HTML。",
    });
    assert.equal(out.ok, true);
    assert.match(out.message_id, /^dm/);
    assert.equal(out.file_id, hub.uploads[0].file_id);
    assert.equal(hub.uploads.length, 1);
    assert.equal(hub.desktopMessages.length, 1);
    const msg = hub.desktopMessages[0];
    assert.equal(msg.to_username, "admin");
    assert.equal(msg.from_session, "dsh-a");
    assert.equal(msg.message, "这是转换后的 HTML。");
    assert.deepEqual(msg.meta.attachments, [{
      type: "file",
      file_id: out.file_id,
      name: "report.html",
      mime: "text/html; charset=utf-8",
      size: 13,
    }]);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("desktop message targeting is explicit and text is length-bounded", async () => {
  const hub = await startFakeHub();
  try {
    const client = createHubClient({ hub: hub.url, token: hub.token });
    const specs = specsFor(client, [process.cwd()]);
    await assert.rejects(specs.commhub_send_desktop_message.handler({ message: "hi" }), /exactly one/);
    await assert.rejects(specs.commhub_send_desktop_message.handler({ to_username: "admin", to_user_id: "u1", message: "hi" }), /exactly one/);
    await assert.rejects(specs.commhub_send_desktop_message.handler({ to_username: "admin", message: "" }), /message is required/);
    await assert.rejects(specs.commhub_send_file.handler({ path: "x", to_username: "admin", message: "x".repeat(10_001) }), /10000-character/);
    const out = await specs.commhub_send_desktop_message.handler({ to_user_id: "u1", message: "hello" });
    assert.equal(out.delivered, true);
    assert.equal(hub.desktopMessages[0].to_user_id, "u1");
  } finally { await hub.close(); }
});
