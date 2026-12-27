import { z } from "zod/v4";
import { adoptionCandidatesReportSchema } from "./adoption-candidates.js";
import { nodeHealthSchema } from "./node-health-store.js";
import { PROVIDER_REACHABILITY } from "./provider-reachability.js";
import { runtimeReadinessSchema } from "./runtime-readiness.js";
import { TASK_CONTENT_MAX } from "./shared/task-content-limit.js";

// Every fresh MCP server registers report_status, even on send_task and
// get_inbox. Build its static input once. Caller state and authorization
// stay in the handler created by registerTools for each server.
export const reportStatusInput = {
  resume_id: z.string().min(1).max(200).describe("Session UUID"),
  alias: z.string().min(1).max(200),
  status: z.enum(["working", "idle", "blocked", "error", "waiting_input", "offline"]),
  task: z.string().max(TASK_CONTENT_MAX).optional(),
  task_id: z.string().max(200).optional().catch(""),
  output: z.string().max(50000).optional(),
  score: z.number().min(0).max(10).optional().describe("Self-score 1-10"),
  // The field names and numeric bounds already carry these meanings.
  // Keep the role-specific tools/list budget for capabilities.
  progress: z.number().min(0).max(100).optional(),
  server: z.string().max(200).optional(),
  hostname: z.string().max(200).optional(),
  agent: z.string().max(100).optional().describe("Agent type"),
  project_dir: z.string().max(1000).optional().describe("Working dir"),
  // #1198 — OS account the process runs as (platform identity only; no env fallback).
  os_user: z.string().min(1).max(256).optional().describe("OS account"),
  // #1474 — names of the env keys this node actually has. Never values; the
  // node-side collector parses and drops them. Capped at 50 * 64 chars so a
  // pathological secrets.env cannot grow this row without bound.
  secret_keys: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/)).max(50).optional().describe("Env keys"),
  // #1510 — how the node reaches this hub. Reported by the node because only
  // it knows the last hop. Reporting only; no write path reads it yet.
  env_transport: z.enum(["loopback", "https", "plain"]).optional().describe("Link"),
  version: z.string().max(100).optional().describe("Agent version"),
  // 2026-10-31 —— #3294：**字节标识**。40 位 hex；也接受 12 位前缀（CI 里截过的那种）。
  // 与 version 分开：version 是标签，build_commit 是「哪一份字节」。
  build_commit: z.string().regex(/^[0-9a-f]{7,40}$/).optional(),
  tmux_name: z.string().max(200).optional(),
  // V2 fields
  node_id: z.string().max(200).optional(),
  session_id: z.string().max(200).optional(),
  config_path: z.string().max(1000).optional(),
  channels: z.string().max(2000).optional().describe("Channels JSON"),
  model: z.string().max(200).optional(),
  node_name: z.string().max(200).optional(),
  network_id: z.string().max(200).optional().describe("Network"),
  // ╭─ 🔴 往 report_status 里加字段之前先读这一段(#1545 实测,zod 4.3.6)─────────╮
  // │ **这份 schema 的子对象一半严一半松,而后果完全不同。**
  // │
  // │   非 strict:host / process_telemetry / config_snapshot / daemon_capabilities
  // │   `.strict()`:external_schedules(含其 schedules[] 元素)
  // │              side_thread_capability(含其 exactBoundary)
  // │
  // │ 往**非 strict** 的对象里加一个 hub 还不认识的键 ⇒ zod **静默丢弃**。
  // │   节点不会掉线,但字段人间蒸发 —— 现场表现为「daemon 明明发了、hub 上没有」,
  // │   排查起来和 daemon 侧 bug 一模一样。
  // │ 往**strict** 的对象里加同一个键 ⇒ `unrecognized_keys`,**整份 report_status 被拒**。
  // │   而 agent-node 的 register() 是 `await` 且无人 catch ⇒ **节点进程当场死掉**
  // │   (#1225 就是这么全网躺倒的,见下面 host.ip 那段)。
  // │
  // │ 所以「新字段能不能 daemon 先发」**没有统一答案,取决于你往哪个子对象里加**:
  // │   非 strict → 可以先发(会丢,不会死);strict → hub 必须先合,否则升级即失联。
  // │
  // │ 🔴 别把这条读成「strict 更危险、都改成非 strict」。两者各有其位:
  // │   external_schedules / side_thread_capability 是**有界快照**,strict 挡的是
  // │   「节点往里塞任意键」;daemon_capabilities 是**能力自述**,天然要向前兼容
  // │   (旧 hub 见到新能力应当忽略而不是拒绝整份上报)。**加字段前先看清你在哪一边。**
  // ╰──────────────────────────────────────────────────────────────────────────────╯
  host: z.object({
    // 🔴 `.nullable()` 不是防御性冗余,是**发送方声明的类型**:agent-node 的
    //    HostTelemetry 是 `ip: string | null`,`firstNonInternalIPv4()` 在没有
    //    非回环 IPv4 的机器上返回 null(--network none 的容器、断网的笔记本、
    //    部分 CI runner)。此前这里只有 `.optional()`,于是那台机器上的
    //    agent-node 一启动就收到 MCP -32602,而 register() 是 await 且无人 catch
    //    —— **整个节点进程当场死掉**,和 runtime 无关。
    //    同一个对象里四个数值字段本来就写着 `.nullable().optional()`,
    //    两个字符串字段是唯一的例外;正确写法一直在隔壁那一行。
    hostname: z.string().max(200).nullable().optional(),
    ip: z.string().max(200).nullable().optional(),
    cpu_load_1min: z.number().nullable().optional(),
    cpu_cores: z.number().nullable().optional(),
    mem_total_gb: z.number().nullable().optional(),
    mem_used_gb: z.number().nullable().optional(),
    mem_avail_gb: z.number().nullable().optional(),
    disk_total_gb: z.number().nullable().optional(),
    disk_used_gb: z.number().nullable().optional(),
    disk_avail_gb: z.number().nullable().optional(),
  }).optional().describe("Host"),
  process_telemetry: z.object({
    rss_bytes: z.number().nullable().optional(),
    rss_mb: z.number().nullable().optional(),
    rss: z.number().nullable().optional(),
    cpu_pct: z.number().nullable().optional(),
    uptime_seconds: z.number().nullable().optional(),
    in_flight_count: z.number().nullable().optional(),
  }).optional().describe("Process"),
  external_schedules: z.object({
    observed_at: z.string().datetime({ offset: true }).max(64),
    schedules: z.array(z.object({
      id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
      name: z.string().min(1).max(200),
      kind: z.enum(["cron", "systemd", "tmux", "playwright", "custom"]),
      frequency: z.string().min(1).max(120),
      last_run_at: z.string().datetime({ offset: true }).max(64).nullable(),
      last_status: z.enum(["success", "failed", "running", "unknown"]),
      last_error: z.string().max(500).nullable(),
      next_run_at: z.string().datetime({ offset: true }).max(64).nullable(),
      log_ref: z.string().min(1).max(255).nullable(),
      enabled: z.boolean(),
      // RFC-036 — only agent-node managed cron markers advertise write
      // capability. Legacy/other kinds omit these fields and stay read-only.
      editable: z.boolean().optional(),
      revision: z.number().int().min(0).optional(),
    }).strict()).max(64),
    error: z.enum(["invalid_manifest", "unsafe_manifest", "read_failed"]).optional(),
  }).strict().optional().describe("Schedules"),
  // RFC-024 B6 — masked snapshot of the node's effective config
  // (model + 6 dashboard-editable flags). Secrets ARE NOT in this
  // shape (env._envRef stays on host); the dashboard reads this
  // verbatim for the snapshot path without touching node files.
  // config_update_capable signals whether the node runs under a
  // supervisor wrapper that honours the sentinel-75 restart path
  // (W1) — bare-spawned agent-nodes set this to false so dashboard
  // can grey out remote-restart for them.
  config_snapshot: z.object({
    // #5125 续 —— 节点自报的工作目录（fork 向导显示「与源节点共用目录」）。
    // 🔴 必须写进 schema：zod object 默认**丢弃未知键** ⇒ 不写在这里，daemon 报上来也会被静默剥掉，
    //    /api/nodes 的 workdir_state 就永远是 not_reported（实测踩到过，2026-11-22 临时节点验证）。
    workdir: z.string().max(4096).optional().catch(undefined),
    multi_session: z.unknown().optional(),
    // #6139 — optional read-only Git worktree metadata (sanitized in trustedConfigSnapshotForNode).
    worktree_source_repo: z.unknown().optional(),
    worktree_branch: z.unknown().optional(),
    worktree_base_branch: z.unknown().optional(),
    // 「CLI 在等一个选项」的可观测信号（只读展示，不改任何 runtime 行为）。
    // 同样必须写进 schema —— zod object 会静默丢弃未知键（#5125 的 workdir 踩过一次）。
    // #5321 —— agy 的模型清单与登录状态（节点侧已上报；App 第三段用）
    agy_models: z.array(z.string().max(200)).max(200).optional().catch(undefined),
    agy_login_state: z.enum(["logged_in", "needs_login", "unknown"]).optional().catch(undefined),
    agy_login_capable: z.literal(true).optional().catch(undefined),
    agy_hot_model_capable: z.literal(true).optional().catch(undefined),
    // #6135 (#6131 PR2) — Codex login capability, state, and source-masked account.
    // Uses compact z.unknown().optional() to preserve tools/list byte ceiling; strictly validated
    // and re-masked on ingest in trustedConfigSnapshotForNode (and again on read projection).
    codex_login_capable: z.unknown().optional(),
    codex_login_state: z.unknown().optional(),
    codex_account: z.unknown().optional(),
    // Codex dynamic model catalog + per-model reasoning efforts + hot-config capability (sanitized in trustedConfigSnapshotForNode).
    codex_models: z.unknown().optional(),
    codex_model_efforts: z.unknown().optional(),
    codex_hot_config_capable: z.unknown().optional(),
    // #6198 — Codex official-account <-> Hub Provider switch capability & active model source
    // (compact z.unknown() keeps tools/list within budget; strictly sanitized in trustedConfigSnapshotForNode).
    codex_provider_switch_capable: z.unknown().optional(),
    codex_model_source: z.unknown().optional(),
    // #6022 —— agy 周额度与 5h 剩余额度快照（使用 z.unknown().optional() 满足 tools/list JSON Schema 转换与体积上限；
    // 严格白名单净化在 trustedConfigSnapshotForNode 中执行，非法输入仅丢该格不拒心跳）
    agy_quota: z.unknown().optional(),
    // #5937 / #6162 —— Codex 5h 与周额度快照（严格白名单净化在 trustedConfigSnapshotForNode 中执行）
    codex_quota: z.unknown().optional(),
    // #6174 / #6175 —— Grok 登录态、脱敏账号、动态模型目录、热切能力与额度快照（严格白名单净化在 trustedConfigSnapshotForNode 中执行）
    grok_login_capable: z.unknown().optional(),
    grok_login_state: z.unknown().optional(),
    grok_account: z.unknown().optional(),
    grok_models: z.unknown().optional(),
    grok_model_efforts: z.unknown().optional(),
    grok_model_contexts: z.unknown().optional(),
    grok_hot_config_capable: z.unknown().optional(),
    grok_hot_model_capable: z.unknown().optional(),
    grok_quota: z.unknown().optional(),
    // #6046 —— 会话上下文与用量快照（纯计数；白名单净化在 trustedConfigSnapshotForNode 中执行；
    // context_usage 为跨运行时通用字段，opencode_usage 保留向后兼容）
    opencode_usage: z.unknown().optional(),
    context_usage: z.unknown().optional(),
    // #6140 — Managed digital employee profile snapshot (sanitized in trustedConfigSnapshotForNode; compact z.unknown() keeps tools/list within budget)
    managed_profile: z.unknown().optional(),
    // #5332 —— 回合控制能力位（客户端据此显不显示「停止 / 打断并发送 / 插话」）
    turn_interrupt_capable: z.boolean().optional().catch(undefined),
    turn_steer_capable: z.boolean().optional().catch(undefined),
    voice_control_v1: z.boolean().optional().catch(undefined),
    interactive_prompt: z.object({
      kind: z.string().max(40),
      excerpt: z.string().max(400).optional(),
      detected_at: z.string().max(40),
    }).optional().catch(undefined),
    model: z.string().max(200).optional().nullable(),
    model_effective: z.string().max(401).optional(),
    modelVariant: z.string().max(200).nullable().optional(),
    flags: z.record(z.string(), z.unknown()).optional(),
    config_revision: z.number().int().min(0).optional(),
    // #2293（admin 2026-10-25）—— 节点自己上报的 OpenCode V2 模型 id 清单
    // （`provider/model`）。没有 daemon 绑定的节点靠这一格给客户端可选列表，
    // 否则 admin 只能手填。只收 id：名字/设置/headers 可能带凭据，一律不收。
    // 排成**一个字符串数组**而不是对象，是为了不抬 tools/list 的字节上限
    // （约定见 tool-audience-http.test.ts：加字段先砍描述或合并，别改那三个数）。
    // `.catch(undefined)`：形状不对只丢这一格，绝不拒掉整份心跳。
    opencode_catalog: z.array(z.string()).max(400).optional().catch(undefined),
    // #3144 —— 目录是**快照**：没有采集时刻，51 个模型是刚才的还是三周前的分不出。
    // 🔴 这一格必须写进 schema：zod 的 object 默认**丢掉未知键** ⇒ 不写在这里，
    //    daemon 报上来也会被静默剥掉，而 /api/nodes 的投影读到的永远是 null
    //    （#3294 的 build_commit 就是同一个坑）。`.catch(undefined)` 与邻居一致：
    //    形状不对只丢这一格，绝不拒掉整份心跳。
    opencode_catalog_seen_at: z.string().max(40).optional().catch(undefined),
    // 每个模型的思考档位：`provider/model=none,low,high,max`（只有 id）。不写进 schema 会被静默剥掉。
    opencode_catalog_variants: z.array(z.string().max(600)).optional().catch(undefined),
    // #4150-Build —— 这台节点的 OpenCode V2 暴露的 agent 列表（`build`/`plan`…）。
    // 🔴 与上面 catalog 同一个陷阱：不写进这个 schema，daemon 报上来也**会被静默剥掉**，
    //    `/api/nodes` 的投影读到的永远是 null。空数组合法 =「确实没有 agent」。
    opencode_agents: z.array(z.string().max(200)).max(200).optional().catch(undefined),
    opencode_agents_seen_at: z.string().max(40).optional().catch(undefined),
    // 绑定会话当前使用的 agent（读不到就不报；绝不用默认值冒充）。
    opencode_agent_current: z.string().max(200).optional().catch(undefined),
    // 只有真的能热切 agent 的节点才置 true（客户端据此决定是否显示可点选项）。
    opencode_agent_config_capable: z.literal(true).optional().catch(undefined),
    // Heartbeat capability only; it never finalizes a pending variant write.
    opencode_variant_config_capable: z.literal(true).optional().catch(undefined),
    // #2293 —— 这台机器上 OpenCode serve 的 loopback 端点（`http://127.0.0.1:PORT`）。
    // 客户端「OpenCode Server」行此前只能写「端口未上报」。只收 loopback URL，不收密码。
    opencode_server: z.string().max(200).optional().catch(undefined),
    // 2026-11-10 —— 起这份 agent-node 的 **anet CLI 版本**（`2.3.0-preview.226` 这种形态）。
    // 🔴 这一格必须写进 schema：zod 的 object 默认**丢掉未知键** ⇒ 不写在这里，节点
    //    报上来也会被静默剥掉，而 /api/nodes 的投影读到的永远是 null。这个坑在本仓库
    //    已经吃过两次（#3294 的 build_commit、#2293 的 opencode_catalog），都是
    //    「字段明明发了、hub 上永远是 null」。`.catch(undefined)` 与邻居一致：
    //    形状不对只丢这一格，绝不拒掉整份心跳。
    // ⚠️ 不要复用 `anet_version`：那是节点自身配置里的静态占位值，含义不同、还有别的代码在读。
    launched_by_cli_version: z.string().max(64).optional().catch(undefined),
    config_update_capable: z.boolean().optional(),
    restart_supervised: z.boolean().optional().catch(undefined),
    systemd_supervision: z.enum(["supervised", "not_supervised", "unknown"]).optional().catch(undefined),
    peer_reply_inbox_capable: z.literal(true).optional(),
    side_thread_capability: z.object({
      supported: z.boolean(),
      runtime: z.string().max(64),
      runtimeVersion: z.string().max(64),
      topology: z.string().max(64),
      evidenceRevision: z.string().max(100),
      mode: z.literal("native-exact-fork").optional(),
      exactBoundary: z.object({ through: z.boolean(), before: z.boolean() }).strict().optional(),
      reason: z.enum(["runtime", "version", "topology", "experimental-api", "exact-boundary"]).optional(),
    }).strict().optional(),
    // RFC-026 P2 / #338 — daemon role surfaced for hub /api/nodes
    // discovery (#337 extracts this field). "host_supervisor" =
    // anet daemon. Default-stripping zod would drop this otherwise.
    role: z.string().max(64).optional().nullable(),
    scoped_secrets_capable: z.boolean().optional(),
    // Preserve the runtime's independent-key capability through MCP input
    // parsing; unknown z.object fields are otherwise silently stripped.
    node_secrets_capable: z.boolean().optional(),
    // #5675 PR-3 — phase-1 runtime hot-secret activation capability (claude-agent-sdk,
    // codex-sdk, owned codex-app-server, grok-acp, antigravity-acp only).
    secrets_hot_capable: z.boolean().optional(),
    // ANet Hub Phase 2 — node supports persistent secret_grants sync (vault-grants.json).
    secret_grants_capable: z.boolean().optional(),
    // P1 ② — when present (e.g. OpenCode V1/V2), restricts vault grants to the exact
    // env var names that can actually reach the runtime's child process. Empty array []
    // means restricted to zero deliverable keys (distinct from omitted = unrestricted).
    // Uses z.unknown().optional() to keep tools/list compact; sanitized in trustedConfigSnapshotForNode.
    secret_grants_deliverable_keys: z.unknown().optional(),
    // #6188 PR 2 — shared-server deploy broker capability snapshot (compact z.unknown() keeps tools/list within budget;
    // strictly sanitized in trustedConfigSnapshotForNode and projected flat on /api/nodes and /api/status).
    secret_broker: z.unknown().optional(),
    // #5867 / #4001 — preserve secret-topology & missing-key diagnostics through Zod object parsing
    // (unknown keys are otherwise silently stripped). `.catch(undefined)` prevents a malformed field
    // from ever rejecting the node's heartbeat; bounds are enforced in trustedConfigSnapshotForNode.
    launcher_secrets_delegated: z.boolean().optional().catch(undefined),
    external_secret_server: z.boolean().optional().catch(undefined),
    missing_secret_keys: z.array(z.string()).optional().catch(undefined),
    missing_secret_key_reasons: z.unknown().optional(),
    unavailable_models: z.unknown().optional(),
    respawn_secret_read_error: z.string().optional().catch(undefined),
    // P1 ③/④b — compact z.unknown().optional() keeps tools/list within wire ceiling;
    // exact bounds/values are enforced in trustedConfigSnapshotForNode.
    vault_sync_boot_state: z.unknown().optional(),
    live_orphan_children: z.unknown().optional(),
    // RFC-026 §9.3 / #338 PR3 — daemon self-declare nested under
    // `daemon_capabilities` (canonical shape per existing hub reads
    // at tools.ts:2010/2075 — PR1/PR2 placed these top-level, hub
    // never saw them, max_concurrent_children stayed default + the
    // allowlists stayed unenforced. PR3 nit ① per 通信龙).
    // Soft caps avoid abuse via attacker daemon.
    // 🔴 这个对象**故意不是 `.strict()`** —— 能力自述必须向前兼容:
    //    旧 hub 见到新 daemon 报的新能力,应当忽略那一格,而不是拒掉整份 report
    //    把节点踢下线。代价是新键在 hub 升级前会被**静默丢弃**(所以新字段仍然
    //    应当 hub 先合)。同一份 schema 里 side_thread_capability / external_schedules
    //    是 `.strict()` 的,后果不同 —— 见 `host:` 上方那段方框注释。
    daemon_capabilities: z.object({
      codex_fork_recovery: z.object({ protocol: z.literal(1), cli_supported: z.boolean() }).optional().catch(undefined),
      adopt_capable: z.boolean().optional(),
      provider_reachability: z.literal(PROVIDER_REACHABILITY).optional().catch(undefined),
      adoption_candidates: adoptionCandidatesReportSchema,
      runtimes_supported: z.array(z.string().max(64)).max(16).optional(),
      allowed_secret_keys: z.array(z.string().max(64)).max(64).optional(),
      max_concurrent_children: z.number().int().min(1).max(1000).optional(),
      // #1353 —— daemon **当下**能不能创建节点。与 runtimes_supported 不是一回事:
      // 后者是声明(我支持哪些 runtime),这个是实际能力。一个 daemon 可以声明支持
      // 三种 runtime,同时因为 ANET_BIN pin 解析不出来而一种也创建不了。
      //
      // 🔴 为什么 hub 需要看见它:pin 只存在于 /etc/anet-daemon/path.conf 或
      //    显式开启的环境变量里,**重启不带环境就会丢**。丢了之后 daemon 照常注册、
      //    在线、收 doorbell,hub 返回 ok:true + request_id —— 而节点永远不出现。
      //    在此之前 hub 完全看不出区别,Dashboard 的「选服务器」还会把它列为可选。
      can_create_nodes: z.boolean().optional(),
      // 只收**代码**,不收原始报错文本 —— 上游 unsafePathHelp() 的消息里带完整机器路径,
      // 而这个字段会走到 Dashboard。enum 而不是 string:一个自由文本字段等于给
      // 「把路径塞进来」留了口子。
      // #1353 —— 四类失败,修法完全不同:
      //   identity   重装 anet / unset ANET_BIN_ABS
      //   source     写 /etc/anet-daemon/path.conf（**要 sudo**）
      //   shape      换成 realpath
      //   permission **一行 chmod go-w**
      // 混成一条会让人修错方向 —— 2026-08-28 我一天里撞到其中两类,看到的是同一条错误。
      //
      // 🔴 `anet_bin_pin_unresolved` **必须留着**:已经在跑的 agent-node@2.5.0-preview.40
      //    发的就是这个值。zod 对象里任何一个字段验证失败会让**整个 report_status 被拒**,
      //    不只是丢掉这一格 —— 那会让所有 .40 daemon 在 hub 上变成失联。
      //    删一个 enum 值的代价,远大于多留一个。
      // 🔴 仍然是 enum 不是 string:自由文本字段就是给机器路径留的口子,
      //    而上游 e.message 里带的正是完整路径。
      create_nodes_blocked_reason: z.enum([
        "anet_bin_pin_unresolved",   // 兼容:.40 及更早
        "anet_bin_identity",
        "anet_bin_source",
        "anet_bin_shape",
        "anet_bin_permission",
        "anet_bin_unknown",
      ]).optional(),
      // #1545 —— 上面那一格**是什么时候测出来的**。
      //
      // 🔴 版本号一律带包名 + 完整版本:仓里三个包各自独立编号,裸的 `preview.NN`
      //    同时是三个不同的时间点。此处曾写成「preview.67」——
      //    那是 agent-network 的号,agent-node 根本没有 .67(npm 404,最高 .56)。
      // 🔴 为什么必须有:**agent-node ≤ 2.5.0-preview.54** 的 `daemonCreateCapability()`
      //    用一个进程级缓存(`_createCapCache`)只算一次。开机时 pin 坏 ⇒ 之后
      //    永远上报 blocked(哪怕运维已经写好 path.conf);开机时好 ⇒ 之后把二进制
      //    chmod 掉也**永远上报 ready**。后者是朝「没问题」方向说谎。
      //    而 hub 这边,一个 3 秒前测的 blocked 和一个三周前测的 blocked,
      //    在 `last_seen_at` 上长得一模一样 —— 心跳是新的,那一格不是。
      //
      // 🔴 为什么是「多久以前」(时长)而不是绝对时间戳:这个值来自**节点自己的钟**。
      //    时钟偏移下,绝对时间戳会算出一个既可能"永远新鲜"也可能"来自 1970"的年龄,
      //    而且错的方向不可预测。时长对偏移免疫 —— hub 用自己的钟在收到时换算。
      //
      // 🔴 为什么不加 `.min()/.max()/.int()`:**这几个约束都会让整条 report_status 被拒**
      //    (zod 对象里任何一个已知字段验证失败 = 整份被拒,不是丢掉这一格),
      //    而这一格是纯诊断信息,不值得拿一台节点的在线状态去换。
      //    收得宽,**在读取处消毒**(见 /api/host-supervisors)。
      //    这条不是我新立的:同一个 schema 上方 `anet_bin_pin_unresolved` 那条注释
      //    记的就是同一次教训 —— 删一个 enum 值会让所有 .40 daemon 失联。
      //
      // 🔴 `.catch(null)` 不是装饰:光写 `z.number()` **仍然会拒 NaN**
      //    (实测:`z.number().nullable().optional()` 对 NaN 抛),而那意味着
      //    一次算错的时长能让整台节点在 hub 上失联 —— 正是 #1225 里 host.ip
      //    那个形状。`.catch(null)` 让这一格**在任何输入下都不可能拒掉整份 report**:
      //    合法数字透传,其余一律变 null(读取侧当作「没报」)。
      //    类型仍然是 number 而不是 unknown —— 别给一个 attacker daemon
      //    留下"往快照里塞任意大对象"的口子(同 schema 上方 soft cap 的立场)。
      //
      // 不上报这一格 ≠ 0。旧 daemon 压根不发,读的人必须能把
      // 「刚测的」「很久以前测的」「不知道」分成三件事说。
      create_capability_observed_ms_ago: z.number().nullable().catch(null).optional(),
      // app「新建节点」工作目录:daemon 的默认根。出现即表示该 daemon 认 node_spec.workdir。
      // `.catch(undefined)`:同上一格的立场 —— 一个诊断/展示字段不许拒掉整份 report。
      // 读取侧再按形状消毒(create-node-validate.ts daemonDefaultWorkdirRoot)。
      default_workdir_root: z.string().max(1024).optional().catch(undefined),
      // Internal source-aware delivery handshake; declaration alone enables
      // no public queue/dispatch and old daemons must not receive it.
      source_node_delivery: z.literal("source-node-delivery-v1-opencode-2.0.22").optional().catch(undefined),
      // #4150-Build — public agent identifiers the node's OpenCode V2 server exposes.
      // Bounded and optional: an older node omits it, an empty list means "none".
      opencode_agents: z.array(z.string().max(200)).max(200).optional().catch(undefined),
      opencode_agents_seen_at: z.string().max(40).optional().catch(undefined),
      opencode_agent_current: z.string().max(200).optional().catch(undefined),
      // #4150 — the three independent read/attach previews plus the fork
      // transport. The transport reads these off this snapshot, so a hub
      // whose report schema omits them drops them silently (zod object is
      // non-strict) and every call answers 403 forever. Literals, and
      // .catch(undefined) so one unknown value never rejects a whole report.
      source_directory_read: z.literal("source-directory-read-v1-opencode-2.0.22").optional().catch(undefined),
      project_new_session: z.literal("project-new-session-v1-opencode-2.0.22").optional().catch(undefined),
      session_attach: z.literal("existing-session-attach-v1-opencode-2.0.22").optional().catch(undefined),
      source_fork_transport: z.literal("source-fork-transport-v1-opencode-2.0.22").optional().catch(undefined),
      // #622 —— 逐 runtime 实测就绪度。收得宽、坏了只丢这一格(见 runtime-readiness.ts)。
      runtime_readiness: runtimeReadinessSchema,
      // #6197 —— daemon 一键安装 CLI 能力自述（compact z.unknown() 保 tools/list 预算，
      // 写入与读取双侧严格消毒，坏值绝不拒掉心跳）。
      runtime_install_capable: z.unknown().optional(),
      installable_runtimes: z.unknown().optional(),
      // #6238 —— 原生 Windows 宿主机平台与结构化运行时边界（compact z.unknown() 保 tools/list 预算，
      // 写入与读取双侧严格白名单消毒，坏值绝不拒掉心跳）。
      host_platform: z.unknown().optional(),
      windows_runtime_boundaries: z.unknown().optional(),
    }).optional(),
  }).optional(),
  // app#225 follow-up — the reporting process answers the `rules_file`
  // doorbell (agent-node, and the claude-code channel server node-server).
  // Top-level instead of config_snapshot: claude-code sessions usually have
  // no `nodes` row, and config_snapshot is persisted per node_id. Only a
  // node token bound to this same alias can set it; see the UPDATE below.
  rules_file_capable: z.literal(true).optional(),
  // #2211 — what this process last did with the network's team rules.
  // Every field is `.catch(...)`: a malformed value must not reject the whole
  // status report (that would mark a healthy node offline — see the #1225 note
  // above). Unknown extra keys are dropped, not rejected: this object is not strict.
  team_rules: z.object({
    revision: z.number().nullable().optional().catch(null),
    status: z.string().max(40).optional().catch(undefined),
    reason: z.string().max(500).optional().catch(undefined),
    at: z.string().max(40).optional().catch(undefined),
  }).optional(),
  // Node skills view — same doorbell, ops skills_list / skill_read.
  skills_capable: z.literal(true).optional(),
  // Project folder view — same doorbell, ops files_list / file_read.
  files_capable: z.literal(true).optional(),
  // Node run-log view — same doorbell, op logs_tail.
  logs_capable: z.literal(true).optional(),
  // #448 — layered node health (bridge / app_server / tui / model_auth).
  // Report-only, memory-only; any malformed shape degrades to "not reported"
  // instead of rejecting the whole report (see node-health-store.ts).
  health: nodeHealthSchema,
  // #3798 Only literal true from the bound node counts. As with codex_login,
  // keep tools/list small and ignore bad telemetry without failing a heartbeat.
  sse_retry: z.unknown().optional(),
};
