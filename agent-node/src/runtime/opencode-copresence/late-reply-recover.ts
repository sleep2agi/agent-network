/**
 * #3095 阶段二 —— 节点重启后，把「上次没等到的那一轮」的结果**读回来**。
 *
 * 阶段一（已上线）只做到了「不静默」：重启后发现 pending 记录，给发送方补一条
 * 「结果没回传，去 TUI 看」。但那句话解决不了问题 —— 用户要的是结果本身。
 *
 * 这一版把结果读出来：共享 opencode server（不是 agent-node）持有整段历史，
 * 所以节点重启甚至被 kill -9 之后，那一轮的 assistant 输出仍然能读到
 * （2026-10-30 实测：kill -9 + 重启后从历史里读回了 "DONE persist-3095"）。
 *
 * 两条边界（都必须守住）：
 *   · 只有**执行节点**能做（Hub 侧只认 task.to_node_id；发送方补不了）
 *   · server 自己也重启过时历史可能没了 ⇒ 必须能区分「还没跑完」与「找不到」，
 *     后者降级为阶段一的告知，不能假装成功
 */
import { fetchOpenCodeJson } from "./http.js";

type TurnPart = { type?: string; text?: string; ignored?: boolean; synthetic?: boolean };

export type TurnEntry = {
  id?: string;
  role?: string;
  type?: string;
  content?: TurnPart[];
  parts?: TurnPart[];
  parentID?: string;
  parentId?: string;
  finish?: string;
  outcome?: string;
  error?: unknown;
};

export type TurnResult =
  | { state: "done"; text: string }
  | { state: "pending" }
  | { state: "missing" };

function entryRole(entry: TurnEntry): string {
  return String(entry.role ?? entry.type ?? "");
}

function entryText(entry: TurnEntry): string {
  const parts = entry.content ?? entry.parts ?? [];
  if (!Array.isArray(parts)) return "";
  let out = "";
  for (const part of parts) {
    if (part?.type === "text" && !part.ignored && !part.synthetic && typeof part.text === "string") {
      out += part.text;
    }
  }
  return out.trim();
}

/**
 * History is newest first. Walk forward from our user entry to the first
 * idle or next user, as in the V2 live reader. A restart loses steer IDs,
 * so ownership cannot extend across another user entry. Never fall back
 * to an earlier draft when the last assistant entry has no visible reply.
 */
export function extractTurnResult(entries: readonly TurnEntry[], turnId: string): TurnResult {
  const index = entries.findIndex(e => e?.id === turnId);
  if (!turnId || index < 0 || entryRole(entries[index]) !== "user") return { state: "missing" };
  const owned = new Set([turnId]);
  let last: TurnEntry | undefined;
  for (let i = index - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || entry.error) return { state: "pending" };
    const role = entryRole(entry);
    if (role === "assistant") {
      const parent = entry.parentID || entry.parentId;
      if (parent && !owned.has(parent)) return { state: "pending" };
      if (entry.id) owned.add(entry.id);
      last = entry;
      continue;
    }
    if (role !== "idle" && role !== "user") continue;
    if (!last || (role === "idle" && entry.outcome && entry.outcome !== "succeeded")) break;
    // Older role/parts histories lack finish. Require their own idle marker.
    const legacyIdle = last.role === "assistant" && !last.finish && role === "idle";
    if (last.finish !== "stop" && !legacyIdle) break;
    const text = entryText(last);
    if (text) return { state: "done", text };
    break;
  }
  return { state: "pending" };
}

/** 读该会话最近的一段历史（最新在前）。失败返回 null，由调用方降级。 */
export async function readSessionEntries(
  url: string,
  password: string,
  sessionId: string,
  limit = 40,
): Promise<TurnEntry[] | null> {
  try {
    const body = await fetchOpenCodeJson(
      url,
      password,
      `/api/session/${sessionId}/message?order=desc&limit=${limit}`,
      {},
      8_000,
    );
    const data = (body as { data?: unknown })?.data;
    return Array.isArray(data) ? (data as TurnEntry[]) : null;
  } catch {
    return null;
  }
}
