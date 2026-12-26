# agent-network 2.3.9

基于 `main@e270c88a56dc232761b374a16c428496937d95e7` 发布 `@sleep2agi/agent-network@2.3.9`（已获 `admin` 明确授权正式发版，`idem_edc3538b5adbea5a3067d6e75db0ce1093e35c70`），精确配对 `@sleep2agi/agent-node@2.5.9` 与 `@sleep2agi/commhub-server@0.9.18`（`#6829`）。

## 本版核心改动（较 `2.3.8`）

1. **精确配对 `@sleep2agi/agent-node@2.5.9` 与 `@sleep2agi/commhub-server@0.9.18`**（`PAIRED_AGENT_NETWORK_VERSION="2.3.9"`、`PAIRED_AGENT_NODE_VERSION="2.5.9"`），正式交付单轮 Token 与双币费用统计（`#6721` / `#6775`）及默认关闭的 Codex 多会话并行实验槽位能力（`#6816` / `#6824`）。
2. **退出与停止时收割脱离进程组的 Claude 子孙进程**（`8356932e`，`Refs #490`）：节点退出与 `tmux` 停止路径完整清理 `ppid=1` double-fork 残留子进程。
3. **加固节点作用域密钥环境变量黑名单**（`208bb228`，`#5883`）：拦截代理、CA 证书、解释器与 Git 环境变量劫持键名。
4. **修复清单 UTF-8 原生字符保真与发版版本联动校验**（`0c4ef58a`，`#6684`），并同步中英文上手指南 `preview` 通道验证版本至 `2.3.9`。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.9
```

## Upgrade

```bash
anet upgrade
```
