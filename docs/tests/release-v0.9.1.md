# commhub-server 0.9.1

基于 `main@e198b038` 发布补丁版 `@sleep2agi/commhub-server@0.9.1`（已获 `admin` 明确批复「可以可以可以可以。」，`idem_9b809557f1ee34421e1dc9983baaea14a2b4a06a`）。

## 本版核心改动（较生产 `0.9.0`）

1. **正式版号 Token 覆盖率修复、双窗口聚合与 OpenCode 上下文快照透传（PR `#4127` / `#6046`）**：
   - 修复 `reportsTokenUsage()` 对干净 SemVer（`>= 2.5.0`）的覆盖率判定；
   - 扩展 `GET /api/token-usage` 支持 `include_windows=1` 与 `node_id` 单节点过滤；
   - `config_snapshot` 零 DDL 透传 `opencode_usage` 上下文快照，MCP `tools/list` 零字节增量。
2. **24h 曲线与 30d GitHub 热力序列 + 全局模型/部门归因聚合（PR `#4130` / `#6053`）**：
   - `GET /api/token-usage` 新增 `include_series=1`（`hourly_24h` 24 桶 + `daily_30d` 30 桶零填充）与 `include_breakdown=1`（`by_model` + `by_department`），严格保持 `total_tokens = input + output`、`cache_read_tokens` 单列不混入总数。
3. **在途任务纯内存步骤历史回放（PR `#4133` / `#6059`）**：
   - `task-stage-memory.ts` 新增 24 步有界纯内存环形缓冲（零 DB 写入、连续去重、`duration_ms` 补齐、30 分钟 TTL / 2000 LRU / 终态驱逐）；
   - `GET /api/tasks` 与 `GET /api/tasks/:id` 仅对非终态且存在有效内存 entry 的任务只读叠加 `stage` / `detail` / `step_count` / `stage_updated_at` / `stage_steps`（对齐 App `#1923` 契约，ETag 感知，无 entry 或终态零额外键）。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.1
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.1
```

## 生产切换步骤（`0.9.0` → `0.9.1`）

1. 经 `release.yml` 跑通四道门并发布 `@sleep2agi/commhub-server@0.9.1` 至 `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-1` 并在独立临时端口 `:19090` 完成真库副本 smoke test（含 `/health`、`/api/token-usage` 序列/归因字段、鉴权与旧客户端兼容核验）；
3. 执行 WAL 一致性全量备份（`VACUUM INTO backup-before-0-9-1-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`），保留 `runtime-0-9-0` 为即时回滚目标，平稳切换生产并核验 SSE 与运行日志。
