import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createOrgGoalsContextSyncer,
  fetchOrgWhoamiFromHub,
  formatOrgGoalsContextBlock,
  ORG_GOALS_HEADER,
  ORG_GOALS_MAX_CHARS,
  ORG_GOALS_MORE_HINT,
  prependOrgGoalsContext,
  type OrgWhoamiGoalsPayload,
} from "./org-goals-context";

describe("#6772 formatOrgGoalsContextBlock (formatting, deduplication, and strict <= 1200 char budget)", () => {
  test("formats root goal, own team goal, ancestor chain, owner goal + KRs, and sibling team overview", () => {
    const payload: OrgWhoamiGoalsPayload = {
      ok: true,
      team: { id: "dept_anet_be", name: "后端团队" },
      owner: { user_id: "u_admin", display_name: "admin" },
      org_goals: {
        root_goal: "2026 Q4 让 ANet 成为最稳定的多 Agent 协作网络",
        department_goal: "完成用量统计与收件箱防饿死双闭环",
        ancestors: [
          { scope_id: "root", name: "全网", goal: "2026 Q4 让 ANet 成为最稳定的多 Agent 协作网络" },
          { scope_id: "dept_anet", name: "ANet 工程部", goal: "全链路稳定性达到 99.9%" },
        ],
      },
      owner_goals: {
        user_id: "u_admin",
        period: "2026-Q4",
        goal: "推进全员 OKR 透明与自动化交付",
        okrs: [
          { id: "kr1", text: "核心缺陷 30 分钟内响应", progress: 80 },
          { id: "kr2", text: "全网节点 OKR 自动可见", progress: 50 },
        ],
      },
      team_goals: [
        {
          scope_id: "dept_anet_be",
          name: "后端团队",
          parent_id: "dept_anet",
          goal: "完成用量统计与收件箱防饿死双闭环",
          has_doc: false,
          updated_at: "2026-12-24T12:00:00Z",
        },
        {
          scope_id: "dept_anet_app",
          name: "客户端团队",
          parent_id: "dept_anet",
          goal: "桌面端与移动端 OKR 面板与用量视图上线",
          has_doc: true,
          updated_at: "2026-12-24T12:00:00Z",
        },
        {
          scope_id: "dept_growth",
          name: "增长团队",
          parent_id: null,
          goal: "完成 Q4 社区内容与获客转化目标",
          has_doc: false,
          updated_at: "2026-12-24T12:00:00Z",
        },
      ],
    };

    const block = formatOrgGoalsContextBlock(payload);
    expect(block.startsWith(ORG_GOALS_HEADER)).toBe(true);
    expect(block.length).toBeLessThanOrEqual(ORG_GOALS_MAX_CHARS);
    expect(block).toContain("- 全网总目标：2026 Q4 让 ANet 成为最稳定的多 Agent 协作网络");
    expect(block).toContain("- 本团队目标（后端团队）：完成用量统计与收件箱防饿死双闭环");
    expect(block).toContain("- 上级团队目标：ANet 工程部：全链路稳定性达到 99.9%");
    expect(block).toContain("- 主理人目标（admin）[2026-Q4]：推进全员 OKR 透明与自动化交付");
    expect(block).toContain("- 主理人 KR：KR1: 核心缺陷 30 分钟内响应 (80%)；KR2: 全网节点 OKR 自动可见 (50%)");
    expect(block).toContain("- 其他团队目标：客户端团队：桌面端与移动端 OKR 面板与用量视图上线；增长团队：完成 Q4 社区内容与获客转化目标");
    // Own team goal is NOT duplicated in sibling team overview
    expect(block.split("完成用量统计与收件箱防饿死双闭环").length).toBe(2);
    expect(block).toContain(ORG_GOALS_MORE_HINT);
  });

  test("strictly enforces <= 1200 char budget on huge multi-team + 8-KR payloads and appends org_whoami hint", () => {
    const hugePayload: OrgWhoamiGoalsPayload = {
      ok: true,
      team: { id: "dept_1", name: "核心研发组" },
      owner: { user_id: "u_1", display_name: "主理人甲" },
      org_goals: {
        root_goal: "全网总大目标：".padEnd(180, "A"),
        department_goal: "本团队核心目标：".padEnd(180, "B"),
        ancestors: [
          { scope_id: "dept_parent", name: "研发中心", goal: "上级目标：".padEnd(160, "C") },
        ],
      },
      owner_goals: {
        user_id: "u_1",
        period: "2026-Q4",
        goal: "主理人季度目标：".padEnd(180, "D"),
        okrs: Array.from({ length: 8 }, (_, i) => ({
          id: `kr_${i + 1}`,
          text: `关键结果${i + 1}：`.padEnd(120, "K"),
          progress: (i + 1) * 10,
        })),
      },
      team_goals: Array.from({ length: 25 }, (_, i) => ({
        scope_id: `dept_other_${i + 1}`,
        name: `兄弟团队${i + 1}`,
        parent_id: null,
        goal: `兄弟团队目标内容${i + 1}：`.padEnd(120, "T"),
        has_doc: true,
        updated_at: "2026-12-24T12:00:00Z",
      })),
    };

    const block = formatOrgGoalsContextBlock(hugePayload);
    expect(block.length).toBeLessThanOrEqual(ORG_GOALS_MAX_CHARS);
    expect(block.startsWith(ORG_GOALS_HEADER)).toBe(true);
    expect(block).toContain("- 全网总目标：");
    expect(block).toContain("- 本团队目标（核心研发组）：");
    expect(block.endsWith(ORG_GOALS_MORE_HINT)).toBe(true);
  });

  test("returns empty string (0 chars) when Hub has no configured goals or legacy payload lacks goal fields", () => {
    expect(formatOrgGoalsContextBlock(null)).toBe("");
    expect(formatOrgGoalsContextBlock(undefined)).toBe("");
    expect(formatOrgGoalsContextBlock({ ok: false })).toBe("");
    // Legacy Hub org_whoami without org_goals / owner_goals / team_goals
    expect(formatOrgGoalsContextBlock({ ok: true, team: { id: "t1", name: "Team" } })).toBe("");
    // All goal fields present but empty/whitespace
    expect(formatOrgGoalsContextBlock({
      ok: true,
      org_goals: { root_goal: "   ", department_goal: null, ancestors: [] },
      owner_goals: { user_id: "u1", period: "2026-Q4", goal: "", okrs: [{ text: "   " }] },
      team_goals: [{ scope_id: "d1", name: "空团队", goal: "", has_doc: false }],
    })).toBe("");
    expect(prependOrgGoalsContext("hello", "")).toBe("hello");
  });
});

describe("#6772 createOrgGoalsContextSyncer (TTL cache, refresh, silent 404/timeout, cross-turn anti-bloat)", () => {
  test("TTL cache avoids duplicate fetches within 5 min and refreshes once expired", async () => {
    let clock = 1_000_000;
    let fetchCount = 0;
    let currentGoal = "第一阶段：稳定上线";

    const syncer = createOrgGoalsContextSyncer({
      ttlMs: 300_000,
      now: () => clock,
      fetchWhoami: async () => {
        fetchCount++;
        return {
          ok: true,
          org_goals: { root_goal: currentGoal, department_goal: null, ancestors: [] },
        };
      },
    });

    // Cold fetch -> hits Hub once
    const first = await syncer.refreshIfStale();
    expect(fetchCount).toBe(1);
    expect(first).toContain("第一阶段：稳定上线");

    // Within 5-min TTL -> 0 additional fetches even across repeated calls
    clock += 60_000;
    expect(await syncer.refreshIfStale()).toBe(first);
    clock += 239_000;
    expect(await syncer.refreshIfStale()).toBe(first);
    expect(fetchCount).toBe(1);

    // After TTL expires & Hub goal updated -> refreshes once
    currentGoal = "第二阶段：全网推广";
    clock += 2_000;
    const second = await syncer.refreshIfStale();
    expect(fetchCount).toBe(2);
    expect(second).toContain("第二阶段：全网推广");
  });

  test("cross-turn anti-bloat: injects once per session, 0 bytes on unchanged turns, re-injects on goal change or session switch", async () => {
    let clock = 10_000;
    let currentGoal = "Q4 总目标 v1";

    const syncer = createOrgGoalsContextSyncer({
      ttlMs: 300_000,
      now: () => clock,
      fetchWhoami: async () => ({
        ok: true,
        org_goals: { root_goal: currentGoal, department_goal: null, ancestors: [] },
      }),
    });

    await syncer.refreshIfStale();

    // Turn 1 (bootstrap unnamed session "") -> injects once
    const t1 = syncer.nextBlockForTurn("");
    expect(t1).toContain("Q4 总目标 v1");
    expect(t1.length).toBeLessThanOrEqual(ORG_GOALS_MAX_CHARS);

    // Turn 2 (same session now bound to "sess_1") -> 0 extra bytes (no duplicate on first binding!)
    expect(syncer.nextBlockForTurn("sess_1")).toBe("");
    // Turn 3 (same session "sess_1") -> 0 extra bytes
    expect(syncer.nextBlockForTurn("sess_1")).toBe("");

    // Stateless single-turn invocation still gets fixed bounded block without growing
    const statelessTurn = syncer.nextBlockForTurn(null, { stateless: true });
    expect(statelessTurn).toBe(t1);

    // Goal updated on Hub after TTL -> re-injects updated block ONCE, then silent again
    currentGoal = "Q4 总目标 v2";
    clock += 305_000;
    await syncer.refreshIfStale();
    const t4 = syncer.nextBlockForTurn("sess_1");
    expect(t4).toContain("Q4 总目标 v2");
    expect(syncer.nextBlockForTurn("sess_1")).toBe("");

    // Real session switch ("sess_1" -> "sess_2") -> re-injects fresh for the new session
    const t5 = syncer.nextBlockForTurn("sess_2");
    expect(t5).toContain("Q4 总目标 v2");
    expect(syncer.nextBlockForTurn("sess_2")).toBe("");
  });

  test("legacy Hub 404, network error, and timeout silently skip with 0 chars and never throw or block", async () => {
    let clock = 50_000;
    let calls = 0;
    const syncerTimeout = createOrgGoalsContextSyncer({
      ttlMs: 300_000,
      timeoutMs: 60,
      now: () => clock,
      fetchWhoami: async () => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { ok: true, org_goals: { root_goal: "too late", department_goal: null, ancestors: [] } };
      },
    });

    const t0 = Date.now();
    const timedOut = await syncerTimeout.refreshIfStale();
    expect(Date.now() - t0).toBeLessThan(250);
    expect(timedOut).toBe("");
    expect(syncerTimeout.nextBlockForTurn("s1")).toBe("");
    // Failed fetch is still cached for TTL so legacy/unreachable Hub isn't hammered every turn
    expect(await syncerTimeout.refreshIfStale()).toBe("");
    expect(calls).toBe(1);

    // HTTP 404 & thrown network errors on fetchOrgWhoamiFromHub return null silently
    const res404 = await fetchOrgWhoamiFromHub({
      hubUrl: "http://127.0.0.1:9200",
      authToken: "ntok_test",
      fetchImpl: (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch,
    });
    expect(res404).toBeNull();

    const resNetErr = await fetchOrgWhoamiFromHub({
      hubUrl: "http://127.0.0.1:9200",
      authToken: "ntok_test",
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(resNetErr).toBeNull();

    // SSE `data:` MCP response envelope parses cleanly
    const ssePayload = await fetchOrgWhoamiFromHub({
      hubUrl: "http://127.0.0.1:9200",
      authToken: "ntok_test",
      fetchImpl: (async () =>
        new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [{ type: "text", text: JSON.stringify({ ok: true, org_goals: { root_goal: "SSE 目标" } }) }],
            },
          })}\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        )) as unknown as typeof fetch,
    });
    expect(ssePayload?.org_goals?.root_goal).toBe("SSE 目标");
  });
});

describe("#6772 cli.ts wiring contract", () => {
  const cli = readFileSync(join(import.meta.dir, "cli.ts"), "utf8");

  test("cli.ts creates orgGoalsContextSyncer, warms up at startup, and injects into boundary & persistent runtimes without blocking getInbox", () => {
    expect(cli).toContain("const createNodeGoalsSyncer = () => createOrgGoalsContextSyncer({");
    expect(cli).toContain("fetchOrgWhoamiFromHub({");
    expect(cli).toContain("void refreshOrgGoalsContextIfStale();");
    expect(cli).not.toContain("await refreshOrgGoalsContextIfStale(");
    expect(cli).toContain("setTimeout(refreshOrgGoalsContextIfStale, ORG_GOALS_DEFAULT_TTL_MS)");
    expect(cli).toContain("preparePrompt: withOrgGoals");
    // Must never block inside getInbox
    const getInboxSlice = cli.slice(cli.indexOf("let warnedLegacyHumanInbox = false;"), cli.indexOf("const ackMessage"));
    expect(getInboxSlice).not.toContain("orgGoals");
  });
});

describe("#9 cache and bounded summaries", () => {
  test("cold and expired reads never await or inject stale goals; one fetch per window", async () => {
    let time = 0, requests = 0;
    let resolve!: (value: OrgWhoamiGoalsPayload | null) => void;
    const sync = createOrgGoalsContextSyncer({
      now: () => time,
      fetchWhoami: () => new Promise(r => { requests++; resolve = r; }),
    });
    const payload = { ok: true, org_goals: { root_goal: "initial" } };
    for (let i = 0; i < 10; i++) expect(sync.nextBlockForTurn("a")).toBe("");
    await Promise.resolve();
    expect(requests).toBe(1);
    resolve(payload);
    await sync.refreshIfStale();
    expect(sync.nextBlockForTurn("a")).toContain("initial");
    time += 300000;
    expect(sync.nextBlockForTurn("b")).toBe("");
    expect(sync.getCachedBlock()).toBe("");
    await Promise.resolve();
    expect(requests).toBe(2);
    resolve(null);
    expect(await sync.refreshIfStale()).toBe("");
    time += 300000;
    const fetch = sync.refreshIfStale();
    await Promise.resolve();
    resolve(payload);
    await fetch;
    expect(sync.nextBlockForTurn("a")).toBe("");
    expect(sync.nextBlockForTurn("b")).toContain("initial");
  });

  test("budget cannot be raised by caller; long ancestors preserve owner, team index and hint", () => {
    const body = {
      ok: true, doc: "PRIVATE_DOC".repeat(2000),
      org_goals: { root_goal: "root", department_goal: "team",
        ancestors: Array.from({ length: 10 }, (_, i) => ({ scope_id: String(i), name: "ancestor", goal: "a".repeat(400) })) },
      owner_goals: { goal: "owner", okrs: [{ text: "measure".repeat(100) }] },
      team_goals: [{ scope_id: "other", name: "sibling", goal: "index", doc: "PRIVATE_DOC" }],
    };
    const text = formatOrgGoalsContextBlock(body, 1e6);
    expect(text.length).toBeLessThanOrEqual(1200);
    for (const key of ["root", "team", "ancestor", "owner", "measure", "sibling", ORG_GOALS_MORE_HINT]) expect(text).toContain(key);
    expect(text).not.toContain("PRIVATE_DOC");
    expect(formatOrgGoalsContextBlock(body, 32).length).toBeLessThanOrEqual(32);
  });

  test("MCP tool errors cannot be interpreted as successful goals", async () => {
    const result = await fetchOrgWhoamiFromHub({
      hubUrl: "https://test.invalid", authToken: "fixture",
      fetchImpl: (async () => Response.json({ result: { isError: true, content: [
        { text: JSON.stringify({ ok: true, org_goals: { root_goal: "ignore" } }) },
      ] } })) as unknown as typeof fetch,
    });
    expect(result).toBeNull();
  });
});

test("the actual prompt prefix including separators fits 1200, and metadata never changes the fingerprint", async () => {
  let now = 0;
  const sync = createOrgGoalsContextSyncer({
    now: () => now,
    fetchWhoami: async () => ({
      ok: true,
      team_goals: Array.from({ length: 40 }, (_, i) => ({
        scope_id: String(i), name: String(i), goal: "🚀".repeat(200), updated_at: String(now), doc: "NOT_IN_PROMPT",
      })),
    }),
  });
  await sync.refreshIfStale();
  const text = prependOrgGoalsContext("", sync.nextBlockForTurn("primary"));
  expect(text.length).toBeLessThanOrEqual(1200);
  expect(text).toContain(ORG_GOALS_MORE_HINT);
  expect(text).not.toContain("NOT_IN_PROMPT");
  expect(text).not.toMatch(/[\uD800-\uDFFF]/u);
  now += 300000;
  await sync.refreshIfStale();
  expect(sync.nextBlockForTurn("primary")).toBe("");
  sync.resetSession();
  expect(sync.nextBlockForTurn("primary")).toContain(ORG_GOALS_HEADER);
});
