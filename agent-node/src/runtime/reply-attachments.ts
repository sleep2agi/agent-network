/**
 * #5916 — Built-in reply attachment processor for agent-node.
 *
 * Unified outbound attachment pipeline before `send_reply`:
 *   1. `/api/files/<id>` references (Markdown links/images, exact inline-code
 *      `/api/files/<id>`, bare relative paths bounded by whitespace/line edge/CJK
 *      punctuation, and bare same-origin Hub HTTP URLs) → deduplicated Hub metadata
 *      lookup (`GET /api/files/:id/direct` with `redirect:"manual"`, legacy HEAD
 *      fallback) bounded by a 2s hard budget; failures degrade silently to plain text.
 *      Rewrites relative/Markdown refs to `[name](/api/files/<id>)`; bare full HTTP
 *      URLs attach metadata without rewriting text.
 *   2. Local file paths (Markdown link/image syntax `[name](path)` / `![name](path)`
 *      ONLY; inline code and bare text are never auto-uploaded) → validated against
 *      allowed roots, unconditional sensitive-path hard deny-list, `nodeDir` /
 *      `configFilePath` denial, Windows ADS / trailing dot-space / `realpathSync.native`
 *      checks, symlink & hardlink (`fstat.nlink > 1`) rejection, and uploaded with
 *      a 120s timeout + Hub-probed size limit. Failed local links are annotated inline
 *      in main's `label(文件未上传:原因;路径 ...)` format (denied sensitive paths use
 *      a generic `出于安全没有上传` reason without disclosing rule details).
 *   3. Extensionless filenames are completed from MIME (local extensionless files
 *      sniff magic bytes / UTF-8 JSON/text before upload).
 *   4. Zero config, zero new tools, zero prompt changes; plain-text replies take the
 *      0ms / 0-I/O fast path; attachment-rejected `send_reply` retries once with the
 *      original text without auto-attachments so replies are never dropped.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTROLLED_UPLOAD_MAX_BYTES,
  CONTROLLED_UPLOAD_READ_CHUNK,
  defaultControlledUploadRoots,
  normalizeUploadName,
} from "../controlled-upload";
import { uploadBufferViaStorageRelay } from "./direct-storage";
import { decodeLinkPath, mimeFor, normalizeWin32Path } from "./reply-file-links";

/** Hard total latency budget for `/api/files/<id>` metadata lookups only. */
export const REPLY_ATTACHMENTS_META_BUDGET_MS = 2_000;
/** Legacy alias kept for compatibility. */
export const REPLY_ATTACHMENTS_BUDGET_MS = REPLY_ATTACHMENTS_META_BUDGET_MS;
/** Per-file upload timeout matching main's 120s upload path. */
export const REPLY_ATTACHMENTS_UPLOAD_TIMEOUT_MS = 120_000;
/** Max succeeded local file uploads per reply (failed links do not consume quota). */
export const REPLY_ATTACHMENTS_MAX_COUNT = 6;
/** Max link scan cap matching #3820/#3821. */
export const REPLY_ATTACHMENTS_MAX_SCAN = 50;
/** Fallback single-file size cap when Hub storage limit is not probed. */
export const REPLY_ATTACHMENTS_MAX_BYTES = CONTROLLED_UPLOAD_MAX_BYTES;
/** Hub `validateAttachments` hard array cap. */
export const HUB_MAX_ATTACHMENTS = 20;
/** Hub `validateAttachments` max `size` field ceiling (`MAX_REMOTE_UPLOAD_BYTES`). */
export const HUB_ATTACHMENT_MAX_SIZE_BYTES = 500 * 1024 * 1024;
/** Hard text byte cap above which attachment scanning is skipped completely to protect heartbeat/latency. */
export const REPLY_ATTACHMENTS_MAX_TEXT_BYTES = 256 * 1024;

const FILE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SAFE_EXT_RE = /\.[A-Za-z0-9]{1,16}$/;
const TOKEN_WORD_RE = /(?:^|[_\-.])tokens?(?=$|[_\-.0-9])/i;
const BARE_BOUNDARY_RE = /[\s，。、；：！？「」『』【】（）《》〈〉]/;

export interface ReplyFileAttachment {
  type: "file";
  file_id: string;
  name: string;
  mime: string;
  size?: number;
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "image/heic": ".heic",
  "image/avif": ".avif",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/json": ".json",
  "application/xml": ".xml",
  "text/xml": ".xml",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
};

const EXTRA_EXT_TO_MIME: Record<string, string> = {
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".xml": "application/xml",
  ".gz": "application/gzip",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
  ".log": "text/plain",
  ".yaml": "text/plain",
  ".yml": "text/plain",
};

/** Extensions permitted inside the 3 media/cache dot-roots (`~/.grok/images`, `~/.grok/sessions`, `~/.anet/cache/attachments`). */
const MEDIA_AND_PDF_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".heic", ".heif", ".avif", ".ico", ".tif", ".tiff",
  ".mp4", ".webm", ".mov", ".m4v", ".mkv", ".avi",
  ".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus",
  ".pdf",
]);

export function normalizeMime(mime: string | undefined | null): string {
  if (!mime || typeof mime !== "string") return "application/octet-stream";
  const base = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return base ? base.slice(0, 100) : "application/octet-stream";
}

export function extForMime(mime: string | undefined | null): string {
  return MIME_TO_EXT[normalizeMime(mime)] ?? "";
}

/**
 * Ensure filename has a safe extension; when missing, append one inferred from MIME.
 * Unknown/generic MIME (`application/octet-stream`) leaves the filename unchanged.
 */
export function ensureFilenameExtension(
  rawName: string | undefined | null,
  mime?: string | null,
  fallbackStem = "file",
): string {
  const safeFallback = normalizeUploadName(fallbackStem, "file");
  const cleaned = normalizeUploadName(rawName, safeFallback);
  const dotIdx = cleaned.lastIndexOf(".");
  const hasExt = dotIdx > 0 && SAFE_EXT_RE.test(cleaned.slice(dotIdx));
  if (hasExt) return cleaned;
  const ext = extForMime(mime);
  if (!ext) return cleaned;
  const maxStem = Math.max(1, 255 - ext.length);
  return `${cleaned.slice(0, maxStem)}${ext}`;
}

/**
 * Sniff MIME from filename extension first; for extensionless files inspect magic bytes
 * (PNG/JPEG/GIF/WebP/BMP/PDF/ZIP/GZIP/MP4/SVG/HTML/JSON/UTF-8 text).
 */
export function sniffMimeFromBytes(bytes: Uint8Array, name?: string): string {
  if (name) {
    const ext = extname(name).toLowerCase();
    if (ext) {
      const fromLinks = mimeFor(name);
      if (fromLinks !== "application/octet-stream") return fromLinks;
      if (EXTRA_EXT_TO_MIME[ext]) return EXTRA_EXT_TO_MIME[ext];
    }
  }
  if (bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.byteLength >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return "image/gif";
  }
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  if (bytes.byteLength >= 14 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (bytes.byteLength >= 5
    && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return "application/pdf";
  }
  if (bytes.byteLength >= 4
    && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return "application/zip";
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return "application/gzip";
  }
  if (bytes.byteLength >= 8
    && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return "video/mp4";
  }
  const sample = bytes.subarray(0, Math.min(bytes.byteLength, 4096));
  if (sample.byteLength > 0 && !sample.includes(0)) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(sample);
      let controlCount = 0;
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) controlCount++;
      }
      if (controlCount / text.length < 0.05) {
        const trimmed = text.trimStart();
        const lower = trimmed.slice(0, 64).toLowerCase();
        if (lower.startsWith("<svg")) return "image/svg+xml";
        if (lower.startsWith("<!doctype html") || lower.startsWith("<html")) return "text/html";
        if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && bytes.byteLength <= 65_536) {
          try {
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
            return "application/json";
          } catch { /* fall through to text/plain */ }
        }
        return "text/plain";
      }
    } catch { /* binary */ }
  }
  return "application/octet-stream";
}

/** Use `realpathSync.native` when available (expands Windows 8.3 short names). */
export function canonicalizeRealPath(filePath: string): string {
  const nativeFn = (realpathSync as typeof realpathSync & { native?: (p: string) => string }).native;
  return typeof nativeFn === "function" ? nativeFn(filePath) : realpathSync(filePath);
}

/**
 * Windows-specific path hygiene:
 * - Reject Alternate Data Streams (`:` anywhere outside the leading drive letter `C:`).
 * - Reject any path segment ending with `.` or space (Windows strips trailing dots/spaces).
 */
export function hasUnsafeWindowsPath(filePath: string, isWin: boolean = process.platform === "win32"): boolean {
  if (!isWin || !filePath) return false;
  const remainder = filePath.replace(/^\/?[A-Za-z]:/, "");
  if (remainder.includes(":")) return true;
  for (const seg of remainder.split(/[\\/]+/)) {
    if (!seg || seg === "." || seg === "..") continue;
    if (/[. ]$/.test(seg)) return true;
  }
  return false;
}

export function defaultMediaOnlyRoots(home: string = homedir()): string[] {
  return [
    join(home, ".grok", "images"),
    join(home, ".grok", "sessions"),
    join(home, ".anet", "cache", "attachments"),
  ];
}

export function resolveBuiltinUploadRoots(opts: {
  cwd?: string;
  home?: string;
  alias?: string;
  env?: NodeJS.ProcessEnv;
  /** `true` for cli.ts `sendReply` / late replies (keeps cwd + homedir); `false` for MCP `send_reply`. */
  includeHome?: boolean;
} = {}): string[] {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homedir();
  // Intentionally omit `nodeDir` here (nodeDir is unconditionally hard-denied anyway).
  const controlled = defaultControlledUploadRoots({
    home,
    alias: opts.alias,
    cwd,
    env: opts.env,
  });
  const candidates = opts.includeHome ? [cwd, home, ...controlled] : [cwd, ...controlled];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of candidates) {
    const trimmed = r?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export type SafeLocalFileError =
  | "invalid_path"
  | "sensitive_denied"
  | "not_found"
  | "symlink"
  | "hardlink"
  | "outside_roots"
  | "disallowed_ext"
  | "not_regular"
  | "empty"
  | "too_large"
  | "read_failed";

export type SafeLocalFileRead =
  | { ok: true; bytes: Buffer; size: number; realPath: string; name: string; mime: string }
  | { ok: false; error: SafeLocalFileError; message: string };

const DENIED_PATH_SEGMENTS = new Set([".anet", ".git", ".ssh", ".gnupg", "appdata"]);
const DENIED_SEGMENT_SUBSTRINGS = ["secret", "credential", "password", "passwd", "apikey"];
const DENIED_BASENAMES = new Set([
  "node-secrets.json",
  "scoped-secrets.json",
  "auth.json",
  "wallet.dat",
  "kubeconfig",
  "passwd",
]);
const DENIED_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx", ".ppk", ".db"];

/**
 * Structural path-segment deny check applied across the ENTIRE path (except for the
 * 3 media/cache dot-roots where dot-prefixed segments are checked strictly below the root):
 * `.anet`, `.git`, `.ssh`, `.gnupg`, `AppData`, `Library/Keychains`, and any `.`-prefixed segment.
 */
export function hasDeniedWholePathSegment(filePath: string): boolean {
  if (!filePath || typeof filePath !== "string") return true;
  const cleaned = filePath.replace(/^\/?[A-Za-z]:/, "");
  const segments = cleaned.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return true;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const lower = seg.toLowerCase();
    if (DENIED_PATH_SEGMENTS.has(lower)) return true;
    if (seg.startsWith(".")) return true;
    if (lower === "library" && segments[i + 1]?.toLowerCase() === "keychains") return true;
  }
  return false;
}

/**
 * Word-segment & sensitive-basename deny check applied ONLY below the matched root
 * (so a working directory named `token-service` or `password-manager` is not mis-blocked):
 * - Per-segment: `*secret*`, `*credential*`, `*password*`, `*passwd*`, `*apikey*`,
 *   word-boundary `token`/`tokens`/`*_token*`/`*-token*` (does NOT flag `tokenizer.md`).
 * - Basename: `*.env` (`.env*`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`,
 *   `*.kdbx`, `*.ppk`, `*.db`, `*.sqlite*`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`,
 *   `service-account*.json`, `node-secrets.json`, `scoped-secrets.json`,
 *   `auth.json`, `wallet.dat`, `kubeconfig`, `passwd`, `.anet/.../config.json`.
 */
export function hasDeniedRelativePath(relPath: string): boolean {
  if (!relPath || typeof relPath !== "string") return true;
  const cleaned = relPath.replace(/^\/?[A-Za-z]:/, "");
  const segments = cleaned.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return true;

  let underAnet = false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const lower = seg.toLowerCase();
    if (lower === ".anet") underAnet = true;
    for (const sub of DENIED_SEGMENT_SUBSTRINGS) {
      if (lower.includes(sub)) return true;
    }
    if (TOKEN_WORD_RE.test(seg)) return true;
  }

  const base = segments[segments.length - 1]!.toLowerCase();
  if (DENIED_BASENAMES.has(base)) return true;
  if (underAnet && base === "config.json") return true;
  if (base === ".env" || base.endsWith(".env") || /\.env\.[^/\\]+$/.test(base)) return true;
  for (const ext of DENIED_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }
  if (/\.sqlite(?:[^/\\]*)$/i.test(base)) return true;
  if (base.startsWith("id_rsa") || base.startsWith("id_ed25519") || base.startsWith("id_ecdsa")) return true;
  if (/^service-account.*\.json$/i.test(base)) return true;
  return false;
}

/**
 * Unconditional hard deny-list check for a path (whole-path structural check + word/basename check).
 * Inside `readSafeLocalFile`, word/basename rules are scoped strictly below the matched root via
 * `isSensitiveDeniedForMatch` so a cwd named `token-service` or `password-manager` is allowed.
 */
export function isSensitiveDeniedPath(filePath: string): boolean {
  return hasDeniedWholePathSegment(filePath) || hasDeniedRelativePath(filePath);
}

function isSensitiveDeniedForMatch(fullPath: string, relBelowRoot: string, isMediaOnly: boolean): boolean {
  const wholeDenied = isMediaOnly
    ? hasDeniedWholePathSegment(relBelowRoot)
    : hasDeniedWholePathSegment(fullPath);
  if (wholeDenied) return true;
  return hasDeniedRelativePath(relBelowRoot);
}

function normCompare(p: string, isWin: boolean): string {
  return isWin ? p.toLowerCase() : p;
}

function isSameOrInsideDir(candidate: string, dir: string, isWin: boolean): boolean {
  const c = normCompare(candidate, isWin);
  const d = normCompare(dir, isWin);
  if (c === d) return true;
  const rel = relative(d, c);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isStrictlyInsideRoot(candidate: string, root: string, isWin: boolean): boolean {
  const c = normCompare(candidate, isWin);
  const r = normCompare(root, isWin);
  const rel = relative(r, c);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Check that no path component strictly below `baseRoot` down to `fullPath` is a symlink. */
function hasSymlinkComponentBelowRoot(fullPath: string, baseRoot: string): boolean {
  const rel = relative(baseRoot, fullPath);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return true;
  const parts = rel.split(sep).filter(Boolean);
  let cur = baseRoot;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function collectResolvedPaths(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const out = new Set<string>();
  const abs = resolve(raw.trim());
  out.add(abs);
  try { out.add(canonicalizeRealPath(abs)); } catch { /* may not exist yet */ }
  return [...out];
}

function isUnderDeniedTargets(
  candidate: string,
  deniedDirs: readonly string[],
  deniedFiles: readonly string[],
  isWin: boolean,
): boolean {
  for (const d of deniedDirs) {
    if (isSameOrInsideDir(candidate, d, isWin)) return true;
  }
  const cNorm = normCompare(candidate, isWin);
  for (const f of deniedFiles) {
    if (cNorm === normCompare(f, isWin)) return true;
  }
  return false;
}

function formatTooLargeReason(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) return `超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`;
  return `超过 ${maxBytes} 字节上限`;
}

export interface ReadSafeLocalFileOptions {
  home?: string;
  nodeDir?: string;
  configFilePath?: string;
  mediaOnlyRoots?: readonly string[];
  windows?: boolean;
  /** Internal test seam to simulate `/proc/self/fd/<fd>` resolution after open. */
  _readFdPath?: (fd: number) => string | null;
}

/**
 * Shared security validation run on BOTH pre-open `realPath` AND post-open
 * `/proc/self/fd/<fd>` (`viaProc`) to close intermediate-directory swap TOCTOU.
 */
export function validateOpenedRealPath(
  candidatePath: string,
  matchedRoot: { real: string; isMediaOnly: boolean },
  opts: {
    deniedDirs: readonly string[];
    deniedFiles: readonly string[];
    isWin: boolean;
  },
): { ok: true } | { ok: false; error: SafeLocalFileError; message: string } {
  if (hasUnsafeWindowsPath(candidatePath, opts.isWin)
    || isUnderDeniedTargets(candidatePath, opts.deniedDirs, opts.deniedFiles, opts.isWin)) {
    return { ok: false, error: "sensitive_denied", message: "出于安全没有上传" };
  }
  if (!isStrictlyInsideRoot(candidatePath, matchedRoot.real, opts.isWin)) {
    return { ok: false, error: "outside_roots", message: "不在允许的目录内" };
  }
  const rel = relative(matchedRoot.real, candidatePath);
  if (isSensitiveDeniedForMatch(candidatePath, rel, matchedRoot.isMediaOnly)) {
    return { ok: false, error: "sensitive_denied", message: "出于安全没有上传" };
  }
  if (matchedRoot.isMediaOnly) {
    const ext = extname(candidatePath).toLowerCase();
    if (!MEDIA_AND_PDF_EXTS.has(ext)) {
      return { ok: false, error: "disallowed_ext", message: "文件类型不允许" };
    }
  }
  return { ok: true };
}

/**
 * Strictly validate and read a local file inside `allowedRoots`:
 * - Unconditionally denies `nodeDir` (raw + realpath), `configFilePath` (raw + realpath),
 *   sensitive/secret/dotfile paths, Windows ADS & trailing dot/space.
 * - For the 3 media/cache roots (`~/.grok/images`, `~/.grok/sessions`, `~/.anet/cache/attachments`),
 *   dot-dir checks apply only below the root and only image/video/audio/PDF extensions are allowed.
 * - Rejects symlinks (leaf + intermediate + `O_NOFOLLOW`) and hard links (`fstat.nlink > 1`).
 * - Same-fd `openSync(O_NOFOLLOW)` → `fstatSync(fd)` → bounded `readSync(fd)`.
 */
export function readSafeLocalFile(
  rawPath: string,
  allowedRoots: readonly string[],
  maxBytes: number = REPLY_ATTACHMENTS_MAX_BYTES,
  opts: ReadSafeLocalFileOptions = {},
): SafeLocalFileRead {
  const isWin = opts.windows ?? (process.platform === "win32");
  if (!rawPath || typeof rawPath !== "string" || rawPath.includes("\0")) {
    return { ok: false, error: "invalid_path", message: "路径无效" };
  }
  const trimmed = rawPath.trim();
  if (!trimmed || !(isWin ? win32 : posix).isAbsolute(trimmed)) {
    return { ok: false, error: "invalid_path", message: "路径无效" };
  }
  if (hasUnsafeWindowsPath(trimmed, isWin)) {
    return { ok: false, error: "sensitive_denied", message: "出于安全没有上传" };
  }

  const absPath = resolve(trimmed);
  if (hasUnsafeWindowsPath(absPath, isWin)) {
    return { ok: false, error: "sensitive_denied", message: "出于安全没有上传" };
  }

  // Unconditional nodeDir & configFilePath denial (independent of directory name).
  const deniedDirs = collectResolvedPaths(opts.nodeDir);
  const deniedFiles = collectResolvedPaths(opts.configFilePath);
  if (isUnderDeniedTargets(absPath, deniedDirs, deniedFiles, isWin)) {
    return { ok: false, error: "sensitive_denied", message: "出于安全没有上传" };
  }

  const mediaRootsRaw = opts.mediaOnlyRoots ?? defaultMediaOnlyRoots(opts.home);
  const resolvedMediaRoots: Array<{ raw: string; real: string }> = [];
  for (const mr of mediaRootsRaw) {
    if (!mr) continue;
    const rawAbs = resolve(mr);
    let real = rawAbs;
    try { real = canonicalizeRealPath(rawAbs); } catch { /* root may not exist */ }
    resolvedMediaRoots.push({ raw: rawAbs, real });
  }

  const allowedSet = new Set<string>();
  const resolvedAllowed: Array<{ raw: string; real: string; isMediaOnly: boolean }> = [];
  for (const r of allowedRoots) {
    if (!r) continue;
    try {
      const rootAbs = resolve(r);
      const rootReal = canonicalizeRealPath(rootAbs);
      const key = normCompare(rootReal, isWin);
      if (allowedSet.has(key)) continue;
      allowedSet.add(key);
      const isMediaOnly = resolvedMediaRoots.some((mr) => isSameOrInsideDir(rootReal, mr.real, isWin));
      resolvedAllowed.push({ raw: rootAbs, real: rootReal, isMediaOnly });
    } catch {
      /* ignore non-existent roots */
    }
  }
  // Check media-only roots BEFORE broader roots (like homedir) so `~/.grok/images/a.png`
  // matches `~/.grok/images` rather than `homedir`.
  resolvedAllowed.sort((a, b) => Number(b.isMediaOnly) - Number(a.isMediaOnly) || b.real.length - a.real.length);

  // Pre-stat sensitive check so sensitive non-existent paths never act as an existence oracle,
  // while scoping word rules (secret/credential/password/passwd/apikey/token) strictly below the matched root.
  const preMatch = resolvedAllowed.find((r) =>
    isStrictlyInsideRoot(absPath, r.raw, isWin) || isStrictlyInsideRoot(absPath, r.real, isWin));
  if (preMatch) {
    const base = isStrictlyInsideRoot(absPath, preMatch.raw, isWin) ? preMatch.raw : preMatch.real;
    const preRel = relative(base, absPath);
    if (isSensitiveDeniedForMatch(absPath, preRel, preMatch.isMediaOnly)) {
      return { ok: false, error: "sensitive_denied", message: "出于安全没有上传" };
    }
  } else if (hasDeniedWholePathSegment(trimmed) || hasDeniedWholePathSegment(absPath) || isSensitiveDeniedPath(absPath)) {
    return { ok: false, error: "sensitive_denied", message: "出于安全没有上传" };
  }

  let leafStat;
  try {
    leafStat = lstatSync(absPath);
  } catch {
    return { ok: false, error: "not_found", message: "文件不存在" };
  }
  if (leafStat.isSymbolicLink()) {
    return { ok: false, error: "symlink", message: "不允许软链接" };
  }
  if (!leafStat.isFile()) {
    return { ok: false, error: "not_regular", message: "不是普通文件" };
  }
  if (typeof leafStat.nlink === "number" && leafStat.nlink > 1) {
    return { ok: false, error: "hardlink", message: "不允许硬链接" };
  }
  if (leafStat.size <= 0) {
    return { ok: false, error: "empty", message: "空文件" };
  }
  if (leafStat.size > maxBytes) {
    return { ok: false, error: "too_large", message: formatTooLargeReason(maxBytes) };
  }

  let realPath: string;
  try {
    realPath = canonicalizeRealPath(absPath);
  } catch {
    return { ok: false, error: "not_found", message: "文件不存在" };
  }
  if (hasUnsafeWindowsPath(realPath, isWin) || isUnderDeniedTargets(realPath, deniedDirs, deniedFiles, isWin)) {
    return { ok: false, error: "sensitive_denied", message: "出于安全没有上传" };
  }

  const matchedRoot = resolvedAllowed.find((r) => isStrictlyInsideRoot(realPath, r.real, isWin));
  if (!matchedRoot) {
    return { ok: false, error: "outside_roots", message: "不在允许的目录内" };
  }

  // Reject symlink directories anywhere below the matched root (and external symlinks into root).
  const checkBase = isStrictlyInsideRoot(absPath, matchedRoot.raw, isWin)
    ? matchedRoot.raw
    : isStrictlyInsideRoot(absPath, matchedRoot.real, isWin)
      ? matchedRoot.real
      : null;
  if (!checkBase || hasSymlinkComponentBelowRoot(absPath, checkBase)) {
    return { ok: false, error: "symlink", message: "不允许软链接" };
  }

  const preOpenCheck = validateOpenedRealPath(realPath, matchedRoot, { deniedDirs, deniedFiles, isWin });
  if (!preOpenCheck.ok) return preOpenCheck;

  // Same-fd O_NOFOLLOW + fstat(fd) (including nlink > 1 hardlink gate) + post-open viaProc re-check + bounded read.
  const openFlags =
    fsConstants.O_RDONLY
    | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0)
    | (typeof (fsConstants as any).O_CLOEXEC === "number" ? (fsConstants as any).O_CLOEXEC : 0);

  let fd: number;
  try {
    fd = openSync(realPath, openFlags);
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    if (e?.code === "ELOOP" || /symlink|ELOOP/i.test(msg)) {
      return { ok: false, error: "symlink", message: "不允许软链接" };
    }
    return { ok: false, error: "not_found", message: "文件不存在" };
  }

  try {
    let viaProc: string | null = null;
    try {
      viaProc = opts._readFdPath ? opts._readFdPath(fd) : readlinkSync(`/proc/self/fd/${fd}`);
    } catch { /* non-Linux or restricted /proc */ }
    if (viaProc) {
      const postOpenCheck = validateOpenedRealPath(viaProc, matchedRoot, { deniedDirs, deniedFiles, isWin });
      if (!postOpenCheck.ok) return postOpenCheck;
    }

    const st = fstatSync(fd);
    if ((st as any).isSymbolicLink?.() === true) {
      return { ok: false, error: "symlink", message: "不允许软链接" };
    }
    if (!st.isFile()) {
      return { ok: false, error: "not_regular", message: "不是普通文件" };
    }
    if (typeof st.nlink === "number" && st.nlink > 1) {
      return { ok: false, error: "hardlink", message: "不允许硬链接" };
    }
    if (st.size <= 0) {
      return { ok: false, error: "empty", message: "空文件" };
    }
    if (st.size > maxBytes) {
      return { ok: false, error: "too_large", message: formatTooLargeReason(maxBytes) };
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.alloc(Math.min(CONTROLLED_UPLOAD_READ_CHUNK, maxBytes));
    while (total < maxBytes) {
      const toRead = Math.min(chunk.length, maxBytes - total);
      let n: number;
      try {
        n = readSync(fd, chunk, 0, toRead, total);
      } catch {
        return { ok: false, error: "read_failed", message: "无法读取" };
      }
      if (n === 0) break;
      chunks.push(Buffer.from(chunk.subarray(0, n)));
      total += n;
    }
    if (total >= maxBytes) {
      const probe = Buffer.alloc(1);
      let extra = 0;
      try { extra = readSync(fd, probe, 0, 1, total); } catch { extra = 0; }
      if (extra > 0) {
        return { ok: false, error: "too_large", message: formatTooLargeReason(maxBytes) };
      }
    }
    if (total <= 0) {
      return { ok: false, error: "empty", message: "空文件" };
    }

    const bytes = Buffer.concat(chunks, total);
    const rawName = basename(realPath);
    const mime = sniffMimeFromBytes(bytes, rawName);
    const name = ensureFilenameExtension(rawName, mime);
    return { ok: true, bytes, size: total, realPath, name, mime };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

export type ReplyTokenMatch =
  | {
    kind: "hub_file";
    start: number;
    end: number;
    raw: string;
    fileId: string;
    label?: string;
    isImage?: boolean;
    /** `true` for bare full `http(s)://` URLs: attach metadata ONLY, never rewrite text. */
    noRewrite?: boolean;
  }
  | {
    kind: "local_path";
    start: number;
    end: number;
    raw: string;
    path: string;
    label?: string;
    isImage?: boolean;
  };

function hubOriginOf(hubUrl?: string): string | null {
  if (!hubUrl) return null;
  try { return new URL(hubUrl).origin.toLowerCase(); } catch { return null; }
}

/** Extract a Hub file_id if `target` is `/api/files/<id>` or `${hubOrigin}/api/files/<id>` (optional `?query`). */
export function extractHubFileId(target: string, hubUrl?: string): { fileId: string; isFullUrl: boolean } | null {
  const trimmed = target.trim();
  let pathPart: string | null = null;
  let isFullUrl = false;
  if (trimmed.startsWith("/api/files/")) {
    pathPart = trimmed;
  } else if (/^https?:\/\//i.test(trimmed)) {
    const expectedOrigin = hubOriginOf(hubUrl);
    if (!expectedOrigin) return null;
    try {
      const u = new URL(trimmed);
      if (u.origin.toLowerCase() !== expectedOrigin) return null;
      pathPart = `${u.pathname}${u.search}`;
      isFullUrl = true;
    } catch {
      return null;
    }
  }
  if (!pathPart) return null;
  const m = /^\/api\/files\/([A-Za-z0-9_-]{8,64})(?:\?[^#\s]*)?$/.exec(pathPart);
  if (!m) return null;
  const id = m[1];
  return FILE_ID_RE.test(id) ? { fileId: id, isFullUrl } : null;
}

function parseLocalTarget(target: string, windows: boolean): string | null {
  let path: string | null = null;
  const win = normalizeWin32Path(target, windows ? "win32" : process.platform);
  if (win) path = decodeLinkPath(win);
  else if (/^file:\/\/\/[^/\\]/i.test(target)) {
    try { path = fileURLToPath(target, { windows }); } catch { return null; }
    if (windows) path = normalizeWin32Path(path, "win32") ?? path;
  } else if (windows ? /^[a-z]:[/\\]/i.test(target) : target.startsWith("/") && !target.startsWith("/api/") && !target.startsWith("//")) {
    path = decodeLinkPath(target);
  }
  if (!path || path.includes("\0") || !(windows ? win32 : posix).isAbsolute(path)) return null;
  return path;
}

/** Fast check whether UTF-8 byte length exceeds `REPLY_ATTACHMENTS_MAX_TEXT_BYTES` (256 KiB). */
export function exceedsTextScanLimit(text: string, maxTextBytes: number = REPLY_ATTACHMENTS_MAX_TEXT_BYTES): number | null {
  if (text.length > maxTextBytes) return Buffer.byteLength(text, "utf8");
  if (text.length * 3 <= maxTextBytes) return null;
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes > maxTextBytes ? bytes : null;
}

interface ParsedLinePrefix {
  quoteDepth: number;
  posAfterQuotes: number;
  firstNonSpace: number;
  indentAfterQuotes: number;
  isBlankAfterQuotes: boolean;
  hasListMarker: boolean;
  contentIndent: number;
  contentPos: number;
}

/** Hand-written O(line.length) prefix parser (no nested-quantifier regex). */
function parseLinePrefix(line: string): ParsedLinePrefix {
  const n = line.length;
  let pos = 0;
  let quoteDepth = 0;

  // 1. Count blockquote markers `>` with optional surrounding spaces/tabs.
  while (pos < n) {
    let p = pos;
    while (p < n && (line[p] === " " || line[p] === "\t")) p += 1;
    if (p < n && line[p] === ">") {
      quoteDepth += 1;
      pos = p + 1;
      // Optional single space/tab right after `>` belongs to the blockquote marker.
      if (pos < n && (line[pos] === " " || line[pos] === "\t")) pos += 1;
      continue;
    }
    break;
  }
  const posAfterQuotes = pos;

  // 2. Measure indentation after blockquote prefix (4-column tab stops per CommonMark).
  let p = posAfterQuotes;
  let indentAfterQuotes = 0;
  while (p < n && (line[p] === " " || line[p] === "\t")) {
    indentAfterQuotes += line[p] === "\t" ? (4 - (indentAfterQuotes % 4)) : 1;
    p += 1;
  }
  const firstNonSpace = p;
  const isBlankAfterQuotes = firstNonSpace >= n;

  // 3. Detect bullet (`-`/`*`/`+` + space/tab) or ordered (`1.`/`1)` + space/tab) list marker.
  let hasListMarker = false;
  let contentPos = firstNonSpace;
  let contentIndent = indentAfterQuotes;
  if (!isBlankAfterQuotes) {
    const ch = line[firstNonSpace]!;
    let afterMarker = -1;
    let markerCols = 0;
    if ((ch === "-" || ch === "*" || ch === "+")
      && firstNonSpace + 1 < n
      && (line[firstNonSpace + 1] === " " || line[firstNonSpace + 1] === "\t")) {
      afterMarker = firstNonSpace + 1;
      markerCols = 1;
    } else if (ch >= "0" && ch <= "9") {
      let d = firstNonSpace;
      while (d < n && d - firstNonSpace < 9 && line[d]! >= "0" && line[d]! <= "9") d += 1;
      if (d > firstNonSpace
        && d < n
        && (line[d] === "." || line[d] === ")")
        && d + 1 < n
        && (line[d + 1] === " " || line[d + 1] === "\t")) {
        afterMarker = d + 1;
        markerCols = d - firstNonSpace + 1;
      }
    }
    if (afterMarker !== -1) {
      hasListMarker = true;
      let q = afterMarker;
      let col = indentAfterQuotes + markerCols;
      while (q < n && (line[q] === " " || line[q] === "\t")) {
        col += line[q] === "\t" ? (4 - (col % 4)) : 1;
        q += 1;
      }
      contentPos = q;
      contentIndent = col;
    }
  }

  return {
    quoteDepth,
    posAfterQuotes,
    firstNonSpace,
    indentAfterQuotes,
    isBlankAfterQuotes,
    hasListMarker,
    contentIndent,
    contentPos,
  };
}

function parseOpeningFence(line: string, startPos: number): { ch: "`" | "~"; len: number } | null {
  const n = line.length;
  let p = startPos;
  while (p < n && (line[p] === " " || line[p] === "\t")) p += 1;
  if (p >= n) return null;
  const ch = line[p]!;
  if (ch !== "`" && ch !== "~") return null;
  let end = p;
  while (end < n && line[end] === ch) end += 1;
  const len = end - p;
  if (len < 3) return null;
  if (ch === "`") {
    for (let k = end; k < n; k++) {
      if (line[k] === "`") return null;
    }
  }
  return { ch, len };
}

function isClosingFence(line: string, startPos: number, ch: "`" | "~", minLen: number): boolean {
  const n = line.length;
  let p = startPos;
  while (p < n && (line[p] === " " || line[p] === "\t")) p += 1;
  if (p >= n || line[p] !== ch) return false;
  let end = p;
  while (end < n && line[end] === ch) end += 1;
  if (end - p < minLen) return false;
  for (let k = end; k < n; k++) {
    if (line[k] !== " " && line[k] !== "\t") return false;
  }
  return true;
}

/**
 * Strictly O(N) CommonMark-aware fenced code block scanner (` ```...``` ` / `~~~...~~~`):
 * - Tracks opening `quoteDepth` and optional `listContentIndent`:
 *   - Closing fence MUST have the exact same `quoteDepth` and MUST NOT start with a list marker.
 *   - When `quoteDepth > 0` and a line drops to fewer `>` markers, the blockquote container (and fence) ends before that line.
 *   - When opened inside a list item and a non-blank line has indentation `< listContentIndent`, the list item (and fence) ends before that line.
 *   - Plain unclosed fences (`quoteDepth === 0`, `listContentIndent === null`) extend to EOF.
 * - Known intentional non-goals (documented trade-offs without a full CommonMark AST parser):
 *   1) 4-space indented code blocks are not excluded (overlaps with list-item continuations);
 *   2) unclosed `<pre>` blocks only span to the next blank line, not across paragraphs;
 *   3) links immediately following `\!` or `` \` `` are not specially handled;
 *   4) a stray single backtick inside an HTML comment or `<pre>` may pair with a later backtick
 *      in the same paragraph and suppress a subsequent link.
 */
function fencedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let offset = 0;
  let inFence: {
    start: number;
    ch: "`" | "~";
    len: number;
    quoteDepth: number;
    listContentIndent: number | null;
    prevLineEnd: number;
  } | null = null;

  while (offset <= text.length) {
    const nl = text.indexOf("\n", offset);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const nextOffset = nl === -1 ? text.length + 1 : nl + 1;
    const prefix = parseLinePrefix(line);

    if (inFence) {
      // Container termination check 1: blockquote ended.
      if (inFence.quoteDepth > 0 && prefix.quoteDepth < inFence.quoteDepth) {
        ranges.push([inFence.start, inFence.prevLineEnd]);
        inFence = null;
      } else if (
        // Container termination check 2: list item ended by a non-blank under-indented line.
        inFence.listContentIndent !== null
        && !prefix.isBlankAfterQuotes
        && prefix.quoteDepth === inFence.quoteDepth
        && prefix.indentAfterQuotes < inFence.listContentIndent
      ) {
        ranges.push([inFence.start, inFence.prevLineEnd]);
        inFence = null;
      } else if (
        // Exact same blockquote depth + no list marker + indent <= 3 beyond container content column + closing fence marker.
        prefix.quoteDepth === inFence.quoteDepth
        && !prefix.hasListMarker
        && prefix.indentAfterQuotes - (inFence.listContentIndent ?? 0) <= 3
        && isClosingFence(line, prefix.firstNonSpace, inFence.ch, inFence.len)
      ) {
        ranges.push([inFence.start, lineEnd]);
        inFence = null;
        if (nl === -1) break;
        offset = nextOffset;
        continue;
      } else {
        inFence.prevLineEnd = lineEnd;
        if (nl === -1) break;
        offset = nextOffset;
        continue;
      }
    }

    // Outside fence (including lines that just terminated an earlier quote/list container):
    const openPos = prefix.hasListMarker ? prefix.contentPos : prefix.firstNonSpace;
    const opened = parseOpeningFence(line, openPos);
    if (opened) {
      inFence = {
        start: offset,
        ch: opened.ch,
        len: opened.len,
        quoteDepth: prefix.quoteDepth,
        listContentIndent: prefix.hasListMarker ? prefix.contentIndent : null,
        prevLineEnd: lineEnd,
      };
    }

    if (nl === -1) break;
    offset = nextOffset;
  }

  if (inFence) {
    ranges.push([inFence.start, text.length]);
  }
  return ranges;
}

function mergeSortedRanges(ranges: ReadonlyArray<[number, number]>): Array<[number, number]> {
  if (ranges.length <= 1) return ranges.map(([s, e]) => [s, e]);
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = out[out.length - 1]!;
    if (cur[0] <= last[1]) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      out.push([cur[0], cur[1]]);
    }
  }
  return out;
}

/** O(log K) overlap check against a sorted, disjoint interval list. */
function overlapsSorted(start: number, end: number, sorted: ReadonlyArray<[number, number]>): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [s, e] = sorted[mid]!;
    if (end <= s) hi = mid - 1;
    else if (start >= e) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Find next blank line (`\n[ \t]*\r?\n`) starting at or after `from`, returning the index of the first `\n`, or `limit`. */
function nextBlankLineOffset(text: string, from: number, limit: number): number {
  let p = from;
  while (p < limit) {
    const nl = text.indexOf("\n", p);
    if (nl === -1 || nl >= limit) return limit;
    let k = nl + 1;
    while (k < limit && (text[k] === " " || text[k] === "\t" || text[k] === "\r")) k += 1;
    if (k < limit && text[k] === "\n") return nl;
    p = nl + 1;
  }
  return limit;
}

/**
 * Strictly O(N) CommonMark inline backtick code span scanner:
 * - Walks non-fenced gaps split by blank lines.
 * - Pre-indexes backtick runs by length per paragraph so every opening run finds its
 *   exact N-backtick closer in O(1) amortized time (zero quadratic scans).
 */
function scanInlineCodeSpans(
  text: string,
  fenced: ReadonlyArray<[number, number]>,
  hubUrl: string | undefined,
  maxScan: number,
): { codeExcluded: Array<[number, number]>; hubMatches: ReplyTokenMatch[] } {
  const codeExcluded: Array<[number, number]> = [];
  const hubMatches: ReplyTokenMatch[] = [];

  const scanParagraph = (pStart: number, pEnd: number) => {
    const runs: Array<{ start: number; end: number; len: number }> = [];
    const byLen = new Map<number, number[]>();
    let i = pStart;
    while (i < pEnd) {
      if (text[i] === "`") {
        let j = i + 1;
        while (j < pEnd && text[j] === "`") j += 1;
        const len = j - i;
        const runIdx = runs.length;
        runs.push({ start: i, end: j, len });
        const bucket = byLen.get(len);
        if (bucket) bucket.push(runIdx);
        else byLen.set(len, [runIdx]);
        i = j;
      } else {
        i += 1;
      }
    }
    if (runs.length < 2) return;

    const bucketCursor = new Map<number, number>();
    let rIdx = 0;
    while (rIdx < runs.length) {
      const open = runs[rIdx]!;
      const bucket = byLen.get(open.len)!;
      let c = bucketCursor.get(open.len) ?? 0;
      while (c < bucket.length && bucket[c]! <= rIdx) c += 1;
      bucketCursor.set(open.len, c);
      if (c < bucket.length) {
        const closeRunIdx = bucket[c]!;
        const close = runs[closeRunIdx]!;
        const spanStart = open.start;
        const spanEnd = close.end;
        codeExcluded.push([spanStart, spanEnd]);
        const inner = text.slice(open.end, close.start).trim();
        if (!inner.includes("\n") && hubMatches.length < maxScan) {
          const hub = extractHubFileId(inner, hubUrl);
          if (hub) {
            hubMatches.push({
              kind: "hub_file",
              start: spanStart,
              end: spanEnd,
              raw: text.slice(spanStart, spanEnd),
              fileId: hub.fileId,
              noRewrite: hub.isFullUrl,
            });
          }
        }
        rIdx = closeRunIdx + 1;
      } else {
        rIdx += 1;
      }
    }
  };

  // Walk non-fenced gaps using a monotonic cursor + monotonic newline cursor (strictly O(N)).
  let nextNl = text.indexOf("\n");
  const findNextBlankInGap = (from: number, limit: number): number => {
    while (nextNl !== -1 && nextNl < from) nextNl = text.indexOf("\n", from);
    let nl = nextNl;
    while (nl !== -1 && nl < limit) {
      let k = nl + 1;
      while (k < limit && (text[k] === " " || text[k] === "\t" || text[k] === "\r")) k += 1;
      if (k < limit && text[k] === "\n") {
        nextNl = nl;
        return nl;
      }
      nl = text.indexOf("\n", nl + 1);
      nextNl = nl;
    }
    return limit;
  };

  let gapStart = 0;
  for (let fi = 0; fi <= fenced.length; fi++) {
    const gapEnd = fi < fenced.length ? fenced[fi]![0] : text.length;
    if (gapStart < gapEnd) {
      let segStart = gapStart;
      while (segStart < gapEnd) {
        const blank = findNextBlankInGap(segStart, gapEnd);
        scanParagraph(segStart, blank);
        if (blank >= gapEnd) break;
        // Skip past the blank line (`\n[ \t]*\r?\n`).
        let next = blank + 1;
        while (next < gapEnd && (text[next] === " " || text[next] === "\t" || text[next] === "\r")) next += 1;
        segStart = next < gapEnd && text[next] === "\n" ? next + 1 : blank + 1;
      }
    }
    if (fi < fenced.length) gapStart = fenced[fi]![1];
  }

  return { codeExcluded, hubMatches };
}

/**
 * Strictly O(N) HTML comment (`<!-- ... -->`) and `<pre>...</pre>` scanner run AFTER
 * fenced code & inline code spans so `` `<!--` `` inside inline code is ignored.
 * If a closing `-->` exists later in the text, the comment spans across blank lines to it;
 * only when no `-->` exists anywhere after `<!--` does it stop at the paragraph's blank line.
 */
function scanHtmlAndPreExcluded(
  text: string,
  afterCode: ReadonlyArray<[number, number]>,
): Array<[number, number]> {
  let nextComment = text.indexOf("<!--");
  const lastCommentClose = nextComment !== -1 ? text.lastIndexOf("-->") : -1;
  const lower = text.includes("<") ? text.toLowerCase() : "";
  let nextPre = lower ? lower.indexOf("<pre") : -1;
  if (nextComment === -1 && nextPre === -1) return [];

  const ranges: Array<[number, number]> = [];
  let gapStart = 0;
  let skipUntil = 0;
  for (let ci = 0; ci <= afterCode.length; ci++) {
    const gapEnd = ci < afterCode.length ? afterCode[ci]![0] : text.length;
    let pos = Math.max(gapStart, skipUntil);
    while (pos < gapEnd) {
      if (nextComment !== -1 && nextComment < pos) nextComment = text.indexOf("<!--", pos);
      if (nextPre !== -1 && nextPre < pos) nextPre = lower.indexOf("<pre", pos);
      const validComment = nextComment !== -1 && nextComment < gapEnd;
      const validPre = nextPre !== -1 && nextPre < gapEnd;
      if (!validComment && !validPre) break;

      if (validComment && (!validPre || nextComment < nextPre)) {
        const commentIdx = nextComment;
        let end: number;
        if (lastCommentClose >= commentIdx + 4) {
          const closeIdx = text.indexOf("-->", commentIdx + 4);
          end = closeIdx !== -1 ? closeIdx + 3 : nextBlankLineOffset(text, commentIdx + 4, text.length);
        } else {
          end = nextBlankLineOffset(text, commentIdx + 4, text.length);
        }
        ranges.push([commentIdx, end]);
        if (end > skipUntil) skipUntil = end;
        pos = end;
      } else {
        const preIdx = nextPre;
        // Verify `<pre>` or `<pre ...>` tag boundary.
        const nextCh = lower[preIdx + 4];
        if (nextCh === ">" || nextCh === " " || nextCh === "\t" || nextCh === "\n" || nextCh === "\r") {
          const openClose = text.indexOf(">", preIdx + 4);
          if (openClose !== -1) {
            const closePre = lower.indexOf("</pre>", openClose + 1);
            const end = closePre !== -1 ? closePre + 6 : nextBlankLineOffset(text, openClose + 1, text.length);
            ranges.push([preIdx, end]);
            if (end > skipUntil) skipUntil = end;
            pos = end;
            continue;
          }
        }
        pos = preIdx + 4;
      }
    }
    if (ci < afterCode.length) gapStart = afterCode[ci]![1];
  }

  return ranges;
}

function isEscapedByBackslash(text: string, index: number): boolean {
  let count = 0;
  let p = index - 1;
  while (p >= 0 && text[p] === "\\") {
    count += 1;
    p -= 1;
  }
  return (count & 1) === 1;
}

function isBareBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || BARE_BOUNDARY_RE.test(ch);
}

/**
 * Scan reply text for attachment references (strictly linear O(N) & CommonMark-aware):
 *   0. Hard 256 KiB cap: texts > `REPLY_ATTACHMENTS_MAX_TEXT_BYTES` skip scanning immediately.
 *   1. Fenced code blocks (`fencedRanges`: exact quote depth, list indent termination, no list-marker close).
 *   2. Inline backtick code spans (O(N) per-paragraph N-backtick matching; exact single-line `/api/files/<id>` handled).
 *   3. HTML comments (`<!-- ... -->`, unclosed stops at blank line) & `<pre>...</pre>` AFTER inline code.
 *   4. Markdown links/images (`[name](target)` / `![name](target)`, skipping backslash-escaped `\[name](target)`).
 *   5. Bare same-origin `http(s)://hub/api/files/<id>` (attach metadata ONLY, `noRewrite: true`).
 *   6. Bare relative `/api/files/<id>` bounded on both sides by start/end, whitespace, or CJK punctuation.
 */
export function scanReplyAttachmentRefs(
  text: string,
  opts: { hubUrl?: string; maxScan?: number; maxTextBytes?: number; windows?: boolean } = {},
): ReplyTokenMatch[] {
  if (!text) return [];
  if (exceedsTextScanLimit(text, opts.maxTextBytes) !== null) return [];

  const maxScan = opts.maxScan ?? REPLY_ATTACHMENTS_MAX_SCAN;
  const windows = opts.windows ?? (process.platform === "win32");

  // 1. Fenced code blocks (sorted, disjoint).
  const fenced = fencedRanges(text);

  // 2. Inline backtick code spans (O(N), before HTML comments so `` `<!--` `` does not open a comment).
  const { codeExcluded, hubMatches } = scanInlineCodeSpans(text, fenced, opts.hubUrl, maxScan);
  const afterCode = mergeSortedRanges([...fenced, ...codeExcluded]);

  // 3. HTML comments (unclosed ends at blank line) & `<pre>...</pre>` outside fenced/inline code.
  const htmlExcluded = scanHtmlAndPreExcluded(text, afterCode);
  const excluded = htmlExcluded.length > 0 ? mergeSortedRanges([...afterCode, ...htmlExcluded]) : afterCode;

  const found: ReplyTokenMatch[] = [...hubMatches];
  const matchedSpans: Array<[number, number]> = found.map((m) => [m.start, m.end]);

  const push = (m: ReplyTokenMatch) => {
    if (found.length >= maxScan) return;
    if (overlapsSorted(m.start, m.end, excluded)) return;
    for (const [s, e] of matchedSpans) {
      if (m.start < e && m.end > s) return;
    }
    matchedSpans.push([m.start, m.end]);
    found.push(m);
  };

  // 4. Markdown links & images: `![label](target)` or `[label](target)`
  const mdRe = /(!?)\[([^\]\n]{0,200})\]\(([^()\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(text)) !== null && found.length < maxScan) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlapsSorted(start, end, excluded)) continue;
    if (isEscapedByBackslash(text, start)) continue;
    const isImage = m[1] === "!";
    const label = m[2];
    const target = m[3];
    const hub = extractHubFileId(target, opts.hubUrl);
    if (hub) {
      push({ kind: "hub_file", start, end, raw: m[0], fileId: hub.fileId, label, isImage });
      continue;
    }
    const localPath = parseLocalTarget(target, windows);
    if (localPath) {
      push({ kind: "local_path", start, end, raw: m[0], path: localPath, label, isImage });
    }
  }

  // 5. Bare full same-origin HTTP(S) Hub URLs: attach ONLY, never rewrite text.
  const bareFullHubRe = /https?:\/\/[^\s<>()[\]"'`，。、；：！？「」『』【】（）《》〈〉]+\/api\/files\/([A-Za-z0-9_-]{8,64})(?:\?[^#\s<>()[\]"'`，。、；：！？「」『』【】（）《》〈〉]*)?(?![/A-Za-z0-9_-])/g;
  while ((m = bareFullHubRe.exec(text)) !== null && found.length < maxScan) {
    const start = m.index;
    const raw = m[0].replace(/[.,;:!?)'"]+$/, "");
    const end = start + raw.length;
    if (overlapsSorted(start, end, excluded)) continue;
    const hub = extractHubFileId(raw, opts.hubUrl);
    if (hub && hub.isFullUrl) {
      push({ kind: "hub_file", start, end, raw, fileId: hub.fileId, noRewrite: true });
    }
  }

  // 6. Bare relative `/api/files/<id>`: strictly bounded by start/end, whitespace, or CJK punctuation.
  const bareRelHubRe = /\/api\/files\/([A-Za-z0-9_-]{8,64})(?:\?[^#\s<>()[\]"'`，。、；：！？「」『』【】（）《》〈〉]*)?/g;
  while ((m = bareRelHubRe.exec(text)) !== null && found.length < maxScan) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlapsSorted(start, end, excluded)) continue;
    const prevChar = start > 0 ? text[start - 1] : undefined;
    const nextChar = end < text.length ? text[end] : undefined;
    if (!isBareBoundaryChar(prevChar) || !isBareBoundaryChar(nextChar)) continue;
    const hub = extractHubFileId(m[0], opts.hubUrl);
    if (hub && !hub.isFullUrl) {
      push({ kind: "hub_file", start, end, raw: m[0], fileId: hub.fileId });
    }
  }

  found.sort((a, b) => a.start - b.start);
  return found;
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(header);
  if (utf8Match) {
    try { return decodeURIComponent(utf8Match[1]); } catch { return utf8Match[1]; }
  }
  const quoted = /filename\s*=\s*"([^"]+)"/i.exec(header);
  if (quoted) return quoted[1];
  const bare = /filename\s*=\s*([^;\s]+)/i.exec(header);
  return bare ? bare[1] : null;
}

function sanitizeAttachmentSize(rawSize: unknown, maxSizeBytes: number): number | undefined {
  if (typeof rawSize !== "number" || !Number.isFinite(rawSize) || rawSize < 0) return undefined;
  if (rawSize > maxSizeBytes) return undefined;
  return rawSize;
}

/**
 * Fetch metadata for an existing Hub file_id without downloading file bytes.
 * Both requests set `redirect: "manual"` and treat 3xx as not found to prevent
 * Bearer token leakage across redirects.
 */
export async function fetchHubFileMetadata(
  fileId: string,
  opts: {
    hubUrl: string;
    authToken: string;
    fetch?: typeof fetch;
    signal?: AbortSignal;
    maxAttachmentSizeBytes?: number;
  },
): Promise<ReplyFileAttachment | null> {
  if (!FILE_ID_RE.test(fileId) || !opts.hubUrl?.trim() || !opts.authToken?.trim()) return null;
  const hubBase = opts.hubUrl.replace(/\/+$/, "");
  const fetchFn = opts.fetch ?? fetch;
  const headers = { Authorization: `Bearer ${opts.authToken}` };
  const maxSize = opts.maxAttachmentSizeBytes ?? HUB_ATTACHMENT_MAX_SIZE_BYTES;

  try {
    const res = await fetchFn(`${hubBase}/api/files/${encodeURIComponent(fileId)}/direct`, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: opts.signal,
    });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return null;
    }
    const ct = (res.headers.get("Content-Type") || "").toLowerCase();
    if (res.ok && ct.includes("application/json")) {
      const body: any = await res.json();
      if (body?.ok === true) {
        const mime = normalizeMime(body.mime);
        const rawName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : fileId;
        const name = ensureFilenameExtension(rawName, mime, fileId);
        const size = sanitizeAttachmentSize(body.size, maxSize);
        return { type: "file", file_id: fileId, name, mime, ...(size !== undefined ? { size } : {}) };
      }
      return null;
    }

    if (ct.includes("application/json")) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      if (res.status === 401 || res.status === 403 || res.status === 404) return null;
    } else {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
    }

    // Legacy Hub without `/api/files/:id/direct` route → lightweight HEAD fallback (also redirect: "manual").
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      const head = await fetchFn(`${hubBase}/api/files/${encodeURIComponent(fileId)}`, {
        method: "HEAD",
        headers,
        redirect: "manual",
        signal: opts.signal,
      });
      if (head.type === "opaqueredirect" || (head.status >= 300 && head.status < 400) || !head.ok) {
        try { await head.body?.cancel?.(); } catch { /* ignore */ }
        return null;
      }
      const mime = normalizeMime(head.headers.get("Content-Type"));
      const cdName = parseContentDispositionFilename(head.headers.get("Content-Disposition"));
      const name = ensureFilenameExtension(cdName || fileId, mime, fileId);
      const rawLen = head.headers.get("Content-Length");
      const size = rawLen !== null && rawLen.trim() !== "" ? sanitizeAttachmentSize(Number(rawLen), maxSize) : undefined;
      return { type: "file", file_id: fileId, name, mime, ...(size !== undefined ? { size } : {}) };
    }
    return null;
  } catch {
    return null;
  }
}

export interface PrepareBuiltinReplyAttachmentsOptions {
  hubUrl: string;
  authToken: string;
  cwd?: string;
  home?: string;
  alias?: string;
  nodeDir?: string;
  configFilePath?: string;
  env?: NodeJS.ProcessEnv;
  /** `true` for cli.ts `sendReply` / late replies (cwd + homedir); `false` for MCP `send_reply`. */
  includeHome?: boolean;
  allowedRoots?: readonly string[];
  mediaOnlyRoots?: readonly string[];
  /** Explicit max upload size in bytes; if omitted and `probeMaxBytes` is supplied, probed lazily only when local links exist. */
  maxBytes?: number;
  probeMaxBytes?: () => Promise<number | undefined>;
  /** Max `size` value allowed on Hub attachment metadata (default 500 MiB). */
  maxAttachmentSizeBytes?: number;
  /** Max succeeded local file uploads per reply (default 6). */
  maxCount?: number;
  /** Max total new attachments allowed in this call (default 20, Hub cap). */
  maxTotalAttachments?: number;
  /** Hard budget in ms for `/api/files/<id>` metadata lookups ONLY (default 2000ms). */
  metaBudgetMs?: number;
  /** Alias for `metaBudgetMs` (backwards-compatible). */
  budgetMs?: number;
  /** Per-file upload timeout in ms (default 120000ms). */
  uploadTimeoutMs?: number;
  /** Max UTF-8 text bytes to scan (default 256 KiB); larger texts skip scanning untouched. */
  maxTextBytes?: number;
  /** Optional logger invoked when scanning is skipped (e.g. text exceeds 256 KiB; never includes text body). */
  onSkip?: (info: { reason: "text_too_large"; bytes: number; limitBytes: number }) => void;
  windows?: boolean;
  existingAttachmentIds?: ReadonlySet<string>;
  fetch?: typeof fetch;
  /** Test seam overrides. */
  fetchMeta?: (fileId: string, signal: AbortSignal) => Promise<ReplyFileAttachment | null>;
  uploadBytes?: (
    file: { bytes: Uint8Array; name: string; mime: string; size: number },
    signal: AbortSignal,
  ) => Promise<ReplyFileAttachment | null>;
}

export interface PrepareBuiltinReplyAttachmentsResult {
  text: string;
  attachments: ReplyFileAttachment[];
  resolved: number;
  uploaded: number;
  failed: number;
  timedOut: boolean;
  skippedTooLarge?: boolean;
}

export function escapeMarkdownLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, "\\$&");
}

function linkReplacement(ref: ReplyTokenMatch, attachment: ReplyFileAttachment): string {
  const label = ref.label?.trim();
  const useLabel = label
    && !label.includes("/api/files/")
    && label !== attachment.file_id
    && !label.startsWith("/")
    && !/^[A-Za-z]:[\\/]/.test(label)
    && !label.startsWith("file:///");
  const display = useLabel ? label : attachment.name;
  const prefix = ref.isImage ? "!" : "";
  return `${prefix}[${escapeMarkdownLinkText(display)}](/api/files/${attachment.file_id})`;
}

function formatLocalFailure(ref: Extract<ReplyTokenMatch, { kind: "local_path" }>, reason: string): string {
  const displayLabel = ref.label?.trim() || basename(ref.path) || ref.path;
  return `${displayLabel}(文件未上传:${reason};路径 ${ref.path})`;
}

function isAbortOrTimeoutError(e: any): boolean {
  const name = e?.name ?? "";
  const msg = String(e?.message ?? e ?? "");
  return name === "AbortError" || name === "TimeoutError" || /\b(aborted|timeout|timed out)\b/i.test(msg);
}

/**
 * Unified outbound reply attachment resolver:
 * - Fast path: if text has no `/api/files/<id>` and no local Markdown links, returns
 *   immediately in 0ms with zero network or filesystem I/O.
 * - Phase 1 (`/api/files/<id>`): deduplicated parallel Hub metadata lookups bounded
 *   strictly by `metaBudgetMs` (default 2000ms); failures degrade silently.
 * - Phase 2 (local Markdown links): lazy Hub upload-limit probe + strict security gates
 *   + 120s per-file upload timeout; failures annotate inline (`文件未上传:原因;路径 ...`).
 */
export async function prepareBuiltinReplyAttachments(
  text: string,
  opts: PrepareBuiltinReplyAttachmentsOptions,
): Promise<PrepareBuiltinReplyAttachmentsResult> {
  if (!text || typeof text !== "string") {
    return { text: text ?? "", attachments: [], resolved: 0, uploaded: 0, failed: 0, timedOut: false };
  }

  const maxTextBytes = opts.maxTextBytes ?? REPLY_ATTACHMENTS_MAX_TEXT_BYTES;
  const overBytes = exceedsTextScanLimit(text, maxTextBytes);
  if (overBytes !== null) {
    if (opts.onSkip) {
      opts.onSkip({ reason: "text_too_large", bytes: overBytes, limitBytes: maxTextBytes });
    } else {
      console.warn(`[reply-files] skipped attachment scan: text_bytes=${overBytes} exceeds limit=${maxTextBytes}`);
    }
    return { text, attachments: [], resolved: 0, uploaded: 0, failed: 0, timedOut: false, skippedTooLarge: true };
  }

  const refs = scanReplyAttachmentRefs(text, { hubUrl: opts.hubUrl, maxTextBytes, windows: opts.windows });
  if (refs.length === 0) {
    return { text, attachments: [], resolved: 0, uploaded: 0, failed: 0, timedOut: false };
  }

  const maxLocalUploads = Math.max(0, opts.maxCount ?? REPLY_ATTACHMENTS_MAX_COUNT);
  const maxTotalAttachments = Math.max(0, Math.min(HUB_MAX_ATTACHMENTS, opts.maxTotalAttachments ?? HUB_MAX_ATTACHMENTS));
  const metaBudgetMs = Math.max(50, opts.metaBudgetMs ?? opts.budgetMs ?? REPLY_ATTACHMENTS_META_BUDGET_MS);
  const uploadTimeoutMs = Math.max(50, opts.uploadTimeoutMs ?? REPLY_ATTACHMENTS_UPLOAD_TIMEOUT_MS);
  const maxAttachmentSizeBytes = opts.maxAttachmentSizeBytes ?? HUB_ATTACHMENT_MAX_SIZE_BYTES;
  const home = opts.home ?? homedir();

  const hubRefsById = new Map<string, Extract<ReplyTokenMatch, { kind: "hub_file" }>[]>();
  const localRefs: Extract<ReplyTokenMatch, { kind: "local_path" }>[] = [];
  for (const ref of refs) {
    if (ref.kind === "hub_file") {
      const list = hubRefsById.get(ref.fileId);
      if (list) list.push(ref);
      else hubRefsById.set(ref.fileId, [ref]);
    } else {
      localRefs.push(ref);
    }
  }

  const replacements = new Map<ReplyTokenMatch, string>();
  const attachedById = new Map<string, ReplyFileAttachment>();
  const existingIds = opts.existingAttachmentIds ?? new Set<string>();
  let resolvedCount = 0;
  let uploadedCount = 0;
  let failedCount = 0;
  let metaTimedOut = false;

  const recordAttachment = (att: ReplyFileAttachment, source: "hub" | "local"): boolean => {
    if (attachedById.has(att.file_id) || existingIds.has(att.file_id)) return true;
    if (attachedById.size >= maxTotalAttachments) return false;
    attachedById.set(att.file_id, att);
    if (source === "hub") resolvedCount += 1;
    else uploadedCount += 1;
    return true;
  };

  // Phase 1: `/api/files/<id>` metadata lookups ONLY (strict 2s hard budget; silent degrade on fail/timeout).
  if (hubRefsById.size > 0) {
    const metaAc = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadlinePromise = new Promise<"timeout">((resolveTimeout) => {
      timer = setTimeout(() => {
        metaTimedOut = true;
        metaAc.abort();
        resolveTimeout("timeout");
      }, metaBudgetMs);
      (timer as unknown as { unref?: () => void })?.unref?.();
    });

    const fetchMeta = opts.fetchMeta ?? ((fileId: string, signal: AbortSignal) =>
      fetchHubFileMetadata(fileId, {
        hubUrl: opts.hubUrl,
        authToken: opts.authToken,
        fetch: opts.fetch,
        signal,
        maxAttachmentSizeBytes,
      }));

    const uniqueIds = [...hubRefsById.keys()].slice(0, HUB_MAX_ATTACHMENTS);
    const metaWork = Promise.all(uniqueIds.map(async (fileId) => {
      if (metaAc.signal.aborted) return;
      try {
        const meta = await fetchMeta(fileId, metaAc.signal);
        if (!meta) {
          failedCount += 1;
          return;
        }
        const size = sanitizeAttachmentSize(meta.size, maxAttachmentSizeBytes);
        const normalized: ReplyFileAttachment = {
          type: "file",
          file_id: meta.file_id || fileId,
          name: ensureFilenameExtension(meta.name || fileId, meta.mime, fileId),
          mime: normalizeMime(meta.mime),
          ...(size !== undefined ? { size } : {}),
        };
        if (recordAttachment(normalized, "hub")) {
          for (const ref of hubRefsById.get(fileId) ?? []) {
            if (!ref.noRewrite) {
              replacements.set(ref, linkReplacement(ref, normalized));
            }
          }
        }
      } catch {
        failedCount += 1;
      }
    }));

    try {
      await Promise.race([metaWork, deadlinePromise]);
    } catch {
      /* degrade silently */
    } finally {
      if (timer) clearTimeout(timer);
      metaAc.abort();
    }
  }

  // Phase 2: Local Markdown links/images (lazy size-limit probe, 120s upload timeout, inline failure reasons).
  if (localRefs.length > 0) {
    let effectiveMaxBytes = opts.maxBytes;
    if (effectiveMaxBytes === undefined && opts.probeMaxBytes) {
      try { effectiveMaxBytes = await opts.probeMaxBytes(); } catch { effectiveMaxBytes = undefined; }
    }
    const maxBytes = effectiveMaxBytes ?? REPLY_ATTACHMENTS_MAX_BYTES;
    const allowedRoots = opts.allowedRoots ?? resolveBuiltinUploadRoots({
      cwd: opts.cwd,
      home,
      alias: opts.alias,
      env: opts.env,
      includeHome: opts.includeHome,
    });

    const uploadOne = async (
      file: { bytes: Uint8Array; name: string; mime: string; size: number },
    ): Promise<{ ok: true; att: ReplyFileAttachment } | { ok: false; reason: string }> => {
      const upAc = new AbortController();
      let upTimedOut = false;
      const upTimer = setTimeout(() => {
        upTimedOut = true;
        upAc.abort();
      }, uploadTimeoutMs);
      (upTimer as unknown as { unref?: () => void })?.unref?.();

      const baseFetch = opts.fetch ?? fetch;
      const timedFetch: typeof fetch = ((input: any, init?: any) =>
        baseFetch(input, { ...init, signal: upAc.signal })) as typeof fetch;

      try {
        if (opts.uploadBytes) {
          const uploaded = await Promise.race([
            opts.uploadBytes(file, upAc.signal),
            new Promise<null>((_, reject) => {
              upAc.signal.addEventListener("abort", () => reject(new Error("upload timeout")), { once: true });
            }),
          ]);
          if (!uploaded) return { ok: false, reason: upTimedOut ? "上传超时" : "上传失败(无返回)" };
          const mime = normalizeMime(uploaded.mime || file.mime);
          const name = ensureFilenameExtension(uploaded.name || file.name, mime, file.name);
          const size = sanitizeAttachmentSize(uploaded.size ?? file.size, maxAttachmentSizeBytes);
          return { ok: true, att: { type: "file", file_id: uploaded.file_id, name, mime, ...(size !== undefined ? { size } : {}) } };
        }

        if (!opts.hubUrl?.trim() || !opts.authToken?.trim()) {
          return { ok: false, reason: "上传失败(未配置 Hub 凭据)" };
        }
        const uploaded = await uploadBufferViaStorageRelay({
          hubUrl: opts.hubUrl,
          authToken: opts.authToken,
          bytes: file.bytes,
          name: file.name,
          mime: file.mime,
          fetch: timedFetch,
          timeoutMs: uploadTimeoutMs,
        });
        if (!uploaded.ok) {
          if (upTimedOut || isAbortOrTimeoutError(uploaded.message)) {
            return { ok: false, reason: "上传超时" };
          }
          return { ok: false, reason: `上传失败(${uploaded.message || uploaded.error})` };
        }
        const mime = normalizeMime(uploaded.mime || file.mime);
        const name = ensureFilenameExtension(uploaded.name || file.name, mime, file.name);
        const size = sanitizeAttachmentSize(uploaded.size ?? file.size, maxAttachmentSizeBytes);
        return { ok: true, att: { type: "file", file_id: uploaded.file_id, name, mime, ...(size !== undefined ? { size } : {}) } };
      } catch (e: any) {
        if (upTimedOut || isAbortOrTimeoutError(e)) return { ok: false, reason: "上传超时" };
        return { ok: false, reason: `上传失败(${e?.message ?? e})` };
      } finally {
        clearTimeout(upTimer);
        upAc.abort();
      }
    };

    const uploadedByRealPath = new Map<string, ReplyFileAttachment>();
    let succeededLocalLinks = 0;

    for (const ref of localRefs) {
      if (succeededLocalLinks >= maxLocalUploads) {
        failedCount += 1;
        replacements.set(ref, formatLocalFailure(ref, `超过 ${maxLocalUploads} 个附件上限`));
        continue;
      }

      const safe = readSafeLocalFile(ref.path, allowedRoots, maxBytes, {
        home,
        nodeDir: opts.nodeDir,
        configFilePath: opts.configFilePath,
        mediaOnlyRoots: opts.mediaOnlyRoots,
        windows: opts.windows,
      });
      if (!safe.ok) {
        failedCount += 1;
        replacements.set(ref, formatLocalFailure(ref, safe.message));
        continue;
      }

      const cached = uploadedByRealPath.get(safe.realPath);
      if (cached) {
        succeededLocalLinks += 1;
        replacements.set(ref, linkReplacement(ref, cached));
        continue;
      }
      if (attachedById.size >= maxTotalAttachments) {
        failedCount += 1;
        replacements.set(ref, formatLocalFailure(ref, `超过 ${maxTotalAttachments} 个附件上限`));
        continue;
      }

      const res = await uploadOne({ bytes: safe.bytes, name: safe.name, mime: safe.mime, size: safe.size });
      if (!res.ok) {
        failedCount += 1;
        replacements.set(ref, formatLocalFailure(ref, res.reason));
        continue;
      }

      if (recordAttachment(res.att, "local")) {
        uploadedByRealPath.set(safe.realPath, res.att);
        succeededLocalLinks += 1;
        replacements.set(ref, linkReplacement(ref, res.att));
      } else {
        failedCount += 1;
        replacements.set(ref, formatLocalFailure(ref, `超过 ${maxTotalAttachments} 个附件上限`));
      }
    }
  }

  // Apply replacements from right to left so string offsets remain valid.
  let outText = text;
  const edits = [...replacements.entries()].sort((a, b) => b[0].start - a[0].start);
  for (const [ref, replacement] of edits) {
    outText = outText.slice(0, ref.start) + replacement + outText.slice(ref.end);
  }

  return {
    text: outText,
    attachments: [...attachedById.values()],
    resolved: resolvedCount,
    uploaded: uploadedCount,
    failed: failedCount,
    timedOut: metaTimedOut,
  };
}

/** True iff an error thrown by `callCommHub("send_reply", ...)` indicates Hub rejected attachments. */
export function isAttachmentRejectionError(err: unknown): boolean {
  if (!err) return false;
  const e = err as any;
  if (e?.error === "bad_attachments") return true;
  const msg = typeof e === "string" ? e : String(e?.message ?? "");
  return /bad_attachments|too many attachments|attachments\[\d+\]/i.test(msg);
}

/** True iff an MCP tool result from `forwardToCommhub("send_reply", ...)` rejected attachments. */
export function isAttachmentRejectionMcpResult(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const content = (result as any).content;
  if (!Array.isArray(content)) return false;
  for (const item of content) {
    const text = typeof item?.text === "string" ? item.text : "";
    if (!text) continue;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.ok === false && parsed?.error === "bad_attachments") return true;
    } catch { /* non-JSON text */ }
    if (/bad_attachments|too many attachments|attachments\[\d+\]/i.test(text)) return true;
  }
  return false;
}

/**
 * Unified `sendReply` delivery seam (wired directly by `cli.ts`'s `sendReply`):
 * - Runs `prepareAttachments(originalMessage)` first.
 * - If attachments were added and `sendWithAttachments` throws an attachment rejection
 *   error (`bad_attachments`), strips the auto-attached metadata and retries ONCE with
 *   the original message so a reply is never dropped.
 */
export async function deliverReplyWithAttachments<T>(
  input: {
    target: string;
    message: string;
    taskId?: string;
    failed: boolean;
    fromAlias: string;
  },
  deps: {
    prepareAttachments: (text: string) => Promise<PrepareBuiltinReplyAttachmentsResult>;
    sendWithoutAttachments: (text: string) => Promise<T>;
    sendWithAttachments: (text: string, attachments: ReplyFileAttachment[]) => Promise<T>;
    onPrepared?: (prepared: PrepareBuiltinReplyAttachmentsResult) => void;
    onAttachmentFallback?: (err: unknown) => void;
  },
): Promise<T> {
  const prepared = await deps.prepareAttachments(input.message);
  deps.onPrepared?.(prepared);

  if (prepared.attachments.length === 0) {
    return deps.sendWithoutAttachments(prepared.text);
  }

  try {
    return await deps.sendWithAttachments(prepared.text, prepared.attachments);
  } catch (err) {
    if (!isAttachmentRejectionError(err)) throw err;
    deps.onAttachmentFallback?.(err);
    return deps.sendWithoutAttachments(input.message);
  }
}
