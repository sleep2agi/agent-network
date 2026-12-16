# commhub-server 0.9.9

基于 `main@1af79d9c0581d931fe18036a2011ec1a18c3bb74` 发布 `@sleep2agi/commhub-server@0.9.9`（已获 `admin` 明确授权「上啊上啊 / 上线啊」，`idem_46ddb6d91404045573356e457eb7554edac3279a` & `idem_eaf08e02276fcec6e39665326c68c78ab5f3d957`，ANet `#6372`）。

## 本版核心改动（较生产 `0.9.8`）

1. **修复按节点聚合 Token 消耗在多历史会话下重复翻倍（PR `#4344` / ANet `#6372`）**：
   - 将 `server/src/node-token-usage.ts` 中 `readTokenUsage()` 的 `LEFT JOIN sessions` 替换为相关标量子查询，确保同一 `(node_id, network_id)` 存在多条历史/当前 `sessions` 记录时，每条 `node_token_usage` 事实仅计入一次，消除 `900 → 1800` 等倍数重复统计；
   - 节点存在时优先取 `nodes.alias`，节点删除后按同网络最新 `updated_at DESC, resume_id DESC` 回退非空 `sessions.alias`；
   - 同步补齐多会话去重回归单测（`server/src/node-token-usage.test.ts`），无数据库 schema 变更，SQLite / PostgreSQL 双栈兼容。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.9
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.9
```

## 生产切换步骤（`0.9.8` → `0.9.9`）

1. 经 `release.yml` 跑通全部门禁并发布 `@sleep2agi/commhub-server@0.9.9` 至 npm `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-9`，执行 WAL 安全全量备份（`backup-before-0-9-9-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`）；
3. 在独立临时端口基于隔离库与真库副本完成 smoke test（含 `/health`、多会话节点 `/api/token-usage` 去重回归、旧客户端 API 兼容校验）；
4. 保留 `runtime-0-9-8` 为即时回滚目标，仅切换 Hub 运行时（不动节点、CLI、App 或无关配置），平稳重启并核验生产 `/health`、版本指纹与节点回连。
