# agent-network (CLI) 2.3.0-preview.278

与 `@sleep2agi/agent-node` **2.5.0-preview.241** 精确配对。配套 Hub `0.9.0-preview.314`+。

## Why

- **只更新配对常量**：`PAIRED_AGENT_NODE_VERSION` 指到 `2.5.0-preview.241`（密钥授权 Phase 2/3 节点端 + `#3971` 变量名提示）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.278 @sleep2agi/agent-node@2.5.0-preview.241
```

## Upgrade

```bash
anet pair     # 应显示 2.3.0-preview.278 / 2.5.0-preview.241
anet upgrade
```
