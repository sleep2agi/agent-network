/**
 * #5916 — Lightweight built-in reply attachment processor for agent-node.
 *
 * Runs at the unified outbound reply exit before `send_reply`:
 *   1. `/api/files/<id>` references in text → single metadata lookup on Hub
 *      (`GET /api/files/:id/direct`, HEAD fallback for legacy Hubs) → emits
 *      structured `attachments` (`{ type: "file", file_id, name, mime, size }`)
 *      and replaces raw path references with readable text.
 *   2. Local file paths in text (Markdown link/image syntax `[name](path)` /
 *      `![name](path)` ONLY — backticks and bare paths are never auto-uploaded)
 *      restricted strictly to the node working directory + existing controlled
 *      upload roots, with an unconditional sensitive-path hard deny-list
 *      (`.anet/`, `.git/`, `.ssh/`, `.gnupg/`, dot-prefixed entries, `*.env`,
 *      `*secret*`, `*token*`, `*credential*`, `*.pem`, `*.key`, `id_rsa*`,
 *      `node-secrets.json`, `scoped-secrets.json`, `.anet/.../config.json`)
 *      and rejecting all symlinks and out-of-root paths → reads via
 *      O_NOFOLLOW + same-fd bounded read, uploads via existing storage relay /
 *      `/api/upload`, attaches with original filename.
 *   3. Extensionless filenames are completed from MIME (and local extensionless
 *      files sniff magic bytes / UTF-8 text to infer MIME before upload).
 *   4. Zero config, zero new tools, zero prompt changes; any failure or timeout
 *      degrades silently to plain text without blocking or delaying a reply
 *      past the 2-second hard budget.
 */

import { lstatSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTROLLED_UPLOAD_MAX_BYTES,
  defaultControlledUploadRoots,
  normalizeUploadName,
  openFstatBoundedReadControlledFile,
} from "../controlled-upload";
import { uploadBufferViaStorageRelay } from "./direct-storage";
import { decodeLinkPath, mimeFor, normalizeWin32Path } from "./reply-file-links";

export const REPLY_ATTACHMENTS_BUDGET_MS = 2_000;
export const REPLY_ATTACHMENTS_MAX_COUNT = 6;
export const REPLY_ATTACHMENTS_MAX_SCAN = 24;
export const REPLY_ATTACHMENTS_MAX_BYTES = CONTROLLED_UPLOAD_MAX_BYTES;

const FILE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SAFE_EXT_RE = /\.[A-Za-z0-9]{1,16}$/;

export interface ReplyFileAttachment {
  type: "file";
  file_id: string;
  name: string;
  mime: string;
  size: number;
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
  ".avif": "image/avif",
  ".xml": "application/xml",
  ".gz": "application/gzip",
  ".webm": "video/webm",
  ".wav": "audio/wav",
  ".log": "text/plain",
  ".yaml": "text/plain",
  ".yml": "text/plain",
};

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

export function resolveBuiltinUploadRoots(opts: {
  cwd?: string;
  home?: string;
  alias?: string;
  nodeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string[] {
  const cwd = opts.cwd ?? process.cwd();
  const controlled = defaultControlledUploadRoots({
    home: opts.home,
    alias: opts.alias,
    nodeDir: opts.nodeDir,
    cwd,
    env: opts.env,
  });
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of [cwd, ...controlled]) {
    const trimmed = r?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export type SafeLocalFileRead =
  | { ok: true; bytes: Buffer; size: number; realPath: string; name: string; mime: string }
  | { ok: false; error: "invalid_path" | "sensitive_denied" | "not_found" | "symlink" | "outside_roots" | "not_regular" | "empty" | "too_large" | "read_failed"; message: string };

const DENIED_PATH_SEGMENTS = new Set([".anet", ".git", ".ssh", ".gnupg"]);
const DENIED_BASENAMES = new Set(["node-secrets.json", "scoped-secrets.json"]);

/**
 * Unconditional hard deny-list for local auto-upload (independent of allowed roots).
 * Any match on any path component or basename rejects immediately before reading/uploading.
 */
export function isSensitiveDeniedPath(filePath: string): boolean {
  if (!filePath || typeof filePath !== "string") return true;
  const segments = filePath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return true;

  let underAnet = false;
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === ".anet") underAnet = true;
    if (DENIED_PATH_SEGMENTS.has(lower)) return true;
    if (seg.startsWith(".")) return true;
  }

  const base = segments[segments.length - 1]!.toLowerCase();
  if (DENIED_BASENAMES.has(base)) return true;
  if (underAnet && base === "config.json") return true;
  if (base === ".env" || base.endsWith(".env") || /\.env\.[^/\\]+$/.test(base)) return true;
  if (base.includes("secret") || base.includes("token") || base.includes("credential")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  if (base.startsWith("id_rsa")) return true;
  return false;
}

function isStrictlyInsideRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Check that no path component strictly below `baseRoot` down to `fullPath` is a symlink.
 */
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

/**
 * Strictly validate and read a local file inside `allowedRoots`:
 * - Rejects NUL bytes, non-absolute paths, symlinks (leaf or intermediate under root),
 *   out-of-root paths / `..` traversals, non-regular files, empty files, and files > maxBytes.
 * - Uses `openFstatBoundedReadControlledFile` (`O_NOFOLLOW` + same-fd `fstat` + bounded read).
 */
export function readSafeLocalFile(
  rawPath: string,
  allowedRoots: readonly string[],
  maxBytes: number = REPLY_ATTACHMENTS_MAX_BYTES,
): SafeLocalFileRead {
  if (!rawPath || typeof rawPath !== "string" || rawPath.includes("\0")) {
    return { ok: false, error: "invalid_path", message: "invalid or NUL path" };
  }
  const trimmed = rawPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    return { ok: false, error: "invalid_path", message: "absolute path required" };
  }
  const absPath = resolve(trimmed);
  if (isSensitiveDeniedPath(trimmed) || isSensitiveDeniedPath(absPath)) {
    return { ok: false, error: "sensitive_denied", message: "sensitive or dotfile path denied" };
  }

  let leafStat;
  try {
    leafStat = lstatSync(absPath);
  } catch {
    return { ok: false, error: "not_found", message: "file not found" };
  }
  if (leafStat.isSymbolicLink()) {
    return { ok: false, error: "symlink", message: "symlink rejected" };
  }
  if (!leafStat.isFile()) {
    return { ok: false, error: "not_regular", message: "not a regular file" };
  }
  if (leafStat.size <= 0) {
    return { ok: false, error: "empty", message: "empty file" };
  }
  if (leafStat.size > maxBytes) {
    return { ok: false, error: "too_large", message: "file exceeds size limit" };
  }

  let realPath: string;
  try {
    realPath = realpathSync(absPath);
  } catch {
    return { ok: false, error: "not_found", message: "cannot resolve realpath" };
  }
  if (isSensitiveDeniedPath(realPath)) {
    return { ok: false, error: "sensitive_denied", message: "sensitive or dotfile realpath denied" };
  }

  let matchedRoot: { raw: string; real: string } | null = null;
  for (const r of allowedRoots) {
    if (!r) continue;
    try {
      const rootAbs = resolve(r);
      const rootReal = realpathSync(rootAbs);
      if (isStrictlyInsideRoot(realPath, rootReal)) {
        matchedRoot = { raw: rootAbs, real: rootReal };
        break;
      }
    } catch {
      /* ignore non-existent roots */
    }
  }
  if (!matchedRoot) {
    return { ok: false, error: "outside_roots", message: "path outside allowed upload roots" };
  }

  // Reject symlink directories anywhere below the matched root (and external symlinks into root).
  const checkBase = isStrictlyInsideRoot(absPath, matchedRoot.raw)
    ? matchedRoot.raw
    : isStrictlyInsideRoot(absPath, matchedRoot.real)
      ? matchedRoot.real
      : null;
  if (!checkBase || hasSymlinkComponentBelowRoot(absPath, checkBase)) {
    return { ok: false, error: "symlink", message: "symlink component rejected" };
  }

  const read = openFstatBoundedReadControlledFile(realPath, [matchedRoot.real], maxBytes);
  if (!read.ok) {
    if (read.error === "path_symlink") return { ok: false, error: "symlink", message: read.message };
    if (read.error === "path_untrusted") return { ok: false, error: "outside_roots", message: read.message };
    if (read.error === "payload_too_large") return { ok: false, error: "too_large", message: read.message };
    if (read.error === "path_empty") return { ok: false, error: "empty", message: read.message };
    if (read.error === "path_not_regular") return { ok: false, error: "not_regular", message: read.message };
    if (read.error === "path_not_found") return { ok: false, error: "not_found", message: read.message };
    return { ok: false, error: "read_failed", message: read.message };
  }

  const rawName = basename(realPath);
  const mime = sniffMimeFromBytes(read.bytes, rawName);
  const name = ensureFilenameExtension(rawName, mime);
  return { ok: true, bytes: read.bytes, size: read.size, realPath, name, mime };
}

export type ReplyTokenMatch =
  | {
    kind: "hub_file";
    start: number;
    end: number;
    raw: string;
    fileId: string;
    label?: string;
    wrappedInBackticks?: boolean;
  }
  | {
    kind: "local_path";
    start: number;
    end: number;
    raw: string;
    path: string;
    label?: string;
    wrappedInBackticks?: boolean;
  };

function hubOriginOf(hubUrl?: string): string | null {
  if (!hubUrl) return null;
  try { return new URL(hubUrl).origin.toLowerCase(); } catch { return null; }
}

/** Extract a Hub file_id if `target` is `/api/files/<id>` or `${hubOrigin}/api/files/<id>` (optional `?proxy=1`). */
export function extractHubFileId(target: string, hubUrl?: string): string | null {
  const trimmed = target.trim();
  let pathPart: string | null = null;
  if (trimmed.startsWith("/api/files/")) {
    pathPart = trimmed;
  } else if (/^https?:\/\//i.test(trimmed)) {
    const expectedOrigin = hubOriginOf(hubUrl);
    if (!expectedOrigin) return null;
    try {
      const u = new URL(trimmed);
      if (u.origin.toLowerCase() !== expectedOrigin) return null;
      pathPart = `${u.pathname}${u.search}`;
    } catch {
      return null;
    }
  }
  if (!pathPart) return null;
  const m = /^\/api\/files\/([A-Za-z0-9_-]{8,64})(?:\?[^#\s]*)?$/.exec(pathPart);
  if (!m) return null;
  const id = m[1];
  return FILE_ID_RE.test(id) ? id : null;
}

function parseLocalTarget(target: string, windows: boolean): string | null {
  let path: string | null = null;
  const win = normalizeWin32Path(target, windows ? "win32" : process.platform);
  if (win) path = win;
  else if (/^file:\/\/\/[^/\\]/i.test(target)) {
    try { path = fileURLToPath(target, { windows }); } catch { return null; }
    if (windows) path = normalizeWin32Path(path, "win32") ?? path;
  } else if (windows ? /^[a-z]:[/\\]/i.test(target) : target.startsWith("/") && !target.startsWith("/api/") && !target.startsWith("//")) {
    path = decodeLinkPath(target);
  }
  if (!path || path.includes("\0") || !(windows ? win32 : posix).isAbsolute(path)) return null;
  return path;
}

/** Locate fenced code blocks (` ```...``` ` or `~~~...~~~`) so code snippets are never rewritten. */
function fencedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index + m[1].length;
    ranges.push([start, m.index + m[0].length]);
  }
  return ranges;
}

function overlaps(start: number, end: number, taken: ReadonlyArray<[number, number]>): boolean {
  for (const [s, e] of taken) {
    if (start < e && end > s) return true;
  }
  return false;
}

function trimTrailingPunct(raw: string): string {
  return raw.replace(/[.,;:!?)'"」】）》>。，、；：！？]+$/, "");
}

/**
 * Scan reply text for:
 * - `/api/files/<id>` references (Markdown links/images, inline backticks, and bare paths),
 * - local file path candidates ONLY in explicit Markdown link/image syntax `[name](path)` / `![name](path)`
 *   (backticks and bare local paths are never matched to avoid accidentally uploading referenced config/secret files).
 * Fenced code blocks are skipped.
 */
export function scanReplyAttachmentRefs(
  text: string,
  opts: { hubUrl?: string; maxScan?: number; windows?: boolean } = {},
): ReplyTokenMatch[] {
  if (!text) return [];
  const maxScan = opts.maxScan ?? REPLY_ATTACHMENTS_MAX_SCAN;
  const windows = opts.windows ?? (process.platform === "win32");
  const taken: Array<[number, number]> = fencedRanges(text);
  const found: ReplyTokenMatch[] = [];

  const push = (m: ReplyTokenMatch) => {
    if (found.length >= maxScan) return;
    if (overlaps(m.start, m.end, taken)) return;
    taken.push([m.start, m.end]);
    found.push(m);
  };

  // 1. Markdown links & images: `![label](target)` or `[label](target)` — accepts both Hub file IDs and local paths.
  const mdRe = /!?\[([^\]\n]{0,200})\]\(([^()\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdRe.exec(text)) !== null && found.length < maxScan) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlaps(start, end, taken)) continue;
    const label = m[1];
    const target = m[2];
    const fileId = extractHubFileId(target, opts.hubUrl);
    if (fileId) {
      push({ kind: "hub_file", start, end, raw: m[0], fileId, label });
      continue;
    }
    const localPath = parseLocalTarget(target, windows);
    if (localPath) {
      push({ kind: "local_path", start, end, raw: m[0], path: localPath, label });
    }
  }

  // 2. Inline backtick code spans: ONLY `/api/files/<id>` (never local file paths).
  const codeRe = /`([^`\n]{2,512})`/g;
  while ((m = codeRe.exec(text)) !== null && found.length < maxScan) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlaps(start, end, taken)) continue;
    const inner = m[1].trim();
    const fileId = extractHubFileId(inner, opts.hubUrl);
    if (fileId) {
      push({ kind: "hub_file", start, end, raw: m[0], fileId, wrappedInBackticks: true });
    }
  }

  // 3. Bare `/api/files/<id>` or `${hubOrigin}/api/files/<id>` (never bare local file paths).
  const bareHubRe = /(https?:\/\/[^\s<>()[\]"'`]+)?\/api\/files\/([A-Za-z0-9_-]{8,64})(?:\?[^#\s<>()[\]"'`]*)?(?![/A-Za-z0-9_-])/g;
  while ((m = bareHubRe.exec(text)) !== null && found.length < maxScan) {
    const start = m.index;
    if (start > 0 && /[A-Za-z0-9_.-]/.test(text[start - 1])) continue;
    const cleaned = trimTrailingPunct(m[0]);
    const end = start + cleaned.length;
    if (overlaps(start, end, taken)) continue;
    const fileId = extractHubFileId(cleaned, opts.hubUrl);
    if (fileId) {
      push({ kind: "hub_file", start, end, raw: cleaned, fileId });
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

/**
 * Fetch metadata for an existing Hub file_id without downloading file bytes.
 * Uses `GET /api/files/:id/direct` (returns JSON `{ ok, file_id, name, mime, size }`),
 * falling back to `HEAD /api/files/:id` only on legacy Hubs without `/direct`.
 */
export async function fetchHubFileMetadata(
  fileId: string,
  opts: { hubUrl: string; authToken: string; fetch?: typeof fetch; signal?: AbortSignal },
): Promise<ReplyFileAttachment | null> {
  if (!FILE_ID_RE.test(fileId) || !opts.hubUrl?.trim() || !opts.authToken?.trim()) return null;
  const hubBase = opts.hubUrl.replace(/\/+$/, "");
  const fetchFn = opts.fetch ?? fetch;
  const headers = { Authorization: `Bearer ${opts.authToken}` };

  try {
    const res = await fetchFn(`${hubBase}/api/files/${encodeURIComponent(fileId)}/direct`, {
      method: "GET",
      headers,
      signal: opts.signal,
    });
    const ct = (res.headers.get("Content-Type") || "").toLowerCase();
    if (res.ok && ct.includes("application/json")) {
      const body: any = await res.json();
      if (body?.ok === true) {
        const mime = normalizeMime(body.mime);
        const rawName = typeof body.name === "string" && body.name.trim() ? body.name.trim() : fileId;
        const name = ensureFilenameExtension(rawName, mime, fileId);
        const size = typeof body.size === "number" && Number.isFinite(body.size) && body.size >= 0 ? body.size : 0;
        return { type: "file", file_id: fileId, name, mime, size };
      }
      return null;
    }

    // Genuine 404/401/403 JSON error from modern Hub → don't retry with HEAD.
    if (ct.includes("application/json")) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      if (res.status === 401 || res.status === 403 || res.status === 404) return null;
    } else {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
    }

    // Legacy Hub without `/api/files/:id/direct` route → lightweight HEAD fallback.
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      const head = await fetchFn(`${hubBase}/api/files/${encodeURIComponent(fileId)}`, {
        method: "HEAD",
        headers,
        signal: opts.signal,
      });
      if (!head.ok) return null;
      const mime = normalizeMime(head.headers.get("Content-Type"));
      const cdName = parseContentDispositionFilename(head.headers.get("Content-Disposition"));
      const name = ensureFilenameExtension(cdName || fileId, mime, fileId);
      const len = Number(head.headers.get("Content-Length"));
      const size = Number.isFinite(len) && len >= 0 ? len : 0;
      return { type: "file", file_id: fileId, name, mime, size };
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
  env?: NodeJS.ProcessEnv;
  allowedRoots?: readonly string[];
  maxBytes?: number;
  maxCount?: number;
  budgetMs?: number;
  windows?: boolean;
  existingAttachmentIds?: ReadonlySet<string>;
  fetch?: typeof fetch;
  /** Test seam overrides (default uses real Hub endpoints). */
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
}

function readableReplacement(ref: ReplyTokenMatch, attachment: ReplyFileAttachment): string {
  const label = ref.label?.trim();
  if (label && !label.includes("/api/files/") && label !== attachment.file_id) {
    // If label itself looks like a raw absolute path, prefer the clean filename.
    if (!label.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(label) && !label.startsWith("file:///")) {
      return label;
    }
  }
  return attachment.name;
}

/**
 * Unified outbound reply attachment resolver:
 * - Fast path: if text has no `/api/files/<id>` and no local path candidates, returns
 *   immediately in 0ms with zero network or filesystem I/O.
 * - Resolves `/api/files/<id>` via Hub metadata and uploads safe local files within a
 *   hard `budgetMs` (default 2000ms) deadline.
 * - Any error or timeout silently degrades affected references to plain text.
 */
export async function prepareBuiltinReplyAttachments(
  text: string,
  opts: PrepareBuiltinReplyAttachmentsOptions,
): Promise<PrepareBuiltinReplyAttachmentsResult> {
  if (!text || typeof text !== "string") {
    return { text: text ?? "", attachments: [], resolved: 0, uploaded: 0, failed: 0, timedOut: false };
  }

  const refs = scanReplyAttachmentRefs(text, { hubUrl: opts.hubUrl, windows: opts.windows });
  if (refs.length === 0) {
    return { text, attachments: [], resolved: 0, uploaded: 0, failed: 0, timedOut: false };
  }

  const maxCount = Math.max(0, opts.maxCount ?? REPLY_ATTACHMENTS_MAX_COUNT);
  const maxBytes = opts.maxBytes ?? REPLY_ATTACHMENTS_MAX_BYTES;
  const budgetMs = Math.max(50, opts.budgetMs ?? REPLY_ATTACHMENTS_BUDGET_MS);
  const allowedRoots = opts.allowedRoots ?? resolveBuiltinUploadRoots({
    cwd: opts.cwd,
    home: opts.home,
    alias: opts.alias,
    nodeDir: opts.nodeDir,
    env: opts.env,
  });

  const ac = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadlinePromise = new Promise<"timeout">((resolveTimeout) => {
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
      resolveTimeout("timeout");
    }, budgetMs);
    (timer as unknown as { unref?: () => void })?.unref?.();
  });

  const baseFetch = opts.fetch ?? fetch;
  const budgetedFetch: typeof fetch = ((input: any, init?: any) => {
    return baseFetch(input, { ...init, signal: ac.signal });
  }) as typeof fetch;

  const fetchMeta = opts.fetchMeta ?? ((fileId: string, signal: AbortSignal) =>
    fetchHubFileMetadata(fileId, {
      hubUrl: opts.hubUrl,
      authToken: opts.authToken,
      fetch: opts.fetch,
      signal,
    }));

  const uploadBytes = opts.uploadBytes ?? (async (file, _signal) => {
    if (!opts.hubUrl?.trim() || !opts.authToken?.trim()) return null;
    const uploaded = await uploadBufferViaStorageRelay({
      hubUrl: opts.hubUrl,
      authToken: opts.authToken,
      bytes: file.bytes,
      name: file.name,
      mime: file.mime,
      fetch: budgetedFetch,
      timeoutMs: budgetMs,
    });
    if (!uploaded.ok) return null;
    const mime = normalizeMime(uploaded.mime || file.mime);
    const name = ensureFilenameExtension(uploaded.name || file.name, mime, file.name);
    const size = typeof uploaded.size === "number" && uploaded.size >= 0 ? uploaded.size : file.size;
    return { type: "file", file_id: uploaded.file_id, name, mime, size };
  });

  const resolvedByRef = new Map<ReplyTokenMatch, ReplyFileAttachment>();
  const attachedById = new Map<string, ReplyFileAttachment>();
  const existingIds = opts.existingAttachmentIds ?? new Set<string>();
  let resolvedCount = 0;
  let uploadedCount = 0;
  let failedCount = 0;

  const recordAttachment = (att: ReplyFileAttachment, source: "hub" | "local"): boolean => {
    if (attachedById.has(att.file_id) || existingIds.has(att.file_id)) return true;
    if (attachedById.size >= maxCount) return false;
    attachedById.set(att.file_id, att);
    if (source === "hub") resolvedCount += 1;
    else uploadedCount += 1;
    return true;
  };

  const work = (async () => {
    // Phase 1: Deduplicated parallel Hub metadata lookups for `/api/files/<id>` refs.
    const hubRefsById = new Map<string, ReplyTokenMatch[]>();
    for (const ref of refs) {
      if (ref.kind !== "hub_file") continue;
      const list = hubRefsById.get(ref.fileId);
      if (list) list.push(ref);
      else hubRefsById.set(ref.fileId, [ref]);
    }
    const uniqueIds = [...hubRefsById.keys()].slice(0, maxCount);
    await Promise.all(uniqueIds.map(async (fileId) => {
      if (ac.signal.aborted) return;
      try {
        const meta = await fetchMeta(fileId, ac.signal);
        if (!meta) {
          failedCount += 1;
          return;
        }
        const normalized: ReplyFileAttachment = {
          type: "file",
          file_id: meta.file_id || fileId,
          name: ensureFilenameExtension(meta.name || fileId, meta.mime, fileId),
          mime: normalizeMime(meta.mime),
          size: typeof meta.size === "number" && Number.isFinite(meta.size) && meta.size >= 0 ? meta.size : 0,
        };
        if (recordAttachment(normalized, "hub")) {
          for (const ref of hubRefsById.get(fileId) ?? []) {
            resolvedByRef.set(ref, normalized);
          }
        }
      } catch {
        failedCount += 1;
      }
    }));

    // Phase 2: Safe local file validation + deduplicated upload (respecting remaining slots & budget).
    const uploadedByRealPath = new Map<string, ReplyFileAttachment>();
    const checkedFailedPaths = new Set<string>();
    for (const ref of refs) {
      if (ref.kind !== "local_path") continue;
      if (ac.signal.aborted) break;
      if (checkedFailedPaths.has(ref.path)) continue;

      const safe = readSafeLocalFile(ref.path, allowedRoots, maxBytes);
      if (!safe.ok) {
        checkedFailedPaths.add(ref.path);
        failedCount += 1;
        continue;
      }

      const cached = uploadedByRealPath.get(safe.realPath);
      if (cached) {
        resolvedByRef.set(ref, cached);
        continue;
      }
      if (attachedById.size >= maxCount) break;

      try {
        const uploaded = await uploadBytes(
          { bytes: new Uint8Array(safe.bytes), name: safe.name, mime: safe.mime, size: safe.size },
          ac.signal,
        );
        if (!uploaded) {
          failedCount += 1;
          continue;
        }
        const normalized: ReplyFileAttachment = {
          type: "file",
          file_id: uploaded.file_id,
          name: ensureFilenameExtension(uploaded.name || safe.name, uploaded.mime || safe.mime, safe.name),
          mime: normalizeMime(uploaded.mime || safe.mime),
          size: typeof uploaded.size === "number" && Number.isFinite(uploaded.size) && uploaded.size >= 0 ? uploaded.size : safe.size,
        };
        if (recordAttachment(normalized, "local")) {
          uploadedByRealPath.set(safe.realPath, normalized);
          resolvedByRef.set(ref, normalized);
        }
      } catch {
        failedCount += 1;
      }
    }
  })();

  try {
    await Promise.race([work, deadlinePromise]);
  } catch {
    /* degrade silently */
  } finally {
    if (timer) clearTimeout(timer);
    ac.abort();
  }

  // Rewrite only successfully resolved/uploaded spans from right to left so offsets stay valid.
  let outText = text;
  const succeededRefs = [...resolvedByRef.entries()].sort((a, b) => b[0].start - a[0].start);
  for (const [ref, att] of succeededRefs) {
    const replacement = readableReplacement(ref, att);
    outText = outText.slice(0, ref.start) + replacement + outText.slice(ref.end);
  }

  return {
    text: outText,
    attachments: [...attachedById.values()],
    resolved: resolvedCount,
    uploaded: uploadedCount,
    failed: failedCount,
    timedOut,
  };
}
