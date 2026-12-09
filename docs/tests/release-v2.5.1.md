# agent-node 2.5.1

基于 `main@134383f4` 发布补丁版 `@sleep2agi/agent-node@2.5.1`（已获 `admin` 明确批复「可以可以可以可以。」，`idem_9b809557f1ee34421e1dc9983baaea14a2b4a06a`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.1"`。

## 本版核心改动（较 `2.5.0`）

1. **OpenCode V2 Token/Cost 增量上报与活跃会话上下文占比采集（PR `#4128` / `#6047`）**：
   - 基于 `@opencode/cli@2.0.22` 实测接口采集 `costUsd` 增量与节流心跳 `opencode_usage` 上下文快照（`context_tokens`、`context_limit` 等），与 Hub `0.9.1` 及客户端 `v0.2.677` 上下文圆环端到端打通。
2. **修复 `remote-stage` 节流窗吞掉 `tool_call` 工具步骤与标签归一化（PR `#4132` / `#6057`）**：
   - 新增 `stage === "tool"` 高优先级保真 FIFO 队列（上限 12），1.5s 节流窗内绝不被 `thinking` / `responding` 覆盖，对齐 Hub 令牌桶限流并串行化在途请求防止 `stepCount` 乱序丢弃；
   - 多 Runtime（ACP / Claude / Codex / OpenCode V2 / Codex App-Server）`callId` 本地去重保真（不入线协议），归一化 `default_api:*` / `mcp__*` / `call_mcp_tool` / 裸 ACP `kind` 中文动作名并补齐 `~/`、`/usr/` 路径脱敏。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.1
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.1
```
