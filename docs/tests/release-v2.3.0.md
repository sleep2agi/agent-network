# agent-network 2.3.0

基于 `main@a755d437` 发布首个干净 SemVer 正式版 `@sleep2agi/agent-network@2.3.0`（已获 `admin` 明确批复「都上」，`idem_55dfb327`），精确配对已发布的 `@sleep2agi/agent-node@2.5.0`。

## 本版核心改动（较 `.284` 及历史 `latest` `.221`）

1. **精确配对 `@sleep2agi/agent-node@2.5.0` 与干净 SemVer 比较（PR `#4110` + `#4111`）**：
   - `PAIRED_AGENT_NETWORK_VERSION="2.3.0"`、`PAIRED_AGENT_NODE_VERSION="2.5.0"`；
   - `newerAgentNodeVersionHint` 支持 SemVer 2.0.0 正式版与预览版比较（例如已装 `2.5.0` 而旧 CLI 钉 `2.5.0-preview.247` 时给出清晰升级指引）。
2. **包含 `.221` → `.284` 期间全部已验证能力**：
   - `anet skill` 技能管理命令族、OpenCode V2 共存与安全配对、`anet pair` Node 引擎版本提示与多端安装体验加固。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.0 @sleep2agi/agent-node@2.5.0
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-network@2.3.0 @sleep2agi/agent-node@2.5.0
```
