# commhub-server 0.9.0

基于 `main@23b39057` 发布首个干净 SemVer 正式版 `@sleep2agi/commhub-server@0.9.0`（已获 `admin` 明确批复「都上」，`idem_55dfb327`）。

## 本版核心改动（较生产 `.320` 及历史 `latest` `.280`）

1. **定时巡检忙态静默顺延（PR `#4107` / `#6025`，`435c15f7`）**：
   - 自动触发的 `interval` + `overlap_policy="skip"` 定时巡检在目标节点正忙非定时长任务（同网 24h 内存在非 `scheduler` 开放任务且节点新鲜处于 `working`/`busy`/`running`）时，记录可审计的 `skipped`（`error_code="target_busy"`，豁免空转自动暂停），零 `tasks` / `inbox` / SSE 写入，并按 `clamp(every_seconds, 120s, 300s)` 短顺延（可用 `COMMHUB_SCHEDULE_BUSY_DEFER=0` 关闭）；
   - `once` / `daily` / `weekly` / 手动 `run-now` / `overlap_policy="allow"` 全部豁免。
2. **正式版发布与晋级流水线加固（PR `#4108`，`23b39057`）**：
   - `promote-latest.yml` 闸 3 升级为严格 SemVer 2.0.0 §11 比较器（`0.9.0 > 0.9.0-preview.280`）；`release.yml` Gate 4 显式指定 `--channel preview` 解除干净 SemVer 预览烟测阶段死锁。
3. **包含 `.280` → `.320` 期间全部已验证线上能力**：
   - Antigravity (`agy`) 周额度与 5 小时剩余额度零 DDL 净化投影（`#6022` / `#4098`）；
   - 本机文件直传 `local_only` 校验与入站归属权 `task_sender_is_node_owner` 能力协商（`#6012` / `#4094` + `#4097`）；
   - 远程实时过程步骤 SSE、Hub 技能中心、群发默认门控、密钥 Vault 与多网络隔离加固。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.0
```

## 两阶段发布与生产升级步骤（`.320` → `0.9.0`）

1. 经 `release.yml` 跑通四道门并发布 `@sleep2agi/commhub-server@0.9.0` 至 `preview` 通道；
2. 离线预装至 `~/.commhub/runtime-0-9-0` 并在独立临时端口完成真库副本 smoke test（含 `/health`、`/api/nodes` 鉴权与 `target_busy` 兼容核验）；
3. 执行 WAL 一致性全量备份（`VACUUM INTO backup-before-0-9-0-<TS>.db` + `PRAGMA quick_check` + `chmod 0600`），保留 `runtime-0-9-0-preview-320` 为回滚目标，切换生产并核验 SSE 与运行日志；
4. 满足 ≥30 分钟真实环境烟测且 `main` 全量 `qa.yml` 矩阵绿灯后，执行 `promote-latest.yml` 将 `@sleep2agi/commhub-server@0.9.0` 正式推为 npm `latest`。
