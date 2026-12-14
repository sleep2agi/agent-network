import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { listNodeFiles, readNodeFile, normalizeNodeRelPath, secretReasonFor } from "../src/node-files.mjs";

test("project folder list hides secrets and skips node_modules", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "anet-files-"));
  try {
    await writeFile(path.join(root, "hello.txt"), "hello");
    await writeFile(path.join(root, ".env"), "SECRET=1");
    await mkdir(path.join(root, "sub"));
    await writeFile(path.join(root, "sub", "private.pem"), "PRIVATE");
    await mkdir(path.join(root, "node_modules"));
    await writeFile(path.join(root, "node_modules", "index.js"), "x");
    const out = await listNodeFiles(root, "");
    assert.equal(out.path, "");
    assert.equal(out.total, 4);
    assert.equal(out.entries.find((e) => e.name === "hello.txt").type, "file");
    assert.equal(out.entries.find((e) => e.name === ".env").hidden_reason, "secret");
    assert.equal(out.entries.find((e) => e.name === "node_modules").hidden_reason, "skipped");
    assert.equal(out.entries.find((e) => e.name === "node_modules").no_descend, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project file read returns text but never secret content", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "anet-files-"));
  try {
    await writeFile(path.join(root, "hello.txt"), "hello");
    await writeFile(path.join(root, ".env"), "SECRET=1");
    const text = await readNodeFile(root, "hello.txt");
    assert.equal(text.kind, "text");
    assert.equal(text.content, "hello");
    const secret = await readNodeFile(root, ".env");
    assert.equal(secret.kind, "secret");
    assert.equal(secret.content, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("path traversal and absolute paths are rejected", () => {
  assert.throws(() => normalizeNodeRelPath("../outside"), /\.\./);
  assert.throws(() => normalizeNodeRelPath("/etc/passwd"), /relative/);
  assert.throws(() => normalizeNodeRelPath("a\\b"), /backslash/);
  assert.equal(secretReasonFor(".aws/credentials"), "secret");
  assert.equal(secretReasonFor(".dsh/.credentials.yaml"), "secret");
});

test("symlink escaping the workdir is not followed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "anet-files-"));
  const outside = await mkdtemp(path.join(tmpdir(), "anet-outside-"));
  try {
    await writeFile(path.join(outside, "secret.txt"), "outside");
    await symlink(path.join(outside, "secret.txt"), path.join(root, "escape"));
    const listed = await listNodeFiles(root, "");
    assert.equal(listed.entries.find((e) => e.name === "escape").link_type, null);
    await assert.rejects(() => readNodeFile(root, "escape"), /outside the work dir/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
