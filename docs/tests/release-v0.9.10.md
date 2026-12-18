# commhub-server 0.9.10

基于 `main@edf27c809613d38228bf5eac7bfbc39cf1be084e` 发布 `@sleep2agi/commhub-server@0.9.10`（已获 `admin` 明确授权「可以」，`idem_1b3c2dbc58b97d6debd4834e82e2b836ed8fbfca`）。

## 本版核心改动（较生产 `0.9.9`）

1. **ANet Studio 500 节点全景星图 P1 后端（`#6412` / `#6417` / `#6418`）**：
   - 新增只读 `GET /api/studio/permission-check`（PR `#4369`）：严格复用 `canSeeAgent`、`toolAllowlistVerdict`/`dispatchVerdict`、`inboxAllows`，返回 `forward`/`reverse` 粗粒度裁决态；双端任一不可见/不存在/跨网返回逐字节一致 `403 nodes_not_accessible`，零探测面、零白名单泄露；
   - 区分请求附件与回复交付方向（PR `#4370`）：`GET /api/org/live-flow`、`GET /api/tasks`、`GET /api/tasks/:id` 与 Network Observer SSE 纯内存向后兼容透出 `request_attachment_count`、`reply_attachment_count`、`attachment_direction` 与 `reply_deliverable_count`，零额外 SQL、零 DB 迁移。
2. **现网事件循环零卡顿三连修（`#6394` / `#6407` / `#6409`）**：
   - 补齐 `task_events(network_id, created_at DESC)` 复合索引（PR `#4360`），`GET /api/task_events` 32.5 万行查询由 `~1s` 降至 `<1ms`；
   - 新增 4 条部分索引消除受限成员附件鉴权 `tasks`/`inbox`/`user_inbox` 全表 `LIKE` 扫描（PR `#4367`），消除 3.2s–5.2s `/api/files/*` 停顿；
   - 新增 `idx_inbox_network_session_created` / `idx_inbox_network_from_created` 并拆解受限成员 `GET /api/messages` 跨列 `OR`（PR `#4368`），消除 2.5s 停顿。
3. **Token 用量权限硬隔离与附件限流修复（`#6403` / `#6384`）**：
   - `GET /api/token-usage` 按用户可见范围硬过滤并透出 `scope` 契约，未授权单节点返回 `403`（PR `#4365`）；
   - 修复本地附件一次上传重复计次导致 60 次/小时提前限流（`#6384`）。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.10
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.10
```

## 生产切换步骤（`0.9.9` → `0.9.10`）

1. 经 `release.yml` 跑通全部门禁并发布 `@sleep2agi/commhub-server@0.9.10` 至 npm `preview` 通道并打 Tag `commhub-server@v0.9.10`；
2. 离线预装至 `~/.commhub/runtime-0-9-10`，执行 WAL 安全全量备份（`backup-before-0-9-10-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`）；
3. 在独立临时端口 `:19090` 基于固化安装目录与真库副本完成 smoke test（含 7/7 索引建立、`#6417` 权限防探测、`#6418` 附件方向、`#6403` 用量隔离、`#6394/#6407/#6409` 性能）；
4. 保留 `runtime-0-9-9` 为即时回滚目标，仅切换 `hub-daemon.sh` 指向 `runtime-0-9-10` 并 `pm2 restart commhub-hub --update-env`，核验生产 `/health`、`version=0.9.10` 与节点回连。
