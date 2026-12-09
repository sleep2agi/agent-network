# agent-network 2.3.1

基于 `main@af2409e3` 发布补丁版 `@sleep2agi/agent-network@2.3.1`（已获 `admin` 明确批复「可以可以可以可以。」，`idem_9b809557f1ee34421e1dc9983baaea14a2b4a06a`），精确配对已发布的 `@sleep2agi/agent-node@2.5.1`。

## 本版核心改动（较 `2.3.0`）

1. **精确配对 `@sleep2agi/agent-node@2.5.1`（PR `#4137`）**：
   - `PAIRED_AGENT_NETWORK_VERSION="2.3.1"`、`PAIRED_AGENT_NODE_VERSION="2.5.1"`；
   - 带出 `agent-node@2.5.1` 的 OpenCode V2 `costUsd` / `opencode_usage` 上下文快照采集（`#6047` / PR `#4128`）与 `remote-stage` 节流窗 `tool_call` 高优保真 FIFO 队列及多 Runtime 工具标签归一化（`#6057` / PR `#4132`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.1 @sleep2agi/agent-node@2.5.1
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-network@2.3.1 @sleep2agi/agent-node@2.5.1
```
