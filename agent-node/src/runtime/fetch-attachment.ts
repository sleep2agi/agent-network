// RFC: #222 cross-machine attachments — agent-node auto-fetch /api/files/<id>.
//
// Background
// ==========
// Pre-fix: agent-node `extractImagePaths` reads `attachment.path` directly
// and hands it to the LLM. `path` is set by the hub's /api/upload
// response as the hub-machine-local absolute path
// (`~/.anet/server/uploads/<YYYY-MM-DD>/<file_id><ext>`). When the agent
// runs on a different host than the hub (Vincent 2026-06-30 实测: agent
// a partner-team node on a partner-team host at an internal address, hub on home machine), that
// path string can't be opened — the agent reports "无法访问 /home/.../uploads/...".
//
// Fix: prefer `attachment.file_id` over `attachment.path`. When file_id
// is present, fetch the file via the hub's `GET /api/files/<file_id>`
// HTTP endpoint (Bearer-authed with the agent's own ntok), save to a
// per-alias cache dir under .anet/cache/attachments/<alias>/,
// hand the LOCAL temp path to the runtime only after the Hub authorizes
// access to the file and the received bytes match the available metadata.
//
// Single-host fallback: when there is NO file_id, accept a local path only
// when its canonical realpath is a regular non-symlink file beneath a
// locally trusted attachment root. This preserves the Feishu drop-zone and
// node cache paths without letting sender-controlled metadata exfiltrate an
// arbitrary host file such as /etc/passwd.
//
// Size safety per team rule (assume-unit-before-threshold): cap is in
// BYTES, not chunks or kb. Pre-check Content-Length header; if absent
// or > cap, refuse before consuming. During stream, byte counter as a
// belt — Content-Length can lie. Default 50 MiB (configurable via env
// COMMHUB_ATTACHMENT_MAX_BYTES). Aborts the fetch on overflow.
//
// Auth: uses the agent's own `AUTH_TOKEN` (ntok) — the hub's requireAuth
// accepts both utok_ and ntok_ on /api/files/<id>. The ntok is bound to
// the agent's network at mint time, so cross-tenant probes are refused
// at the hub's resolveToken layer.
//
// Cache: check current access via Hub /direct and compare the verified
// size and SHA-256 on each hit. Legacy Hubs without hashes still support
// authenticated downloads. The hourly TTL sweep covers old and new keys.
//
// Cleanup: hourly TTL sweep removes cache entries > CACHE_TTL_MS old.
// Mirrors deleted-sweeper.ts pattern. Caller (cli.ts boot) wires the
// sweep timer; this module exports the once-pass for test injection.

import { mkdirSync, statSync, readdirSync, rmSync, existsSync, createReadStream, lstatSync, realpathSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { renameOverExistingSync } from "../shared/windows-rename-retry";
import { join, extname, dirname, isAbsolute, relative, sep } from "node:path";
import { needsAttachmentTextCheck } from "./readable-attachment-prompt";
import { probeDirectDownloadTarget } from "./direct-storage";
import {
  HUB_ATTACHMENT_ID,
  isInboundLocalAttachmentRelPath,
  isSecretLocalAttachment,
  LOCAL_ATTACHMENT_MAX_BYTES,
  normalizeLocalRelPath,
  resolveInboundLocalAttachment,
} from "./local-attachment-path";
import { hasOwnReplyIndexLocalRelPath } from "./local-reply-index";

export const DEFAULT_MAX_BYTES = (() => {
  const env = process.env.COMMHUB_ATTACHMENT_MAX_BYTES;
  const n = env ? Number(env) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 50 * 1024 * 1024;   // 50 MiB
})();
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;          // 24 hours
export const CACHE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;    // sweep hourly

// Mirrors server/src/uploads.ts FILE_ID_REGEX exactly. Token-exact
// check before any URL composition or fs write — prevents path
// traversal and URL injection if a malicious sender stamps
// `file_id: "../../etc/passwd"` into meta.attachments.
export const FILE_ID_REGEX = HUB_ATTACHMENT_ID;

export interface AttachmentDescriptor {
  type?: string;
  file_id?: string;
  path?: string;
  mime?: string;
  name?: string;
  size?: number;
  sha256?: string;
  /** #6012 — normalized POSIX relative path under node project_dir (.anet/local-attachments/...). */
  local_rel_path?: string;
  /** #6012 — true when attachment was not uploaded to Hub (e.g. >12 MiB or pure local transfer). */
  local_only?: boolean;
  /** #6012 — optional owner node_id for multi-node same-machine verification. */
  local_node_id?: string;
}

export interface ResolveAttachmentDeps {
  hubUrl: string;
  authToken: string;
  cacheDir: string;
  /** #6012 — node project_dir used as root for controlled `.anet/local-attachments/` resolution. */
  projectDir?: string;
  /** #6012 — current node_id matched against `attachment.local_node_id` when both are provided. */
  nodeId?: string;
  networkId?: string;
  /** #6012 follow-up — true when Hub-authenticated sender is this node's human owner (fail-closed default: false). */
  trustedLocalAttachmentSender?: boolean;
  maxBytes?: number;
  /** Injectable for tests. Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Test-only: override Date.now for cache TTL math. */
  now?: () => number;
  /** Override trusted path-only roots. Production derives these locally. */
  trustedLocalRoots?: string[];
}

/** Keep a resolver-owned check for queued copies. Direct local transfers can
 * be large, so use the file change time from the existing final stat. */
export type AttachmentVersion = { sha256: string } | { ctimeMs: number };

export type ResolveResult =
  | { ok: true; localPath: string; cached: boolean; bytes: number; source?: "local" | "hub" | "legacy_path"; version?: AttachmentVersion }
  | { ok: false; error: string; code: "no_file_id_no_path" | "file_id_invalid" | "size_exceeded" | "fetch_failed" | "write_failed" | "auth_failed" | "not_found" | "untrusted_local_path" | "integrity_failed" | "hub_unavailable" | "unsupported_attachment" };

function trustedLocalRoots(deps: ResolveAttachmentDeps): string[] {
  if (deps.trustedLocalRoots) return deps.trustedLocalRoots;
  return [
    deps.cacheDir,
    "/work/feishu-attachments",
    ...(process.env.ANET_FEISHU_MEDIA_DIR?.trim()
      ? [process.env.ANET_FEISHU_MEDIA_DIR.trim()]
      : []),
  ];
}

function trustedRegularLocalPath(path: string, deps: ResolveAttachmentDeps): string | null {
  let fileReal: string;
  try {
    const lst = lstatSync(path);
    if (!lst.isFile() || lst.isSymbolicLink()) return null;
    fileReal = realpathSync(path);
  } catch {
    return null;
  }
  for (const root of trustedLocalRoots(deps)) {
    try {
      const rootReal = realpathSync(root);
      const rel = relative(rootReal, fileReal);
      if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
        return fileReal;
      }
    } catch { /* missing/unreadable roots are not trust roots */ }
  }
  return null;
}

/**
 * Resolve one attachment to a local-fs path the LLM runtime can open.
 * Strategy:
 *   0. local_rel_path present → resolve strictly inside `<projectDir>/.anet/local-attachments/`
 *      (zero Hub/S3 fetch, supports >12 MiB & local_only; hard-rejects path injection/symlink/secrets;
 *      falls back to Hub `file_id` only if file is absent on this host or belongs to another node)
 *   1. file_id present → fetch from hub /api/files/<file_id> (cache key)
 *   2. else if path is a trusted owner-local regular file → canonical path
 *   3. else → error (caller should drop the attachment with a log)
 */
export async function resolveAttachmentToLocalPath(
  attachment: AttachmentDescriptor,
  deps: ResolveAttachmentDeps,
): Promise<ResolveResult> {
  const fetchFn = deps.fetch ?? fetch;
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;

  // Path 0 — #6012 controlled local direct attachment (.anet/local-attachments/...)
  if (typeof attachment.local_rel_path === "string" && attachment.local_rel_path.length > 0) {
    const localMaxBytes = deps.maxBytes !== undefined
      ? Math.min(deps.maxBytes, LOCAL_ATTACHMENT_MAX_BYTES)
      : LOCAL_ATTACHMENT_MAX_BYTES;
    if (deps.projectDir) {
      const localRes = resolveInboundLocalAttachment({
        projectDir: deps.projectDir,
        localRelPath: attachment.local_rel_path,
        localNodeId: attachment.local_node_id,
        expectedNodeId: deps.nodeId,
        displayName: attachment.name,
        maxBytes: localMaxBytes,
        trustedOwnerSender: deps.trustedLocalAttachmentSender === true,
        isInOwnReplyIndex: (relPath) =>
          deps.nodeId ? hasOwnReplyIndexLocalRelPath(deps.projectDir!, deps.nodeId, relPath) : false,
      });
      if (localRes.ok) {
        return {
          ok: true,
          localPath: localRes.localPath,
          cached: true,
          bytes: localRes.bytes,
          source: "local",
          version: { ctimeMs: localRes.ctimeMs },
        };
      }
      if (localRes.kind === "security_reject" || localRes.kind === "size_exceeded") {
        // Never fall through on path injection, symlink/hardlink escape, missing node_id,
        // untrusted sender, credential denylist hits, or size_exceeded.
        return { ok: false, code: localRes.code, error: localRes.reason };
      }
      // File missing on this host or staged on another node: fall back to Hub file_id if available.
      if (!attachment.file_id) {
        return { ok: false, code: localRes.code, error: localRes.reason };
      }
    } else {
      // Even without projectDir, reject malformed / outside-root / secret / unbound / untrusted local_rel_path loudly.
      const normalized = normalizeLocalRelPath(attachment.local_rel_path);
      const claimedNode = typeof attachment.local_node_id === "string" ? attachment.local_node_id.trim() : "";
      const expectedNode = typeof deps.nodeId === "string" ? deps.nodeId.trim() : "";
      if (
        !normalized ||
        !isInboundLocalAttachmentRelPath(normalized) ||
        isSecretLocalAttachment(normalized, "", attachment.name) ||
        !claimedNode ||
        !expectedNode ||
        deps.trustedLocalAttachmentSender !== true
      ) {
        return {
          ok: false,
          code: "untrusted_local_path",
          error: "local_rel_path failed controlled attachment boundary validation",
        };
      }
      if (!attachment.file_id) {
        return {
          ok: false,
          code: "not_found",
          error: "projectDir is not configured for local_rel_path resolution",
        };
      }
    }
  }

  // Path 1 — file_id available (the right way)
  if (attachment.file_id) {
    if (typeof attachment.file_id !== "string" || !FILE_ID_REGEX.test(attachment.file_id)) {
      return { ok: false, code: "file_id_invalid", error: "invalid file_id" };
    }
    const result = await resolveHubAttachment(attachment, attachment.file_id, deps, fetchFn, maxBytes);
    if (result.ok && needsAttachmentTextCheck(attachment)) {
      // Never route an opaque executable or arbitrary binary through the plain-text lane.
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        for await (const chunk of createReadStream(result.localPath)) {
          if (chunk.includes(0)) throw new Error("binary");
          decoder.decode(chunk, { stream: true });
        }
        decoder.decode();
      } catch {
        return { ok: false, code: "unsupported_attachment", error: "Expected a UTF-8 text file without an extension" };
      }
    }
    return result;
  }

  // Path 2 — local path fallback (single-host legacy / MCP-passthrough)
  if (typeof attachment.path === "string" && attachment.path.length > 0) {
    const localPath = trustedRegularLocalPath(attachment.path, deps);
    if (localPath) {
      let bytes = 0;
      try { bytes = statSync(localPath).size; } catch { /* ok */ }
      return { ok: true, localPath, cached: true, bytes, source: "legacy_path" };
    }
    if (existsSync(attachment.path)) {
      return {
        ok: false, code: "untrusted_local_path",
        error: "attachment.path exists but is outside trusted local attachment roots or is a symlink",
      };
    }
    // Path was provided but doesn't exist here — cross-host scenario
    // without file_id. Fail loud so caller logs the gap.
    return {
      ok: false, code: "not_found",
      error: "attachment does not exist on this host and no file_id was provided",
    };
  }

  return { ok: false, code: "no_file_id_no_path", error: "attachment has neither file_id nor path" };
}

type VerifiedObject = { size: number; sha256: string };

/** Retry an interrupted read once, only after the first attempt has cleaned
 * up its writer and temporary file. Never replay the task or a signed URL. */
async function resolveHubAttachment(
  attachment: AttachmentDescriptor,
  fileId: string,
  deps: ResolveAttachmentDeps,
  fetchFn: typeof fetch,
  maxBytes: number,
): Promise<ResolveResult> {
  const first = await downloadHubAttachment(attachment, fileId, deps, fetchFn, maxBytes);
  if (!("interrupted" in first)) return first;
  const second = await downloadHubAttachment(attachment, fileId, deps, fetchFn, maxBytes, first.interrupted);
  if (!("interrupted" in second)) return second;
  return { ok: false, code: "fetch_failed", error: "attachment stream interrupted twice" };
}

/** Prefer direct storage on the first attempt. A retry probes for fresh
 * authorization and uses the Hub proxy instead of a broken storage stream. */
async function downloadHubAttachment(
  attachment: AttachmentDescriptor,
  fileId: string,
  deps: ResolveAttachmentDeps,
  fetchFn: typeof fetch,
  maxBytes: number,
  retry?: VerifiedObject,
): Promise<ResolveResult | { interrupted: VerifiedObject }> {
  let base: URL;
  try {
    base = new URL(deps.hubUrl);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error();
    }
  } catch {
    return { ok: false, code: "hub_unavailable", error: "Configure this node's Hub HTTP(S) address to retrieve attachments" };
  }
  const hubBase = base.href.replace(/\/+$/, "");
  const hubUrl = `${hubBase}/api/files/${encodeURIComponent(fileId)}`;
  const mismatch = { ok: false, code: "integrity_failed", error: "Attachment metadata or bytes do not match" } as const;
  if ((attachment.size !== undefined && (!Number.isSafeInteger(attachment.size) || attachment.size < 0))
      || (attachment.sha256 !== undefined && (typeof attachment.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(attachment.sha256)))) return mismatch;

  // The Hub checks the current principal on /direct even for local blobs.
  // A cached filename, sender-provided hash or matching length alone grants no access.
  const probe = await probeDirectDownloadTarget({ hubUrl: hubBase, authToken: deps.authToken, fileId, fetch: fetchFn });
  if (probe.kind === "auth_failed") {
    return { ok: false, code: "auth_failed", error: `hub refused fetch: HTTP ${probe.status}` };
  }
  if (probe.kind === "invalid_metadata") return mismatch;
  if (retry && (probe.size !== retry.size || probe.sha256 !== retry.sha256)) return mismatch;
  const sha256 = probe.sha256 ?? attachment.sha256?.toLowerCase();
  const size = probe.size ?? attachment.size;
  if ((attachment.size !== undefined && size !== attachment.size)
      || (attachment.sha256 !== undefined && sha256 !== attachment.sha256.toLowerCase())) return mismatch;
  if (size !== undefined && size > maxBytes) {
    return { ok: false, code: "size_exceeded", error: `attachment size=${size} > cap ${maxBytes} (refused pre-stream)` };
  }
  // Scope the cache without using credentials, sender-supplied paths or display names.
  const scope = createHash("sha256").update(JSON.stringify([hubBase, deps.networkId, deps.nodeId, fileId, sha256])).digest("hex");
  const localPath = join(deps.cacheDir, `${scope}${pickExtension(attachment)}`);
  if (probe.sha256 && probe.size !== undefined && existsSync(localPath)) {
    try {
      const st = lstatSync(localPath);
      if (st.isFile() && st.size === size && (deps.now?.() ?? Date.now()) - st.mtimeMs < CACHE_TTL_MS) {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(localPath)) hash.update(chunk);
        if (hash.digest("hex") === probe.sha256) {
          return { ok: true, localPath, cached: true, bytes: st.size, source: "hub", version: { sha256: probe.sha256 } };
        }
      }
    } catch { /* Missing or evicted during validation. Fetch a fresh copy. */ }
  }

  let res: Response | null = null;
  if (!retry && probe.kind === "direct") {
    const directCandidates = probe.fallbackUrl ? [probe.url, probe.fallbackUrl] : [probe.url];
    for (const targetUrl of directCandidates) {
      try {
        const directRes = await fetchFn(targetUrl, {
          method: "GET",
          headers: probe.headers,
        });
        if (directRes.ok) {
          res = directRes;
          break;
        } else {
          try { await directRes.body?.cancel?.(); } catch { /* ignore */ }
        }
      } catch {
        // Network issue talking directly to storage — try regional fallback or Hub proxy.
      }
    }
  }

  // Step 2: Hub fallback (local files, older Hubs, or direct-download failure via ?proxy=1 so OSS/S3 does not 302-loop).
  if (!res) {
    const fallbackHubUrl = probe.kind === "direct" ? `${hubUrl}?proxy=1` : hubUrl;
    try {
      res = await fetchFn(fallbackHubUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${deps.authToken}` },
      });
    } catch {
      return { ok: false, code: "fetch_failed", error: "unable to fetch attachment from Hub" };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, code: "auth_failed", error: `hub refused fetch: HTTP ${res.status}` };
    }
    if (res.status === 404) {
      return { ok: false, code: "not_found", error: `hub has no file_id=${fileId}` };
    }
    if (!res.ok) {
      return { ok: false, code: "fetch_failed", error: `hub returned HTTP ${res.status}` };
    }
  }

  // Pre-check Content-Length — refuse before consuming bytes.
  const lenHeader = res.headers.get("Content-Length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await res.body?.cancel(); } catch { /* rejected before read */ }
      return {
        ok: false, code: "size_exceeded",
        error: `Content-Length=${declared} > cap ${maxBytes} (declared by hub, refused pre-stream)`,
      };
    }
  }

  if (!res.body) {
    return { ok: false, code: "fetch_failed", error: "hub response had no body" };
  }

  // Stream to disk with byte counter — defensive against Content-Length
  // lies. Verify a private temporary file before publishing it by atomic rename.
  try {
    mkdirSync(dirname(localPath), { recursive: true, mode: 0o700 });
  } catch {
    return { ok: false, code: "write_failed", error: "attachment cache directory unavailable" };
  }
  // A server responding with partial content cannot satisfy a full-file request.
  if (res.status !== 200) {
    try { await res.body.cancel(); } catch { /* no body left */ }
    return mismatch;
  }
  const tmpPath = `${localPath}.tmp-${randomUUID()}`;
  let bytes = 0;
  const hash = createHash("sha256");
  const reader = res.body.getReader();
  let created = false;
  let published = false;
  try {
    const writer = await open(tmpPath, "wx", 0o600);
    created = true;
    try {
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          // A descriptor alone is not proof of which object the Hub authorized.
          if (probe.size !== undefined && probe.sha256) {
            return { interrupted: { size: probe.size, sha256: probe.sha256 } };
          }
          return { ok: false, code: "fetch_failed", error: "attachment stream interrupted" };
        }
        const { done, value } = chunk;
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          return { ok: false, code: "size_exceeded", error: `stream exceeded cap ${maxBytes} bytes (mid-flight detection)` };
        }
        if (size !== undefined && bytes > size) return mismatch;
        hash.update(value);
        await writer.writeFile(value);
      }
    } finally {
      await writer.close();
    }
    const digest = hash.digest("hex");
    if ((size !== undefined && bytes !== size)
        || (lenHeader && !res.headers.has("Content-Encoding") && bytes !== Number(lenHeader))
        || (sha256 && digest !== sha256)) return mismatch;
    try {
      renameOverExistingSync(tmpPath, localPath);
      published = true;
    } catch {
      return { ok: false, code: "write_failed", error: "attachment cache publish failed" };
    }
    return { ok: true, localPath, cached: false, bytes, source: "hub", version: { sha256: digest } };
  } catch {
    return { ok: false, code: "write_failed", error: "attachment cache write failed" };
  } finally {
    if (!published) {
      try { await reader.cancel(); } catch { /* failed stream */ }
      if (created) try { rmSync(tmpPath, { force: true }); } catch { /* TTL sweep */ }
    }
  }
}

/** Extension picker — prefers attachment.name's ext, falls back to a
 * mime-derived ext, else empty. Kept conservative — LLMs key on mime
 * via the runtime adapter, not the file extension, so this is mostly
 * for human-readable cache filenames. */
function pickExtension(attachment: AttachmentDescriptor): string {
  if (typeof attachment.name === "string") {
    const ext = extname(attachment.name);
    if (ext && ext.length <= 10 && /^\.[A-Za-z0-9]+$/.test(ext)) return ext;
  }
  const mime = typeof attachment.mime === "string" ? attachment.mime : "";
  if (mime.startsWith("image/")) {
    const sub = mime.slice(6);
    if (/^[a-z0-9]{1,8}$/.test(sub)) return `.${sub === "jpeg" ? "jpg" : sub}`;
  }
  if (mime === "application/pdf") return ".pdf";
  return "";
}

// ── Cache sweeper ──────────────────────────────────────────────────────

export interface SweepResult {
  purged: Array<{ name: string; age_ms: number }>;
  scanned: number;
  errors: number;
}

export interface SweepDeps {
  cacheDir: string;
  ttlMs?: number;
  now?: number;
  log?: (m: string) => void;
  warn?: (m: string) => void;
}

/** One sweep pass. Pure function — caller drives via setInterval. */
export function sweepAttachmentCacheOnce(deps: SweepDeps): SweepResult {
  const ttlMs = deps.ttlMs ?? CACHE_TTL_MS;
  const now = deps.now ?? Date.now();
  const warn = deps.warn ?? (() => {});
  const out: SweepResult = { purged: [], scanned: 0, errors: 0 };
  let entries: string[];
  try {
    entries = readdirSync(deps.cacheDir);
  } catch {
    return out;   // cache dir doesn't exist — nothing to do
  }
  for (const name of entries) {
    out.scanned++;
    const full = join(deps.cacheDir, name);
    let mtimeMs = 0;
    try { mtimeMs = statSync(full).mtimeMs; } catch { continue; }
    const age = now - mtimeMs;
    if (age < ttlMs) continue;
    try {
      rmSync(full, { force: true });
      out.purged.push({ name, age_ms: age });
    } catch (e: any) {
      out.errors++;
      warn(`[attachment-cache] failed to purge ${name}: ${e?.message || e}`);
    }
  }
  return out;
}

let _sweeperTimer: ReturnType<typeof setInterval> | null = null;
export function startAttachmentCacheSweeper(deps: SweepDeps): NodeJS.Timeout | null {
  if (_sweeperTimer) return _sweeperTimer;
  try { sweepAttachmentCacheOnce(deps); } catch { /* best-effort */ }
  _sweeperTimer = setInterval(() => {
    try { sweepAttachmentCacheOnce(deps); } catch { /* same */ }
  }, CACHE_SWEEP_INTERVAL_MS);
  if (typeof _sweeperTimer.unref === "function") _sweeperTimer.unref();
  return _sweeperTimer;
}

export function _stopAttachmentCacheSweeperForTest(): void {
  if (_sweeperTimer) { clearInterval(_sweeperTimer); _sweeperTimer = null; }
}
