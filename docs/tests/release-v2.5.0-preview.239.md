# agent-node 2.5.0-preview.239

与 `@sleep2agi/agent-network` (CLI) **2.3.0-preview.275** 兼容；CLI `2.3.0-preview.276` 起精确配对到本版本。配套 Hub `0.9.0-preview.312`+。

## Why

- **支持空 `agy` 节点克隆 + 节点专属密钥本机跟随复制（`#3963`，替代 `#3831`）**：
  - Daemon 侧 `normalizeClonedRuntime()` 将 `antigravity-sdk` 归一为 `antigravity-acp`（并保留 `opencode-sdk`/`opencode` → `opencode-cli`），解决克隆 `agy` 节点被本地 allowlist 拒绝的问题。
  - 修复 `handleCloneNodeDoorbell` 缺失 `providerScope` 与 `secrets-source.json` 绑定的问题，克隆子节点自动继承所属 Daemon 共享默认密钥。
  - 支持 `clone.copy_secrets`：在 Daemon 本机 `0600` 原子复制 `node-secrets.json`、`<daemonDir>/scoped-secrets.json` 对应 `nodes[sourceNodeId]` 条目（持 `.scoped-secrets.lock`、`revision++`）与旧式 `secrets.env`，零明文经 Hub、日志仅记数量，严格过滤 `COMMHUB_TOKEN`/`ANET_TOKEN`/`ntok_`/`utok_`/`atok_`、外部机器人凭据与 `auth.json`。
- **启动迟到补发 24h 过期过滤（`#3960`）**：`late-reply-store` 启动补发仅重放 24 小时内的未送达记录，过期或缺失时间戳的旧记录不再补发。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.239 @sleep2agi/agent-network@2.3.0-preview.275
```

## Upgrade

```bash
anet pair     # 应显示 2.5.0-preview.239
anet upgrade
```
