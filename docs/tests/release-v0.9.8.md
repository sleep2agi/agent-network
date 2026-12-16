# commhub-server 0.9.8

基于 `main` 发布 `@sleep2agi/commhub-server@0.9.8`（已获 `admin` 明确批复「可以」，`idem_2928300708ab2d1b077b2ade22382ea499f9bbde`，ANet `#6356`）。

## 本版核心改动（较生产 `0.9.7`）

1. **修复普通节点 `submit_agy_login_code` 报 `ReferenceError: alias is not defined` 及取件遗漏 `agy_login_submit` 内容（PR `#4335` / `#6346`）**：
   - 修复非 `session:` 节点路由下误引用未定义变量 `alias` 导致的弹窗登录报错；
   - `get_rules_file_request` 补齐 `agy_login_submit` 的 `content` 透传，并在取件与超时后立即清除内存一次性授权码，防止滞留与泄露。
2. **Hub 已登录订阅账号登记簿与统一额度总览 API（PR `#4337` / `#6352`）**：
   - SQLite + PostgreSQL 双栈新增 `hub_subscription_accounts`、`hub_subscription_account_nodes` 与持久删除墓碑表 `hub_subscription_account_deletions`；
   - 提供 `GET /api/hub/subscription-accounts` 与 `DELETE /api/hub/subscription-accounts/:id`（0 新增 MCP 工具）。
3. **桌面作战台受信只读 MES 代理与其它已合入 `main` 的服务端修复（PR `#4338` / `#6355`、`#4286`、`#4296`、`#4333`/`#4334` 等）**：
   - 环境变量门控 `MES_LEGION_URL` / `MES_LEGION_NETWORK_ID` 的只读 `/api/studio/mes/*` 代理（未配置默认返回 404，不向外部上游透传 Hub 凭据）；
   - 包含在途任务不误过期、单密钥多协议 Provider 路由与可选决策插件等已合入 `main` 的服务端能力。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.8
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.8
```

## 生产切换步骤（`0.9.7` → `0.9.8`）

1. 经 `release.yml` 跑通全部门禁并发布 `@sleep2agi/commhub-server@0.9.8` 至 npm `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-8`，执行 WAL 安全全量备份（`backup-before-0-9-8-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`）；
3. 在独立临时端口基于真库副本完成 smoke test（含 `/health`、普通节点假授权码 `submit_agy_login_code` → 一次取件 `agy_login_submit` + `content` → 二次取件清除验证，不涉及真实凭据）；
4. 保留 `runtime-0-9-7` 为即时回滚目标，仅切换 Hub 运行时（不动节点、CLI、App 或无关配置），平稳重启并核验生产健康、版本与节点回连。
