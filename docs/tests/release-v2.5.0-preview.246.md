# agent-node 2.5.0-preview.246

配套 CLI `agent-network 2.3.0-preview.283`（按「先 node 后 CLI」先发 `agent-node 2.5.0-preview.246` 并同步 `PAIRED_AGENT_NODE_VERSION`，随后紧跟发配对 CLI `2.3.0-preview.283`；已获 `admin` 批复，`idem_26042b20`）。

## Why

- **修复 `#6005` `.245` 真机热保活命中率 0% P0 根因（PR `#4088` → `main@f20b8a17`）**：
  - `cli.ts` 每轮写入 `process.env.CURRENT_TASK_ID`，原先被 `computeAcpWarmContextKey()` 算进 `contextKey` 哈希且通过 `acp-runner/client.ts` 漏进常驻子进程环境，导致热缓存每轮 100% miss 杀掉健康 `agy acp` 进程重建；现已三层剔除 `CURRENT_TASK_ID`（`contextKey` + `childEnv` + `client.start` `omitEnvKeys`），恢复真正跨回合热复用。
  - 新增脱敏 INFO 级日志：`[antigravity] warm=hit session=<8char>` / `warm=miss(reason=...)`，实机可一眼观测热命中率。
  - 默认 `agy` 热保活空闲 TTL 由 15 分钟提升至 **60 分钟**（仍支持 `ANET_AGY_WARM_IDLE_TTL_MS` 覆盖与 `0` 关闭）。
  - `checkAgyReadiness()` 增加 5 分钟进程内成功态缓存（按 `(bin, AGY_ACCEPTED_VERSION, AGY_STRICT_VERSION, PATH)` 建键，失败态不缓存），消除每轮重复同步 `spawnSync`。

## Verification

- PR `#4088`（`c757dd48`）GitHub CI **38/38 全绿 / 52 skipped / 0 failure**；
- `通信欧` 终审零 blocker 放行，本地 100 条定向单测（`antigravity` 23 / `grok-build-acp` 63 / `acp-runner` 14）与 `通信鸽2号` 148 条回归单测全过（含跨 `CURRENT_TASK_ID` Turn 2 `reusedWarmSession === true` + 仅 spawn 1 次 + 子进程无过期 `CURRENT_TASK_ID` 硬断言）。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.246
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.246
```

按 `admin` 指定首批节点名单灰度升级并仅重启目标节点进程即可生效，向后兼容既有配置与会话，不触发全量节点升级。
