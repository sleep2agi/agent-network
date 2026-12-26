# commhub-server 0.9.19

基于 `main@d598a8de2358b03080c34a93de897a9b474396ad` 发布 `@sleep2agi/commhub-server@0.9.19`（已获 `admin` 明确授权上线，`idem_e854f54c165cfb6b1fb2a8c6b5574168e98248c8`，关联 `#6846`）。

## 本版核心改动（较 `0.9.18`）

1. **并行任务上限支持在运行中热调（含主会话 2–8 槽，默认关闭，`#6836`，PR `#4598`）**：
   - `server/src/config-apply-validate.ts`、`server/src/parallel-sessions.ts`、`server/src/tools.ts` 对已开启并行且上报 `live_resize_max=8` 能力的托管节点，支持在任务执行中调整并行上限（2–8 槽）并保留原有配置版本校验与管理员权限约束；
   - 未显式配置时严格保持默认关闭（零存量节点配置下发、零扰动）；未上报该能力的旧节点与旧客户端完全保持原有 `2–4` 槽与空闲态修改约束，向后兼容无破坏性变更。

## 隔离预验记录

- 基于 `main@d598a8de2358b03080c34a93de897a9b474396ad` 在 `/dev/shm` 隔离目录完成服务端定向回归测试（`parallel-sessions-http.test.ts` + `config-apply-validate.test.ts`：**102 pass / 0 fail / 349 expectations**）及独立临时端口 `:19091` 本地源码 `/health` 冒烟（`"ok":true,"status":"ok"`）。
- 生产切换前将继续执行 WAL 全量备份（`VACUUM INTO` + `quick_check: ok`）、离线包真库副本临时端口冒烟并保留 `runtime-0-9-18` 回滚目录。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.19
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.19
```
