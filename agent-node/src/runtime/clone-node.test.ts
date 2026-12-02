// Hub #938 — daemon clone: new token, session transcript copied for Claude,
// Codex/OpenCode honesty, rename collision on disk.
import { expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { _resetAnetBinAbsForTest, serializeEnvLocalDaemon } from "./create-node-daemon.js";
import { recordChildWorkdir } from "./child-workdir.js";
import {
  buildClonedConfig,
  assertWindowsCloneSourceVolume,
  claudeTranscriptPath,
  claudeProjectKey,
  cloneHubUrl,
  copyCloneSkills,
  copySessionTranscript,
  encodeCwd,
  handleCloneNodeDoorbell,
  normalizeClonedRuntime,
  planCloneWorkdir,
  planSessionCopy,
  seedCloneInstructions,
  verifyCloneSource,
} from "./clone-node.js";
import { skillRootsForRuntime } from "./node-skills.js";
import { readScopedNodeEnv } from "../shared/scoped-secret-env.js";
import { nodeDirNameFor } from "../shared/node-name.js";
import { OPENCODE_RUNTIME_BINDINGS_DIRECTORY } from "../shared/opencode-runtime-binding.js";

const SOURCE_TOKEN = "ntok_source_SHOULD_NOT_COPY";
const NEW_TOKEN = "ntok_clone_minted_new";
const SESSION = "11111111-2222-4333-8444-555555555555";

test("Windows Fork distinguishes unavailable drive proof from a proven unsupported drive", () => {
  const snapshot = (driveFormat: string, isReparsePoint = false, isDirectory = false) => ({ raw: JSON.stringify({
    currentUserSid: "S-1-5-18", ownerSid: "S-1-5-18", isReparsePoint, isDirectory, protected: false, driveFormat, access: [],
  }) });
  expect(() => assertWindowsCloneSourceVolume({ error: "probe failed with private detail" })).toThrow(/^source_volume_probe_failed$/);
  expect(() => assertWindowsCloneSourceVolume({ raw: "bad JSON" })).toThrow(/^source_volume_probe_failed$/);
  expect(() => assertWindowsCloneSourceVolume(snapshot(" "))).toThrow(/^source_volume_probe_failed$/);
  expect(() => assertWindowsCloneSourceVolume(snapshot("exFAT"))).toThrow(/^source_os_unsupported$/);
  expect(() => assertWindowsCloneSourceVolume(snapshot("NTFS", true))).toThrow(/^source_path_unsafe$/);
  expect(() => assertWindowsCloneSourceVolume(snapshot("NTFS", false, true))).toThrow(/^source_path_unsafe$/);
  expect(() => assertWindowsCloneSourceVolume(snapshot("ntfs"))).not.toThrow();
  const detail = (probe: Parameters<typeof assertWindowsCloneSourceVolume>[0]) => {
    try { assertWindowsCloneSourceVolume(probe); }
    catch (error) { return (error as { diagnostic?: string }).diagnostic; }
  };
  expect(detail({ error: "private detail", diagnostic: "ENOENT" })).toBe("ENOENT");
  expect(detail({ error: "private detail", diagnostic: "EXIT_1" })).toBe("EXIT_1");
  expect(detail({ error: "private detail", diagnostic: "EPERM: private detail" })).toBe("OTHER");
  expect(detail({ raw: "private detail" })).toBe("PARSE_JSON");
  expect(detail({ raw: "" })).toBe("PARSE_EMPTY");
  expect(detail({ raw: "{}" })).toBe("PARSE_SID");
  expect(detail(snapshot(" "))).toBe("DRIVE_EMPTY");
});

test("Claude archive keys match the verified Claude 2.1.333 vectors", () => {
  expect(claudeProjectKey("/tmp/p/with_under")).toBe("-tmp-p-with-under");
  expect(encodeCwd("/tmp/p/with_under")).toBe("-tmp-p-with_under");
  const long = claudeProjectKey(`/tmp/p/${"x".repeat(120)}/${"y".repeat(120)}`);
  expect(long.length).toBe(207);
  expect(long.endsWith("y-3hfmix")).toBe(true);
  expect(claudeProjectKey("/tmp/p/plain")).toBe("-tmp-p-plain");
  expect(claudeProjectKey("/tmp/p/中文目录")).toBe("-tmp-p-----");
});

test("Claude Fork prefers both native archive keys before legacy keys and writes only the native key", () => {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "clone-key-priority-"));
  try {
    const sourceWorkdir = join(home, "canonical_source");
    const registeredSourceWorkdir = join(home, "registered_source");
    const targetWorkdir = join(home, "target_under");
    mkdirSync(sourceWorkdir);
    const legacy = (cwd: string) => join(home, ".claude", "projects", encodeCwd(cwd), `${SESSION}.jsonl`);
    const paths = [claudeTranscriptPath(home, sourceWorkdir, SESSION), claudeTranscriptPath(home, registeredSourceWorkdir, SESSION),
      legacy(sourceWorkdir), legacy(registeredSourceWorkdir)];
    const contents = paths.map((path, index) => {
      mkdirSync(dirname(path), { recursive: true });
      const data = JSON.stringify({ index }) + "\n";
      writeFileSync(path, data);
      return data;
    });
    const target = claudeTranscriptPath(home, targetWorkdir, SESSION);
    const input = { runtime: "claude-agent-sdk", sessionId: SESSION, sourceWorkdir, registeredSourceWorkdir,
      targetWorkdir, sourceNodeDir: sourceWorkdir, targetNodeDir: targetWorkdir, home };
    for (const [index, path] of paths.entries()) {
      expect(copySessionTranscript({ ...input, policy: "new_empty" })).toBe(true);
      expect(readFileSync(target, "utf8")).toBe(contents[index]!);
      expect(existsSync(legacy(targetWorkdir))).toBe(false);
      rmSync(target);
      rmSync(path);
    }
    writeFileSync(legacy(sourceWorkdir), contents[2]!);
    const share = { ...input, targetWorkdir: sourceWorkdir, policy: "share_source" as const };
    expect(copySessionTranscript(share)).toBe(true);
    expect(statSync(paths[0]!, { bigint: true }).ino).not.toBe(statSync(legacy(sourceWorkdir), { bigint: true }).ino);
    expect(copySessionTranscript(share)).toBe(true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("non-ASCII source basename uses the ASCII node folder and numbered fallbacks", () => {
  const parent = resolve("fixture-parent");
  const newName = "中文节点";
  const folder = nodeDirNameFor(newName);
  const used = new Set<string>();
  const pick = () => planCloneWorkdir({ policy: "new_empty", sourceWorkdir: join(parent, "中文项目-2"),
    daemonWorkdir: resolve("fixture-daemon"), newName, taken: path => used.has(path) }).workdir;
  for (const name of [folder, `${folder}-2`, `${folder}-3`]) {
    const expected = join(parent, name);
    expect(pick()).toBe(expected);
    used.add(expected);
  }
});

// Compare the whole fixture tree, including shared stores and empty directories.
// Shared JSON is allowed an atomic rewrite, so inode and mtime are not part of
// this snapshot. Modes, names, kinds and bytes must match exactly.
function forkSnapshot(root: string): unknown {
  return readdirSync(root).sort().map(name => {
    const path = join(root, name);
    const st = lstatSync(path);
    return [name, st.mode, st.isDirectory() ? forkSnapshot(path) : readFileSync(path).toString("base64")];
  });
}

for (const fault of ["session_copy", "seed_rules", "copy_skills", "write_config", "codex_config", "secrets_source",
  "copy_secrets", "secrets_env", "bin", "workdir_registry", "fork_start", "share_source", "existing_scoped_entry",
  "opencode_binding", "non_ascii_parent", "after_spawn", "review stale success", "review stale share success", "review stale rollback", "review adopted conflict",
  "review cwd success", "review cwd rollback", "review config claude", "review config codex", "review config opencode",
  "review redact", "review private parent", "review replaced config", "review registry edit", "review scoped edit",
  "review no pid", "review publish collision", "review source directory", "detail missing pin", "detail writable bin",
  "detail stale binding", "detail secrets_env", "detail copy_secrets", "detail write_config", "detail local warn", "review Windows launch success"]) {
  test.skipIf(!process.getuid && ["review private parent", "review scoped edit", "detail writable bin", "detail copy_secrets"].includes(fault))(`Fork transaction: ${fault}`, async () => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), "clone-transaction-"));
    const home = join(root, "home"), daemon = join(home, "daemon");
    const cwd = fault.startsWith("review cwd") || fault === "review config codex";
    const share = fault.startsWith("review cwd") || ["share_source", "review stale share success", "review config claude", "review config opencode", "review private parent", "review source directory", "detail stale binding"].includes(fault);
    const source = cwd ? daemon : fault === "non_ascii_parent" ? join(home, "中文", "source") : join(home, "source");
    const srcDir = join(source, ".anet", "nodes", "source");
    const daemonDir = join(daemon, ".anet", "nodes", "daemon");
    const envKeys = ["HOME", "ANET_DAEMON_PATH_CONF", "ANET_BIN_ABS", "ANET_DAEMON_STRICT_ROOT_BIN"];
    const env = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
    const put = (path: string, body: string) => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, body, { mode: 0o600 });
    };
    const runtime = ["codex_config", "review config codex"].includes(fault) ? "codex-app-server"
      : ["opencode_binding", "review config opencode", "detail stale binding"].includes(fault) ? "opencode-cli" : "claude-agent-sdk";
    const canCopySecrets = process.platform !== "win32";
    const registry = join(daemon, ".anet", "child-workdirs.json"), scoped = join(daemonDir, "scoped-secrets.json");
    const target = share ? source : cwd ? join(daemon, "clone-work", "cloned") : join(home, "source-2");
    const child = join(target, ".anet", "nodes", "cloned"), cfg = join(child, "config.json");
    const foreign = '{"fixture":"foreign edit"}\n';
    const original = JSON.stringify({ source, unrelated: join(home, "keep"), cloned: fault === "review adopted conflict"
      ? { adopted: true, node_id: "old", workdir: join(home, "old"), nodeDir: join(home, "old", ".anet", "nodes", "cloned") }
      : fault.startsWith("review stale") || fault.startsWith("review cwd") ? join(home, "old") : undefined }) + "\n";
    let publish: ReturnType<typeof spyOn> | undefined;
    let probe: ReturnType<typeof spyOn> | undefined;
    let launchPlan: ReturnType<typeof spyOn> | undefined;
    try {
      put(join(srcDir, "config.json"), JSON.stringify({ node_id: "node_source", alias: "source", runtime,
        session: SESSION, token: SOURCE_TOKEN, network_id: "net_fixture", ...(fault === "codex_config" ? { codexCopresence: true } : {}) }));
      put(join(srcDir, "node-secrets.json"), JSON.stringify({ schema: 1, node_id: "node_source", network_id: "net_fixture", values: { FIXTURE_KEY: "fixture-value" } }));
      put(join(srcDir, "secrets.env"), "LEGACY_KEY=fixture\n");
      put(join(daemonDir, "scoped-secrets.json"), JSON.stringify({ schema: 1, revision: 17, network_id: "net_fixture",
        daemon_node_id: "node_daemon", nodes: { node_source: { SCOPED_KEY: "fixture-value" }, node_other: { OTHER_KEY: "keep" },
          ...(fault === "existing_scoped_entry" ? { node_transaction: { KEEP_KEY: "keep" } } : {}) } }) + "\n");
      put(registry, original);
      if (fault.startsWith("review config")) {
        mkdirSync(child, { recursive: true, mode: 0o700 });
        if (fault === "review config opencode") mkdirSync(cfg);
        else put(cfg, fault === "review config claude" ? '{"alias":"cloned"}' : '{bad json');
      }
      if (fault === "review private parent") {
        mkdirSync(child, { recursive: true, mode: 0o700 });
        chmodSync(child, 0o775);
      }
      put(claudeTranscriptPath(home, source, SESSION), '{"type":"user"}\n');
      put(join(source, "AGENTS.md"), "# source\n");
      put(join(source, ".agents", "skills", "fixture", "SKILL.md"), "fixture\n");
      const bin = join(root, "pkg", "bin", "anet.cjs");
      put(bin, "#!/usr/bin/env node\n// anet 的 bin 入口垫片\n// PARSE_FLOOR\n");
      chmodSync(bin, fault === "detail writable bin" ? 0o777 : 0o755);
      put(join(root, "pkg", "package.json"), JSON.stringify({ name: "@sleep2agi/agent-network", bin: { anet: "bin/anet.cjs" } }));
      const pin = join(root, "path.conf");
      if (fault !== "bin" && fault !== "detail missing pin") put(pin, `ANET_BIN_ABS=${bin}\n`);
      if (fault === "detail stale binding") {
        mkdirSync(child, { recursive: true, mode: 0o700 });
        // Seed a pre-existing binding without exercising the writer's directory fchmod on Windows.
        const projectRoot = realpathSync(target), nodeId = "cloned";
        const key = createHash("sha256").update(JSON.stringify([projectRoot, nodeId])).digest("hex");
        put(join(home, ".anet", OPENCODE_RUNTIME_BINDINGS_DIRECTORY, `${key}.json`),
          JSON.stringify({ schemaVersion: 1, runtime: "opencode-cli", projectRoot, nodeId }) + "\n");
      }
      process.env.HOME = home;
      process.env.ANET_DAEMON_PATH_CONF = pin;
      delete process.env.ANET_BIN_ABS;
      delete process.env.ANET_DAEMON_STRICT_ROOT_BIN;
      _resetAnetBinAbsForTest();
      const before = forkSnapshot(root);
      const success = fault.startsWith("review ") && fault.endsWith(" success");
      const windowsLaunch = fault === "review Windows launch success";
      if (windowsLaunch) {
        const cliLaunch = await import("./daemon-cli-launch.js");
        const nativeLaunch = cliLaunch.daemonCliLaunch;
        launchPlan = spyOn(cliLaunch, "daemonCliLaunch").mockImplementation(
          (command: string, args: string[]) => nativeLaunch(command, args, "win32", process.execPath));
      }
      let launched: { command: string; args: string[] } | undefined;
      let registrationBeforeRollback: unknown = null;
      let configProbes = 0;
      let verificationProbes = 0;
      if (fault === "review source directory") {
        const orig = lstatSync;
        probe = spyOn(await import("node:fs"), "lstatSync").mockImplementation(((path: string, ...args: any[]) => {
          if (path === join(srcDir, "config.json")) configProbes++;
          return (orig as (...args: any[]) => any)(path, ...args);
        }) as typeof orig);
        verifyCloneSource(daemon, "source", "node_source");
        verificationProbes = configProbes;
        configProbes = 0;
      }
      if (fault === "review publish collision") {
        const fs = await import("node:fs");
        const orig = realpathSync.native;
        publish = spyOn(realpathSync, "native").mockImplementation(((path: string, ...args: any[]) => {
          if (path === child && !existsSync(cfg) && readdirSync(child).some(n => n.endsWith(".tmp"))) put(cfg, foreign);
          return (orig as (...args: any[]) => any)(path, ...args);
        }) as typeof fs.realpathSync.native);
      }
      const acks: Record<string, unknown>[] = [];
      const warnings: string[] = [];
      const canary = "fixture-only-fake-key-for-fork-warning";
      const sensitive = ["detail secrets_env", "detail copy_secrets", "detail write_config"].includes(fault);
      let starts = 0;
      const stage = fault === "share_source" || fault === "existing_scoped_entry" || (fault === "copy_secrets" && !canCopySecrets) ? "secrets_env"
        : fault === "opencode_binding" ? "write_config" : fault;
      await handleCloneNodeDoorbell({ request_id: "cr_transaction" }, {
        workDir: daemon, hubUrl: "https://hub.example", providerScope: { alias: "daemon", daemonId: "node_daemon", networkId: "net_fixture" },
        log: () => {}, warn: msg => warnings.push(msg), serializeEnvLocal: serializeEnvLocalDaemon,
        callCommHub: async (tool, args) => {
          if (tool === "ack_create_request") { acks.push(args); return { ok: true }; }
          return { ok: true, child_token: NEW_TOKEN, node_spec: { name: fault === "review source directory" ? "source" : "cloned" }, env_blob: { EXTRA: "fixture" },
            clone: { source_node_id: "node_source", source_alias: "source", copy_session: true, copy_secrets: canCopySecrets,
              workdir_policy: share || fault === "review source directory" ? "share_source" : "new_empty" } };
        },
        spawnChild: (command, args) => {
          launched = { command, args };
          starts++;
          if (success) return { pid: process.pid, unref() {} } as ReturnType<typeof spawn>;
          if (fault === "review no pid") return { unref() {} } as ReturnType<typeof spawn>;
          if (fault !== "after_spawn") throw Error("injected fork_start");
          // Simulate failure after the launcher gave us a PID, without starting a process.
          return { pid: process.pid, unref: () => { throw Error("injected post-spawn"); } } as ReturnType<typeof spawn>;
        },
        capabilityCheckMs: 0,
      }, reached => {
        if (sensitive && fault === `detail ${reached}`) throw Error(`synthetic exception: ${canary}`);
        if (fault === "detail local warn" && reached === "workdir_registry") throw Error("local fixture registry cause");
        if (reached === "workdir_registry" && ["review stale rollback", "review cwd rollback"].includes(fault)) {
          registrationBeforeRollback = JSON.parse(readFileSync(registry, "utf8")).cloned;
          throw Error("fixture stop after registration");
        }
        if (reached === "workdir_registry" && fault === "review registry edit") {
          put(registry, foreign);
          throw Error("fixture stop after registry edit");
        }
        if (reached === "copy_secrets" && fault === "review scoped edit") {
          put(scoped, foreign);
          throw Error("fixture stop after scoped edit");
        }
        if (reached === "write_config" && fault === "review replaced config") {
          put(join(root, "replacement"), foreign);
          renameSync(join(root, "replacement"), cfg);
          throw Error("fixture stop after config replacement");
        }
        if (reached === "write_config" && fault === "review redact") {
          throw Object.assign(Error(`permission denied: ${cfg}`), { code: "EACCES" });
        }
        if (fault !== "bin" && fault !== "fork_start" && reached === stage) throw Error(`injected ${reached}`);
      });
      expect(acks).toHaveLength(1);
      if (fault.startsWith("detail ")) {
        expect(acks[0]?.status).toBe("failed");
        expect(starts).toBe(0);
        const ack = String(acks[0]?.error);
        if (fault === "detail missing pin" || fault === "detail writable bin") {
          expect(ack).toStartWith("bin: anet_bin_unsafe_path:");
          expect(ack).toContain("Fix:");
          expect(ack).toContain(fault === "detail missing pin" ? pin : bin);
        } else if (fault === "detail stale binding") {
          expect(ack).toBe("write_config: Choose a new name for the Fork.");
        } else if (sensitive) {
          const stage = fault.slice("detail ".length);
          expect(ack).toStartWith(`${stage}:`);
          expect(ack).not.toContain(canary);
          expect(warnings.join("\n")).not.toContain(canary);
          expect(warnings).toContain(`[clone-node] ${stage}: Fork could not write private node state.`);
        } else {
          expect(ack).toContain("local daemon log");
          expect(ack).not.toContain("local fixture registry cause");
          expect(warnings).toContain("[clone-node] workdir_registry: local fixture registry cause");
        }
        expect(forkSnapshot(root)).toEqual(before);
        return;
      }
      if (fault.startsWith("review ")) {
        expect(String(acks[0]?.error ?? "")).not.toContain(root);
        expect(starts).toBe(success || fault === "review no pid" ? 1 : 0);
        expect(existsSync(join(daemonDir, ".scoped-secrets.lock"))).toBe(false);
        if (success) {
          if (windowsLaunch) expect(launched).toEqual({ command: process.execPath, args: [bin, "node", "start", "cloned"] });
          expect(acks[0]?.status).toBe("started");
          expect(JSON.parse(readFileSync(registry, "utf8")).cloned).toBe(cwd ? undefined : target);
        } else if (fault.startsWith("review config") || fault === "review source directory") {
          expect(acks[0]).toMatchObject({ status: "rejected", error: "node_name_conflict: Choose a new name for the Fork." });
          if (fault === "review source directory") { expect(verificationProbes).toBeGreaterThan(0); expect(configProbes).toBe(verificationProbes); }
          expect(forkSnapshot(root)).toEqual(before);
        } else {
          expect(acks[0]?.status).toBe("failed");
          if (fault.endsWith("rollback")) {
            expect(registrationBeforeRollback).toBe(cwd ? undefined : target);
            expect(String(acks[0]?.error)).toStartWith("workdir_registry: Fork could not");
          }
          if (fault === "review adopted conflict") expect(String(acks[0]?.error)).toContain("adopt_registry_conflict");
          if (fault === "review private parent") expect(String(acks[0]?.error)).toContain("Make the folder writable only by you");
          if (fault === "review redact") expect(String(acks[0]?.error)).toStartWith("write_config: EACCES:");
          if (fault === "review no pid") expect(acks[0]?.error).toBe("fork_start: The launcher did not start. Check that anet can run, then retry Fork.");
          if (fault === "review registry edit") expect(readFileSync(registry, "utf8")).toBe(foreign);
          else expect(readFileSync(registry, "utf8")).toBe(original);
          if (fault === "review scoped edit") expect(readFileSync(scoped, "utf8")).toBe(foreign);
          if (["review publish collision", "review replaced config"].includes(fault)) expect(readFileSync(cfg, "utf8")).toBe(foreign);
          else if (!["review registry edit", "review scoped edit"].includes(fault)) expect(forkSnapshot(root)).toEqual(before);
        }
        return;
      }
      if (fault === "non_ascii_parent") {
        expect(acks[0]).toMatchObject({ status: "rejected", error: "validate: 请选一个全英文的文件夹" });
      } else {
        const prefix = fault === "after_spawn" ? "fork_start" : stage;
        expect(acks[0]?.status).toBe("failed");
        expect(String(acks[0]?.error)).toStartWith(`${prefix}:`);
      }
      expect(starts).toBe(fault === "after_spawn" || fault === "fork_start" ? 1 : 0);
      expect(existsSync(join(daemonDir, ".scoped-secrets.lock"))).toBe(false);
      if (fault === "after_spawn") {
        expect(existsSync(join(home, "source-2", ".anet", "nodes", "cloned", "config.json"))).toBe(true);
        expect(forkSnapshot(root)).not.toEqual(before);
      } else expect(forkSnapshot(root)).toEqual(before);
    } finally {
      launchPlan?.mockRestore();
      publish?.mockRestore();
      probe?.mockRestore();
      for (const key of envKeys) {
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key];
      }
      _resetAnetBinAbsForTest();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
}

test.skipIf(process.platform === "win32")("Fork rejects an adopted profile under a different POSIX parent even with matching ID", () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "clone-adopted-parent-"));
  try {
    const workdir = join(root, "source"), expected = join(workdir, ".anet", "nodes");
    const nodeDir = join(root, "other", ".anet", "nodes", "source");
    mkdirSync(expected, { recursive: true, mode: 0o700 });
    mkdirSync(nodeDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(nodeDir, "config.json"), '{"node_id":"expected"}', { mode: 0o600 });
    mkdirSync(join(root, ".anet"), { mode: 0o700 });
    writeFileSync(join(root, ".anet", "child-workdirs.json"), JSON.stringify({
      source: { adopted: true, node_id: "expected", workdir, nodeDir },
    }), { mode: 0o600 });
    expect(() => verifyCloneSource(root, "source", "expected")).toThrow("source_path_unsafe");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Grok retries a transient missing file once it reappears", () => {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "clone-grok-retry-"));
  const sourceWorkdir = join(home, "source"), targetWorkdir = join(home, "target");
  const session = (cwd: string) => join(home, ".grok", "sessions", encodeURIComponent(cwd), SESSION);
  const from = join(session(sourceWorkdir), "state.json");
  const native = realpathSync.native;
  let misses = 0;
  const lookup = spyOn(realpathSync, "native").mockImplementation(((path: string, ...args: any[]) => {
    if (path === from && misses === 0) {
      misses++;
      throw Object.assign(Error("fixture: transient file lookup"), { code: "ENOENT" });
    }
    return (native as (...args: any[]) => any)(path, ...args);
  }) as typeof native);
  try {
    mkdirSync(session(sourceWorkdir), { recursive: true });
    writeFileSync(from, '{}\n');
    expect(copySessionTranscript({ runtime: "grok-build-cli", sessionId: SESSION, sourceWorkdir, targetWorkdir,
      sourceNodeDir: sourceWorkdir, targetNodeDir: targetWorkdir, home })).toBe(true);
    expect(misses).toBe(1);
    expect(readFileSync(join(session(targetWorkdir), "state.json"), "utf8")).toBe('{}\n');
  } finally { lookup.mockRestore(); rmSync(home, { recursive: true, force: true }); }
});

// Windows: no POSIX UID or chown fixture; NTFS ACL coverage is separate.
test.skipIf(!process.getuid)("Fork rejects transcripts and instructions from a different UID", () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "clone-owner-check-"));
  const sourceWorkdir = join(home, "source"), targetWorkdir = join(home, "target");
  const from = claudeTranscriptPath(home, sourceWorkdir, SESSION);
  const uid = process.getuid!();
  const owner = spyOn(process, "getuid").mockReturnValue(uid === 0 ? 1000 : 0);
  try {
    mkdirSync(join(from, ".."), { recursive: true });
    mkdirSync(sourceWorkdir);
    mkdirSync(targetWorkdir);
    writeFileSync(from, '{}\n');
    writeFileSync(join(sourceWorkdir, "CLAUDE.md"), "rules\n");
    const copied = copySessionTranscript({ runtime: "claude-agent-sdk", sessionId: SESSION, sourceWorkdir, targetWorkdir,
      sourceNodeDir: sourceWorkdir, targetNodeDir: targetWorkdir, home });
    expect([copied, seedCloneInstructions(sourceWorkdir, targetWorkdir)]).toEqual([false, []]);
  } finally { owner.mockRestore(); rmSync(home, { recursive: true, force: true }); }
});

test.each(["profile-root", "profile-date", "home-rollout"])("Fork rejects a Codex symlink at %s before spawn", async (layout) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "clone-codex-policy-"));
  const oldHome = process.env.HOME;
  const workDir = join(home, "daemon");
  const profile = join(workDir, ".anet", "nodes", "source");
  const name = `rollout-1-${SESSION}.jsonl`;
  try {
    process.env.HOME = home;
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({ node_id: "expected", runtime: "codex-sdk", session: SESSION }));
    const linked = layout === "profile-root" ? join(profile, "codex-home", "sessions")
      : layout === "profile-date" ? join(profile, "codex-home", "sessions", "2026")
        : join(home, ".codex", "sessions", "2026", "11", "30", name);
    const target = join(home, "archive");
    mkdirSync(join(linked, ".."), { recursive: true });
    if (layout === "home-rollout") writeFileSync(target, '{}\n');
    else {
      const daily = join(target, ...(layout === "profile-root" ? ["2026", "11", "30"] : ["11", "30"]));
      mkdirSync(daily, { recursive: true });
      writeFileSync(join(daily, name), '{}\n');
    }
    symlinkSync(target, linked, layout === "home-rollout" ? "file" : "dir");
    const acks: Record<string, unknown>[] = [];
    await handleCloneNodeDoorbell({ request_id: `cr_${layout}` }, {
      callCommHub: async (tool, args) => {
        if (tool === "get_create_request") return { ok: true, child_token: NEW_TOKEN, node_spec: { name: "forked" },
          clone: { source_node_id: "expected", source_alias: "source", copy_session: true, workdir_policy: "share_source" } };
        acks.push(args); return { ok: true };
      }, workDir, hubUrl: "http://127.0.0.1:9", log: () => {}, warn: () => {}, serializeEnvLocal: serializeEnvLocalDaemon,
    });
    expect(acks).toEqual([{ request_id: `cr_${layout}`, status: "failed", error: expect.stringContaining("session_copy_failed:unsafe_source:") }]);
    expect(existsSync(join(workDir, ".anet", "nodes", "forked"))).toBe(false);
  } finally {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});

// Windows: chmod(000) does not remove read access under NTFS ACLs.
test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("Fork reports source permission denied rather than missing config", async () => {
  const workDir = mkdtempSync(join(realpathSync(tmpdir()), "clone-config-permission-"));
  const profile = join(workDir, ".anet", "nodes", "source");
  try {
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), '{"node_id":"expected"}', { mode: 0 });
    const acks: Record<string, unknown>[] = [];
    await handleCloneNodeDoorbell({ request_id: "cr_permission" }, {
      callCommHub: async (tool, args) => {
        if (tool === "get_create_request") return { ok: true, child_token: NEW_TOKEN, node_spec: { name: "forked" },
          clone: { source_node_id: "expected", source_alias: "source" } };
        acks.push(args); return { ok: true };
      }, workDir, hubUrl: "http://127.0.0.1:9", log: () => {}, warn: () => {}, serializeEnvLocal: serializeEnvLocalDaemon,
    });
    expect(acks).toEqual([{ request_id: "cr_permission", status: "failed", error: expect.stringContaining("source_permission_denied:") }]);
  } finally { rmSync(workDir, { recursive: true, force: true }); }
});

test.each([0, 1, 2])("Fork finds Codex rollout through a home archive link at depth %i", (depth) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "clone-codex-archive-"));
  try {
    const sourceWorkdir = join(home, "source"), targetWorkdir = join(home, "target");
    const dates = ["2026", "11", "30"];
    const root = join(home, ".codex", "sessions");
    const parent = join(root, ...dates.slice(0, depth));
    const archive = join(home, "archive");
    const name = `rollout-1-${SESSION}.jsonl`;
    mkdirSync(parent, { recursive: true });
    mkdirSync(join(archive, ...dates.slice(depth + 1)), { recursive: true });
    symlinkSync(archive, join(parent, dates[depth]!), "dir");
    writeFileSync(join(archive, ...dates.slice(depth + 1), name), '{"archived":true}\n');
    const dest = join(targetWorkdir, "codex-home", "sessions", ...dates, name);
    expect(copySessionTranscript({ runtime: "codex-sdk", sessionId: SESSION, sourceWorkdir, targetWorkdir,
      sourceNodeDir: sourceWorkdir, targetNodeDir: targetWorkdir, home })).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe('{"archived":true}\n');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Fork prefers an ordinary Codex rollout and skips archive loops", () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "clone-codex-order-"));
  try {
    const root = join(home, ".codex", "sessions"), sourceWorkdir = join(home, "source"), targetWorkdir = join(home, "target");
    const dates = ["2025", "2026"];
    mkdirSync(root, { recursive: true });
    for (const year of dates) mkdirSync(join(root, year));
    const [first, second] = readdirSync(root, { withFileTypes: true });
    const archive = join(home, "archive"), regular = join(root, second!.name, "11", "30");
    const file = `rollout-1-${SESSION}.jsonl`;
    mkdirSync(archive);
    mkdirSync(regular, { recursive: true });
    symlinkSync(archive, join(root, first!.name, "11"), "dir");
    symlinkSync(root, join(root, "loop"), "dir");
    mkdirSync(join(archive, "30"));
    writeFileSync(join(archive, "30", file), '{"archive":true}\n');
    writeFileSync(join(regular, file), '{"regular":true}\n');
    const args = { runtime: "codex-sdk", sessionId: SESSION, sourceWorkdir, targetWorkdir,
      sourceNodeDir: sourceWorkdir, targetNodeDir: targetWorkdir, home };
    expect(copySessionTranscript(args)).toBe(true);
    expect(readFileSync(join(targetWorkdir, "codex-home", "sessions", second!.name, "11", "30", file), "utf8"))
      .toBe('{"regular":true}\n');
    rmSync(join(regular, file));
    expect(copySessionTranscript({ ...args, targetNodeDir: join(home, "fallback") })).toBe(true);
    expect(copySessionTranscript({ ...args, sessionId: "absent" })).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test.each(["claude-root", "codex-root", "codex-dangling", "grok-root"])("Fork vendor layout: %s", (layout) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "clone-vendor-"));
  try {
    const sourceWorkdir = join(home, "source"), targetWorkdir = join(home, "target");
    const external = join(home, "dotfiles");
    mkdirSync(external);
    const vendor = join(home, layout.startsWith("claude") ? ".claude" : layout.startsWith("codex") ? ".codex" : ".grok");
    const runtime = layout.startsWith("claude") ? "claude-agent-sdk" : layout.startsWith("codex") ? "codex-sdk" : "grok-build-cli";
    let file: string;
    if (layout === "claude-root") {
      symlinkSync(external, vendor, "dir");
      file = claudeTranscriptPath(home, sourceWorkdir, SESSION);
    } else {
      mkdirSync(vendor);
      const sessions = join(vendor, "sessions");
      if (layout === "codex-dangling") {
        for (const year of ["2025", "2026"]) mkdirSync(join(sessions, year), { recursive: true });
        // Use enumeration order, not lexical order: the old DFS returns as soon as it finds a rollout.
        const [first, second] = readdirSync(sessions, { withFileTypes: true });
        symlinkSync(join(home, "missing"), join(sessions, first!.name, "01"), "dir");
        file = join(sessions, second!.name, "01", "01", `rollout-1-${SESSION}.jsonl`);
      } else {
        symlinkSync(external, sessions, "dir");
        file = runtime === "codex-sdk" ? join(sessions, "2026", "01", "01", `rollout-1-${SESSION}.jsonl`)
          : join(sessions, encodeURIComponent(sourceWorkdir), SESSION, "chat_history.jsonl");
      }
    }
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, '{"turn":1}\n');
    expect(copySessionTranscript({ runtime, sessionId: SESSION, sourceWorkdir, targetWorkdir,
      sourceNodeDir: sourceWorkdir, targetNodeDir: targetWorkdir, home })).toBe(true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Windows: this exercises Linux O_PATH and POSIX execute-only traversal.
test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("Fork can read config through a search-only Linux ancestor", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "clone-search-only-"));
  const ancestor = join(root, "search-only"), daemon = join(ancestor, "daemon");
  try {
    const profile = join(daemon, ".anet", "nodes", "source");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), '{"node_id":"expected"}');
    chmodSync(ancestor, 0o311);
    expect(verifyCloneSource(daemon, "source", "expected").config.node_id).toBe("expected");
  } finally { chmodSync(ancestor, 0o700); rmSync(root, { recursive: true, force: true }); }
});

test("Fork copies same-owner hard-linked transcripts and instructions, but rejects a linked config", () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "clone-hardlinked-"));
  try {
    const sourceWorkdir = join(home, "source"), targetWorkdir = join(home, "target");
    const profile = join(sourceWorkdir, ".anet", "nodes", "source");
    const from = claudeTranscriptPath(home, sourceWorkdir, SESSION);
    mkdirSync(profile, { recursive: true });
    mkdirSync(targetWorkdir, { mode: 0o700 });
    mkdirSync(join(from, ".."), { recursive: true });
    writeFileSync(from, '{"turn":1}\n');
    linkSync(from, join(home, "backup.jsonl"));
    const rules = join(sourceWorkdir, "CLAUDE.md");
    writeFileSync(rules, "rules\n");
    linkSync(rules, join(home, "backup.md"));
    const config = join(profile, "config.json");
    writeFileSync(config, '{"node_id":"expected"}');
    linkSync(config, join(home, "backup-config.json"));
    expect(() => verifyCloneSource(sourceWorkdir, "source", "expected")).toThrow("source_path_unsafe");
    expect([copySessionTranscript({ runtime: "claude-agent-sdk", sessionId: SESSION, sourceWorkdir, targetWorkdir,
      sourceNodeDir: profile, targetNodeDir: targetWorkdir, home }), seedCloneInstructions(sourceWorkdir, targetWorkdir)])
      .toEqual([true, ["CLAUDE.md"]]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Windows: the fixture uses mkfifo and Linux FIFO semantics, not named pipes.
test.skipIf(process.platform !== "linux")("Grok skips auxiliary FIFO, link and incomplete JSONL, but rejects incomplete main history", () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "clone-grok-aux-"));
  try {
    const sourceWorkdir = join(home, "source"), targetWorkdir = join(home, "target");
    const dir = (cwd: string) => join(home, ".grok", "sessions", encodeURIComponent(cwd), SESSION);
    const from = dir(sourceWorkdir);
    mkdirSync(from, { recursive: true });
    expect(Bun.spawnSync(["mkfifo", join(from, "fifo")]).exitCode).toBe(0);
    symlinkSync("absent", join(from, "link"));
    writeFileSync(join(from, "aux.jsonl"), '{"incomplete":true}');
    writeFileSync(join(from, "chat_history.jsonl"), '{"complete":true}\n');
    let warnings = 0;
    const args = { runtime: "grok-build-cli", sessionId: SESSION, sourceWorkdir, targetWorkdir,
      sourceNodeDir: sourceWorkdir, targetNodeDir: targetWorkdir, home, warn: () => { warnings++; } };
    expect(copySessionTranscript(args)).toBe(true);
    expect(warnings).toBe(3);
    expect(readFileSync(join(dir(targetWorkdir), "chat_history.jsonl"), "utf8")).toBe('{"complete":true}\n');
    for (const name of ["fifo", "link", "aux.jsonl"]) expect(existsSync(join(dir(targetWorkdir), name))).toBe(false);
    writeFileSync(join(from, "chat_history.jsonl"), '{"incomplete":true}');
    expect(copySessionTranscript({ ...args, targetWorkdir: join(home, "other") })).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("workdir: new empty sibling, unless the source lives in the daemon cwd", () => {
  const beside = planCloneWorkdir({
    policy: "new_empty", sourceWorkdir: resolve("/srv/proj/src-child"), daemonWorkdir: resolve("/srv/daemon"), newName: "cloned-child",
  });
  expect(beside.workdir).toBe(resolve("/srv/proj/cloned-child"));
  expect(beside.workdirReason).toContain("same root");
  const forced = planCloneWorkdir({
    policy: "new_empty", sourceWorkdir: resolve("/srv/daemon"), daemonWorkdir: resolve("/srv/daemon"), newName: "cloned-child",
  });
  expect(forced.workdir).toBe(resolve("/srv/daemon/clone-work/cloned-child"));
  expect(forced.workdirReason).toContain("clone-work");
  const shared = planCloneWorkdir({
    policy: "share_source", sourceWorkdir: resolve("/srv/proj/src-child"), daemonWorkdir: resolve("/srv/daemon"), newName: "cloned-child",
  });
  expect(shared.workdir).toBe(resolve("/srv/proj/src-child"));
});

test("workdir: with a disk probe the clone takes the next free `<source folder>-N`", () => {
  const used = new Set([resolve("/srv/ws/client-oe-2"), resolve("/srv/ws/client-oe-3")]);
  const plan = (sourceWorkdir: string) => planCloneWorkdir({
    policy: "new_empty", sourceWorkdir, daemonWorkdir: "/srv/daemon", newName: "客户端欧7号", taken: (p) => used.has(p),
  }).workdir;
  expect(plan("/srv/ws/client-oe")).toBe(resolve("/srv/ws/client-oe-4"));
  // A source that is itself `-N` counts from its stem, not `-2-2`.
  expect(plan("/srv/ws/client-oe-2")).toBe(resolve("/srv/ws/client-oe-4"));
  expect(plan("/srv/ws/docs")).toBe(resolve("/srv/ws/docs-2"));
});

test("seedCloneInstructions copies only AGENTS.md / CLAUDE.md, never symlinks or existing files", () => {
  const root = mkdtempSync(join(tmpdir(), "clone-seed-"));
  try {
    const src = join(root, "src"), dst = join(root, "dst");
    mkdirSync(src, { mode: 0o700 }); mkdirSync(dst, { mode: 0o700 });
    writeFileSync(join(src, "AGENTS.md"), "agents");
    writeFileSync(join(root, "secret.txt"), "secret");
    symlinkSync(join(root, "secret.txt"), join(src, "CLAUDE.md"));
    writeFileSync(join(src, "opencode.json"), "{}");
    expect(seedCloneInstructions(src, dst)).toEqual(["AGENTS.md"]);
    expect(existsSync(join(dst, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(dst, "opencode.json"))).toBe(false);
    writeFileSync(join(src, "AGENTS.md"), "changed");
    expect(seedCloneInstructions(src, dst)).toEqual([]);
    expect(readFileSync(join(dst, "AGENTS.md"), "utf8")).toBe("agents");
    expect(seedCloneInstructions(src, src)).toEqual([]);
    // Heading equal to the source name is renamed; anything else stays verbatim.
    const dst2 = join(root, "dst2"); mkdirSync(dst2, { mode: 0o700 });
    writeFileSync(join(src, "AGENTS.md"), "# 源节点\n\n你的工作提 PR 到 # 源节点 的仓库\n");
    expect(seedCloneInstructions(src, dst2, { from: "源节点", to: "新节点" })).toEqual(["AGENTS.md"]);
    expect(readFileSync(join(dst2, "AGENTS.md"), "utf8")).toBe("# 新节点\n\n你的工作提 PR 到 # 源节点 的仓库\n");
    const dst3 = join(root, "dst3"); mkdirSync(dst3, { mode: 0o700 });
    writeFileSync(join(src, "AGENTS.md"), "# 别的标题\n");
    seedCloneInstructions(src, dst3, { from: "源节点", to: "新节点" });
    expect(readFileSync(join(dst3, "AGENTS.md"), "utf8")).toBe("# 别的标题\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("adopted clone uses exactly the recorded config, requires request ID and refuses missing bindings", () => {
  const root = mkdtempSync(join(tmpdir(), "clone-adopted-"));
  try {
    const daemon = join(root, "daemon");
    const workdir = join(root, "project");
    const nodeDir = join(workdir, ".anet", "nodes", "recorded-dir");
    mkdirSync(nodeDir, { recursive: true });
    const configPath = join(nodeDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ node_id: "n_1" }));
    mkdirSync(join(daemon, ".anet"), { recursive: true, mode: 0o700 });
    writeFileSync(join(daemon, ".anet", "child-workdirs.json"), JSON.stringify({
      "adopted-one": { adopted: true, node_id: "n_1", workdir, nodeDir,
        request_id: "adopt_1", launch_mode: "tmux" },
      "made-one": join(root, "made"),
    }), { mode: 0o600 });
    mkdirSync(join(root, "made"));
    expect(verifyCloneSource(daemon, "adopted-one", "n_1").configPath).toBe(process.platform === "win32" ? realpathSync.native(configPath) : configPath);
    expect(() => verifyCloneSource(daemon, "adopted-one", undefined)).toThrow("source_identity_mismatch");
    expect(() => verifyCloneSource(daemon, "adopted-one", "n_other")).toThrow("source_identity_mismatch");
    expect(() => verifyCloneSource(daemon, "unknown", "n_1")).toThrow("source_config_missing");
    writeFileSync(configPath, "{}");
    expect(() => verifyCloneSource(daemon, "adopted-one", "n_1")).toThrow("source_identity_mismatch");
    rmSync(configPath);
    const other = join(root, "other.json");
    writeFileSync(other, JSON.stringify({ node_id: "n_1" }));
    symlinkSync(other, configPath);
    expect(() => verifyCloneSource(daemon, "adopted-one", "n_1")).toThrow("source_path_unsafe");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an ancestor symlink or missing registered config never falls back to an alias profile", () => {
  const root = mkdtempSync(join(tmpdir(), "clone-bound-source-"));
  try {
    const daemon = join(root, "daemon"), actual = join(root, "actual"), link = join(root, "link");
    const alias = "source";
    for (const workdir of [daemon, actual]) {
      const dir = join(workdir, ".anet", "nodes", alias);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "config.json"), JSON.stringify({ node_id: "node_source" }));
    }
    symlinkSync(actual, link, "dir");
    recordChildWorkdir(daemon, alias, link);
    expect(() => verifyCloneSource(daemon, alias, "node_source")).toThrow("source_path_unsafe");
    recordChildWorkdir(daemon, alias, join(root, "gone"));
    expect(() => verifyCloneSource(daemon, alias, "node_source")).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("clone rejects a missing or mismatched request identity before creating a target", async () => {
  const root = mkdtempSync(join(tmpdir(), "clone-id-required-"));
  try {
    const daemon = join(root, "daemon"), source = join(root, "source");
    const profile = join(source, ".anet", "nodes", "source");
    mkdirSync(profile, { recursive: true });
    recordChildWorkdir(daemon, "source", source);
    writeFileSync(join(profile, "config.json"), JSON.stringify({ node_id: "node_source" }));
    writeFileSync(join(profile, "secrets.env"), "FIXTURE=not-copied\n", { mode: 0o600 });
    for (const source_node_id of [undefined, "node_other"]) {
      const acks: Record<string, unknown>[] = [];
      await handleCloneNodeDoorbell({ request_id: "cr_no_target" }, {
        callCommHub: async (tool, args) => {
          if (tool === "get_create_request") return { ok: true, child_token: NEW_TOKEN,
            node_spec: { name: "no-target", runtime: "claude-agent-sdk" },
            clone: { source_node_id, source_alias: "source", copy_secrets: true, workdir_policy: "share_source" } };
          if (tool !== "ack_create_request") throw Error(tool);
          acks.push(args);
          return { ok: true };
        },
        workDir: daemon, hubUrl: "https://hub.example", log: () => {}, warn: () => {},
        serializeEnvLocal: serializeEnvLocalDaemon,
      });
      expect(acks).toEqual([{ request_id: "cr_no_target", status: "failed", error: expect.stringContaining("source_identity_mismatch:") }]);
      expect(String(acks[0]?.error)).toContain(source_node_id ? "re-register" : "Upgrade the Hub");
      expect(existsSync(join(source, ".anet", "nodes", "no-target"))).toBe(false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("skill and session copies omit sensitive runtime state at any depth", () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "clone-copy-boundary-"));
  try {
    const source = join(root, "from"), target = join(root, "to");
    const names = ["vault-grants.json", "token", "revoked-vault-keys.json", "managed-children.json", "active-turn.json", "secrets.env",
      "opencode-attach.sh", "opencode-attach.sh.tmp-fixture", ".opencode-attach.sh.tmp-x", ".vault-grants.lock", "vault-grants.json.tmp-fixture"];
    const session = (cwd: string) => join(root, ".grok", "sessions", encodeURIComponent(cwd), "session");
    for (const dir of [join(source, ".claude", "skills"), session(source)]) {
      mkdirSync(join(dir, "nested"), { recursive: true });
      writeFileSync(join(dir, "nested", "allowed.md"), "ordinary fixture");
      writeFileSync(join(dir, "nested", "config.json"), "{}");
      for (const name of names) writeFileSync(join(dir, "nested", name), "excluded fixture");
    }
    symlinkSync(join(source, ".claude"), join(source, ".codex"), "dir");
    expect(copyCloneSkills(source, target)).toContain(".claude/skills");
    expect(existsSync(join(target, ".codex", "skills"))).toBe(false);
    expect(copySessionTranscript({ runtime: "grok-build-cli", sessionId: "session", sourceWorkdir: source,
      targetWorkdir: target, sourceNodeDir: source, targetNodeDir: target, home: root })).toBe(true);
    for (const dir of [join(target, ".claude", "skills"), session(target)]) {
      expect(existsSync(join(dir, "nested", "allowed.md"))).toBe(true);
      expect(existsSync(join(dir, "nested", "config.json"))).toBe(true);
      for (const name of names) expect(existsSync(join(dir, "nested", name))).toBe(false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cwd-only source through canonical daemon root checks legacy candidates by ID", () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "clone-cwd-source-"));
  try {
    const daemon = join(root, "workspace"), link = join(root, "daemon-link"), alias = "通信鸽";
    const nodes = join(daemon, ".anet", "nodes");
    for (const name of [alias, "workspace", nodeDirNameFor(alias)]) {
      const dir = join(nodes, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "config.json"), JSON.stringify({ node_id: name === "workspace" ? "other" : "expected" }));
    }
    symlinkSync(daemon, link, "dir");
    expect(verifyCloneSource(link, alias, "expected").nodeDir).toBe(join(nodes, alias));
    writeFileSync(join(nodes, alias, "config.json"), "{}");
    expect(verifyCloneSource(link, alias, "expected").nodeDir).toBe(join(nodes, nodeDirNameFor(alias)));
    expect(() => verifyCloneSource(link, alias, "wrong")).toThrow("source_identity_mismatch");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("large snapshots omit an incomplete JSONL tail and only retry files owned by this request", () => {
  const home = mkdtempSync(join(tmpdir(), "clone-large-session-"));
  try {
    const sourceWorkdir = join(home, "source"), targetWorkdir = join(home, "target");
    const from = claudeTranscriptPath(home, sourceWorkdir, SESSION), to = claudeTranscriptPath(home, targetWorkdir, SESSION);
    mkdirSync(join(from, ".."), { recursive: true });
    const line = '{"record":true}\n';
    const full = line.repeat(Math.ceil(70 * 1024 * 1024 / line.length));
    writeFileSync(from, full + '{"partial":');
    const copies = new Map();
    const args = { runtime: "claude-agent-sdk", sessionId: SESSION, sourceWorkdir, targetWorkdir,
      sourceNodeDir: sourceWorkdir, targetNodeDir: targetWorkdir, home, copies };
    expect(copySessionTranscript(args)).toBe(true);
    expect(statSync(to).size).toBe(full.length);
    writeFileSync(from, line + line);
    expect(copySessionTranscript(args)).toBe(true);
    expect(readFileSync(to, "utf8")).toBe(line + line);
    expect(copySessionTranscript({ ...args, copies: new Map() })).toBe(false);
    rmSync(to);
    const unrelated = join(home, "unrelated");
    writeFileSync(unrelated, "leave intact");
    symlinkSync(unrelated, to);
    expect(copySessionTranscript(args)).toBe(false);
    expect(readFileSync(unrelated, "utf8")).toBe("leave intact");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Claude snapshot succeeds while a separate process is appending JSONL", async () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "clone-live-session-"));
  const sourceWorkdir = join(home, "source"), targetWorkdir = join(home, "target");
  const from = claudeTranscriptPath(home, sourceWorkdir, SESSION), to = claudeTranscriptPath(home, targetWorkdir, SESSION);
  mkdirSync(join(from, ".."), { recursive: true });
  writeFileSync(from, '{"initial":true}\n'.repeat(1024 * 1024));
  const writer = Bun.spawn([process.execPath, "-e", `
    const { appendFileSync } = require('node:fs');
    const append = () => appendFileSync(process.argv[1], '{"appended":true}\\n');
    append();
    console.log('ready');
    setInterval(append, 1);
  `, from], { stdout: "pipe", stderr: "inherit" });
  try {
    const ready = writer.stdout.getReader();
    expect(new TextDecoder().decode((await ready.read()).value)).toContain("ready");
    const startSize = statSync(from).size;
    expect(copySessionTranscript({ runtime: "claude-agent-sdk", sessionId: SESSION, sourceWorkdir, targetWorkdir,
      sourceNodeDir: sourceWorkdir, targetNodeDir: targetWorkdir, home })).toBe(true);
    const endSize = statSync(from).size;
    const snapshot = readFileSync(to);
    expect(endSize).toBeGreaterThan(startSize);
    expect(snapshot.length).toBeGreaterThanOrEqual(startSize);
    expect(snapshot.length).toBeLessThanOrEqual(endSize);
    expect(snapshot.at(-1)).toBe(10);
  } finally {
    writer.kill();
    await writer.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

test("failed session copies ACK before spawn, remove only request-created entries, and redact paths", async () => {
  // Archive keys must use the same physical cwd as the Fork handler. A short
  // TEMP alias here would seed the collision under the wrong destination key.
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "clone-session-ack-"));
  const daemon = join(root, "daemon"), source = join(root, "source"), target = join(root, "source-2");
  const profile = join(source, ".anet", "nodes", "source");
  const home = join(root, "home");
  const from = claudeTranscriptPath(home, source, SESSION), to = claudeTranscriptPath(home, target, SESSION);
  const other = join(root, "secret-looking-file");
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = home;
    mkdirSync(profile, { recursive: true });
    mkdirSync(join(from, ".."), { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({ node_id: "source-id", runtime: "claude-agent-sdk", session: SESSION }));
    recordChildWorkdir(daemon, "source", source);
    let spawned = false;
    const acks: Record<string, unknown>[] = [];
    const run = () => handleCloneNodeDoorbell({ request_id: "cr_failed_copy" }, {
      callCommHub: async (tool, args) => {
        if (tool === "get_create_request") return { ok: true, child_token: NEW_TOKEN, node_spec: { name: "forked" },
          clone: { source_node_id: "source-id", source_alias: "source", copy_session: true } };
        acks.push(args);
        return { ok: true };
      }, workDir: daemon, hubUrl: "http://127.0.0.1:9", log: () => {}, warn: () => {},
      serializeEnvLocal: serializeEnvLocalDaemon, spawnChild: () => { spawned = true; throw Error("unexpected launch"); },
    });
    writeFileSync(other, "keep intact");
    symlinkSync(other, from);
    // No existing working directory: source-2 is the first free sibling.
    await run();
    expect(acks.pop()).toMatchObject({ status: "failed", error: expect.stringContaining("session_copy_failed:unsafe_source:") });
    expect(existsSync(target)).toBe(false);
    rmSync(from);
    writeFileSync(from, '{"first":true}\n');
    mkdirSync(join(to, ".."), { recursive: true });
    writeFileSync(to, "foreign destination");
    await run();
    const ack = acks.pop();
    expect(ack).toMatchObject({ status: "failed", error: expect.stringContaining("session_copy_failed:destination_conflict:") });
    expect(String(ack?.error)).not.toContain(root);
    expect(String(ack?.error)).not.toContain("secret-looking-file");
    expect(readFileSync(to, "utf8")).toBe("foreign destination");
    expect(readFileSync(other, "utf8")).toBe("keep intact");
    expect(existsSync(target)).toBe(false);
    expect(spawned).toBe(false);
    expect(acks).toHaveLength(0);
    rmSync(from);
    expect(copySessionTranscript({ runtime: "claude-agent-sdk", sessionId: SESSION, sourceWorkdir: source,
      targetWorkdir: target, sourceNodeDir: profile, targetNodeDir: target, home })).toBe(false);
    expect(readFileSync(to, "utf8")).toBe("foreign destination");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test("session copy is per runtime and does not pretend a missing transcript was forked", () => {
  expect(planSessionCopy({
    runtime: "claude-agent-sdk", copySession: true, sessionId: SESSION, transcriptFound: true, field: "session",
  }).capability).toBe("files_copied");
  const missing = planSessionCopy({
    runtime: "claude-code-cli", copySession: true, sessionId: SESSION, transcriptFound: false, field: "session",
  });
  expect(missing.capability).toBe("unsupported");
  expect(missing.sessionId).toBeUndefined();
  expect(missing.reason).toContain("empty session");
  const codex = planSessionCopy({
    runtime: "codex-app-server", copySession: true, sessionId: "thread_1", transcriptFound: false, field: "codexThreadId",
  });
  expect(codex.capability).toBe("unsupported");
  expect(codex.reason).toContain("codex fork");
  const oc = planSessionCopy({
    runtime: "opencode-cli", copySession: true, sessionId: "ses_abc", transcriptFound: false, field: "session",
  });
  expect(oc.capability).toBe("id_aliased");
  expect(oc.sessionId).toBe("ses_abc");
  expect(oc.reason).toContain("not a private fork");
  const ocNew = planSessionCopy({
    runtime: "opencode-cli", copySession: true, sessionId: "ses_abc", transcriptFound: false, field: "session", policy: "new_empty",
  });
  expect(ocNew.capability).toBe("unsupported");
  expect(ocNew.sessionId).toBeUndefined();
  expect(ocNew.reason).toContain("fresh session");
  expect(planSessionCopy({
    runtime: "claude-agent-sdk", copySession: false, sessionId: SESSION, transcriptFound: true, field: "session",
  }).capability).toBe("skipped");
});

test("buildClonedConfig keeps the new token and only the session id the plan allows", () => {
  const source = {
    token: SOURCE_TOKEN,
    runtime: "claude-agent-sdk",
    model: "provider/model",
    flags: { permissionMode: "plan", apiKey: "sk-leak" },
    channels: ["server:commhub", "telegram:bot"],
    env: { PLAIN: "hello", ANTHROPIC_API_KEY: "sk-real" },
    session: SESSION,
    hub: "http://hub",
  };
  const copied = buildClonedConfig({
    source, name: "cloned-child", nodeId: "node_new", token: NEW_TOKEN, hubUrl: "http://hub",
    targetWorkdir: "/srv/proj/cloned-child",
    session: { capability: "files_copied", field: "session", sessionId: SESSION, reason: "copied" },
  });
  expect(copied.config.token).toBe(NEW_TOKEN);
  expect(JSON.stringify(copied.config)).not.toContain(SOURCE_TOKEN);
  expect(JSON.stringify(copied.config)).not.toContain("sk-leak");
  expect(JSON.stringify(copied.config)).not.toContain("sk-real");
  expect(copied.config.session).toBe(SESSION);
  expect(copied.config.model).toBe("provider/model");
  expect(copied.config.channels).toEqual(["server:commhub"]);
  expect(copied.skipped.join(" ")).toContain("ANTHROPIC_API_KEY");
  const bare = buildClonedConfig({
    source, name: "cloned-child", nodeId: "node_new", token: NEW_TOKEN, hubUrl: "http://hub",
    targetWorkdir: "/w",
    session: { capability: "unsupported", reason: "no transcript" },
  });
  expect(bare.config.session).toBeUndefined();
});

test("Claude transcript is copied into the new cwd key; Codex rollout is copied without auth.json", () => {
  const root = mkdtempSync(join(tmpdir(), "clone938-"));
  const home = join(root, "home");
  const srcWd = join(root, "srcproj");
  const dstWd = join(root, "cloned-child");
  const srcNode = join(srcWd, ".anet", "nodes", "src-child");
  const dstNode = join(dstWd, ".anet", "nodes", "cloned-child");
  mkdirSync(srcNode, { recursive: true });
  const transcript = claudeTranscriptPath(home, srcWd, SESSION);
  mkdirSync(join(transcript, ".."), { recursive: true });
  writeFileSync(transcript, "{\"hi\":1}\n");
  expect(copySessionTranscript({
    runtime: "claude-agent-sdk", sessionId: SESSION, sourceWorkdir: srcWd, targetWorkdir: dstWd,
    sourceNodeDir: srcNode, targetNodeDir: dstNode, home,
  })).toBe(true);
  expect(readFileSync(claudeTranscriptPath(home, dstWd, SESSION), "utf8")).toContain("hi");
  expect(encodeCwd(srcWd)).not.toBe(encodeCwd(dstWd));

  const thread = "thread_abc";
  const rollout = join(srcNode, "codex-home", "sessions", "2026", "10", "11", `rollout-1-${thread}.jsonl`);
  mkdirSync(join(rollout, ".."), { recursive: true });
  writeFileSync(rollout, "{\"type\":\"turn\"}\n");
  writeFileSync(join(srcNode, "codex-home", "auth.json"), "{\"tokens\":{\"refresh_token\":\"secret-login\"}}");
  expect(copySessionTranscript({
    runtime: "codex-sdk", sessionId: thread, sourceWorkdir: srcWd, targetWorkdir: dstWd,
    sourceNodeDir: srcNode, targetNodeDir: dstNode, home,
  })).toBe(true);
  const copiedRollout = join(dstNode, "codex-home", "sessions", "2026", "10", "11", `rollout-1-${thread}.jsonl`);
  expect(readFileSync(copiedRollout, "utf8")).toContain("turn");
  expect(existsSync(join(dstNode, "codex-home", "auth.json"))).toBe(false);
  rmSync(root, { recursive: true, force: true });
});

test("doorbell writes the clone with the new token and the copied Claude session", async () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "clone938-door-"));
  const home = join(root, "home");
  const daemon = join(root, "daemon");
  const srcWd = join(root, "srcproj");
  const pin = join(root, "pin");
  mkdirSync(join(srcWd, ".anet", "nodes", "src-child"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(srcWd, ".anet", "nodes", "src-child", "config.json"), JSON.stringify({
    node_id: "node_src", alias: "src-child", node_name: "src-child", runtime: "claude-agent-sdk",
    model: "provider/model", token: SOURCE_TOKEN, session: SESSION, flags: { permissionMode: "plan" },
    channels: ["server:commhub"],
  }));
  const transcript = claudeTranscriptPath(home, srcWd, SESSION);
  mkdirSync(join(transcript, ".."), { recursive: true });
  writeFileSync(transcript, "{\"role\":\"user\"}\n");
  recordChildWorkdir(daemon, "src-child", srcWd);
  writeFileSync(join(srcWd, "AGENTS.md"), "# src-child\n你的工作提 PR\n");
  writeFileSync(join(srcWd, "opencode.json"), JSON.stringify({ mcp: { headers: { Authorization: `Bearer ${SOURCE_TOKEN}` } } }));
  writeFileSync(join(srcWd, "ANET-COMMHUB.md"), "You are Agent Network node src-child.\n");

  const pkg = join(pin, "pkg");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@sleep2agi/agent-network", bin: { anet: "bin/anet.cjs" } }));
  const anet = join(pkg, "bin", "anet.cjs");
  writeFileSync(anet, "#!/usr/bin/env node\n// anet 的 bin 入口垫片\n// PARSE_FLOOR\n");
  chmodSync(anet, 0o755);

  const saved = {
    HOME: process.env.HOME, ANET_BIN_ABS: process.env.ANET_BIN_ABS,
    ANET_DAEMON_ALLOW_ENV_BIN: process.env.ANET_DAEMON_ALLOW_ENV_BIN,
    ANET_BIN_SHA256: process.env.ANET_BIN_SHA256, ANET_DAEMON_PATH_CONF: process.env.ANET_DAEMON_PATH_CONF,
    ANET_DAEMON_STRICT_ROOT_BIN: process.env.ANET_DAEMON_STRICT_ROOT_BIN,
  };
  let sleepPid = 0;
  const acks: Record<string, unknown>[] = [];
  try {
    process.env.HOME = home;
    process.env.ANET_DAEMON_ALLOW_ENV_BIN = "1";
    process.env.ANET_BIN_ABS = anet;
    process.env.ANET_DAEMON_PATH_CONF = join(pin, "missing.conf");
    delete process.env.ANET_BIN_SHA256;
    delete process.env.ANET_DAEMON_STRICT_ROOT_BIN;
    _resetAnetBinAbsForTest();
    await handleCloneNodeDoorbell({ request_id: "cr_clone_door" }, {
      callCommHub: async (tool, args) => {
        if (tool === "get_create_request") {
          return {
            ok: true,
            node_spec: { name: "cloned-child", runtime: "claude-agent-sdk", model: "provider/model" },
            child_token: NEW_TOKEN,
            env_blob: {},
            clone: { source_node_id: "node_src", source_alias: "src-child", copy_session: true, workdir_policy: "new_empty", channels: ["server:commhub"] },
          };
        }
        if (tool === "ack_create_request") { acks.push(args); return { ok: true }; }
        throw new Error(`unexpected ${tool}`);
      },
      workDir: daemon,
      hubUrl: "http://127.0.0.1:9",
      log: () => {},
      warn: () => {},
      serializeEnvLocal: serializeEnvLocalDaemon,
      spawnChild: () => {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore", detached: true });
        sleepPid = child.pid ?? 0;
        return child;
      },
      capabilityCheckMs: 30,
    });
    expect(acks.map((a) => a.status)).toEqual(["started"]);
    const reg = JSON.parse(readFileSync(join(daemon, ".anet", "child-workdirs.json"), "utf8"));
    const wd = reg["cloned-child"] as string;
    // admin 2026-11-10: new folder = `<source folder>-N` beside the source.
    expect(wd).toBe(join(root, "srcproj-2"));
    expect(readFileSync(join(wd, "AGENTS.md"), "utf8")).toContain("你的工作提 PR");
    // Per-node generated files carry the source identity/token: never seeded.
    expect(existsSync(join(wd, "opencode.json"))).toBe(false);
    expect(existsSync(join(wd, "ANET-COMMHUB.md"))).toBe(false);
    const cfg = JSON.parse(readFileSync(join(wd, ".anet", "nodes", "cloned-child", "config.json"), "utf8"));
    expect(cfg.token).toBe(NEW_TOKEN);
    expect(cfg.alias).toBe("cloned-child");
    expect(cfg.node_id).toBe("node_clone_door");
    expect(cfg.session).toBe(SESSION);
    expect(cfg.runtime).toBe("claude-agent-sdk");
    expect(cfg.model).toBe("provider/model");
    expect(JSON.stringify(cfg)).not.toContain(SOURCE_TOKEN);
    expect(readFileSync(claudeTranscriptPath(home, wd, SESSION), "utf8")).toContain("user");
    expect(readFileSync(join(srcWd, ".anet", "nodes", "src-child", "config.json"), "utf8")).toContain(SOURCE_TOKEN);
  } finally {
    if (sleepPid > 0) { try { process.kill(sleepPid, "SIGKILL"); } catch { /* gone */ } }
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetAnetBinAbsForTest();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("doorbell refuses when the target directory already holds another alias", async () => {
  const root = mkdtempSync(join(tmpdir(), "clone938-collide-"));
  const home = join(root, "home");
  const daemon = join(root, "daemon");
  const srcWd = join(root, "srcproj");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(srcWd, ".anet", "nodes", "src-child"), { recursive: true });
  writeFileSync(join(srcWd, ".anet", "nodes", "src-child", "config.json"), JSON.stringify({
    node_id: "node_src", alias: "src-child", node_name: "src-child", runtime: "claude-agent-sdk", token: SOURCE_TOKEN,
  }));
  recordChildWorkdir(daemon, "src-child", srcWd);
  const taken = join(srcWd, ".anet", "nodes", "cloned-child");
  mkdirSync(taken, { recursive: true });
  writeFileSync(join(taken, "config.json"), JSON.stringify({ alias: "someone-else", node_name: "someone-else" }));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  const acks: Record<string, unknown>[] = [];
  try {
    await handleCloneNodeDoorbell({ request_id: "cr_collide" }, {
      callCommHub: async (tool, args) => {
        if (tool === "get_create_request") {
          return {
            ok: true, child_token: NEW_TOKEN,
            node_spec: { name: "cloned-child", runtime: "claude-agent-sdk" },
            clone: { source_node_id: "node_src", source_alias: "src-child", copy_session: false, workdir_policy: "share_source" },
          };
        }
        if (tool === "ack_create_request") { acks.push(args); return { ok: true }; }
        throw new Error(tool);
      },
      workDir: daemon, hubUrl: "http://127.0.0.1:9", log: () => {}, warn: () => {},
      serializeEnvLocal: serializeEnvLocalDaemon,
      spawnChild: () => { throw new Error("must not spawn"); },
      capabilityCheckMs: 0,
    });
    expect(acks).toHaveLength(1);
    expect(acks[0].status).toBe("rejected");
    expect(String(acks[0].error)).toContain("node_name_conflict");
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenCode shared-serve clone keeps the shared serve and uses the daemon's Hub URL (vdev 2026-11-11)", () => {
  const source = {
    runtime: "opencode-cli", opencodeGeneration: "v2", opencodeMode: "copresence", token: SOURCE_TOKEN,
    hub: "http://hub.example:9300", network_id: "net_1",
    opencodeSharedServerUrl: "http://127.0.0.1:4097", opencodeSharedServerPasswordFile: "/srv/shared/server-password",
  };
  const daemonHub = "https://hub.example";
  // Always the daemon's own Hub URL (the node process, spawned with the daemon's env, dials it).
  expect(cloneHubUrl(source, daemonHub)).toBe(daemonHub);
  expect(cloneHubUrl({ runtime: "claude-code-cli", hub: "http://hub.example:9300" }, daemonHub)).toBe(daemonHub);
  const { config } = buildClonedConfig({
    source, name: "c", nodeId: "node_c", token: NEW_TOKEN, hubUrl: cloneHubUrl(source, daemonHub),
    session: { capability: "unsupported", reason: "fresh" }, targetWorkdir: "/srv/ws/c",
  });
  expect(config.opencodeSharedServerUrl).toBe("http://127.0.0.1:4097");
  expect(config.opencodeSharedServerPasswordFile).toBe("/srv/shared/server-password");
  expect(config.hub).toBe(daemonHub);
  expect(config.network_id).toBe("net_1");
  expect(config.token).toBe(NEW_TOKEN);
  expect(JSON.stringify(config)).not.toContain(SOURCE_TOKEN);
});

test("normalizeClonedRuntime maps antigravity-sdk -> antigravity-acp and opencode-sdk -> opencode-cli", () => {
  expect(normalizeClonedRuntime("antigravity-sdk")).toBe("antigravity-acp");
  expect(normalizeClonedRuntime("antigravity-acp")).toBe("antigravity-acp");
  expect(normalizeClonedRuntime("opencode-sdk")).toBe("opencode-cli");
  expect(normalizeClonedRuntime("claude-agent-sdk")).toBe("claude-agent-sdk");
});

test("copyClonedNodeSecrets + doorbell clones agy node with node-secrets.json, daemon scoped-secrets, secrets-source.json, and legacy secrets.env while stripping ntok_", async () => {
  const root = mkdtempSync(join(tmpdir(), "clone-agy-sec-"));
  const home = join(root, "home");
  const daemon = join(root, "daemon");
  const daemonNodeDir = join(daemon, ".anet", "nodes", "daemon-a");
  const srcWd = join(root, "agyproj");
  const srcNodeDir = join(srcWd, ".anet", "nodes", "agy-src");
  const pin = join(root, "pin");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(daemonNodeDir, { recursive: true, mode: 0o700 });
  mkdirSync(srcNodeDir, { recursive: true, mode: 0o700 });
  chmodSync(daemonNodeDir, 0o700);

  writeFileSync(join(daemonNodeDir, "config.json"), JSON.stringify({
    role: "host_supervisor", node_id: "node_daemon_a", network_id: "net_agy", alias: "daemon-a",
  }), { mode: 0o600 });
  chmodSync(join(daemonNodeDir, "config.json"), 0o600);
  writeFileSync(join(daemonNodeDir, "scoped-secrets.json"), JSON.stringify({
    schema: 1,
    network_id: "net_agy",
    daemon_node_id: "node_daemon_a",
    revision: 3,
    defaults: { DAEMON_SHARED_KEY: "shared-val" },
    nodes: {
      node_agy_src: {
        DASHSCOPE_API_KEY: "sk-dashscope-from-daemon-scope",
        COMMHUB_TOKEN: SOURCE_TOKEN,
      },
    },
  }), { mode: 0o600 });
  chmodSync(join(daemonNodeDir, "scoped-secrets.json"), 0o600);

  writeFileSync(join(srcNodeDir, "config.json"), JSON.stringify({
    node_id: "node_agy_src",
    alias: "agy-src",
    node_name: "agy-src",
    network_id: "net_agy",
    runtime: "antigravity-sdk",
    model: "gemini-4-neon-high",
    token: SOURCE_TOKEN,
    channels: ["server:commhub"],
  }), { mode: 0o600 });
  chmodSync(join(srcNodeDir, "config.json"), 0o600);

  writeFileSync(join(srcNodeDir, "node-secrets.json"), JSON.stringify({
    schema: 1,
    node_id: "node_agy_src",
    network_id: "net_agy",
    revision: 2,
    values: {
      GITHUB_TOKEN: "ghp_cloned_node_secret",
      ANET_TOKEN: "ntok_must_not_copy",
    },
  }), { mode: 0o600 });
  chmodSync(join(srcNodeDir, "node-secrets.json"), 0o600);

  writeFileSync(join(srcNodeDir, "secrets.env"), `LEGACY_KEY=legacy-val\nCOMMHUB_TOKEN=${SOURCE_TOKEN}\nBAD_TOK=ntok_leak\n`, { mode: 0o600 });
  chmodSync(join(srcNodeDir, "secrets.env"), 0o600);

  recordChildWorkdir(daemon, "agy-src", srcWd);

  const pkg = join(pin, "pkg");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@sleep2agi/agent-network", bin: { anet: "bin/anet.cjs" } }));
  const anet = join(pkg, "bin", "anet.cjs");
  writeFileSync(anet, "#!/usr/bin/env node\n// stub\n");
  chmodSync(anet, 0o755);

  const saved = {
    HOME: process.env.HOME, ANET_BIN_ABS: process.env.ANET_BIN_ABS,
    ANET_DAEMON_ALLOW_ENV_BIN: process.env.ANET_DAEMON_ALLOW_ENV_BIN,
    ANET_BIN_SHA256: process.env.ANET_BIN_SHA256, ANET_DAEMON_PATH_CONF: process.env.ANET_DAEMON_PATH_CONF,
    ANET_DAEMON_STRICT_ROOT_BIN: process.env.ANET_DAEMON_STRICT_ROOT_BIN,
  };
  const pids: number[] = [];
  const acks: Record<string, unknown>[] = [];
  const logs: string[] = [];
  try {
    process.env.HOME = home;
    process.env.ANET_DAEMON_ALLOW_ENV_BIN = "1";
    process.env.ANET_BIN_ABS = anet;
    process.env.ANET_DAEMON_PATH_CONF = join(pin, "missing.conf");
    delete process.env.ANET_BIN_SHA256;
    delete process.env.ANET_DAEMON_STRICT_ROOT_BIN;
    _resetAnetBinAbsForTest();

    // 1. copy_secrets=true: copies node-secrets.json, daemon scoped-secrets nodes[src], legacy secrets.env, AND binds secrets-source.json
    await handleCloneNodeDoorbell({ request_id: "cr_agy_with_sec" }, {
      callCommHub: async (tool, args) => {
        if (tool === "get_create_request") {
          return {
            ok: true,
            network_id: "net_agy",
            node_spec: { name: "agy-copy", runtime: "antigravity-acp", model: "gemini-4-neon-high" },
            child_token: NEW_TOKEN,
            env_blob: {},
            clone: {
              source_node_id: "node_agy_src",
              source_alias: "agy-src",
              copy_session: false,
              copy_secrets: true,
              workdir_policy: "share_source",
              channels: ["server:commhub"],
            },
          };
        }
        if (tool === "ack_create_request") { acks.push(args); return { ok: true }; }
        throw new Error(`unexpected ${tool}`);
      },
      workDir: daemon,
      hubUrl: "https://hub.example",
      providerScope: { alias: "daemon-a", networkId: "net_agy", daemonId: "node_daemon_a" },
      allowedRuntimes: ["antigravity-acp"],
      log: (m) => logs.push(m),
      warn: (m) => logs.push(`WARN:${m}`),
      serializeEnvLocal: serializeEnvLocalDaemon,
      spawnChild: () => {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore", detached: true });
        if (child.pid) pids.push(child.pid);
        return child;
      },
      capabilityCheckMs: 20,
    });

    const dstDir = join(srcWd, ".anet", "nodes", "agy-copy");
    if (process.platform === "win32") {
      expect(acks[0]?.status).toBe("failed");
      expect(String(acks[0]?.error)).toStartWith("source_secret_permissions_unverified:");
      expect(existsSync(dstDir)).toBe(false);
      expect(pids).toHaveLength(0);
    } else {
      expect(acks[0]?.status).toBe("started");
      const dstCfg = JSON.parse(readFileSync(join(dstDir, "config.json"), "utf8"));
      expect(dstCfg.runtime).toBe("antigravity-acp");
      expect(dstCfg.token).toBe(NEW_TOKEN);
      expect(dstCfg.network_id).toBe("net_agy");

      // End-to-end readback using real production readScopedNodeEnv!
      const loadedEnv = readScopedNodeEnv(dstDir);
      expect(loadedEnv).toEqual({
        DAEMON_SHARED_KEY: "shared-val",
        DASHSCOPE_API_KEY: "sk-dashscope-from-daemon-scope",
        GITHUB_TOKEN: "ghp_cloned_node_secret",
      });
      expect(loadedEnv.COMMHUB_TOKEN).toBeUndefined();
      expect(loadedEnv.ANET_TOKEN).toBeUndefined();

      // Legacy secrets.env copied cleanly without tokens
      const legacyOut = readFileSync(join(dstDir, "secrets.env"), "utf8");
      expect(legacyOut).toContain("LEGACY_KEY");
      expect(legacyOut).toContain("legacy-val");
      expect(legacyOut).not.toContain(SOURCE_TOKEN);
      expect(legacyOut).not.toContain("ntok_leak");

      // Logs must never leak secret values
      const joinedLogs = logs.join("\n");
      expect(joinedLogs).toContain("copied secrets: node_secrets=1, daemon_scoped=1, legacy_env=1");
      expect(joinedLogs).not.toContain("sk-dashscope-from-daemon-scope");
      expect(joinedLogs).not.toContain("ghp_cloned_node_secret");
      expect(joinedLogs).not.toContain("legacy-val");
    }

    // 2. copy_secrets=false: STILL binds secrets-source.json (daemon defaults), does NOT copy source per-node secrets
    await handleCloneNodeDoorbell({ request_id: "cr_agy_no_sec" }, {
      callCommHub: async (tool, args) => {
        if (tool === "get_create_request") {
          return {
            ok: true,
            network_id: "net_agy",
            node_spec: { name: "agy-clean", runtime: "antigravity-acp", model: "gemini-4-neon-high" },
            child_token: NEW_TOKEN,
            env_blob: {},
            clone: {
              source_node_id: "node_agy_src",
              source_alias: "agy-src",
              copy_session: false,
              copy_secrets: false,
              workdir_policy: "share_source",
              channels: ["server:commhub"],
            },
          };
        }
        if (tool === "ack_create_request") { acks.push(args); return { ok: true }; }
        throw new Error(`unexpected ${tool}`);
      },
      workDir: daemon,
      hubUrl: "https://hub.example",
      providerScope: { alias: "daemon-a", networkId: "net_agy", daemonId: "node_daemon_a" },
      allowedRuntimes: ["antigravity-acp"],
      log: () => {},
      warn: () => {},
      serializeEnvLocal: serializeEnvLocalDaemon,
      spawnChild: () => {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "ignore", detached: true });
        if (child.pid) pids.push(child.pid);
        return child;
      },
      capabilityCheckMs: 20,
    });
    const cleanDir = join(srcWd, ".anet", "nodes", "agy-clean");
    const cleanEnv = readScopedNodeEnv(cleanDir);
    expect(cleanEnv).toEqual({ DAEMON_SHARED_KEY: "shared-val" });
    expect(existsSync(join(cleanDir, "node-secrets.json"))).toBe(false);
    expect(existsSync(join(cleanDir, "secrets.env"))).toBe(false);
  } finally {
    for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetAnetBinAbsForTest();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("copyCloneSkills copies project skills without symlinks and Antigravity exposes skill roots", () => {
  const root = mkdtempSync(join(tmpdir(), "anet-clone-skills-"));
  const src = join(root, "src");
  const dst = join(root, "dst");
  try {
    mkdirSync(join(src, ".agents", "skills", "deploy"), { recursive: true });
    mkdirSync(join(src, ".gemini", "skills", "helper"), { recursive: true });
    mkdirSync(dst, { recursive: true });
    writeFileSync(join(src, ".agents", "skills", "deploy", "SKILL.md"), "---\nname: deploy\n---\n");
    writeFileSync(join(src, ".gemini", "skills", "helper", "SKILL.md"), "---\nname: helper\n---\n");
    writeFileSync(join(src, ".agents", "skills", "deploy", "auth.json"), "{\"secret\":true}");
    symlinkSync("/etc/hosts", join(src, ".agents", "skills", "deploy", "link.md"));

    const dirs = copyCloneSkills(src, dst);
    expect(dirs).toEqual([".agents/skills", ".gemini/skills"]);
    expect(existsSync(join(dst, ".agents", "skills", "deploy", "SKILL.md"))).toBe(true);
    expect(existsSync(join(dst, ".gemini", "skills", "helper", "SKILL.md"))).toBe(true);
    expect(existsSync(join(dst, ".agents", "skills", "deploy", "auth.json"))).toBe(false);
    expect(existsSync(join(dst, ".agents", "skills", "deploy", "link.md"))).toBe(false);
    expect(normalizeClonedRuntime("agy")).toBe("antigravity-acp");
    expect(normalizeClonedRuntime("antigravity")).toBe("antigravity-acp");
    expect(skillRootsForRuntime("antigravity", { workDir: src, home: root }).some(r => r.label === ".agents/skills")).toBe(true);
    expect(skillRootsForRuntime("antigravity-acp", { workDir: src, home: root }).some(r => r.label === "~/.gemini/skills")).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("share_source compares archive file identity and never replaces a different file", () => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "clone-share-archive-"));
  try {
    const src = join(root, "source"), dst = join(root, "target");
    mkdirSync(src);
    mkdirSync(dst);
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const from = claudeTranscriptPath(root, src, sessionId), to = claudeTranscriptPath(root, dst, sessionId);
    mkdirSync(dirname(from), { recursive: true });
    const body = '{"type":"user","marker":"source"}\n';
    writeFileSync(from, body);
    const input = { runtime: "claude-agent-sdk", sessionId, home: root, policy: "share_source" as const,
      sourceWorkdir: src, sourceNodeDir: src, targetWorkdir: dst, targetNodeDir: dst };
    expect(copySessionTranscript(input)).toBe(true);
    expect(readFileSync(to, "utf8")).toBe(body);
    writeFileSync(to, '{"type":"user","marker":"destination"}\n');
    expect(copySessionTranscript(input)).toBe(false);
    expect(readFileSync(to, "utf8")).toBe('{"type":"user","marker":"destination"}\n');
    expect(copySessionTranscript({ ...input, targetWorkdir: src })).toBe(true);
    expect(readFileSync(from, "utf8")).toBe(body);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
