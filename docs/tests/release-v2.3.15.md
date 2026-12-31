# agent-network 2.3.15

基于 `main@8936ea52ea7f906bf3507c4c4a266b46b2e789ef` 发布 `@sleep2agi/agent-network@2.3.15`（已获 `admin` 明确授权 `idem_a0d282134be35e695d5169a0b792323220dc019f`），精确配对已发布至 npm `preview` 的 `@sleep2agi/agent-node@2.5.15`（`shasum=c3fa5f4b2c2c906bddaa07f25b9253aecb64c453`）。

## 本版核心改动（较 `2.3.14`）

1. **精确配对 `@sleep2agi/agent-node@2.5.15`**：
   - 更新 `PAIRED_AGENT_NETWORK_VERSION="2.3.15"` 与 `PAIRED_AGENT_NODE_VERSION="2.5.15"`，同步拉齐 `agent-node@2.5.15` 内的全部修复与能力：`#7040`（OpenCode V2 严格 `0600` `.env` 读取）、`#4730`（DSH `type=reply` 透传）、`#4731`（Claude Channel SSE 补拉与 reply 防护）、`#16`（OpenCode V2 `serve` 守护监控与崩溃自愈）、`#15`（MiniMax 5 档思考 `variants` 映射）、`#31`（Codex 按任务隔离 `public_summary`）、`#9`（全 Runtime 组织目标注入 `org-goals-context`）与 `#14`（远端阶段上报瞬时失败去重修复）。
2. **同步中英文上手指南 `preview` 通道核验版本至 `2.3.15`**（`docs-site/docs/guide/getting-started.md` 与 `docs-site/docs/en/guide/getting-started.md`）。

## Install

```bash
npm install -g @sleep2agi/agent-network@2.3.15
```

## Upgrade

```bash
anet upgrade
```
