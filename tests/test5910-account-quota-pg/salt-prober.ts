// #5910 —— 一个独立进程里开**一个真 PgAdapter**（worker_thread + 保留连接），
// 调 product 代码的 ensureNetworkQuotaSaltWith；起跑栅栏保证 20 个进程都连上并读到 NULL 再放行。
//
// 不导入 db.ts（那会跑建表 DDL）；只导入 db-adapter.ts 与 account-quota-store.ts。
// 输出里**没有盐本身**：只打印 sha256 与长度，父进程比对。
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const { TEST5910_NEW_DIR: NEW_DIR, AQ_NET: NET, AQ_BARRIER: BARRIER, AQ_INDEX: INDEX } = process.env as Record<string, string>;

const [{ createAdapter }, mod] = await Promise.all([
  import(`${NEW_DIR}/src/db-adapter.ts`),
  import(`${NEW_DIR}/src/account-quota-store.ts`),
]);

const db = createAdapter();
const readyFile = join(BARRIER, `ready-${INDEX}`);
const goFile = join(BARRIER, "go");
const pause = new Int32Array(new SharedArrayBuffer(4));

let firstGet = true;
const adapter = {
  get<T>(q: string, ...params: any[]): T | undefined {
    const v = db.get<T>(q, ...params);
    if (firstGet) {
      firstGet = false;
      // 先把「已经连上并读到 NULL」报告给父进程，然后原地等放行信号。
      writeFileSync(readyFile, "1");
      const deadline = Date.now() + 120_000;
      while (!existsSync(goFile) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
    }
    return v;
  },
  run(q: string, ...params: any[]): unknown {
    return db.run(q, ...params);
  },
};

const salt = mod.ensureNetworkQuotaSaltWith(adapter, NET);
console.log(JSON.stringify({
  sha: salt ? createHash("sha256").update(salt).digest("hex") : "",
  len: salt ? salt.length : 0,
}));
