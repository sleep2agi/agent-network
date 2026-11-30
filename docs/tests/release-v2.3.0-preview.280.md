# agent-network (CLI) 2.3.0-preview.280

与 `@sleep2agi/agent-node` **2.5.0-preview.243** 精确配对。配套 Hub `0.9.0-preview.314`+。

## Why

- **#3795 / `6a3370b2`**：当本机全局安装的 `@sleep2agi/agent-node` 版本高于当前 CLI 预期配对版本时，明确提示具体安装命令（升级 CLI 或对齐精确配对版本），避免含糊报错。
- **配对同步**：`PAIRED_AGENT_NETWORK_VERSION` 升至 `2.3.0-preview.280`，精确配对已发布的 `@sleep2agi/agent-node@2.5.0-preview.243`（含 `#3784` `ack_inbox` 良性已签收处理、`#3787` SSE 断连 1 小时后每 5 分钟持续探测重连）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.280 @sleep2agi/agent-node@2.5.0-preview.243
```

## Upgrade

```bash
anet pair     # 应显示 2.3.0-preview.280 / 2.5.0-preview.243
anet upgrade  # 已装旧版的机器：按 pair 打印的精确版本升级
```

升级不需要重启 Hub；节点进程重启后用新逻辑。向后兼容既有配置与会话。
