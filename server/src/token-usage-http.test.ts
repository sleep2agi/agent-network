// #3952/#3950 —— `GET /api/token-usage` 的 HTTP 面。
//
// 这个端点存在的理由是「人能看见节点消耗了多少 token」，所以它必须钉住四条：
//
//   ① 节点令牌看不到（node 不是人 —— 与 catalog 读接口同一条边界）；
//   ② 别的网络的成员看不到本网络的用量（network 隔离）；
//   ③ **cache 不进 total**（实测 cache.read 可以是 total 的几百倍，
//      一旦混算，排行会变成「谁最老」而不是「谁用得最多」）；
//   ④ 空窗口要能分清「没人上报」与「用量为 0」—— 两者在表上同形。
//
// 另外钉住覆盖率的分母：只有 1 行时，读表的人不该把它读成「只有 1 台在干活」。
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-token-usage-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");

let server: ReturnType<typeof Bun.serve>;
let base = "";
let ownerToken = "", strangerToken = "", nodeToken = "";
let ownerNet = "", strangerNet = "";
// 路径写成字面量常量：`scripts/report-rest-visibility.py` 用「测试里出现带引号的完整路径」
// 判断这条路由有没有被请求过；模板串里拼参数会让它记成「从未被请求」。
const TOKEN_USAGE = "/api/token-usage";

const get = async (path: string, token?: string) => {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${base}${path}`, { headers });
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status: r.status, body, text };
};

beforeAll(async () => {
  const { db } = await import("./db.js");
  // 建表发生在 node-token-usage / departments 模块被 import 时（刻意的：只要 import 了它，表就一定在）。
  // 不先 import 就直接 INSERT ⇒ "no such table"，而那个错误看起来像"迁移没跑"。
  await import("./node-token-usage.js");
  await import("./departments.js");
  const { register, createNetworkTokenForNode } = await import("./auth.js");
  const stamp = Date.now();

  const owner = register(`tu_owner_${stamp}`, "TuOwner-Strong-1!");
  const stranger = register(`tu_stranger_${stamp}`, "TuStranger-Strong-1!");
  expect(owner.ok && stranger.ok).toBe(true);
  ownerToken = owner.token!;
  strangerToken = stranger.token!;
  ownerNet = owner.network_id!;
  strangerNet = stranger.network_id!;

  const ownerUserId = db.get<{ user_id: string }>(
    "SELECT user_id FROM users WHERE username = ?1", `tu_owner_${stamp}`)!.user_id;
  const nodeTok = createNetworkTokenForNode(ownerUserId, ownerNet, "tu-node", "n_tu_test");
  expect(nodeTok.ok).toBe(true);
  nodeToken = nodeTok.token!;

  // 两行当前小时用量：一行大（cache 远大于 body），一行小；再加一条 48h 前记录用于验证 24h vs 7d 双窗口。
  const now = new Date();
  const hour = `${now.toISOString().slice(0, 13)}`;
  const hour48Ago = `${new Date(now.getTime() - 48 * 3600_000).toISOString().slice(0, 13)}`;
  db.run(
    `INSERT INTO node_token_usage (network_id, node_id, hour, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
     VALUES (?1, 'n_tu_a', ?2, 'm1', 1000, 500, 900000, 0.25)`,
    [ownerNet, hour],
  );
  db.run(
    `INSERT INTO node_token_usage (network_id, node_id, hour, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
     VALUES (?1, 'n_tu_a', ?2, 'm1', 4000, 1000, 50000, 0.75)`,
    [ownerNet, hour48Ago],
  );
  db.run(
    `INSERT INTO node_token_usage (network_id, node_id, hour, model, input_tokens, output_tokens, cache_read_tokens, cost_usd)
     VALUES (?1, 'n_tu_b', ?2, 'm2', 10, 5, 100, 0.01)`,
    [ownerNet, hour],
  );
  // 另一个网络的行：绝不能出现在 owner 的读数里。
  db.run(
    `INSERT INTO node_token_usage (network_id, node_id, hour, model, input_tokens, output_tokens, cache_read_tokens)
     VALUES (?1, 'n_tu_x', ?2, 'mx', 77777, 77777, 77777)`,
    [strangerNet, hour],
  );

  // 覆盖率分母靠 sessions.version 判定：一台正式版 2.5.0（会报），一台旧版 preview.179（不会报），一台 2.5.1 正式版（会报）。
  db.run(
    `INSERT INTO network_departments (network_id, department_id, name, sort)
     VALUES (?1, 'dept_tu_eng', '研发部', 0)`,
    [ownerNet],
  );
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, department_id)
     VALUES ('n_tu_a', 'tu-capable', 'tu-capable', ?1, 'dept_tu_eng')`,
    [ownerNet],
  );
  db.run(
    `INSERT INTO nodes (node_id, node_name, alias, network_id, department_id)
     VALUES ('n_tu_b', 'tu-old', 'tu-old', ?1, NULL)`,
    [ownerNet],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, network_id, status, version)
     VALUES ('tu-s1', 'tu-capable', 'n_tu_a', ?1, 'idle', '2.5.0')`,
    [ownerNet],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, network_id, status, version)
     VALUES ('tu-s2', 'tu-old', 'n_tu_b', ?1, 'idle', '2.5.0-preview.179')`,
    [ownerNet],
  );
  db.run(
    `INSERT INTO sessions (resume_id, alias, node_id, network_id, status, version)
     VALUES ('tu-s3', 'tu-release-251', 'n_tu_c', ?1, 'idle', '2.5.1')`,
    [ownerNet],
  );

  // 用 bootServer 而不是 app.fetch：server.ts 只导出 bootServer（没有默认导出的 handler）。
  const mod: any = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  rmSync(PRIVATE_DB_DIR, { recursive: true, force: true });
});

describe("#3952 /api/token-usage", () => {
  test("本人网络：拿得到两行，且 total = input + output（cache 不进 total）", async () => {
    const r = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&since_hours=24`, ownerToken);
    expect(r.status).toBe(200);
    const nodes = r.body.nodes as any[];
    expect(nodes.length).toBe(2);
    expect(r.body.totals.input_tokens).toBe(1010);
    expect(r.body.totals.output_tokens).toBe(505);
    expect(r.body.totals.total_tokens).toBe(1515);
    // 镜像：cache 单列存在，且**不等于** total —— 混算的话这里会相等
    expect(r.body.totals.cache_read_tokens).toBe(900100);
    expect(r.body.totals.cache_read_tokens).not.toBe(r.body.totals.total_tokens);
    // 别的网络的行不在里面
    expect(nodes.every((n: any) => n.node_id !== "n_tu_x")).toBe(true);
  });

  test("不传 network_id：唯一所属网络时自动回退（与 /api/providers 同口径）", async () => {
    // 上一版这里 400 network_required，而同一页的 /api/providers 会给 200 ——
    // 同一台 hub 上相邻两个端点对同一个用户给不同答案，客户端被迫多写分支。
    const r = await get(`${TOKEN_USAGE}?since_hours=24`, ownerToken);
    expect(r.status).toBe(200);
    expect(r.body.network_id).toBe(ownerNet);
    // 镜像：既然回退了，就必须回退到**自己的**网络，而不是任意一个
    expect(r.body.network_id).not.toBe(strangerNet);
  });

  test("节点令牌看不到（user_token_required，不是 404 也不是空表）", async () => {
    const r = await get(`${TOKEN_USAGE}?network_id=${ownerNet}`, nodeToken);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("user_token_required");
  });

  test("别的网络的成员看不到（not a member，且不泄漏行数）", async () => {
    const r = await get(`${TOKEN_USAGE}?network_id=${ownerNet}`, strangerToken);
    expect(r.status).toBe(403);
    expect(r.body.nodes).toBeUndefined();
  });

  test("没令牌：401 而不是空表", async () => {
    const r = await get(`${TOKEN_USAGE}?network_id=${ownerNet}`);
    expect(r.status).toBe(401);
  });

  test("覆盖率分母：capable 识别正式版 2.5.0/2.5.1 与 preview.180+，排除 preview.179，且默认响应不含任何可选扩展键", async () => {
    const r = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&since_hours=24`, ownerToken);
    expect(r.status).toBe(200);
    expect("windows" in r.body).toBe(false);
    expect("node_id" in r.body).toBe(false);
    expect("hourly_24h" in r.body).toBe(false);
    expect("daily_30d" in r.body).toBe(false);
    expect("by_model" in r.body).toBe(false);
    expect("by_department" in r.body).toBe(false);
    const cov = r.body.coverage;
    expect(cov.reporting_nodes).toBe(2);
    expect(cov.capable_nodes).toBe(2);
    expect(cov.sessions_with_version).toBe(3);
    expect(cov.sessions_without_known_version).toBe(0);
    // 镜像：分母比分子大 ⇒ 这个字段不是把 reporting_nodes 复制了一遍
    expect(cov.sessions_with_version).toBeGreaterThan(cov.capable_nodes);
  });

  test("#6046 include_windows=1 与 windows=24h,7d 一次返回 h24 + d7 双窗口聚合且向后兼容", async () => {
    for (const qs of [`include_windows=1`, `windows=24h,7d`]) {
      const r = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&since_hours=24&${qs}`, ownerToken);
      expect(r.status).toBe(200);
      // 顶层 since_hours 响应 100% 向后兼容
      expect(r.body.totals.total_tokens).toBe(1515);
      expect(r.body.nodes.length).toBe(2);
      // 双窗口：h24 仅含 24h 内（1515），d7 含 48h 前记录（1515 + 5000 = 6515）
      expect(r.body.windows.h24.since_hours).toBe(24);
      expect(r.body.windows.h24.totals.total_tokens).toBe(1515);
      expect(r.body.windows.h24.totals.cache_read_tokens).toBe(900100);
      expect(r.body.windows.h24.totals.cost_usd).toBe(0.26);
      expect(r.body.windows.d7.since_hours).toBe(168);
      expect(r.body.windows.d7.totals.input_tokens).toBe(5010);
      expect(r.body.windows.d7.totals.output_tokens).toBe(1505);
      expect(r.body.windows.d7.totals.total_tokens).toBe(6515);
      expect(r.body.windows.d7.totals.cache_read_tokens).toBe(950100);
      expect(r.body.windows.d7.totals.cost_usd).toBe(1.01);
      expect(r.body.windows.d7.nodes.every((n: any) => n.node_id !== "n_tu_x")).toBe(true);
    }
  });

  test("#6046 node_id 过滤单节点明细（同步作用于双窗口，且严守网络隔离）", async () => {
    const r = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&node_id=n_tu_a&include_windows=1`, ownerToken);
    expect(r.status).toBe(200);
    expect(r.body.node_id).toBe("n_tu_a");
    expect(r.body.nodes.map((n: any) => n.node_id)).toEqual(["n_tu_a"]);
    expect(r.body.totals.total_tokens).toBe(1500);
    expect(r.body.windows.h24.nodes.map((n: any) => n.node_id)).toEqual(["n_tu_a"]);
    expect(r.body.windows.h24.totals.total_tokens).toBe(1500);
    expect(r.body.windows.d7.nodes.map((n: any) => n.node_id)).toEqual(["n_tu_a"]);
    expect(r.body.windows.d7.totals.total_tokens).toBe(6500);
    expect(r.body.windows.d7.totals.cost_usd).toBe(1);

    // 跨网络 node_id 不得泄露
    const cross = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&node_id=n_tu_x&include_windows=1`, ownerToken);
    expect(cross.status).toBe(200);
    expect(cross.body.nodes).toEqual([]);
    expect(cross.body.windows.h24.nodes).toEqual([]);
    expect(cross.body.windows.d7.nodes).toEqual([]);
  });

  test("#6053 include_series=1 返回连续补零 hourly_24h (24 桶) 与 daily_30d (默认 30 桶，支持 series_days/days 限幅)", async () => {
    const r = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&include_series=1`, ownerToken);
    expect(r.status).toBe(200);
    expect("by_model" in r.body).toBe(false);
    expect("by_department" in r.body).toBe(false);

    const hourly = r.body.hourly_24h as any[];
    expect(hourly.length).toBe(24);
    expect(hourly[23].total_tokens).toBe(1515);
    expect(hourly[23].cache_read_tokens).toBe(900100);
    expect(hourly[23].cost_usd).toBe(0.26);
    expect(hourly.filter((b) => b.total_tokens === 0).length).toBe(23);
    expect(hourly.reduce((s, b) => s + b.total_tokens, 0)).toBe(1515);

    const daily = r.body.daily_30d as any[];
    expect(daily.length).toBe(30);
    expect(daily[29].total_tokens).toBe(1515);
    expect(daily[29].active_nodes).toBe(2);
    expect(daily[27].total_tokens).toBe(5000);
    expect(daily[27].active_nodes).toBe(1);
    expect(daily.filter((b) => b.total_tokens === 0 && b.active_nodes === 0).length).toBe(28);
    expect(daily.reduce((s, b) => s + b.total_tokens, 0)).toBe(6515);

    // series_days=7 / days=90 / 上界限幅 90
    const r7 = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&include_series=1&series_days=7`, ownerToken);
    expect(r7.status).toBe(200);
    expect(r7.body.daily_30d.length).toBe(7);

    const r90 = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&include_series=1&days=90`, ownerToken);
    expect(r90.status).toBe(200);
    expect(r90.body.daily_30d.length).toBe(90);

    const rClamp = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&include_series=1&series_days=999`, ownerToken);
    expect(rClamp.status).toBe(200);
    expect(rClamp.body.daily_30d.length).toBe(90);
  });

  test("#6053 include_breakdown=1 返回按模型与按部门聚合（含未归属 null、按 total_tokens DESC、支持 node_id 与跨网隔离）", async () => {
    const r = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&since_hours=168&include_breakdown=1`, ownerToken);
    expect(r.status).toBe(200);
    expect("hourly_24h" in r.body).toBe(false);
    expect("daily_30d" in r.body).toBe(false);

    expect(r.body.by_model).toEqual([
      {
        model: "m1",
        node_count: 1,
        input_tokens: 5000,
        output_tokens: 1500,
        total_tokens: 6500,
        cache_read_tokens: 950000,
        cost_usd: 1,
      },
      {
        model: "m2",
        node_count: 1,
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        cache_read_tokens: 100,
        cost_usd: 0.01,
      },
    ]);
    expect(r.body.by_department).toEqual([
      {
        department_id: "dept_tu_eng",
        department_name: "研发部",
        node_count: 1,
        input_tokens: 5000,
        output_tokens: 1500,
        total_tokens: 6500,
        cache_read_tokens: 950000,
        cost_usd: 1,
      },
      {
        department_id: null,
        department_name: null,
        node_count: 1,
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        cache_read_tokens: 100,
        cost_usd: 0.01,
      },
    ]);

    // 组合查询 + 单节点 node_id 过滤
    const single = await get(
      `${TOKEN_USAGE}?network_id=${ownerNet}&node_id=n_tu_a&since_hours=168&include_windows=1&include_series=1&include_breakdown=1`,
      ownerToken,
    );
    expect(single.status).toBe(200);
    expect(single.body.hourly_24h.length).toBe(24);
    expect(single.body.hourly_24h[23].total_tokens).toBe(1500);
    expect(single.body.daily_30d.length).toBe(30);
    expect(single.body.daily_30d[29].active_nodes).toBe(1);
    expect(single.body.daily_30d[29].total_tokens).toBe(1500);
    expect(single.body.by_model.map((m: any) => m.model)).toEqual(["m1"]);
    expect(single.body.by_department.map((d: any) => d.department_id)).toEqual(["dept_tu_eng"]);

    // 跨网络 node_id 不泄露，且节点令牌与陌生人仍被拒绝
    const cross = await get(
      `${TOKEN_USAGE}?network_id=${ownerNet}&node_id=n_tu_x&include_series=1&include_breakdown=1`,
      ownerToken,
    );
    expect(cross.status).toBe(200);
    expect(cross.body.hourly_24h.every((b: any) => b.total_tokens === 0)).toBe(true);
    expect(cross.body.daily_30d.every((b: any) => b.total_tokens === 0 && b.active_nodes === 0)).toBe(true);
    expect(cross.body.by_model).toEqual([]);
    expect(cross.body.by_department).toEqual([]);

    const deniedNode = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&include_series=1&include_breakdown=1`, nodeToken);
    expect(deniedNode.status).toBe(403);
    expect(deniedNode.body.error).toBe("user_token_required");

    const deniedStranger = await get(`${TOKEN_USAGE}?network_id=${ownerNet}&include_series=1&include_breakdown=1`, strangerToken);
    expect(deniedStranger.status).toBe(403);
  });
});
