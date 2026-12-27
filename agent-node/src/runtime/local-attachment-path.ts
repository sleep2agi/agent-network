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
//      with Rust `local_node_fs.rs` and `node-files-secret-fixtures.json`) blocks
//      `.env*`, `*.env`, `secrets.*`, `*.secret`, `*.secrets`, `token.json`,
//      `tokens.json`, `.token`, `*.token`, `auth.json`, `credentials`,
//      `credentials.*`, `.netrc`, `*.netrc`, `.npmrc`, `*.npmrc`, `.pypirc`,
//      `.pgpass`, `passwd`, `.git-credentials`, `*.pem`, `*.key`, `*.p12`,
//      `*.pfx`, `*.jks`, `*.keystore`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`,
//      `id_dsa*`, `.anet/.../config.json*`, `.anet/.../local-ipc.json*`,
//      `.anet/.../vault-grants.json*`, `.git/`, `.ssh/`, `.gnupg/`, `.aws/`,
//      `.codex/`, `.claude/`, `.grok/` (including `.grok/sessions`), `codex-home/`
//      on BOTH inbound and outbound paths (including `<uuid>_<orig>` staging
//      prefixes) without false-positiving normal code files like `TokenService.ts`,
//      `password-reset.tsx`, or `tokenizer.json`.
//   5. Error strings NEVER leak host absolute paths.

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { NODE_FILE_PATH_MAX, normalizeNodeRelPath, secretReasonFor } from "./node-files";

export const LOCAL_ATTACHMENTS_SUBDIR = ".anet/local-attachments";
/** Hard upper bound (200 MiB) for local-only inbound/outbound attachments. */
export const LOCAL_ATTACHMENT_MAX_BYTES = 200 * 1024 * 1024;
/** #6639 — Hard upper bound (2 MiB) for same-host Local IPC vision keyframes. */
export const LOCAL_VISION_FRAME_MAX_BYTES = 2 * 1024 * 1024;
/** Hard upper bound on inbound attachment array count (matches Hub validateAttachments). */
export const LOCAL_ATTACHMENTS_MAX_COUNT = 20;
export type LocalFileMode = "dual" | "local_only";
export type LocalVisionFrameMime = "image/webp" | "image/jpeg" | "image/png";

const ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;
const STAGED_UUID_PREFIX_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})_(.+)$/i;
const STAGED_HEX_PREFIX_RE = /^[0-9a-z-]{6,64}_(.+)$/i;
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

/** True iff normalized POSIX relative path is strictly under `.anet/local-attachments/` (excluding internal `reply-index.json*`). */
export function isInboundLocalAttachmentRelPath(relPosix: string): boolean {
  if (!relPosix.startsWith(`${LOCAL_ATTACHMENTS_SUBDIR}/`)) return false;
  const rest = relPosix.slice(LOCAL_ATTACHMENTS_SUBDIR.length + 1);
  if (rest.length === 0 || rest.startsWith("/")) return false;
  const lowerRest = rest.toLowerCase();
  if (lowerRest === "reply-index.json" || lowerRest.startsWith(".reply-index.json")) {
    return false;
  }
  return true;
}

function hasAnetAncestor(relPosix: string, rootAbsPosix = ""): boolean {
  const relSegs = relPosix.split("/").filter((s) => s !== "" && s !== ".").map((s) => s.toLowerCase());
  const rootSegs = rootAbsPosix.split("/").filter((s) => s !== "" && s !== ".").map((s) => s.toLowerCase());
  return rootSegs.includes(".anet") || relSegs.slice(0, -1).includes(".anet");
}

function isProtectedBasename(base: string, inAnetContext = false): boolean {
  const trimmed = base.trim();
  if (!trimmed) return false;
  if (secretReasonFor(trimmed) !== null) return true;
  if (inAnetContext) {
    const lower = trimmed.toLowerCase();
    if (ANET_PRIVATE_BASENAME_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      return true;
    }
  }
  return false;
}

/**
 * Credential denylist check aligned 1:1 with `node-files.ts` / Rust `local_node_fs.rs`.
 * Checks:
 *  - full normalized relative path (`relPosix`) with optional `rootAbsPosix`
 *  - staged `<uuid>_<origName>` (and `<prefix>_<origName>` inside `.anet/local-attachments/`)
 *    filename suffix so staged copies of `.env`, `secrets.yaml`, `token.json`,
 *    `.pgpass`, `passwd`, `config.json`, `*.jks`, `id_ed25519`, `*.pem`, `*.key`
 *    are blocked while staged `TokenService.ts`, `tokenizer.json`, `password-reset.tsx`
 *    remain allowed
 *  - optional client-supplied `displayName`
 */
export function isSecretLocalAttachment(
  relPosix: string,
  rootAbsPosix = "",
  displayName?: string,
): boolean {
  if (secretReasonFor(relPosix, rootAbsPosix) !== null) return true;

  const inAnet = hasAnetAncestor(relPosix, rootAbsPosix);
  const inStaging = isInboundLocalAttachmentRelPath(relPosix);
  const base = relPosix.split("/").pop() ?? "";
  if (base) {
    const uuidMatch = STAGED_UUID_PREFIX_RE.exec(base);
    if (uuidMatch?.[1]) {
      if (isProtectedBasename(uuidMatch[1], inAnet)) return true;
    } else if (inStaging) {
      const hexMatch = STAGED_HEX_PREFIX_RE.exec(base);
      if (hexMatch?.[1] && isProtectedBasename(hexMatch[1], inAnet)) return true;
    }
  }

  if (typeof displayName === "string" && displayName.trim().length > 0) {
    const cleanDisplay = toPosixRelPath(displayName.trim()).split("/").pop() ?? "";
    if (cleanDisplay && isProtectedBasename(cleanDisplay, inAnet)) return true;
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

function normalizedMetaName(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function normalizedMetaMime(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

function matchesStrippedAttachment(base: Record<string, unknown>, local: Record<string, unknown>): boolean {
  const bName = normalizedMetaName(base.name);
  const lName = normalizedMetaName(local.name);
  if (!bName || !lName || bName !== lName) return false;
  const bSize = typeof base.size === "number" && Number.isFinite(base.size) ? base.size : null;
  const lSize = typeof local.size === "number" && Number.isFinite(local.size) ? local.size : null;
  if (bSize === null || lSize === null || bSize !== lSize) return false;
  const bMime = normalizedMetaMime(base.mime);
  const lMime = normalizedMetaMime(local.mime);
  if (bMime && lMime && bMime !== lMime) return false;
  return true;
}

export const HUB_ATTACHMENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

// Only the opaque identifier is portable. Never treat sender-provided data as a
// download origin, follow a link, or parse an attachment out of ordinary text.
function normalizeHubReference(raw: Record<string, unknown>): Record<string, unknown> | null {
  const { fileId, mediaType, url, ...entry } = raw;
  let id = entry.file_id;
  if (id != null && (typeof id !== "string" || !HUB_ATTACHMENT_ID.test(id))) return null;
  if (fileId !== undefined) {
    if (typeof fileId !== "string" || !HUB_ATTACHMENT_ID.test(fileId)
        || (id !== undefined && id !== fileId)) return null;
    id = fileId;
  }
  for (const ref of [url, entry.path]) {
    if (typeof ref !== "string" || !ref.startsWith("/api/files/")) continue;
    const value = ref.slice("/api/files/".length);
    if (!HUB_ATTACHMENT_ID.test(value) || (id !== undefined && id !== value)) return null;
    id = value;
  }
  if (id !== undefined) {
    entry.file_id = id;
    if (typeof entry.path === "string" && entry.path.startsWith("/api/files/")) delete entry.path;
  } else if (url !== undefined && !entry.local_rel_path && !entry.path) {
    return null;
  }
  if (entry.mime === undefined && typeof mediaType === "string") entry.mime = mediaType;
  return entry;
}

/**
 * #6012 (P0 #1) — Merge `meta.attachments` and `meta.local_attachments` without
 * producing duplicate entries when an old Hub (.319) stripped `local_rel_path`
 * from `meta.attachments`:
 *  1. Entries sharing the same `file_id` are merged in-place.
 *  2. An entry in `meta.attachments` lacking `local_rel_path` that matches an
 *     unclaimed `meta.local_attachments` entry on `(name, size, mime)` receives
 *     `local_rel_path` / `local_node_id` in-place (1-to-1) so the model receives
 *     1 attachment instead of `[p, p]`.
 *  3. Remaining `local_only` entries from `meta.local_attachments` are appended
 *     up to `LOCAL_ATTACHMENTS_MAX_COUNT` (20).
 */
export function mergeInboundAttachmentDescriptors(
  meta: Record<string, unknown> | null | undefined,
  expectedNodeId: string | null | undefined,
  maxCount = LOCAL_ATTACHMENTS_MAX_COUNT,
  onInvalid?: (code: "file_id_invalid") => void,
): Array<Record<string, unknown>> {
  const cap = Math.max(0, Math.min(maxCount, LOCAL_ATTACHMENTS_MAX_COUNT));
  const merged: Array<Record<string, unknown>> = [];
  const seenBase = new Set<string>();

  if (Array.isArray(meta?.attachments)) {
    for (const raw of meta.attachments.slice(0, cap)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const a = normalizeHubReference(raw as Record<string, unknown>);
      if (!a) {
        onInvalid?.("file_id_invalid");
        continue;
      }
      const hasRef =
        typeof a.file_id === "string"
        || typeof a.path === "string"
        || typeof a.local_rel_path === "string";
      if (!hasRef) continue;
      const key = `${typeof a.file_id === "string" ? a.file_id : ""}|${typeof a.local_rel_path === "string" ? a.local_rel_path : ""}|${typeof a.path === "string" ? a.path : ""}`;
      if (seenBase.has(key)) continue;
      seenBase.add(key);
      merged.push({ ...a });
    }
  }

  const sanitizedLocals = sanitizeInboundLocalAttachments(meta?.local_attachments, expectedNodeId, cap);
  if (sanitizedLocals.length === 0) return merged;

  const claimedBaseIndices = new Set<number>();
  const seenLocalRelPaths = new Set<string>(
    merged
      .map((m) => (typeof m.local_rel_path === "string" ? m.local_rel_path : ""))
      .filter(Boolean),
  );

  for (const local of sanitizedLocals) {
    const localFileId = typeof local.file_id === "string" && local.file_id.length > 0 ? local.file_id : "";
    const localRel = typeof local.local_rel_path === "string" ? local.local_rel_path : "";
    const localNodeId = typeof local.local_node_id === "string" ? local.local_node_id : "";

    // Pass 1: exact `file_id` match
    let matchedIdx = -1;
    if (localFileId) {
      matchedIdx = merged.findIndex(
        (b, idx) => !claimedBaseIndices.has(idx) && typeof b.file_id === "string" && b.file_id === localFileId,
      );
    }

    // Pass 2: old Hub (.319) stripped `local_rel_path` from `meta.attachments` → match on (name, size, mime)
    if (matchedIdx < 0) {
      matchedIdx = merged.findIndex(
        (b, idx) =>
          !claimedBaseIndices.has(idx)
          && !(typeof b.local_rel_path === "string" && b.local_rel_path.length > 0)
          && matchesStrippedAttachment(b, local),
      );
    }

    if (matchedIdx >= 0) {
      claimedBaseIndices.add(matchedIdx);
      const target = merged[matchedIdx]!;
      if (!(typeof target.local_rel_path === "string" && target.local_rel_path.length > 0)) {
        target.local_rel_path = localRel;
        target.local_node_id = localNodeId;
        if (typeof target.file_id !== "string" && typeof local.local_only === "boolean") {
          target.local_only = local.local_only;
        }
        if (localRel) seenLocalRelPaths.add(localRel);
      }
      continue;
    }

    // Pass 3: standalone local_only attachment (not present in Hub meta.attachments)
    if (localRel && seenLocalRelPaths.has(localRel)) continue;
    if (merged.length >= cap) break;
    if (localRel) seenLocalRelPaths.add(localRel);
    merged.push({ ...local });
  }

  return merged;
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

export interface InboundTaskMessageLike {
  type?: string;
  from_session?: string;
  meta?: unknown;
  meta_json?: string | null;
}

function parseInboundMessageMeta(msg: InboundTaskMessageLike | null | undefined): Record<string, unknown> | null {
  if (!msg || typeof msg !== "object") return null;
  if (msg.meta && typeof msg.meta === "object" && !Array.isArray(msg.meta)) {
    return msg.meta as Record<string, unknown>;
  }
  if (typeof msg.meta_json === "string" && msg.meta_json.length > 0) {
    try {
      const parsed = JSON.parse(msg.meta_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* ignore malformed meta_json */ }
  }
  return null;
}

/** Hub `/health` capability proving the server strips spoofed `meta.sender_is_node_owner` and stamps it authoritatively. */
export const HUB_CAPABILITY_TASK_SENDER_IS_NODE_OWNER = "task_sender_is_node_owner";

/** Parse a Hub `/health` JSON body and return true iff `capabilities` advertises `task_sender_is_node_owner`. */
export function healthBodySupportsSenderIsNodeOwner(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const caps = (body as { capabilities?: unknown }).capabilities;
  return Array.isArray(caps) && caps.includes(HUB_CAPABILITY_TASK_SENDER_IS_NODE_OWNER);
}

export interface HubSenderIsNodeOwnerProber {
  /** Probe Hub `/health` (cached with TTL & concurrent deduplication). Strictly fail-closed on errors or old Hubs. */
  probe(): Promise<boolean>;
  /** Synchronous read of cached capability (returns `false` when unprobed, expired, or unsupported). */
  getCached(): boolean;
  /** Feed an already-fetched `/health` JSON body (e.g. from the shared boot probe) into the cache. */
  observeHealthBody(body: unknown): boolean;
}

/**
 * #6012 Blocker B — Fail-closed Hub `/health` capability prober for
 * `task_sender_is_node_owner`. Older Hubs (< #4097) do not strip client-supplied
 * `meta.sender_is_node_owner`, so nodes MUST verify that the connected Hub
 * advertises this capability before trusting `meta.sender_is_node_owner === true`.
 */
export function createHubSenderIsNodeOwnerProber(opts: {
  hubUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  ttlMs?: number;
  failureRetryMs?: number;
  now?: () => number;
  onProbe?: (supported: boolean, error?: unknown) => void;
}): HubSenderIsNodeOwnerProber {
  const baseUrl = typeof opts.hubUrl === "string" ? opts.hubUrl.trim().replace(/\/+$/, "") : "";
  const fetchFn = opts.fetch ?? fetch;
  const timeoutMs = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : 2500;
  const ttlMs = typeof opts.ttlMs === "number" && opts.ttlMs >= 0 ? opts.ttlMs : 5 * 60_000;
  const failureRetryMs = typeof opts.failureRetryMs === "number" && opts.failureRetryMs >= 0 ? opts.failureRetryMs : 30_000;
  const nowFn = opts.now ?? (() => Date.now());

  let cachedValue: boolean | null = null;
  let cachedExpiresAt = 0;
  let inFlight: Promise<boolean> | null = null;

  const observeHealthBody = (body: unknown): boolean => {
    const supported = healthBodySupportsSenderIsNodeOwner(body);
    cachedValue = supported;
    cachedExpiresAt = nowFn() + ttlMs;
    return supported;
  };

  const getCached = (): boolean => {
    if (cachedValue !== true) return false;
    return nowFn() < cachedExpiresAt;
  };

  const probe = async (): Promise<boolean> => {
    if (cachedValue !== null && nowFn() < cachedExpiresAt) {
      return cachedValue;
    }
    if (!baseUrl) {
      cachedValue = false;
      cachedExpiresAt = nowFn() + failureRetryMs;
      return false;
    }
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const res = await fetchFn(`${baseUrl}/health`, { signal: ctl.signal });
        if (!res.ok) {
          cachedValue = false;
          cachedExpiresAt = nowFn() + failureRetryMs;
          opts.onProbe?.(false, new Error(`HTTP ${res.status}`));
          return false;
        }
        const body = await res.json();
        const supported = observeHealthBody(body);
        opts.onProbe?.(supported);
        return supported;
      } catch (err) {
        cachedValue = false;
        cachedExpiresAt = nowFn() + failureRetryMs;
        opts.onProbe?.(false, err);
        return false;
      } finally {
        clearTimeout(timer);
        inFlight = null;
      }
    })();
    return inFlight;
  };

  return { probe, getCached, observeHealthBody };
}

/**
 * #6012 follow-up — Determine whether an inbound Hub task was authenticated as
 * sent by this node's human owner (never trusting spoofable fields like
 * `from_session`).
 *
 * Trust rules (strictly fail-closed):
 *  - Connected Hub MUST advertise `task_sender_is_node_owner` on `/health`
 *    (`hubSupportsSenderIsNodeOwner === true`; defaults to `false`). On older
 *    Hubs that do not strip client-supplied `meta.sender_is_node_owner`, even
 *    `meta: { auth_origin: "user", sender_is_node_owner: true }` MUST fail closed.
 *  - Message type must be `task` or `broadcast` (never `reply` / `message`).
 *  - Hub-stamped `meta.auth_origin` MUST equal `"user"` (Hub overwrites this
 *    from token facts: peer agent `ntok_` always receives `"node"`, scheduler
 *    receives `"hub_scheduler"`, unauthenticated receives `"legacy"`).
 *  - Hub-stamped `meta.sender_is_node_owner` MUST be strictly `true` (missing,
 *    `false`, or non-boolean values fail closed so ownerless nodes, non-owner
 *    humans, and un-stamped callers can never bypass the boundary).
 */
export function isTrustedInboundLocalOwnerMessage(
  msg: InboundTaskMessageLike | null | undefined,
  hubSupportsSenderIsNodeOwner = false,
): boolean {
  if (hubSupportsSenderIsNodeOwner !== true) return false;
  if (!msg || typeof msg !== "object") return false;
  const msgType = msg.type ?? "task";
  if (msgType !== "task" && msgType !== "broadcast") return false;
  const meta = parseInboundMessageMeta(msg);
  if (!meta) return false;
  return meta.auth_origin === "user" && meta.sender_is_node_owner === true;
}

export type InboundLocalResolveResult =
  | { ok: true; localPath: string; relPath: string; bytes: number; ctimeMs: number }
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
  /** #6012 follow-up — true when Hub-authenticated sender is this node's human owner (fail-closed default: false). */
  trustedOwnerSender?: boolean;
  /** #6012 follow-up — optional check returning true iff `relPath` was previously issued in this node's own `reply-index.json`. */
  isInOwnReplyIndex?: (relPath: string) => boolean;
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

  // #6012 follow-up — Trusted-source boundary (fail-closed BEFORE touching the target staging file on disk):
  // Only allow local staging direct-read when the task came from this node's human owner OR
  // the exact normalized `local_rel_path` was previously issued in this node's own `reply-index.json`.
  const trustedByOwner = opts.trustedOwnerSender === true;
  const trustedByReplyIndex = !trustedByOwner && opts.isInOwnReplyIndex?.(rel) === true;
  if (!trustedByOwner && !trustedByReplyIndex) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "local_rel_path rejected: untrusted sender (requires node owner or own reply-index)",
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
  let ctimeMs: number;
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
    ctimeMs = finalSt.ctimeMs;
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

  return { ok: true, localPath: fileReal, relPath: relReal, bytes: leafSize, ctimeMs };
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

const ALLOWED_LOCAL_VISION_MIMES = new Set<LocalVisionFrameMime>([
  "image/webp",
  "image/jpeg",
  "image/png",
]);

/** #6639 — Detect allowed vision keyframe MIME from real binary magic bytes. */
export function detectLocalImageMagicMime(header: Uint8Array): LocalVisionFrameMime | null {
  if (
    header.length >= 12 &&
    header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
    header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50
  ) {
    return "image/webp";
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    header.length >= 8 &&
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
  ) {
    return "image/png";
  }
  return null;
}

export type LocalIpcVisionFrameResolution =
  | {
      ok: true;
      absPath: string;
      relPath: string;
      size: number;
      mime: LocalVisionFrameMime;
    }
  | {
      ok: false;
      kind: "missing" | "security_reject" | "size_exceeded" | "node_mismatch";
      code: "not_found" | "untrusted_local_path" | "size_exceeded" | "invalid_vision_frame";
      reason: string;
    };

/**
 * #6639 — Strictly validate & resolve a same-host Local IPC vision keyframe
 * (`local_rel_path`) for zero-cloud local reading:
 *  - Confined to `<projectDir>/.anet/local-attachments/` via `#6012` boundary
 *    (normalized POSIX rel path, no `..`, segment-by-segment `lstat` anti-symlink,
 *    `nlink === 1` anti-hardlink, `realpath` containment, credential denylist).
 *  - Opened with `O_NOFOLLOW` + `fstat` re-check (`size <= 2 MiB`, `nlink === 1`)
 *    and magic-bytes verification (`image/webp`, `image/jpeg`, `image/png`).
 *  - Never leaks host absolute paths in error reasons.
 */
export function resolveLocalIpcVisionFrame(opts: {
  projectDir: string;
  localRelPath: unknown;
  expectedNodeId: string;
  declaredMime?: unknown;
  maxBytes?: number;
}): LocalIpcVisionFrameResolution {
  const cap =
    typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.min(opts.maxBytes, LOCAL_VISION_FRAME_MAX_BYTES)
      : LOCAL_VISION_FRAME_MAX_BYTES;

  let declaredMime: LocalVisionFrameMime | null = null;
  if (opts.declaredMime !== undefined && opts.declaredMime !== null && opts.declaredMime !== "") {
    if (typeof opts.declaredMime !== "string") {
      return {
        ok: false,
        kind: "security_reject",
        code: "invalid_vision_frame",
        reason: "vision frame mime must be a string",
      };
    }
    const normMime = opts.declaredMime.trim().toLowerCase();
    if (!ALLOWED_LOCAL_VISION_MIMES.has(normMime as LocalVisionFrameMime)) {
      return {
        ok: false,
        kind: "security_reject",
        code: "invalid_vision_frame",
        reason: "vision frame mime is not an allowed image format",
      };
    }
    declaredMime = normMime as LocalVisionFrameMime;
  }

  if (typeof opts.localRelPath !== "string" || !opts.localRelPath.trim()) {
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "local_rel_path must be a non-empty relative path",
    };
  }

  const base = resolveInboundLocalAttachment({
    projectDir: opts.projectDir,
    localRelPath: opts.localRelPath,
    expectedNodeId: opts.expectedNodeId,
    localNodeId: opts.expectedNodeId,
    trustedOwnerSender: true,
    maxBytes: cap,
  });
  if (!base.ok) return base;

  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(base.localPath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (err: any) {
    if (err?.code === "ELOOP") {
      return {
        ok: false,
        kind: "security_reject",
        code: "untrusted_local_path",
        reason: "symlink rejected when opening local vision frame",
      };
    }
    if (err?.code === "ENOENT") {
      return {
        ok: false,
        kind: "missing",
        code: "not_found",
        reason: "local vision frame does not exist on this host",
      };
    }
    return {
      ok: false,
      kind: "security_reject",
      code: "untrusted_local_path",
      reason: "local vision frame cannot be opened safely",
    };
  }

  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      return {
        ok: false,
        kind: "security_reject",
        code: "untrusted_local_path",
        reason: "local vision frame is not a regular file",
      };
    }
    if (typeof fst.nlink === "number" && fst.nlink > 1) {
      return {
        ok: false,
        kind: "security_reject",
        code: "untrusted_local_path",
        reason: "hardlink rejected for local vision frame",
      };
    }
    if (fst.size <= 0) {
      return {
        ok: false,
        kind: "security_reject",
        code: "invalid_vision_frame",
        reason: "local vision frame is empty",
      };
    }
    if (fst.size > cap) {
      return {
        ok: false,
        kind: "size_exceeded",
        code: "size_exceeded",
        reason: `local vision frame size ${fst.size} exceeds cap ${cap} bytes`,
      };
    }
    const header = Buffer.alloc(16);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    const detectedMime = detectLocalImageMagicMime(header.subarray(0, bytesRead));
    if (!detectedMime) {
      return {
        ok: false,
        kind: "security_reject",
        code: "invalid_vision_frame",
        reason: "local vision frame magic bytes do not match an allowed image format",
      };
    }
    if (declaredMime && declaredMime !== detectedMime) {
      return {
        ok: false,
        kind: "security_reject",
        code: "invalid_vision_frame",
        reason: "local vision frame mime does not match image header",
      };
    }
    return {
      ok: true,
      absPath: base.localPath,
      relPath: base.relPath,
      size: fst.size,
      mime: detectedMime,
    };
  } finally {
    try { closeSync(fd); } catch {}
  }
}
