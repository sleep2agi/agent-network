/**
 * #693 — token-bound node controlled local file → Hub /api/upload bridge.
 *
 * Security boundary (hard gates):
 *  1. Cross-host: bytes travel over HTTP multipart; Hub never reads agent FS.
 *  2. Identity: caller supplies the node's bearer token; ntok binds network.
 *  3. Path safety: realpath + allowlisted roots; reject NUL, symlink, traversal.
 *  4. Size ≤ 12 MiB enforced with same-fd fstat + bounded read (no full slurp).
 *  5. Hub /api/upload is the sole write surface (atomic on hub side).
 *
 * Adversarial add-only (#694 DO-NOT-MERGE fixes):
 *  - TOCTOU: open O_NOFOLLOW → fstat(fd) → read(fd) only; no re-open by path.
 *  - Bounded read: never allocate/read past CONTROLLED_UPLOAD_MAX_BYTES.
 *  - NUL guard is live and reachable before any fs call.
 */

import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { uploadBufferViaStorageRelay } from "./runtime/direct-storage";
import {
  computeOutboundLocalRelPath,
  isPathSecretAgainstRoots,
  LOCAL_ATTACHMENT_MAX_BYTES,
  type LocalFileMode,
} from "./runtime/local-attachment-path";

/** Mirrors server/src/uploads.ts MAX_UPLOAD_BYTES. */
export const CONTROLLED_UPLOAD_MAX_BYTES = 12 * 1024 * 1024;

/** Chunk size for bounded streaming read from a single fd. */
export const CONTROLLED_UPLOAD_READ_CHUNK = 64 * 1024;

export type ControlledUploadErrorCode =
  | "path_required"
  | "path_nul"
  | "path_not_found"
  | "path_untrusted"
  | "path_symlink"
  | "path_not_regular"
  | "path_empty"
  | "payload_too_large"
  | "read_failed"
  | "auth_required"
  | "hub_url_required"
  | "upload_failed"
  | "bad_response"
  | "missing_file_id";

export type ControlledUploadFail = {
  ok: false;
  error: ControlledUploadErrorCode;
  message: string;
};

export type ControlledUploadOk = {
  ok: true;
  file_id?: string;
  name: string;
  mime: string;
  size: number;
  url?: string;
  local_rel_path?: string;
  local_only?: boolean;
  local_node_id?: string;
};

export type ControlledUploadResult = ControlledUploadOk | ControlledUploadFail;

export interface ControlledUploadDeps {
  hubUrl: string;
  authToken: string;
  allowedRoots?: string[];
  /** #6388 — explicitly configured workspace/output upload allowlist directories (relative to workspaceDir or absolute). */
  uploadAllowlist?: string[];
  /** #6388 — base workspace directory for resolving relative allowlist entries and relative file paths (never implicitly allowlisted as a whole). */
  workspaceDir?: string;
  alias?: string;
  nodeDir?: string;
  /** #6012 — project root for computing normalized POSIX `local_rel_path` and enabling >12 MiB local_only delivery. */
  projectDir?: string;
  /** #6012 — current node ID attached as `local_node_id` when `local_rel_path` is emitted. */
  nodeId?: string;
  /** #6012 — `"local_only"` skips Hub upload for files inside `projectDir` (even ≤ 12 MiB). */
  localFileMode?: LocalFileMode;
  fetch?: typeof fetch;
  home?: string;
  maxBytes?: number;
}

function sniffMime(name: string): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    pdf: "application/pdf",
    txt: "text/plain",
    json: "application/json",
    md: "text/markdown",
    mp4: "video/mp4",
    webm: "video/webm",
  };
  return map[ext] ?? "application/octet-stream";
}

/** Normalize a client filename: basename only, strip controls, cap 255. */
export function normalizeUploadName(input: string | undefined | null, fallback = "upload.bin"): string {
  const raw = (input && typeof input === "string" ? input : fallback).split(/[\\/]/).pop() || fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "_").replace(/^\.+/, "").slice(0, 255);
  return cleaned || fallback;
}

const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_ALLOWLIST_DIRS = new Set([
  ".git", ".anet", ".ssh", ".gnupg", ".aws", ".codex", ".claude", ".grok", "codex-home",
]);
const BARE_FORBIDDEN_ENTRIES = new Set(["~", "~/", "~\\", ".", "./", ".\\", "..", "../", "..\\", "/", "\\"]);
const CONFIG_JSON_DENY_RE = /^(?:#|\.#)?config\.json(?:\.(?:bak|old|backup|orig|save|swp|swo)|~+|#)?$/i;
const ANET_STATE_JSON_DENY_RE = /^(?:#|\.#)?state\.json(?:\.(?:bak|old|backup|orig|save|swp|swo)|~+|#)?$/i;

function splitDelimitedRoots(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
    } catch { /* fall back to delimited split */ }
  }
  const parts: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    const isWinDrive = ch === ":" && cur.length === 1 && /^[A-Za-z]$/.test(cur)
      && (trimmed[i + 1] === "\\" || trimmed[i + 1] === "/");
    if (ch === ";" || (ch === ":" && !isWinDrive)) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Parse a config or env allowlist value (string[] or JSON/delimited string) into clean entries. */
export function parseUploadAllowlistValue(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === "string")
    : typeof raw === "string" ? splitDelimitedRoots(raw) : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || ASCII_CONTROL_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Extract explicitly configured controlled upload allowlist dirs from `config.json`
 * (`uploadAllowlist`/`upload_allowlist`/`uploadRoots`/`upload_roots`, top-level or `flags`)
 * merged with `ANET_UPLOAD_ROOTS` / `ANET_UPLOAD_ALLOWLIST`. Returns `[]` when unconfigured.
 */
export function extractConfiguredUploadRoots(
  fileConfig?: Record<string, unknown> | null,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const flags = fileConfig?.flags && typeof fileConfig.flags === "object" && !Array.isArray(fileConfig.flags)
    ? (fileConfig.flags as Record<string, unknown>) : null;
  const cfgEnv = fileConfig?.env && typeof fileConfig.env === "object" && !Array.isArray(fileConfig.env)
    ? (fileConfig.env as Record<string, unknown>) : null;
  const sources: unknown[] = [
    fileConfig?.uploadAllowlist, fileConfig?.upload_allowlist,
    fileConfig?.uploadRoots, fileConfig?.upload_roots,
    flags?.uploadAllowlist, flags?.upload_allowlist,
    flags?.uploadRoots, flags?.upload_roots,
    cfgEnv?.ANET_UPLOAD_ROOTS, cfgEnv?.ANET_UPLOAD_ALLOWLIST,
    env.ANET_UPLOAD_ROOTS, env.ANET_UPLOAD_ALLOWLIST,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    for (const entry of parseUploadAllowlistValue(src)) {
      if (!seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    }
  }
  return out;
}

/** Serialize configured upload allowlist entries for child MCP `ANET_UPLOAD_ROOTS` passthrough. */
export function serializeUploadAllowlistEnv(roots: readonly string[] | undefined): string | undefined {
  const clean = parseUploadAllowlistValue(roots ?? []);
  return clean.length > 0 ? JSON.stringify(clean) : undefined;
}

function isStrictDescendant(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function pathSegmentsLower(p: string): string[] {
  return p.replace(/\\/g, "/").split("/").filter(Boolean).map((s) => s.toLowerCase());
}

/**
 * Canonicalize and validate explicitly configured upload allowlist dirs via `realpath`.
 * Rejects filesystem root, `$HOME`, bare `.`/`..`/`~`, sensitive dirs (`.git`, `.anet`, `.ssh`, etc.),
 * and any relative entry escaping `workspaceDir` (via `..` or symlink).
 */
export function resolveConfiguredUploadRoots(
  rawEntries: readonly string[],
  opts: { workspaceDir?: string; home?: string } = {},
): string[] {
  const parsed = parseUploadAllowlistValue(rawEntries);
  if (parsed.length === 0) return [];
  let homeReal: string | null = null;
  try { homeReal = realpathSync(opts.home ?? homedir()); } catch { /* ignore */ }
  let workspaceReal: string | null = null;
  if (opts.workspaceDir?.trim()) {
    try {
      const ws = realpathSync(opts.workspaceDir.trim());
      if (statSync(ws).isDirectory()) workspaceReal = ws;
    } catch { /* ignore */ }
  }
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const raw of parsed) {
    if (BARE_FORBIDDEN_ENTRIES.has(raw) || raw.startsWith("~/") || raw.startsWith("~\\")) continue;
    let candidate: string;
    let mustStayInsideWorkspace = false;
    if (isAbsolute(raw)) {
      candidate = resolve(raw);
    } else {
      if (!workspaceReal) continue;
      candidate = resolve(workspaceReal, raw);
      if (!isStrictDescendant(workspaceReal, candidate)) continue;
      mustStayInsideWorkspace = true;
    }
    let entryReal: string;
    try {
      if (!existsSync(candidate)) continue;
      entryReal = realpathSync(candidate);
      if (!statSync(entryReal).isDirectory()) continue;
    } catch { continue; }
    if (parse(entryReal).root === entryReal) continue;
    if (homeReal && entryReal === homeReal) continue;
    if (mustStayInsideWorkspace && workspaceReal && !isStrictDescendant(workspaceReal, entryReal)) continue;
    if (pathSegmentsLower(entryReal).some((s) => FORBIDDEN_ALLOWLIST_DIRS.has(s))) continue;
    if (!seen.has(entryReal)) {
      seen.add(entryReal);
      resolved.push(entryReal);
    }
  }
  return resolved;
}

export function defaultControlledUploadRoots(opts: {
  home?: string;
  alias?: string;
  nodeDir?: string;
  cwd?: string;
  workspaceDir?: string;
  configuredRoots?: readonly string[];
  env?: NodeJS.ProcessEnv;
} = {}): string[] {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const roots: string[] = [];
  const alias = opts.alias?.trim();
  if (alias) {
    roots.push(join(home, ".anet", "cache", "attachments", alias));
  }
  roots.push(join(home, ".anet", "cache", "attachments"));
  if (opts.nodeDir) roots.push(opts.nodeDir);
  roots.push(join(home, ".grok", "sessions"));
  roots.push(join(home, ".grok", "images"));
  roots.push("/work/feishu-attachments");
  if (env.ANET_FEISHU_MEDIA_DIR?.trim()) roots.push(env.ANET_FEISHU_MEDIA_DIR.trim());

  const configuredRaw = [
    ...(opts.configuredRoots ?? []),
    ...parseUploadAllowlistValue(env.ANET_UPLOAD_ROOTS),
    ...parseUploadAllowlistValue(env.ANET_UPLOAD_ALLOWLIST),
  ];
  const workspaceDir = opts.workspaceDir?.trim() || opts.cwd;
  for (const r of resolveConfiguredUploadRoots(configuredRaw, { workspaceDir, home })) {
    if (!roots.includes(r)) roots.push(r);
  }

  const cwd = opts.cwd ?? process.cwd();
  try {
    const cwdReal = realpathSync(cwd);
    const homeReal = realpathSync(home);
    const rel = relative(homeReal, cwdReal);
    if (rel === ".anet" || rel.startsWith(`.anet${sep}`) || rel === ".grok" || rel.startsWith(`.grok${sep}`)) {
      if (!roots.includes(cwdReal)) roots.push(cwdReal);
    }
  } catch { /* ignore */ }
  return roots;
}

/** True iff canonicalPath is strictly inside one of the allowlisted roots. */
export function isPathInsideAllowedRoots(canonicalPath: string, allowedRoots: string[]): boolean {
  for (const root of allowedRoots) {
    if (!root) continue;
    try {
      if (!existsSync(root)) continue;
      const rootReal = realpathSync(root);
      const rel = relative(rootReal, canonicalPath);
      if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
        return true;
      }
    } catch {
      /* unreadable roots are not trust roots */
    }
  }
  return false;
}

/** Detect any intermediate symlink inside allowlisted roots / baseDir (immune to OS ancestor symlinks like /tmp). */
function hasInternalSymlinkInsideRoots(
  lookupPath: string,
  allowedRoots: readonly string[],
  baseDir?: string,
): boolean {
  const rawNorm = lookupPath.replace(/[\\/]+/g, sep);
  const lexicalInput = resolve(lookupPath);
  const rootsToCheck = baseDir ? [...allowedRoots, baseDir] : allowedRoots;
  for (const root of rootsToCheck) {
    if (!root) continue;
    let rootReal: string;
    try {
      if (!existsSync(root)) continue;
      rootReal = realpathSync(root);
    } catch { continue; }
    const rootLexical = resolve(root);
    const relCandidates: string[] = [];
    for (const prefix of [rootLexical, rootReal]) {
      const pNorm = prefix.endsWith(sep) ? prefix : `${prefix}${sep}`;
      if (rawNorm.startsWith(pNorm)) relCandidates.push(rawNorm.slice(pNorm.length));
    }
    if (isStrictDescendant(rootLexical, lexicalInput)) relCandidates.push(relative(rootLexical, lexicalInput));
    else if (isStrictDescendant(rootReal, lexicalInput)) relCandidates.push(relative(rootReal, lexicalInput));
    for (const rel of relCandidates) {
      let cur = rootReal;
      for (const seg of rel.split(sep)) {
        if (!seg || seg === ".") continue;
        if (seg === "..") { cur = resolve(cur, ".."); continue; }
        cur = join(cur, seg);
        try {
          if (lstatSync(cur).isSymbolicLink()) return true;
        } catch { break; }
      }
    }
  }
  return false;
}

/** Sensitive path denylist enforced even inside explicitly allowlisted upload directories. */
export function isControlledUploadSensitivePath(
  canonicalPath: string,
  allowedRoots: readonly string[],
  opts: { nodeDir?: string } = {},
): boolean {
  if (isPathSecretAgainstRoots(canonicalPath, allowedRoots)) return true;
  const segs = pathSegmentsLower(canonicalPath);
  const base = segs[segs.length - 1] ?? "";
  if (!base) return true;
  if (
    base === ".env" || base.startsWith(".env.") || base.endsWith(".env")
    || base === ".envrc" || base.startsWith(".envrc.") || CONFIG_JSON_DENY_RE.test(base)
  ) {
    return true;
  }
  const anetIdx = segs.lastIndexOf(".anet");
  if (anetIdx >= 0 && anetIdx < segs.length - 1) {
    if (ANET_STATE_JSON_DENY_RE.test(base)) return true;
    const isAttachmentCache = segs[anetIdx + 1] === "cache" && segs[anetIdx + 2] === "attachments";
    const isLocalStaging = segs[anetIdx + 1] === "local-attachments";
    let isExplicitNodeDir = false;
    if (opts.nodeDir?.trim()) {
      try { isExplicitNodeDir = isStrictDescendant(realpathSync(opts.nodeDir.trim()), canonicalPath); } catch { /* ignore */ }
    }
    if (!isAttachmentCache && !isLocalStaging && !isExplicitNodeDir) return true;
  }
  return false;
}

/**
 * Resolve a user-supplied path to a canonical path under an allowlisted root.
 * Does not open the file for reading — open+fstat+read is a separate same-fd step.
 */
export function resolveControlledUploadPath(
  rawPath: string,
  allowedRoots: string[],
  opts: { baseDir?: string } = {},
): { ok: true; canonicalPath: string } | ControlledUploadFail {
  if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) {
    return { ok: false, error: "path_required", message: "path is required" };
  }
  // LIVE NUL guard — must run before any fs syscall (adversarial finding #4).
  if (rawPath.includes("\0")) {
    return {
      ok: false,
      error: "path_nul",
      message: "path must not contain NUL bytes",
    };
  }
  const input = rawPath.trim();
  if (!input) {
    return { ok: false, error: "path_required", message: "path is required" };
  }
  // Note: NUL already rejected on rawPath above (must stay single live gate so
  // witnessed-red mutation that disables it is non-vacuous).

  const baseDir = opts.baseDir?.trim();
  const lookupPath = !isAbsolute(input) && baseDir
    ? `${baseDir.replace(/[\\/]+$/, "")}${sep}${input}`
    : input;

  try {
    if (lstatSync(lookupPath).isSymbolicLink()) {
      return { ok: false, error: "path_symlink", message: "symlink paths are not allowed for upload" };
    }
  } catch {
    return { ok: false, error: "path_not_found", message: "path does not exist or cannot be accessed" };
  }

  let fileReal: string;
  try {
    fileReal = realpathSync(lookupPath);
  } catch {
    return { ok: false, error: "path_not_found", message: "path does not exist or cannot be resolved" };
  }

  if (!isPathInsideAllowedRoots(fileReal, allowedRoots)) {
    return {
      ok: false,
      error: "path_untrusted",
      message: "path is outside this node's controlled upload roots (generated assets, attachment cache, or configured allowlist only)",
    };
  }

  if (hasInternalSymlinkInsideRoots(lookupPath, allowedRoots, baseDir)) {
    return { ok: false, error: "path_symlink", message: "symlink paths are not allowed for upload" };
  }

  return { ok: true, canonicalPath: fileReal };
}

export type ControlledFileBytes =
  | { ok: true; bytes: Buffer; size: number; canonicalPath: string }
  | ControlledUploadFail;

/**
 * Open → fstat(fd) → bounded read(fd) on the **same fd** (TOCTOU hard gate).
 * Uses O_NOFOLLOW when available so a symlink swap at open is rejected.
 * Never uses path-based readFileSync after the initial open.
 */
export function openFstatBoundedReadControlledFile(
  canonicalPath: string,
  allowedRoots: string[],
  maxBytes: number = CONTROLLED_UPLOAD_MAX_BYTES,
): ControlledFileBytes {
  // Re-assert allowlist on the path we are about to open (defense in depth).
  if (!isPathInsideAllowedRoots(canonicalPath, allowedRoots)) {
    return {
      ok: false,
      error: "path_untrusted",
      message: "path is outside this node's controlled upload roots",
    };
  }

  const flags =
    fsConstants.O_RDONLY
    | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0)
    | (typeof (fsConstants as any).O_CLOEXEC === "number" ? (fsConstants as any).O_CLOEXEC : 0);

  let fd: number;
  try {
    fd = openSync(canonicalPath, flags);
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    // Linux ELOOP / EINVAL when O_NOFOLLOW hits a symlink leaf
    if (e?.code === "ELOOP" || /symlink|ELOOP/i.test(msg)) {
      return { ok: false, error: "path_symlink", message: "symlink paths are not allowed for upload" };
    }
    return { ok: false, error: "path_not_found", message: "file could not be opened for upload" };
  }

  try {
    // Same-fd identity: prefer /proc/self/fd/N real target when available.
    try {
      const viaProc = readlinkSync(`/proc/self/fd/${fd}`);
      if (viaProc && !isPathInsideAllowedRoots(viaProc, allowedRoots)) {
        return {
          ok: false,
          error: "path_untrusted",
          message: "opened fd resolved outside controlled roots",
        };
      }
    } catch {
      /* non-Linux or restricted /proc — fstat + O_NOFOLLOW still apply */
    }

    const st = fstatSync(fd);
    if (st.isSymbolicLink?.() === true) {
      return { ok: false, error: "path_symlink", message: "symlink fd rejected" };
    }
    if (!st.isFile()) {
      return { ok: false, error: "path_not_regular", message: "path is not a regular file" };
    }
    if (typeof st.nlink === "number" && st.nlink > 1) {
      return { ok: false, error: "path_untrusted", message: "hardlink paths are not allowed for upload" };
    }
    if (st.size <= 0) {
      return { ok: false, error: "path_empty", message: "file is empty" };
    }
    // Pre-check from fstat — still enforce again during read in case of growth.
    if (st.size > maxBytes) {
      return {
        ok: false,
        error: "payload_too_large",
        message: `file exceeds ${maxBytes} byte limit (observed ${st.size})`,
      };
    }

    // Bounded read from the same fd only. Never allocate more than maxBytes.
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.alloc(Math.min(CONTROLLED_UPLOAD_READ_CHUNK, maxBytes));
    while (total < maxBytes) {
      const toRead = Math.min(chunk.length, maxBytes - total);
      let n: number;
      try {
        n = readSync(fd, chunk, 0, toRead, total);
      } catch {
        return { ok: false, error: "read_failed", message: "failed to read file for upload" };
      }
      if (n === 0) break;
      chunks.push(Buffer.from(chunk.subarray(0, n)));
      total += n;
      if (total > maxBytes) {
        return {
          ok: false,
          error: "payload_too_large",
          message: `file exceeds ${maxBytes} byte limit during read`,
        };
      }
    }
    // If we filled maxBytes, probe one more byte — file may have grown or lied.
    if (total >= maxBytes) {
      const probe = Buffer.alloc(1);
      let extra = 0;
      try {
        extra = readSync(fd, probe, 0, 1, total);
      } catch {
        extra = 0;
      }
      if (extra > 0) {
        return {
          ok: false,
          error: "payload_too_large",
          message: `file exceeds ${maxBytes} byte limit (extra bytes after cap)`,
        };
      }
    }
    if (total <= 0) {
      return { ok: false, error: "path_empty", message: "file is empty" };
    }
    return {
      ok: true,
      bytes: Buffer.concat(chunks, total),
      size: total,
      canonicalPath,
    };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Same-fd metadata probe for local-only delivery (zero full-file memory slurp).
 * Opens with O_NOFOLLOW, verifies regular non-empty file inside allowedRoots.
 */
function inspectControlledLocalOnlyFile(
  canonicalPath: string,
  allowedRoots: string[],
): { ok: true; size: number; canonicalPath: string } | ControlledUploadFail {
  if (!isPathInsideAllowedRoots(canonicalPath, allowedRoots)) {
    return {
      ok: false,
      error: "path_untrusted",
      message: "path is outside this node's controlled upload roots",
    };
  }
  const flags =
    fsConstants.O_RDONLY
    | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0)
    | (typeof (fsConstants as any).O_CLOEXEC === "number" ? (fsConstants as any).O_CLOEXEC : 0);
  let fd: number;
  try {
    fd = openSync(canonicalPath, flags);
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    if (e?.code === "ELOOP" || /symlink|ELOOP/i.test(msg)) {
      return { ok: false, error: "path_symlink", message: "symlink paths are not allowed for upload" };
    }
    return { ok: false, error: "path_not_found", message: "file could not be opened for upload" };
  }
  try {
    try {
      const viaProc = readlinkSync(`/proc/self/fd/${fd}`);
      if (viaProc && !isPathInsideAllowedRoots(viaProc, allowedRoots)) {
        return {
          ok: false,
          error: "path_untrusted",
          message: "opened fd resolved outside controlled roots",
        };
      }
    } catch { /* non-Linux or restricted /proc */ }
    const st = fstatSync(fd);
    if (st.isSymbolicLink?.() === true) {
      return { ok: false, error: "path_symlink", message: "symlink fd rejected" };
    }
    if (!st.isFile()) {
      return { ok: false, error: "path_not_regular", message: "path is not a regular file" };
    }
    if (typeof st.nlink === "number" && st.nlink > 1) {
      return { ok: false, error: "path_untrusted", message: "hardlink paths are not allowed for upload" };
    }
    if (st.size <= 0) {
      return { ok: false, error: "path_empty", message: "file is empty" };
    }
    if (st.size > LOCAL_ATTACHMENT_MAX_BYTES) {
      return {
        ok: false,
        error: "payload_too_large",
        message: `file exceeds ${LOCAL_ATTACHMENT_MAX_BYTES} byte local attachment limit (observed ${st.size})`,
      };
    }
    return { ok: true, size: st.size, canonicalPath };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Upload a controlled local file to Hub POST /api/upload.
 * Returns file_id + metadata for send_reply attachments.
 * When `deps.projectDir` is supplied and the file lives inside `projectDir`
 * (non-symlink, non-secret), attaches normalized POSIX `local_rel_path` (and
 * `local_node_id`), and allows `>maxBytes` or `localFileMode === "local_only"`
 * files to return `{ ok: true, local_only: true, local_rel_path, ... }` without
 * uploading to Hub.
 * Never falls back to sending a raw absolute path to the Hub.
 */
export async function uploadControlledLocalFile(
  rawPath: string,
  deps: ControlledUploadDeps,
  opts: { name?: string; mime?: string } = {},
): Promise<ControlledUploadResult> {
  if (!deps.hubUrl?.trim()) {
    return { ok: false, error: "hub_url_required", message: "hubUrl is required" };
  }
  if (!deps.authToken?.trim()) {
    return { ok: false, error: "auth_required", message: "auth token is required (token-bound node)" };
  }

  const projectDir = deps.projectDir?.trim() || undefined;
  const workspaceDir = deps.workspaceDir?.trim() || projectDir;
  const extraConfigured = deps.uploadAllowlist?.length
    ? resolveConfiguredUploadRoots(deps.uploadAllowlist, { workspaceDir, home: deps.home })
    : [];
  const baseRoots = deps.allowedRoots ?? defaultControlledUploadRoots({
    home: deps.home,
    alias: deps.alias,
    nodeDir: deps.nodeDir,
    workspaceDir,
    configuredRoots: deps.uploadAllowlist,
  });
  const roots = extraConfigured.length > 0 && deps.allowedRoots
    ? [...baseRoots, ...extraConfigured.filter((r) => !baseRoots.includes(r))]
    : baseRoots;

  // NUL / symlink / allowlist resolve first (no open yet).
  const resolved = resolveControlledUploadPath(rawPath, roots, { baseDir: workspaceDir });
  if (!resolved.ok) return resolved;

  // #6012 + #6388 — Credential & sensitive file denylist hard gate (enforced even inside allowlisted dirs).
  if (isControlledUploadSensitivePath(resolved.canonicalPath, roots, { nodeDir: deps.nodeDir })) {
    return {
      ok: false,
      error: "path_untrusted",
      message: "credential or protected file cannot be exposed as an attachment",
    };
  }

  const localInfo = projectDir ? computeOutboundLocalRelPath(resolved.canonicalPath, projectDir) : null;
  if (localInfo && !localInfo.ok && localInfo.reason === "secret") {
    return {
      ok: false,
      error: "path_untrusted",
      message: "credential or protected file cannot be exposed as an attachment",
    };
  }
  if (localInfo && !localInfo.ok && localInfo.reason === "hardlink") {
    return {
      ok: false,
      error: "path_untrusted",
      message: "hardlink paths are not allowed for upload",
    };
  }
  const nodeId = deps.nodeId?.trim() || undefined;
  // Blocker #9 — Only emit local_rel_path / local_only when bound to a real non-empty nodeId.
  const localRelPath = localInfo?.ok && nodeId ? localInfo.relPath : undefined;
  const localMeta = localRelPath && nodeId
    ? {
        local_rel_path: localRelPath,
        local_node_id: nodeId,
      }
    : {};

  const maxBytes = deps.maxBytes ?? CONTROLLED_UPLOAD_MAX_BYTES;
  const name = normalizeUploadName(opts.name ?? basename(resolved.canonicalPath));
  const mime = (opts.mime && opts.mime.slice(0, 100)) || sniffMime(name);

  // Pure local-only mode for files inside projectDir: skip Hub upload completely.
  if (deps.localFileMode === "local_only" && localRelPath) {
    const meta = inspectControlledLocalOnlyFile(resolved.canonicalPath, roots);
    if (!meta.ok) return meta;
    return {
      ok: true,
      name,
      mime,
      size: meta.size,
      ...localMeta,
      local_only: true,
    };
  }

  // Same-fd fstat + bounded read (closes TOCTOU + full-slurp findings).
  const file = openFstatBoundedReadControlledFile(
    resolved.canonicalPath,
    roots,
    maxBytes,
  );
  if (!file.ok) {
    // >12 MiB file inside projectDir: deliver as local_only instead of failing payload_too_large.
    if (file.error === "payload_too_large" && localRelPath) {
      const meta = inspectControlledLocalOnlyFile(resolved.canonicalPath, roots);
      if (!meta.ok) return meta;
      return {
        ok: true,
        name,
        mime,
        size: meta.size,
        ...localMeta,
        local_only: true,
      };
    }
    return file;
  }

  const uploaded = await uploadBufferViaStorageRelay({
    hubUrl: deps.hubUrl,
    authToken: deps.authToken,
    bytes: new Uint8Array(file.bytes),
    name,
    mime,
    fetch: deps.fetch,
  });
  if (!uploaded.ok) return uploaded;

  return {
    ok: true,
    file_id: uploaded.file_id,
    name: normalizeUploadName(uploaded.name, name),
    mime: uploaded.mime,
    size: uploaded.size,
    url: uploaded.url,
    ...localMeta,
  };
}
