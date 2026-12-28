# commhub-server 0.9.21

基于 `main@99d6b02e1d20e36411bc92523c2a214bb3ee8766` 发布 `@sleep2agi/commhub-server@0.9.21`（已独立核验 `admin` 明确授权 `idem_9a72c983080f5307b88671bea3073ab8e796c21a`，关联 `#6894`、`#6895`、`#6896`、`#6888`）。

## 本版核心改动（较 `0.9.20`）

1. **组织大目标写操作审计流水与历史查询接口（`#6896` / `#6895`，PR `#4649`）**：
   - 新增独立审计表 `network_org_goals_audit` 及范围索引，记录 `create` / `update` / `clear` 操作人、前后目标摘要（自动脱敏）与文档长度，支持 SQLite / PostgreSQL 双后端事务并发串行化；
   - 新增只读分页接口 `GET /api/networks/:id/org-goals/:scope_id/history`（同网成员可读、跨网/未授权 `403`、`Cache-Control: no-store`）。
2. **实时通话 `/api/voice/realtime` `direct_async` 补齐控制绑定与 `voice_control_v1`（`#6894` / `#6527`，PR `#4648`）**：
   - 在实时通话 `direct_async` 派发路径绑定任务控制链并下发 `voice_control_v1: true`，修复活跃回合 `steer` / `interrupt` 误报 `409 changed` 问题。
3. **组织近期大目标联动项管表与节点按需查询完整重点方向（`#6888`，PR `#4647`）**：
   - `projects_list({ goal_scope_id })` 支持同网任意节点按需读取全组织或指定部门的完整目标与重点方向文档，保持跨网隔离。

## 隔离预验记录

- 基于 `main@1e009b2ea8`（含 `#4644`–`#4649`）完成 `:19091` 隔离本地源码冷启动与二次幂等重启冒烟（`GET /health` `200`、零未捕获异常、零 `SQLITE_ERROR`、零 `slow-sql`），验证 `#4649` 审计分页与跨网 `403`、`#4647` `projects_list({ goal_scope_id })`、`#4648` `voice_control_v1: true` 与 `steer`/`interrupt` `200 applied`（`voice-realtime-control.test.ts` 2/2、`org-goals-http.test.ts` 9/9 / 379 expects 全过，见 `#6895` 评论 `#94967`）。
- 生产切换前将继续执行 WAL 全量备份（`VACUUM INTO` + `quick_check: ok`）、官方 npm 离线安装至 `runtime-0-9-21` 与真库副本独立端口冒烟，并保留 `runtime-0-9-20` 回滚目录。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.21
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.21
```
