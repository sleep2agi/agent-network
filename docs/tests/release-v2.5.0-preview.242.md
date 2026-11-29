# agent-node 2.5.0-preview.242

配套 CLI `agent-network 2.3.0-preview.278`（本次不动 CLI 版本，只抬配对常量到 .242）。

## Why

- **#3817 / `8564c356`**：Windows 节点回复里的盘符路径（`C:\\…`、`C:/…`、`/C:/…`）现在能解析并自动上传；裸 `/…` 路径里的 `%20` 也 decode（带空格/中文文件名不再判「不存在」）。
- **#3821 / `ec8e8530`**：回复附件上限按**成功数**算（扫描上限 50、成功上限 6），前面失败的链接不再吃掉配额；超过 6 个的显式标注「超过 6 个附件上限」，不再静默留在正文里。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.242 @sleep2agi/agent-network@2.3.0-preview.278
```

## Upgrade

已装旧版的机器：

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.242
anet pair   # 应显示 agent-network 2.3.0-preview.278 / agent-node 2.5.0-preview.242
```

不需要重启 Hub；节点进程重启后生效。旧版（≤ .241）无需特殊步骤，回复附件逻辑向后兼容。
