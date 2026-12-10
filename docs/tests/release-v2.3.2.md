# agent-network 2.3.2

基于 `main@4ffc68d0` 发布补丁版 `@sleep2agi/agent-network@2.3.2`（已获 `admin` 明确批复「可以 批准」，`idem_c0824d9eaf6ccaddc8f7cae4b628de990ac1cbed`），精确配对 `@sleep2agi/agent-node@2.5.2`（`PAIRED_AGENT_NETWORK_VERSION="2.3.2"`、`PAIRED_AGENT_NODE_VERSION="2.5.2"`）。

## 本版核心改动（较 `2.3.1`）

- 同步精确配对版本至 `@sleep2agi/agent-node@2.5.2`（含 OpenCode V2 全功能 Provider 18 项受控操作：332+ 内置 Provider、API Key/动态表单/Hub Vault、OAuth/Command、多账号管理、自定义 `opencode.json` `providers` 0600 CRUD 与 Hub Provider 三协议一键下发，`#4140` / `#4141` / `#4142` / `#4144`）；
- 同步更新中英文快速上手文档版本声明戳至 `2.3.2`。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.2
```

## Upgrade

```bash
anet upgrade
# 或显式安装：
npm install -g @sleep2agi/agent-network@2.3.2
```
