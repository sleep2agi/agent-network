# commhub-server 0.9.12

基于 `main@dc084170d31a13560144ea98b971f87dc3f65ae8` 发布 `@sleep2agi/commhub-server@0.9.12`（已获 `admin` 明确批复「可以 切吧」，`idem_51445d3de010b8f0915fa1803571de68dc6c3b2c`）。

## 本版核心改动（较 `0.9.11` 与当前生产 `0.9.10`）

1. **生产 `1.7G` SQLite 库 `report_status(idle)` 部分索引两步短路热修（`#6548` / PR `#4442`）**：
   - 拆掉 `redeliverAwaitingTasksForIdleNode` 与 `retireUnclaimedQueues` Phase A 中的 `task_queue_receipts JOIN tasks`，改为 Step 1 独立查询 `SELECT task_id FROM task_queue_receipts WHERE awaiting_idle_redeliver = 1 LIMIT 500` 直接命中部分索引 `idx_task_queue_receipts_awaiting_idle`（无待续投单时 `0` 行短路，完全不扫 `tasks` 大表；`1.7G` 真实生产库副本实测单次 `0.0126 ms`，消除 `0.9.11` 在无 `ANALYZE` 统计表下 SQLite 优化器选错连接顺序引发的 `20–45s` 慢查询）；Step 2 仅按 `WHERE task_id IN (...)` 主键查 `tasks` 并按 FIFO 排序；
   - `patrolPendingTaskExpiry` 移除逐行相关 `NOT EXISTS` 子查询，恢复 `0.9.10` 原查询计划并在无 `ANALYZE` SQLite 测试中锁死 `EXPLAIN QUERY PLAN`。
2. **实时通话受控语音指令接口（`#6527` / PR `#4433`）**：
   - 上线受控语音任务接口（`/api/voice/tasks` 与 `/api/voice/control`）并在 `/api/voice/config` 声明 `voice_tasks_v1: true`，全网在线节点均支持通话内语音确认派单与进度/摘要播报；对已声明 `voice_control_v1: true` 的 `codex-app-server` 节点（`agent-node >= 2.5.7` 且由节点 Owner 发起）支持同回合受控语音插话追加与停止。
3. **排队超时自动兜底、受控排队回执与收件箱 70 倍索引提速（继承 `0.9.11` 全部合入）**：
   - 未开工 0 副作用排队超时任务自动续投（`#6546` / `#6548`，PR `#4437`）与受控排队回执、串行撤单、10 分钟改派体系（`#6500`–`#6515`）；
   - `GET /api/messages?scope=user` 覆盖索引 ~70 倍提速（`#6423` / PR `#4373`）及存储鉴权与依赖安全加固。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.12
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.12
```
