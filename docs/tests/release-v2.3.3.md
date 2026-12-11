# agent-network 2.3.3

基于 `main@c29f2214` 发布补丁版 `@sleep2agi/agent-network@2.3.3`（已获 `admin` 明确批复「可以的 可以的」，`idem_1909b0683dad5b0eba043984ad0657ca40aa3ad2`），精确配对 `@sleep2agi/agent-node@2.5.3`（`PAIRED_AGENT_NETWORK_VERSION="2.3.3"`、`PAIRED_AGENT_NODE_VERSION="2.5.3"`）。

## 本版核心改动（较 `2.3.2`）

- 同步精确配对版本至 `@sleep2agi/agent-node@2.5.3`（新增 `claude-agent-sdk` 全局 Hub Provider 原子 `0600` 接入与 Vault 热轮换 `#4152`、修复 OpenCode V2 Vault `_envRef` 引用 `#4048`、同步 14 域名受控探针白名单镜像 `#4153`）；
- 同步更新中英文快速上手文档版本声明戳至 `2.3.3`。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.3
```

## Upgrade

```bash
anet upgrade
# 或显式安装：
npm install -g @sleep2agi/agent-network@2.3.3
```
