# commhub-server 0.9.6

基于 `main` 发布 `@sleep2agi/commhub-server@0.9.6`（已获 `admin` 明确批复「可以」，`idem_2ac275303245c1b86c827c93dc3c79864889105c`）。

## 本版核心改动（较生产 `0.9.5`，0 表结构迁移，仅追加 5 条幂等复合索引）

1. **P0 性能优化：根治 `scheduled_task_runs` 7.5s 事件循环卡顿 + `GET /api/nodes` 单节点轻查询（PR `#4224` / `#6176`）**：
   - 追加 5 条 SQLite/PostgreSQL 双兼容幂等复合索引，消除 `USE TEMP B-TREE` 排序，27.6 万行 `/runs` 从 `84.14ms → 0.16ms`（525x）、`syncScheduledRunForTask` 提速 2,400x；
   - `GET /api/nodes` 支持可选 `?node_id=...` / `?alias=...` 单节点轻查询（`1.53 MB → ~2 KB`），完整保留 RBAC、跨网隔离、ETag 304 与无参向后兼容。
2. **Codex 全套 Hub 后端能力（PR `#4210` / `#4211` / `#4212` / `#4216` / `#4218` / `#4220`，`#5937` / `#6162`）**：
   - 支持 `codex_quota`（5h / 周额度）Hub 双层净化投影、`codex_models` / `codex_model_efforts` / `codex_hot_config_capable` 动态目录与免重启热切、`context_usage` 统一上下文用量、Steer 能力投影及 Codex 全局 Provider 绑定同步。
3. **Grok ACP & 单节点 Device Code 登录 Hub 后端能力（PR `#4227` / `#6174` / `#6175`）**：
   - 支持 `grok_login_capable` / `grok_login_state` / `grok_account`、`grok_models` / `grok_model_efforts` / `grok_model_contexts` / `grok_hot_config_capable`、`grok_quota` 双层脱敏投影与 `/api/nodes/:id/grok-login` 远程登录控制面路由（0 新增 MCP 工具）。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.6
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.6
```

## 生产切换步骤（`0.9.5` → `0.9.6`）

1. 经 `release.yml` 跑通四道门禁并发布 `@sleep2agi/commhub-server@0.9.6` 至 npm `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-6`，执行 WAL 一致性全量备份（`VACUUM INTO backup-before-0-9-6-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`）；
3. 在独立临时端口 `:19090` 基于真库副本完成 smoke test（验证 `/health`、5 条新索引与 `/runs` 零 `TEMP B-TREE`、`GET /api/nodes?alias=通信牛` 轻查询、`codex_quota` / `grok-login` 路由）；
4. 保留 `runtime-0-9-5` 为即时回滚目标，平稳切换生产并核验 SSE 与运行日志。
