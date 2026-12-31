# commhub-server 0.9.25

基于 `main@07c06a2ad1bc3874d0b8b5e1b437a1112f38f901` 发布 `@sleep2agi/commhub-server@0.9.25`（已获 `admin` 明确授权 `idem_23716f7dc17cb0fffa785006fdba0ad80dd0bc20`）。

## 本版核心改动（较 `0.9.24`）

1. **RFC-044 跨 Hub 联邦 `externalWork()` P0 性能热修（PR `#4756`）**：
   - 新增部分索引 `idx_tasks_fed_in_active` 与 `idx_inbox_fed_out_unacked`（采用精确 `substr()` 等值谓词，兼容 SQLite 与 PostgreSQL）；
   - 重构 `externalWork()` 拆分为索引探测并消除 `OR` 引起的 `SCAN nodes`，在非 `/mcp` 入口对人类会话令牌（`utok_`）与未绑定节点的网络令牌提前短路，严格保持零信任拦截语义不降级；
   - 单次检查耗时从大库实测 `178.2ms` 降至 `< 0.03ms`，支持大型生产 Hub（如 `y.vansin.top`）安全开启 `COMMHUB_FEDERATION_MESSAGING=1`。

## 隔离预验与生产切换计划

- PR `#4756` 已通过 32/32 全量 CI（含真实 PostgreSQL 套件与 `EXPLAIN QUERY PLAN` 回归断言）。
- `y.vansin.top` 切换前将执行 WAL 全量备份（`VACUUM INTO` + `quick_check: ok`）、官方 npm 离线安装至 `runtime-0-9-25` 与真库副本 `:19090` 带 `COMMHUB_FEDERATION_MESSAGING=1` 独立端口冒烟，并保留 `runtime-0-9-24` 回滚目录。
- `adev.hub.anet.sh` 同步经 detached worktree 构建 `anet-hub:0.9.25` 完成升级。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.25
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.25
```
