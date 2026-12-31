# agent-network 2.3.14

基于 `main@480120b1901da92125fe44a5bd5c5bb1a27bf1ca` 发布 `@sleep2agi/agent-network@2.3.14`（已获 `admin` 明确授权 `idem_5454ac73c91a11fd8c1cab6a8117a30f3dcafc54`），精确配对已发布至 npm `preview` 的 `@sleep2agi/agent-node@2.5.14`（`shasum=6d9c88e06677bc3034d6e26bb76c77ba12b8fe70`）。

## 本版核心改动（较 `2.3.13`）

1. **精确配对 `@sleep2agi/agent-node@2.5.14`**：
   - 更新 `PAIRED_AGENT_NETWORK_VERSION="2.3.14"` 与 `PAIRED_AGENT_NODE_VERSION="2.5.14"`，同步拉齐 `agent-node@2.5.14` 内的四项修复与能力：`#7027`（`codexHome` 为 `null` 判空保护）、`#7030`（Codex 重登回收旧 `codex-app-server` 并清 `error` 态）、`#7033`（`codex_login_start` 前自动创建缺失 `codexHome` 目录）与 `#7036`（OpenCode V2 无初始 `model` 启动 loopback 并延迟建会话）。
2. **同步中英文上手指南 `preview` 通道核验版本至 `2.3.14`**（`docs-site/docs/guide/getting-started.md` 与 `docs-site/docs/en/guide/getting-started.md`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.14
```

## Upgrade

```bash
anet upgrade
```
