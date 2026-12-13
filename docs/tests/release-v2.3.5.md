# agent-network 2.3.5

基于 `main` 发布功能与修复升级版 `@sleep2agi/agent-network@2.3.5`（已获 `admin` 明确批复「可以」，`idem_2ac275303245c1b86c827c93dc3c79864889105c`），精确配对 `@sleep2agi/agent-node@2.5.5`（`PAIRED_AGENT_NETWORK_VERSION="2.3.5"`、`PAIRED_AGENT_NODE_VERSION="2.5.5"`）。

## 本版核心改动（较 `2.3.4`）

- 同步精确配对版本至 `@sleep2agi/agent-node@2.5.5`（Codex 5h/周额度采集 `#4219`、Codex 动态模型目录与免重启热切/Steer/上下文用量 `#4210`–`#4218`、Grok ACP `1.0.24`/`1.0.112` 与单节点 Device Code 登录 `#4221`/`#4222`/`#4226`、老节点缺失 `config.network_id` 回退修复 Hub 密钥库继承 `#4229`）；
- 同步更新中英文快速上手文档版本声明戳至 `2.3.5`。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.5
```

## Upgrade

```bash
anet upgrade
# 或显式安装：
npm install -g @sleep2agi/agent-network@2.3.5
```
