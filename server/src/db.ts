import { refreshScheduledBackoff } from "./scheduled-backoff.js"; import { scheduledFailureCode } from "./scheduled-failure-code.js";
import { createAdapter, type DbAdapter } from "./db-adapter"; import { withStatementHook } from "./status-read-cache"; // #431 写 sessions 的语句让 /api/status 缓存失效
import { inboxLeaseSchema } from "./inbox-consumer-lease";
import { sessionSourceGrantSchema } from "./session-source-grant";
import { sessionSourceAdmissionSchema, sessionSourceExecutionSchema, sessionSourceDeliverySchema, sessionSourceTransportSchema, sessionProjectCreateSchema, migrateProjectOperationJournal } from "./session-source-admission-store";
import { sessionSourceCreateGuards } from "./session-source-create";

export const db: DbAdapter = withStatementHook(createAdapter());
db.exec(sessionSourceGrantSchema);
db.exec(sessionSourceAdmissionSchema);
db.exec(sessionSourceExecutionSchema);
db.exec(sessionSourceDeliverySchema);
db.exec(sessionSourceTransportSchema);
db.exec(sessionProjectCreateSchema);
migrateProjectOperationJournal(db);

// #590 additive journal. Keep intent tombstones: deleting one permits the
// same user intent to create a second child after an uncertain outcome.
db.exec(`CREATE TABLE IF NOT EXISTS session_fork_requests (
  request_id TEXT PRIMARY KEY, intent_id TEXT NOT NULL,
  network_id TEXT NOT NULL, node_id TEXT NOT NULL, token_id TEXT NOT NULL,
  requester_token_id TEXT NOT NULL, requester_user_id TEXT NOT NULL,
  session_id TEXT NOT NULL, binding_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','in_progress','done','failed','unknown','expired')),
  result_session_id TEXT, error TEXT,
  UNIQUE(requester_user_id, network_id, intent_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_fork_active_node
  ON session_fork_requests(network_id,node_id) WHERE status IN ('pending','in_progress');`);

// Schema
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    resume_id     TEXT PRIMARY KEY,
    alias         TEXT,
    tmux_name     TEXT,
    server        TEXT DEFAULT 'unknown',
    ip            TEXT,
    hostname      TEXT,
    agent         TEXT,
    project_dir   TEXT,
    version       TEXT,
    status        TEXT DEFAULT 'offline',
    task          TEXT,
    output        TEXT,
    progress      INTEGER DEFAULT 0,
    score         REAL,
    cpu_load_1min REAL,
    cpu_cores     INTEGER,
    mem_total_gb  REAL,
    mem_used_gb   REAL,
    mem_avail_gb  REAL,
    disk_total_gb REAL,
    disk_used_gb  REAL,
    disk_avail_gb REAL,
    process_rss_bytes INTEGER,
    process_rss_mb REAL,
    process_cpu_pct REAL,
    process_uptime_seconds REAL,
    process_in_flight_count INTEGER,
    network_id    TEXT NOT NULL DEFAULT 'default',
    registered_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (network_id, alias)
  );

  CREATE TABLE IF NOT EXISTS inbox (
    id            TEXT PRIMARY KEY,
    session_name  TEXT NOT NULL,
    type          TEXT DEFAULT 'task',
    priority      TEXT DEFAULT 'normal',
    content       TEXT NOT NULL,
    context       TEXT,
    from_session  TEXT DEFAULT 'hub',
    acked         INTEGER DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_inbox_pending
    ON inbox(session_name, acked) WHERE acked = 0;

  -- #1459 ① — agent→用户的 desktop message 持久化收件箱。
  -- inbox 是 session_name(alias) 寻址的;desktop message 目标是 user_id,不能复用
  -- inbox(否则 /api/messages+inbox_count+SSE gate 一票 alias 域查询会隐性开始返回
  -- 用户消息)。单独一张 user_id 寻址表,镜像 inbox 的 acked/count 语义。
  -- message_id 即主键(dm_<uuid>,与 inbox「消息 id 即主键」同形)→ 写入用
  -- INSERT OR IGNORE,send_desktop_message 重试天然幂等,不会插出重复消息行。
  -- 索引留到 P3:读取查询形状定了再按真实 WHERE 加(SDK马 review:没查询就加索引是猜;
  -- 部分索引 acked=0 若「近期」读含已 ack 行则用不上)。P1 只落表。
  CREATE TABLE IF NOT EXISTS user_inbox (
    message_id    TEXT PRIMARY KEY,
    network_id    TEXT NOT NULL,
    user_id       TEXT NOT NULL,
    from_session  TEXT,
    kind          TEXT NOT NULL DEFAULT 'info',
    title         TEXT,
    content       TEXT NOT NULL,
    severity      TEXT NOT NULL DEFAULT 'info',
    meta_json     TEXT,
    acked         INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    acked_at      TEXT
  );

  -- #1459 ① P3 —— 现在有真实查询了才建索引（P1 刻意没建：没有查询就加索引是猜）。
  -- 覆盖回读分支的两条：
  --   列表  SELECT ... WHERE user_id = ? [AND acked = 0] ORDER BY created_at DESC
  --   未读数 SELECT COUNT(*) WHERE user_id = ? AND acked = 0
  -- 不是部分索引（不写 WHERE acked = 0）：列表在 unacked=0 时要读**含已 ack 的**
  -- 近期消息，部分索引那时用不上。
  CREATE INDEX IF NOT EXISTS idx_user_inbox_user_acked
    ON user_inbox(user_id, acked, created_at);

  -- 2026-11-23 —— App 聊天页每 5s 拉一次「我的私信/通知」：
  --   SELECT ... FROM user_inbox WHERE user_id=?1 ORDER BY created_at DESC LIMIT 100
  -- 上面那条索引是 (user_id, acked, created_at)，而这条查询**不过滤 acked** ⇒ 用不上
  -- created_at，只能 TEMP B-TREE 排序（线上 6920 行时单次 ~60ms）。补一条对齐排序的索引。
  CREATE INDEX IF NOT EXISTS idx_user_inbox_user_created
    ON user_inbox(user_id, created_at DESC);

  -- 2026-11-23 —— App 聊天页的另一条轮询 /api/messages?alias=…：
  --   SELECT ... FROM inbox WHERE created_at >= ?1 AND session_name = ?2 ORDER BY created_at DESC LIMIT n
  -- 线上 EXPLAIN 是 **SCAN inbox**（95,254 行）+ TEMP B-TREE 排序，单次实测 122ms，
  -- 停顿窗口里记到过 1084ms 的 slow-sql（还带逐行 EXISTS task_late_replies）。
  -- 补 (session_name, created_at DESC)：EQ + range 直接走索引，且顺序已满足 ORDER BY。
  CREATE INDEX IF NOT EXISTS idx_inbox_session_created
    ON inbox(session_name, created_at DESC);

  CREATE TABLE IF NOT EXISTS completions (
    id               TEXT PRIMARY KEY,
    session_name     TEXT NOT NULL,
    task             TEXT NOT NULL,
    result           TEXT NOT NULL,
    artifacts        TEXT,
    score            REAL,
    duration_minutes REAL,
    network_id       TEXT,
    completed_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ── V2 schema migration (ALTER TABLE, safe to re-run) ──

// sessions: add node_id, session_id, config_path, channels, last_seen_at, model, host telemetry
for (const col of [
  { name: "node_id", def: "TEXT" },
  { name: "session_id", def: "TEXT" },
  { name: "config_path", def: "TEXT" },
  { name: "channels", def: "TEXT" },
  { name: "last_seen_at", def: "TEXT" },
  { name: "model", def: "TEXT" },
  { name: "cpu_load_1min", def: "REAL" },
  { name: "cpu_cores", def: "INTEGER" },
  { name: "mem_total_gb", def: "REAL" },
  { name: "mem_used_gb", def: "REAL" },
  { name: "mem_avail_gb", def: "REAL" },
  { name: "disk_total_gb", def: "REAL" },
  { name: "disk_used_gb", def: "REAL" },
  { name: "disk_avail_gb", def: "REAL" },
  { name: "process_rss_bytes", def: "INTEGER" },
  { name: "process_rss_mb", def: "REAL" },
  { name: "process_cpu_pct", def: "REAL" },
  { name: "process_uptime_seconds", def: "REAL" },
  { name: "process_in_flight_count", def: "INTEGER" },
  { name: "external_schedules", def: "TEXT" },
  { name: "peer_reply_inbox_capable", def: "INTEGER NOT NULL DEFAULT 0" },
  // app#225 follow-up — a session (incl. claude-code sessions with no `nodes` row)
  // that answers the rules-file doorbell. Sticky: set by a bound node token, never
  // cleared by reports that omit it (agent-node status-only reports do).
  { name: "rules_file_capable", def: "INTEGER NOT NULL DEFAULT 0" },
  // Node skills view — the same session answers skills_list / skill_read on the
  // rules-file doorbell (node-skills.ts). Sticky, bound-token only, like above.
  { name: "skills_capable", def: "INTEGER NOT NULL DEFAULT 0" },
  // Project folder view — the same session answers files_list / file_read on the
  // rules-file doorbell (node-files.ts). Sticky, bound-token only, like above.
  { name: "files_capable", def: "INTEGER NOT NULL DEFAULT 0" },
  // Node run-log view — the same session answers logs_tail on the rules-file
  // doorbell (node-logs.ts). Sticky, bound-token only, like above.
  { name: "logs_capable", def: "INTEGER NOT NULL DEFAULT 0" },
  // #2211 — what the node last did with the network's team rules (agent-node .156+
  // reports it on every status). Not sticky: the newest report wins, and a node that
  // later starts reporting `skipped` must be able to clear an older revision.
  { name: "team_rules_revision", def: "INTEGER" },
  { name: "team_rules_status", def: "TEXT" },
  { name: "team_rules_at", def: "TEXT" },
  { name: "team_rules_reason", def: "TEXT" },
]) {
  try { db.exec(`ALTER TABLE sessions ADD COLUMN ${col.name} ${col.def}`); } catch {}
}

db.exec(`
  CREATE TABLE IF NOT EXISTS agent_telemetry (
    id                      TEXT PRIMARY KEY,
    network_id              TEXT NOT NULL DEFAULT 'default',
    resume_id               TEXT,
    alias                   TEXT,
    hostname                TEXT,
    ip                      TEXT,
    cpu_load_1min           REAL,
    cpu_cores               INTEGER,
    mem_total_gb            REAL,
    mem_used_gb             REAL,
    mem_avail_gb            REAL,
    disk_total_gb           REAL,
    disk_used_gb            REAL,
    disk_avail_gb           REAL,
    process_rss_bytes       INTEGER,
    process_rss_mb          REAL,
    process_cpu_pct         REAL,
    process_uptime_seconds  REAL,
    process_in_flight_count INTEGER,
    created_at              TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_agent_telemetry_alias_time
    ON agent_telemetry(network_id, alias, created_at);

  -- #2614 —— retention 每小时跑一次 DELETE FROM agent_telemetry WHERE created_at < ?。
  -- 上面三个复合索引都以 network_id 打头，**这个查询用不上**（没有 network_id 等值条件），
  -- 于是每次扫全表 62 万行 → 生产实测每小时出现 **8–11 秒的事件循环阻塞**
  -- （[commhub retention] swept in 8331ms / 9863ms / 10588ms，同时日志静默 11 秒）。
  -- 单独给 created_at 建索引，让这个扫描变成范围 seek。
  CREATE INDEX IF NOT EXISTS idx_agent_telemetry_created ON agent_telemetry(created_at);
`);

// Round-2/4 review ② — server-health index split.
//
// The /api/server-health/:host query (index.ts) filters
//   WHERE (hostname = ?1 OR ip = ?2) AND created_at >= ?3
// The old combined index (network_id, hostname, ip, created_at) only
// covers an equality on hostname AND ip (not OR), so SQLite couldn't
// use it for the disjunction and fell back to a full scan of
// agent_telemetry on every server-health page load. At a 30s heartbeat
// × N agents, the table grows fast and the scan dominates.
//
// Split into two narrow indexes so SQLite's OR optimizer can run an
// index UNION on (hostname-path ∪ ip-path), each path covered by an
// index that also lets the created_at range be range-scanned.
//
// **Honest trade-off** (corrected after reviewer flag): secondary
// index count goes from 2 (host_time + alias_time) to 3 (hostname_time
// + ip_time + alias_time). Every agent_telemetry insert now maintains
// ONE MORE B-tree, so per-insert write-amp is +50%. The trade-off is
// deliberate: write-amp is bounded by the heartbeat cadence (30s ×
// N agents) and is small in absolute terms, while the read-path win
// is going from O(n) full-scan-per-dashboard-poll to O(log n) two-
// branch index union. For the public-facing hub's expected load
// shape (many readers, few writers), that's a clear net gain.
try { db.exec("DROP INDEX IF EXISTS idx_agent_telemetry_host_time"); } catch {}
try {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_telemetry_hostname_time
           ON agent_telemetry(network_id, hostname, created_at)`);
} catch {}
try {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_telemetry_ip_time
           ON agent_telemetry(network_id, ip, created_at)`);
} catch {}

// inbox: add in_reply_to, requires_response, expires_at, scope, node identity
for (const col of [
  { name: "in_reply_to", def: "TEXT" },
  { name: "requires_response", def: "TEXT DEFAULT 'reply'" },
  { name: "expires_at", def: "TEXT" },
  { name: "scope", def: "TEXT DEFAULT 'single'" },
  { name: "meta_json", def: "TEXT" },
  { name: "node_id", def: "TEXT" },
  // #520 — explicit logical task identity.  Initial deliveries historically
  // used inbox.id == tasks.task_id, while retry/reassign generate a fresh
  // inbox row id.  Keep transport-row identity and logical-task identity
  // separate so runtime evidence/replies survive those redeliveries.
  { name: "task_id", def: "TEXT" },
]) {
  try { db.exec(`ALTER TABLE inbox ADD COLUMN ${col.name} ${col.def}`); } catch {}
}

// indexes for new columns
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_type ON inbox(type)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_from ON inbox(from_session)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_reply ON inbox(in_reply_to)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_node ON inbox(node_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_node ON sessions(node_id)"); } catch {}

// tasks table (V2)
db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    task_id           TEXT PRIMARY KEY,
    from_node_id      TEXT,
    from_name         TEXT NOT NULL DEFAULT 'hub',
    to_node_id        TEXT,
    to_name           TEXT NOT NULL,
    priority          TEXT NOT NULL DEFAULT 'normal',
    status            TEXT NOT NULL DEFAULT 'created',
    content           TEXT NOT NULL,
    result            TEXT,
    in_reply_to       TEXT,
    requires_response TEXT DEFAULT 'reply',
    scope             TEXT DEFAULT 'single',
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    delivered_at      TEXT,
    started_at        TEXT,
    runtime_submitted_at TEXT,
    consumed_at       TEXT,
    last_activity_at  TEXT,
    thread_id         TEXT,
    turn_id           TEXT,
    completed_at      TEXT,
    expires_at        TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_tasks_to ON tasks(to_name);
  CREATE INDEX IF NOT EXISTS idx_tasks_from ON tasks(from_name);
  CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
  CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at);
  -- #248 — composite index for the dashboard chat-panel history query
  -- (/api/tasks?to_name=X&limit=30 ORDER BY created_at DESC). Without it
  -- SQLite walks every row for the alias via idx_tasks_to and sorts in
  -- memory; on an active node with thousands of tasks that's O(N log N)
  -- per panel open. The composite ordered DESC lets the planner stop
  -- after LIMIT rows — O(log N + LIMIT). Idempotent migration; safe to
  -- ship — existing single-column idx_tasks_to is kept (other paths
  -- use it and we don't need the risk of dropping it).
  CREATE INDEX IF NOT EXISTS idx_tasks_to_created ON tasks(to_name, created_at DESC);
`);

// nodes table (V2 Sprint 2) — persistent node identity, separate from runtime sessions
db.exec(`
  CREATE TABLE IF NOT EXISTS nodes (
    node_id       TEXT PRIMARY KEY,
    node_name     TEXT NOT NULL,
    alias         TEXT,
    runtime       TEXT,
    model         TEXT,
    config_path   TEXT,
    channels      TEXT,
    server        TEXT,
    hostname      TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(node_name);
  CREATE INDEX IF NOT EXISTS idx_nodes_alias ON nodes(alias);
`);

// task_events table (V2 Sprint 2) — audit log for task state changes
db.exec(`
  CREATE TABLE IF NOT EXISTS task_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id       TEXT NOT NULL,
    from_status   TEXT,
    to_status     TEXT NOT NULL,
    event_type    TEXT,
    event_key     TEXT,
    actor         TEXT NOT NULL DEFAULT 'system',
    detail        TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_task_events_task_time ON task_events(task_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_task_events_created ON task_events(created_at);
`);

// ── V3: users table ──
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    user_id       TEXT PRIMARY KEY,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    email         TEXT,
    display_name  TEXT,
    role          TEXT DEFAULT 'user',
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
`);

// 账号头像上传（二进制 PNG，Hub 自己发 URL）。与 users.avatar_url 并存：
// avatar_url 仍可指向内建池/外链；这张表只存「上传到 Hub 本人的那张」。
// 单行/人：新版本覆盖旧版本，旧 URL 立刻 404（version 变了），不做历史留存。
db.exec(`
  CREATE TABLE IF NOT EXISTS user_avatar_uploads (
    user_id    TEXT PRIMARY KEY,
    version    TEXT NOT NULL,
    png        BLOB NOT NULL,
    bytes      INTEGER NOT NULL,
    width      INTEGER NOT NULL,
    height     INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Human profile avatar. Additive for existing databases; old binaries ignore it.
try {
  db.exec("ALTER TABLE users ADD COLUMN avatar_url TEXT");
} catch (e: any) {
  // Both supported adapters report a duplicate column on the next startup.
  // Do not send SQLite PRAGMA to PostgreSQL or swallow other migration errors.
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// #261 P0-2 (2026-06-28): must_change_password flag. Added via ALTER
// (not in the CREATE block above) so it's a no-op on fresh DBs that
// already get the column via the CREATE path's full definition AND a
// pure additive migration on existing prod DBs — column defaults 0
// for every existing row, so old `admin/anethub` deployments are NOT
// locked or nudged on upgrade (back-compat per 通信龙 spec). Wrapped
// in try/catch because SQLite throws "duplicate column" if the column
// already exists on subsequent restarts (no IF NOT EXISTS syntax for
// ALTER ADD COLUMN until SQLite 3.35+, can't assume that everywhere).
try {
  db.exec(`ALTER TABLE users ADD COLUMN must_change_password INTEGER DEFAULT 0`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// RFC-024 (2026-06-28): node config-apply foundation.
//
// `nodes` table gains two columns:
//   - `config_revision`: monotonically-incrementing per-node revision
//     that gates write conflicts (dashboard sends base_revision, hub
//     rejects 409 if it doesn't match current). Promoted by hub when
//     the node ACKs `applied` from a successful apply.
//   - `config_snapshot`: masked JSON of the node's current effective
//     config, posted by the node via report_status. Dashboard reads
//     this for the GET snapshot path (never touches per-node files).
//
// Both ALTERs wrapped in try/catch for the same reason as
// must_change_password above (no IF NOT EXISTS on SQLite < 3.35).
try {
  db.exec(`ALTER TABLE nodes ADD COLUMN config_revision INTEGER DEFAULT 0`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
try {
  db.exec(`ALTER TABLE nodes ADD COLUMN config_snapshot TEXT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// RFC-036 / B4 — immutable per-node owner. New nodes receive this value in
// the same transaction that mints their node token. Heartbeats may verify the
// binding but must never first-claim or replace it. Legacy NULL rows remain
// read-only for external-schedule writes.
try {
  db.exec(`ALTER TABLE nodes ADD COLUMN owner_user_id TEXT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// RFC-026 §9 / #338 PR2 — daemon self-declare fields promoted from
// config_snapshot to first-class indexable columns. The hub
// `list_host_supervisors` MCP tool reads these directly without parsing
// the snapshot JSON on every list call.
//
// Both fields are JSON arrays of strings:
//   runtimes_supported    e.g. ["claude-agent-sdk","codex-sdk","grok-build-acp"]
//   allowed_secret_keys   e.g. ["ANTHROPIC_API_KEY","OPENAI_API_KEY"]
//
// Stored as TEXT (JSON-encoded) — SQLite has no native array type and
// the wrapper code is small. Both nullable for pre-PR2 daemons; the
// list endpoint falls back to [] when null.
try {
  db.exec(`ALTER TABLE nodes ADD COLUMN runtimes_supported TEXT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
try {
  db.exec(`ALTER TABLE nodes ADD COLUMN allowed_secret_keys TEXT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// RFC-027 §2.3 — state machine for stop/delete (D5). 'active' default
// matches pre-RFC behavior for every existing row. Transitions:
//   active → stopping → stopped → (back to active via restart_node)
//   active → deleting → (row gone)
//   stopped → deleting → (row gone)
// Used as the inbox-enqueue gate per §2.3 race-free invariant:
// pushEvent / INSERT INTO inbox must refuse a non-active target so the
// SIGTERM-in-flight window never gets a new task.
try {
  db.exec(`ALTER TABLE nodes ADD COLUMN lifecycle_state TEXT DEFAULT 'active'`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// #462 — user-set custom avatar (nullable http/https image URL). Pure
// display attribute: deliberately NOT part of the RFC-024 config-apply
// pipeline (nothing for agent-node to consume, no revision/ack). Written
// only via PUT /api/nodes/:ref/avatar which validates the URL shape.
try {
  db.exec(`ALTER TABLE nodes ADD COLUMN avatar_url TEXT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// Node DISPLAY attributes (Vincent 目标第 3 条 — dashboard/app 多维度编辑).
// Same posture as avatar_url above: hub-side presentation only, NOT part of
// the RFC-024 config-apply pipeline (agent-node consumes none of them, so a
// doorbell/ack round-trip would be meaningless and could wedge the config
// revision). Written only via PUT /api/nodes/:ref/attrs.
//
//   display_name   — human label shown in the UI. Distinct from `alias`,
//                    which is the ROUTING key (messages address the alias)
//                    and from `node_name`, which is an addressing key
//                    (`WHERE node_id OR node_name OR alias`). Renaming
//                    either of those must go through the rename 2PC
//                    (/api/node-rename/*), never through an attrs write.
//   team, tags     — organisation metadata; tags stored as JSON array text.
//   attrs_revision — optimistic-lock counter for these display fields ONLY.
//                    Deliberately separate from config_revision so that
//                    editing a tag never bumps the node's *config* revision
//                    (which would perturb the config ack protocol).
//
// All nullable / defaulted so the ~100 rows already in flight keep reading.
for (const ddl of [
  `ALTER TABLE nodes ADD COLUMN display_name TEXT`,
  `ALTER TABLE nodes ADD COLUMN team TEXT`,
  `ALTER TABLE nodes ADD COLUMN tags TEXT`,
  `ALTER TABLE nodes ADD COLUMN attrs_revision INTEGER NOT NULL DEFAULT 0`,
  // admin 2026-11-15:节点「职责介绍」—— 给其他节点 / 人看的「我负责什么、能干什么」(AGENTS.md 是给自己看的)。
  // 和 display_name / team 一样走 PUT /api/nodes/:id/attrs,受 attrs_revision 乐观锁保护。
  `ALTER TABLE nodes ADD COLUMN description TEXT`,
  // #5975: 节点代理创建的子节点谱系与授权人记录（NULL = 人类/人工创建，非 NULL = 节点创建）。
  // owner_user_id 对节点创建的子节点初始为 NULL；创建者节点被删除时自动归属网络 owner/admin 防孤儿。
  `ALTER TABLE nodes ADD COLUMN created_by_node_id TEXT`,
  `ALTER TABLE nodes ADD COLUMN created_by_node_alias TEXT`,
  `ALTER TABLE nodes ADD COLUMN created_by_grant_by TEXT`,
]) {
  try {
    db.exec(ddl);
  } catch (e: any) {
    if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
  }
}

// #60 — Account status governance + Hub-global auth settings (placed after db.ts:520 doc claim anchor).
try {
  db.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','pending','disabled'))");
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
db.exec("CREATE TABLE IF NOT EXISTS hub_auth_settings (id INTEGER PRIMARY KEY CHECK (id = 1), config TEXT NOT NULL)");
db.run("INSERT INTO hub_auth_settings (id, config) VALUES (1, ?1) ON CONFLICT (id) DO NOTHING", [JSON.stringify({
  registration_mode: "open",
  github: { enabled: false, id: "", callback_url: "" },
  feishu: { enabled: false, id: "", callback_url: "", domain: "feishu" },
})]);

// RFC-027 §2 — stop/delete request envelope. Mirrors
// node_create_requests structure so the daemon-side pull/ack pattern
// is symmetric with create_node. action='stop'|'delete' picks which
// branch (delete adds backup_path + revokes ntok on ack).
db.exec(`
  CREATE TABLE IF NOT EXISTS node_stop_requests (
    request_id TEXT PRIMARY KEY,
    network_id TEXT NOT NULL,
    daemon_node_id TEXT NOT NULL,
    child_node_id TEXT NOT NULL,
    child_alias TEXT NOT NULL,
    child_token_id TEXT,
    action TEXT NOT NULL CHECK (action IN ('stop', 'delete')),
    delete_config INTEGER NOT NULL DEFAULT 1,
    grace_seconds INTEGER NOT NULL DEFAULT 10,
    force INTEGER NOT NULL DEFAULT 0,
    in_flight_at_dispatch INTEGER NOT NULL DEFAULT 0,
    created_by_token TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    backup_path TEXT,
    exit_signal TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    acked_at INTEGER
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_stop_req_daemon ON node_stop_requests(daemon_node_id, status)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_stop_req_child ON node_stop_requests(child_node_id)`);
// #1448 finding-5 — 存 delete 目标 child 的 token_id,让 ack 精确按 token_id 撤 ntok
// (而非按 name='node:<alias>' 广撤 → 同 alias 在 delete 窗口内重建会误杀新 token)。
// 幂等迁移:已有库补列,旧行 child_token_id 为 NULL、ack 时 fallback 回按 name 撤。
try { db.exec(`ALTER TABLE node_stop_requests ADD COLUMN child_token_id TEXT`); } catch { /* 已存在 */ }

// Daemon-mediated start request. Kept separate from node_stop_requests:
// the deployed stop table has a CHECK(action IN ('stop','delete')) and
// rebuilding that table in-place would be a risky migration for an additive
// lifecycle operation.
db.exec(`
  CREATE TABLE IF NOT EXISTS node_start_requests (
    request_id TEXT PRIMARY KEY,
    network_id TEXT NOT NULL,
    daemon_node_id TEXT NOT NULL,
    child_node_id TEXT NOT NULL,
    child_alias TEXT NOT NULL,
    created_by_token TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    child_pid INTEGER,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    acked_at INTEGER
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_start_req_daemon ON node_start_requests(daemon_node_id, status)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_start_req_child ON node_start_requests(child_node_id)`);
// Additive: old rows remain ordinary starts (NULL). Keep the request and the
// observed side effect separate from launcher status, including startup failure.
for (const column of ["fork_recovery_json", "fork_result_json"]) {
  try { db.exec(`ALTER TABLE node_start_requests ADD COLUMN ${column} TEXT`); }
  catch (e: any) { if (!/duplicate column|already exists/i.test(e?.message || "")) throw e; }
}
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uniq_start_req_child_inflight
             ON node_start_requests(child_node_id)
          WHERE status IN ('pending', 'delivered')`);
} catch (e: any) {
  if (!/unique constraint/i.test(e?.message || "")) throw e;
}

// `node_config_updates` — pending + history. One row per dashboard write.
// #906: redacted daemon-owned inventory requests, never credential material.
db.exec(`CREATE TABLE IF NOT EXISTS daemon_provider_snapshots (
  request_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, daemon_node_id TEXT NOT NULL,
  requested_by TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, observed_at INTEGER,
  snapshot_json TEXT, error TEXT
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_daemon_provider_pending
  ON daemon_provider_snapshots(network_id, daemon_node_id, status)`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uniq_daemon_provider_inflight
  ON daemon_provider_snapshots(network_id, daemon_node_id) WHERE status='pending'`);
// One encrypted mutation payload per request; public receipt remains secret-free.
db.exec(`CREATE TABLE IF NOT EXISTS daemon_provider_writes (
  request_id TEXT PRIMARY KEY, expected_revision INTEGER NOT NULL,
  ciphertext BLOB NOT NULL, iv BLOB NOT NULL, tag BLOB NOT NULL
)`);
// Application intent is credential-free; secrets stay in the daemon's store.
db.exec(`CREATE TABLE IF NOT EXISTS daemon_provider_applications (
  request_id TEXT PRIMARY KEY, expected_revision INTEGER NOT NULL,
  selection_json TEXT NOT NULL
)`);

// Login commands contain only intent. OAuth tokens never enter Hub storage.
db.exec(`CREATE TABLE IF NOT EXISTS daemon_provider_logins (
  request_id TEXT PRIMARY KEY, intent_json TEXT NOT NULL
)`);

// #6074 (#6072 PR2) — Short-lived OpenCode V2 Provider encrypted RPC relay.
// Credential payloads are AES-GCM encrypted in ciphertext/iv/tag and physically
// wiped (set NULL) upon one-shot node pull, terminal ack, or TTL expiry (90s).
db.exec(`CREATE TABLE IF NOT EXISTS opencode_v2_provider_requests (
  request_id         TEXT PRIMARY KEY,
  network_id         TEXT NOT NULL,
  target_node_id     TEXT NOT NULL,
  executor_node_id   TEXT NOT NULL,
  requested_by       TEXT NOT NULL,
  created_by_token   TEXT NOT NULL,
  op                 TEXT NOT NULL,
  status             TEXT NOT NULL,
  ciphertext         BLOB,
  iv                 BLOB,
  tag                BLOB,
  plain_payload_json TEXT,
  result_json        TEXT,
  error_code         TEXT,
  error_message      TEXT,
  error_http_status  INTEGER,
  created_at         INTEGER NOT NULL,
  pulled_at          INTEGER,
  completed_at       INTEGER,
  expires_at         INTEGER NOT NULL
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_ocv2_prov_req_net_node
  ON opencode_v2_provider_requests(network_id, target_node_id, status)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_ocv2_prov_req_expires
  ON opencode_v2_provider_requests(status, expires_at)`);

// At most one row per node may be in a non-terminal state at a time
// (single-flight enforced at the tool layer; this table just stores).
//
// network_id is denormalized from nodes(network_id) at insert time so
// queries don't need to JOIN through nodes every time + so a node
// deletion doesn't orphan the history (audit retention).
db.exec(`
  CREATE TABLE IF NOT EXISTS node_config_updates (
    update_id        TEXT PRIMARY KEY,
    node_id          TEXT NOT NULL,
    network_id       TEXT NOT NULL,
    patch_json       TEXT NOT NULL,
    apply_mode       TEXT NOT NULL,
    base_revision    INTEGER NOT NULL,
    status           TEXT NOT NULL,
    error            TEXT,
    created_at       INTEGER NOT NULL,
    created_by_token TEXT NOT NULL,
    acked_at         INTEGER,
    new_revision     INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_ncu_node_status ON node_config_updates(node_id, status);
  CREATE INDEX IF NOT EXISTS idx_ncu_network ON node_config_updates(network_id);
`);

// F-C (CHANGE_REQ): partial unique index on non-terminal rows. The
// single-flight check in tools.ts is an app-level check-then-INSERT —
// safe under single-process Bun, but two hub workers could race and
// double-insert. This index makes that race impossible at the DB
// layer regardless of process count. Wrapped in try/catch because
// SQLite < 3.8.0 doesn't support partial indexes (rare on modern
// systems; if missing, app-level check is the fallback).
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uniq_ncu_node_inflight ON node_config_updates(node_id) WHERE status IN ('pending', 'restarting')`);
} catch (e: any) {
  // Older SQLite — fall back to app-level single-flight only.
  console.warn(`[commhub] partial unique index uniq_ncu_node_inflight skipped: ${e?.message || e}`);
}

// ── app#225: 节点规则文件（AGENTS.md / CLAUDE.md）远程读写请求 ──
//
// 形状照抄 node_config_updates（上面）：客户端落一行 + 门铃，节点拉走做完回报，
// 客户端轮询结果。network_id 同样在插入时从 nodes 反规范化。
//
// 🔴 这张表**故意没有路径列**：文件名由节点按自己的 RUNTIME 决定
// （claude → CLAUDE.md，其余 → AGENTS.md），目录固定是节点进程的 cwd。
// hub 侧只存 op + 内容，客户端连文件名都指定不了（#225 验收第 5 条）。
// file_name 是节点**回报**的实际文件名，只用于显示。
db.exec(`
  CREATE TABLE IF NOT EXISTS node_rules_requests (
    request_id       TEXT PRIMARY KEY,
    node_id          TEXT NOT NULL,
    network_id       TEXT NOT NULL,
    op               TEXT NOT NULL,
    content          TEXT,
    status           TEXT NOT NULL,
    file_name        TEXT,
    file_exists      INTEGER,
    result_content   TEXT,
    error            TEXT,
    created_at       INTEGER NOT NULL,
    created_by_token TEXT NOT NULL,
    pulled_at        INTEGER,
    acked_at         INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_nrr_node_status ON node_rules_requests(node_id, status);
  CREATE INDEX IF NOT EXISTS idx_nrr_network ON node_rules_requests(network_id);
`);
// Content retention (node-request-retention.ts): file bytes in content /
// result_content are purged after the first terminal read (+grace) or a TTL;
// these two columns record when, so the row itself survives as audit metadata.
for (const col of ["first_read_at INTEGER", "content_purged_at INTEGER", "timeout_reason TEXT"]) {
  try { db.exec(`ALTER TABLE node_rules_requests ADD COLUMN ${col}`); } catch {}
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_nrr_created ON node_rules_requests(created_at);
  CREATE INDEX IF NOT EXISTS idx_nrr_first_read ON node_rules_requests(first_read_at);
`);

// ── V3: networks table ──
db.exec(`
  CREATE TABLE IF NOT EXISTS networks (
    network_id    TEXT PRIMARY KEY,
    network_name  TEXT NOT NULL,
    owner_id      TEXT NOT NULL,
    description   TEXT,
    settings      TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(owner_id, network_name)
  );

  CREATE INDEX IF NOT EXISTS idx_networks_owner ON networks(owner_id);
`);

// ── V3: api_tokens table ──
db.exec(`
  CREATE TABLE IF NOT EXISTS api_tokens (
    token_id      TEXT PRIMARY KEY,
    token_hash    TEXT NOT NULL,
    user_id       TEXT NOT NULL,
    network_id    TEXT,
    name          TEXT NOT NULL DEFAULT 'default',
    scope         TEXT DEFAULT 'full',
    expires_at    TEXT,
    last_used_at  TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_tokens_hash ON api_tokens(token_hash);
  CREATE INDEX IF NOT EXISTS idx_tokens_user ON api_tokens(user_id);
`);

// RFC-026 v4 §4.4.8 C4 — api_tokens metadata so sweeper can revoke
// orphan child-ntoks without ever touching plaintext tokens. ALTER in
// try/catch (idempotent for already-migrated DBs).
//   request_id  — links a child token to the create_node request that
//                 minted it; sweeper joins on this
//   revoked_at  — explicit revoke; resolveToken treats non-NULL as
//                 invalid even before expiry
for (const ddl of [
  "ALTER TABLE api_tokens ADD COLUMN request_id TEXT",
  "ALTER TABLE api_tokens ADD COLUMN revoked_at TEXT",
  "ALTER TABLE api_tokens ADD COLUMN role TEXT",
  "ALTER TABLE api_tokens ADD COLUMN bound_node_id TEXT",
  // Existing tokens retain epoch 0. Every production issuer writes 1 (general)
  // or 2 (ownership-checked node token); 0 is a rollout boundary, not a clock.
  "ALTER TABLE api_tokens ADD COLUMN node_identity_epoch INTEGER NOT NULL DEFAULT 0",
  // 登录会话的设备标识(GET /api/auth/sessions 显示用):客户端自报的 client_label + 登录请求的 User-Agent。
  "ALTER TABLE api_tokens ADD COLUMN client_label TEXT",
  "ALTER TABLE api_tokens ADD COLUMN user_agent TEXT",
  // #711 不绑网络的用户令牌分两类:'login' = 浏览器 / app 的登录会话;'cli' = anet 命令行登录、
  // POST /api/auth/tokens 建的具名脚本令牌。只用于展示和 keep_cli_tokens 那条显式保留路径;节点 / 网络令牌(network_id 非空)不填。
  "ALTER TABLE api_tokens ADD COLUMN kind TEXT",
  // #5975: 节点代理创建的子节点令牌锚点（配合 role='node_child' 彻底切断子节点借用人类 admin/owner 角色提权）。
  "ALTER TABLE api_tokens ADD COLUMN delegated_from_node_id TEXT",
]) {
  try { db.exec(ddl); }
  catch (e: any) {
    if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
  }
}
// #711 回填 kind:只碰 kind 还是 NULL 的非网络令牌(幂等;回滚到旧 Hub 期间新签的行,下次启动照样补上)。
// 能明确认出是 anet 命令行的才算 'cli':scope='full'(POST /api/auth/tokens 建的具名令牌),
// 或 client_label 去掉首尾空格后以「anet 」开头(anet 自报的「anet <版本> · <主机> · <子命令>」)。其余一律 'login'。
// 用 SUBSTR + = 而不是 LIKE:SQLite 的 LIKE 不分大小写、PG 分,两边结果会不一样;= 两边都区分大小写,
// 与运行时 isAnetClientLabel(auth.ts)同一条规则。
db.run(
  `UPDATE api_tokens SET kind = CASE
     WHEN scope = 'full' OR SUBSTR(TRIM(client_label), 1, 5) = 'anet ' THEN 'cli'
     ELSE 'login' END
   WHERE network_id IS NULL AND kind IS NULL`,
);
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tokens_request ON api_tokens(request_id)`); }
catch (e: any) { /* index may already exist */ void e; }
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tokens_bound_node ON api_tokens(bound_node_id)`); }
catch (e: any) { void e; }

// RFC-026 v4 §2.5 + §4.4 — node_create_requests. Metadata only;
// env_blob NEVER lives in this table (F1 mint-stream-evict — secret
// blob is in-memory Map keyed by request_id, drained on daemon get,
// TTL 60s GC).
//
// env_keys is a JSON array of secret KEY NAMES only (for audit). The
// actual values flow through pendingEnvBlobs Map and never touch
// disk.
db.exec(`
  CREATE TABLE IF NOT EXISTS node_create_requests (
    request_id        TEXT PRIMARY KEY,
    daemon_node_id    TEXT NOT NULL,
    child_name        TEXT NOT NULL,
    network_id        TEXT NOT NULL,
    runtime           TEXT NOT NULL,
    model             TEXT,
    flags_json        TEXT NOT NULL,
    env_keys          TEXT NOT NULL,
    status            TEXT NOT NULL,
    error             TEXT,
    child_token_id    TEXT,
    created_at        INTEGER NOT NULL,
    created_by_token  TEXT NOT NULL,
    delivered_at      INTEGER,
    acked_at          INTEGER,
    child_node_id     TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_ncr_daemon_status ON node_create_requests(daemon_node_id, status);
  CREATE INDEX IF NOT EXISTS idx_ncr_network ON node_create_requests(network_id);
  CREATE INDEX IF NOT EXISTS idx_ncr_child_name ON node_create_requests(child_name);
`);
function migrateNodeCreateRequestsModelNullable() {
  if (db.dialect === "postgres") {
    try { db.exec("ALTER TABLE node_create_requests ALTER COLUMN model DROP NOT NULL"); } catch {}
    return;
  }

  let needsRebuild = false;
  try {
    const createSql = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'node_create_requests'");
    needsRebuild = !!createSql?.sql && /\bmodel\s+TEXT\s+NOT\s+NULL\b/i.test(createSql.sql);
  } catch {}
  if (!needsRebuild) return;

  db.transaction(() => {
    db.exec("DROP TABLE IF EXISTS node_create_requests_migrated");
    db.exec(`
      CREATE TABLE node_create_requests_migrated (
        request_id        TEXT PRIMARY KEY,
        daemon_node_id    TEXT NOT NULL,
        child_name        TEXT NOT NULL,
        network_id        TEXT NOT NULL,
        runtime           TEXT NOT NULL,
        model             TEXT,
        flags_json        TEXT NOT NULL,
        env_keys          TEXT NOT NULL,
        status            TEXT NOT NULL,
        error             TEXT,
        child_token_id    TEXT,
        created_at        INTEGER NOT NULL,
        created_by_token  TEXT NOT NULL,
        delivered_at      INTEGER,
        acked_at          INTEGER,
        child_node_id     TEXT
      )
    `);
    db.exec(`
      INSERT INTO node_create_requests_migrated (
        request_id, daemon_node_id, child_name, network_id, runtime, model,
        flags_json, env_keys, status, error, child_token_id, created_at,
        created_by_token, delivered_at, acked_at, child_node_id
      )
      SELECT
        request_id, daemon_node_id, child_name, network_id, runtime, model,
        flags_json, env_keys, status, error, child_token_id, created_at,
        created_by_token, delivered_at, acked_at, child_node_id
      FROM node_create_requests
    `);
    db.exec("DROP TABLE node_create_requests");
    db.exec("ALTER TABLE node_create_requests_migrated RENAME TO node_create_requests");
  });
}
migrateNodeCreateRequestsModelNullable();

// app「新建节点」工作目录 —— 请求带的 node_spec.workdir(可空;空 = 落 daemon cwd 的老行为)。
// 🔴 必须排在上面那个重建表迁移**之后**:它按显式列清单拷贝,排在前面的话,老库(model NOT NULL)
//    第一次启动时这一列会被重建吞掉。
try {
  db.exec(`ALTER TABLE node_create_requests ADD COLUMN workdir TEXT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// Registration also stamps acked_at, so it cannot prove daemon launch checks.
// Keep old rows NULL; run after the legacy model-nullability table rebuild.
try {
  db.exec(`ALTER TABLE node_create_requests ADD COLUMN launch_verified_at BIGINT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// 2026-11-14 —— 新建节点时选部门(admin:「创建人可能兼多个部门」→ 不猜,让创建人选)。
// NULL = 不指定(老行为)。节点首次注册时写进 nodes.department_id(applyRequestedDepartment)。
try {
  db.exec(`ALTER TABLE node_create_requests ADD COLUMN department_id TEXT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// Hub #938 — clone_node reuses this table (same token mint, sweeper, and
// register finalize) but must not be replayed as a blank create_node.
// NULL/empty = ordinary create. Non-empty JSON = clone directives.
try {
  db.exec(`ALTER TABLE node_create_requests ADD COLUMN clone_json TEXT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}

// #4150/#590 internal source admission. Add after legacy table rebuilds;
// NULL leaves ordinary creation unchanged. PostgreSQL cannot enable admission.
try {
  db.exec(`ALTER TABLE node_create_requests ADD COLUMN source_ref TEXT`);
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
// #5975: 节点代理创建请求元数据（限流索引 + 首次注册落谱系与权限上限）。
for (const ddl of [
  `ALTER TABLE node_create_requests ADD COLUMN created_by_node_id TEXT`,
  `ALTER TABLE node_create_requests ADD COLUMN created_by_node_alias TEXT`,
  `ALTER TABLE node_create_requests ADD COLUMN created_by_grant_by TEXT`,
  `ALTER TABLE node_create_requests ADD COLUMN child_permission_mode TEXT`,
]) {
  try {
    db.exec(ddl);
  } catch (e: any) {
    if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
  }
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_ncr_creator_node_created ON node_create_requests(created_by_node_id, created_at)`);
if (db.dialect === "sqlite" && db.atomicTransactions === true && db.transactionalFeaturesRefusal === null) {
  db.exec(sessionSourceCreateGuards);
}

// #1493 — 把 user_inbox.network_id 升到 **schema 级 NOT NULL**(belt-and-suspenders,
// 叠在 send_desktop_message 的代码级三闸之上:canWrite / `!effectiveNetId` return /
// getUserNetworkRole,tools.ts)。「不产生 network_id=NULL 孤儿」现是代码级保证 + #1492
// 三道测试;schema 级约束让**任何**未来绕过那三闸写 NULL 的回归在 INSERT 处直接被
// 数据库拒(而非产出 scoped-unreadable 的静默孤儿)。
//
// SQLite 不能 `ALTER COLUMN ADD NOT NULL` → 建新表→copy→drop→rename(与本文件既有
// recreate-table 迁移同范式);新库的 CREATE 已直接 NOT NULL,迁移检测到就跳过(幂等)。
function migrateUserInboxNetworkIdNotNull() {
  if (db.dialect === "postgres") {
    try { db.exec("ALTER TABLE user_inbox ALTER COLUMN network_id SET NOT NULL"); } catch {}
    return;
  }
  let createSql: string | undefined;
  try {
    createSql = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_inbox'")?.sql;
  } catch { return; }
  if (!createSql) return;                                       // 表不存在:上面的 CREATE 已建成 NOT NULL 新表
  if (/network_id\s+TEXT\s+NOT\s+NULL/i.test(createSql)) return; // 已是 NOT NULL → 幂等跳过

  // 🔴 迁移前守卫:存量若有 network_id IS NULL 行(按代码级三闸理应 0)→ **大声 warn +
  // 跳过迁移**(列暂保持可空),hub 照常启动。fail-safe,不 throw(SDK马 review #1516):
  //   · 这条 NOT NULL 是 belt-and-suspenders,代码级三闸(#1492 三测钉着)已挡新 NULL;
  //     为一条冗余保险带让**整个舰队的 hub** boot 期停摆,代价与收益不成比例;
  //   · 生产这个 COUNT 没人量过,而 #1493 第一条原则就是"没量过的数不要动手"——只要生产
  //     有一行历史 NULL,throw 就把升级变成停机;
  //   · fail-closed 的真正目的(不盲目清空、不 COALESCE 猜网络)用 warn+skip 一样达到。
  // ⚠ 校正:本文件既有迁移(migrateNodeCreateRequestsModelNullable 内部 catch{}+return;
  //   migrateSessionsNetworkAliasUnique 全函数 throw 0 次)都**不**在 boot 期打死 hub——
  //   "顶层无 try/catch"是真前提,但"所以 throw 符合惯例"是没验的推论(SDK马 量出),撤回。
  // 孤儿行仍有明确运维信号,三闸仍生效;等人工量过、清干净,下次启动幂等判据自动完成迁移。
  const nullCount = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_inbox WHERE network_id IS NULL")?.n ?? 0;
  if (nullCount > 0) {
    console.error(
      `[migrate #1493] user_inbox 有 ${nullCount} 行 network_id IS NULL —— 与 send_desktop_message ` +
      `的代码级三闸矛盾,可能存在更早的写路径漏洞;已**跳过** NOT NULL 迁移(列暂保持可空),` +
      `hub 正常启动。请人工排查这些孤儿行来源、清理后下次启动会自动完成迁移(不要盲目清空)。`,
    );
    return;
  }

  db.transaction(() => {
    db.exec("DROP TABLE IF EXISTS user_inbox_migrated");
    db.exec(`
      CREATE TABLE user_inbox_migrated (
        message_id    TEXT PRIMARY KEY,
        network_id    TEXT NOT NULL,
        user_id       TEXT NOT NULL,
        from_session  TEXT,
        kind          TEXT NOT NULL DEFAULT 'info',
        title         TEXT,
        content       TEXT NOT NULL,
        severity      TEXT NOT NULL DEFAULT 'info',
        meta_json     TEXT,
        acked         INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL DEFAULT (datetime('now')),
        acked_at      TEXT
      )
    `);
    db.exec(`
      INSERT INTO user_inbox_migrated
        (message_id, network_id, user_id, from_session, kind, title, content, severity, meta_json, acked, created_at, acked_at)
      SELECT
        message_id, network_id, user_id, from_session, kind, title, content, severity, meta_json, acked, created_at, acked_at
      FROM user_inbox
    `);
    db.exec("DROP TABLE user_inbox");
    db.exec("ALTER TABLE user_inbox_migrated RENAME TO user_inbox");
  });
}
migrateUserInboxNetworkIdNotNull();
// 迁移会 drop 掉旧表上的 idx_user_inbox_user_acked / idx_user_inbox_user_created → 重建(IF NOT EXISTS;未迁移时 no-op)。
db.exec(`CREATE INDEX IF NOT EXISTS idx_user_inbox_user_acked ON user_inbox(user_id, acked, created_at);`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_user_inbox_user_created ON user_inbox(user_id, created_at DESC);`);
// #6423 —— `GET /api/messages?scope=user` 在单网络/多网络场景下，原有索引缺少 network_id 或 acked=0 覆盖：
//   - 列表按 (user_id, network_id, created_at DESC) 避免多网络空网 miss 全扫该用户全部历史；
//   - unacked=1 列表按 (user_id, network_id, acked, created_at DESC) WHERE acked = 0 避免扫描已读行与跨网未读行；
//   - unread COUNT(*) 与按 from_session 分组未读按 (user_id, network_id, from_session, kind) WHERE acked = 0
//     全覆盖索引，消除原先误选 idx_user_inbox_dm(network_id, user_id, ...) 扫描全部已读行 + TEMP B-TREE（SQLite/PG 兼容）。
db.exec(`CREATE INDEX IF NOT EXISTS idx_user_inbox_user_net_created ON user_inbox(user_id, network_id, created_at DESC);`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_user_inbox_pending_user_net_created ON user_inbox(user_id, network_id, acked, created_at DESC) WHERE acked = 0;`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_user_inbox_pending_user_net_from ON user_inbox(user_id, network_id, from_session, kind) WHERE acked = 0;`);
// 多用户:人与人私信。sender_user_id 由 Hub 按发信人的**用户令牌**写入(不是客户端填的 from_session),
// 会话记录按它双向取;Agent / 节点令牌发来的桌面消息这一列为 NULL。
try { db.exec("ALTER TABLE user_inbox ADD COLUMN sender_user_id TEXT"); } catch {}
db.exec(`CREATE INDEX IF NOT EXISTS idx_user_inbox_dm ON user_inbox(network_id, user_id, sender_user_id, created_at);`);

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_ncr_daemon_status ON node_create_requests(daemon_node_id, status);
  CREATE INDEX IF NOT EXISTS idx_ncr_network ON node_create_requests(network_id);
  CREATE INDEX IF NOT EXISTS idx_ncr_child_name ON node_create_requests(child_name);
`);
try {
  // Single-flight per (daemon, child_name) — prevents racing dashboard
  // create on same name. Mirrors RFC-024 uniq_ncu_node_inflight.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uniq_ncr_inflight ON node_create_requests(daemon_node_id, child_name) WHERE status IN ('pending', 'delivered')`);
} catch (e: any) {
  console.warn(`[commhub] partial unique index uniq_ncr_inflight skipped: ${e?.message || e}`);
}

// RFC-028 P1 v4 §2.2 — providers + provider_models + network_secrets +
// probe_results. All 4 tables idempotent CREATE TABLE IF NOT EXISTS. F2
// lazy gate: tables created on hub boot regardless; vault master key
// (ANET_HUB_SECRET_VAULT_KEY env) only required when these tables get
// their first non-empty row (lazy in vault.ts). Empty tables = hub
// boots fine without env (critical for existing prod hub升级 不 brick).
db.exec(`
  CREATE TABLE IF NOT EXISTS providers (
    provider_id     TEXT PRIMARY KEY,
    network_id      TEXT NOT NULL,
    name            TEXT NOT NULL,
    vendor          TEXT NOT NULL,
    base_url        TEXT NOT NULL,
    secret_key_ref  TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    created_by      TEXT NOT NULL,
    enabled         INTEGER NOT NULL DEFAULT 1,
    UNIQUE(network_id, name)
  );
  CREATE INDEX IF NOT EXISTS idx_providers_network ON providers(network_id);
`);
// #907 / #6098 network-owned Provider configuration + cross-runtime binding ledger.
// Keys remain in network_secrets. Verification & binding columns are migrated idempotently
// below for both SQLite and PostgreSQL (PgAdapter translates INTEGER -> BIGINT).
db.exec(`
  CREATE TABLE IF NOT EXISTS hub_provider_configs (
    network_id TEXT NOT NULL, provider_id TEXT NOT NULL, revision INTEGER NOT NULL,
    config_json TEXT NOT NULL, secret_key_ref TEXT NOT NULL, updated_at INTEGER NOT NULL,
    verification TEXT NOT NULL DEFAULT 'not_checked',
    verified_at INTEGER,
    verification_message TEXT,
    verification_latency_ms INTEGER,
    PRIMARY KEY(network_id, provider_id)
  );
  CREATE TABLE IF NOT EXISTS hub_provider_bindings (
    request_id TEXT PRIMARY KEY, network_id TEXT NOT NULL, provider_id TEXT NOT NULL,
    provider_revision INTEGER NOT NULL, daemon_node_id TEXT NOT NULL,
    daemon_provider_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    target_kind TEXT NOT NULL DEFAULT 'daemon',
    target_node_id TEXT,
    runtime TEXT NOT NULL DEFAULT 'codex-tui',
    status TEXT NOT NULL DEFAULT 'pending',
    applied_revision INTEGER,
    applied_at INTEGER,
    last_error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_hub_provider_bindings_net_prov
    ON hub_provider_bindings(network_id, provider_id, created_at);
`);
export const HUB_PROVIDER_MIGRATION_DDLS: ReadonlyArray<readonly [string, string]> = [
  ["hub_provider_configs.verification", "ALTER TABLE hub_provider_configs ADD COLUMN verification TEXT NOT NULL DEFAULT 'not_checked'"],
  ["hub_provider_configs.verified_at", "ALTER TABLE hub_provider_configs ADD COLUMN verified_at INTEGER"],
  ["hub_provider_configs.verification_message", "ALTER TABLE hub_provider_configs ADD COLUMN verification_message TEXT"],
  ["hub_provider_configs.verification_latency_ms", "ALTER TABLE hub_provider_configs ADD COLUMN verification_latency_ms INTEGER"],
  ["hub_provider_bindings.target_kind", "ALTER TABLE hub_provider_bindings ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'daemon'"],
  ["hub_provider_bindings.target_node_id", "ALTER TABLE hub_provider_bindings ADD COLUMN target_node_id TEXT"],
  ["hub_provider_bindings.runtime", "ALTER TABLE hub_provider_bindings ADD COLUMN runtime TEXT NOT NULL DEFAULT 'codex-tui'"],
  ["hub_provider_bindings.status", "ALTER TABLE hub_provider_bindings ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'"],
  ["hub_provider_bindings.applied_revision", "ALTER TABLE hub_provider_bindings ADD COLUMN applied_revision INTEGER"],
  ["hub_provider_bindings.applied_at", "ALTER TABLE hub_provider_bindings ADD COLUMN applied_at INTEGER"],
  ["hub_provider_bindings.last_error", "ALTER TABLE hub_provider_bindings ADD COLUMN last_error TEXT"],
];
export function migrateHubProviderSchema(
  targetDb: { exec: (sql: string) => void } = db,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const [col, ddl] of HUB_PROVIDER_MIGRATION_DDLS) {
    try {
      targetDb.exec(ddl);
    } catch (e) {
      const code = (e as any)?.code;
      const msg = String((e as any)?.message ?? e ?? "");
      const dup = code === "42701" || /duplicate column name|already exists/i.test(msg);
      if (!dup) {
        errors.push(`${col}: ${msg}`);
        console.error(`[commhub db] hub_provider schema migration error (${col}: ${msg})`);
      }
    }
  }
  try {
    targetDb.exec("CREATE INDEX IF NOT EXISTS idx_hub_provider_bindings_net_prov ON hub_provider_bindings(network_id, provider_id, created_at)");
  } catch (e) {
    const msg = String((e as any)?.message ?? e ?? "");
    errors.push(`idx_hub_provider_bindings_net_prov: ${msg}`);
  }
  return { ok: errors.length === 0, errors };
}
migrateHubProviderSchema(db);
db.exec(`
  CREATE TABLE IF NOT EXISTS provider_models (
    model_id        TEXT PRIMARY KEY,
    provider_id     TEXT NOT NULL,
    model_name      TEXT NOT NULL,
    display_name    TEXT,
    context_window  INTEGER,
    supports_vision INTEGER NOT NULL DEFAULT 0,
    enabled         INTEGER NOT NULL DEFAULT 1,
    created_at      INTEGER NOT NULL,
    UNIQUE(provider_id, model_name)
  );
  CREATE INDEX IF NOT EXISTS idx_models_provider ON provider_models(provider_id);
`);
// network_secrets — encrypted-at-rest vault. ciphertext + iv + tag are
// AES-GCM output; plaintext NEVER touches this table. master key from
// ANET_HUB_SECRET_VAULT_KEY env (lazy gate in vault.ts).
db.exec(`
  CREATE TABLE IF NOT EXISTS network_secrets (
    network_id             TEXT NOT NULL,
    key                    TEXT NOT NULL,
    ciphertext             BLOB NOT NULL,
    iv                     BLOB NOT NULL,
    tag                    BLOB NOT NULL,
    version                INTEGER NOT NULL DEFAULT 1,
    fingerprint            TEXT,
    delivery_mode          TEXT NOT NULL DEFAULT 'disk_0600',
    description            TEXT,
    description_updated_at BIGINT,
    group_name             TEXT,
    created_at             BIGINT NOT NULL,
    updated_at             BIGINT NOT NULL,
    PRIMARY KEY (network_id, key)
  );
`);
export const vaultSchemaHealth: { ok: boolean; errors: string[] } = { ok: true, errors: [] };
function isDuplicateColumnError(err: unknown): boolean {
  const code = (err as any)?.code;
  const msg = String((err as any)?.message ?? err ?? "");
  return code === "42701" || /duplicate column name|already exists/i.test(msg);
}
function noteVaultSchemaError(step: string, err: unknown): void {
  const msg = `${step}: ${(err as any)?.message ?? String(err)}`;
  vaultSchemaHealth.ok = false;
  vaultSchemaHealth.errors.push(msg);
  console.error(`[commhub db] network_secrets schema error (${msg})`);
}
for (const [col, ddl] of [
  ["version", "ALTER TABLE network_secrets ADD COLUMN version INTEGER NOT NULL DEFAULT 1"],
  ["fingerprint", "ALTER TABLE network_secrets ADD COLUMN fingerprint TEXT"],
  ["delivery_mode", "ALTER TABLE network_secrets ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'disk_0600'"],
  ["description", "ALTER TABLE network_secrets ADD COLUMN description TEXT"],
  ["description_updated_at", "ALTER TABLE network_secrets ADD COLUMN description_updated_at BIGINT"],
  ["group_name", "ALTER TABLE network_secrets ADD COLUMN group_name TEXT"],
] as const) {
  try {
    db.exec(ddl);
  } catch (e) {
    if (!isDuplicateColumnError(e)) noteVaultSchemaError(`add_column_${col}`, e);
  }
}
export function checkVaultSchemaColumns(
  targetDb: { get: <T = any>(sql: string, ...params: any[]) => T | null | undefined } = db,
): { ok: boolean; error?: string } {
  try {
    targetDb.get(
      "SELECT version, fingerprint, delivery_mode, description, description_updated_at, group_name FROM network_secrets WHERE 1 = 0",
    );
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as any)?.message ?? String(e) };
  }
}
const vaultSchemaProbe = checkVaultSchemaColumns(db);
if (!vaultSchemaProbe.ok) {
  noteVaultSchemaError("columns_probe", vaultSchemaProbe.error);
}
// ANet Hub Phase 2/3 — declarative persistent secret grants & value-free audit logs.
export const secretGrantsSchemaHealth: { ok: boolean; errors: string[] } = { ok: true, errors: [] };
function noteSecretGrantsSchemaError(step: string, err: unknown): void {
  const msg = `${step}: ${(err as any)?.message ?? String(err)}`;
  secretGrantsSchemaHealth.ok = false;
  secretGrantsSchemaHealth.errors.push(msg);
  console.error(`[commhub db] secret_grants schema error (${msg})`);
}
db.exec(`
  CREATE TABLE IF NOT EXISTS secret_grants (
    grant_id             TEXT PRIMARY KEY,
    network_id           TEXT NOT NULL,
    vault_key            TEXT NOT NULL,
    target_type          TEXT NOT NULL CHECK (target_type IN ('node', 'daemon')),
    target_id            TEXT NOT NULL,
    target_env_name      TEXT NOT NULL,
    delivery_mode        TEXT,
    usage_scope          TEXT NOT NULL DEFAULT 'runtime_env',
    status               TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired', 'superseded')),
    synced_version       INTEGER NOT NULL DEFAULT 0,
    dispatched_version   INTEGER NOT NULL DEFAULT 0,
    synced_delivery_mode TEXT,
    last_activation      TEXT,
    last_error           TEXT,
    boot_id              TEXT,
    granted_by           TEXT NOT NULL,
    expires_at           BIGINT,
    created_at           BIGINT NOT NULL,
    updated_at           BIGINT NOT NULL,
    last_synced_at       BIGINT
  );
  CREATE INDEX IF NOT EXISTS idx_secret_grants_net_key ON secret_grants(network_id, vault_key);
  CREATE INDEX IF NOT EXISTS idx_secret_grants_target ON secret_grants(network_id, target_type, target_id);
  CREATE TABLE IF NOT EXISTS secret_audit_logs (
    audit_id        TEXT PRIMARY KEY,
    network_id      TEXT NOT NULL,
    actor_id        TEXT,
    actor_kind      TEXT NOT NULL,
    action          TEXT NOT NULL,
    vault_key       TEXT NOT NULL,
    target_type     TEXT,
    target_id       TEXT,
    target_env_name TEXT,
    version         INTEGER,
    detail          TEXT,
    created_at      BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_secret_audit_net_created ON secret_audit_logs(network_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS network_secret_tombstones (
    network_id    TEXT NOT NULL,
    key           TEXT NOT NULL,
    last_version  INTEGER NOT NULL DEFAULT 1,
    delivery_mode TEXT NOT NULL DEFAULT 'disk_0600',
    deleted_at    BIGINT NOT NULL,
    PRIMARY KEY (network_id, key)
  );
  CREATE TABLE IF NOT EXISTS secret_grant_node_states (
    grant_id             TEXT NOT NULL,
    node_id              TEXT NOT NULL,
    network_id           TEXT NOT NULL,
    synced_version       INTEGER NOT NULL DEFAULT 0,
    dispatched_version   INTEGER NOT NULL DEFAULT 0,
    synced_delivery_mode TEXT,
    last_activation      TEXT,
    last_error           TEXT,
    boot_id              TEXT,
    last_synced_at       BIGINT,
    updated_at           BIGINT NOT NULL,
    PRIMARY KEY (grant_id, node_id)
  );
  CREATE INDEX IF NOT EXISTS idx_secret_grant_node_states_net_grant ON secret_grant_node_states(network_id, grant_id);
  CREATE TABLE IF NOT EXISTS user_secrets (
    user_id       TEXT NOT NULL,
    network_id    TEXT NOT NULL,
    key           TEXT NOT NULL,
    ciphertext    BLOB NOT NULL,
    iv            BLOB NOT NULL,
    tag           BLOB NOT NULL,
    version       INTEGER NOT NULL DEFAULT 1,
    fingerprint   TEXT,
    description   TEXT,
    created_at    BIGINT NOT NULL,
    updated_at    BIGINT NOT NULL,
    PRIMARY KEY (user_id, network_id, key)
  );
  CREATE INDEX IF NOT EXISTS idx_user_secrets_user_net ON user_secrets(user_id, network_id);
  CREATE TABLE IF NOT EXISTS user_secret_grants (
    grant_id        TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL,
    network_id      TEXT NOT NULL,
    secret_key      TEXT NOT NULL,
    node_id         TEXT NOT NULL,
    target_env_name TEXT NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'suspended')),
    revoked_reason  TEXT,
    created_at      BIGINT NOT NULL,
    updated_at      BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_user_secret_grants_user_net ON user_secret_grants(user_id, network_id, status);
  CREATE INDEX IF NOT EXISTS idx_user_secret_grants_node ON user_secret_grants(network_id, node_id, status);
`);
try { db.exec("ALTER TABLE secret_grants ADD COLUMN delivery_mode TEXT"); } catch {}
if (db.dialect === "postgres") {
  try { db.exec("ALTER TABLE secret_grants ADD COLUMN IF NOT EXISTS usage_scope TEXT NOT NULL DEFAULT 'runtime_env'"); } catch {}
} else {
  try { db.exec("ALTER TABLE secret_grants ADD COLUMN usage_scope TEXT NOT NULL DEFAULT 'runtime_env'"); } catch {}
}
try { db.exec("ALTER TABLE secret_grants ADD COLUMN dispatched_version INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE secret_grants ADD COLUMN synced_delivery_mode TEXT"); } catch {}
try { db.exec("ALTER TABLE secret_grants ADD COLUMN boot_id TEXT"); } catch {}
try { db.exec("ALTER TABLE secret_grant_node_states ADD COLUMN dispatched_version INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE secret_grant_node_states ADD COLUMN synced_delivery_mode TEXT"); } catch {}
try { db.exec("ALTER TABLE secret_grant_node_states ADD COLUMN boot_id TEXT"); } catch {}
try { db.exec("ALTER TABLE network_secret_tombstones ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'disk_0600'"); } catch {}
// Migrate legacy secret_grants schema (table-level UNIQUE + 3-status CHECK) to partial active-only UNIQUE + 'superseded' status.
// NOTE FOR OPS ROLLBACK: once 'superseded' rows exist, rolling back to <=0.9.0-preview.314 requires restoring the pre-upgrade DB backup together with the binary.
if (db.dialect === "sqlite") {
  try {
    const tbl = db.get<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'secret_grants'");
    if (tbl?.sql && (!tbl.sql.includes("'superseded'") || /UNIQUE\s*\(/i.test(tbl.sql))) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE secret_grants_v2 (
            grant_id             TEXT PRIMARY KEY,
            network_id           TEXT NOT NULL,
            vault_key            TEXT NOT NULL,
            target_type          TEXT NOT NULL CHECK (target_type IN ('node', 'daemon')),
            target_id            TEXT NOT NULL,
            target_env_name      TEXT NOT NULL,
            delivery_mode        TEXT,
            usage_scope          TEXT NOT NULL DEFAULT 'runtime_env',
            status               TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired', 'superseded')),
            synced_version       INTEGER NOT NULL DEFAULT 0,
            dispatched_version   INTEGER NOT NULL DEFAULT 0,
            synced_delivery_mode TEXT,
            last_activation      TEXT,
            last_error           TEXT,
            boot_id              TEXT,
            granted_by           TEXT NOT NULL,
            expires_at           BIGINT,
            created_at           BIGINT NOT NULL,
            updated_at           BIGINT NOT NULL,
            last_synced_at       BIGINT
          );
          INSERT INTO secret_grants_v2 (
            grant_id, network_id, vault_key, target_type, target_id, target_env_name,
            delivery_mode, usage_scope, status, synced_version, dispatched_version, synced_delivery_mode, last_activation,
            last_error, boot_id, granted_by, expires_at, created_at, updated_at, last_synced_at
          )
          SELECT
            grant_id, network_id, vault_key, target_type, target_id, target_env_name,
            delivery_mode, COALESCE(usage_scope, 'runtime_env'), status, synced_version, dispatched_version, synced_delivery_mode, last_activation,
            last_error, boot_id, granted_by, expires_at, created_at, updated_at, last_synced_at
          FROM secret_grants;
          DROP TABLE secret_grants;
          ALTER TABLE secret_grants_v2 RENAME TO secret_grants;
          CREATE INDEX IF NOT EXISTS idx_secret_grants_net_key ON secret_grants(network_id, vault_key);
          CREATE INDEX IF NOT EXISTS idx_secret_grants_target ON secret_grants(network_id, target_type, target_id);
        `);
      });
    }
  } catch (e) {
    noteSecretGrantsSchemaError("sqlite_migrate", e);
  }
} else {
  try {
    const uCons = db.all<{ conname: string }>(
      "SELECT conname FROM pg_constraint WHERE conrelid = 'secret_grants'::regclass AND contype = 'u'",
    );
    for (const c of uCons) {
      db.exec(`ALTER TABLE secret_grants DROP CONSTRAINT IF EXISTS "${c.conname.replace(/"/g, '""')}"`);
    }
    db.exec("ALTER TABLE secret_grants DROP CONSTRAINT IF EXISTS secret_grants_status_check");
    db.exec("ALTER TABLE secret_grants ADD CONSTRAINT secret_grants_status_check CHECK (status IN ('active', 'revoked', 'expired', 'superseded'))");
  } catch (e) {
    noteSecretGrantsSchemaError("postgres_migrate", e);
  }
}
try {
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_secret_grants_active_unique ON secret_grants(network_id, target_type, target_id, target_env_name) WHERE status = 'active'");
} catch (e) {
  noteSecretGrantsSchemaError("active_unique_index", e);
}
// probe_results — connectivity matrix history. v3 R3 lock: error_label
// is HUB-DERIVED ONLY from (status, raw_status_code) — daemon CANNOT
// submit arbitrary error string. status enum mirrors ProbeAckPayload.
db.exec(`
  CREATE TABLE IF NOT EXISTS probe_results (
    probe_id        TEXT PRIMARY KEY,
    provider_id     TEXT NOT NULL,
    model_name      TEXT NOT NULL,
    daemon_node_id  TEXT NOT NULL,
    network_id      TEXT NOT NULL,
    status          TEXT NOT NULL,
    latency_ms      INTEGER,
    error_label     TEXT,
    probed_at       INTEGER NOT NULL,
    probed_by_user  TEXT,
    raw_status_code INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_probe_matrix ON probe_results(network_id, provider_id, model_name, daemon_node_id, probed_at DESC);
`);

// ── V3: audit_log table ──
db.exec(`
  CREATE TABLE IF NOT EXISTS audit_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       TEXT,
    username      TEXT,
    action        TEXT NOT NULL,
    target_type   TEXT,
    target_id     TEXT,
    detail        TEXT,
    ip            TEXT,
    network_id    TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id);
  CREATE INDEX IF NOT EXISTS idx_audit_network ON audit_log(network_id);
  CREATE INDEX IF NOT EXISTS idx_audit_net_action_created ON audit_log(network_id, action, created_at DESC);
`);

// SkillHub — immutable, network-scoped skill submissions. A (network, slug,
// version) tuple is write-once: retries with the same content are idempotent,
// while different content must use a new version. Node submissions remain
// pending until an owner/admin explicitly publishes them.
db.exec(`
  CREATE TABLE IF NOT EXISTS skillhub_skills (
    skill_id          TEXT PRIMARY KEY,
    network_id        TEXT NOT NULL,
    slug              TEXT NOT NULL,
    name              TEXT NOT NULL,
    description       TEXT NOT NULL DEFAULT '',
    version           TEXT NOT NULL,
    content           TEXT NOT NULL,
    content_hash      TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'published', 'rejected', 'archived')),
    auto_sync_network INTEGER NOT NULL DEFAULT 0,
    source_type       TEXT NOT NULL CHECK(source_type IN ('node', 'user')),
    source_alias      TEXT,
    created_by_user   TEXT,
    reviewed_by_user  TEXT,
    review_note       TEXT,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
    reviewed_at       TEXT,
    UNIQUE(network_id, slug, version)
  );
  CREATE INDEX IF NOT EXISTS idx_skillhub_network_status
    ON skillhub_skills(network_id, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_skillhub_network_slug
    ON skillhub_skills(network_id, slug, version);
`);
// #5990 — Hub Skills full-network auto-sync flag (SQLite + PostgreSQL idempotent migration).
try {
  db.exec("ALTER TABLE skillhub_skills ADD COLUMN auto_sync_network INTEGER NOT NULL DEFAULT 0");
} catch (e: any) {
  if (!/duplicate column|already exists/i.test(e?.message || "")) throw e;
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_skillhub_network_autosync
    ON skillhub_skills(network_id, status, auto_sync_network, updated_at DESC);
`);

// 需求池。长期卡片，按 network 隔离。不是 tasks。
db.exec(`
  CREATE TABLE IF NOT EXISTS requirements (
    requirement_id TEXT PRIMARY KEY,
    network_id     TEXT NOT NULL,
    title          TEXT NOT NULL,
    column_name    TEXT NOT NULL DEFAULT 'pool' CHECK(column_name IN ('pool', 'doing', 'done', 'abandoned')),
    priority       TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('high', 'normal', 'low', 'lowest')),
    due_on         TEXT,
    assignee       TEXT,
    client_id      TEXT,
    issues_json    TEXT,
    created_by     TEXT,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_requirements_network
    ON requirements(network_id, created_at DESC);
`);
try { db.exec("ALTER TABLE requirements ADD COLUMN client_id TEXT"); } catch {}
try { db.exec("ALTER TABLE requirements ADD COLUMN issues_json TEXT"); } catch {}
try { db.exec("ALTER TABLE requirements ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'"); } catch (e: any) { if (!/duplicate column|already exists/i.test(e?.message || "")) throw e; }
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_requirements_client ON requirements(network_id, client_id) WHERE client_id IS NOT NULL AND client_id != ''");
for (const column of ["owner_json TEXT", "participants_json TEXT NOT NULL DEFAULT '[]'", "agent_owner_json TEXT", "description TEXT", "checklist_json TEXT", "project_id TEXT", "external_ref TEXT", "external_url TEXT", "archived INTEGER NOT NULL DEFAULT 0", "created_by_json TEXT", "updated_by_json TEXT", "parent_id TEXT", "start_on TEXT"]) {
  try { db.exec(`ALTER TABLE requirements ADD COLUMN ${column}`); } catch (e: any) { if (!/duplicate column|already exists/i.test(e?.message || "")) throw e; }
}

// ── V3: licenses table ──
db.exec(`
  CREATE TABLE IF NOT EXISTS licenses (
    id            TEXT PRIMARY KEY,
    license_key   TEXT UNIQUE NOT NULL,
    type          TEXT DEFAULT 'trial',
    max_agents    INTEGER DEFAULT 5,
    max_networks  INTEGER DEFAULT 3,
    max_tasks_day INTEGER DEFAULT 500,
    activated_at  TEXT,
    expires_at    TEXT,
    owner_id      TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// license 功能已移除（2026-10-29 admin 决定）。
// 这里原来会在首次启动时插一条 14 天 trial —— 现在没有任何代码读它，
// 继续插只会让每个新库凭空多一行死数据。
// `licenses` 表本身保留（CREATE TABLE 不动）：已有实例里可能还有历史行，
// 删表的迁移代价大于留着；表从此不再被读写。

// ── V3.13: network_members table (user ↔ network many-to-many) ──
db.exec(`
  CREATE TABLE IF NOT EXISTS network_members (
    network_id  TEXT NOT NULL,
    user_id     TEXT NOT NULL,
    role        TEXT NOT NULL DEFAULT 'member',
    invited_by  TEXT,
    joined_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (network_id, user_id)
  );

  CREATE INDEX IF NOT EXISTS idx_netmem_user ON network_members(user_id);
  CREATE INDEX IF NOT EXISTS idx_netmem_network ON network_members(network_id);
`);

// ── V3.13: network_invites table ──
db.exec(`
  CREATE TABLE IF NOT EXISTS network_invites (
    invite_code TEXT PRIMARY KEY,
    network_id  TEXT NOT NULL,
    role        TEXT NOT NULL DEFAULT 'member',
    created_by  TEXT NOT NULL,
    max_uses    INTEGER DEFAULT 1,
    used_count  INTEGER DEFAULT 0,
    expires_at  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// ── 多用户账号与 Agent 权限:成员可见哪些 Agent ──
// network_members.agent_access:
//   'all'     —— 旧语义:能看到并联系网络里所有 Agent。ALTER 的 DEFAULT 让**升级前已有的**成员行
//                全部落在这里,生产上已有成员的可见范围不因升级而变。
//   'granted' —— 只看到 network_member_agent_grants 里给了的 Agent。此后**新加入**的
//                member/viewer(管理员建号、POST members、邀请码)都以它入库,即默认零权限。
// owner/admin 角色与 Hub 管理员不看这一列(永远全部可见),判定集中在 agent-access.ts。
try { db.exec("ALTER TABLE network_members ADD COLUMN agent_access TEXT NOT NULL DEFAULT 'all'"); } catch {}
// node_id 优先(稳定);alias 只给没有 node_id 的旧会话用。两者恰有其一。
db.exec(`
  CREATE TABLE IF NOT EXISTS network_member_agent_grants (
    network_id   TEXT NOT NULL,
    user_id      TEXT NOT NULL,
    node_id      TEXT,
    alias        TEXT,
    can_message  INTEGER NOT NULL DEFAULT 1,
    created_by   TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK ((node_id IS NULL) <> (alias IS NULL))
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_grants_node ON network_member_agent_grants(network_id, user_id, node_id) WHERE node_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_grants_alias ON network_member_agent_grants(network_id, user_id, alias) WHERE alias IS NOT NULL;
`);

// ── Agent 分组(RFC-038 §8):管理员自由定义的组,授权可以给到组,组成员动态生效 ──
// 组授权单独一张表(不给 network_member_agent_grants 加列):那张表的 CHECK 改不了,
// 而且旧 app 的 PUT 是整体替换 —— 同表的话,旧 app 一保存就把组授权清掉。
db.exec(`
  CREATE TABLE IF NOT EXISTS agent_groups (
    group_id     TEXT PRIMARY KEY,
    network_id   TEXT NOT NULL,
    name         TEXT NOT NULL,
    description  TEXT,
    created_by   TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_groups_name ON agent_groups(network_id, name);

  CREATE TABLE IF NOT EXISTS agent_group_members (
    group_id   TEXT NOT NULL,
    node_id    TEXT NOT NULL,
    added_by   TEXT,
    added_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (group_id, node_id)
  );

  CREATE TABLE IF NOT EXISTS network_member_group_grants (
    network_id   TEXT NOT NULL,
    user_id      TEXT NOT NULL,
    group_id     TEXT NOT NULL,
    can_message  INTEGER NOT NULL DEFAULT 1,
    created_by   TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (network_id, user_id, group_id)
  );
  -- 改组成员 / 删组时按组找被授权成员(usersGrantedGroup、granted_user_count):主键以 network_id 开头用不上。
  -- 展开查询本身走各表主键,见 agent-groups-perf.test.ts 的 EXPLAIN QUERY PLAN。
  CREATE INDEX IF NOT EXISTS idx_group_grants_group ON network_member_group_grants(group_id);
`);
// ── #3432(admin 2026-11-05) 部门维度授权:把「人的组织架构」当成授权单位 ──
// 与组授权同构(每次现算展开),差别只在展开源是 departments 子树 + nodes.department_id。
// 单独一张表:组那张表的主键/语义都是 Agent 侧的,部门是人的树,混在一张表里以后分不清。
// ── #3943 list_tasks 的轮询水位（每个调用者一条）──
// 「自上次调用以来新增」比「每次拉全量再自己筛」便宜一个数量级，而提示词那一招
// 对本项无效（实测 19.1% → 50.3%）。水位由服务端给、服务端存：
// 客户端连时间都不用记，也就不会因为两边时钟差几秒而漏活。
db.exec(`
  CREATE TABLE IF NOT EXISTS list_tasks_watermarks (
    network_id TEXT NOT NULL,
    caller_key TEXT NOT NULL,
    watermark  TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (network_id, caller_key)
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS network_member_department_grants (
    network_id    TEXT NOT NULL,
    user_id       TEXT NOT NULL,
    department_id TEXT NOT NULL,
    can_message   INTEGER NOT NULL DEFAULT 1,
    created_by    TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (network_id, user_id, department_id)
  );
  CREATE INDEX IF NOT EXISTS idx_dept_grants_user ON network_member_department_grants(network_id, user_id);
`);


// ── #84: node rename — rename_txn table (RFC-010 §4) ──
// Single isolated table holding the rename 2PC transaction state. It doubles
// as the alias_rename_log (RFC §4 risk #5): the audit log of completed renames
// is just `SELECT * FROM rename_txn WHERE status = 'committed'`. Kept out of
// the sessions table so a prepared (in-flight) new-alias never shows up in
// get_all_status / node listings. status: prepared → committed | aborted.
db.exec(`
  CREATE TABLE IF NOT EXISTS rename_txn (
    txn_id        TEXT PRIMARY KEY,
    network_id    TEXT NOT NULL,
    old_alias     TEXT NOT NULL,
    new_alias     TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'prepared',
    prepared_at   TEXT NOT NULL DEFAULT (datetime('now')),
    committed_at  TEXT,
    aborted_at    TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_rename_txn_new ON rename_txn(network_id, new_alias);
  CREATE INDEX IF NOT EXISTS idx_rename_txn_old ON rename_txn(network_id, old_alias);
  CREATE INDEX IF NOT EXISTS idx_rename_txn_status ON rename_txn(status);
`);
try { db.exec("ALTER TABLE rename_txn ADD COLUMN node_id TEXT"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_rename_txn_node ON rename_txn(network_id, node_id)"); } catch {}

// ── V3.13: networks visibility + max_members ──
try { db.exec("ALTER TABLE networks ADD COLUMN visibility TEXT DEFAULT 'private'"); } catch {}
try { db.exec("ALTER TABLE networks ADD COLUMN max_members INTEGER DEFAULT 50"); } catch {}

// ── V3.13: users plan field ──
try { db.exec("ALTER TABLE users ADD COLUMN plan TEXT DEFAULT 'free'"); } catch {}

// ── V3.13: migrate existing networks → network_members (owner) ──
try {
  const networks = db.all<any>("SELECT network_id, owner_id FROM networks");
  for (const net of networks) {
    const exists = db.get<any>("SELECT 1 FROM network_members WHERE network_id = ?1 AND user_id = ?2", net.network_id, net.owner_id);
    if (!exists) {
      db.run("INSERT INTO network_members (network_id, user_id, role) VALUES (?1, ?2, 'owner')", [net.network_id, net.owner_id]);
    }
  }
} catch {}

// ── V3.13: first registered user → admin ──
try {
  const firstUser = db.get<any>("SELECT user_id, role FROM users ORDER BY created_at LIMIT 1");
  if (firstUser && firstUser.role !== "admin") {
    db.run("UPDATE users SET role = 'admin' WHERE user_id = ?1", [firstUser.user_id]);
  }
} catch {}

// ── V3: add network_id to existing tables ──
for (const table of ["sessions", "nodes", "tasks", "inbox", "task_events", "completions"]) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN network_id TEXT`); } catch {}
}

// #167 — stable lifecycle event names plus an internal idempotency key.
// Ordinary status transitions keep event_key NULL, so retries and repeated
// transitions remain auditable. Watcher warnings set a stable key; the unique
// index makes every (task, threshold) write-once across patrol rounds/workers.
try { db.exec("ALTER TABLE task_events ADD COLUMN event_type TEXT"); } catch {}
try { db.exec("ALTER TABLE task_events ADD COLUMN event_key TEXT"); } catch {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_task_events_task_key ON task_events(task_id, event_key)"); } catch {}

// PR-1 (#146): durable node identity on historical inbox/tasks rows. Some
// existing databases created `tasks` before from_node_id/to_node_id were in the
// CREATE TABLE statement, so keep these ALTERs explicit and idempotent.
for (const col of [
  { table: "tasks", name: "from_node_id", def: "TEXT" },
  { table: "tasks", name: "to_node_id", def: "TEXT" },
  { table: "inbox", name: "node_id", def: "TEXT" },
]) {
  try { db.exec(`ALTER TABLE ${col.table} ADD COLUMN ${col.name} ${col.def}`); } catch {}
}

try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_from_node ON tasks(from_node_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_to_node ON tasks(to_node_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_node ON inbox(node_id)"); } catch {}

export function backfillMessageNodeIds() {
  // #2664 —— 旧写法是 6 条 `UPDATE … SET x = (SELECT … WHERE alias = t.name …)`：
  // 每条都对 **84k 行 tasks.from_node_id IS NULL / 36k 行 inbox.node_id IS NULL** 逐行
  // 跑一次相关子查询，而子查询里的 `COALESCE(network_id,'default')` 让
  // idx_sessions_network_alias_unique 用不上 ⇒ 每行扫一遍 369 行 sessions。
  // 生产实测（`.162` 慢 SQL 日志，2026-10-27 00:21 重启）：5398ms / 2451ms / 1270ms，
  // 而且当次命中 0 行 —— **结果是 0，代价不是 0**。
  //
  // 改成 `UPDATE … FROM (物化后的别名→node_id 表)`：sessions/rename_txn 只扫一遍，
  // 每行只做一次自动索引探测。同一份生产库副本上 6.56s → 0.29s。
  // 语义不变：同一 (alias, network) 取 `updated_at` / `committed_at` 最新的那一行；
  // 仍然是「先按 session 别名直连，再补 rename_txn 的旧别名」；对 tasks 仍排除人是发送方的情况。
  const t0 = performance.now();
  let inboxDirect = 0;
  let inboxRenamed = 0;
  let tasksToDirect = 0;
  let tasksToRenamed = 0;
  let tasksFromDirect = 0;
  let tasksFromRenamed = 0;

  try {
    inboxDirect = db.run(`
      UPDATE inbox
      SET node_id = pick.node_id
      FROM (
        SELECT alias, COALESCE(network_id, 'default') AS net, node_id,
               ROW_NUMBER() OVER (
                 PARTITION BY alias, COALESCE(network_id, 'default')
                 ORDER BY updated_at DESC
               ) AS rn
        FROM sessions
        WHERE node_id IS NOT NULL
      ) pick
      WHERE pick.rn = 1
        AND pick.alias = inbox.session_name
        AND pick.net = COALESCE(inbox.network_id, 'default')
        AND inbox.node_id IS NULL
    `).changes;
  } catch {}

  try {
    inboxRenamed = db.run(`
      UPDATE inbox
      SET node_id = pick.node_id
      FROM (
        SELECT r.old_alias AS old_alias,
               COALESCE(r.network_id, 'default') AS net,
               s.node_id AS node_id,
               ROW_NUMBER() OVER (
                 PARTITION BY r.old_alias, COALESCE(r.network_id, 'default')
                 ORDER BY r.committed_at DESC
               ) AS rn
        FROM rename_txn r
        JOIN sessions s
          ON s.alias = r.new_alias
         AND COALESCE(s.network_id, 'default') = COALESCE(r.network_id, 'default')
        WHERE s.node_id IS NOT NULL
          AND r.status = 'committed'
      ) pick
      WHERE pick.rn = 1
        AND pick.old_alias = inbox.session_name
        AND pick.net = COALESCE(inbox.network_id, 'default')
        AND inbox.node_id IS NULL
    `).changes;
  } catch {}

  try {
    tasksToDirect = db.run(`
      UPDATE tasks
      SET to_node_id = pick.node_id
      FROM (
        SELECT alias, COALESCE(network_id, 'default') AS net, node_id,
               ROW_NUMBER() OVER (
                 PARTITION BY alias, COALESCE(network_id, 'default')
                 ORDER BY updated_at DESC
               ) AS rn
        FROM sessions
        WHERE node_id IS NOT NULL
      ) pick
      WHERE pick.rn = 1
        AND pick.alias = tasks.to_name
        AND pick.net = COALESCE(tasks.network_id, 'default')
        AND tasks.to_node_id IS NULL
    `).changes;
  } catch {}

  try {
    tasksToRenamed = db.run(`
      UPDATE tasks
      SET to_node_id = pick.node_id
      FROM (
        SELECT r.old_alias AS old_alias,
               COALESCE(r.network_id, 'default') AS net,
               s.node_id AS node_id,
               ROW_NUMBER() OVER (
                 PARTITION BY r.old_alias, COALESCE(r.network_id, 'default')
                 ORDER BY r.committed_at DESC
               ) AS rn
        FROM rename_txn r
        JOIN sessions s
          ON s.alias = r.new_alias
         AND COALESCE(s.network_id, 'default') = COALESCE(r.network_id, 'default')
        WHERE s.node_id IS NOT NULL
          AND r.status = 'committed'
      ) pick
      WHERE pick.rn = 1
        AND pick.old_alias = tasks.to_name
        AND pick.net = COALESCE(tasks.network_id, 'default')
        AND tasks.to_node_id IS NULL
    `).changes;
  } catch {}

  try {
    tasksFromDirect = db.run(`
      UPDATE tasks
      SET from_node_id = pick.node_id
      FROM (
        SELECT alias, COALESCE(network_id, 'default') AS net, node_id,
               ROW_NUMBER() OVER (
                 PARTITION BY alias, COALESCE(network_id, 'default')
                 ORDER BY updated_at DESC
               ) AS rn
        FROM sessions
        WHERE node_id IS NOT NULL
      ) pick
      WHERE pick.rn = 1
        AND pick.alias = tasks.from_name
        AND pick.net = COALESCE(tasks.network_id, 'default')
        AND tasks.from_node_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.username = tasks.from_name)
    `).changes;
  } catch {}

  try {
    tasksFromRenamed = db.run(`
      UPDATE tasks
      SET from_node_id = pick.node_id
      FROM (
        SELECT r.old_alias AS old_alias,
               COALESCE(r.network_id, 'default') AS net,
               s.node_id AS node_id,
               ROW_NUMBER() OVER (
                 PARTITION BY r.old_alias, COALESCE(r.network_id, 'default')
                 ORDER BY r.committed_at DESC
               ) AS rn
        FROM rename_txn r
        JOIN sessions s
          ON s.alias = r.new_alias
         AND COALESCE(s.network_id, 'default') = COALESCE(r.network_id, 'default')
        WHERE s.node_id IS NOT NULL
          AND r.status = 'committed'
      ) pick
      WHERE pick.rn = 1
        AND pick.old_alias = tasks.from_name
        AND pick.net = COALESCE(tasks.network_id, 'default')
        AND tasks.from_node_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.username = tasks.from_name)
    `).changes;
  } catch {}

  const total = inboxDirect + inboxRenamed + tasksToDirect + tasksToRenamed + tasksFromDirect + tasksFromRenamed;
  // #2664 —— 旧日志只有条数，于是「total=0 却花了 10 秒」在生产里完全看不见。
  console.log(`[commhub] node_id backfill: inbox=${inboxDirect + inboxRenamed}, tasks.to=${tasksToDirect + tasksToRenamed}, tasks.from=${tasksFromDirect + tasksFromRenamed}, total=${total}, took=${Math.round(performance.now() - t0)}ms`);
}

// #2664 —— 不在 import 时跑（见 runDeferredBootBackfills 的说明）。这里留一行**准确**的日志：
//   · 有测试/运维会 grep `node_id backfill` 来确认迁移路径被走到过；
//   · 真正的汇总行（带 took=）在 runDeferredBootBackfills() 里，启动后 15 秒出现。
console.log("[commhub] node_id backfill: deferred until after start (#2664)");

/**
 * #2664 —— 两个 boot 期的历史回填，挪到「服务已开始监听之后」再跑。
 *
 * 为什么：这两条语句在生产上合计约 3.5 秒（慢 SQL 日志实测：`UPDATE tasks … FROM` 1511ms +
 * `INSERT OR IGNORE INTO task_terminal_events` 2137ms），而它们只修**历史缺口**——
 * 新行由触发器实时写入。把 3.5 秒挡在启动路径上，等于让 369 个会话的重连风暴多等 3.5 秒，
 * 而这段时间里 Hub 本来就最脆弱。
 *
 * 调用点：startHub() 监听成功后延迟数秒执行（见 server.ts）。
 */
export async function runDeferredBootBackfills(): Promise<{ nodeIdsMs: number; terminalEventsMs: number; chunks: number }> {
  // #2664（第二批）—— 前一版把两条回填整体挪到启动后，但**每条仍是一次性长查询**：
  // 生产实测 `node_id=1194ms terminal_events=1593ms`，对应一次 2.7秒级的 stall
  // （`.165`/`.166` 启动窗口都观测到 3–3.7 秒)。这里把它们切成小块、块间让出事件循环，
  // 让「2.7 秒卡一下」变成「若干次 <300ms 的让出」。
  const t0 = performance.now();
  try { backfillMessageNodeIds(); } catch (e: any) {
    console.error(`[commhub] node_id backfill failed: ${e?.message || e}`);
  }
  await Bun.sleep(0);   // 两条之间先让一次：即使前半段偏慢，也不会和后半段叠成一段长阻塞
  const t1 = performance.now();
  let chunks = 0;
  try {
    if (db.dialect === "sqlite") {
      const maxRow = db.get<{ m: number | null }>("SELECT MAX(rowid) AS m FROM tasks")?.m ?? 0;
      const CHUNK = 20000;
      for (let lo = 0; lo <= maxRow; lo += CHUNK) {
        db.run(`INSERT OR IGNORE INTO task_terminal_events (task_id, network_id, from_node_id, completed_at)
                SELECT task_id, network_id, from_node_id, COALESCE(completed_at, created_at)
                  FROM tasks
                 WHERE rowid BETWEEN ?1 AND ?2
                   AND status IN ('replied', 'failed', 'cancelled', 'expired')
                 ORDER BY COALESCE(completed_at, created_at), task_id`,
          [lo, lo + CHUNK - 1]);
        chunks++;
        await Bun.sleep(0);   // 每 2 万行让出一次
      }
    }
  } catch (e: any) {
    console.error(`[commhub] task_terminal_events backfill failed: ${e?.message || e}`);
  }
  const t2 = performance.now();
  return { nodeIdsMs: Math.round(t1 - t0), terminalEventsMs: Math.round(t2 - t1), chunks };
}

// ── P0: sessions alias uniqueness is network-scoped.
// Older SQLite databases created `alias TEXT UNIQUE`, which prevents the same
// agent alias from existing in two networks. SQLite cannot drop a UNIQUE
// constraint in place, so rebuild the table once with UNIQUE(network_id, alias).
function migrateSessionsNetworkAliasUnique() {
  try {
    db.run("UPDATE sessions SET network_id = 'default' WHERE network_id IS NULL OR network_id = ''");
  } catch {}

  if (db.dialect === "postgres") {
    try { db.exec("ALTER TABLE sessions ALTER COLUMN network_id SET DEFAULT 'default'"); } catch {}
    try { db.exec("UPDATE sessions SET network_id = 'default' WHERE network_id IS NULL OR network_id = ''"); } catch {}
    try { db.exec("ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_alias_key"); } catch {}
    try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_network_alias_unique ON sessions(network_id, alias)"); } catch {}
    return;
  }

  let needsRebuild = true;
  try {
    const createSql = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'");
    needsRebuild = !!createSql?.sql && !/UNIQUE\s*\(\s*network_id\s*,\s*alias\s*\)/i.test(createSql.sql);
  } catch {}
  if (!needsRebuild) return;

  db.transaction(() => {
    db.exec("DROP TABLE IF EXISTS sessions_migrated");
    db.exec(`
      CREATE TABLE sessions_migrated (
        resume_id     TEXT PRIMARY KEY,
        alias         TEXT,
        tmux_name     TEXT,
        server        TEXT DEFAULT 'unknown',
        ip            TEXT,
        hostname      TEXT,
        agent         TEXT,
        project_dir   TEXT,
        version       TEXT,
        status        TEXT DEFAULT 'offline',
        task          TEXT,
        output        TEXT,
        progress      INTEGER DEFAULT 0,
        score         REAL,
        registered_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
        node_id       TEXT,
        session_id    TEXT,
        config_path   TEXT,
        channels      TEXT,
        last_seen_at  TEXT,
        model         TEXT,
        cpu_load_1min REAL,
        cpu_cores     INTEGER,
        mem_total_gb  REAL,
        mem_used_gb   REAL,
        mem_avail_gb  REAL,
        disk_total_gb REAL,
        disk_used_gb  REAL,
        disk_avail_gb REAL,
        process_rss_bytes INTEGER,
        process_rss_mb REAL,
        process_cpu_pct REAL,
        process_uptime_seconds REAL,
        process_in_flight_count INTEGER,
        network_id    TEXT NOT NULL DEFAULT 'default',
        UNIQUE (network_id, alias)
      )
    `);
    db.exec(`
      INSERT OR REPLACE INTO sessions_migrated (
        resume_id, alias, tmux_name, server, ip, hostname, agent, project_dir, version,
        status, task, output, progress, score, registered_at, updated_at, node_id,
        session_id, config_path, channels, last_seen_at, model, cpu_load_1min,
        cpu_cores, mem_total_gb, mem_used_gb, mem_avail_gb, disk_total_gb,
        disk_used_gb, disk_avail_gb, process_rss_bytes, process_rss_mb, process_cpu_pct,
        process_uptime_seconds, process_in_flight_count, network_id
      )
      SELECT
        resume_id, alias, tmux_name, server, ip, hostname, agent, project_dir, version,
        status, task, output, progress, score, registered_at, updated_at, node_id,
        session_id, config_path, channels, last_seen_at, model, cpu_load_1min,
        cpu_cores, mem_total_gb, mem_used_gb, mem_avail_gb, disk_total_gb,
        disk_used_gb, disk_avail_gb, process_rss_bytes, process_rss_mb, process_cpu_pct,
        process_uptime_seconds, process_in_flight_count,
        COALESCE(NULLIF(network_id, ''), 'default')
      FROM sessions
      ORDER BY updated_at
    `);
    db.exec("DROP TABLE sessions");
    db.exec("ALTER TABLE sessions_migrated RENAME TO sessions");
  });
}
migrateSessionsNetworkAliasUnique();

try { db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_network ON sessions(network_id)"); } catch {}
try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_network_alias_unique ON sessions(network_id, alias)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_network ON tasks(network_id)"); } catch {}
// #2722 —— 任务统计（`SELECT status, COUNT(*) FROM tasks WHERE network_id=? GROUP BY status`）是
// Dashboard/状态接口最常走的聚合：只有上面的单列索引时，它要扫该网络**全部**行再建临时 B 树
// （生产 116k 行实测 **5325ms**；同库副本 294ms）。加覆盖索引后副本 **24ms（12×）**。
// 只加列、不改任何查询；老库首次启动多花约 0.4 秒建索引。
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_network_status ON tasks(network_id, status)"); } catch {}
// #500 — covering index for the full /api/status queue_depth GROUP BY (task-queue-ahead.ts queueDepthQuery): the 24 h
// created_at range plus every column that query reads, so it never touches the (wide) task rows. Here, not in the
// CREATE TABLE block: tasks.network_id only exists after the ALTER above. On a read-only copy of the production DB
// (57k tasks, 1.9k in the last 24 h) the statement went from ~3 ms (idx_tasks_created + one row lookup per task) to
// ~0.3 ms; building it there took ~170 ms once. Plain composite index: the same DDL runs on PostgreSQL.
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_created_queue ON tasks(created_at, status, network_id, to_name)"); } catch {}
// #5614 —— `GET /api/tasks`（通知 / 聊天时间线，limit≤50、skip_stats=1）在 2026-11-26 生产停顿窗口里排第二（单次 ~335ms）。
// 生产只读副本（13.3 万行）实测：只按网络 424ms、网络 + from_name 346ms —— 都是用单列网络索引取出全网络行再建临时 B 树排序。
// 三个复合索引都带上排序的两列 (created_at, task_id)，让 `ORDER BY created_at DESC, task_id DESC LIMIT n` 直接按索引倒序取前 n 条：
// 同规模合成库 340ms → 0.06ms、82ms → 0.07ms；带 to_name 的也不退化（含很少收到任务的节点：0.02 → 0.01ms）。
// 只带 (network_id, created_at) 不够：规划器会为了省排序改走它、在全网络里逐行过滤 to_name（冷门节点 52ms），所以 to / from 各要一条。
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_network_created ON tasks(network_id, created_at, task_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_network_to_created ON tasks(network_id, to_name, created_at, task_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_network_from_created ON tasks(network_id, from_name, created_at, task_id)"); } catch {}
// 同日：不带网络过滤、按发件人取最新任务（`from_name=? ORDER BY created_at DESC, task_id DESC`）走单列 idx_tasks_from + 临时 B 树，
// 生产 60ms（to_name 那边已有 idx_tasks_to_created，1.5ms）。补对称的一条。
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_from_created ON tasks(from_name, created_at, task_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_nodes_network ON nodes(network_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_nodes_created_by_node ON nodes(network_id, created_by_node_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_nodes_created_by_grant ON nodes(network_id, created_by_grant_by)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_network ON inbox(network_id)"); } catch {}
// #5614 —— `GET /api/messages`（App 回复未读 / 通知每 10 s 读一次，limit=300）是 2026-11-26 生产停顿窗口里
// 耗时第一的路由（单次 ~650ms，5–9 秒停顿里出现 4–8 次）。原因：只有上面的单列索引，
// `WHERE network_id IN (…) AND created_at >= ? ORDER BY created_at DESC LIMIT n` 要把该网络**全部** inbox 行
// （生产约 9 万）取出来再建临时 B 树排序 —— 生产只读副本实测整读 7 天 622ms，增量（2 分钟）也要 139ms。
// 加 (network_id, created_at) 复合索引后按范围倒序直接取前 n 条：同规模合成库整读 105ms → 0.6ms、增量 33ms → 0.01ms，
// 计划里不再有 TEMP B-TREE。只加索引、不改查询；普通复合索引，PostgreSQL 上同样的 DDL 也成立。
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_network_created ON inbox(network_id, created_at)"); } catch {}
// #6409 —— 受限成员调用 `GET /api/messages` 时，原本 `addOwnTrafficScope` 的跨列 OR 会迫使 SQLite 倒扫
// idx_inbox_network_created 全网 11.2 万行 inbox（现网连续两天触发 2.5s 事件循环停顿）。
// 补齐 (network_id, session_name, created_at DESC) 与 (network_id, from_session, created_at DESC) 两条
// 复合索引，配合 /api/messages 拆分为两条有界单向查询（SQLite 与 PostgreSQL 均原生兼容）。
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_network_session_created ON inbox(network_id, session_name, created_at DESC)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_network_from_created ON inbox(network_id, from_session, created_at DESC)"); } catch {}
// #6423 —— Hub 0.9.10 上线后，`GET /api/messages?scope=user` 中按 from_session 聚合 inbox 未读的查询
// `WHERE session_name = ?1 AND acked = 0 AND type IN ('reply','task','message') AND network_id = ?2 GROUP BY from_session`
// 被 SQLite 规划器误选 idx_inbox_network_from_created(network_id=?) 以规避 TEMP B-TREE，导致每次请求
// 扫描全网 11.2 万+ 行 inbox（单次 ~300ms、并发触发 2.4s–15s 事件循环卡顿）。
// 补齐覆盖复合索引 (session_name, acked, network_id, from_session, type)：
// 单网络 / 多网络 / 管理员查询均走 COVERING INDEX 零回表，单网络直接有序 GROUP BY 消除 TEMP B-TREE，
// 且不触发部分索引对 #6409 `from_session` 计数查询的全索引 SCAN（SQLite/PG 均原生兼容）。
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_pending_session_net_from ON inbox(session_name, acked, network_id, from_session, type)"); } catch {}
// 2026-11-27 —— .304 上线后剩下的停顿：02:00 那一串里 `GET /api/messages?limit=gt150` 单次仍 0.66–1.4 秒。
// 生产只读实测：带网络过滤的形状走上面的复合索引 3.3ms，但**不带网络过滤**的（Hub 管理员 / 跨网络令牌看全部）
// 没有 inbox(created_at) 索引 ⇒ SCAN inbox + TEMP B-TREE，587ms。补单列时间索引后按时间倒序直接取前 n 条。
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_created ON inbox(created_at)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_task_events_network ON task_events(network_id)"); } catch {}
// #6394 —— `GET /api/task_events?limit=le150` 在 2026-12-17 生产 Hub 0.9.9 触发单次 11,895ms 事件循环停顿。
// 原因：仅有单列 idx_task_events_network(network_id)，单网络查询
// `WHERE network_id = ? ORDER BY created_at DESC LIMIT n` 需全扫该网络全部 32.6 万行再建临时 B 树排序。
// 补齐 (network_id, created_at DESC) 复合索引后可直接按索引顺序取前 n 条，消除 TEMP B-TREE（SQLite/PG 均兼容）。
try { db.exec("CREATE INDEX IF NOT EXISTS idx_task_events_network_created ON task_events(network_id, created_at DESC)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_completions_network ON completions(network_id)"); } catch {}

// ── Task lineage: parent_task_id for auto-chaining sub-task replies up the chain.
// When 主编 (child) replies to a task that 指挥室 sent on behalf of admin, we want
// admin to see the answer even if 指挥室's own session has died. The hub forwards
// the reply up the chain via parent_task_id.
try { db.exec("ALTER TABLE tasks ADD COLUMN parent_task_id TEXT"); } catch {}
try { db.exec("ALTER TABLE tasks ADD COLUMN meta_json TEXT"); } catch {}
// #6407 — 受限成员 / 私信 / 群聊附件鉴权只关心含 `"file_id"` 的极少量行（生产实测 tasks 3.7%、
// inbox 1.5%、user_inbox 1.3%）。部分索引由数据库自动维护、零双写漂移，让鉴权查询跳过 96–99%
// 无附件行，消除并发拉图时因全表 LIKE 扫描导致的 3s+ 事件循环卡顿。SQLite 用 instr()、PG 用
// 同语义 IMMUTABLE 的 strpos()，共用同一谓词函数确保 DDL 与查询条件逐字一致。
export function metaJsonHasFileIdSql(col = "meta_json"): string {
  return db.dialect === "postgres"
    ? `strpos(${col}, '"file_id"') > 0`
    : `instr(${col}, '"file_id"') > 0`;
}
// #110 — 兼容 Agent 仅在回复正文（tasks.result）贴出文件下载路径而未写 reply_attachments 的存量历史行：
// 仅索引含 `/api/files/` 的极少量行，SQLite/PG 双栈共用同一谓词函数确保 DDL 与查询条件逐字一致。
export function textHasApiFileRefSql(col = "result"): string {
  return db.dialect === "postgres"
    ? `strpos(${col}, '/api/files/') > 0`
    : `instr(${col}, '/api/files/') > 0`;
}
const hasFileIdPredicate = metaJsonHasFileIdSql();
const hasApiFileRefResultPredicate = textHasApiFileRefSql("result");
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_network_has_file ON tasks(network_id, created_at DESC) WHERE ${hasFileIdPredicate}`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_network_result_has_file ON tasks(network_id, created_at DESC) WHERE ${hasApiFileRefResultPredicate}`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_inbox_network_has_file ON inbox(network_id, created_at DESC) WHERE ${hasFileIdPredicate}`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_user_inbox_network_has_file ON user_inbox(network_id, user_id) WHERE ${hasFileIdPredicate}`); } catch {}
// #520 — two monotonic evidence levels for this exact task:
// runtime_submitted_at means agent-node handed the body to the vendor runtime;
// consumed_at requires an attributable turn-start/first-activity signal.
// Both stay separate from delivered_at (enqueue), acked (process receipt), and
// started_at (legacy report_status/content matching). Old binaries ignore them.
try { db.exec("ALTER TABLE tasks ADD COLUMN runtime_submitted_at TEXT"); } catch {}
try { db.exec("ALTER TABLE tasks ADD COLUMN consumed_at TEXT"); } catch {}
// #1113: exact original-turn activity. NULL keeps the old execution-clock fallback.
try { db.exec("ALTER TABLE tasks ADD COLUMN last_activity_at TEXT"); } catch {}
// Exact vendor-runtime boundary for SideThread-capable clients. These values
// are written only by the token-bound target node after attributable runtime
// evidence; the Hub never derives them from task text or caller input.
try { db.exec("ALTER TABLE tasks ADD COLUMN thread_id TEXT"); } catch {}
try { db.exec("ALTER TABLE tasks ADD COLUMN turn_id TEXT"); } catch {}

// #6515. Range-scan only recently active open tasks even with years of legacy
// ACKs. The optional execution projection uses this exact partial predicate.
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_open_activity ON tasks(
  network_id, coalesce(last_activity_at, consumed_at, runtime_submitted_at, started_at, delivered_at, created_at) DESC, task_id
) WHERE completed_at IS NULL AND status IN ('created', 'delivered', 'acked', 'running')`); } catch {}
// #6645. Node-scoped terminal lookback for GET /api/nodes/:nodeId/call-queue (SQLite + PG).
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_to_node_created ON tasks(to_node_id, created_at DESC)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_from_node_created ON tasks(from_node_id, created_at DESC)"); } catch {}

// One bounded queue snapshot per task. Delivery <-> attempt correlation stays private,
// including on older SELECT * task readers. Retries reserve their own delivery slot.
db.exec(`
  CREATE TABLE IF NOT EXISTS task_queue_receipts (
    task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
    inbox_id TEXT NOT NULL,
    ticket TEXT,
    phase_no INTEGER NOT NULL,
    budget_ms INTEGER NOT NULL,
    snapshot TEXT,
    auto_redeliver_count INTEGER NOT NULL DEFAULT 0,
    awaiting_idle_redeliver INTEGER NOT NULL DEFAULT 0
  );
`);
try { db.exec("ALTER TABLE task_queue_receipts ADD COLUMN auto_redeliver_count INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE task_queue_receipts ADD COLUMN awaiting_idle_redeliver INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_task_queue_receipts_awaiting_idle ON task_queue_receipts(awaiting_idle_redeliver) WHERE awaiting_idle_redeliver = 1"); } catch {}

// #5379 Phase 1 — monotonic priority-front jump rank (SQLite REAL / PG DOUBLE PRECISION).
// NULL means normal queue; non-NULL rows sort ahead of priority='high' in DESC order.
try { db.exec("ALTER TABLE inbox ADD COLUMN front_rank REAL"); } catch {}
try { db.exec("ALTER TABLE inbox ADD COLUMN front_request_id TEXT"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_inbox_pending_front ON inbox(session_name, front_rank DESC) WHERE acked = 0 AND front_rank IS NOT NULL"); } catch {}

// Board #710 — a result that arrives after the task is already terminal is
// evidence about that exact runtime turn, not a second task transition. Keep
// it in an additive table: old clients and old Hub code continue to read the
// tasks row unchanged, while new detail readers can project `late_replies`.
db.exec(`
  CREATE TABLE IF NOT EXISTS task_late_replies (
    late_reply_id TEXT PRIMARY KEY,
    inbox_id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL,
    network_id TEXT,
    from_node_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('replied','failed','cancelled')),
    result TEXT NOT NULL,
    meta_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (task_id, thread_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS idx_task_late_replies_task_time
    ON task_late_replies(task_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_task_late_replies_network
    ON task_late_replies(network_id, created_at);
`);

// #1181 durable outbound terminal cursor.  A task's created_at cannot be used
// as a recovery watermark because an old task may become terminal after newer
// tasks.  Record terminal transitions in their own monotonically increasing
// journal instead.  The journal is append-only for a logical task; retry keeps
// the existing task identity and therefore the same idempotency domain.
db.exec(`
  CREATE TABLE IF NOT EXISTS task_terminal_events (
    terminal_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL UNIQUE,
    network_id TEXT,
    from_node_id TEXT,
    completed_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_task_terminal_events_sender_seq
    ON task_terminal_events(network_id, from_node_id, terminal_seq);
`);
if (db.dialect === "sqlite") {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS tasks_terminal_event_insert
    AFTER INSERT ON tasks
    WHEN NEW.status IN ('replied', 'failed', 'cancelled', 'expired')
    BEGIN
      INSERT OR IGNORE INTO task_terminal_events (task_id, network_id, from_node_id, completed_at)
      VALUES (NEW.task_id, NEW.network_id, NEW.from_node_id, COALESCE(NEW.completed_at, datetime('now')));
    END;
    CREATE TRIGGER IF NOT EXISTS tasks_terminal_event_update
    AFTER UPDATE OF status ON tasks
    WHEN NEW.status IN ('replied', 'failed', 'cancelled', 'expired')
      AND OLD.status NOT IN ('replied', 'failed', 'cancelled', 'expired')
    BEGIN
      INSERT OR IGNORE INTO task_terminal_events (task_id, network_id, from_node_id, completed_at)
      VALUES (NEW.task_id, NEW.network_id, NEW.from_node_id, COALESCE(NEW.completed_at, datetime('now')));
    END;
  `);
  // #2664 —— 回填本身挪到 runDeferredBootBackfills()（启动后再跑）。这里只留触发器定义：
  // 触发器负责**新**行的写入，回填只修历史缺口，不该占启动的关键路径。
} else {
  db.exec(`
    CREATE OR REPLACE FUNCTION record_task_terminal_event() RETURNS trigger AS $$
    BEGIN
      IF NEW.status IN ('replied', 'failed', 'cancelled', 'expired')
         AND (TG_OP = 'INSERT' OR OLD.status NOT IN ('replied', 'failed', 'cancelled', 'expired')) THEN
        INSERT INTO task_terminal_events (task_id, network_id, from_node_id, completed_at)
        VALUES (NEW.task_id, NEW.network_id, NEW.from_node_id, COALESCE(NEW.completed_at, datetime('now')))
        ON CONFLICT (task_id) DO NOTHING;
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS tasks_terminal_event_insert ON tasks;
    DROP TRIGGER IF EXISTS tasks_terminal_event_update ON tasks;
    CREATE TRIGGER tasks_terminal_event_insert AFTER INSERT ON tasks
      FOR EACH ROW EXECUTE FUNCTION record_task_terminal_event();
    CREATE TRIGGER tasks_terminal_event_update AFTER UPDATE OF status ON tasks
      FOR EACH ROW EXECUTE FUNCTION record_task_terminal_event();
    INSERT INTO task_terminal_events (task_id, network_id, from_node_id, completed_at)
    SELECT task_id, network_id, from_node_id, COALESCE(completed_at, created_at)
      FROM tasks WHERE status IN ('replied', 'failed', 'cancelled', 'expired')
    ON CONFLICT (task_id) DO NOTHING;
  `);
}

// ── Hub scheduled tasks ──────────────────────────────────────────────
// Scheduling is a Hub concern: clients manage these rows, while agents only
// receive the ordinary inbox/tasks rows produced for each occurrence.  Keep
// the occurrence table separate so retries, skips and failures remain
// auditable without overloading the task lifecycle.
db.exec(`
  CREATE TABLE IF NOT EXISTS scheduled_tasks (
    schedule_id      TEXT PRIMARY KEY,
    network_id       TEXT NOT NULL,
    created_by       TEXT,
    name             TEXT NOT NULL,
    target_node_id   TEXT NOT NULL,
    target_alias     TEXT NOT NULL,
    task_content     TEXT NOT NULL,
    priority         TEXT NOT NULL DEFAULT 'normal',
    schedule_type    TEXT NOT NULL,
    schedule_json    TEXT NOT NULL,
    timezone         TEXT NOT NULL DEFAULT 'UTC',
    overlap_policy   TEXT NOT NULL DEFAULT 'skip',
    misfire_policy   TEXT NOT NULL DEFAULT 'catch_up_once',
    status           TEXT NOT NULL DEFAULT 'active',
    next_run_at      TEXT,
    last_run_at      TEXT,
    revision         INTEGER NOT NULL DEFAULT 1,
    created_at       TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
    ON scheduled_tasks(status, next_run_at);
  CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_network
    ON scheduled_tasks(network_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_target
    ON scheduled_tasks(network_id, target_node_id);

  CREATE TABLE IF NOT EXISTS scheduled_task_runs (
    run_id           TEXT PRIMARY KEY,
    schedule_id      TEXT NOT NULL,
    network_id       TEXT NOT NULL,
    scheduled_for    TEXT NOT NULL,
    task_id          TEXT,
    status           TEXT NOT NULL,
    error_code       TEXT,
    error_message    TEXT,
    created_at       TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at     TEXT,
    UNIQUE(schedule_id, scheduled_for)
  );

  CREATE INDEX IF NOT EXISTS idx_scheduled_runs_schedule
    ON scheduled_task_runs(schedule_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_scheduled_runs_network
    ON scheduled_task_runs(network_id, created_at DESC);
`);
// #1278 — opt-in state. Existing schedules remain disabled.
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN no_change_backoff INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN backoff_streak INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN backoff_effective_seconds INTEGER"); } catch {}
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN backoff_last_run_id TEXT"); } catch {}
try { db.exec("ALTER TABLE scheduled_task_runs ADD COLUMN backoff_excluded INTEGER NOT NULL DEFAULT 0"); } catch {}
// #1279 — opt-in requirement event policy/cursor; old plans stay disabled.
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN requirement_wake_json TEXT"); } catch {}
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN requirement_wake_cursor INTEGER NOT NULL DEFAULT 0"); } catch {}
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN requirement_wake_last_event_id INTEGER"); } catch {}
// #1274 — explicit successful-work signal and dispatch revision, separate
// from lifecycle. NULL is unknown for legacy runs; rollback ignores columns.
try { db.exec("ALTER TABLE scheduled_task_runs ADD COLUMN work_outcome TEXT"); } catch {}
try { db.exec("ALTER TABLE scheduled_task_runs ADD COLUMN schedule_revision INTEGER"); } catch {}
try { db.exec("ALTER TABLE scheduled_task_runs ADD COLUMN work_outcome_node_id TEXT"); } catch {}
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN misfire_policy TEXT NOT NULL DEFAULT 'catch_up_once'"); } catch {}
// Skipped runs (overlap_policy=skip) name the open task that blocked them and
// whether the node had ever picked it up: not_received | in_progress.
try { db.exec("ALTER TABLE scheduled_task_runs ADD COLUMN blocked_by_task_id TEXT"); } catch {}
try { db.exec("ALTER TABLE scheduled_task_runs ADD COLUMN blocked_by_state TEXT"); } catch {}
// Board #733 — schedules an Agent created over MCP name the creating node. NULL = created by a person
// (REST / Dashboard) or a row from before this column; old rows keep NULL and old code never reads it.
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN created_by_node_id TEXT"); } catch {}

try { db.exec(`CREATE TABLE IF NOT EXISTS scheduled_task_watchers (
  schedule_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (schedule_id, user_id)
)`); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_scheduled_task_watchers_user ON scheduled_task_watchers(user_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_creator_node ON scheduled_tasks(network_id, created_by_node_id)"); } catch {}
// #523 — consecutive-failure alert bookkeeping (scheduled-failures.ts). Additive and nullable:
// an older Hub never reads them, so rolling back is safe. failure_alert_at = ISO time of the last
// alert; failure_alert_key = the last successful run_id at that moment ('' = none yet), so a
// success in between re-arms the alert.
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN failure_alert_at TEXT"); } catch {}
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN failure_alert_key TEXT"); } catch {}
// Board #757 — one warning per continuous target-offline episode. The scheduler
// clears this as soon as the target session is online again; older Hubs ignore it.
try { db.exec("ALTER TABLE scheduled_tasks ADD COLUMN offline_alert_at TEXT"); } catch {}

// RFC-036 / B4 — owner-authorized edits of node-host managed schedules.
// This is intentionally separate from Hub scheduled_tasks: these rows are
// one-shot control intents consumed by the exact token-bound node. The partial
// unique index makes the single-flight promise survive multiple Hub workers.
db.exec(`
  CREATE TABLE IF NOT EXISTS external_schedule_edits (
    intent_id          TEXT PRIMARY KEY,
    network_id         TEXT NOT NULL,
    node_id            TEXT NOT NULL,
    schedule_id        TEXT NOT NULL,
    base_revision      INTEGER NOT NULL,
    patch_json         TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'pending',
    expires_at         INTEGER NOT NULL,
    created_at         INTEGER NOT NULL,
    delivered_at       INTEGER,
    acked_at           INTEGER,
    created_by_user    TEXT NOT NULL,
    created_by_token   TEXT NOT NULL,
    consumed_by_token  TEXT,
    result_revision    INTEGER,
    error_code         TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_external_schedule_edits_node
    ON external_schedule_edits(network_id, node_id, status, created_at);
  CREATE INDEX IF NOT EXISTS idx_external_schedule_edits_owner
    ON external_schedule_edits(created_by_user, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_external_schedule_edits_singleflight
    ON external_schedule_edits(node_id, schedule_id)
    WHERE status IN ('pending', 'delivered');
`);
try { db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id)"); } catch {}

// Helpers
export function uuidv4(): string {
  return crypto.randomUUID();
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

// ──────────────────────────────────────────────────────────────────
// Round-6 A1 — Password hashing: salted scrypt with lazy migration
//
// Format: `scrypt$<N>$<salt-b64>$<hash-b64>`
//   N        = log2(cost). E.g. 14 → 2^14 = 16384 (~50ms on modern hw).
//   salt-b64 = base64 of 16 random bytes.
//   hash-b64 = base64 of 64-byte scrypt output.
//
// Why scrypt: Node built-in crypto.scryptSync — zero new deps.
//   Memory-hard, ASIC-resistant. Better than bcrypt under modern GPU
//   attack. argon2id would be marginally better but pulls a native
//   dep (argon2 npm package) we don't want on the hub.
//
// Why "$" delimiter: legacy hashes are bare hex (0-9a-f only). Any
//   "$" in stored hash means new format. Trivial detect with zero
//   false-positives.
//
// Lazy migration:
//   - register/bootstrap/changePassword/resetUserPassword always
//     write the new format.
//   - login + changePassword (old-verify) accept BOTH formats.
//   - on successful login against a legacy hash, the caller rehashes
//     in place. Zero downtime, no forced password change.
//
// See feedback_assume_unit_before_threshold.md: explicit-set
// crypto parameters; don't rely on library defaults.
// ──────────────────────────────────────────────────────────────────

import { scryptSync, randomBytes, timingSafeEqual } from "node:crypto";

// Default cost parameter (N = 2^14 = 16384). Tunable via env for
// test suites that don't want to spend ~50ms per scrypt call.
//   N=10 → 2^10 = 1024 iter, ~5ms (test-only)
//   N=14 → 2^14 = 16384 iter, ~50ms (production)
//   N=15 → 2^15 = 32768 iter, ~100ms (if hw improves and ops want headroom)
const DEFAULT_SCRYPT_N = 14;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;
// Bun's scrypt defaults maxmem to ~32 MiB which is too tight for
// N ≥ 14 (128 * r * 2^N = ~16 MiB at r=8, N=14; default has no
// headroom for the internal buffers). Set explicitly so a higher-N
// upgrade later doesn't suddenly throw at runtime.
const SCRYPT_MAXMEM = 128 * 1024 * 1024; // 128 MiB

function getScryptN(): number {
  const raw = process.env.COMMHUB_SCRYPT_N;
  if (!raw) return DEFAULT_SCRYPT_N;
  const n = parseInt(raw, 10);
  // Bound: 8 (way-too-weak, only for unit tests) — 20 (DoS risk).
  if (!Number.isFinite(n) || n < 8 || n > 20) return DEFAULT_SCRYPT_N;
  return n;
}

export function hashPassword(plain: string): string {
  const N = getScryptN();
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const hash = scryptSync(plain, salt, SCRYPT_KEYLEN, {
    N: 1 << N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${N}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

/**
 * Verify a plaintext password against the stored hash. Accepts BOTH
 * the new scrypt format and the legacy bare-hex SHA-256 format
 * (back-compat for pre-A1 deployments).
 *
 * Returns:
 *   ok           — true iff the password matches.
 *   needsRehash  — true iff the stored hash was legacy format AND the
 *                  password matched. The caller MUST rehash and write
 *                  the new format back to disk so the legacy hash
 *                  stops existing. Returned false for already-new
 *                  hashes (no rehash needed even on N upgrade —
 *                  follow-up if/when we bump default N).
 */
export function verifyPassword(plain: string, stored: string): { ok: boolean; needsRehash: boolean } {
  // Format detection: new format always contains "$". Legacy bare
  // sha256 hex never does (0-9a-f only).
  if (stored.includes("$")) {
    const parts = stored.split("$");
    if (parts.length !== 4 || parts[0] !== "scrypt") {
      // Unknown new-style scheme — be conservative, reject.
      return { ok: false, needsRehash: false };
    }
    const N = parseInt(parts[1], 10);
    if (!Number.isFinite(N) || N < 8 || N > 20) return { ok: false, needsRehash: false };
    let saltBuf: Buffer;
    let expectedBuf: Buffer;
    try {
      saltBuf = Buffer.from(parts[2], "base64");
      expectedBuf = Buffer.from(parts[3], "base64");
    } catch {
      return { ok: false, needsRehash: false };
    }
    if (expectedBuf.length === 0) return { ok: false, needsRehash: false };
    let actualBuf: Buffer;
    try {
      actualBuf = scryptSync(plain, saltBuf, expectedBuf.length, {
        N: 1 << N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        maxmem: SCRYPT_MAXMEM,
      });
    } catch {
      return { ok: false, needsRehash: false };
    }
    // timingSafeEqual requires equal-length buffers; we sized actual
    // to expected.length above so this is safe.
    const ok = timingSafeEqual(actualBuf, expectedBuf);
    return { ok, needsRehash: false };
  }

  // Legacy bare-hex SHA-256 format (pre-A1).
  const legacy = new Bun.CryptoHasher("sha256").update(`anet:${plain}`).digest("hex");
  // Use timingSafeEqual on byte buffers (hex strings would be
  // compared via JS === which is variable-time on first-differing
  // char — the timing leak is tiny for fixed-format hex but pin the
  // habit). Both are exactly 64 hex chars when sha256 produced.
  if (stored.length !== legacy.length) {
    // Length mismatch is itself indistinguishable from a parse miss
    // — but we still pay the scrypt to keep this branch's timing
    // peer to the verify branches below.
    burnEqualTimeScrypt(plain);
    return { ok: false, needsRehash: false };
  }
  let ok = false;
  try {
    ok = timingSafeEqual(Buffer.from(stored, "hex"), Buffer.from(legacy, "hex"));
  } catch {
    burnEqualTimeScrypt(plain);
    return { ok: false, needsRehash: false };
  }
  // Timing-oracle close (round-6 round-2 — independent reviewer flag):
  // legacy-OK   path callers (auth.ts:login) do `hashPassword(password)`
  //             immediately after to rehash → one scrypt cost on top of
  //             this function's return. ~50ms.
  // legacy-WRONG path callers reject and return → ZERO additional cost.
  //
  // That asymmetry leaks "is this user on the legacy hash" via wall-
  // clock difference (sub-ms wrong vs ~50ms ok). To close it, burn an
  // equal-time scrypt on the wrong-password branch too. Now both
  // legacy paths cost SHA-256 + one scrypt, matching new-format paths
  // and the missing-user dummy-scrypt path.
  if (!ok) {
    burnEqualTimeScrypt(plain);
  }
  return { ok, needsRehash: ok };
}

// Round-6 round-2 hardening — throwaway scrypt to equalize timing on
// failure paths. Burns the same wall-clock cost as a real
// hashPassword() call. Result discarded; salt is a fresh random so
// the work is real (not optimised away). Cost ~N=14 → 50ms,
// COMMHUB_SCRYPT_N controlled like the real path.
function burnEqualTimeScrypt(plain: string): void {
  try {
    const N = getScryptN();
    scryptSync(plain, randomBytes(SCRYPT_SALT_BYTES), SCRYPT_KEYLEN, {
      N: 1 << N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });
  } catch {
    // Even on failure to scrypt (shouldn't happen), don't surface —
    // this is a timing pacer, not a correctness path.
  }
}

export function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

export function generateToken(): string {
  return `atok_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function generateUserToken(): string {
  return `utok_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function generateNetworkToken(): string {
  return `ntok_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function logAudit(userId: string | null, username: string | null, action: string, targetType?: string, targetId?: string, detail?: string, ip?: string, networkId?: string) {
  try {
    db.run(
      "INSERT INTO audit_log (user_id, username, action, target_type, target_id, detail, ip, network_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
      [userId, username, action, targetType ?? null, targetId ?? null, detail ?? null, ip ?? null, networkId ?? null]
    );
  } catch {}
}

// #1896/#1879: lineage carries notices, not ownership of a parent's reply.
// Only a successful direct handoff may finish the current parent's attempt.
// Read the dispatch copy, never reply metadata. A retry without a handoff
// record falls back to a notice, as do malformed or untrusted metadata.
// Both lookups must agree even for deliveries within the same second.
// The handoff CAS uses the same ordering over both tasks. A later delivery
// of either task invalidates the previously read child transport.
function latestTaskDeliveryId(taskParams: "?1" | "?2, ?7") {
  return `SELECT id FROM inbox WHERE task_id IN (${taskParams}) AND type = 'task'
          ORDER BY rowid DESC LIMIT 1`;
}
type ChildDispatch = { transport_id: string; network_id: string | null; meta_json: string | null };
function childDispatch(taskId: string) {
  const row = db.get<ChildDispatch>(
    `SELECT id AS transport_id, network_id, meta_json FROM inbox
       WHERE id = (${latestTaskDeliveryId("?1")})`,
    taskId,
  );
  let meta: Record<string, unknown> | undefined;
  if (row?.meta_json) {
    try {
      const raw = JSON.parse(row.meta_json);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) meta = raw;
    } catch {}
  }
  return { row, meta };
}

/**
 * Auto-chain a sub-task reply up to the parent task lineage.
 *
 * `callerNetId` (round5 F2 fix): the network the *caller* (send_reply
 * / report_completion) is operating in. When supplied, the chain
 * refuses to traverse into a parent whose `network_id` doesn't match —
 * blocks cross-tenant write where network B replies to a task they've
 * named as parent but which actually lives in network A.
 *
 * Callers that legitimately need the legacy network-blind behavior
 * (e.g. server-internal bookkeeping that doesn't have a tenant
 * context) can omit `callerNetId`, but every MCP tool path MUST
 * supply it.
 *
 * Returns `{ chained, stoppedReason? }` so the caller can gate its
 * follow-up SSE push on whether the chain actually wrote (round-2
 * fix per #275 follow-up, 通信牛 catch): even when the WRITE was
 * refused, callers were still running `SELECT parent.from_name;
 * pushEvent(parent.from_name, { parent_task_id }, callerNetId)` —
 * leaking the foreign parent's task_id into the caller's network
 * via the SSE payload. Now the caller checks `result.chained` before
 * pushing the chained_reply event.
 */
export type ChainReplyResult = {
  /** True iff this call recorded at least one upstream notification.
   *  When false, callers MUST NOT push SSE events for parent
   *  listeners — the chain would otherwise leak the foreign parent's
   *  identifiers into the caller's network. */
  chained: boolean;
  /** Optional reason the chain stopped short. Today the only enforced
   *  reason is `cross_network`; future reasons (max-depth, parent-
   *  archived, etc.) can land here without breaking callers. */
  stoppedReason?: "cross_network";
};

export function chainReplyToParent(
  childTaskId: string,
  replyText: string,
  replyStatus: "replied" | "failed" | "cancelled" = "replied",
  maxDepth = 5,
  callerNetId?: string | null,
): ChainReplyResult {
  // Node-TMAI#4 (E/F): bind the ORIGIN of the result once, up front.
  //
  // The walk below climbs from the child towards the root, so the loop
  // variable is the CURRENT HOP's child and it changes on every iteration.
  // That is hop identity, not result identity. Conflating the two was the
  // defect this key used to carry: keying the de-dup index on the loop
  // variable let a descendant's upward notice burn an intermediate task's
  // key, so that task's own later completion looked like a "replay" and was
  // silently dropped (grandparent <- parent <- leaf, then the parent
  // finishes for real => 0 notices). Three notions are now kept apart:
  //
  //   * originChildId / originAlias / originReply — the ONE task whose
  //     result this call carries; fixed for the whole walk.
  //   * originStamp — the DELIVERY of that result (its terminal
  //     transition), kept only as a human-readable audit value.
  //   * attemptKey — the ATTEMPT that produced the result: the inbox
  //     transport row that queued it. See the block below for why the
  //     delivery stamp alone is not usable as the key.
  //   * hopKind — "completion" (the origin's own result reaching its
  //     direct parent) vs "descendant" (a forwarded notice at a higher
  //     ancestor). The two can never share a de-dup slot.
  const origin = db.get<{
    to_name: string;
    completed_at: string | null;
    delivered_at: string | null;
    started_at: string | null;
  }>(
    "SELECT to_name, completed_at, delivered_at, started_at FROM tasks WHERE task_id = ?1",
    childTaskId
  );
  const originChildId = childTaskId;
  const originAlias = origin?.to_name ?? childTaskId.slice(0, 8);
  const originStamp = (origin?.completed_at ?? origin?.delivered_at ?? origin?.started_at ?? "n/a")
    .replace(/[^0-9A-Za-z]/g, "-");
  const originReply = replyText;

  // Node-TMAI#4 (F, round 3): the de-dup key must identify the ATTEMPT, and
  // no delivery timestamp can do that. `completed_at` / `delivered_at` are
  // written with `datetime('now')` — second granularity — so two legitimate
  // attempts of one task_id (the second one created by `retry_task`) can
  // complete inside the same second and carry an identical stamp. The later
  // result then looked like a replay of the earlier one and was swallowed.
  //
  // A retry or a reassign queues a fresh inbox transport row for the same
  // task_id, inside the same transaction as the task reset: `retry_task`
  // first runs `UPDATE tasks SET status='delivered', result=NULL,
  // completed_at=NULL, ...` and only then `INSERT INTO inbox` with a new id;
  // `reassign_task` acks the old row, updates the task, then inserts the new
  // one. db.ts #520 keeps transport-row identity separate from logical task
  // identity for precisely this reason ("runtime evidence/replies survive
  // those redeliveries"). This candidate therefore takes the newest
  // transport row of the task as its attempt identity: it changes on every
  // retry/reassign and survives a re-delivery of the same attempt, and it
  // needs no schema change.
  //
  // That is the identity source THIS CANDIDATE adopts; it is not a verified
  // account of every asynchronous late-reply or retention path, and those
  // are out of scope here. A row that was never dispatched (synthetic or
  // imported) has no transport row and falls back to its delivery stamp,
  // which preserves the old behaviour for those.
  const dispatch = childDispatch(childTaskId);
  const attemptKey = dispatch.row?.transport_id ?? `undispatched-${originStamp}`;

  let currentChildId: string | null = childTaskId;
  let depth = 0;
  let chained = false;
  // Normalize so undefined ("don't enforce") stays distinct from
  // null ("explicit default network"). Caller passes undefined to
  // opt out of the cross-tenant check; null to require the parent
  // also live in the default (null) network.
  const enforce = callerNetId !== undefined;
  const callerNorm = callerNetId ?? null;

  while (currentChildId && depth < maxDepth) {
    depth++;
    // Narrow the loop cursor once. It is the walk position for this hop and
    // nothing else; the result's origin is pinned outside the loop above.
    const hopChildId: string = currentChildId;
    type ChildRow = { parent_task_id: string | null; network_id: string | null; from_node_id: string | null; meta_json: string | null };
    type ParentRow = { meta_json: string | null; task_id: string; from_name: string; to_node_id: string | null; to_name: string; status: string; result: string | null; network_id: string | null };
    const child: ChildRow | null = db.get<ChildRow>(
      "SELECT parent_task_id, network_id, from_node_id, meta_json FROM tasks WHERE task_id = ?1",
      currentChildId
    );
    if (!child?.parent_task_id) return { chained };
    const parent: ParentRow | null = db.get<ParentRow>(
      "SELECT task_id, from_name, to_node_id, to_name, status, result, network_id, meta_json FROM tasks WHERE task_id = ?1",
      child.parent_task_id
    );
    if (!parent) return { chained };
    // Recalled ancestors must not receive auto-chain replies or inbox notices.
    try { if (parent.meta_json && JSON.parse(parent.meta_json)?.recalled === true) return { chained }; }
    catch { /* legacy non-JSON metadata */ }

    // round5 F2 fix: refuse to write into a parent that lives in a
    // different network than the caller. Stops chain-reply being a
    // cross-tenant write primitive. Logs once per attempt so ops can
    // see the rejection in the access log.
    if (enforce) {
      const parentNet = parent.network_id ?? null;
      if (parentNet !== callerNorm) {
        console.log(`[commhub] 🚫 chainReplyToParent cross-network blocked: parent=${parent.task_id.slice(0, 8)} parent-net=${parentNet ?? "null"} caller-net=${callerNorm ?? "null"}`);
        return { chained, stoppedReason: "cross_network" };
      }
    }

    // The origin's own result reaching its direct parent is the "executor
    // completion" notice; anything higher up is a "descendant notice"
    // forwarded on the origin's behalf. They are different events and must
    // never occupy the same de-dup slot.
    const hopKind = depth === 1 ? "completion" : "descendant";
    const childAlias = originAlias;
    const link = depth === 1 ? dispatch : childDispatch(hopChildId);
    // Inference is useful for local history, but unrelated probes must never
    // forward their body or fan out further up an inferred link.
    let inferred = link.meta?.parent_source === "inferred";
    // Retry/reassign transports may lack the original metadata. The task
    // copy can suppress forwarding but can never authorize a handoff.
    if (!link.meta?.parent_source && child.meta_json) {
      try { inferred = JSON.parse(child.meta_json)?.parent_source === "inferred"; } catch {}
    }
    const detail = JSON.stringify({ child_task_id: originChildId, child_alias: childAlias,
      attempt_id: attemptKey, status: replyStatus, hop: hopKind });

    // Node-TMAI#4 (E/F): one ATTEMPT of a child result may be recorded
    // against a parent at most once. The key binds the ORIGIN of the result
    // (not the loop variable), the attempt (its inbox transport row), the
    // parent and the hop kind. A replayed reply therefore cannot fan out
    // into a second audit row and a second notice, while a fresh attempt of
    // the same task (a legal retry) still gets through.
    const recordKey = `auto-chain:${hopKind}:${parent.task_id}:${originChildId}:${attemptKey}`;
    let recorded = false;

    db.transaction(() => {
      // Reserve the notice and its attempt key together. A replay must not
      // enqueue another notification or close a parent that has since retried.
      const inserted = db.run(
        `INSERT INTO task_events (task_id, from_status, to_status, event_type, actor, detail, event_key, network_id)
         SELECT task_id, status, status, 'task.child_result', 'auto-chain-append', ?2, ?3, network_id
           FROM tasks WHERE task_id = ?1
         ON CONFLICT(task_id, event_key) DO NOTHING`,
        [parent.task_id, detail, recordKey],
      );
      if (!inserted.changes || inferred) return;
      recorded = true;

      if (depth === 1 && replyStatus === "replied" && parent.network_id && parent.to_node_id
          && child.from_node_id === parent.to_node_id && child.network_id === parent.network_id
          && link.row?.network_id === parent.network_id && link.meta?.auth_origin === "node"
          && link.meta.parent_source === "explicit" && ["created", "delivered", "acked", "running"].includes(parent.status)) {
        // #690: keep the scheduler's direct executor handoff. The schedule
        // binding comes from storage, never from caller-supplied task meta.
        const scheduled = parent.from_name === "scheduler" &&
          db.all("SELECT run_id FROM scheduled_task_runs WHERE task_id=?1 AND network_id=?2 LIMIT 2",
            parent.task_id, parent.network_id).length === 1;
        if (link.meta.chain === true || (scheduled && link.meta.chain === undefined)) {
          const marker = `[via ${childAlias} 子任务结果]\n${originReply}`;
          const newResult = parent.result ? parent.result + "\n\n" + marker : marker;
          const closed = db.run(
            `UPDATE tasks SET status = 'replied', result = ?1, completed_at = datetime('now')
              WHERE task_id = ?2 AND status = ?3 AND network_id = ?4 AND to_node_id = ?5
                AND ?6 = (${latestTaskDeliveryId("?2, ?7")})`,
            [newResult.slice(0, 8000), parent.task_id, parent.status, parent.network_id, parent.to_node_id,
              link.row.transport_id, childTaskId],
          );
          if (closed.changes) {
            syncScheduledRunForTask(parent.task_id, parent.network_id);
            logTaskEvent(parent.task_id, parent.status, "replied", "auto-chain", detail);
          }
        }
      }

      if (parent.from_name && parent.from_name !== "hub" && parent.from_name !== "api") {
        try {
          const notifyId = `chain_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const notifyNode = db.get<{ node_id: string | null }>(
            "SELECT node_id FROM sessions WHERE alias = ?1 AND COALESCE(network_id, 'default') = COALESCE(?2, 'default') ORDER BY updated_at DESC LIMIT 1",
            [parent.from_name, parent.network_id ?? null]
          );
          db.run(
            `INSERT INTO inbox (id, session_name, node_id, type, priority, content, from_session, in_reply_to, requires_response, network_id)
             VALUES (?1, ?2, ?3, 'reply', 'normal', ?4, ?5, ?6, 'none', ?7)`,
            [notifyId, parent.from_name, notifyNode?.node_id ?? null, `[${childAlias} ${hopKind === "descendant" ? "后代结果转呈" : "子任务完成"}]\n${originReply.slice(0, 4000)}`, parent.to_name, parent.task_id, parent.network_id ?? null]
          );
        } catch {}
      }
    });

    // Only the direct parent unlocks the caller's SSE. A newly linked higher
    // ancestor cannot re-emit a duplicate notice for the direct parent.
    if (recorded && depth === 1) chained = true;

    // Recurse up the chain. Only the HOP cursor advances: the origin and
    // its delivery stay pinned, so no hop can absorb another's identity
    // and each notice carries the origin reply once instead of nesting
    // every ancestor's copy of it.
    if (inferred) break;
    currentChildId = parent.task_id;
  }
  return { chained };
}

const SCHEDULED_RUN_TERMINAL_STATUSES = new Set(["replied", "failed", "cancelled", "expired"]);

// #523 — called after a run row is closed by its task's terminal state. Registered by
// scheduled-failures.ts (a hook, not an import: that module depends on db.ts). Never throws.
type ScheduledRunTerminalHook = (scheduleId: string, status: string) => void;
let scheduledRunTerminalHook: ScheduledRunTerminalHook | null = null;
export function setScheduledRunTerminalHook(fn: ScheduledRunTerminalHook | null): void { scheduledRunTerminalHook = fn; }
function fireScheduledRunTerminalHook(scheduleId: string, status: string): void {
  if (!scheduledRunTerminalHook) return;
  try { scheduledRunTerminalHook(scheduleId, status); } catch (e: any) {
    console.error(`[scheduled-tasks] run terminal hook failed schedule=${scheduleId}: ${e?.message || e}`);
  }
}

type ScheduledTaskLifecycleRow = {
  task_id: string;
  network_id: string | null;
  status: string;
  completed_at: string | null;
  result: string | null;
};

type ScheduledTaskBinding = { run_id: string; schedule_id: string };

/**
 * Mirror an exact scheduler-created task's lifecycle into its run row.
 *
 * The status is always read back from `tasks`; callers cannot supply one.
 * The scheduler's storage binding is the four-part tuple
 * (run_id, schedule_id, task_id, network_id). It is read from
 * `scheduled_task_runs`, not caller-controlled task metadata (which may also
 * legitimately be replaced by reply attachment metadata).
 *
 * Terminal states close the run. `retry_task` calls this after resetting the
 * same logical task_id to delivered, which deliberately reopens that run so
 * the history reflects the current retry rather than the first failed attempt.
 */
export function syncScheduledRunForTask(taskId: string, expectedNetworkId?: string | null): { matched: boolean; status?: string } {
  return db.transaction(() => syncScheduledRunForTaskInTransaction(taskId, expectedNetworkId));
}

function syncScheduledRunForTaskInTransaction(taskId: string, expectedNetworkId?: string | null): { matched: boolean; status?: string } {
  const task = db.get<ScheduledTaskLifecycleRow>(
    `SELECT task_id, network_id, status, completed_at, result
       FROM tasks
      WHERE task_id = ?1
        AND (CAST(?2 AS TEXT) IS NULL OR network_id = ?2)`,
    taskId,
    expectedNetworkId ?? null,
  );
  if (!task?.network_id) return { matched: false };
  const bindings = db.all<ScheduledTaskBinding>(
    `SELECT run_id, schedule_id FROM scheduled_task_runs
      WHERE task_id = ?1 AND network_id = ?2`,
    task.task_id,
    task.network_id,
  );
  // One task belongs to at most one scheduled occurrence. Fail closed if a
  // corrupt/legacy database violates that invariant rather than fanning one
  // lifecycle transition into multiple runs.
  if (bindings.length !== 1) return { matched: false };
  const binding = bindings[0];

  if (SCHEDULED_RUN_TERMINAL_STATUSES.has(task.status)) {
    const errorCode = scheduledFailureCode(task.status, task.result);
    const updated = db.run(
      `UPDATE scheduled_task_runs
          SET status = ?1,
              error_code = ?2,
              error_message = NULL,
              work_outcome = CASE WHEN ?1 = 'replied' THEN work_outcome ELSE NULL END,
              work_outcome_node_id = CASE WHEN ?1 = 'replied' THEN work_outcome_node_id ELSE NULL END,
              completed_at = COALESCE(?3, datetime('now'))
        WHERE run_id = ?4 AND task_id = ?5 AND network_id = ?6 AND schedule_id = ?7`,
      [task.status, errorCode, task.completed_at, binding.run_id, task.task_id, task.network_id, binding.schedule_id],
    );
    if (updated.changes === 1) {
      refreshScheduledBackoff(binding.schedule_id, task.network_id!);
      fireScheduledRunTerminalHook(binding.schedule_id, task.status);
    }
    return { matched: updated.changes === 1, status: task.status };
  }

  if (task.status === "delivered") {
    const updated = db.run(
      `UPDATE scheduled_task_runs
          SET status = 'delivered', error_code = NULL, error_message = NULL, completed_at = NULL, work_outcome = NULL, work_outcome_node_id = NULL, backoff_excluded = 1
        WHERE run_id = ?1 AND task_id = ?2 AND network_id = ?3 AND schedule_id = ?4`,
      [binding.run_id, task.task_id, task.network_id, binding.schedule_id],
    );
    return { matched: updated.changes === 1, status: task.status };
  }

  return { matched: false };
}

function taskEventTypeForStatus(toStatus: string): string {
  switch (toStatus) {
    case "delivered": return "task.send.delivered";
    case "acked": return "task.ack";
    case "running": return "task.started";
    case "replied": return "task.replied";
    case "expired": return "task.expired";
    case "failed":
    case "cancelled": return "task.failed";
    default: return `task.status.${toStatus}`;
  }
}

export function logTaskEvent(taskId: string, fromStatus: string | null, toStatus: string, actor: string, detail?: string, eventKey?: string) {
  try {
    db.run(
      `INSERT INTO task_events (task_id, from_status, to_status, event_type, event_key, actor, detail, network_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, (SELECT network_id FROM tasks WHERE task_id = ?1))`,
      [taskId, fromStatus, toStatus, taskEventTypeForStatus(toStatus), eventKey ?? null, actor, detail ?? null]
    );
  } catch {}
}

// RFC-039 F3: queries break created_at ties with SQLite's implicit rowid
// (insertion order). PostgreSQL has none, so give these tables a real one.
// #5431: daemon_provider_snapshots (GET/PUT provider routes) and
// session_source_transports (daemon transport poll) also ORDER BY rowid and
// failed on PostgreSQL with "column rowid does not exist".
if (db.dialect === "postgres") {
  for (const table of ["nodes", "user_inbox", "inbox", "daemon_provider_snapshots", "session_source_transports"]) db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS rowid BIGSERIAL`);
}

// #440. Additive only. Legacy clients do not acquire delivery leases.
db.exec(inboxLeaseSchema);

// Board #625: common SQLite/PostgreSQL DDL. Adoption records authority, not processes.
db.exec(`
  CREATE TABLE IF NOT EXISTS node_daemon_bindings (
    request_id TEXT PRIMARY KEY,
    network_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    daemon_node_id TEXT NOT NULL,
    workdir TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','active','refused','revoked')),
    error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_ndb_live_node
    ON node_daemon_bindings(node_id) WHERE status IN ('pending','active');
  CREATE INDEX IF NOT EXISTS idx_ndb_daemon_network
    ON node_daemon_bindings(daemon_node_id,network_id,status);
`);

// #1198 — OS account the node process runs as. Appended at the end of this file
// on purpose: docs/test846 pin line anchors in db.ts, and an in-place insertion
// would drift every anchor below it.
try { db.exec("ALTER TABLE sessions ADD COLUMN os_user TEXT"); } catch {}

// #1474 — env key NAMES the node reports having (JSON array of strings, never
// values). Appended after os_user for the same reason: doc/test anchors pin
// line numbers in this file, so new migrations go at EOF, never in the middle.
try { db.exec("ALTER TABLE sessions ADD COLUMN secret_keys TEXT"); } catch {}

// #1510 — how the node reaches the hub (loopback / https / plain), reported by
// the node itself. Appended at EOF like the other post-1.0 columns so the doc
// and test846 line anchors below it never drift.
try { db.exec("ALTER TABLE sessions ADD COLUMN env_transport TEXT"); } catch {}
// 2026-10-31 —— #3294：节点侧的**字节标识**（与 /health 的 git_commit 同一概念，但对象不同）。
// 只有 version 时，「两个 .169 是不同字节」无法分辨；而 #3178 的批量升级前后都要问这句话。
// 可为 NULL：老节点不报 ⇒ 「没报」与「没有标识」在这一列上同形，所以读侧必须配一个 reason
// （见 /api/nodes 的 build_note）。
try { db.exec("ALTER TABLE sessions ADD COLUMN build_commit TEXT"); } catch {}

// #1510 — hourly count of secret writes that a transport gate WOULD have refused
// (nodes reporting a plain-HTTP hub link). Log-only until an operator decides.
db.exec(`
  CREATE TABLE IF NOT EXISTS env_transport_would_refuse (
    network_id TEXT NOT NULL,
    node_id    TEXT NOT NULL,
    route      TEXT NOT NULL,
    hour       TEXT NOT NULL,
    hits       INTEGER NOT NULL DEFAULT 0,
    sample     TEXT,
    PRIMARY KEY (network_id, node_id, route, hour)
  );
`);

// 组织架构：Agent（节点）**显式**归属部门。
//
// 在这条之前，「某个部门有几个 Agent」只能由「负责人（人）在哪个部门」推出来
// （`/api/networks/:net/departments/:dept/nodes`）。所以没有负责人、或者负责人不在部门树里的
// Agent 只能落进「未归属」——2026-10-19 现网就是 328 个 Agent 全在未归属里，
// 而部门 0 个 Agent。这一列让 Agent 可以被直接放进部门，和人的归属互不覆盖：
// 显式值优先，没有显式值时仍按负责人的部门推断。
try { db.exec("ALTER TABLE nodes ADD COLUMN department_id TEXT"); } catch {}

// #5653 — Network-level managed Voice ASR config (Hub encrypted storage & member key distribution).
// Ciphertext/IV/tag are base64-encoded AES-256-GCM output from vault.ts so
// schema is portable across SQLite and PostgreSQL and strictly isolated from
// node-facing network_secrets. Appended at EOF so earlier line anchors stay fixed.
db.exec(`
  CREATE TABLE IF NOT EXISTS network_voice_configs (
    network_id         TEXT PRIMARY KEY,
    enabled            INTEGER NOT NULL DEFAULT 0,
    provider           TEXT NOT NULL DEFAULT 'doubao',
    auth_mode          TEXT NOT NULL DEFAULT 'api-key',
    app_id             TEXT NOT NULL DEFAULT '',
    endpoint           TEXT NOT NULL DEFAULT '',
    stream_endpoint    TEXT NOT NULL DEFAULT '',
    stream_resource_id TEXT NOT NULL DEFAULT '',
    key_hint           TEXT NOT NULL DEFAULT '',
    ciphertext_b64     TEXT NOT NULL DEFAULT '',
    iv_b64             TEXT NOT NULL DEFAULT '',
    tag_b64            TEXT NOT NULL DEFAULT '',
    updated_at         BIGINT NOT NULL,
    updated_by         TEXT NOT NULL DEFAULT ''
  );
`);
try { db.exec("ALTER TABLE network_voice_configs ADD COLUMN stream_endpoint TEXT NOT NULL DEFAULT ''"); } catch {}
try { db.exec("ALTER TABLE network_voice_configs ADD COLUMN stream_resource_id TEXT NOT NULL DEFAULT ''"); } catch {}

// A voice model holds a reference to an existing credential, never its value.
db.exec(`CREATE TABLE IF NOT EXISTS network_voice_models (
  network_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('asr','tts')),
  revision TEXT NOT NULL,
  settings TEXT NOT NULL,
  PRIMARY KEY(network_id, channel)
)`);

// Keep the deployed asr/tts channel CHECK intact on upgrade and rollback.
// One opt-in realtime binding per network. Never store client secrets here.
db.exec(`CREATE TABLE IF NOT EXISTS network_grok_voice (
  network_id TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  settings TEXT NOT NULL
)`);

// External storage relay config (ModelScope / Aliyun OSS / AWS S3).
// Encrypted at rest via vault.ts (AES-256-GCM) in a dedicated table isolated from
// node-facing network_secrets. Appended at EOF so earlier line anchors stay fixed.
db.exec(`
  CREATE TABLE IF NOT EXISTS network_storage_configs (
    network_id      TEXT PRIMARY KEY,
    enabled         INTEGER NOT NULL DEFAULT 0,
    provider        TEXT NOT NULL DEFAULT 'modelscope',
    endpoint        TEXT NOT NULL DEFAULT '',
    region          TEXT NOT NULL DEFAULT '',
    bucket          TEXT NOT NULL DEFAULT '',
    repo_id         TEXT NOT NULL DEFAULT '',
    repo_type       TEXT NOT NULL DEFAULT 'dataset',
    revision        TEXT NOT NULL DEFAULT 'master',
    prefix          TEXT NOT NULL DEFAULT 'anet-files',
    public_base_url TEXT NOT NULL DEFAULT '',
    max_file_bytes  BIGINT NOT NULL DEFAULT 104857600,
    key_hint        TEXT NOT NULL DEFAULT '',
    ciphertext_b64  TEXT NOT NULL DEFAULT '',
    iv_b64          TEXT NOT NULL DEFAULT '',
    tag_b64         TEXT NOT NULL DEFAULT '',
    updated_at      BIGINT NOT NULL,
    updated_by      TEXT NOT NULL DEFAULT ''
  );
`);

// #6176 — Eliminate scheduled_task_runs event-loop stalls & accelerate single-node /api/nodes lookups.
// Appended at EOF so earlier line anchors in db.ts never drift. Plain composite indexes run identically
// on SQLite and PostgreSQL (via db-adapter.ts).
// - idx_scheduled_runs_sched_net_created_for: satisfies GET /api/scheduled-tasks/:id/runs
//   (WHERE schedule_id=? AND network_id=? ORDER BY created_at DESC, scheduled_for DESC LIMIT n)
//   without falling back to idx_scheduled_runs_network + USE TEMP B-TREE FOR LAST TERM OF ORDER BY.
// - idx_scheduled_runs_sched_status_for: covering index for failureStreak / latestFailure in
//   scheduled-failures.ts (runs on every /runs request & terminal hook).
// - idx_scheduled_runs_task_id: eliminates full-network scans in syncScheduledRunForTask (every task
//   completion/delivery), scheduled-work-outcome, task-expiry-notice, and task-stale-open.
// - idx_nodes_net_alias / idx_ndb_node_created: O(log N) point lookups for GET /api/nodes?alias=... / ?node_id=...
try { db.exec("CREATE INDEX IF NOT EXISTS idx_scheduled_runs_sched_net_created_for ON scheduled_task_runs(schedule_id, network_id, created_at DESC, scheduled_for DESC)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_scheduled_runs_sched_status_for ON scheduled_task_runs(schedule_id, status, scheduled_for DESC, run_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_scheduled_runs_task_id ON scheduled_task_runs(task_id, network_id)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_nodes_net_alias ON nodes(network_id, alias)"); } catch {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_ndb_node_created ON node_daemon_bindings(node_id, created_at DESC, request_id DESC)"); } catch {}

// #6352 (parent #6351 PR 1) — Hub subscription account registry & unified quota overview.
// Appended at EOF so earlier line anchors in db.ts never drift. Pure portable ANSI SQL
// (TEXT + UNIQUE + composite PRIMARY KEY + plain indexes) so SQLite and PostgreSQL
// (via sqliteToPostgres in db-adapter.ts) run the exact same schema.
// Security invariant: ONLY masked display labels and opaque non-secret account keys are
// stored — never plaintext emails, OAuth tokens, API keys, or cookies.
export const HUB_SUBSCRIPTION_ACCOUNTS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS hub_subscription_accounts (
    id               TEXT PRIMARY KEY,
    network_id       TEXT NOT NULL,
    provider         TEXT NOT NULL,
    account_key      TEXT NOT NULL,
    account_label    TEXT NOT NULL DEFAULT '',
    plan_type        TEXT,
    quota_json       TEXT NOT NULL DEFAULT '{}',
    status           TEXT NOT NULL DEFAULT 'unknown',
    first_seen_at    TEXT NOT NULL,
    last_observed_at TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    UNIQUE(network_id, provider, account_key)
  );
  CREATE INDEX IF NOT EXISTS idx_hub_sub_accounts_net_provider
    ON hub_subscription_accounts(network_id, provider, last_observed_at DESC);

  CREATE TABLE IF NOT EXISTS hub_subscription_account_nodes (
    account_id       TEXT NOT NULL,
    node_id          TEXT NOT NULL,
    network_id       TEXT NOT NULL,
    node_alias       TEXT NOT NULL DEFAULT '',
    login_state      TEXT NOT NULL DEFAULT 'unknown',
    last_observed_at TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    PRIMARY KEY (account_id, node_id)
  );
  CREATE INDEX IF NOT EXISTS idx_hub_sub_account_nodes_net_node
    ON hub_subscription_account_nodes(network_id, node_id);
  CREATE INDEX IF NOT EXISTS idx_hub_sub_account_nodes_account
    ON hub_subscription_account_nodes(account_id, last_observed_at DESC);

  CREATE TABLE IF NOT EXISTS hub_subscription_account_deletions (
    network_id  TEXT NOT NULL,
    provider    TEXT NOT NULL,
    account_key TEXT NOT NULL,
    deleted_at  TEXT NOT NULL,
    PRIMARY KEY (network_id, provider, account_key)
  );
`;
export function ensureHubSubscriptionAccountSchema(
  targetDb: { exec: (sql: string) => void } = db,
): void {
  targetDb.exec(HUB_SUBSCRIPTION_ACCOUNTS_SCHEMA_SQL);
}
ensureHubSubscriptionAccountSchema(db);
import { PLAN_SCHEMA_DDL } from "./plan-schema";
db.exec(PLAN_SCHEMA_DDL);

// RFC-044. No identity or peer is provisioned merely by starting the Hub.
export const FEDERATION_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS hub_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    hub_id TEXT NOT NULL UNIQUE, key_id TEXT NOT NULL,
    public_key TEXT NOT NULL, encrypted_private_key TEXT NOT NULL,
    previous_public_key TEXT, previous_key_expires_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS hub_peers (
    peer_hub_id TEXT PRIMARY KEY NOT NULL, peer_name TEXT NOT NULL UNIQUE, management_network_id TEXT,
    base_url TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, key_id TEXT NOT NULL,
    previous_public_key TEXT, previous_key_expires_at INTEGER,
    status TEXT NOT NULL DEFAULT 'suspended' CHECK (status IN ('active','suspended','revoked')),
    requests_per_minute INTEGER NOT NULL DEFAULT 60 CHECK (requests_per_minute > 0)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_hub_peer_key ON hub_peers(public_key);
  CREATE TABLE IF NOT EXISTS federation_routes (
    peer_hub_id TEXT NOT NULL REFERENCES hub_peers(peer_hub_id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
    local_network_id TEXT NOT NULL REFERENCES networks(network_id) ON DELETE CASCADE,
    exposed_aliases TEXT NOT NULL DEFAULT '[]', allowed_senders TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (peer_hub_id, direction, local_network_id)
  );
  CREATE TABLE IF NOT EXISTS federation_deliveries (
    task_id TEXT PRIMARY KEY NOT NULL, peer_id TEXT NOT NULL, network_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
    origin_task_id TEXT NOT NULL, request_hash TEXT NOT NULL, reply_hash TEXT,
    visited TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0, UNIQUE(peer_id, direction, origin_task_id)
  );
  CREATE TABLE IF NOT EXISTS federation_nonces (
    scope TEXT NOT NULL, nonce_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, enrollment TEXT,
    PRIMARY KEY (scope, nonce_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_federation_nonces_expiry ON federation_nonces(expires_at);
`;
db.exec(FEDERATION_SCHEMA_SQL);
// Partial indexes for externalWork() zero-trust guard: keeps both probes O(1)
// instead of scanning node task history or the network-wide inbox table.
// Kept outside FEDERATION_SCHEMA_SQL so minimal standalone federation tests
// without tasks/inbox tables stay self-contained; uses substr() equality so
// SQLite and PostgreSQL match identically without case_sensitive_like, LIKE
// wildcard, or locale collation pitfalls.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_tasks_fed_in_active
    ON tasks(to_node_id, network_id)
    WHERE substr(task_id, 1, 7) = 'fed_in_' AND status IN ('delivered', 'acked', 'running');
  CREATE INDEX IF NOT EXISTS idx_inbox_fed_out_unacked
    ON inbox(node_id, network_id)
    WHERE acked = 0 AND substr(in_reply_to, 1, 8) = 'fed_out_';
`);
// PR1 installs may already have both tables. Never infer ownership of legacy rows.
for (const ddl of [
  "ALTER TABLE hub_peers ADD COLUMN management_network_id TEXT",
  "ALTER TABLE federation_nonces ADD COLUMN enrollment TEXT",
]) {
  try { db.exec(ddl); } catch (err) { if (!isDuplicateColumnError(err)) throw err; }
}
