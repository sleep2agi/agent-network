# commhub-server 0.9.18

基于 `main@7e3b42609e57391afad74d5e0907971a83a34bca` 发布 `@sleep2agi/commhub-server@0.9.18`（已获 `admin` 明确授权正式发布与生产切换，`idem_edc3538b5adbea5a3067d6e75db0ce1093e35c70`）。

## 本版核心改动（较 `0.9.17`）

1. **单轮与会话 Token 台账、三态费用折算、分时人民币/美元定价及双库加固（`#6721`：`#4543`、`#4588`、`#4589`、`#4591`、`#4592`）**：
   - 新增单轮用量表 `node_turn_token_usage` 与 `POST /api/token-usage` `(network_id, node_id, turn_key)` 幂等去重入账，严格区分 `actual_cost_usd`、`estimated_cost_usd`/`estimated_cost_cny`、`api_equivalent_usd`/`api_equivalent_cny` 与 `pricing_status`（未定价保持 `null` / `unknown` 不误归零），并按可见回复关联任务与单会话 `session_usage` 累计（`GET /api/tasks/:task_id/token-usage`、`GET /api/sessions/token-usage`）。
   - 新增按可见节点拆分汇总与 UTC 自然月订阅月度对比（`#4588`），支持节点模型级 `CNY` / `USD` 单价、北京时间跨午夜分时费率窗口及 `revision` `409` 乐观锁保护（`GET/PUT /api/token-usage/pricing`，`#4592`），并修复 PostgreSQL 16 `node_token_usage` `ON CONFLICT` 列名消歧、浮点参数与 `SUM(bigint)` 数值转换（`#4591`）。
2. **单节点并行任务实验模式管理员开关、容量快照回读与重启确认握手（`#6816` / `#6818`，PR `#4587`）**：
   - 默认关闭，未显式配置时对全网存量节点零配置下发、零扰动；将 `flags.experimentalMultiSession` 纳入 `SECURITY_SENSITIVE_FLAGS` 与 `RESTART_REQUIRED_FLAGS`，仅允许所有者/管理员在满足守护监督条件下单独提交 `2–4` 槽配置，并在节点重启回报匹配的 `multi_session` 状态后才确认 `applied`。
3. **组织/部门「近期大目标」与人类成员「近期目标与 OKR」及 `org_whoami` 透出（`#6762`、`#6768`，PR `#4545`、`#4549`）**：
   - 新增 `network_org_goals` 与 `network_member_goals` 双库兼容表、`GET/PUT /api/networks/:id/org-goals(/:scope_id)`、`GET/PUT /api/networks/:id/member-goals(/:user_id)` 及节点 `org_whoami` 的 `org_goals` / `owner_goals` / `team_goals` 全景透出。
4. **收件箱可执行任务防饿死、通话队列查询与安全/性能加固（`#4548`、`#6645`、`#6689`、`#5379`、`#6363`、`#5883`、`#5396`、`#5366`、`#5976`）**：
   - `get_inbox` 可执行 `task`/`control`/`broadcast` 优先于历史未 ACK `reply`/`message`（`#6773`）；新增 `GET /api/nodes/:nodeId/call-queue` 只读队列接口（`#6645`）、任务优先插队 `front_rank`（`#5379`）、豆包 TTS `403/45000030` 映射 `provider_not_enabled`（`#6689`）、Daemon 无密钥 HTTPS 连通探测（`#6363`）、受管密钥环境变量黑名单加固（`#5883`）、孤儿提醒去重（`#5396`）与 `get_all_status` 作用域内存快照提速（`#5366`）。

## 隔离兼容性、迁移与回滚预演

- `tests/hub-release-compat`（`BASE_VERSION=0.9.17`，`APP_TAGS=desktop-v0.2.807`）：Phase A 62 步 REST/MCP 契约 `check_failures=0`（`report_status.config_snapshot` 仅新增可选子属性 `multi_session` 与 `provider_reachability`），Phase B 同库 `0.9.17 → 0.9.18 → 0.9.17 → 0.9.18` 升级/回滚/重升 `upgrade_check_failures=0`。
- `/dev/shm` 独立 WAL 库与随机本地端口端到端预演（`28/28 PASS`）：覆盖 `0.9.17 → 0.9.18 → 0.9.17` 热升与回滚、`tools/list` 工具数恒定（`owner=67`、`node=64`）、默认关闭 `multi_session` 与混改/普通成员越权拦截、`CNY` 跨午夜分时费率与 `409` 乐观锁、单轮去重与任务/会话双币回读、OKR `org_whoami`、25 条未 ACK 非任务消息下可执行任务优先投递防饿死及 `0` `slow-sql`。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.18
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.18
```
