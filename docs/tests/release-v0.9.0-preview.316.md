# commhub-server 0.9.0-preview.316

> **重要升级说明**：当前线上 Hub 为 `0.9.0-preview.314`，从 `.314` 升级至 `.316` **会同时带上 `.315` 的改动**（特别是 `#3986` 的 S3/OSS 孤儿 pending 上传自动删除与下载直链 300 秒 TTL，详见下方「从 `.314` 升级包含的 `.315` 行为变化」），以及 `.315` 之后合入 `main@2b59b43ab` 的 `#5867` 密库删除、授权加固与 OpenCode V2 守卫。

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.316
```

## Upgrade

```bash
# Back up the Hub SQLite/PostgreSQL database BEFORE switching.
bun add -g @sleep2agi/commhub-server@0.9.0-preview.316
```

切换前建议先在 `.314` 宿主机只读统计 `<uploadsRoot>/.index/` 中 `status === "pending"` 且超过 24 小时的外部直传条数；如需先观察再放开 `#3986` 清理，启动 `.316` 时可设 `COMMHUB_PENDING_UPLOAD_GC_HOURS=0` 关闭清扫。

## 生产升级步骤（.314 → .316，admin 回「可以」后执行）

```bash
# 1) 备份（命名沿用 backup-before-316-<时间>.db）
cd "${COMMHUB_DIR:-$HOME/.commhub}"
TS=$(date +%Y%m%d-%H%M%S)
cp commhub.db "backup-before-316-${TS}.db"
cp commhub.db-wal "backup-before-316-${TS}.db-wal" 2>/dev/null || true
cp commhub.db-shm "backup-before-316-${TS}.db-shm" 2>/dev/null || true

# 2) 升级（与 .315 相同方式；具体命令以 hub-daemon.sh 的安装路径为准）
bun add -g @sleep2agi/commhub-server@0.9.0-preview.316
# 重新生成/切换 runtime 目录后重启 Hub（保持既有 hub-daemon.sh 不动）

# 3) 冒烟：/health + 发一条消息
curl -s http://127.0.0.1:9200/health | jq '{status, status_reasons, version}'
# 用本机 token 给一个在线别名发一条消息，确认 200/ok 且对方收到

# 4) 回滚（只退二进制不够：必须连库一起回）
#   停 Hub → 用 backup-before-316-<TS>.db 覆盖 commhub.db（连带 wal/shm）→ 起 .314 runtime → /health
```

回滚判据：`/health` 出现 `vault_schema_degraded` 或 `secret_grants_schema_degraded` 时立即停机并连库回滚。

切换后立即核查 `/health`：必须确认 `status: "ok"` 且 `status_reasons: []`。若出现 `vault_schema_degraded` 或 `secret_grants_schema_degraded`，立刻停机并**连同升级前数据库备份一起回滚**（不可只退二进制）。

配套节点端版本：`@sleep2agi/agent-node@2.5.0-preview.244` + `@sleep2agi/agent-network@2.3.0-preview.281`（先升 Hub，再升 CLI + node，升级后彻底停起节点一次）。

## What changed

```text
从 .314 升级包含的 .315 行为变化 — #3986 / fddbc848（S3/OSS 孤儿 pending 自动删除 + 下载链接 300 秒 TTL）：
  · 自动清理孤儿 pending 上传对象（server/src/pending-upload-sweeper.ts、server/src/storage-relay.ts、server/src/server.ts:9494-9496）：
    - 调度时机：Hub 启动 60 秒后首次运行，之后每小时运行一次，单次删除上限 500 条（每扫 200 条让出事件循环）；设 COMMHUB_PENDING_UPLOAD_GC_HOURS=0 可完全关闭。
    - 严格清扫条件（须全部满足）：<uploadsRoot>/.index/<file_id>.json 为普通非符号链接文件、通过 validateIndexEntry、status === "pending"（调用 /api/uploads/presign 后未 complete，原本对 /api/files/:id 返回 404）、含 s3/oss storage 且 bucket/endpoint 通过 runtimeMatchesStorageMeta 与 SSRF 校验、uploaded_at 距今超过 24 小时（默认）。
    - 安全边界：永不触碰 status === "ready" 已完成文件、本地磁盘文件或 24 小时内 pending 文件；远端 5xx/网络失败保留本地索引下小时重试，删本地索引前二次校验仍为 pending。
    - 积压口径（订正）：`.314`（dbdfd0c54）起就已经**每小时跑同一套清扫**，但它只删**本地索引**、不删云端对象；因此 `.314` 宿主机上不会因为「没清扫」而堆出索引积压。从 `.315` 起同一次清扫**additionally 删除云端的对应对象**（本地索引与远端对象一起清）。
    - 因此升级到 `.316` 的首次清扫（启动 60 秒后，单次上限 500 条）只会处理**仍有本地索引**的 >24h pending 条目；**没有本地索引的历史孤儿对象不会被删除**（需要单独按桶清理，不在本次自动化范围内）。
  · 下载预签名 URL：默认有效期由 900 秒收紧至 300 秒（PUT 上传仍保持 900 秒），并强制签名 response-content-disposition: attachment 防 .html/.svg 内联 XSS。

.315 之后合入的新增改动：
#4001 / 7b390d97（安全删除保险库密钥 DELETE /api/secrets/:key）：
  · 自动吊销关联节点授权（在线即推、离线记 pending_revoke），并对仍在引用该密钥的 Provider 配置做防呆拦截。
  · 在节点回报真实清理完成（hot_applied）或节点重启换新 boot_id 且无存活孤儿/遗留 attach TUI 时收敛为 revoked_cleaned；需重启或仍在忙的节点如实保持 revoked_pending_restart / pending_revoke。
#4003 / ffd04452（密钥用途备注字段 description + 防泄密守卫）：
  · 为保险库密钥增加 description 元数据，并拦截疑似将密钥值误填进备注的提交。
#4005 / 6d8a8086（授权与可见性权限加固）：
  · 拒绝向不支持密库授权的节点下发授权；missing_secret_keys 仅对 owner/admin 可见；report_status 保留诊断字段。
#4007 / d88cb774（/health 密库表结构自检 + 异常收窄 + description 零宽字符过滤）：
  · /health 暴露 network_secrets / secret_grants 表结构健康态（vault_schema_degraded / secret_grants_schema_degraded）。
  · 收窄 vaultUpsert 捕获范围，并过滤用途备注 description 中的零宽字符。
#4013 / 46b561e6（P1 ② OpenCode 可交付密钥校验 + pending_restart 如实展示）：
  · 读取节点上报的 secret_grants_deliverable_keys，对 OpenCode 无法交付的非 Provider 密钥拒绝授权（grant_key_not_deliverable），避免误报 synced。
#4014 / 75c3e8b6（P1 ③ boot_id 与存活孤儿守卫）：
  · 同步接口接收节点 boot_id 与 has_live_orphan_child：当存在上一次启动遗留的存活子进程或未决中段回合时，拒绝通过换 boot_id 自动收敛为 revoked_cleaned（fail-closed）。
#4020 / acd47590（任务状态门禁修正）：
  · 将 task_late_replies 与卫生取消纳入 never-consume 统计口径。
#4033 / d8b1050d（Hub `clone_node` 类型名解析修复）：
  · 修复前：Hub 在 `clone_node` 里按记录里的类型名解析 runtime，遇到个别记录写法（如 claude 侧的 `claude-code` 与 `claude-code-cli` 并存）会解析不到，把**本机管理进程建的节点**误判为无法 Fork。
  · 修复后：解析顺序改为 snapshot → createRow → 唯一别名，`claude` / `grok` / `codex-app-server` / `grok-cli` 这几类由本机管理进程创建的节点不再被误拒。
  · 范围说明：**只修 Hub 侧的类型名解析**，不代表所有节点都能 Fork；节点侧 Fork 的改动（`#4024`）尚未合入。
#4038 / c39eb72e1（#5924 PR A：密库密钥分组 group_name + PATCH /api/secrets/:key/group）：
  · `network_secrets.group_name` 新列（SQLite/PG 双端迁移，老库启动自动补列）；`GET /api/secrets?include_grants=1` 返回 `group_name`（普通成员/旧客户端仍拿 `{key, updated_at}` 旧形状）。
  · 独立 `PATCH /api/secrets/<key>/group`，只接受 `group_name` 字段；跨网络隔离、Unicode 类别 + 孤立代理项校验；未知/越权返回 400/403。
#4039 / 69fc2359b（#5924 PR B：批量授权 POST /api/secrets/grants/batch）：
  · 一次请求 `{vault_keys: [...], targets: [{target_type, target_id}]}`，逐格返回 created/unchanged/conflicts/failed；旧节点不支持授权时按 `grant_target_unsupported / secret_grants_not_capable` 如实拒绝，不会假报 synced。
  · 批量写入分批让出事件循环（setTimeout(0)），并去重 daemon 子进程通知；400 节点级 /health 探针有上界。
#4032 / dedd1e4e（CLI 按 Claude 实际写盘路径查找会话）/ #4033 / d8b1050d（Hub clone_node 类型名解析）：
  · 从 `.314` 升级一并带上；详见下方条目。
#4025 / 3e277ea9（revoked_env_names 按 effectiveWithVaultEnvNames 过滤 + 遗留 attach TUI 守卫）：
  · 授权仍有效、但对应密钥已不在 network_secrets 密库里时，该环境变量名仍会列入 revoked_env_names；仅授权有效且密库中密钥仍存在的环境变量名（effectiveWithVaultEnvNames）才排除。并配合节点侧遗留 attach TUI 存活阻断过早收敛。
```

## Verified

```text
已验证（真进程 ④ 跑在 main@3e277ea91，Linux Ubuntu 24.04；此后 main 只多了 #4031 桌面站 fallback、#4032 Claude 会话目录名查找、#4033 Hub clone_node 类型名解析这三笔，均不含 ④ 覆盖的密库/授权/OpenCode 路径改动；回归与打包在本分支 rebase 后重跑）：
  · 祖先核对（git merge-base --is-ancestor）：#3986 (fddbc848)、#4001 (7b390d97)、#4005 (6d8a8086)、#4003 (ffd04452)、#4007 (d88cb774)、#4012 (10f0d8b5)、#4013 (46b561e6)、#4014 (75c3e8b6)、#4016 (80cddd2d)、#4020 (acd47590)、#4029 (763f574b)、#4025 (3e277ea9)、#4032 (dedd1e4e)、#4033 (d8b1050d) 全部已合入且为本分支祖先。
  · #3986 隔离 Hub 实测：saveNetworkStorageConfig + sweepStalePendingUploads + deleteExternalStorageObject（mock fetchFn/lookup，无外网）确认 COMMHUB_PENDING_UPLOAD_GC_HOURS=0 零扫描零删除、默认 24h 仅对 >24h pending S3 条目发 DELETE 并删索引（fresh pending / ready / local 均未动）、resolveStorageDownload 返回 expires_in=300 且带 response-content-disposition=attachment。
  · 真进程全套验证（④ 含 #7 零泄露核查，真实构建 agent-node/dist/cli.js + 真实 Hub SQLite/vault/secret-grants + 真实 @opencode/cli@2.0.22 + loopback stub LLM + 真实 codex app-server；测试机具备外网，codex 首次空 CODEX_HOME 拉起时触发过 git clone openai/plugins.git）：
    - OpenCode V2 完整真回合：P1 ①/②/③、空闲/忙时（DELAY_2500）/离线+memory_only X25519/冷停起撤销、换名 _envRef 别名、从未授权 key fail-closed（exit=1）、SIGKILL 孤儿回收（含 V2 opencode-attach.sh 0 命中）全通过。
    - codex app-server：SIGKILL 孤儿回收全通过；另已实测 Linux anet node stop 通过后代进程树无残留、直接 SIGTERM 残留已单独立卡 #5905。
    - agy acp / claude：仅在空隔离 HOME（未使用本机登录或真实密钥、未发送模型回合）下验证二进制进程拉起 + SIGKILL 孤儿回收（strace 确认 agy 零外网/零读宿主 HOME；claude 启动时对 160.79.104.10:443 有未认证连接且沿 cwd 扫过上级 AGENTS.md，0 次模型推理请求）。
    - #7 零泄露审计（15 枚假密钥）：logHits=0 / dbHits=0 / fileLeaks=0 / reportHits=0，宿主机 0 残余进程。
  · 回归与打包：
    - 本分支 rebase 到 main@d8b1050d 后重跑（Linux，Node v20.20.0 / Bun 1.3.14）：server 密库/授权/clone 相关 31 文件 300 项 299 pass / 1 fail（唯一失败为复用测试库导致 `UNIQUE constraint failed: nodes.node_id`，换全新 `COMMHUB_DB` 只跑 clone/授权/删除/描述 7 文件为 120/120），agent-node 密库/OpenCode/Codex 相关 127 文件 1328 项 1324 pass / 4 skip / 0 fail，agent-network 全量（`umask 0022`）240 文件 2337 pass / 21 skip / 0 fail；三包 `npm pack --dry-run` 均成功（server 605 文件、CLI 4 文件、node 4 文件）。
    - agent-network 240 文件在 umask 0022 下 2337 pass / 21 skip / 0 fail；在 Ubuntu 默认 umask 0002 下 scoped-secrets.test.ts 失败（原因兼属测试与既有产品边界：测试仅 chmod 0700 了 .anet/nodes 未设父级 .anet，且 agent-network/bin/cli.ts:5275/7407/7925/11026 创建 .anet 未显式设 0o700，在 umask 0002 下生成 0775 会触发 daemon-codex-inventory.ts 写路径 0o022 权限拒访；属既有行为，非本批引入）。

#5924 隔离升级实测（2026-12-04，本机只读快照 + 临时端口，未碰生产 Hub）：
  · 快照：对线上 commhub.db 只读执行 `VACUUM INTO` 得到一致副本（1.5 GB）。
  · .314 → .316：临时端口起 .316，迁移正常完成，`/health` = `{status:"ok", status_reasons:[], version:"0.9.0-preview.316"}`，506 sessions；`network_secrets.group_name` 列与 `secret_grants` 表均存在。
  · 发消息延迟（send_message，同一 token、同别名）：100 次 p50 0.6 / p99 9.6 ms；200 次稳态 p50 0.5 / p99 5.0 ms。对照 .314：100 次 p50 0.6 / p99 9.6 ms；200 次 p50 0.5 / p99 4.5 ms（首次冷启动出现过 102 ms 单点，稳定后无差异）。
  · 密钥分组：PATCH group 返回 ok，`GET ?include_grants=1` 读回 `group_name=主苹果测试组`。
  · 批量授权：对 `secret_grants_capable` 节点一次授权 2 个 key → `created: 2, failed: 0`；对不支持旧节点返回 `grant_target_unsupported / secret_grants_not_capable`（如实拒绝）。
  · 旧客户端形状：`/api/status`、`/api/nodes`、`/api/secrets` 均 200；`/api/secrets` 不带 `include_grants` 时仍是 `{key, updated_at}`。
  · 回滚：同一已升级库上起 .314，`/health` ok（`.314` 忽略新列/新表）。
  · 未覆盖：0.2.655 App 真机连上分组展示（需要客户端实机）、生产 PostgreSQL 实测。

未验证（发版后必补 / 已知未覆盖）：
  · npm 正式包安装复测：发版后必须从 npm 正式安装三包复跑 ④ 与回归，切生产 Hub 或升节点前完成。
  · 已知独立挂起项（两件分开）：
    - #5899：CI native-turns 约 18% 偶发失败，根因未查；
    - Windows 单次超时：此前 PR CI 出现过一次原生 Windows runner 超时（单次、根因未证实）。
  · 未在真机/生产覆盖：PostgreSQL 生产库实测（仅 CI PG 回归）、macOS / Windows 真机（仅 CI runner）、Desktop App 真机点击、agy acp / claude-agent-sdk / claude-code-cli 完整对话回合、tmwork 插件、生产切 Hub 与节点升级。
```
