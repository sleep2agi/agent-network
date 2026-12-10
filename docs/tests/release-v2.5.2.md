# agent-node 2.5.2

基于 `main@bae34672` 发布补丁版 `@sleep2agi/agent-node@2.5.2`（已获 `admin` 明确批复「可以 批准」，`idem_c0824d9eaf6ccaddc8f7cae4b628de990ac1cbed`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.2"`。

## 本版核心改动（较 `2.5.1`）

1. **OpenCode V2 原生 Provider Loopback 客户端与共享强脱敏契约（PR `#4140` / `#6073`）**：
   - 新增 14 项受控操作契约（`list_integrations` / `get_integration` / `connect_key` / `oauth_*` / `command_*` / `list|rename|activate|delete_credential`），完整兼容 `@opencode/cli@2.0.22` 全部 332+ 内置 Provider、动态 `Form.Fields`、OAuth/Command 登录与多账号管理；
   - 严格 loopback（`127.0.0.1` / `[::1]`）校验、防路径穿越与重定向、白名单 DTO 强脱敏（绝不透出 API Key / OAuth token / Basic 凭据），写操作成功后自动重读 `/api/model` 返回最新目录快照。
2. **OpenCode V2 自定义 `opencode.json` `providers` 私有 `0600` CRUD 与 Hub Provider 映射（PR `#4141` / `#6075`）**：
   - 支持自定义 `providers` 增删改查（保留非 `providers` 字段与无关 `.env` 行、`0600` 原子写入、清理孤立 `CUSTOM_*` 键、拒绝 symlink/非 `0600`/保留 env 前缀/非 `https://` URL，增补 `@opencode/ai/providers/anthropic` 包支持）；
   - 新增 `mapHubProviderToOpenCodeV2Custom` 支持 `openai-responses`、`openai-chat-completions`、`anthropic-messages` 三协议无损转换。
3. **OpenCode V2 Provider SSE 门铃执行、Daemon 托管代执行与目录热刷新（PR `#4142` / `#6074` + PR `#4144` / `#6082`）**：
   - 接入 `opencode_v2_provider_request` SSE 门铃与全部 18 项受控 op（14 原生 + 4 自定义/Hub Provider 下发），变更成功后立即刷新 `lastCatalogReport` 并触发即时心跳上报 `config_snapshot.opencode_catalog`。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.2
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.2
```
