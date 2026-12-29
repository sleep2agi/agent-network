/**
 * 回复里的「本机文件链接」→ 自动上传成附件。
 *
 * 2026-09-14 真机:外部团队节点 回复「[下载测试报告(PDF)](/data/workspaces/…/report.pdf)」—— 那是它自己机器上的路径,hub 上没有
 * 这个文件,桌面端只剩一行文字,人看到的是「发文件失败」。agent 想给人发文件,此前只有手工 curl /api/upload 一条路,
 * 没有 runtime 会自动做,所以每个 agent 都会这么写。这里在 sendReply 前把这类链接找出来、校验、上传、改写成
 * `/api/files/<id>` 并附上 attachments;上传不了的在链接后注明原因,不吞。纯逻辑在此,上传由调用方注入。
 */
import { closeSync, constants as fsConstants, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, extname, posix, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeOutboundLocalRelPath,
  isPathSecretAgainstRoots,
  LOCAL_ATTACHMENT_MAX_BYTES,
  type LocalFileMode,
} from "./local-attachment-path";

export const REPLY_FILE_MAX_BYTES = 12 * 1024 * 1024; // = hub MAX_UPLOAD_BYTES
export const REPLY_FILE_MAX_COUNT = 6;
/** 内容级密钥嗅探上限（仅扫描 ≤ 1 MiB 的文本/配置文件，避免大文件内存开销）。 */
export const REPLY_FILE_CONTENT_SNIFF_MAX_BYTES = 1024 * 1024;

export const PROTECTED_REPLY_FILE_REASON = "凭据或受保护文件禁止作为附件发送";
export const SECRET_CONTENT_REPLY_FILE_REASON = "文件内容命中受保护凭据或密钥，禁止作为附件发送";
export const UNREADABLE_CONTENT_REPLY_FILE_REASON = "无法校验文件内容，禁止作为附件发送";

/** 回复附件自动上传专用受保护文件名（小写精确匹配，含剥离常见备份/编辑器后缀后的基名）。 */
const REPLY_PROTECTED_EXACT_BASENAMES = new Set([
  "opencode.json",
  "opencode.jsonc",
  "config.json",
  "config.toml",
  "auth.json",
  ".env",
]);

/** 回复附件自动上传专用受保护文件名前缀（小写匹配）。 */
const REPLY_PROTECTED_BASENAME_PREFIXES = [
  "opencode.db",
  "commhub.db",
  "id_rsa",
  "id_ed25519",
];

const REPLY_BACKUP_STRIP_EXTS = [".bak", ".old", ".backup", ".orig", ".save", ".swp", ".swo"] as const;

/** 需要进行 Fail-Closed 内容级密钥嗅探的小体积文本/配置扩展名（含无扩展名文件）。 */
const CONTENT_SNIFF_TEXT_EXTS = new Set([
  "",
  ".json",
  ".jsonc",
  ".json5",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".properties",
  ".env",
  ".txt",
  ".log",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".xml",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
]);

function stripReplyBackupWrappers(baseLower: string): string[] {
  const out = new Set<string>([baseLower]);
  const queue = [baseLower];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const candidates: string[] = [];
    if (cur.endsWith("~") && cur.length > 1) candidates.push(cur.slice(0, -1));
    if (cur.startsWith("#") && cur.endsWith("#") && cur.length > 2) candidates.push(cur.slice(1, -1));
    if (cur.startsWith(".#") && cur.length > 2) candidates.push(cur.slice(2));
    if (cur.startsWith(".") && (cur.endsWith(".swp") || cur.endsWith(".swo")) && cur.length > 5) {
      candidates.push(cur.slice(1, -4));
    }
    for (const ext of REPLY_BACKUP_STRIP_EXTS) {
      if (cur.endsWith(ext) && cur.length > ext.length) {
        candidates.push(cur.slice(0, -ext.length));
      }
    }
    for (const next of candidates) {
      if (next && !out.has(next)) {
        out.add(next);
        queue.push(next);
      }
    }
  }
  return [...out];
}

function isReplyProtectedBasename(rawName: string): boolean {
  const trimmed = rawName.trim().toLowerCase();
  if (!trimmed) return false;
  for (const base of stripReplyBackupWrappers(trimmed)) {
    if (REPLY_PROTECTED_EXACT_BASENAMES.has(base)) return true;
    if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) return true;
    if (/^(?:credentials|secrets)[^/\\]*\.json$/.test(base)) return true;
    if (/\.(?:pem|key|p12|pfx)$/.test(base)) return true;
    if (REPLY_PROTECTED_BASENAME_PREFIXES.some((prefix) => base.startsWith(prefix))) return true;
  }
  return false;
}

/**
 * 回复附件自动上传受保护路径判定（组合既有 `isPathSecretAgainstRoots` 与更严格的回复自动上传黑名单）。
 * 覆盖 `opencode.json` / `opencode.jsonc` / `config.json` / `config.toml` / `.env` / `.env.*` / `*.env` /
 * `credentials*.json` / `secrets*.json` / `*.pem` / `*.key` / `*.p12` / `*.pfx` / `id_rsa*` / `id_ed25519*` /
 * `opencode.db*` / `commhub.db*` 以及 `.anet/nodes/<node>/config.json`、`.claude/`、`.codex/` 等受保护路径。
 */
export function isProtectedReplyAttachmentPath(
  realPath: string,
  roots: readonly string[],
  rawPath?: string,
): boolean {
  if (isPathSecretAgainstRoots(realPath, roots)) return true;
  if (isReplyProtectedBasename(basename(realPath))) return true;
  if (rawPath && isReplyProtectedBasename(basename(rawPath))) return true;
  return false;
}

const KNOWN_SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ntok|utok)_[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/,
];

const BEARER_TOKEN_RE = /\bBearer\s+([A-Za-z0-9._~+\x2f-]{20,}=*)(?=$|[\s"'`,;)}\]])/g;

const SECRET_KV_RE = /(?:^|[\s{,;\[])["']?(api[_-]?key|authorization|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|bearer[_-]?token|x-api-key)["']?\s*[:=]\s*(?:"([^"\r\n]{1,512})"|'([^'\r\n]{1,512})'|([^\s"'`,;}\]]{1,512}))/gim;

const PLACEHOLDER_WORDS_RE = /^(?:your[_-]?.*|replace[_-]?me|change[_-]?me|placeholder|example(?:[_-].*)?|dummy(?:[_-].*)?|sample(?:[_-].*)?|test(?:[_-].*)?|fake(?:[_-].*)?|redacted|masked|none|null|undefined|true|false)$/i;

function isPlaceholderSecretValue(rawVal: string): boolean {
  const val = rawVal.trim();
  if (!val) return true;
  // OpenCode `{env:VAR}`, `${VAR}`, `{{VAR}}`, `$VAR`, `<placeholder>`
  if (/\{env:[^}]+\}/i.test(val)) return true;
  if (/\$\{[^}]+\}/.test(val) || /\{\{[^}]+\}\}/.test(val)) return true;
  if (/^(?:(?:Bearer|Token|Basic)\s+)?\$[A-Za-z_][A-Za-z0-9_]*$/i.test(val)) return true;
  if (/^(?:(?:Bearer|Token|Basic)\s+)?<[^>\s][^>]*>$/i.test(val)) return true;
  // Masked / redacted strings
  if (/\*{3,}|•{3,}|\.\.\.|\[redacted\]/i.test(val)) return true;
  // Pure UPPER_SNAKE_CASE env-var name references (letters + underscore only, zero digits)
  if (/^[A-Z][A-Z_]{2,63}$/.test(val) && val.includes("_")) return true;
  if (PLACEHOLDER_WORDS_RE.test(val)) return true;
  return false;
}

function shannonEntropy(str: string): number {
  const counts = new Map<string, number>();
  for (const ch of str) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / str.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelyPlaintextSecretValue(rawVal: string): boolean {
  const trimmed = rawVal.trim();
  if (isPlaceholderSecretValue(trimmed)) return false;
  const authMatch = /^(?:Bearer|Token|Basic)\s+(\S+)$/i.exec(trimmed);
  const candidate = authMatch ? authMatch[1]! : trimmed;
  if (isPlaceholderSecretValue(candidate)) return false;
  if (/\s/.test(candidate)) return false;
  if (candidate.length < 16) return false;
  // Reject URLs or file paths stored in a field
  if (/^https?:\/\//i.test(candidate) || candidate.startsWith("/")) return false;
  const distinct = new Set(candidate).size;
  if (distinct < 6) return false;
  const classes =
    (/[a-z]/.test(candidate) ? 1 : 0) +
    (/[A-Z]/.test(candidate) ? 1 : 0) +
    (/[0-9]/.test(candidate) ? 1 : 0) +
    (/[^A-Za-z0-9]/.test(candidate) ? 1 : 0);
  if (shannonEntropy(candidate) >= 3.2) return true;
  return classes >= 2 && distinct >= 8;
}

/**
 * 纯函数：嗅探小体积文本/配置文件内容是否包含明文凭据或密钥。
 * 命中时返回 `true`（仅返回布尔值，绝不回传匹配的明文片段）。
 */
export function containsPlaintextSecret(content: string): boolean {
  if (!content) return false;
  for (const re of KNOWN_SECRET_TOKEN_PATTERNS) {
    if (re.test(content)) return true;
  }
  BEARER_TOKEN_RE.lastIndex = 0;
  let bearerMatch: RegExpExecArray | null;
  while ((bearerMatch = BEARER_TOKEN_RE.exec(content)) !== null) {
    const token = bearerMatch[1] ?? "";
    if (!isPlaceholderSecretValue(token) && new Set(token).size >= 6) {
      return true;
    }
  }
  SECRET_KV_RE.lastIndex = 0;
  let kvMatch: RegExpExecArray | null;
  while ((kvMatch = SECRET_KV_RE.exec(content)) !== null) {
    const val = kvMatch[2] ?? kvMatch[3] ?? kvMatch[4] ?? "";
    if (isLikelyPlaintextSecretValue(val)) return true;
  }
  return false;
}

function shouldSniffReplyFileContent(name: string, size: number): boolean {
  if (size <= 0 || size > REPLY_FILE_CONTENT_SNIFF_MAX_BYTES) return false;
  return CONTENT_SNIFF_TEXT_EXTS.has(extname(name).toLowerCase());
}

function readBoundedUtf8ForSecretSniff(realPath: string, maxBytes: number): { ok: true; text: string } | { ok: false } {
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(realPath, fsConstants.O_RDONLY | noFollowFlag);
  } catch {
    return { ok: false };
  }
  try {
    const buf = Buffer.alloc(Math.min(maxBytes, REPLY_FILE_CONTENT_SNIFF_MAX_BYTES));
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, text: buf.subarray(0, offset).toString("utf8") };
  } catch {
    return { ok: false };
  } finally {
    try { closeSync(fd); } catch {}
  }
}
/**
 * 扫描上限(只限制「找几个链接」,不限制「能传几个」)。
 * 2026-11-23 真机:Windows 节点一条回复里前 6 个链接全是 `/C:/…`(当时必失败),第 7 个起写得出的文件
 * 连试都不试、静默留在正文里。上限必须按**成功数**算,不能按「匹配到第 6 个就收手」算。
 */
export const REPLY_FILE_MAX_SCAN = 50;

export interface LocalFileLink {
  /** 整个 `[label](target)` 原文,用于替换。 */
  readonly raw: string;
  readonly label: string;
  readonly target: string;
  /** 解析出的本地绝对路径(去掉 file:// 前缀;不解析相对路径)。 */
  readonly path: string;
}

/**
 * Windows 盘符绝对路径归一:`C:\a\b`、`C:/a/b`、`/C:/a/b` → `C:\a\b`。
 * 非 Windows 平台返回 null(Unix 上 `/C:/…` 只是个普通目录,不能乱改)。
 *
 * 2026-11-23 真机:Windows agy 节点把工作目录里的文件写成 `[x](/C:/Users/…/f.txt)` —— 带前导 `/` 的盘符写法
 * 既不是 `file:///`,也不匹配 `^[a-z]:`,旧实现直接跳过,Windows 端永远发不出文件。
 */
export function normalizeWin32Path(p: string, platform: string = process.platform): string | null {
  if (platform !== "win32") return null;
  const m = /^\/?([A-Za-z]):[\\/](.*)$/.exec(p);
  if (!m) return null;
  return `${m[1]}:\\${m[2].replace(/\//g, "\\")}`;
}

/**
 * markdown 链接里的空格按惯例写成 `%20`,过去只有 `file:///…` 会 decode,裸 `/…` 不解 → 带空格/中文的文件名
 * 永远 realpath 失败(2026-11-23 真机:mac 节点回复 10 个链接,`/…/中文 名字.txt` 直接判「不存在」)。
 * 解不开(比如文件名本身含裸 `%`)就原样返回,不因为一次 decode 失败丢掉链接。
 */
export function decodeLinkPath(p: string): string {
  try { return decodeURIComponent(p); } catch { return p; }
}

/** 只认 markdown 链接且目标像本机绝对路径:`/…`、`file:///…`、Windows 盘符 `C:\…`/`C:/…`/`/C:/…`。http(s)、/api/files/… 不算。
 *
 * `maxCount` 是**返回上限**(默认 6);扫描上限用 `REPLY_FILE_MAX_SCAN` 传入,让前面的失败链接不吃配额。
 * `windows` 最后一位,保持既有测试 `(text, undefined, false)` 可用。 */
export function findLocalFileLinks(text: string, maxCount: number = REPLY_FILE_MAX_COUNT, windows = process.platform === "win32"): LocalFileLink[] {
  const out: LocalFileLink[] = [];
  const re = /\[([^\]\n]{1,200})\]\(([^()\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const target = m[2];
    let path: string | null = null;
    const win = normalizeWin32Path(target, windows ? "win32" : process.platform);
    if (win) path = win;
    else if (/^file:\/\/\/[^/\\]/i.test(target)) {
      try { path = fileURLToPath(target, { windows }); } catch { continue; }
      if (windows) path = normalizeWin32Path(path, "win32") ?? path;
    } else if (windows ? /^[a-z]:[/\\]/i.test(target) : target.startsWith("/") && !target.startsWith("/api/") && !target.startsWith("//")) {
      path = decodeLinkPath(target);
    }
    if (!path || path.includes("\0") || !(windows ? win32 : posix).isAbsolute(path)) continue;
    out.push({ raw: m[0], label: m[1], target, path });
    if (out.length >= maxCount) break;
  }
  return out;
}

export type LocalFileCheck =
  | { ok: true; realPath: string; name: string; size: number; mime: string; exceedsMaxBytes?: boolean }
  | { ok: false; reason: string };

const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".md": "text/markdown", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".html": "text/html", ".htm": "text/html",
  ".zip": "application/zip", ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
export function mimeFor(name: string): string { return MIME[extname(name).toLowerCase()] ?? "application/octet-stream"; }

/**
 * 路径必须在允许的根目录之内(realpath 之后比,symlink 逃逸不算)、是普通文件、非凭据黑名单。
 * 默认要求 ≤ maxBytes；若 `opts.allowOverMaxBytes` 为 true（用于项目内大文件走 local_only 交付），
 * 超过 maxBytes 时返回 `ok: true, exceedsMaxBytes: true` 由上层决定是否本机直传。
 */
export function checkLocalFile(
  path: string,
  roots: readonly string[],
  maxBytes = REPLY_FILE_MAX_BYTES,
  opts?: { allowOverMaxBytes?: boolean },
): LocalFileCheck {
  let real: string;
  try { real = realpathSync(path); } catch { return { ok: false, reason: "文件不存在" }; }
  const inside = roots.some((r) => {
    let rr: string; try { rr = realpathSync(r); } catch { return false; }
    return real === rr || real.startsWith(rr.endsWith(sep) ? rr : rr + sep);
  });
  if (!inside) return { ok: false, reason: "不在节点的工作目录或家目录内" };
  if (isProtectedReplyAttachmentPath(real, roots, path)) {
    return { ok: false, reason: PROTECTED_REPLY_FILE_REASON };
  }
  let st; try { st = statSync(real); } catch { return { ok: false, reason: "无法读取" }; }
  if (!st.isFile()) return { ok: false, reason: "不是普通文件" };
  if (typeof st.nlink === "number" && st.nlink > 1) return { ok: false, reason: "硬链接文件禁止作为附件发送" };
  if (st.size === 0) return { ok: false, reason: "空文件" };
  if (st.size > LOCAL_ATTACHMENT_MAX_BYTES) {
    return { ok: false, reason: `超过 ${Math.round(LOCAL_ATTACHMENT_MAX_BYTES / 1024 / 1024)} MB 本机附件上限` };
  }
  const exceedsMaxBytes = st.size > maxBytes;
  if (exceedsMaxBytes && !opts?.allowOverMaxBytes) {
    return { ok: false, reason: `超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限` };
  }
  const name = basename(real);
  if (shouldSniffReplyFileContent(name, st.size)) {
    const sample = readBoundedUtf8ForSecretSniff(real, st.size);
    if (!sample.ok) {
      return { ok: false, reason: UNREADABLE_CONTENT_REPLY_FILE_REASON };
    }
    if (containsPlaintextSecret(sample.text)) {
      return { ok: false, reason: SECRET_CONTENT_REPLY_FILE_REASON };
    }
  }
  return {
    ok: true,
    realPath: real,
    name,
    size: st.size,
    mime: mimeFor(name),
    ...(exceedsMaxBytes ? { exceedsMaxBytes: true } : {}),
  };
}

export interface UploadedFile {
  file_id?: string;
  name: string;
  mime: string;
  size: number;
  local_rel_path?: string;
  local_only?: boolean;
  local_node_id?: string;
}

export interface ReplyAttachment {
  type: "file";
  file_id?: string;
  name: string;
  mime: string;
  size: number;
  local_rel_path?: string;
  local_only?: boolean;
  local_node_id?: string;
}

/** P1 脱敏 — 上传/读取异常绝不原样拼接 e.message，避免泄露宿主机绝对路径、URL 或凭据。 */
export function sanitizeUploadErrorReason(err: unknown): string {
  const code = typeof (err as { code?: unknown })?.code === "string" ? String((err as { code?: string }).code).toUpperCase() : "";
  const rawMsg = typeof (err as { message?: unknown })?.message === "string"
    ? String((err as { message?: string }).message).trim()
    : typeof err === "string"
      ? err.trim()
      : "";
  if (
    /^(ENOENT|EACCES|EPERM|EISDIR|EBUSY|EMFILE|ENAMETOOLONG|ELOOP|ENOTDIR)$/.test(code)
    || /\b(ENOENT|EACCES|EPERM|EISDIR|ELOOP)\b/i.test(rawMsg)
    || /\bopen\s+['"]/i.test(rawMsg)
  ) {
    return "文件读取失败";
  }
  const httpMatch = /^HTTP\s+(\d{3})$/i.exec(rawMsg);
  if (httpMatch) {
    return `上传失败(HTTP ${httpMatch[1]})`;
  }
  return "上传失败";
}
/** Blocker #6 — Extract only a sanitized basename for error annotations; never leak host absolute paths. */
function safeErrorBasename(rawPath: string): string {
  const seg = rawPath.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return seg.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 128);
}

/** 把上传成功的链接目标换成 `/api/files/<id>`(桌面端按附件卡片渲染)；纯本机附件改写为无绝对路径、无报错的简洁标注；失败的在标签后注明原因（仅保留脱敏文件名，绝不输出宿主机绝对路径）。 */
export function rewriteReplyLinks(
  text: string,
  results: ReadonlyArray<{ link: LocalFileLink; uploaded?: UploadedFile; reason?: string }>,
): { text: string; attachments: ReplyAttachment[] } {
  let out = text;
  const attachments: ReplyAttachment[] = [];
  for (const r of results) {
    if (r.uploaded) {
      const att: ReplyAttachment = {
        type: "file",
        ...(r.uploaded.file_id ? { file_id: r.uploaded.file_id } : {}),
        name: r.uploaded.name,
        mime: r.uploaded.mime,
        size: r.uploaded.size,
        ...(r.uploaded.local_rel_path ? { local_rel_path: r.uploaded.local_rel_path } : {}),
        ...(r.uploaded.local_only ? { local_only: true } : {}),
        ...(r.uploaded.local_node_id ? { local_node_id: r.uploaded.local_node_id } : {}),
      };
      if (r.uploaded.file_id) {
        out = out.replace(r.link.raw, `[${r.link.label}](/api/files/${r.uploaded.file_id})`);
      } else if (r.uploaded.local_rel_path) {
        out = out.replace(r.link.raw, `${r.link.label} (\`${r.uploaded.local_rel_path}\`)`);
      } else {
        out = out.replace(r.link.raw, r.link.label);
      }
      attachments.push(att);
    } else {
      const safeName = safeErrorBasename(r.link.path);
      out = out.replace(
        r.link.raw,
        safeName
          ? `${r.link.label}(文件未上传:${r.reason ?? "未知原因"};文件 ${safeName})`
          : `${r.link.label}(文件未上传:${r.reason ?? "未知原因"})`,
      );
    }
  }
  return { text: out, attachments };
}

/** 端到端(上传函数注入):找链接 → 校验 → 上传/本机直传 → 改写。没有本机链接时原样返回、零副作用。 */
export async function attachLocalFileLinks(
  text: string,
  deps: {
    roots: readonly string[];
    maxBytes?: number;
    /** #6012 — 当前节点 project_dir；项目内非凭据普通文件自动附带规范化 POSIX `local_rel_path`。 */
    projectDir?: string;
    /** #6012 — 当前节点 node_id；存在 `local_rel_path` 时一并附带，便于多节点同机校验。 */
    nodeId?: string;
    /** #6012 — `"local_only"` 时项目内文件（含 ≤12MB）直接跳过 Hub 上传以 `local_only: true` 交付。 */
    localFileMode?: LocalFileMode;
    upload: (file: { realPath: string; name: string; mime: string; size: number }) => Promise<UploadedFile>;
  },
): Promise<{ text: string; attachments: ReplyAttachment[]; uploaded: number; localOnly: number; failed: number }> {
  const links = findLocalFileLinks(text, REPLY_FILE_MAX_SCAN);
  if (links.length === 0) return { text, attachments: [], uploaded: 0, localOnly: 0, failed: 0 };
  const maxBytes = deps.maxBytes ?? REPLY_FILE_MAX_BYTES;
  const projectDir = deps.projectDir?.trim() || undefined;
  const nodeId = deps.nodeId?.trim() || undefined;
  const localFileMode: LocalFileMode = deps.localFileMode === "local_only" ? "local_only" : "dual";

  const results: Array<{ link: LocalFileLink; uploaded?: UploadedFile; reason?: string }> = [];
  let succeeded = 0;
  let localOnlyCount = 0;
  for (const link of links) {
    if (succeeded >= REPLY_FILE_MAX_COUNT) { results.push({ link, reason: `超过 ${REPLY_FILE_MAX_COUNT} 个附件上限` }); continue; }
    const check = checkLocalFile(link.path, deps.roots, maxBytes, { allowOverMaxBytes: Boolean(projectDir) });
    if (!check.ok) { results.push({ link, reason: check.reason }); continue; }

    // #6012 — Project-dir relative path check (strict realpath + zero symlink/hardlink + credential denylist).
    // Blocker #9 — Only emit local_rel_path / local_only when bound to a real non-empty nodeId.
    const localInfo = projectDir ? computeOutboundLocalRelPath(link.path, projectDir) : null;
    if (localInfo && !localInfo.ok && localInfo.reason === "secret") {
      results.push({ link, reason: "凭据或受保护文件禁止作为附件发送" });
      continue;
    }
    if (localInfo && !localInfo.ok && localInfo.reason === "hardlink") {
      results.push({ link, reason: "硬链接文件禁止作为附件发送" });
      continue;
    }
    const localRelPath = localInfo?.ok && nodeId ? localInfo.relPath : undefined;
    const localMeta = localRelPath && nodeId
      ? {
          local_rel_path: localRelPath,
          local_node_id: nodeId,
        }
      : {};

    // Case 1: Over Hub upload cap (>12 MiB) — deliver as local_only when inside projectDir, else fail.
    if (check.exceedsMaxBytes) {
      if (localRelPath) {
        results.push({
          link,
          uploaded: {
            name: check.name,
            mime: check.mime,
            size: check.size,
            ...localMeta,
            local_only: true,
          },
        });
        succeeded += 1;
        localOnlyCount += 1;
      } else {
        results.push({ link, reason: `超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限` });
      }
      continue;
    }

    // Case 2: Explicit local_only mode (e.g. task.meta.local_file_mode === "local_only") — skip Hub upload.
    if (localFileMode === "local_only" && localRelPath) {
      results.push({
        link,
        uploaded: {
          name: check.name,
          mime: check.mime,
          size: check.size,
          ...localMeta,
          local_only: true,
        },
      });
      succeeded += 1;
      localOnlyCount += 1;
      continue;
    }

    // Case 3: Dual mode (≤ maxBytes) — keep Hub upload for mobile/remote clients AND attach local_rel_path.
    try {
      const up = await deps.upload(check);
      results.push({
        link,
        uploaded: {
          ...up,
          ...localMeta,
        },
      });
      succeeded += 1;
    } catch (e: any) {
      results.push({ link, reason: sanitizeUploadErrorReason(e) });
    }
  }
  const rewritten = rewriteReplyLinks(text, results);
  return {
    ...rewritten,
    uploaded: results.filter((r) => r.uploaded && !r.uploaded.local_only).length,
    localOnly: localOnlyCount,
    failed: results.filter((r) => !r.uploaded).length,
  };
}
