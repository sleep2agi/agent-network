import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  defaultWorktreeBranchFor,
  GitWorktreeError,
  inspectGitWorktreeCleanliness,
  parseGitWorktreeSpec,
  prepareGitWorktree,
  readWorktreeMetadataFromConfig,
  removeGitWorktreeSafely,
  rollbackGitWorktree,
  withRepoWorktreeLock,
} from "./git-worktree.js";
import {
  _resetAnetBinAbsForTest,
  buildAnetArgsDaemon,
  handleCreateNodeDoorbell,
} from "./create-node-daemon.js";
import {
  _resetChildrenMapForTest,
  handleStopDoorbell,
} from "./stop-daemon.js";
import { childWorkDirFor } from "./child-workdir.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  });
}

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Test User"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(repoDir, "README.md"), "hello main\n", "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "initial commit"]);
}

function setupPinnedAnetFixture(baseDir: string): string {
  const pkgRoot = join(baseDir, "anet-pkg");
  const binDir = join(pkgRoot, "dist", "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(pkgRoot, "package.json"),
    JSON.stringify({
      name: "@sleep2agi/agent-network",
      bin: { anet: "dist/bin/anet.cjs" },
    }),
  );
  const binPath = join(binDir, "anet.cjs");
  writeFileSync(binPath, "#!/usr/bin/env node\n", { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return realpathSync(binPath);
}

function makeTempRoot(): string {
  // Use /tmp directly on POSIX so macOS `/var/folders` doesn't trip `assertWorkdirAllowed`'s `/var` guard.
  const base = process.platform === "win32" ? tmpdir() : "/tmp";
  return realpathSync(mkdtempSync(join(base, "anet-git-wt-")));
}

describe("parseGitWorktreeSpec & buildAnetArgsDaemon validation", () => {
  test("absent / null / enabled=false returns null (100% backward compatible)", () => {
    expect(parseGitWorktreeSpec(undefined)).toBeNull();
    expect(parseGitWorktreeSpec(null)).toBeNull();
    expect(parseGitWorktreeSpec({ enabled: false })).toBeNull();
    expect(buildAnetArgsDaemon({ name: "bot-a", runtime: "claude-agent-sdk" })).toEqual([
      "node", "create", "bot-a", "--runtime", "claude-agent-sdk",
    ]);
    expect(
      buildAnetArgsDaemon({ name: "bot-a", runtime: "claude-agent-sdk", git_worktree: { enabled: false } }),
    ).toEqual(["node", "create", "bot-a", "--runtime", "claude-agent-sdk"]);
  });

  test("rejects malformed specs and unknown keys", () => {
    for (const bad of ["yes", 123, [], {}, { enabled: "true" }, { enabled: true, extra: 1 }, { enabled: true, branch: 42 }]) {
      expect(() => parseGitWorktreeSpec(bad)).toThrow(/git_worktree_invalid/);
    }
  });

  test("rejects option injection (leading '-') and shell metacharacters in branch / base_branch", () => {
    const badBranches = [
      "-f",
      "--orphan",
      "feat;rm -rf /",
      "feat$(id)",
      "feat`whoami`",
      "feat|cat",
      "feat&echo",
      "feat name",
      "feat\nmain",
      "a..b",
      "feat@{1}",
      "/leading",
      "trailing/",
      "a//b",
      "bad.lock",
      "HEAD",
    ];
    for (const branch of badBranches) {
      expect(() => parseGitWorktreeSpec({ enabled: true, branch })).toThrow(/git_worktree_invalid_branch/);
      expect(() => buildAnetArgsDaemon({
        name: "bot-a",
        runtime: "claude-agent-sdk",
        git_worktree: { enabled: true, branch },
      })).toThrow(/git_worktree_invalid_branch/);
    }

    for (const base_branch of ["-main", "--all", "main;id", "main$(id)", "a..b", "HEAD@{0}"]) {
      expect(() => parseGitWorktreeSpec({ enabled: true, base_branch })).toThrow(/git_worktree_invalid_base/);
    }
  });

  test("rejects directory traversal ('..') and control chars in worktree_path", () => {
    for (const worktree_path of ["/tmp/a/../b", "~/../etc/pwn", "/tmp/wt/..", "/tmp/a\nb", "/tmp/a\u0000b"]) {
      expect(() => parseGitWorktreeSpec({ enabled: true, worktree_path })).toThrow(/git_worktree_invalid_path/);
    }
  });

  test("defaultWorktreeBranchFor produces clean ASCII anet/<slug> branch names", () => {
    expect(defaultWorktreeBranchFor("worker-1")).toBe("anet/worker-1");
    expect(defaultWorktreeBranchFor("中文节点")).toMatch(/^anet\/[a-z0-9._-]+$/);
  });
});

describe("prepareGitWorktree / rollbackGitWorktree / removeGitWorktreeSafely — real git init", () => {
  let root = "";
  let home = "";
  let repo = "";

  beforeEach(() => {
    root = makeTempRoot();
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    repo = join(home, "sample-repo");
    initGitRepo(repo);
  });

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test("repo aliases queue in order across failure while other roots progress", async () => {
    const alias = join(home, "alias");
    symlinkSync(repo, alias, "junction");
    const seen: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = withRepoWorktreeLock(repo, async () => {
      seen.push(1);
      await gate;
      throw new Error("injected");
    });
    const second = withRepoWorktreeLock(alias, async () => { seen.push(2); });
    const third = withRepoWorktreeLock(repo, async () => { seen.push(3); });
    try {
      await withRepoWorktreeLock(home, async () => { seen.push(0); });
      expect(seen).toEqual([1, 0]);
    } finally {
      release();
      await Promise.allSettled([first, second, third]);
    }
    await expect(first).rejects.toThrow("injected");
    expect(seen).toEqual([1, 0, 2, 3]);
  });

  test("concurrent adds and mixed removals leave only the main worktree", async () => {
    const trees = await Promise.all(Array.from({ length: 7 }, (_, i) => prepareGitWorktree({
      sourceDir: repo, nodeName: "slot-" + i, spec: { enabled: true },
      workdirEnv: { home, platform: process.platform },
    })));
    expect(new Set(trees.map(wt => wt.worktreePath)).size).toBe(7);
    await Promise.all(trees.map(async (wt, i) => {
      if (i % 2) await removeGitWorktreeSafely(repo, wt.worktreePath);
      else expect((await rollbackGitWorktree(wt)).errors).toEqual([]);
      expect(existsSync(wt.worktreePath)).toBe(false);
    }));
    expect(git(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
  }, 30_000);

  test("creates isolated sibling worktree outside source repo with clean source status", async () => {
    const wt = await prepareGitWorktree({
      sourceDir: repo,
      nodeName: "agent-alpha",
      spec: { enabled: true },
      workdirEnv: { home, platform: process.platform },
    });

    expect(wt.sourceRepo).toBe(repo);
    expect(wt.branch).toBe("anet/agent-alpha");
    expect(wt.baseBranch).toBe("HEAD");
    expect(dirname(wt.worktreePath)).toBe(home);
    expect(wt.worktreePath).toBe(join(home, "sample-repo-wt-agent-alpha"));
    expect(existsSync(join(wt.worktreePath, "README.md"))).toBe(true);

    // Source repo must remain 100% clean (never polluted by worktree).
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    // Worktree starts clean on the newly created branch.
    expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");
    expect(git(wt.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("anet/agent-alpha");
  });

  test("supports explicit base_branch, custom branch, and custom worktree_path", async () => {
    git(repo, ["checkout", "-b", "release/v1"]);
    writeFileSync(join(repo, "RELEASE.txt"), "v1-marker\n", "utf8");
    git(repo, ["add", "RELEASE.txt"]);
    git(repo, ["commit", "-m", "release v1 commit"]);
    git(repo, ["checkout", "main"]);

    const customPath = join(home, "custom-wt-dir");
    const wt = await prepareGitWorktree({
      sourceDir: repo,
      nodeName: "agent-beta",
      spec: {
        enabled: true,
        base_branch: "release/v1",
        branch: "feat/custom-iso",
        worktree_path: customPath,
      },
      workdirEnv: { home, platform: process.platform },
    });

    expect(wt.worktreePath).toBe(customPath);
    expect(wt.branch).toBe("feat/custom-iso");
    expect(wt.baseBranch).toBe("release/v1");
    expect(readFileSync(join(wt.worktreePath, "RELEASE.txt"), "utf8")).toBe("v1-marker\n");
    expect(existsSync(join(repo, "RELEASE.txt"))).toBe(false);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
  });

  test("rejects non-Git directory with git_worktree_not_a_repo", async () => {
    const plainDir = join(home, "not-a-repo");
    mkdirSync(plainDir, { recursive: true });
    let err: unknown;
    try {
      await prepareGitWorktree({
        sourceDir: plainDir,
        nodeName: "agent-a",
        spec: { enabled: true },
        workdirEnv: { home, platform: process.platform },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GitWorktreeError);
    expect((err as GitWorktreeError).code).toBe("git_worktree_not_a_repo");
  });

  test("rejects branch conflict (existing branch or checked out in another worktree)", async () => {
    git(repo, ["branch", "feat/already-exists"]);

    let errExisting: unknown;
    try {
      await prepareGitWorktree({
        sourceDir: repo,
        nodeName: "agent-a",
        spec: { enabled: true, branch: "feat/already-exists" },
        workdirEnv: { home, platform: process.platform },
      });
    } catch (e) {
      errExisting = e;
    }
    expect(errExisting).toBeInstanceOf(GitWorktreeError);
    expect((errExisting as GitWorktreeError).code).toBe("git_worktree_branch_exists");
    expect(existsSync(join(home, "sample-repo-wt-agent-a"))).toBe(false);

    // Branch checked out in main repo (`main`) is also rejected cleanly.
    let errCheckedOut: unknown;
    try {
      await prepareGitWorktree({
        sourceDir: repo,
        nodeName: "agent-b",
        spec: { enabled: true, branch: "main" },
        workdirEnv: { home, platform: process.platform },
      });
    } catch (e) {
      errCheckedOut = e;
    }
    expect(errCheckedOut).toBeInstanceOf(GitWorktreeError);
    expect((errCheckedOut as GitWorktreeError).code).toBe("git_worktree_branch_exists");
  });

  test("rejects worktree_path inside source repo or already existing", async () => {
    // Inside source repo -> refused, source repo stays clean.
    let errInside: unknown;
    try {
      await prepareGitWorktree({
        sourceDir: repo,
        nodeName: "agent-a",
        spec: { enabled: true, worktree_path: join(repo, "nested-wt") },
        workdirEnv: { home, platform: process.platform },
      });
    } catch (e) {
      errInside = e;
    }
    expect(errInside).toBeInstanceOf(GitWorktreeError);
    expect((errInside as GitWorktreeError).code).toBe("git_worktree_path_inside_repo");
    expect(git(repo, ["status", "--porcelain"])).toBe("");

    // Existing path -> refused, existing file untouched.
    const existing = join(home, "occupied-dir");
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, "keep.txt"), "user-data\n", "utf8");
    let errExists: unknown;
    try {
      await prepareGitWorktree({
        sourceDir: repo,
        nodeName: "agent-b",
        spec: { enabled: true, worktree_path: existing },
        workdirEnv: { home, platform: process.platform },
      });
    } catch (e) {
      errExists = e;
    }
    expect(errExists).toBeInstanceOf(GitWorktreeError);
    expect((errExists as GitWorktreeError).code).toBe("git_worktree_path_exists");
    expect(readFileSync(join(existing, "keep.txt"), "utf8")).toBe("user-data\n");
  });

  test("rejects missing base_branch with git_worktree_base_not_found", async () => {
    let err: unknown;
    try {
      await prepareGitWorktree({
        sourceDir: repo,
        nodeName: "agent-a",
        spec: { enabled: true, base_branch: "no-such-branch" },
        workdirEnv: { home, platform: process.platform },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GitWorktreeError);
    expect((err as GitWorktreeError).code).toBe("git_worktree_base_not_found");
  });

  test("rollbackGitWorktree removes both worktree and newly created branch with zero residue", async () => {
    const wt = await prepareGitWorktree({
      sourceDir: repo,
      nodeName: "agent-rb",
      spec: { enabled: true, branch: "feat/rollback-me" },
      workdirEnv: { home, platform: process.platform },
    });
    expect(existsSync(wt.worktreePath)).toBe(true);

    const rb = await rollbackGitWorktree(wt);
    expect(rb.ok).toBe(true);
    expect(rb.worktreeRemoved).toBe(true);
    expect(rb.branchDeleted).toBe(true);
    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(git(repo, ["branch", "--list", "feat/rollback-me"]).trim()).toBe("");
    expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain(wt.worktreePath);

    // Retry with exact same branch & path succeeds cleanly.
    const wt2 = await prepareGitWorktree({
      sourceDir: repo,
      nodeName: "agent-rb",
      spec: { enabled: true, branch: "feat/rollback-me" },
      workdirEnv: { home, platform: process.platform },
    });
    expect(existsSync(wt2.worktreePath)).toBe(true);
  });

  test("inspectGitWorktreeCleanliness ignores daemon .anet/ only and detects modified/untracked user files", async () => {
    const wt = await prepareGitWorktree({
      sourceDir: repo,
      nodeName: "agent-clean",
      spec: { enabled: true },
      workdirEnv: { home, platform: process.platform },
    });

    // Adding daemon-owned `.anet/nodes/.../config.json` still counts as clean.
    mkdirSync(join(wt.worktreePath, ".anet", "nodes", "agent-clean"), { recursive: true });
    writeFileSync(join(wt.worktreePath, ".anet", "nodes", "agent-clean", "config.json"), "{}", "utf8");
    const cleanRes = await inspectGitWorktreeCleanliness(repo, wt.worktreePath);
    expect(cleanRes.registered).toBe(true);
    expect(cleanRes.clean).toBe(true);
    expect(cleanRes.dirtyEntries).toEqual([]);

    // Adding an untracked user file marks it dirty -> removeGitWorktreeSafely refuses!
    writeFileSync(join(wt.worktreePath, "wip.txt"), "unsaved work\n", "utf8");
    const dirtyUntracked = await inspectGitWorktreeCleanliness(repo, wt.worktreePath);
    expect(dirtyUntracked.clean).toBe(false);
    expect(dirtyUntracked.dirtyEntries.length).toBeGreaterThan(0);

    let errDirty: unknown;
    try {
      await removeGitWorktreeSafely(repo, wt.worktreePath);
    } catch (e) {
      errDirty = e;
    }
    expect(errDirty).toBeInstanceOf(GitWorktreeError);
    expect((errDirty as GitWorktreeError).code).toBe("git_worktree_dirty");
    expect(readFileSync(join(wt.worktreePath, "wip.txt"), "utf8")).toBe("unsaved work\n");

    // Removing the untracked user file + vacating `.anet/nodes` allows safe removal without --force.
    rmSync(join(wt.worktreePath, "wip.txt"));
    rmSync(join(wt.worktreePath, ".anet", "nodes", "agent-clean"), { recursive: true, force: true });
    await removeGitWorktreeSafely(repo, wt.worktreePath);
    expect(existsSync(wt.worktreePath)).toBe(false);
    expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain(wt.worktreePath);
  });
});

describe("End-to-end handleCreateNodeDoorbell + handleStopDoorbell with real git worktree", () => {
  let root = "";
  let home = "";
  let daemonWorkDir = "";
  let repo = "";
  let anetBin = "";
  const savedEnv: Record<string, string | undefined> = {};
  const spawnedChildren: Array<ReturnType<typeof spawn>> = [];

  beforeEach(() => {
    _resetChildrenMapForTest();
    _resetAnetBinAbsForTest();
    root = makeTempRoot();
    home = join(root, "home");
    daemonWorkDir = join(home, "daemon-cwd");
    repo = join(home, "my-project");
    mkdirSync(daemonWorkDir, { recursive: true });
    initGitRepo(repo);
    anetBin = setupPinnedAnetFixture(root);

    for (const k of ["HOME", "ANET_BIN_ABS", "ANET_DAEMON_ALLOW_ENV_BIN", "ANET_DAEMON_PATH_CONF"]) {
      savedEnv[k] = process.env[k];
    }
    process.env.HOME = home;
    process.env.ANET_BIN_ABS = anetBin;
    process.env.ANET_DAEMON_ALLOW_ENV_BIN = "1";
    process.env.ANET_DAEMON_PATH_CONF = join(root, "nonexistent-path.conf");
  });

  afterEach(() => {
    for (const ch of spawnedChildren.splice(0)) {
      try { ch.kill("SIGKILL"); } catch { /* ok */ }
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetChildrenMapForTest();
    _resetAnetBinAbsForTest();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function spawnLongLivedSleeper() {
    const ch = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
      stdio: "ignore",
      detached: true,
    });
    spawnedChildren.push(ch);
    return ch;
  }

  test("create_node with git_worktree creates isolated worktree, writes metadata, keeps source & worktree clean", async () => {
    const acks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    let spawnCwd = "";

    await handleCreateNodeDoorbell(
      { request_id: "cr_wt_e2e_ok" },
      {
        workDir: daemonWorkDir,
        hubUrl: "http://127.0.0.1:19999",
        log: () => {},
        warn: () => {},
        serializeEnvLocal: () => "",
        capabilityCheckMs: 50,
        spawnChild: (_bin, _args, opts) => {
          spawnCwd = opts.cwd;
          return spawnLongLivedSleeper();
        },
        callCommHub: async (tool, args) => {
          if (tool === "get_create_request") {
            return {
              ok: true,
              request_id: "cr_wt_e2e_ok",
              child_token: "ntok_test_placeholder_001",
              node_spec: {
                name: "wt-worker",
                runtime: "claude-agent-sdk",
                workdir: repo,
                git_worktree: { enabled: true, branch: "feat/wt-e2e-ok" },
              },
            };
          }
          acks.push({ tool, args });
          return { ok: true };
        },
      },
    );

    const expectedWt = join(home, "my-project-wt-wt-worker");
    expect(spawnCwd).toBe(expectedWt);
    expect(acks).toHaveLength(1);
    expect(acks[0].tool).toBe("ack_create_request");
    expect(acks[0].args.status).toBe("started");
    expect(acks[0].args.worktree_path).toBe(expectedWt);
    expect(acks[0].args.worktree_branch).toBe("feat/wt-e2e-ok");
    expect(acks[0].args.worktree_source_repo).toBe(repo);

    // Source repo is completely untouched and clean.
    expect(git(repo, ["status", "--porcelain"])).toBe("");

    // Child config persists worktree metadata.
    const cfgPath = join(expectedWt, ".anet", "nodes", "wt-worker", "config.json");
    const meta = readWorktreeMetadataFromConfig(cfgPath);
    expect(meta).toEqual({
      worktree_source_repo: repo,
      worktree_branch: "feat/wt-e2e-ok",
      worktree_base_branch: "HEAD",
    });

    // Worktree cleanliness check passes (no `.agents/` or `.claude/` pollution in worktree root!).
    expect(existsSync(join(expectedWt, ".agents"))).toBe(false);
    expect(existsSync(join(expectedWt, ".claude"))).toBe(false);
    const clean = await inspectGitWorktreeCleanliness(repo, expectedWt);
    expect(clean.registered).toBe(true);
    expect(clean.clean).toBe(true);
    expect(childWorkDirFor(daemonWorkDir, "wt-worker")).toBe(expectedWt);
  });

  test("create_node mid-create failure (spawn error) automatically rolls back worktree & branch", async () => {
    const acks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const expectedWt = join(home, "my-project-wt-wt-fail");

    await handleCreateNodeDoorbell(
      { request_id: "cr_wt_e2e_fail" },
      {
        workDir: daemonWorkDir,
        hubUrl: "http://127.0.0.1:19999",
        log: () => {},
        warn: () => {},
        serializeEnvLocal: () => "",
        capabilityCheckMs: 50,
        spawnChild: () => {
          throw new Error("simulated spawn failure");
        },
        callCommHub: async (tool, args) => {
          if (tool === "get_create_request") {
            return {
              ok: true,
              request_id: "cr_wt_e2e_fail",
              child_token: "ntok_test_placeholder_002",
              node_spec: {
                name: "wt-fail",
                runtime: "claude-agent-sdk",
                workdir: repo,
                git_worktree: { enabled: true, branch: "feat/wt-fail-rb" },
              },
            };
          }
          acks.push({ tool, args });
          return { ok: true };
        },
      },
    );

    expect(acks).toHaveLength(1);
    expect(acks[0].args.status).toBe("failed");
    expect(String(acks[0].args.error)).toContain("fork_start");

    // Zero residue: worktree directory, git registration, branch, and workdir registry all rolled back!
    expect(existsSync(expectedWt)).toBe(false);
    expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain(expectedWt);
    expect(git(repo, ["branch", "--list", "feat/wt-fail-rb"]).trim()).toBe("");
    expect(childWorkDirFor(daemonWorkDir, "wt-fail")).toBe(daemonWorkDir);
  });

  test("create_node capability-check death automatically rolls back worktree & branch", async () => {
    const acks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const expectedWt = join(home, "my-project-wt-wt-die");

    await handleCreateNodeDoorbell(
      { request_id: "cr_wt_e2e_die" },
      {
        workDir: daemonWorkDir,
        hubUrl: "http://127.0.0.1:19999",
        log: () => {},
        warn: () => {},
        serializeEnvLocal: () => "",
        capabilityCheckMs: 250,
        spawnChild: () => {
          // Survives immediate kill-0, then exits before +250ms capability check.
          const ch = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(1), 60)"], {
            stdio: "ignore",
            detached: true,
          });
          spawnedChildren.push(ch);
          return ch;
        },
        callCommHub: async (tool, args) => {
          if (tool === "get_create_request") {
            return {
              ok: true,
              request_id: "cr_wt_e2e_die",
              child_token: "ntok_test_placeholder_003",
              node_spec: {
                name: "wt-die",
                runtime: "claude-agent-sdk",
                workdir: repo,
                git_worktree: { enabled: true, branch: "feat/wt-die-rb" },
              },
            };
          }
          acks.push({ tool, args });
          return { ok: true };
        },
      },
    );

    expect(acks).toHaveLength(1);
    expect(acks[0].args.status).toBe("runtime_capability_check_failed");
    expect(existsSync(expectedWt)).toBe(false);
    expect(git(repo, ["branch", "--list", "feat/wt-die-rb"]).trim()).toBe("");
    expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain(expectedWt);
  });

  test("delete_node default preserves worktree; remove_worktree=true refuses dirty and removes clean", async () => {
    // 1. Create a worktree node first.
    const createAcks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    await handleCreateNodeDoorbell(
      { request_id: "cr_wt_del_1" },
      {
        workDir: daemonWorkDir,
        hubUrl: "http://127.0.0.1:19999",
        log: () => {},
        warn: () => {},
        serializeEnvLocal: () => "",
        capabilityCheckMs: 50,
        spawnChild: () => spawnLongLivedSleeper(),
        callCommHub: async (tool, args) => {
          if (tool === "get_create_request") {
            return {
              ok: true,
              request_id: "cr_wt_del_1",
              child_token: "ntok_test_placeholder_004",
              node_spec: {
                name: "wt-del-a",
                runtime: "claude-agent-sdk",
                workdir: repo,
                git_worktree: { enabled: true, branch: "feat/wt-del-a" },
              },
            };
          }
          createAcks.push({ tool, args });
          return { ok: true };
        },
      },
    );
    expect(createAcks[0].args.status).toBe("started");
    const wtA = join(home, "my-project-wt-wt-del-a");
    writeFileSync(join(wtA, "user-code.ts"), "export const keep = true;\n", "utf8");

    // 2. Default delete_node (remove_worktree omitted) -> deletes node config, PRESERVES worktree!
    const defaultDelAcks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    await handleStopDoorbell(
      { request_id: "sr_wt_del_default" },
      {
        workDir: daemonWorkDir,
        log: () => {},
        warn: () => {},
        listMatchingChildPids: async () => [],
        callCommHub: async (tool, args) => {
          if (tool === "get_stop_request") {
            return {
              ok: true,
              request_id: "sr_wt_del_default",
              child_node_id: "node_wt_del_1",
              child_alias: "wt-del-a",
              action: "delete",
              delete_config: true,
            };
          }
          defaultDelAcks.push({ tool, args });
          return { ok: true };
        },
      },
    );
    expect(defaultDelAcks).toHaveLength(1);
    expect(defaultDelAcks[0].args.status).toBe("stopped");
    expect(defaultDelAcks[0].args.worktree_removed).toBeUndefined();
    expect(existsSync(wtA)).toBe(true);
    expect(readFileSync(join(wtA, "user-code.ts"), "utf8")).toBe("export const keep = true;\n");

    // 3. Create a second worktree node to test `remove_worktree: true` (dirty refusal -> clean removal).
    await handleCreateNodeDoorbell(
      { request_id: "cr_wt_del_2" },
      {
        workDir: daemonWorkDir,
        hubUrl: "http://127.0.0.1:19999",
        log: () => {},
        warn: () => {},
        serializeEnvLocal: () => "",
        capabilityCheckMs: 50,
        spawnChild: () => spawnLongLivedSleeper(),
        callCommHub: async (tool, args) => {
          if (tool === "get_create_request") {
            return {
              ok: true,
              request_id: "cr_wt_del_2",
              child_token: "ntok_test_placeholder_005",
              node_spec: {
                name: "wt-del-b",
                runtime: "claude-agent-sdk",
                workdir: repo,
                git_worktree: { enabled: true, branch: "feat/wt-del-b" },
              },
            };
          }
          return { ok: true };
        },
      },
    );
    const wtB = join(home, "my-project-wt-wt-del-b");
    // Dirty tracked file edit!
    writeFileSync(join(wtB, "README.md"), "uncommitted user edit\n", "utf8");

    const dirtyDelAcks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    await handleStopDoorbell(
      { request_id: "sr_wt_del_dirty" },
      {
        workDir: daemonWorkDir,
        log: () => {},
        warn: () => {},
        listMatchingChildPids: async () => [],
        callCommHub: async (tool, args) => {
          if (tool === "get_stop_request") {
            return {
              ok: true,
              request_id: "sr_wt_del_dirty",
              child_node_id: "node_wt_del_2",
              child_alias: "wt-del-b",
              action: "delete",
              delete_config: true,
              remove_worktree: true,
            };
          }
          dirtyDelAcks.push({ tool, args });
          return { ok: true };
        },
      },
    );
    expect(dirtyDelAcks).toHaveLength(1);
    expect(dirtyDelAcks[0].args.status).toBe("stop_failed");
    expect(String(dirtyDelAcks[0].args.error)).toContain("git_worktree_dirty");
    // User code & worktree & config are 100% preserved!
    expect(readFileSync(join(wtB, "README.md"), "utf8")).toBe("uncommitted user edit\n");
    expect(existsSync(join(wtB, ".anet", "nodes", "wt-del-b", "config.json"))).toBe(true);

    // 4. Commit or revert the edit so wtB is clean, then retry delete_node with remove_worktree: true -> succeeds!
    git(wtB, ["checkout", "--", "README.md"]);
    const cleanDelAcks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    await handleStopDoorbell(
      { request_id: "sr_wt_del_clean" },
      {
        workDir: daemonWorkDir,
        log: () => {},
        warn: () => {},
        listMatchingChildPids: async () => [],
        callCommHub: async (tool, args) => {
          if (tool === "get_stop_request") {
            return {
              ok: true,
              request_id: "sr_wt_del_clean",
              child_node_id: "node_wt_del_2",
              child_alias: "wt-del-b",
              action: "delete",
              delete_config: true,
              remove_worktree: true,
            };
          }
          cleanDelAcks.push({ tool, args });
          return { ok: true };
        },
      },
    );
    expect(cleanDelAcks).toHaveLength(1);
    expect(cleanDelAcks[0].args.status).toBe("stopped");
    expect(cleanDelAcks[0].args.worktree_removed).toBe(true);
    expect(String(cleanDelAcks[0].args.backup_path)).toContain(join(daemonWorkDir, ".anet", "deleted"));
    expect(existsSync(wtB)).toBe(false);
    expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain(wtB);
  });

  test("delete_node without childrenMap entry (post-restart / stop-then-delete) also honors remove_worktree safely", async () => {
    await handleCreateNodeDoorbell(
      { request_id: "cr_wt_nomap" },
      {
        workDir: daemonWorkDir,
        hubUrl: "http://127.0.0.1:19999",
        log: () => {},
        warn: () => {},
        serializeEnvLocal: () => "",
        capabilityCheckMs: 50,
        spawnChild: () => spawnLongLivedSleeper(),
        callCommHub: async (tool) => {
          if (tool === "get_create_request") {
            return {
              ok: true,
              request_id: "cr_wt_nomap",
              child_token: "ntok_test_placeholder_006",
              node_spec: {
                name: "wt-nomap",
                runtime: "claude-agent-sdk",
                workdir: repo,
                git_worktree: { enabled: true, branch: "feat/wt-nomap" },
              },
            };
          }
          return { ok: true };
        },
      },
    );
    const wt = join(home, "my-project-wt-wt-nomap");
    expect(existsSync(wt)).toBe(true);

    // Simulate daemon restart (empty in-memory childrenMap).
    _resetChildrenMapForTest();

    // Untracked user file -> refused cleanly on no-map-entry branch too.
    writeFileSync(join(wt, "untracked-note.md"), "do not delete\n", "utf8");
    const dirtyAcks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    await handleStopDoorbell(
      { request_id: "sr_nomap_dirty" },
      {
        workDir: daemonWorkDir,
        log: () => {},
        warn: () => {},
        listMatchingChildPids: async () => [],
        callCommHub: async (tool, args) => {
          if (tool === "get_stop_request") {
            return {
              ok: true,
              request_id: "sr_nomap_dirty",
              child_node_id: "node_wt_nomap",
              child_alias: "wt-nomap",
              action: "delete",
              delete_config: true,
              remove_worktree: true,
            };
          }
          dirtyAcks.push({ tool, args });
          return { ok: true };
        },
      },
    );
    expect(dirtyAcks[0].args.status).toBe("stop_failed");
    expect(String(dirtyAcks[0].args.error)).toContain("git_worktree_dirty");
    expect(readFileSync(join(wt, "untracked-note.md"), "utf8")).toBe("do not delete\n");

    // Clean up untracked file -> delete with remove_worktree: true succeeds!
    rmSync(join(wt, "untracked-note.md"));
    const cleanAcks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    await handleStopDoorbell(
      { request_id: "sr_nomap_clean" },
      {
        workDir: daemonWorkDir,
        log: () => {},
        warn: () => {},
        listMatchingChildPids: async () => [],
        callCommHub: async (tool, args) => {
          if (tool === "get_stop_request") {
            return {
              ok: true,
              request_id: "sr_nomap_clean",
              child_node_id: "node_wt_nomap",
              child_alias: "wt-nomap",
              action: "delete",
              delete_config: true,
              remove_worktree: true,
            };
          }
          cleanAcks.push({ tool, args });
          return { ok: true };
        },
      },
    );
    expect(cleanAcks[0].args.status).toBe("stopped");
    expect(cleanAcks[0].args.worktree_removed).toBe(true);
    expect(existsSync(wt)).toBe(false);
  });

  test("create_node without git_worktree preserves 100% legacy behavior (no worktree metadata)", async () => {
    const legacyDir = join(home, "legacy-workdir");
    const acks: Array<{ tool: string; args: Record<string, unknown> }> = [];
    let spawnCwd = "";

    await handleCreateNodeDoorbell(
      { request_id: "cr_legacy_ok" },
      {
        workDir: daemonWorkDir,
        hubUrl: "http://127.0.0.1:19999",
        log: () => {},
        warn: () => {},
        serializeEnvLocal: () => "",
        capabilityCheckMs: 50,
        spawnChild: (_bin, _args, opts) => {
          spawnCwd = opts.cwd;
          return spawnLongLivedSleeper();
        },
        callCommHub: async (tool, args) => {
          if (tool === "get_create_request") {
            return {
              ok: true,
              request_id: "cr_legacy_ok",
              child_token: "ntok_test_placeholder_007",
              node_spec: {
                name: "legacy-bot",
                runtime: "claude-agent-sdk",
                workdir: legacyDir,
              },
            };
          }
          acks.push({ tool, args });
          return { ok: true };
        },
      },
    );

    expect(spawnCwd).toBe(legacyDir);
    expect(acks[0].args.status).toBe("started");
    expect(acks[0].args.worktree_path).toBeUndefined();
    const cfg = JSON.parse(readFileSync(join(legacyDir, ".anet", "nodes", "legacy-bot", "config.json"), "utf8"));
    expect(cfg.worktree_source_repo).toBeUndefined();
    expect(cfg.worktree_branch).toBeUndefined();
  });
});
