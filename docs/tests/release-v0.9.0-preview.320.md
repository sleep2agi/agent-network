# commhub-server 0.9.0-preview.320

基于 `main@fd687233` 发布 `@sleep2agi/commhub-server@0.9.0-preview.320`（已获 `admin` 明确批复「可以上」，`idem_a36d0a98`）。

## 本版核心改动（较生产 `.319`）

1. **Antigravity (`agy`) 周额度与 5 小时剩余额度零 DDL 净化与读面投影（PR `#4098` / `#6022`，`fd687233`）**：
   - 零数据库 DDL 迁移：在 `report_status` `config_snapshot` 中接收 `agy_quota`，落库前经严格白名单净化 `sanitizeAgyQuota`（非法 payload 仅丢弃该键不拒心跳，满足 `z.toJSONSchema` 与 `tools/list` 体积门禁）；
   - 读面投影至 `GET /api/nodes`（与 `agy_login_state` 同级）、`GET /api/status`（老/非 agy 节点省略以保持 `GOLDEN_RESPONSE_KEYS.statusSession` 不破，`?light=1` 不受影响）、MCP `get_all_status` 与 `get_session_status`。
2. **本机节点文件双向直传与入站归属权校验（PR `#4094` + `#4097` / `#6012`，`504bf234` + `25ecfc40`）**：
   - `server/src/uploads.ts` 支持 `local_only` 本机直传附件元数据校验（仅接受相对安全路径，不上传文件内容至 Hub）；
   - REST 与 MCP 任务入站剥离客户端伪造的 `sender_is_node_owner` 并权威写入布尔值（无主节点与未解析目标显式写 `false`），同时在 `GET /health` `capabilities` 新增 `"task_sender_is_node_owner"`，配合节点端实现新老 Hub 严格 fail-closed。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.320
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.0-preview.320
```

## 生产升级步骤（.319 → .320）

1. 离线预装至 `~/.commhub/runtime-0-9-0-preview-320` 并在独立临时端口完成真库副本 smoke test（含 `/health` `task_sender_is_node_owner`、`/api/nodes` `agy_quota` 与 `local_only` 校验）；
2. 执行 WAL 一致性全量备份（`VACUUM INTO backup-before-320-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`）；
3. 备份 `~/.local/bin/hub-daemon.sh`，将 `HUB_RUNTIME_DIR` 切换至 `runtime-0-9-0-preview-320`（保留 `runtime-0-9-0-preview-319` 为回滚目标，保留 `COMMHUB_MCP_SERVER_POOL_MAX=512` 与默认私有 S3 配置）并重启 `commhub-hub`；
4. 核验 `/health`、SSE 重连与运行日志无异常。
