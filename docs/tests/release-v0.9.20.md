# commhub-server 0.9.20

基于 `main@6373cf08804e6d8f22b5399ef883e75fe6401c8b` 发布 `@sleep2agi/commhub-server@0.9.20`（已独立核验 `admin` 明确授权 `idem_9fd7c02120b752b6c6ae54d263a8097fde68cb5e` 承接 `idem_c72458853e5ea74a3b929196c41128e03aed8e3f`，关联 `#6870`、`#6853`）。

## 本版核心改动（较 `0.9.19`）

1. **Codex 并行自动分配独立图片任务能力透传（`#6870`，PR `#4615`）**：
   - Hub 仅对在线且已启用并行的 `codex` / `codex-app-server` 节点透传 `image_workers` 能力快照，支撑客户端在纯图片、非引用且节点具备能力时开放「自动 / 主会话」路由选择，保留主会话续聊与旧客户端/旧节点向后兼容。
2. **同 `node_id` 改名后 pending inbox 与在途 reply 身份连续性兼容（`#6853` / Refs `#6482`, `#1532`，PR `#4611`）**：
   - 为 `rename_txn` 补齐 `node_id` 绑定，兼容同节点改名后待收件箱（`get_inbox`/`ack_inbox`）与在途回复的身份校验，保持跨节点伪造 fail-closed 防护不变。

## 隔离预验记录

- 基于 `main@6373cf08804e6d8f22b5399ef883e75fe6401c8b` 在 `/dev/shm` 隔离目录完成独立临时端口 `:53893` 本地源码 `/health` 冒烟（`HTTP 200`，`"ok":true,"status":"ok"`、`v3_auth=true`、`max_gap_ms=0`）及定向服务端回归测试（`parallel-sessions-http.test.ts` + `rename-identity-inbox-reply-http.test.ts`：**5 pass / 0 fail / 108 expectations**）。
- 生产切换前将继续执行 WAL 全量备份（`VACUUM INTO` + `quick_check: ok`）、官方 npm 离线安装与真库副本独立端口冒烟，并保留 `runtime-0-9-19` 回滚目录。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.20
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.20
```
