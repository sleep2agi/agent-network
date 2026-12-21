# agent-network 2.3.7

基于 `main` 发布配对 CLI `@sleep2agi/agent-network@2.3.7`（已获 `admin` 明确批复「发版吧」，`idem_1adc5a975da69b5359bdaf3621468dfcb17e8541`），精确配对 `@sleep2agi/agent-node@2.5.7`（`PAIRED_AGENT_NETWORK_VERSION="2.3.7"` / `PAIRED_AGENT_NODE_VERSION="2.5.7"`）。

## 本版核心改动（较 `2.3.6`）

1. **精确配对 `@sleep2agi/agent-node@2.5.7`**：
   - 配对新运行时含非人类排队预算对齐 `ttl_seconds` 与在飞回合心跳续命（`#6547` PR `#4436`）、受控排队回执与 start grant（`#6499`–`#6504`）、实时通话活跃任务归属核验（`#6527` PR `#4434`）、Antigravity ACP `k=1` 重放熔断与 MCP 退避自愈（`#6444` PR `#4377`、`#4355`、`#4356`），以及 OpenCode V2 / Codex / 本地 Daemon 断线恢复加固（PR `#4319`–`#4321`、`#4389`、`#4405`、`#4412`）。
2. **同步更新双语上手指南版本声明**（`docs-site/docs/guide/getting-started.md` 与 `docs-site/docs/en/guide/getting-started.md`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.7
```

## Upgrade

```bash
anet upgrade
# 或显式安装精确配对版本：
npm install -g @sleep2agi/agent-network@2.3.7
```
