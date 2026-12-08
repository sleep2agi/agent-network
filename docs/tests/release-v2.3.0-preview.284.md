# agent-network CLI 2.3.0-preview.284

配套 `@sleep2agi/agent-node@2.5.0-preview.247`（按「先 node 后 CLI」在 `agent-node@2.5.0-preview.247` 成功落地 npm 后紧跟发布；已获 `admin` 批复「可以上」，`idem_a36d0a98`）。

## 本版核心改动（较 `.283`）

- 同步配对常量 `PAIRED_AGENT_NETWORK_VERSION = "2.3.0-preview.284"` 与 `PAIRED_AGENT_NODE_VERSION = "2.5.0-preview.247"`，自动拉起含 `#6022`（Antigravity `agy` 周额度与 5h 额度零 token 采集）及 `#6012`（本机文件双向直传 + Hub `/health` `task_sender_is_node_owner` 入站归属 fail-closed）的新版 `agent-node`。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.284 @sleep2agi/agent-node@2.5.0-preview.247
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.284 @sleep2agi/agent-node@2.5.0-preview.247
```
