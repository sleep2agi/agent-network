# agent-node 2.5.9

基于 `main@7e3b42609e57391afad74d5e0907971a83a34bca` 发布 `@sleep2agi/agent-node@2.5.9`（已获 `admin` 明确授权正式发版，`idem_edc3538b5adbea5a3067d6e75db0ce1093e35c70`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.9"`（`PAIRED_AGENT_NETWORK_VERSION` 保持 `"2.3.8"`，待 `2.5.9` 发布后再串行提交配对 CLI `2.3.9`）。

## 本版核心改动（较 `2.5.8`）

1. **单轮完成净增量 Token / 计费模式采集、Codex 主会话续聊对齐与老 Hub 兼容（`#6766`、`#6825`，PR `#4547`、`#4590`）**：
   - 全运行时回合收尾采集净增量（`uncached_input_tokens` 不含 `cache_read_tokens`、`output_tokens` 含 `reasoning_tokens`、自动标注 `billing_mode`），携带确定性幂等 `turn_key` 直调 `POST /api/token-usage`，老 Hub `404`/`400` 自动平滑降级至旧 `report_token_usage`；
   - 对齐 `codex-app-server` 主线程真实 `sessionId` 上报及 `codex-sdk` 主会话续聊累计值与单轮增量去重（`codexSdkTurnUsage`），并确保 Antigravity / Grok ACP 单轮归属各自 `taskId` 与 `sessionKey`。
2. **单节点多会话并行实验模式（默认关闭，`2–4` 槽可选开启，`#6817` / `#6824`，PR `#4586`）**：
   - 默认严格关闭（`max_slots: 1`），未显式启用时保持原有单会话行为零变更；
   - 经所有者/管理员在受支持 Runtime（`codex-app-server`、`codex-sdk`、Antigravity ACP、Grok ACP）与 git worktree 根目录节点上显式开启 `2–4` 槽后，固定保留 1 号主会话续聊、附件/`local-ipc` 绑定与 `/main` 显式路由，副会话在独立临时 git worktree 中隔离执行并按投递单次幂等上报 `workerEvidence` 真实开工回执与可读中文阶段进度。
3. **无外部通道桥接自回执即时 ACK 与收件箱任务防饿死（P0 `#6774`，PR `#4551`）**：
   - 默认无外部通道桥接时收到 `from === ALIAS` 自回执立即 `ack_inbox`，并在截断且混有非任务消息的收件箱页按 `types: ["task", "broadcast"]` 隔离拉取可执行任务。
4. **团队与主理人 OKR 自动同步及稳定性/安全加固（`#6772`、`#6703`、`#6485`、`#6363`、`#5883`、`#5882`）**：
   - 5 分钟 TTL 非阻塞拉取 `org_whoami` 自动注入组织与主理人近期 OKR（`#4553`）；Antigravity ACP 识别 `401` 失效凭据自动回收热进程保会话重试一次（`#6703`）；跨进程重启持久化投递 ACK 账本（`#6485`）；Daemon 无密钥 HTTPS 连通性探测（`#6363`）；密钥环境变量黑名单加固（`#5883`）及 `codex-app-server` 密钥热重载豁免崩溃预算（`#5882`）。

## 隔离离线构建与打包核验

- 在 `/dev/shm` 隔离工作树基于精确代码树完成 `npm ci`、`npm run build`、`write-build-info.mjs` 与 `npm pack`（产物约 `863 KB`，`dist/cli.js --help` 正常启动），确认默认关闭 `experimentalMultiSession`、单轮用量上报、收件箱防饿死与 OKR 注入单测全绿，核验结束后 `0` 残留进程。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.9
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.9
```
