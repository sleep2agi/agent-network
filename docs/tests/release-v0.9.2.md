# commhub-server 0.9.2

基于 `main@c7574357` 发布补丁版 `@sleep2agi/commhub-server@0.9.2`（已获 `admin` 明确批复「可以 批准」，`idem_c0824d9eaf6ccaddc8f7cae4b628de990ac1cbed`）。

## 本版核心改动（较生产 `0.9.1`）

1. **右侧规则/技能/文件/日志门铃结果长轮询即时唤醒（PR `#4139` / `#6070`）**：
   - 新增纯内存唤醒器 `rules-file-waiter.ts` 与共享结果读取器 `rules-file-result.ts`，挂载 `GET /api/rules-file-results/:requestId?wait_ms=0..25000`；
   - 节点回执 `ack_rules_file_request` 或超时转化后 `<100ms` 即时唤醒等待者，消灭原客户端盲轮询白等的 `1.5–2.1s` 延迟；完整复用 SEC-1 网络隔离、`created_by_token` 归属锁与 `logs_tail` 单次读取即清除语义，零 DB 迁移、零 `tools/list` 字节增量。
2. **OpenCode V2 客户端全功能 Provider 加密 RPC 中继（PR `#4142` / `#6074`）**：
   - 新增 `POST /api/nodes/:nodeId/opencode-v2/provider` 与 `GET /api/nodes/:nodeId/opencode-v2/provider/:requestId` 长轮询端点，支持 OpenCode V2 全部 14 项原生 Provider 操作（332+ 内置 Provider 目录、API Key + 动态 `Form.Fields`、Hub Vault `secretKeyRef` 引用、OAuth/Device/Command 登录、多账号切换/重命名/删除）；
   - 全程 AES-256-GCM 密文落库、一次性 pull + 终态 ack + 90s 后台主动 TTL 定时器物理清密文、严格人类 token（`utok_`/`atok_`）鉴权与二次白名单脱敏、支持节点在线直连及离线回退在线绑定 Daemon，零 `tools/list` 字节增量。
3. **OpenCode V2 自定义 Provider CRUD 与 Hub Provider 三协议一键下发接入中继（PR `#4144` / `#6082`）**：
   - 扩展 4 项受控 op：`list_custom_providers`、`upsert_custom_provider`（支持 `apiKey`/`secretKeyRef` 互斥）、`delete_custom_provider`、`apply_hub_provider`（支持 `openai-responses`、`openai-chat-completions`、`anthropic-messages` 三协议，`enabled !== true` 返回 `409 hub_provider_disabled`）；
   - 严格保持 `/api/hub-providers` 既有 `compatible_runtimes` 输出不变，100% 向后兼容旧版客户端。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.2
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.2
```

## 生产切换步骤（`0.9.1` → `0.9.2`）

1. 经 `release.yml` 跑通四道门并发布 `@sleep2agi/commhub-server@0.9.2` 至 `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-2` 并在独立临时端口 `:19090` 完成真库副本 smoke test（含 `/health`、`/api/rules-file-results/:id`、`/api/nodes/:id/opencode-v2/provider`、鉴权与旧端兼容核验）；
3. 执行 WAL 一致性全量备份（`VACUUM INTO backup-before-0-9-2-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`），保留 `runtime-0-9-1` 为即时回滚目标，平稳切换生产并核验 SSE 与运行日志。
