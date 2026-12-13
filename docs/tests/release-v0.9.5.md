# commhub-server 0.9.5

基于 `main@801041e0` 发布零迁移修复补丁版 `@sleep2agi/commhub-server@0.9.5`（已获 `admin` 直接批复「可以」，`idem_1c113464d06265989c51dbbb584ac9401e827867`）。

## 本版核心改动（较生产 `0.9.4`，0 数据库迁移）

1. **`GET /api/needs-you` 支持 `?kind=` 分类过滤与防分类饥饿均衡切片（PR `#4205` / `#6158`）**：
   - 支持 `?kind=reply|alert|approval|failed_task`（非法值返回 400），保留全量总数与分类计数、列表仅返回目标分类；
   - 无 `kind` 时采用防饥饿均衡切片，确保每个有数据的分类均保留代表条，不再被最新 30 条挤空；
   - 保持成员隔离与按 `kind` 隔离的 ETag 304 缓存。
2. **数字员工个人名片边界段分离与默认网络前缀清理（PR `#4199` / `#6140`）**：
   - 优先切分 `donts`（`显式边界（明确不做什么）`）再解析 `dos`，避免禁忌项混入 `dos[]`；
   - 清理 `department_path` 中内部 `default-` 前缀。
3. **密钥批量授权原子事务与严格审计回滚（PR `#4200` / `#5930`）**：
   - `createSecretGrants` 包裹原子事务，审计失败严格回滚并支持唯一索引冲突重试（SQLite + PostgreSQL 双栈验证）。
4. **MCP 工具拒单与 HTTP 401 鉴权拒单结构化脱敏日志（PR `#4202` / `#5401`）**：
   - 新增结构化脱敏日志 `MCP_TOOL_REJECTED` 与 `AUTH_REJECTED`，0 `tools/list` 体积增长。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.5
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.5
```

## 生产切换步骤（`0.9.4` → `0.9.5`）

1. 经 `release.yml` 跑通门禁并发布 `@sleep2agi/commhub-server@0.9.5` 至 `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-5`，执行 WAL 一致性全量备份（`VACUUM INTO backup-before-0-9-5-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`）；
3. 在独立临时端口 `:19090` 基于真库副本完成 smoke test（含 `/health`、`/api/needs-you` 默认切片与 `?kind=failed_task` / 400 / ETag、`/api/nodes/:id/profile-card` `donts` 分离）；
4. 保留 `runtime-0-9-4` 为即时回滚目标，平稳切换生产并核验 SSE 与运行日志。
