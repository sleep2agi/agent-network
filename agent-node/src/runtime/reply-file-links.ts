/**
 * 回复里的「本机文件链接」→ 自动上传成附件。
 *
 * 2026-09-14 真机:外部团队节点 回复「[下载测试报告(PDF)](/data/workspaces/…/report.pdf)」—— 那是它自己机器上的路径,hub 上没有
 * 这个文件,桌面端只剩一行文字,人看到的是「发文件失败」。agent 想给人发文件,此前只有手工 curl /api/upload 一条路,
 * 没有 runtime 会自动做,所以每个 agent 都会这么写。这里在 sendReply 前把这类链接找出来、校验、上传、改写成
 * `/api/files/<id>` 并附上 attachments;上传不了的在链接后注明原因,不吞。纯逻辑在此,上传由调用方注入。
 */
import { realpathSync, statSync } from "node:fs";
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
  if (isPathSecretAgainstRoots(real, roots)) {
    return { ok: false, reason: "凭据或受保护文件禁止作为附件发送" };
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
