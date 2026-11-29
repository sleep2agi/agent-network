# agent-node 2.5.0-preview.241

与 `@sleep2agi/agent-network` (CLI) **2.3.0-preview.277** 配对；CLI `2.3.0-preview.278` 起精确配对到本版本。配套 Hub `0.9.0-preview.314`+。

## Why

- **密钥授权与分发 Phase 2/3 的节点端（`#3977` / `#3979`）**：声明式授权、离线补发、一键轮换、秒级吊销；高敏密钥走 `memory_only` 纯内存态 + X25519 端到端信封加密，节点侧只在内存解封，不落盘、不进日志。
- 同版带 `#3971`（把已配置的密钥**变量名**告诉所有运行时，绝不透出值）。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.241 @sleep2agi/agent-network@2.3.0-preview.277
```

## Upgrade

```bash
anet pair     # 应显示 2.5.0-preview.241
anet upgrade
```
