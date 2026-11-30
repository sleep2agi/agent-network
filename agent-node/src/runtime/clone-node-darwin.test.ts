import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeTranscriptPath, copySessionTranscript, handleCloneNodeDoorbell, verifyCloneSource } from "./clone-node.js";
import { assertClonePath } from "./clone-source-proof.js";
import { _resetAnetBinAbsForTest } from "./create-node-daemon.js";
import { checkNativeForkSession } from "./clone-native-session-fixture.js";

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

for (const archive of ["canonical", "registered"] as const) for (const policy of ["share_source", "new_empty"] as const) {
  test.skipIf(process.platform !== "darwin")(`C2 native cwd: ${archive} ${policy}`, async () => {
    const root = mkdtempSync("/private/tmp/clone-nfc-");
    try {
      const created = join(root, "Project-café");
      mkdirSync(created);
      const canonical = realpathSync.native(created);
      const other = canonical.endsWith("é") ? "e\u0301" : "é";
      const registered = join(root, `Project-caf${other}`);
      expect(realpathSync.native(registered)).toBe(canonical);
      await checkNativeForkSession(root, canonical, registered, archive, policy);
      console.log(`[C2 native cwd] PASS ${archive} ${policy}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const [rootAlias, layout, policy] of [["/tmp", "managed", "new_empty"], ["/var", "adopted", "share_source"]] as const) {
  test.skipIf(process.platform !== "darwin")(`C3 native: registered ${rootAlias} Fork preserves the session`, async () => {
    // /var/folders is an actual macOS user temp directory, not a simulated alias.
    const parent = rootAlias === "/tmp" ? "/private/tmp"
      : realpathSync.native(execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim());
    expect(parent.startsWith(rootAlias === "/tmp" ? "/private/tmp" : "/private/var/folders/")).toBe(true);
    const disk = mkdtempSync(join(parent, "clone-c3-"));
    const home = mkdtempSync("/private/tmp/clone-c3-home-");
    const keys = ["HOME", "ANET_DAEMON_PATH_CONF", "ANET_BIN_ABS", "ANET_DAEMON_STRICT_ROOT_BIN"] as const;
    const saved = keys.map(key => process.env[key]);
    try {
      const source = join(disk, "project");
      const sourceProfile = join(source, ".anet", "nodes", "source");
      const registered = source.slice("/private".length);
      const daemon = join(home, "daemon");
      seed(join(sourceProfile, "config.json"), JSON.stringify({ node_id: nodeId, alias: "source",
        runtime: "claude-agent-sdk", session, token: "ntok_source_fixture" }));
      seed(join(daemon, ".anet", "child-workdirs.json"), JSON.stringify({ source: layout === "managed" ? registered : {
        adopted: true, node_id: nodeId, workdir: registered, nodeDir: sourceProfile.slice("/private".length),
      } }));
      const transcript = '{"type":"user","marker":"C3 native fixture"}\n';
      seed(claudeTranscriptPath(home, source, session), transcript);
      expect(existsSync(claudeTranscriptPath(home, registered, session))).toBe(false);
      const bin = join(home, "bin", "anet.cjs");
      seed(join(home, "package.json"), JSON.stringify({ name: "@sleep2agi/agent-network", bin: { anet: "bin/anet.cjs" } }));
      seed(bin, "#!/usr/bin/env node\n// anet 的 bin 入口垫片\n// PARSE_FLOOR\n", 0o700);
      const pin = join(home, "path.conf");
      seed(pin, `ANET_BIN_ABS=${bin}\n`);
      process.env.HOME = home;
      process.env.ANET_DAEMON_PATH_CONF = pin;
      delete process.env.ANET_BIN_ABS;
      delete process.env.ANET_DAEMON_STRICT_ROOT_BIN;
      _resetAnetBinAbsForTest();
      const acks: Record<string, unknown>[] = [];
      const launches: string[] = [];
      await handleCloneNodeDoorbell({ request_id: "cr_c3_native" }, {
        workDir: daemon, hubUrl: "http://127.0.0.1:9", log: () => {}, warn: () => {},
        serializeEnvLocal: () => "", capabilityCheckMs: 0,
        callCommHub: async (tool, args) => {
          if (tool === "ack_create_request") { acks.push(args); return { ok: true }; }
          expect(tool).toBe("get_create_request");
          return { ok: true, child_token: "ntok_child_fixture", node_spec: { name: "forked" }, clone: {
            source_alias: "source", source_node_id: nodeId, workdir_policy: policy, copy_session: true,
          } };
        },
        // Native filesystem regression; no real daemon, CLI or Hub is started.
        spawnChild: (_bin, _args, opts) => {
          launches.push(opts.cwd);
          return { pid: process.pid, unref() {} } as ReturnType<NonNullable<Parameters<typeof handleCloneNodeDoorbell>[1]["spawnChild"]>>;
        },
      });
      const target = policy === "share_source" ? source : join(disk, "project-2");
      expect(acks).toEqual([{ request_id: "cr_c3_native", status: "started", child_pid: process.pid }]);
      expect(launches).toEqual([target]);
      expect(JSON.parse(readFileSync(join(target, ".anet", "nodes", "forked", "config.json"), "utf8")).session).toBe(session);
      expect(readFileSync(claudeTranscriptPath(home, target, session), "utf8")).toBe(transcript);
      console.log(`[C3 native] PASS ${rootAlias} Fork session`);
    } finally {
      keys.forEach((key, i) => {
        const value = saved[i];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      _resetAnetBinAbsForTest();
      rmSync(home, { recursive: true, force: true });
      rmSync(disk, { recursive: true, force: true });
    }
  });
}

test.skipIf(process.platform !== "darwin")("C3 native: a user symlink under /tmp is still rejected", () => {
  const disk = mkdtempSync("/private/tmp/clone-c3-link-");
  try {
    const source = join(disk, "real");
    const profile = join(source, ".anet", "nodes", "source");
    seed(join(profile, "config.json"), JSON.stringify({ node_id: nodeId }));
    // Generic validation, used for targets and session files, must not pick up
    // the registry-only exception.
    expect(() => assertClonePath(source.slice("/private".length), true)).toThrow("source_path_unsafe");
    const link = join(disk, "user-link");
    symlinkSync(source, link);
    const registry = join(disk, ".anet", "child-workdirs.json");
    seed(registry, JSON.stringify({ source: link.slice("/private".length) }));
    expect(() => verifyCloneSource(disk, "source", nodeId)).toThrow("source_path_unsafe");
    // A canonical workdir must not make a linked adopted nodeDir acceptable either.
    seed(registry, JSON.stringify({ source: { adopted: true, node_id: nodeId, workdir: source,
      nodeDir: join(link, ".anet", "nodes", "source").slice("/private".length) } }));
    expect(() => verifyCloneSource(disk, "source", nodeId)).toThrow("source_path_unsafe");
    console.log("[C3 native] PASS nested symlink rejected");
  } finally { rmSync(disk, { recursive: true, force: true }); }
});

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
    if (runtime === "grok-build-cli") {
      // Grok looks up a session directory, not the individual chat file.
      // Removing just chat_history.jsonl would leave the canonical session present.
      rmSync(dirname(key(sourceCanonical)), { recursive: true });
      rmSync(dirname(key(targetCanonical)), { recursive: true });
      expect(existsSync(dirname(key(sourceCanonical)))).toBe(false);
    } else {
      rmSync(key(sourceCanonical));
      rmSync(key(targetCanonical));
    }
    expect(readFileSync(key(registered), "utf8")).toBe('{"body":"legacy"}\n');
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
