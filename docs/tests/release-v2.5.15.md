# agent-node 2.5.15

基于 `main@0330efd4e0831ce1c3cc707bfad1b1a2a3b25802` 发布 `@sleep2agi/agent-node@2.5.15`（已获 `admin` 明确授权 `idem_a0d282134be35e695d5169a0b792323220dc019f`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.15"`（`PAIRED_AGENT_NETWORK_VERSION` 暂保留 `"2.3.14"`，待 `2.5.15` 发布上架 npm 后再串行提交配对 CLI `2.3.15`）。

## 本版核心改动（较 `2.5.14`）

1. **OpenCode V2 `.env` 读取与服务自愈（`#7040` PR `#4722`、`#16` PR `#4735`、`#15` PR `#4737`）**：
   - 原生 Provider 接线严格校验并读取 `0600` 权限工作目录 `.env`；
   - 私有 `opencode serve` 增加崩溃守护监控，透出真实退出原因并在不重放前提下自动恢复回合；
   - 原生与 Hub Provider 注入 MiniMax 补齐 5 档思考 `variants` 映射。
2. **全 Runtime 组织目标注入与远端阶段上报修复（`#9` PR `#4739`、`#14` PR `#4740`、`#31` PR `#4741`）**：
   - 全 Runtime 会话首次启动自动注入有界 `org-goals-context` 组织目标；
   - 修复远端进度上报瞬时失败后同阶段事件被永久去重的问题；
   - Codex 可选 `public_summary` 事件按任务隔离输出。
3. **DSH 与 Claude Channel 通信可靠性修复（PR `#4730`、PR `#4731`）**：
   - DSH 正确向模型透传 `type=reply`（不触发自动回复）并归一化 `task_not_found`；
   - Claude Channel 上报 `peer_reply_inbox_capable`、SSE 建连自动补拉并防护 reply 行。

## 验证摘要

- `#4722`、`#4730`、`#4731`、`#4735`、`#4737`、`#4739`、`#4740`、`#4741` 全部已通过全量 CI 门禁并合入 `main`。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.15
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.15
```
