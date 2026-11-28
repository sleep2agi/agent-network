# agent-network (CLI) 2.3.0-preview.276

与 `@sleep2agi/agent-node` **2.5.0-preview.239** 精确配对（node `.239` 已落地，run `46163790163`）。配套 Hub `0.9.0-preview.312`。

## Why

- **精确配对 `agent-node@2.5.0-preview.239`**：
  - 支持空 `agy` 节点克隆（Daemon 侧 `normalizeClonedRuntime()` 将 `antigravity-sdk` 归一为 `antigravity-acp`，`#3963`）。
  - 补齐克隆节点 `secrets-source.json` 绑定，自动继承所属 Daemon 共享默认密钥（`#3963`）。
  - 支持 `clone.copy_secrets`：Daemon 本机 `0600` 原子复制 `node-secrets.json`、`<daemonDir>/scoped-secrets.json` `nodes[sourceNodeId]` 与旧式 `secrets.env`，零明文经 Hub、严格过滤 `ntok_`/`utok_`/`atok_` 与外部机器人凭据（`#3963`）。
  - 启动迟到补发忽略超过 24 小时的过期记录（`#3960`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0-preview.276 @sleep2agi/agent-node@2.5.0-preview.239
```

## Upgrade

```bash
anet pair     # 应显示 2.3.0-preview.276 / 2.5.0-preview.239
anet upgrade
```
