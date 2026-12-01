// #5910 —— 一条独立连接上的盐生成探针（供并发首次生成用例使用）。
// 用 psql 做适配器：每个进程持有自己的连接，不导入 db.ts（避免每个进程跑一遍建表 DDL），
// 只调用 product 代码里的 ensureNetworkQuotaSaltWith 那一句 SQL。
import { spawnSync } from "node:child_process";

const { TEST5910_PSQL: PSQL, TEST5910_PG_PORT: PORT, TEST5910_PG_USER: USER, TEST5910_NEW_DIR: NEW_DIR, AQ_DB: DB, AQ_NET: NET, AQ_ITER: ITER } = process.env as Record<string, string>;

const lit = (v: unknown): string => (v === null || v === undefined ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);

function runSql(q: string): string {
  const r = spawnSync(PSQL, ["-h", "127.0.0.1", "-p", PORT, "-U", USER, "-d", DB, "-tAc", q], {
    env: { ...process.env, PGPASSWORD: process.env.PGPASSWORD! },
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
  return r.stdout.trim();
}

/** 把 `?N` 换成 SQL 字面量（本用例的参数只有网络 id 和 64 位 hex，全部由本文件生成）。 */
function bind(q: string, params: any[]): string {
  return q.replace(/\?(\d+)/g, (_, n) => {
    const v = params[Number(n) - 1];
    if (v === undefined) throw new Error(`missing param ?${n}`);
    return lit(v);
  });
}

// 与 db 适配器一致：既接受 `run(sql, a, b)` 也接受 `run(sql, [a, b])`。
const flatten = (params: any[]): any[] => (params.length === 1 && Array.isArray(params[0]) ? params[0] : params);

const adapter = {
  get<T>(q: string, ...params: any[]): T | undefined {
    params = flatten(params);
    const out = runSql(`SELECT row_to_json(t)::text FROM (${bind(q, params)}) t`);
    return out ? (JSON.parse(out) as T) : undefined;
  },
  run(q: string, ...params: any[]): unknown {
    runSql(bind(q, flatten(params)));
    return undefined;
  },
};

const mod = await import(`${NEW_DIR}/src/account-quota-store.ts`);
if (process.env.AQ_DEBUG) {
  try {
    console.log("debug get:", JSON.stringify(adapter.get("SELECT quota_salt FROM networks WHERE network_id = ?1", NET)));
    adapter.run("UPDATE networks SET quota_salt = 'deadbeef' WHERE network_id = ?1 AND quota_salt IS NULL", NET);
    console.log("debug after update:", JSON.stringify(adapter.get("SELECT quota_salt FROM networks WHERE network_id = ?1", NET)));
  } catch (e: any) {
    console.log("debug error:", e?.message);
  }
}
const values: Array<string | null> = [];
for (let i = 0; i < Number(ITER || 1); i++) {
  try {
    values.push(mod.ensureNetworkQuotaSaltWith(adapter, NET));
  } catch (e: any) {
    console.error("prober direct error:", e?.message);
    process.exit(2);
  }
}
console.log(JSON.stringify({ values }));
