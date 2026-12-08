// #6012 — Shared controlled relative-path & security boundary helpers for
// bidirectional local node file transfer (zero Hub/S3 round-trip, >12 MiB).
//
// Security invariants (aligned with node-files.ts & Tauri local_node_fs.rs):
//   1. `local_rel_path` is ALWAYS a normalized POSIX relative path (never an
//      absolute path, `~`, Windows drive prefix, backslash, NUL, or `..`).
//   2. Inbound local attachments are ONLY accepted strictly inside
//      `<project_dir>/.anet/local-attachments/`, verified segment-by-segment
//      with `lstat` (zero symlinks anywhere along the path) AND `realpath`
//      containment inside `.anet/local-attachments`.
//   3. Outbound `local_rel_path` is ONLY emitted for regular files whose
//      segment-by-segment `lstat` & `realpath` stay strictly inside
//      `<project_dir>` with zero symlink escape.
//   4. Credential denylist (`secretReasonFor` from `node-files.ts`) blocks
//      `.env*`, `secrets.env`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_*`,
//      `credentials*`, `auth.json`, `.npmrc`, `.netrc`, `.git-credentials`,
//      `.anet/.../config.json*`, `.anet/.../local-ipc.json*`,
//      `.anet/.../vault-grants.json*`, `.git/`, `.ssh/`, `.gnupg/`, `.aws/`,
//      `.codex/`, `.claude/`, `.grok/`, `codex-home/` on BOTH inbound and
//      outbound paths (including `<uuid>_<secretName>` staged basenames).
//   5. Error strings NEVER leak host absolute paths.

import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { NODE_FILE_PATH_MAX, normalizeNodeRelPath, secretReasonFor } from "./node-files";

export const LOCAL_ATTACHMENTS_SUBDIR = ".anet/local-attachments";
export type LocalFileMode = "dual" | "local_only";

const STAGED_UUID_PREFIX_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}_(.+)$/i;
const STAGED_HEX_PREFIX_RE = /^[0-9a-z_-]{6,64}_(.+)$/i;
const ANET_PRIVATE_BASENAME_PREFIXES = [
  "config.json",
  "secrets.env",
  "vault-grants.json",
  "local-ipc.json",
];

/** Convert a relative filesystem path (POSIX or Windows) into POSIX `/` separators. */
export function toPosixRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/");
}

/**
 * Normalize & validate a client/node `local_rel_path` into a canonical POSIX
 * relative path. Rejects empty strings, absolute paths, `~`, Windows drive
 * letters, backslashes, NUL bytes, `..` segments, and overly long paths.
 */
export function normalizeLocalRelPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > NODE_FILE_PATH_MAX) return null;
  try {
    const normalized = normalizeNodeRelPath(raw);
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

/** True iff normalized POSIX relative path is strictly under `.anet/local-attachments/`. */
export function isInboundLocalAttachmentRelPath(relPosix: string): boolean {
  if (!relPosix.startsWith(`${LOCAL_ATTACHMENTS_SUBDIR}/`)) return false;
  const rest = relPosix.slice(LOCAL_ATTACHMENTS_SUBDIR.length + 1);
  return rest.length > 0 && !rest.startsWith("/");
}

function isProtectedBasename(base: string): boolean {
  const trimmed = base.trim();
  if (!trimmed) return false;
  if (secretReasonFor(trimmed) !== null) return true;
  const lower = trimmed.toLowerCase();
  if (ANET_PRIVATE_BASENAME_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }
  return false;
}

/**
 * Credential denylist check aligned with `node-files.ts` / `local_node_fs.rs`.
 * Checks:
 *  - full normalized relative path (`relPosix`) with optional `rootAbsPosix`
 *  - staged `<uuid>_<origName>` filename suffix (so staged copies of `.env`,
 *    `secrets.env`, `config.json`, `id_rsa`, `*.pem`, `*.key` are also blocked)
 *  - optional client-supplied `displayName`
 */
export function isSecretLocalAttachment(
  relPosix: string,
  rootAbsPosix = "",
  displayName?: string,
): boolean {
  if (secretReasonFor(relPosix, rootAbsPosix) !== null) return true;

  const base = relPosix.split("/").pop() ?? "";
  if (base) {
    if (base.toLowerCase().startsWith("secrets.env")) return true;
    const uuidMatch = STAGED_UUID_PREFIX_RE.exec(base);
    if (uuidMatch?.[1] && isProtectedBasename(uuidMatch[1])) return true;
    const hexMatch = STAGED_HEX_PREFIX_RE.exec(base);
    if (hexMatch?.[1] && isProtectedBasename(hexMatch[1])) return true;
  }

  if (typeof displayName === "string" && displayName.trim().length > 0) {
    const cleanDisplay = toPosixRelPath(displayName.trim()).split("/").pop() ?? "";
    if (cleanDisplay && isProtectedBasename(cleanDisplay)) return true;
  }

  return false;
}

function isStrictlyInsideDir(childReal: string, parentReal: string): boolean {
  const rel = path.relative(parentReal, childReal);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Resolve `localFileMode` from task metadata and/or environment.
 * Priority: explicit `taskMeta.local_file_mode` > `ANET_LOCAL_FILE_MODE` env > `"dual"`.
 */
export function resolveLocalFileMode(
  taskMeta?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): LocalFileMode {
  const metaMode =
    taskMeta && typeof taskMeta === "object" && !Array.isArray(taskMeta)
      ? (taskMeta as Record<string, unknown>).local_file_mode
      : undefined;
  if (metaMode === "local_only") return "local_only";
  if (metaMode === "dual") return "dual";
  const envMode = env.ANET_LOCAL_FILE_MODE?.trim().toLowerCase();
  if (envMode === "local_only") return "local_only";
  return "dual";
}

export type InboundLocalResolveResult =
  | { ok: true; localPath: string; relPath: string; bytes: number }
  | { ok: false; kind: "security_reject"; code: "untrusted_local_path"; reason: string }
  | { ok: false; kind: "node_mismatch"; code: "untrusted_local_path"; reason: string }
  | { ok: false; kind: "missing"; code: "not_found"; reason: string };

/**
 * Validate and resolve an inbound `local_rel_path` strictly inside
 * `<projectDir>/.anet/local-attachments/`.
 *
 * Security checks:
 *  - strict POSIX relative path (no `..`, absolute, drive, `\`, `\0`)
 *  - must be strictly inside `.anet/local-attachments/`
 *  - credential denylist (path + realpath + staged suffix + displayName)
 *  - optional `localNodeId` must match `expectedNodeId` when both are set
 *  - segment-by-segment `lstatSync` rejects any symlink along the path or leaf
 *  - `realpathSync` confirms strict containment under `.anet/local-attachments`
 *  - error strings NEVER include host absolute paths
 */
export function resolveInboundLocalAttachment(opts: {
  projectDir: string;
  localRelPath: string;
  localNodeId?: string;
  expectedNodeId?: string;
  displayName?: string;
}): InboundLocalResolveResult {
  const rel = normalizeLocalRelPath(opts.localRelPath);
  if (!rel) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "invalid local_rel_path (must be a normalized POSIX relative path)",
    };
  }
  if (!isInboundLocalAttachmentRelPath(rel)) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: `local_rel_path must stay within ${LOCAL_ATTACHMENTS_SUBDIR}/`,
    };
  }
  if (isSecretLocalAttachment(rel, "", opts.displayName)) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "local_rel_path rejected by credential denylist",
    };
  }

  const expectedNode = typeof opts.expectedNodeId === "string" ? opts.expectedNodeId.trim() : "";
  const claimedNode = typeof opts.localNodeId === "string" ? opts.localNodeId.trim() : "";
  if (expectedNode && claimedNode && expectedNode !== claimedNode) {
    return {
      ok: false,
      kind: "node_mismatch",
      code: "untrusted_local_path",
      reason: "local_node_id does not match current node",
    };
  }

  let projectReal: string;
  try {
    projectReal = realpathSync(path.resolve(opts.projectDir));
  } catch {
    return {
      ok: false,
      kind: "missing",
      code: "not_found",
      reason: "project directory is unavailable on this host",
    };
  }
  const projectRealPosix = toPosixRelPath(projectReal);
  if (isSecretLocalAttachment(rel, projectRealPosix, opts.displayName)) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "local_rel_path rejected by credential denylist",
    };
  }

  // Segment-by-segment lstat check: zero symlinks anywhere under project_dir.
  const segments = rel.split("/");
  let cur = projectReal;
  let leafSize = 0;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]!);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err: any) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        return {
          ok: false,
          kind: "missing",
          code: "not_found",
          reason: "local attachment does not exist on this host",
        };
      }
      return {
        ok: false,
        kind: "security_reject",
        code: "untrusted_local_path",
        reason: "local attachment path cannot be inspected safely",
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        kind: "security_reject",
        code: "untrusted_local_path",
        reason: "symlink rejected along local_rel_path",
      };
    }
    const isLeaf = i === segments.length - 1;
    if (isLeaf) {
      if (!st.isFile()) {
        return {
          ok: false,
          kind: "security_reject",
          code: "untrusted_local_path",
          reason: "local attachment is not a regular file",
        };
      }
      leafSize = st.size;
    } else if (!st.isDirectory()) {
      return {
        ok: false,
        kind: "security_reject",
        code: "untrusted_local_path",
        reason: "intermediate segment along local_rel_path is not a directory",
      };
    }
  }

  let fileReal: string;
  let inboxRootReal: string;
  try {
    fileReal = realpathSync(cur);
    inboxRootReal = realpathSync(path.join(projectReal, ".anet", "local-attachments"));
  } catch {
    return {
      ok: false,
      kind: "missing",
      code: "not_found",
      reason: "local attachment realpath could not be resolved",
    };
  }
  if (!isStrictlyInsideDir(fileReal, inboxRootReal)) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "local_rel_path resolved outside controlled attachment root",
    };
  }
  const relReal = toPosixRelPath(path.relative(projectReal, fileReal));
  if (
    !isInboundLocalAttachmentRelPath(relReal) ||
    isSecretLocalAttachment(relReal, projectRealPosix, opts.displayName)
  ) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "local_rel_path rejected after canonicalization",
    };
  }

  return { ok: true, localPath: fileReal, relPath: relReal, bytes: leafSize };
}

export type OutboundLocalRelResult =
  | { ok: true; relPath: string; realPath: string }
  | { ok: false; reason: "not_found" | "outside_project_dir" | "symlink" | "secret" | "not_regular" };

/**
 * Compute a safe POSIX `local_rel_path` for an outbound file relative to
 * `projectDir`. Refuses files outside `projectDir`, symlinks along the path or
 * leaf, non-regular files, and credential denylist files.
 */
export function computeOutboundLocalRelPath(
  filePath: string,
  projectDir: string,
): OutboundLocalRelResult {
  let projectReal: string;
  try {
    projectReal = realpathSync(path.resolve(projectDir));
  } catch {
    return { ok: false, reason: "not_found" };
  }

  // Check raw leaf symlink before realpath (prevents symlink inside projectDir
  // from masquerading as a regular local_rel_path even if its target is also
  // inside projectDir or outside).
  try {
    const rawLeaf = lstatSync(filePath);
    if (rawLeaf.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!rawLeaf.isFile()) return { ok: false, reason: "not_regular" };
  } catch {
    return { ok: false, reason: "not_found" };
  }

  let fileReal: string;
  try {
    fileReal = realpathSync(filePath);
  } catch {
    return { ok: false, reason: "not_found" };
  }

  if (!isStrictlyInsideDir(fileReal, projectReal)) {
    return { ok: false, reason: "outside_project_dir" };
  }

  const relPosix = normalizeLocalRelPath(toPosixRelPath(path.relative(projectReal, fileReal)));
  if (!relPosix) return { ok: false, reason: "outside_project_dir" };

  // Also check raw path relative to projectDir (in case a parent dir inside
  // projectDir was a symlink).
  const resolvedInput = path.resolve(filePath);
  if (isStrictlyInsideDir(resolvedInput, projectReal)) {
    const rawRel = toPosixRelPath(path.relative(projectReal, resolvedInput));
    let curRaw = projectReal;
    for (const seg of rawRel.split("/")) {
      if (!seg || seg === ".") continue;
      curRaw = path.join(curRaw, seg);
      try {
        if (lstatSync(curRaw).isSymbolicLink()) return { ok: false, reason: "symlink" };
      } catch {
        return { ok: false, reason: "not_found" };
      }
    }
  }

  // Verify every segment from projectReal down to fileReal has zero symlinks.
  let cur = projectReal;
  const segs = relPosix.split("/");
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]!);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
      if (i === segs.length - 1 && !st.isFile()) return { ok: false, reason: "not_regular" };
      if (i < segs.length - 1 && !st.isDirectory()) return { ok: false, reason: "not_regular" };
    } catch {
      return { ok: false, reason: "not_found" };
    }
  }

  const projectRealPosix = toPosixRelPath(projectReal);
  if (isSecretLocalAttachment(relPosix, projectRealPosix)) {
    return { ok: false, reason: "secret" };
  }

  return { ok: true, relPath: relPosix, realPath: fileReal };
}

/**
 * Check whether an absolute file path matches the credential denylist relative
 * to any candidate root (or its own basename / `.anet` private file path).
 * Checks relative to each containing root so explicitly allowlisted media roots
 * (such as `~/.grok/images`) do not falsely block generated images, while still
 * blocking `.env*`, `secrets.env`, `*.pem`, `*.key`, `.anet/.../config.json*`,
 * `.ssh/`, `.git/`, etc.
 */
export function isPathSecretAgainstRoots(
  fileRealPath: string,
  roots: readonly string[],
): boolean {
  const fileRealPosix = toPosixRelPath(fileRealPath);
  const base = fileRealPosix.split("/").pop() ?? "";
  if (base && (secretReasonFor(base, "") !== null || base.toLowerCase().startsWith("secrets.env"))) return true;
  // Always block `.anet` private files (config.json*, secrets.env*, vault-grants.json*, local-ipc.json*)
  // regardless of which root was matched.
  const segsLower = fileRealPosix.split("/").filter(Boolean).map((s) => s.toLowerCase());
  if (
    segsLower.slice(0, -1).includes(".anet") &&
    ANET_PRIVATE_BASENAME_PREFIXES.some((prefix) => base.toLowerCase().startsWith(prefix))
  ) {
    return true;
  }
  for (const r of roots) {
    let rootReal: string;
    try {
      rootReal = realpathSync(path.resolve(r));
    } catch {
      continue;
    }
    if (isStrictlyInsideDir(fileRealPath, rootReal)) {
      const rel = toPosixRelPath(path.relative(rootReal, fileRealPath));
      if (secretReasonFor(rel, "") !== null) return true;
    }
  }
  return false;
}
