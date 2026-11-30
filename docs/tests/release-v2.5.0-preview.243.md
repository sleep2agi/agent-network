# agent-node 2.5.0-preview.243

配套 CLI `agent-network 2.3.0-preview.279`（本轮先发 node .243 并同步配对常量，随后紧跟发配对 CLI 2.3.0-preview.280 携带 #3795）。

## Why

- **#3784 / `dc2e37bd`**：`ack_inbox` 遇到 Hub 返回已签收/不存在（`already acknowledged` / `not found`）时视为良性签收成功，不再抛出异常触发 `drainInboxBatch` 无限重试循环与后续收件停摆；网络/502/401 等传输错误仍保持失败重试。
- **#3787 / `b78790a1`**：SSE supervisor 在断连满 1 小时触发 abandon 后不再永久放弃重连，转为每 5 分钟一次低频持续探测（`slowRetryAfterAbandonMs`），网络恢复后自动重连复位，解决长断网后节点静默失联问题（关联 Issue #3798）。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.243 @sleep2agi/agent-network@2.3.0-preview.279
```

## Upgrade

已装旧版的机器：

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.243
anet pair   # 应显示配对 agent-node 2.5.0-preview.243（随后配合 CLI 2.3.0-preview.280 使用）
```

不需要重启 Hub；节点进程重启后生效，向后兼容既有会话与配置。
