# agent-network (CLI) 2.3.0-preview.277

与 `@sleep2agi/agent-node` **2.5.0-preview.240** 精确配对。配套 Hub `0.9.0-preview.313`+。

## Why

- **只更新配对常量**：`PAIRED_AGENT_NODE_VERSION` 指到 `2.5.0-preview.240`（`#3971` 密钥变量名、`#3969` 克隆 Skills/规则、`#3970` 项目目标）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.277 @sleep2agi/agent-node@2.5.0-preview.240
```

## Upgrade

```bash
anet pair     # 应显示 2.3.0-preview.277 / 2.5.0-preview.240
anet upgrade
```
