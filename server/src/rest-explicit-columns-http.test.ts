import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRIVATE_DB_DIR = mkdtempSync(join(tmpdir(), "anet-rest-columns-"));
process.env.COMMHUB_DB ||= join(PRIVATE_DB_DIR, "hub.db");

let db: typeof import("./db.js").db;
let server: ReturnType<typeof Bun.serve>;
let base = "";
let token = "";
let networkId = "";

const INTERNAL_SENTINEL = "future_internal_only";
const sortedKeys = (value: Record<string, unknown>): string[] => Object.keys(value).sort();
const sorted = (values: readonly string[]): string[] => [...values].sort();

// Independent wire-contract golden. Do not derive these expectations from
// rest-projections.ts: doing so makes a deleted projection column disappear
// from both the response and the expected value, producing a false green.
const GOLDEN_RESPONSE_KEYS = {
  networkList: [
    "network_id", "network_name", "owner_id", "description", "settings",
    "created_at", "updated_at", "visibility", "max_members", "member_role", "name",
  ],
  // 🔴 #1097：GET /api/auth/me 走的是 auth.ts 的 getUserAllNetworks()，
  //    与 GET /api/networks 的 admin 分支**不是同一条查询**。
  //    server.ts:985 直接返回原始行，没有 :1166 那个 withNetworkNameAlias，
  //    所以比 networkList 少一个 "name"。这里逐字写死，不从 rest-projections.ts 推导
  //    —— 理由见本文件顶部：从投影推导会让被删掉的列同时从响应和期望里消失，产生假绿。
  authMeNetwork: [
    "network_id", "network_name", "owner_id", "description", "settings",
    "created_at", "updated_at", "visibility", "max_members", "member_role", "agent_access", "task_access",
    // RFC-040(#455):不是列,是每次请求现算的「我负责的部门 + 全部下级」(department-heads.ts)。
    "managed_department_ids",
  ],
  networkDetail: [
    "network_id", "network_name", "owner_id", "description", "settings",
    "created_at", "updated_at", "visibility", "max_members",
  ],
  statusSession: [
    "resume_id", "alias", "tmux_name", "server", "ip", "hostname", "agent",
    "project_dir", "os_user", "version", "status", "task", "output", "progress", "score",
    "cpu_load_1min", "cpu_cores", "mem_total_gb", "mem_used_gb", "mem_avail_gb",
    "disk_total_gb", "disk_used_gb", "disk_avail_gb", "process_rss_bytes",
    "process_rss_mb", "process_cpu_pct", "process_uptime_seconds",
    "process_in_flight_count", "network_id", "registered_at", "updated_at",
    "node_id", "session_id", "config_path", "channels", "last_seen_at", "model",
    "external_schedules", "rules_file_capable", "skills_capable", "files_capable", "logs_capable", "runtime", "host", "process_telemetry",
    // #448 — layered node health (memory-only; null when not reported or stale).
    "health", "health_observed_ms_ago",
    // #500 step 2 — open tasks on that node (task-queue-ahead.ts); full projection only.
    "queue_depth",
  ],
  task: [
    "task_id", "from_node_id", "from_name", "to_node_id", "to_name", "priority",
    "status", "content", "result", "in_reply_to", "requires_response", "scope",
    "created_at", "delivered_at", "started_at", "runtime_submitted_at", "consumed_at",
    "completed_at", "expires_at", "network_id", "parent_task_id", "meta_json",
    "thread_id", "turn_id", "late_replies",
    // #6418 — directional attachment summary derived in-memory from meta_json (zero extra SQL).
    "request_attachment_count", "reply_attachment_count", "attachment_direction",
  ],
  audit: [
    "id", "user_id", "username", "action", "target_type", "target_id", "detail",
    "ip", "network_id", "created_at",
  ],
  taskEvent: [
    "id", "task_id", "from_status", "to_status", "event_type", "actor", "detail",
    "created_at", "network_id",
  ],
  completion: [
    "id", "session_name", "task", "result", "artifacts", "score",
    "duration_minutes", "network_id", "completed_at",
  ],
  scheduledTask: [
    "schedule_id", "network_id", "name", "target_node_id", "target_alias",
    "task_content", "priority", "schedule_type", "timezone", "overlap_policy",
    "misfire_policy", "status", "next_run_at", "last_run_at", "revision",
    "created_at", "updated_at", "schedule", "watchers", "is_watcher", "can_edit", "can_manage_watchers",
  ],
} as const;

async function api(path: string): Promise<any> {
  const response = await fetch(`${base}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  return response.json();
}

// 30s 而不是 bun 默认的 5s:这个 hook 跑 register()(KDF)+bootServer(),
// 本机空载基线 ~620ms,而 2026-08-17 与 2026-08-31 两次 CI 上它被 5s 上限打死
// (0 pass / 1 fail / Ran 1 test —— 见 #928、#1627)。5247ms 是**被截断的下界**,
// 不是测量值,所以余量按基线的 ~48x 取,而不是按那个数取。
beforeAll(async () => {
  ({ db } = await import("./db.js"));
  const { register } = await import("./auth.js");
  const auth = register(`rest_shape_${Date.now()}`, "RestShape-Strong-1!", undefined, "rest-shape");
  expect(auth.ok).toBe(true);
  token = auth.token!;
  networkId = auth.network_id!;

  // Simulate future migrations. Any REST SELECT * silently broadcasts these
  // columns; every endpoint below must keep them private without needing a
  // code change when the table grows.
  for (const table of ["networks", "sessions", "audit_log", "task_events", "tasks", "completions", "scheduled_tasks"]) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${INTERNAL_SENTINEL} TEXT`);
  }

  db.run(
    `INSERT INTO sessions (resume_id, alias, status, agent, model, network_id, external_schedules)
     VALUES ('resume-rest-shape', 'rest-shape-node', 'idle', 'agent-node:codex', 'gpt-shape', ?1, ?2)`,
    [networkId, JSON.stringify({ observed_at: "2026-08-10T02:00:00.000Z", schedules: [] })],
  );
  db.run("UPDATE sessions SET os_user = ?1 WHERE alias = ?2", ["domain\\runner", "rest-shape-node"]);
  db.run("INSERT INTO sessions (resume_id, alias, status, project_dir, network_id) VALUES (?1, ?2, 'idle', ?3, ?4)",
    ["rest-legacy", "legacy-no-user", "/workspace/do-not-infer/project", networkId]);
  db.run(
    `INSERT INTO tasks (task_id, from_name, to_name, status, content, priority, network_id, parent_task_id, meta_json)
     VALUES ('task-rest-shape', 'sender', 'rest-shape-node', 'delivered', 'shape', 'normal', ?1, 'parent-shape', '{"attachment":true}')`,
    [networkId],
  );
  db.run(
    `INSERT INTO task_events (task_id, from_status, to_status, actor, detail, network_id)
     VALUES ('task-rest-shape', 'created', 'delivered', 'shape-test', 'shape', ?1)`,
    [networkId],
  );
  db.run(
    `INSERT INTO completions (id, session_name, task, result, network_id)
     VALUES ('completion-rest-shape', 'rest-shape-node', 'shape', 'done', ?1)`,
    [networkId],
  );
  db.run(
    `INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, ip, network_id)
     VALUES ((SELECT owner_id FROM networks WHERE network_id = ?1), 'shape-user', 'shape_action', 'shape', 'shape-id', 'shape', '127.0.0.1', ?1)`,
    [networkId],
  );
  db.run(
    `INSERT INTO scheduled_tasks
       (schedule_id, network_id, created_by, name, target_node_id, target_alias,
        task_content, schedule_type, schedule_json, timezone, next_run_at)
     VALUES ('schedule-rest-shape', ?1, 'private-user-id', 'shape schedule',
             'node-rest-shape', 'rest-shape-node', 'shape task', 'interval',
             '{"type":"interval","every_seconds":3600}', 'UTC', '2099-01-01T00:00:00.000Z')`,
    [networkId],
  );

  const mod = await import("./server.js");
  server = mod.bootServer({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.port}`;
}, 30_000);

afterAll(() => {
  try { server?.stop(true); } catch {}
  try { rmSync(PRIVATE_DB_DIR, { recursive: true, force: true }); } catch {}
});

describe("#311 REST response projections are stable across future ALTER TABLE", () => {
  test("network list and detail preserve their existing public keys", async () => {
    const list = await api("/api/networks");
    const row = list.networks.find((item: any) => item.network_id === networkId);
    expect(sortedKeys(row)).toEqual(sorted(GOLDEN_RESPONSE_KEYS.networkList));
    expect(row[INTERNAL_SENTINEL]).toBeUndefined();

    const detail = await api(`/api/networks/${networkId}`);
    expect(sortedKeys(detail.network)).toEqual(sorted(GOLDEN_RESPONSE_KEYS.networkDetail));
    expect(detail.network[INTERNAL_SENTINEL]).toBeUndefined();
  });

  // 🔴 #1097：这条补的是 test647 抓到的一个**真覆盖洞**。
  //    tests/test647-rest-explicit-columns 的 L3b 变异把 auth.ts 的
  //    `SELECT ${sqlColumns(NETWORK_REST_COLUMNS, "n")}, nm.role as member_role`
  //    改成 `SELECT n.*, …`，而**整套测试仍然全绿** —— 因为 getUserAllNetworks()
  //    只在两处可达：server.ts:985(GET /api/auth/me) 与 server.ts:1165
  //    (GET /api/networks 的三元 **else** 分支)，而上面那条测试打的是 /api/networks
  //    且它的用户走 **if** 分支（:1156-1162 的内联查询）⇒ 两条可达路径一条都没覆盖。
  test("auth/me networks come from an explicit column list, not SELECT *", async () => {
    const me = await api("/api/auth/me");
    const row = me.networks.find((item: any) => item.network_id === networkId);
    expect(row).toBeDefined();
    expect(sortedKeys(row)).toEqual(sorted(GOLDEN_RESPONSE_KEYS.authMeNetwork));
    expect(row[INTERNAL_SENTINEL]).toBeUndefined();
  });

  test("full status preserves telemetry compatibility without storage drift", async () => {
    const body = await api(`/api/status?network_id=${networkId}`);
    const row = body.sessions.find((item: any) => item.alias === "rest-shape-node");
    expect(sortedKeys(row)).toEqual(sorted(GOLDEN_RESPONSE_KEYS.statusSession));
    expect(row.os_user).toBe("domain\\runner");
    expect(body.sessions.find((s: any) => s.alias === "legacy-no-user").os_user).toBeNull();
    const light = await api(`/api/status?network_id=${networkId}&light=1`);
    expect(light.sessions.find((s: any) => s.alias === row.alias)).not.toHaveProperty("os_user");
    const url = base + `/api/status?network_id=${networkId}&alias=rest-shape-node`;
    expect((await fetch(url)).status).toBe(401);
    const { register } = await import("./auth.js");
    const other = register(`other_shape_${Date.now()}`, "RestShape-Strong-2!", undefined, "other-shape");
    expect(other.ok).toBe(true);
    expect((await fetch(url, { headers: { Authorization: `Bearer ${other.token}` } })).status).toBe(403);
    expect(row[INTERNAL_SENTINEL]).toBeUndefined();
    expect(row.external_schedules).toEqual({ observed_at: "2026-08-10T02:00:00.000Z", schedules: [] });
  });

  test("task list and task detail expose the same explicit contract", async () => {
    const list = await api(`/api/tasks?network_id=${networkId}&task_id=task-rest-shape&skip_stats=1`);
    expect(sortedKeys(list.tasks[0])).toEqual(sorted(GOLDEN_RESPONSE_KEYS.task));
    expect(list.tasks[0][INTERNAL_SENTINEL]).toBeUndefined();

    const detail = await api(`/api/tasks/task-rest-shape?network_id=${networkId}`);
    expect(sortedKeys(detail.task)).toEqual(sorted(GOLDEN_RESPONSE_KEYS.task));
    expect(detail.task[INTERNAL_SENTINEL]).toBeUndefined();
  });

  // #2884 —— 共享会话忙的失败：任务详情/列表要把「排队」与「会话等待」分开报。
  // 现场那条 412 分钟的任务**不是排程任务**（scheduled_task_runs 里没有它），
  // 所以投影必须落在任务读端点，不能只改排程 run。
  test("#2884 busy failures expose queue vs session-wait split (non-scheduled tasks too)", async () => {
    const BUSY = "[n] opencode 任务未提交：共享会话在 30 分钟 内一直处于忙碌状态，本任务没有发出";
    // 时间用 JS 算再传参：`datetime('now','-N minutes')` 是 SQLite 方言，
    // PG ladder 里会直接报错 (#2884)。completed_at 留空表示「现在」，由断言侧不需要它。
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString().replace("T", " ").replace(/\..+/, "");
    const nowTs = minutesAgo(0);
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, status, content, priority, result,
                          created_at, started_at, completed_at, network_id)
       VALUES ('task-busy-shape', 'sender', 'rest-shape-node', 'failed', 'busy', 'normal', ?1, ?2, ?3, ?4, ?5)`,
      [BUSY, minutesAgo(412), minutesAgo(30), nowTs, networkId],
    );
    // 对照组：同一形状但原因不是会话忙 ⇒ 不能被加拆解
    db.run(
      `INSERT INTO tasks (task_id, from_name, to_name, status, content, priority, result,
                          created_at, started_at, completed_at, network_id)
       VALUES ('task-plain-fail', 'sender', 'rest-shape-node', 'failed', 'plain', 'normal',
               '执行出错: upstream refused', ?1, ?2, ?3, ?4)`,
      [minutesAgo(400), minutesAgo(370), nowTs, networkId],
    );

    const detail = await api(`/api/tasks/task-busy-shape?network_id=${networkId}`);
    expect(detail.task.status).toBe("failed");
    expect(detail.task.result).toContain("共享会话");
    expect(detail.task.result).toContain("排队 382 分钟");
    expect(detail.task.result).toContain("会话等待 30 分钟");
    expect(detail.task.result).toContain("不代表总共等了多久");
    // 幂等：再读一次不重复追加
    const again = await api(`/api/tasks/task-busy-shape?network_id=${networkId}`);
    expect(again.task.result.match(/实测总耗时/g)?.length).toBe(1);

    const plain = await api(`/api/tasks/task-plain-fail?network_id=${networkId}`);
    expect(plain.task.result).not.toContain("排队");

    // 列表端点走同一条投影
    const list = await api(`/api/tasks?network_id=${networkId}&task_id=task-busy-shape&skip_stats=1`);
    expect(list.tasks[0].result).toContain("排队 382 分钟");
    // 响应键不变（不新增字段）
    expect(sortedKeys(list.tasks[0])).toEqual(sorted(GOLDEN_RESPONSE_KEYS.task));
  });

  test("audit, task-event, and completion rows are explicit", async () => {
    const audit = await api("/api/audit-log?action=shape_action");
    expect(sortedKeys(audit.logs[0])).toEqual(sorted(GOLDEN_RESPONSE_KEYS.audit));
    expect(audit.logs[0][INTERNAL_SENTINEL]).toBeUndefined();

    const events = await api(`/api/task_events?network_id=${networkId}&task_id=task-rest-shape`);
    expect(sortedKeys(events.events[0])).toEqual(sorted(GOLDEN_RESPONSE_KEYS.taskEvent));
    expect(events.events[0][INTERNAL_SENTINEL]).toBeUndefined();

    const completions = await api(`/api/completions?network_id=${networkId}&since=2000-01-01T00:00:00.000Z`);
    expect(sortedKeys(completions.completions[0])).toEqual(sorted(GOLDEN_RESPONSE_KEYS.completion));
    expect(completions.completions[0][INTERNAL_SENTINEL]).toBeUndefined();
  });

  test("scheduled-task decoding keeps storage-only identity and JSON private", async () => {
    const body = await api(`/api/scheduled-tasks?network_id=${networkId}`);
    const row = body.schedules.find((item: any) => item.schedule_id === "schedule-rest-shape");
    expect(sortedKeys(row)).toEqual(sorted(GOLDEN_RESPONSE_KEYS.scheduledTask));
    expect(row.created_by).toBeUndefined();
    expect(row.schedule_json).toBeUndefined();
    expect(row[INTERNAL_SENTINEL]).toBeUndefined();
  });
});
