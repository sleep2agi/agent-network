# agent-network (CLI) 2.3.0-preview.279

与 `@sleep2agi/agent-node` **2.5.0-preview.242** 精确配对。配套 Hub `0.9.0-preview.314`+。

## Why

- **只更新配对常量**：`PAIRED_AGENT_NODE_VERSION` 指到 `2.5.0-preview.242`。
- 该节点版本修两处回复附件问题：Windows 盘符路径（`C:\…`/`C:/…`/`/C:/…`）与裸 `/…` 的 `%20` 现在能解析上传；附件上限按成功数算（扫描 50 / 成功 6），失败的链接不再吃配额，超额显式标注（`#3817` / `#3821`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.279 @sleep2agi/agent-node@2.5.0-preview.242
```

## Upgrade

```bash
anet pair     # 应显示 2.3.0-preview.279 / 2.5.0-preview.242
anet upgrade  # 已装旧版的机器：按 pair 打印的精确版本升级
```

升级不需要重启 Hub；节点进程重启后用新逻辑。旧版本的回复附件行为向后兼容。
