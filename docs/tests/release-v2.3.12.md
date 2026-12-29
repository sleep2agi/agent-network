# agent-network 2.3.12

基于 `main@8fbbff0a2c5be5c5225d54df0a601347e15f159e` 发布 `@sleep2agi/agent-network@2.3.12`（已获 `admin` 明确授权 `idem_dec062441f30ad54f80a493188c3ca85e1df73c0`），精确配对已发布至 npm `preview` 的 `@sleep2agi/agent-node@2.5.12`（`shasum=9eda1f5510ed2a2661a6ff02b4fb2d4a93e98ffb`）与 `@sleep2agi/commhub-server@0.9.22`（`shasum=ee0b3452d7ea9ae6293b8956c325a971f0cfb9b4`）。

## 本版核心改动（较 `2.3.11`）

1. **精确配对 `@sleep2agi/agent-node@2.5.12` 与 `@sleep2agi/commhub-server@0.9.22`**（`PAIRED_AGENT_NETWORK_VERSION="2.3.12"`、`PAIRED_AGENT_NODE_VERSION="2.5.12"`）：
   - 配套交付 ModelScope 私有仓大文件流式代传（`#6970`）、Codex app-server 消除超时假空闲与解锁显式打断（`#6948`）及并行会话/收件箱稳定性加固（`#6876` / `#6877` / `#6880`）。
2. **CLI 依赖与浏览器检查加固（PR `#4632` / `#4634`）**：更新 Puppeteer 并对齐浏览器依赖图与 Playwright 版本。
3. **同步中英文上手指南 `preview` 通道核验版本至 `2.3.12`**（`docs-site/docs/guide/getting-started.md` 与 `docs-site/docs/en/guide/getting-started.md`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.12
```

## Upgrade

```bash
anet upgrade
```
