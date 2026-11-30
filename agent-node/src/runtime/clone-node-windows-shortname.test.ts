import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { claudeTranscriptPath, copySessionTranscript, verifyCloneSource } from "./clone-node.js";
import { assertClonePath } from "./clone-source-proof.js";
import { checkNativeForkSession } from "./clone-native-session-fixture.js";

const id = "node_shortname_fixture";
const session = "11111111-2222-4333-8444-555555555555";
const win = test.skipIf(process.platform !== "win32");

function scratch(use: (root: string) => void) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "clone83-"));
  try { use(root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function shortName(root: string, name: "LongWorkdirFixture" | "OtherDirectoryFixture"): string | undefined {
  const path = execFileSync("cmd.exe", ["/d", "/c", `for %I in (${name}) do @echo %~sI`], {
    cwd: root, encoding: "utf8", windowsVerbatimArguments: true,
  }).trim();
  const short = basename(path);
  if (short.toLowerCase() === name.toLowerCase()) return undefined;
  expect(short).toMatch(/^[A-Z0-9_~]+~[0-9]+$/i);
  return join(root, short);
}

function seed(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, { mode: 0o600 });
}

const nodeDir = (path: string) => join(path, ".anet", "nodes", "source");
const config = (path: string) => seed(join(nodeDir(path), "config.json"), JSON.stringify({ node_id: id, session }));
const register = (root: string, workdir: string, profile: string) => seed(join(root, ".anet", "child-workdirs.json"),
  JSON.stringify({ source: { adopted: true, node_id: id, workdir, nodeDir: profile } }));

for (const archive of ["canonical", "registered"] as const) for (const policy of ["share_source", "new_empty"] as const) {
  win(`B5 native cwd: ${archive} ${policy}`, async () => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), "clone83-cwd-"));
    try {
      const workdir = join(root, "LongWorkdirFixture");
      mkdirSync(workdir);
      const short = shortName(root, "LongWorkdirFixture");
      if (!short) {
        console.log(`[B5 native cwd] NOT_RUN ${archive} ${policy}: scratch volume did not generate an 8.3 name`);
        return;
      }
      const canonical = realpathSync.native(workdir);
      expect(realpathSync.native(short)).toBe(canonical);
      await checkNativeForkSession(root, canonical, short, archive, policy);
      console.log(`[B5 native cwd] PASS ${archive} ${policy}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

win("B5 native: real 8.3 aliases select canonical paths and copy session bytes", () => scratch(root => {
  const workdir = join(root, "LongWorkdirFixture"), other = join(root, "OtherDirectoryFixture");
  config(workdir);
  config(other);
  const short = shortName(root, "LongWorkdirFixture");
  const otherShort = shortName(root, "OtherDirectoryFixture");
  if (!short || !otherShort) {
    console.log("[B5 native] NOT_RUN: scratch volume did not generate 8.3 names");
    return;
  }
  const canonical = realpathSync.native(workdir);
  expect(realpathSync.native(short)).toBe(canonical);
  const a = lstatSync(short, { bigint: true }), b = lstatSync(canonical, { bigint: true });
  expect(a.ino).not.toBe(0n);
  expect([a.dev, a.ino, a.isSymbolicLink(), a.isDirectory()]).toEqual([b.dev, b.ino, false, true]);
  register(root, short, nodeDir(short));
  const verified = verifyCloneSource(root, "source", id);
  expect(verified.workdir).toBe(canonical);
  expect(verified.nodeDir).toBe(realpathSync.native(nodeDir(workdir)));
  const history = '{"type":"user","marker":"B5 native fixture"}\n';
  const home = realpathSync.native(root), target = join(root, "target");
  seed(claudeTranscriptPath(home, canonical, session), history);
  expect(copySessionTranscript({ runtime: "claude-agent-sdk", sessionId: session, home,
    sourceWorkdir: verified.workdir, sourceNodeDir: verified.nodeDir,
    targetWorkdir: target, targetNodeDir: join(target, ".anet", "nodes", "forked") })).toBe(true);
  expect(readFileSync(claudeTranscriptPath(home, target, session), "utf8")).toBe(history);
  console.log("[B5 native] PASS real 8.3 path and session bytes");

  register(root, short, nodeDir(otherShort));
  expect(() => verifyCloneSource(root, "source", id)).toThrow("source_path_unsafe");
  console.log("[B5 native] PASS wrong short-name directory rejected");
}));

win("B5 native: reject mismatched canonical identity, junction ancestors and unsafe path syntax", () => scratch(root => {
  const source = join(root, "source"), other = join(root, "other");
  config(source);
  config(other);
  const original = realpathSync.native;
  const lookup = spyOn(realpathSync, "native").mockImplementation(((path: string, ...args: any[]) =>
    path === source ? other : (original as (...args: any[]) => any)(path, ...args)) as typeof original);
  try { expect(() => assertClonePath(source, true)).toThrow("source_path_unsafe"); }
  finally { lookup.mockRestore(); }
  const junction = join(root, "junction");
  symlinkSync(source, junction, "junction");
  try {
    expect(lstatSync(junction).isSymbolicLink()).toBe(true);
    register(root, source, nodeDir(junction));
    expect(() => verifyCloneSource(root, "source", id)).toThrow("source_path_unsafe");
  } finally { rmdirSync(junction); }
  for (const path of [source + ":data", source + ".", source + " ", join(root, "NUL.txt"), "\\\\server\\share\\folder", "\\\\?\\" + source]) {
    expect(() => assertClonePath(path, true)).toThrow("source_path_unsafe");
  }
  console.log("[B5 native] PASS junction, mismatched identity and unsafe syntax rejected");
}));
