/**
 * Database Adapter — supports SQLite and PostgreSQL
 *
 * SQLite adapter: wraps bun:sqlite (sync)
 * PostgreSQL adapter: one Bun.SQL connection in a worker thread, bridged to the
 *   sync interface with Atomics.wait (pg-worker.ts)
 *
 * Key design: callers write SQLite-style SQL. PgAdapter auto-translates:
 *   - ?1, ?2  →  $1, $2
 *   - datetime('now'[, offset])  →  to_char(... AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
 *     (timestamps stay TEXT on both backends, RFC-039 §4.1)
 *   - BLOB  →  BYTEA
 *   - INTEGER PRIMARY KEY AUTOINCREMENT  →  BIGSERIAL PRIMARY KEY; INTEGER  →  BIGINT
 *   - ON CONFLICT(col) DO UPDATE SET  →  ON CONFLICT(col) DO UPDATE SET  (same syntax)
 */

import { Database } from "bun:sqlite";

export interface QueryResult {
  changes: number;
}

export interface DbAdapter {
  /** Execute a write query (INSERT/UPDATE/DELETE) */
  run(sql: string, params?: any[]): QueryResult;

  /** Query a single row */
  get<T = any>(sql: string, ...params: any[]): T | null;

  /** Query multiple rows */
  all<T = any>(sql: string, ...params: any[]): T[];

  /** Execute raw SQL (DDL) */
  exec(sql: string): void;

  /** Run a function inside a transaction */
  transaction<T>(fn: () => T): T;

  /** Close connection */
  close(): void;

  /** Dialect identifier */
  readonly dialect: "sqlite" | "postgres";

  /** True when transaction() is all-or-nothing on one connection. */
  readonly atomicTransactions: boolean;

  /**
   * Why features that need atomic transactions (scheduler, runtime evidence,
   * side-thread command outbox) must stay off on this adapter, or null when
   * they may run. Gates refuse on anything but null, so an adapter that does
   * not implement this also refuses.
   */
  readonly transactionalFeaturesRefusal: string | null;
}

/** RFC-039: opt-in for PostgreSQL features whose PG tests do not exist yet (S4). */
export const PG_EXPERIMENTAL_ENV = "COMMHUB_PG_EXPERIMENTAL";

// ════════════════════════════════════════════
//  SQLite Adapter (bun:sqlite, sync)
// ════════════════════════════════════════════

// #2614 —— 慢 SQL 观测。SQLite 是**同步**的：一条慢查询会直接卡住整个事件循环
// （生产实测 2026-10-26 每小时一次的 8–11 秒停顿就是 retention 的全表扫描，
// 症状是日志静默 + 在飞数暴涨 + RSS 冲到 4.5 GB）。之前没有任何一条日志能指出
// “是这条 SQL 卡了 11 秒”，只能靠事后比对日志静默的时间窗手工推断。
//
// 这里只在**超过阈值**时打一行日志，不含参数值（避免把令牌/正文写进日志）。
// `COMMHUB_SLOW_SQL_MS` 控制阈值（默认 1000 ms，设 0 关闭）。
const DEFAULT_SLOW_SQL_MS = 1000;

export function slowSqlThresholdMs(): number {
  const raw = Number(process.env.COMMHUB_SLOW_SQL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_SLOW_SQL_MS;
}

/** 截断 + 压平 SQL，只保留足够定位的头部（不包含绑定参数）。 */
export function formatSlowSql(ms: number, sql: string): string {
  const oneLine = sql.replace(/\s+/g, " ").trim().slice(0, 160);
  return `[commhub slow-sql] ${ms.toFixed(0)}ms ${oneLine}`;
}

let sqlTimingDisabled: boolean | null = null;

function logIfSlow(started: number, sql: string): void {
  if (sqlTimingDisabled === null) sqlTimingDisabled = slowSqlThresholdMs() <= 0;
  if (sqlTimingDisabled) return;
  const ms = performance.now() - started;
  if (ms < slowSqlThresholdMs()) return;
  console.log(formatSlowSql(ms, sql));
}

export class SQLiteAdapter implements DbAdapter {
  readonly dialect = "sqlite" as const;
  readonly atomicTransactions = true;
  get transactionalFeaturesRefusal(): string | null {
    return this.atomicTransactions ? null : "transactions on this adapter are not atomic";
  }
  constructor(private readonly rawDb: Database) {}

  run(sql: string, params?: any[]): QueryResult {
    const t0 = performance.now();
    try {
      return params ? this.rawDb.run(sql, params as any) : this.rawDb.run(sql);
    } finally {
      logIfSlow(t0, sql);
    }
  }

  get<T = any>(sql: string, ...params: any[]): T | null {
    const t0 = performance.now();
    try {
      return this.rawDb.query<T, any[]>(sql).get(...params) ?? null;
    } finally {
      logIfSlow(t0, sql);
    }
  }

  all<T = any>(sql: string, ...params: any[]): T[] {
    const t0 = performance.now();
    try {
      return this.rawDb.query<T, any[]>(sql).all(...params);
    } finally {
      logIfSlow(t0, sql);
    }
  }

  exec(sql: string): void {
    const t0 = performance.now();
    try {
      this.rawDb.exec(sql);
    } finally {
      logIfSlow(t0, sql);
    }
  }

  transaction<T>(fn: () => T): T {
    return this.rawDb.transaction(fn)();
  }

  close(): void {
    // #2151: once more than 20 distinct SQL strings have gone through query(),
    // bun:sqlite's close() can no longer really close the connection (measured:
    // close(true) reports "database is locked"), so SQLite never checkpoints and
    // a cleanly stopped Hub left its latest writes in -wal. Checkpoint first,
    // so the .db file alone is complete after a clean stop.
    try {
      const r = this.rawDb.query<{ busy: number; log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (r && r.busy !== 0) console.warn(`[commhub] WAL checkpoint on close was busy: ${JSON.stringify(r)}`);
    } catch (e) {
      console.warn(`[commhub] WAL checkpoint on close failed: ${(e as Error)?.message ?? e}`);
    }
    this.rawDb.close();
  }
}

// ════════════════════════════════════════════
//  PostgreSQL Adapter (pg Pool, sync bridge)
// ════════════════════════════════════════════

/**
 * PostgreSQL expression for SQLite's `datetime(...)` text: UTC, `YYYY-MM-DD HH:MM:SS`.
 * Timestamps stay TEXT on both backends (RFC-039 §4.1), so a column written by
 * `datetime('now')` compares, sorts and serialises the same way on each.
 */
function pgUtcText(expr: string): string {
  return `to_char((${expr}) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`;
}

/**
 * #5936 / #5952: PostgreSQL timestamp text normalization independent of PG session TimeZone/DST.
 * - NULL or blank strings evaluate to NULL inside `CASE` (matching SQLite `julianday('') === NULL`
 *   and avoiding PG planner predicate-reordering cast errors).
 * - Zoned ISO text (`...Z`, `+08:00`, `-0500`, `+08`) preserves its explicit offset via `CAST(... AS TIMESTAMPTZ)`.
 * - Unzoned UTC text (`YYYY-MM-DD HH:MM:SS`, `YYYY-MM-DD HH:MM:SS.sss`, `YYYY-MM-DD`) is interpreted as UTC via
 *   `CAST(... AS TIMESTAMP) AT TIME ZONE 'UTC'`.
 * - Regex uses `{0,1}` instead of `?` so `sqliteToPostgres()` never mistakes it for an unindexed `?` placeholder.
 */
export function pgUtcTimestamptz(expr: string): string {
  return `CASE WHEN (${expr}) IS NULL OR btrim(${expr}) = '' THEN NULL WHEN (${expr}) ~* '(Z|:[0-9]{2}(\\.[0-9]+){0,1}[+-][0-9]{2}(:[0-9]{2}|[0-9]{2}){0,1})$' THEN CAST(${expr} AS TIMESTAMPTZ) ELSE CAST(${expr} AS TIMESTAMP) AT TIME ZONE 'UTC' END`;
}

/**
 * #5952: PostgreSQL equivalent of SQLite's `json_extract(col, '$.a.b')` for string leaf fields.
 * Uses `CASE WHEN` so PostgreSQL's planner cannot evaluate `CAST(... AS JSONB)` before verifying
 * non-null object shape (`{...}`). Works across all PostgreSQL 9.4+ versions.
 */
export function pgJsonText(columnExpr: string, path: readonly string[]): string {
  if (path.length === 0) throw new Error("pgJsonText requires at least one path segment");
  const chain = path.map((seg, i) => {
    if (!/^[A-Za-z0-9_]+$/.test(seg)) throw new Error(`pgJsonText invalid path segment: ${seg}`);
    return `${i === path.length - 1 ? "->>" : "->"} '${seg}'`;
  }).join(" ");
  return `CASE WHEN ${columnExpr} IS NOT NULL AND left(btrim(${columnExpr}), 1) = '{' THEN CAST(${columnExpr} AS JSONB) ${chain} END`;
}

/**
 * Translate SQLite-style SQL to PostgreSQL.
 * Called on every query — must be fast (simple regex, no parsing).
 */
export function sqliteToPostgres(sql: string): string {
  let s = sql;
  // ── datetime translations (before ?N→$N to handle datetime('now', ?N)) ──
  // datetime('now', ?N) → UTC text of NOW() + $N  (param contains "+3600 seconds").
  // The CAST gives PG a type for a parameter it could not otherwise infer.
  s = s.replace(/datetime\s*\(\s*'now'\s*,\s*\?(\d+)\s*\)/gi, (_, n) => {
    return pgUtcText(`NOW() + CAST($${n} AS TEXT)::INTERVAL`);
  });
  // datetime('now', '+N seconds') → UTC text of NOW() + INTERVAL 'N seconds'
  s = s.replace(/datetime\s*\(\s*'now'\s*,\s*'([^']+)'\s*\)/gi, (_, offset) => {
    return pgUtcText(`NOW() + INTERVAL '${offset.replace(/^\+/, "")}'`);
  });
  // datetime('now') → UTC text of NOW()
  s = s.replace(/datetime\s*\(\s*'now'\s*\)/gi, pgUtcText("NOW()"));
  // strftime('%Y-%m-%d %H:%M:%f', 'now') → the same text with milliseconds
  s = s.replace(/strftime\s*\(\s*'%Y-%m-%d %H:%M:%f'\s*,\s*'now'\s*\)/gi,
    "to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS')");
  // ── Parameter placeholders ──
  // ?1, ?2 → $1, $2  (positional params)
  s = s.replace(/\?(\d+)/g, (_, n) => `$${n}`);
  // Unindexed ? → $N (sequential)
  let idx = 0;
  s = s.replace(/\?(?!\d)/g, () => `$${++idx}`);
  // ── DDL translations ──
  // INTEGER PRIMARY KEY AUTOINCREMENT → BIGSERIAL PRIMARY KEY
  s = s.replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, "BIGSERIAL PRIMARY KEY");
  // INTEGER → BIGINT: SQLite integers are 64-bit, and the Hub stores epoch
  // milliseconds in INTEGER columns (a 32-bit PG integer overflows).
  s = s.replace(/\bINTEGER\b/gi, "BIGINT");
  // REAL → DOUBLE PRECISION: SQLite REAL is 8-byte; PostgreSQL REAL is 4-byte
  // and would silently round telemetry and scores.
  s = s.replace(/\bREAL\b/gi, "DOUBLE PRECISION");
  // BLOB → BYTEA
  s = s.replace(/\bBLOB\b/gi, "BYTEA");
  return s;
}

/**
 * Split a multi-statement script on top-level `;`.
 *
 * A bare `split(";")` cut through SQL comments (db.ts has `;` inside `--`
 * comments) and through plpgsql `$$ … $$` bodies, so the Hub died on its
 * first schema block on PostgreSQL. This skips `--` and `/* *\/` comments
 * (dropping them) and keeps quoted strings, quoted identifiers and
 * dollar-quoted bodies intact.
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      i = close < 0 ? n : close + 2;
      cur += " ";
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          break;
        }
        j++;
      }
      cur += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "$") {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        const stop = close < 0 ? n : close + tag[0].length;
        cur += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (c === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += c;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * PostgreSQL adapter: synchronous facade over one long-lived worker thread
 * (RFC-039 S2b).
 *
 * The worker (pg-worker.ts) holds a single reserved Bun.SQL connection. Each
 * call posts one request and blocks on Atomics.wait until the worker answers,
 * so the DbAdapter interface stays synchronous — the same contract bun:sqlite
 * gives the rest of the Hub, including "nothing else runs while a transaction
 * is open". Because every statement uses the same backend connection,
 * BEGIN/COMMIT/ROLLBACK are real transactions.
 *
 * SQLite semantics kept on purpose:
 *   - a failed statement inside a transaction does not poison the transaction
 *     (each statement inside one runs under a savepoint);
 *   - nested transaction() calls become savepoints;
 *   - booleans bind as 1/0 and undefined as NULL.
 */
export class PgAdapter implements DbAdapter {
  readonly dialect = "postgres" as const;
  readonly atomicTransactions = true;
  /** Closed by default on PG even with real transactions: explicit opt-in only. */
  get transactionalFeaturesRefusal(): string | null {
    if (!this.atomicTransactions) return "transactions on this adapter are not atomic";
    if (process.env[PG_EXPERIMENTAL_ENV] === "1") return null;
    return `PostgreSQL support is experimental; set ${PG_EXPERIMENTAL_ENV}=1 to enable this feature on it (RFC-039)`;
  }
  private readonly port: MessagePort;
  private readonly flag: Int32Array;
  private readonly worker: import("node:worker_threads").Worker;
  private readonly waitMs: number;
  private txDepth = 0;

  constructor(connectionString: string) {
    const { Worker, MessageChannel } = require("node:worker_threads") as typeof import("node:worker_threads");
    const statementTimeoutMs = Number(process.env.COMMHUB_PG_STATEMENT_TIMEOUT_MS || 30_000);
    // The main thread waits a little longer than PG itself will run a statement.
    this.waitMs = statementTimeoutMs > 0 ? statementTimeoutMs + 5_000 : 300_000;
    const { port1, port2 } = new MessageChannel();
    this.port = port1 as unknown as MessagePort;
    this.flag = new Int32Array(new SharedArrayBuffer(4));
    this.worker = new Worker(new URL("./pg-worker.ts", import.meta.url), {
      workerData: { port: port2, flag: this.flag, url: connectionString, statementTimeoutMs },
      transferList: [port2 as any],
    });
    this.worker.unref();
    (port1 as any).unref?.();
    // Test connection on startup
    const test = this.request("SELECT 1 as ok");
    if (!test.rows?.[0]?.ok) throw new Error("PostgreSQL connection test failed");
    console.log("[commhub] PostgreSQL connection verified");
  }

  /** Send one already-translated statement to the worker and block for the answer. */
  private request(pgSql: string, params?: any[]): { rows: any[]; count: number } {
    const { receiveMessageOnPort } = require("node:worker_threads") as typeof import("node:worker_threads");
    const bound = (params ?? []).map(v => v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);
    Atomics.store(this.flag, 0, 0);
    (this.port as any).postMessage({ sql: pgSql, params: bound, guard: this.txDepth > 0 });
    if (Atomics.wait(this.flag, 0, 0, this.waitMs) === "timed-out") {
      throw new Error(`PG: no answer from the database worker within ${this.waitMs}ms`);
    }
    const reply = receiveMessageOnPort(this.port as any)?.message as any;
    if (!reply) throw new Error("PG: database worker signalled without a reply");
    if (!reply.ok) throw new Error(`PG: ${reply.error}`);
    return reply;
  }

  private querySync(sql: string, params?: any[]): { rows: any[]; count: number } {
    return this.request(sqliteToPostgres(sql), params);
  }

  run(sql: string, params?: any[]): QueryResult {
    if (sql.trim().toUpperCase().startsWith("PRAGMA")) return { changes: 0 };
    const result = this.querySync(sql, params);
    return { changes: result.count };
  }

  /** bun:sqlite also accepts get(sql, [a, b]); a lone array argument is the parameter list. */
  private static bindArgs(params: any[]): any[] | undefined {
    if (params.length === 1 && Array.isArray(params[0])) return params[0];
    return params.length > 0 ? params : undefined;
  }

  get<T = any>(sql: string, ...params: any[]): T | null {
    const result = this.querySync(sql, PgAdapter.bindArgs(params));
    return (result.rows?.[0] as T) ?? null;
  }

  all<T = any>(sql: string, ...params: any[]): T[] {
    const result = this.querySync(sql, PgAdapter.bindArgs(params));
    return (result.rows as T[]) ?? [];
  }

  exec(sql: string): void {
    if (sql.trim().toUpperCase().startsWith("PRAGMA")) return;
    const pgSql = sqliteToPostgres(sql);
    // Split multi-statement DDL (CREATE TABLE; CREATE INDEX; ...)
    const stmts = splitSqlStatements(pgSql);
    for (const stmt of stmts) {
      try { this.request(stmt); } catch (e: any) {
        // Ignore "already exists" errors for CREATE TABLE/INDEX IF NOT EXISTS
        if (!/already exists/.test(e.message)) throw e;
      }
    }
  }

  transaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    const savepoint = `anet_tx_${depth}`;
    // Control statements run unguarded: they are what the guard is made of.
    this.txDepth = 0;
    try { this.request(depth === 0 ? "BEGIN" : `SAVEPOINT ${savepoint}`); } finally { this.txDepth = depth; }
    this.txDepth = depth + 1;
    let result: T;
    try {
      result = fn();
    } catch (e) {
      this.txDepth = 0;
      try {
        if (depth === 0) this.request("ROLLBACK");
        else { this.request(`ROLLBACK TO SAVEPOINT ${savepoint}`); this.request(`RELEASE SAVEPOINT ${savepoint}`); }
      } catch {}
      this.txDepth = depth;
      throw e;
    }
    this.txDepth = 0;
    try { this.request(depth === 0 ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`); } finally { this.txDepth = depth; }
    return result;
  }

  close(): void {
    this.worker.terminate();
  }
}

// ════════════════════════════════════════════
//  Factory
// ════════════════════════════════════════════

export type DbTarget =
  | { kind: "postgres"; url: string }
  | { kind: "sqlite"; path: string };

/**
 * Refuse every inherited DATABASE_URL under the Bun test environment before
 * adapter selection, logging, DNS, or construction. A test that intentionally
 * exercises PostgreSQL needs a separately reviewed isolated harness; accepting
 * a shell/CI DATABASE_URL here could connect a unit test to production.
 */
export function assertSafeTestDatabaseEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV === "test" && env.DATABASE_URL) {
    throw new Error(
      "[commhub] REFUSING to honor inherited DATABASE_URL under NODE_ENV=test.\n" +
      "  Tests must unset DATABASE_URL and set COMMHUB_DB to an isolated path.\n" +
      "  This guard is fail-closed and has no opt-in bypass."
    );
  }
}

/**
 * Pure target selection after the inherited-DATABASE_URL safety gate.
 *
 * Test-default-prod GUARD: when `NODE_ENV === "test"` (set automatically by
 * `bun test`) AND `COMMHUB_DB` is unset, we REFUSE to fall through to the
 * default `~/.commhub/commhub.db` path. Several modules (notably
 * `server/src/auth.ts register()`) write into the configured database at
 * import-time-side-effect granularity; running their tests against the
 * production hub DB silently created spurious users / networks / tokens
 * on 2026-06-23 (4u / 4net / 8tok by one `bun -e` probe + an unknown
 * pre-existing history of test pollution in the same DB). The guard makes
 * the failure mode loud + actionable instead of silent + destructive.
 *
 * The production default path is a capability, not a generic fallback:
 * only canonical server entrypoints set COMMHUB_SERVER=1 before importing
 * the database graph. Tests, scripts, and `bun -e` probes must name an
 * explicit COMMHUB_DB (or a reviewed PostgreSQL DATABASE_URL), so forgetting
 * one fails before mkdir/open/write instead of touching the live Hub.
 */
/**
 * RFC-039 §9 — the one reviewed way a `bun test` process may use PostgreSQL.
 *
 * The inherited-DATABASE_URL guard stays absolute. A test that means to run
 * on PostgreSQL names a *different* variable, COMMHUB_TEST_PG_URL, which is
 * honoured only under NODE_ENV=test and only for a literal loopback host and
 * a database called `anet_…_test`, so it cannot reach a real Hub database by
 * accident. Error messages never carry credentials.
 */
export const TEST_PG_URL_ENV = "COMMHUB_TEST_PG_URL";
const TEST_PG_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const TEST_PG_DB_RE = /^anet_[a-z0-9_]*_test$/;
const TEST_PG_QUERY_KEYS = new Set(["connect_timeout", "sslmode", "application_name"]);

/** A PostgreSQL URL with user and password replaced, safe to print. */
export function redactPgUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.username || u.password) { u.username = "***"; u.password = ""; }
    return u.toString();
  } catch {
    return "<unparseable URL>";
  }
}

export function validateTestPgUrl(raw: string): string {
  const refuse = (why: string) => new Error(
    `[commhub] REFUSING ${TEST_PG_URL_ENV}=${redactPgUrl(raw)}: ${why}.\n` +
    "  It is test-only: postgres(ql)://<user>:<password>@127.0.0.1|localhost|[::1][:port]/anet_<name>_test",
  );
  let u: URL;
  try { u = new URL(raw); } catch { throw refuse("not a URL"); }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") throw refuse("scheme must be postgres:// or postgresql://");
  if (!TEST_PG_HOSTS.has(u.hostname)) throw refuse("host must be literally 127.0.0.1, localhost or ::1");
  const dbName = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!TEST_PG_DB_RE.test(dbName)) throw refuse("database name must match /^anet_[a-z0-9_]*_test$/");
  for (const key of u.searchParams.keys()) {
    if (!TEST_PG_QUERY_KEYS.has(key)) throw refuse(`query parameter "${key}" is not allowed`);
  }
  return raw;
}

function resolveDatabaseTargetAfterGuard(env: NodeJS.ProcessEnv): DbTarget {
  const testPgUrl = env[TEST_PG_URL_ENV];
  if (env.NODE_ENV === "test" && testPgUrl) {
    return { kind: "postgres", url: validateTestPgUrl(testPgUrl) };
  }

  const dbUrl = env.DATABASE_URL;
  if (dbUrl && (dbUrl.startsWith("postgres://") || dbUrl.startsWith("postgresql://"))) {
    return { kind: "postgres", url: dbUrl };
  }

  // Test-default-prod GUARD (see docblock above).
  if (env.NODE_ENV === "test" && !env.COMMHUB_DB) {
    throw new Error(
      "[commhub] REFUSING to open the default SQLite database under NODE_ENV=test.\n" +
      "  Tests must explicitly set COMMHUB_DB to a throwaway path so they don't\n" +
      "  pollute the production hub DB. Run tests via:\n" +
      "    COMMHUB_DB=/tmp/test-$$.db bun test src/\n" +
      "  (or use the `npm run test` script which sets this for you)."
    );
  }

  if (!env.COMMHUB_DB && env.COMMHUB_SERVER !== "1") {
    throw new Error(
      "[commhub] REFUSING to open the default production SQLite database from a non-server entrypoint.\n" +
      "  Scripts and probes must set an explicit COMMHUB_DB path. The canonical\n" +
      "  Hub entrypoints set COMMHUB_SERVER=1 before loading the database."
    );
  }

  return { kind: "sqlite", path: env.COMMHUB_DB || `${env.HOME}/.commhub/commhub.db` };
}

/** Pure public resolver used by tests without constructing an adapter. */
export function resolveDatabaseTarget(env: NodeJS.ProcessEnv = process.env): DbTarget {
  assertSafeTestDatabaseEnv(env);
  return resolveDatabaseTargetAfterGuard(env);
}

/**
 * Create the appropriate adapter based on environment.
 * The inherited-DATABASE_URL guard is deliberately the first executable line.
 */
export function createAdapter(): DbAdapter {
  assertSafeTestDatabaseEnv(process.env);
  const target = resolveDatabaseTargetAfterGuard(process.env);
  if (target.kind === "postgres") {
    console.log("[commhub] database: PostgreSQL");
    return new PgAdapter(target.url);
  }

  const { mkdirSync } = require("fs");
  const { dirname } = require("path");
  mkdirSync(dirname(target.path), { recursive: true });
  console.log(`[commhub] database: ${target.path}`);
  const rawDb = new Database(target.path);
  rawDb.exec("PRAGMA journal_mode=WAL");
  rawDb.exec("PRAGMA busy_timeout=5000");
  return new SQLiteAdapter(rawDb);
}
