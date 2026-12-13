# commhub-server 0.9.7

基于 `main` 发布 `@sleep2agi/commhub-server@0.9.7`（已获 `admin` 明确批复「可以」，`idem_8f1415a9cb47bffbc7814903753b98ce69033fdf`）。

## 本版核心改动（较生产 `0.9.6`）

1. **修复 `codex-app-server-sdk` 热切思考深度报 `invalid_patch` 及热切模型后底栏显示旧模型（PR `#4240` / `#6184`）**：
   - 将 `codex-app-server-sdk` 纳入 `CODEX_CONFIG_FLAG_RUNTIMES` 与 `copresenceFullAccess`，修复 `通信牛` 等 Codex SDK 节点切换思考深度报错；
   - 心跳 `report_status` 携带可信 `config_snapshot.model` 时同步更新 `nodes.model` 与 `sessions.model`，彻底消除免重启热切模型后底栏残留旧模型名的问题。
2. **Grok ACP 热配置与周/月周期额度投影（PR `#4235` / `#4237`，`#6174` / `#6182`）**：
   - Hub 正式识别 `grok-sdk` 运行时的 Grok ACP 热配置下发；
   - `grok-quota-sanitize.ts` 补齐 `billing_cycle`（`weekly` / `monthly`）双层脱敏投影，对齐客户端周/月额度可视化展示。
3. **OpenCode V2 共享服务按节点授权部署命令使用保险库密钥 Hub 侧支撑（PR `#4246` / `#6188` PR 2）**：
   - SQLite + PostgreSQL 双栈幂等迁移 `secret_grants.usage_scope`（默认 `runtime_env`，完整保留 `#5867` 通用环境拒授防线）；
   - 新增节点令牌鉴权实时 X25519 租约端点 `POST /api/node/secret-broker/lease` 与自检回执 `POST /api/node/secret-broker/verify-ack`（0 新增 MCP 工具，保持 `tools/list` 预算余量），以及诚实四态状态机与向后兼容 `/api/nodes` 投影。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.7
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.7
```

## 生产切换步骤（`0.9.6` → `0.9.7`）

1. 经 `release.yml` 跑通四道门禁并发布 `@sleep2agi/commhub-server@0.9.7` 至 npm `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-7`，执行 WAL 一致性全量备份（`VACUUM INTO backup-before-0-9-7-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`）；
3. 在独立临时端口 `:19090` 基于真库副本完成 smoke test（验证 `/health`、`usage_scope` 幂等迁移、`codex-app-server-sdk` 思考深度校验、`grok-sdk` 与 `grok_quota.billing_cycle` 投影及 `/api/node/secret-broker/lease` 鉴权拦截）；
4. 保留 `runtime-0-9-6` 为即时回滚目标，平稳切换生产并核验 SSE 与运行日志。
