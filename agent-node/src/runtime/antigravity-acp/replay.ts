import { createHash, type Hash } from "node:crypto";

// #6383 — session/load 可能只回放一部分。紧随其后的 session/prompt
// 又会从第一轮开始发未标 isReplay 的正文，最终回复和实时文本都必须先去重。
const MAX_SESSIONS = 8;
const MAX_TURNS = 200;
const MAX_CHARS = 256 * 1024;
// 一条未能识别的异常长回放也不能把整段积压的正文再次留在窗口里。
const MAX_TURN_CHARS = 32 * 1024;
// #6444 — 未见过回放证据时，单行极短确认词（如「好」「好的」「收到」「OK」）允许连续多轮重复；
// 中短单句最多容忍重复一次；超过该阈值的整段重复（如未标 isReplay 落入缓存的 30KB 历史拼接）次轮即判纯回放。
const MAX_TRIVIAL_REPEAT_CHARS = 16;
const MAX_SINGLE_REPEAT_CHARS = 64;

interface Archive {
  hash: Hash;
  length: number;
  head: string;
  count: number;
}

interface ReplayHistory {
  turns: string[];
  chars: number;
  sawReplay: boolean;
  sameTailRepeats: number;
  // 已滑出窗口的开头只留一份增量摘要，内存不随会话长度增长。
  older?: Archive;
  lastLarge?: Archive;
  // 仅用于本次冷加载，不能用一个不完整的握手覆盖已有逐轮记录。
  load?: string;
  seeded?: boolean;
}

const histories = new Map<string, ReplayHistory>();

function historyFor(id: string): ReplayHistory {
  let history = histories.get(id);
  if (history) histories.delete(id);
  else history = { turns: [], chars: 0, sawReplay: false, sameTailRepeats: 0 };
  histories.set(id, history);
  if (histories.size > MAX_SESSIONS) histories.delete(histories.keys().next().value!);
  return history;
}

// slice/trim 可能令短字符串仍然引用整段回放。
function detached(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

function archive(text: string, previous?: Archive): Archive {
  const result = previous ?? { hash: createHash("sha256"), length: 0, head: "", count: 0 };
  // 旧轮次的边界已丢弃，忽略 agy 在消息间补的换行。窗口内仍逐条精确匹配。
  const compact = text.replace(/\s+/g, "");
  if (result.head.length < 32) result.head = detached((result.head + compact.slice(0, 32)).slice(0, 32));
  result.hash.update(compact, "utf16le");
  result.length += compact.length;
  result.count++;
  return result;
}

function append(history: ReplayHistory, text: string): void {
  const large = text.length > MAX_TURN_CHARS;
  while (history.turns.length && (large || history.turns.length >= MAX_TURNS ||
         history.chars + text.length > MAX_CHARS)) {
    const oldest = history.turns.shift()!;
    history.chars -= oldest.length;
    history.older = archive(oldest, history.older);
    history.lastLarge = undefined;
  }
  if (large) {
    // 超长回答也可能单独被重放。分别保留全量和末轮的摘要，不保存它的正文。
    history.lastLarge = history.older ? archive(text) : undefined;
    history.older = archive(text, history.older);
  } else {
    history.turns.push(detached(text));
    history.chars += text.length;
  }
}

export function rememberAgyReply(reply: string, sessionId: string | undefined): void {
  if (!sessionId) return;
  const text = reply.trim();
  if (!text) return;
  const history = historyFor(sessionId);
  history.load = undefined;
  const prevTail = history.turns[history.turns.length - 1];
  history.sameTailRepeats = prevTail === text ? Math.max(1, history.sameTailRepeats) : 0;
  append(history, text);
}

export function forgetAgySession(sessionId: string | undefined): void {
  if (sessionId) histories.delete(sessionId);
}

export function forgetAgyReplayEvidence(sessionId: string | undefined): void {
  const history = sessionId && histories.get(sessionId);
  if (history) {
    history.sawReplay = false;
    history.sameTailRepeats = 0;
  }
}

export function agyReplyHistorySizeForTests(sessionId: string): number {
  return histories.get(sessionId)?.turns.length ?? 0;
}

// 流式场景里「还差下一帧」与「已经确定不匹配」必须区分开。
const PENDING = -2;
function matchOlder(reply: string, older: Archive, live: boolean): number {
  if (reply.length < older.length) return -1;
  let end = 0;
  let remaining = older.length;
  while (end < reply.length && remaining) {
    if (!/\s/.test(reply[end]!)) remaining--;
    end++;
  }
  if (remaining) return live ? PENDING : -1;
  const compact = reply.slice(0, end).replace(/\s+/g, "");
  const actual = createHash("sha256").update(compact, "utf16le").digest("hex");
  return actual === older.hash.copy().digest("hex") ? end : -1;
}

// 只在各轮开头跳过空白，正文必须逐字相同。保留新回答自己的前导空白。
function matchReplayedPieces(reply: string, turns: string[], start: number, offset = 0, live = false): number {
  for (let i = start; i < turns.length; i++) {
    const piece = turns[i]!;
    while (offset < reply.length && /\s/.test(reply[offset]!)) offset++;
    if (!reply.startsWith(piece, offset)) {
      return live && reply.length - offset < piece.length && piece.startsWith(reply.slice(offset)) ? PENDING : -1;
    }
    offset += piece.length;
  }
  return offset;
}

export function seedAgyReplaysFromLoad(sessionId: string | undefined, replayText: string | undefined): void {
  if (!sessionId) return;
  const text = replayText?.trim();
  if (!text) return;
  const history = historyFor(sessionId);
  history.sawReplay = true;
  history.sameTailRepeats = 0;
  // 无本地历史时才用 load 初始化。只有能完整覆盖前一个快照时才合并快照，
  // 避免反复缓存 r1、r1+r2、r1+r2+r3，也避免部分 load 抹去末轮。
  if (!history.older && (!history.turns.length ||
      (history.seeded && matchReplayedPieces(text, history.turns, 0) === text.length))) {
    history.load = undefined;
    history.turns = [];
    history.chars = 0;
    history.seeded = true;
    append(history, text);
  } else {
    history.load = text;
  }
}

function matchSuffix(reply: string, turns: string[], live: boolean, offset = 0): { end: number; count: number } {
  // 按原顺序取最长的历史后缀。只剥一次，避免把「旧回答 + 同样的新回答」整个吞掉。
  for (let i = 0; i < turns.length; i++) {
    const end = matchReplayedPieces(reply, turns, i, offset, live);
    if (end !== -1) return { end, count: turns.length - i };
  }
  return { end: -1, count: 0 };
}

function matchPrefix(reply: string, history: ReplayHistory, live = false): { end: number; count: number } {
  const { turns, load } = history;
  for (const older of [history.older, history.lastLarge]) {
    if (!older) continue;
    // 既然必须匹配完整窗口，长度不足时先不反复计算整段历史的哈希。
    if (live && reply.length < older.length + history.chars &&
        older.head.startsWith(reply.slice(0, 32).replace(/\s+/g, ""))) return { end: PENDING, count: 0 };
    const offset = matchOlder(reply, older, live);
    if (offset === PENDING) return { end: PENDING, count: 0 };
    if (offset >= 0) {
      const end = matchReplayedPieces(reply, turns, 0, offset, live);
      if (end !== -1) return { end, count: older.count + turns.length };
    }
  }
  const matched = matchSuffix(reply, turns, live);
  if (!load || matched.end === PENDING) return matched;
  const start = matchReplayedPieces(reply, [load], 0, 0, live);
  if (start === PENDING) return { end: PENDING, count: 0 };
  if (start <= matched.end) return matched;
  if (turns.length && load.endsWith(turns[turns.length - 1]!)) return { end: start, count: 1 };
  // 握手可能包含窗口之外更早的历史，也可能只发到中间某一轮。
  const suffix = matchSuffix(reply, turns, live, start);
  if (suffix.end !== -1) return { end: suffix.end, count: 1 + suffix.count };

  // 只有开头确实是 load，才允许跨过缺失的中间轮次。选最近一条长回答，
  // 连同后面的短回答按顺序核对。取第一个完整边界，不能切掉新回答里的引用。
  for (let i = turns.length - 1; i >= 0; i--) {
    const anchor = turns[i]!;
    if (anchor.length < 16) continue;
    const pos = reply.indexOf(anchor, start);
    if (pos >= 0) {
      const end = matchReplayedPieces(reply, turns, i + 1, pos + anchor.length, live);
      if (end !== -1) return { end, count: 1 + turns.length - i };
    }
    if (live) return { end: PENDING, count: 0 };
    break;
  }
  return { end: start, count: 1 };
}

export function agyStripReplayedPrefix(reply: string, sessionId: string | undefined): string {
  const history = sessionId && histories.get(sessionId);
  if (!history) return reply;
  const { end } = matchPrefix(reply, history);
  return end >= 0 ? reply.slice(end) : reply;
}

export function agyStripReplay(reply: string, sessionId: string | undefined): { text: string; replayOnly: boolean } {
  const history = sessionId && histories.get(sessionId);
  if (!history) return { text: reply, replayOnly: false };
  const { end, count } = matchPrefix(reply, history);
  if (end < 0) {
    history.sameTailRepeats = 0;
    return { text: reply, replayOnly: false };
  }
  const text = reply.slice(end);
  // 只有一条完全相同的短回答且从未见过回放，可能只是又回答了一次「好」；
  // 但整段长历史（#6444 实测 30,405 字未标 isReplay 的全量拼接）或多轮连续无增量复读必须判纯回放。
  const replayOnly = !text.trim();
  if (replayOnly && count === 1 && !history.sawReplay) {
    const trimmed = reply.trim();
    if (trimmed.length <= MAX_TRIVIAL_REPEAT_CHARS && !/[\r\n]/.test(trimmed)) {
      return { text: reply, replayOnly: false };
    }
    if (trimmed.length <= MAX_SINGLE_REPEAT_CHARS && history.sameTailRepeats === 0) {
      history.sameTailRepeats = 1;
      return { text: reply, replayOnly: false };
    }
  }
  history.sawReplay = true;
  history.sameTailRepeats = 0;
  return { text: replayOnly ? "" : text, replayOnly };
}

// 只缓冲尚不能分清的开头。确定新正文边界后立即放行，后续帧不再扫描。
export function agyLiveReplyStart(reply: string, sessionId: string): string | undefined {
  const history = histories.get(sessionId);
  if (!history) return reply;
  const { end } = matchPrefix(reply, history, true);
  if (end === PENDING) return undefined;
  if (end < 0) return reply;
  const fresh = reply.slice(end);
  return fresh.trim() ? fresh : undefined;
}
