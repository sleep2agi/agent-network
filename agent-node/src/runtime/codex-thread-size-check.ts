// #1645 第 3 项 —— codex-sdk resume 一条已经很大的线程(实例:last_api_response_total_tokens=195436)
// 时,上游 pre-sampling compaction 会失败,turn 走不下去,最后以 300s 超时收场。
// 线程有多大在 resume 之前就写在 codex 自己的 rollout 文件里:
//   ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<thread-id>.jsonl
//   最后一条 {"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":N},"model_context_window":W}}}
// 这里只读那一条,超过阈值就在 resume 前警告;只警告、不拦、任何读不到都沉默。
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function codexSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.CODEX_HOME && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : join(homedir(), ".codex");
  return join(home, "sessions");
}

/** 在 sessions/ 下找 `rollout-*-<threadId>.jsonl`(按 年/月/日 三层目录走,不递归到别处)。 */
export function findCodexRolloutFile(sessionsRoot: string, threadId: string): string | null {
  if (!threadId || /[\\/\0]/.test(threadId)) return null;
  const suffix = `-${threadId}.jsonl`;
  let dirs: string[];
  try {
    dirs = [sessionsRoot];
    for (let depth = 0; depth < 3; depth++) {
      const next: string[] = [];
      for (const dir of dirs) {
        let entries: string[] = [];
        try { entries = readdirSync(dir); } catch { continue; }
        for (const entry of entries) {
          const full = join(dir, entry);
          try {
            if (statSync(full).isDirectory()) next.push(full);
          } catch { /* ignore */ }
        }
      }
      dirs = next;
    }
  } catch {
    return null;
  }
  for (const dir of dirs) {
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { continue; }
    const hit = entries.find((name) => name.startsWith("rollout-") && name.endsWith(suffix));
    if (hit) return join(dir, hit);
  }
  return null;
}

export interface CodexThreadSize {
  lastTurnTokens: number | null;
  contextWindow: number | null;
  fileBytes: number;
}

export interface CodexRolloutTokenBreakdown {
  totalTokens: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
}

export interface CodexRolloutTokenUsage {
  last: CodexRolloutTokenBreakdown | null;
  total: CodexRolloutTokenBreakdown | null;
  modelContextWindow: number | null;
  timestamp: string | null;
  fileBytes: number;
}

function readTailUtf8(path: string, maxBytes = 256 * 1024): { text: string; bytes: number } | null {
  let fd: number | null = null;
  try {
    const bytes = statSync(path).size;
    if (bytes <= 0) return { text: "", bytes: 0 };
    const readLen = Math.min(bytes, maxBytes);
    const offset = bytes - readLen;
    fd = openSync(path, "r");
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const n = readSync(fd, buf, totalRead, readLen - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return { text: buf.subarray(0, totalRead).toString("utf8"), bytes };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function finiteNonNegInt(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  const rounded = Math.round(raw);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function parseRolloutBreakdown(raw: unknown): CodexRolloutTokenBreakdown | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const totalTokens = finiteNonNegInt(obj.total_tokens ?? obj.totalTokens);
  const inputTokens = finiteNonNegInt(obj.input_tokens ?? obj.inputTokens);
  const cachedInputTokens = finiteNonNegInt(obj.cached_input_tokens ?? obj.cachedInputTokens);
  const outputTokens = finiteNonNegInt(obj.output_tokens ?? obj.outputTokens);
  const reasoningOutputTokens = finiteNonNegInt(obj.reasoning_output_tokens ?? obj.reasoningOutputTokens);
  if (
    totalTokens === null
    && inputTokens === null
    && cachedInputTokens === null
    && outputTokens === null
    && reasoningOutputTokens === null
  ) {
    return null;
  }
  return { totalTokens, inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens };
}

/**
 * 读最后一条带有效 `info` 的 `token_count` 记录（文件太大时只读尾部 256 KB）。
 * 会跳过 `info: null` 的限流/状态帧，用于上报上下文占用与会话累计计数。
 */
export function readCodexRolloutTokenUsage(path: string): CodexRolloutTokenUsage | null {
  const tailed = readTailUtf8(path);
  if (!tailed) return null;
  for (const line of tailed.text.split("\n").reverse()) {
    if (!line.includes('"token_count"')) continue;
    try {
      const rec = JSON.parse(line) as {
        timestamp?: unknown;
        payload?: {
          type?: string;
          info?: {
            last_token_usage?: unknown;
            total_token_usage?: unknown;
            model_context_window?: unknown;
          } | null;
        };
      };
      if (rec.payload?.type !== "token_count") continue;
      const info = rec.payload.info;
      if (!info || typeof info !== "object") continue;
      const last = parseRolloutBreakdown(info.last_token_usage);
      const total = parseRolloutBreakdown(info.total_token_usage);
      const rawWindow = info.model_context_window;
      const modelContextWindow = typeof rawWindow === "number" && Number.isFinite(rawWindow) && rawWindow > 0
        ? Math.round(rawWindow)
        : null;
      if (!last && !total && modelContextWindow === null) continue;
      const timestamp = typeof rec.timestamp === "string" && rec.timestamp.trim() ? rec.timestamp.trim() : null;
      return { last, total, modelContextWindow, timestamp, fileBytes: tailed.bytes };
    } catch {
      continue;
    }
  }
  return null;
}

/** 读最后一条 token_count;文件太大时只读尾部 256 KB(那条记录总在最后几行)。 */
export function readCodexThreadSize(path: string): CodexThreadSize | null {
  const tailed = readTailUtf8(path);
  if (!tailed) return null;
  let lastTurnTokens: number | null = null;
  let contextWindow: number | null = null;
  for (const line of tailed.text.split("\n").reverse()) {
    if (!line.includes('"token_count"')) continue;
    try {
      const rec = JSON.parse(line) as { payload?: { type?: string; info?: { last_token_usage?: { total_tokens?: unknown }; model_context_window?: unknown } } };
      if (rec.payload?.type !== "token_count") continue;
      if (!rec.payload.info || typeof rec.payload.info !== "object") continue;
      const t = rec.payload.info.last_token_usage?.total_tokens;
      const w = rec.payload.info.model_context_window;
      lastTurnTokens = typeof t === "number" && Number.isFinite(t) ? t : null;
      contextWindow = typeof w === "number" && Number.isFinite(w) ? w : null;
      break;
    } catch {
      continue;
    }
  }
  return { lastTurnTokens, contextWindow, fileBytes: tailed.bytes };
}

/** issue 里失败的那一轮是 195436 tokens;阈值取 150k,或上下文窗口的 60%(取小)。 */
export const CODEX_LARGE_THREAD_TOKENS = 150_000;

export function describeLargeCodexThread(
  threadId: string,
  size: CodexThreadSize | null,
  path: string | null,
  thresholdTokens: number = CODEX_LARGE_THREAD_TOKENS,
): string[] {
  if (!size || size.lastTurnTokens === null) return [];
  const windowLimit = size.contextWindow ? Math.floor(size.contextWindow * 0.6) : Number.POSITIVE_INFINITY;
  const limit = Math.min(thresholdTokens, windowLimit);
  if (size.lastTurnTokens < limit) return [];
  const windowText = size.contextWindow ? `,模型上下文窗口 ${size.contextWindow}` : "";
  return [
    `[codex] 即将 resume 的线程 ${threadId} 上一轮已用 ${size.lastTurnTokens} tokens${windowText}(rollout ${Math.round(size.fileBytes / 1024)} KB)。`,
    `[codex] 这么大的线程 resume 时上游 pre-sampling compaction 常失败,表现为 300s 超时(#1645)。宁可 --new-session 起新线程;文件: ${path ?? "?"}`,
  ];
}

/** 一步到位:定位文件 → 读大小 → 生成警告。任何一步拿不到都返回 []。 */
export function describeLargeCodexThreadBeforeResume(threadId: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const path = findCodexRolloutFile(codexSessionsRoot(env), threadId);
  if (!path) return [];
  return describeLargeCodexThread(threadId, readCodexThreadSize(path), path);
}
