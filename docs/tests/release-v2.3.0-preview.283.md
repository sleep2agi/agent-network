# agent-network CLI 2.3.0-preview.283

精确配对 `@sleep2agi/agent-node@2.5.0-preview.246`（已获 `admin` 批复，`idem_26042b20`）。

## Why

- **配对 `@sleep2agi/agent-node@2.5.0-preview.246`**：对齐 `#6005` P0 真机热保活 0% 命中率根因热修（PR `#4088` → `main@f20b8a17`，三层剔除 `CURRENT_TASK_ID`、新增脱敏 INFO 级 `warm=hit/miss` 日志、默认保活 TTL 15m → 60m、`checkAgyReadiness` 5 分钟成功态缓存）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.283 @sleep2agi/agent-node@2.5.0-preview.246
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.283 @sleep2agi/agent-node@2.5.0-preview.246
anet pair
```

按 `admin` 指定首批节点名单灰度升级并仅重启目标节点进程即可生效，向后兼容既有配置与会话。
