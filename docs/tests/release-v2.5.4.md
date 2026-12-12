# agent-node 2.5.4

基于 `main@7b99104b` 发布功能与体验升级版 `@sleep2agi/agent-node@2.5.4`（已获 `admin` 直接批复「可以」，`idem_4fcc259a888cc27126047ac5395f8481494033f1`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.4"`。

## 本版核心改动（较 `2.5.3`）

1. **数字员工飞书风格个人名片本地档案解析与快照上报（PR `#4184` / `#6140`）**：
   - 解析节点 `AGENTS.md` 中的受管块 `ANET_MANAGED_PROFILE` 并随 `config_snapshot` 上报 Hub，支持零额外 RPC 渲染个人名片。
2. **一键 Git Worktree 隔离创建与安全清理（PR `#4179` / `#6136`）**：
   - 支持 `create_node` 可选 Git worktree 隔离工作区并在 `delete_node` 时按安全校验清理。
3. **Codex 脱敏登录态采集与单节点隔离 Device Code 登录控制器（PR `#4175` / `#6131`）**：
   - 源头脱敏采集 Codex 登录态并上报 `codex_login_*`，支持单节点隔离 Device Code 认证流。
4. **Antigravity 脱敏账号采集与登录后强刷（PR `#4165` / `#4034` / `#6115`）**：
   - 采集 `agy login --status` 并在节点源头完成脱敏写入 `agy_quota.account`，登录完成后主动刷新状态与额度。
5. **运行时稳定性与性能修复**：
   - V1 复验缓存大二进制 stat 校验摘要（PR `#4163` / `#5899`）；
   - `stop/delete/start` 时取消 `create_node` +5s 存活检查防误报（PR `#4044` / `#5943`）；
   - `SIGTERM`/退出时显式终止自有 `codex-app-server` 子进程防孤儿进程（PR `#4159` / `#5905`）。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.4
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.4
```
