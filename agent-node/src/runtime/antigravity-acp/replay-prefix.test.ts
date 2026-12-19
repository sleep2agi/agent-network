import { describe, expect, it } from "vitest";
import { AGY_FRESH_SESSION_RETRY_NOTE, AgyReplayOnlyError, agyStripReplayedPrefix, agyStripReplay, forgetAgySession, rememberAgyReply, agyReplyHistorySizeForTests, seedAgyReplaysFromLoad, withFreshSessionRetryNote } from "./runtime";

// 2026-11-22 真机：agy 每轮回复会把上一轮助手文本重发一遍再接新内容。
// 这里锁住剥离规则，避免以后又把「前缀」当成真回答喂回 Hub。
describe("agy replayed-prefix stripping", () => {
  it("strips a byte-identical previous reply", () => {
    rememberAgyReply("记住了。紫色鳄鱼-7391", "s-1");
    expect(agyStripReplayedPrefix("记住了。紫色鳄鱼-739181", "s-1")).toBe("81");
  });

  it("strips a short previous reply too", () => {
    rememberAgyReply("好", "s-2");
    expect(agyStripReplayedPrefix("好上一轮的口令是白色犀牛-3311", "s-2")).toBe("上一轮的口令是白色犀牛-3311");
  });

  it("keeps the reply when there is no history", () => {
    expect(agyStripReplayedPrefix("25", "s-new")).toBe("25");
  });

  it("exact repeat without replay evidence is kept as a normal answer", () => {
    // 裸剥离器总会剥；「歧义」由 agyStripReplay 用「本会话是否见过回放」消解（见其注释）。
    rememberAgyReply("好", "s-3");
    expect(agyStripReplay("好", "s-3")).toEqual({ text: "好", replayOnly: false });
  });

  it("keeps a reply that merely shares a first word", () => {
    rememberAgyReply("好的", "s-4");
    expect(agyStripReplayedPrefix("好，我来看看", "s-4")).toBe("好，我来看看");
  });

  // 2026-11-22 真机（微软视频鸽，Windows）：重放的不止上一轮，而是此前所有助手消息按顺序拼起来。
  //   1) "在线，当前目录为 …vanisn。"
  //   2) "好。"
  //   3) "在线，当前目录为 …vanisn。好上一轮的口令是靛蓝水獭-8030，13*13 等于 169"
  it("strips the whole replayed history, not just the last turn", () => {
    const first = "在线，当前目录为 `C:\\Users\\msnod\\anet_vansin\\win_video`，主机名为 `vanisn`。";
    rememberAgyReply(first, "s-5");
    rememberAgyReply("好。", "s-5");
    const replayed = first + "好。" + "上一轮的口令是靛蓝水獭-8030，13*13 等于 169";
    expect(agyStripReplayedPrefix(replayed, "s-5")).toBe("上一轮的口令是靛蓝水獭-8030，13*13 等于 169");
  });

  it("k>=2 的纯回放无条件判失败；k==1 才看「本会话见过回放」", () => {
    rememberAgyReply("甲", "s-6");
    rememberAgyReply("乙", "s-6");
    // 两条按序拼接 ⇒ 无条件回放（不需要证据）
    expect(agyStripReplay("甲乙", "s-6")).toEqual({ text: "", replayOnly: true });
    // 回放+新内容 ⇒ 只留新内容
    expect(agyStripReplay("甲乙丙", "s-6")).toEqual({ text: "丙", replayOnly: false });
    // k==1 的歧义：另一个会话只有一条历史、没有证据 ⇒ 当正常回答
    rememberAgyReply("好", "s-6b");
    expect(agyStripReplay("好", "s-6b")).toEqual({ text: "好", replayOnly: false });
  });

  it("keeps sessions isolated from each other", () => {
    rememberAgyReply("紫色鳄鱼-7391", "s-7");
    expect(agyStripReplayedPrefix("紫色鳄鱼-739181", "s-8")).toBe("紫色鳄鱼-739181");
  });

  // clearAgySession（会话判死）会调 forgetAgySession，保证死会话的历史不会残留在内存里。
  it("drops the stored history when a session is forgotten", () => {
    rememberAgyReply("历史甲", "s-9");
    forgetAgySession("s-9");
    expect(agyStripReplayedPrefix("历史甲-新内容", "s-9")).toBe("历史甲-新内容");
  });
});
// 2026-11-23 事故（通信鸽连发 5 次 374 字旧回复）——
// 这一轮只有回放、没有新内容时，**必须判失败**，绝不能把旧文本当结果返回。
describe("agy replay-only turn must fail, never echo history", () => {
  it("纯回放（回复 == 历史拼接）⇒ replayOnly=true 且文本为空", () => {
    rememberAgyReply("第一段回复。", "s-ro1");
    rememberAgyReply("第二段回复。", "s-ro1");
    // 先建立「这个会话会回放」的证据（同一会话剥出过非空余量）
    expect(agyStripReplay("第一段回复。第二段回复。新内容。", "s-ro1")).toEqual({ text: "新内容。", replayOnly: false });
    const r = agyStripReplay("第一段回复。第二段回复。", "s-ro1");
    expect(r.replayOnly).toBe(true);
    expect(r.text).toBe("");
  });

  it("回放 + 新内容 ⇒ 只留新内容，不算 replayOnly", () => {
    rememberAgyReply("旧回复A。", "s-ro2");
    const r = agyStripReplay("旧回复A。这轮的新结果。", "s-ro2");
    expect(r.replayOnly).toBe(false);
    expect(r.text).toBe("这轮的新结果。");
  });

  it("合法的重复回答（连问两次都回「好」）不被误判", () => {
    rememberAgyReply("好", "s-ro3");
    const r = agyStripReplay("好", "s-ro3");
    expect(r.replayOnly).toBe(false);
    expect(r.text).toBe("好");
  });

  it("错误带人话与错误码（给用户看的那句不是码）", () => {
    const e = new AgyReplayOnlyError();
    expect(e.code).toBe("agy_replay_only_no_new_content");
    expect(e.message).toContain("请重发一次");
    expect(e.message).not.toContain("agy_replay_only_no_new_content");
  });
});

// 2026-11-23 review 第 1 条：剥法是「按记录顺序拼前缀，取最长命中，每条只剥一次」，
// 不能把「回放 + 新回答恰好等于某条历史」误判成没有新内容。
describe("agy replay model: recorded-order longest prefix, strip once", () => {
  it("历史 [长回复A, 好]，本轮 \"长回复A好好\" ⇒ 新内容「好」，不是 replayOnly", () => {
    rememberAgyReply("长回复A", "s-order1");
    rememberAgyReply("好", "s-order1");
    const r = agyStripReplay("长回复A好好", "s-order1");
    expect(r.replayOnly).toBe(false);
    expect(r.text).toBe("好");
  });

  it("同样的历史，本轮 \"长回复A好\" ⇒ 纯回放（该会话已见过回放）", () => {
    rememberAgyReply("长回复A", "s-order2");
    rememberAgyReply("好", "s-order2");
    // 先建立「这个会话会回放」的证据
    expect(agyStripReplay("长回复A好新内容", "s-order2")).toEqual({ text: "新内容", replayOnly: false });
    expect(agyStripReplay("长回复A好", "s-order2")).toEqual({ text: "", replayOnly: true });
  });

  it("通信鸽那次的 374 字（两条旧回复按序拼接）⇒ replayOnly", () => {
    rememberAgyReply("I've implemented all 4 fixes … opening the PR.", "s-bird");
    rememberAgyReply("正在等待 wt-chat-send-fix 的全量 typecheck …", "s-bird");
    // 先建立证据
    expect(agyStripReplay("I've implemented all 4 fixes … opening the PR.正在等待 wt-chat-send-fix 的全量 typecheck …额外", "s-bird").replayOnly).toBe(false);
    const r = agyStripReplay("I've implemented all 4 fixes … opening the PR.正在等待 wt-chat-send-fix 的全量 typecheck …", "s-bird");
    expect(r.replayOnly).toBe(true);
    expect(r.text).toBe("");
  });

  it("没观察到过回放的会话，回复恰好等于历史 ⇒ 当正常回答（不误伤）", () => {
    rememberAgyReply("好", "s-order3");
    expect(agyStripReplay("好", "s-order3")).toEqual({ text: "好", replayOnly: false });
  });

  it("换会话重做的回复带人话前缀（不悄悄丢上下文）", () => {
    const out = withFreshSessionRetryNote("新会话的正式回复");
    expect(out.startsWith(AGY_FRESH_SESSION_RETRY_NOTE)).toBe(true);
    expect(out.endsWith("新会话的正式回复")).toBe(true);
    expect(AGY_FRESH_SESSION_RETRY_NOTE).toContain("已换新会话重做");
  });
});

// 2026-11-23 review A：k>=2 且余下为空 ⇒ 无条件 replayOnly（不等 sawReplay 证据）
describe("agy replay: k>=2 with empty remainder is unconditional", () => {
  it("历史两条、无任何先前证据、本轮=两条按序拼接 ⇒ replayOnly", () => {
    rememberAgyReply("第一段。", "s-k2-fresh");
    rememberAgyReply("第二段。", "s-k2-fresh");
    // 该会话此前没有剥出过非空余量（模拟进程刚重启、没有证据）
    expect(agyStripReplay("第一段。第二段。", "s-k2-fresh")).toEqual({ text: "", replayOnly: true });
  });

  it("历史两条、本轮=两条拼接+新内容 ⇒ 只留新内容", () => {
    rememberAgyReply("A段。", "s-k2-new");
    rememberAgyReply("B段。", "s-k2-new");
    expect(agyStripReplay("A段。B段。新内容。", "s-k2-new")).toEqual({ text: "新内容。", replayOnly: false });
  });
});

// 2026-11-23 review B：进程重启后历史为空 ⇒ 用 session/load 回放做种子
describe("agy replay: seed from session/load replay (restart case)", () => {
  it("种入 session/load 回放后，续会话本轮只有回放 ⇒ 判失败", () => {
    // 进程内没有任何历史（重启后），只有 session/load 回放出来的那份文本
    seedAgyReplaysFromLoad("s-restart", "上上轮回复。上一轮回复。");
    const r = agyStripReplay("上上轮回复。上一轮回复。", "s-restart");
    expect(r.replayOnly).toBe(true);
    expect(r.text).toBe("");
  });

  it("种入种子后，本轮=回放+新内容 ⇒ 只留新内容", () => {
    seedAgyReplaysFromLoad("s-restart2", "旧回复。");
    expect(agyStripReplay("旧回复。重启后的新回复。", "s-restart2")).toEqual({ text: "重启后的新回复。", replayOnly: false });
  });
});

// 2026-11-23 review B 修正：握手回放**替换**历史，不合并（长跑进程里不膨胀）
describe("agy seed replaces history (no growth across rounds)", () => {
  it("连续三轮续会话：历史长度恒为 1 条（+本轮追加），且第三轮判定正确", () => {
    const sid = "s-multi";
    // 第 1 轮：握手回放 r1，本轮新内容「新1」
    seedAgyReplaysFromLoad(sid, "r1");
    expect(agyReplyHistorySizeForTests(sid)).toBe(1);
    expect(agyStripReplay("r1新1", sid)).toEqual({ text: "新1", replayOnly: false });
    rememberAgyReply("新1", sid);
    expect(agyReplyHistorySizeForTests(sid)).toBe(2);

    // 第 2 轮：握手回放 r1+新1（完整历史），替换掉之前的记录
    seedAgyReplaysFromLoad(sid, "r1新1");
    expect(agyReplyHistorySizeForTests(sid)).toBe(1);
    expect(agyStripReplay("r1新1新2", sid)).toEqual({ text: "新2", replayOnly: false });
    rememberAgyReply("新2", sid);
    expect(agyReplyHistorySizeForTests(sid)).toBe(2);

    // 第 3 轮：握手回放 r1+新1+新2
    seedAgyReplaysFromLoad(sid, "r1新1新2");
    expect(agyReplyHistorySizeForTests(sid)).toBe(1);
    // 回放 + 新内容 ⇒ 只留新内容
    expect(agyStripReplay("r1新1新2新3", sid)).toEqual({ text: "新3", replayOnly: false });
    // 只有回放 ⇒ 判失败
    expect(agyStripReplay("r1新1新2", sid)).toEqual({ text: "", replayOnly: true });
    // 三轮下来数组长度仍是「1 条种子（+本轮尚未 remember）」
    expect(agyReplyHistorySizeForTests(sid)).toBe(1);
  });

  it("没有握手回放（新会话）时不动已有历史", () => {
    seedAgyReplaysFromLoad("s-noop", "历史X");
    const before = agyReplyHistorySizeForTests("s-noop");
    seedAgyReplaysFromLoad("s-noop", undefined);
    seedAgyReplaysFromLoad("s-noop", "   ");
    expect(agyReplyHistorySizeForTests("s-noop")).toBe(before);
  });

  // 2026-11-24 真机（小苹果公众号鸽）：回放的历史以换行开头（"\n⚠ Individual quota reached…"），
  // 而记下的历史是 trim 过的 ⇒ 旧实现一个字都剥不掉，回复越来越长。
  it("strips replayed history even when the replay starts with a newline", () => {
    const quota = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
    rememberAgyReply("\n" + quota, "s-ws");
    expect(agyStripReplay("\n" + quota + "\n新的回答", "s-ws")).toEqual({ text: "\n新的回答", replayOnly: false });
    rememberAgyReply("新的回答", "s-ws");
    // 第三轮：两条历史中间也夹着换行
    expect(agyStripReplay("\n" + quota + "\n新的回答\n第三轮", "s-ws")).toEqual({ text: "\n第三轮", replayOnly: false });
    // 只有回放（含换行）⇒ 判失败，不能把旧话当回复
    expect(agyStripReplay("\n" + quota + "\n新的回答\n第三轮".replace("\n第三轮", "") , "s-ws")).toEqual({ text: "", replayOnly: true });
  });

  it("whitespace tolerance does not swallow differing text", () => {
    rememberAgyReply("甲乙", "s-ws2");
    expect(agyStripReplayedPrefix("\n甲 乙丙", "s-ws2")).toBe("\n甲 乙丙");
  });
});

// #6383 — session/load 不保证给全历史，session/prompt 却可能从第一轮开始回放。
describe("agy cold resume with unmarked prompt history", () => {
  const turns = Array.from({ length: 27 }, (_, i) => `第${i + 1}轮 [归档](/tmp/old-${i}.png) ${"历史".repeat(721)}。`);
  const fresh = "[本轮二维码](/tmp/current.png)";

  it("keeps only the new reply across repeated cold loads after twenty turns", () => {
    const id = "cold-27";
    for (const turn of turns) rememberAgyReply(turn, id);
    const replay = turns.join("");
    const result = agyStripReplay(replay + fresh, id);
    expect(result.text.length).toBe(fresh.length);
    expect(result).toEqual({ text: fresh, replayOnly: false });
    rememberAgyReply(result.text, id);
    expect(agyStripReplay(replay + fresh, id)).toEqual({ text: "", replayOnly: true });
    expect(agyStripReplayedPrefix(replay + fresh + "下一轮", id)).toBe("下一轮");
  });

  it("does not let a partial load win over the complete prompt or erase a recent suffix", () => {
    const id = "cold-partial";
    for (const turn of ["甲乙", "丙丁", "戊己"]) rememberAgyReply(turn, id);
    for (const seed of ["甲", "甲乙", "丙丁", "戊己", "甲乙"]) {
      seedAgyReplaysFromLoad(id, seed);
      expect(agyStripReplayedPrefix("甲乙丙丁戊己" + fresh, id)).toBe(fresh);
      expect(agyStripReplayedPrefix("丙丁戊己" + fresh, id)).toBe(fresh);
      expect(agyStripReplay("甲乙丙丁戊己", id).replayOnly).toBe(true);
    }
  });

  it("handles an evicted beginning, short last turn, and a quote of the old answer in new text", () => {
    const id = "cold-overflow";
    const old = Array.from({ length: 240 }, (_, i) => `history-${i} long enough for a quote`);
    old.push("好");
    for (const turn of old) rememberAgyReply(turn, id);
    const replay = old.join("\n");
    const quote = "本轮引用「" + old[239] + "」中的一句。";
    expect(agyReplyHistorySizeForTests(id)).toBeLessThanOrEqual(200);
    expect(agyStripReplayedPrefix(replay + quote, id).length).toBe(quote.length);
    expect(agyStripReplay(replay + quote, id)).toEqual({ text: quote, replayOnly: false });
    expect(agyStripReplay(replay + "\n ", id)).toEqual({ text: "", replayOnly: true });
    expect(agyStripReplayedPrefix(quote, id)).toBe(quote);
  });

  it("never cuts at a single long quote or at a short word inside a new reply", () => {
    const id = "new-quote";
    const old = "this is a perfectly ordinary previous answer";
    rememberAgyReply(old, id);
    const quote = "你的原文是「" + old + "」，以下是我的建议。";
    expect(agyStripReplayedPrefix(quote, id)).toBe(quote);
    rememberAgyReply("好的", id);
    expect(agyStripReplayedPrefix("这一条是好的选择", id)).toBe("这一条是好的选择");
  });

  it("uses a confirmed load prefix and an ordered tail across gaps without losing a later quote", () => {
    const id = "cold-gap";
    const latest = "这是最后一份可确认的历史附件记录：[旧图](/tmp/old.png)";
    rememberAgyReply(latest, id);
    rememberAgyReply("好", id);
    const first = "最早一轮的握手摘要。";
    seedAgyReplaysFromLoad(id, first);
    const replay = first + "未保留的中间几轮。" + latest + "\n好";
    const answer = "我会引用「" + latest + "」这一句。";
    expect(agyStripReplay(replay + answer, id)).toEqual({ text: answer, replayOnly: false });
    expect(agyStripReplay(replay, id)).toEqual({ text: "", replayOnly: true });
    expect(agyStripReplayedPrefix(answer, id)).toBe(answer);
    expect(agyStripReplayedPrefix(first + "这段是好的", id)).toBe("这段是好的");
  });

  it("bounds oversized history, preserves legitimate large output and detects pure replay after compaction", () => {
    const id = "cold-large";
    const large = "💬很长的回复".repeat(50_000);
    rememberAgyReply("最初的回复。", id);
    expect(agyStripReplayedPrefix(large, id).length).toBe(large.length);
    rememberAgyReply(large, id);
    expect(agyStripReplay("最初的回复。\n" + large, id).replayOnly).toBe(true);
    expect(agyStripReplayedPrefix("最初的回复。\n" + large + fresh, id).length).toBe(fresh.length);
    expect(agyReplyHistorySizeForTests(id)).toBe(0);
    // AGY 也会仅重放末轮，不能因为全文已折叠便漏掉这一种。
    expect(agyStripReplayedPrefix(large + fresh, id).length).toBe(fresh.length);
  });

  it("does not consume a second identical answer as part of the load", () => {
    const id = "cold-new-repeat";
    const turn = "这是一段可能被作者要求原封不动重发的回答。";
    rememberAgyReply(turn, id);
    const load = "更早的内容。" + turn;
    seedAgyReplaysFromLoad(id, load);
    expect(agyStripReplay(load + turn, id)).toEqual({ text: turn, replayOnly: false });
  });

  it("forgets replay evidence together with the session, including seed-only eviction", () => {
    const id = "reused-id";
    seedAgyReplaysFromLoad(id, "好");
    forgetAgySession(id);
    rememberAgyReply("好", id);
    expect(agyStripReplay("好", id)).toEqual({ text: "好", replayOnly: false });
    for (let i = 0; i < 9; i++) seedAgyReplaysFromLoad("old-seed-" + i, "旧内容");
    expect(agyReplyHistorySizeForTests("old-seed-0")).toBe(0);
  });
});

// #6444 — session/load 未发握手回放、session/prompt 却原样重放整段历史（线上实测 30,405 字符）且零新输出时，
// 首轮落入缓存成为 k=1 单条记录后，次轮及后续轮次绝不能陷入「k=1 && !sawReplay ⇒ 永久放行复读」死循环。
describe("#6444 agy k=1 unmarked history replay loop protection", () => {
  it("detects replayOnly=true on the 2nd and 3rd turn for a 30,405-char unmarked history blob", () => {
    const id = "k1-30405-loop";
    const base = Array.from({ length: 120 }, (_, i) => `【R${189 + (i % 7)}】2026 年度盘点视频渲染进度与分镜摘要 #${i} `).join("\n");
    const blob30405 = (base.repeat(10)).slice(0, 30_405);
    expect(blob30405.length).toBe(30_405);

    // 首轮：无本地历史且 handshakeReplayText 为空，整段 30,405 字作为 1 条记录写入缓存
    expect(agyStripReplay(blob30405, id)).toEqual({ text: blob30405, replayOnly: false });
    rememberAgyReply(blob30405, id);
    expect(agyReplyHistorySizeForTests(id)).toBe(1);

    // 次轮：再次原样吐出同一段 30,405 字且无新内容 ⇒ 必须立即识别为纯回放
    expect(agyStripReplay(blob30405, id)).toEqual({ text: "", replayOnly: true });
    // 第三轮（及附带首尾空白变体）：持续识别为纯回放，彻底阻断复读死循环
    expect(agyStripReplay("\n" + blob30405 + "\n  ", id)).toEqual({ text: "", replayOnly: true });
  });

  it("detects replayOnly=true on the 2nd turn even when the single cached blob exceeds 32KB (archived older/lastLarge)", () => {
    const id = "k1-oversized-45k";
    const blob45k = "年度盘点历史归档片段-".repeat(4100);
    expect(blob45k.length).toBeGreaterThan(32 * 1024);

    rememberAgyReply(blob45k, id);
    expect(agyReplyHistorySizeForTests(id)).toBe(0);
    expect(agyStripReplay(blob45k, id)).toEqual({ text: "", replayOnly: true });
  });

  it("strips the cached 30,405-char k=1 blob cleanly when turn 2 appends genuine new output", () => {
    const id = "k1-30405-with-tail";
    const blob30405 = "历史段落内容汇总。".repeat(3379).slice(0, 30_405);
    rememberAgyReply(blob30405, id);

    const fresh = "这是本轮新生成的视频交付链接：/tmp/final-2026.mp4";
    expect(agyStripReplay(blob30405 + "\n" + fresh, id)).toEqual({ text: "\n" + fresh, replayOnly: false });
    rememberAgyReply(fresh, id);
    expect(agyStripReplay(blob30405 + "\n" + fresh, id)).toEqual({ text: "", replayOnly: true });
  });

  it("never false-kills consecutive short legitimate replies across multiple turns", () => {
    for (const phrase of ["好", "好的", "收到", "OK", "NO_CHANGE"]) {
      const id = `short-ok-${phrase}`;
      rememberAgyReply(phrase, id);
      for (let round = 2; round <= 4; round++) {
        expect(agyStripReplay(phrase, id)).toEqual({ text: phrase, replayOnly: false });
        rememberAgyReply(phrase, id);
      }
      // 但若某轮真的把前几轮按序拼接重放出来（k>=2 且无新内容），仍能准确识别纯回放
      expect(agyStripReplay(phrase + phrase, id)).toEqual({ text: "", replayOnly: true });
    }
  });

  it("tolerates one exact repeat of a medium-short sentence, then catches multi-turn zero-delta loops", () => {
    const id = "k1-medium-loop";
    const msg = "正在后台渲染视频草稿，完成后会第一时间通知你。"; // 23 chars (17..64)
    rememberAgyReply(msg, id);

    // 第 2 轮重复一次：容忍（可能用户重发了同一问题）
    expect(agyStripReplay(msg, id)).toEqual({ text: msg, replayOnly: false });
    rememberAgyReply(msg, id);

    // 第 3 轮连续一字不差复读无增量 ⇒ 判 replayOnly=true 打破循环
    expect(agyStripReplay(msg, id)).toEqual({ text: "", replayOnly: true });

    // 若中间插入了其他正常不同回复，重复计数归零，不会跨轮误判
    const id2 = "k1-medium-interleaved";
    rememberAgyReply(msg, id2);
    expect(agyStripReplay(msg, id2)).toEqual({ text: msg, replayOnly: false });
    rememberAgyReply(msg, id2);
    expect(agyStripReplay("中间插入了一条全新进展汇报。", id2)).toEqual({ text: "中间插入了一条全新进展汇报。", replayOnly: false });
    rememberAgyReply("中间插入了一条全新进展汇报。", id2);
    rememberAgyReply(msg, id2);
    expect(agyStripReplay(msg, id2)).toEqual({ text: msg, replayOnly: false });
  });
});
