# agent-network 2.3.11

基于 `main@3ec71437ace910c43425c4a77742e93858dde977` 发布 `@sleep2agi/agent-network@2.3.11`（已独立核验 `admin` 明确授权 `idem_9fd7c02120b752b6c6ae54d263a8097fde68cb5e` 承接 `idem_c72458853e5ea74a3b929196c41128e03aed8e3f`，关联 `#6870`、`#6848`），精确配对已发布至 npm `preview` 的 `@sleep2agi/agent-node@2.5.11`（`shasum=50c1a699295b61bc1ed81ad033a99b9b7d48a2e2`）与 `@sleep2agi/commhub-server@0.9.20`（`shasum=df8d314b35b6270dc5d83e3060fb4ec8e49d0de1`）。

## 本版核心改动（较 `2.3.10`）

1. **精确配对 `@sleep2agi/agent-node@2.5.11` 与 `@sleep2agi/commhub-server@0.9.20`**（`PAIRED_AGENT_NETWORK_VERSION="2.3.11"`、`PAIRED_AGENT_NODE_VERSION="2.5.11"`）：
   - 配套交付 Codex 并行自动分配独立图片任务并保留主会话续聊（`#6870`，`#4615`）与 OpenCode V2 历史读失败防误判及 `left_queue_unrun` 晚到回复有界兜底（`#6848` / `#3806`，`#4609`）。
2. **同步中英文上手指南 `preview` 通道核验版本至 `2.3.11`**（`docs-site/docs/guide/getting-started.md` 与 `docs-site/docs/en/guide/getting-started.md`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.11
```

## Upgrade

```bash
anet upgrade
```
