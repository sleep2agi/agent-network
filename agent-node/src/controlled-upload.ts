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
  openSync,
  readSync,
  realpathSync,
  readlinkSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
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

export function defaultControlledUploadRoots(opts: {
  home?: string;
  alias?: string;
  nodeDir?: string;
  cwd?: string;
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
  if (env.ANET_UPLOAD_ROOTS?.trim()) {
    for (const part of env.ANET_UPLOAD_ROOTS.split(":")) {
      const p = part.trim();
      if (p) roots.push(p);
    }
  }
  const cwd = opts.cwd ?? process.cwd();
  try {
    const cwdReal = realpathSync(cwd);
    const homeReal = realpathSync(home);
    const rel = relative(homeReal, cwdReal);
    if (rel === ".anet" || rel.startsWith(`.anet${sep}`) || rel === ".grok" || rel.startsWith(`.grok${sep}`)) {
      roots.push(cwdReal);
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

/**
 * Resolve a user-supplied path to a canonical path under an allowlisted root.
 * Does not open the file for reading — open+fstat+read is a separate same-fd step.
 */
export function resolveControlledUploadPath(
  rawPath: string,
  allowedRoots: string[],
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

  // Reject symlink leaves before realpath via open(O_NOFOLLOW) path in reader;
  // here we only realpath for allowlist placement of non-symlink paths.
  // realpath follows intermediate symlink dirs; final leaf is re-checked at open.
  let fileReal: string;
  try {
    fileReal = realpathSync(input);
  } catch {
    return { ok: false, error: "path_not_found", message: "path does not exist or cannot be realpath'd" };
  }

  if (!isPathInsideAllowedRoots(fileReal, allowedRoots)) {
    return {
      ok: false,
      error: "path_untrusted",
      message: "path is outside this node's controlled upload roots (generated assets / attachment cache only)",
    };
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
    return { ok: false, error: "path_not_found", message: msg };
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
      } catch (e: any) {
        return { ok: false, error: "read_failed", message: e?.message ?? "read failed" };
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
    return { ok: false, error: "path_not_found", message: msg };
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

  const baseRoots = deps.allowedRoots ?? defaultControlledUploadRoots({
    home: deps.home,
    alias: deps.alias,
    nodeDir: deps.nodeDir,
  });
  const projectDir = deps.projectDir?.trim() || undefined;
  const roots = projectDir && !baseRoots.includes(projectDir)
    ? [...baseRoots, projectDir]
    : baseRoots;

  // NUL / allowlist resolve first (no open yet).
  const resolved = resolveControlledUploadPath(rawPath, roots);
  if (!resolved.ok) return resolved;

  // #6012 — Credential denylist hard gate (aligned with node-files.ts / local_node_fs.rs).
  if (isPathSecretAgainstRoots(resolved.canonicalPath, roots)) {
    return {
      ok: false,
      error: "path_untrusted",
      message: "credential or protected file cannot be exposed as an attachment",
    };
  }

  const localInfo = projectDir ? computeOutboundLocalRelPath(rawPath.trim(), projectDir) : null;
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
