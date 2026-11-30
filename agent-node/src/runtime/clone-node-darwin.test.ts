import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeTranscriptPath, copySessionTranscript, verifyCloneSource } from "./clone-node.js";

const session = "11111111-2222-4333-8444-555555555555";
const nodeId = "node_c2_fixture";

function scratch<T>(use: (home: string) => T): T {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "clone-c2-"));
  try { return use(home); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

const skipReason = process.platform !== "darwin" ? "requires darwin" : scratch(home => {
  mkdirSync(join(home, "CaseProbe"));
  return existsSync(join(home, "caseprobe")) ? undefined : "scratch volume is case-sensitive";
});
if (skipReason) console.log(`[C2 native] SKIP: ${skipReason}`);
const native = test.skipIf(Boolean(skipReason));

function seed(path: string, content: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode });
}

native("C2 native: adopted case, Unicode and ancestor spelling", () => scratch(home => {
  const nativeRoot = join(home, "Ancestor", "中文café", ".anet", "nodes");
  const actual = join(nativeRoot, "source");
  seed(join(actual, "config.json"), JSON.stringify({ node_id: nodeId }));
  const workdir = join(home, "ancestor", "中文cafe\u0301");
  const nodeDir = join(home, "Ancestor", "中文café", ".ANET", "NODES", "source");
  const st = lstatSync(actual, { bigint: true });
  const alias = lstatSync(nodeDir, { bigint: true });
  expect([alias.dev, alias.ino, alias.isSymbolicLink()]).toEqual([st.dev, st.ino, false]);
  seed(join(home, ".anet", "child-workdirs.json"), JSON.stringify({ source: { adopted: true, workdir, nodeDir, node_id: nodeId } }));
  expect(verifyCloneSource(home, "source", nodeId).config.node_id).toBe(nodeId);
  console.log("[C2 native] PASS adopted spelling");
}));

native("C2 native: reject case-alias symlinks and different directory identities", () => scratch(home => {
  const workdir = join(home, "Project");
  const actual = join(workdir, ".anet", "nodes", "source");
  const other = join(home, "Other", "Project", ".anet", "nodes", "source");
  for (const dir of [actual, other]) seed(join(dir, "config.json"), JSON.stringify({ node_id: nodeId }));
  symlinkSync(actual, join(workdir, ".anet", "nodes", "Link"));
  symlinkSync(workdir, join(home, "AncestorLink"));
  const registry = join(home, ".anet", "child-workdirs.json");
  expect(lstatSync(actual, { bigint: true }).ino).not.toBe(lstatSync(other, { bigint: true }).ino);
  for (const [registered, nodeDir] of [[workdir, join(dirname(actual), "lINK")], [workdir, other],
    [join(home, "ancestorlink"), join(home, "ancestorlink", ".anet", "nodes", "source")]]) {
    seed(registry, JSON.stringify({ source: { adopted: true, workdir: registered, nodeDir, node_id: nodeId } }));
    expect(() => verifyCloneSource(home, "source", nodeId)).toThrow("source_path_unsafe");
  }
  expect(lstatSync(join(dirname(actual), "lINK")).isSymbolicLink()).toBe(true);
  console.log("[C2 native] PASS identity negatives");
}));

for (const runtime of ["claude-agent-sdk", "grok-build-cli"]) {
  native(`C2 native: ${runtime} canonical precedence, legacy fallback and no self-copy`, () => scratch(home => {
    const src = join(home, "SRC-中文café"), dst = join(home, "DST-中文café");
    mkdirSync(src);
    mkdirSync(dst);
    const sourceCanonical = realpathSync.native(src), targetCanonical = realpathSync.native(dst);
    // Use the opposite Unicode spelling so the encoded paths are distinct
    // physical entries even on a case-folding volume.
    const otherSpelling = (canonical: string) => canonical.endsWith("café") ? "cafe\u0301" : "café";
    const registered = join(home, `src-中文${otherSpelling(sourceCanonical)}`);
    const target = join(home, `dst-中文${otherSpelling(targetCanonical)}`);
    expect(realpathSync.native(registered)).toBe(sourceCanonical);
    expect(realpathSync.native(target)).toBe(targetCanonical);
    const key = (cwd: string) => runtime === "claude-agent-sdk" ? claudeTranscriptPath(home, cwd, session)
      : join(home, ".grok", "sessions", encodeURIComponent(cwd), session, "chat_history.jsonl");
    expect(key(sourceCanonical)).not.toBe(key(registered));
    expect(key(targetCanonical)).not.toBe(key(target));
    const args = { runtime, sessionId: session, home, sourceWorkdir: registered, targetWorkdir: target,
      sourceNodeDir: src, targetNodeDir: dst };
    seed(key(sourceCanonical), '{"body":"canonical"}\n');
    seed(key(registered), '{"body":"legacy"}\n');
    expect(copySessionTranscript(args)).toBe(true);
    expect(readFileSync(key(targetCanonical), "utf8")).toBe('{"body":"canonical"}\n');
    expect(existsSync(key(target))).toBe(false);
    // Alias of the same workdir must not try to rewrite its live transcript.
    const before = lstatSync(key(sourceCanonical), { bigint: true });
    expect(copySessionTranscript({ ...args, targetWorkdir: sourceCanonical, targetNodeDir: src })).toBe(true);
    const after = lstatSync(key(sourceCanonical), { bigint: true });
    expect([after.ino, after.ctimeNs]).toEqual([before.ino, before.ctimeNs]);
    expect(readFileSync(key(sourceCanonical), "utf8")).toBe('{"body":"canonical"}\n');
    rmSync(key(sourceCanonical));
    rmSync(key(targetCanonical));
    expect(copySessionTranscript(args)).toBe(true);
    expect(readFileSync(key(targetCanonical), "utf8")).toBe('{"body":"legacy"}\n');
    console.log(`[C2 native] PASS ${runtime} archives`);
  }));
}

native("C2 native: Codex archive alias back to an ancestor is skipped", () => scratch(home => {
  const root = join(home, ".codex", "sessions");
  const file = `rollout-2026-12-01T00-00-00-${session}.jsonl`;
  // Only the archive-link pass can find either rollout. The first link goes
  // back to the sessions root, and must not produce a candidate subtree.
  mkdirSync(join(root, "12", "01"), { recursive: true });
  seed(join(root, "12", "01", file), '{"body":"loop"}\n');
  mkdirSync(join(home, "archive", "12", "01"), { recursive: true });
  seed(join(home, "archive", "12", "01", file), '{"body":"archive"}\n');
  symlinkSync(join(home, ".CODEX", "SESSIONS"), join(root, "0000"));
  symlinkSync(join(home, "archive"), join(root, "2026"));
  const dst = join(home, "target");
  expect(copySessionTranscript({ runtime: "codex-sdk", sessionId: session, home, sourceWorkdir: join(home, "source"),
    targetWorkdir: dst, sourceNodeDir: join(home, "source"), targetNodeDir: dst })).toBe(true);
  expect(existsSync(join(dst, "codex-home", "sessions", "0000"))).toBe(false);
  expect(readFileSync(join(dst, "codex-home", "sessions", "2026", "12", "01", file), "utf8")).toBe('{"body":"archive"}\n');
  console.log("[C2 native] PASS Codex ancestor identity");
}));

native("C2 native: distinct workdirs with the same Claude archive key cannot share a copy", () => scratch(home => {
  const source = join(home, "中文甲");
  const target = join(home, "中文乙");
  mkdirSync(source);
  mkdirSync(target);
  const file = claudeTranscriptPath(home, source, session);
  expect(claudeTranscriptPath(home, target, session)).toBe(file);
  seed(file, '{"body":"original"}\n');
  expect(copySessionTranscript({ runtime: "claude-agent-sdk", sessionId: session, home, sourceWorkdir: source,
    targetWorkdir: target, sourceNodeDir: source, targetNodeDir: target })).toBe(false);
  expect(readFileSync(file, "utf8")).toBe('{"body":"original"}\n');
  console.log("[C2 native] PASS archive collision");
}));
