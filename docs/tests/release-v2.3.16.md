# agent-network 2.3.16

基于 `main@0ebf55aab4b2983479db0940e24c78aff4882034` 发布 `@sleep2agi/agent-network@2.3.16`（已获 `admin` 本人直接授权 `idem_f26434f2add85484af4fc7b4022d46498575ad58`），精确配对已发布至 npm `preview` 并完成匿名全量 tarball 字节核验的 `@sleep2agi/agent-node@2.5.16`（`shasum=029c19f8bc02a26f0c653c528e795ee3bb001b32`，`sha256=16ed6313ce560befd20c63b3c8b5973ae49f74b44310d0c0647cba0232d0464b`）。

## 本版核心改动（较 `2.3.15`）

1. **精确配对 `@sleep2agi/agent-node@2.5.16`**：
   - 更新 `PAIRED_AGENT_NETWORK_VERSION="2.3.16"`（`PAIRED_AGENT_NODE_VERSION="2.5.16"` 保持与已上架 npm 的 `agent-node@2.5.16` 一致），同步拉齐 `agent-node@2.5.16` 内的全部能力与修复：`#91`（PR `#4786` 企业级模型集中管理与节点级授权适配）、`#66`（PR `#4774` Studio Git worktree 元数据串行化）以及 Grok ACP 稳定性、隔离、图片协商与上下文窗口校验系列（PR `#4757`、`#4758`、`#4760`、`#4761`、`#4762`、`#4763`、`#4765`、`#4766`、`#4767`、`#4769`）。
2. **同步中英文上手指南 `preview` 通道核验版本至 `2.3.16`**（`docs-site/docs/guide/getting-started.md` 与 `docs-site/docs/en/guide/getting-started.md`；`latest` 与 `PINNED_SERVER_VERSION` floor `0.9.0-preview.47` 保持不变）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.16
```

## Upgrade

```bash
anet upgrade
```
