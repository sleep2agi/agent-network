# agent-node 2.5.10

基于 `main@06262242deb59e1fd70b64b022e8ebf108835699` 发布 `@sleep2agi/agent-node@2.5.10`（已获 `admin` 明确授权上线，`idem_e854f54c165cfb6b1fb2a8c6b5574168e98248c8`，关联 `#6846`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.10"`（`PAIRED_AGENT_NETWORK_VERSION` 暂保留 `"2.3.9"`，待 `2.5.10` 发布并可拉取后再串行提交配对 CLI `2.3.10`）。

## 本版核心改动（较 `2.5.9`）

1. **并行任务支持在运行中调整上限（含主会话 2–8 槽，默认严格关闭，`#6836`，PR `#4598`）**：
   - 上报 `live_resize_max=8` 能力，仅对已开启并行的受控能力节点开放运行中 `2–8` 槽热调；降上限时高位运行中槽位继续执行完成且不重编号，主会话、队列、作用域锁与配置版本校验全部保留；默认严格关闭，未启用节点零变更。
2. **修复空工作区拉取项目后副会话交付误报敏感路径（`#6838`，PR `#4599`）**：
   - 仅当空根工作区通过 `FETCH_HEAD` 首次导入项目且提交链与 reflog 一致时采用项目起点；无法证明或历史改写时安全 fail-closed 保留 worktree；质检与交付共用起点并扫描全部提交/工作区，失败提示保留副会话现场且不泄露路径与内部错误。
3. **Antigravity ACP 后台命令未完结提前 `end_turn` 续等与非终态告警（`#6843` / `#3822`，PR `#4601`）**：
   - 无条件追踪每轮实时 `session/update`（显式豁免 `IsDaemon: true` 守护进程），热会话内同 `sessionId` 有界续跑（默认最多 3 轮、防粘滞收敛、单次生命周期上报），无热会话或达上限时保留现场并追加 `[INCOMPLETE_BACKGROUND_TASK]` 告警、绝不重跑副作用任务。
4. **安全加固与测试稳定性（`#6834`、`#6842`，PR `#4584`、`#4600`）**：
   - `grok-build-acp` 子进程环境切换为白名单投影与引用计数热密钥回收，防密钥泄漏（`#1893`）；隔离 `hot-secrets.test.ts` 代理环境变量避免测试串扰。

## 验证摘要

- 远端 CI 与独立复跑全绿：`antigravity-acp` `120 pass / 0 fail`、`parallel handoff after importing` `7 pass / 0 fail`、全量 `agent-node` 单测 `4759 pass / 0 fail`、`agent-node-typecheck` 棘轮新增 `0`。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.10
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.10
```
