# commhub-server 0.9.0-preview.319

基于 `main@5b353daf` 发布 `@sleep2agi/commhub-server@0.9.0-preview.319`（已获 `admin` 明确批复「都批准你 合入 发版」，`idem_681eb317`）。

## 本版核心改动（较生产 `.318`）

1. **远程任务实时阶段与轻量步骤内存态 SSE 广播（PR `#4081` / `#6007`，`5b353daf`）**：
   - 新增 `POST /api/tasks/:id/stage`（兼容 `/api/task/:id/stage`），走只读鉴权（`touchLastUsed: false`）+ 纯内存 LRU（上限 2,000 任务、30min TTL）+ 复用 `pushTaskStageEvent` 严格 ACL/跨网隔离广播，整条步骤上报链路对 SQLite/PG **零 DB 写操作**；
   - 服务端严格防乱序覆盖（`incomingStep <= stepCount` 幂等忽略不广播倒退帧），内置 4096B 请求体上限（`413`）、每任务内存令牌桶限流（`429`）、终态及全部过期路径自动驱逐与脱敏；
   - 配合客户端 `#6006`（`agent-network-app#1874`）与 `agent-node@2.5.0-preview.245`，让手机端/桌面端远程对话实时展示思考与工具调用步骤，兼容老节点与老客户端。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.319
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.0-preview.319
```

## 生产升级步骤（.318 → .319）

1. 离线预装至 `~/.commhub/runtime-0-9-0-preview-319` 并在独立临时端口完成真库 smoke test（含 `/health` 与 `/api/tasks/:id/stage` 鉴权验证）；
2. 执行 WAL 一致性全量备份（`VACUUM INTO backup-before-319-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`）；
3. 备份 `~/.local/bin/hub-daemon.sh`，将 `HUB_RUNTIME_DIR` 切换至 `runtime-0-9-0-preview-319`（保留 `runtime-0-9-0-preview-318` 为回滚目标）并重启 `commhub-hub`；
4. 核验 `/health`、SSE 重连与运行日志无异常。
