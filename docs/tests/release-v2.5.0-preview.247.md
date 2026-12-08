# agent-node 2.5.0-preview.247

配套 CLI `@sleep2agi/agent-network@2.3.0-preview.284`（按「先 node 后 CLI」先发 `agent-node 2.5.0-preview.247` 并同步 `PAIRED_AGENT_NODE_VERSION`，随后紧跟发配对 CLI `2.3.0-preview.284`；已获 `admin` 批复「可以上」，`idem_a36d0a98`）。

## 本版核心改动（较 `.246`）

1. **Antigravity (`agy`) 周额度与 5 小时剩余额度零 token 采集与上报（PR `#4098` / `#6022`，`fd687233`）**：
   - 仅在 `RUNTIME === "antigravity"` 启用，无 shell 异步调用 `agy usage --json`（≤10s 超时、单飞互斥锁、`windowsHide: true`），规范化 `AgyQuotaSnapshot` 并经 `report_status.config_snapshot.agy_quota` 上报；
   - 支持启动非阻塞探针（无 TDZ）、5 分钟 `unref()` 后台刷新、回合后 30s 防抖回推、`agy acp --login` 成功后立即非节流刷新，以及 `needs_login` 立即覆盖与 30 分钟有效缓存降级。
2. **本机节点文件双向直传与入站归属权严格 fail-closed（PR `#4094` + `#4097` / `#6012`，`504bf234` + `25ecfc40`）**：
   - 支持同机客户端与本机节点附件走安全相对路径与本机 `reply-index.json` 双向直传，大文件免绕 Hub 往返；
   - 接入 Hub `/health` `task_sender_is_node_owner` 能力探测与 fail-closed 门禁，面对老 Hub 或探测失败一律拒绝伪造 `sender_is_node_owner: true`（仅放行本节点自身 `reply-index.json`）。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.247
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.247
```
