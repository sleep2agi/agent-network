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
  | { ok: true; realPath: string; name: string; size: number; mime: string }
  | { ok: false; reason: string };

const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".md": "text/markdown", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".html": "text/html", ".htm": "text/html",
  ".zip": "application/zip", ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
export function mimeFor(name: string): string { return MIME[extname(name).toLowerCase()] ?? "application/octet-stream"; }

/** 路径必须在允许的根目录之内(realpath 之后比,symlink 逃逸不算)、是普通文件、≤ 12 MiB。 */
export function checkLocalFile(path: string, roots: readonly string[], maxBytes = REPLY_FILE_MAX_BYTES): LocalFileCheck {
  let real: string;
  try { real = realpathSync(path); } catch { return { ok: false, reason: "文件不存在" }; }
  const inside = roots.some((r) => {
    let rr: string; try { rr = realpathSync(r); } catch { return false; }
    return real === rr || real.startsWith(rr.endsWith(sep) ? rr : rr + sep);
  });
  if (!inside) return { ok: false, reason: "不在节点的工作目录或家目录内" };
  let st; try { st = statSync(real); } catch { return { ok: false, reason: "无法读取" }; }
  if (!st.isFile()) return { ok: false, reason: "不是普通文件" };
  if (st.size === 0) return { ok: false, reason: "空文件" };
  if (st.size > maxBytes) return { ok: false, reason: `超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限` };
  const name = basename(real);
  return { ok: true, realPath: real, name, size: st.size, mime: mimeFor(name) };
}

export interface UploadedFile { file_id: string; name: string; mime: string; size: number }
export interface ReplyAttachment { type: "file"; file_id: string; name: string; mime: string; size: number }

/** 把上传成功的链接目标换成 `/api/files/<id>`(桌面端按附件卡片渲染),失败的在标签后注明原因。 */
export function rewriteReplyLinks(
  text: string,
  results: ReadonlyArray<{ link: LocalFileLink; uploaded?: UploadedFile; reason?: string }>,
): { text: string; attachments: ReplyAttachment[] } {
  let out = text;
  const attachments: ReplyAttachment[] = [];
  for (const r of results) {
    if (r.uploaded) {
      out = out.replace(r.link.raw, `[${r.link.label}](/api/files/${r.uploaded.file_id})`);
      attachments.push({ type: "file", file_id: r.uploaded.file_id, name: r.uploaded.name, mime: r.uploaded.mime, size: r.uploaded.size });
    } else {
      out = out.replace(r.link.raw, `${r.link.label}(文件未上传:${r.reason ?? "未知原因"};路径 ${r.link.path})`);
    }
  }
  return { text: out, attachments };
}

/** 端到端(上传函数注入):找链接 → 校验 → 上传 → 改写。没有本机链接时原样返回、零副作用。 */
export async function attachLocalFileLinks(
  text: string,
  deps: { roots: readonly string[]; maxBytes?: number; upload: (file: { realPath: string; name: string; mime: string; size: number }) => Promise<UploadedFile> },
): Promise<{ text: string; attachments: ReplyAttachment[]; uploaded: number; failed: number }> {
  const links = findLocalFileLinks(text, REPLY_FILE_MAX_SCAN);
  if (links.length === 0) return { text, attachments: [], uploaded: 0, failed: 0 };
  const results: Array<{ link: LocalFileLink; uploaded?: UploadedFile; reason?: string }> = [];
  let succeeded = 0;
  for (const link of links) {
    if (succeeded >= REPLY_FILE_MAX_COUNT) { results.push({ link, reason: `超过 ${REPLY_FILE_MAX_COUNT} 个附件上限` }); continue; }
    const check = checkLocalFile(link.path, deps.roots, deps.maxBytes ?? REPLY_FILE_MAX_BYTES);
    if (!check.ok) { results.push({ link, reason: check.reason }); continue; }
    try { results.push({ link, uploaded: await deps.upload(check) }); succeeded += 1; }
    catch (e: any) { results.push({ link, reason: `上传失败(${e?.message ?? e})` }); }
  }
  const rewritten = rewriteReplyLinks(text, results);
  return { ...rewritten, uploaded: results.filter((r) => r.uploaded).length, failed: results.filter((r) => !r.uploaded).length };
}
