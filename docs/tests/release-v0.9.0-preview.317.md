# commhub-server 0.9.0-preview.317

只发 Hub（`@sleep2agi/commhub-server`），`agent-node` 与 `agent-network` CLI 不跟进。

## 本版核心改动（基于 `main@f971f2a666`）

1. **默认禁止节点全网广播 + 广播不要求回复（PR `#4055`，`f971f2a666`）**：
   - 普通节点令牌调用 `broadcast` 默认返回 `403 broadcast_not_granted`，且在工具列表里隐藏 `broadcast`；
   - 人类用户令牌发广播不受影响；
   - 广播入箱行 `requires_response` 改为 `'none'`，避免全网惊群互回；
   - 正当发版/配置通知节点通过环境变量 `ANET_NODE_BROADCAST` 白名单（逗号分隔 `node_id` 或 `alias`，如 `n_96d5220c,n_8094e2fa,n_28e6b2c2`）或已有 `tool_allowlist` 显式放行。
2. **节点授权独立创建与删除子节点（PR `#4054` / `#5975`，`703f10d5`）**：
   - 扩展 `node_grants` 支持 `node_lifecycle` / `node_delete` 授权，并在鉴权源头严格收紧 `node_child` 角色上限，无需借用人类账号令牌即可受控创建与管理子节点。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.317
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.0-preview.317
```

## 生产升级步骤（.316 → .317，获 admin 明确「可以」后执行）

1. 使用 WAL 一致性全量备份（`VACUUM INTO backup-before-317-<TS>.db`）+ `PRAGMA quick_check`；
2. 备份 `hub-daemon.sh`，切换 `HUB_RUNTIME_DIR` 至 `runtime-0-9-0-preview-317`，并按 admin 确认名单设置 `ANET_NODE_BROADCAST=n_96d5220c,n_8094e2fa,n_28e6b2c2`；
3. 重启 `commhub-hub` 并校验 `/health`、`event_loop.stall_count` 及实测收发。
