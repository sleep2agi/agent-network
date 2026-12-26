# agent-network 2.3.10

基于 `main@ab38eeb43fa6fd87d2e8a0fa420897d81bc2eba2` 发布 `@sleep2agi/agent-network@2.3.10`（已获 `admin` 明确授权上线，`idem_e854f54c165cfb6b1fb2a8c6b5574168e98248c8`，关联 `#6846`），精确配对已发布至 npm `preview` 的 `@sleep2agi/agent-node@2.5.10`（`shasum=4e7dde8ab4d27fafcf58a783e73654aaee14ad77`）与 `@sleep2agi/commhub-server@0.9.19`（`shasum=669dcdbdff4286ddaa7d788a4dfffd789e5853ee`）。

## 本版核心改动（较 `2.3.9`）

1. **精确配对 `@sleep2agi/agent-node@2.5.10` 与 `@sleep2agi/commhub-server@0.9.19`**（`PAIRED_AGENT_NETWORK_VERSION="2.3.10"`、`PAIRED_AGENT_NODE_VERSION="2.5.10"`）：
   - 配套交付默认严格关闭的并行任务运行中调上限 2–8 槽（`#6836`，`#4598`）、空工作区导入项目副会话交付修复（`#6838`，`#4599`）、Antigravity ACP 后台命令未完结续等与非终态告警（`#6843` / `#3822`，`#4601`）及 `grok-build-acp` 子进程环境白名单安全加固（`#6834`，`#4584`）。
2. **同步中英文上手指南 `preview` 通道核验版本至 `2.3.10`**（`docs-site/docs/guide/getting-started.md` 与 `docs-site/docs/en/guide/getting-started.md`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.10
```

## Upgrade

```bash
anet upgrade
```
