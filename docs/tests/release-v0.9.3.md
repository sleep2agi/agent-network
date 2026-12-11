# commhub-server 0.9.3

基于 `main@074ba51e` 发布补丁版 `@sleep2agi/commhub-server@0.9.3`（已获 `admin` 明确批复「可以的 可以的」，`idem_1909b0683dad5b0eba043984ad0657ca40aa3ad2`）。

## 本版核心改动（较生产 `0.9.2`）

1. **全局 Provider 斜杠模型名、受控连通性实测与跨运行时漂移同步账本（PR `#4153` / `#6098`）**：
   - `models[]` 支持合法命名空间斜杠 `org/model`（如 `anthropic/claude-sonnet-4-5`、`deepseek/deepseek-chat`），仍严格拦截首尾 `/`、`//`、`..` 与控制字符；
   - 新增 `POST /api/providers/:id/test`（仅限网络 owner/admin，14 个受控厂商域名白名单 fail-closed、IP-Pinned `node:https` + SNI + 显式 `Host` + 禁重定向防 DNS rebinding，非白名单自定义主机返回中性 `verification: "not_checked"` 与 `probe.reason: "host_not_allowlisted"`，零 DNS / 零外发），持久化 `verification` / `verified_at` / `verification_message` / `verification_latency_ms`（SQLite + PostgreSQL 兼容）；
   - 新增 `GET /api/providers/:id/bindings` 与 `POST /api/providers/:id/sync` 实现跨运行时漂移检测与受控一键批量同步；`GET /api/providers` 既有 `compatible_runtimes` 语义 100% 不变，MCP `tools/list` 增量为 0 B。
2. **绑定账本与 `/sync` 接通 `claude-agent-sdk` + `/test` 返回上游发现模型列表（PR `#4154` / `#6106`）**：
   - 按目标节点真实 runtime（`codex-tui` / `opencode-v2` / `claude-agent-sdk`）准确落账与查询并自动修正历史错标行；`POST /api/providers/:id/sync` 节点分支支持 `claude-agent-sdk`（仅 `anthropic-messages` 兼容，不兼容按单目标隔离返回 `runtime_protocol_not_supported`）；
   - 复用 `/test` 已审阅通过的 IP-Pinned 白名单探测（零新增外发请求），`/models` 返回 200 时附带清洗去重截断的 `discovered_models?: string[]`（≤200，不落库）。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.3
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.3
```

## 生产切换步骤（`0.9.2` → `0.9.3`）

1. 经 `release.yml` 跑通四道门并发布 `@sleep2agi/commhub-server@0.9.3` 至 `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-3` 并在独立临时端口 `:19090` 完成真库副本 smoke test（含 `/health`、`/api/providers`、`/api/providers/:id/test` 与 `/bindings` 核验）；
3. 执行 WAL 一致性全量备份（`VACUUM INTO backup-before-0-9-3-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`），保留 `runtime-0-9-2` 为即时回滚目标，平稳切换生产并核验 SSE 与运行日志。
