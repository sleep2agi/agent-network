# commhub-server 0.9.0-preview.318

基于 `main@b6d03c01` 发布 `@sleep2agi/commhub-server@0.9.0-preview.318`（已获 `admin` 明确批复「可以」，`idem_67fabdb3`）。

## 本版核心改动（较生产 `.316` 与 npm `.317`）

1. **聊天等待态轻量 `task_stage` SSE 事件（PR `#4066` / `#5998`，`13198a5b`）**：
   - Hub 在任务关键阶段（`delivered` / `acked` / `starting` / `thinking`）向对话监听方推送仅含元数据的轻量 `task_stage` SSE 事件，配合桌面端 `v0.2.658` 实时呈现等待进度，零正文泄漏。
2. **Hub Skills 完整控制面（PR `#4060` / `#5990`，`df19c648`）**：
   - 补齐 SkillHub 完整 HTTP 读写与审核 API、按节点安装/卸载 doorbell 及 `team-skills` 全网同步控制面。
3. **包含 `.317` 已合入改动（线上 `.316` → `.318` 一并生效）**：
   - 节点授权独立创建与删除子节点（PR `#4054` / `#5975`，`703f10d5`）；
   - 默认禁止普通节点令牌全网广播 + 广播入箱不要求回复（PR `#4055`，`f971f2a6`；可通过 `ANET_NODE_BROADCAST` 白名单显式放行）。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.318
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.0-preview.318
```

## 生产升级步骤（.316 → .318）

1. 离线预装至 `/home/vansin/.commhub/runtime-0-9-0-preview-318` 并在独立临时端口完成 smoke test；
2. 执行 WAL 一致性全量备份（`VACUUM INTO backup-before-318-<TS>.db` + `PRAGMA quick_check`）；
3. 备份 `/home/vansin/.local/bin/hub-daemon.sh`，将 `HUB_RUNTIME_DIR` 切换至 `runtime-0-9-0-preview-318`（保留 `runtime-0-9-0-preview-316` 为回滚目标）并重启 `commhub-hub`；
4. 核验 `/health`、`event_loop.stall_count`、错误日志与实测接口。
