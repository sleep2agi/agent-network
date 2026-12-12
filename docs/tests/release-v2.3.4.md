# agent-network 2.3.4

基于 `main@0401720c` 发布功能与体验升级版 `@sleep2agi/agent-network@2.3.4`（已获 `admin` 直接批复「可以」，`idem_4fcc259a888cc27126047ac5395f8481494033f1`），精确配对 `@sleep2agi/agent-node@2.5.4`（`PAIRED_AGENT_NETWORK_VERSION="2.3.4"`、`PAIRED_AGENT_NODE_VERSION="2.5.4"`）。

## 本版核心改动（较 `2.3.3`）

- 同步精确配对版本至 `@sleep2agi/agent-node@2.5.4`（数字员工个人名片本地档案解析 `#4184`、一键 Git Worktree 隔离创建与安全清理 `#4179`、Codex 脱敏登录态与单节点 Device Code 认证 `#4175`、Antigravity 脱敏账号采集与登录后强刷 `#4165`/`#4034`、以及 `#4163`/`#4044`/`#4159` 运行时稳定性修复）；
- 同步更新中英文快速上手文档版本声明戳至 `2.3.4`。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.4
```

## Upgrade

```bash
anet upgrade
# 或显式安装：
npm install -g @sleep2agi/agent-network@2.3.4
```
