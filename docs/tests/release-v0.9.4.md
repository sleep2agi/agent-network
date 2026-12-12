# commhub-server 0.9.4

基于 `main@7fc8bfe0` 发布功能与体验升级版 `@sleep2agi/commhub-server@0.9.4`（已获 `admin` 直接批复「可以」，`idem_4fcc259a888cc27126047ac5395f8481494033f1`）。

## 本版核心改动（较生产 `0.9.3`）

1. **数字员工飞书风格个人名片与绩效接口（PR `#4185` / `#6140`）**：
   - 新增 `GET /api/nodes/:node_id/profile-card`（优先读 `config_snapshot.managed_profile`、5 分钟缓存，老节点实时降级 `read_node_rules_file` 解析 `ANET_MANAGED_PROFILE`）与 `PUT /api/nodes/:node_id/performance`（SQLite + PostgreSQL 双栈兼容）。
2. **全局「Needs You（需要你）」待拍板聚合接口（PR `#4174` / `#6130`）**：
   - 新增只读 `GET /api/needs-you` 超轻聚合待办视图，联动密钥审批、Codex 需登录、CLI 等待确认等阻塞项。
3. **Codex 脱敏登录态投影与单节点 Device Code 通道（PR `#4178` / `#6135`）**：
   - 投影 `codex_login_*` 脱敏字段、打通 NeedsYou 联动与单节点 Device Code 认证中转。
4. **新建节点 Git Worktree 隔离校验与安全删除透传（PR `#4181` / `#6139`）**：
   - 校验并透传 `create_node` / `delete_node` 的 Git worktree 参数，保障分支/目录安全清理。
5. **Antigravity 脱敏账号与一键重登/切号投影（PR `#4034` / `#4165` / `#6115`）**：
   - 保留 `agy_login_capable` 投影、登录后强刷状态/额度，并二次脱敏校验 `agy_quota.account`。
6. **组织架构实时流与性能/稳定性升级**：
   - 新增只读 `GET /api/org/live-flow`（PR `#4169` / `#6119`）与 `GET /api/nodes?light=1` + ETag 304（PR `#4170` / `#5367`）；
   - 修复 `get_inbox` 100 条队头阻塞（支持 `types`、`message_id` 直取与 cursor 分页，PR `#4161` / `#6111`）；
   - `get_session_status` 支持可选 `network_id` 过滤（PR `#4045` / `#5945`）、已删节点释放主机创建槽位（PR `#4042`）、清零剩余 PostgreSQL 方言告警（PR `#4043` / `#5936`）。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.4
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.4
```

## 生产切换步骤（`0.9.3` → `0.9.4`）

1. 经 `release.yml` 跑通门禁并发布 `@sleep2agi/commhub-server@0.9.4` 至 `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-4` 并在独立临时端口 `:19090` 完成真库副本 smoke test（含 `/health`、`/api/nodes/:id/profile-card`、`/api/needs-you`、`/api/nodes?light=1`、`/api/org/live-flow`）；
3. 执行 WAL 一致性全量备份（`VACUUM INTO backup-before-0-9-4-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`），保留 `runtime-0-9-3` 为即时回滚目标，平稳切换生产并核验 SSE 与运行日志。
