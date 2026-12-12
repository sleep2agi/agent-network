// #6139 (parent #6136 PR 2) — Hub-side Git Worktree defense-in-depth
// validation, metadata sanitization, and lifecycle error-code extraction.
//
// Pure module (zero DB access). Mirrors the syntax & safety invariants in
// `agent-node/src/runtime/git-worktree.ts` so malformed or injection-prone
// inputs fail fast at the Hub entry before minting tokens, writing DB rows,
// or pushing doorbells to a host supervisor daemon.

import { ValidationError } from "./create-node-validate.js";

export const MAX_WORKTREE_REF_LEN = 200;
export const MAX_WORKTREE_PATH_LEN = 1024;

// Control characters (including NUL, CR, LF, TAB, ESC, DEL).
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// Reject control chars, whitespace, and shell/git-revision metacharacters.
const UNSAFE_REF_CHAR_RE = /[\u0000-\u001f\u007f\s`$;|&<>\\'"?*~^:[\]]/;
// Reject control chars and shell metacharacters in filesystem paths while
// preserving Windows drive colons/backslashes and normal path punctuation.
const UNSAFE_PATH_CHAR_RE = /[\u0000-\u001f\u007f`$;|&<>'"?*]/;
// Reject explicit `..` path traversal segments before any path resolution.
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

const ALLOWED_SPEC_KEYS = new Set(["enabled", "base_branch", "branch", "worktree_path"]);

// Closed set of daemon worktree-cleanup error codes safe to surface on
// lifecycle read endpoints without leaking local host paths or file names.
const GIT_WORKTREE_LIFECYCLE_ERROR_RE =
  /^(git_worktree_(?:dirty|in_use|not_registered|remove_failed))(?::[\s\S]*)?$/;

export interface NormalizedGitWorktreeSpec {
  enabled: true;
  base_branch?: string;
  branch?: string;
  worktree_path?: string;
}

export interface WorktreeMetadataProjection {
  worktree_source_repo?: string;
  worktree_branch?: string;
  worktree_base_branch?: string;
}

export function hasWorktreePathTraversal(rawPath: string): boolean {
  return TRAVERSAL_SEGMENT_RE.test(rawPath);
}

export function validateGitWorktreeBranch(branch: string): void {
  if (branch.length === 0 || branch.length > MAX_WORKTREE_REF_LEN) {
    throw new ValidationError("git_worktree_invalid_branch", {
      field: "branch",
      reason: `branch length must be 1..${MAX_WORKTREE_REF_LEN}`,
    });
  }
  if (branch.startsWith("-")) {
    throw new ValidationError("git_worktree_invalid_branch", {
      field: "branch",
      reason: "branch name must not start with '-'",
    });
  }
  if (UNSAFE_REF_CHAR_RE.test(branch)) {
    throw new ValidationError("git_worktree_invalid_branch", {
      field: "branch",
      reason: "branch name contains forbidden characters",
    });
  }
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) {
    throw new ValidationError("git_worktree_invalid_branch", {
      field: "branch",
      reason: "branch name has invalid slash placement",
    });
  }
  if (branch.includes("..") || branch.includes("@{") || branch.endsWith(".lock") || branch.endsWith(".")) {
    throw new ValidationError("git_worktree_invalid_branch", {
      field: "branch",
      reason: "branch name violates git ref rules",
    });
  }
  if (branch === "@" || branch === "HEAD") {
    throw new ValidationError("git_worktree_invalid_branch", {
      field: "branch",
      reason: `reserved ref name '${branch}'`,
    });
  }
  for (const seg of branch.split("/")) {
    if (!seg || seg.startsWith(".") || seg.endsWith(".lock")) {
      throw new ValidationError("git_worktree_invalid_branch", {
        field: "branch",
        reason: "branch name contains invalid segment",
      });
    }
  }
}

export function validateGitWorktreeBaseRef(baseRef: string): void {
  if (baseRef.length === 0 || baseRef.length > MAX_WORKTREE_REF_LEN) {
    throw new ValidationError("git_worktree_invalid_base", {
      field: "base_branch",
      reason: `base_branch length must be 1..${MAX_WORKTREE_REF_LEN}`,
    });
  }
  if (baseRef.startsWith("-")) {
    throw new ValidationError("git_worktree_invalid_base", {
      field: "base_branch",
      reason: "base_branch must not start with '-'",
    });
  }
  if (UNSAFE_REF_CHAR_RE.test(baseRef)) {
    throw new ValidationError("git_worktree_invalid_base", {
      field: "base_branch",
      reason: "base_branch contains forbidden characters",
    });
  }
  if (baseRef.startsWith("/") || baseRef.endsWith("/") || baseRef.includes("//")) {
    throw new ValidationError("git_worktree_invalid_base", {
      field: "base_branch",
      reason: "base_branch has invalid slash placement",
    });
  }
  if (baseRef.includes("..") || baseRef.includes("@{")) {
    throw new ValidationError("git_worktree_invalid_base", {
      field: "base_branch",
      reason: "base_branch must be a single ref, not a range or reflog",
    });
  }
}

export function validateGitWorktreePath(
  rawPath: string,
  opts: { allowTilde?: boolean; field?: string } = {},
): void {
  const field = opts.field ?? "worktree_path";
  const allowTilde = opts.allowTilde ?? true;
  if (rawPath.length === 0 || rawPath.length > MAX_WORKTREE_PATH_LEN) {
    throw new ValidationError("git_worktree_invalid_path", {
      field,
      reason: `${field} length must be 1..${MAX_WORKTREE_PATH_LEN}`,
    });
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new ValidationError("git_worktree_invalid_path", {
      field,
      reason: `${field} contains control characters`,
    });
  }
  if (UNSAFE_PATH_CHAR_RE.test(rawPath)) {
    throw new ValidationError("git_worktree_invalid_path", {
      field,
      reason: `${field} contains forbidden metacharacters`,
    });
  }
  if (TRAVERSAL_SEGMENT_RE.test(rawPath)) {
    throw new ValidationError("git_worktree_invalid_path", {
      field,
      reason: `${field} must not contain '..' traversal segments`,
    });
  }
  const absShape =
    rawPath.startsWith("/")
    || /^[A-Za-z]:[\\/]/.test(rawPath)
    || (allowTilde && (rawPath.startsWith("~/") || rawPath.startsWith("~\\")));
  if (!absShape) {
    throw new ValidationError("git_worktree_invalid_path", {
      field,
      reason: allowTilde
        ? `${field} must be an absolute path (/…, ~/…, or C:\\…)`
        : `${field} must be an absolute path (/… or C:\\…)`,
    });
  }
}

/**
 * Parse and validate `node_spec.git_worktree`.
 * Returns `null` when absent or `enabled === false` (100% backward compatible).
 * Throws `ValidationError` (`git_worktree_*`) when malformed or unsafe.
 */
export function parseGitWorktreeSpec(raw: unknown): NormalizedGitWorktreeSpec | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("git_worktree_invalid", {
      field: "git_worktree",
      reason: "git_worktree must be an object",
    });
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled !== "boolean") {
    throw new ValidationError("git_worktree_invalid", {
      field: "enabled",
      reason: "git_worktree.enabled must be a boolean",
    });
  }
  if (!obj.enabled) return null;

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_SPEC_KEYS.has(key)) {
      throw new ValidationError("git_worktree_invalid", {
        field: key,
        reason: `unknown field '${key}'`,
      });
    }
  }

  const readOptStr = (
    field: "base_branch" | "branch" | "worktree_path",
    errCode: "git_worktree_invalid_base" | "git_worktree_invalid_branch" | "git_worktree_invalid_path",
  ): string | undefined => {
    const v = obj[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") {
      throw new ValidationError("git_worktree_invalid", {
        field,
        reason: `git_worktree.${field} must be a string`,
      });
    }
    // Check control chars (including NUL/LF/TAB) BEFORE trim so control-only strings are rejected.
    if (CONTROL_CHAR_RE.test(v)) {
      throw new ValidationError(errCode, {
        field,
        reason: `git_worktree.${field} contains control characters`,
      });
    }
    const trimmed = v.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  const base_branch = readOptStr("base_branch", "git_worktree_invalid_base");
  const branch = readOptStr("branch", "git_worktree_invalid_branch");
  const worktree_path = readOptStr("worktree_path", "git_worktree_invalid_path");

  if (branch !== undefined) validateGitWorktreeBranch(branch);
  if (base_branch !== undefined) validateGitWorktreeBaseRef(base_branch);
  if (worktree_path !== undefined) validateGitWorktreePath(worktree_path, { allowTilde: true });

  return {
    enabled: true,
    ...(base_branch ? { base_branch } : {}),
    ...(branch ? { branch } : {}),
    ...(worktree_path ? { worktree_path } : {}),
  };
}

function trySanitizeWorktreeSourceRepo(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (CONTROL_CHAR_RE.test(raw)) return undefined;
  const v = raw.trim();
  if (!v) return undefined;
  try {
    validateGitWorktreePath(v, { allowTilde: false, field: "worktree_source_repo" });
    return v;
  } catch {
    return undefined;
  }
}

function trySanitizeWorktreeBranch(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (CONTROL_CHAR_RE.test(raw)) return undefined;
  const v = raw.trim();
  if (!v) return undefined;
  try {
    validateGitWorktreeBranch(v);
    return v;
  } catch {
    return undefined;
  }
}

function trySanitizeWorktreeBaseBranch(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (CONTROL_CHAR_RE.test(raw)) return undefined;
  const v = raw.trim();
  if (!v) return undefined;
  try {
    validateGitWorktreeBaseRef(v);
    return v;
  } catch {
    return undefined;
  }
}

/**
 * Extract sanitized read-only worktree metadata from a parsed (or raw JSON)
 * `config_snapshot`. Emits ONLY valid non-empty keys so legacy nodes receive
 * `{}` (zero extra fields, byte-identical responses).
 */
export function sanitizeWorktreeMetadata(
  rawSnapshot: unknown,
  opts: { includeSourceRepo?: boolean } = {},
): WorktreeMetadataProjection {
  let obj: Record<string, unknown> | null = null;
  if (typeof rawSnapshot === "string") {
    try {
      const parsed = JSON.parse(rawSnapshot);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  } else if (rawSnapshot && typeof rawSnapshot === "object" && !Array.isArray(rawSnapshot)) {
    obj = rawSnapshot as Record<string, unknown>;
  }
  if (!obj) return {};

  const out: WorktreeMetadataProjection = {};
  if (opts.includeSourceRepo !== false) {
    const repo = trySanitizeWorktreeSourceRepo(obj.worktree_source_repo);
    if (repo) out.worktree_source_repo = repo;
  }
  const branch = trySanitizeWorktreeBranch(obj.worktree_branch);
  if (branch) out.worktree_branch = branch;
  const baseBranch = trySanitizeWorktreeBaseBranch(obj.worktree_base_branch);
  if (baseBranch) out.worktree_base_branch = baseBranch;
  return out;
}

/** Sanitize worktree metadata keys in-place on `report_status` snapshot write. */
export function sanitizeWorktreeSnapshotInPlace(copy: Record<string, unknown>): void {
  if ("worktree_source_repo" in copy) {
    const clean = trySanitizeWorktreeSourceRepo(copy.worktree_source_repo);
    if (clean) copy.worktree_source_repo = clean;
    else delete copy.worktree_source_repo;
  }
  if ("worktree_branch" in copy) {
    const clean = trySanitizeWorktreeBranch(copy.worktree_branch);
    if (clean) copy.worktree_branch = clean;
    else delete copy.worktree_branch;
  }
  if ("worktree_base_branch" in copy) {
    const clean = trySanitizeWorktreeBaseBranch(copy.worktree_base_branch);
    if (clean) copy.worktree_base_branch = clean;
    else delete copy.worktree_base_branch;
  }
}

/**
 * Extract a closed-enum public git-worktree cleanup error code from daemon
 * `ack_stop_request` error text (e.g. `git_worktree_dirty: ...` → `git_worktree_dirty`),
 * stripping any host paths or dirty file listings.
 */
export function extractPublicGitWorktreeLifecycleError(error: unknown): string | null {
  if (typeof error !== "string" || error.length === 0 || error.length > 2000) return null;
  const match = GIT_WORKTREE_LIFECYCLE_ERROR_RE.exec(error);
  return match ? match[1] : null;
}
