// #6012 — Shared controlled relative-path & security boundary helpers for
// bidirectional local node file transfer (zero Hub/S3 round-trip, >12 MiB).
//
// Security invariants (aligned with node-files.ts & Tauri local_node_fs.rs):
//   1. `local_rel_path` is ALWAYS a normalized POSIX relative path (never an
//      absolute path, `~`, Windows drive prefix, backslash, ASCII control char,
//      or `..` traversal).
//   2. Inbound local attachments are ONLY accepted strictly inside
//      `<project_dir>/.anet/local-attachments/`, verified segment-by-segment
//      with `lstat` (zero symlinks anywhere along the path), `nlink === 1`
//      (zero hardlink bypass), `size <= maxBytes` (default 200 MiB), mandatory
//      `local_node_id === currentNodeId`, AND `realpath` containment.
//   3. Outbound `local_rel_path` is ONLY emitted for regular non-hardlinked
//      (`nlink === 1`) files whose segment-by-segment `lstat` & `realpath` stay
//      strictly inside `<project_dir>` with zero symlink escape and `size <= 200 MiB`.
//   4. Credential denylist (`secretReasonFor` from `node-files.ts`, 1:1 aligned
//      with Rust `local_node_fs.rs`) blocks `.env*`, `*.env`, `secrets.env*`,
//      `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_*`,
//      `credentials*`, `auth.json`, `.pypirc`, `.npmrc`, `.netrc`,
//      `.git-credentials`, `*secret*`, `*token*`, `*passwd*`, `*password*`,
//      `.anet/.../config.json*`, `.anet/.../local-ipc.json*`,
//      `.anet/.../vault-grants.json*`, `.git/`, `.ssh/`, `.gnupg/`, `.aws/`,
//      `.codex/`, `.claude/`, `.grok/` (including `.grok/sessions`), `codex-home/`
//      on BOTH inbound and outbound paths (including `<uuid>_<secretName>`).
//   5. Error strings NEVER leak host absolute paths.

import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { NODE_FILE_PATH_MAX, normalizeNodeRelPath, secretReasonFor } from "./node-files";

export const LOCAL_ATTACHMENTS_SUBDIR = ".anet/local-attachments";
/** Hard upper bound (200 MiB) for local-only inbound/outbound attachments. */
export const LOCAL_ATTACHMENT_MAX_BYTES = 200 * 1024 * 1024;
/** Hard upper bound on inbound attachment array count (matches Hub validateAttachments). */
export const LOCAL_ATTACHMENTS_MAX_COUNT = 20;
export type LocalFileMode = "dual" | "local_only";

const ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;
const STAGED_UUID_PREFIX_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}_(.+)$/i;
const STAGED_HEX_PREFIX_RE = /^[0-9a-z_-]{6,64}_(.+)$/i;
const ANET_PRIVATE_BASENAME_PREFIXES = [
  "config.json",
  "secrets.env",
  "vault-grants.json",
  "local-ipc.json",
];
const UNCONDITIONAL_SECRET_DIRS = new Set([
  ".git",
  "codex-home",
  ".codex",
  ".grok",
  ".claude",
  ".ssh",
  ".gnupg",
  ".aws",
]);

/** Convert a relative filesystem path (POSIX or Windows) into POSIX `/` separators. */
export function toPosixRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/");
}

/**
 * Normalize & validate a client/node `local_rel_path` into a canonical POSIX
 * relative path. Rejects empty strings, absolute paths, `~`, Windows drive
 * letters, backslashes, ASCII control chars (`[\x00-\x1f\x7f]`), `..` segments,
 * and overly long paths.
 */
export function normalizeLocalRelPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > NODE_FILE_PATH_MAX) return null;
  if (ASCII_CONTROL_RE.test(raw)) return null;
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
 * Credential denylist check aligned 1:1 with `node-files.ts` / Rust `local_node_fs.rs`.
 * Checks:
 *  - full normalized relative path (`relPosix`) with optional `rootAbsPosix`
 *  - staged `<uuid>_<origName>` filename suffix (so staged copies of `.env`,
 *    `secrets.env`, `config.json`, `token.txt`, `*.jks`, `id_rsa`, `*.pem`,
 *    `*.key` are also blocked)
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
 * #6012 (Blocker #5 + #3) — Strictly validate and cap `meta.local_attachments`
 * (the legacy Hub `.319` sibling field) BEFORE any filesystem access or prompt
 * inclusion:
 *  - hard cap at `LOCAL_ATTACHMENTS_MAX_COUNT` (20) items
 *  - each entry must carry a valid normalized POSIX `local_rel_path` strictly
 *    under `.anet/local-attachments/` and passing the credential denylist
 *  - each entry MUST carry `local_node_id` strictly matching `expectedNodeId`
 *  - `size` (when provided) must be finite `0 <= size <= LOCAL_ATTACHMENT_MAX_BYTES`
 * Invalid entries are silently dropped without touching disk.
 */
export function sanitizeInboundLocalAttachments(
  raw: unknown,
  expectedNodeId: string | null | undefined,
  maxCount = LOCAL_ATTACHMENTS_MAX_COUNT,
  maxBytes = LOCAL_ATTACHMENT_MAX_BYTES,
): Array<Record<string, unknown>> {
  const expected = typeof expectedNodeId === "string" ? expectedNodeId.trim() : "";
  if (!expected || !Array.isArray(raw) || raw.length === 0) return [];
  const cap = Math.max(0, Math.min(maxCount, LOCAL_ATTACHMENTS_MAX_COUNT));
  const out: Array<Record<string, unknown>> = [];
  for (const item of raw) {
    if (out.length >= cap) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const normalized = normalizeLocalRelPath(rec.local_rel_path);
    if (!normalized || !isInboundLocalAttachmentRelPath(normalized)) continue;
    const displayName = typeof rec.name === "string" ? rec.name : undefined;
    if (isSecretLocalAttachment(normalized, "", displayName)) continue;
    const claimedNode = typeof rec.local_node_id === "string" ? rec.local_node_id.trim() : "";
    if (!claimedNode || claimedNode !== expected) continue;
    if (rec.size !== undefined) {
      if (typeof rec.size !== "number" || !Number.isFinite(rec.size) || rec.size < 0 || rec.size > maxBytes) {
        continue;
      }
    }
    out.push({
      ...rec,
      local_rel_path: normalized,
      local_node_id: claimedNode,
    });
  }
  return out;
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
  | { ok: false; kind: "size_exceeded"; code: "size_exceeded"; reason: string }
  | { ok: false; kind: "missing"; code: "not_found"; reason: string };

/**
 * Validate and resolve an inbound `local_rel_path` strictly inside
 * `<projectDir>/.anet/local-attachments/`.
 *
 * Security checks:
 *  - strict POSIX relative path (no `..`, absolute, drive, `\`, control chars)
 *  - must be strictly inside `.anet/local-attachments/`
 *  - credential denylist (path + realpath + staged suffix + displayName)
 *  - MANDATORY `localNodeId` binding strictly equal to `expectedNodeId` (fail-closed)
 *  - segment-by-segment `lstatSync` rejects any symlink along the path or leaf
 *  - hardlink guard (`nlink > 1` rejected to prevent `.env` hardlink bypass)
 *  - size guard (`bytes <= maxBytes`, default 200 MiB)
 *  - `realpathSync` confirms strict containment under `.anet/local-attachments`
 *  - error strings NEVER include host absolute paths
 */
export function resolveInboundLocalAttachment(opts: {
  projectDir: string;
  localRelPath: string;
  localNodeId?: string;
  expectedNodeId?: string;
  displayName?: string;
  maxBytes?: number;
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

  // Blocker #9 — Mandatory node binding (fail-closed when either side is absent).
  const expectedNode = typeof opts.expectedNodeId === "string" ? opts.expectedNodeId.trim() : "";
  const claimedNode = typeof opts.localNodeId === "string" ? opts.localNodeId.trim() : "";
  if (!expectedNode) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "current node_id is required for local attachment resolution",
    };
  }
  if (!claimedNode) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "local_node_id is required for local attachment resolution",
    };
  }
  if (expectedNode !== claimedNode) {
    return {
      ok: false,
      kind: "node_mismatch",
      code: "untrusted_local_path",
      reason: "local_node_id does not match current node",
    };
  }

  const maxBytes =
    typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.min(opts.maxBytes, LOCAL_ATTACHMENT_MAX_BYTES)
      : LOCAL_ATTACHMENT_MAX_BYTES;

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

  // Segment-by-segment lstat check: zero symlinks anywhere under project_dir, zero hardlinks on leaf.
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
      // Blocker #7 — Reject hardlinks (nlink > 1) to prevent `.env` → `.anet/local-attachments/..._photo.png` bypass.
      if (typeof st.nlink === "number" && st.nlink > 1) {
        return {
          ok: false,
          kind: "security_reject",
          code: "untrusted_local_path",
          reason: "hardlink rejected for local attachment",
        };
      }
      if (st.size > maxBytes) {
        return {
          ok: false,
          kind: "size_exceeded",
          code: "size_exceeded",
          reason: `local attachment size ${st.size} exceeds cap ${maxBytes} bytes`,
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
  try {
    const finalSt = statSync(fileReal);
    if (typeof finalSt.nlink === "number" && finalSt.nlink > 1) {
      return {
        ok: false,
        kind: "security_reject",
        code: "untrusted_local_path",
        reason: "hardlink rejected for local attachment",
      };
    }
    if (finalSt.size > maxBytes) {
      return {
        ok: false,
        kind: "size_exceeded",
        code: "size_exceeded",
        reason: `local attachment size ${finalSt.size} exceeds cap ${maxBytes} bytes`,
      };
    }
    leafSize = finalSt.size;
  } catch {
    return {
      ok: false,
      kind: "missing",
      code: "not_found",
      reason: "local attachment is no longer readable",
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
  | { ok: false; reason: "not_found" | "outside_project_dir" | "symlink" | "hardlink" | "secret" | "not_regular" };

/**
 * Compute a safe POSIX `local_rel_path` for an outbound file relative to
 * `projectDir`. Refuses files outside `projectDir`, symlinks along the path or
 * leaf, hardlinks (`nlink > 1`), non-regular files, and credential denylist files.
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

  try {
    const rawLeaf = lstatSync(filePath);
    if (rawLeaf.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!rawLeaf.isFile()) return { ok: false, reason: "not_regular" };
    if (typeof rawLeaf.nlink === "number" && rawLeaf.nlink > 1) {
      return { ok: false, reason: "hardlink" };
    }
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

  // Also check raw path relative to projectDir (in case a parent dir inside projectDir was a symlink).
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

  // Verify every segment from projectReal down to fileReal has zero symlinks & leaf nlink === 1.
  let cur = projectReal;
  const segs = relPosix.split("/");
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]!);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
      if (i === segs.length - 1) {
        if (!st.isFile()) return { ok: false, reason: "not_regular" };
        if (typeof st.nlink === "number" && st.nlink > 1) return { ok: false, reason: "hardlink" };
      } else if (!st.isDirectory()) {
        return { ok: false, reason: "not_regular" };
      }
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
 * Only `~/.grok/images/<non-secret-file>` is an intentional generated-media
 * exception inside `.grok/`. `.grok/sessions` and every other secret directory
 * (`.codex`, `.claude`, `.ssh`, `.gnupg`, `.aws`, `.git`, `codex-home`) are
 * ALWAYS blocked.
 */
function isAllowedGrokGeneratedImagePath(segsLower: readonly string[]): boolean {
  const grokIdx = segsLower.lastIndexOf(".grok");
  if (grokIdx < 0) return false;
  // Must be `.../.grok/images/<file>` with no other secret dir anywhere in path.
  if (segsLower[grokIdx + 1] !== "images") return false;
  if (segsLower.length <= grokIdx + 2) return false;
  for (let i = 0; i < segsLower.length; i++) {
    if (i === grokIdx) continue;
    if (UNCONDITIONAL_SECRET_DIRS.has(segsLower[i]!)) return false;
  }
  const base = segsLower[segsLower.length - 1]!;
  return secretReasonFor(base, "") === null;
}

/**
 * Check whether an absolute file path matches the credential denylist.
 * Evaluates full path ancestors (including `.grok/sessions`, `.codex`, `.claude`,
 * `.ssh`, `.gnupg`, `.aws`, `.git`, `codex-home`, `.anet/.../config.json*`) as
 * well as basename rules aligned 1:1 with Rust `local_node_fs.rs`.
 * Passing an allowlisted root like `~/.grok/sessions` NEVER weakens this check.
 */
export function isPathSecretAgainstRoots(
  fileRealPath: string,
  roots: readonly string[],
): boolean {
  const fileRealPosix = toPosixRelPath(fileRealPath);
  const segsLower = fileRealPosix.split("/").filter(Boolean).map((s) => s.toLowerCase());
  const base = segsLower[segsLower.length - 1] ?? "";
  if (base && (secretReasonFor(base, "") !== null || base.startsWith("secrets.env"))) {
    return true;
  }
  if (
    segsLower.slice(0, -1).includes(".anet") &&
    ANET_PRIVATE_BASENAME_PREFIXES.some((prefix) => base.startsWith(prefix))
  ) {
    return true;
  }
  // Check ALL ancestor directories on the real path (so `.grok/sessions`, `.ssh`, `.codex`,
  // `.claude`, `.aws`, `.gnupg`, `.git`, `codex-home` cannot be bypassed even when a root points inside them).
  if (segsLower.some((s) => UNCONDITIONAL_SECRET_DIRS.has(s))) {
    if (!isAllowedGrokGeneratedImagePath(segsLower)) {
      return true;
    }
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
      if (secretReasonFor(rel, toPosixRelPath(rootReal)) !== null && !isAllowedGrokGeneratedImagePath(segsLower)) {
        return true;
      }
    }
  }
  return false;
}
