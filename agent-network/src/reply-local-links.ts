/**
 * claude-code-cli 节点(node-server 通道)回复里的「本机文件链接」→ 自动上传成附件。
 * 与 agent-node 的 runtime/reply-file-links.ts 同一形状(两个包不能互相 import,各放一份纯逻辑)。
 * 2026-09-15 真机:外部团队节点 两条带 pptx 的回复到 hub 时附件为空,人只看到「点卡片下载」四个字。
 */
export const REPLY_LOCAL_LINK_MAX = 6;
/** 扫描上限(只限制「找几个链接」):上限要按成功数算,前面的失败不该吃掉配额。 */
export const REPLY_LOCAL_LINK_SCAN_MAX = 50;

export interface LocalLink { readonly raw: string; readonly label: string; readonly path: string }

/**
 * Windows 盘符绝对路径归一:`C:\a\b`、`C:/a/b`、`/C:/a/b` → `C:\a\b`。非 Windows 平台返回 null。
 * 与 agent-node 的 runtime/reply-file-links.ts 同一判据(两包不互相 import)。
 */
export function normalizeWin32Path(p: string, platform: string = process.platform): string | null {
  if (platform !== "win32") return null;
  const m = /^\/?([A-Za-z]):[\\/](.*)$/.exec(p);
  if (!m) return null;
  return `${m[1]}:\\${m[2].replace(/\//g, "\\")}`;
}

/** markdown 里空格按惯例写成 `%20`,裸 `/…` 也要 decode,否则带空格/中文的文件名永远 realpath 失败。 */
export function decodeLinkPath(p: string): string {
  try { return decodeURIComponent(p); } catch { return p; }
}

/** 只认 markdown 链接且目标像本机绝对路径(`/…` 或 `file:///…`,Windows 另有 `C:\…`/`C:/…`/`/C:/…`);http(s)、/api/files/… 不算。
 * `maxCount` 是返回上限(默认 6);扫描上限用 `REPLY_LOCAL_LINK_SCAN_MAX` 传入。 */
export function findLocalLinks(text: string, maxCount: number = REPLY_LOCAL_LINK_MAX): LocalLink[] {
  const out: LocalLink[] = [];
  const re = /\[([^\]\n]{1,200})\]\(([^()\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const t = m[2];
    let path: string | null = null;
    const win = normalizeWin32Path(t);
    if (win) path = win;
    else if (t.startsWith("file:///")) {
      const raw = decodeURIComponent(t.slice("file://".length));
      path = normalizeWin32Path(raw) ?? raw;
    } else if (t.startsWith("/") && !t.startsWith("/api/") && !t.startsWith("//")) path = decodeLinkPath(t);
    if (!path) continue;
    out.push({ raw: m[0], label: m[1], path });
    if (out.length >= maxCount) break;
  }
  return out;
}

export interface UploadedRef { file_id: string; name: string; mime?: string; size?: number }

/** 上传成功的链接目标改成 /api/files/<id>(客户端按附件卡片渲染),失败的在标签后注明原因;返回 attachments 数组。 */
export function rewriteLocalLinks(
  text: string,
  results: ReadonlyArray<{ link: LocalLink; uploaded?: UploadedRef; reason?: string }>,
): { text: string; attachments: Array<{ type: "file"; file_id: string; name?: string; mime?: string; size?: number }> } {
  let out = text;
  const attachments: Array<{ type: "file"; file_id: string; name?: string; mime?: string; size?: number }> = [];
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

/** 端到端(上传函数注入,失败抛错即可):没有本机链接时原样返回、零副作用。 */
export async function attachLocalLinks(
  text: string,
  upload: (path: string) => Promise<UploadedRef>,
): Promise<{ text: string; attachments: Array<{ type: "file"; file_id: string; name?: string; mime?: string; size?: number }>; uploaded: number; failed: number }> {
  const links = findLocalLinks(text, REPLY_LOCAL_LINK_SCAN_MAX);
  if (links.length === 0) return { text, attachments: [], uploaded: 0, failed: 0 };
  const results: Array<{ link: LocalLink; uploaded?: UploadedRef; reason?: string }> = [];
  let succeeded = 0;
  for (const link of links) {
    if (succeeded >= REPLY_LOCAL_LINK_MAX) { results.push({ link, reason: `超过 ${REPLY_LOCAL_LINK_MAX} 个附件上限` }); continue; }
    try { results.push({ link, uploaded: await upload(link.path) }); succeeded += 1; }
    catch (e: any) { results.push({ link, reason: String(e?.message ?? e).slice(0, 160) }); }
  }
  const rw = rewriteLocalLinks(text, results);
  return { ...rw, uploaded: results.filter((r) => r.uploaded).length, failed: results.filter((r) => !r.uploaded).length };
}
