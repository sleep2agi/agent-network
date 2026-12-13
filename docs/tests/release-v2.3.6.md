# agent-network 2.3.6

基于 `main` 发布配对 CLI `@sleep2agi/agent-network@2.3.6`（已获 `admin` 明确批复「可以」，`idem_8f1415a9cb47bffbc7814903753b98ce69033fdf`），精确配对 `@sleep2agi/agent-node@2.5.6`（`PAIRED_AGENT_NETWORK_VERSION="2.3.6"` / `PAIRED_AGENT_NODE_VERSION="2.5.6"`）。

## 本版核心改动（较 `2.3.5`）

1. **精确配对 `@sleep2agi/agent-node@2.5.6`**：
   - 配对新运行时含 Grok `_x.ai/billing` 周/月周期额度自动采集上报（`#6182`、`#4237`、`#4238`），以及 OpenCode V2 共享服务下按节点授权 Vercel 部署命令使用保险库密钥的安全内核、四重身份探针与 T1–T8 端到端接线（`#6188` PR 1/3，`#4244`、`#4247`）。
2. **同步更新双语上手指南版本声明**（`docs-site/docs/guide/getting-started.md` 与 `docs-site/docs/en/guide/getting-started.md`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.6
```

## Upgrade

```bash
anet upgrade
# 或显式安装精确配对版本：
npm install -g @sleep2agi/agent-network@2.3.6
```
