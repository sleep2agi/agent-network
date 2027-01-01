// #6136 — Daemon-side Git Worktree isolation for `create_node` / `delete_node`.
//
// Security & safety invariants:
//   1. Every `git` invocation uses `execFile("git", argv, ...)` with an argv array —
//      NEVER a shell string (`exec` / `sh -c`).
//   2. Inputs (`branch`, `base_branch`, `worktree_path`) are validated structurally
//      before touching disk or invoking `git`:
//      - reject control characters, whitespace, shell metacharacters, leading `-`
//        (prevents git option injection), and `..` traversal segments;
//      - verify `branch` with `git check-ref-format --branch`;
//      - verify `worktree_path` with `child-workdir.ts` (`expandWorkdir`,
//        `assertWorkdirAllowed`, `assertWorkdirAscii`) AND closest-ancestor realpath;
//      - forbid creating a worktree inside the source repo (never pollutes source
//        repo `git status`) or overwriting an existing path/branch.
//   3. Mid-create rollback (`rollbackGitWorktree`) removes only the worktree and
//      branch just created by the failed `create_node` attempt, leaving zero residue.
//   4. `delete_node` NEVER removes a worktree by default. Only when the caller
//      explicitly passes `remove_worktree: true` AND `git status --porcelain` proves
//      there are no uncommitted/untracked user changes (ignoring only daemon-owned
//      `.anet/`) does `removeGitWorktreeSafely` run `git worktree remove` (NEVER
//      `--force`). Dirty worktrees are refused with `git_worktree_dirty`.

import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import {
  assertWorkdirAllowed,
  assertWorkdirAscii,
  expandWorkdir,
  WorkdirError,
  type WorkdirEnv,
} from "./child-workdir.js";
import { nodeDirNameFor } from "../shared/node-name.js";

const execFileP = promisify(execFile);

export const GIT_WORKTREE_TIMEOUT_MS = 30_000;
const MAX_REF_LEN = 200;
// Reject control chars, whitespace, and shell/git-revision metacharacters.
const UNSAFE_REF_CHAR_RE = /[\u0000-\u001f\u007f\s`$;|&<>\\'"?*~^:[\]]/;
// Reject explicit `..` path traversal segments before `path.resolve` collapses them.
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

export type GitWorktreeErrorCode =
  | "git_worktree_invalid"
  | "git_worktree_git_unavailable"
  | "git_worktree_not_a_repo"
  | "git_worktree_invalid_branch"
  | "git_worktree_branch_exists"
  | "git_worktree_invalid_base"
  | "git_worktree_base_not_found"
  | "git_worktree_invalid_path"
  | "git_worktree_path_exists"
  | "git_worktree_path_inside_repo"
  | "git_worktree_add_failed"
  | "git_worktree_not_registered"
  | "git_worktree_in_use"
  | "git_worktree_dirty"
  | "git_worktree_remove_failed";

export class GitWorktreeError extends Error {
  constructor(public readonly code: GitWorktreeErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "GitWorktreeError";
  }
}

export interface GitWorktreeSpec {
  enabled: boolean;
  base_branch?: string | null;
  branch?: string | null;
  worktree_path?: string | null;
}

export interface NormalizedGitWorktreeSpec {
  enabled: true;
  base_branch?: string;
  branch?: string;
  worktree_path?: string;
}

export interface PreparedGitWorktree {
  sourceRepo: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
}

export interface WorktreeMetadata {
  worktree_source_repo: string;
  worktree_branch: string;
  worktree_base_branch?: string;
}

export interface WorktreeCleanlinessResult {
  registered: boolean;
  clean: boolean;
  dirtyEntries: string[];
  reason?: string;
}

export interface GitWorktreeRollbackResult {
  ok: boolean;
  worktreeRemoved: boolean;
  branchDeleted: boolean;
  errors: string[];
}

interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | string | null;
  enoent: boolean;
}

function pathApi(platform: NodeJS.Platform) {
  return platform === "win32" ? win32 : posix;
}

function isSameOrSubpath(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const p = pathApi(platform);
  const norm = (x: string) => (platform === "win32" ? x.toLowerCase() : x);
  const rel = p.relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !p.isAbsolute(rel));
}

function realpathIfExists(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

// Git can enumerate a sibling worktree before its commondir has been written.
// Queue metadata transactions only. Each gate resolves even if its owner throws.
const worktreeTails = new Map<string, Promise<void>>();

export async function withRepoWorktreeLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = realpathIfExists(repoRoot) ?? resolve(repoRoot);
  const previous = worktreeTails.get(key);
  let release!: () => void;
  const gate = new Promise<void>(resolveGate => { release = resolveGate; });
  worktreeTails.set(key, gate);
  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (worktreeTails.get(key) === gate) worktreeTails.delete(key);
  }
}

function existsOrSymlink(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

async function runGit(args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<GitRunResult> {
  try {
    const { stdout, stderr } = await execFileP("git", args, {
      cwd: opts.cwd,
      env: gitEnv(),
      timeout: opts.timeoutMs ?? GIT_WORKTREE_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
      windowsHide: true,
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "", code: 0, enoent: false };
  } catch (e: any) {
    const enoent = e?.code === "ENOENT";
    return {
      ok: false,
      stdout: typeof e?.stdout === "string" ? e.stdout : "",
      stderr: typeof e?.stderr === "string" ? e.stderr : (e?.message || String(e)),
      code: e?.code ?? null,
      enoent,
    };
  }
}

function summarizeGitErr(res: GitRunResult): string {
  const msg = (res.stderr || res.stdout || "").trim().replace(/\s+/g, " ");
  return msg.slice(0, 300) || `exit=${String(res.code ?? "unknown")}`;
}

/**
 * Parse and validate `node_spec.git_worktree`.
 * Returns `null` when absent or `enabled === false` (100% backward-compatible).
 * Throws `GitWorktreeError` when malformed or containing unsafe characters.
 */
export function parseGitWorktreeSpec(raw: unknown): NormalizedGitWorktreeSpec | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new GitWorktreeError("git_worktree_invalid", "git_worktree must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled !== "boolean") {
    throw new GitWorktreeError("git_worktree_invalid", "git_worktree.enabled must be a boolean");
  }
  if (!obj.enabled) return null;

  const allowedKeys = new Set(["enabled", "base_branch", "branch", "worktree_path"]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new GitWorktreeError("git_worktree_invalid", `unknown field '${key}'`);
    }
  }

  const readOptStr = (field: "base_branch" | "branch" | "worktree_path"): string | undefined => {
    const v = obj[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") {
      throw new GitWorktreeError("git_worktree_invalid", `git_worktree.${field} must be a string`);
    }
    const trimmed = v.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  const base_branch = readOptStr("base_branch");
  const branch = readOptStr("branch");
  const worktree_path = readOptStr("worktree_path");

  if (branch !== undefined) validateBranchNameSyntax(branch);
  if (base_branch !== undefined) validateBaseRefSyntax(base_branch);
  if (worktree_path !== undefined) validateRawWorktreePathSyntax(worktree_path);

  return {
    enabled: true,
    ...(base_branch ? { base_branch } : {}),
    ...(branch ? { branch } : {}),
    ...(worktree_path ? { worktree_path } : {}),
  };
}

export function validateBranchNameSyntax(branch: string): void {
  if (branch.length === 0 || branch.length > MAX_REF_LEN) {
    throw new GitWorktreeError("git_worktree_invalid_branch", "branch length must be 1..200");
  }
  if (branch.startsWith("-")) {
    throw new GitWorktreeError("git_worktree_invalid_branch", "branch name must not start with '-'");
  }
  if (UNSAFE_REF_CHAR_RE.test(branch)) {
    throw new GitWorktreeError("git_worktree_invalid_branch", "branch name contains forbidden characters");
  }
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) {
    throw new GitWorktreeError("git_worktree_invalid_branch", "branch name has invalid slash placement");
  }
  if (branch.includes("..") || branch.includes("@{") || branch.endsWith(".lock") || branch.endsWith(".")) {
    throw new GitWorktreeError("git_worktree_invalid_branch", "branch name violates git ref rules");
  }
  if (branch === "@" || branch === "HEAD") {
    throw new GitWorktreeError("git_worktree_invalid_branch", `reserved ref name '${branch}'`);
  }
  for (const seg of branch.split("/")) {
    if (!seg || seg.startsWith(".") || seg.endsWith(".lock")) {
      throw new GitWorktreeError("git_worktree_invalid_branch", "branch name contains invalid segment");
    }
  }
}

export function validateBaseRefSyntax(baseRef: string): void {
  if (baseRef.length === 0 || baseRef.length > MAX_REF_LEN) {
    throw new GitWorktreeError("git_worktree_invalid_base", "base_branch length must be 1..200");
  }
  if (baseRef.startsWith("-")) {
    throw new GitWorktreeError("git_worktree_invalid_base", "base_branch must not start with '-'");
  }
  if (UNSAFE_REF_CHAR_RE.test(baseRef)) {
    throw new GitWorktreeError("git_worktree_invalid_base", "base_branch contains forbidden characters");
  }
  if (baseRef.includes("..") || baseRef.includes("@{")) {
    throw new GitWorktreeError("git_worktree_invalid_base", "base_branch must be a single ref, not a range or reflog");
  }
}

export function validateRawWorktreePathSyntax(rawPath: string): void {
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new GitWorktreeError("git_worktree_invalid_path", "worktree_path contains control characters");
  }
  if (TRAVERSAL_SEGMENT_RE.test(rawPath)) {
    throw new GitWorktreeError("git_worktree_invalid_path", "worktree_path must not contain '..' traversal segments");
  }
}

/** Derive a deterministic ASCII branch name from node alias when `branch` is omitted. */
export function defaultWorktreeBranchFor(nodeName: string): string {
  const dirSlug = nodeDirNameFor(nodeName)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  const slug = dirSlug || "node";
  return `anet/${slug}`;
}

/** Derive a safe ASCII directory leaf for the default sibling worktree path. */
function defaultWorktreeLeaf(nodeName: string, branch: string): string {
  const fromNode = nodeDirNameFor(nodeName)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (fromNode) return fromNode;
  const fromBranch = branch
    .replace(/^anet\//, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return fromBranch || "worktree";
}

interface ParsedWorktreeEntry {
  path: string;
  branchRef?: string;
}

function parseWorktreeListPorcelain(stdout: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  let current: ParsedWorktreeEntry | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine === "") {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (rawLine.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: rawLine.slice("worktree ".length) };
    } else if (current && rawLine.startsWith("branch ")) {
      current.branchRef = rawLine.slice("branch ".length);
    }
  }
  if (current) entries.push(current);
  return entries;
}

/**
 * Resolve the closest existing ancestor of `absPath` via `realpathSync` and
 * re-append the non-existent tail so symlinks in parent directories cannot escape
 * `assertWorkdirAllowed` / `assertWorkdirAscii` or sneak inside `sourceRepo`.
 */
function resolveTargetWithRealAncestor(absPath: string, platform: NodeJS.Platform): string {
  const p = pathApi(platform);
  let cur = p.resolve(absPath);
  const tail: string[] = [];
  while (true) {
    const real = realpathIfExists(cur);
    if (real !== null) {
      return tail.length > 0 ? p.join(real, ...tail.reverse()) : real;
    }
    const parent = p.dirname(cur);
    if (parent === cur) return p.resolve(absPath);
    tail.push(p.basename(cur));
    cur = parent;
  }
}

export interface PrepareGitWorktreeOptions {
  /** Source project directory (must be inside a valid Git repository). */
  sourceDir: string;
  /** Node alias (used to derive default branch and sibling worktree leaf). */
  nodeName: string;
  /** Parsed `git_worktree` spec (`enabled: true`). */
  spec: NormalizedGitWorktreeSpec;
  /** Environment for `child-workdir.ts` path checks (`home`, `platform`). */
  workdirEnv: WorkdirEnv;
}

/**
 * Validate source Git repository, branch, base ref, and target path, then create
 * an isolated Git worktree via `git worktree add -b <branch> -- <path> <base>`.
 */
export async function prepareGitWorktree(opts: PrepareGitWorktreeOptions): Promise<PreparedGitWorktree> {
  // 1. Validate source directory exists and is a real Git repo.
  let sourceStat;
  try {
    sourceStat = statSync(opts.sourceDir);
  } catch {
    throw new GitWorktreeError("git_worktree_not_a_repo", `source directory does not exist: ${opts.sourceDir}`);
  }
  if (!sourceStat.isDirectory()) {
    throw new GitWorktreeError("git_worktree_not_a_repo", `source path is not a directory: ${opts.sourceDir}`);
  }

  const topRes = await runGit(["-C", opts.sourceDir, "rev-parse", "--show-toplevel"]);
  if (!topRes.ok) {
    if (topRes.enoent) {
      throw new GitWorktreeError("git_worktree_git_unavailable", "git executable not found on PATH");
    }
    throw new GitWorktreeError("git_worktree_not_a_repo", `not a git repository: ${opts.sourceDir}`);
  }
  const rawTop = topRes.stdout.trim();
  if (!rawTop) {
    throw new GitWorktreeError("git_worktree_not_a_repo", `git rev-parse returned empty toplevel for ${opts.sourceDir}`);
  }
  const sourceRepo = realpathIfExists(rawTop) ?? resolve(rawTop);

  // 2. Validate branch name (explicit or derived) with both syntax and git check-ref-format.
  const branch = opts.spec.branch ?? defaultWorktreeBranchFor(opts.nodeName);
  validateBranchNameSyntax(branch);
  const checkRef = await runGit(["-C", sourceRepo, "check-ref-format", "--branch", branch]);
  if (!checkRef.ok) {
    throw new GitWorktreeError("git_worktree_invalid_branch", `git rejected branch name '${branch}': ${summarizeGitErr(checkRef)}`);
  }

  // 3. Validate base ref (explicit or HEAD) resolves to a real commit.
  const baseBranch = opts.spec.base_branch ?? "HEAD";
  if (opts.spec.base_branch) validateBaseRefSyntax(baseBranch);
  const baseRes = await runGit(["-C", sourceRepo, "rev-parse", "--verify", "--quiet", `${baseBranch}^{commit}`]);
  if (!baseRes.ok || !baseRes.stdout.trim()) {
    throw new GitWorktreeError("git_worktree_base_not_found", `base ref '${baseBranch}' does not resolve to a commit in ${sourceRepo}`);
  }
  const baseCommit = baseRes.stdout.trim();

  return withRepoWorktreeLock(sourceRepo, () =>
    addWorktreeLocked(opts, sourceRepo, branch, baseBranch, baseCommit));
}

async function addWorktreeLocked(
  opts: PrepareGitWorktreeOptions, sourceRepo: string, branch: string, baseBranch: string, baseCommit: string,
): Promise<PreparedGitWorktree> {
  const platform = opts.workdirEnv.platform ?? process.platform;
  const p = pathApi(platform);

  // 4. Reject if branch already exists locally or is checked out in any worktree.
  const branchExists = await runGit(["-C", sourceRepo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (branchExists.ok) {
    throw new GitWorktreeError("git_worktree_branch_exists", `branch '${branch}' already exists in ${sourceRepo}`);
  }
  const listRes = await runGit(["-C", sourceRepo, "worktree", "list", "--porcelain"]);
  const existingWorktrees = listRes.ok ? parseWorktreeListPorcelain(listRes.stdout) : [];
  for (const wt of existingWorktrees) {
    if (wt.branchRef === `refs/heads/${branch}`) {
      throw new GitWorktreeError("git_worktree_branch_exists", `branch '${branch}' is already checked out at ${wt.path}`);
    }
  }

  // 5. Resolve and validate target worktree path (default: sibling OUTSIDE sourceRepo).
  let targetPath: string;
  if (opts.spec.worktree_path !== undefined) {
    validateRawWorktreePathSyntax(opts.spec.worktree_path);
    try {
      targetPath = expandWorkdir(opts.spec.worktree_path, opts.workdirEnv);
    } catch (e: any) {
      const detail = e instanceof WorkdirError ? e.message : String(e?.message || e);
      throw new GitWorktreeError("git_worktree_invalid_path", detail);
    }
  } else {
    const repoBase = basename(sourceRepo).replace(/[^A-Za-z0-9._-]+/g, "-") || "repo";
    const leaf = defaultWorktreeLeaf(opts.nodeName, branch);
    targetPath = p.join(dirname(sourceRepo), `${repoBase}-wt-${leaf}`);
  }

  // Run child-workdir safety checks on both literal and ancestor-resolved paths.
  const resolvedTarget = resolveTargetWithRealAncestor(targetPath, platform);
  try {
    assertWorkdirAllowed(targetPath, opts.workdirEnv);
    assertWorkdirAscii(targetPath, opts.workdirEnv);
    assertWorkdirAllowed(resolvedTarget, opts.workdirEnv);
    assertWorkdirAscii(resolvedTarget, opts.workdirEnv);
  } catch (e: any) {
    const detail = e instanceof WorkdirError ? e.message : String(e?.message || e);
    throw new GitWorktreeError("git_worktree_invalid_path", detail);
  }

  // Never place the worktree inside the source repo (or wrap the source repo).
  if (isSameOrSubpath(resolvedTarget, sourceRepo, platform) || isSameOrSubpath(sourceRepo, resolvedTarget, platform)) {
    throw new GitWorktreeError(
      "git_worktree_path_inside_repo",
      `worktree path ${resolvedTarget} must be outside source repository ${sourceRepo}`,
    );
  }

  // Never overwrite an existing file, directory, symlink, or registered worktree path.
  if (existsOrSymlink(targetPath) || existsOrSymlink(resolvedTarget)) {
    throw new GitWorktreeError("git_worktree_path_exists", `worktree target path already exists: ${targetPath}`);
  }
  for (const wt of existingWorktrees) {
    const wtReal = realpathIfExists(wt.path) ?? resolve(wt.path);
    if (isSameOrSubpath(resolvedTarget, wtReal, platform) || isSameOrSubpath(wtReal, resolvedTarget, platform)) {
      throw new GitWorktreeError("git_worktree_path_exists", `worktree path overlaps existing worktree: ${wt.path}`);
    }
  }

  // Ensure parent directory exists before `git worktree add`.
  const parentDir = dirname(targetPath);
  try {
    mkdirSync(parentDir, { recursive: true, mode: 0o755 });
  } catch (e: any) {
    throw new GitWorktreeError("git_worktree_add_failed", `cannot create parent directory ${parentDir}: ${e?.message || e}`);
  }

  // 6. Create the worktree via argv array — strictly NO `--force`, NO shell.
  const addRes = await runGit([
    "-C", sourceRepo,
    "worktree", "add",
    "-b", branch,
    "--", targetPath, baseCommit,
  ]);
  if (!addRes.ok) {
    throw new GitWorktreeError("git_worktree_add_failed", summarizeGitErr(addRes));
  }

  const finalPath = realpathIfExists(targetPath) ?? targetPath;
  return {
    sourceRepo,
    worktreePath: finalPath,
    branch,
    baseBranch,
    baseCommit,
  };
}

/**
 * Roll back a worktree created during a failed `create_node` attempt.
 * Only called on the create failure path (the worktree was just created seconds
 * ago and has no user work). Never throws.
 */
export async function rollbackGitWorktree(wt: PreparedGitWorktree): Promise<GitWorktreeRollbackResult> {
  return withRepoWorktreeLock(wt.sourceRepo, () => rollbackLocked(wt));
}

async function rollbackLocked(wt: PreparedGitWorktree): Promise<GitWorktreeRollbackResult> {
  const errors: string[] = [];
  let worktreeRemoved = false;
  let branchDeleted = false;

  const rmRes = await runGit(["-C", wt.sourceRepo, "worktree", "remove", "--force", "--", wt.worktreePath]);
  if (rmRes.ok) {
    worktreeRemoved = true;
  } else {
    errors.push(`worktree_remove: ${summarizeGitErr(rmRes)}`);
    // Fallback if directory was partially removed or never registered cleanly.
    try {
      if (existsOrSymlink(wt.worktreePath)) {
        rmSync(wt.worktreePath, { recursive: true, force: true });
      }
      await runGit(["-C", wt.sourceRepo, "worktree", "prune"]);
      worktreeRemoved = !existsOrSymlink(wt.worktreePath);
    } catch (e: any) {
      errors.push(`fallback_rm: ${e?.message || e}`);
    }
  }

  const brRes = await runGit(["-C", wt.sourceRepo, "branch", "-D", "--", wt.branch]);
  if (brRes.ok) {
    branchDeleted = true;
  } else {
    // Check if the branch is already absent (e.g. partial failure before branch creation).
    const check = await runGit(["-C", wt.sourceRepo, "show-ref", "--verify", "--quiet", `refs/heads/${wt.branch}`]);
    if (!check.ok) {
      branchDeleted = true;
    } else {
      errors.push(`branch_delete: ${summarizeGitErr(brRes)}`);
    }
  }

  return {
    ok: worktreeRemoved && branchDeleted,
    worktreeRemoved,
    branchDeleted,
    errors,
  };
}

/** Read worktree metadata persisted in a child's `config.json`, if present. */
export function readWorktreeMetadataFromConfig(configPath: string): WorktreeMetadata | null {
  try {
    const st = lstatSync(configPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    const sourceRepo = typeof raw?.worktree_source_repo === "string" ? raw.worktree_source_repo.trim() : "";
    const branch = typeof raw?.worktree_branch === "string" ? raw.worktree_branch.trim() : "";
    if (!sourceRepo || !branch) return null;
    const baseBranch = typeof raw?.worktree_base_branch === "string" && raw.worktree_base_branch.trim()
      ? raw.worktree_base_branch.trim()
      : undefined;
    return {
      worktree_source_repo: sourceRepo,
      worktree_branch: branch,
      ...(baseBranch ? { worktree_base_branch: baseBranch } : {}),
    };
  } catch {
    return null;
  }
}

/** True if a `git status --porcelain=v1` line represents ONLY an untracked `.anet/...` entry. */
function isDaemonOwnedUntrackedAnetEntry(porcelainLine: string): boolean {
  if (!porcelainLine.startsWith("?? ")) return false;
  let rel = porcelainLine.slice(3);
  if (rel.startsWith("\"") && rel.endsWith("\"")) {
    rel = rel.slice(1, -1);
  }
  return rel === ".anet" || rel === ".anet/" || rel.startsWith(".anet/");
}

/**
 * Inspect whether `worktreePath` is a registered non-main worktree of `sourceRepo`
 * and whether it has any uncommitted or untracked user changes (ignoring only
 * daemon-owned untracked `.anet/` files).
 */
export async function inspectGitWorktreeCleanliness(
  sourceRepo: string,
  worktreePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<WorktreeCleanlinessResult> {
  return withRepoWorktreeLock(sourceRepo, () => inspectLocked(sourceRepo, worktreePath, platform));
}

async function inspectLocked(
  sourceRepo: string, worktreePath: string, platform: NodeJS.Platform,
): Promise<WorktreeCleanlinessResult> {
  const realSource = realpathIfExists(sourceRepo);
  const realWorktree = realpathIfExists(worktreePath);
  if (!realSource || !realWorktree) {
    return { registered: false, clean: false, dirtyEntries: [], reason: "source_or_worktree_missing" };
  }
  const samePath = (a: string, b: string) =>
    platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (samePath(realSource, realWorktree)) {
    return { registered: false, clean: false, dirtyEntries: [], reason: "refusing_main_worktree" };
  }

  const listRes = await runGit(["-C", realSource, "worktree", "list", "--porcelain"]);
  if (!listRes.ok) {
    return { registered: false, clean: false, dirtyEntries: [], reason: `worktree_list_failed: ${summarizeGitErr(listRes)}` };
  }
  const entries = parseWorktreeListPorcelain(listRes.stdout);
  const isRegistered = entries.some((entry) => {
    const entryReal = realpathIfExists(entry.path) ?? resolve(entry.path);
    return samePath(entryReal, realWorktree);
  });
  if (!isRegistered) {
    return { registered: false, clean: false, dirtyEntries: [], reason: "worktree_not_registered" };
  }

  // Use `--untracked-files=all` so untracked user files inside subdirectories are never hidden.
  const statusRes = await runGit(["-C", realWorktree, "status", "--porcelain=v1", "--untracked-files=all"]);
  if (!statusRes.ok) {
    return { registered: true, clean: false, dirtyEntries: [], reason: `git_status_failed: ${summarizeGitErr(statusRes)}` };
  }

  // IMPORTANT: do NOT trim the whole output — porcelain lines may start with a leading space (` M file`).
  const lines = statusRes.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  const dirtyEntries = lines.filter((line) => !isDaemonOwnedUntrackedAnetEntry(line));
  return {
    registered: true,
    clean: dirtyEntries.length === 0,
    dirtyEntries,
  };
}

/**
 * Safely remove a clean worktree during `delete_node` when `remove_worktree: true`.
 * Refuses dirty worktrees (`git_worktree_dirty`), unregistered paths, or worktrees
 * still holding another node under `.anet/nodes/`. NEVER passes `--force` to git.
 */
export async function removeGitWorktreeSafely(
  sourceRepo: string,
  worktreePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  return withRepoWorktreeLock(sourceRepo, () => removeLocked(sourceRepo, worktreePath, platform));
}

async function removeLocked(sourceRepo: string, worktreePath: string, platform: NodeJS.Platform): Promise<void> {
  const check = await inspectLocked(sourceRepo, worktreePath, platform);
  if (!check.registered) {
    throw new GitWorktreeError("git_worktree_not_registered", check.reason || `${worktreePath} is not a registered worktree of ${sourceRepo}`);
  }
  if (!check.clean) {
    const preview = check.dirtyEntries.slice(0, 5).join(", ");
    throw new GitWorktreeError(
      "git_worktree_dirty",
      `refusing to remove worktree with uncommitted/untracked changes (${check.dirtyEntries.length} item(s): ${preview || check.reason || "dirty"})`,
    );
  }

  // Guard: never drop `.anet` if another node config still resides in this worktree.
  const dotAnet = join(worktreePath, ".anet");
  const dotAnetNodes = join(dotAnet, "nodes");
  try {
    const remainingNodes = readdirSync(dotAnetNodes);
    if (remainingNodes.length > 0) {
      throw new GitWorktreeError(
        "git_worktree_in_use",
        `worktree still contains other node directory(ies): ${remainingNodes.join(", ")}`,
      );
    }
  } catch (e: any) {
    if (e instanceof GitWorktreeError) throw e;
    // ENOENT means `.anet/nodes` does not exist — safe to proceed.
  }

  // Remove the daemon-owned `.anet` metadata directory (already vacated) so git
  // sees a 100% clean working tree when running `git worktree remove` without `--force`.
  if (existsOrSymlink(dotAnet)) {
    try {
      const st = lstatSync(dotAnet);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        rmSync(dotAnet, { recursive: true, force: true });
      }
    } catch (e: any) {
      throw new GitWorktreeError("git_worktree_remove_failed", `failed to clean .anet metadata dir: ${e?.message || e}`);
    }
  }

  // Re-verify via git itself WITHOUT `--force` — second independent safety barrier.
  const realSource = realpathIfExists(sourceRepo) ?? sourceRepo;
  const realWorktree = realpathIfExists(worktreePath) ?? worktreePath;
  const rmRes = await runGit(["-C", realSource, "worktree", "remove", "--", realWorktree]);
  if (!rmRes.ok) {
    const summary = summarizeGitErr(rmRes);
    if (/modified or untracked|contains modified|contains untracked/i.test(summary)) {
      throw new GitWorktreeError("git_worktree_dirty", summary);
    }
    throw new GitWorktreeError("git_worktree_remove_failed", summary);
  }
}
