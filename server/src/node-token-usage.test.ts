// #3952 —— 节点 Token 审计：记账能累加、读账按节点聚合、且**只收计数不收内容**。
//
// admin 原话：「要对节点进行 Token 审计了，能看到节点消耗了多少 Token」。
// 现状是 Hub 里一行都没有（api_tokens 是鉴权令牌 id，不是用量），
// 而节点侧其实看得到（claude/codex 每轮都有 input/output tokens，只是打进了日志）。
//
// 判据四格：
//   ① 累加：同一小时同一 model 报两次 ⇒ 相加（一轮一报是常态，不是覆盖）
//   ② 读账：按节点聚合、按 total 降序（审计第一眼看"谁最多"）
//   ③ 口径：hour 是 UTC 小时桶；sinceHours 用它比较，与写入同口径
//   ④ 形状：表里**没有**任何内容列（prompt / message / credential）—— 由列清单钉住
import { describe, expect, test } from 'bun:test';
import './require-explicit-test-db';
import { db } from './db';
import {
  currentHourUtc,
  normalizeUsage,
  readTokenUsage,
  readTokenUsageByDepartment,
  readTokenUsageByModel,
  readTokenUsageDailySeries,
  readTokenUsageHourly24h,
  reportTokenUsage,
  sumTokenUsage,
  NODE_TOKEN_USAGE_COLUMNS,
} from './node-token-usage';
import './departments';

const net = 'net_tok_usage';
const nodeA = 'n_tok_a';
const nodeB = 'n_tok_b';

function cleanup() {
  db.run('DELETE FROM sessions WHERE network_id IN (?1, ?2)', [net, 'net_tok_other']);
  db.run('DELETE FROM node_token_usage WHERE network_id IN (?1, ?2)', [net, 'net_tok_other']);
  db.run('DELETE FROM nodes WHERE network_id IN (?1, ?2)', [net, 'net_tok_other']);
  db.run('DELETE FROM network_departments WHERE network_id IN (?1, ?2)', [net, 'net_tok_other']);
}

describe("#3952 节点 Token 审计", () => {
  test("① 同一小时同一 model 报两次 ⇒ 累加", () => {
    cleanup();
    const hour = '2026-11-05T10';
    expect(reportTokenUsage({ networkId: net, nodeId: nodeA, hour, model: 'deepseek/flash', inputTokens: 100, outputTokens: 20, costUsd: 0.08 }).ok).toBe(true);
    expect(reportTokenUsage({ networkId: net, nodeId: nodeA, hour, model: 'deepseek/flash', inputTokens: 50, outputTokens: 10 }).ok).toBe(true);
    const row = db.get<any>('SELECT input_tokens, output_tokens, cost_usd FROM node_token_usage WHERE network_id=?1 AND node_id=?2 AND hour=?3', net, nodeA, hour);
    expect(row.input_tokens).toBe(150);
    expect(row.output_tokens).toBe(30);
    expect(row.cost_usd).toBeCloseTo(0.08, 6);
  });

  test("② 读账按节点聚合、按 total 降序", () => {
    cleanup();
    const hour = currentHourUtc();
    db.run('INSERT INTO nodes(node_id,node_name,alias,network_id) VALUES(?1,?2,?2,?3)', [nodeA, 'aliasA', net]);
    db.run('INSERT INTO nodes(node_id,node_name,alias,network_id) VALUES(?1,?2,?2,?3)', [nodeB, 'aliasB', net]);
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour, model: 'm', inputTokens: 10, outputTokens: 5 });
    reportTokenUsage({ networkId: net, nodeId: nodeB, hour, model: 'm', inputTokens: 900, outputTokens: 100 });
    const rows = readTokenUsage(net, 24);
    expect(rows.map((r) => r.node_id)).toEqual([nodeB, nodeA]);
    expect(rows[0].total_tokens).toBe(1000);
    expect(rows[0].alias).toBe('aliasB');

    // Multiple sessions for the same node must never multiply the usage facts.
    for (const [rid, alias, network, stamp] of [
      ['t-old', 'before', net, '2026-10-01'],
      ['t-new', 'after', net, '2026-10-02'],
      ['t-other', 'elsewhere', 'net_tok_other', '2026-10-03'],
    ]) {
      db.run('INSERT INTO sessions(resume_id, alias, network_id, node_id, updated_at) VALUES(?1,?2,?3,?4,?5)',
        [rid, alias, network, nodeB, stamp]);
    }
    expect(readTokenUsage(net, 24)).toEqual(rows);
    db.run('DELETE FROM nodes WHERE node_id=?1 AND network_id=?2', [nodeB, net]);
    const fallback = readTokenUsage(net, 24, { nodeId: nodeB });
    expect(fallback).toEqual([{ ...rows[0], alias: 'after' }]);
    expect(sumTokenUsage(readTokenUsage(net, 24)).total_tokens).toBe(1015);
    cleanup();
  });

  test("③ 口径：窗口外的行不出现（hour 是 UTC 小时桶）", () => {
    cleanup();
    const now = currentHourUtc();
    const old = currentHourUtc(Date.now() - 48 * 3600_000);
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour: now, model: 'm', inputTokens: 1, outputTokens: 1 });
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour: old, model: 'm', inputTokens: 999, outputTokens: 999 });
    const rows = readTokenUsage(net, 24);
    expect(rows.length).toBe(1);
    expect(rows[0].total_tokens).toBe(2);
  });

  test("cache 单列：报进去不进 total（它是 input 的几百倍，混算会把排行变成「谁最老」）", () => {
    cleanup();
    const hour = currentHourUtc();
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour, model: 'm', inputTokens: 100, outputTokens: 10, cacheReadTokens: 50_000 });
    const rows = readTokenUsage(net, 24);
    expect(rows[0].total_tokens).toBe(110);
    expect(rows[0].cache_read_tokens).toBe(50_000);
  });

  test("④ 形状：表里没有任何内容列（prompt / message / credential 一律不存在）", () => {
    const shape = [...NODE_TOKEN_USAGE_COLUMNS].join(",");
    expect(shape).not.toMatch(/prompt|message|content|credential|secret|token_value/i);
    const cols = db.all<{ name: string }>(db.dialect === "postgres"
      ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'node_token_usage'"
      : "PRAGMA table_info(node_token_usage)").map((c) => c.name);
    expect(cols.sort()).toEqual([...NODE_TOKEN_USAGE_COLUMNS].sort());
  });

  test("什么都不报 ⇒ 拒绝，且不写全 0 行（0 与「没上报」不能同形）", () => {
    cleanup();
    expect(reportTokenUsage({ networkId: net, nodeId: nodeA }).ok).toBe(false);
    const n = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM node_token_usage WHERE network_id=?1', net)?.c;
    expect(n).toBe(0);
  });

  test("hour 形状不对 ⇒ 拒绝（不做「猜一个」）", () => {
    expect(normalizeUsage({ networkId: net, nodeId: nodeA, hour: '2026-11-05 10:00:00', inputTokens: 1 })).toBeNull();
  });

  test("镜像：turns / cost 没给就留空（不填 0 冒充「知道」）", () => {
    const norm = normalizeUsage({ networkId: net, nodeId: nodeA, hour: '2026-11-05T10', inputTokens: 5 });
    expect(norm?.turns).toBeNull();
    expect(norm?.costUsd).toBeNull();
  });

  test("#6046 单节点 nodeId 过滤与 sumTokenUsage 汇总（保持网络隔离与 cache 隔离）", () => {
    cleanup();
    const hour = currentHourUtc();
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour, model: 'm1', inputTokens: 120, outputTokens: 30, cacheReadTokens: 4000, costUsd: 0.12 });
    reportTokenUsage({ networkId: net, nodeId: nodeB, hour, model: 'm2', inputTokens: 500, outputTokens: 100, cacheReadTokens: 9000, costUsd: 0.55 });
    const onlyA = readTokenUsage(net, 24, { nodeId: nodeA });
    expect(onlyA.length).toBe(1);
    expect(onlyA[0].node_id).toBe(nodeA);
    expect(onlyA[0].total_tokens).toBe(150);
    expect(sumTokenUsage(onlyA)).toEqual({
      input_tokens: 120,
      output_tokens: 30,
      cache_read_tokens: 4000,
      total_tokens: 150,
      cost_usd: 0.12,
    });
    // 跨网或不存在的 node_id 返回空数组
    expect(readTokenUsage(net, 24, { nodeId: 'n_other_net' })).toEqual([]);
  });
});

// #3950 / #6046 —— 覆盖率分母：让「只有一行」不被读成「只有一个节点在干活」。
import { reportsTokenUsage, tokenUsageCoverage } from "./node-token-usage";

describe("#3950 / #6046 覆盖率分母", () => {
  test("版本判定：正式 SemVer >= 2.5.0 及 2.5.0-preview.180+ 会报；< .180 不会；非 2.5+ 线或未知返回 null", () => {
    // 正式版与 >2.5.0 预发版（#6046 修复）
    expect(reportsTokenUsage("2.5.0")).toBe(true);
    expect(reportsTokenUsage("2.5.0+build.1")).toBe(true);
    expect(reportsTokenUsage("2.5.1")).toBe(true);
    expect(reportsTokenUsage("2.5.1-preview.1")).toBe(true);
    expect(reportsTokenUsage("2.6.0")).toBe(true);
    expect(reportsTokenUsage("2.6.0-rc.1")).toBe(true);
    expect(reportsTokenUsage("3.0.0")).toBe(true);
    // 2.5.0-preview 边界
    expect(reportsTokenUsage("2.5.0-preview.247")).toBe(true);
    expect(reportsTokenUsage("2.5.0-preview.181")).toBe(true);
    expect(reportsTokenUsage("2.5.0-preview.180")).toBe(true);
    expect(reportsTokenUsage("2.5.0-preview.179")).toBe(false);
    expect(reportsTokenUsage("2.5.0-preview.164")).toBe(false);
    // 非 2.5+ 线（如 agent-network@2.3.0、2.4.x）或未知 prerelease/格式 ⇒ null（不猜）
    expect(reportsTokenUsage("2.5.0-alpha.1")).toBeNull();
    expect(reportsTokenUsage("2.4.1-preview.9")).toBeNull();
    expect(reportsTokenUsage("2.3.0")).toBeNull();
    expect(reportsTokenUsage("")).toBeNull();
    expect(reportsTokenUsage(null)).toBeNull();
  });

  test("分母三数：reporting / capable / 未知版本各自独立（含 2.5.0 / 2.5.1 正式版）", () => {
    const rows = [
      { version: "2.5.0" },
      { version: "2.5.1" },
      { version: "2.5.0-preview.181" },
      { version: "2.5.0-preview.179" },
      { version: "2.5.0-preview.164" },
      { version: "2.3.0" },
      { version: "codex-app-server" },
      { version: null },
    ];
    const cov = tokenUsageCoverage("net_x", 2, () => rows);
    expect(cov.reporting_nodes).toBe(2);
    expect(cov.capable_nodes).toBe(3);
    expect(cov.sessions_with_version).toBe(5);
    expect(cov.sessions_without_known_version).toBe(3);
    // 镜像：capable 只统计「能解析且 >= 阈值」，不等于 sessions_with_version
    expect(cov.capable_nodes).toBeLessThan(cov.sessions_with_version);
  });
});

describe("#6053 24h 曲线序列 / 30d 热力日序列 / 模型与部门盘点聚合", () => {
  test("readTokenUsageHourly24h：连续补零 24 个 UTC 小时桶，支持单节点过滤且严守跨网隔离", () => {
    cleanup();
    const fixedNow = Date.UTC(2026, 11, 9, 13, 30, 0); // 2026-12-09T13:30:00Z
    const hNow = currentHourUtc(fixedNow); // 2026-12-09T13
    const hPrev = currentHourUtc(fixedNow - 3 * 3_600_000); // 2026-12-09T10
    const hTooOld = currentHourUtc(fixedNow - 24 * 3_600_000); // 2026-12-08T13 (outside 24 buckets)

    reportTokenUsage({ networkId: net, nodeId: nodeA, hour: hNow, model: 'm1', inputTokens: 100, outputTokens: 20, cacheReadTokens: 5000, costUsd: 0.1 });
    reportTokenUsage({ networkId: net, nodeId: nodeB, hour: hNow, model: 'm2', inputTokens: 50, outputTokens: 10, cacheReadTokens: 200, costUsd: 0.05 });
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour: hPrev, model: 'm1', inputTokens: 300, outputTokens: 40, cacheReadTokens: 1000, costUsd: 0.25 });
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour: hTooOld, model: 'm1', inputTokens: 9999, outputTokens: 9999 });
    // Foreign network must never leak
    reportTokenUsage({ networkId: 'net_tok_other', nodeId: 'n_foreign', hour: hNow, model: 'm1', inputTokens: 8888, outputTokens: 8888 });

    const all = readTokenUsageHourly24h(net, { nowMs: fixedNow });
    expect(all.length).toBe(24);
    expect(all[0].hour).toBe('2026-12-08T14');
    expect(all[23].hour).toBe('2026-12-09T13');
    expect(all[23]).toEqual({
      hour: '2026-12-09T13',
      input_tokens: 150,
      output_tokens: 30,
      total_tokens: 180,
      cache_read_tokens: 5200,
      cost_usd: 0.15,
    });
    expect(all[20]).toEqual({
      hour: '2026-12-09T10',
      input_tokens: 300,
      output_tokens: 40,
      total_tokens: 340,
      cache_read_tokens: 1000,
      cost_usd: 0.25,
    });
    // Remaining 22 empty buckets are exact zeros
    expect(all.filter((b) => b.total_tokens === 0 && b.cache_read_tokens === 0 && b.cost_usd === 0).length).toBe(22);

    const onlyA = readTokenUsageHourly24h(net, { nodeId: nodeA, nowMs: fixedNow });
    expect(onlyA.length).toBe(24);
    expect(onlyA[23].total_tokens).toBe(120);
    expect(onlyA[23].cache_read_tokens).toBe(5000);
    expect(onlyA[20].total_tokens).toBe(340);
  });

  test("readTokenUsageDailySeries：连续补零 N 天日桶（默认 30，支持 7/90 与边界限幅）+ active_nodes 去重", () => {
    cleanup();
    const fixedNow = Date.UTC(2026, 11, 9, 13, 30, 0); // 2026-12-09
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour: '2026-12-09T02', model: 'm1', inputTokens: 100, outputTokens: 20, cacheReadTokens: 1000, costUsd: 0.1 });
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour: '2026-12-09T10', model: 'm2', inputTokens: 50, outputTokens: 30, cacheReadTokens: 500, costUsd: 0.05 });
    reportTokenUsage({ networkId: net, nodeId: nodeB, hour: '2026-12-09T11', model: 'm1', inputTokens: 200, outputTokens: 50, cacheReadTokens: 0, costUsd: 0.2 });
    reportTokenUsage({ networkId: net, nodeId: nodeA, hour: '2026-12-05T08', model: 'm1', inputTokens: 400, outputTokens: 100, cacheReadTokens: 2000, costUsd: 0.4 });
    // Foreign network must never leak
    reportTokenUsage({ networkId: 'net_tok_other', nodeId: 'n_foreign', hour: '2026-12-09T10', model: 'm1', inputTokens: 7777, outputTokens: 7777 });

    const d30 = readTokenUsageDailySeries(net, 30, { nowMs: fixedNow });
    expect(d30.length).toBe(30);
    expect(d30[0].date).toBe('2026-11-10');
    expect(d30[29].date).toBe('2026-12-09');
    expect(d30[29]).toEqual({
      date: '2026-12-09',
      input_tokens: 350,
      output_tokens: 100,
      total_tokens: 450,
      cache_read_tokens: 1500,
      cost_usd: 0.35,
      active_nodes: 2,
    });
    expect(d30[25]).toEqual({
      date: '2026-12-05',
      input_tokens: 400,
      output_tokens: 100,
      total_tokens: 500,
      cache_read_tokens: 2000,
      cost_usd: 0.4,
      active_nodes: 1,
    });
    expect(d30.filter((b) => b.total_tokens === 0 && b.active_nodes === 0).length).toBe(28);

    expect(readTokenUsageDailySeries(net, 7, { nowMs: fixedNow }).length).toBe(7);
    expect(readTokenUsageDailySeries(net, 90, { nowMs: fixedNow }).length).toBe(90);
    expect(readTokenUsageDailySeries(net, 0, { nowMs: fixedNow }).length).toBe(1);
    expect(readTokenUsageDailySeries(net, 999, { nowMs: fixedNow }).length).toBe(90);

    const onlyA = readTokenUsageDailySeries(net, 7, { nodeId: nodeA, nowMs: fixedNow });
    expect(onlyA[6].total_tokens).toBe(200);
    expect(onlyA[6].active_nodes).toBe(1);
  });

  test("readTokenUsageByModel & readTokenUsageByDepartment：按 total_tokens DESC 排序，未归属部门归 null，严守跨网隔离", () => {
    cleanup();
    const fixedNow = Date.UTC(2026, 11, 9, 13, 30, 0);
    const hour = currentHourUtc(fixedNow);
    db.run("INSERT INTO network_departments (network_id, department_id, name, sort) VALUES (?1, 'dept_eng', '研发部', 0)", [net]);
    db.run("INSERT INTO network_departments (network_id, department_id, name, sort) VALUES (?1, 'dept_ops', '运营部', 1)", [net]);
    db.run("INSERT INTO network_departments (network_id, department_id, name, sort) VALUES (?1, 'dept_eng', '他网研发', 0)", ['net_tok_other']);

    db.run("INSERT INTO nodes(node_id,node_name,alias,network_id,department_id) VALUES(?1,'a','a',?2,'dept_eng')", [nodeA, net]);
    db.run("INSERT INTO nodes(node_id,node_name,alias,network_id,department_id) VALUES(?1,'b','b',?2,NULL)", [nodeB, net]);
    db.run("INSERT INTO nodes(node_id,node_name,alias,network_id,department_id) VALUES('n_tok_c','c','c',?1,'dept_ops')", [net]);

    reportTokenUsage({ networkId: net, nodeId: nodeA, hour, model: 'openai/gpt-5', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 80000, costUsd: 0.5 });
    reportTokenUsage({ networkId: net, nodeId: nodeB, hour, model: 'openai/gpt-5', inputTokens: 300, outputTokens: 100, cacheReadTokens: 5000, costUsd: 0.15 });
    reportTokenUsage({ networkId: net, nodeId: 'n_tok_c', hour, model: 'claude/sonnet', inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, costUsd: 0.05 });
    // Foreign network data must never appear
    reportTokenUsage({ networkId: 'net_tok_other', nodeId: 'n_foreign', hour, model: 'foreign/model', inputTokens: 99999, outputTokens: 1 });

    const byModel = readTokenUsageByModel(net, 24, { nowMs: fixedNow });
    expect(byModel).toEqual([
      {
        model: 'openai/gpt-5',
        node_count: 2,
        input_tokens: 1300,
        output_tokens: 300,
        total_tokens: 1600,
        cache_read_tokens: 85000,
        cost_usd: 0.65,
      },
      {
        model: 'claude/sonnet',
        node_count: 1,
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
        cache_read_tokens: 1000,
        cost_usd: 0.05,
      },
    ]);

    const byDept = readTokenUsageByDepartment(net, 24, { nowMs: fixedNow });
    expect(byDept).toEqual([
      {
        department_id: 'dept_eng',
        department_name: '研发部',
        node_count: 1,
        input_tokens: 1000,
        output_tokens: 200,
        total_tokens: 1200,
        cache_read_tokens: 80000,
        cost_usd: 0.5,
      },
      {
        department_id: null,
        department_name: null,
        node_count: 1,
        input_tokens: 300,
        output_tokens: 100,
        total_tokens: 400,
        cache_read_tokens: 5000,
        cost_usd: 0.15,
      },
      {
        department_id: 'dept_ops',
        department_name: '运营部',
        node_count: 1,
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
        cache_read_tokens: 1000,
        cost_usd: 0.05,
      },
    ]);

    // Single-node filter applies to both model and department breakdowns
    expect(readTokenUsageByModel(net, 24, { nodeId: nodeB, nowMs: fixedNow }).map((r) => r.total_tokens)).toEqual([400]);
    expect(readTokenUsageByDepartment(net, 24, { nodeId: nodeB, nowMs: fixedNow })).toEqual([
      {
        department_id: null,
        department_name: null,
        node_count: 1,
        input_tokens: 300,
        output_tokens: 100,
        total_tokens: 400,
        cache_read_tokens: 5000,
        cost_usd: 0.15,
      },
    ]);

    // #6403: allowedNodeIds hard filtering (partial set, empty set, and unauthorized nodeId defense-in-depth)
    const onlyOps = new Set(['n_tok_c']);
    expect(readTokenUsage(net, 24, { allowedNodeIds: onlyOps, nowMs: fixedNow }).map((r) => r.node_id)).toEqual(['n_tok_c']);
    expect(readTokenUsageByModel(net, 24, { allowedNodeIds: onlyOps, nowMs: fixedNow }).map((r) => r.total_tokens)).toEqual([150]);
    expect(readTokenUsageByDepartment(net, 24, { allowedNodeIds: onlyOps, nowMs: fixedNow }).map((r) => r.department_id)).toEqual(['dept_ops']);
    expect(readTokenUsageHourly24h(net, { allowedNodeIds: onlyOps, nowMs: fixedNow }).reduce((s, b) => s + b.total_tokens, 0)).toBe(150);
    expect(readTokenUsageDailySeries(net, 7, { allowedNodeIds: onlyOps, nowMs: fixedNow }).reduce((s, b) => s + b.total_tokens, 0)).toBe(150);

    // Empty allowedNodeIds never emits invalid SQL `IN ()`
    const emptySet = new Set<string>();
    expect(readTokenUsage(net, 24, { allowedNodeIds: emptySet, nowMs: fixedNow })).toEqual([]);
    expect(readTokenUsageByModel(net, 24, { allowedNodeIds: emptySet, nowMs: fixedNow })).toEqual([]);
    expect(readTokenUsageByDepartment(net, 24, { allowedNodeIds: emptySet, nowMs: fixedNow })).toEqual([]);
    expect(readTokenUsageHourly24h(net, { allowedNodeIds: emptySet, nowMs: fixedNow }).every((b) => b.total_tokens === 0)).toBe(true);
    expect(readTokenUsageDailySeries(net, 7, { allowedNodeIds: emptySet, nowMs: fixedNow }).every((b) => b.total_tokens === 0 && b.active_nodes === 0)).toBe(true);
    expect(tokenUsageCoverage(net, 0, () => { throw new Error("must not query DB on empty allowedNodeIds"); }, { allowedNodeIds: emptySet })).toEqual({
      reporting_nodes: 0, capable_nodes: 0, sessions_with_version: 0, sessions_without_known_version: 0,
    });

    // Unauthorized explicit nodeId returns empty even if caller forgot HTTP-layer 403
    expect(readTokenUsage(net, 24, { nodeId: nodeA, allowedNodeIds: onlyOps, nowMs: fixedNow })).toEqual([]);
    expect(readTokenUsageByModel(net, 24, { nodeId: nodeA, allowedNodeIds: onlyOps, nowMs: fixedNow })).toEqual([]);
  });
});
