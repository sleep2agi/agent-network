// 多用户 Agent 权限 —— 受限成员与上传文件。
// 文件按网络归属;受限成员(只看授权 Agent 的成员)在受限网络里不能凭 file_id 读网络里任意文件,
// 也不能把自己看不见的 file_id 塞进发给授权 Agent 的任务(那等于借 Agent 的网络令牌去读)。
import { existsSync, readFileSync } from "fs";
import { db, metaJsonHasFileIdSql, textHasApiFileRefSql } from "./db.js";
import { addAgentTimelineScope, addOwnTrafficScope, type RestNetworkScope } from "./network-scope.js";
import { DM_FILE_SCOPE, FILE_ID_REGEX, indexEntryPath, validateIndexEntry, type TaskAttachment } from "./uploads.js";

const API_FILE_REF_REGEX = /(?:^|[\s(\["'`<:,=]|https?:\/\/[^/\s)\]"'`<>]+)\/api\/files\/([A-Za-z0-9_-]{8,64})(?![A-Za-z0-9_-]|\/)/g;
const MAX_BACKFILL_ATTACHMENTS = 20;

/** Extract deduplicated file_ids referenced via `/api/files/<id>` (relative or HTTP(S) origin URL) in reply text. */
export function extractApiFileIdsFromText(text: string | null | undefined): string[] {
  if (!text || !text.includes("/api/files/")) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  API_FILE_REF_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = API_FILE_REF_REGEX.exec(text)) !== null) {
    const id = m[1];
    if (FILE_ID_REGEX.test(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Strict boundary check: does `text` reference the exact `fileId` via `/api/files/<fileId>`? */
export function textReferencesApiFileId(text: string | null | undefined, fileId: string): boolean {
  if (!text || !FILE_ID_REGEX.test(fileId) || !text.includes(fileId)) return false;
  return extractApiFileIdsFromText(text).includes(fileId);
}

/**
 * #110 — Backfill structured reply attachments from `/api/files/<id>` links in agent reply text
 * when the runtime uploaded files via `upload_file` and embedded Markdown links without passing
 * `send_reply(attachments)`. Strictly fail-closed: only indexes verified ready entries belonging
 * to the exact same `networkId` and never `DM_FILE_SCOPE`.
 */
export function backfillReplyAttachmentsFromText(
  text: string | null | undefined,
  existing: readonly TaskAttachment[],
  networkId: string | null | undefined,
  opts: { maxAttachments?: number; uploadsRoot?: string } = {},
): TaskAttachment[] {
  const maxAttachments = opts.maxAttachments ?? MAX_BACKFILL_ATTACHMENTS;
  if (!networkId || !text || !text.includes("/api/files/") || existing.length >= maxAttachments) {
    return [...existing];
  }
  const out: TaskAttachment[] = [...existing];
  const seen = new Set<string>();
  for (const att of existing) {
    if (att.file_id) seen.add(att.file_id);
  }
  for (const fileId of extractApiFileIdsFromText(text)) {
    if (out.length >= maxAttachments) break;
    if (seen.has(fileId)) continue;
    const idxPath = indexEntryPath(fileId, opts.uploadsRoot ? { uploadsRoot: opts.uploadsRoot } : undefined);
    if (!idxPath || !existsSync(idxPath)) continue;
    let entry: any;
    try { entry = JSON.parse(readFileSync(idxPath, "utf8")); } catch { continue; }
    if (!validateIndexEntry(entry) || entry.file_id !== fileId) continue;
    if (entry.status === "pending") continue;
    if (entry.network_id !== networkId) continue;
    if (entry.scope === DM_FILE_SCOPE) continue;
    seen.add(fileId);
    const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim().slice(0, 255) : undefined;
    const mime = typeof entry.mime === "string" && entry.mime.trim() ? entry.mime.trim().slice(0, 100) : undefined;
    const size = typeof entry.size === "number" && Number.isFinite(entry.size) && entry.size >= 0 ? entry.size : undefined;
    const sha256 = typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/i.test(entry.sha256) ? entry.sha256.toLowerCase() : undefined;
    out.push({
      ...(sha256 ? { sha256 } : {}),
      type: "file",
      file_id: fileId,
      name,
      mime,
      size,
    });
  }
  return out;
}

/**
 * 受限成员能不能看见这个文件:只认**对方(授权 Agent / 给他发私信的人)放进来**的附件 ——
 *   user_inbox 里发给自己的私信附件;
 *   授权 Agent 时间线上(#563,与 /api/tasks 同一判据 addAgentTimelineScope)**别人**发出的任务的
 *   attachments —— 时间线上看得见那条消息,就得看得见它带的图;发送方是受限成员时发送路径已校验过
 *   他看得见这些文件,不受限的发送方本来就看得见全网文件;
 *   时间线上任务的 reply_attachments(Agent 回复写进的)以及授权 Agent 历史回复正文 tasks.result
 *   里以 `/api/files/<id>` 引用的同网络非私信文件(#110;绝不查 tasks.content);
 *   授权 Agent 发给自己的 inbox 行的 attachments。
 * 自己随任务带出去的 attachments **不算**:否则把任意 file_id 塞进自己的任务就能「解锁」别人的文件。
 */
export function restrictedMemberSeesFile(userId: string, username: string, networkId: string, fileId: string): boolean {
  if (!FILE_ID_REGEX.test(fileId)) return false;
  const listed = (metaJson: string | null | undefined, key: "attachments" | "reply_attachments"): boolean => {
    if (!metaJson) return false;
    try {
      const list = JSON.parse(metaJson)?.[key];
      return Array.isArray(list) && list.some((a: any) => a && typeof a === "object" && a.file_id === fileId);
    } catch { return false; }
  };
  // LIKE 只做预筛(file_id 只含 [A-Za-z0-9_-],`_` 转义后逐字匹配),真正的判定在 listed() 里按键解析。
  // #6407: 补齐与部分索引一致的 hasFile 谓词，让查询只扫含 `"file_id"` 的极少量行。
  const needle = `%"${fileId.replace(/_/g, "\\_")}"%`;
  const hasFile = metaJsonHasFileIdSql();
  for (const row of db.all<{ meta_json: string | null }>(
    `SELECT meta_json FROM user_inbox WHERE user_id = ?1 AND network_id = ?2 AND ${hasFile} AND meta_json LIKE ?3 ESCAPE '\\' LIMIT 50`,
    userId, networkId, needle,
  )) {
    if (listed(row.meta_json, "attachments")) return true;
  }
  const scope: RestNetworkScope = { networkId, networkIds: null, agentRestriction: { userId, username, networkIds: [networkId] } };
  const taskParams: unknown[] = [needle];
  const taskSql = addAgentTimelineScope(`SELECT from_name, to_name, meta_json FROM tasks WHERE ${hasFile} AND meta_json LIKE ?1 ESCAPE '\\'`, taskParams, scope, { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" });
  for (const row of db.all<{ from_name: string; to_name: string; meta_json: string | null }>(taskSql + " LIMIT 50", ...taskParams)) {
    if (row.from_name !== username && listed(row.meta_json, "attachments")) return true;
    if (listed(row.meta_json, "reply_attachments")) return true;
  }
  const inboxParams: unknown[] = [needle];
  const inboxSql = addOwnTrafficScope(`SELECT session_name, meta_json FROM inbox WHERE ${hasFile} AND meta_json LIKE ?1 ESCAPE '\\'`, inboxParams, scope, { from: "from_session", to: "session_name" });
  for (const row of db.all<{ session_name: string; meta_json: string | null }>(inboxSql + " LIMIT 50", ...inboxParams)) {
    if (row.session_name === username && listed(row.meta_json, "attachments")) return true;
  }
  // #110 — 兼容历史已发回复：Agent 用 upload_file 上传后只在 tasks.result 贴了 `/api/files/<id>` 链接。
  // 严格只查授权 Agent 时间线上的 tasks.result（绝不查 tasks.content，且排除 to_name === username 与 fed_ 联邦行，
  // 防止受限成员作为收件方写 result 自解锁），并按索引顺序 ORDER BY created_at DESC LIMIT 50 保持毫秒级延迟。
  const resultNeedle = `%/api/files/${fileId.replace(/_/g, "\\_")}%`;
  const hasResultFile = textHasApiFileRefSql("result");
  const resultTaskParams: unknown[] = [resultNeedle];
  const resultTaskSql = addAgentTimelineScope(
    `SELECT task_id, to_name, result FROM tasks WHERE ${hasResultFile} AND result LIKE ?1 ESCAPE '\\'`,
    resultTaskParams,
    scope,
    { from: "from_name", to: "to_name", fromNodeId: "from_node_id", toNodeId: "to_node_id" },
  );
  for (const row of db.all<{ task_id: string; to_name: string; result: string | null }>(resultTaskSql + " ORDER BY created_at DESC LIMIT 50", ...resultTaskParams)) {
    if (row.to_name === username) continue;
    if (row.task_id.startsWith("fed_")) continue;
    if (textReferencesApiFileId(row.result, fileId)) return true;
  }
  return false;
}

/** 受限成员能不能用这个文件(下载 / 当附件转给 Agent):自己传的,或 restrictedMemberSeesFile。 */
export function restrictedMemberCanUseFile(userId: string, username: string, networkId: string, fileId: string): boolean {
  if (!FILE_ID_REGEX.test(fileId)) return false;
  const path = indexEntryPath(fileId);
  if (!path || !existsSync(path)) return false;
  let entry: any;
  try { entry = JSON.parse(readFileSync(path, "utf8")); } catch { return false; }
  if (!validateIndexEntry(entry) || entry.file_id !== fileId) return false;
  if (entry.network_id !== networkId) return false;
  if (entry.owner_id === userId) return true;
  return restrictedMemberSeesFile(userId, username, networkId, fileId);
}

/**
 * 受限成员发给 Agent 的任务 / 消息里的附件:每个 file_id 都必须是他自己能用的文件。
 * 返回第一个不合格的 file_id(调用方回 403),全部合格返回 null。
 */
export function restrictedMemberAttachmentsDenied(userId: string, username: string, networkId: string, raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  for (const item of raw) {
    const fileId = item && typeof item === "object" ? (item as { file_id?: unknown }).file_id : undefined;
    if (fileId === undefined) continue;
    if (typeof fileId !== "string" || !restrictedMemberCanUseFile(userId, username, networkId, fileId)) return String(fileId);
  }
  return null;
}
